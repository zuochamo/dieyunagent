'use strict';

const { nativeImage, shell } = require('electron');
const fs = require('fs');
const {
  stageAttachment,
  stageAttachmentFiles,
  resolveAttachmentsDir
} = require('../../attachment-store');
const { pruneAttachmentImages } = require('../../attachment-retention');
const { getAgentLimits } = require('../../agent/agent-limits');

/**
 * @param {object} ctx
 */
function registerAttachmentsIpc(ctx) {
  const { ipcMain, clipboard, getLocalGateway, getReadableDirPath, getUserDataPath } = ctx;

  /**
   * 附件作用域只回答一件事：**这条会话在哪台机器上**（远端 / 本机）。
   *
   * 落点本身是用户级附件库（`attachment-store.js` 顶部注释），不进任何工作区：
   * SSH 会话的工作区是自己的 worktree，而要等到第一次开跑才建出来 ——
   * 「新建会话 → 立刻粘贴截图」正好抢在它之前，落进仓库根的图在会话进了 worktree 之后
   * 就再也读不回来（远端白名单只认 worktree + `$HOME` + `/tmp`），界面上正是
   * 「重启后图片读取失败」。
   *
   * 会话行里的 `workspace_path` 是「这条会话在哪」的唯一来源：重启后进程内还没有它，
   * 所以先 hydrate 一次（唯一实现 `gateway.hydrateSessionWorkspaceContext`）。
   *
   * @param {string} [sessionId]
   * @returns {Promise<{ target: object|null, ssh: object|null }>}
   */
  async function resolveStageScope(sessionId) {
    const gateway = getLocalGateway();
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

  function stageScopeDirs(scope) {
    return resolveAttachmentsDir({
      ...scope,
      readableDirPath: getReadableDirPath(),
      userDataPath: getUserDataPath()
    });
  }

  /**
   * 附件落盘后后台修剪：容量超限时从最旧的图片开始原地降采样。
   * 不 await、失败静默——保留策略绝不能拖慢或影响正常发送。
   */
  function scheduleAttachmentRetention(scope) {
    Promise.resolve()
      .then(() => {
        const userData = typeof getUserDataPath === 'function' ? getUserDataPath() : '';
        return pruneAttachmentImages({
          // 与落盘同一个库（见 stageScopeDirs）
          target: stageScopeDirs(scope),
          limits: getAgentLimits(userData, 'default')
        });
      })
      .catch(() => {
        /* 保留策略失败不影响发送 */
      });
  }

  ipcMain.handle('files:stage', async (_evt, payload) => {
    const filePaths = payload && Array.isArray(payload.paths) ? payload.paths : [];
    if (!filePaths.length) return [];
    const scope = await resolveStageScope(payload.sessionId);
    const staged = await stageAttachmentFiles(
      {
        ...scope,
        readableDirPath: getReadableDirPath(),
        userDataPath: getUserDataPath()
      },
      filePaths
    );
    scheduleAttachmentRetention(scope);
    return staged;
  });

  ipcMain.handle('files:stage-base64', async (_evt, payload) => {
    const name = payload && payload.name != null ? String(payload.name) : '';
    const base64 = payload && payload.base64 != null ? String(payload.base64) : '';
    const mime = payload && payload.mime ? String(payload.mime) : '';
    if (!name || !base64) return null;
    const buf = Buffer.from(base64, 'base64');
    const scope = await resolveStageScope(payload.sessionId);
    const staged = await stageAttachment({
      ...scope,
      readableDirPath: getReadableDirPath(),
      userDataPath: getUserDataPath(),
      buffer: buf,
      originalName: name,
      mime: mime || 'application/octet-stream'
    });
    scheduleAttachmentRetention(scope);
    return staged;
  });

  /**
   * 用系统播放器打开（浏览器播不了的编码、超大文件的兜底）。
   *
   * 路径校验**不在 Main 重写**：先让 Gateway 解析路径（读权限、工作区根、sidecar 映射都在它那儿），
   * 拿回它认可的绝对路径，再确认本机确实存在 —— 远端工作区的路径本机不存在，明确拒绝而不是
   * 悄悄什么都不发生。
   */
  ipcMain.handle('media:open-path', async (_evt, payload) => {
    const filePath = String((payload && payload.filePath) || '').trim();
    if (!filePath) return { ok: false, error: '路径为空' };
    try {
      const gateway = getLocalGateway();
      if (!gateway || typeof gateway.invokeRpc !== 'function') {
        return { ok: false, error: 'Gateway 未就绪' };
      }
      const probe = await gateway.invokeRpc(
        'artifact.read_file',
        { filePath, encoding: 'base64', maxBytes: 1 },
        { timeoutMs: 8000 }
      );
      const resolved = String((probe && probe.path) || '').trim();
      if (!resolved) return { ok: false, error: '无法解析文件路径' };
      if (!fs.existsSync(resolved)) {
        return { ok: false, error: '本机找不到该文件（远端工作区的文件请先下载到本地）' };
      }
      const err = await shell.openPath(resolved);
      return err ? { ok: false, error: String(err) } : { ok: true, path: resolved };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err || '打开失败') };
    }
  });

  ipcMain.handle('clipboard:read-image', async () => {
    // Electron 44 起 clipboard 收敛为 W3C 风格：read() 返回 ClipboardItem[]，
    // readImage/readBuffer/availableFormats 已移除，图片字节走 item.getType(mime)。
    try {
      const items = await clipboard.read();
      for (const item of items || []) {
        const imgType = ((item && item.types) || []).find(
          (t) => typeof t === 'string' && /^image\//i.test(t)
        );
        if (!imgType) continue;
        const blob = await item.getType(imgType);
        if (!blob) continue;
        let buf = Buffer.from(await blob.arrayBuffer());
        if (!buf.length) continue;
        let mime = imgType;
        if (imgType !== 'image/png') {
          const asImg = nativeImage.createFromBuffer(buf);
          if (asImg && !asImg.isEmpty()) {
            buf = asImg.toPNG();
            mime = 'image/png';
          }
        }
        if (buf.length) {
          const ext =
            mime === 'image/png'
              ? 'png'
              : String(mime.slice('image/'.length) || '').replace(/[^a-z0-9]/gi, '') || 'png';
          return {
            base64: buf.toString('base64'),
            mime,
            name: `paste-${Date.now()}.${ext}`
          };
        }
      }
      return null;
    } catch {
      return null;
    }
  });
}

module.exports = { registerAttachmentsIpc };
