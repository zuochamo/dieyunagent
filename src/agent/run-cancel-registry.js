'use strict';

/** @type {Map<string, AbortController>} */
const runControllers = new Map();
/** @type {Map<string, Set<string>>} */
const sessionToRuns = new Map();

function normalizeId(id) {
  const s = String(id || '').trim();
  return s || '';
}

/**
 * 为 agent run 注册/复用 AbortController（协议级 run 取消令牌）。
 * @param {string} runId
 * @param {string} [sessionId]
 * @returns {AbortController | null}
 */
function ensureRunAbortController(runId, sessionId) {
  const rid = normalizeId(runId);
  if (!rid) return null;
  let ac = runControllers.get(rid);
  if (!ac) {
    ac = new AbortController();
    runControllers.set(rid, ac);
  }
  const sid = normalizeId(sessionId);
  if (sid) {
    let set = sessionToRuns.get(sid);
    if (!set) {
      set = new Set();
      sessionToRuns.set(sid, set);
    }
    set.add(rid);
  }
  return ac;
}

/**
 * @param {string} runId
 * @returns {AbortSignal | null}
 */
function getRunAbortSignal(runId) {
  const ac = runControllers.get(normalizeId(runId));
  return ac ? ac.signal : null;
}

/**
 * @param {string} runId
 * @returns {boolean}
 */
function isRunAborted(runId) {
  const signal = getRunAbortSignal(runId);
  return !!(signal && signal.aborted);
}

/**
 * @param {string} runId
 * @returns {boolean} whether a controller existed and was aborted now
 */
function abortRun(runId) {
  const rid = normalizeId(runId);
  if (!rid) return false;
  const ac = runControllers.get(rid);
  if (!ac) return false;
  if (!ac.signal.aborted) {
    try {
      ac.abort();
    } catch {
      // ignore
    }
  }
  return true;
}

/**
 * @param {string} sessionId
 * @returns {string[]} aborted runIds
 */
function abortSessionRuns(sessionId) {
  const sid = normalizeId(sessionId);
  const set = sid ? sessionToRuns.get(sid) : null;
  const out = [];
  if (!set) return out;
  for (const rid of [...set]) {
    if (abortRun(rid)) out.push(rid);
  }
  return out;
}

/**
 * @param {string} runId
 */
function clearRunAbortController(runId) {
  const rid = normalizeId(runId);
  if (!rid) return;
  runControllers.delete(rid);
  for (const [sid, set] of sessionToRuns.entries()) {
    if (set.delete(rid) && set.size === 0) sessionToRuns.delete(sid);
  }
}

/**
 * 是否有 agent run 在跑（Main 侧「空闲」判据，供后台任务避开前台）。
 * 唯一来源：`agent:rust-loop-run` 的 finally 会 clearRunAbortController。
 * @returns {boolean}
 */
function hasActiveRuns() {
  return runControllers.size > 0;
}

/**
 * 会话写入权：**同一会话任一时刻只允许一个 run 持有**（唯一来源）。
 *
 * 为什么必须在 Main 守：`sessionActiveRuns`（Renderer）只是 UI 侧的镜像 —— 冻结、丢事件、
 * 页面重载、从手机/频道发来的任务都会让它与真相分叉。2026-12-07 现场：一个 run 跑 8 分 50 秒，
 * 期间用户又发了 4 条消息、各起一个 run，**五个 run 同时往同一会话写**（trace / 正文 / 工具
 * 结果交错），用户看到的就是「回答说到一半断掉、随后又冒出无关内容」，并且上下文被真正写坏。
 * 新 run 到达时：先 abort 旧 run，再**等它真正收尾**（`settled`）才开新的 —— 这是「绝不并发写」
 * 的唯一保证；只发 abort 不等收尾，旧 run 仍可能在收尾段写一次账。
 *
 * abort 走调用方给的 `abort(reason)`（= 该 run 的 AbortController），reason 带
 * `code: 'RUN_SUPERSEDED'`，run 收尾日志据此报 `reason=superseded`。
 *
 * @typedef {{ label: string, runId: string, startedAt: number, settled: Promise<void>, release: () => void, abort: (reason?: unknown) => void }} SessionRunOwner
 */

/** @type {Map<string, SessionRunOwner>} */
const sessionRunOwners = new Map();

/**
 * 取会话写入权；若已有别的 run 持有，先 abort 它并把它的 `settled` 交给调用方等待。
 *
 * @param {string} sessionId
 * @param {{ label?: string, abort?: (reason?: unknown) => void }} [opts]
 *   `label` 只用于日志（宿主这一层还没有 runId，runId 由 core 在首个 phase 里回传）。
 * @returns {{ superseded: string[], settled: Promise<void>, release: () => void }}
 *   `superseded` = 被顶掉的旧 owner 的 label；`settled` 在**没有旧 owner** 时立即完成。
 */
function claimSessionRun(sessionId, opts = {}) {
  const sid = normalizeId(sessionId);
  if (!sid) return { superseded: [], settled: Promise.resolve(), release: () => {} };
  const prev = sessionRunOwners.get(sid) || null;

  /** @type {() => void} */
  let resolveSettled = () => {};
  const settled = new Promise((resolve) => {
    resolveSettled = () => resolve();
  });
  /** @type {SessionRunOwner} */
  const owner = {
    label: normalizeId(opts.label),
    runId: '',
    startedAt: Date.now(),
    settled,
    abort: typeof opts.abort === 'function' ? opts.abort : () => {},
    release: () => {
      resolveSettled();
      // 只有还是「当前 owner」才删：被顶掉的那条 run 收尾时不许把新 run 的登记擦掉
      if (sessionRunOwners.get(sid) === owner) sessionRunOwners.delete(sid);
    }
  };
  sessionRunOwners.set(sid, owner);

  if (prev && prev !== owner) {
    const reason = new Error(`RUN_SUPERSEDED by ${owner.label || '(new run)'}`);
    reason.name = 'AbortError';
    // eslint-disable-next-line no-undef -- Error 上的 code 是自建标记（与 AbortError 并存）
    /** @type {any} */ (reason).code = 'RUN_SUPERSEDED';
    try {
      prev.abort(reason);
    } catch {
      // abort 失败不该让新 run 起不来：宿主的收尾路径还会再发一次 agent.run.cancel
    }
    return {
      superseded: [prev.label || prev.runId || '(unknown)'],
      settled: prev.settled,
      release: owner.release
    };
  }
  return { superseded: [], settled: Promise.resolve(), release: owner.release };
}

/** 当前持有该会话写入权的 run（诊断 / 断言用；没有则 null）。 */
function getSessionRunOwner(sessionId) {
  return sessionRunOwners.get(normalizeId(sessionId)) || null;
}

module.exports = {
  ensureRunAbortController,
  getRunAbortSignal,
  isRunAborted,
  abortRun,
  abortSessionRuns,
  clearRunAbortController,
  hasActiveRuns,
  claimSessionRun,
  getSessionRunOwner
};
