'use strict';
/**
 * 变更面板「条目对应的文件已经被删掉」的两条契约（`src/renderer/renderer-changes-pane.js`）：
 *
 * 1. **读不到 ≠ diff 坏了**：变更列表是历史轨迹（这一轮写过哪些文件），文件被删掉后条目仍然
 *    留着；新增文件的行没有 git 基线，diff 要靠当前内容合成 —— 读不到时那是**终态**，
 *    要给一句人话并把行标灰，不许把 `ENOENT … stat '/…'` 这种原始 fs 报错打到面板上
 *    （2026-12-07 报障：用户据此误判成「diff 渲染功能坏了」，白排查一轮）。
 *
 * 2. **变更列表只列工作区内容**：`.dieyun/` 是本应用自有目录（索引 / worktree / 工具临时文件 /
 *    落盘的大输出），产物扫描与目录浏览都不进它；变更行来自 trace、没有这层过滤，于是模型
 *    按约定「临时脚本用完即删」留下的 `.dieyun/tmp/*.py` 会一直挂在面板里。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', '..', 'src', 'renderer');

function fakeEl() {
  return {
    dataset: {},
    style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild: (c) => c,
    append() {},
    replaceChildren() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    remove() {},
    insertBefore() {},
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 })
  };
}

const fakeDocument = () => ({
  createElement: () => fakeEl(),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  body: fakeEl(),
  documentElement: fakeEl()
});

/** 载入一个 renderer 脚本；`window.X = Y` 里未在本文件声明的 Y 由 stubs 提供。 */
function load(file, returnExpr, stubs = {}) {
  const source = fs.readFileSync(path.join(DIR, file), 'utf8');
  const declared = new Set();
  for (const m of source.matchAll(/^(?:function|var|const|let)\s+(\w+)/gm)) declared.add(m[1]);
  const externals = [];
  for (const m of source.matchAll(/^window\.(\w+) = (\w+);/gm)) {
    if (!declared.has(m[2]) && !externals.includes(m[2])) externals.push(m[2]);
  }
  const document = stubs.document || fakeDocument();
  const rest = { ...stubs };
  delete rest.document;
  const names = Array.from(new Set([...externals, ...Object.keys(rest)]));
  const values = names.map((n) => (n in rest ? rest[n] : function () {}));
  const factory = new Function(
    'window',
    'document',
    ...names,
    `${source}\nreturn { ${returnExpr} };`
  );
  return factory({}, document, ...values);
}

describe('「文件已删除」是终态，不是 diff 坏了', () => {
  test('面板给一句人话，且不再出现原始 fs 报错文案', () => {
    const pane = load('renderer-changes-pane.js', 'showDeletedChangeNotice', {
      escapeHtml: (s) => String(s)
    });
    const view = { innerHTML: '' };
    pane.showDeletedChangeNotice(view, '/srv/app/.dieyun/tmp/patch_split.py');
    assert.match(view.innerHTML, /文件已删除/);
    assert.match(view.innerHTML, /patch_split\.py/);
    assert.doesNotMatch(view.innerHTML, /ENOENT|no such file/i);
  });

  test('列表里对应的行被标灰（is-missing + title 说明）', () => {
    const classes = [];
    const row = {
      classList: { add: (c) => classes.push(c) },
      title: '',
      getAttribute: () => '/srv/app/src/a.js'
    };
    const list = { querySelectorAll: () => [row] };
    const pane = load('renderer-changes-pane.js', 'showDeletedChangeNotice', {
      escapeHtml: (s) => String(s),
      applyWorkspaceArtifactPath: (p) => String(p),
      pathsMatch: (a, b) => String(a) === String(b),
      document: { ...fakeDocument(), getElementById: (id) => (id === 'changes-file-list' ? list : null) }
    });
    pane.showDeletedChangeNotice({ innerHTML: '' }, '/srv/app/src/a.js');
    assert.deepEqual(classes, ['is-missing']);
    assert.match(row.title, /文件已删除/);
  });
});

describe('变更列表只列工作区内容（`.dieyun/` 是本应用自有目录）', () => {
  test('路径判据：只认目录段，且必须是 `.dieyun` 这一层目录名', () => {
    const session = load('renderer-artifacts-session.js', 'isAgentMetadataArtifactPath');
    assert.equal(session.isAgentMetadataArtifactPath('.dieyun/tmp/patch_split.py'), true);
    assert.equal(
      session.isAgentMetadataArtifactPath(
        '/run/media/dieyunx/repo/.dieyun/worktrees/sess-1/main/.dieyun/tmp/x.py'
      ),
      true
    );
    assert.equal(session.isAgentMetadataArtifactPath('.dieyun\\tmp\\x.py'), true, '反斜杠写法同样要认');
    // 前导点丢掉的是「另一个目录」（如 `dieyun/tmp/x.py`），不能当成本应用目录
    assert.equal(session.isAgentMetadataArtifactPath('dieyun/tmp/x.py'), false);
    // 文件本身叫 `.dieyun` 不算目录段
    assert.equal(session.isAgentMetadataArtifactPath('src/.dieyun'), false);
    assert.equal(session.isAgentMetadataArtifactPath('src/a.js'), false);
    assert.equal(session.isAgentMetadataArtifactPath(''), false);
  });

  test('`.dieyun/` 下的变更行不进列表，工作区文件照常进', () => {
    const pane = load('renderer-changes-pane.js', 'getSessionChangeRows, isChangesRowPathEligible', {
      mergeArtifactRows: () => [
        { path: '/srv/app/.dieyun/tmp/patch_split.py', diff: { added: 115, removed: 0 }, source: 'trace' },
        { path: '/srv/app/src/a.js', diff: { added: 2, removed: 1 }, source: 'trace' }
      ],
      isPlausibleArtifactPath: () => true,
      isAgentMetadataArtifactPath: (p) => String(p).includes('/.dieyun/')
    });
    const rows = pane.getSessionChangeRows();
    assert.deepEqual(rows.map((r) => r.path), ['/srv/app/src/a.js']);
    assert.equal(pane.isChangesRowPathEligible('/srv/app/.dieyun/tmp/x.py'), false);
    assert.equal(pane.isChangesRowPathEligible('/srv/app/src/a.js'), true);
  });
});
