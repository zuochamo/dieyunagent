'use strict';

/**
 * 思考档位（`reasoning_effort`）的单一来源：档位枚举、归一化、上行拼写。
 *
 * 这里锁的不是"某个数字对不对"，而是三条容易静默分叉的约定：
 *   1. 默认档 = **不发字段**（改造前行为），任何认不出的值都必须落回默认档；
 *   2. 上行拼写只有一份（`thinking-effort.js`），渲染层菜单与 Main 下发都读它；
 *   3. 字段名与内核出站投影里的常量一致（跨语言同一份知识，改名一侧就红）。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const thinking = require(path.join(ROOT, 'src', 'agent', 'thinking-effort.js'));

test('档位枚举固定：默认在最前，其余由弱到强', () => {
  assert.deepEqual(thinking.THINKING_LEVEL_IDS, ['default', 'none', 'low', 'medium', 'high']);
  assert.equal(thinking.THINKING_LEVEL_DEFAULT, 'default');
  assert.equal(thinking.THINKING_EFFORT_FIELD, 'reasoning_effort');
  assert.equal(thinking.THINKING_LEVELS[0].value, '', '默认档没有上行拼写 = 不发字段');
  assert.equal(thinking.THINKING_LEVELS.at(-1).value, 'high');
});

test('认不出的档位一律回默认（宁可不发，也不发上游不认识的拼写）', () => {
  for (const raw of [undefined, null, '', '   ', 'xhigh', 'ultra', 42, {}]) {
    assert.equal(
      thinking.normalizeThinkingLevel(raw),
      'default',
      `未知值必须落回默认档：${JSON.stringify(raw)}`
    );
  }
  assert.equal(thinking.normalizeThinkingLevel(' High '), 'high', '大小写与首尾空白不敏感');
});

test('档位 → 上行拼写（空串 = 不发送）', () => {
  assert.equal(thinking.thinkingEffortValue('default'), '');
  assert.equal(thinking.thinkingEffortValue('none'), 'none');
  assert.equal(thinking.thinkingEffortValue('low'), 'low');
  assert.equal(thinking.thinkingEffortValue('medium'), 'medium');
  assert.equal(thinking.thinkingEffortValue('high'), 'high');
  assert.equal(thinking.thinkingEffortValue('bogus'), '');
  // 文案固定英文（全小写）、不进 i18n：这组名字是 `reasoning_effort` 的协议词汇
  assert.equal(thinking.thinkingEffortLabel('medium'), 'medium');
  assert.equal(thinking.thinkingEffortLabel('default'), 'default');
});

test('内核出站投影的字段名与这里一致（跨语言同一份知识）', () => {
  const outbound = fs.readFileSync(
    path.join(ROOT, 'crates', 'dieyun-runtime', 'src', 'agent', 'outbound.rs'),
    'utf8'
  );
  assert.ok(
    outbound.includes(`const REASONING_EFFORT_FIELD: &str = "${thinking.THINKING_EFFORT_FIELD}";`),
    'outbound.rs 的 reasoning_effort 字段名必须与 thinking-effort.js 一致'
  );
});

test('「吃不吃思考档位」的声明：按模型读、未声明当不支持', () => {
  const settings = {
    modelSuppliers: [
      { id: 's1', thinkingSupportByModel: { 'Model-A': 'supported', 'model-b': 'unsupported' } }
    ],
    customModels: [{ id: 'c1', name: 'custom-think', thinkingSupport: 'supported' }]
  };
  assert.equal(thinking.thinkingSupportFromSettings(settings, 'model-a'), 'supported', '大小写不敏感');
  assert.equal(thinking.thinkingSupportFromSettings(settings, 'Model-B'), 'unsupported');
  assert.equal(thinking.thinkingSupportFromSettings(settings, 'custom-think'), 'supported');
  assert.equal(thinking.thinkingSupportFromSettings(settings, 'never-detected'), '', '未检测 = 空');
  assert.equal(thinking.thinkingSupportFromSettings(null, 'model-a'), '');
  assert.equal(thinking.normalizeThinkingSupport('SUPPORTED'), 'supported');
  assert.equal(thinking.normalizeThinkingSupport('yes'), '', '脏值当未检测');
});

test('按路由取声明：同名模型在两个供应商 / 自定义模型之间互不干扰', () => {
  const settings = {
    modelSuppliers: [
      { id: 's1', thinkingSupportByModel: { 'deepseek-flash': 'supported' } },
      { id: 's2', thinkingSupportByModel: { 'deepseek-flash': 'unsupported' } }
    ],
    customModels: [{ id: 'c1', name: 'deepseek-flash', thinkingSupport: 'unsupported' }]
  };
  assert.equal(
    thinking.thinkingSupportFromSettings(settings, 'deepseek-flash', 'builtin:s1:deepseek-flash'),
    'supported'
  );
  assert.equal(
    thinking.thinkingSupportFromSettings(settings, 'deepseek-flash', 'builtin:s2:deepseek-flash'),
    'unsupported'
  );
  assert.equal(thinking.thinkingSupportFromSettings(settings, 'deepseek-flash', 'custom:c1'), 'unsupported');
  // 路由已经指明供应商，就不再按名字去别家猜（猜错方向会白挨一个 400）
  assert.equal(thinking.thinkingSupportFromSettings(settings, 'deepseek-flash', 'builtin:s3:deepseek-flash'), '');
  // 没有路由（headless / 老调用方）才回落按名字扫
  assert.equal(thinking.thinkingSupportFromSettings(settings, 'deepseek-flash'), 'supported');
});

test('可选档位随声明变：支持给全部，不支持/未声明只给 Default', () => {
  const all = thinking.thinkingLevelsForSupport('supported');
  assert.deepEqual(all.map((l) => l.id), thinking.THINKING_LEVEL_IDS);
  for (const support of ['unsupported', '', undefined, 'bogus']) {
    const levels = thinking.thinkingLevelsForSupport(support);
    assert.deepEqual(levels.map((l) => l.id), ['default'], `声明 ${String(support)} 只给 Default`);
  }
  assert.equal(thinking.isThinkingSupported('supported'), true);
  assert.equal(thinking.isThinkingSupported('unsupported'), false);
});
