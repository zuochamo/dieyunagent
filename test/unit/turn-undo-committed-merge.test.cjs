'use strict';
/**
 * 「撤回成功、代码没撤」第二起（2026-11-30 实测）：本轮把改动 `git commit` 了，还 `git merge --no-ff`
 * 合进了主目录。撤回只回滚工作区，于是界面报「已恢复 N 个文件」，用户项目（master）原封不动。
 *
 * 这里钉住 `turn-tree.js#undoCommittedTurn` 的四条语义（夹具是假 git，只实现用到的命令）：
 *   1) 本轮提交过 → 当前分支 `reset --soft` 回回合开始提交（工作区不动，内容由 rollbackToTree 还原）；
 *   2) 这些提交已被别的分支包含（模型 merge 进了主目录）→ 在那条分支的检出目录里 `git revert`
 *      （不改历史；只反做本轮那几个补丁）；
 *   3) 目标检出目录有未提交改动 / revert 冲突 → 不动那块，如实报错（不许装作成功）；
 *   4) 回合开始提交已不是祖先（force-push / 换分支）→ 不 reset，报 skipped。
 */
const assert = require('node:assert/strict');

const { undoCommittedTurn } = require('../../src/git/turn-tree');

const WT = '/srv/app/.dieyun/worktrees/sess-1/main';
const REPO = '/srv/app';

function ok(stdout = '') {
  return { ok: true, code: 0, stdout, stderr: '' };
}
function fail(stderr = '') {
  return { ok: false, code: 1, stdout: '', stderr };
}

/**
 * 假世界：两条本地分支各有一个检出目录（会话副本 + 主目录），回合开始提交 `turn-start`，
 * 本轮提交 `c2`(新) / `c1`(旧)，已合进 master（`turn-tip` 是 master 的祖先）。
 */
function makeWorld(opts = {}) {
  const state = {
    roots: {
      [WT]: { head: 'turn-tip', branch: 'dieyun/agent-sess-1-main', dirty: false, staged: false },
      [REPO]: {
        head: 'master-tip',
        branch: 'master',
        // 未暂存改动（主目录常年躺着 `M .dieyun/memory.md`）：不该挡撤回，也不该被冲掉
        dirty: !!opts.masterDirty,
        // 已暂存改动：会让 revert 结果和用户的暂存搅在一个提交里 → 挡
        staged: !!opts.masterStaged
      }
    },
    branches: opts.branches || ['dieyun/agent-sess-1-main', 'master'],
    worktrees: opts.worktrees || [
      { path: WT, branch: 'dieyun/agent-sess-1-main' },
      { path: REPO, branch: 'master' }
    ],
    turnCommits: opts.turnCommits || ['c2', 'c1'],
    /** 分支短名 → 头提交（`merge-base --is-ancestor` 的第二个参数就是分支名） */
    branchHead: opts.branchHead || { 'dieyun/agent-sess-1-main': 'turn-tip', master: 'master-tip' },
    /** 头提交 → 它包含的提交（祖先判定简化表） */
    contains: opts.contains || {
      'turn-start': ['turn-start'],
      'turn-tip': ['turn-start', 'turn-tip'],
      'master-tip': ['turn-start', 'turn-tip', 'master-tip'],
      'backup-tip': ['turn-start', 'turn-tip', 'master-tip', 'backup-tip']
    },
    ancestor: opts.ancestor !== false,
    conflict: !!opts.conflict,
    revertedAlready: !!opts.revertedAlready,
    revertMessage: opts.revertMessage || 'revert: 撤回 t1',
    calls: []
  };
  const isAncestor = (a, b) => {
    if (!state.ancestor) return false;
    const head = state.branchHead[b] || b;
    return (state.contains[head] || []).includes(a);
  };
  const porcelain = () =>
    state.worktrees.map((w) => `worktree ${w.path}\nHEAD x\nbranch refs/heads/${w.branch}\n`).join('\n') + '\n';

  function run(root, args) {
    const [cmd, ...rest] = args;
    const st = state.roots[root];
    state.calls.push({ root, cmd, args: rest });
    if (!st) return fail(`unknown root ${root}`);
    switch (cmd) {
      case 'rev-parse':
        if (rest[0] === 'HEAD') return ok(`${st.head}\n`);
        if (rest[0] === '--abbrev-ref') return ok(`${st.branch}\n`);
        return ok('');
      case 'merge-base':
        if (rest[0] === '--is-ancestor') return isAncestor(rest[1], rest[2]) ? ok() : fail('not ancestor');
        return ok('');
      case 'rev-list':
        return ok(state.turnCommits.map((c) => `${c}\n`).join(''));
      case 'reset':
        if (rest[0] === '--soft') st.head = rest[1];
        return ok();
      case 'for-each-ref':
        return ok(state.branches.map((b) => `${b}\n`).join(''));
      case 'worktree':
        return ok(porcelain());
      case 'status':
        return ok(st.dirty ? ' M packages/a.ts\n' : '');
      case 'log':
        // 重试幂等：这条分支上已经有带同一句提交信息的撤回提交
        return ok(state.revertedAlready ? `${state.revertMessage || 'revert: 撤回 t1'}\n` : '');
      case 'revert':
        if (rest[0] === '--no-commit') {
          if (state.conflict) return fail('CONFLICT (content): packages/a.ts');
          st.staged = true;
          return ok();
        }
        st.staged = false; // --abort / --quit
        return ok();
      case 'diff':
        // `diff --cached --quiet`：索引里有东西 = exit 1
        return st.staged ? fail() : ok();
      case 'commit':
        st.staged = false;
        st.head = 'revert-sha';
        return ok();
      case '-c': {
        // `-c user.name=... -c user.email=... commit -q --no-verify -m <msg>`
        if (rest.includes('commit')) {
          st.staged = false;
          st.head = 'revert-sha';
          return ok();
        }
        return ok();
      }
      default:
        return ok();
    }
  }

  const targetAt = (root) => ({
    kind: 'local',
    root,
    run: async (args) => run(root, args),
    textOrEmpty: async (args) => {
      const r = run(root, args);
      return r.ok ? String(r.stdout || '').replace(/\r\n/g, '\n').trim() : '';
    },
    atRoot: (next) => targetAt(next)
  });

  return {
    target: targetAt(WT),
    state,
    /** 某个目录上跑过的 git 子命令（按顺序） */
    callsOn: (root) => state.calls.filter((c) => c.root === root)
  };
}

describe('撤回：本轮提交过 / 已合进主目录时也要真的撤掉', () => {
  it('提交只在本轮分支上 → reset --soft 回回合开始提交，不去动别人', async () => {
    const world = makeWorld({ ancestor: true });
    world.state.worktrees = [{ path: WT, branch: 'dieyun/agent-sess-1-main' }];
    world.state.branches = ['dieyun/agent-sess-1-main'];
    const r = await undoCommittedTurn(world.target, { headAtStart: 'turn-start' });
    assert.equal(r.reset, true);
    assert.deepEqual(r.commits, ['c2', 'c1']);
    assert.deepEqual(r.integrations, []);
    assert.equal(world.state.roots[WT].head, 'turn-start', '分支指针必须回到回合开始提交');
    assert.equal(world.callsOn(REPO).length, 0, '没有别的分支包含这些提交时，不许碰主目录');
  });

  it('提交已被合进 master → 在 master 的检出目录里 revert 本轮提交（不改历史）', async () => {
    const world = makeWorld();
    const r = await undoCommittedTurn(world.target, { headAtStart: 'turn-start', message: 'revert: 撤回 t1' });
    assert.equal(r.reset, true);
    assert.equal(r.integrations.length, 1);
    const [it] = r.integrations;
    assert.equal(it.branch, 'master');
    assert.equal(it.path, REPO);
    assert.equal(it.ok, true, it.error);
    assert.equal(it.commit, 'revert-sha');

    const reverts = world.callsOn(REPO).filter((c) => c.cmd === 'revert' && c.args[0] === '--no-commit');
    assert.equal(reverts.length, 1, '主目录上要真的 revert 一次');
    assert.deepEqual(reverts[0].args.slice(1), ['c2', 'c1'], '按新→旧反做本轮提交');
    const commit = world.callsOn(REPO).filter((c) => c.cmd === '-c' && c.args.includes('commit'));
    assert.equal(commit.length, 1, 'revert 要落成一个提交');
    assert.ok(commit[0].args.includes('revert: 撤回 t1'), '撤回提交的信息要能认出来');
  });

  it('主目录有未暂存改动（常年 `M .dieyun/memory.md`）→ 照常撤回，不要求整棵树干净', async () => {
    const world = makeWorld({ masterDirty: true });
    const r = await undoCommittedTurn(world.target, { headAtStart: 'turn-start', message: 'revert: 撤回 t1' });
    assert.equal(r.integrations.length, 1);
    assert.equal(r.integrations[0].ok, true, r.integrations[0].error);
    assert.equal(r.reset, true, '主目录有未暂存改动不许挡住撤回（否则每次撤回都失败）');
    const reverts = world.callsOn(REPO).filter((c) => c.cmd === 'revert' && c.args[0] === '--no-commit');
    assert.equal(reverts.length, 1);
  });

  it('主目录索引里有已暂存改动 → 不撤回（不能把用户的暂存卷进撤回提交），分支也先不退', async () => {
    const world = makeWorld({ masterStaged: true });
    const r = await undoCommittedTurn(world.target, { headAtStart: 'turn-start' });
    assert.equal(r.integrations[0].ok, false);
    assert.match(r.integrations[0].error, /已暂存改动/);
    assert.deepEqual(world.callsOn(REPO).filter((c) => c.cmd === 'revert'), [], '索引脏就不许 revert');
    assert.equal(r.reset, false, '别处没撤成功就先别动分支 —— 否则重试再也算不出本轮提交');
    assert.equal(world.state.roots[WT].head, 'turn-tip', '分支必须原地不动');
  });

  it('重试幂等：这条分支上已经有撤回提交 → 不再撤一遍', async () => {
    const world = makeWorld({ revertedAlready: true, revertMessage: 'revert: 撤回 t1' });
    const r = await undoCommittedTurn(world.target, { headAtStart: 'turn-start', message: 'revert: 撤回 t1' });
    assert.deepEqual(world.callsOn(REPO).filter((c) => c.cmd === 'revert'), [], '撤过的别再撤一次');
    assert.equal(r.integrations[0].ok, true);
    assert.equal(r.integrations[0].noop, true);
    assert.equal(r.reset, true, '已经撤过就算撤干净了，分支照常退回');
  });

  it('revert 冲突 → abort 并报错，不留半成品', async () => {
    const world = makeWorld({ conflict: true });
    const r = await undoCommittedTurn(world.target, { headAtStart: 'turn-start' });
    assert.equal(r.integrations[0].ok, false);
    assert.match(r.integrations[0].error, /CONFLICT/);
    const abort = world.callsOn(REPO).filter((c) => c.cmd === 'revert' && c.args[0] === '--abort');
    assert.equal(abort.length, 1, '冲突必须 abort，不能把冲突标记留在用户仓库里');
    assert.equal(r.reset, false);
    assert.equal(world.state.roots[WT].head, 'turn-tip');
  });

  it('备份 ref / 旧分支也含这些提交但没有检出目录 → 不动它、也不报错（只记下来）', async () => {
    const world = makeWorld({
      branches: ['dieyun/agent-sess-1-main', 'master', 'backup/undo-20261130-master'],
      branchHead: {
        'dieyun/agent-sess-1-main': 'turn-tip',
        master: 'master-tip',
        'backup/undo-20261130-master': 'backup-tip'
      }
    });
    const r = await undoCommittedTurn(world.target, { headAtStart: 'turn-start' });
    assert.deepEqual(
      r.integrations.map((it) => it.branch),
      ['master'],
      '只有真正检出的那份才撤回'
    );
    assert.deepEqual(r.skippedBranches, ['backup/undo-20261130-master']);
    assert.equal(
      r.integrations.every((it) => it.ok),
      true,
      '没有检出目录不是失败（那不是工作区），别拿它吓用户'
    );
  });

  it('本轮只有合并提交（没有可反做的普通提交）→ 不许装作撤干净', async () => {
    const world = makeWorld({ turnCommits: [] });
    const r = await undoCommittedTurn(world.target, { headAtStart: 'turn-start' });
    assert.equal(r.reset, true);
    assert.deepEqual(r.commits, []);
    assert.equal(r.skipped, 'merge-only');
    assert.deepEqual(r.integrations, [], '不知道反做哪几个补丁时，不许乱 revert');
  });

  it('回合开始提交已不是祖先（force-push / 换分支）→ 不 reset，报 skipped', async () => {
    const world = makeWorld({ ancestor: false });
    const r = await undoCommittedTurn(world.target, { headAtStart: 'turn-start' });
    assert.equal(r.reset, false);
    assert.equal(r.skipped, 'not-ancestor');
    assert.equal(world.state.roots[WT].head, 'turn-tip', '拿不准就别动分支');
  });

  it('本轮没提交过 → 直接返回 null（撤回照旧只回滚工作区）', async () => {
    const world = makeWorld();
    world.state.roots[WT].head = 'turn-start';
    const r = await undoCommittedTurn(world.target, { headAtStart: 'turn-start' });
    assert.equal(r, null);
  });
});
