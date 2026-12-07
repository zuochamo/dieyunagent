// @ts-check
'use strict';

const { resolveFoldSpec, recordFoldTelemetry } = require('./compaction-main');
const { recordLlmUsage } = require('./llm-usage-recorder');
const { llmRawTapEnabled } = require('../llm-raw-tap');
const {
  raceAbortable,
  createAbortError,
  isAbortError,
  isContextOverflowError,
  isTransientLlmError,
  runWithLlmReconnectRetry
} = require('../llm-reconnect-retry');
const { resolveAgentLoopSpec, getAgentLimits, AGENT_LIMITS_DEFAULTS } = require('./agent-limits');
// 请求快照：每轮请求的装配与落库唯一写入点（见 docs/REQUEST-SNAPSHOT.md）。
const {
  createRequestSnapshotWriter,
  resolveSnapshotLimits,
  SNAPSHOT_SOURCES,
  SNAPSHOT_REASONS
} = require('./request-snapshot');
const { trimMessagesToCharBudget, foldOlderCompletionMessages, contentCharLen } = require('./session-context');
const { capDelegateResults } = require('./tool-result-cap');
const {
  takePendingVisionImages,
  clearPendingVisionImages,
  buildVisionMessage,
  SOURCE_BROWSER,
  SOURCE_ATTACHMENT,
  SOURCE_MCP
} = require('./browser-vision');
const { sanitizeChatBodyImagesForApi } = require('./guardrails-shared');

const { executeDelegateBatch } = require('./delegate-batch');
const { applyTurnEndSynthesis } = require('./agent-synthesis');
// 「这段正文是不是残留的工具调用标记」的唯一判据在交付文本模块（`deliverableAnswer` 同源）
const { replyHasToolCallMarkup } = require('./agent-round-text');
const { buildLlmHeadersFromConfig, resolveLlmEndpoint } = require('./llm-request');
const { getChannelPolicy } = require('./llm-channel');
// 思考档位（reasoning_effort）的唯一来源：档位枚举与上行拼写只在 `thinking-effort.js` 一份。
const {
  thinkingEffortValue,
  normalizeThinkingLevel,
  thinkingSupportFromSettings,
  isThinkingSupported
} = require('./thinking-effort');
// 思考占位补全的单一来源（Renderer 经 agent-bundle 消费同一份）。
const { backfillReasoningContent } = require('./reasoning-backfill');

function toolsJsonChars(tools) {
  try {
    return tools ? JSON.stringify(tools).length : 0;
  } catch {
    return 0;
  }
}

/**
 * 请求长度硬上限（`llmRequestMaxChars`，按字符计）：proxy / 上游的输入长度护栏，
 * 与「模型 token 窗口 / 压缩触发线」是两件事 —— 是否压缩由 Rust 账本
 * （触发比 + 冷却轮数）单点决定，这里不做也**不能**做压缩判据。
 * 历史上曾把本函数的前身当触发线，另写了一份 Node 侧判据与 Rust 分叉，勿再回头。
 */
function applyLlmMessageCharCap(body, userData, tierId) {
  if (!body || !Array.isArray(body.messages)) return false;
  let lim = {};
  try {
    lim = getAgentLimits(userData, tierId) || {};
  } catch {
    lim = {};
  }
  const requestMax = Math.max(
    50000,
    Number(lim.llmRequestMaxChars || AGENT_LIMITS_DEFAULTS.llmRequestMaxChars) - toolsJsonChars(body.tools)
  );
  const capOpts = {
    historyMaxChars: lim.completionHistoryMaxChars,
    messageMaxChars: lim.completionMessageMaxChars,
    lastUserMaxChars: lim.completionLastUserMaxChars,
    turnRideMaxChars: lim.completionTurnRideMaxChars,
    requestMaxChars: requestMax,
    recentTurns: lim.completionRecentTurns,
    foldedMaxChars: lim.completionFoldedMaxChars,
    toolResultMaxChars: lim.toolResultMaxJson
  };
  const next = trimMessagesToCharBudget(foldOlderCompletionMessages(body.messages, null, capOpts), capOpts);
  const before = body.messages.length;
  const beforeChars = body.messages.reduce((n, m) => n + contentCharLen(m && m.content), 0);
  const afterChars = next.reduce((n, m) => n + contentCharLen(m && m.content), 0);
  body.messages = next;
  return next.length !== before || afterChars < beforeChars;
}

/**
 * `agent.run.start` 的唯一填参口：把 `agent-limits` 解析出的护栏数字补进 startParams。
 *
 * Rust 内核不再自带 `maxToolCalls=150` / `maxRounds=96` 兜底（跨语言复制数字会静默分叉），
 * 缺参即 `INVALID_PARAMS` —— 所以两个数字必须在这一处补齐，而不是散在各调用点。
 */
/**
 * 把宿主解析出的护栏数字注入 startParams（`agent.run.start` 的唯一入口）。
 *
 * @param {Partial<import('../../types/core-contracts').StartParams>} startParams
 * @param {{ maxToolCalls?: number, maxRounds?: number } | null} [spec]
 * @param {{ tokenBudget?: number, triggerRatio?: number } | null} [foldSpec]
 * @returns {Partial<import('../../types/core-contracts').StartParams>}
 */

/**
 * `agent.run.start` 的字段在发请求前**显式读一遍** —— 这是契约的编译期探针，不是第二份校验。
 *
 * 为什么只读不抛：缺参的错误码与文案 Rust 侧已经有一份（`StartParams` 的 serde 反序列化回
 * `INVALID_PARAMS`），Node 再抛一次就是「同一份知识两份实现」，还会悄悄改变历史调用方的行为。
 * 读的收益在**类型层**：`types/core-contracts.d.ts` 由 Rust 结构体生成，字段被改名 →
 * 这里 `p.maxToolCalls` 立刻 TS2339（`npm run check:js` 红），不会静默变成 undefined。
 *
 * @param {Partial<import('../../types/core-contracts').StartParams>} p
 * @returns {{ model: unknown, messages: unknown, tools: unknown, maxToolCalls: unknown, maxRounds: unknown, tokenBudget: unknown, triggerRatio: unknown, runId: unknown, reasoningEffort: unknown }}
 */
function readLoopStartFields(p) {
  return {
    model: p.model,
    messages: p.messages,
    tools: p.tools,
    maxToolCalls: p.maxToolCalls,
    maxRounds: p.maxRounds,
    tokenBudget: p.tokenBudget,
    triggerRatio: p.triggerRatio,
    runId: p.runId,
    // 思考档位只做搬运：归一在 `thinking-effort.js`，落请求体在 core 的出站投影。
    reasoningEffort: p.reasoningEffort
  };
}

function applyResolvedLoopSpec(startParams, spec, foldSpec) {
  const out = { ...(startParams || {}) };
  for (const key of ['maxToolCalls', 'maxRounds']) {
    const resolved = spec && spec[key];
    if ((out[key] == null || out[key] === '') && resolved != null && resolved !== '') {
      out[key] = resolved;
    }
  }
  // 折叠预算只在这一处注入：core 按它自己折，Node 不再每轮算一遍再把 messages 推回去
  if (foldSpec && Number(foldSpec.tokenBudget) > 0) {
    out.tokenBudget = Number(foldSpec.tokenBudget);
    out.triggerRatio = Number(foldSpec.triggerRatio) || 0;
  }
  return out;
}

function isCancelledRpcError(err) {
  if (isAbortError(err)) return true;
  const code = String((err && (err.code || err.name)) || '');
  const msg = String((err && (err.message || err)) || '');
  return (
    code === 'AGENT_CANCELLED' ||
    code === 'CORE_RPC_CANCELLED' ||
    /AGENT_CANCELLED|CORE_RPC_CANCELLED|run 已取消|已停止/i.test(msg)
  );
}

/**
 * 终止一个 run：`agent.run.cancel` 是 core 侧唯一的终止入口。
 *
 * `abortPending` 先把宿主侧在途的那条 invoke 就地 settle（否则「停止」还要等 RPC 超时），
 * 再显式发 `agent.run.cancel`，让 core 把那次请求与账本一起收掉。
 * 旧的 `agent.loop.cancel` 只清账本、不驱动循环，Node 不再调它。
 */
function abortSidecarRun(bridge, runId) {
  if (!bridge || !runId) return Promise.resolve();
  if (typeof bridge.abortPending === 'function') {
    bridge.abortPending({ runId, reason: '已停止' });
  }
  if (typeof bridge.invoke !== 'function') return Promise.resolve();
  return bridge.invoke('agent.run.cancel', { runId }).catch(() => {});
}

async function throwIfCancelled(bridge, runId, signal) {
  if (!signal?.aborted) return;
  await abortSidecarRun(bridge, runId);
  throw createAbortError();
}

/**
 * `agent.run.*` 的唯一调用口。
 *
 * 超时**不在这里传**：`core-rpc-timeouts.js` 的 `agent.run.start` / `agent.run.tools`
 * 分支是唯一来源；取消时连带把 core 侧的 run 收掉。
 */
async function invokeRunRpc(bridge, method, params, signal) {
  const runId = params && params.runId;
  try {
    return await raceAbortable(
      bridge.invoke(method, params),
      signal,
      () => {
        abortSidecarRun(bridge, runId);
      }
    );
  } catch (err) {
    if (isCancelledRpcError(err)) {
      await abortSidecarRun(bridge, runId);
      throw createAbortError();
    }
    throw err;
  }
}

/**
 * 折叠事实 → Node 侧动作（phase / 遥测 / 归档）。
 *
 * 折叠**发生在 core 的循环里**（每次发请求之前）：Node 不再算预算、也不再
 * 把 messages 推回去（同一份对话曾有两个写者）。这里只做三件只有 Node 才能做的事：
 * 推给 UI、记遥测、写归档行。
 */
async function handleFoldFact({ fact, compactMessages, runId, round, onPhase, userData, sessionId }) {
  if (!fact || !fact.level) return { compacted: false };
  onPhase('compacted', {
    runId,
    round,
    tokensBefore: fact.tokensBefore,
    tokensAfter: fact.tokensAfter,
    level: fact.level,
    triggerSource: fact.triggerSource
  });
  try {
    recordFoldTelemetry(userData, fact, { force: false, sessionId });
  } catch {
    // 遥测失败不影响主链路
  }
  let archiveId = null;
  try {
    if (compactMessages && typeof compactMessages.archiveFold === 'function') {
      archiveId = await compactMessages.archiveFold(fact);
    }
  } catch {
    // 归档失败就让快照留 null，不编 id
  }
  return {
    compacted: true,
    tokensBefore: fact.tokensBefore,
    tokensAfter: fact.tokensAfter,
    archiveId: archiveId != null ? archiveId : null,
    level: fact.level,
    triggerSource: fact.triggerSource
  };
}

/**
 * 一轮 LLM 请求的请求头（单一来源 llm-request.js）。
 *
 * 变量分工（关系上游缓存命中，勿混）：
 *   - `sessionId`：**同一对话稳定**，用于会话级标识（如 x-opencode-session）→ 上游可据此命中 prompt 缓存；
 *   - `runId`    ：每个 run 一个，用于「每 run 唯一」的追踪头。
 * 供应商自定义头里的 `{{sessionId}}` / `{{runId}}` / `{{model}}` 即取自此。
 */
function buildChatHeaders(llm, runId) {
  return buildLlmHeadersFromConfig(llm, { runId });
}

/**
 * 日志出口由 Main 注入（electron-log）；未注入时退回 console.warn。
 * 与 `mutate-queue.setMutateQueueLog` 同构：一个模块一个钩子，避免 4 个调用点各传一遍。
 */
let loopLogHook = null;
function setLoopRunnerLog(fn) {
  loopLogHook = typeof fn === 'function' ? fn : null;
}

/**
 * 活跃 agent loop 计数（闲时队列「系统是否忙」的唯一来源）。
 * 聊天 Agent / Planner worker / 定时计划全走 runRustAgentLoop，一个计数器覆盖全部。
 */
const activeLoops = new Set();
function getActiveAgentLoopCount() {
  return activeLoops.size;
}

/**
 * `round.prepare` 的宿主侧唯一装配点。
 *
 * core 的反向调用按**方法名**注册（`coreBridge.onCoreCall` 一张表一个方法名），而一个 core
 * 进程同时服务多个 run（聊天 / planner worker / 计划）。所以这里按 `runId` 分派：
 * 每个 run 在 `agent.run.start` **之前**挂上自己的 handler，跑完（finally）摘掉；
 * 同一个 bridge 上的最后一个 run 退出时才真正退订 core 的方法名。
 *
 * 未知 runId（核心认得的 run 宿主没挂 handler）原样把 messages 还回去：让 core 拿到一份
 * 跟它发来的一模一样的副本，比让它按超时/报错收场更省事。
 * @type {WeakMap<object, { handlers: Map<string, Function>, off: Function|null }>}
 */
const roundPrepareRuns = new WeakMap();

/**
 * @param {CoreBridgeLike} bridge
 * @param {string} runId
 * @param {(params: { runId?: string, round?: number, messages?: object[] }) => object} handler
 * @returns {() => void} 退订（幂等；只在最后一个 run 退出时真正摘掉 bridge 上的方法）
 */
function attachRoundPrepare(bridge, runId, handler) {
  if (!bridge || typeof bridge.onCoreCall !== 'function' || typeof handler !== 'function') {
    return () => {};
  }
  let entry = roundPrepareRuns.get(bridge);
  if (!entry) {
    entry = { handlers: new Map(), off: null };
    roundPrepareRuns.set(bridge, entry);
    entry.off = bridge.onCoreCall('round.prepare', (params) => {
      const inbound = params || {};
      const fn = entry.handlers.get(String(inbound.runId || ''));
      if (typeof fn !== 'function') return { messages: inbound.messages || null };
      return fn(inbound);
    });
  }
  entry.handlers.set(String(runId), handler);
  return () => {
    entry.handlers.delete(String(runId));
    if (entry.handlers.size) return;
    if (typeof entry.off === 'function') entry.off();
    entry.off = null;
    roundPrepareRuns.delete(bridge);
  };
}

/**
 * run 级「无进展」看门狗：只回答一个问题 —— **它最后一次有进展是什么时候、卡在哪一段**。
 *
 * 为什么需要它（2026-10-23→24，两次静默 11 小时 / 40 分钟）：主循环里的每个 await
 * （快照写库、`agent.run.start` / `agent.run.tools`、委托结果回填）都**没有时间维度**。
 * 任何一段挂住，现象都完全一样：没有下一轮请求、没有 trace、main.log 一行不写。
 * 工具段现在有 `toolStallMs` 兜（12min），但其余段此前是彻底的黑洞。
 *
 * 语义刻意保守：
 * - `warn` 只记一次日志（不刷屏、不改变行为）；
 * - `abort` 复用既有的取消路径（`agent.run.cancel`），不新造终止路径；
 * - 每次 `note()` 都会重置 warned —— 有进展就重新计时。
 */
function createRunStallWatchdog(opts = {}) {
  const warnMs = Number(opts.warnMs) > 0 ? Number(opts.warnMs) : 5 * 60 * 1000;
  const abortMs =
    Number(opts.abortMs) > 0 ? Number(opts.abortMs) : Math.max(warnMs, 45 * 60 * 1000);
  let stage = 'start';
  let at = Date.now();
  let warned = false;
  let aborted = false;

  return {
    /** 标记一次真实进展（进入新段 / 收到新相位都算）。 */
    note(nextStage) {
      if (typeof nextStage === 'string' && nextStage) stage = nextStage;
      at = Date.now();
      warned = false;
    },
    /** @returns {{ level: 'warn'|'abort', stage: string, idleMs: number, message: string } | null} */
    check(now = Date.now(), runId = '') {
      const idleMs = Math.max(0, now - at);
      if (idleMs < warnMs) return null;
      const head =
        `run=${runId || '?'} stage=${stage} idleMs=${idleMs}` +
        ` (${Math.round(idleMs / 1000)}s 无任何进展)`;
      if (!warned) {
        warned = true;
        return { level: 'warn', stage, idleMs, message: `RUN_STALL ${head}` };
      }
      if (!aborted && idleMs >= abortMs) {
        aborted = true;
        return {
          level: 'abort',
          stage,
          idleMs,
          message: `RUN_STALL_ABORT ${head} — 已调用 agent.run.cancel 收尾（不再是永远 running）`
        };
      }
      return null;
    },
    get stage() {
      return stage;
    },
    get idleMs() {
      return Date.now() - at;
    }
  };
}

/**
 * 运行 core 驱动的 agent loop（**驱动者是 core**：LLM 调用与轮次推进都在
 * `crates/dieyun-runtime/src/agent/driver.rs`，工具仍在 Node 执行）。
 *
 * 协议见 [`docs/AGENT-RUN-MIGRATION.md`](docs/AGENT-RUN-MIGRATION.md) §2：
 * - `agent.run.start` 跑到「要工具」就返回 `{phase:'need_tools', runId, delegates}`，
 *   否则返回 `{phase:'done', runId, content, trace, messages, hitRoundLimit}`；
 * - 宿主用 `executeDelegateBatch` 执行工具，再调 `agent.run.tools` 回填，直到 `done`；
 * - 流式增量由 core 经事件通道推来（`agent.delta`），宿主按 runId 过滤后转 `llm_delta`。
 *
 * @typedef {object} CoreBridgeLike
 * @property {Function} invoke
 * @property {Function} [onCoreEvent]
 * @property {Function} [abortPending]
 * @property {Function} [onCoreCall] core → 宿主反向调用（按方法名注册，见 attachRoundPrepare）
 */

/**
 * @param {object} opts
 * @param {CoreBridgeLike} opts.coreBridge
 * @param {{ baseUrl?: string, apiKey?: string, headers?: object, authMode?: string, sessionId?: string, model?: string }} [opts.llm]
 * @param {object} opts.startParams `agent.run.start` 的业务入参（model / messages / tools / …）
 * @param {string} [opts.modelRoute] 本次实际使用的模型路由（`builtin:<supplierId>:<modelId>` / `custom:<id>`）：
 *   思考档位声明按它查，同名模型才不会互相串（缺省回落按模型名查）。
 * @param {(phase: string, data: object) => void} [opts.onPhase]
 * @param {{ aborted?: boolean }} [opts.signal]
 * @param {(name: string, args: object) => Promise<object>} [opts.delegateTool]
 * @param {(messages: object[], ctx: object) => Promise<object>} [opts.compactMessages]
 *   只用到 `archiveFold`（折叠已由 core 完成，Node 只写遥测与归档）
 * @param {boolean} [opts.useStream]
 * @param {object} [opts.settings]
 * @param {object} [opts.foldSpec] 折叠预算（调用方已算好就传；缺省由 resolveFoldSpec 算）
 * @param {(msg: string) => void} [opts.log] 日志出口（Main 注入 electron-log；缺省 console.warn）
 * @param {string} [opts.userData]
 * @param {string} [opts.contextTierId]
 * @param {{ maxToolCalls?: number }} [opts.loopSpec]
 * @param {boolean} [opts.turnEndSynthesis] 聊天路径：空回复才补汇总；规划 worker 勿开
 * @param {string} [opts.sessionId] 请求快照的会话归属（缺省回落到 `llm.sessionId`）
 * @param {'chat'|'subagent'|'planner'|'plan'} [opts.runSource] 快照来源，仅用于事后归因
 * @param {object} [opts.contextAudit] Renderer 带下来的折叠/裁剪事实，原样落到快照
 * @param {boolean} [opts.browserVision] 是否为多模态模型：允许把浏览器截图 / 附件补看图片作为 image_url 注入
 * @param {Function} [opts.fetchSynthesisOnce] 可选：覆盖汇总 LLM（测试用）
 */
async function runRustAgentLoop(opts) {
  const bridge = opts.coreBridge;
  /** @type {{ baseUrl?: string, apiKey?: string, headers?: object, authMode?: string, sessionId?: string }} */
  const llm = opts.llm || {};
  const signal = opts.signal || null;
  const useStream = opts.useStream !== false;
  const onPhase = typeof opts.onPhase === 'function' ? opts.onPhase : () => {};
  const compactMessages = typeof opts.compactMessages === 'function' ? opts.compactMessages : null;
  const delegateTool =
    typeof opts.delegateTool === 'function'
      ? opts.delegateTool
      : async (name, args) => ({ error: `delegate not implemented: ${name}`, args });

  const browserVision = opts.browserVision === true;

  // 闲时队列的忙碌信号：进入即计数，finally 必减（含 throw / abort 路径）。
  const loopTicket = {};
  activeLoops.add(loopTicket);

  let llmRound = 0;
  /** 本 run 自动重连过几次（只用于把失败说得比「一次都没试」更准确；catch 里要用）。 */
  let reconnectAttempts = 0;

  // run 级无进展看门狗（阈值只认 agent-limits，见 createRunStallWatchdog 注释）。
  const stallLimits = getAgentLimits(opts.userData, opts.contextTierId) || {};
  const runLog =
    typeof opts.log === 'function'
      ? opts.log
      : loopLogHook ||
        ((msg) => {
          try {
            console.warn(msg);
          } catch {
            /* ignore */
          }
        });
  const runStall = createRunStallWatchdog({
    warnMs: stallLimits.runStallWarnMs,
    abortMs: stallLimits.runStallAbortMs
  });
  let stallTimer = null;

  /**
   * runId **必须由宿主生成**并在 `agent.run.start` 里传入（见 §2.1）：
   * core 在 start 内部就开始推 `agent.delta`，宿主要在本轮发请求**之前**按 runId 订阅；
   * 等 core 返回再拿 id 就晚了 —— 第一轮增量必然丢。
   */
  const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  /**
   * run 生命周期日志（**每条 run 一对 start / end**，唯一出口就在本函数）。
   *
   * 为什么要在这里而不是各个调用方：run 由 chat / 子 Agent / planner worker / headless /
   * 频道共用这一份循环；只有都从这一处进出，`findstr run.end` 才能回答「这条 run 结束了没、
   * 为什么结束、跑了几轮」（2026-12-07 问题单：日志里只有 `agent.run.start`，没有任何结束
   * 记录，用户与研发都判断不了「还在跑」还是「已死」，直接导致焦虑式重发 → 并发 run）。
   *
   * `reason` 取值：`completed` / `round_limit` / `context_overflow` / `aborted` /
   * `superseded`（新消息顶掉了这条 run）/ `error`。被顶掉由 abort reason 的
   * `code:'RUN_SUPERSEDED'` 标记（见 `run-cancel-registry.claimSessionRun`）。
   */
  const runStartedAt = Date.now();
  const runSessionLabel = String(opts.sessionId || (llm && llm.sessionId) || '').trim() || '-';
  const runSourceLabel = String(opts.runSource || SNAPSHOT_SOURCES.CHAT);
  /** 本 run 执行过的工具调用总数（run.end 里报，用来对齐「跑了几轮 / 干了几件事」）。 */
  let runToolCalls = 0;
  /**
   * 收尾原因：三个出口各写一次，finally 只负责落一行。
   * 默认 `aborted`：只有真正走到正常收尾 / 分类异常时才改写 —— 中途被外部打断
   * （signal 被 abort、宿主直接断开）时默认值就是事实。
   */
  let runEndReason = 'aborted';
  const abortReasonCode = () => {
    const reason = signal && signal.aborted ? /** @type {any} */ (signal).reason : null;
    return String((reason && reason.code) || '');
  };

  /**
   * 请求快照写入器（每 run 一个，内部维护 system/tools 的 hash 游标做去重）。
   * session 归属：显式 `opts.sessionId` 优先，其次沿用 `llm.sessionId`（同样的会话标识
   * 已经用于 `x-opencode-session` 这类请求头，语义一致）。都没有就不写——匿名 run 无账可查。
   */
  const snapshotWriter = createRequestSnapshotWriter({
    invoke: (method, params, timeoutMs) => bridge.invoke(method, params, timeoutMs),
    sessionId: opts.sessionId || (llm && llm.sessionId) || '',
    source: opts.runSource || SNAPSHOT_SOURCES.CHAT,
    limits: resolveSnapshotLimits(opts.userData, opts.contextTierId)
  });

  /**
   * 留底「这一份请求」。失败只记日志、不影响主链路。
   *
   * 两件事让它不至于变成主链路的刹车：
   * 1. 已取消就根本不写（DB 慢时不该让"停止"再等一个超时）；
   * 2. 写的同时盯着取消信号，用户点停止立刻走。
   */
  const writeRequestSnapshot = async (sendBody, roundOverride) => {
    if (!snapshotWriter.enabled) return;
    if (signal && signal.aborted) return;
    try {
      await raceAbortable(
        snapshotWriter.write({
          body: sendBody,
          runId,
          round: roundOverride == null ? llmRound : Number(roundOverride),
          reason: SNAPSHOT_REASONS.INITIAL,
          compaction: null,
          contextAudit: Number(roundOverride || 0) === 0 ? opts.contextAudit || null : null
        }),
        signal
      );
    } catch (err) {
      if (isAbortError(err)) throw err;
      // write 内部已经只记一次日志，这里不再放大
    }
  };

  const resolvedLoopSpec = resolveAgentLoopSpec(opts.settings, opts.userData, opts.contextTierId);
  const loopSpec = opts.loopSpec || resolvedLoopSpec;
  // 瞬断重连的四个数仍来自 `agent-limits`（经同一份解析）：调用方显式给的 loopSpec 优先。
  // 主循环这里是**第二个**消费方（第一个是 planner 的 `llm.complete`），参数口径必须一致。
  const retrySpec = { ...resolvedLoopSpec, ...(opts.loopSpec || {}) };
  // 折叠预算（窗口 → 预算 → 扣工具 schema）仍只在 compaction-main 一处算；
  // 传进 startParams 后由 core 自己折（transcript 归它所有）。
  const foldSpec =
    opts.foldSpec ||
    resolveFoldSpec({
      userData: opts.userData,
      model: opts.startParams && opts.startParams.model,
      contextTierId: opts.contextTierId,
      toolsChars: toolsJsonChars((opts.startParams && opts.startParams.tools) || [])
    });
  const startParams = applyResolvedLoopSpec(opts.startParams, loopSpec, foldSpec);
  // 契约探针：字段被 Rust 改名 → `readLoopStartFields` 里的读点直接 TS2339（`check:js` 红）。
  // 不抛错：缺参由 core 的 `INVALID_PARAMS` 报（同一份知识不留两份）。
  readLoopStartFields(startParams);

  // 端点与请求头仍是 `llm-request.js` 的单一来源；core 只负责发出去。
  const url = resolveChatUrl(llm.baseUrl);
  const headers = buildChatHeaders(llm, runId);
  const model = String(startParams.model || '');
  // 思考档位只对「检测/声明过支持」的模型下发（声明在模型设置里，见 thinking-support）：
  // 未检测 / 声明不支持 → 一个字段都不发，与改造前完全一致，也就不可能因此 400。
  // **按路由查**：同名模型可能在不同供应商各有一份，只按名字查会把一份声明套到另一份上。
  const thinkingSupported = isThinkingSupported(
    thinkingSupportFromSettings(opts.settings, model, opts.modelRoute)
  );
  // content 的通道身份：由能力表按模型声明一次，随每个 llm_delta / start 下发。
  const policy = getChannelPolicy(model);
  /** @type {import('../../types/core-contracts').ContentChannel} */
  const contentChannel = policy.singleChannel ? 'reasoning' : 'answer';

  /**
   * start / tools 两条调用的公共传输参数（单一来源，勿在调用点各拼一份）。
   * `includeRaw` 只在 `DIEYUN_LLM_RAW_LOG` 打开时要 —— 是否回传由 core 决定。
   */
  const transport = () => ({
    runId,
    url,
    stream: !!useStream,
    llm: {
      baseUrl: (llm && llm.baseUrl) || '',
      apiKey: (llm && llm.apiKey) || '',
      headers,
      authMode: (llm && llm.authMode) || ''
    },
    contentChannel,
    includeRaw: llmRawTapEnabled(),
    // 出站投影（`agent/outbound.rs`）据此决定要不要给 assistant 补 `reasoning_content`：
    // 能力表说这个模型必须回传，就必须回传（DeepSeek 思考 + tools 的硬校验）。
    echoReasoning: !!(policy && policy.echoReasoning),
    // 思考档位（`reasoning_effort`）：放在传输参数里，是因为 `agent.run.start` 与
    // `agent.run.tools` **两条调用都要带**（后者不带 startParams，只带这一份）。
    // 值在这里按档位枚举归一一次：'' = 不发该字段 = 上游默认（改造前行为）。
    // 未经声明的模型无论界面传了什么，这里都压成 '' —— 单一闸门，不靠 UI 自觉。
    reasoningEffort: thinkingSupported
      ? thinkingEffortValue(normalizeThinkingLevel(startParams.reasoningEffort))
      : ''
  });

  let phase = null;
  /** `round.prepare` 的退订器（finally 必调：否则方法名会挂着上一个 run 的 handler）。 */
  let detachRoundPrepare = () => {};
  /** 本轮的累积增量（core 推的是增量，UI 要的是累积值）。 */
  let deltaContent = '';
  let deltaReasoning = '';

  /**
   * 视觉注入（**逐轮**，唯一实现）：把本轮新产出的浏览器截图 / 附件补看图拼成一条 user 消息。
   *
   * 取样口是 `browser-vision` 的待注入队列（按 runId，取走即清）：这一轮中途产出的图
   * 这一轮就能看到 —— 因为调用点从「回合开始一次」变成了 core 每发请求前一次。
   *
   * @returns {{ messages: object[], injected: number }} `injected` 是张数（0 表示没注入）
   */
  const withVision = (messages, round) => {
    if (!browserVision || !Array.isArray(messages)) return { messages, injected: 0 };
    const images = takePendingVisionImages(runId);
    if (!images.length) return { messages, injected: 0 };
    const browserCount = images.filter((s) => s && s.source === SOURCE_BROWSER).length;
    const attachmentCount = images.filter((s) => s && s.source === SOURCE_ATTACHMENT).length;
    const mcpCount = images.filter((s) => s && s.source === SOURCE_MCP).length;
    if (browserCount) {
      onPhase('browser_vision_injected', { runId, round, count: browserCount });
    }
    if (attachmentCount) {
      onPhase('attachment_vision_injected', { runId, round, count: attachmentCount });
    }
    if (mcpCount) {
      onPhase('mcp_vision_injected', { runId, round, count: mcpCount });
    }
    const visionMessage = buildVisionMessage(images);
    if (!visionMessage) return { messages, injected: 0 };
    return { messages: [...messages, visionMessage], injected: images.length };
  };

  /**
   * **一次请求**用 messages 副本的唯一装配点（顺序即语义）：
   * 1. 摘掉历史里残留的非法 inline 图片（旧版本落库，或 Renderer 侧清洗降级放行）；
   * 2. 请求长度硬上限（`llmRequestMaxChars`）—— 请求级策略，与压缩触发线无关；
   * 3. 视觉注入（`withVision`）；
   * 4. 思考回传补全（`reasoning_content`，能力表声明）。
   *
   * 只作用于副本：transcript 归 core（`loop_run`），这里的任何裁剪都不会回写账本 ——
   * 宿主没有账本写入口（docs/AGENT-RUN-MIGRATION.md §5 负向清单）。
   */
  const prepareRequestMessages = (baseMessages, round) => {
    const body = {
      messages: Array.isArray(baseMessages) ? [...baseMessages] : [],
      tools: Array.isArray(startParams.tools) ? startParams.tools : []
    };
    if (sanitizeChatBodyImagesForApi(body)) {
      onPhase('llm_images_sanitized', { runId, round });
    }
    applyLlmMessageCharCap(body, opts.userData, opts.contextTierId);
    const vision = withVision(body.messages, round);
    // 思考回传（`reasoning_content`）由 **Rust 出站投影**负责（`agent/outbound.rs`）：
    // 它比宿主更清楚账本里的真思考字段，也保证「发出去的那一份」只有一个作者。
    return {
      messages: vision.messages,
      visionInjected: vision.injected
    };
  };

  /**
   * 溢出兜底：折叠已经是 core 的内部动作，Node 只能如实停下并说明（不假装成功）。
   *
   * 判定「成功」的口径请用 `stopReason`：`phase` 仍叫 `done` 只是为了交付已完成正文。
   */
  const stopForOverflow = async (extra = {}) => {
    onPhase('turn_overflow_stopped', { runId, round: llmRound, ...extra });
    await abortSidecarRun(bridge, runId);
    // `phase: 'done'` 是为了让已经产出的正文照常交付，但**不许**让下游把它当完整成功：
    // `stopReason` / `stopNote` 是这条事实的唯一出口（以前只有一个 `overflowStopped`
    // 布尔且没有任何消费方，于是计划 / 频道 / 归纳全按「正常收尾」处理）。
    return {
      phase: 'done',
      runId,
      content: String(deltaContent || ''),
      overflowStopped: true,
      stopReason: 'context_overflow',
      stopNote: '上下文已满：本轮到最后一轮为止的内容已交付，可能不完整。'
    };
  };

  // 订阅必须在 `agent.run.start` **之前**：否则第一轮增量丢。
  /** 最近一轮的 usage（`agent.usage` 事件）：只为「空回复」诊断用，不参与任何判定 */
  /** @type {any} */
  let lastUsage = null;
  /**
   * 本轮 `agent.usage` 的原始载荷（含供应商口径的缓存字段）+ 实际模型。
   *
   * core 把 usage 作为**事件**回流（账本不带供应商口径，见 `agent/driver.rs`），宿主这一层
   * 就是它唯一的转运点：不随 `llm_response` 一起交给下游，Renderer 的「本会话」
   * （LLM 请求 / Token / 缓存命中率 / 模型用量，见 `renderer-agent-context-ui.js`）与 planner
   * 的用量记账就永远读不到数 —— 面板上只剩 0 与破折号。**必须原样转发**，别在这里逐字段重建：
   * 缓存命中率靠 `prompt_tokens_details.cached_tokens` 这类字段，重建就会丢。
   * @type {{ usage: any, model: string } | null}
   */
  let roundUsage = null;
  const unsubscribeEvents =
    typeof bridge.onCoreEvent === 'function'
      ? bridge.onCoreEvent((event) => {
          if (!event) return;
          if (String(event.runId || '') !== runId) return;
          // 每轮 usage：core 以事件回流（账本不带供应商口径），成本统计只认这里
          if (event.type === 'agent.usage') {
            lastUsage = event.usage || null;
            // 一轮只认最后一份（同轮图片重发会换成第二次请求，前一次被拒的用量不再计）
            roundUsage = lastUsage
              ? { usage: lastUsage, model: String(event.model || '') }
              : null;
            if (event.usage) {
              try {
                recordLlmUsage(event.usage, event.model || (startParams && startParams.model) || '');
              } catch {
                // 记账失败不影响主链路
              }
            }
            return;
          }
          if (event.type !== 'agent.delta') return;
          if (event.content) deltaContent += String(event.content);
          if (event.reasoning) deltaReasoning += String(event.reasoning);
          runStall.note('llm_delta');
          onPhase('llm_delta', {
            runId,
            // `agent.delta` 不再带 round（core 侧那个字段恒为 null，已删）—— 轮次就是本循环自己的计数。
        round: llmRound,
            content: deltaContent,
            reasoning: deltaReasoning,
            contentChannel,
            hasToolCalls: false
          });
        })
      : () => {};

  try {
    runLog(
      `[dieyun:agent] run.start run=${runId} session=${runSessionLabel} source=${runSourceLabel} model=${model || ''}`
    );
    // 30s 采样：warn 只记一次；到 abort 阈值用既有的取消路径收尾。
    // 只在**主循环**里跑：`while` 的每个 await 都是它盯着的对象。
    stallTimer = setInterval(() => {
      const hit = runStall.check(Date.now(), runId);
      if (!hit) return;
      runLog(hit.message);
      if (hit.level === 'abort') {
        void bridge.invoke('agent.run.cancel', { runId }).catch(() => {});
      }
    }, 30000);
    if (stallTimer && typeof stallTimer.unref === 'function') stallTimer.unref();

    // `round.prepare` 必须在 `agent.run.start` **之前**挂上：core 在第一轮请求前就会问，
    // 晚了这一轮就拿不到注入（视觉 / 请求裁剪都要等下一次 run 才生效）。
    detachRoundPrepare = attachRoundPrepare(bridge, runId, async ({ round, messages } = {}) => {
      // round 是账本事实（core 给的）；老 core 没带就退回宿主自己的计数
      const roundNo = round == null ? llmRound : Number(round);
      const prepared = prepareRequestMessages(messages, roundNo);
      // 快照记**这一个请求真正发出去的形态**：装配（裁剪 / 视觉注入 / 思考回填）就发生在
      // 这里，之前的「回合开始记一份账本种子」看不出这一轮注入了什么。
      //
      // **不 await**：这里是 `round.prepare` 的返回路径，core 要等我们答复才发请求，而这一写
      // 是「序列化整份上下文 + 两次 sha256 + token 估算 + 一次 SQLite 写 + 保留裁剪」——
      // 压在每一轮发请求之前，等于让首字固定多等一次落库（`request-snapshot.js` 的 writer
      // 注释本来就写着「可以 await 也可以不 await」）。旁路账本失败只记日志，语义不变。
      runStall.note('llm_snapshot');
      void writeRequestSnapshot(
        { model, messages: prepared.messages, tools: startParams.tools || [] },
        roundNo
      ).catch(() => {});
      // 拿不到视觉能力（非多模态 / 未开 browserVision）时只回 messages，别谎报张数
      if (!browserVision) return { messages: prepared.messages };
      return { messages: prepared.messages, visionInjected: prepared.visionInjected };
    });

    // 账本种子就是宿主给的原文：请求级装配（裁剪 / 视觉注入 / 思考回填）已全部挪到
    // `round.prepare`，这里再处理一遍就是第二个装配点。
    if (!Array.isArray(startParams.messages)) startParams.messages = [];

    onPhase('start', { runId, model });

    /** 上一轮工具结果：非空表示下一次该调 `agent.run.tools` 回填。 */
    /**
   * 上一轮工具结果：非空表示下一次该调 `agent.run.tools` 回填。
   * 类型来自 Rust 的 `ToolResultInput`（`@contract`）—— 字段名漂了 `npm run check:js` 就红。
   * @type {import('../../types/core-contracts').ToolResultInput[] | null}
   */
  let pendingResults = null;

    /**
     * 这一次重发是不是**干净的一次**：只有 run 的第一条请求、且这一轮还没产出任何东西时成立。
     *
     * 为什么只认这一个窗口：`agent.run.start` 在 core 里只是「用 runId 建（覆盖）一份 RunState」，
     * 传输层失败时账本里还没有任何 assistant 轮，原样重发是安全的；而一旦出过增量 / usage，
     * 或者已经进过工具轮（`agent.run.tools` 会把工具结果记进账本），重发就会重复内容 /
     * 重复回填工具结果 —— 那种情况交给下游的断点续跑（`networkDisconnect` +「继续」）。
     */
    const canRestartCleanly = () =>
      llmRound === 0 &&
      pendingResults === null &&
      !deltaContent &&
      !deltaReasoning &&
      lastUsage === null;

    while (true) {
      await throwIfCancelled(bridge, runId, signal);
      deltaContent = '';
      deltaReasoning = '';
      // 每轮清零：拿不到 usage 的轮次就报 0，不许把上一轮的数字重复计一次
      roundUsage = null;
      onPhase('llm_request', { runId, model, round: llmRound });

      const method = pendingResults ? 'agent.run.tools' : 'agent.run.start';
      const params = pendingResults
        ? { results: pendingResults, ...transport() }
        : { ...startParams, ...transport() };
      runStall.note(method);
      // 首轮请求允许瞬断重连（网关重启 / 连接被掐断这类）：core 的传输层失败在这里
      // 就是一次 RPC 失败。**分类与退避只有 `llm-reconnect-retry` 那一份**，宿主不再
      // 另写判据 —— 这次之所以没兜住，就是因为它拿不到 core 的结构化码（见 llm.rs）。
      if (method === 'agent.run.start' && canRestartCleanly()) {
        phase = await runWithLlmReconnectRetry(
          () => invokeRunRpc(bridge, method, params, signal),
          {
            signal,
            // 每次失败都重新判一次：第一次尝试若已经吐过字，就不该再原样重发。
            isTransient: (err) => canRestartCleanly() && isTransientLlmError(err),
            baseDelayMs: retrySpec.llmRetryBaseMs,
            maxDelayMs: retrySpec.llmMaxRetryDelayMs,
            maxRetries: retrySpec.llmMaxRetries,
            maxWaitMs: retrySpec.llmReconnectMaxWaitMs,
            onWait: (info) => {
              reconnectAttempts += 1;
              // 等待也算进展：否则 RUN_STALL 会把一次合法的重连等待判成「卡死」。
              runStall.note('llm_reconnect_wait');
              const sec = Math.max(1, Math.round((Number(info.waitMs) || 0) / 1000));
              runLog(`模型接口连接中断，${sec}s 后自动重试（第 ${info.attempt} 次）`);
              onPhase('llm_reconnect_wait', {
                runId,
                round: llmRound,
                attempt: info.attempt,
                waitMs: info.waitMs,
                remainingMs: info.remainingMs,
                maxRetries: info.maxRetries,
                maxWaitMs: info.maxWaitMs,
                error: String((info.error && info.error.message) || info.error || '')
              });
            }
          }
        );
      } else {
        phase = await invokeRunRpc(bridge, method, params, signal);
      }
      runStall.note(`agent_run_${(phase && phase.phase) || 'unknown'}`);

      // 折叠是 core 的事：这里只消费它交上来的事实（UI / 遥测 / 归档）。
      await handleFoldFact({
        fact: phase && phase.compacted,
        compactMessages,
        runId,
        round: llmRound,
        onPhase,
        userData: opts.userData,
        sessionId: opts.sessionId
      });

      const delegates = Array.isArray(phase && phase.delegates) ? phase.delegates : [];
      const needTools = !!phase && phase.phase === 'need_tools';
      // 本轮收尾：toolCalls>0 时 UI 把流式正文挂成轮次旁白，=0 时把回答区切到正文阶段。
      // `usage` 随收尾一起发：这是「本会话」统计与 planner 用量的唯一数据来源（见 roundUsage
      // 注释）。模型取 core 回流的实际模型（供应商可能回落到别的变体），拿不到才用请求模型。
      onPhase('llm_response', {
        runId,
        round: llmRound,
        toolCalls: needTools ? delegates.length : 0,
        model: (roundUsage && roundUsage.model) || model,
        content: deltaContent,
        reasoning: deltaReasoning,
        usage: roundUsage ? roundUsage.usage : null,
        persistRound: true
      });
      llmRound += 1;

      if (!needTools) {
        // 上游把工具调用写成**文本**（`<| |DSML| | invoke name="…">` / `<tool_call>` 等）：
        // core 只认结构化 tool_calls，于是这一轮被当成「无工具的文字 = 正常收尾」，那条工具
        // 从未执行，而正文看起来像一段回答（2026-11-19 子 Agent 事故）。与下面「吞掉
        // tool_calls」同类，客户端补救不了，只留一条可对照的诊断日志。
        if (replyHasToolCallMarkup(deltaContent)) {
          runLog(
            '本轮正文里含残留工具调用标记（上游把 tool_call 写成了文本，如 <| |DSML| | invoke>）' +
              ' —— 那条工具没有执行；换能正常回结构化 tool_calls 的端点/中转后重跑'
          );
        }
        // 上游把工具调用吞掉时的**唯一可见信号**：这一轮既没有正文也没有思考，却有
        // completion_tokens。客户端补救不了 —— 同一份请求换一个供应商就正常回 tool_calls
        // （2026-11-17 实测：DY 中转的 deepseek-v4.1-flash 对任何「模型想调工具」的请求都回空
        // message，纯文本请求正常）。所以只留一条可对照的日志，别让它表现成「模型什么都没说」。
        // 判据里必须带 completion_tokens > 0：否则「这轮本来就没话」的收尾（中止 / 空 fixtures）
        // 也会被误报成上游故障。
        if (!String(deltaContent || '').trim() && !String(deltaReasoning || '').trim()) {
          const completion = Number(
            (lastUsage && (lastUsage.completion_tokens ?? lastUsage.completionTokens)) || 0
          );
          if (completion > 0) {
            runLog(
              `本轮上游返回空回复（无正文 / 无思考 / 无工具调用，completion_tokens=${completion}）` +
                ' —— 常见于中转把 tool_calls 吞掉（DSML→tool_calls 翻译失败）'
            );
          }
        }
        break;
      }

      onPhase('delegate_start', { runId, delegates });
      runStall.note('delegate');
      runToolCalls += delegates.length;
      // 工具段是唯一能长时间没有回音的地方（其余段都有超时）。先记「谁在跑」：
      // trace 只写**已完成**的工具，挂住的那个名字在库里看不见，RUN_STALL 又只报 stage=delegate。
      runLog(
        `工具执行: ${delegates.map((d) => (d && d.name) || 'tool').join(', ') || '（空）'}`
      );
      pendingResults = capDelegateResults(
        await executeDelegateBatch(delegates, delegateTool, onPhase, runId, signal),
        (getAgentLimits(opts.userData, opts.contextTierId) || {}).toolResultMaxJson
      );
      await throwIfCancelled(bridge, runId, signal);
    }

    if (!phase || phase.phase !== 'done') {
      throw new Error(phase?.message || `agent.run 未知阶段: ${phase?.phase || 'null'}`);
    }
    // 账本以宿主给的 runId 为准；若 core 没回（老版本），补上一份，下游按 runId 归因。
    onPhase('done', { ...phase, runId: phase.runId || runId });
    runEndReason = phase && phase.hitRoundLimit ? 'round_limit' : 'completed';

    if (opts.turnEndSynthesis) {
      return applyTurnEndSynthesis({
        done: phase,
        llm,
        signal,
        onPhase,
        userData: opts.userData,
        model: model || startParams.model,
        // 汇总的 LLM 请求也走 core（`llm.complete`）；coreBridge 用来订阅它自己的增量
        coreBridge: bridge,
        fetchSynthesisOnce: opts.fetchSynthesisOnce
      });
    }
    return phase;
  } catch (err) {
    if (isCancelledRpcError(err)) {
      runEndReason = abortReasonCode() === 'RUN_SUPERSEDED' ? 'superseded' : 'aborted';
      await abortSidecarRun(bridge, runId);
      throw createAbortError();
    }
    if (isContextOverflowError(err)) {
      runEndReason = 'context_overflow';
      // 溢出 = 估算已不准：折叠现在在 core 内部（发请求之前），Node 没有第二次机会。
      return await stopForOverflow({ llmError: String(err.message || err) });
    }
    // 自动重连过就把这件事说清楚：用户看到的不该和「一次都没试」一模一样。
    // （IPC 会丢掉 `err.code`，但文案会原样带过去；`已自动重连` 这个前缀因此是
    //  `llm-reconnect-retry.isTransientLlmError` 认的**自有**标记，不是上游文案。）
    const failure =
      reconnectAttempts > 0 && err instanceof Error
        ? Object.assign(
            new Error(`已自动重连 ${reconnectAttempts} 次仍未恢复：${err.message}`),
            // eslint-disable-next-line no-undef -- Error 上的 code 是 core-bridge 挂的（非标准字段）
            { code: /** @type {any} */ (err).code || '', cause: err }
          )
        : err;
    onPhase('loop_failed', {
      checkpoint: {
        runId,
        model,
        messages: Array.isArray(startParams.messages) ? startParams.messages : [],
        tools: Array.isArray(startParams.tools) ? startParams.tools : []
      },
      error: failure.message || String(failure)
    });
    runEndReason = 'error';
    throw failure;
  } finally {
    activeLoops.delete(loopTicket);
    if (stallTimer) clearInterval(stallTimer);
    unsubscribeEvents();
    detachRoundPrepare();
    if (browserVision) clearPendingVisionImages(runId);
    // run 生命周期的**唯一**落点：日志里必须能对上「什么时候结束、为什么结束、跑了几轮」。
    const supersededNote =
      runEndReason === 'superseded' ? ` supersededBy=${String((/** @type {any} */ (signal).reason || {}).message || '')}` : '';
    runLog(
      `[dieyun:agent] run.end run=${runId} session=${runSessionLabel} source=${runSourceLabel}` +
        ` reason=${runEndReason} rounds=${llmRound} tools=${runToolCalls}` +
        ` durationMs=${Date.now() - runStartedAt}${supersededNote}`
    );
  }
}

function resolveChatUrl(baseUrl) {
  // 端点拼接的单一来源是 llm-request.js（裸 host 补 /v1、已含版本段只补资源路径、
  // Azure 的 ?api-version= 查询串不二次拼接）；此处仅负责本模块的「必填」语义。
  const url = resolveLlmEndpoint(baseUrl, 'chat');
  if (!url) throw new Error('LLM baseUrl 未配置');
  return url;
}

module.exports = {
  runRustAgentLoop,
  createRunStallWatchdog,
  setLoopRunnerLog,
  getActiveAgentLoopCount,
  resolveChatUrl,
  applyResolvedLoopSpec,
  backfillReasoningContent
};
