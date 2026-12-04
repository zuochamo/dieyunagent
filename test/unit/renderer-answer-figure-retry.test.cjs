'use strict';
/**
 * 回答区图片的「通道未就绪」重试（`src/renderer/renderer-answer-figures.js`）。
 *
 * 守的两条（都是本轮修好后又被自查打回的真 bug）：
 * 1. 失败时**不许删 `<img>` 节点** —— 删了之后 `fillAnswerFigure` 找不到 img 会直接
 *    `fig.remove()`，重连后的重试永远失败；
 * 2. 通道类失败（`SSH_NOT_CONNECTED` 等）要说「等待远端连接」并排队，等
 *    `gateway:ssh-reconnected` 补读一次 —— 不能永久标成「图片读不出来」。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'src', 'renderer', 'renderer-answer-figures.js');
const IMAGE_ARTIFACT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|heic|tiff?|ico|avif)$/i;
const MEDIA_ARTIFACT_RE = /\.(mp4|m4v|webm|ogv|mov|mkv|mp3|wav|m4a|aac|ogg|oga|opus|flac)$/i;

function fakeEl(tag) {
  const classes = new Set();
  const attrs = {};
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    dataset: {},
    children: [],
    hidden: false,
    src: '',
    textContent: '',
    title: '',
    tabIndex: 0,
    isConnected: true,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c)
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    insertBefore(child) {
      this.children.unshift(child);
      return child;
    },
    setAttribute: (k, v) => {
      attrs[k] = v;
    },
    getAttribute: (k) => (attrs[k] == null ? null : attrs[k]),
    removeAttribute: (k) => {
      delete attrs[k];
    },
    remove: () => {
      el.isConnected = false;
    },
    addEventListener: () => {},
    querySelector(sel) {
      if (sel === '.answer-figure-img') return el.children.find((c) => c.className === 'answer-figure-img') || null;
      if (sel === '.answer-figure-cap') return el.children.find((c) => c.className === 'answer-figure-cap') || null;
      return null;
    }
  };
  return el;
}

/** 一个真实的图片占位：`<span><img class=answer-figure-img><span class=answer-figure-cap>` */
function imageFigure() {
  const fig = fakeEl('span');
  const img = fakeEl('img');
  img.className = 'answer-figure-img';
  const cap = fakeEl('span');
  cap.className = 'answer-figure-cap';
  fig.children.push(img, cap);
  fig.dataset.answerFigureSrc = 'C:\\ws\\shot.png';
  return { fig, img, cap };
}

function loadFigures({ load } = {}) {
  const source = fs.readFileSync(SRC, 'utf8');
  const reconnectHandlers = [];
  const windowStub = {
    diecloud: {
      onGatewaySshReconnected(cb) {
        reconnectHandlers.push(cb);
      }
    }
  };
  const documentStub = {
    createElement: (tag) => fakeEl(tag)
  };
  const factory = new Function(
    'window',
    'document',
    'IMAGE_ARTIFACT_RE',
    'MEDIA_ARTIFACT_RE',
    'isImagePreviewToolCall',
    'toolArtifactPath',
    'loadArtifactImageObjectUrl',
    'isTransientChatImageError',
    'isMissingImageError',
    'nudgeChatFollowSettle',
    'openImageLightbox',
    'openSidePanel',
    'setSidePanelTab',
    'openArtifactTab',
    `${source}
     return { fillAnswerFigure, markAnswerFigureUnreadable, retryPendingAnswerFigureReads };`
  );
  const api = factory(
    windowStub,
    documentStub,
    IMAGE_ARTIFACT_RE,
    MEDIA_ARTIFACT_RE,
    undefined,
    undefined,
    load,
    undefined,
    (err) => String((err && err.code) || '') === 'FILE_NOT_FOUND',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined
  );
  return { api, reconnectHandlers };
}

test('通道未就绪：保留 <img>、说「等待远端连接」、重连后自动补上', async () => {
  let mode = 'fail';
  const { api, reconnectHandlers } = loadFigures({
    load: async () => {
      if (mode === 'fail') {
        const err = new Error('SSH 未连接');
        err.code = 'SSH_NOT_CONNECTED';
        throw err;
      }
      return 'blob:ok';
    }
  });
  const { fig, img, cap } = imageFigure();
  await api.fillAnswerFigure(fig, 'C:\\ws\\shot.png');

  assert.equal(fig.isConnected, true, '占位不许被移除');
  assert.equal(img.children.length, 0 && fig.querySelector('.answer-figure-img'), img, '<img> 必须还在（重试要用同一个节点）');
  assert.equal(img.hidden, true, '失败时图先藏起来');
  assert.match(cap.textContent, /等待远端连接/, '通道类失败不能写成「图片读不出来」');
  assert.equal(reconnectHandlers.length, 1, '应当挂上 SSH 重连回调');

  // 连上了：重连事件触发补读
  mode = 'ok';
  reconnectHandlers[0]();
  await new Promise((r) => setImmediate(r));

  assert.equal(img.src, 'blob:ok');
  assert.equal(img.hidden, false, '补上后要重新可见');
  assert.equal(fig.classList.contains('answer-figure-unreadable'), false, '失败样式要撤掉');
});

test('非通道类失败：说「图片读不出来」且不排队重试', async () => {
  const { api, reconnectHandlers } = loadFigures({
    load: async () => {
      const err = new Error('路径不在白名单内');
      err.code = 'PATH_NOT_ALLOWED';
      throw err;
    }
  });
  const { fig, cap } = imageFigure();
  await api.fillAnswerFigure(fig, 'C:\\ws\\shot.png');
  assert.match(cap.textContent, /图片读不出来/);
  assert.equal(reconnectHandlers.length, 0, '不是通道问题就不该等重连');
});

// 2026-12-02 实测：模型在同一回合里 `rm` 掉自己刚读过的截图，回答下面三个框全写「读不出来」。
// 第三类（`FILE_NOT_FOUND`：Gateway 按 `path-policy.isPathMissingError` 归一）要说清「文件已不在」。
test('文件已不在：说「文件已不在（可能已被清理）」，不排队重试', async () => {
  const { api, reconnectHandlers } = loadFigures({
    load: async () => {
      const err = new Error('No such file or directory');
      err.code = 'FILE_NOT_FOUND';
      throw err;
    }
  });
  const { fig, cap } = imageFigure();
  await api.fillAnswerFigure(fig, 'C:\\ws\\shot.png');
  assert.match(cap.textContent, /文件已不在/, '图真的没了，不能说成「读不出来」');
  assert.doesNotMatch(cap.textContent, /等待远端连接/, '通道是通的，别让人等重连');
  assert.equal(reconnectHandlers.length, 0, '重试没用：源文件已经不在了');
});
