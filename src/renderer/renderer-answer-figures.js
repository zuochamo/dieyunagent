/* global document, window, IMAGE_ARTIFACT_RE, MEDIA_ARTIFACT_RE, openSidePanel, setSidePanelTab, openArtifactTab, openImageLightbox, loadArtifactImageObjectUrl, artifactMediaUrlForCurrentSession, openLocalPathInSystemPlayer, revokeArtifactMediaBlobUrls, isImagePreviewToolCall, toolArtifactPath, nudgeChatFollowSettle */
'use strict';

/**
 * 正式回答里的媒体（截图 / 模型产出的图 / 音频 / 视频）。
 *
 * 两个数据来源、一个渲染体：
 *   1. 模型显式指名：正文里的 `![alt](path)`。`renderer-answer-md.js` 只落一个占位，
 *      本文件的 `bindAnswerMarkdownMedia()` 填内容 —— 与 `bindAnswerMarkdownLinks()` 同构的
 *      第二个 bind pass，不是另一套渲染机制。图片按扩展名走 `<img>`，音视频走 `<video>/<audio>`。
 *   2. 本轮工具产出：trace 里「这个文件确实被产出 / 展示过」的结构信号，正文下方给一条缩略条。
 *      信号见 `traceToolMediaPaths()`（`tool.imagePaths` / 截图工具的 args.filePath /
 *      以 base64 读图）。
 *
 * 为什么两条都要：只做 1 时 computer、browser_screenshot 的图不会出现在正文里（模型也不会替它
 * 写 `![]()`，它只收到「截图已进入视觉通道」）；只做 2 时模型主动点名的图（host_exec 生成的
 * chart.png）会漏。两者共用同一个占位渲染体、同一套「怎么拿到内容」，差异只有「显示哪几张」。
 *
 * 图片与音视频拿内容的方式**不同**（这是关键差别）：
 *   - 图片：读盘 → base64 → blob URL（≤3MB，一次读完最省事）；
 *   - 音视频：不读盘，给一个可 seek 的 `dieyun-media://` URL（见 src/main/media-protocol.js），
 *     字节由 Main 按 Range 分块现取 —— 视频动辄几十上百 MB，读进 JS 既炸内存也不能拖进度。
 *
 * 明确不做：思考区（纯文本通道）、http(s) 外链、data: / file: 内联；渲染进程也不复查路径白名单
 * —— 读盘仍由 Gateway（fs / artifact 的读权限与白名单）负责，读不到就撤掉，不留空框。
 */

/** 一条回答下最多显示几个媒体（其余提示去产物面板看）；数字只在这里改 */
const ANSWER_FIGURE_MAX = 3;
/** 收集时先截断，避免超长 trace 里反复去重 */
const ANSWER_FIGURE_SCAN_MAX = 24;
/** 一次交付最多固定几张（与 Main 侧 `attachment-store.js` 的 PIN_MAX_FILES 同量级） */
const ANSWER_FIGURE_PIN_MAX = 8;
/** 正文里的媒体引用：`![alt](src)` / `![alt](src "title")` */
const ANSWER_MD_MEDIA_RE = /!\[([^\]]*)\]\(\s*([^)\s]+)(\s+"[^"]*")?\s*\)/g;
/** 带协议前缀的引用一律不渲染：外链（http/https）、内联（data:）、本地直读（file:）、协议相对（//） */
const ANSWER_FIGURE_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
/** Windows 盘符（`C:\` / `C:/`）不是协议，先认它，否则会被当成 `c:` scheme */
const ANSWER_FIGURE_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
/**
 * 本机命名空间前缀（`local:C:\...`，语义见 `src/gateway/host-local.js`）。
 *
 * **它不是协议**，是「这个路径指跑叠云这台机器」的机器标记：SSH 会话里模型读本机图片
 * 一定会带它（否则路径会被当成远端）。当成 scheme 拒掉，SSH 会话里「回答里的本机截图」
 * 就永远渲染不出来 —— 而本地会话永远见不到这个前缀，所以只有 SSH 会话会「图没了」。
 */
const ANSWER_FIGURE_LOCAL_PREFIX_RE = /^local:/i;

function stripAnswerLocalPrefix(filePath) {
  return String(filePath || '').trim().replace(ANSWER_FIGURE_LOCAL_PREFIX_RE, '');
}

function answerImageExtOk(filePath) {
  if (typeof IMAGE_ARTIFACT_RE === 'undefined' || !IMAGE_ARTIFACT_RE) return false;
  return IMAGE_ARTIFACT_RE.test(String(filePath || ''));
}

/** 'video' | 'audio' | ''（扩展名判定与 Main 侧 media-protocol.js 同一份知识） */
function answerMediaKind(filePath) {
  if (typeof MEDIA_ARTIFACT_RE === 'undefined' || !MEDIA_ARTIFACT_RE) return '';
  const p = String(filePath || '').toLowerCase();
  if (!MEDIA_ARTIFACT_RE.test(p)) return '';
  return /\.(mp4|m4v|webm|ogv|mov|mkv)$/.test(p) ? 'video' : 'audio';
}

/** 图片或音视频都算「能渲染的媒体」 */
function answerFigureExtOk(filePath) {
  return answerImageExtOk(filePath) || !!answerMediaKind(filePath);
}

/** 这个引用能不能就地在回答里渲染（只判形状，不判可读性 —— 可读性归 Gateway） */
function isRenderableAnswerMediaPath(src) {
  const p = String(src || '').trim();
  if (!p) return false;
  // `local:` 是机器标记不是协议：判 scheme 前先剥掉，扩展名仍按原串判
  const shape = stripAnswerLocalPrefix(p);
  if (!shape) return false;
  if (!ANSWER_FIGURE_DRIVE_RE.test(shape) && ANSWER_FIGURE_SCHEME_RE.test(shape)) return false;
  return answerFigureExtOk(p);
}

function answerFigureName(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) || norm : norm;
}

/**
 * 正文 Markdown 图片的占位 HTML。
 *
 * 用 `<span>` 而不是 `<figure>`：图片可能落在段落里（`<p>` 内嵌 `<figure>` 是非法嵌套，
 * 浏览器会把段落拆开、留下空段）。样式全部走 `.answer-figure` 类。
 *
 * `alt` / `src` 由 `renderAnswerInline()` 传入，**已经过 escapeHtml**（引号已转义），
 * 这里直接落进属性即可；不可渲染时返回空串，调用方回退成原始字面文本（与旧行为一致）。
 *
 * @param {string} alt 已转义
 * @param {string} src 已转义
 */
function answerFigurePlaceholderHtml(alt, src) {
  if (!isRenderableAnswerMediaPath(src)) return '';
  const caption = String(alt || '').trim();
  const mediaKind = answerMediaKind(src);
  if (mediaKind) {
    // 音视频：不读字节，只记路径 + 类型，由 bind pass 挂上 `dieyun-media://` 源
    return (
      '<span class="answer-figure answer-figure-media" data-answer-figure-src="' +
      src +
      '" data-answer-media-kind="' +
      mediaKind +
      '">' +
      (caption ? '<span class="answer-figure-cap">' + caption + '</span>' : '') +
      '</span>'
    );
  }
  return (
    '<span class="answer-figure msg-md-figure" data-answer-figure-src="' +
    src +
    '">' +
    '<img class="answer-figure-img" alt="' +
    caption +
    '" decoding="async">' +
    (caption ? '<span class="answer-figure-cap">' + caption + '</span>' : '') +
    '</span>'
  );
}

/** 次要动作：跳到产物面板看这个文件本身（全屏图之外的入口，保留但不占主手势） */
function openAnswerFigureInArtifactTab(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return;
  if (typeof openSidePanel === 'function') openSidePanel({ tab: 'files' });
  if (typeof setSidePanelTab === 'function') setSidePanelTab('files');
  if (typeof openArtifactTab === 'function') openArtifactTab(p);
}

/**
 * 点图 = 全屏查看。复用 `renderer-attachments.js` 里的通用图片灯箱（composer 附件预览同一个），
 * 不另造第二个大图查看器。
 *
 * 优先用这张图**已经读好的** blob URL —— 不重复读盘、不额外占内存、关掉也不用回收。
 * 只有占位还没填（图还没读到）时才现读一次，并在灯箱关闭时释放那个临时 URL。
 */
function openAnswerFigureViewer(filePath, fig) {
  const p = String(filePath || '').trim();
  if (!p || typeof openImageLightbox !== 'function') return;
  const name = answerFigureName(p);
  const img =
    fig && typeof fig.querySelector === 'function' ? fig.querySelector('.answer-figure-img') : null;
  const ready = (img && img.getAttribute('src')) || '';
  const opts = {
    name,
    actionLabel: '在产物面板打开',
    onAction: () => openAnswerFigureInArtifactTab(p)
  };
  if (ready) {
    openImageLightbox(ready, name, opts);
    return;
  }
  if (typeof loadArtifactImageObjectUrl !== 'function') return;
  if (fig && fig.dataset.answerFigureViewerPending === '1') return;
  if (fig) fig.dataset.answerFigureViewerPending = '1';
  void (async () => {
    let url = null;
    try {
      url = await loadArtifactImageObjectUrl(p);
    } catch {
      url = null;
    }
    if (fig) delete fig.dataset.answerFigureViewerPending;
    if (!url) return;
    openImageLightbox(url, name, {
      ...opts,
      onClose: () => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* ignore */
        }
      }
    });
  })();
}

/** 媒体播不了时的兜底：优先系统播放器（桥在 renderer-artifacts.js），没有桥就退回产物面板 */
function openMediaInSystemPlayer(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return;
  if (typeof openLocalPathInSystemPlayer === 'function' && openLocalPathInSystemPlayer(p)) return;
  openAnswerFigureInArtifactTab(p);
}

function replaceAnswerMediaWithFallback(fig, filePath) {
  if (!fig) return;
  fig.classList.add('answer-media-failed');
  const dead = fig.querySelector('.answer-media-el');
  if (dead) dead.remove();
  if (fig.querySelector('.answer-media-fallback')) return;
  const box = document.createElement('span');
  box.className = 'answer-media-fallback';
  const label = document.createElement('span');
  label.className = 'answer-media-fallback-text';
  label.textContent = '应用内播不了这个文件';
  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'answer-media-fallback-btn';
  openBtn.textContent = '用系统播放器打开';
  openBtn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    openMediaInSystemPlayer(filePath);
  });
  box.append(label, openBtn);
  fig.appendChild(box);
}

/** 音视频：挂一个可 seek 的 `dieyun-media://` 源（不读字节，见 src/main/media-protocol.js） */
function fillAnswerMedia(fig, filePath, kind) {
  if (!fig) return;
  if (typeof artifactMediaUrlForCurrentSession !== 'function') {
    replaceAnswerMediaWithFallback(fig, filePath);
    return;
  }
  const el = document.createElement(kind === 'video' ? 'video' : 'audio');
  el.className = 'answer-media-el';
  el.controls = true;
  el.preload = 'metadata';
  if (kind === 'video') el.playsInline = true;
  el.src = artifactMediaUrlForCurrentSession(filePath);
  el.addEventListener('error', () => replaceAnswerMediaWithFallback(fig, filePath));
  const cap = fig.querySelector('.answer-figure-cap');
  if (cap) fig.insertBefore(el, cap);
  else fig.appendChild(el);
}

function createAnswerFigure(filePath) {
  const fig = document.createElement('span');
  fig.className = 'answer-figure';
  fig.dataset.answerFigureSrc = String(filePath || '');
  const mediaKind = answerMediaKind(filePath);
  if (mediaKind) {
    fig.classList.add('answer-figure-media');
    fig.dataset.answerMediaKind = mediaKind;
  } else {
    const img = document.createElement('img');
    img.className = 'answer-figure-img';
    img.alt = answerFigureName(filePath);
    img.decoding = 'async';
    fig.appendChild(img);
  }
  const cap = document.createElement('span');
  cap.className = 'answer-figure-cap';
  cap.textContent = answerFigureName(filePath);
  fig.appendChild(cap);
  return fig;
}

/**
 * 读盘时机：进入视口再读（**懒加载**是这个功能的必要部分，不是优化）。
 *
 * 为什么必须有：computer 任务一轮能截几十张，历史会话一次渲染会把每条回答的图都读一遍；
 * 没有相交观察就是「打开老会话 = N 次 3MB 的 RPC 读盘」。环境不支持时退回立即读。
 */
const answerFigureObserver =
  typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            answerFigureObserver.unobserve(entry.target);
            void fillAnswerFigure(entry.target, entry.target.dataset.answerFigureSrc);
          }
        },
        { rootMargin: '240px' }
      )
    : null;

function queueAnswerFigureFill(fig, filePath) {
  if (!fig) return;
  if (filePath) fig.dataset.answerFigureSrc = String(filePath);
  const p = String(fig.dataset.answerFigureSrc || '').trim();
  if (!p) {
    fig.remove();
    return;
  }
  if (!answerFigureObserver) {
    void fillAnswerFigure(fig, p);
    return;
  }
  answerFigureObserver.observe(fig);
}

/**
 * 「通道还没就绪」的失败：远端没连上 / 会话作用域解不出来 / Gateway 还没起。
 *
 * 判据不在这里另写一份：历史附件读图早就有同一套（`renderer-chat-bubbles.js`
 * `isTransientChatImageError` + `CHAT_IMAGE_TRANSIENT_CODES`），渲染层同处一个全局作用域，
 * 直接复用；拿不到那份实现时才退回同义的三个码。
 */
function isTransientAnswerFigureError(err) {
  if (typeof isTransientChatImageError === 'function') return isTransientChatImageError(err);
  const code = err && err.code ? String(err.code) : '';
  return code === 'SSH_NOT_CONNECTED' || code === 'REMOTE_TARGET_UNRESOLVED' || code === 'GATEWAY_UNAVAILABLE';
}

/**
 * 「这条路径确实不存在」的失败（被清理 / 移动 / 引用过期）。
 *
 * 第三类，与「通道没就绪」和「就是读不了」都不同：图真的没了，重试也没用，
 * 但说成「读不出来」会让人以为是软件坏了。判据同样不在这里另写：
 * Gateway 的 `fs.read_file` 已按 `path-policy.isPathMissingError` 归一成 `FILE_NOT_FOUND`
 * （见 `renderer-chat-bubbles.js#isMissingImageError`）。
 */
function isMissingAnswerFigureError(err) {
  return typeof isMissingImageError === 'function' ? isMissingImageError(err) : false;
}

/** 等通道就绪的回填：fig → 路径。与附件读图同一个事实源（`gateway:ssh-reconnected`）。 */
const pendingAnswerFigureReads = new Map();
let answerFigureRetryWired = false;

function retryPendingAnswerFigureReads() {
  const items = [...pendingAnswerFigureReads.entries()];
  pendingAnswerFigureReads.clear();
  for (const [fig, p] of items) {
    if (!fig || !fig.isConnected) continue;
    // 这一次没落地，把「已填过」的闸门放开，否则重试会被 fillAnswerFigure 的首行直接跳过
    delete fig.dataset.answerFigureFilled;
    void fillAnswerFigure(fig, p);
  }
}

function wireAnswerFigureRetry() {
  if (answerFigureRetryWired) return;
  const api = typeof window !== 'undefined' ? window.diecloud : null;
  if (!api || typeof api.onGatewaySshReconnected !== 'function') return;
  answerFigureRetryWired = true;
  api.onGatewaySshReconnected(() => retryPendingAnswerFigureReads());
}

function queueAnswerFigureRetry(fig, filePath) {
  if (!fig) return;
  // 先剪掉已经离场的节点：翻过的会话不该一直挂在表上
  for (const node of pendingAnswerFigureReads.keys()) {
    if (!node.isConnected) pendingAnswerFigureReads.delete(node);
  }
  pendingAnswerFigureReads.set(fig, String(filePath || ''));
  wireAnswerFigureRetry();
}

/**
 * 读不出来时**留下证据**，不静默消失。
 *
 * 旧行为是 `fig.remove()`：SSH 会话里图读不到（远端没连上 / 路径不在允许根 / 宿主副本
 * 路径被拼错）时，界面只剩「模型写了一句『截图如下』然后什么都没有」—— 用户与排查者
 * 都无法区分「没有图」和「有图但读不出来」（2026-12-01 同事报障就是这样卡住的）。
 * 与历史附件读图失败（`renderer-chat-bubbles.js#hydrateChatImageAttachment`）同一口径：
 * 界面上给一句人话，控制台给路径与错误码。
 *
 * 通道类失败（SSH 还没连上）说「等待远端连接」并排队等重连事件，不说成「读不出来」——
 * 那不是「这张图没了」。
 *
 * 第三种是「文件确实已经不在了」（`FILE_NOT_FOUND`）：这一轮读过的截图被后面的命令删掉、
 * 产物被工作区清理，引用就悬空了。它不是软件坏了，也不是通道问题，所以单独一句话。
 */
function markAnswerFigureUnreadable(fig, filePath, err) {
  if (!fig) return;
  const transient = !!(err && isTransientAnswerFigureError(err));
  const missing = !!(err && !transient && isMissingAnswerFigureError(err));
  // 只**藏起来**、不删节点：通道恢复后要拿同一个 `<img>` 再填一次
  // （删掉的话 `fillAnswerFigure` 找不到 img 会直接 `fig.remove()`，重试永远失败）
  const img = fig.querySelector('.answer-figure-img');
  if (img) {
    img.hidden = true;
    img.removeAttribute('src');
  }
  fig.classList.remove('is-clickable');
  fig.removeAttribute('role');
  fig.removeAttribute('tabindex');
  fig.removeAttribute('title');
  fig.classList.add('answer-figure-unreadable');
  let cap = fig.querySelector('.answer-figure-cap');
  if (!cap) {
    cap = document.createElement('span');
    cap.className = 'answer-figure-cap';
    fig.appendChild(cap);
  }
  const name = answerFigureName(filePath);
  // 「读失败」与「读到了但不内联（超上限）」要分开说：前者是通道问题，后者是这张图太大
  const why = transient
    ? '等待远端连接，连上后自动显示'
    : missing
      ? '文件已不在（可能已被清理）'
      : err
        ? '图片读不出来'
        : '图片未显示';
  cap.textContent = name ? `${name} · ${why}` : why;
  if (err && !transient) {
    console.warn('[answer-figure] 图片读取失败', {
      code: err.code || '',
      message: String(err.message || err),
      path: String(filePath || '')
    });
  }
}

/**
 * 按类型填内容：音视频挂 URL，图片读盘转 blob。
 *
 * 读不到 / 超过内联上限 / 容器已销毁 → 图片占位保留成一句「读不出来」（见
 * `markAnswerFigureUnreadable`），音视频走「用系统播放器打开」降级。
 * 图片的释放约定：blob URL 写进 `data-artifact-blob-url`，由 `revokeArtifactMediaBlobUrls(container)` 统一回收。
 */
async function fillAnswerFigure(fig, filePath) {
  if (!fig || fig.dataset.answerFigureFilled === '1') return;
  fig.dataset.answerFigureFilled = '1';
  const p = String(filePath || '').trim();
  const mediaKind = String(fig.dataset.answerMediaKind || '') || answerMediaKind(p);
  if (mediaKind) {
    if (!fig.isConnected) {
      fig.remove();
      return;
    }
    fillAnswerMedia(fig, p, mediaKind);
    return;
  }
  let url = null;
  let failure = null;
  try {
    url =
      typeof loadArtifactImageObjectUrl === 'function'
        ? await loadArtifactImageObjectUrl(p)
        : null;
  } catch (err) {
    failure = err;
    url = null;
  }
  const img = fig.querySelector('.answer-figure-img');
  if (!url || !img || !fig.isConnected) {
    if (url) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }
    // 已经离场的节点没有「留下来」这一说；不是图片占位也不是我们的活
    if (!img || !fig.isConnected) {
      fig.remove();
      return;
    }
    markAnswerFigureUnreadable(fig, p, failure);
    // 通道还没就绪：等 `gateway:ssh-reconnected` 再读一次（不说成「这张图没了」）
    if (failure && isTransientAnswerFigureError(failure)) queueAnswerFigureRetry(fig, p);
    return;
  }
  // 读成功了就把排队项撤掉（可能是重连后补上的那一次），并把占位恢复成可点的大图
  pendingAnswerFigureReads.delete(fig);
  fig.classList.remove('answer-figure-unreadable');
  fig.dataset.artifactBlobUrl = url;
  fig.classList.add('is-clickable');
  fig.title = '点击放大查看';
  fig.setAttribute('role', 'button');
  fig.tabIndex = 0;
  img.hidden = false;
  img.src = url;
  img.addEventListener('load', () => {
    // 图是异步长高的：落位后补一次跟底（与 mermaid 同一收尾口径）
    if (typeof nudgeChatFollowSettle === 'function') nudgeChatFollowSettle();
  });
  const open = (ev) => {
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    openAnswerFigureViewer(p, fig);
  };
  fig.addEventListener('click', open);
  fig.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') open(ev);
  });
}

/** 正文媒体占位 → 填内容（新 bind pass；与链接绑定同样只绑一次） */
function bindAnswerMarkdownMedia(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  root.querySelectorAll('.answer-figure[data-answer-figure-src]').forEach((fig) => {
    if (fig.dataset.answerFigureBound === '1') return;
    fig.dataset.answerFigureBound = '1';
    queueAnswerFigureFill(fig, fig.dataset.answerFigureSrc);
  });
}

/**
 * 一条工具记录在界面上能渲染的媒体路径（**唯一判定**）。
 *
 * 四个来源，按「越结构化越优先」：
 *   - `tool.imagePaths`：Main 侧产图关卡写入的凭证（computer / MCP / 无落盘路径的
 *     browser_screenshot / 以 base64 读图）。**这是 trace 里唯一能真正活到渲染层的那一份**：
 *     `live-loop-trace` 的 CARD_TOOL_KEYS 与 `trace-display` 的 TOOL_DROP_FIELDS 都会丢掉
 *     `tool.result`，所以凭证必须由 Main 提到工具行上（`liftToolImagePaths` 同一契约）。
 *     2026-12-01 前这里读的是 `tool.result.imagePaths` —— 那个键在渲染层恒为 undefined，
 *     于是 computer / browser_observe / MCP 的截图一条都渲染不出来（SSH 会话最明显：
 *     那边的交付物就是截图）。
 *   - `tool.result.imagePaths`：实时 trace（未经 CARD_TOOL_KEYS / TOOL_DROP_FIELDS 整形）里的同一份凭证。
 *   - `tool.result.path` / `savePath`：browser_screenshot 自己的落盘参数（只活在实时 trace）；
 *   - `tool.toolArgs.filePath`：截图工具自己指定的存盘位置。这一条是历史 replay 的唯一来源
 *     （args 会随 trace 持久化），所以不能只认结果；
 *   - `isImagePreviewToolCall()`：模型用 `fs_read_file` + `encoding=base64` 把图「给用户看过」，
 *     是既有判定（产物区同一来源），只看 args，历史 replay 也能重建。
 *
 * 失败 / 进行中的调用一律不算（与产物区同一口径）。返回值不区分图片/音视频 —— 扩展名决定怎么渲染。
 */
const ANSWER_FIGURE_FILE_ARG_TOOLS = ['browser_screenshot', 'browser_observe'];

function traceToolMediaPaths(tool) {
  if (!tool || tool.failed || tool.pending) return [];
  const out = [];
  const push = (p) => {
    const v = String(p || '').trim();
    if (!v || !answerFigureExtOk(v)) return;
    if (out.indexOf(v) < 0) out.push(v);
  };
  if (Array.isArray(tool.imagePaths)) for (const p of tool.imagePaths) push(p);
  const result = tool.result && typeof tool.result === 'object' ? tool.result : null;
  if (result) {
    if (Array.isArray(result.imagePaths)) for (const p of result.imagePaths) push(p);
    push(result.path);
    push(result.savePath);
  }
  const args = tool.toolArgs && typeof tool.toolArgs === 'object' ? tool.toolArgs : null;
  if (args && ANSWER_FIGURE_FILE_ARG_TOOLS.indexOf(String(tool.name || '').toLowerCase()) >= 0) {
    push(args.filePath);
  }
  if (!out.length && args && typeof isImagePreviewToolCall === 'function' && isImagePreviewToolCall(tool)) {
    if (typeof toolArtifactPath === 'function') push(toolArtifactPath(tool));
  }
  return out;
}

/**
 * 本轮要显示的媒体：按 trace 顺序去重，只留最后 ANSWER_FIGURE_MAX 个（最后一个是当前画面）。
 * @returns {{ paths: string[], hidden: number }}
 */
function answerMediaPathsForTrace(trace) {
  const all = [];
  const seen = new Set();
  for (const entry of Array.isArray(trace) ? trace : []) {
    for (const tool of entry && entry.tools ? entry.tools : []) {
      for (const p of traceToolMediaPaths(tool)) {
        const key = String(p).replace(/\\/g, '/').toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        all.push(p);
        if (all.length >= ANSWER_FIGURE_SCAN_MAX) break;
      }
      if (all.length >= ANSWER_FIGURE_SCAN_MAX) break;
    }
    if (all.length >= ANSWER_FIGURE_SCAN_MAX) break;
  }
  const hidden = Math.max(0, all.length - ANSWER_FIGURE_MAX);
  return { paths: all.slice(-ANSWER_FIGURE_MAX), hidden };
}

/**
 * 回答正文下方挂「本轮媒体」（图片 / 音频 / 视频）。只认 trace 的结构信号，不解析任何文案。
 *
 * 幂等：同一组重入直接返回（容器带着签名）；正文重绘前调用方先
 * `revokeAnswerFigureBlobs(host)`，blob 不会因为反复重绘而泄漏。
 */
function attachAnswerFigures(host, trace) {
  if (!host) return;
  const { paths, hidden } = answerMediaPathsForTrace(trace);
  const existing = host.querySelector(':scope > .msg-answer-figures');
  if (!paths.length) {
    if (existing) {
      revokeAnswerFigureBlobs(existing);
      existing.remove();
    }
    return;
  }
  const sig = paths.join('|') + '#' + hidden;
  if (existing && existing.dataset.figuresSig === sig) return;
  if (existing) {
    revokeAnswerFigureBlobs(existing);
    existing.remove();
  }
  const wrap = document.createElement('div');
  wrap.className = 'msg-answer-figures';
  wrap.dataset.figuresSig = sig;
  for (const p of paths) {
    const fig = createAnswerFigure(p);
    wrap.appendChild(fig);
    queueAnswerFigureFill(fig, p);
  }
  if (hidden > 0) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'msg-answer-figures-more';
    more.textContent = '还有 ' + hidden + ' 个，去产物面板看';
    more.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (typeof openSidePanel === 'function') openSidePanel({ tab: 'files' });
      if (typeof setSidePanelTab === 'function') setSidePanelTab('files');
    });
    wrap.appendChild(more);
  }
  host.appendChild(wrap);
}

/**
 * 本轮要**交付**的媒体路径（唯一收集口）：本轮媒体条那份结构信号 + 正文 `![]()` 引用。
 *
 * 为什么要收集而不是等渲染时再找：渲染是**按路径回读**的，模型在交付前把临时目录清掉
 * （2026-12-05：`rm -rf .dieyun/tmp` 之后才写回答），历史里就只剩「文件已不在」。
 * 所以收尾时先按这份清单把字节搬进附件库（恒定允许根，见 `attachment-store.js`），
 * 再把引用改写成正式副本 —— 搬不动的（文件已经没了）保持原样，界面照旧如实说「文件已不在」。
 *
 * `local:` 前缀的引用不在收集范围内：它指**用户这台机器**上的文件，而附件库落在会话
 * 所在那台机器上，跨机器搬字节属于另一件事（不在这里悄悄做）。
 */
function collectDeliverableMediaPaths(trace, content) {
  const out = [];
  const seen = new Set();
  const push = (p) => {
    const v = String(p || '').trim();
    if (!v || out.length >= ANSWER_FIGURE_PIN_MAX) return;
    if (ANSWER_FIGURE_LOCAL_PREFIX_RE.test(v)) return;
    if (!isRenderableAnswerMediaPath(v)) return;
    const key = v.replace(/\\/g, '/');
    if (seen.has(key)) return;
    seen.add(key);
    out.push(v);
  };
  const shown = answerMediaPathsForTrace(trace);
  for (const p of shown.paths) push(p);
  const text = String(content || '');
  ANSWER_MD_MEDIA_RE.lastIndex = 0;
  let m;
  while ((m = ANSWER_MD_MEDIA_RE.exec(text))) push(m[2]);
  return out.slice(0, ANSWER_FIGURE_PIN_MAX);
}

/**
 * 把交付引用改写成附件库里的正式副本（纯函数）。
 *
 * - trace：只写工具行的 `imagePaths` —— `traceToolMediaPaths()` 优先读它，它又随 trace 落库
 *   （`live-loop-trace` 的 CARD_TOOL_KEYS / `trace-display` 的 TOOL_DROP_FIELDS 都保留它），
 *   于是历史 replay 也拿到正式副本；模型自己的 `toolArgs` 一个字都不动。
 * - 正文：`![alt](旧路径)` → `![alt](正式副本)`，只换路径，alt / title 原样。
 *
 * @param {{ trace?: object[], content?: string }} artifacts
 * @param {Record<string, string>} map 原路径 → 附件库副本
 */
function rewriteDeliverableMediaPaths(artifacts, map) {
  const a = artifacts && typeof artifacts === 'object' ? artifacts : {};
  const table = map && typeof map === 'object' ? map : {};
  const pinnedOf = (p) => {
    const v = String(p || '').trim();
    // 只认完全相同的写法：拼不上的（斜杠方向不同 / 相对路径）宁可别动，也别换成错的文件
    return v && table[v] ? String(table[v]) : '';
  };
  const trace = Array.isArray(a.trace) ? a.trace : [];
  for (const entry of trace) {
    const tools = entry && Array.isArray(entry.tools) ? entry.tools : [];
    for (const tool of tools) {
      if (!tool || typeof tool !== 'object') continue;
      const dests = [];
      for (const p of traceToolMediaPaths(tool)) {
        const dest = pinnedOf(p);
        if (dest && dests.indexOf(dest) < 0) dests.push(dest);
      }
      if (dests.length) tool.imagePaths = dests;
    }
  }
  const content = String(a.content || '').replace(ANSWER_MD_MEDIA_RE, (whole, alt, src, title) => {
    const dest = pinnedOf(src);
    return dest ? `![${alt}](${dest}${title || ''})` : whole;
  });
  return { trace, content, map: table };
}

/**
 * 收尾时调一次：把本轮交付媒体固定到附件库，并就地给出改写后的 trace / 正文。
 *
 * 失败一律**保持原样**（IPC 不通、会话作用域解不出来、文件已经被删）：固定是「更耐久」的
 * 增益，不是交付的前提 —— 所以这里不抛、不回滚、不提示用户。
 *
 * @param {{ trace?: object[], content?: string, sessionId?: string }} artifacts
 */
async function pinDeliverableMediaInAnswer(artifacts) {
  const a = artifacts && typeof artifacts === 'object' ? artifacts : {};
  const unchanged = { trace: a.trace, content: a.content, map: {} };
  const paths = collectDeliverableMediaPaths(a.trace, a.content);
  if (!paths.length) return unchanged;
  const api = typeof window !== 'undefined' ? window.diecloud : null;
  if (!api || typeof api.pinDeliverableMedia !== 'function') return unchanged;
  let res = null;
  try {
    res = await api.pinDeliverableMedia(paths, { sessionId: a.sessionId });
  } catch {
    res = null;
  }
  const map = res && res.map && typeof res.map === 'object' ? res.map : {};
  if (!Object.keys(map).length) return unchanged;
  return rewriteDeliverableMediaPaths({ trace: a.trace, content: a.content }, map);
}

/** 回收某容器下所有回答媒体 blob（正文重绘 / 清空聊天区时必须调） */
function revokeAnswerFigureBlobs(container) {
  if (!container) return;
  if (answerFigureObserver) {
    container.querySelectorAll('.answer-figure[data-answer-figure-src]').forEach((fig) => {
      answerFigureObserver.unobserve(fig);
    });
  }
  // 音视频还在播就先停：容器被换掉后元素不会自己收尾（没有 blob 要回收，只有声音要停）
  container.querySelectorAll('audio, video').forEach((el) => {
    try {
      el.pause();
    } catch {
      /* ignore */
    }
  });
  if (typeof revokeArtifactMediaBlobUrls === 'function') {
    revokeArtifactMediaBlobUrls(container);
    return;
  }
  container.querySelectorAll('[data-artifact-blob-url]').forEach((el) => {
    const url = el.dataset && el.dataset.artifactBlobUrl;
    if (!url) return;
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
    delete el.dataset.artifactBlobUrl;
  });
}

window.isRenderableAnswerMediaPath = isRenderableAnswerMediaPath;
window.answerFigurePlaceholderHtml = answerFigurePlaceholderHtml;
window.bindAnswerMarkdownMedia = bindAnswerMarkdownMedia;
window.traceToolMediaPaths = traceToolMediaPaths;
window.answerMediaPathsForTrace = answerMediaPathsForTrace;
window.attachAnswerFigures = attachAnswerFigures;
window.revokeAnswerFigureBlobs = revokeAnswerFigureBlobs;
window.openMediaInSystemPlayer = openMediaInSystemPlayer;
window.collectDeliverableMediaPaths = collectDeliverableMediaPaths;
window.rewriteDeliverableMediaPaths = rewriteDeliverableMediaPaths;
window.pinDeliverableMediaInAnswer = pinDeliverableMediaInAnswer;
