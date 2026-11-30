'use strict';

/**
 * 整轮撤回的 **git 树回滚**：唯一能覆盖「shell 改文件」的撤回机制。
 *
 * ## 为什么需要它（2026-11-25 实测事故）
 *
 * 撤回快照（`turn-undo-service`）的「改前内容」只有一个来源：`fs_edit` / `fs_write_file`
 * 写之前读的那一次（`gateway/rpc.js:captureUndoWrite`）。`host_exec` 里用 shell 改的文件
 * 完全不经过它，于是：
 *
 *   - shell 改过的文件根本没有「改前内容」；
 *   - 同一个文件先被 shell 改、后面又走了一次 fs 编辑时，记下的「改前」已经是**改过之后**的内容。
 *
 * 结果就是「撤回成功、内容没变」：用户点撤回，界面说「已恢复 7 个文件」，代码原封不动
 * （SSH 会话里模型几乎全用 shell：那次一轮 55 次 host_exec）。
 *
 * ## 机制
 *
 * 回合开始时 `git stash create` 拿到一个代表「回合开始工作区」的 commit（见
 * `turn-tree.js:captureTurnStartTree`，不落 ref、不动工作区）。撤回时：
 *
 *   1. `git diff --name-status --no-renames <tree>` = 自回合开始以来工作区的**全部**改动
 *      （shell 改的、fs 工具改的、新增的、删除的都在里面，不需要逐工具埋点）；
 *   2. 逐条回滚：在回合开始树里存在的 → `git checkout <tree> -- <path>`（索引一起回到树里的样子，
 *      否则 SCM 面板里仍显示「有改动」）；回合开始后才出现的 → 删除文件；
 *   3. 再跑一次 (1) 复核：还有剩余 = **真的没撤回干净**，如实报出来而不是装作成功。
 *
 * ## 已知边界
 *
 * 未跟踪文件既不在 stash 里、也不在 `git diff` 里（实测：shell 新建的文件撤回后还在）。
 * 所以额外记一份「回合开始时的未跟踪路径清单」：
 *   - 回合开始时**不在**清单里、现在未跟踪的 → 本轮新建 → 撤回时删除；
 *   - 清单里本来就有的 → 保留；只被 `git add` 过的只撤索引登记（`git rm --cached`）。
 * 清单拿不到（不是仓库 / 命令失败 / 超过上限）时**一律不删文件** ——
 * 宁可留一个多余文件，也不许把用户本来就有的文件删掉。
 *
 * 另一条边界（2026-11-30 实测第二起事故）：本轮如果把改动**提交**了（HEAD 变了），
 * `git diff <tree>` 与工作区一致、看不出差异，而 SSH 会话里模型惯用 `git commit` +
 * `git merge --no-ff` 直接落主目录 —— 于是「撤回成功、用户项目原封不动」。现在：
 *   - 当前分支能退（回合开始提交仍是祖先）→ `git reset --soft <headAtStart>` 把提交退掉；
 *   - 这些提交已被别的本地分支包含（合并进主目录）→ 在那条分支的检出目录里 `git revert`
 *     （不改历史；冲突就 abort 并如实报错）。
 * 退不回去（force-push / 换分支）才退回 `headMoved` 警告这条老路。
 */

const path = require('path');
const { createGitTarget, normalizeGitRelPath, normalizeGitText } = require('./git-target');
const { normalizeRemotePath } = require('../workspace/target');

const GIT_ROLLBACK_TIMEOUT_MS = 120000;
/** 未跟踪路径清单上限：超过就记「未知」，撤回时不动未跟踪文件（宁可少删，不可错删） */
const MAX_UNTRACKED_PATHS = 5000;
/**
 * 回合基线最多收多少个脏文件（本地 / 远端共用这一个数字）。
 * 目的是别让 `undo.turn_begin` 在「几千个脏路径」的仓库上跑几分钟。
 */
const MAX_BASELINE_FILES = 120;
/**
 * 建「回合开始树」的脏文件数闸门。
 *
 * `git stash create` 会把当前工作区的改动**写成对象**（每个脏文件一份 blob）。
 * 脏文件上千的仓库上这一步不便宜，而它跑在 `undo.turn_begin` 里 ——
 * 拖过 90s 就是「本轮根本没有撤回记录」（比「撤回不完整」更糟，且没有任何提示）。
 * 超过闸门就**不建树**：撤回退回快照逻辑，并用 `shellMutated` 那条路如实告知覆盖不到。
 */
const MAX_TURN_START_TREE_FILES = 2000;

/**
 * 撤回目标仓库的 git 执行目标（本地 / SSH 同一份接口，命令拼装只在 `git-target`）。
 *
 * @param {{ workspaceKind?: string, workspaceRoot?: string|null }} plan
 * @param {{ sshExec?: (command: string, cwd: string, timeoutMs?: number) => Promise<any> }} [deps]
 * @returns {ReturnType<typeof createGitTarget>|null} 没有可用根时返回 null
 */
function gitTargetForWorkspace(plan, deps = {}) {
  const root = String((plan && plan.workspaceRoot) || '').trim();
  if (!root) return null;
  if (plan.workspaceKind === 'ssh') {
    if (typeof deps.sshExec !== 'function') return null;
    return createGitTarget({
      kind: 'ssh',
      root: normalizeRemotePath(root),
      sshExec: deps.sshExec
    });
  }
  return createGitTarget({ kind: 'local', root: path.resolve(root) });
}

/**
 * 解析 `git diff --name-status -z`：`<status>\0<path>\0` 每两条一组。
 *
 * 调用方一律带 `--no-renames`，所以状态只可能是 A / M / D / T —— 没有 R/C 的三字段记录要处理。
 * 路径原样保留（`-z` 下 git 不做 C-quote），非 ASCII / 空格 / 换行文件名都安全。
 *
 * @param {string} stdout
 * @returns {Array<{ status: string, path: string }>}
 */
function parseNameStatus(stdout) {
  const tokens = String(stdout || '').split('\0');
  const out = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = String(tokens[i] || '').trim().charAt(0).toUpperCase();
    const rel = normalizeGitRelPath(tokens[i + 1]);
    if (!status || !rel) continue;
    out.push({ status, path: rel });
  }
  return out;
}

/**
 * 「回合开始时的树」的 commit id —— 整轮撤回的**唯一可靠来源**。
 *
 * 为什么必须是它：撤回快照（`undo/turn-undo-service`）只能记「fs 工具写之前读到的原文」，
 * `host_exec`（shell：`sed -i` / `cat >` / 跑脚本）改的文件根本不经过那条路。
 * 于是 shell 改过的文件要么完全没有「改前内容」，要么在之后第一次 fs 编辑时被记成
 * 「已经改过之后」的内容 —— 撤回写回去等于没撤（2026-11-25 用户实测：SSH 会话里
 * 55 次 host_exec 后撤回，界面说「已恢复 7 个文件」，设计原封不动）。
 *
 * `git stash create` 只产出一个 commit 对象（不落 ref、**不动工作区**、不改 index），
 * 工作区干净时它输出空 → 回落到 HEAD，两者都表示「回合开始时的树」。
 * 代价：每个有改动的回合会在对象库里留一个不可达 commit（`git gc` 正常回收）。
 *
 * @param {ReturnType<typeof createGitTarget>} target
 * @returns {Promise<string>} commit id；拿不到时返回空串（调用方退回快照撤回）
 */
async function captureTurnStartTree(target) {
  const stash = (await target.textOrEmpty(['stash', 'create'])).trim();
  if (stash) return stash;
  return (await target.textOrEmpty(['rev-parse', 'HEAD'])).trim();
}

/** 自回合开始（`treeSha`）以来工作区相对该树的全部改动。 */
async function listChangedSinceTree(target, treeSha) {
  // 必须 `-z`：不带它时 git 会把非 ASCII / 带空格的路径 **C-quote** 成
  // `"\344\270\255\346\226\207.js"`（`core.quotepath` 默认开）。拿这串去 checkout
  // 必然匹配不到 → 中文名文件永远撤不回（实测确认）。
  const r = await target.run(['diff', '--name-status', '--no-renames', '-z', String(treeSha)], {
    timeoutMs: GIT_ROLLBACK_TIMEOUT_MS
  });
  if (!r.ok) {
    throw Object.assign(
      new Error(normalizeGitText(r.stdout, r.stderr) || `git diff 失败（${treeSha}）`),
      { code: 'UNDO_GIT_DIFF_FAILED' }
    );
  }
  return parseNameStatus(r.stdout);
}

/**
 * 回合开始的 git 基线的**唯一来源**（本地 / 远端共用同一份字段语义）。
 *
 * 两个字段各自回答一件事，撤回时分工不同：
 *   - `stashSha`：回合开始**树**的 commit → 能覆盖 shell 改的任意文件；
 *   - `untracked`：回合开始时就存在的未跟踪路径 → 撤回时不许删它们。
 *
 * @param {ReturnType<typeof createGitTarget>} target
 * @param {{ dirtyCount?: number }} [opts] 脏条目数（超过闸门就不建树，见 MAX_TURN_START_TREE_FILES）
 * @returns {Promise<{ stashSha: string, untracked: string[]|null }>}
 */
async function captureTurnStartState(target, opts = {}) {
  const dirtyCount = Number(opts.dirtyCount);
  if (Number.isFinite(dirtyCount) && dirtyCount > MAX_TURN_START_TREE_FILES) {
    return { stashSha: '', untracked: null };
  }
  const stashSha = await captureTurnStartTree(target);
  const { paths } = await listUntrackedPaths(target);
  return { stashSha, untracked: paths };
}

/**
 * 当前**未跟踪**（且未被 .gitignore 忽略）的路径。
 *
 * 用途只有两处，语义必须一致，所以只此一份：
 *   - 回合开始：记下「本来就有的未跟踪文件」，撤回时不许碰；
 *   - 撤回时：现在未跟踪、而回合开始时不在清单里的 = 本轮新建 → 删除。
 *
 * @param {ReturnType<typeof createGitTarget>} target
 * @param {{ limit?: number }} [opts]
 * @returns {Promise<{ paths: string[]|null, truncated: boolean }>} `paths === null` 表示「未知」
 */
async function listUntrackedPaths(target, opts = {}) {
  const limit = Math.max(1, Number(opts.limit) || MAX_UNTRACKED_PATHS);
  const r = await target.run(['ls-files', '--others', '--exclude-standard', '-z'], {
    timeoutMs: GIT_ROLLBACK_TIMEOUT_MS
  });
  if (!r.ok) return { paths: null, truncated: false };
  const paths = [];
  for (const raw of String(r.stdout || '').split('\0')) {
    const rel = normalizeGitRelPath(raw);
    if (!rel) continue;
    if (paths.length >= limit) return { paths: null, truncated: true };
    paths.push(rel);
  }
  return { paths, truncated: false };
}

/** 本地分支短名列表（`refs/heads/*`）。 */
async function listLocalBranches(target) {
  const out = await target.textOrEmpty(['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
  return String(out || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 每个 worktree 检出的是哪条分支（`git worktree list --porcelain` 的唯一解析）。
 * 撤回要在「主目录那一份」上 revert，得先把分支 → 目录对上。
 *
 * @returns {Promise<Array<{ path: string, branch: string }>>} detached 的 branch 为 ''
 */
async function listWorktrees(target) {
  const out = await target.textOrEmpty(['worktree', 'list', '--porcelain']);
  const list = [];
  let cur = null;
  for (const raw of String(out || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('worktree ')) {
      if (cur) list.push(cur);
      cur = { path: line.slice('worktree '.length).trim(), branch: '' };
    } else if (cur && line.startsWith('branch refs/heads/')) {
      cur.branch = line.slice('branch refs/heads/'.length).trim();
    }
  }
  if (cur) list.push(cur);
  return list.filter((w) => w.path);
}

/**
 * 在 `branch` 的检出目录里 revert 掉本轮的提交。
 *
 * 为什么是 revert 而不是 reset：这条分支上的历史可能已经带了别人的合并（主目录就是这种），
 * 改历史会连带抹掉别人的活；revert 只反做本轮那几个补丁，冲突就 abort 并如实报错。
 *
 * @param {ReturnType<typeof createGitTarget>} target 起点目标（只用它取传输方式与根）
 * @param {{ branch: string, path: string }} wt
 * @param {string[]} commits 本轮的提交（新→旧）
 * @param {string} message 撤回提交的提交信息
 */
async function revertTurnCommitsInBranch(target, wt, commits, message) {
  const base = { branch: wt.branch, path: wt.path };
  if (!commits.length) return { ...base, ok: true, commit: '', noop: true };
  const t = typeof target.atRoot === 'function' ? target.atRoot(wt.path) : null;
  if (!t) return { ...base, ok: false, error: '拿不到该分支的 git 执行目标' };
  // 只挡「索引里已有暂存改动」：那种情况下 revert 的结果会和用户的暂存搅在一个提交里。
  // **不**要求整棵树干净 —— 主目录常年躺着 `M .dieyun/memory.md` 这类未暂存改动，
  // 要求干净等于每次撤回都失败；revert 自己只碰它涉及的路径，撞上就报错（下面 abort）。
  if (!(await t.run(['diff', '--cached', '--quiet'])).ok) {
    return { ...base, ok: false, error: '该分支的索引里有已暂存改动，未自动撤回' };
  }
  // 重试幂等：上一轮可能已经撤过这条分支（撤回提交的信息里带 turnId）
  const revertedAlready = String(
    (await t.textOrEmpty(['log', '-n', '200', '--fixed-strings', '--format=%s', `--grep=${message}`])) || ''
  ).trim();
  if (revertedAlready) return { ...base, ok: true, commit: '', noop: true };
  const headBefore = (await t.textOrEmpty(['rev-parse', 'HEAD'])).trim();
  const r = await t.run(['revert', '--no-commit', ...commits], { timeoutMs: GIT_ROLLBACK_TIMEOUT_MS });
  if (!r.ok) {
    await t.run(['revert', '--abort']);
    return { ...base, ok: false, error: normalizeGitText(r.stdout, r.stderr) || 'git revert 失败' };
  }
  if ((await t.run(['diff', '--cached', '--quiet'])).ok) {
    // 已经被撤过了（或这些提交在这条分支上没有净改动）：没有可提交的东西
    await t.run(['revert', '--quit']);
    return { ...base, ok: true, commit: '', noop: true };
  }
  const c = await t.run(
    [
      '-c',
      'user.name=dieyun-agent',
      '-c',
      'user.email=agent@dieyun.local',
      'commit',
      '-q',
      '--no-verify',
      '-m',
      message
    ],
    { timeoutMs: 60000 }
  );
  if (!c.ok) {
    // 提交失败也要把 sequencer 状态收干净（否则用户下次 revert 会撞「已有 revert 在进行中」）
    await t.run(['revert', '--quit']);
    if (headBefore) await t.run(['reset', '--hard', headBefore], { timeoutMs: 60000 });
    return { ...base, ok: false, error: normalizeGitText(c.stdout, c.stderr) || '提交撤回失败' };
  }
  return { ...base, ok: true, commit: (await t.textOrEmpty(['rev-parse', 'HEAD'])).trim() };
}

/**
 * 本轮把改动提交过：把会话分支退回回合开始提交，并撤掉「已合进别处分支」的那部分。
 *
 * 为什么要做（2026-11-30 实测事故）：SSH 会话里模型惯用 `git commit` + `git merge --no-ff`
 * 直接把改动合进主目录；回合撤回只回滚工作区，于是界面报「已恢复 N 个文件」，
 * 用户的项目（master）原封不动 —— 提交里的改动一条都没撤。这里补上两件事：
 *
 *   1. 本轮提交若已被别的本地分支包含（模型 merge 进了主目录）：在那条分支的检出目录里
 *      `git revert` 掉这些提交 —— 不改历史、冲突就 abort 并如实报错；
 *   2. 别处都撤干净了，才 `git reset --soft <headAtStart>` 把当前分支指针退回回合开始提交
 *      （工作区/索引不动，内容交给 `rollbackToTree` 逐条还原）。
 *
 * 为什么「先别处、后分支」：反过来的话，一旦别处 revert 失败，分支已经退了，
 * 下次重试就再也算不出本轮是哪几个提交 —— 又变成「撤回成功、代码还在」。
 *
 * @param {ReturnType<typeof createGitTarget>} target
 * @param {{ headAtStart?: string|null, message?: string }} opts
 * @returns {Promise<{
 *   reset: boolean, headAtStart: string, headNow: string, branch: string,
 *   commits: string[], integrations: Array<{branch: string, path: string, ok: boolean, commit?: string, noop?: boolean, error?: string}>,
 *   skippedBranches: string[], skipped?: 'not-ancestor'|'merge-only', error?: string
 * }|null>} 本轮没有提交过时返回 null
 */
async function undoCommittedTurn(target, opts = {}) {
  const start = String(opts.headAtStart || '').trim();
  if (!start) return null;
  const headNow = (await target.textOrEmpty(['rev-parse', 'HEAD'])).trim();
  if (!headNow || headNow === start) return null;
  const report = {
    reset: false,
    headAtStart: start,
    headNow,
    branch: '',
    commits: [],
    integrations: [],
    /** 也包含这些提交、但没有检出目录的分支（备份 ref / 旧会话分支）：撤回不动它们，只记下来 */
    skippedBranches: []
  };
  // 回合开始提交必须还在当前历史里；被 force-push / 换分支过就不敢动（交给上层如实报告）
  if (!(await target.run(['merge-base', '--is-ancestor', start, headNow])).ok) {
    return { ...report, skipped: 'not-ancestor' };
  }
  report.commits = String((await target.textOrEmpty(['rev-list', '--no-merges', `${start}..${headNow}`])) || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  report.branch = (await target.textOrEmpty(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();

  // 顺序很关键：**先**把「已合进别处分支」的那部分 revert 掉，**再**退当前分支。
  // 反过来的话，一旦别处 revert 失败，分支已经退了 → 下次重试重新算不出本轮的提交，
  // 就只剩「撤回成功、主目录还带着改动」这一条路（正是这次要消灭的形态）。
  // 现在失败时分支没动 → 重新撤回还能找回同一批提交，重试是安全的。
  if (report.commits.length) {
    const worktrees = await listWorktrees(target);
    for (const br of await listLocalBranches(target)) {
      if (!br || br === report.branch) continue;
      if (!(await target.run(['merge-base', '--is-ancestor', headNow, br])).ok) continue;
      const wt = worktrees.find((w) => w.branch === br);
      if (!wt) {
        // 没有检出目录的分支（备份 ref / 旧会话分支）不属于「工作区」：撤回不去动它，
        // 也不拿它吓用户（主目录那一份永远有检出目录，才是真正要撤的地方）。
        report.skippedBranches.push(br);
        continue;
      }
      report.integrations.push(
        await revertTurnCommitsInBranch(target, wt, report.commits, opts.message || `revert: 撤回本轮改动（${br}）`)
      );
    }
  } else {
    // 只有合并提交（`--no-merges` 一条都没有）：不知道该反做哪几个补丁，不许装作撤干净
    report.skipped = 'merge-only';
  }
  // 别处没撤成功就先别动分支（留着重试的机会，见上面的顺序说明）
  if (report.integrations.some((it) => !it.ok)) return report;

  const reset = await target.run(['reset', '--soft', start], { timeoutMs: 60000 });
  if (!reset.ok) return { ...report, error: normalizeGitText(reset.stdout, reset.stderr) || 'reset 失败' };
  report.reset = true;
  return report;
}

/**
 * 把工作区回滚到 `treeSha` 那棵树。
 *
 * @param {ReturnType<typeof createGitTarget>} target
 * @param {string} treeSha
 * @param {{ untrackedAtStart?: string[]|null, headAtStart?: string|null, commitRevertMessage?: string }} [opts]
 *   `untrackedAtStart`：回合开始时的未跟踪清单（`null`/缺失 = 未知）。
 *   `headAtStart`：回合开始时的 HEAD（给了就会把「本轮提交过」的改动一并撤掉，见 undoCommittedTurn）。
 *   `commitRevertMessage`：在被合入的分支上生成撤回提交时的提交信息。
 * @returns {Promise<{
 *   restored: number, removed: number, errors: Array<{ path: string, error: string }>,
 *   uncovered: string[], changed: string[], handled: string[], headMoved: boolean,
 *   committed: Awaited<ReturnType<typeof undoCommittedTurn>>
 * }>}
 */
async function rollbackToTree(target, treeSha, opts = {}) {
  const knownUntracked = Array.isArray(opts.untrackedAtStart) ? new Set(opts.untrackedAtStart) : null;
  const headAtStart = String(opts.headAtStart || '').trim();
  const changed = await listChangedSinceTree(target, treeSha);
  const errors = [];
  /** git 已经处置完（内容或存废）的路径：调用方不该再拿快照内容写一遍 */
  const handled = [];
  let restored = 0;
  let removed = 0;

  for (const entry of changed) {
    try {
      if (entry.status === 'A') {
        // 「树里没有、工作区有」有两种来源，绝不能一律删：
        //   1) 本轮新建的（真正要删的）；
        //   2) 回合开始时就存在、只是本轮被 `git add` 了（用户自己的未跟踪稿子）—— 删了就是数据丢失。
        // 判据只有一份：回合开始的未跟踪清单。清单未知时**不删**（宁可少删，不可错删）。
        const wasUntrackedAtStart = knownUntracked ? knownUntracked.has(entry.path) : true;
        if (wasUntrackedAtStart) {
          // 只撤索引登记（回到「未跟踪」），文件留在原地；内容交给快照还原（git 里没有它的「改前」）
          await target.run(['rm', '--cached', '--ignore-unmatch', '--', entry.path], { timeoutMs: 30000 });
          continue;
        }
        await target.removeFile(entry.path);
        await target.run(['rm', '--cached', '--ignore-unmatch', '--', entry.path], { timeoutMs: 30000 });
        handled.push(entry.path);
        removed += 1;
        continue;
      }
      const r = await target.run(['checkout', String(treeSha), '--', entry.path], {
        timeoutMs: GIT_ROLLBACK_TIMEOUT_MS
      });
      if (!r.ok) {
        errors.push({
          path: entry.path,
          error: normalizeGitText(r.stdout, r.stderr) || 'git checkout 失败'
        });
        continue;
      }
      handled.push(entry.path);
      restored += 1;
    } catch (err) {
      errors.push({ path: entry.path, error: (err && err.message) || String(err) });
    }
  }

  // 本轮新建的**未跟踪**文件（shell 建的：`git diff` 看不见它们，只能按清单比）
  if (knownUntracked) {
    const now = await listUntrackedPaths(target);
    for (const rel of now.paths || []) {
      if (knownUntracked.has(rel)) continue;
      try {
        await target.removeFile(rel);
        handled.push(rel);
        removed += 1;
      } catch (err) {
        errors.push({ path: rel, error: (err && err.message) || String(err) });
      }
    }
  }

  // 本轮把改动提交过：工作区再干净也没用 —— 提交还在分支上、还可能已被合进主目录。
  // 别处 revert / 分支退回都在这里，撤回才算真的撤了（见 undoCommittedTurn）。
  let committed = null;
  if (headAtStart) {
    try {
      committed = await undoCommittedTurn(target, {
        headAtStart,
        message: opts.commitRevertMessage || 'revert: 撤回本轮改动'
      });
    } catch (err) {
      // 退分支失败不该把「工作区已经还原」这个事实抹掉；如实报出来让上层决策
      committed = {
        reset: false,
        headAtStart,
        headNow: '',
        branch: '',
        commits: [],
        integrations: [],
        skippedBranches: [],
        error: (err && err.message) || String(err)
      };
    }
  }
  // 「本轮提交过的改动没撤掉」= 代码还在，按失败报（上层据此不提交撤回，还能重试）
  if (committed) {
    for (const it of committed.integrations || []) {
      if (it.ok) continue;
      errors.push({
        path: it.branch || '',
        error: `「${it.branch}」上还留着本轮改动（${it.error}），撤回未完成`
      });
    }
    if (committed.error) {
      errors.push({ path: '', error: `本轮改动曾被提交，退回分支失败：${committed.error}` });
    }
  }

  // 复核：跑同一份 diff + 同一份未跟踪清单，还有剩余就是真的没撤回干净 —— 不许装作成功
  let uncovered = [];
  try {
    uncovered = (await listChangedSinceTree(target, treeSha)).map((e) => e.path);
    if (knownUntracked) {
      const now = await listUntrackedPaths(target);
      for (const rel of now.paths || []) {
        if (!knownUntracked.has(rel) && !uncovered.includes(rel)) uncovered.push(rel);
      }
    }
  } catch (err) {
    errors.push({ path: '', error: (err && err.message) || String(err) });
  }

  // 工作区回到了回合开始的样子，但**本轮改被提交过**（HEAD 变了、且退不回去：force-push / 换分支）：
  // 那些改动还在提交里，拿 `git diff <tree>` 是看不出来的。不说出来就是又一次「撤回成功、代码还在」。
  // 能退回去的那部分已经在 `undoCommittedTurn` 里处理过，这里的 headMoved 只剩「退不回去」。
  let headMoved = false;
  if (headAtStart) {
    const headNow = (await target.textOrEmpty(['rev-parse', 'HEAD'])).trim();
    headMoved = !!headNow && headNow !== headAtStart;
  }

  return {
    restored,
    removed,
    errors,
    uncovered,
    changed: changed.map((e) => e.path),
    handled,
    headMoved,
    /** 本轮提交过的改动怎么处理的（没提交过 = null）：见 undoCommittedTurn */
    committed
  };
}

module.exports = {
  GIT_ROLLBACK_TIMEOUT_MS,
  MAX_UNTRACKED_PATHS,
  MAX_BASELINE_FILES,
  MAX_TURN_START_TREE_FILES,
  captureTurnStartTree,
  captureTurnStartState,
  gitTargetForWorkspace,
  parseNameStatus,
  listChangedSinceTree,
  listUntrackedPaths,
  listLocalBranches,
  listWorktrees,
  revertTurnCommitsInBranch,
  rollbackToTree,
  undoCommittedTurn
};
