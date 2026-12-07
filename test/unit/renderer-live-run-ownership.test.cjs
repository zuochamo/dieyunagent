'use strict';

/**
 * 「被新消息顶掉的旧 run」不许改新 run 的状态（2026-12-07 并发 run 现场）。
 *
 * 现场链路：
 *   Main 的会话单写者（`run-cancel-registry.claimSessionRun`）在新 run 到达时 abort 旧 run，
 *   并等它真正收尾；而 Renderer 的 `sessionActiveRuns` 是**按会话唯一**的一张表 ——
 *   那一刻表里放的已经是新 run（`installSendRunShell` 在发 IPC 之前就写了）。
 *   旧 run 的 AbortError 收尾若不加归属判定，会三件事全落在新 run 头上：
 *     ① 往**新**气泡里写「已停止生成。」+ 旧 trace（`resolveRunPlaceholder` 的 live 优先）；
 *     ② 把**新** run 的登记标成 `finished` → 此后整轮 progress / 思考流 /
 *        `maybeSaveRunningTraceCheckpoint` 全部早退（`dispatchAgentRunEvent` 首行就 return）；
 *     ③ 把用户**没停**的排队消息按 `user_stop` 暂停。
 *
 * 判据收敛成一件小事：`finalizeAssistantBubble` 的 `ownerRunId`（见 `ownedLiveRun`）。
 * 这些是浏览器脚本（没有 module.exports），用 `new Function` + 极简桩来验，
 * 手法同 `renderer-chat-load-mode.test.cjs`。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', '..', 'src', 'renderer');
const LIVE_RUN_SOURCE = fs.readFileSync(path.join(DIR, 'renderer-chat-live-run.js'), 'utf8');
const SEND_SOURCE = fs.readFileSync(path.join(DIR, 'renderer-agent-send.js'), 'utf8');

/** 从浏览器脚本里摘一个顶层函数（脚本没有导出，整文件 eval 要的桩太多）。 */
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `没找到 function ${name}`);
  const end = src.indexOf('\n}', start);
  assert.ok(end > start, `function ${name} 没闭合`);
  return src.slice(start, end + 2);
}

/** 极简元素桩：只提供本函数会碰的两个成员。 */
function makeEl(name) {
  return { name, isConnected: true, classList: { add() {}, remove() {} } };
}

/**
 * 用给定的 `sessionActiveRuns`（真 Map）装载这三个函数，并记录「全局 UI 副作用」的调用次数 ——
 * 侧效本身就是断言对象（被顶掉的旧 run 一次都不许做）。
 */
function loadLiveRun(map) {
  const body = [
    extractFn(LIVE_RUN_SOURCE, 'ownedLiveRun'),
    extractFn(LIVE_RUN_SOURCE, 'resolveRunPlaceholder'),
    extractFn(LIVE_RUN_SOURCE, 'finalizeAssistantBubble')
  ].join('\n');
  const calls = { rendered: [], removedStray: 0, collapsed: 0, scrolled: 0 };
  const factory = new Function(
    'sessionActiveRuns',
    'findAssistantLoadingBubble',
    'renderAssistantBubbleContent',
    'removeStrayAssistantLoadingBubbles',
    'collapseChatThinkingTraces',
    'scrollChatToBottom',
    'checkpointRestoreOptsForLastTurn',
    `${body}
     return { ownedLiveRun, finalizeAssistantBubble };`
  );
  const api = factory(
    map,
    () => null, // findAssistantLoadingBubble：本用例不靠 DOM
    (el, opts) => calls.rendered.push({ el, opts }),
    () => {
      calls.removedStray += 1;
    },
    () => {
      calls.collapsed += 1;
    },
    () => {
      calls.scrolled += 1;
    },
    () => null
  );
  return { ...api, calls };
}

test('归属不同：旧 run 的收尾不许写新 run 的气泡、不许把新 run 标成 finished', () => {
  const oldEl = makeEl('old-run-bubble');
  const newEl = makeEl('new-run-bubble');
  const live = { runId: 'run-new', placeholderEl: newEl, trace: [{ phase: '新 run 的思考' }] };
  const { finalizeAssistantBubble, calls } = loadLiveRun(new Map([['sid-1', live]]));

  const el = finalizeAssistantBubble('sid-1', oldEl, {
    content: '已停止生成。',
    trace: [{ phase: '旧 run 的思考' }],
    stopped: true,
    ownerRunId: 'run-old'
  });

  assert.equal(el, oldEl, '只许写这一轮自己的占位气泡');
  assert.equal(live.finished, undefined, '不许把新 run 标成 finished');
  assert.deepEqual(
    live.trace.map((t) => t.phase),
    ['新 run 的思考'],
    '不许覆盖新 run 的 trace'
  );
  assert.equal(live.placeholderEl, newEl, '不许改写新 run 的气泡引用');
  // 全局 UI 副作用（清别人的 loading 气泡 / 折叠别人的思考区 / 拽到底）一律不做
  assert.equal(calls.removedStray, 0, '不许清掉新 run 的 loading 气泡');
  assert.equal(calls.collapsed, 0, '不许折叠新 run 的思考区');
  assert.equal(calls.scrolled, 0, '不许替新 run 拽到底');
});

test('归属相同：照旧收尾，并把 live 标成 finished（用户自己按停止）', () => {
  const existing = { runId: 'run-same', placeholderEl: makeEl('same'), trace: [] };
  const { finalizeAssistantBubble, calls } = loadLiveRun(new Map([['sid-2', existing]]));

  const el = finalizeAssistantBubble('sid-2', makeEl('fallback'), {
    content: '已停止生成。',
    trace: [],
    stopped: true,
    ownerRunId: 'run-same'
  });

  assert.equal(el, existing.placeholderEl, '自己这条仍走 live 优先（与改前一致）');
  assert.equal(existing.finished, true);
  assert.equal(calls.removedStray, 1);
  assert.equal(calls.scrolled, 1);
});

test('老调用方不带 ownerRunId：语义不变（表里这条就是自己）', () => {
  const existing = { runId: 'run-x', placeholderEl: makeEl('x'), trace: [] };
  const { finalizeAssistantBubble } = loadLiveRun(new Map([['sid-3', existing]]));

  const el = finalizeAssistantBubble('sid-3', makeEl('fallback'), { content: '好了', trace: [] });
  assert.equal(el, existing.placeholderEl);
  assert.equal(existing.finished, true);
});

test('登记还没拿到 runId（resume / 刚装机）：认作自己这条，不许误判成「别人的 run」', () => {
  const existing = { runId: '', placeholderEl: makeEl('resume'), trace: [] };
  const { ownedLiveRun } = loadLiveRun(new Map([['sid-4', existing]]));
  assert.equal(ownedLiveRun('sid-4', 'run-whatever'), existing);
  // 没有登记时也不炸（老语义：返回 null，调用方自己决定怎么办）
  assert.equal(ownedLiveRun('sid-none', 'run-whatever'), null);
});

test('本轮的占位气泡已经不在了：返回 null（不写别人，也不炸）', () => {
  const live = { runId: 'run-new', placeholderEl: makeEl('new'), trace: [] };
  const { finalizeAssistantBubble } = loadLiveRun(new Map([['sid-5', live]]));
  const gone = { ...makeEl('gone'), isConnected: false };
  assert.equal(
    finalizeAssistantBubble('sid-5', gone, {
      content: '已停止生成。',
      trace: [],
      stopped: true,
      ownerRunId: 'run-old'
    }),
    null
  );
  assert.equal(live.finished, undefined);
});

test('发送侧接线：abort 收尾按归属分支，两条分支都把 ownerRunId 传下去', () => {
  const body = extractFn(SEND_SOURCE, 'handleSendAgentError');
  // 队列暂停与 STOPPED 事件都必须在「这条 run 拥有会话」时才做
  assert.match(body, /const ownedByThisRun = liveMatchesThisRun/);
  assert.match(body, /ownedByThisRun && typeof pauseComposerQueueAfterUserStop === 'function'/);
  assert.match(body, /if \(ownedByThisRun\) \{\r?\n\s+emitAgentRunEvent\(/);
  // 停止 / 失败两条收尾分支都要把归属交给 finalizeAssistantBubble
  const ownerPassed = body.match(/ownerRunId: agentRunId/g) || [];
  assert.equal(ownerPassed.length, 2, `停止 / 失败两条分支都要传 ownerRunId，实际 ${ownerPassed.length}`);
});
