'use strict';
/**
 * `applyAgentRunEventToLive` 的准备区（prep）语义（`src/agent/run-events.js`）。
 *
 * 守的是一个真实报障（2026-12-01）：SSH 会话里切回一个**还在跑**的对话，思考区整块不见、
 * 只剩准备区骨架在动（用户描述「只有晃动的效果」），再切一次又好了。
 *
 * 根因：准备区更新不许盖掉已经流出来的思考，而旧实现只在「first 那次 prep」守住了
 * —— 判据里带了 `live.inPrepPhase === false`，可每个 prep 事件都会把它置回 true，
 * 于是**第二次** prep 更新就把 `live.trace` 换成 prep 单行。SSH 会话里
 * `remote_core`（远程索引）这一步每轮都会补若干 prep 事件，且常常晚于首个思考到达。
 */
const assert = require('node:assert/strict');

const { AGENT_RUN_EVENT_TYPES, createAgentRunEvent, applyAgentRunEventToLive } = require('../../src/agent/run-events');

const PREP_STEPS = [{ id: 'remote_core', label: '远程索引', status: 'active' }];

function prepTrace(steps = PREP_STEPS) {
  return [{ round: 0, phase: 'prep', thought: '准备中', fullThought: '准备中', tools: [], prepSteps: steps }];
}

function thinkingTrace(text = '先看远端目录') {
  return [{ round: 1, thought: text, fullThought: text, tools: [] }];
}

function event(type, fields = {}) {
  return createAgentRunEvent(type, { sessionId: 's-1', ...fields });
}

function liveWith(trace) {
  return { runId: 'run-1', trace, streamContent: '', finished: false, inPrepPhase: false };
}

test('真思考已流出后，连续多次 prep 更新都不许把思考区换掉', () => {
  const live = liveWith(thinkingTrace());
  // 第一次 prep 更新
  applyAgentRunEventToLive(
    live,
    event(AGENT_RUN_EVENT_TYPES.PREP, { trace: prepTrace(), meta: { prepSteps: PREP_STEPS } })
  );
  assert.equal(live.trace.length, 1);
  assert.equal(live.trace[0].phase, undefined, '第一次 prep 就不该盖掉思考');

  // 第二次：旧实现正是在这里把 live.trace 换成 prep 单行（inPrepPhase 已被上一次置 true）
  applyAgentRunEventToLive(
    live,
    event(AGENT_RUN_EVENT_TYPES.PREP, {
      trace: prepTrace([{ id: 'remote_core', label: '远程索引', status: 'done' }]),
      meta: { prepSteps: [{ id: 'remote_core', label: '远程索引', status: 'done' }] }
    })
  );
  assert.equal(live.trace[0].thought, '先看远端目录', '思考必须还在');
  assert.equal(live.inPrepPhase, false, '有真思考时不许回到准备区状态');
});

test('准备阶段（手上只有 prep 行）时 prep 更新照常推进步骤', () => {
  const live = liveWith(prepTrace([{ id: 'remote_core', label: '远程索引', status: 'pending' }]));
  applyAgentRunEventToLive(
    live,
    event(AGENT_RUN_EVENT_TYPES.PREP, {
      trace: prepTrace([{ id: 'remote_core', label: '远程索引', status: 'done' }]),
      meta: { prepSteps: [{ id: 'remote_core', label: '远程索引', status: 'done' }] }
    })
  );
  assert.equal(live.inPrepPhase, true, '准备阶段本身就是 prep');
  assert.equal(live.trace[0].phase, 'prep');
  assert.equal(live.prepSteps[0].status, 'done', '步骤状态要跟着更新');
});

test('真思考一到，准备区就结束；随后的 prep 事件不再把它拉回 prep 状态', () => {
  const live = liveWith(prepTrace());
  applyAgentRunEventToLive(live, event(AGENT_RUN_EVENT_TYPES.PREP, { trace: prepTrace(), meta: { prepSteps: PREP_STEPS } }));
  assert.equal(live.inPrepPhase, true);

  applyAgentRunEventToLive(live, event(AGENT_RUN_EVENT_TYPES.TRACE, { trace: thinkingTrace() }));
  assert.equal(live.inPrepPhase, false, '真思考到达即结束准备区');
  assert.equal(live.trace[0].thought, '先看远端目录');

  // 一个晚到的 prep 事件（SSH remote_core 常见）
  applyAgentRunEventToLive(live, event(AGENT_RUN_EVENT_TYPES.PREP, { trace: prepTrace(), meta: { prepSteps: PREP_STEPS } }));
  assert.equal(live.trace[0].thought, '先看远端目录', '晚到的 prep 不许覆盖思考');
  assert.equal(live.inPrepPhase, false);
});

test('没有 trace 的事件不碰思考（RUN_START / TOOL）', () => {
  const live = liveWith(thinkingTrace());
  applyAgentRunEventToLive(live, event(AGENT_RUN_EVENT_TYPES.RUN_START, {}));
  assert.equal(live.trace[0].thought, '先看远端目录');
  applyAgentRunEventToLive(live, event(AGENT_RUN_EVENT_TYPES.TOOL, { tool: { name: 'host_exec' } }));
  assert.equal(live.trace[0].thought, '先看远端目录');
});

test('显式空 trace 的事件也不许清空已流出的思考', () => {
  // `createAgentRunEvent` 对缺省 trace 给 undefined（不覆盖），但调用方显式传 [] 会落到赋值分支；
  // 一轮里出现一次就够把思考区清空 —— 与 prep 那次同一个观感。
  const live = liveWith(thinkingTrace());
  applyAgentRunEventToLive(live, event(AGENT_RUN_EVENT_TYPES.TRACE, { trace: [] }));
  assert.equal(live.trace.length, 1, '思考不许被空 trace 清掉');
  assert.equal(live.trace[0].thought, '先看远端目录');

  // 手上本来就没有思考时，空 trace 照常落地（准备阶段的正常状态）
  const empty = liveWith([]);
  applyAgentRunEventToLive(empty, event(AGENT_RUN_EVENT_TYPES.TRACE, { trace: [] }));
  assert.deepEqual(empty.trace, []);
});
