'use strict';

const path = require('path');
const os = require('os');
const { isRemoteWorkspacePath } = require('../workspace/target');

const TOOL_OUTPUT_REL = '.dieyun/tool-output';
const TERMINALS_REL = '.dieyun/terminals';

function isVirtualWorkspacePath(workspacePath) {
  return isRemoteWorkspacePath(workspacePath);
}

/**
 * Windows 扩展长度前缀 → 普通形式（`\\?\C:\…` → `C:\…`，`\\?\UNC\srv\share\…` → `\\srv\share\…`）。
 *
 * 为什么必须在这里容忍：`std::fs::canonicalize` 在 Windows 上吐的就是带前缀的形式，于是
 * 「同一个文件」在 Rust 那边的字符串与 Node 白名单里的根**按字面不相等**。旧账本 / 旧
 * trace 里已经存着这种路径（`imagePaths` 会随 trace 落库），只修产出侧修不回历史。
 *
 * 2026-12-01 实测的后果：SSH 会话里一张本机截图（`\\?\C:\…\tool-output\vision\17\x.png`）
 * 因为 `isPathInside` 比不中而被判成「不是本机副本」，接着 `getRemoteFs().readFile()` 拿去
 * Linux 主机上找 `C:\Users\…` —— ENOENT，回答区一片空白。产出侧的同类修复在
 * `dieyun-base/config.rs:display_path`（Rust 不再吐这个形式），这里管的是「已经存下来的」。
 */
function stripWindowsExtendedPrefix(p) {
  const s = String(p == null ? '' : p);
  if (!s) return '';
  if (s.startsWith('\\\\?\\UNC\\')) return `\\\\${s.slice(8)}`;
  if (s.startsWith('\\\\?\\')) return s.slice(4);
  // 正斜杠写法（`//?/C:/…` / `//?/UNC/srv/share/…`）：路径分隔符也一起归一成反斜杠
  if (/^\/\/\?\/UNC\//i.test(s)) return `\\\\${s.slice(8)}`.replace(/\//g, '\\');
  if (s.startsWith('//?/')) return s.slice(4).replace(/\//g, '\\');
  return s;
}

function hostSidecarRoots(userDataPath) {
  const base = userDataPath || path.join(os.homedir(), '.dieyun');
  return {
    toolOutput: path.join(base, 'tool-output'),
    terminals: path.join(base, 'terminals')
  };
}

function isPathInside(parent, child) {
  const p = path.resolve(parent);
  const c = path.resolve(stripWindowsExtendedPrefix(child));
  const pn = process.platform === 'win32' ? p.toLowerCase() : p;
  const cn = process.platform === 'win32' ? c.toLowerCase() : c;
  return cn === pn || cn.startsWith(pn + path.sep);
}

function looksAbsoluteLocalPath(p) {
  const s = String(p || '');
  return /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('\\\\');
}

function matchVirtualRel(posixPath, prefix) {
  const stripped = String(posixPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  if (stripped === prefix) return '';
  if (stripped.startsWith(`${prefix}/`)) return stripped.slice(prefix.length + 1);
  return null;
}

/**
 * Map an agent-facing path to a local sidecar file (userData/tool-output or userData/terminals).
 * Returns an absolute local path, or null if this is a normal workspace file.
 */
function resolveHostSidecarLocalPath(filePath, opts = {}) {
  // 先归一 Windows 扩展长度前缀：`path.resolve` 不会剥它，`isPathInside` 就比不中，
  // 于是一个**本机副本**被判成「普通工作区文件」→ SSH 会话里被发到远端去找（见上方注释）。
  const raw = stripWindowsExtendedPrefix(String(filePath || '').trim());
  if (!raw) return null;
  const roots = hostSidecarRoots(opts.userDataPath);

  if (looksAbsoluteLocalPath(raw)) {
    const abs = path.resolve(raw);
    if (isPathInside(roots.toolOutput, abs) || isPathInside(roots.terminals, abs)) return abs;
    return null;
  }

  if (!isVirtualWorkspacePath(opts.workspacePath)) return null;

  const toolRest = matchVirtualRel(raw, TOOL_OUTPUT_REL);
  if (toolRest != null) {
    return toolRest ? path.join(roots.toolOutput, toolRest.split('/').join(path.sep)) : roots.toolOutput;
  }
  const termRest = matchVirtualRel(raw, TERMINALS_REL);
  if (termRest != null) {
    return termRest ? path.join(roots.terminals, termRest.split('/').join(path.sep)) : roots.terminals;
  }
  return null;
}

function workspaceRelativeSpillPath(runKey, fileName) {
  return `${TOOL_OUTPUT_REL}/${runKey}/${fileName}`.replace(/\\/g, '/');
}

module.exports = {
  isVirtualWorkspacePath,
  hostSidecarRoots,
  stripWindowsExtendedPrefix,
  resolveHostSidecarLocalPath,
  workspaceRelativeSpillPath
};
