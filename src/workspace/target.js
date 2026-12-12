'use strict';

const path = require('path');

const SSH_URI_RE = /^ssh:\/\/([^@/]+)@([^/:]+)(?::(\d+))?(\/.*)?$/i;
const SSH_URI_LEGACY_RE = /^ssh:([^@/]+)@([^/:]+)(?::(\d+))?(\/.*)?$/i;

function normalizeRemotePath(p) {
  const raw = String(p || '').trim().replace(/\\/g, '/');
  if (!raw) return '/';
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`;
  return path.posix.normalize(withSlash.replace(/\/+$/, '') || '/');
}

function parseSshUriFields(s) {
  const m = SSH_URI_RE.exec(s) || SSH_URI_LEGACY_RE.exec(s);
  if (!m) return null;
  return {
    username: decodeURIComponent(m[1]),
    host: m[2],
    port: Number(m[3]) || 22,
    remotePath: normalizeRemotePath(m[4] || '/')
  };
}

function buildSshUri(target) {
  if (!target || target.kind !== 'ssh') return '';
  const port = Number(target.port) || 22;
  const remotePath = normalizeRemotePath(target.remotePath);
  const portPart = port === 22 ? '' : `:${port}`;
  return `ssh://${target.username}@${target.host}${portPart}${remotePath}`;
}

function isRemoteWorkspacePath(input) {
  return /^ssh:/i.test(String(input || '').trim());
}

/**
 * 「这是 daemon 侧的 POSIX 绝对路径」——在 Windows 上它**不可能是**本地工作区路径。
 *
 * 为什么必须有这条判据（不是防御式编程，是一次真实事故的根因）：win32 上
 * `path.isAbsolute('/run/media/x')` 返回 true，而 `path.resolve` 会把盘符沿用 cwd 得到
 * `E:\run\media\x`。于是一个远端会话的 worktree 路径被当成本地路径，一路「成功」地指向
 * 一个不存在的位置：索引报 INVALID_WORKSPACE、读文件 ENOENT、grep 给 0 命中
 * （最后这个最像「仓库里真的没有」）。
 *
 * 判据只在 win32 成立：非 Windows 上 `/srv/app` 本来就是合法的本地绝对路径，同一条
 * 字符串在那里没有歧义。`//host/share` 是 UNC，本就可达，不算「外来路径」。
 */
function isForeignPosixPath(input) {
  if (process.platform !== 'win32') return false;
  const s = String(input == null ? '' : input).trim();
  if (!s.startsWith('/')) return false;
  if (s.startsWith('//')) return false;
  return true;
}

function parseWorkspaceInput(input) {
  if (input == null || input === '') return null;
  if (typeof input === 'object' && input.kind === 'ssh') {
    return {
      kind: 'ssh',
      host: String(input.host || '').trim(),
      port: Number(input.port) || 22,
      username: String(input.username || '').trim(),
      remotePath: normalizeRemotePath(input.remotePath || '/')
    };
  }
  if (typeof input === 'object' && input.kind === 'local') {
    const p = String(input.path || input.workspacePath || '').trim();
    // 对象形态也要挡住远端 URI：`{kind:'local', path:'ssh://…'}` 若被 path.resolve，
    // 就得到 `E:\...\ssh:\user@host\path` 这种假目录（索引键被污染、面板恒「未建立」）。
    if (!p || isRemoteWorkspacePath(p)) return null;
    return { kind: 'local', path: path.resolve(p) };
  }
  const s = String(input).trim();
  if (!s) return null;
  // Legacy WSL workspace URIs are no longer supported.
  if (/^wsl:/i.test(s) || (typeof input === 'object' && input.kind === 'wsl')) {
    return null;
  }
  const ssh = parseSshUriFields(s);
  if (ssh) {
    return { kind: 'ssh', ...ssh };
  }
  // 认得出是远端前缀（`ssh:`）但形态不合法，例如 `ssh:user@host:/path`：
  // 宁可不挂工作区，也不要把它 path.resolve 成本地目录——那会让整条会话的 cwd
  // 指向一个不存在的 Windows 路径，远端工具全部 CWD_NOT_FOUND。
  if (isRemoteWorkspacePath(s)) return null;
  return { kind: 'local', path: path.resolve(s) };
}

function targetFromDisk(raw) {
  if (!raw || typeof raw !== 'object') {
    const legacy = raw && raw.workspacePath ? String(raw.workspacePath) : '';
    return legacy ? parseWorkspaceInput(legacy) : null;
  }
  if (raw.kind === 'ssh') {
    return {
      kind: 'ssh',
      host: String(raw.host || ''),
      port: Number(raw.port) || 22,
      username: String(raw.username || ''),
      remotePath: normalizeRemotePath(raw.remotePath || '/')
    };
  }
  if (raw.kind === 'wsl') {
    return null;
  }
  if (raw.kind === 'local' && raw.workspacePath) {
    // 存量里可能躺着被写坏的本地条目（workspacePath 是 ssh URI）：交给统一解析，
    // 别在这里 path.resolve 成假目录。
    return parseWorkspaceInput(String(raw.workspacePath));
  }
  if (raw.workspacePath) return parseWorkspaceInput(raw.workspacePath);
  return null;
}

function targetToDisk(target) {
  if (!target) return {};
  if (target.kind === 'ssh') {
    return {
      kind: 'ssh',
      host: target.host,
      port: target.port || 22,
      username: target.username,
      remotePath: normalizeRemotePath(target.remotePath),
      workspacePath: buildSshUri(target)
    };
  }
  return { kind: 'local', workspacePath: target.path };
}

function formatWorkspaceDisplay(target, opts = {}) {
  if (!target) return '';
  if (target.kind === 'ssh') {
    const conn = opts.connected ? '' : ' [未连接]';
    const rp = target.remotePath === '/' ? '' : target.remotePath;
    return `SSH ${target.username}@${target.host}:${rp}${conn}`;
  }
  return target.path;
}

function workspacePathForSession(target) {
  if (!target) return null;
  if (target.kind === 'ssh') return buildSshUri(target);
  return target.path;
}

/**
 * worktree 是「会话写到哪儿」的实现细节，不是它对外的身份。
 * 目录规则（本地 / 远端共用）：`<repo>/.dieyun/worktrees/<id>[/<role>]`。
 * 去掉这一段就回到它所属的仓库——远端建 worktree、本地跑 Plan、历史列表分组都只认这一个形状。
 */
const WORKTREE_TAIL_RE = /[\\/]\.dieyun[\\/]worktrees[\\/][^\\/]+(?:[\\/][^\\/]+)?$/i;

/** 副本段的任意出现（不在末尾也认）：`…/.dieyun/worktrees/<id>[/<role>]…`
 *  比 `WORKTREE_TAIL_RE` 宽一档，只给「这是哪个项目」用，别拿去量沙箱边界。 */
const WORKTREE_SEGMENT_RE = /[\\/]\.dieyun[\\/]worktrees[\\/][^\\/]+(?:[\\/][^\\/]+)?/gi;

/** @param {string} p @returns {string} 去掉 worktree 尾巴后的路径（没尾巴就原样返回） */
function stripWorktreeSuffix(p) {
  const s = String(p || '');
  if (!s) return '';
  const out = s.replace(WORKTREE_TAIL_RE, '');
  return out === s ? s : out;
}

/**
 * 会话工作区的「项目身份」： ssh URI 与本地路径都支持，形态与输入保持一致。
 * 同一项目的多个会话因此落在同一个分组里，而不是各自变成名为 `main` 的文件夹。
 *
 * 与 `stripWorktreeSuffix` 的分工：那个答「这段路径的**末尾**是不是会话副本」（沙箱边界 /
 * 建副本要用它的保守口径，不动中间段）；这里答「这是哪个**项目**」，所以**每一段**副本都要
 * 折掉 —— 副本里再开副本（交接链留下的脏路径，2026-10-31「对话交接导致路径混乱」）只有
 * 全折才能回到真正的仓库根：`repo/.dieyun/worktrees/s/main/Sub/.dieyun/worktrees/s2/main`
 * → `repo/Sub`，而不是 `repo/.dieyun/worktrees/s/main/Sub`（那个目录在别人会话的副本里）。
 *
 * 只剥副本段、不做 path.resolve：远端会话存的是 POSIX 路径，在 Windows 上 resolve
 * 会把它变成 `E:\srv\...`。剥段这个动作与平台、与是不是 URI 都无关。
 * @param {string} input ssh://user@host:port/path 或本地路径
 * @returns {string}
 */
function projectWorkspacePath(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  let out = raw;
  for (;;) {
    const next = out.replace(WORKTREE_SEGMENT_RE, '');
    if (next === out) break;
    out = next;
  }
  return out || raw;
}

function normalizeSshEndpoint(target) {
  if (!target) return null;
  const host = String(target.host || '').trim();
  const username = String(target.username || '').trim();
  if (!host || !username) return null;
  return {
    host,
    port: Number(target.port) || 22,
    username
  };
}

function isSameSshTarget(a, b) {
  const ea = normalizeSshEndpoint(a);
  const eb = normalizeSshEndpoint(b);
  if (!ea || !eb) return false;
  return ea.host === eb.host && ea.port === eb.port && ea.username === eb.username;
}

/** Pool key: same login host shares one SSH endpoint identity (port allocation, terminal routing). */
function sshTargetKey(target) {
  if (!target || target.kind !== 'ssh') return '';
  const ea = normalizeSshEndpoint(target);
  if (!ea) return '';
  return `${ea.username}@${ea.host}:${ea.port}`;
}

/**
 * `sshTargetKey` 的反函数：端点 key（`user@host:port`）→ 最小 ssh 目标。
 *
 * 存在理由只有一个：连接池按**端点**存连接，而远端 Agent 槽位手里只有这个 key；
 * 「运行期开通道用哪条连接」必须能拿回端点当前那条活连接
 * （见 `ssh/remote-gateway-pool` 的 `resolveSshManager` 与
 * `ssh/remote-gateway-manager` 的 `currentSshManager`）。
 * 不要拿它当路径解析的输入 —— 这里的 `remotePath` 只为了能过池子的端点键。
 */
function sshTargetFromKey(key) {
  const raw = String(key || '').trim();
  const at = raw.lastIndexOf('@');
  const colon = raw.lastIndexOf(':');
  if (at <= 0 || colon <= at + 1) return null;
  const username = raw.slice(0, at);
  const host = raw.slice(at + 1, colon);
  const port = Number(raw.slice(colon + 1)) || 22;
  if (!username || !host) return null;
  return { kind: 'ssh', host, port, username, remotePath: '/' };
}

function sshGatewayKey(target) {
  const tk = sshTargetKey(target);
  if (!tk) return '';
  return `${tk}|${normalizeRemotePath(target.remotePath || '/')}`;
}

module.exports = {
  normalizeRemotePath,
  buildSshUri,
  parseWorkspaceInput,
  targetFromDisk,
  targetToDisk,
  formatWorkspaceDisplay,
  workspacePathForSession,
  stripWorktreeSuffix,
  projectWorkspacePath,
  isSameSshTarget,
  sshTargetKey,
  sshTargetFromKey,
  sshGatewayKey,
  isRemoteWorkspacePath,
  isForeignPosixPath
};
