'use strict';

/**
 * 思考档位的**唯一来源**（档位集合 / 归一化 / 上行字段名）。
 *
 * 为什么单独一份：这件事既不是「通道身份」（`llm-channel.js` 管 `reasoning_content`
 * 该算思考还是正文），也不是 UI 私有的枚举 —— 三处各写一份必然分叉：
 *   Renderer 的档位菜单（`renderer-composer.js`）、Main 的下发值（`rust-loop-runner.js`）、
 *   内核的字段名（`crates/dieyun-runtime/src/agent/outbound.rs`）。这里定义一次，
 *   Renderer 经 agent-bundle 的 `window.ThinkingEffort` 取，Main 直接 require。
 *
 * 口径（2026-12-07 实测，叠云路由 `deepseek-flash`，OpenAI 兼容 `/v1/chat/completions`）：
 *   - `reasoning_effort: none`  → `reasoning_tokens` 0（真的不思考，也更便宜）；
 *   - `low / medium / high`     → 正常思考，token 数随档位变（界面上显示的档位名同为小写）；
 *   - 不认识的取值不会 400（被上游当默认），但我们**只发自己列举过的值**。
 *
 * 默认档 `default` = **不发送该字段** = 与改造前完全一致（上游用它自己的默认思考）。
 *
 * 为什么只按「协议词汇」写死、不按厂商分支：`reasoning_effort` 是 OpenAI 兼容
 * chat/completions 的请求体字段，和 `temperature` / `max_tokens` 同级 —— 本仓只对
 * 这一种协议说话（见 `src/agent/llm-request.js#resolveLlmEndpoint`）。
 * 真要别的方言（DeepSeek 的 `thinking.type`、vLLM/Qwen 的 `thinking_budget`），
 * 那是**模型配置里的声明**，不要在这里写 `if (vendor)` 分支。
 */

/** 上行字段名（OpenAI 兼容口径）。 */
const THINKING_EFFORT_FIELD = 'reasoning_effort';

/** 默认档 id：不发字段。持久化的就是这些 id。 */
const THINKING_LEVEL_DEFAULT = 'default';

/**
 * 可选档位（数组顺序即 UI 顺序）。
 *
 * `label` 是**固定英文、全小写**、不跟界面语言走：这组名字是协议词汇
 * （`reasoning_effort` 的取值），和模型 id / `Auto` 同类 —— 中文界面里也不需要翻译，
 * 翻译了反而和上游文档对不上。
 * `value` 是上行拼写；'' = 不发该字段。
 * @type {ReadonlyArray<{ id: string, label: string, value: string }>}
 */
const THINKING_LEVELS = Object.freeze([
  Object.freeze({ id: THINKING_LEVEL_DEFAULT, label: 'default', value: '' }),
  Object.freeze({ id: 'none', label: 'off', value: 'none' }),
  Object.freeze({ id: 'low', label: 'low', value: 'low' }),
  Object.freeze({ id: 'medium', label: 'medium', value: 'medium' }),
  Object.freeze({ id: 'high', label: 'high', value: 'high' })
]);

const THINKING_LEVEL_IDS = Object.freeze(THINKING_LEVELS.map((level) => level.id));

/** 「这个模型吃不吃思考档位」的两种结论（`''` = 未检测，按不支持处理）。 */
const THINKING_SUPPORTED = 'supported';
const THINKING_UNSUPPORTED = 'unsupported';
const THINKING_SUPPORT_VALUES = Object.freeze([THINKING_SUPPORTED, THINKING_UNSUPPORTED]);

/**
 * 归一化一条「思考档位支持」声明。认不出的（含未检测）→ ''（= 当不支持）。
 *
 * 为什么要这个声明：上游不公布「支持哪几档」，我们能确认的只有
 * 「发 `reasoning_effort` 有没有效果」（见 `gateway/handlers/model.js#decideThinkingSupport` 的实测口径）。
 * 所以声明只有两值，不存档位清单 —— 存清单就等于编造一个上游从没给过的事实。
 *
 * @param {unknown} value
 * @returns {'supported'|'unsupported'|''}
 */
function normalizeThinkingSupport(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  return THINKING_SUPPORT_VALUES.includes(v) ? v : '';
}

/**
 * 从设置里按模型取「思考档位支持」声明（纯读取，不落盘、不猜测）。
 *
 * **优先按路由取**：同名模型可以同时存在于两个供应商、或「供应商模型 + 同名自定义模型」
 * （实测这台机器上 `deepseek-flash` 就有两份）。只按名字扫会让两份共用一条声明 ——
 * 一边测出「支持」另一边就跟着显示并发出参数（严格网关会 400），反之功能静默失效。
 *
 * 判据顺序：
 *   1. `builtin:<supplierId>:<modelId>` → **只**查该供应商的 `thinkingSupportByModel`；
 *   2. `custom:<id>` → 按 **id** 查 `customModels[]`；
 *   3. 没有路由（headless / 测试 / 老调用方）→ 才回落到按名字扫（供应商按配置顺序，再自定义模型）。
 *
 * @param {object} [settings] model-settings.json 内容
 * @param {string} [model]    模型名（回落路径用）
 * @param {string} [route]    模型路由（`builtin:<supplierId>:<modelId>` / `custom:<id>`）
 * @returns {'supported'|'unsupported'|''}
 */
function thinkingSupportFromSettings(settings, model, route) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const suppliers = Array.isArray(s.modelSuppliers) ? s.modelSuppliers : [];
  const routeText = String(route == null ? '' : route).trim();

  const builtinMatch = /^builtin:([^:]+):(.+)$/.exec(routeText);
  if (builtinMatch) {
    const supplier = suppliers.find((x) => String((x && x.id) || '') === builtinMatch[1]);
    const map = supplier && supplier.thinkingSupportByModel;
    if (!map || typeof map !== 'object' || Array.isArray(map)) return '';
    const wanted = builtinMatch[2].trim().toLowerCase();
    for (const [key, value] of Object.entries(map)) {
      if (String(key).trim().toLowerCase() === wanted) return normalizeThinkingSupport(value);
    }
    return '';
  }

  const customMatch = /^custom:(.+)$/.exec(routeText);
  if (customMatch) {
    const id = customMatch[1].trim();
    const hit = (Array.isArray(s.customModels) ? s.customModels : []).find(
      (m) => String((m && m.id) || '') === id
    );
    return hit ? normalizeThinkingSupport(hit.thinkingSupport) : '';
  }

  const id = String(model == null ? '' : model).trim().toLowerCase();
  if (!id) return '';

  for (const supplier of suppliers) {
    const map = supplier && supplier.thinkingSupportByModel;
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [key, value] of Object.entries(map)) {
      if (String(key).trim().toLowerCase() === id) return normalizeThinkingSupport(value);
    }
  }

  const customs = Array.isArray(s.customModels) ? s.customModels : [];
  const hit = customs.find((m) => String((m && m.name) || '').trim().toLowerCase() === id);
  return hit ? normalizeThinkingSupport(hit.thinkingSupport) : '';
}

/** 只有默认档（= 这个模型没有可选的思考档位）。 */
const DEFAULT_ONLY_LEVELS = Object.freeze([THINKING_LEVELS[0]]);

/**
 * 某模型在输入区可选哪些档：声明「支持」给全部档位，否则只给默认档
 * （默认档 = 不发该字段，所以界面仍然能显示/解释，但不会有第二项）。
 *
 * @param {unknown} support
 * @returns {ReadonlyArray<{ id: string, label: string, value: string }>}
 */
function thinkingLevelsForSupport(support) {
  return normalizeThinkingSupport(support) === THINKING_SUPPORTED ? THINKING_LEVELS : DEFAULT_ONLY_LEVELS;
}

/**
 * @param {unknown} support
 * @returns {boolean}
 */
function isThinkingSupported(support) {
  return normalizeThinkingSupport(support) === THINKING_SUPPORTED;
}

/**
 * 任意值 → 合法档位 id。认不出的（含 undefined / 大小写 / 旧数据）一律落回默认档：
 * 宁可不发字段（= 老行为），也不要发一个上游不认识的拼写。
 *
 * @param {unknown} value
 * @returns {string}
 */
function normalizeThinkingLevel(value) {
  const id = String(value == null ? '' : value)
    .trim()
    .toLowerCase();
  return THINKING_LEVEL_IDS.includes(id) ? id : THINKING_LEVEL_DEFAULT;
}

/**
 * @param {unknown} value
 * @returns {{ id: string, label: string, value: string }}
 */
function thinkingLevelOf(value) {
  const id = normalizeThinkingLevel(value);
  return THINKING_LEVELS.find((level) => level.id === id) || THINKING_LEVELS[0];
}

/**
 * 档位 id → 上行拼写（'' = 不发）。
 * @param {unknown} value
 * @returns {string}
 */
function thinkingEffortValue(value) {
  return thinkingLevelOf(value).value;
}

/**
 * 档位 id → 菜单文案（`default` / `off` / `low` / `medium` / `high`，全小写）。
 * @param {unknown} value
 * @returns {string}
 */
function thinkingEffortLabel(value) {
  return thinkingLevelOf(value).label;
}

module.exports = {
  THINKING_EFFORT_FIELD,
  THINKING_LEVEL_DEFAULT,
  THINKING_LEVELS,
  THINKING_LEVEL_IDS,
  THINKING_SUPPORTED,
  THINKING_UNSUPPORTED,
  DEFAULT_ONLY_LEVELS,
  normalizeThinkingLevel,
  thinkingLevelOf,
  thinkingEffortValue,
  thinkingEffortLabel,
  normalizeThinkingSupport,
  thinkingSupportFromSettings,
  thinkingLevelsForSupport,
  isThinkingSupported
};
