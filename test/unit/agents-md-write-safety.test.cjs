'use strict';

/**
 * 项目地图（.dieyun/AGENTS.md）写入安全的不变量。
 *
 * 历史（两次实测踩坑，都是「按字数上限硬裁」造成的）：
 * 1. 2026-10-18：`applySectionUpdates` 用 `out.slice(0, MAX_FILE_CHARS)` 硬切，切点落在
 *    gotchas 中间，把后面的 `changelog` 连 marker 一起切掉；而「腾空间」分支以
 *    `bodies.has('changelog')` 为前提 —— 轮转永久失效。
 * 2. 2026-10-19：改成「保 changelog、裁主体尾巴」又过头 —— 主体尾巴就是 gotchas，
 *    整段消失后所有 gotchas 更新被静默 skip，且不会自愈。
 *
 * 2026-11-30：**字数上限本身被删除**（`MAX_FILE_CHARS`）。它守的不是任何真实约束：
 * 真实约束是每轮的注入预算，超预算内容本来就由读侧按段裁剪。写入侧不再删内容，
 * 只负责「覆盖了什么要说清 + 原文可回滚」（见 `agents-md-merge.test.cjs` 的回执用例）。
 * 这份文件守的仍然是 marker 与段结构不消失，以及注入侧的按段配额。
 */

const {
  CHANGELOG_MAX_ROWS,
  parseSections,
  parseChangelogTable,
  applySectionUpdates,
  truncateAgentsMdByLines
} = require('../../src/agents-md');
const { lightAgentsMdContent } = require('../../src/agent/system-prompt-prep');

const CHANGELOG_MARKER = '<!-- dieyun:section:changelog';
const ALL_SECTIONS = ['overview', 'commands', 'gotchas', 'changelog'];

/**
 * @param {{ gotchas?: number, changelogRows?: number, includeChangelog?: boolean }} opts
 */
function buildDoc(opts = {}) {
  const { gotchas = 60, changelogRows = 3, includeChangelog = true } = opts;
  const lines = [
    '# AGENTS.md',
    '',
    '> 本文件供 AI Agent 阅读',
    '',
    '<!-- dieyun:section:overview status=stable -->',
    '## 项目概览',
    '',
    '- 测试项目，用于验证写入安全',
    '',
    '<!-- dieyun:section:commands status=stable -->',
    '## 常用命令',
    ''
  ];
  for (let i = 0; i < 4; i += 1) lines.push(`- npm run cmd-${i}`);
  lines.push('', '<!-- dieyun:section:gotchas status=stable -->', '## 已知坑点', '');
  for (let i = 0; i < gotchas; i += 1) {
    lines.push(`- 坑 ${i}：${'细节'.repeat(200)}`);
  }
  if (includeChangelog) {
    lines.push(
      '',
      '<!-- dieyun:section:changelog status=auto -->',
      '## 维护记录',
      '',
      '| 日期 | 来源 | 摘要 |',
      '|------|------|------|'
    );
    for (let i = 0; i < changelogRows; i += 1) {
      lines.push(`| 2026-10-0${(i % 9) + 1} | agent | 记录 ${i} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

const APPEND_GOTCHA = [
  { section: 'gotchas', action: 'append', content: '- 新增一条坑：测试写入', confidence: 0.9 }
];

describe('写入不丢内容、段结构不消失', () => {
  it('超大文件写入后每个 section marker 都还在（含 gotchas）', () => {
    const doc = buildDoc({ gotchas: 60 });
    const res = applySectionUpdates(doc, APPEND_GOTCHA, { source: 'agent' });

    const ids = parseSections(res.content).map((s) => s.id);
    for (const id of ALL_SECTIONS) {
      expect(ids, `section ${id} 不应消失`).toContain(id);
    }
  });

  it('三万字文件 append：旧内容与新内容都在（不再「裁剪到上限」）', () => {
    const doc = buildDoc({ gotchas: 80 });
    expect(doc.length).toBeGreaterThan(30000);
    const res = applySectionUpdates(doc, APPEND_GOTCHA, { source: 'agent' });

    expect(res.content).toContain('新增一条坑：测试写入');
    expect(res.content).toContain('坑 0：');
    expect(res.content).toContain('坑 79：');
    expect(res.content.length).toBeGreaterThan(doc.length); // 只增不减
    expect(res.removedLines).toBe(0);
    expect(res.content).not.toMatch(/本段已裁剪/);
  });

  it('维护记录轮转到最近若干条（审计不是知识）', () => {
    const doc = buildDoc({ gotchas: 20, changelogRows: 40 });
    const res = applySectionUpdates(doc, APPEND_GOTCHA, { source: 'agent' });
    const cl = parseSections(res.content).find((s) => s.id === 'changelog');
    const rows = parseChangelogTable(cl.body).rows;
    expect(rows.length).toBeLessThanOrEqual(CHANGELOG_MAX_ROWS + 1); // +1 = 本次追加
    expect(res.changelogTrimmed).toBe(true);
  });

  it('changelog 段被手写文件弄丢时能重建该 section', () => {
    const broken = buildDoc({ gotchas: 20, includeChangelog: false });
    expect(broken).not.toContain(CHANGELOG_MARKER);

    const res = applySectionUpdates(broken, APPEND_GOTCHA, { source: 'agent' });
    expect(res.changelogRecreated).toBe(true);
    const ids = parseSections(res.content).map((s) => s.id);
    expect(ids).toContain('gotchas');
    expect(ids).toContain('changelog');
  });

  it('连续写入不会因为体积而丢上一次的内容', () => {
    const doc = buildDoc({ gotchas: 60 });
    const first = applySectionUpdates(doc, APPEND_GOTCHA, { source: 'agent' });
    const second = applySectionUpdates(
      first.content,
      [{ section: 'gotchas', action: 'append', content: '- 第二轮新增的坑：不应被丢弃', confidence: 0.9 }],
      { source: 'agent' }
    );
    expect(second.changelogRecreated).toBe(false);
    expect(second.content).toContain(CHANGELOG_MARKER);
    expect(second.content).toContain('新增一条坑：测试写入');
    expect(second.content).toContain('第二轮新增的坑');
    expect(second.removedLines).toBe(0);
  });

  it('truncateAgentsMdByLines 只丢整行（仓库根 AGENTS.md 的注入裁剪仍用它）', () => {
    const src = ['aaaa', 'bbbb', 'cccc', 'dddd'].join('\n');
    const cut = truncateAgentsMdByLines(src, 12);
    expect(cut.truncated).toBe(true);
    expect(cut.text).toBe('aaaa\nbbbb');
    expect(cut.droppedLines).toBe(2);
    expect(truncateAgentsMdByLines(src, 999).truncated).toBe(false);
  });
});

describe('注入按 section 配额', () => {
  it('预算内三段都在（整体 slice 会把 gotchas 整段切掉）', () => {
    const doc = buildDoc({ gotchas: 60 });
    const budget = 6000;
    const light = lightAgentsMdContent(doc, budget);

    expect(light).toContain('dieyun:section:overview');
    expect(light).toContain('dieyun:section:commands');
    expect(light).toContain('dieyun:section:gotchas');
    expect(light.length).toBeLessThanOrEqual(budget);
    expect(light).toMatch(/本段另有 \d+ 行未注入/);
  });

  it('不传 budget 时保持旧行为（整段全给）', () => {
    const doc = buildDoc({ gotchas: 3 });
    const light = lightAgentsMdContent(doc);
    expect(light).toContain('坑 2');
    expect(light).not.toContain('本段另有');
  });

  it('overview 预算够时不做裁剪', () => {
    const doc = buildDoc({ gotchas: 60 });
    const light = lightAgentsMdContent(doc, 6000);
    // 注入顺序是 overview → gotchas → commands，所以按 marker 区间判断，不能假设下一个段是 commands
    const ovStart = light.indexOf('dieyun:section:overview');
    const ovEnd = light.indexOf('dieyun:section:', ovStart + 10);
    expect(ovStart).toBeGreaterThan(-1);
    expect(ovEnd).toBeGreaterThan(ovStart);
    expect(light.slice(ovStart, ovEnd)).not.toContain('本段另有');
  });
});
