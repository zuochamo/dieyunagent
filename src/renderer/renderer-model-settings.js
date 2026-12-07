/* global window, document, $, fetch, escapeHtml, openModelSettingsModal, renderComposerModelLists, renderComposerThinkingMenu, updateComposerThinkingTriggerLabel, renderSuppliersList, updateComposerModelTriggerLabel, refreshContextProgress, resetCompactionInstances, refreshComposerBuiltinModels, clearBuiltinModelsCache, migrateLegacyBuiltinEnabledToSuppliers, showAgentToast, mountSelectMenu, ensureSelectMenu, gatewayCall, currentSessionId, uiText, setSettingsLayerCloser */
'use strict';

function applyModelRuntimePreset(presetId) {
  const getter =
    typeof window !== 'undefined' && typeof window.getModelRuntimePresetById === 'function'
      ? window.getModelRuntimePresetById
      : null;
  const preset = getter ? getter(presetId) : null;
  if (!preset || !preset.values) {
    const e = new Error(`未知编码参数模板：${presetId}`);
    e.code = 'MODEL_RUNTIME_PRESET_UNKNOWN';
    throw e;
  }
  const tierId = normalizeContextTierId(presetId);
  if (typeof resetRuntimeValuesForTier === 'function') {
    resetRuntimeValuesForTier(tierId);
  }
  return setModelRuntimeValues({ ...preset.values }, { tierId, editing: true });
}

function applyFormValues(s) {
  if (cfg.baseUrl) cfg.baseUrl.value = s.baseUrl;
  if (cfg.apiKey) cfg.apiKey.value = s.apiKey;
  if (cfg.textModel) cfg.textModel.value = getTextModelId(s);
  if (cfg.system) cfg.system.value = s.system;
  if (typeof syncTtsAutoReadControl === 'function') syncTtsAutoReadControl(s);
}

var settings = loadSettings();
if (typeof migrateGlobalSettingsToDefaultTier === 'function') {
  migrateGlobalSettingsToDefaultTier(settings);
}
if (typeof getRuntimeValuesForTier === 'function') {
  const defaultRuntime = getRuntimeValuesForTier('default');
  settings = normalizeSettings({
    ...settings,
    temperature: defaultRuntime.temperature,
    contextWindow: defaultRuntime.contextWindow,
    maxOutputTokens: defaultRuntime.maxOutputTokens,
    maxTokens: defaultRuntime.maxOutputTokens,
    contextReserveTokens: defaultRuntime.contextReserveTokens,
    compactionTriggerRatio: defaultRuntime.compactionTriggerRatio,
    agentToolCallLimit: defaultRuntime.agentToolCallLimit,
    agentMaxRounds: defaultRuntime.agentMaxRounds
  });
}
applyFormValues(settings);

async function bootstrapModelSettingsFromDisk() {
  const hydrated = await hydrateModelSettingsFromMain();
  if (hydrated) {
    applyFormValues(settings);
    if (typeof renderDefinedModelsList === 'function') renderDefinedModelsList();
    if (typeof renderEmbeddingModelsList === 'function') renderEmbeddingModelsList();
    if (typeof renderSuppliersList === 'function') renderSuppliersList();
    if (typeof renderComposerModelLists === 'function') renderComposerModelLists();
    if (typeof refreshBuiltinModelsAfterSettingsChange === 'function') {
      refreshBuiltinModelsAfterSettingsChange();
    }
    // 磁盘上的声明可能比本地镜像新（另一窗口 / 手改 / headless 写过）：
    // `settings` 刚被整体替换，思考档位控件的显隐必须按新数据重算，
    // 否则升级首启时「该出现的控件不出现」，要切一次模型才恢复。
    if (typeof updateComposerThinkingTriggerLabel === 'function') updateComposerThinkingTriggerLabel();
    if (typeof renderComposerThinkingMenu === 'function') renderComposerThinkingMenu();
  }
  await syncModelSettingsToMain();
}
void bootstrapModelSettingsFromDisk();

$('settings-form').addEventListener('submit', (e) => {
  e.preventDefault();
  settings = normalizeSettings({
    ...settings,
    system: cfg.system?.value ?? settings.system
  });
  saveSettings(settings);
  applyFormValues(settings);
  renderDefinedModelsList();
  renderEmbeddingModelsList();
  renderSuppliersList();
  renderComposerModelLists();
  updateComposerModelTriggerLabel();
  refreshContextProgress();
  const saveHint = $('save-hint');
  if (saveHint) {
    saveHint.textContent = '已保存 ✓';
    saveHint.classList.add('show');
    setTimeout(() => saveHint.classList.remove('show'), 1600);
  }
});

var editingDefinedModelId = null;
var editingEmbeddingModelId = null;
var editingSupplierId = null;
var supplierEditorModels = [];
var supplierEditorEnabledModels = {};
var supplierEditorModelModalities = {};
var supplierEditorContextTier = 'default';
var supplierEditorContextTierByModel = {};
/**
 * 每个模型的「吃不吃思考档位」声明（模型 id → 'supported' / 'unsupported'）。
 * 声明存进供应商的 `thinkingSupportByModel`（按模型 id，重新检测模型也不会丢），
 * 输入区据此决定显不显示思考档位（见 `src/agent/thinking-effort.js`）。
 */
var supplierEditorThinkingByModel = {};
/**
 * 供应商编辑器的「世代」：每次打开 / 关闭自增。
 * 思考档位检测要发 6 个请求（几秒到十几秒），期间用户完全可能关掉编辑器去开另一个供应商 ——
 * 迟到的结果必须**丢弃**，否则会写进别人的草稿。
 */
var supplierEditorGeneration = 0;
/** 「添加/编辑模型」表单里当前这个模型的思考档位声明。 */
var definedModelEditorThinkingSupport = '';
/**
 * 模型编辑器的「世代」：每次打开 / 关闭自增。
 * 为什么不能只比 `editingDefinedModelId`：新增模型时它是 `null`，
 * 「关闭 → 再点添加」还是 `null` —— 迟到的旧结果会正好落进新表单。
 */
var definedModelEditorGeneration = 0;

/** 检测结果 → 一句人话（三个来源同一个说法：设置页两处 + 之后回看）。 */
function describeThinkingSupport(res) {
  const support = res && res.support;
  const reason = String((res && res.reason) || '').trim();
  const label =
    support === 'supported'
      ? '支持思考档位'
      : support === 'unsupported'
        ? '不支持（这个参数被模型忽略）'
        : '判不了';
  return reason ? `${label}：${reason}` : label;
}

function thinkingSupportShortLabel(support) {
  if (support === 'supported') return '思考：支持';
  if (support === 'unsupported') return '思考：不支持';
  return '检测思考';
}

/**
 * 检测一个模型的思考档位（`model.detect_thinking`：Main 拿一道推理题，none / high 各发 3 遍比对思考 token）。
 *
 * 为什么按钮而不是自动：这是一次真实推理请求（每个模型两次），且结论依赖上游是否
 * 回 `completion_tokens_details.reasoning_tokens` —— 只能按需点，不能开箱偷偷跑。
 */
async function detectThinkingFor(params) {
  return gatewayCall('model.detect_thinking', {
    // 两处调用方字段名不同：供应商行给 modelId，模型编辑器里的配置对象叫 name —— 都认
    model: params.model || params.name,
    baseUrl: params.baseUrl,
    apiKey: params.apiKey,
    headers: params.headers,
    userAgent: params.userAgent,
    sessionId: currentSessionId
  });
}

/** Context 档位下拉的选项：档位集合是运行时配置（window.MODEL_RUNTIME_PRESETS），故由 JS 生成。 */
function populateContextTierMenu(menu, value, { includeInherit = false, includeAutoInfer = false } = {}) {
  if (!menu) return;
  const items = [];
  if (includeAutoInfer) items.push({ key: '', label: '自动推断（按模型名）' });
  if (includeInherit) items.push({ key: '', label: '继承供应商默认' });
  const presets =
    typeof window !== 'undefined' && window.MODEL_RUNTIME_PRESETS ? window.MODEL_RUNTIME_PRESETS : [];
  for (const preset of presets) {
    items.push({ key: preset.id, label: preset.label, title: preset.hint || '' });
  }
  menu.setOptions(items);
  // 与原生 <select> 一致：值不在选项里（档位已下架等）时归零到「自动/继承」项
  const wanted = value || (includeInherit || includeAutoInfer ? '' : 'default');
  const known = items.some((it) => it.key === wanted);
  menu.setValue(known ? wanted : '');
}

let supplierEditorContextTierMenu = null;
let definedModelEditorContextTierMenu = null;

function ensureSupplierEditorContextTierMenu() {
  if (supplierEditorContextTierMenu) return supplierEditorContextTierMenu;
  supplierEditorContextTierMenu = ensureSelectMenu('supplier-editor-context-tier');
  return supplierEditorContextTierMenu;
}

function ensureDefinedModelEditorContextTierMenu() {
  if (definedModelEditorContextTierMenu) return definedModelEditorContextTierMenu;
  definedModelEditorContextTierMenu = ensureSelectMenu('defined-model-editor-context-tier');
  return definedModelEditorContextTierMenu;
}

function formatContextTierLabel(tierId) {
  const id = normalizeContextTierId(tierId, '');
  if (!id) return '自动推断';
  const preset = (window.MODEL_RUNTIME_PRESETS || []).find((p) => p.id === id);
  return preset?.label || id;
}

function getSupplierEditorModelContextTier(modelId) {
  const id = String(modelId || '');
  const tier = supplierEditorContextTierByModel[id];
  return tier ? normalizeContextTierId(tier) : '';
}

function setSupplierEditorModelContextTier(modelId, tierId) {
  const id = String(modelId || '');
  if (!id) return;
  const normalized = String(tierId || '').trim();
  if (!normalized) {
    delete supplierEditorContextTierByModel[id];
  } else {
    supplierEditorContextTierByModel[id] = normalizeContextTierId(normalized);
  }
}

/**
 * 编辑器里某行模型的模态：已声明用声明值，**未声明（刚检测到 / 新加的行）默认「全模态」**。
 *
 * 兜底不能直接用 `normalizeModalitySetting` 的 text：那一处兜底读的是历史设置
 * （与 Main 侧同判据，纯文本模型被当能识图会 400）。这里是「新建」场景，
 * 默认给全模态，用户加完模型不用再逐个点标签。
 */
function editorModelModality(declaredValue) {
  const mc = window.ModelCapabilities;
  if (declaredValue) return mc?.normalizeModalitySetting(declaredValue) || 'text';
  return mc?.DEFAULT_MODALITY || 'vision';
}

function getSupplierEditorModelModality(modelId) {
  const id = String(modelId || '');
  return editorModelModality(supplierEditorModelModalities[id]);
}

function setSupplierEditorModelModality(modelId, modality) {
  const id = String(modelId || '');
  if (!id) return;
  supplierEditorModelModalities[id] =
    window.ModelCapabilities?.normalizeModalitySetting(modality) || 'text';
  renderSupplierEditorModelList();
}

function renderSupplierModelModalityTags(modelId) {
  const wrap = document.createElement('div');
  wrap.className = 'supplier-editor-model-modality';
  wrap.setAttribute('role', 'radiogroup');
  wrap.setAttribute('aria-label', `${modelId} 模型类型`);
  const current = getSupplierEditorModelModality(modelId);
  const mc = window.ModelCapabilities;
  const options = mc?.MODALITY_OPTIONS || ['text', 'vision', 'speech', 'tts'];
  for (const kind of options) {
    // 标签文案唯一来源：ModelCapabilities.MODALITY_LABELS（别在这里再写一份三元表达式）
    const label = mc?.MODALITY_LABELS?.[kind]?.label || kind;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'model-modality-tag supplier-model-modality-tag';
    btn.dataset.modality = kind;
    btn.dataset.modelId = modelId;
    btn.textContent = label;
    const on = current === kind;
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.classList.toggle('is-active', on);
    btn.addEventListener('click', () => setSupplierEditorModelModality(modelId, kind));
    wrap.appendChild(btn);
  }
  return wrap;
}

function maskSecret(value) {
  const s = String(value || '');
  if (!s) return '未填写';
  if (s.length <= 8) return '********';
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

function updateSettingsFromModelLists() {
  settings = normalizeSettings(settings);
  applyFormValues(settings);
  saveSettings(settings);
  renderComposerModelLists();
  updateComposerModelTriggerLabel();
  // 思考档位控件的显隐取决于「这个模型声明了支持没有」：保存完必须立刻重算，
  // 否则用户刚检测完、点保存回到输入区，控件还是旧状态（要切一次模型才出现）。
  if (typeof updateComposerThinkingTriggerLabel === 'function') updateComposerThinkingTriggerLabel();
  if (typeof renderComposerThinkingMenu === 'function') renderComposerThinkingMenu();
}

/**
 * 「自动朗读新回复」开关的显示状态。
 *
 * 没有「语音合成」模型时置灰 —— 打开一个永远不会生效的开关比不显示更糟，
 * 且只有在点不动的时候才需要一行文案解释原因；能正常朗读时不占多余说明。
 * 判据与朗读按钮同源（`ModelCapabilities.pickTtsModel`）。
 */
function syncTtsAutoReadControl(s) {
  const input = $('tts-auto-read');
  if (!input) return;
  const src = s && typeof s === 'object' ? s : settings;
  const hasTts = !!window.ModelCapabilities?.pickTtsModel?.(src);
  input.checked = src.ttsAutoRead === true;
  input.disabled = !hasTts;
  const hint = $('tts-auto-read-hint');
  if (hint) {
    hint.hidden = hasTts;
    hint.textContent = hasTts
      ? ''
      : uiText(
          'tts_auto_read_hint_off',
          '目前没有「语音合成」类型的模型：先在「自定义模型」里把模型类型改成「语音合成」，这里才能启用。'
        );
  }
}

function getDefinedModelEditorModality() {
  const active = document.querySelector('#defined-model-editor-modality-tags .model-modality-tag[aria-pressed="true"]');
  const value = active?.dataset?.modality;
  return window.ModelCapabilities?.normalizeModalitySetting(value) || 'text';
}

function setDefinedModelEditorModality(value) {
  const setting = window.ModelCapabilities?.normalizeModalitySetting(value) || 'text';
  document.querySelectorAll('#defined-model-editor-modality-tags .model-modality-tag').forEach((btn) => {
    const on = btn.dataset.modality === setting;
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.classList.toggle('is-active', on);
  });
  // 音色只对「语音合成」有意义；转写/文本/全模态模型上留着只会被误填
  const voiceField = $('defined-model-editor-voice-field');
  if (voiceField) voiceField.hidden = setting !== 'tts';
}

function renderDefinedModelModalityBadge(model) {
  const mc = window.ModelCapabilities;
  if (!mc) return '<span class="model-modality-badge text">—</span>';
  const info = mc.describeCustomModelModality(model);
  const cls = ['vision', 'speech', 'tts'].includes(info.kind) ? info.kind : 'text';
  return `<span class="model-modality-badge ${cls}" title="${escapeHtml(info.label)}">${escapeHtml(info.short)}</span>`;
}

function renderDefinedModelsList() {
  const list = $('defined-model-list');
  if (!list) return;
  list.innerHTML = '';
  const models = settings.customModels || [];
  if (!models.length) {
    list.innerHTML = '<div class="defined-model-empty">暂无模型，请点击「添加」。</div>';
    return;
  }
  for (const m of models) {
    const row = document.createElement('div');
    row.className = 'defined-model-row';
    row.innerHTML = `
      <span class="defined-model-value defined-model-name">${escapeHtml(m.name)}</span>
      <span class="defined-model-value">${escapeHtml(m.baseUrl || '-')}</span>
      <span class="defined-model-value">${escapeHtml(maskSecret(m.apiKey))}</span>
      <span class="defined-model-value">${renderDefinedModelModalityBadge(m)}</span>
      <span class="defined-model-value">${escapeHtml(formatContextTierLabel(m.contextTier))}</span>
      <span class="defined-model-value"><button type="button" class="ghost-btn" data-edit-defined="${escapeHtml(m.id)}">编辑</button></span>
    `;
    list.appendChild(row);
  }
  list.querySelectorAll('[data-edit-defined]').forEach((btn) => {
    btn.addEventListener('click', () => openDefinedModelEditor(btn.dataset.editDefined));
  });
}

function renderEmbeddingModelsList() {
  const list = $('embedding-model-list');
  if (!list) return;
  list.innerHTML = '';
  const models = settings.embeddingModels || [];
  for (const m of models) {
    const row = document.createElement('div');
    row.className = 'embedding-model-row';
    const status = m.active ? '当前' : '未启用';
    row.innerHTML = `
      <span class="defined-model-value defined-model-name">${escapeHtml(m.name)}</span>
      <span class="defined-model-value">${escapeHtml(m.baseUrl || '-')}</span>
      <span class="defined-model-value">${escapeHtml(maskSecret(m.apiKey))}</span>
      <span class="defined-model-value">${escapeHtml(String(m.dimensions || DEFAULTS.embeddingDimensions))}</span>
      <span class="defined-model-value">${status}</span>
      <span class="defined-model-value"><button type="button" class="ghost-btn" data-edit-embedding="${escapeHtml(m.id)}">编辑</button></span>
    `;
    list.appendChild(row);
  }
  if (!models.some((m) => m.active)) {
    const hint = document.createElement('div');
    hint.className = 'defined-model-empty';
    hint.textContent = models.length
      ? '当前没有任何向量模型处于启用状态：语义检索关闭，召回只用关键词匹配。点「编辑」勾选「设为当前向量模型」即可启用。'
      : '未配置向量模型：语义检索关闭，召回只用关键词匹配。添加一个外部向量模型（OpenAI 兼容 /embeddings 端点）即可启用。';
    list.appendChild(hint);
  }
  list.querySelectorAll('[data-edit-embedding]').forEach((btn) => {
    btn.addEventListener('click', () => openEmbeddingModelEditor(btn.dataset.editEmbedding));
  });
}

function renderSuppliersList() {
  const list = $('supplier-list');
  if (!list) return;
  list.innerHTML = '';
  const suppliers = settings.modelSuppliers || [];
  if (!suppliers.length) {
    list.innerHTML = '<div class="defined-model-empty">暂无供应商，请点击「添加」。</div>';
    return;
  }
  for (const s of suppliers) {
    const row = document.createElement('div');
    row.className = 'defined-model-row supplier-model-row';
    const enabledCount = countSupplierEnabledModels(s);
    const modalitySummary = window.ModelCapabilities?.supplierModalitySummary?.(s) || '';
    const countLabel =
      enabledCount < 0
        ? '全部'
        : modalitySummary
          ? `${enabledCount} 个 · ${modalitySummary}`
          : `${enabledCount} 个`;
    row.innerHTML = `
      <span class="defined-model-value defined-model-name">${escapeHtml(supplierDisplayName(s))}</span>
      <span class="defined-model-value">${escapeHtml(s.baseUrl || '-')}</span>
      <span class="defined-model-value">${escapeHtml(maskSecret(s.apiKey))}</span>
      <span class="defined-model-value">${escapeHtml(countLabel)}</span>
      <span class="defined-model-value"><button type="button" class="ghost-btn" data-edit-supplier="${escapeHtml(s.id)}">编辑</button></span>
    `;
    list.appendChild(row);
  }
  list.querySelectorAll('[data-edit-supplier]').forEach((btn) => {
    btn.addEventListener('click', () => openSupplierEditor(btn.dataset.editSupplier));
  });
}

function setSupplierEditorDetectStatus(text, ok) {
  const el = $('supplier-editor-detect-status');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('ok', ok === true);
  el.classList.toggle('warn', ok === false);
}

function setSupplierEditorDetecting(on) {
  const detecting = !!on;
  const btn = $('supplier-editor-detect');
  const status = $('supplier-editor-detect-status');
  const section = document.querySelector('.supplier-editor-models-section');
  const list = $('supplier-editor-models-list');
  if (btn) {
    if (!btn.dataset.idleLabel) btn.dataset.idleLabel = btn.textContent.trim() || '检测模型';
    btn.disabled = detecting;
    btn.classList.toggle('is-detecting', detecting);
    btn.setAttribute('aria-busy', detecting ? 'true' : 'false');
    btn.textContent = detecting ? '检测中…' : btn.dataset.idleLabel;
  }
  if (status) status.classList.toggle('is-detecting', detecting);
  if (section) {
    section.classList.toggle('is-detecting', detecting);
    section.setAttribute('aria-busy', detecting ? 'true' : 'false');
  }
  if (list) list.classList.toggle('is-detecting', detecting);
}

function renderSupplierEditorModelList() {
  const list = $('supplier-editor-models-list');
  if (!list) return;
  list.innerHTML = '';
  if (!supplierEditorModels.length) {
    list.innerHTML = '<div class="supplier-editor-models-empty">尚未检测模型</div>';
    return;
  }
  for (const m of supplierEditorModels) {
    const modelId = String(m.id || '');
    if (!modelId) continue;
    const on = supplierEditorEnabledModels[modelId] !== false;
    const row = document.createElement('div');
    row.className = `supplier-editor-model-row${on ? '' : ' disabled'}`;
    const name = document.createElement('span');
    name.className = 'supplier-editor-model-name';
    name.textContent = modelId;
    const modality = renderSupplierModelModalityTags(modelId);
    // 每行一个档位下拉：wrap 动态创建，实例随行一起被移除后自动回收
    const tierWrap = document.createElement('div');
    tierWrap.className = 'context-tier-select supplier-model-tier-select';
    const tierMenu = mountSelectMenu({
      wrap: tierWrap,
      title: 'Context 档位',
      ariaLabel: `Context 档位：${modelId}`,
      onPick: (tierId) => setSupplierEditorModelContextTier(modelId, tierId)
    });
    populateContextTierMenu(tierMenu, getSupplierEditorModelContextTier(modelId), { includeInherit: true });
    const label = document.createElement('label');
    label.className = 'toggle-switch';
    label.title = on ? '已启用' : '已关闭';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = on;
    input.addEventListener('change', () => {
      supplierEditorEnabledModels[modelId] = input.checked;
      row.classList.toggle('disabled', !input.checked);
      label.title = input.checked ? '已启用' : '已关闭';
    });
    const track = document.createElement('span');
    track.className = 'toggle-switch-track';
    label.appendChild(input);
    label.appendChild(track);
    // 思考档位：每个模型一行声明（点一次发两次极小请求，见 detectSupplierModelThinking）
    const thinkBtn = document.createElement('button');
    thinkBtn.type = 'button';
    thinkBtn.className = 'ghost-btn supplier-model-think-btn';
    const support = supplierEditorThinkingByModel[modelId] || '';
    thinkBtn.textContent = thinkingSupportShortLabel(support);
    thinkBtn.title =
      support === 'supported'
        ? '已检测：支持思考档位（输入区会出现 Default / Off / Low / Medium / High）。点一下重新检测。'
        : support === 'unsupported'
          ? '已检测：不支持（这个模型忽略 reasoning_effort），输入区不会出现思考档位。点一下重新检测。'
          : '检测这个模型吃不吃 reasoning_effort：拿一道需要推理的题，用「关思考 / 努力思考」各发几遍小请求（约 5–15 秒）。点「检测模型」时会自动把每个模型都测一遍。';
    thinkBtn.dataset.thinkingSupport = support;
    thinkBtn.addEventListener('click', () => {
      detectSupplierModelThinking(modelId, thinkBtn).catch(() => {});
    });
    row.appendChild(name);
    row.appendChild(modality);
    row.appendChild(tierWrap);
    row.appendChild(thinkBtn);
    row.appendChild(label);
    list.appendChild(row);
  }
}

/**
 * 检测某个供应商模型的思考档位：结果只写进编辑器的草稿（点「保存」才落盘）。
 * 端点 / key / 请求头都取当前编辑器里的值 —— 刚改完地址就能立刻测。
 */
async function detectSupplierModelThinking(modelId, btn) {
  const { baseUrl, apiKey, userAgent, headers } = collectSupplierEditorConfig();
  if (!baseUrl) {
    setSupplierEditorDetectStatus('请先填写接口地址，再检测思考档位', false);
    return;
  }
  const gen = supplierEditorGeneration;
  const prevText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '检测中…';
  }
  try {
    const res = await detectThinkingFor({ model: modelId, baseUrl, apiKey, userAgent, headers });
    // 编辑器已被关掉 / 换成另一个供应商：这条迟到的结果只能丢弃
    if (gen !== supplierEditorGeneration) return;
    const support =
      res && res.support === 'supported'
        ? 'supported'
        : res && res.support === 'unsupported'
          ? 'unsupported'
          : '';
    if (support) supplierEditorThinkingByModel[modelId] = support;
    else delete supplierEditorThinkingByModel[modelId];
    setSupplierEditorDetectStatus(
      `${modelId}：${describeThinkingSupport(res)}`,
      support === 'supported'
    );
    renderSupplierEditorModelList();
  } catch (err) {
    if (gen !== supplierEditorGeneration) return;
    setSupplierEditorDetectStatus(`思考档位检测失败：${err && err.message ? err.message : err}`, false);
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }
}

/**
 * llm-request 模块（经 dist/agent-bundle.js 注册为 window.LlmRequest）。
 *
 * 取不到时**绝不抛错**：设置页必须始终能打开与保存。
 * 否则一旦 bundle 未随源码更新（例如应用没重启），一个 undefined 就会让
 * 「保存」整条链路中断——表现为点了没反应，且看不出任何原因。
 */
function llmRequestApi() {
  return (typeof window !== 'undefined' && window.LlmRequest) || null;
}

/** 降级解析（仅 llm-request 不可用时使用；规则与其一致：每行 `名称: 值`） */
function parseHeaderLinesFallback(text) {
  const out = {};
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) continue;
    out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return out;
}

function normalizeHeadersLoose(input) {
  const api = llmRequestApi();
  if (api && typeof api.normalizeConfiguredHeaders === 'function') {
    return api.normalizeConfiguredHeaders(input);
  }
  if (typeof input === 'string') return parseHeaderLinesFallback(input);
  if (input && typeof input === 'object') return { ...input };
  return {};
}

/**
 * 自定义请求头在「存储（对象）」与「编辑（多行文本）」之间转换。
 * 解析 / 归一化统一委托 llm-request，避免设置页与运行时各有一套规则
 * （那正是「测试通过但真实请求 400」的来源）。
 */
function headersToEditorText(headers) {
  const obj = normalizeHeadersLoose(headers);
  return Object.entries(obj)
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n');
}

function readHeadersFromEditor(id) {
  const el = $(id);
  if (!el) return {};
  return normalizeHeadersLoose(el.value);
}

/**
 * 保存前的校验版读取：文本框有内容却解析不出任何头，说明写法有误
 * （最常见是漏了冒号与值，例如只写 `x-opencode-session`）。
 *
 * 这时返回 error 让保存停下并提示，而不是静默丢弃用户输入 ——
 * 静默丢弃的体验就是「我填了、点了保存、再打开就没了」。
 */
function readHeadersFromEditorChecked(id) {
  const el = $(id);
  if (!el) return { headers: {} };
  if (!String(el.value || '').trim()) return { headers: {} };
  const headers = readHeadersFromEditor(id);
  if (!Object.keys(headers).length) {
    return {
      headers: {},
      error: '自定义请求头格式无法识别：每行需形如「名称: 值」，例如 x-opencode-session: {{sessionId}}'
    };
  }
  return { headers };
}

/**
 * 探针请求（拉模型列表 / 探测可用性）没有会话语义，但部分网关必须先看到会话头
 * 才会响应。这里用固定标识把占位符渲染掉，保证「检测」与「真实使用」同一套头。
 */
function renderProbeHeaders(headers, modelName) {
  const api = llmRequestApi();
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    const rendered =
      api && typeof api.renderHeaderTemplate === 'function'
        ? api.renderHeaderTemplate(value, { sessionId: 'probe', model: modelName || '' })
        : String(value == null ? '' : value).trim();
    if (rendered) out[name] = rendered;
  }
  return out;
}

function collectSupplierEditorConfig() {
  return {
    name: $('supplier-editor-name').value.trim(),
    baseUrl: $('supplier-editor-base-url').value.trim(),
    apiKey: $('supplier-editor-api-key').value.trim(),
    userAgent: ($('supplier-editor-user-agent')?.value || '').trim(),
    headers: readHeadersFromEditor('supplier-editor-headers')
  };
}

async function detectSupplierModelsForEditor() {
  const gen = supplierEditorGeneration;
  const cfg = collectSupplierEditorConfig();
  if (!cfg.baseUrl) {
    setSupplierEditorDetectStatus('请先填写接口地址', false);
    return;
  }
  if (!modelSettingsApi.fetchBuiltinModels) {
    setSupplierEditorDetectStatus('当前环境不支持模型检测', false);
    return;
  }
  setSupplierEditorDetecting(true);
  setSupplierEditorDetectStatus('正在检测…');
  try {
    const res = await modelSettingsApi.fetchBuiltinModels({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      userAgent: cfg.userAgent,
      headers: renderProbeHeaders(cfg.headers, cfg.name),
      validate: true
    });
    // 拉列表期间用户可能关掉编辑器去开另一个供应商：迟到的结果一律丢弃
    // （否则 A 的模型列表会被写进 B 的草稿）
    if (gen !== supplierEditorGeneration) return;
    if (!res || !res.ok) {
      throw new Error((res && res.error) || '拉取失败');
    }
    supplierEditorModels = res.models || [];
    const prev = { ...supplierEditorEnabledModels };
    const prevModalities = { ...supplierEditorModelModalities };
    const prevTiers = { ...supplierEditorContextTierByModel };
    supplierEditorEnabledModels = {};
    supplierEditorModelModalities = {};
    supplierEditorContextTierByModel = {};
    for (const m of supplierEditorModels) {
      const id = String(m.id || '');
      if (!id) continue;
      supplierEditorEnabledModels[id] = prev[id] !== undefined ? prev[id] !== false : true;
      supplierEditorModelModalities[id] = editorModelModality(prevModalities[id]);
      if (prevTiers[id]) {
        supplierEditorContextTierByModel[id] = normalizeContextTierId(prevTiers[id]);
      }
    }
    const removed = res.removed || 0;
    let msg = `检测到 ${supplierEditorModels.length} 个可用模型`;
    if (removed > 0) msg += `（剔除 ${removed} 个不可用）`;
    // 重新拉列表后，已下架模型的思考档位声明要一起清掉：
    // 留着会在保存时写进配置（幽灵条目），统计「几个支持」也会算错。
    const liveIds = new Set(
      supplierEditorModels.map((m) => String((m && m.id) || '')).filter(Boolean)
    );
    for (const modelId of Object.keys(supplierEditorThinkingByModel)) {
      if (!liveIds.has(modelId)) delete supplierEditorThinkingByModel[modelId];
    }
    setSupplierEditorDetectStatus(msg, true);
    renderSupplierEditorModelList();
    // 列表一出来就把每个模型的「吃不吃思考档位」自动测一遍（用户不用一个个点）。
    // 单独 try：思考档位这一步整体失败，不该把刚拉到的模型列表一起清空。
    try {
      await autoDetectSupplierThinking(cfg, gen);
    } catch {
      // ignore
    }
  } catch (err) {
    if (gen !== supplierEditorGeneration) return;
    supplierEditorModels = [];
    supplierEditorEnabledModels = {};
    supplierEditorModelModalities = {};
    renderSupplierEditorModelList();
    setSupplierEditorDetectStatus(`检测失败：${err.message || err}`, false);
  } finally {
    if (gen === supplierEditorGeneration) setSupplierEditorDetecting(false);
  }
}

/** 语音转写 / 合成没有 chat 端点语义：拿 chat 请求去测只会 400，直接跳过。 */
function isNonChatModalityForThinking(modality) {
  const m = String(modality || '').trim();
  return m === 'speech' || m === 'tts';
}

/** 自动检测最多测这么多个模型：模型多到几十个时，一次拉完就是几百个请求。 */
const THINKING_AUTO_DETECT_MAX = 12;

/**
 * 「检测模型」之后**自动**测一遍思考档位（每个模型一次 `model.detect_thinking`）。
 *
 * 为什么跟着检测模型一起做：模型列表是批量刷出来的，让用户再逐个点「检测思考」不现实。
 * 边界：
 *  - 只测 chat 类模型（语音转写 / 合成跳过）；
 *  - 最多 `THINKING_AUTO_DETECT_MAX` 个，多出来的留给行上的按钮（一个模型 6 个请求，几十个就是几百个）；
 *  - 并发 2 个模型（每个模型内部 6 个请求已并行，再多容易撞网关限流）；
 *  - 单个模型失败不影响其它，最后统一报一句「几个失败，可点行上的按钮重试」；
 *  - 结果只写进编辑器草稿：**点「保存」才落盘**（状态栏会提醒）。
 */
async function autoDetectSupplierThinking(cfg, gen) {
  const targets = supplierEditorModels
    .map((m) => String(m.id || ''))
    .filter(Boolean)
    .filter((id) => !isNonChatModalityForThinking(getSupplierEditorModelModality(id)));
  if (!targets.length) return;
  const stale = () => gen !== supplierEditorGeneration;
  const batch = targets.slice(0, THINKING_AUTO_DETECT_MAX);
  const skipped = targets.length - batch.length;
  const total = batch.length;
  let done = 0;
  let failed = 0;
  const progress = () => {
    if (stale()) return;
    setSupplierEditorDetectStatus(`正在检测思考档位 ${done}/${total}…`);
  };
  progress();
  let cursor = 0;
  const worker = async () => {
    while (cursor < batch.length && !stale()) {
      const modelId = batch[cursor];
      cursor += 1;
      try {
        const res = await detectThinkingFor({
          model: modelId,
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          userAgent: cfg.userAgent,
          headers: renderProbeHeaders(cfg.headers, modelId)
        });
        // 编辑器已关掉 / 换了一个供应商：迟到结果丢弃，写进去就是别人的草稿
        if (stale()) return;
        const support =
          res && res.support === 'supported'
            ? 'supported'
            : res && res.support === 'unsupported'
              ? 'unsupported'
              : '';
        if (support) supplierEditorThinkingByModel[modelId] = support;
        else delete supplierEditorThinkingByModel[modelId];
      } catch {
        // 单个模型失败（限流 / 超时 / 该模型不支持 chat）不该让整批停
        failed += 1;
      }
      done += 1;
      if (stale()) return;
      renderSupplierEditorModelList();
      progress();
    }
  };
  const lanes = Math.min(2, batch.length);
  await Promise.all(Array.from({ length: lanes }, () => worker()));
  if (stale()) return;
  // 统计只数本批测的模型（旧条目已在重拉列表时清掉，这里再兜一层）
  const supported = batch.filter((id) => supplierEditorThinkingByModel[id] === 'supported').length;
  const failNote = failed ? `，${failed} 个没测出来（可点行上的按钮重试）` : '';
  const skipNote = skipped ? `；还有 ${skipped} 个未测（点行上的按钮单独测）` : '';
  setSupplierEditorDetectStatus(
    `检测完成：${total} 个模型，${supported} 个支持思考档位${failNote}${skipNote}（点「保存」才会记住）`,
    true
  );
}

function openSupplierEditor(id) {
  supplierEditorGeneration += 1;
  setSupplierEditorDetecting(false);
  editingSupplierId = id || null;
  supplierEditorModels = [];
  supplierEditorEnabledModels = {};
  supplierEditorModelModalities = {};
  supplierEditorContextTier = 'default';
  supplierEditorContextTierByModel = {};
  supplierEditorThinkingByModel = {};
  const supplier = (settings.modelSuppliers || []).find((s) => s.id === id) || {
    name: '',
    baseUrl: '',
    apiKey: '',
    contextTier: 'default',
    enabledModels: {},
    modelModalities: {},
    contextTierByModel: {}
  };
  $('supplier-editor-title').textContent = id ? '编辑供应商' : '添加供应商';
  $('supplier-editor-name').value = supplier.name || '';
  $('supplier-editor-base-url').value = supplier.baseUrl || '';
  $('supplier-editor-api-key').value = supplier.apiKey || '';
  $('supplier-editor-user-agent').value = supplier.userAgent || '';
  $('supplier-editor-headers').value = headersToEditorText(supplier.headers);
  $('supplier-editor-delete').hidden = !id;
  supplierEditorEnabledModels = { ...(supplier.enabledModels || {}) };
  supplierEditorModelModalities = { ...(supplier.modelModalities || {}) };
  supplierEditorContextTier = normalizeContextTierId(supplier.contextTier);
  supplierEditorContextTierByModel = { ...(supplier.contextTierByModel || {}) };
  supplierEditorThinkingByModel = { ...(supplier.thinkingSupportByModel || {}) };
  populateContextTierMenu(ensureSupplierEditorContextTierMenu(), supplierEditorContextTier);
  const savedIds = Object.keys(supplierEditorEnabledModels);
  supplierEditorModels = savedIds.map((modelId) => ({ id: modelId }));
  setSupplierEditorDetectStatus(
    savedIds.length
      ? `已载入 ${savedIds.length} 个已保存模型；需要刷新时再点「检测模型」。`
      : '尚未检测。可点「检测模型」拉取列表。'
  );
  renderSupplierEditorModelList();
  setModelEditorLayer('builtin', true);
}

function closeSupplierEditor() {
  supplierEditorGeneration += 1;
  setSupplierEditorDetecting(false);
  setModelEditorLayer('builtin', false);
  editingSupplierId = null;
  supplierEditorModels = [];
  supplierEditorEnabledModels = {};
  supplierEditorModelModalities = {};
  supplierEditorContextTier = 'default';
  supplierEditorContextTierByModel = {};
  supplierEditorThinkingByModel = {};
}

function saveSupplierFromEditor() {
  const { name, baseUrl, apiKey, userAgent } = collectSupplierEditorConfig();
  // 必填校验自己做：编辑层不是 <form>（外层 `#settings-form` 占了那个位置），没有原生提交拦截
  if (!baseUrl) {
    setSupplierEditorDetectStatus('接口地址必填', false);
    return;
  }
  // 格式写错时停下并提示，而不是静默丢弃用户刚填的内容
  const checkedHeaders = readHeadersFromEditorChecked('supplier-editor-headers');
  if (checkedHeaders.error) {
    setSupplierEditorDetectStatus(checkedHeaders.error, false);
    return;
  }
  const headers = checkedHeaders.headers;
  const contextTier = normalizeContextTierId(
    ensureSupplierEditorContextTierMenu()?.getValue() || supplierEditorContextTier
  );
  const enabledModels = {};
  const modelModalities = {};
  const contextTierByModel = {};
  const thinkingSupportByModel = {};
  for (const m of supplierEditorModels) {
    const modelId = String(m.id || '');
    if (!modelId) continue;
    enabledModels[modelId] = supplierEditorEnabledModels[modelId] !== false;
    modelModalities[modelId] = getSupplierEditorModelModality(modelId);
    const perTier = getSupplierEditorModelContextTier(modelId);
    if (perTier) contextTierByModel[modelId] = perTier;
    const support = supplierEditorThinkingByModel[modelId];
    if (support) thinkingSupportByModel[modelId] = support;
  }
  for (const [modelId, enabled] of Object.entries(supplierEditorEnabledModels)) {
    if (!(modelId in enabledModels)) {
      enabledModels[modelId] = enabled !== false;
      modelModalities[modelId] = getSupplierEditorModelModality(modelId);
      const perTier = getSupplierEditorModelContextTier(modelId);
      if (perTier) contextTierByModel[modelId] = perTier;
      const support = supplierEditorThinkingByModel[modelId];
      if (support) thinkingSupportByModel[modelId] = support;
    }
  }
  const suppliers = [...(settings.modelSuppliers || [])];
  const idx = suppliers.findIndex((s) => s.id === editingSupplierId);
  const next = {
    id: editingSupplierId || `supplier-${Date.now()}`,
    name,
    baseUrl,
    apiKey,
    contextTier,
    enabledModels,
    modelModalities,
    contextTierByModel,
    thinkingSupportByModel
  };
  // 请求修饰字段按需落盘：未配置时保持配置干净，不写空对象
  if (userAgent) next.userAgent = userAgent;
  if (Object.keys(headers || {}).length) next.headers = headers;
  if (idx >= 0) suppliers[idx] = next;
  else suppliers.push(next);
  settings = normalizeSettings({ ...settings, modelSuppliers: suppliers });
  updateSettingsFromModelLists();
  renderSuppliersList();
  closeSupplierEditor();
}

function deleteSupplierFromEditor() {
  if (!editingSupplierId) return;
  const suppliers = (settings.modelSuppliers || []).filter((s) => s.id !== editingSupplierId);
  settings = normalizeSettings({ ...settings, modelSuppliers: suppliers });
  updateSettingsFromModelLists();
  renderSuppliersList();
  closeSupplierEditor();
}

function initSupplierEditor() {
  const addBtn = $('supplier-add');
  if (addBtn) addBtn.addEventListener('click', () => openSupplierEditor());
  const deleteBtn = $('supplier-editor-delete');
  const detectBtn = $('supplier-editor-detect');
  const saveBtn = $('supplier-editor-save');
  if (deleteBtn) deleteBtn.addEventListener('click', deleteSupplierFromEditor);
  if (detectBtn) {
    detectBtn.addEventListener('click', () => {
      detectSupplierModelsForEditor().catch(() => {});
    });
  }
  if (saveBtn) saveBtn.addEventListener('click', () => saveSupplierFromEditor());
  renderSuppliersList();
}

function openDefinedModelEditor(id) {
  definedModelEditorGeneration += 1;
  editingDefinedModelId = id || null;
  const model = settings.customModels.find((m) => m.id === id) || {
    name: '',
    baseUrl: settings.baseUrl || '',
    apiKey: '',
    // 新加的模型默认「全模态」（ModelCapabilities.DEFAULT_MODALITY），不是文本
    modalitySetting: window.ModelCapabilities?.DEFAULT_MODALITY || 'vision',
    contextTier: ''
  };
  $('defined-model-editor-title').textContent = id ? '编辑模型' : '添加模型';
  $('defined-model-editor-name').value = model.name || '';
  $('defined-model-editor-base-url').value = model.baseUrl || '';
  $('defined-model-editor-api-key').value = model.apiKey || '';
  $('defined-model-editor-user-agent').value = model.userAgent || '';
  $('defined-model-editor-headers').value = headersToEditorText(model.headers);
  const voiceInput = $('defined-model-editor-voice');
  if (voiceInput) voiceInput.value = model.voice || '';
  const windowInput = $('defined-model-editor-context-window');
  if (windowInput) windowInput.value = model.contextWindow ? String(model.contextWindow) : '';
  populateContextTierMenu(ensureDefinedModelEditorContextTierMenu(), model.contextTier || '', {
    includeAutoInfer: true
  });
  const modalitySetting =
    window.ModelCapabilities?.normalizeModalitySetting(model.modalitySetting, model.kind) || 'text';
  setDefinedModelEditorModality(modalitySetting);
  definedModelEditorThinkingSupport = String(model.thinkingSupport || '').trim();
  setDefinedModelThinkingStatus(
    definedModelEditorThinkingSupport
      ? thinkingSupportShortLabel(definedModelEditorThinkingSupport)
      : '未检测（点「测试」会一并检测）',
    definedModelEditorThinkingSupport === 'supported'
  );
  $('defined-model-editor-delete').hidden = !id;
  setDefinedModelTestStatus('');
  setModelEditorLayer('defined', true);
}

function setDefinedModelThinkingStatus(text, ok) {
  const el = $('defined-model-editor-thinking-status');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('ok', ok === true);
  el.classList.toggle('warn', ok === false);
}

/**
 * 「添加/编辑模型」表单里的思考档位检测：用表单里当前填的地址 / key 现测，
 * 结果先只写进草稿（`definedModelEditorThinkingSupport`），点保存才落盘。
 */
async function detectDefinedModelThinking() {
  const cfg = collectDefinedModelEditorConfig();
  if (!cfg.name || !cfg.baseUrl) {
    setDefinedModelThinkingStatus('请先填写模型名称和接口地址', false);
    return;
  }
  if (cfg.modalitySetting === 'speech' || cfg.modalitySetting === 'tts') {
    setDefinedModelThinkingStatus('语音转写 / 合成模型没有 chat 端点，检测不了思考档位', false);
    return;
  }
  setDefinedModelThinkingStatus('检测中…（约 5–15 秒）');
  const ownerGen = definedModelEditorGeneration;
  try {
    const res = await detectThinkingFor({
      model: cfg.name,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      userAgent: cfg.userAgent,
      headers: renderProbeHeaders(cfg.headers, cfg.name)
    });
    // 检测要几秒：期间用户可能已经关掉表单、去编辑另一个模型 —— 迟到结果不能写进别人的草稿
    if (ownerGen !== definedModelEditorGeneration) return;
    const support =
      res && res.support === 'supported'
        ? 'supported'
        : res && res.support === 'unsupported'
          ? 'unsupported'
          : '';
    definedModelEditorThinkingSupport = support;
    setDefinedModelThinkingStatus(describeThinkingSupport(res), support === 'supported');
  } catch (err) {
    if (ownerGen !== definedModelEditorGeneration) return;
    setDefinedModelThinkingStatus(
      `检测失败：${err && err.message ? err.message : err}`,
      false
    );
  }
}

/**
 * 模型设置三页（定义模型 / 向量索引 / 供应商）共用一套「两层」结构：
 * 列表层 `settings-list-layer` 与新增/编辑层 `settings-editor-layer`，**一次只放一层出来**。
 * 两者同屏会让人分不清「这是列表还是正在填的表」。
 *
 * 返回上一层的唯一入口是标题栏那个箭头（`settings-back`，在最小化左边）：
 * 它只在某一页的编辑层打开时出现，点它就把那一层收回去。
 */
const MODEL_EDITOR_LAYERS = {
  defined: { list: 'defined-model-list-layer', editor: 'defined-model-editor-layer' },
  embedding: { list: 'embedding-model-list-layer', editor: 'embedding-model-editor-layer' },
  builtin: { list: 'supplier-model-list-layer', editor: 'supplier-model-editor-layer' }
};

/** 当前打开的是哪一页的编辑层（'' = 三页都停在列表层）。 */
let modelEditorLayerPage = '';

/**
 * @param {'defined'|'embedding'|'builtin'} page
 * @param {boolean} editing true = 显示这一页的编辑层，false = 回到它的列表层
 */
function setModelEditorLayer(page, editing) {
  const target = MODEL_EDITOR_LAYERS[page];
  if (!target) return;
  for (const [key, ids] of Object.entries(MODEL_EDITOR_LAYERS)) {
    const showEditor = key === page && !!editing;
    const listEl = $(ids.list);
    const editorEl = $(ids.editor);
    if (listEl) listEl.hidden = showEditor;
    if (editorEl) editorEl.hidden = !showEditor;
  }
  modelEditorLayerPage = editing ? page : '';
  // 标题栏箭头由设置外壳统一管（谁开子层谁登记关闭函数），这里只说「现在开着一层」
  setSettingsLayerCloser(modelEditorLayerPage ? closeModelEditorLayer : null);
  // 换了层就回到这一页的顶部：表单从标题开始读，列表从「添加」开始读
  const editorEl = $(target.editor);
  const scroller = editorEl && (editorEl.closest('.settings-form') || editorEl.closest('.settings-page'));
  if (scroller) scroller.scrollTop = 0;
}

/** 标题栏箭头：收回当前打开的那一层（只可能是三页之一，见 `modelEditorLayerPage`）。 */
function closeModelEditorLayer() {
  if (modelEditorLayerPage === 'embedding') {
    closeEmbeddingModelEditor();
    return;
  }
  if (modelEditorLayerPage === 'builtin') {
    closeSupplierEditor();
    return;
  }
  closeDefinedModelEditor();
}

function closeDefinedModelEditor() {
  definedModelEditorGeneration += 1;
  setModelEditorLayer('defined', false);
  editingDefinedModelId = null;
}

function collectDefinedModelEditorConfig() {
  const contextTier = String(ensureDefinedModelEditorContextTierMenu()?.getValue() || '').trim();
  return {
    name: $('defined-model-editor-name').value.trim(),
    baseUrl: $('defined-model-editor-base-url').value.trim(),
    apiKey: $('defined-model-editor-api-key').value.trim(),
    modalitySetting: getDefinedModelEditorModality(),
    contextTier: contextTier ? normalizeContextTierId(contextTier) : '',
    contextWindow: String($('defined-model-editor-context-window')?.value || '').trim(),
    userAgent: ($('defined-model-editor-user-agent')?.value || '').trim(),
    voice: ($('defined-model-editor-voice')?.value || '').trim(),
    headers: readHeadersFromEditor('defined-model-editor-headers')
  };
}

function setDefinedModelTestStatus(text, ok) {
  const el = $('defined-model-editor-test-status');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('ok', ok === true);
  el.classList.toggle('warn', ok === false);
}

/**
 * 模型编辑器里的「测试」。
 *
 * 按声明模态分流 —— 以前这里对任何模态都发 `chat/completions` + 一条 user 消息，
 * 于是「语音」档位永远失败，且报的还是服务端的话（`Param Incorrect`），
 * 用户根本看不出是自己选错了档位还是端点填错了。实测 TTS 模型的要求是
 * `messages` 里必须有 assistant 角色，所以：
 *   - 文本 / 全模态：探针与原逻辑一致（一条 user 消息，要它回 OK）；
 *   - 语音合成（tts）：**走真实 RPC** `speech.synthesize`（同一份请求体与请求头，
 *     不再手抄第二份），拿回音频即视为通过；
 *   - 语音转写（speech）：转写端点只吃音频，文字探针无法验证 —— 明确说明，
 *     而不是发一个注定 400 的 chat 请求。
 */
async function testDefinedModelFromEditor() {
  const btn = $('defined-model-editor-test');
  const cfg = collectDefinedModelEditorConfig();
  if (!cfg.name || !cfg.baseUrl) {
    setDefinedModelTestStatus('请先填写模型名称和接口地址', false);
    return;
  }
  const modality = cfg.modalitySetting;
  if (modality === 'speech') {
    // 转写档位以前只能提示「请自己去点麦克风」。现在用一段静音样片走真实转写请求：
    // 能测出端点是否存在（404）/ 参数形态（422）/ 鉴权，且不需要麦克风。
    if (btn) btn.disabled = true;
    setDefinedModelTestStatus('测试中…');
    try {
      const res = await gatewayCall('speech.transcribe_probe', {
        model: cfg.name,
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        language: typeof getSpeechLanguage === 'function' ? getSpeechLanguage() : undefined,
        headers: cfg.headers,
        userAgent: cfg.userAgent
      });
      setDefinedModelTestStatus(
        res?.silent
          ? '测试通过：转写端点可用（样片是静音，所以没有文字）'
          : `测试通过：${String(res?.text || '').trim().slice(0, 30)}`,
        true
      );
    } catch (err) {
      setDefinedModelTestStatus(`测试失败：${err.message || err}`, false);
    } finally {
      if (btn) btn.disabled = false;
    }
    return;
  }
  if (btn) btn.disabled = true;
  setDefinedModelTestStatus('测试中…');
  let chatOk = false;
  let passText = '';
  try {
    if (modality === 'tts') {
      const res = await gatewayCall('speech.synthesize', {
        text: '叠云语音合成测试。',
        model: cfg.name,
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        voice: cfg.voice,
        headers: cfg.headers,
        userAgent: cfg.userAgent,
        sessionId: currentSessionId
      });
      const kb = Math.max(1, Math.round(((res?.audioBase64 || '').length * 3) / 4 / 1024));
      setDefinedModelTestStatus(`测试通过：合成 ${res?.format || '音频'}，约 ${kb} KB`, true);
      return;
    }
    // 请求由 Main 发（`model.probe`）：端点与请求头仍只有 `agent/llm-request.js` 一份实现，
    // 且渲染层不再需要 `connect-src *` —— 探针打的是用户随手填的地址，无法枚举成白名单，
    // 所以「谁发 HTTP」决定了 CSP 是能写成 'self' 还是只能写 *。
    const res = await gatewayCall('model.probe', {
      kind: 'chat',
      model: cfg.name,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      headers: cfg.headers,
      userAgent: cfg.userAgent,
      sessionId: currentSessionId
    });
    const raw = String((res && res.text) || '');
    let json = null;
    try {
      json = raw ? JSON.parse(raw) : null;
    } catch {
      throw new Error(`响应非 JSON：${raw.slice(0, 160)}`);
    }
    if (!res.ok || json?.error) {
      throw new Error(json?.error?.message || json?.message || raw.slice(0, 200) || res.statusText);
    }
    const content =
      json?.choices?.[0]?.message?.content ||
      json?.choices?.[0]?.delta?.content ||
      json?.choices?.[0]?.text ||
      '';
    // 服务端把音频放在 message.audio 里 = 这是个语音模型；填成文本/全模态档位用不了
    if (json?.choices?.[0]?.message?.audio) {
      setDefinedModelTestStatus(
        '测试通过，但它返回的是音频：这是语音合成模型，请把模型类型改成「语音合成」',
        true
      );
      return;
    }
    passText = content ? `测试通过：${String(content).trim().slice(0, 30)}` : '测试通过';
    setDefinedModelTestStatus(passText, true);
    chatOk = true;
  } catch (err) {
    setDefinedModelTestStatus(`测试失败：${err.message || err}`, false);
  } finally {
    if (btn) btn.disabled = false;
  }
  // 连通性通过就顺手把思考档位也测了：用户点一次「测试」拿到两件事
  // （单独点那一栏的「检测」只是重测，两者都写同一个草稿字段）。
  if (chatOk) {
    const gen = definedModelEditorGeneration;
    if (btn) btn.disabled = true;
    setDefinedModelTestStatus(`${passText}；正在检测思考档位…`, true);
    try {
      await detectDefinedModelThinking();
    } finally {
      // 中途关了表单 / 换了另一个模型：状态文字不许写进别人的表单
      if (gen === definedModelEditorGeneration) setDefinedModelTestStatus(passText, true);
      if (btn) btn.disabled = false;
    }
  }
}

function saveDefinedModelFromEditor() {
  const { name, baseUrl, apiKey, modalitySetting, contextTier, contextWindow, userAgent, voice } =
    collectDefinedModelEditorConfig();
  // 必填校验只能自己做：这块内联表单不是 <form>（外层 `#settings-form` 已经占了那个位置），
  // 拿不到原生 `required` 的提交拦截。写错就当场说，别静默丢掉用户刚填的内容。
  if (!name || !baseUrl) {
    setDefinedModelTestStatus('模型名称和接口地址必填', false);
    return;
  }
  const checkedHeaders = readHeadersFromEditorChecked('defined-model-editor-headers');
  if (checkedHeaders.error) {
    setDefinedModelTestStatus(checkedHeaders.error, false);
    return;
  }
  const headers = checkedHeaders.headers;
  const models = [...(settings.customModels || [])];
  const idx = models.findIndex((m) => m.id === editingDefinedModelId);
  const next = {
    id: editingDefinedModelId || `model-${Date.now()}`,
    name,
    baseUrl,
    apiKey,
    modalitySetting: window.ModelCapabilities?.normalizeModalitySetting(modalitySetting) || 'text'
  };
  if (contextTier) next.contextTier = contextTier;
  const ownWindow = Math.floor(Number(contextWindow));
  if (Number.isFinite(ownWindow) && ownWindow >= 8192) next.contextWindow = ownWindow;
  next.kind = window.ModelCapabilities?.effectiveCustomModelKind(next) || 'text';
  // 请求修饰字段按需落盘：未配置时保持配置干净，不写空对象
  if (userAgent) next.userAgent = userAgent;
  if (Object.keys(headers || {}).length) next.headers = headers;
  // 音色只属于语音合成模型：留空 = 用服务端默认音色（各服务端的音色名互不通用，
  // 硬塞一个 OpenAI 的 alloy 会让只认自家音色名的服务端直接 400）
  if (next.kind === 'tts' && voice) next.voice = voice;
  // 思考档位支持（检测按钮的结果；未检测就不写，读侧按「不支持」处理）
  if (definedModelEditorThinkingSupport) {
    next.thinkingSupport = definedModelEditorThinkingSupport;
  }
  if (idx >= 0) models[idx] = next;
  else models.push(next);
  settings = normalizeSettings({ ...settings, customModels: models });
  updateSettingsFromModelLists();
  renderDefinedModelsList();
  closeDefinedModelEditor();
}

function deleteDefinedModelFromEditor() {
  if (!editingDefinedModelId) return;
  const models = (settings.customModels || []).filter((m) => m.id !== editingDefinedModelId);
  settings = normalizeSettings({ ...settings, customModels: models });
  updateSettingsFromModelLists();
  renderDefinedModelsList();
  closeDefinedModelEditor();
}

function openEmbeddingModelEditor(id) {
  editingEmbeddingModelId = id || null;
  const model = settings.embeddingModels.find((m) => m.id === id) || {
    name: '',
    baseUrl: '',
    apiKey: '',
    dimensions: settings.embeddingDimensions || DEFAULTS.embeddingDimensions,
    active: false
  };
  $('embedding-model-editor-title').textContent = id ? '编辑向量模型' : '添加向量模型';
  $('embedding-model-editor-name').value = model.name || '';
  $('embedding-model-editor-base-url').value = model.baseUrl || '';
  $('embedding-model-editor-api-key').value = model.apiKey || '';
  $('embedding-model-editor-api-key').placeholder = 'sk-...';
  $('embedding-model-editor-dimensions').value = model.dimensions || DEFAULTS.embeddingDimensions;
  $('embedding-model-editor-active').checked = model.active === true;
  $('embedding-model-editor-delete').hidden = !id;
  setEmbeddingTestStatus('');
  setModelEditorLayer('embedding', true);
}

function closeEmbeddingModelEditor() {
  setModelEditorLayer('embedding', false);
  editingEmbeddingModelId = null;
  ['embedding-model-editor-name', 'embedding-model-editor-base-url', 'embedding-model-editor-api-key', 'embedding-model-editor-dimensions'].forEach((id) => {
    const el = $(id);
    if (el) el.readOnly = false;
  });
}

function collectEmbeddingEditorConfig() {
  return {
    name: $('embedding-model-editor-name').value.trim(),
    baseUrl: $('embedding-model-editor-base-url').value.trim(),
    apiKey: $('embedding-model-editor-api-key').value.trim(),
    dimensions: Math.min(
      EMBEDDING_DIMENSIONS_MAX,
      Math.max(EMBEDDING_DIMENSIONS_MIN, Number($('embedding-model-editor-dimensions').value) || DEFAULTS.embeddingDimensions)
    )
  };
}

/** 测试成功后把服务端**实际返回**的向量长度写进维度输入框（口径与保存时一致：同一上下限）。 */
function fillTestedEmbeddingDimensions(length) {
  const n = Math.min(
    EMBEDDING_DIMENSIONS_MAX,
    Math.max(EMBEDDING_DIMENSIONS_MIN, Number(length) || DEFAULTS.embeddingDimensions)
  );
  const el = $('embedding-model-editor-dimensions');
  if (el) el.value = String(n);
  return n;
}

function setEmbeddingTestStatus(text, ok) {
  const el = $('embedding-model-editor-test-status');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('ok', ok === true);
  el.classList.toggle('warn', ok === false);
}

async function testEmbeddingModelFromEditor() {
  const btn = $('embedding-model-editor-test');
  const cfg = collectEmbeddingEditorConfig();
  if (!cfg.name || !cfg.baseUrl) {
    setEmbeddingTestStatus('请先填写模型名称和接口地址', false);
    return;
  }
  if (btn) btn.disabled = true;
  setEmbeddingTestStatus('测试中…');
  try {
    const res = await gatewayCall('model.probe', {
      kind: 'embedding',
      model: cfg.name,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      dimensions: cfg.dimensions,
      sessionId: currentSessionId
    });
    const raw = String((res && res.text) || '');
    let json = null;
    try {
      json = raw ? JSON.parse(raw) : null;
    } catch {
      throw new Error(`响应非 JSON：${raw.slice(0, 160)}`);
    }
    if (!res.ok || json?.error) {
      throw new Error(json?.error?.message || json?.message || raw.slice(0, 200) || res.statusText);
    }
    const vec =
      json?.data?.[0]?.embedding ||
      json?.embeddings?.[0] ||
      json?.vectors?.[0] ||
      json?.embedding ||
      json?.vector;
    if (!Array.isArray(vec) || !vec.length) throw new Error('响应中没有向量数据');
    // 维度是硬约束（库里的向量必须与设置一致），而手填的默认 1024 常常是多打一位的猜测：
    // 测试即测量 —— 返回长度直接填回输入框，用户不必再凭文档猜数字。
    const filled = fillTestedEmbeddingDimensions(vec.length);
    setEmbeddingTestStatus(
      filled === vec.length
        ? `测试通过，维度 ${vec.length}（已填入）`
        : `测试通过，维度 ${vec.length}（超出 ${EMBEDDING_DIMENSIONS_MIN}-${EMBEDDING_DIMENSIONS_MAX}，已填 ${filled}）`,
      true
    );
  } catch (err) {
    setEmbeddingTestStatus(`测试失败：${err.message || err}`, false);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function saveEmbeddingModelFromEditor() {
  const active = $('embedding-model-editor-active').checked;
  const { name, baseUrl, apiKey, dimensions } = collectEmbeddingEditorConfig();
  // 必填校验自己做：编辑层不是 <form>（外层 `#settings-form` 占了那个位置），没有原生提交拦截
  if (!name || !baseUrl) {
    setEmbeddingTestStatus('模型名称和接口地址必填', false);
    return;
  }
  let models = [...(settings.embeddingModels || [])];
  const idx = models.findIndex((m) => m.id === editingEmbeddingModelId);
  if (active) models = models.map((m) => ({ ...m, active: false }));
  const next = {
    // 保留原条目上没有暴露在编辑器里的字段（headers / authMode / userAgent …）：
    // 这些是请求修饰字段，`agent/embedding-config.js` 真读它们；编辑器只重建六个键
    // 等于「打开某个向量模型点一次保存 → 自定义头消失 → 端点 401」。
    ...(idx >= 0 ? models[idx] : {}),
    id: editingEmbeddingModelId || `embedding-${Date.now()}`,
    name,
    baseUrl,
    apiKey,
    dimensions,
    active
  };
  if (idx >= 0) models[idx] = next;
  else models.push(next);
  settings = normalizeSettings({ ...settings, embeddingModels: models });
  updateSettingsFromModelLists();
  renderEmbeddingModelsList();
  closeEmbeddingModelEditor();
}

function deleteEmbeddingModelFromEditor() {
  if (!editingEmbeddingModelId) return;
  const target = settings.embeddingModels.find((m) => m.id === editingEmbeddingModelId);
  if (!target) return;
  const models = (settings.embeddingModels || []).filter((m) => m.id !== editingEmbeddingModelId);
  settings = normalizeSettings({ ...settings, embeddingModels: models });
  updateSettingsFromModelLists();
  renderEmbeddingModelsList();
  closeEmbeddingModelEditor();
}

function initDefinedModelEditors() {
  $('defined-model-add').addEventListener('click', () => openDefinedModelEditor());
  $('defined-model-editor-delete').addEventListener('click', deleteDefinedModelFromEditor);
  $('defined-model-editor-test').addEventListener('click', () => {
    testDefinedModelFromEditor().catch(() => {});
  });
  document.querySelectorAll('#defined-model-editor-modality-tags .model-modality-tag').forEach((btn) => {
    btn.addEventListener('click', () => {
      setDefinedModelEditorModality(btn.dataset.modality);
    });
  });
  const autoReadToggle = $('tts-auto-read');
  if (autoReadToggle) {
    autoReadToggle.addEventListener('change', () => {
      settings = normalizeSettings({ ...settings, ttsAutoRead: autoReadToggle.checked === true });
      updateSettingsFromModelLists();
    });
  }
  $('defined-model-editor-save').addEventListener('click', () => saveDefinedModelFromEditor());
  $('embedding-model-add').addEventListener('click', () => openEmbeddingModelEditor());
  $('embedding-model-editor-delete').addEventListener('click', deleteEmbeddingModelFromEditor);
  $('embedding-model-editor-test').addEventListener('click', () => {
    testEmbeddingModelFromEditor().catch(() => {});
  });
  $('embedding-model-editor-save').addEventListener('click', () => saveEmbeddingModelFromEditor());
  renderDefinedModelsList();
  renderEmbeddingModelsList();
  initSupplierEditor();
}

window.getSpeechApiConfig = getSpeechApiConfig;
window.getModelRuntimeValues = getModelRuntimeValues;
window.setModelRuntimeValues = setModelRuntimeValues;
window.resetModelRuntimeValues = resetModelRuntimeValues;
window.applyModelRuntimePreset = applyModelRuntimePreset;
window.resolveContextTierId = resolveContextTierId;
window.getActiveRuntimeSettings = getActiveRuntimeSettings;
window.getEffectiveInputBudget = getEffectiveInputBudget;
window.getContextWindowTokens = getContextWindowTokens;
window.getMaxOutputTokens = getMaxOutputTokens;
window.getContextReserveTokens = getContextReserveTokens;
window.getCompactionTriggerRatio = getCompactionTriggerRatio;
window.getAgentToolCallLimitSetting = getAgentToolCallLimitSetting;
window.getAgentMaxRoundsSetting = getAgentMaxRoundsSetting;
