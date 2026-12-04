// @ts-check
'use strict';

/** @typedef {'run_start'|'prep'|'trace'|'stream'|'tool'|'round_limit'|'done'|'error'|'stopped'} AgentRunEventType */

const AGENT_RUN_EVENT_TYPES = Object.freeze({
  RUN_START: 'run_start',
  PREP: 'prep',
  TRACE: 'trace',
  STREAM: 'stream',
  TOOL: 'tool',
  ROUND_LIMIT: 'round_limit',
  DONE: 'done',
  ERROR: 'error',
  STOPPED: 'stopped'
});

const VALID_TYPES = new Set(Object.values(AGENT_RUN_EVENT_TYPES));

/** @type {Readonly<Record<string, { description: string, producer?: string, consumer?: string }>>} */
const AGENT_RUN_EVENT_TYPE_DOCS = Object.freeze({
  run_start: { description: 'Agent run 开始', producer: 'Main/Rust loop', consumer: 'Renderer, Mobile' },
  prep: { description: '准备阶段（上下文/工具组装）', producer: 'Renderer prep', consumer: 'Renderer thinking UI' },
  trace: { description: '思考 trace 更新', producer: 'Rust loop / Renderer', consumer: 'Renderer, Mobile task.progress' },
  stream: { description: '助手正文流式增量', producer: 'Rust loop', consumer: 'Renderer bubble, Mobile streamContent' },
  tool: { description: '工具调用轮次', producer: 'Rust loop', consumer: 'Renderer tool cards' },
  round_limit: { description: '达到轮次上限', producer: 'Guardrails', consumer: 'Renderer, Mobile' },
  done: { description: '正常完成', producer: 'Rust loop / Renderer', consumer: 'Renderer, Mobile task.completed' },
  error: { description: '失败', producer: 'Rust loop / Main', consumer: 'Renderer, Mobile task.failed' },
  stopped: { description: '用户停止', producer: 'Main', consumer: 'Renderer, Mobile task.stopped' }
});

/** AgentRunEvent 公共字段（createAgentRunEvent 输出） */
const AGENT_RUN_EVENT_FIELDS = Object.freeze([
  { name: 'type', type: 'AgentRunEventType', required: true },
  { name: 'at', type: 'number', required: true, description: 'Unix ms timestamp' },
  { name: 'sessionId', type: 'string|null', required: false },
  { name: 'runId', type: 'string|null', required: false },
  { name: 'requestId', type: 'string|null', required: false },
  { name: 'trace', type: 'TraceEntry[]', required: false },
  { name: 'streamContent', type: 'string', required: false, description: '助手回复流式正文（PC + 手机）' },
  { name: 'hitRoundLimit', type: 'boolean', required: false },
  { name: 'stopped', type: 'boolean', required: false },
  { name: 'error', type: 'string', required: false },
  { name: 'summary', type: 'string', required: false },
  { name: 'mode', type: 'string', required: false },
  { name: 'phase', type: 'string', required: false },
  { name: 'tool', type: 'object|null', required: false },
  { name: 'meta', type: 'object|null', required: false, description: 'prepSteps 等扩展；done 带 isPlanRun / reviewAccepted / completionGatePassed / completionStatus / agentStatus / readinessReason（完成验收原因码，判定在 src/agent/completion-readiness.js）' }
]);

/** Mobile AgentService 旧事件 → AgentRunEvent 映射 */
const MOBILE_SERVICE_EVENT_MAP = Object.freeze({
  'task.started': 'run_start',
  'task.queued': 'run_start',
  'task.progress': 'trace',
  'task.completed': 'done',
  'task.failed': 'error',
  'task.stopped': 'stopped',
  'task.stopping': 'stopped'
});

/** PC dispatchAgentRunEvent → Mobile task.progress 字段对齐 */
const MOBILE_PROGRESS_FIELD_MAP = Object.freeze({
  trace: 'event.trace → task.progress.trace',
  streamContent: 'live.streamContent / runEvent.streamContent → task.progress.streamContent',
  runEvent: 'runEvent 附在 progress payload（bridge 可选转发）',
  sessionId: 'sessionId',
  requestId: 'requestId（手机任务关联）'
});

function cloneTrace(trace) {
  return (trace || []).map((entry) => ({
    ...entry,
    tools: Array.isArray(entry.tools) ? entry.tools.map((tool) => ({ ...tool })) : []
  }));
}

/**
 * @param {AgentRunEventType} type
 * @param {Record<string, unknown>} [fields]
 */
function createAgentRunEvent(type, fields = {}) {
  const t = VALID_TYPES.has(type) ? type : AGENT_RUN_EVENT_TYPES.TRACE;
  const trace = Array.isArray(fields.trace) ? cloneTrace(fields.trace) : undefined;
  return {
    type: t,
    at: Number(fields.at) > 0 ? Number(fields.at) : Date.now(),
    sessionId: fields.sessionId != null ? String(fields.sessionId) : null,
    runId: fields.runId != null ? String(fields.runId) : null,
    requestId: fields.requestId != null ? String(fields.requestId) : null,
    trace,
    streamContent: typeof fields.streamContent === 'string' ? fields.streamContent : '',
    hitRoundLimit: !!fields.hitRoundLimit,
    stopped: !!fields.stopped,
    error: fields.error != null ? String(fields.error) : '',
    summary: fields.summary != null ? String(fields.summary) : '',
    mode: fields.mode != null ? String(fields.mode) : '',
    phase: fields.phase != null ? String(fields.phase) : '',
    tool: fields.tool && typeof fields.tool === 'object' ? { ...fields.tool } : null,
    meta:
      fields.meta && typeof fields.meta === 'object' && !Array.isArray(fields.meta)
        ? { ...fields.meta }
        : null
  };
}

function normalizeAgentRunEvent(raw) {
  if (!raw || typeof raw !== 'object') {
    return createAgentRunEvent(AGENT_RUN_EVENT_TYPES.TRACE, {});
  }
  const type = VALID_TYPES.has(raw.type) ? raw.type : AGENT_RUN_EVENT_TYPES.TRACE;
  return createAgentRunEvent(type, raw);
}

function agentRunEventFromTrace(sessionId, trace, streamContent, extra = {}) {
  const hitRoundLimit = !!extra.hitRoundLimit;
  const type = hitRoundLimit
    ? AGENT_RUN_EVENT_TYPES.ROUND_LIMIT
    : extra.type && VALID_TYPES.has(extra.type)
      ? extra.type
      : AGENT_RUN_EVENT_TYPES.TRACE;
  return createAgentRunEvent(type, {
    sessionId,
    trace,
    streamContent,
    hitRoundLimit,
    ...extra
  });
}

/** @type {Set<string>} */
const TERMINAL_RUN_EVENT_TYPES = new Set([
  AGENT_RUN_EVENT_TYPES.DONE,
  AGENT_RUN_EVENT_TYPES.ERROR,
  AGENT_RUN_EVENT_TYPES.STOPPED
]);

/**
 * 这条 trace 是不是「只有准备区那一行」（`phase:'prep'` + `prepSteps`）。
 *
 * 与 Renderer 的 `isPrepOnlyTrace`（`renderer-agent-prep.js`）同一判据的两份镜像：
 * 这里是事件消费侧（同时给 Main / Renderer 用），不能 require 渲染层脚本，
 * 所以判据只能各写一遍 —— 改的时候两边一起改。
 * @param {unknown} trace
 */
function isPrepOnlyTraceValue(trace) {
  return !!(
    Array.isArray(trace) &&
    trace.length === 1 &&
    trace[0] &&
    trace[0].phase === 'prep' &&
    trace[0].prepSteps
  );
}

/**
 * @param {object} live sessionActiveRuns entry
 * @param {ReturnType<typeof createAgentRunEvent>} event
 */
function applyAgentRunEventToLive(live, event) {
  if (!live || !event) return live;
  /**
   * 已经流出来的**真思考**（不是准备区骨架）。
   *
   * 为什么要单独算一次：准备区（prep）是「上下文 / 工具 / 远程索引正在组装」的窄面板，
   * 它的更新只该改自己那几行步骤，**永远不该盖掉已经流出来的思考**。旧实现只在
   * 「first 那次 prep」守住了（`live.inPrepPhase === false` 才 keep），而每个 prep 事件
   * 都会把 `inPrepPhase` 置回 true —— 于是**第二次** prep 更新就把 `live.trace` 换成
   * prep 单行：界面上整个思考区消失，只剩准备区骨架在动（2026-12-01 报障：SSH 会话里
   * 切回一个还在跑的对话，思考区整块不见、只有晃动效果，再切一次又好）。
   * SSH 会话尤其容易撞上：`remote_core` 远程索引这一步每轮都会补 prep 事件，且常常晚到。
   */
  const hasLiveThinking =
    Array.isArray(live.trace) && live.trace.length > 0 && !isPrepOnlyTraceValue(live.trace);
  const incomingIsPrepOnly =
    event.type === AGENT_RUN_EVENT_TYPES.PREP && isPrepOnlyTraceValue(event.trace);
  const incomingIsThinking =
    Array.isArray(event.trace) && event.trace.length > 0 && !isPrepOnlyTraceValue(event.trace);
  const incomingIsEmptyTrace = Array.isArray(event.trace) && event.trace.length === 0;
  /**
   * 三种「不许覆盖」的情形，判据统一是「手上已经有真思考」：
   *   1. prep-only 事件（准备区更新的常态）；
   *   2. **空 trace 事件** —— `createAgentRunEvent` 对缺省 trace 给 `undefined`（不覆盖），
   *      但调用方显式传 `[]` 时会真的落到这里；一轮里只要出现过一次，思考区就被清空
   *      （与 prep 那次同一个观感：整块没了）；
   *   3. 其余照常覆盖（真 trace 是权威）。
   */
  if (
    Array.isArray(event.trace) &&
    !(incomingIsPrepOnly && hasLiveThinking) &&
    !(incomingIsEmptyTrace && hasLiveThinking)
  ) {
    live.trace = event.trace;
  }
  // 终态事件表达的是状态：createAgentRunEvent 会把缺省 streamContent 规整成 ''，
  // 若照抄就会把已经流式渲染好的正文抹掉（气泡只剩思考区，重载会话才又出现）。
  // 只在事件真的带正文、或事件本身就在推进正文时才覆盖。
  const incomingStream = typeof event.streamContent === 'string' ? event.streamContent : '';
  if (incomingStream || !TERMINAL_RUN_EVENT_TYPES.has(event.type)) {
    live.streamContent = incomingStream;
  }
  // 正文或**真思考**到了，准备区就结束了。缺了 incomingIsThinking 这一支，准备阶段会在
  // 思考已经流出来之后仍挂着 `inPrepPhase = true`（流式正文常为空），于是一个晚到的 prep
  // 事件就能把思考区换掉 —— 见下面两处 prep 分支。
  if (incomingStream.trim() || incomingIsThinking) {
    live.inPrepPhase = false;
  }
  if (event.meta && Array.isArray(event.meta.prepSteps)) {
    live.prepSteps = event.meta.prepSteps.map((s) => ({ ...s }));
    // 已经有真思考就不再回到准备区：否则下一次 prep 更新会把思考区换掉（见上）
    if (!hasLiveThinking) live.inPrepPhase = true;
  }
  if (event.type === AGENT_RUN_EVENT_TYPES.PREP && Array.isArray(event.trace) && event.trace[0]?.prepSteps) {
    if (!hasLiveThinking) live.inPrepPhase = true;
    live.prepSteps = event.trace[0].prepSteps.map((s) => ({ ...s }));
  }
  if (event.hitRoundLimit || event.type === AGENT_RUN_EVENT_TYPES.ROUND_LIMIT) {
    live.hitRoundLimit = true;
  } else if (
    event.type === AGENT_RUN_EVENT_TYPES.RUN_START ||
    event.type === AGENT_RUN_EVENT_TYPES.PREP ||
    event.type === AGENT_RUN_EVENT_TYPES.TRACE ||
    event.type === AGENT_RUN_EVENT_TYPES.STREAM ||
    event.type === AGENT_RUN_EVENT_TYPES.TOOL ||
    event.type === AGENT_RUN_EVENT_TYPES.DONE
  ) {
    live.hitRoundLimit = false;
  }
  if (event.type === AGENT_RUN_EVENT_TYPES.DONE || event.type === AGENT_RUN_EVENT_TYPES.STOPPED) {
    live.finished = true;
  }
  if (event.type === AGENT_RUN_EVENT_TYPES.ERROR) {
    live.finished = true;
    live.error = event.error || 'Agent 运行失败';
  }
  live.lastEvent = event;
  live.lastEventAt = event.at;
  return live;
}

function mapLegacyServiceEventType(serviceType) {
  const t = String(serviceType || '');
  if (t === 'task.completed') return AGENT_RUN_EVENT_TYPES.DONE;
  if (t === 'task.failed') return AGENT_RUN_EVENT_TYPES.ERROR;
  if (t === 'task.stopped' || t === 'task.stopping') return AGENT_RUN_EVENT_TYPES.STOPPED;
  if (t === 'task.progress') return AGENT_RUN_EVENT_TYPES.TRACE;
  if (t === 'task.started' || t === 'task.queued') return AGENT_RUN_EVENT_TYPES.RUN_START;
  return AGENT_RUN_EVENT_TYPES.TRACE;
}

function agentRunEventFromServicePayload(payload = {}) {
  const stream =
    typeof payload.streamContent === 'string'
      ? payload.streamContent
      : typeof payload.summary === 'string'
        ? payload.summary
        : '';
  return createAgentRunEvent(mapLegacyServiceEventType(payload.type), {
    sessionId: payload.sessionId,
    runId: payload.runId,
    requestId: payload.requestId,
    trace: payload.trace,
    streamContent: stream,
    error: payload.error || '',
    summary: payload.summary || stream,
    meta: { serviceType: payload.type }
  });
}

module.exports = {
  AGENT_RUN_EVENT_TYPES,
  AGENT_RUN_EVENT_TYPE_DOCS,
  AGENT_RUN_EVENT_FIELDS,
  MOBILE_SERVICE_EVENT_MAP,
  MOBILE_PROGRESS_FIELD_MAP,
  createAgentRunEvent,
  normalizeAgentRunEvent,
  agentRunEventFromTrace,
  applyAgentRunEventToLive,
  agentRunEventFromServicePayload,
  mapLegacyServiceEventType,
  cloneTrace
};
