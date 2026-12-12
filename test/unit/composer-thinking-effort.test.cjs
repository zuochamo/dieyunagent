'use strict';

/**
 * 输入区「思考档位」控件的接线：**只有声明了支持思考档位的模型才显示**，
 * 文案固定英文，选择按会话存、换模型不丢。
 *
 * 三条容易坏的约定钉在这里：
 *   1. 未检测 / 声明不支持的模型 → 控件不显示、也不下发参数（免得上游 400）；
 *   2. 保存时只写了一半的 pick → 用户选的档位在换模型时静默变回默认；
 *   3. 文案不跟界面语言走（用户明确要求：这里永远英文）。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const thinking = require(path.join(ROOT, 'src', 'agent', 'thinking-effort.js'));

const SETTINGS = {
  customModels: [{ id: 'c1', name: 'custom-thinker', kind: 'text' }],
  modelSuppliers: [
    {
      id: 's1',
      name: 'S',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'k',
      enabledModels: { m1: true, m2: true, m3: true },
      thinkingSupportByModel: { m1: 'supported', m2: 'unsupported' }
    },
    // 同名模型在另一个供应商里声明相反：控件必须跟着**选中的那条路由**走
    {
      id: 's2',
      name: 'S2',
      baseUrl: 'http://127.0.0.1:2/v1',
      apiKey: 'k2',
      enabledModels: { m1: true },
      thinkingSupportByModel: { m1: 'unsupported' }
    }
  ]
};

const SUPPORTED_ROUTE = 'builtin:s1:m1';
const UNSUPPORTED_ROUTE = 'builtin:s1:m2';
const UNKNOWN_ROUTE = 'builtin:s1:m3';
const SAME_NAME_OTHER_SUPPLIER = 'builtin:s2:m1';

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    hidden: false,
    disabled: false,
    title: '',
    textContent: '',
    className: '',
    dataset: {},
    children: [],
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {},
    getAttribute() {
      return null;
    },
    addEventListener() {},
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    contains() {
      return false;
    },
    style: {}
  };
  // 真 DOM 里 `innerHTML = ''` 会清空子节点，渲染函数就是靠这个重置菜单的
  let html = '';
  Object.defineProperty(el, 'innerHTML', {
    get() {
      return html;
    },
    set(value) {
      html = String(value);
      if (!html) el.children.length = 0;
    }
  });
  return el;
}

/** 把渲染层脚本装进沙箱（无 module.exports 的脚本，同 test/unit 里既有的做法）。 */
function loadComposer() {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'renderer-composer.js'), 'utf8');
  const els = new Map();
  for (const id of [
    'composer-think-wrap',
    'composer-think-trigger',
    'composer-think-trigger-label',
    'composer-think-menu',
    'composer-model-wrap',
    'composer-model-trigger',
    'composer-model-trigger-label',
    'composer-model-menu',
    'composer-model-auto-toggle'
  ]) {
    els.set(id, makeEl('div'));
  }
  const storage = new Map();
  const doc = {
    addEventListener() {},
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => els.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    body: { appendChild() {}, classList: { add() {}, remove() {}, toggle() {} } }
  };
  const win = {
    ThinkingEffort: thinking,
    diecloud: {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    dispatchEvent() {},
    addEventListener() {}
  };
  const factory = new Function(
    'window',
    'document',
    '$',
    'settings',
    'currentSessionId',
    'escapeHtml',
    `${source}
     return {
       composerModelState,
       normalizeComposerModelPick,
       saveComposerModelPick,
       updateComposerThinkingTriggerLabel,
       renderComposerThinkingMenu,
       resolveComposerThinkingEffortForSend
     };`
  );
  const api = factory(
    win,
    doc,
    (id) => els.get(id) || null,
    JSON.parse(JSON.stringify(SETTINGS)),
    '',
    (text) => String(text == null ? '' : text)
  );
  return { api, els, storage };
}

/** 选中某个模型（非 Auto），并刷新控件。 */
function pickRoute(api, route) {
  api.saveComposerModelPick({ autoMode: false, selection: route }, 'sid');
  api.updateComposerThinkingTriggerLabel();
  api.renderComposerThinkingMenu();
}

test('声明「支持」的模型：控件显示、5 档、文案固定英文小写', () => {
  const { api, els } = loadComposer();
  pickRoute(api, SUPPORTED_ROUTE);

  assert.equal(els.get('composer-think-wrap').hidden, false, '支持思考档位时必须显示控件');
  assert.equal(els.get('composer-think-trigger-label').textContent, 'default');

  const menu = els.get('composer-think-menu');
  assert.equal(menu.children.length, thinking.THINKING_LEVELS.length);
  assert.deepEqual(
    menu.children.map((btn) => btn.dataset.level),
    thinking.THINKING_LEVEL_IDS
  );
  // 菜单项只有档位名（用户定的口径：不带「Thinking ·」前缀，也不带上行拼写），首字母全小写
  assert.deepEqual(
    menu.children.map((btn) => btn.textContent),
    ['default', 'off', 'low', 'medium', 'high']
  );
  for (const item of menu.children) {
    assert.equal(/[\u4e00-\u9fff]/.test(item.textContent), false, `不该出现中文：${item.textContent}`);
  }
});

test('声明「不支持」或未检测的模型：控件不显示', () => {
  for (const route of [UNSUPPORTED_ROUTE, UNKNOWN_ROUTE, SAME_NAME_OTHER_SUPPLIER]) {
    const { api, els } = loadComposer();
    pickRoute(api, route);
    assert.equal(els.get('composer-think-wrap').hidden, true, `${route} 不该显示思考档位控件`);
  }
});

test('Auto 模式：不知道这一轮会用哪个模型，同样不显示', () => {
  const { api, els } = loadComposer();
  api.saveComposerModelPick({ autoMode: true, selection: 'auto' }, 'sid');
  api.updateComposerThinkingTriggerLabel();
  assert.equal(els.get('composer-think-wrap').hidden, true);
});

test('档位按会话保存；换模型不会把它打回默认', () => {
  const { api, els, storage } = loadComposer();
  api.saveComposerModelPick({ autoMode: false, selection: SUPPORTED_ROUTE, thinking: 'high' }, 'sid-1');
  assert.equal(api.composerModelState.pick.thinking, 'high');
  assert.equal(els.get('composer-think-trigger-label').textContent, 'high');
  assert.equal(els.get('composer-think-trigger').title, 'Thinking level: high (sends reasoning_effort=high)');

  // 只交代 selection：合并后档位仍在（以前这种调用会整体覆盖 pick）
  api.saveComposerModelPick({ autoMode: false, selection: UNSUPPORTED_ROUTE }, 'sid-1');
  assert.equal(api.composerModelState.pick.thinking, 'high', '换模型必须保留思考档位');

  const stored = JSON.parse(storage.get('dieyun.composer.modelBySession.v1'));
  assert.equal(stored['sid-1'].thinking, 'high', '持久化里也要带上档位');
});

test('发送侧只给「声明支持」的模型下发档位（默认档 = 空串）', () => {
  const { api } = loadComposer();
  // 未声明支持的模型：哪怕 pick 里存着 high，也不下发
  api.saveComposerModelPick({ autoMode: false, selection: UNSUPPORTED_ROUTE, thinking: 'high' }, 'sid-x');
  assert.equal(api.resolveComposerThinkingEffortForSend('sid-x'), '');

  api.saveComposerModelPick({ autoMode: false, selection: SUPPORTED_ROUTE, thinking: 'high' }, 'sid-y');
  assert.equal(api.resolveComposerThinkingEffortForSend('sid-y'), 'high');

  api.saveComposerModelPick({ thinking: 'default' }, 'sid-y');
  assert.equal(api.resolveComposerThinkingEffortForSend('sid-y'), '', '默认档不发字段');
});
