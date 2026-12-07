'use strict';

/**
 * 思考档位检测的判据（`gateway/handlers/model.js#decideThinkingSupport`）。
 *
 * 为什么值得单独一条：这四条分支决定「输入区要不要给这个模型显示思考档位」，
 * 判错一次就是「用户选了半天档位、上游根本没收到」或者「本来好好的模型被关掉了控件」。
 * 口径来自 2026-12-07 在叠云路由上的实测：`none` → 0 token，`high` → 几十 token。
 */

const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const { decideThinkingSupport, reasoningTokensOf } = require(path.join(
  ROOT,
  'src',
  'gateway',
  'handlers',
  'model.js'
));

test('努力思考比关掉多出思考 token → 支持', () => {
  const r = decideThinkingSupport(0, 43);
  assert.equal(r.support, 'supported');
  assert.ok(r.reason.includes('43'), r.reason);
});

test('「关」没到 0 但明显更少 → 仍算支持（参数确实在起作用）', () => {
  // 实测 glm-5.4：关掉 1 token / 努力 42 token —— 判成不支持会白白关掉可用功能
  const r = decideThinkingSupport(1, 42);
  assert.equal(r.support, 'supported');
  assert.ok(r.reason.includes('不保证'), r.reason);
});

test('两档思考 token 一样多 → 参数被忽略，不支持', () => {
  assert.equal(decideThinkingSupport(5, 5).support, 'unsupported');
});

test('两次都是 0 → 这个模型不走思考模式，不支持', () => {
  assert.equal(decideThinkingSupport(0, 0).support, 'unsupported');
});

test('取不到思考 token 数 → 判不了（不许拿总 token 数假装）', () => {
  assert.equal(decideThinkingSupport(null, 40).support, 'unknown');
  assert.equal(decideThinkingSupport(0, null).support, 'unknown');
  assert.equal(decideThinkingSupport(null, null).support, 'unknown');
});

test('reasoningTokensOf：没有该字段 = 0，连 usage 都没有才判不了', () => {
  assert.equal(
    reasoningTokensOf({ usage: { completion_tokens_details: { reasoning_tokens: 7 } } }),
    7
  );
  assert.equal(reasoningTokensOf({ usage: { reasoning_tokens: 3 } }), 3);
  // 官方 DeepSeek 的「关思考」就是这样回的：usage 里没有 completion_tokens_details
  assert.equal(
    reasoningTokensOf({ usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 } }),
    0,
    '没有思考细节 = 这次没思考，不是判不了'
  );
  assert.equal(reasoningTokensOf({}), null, '连 usage 都没有 = 判不了');
  assert.equal(reasoningTokensOf(null), null);
});
