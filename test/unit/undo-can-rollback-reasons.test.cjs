'use strict';

/**
 * 「这一轮能不能撤回」的理由码 + 撤回界面的静默失败回归。
 *
 * 现场（2026-12-06）：SSH 会话里点「撤回本轮」，**消息删了、文件改动一点没动、界面一句提示都没有**，
 * 用户以为是 worktree 的锅。真因是两处静默：
 *   1. `withdrawUserTurn` 用 `msg.meta || resolveUserFooterMeta(...)` 取 `undoTurnId` —— 重载后的
 *      user 消息一定有 meta（哪怕只存了 inputText），于是短路，`undoTurnId` 恒为 undefined；
 *      而它其实落在**助手消息**的 meta 里（落库的 user 消息不带）。
 *   2. 取不到 / 判不能撤回时直接 `return`，连一句「文件没撤」都不说。
 *
 * 所以这里钉两件事：理由码必须是单一来源地判（`describeCanRollback`），界面不许再静默跳过。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTurnUndoService } = require('../../src/undo/turn-undo-service');
const { describeCommittedTurn } = require('../../src/gateway/handlers/undo');

const SESSION = 's-can-rollback';

function newService() {
  // 不传 userDataPath → 不落盘，纯内存
  return createTurnUndoService();
}

async function beginAndFinalize(svc, turnId) {
  await svc.beginTurn({ sessionId: SESSION, turnId });
  svc.finalizeTurn({ sessionId: SESSION, turnId });
}

describe('undo.can_rollback 的理由码（single source: describeCanRollback）', () => {
  it('栈顶且已收尾 → 可以撤，理由为空', async () => {
    const svc = newService();
    await beginAndFinalize(svc, 't1');
    assert.deepEqual(svc.describeCanRollback(SESSION, 't1'), { can: true, reason: '' });
    assert.equal(svc.canRollback(SESSION, 't1'), true, 'canRollback 必须与 describeCanRollback 同源');
  });

  it('该轮之后还有更新的一轮 → not-latest（只能从最后一轮往前撤）', async () => {
    const svc = newService();
    await beginAndFinalize(svc, 't1');
    await beginAndFinalize(svc, 't2');
    assert.deepEqual(svc.describeCanRollback(SESSION, 't1'), { can: false, reason: 'not-latest' });
    assert.deepEqual(svc.describeCanRollback(SESSION, 't2'), { can: true, reason: '' });
  });

  it('这一轮还没收尾（正在跑）→ not-finalized，不许报成「之后有更新的一轮」', async () => {
    const svc = newService();
    await beginAndFinalize(svc, 't1');
    await svc.beginTurn({ sessionId: SESSION, turnId: 't2' });
    assert.deepEqual(svc.describeCanRollback(SESSION, 't2'), { can: false, reason: 'not-finalized' });
  });

  it('已经撤回过 → already-rolled-back；没有记录 → no-record', async () => {
    const svc = newService();
    await beginAndFinalize(svc, 't1');
    svc.commitRollback({ sessionId: SESSION, turnId: 't1' });
    assert.deepEqual(svc.describeCanRollback(SESSION, 't1'), { can: false, reason: 'already-rolled-back' });
    assert.deepEqual(svc.describeCanRollback(SESSION, 'nope'), { can: false, reason: 'no-record' });
  });
});

describe('撤回报告：代码退了，产物没退必须说清（describeCommittedTurn）', () => {
  it('撤掉了别处分支上的提交 → 必须点明「构建产物/服务不会一起回退」', () => {
    const r = describeCommittedTurn({
      reset: false,
      headAtStart: 'a1686fc1',
      commits: ['f50e6db2'],
      branch: 'dieyun/agent-sess-91906a78-main',
      integrations: [{ branch: 'master', path: '/srv/app', ok: true, commit: 'a5ea1049' }]
    });
    assert.match(r.notice, /revert 掉本轮提交/);
    assert.match(r.notice, /产物不会一起回退/);
    assert.match(r.notice, /重新构建并重启/);
  });

  it('只有分支 reset（没碰主目录）→ 不加那句，免得白吵', () => {
    const r = describeCommittedTurn({
      reset: true,
      headAtStart: 'a1686fc1',
      commits: ['f50e6db2'],
      branch: 'dieyun/agent-x-main',
      integrations: []
    });
    assert.match(r.notice, /已从「dieyun\/agent-x-main」分支退回到 a1686fc1/);
    assert.ok(!/产物不会一起回退/.test(r.notice));
  });

  it('别处 revert 是 noop / 失败 → 不算「撤掉了」，也就不提产物', () => {
    const r = describeCommittedTurn({
      reset: false,
      headAtStart: 'a1686fc1',
      commits: ['f50e6db2'],
      branch: 'b',
      integrations: [
        { branch: 'master', path: '/srv/app', ok: true, noop: true },
        { branch: 'dev', path: '/srv/dev', ok: false, error: '索引里有已暂存改动' }
      ]
    });
    assert.ok(!/产物不会一起回退/.test(r.notice));
  });

  it('只有合并提交 → 仍然是 warning（不知道反做哪几个补丁）', () => {
    const r = describeCommittedTurn({ skipped: 'merge-only', commits: [], integrations: [] });
    assert.match(r.warning, /只有合并提交/);
  });
});

describe('撤回界面的静默失败回归（renderer-chat-bubbles#withdrawUserTurn）', () => {
  const SRC = fs.readFileSync(
    path.join(__dirname, '..', '..', 'src', 'renderer', 'renderer-chat-bubbles.js'),
    'utf8'
  );
  const start = SRC.indexOf('async function withdrawUserTurn(');
  assert.ok(start > 0, '没找到 withdrawUserTurn');
  const raw = SRC.slice(start, SRC.indexOf('\nfunction ', start + 10));
  // 注释里会引用「以前的写法」当反例，比对前先去掉整行注释
  const body = raw
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');

  it('undoTurnId 必须取自合并后的页脚 meta（助手消息里才有它）', () => {
    assert.match(body, /const meta = resolveUserFooterMeta\(msg, msgIndex\);/);
    assert.ok(
      !/msg\.meta\s*\|\|\s*resolveUserFooterMeta/.test(body),
      '不许再写 `msg.meta || resolveUserFooterMeta(...)`：重载后 user meta 只存 inputText，会把 undoTurnId 短路成 undefined'
    );
  });

  it('撤不回文件时必须给出提示（不许静默 return）', () => {
    assert.ok(!/if \(!undoTurnId\) return;/.test(body), '取不到 turnId 时必须说清为什么没撤文件');
    assert.ok(!/if \(!prep\.canRollbackFiles\) return;/.test(body), '判不能撤回时也必须说清原因');
    assert.match(body, /showAgentToast\('文件未撤回'/, '要有「文件未撤回」这句实话');
    assert.match(body, /not-latest/, '理由码要参与组装人话');
  });
});
