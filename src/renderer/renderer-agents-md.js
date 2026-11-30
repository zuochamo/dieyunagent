/* global gatewayCall, gwState, settings, fetchChatCompletion, getTextModelId, getCustomModelApiConfig, resolveComposerModelForSend, compactPlainText, getSessionChangeRowsForAgent, showAgentToast, CTX_LIMITS, $, escapeHtml, withSessionRpcScope */
'use strict';

const agentsApi = window.diecloud || {};

const AGENTS_MD_REL = '.dieyun/AGENTS.md';
const AGENTS_META_REL = '.dieyun/agents-meta.json';
const AGENTS_DRAFT_REL = '.dieyun/agents-draft.md';
const AGENTS_PENDING_REL = '.dieyun/agents-pending.json';
const AGENTS_MD_MODE_KEY = 'dieyun.agentsMd.mode';
const AGENTS_MD_PREVIEW_KEY = 'dieyun.agentsMd.preview';

let lastAgentsMdEnsurePath = '';
/** @type {object | null} */
let pendingAgentsMdProposal = null;

function getAgentsMdMode() {
  try {
    const v = window.localStorage.getItem(AGENTS_MD_MODE_KEY);
    if (v === 'off' || v === 'draft-only') return v;
  } catch {
    // ignore
  }
  return 'auto';
}

function setAgentsMdMode(mode) {
  try {
    window.localStorage.setItem(
      AGENTS_MD_MODE_KEY,
      mode === 'off' || mode === 'draft-only' ? mode : 'auto'
    );
  } catch {
    // ignore
  }
  persistAgentsMdPrefsToMain();
}

function persistAgentsMdPrefsToMain() {
  if (!agentsApi.setAgentsMdPrefs) return;
  try {
    void agentsApi.setAgentsMdPrefs({
      mode: getAgentsMdMode(),
      preview: getAgentsMdPreviewEnabled()
    });
  } catch {
    // ignore
  }
}

function getAgentsMdPreviewEnabled() {
  try {
    const v = window.localStorage.getItem(AGENTS_MD_PREVIEW_KEY);
    if (v === '0' || v === 'false') return false;
  } catch {
    // ignore
  }
  return true;
}

function setAgentsMdPreviewEnabled(enabled) {
  try {
    window.localStorage.setItem(AGENTS_MD_PREVIEW_KEY, enabled ? '1' : '0');
  } catch {
    // ignore
  }
  persistAgentsMdPrefsToMain();
}

async function readWorkspaceTextFile(relPath, maxBytes, workspacePath) {
  if (!gwState.authed) return null;
  try {
    const params = {
      filePath: relPath,
      maxBytes: maxBytes || 96000
    };
    // 只绑 runWorkspaceRoot，勿注入 currentSessionId（并行后台会串）
    if (workspacePath) params.runWorkspaceRoot = String(workspacePath);
    const r = await gatewayCall('fs.read_file', params);
    if (!r || r.encoding === 'base64') return null;
    return String(r.data || '');
  } catch {
    return null;
  }
}

async function writeWorkspaceTextFile(relPath, data, workspacePath) {
  if (!gwState.authed) return { ok: false };
  try {
    const params = {
      filePath: relPath,
      data: String(data || ''),
      encoding: 'utf8'
    };
    if (workspacePath) params.runWorkspaceRoot = String(workspacePath);
    return await gatewayCall('fs.write_file', params);
  } catch (err) {
    // 带上「哪个文件 / 哪个工作区 / 哪个错误码」：只有一句「路径不在白名单内」时，
    // 分不清是 SSH 未连、工作区不在写根里，还是档位只读 —— 定位全靠猜。
    console.warn('agents-md write failed', {
      filePath: relPath,
      workspacePath: workspacePath || '(未指定，用当前工作区)',
      code: (err && err.code) || '',
      message: (err && err.message) || String(err)
    });
    return { ok: false, error: err.message || String(err) };
  }
}

async function loadAgentsMeta(workspacePath) {
  const raw = await readWorkspaceTextFile(AGENTS_META_REL, 32000, workspacePath);
  if (!raw) return { version: 1, coldStartDone: false, contentHash: '', lastMaintenanceAt: 0 };
  try {
    return { version: 1, coldStartDone: false, contentHash: '', lastMaintenanceAt: 0, ...JSON.parse(raw) };
  } catch {
    return { version: 1, coldStartDone: false, contentHash: '', lastMaintenanceAt: 0 };
  }
}

async function saveAgentsMeta(meta, workspacePath) {
  await writeWorkspaceTextFile(AGENTS_META_REL, JSON.stringify(meta, null, 2), workspacePath);
}

async function persistPendingAgentsMdProposal(workspacePath) {
  const ws =
    workspacePath ||
    (pendingAgentsMdProposal && pendingAgentsMdProposal.workspacePath) ||
    undefined;
  if (!pendingAgentsMdProposal) {
    await writeWorkspaceTextFile(AGENTS_PENDING_REL, '', ws);
    return;
  }
  await writeWorkspaceTextFile(
    AGENTS_PENDING_REL,
    JSON.stringify(pendingAgentsMdProposal, null, 2),
    ws || pendingAgentsMdProposal.workspacePath
  );
}

async function loadPendingAgentsMdProposalFromDisk(workspacePath) {
  const raw = await readWorkspaceTextFile(AGENTS_PENDING_REL, 96000, workspacePath);
  if (!raw || !raw.trim()) {
    pendingAgentsMdProposal = null;
    syncAgentsMdPendingUi();
    return null;
  }
  try {
    pendingAgentsMdProposal = JSON.parse(raw);
    syncAgentsMdPendingUi();
    return pendingAgentsMdProposal;
  } catch {
    pendingAgentsMdProposal = null;
    syncAgentsMdPendingUi();
    return null;
  }
}

async function getAgentsTemplate() {
  if (agentsApi.getAgentsMdTemplate) {
    return agentsApi.getAgentsMdTemplate();
  }
  return '';
}

async function ensureAgentsMd(workspacePath) {
  if (!gwState.authed || !workspacePath || getAgentsMdMode() === 'off') return { ensured: false };
  const key = String(workspacePath);
  if (lastAgentsMdEnsurePath === key) {
    return { ensured: true, existed: true };
  }
  lastAgentsMdEnsurePath = key;
  const existing = await readWorkspaceTextFile(AGENTS_MD_REL, 4096, workspacePath);
  if (existing && existing.trim()) {
    return { ensured: true, existed: true };
  }
  const template = await getAgentsTemplate();
  if (!template) return { ensured: false };
  const wr = await writeWorkspaceTextFile(AGENTS_MD_REL, template, workspacePath);
  if (wr && wr.ok !== false) {
    return { ensured: true, created: true };
  }
  return { ensured: false };
}

async function loadAgentsMdRecord(workspacePath) {
  const content = await readWorkspaceTextFile(AGENTS_MD_REL, 96000, workspacePath || undefined);
  const exists = !!(content && content.trim());
  return { content: content || '', exists, relativePath: AGENTS_MD_REL };
}

/**
 * 写入后的提示。**不再有「字数上限/截断」这一档**（那份上限已删除，见 `agents-md.js`）：
 * 现在值得提醒用户的只有两件事 —— 这次覆盖删了内容（原文备份在哪），以及文件已超出
 * 注入预算（超出部分后续轮次进不了上下文，写进去等于白写）。
 */
function maybeWarnAgentsMdSize(meta) {
  if (!meta) return;
  const len = Number(meta.contentLength) || 0;
  const budget = Number(meta.injectBudget) || 0;
  const removedLines = Number(meta.removedLines) || 0;
  const bySection = (meta.removed || []).map((r) => `${r.section} ${r.droppedLines} 行`).join('、');
  if (removedLines > 0 && meta.backupPath) {
    showAgentToast(
      '项目地图已覆盖旧内容',
      `本次改动覆盖/删除了 ${removedLines} 行${bySection ? `（${bySection}）` : ''}；原文已备份到 ${meta.backupPath}`,
      { variant: 'info' }
    );
  }
  if (budget && len > budget) {
    showAgentToast(
      '项目地图已超出注入预算',
      `当前约 ${len.toLocaleString()} 字，注入预算 ${budget.toLocaleString()} 字：超出部分后续轮次不会进上下文。建议合并同主题条目或整段重写。`,
      { variant: 'warn' }
    );
  }
}

function agentsMdSizeMetaFromMerged(merged) {
  return {
    contentLength: merged?.contentLength || String(merged?.content || '').length,
    injectBudget: Number(merged?.injectBudget) || agentsMdInjectBudget(),
    removed: merged?.removed || [],
    removedLines: Number(merged?.removedLines) || 0,
    backupPath: merged?.backupPath || ''
  };
}

/** 注入预算（唯一来源 `agent-limits.agentsMdMaxChars`，经 agent-bundle 投影到 CTX_LIMITS）。 */
function agentsMdInjectBudget() {
  return Number(typeof CTX_LIMITS !== 'undefined' && CTX_LIMITS && CTX_LIMITS.AGENTS_MD_MAX) || 0;
}

async function applyAgentsMdUpdates(content, updates, source) {
  if (agentsApi.applyAgentsMdUpdates) {
    return agentsApi.applyAgentsMdUpdates({ content, updates, source });
  }
  return { content, applied: [], skipped: updates || [] };
}

async function parseMaintainerResponse(text) {
  if (agentsApi.parseAgentsMdMaintainer) {
    return agentsApi.parseAgentsMdMaintainer({ text });
  }
  return { updates: [] };
}

function normalizeAgentsMdUpdates(updates) {
  return (updates || [])
    .map((u) => ({
      section: String(u.section || '').trim(),
      action: String(u.action || 'append').trim() || 'append',
      // anchor 必须透传：merge 靠它定位同主题条目，丢了就会被 Main 判成「缺 anchor」静默跳过。
      anchor: u.anchor ? String(u.anchor).trim() : undefined,
      content: String(u.content || '').trim(),
      confidence: Number(u.confidence)
    }))
    // section 合法性由 Main 的 applySectionUpdates（按文件实际 marker）校验，
    // 这里不再维护第二份白名单，避免与 agents-md.js 漂移。
    .filter((u) => u.section && u.content);
}

async function getCurrentWorkspacePath() {
  if (!agentsApi.getWorkspace) return '';
  try {
    const ws = await agentsApi.getWorkspace();
    return ws && ws.workspacePath ? String(ws.workspacePath) : '';
  } catch {
    return '';
  }
}

async function assertAgentsMdWorkspaceMatch(expectedPath) {
  if (!expectedPath) return;
  const current = await getCurrentWorkspacePath();
  if (current && String(expectedPath) !== current) {
    const err = new Error(
      `工作空间已切换，无法写入原项目的 AGENTS.md。\n当前：${current}\n待采纳：${expectedPath}`
    );
    err.code = 'AGENTS_MD_WORKSPACE_MISMATCH';
    throw err;
  }
}

async function commitAgentsMdContent(content, workspacePath, opts = {}) {
  await assertAgentsMdWorkspaceMatch(workspacePath);
  // 有 `backupPath` = 这次写入会覆盖/删除既有内容（路径由 Main 的 applySectionUpdates 给出，
  // 格式只在 agents-md.js 构造一份）。备份失败就不写：宁可不改，也不能删了内容又没有原文。
  const backupPath = String(opts.backupPath || '').trim();
  if (backupPath && typeof opts.before === 'string' && opts.before.trim()) {
    // 目录要先建：`fs.write_file` 只在本机分支 mkdir，SSH 分支不建父目录 ——
    // 少了这一步，远端工作区第一次覆盖写入会以「备份失败」告终（fail-closed 反而挡住正常写入）。
    // 目录名从 Main 给的备份路径里取（路径格式只在 agents-md.js 构造一份，这里不重写格式）。
    const backupDir = backupPath.replace(/\/[^/]+$/, '');
    try {
      await gatewayCall('fs.mkdir', {
        dirPath: backupDir,
        ...(workspacePath ? { runWorkspaceRoot: String(workspacePath) } : {})
      });
    } catch {
      // 建目录失败不在这里判死：真正的判据是下面备份写成功没有
    }
    const bk = await writeWorkspaceTextFile(backupPath, opts.before, workspacePath);
    if (!bk || bk.ok === false) {
      const err = new Error(`备份原文失败，未写入 AGENTS.md（${(bk && bk.error) || '未知错误'}）`);
      err.code = 'AGENTS_MD_BACKUP_FAILED';
      throw err;
    }
  }
  const wr = await writeWorkspaceTextFile(AGENTS_MD_REL, content, workspacePath);
  if (!wr || wr.ok === false) {
    const err = new Error((wr && wr.error) || '写入 AGENTS.md 失败');
    err.code = 'AGENTS_MD_WRITE_FAILED';
    throw err;
  }
  const meta = await loadAgentsMeta(workspacePath);
  meta.updatedAt = Date.now();
  meta.lastMaintenanceAt = Date.now();
  if (agentsApi.applyAgentsMdUpdates) {
    meta.contentHash = content.slice(0, 16);
  }
  meta.coldStartDone = true;
  await saveAgentsMeta(meta, workspacePath);
  pendingAgentsMdProposal = null;
  await persistPendingAgentsMdProposal(workspacePath);
  syncAgentsMdPendingUi();
}

function syncAgentsMdPendingUi() {
  const btn = $('agents-md-review-pending');
  if (btn) btn.hidden = !pendingAgentsMdProposal;
}

function showAgentsMdPreviewOverlay(proposal) {
  const p = proposal || pendingAgentsMdProposal;
  if (!p) return;
  const overlay = $('agents-md-preview-overlay');
  const beforeEl = $('agents-md-diff-before');
  const afterEl = $('agents-md-diff-after');
  const metaEl = $('agents-md-preview-meta');
  if (!overlay || !beforeEl || !afterEl) return;
  if (typeof window.formatAgentsMdSideBySideDiffHtml === 'function') {
    const diff = window.formatAgentsMdSideBySideDiffHtml(p.before, p.after, { escapeHtml });
    beforeEl.innerHTML = diff.beforeHtml;
    afterEl.innerHTML = diff.afterHtml;
  } else {
    beforeEl.textContent = String(p.before || '').slice(0, 24000);
    afterEl.textContent = String(p.after || '').slice(0, 24000);
  }
  if (metaEl) {
    const src = p.source ? `来源：${p.source}` : '';
    const cnt = Array.isArray(p.updates) ? ` · ${p.updates.length} 条变更` : '';
    const warn = p.sizeMeta || {};
    const removedLines = Number(warn.removedLines) || 0;
    let extra = '';
    if (removedLines > 0) {
      extra = ` · ⚠ 将覆盖/删除 ${removedLines} 行（原文会先备份到 ${warn.backupPath}）`;
    } else if (Number(warn.injectBudget) && Number(warn.contentLength) > Number(warn.injectBudget)) {
      extra = ` · ⚠ 已超出注入预算（${Number(warn.contentLength).toLocaleString()}/${Number(warn.injectBudget).toLocaleString()} 字），超出部分不会进上下文`;
    }
    metaEl.textContent = `${src}${cnt}${extra}`;
  }
  overlay.hidden = false;
}

function hideAgentsMdPreviewOverlay() {
  const overlay = $('agents-md-preview-overlay');
  if (overlay) overlay.hidden = true;
}

async function acceptPendingAgentsMdProposal() {
  if (!pendingAgentsMdProposal) return { ok: false };
  const { after, before, workspacePath, sizeMeta } = pendingAgentsMdProposal;
  try {
    await commitAgentsMdContent(after, workspacePath, {
      before,
      backupPath: sizeMeta && sizeMeta.backupPath
    });
  } catch (err) {
    showAgentToast('项目地图未更新', err.message || String(err), { variant: 'warn' });
    return { ok: false, error: err.message || String(err) };
  }
  maybeWarnAgentsMdSize(sizeMeta);
  hideAgentsMdPreviewOverlay();
  showAgentToast('项目地图已更新', '已写入 .dieyun/AGENTS.md', { variant: 'info' });
  return { ok: true };
}

async function rejectPendingAgentsMdProposal() {
  pendingAgentsMdProposal = null;
  await persistPendingAgentsMdProposal();
  syncAgentsMdPendingUi();
  hideAgentsMdPreviewOverlay();
  return { ok: true };
}

async function queueAgentsMdProposal({ before, after, updates, source, workspacePath, sizeMeta }) {
  pendingAgentsMdProposal = {
    before,
    after,
    updates: updates || [],
    source: source || 'agent',
    workspacePath,
    sizeMeta: sizeMeta || null,
    at: Date.now()
  };
  await persistPendingAgentsMdProposal(workspacePath);
  syncAgentsMdPendingUi();
  showAgentsMdPreviewOverlay(pendingAgentsMdProposal);
}

async function writeAgentsMdDraft(payload) {
  await writeWorkspaceTextFile(
    AGENTS_DRAFT_REL,
    `# AGENTS.md 维护草稿\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`,
    payload && payload.workspacePath
  );
}

/**
 * 统一入口：提议更新 AGENTS.md（工具 / 自动维护 / 冷启动）
 */
async function proposeAgentsMdUpdates(updates, source, workspacePath) {
  const mode = getAgentsMdMode();
  if (mode === 'off') {
    return { ok: false, error: '项目地图维护已关闭（设置 → 电脑权限）' };
  }
  if (!workspacePath) {
    return { ok: false, error: '未绑定工作空间' };
  }
  const normalized = normalizeAgentsMdUpdates(updates);
  if (!normalized.length) {
    return { ok: true, applied: 0, message: '无有效变更' };
  }

  await ensureAgentsMd(workspacePath);
  const rec = await loadAgentsMdRecord(workspacePath);
  const merged = await applyAgentsMdUpdates(rec.content, normalized, source || 'propose');
  const applied = merged.applied || [];
  if (!applied.length) {
    // 原因由 Main 的 applySectionUpdates 给（缺 marker / anchor 未命中 / 置信度低都各有说法），
    // 这里不许再自己编一句「变更已存在或置信度过低」—— 那会把「没有 marker」误诊成「重复了」。
    const why = (merged.skipped || [])[0];
    return {
      ok: true,
      applied: 0,
      skipped: merged.skipped || [],
      message: (why && why.reason) || '变更已存在或置信度过低，已跳过'
    };
  }
  const sizeMeta = agentsMdSizeMetaFromMerged(merged);

  if (mode === 'draft-only') {
    await writeAgentsMdDraft({
      before: rec.content,
      after: merged.content,
      updates: applied,
      source,
      at: new Date().toISOString()
    });
    showAgentToast('项目地图草稿', '已写入 .dieyun/agents-draft.md', { variant: 'info' });
    return {
      ok: true,
      draft: true,
      applied: applied.length,
      message: '已写入草稿 .dieyun/agents-draft.md，未修改 AGENTS.md'
    };
  }

  if (getAgentsMdPreviewEnabled()) {
    await queueAgentsMdProposal({
      before: rec.content,
      after: merged.content,
      updates: applied,
      source,
      workspacePath,
      sizeMeta
    });
    return {
      ok: true,
      pending: true,
      applied: applied.length,
      message: '已打开 Diff 预览，请采纳或放弃'
    };
  }

  try {
    await commitAgentsMdContent(merged.content, workspacePath, {
      before: rec.content,
      backupPath: sizeMeta.backupPath
    });
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
  maybeWarnAgentsMdSize(sizeMeta);
  showAgentToast('项目地图已更新', `AGENTS.md +${applied.length} 条`, { variant: 'info' });
  return { ok: true, applied: applied.length, message: `已更新 AGENTS.md（${applied.length} 条）` };
}

async function coldStartAgentsMd(workspacePath) {
  if (!gwState.authed || !workspacePath || getAgentsMdMode() === 'off') return;
  const meta = await loadAgentsMeta(workspacePath);
  if (meta.coldStartDone) return;
  await ensureAgentsMd(workspacePath);

  const hints = [];
  for (const name of ['package.json', 'README.md', 'pyproject.toml', 'Cargo.toml', 'go.mod']) {
    const text = await readWorkspaceTextFile(name, 12000, workspacePath);
    if (text) hints.push(`【${name}】\n${text.slice(0, 4000)}`);
  }
  try {
    const listing = await gatewayCall('fs.list_dir', {
      dirPath: '.',
      runWorkspaceRoot: workspacePath
    });
    const names = (listing || [])
      .filter((e) => e && e.name && !e.name.startsWith('.'))
      .slice(0, 24)
      .map((e) => (e.isDirectory ? `${e.name}/` : e.name));
    if (names.length) hints.push(`【根目录】\n${names.join('\n')}`);
  } catch {
    // ignore
  }
  if (!hints.length) return;

  const model = getTextModelId(settings);
  const apiConfig = getCustomModelApiConfig();
  if (!model || !apiConfig?.baseUrl) return;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    const llmText = await fetchChatCompletion({
      model,
      apiConfig,
      temperature: 0.2,
      max_tokens: 1600,
      signal: controller.signal,
      messages: [
        {
          role: 'system',
          content:
            '初始化 .dieyun/AGENTS.md。只输出 JSON：{"updates":[{"section":"overview","action":"replace","content":"...","confidence":0.85}]}' +
            'section 可用 overview, structure, commands。不要编造 scripts。'
        },
        { role: 'user', content: hints.join('\n\n').slice(0, 14000) }
      ]
    });
    const parsed = await parseMaintainerResponse(llmText);
    const result = await proposeAgentsMdUpdates(parsed.updates || [], 'cold-start', workspacePath);
    if (result.ok && (result.applied || result.pending || result.draft)) {
      meta.coldStartDone = true;
      meta.updatedAt = Date.now();
      await saveAgentsMeta(meta, workspacePath);
    }
  } catch (err) {
    console.warn('agents-md cold start', err);
  } finally {
    clearTimeout(timeout);
  }
}

function touchAgentsMdForWorkspace(workspacePath) {
  if (!workspacePath) return;
  ensureAgentsMd(workspacePath)
    .then(() => loadPendingAgentsMdProposalFromDisk())
    .then(() => coldStartAgentsMd(workspacePath))
    .catch((err) => console.warn('agents-md touch', err));
}

function setAgentsMdSettingsHint(text) {
  const el = $('agents-md-settings-hint');
  if (!el) return;
  el.textContent = text || '';
  if (text) {
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 2200);
  }
}

/** 维护模式的一句话说明：只讲当前选中项的效果（原来这段讲在设置页正文里） */
const AGENTS_MD_MODE_HINTS = {
  auto: '任务完成或 Agent 提议时直接合并进 .dieyun/AGENTS.md',
  'draft-only': '只写 agents-draft 草稿，不改动 AGENTS.md',
  off: '不再新增条目；已有内容照常读取'
};

function syncAgentsMdModeTabs(mode) {
  document.querySelectorAll('#agents-md-mode-tabs .agents-md-mode-tab').forEach((btn) => {
    const active = btn.dataset.mode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  });
  const hint = $('agents-md-mode-hint');
  if (hint) hint.textContent = AGENTS_MD_MODE_HINTS[mode] || '';
  // 「采纳前看 Diff」只在「自动合并」下有意义：其余模式整行置灰并禁用，
  // 免得开关看着能点、实际上不生效。
  const previewRow = $('agents-md-preview-row');
  if (previewRow) {
    const live = mode === 'auto';
    previewRow.classList.toggle('is-dimmed', !live);
    const box = previewRow.querySelector('input');
    if (box) box.disabled = !live;
  }
}

function initAgentsMdSettingsUI() {
  persistAgentsMdPrefsToMain();
  const modeTabs = document.querySelectorAll('#agents-md-mode-tabs .agents-md-mode-tab');
  const previewEl = $('agents-md-preview');
  const reviewBtn = $('agents-md-review-pending');
  const acceptBtn = $('agents-md-preview-accept');
  const rejectBtn = $('agents-md-preview-reject');

  if (modeTabs.length) {
    syncAgentsMdModeTabs(getAgentsMdMode());
    modeTabs.forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.mode;
        if (!mode || mode === getAgentsMdMode()) return;
        setAgentsMdMode(mode);
        syncAgentsMdModeTabs(mode);
        setAgentsMdSettingsHint('项目地图设置已保存');
      });
    });
  }
  if (previewEl) {
    previewEl.checked = getAgentsMdPreviewEnabled();
    previewEl.addEventListener('change', () => {
      setAgentsMdPreviewEnabled(previewEl.checked);
      setAgentsMdSettingsHint('Diff 预览设置已保存');
    });
  }
  if (reviewBtn) {
    reviewBtn.addEventListener('click', () => {
      if (pendingAgentsMdProposal) showAgentsMdPreviewOverlay();
      else loadPendingAgentsMdProposalFromDisk().then((p) => p && showAgentsMdPreviewOverlay(p));
    });
  }
  if (acceptBtn) {
    acceptBtn.addEventListener('click', () => {
      acceptPendingAgentsMdProposal().catch((err) => console.warn(err));
    });
  }
  if (rejectBtn) {
    rejectBtn.addEventListener('click', () => {
      rejectPendingAgentsMdProposal().catch((err) => console.warn(err));
    });
  }

  loadPendingAgentsMdProposalFromDisk().catch(() => {});
}

/**
 * tool 结果为 pending 时弹对应预览：项目地图（agents_md_propose）走 Diff 预览 / 草稿提示。
 */
function maybeShowProposeToolPreview(name, result) {
  if (!result || result.error || result.ok === false) return;
  if (name === 'agents_md_propose' && result.pending && result.workspacePath) {
    if (typeof loadPendingAgentsMdProposalFromDisk === 'function') {
      void loadPendingAgentsMdProposalFromDisk(result.workspacePath).then((p) => {
        if (p && typeof showAgentsMdPreviewOverlay === 'function') showAgentsMdPreviewOverlay(p);
      });
    }
    return;
  }
  if (name === 'agents_md_propose' && result.draft && typeof showAgentToast === 'function') {
    showAgentToast('项目地图草稿', result.message || '已写入草稿', { variant: 'info' });
    return;
  }
  if (
    name === 'agents_md_propose' &&
    result.applied &&
    !result.pending &&
    !result.draft &&
    typeof showAgentToast === 'function'
  ) {
    showAgentToast('项目地图已更新', result.message || '', { variant: 'info' });
  }
}

window.maybeShowProposeToolPreview = maybeShowProposeToolPreview;
