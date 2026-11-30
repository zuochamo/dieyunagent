'use strict';

/**
 * 维护协议：merge（并入已有条目）＋ 体积反馈 ＋ 注入顺序。
 *
 * 背景：`agents_md_propose` 原先只有 append / replace，agent 想「同主题合并」时无路可走，
 * 只能再 append 一条 —— 实测 CameraCut 一天内被写了两次。同时工具与注入块都不告诉
 * 模型文件有多大，它也不知道自己快写满了。这里守住三件事：
 * 1. merge 按 anchor 命中已有条目并整行替换；找不到要回原因，不能静默失败；
 * 2. 注入块头部带文件体积 / 段数，接近上限时带「先合并别再 append」的提醒；
 * 3. gotchas 注入在 commands 之前（lost in the middle）。
 */

const {
  applySectionUpdates,
  formatAgentsMdSystemBlock,
  diffSectionRemovals
} = require('../../src/agents-md');
const { lightAgentsMdContent } = require('../../src/agent/system-prompt-prep');

const DOC = [
  '# AGENTS.md',
  '',
  '<!-- dieyun:section:overview status=stable -->',
  '## 项目概览',
  '测试项目',
  '',
  '<!-- dieyun:section:commands status=stable -->',
  '## 常用命令',
  '- COMMANDS-BODY',
  '',
  '<!-- dieyun:section:gotchas status=stable -->',
  '## 已知坑点',
  '- **CameraCut：section 绝不能重叠**（旧内容）',
  '- **host_exec 四类失败**（旧内容）',
  ''
].join('\n');

function gotchasLines(content) {
  const start = content.indexOf('dieyun:section:gotchas');
  return content
    .slice(start)
    .split('\n')
    .filter((l) => l.trim().startsWith('- '));
}

describe('merge 并入已有条目', () => {
  it('按 anchor 命中并整行替换，不新增第二条', () => {
    const res = applySectionUpdates(
      DOC,
      [
        {
          section: 'gotchas',
          action: 'merge',
          anchor: '**CameraCut',
          content: '- **CameraCut 两条合一**：重叠会失效 + 无 create_camera_cut。',
          confidence: 0.9
        }
      ],
      { source: 'agent' }
    );
    expect(res.applied).toHaveLength(1);
    const lines = gotchasLines(res.content);
    expect(lines.filter((l) => l.includes('CameraCut'))).toHaveLength(1);
    expect(res.content).toContain('两条合一');
    expect(res.content).not.toContain('旧内容**');
  });

  it('anchor 未命中时返回原因，不改动内容', () => {
    const res = applySectionUpdates(
      DOC,
      [{ section: 'gotchas', action: 'merge', anchor: '**不存在的条目', content: '- x', confidence: 0.9 }],
      { source: 'agent' }
    );
    expect(res.applied).toHaveLength(0);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0].reason).toMatch(/未找到/);
    expect(res.content).not.toContain('- x');
  });

  it('缺 anchor 时明确报错（而不是退化成 append）', () => {
    const res = applySectionUpdates(
      DOC,
      [{ section: 'gotchas', action: 'merge', content: '- x', confidence: 0.9 }],
      { source: 'agent' }
    );
    expect(res.applied).toHaveLength(0);
    expect(res.skipped[0].reason).toMatch(/anchor/);
  });

  it('merge 不写 changelog 之外的重复行', () => {
    const res = applySectionUpdates(
      DOC,
      [
        { section: 'gotchas', action: 'merge', anchor: '**host_exec', content: '- **host_exec 四类失败**：已更新。', confidence: 0.9 }
      ],
      { source: 'agent' }
    );
    const lines = gotchasLines(res.content);
    expect(lines.filter((l) => l.includes('host_exec'))).toHaveLength(1);
  });
});

describe('注入块体积反馈', () => {
  it('头部带文件字数与注入段数', () => {
    const block = formatAgentsMdSystemBlock({
      content: '正文',
      relativePath: '.dieyun/AGENTS.md',
      workspacePath: 'D:/proj',
      maxChars: 13500,
      stats: { fileChars: 12345, sectionCount: 8, injectedCount: 3 }
    });
    // 口径是注入预算，不是「文件字数上限」（后者已删除：它从来不是任何真实约束）
    expect(block).toMatch(/12,345 字 \/ 注入预算 13,500 字/);
    expect(block).toMatch(/本轮注入 3\/8 段/);
    expect(block).not.toMatch(/⚠/);
  });

  it('超出注入预算时带「先合并」提醒', () => {
    const block = formatAgentsMdSystemBlock({
      content: '正文',
      relativePath: '.dieyun/AGENTS.md',
      maxChars: 13500,
      stats: { fileChars: 22000, sectionCount: 8, injectedCount: 3 }
    });
    expect(block).toMatch(/⚠/);
    expect(block).toContain('进不了上下文');
    expect(block).toContain('action=merge');
  });

  it('刚好不到预算不提醒（边界就是预算，不是某个比例）', () => {
    const block = formatAgentsMdSystemBlock({
      content: '正文',
      relativePath: '.dieyun/AGENTS.md',
      maxChars: 13500,
      stats: { fileChars: 13500 }
    });
    expect(block).not.toMatch(/⚠/);
  });

  it('无 stats 时保持旧格式（不出现括号元信息）', () => {
    const block = formatAgentsMdSystemBlock({ content: '正文', relativePath: '.dieyun/AGENTS.md' });
    expect(block).not.toMatch(/注入预算/);
    expect(block).toContain('【项目地图 · AGENTS.md】');
  });
});

describe('写入不再按字数裁剪（24000 已删除）', () => {
  function bigDoc(gotchaLines) {
    const lines = [
      '# AGENTS.md',
      '',
      '<!-- dieyun:section:overview status=stable -->',
      '## 项目概览',
      '测试项目',
      '',
      '<!-- dieyun:section:gotchas status=stable -->',
      '## 已知坑点'
    ];
    for (let i = 0; i < gotchaLines; i += 1) lines.push(`- 坑 ${i}：${'细节'.repeat(200)}`);
    return `${lines.join('\n')}\n`;
  }

  it('三万字文件 append 后一字不丢，且不产生备份', () => {
    const doc = bigDoc(80);
    expect(doc.length).toBeGreaterThan(30000);
    const res = applySectionUpdates(doc, [
      { section: 'gotchas', action: 'append', content: '- 新增一条坑：不应触发任何裁剪', confidence: 0.9 }
    ]);
    expect(res.applied).toHaveLength(1);
    expect(res.content).toContain('新增一条坑：不应触发任何裁剪');
    expect(res.content).toContain('坑 0：');
    expect(res.content).toContain('坑 79：');
    expect(res.content.length).toBeGreaterThan(30000);
    expect(res.removedLines).toBe(0);
    expect(res.backupPath).toBe('');
  });

  it('注入侧仍然按段裁剪到预算以内（超预算的部分不进上下文）', () => {
    const doc = bigDoc(80);
    const light = lightAgentsMdContent(doc, 13500, { pathHints: [] });
    expect(light.length).toBeLessThanOrEqual(13500);
    expect(light).toMatch(/本段另有 \d+ 行未注入/);
  });
});

describe('破坏性写入的可见性（回执事实）', () => {
  it('merge 一行换一行也算「覆盖了 1 行」（行数不变但旧内容消失）', () => {
    const res = applySectionUpdates(DOC, [
      {
        section: 'gotchas',
        action: 'merge',
        anchor: '**CameraCut',
        content: '- **CameraCut 两条合一**：合并后的新写法。',
        confidence: 0.9
      }
    ]);
    expect(res.removedLines).toBe(1);
    expect(res.removed).toEqual([{ section: 'gotchas', droppedLines: 1 }]);
    expect(res.backupPath).toMatch(/^\.dieyun\/backup\/agents-md-\d{8}-[0-9a-f]{8}\.md$/);
  });

  it('备份命名按「日期 + 原文内容」：同一份原文重复备份不涨文件，不同原文不互相覆盖', () => {
    const a1 = applySectionUpdates(DOC, [
      { section: 'gotchas', action: 'replace', content: '- 一', confidence: 0.9 }
    ]);
    const a2 = applySectionUpdates(DOC, [
      { section: 'gotchas', action: 'replace', content: '- 二', confidence: 0.9 }
    ]);
    // 原文相同 → 同一个备份文件（覆盖无害），不会因连写多条而攒一堆重复档案
    expect(a1.backupPath).toBe(a2.backupPath);
    // 原文不同 → 不同文件名（时间戳到秒会撞，内容哈希不会）
    const other = applySectionUpdates(DOC.replace('测试项目', '另一个项目'), [
      { section: 'gotchas', action: 'replace', content: '- 一', confidence: 0.9 }
    ]);
    expect(other.backupPath).not.toBe(a1.backupPath);
  });

  it('replace 整段重写会如实报出被丢掉的行数（含该段标题行）', () => {
    const res = applySectionUpdates(DOC, [
      { section: 'gotchas', action: 'replace', content: '- 只剩这一条', confidence: 0.9 }
    ]);
    expect(res.applied).toHaveLength(1);
    // 旧正文 = 「## 已知坑点」+ 两条坑；replace 只留一条 → 丢掉 3 行
    expect(res.removedLines).toBe(3);
    expect(res.removed).toEqual([{ section: 'gotchas', droppedLines: 3 }]);
  });

  it('纯追加不产生「被删」事实，也不生成备份路径', () => {
    const res = applySectionUpdates(DOC, [
      { section: 'gotchas', action: 'append', content: '- 一条全新的坑', confidence: 0.9 }
    ]);
    expect(res.removedLines).toBe(0);
    expect(res.removed).toEqual([]);
    expect(res.backupPath).toBe('');
  });

  it('纯换序不算删除（内容没丢，只是排版动了）', () => {
    const reordered = DOC.replace(
      '- **CameraCut：section 绝不能重叠**（旧内容）\n- **host_exec 四类失败**（旧内容）',
      '- **host_exec 四类失败**（旧内容）\n- **CameraCut：section 绝不能重叠**（旧内容）'
    );
    expect(diffSectionRemovals(DOC, reordered).removedLines).toBe(0);
  });

  it('changelog 轮转不算破坏性（审计条目，本来就只留最近几条）', () => {
    const res = applySectionUpdates(DOC, [
      { section: 'gotchas', action: 'append', content: '- 一条全新的坑', confidence: 0.9 }
    ]);
    // 这次写入给 changelog 追加了一行，但 removed 里不该出现 changelog
    expect(res.removed.map((r) => r.section)).not.toContain('changelog');
  });
});

describe('缺少 section 标记时给对原因', () => {
  const NO_MARKER = ['# 手写的 AGENTS.md', '', '## 约定', '', '- 不要提交密钥', ''].join('\n');

  it('原因是「没有 marker」，不是「变更已存在或置信度过低」', () => {
    const res = applySectionUpdates(NO_MARKER, [
      { section: 'gotchas', action: 'append', content: '- x', confidence: 0.9 }
    ]);
    expect(res.applied).toHaveLength(0);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0].reason).toMatch(/没有.*标记|marker/i);
    expect(res.skipped[0].reason).not.toMatch(/置信度/);
    expect(res.content).toBe(NO_MARKER);
  });
});

describe('注入顺序', () => {
  it('gotchas 排在 commands 之前', () => {
    const light = lightAgentsMdContent(DOC, 13500, { pathHints: [] });
    const g = light.indexOf('dieyun:section:gotchas');
    const c = light.indexOf('dieyun:section:commands');
    expect(g).toBeGreaterThan(-1);
    expect(c).toBeGreaterThan(-1);
    expect(g).toBeLessThan(c);
  });

  it('overview 仍排最前', () => {
    const light = lightAgentsMdContent(DOC, 13500, { pathHints: [] });
    expect(light.indexOf('dieyun:section:overview')).toBeLessThan(light.indexOf('dieyun:section:gotchas'));
  });
});
