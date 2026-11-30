'use strict';
/**
 * 真 git 夹具：「本轮 commit + merge 进主目录 → 撤回」必须真的把代码退回（2026-11-30 事故）。
 *
 * 假 git（`turn-undo-committed-merge.test.cjs`）钉语义，这里钉**真命令**：
 * `reset --soft` / `rev-list --no-merges` / `worktree list --porcelain` / `revert --no-commit`
 * 这几条一旦拼错，假 git 是看不出来的。
 *
 * 现场：SESSION 副本（`<repo>/.dieyun/worktrees/<run>/main`）里改文件 + commit，
 * 再把分支 `merge --no-ff` 进主目录；撤回后要求——
 *   - 副本分支回到回合开始提交、内容回到回合开始；
 *   - 主目录内容退回，并留下一个 `revert:` 提交（不改历史）。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createGitTarget } = require('../../src/git/git-target');
const { rollbackToTree } = require('../../src/git/turn-tree');

function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAS_GIT = gitAvailable();

describe.skipIf(!HAS_GIT)('撤回：真仓库里「本轮提交 + merge 进 master」也要退回', () => {
  /** @type {string} */
  let root;
  let repo;
  let wt;
  const git = (cwd, args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const agentGit = (cwd, args) =>
    git(cwd, ['-c', 'user.name=dieyun-agent', '-c', 'user.email=agent@dieyun.local', ...args]);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'undo-real-'));
    repo = path.join(root, 'repo');
    wt = path.join(repo, '.dieyun', 'worktrees', 's1', 'main');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'master']);
    git(repo, ['config', 'user.name', 'probe']);
    git(repo, ['config', 'user.email', 'probe@local']);
    // 会话副本嵌在主工作树里：真实仓库把它 ignore 掉，这里照抄
    fs.writeFileSync(path.join(repo, '.gitignore'), '.dieyun/worktrees/\n');
    fs.writeFileSync(path.join(repo, 'x.txt'), 'x=1\n');
    fs.writeFileSync(path.join(repo, 'y.txt'), 'y=1\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'A']);
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    git(repo, ['worktree', 'add', '-q', '-b', 'dieyun/agent-s1-main', wt]);
  });

  afterEach(() => {
    try {
      git(repo, ['worktree', 'remove', '--force', wt]);
    } catch {
      /* 目录可能已被撤回逻辑清掉 */
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('副本分支退回 + 主目录留下 revert 提交 + 两边内容都回到回合开始', async () => {
    const start = git(repo, ['rev-parse', 'HEAD']);
    // 模型在会话副本里改文件并**提交两次**（真实事故就是一轮里连着提交 + 合并）
    fs.writeFileSync(path.join(wt, 'x.txt'), 'x=2\n');
    git(wt, ['add', '-A']);
    agentGit(wt, ['commit', '-q', '-m', 'feat: turn work (1/2)']);
    fs.writeFileSync(path.join(wt, 'y.txt'), 'y=2\n');
    git(wt, ['add', '-A']);
    agentGit(wt, ['commit', '-q', '-m', 'feat: turn work (2/2)']);
    const turnTip = git(wt, ['rev-parse', 'HEAD']);
    // 模型再把分支合进主目录
    agentGit(repo, ['merge', '--no-ff', '-q', '-m', `merge: ${turnTip}`, 'dieyun/agent-s1-main']);

    assert.equal(fs.readFileSync(path.join(repo, 'x.txt'), 'utf8').trim(), 'x=2', '前置：主目录真的有改动');
    assert.equal(fs.readFileSync(path.join(repo, 'y.txt'), 'utf8').trim(), 'y=2');

    const res = await rollbackToTree(createGitTarget({ kind: 'local', root: wt }), start, {
      untrackedAtStart: [],
      headAtStart: start,
      commitRevertMessage: 'revert: 撤回本轮改动（probe）'
    });

    assert.deepEqual(res.errors, []);
    assert.deepEqual(res.uncovered, []);
    assert.equal(res.committed.reset, true, '会话分支必须退回回合开始提交');
    assert.equal(res.committed.commits.length, 2, '两个提交都要算进本轮');
    const [integration] = res.committed.integrations;
    assert.equal(integration.branch, 'master');
    assert.equal(integration.ok, true, integration.error);
    assert.equal(git(repo, ['show', '--stat', '--oneline', '-1', integration.commit]).split('\n').length > 1, true);

    assert.equal(git(wt, ['rev-parse', 'HEAD']), start, '副本分支指针要退回');
    assert.equal(fs.readFileSync(path.join(wt, 'x.txt'), 'utf8').trim(), 'x=1');
    assert.equal(fs.readFileSync(path.join(wt, 'y.txt'), 'utf8').trim(), 'y=1');
    assert.equal(fs.readFileSync(path.join(repo, 'x.txt'), 'utf8').trim(), 'x=1', '主目录内容必须退回');
    assert.match(git(repo, ['log', '--oneline', '-2']), /revert: 撤回本轮改动/, '主目录要留一个撤回提交');
    assert.equal(git(repo, ['status', '--porcelain', '--untracked-files=no']), '', '主目录工作区要干净');
    assert.equal(git(wt, ['status', '--porcelain']), '', '副本工作区要干净');
  });

  it('主目录有未暂存改动（真实：`M .dieyun/memory.md`）→ 照常撤回，用户的改动不被动', async () => {
    const start = git(repo, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(wt, 'x.txt'), 'x=2\n');
    git(wt, ['add', '-A']);
    agentGit(wt, ['commit', '-q', '-m', 'feat: turn work']);
    const turnTip = git(wt, ['rev-parse', 'HEAD']);
    agentGit(repo, ['merge', '--no-ff', '-q', '-m', `merge: ${turnTip}`, 'dieyun/agent-s1-main']);
    // 主目录里常年躺着没提交的改动（应用一直在写 .dieyun/memory.md，这里用 y.txt 代替）
    fs.writeFileSync(path.join(repo, 'y.txt'), 'y=user-draft\n');

    const res = await rollbackToTree(createGitTarget({ kind: 'local', root: wt }), start, {
      untrackedAtStart: [],
      headAtStart: start,
      commitRevertMessage: 'revert: 撤回本轮改动（probe）'
    });
    assert.deepEqual(res.errors, [], '未暂存改动不该挡撤回（否则真实环境每次撤回都失败）');
    assert.equal(res.committed.integrations[0].ok, true, res.committed.integrations[0].error);
    assert.equal(fs.readFileSync(path.join(repo, 'x.txt'), 'utf8').trim(), 'x=1', '本轮改动要退掉');
    assert.equal(fs.readFileSync(path.join(repo, 'y.txt'), 'utf8').trim(), 'y=user-draft', '用户没提交的活不许被冲掉');
    assert.equal(git(wt, ['rev-parse', 'HEAD']), start, '副本分支要退回');
  });

  it('主目录索引里有已暂存改动 → 不撤回，按失败报错，分支原地不动（可重试）', async () => {
    const start = git(repo, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(wt, 'x.txt'), 'x=2\n');
    git(wt, ['add', '-A']);
    agentGit(wt, ['commit', '-q', '-m', 'feat: turn work']);
    const turnTip = git(wt, ['rev-parse', 'HEAD']);
    agentGit(repo, ['merge', '--no-ff', '-q', '-m', `merge: ${turnTip}`, 'dieyun/agent-s1-main']);
    // 用户已经把别的东西 `git add` 了
    fs.writeFileSync(path.join(repo, 'y.txt'), 'y=user-staged\n');
    git(repo, ['add', 'y.txt']);

    const res = await rollbackToTree(createGitTarget({ kind: 'local', root: wt }), start, {
      untrackedAtStart: [],
      headAtStart: start
    });
    const [integration] = res.committed.integrations;
    assert.equal(integration.ok, false);
    assert.match(integration.error, /已暂存改动/);
    assert.match(res.errors.map((e) => e.error).join(' '), /还留着本轮改动/);
    assert.equal(res.committed.reset, false, '别处没撤成功就先别退分支');
    assert.equal(git(wt, ['rev-parse', 'HEAD']), turnTip);
    assert.match(git(repo, ['diff', '--cached', '--name-only']), /y\.txt/, '用户的暂存没被卷进撤回提交');
    assert.equal(fs.readFileSync(path.join(repo, 'x.txt'), 'utf8').trim(), 'x=2', '主目录没撤回（已如实报错）');
  });
});
