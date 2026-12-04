'use strict';
/**
 * Windows 扩展长度前缀必须被容忍（`src/agent/host-sidecar.js`）。
 *
 * 复现的报障（2026-12-01，同事在 SSH 会话里截图）：`std::fs::canonicalize` 在 Windows 上返回
 * `\\?\C:\…\tool-output\vision\17\x.png`，这个字符串传给 Node 的 `isPathInside` 时比不中
 * 白名单根 → 判成「不是本机副本」→ `artifact.read_file` 落到 `getRemoteFs()` → 去 Linux 上找
 * `C:\Users\…` → ENOENT → 回答里的图静默消失。
 *
 * 产出侧已由 `dieyun-base/config.rs:display_path` 收口（Rust 不再吐这个形式）；
 * 本文件守的是接收侧：旧账本 / 旧 trace 里已经存着带前缀的路径，必须仍能读回来。
 */
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  resolveHostSidecarLocalPath,
  stripWindowsExtendedPrefix
} = require('../../src/agent/host-sidecar');

const USER_DATA = 'C:\\Users\\me\\AppData\\Roaming\\dieyunagent';
const SSH_WS = 'ssh://me@192.168.1.10:22/srv/proj';
const TOOL_OUTPUT = path.join(USER_DATA, 'tool-output');

test('扩展长度前缀 → 普通形式（含 UNC）', () => {
  assert.equal(
    stripWindowsExtendedPrefix('\\\\?\\C:\\Users\\me\\a.png'),
    'C:\\Users\\me\\a.png'
  );
  assert.equal(
    stripWindowsExtendedPrefix('\\\\?\\UNC\\nas\\share\\a.png'),
    '\\\\nas\\share\\a.png',
    'UNC 不能丢掉开头那两条反斜杠'
  );
  assert.equal(stripWindowsExtendedPrefix('C:\\Users\\me\\a.png'), 'C:\\Users\\me\\a.png');
  assert.equal(stripWindowsExtendedPrefix('/home/me/a.png'), '/home/me/a.png');
  assert.equal(stripWindowsExtendedPrefix(''), '');
  assert.equal(stripWindowsExtendedPrefix(null), '');
});

test('SSH 会话里，带前缀的本机副本路径仍判成本机（不被发去远端）', () => {
  const prefixed = `\\\\?\\${TOOL_OUTPUT}\\vision\\17\\shot.png`;
  const got = resolveHostSidecarLocalPath(prefixed, {
    workspacePath: SSH_WS,
    userDataPath: USER_DATA
  });
  assert.ok(got, '必须命中本机 tool-output，而不是返回 null 让 SSH 会话去远端找');
  assert.equal(
    path.normalize(got).toLowerCase(),
    path.normalize(path.join(TOOL_OUTPUT, 'vision', '17', 'shot.png')).toLowerCase()
  );
});

test('不带前缀的本机副本路径照旧命中（回归）', () => {
  const clean = path.join(TOOL_OUTPUT, 'vision', '17', 'shot.png');
  const got = resolveHostSidecarLocalPath(clean, { workspacePath: SSH_WS, userDataPath: USER_DATA });
  assert.ok(got);
  assert.equal(path.normalize(got).toLowerCase(), path.normalize(clean).toLowerCase());
});

test('虚拟目录相对路径（SSH 会话的截图凭证）照旧命中本机副本', () => {
  const rel = '.dieyun/tool-output/vision/17/shot.png';
  const got = resolveHostSidecarLocalPath(rel, { workspacePath: SSH_WS, userDataPath: USER_DATA });
  assert.ok(got);
  assert.equal(
    path.normalize(got).toLowerCase(),
    path.normalize(path.join(TOOL_OUTPUT, 'vision', '17', 'shot.png')).toLowerCase()
  );
});

test('不在 tool-output / terminals 里的路径仍然返回 null（白名单不许被前缀放宽）', () => {
  const outside = '\\\\?\\C:\\Windows\\System32\\drivers\\etc\\hosts';
  assert.equal(
    resolveHostSidecarLocalPath(outside, { workspacePath: SSH_WS, userDataPath: USER_DATA }),
    null
  );
});
