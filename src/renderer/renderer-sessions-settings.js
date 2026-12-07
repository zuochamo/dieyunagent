/* global window, document, $, gatewayCall, gwState, openSettingsModal, closeSettingsModal, switchSession, refreshHistoryList, purgeSessionRecords, showAgentToast, fmtRelShort */
'use strict';

/**
 * 设置 →「会话」：已归档的对话。
 *
 * 为什么这一页存在（2026-12-05 自用 Bug 报告 BUG-6）：`memory.session_archive` 是软删除 ——
 * `sessions.archived = 1`，数据一字不丢，但它把整行从侧栏移走。界面上曾经**没有任何地方**
 * 能看到归档会话，于是用户看到的是「对话丢了」；实测 408/753 个会话处于归档态，用户根本
 * 分不清「归档」和「删除」。
 *
 * 为什么放设置而不是侧栏：侧栏是「正在做的事」的地方，归档恰恰是「不正在做的事」；
 * 侧栏末尾多长一层抽屉会把正常的对话列表挤窄。而这一页的性质是**数据找回**
 * （和「知识」「Worktree」同一类），帮助区（使用说明 / 统计 / 日志）只放只读信息与文档。
 *
 * 单一来源：取数据只走 `memory.sessions_list`、恢复只走 `memory.session_archive(archived:false)`、
 * 删除复用 `renderer-chat-history.js#purgeSessionRecords`（撤回快照 / 缓存 / 终端一起清）。
 */

/** 一次取多少条。`memory.sessions_list` 在 Rust 里 `clamp(1, 100)`，取满就是还有更多。 */
const ARCHIVED_SESSIONS_LIMIT = 100;

let archivedSessionsRows = [];
let archivedSessionsInflight = null;
let archivedSessionsQuery = '';
let archivedSessionsBound = false;

/**
 * 纯函数：按标题 / 工作空间筛选（大小写不敏感；空查询原样返回）。
 * 之所以在这边筛而不是加 RPC 参数：`sessions_list` 没有 query，最多 100 条在本地过一遍是免费的。
 * @param {any[]} rows
 * @param {string} query
 */
function filterArchivedSessions(rows, query) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const q = String(query || '')
    .trim()
    .toLowerCase();
  if (!q) return list;
  return list.filter((s) => {
    const title = String((s && s.title) || '').toLowerCase();
    const ws = String((s && s.workspacePath) || '').toLowerCase();
    return title.includes(q) || ws.includes(q);
  });
}

/**
 * 纯函数：计数文案。取满上限时必须说清楚「更早的怎么办」，否则用户会以为只剩这些。
 * @param {number} total 已归档总数（= 本次取到的条数）
 * @param {number} matched 筛选后条数
 * @param {number} limit 取数上限
 */
function archivedSessionsSummaryText(total, matched, limit) {
  const n = Number(total) || 0;
  const shown = Number(matched) || 0;
  const cap = Number(limit) || 0;
  if (!n) return '没有已归档的对话';
  // 取满上限时不能说「已归档 100 条」——那既不是全部，也可能正好是全部（Rust 侧没法给总数）
  const head = n >= cap ? `已归档 ≥ ${cap} 条（只列最近 ${cap} 条）` : `已归档 ${n} 条`;
  if (shown !== n) return `${head} · 匹配 ${shown} 条`;
  return head;
}

/**
 * 纯函数：工作空间列显示什么。
 *
 * 归档会话的 `workspacePath` 常常指向 worktree（`<repo>/.dieyun/worktrees/<sess>/<branch>`）：
 * 直接取末段只会得到一排「main」——那不是项目名，也没有任何辨识度（2026-12-05 现场就是这样）。
 * 所以先看结构信号 `/.dieyun/worktrees/`，命中就退回到它前面的仓库名。
 * @param {string} path
 */
function sessionWorkspaceProjectLabel(path) {
  const raw = String(path || '').trim();
  if (!raw) return '未绑定';
  const lower = raw.replace(/\\/g, '/').toLowerCase();
  const marker = '/.dieyun/worktrees/';
  const cut = lower.lastIndexOf(marker);
  const root = cut >= 0 ? raw.slice(0, cut) : raw;
  const parts = root.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  const name = parts.length ? parts[parts.length - 1] : root;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** 「最后更新」列（与侧栏同一个相对时间口径）。 */
function archivedSessionTimeText(s) {
  return typeof fmtRelShort === 'function' ? fmtRelShort(s && s.updatedAt) : '';
}

function createArchivedSessionRow(s) {
  const sid = String((s && s.id) || '');
  const row = document.createElement('div');
  row.className = 'archived-session-row';
  row.dataset.sessionId = sid;

  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'archived-session-open';
  open.textContent = String((s && s.title) || '未命名对话');
  open.title = '打开（先恢复到侧栏，再切过去）';
  open.addEventListener('click', () => {
    void restoreArchivedSession(sid, { open: true });
  });

  const time = document.createElement('span');
  time.className = 'archived-session-time';
  time.textContent = archivedSessionTimeText(s);
  if (s && Number(s.updatedAt)) {
    time.title = new Date(Number(s.updatedAt)).toLocaleString();
  }

  const ws = document.createElement('span');
  ws.className = 'archived-session-ws';
  ws.textContent = sessionWorkspaceProjectLabel(s && s.workspacePath);
  if (s && s.workspacePath) ws.title = String(s.workspacePath);

  const actions = document.createElement('div');
  actions.className = 'archived-session-actions';

  const restore = document.createElement('button');
  restore.type = 'button';
  restore.className = 'ghost-btn archived-session-restore';
  restore.textContent = '恢复';
  restore.title = '放回侧栏原来的工作空间分组';
  restore.addEventListener('click', () => {
    void restoreArchivedSession(sid);
  });

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'ghost-btn archived-session-delete';
  del.textContent = '删除';
  del.title = '彻底删除（不可恢复）';
  del.addEventListener('click', () => {
    void deleteArchivedSession(sid);
  });

  actions.appendChild(restore);
  actions.appendChild(del);

  row.appendChild(open);
  row.appendChild(time);
  row.appendChild(ws);
  row.appendChild(actions);
  return row;
}

/** @param {string} [errorText] 有就代替列表显示（加载失败要说清楚，不许装作「空」） */
function renderArchivedSessionsSettings(errorText) {
  const listEl = $('archived-sessions-list');
  if (!listEl) return;
  const summaryEl = $('archived-sessions-summary');
  const matched = filterArchivedSessions(archivedSessionsRows, archivedSessionsQuery);
  if (summaryEl) {
    summaryEl.textContent = archivedSessionsSummaryText(
      archivedSessionsRows.length,
      matched.length,
      ARCHIVED_SESSIONS_LIMIT
    );
  }

  listEl.replaceChildren();
  if (errorText) {
    const p = document.createElement('p');
    p.className = 'archived-sessions-empty';
    p.textContent = errorText;
    listEl.appendChild(p);
    return;
  }
  if (!archivedSessionsRows.length) {
    const p = document.createElement('p');
    p.className = 'archived-sessions-empty';
    p.textContent = '没有已归档的对话。侧栏里点「归档」的对话会出现在这里。';
    listEl.appendChild(p);
    return;
  }
  if (!matched.length) {
    const p = document.createElement('p');
    p.className = 'archived-sessions-empty';
    p.textContent = `没有匹配「${archivedSessionsQuery}」的标题。`;
    listEl.appendChild(p);
    return;
  }
  for (const s of matched) listEl.appendChild(createArchivedSessionRow(s));
}

/**
 * 每次打开这一页都重新取（≤100 行，便宜）：侧栏刚归档一条、或另一个窗口恢复了一条，
 * 这里不该显示上一次的旧账。
 */
async function loadArchivedSessionsSettings() {
  if (!gwState || !gwState.authed) {
    renderArchivedSessionsSettings('后台未连接，稍后再打开这一页。');
    return;
  }
  if (archivedSessionsInflight) return archivedSessionsInflight;
  archivedSessionsInflight = (async () => {
    try {
      const rows = await gatewayCall('memory.sessions_list', {
        limit: ARCHIVED_SESSIONS_LIMIT,
        archived: true
      });
      archivedSessionsRows = Array.isArray(rows) ? rows.filter(Boolean) : [];
      renderArchivedSessionsSettings();
    } catch (err) {
      console.warn('已归档会话加载失败:', err);
      const code = String((err && (err.code || err.errorCode)) || '').trim();
      const msg = String((err && err.message) || '未知错误');
      renderArchivedSessionsSettings(`加载失败：${code ? `${code}：${msg}` : msg}`);
    } finally {
      archivedSessionsInflight = null;
    }
  })();
  return archivedSessionsInflight;
}

/**
 * 恢复到侧栏。
 * @param {string} sessionId
 * @param {{ open?: boolean }} [opts] `open` = 恢复后直接切过去并关掉设置
 */
async function restoreArchivedSession(sessionId, opts = {}) {
  const sid = String(sessionId || '');
  if (!sid) return false;
  try {
    await gatewayCall('memory.session_archive', { sessionId: sid, archived: false });
    archivedSessionsRows = archivedSessionsRows.filter((s) => String((s && s.id) || '') !== sid);
    renderArchivedSessionsSettings();
    if (typeof refreshHistoryList === 'function') await refreshHistoryList();
    if (opts.open) {
      if (typeof closeSettingsModal === 'function') closeSettingsModal();
      if (typeof switchSession === 'function') await switchSession(sid);
    } else if (typeof showAgentToast === 'function') {
      showAgentToast('已恢复到列表', '这条对话已回到侧栏原来的工作空间分组', {
        variant: 'info'
      });
    }
    return true;
  } catch (err) {
    console.warn(err);
    if (typeof showAgentToast === 'function') {
      showAgentToast('恢复失败', (err && err.message) || String(err), { variant: 'warn' });
    }
    return false;
  }
}

/** 彻底删除（不可恢复）。清理侧与侧栏删除同一份：`purgeSessionRecords`。 */
async function deleteArchivedSession(sessionId) {
  const sid = String(sessionId || '');
  if (!sid) return false;
  const row = archivedSessionsRows.find((s) => String((s && s.id) || '') === sid);
  const name = String((row && row.title) || '').trim() || '这条对话';
  if (
    !window.confirm(
      `彻底删除「${name}」？消息、折叠归档与运行记录都会一并删掉，不可恢复。\n\n` +
        '只想让它从侧栏收起、以后还能找回：点「恢复」（数据一字不动）。'
    )
  ) {
    return false;
  }
  try {
    await purgeSessionRecords(sid);
    archivedSessionsRows = archivedSessionsRows.filter((s) => String((s && s.id) || '') !== sid);
    renderArchivedSessionsSettings();
    if (typeof showAgentToast === 'function') {
      showAgentToast('已删除', '这条对话和它的运行记录已清掉', { variant: 'info' });
    }
    return true;
  } catch (err) {
    console.warn(err);
    if (typeof showAgentToast === 'function') {
      showAgentToast('删除失败', (err && err.message) || String(err), { variant: 'warn' });
    }
    return false;
  }
}

/** 绑定一次（筛选框）：设置面板是常驻 DOM，页面切换只改 class，不需要重复绑。 */
function bindArchivedSessionsSettings() {
  if (archivedSessionsBound) return;
  const input = $('archived-sessions-filter');
  if (!input) return;
  archivedSessionsBound = true;
  input.addEventListener('input', () => {
    archivedSessionsQuery = String(input.value || '');
    renderArchivedSessionsSettings();
  });
}

window.onSessionsSettingsTabShown = function onSessionsSettingsTabShown() {
  bindArchivedSessionsSettings();
  void loadArchivedSessionsSettings();
};
