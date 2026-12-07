/* global window, document, $, escapeHtml, settings, gwState, gatewayCall, withSessionRpcScope, tracePrefs, trackArtifactsFromTrace, clearArtifacts, renderArtifactsList, refreshContextProgress, scheduleContextProgressRefresh, getTextModelId, revokeAttachmentPreview, renderAttachmentChips, tryDetectResumeCheckpoint, showAgentToast, rollbackTurnFiles, prepareTurnForWithdraw, invalidateWorkspaceArtifacts, initMermaidRender, getCurrentUndoTurnId, AGENT_RUN_EVENT_TYPES, createAgentRunEvent, normalizeAgentRunEvent, agentRunEventFromTrace, applyAgentRunEventToLive, cloneTrace, resetActiveRunContextUiState, isActiveSessionSwitch, currentSessionId, maybeSaveRunningTraceCheckpoint, beginArtifactsUiBatch, endArtifactsUiBatch, splitPersistedAssistantTrace, parseTraceFromPersisted, unpackAssistantMeta, packMessageMeta, unpackMessageMeta, forceArtifactsUiRefreshAfterBatch, getAgentLimits, getSessionChangeRowsForAgent, renderChangesPane, collapseChatThinkingTraces, scrollChatToBottom, renderAssistantBubbleContent, dismissToolActivityFloat, initToolActivityFloat, maybeLoadOlderChatMessages, saveSessionMessageCache, getSessionCacheHasMore, getComposerQueue, chatAutoFollow, chatList, followChatStreamGrowth, isChatNearBottom, isSessionMessageCacheStale, loadChatFromGateway, finishAgentPrepPhase, sessionActiveRuns, stopChatFollowSettle */
'use strict';

function focusChatInput() {
  if (!chatInput) return;
  // 已在输入框内：不做任何事。重复 focus + setSelectionRange 会打断输入法组合、
  // 把光标强移到末尾，用户会感觉「光标丢失、打不了字」。
  if (document.activeElement === chatInput) return;
  requestAnimationFrame(() => {
    if (!chatInput.isConnected) return;
    if (document.activeElement === chatInput) return;
    try {
      chatInput.focus({ preventScroll: true });
      const end = chatInput.value.length;
      chatInput.setSelectionRange(end, end);
    } catch {
      try {
        chatInput.focus();
      } catch {
        // ignore
      }
    }
  });
}
function resolveCheckpointRestoreForAssistant(assistantIndex) {
  const userIdx = assistantIndex - 1;
  if (userIdx < 0 || messages[userIdx]?.role !== 'user') return null;
  if (getLastUserMessageIndex() !== userIdx) return null;
  return checkpointRestoreOptsForLastTurn();
}

function checkpointRestoreOptsForLastTurn() {
  const userIdx = getLastUserMessageIndex();
  if (userIdx < 0 || messages[userIdx]?.role !== 'user') return null;
  const meta = messages[userIdx].meta || resolveUserFooterMeta(messages[userIdx], userIdx);
  const undoTurnId =
    meta.undoTurnId ||
    (typeof getCurrentUndoTurnId === 'function' ? getCurrentUndoTurnId() : null);
  if (!undoTurnId) return null;
  return { undoTurnId, checkpointRestore: true };
}

function appendBubble(role, content, opts = {}) {
  const empty = $('chat-empty');
  if (empty && empty.parentNode) empty.remove();
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  if (opts.loading) div.classList.add('loading');
  if (opts.error) div.classList.add('error');
  if (opts.sessionId) div.dataset.runSessionId = String(opts.sessionId);
  if (role === 'assistant' && (opts.loading || opts.trace?.length || opts.hitRoundLimit || opts.structured)) {
    renderAssistantBubbleContent(div, {
      content: content || '',
      trace: opts.trace || [],
      hitRoundLimit: !!opts.hitRoundLimit,
      loading: !!opts.loading,
      stopped: !!opts.stopped,
      undoTurnId: opts.undoTurnId || null,
      checkpointRestore: !!opts.checkpointRestore
    });
  } else {
    div.textContent = content;
  }
  chatList.appendChild(div);
  // 助手回复的「朗读」按钮：挂在气泡**外侧**（气泡内容在流式/重渲染时会被
  // renderAssistantBubbleContent 的 replaceChildren 清空，挂在里面会被一起抹掉）。
  // 流式中的气泡不挂 —— 常驻按钮会诱使用户去念半截话；跑完那一拍由
  // renderer-chat-live-run.js#dispatchAgentRunEvent(DONE) 补挂。
  if (
    role === 'assistant' &&
    !opts.error &&
    !opts.loading &&
    typeof attachTtsBarToBubble === 'function'
  ) {
    attachTtsBarToBubble(div);
  }
  if (opts.skipScroll !== true) {
    if (role === 'assistant' && opts.loading) {
      // 新一轮开始：上一轮的收尾跟底窗口到此为止，滚动交回流式跟随
      if (typeof stopChatFollowSettle === 'function') stopChatFollowSettle({ capture: false });
    }
    scrollChatToBottom({ force: opts.forceScroll !== false });
  }
  return div;
}

function humanizeModelId(id) {
  return String(id || '')
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((w) => {
      if (/^v\d+$/i.test(w)) return w.toUpperCase();
      if (/^\d/.test(w)) return w;
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(' ');
}

function formatModelFooterLabel(modelId, route) {
  if (modelId && String(modelId).trim()) return humanizeModelId(modelId);
  return humanizeModelId(getTextModelId(settings)) || 'Auto';
}

/**
 * 落库 meta 的打包/剥离统一委托 session-context（agent-bundle 镜像为兼容全局）。
 *
 * 此处原有一份 packAssistantMeta（**不瘦身**）+ 一份 packUserMessageMeta（瘦身），
 * 而 assistant meta 是从内存里的 user meta 展开来的 —— 那个对象带着全量暂存附件
 * （_pasteBase64 / _base64 / previewUrl），于是同一条附件在库里存两份：一份瘦的
 * user 行、一份带 base64 的 assistant 行（实测 123 行 38.4MB，最大单行 7.1MB）。
 * 现在「附件只存引用、meta 不收字节」由 packMessageMeta 单点保证。
 */
function packAssistantMeta(content, meta) {
  return packMessageMeta(content, meta, { role: 'assistant' });
}

function packUserMessageMeta(content, meta) {
  return packMessageMeta(content, meta, { role: 'user' });
}

function unpackAssistantMeta(raw) {
  return unpackMessageMeta(raw);
}

function unpackUserMessageContent(raw) {
  return unpackMessageMeta(raw);
}

function getLastUserMessageIndex() {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return i;
  }
  return -1;
}

function normalizeTurnFooterMeta(meta, msg) {
  const m = { ...(meta || {}) };
  if (!m.modeLabel) m.modeLabel = 'Agent';
  if (!m.modelLabel && m.modelId) m.modelLabel = humanizeModelId(m.modelId);
  if (!m.modelLabel) m.modelLabel = formatModelFooterLabel(getTextModelId(settings));
  if (!m.ts) m.ts = msg?.created_at || Date.now();
  return m;
}

function resolveUserFooterMeta(msg, msgIndex) {
  let meta = {};
  const next = messages[msgIndex + 1];
  if (next && next.role === 'assistant') {
    const a = unpackAssistantMeta(next.content);
    if (a.meta) meta = { ...a.meta };
  }
  const userUnpack = unpackUserMessageContent(msg.content);
  if (userUnpack.meta) meta = { ...meta, ...userUnpack.meta };
  if (msg.meta) meta = { ...meta, ...msg.meta };
  return normalizeTurnFooterMeta(meta, msg);
}

function resolveUserTurnCopyText(msg, meta) {
  if (!msg) return '';
  const merged = { ...(meta || {}), ...(msg.meta || {}) };
  const fromMeta = String(merged.inputText || '').trim();
  if (fromMeta) return fromMeta;
  const unpacked = unpackUserMessageContent(msg.content);
  const fromPacked = String(unpacked.meta?.inputText || '').trim();
  if (fromPacked) return fromPacked;
  const plain = String(unpacked.content || '').trim();
  if (plain) return plain;
  const display = String(msg.displayContent || '').trim();
  if (!display) return '';
  return display.replace(/\n📎[^\n]*$/u, '').trim() || display;
}

async function copyTurnText(text) {
  const t = String(text || '').trim();
  if (!t) {
    if (typeof showAgentToast === 'function') {
      showAgentToast('复制失败', '没有可复制的内容', { variant: 'error' });
    }
    return;
  }
  try {
    // 写剪贴板只有一份实现（renderer-utils.js#writeClipboardText）：
    // 顺序（异步 API 优先）+ 焦点交还都在那一处，这里只管提示与焦点归位。
    const copied = await writeClipboardText(t);
    if (!copied) throw new Error('clipboard unavailable');
    if (typeof focusChatInput === 'function') focusChatInput();
    if (typeof showAgentToast === 'function') {
      const preview = t.length > 48 ? `${t.slice(0, 48)}…` : t;
      showAgentToast('已复制', preview, { variant: 'success' });
    }
  } catch {
    if (typeof showAgentToast === 'function') {
      showAgentToast('复制失败', '无法写入剪贴板', { variant: 'error' });
    }
  }
}

var CHAT_IMAGE_ATTACH_RE = /\.(png|jpe?g|gif|webp|bmp|svg|heic|tiff?|ico)$/i;
function chatImagePreviewMaxBytes() {
  const mb =
    typeof getAgentLimits === 'function' ? getAgentLimits().chatImagePreviewMaxMb : 15;
  return Math.max(1, Number(mb) || 15) * 1024 * 1024;
}

function isChatImageAttachment(att) {
  if (!att) return false;
  if (att.mime && String(att.mime).startsWith('image/')) return true;
  return CHAT_IMAGE_ATTACH_RE.test(String(att.originalName || att.path || ''));
}

function chatAttachmentName(att) {
  return String(att?.originalName || att?.path || '图片');
}

function chatImageMime(att) {
  if (att?.mime && String(att.mime).startsWith('image/')) return att.mime;
  const name = chatAttachmentName(att).toLowerCase();
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.gif')) return 'image/gif';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.bmp')) return 'image/bmp';
  if (name.endsWith('.svg')) return 'image/svg+xml';
  return 'image/jpeg';
}

function attachmentReadPath(att) {
  if (!att) return '';
  return String(att.absolutePath || att.workspaceRelative || att.path || '').trim();
}

/**
 * 历史图片的读取参数。
 *
 * **要带会话作用域**，且用既有唯一实现 `withSessionRpcScope`（`renderer-gateway.js`：
 * sessionId + 该会话的工作区根），不在渲染层再拼一份。
 *
 * 为什么非带不可：附件落在用户级附件库里（本机 `<userData>/gateway-readable/attachments`、
 * 远端 `<远端 HOME>/.dieyun/attachments`，见 `attachment-store.js`），远端那一份只在
 * **远端主机**上。`fs.read_file` 去哪台机器、用哪套允许根，全由这次调用的会话作用域解析 ——
 * 不带作用域时 Gateway 只能按当前视图工作区猜：在 A 会话里看 B 会话的历史图、或重启后视图
 * 还没切回来时，远端目标解析不出来或落到另一台机器，界面就只剩一句「图片读取失败」。
 */
function chatImageReadParams(att, sessionId, maxBytes) {
  return withSessionRpcScope(
    {
      filePath: attachmentReadPath(att),
      encoding: 'base64',
      maxBytes
    },
    sessionId
  );
}

/**
 * 「等通道就绪再试一次」的失败码：远端没连上 / 会话作用域解析不出来 / Gateway 还没起。
 *
 * 为什么不当成终态：这些都不是「这张图没了」，而是「读它的那条通道还没就绪」。历史图片在
 * 窗口刚起来就渲染，而 SSH 会话 + 远端 Agent 要晚几秒才连上（本机实测启动后约 3~4s），
 * 一次性读会把「还没连上」显示成「图片读取失败」—— 这正是「有时候重启后图片读取失败」。
 * 等的是 `gateway:ssh-reconnected` 这一个事实，不做轮询、不做退避。
 */
const CHAT_IMAGE_TRANSIENT_CODES = new Set([
  'SSH_NOT_CONNECTED',
  'REMOTE_TARGET_UNRESOLVED',
  'GATEWAY_UNAVAILABLE'
]);

function isTransientChatImageError(err) {
  const code = err && err.code ? String(err.code) : '';
  return CHAT_IMAGE_TRANSIENT_CODES.has(code);
}

/**
 * 「这条路径确实不存在」（被清理 / 移动 / 引用过期）：`FILE_NOT_FOUND`。
 *
 * 判据只有一份，在 Gateway 侧：`fs.read_file` 用 `path-policy.isPathMissingError`
 * （本机 `ENOENT` / SFTP `2`·`11` / 远端 RPC ENOENT）统一标成这个码。渲染层只认这个码，
 * 不再对 message 做「No such file」之类的猜词。
 *
 * 为什么必须与「通道没就绪」分开：前者等重连会自愈，这个不会 —— 图真的没了。
 * 2026-12-02 实测：模型在同一个回合里 `rm` 掉自己刚读过的截图，回答下面三个框全写
 * 「图片读不出来」，用户以为是软件坏了。
 */
function isMissingImageError(err) {
  const code = err && err.code ? String(err.code) : '';
  return code === 'FILE_NOT_FOUND';
}

/** 等通道就绪的图片：img → { statusEl, att }。重连事件到达后各试一次，然后出队。 */
const pendingChatImageReads = new Map();
let chatImageRetryWired = false;

function retryPendingChatImageReads() {
  const items = [...pendingChatImageReads.entries()];
  pendingChatImageReads.clear();
  for (const [img, ctx] of items) {
    if (!img || !img.isConnected) continue;
    void hydrateChatImageAttachment(img, ctx.statusEl, ctx.att);
  }
}

function wireChatImageRetry() {
  if (chatImageRetryWired) return;
  const api = typeof window !== 'undefined' ? window.diecloud : null;
  if (!api || typeof api.onGatewaySshReconnected !== 'function') return;
  chatImageRetryWired = true;
  api.onGatewaySshReconnected(() => retryPendingChatImageReads());
}

function queuePendingChatImageRead(img, statusEl, att) {
  // 先剪掉已经离场的节点：否则一次运行里翻过的会话会一直挂在表上
  for (const node of pendingChatImageReads.keys()) {
    if (!node.isConnected) pendingChatImageReads.delete(node);
  }
  pendingChatImageReads.set(img, { statusEl, att });
  wireChatImageRetry();
}

function normalizeChatBase64(base64) {
  const raw = String(base64 || '').trim();
  if (!raw) return '';
  const comma = raw.indexOf(',');
  return (comma >= 0 ? raw.slice(comma + 1) : raw).replace(/\s+/g, '');
}

function chatImageDataUrl(att) {
  const preview = String(att?.previewUrl || '');
  if (preview.startsWith('data:image/') || preview.startsWith('blob:')) return preview;
  const base64 = normalizeChatBase64(att?._base64 || att?._pasteBase64);
  return base64 ? `data:${chatImageMime(att)};base64,${base64}` : '';
}

async function hydrateChatImageAttachment(img, statusEl, att) {
  if (!img || !att) return;
  const existing = String(img.getAttribute('src') || img.src || '').trim();
  if (existing && existing !== window.location.href) return;

  const inline = chatImageDataUrl(att);
  if (inline) {
    img.src = inline;
    img.hidden = false;
    if (statusEl) statusEl.textContent = chatAttachmentName(att);
    return;
  }

  const size = Number(att.size) || 0;
  if (size > chatImagePreviewMaxBytes()) {
    if (statusEl) statusEl.textContent = '图片过大，未预览';
    return;
  }
  const filePath = attachmentReadPath(att);
  // `gwState.authed` 不再当门槛：`gatewayCall` 自己会等本地 Gateway 就绪
  // （`ensureLocalGatewayReady`），在渲染层再判一次只会多出一个「图片待读取」的死角。
  if (!filePath || typeof gatewayCall !== 'function') {
    if (statusEl) statusEl.textContent = '图片待读取';
    return;
  }
  try {
    const sid = typeof currentSessionId !== 'undefined' ? currentSessionId : '';
    const r = await gatewayCall(
      'fs.read_file',
      chatImageReadParams(att, sid, chatImagePreviewMaxBytes())
    );
    if (!img.isConnected) return;
    if (r && r.truncated) {
      if (statusEl) statusEl.textContent = '图片过大，未预览';
      return;
    }
    const base64 = normalizeChatBase64(r?.data || '');
    if (!base64) {
      if (statusEl) statusEl.textContent = '图片为空';
      return;
    }
    img.src = `data:${chatImageMime(att)};base64,${base64}`;
    img.hidden = false;
    if (statusEl) statusEl.textContent = chatAttachmentName(att);
  } catch (err) {
    if (!img.isConnected) return;
    if (isTransientChatImageError(err)) {
      // 通道就绪后自动补上（见 wireChatImageRetry），别把「还没连上」说成「读不出来」
      if (statusEl) statusEl.textContent = '等待远端连接，连上后自动显示';
      queuePendingChatImageRead(img, statusEl, att);
      return;
    }
    if (isMissingImageError(err)) {
      // 图真的没了（附件库被修剪 / 文件被移走）：重试没用，也不能说成「读取失败」那种软件故障。
      // 照样要留证据（下面那条 warn）——「读不到」不许只剩界面上一句话。
      if (statusEl) statusEl.textContent = '图片已不在（可能已被清理）';
    } else if (statusEl) statusEl.textContent = '图片读取失败';
    // 失败原因不许只留在界面上的一句文案里：下次排查要能直接看到到底是哪条路径、什么错
    console.warn('[chat-image] 读取失败', {
      code: (err && err.code) || '',
      message: String((err && err.message) || err),
      path: filePath
    });
  }
}

function renderUserAttachments(container, attachments) {
  const list = (attachments || []).filter(Boolean);
  if (!container || !list.length) return;
  const wrap = document.createElement('div');
  wrap.className = 'msg-user-attachments';
  for (const att of list) {
    if (isChatImageAttachment(att)) {
      const figure = document.createElement('figure');
      figure.className = 'msg-user-image';
      const img = document.createElement('img');
      img.alt = chatAttachmentName(att);
      img.loading = 'lazy';
      img.decoding = 'async';
      const status = document.createElement('figcaption');
      status.textContent = chatAttachmentName(att);
      const dataUrl = chatImageDataUrl(att);
      if (dataUrl) {
        img.src = dataUrl;
      } else {
        img.hidden = true;
        status.textContent = `${chatAttachmentName(att)} · 读取中`;
        hydrateChatImageAttachment(img, status, att);
      }
      img.addEventListener('click', () => {
        figure.classList.toggle('is-expanded');
      });
      figure.appendChild(img);
      figure.appendChild(status);
      wrap.appendChild(figure);
      continue;
    }
    const file = document.createElement('div');
    file.className = 'msg-user-file';
    file.textContent = chatAttachmentName(att);
    wrap.appendChild(file);
  }
  container.appendChild(wrap);
}

function mkMsgActionBtn({ title, ariaLabel, html, onClick, action }) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'msg-action-btn';
  btn.title = title;
  btn.setAttribute('aria-label', ariaLabel);
  if (action) btn.dataset.action = action;
  btn.innerHTML = html;
  btn.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    const turn = btn.closest('.msg-turn');
    if (turn) turn.classList.add('is-footer-active');
  });
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (typeof onClick === 'function') onClick();
  });
  return btn;
}

function isAgentRunStillActive() {
  const live = sessionActiveRuns.get(currentSessionId);
  return !!(live && !live.finished);
}

function isWithdrawableTurn(msgIndex, meta) {
  const next = messages[msgIndex + 1];
  const hasAssistantReply = !!(next && next.role === 'assistant');
  if (meta?.undoTurnId) {
    if (meta.undoFinalized) return true;
    return hasAssistantReply;
  }
  if (!hasAssistantReply) return false;
  return meta?.inputText != null || (Array.isArray(meta?.attachments) && meta.attachments.length > 0);
}

function canWithdrawUserTurn(msgIndex) {
  if (isAgentRunStillActive() || msgIndex < 0 || getLastUserMessageIndex() !== msgIndex) return false;
  const msg = messages[msgIndex];
  if (!msg || msg.role !== 'user') return false;
  const meta = msg.meta || resolveUserFooterMeta(msg, msgIndex);
  return isWithdrawableTurn(msgIndex, meta);
}

function buildMsgTurnFooter(meta, { canWithdraw, msgIndex, copyText }) {
  const footer = document.createElement('div');
  footer.className = 'msg-turn-footer';
  footer.dataset.copyText = String(copyText || '');
  if (msgIndex >= 0) footer.dataset.msgIndex = String(msgIndex);
  const metaSpan = document.createElement('span');
  metaSpan.className = 'msg-turn-meta';
  const mode = meta.modeLabel || 'Agent';
  const model = meta.modelLabel || '—';
  // 旧实现是 `Number(ts) || Date.now()`：缺失/非数值时显示「现在」而不是留空（别丢这个回退）。
  const time = fmtClock(meta.ts) || fmtClock(Date.now());
  metaSpan.textContent = `${mode} · ${model} · ${time}`;
  footer.appendChild(metaSpan);

  const actions = document.createElement('div');
  actions.className = 'msg-turn-actions';

  if (canWithdraw) {
    actions.appendChild(
      mkMsgActionBtn({
        title: '撤回本轮改动（恢复代码并撤回到输入框）',
        ariaLabel: '撤回本轮改动',
        action: 'withdraw',
        html:
          '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H12"/></svg>',
        onClick: () => withdrawUserTurn(msgIndex)
      })
    );
  }

  actions.appendChild(
    mkMsgActionBtn({
      title: '复制',
      ariaLabel: '复制',
      action: 'copy',
      html:
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="11" height="11" rx="1"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>',
      onClick: () => copyTurnText(copyText)
    })
  );

  footer.appendChild(actions);
  return footer;
}

function appendUserTurn(displayContent, opts = {}) {
  const empty = $('chat-empty');
  if (empty && empty.parentNode) empty.remove();
  const turn = document.createElement('div');
  turn.className = 'msg-turn';
  const bubble = document.createElement('div');
  bubble.className = 'msg user';
  const attachments = opts.attachments || [];
  if (attachments.length) {
    const textEl = document.createElement('div');
    textEl.className = 'msg-user-text';
    textEl.textContent = displayContent || '(附件)';
    bubble.appendChild(textEl);
    renderUserAttachments(bubble, attachments);
  } else {
    bubble.textContent = displayContent || '(附件)';
  }
  turn.appendChild(bubble);
  if (opts.footer) {
    turn.appendChild(opts.footer);
  }
  chatList.appendChild(turn);
  if (opts.skipScroll !== true) {
    scrollChatToBottom({ force: opts.forceScroll !== false });
  }
  return { turn, bubble };
}

/**
 * 回合触发归因条的标题：kind → 文案，唯一一份。
 *
 * kind 只在有 Producer 时才登记（当前是 `plans/plan-run-turn.js#buildPlanRunTrigger`）；
 * 未登记的 kind 回落「系统触发」—— 不猜、不关键词匹配。
 */
const TRIGGER_NOTICE_TITLES = {
  schedule: '定时任务触发',
  goal: '目标续跑触发',
  alive: '心跳触发'
};

/**
 * kind → 图标（唯一一份）：触发条与侧栏会话行都从这里取，别处不再各拼一份 SVG。
 * 侧栏用 [`triggerIconSvg`]（未登记的 kind 返回空串 = 不画图标），触发条用 [`TRIGGER_NOTICE_ICONS`]（回落 default）。
 */
const TRIGGER_NOTICE_ICONS = {
  schedule:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  goal:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/></svg>',
  alive:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l2-6 3 12 2.5-6H21"/></svg>',
  // 内网对端会话（与某台 agent 的对话）**不是触发**，但侧栏会话行图标只有这一份来源，
  // 所以登记在这里；形状照抄侧栏 Bot 页签的图标（`index.html` 的 `data-side-tab="bot"`：
  // 气泡 + 三个点），两处看起来是同一个东西。
  peer:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.9" y="3.8" width="18.2" height="11.6" rx="3"/><path d="M7.6 15.4v3.6l4.2-3.6"/><circle cx="8" cy="9.6" r="1.1" fill="currentColor" stroke="none"/><circle cx="12" cy="9.6" r="1.1" fill="currentColor" stroke="none"/><circle cx="16" cy="9.6" r="1.1" fill="currentColor" stroke="none"/></svg>',
  default:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h10"/></svg>'
};

/** 触发归因图标（只认登记过的 kind）：侧栏等「有就画、没有就不画」的场景用。 */
function triggerIconSvg(kind) {
  return TRIGGER_NOTICE_ICONS[String(kind || '')] || '';
}

function triggerNoticeTitle(trigger) {
  const t = trigger || {};
  const base = TRIGGER_NOTICE_TITLES[String(t.kind || '')] || '系统触发';
  const name = String(t.planName || '').trim();
  return name ? `${base} · ${name}` : base;
}

/**
 * 非人类触发的一轮：渲染成「触发条」，不再冒充用户气泡。
 *
 * 折叠一行（图标 + 标题 + 时间 + 折叠箭头），点开看这一轮实际收到的正文。
 * 正文原样展示（就是模型当时读到的那段），不做任何前缀剥离——归因由 meta 表达，
 * 不靠解析字符串。落库来源唯一：user meta 的 `trigger`
 * （见 `agent/session-context.js#slimTriggerForPersist` / `plans/plan-run-turn.js`）。
 */
function appendTriggerNotice(displayContent, opts = {}) {
  const empty = $('chat-empty');
  if (empty && empty.parentNode) empty.remove();
  const trigger = opts.trigger || {};
  const turn = document.createElement('div');
  turn.className = 'msg-turn msg-turn-trigger';
  const notice = document.createElement('div');
  notice.className = 'msg-trigger';

  const header = document.createElement('button');
  header.type = 'button';
  header.className = 'msg-trigger-header';
  header.setAttribute('aria-expanded', 'false');

  const icon = document.createElement('span');
  icon.className = 'msg-trigger-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML =
    TRIGGER_NOTICE_ICONS[String(trigger.kind || '')] || TRIGGER_NOTICE_ICONS.default;

  const title = document.createElement('span');
  title.className = 'msg-trigger-title';
  title.textContent = triggerNoticeTitle(trigger);

  const time = document.createElement('time');
  time.className = 'msg-trigger-time';
  const ts = Number(opts.ts) > 0 ? Number(opts.ts) : Date.now();
  time.dateTime = new Date(ts).toISOString();
  time.textContent = fmtClock(ts);

  const chevron = document.createElement('span');
  chevron.className = 'msg-trigger-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.innerHTML =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>';

  header.appendChild(icon);
  header.appendChild(title);
  header.appendChild(time);
  header.appendChild(chevron);

  const body = document.createElement('div');
  body.className = 'msg-trigger-body';
  body.textContent = String(displayContent || '');
  body.hidden = true;

  header.addEventListener('click', () => {
    const open = notice.classList.toggle('is-open');
    body.hidden = !open;
    header.setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  notice.appendChild(header);
  notice.appendChild(body);
  turn.appendChild(notice);
  if (opts.footer) turn.appendChild(opts.footer);
  chatList.appendChild(turn);
  if (opts.skipScroll !== true) {
    scrollChatToBottom({ force: opts.forceScroll !== false });
  }
  return { turn, bubble: notice };
}

function updateUserTurnFooter(turnEl, meta, footerOpts) {
  if (!turnEl) return;
  const old = turnEl.querySelector('.msg-turn-footer');
  if (old) old.remove();
  turnEl.appendChild(buildMsgTurnFooter(meta, footerOpts));
}

function finalizeUserTurnFooter(turnEl, msgIndex, meta) {
  const msg = messages[msgIndex];
  if (!msg || msg.role !== 'user') return;
  const normalized = normalizeTurnFooterMeta(meta, msg);
  msg.meta = normalized;
  const copyText = resolveUserTurnCopyText(msg, normalized);
  updateUserTurnFooter(turnEl, normalized, {
    canWithdraw: canWithdrawUserTurn(msgIndex),
    msgIndex,
    copyText
  });
}
async function withdrawUserTurn(msgIndex) {
  if (!canWithdrawUserTurn(msgIndex)) return;
  const msg = messages[msgIndex];
  if (!msg || msg.role !== 'user') return;
  // 撤回用的 `undoTurnId` 必须走**合并后的页脚 meta**（`resolveUserFooterMeta`）：
  // 它落在**助手消息**的 meta 里（落库的 user 消息只存 inputText / attachments）。
  // 以前这里写的是 `msg.meta || resolveUserFooterMeta(...)`，而重载后的 user 消息一定有 meta
  // （哪怕只有 inputText）→ 短路，`undoTurnId` 恒为 undefined → 点撤回只删消息、文件一动不动、
  // 一条提示都没有（2026-12-06 用户报「SSH 模式撤回一直无效」的真因，与 worktree 无关）。
  const meta = resolveUserFooterMeta(msg, msgIndex);
  const undoTurnId = meta.undoTurnId;
  const sessionId = currentSessionId;
  const removeCount =
    messages[msgIndex + 1] && messages[msgIndex + 1].role === 'assistant' ? 2 : 1;
  const messageId = [];
  for (let i = 0; i < removeCount; i++) {
    const m = messages[msgIndex + i];
    if (!m) continue;
    const lid =
      m.localMsgId != null ? Number(m.localMsgId) : m.id != null ? Number(m.id) : null;
    if (lid && Number.isFinite(lid)) messageId.push(lid);
  }
  const recallInputText = meta.inputText || msg.displayContent || '';
  const recallAttachments = (meta.attachments || []).map((att) => ({ ...att }));

  messages.splice(msgIndex, removeCount);
  if (typeof saveSessionMessageCache === 'function') {
    saveSessionMessageCache(sessionId, messages, {
      hasMore: typeof getSessionCacheHasMore === 'function' ? getSessionCacheHasMore(sessionId) : false
    });
  }
  if (typeof refreshHistoryList === 'function') refreshHistoryList();
  for (const att of getPendingAttachments()) revokeAttachmentPreview(att);
  const pendingAttachments = getPendingAttachments();
  pendingAttachments.length = 0;
  for (const att of recallAttachments) pendingAttachments.push(att);
  renderAttachmentChips();
  chatInput.value = recallInputText;
  if (typeof renderChatFromMessagesYielding === 'function') {
    void renderChatFromMessagesYielding();
  } else {
    renderChatFromMessages();
  }
  focusChatInput();
  tryDetectResumeCheckpoint(sessionId);

  void (async () => {
    try {
      if (gwState.authed && sessionId) {
        try {
          const del = await gatewayCall('memory.messages_delete_turn', {
            sessionId,
            messageId,
            removeCount: messageId.length ? undefined : removeCount
          });
          if (del && del.deleted === 0 && (messageId.length > 0 || removeCount > 0)) {
            showAgentToast('记忆未同步', 'SQLite 未删除任何消息，请稍后重试', { variant: 'error' });
          }
        } catch (e) {
          console.warn(e);
          showAgentToast('记忆未同步', 'SQLite 消息删除失败，请稍后重试', { variant: 'error' });
        }
      }
      // 撤不回文件时必须**说出来**：静默 return 的结果是「消息删了、文件还在、用户以为撤回了」。
      // 两种原因分别说清（文案在这里给，理由码由 Main 出，见 undo.can_rollback 的 reason）。
      const cannotRestore = (reason) => {
        const why =
          reason === 'not-latest'
            ? '该轮之后还有更新的一轮改动，只能从最后一轮往前撤。'
            : reason === 'not-finalized'
              ? '这一轮还没收尾，稍等再撤。'
              : reason === 'already-rolled-back'
                ? '这一轮的文件已经撤回过。'
                : reason === 'disabled'
                  ? '撤回功能未启用。'
                  : '没找到这一轮的撤回记录（更早的会话可能没有）。';
        showAgentToast('文件未撤回', `${why}消息已经撤回，文件改动仍保留。`, {
          variant: 'info',
          duration: 8000
        });
      };
      if (!undoTurnId) {
        cannotRestore('no-record');
        return;
      }
      const prep =
        typeof prepareTurnForWithdraw === 'function'
          ? await prepareTurnForWithdraw(undoTurnId, sessionId)
          : { canRollbackFiles: false, reason: '' };
      if (!prep.canRollbackFiles) {
        cannotRestore(prep.reason || '');
        return;
      }
      showAgentToast('正在恢复文件', '撤回已在后台进行，请稍候…', { variant: 'info', duration: 4000 });
      const runWs =
        (typeof resolveSessionWorkspacePathSync === 'function' &&
          resolveSessionWorkspacePathSync(sessionId)) ||
        (typeof window !== 'undefined' &&
          String(currentSessionId) === String(sessionId) &&
          window.activeViewSessionWorkspacePath) ||
        null;
      const rb = await rollbackTurnFiles(undoTurnId, sessionId, runWs || undefined);
      if (!rb || rb.ok === false || (rb.errors && rb.errors.length)) {
        showAgentToast(
          '文件恢复失败',
          (rb && rb.errors && rb.errors[0] && rb.errors[0].error) ||
            (rb && rb.error) ||
            '部分文件未能恢复',
          { variant: 'error' }
        );
        return;
      }
      if (rb && rb.committed !== false) {
        const n = rb.restored != null ? rb.restored : (rb.files && rb.files.length) || 0;
        if (n > 0) showAgentToast('已恢复文件', `已恢复 ${n} 个文件`, { variant: 'success' });
      }
      // 本轮提交过的改动（模型常自己 git commit + merge 进主目录）：退掉了要说清楚，
      // 否则用户只看「已恢复 N 个文件」，项目里的提交还在 —— 又一次「撤回成功、代码没撤」。
      if (rb && rb.notice) {
        showAgentToast('已撤回本轮提交', rb.notice, { variant: 'success', duration: 8000 });
      }
      // 覆盖不到的路径（本轮 shell 命令改的文件 / 拿不到回合开始树）必须说出来：
      // 以前这里只按「写成功了几个文件」报成功，用户看到的是「撤回成功、代码没变」
      if (rb && rb.warning) {
        showAgentToast('部分改动未还原', rb.warning, { variant: 'info', duration: 8000 });
      }
      // 撤回中途切走：勿清当前可见会话的文件区/产物
      if (String(currentSessionId || '') === String(sessionId || '')) {
        if (typeof invalidateWorkspaceArtifacts === 'function') invalidateWorkspaceArtifacts();
      }
    } catch (e) {
      console.warn('withdraw background restore failed', e);
      showAgentToast('文件恢复失败', e.message || String(e), { variant: 'error' });
    }
  })();
}
/** 系统托盘通知（Win10/11 为操作中心 Toast，非聊天区气泡） */
function showTrayBalloon(title, body) {
  const content = String(body || '').slice(0, 256);
  const t = String(title || '叠云 Agent').slice(0, 64);
  if (chatRenderApi.trayNotify) {
    chatRenderApi
      .trayNotify({ title: t, content: content || t })
      .then((r) => {
        if (r && r.channel === 'tooltip-only') {
          showAgentToast(t, content, { variant: 'success' });
        }
      })
      .catch(() => {
        showAgentToast(t, content, { variant: 'success' });
      });
    return;
  }
  showAgentToast(t, content, { variant: 'success' });
}

function showAgentToast(title, body, opts = {}) {
  const stack = $('agent-toast-stack');
  if (!stack) return;
  const variant =
    opts.variant === 'error'
      ? 'error'
      : opts.variant === 'info'
        ? 'info'
        : opts.variant === 'warn'
          ? 'info'
          : 'success';
  const el = document.createElement('div');
  el.className = `agent-toast agent-toast-${variant}`;
  el.setAttribute('role', 'status');
  const titleEl = document.createElement('div');
  titleEl.className = 'agent-toast-title';
  titleEl.textContent = String(title || '叠云 Agent');
  const bodyEl = document.createElement('div');
  bodyEl.className = 'agent-toast-body';
  bodyEl.textContent = String(body || '').slice(0, 240);
  el.appendChild(titleEl);
  if (bodyEl.textContent) el.appendChild(bodyEl);
  if (opts.actionLabel && typeof opts.onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'agent-toast-action';
    btn.textContent = String(opts.actionLabel);
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      try {
        opts.onAction();
      } catch (err) {
        console.warn(err);
      }
      el.classList.remove('show');
      setTimeout(() => el.remove(), 320);
    });
    el.appendChild(btn);
  }
  stack.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  let duration = Number(opts.duration) > 0 ? Number(opts.duration) : 4800;
  if (opts.actionLabel) duration = Math.max(duration, 9000);
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 320);
  }, duration);
}

function toastPreviewText(text, max = 72) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

var SCROLL_CHAT_THROTTLE_MS = 100;
var scrollChatTimer = null;
var scrollChatForcePending = false;