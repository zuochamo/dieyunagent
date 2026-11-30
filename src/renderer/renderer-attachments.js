/* global window, document, $, fetch, gwState, gatewayCall, pendingAttachments, composerBox, chatInput, currentSessionId, refreshContextProgress, appendBubble, insertComposerQuotedText, showAgentToast, updateComposerMentionMenu, focusChatInput, getAgentLimits, sanitizeOutboundImageUrl */
'use strict';

const attachmentsApi = window.diecloud || {};

const MAX_ATTACH_TEXT = 12000;
const IMAGE_ATTACH_RE = /\.(png|jpe?g|gif|webp|bmp|svg|heic|tiff?|ico)$/i;
const FALLBACK_IMAGE_ATTACH_MAX_MB = 15;

/**
 * 落盘作用域 = **当前会话**（只用来决定「在哪台机器上落盘」）。
 *
 * 附件库是用户级的（本机 `<userData>/gateway-readable/attachments`、远端
 * `<远端 HOME>/.dieyun/attachments`），不落进任何工作区 —— 所以不传路径、只传会话 id，
 * 由 Main 按会话解析远端/本机（`main/ipc/attachments.js#resolveStageScope`），
 * 渲染层不拼第二份逻辑。
 *
 * 为什么不能省掉这个 id：远端那份附件在**远端主机**上，读回时要知道去哪台机器
 * （`fs_read_file` 的远端目标由会话作用域解析，见 `chatImageReadParams`）。
 */
function attachmentStageSessionId() {
  return typeof currentSessionId !== 'undefined' && currentSessionId
    ? String(currentSessionId)
    : '';
}

/** 图片附件体积上限的唯一来源是 agent-limits.chatImagePreviewMaxMb（勿在此硬编码第二份）。 */
function attachmentImageMaxBytes() {
  let mb = FALLBACK_IMAGE_ATTACH_MAX_MB;
  try {
    if (typeof getAgentLimits === 'function') {
      const n = Number((getAgentLimits() || {}).chatImagePreviewMaxMb);
      if (Number.isFinite(n) && n > 0) mb = n;
    }
  } catch {
    /* 读配置失败退回默认，不影响发送 */
  }
  return Math.max(1, Math.round(mb * 1024 * 1024));
}

function attachmentToast(title, detail, opts) {
  if (typeof showAgentToast === 'function') showAgentToast(title, detail, opts || {});
}

function isImageAttachment(att) {
  if (!att) return false;
  if (att.mime && String(att.mime).startsWith('image/')) return true;
  return IMAGE_ATTACH_RE.test(String(att.originalName || att.path || ''));
}

function cloneAttachmentSnapshot(list) {
  return (list || []).map((att) => ({
    path: att.path,
    workspaceRelative: att.workspaceRelative,
    absolutePath: att.absolutePath,
    originalName: att.originalName,
    size: att.size,
    mime: att.mime,
    previewUrl: att.previewUrl,
    _pasteBase64: att._pasteBase64,
    _base64: att._base64
  }));
}

function agentAttachmentPath(att) {
  if (!att) return '';
  if (att.workspaceRelative) return att.workspaceRelative;
  return att.path || '';
}

function guessImageMime(att) {
  if (att && att.mime && String(att.mime).startsWith('image/')) return att.mime;
  const name = String((att && att.originalName) || '').toLowerCase();
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.gif')) return 'image/gif';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.bmp')) return 'image/bmp';
  if (name.endsWith('.svg')) return 'image/svg+xml';
  return 'image/jpeg';
}

function revokeAttachmentPreview(att) {
  if (att && att.previewUrl) {
    try {
      URL.revokeObjectURL(att.previewUrl);
    } catch {
      // ignore
    }
    att.previewUrl = null;
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function normalizeAttachmentBase64(base64) {
  const raw = String(base64 || '').trim();
  if (!raw) return '';
  const comma = raw.indexOf(',');
  const payload = comma >= 0 ? raw.slice(comma + 1) : raw;
  return payload.replace(/\s+/g, '');
}

async function readAttachmentBase64(att) {
  if (att && att._base64) return normalizeAttachmentBase64(att._base64);
  if (att && att._pasteBase64) {
    att._base64 = normalizeAttachmentBase64(att._pasteBase64);
    return att._base64;
  }
  if (!att || !att.path) throw new Error('附件路径无效');
  if (gwState.authed) {
    const limitBytes = attachmentImageMaxBytes();
    const fileBytes = Math.max(1, Number(att.size) || limitBytes);
    const maxBytes = Math.min(limitBytes, fileBytes);
    const r = await gatewayCall('fs.read_file', {
      filePath: att.path,
      encoding: 'base64',
      maxBytes
    });
    if (r && r.truncated) {
      const mb = Math.round((Number(r.size) || fileBytes) / 1024 / 1024);
      throw new Error(`图片未完整读取（约 ${mb}MB），请压缩后重试或使用 Ctrl+V 粘贴`);
    }
    const data = normalizeAttachmentBase64(r.data || '');
    if (!data) throw new Error('附件内容为空');
    att._base64 = data;
    return data;
  }
  throw new Error('无法读取附件内容');
}

async function addAttachmentsFromPaths(paths) {
  if (!paths || !paths.length || !attachmentsApi.stageFiles) return;
  const staged = await attachmentsApi.stageFiles(paths, { sessionId: attachmentStageSessionId() });
  for (const s of staged) {
    if (isImageAttachment(s) && gwState.authed && s.path && typeof gatewayCall === 'function') {
      try {
        const limitBytes = attachmentImageMaxBytes();
        const maxBytes = Math.min(limitBytes, Math.max(1, Number(s.size) || limitBytes));
        const r = await gatewayCall('fs.read_file', {
          filePath: s.absolutePath || s.workspaceRelative || s.path,
          encoding: 'base64',
          maxBytes
        });
        const base64 = normalizeAttachmentBase64(r?.data || '');
        if (base64 && !r?.truncated) {
          s._base64 = base64;
          s.previewUrl = `data:${guessImageMime(s)};base64,${base64}`;
        }
      } catch {
        // preview optional
      }
    }
    getPendingAttachments().push(s);
  }
  renderAttachmentChips();
}

function insertTextAtCursor(text) {
  if (!chatInput) return;
  const raw = String(text ?? '');
  if (!raw) return;
  const start = chatInput.selectionStart ?? chatInput.value.length;
  const end = chatInput.selectionEnd ?? start;
  chatInput.value = chatInput.value.slice(0, start) + raw + chatInput.value.slice(end);
  const pos = start + raw.length;
  chatInput.focus();
  chatInput.setSelectionRange(pos, pos);
  if (typeof refreshContextProgress === 'function') refreshContextProgress();
  if (typeof updateComposerMentionMenu === 'function') updateComposerMentionMenu();
}

function extractSyncImageFile(cd) {
  if (!cd) return null;
  const imageItems = [];
  for (const item of cd.items || []) {
    if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
      imageItems.push(item);
    }
  }
  if (imageItems.length) {
    const item =
      imageItems.find((it) => it.type === 'image/png') ||
      imageItems.find((it) => it.type === 'image/jpeg') ||
      imageItems[0];
    return item.getAsFile();
  }
  if (cd.files && cd.files.length) {
    return [...cd.files].find((f) => f.type && f.type.startsWith('image/')) || null;
  }
  return null;
}

function clipboardTypesSuggestImage(cd) {
  if (!cd) return false;
  for (const t of cd.types || []) {
    if (/^image\//i.test(t) || t === 'PNG' || t === 'JFIF') return true;
  }
  return false;
}

function clipboardHtmlImageDataUrl(cd) {
  if (!cd) return '';
  try {
    const html = cd.getData('text/html') || '';
    const m = html.match(/src=["'](data:image\/[^"']+)["']/i);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

function shouldProbeNativeClipboard(cd) {
  if (!cd) return true;
  const types = [...(cd.types || [])];
  if (clipboardTypesSuggestImage(cd)) return true;
  if (clipboardHtmlImageDataUrl(cd)) return true;
  const plain = cd.getData('text/plain') || '';
  // 截图剪贴板常有 text/plain 类型但内容为空
  if (types.includes('text/plain') && !plain.trim()) return true;
  if (!types.length && !plain.trim()) return true;
  return false;
}

async function addAttachmentFromBase64(name, base64, mime) {
  const normalized = normalizeAttachmentBase64(base64);
  if (!normalized) throw new Error('粘贴图片数据为空');

  // 落盘失败**不许吞**：吞掉就只能退成"只在内存里"的一份（`_pasteOnly`，没有 path），
  // 本轮图发得出去、历史里连附件条目都不会留下（`slimAttachmentForPersist` 对没有 path 的
  // 条目返回 null）—— 而界面刚才还提示过「已添加图片」。这里让错误向上抛，粘贴入口
  // （`handleComposerPaste` 的 catch）会如实告诉用户为什么没加上（远端未连接 / 主目录未知…）。
  let staged = null;
  if (attachmentsApi.stageBase64) {
    staged = await attachmentsApi.stageBase64({
      name,
      base64: normalized,
      mime,
      sessionId: attachmentStageSessionId()
    });
  }
  if (!staged) {
    // 没有落盘 API（非桌面入口）：只有在内存里这一份可用，发出去就算，不落库
    staged = {
      originalName: name,
      path: '',
      workspaceRelative: '',
      size: Math.max(1, Math.ceil((normalized.length * 3) / 4)),
      mime: mime || 'image/png',
      _pasteOnly: true
    };
  }
  staged._pasteBase64 = normalized;
  if (mime && String(mime).startsWith('image/')) {
    staged.previewUrl = `data:${mime};base64,${normalized}`;
  }
  getPendingAttachments().push(staged);
  renderAttachmentChips();
}

function notifyPasteAttachmentSuccess(name) {
  if (typeof showAgentToast !== 'function') return;
  showAgentToast('已添加图片', String(name || '图片').slice(0, 48), { variant: 'success' });
}

async function ingestClipboardImageFile(file) {
  if (!file) return false;
  const buf = await file.arrayBuffer();
  const base64 = arrayBufferToBase64(buf);
  const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
  const name =
    file.name && !/^image\.\w+$/i.test(file.name)
      ? file.name
      : `paste-${Date.now()}.${ext}`;
  await addAttachmentFromBase64(name, base64, file.type || 'image/png');
  return true;
}

function isPastedLocalImagePath(text) {
  const t = String(text || '').trim();
  if (!t || t.includes('\n') || t.includes('\r')) return false;
  if (!IMAGE_ATTACH_RE.test(t)) return false;
  return /^[a-zA-Z]:\\/.test(t) || t.startsWith('/') || t.startsWith('\\\\');
}

async function handleComposerPaste(e) {
  const cd = e.clipboardData;
  const imageFile = extractSyncImageFile(cd);
  const dataUrl = clipboardHtmlImageDataUrl(cd);
  const text = cd?.getData('text/plain')?.trim() || '';

  if (imageFile) {
    e.preventDefault();
    e.stopImmediatePropagation();
    await ingestClipboardImageFile(imageFile);
    notifyPasteAttachmentSuccess(imageFile.name);
    return;
  }

  if (dataUrl) {
    const m = dataUrl.match(/^data:(image\/[^;]+);base64,(.+)$/i);
    if (m) {
      e.preventDefault();
      e.stopImmediatePropagation();
      const pasteName = `paste-${Date.now()}.png`;
      await addAttachmentFromBase64(pasteName, m[2], m[1]);
      notifyPasteAttachmentSuccess(pasteName);
      return;
    }
  }

  if (text && isPastedLocalImagePath(text)) {
    e.preventDefault();
    e.stopImmediatePropagation();
    await addAttachmentsFromPaths([text]);
    notifyPasteAttachmentSuccess(text);
    return;
  }

  if (!shouldProbeNativeClipboard(cd) || !attachmentsApi.readClipboardImage) return;

  e.preventDefault();
  e.stopImmediatePropagation();

  const snap = await attachmentsApi.readClipboardImage();
  if (snap && snap.base64) {
    const pasteName = snap.name || `paste-${Date.now()}.png`;
    await addAttachmentFromBase64(pasteName, snap.base64, snap.mime || 'image/png');
    notifyPasteAttachmentSuccess(pasteName);
    return;
  }

  if (text) {
    insertTextAtCursor(text);
    return;
  }
  if (typeof showAgentToast === 'function') {
    showAgentToast('粘贴图片失败', '剪贴板中未检测到图片', { variant: 'error' });
  }
}

async function handleComposerDrop(e) {
  e.preventDefault();
  const files = [...(e.dataTransfer?.files || [])];
  if (!files.length) {
    const text = e.dataTransfer?.getData('text/plain')?.trim();
    if (text && typeof insertComposerQuotedText === 'function') {
      insertComposerQuotedText(text);
    }
    return;
  }
  const paths = [];
  for (const file of files) {
    // Electron 32+ 移除了 File.path，真实路径经 preload 的 webUtils.getPathForFile 获取
    const filePath =
      typeof window.diecloud?.getPathForFile === 'function'
        ? window.diecloud.getPathForFile(file)
        : file.path;
    if (filePath) {
      paths.push(filePath);
      continue;
    }
    const isImg = file.type.startsWith('image/') || IMAGE_ATTACH_RE.test(file.name || '');
    const buf = await file.arrayBuffer();
    const base64 = arrayBufferToBase64(buf);
    const mime = file.type || (isImg ? guessImageMime({ originalName: file.name }) : 'application/octet-stream');
    await addAttachmentFromBase64(file.name || (isImg ? 'drop.png' : 'file.bin'), base64, mime);
  }
  if (paths.length) await addAttachmentsFromPaths(paths);
}

let composerPasteCaptureBound = false;

function initComposerPasteAndDrop() {
  bindImageLightbox();
  if (!composerPasteCaptureBound) {
    composerPasteCaptureBound = true;
    document.addEventListener(
      'paste',
      (e) => {
        if (!e.target?.closest?.('#composer-box')) return;
        if (e.__dieyunComposerPasteHandled) return;
        e.__dieyunComposerPasteHandled = true;
        void handleComposerPaste(e).catch((err) => {
          const msg = err?.message || String(err);
          if (typeof showAgentToast === 'function') {
            showAgentToast('粘贴图片失败', msg.slice(0, 200), { variant: 'error' });
          } else {
            appendBubble('assistant', `粘贴图片失败：${msg}`, { error: true });
          }
        });
      },
      true
    );
  }
  const box = composerBox;
  if (!box) return;
  box.addEventListener('dragover', (ev) => {
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
  });
  box.addEventListener('drop', (ev) => {
    handleComposerDrop(ev).catch((err) => {
      appendBubble('assistant', `拖入附件失败：${err.message || err}`, { error: true });
    });
  });
}

/**
 * 通用图片全屏查看（**单一来源**：composer 附件预览与回答里的截图共用这一份）。
 *
 * 只是「给一个 URL，放大看」：不读盘、不管权限 —— 谁调谁负责拿到 URL
 * （回答里的图拿的是已有的 blob URL，不重复读盘）。
 */
let imageLightboxAction = null;
let imageLightboxOnClose = null;

function closeImageLightbox() {
  const overlay = $('image-lightbox');
  const img = $('image-lightbox-img');
  const bar = $('image-lightbox-bar');
  const nameEl = $('image-lightbox-name');
  const actionBtn = $('image-lightbox-action');
  if (overlay) overlay.hidden = true;
  if (img) {
    img.removeAttribute('src');
    img.alt = '';
  }
  if (nameEl) {
    nameEl.textContent = '';
    nameEl.hidden = true;
  }
  if (actionBtn) {
    actionBtn.textContent = '';
    actionBtn.hidden = true;
  }
  if (bar) bar.hidden = true;
  imageLightboxAction = null;
  const onClose = imageLightboxOnClose;
  imageLightboxOnClose = null;
  if (typeof onClose === 'function') onClose();
}

/**
 * @param {string} src 可直接塞进 img.src 的地址（blob: / data: / file 预览地址）
 * @param {string} [alt]
 * @param {{ name?: string, actionLabel?: string, onAction?: () => void, onClose?: () => void }} [opts]
 *   `name`：底部文件名；`actionLabel` + `onAction`：底部次要动作（如「在产物面板打开」）
 */
function openImageLightbox(src, alt, opts) {
  const overlay = $('image-lightbox');
  const img = $('image-lightbox-img');
  if (!overlay || !img || !src) return;
  const o = opts && typeof opts === 'object' ? opts : {};
  const bar = $('image-lightbox-bar');
  const nameEl = $('image-lightbox-name');
  const actionBtn = $('image-lightbox-action');
  const label = String(o.name || '').trim();
  imageLightboxAction = typeof o.onAction === 'function' ? o.onAction : null;
  imageLightboxOnClose = typeof o.onClose === 'function' ? o.onClose : null;
  img.src = src;
  img.alt = alt || label;
  if (nameEl) {
    nameEl.textContent = label;
    nameEl.hidden = !label;
  }
  const showAction = !!imageLightboxAction && !!o.actionLabel;
  if (actionBtn) {
    actionBtn.textContent = showAction ? String(o.actionLabel) : '';
    actionBtn.hidden = !showAction;
  }
  if (bar) bar.hidden = !label && !showAction;
  overlay.hidden = false;
}

let imageLightboxBound = false;

function bindImageLightbox() {
  if (imageLightboxBound) return;
  imageLightboxBound = true;
  const closeBtn = $('image-lightbox-close');
  if (closeBtn) {
    closeBtn.addEventListener('click', (e) => {
      e.preventDefault();
      closeImageLightbox();
    });
  }
  const overlay = $('image-lightbox');
  if (overlay) {
    // 点空白处关（图片本身不关，避免看大图时误触）
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeImageLightbox();
    });
  }
  const actionBtn = $('image-lightbox-action');
  if (actionBtn) {
    actionBtn.addEventListener('click', (e) => {
      e.preventDefault();
      const run = imageLightboxAction;
      closeImageLightbox();
      if (typeof run === 'function') run();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const box = $('image-lightbox');
    if (box && !box.hidden) closeImageLightbox();
  });
}

function renderAttachmentChips() {
  const box = $('composer-attachments');
  if (!box) return;
  // 重建 chips 会移除当前聚焦的按钮（如「×」），焦点会掉到 body、输入框看似丢光标
  const hadFocusInside = box.contains(document.activeElement);
  const pendingAttachments = getPendingAttachments();
  if (!pendingAttachments.length) {
    box.hidden = true;
    box.innerHTML = '';
    refreshContextProgress();
    if (hadFocusInside && typeof focusChatInput === 'function') focusChatInput();
    return;
  }
  box.hidden = false;
  box.innerHTML = '';
  pendingAttachments.forEach((att, idx) => {
    const chip = document.createElement('div');
    chip.className = 'attach-chip';
    if (isImageAttachment(att)) chip.classList.add('attach-chip-image');
    const label = document.createElement('span');
    label.title = att.path || att.originalName;
    if (isImageAttachment(att) && att.previewUrl) {
      const img = document.createElement('img');
      img.className = 'attach-chip-thumb';
      img.src = att.previewUrl;
      img.alt = att.originalName || '';
      img.title = '点击放大';
      img.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openImageLightbox(att.previewUrl, att.originalName || '', { name: att.originalName || '' });
      });
      chip.appendChild(img);
    }
    label.textContent = att.originalName;
    chip.appendChild(label);
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.setAttribute('aria-label', '移除');
    rm.textContent = '×';
    rm.addEventListener('click', () => {
      revokeAttachmentPreview(att);
      pendingAttachments.splice(idx, 1);
      renderAttachmentChips();
    });
    chip.appendChild(rm);
    box.appendChild(chip);
  });
  refreshContextProgress();
  if (hadFocusInside && typeof focusChatInput === 'function') focusChatInput();
}

async function processAttachmentsForSend(userText, attachments) {
  // 图片附件走「前置轻量标记」：历史折叠是压成一行 + 从头截断，
  // 标记必须排在消息最前面才不会被正文挤掉（否则模型连图在哪都不知道，无法补看）。
  const lead = [];
  const lines = [];
  if (userText) lines.push(userText);
  const imageParts = [];
  const list = attachments && attachments.length ? attachments : [];
  const imageAtts = list.filter((att) => isImageAttachment(att));
  const otherAtts = list.filter((att) => !isImageAttachment(att));

  /** 被排除的图片：只写进模型可见文本不够，用户也必须知道，否则会以为图已经发出去了。 */
  const excluded = [];
  const maxImageBytes = attachmentImageMaxBytes();

  if (imageAtts.length) {
    let seq = 0;
    for (const att of imageAtts) {
      if (att.size > maxImageBytes) {
        const mb = Math.round(maxImageBytes / 1024 / 1024);
        lead.push(`[附件图 ${att.originalName}: 超过 ${mb}MB，未随消息发送]`);
        excluded.push(`${att.originalName} 超过 ${mb}MB`);
        continue;
      }
      const filePath = agentAttachmentPath(att);
      seq += 1;
      lead.push(
        `[附件图 ${seq}/${imageAtts.length}: ${filePath || att.originalName}]`
      );
      let base64 = '';
      try {
        base64 = await readAttachmentBase64(att);
      } catch (err) {
        lead.push(`（读取失败: ${err.message || err}）`);
        excluded.push(`${att.originalName} 读取失败`);
        continue;
      }
      const mime = att.mime && String(att.mime).startsWith('image/') ? att.mime : guessImageMime(att);
      // 出站前按实际字节校正并校验格式：上游只收 png/jpeg/gif/webp，
      // 带 bmp/svg/heic … 出去会把整轮请求打成 HTTP 400 unsupported image。
      const url = sanitizeOutboundImageUrl(`data:${mime};base64,${base64}`);
      if (!url) {
        lead.push(
          `[附件图 ${seq}/${imageAtts.length}: ${filePath || att.originalName} 格式不受模型接口支持，未随消息发送]`
        );
        excluded.push(`${att.originalName} 格式不受支持（仅 png/jpeg/gif/webp）`);
        continue;
      }
      imageParts.push({ type: 'image_url', image_url: { url } });
    }
    if (imageParts.length) {
      lead.push('（重新查看某张图：fs_read_file 设 encoding=base64）');
    }
  }

  if (excluded.length) {
    attachmentToast('部分图片未随消息发送', `${excluded.join('；')}。可压缩后重新发送。`, {
      variant: 'warn',
      duration: 7000
    });
  }


  if (otherAtts.length) {
    if (lines.length) lines.push('');
    lines.push('【用户附件】');
    for (const att of otherAtts) {
      lines.push(`- ${att.originalName} (${att.size} bytes)\n  路径: ${agentAttachmentPath(att) || att.path}`);
      if (gwState.authed && att.size <= MAX_ATTACH_TEXT) {
        try {
          const r = await gatewayCall('fs.read_file', { filePath: att.path, encoding: 'utf8' });
          const text = String(r.data || '');
          if (text && !text.includes('\u0000')) {
            lines.push(`  内容预览:\n\`\`\`\n${text.slice(0, MAX_ATTACH_TEXT)}\n\`\`\``);
          }
        } catch {
          lines.push('  （无法以文本读取，可通过 fs_read_file 访问）');
        }
      }
    }
  }

  // 发送前不做「图片字符预估」提示：它唯一的判据是本地硬顶（llmRequestMaxChars），
  // 与中转实际放宽到多少无关 —— 中转一放宽就必然误报，且文案把它赖给「中转上限」。
  // 超限这一事实只在真失败后如实转述上游原文（renderer-agent-rust-loop.js 的
  // turn_overflow_stopped）。勿在此重新加回预估提示。
  const textForStorage = [...lead, ...lines].join('\n').trim() || userText || '';
  if (imageParts.length) {
    return {
      content: [
        { type: 'text', text: textForStorage || '请根据附件图片协助我。' },
        ...imageParts
      ],
      hasImages: true,
      textForStorage
    };
  }
  return {
    content: textForStorage || userText || '',
    hasImages: false,
    textForStorage
  };
}
