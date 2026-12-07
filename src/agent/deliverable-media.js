'use strict';

const { pinDeliverableFiles, resolveAttachmentsDir } = require('../attachment-store');
const { scheduleAttachmentPrune } = require('../attachment-retention');
const { getAgentLimits } = require('./agent-limits');

/**
 * 交付媒体固定（Main 侧）：把「这一轮会展示给用户的图 / 音视频」收进**用户级附件库**。
 *
 * 为什么需要（2026-12-05 现场）：模型把三张截图复制到会话 worktree 的 `.dieyun/tmp`，交付
 * 之前"顺手清理" `rm -rf .dieyun/tmp`，于是回答底部那三张永远只剩「文件已不在（可能已被清理）」。
 * 界面那一侧是**按路径回读**的（`renderer-answer-figures.js`），引用指向临时目录就必然如此。
 *
 * 两个固定时机，各有各的必要性（缺一个都救不回来）：
 *   1. **工具结果一出就固定**（`pinToolResultMedia`，关卡 `pin-deliverable-media`）：
 *      这时文件一定还在。工具结果里的 `imagePaths` 换成副本路径，trace 随之落库 —— 之后
 *      模型把临时目录删干净，界面照样读得到。
 *   2. **收尾时补一次**（Renderer 的 `pinDeliverableMediaInAnswer` → IPC `files:pin-deliverable`）：
 *      覆盖正文里模型手写的 `![](路径)`（那条路径从来没有经过工具结果）。这一步靠
 *      `attachment-store` 的会话内固定表：时机 1 已经固定过的，这里直接拿副本（源文件删了也算数）。
 *
 * 落点为什么是附件库而不是工作区：附件库是**恒定允许根**、与会话/worktree 解耦、由
 * `attachment-retention` 统一管（超容量只原地降采样、**从不删文件**）—— 引用永远有效。
 */

/**
 * 这条会话在哪台机器上（远端 / 本机）——附件落盘与固定的**唯一**作用域解析。
 *
 * 只回答一件事：这台机器。落点本身是用户级附件库（见 `attachment-store.js` 顶部注释），
 * 不进任何工作区：SSH 会话的工作区是自己的 worktree，要等第一次开跑才建出来。
 *
 * 会话行里的 `workspace_path` 是「这条会话在哪」的唯一来源：重启后进程内还没有它，
 * 所以先 hydrate 一次（唯一实现 `gateway.hydrateSessionWorkspaceContext`）。
 *
 * @param {object|null} gateway 本地 Gateway（`getLocalGateway()`）
 * @param {string} [sessionId]
 * @returns {Promise<{ target: object|null, ssh: object|null }>}
 */
async function resolveAttachmentScope(gateway, sessionId) {
  const sid = String(sessionId || '').trim();
  if (!gateway) return { target: null, ssh: null };
  if (sid && typeof gateway.hydrateSessionWorkspaceContext === 'function') {
    await gateway.hydrateSessionWorkspaceContext(sid);
  }
  // 会话未绑定工作区时回落「当前视图工作区」是既有的单一实现（getWorkspaceTarget 内部那段），
  // 不在这里另写一份。
  const target =
    typeof gateway.getWorkspaceTarget === 'function' ? gateway.getWorkspaceTarget(sid) : null;
  const ssh =
    target && target.kind === 'ssh' && typeof gateway.getSshManagerForTarget === 'function'
      ? gateway.getSshManagerForTarget(target)
      : null;
  // 远端附件库在 `<远端 HOME>/.dieyun/attachments`：HOME 由 ssh 层连接时探测并缓存，
  // 这里只在还没探测到时等它一次（幂等），不必自己再发命令。
  if (ssh && typeof ssh.primeHomeDir === 'function' && !(ssh.getHomeDir && ssh.getHomeDir())) {
    try {
      await ssh.primeHomeDir();
    } catch {
      /* 探测失败就按「HOME 未知」报错，不猜路径 */
    }
  }
  return { target, ssh };
}

/** 路径比较用（`\\?\C:\…` 与 `C:\…` 是同一个文件；远端 POSIX 就按原串）。 */
function normalizeForCompare(p) {
  return String(p || '')
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** `filePath` 是否落在 `root` 之下（比较用，不是安全判定 —— 安全判定在 Gateway 的 path-policy）。 */
function isUnderRoot(root, filePath) {
  const r = normalizeForCompare(root);
  const p = normalizeForCompare(filePath);
  return !!r && !!p && (p === r || p.startsWith(`${r}/`));
}

/**
 * 工具结果里的界面渲染凭证（`imagePaths`）→ 附件库副本。
 *
 * **只固定工作区里的那些**：工作区（会话副本 / worktree）会被回收，里面的临时目录也会被模型
 * 自己 `rm -rf` 掉；而 `<userData>/tool-output/vision/…` 这类**应用自己的目录**本来就不受这两件事
 * 影响（`host-sidecar.js` 的只读副本），再复制一份进附件库只是把同一张截图存两遍。
 *
 * 只在结果确实带凭证时动手；固定失败（文件已经不在了）就原样返回 —— 界面照旧如实说
 * 「文件已不在」，不谎报、不阻塞工具结果。
 *
 * @param {object} result 工具结果
 * @param {{ gateway?: object|null, sessionId?: string, userDataPath?: string, readableDirPath?: string,
 *   workspaceRoots?: string[] }} opts `workspaceRoots`：本轮工作区根（worktree 优先），只固定其下的文件
 * @returns {Promise<object>} 结果本身（imagePaths 已被换成副本路径）
 */
async function pinToolResultMedia(result, opts = {}) {
  const list =
    result && typeof result === 'object' && Array.isArray(result.imagePaths) ? result.imagePaths : null;
  if (!list || !list.length) return result;
  const { gateway, sessionId, userDataPath, readableDirPath } = opts;
  if (!gateway) return result;
  const roots = (Array.isArray(opts.workspaceRoots) ? opts.workspaceRoots : [])
    .map((r) => String(r || '').trim())
    .filter(Boolean);
  const volatile = list.filter((p) => roots.length && roots.some((r) => isUnderRoot(r, p)));
  if (!volatile.length) return result;
  // 缓存与去重都在 `pinDeliverableFiles` 里（唯一实现）：它会校验「源还是不是当初那一份」，
  // 同路径被重写就重新复制。这里不再自己先查一遍固定表 —— 那个同步快路径只看路径，
  // 会把旧图当成交付物。
  const scope = await resolveAttachmentScope(gateway, sessionId);
  const pinned = await pinDeliverableFiles({ ...scope, readableDirPath, userDataPath }, volatile, {
    sessionId
  });
  const map = pinned.map || {};
  if (!Object.keys(map).length) return result;
  // 写进附件库之后按同一份保留策略修剪一次：没有 Renderer 的宿主（headless / 频道）
  // 不会经过 `files:*` 那些 IPC，不在这里触发就永远没人管容量。
  scheduleAttachmentPrune(
    resolveAttachmentsDir({ ...scope, readableDirPath, userDataPath }),
    getAgentLimits(userDataPath)
  );
  const mapped = [];
  for (const p of list) {
    const keep = map[p] || p;
    if (mapped.indexOf(keep) < 0) mapped.push(keep);
  }
  return { ...result, imagePaths: mapped };
}

module.exports = { resolveAttachmentScope, pinToolResultMedia, isUnderRoot };
