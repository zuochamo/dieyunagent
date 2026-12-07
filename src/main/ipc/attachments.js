'use strict';

const { nativeImage, shell } = require('electron');
const fs = require('fs');
const {
  stageAttachment,
  stageAttachmentFiles,
  pinDeliverableFiles,
  resolveAttachmentsDir
} = require('../../attachment-store');
const { resolveAttachmentScope } = require('../../agent/deliverable-media');
const { scheduleAttachmentPrune } = require('../../attachment-retention');
const { getAgentLimits } = require('../../agent/agent-limits');

/**
 * @param {object} ctx
 */
function registerAttachmentsIpc(ctx) {
  const { ipcMain, clipboard, getLocalGateway, getReadableDirPath, getUserDataPath } = ctx;

  /**
   * 附件作用域只回答一件事：**这条会话在哪台机器上**（远端 / 本机）。
   *
   * 实现已上收到 `agent/deliverable-media.js#resolveAttachmentScope`：工具结果固定交付媒体
   * 时用的是**同一份**判定（`files:pin-deliverable` / `pin-deliverable-media` 两个入口共用一个来源），
   * 这里只补上本进程的 gateway 引用。
   *
   * @param {string} [sessionId]
   * @returns {Promise<{ target: object|null, ssh: object|null }>}
   */
  async function resolveStageScope(sessionId) {
    return resolveAttachmentScope(getLocalGateway(), sessionId);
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
   *
   * 实现只有一份：`attachment-retention.scheduleAttachmentPrune`（工具结果固定那条
   * `pin-deliverable-media` 关卡走同一个函数 —— 它在没有 Renderer 的宿主里是唯一写入口）。
   */
  function scheduleAttachmentRetention(scope) {
    const userData = typeof getUserDataPath === 'function' ? getUserDataPath() : '';
    scheduleAttachmentPrune(stageScopeDirs(scope), getAgentLimits(userData, 'default'));
  }

  /**
   * 交付媒体固定：把这一轮回答里要展示的图/音视频收进**用户级附件库**，返回 `原路径 → 正式副本`。
   *
   * 语义与 `files:stage` 同一份实现（`pinDeliverableFiles` → `stageAttachment`），差别只有两点：
   * - 源文件在**会话所在那台机器**上（SSH 会话就用手上的 sftp 读，见 `attachment-store.js`）；
   * - 失败单条只记 `missing`，不中断其余 —— 交付要尽量抢救，剩下的由界面如实说「文件已不在」。
   *
   * Renderer 在收尾时调它，然后把 trace / 正文里的引用改写成正式副本的路径：
   * 之后模型再怎么清临时目录，历史消息也不会悬空。
   */
  ipcMain.handle('files:pin-deliverable', async (_evt, payload) => {
    const filePaths = payload && Array.isArray(payload.paths) ? payload.paths : [];
    if (!filePaths.length) return { ok: true, map: {}, missing: [] };
    const scope = await resolveStageScope(payload.sessionId);
    const pinned = await pinDeliverableFiles(
      {
        ...scope,
        readableDirPath: getReadableDirPath(),
        userDataPath: getUserDataPath()
      },
      filePaths,
      // 会话内固定表：收尾改写正文引用时，源文件可能已经被删 —— 靠它拿回同一份副本
      { sessionId: payload.sessionId }
    );
    if (Object.keys(pinned.map).length) scheduleAttachmentRetention(scope);
    return pinned;
  });
  ipcMain.handle('files:stage', async (_evt, payload) => {
    // 进来的 `paths` 永远是**本机**路径（拖入 `webUtils.getPathForFile` / 文件选择框 / 粘贴路径），
    // 只有落点由会话决定（SSH 会话 = 远端附件库）。所以这里**不给 `srcMachine`**：缺省
    // `local` = 读本机磁盘，落点是远端就 sftp 上传。给成 `session` 会拿 `C:\…` 去远端 stat，
    // 整次 stage 直接 FILE_NOT_FOUND（2026-12-07 回归）。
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
