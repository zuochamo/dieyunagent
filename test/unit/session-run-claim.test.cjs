'use strict';
/**
 * 会话写入权（`src/agent/run-cancel-registry.js:claimSessionRun`）的契约。
 *
 * 守的是 2026-12-07 的 P0 现场：一个 run 在跑的同时用户又发了 4 条消息、各起一个 run，
 * **五个 run 同时往同一会话写**，trace / 正文 / 工具结果交错 —— 用户看到「回答说到一半断掉、
 * 随后又冒出无关内容」，上下文被真正写坏。Renderer 的 `sessionActiveRuns` 只是 UI 镜像
 * （冻结 / 丢事件 / 重载都会分叉），所以写入权必须在 Main 侧、由这一份登记表守住。
 */
const assert = require('node:assert/strict');

const {
  claimSessionRun,
  getSessionRunOwner
} = require('../../src/agent/run-cancel-registry');

function deferred() {
  let resolve = () => {};
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test('没有旧 run 时直接取到写入权，settled 立即完成', async () => {
  const claimed = claimSessionRun('s1', { label: 'a1', abort() {} });
  assert.deepEqual(claimed.superseded, []);
  await claimed.settled; // 不应挂住
  assert.equal(getSessionRunOwner('s1').label, 'a1');
  claimed.release();
  assert.equal(getSessionRunOwner('s1'), null);
});

test('新 run 顶掉旧 run：旧 run 收到 RUN_SUPERSEDED，新 run 等它收尾才拿到 settled', async () => {
  const aborts = [];
  const first = claimSessionRun('s2', {
    label: 'run-old',
    abort: (reason) => aborts.push(reason)
  });
  const second = claimSessionRun('s2', {
    label: 'run-new',
    abort: () => {
      throw new Error('新 owner 不该被 abort');
    }
  });
  assert.deepEqual(second.superseded, ['run-old'], '必须报出被顶掉的那条');
  assert.equal(aborts.length, 1, '旧 run 必须收到一次 abort');
  assert.equal(aborts[0].code, 'RUN_SUPERSEDED');
  assert.equal(aborts[0].name, 'AbortError');

  let settledDone = false;
  void second.settled.then(() => {
    settledDone = true;
  });
  await Promise.resolve();
  assert.equal(settledDone, false, '旧 run 还没收尾时不许放新 run 跑');

  first.release(); // 旧 run 的 finally
  await second.settled;
  assert.equal(settledDone, true);
});

test('被顶掉的旧 run 收尾时不擦掉新 run 的登记', () => {
  const first = claimSessionRun('s3', { label: 'run-old', abort() {} });
  const second = claimSessionRun('s3', { label: 'run-new', abort() {} });
  first.release();
  assert.equal(getSessionRunOwner('s3').label, 'run-new', '写入权仍在新的那条 run 手上');
  second.release();
  assert.equal(getSessionRunOwner('s3'), null);
});

test('不同会话互不影响；没有 sessionId 时是空操作（子 Agent / 匿名 run）', async () => {
  const a = claimSessionRun('sa', { label: 'a', abort() {} });
  const b = claimSessionRun('sb', { label: 'b', abort() {} });
  assert.deepEqual(b.superseded, []);
  assert.equal(getSessionRunOwner('sa').label, 'a');

  const anonymous = claimSessionRun('', { label: 'x', abort() {} });
  assert.deepEqual(anonymous.superseded, []);
  await anonymous.settled;
  anonymous.release();

  a.release();
  b.release();
});

test('同一会话连开三条：后到的每条都只顶掉「当前那一条」', async () => {
  const aborted = [];
  const one = claimSessionRun('s4', { label: 'r1', abort: () => aborted.push('r1') });
  const two = claimSessionRun('s4', { label: 'r2', abort: () => aborted.push('r2') });
  const three = claimSessionRun('s4', { label: 'r3', abort: () => aborted.push('r3') });
  assert.deepEqual(two.superseded, ['r1']);
  assert.deepEqual(three.superseded, ['r2']);
  assert.deepEqual(aborted, ['r1', 'r2']);
  assert.equal(getSessionRunOwner('s4').label, 'r3');

  one.release();
  two.release();
  three.release();
  assert.equal(getSessionRunOwner('s4'), null);
});
