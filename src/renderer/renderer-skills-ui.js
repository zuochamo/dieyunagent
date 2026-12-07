/* global window, document, $, escapeHtml, gwState, gatewayCall, openSettingsShell, switchSettingsPage, refreshAutomationList, showMcpListView, showAgentToast, getEffectiveInputBudget, CTX_LIMITS, updateSshPanelVisibility, ensureSelectMenu, DieyunToolCatalog */
'use strict';

/**
 * MCP 远端传输协议选项：**键来自单一来源**（`mcp/manage.js#MCP_REMOTE_TRANSPORT_KINDS`，
 * 经 agent-bundle 的 `DieyunToolCatalog` 透出），这里只保留给人看的标签。
 * 以前这张表是手写的，与校验 / 落库各写一份、互不相认（`sse` 就是这样漏掉别名表的）。
 */
const _skillsUiCatalog = typeof DieyunToolCatalog !== 'undefined' ? DieyunToolCatalog : {};
const MCP_REMOTE_TRANSPORT_LABELS = { 'streamable-http': 'Streamable HTTP', sse: 'SSE' };
const MCP_REMOTE_TRANSPORT_OPTIONS = (
  Array.isArray(_skillsUiCatalog.MCP_REMOTE_TRANSPORT_KINDS)
    ? _skillsUiCatalog.MCP_REMOTE_TRANSPORT_KINDS
    : []
).map((key) => ({ key, label: MCP_REMOTE_TRANSPORT_LABELS[key] || key }));
if (!MCP_REMOTE_TRANSPORT_OPTIONS.length) {
  // 空表只有一种原因：agent-bundle 没重建（`npm run build:renderer:dev`）。
  // 说出来，好过让「传输方式」下拉静默变成空的。
  console.error('[dieyun:skills] DieyunToolCatalog.MCP_REMOTE_TRANSPORT_KINDS 缺失：agent-bundle 需要重建');
}

let mcpConfigTransportMenu = null;

function ensureMcpConfigTransportMenu() {
  if (mcpConfigTransportMenu) return mcpConfigTransportMenu;
  mcpConfigTransportMenu = ensureSelectMenu('mcp-config-transport', {
    options: MCP_REMOTE_TRANSPORT_OPTIONS,
    value: 'streamable-http'
  });
  return mcpConfigTransportMenu;
}

function closeSkillDetail() {
  const overlay = $('skill-detail-overlay');
  if (overlay) overlay.hidden = true;
}

function buildMcpFullDescription(server, tools = []) {
  const lines = [];
  lines.push(`来源：${server.builtin ? '预装 MCP' : '用户添加'}`);
  lines.push(`类型：${server.transportKind === 'remote' ? '远程 HTTP/SSE' : '本地 stdio'}`);
  lines.push(`状态：${server.enabled ? '已启用' : '未启用'}`);
  if (server.packageName) {
    lines.push(`包：${server.packageName}${server.packageVersion ? `@${server.packageVersion}` : ''}`);
  }
  if (server.needsConfig) lines.push('配置：待完成 URL / Token / 环境变量');
  lines.push('');
  if (server.transportKind === 'remote') {
    lines.push('连接方式');
    lines.push(`  URL：${server.remoteUrl || '未配置'}`);
    lines.push(`  传输：${server.remoteTransport || 'streamable-http'}`);
    lines.push(`  鉴权 Header：${server.authHeaderName || 'Authorization'}`);
  } else {
    lines.push('启动方式');
    lines.push(`  命令：${server.command || '未配置'}`);
    if (Array.isArray(server.args) && server.args.length) {
      lines.push('  参数：');
      for (const arg of server.args) lines.push(`    ${arg}`);
    }
    const envNames = Array.isArray(server.envHints)
      ? server.envHints.map((def) => (def && def.name) || '').filter(Boolean)
      : server.envHint
        ? [server.envHint]
        : [];
    if (envNames.length) {
      lines.push('');
      lines.push(`环境变量：${envNames.join(' / ')}`);
    }
  }
  if (tools.length) {
    lines.push('');
    lines.push(`已发现工具（${tools.length}）：`);
    for (const tool of tools) {
      const name = tool.toolName || tool.agentName || 'tool';
      const desc = tool.description ? ` — ${tool.description}` : '';
      lines.push(`• ${name}${desc}`);
    }
  } else if (server.enabled && server.configured) {
    lines.push('');
    lines.push('（工具列表尚未缓存；Agent 首次调用时会自动发现。）');
  }
  return lines.join('\n');
}

var mcpConfigServerId = '';
var mcpConfigLastUpdateInfo = null;
var mcpConfigRepairKind = '';

function closeMcpConfigDialog() {
  const overlay = $('mcp-config-overlay');
  if (overlay) overlay.hidden = true;
  document.body.classList.remove('modal-config-open');
  mcpConfigServerId = '';
  mcpConfigLastUpdateInfo = null;
  mcpConfigRepairKind = '';
}

function renderMcpVersionStatus(config, info = null) {
  const section = $('mcp-config-version-section');
  const statusEl = $('mcp-config-version-status');
  const upgradeBtn = $('mcp-config-upgrade');
  const checkBtn = $('mcp-config-check-update');
  const installBtn = $('mcp-config-install-local');
  const repairBtn = $('mcp-config-repair-env');
  if (!section || !statusEl || !upgradeBtn || !checkBtn || !installBtn || !repairBtn) return;

  const packageName = config?.packageName || '';
  const packageVersion = config?.packageVersion || '';
  const supported = !!packageName && config?.transportKind !== 'remote';

  // 离线预装（config.bundled）：包与平台二进制随客户端分发，不存在「本地 npm 安装 / 升级 /
  // 检查更新」这回事。全部隐藏并说明来源 —— 否则内网用户点「安装到本地」必然失败（要联网）。
  if (config?.bundled) {
    section.hidden = false;
    upgradeBtn.hidden = true;
    upgradeBtn.disabled = true;
    installBtn.hidden = true;
    installBtn.disabled = true;
    repairBtn.hidden = true;
    repairBtn.disabled = true;
    mcpConfigRepairKind = '';
    statusEl.textContent = `随客户端预装（离线可用）：${packageName || config.id || 'MCP'}${
      packageVersion ? `@${packageVersion}` : ''
    }`;
    return;
  }

  const canRepairBuildEnv = supported && /code-graph|schema|better-sqlite3|sqlite|native/i.test(packageName);
  section.hidden = !supported;
  upgradeBtn.hidden = true;
  upgradeBtn.disabled = true;
  installBtn.hidden = !supported;
  installBtn.disabled = false;
  mcpConfigRepairKind = canRepairBuildEnv ? 'windows-vctools' : '';
  repairBtn.hidden = !canRepairBuildEnv;
  repairBtn.disabled = !canRepairBuildEnv;
  if (!supported) {
    statusEl.textContent = '';
    mcpConfigRepairKind = '';
    return;
  }

  const installedText = config.packageInstalled
    ? `已安装：${config.packageInstalledVersion || packageVersion || '未知版本'}`
    : '未安装到本地';
  installBtn.textContent = config.packageInstalled ? '重新安装' : '安装到本地';

  if (!info) {
    statusEl.textContent =
      `当前：${packageName}${packageVersion ? `@${packageVersion}` : '（跟随 latest）'} · ${installedText}` +
      (config.packageInstallRoot ? `\n目录：${config.packageInstallRoot}` : '');
    return;
  }
  if (!info.supported) {
    statusEl.textContent = info.message || '该 MCP 暂不支持自动检查版本。';
    return;
  }
  const current = info.currentVersion || packageVersion || 'latest';
  const latest = info.latestVersion || '未知';
  statusEl.textContent =
    `${info.packageName || packageName} 当前 ${current}，最新 ${latest}。${info.message || ''}` +
    `\n${installedText}` +
    (config.packageInstallRoot ? `\n目录：${config.packageInstallRoot}` : '');
  if (info.updateAvailable && info.latestVersion) {
    upgradeBtn.hidden = false;
    upgradeBtn.disabled = false;
    upgradeBtn.textContent = `升级到 ${info.latestVersion}`;
  }
}

function showMcpPackageFailure(result) {
  const statusEl = $('mcp-config-version-status');
  const repairBtn = $('mcp-config-repair-env');
  const message = result?.error || '安装失败';
  const detail = result?.diagnostic ? `\n\n${result.diagnostic}` : '';
  if (statusEl) statusEl.textContent = `${message}${detail}`;
  mcpConfigRepairKind = result?.repairKind || '';
  if (repairBtn) {
    repairBtn.hidden = !mcpConfigRepairKind || mcpConfigRepairKind === 'npm-cache-busy';
    repairBtn.disabled = repairBtn.hidden;
  }
}

async function installMcpPackageForCurrent() {
  if (!mcpConfigServerId || !skillsApi.installMcpPackage) return;
  const btn = $('mcp-config-install-local');
  const statusEl = $('mcp-config-version-status');
  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = '正在安装到本地固定目录…';
  try {
    const result = await skillsApi.installMcpPackage({ id: mcpConfigServerId });
    if (result && result.ok === false) {
      showMcpPackageFailure(result);
      return;
    }
    const config = await skillsApi.getMcpConfig({ id: mcpConfigServerId });
    mcpConfigLastUpdateInfo = null;
    renderMcpVersionStatus(config, null);
    await renderMcpList();
  } catch (err) {
    if (statusEl) statusEl.textContent = `安装失败：${err.message || err}`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function repairMcpEnvForCurrent() {
  if (!mcpConfigRepairKind || !skillsApi.repairMcpEnv) return;
  const btn = $('mcp-config-repair-env');
  const statusEl = $('mcp-config-version-status');
  if (
    !window.confirm(
      '将打开一个命令行窗口安装 Windows C++ 编译环境。这个过程可能较久，也可能需要管理员权限。继续吗？'
    )
  ) {
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const result = await skillsApi.repairMcpEnv({ repairKind: mcpConfigRepairKind });
    if (statusEl) statusEl.textContent = result?.message || '已启动环境修复器。';
  } catch (err) {
    if (statusEl) statusEl.textContent = `启动修复失败：${err.message || err}`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function checkMcpUpdateForCurrent() {
  if (!mcpConfigServerId || !skillsApi.checkMcpUpdate) return;
  const btn = $('mcp-config-check-update');
  const statusEl = $('mcp-config-version-status');
  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = '正在检查更新…';
  try {
    const info = await skillsApi.checkMcpUpdate({ id: mcpConfigServerId });
    mcpConfigLastUpdateInfo = info || null;
    const config = await skillsApi.getMcpConfig({ id: mcpConfigServerId });
    renderMcpVersionStatus(config, info);
  } catch (err) {
    if (statusEl) statusEl.textContent = `检查失败：${err.message || err}`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function upgradeMcpPackageForCurrent() {
  if (!mcpConfigServerId || !skillsApi.upgradeMcpPackage) return;
  const target = mcpConfigLastUpdateInfo?.latestVersion || '';
  if (!target) return;
  if (!window.confirm(`确定升级 MCP 到 ${target}？升级后会重新连接该 MCP。`)) return;
  const btn = $('mcp-config-upgrade');
  const statusEl = $('mcp-config-version-status');
  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = `正在升级到 ${target}…`;
  try {
    const result = await skillsApi.upgradeMcpPackage({ id: mcpConfigServerId, version: target });
    if (result && result.ok === false) {
      showMcpPackageFailure(result);
      return;
    }
    const config = await skillsApi.getMcpConfig({ id: mcpConfigServerId });
    mcpConfigLastUpdateInfo = null;
    renderMcpVersionStatus(config, null);
    await renderMcpList();
  } catch (err) {
    if (statusEl) statusEl.textContent = `升级失败：${err.message || err}`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function openMcpConfigDialog(server, opts) {
  const overlay = $('mcp-config-overlay');
  const titleEl = $('mcp-config-title');
  const descEl = $('mcp-config-desc');
  const remoteFields = $('mcp-config-remote-fields');
  const stdioFields = $('mcp-config-stdio-fields');
  // Agent 发起 request_credential 时带来的一句话说明：显示在弹窗顶部，替代服务自带的 description
  const requestReason = String((opts && opts.reason) || '').trim();
  if (!overlay || !server) return;
  if (!skillsApi.getMcpConfig) {
    window.alert('当前版本未提供 MCP 配置接口');
    return;
  }

  overlay.hidden = false;
  document.body.classList.add('modal-config-open');
  mcpConfigServerId = server.id;
  mcpConfigLastUpdateInfo = null;
  mcpConfigRepairKind = '';
  if (titleEl) titleEl.textContent = server.name || server.id || 'MCP 配置';
  if (descEl) descEl.textContent = '正在加载配置…';

  let config = server;
  try {
    config = await skillsApi.getMcpConfig({ id: server.id });
  } catch (err) {
    if (descEl) descEl.textContent = `加载失败：${err.message || err}`;
    return;
  }

  const isRemote = config.transportKind === 'remote';
  /** 存在但解不开的凭据键（Main 侧凭据库给出），只用于把提示写成"请重新填写" */
  const undecryptable = Array.isArray(config.undecryptable) ? config.undecryptable : [];
  if (descEl) {
    descEl.textContent = requestReason
      ? `Agent 请求你填写凭据：${requestReason}`
      : config.description || (isRemote ? '远程 MCP 服务' : '本地 stdio MCP');
  }
  renderMcpVersionStatus(config, null);
  if (remoteFields) remoteFields.hidden = !isRemote;
  if (stdioFields) stdioFields.hidden = isRemote;

  if (isRemote) {
    $('mcp-config-url') && ($('mcp-config-url').value = config.remoteUrl || '');
    ensureMcpConfigTransportMenu()?.setValue(config.remoteTransport || 'streamable-http');
    $('mcp-config-auth-header') &&
      ($('mcp-config-auth-header').value = config.authHeaderName || 'Authorization');
    $('mcp-config-token') && ($('mcp-config-token').value = '');
    const tokenHint = $('mcp-config-token-hint');
    if (tokenHint) {
      const parts = [];
      if (config.authRequired) parts.push('该服务需要 Token / API Key');
      if (config.hasToken) parts.push('已保存鉴权信息（留空则不修改）');
      if (undecryptable.includes('token')) parts.push('此前保存的 Token 无法解密，请重新填写');
      tokenHint.textContent = parts.join(' · ') || '可选：填写 Bearer Token 或 API Key';
    }
  } else {
    $('mcp-config-command') && ($('mcp-config-command').value = config.command || '');
    $('mcp-config-args') &&
      ($('mcp-config-args').value = (config.args || []).join('\n'));
    renderMcpEnvFields(config);
  }

  const toolsSection = $('mcp-config-tools-section');
  const toolsEl = $('mcp-config-tools');
  if (toolsSection && toolsEl) {
    toolsSection.hidden = true;
    toolsEl.textContent = '';
    if (skillsApi.getMcpRuntimeTools && config.enabled) {
      try {
        const catalog = await skillsApi.getMcpRuntimeTools({ catalogOnly: true });
        const tools = (catalog.tools || []).filter((item) => String(item.serverId) === String(server.id));
        if (tools.length) {
          toolsSection.hidden = false;
          toolsEl.textContent = buildMcpFullDescription({ ...config, ...server }, tools);
        }
      } catch {
        // ignore
      }
    }
  }
}

/**
 * 环境变量区：按服务声明的变量**逐个**渲染输入框。
 * 声明表由 Main 侧规范化后随 config.envHints 下发（唯一来源 src/mcp/env-hints.js）——
 * 早期版本这里是写死的一个 #mcp-config-env，键名由服务端的单个 envHint 决定，
 * 于是「一个服务要传两个变量」（如 mcp-postgres 的单库串 + 多库串）没有出口，只能手改 mcp.json。
 */
function renderMcpEnvFields(config) {
  const list = $('mcp-config-env-list');
  const hintEl = $('mcp-config-env-hint');
  const revealWrap = $('mcp-config-env-reveal-wrap');
  const reveal = $('mcp-config-env-reveal');
  if (!list) return;
  const defs = Array.isArray(config.envHints) ? config.envHints.filter((def) => def && def.name) : [];
  list.innerHTML = '';
  if (reveal) reveal.checked = false;
  if (revealWrap) revealWrap.hidden = !defs.length;
  if (reveal) {
    // 赋值而非 addEventListener：本函数每次打开弹窗都会重跑，用 onchange 天然幂等
    reveal.onchange = () => {
      for (const input of list.querySelectorAll('input[data-env-name]')) {
        input.type = reveal.checked ? 'text' : 'password';
      }
    };
  }
  if (!defs.length) {
    if (hintEl) hintEl.textContent = '无需额外环境变量';
    return;
  }
  defs.forEach((def, index) => {
    const row = document.createElement('label');
    row.className = 'field';
    const labelEl = document.createElement('span');
    labelEl.className = 'field-label';
    labelEl.textContent = def.label ? `${def.name} · ${def.label}` : def.name;
    const input = document.createElement('input');
    input.type = 'password';
    input.id = `mcp-config-env-${index}`;
    input.dataset.envName = def.name;
    input.placeholder = '留空则不修改已保存的值';
    input.spellcheck = false;
    input.autocomplete = 'off';
    const stateEl = document.createElement('span');
    stateEl.className = 'field-hint';
    if (def.undecryptable) {
      stateEl.textContent = `此前保存的 ${def.name} 无法解密，请重新填写`;
    } else if (def.saved) {
      stateEl.textContent = `${def.name} 已就位（留空则不修改）`;
    } else {
      stateEl.textContent = def.hint ? `请填写 ${def.name}：${def.hint}` : `请填写 ${def.name}`;
    }
    row.append(labelEl, input, stateEl);
    list.appendChild(row);
  });
  if (hintEl) {
    const missing = defs.filter((def) => !def.saved).map((def) => def.name);
    if (config.envRequirement === 'any' && defs.length > 1) {
      hintEl.textContent =
        missing.length === defs.length
          ? '以上互为替代，填写任意一个即可'
          : `已就位 ${defs.length - missing.length}/${defs.length} 个；配了多个库时 Agent 调用需带 database 参数`;
    } else if (missing.length) {
      hintEl.textContent = `还需填写：${missing.join('、')}`;
    } else {
      hintEl.textContent = '已全部就位';
    }
  }
}

/** 收集环境变量输入框的值（留空＝不修改已保存的值，故不提交空串） */
function collectMcpEnvValues() {
  const out = {};
  const list = $('mcp-config-env-list');
  if (!list) return out;
  for (const input of list.querySelectorAll('input[data-env-name]')) {
    const name = String(input.dataset.envName || '').trim();
    const value = String(input.value || '');
    if (name && value) out[name] = value;
  }
  return out;
}

async function submitMcpConfig(e) {
  e.preventDefault();
  if (!mcpConfigServerId || !skillsApi.updateMcpConfig) return;
  const saveBtn = $('mcp-config-save');
  if (saveBtn) saveBtn.disabled = true;
  try {
    const config = await skillsApi.getMcpConfig({ id: mcpConfigServerId });
    const payload = { id: mcpConfigServerId };
    if (config.transportKind === 'remote') {
      payload.remoteUrl = ($('mcp-config-url')?.value || '').trim();
      payload.remoteTransport = ensureMcpConfigTransportMenu()?.getValue() || 'streamable-http';
      payload.authHeaderName = ($('mcp-config-auth-header')?.value || 'Authorization').trim();
      const token = $('mcp-config-token')?.value || '';
      if (token) payload.token = token;
    } else {
      const envValues = collectMcpEnvValues();
      if (Object.keys(envValues).length) payload.envValues = envValues;
    }
    await skillsApi.updateMcpConfig(payload);
    closeMcpConfigDialog();
    await renderMcpList();
  } catch (err) {
    window.alert(`保存失败：${err.message || err}`);
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function openSkillDetail(sk) {
  const overlay = $('skill-detail-overlay');
  const titleEl = $('skill-detail-title');
  const bodyEl = $('skill-detail-body');
  if (!overlay || !bodyEl) return;
  overlay.hidden = false;
  if (titleEl) titleEl.textContent = sk.name || '技能详情';
  bodyEl.innerHTML = '<p class="skills-empty">加载中…</p>';
  if (!skillsApi.readSkill || !sk.skillPath) {
    bodyEl.innerHTML = `<p class="skills-empty">无法读取技能文件</p>`;
    return;
  }
  try {
    const data = await skillsApi.readSkill(sk.skillPath);
    const zh = data.descriptionZh || sk.descriptionZh || '';
    const en = data.descriptionEn || sk.descriptionEn || '';
    let intro = '';
    if (zh) intro += `<section class="skill-detail-section"><h3>简介（中文）</h3><p>${escapeHtml(zh)}</p></section>`;
    if (en) {
      intro += `<section class="skill-detail-section"><h3>Description (English)</h3><p class="skill-detail-en">${escapeHtml(en)}</p></section>`;
    } else if (!zh && data.description) {
      intro += `<section class="skill-detail-section"><h3>简介</h3><p>${escapeHtml(data.description)}</p></section>`;
    }
    const bodyMd = data.content ? escapeHtml(data.content) : '';
    const bodyBlock = bodyMd
      ? `<section class="skill-detail-section"><h3>完整说明</h3><p>${bodyMd}</p></section>`
      : '';
    const pathLine = sk.skillPath
      ? `<p class="skill-detail-path"><span class="field-label">路径</span> <code>${escapeHtml(sk.skillPath)}</code></p>`
      : '';
    bodyEl.innerHTML = `${pathLine}${intro}${bodyBlock}`;
  } catch (e) {
    bodyEl.innerHTML = `<p class="skills-empty">加载失败：${escapeHtml(e.message || e)}</p>`;
  }
}

function normSkillPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .toLowerCase();
}

function findSkillInCatalog(created) {
  if (!created) return null;
  const dirNorm = normSkillPath(created.dir);
  const pathNorm = normSkillPath(created.skillPath);
  const key = created.skillKey ? String(created.skillKey) : '';
  return (skillsCatalog.skills || []).find((item) => {
    if (key && (item.id === key || item.id === `builtin:${key}`)) return true;
    if (dirNorm && normSkillPath(item.dir) === dirNorm) return true;
    if (pathNorm && normSkillPath(item.skillPath) === pathNorm) return true;
    return false;
  });
}

async function registerCreatedSkillInUi(created) {
  // 这条通道同时承载「改」与「删」（`agent-home#updateUserSkill` / `deleteUserSkill`）：
  // 它们没有「新建技能」这一步，走下面那条分支会弹一句「技能已创建」——那是错话。
  const updatedDir = created && created.updated ? String(created.updated) : '';
  const deletedDir = created && created.deleted ? String(created.deleted) : '';
  if (updatedDir || deletedDir) {
    await refreshSkillsCatalog();
    renderSkillsList();
    updateSkillsEnabledCount();
    if (typeof showAgentToast === 'function') {
      showAgentToast(updatedDir ? '技能已更新' : '技能已删除', updatedDir || deletedDir, { variant: 'info' });
    }
    return null;
  }
  await refreshSkillsCatalog();
  const sk = findSkillInCatalog(created);
  if (sk) {
    // 新建的技能默认启用：写 Main 的启用状态（唯一权威），界面镜像随之更新
    await setSkillEnabledFlag(sk.id, true);
    skillsCategoryFilter = 'user';
    renderSkillsCategoryTabs();
    renderSkillsList();
    updateSkillsEnabledCount();
    if (typeof showAgentToast === 'function') {
      showAgentToast('技能已创建', `「${sk.name || created.name}」已加入列表并启用`, { variant: 'info' });
    }
  } else if (typeof showAgentToast === 'function') {
    showAgentToast('技能已创建', '请打开「技能 → 技能列表 → 用户添加」查看', { variant: 'info' });
  }
  return sk;
}

async function refreshSkillsCatalog() {
  if (!skillsApi.scanSkills) return;
  const grid = $('skills-grid');
  if (grid) grid.innerHTML = '<div class="skills-empty">扫描中…</div>';
  try {
    skillsCatalog = await skillsApi.scanSkills();
    // `defaultEnabled` 随扫描结果下发，索引要跟着重建；启用状态来自 Main，不再读 localStorage
    resetSkillsByIdIndex();
    await loadSkillsEnabledFromMain();
    renderSkillsCategoryTabs();
    renderSkillsList();
    renderMcpList().catch(() => {});
  } catch (err) {
    if (grid) grid.innerHTML = `<div class="skills-empty">扫描失败：${escapeHtml(err.message || err)}</div>`;
  }
}

function closeSkillCreateDialog() {
  const overlay = $('skill-create-overlay');
  if (overlay) overlay.hidden = true;
}

function openSkillCreateDialog() {
  const overlay = $('skill-create-overlay');
  const form = $('skill-create-form');
  if (!overlay || !form) return;
  form.reset();
  overlay.hidden = false;
  $('skill-create-name')?.focus();
}

async function submitSkillCreate(e) {
  e.preventDefault();
  const name = ($('skill-create-name')?.value || '').trim();
  const description = ($('skill-create-description')?.value || '').trim();
  const content = ($('skill-create-content')?.value || '').trim();
  if (!name || !description) {
    window.alert('请填写名称与简介');
    return;
  }
  if (!skillsApi.createSkill) {
    window.alert('当前版本未提供技能创建接口');
    return;
  }
  const submitBtn = $('skill-create-submit');
  if (submitBtn) submitBtn.disabled = true;
  try {
    const created = await skillsApi.createSkill({ name, description, content });
    closeSkillCreateDialog();
    await registerCreatedSkillInUi(created);
    window.alert(`技能已创建：${created.skillPath || created.dir}`);
  } catch (err) {
    window.alert(`创建失败：${err.message || err}`);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

function closeMcpAddDialog() {
  const overlay = $('mcp-add-overlay');
  if (overlay) overlay.hidden = true;
}

function openMcpAddDialog() {
  const overlay = $('mcp-add-overlay');
  const form = $('mcp-add-form');
  if (!overlay || !form) return;
  form.reset();
  overlay.hidden = false;
  $('mcp-add-id')?.focus();
}

function parseMcpArgsText(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function submitMcpAdd(e) {
  e.preventDefault();
  const id = ($('mcp-add-id')?.value || '').trim();
  const name = ($('mcp-add-name')?.value || '').trim();
  const description = ($('mcp-add-description')?.value || '').trim();
  const command = ($('mcp-add-command')?.value || '').trim();
  const args = parseMcpArgsText($('mcp-add-args')?.value || '');
  if (!id || !name || !command) {
    window.alert('请填写 ID、名称与启动命令');
    return;
  }
  if (!skillsApi.addMcpServer) {
    window.alert('当前版本未提供 MCP 添加接口');
    return;
  }
  const submitBtn = $('mcp-add-submit');
  if (submitBtn) submitBtn.disabled = true;
  try {
    await skillsApi.addMcpServer({ id, name, description, command, args });
    closeMcpAddDialog();
    await renderMcpList();
    window.alert(`MCP「${name}」已添加，请在列表中启用。`);
  } catch (err) {
    window.alert(`添加失败：${err.message || err}`);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function deleteMcpItem(server) {
  const label = server.name || server.id;
  const builtinHint = server.builtin !== false ? '\n（预装 MCP 将从列表隐藏，不会删除安装文件）' : '';
  if (!window.confirm(`确定删除 MCP「${label}」？${builtinHint}`)) {
    return;
  }
  if (!skillsApi.deleteMcpServer) {
    window.alert('当前版本未提供 MCP 删除接口');
    return;
  }
  try {
    await skillsApi.deleteMcpServer({ id: server.id });
    await renderMcpList();
  } catch (err) {
    window.alert(`删除失败：${err.message || err}`);
  }
}

/**
 * 「MCP 凭据文件坏了」的显式提示。
 *
 * `mcp-secrets.json` 解析不出来时，之前的表现是「静默当空」：列表里每个服务都像没配过，
 * 用户照着再填一次，保存就把整份文件重写成只剩这一条 —— 其余服务的 token 与环境变量
 * 一起消失，而且没有任何提示。所以这里必须把损坏摆到列表上方，并给一个显式的
 * 「备份并重建」（坏文件改名保留，可能还能人工救回；重建后按空态重新填写）。
 *
 * 与 SSH 面板同一个语义，两处文案各自贴合场景，判定都来自 `secret-store` 的 health。
 */
async function refreshMcpCredentialsWarning() {
  const box = $('mcp-credentials-warning');
  const text = $('mcp-credentials-warning-text');
  if (!box || !skillsApi.mcpCredentialsHealth) return;
  let health = null;
  try {
    health = await skillsApi.mcpCredentialsHealth();
  } catch {
    health = null;
  }
  const corrupt = !!(health && health.corrupt);
  box.hidden = !corrupt;
  if (!corrupt) return;
  if (text) {
    text.textContent =
      'MCP 凭据文件无法解析，已保存的 Token / 环境变量现在读不出来（保存会被拦截，避免覆盖）。' +
      '请点「备份并重建」后重新填写：坏文件会改名保留，可以人工找回。';
  }
}

/** 备份坏掉的 mcp-secrets.json 并按空态重建，然后刷新列表与提示。 */
async function resetMcpCredentialsStore() {
  if (!skillsApi.mcpCredentialsReset) return;
  if (!window.confirm('把无法解析的凭据文件改名备份，并按空态重建？重建后需要重新填写 Token / 环境变量。')) {
    return;
  }
  try {
    const result = await skillsApi.mcpCredentialsReset();
    showAgentToast(
      '凭据文件已重建',
      result && result.moved
        ? `原文件已备份为 ${result.backupPath}，请重新填写 Token / 环境变量`
        : '凭据文件本来就不存在，已按空态重建',
      { variant: 'info' }
    );
  } catch (err) {
    showAgentToast('重建失败', (err && err.message) || String(err), { variant: 'error' });
  }
  await refreshMcpCredentialsWarning();
  await renderMcpList();
}

async function renderMcpList() {
  const grid = $('skills-mcp-grid');
  if (!grid) return;
  if (!skillsApi.listMcpServers) {
    grid.innerHTML = '<div class="skills-empty">当前版本未提供 MCP 管理接口</div>';
    updateGridPagination('mcp', 0, 0, 0);
    return;
  }
  // 先亮出「凭据文件坏了」：这种状态下列表看起来像「一个都没配过」，用户照着再填一次，
  // 保存就会把整份 mcp-secrets.json 重写成只剩这一条。
  refreshMcpCredentialsWarning().catch(() => {});
  if (!mcpServersCache.length) {
    grid.innerHTML = '<div class="skills-empty">加载中…</div>';
  }
  try {
    const servers = await skillsApi.listMcpServers();
    mcpServersCache = Array.isArray(servers) ? servers : [];
    renderMcpCategoryTabs();
    if (!mcpServersCache.length) {
      grid.innerHTML = '<div class="skills-empty">暂无 MCP 服务，点击上方「添加」创建</div>';
      updateGridPagination('mcp', 0, 0, 0);
      return;
    }
    const visible = getFilteredMcpServers();
    if (!visible.length) {
      const hint = mcpSearchQuery.trim()
        ? '没有匹配的 MCP，请调整搜索或分类'
        : '当前分类下暂无 MCP';
      grid.innerHTML = `<div class="skills-empty">${escapeHtml(hint)}</div>`;
      updateGridPagination('mcp', 0, 0, 0);
      return;
    }
    const pageCount = Math.max(1, Math.ceil(visible.length / SKILLS_PAGE_SIZE));
    if (mcpPageIndex >= pageCount) mcpPageIndex = pageCount - 1;
    if (mcpPageIndex < 0) mcpPageIndex = 0;
    const slice = visible.slice(
      mcpPageIndex * SKILLS_PAGE_SIZE,
      mcpPageIndex * SKILLS_PAGE_SIZE + SKILLS_PAGE_SIZE
    );
    grid.innerHTML = '';
    for (const server of slice) {
      const needsConfig = !!server.needsConfig;
      const isRemote = server.transportKind === 'remote';
      const hintText = needsConfig
        ? '待配置 — 点击填写 URL / Token'
        : isRemote
          ? '远程 MCP — 点击查看配置'
          : '点击查看配置';
      const tile = document.createElement('article');
      tile.className = `skill-tile mcp-tile${server.enabled ? ' enabled' : ''}${needsConfig ? ' mcp-pending' : ''}`;
      tile.setAttribute('role', 'button');
      tile.tabIndex = 0;
      tile.title = hintText;
      tile.innerHTML = `
        <div class="skill-tile-head">
          <div class="skill-tile-title">${escapeHtml(server.name || server.id)}</div>
          ${needsConfig ? '<span class="skill-tile-tag mcp-pending-tag">待配置</span>' : isRemote ? '<span class="skill-tile-tag">远程</span>' : ''}
        </div>
        <p class="skill-tile-desc">${escapeHtml(server.description || '暂无简介')}</p>
        <p class="skill-tile-hint">${escapeHtml(hintText)}</p>
        <div class="skill-tile-foot">
          <label>
            <input type="checkbox" ${server.enabled ? 'checked' : ''} ${needsConfig ? 'disabled' : ''} />
            <span>${server.enabled ? '已启用' : needsConfig ? '待配置' : '启用'}</span>
          </label>
          <button type="button" class="skill-tile-delete" title="删除 MCP">删除</button>
        </div>`;
      const cb = tile.querySelector('input[type="checkbox"]');
      cb.addEventListener('change', async (e) => {
        e.stopPropagation();
        if (needsConfig) {
          cb.checked = false;
          openMcpConfigDialog(server).catch((err) => window.alert(err.message || String(err)));
          return;
        }
        cb.disabled = true;
        try {
          await skillsApi.setMcpEnabled({ id: server.id, enabled: cb.checked });
          await renderMcpList();
        } catch (err) {
          cb.disabled = false;
          cb.checked = !cb.checked;
          window.alert(`MCP 设置失败：${err.message || err}`);
        }
      });
      tile.querySelector('.skill-tile-foot')?.addEventListener('click', (e) => {
        e.stopPropagation();
      });
      tile.querySelector('.skill-tile-delete')?.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteMcpItem(server).catch(() => {});
      });
      const openConfig = () =>
        openMcpConfigDialog(server).catch((err) => window.alert(err.message || String(err)));
      tile.addEventListener('click', openConfig);
      tile.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openConfig();
        }
      });
      grid.appendChild(tile);
    }
    updateGridPagination('mcp', mcpPageIndex, pageCount, visible.length);
  } catch (err) {
    grid.innerHTML = `<div class="skills-empty">加载失败：${escapeHtml(err.message || err)}</div>`;
    updateGridPagination('mcp', 0, 0, 0);
  }
}

/**
 * 技能索引块 / MCP 块的唯一实现在 Main：`src/agent/system-prompt-prep.js`
 * （`fetchSkillsBlock` / `formatMcpPromptBlock`，由 agentPrepSystemPrompt 组装）。
 * Renderer 侧此前有两份逐字重复且**已无调用点**的实现（buildSkillsPrompt / buildMcpPrompt，
 * 含辅助 agentToolsIncludeCompactMcp）—— 已删除，避免文案漂移。
 */
function updateWorkspaceLabel(ws) {
  const el = $('composer-workspace');
  if (typeof window !== 'undefined') {
    // 标签永远描述「视图正在显示的那个会话」；`ws.sessionId` 由按会话刷新的调用方显式给
    // （见 composer#refreshSessionWorkspaceUi）。视图路径与会话 id 必须成对落，
    // 否则切会话的瞬间会被当成「新会话的工作空间就是旧的视图路径」。
    const labelSessionId =
      ws && ws.sessionId
        ? String(ws.sessionId)
        : typeof currentSessionId !== 'undefined' && currentSessionId
          ? String(currentSessionId)
          : '';
    window.rememberActiveViewSessionWorkspace(
      labelSessionId,
      ws && ws.workspacePath ? String(ws.workspacePath) : null,
      ws && ws.kind ? String(ws.kind) : null
    );
  }
  if (typeof updateSshPanelVisibility === 'function') {
    updateSshPanelVisibility(ws);
  }
  if (!el) return;
  const display = ws && (ws.displayPath || ws.workspacePath) ? ws.displayPath || ws.workspacePath : null;
  if (display) {
    el.textContent = String(display);
    el.title = ws.workspacePath || display;
    el.classList.toggle('composer-workspace-ssh', ws.kind === 'ssh');
    el.classList.toggle('composer-workspace-disconnected', ws.kind === 'ssh' && !ws.sshConnected);
  } else {
    // 会话本身没绑定工作空间时，文件工具写的是「本机 agent 的默认工作空间」：桌面端就是
    // `~/.dieyun/workspace`，无窗口模式下由启动参数 / 环境文件决定 —— 所以由环境先把事实放在
    // `window.appDefaultWorkspacePath`（见 src/headless/desktop-ui.js 的 preload 替身），
    // 这里不再硬编码一个在服务器上不成立的路径。
    const defaultWsPath =
      (typeof window !== 'undefined' && window.appDefaultWorkspacePath) || '~/.dieyun/workspace';
    // 这一格和模型 id / 思考档位同属「技术面」，固定不翻译；只显示路径本身，
    // 不前缀 `Default` —— 与绑定工作空间时显示路径的形状保持一致。
    el.textContent = defaultWsPath;
    el.title = `No workspace selected; file tools write to ${defaultWsPath} by default`;
    el.classList.remove('composer-workspace-ssh', 'composer-workspace-disconnected');
  }
  if (typeof touchAgentsMdForWorkspace === 'function' && ws && ws.workspacePath) {
    touchAgentsMdForWorkspace(ws.workspacePath);
  }
}

async function initWorkspaceUI() {
  if (!skillsApi.getWorkspace) return;
  try {
    const ws = await skillsApi.getWorkspace();
    updateWorkspaceLabel(ws);
  } catch {
    // ignore
  }
}

function initSkillsUI() {
  refreshSkillsCatalog();
  if (skillsApi.onSkillsChanged) {
    skillsApi.onSkillsChanged((detail) => {
      registerCreatedSkillInUi(detail).catch(() => refreshSkillsCatalog());
    });
  }

  bindGridPagination(
    'skills',
    () => skillsPageIndex,
    (v) => {
      skillsPageIndex = v;
    },
    () => renderSkillsList()
  );

  const skillDetailClose = $('skill-detail-close');
  if (skillDetailClose) skillDetailClose.addEventListener('click', closeSkillDetail);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const skillDetail = $('skill-detail-overlay');
    if (skillDetail && !skillDetail.hidden) closeSkillDetail();
    const mcpConfig = $('mcp-config-overlay');
    if (mcpConfig && !mcpConfig.hidden) closeMcpConfigDialog();
  });

  $('skill-add-btn')?.addEventListener('click', openSkillCreateDialog);
  $('skill-create-close')?.addEventListener('click', closeSkillCreateDialog);
  $('skill-create-cancel')?.addEventListener('click', closeSkillCreateDialog);
  $('skill-create-form')?.addEventListener('submit', (e) => {
    submitSkillCreate(e).catch(() => {});
  });

  $('mcp-add-btn')?.addEventListener('click', openMcpAddDialog);
  $('mcp-add-close')?.addEventListener('click', closeMcpAddDialog);
  $('mcp-add-cancel')?.addEventListener('click', closeMcpAddDialog);
  $('mcp-add-form')?.addEventListener('submit', (e) => {
    submitMcpAdd(e).catch(() => {});
  });

  $('mcp-config-close')?.addEventListener('click', closeMcpConfigDialog);
  $('mcp-config-cancel')?.addEventListener('click', closeMcpConfigDialog);
  $('mcp-config-form')?.addEventListener('submit', (e) => {
    submitMcpConfig(e).catch(() => {});
  });
  $('mcp-config-install-local')?.addEventListener('click', () => {
    installMcpPackageForCurrent().catch(() => {});
  });
  $('mcp-config-repair-env')?.addEventListener('click', () => {
    repairMcpEnvForCurrent().catch(() => {});
  });
  $('mcp-config-check-update')?.addEventListener('click', () => {
    checkMcpUpdateForCurrent().catch(() => {});
  });
  $('mcp-credentials-warning-reset')?.addEventListener('click', () => {
    resetMcpCredentialsStore().catch(() => {});
  });

  // 模型申请一项能力（**唯一通道**，payload.kind 决定落到哪个界面）：
  // - `mcpCredential`：打开该 MCP 服务的配置弹窗，由人亲手填 Key（复用同一个弹窗：token /
  //   环境变量、加密保存、保存后重挂会话）；
  // - 其余（osControl / camera / desktopCamera / …）：打开对应设置页并高亮要开的开关。
  // 页面/控件 id 都由 Main 的 `capability-index` 给（唯一来源），这里只按描述符导航，不认能力名。
  if (skillsApi && typeof skillsApi.onCapabilityRequest === 'function') {
    skillsApi.onCapabilityRequest((payload) => {
      const kind = String((payload && payload.kind) || '');
      const reason = String((payload && payload.reason) || '');
      if (kind === 'mcpCredential') {
        const id = String((payload && (payload.serverId || payload.id)) || '').trim();
        if (!id) return;
        openMcpConfigDialog({ id, name: payload.name || id }, { reason }).catch(() => {});
        return;
      }
      const page = String((payload && payload.page) || '').trim();
      const anchor = String((payload && payload.anchor) || '').trim();
      if (page && typeof openSettingsShell === 'function' && typeof switchSettingsPage === 'function') {
        openSettingsShell();
        switchSettingsPage(page);
      }
      if (anchor) {
        // 等一帧让设置页真正显示出来：对隐藏元素 scrollIntoView 不会生效
        setTimeout(() => {
          const el = document.getElementById(anchor);
          if (el && typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          }
        }, 120);
      }
      const how = String((payload && payload.howToEnable) || (payload && payload.label) || '').trim();
      if (how && typeof showAgentToast === 'function') {
        showAgentToast('Agent 申请一项能力', reason ? `${how}（${reason}）` : how, { variant: 'info' });
      }
    });
  }
  $('mcp-config-upgrade')?.addEventListener('click', () => {
    upgradeMcpPackageForCurrent().catch(() => {});
  });

  bindGridSearchInput(
    'mcp-search',
    () => mcpSearchQuery,
    (v) => {
      mcpSearchQuery = v;
    },
    () => mcpPageIndex,
    (v) => {
      mcpPageIndex = v;
    },
    () => renderMcpList().catch(() => {})
  );
  bindGridPagination(
    'mcp',
    () => mcpPageIndex,
    (v) => {
      mcpPageIndex = v;
    },
    () => renderMcpList().catch(() => {})
  );

  bindGridSearchInput(
    'skills-search',
    () => skillsSearchQuery,
    (v) => {
      skillsSearchQuery = v;
    },
    () => skillsPageIndex,
    (v) => {
      skillsPageIndex = v;
    },
    () => renderSkillsList()
  );

  initWorkspaceUI().catch(() => {});
}

window.renderGridCategoryTabs = renderGridCategoryTabs;
window.updateGridPagination = updateGridPagination;
window.bindGridSearchInput = bindGridSearchInput;
window.bindGridPagination = bindGridPagination;
window.AUTOMATION_TAXONOMY = AUTOMATION_TAXONOMY;
window.SKILLS_GRID_PAGE_SIZE = SKILLS_PAGE_SIZE;
window.openMcpConfigDialog = openMcpConfigDialog;
window.renderMcpList = renderMcpList;
window.registerCreatedSkillInUi = registerCreatedSkillInUi;
window.refreshSkillsCatalog = refreshSkillsCatalog;
