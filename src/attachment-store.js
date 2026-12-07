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

/**
 * 一次交付最多固定几张媒体（其余留在工作区里，产物面板照旧能看到）。
 * 数字只在这里改：一张截图 ~200KB，别让一条回答把附件库塞满。
 */
const PIN_MAX_FILES = 8;
/** 会话内固定表的存活上限：进程长跑时别让几个月前的路径还占着表。 */
const PIN_TTL_MS = 6 * 60 * 60 * 1000;
const PIN_MAX_PER_SESSION = 64;

/**
 * 会话内「原路径 → 附件库副本」表。
 *
 * 为什么需要它（而不只是每次现复制）：工具结果一出就把图固定了（见
 * `src/agent/deliverable-media.js`），等到收尾要改写正文引用时，**源文件可能已经被模型删了**
 * —— 那张图确实救回来了，答案却还在引用原路径。有了这张表，收尾拿到的是同一份副本。
 *
 * @type {Map<string, Map<string, { dest: string, at: number }>>}
 */
const pinTable = new Map();

function pinScopeKey(sessionId) {
  return String(sessionId || '').trim() || '-';
}

/** 顺手清掉过期的登记（桶是否该删由调用方决定：空了就 `pinTable.delete(key)`）。 */
function sweepExpiredPins(table) {
  const now = Date.now();
  for (const [k, v] of table) {
    if (now - v.at > PIN_TTL_MS) table.delete(k);
  }
}

/**
 * 取「这次固定属于哪份副本」的登记（过期即删）。
 *
 * 登记里带**源文件的尺寸 / mtime**：这张表按**路径**做键，而模型完全可能在同一路径上重写
 * 内容（先生成 chart.png 看一眼、改参数覆盖再读一次）。只按路径命中就会把**旧图**当成交付物
 * （trace / 正文 / 界面全是旧副本，模型这一轮看到的却是新图）。所以命中之后还要问一次
 * 「源还是不是当初那份」，不一致就当没命中（见 `pinEntryStillMatches`）。
 */
function lookupPinEntry(sessionId, src) {
  const key = pinScopeKey(sessionId);
  const table = pinTable.get(key);
  if (!table) return null;
  sweepExpiredPins(table);
  // TTL 是「进程长跑时别让几个月前的路径还占着表」：清空了就把桶也放掉，
  // 否则会话 key 永不释放、TTL 对那些不再被访问的路径等于不存在。
  if (!table.size) {
    pinTable.delete(key);
    return null;
  }
  return table.get(src) || null;
}

function rememberPin(sessionId, src, dest, stat) {
  const key = pinScopeKey(sessionId);
  let table = pinTable.get(key);
  if (!table) {
    table = new Map();
    pinTable.set(key, table);
  }
  sweepExpiredPins(table);
  table.delete(src);
  table.set(src, {
    dest,
    at: Date.now(),
    size: stat && stat.size != null ? Number(stat.size) : null,
    mtimeMs: stat && stat.mtimeMs != null ? Number(stat.mtimeMs) : null
  });
  while (table.size > PIN_MAX_PER_SESSION) {
    const oldest = table.keys().next().value;
    if (oldest === undefined) break;
    table.delete(oldest);
  }
}

/** 源文件当前的尺寸 / mtime（读不到 → null，**不**当成「变了」）。 */
async function statSourceSafe(place, srcPath) {
  try {
    if (place && place.kind === 'ssh') {
      const st = await place.ssh.sftpStat(srcPath);
      const size = Number(st && st.size);
      // sftp 的 mtime 单位随实现而异（秒 / 毫秒都有），只用尺寸做比较
      return Number.isFinite(size) ? { size, mtimeMs: null } : null;
    }
    const st = await fsp.stat(srcPath);
    return { size: Number(st.size), mtimeMs: Number(st.mtimeMs) };
  } catch {
    return null;
  }
}

/**
 * 登记的那份副本还是不是「现在的源」。
 *
 * - 源读不到（已经被删 / 通道不通）→ **算命中**：这时副本是唯一的一份，正是这张表存在的理由。
 * - 尺寸或 mtime 变了 → 没命中，重新复制一份并覆盖登记。
 */
async function pinEntryStillMatches(place, srcPath, entry) {
  if (!entry) return false;
  if (entry.size == null) return true; // 老登记没记尺寸：按命中处理
  const now = await statSourceSafe(place, srcPath);
  if (!now) return true;
  if (Number(now.size) !== Number(entry.size)) return false;
  if (entry.mtimeMs != null && now.mtimeMs != null && Number(now.mtimeMs) !== Number(entry.mtimeMs)) {
    return false;
  }
  return true;
}

/** 已经躺在附件库里就不用再复制一份（幂等：同一张图被固定两次不该变成两个文件）。 */
function isInsideDir(dir, filePath) {
  if (!dir) return false;
  const d = String(dir).replace(/[\\/]+$/, '');
  const p = String(filePath || '');
  if (!d || !p) return false;
  return p === d || p.startsWith(`${d}/`) || p.startsWith(`${d}\\`);
}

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
 * 源文件的读取位置只有两种，**由调用方明说**（`stageAttachment({ srcMachine })`），不靠猜：
 *
 * - `local`（默认）：源文件在**跑叠云这台机器**上 —— 用户拖入 / 文件选择框 / 粘贴路径，
 *   以及频道的多媒体下载。读本机磁盘，然后按落点写（落点是远端附件库就 sftp 上传）。
 * - `session`：源文件在**会话所在那台机器**上 —— 只有交付媒体固定
 *   （`pinDeliverableFiles`）走这条：远端会话的截图和远端附件库在同一台机器上。
 *
 * 为什么必须分开（2026-12-07 回归）：早先这一层只有 `fsp.readFile(srcPath)`（= 永远 local），
 * 于是「远端的图收不进远端附件库」；改成「一律按落点那台机器读」之后，SSH 会话里的
 * **本机**附件反而必然失败（拿 `C:\…` 去远端 sftpStat → FILE_NOT_FOUND，整个 files:stage 拒绝）。
 * 两件事的机器不同，就不能由同一个隐含默认值决定。
 */
async function readSourceBytes(place, srcPath, srcMachine) {
  // 只有「源在会话那台机器上」且落点确实在远端时才走 sftp；其余一律读本机
  if (srcMachine === 'session' && place.kind === 'ssh') {
    let size = 0;
    try {
      const st = await place.ssh.sftpStat(srcPath);
      size = Number(st && st.size) || 0;
    } catch (err) {
      const e = new Error(`找不到要收进附件库的文件：${srcPath}`);
      e.code = 'FILE_NOT_FOUND';
      e.cause = err;
      throw e;
    }
    if (!size) {
      const e = new Error(`要收进附件库的文件是空的：${srcPath}`);
      e.code = 'FILE_NOT_FOUND';
      throw e;
    }
    const { buf } = await place.ssh.sftpReadFile(srcPath, size, 0);
    return buf;
  }
  try {
    return await fsp.readFile(srcPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      const e = new Error(`找不到要收进附件库的文件：${srcPath}`);
      e.code = 'FILE_NOT_FOUND';
      e.cause = err;
      throw e;
    }
    throw err;
  }
}

/**
 * @param {{ target?: object|null, ssh?: object|null, readableDirPath?: string, userDataPath?: string,
 *   srcPath?: string, buffer?: Buffer, originalName: string, mime?: string,
 *   srcMachine?: 'local' | 'session' }} opts
 *   `srcMachine`：源文件在哪台机器（见 `readSourceBytes`）。缺省 `local` —— 那是
 *   `files:stage`（拖入 / 选择 / 粘贴本机文件）与频道多媒体的既有语义。
 */
async function stageAttachment(opts) {
  const { target, ssh, readableDirPath, userDataPath, srcPath, buffer, originalName, mime } = opts;
  const srcMachine = opts.srcMachine === 'session' ? 'session' : 'local';

  // 落点先定：源文件的读法取决于 `srcMachine`，写入落点取决于会话在哪台机器
  const place = resolveAttachmentsDir({ target, ssh, readableDirPath, userDataPath });
  if (!place) {
    const e = new Error('远端主目录未知（SSH 未就绪），附件无法落盘到远端附件库');
    e.code = ssh ? 'REMOTE_HOME_UNKNOWN' : 'SSH_NOT_CONNECTED';
    throw e;
  }

  let buf = buffer;
  if (!buf && srcPath) {
    buf = await readSourceBytes(place, srcPath, srcMachine);
  }
  if (!buf || !buf.length) {
    throw new Error('无效的附件数据');
  }

  const safeName = makeSafeFileName(originalName);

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

/**
 * 把**本轮要交付的媒体**（回答里展示的截图 / 生成图 / 音视频）收进附件库，返回 `路径 → 正式副本`。
 *
 * 为什么需要（2026-12-05 现场）：模型把三张截图复制到会话 worktree 的 `.dieyun/tmp`，交付前
 * 又"顺手清理" `rm -rf .dieyun/tmp`，于是回答底部那三张永远只剩「文件已不在（可能已被清理）」。
 * 界面那一侧是**按路径回读**的（`renderer-answer-figures.js`），路径指向临时目录就必然如此。
 *
 * 所以交付时刻把字节搬进用户级附件库（本机 `<userData>/gateway-readable/attachments` / 远端
 * `<远端 HOME>/.dieyun/attachments`）：它是**恒定允许根**、与会话/worktree 解耦、由
 * `attachment-retention` 统一修剪 —— 之后模型怎么清临时目录都不影响历史引用。
 *
 * 单条的失败（文件已经被删、路径不认识）只记进 `missing`，不影响其它几条：
 * 交付内容只要还能救多少救多少，剩下的由界面如实说「文件已不在」。
 *
 * @param {{ target?: object|null, ssh?: object|null, readableDirPath?: string, userDataPath?: string }} scope
 * @param {string[]} filePaths
 * @param {{ max?: number, mimeOf?: (src: string) => string | undefined }} [opts]
 * @returns {Promise<{ ok: true, map: Record<string, string>, missing: Array<{ path: string, errorCode: string }> }>}
 */
async function pinDeliverableFiles(scope, filePaths, opts = {}) {
  const max = Number(opts.max) > 0 ? Number(opts.max) : PIN_MAX_FILES;
  const sessionId = String(opts.sessionId || '').trim();
  const place = resolveAttachmentsDir(scope || {});
  /** @type {Record<string, string>} */
  const map = {};
  const missing = [];
  const seen = new Set();
  for (const raw of Array.isArray(filePaths) ? filePaths : []) {
    const src = String(raw || '').trim();
    if (!src || seen.has(src)) continue;
    seen.add(src);
    if (Object.keys(map).length + missing.length >= max) break;
    // ① 本会话已经固定过、且**源还是当初那一份**：直接用那份副本
    //    （源文件可能早被删了 —— 这正是这张表存在的理由；但同路径被重写就必须重来）
    const cachedEntry = sessionId ? lookupPinEntry(sessionId, src) : null;
    if (cachedEntry && (await pinEntryStillMatches(place, src, cachedEntry))) {
      map[src] = cachedEntry.dest;
      continue;
    }
    // ② 已经在附件库里：认作已固定，不复制第二份
    if (place && isInsideDir(place.dir, src)) {
      map[src] = src;
      if (sessionId) rememberPin(sessionId, src, src, await statSourceSafe(place, src));
      continue;
    }
    // ③ 现复制一份进附件库（源文件就在**会话那台机器**上：远端会话的截图在远端，
    //    远端附件库也在远端 —— 这是唯一需要 `srcMachine:'session'` 的入口）
    try {
      const staged = await stageAttachment({
        ...(scope || {}),
        srcPath: src,
        srcMachine: 'session',
        originalName: path.basename(src),
        mime: typeof opts.mimeOf === 'function' ? opts.mimeOf(src) : undefined
      });
      map[src] = staged.path;
      if (sessionId) rememberPin(sessionId, src, staged.path, await statSourceSafe(place, src));
    } catch (err) {
      missing.push({ path: src, errorCode: String((err && err.code) || 'PIN_FAILED') });
    }
  }
  return { ok: true, map, missing };
}

module.exports = {
  PIN_MAX_FILES,
  resolveAttachmentsDir,
  stageAttachment,
  pinDeliverableFiles,
  resetPinTableForTest: () => pinTable.clear(),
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
