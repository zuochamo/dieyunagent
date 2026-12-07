'use strict';

const { resolveLlmEndpoint, buildLlmHeadersFromConfig } = require('../../agent/llm-request');

/**
 * 探针超时：设置页的「测试」按钮，用户正盯着等，不该拖到默认 RPC 超时。
 * 端点真的慢（部分聚合网关冷启动要十几秒）时也够用 —— 失败文案会照实显示状态码。
 */
const PROBE_TIMEOUT_MS = 20000;

/** 直连向量端点（`.../embed`）吃 `texts[]`，OpenAI 兼容端点吃 `input`。 */
function isDirectEmbedEndpoint(baseUrl) {
  return /\/embed$/i.test(String(baseUrl || '').trim().replace(/\/+$/, ''));
}

/**
 * 发一次请求，返回原始状态码与文本（探针与思考档位检测共用；超时/网络错误翻译成人话）。
 *
 * @param {string} url
 * @param {Record<string,string>} headers
 * @param {object} body
 * @param {number} timeoutMs
 * @returns {Promise<{ status: number, ok: boolean, text: string }>}
 */
async function requestOnce(url, headers, body, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ac.signal
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text };
  } catch (err) {
    // 网络层失败（DNS / 拒连 / 超时）与「服务端返回了错误码」是两件事：
    // 前者原文只有 fetch failed，必须自己补一句人话，否则用户看不出是哪一步出错。
    const aborted = err && err.name === 'AbortError';
    const e = new Error(
      aborted ? `测试超时（${Math.round(timeoutMs / 1000)}s 无响应）` : `无法连接：${err && err.message ? err.message : err}`
    );
    e.code = aborted ? 'PROBE_TIMEOUT' : 'PROBE_UNREACHABLE';
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 模型 / 向量端点的连通性探针（设置页那两个「测试」按钮）。
 *
 * **为什么在 Main 而不是 Renderer**：这些请求打的是用户随手填的地址，无法枚举，
 * 渲染层一旦自己发 HTTP，CSP 的 `connect-src` 就只能写成 `*`（等于把出网限制放开）。
 * 请求装配本来就有单一来源（`agent/llm-request.js` 的端点与请求头），这里只把它跑一次；
 * 端点语义（音频模型 / 维度 / 报错文案）仍由 Renderer 解释 —— 那是 UI 的事。
 *
 * 返回原始响应文本：同样的失败在 OpenAI 兼容端点与直连端点上一句人话都不一样，
 * 由调用方按上下文解释，比在这里猜一遍更准。
 *
 * @param {{
 *   kind?: 'chat'|'embedding',
 *   model?: string,
 *   baseUrl?: string,
 *   apiKey?: string,
 *   authMode?: string,
 *   headers?: object|string,
 *   userAgent?: string,
 *   dimensions?: number,
 *   sessionId?: string,
 *   timeoutMs?: number
 * }} params
 * @returns {Promise<{ status: number, ok: boolean, text: string }>}
 */
async function probeModel(params = {}) {
  const kind = params.kind === 'embedding' ? 'embedding' : 'chat';
  const baseUrl = String(params.baseUrl || '').trim();
  if (!baseUrl) {
    const e = new Error('未配置 API Base URL');
    e.code = 'MISSING_BASE_URL';
    throw e;
  }
  const model = String(params.model || '').trim();
  if (!model) {
    const e = new Error('未配置模型名称');
    e.code = 'MISSING_MODEL';
    throw e;
  }
  const url = resolveLlmEndpoint(baseUrl, kind === 'embedding' ? 'embeddings' : 'chat');
  if (!url) {
    const e = new Error('接口地址无效');
    e.code = 'INVALID_BASE_URL';
    throw e;
  }
  const headers = buildLlmHeadersFromConfig(
    {
      apiKey: params.apiKey,
      authMode: params.authMode,
      headers: params.headers,
      userAgent: params.userAgent
    },
    { sessionId: params.sessionId, model }
  );
  let body;
  if (kind === 'embedding') {
    body = isDirectEmbedEndpoint(baseUrl)
      ? { texts: ['叠云向量模型测试'], model, dimensions: params.dimensions }
      : { model, input: '叠云向量模型测试', dimensions: params.dimensions };
  } else {
    body = {
      model,
      messages: [{ role: 'user', content: '叠云模型连接测试。请只回复 OK。' }],
      temperature: 0,
      max_tokens: 16
    };
  }

  const timeoutMs = Number(params.timeoutMs) > 0 ? Number(params.timeoutMs) : PROBE_TIMEOUT_MS;
  return requestOnce(url, headers, body, timeoutMs);
}

// ---------------------------------------------------------------------------
// 思考档位检测（设置页的「检测思考」按钮）
// ---------------------------------------------------------------------------

/** 检测用的两口对照：关掉 vs 努力思考。只这两档，不逐档扫。 */
const THINKING_PROBE_LEVELS = Object.freeze(['none', 'high']);

/**
 * 每次对照各发几遍。实测两个方向都有采样波动：
 * 同一句「1+1=?」在 high 下也可能 0 token（模型判断不用想），
 * 而 glm-5.4 的 high 三遍里可能只「想」一两遍（[42,1,1]）。
 * 取 3 遍的最大值才稳定；单遍会把它误判成「不支持」。
 */
const THINKING_PROBE_SAMPLES = 3;

/**
 * 检测用的提示词：必须**需要推理**，否则模型自己就懒得想，档位再高也是 0 token
 * （2026-12-07 实测：`1+1=?` 在 high 下仍 0 token；这题 58–150）。
 */
const THINKING_PROBE_PROMPT = '9.11 和 9.9 哪个大？说明理由。';
const THINKING_PROBE_MAX_TOKENS = 128;

/**
 * 单次检测请求的超时。给宽：努力思考档在慢模型上单次就要十几秒
 * （实测 glm-5.4 的 high 会超过 10s），但 6 次是并行发的，总等待≈最慢的一次。
 */
const THINKING_PROBE_TIMEOUT_MS = 30000;

/**
 * 从一次响应里取「思考 token 数」。
 *
 * 口径：OpenAI 兼容的 `usage.completion_tokens_details.reasoning_tokens`（叠云路由实测有）。
 * **没有这个字段 = 这次没有思考 token（记 0）** —— 官方 DeepSeek 的 `none` 就是这样回
 * （`usage` 里干脆没有 `completion_tokens_details`，2026-12-07 实测）。
 * 只有连 `usage` 都没有时才算判不了（`null`），那是网关不报用量，不是「没思考」。
 *
 * @param {any} json
 * @returns {number|null}
 */
function reasoningTokensOf(json) {
  const usage = json && json.usage;
  if (!usage || typeof usage !== 'object') return null;
  const details = usage.completion_tokens_details;
  const primary = Number(details && details.reasoning_tokens);
  if (Number.isFinite(primary)) return primary;
  const alt = Number(usage.reasoning_tokens);
  if (Number.isFinite(alt)) return alt;
  return 0;
}

/**
 * 两次实测的思考 token 数 → 「这个模型吃不吃思考档位」。
 *
 * 纯函数（单测直接调）。判据是**相对比较**，不用任何阈值（2026-12-07 在叠云路由上实测）：
 *   - `high` 比 `none` 多出思考 token → 支持（参数确实在起作用的模型：
 *     0 vs 123、1 vs 42 都算支持 —— 「关」不保证严格为 0，只保证更少）
 *   - 两档一样多（含都 >0）           → 不支持（参数被上游忽略）
 *   - 两档都是 0                      → 不支持（这个模型不走思考模式）
 *   - 取不到思考 token 数             → 判不了
 *
 * 为什么不逐档扫 low/medium/high：实测 39/43/49 落在噪声里，扫出来是假结论。
 *
 * @param {number|null} noneTokens
 * @param {number|null} highTokens
 * @returns {{ support: 'supported'|'unsupported'|'unknown', reason: string }}
 */
function decideThinkingSupport(noneTokens, highTokens) {
  if (noneTokens == null || highTokens == null) {
    return {
      support: 'unknown',
      reason: '上游没回思考 token 数（usage.completion_tokens_details.reasoning_tokens），无法判断'
    };
  }
  if (highTokens > noneTokens) {
    return {
      support: 'supported',
      reason:
        noneTokens === 0
          ? `关掉 0 token，努力思考 ${highTokens} token`
          : `关掉 ${noneTokens} token，努力思考 ${highTokens} token（档位有效，「关」不保证为 0）`
    };
  }
  if (highTokens === 0 && noneTokens === 0) {
    return { support: 'unsupported', reason: '两次都没有思考 token：这个模型不走思考模式' };
  }
  return {
    support: 'unsupported',
    reason: `两档思考 token 一样（关 ${noneTokens} / 高 ${highTokens}）：这个参数被上游忽略`
  };
}

/**
 * 检测某模型吃不吃 `reasoning_effort`：同一道需要推理的题，分别用 none / high 各发
 * `THINKING_PROBE_SAMPLES` 遍（并行），比思考 token 的**最大值**。
 *
 * 这是**近似判断**，只回答「这个参数有没有效果」，不回答「官方支持哪几档」——
 * 上游从不公布后者（见 `decideThinkingSupport` 的判据）。
 * 与 `probeModel` 同样的边界：请求在 Main 发，端点与请求头仍只有 `llm-request.js` 一份。
 *
 * @param {{ baseUrl?: string, apiKey?: string, model?: string, authMode?: string,
 *   headers?: object|string, userAgent?: string, sessionId?: string, timeoutMs?: number }} params
 * @returns {Promise<{ support: 'supported'|'unsupported'|'unknown', reason: string,
 *   samples: Record<string, { reasoning: number|null, runs: Array<number|null>, status: number }> }>}
 */
async function detectThinking(params = {}) {
  const baseUrl = String(params.baseUrl || '').trim();
  const model = String(params.model || '').trim();
  if (!baseUrl) {
    const e = new Error('未配置 API Base URL');
    e.code = 'MISSING_BASE_URL';
    throw e;
  }
  if (!model) {
    const e = new Error('未配置模型名称');
    e.code = 'MISSING_MODEL';
    throw e;
  }
  const url = resolveLlmEndpoint(baseUrl, 'chat');
  if (!url) {
    const e = new Error('接口地址无效');
    e.code = 'INVALID_BASE_URL';
    throw e;
  }
  const headers = buildLlmHeadersFromConfig(
    {
      apiKey: params.apiKey,
      authMode: params.authMode,
      headers: params.headers,
      userAgent: params.userAgent
    },
    { sessionId: params.sessionId, model }
  );
  // 6 次请求**并行**发：慢模型上串行要等半分钟，并行只等最慢的那一次
  const timeoutMs =
    Number(params.timeoutMs) > 0 ? Number(params.timeoutMs) : THINKING_PROBE_TIMEOUT_MS;
  const tasks = [];
  for (const level of THINKING_PROBE_LEVELS) {
    for (let i = 0; i < THINKING_PROBE_SAMPLES; i += 1) tasks.push({ level });
  }
  // 用 allSettled：某一遍失败（限流 / 超时）不该把其它几遍也作废 —— 白烧调用还看不出原因。
  // 只有**某一档一次都没成功**时才整次判不了（把首个失败原因抛出去）。
  const settled = await Promise.allSettled(
    tasks.map(async ({ level }) => {
      const res = await requestOnce(
        url,
        headers,
        {
          model,
          messages: [{ role: 'user', content: THINKING_PROBE_PROMPT }],
          temperature: 0,
          max_tokens: THINKING_PROBE_MAX_TOKENS,
          reasoning_effort: level
        },
        timeoutMs
      );
      let json = null;
      try {
        json = res.text ? JSON.parse(res.text) : null;
      } catch {
        json = null;
      }
      if (!res.ok || (json && json.error)) {
        const msg =
          (json && json.error && json.error.message) ||
          (json && json.message) ||
          String(res.text || '').slice(0, 200) ||
          `HTTP ${res.status}`;
        const e = new Error(`检测失败（${level}）：${msg}`);
        e.code = 'THINKING_PROBE_FAILED';
        throw e;
      }
      return { level, status: res.status, reasoning: reasoningTokensOf(json) };
    })
  );

  const results = [];
  let firstError = null;
  for (const entry of settled) {
    if (entry.status === 'fulfilled') results.push(entry.value);
    else if (!firstError) firstError = entry.reason;
  }
  for (const level of THINKING_PROBE_LEVELS) {
    if (!results.some((r) => r.level === level)) {
      throw firstError || new Error('检测失败：没有任何一次请求成功');
    }
  }

  /** @type {Record<string, { reasoning: number|null, runs: Array<number|null>, status: number }>} */
  const samples = {};
  for (const level of THINKING_PROBE_LEVELS) {
    const mine = results.filter((r) => r.level === level);
    const runs = mine.map((r) => r.reasoning);
    // 取最大值：思考与否本身有采样波动，单遍会误判成「不支持」
    const known = runs.filter((n) => n != null);
    samples[level] = {
      reasoning: known.length ? Math.max(...known) : null,
      runs,
      status: mine.length ? mine[0].status : 0
    };
  }
  const decision = decideThinkingSupport(samples.none.reasoning, samples.high.reasoning);
  return { ...decision, samples };
}

function createModelHandlers(_deps) {
  return {
    'model.probe': async (params) => probeModel(params || {}),
    'model.detect_thinking': async (params) => detectThinking(params || {})
  };
}

module.exports = {
  createModelHandlers,
  probeModel,
  detectThinking,
  decideThinkingSupport,
  reasoningTokensOf
};
