'use strict';
/**
 * 图片 / Office 预览「读哪个文件的字节」的两个契约（`src/renderer/renderer-artifacts.js`）：
 *
 * 1. **读路径不自己翻译**：`resolveArtifactReadPath` 只做「同一路径取最完整的那份」，
 *    不再调 `applyWorkspaceArtifactPath`。那条映射的正主是 Gateway 的 `resolveFsTarget`
 *    （本机 / SSH 远端 / `local:` / `.dieyun/tool-output` 宿主副本的唯一判定）。渲染层提前
 *    翻译，恰好会把 SSH 会话的宿主副本虚拟路径拼到远端根上 —— 那边没有这个文件，
 *    回答里的图就静默消失（2026-12-01 报障）。
 *
 * 2. **字节走 `fs.read_file`**：命名空间只有它认全，`artifact.read_file` 不认 `local:`
 *    （SSH 会话里模型读过的本机截图就是 `local:C:\…` 这个形状）。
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

/** 载入一个 renderer 脚本：`window.X = Y` 里未在本文件声明的 Y 由 stubs 提供。 */
function load(file, returnExpr, stubs = {}) {
  const source = fs.readFileSync(path.join(DIR, file), 'utf8');
  const declared = new Set();
  for (const m of source.matchAll(/^(?:function|var|const|let)\s+(\w+)/gm)) declared.add(m[1]);
  const externals = [];
  for (const m of source.matchAll(/^window\.(\w+) = (\w+);/gm)) {
    if (!declared.has(m[2]) && !externals.includes(m[2])) externals.push(m[2]);
  }
  const names = Array.from(new Set([...externals, ...Object.keys(stubs)]));
  const values = names.map((n) => (n in stubs ? stubs[n] : function () {}));
  const factory = new Function(
    'window',
    'document',
    ...names,
    `${source}\nreturn { ${returnExpr} };`
  );
  return factory({}, fakeDocument(), ...values);
}

describe('读路径不自己翻译命名空间', () => {
  test('宿主副本虚拟路径原样交给 Gateway（不再拼到工作区根上）', () => {
    let called = 0;
    const diffView = load('renderer-artifact-diff-view.js', 'resolveArtifactReadPath', {
      sessionArtifacts: [],
      pathsMatch: () => false,
      // 旧实现会调它把相对路径拼成工作区绝对路径（SSH 下就是远端主机上的假位置）
      applyWorkspaceArtifactPath: (p) => {
        called += 1;
        return `/remote/root/${p}`;
      }
    });
    for (const p of [
      '.dieyun/tool-output/vision/ab/deadbeef.png',
      'local:C:\\Users\\me\\shot.png',
      '/home/u/proj/chart.png'
    ]) {
      assert.equal(diffView.resolveArtifactReadPath(p), p, `${p} 必须原样下传`);
    }
    assert.equal(called, 0, '读路径不许再做工作区映射');
  });

  test('同一路径在会话产物里更完整时取更完整的那份（唯一保留的职责）', () => {
    const diffView = load('renderer-artifact-diff-view.js', 'resolveArtifactReadPath', {
      sessionArtifacts: [{ path: '/home/u/proj/.dieyun/shots/a.png' }],
      pathsMatch: (a, b) => String(a).endsWith('/a.png') && String(b).endsWith('a.png')
    });
    assert.equal(
      diffView.resolveArtifactReadPath('.dieyun/shots/a.png'),
      '/home/u/proj/.dieyun/shots/a.png'
    );
  });
});

/**
 * 读盘策略的唯一实现在 `renderer-artifact-diff-view.js:readArtifactFileRpc`（字节与文本共用）：
 * 这里按**真实依赖**装配（不拿桩替掉它），否则「先 fs.read_file、再兜底」的顺序就没人验了。
 */
function loadReadPolicy(gatewayCall) {
  return load('renderer-artifact-diff-view.js', 'readArtifactFileRpc', {
    gwState: { authed: true },
    sessionArtifacts: [],
    pathsMatch: (a, b) => String(a) === String(b),
    artifactRpcParams: async (extra) => ({ ...extra }),
    gatewayCall
  }).readArtifactFileRpc;
}

function loadArtifactsFile(returnExpr, stubs = {}) {
  return load('renderer-artifacts.js', returnExpr, {
    sessionArtifacts: [],
    resolveArtifactReadPath: (p) => p,
    ...stubs
  });
}

describe('字节读取先走 fs.read_file（命名空间权威）', () => {
  test('local: 本机路径不会被拿去问 artifact.read_file', async () => {
    const calls = [];
    const readArtifactFileRpc = loadReadPolicy(async (method, params) => {
      calls.push({ method, params });
      return { data: 'AAA', encoding: 'base64' };
    });
    const api = loadArtifactsFile('readArtifactFileBase64', { readArtifactFileRpc });
    const r = await api.readArtifactFileBase64('local:C:\\Users\\me\\shot.png');
    assert.equal(r.data, 'AAA');
    assert.deepEqual(calls.map((c) => c.method), ['fs.read_file']);
    assert.equal(calls[0].params.filePath, 'local:C:\\Users\\me\\shot.png');
  });

  test('fs.read_file 不存在时退回 artifact.read_file（老 Gateway 兜底）', async () => {
    const calls = [];
    const readArtifactFileRpc = loadReadPolicy(async (method) => {
      calls.push(method);
      if (method === 'fs.read_file') throw new Error('No handler for fs.read_file');
      return { data: 'AAA', encoding: 'base64' };
    });
    const api = loadArtifactsFile('readArtifactFileBase64', { readArtifactFileRpc });
    const r = await api.readArtifactFileBase64('out/shot.png');
    assert.equal(r.data, 'AAA');
    assert.deepEqual(calls, ['fs.read_file', 'artifact.read_file']);
  });
});

/**
 * 文本读盘（`readArtifactFileText`，变更面板「新增文件」行靠它合成 diff）必须与字节读同一口径：
 * 先走 `fs.read_file` —— 除了命名空间，它还**是唯一会把「路径确实不存在」归一成
 * `FILE_NOT_FOUND` 的读口**（`path-policy.isPathMissingError`）。`artifact.read_file` 的远端分支
 * 原样抛 `ENOENT … stat '…'`，渲染层就只能去猜文案（2026-12-07 变更面板报原始英文错误）。
 */
describe('文本读取与「文件已不存在」判据', () => {
  function loadDiffView(calls, gatewayCall) {
    return load('renderer-artifact-diff-view.js', 'readArtifactFileText, isMissingArtifactReadError', {
      gwState: { authed: true },
      // `resolveArtifactReadPath` 是本文件自己的声明，只能通过它读的这两个全局控制行为
      sessionArtifacts: [],
      pathsMatch: (a, b) => String(a) === String(b),
      artifactRpcParams: async (extra) => ({ ...extra }),
      gatewayCall:
        gatewayCall ||
        (async (method) => {
          calls.push(method);
          return { data: 'line1\nline2' };
        })
    });
  }

  test('文本也先走 fs.read_file（命名空间 + 缺失归一都在那一层）', async () => {
    const calls = [];
    const api = loadDiffView(calls);
    const text = await api.readArtifactFileText('/srv/app/.dieyun/tmp/patch_split.py');
    assert.equal(text, 'line1\nline2');
    assert.deepEqual(calls, ['fs.read_file']);
  });

  test('fs.read_file 不存在时退回 artifact.read_file，其它失败原样抛出', async () => {
    const calls = [];
    const oldGateway = loadDiffView(calls, async (method) => {
      calls.push(method);
      if (method === 'fs.read_file') throw new Error('No handler registered');
      return { data: 'ok' };
    });
    assert.equal(await oldGateway.readArtifactFileText('a.txt'), 'ok');
    assert.deepEqual(calls, ['fs.read_file', 'artifact.read_file']);

    const enoent = Object.assign(new Error("ENOENT: no such file or directory, stat '/a/b'"), {
      code: 'ENOENT'
    });
    const failing = loadDiffView([], async () => {
      throw enoent;
    });
    await assert.rejects(
      () => failing.readArtifactFileText('/a/b'),
      (err) => err.code === 'ENOENT',
      '读失败要带着 code 抛给调用方判断，不许在这里静默变成空字符串'
    );
  });

  test('「文件已不存在」（FILE_NOT_FOUND / 老方言文案）与「读不出来」分开', () => {
    const api = loadDiffView([]);
    assert.equal(api.isMissingArtifactReadError({ code: 'FILE_NOT_FOUND', message: '文件已不在' }), true);
    assert.equal(
      api.isMissingArtifactReadError(new Error("ENOENT: no such file or directory, stat '/a/b'")),
      true
    );
    assert.equal(api.isMissingArtifactReadError({ code: 'NO_SUCH_FILE' }), false, '方言清单不在渲染层再抄一份');
    assert.equal(api.isMissingArtifactReadError({ code: 'PATH_NOT_ALLOWED', message: '路径不在白名单内' }), false);
    assert.equal(api.isMissingArtifactReadError({ code: 'FS_READ_DISABLED', message: '文件读取未授权' }), false);
    assert.equal(api.isMissingArtifactReadError(null), false);
  });
});
