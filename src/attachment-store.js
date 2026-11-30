'use strict';

const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { normalizeRemotePath } = require('./workspace/target');

/**
 * 附件库是**用户级的**，不属于任何会话、任何工作区：
 * - 本机：`<userData>/gateway-readable/attachments`
 * - 远端：`<远端 HOME>/.dieyun/attachments`（与远端兜底目录 `<HOME>/.dieyun/workspace` 同族）
 *
 * 为什么不落在会话工作区的 `.dieyun/attachments`（曾经的实现）：SSH 会话的工作区是它自己的
 * git worktree（`<repo>/.dieyun/worktrees/<sess>/main`），而 worktree 要到**第一次开跑**才建 ——
 * 「新建会话 → 立刻粘贴截图」正抢在它之前，图就落进了仓库根 `.dieyun/attachments`；之后会话进了
 * worktree，历史图片读回按会话作用域只认 worktree + `$HOME` + `/tmp`，仓库根在范围外 →
 * `PATH_NOT_ALLOWED`，重启后界面只剩「图片读取失败」。worktree 本身还会被回收（7 天无活动），
 * 而历史消息里的引用是永久的 —— 落点必须与「这条会话跑在哪」彻底解耦。
 *
 * 两个库都是**恒定允许根**：本机 `<userData>` / `gateway-readable` 在本地读白名单里（
 * `gateway/server.js:_collectReadRoots`），远端 `$HOME` 在 `remoteAllowedRoots`（工作区 +
 * `$HOME` + `/tmp`，见 `gateway/path-policy.js`）里 —— 任何会话作用域都读得到。
 *
 * 本机用独立的 `attachments/`（不是既有的泛用 `uploads/`）：那里面躺着历史上「无工作区时」
 * 落的各种上传件，不是聊天附件 —— 混在一个池里，保留策略会把用户自己的图片副本一起降采样。
 */

function makeSafeFileName(originalName) {
  const base = path.basename(String(originalName || 'file'))
    .replace(/[^\w.\-\u4e00-\u9fff()+]/g, '_')
    .slice(0, 120);
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${base || 'file'}`;
}

function localAttachmentsDir(readableDirPath, userDataPath) {
  return path.join(readableDirPath || path.join(userDataPath, 'gateway-readable'), 'attachments');
}

/** 远端附件库：`<远端 HOME>/.dieyun/attachments`；HOME 还没探测到（或就是 `/`）时返回 null。 */
function remoteAttachmentsDir(ssh) {
  const home = String((ssh && typeof ssh.getHomeDir === 'function' && ssh.getHomeDir()) || '').trim();
  if (!home || home === '/') return null;
  return path.posix.join(normalizeRemotePath(home), '.dieyun', 'attachments');
}

/**
 * 附件落盘 / 修剪共用的**唯一**目录解析。
 *
 * 作用域只决定「在哪台机器上」：会话（或当前视图）是远端 → 远端附件库；
 * 其余（本地会话 / 未选工作区）→ 本机附件库。目录本身与工作区、与会话无关。
 *
 * @param {{ target?: object|null, ssh?: object|null, readableDirPath?: string, userDataPath?: string }} [scope]
 *   `target`：会话工作区目标（`gateway.getWorkspaceTarget(sessionId)`）
 *   `ssh`：远端目标的 sftp 通道（`gateway.getSshManagerForTarget(target)`）
 * @returns {{ kind: 'local', dir: string } | { kind: 'ssh', dir: string, ssh: object } | null}
 *   远端目标但拿不到远端 HOME 时返回 null（不许悄悄落到本机，否则历史里会留一条永远读不回来的引用）
 */
function resolveAttachmentsDir(scope) {
  const s = scope && typeof scope === 'object' ? scope : {};
  if (s.target && s.target.kind === 'ssh') {
    const dir = remoteAttachmentsDir(s.ssh);
    return dir ? { kind: 'ssh', dir, ssh: s.ssh } : null;
  }
  return { kind: 'local', dir: localAttachmentsDir(s.readableDirPath, s.userDataPath) };
}

/**
 * @param {{ target?: object|null, ssh?: object|null, readableDirPath?: string, userDataPath?: string, srcPath?: string, buffer?: Buffer, originalName: string, mime?: string }} opts
 */
async function stageAttachment(opts) {
  const { target, ssh, readableDirPath, userDataPath, srcPath, buffer, originalName, mime } = opts;

  let buf = buffer;
  if (!buf && srcPath) {
    buf = await fsp.readFile(srcPath);
  }
  if (!buf || !buf.length) {
    throw new Error('无效的附件数据');
  }

  const safeName = makeSafeFileName(originalName);
  const place = resolveAttachmentsDir({ target, ssh, readableDirPath, userDataPath });
  if (!place) {
    const e = new Error('远端主目录未知（SSH 未就绪），附件无法落盘到远端附件库');
    e.code = ssh ? 'REMOTE_HOME_UNKNOWN' : 'SSH_NOT_CONNECTED';
    throw e;
  }

  // 附件库在工作区之外：`path` / `absolutePath` 都是绝对路径，`workspaceRelative` 为空
  // （模型看到的 `[附件图 …]` 标记因此直接用绝对路径，任何 cwd 下都能 fs_read_file 到）。
  if (place.kind === 'local') {
    await fsp.mkdir(place.dir, { recursive: true });
    const dest = path.join(place.dir, safeName);
    await fsp.writeFile(dest, buf);
    const st = await fsp.stat(dest);
    return {
      originalName: path.basename(originalName),
      path: dest,
      absolutePath: dest,
      workspaceRelative: '',
      size: st.size,
      mime: mime || undefined
    };
  }

  const remotePath = path.posix.join(place.dir, safeName);
  if (typeof place.ssh.sftpMkdirp === 'function') {
    await place.ssh.sftpMkdirp(place.dir);
  }
  await place.ssh.sftpWriteFile(remotePath, buf);
  return {
    originalName: path.basename(originalName),
    path: remotePath,
    absolutePath: remotePath,
    workspaceRelative: '',
    size: buf.length,
    mime: mime || undefined,
    remote: true
  };
}

module.exports = {
  resolveAttachmentsDir,
  stageAttachment,
  stageAttachmentFiles: async (opts, filePaths) => {
    const out = [];
    for (const src of filePaths) {
      out.push(
        await stageAttachment({
          ...opts,
          srcPath: src,
          originalName: path.basename(src)
        })
      );
    }
    return out;
  }
};
