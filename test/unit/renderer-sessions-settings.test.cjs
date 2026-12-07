'use strict';

/**
 * 设置 →「会话」（已归档对话）的不变量（2026-12-05 自用 Bug 报告 BUG-6）。
 *
 * 归档是软删除：数据一字不丢，但它把整行从侧栏移走。曾经界面上没有任何地方能看到
 * 归档会话，用户看到的是「对话丢了」——分不清「归档」和「删除」。
 *
 * 这一层现在长在**设置 →「会话」**，不在侧栏：侧栏是「正在做的事」的地方。
 * 这里测两件事：
 *   1. 纯函数（筛选 / 计数文案）—— 渲染与 RPC 在浏览器里，见 renderer-sessions-settings.js；
 *   2. 搬家之后的不变量：侧栏不再有归档层、入口指向设置、页面与钩子确实接上。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function read(rel) {
  return fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
}

const SOURCE = read('src/renderer/renderer-sessions-settings.js');
const HISTORY = read('src/renderer/renderer-chat-history.js');
const INDEX = read('src/renderer/index.html');
const SHELL = read('src/renderer/renderer-settings-shell.js');

/** 从浏览器脚本里摘一个顶层函数（手法同 `renderer-chat-history-edge.test.cjs`）。 */
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `没找到 function ${name}`);
  const end = src.indexOf('\n}', start);
  assert.ok(end > start, `function ${name} 没闭合`);
  return src.slice(start, end + 2);
}

const filterArchivedSessions = new Function(
  `${extractFn(SOURCE, 'filterArchivedSessions')}
   return filterArchivedSessions;`
)();

const summaryText = new Function(
  `${extractFn(SOURCE, 'archivedSessionsSummaryText')}
   return archivedSessionsSummaryText;`
)();

const wsLabel = new Function(
  `${extractFn(SOURCE, 'sessionWorkspaceProjectLabel')}
   return sessionWorkspaceProjectLabel;`
)();

describe('已归档对话：工作空间列（纯函数）', () => {
  it('worktree 路径显示仓库名，不是一排 main', () => {
    assert.equal(
      wsLabel(
        'ssh://dieyunx@192.168.31.62/run/media/dieyunx/dieyunserver/dieyundaizhang/.dieyun/worktrees/sess-388e35a0/main'
      ),
      'dieyundaizhang'
    );
    assert.equal(
      wsLabel('E:\\repo\\.dieyun\\worktrees\\sess-1\\main'),
      'repo'
    );
  });

  it('普通路径照旧取末段，空值说「未绑定」', () => {
    assert.equal(wsLabel('D:\\PixelOfficeMonitor'), 'PixelOfficeMonitor');
    assert.equal(wsLabel('ssh://host/srv/tools/'), 'tools');
    assert.equal(wsLabel(''), '未绑定');
    assert.equal(wsLabel(null), '未绑定');
  });
});

describe('已归档对话：筛选与计数（纯函数）', () => {
  const rows = [
    { id: 'a', title: '中际旭创复盘', workspacePath: 'E:\\proj\\量化' },
    { id: 'b', title: 'DieyunTools 重构', workspacePath: 'E:\\proj\\tools' },
    { id: 'c', title: '', workspacePath: '' },
    null
  ];

  it('空查询原样返回（null 行被丢掉）', () => {
    assert.deepEqual(
      filterArchivedSessions(rows, '').map((r) => r.id),
      ['a', 'b', 'c']
    );
    assert.deepEqual(filterArchivedSessions(null, ''), []);
  });

  it('按标题或工作空间筛选，大小写不敏感', () => {
    assert.deepEqual(filterArchivedSessions(rows, '旭创').map((r) => r.id), ['a']);
    assert.deepEqual(filterArchivedSessions(rows, 'dieyuntools').map((r) => r.id), ['b']);
    assert.deepEqual(filterArchivedSessions(rows, '  E:\\PROJ  ').map((r) => r.id), ['a', 'b']);
    assert.deepEqual(filterArchivedSessions(rows, '不存在的标题'), []);
  });

  it('取满上限必须说清「只列最近 N 条」，筛选时带上匹配数', () => {
    assert.match(summaryText(100, 100, 100), /只列最近 100 条/);
    assert.match(summaryText(12, 12, 100), /^已归档 12 条$/);
    assert.match(summaryText(12, 3, 100), /匹配 3 条/);
    assert.equal(summaryText(0, 0, 100), '没有已归档的对话');
  });
});

describe('搬家之后：侧栏不再长这一层，入口在设置', () => {
  it('侧栏历史列表里没有任何归档层残留', () => {
    assert.ok(!/ARCHIVED_HISTORY/.test(HISTORY), '侧栏不该再有 ARCHIVED_HISTORY_* 常量');
    assert.ok(!/archivedSessions/.test(HISTORY), '侧栏不该再取归档会话');
    assert.ok(!/history-folder-archived/.test(HISTORY), '侧栏不该再有归档文件夹分支');
    // 归档动作本身还在（软删除入口），只是结果不再进侧栏
    assert.match(HISTORY, /memory\.session_archive/);
    assert.match(HISTORY, /设置 →「会话」/);
  });

  it('归档成功不再弹提示（结果沉默），「归档 ≠ 删除」只在决策点说一次', () => {
    const body = extractFn(HISTORY, 'archiveSession');
    // 2026-12-06 用户要求去掉「已归档 · 对话没有删除…」那条提示：动作反馈已足够，弹窗是噪音
    assert.ok(!/actionLabel: '查看'/.test(body), '「查看」按钮随提示一起去掉');
    assert.ok(!/数据一字不动；可在 设置/.test(body), '归档成功不该再弹说明');
    assert.ok(/showAgentToast\(archived \? '归档失败'/.test(body), '失败必须说话，不能被一起去掉');
    // 决策点仍然说清去处：删除确认框里劝「只想让它消失就归档」+ 行内「归档」的 tooltip
    assert.match(HISTORY, /只想让它从列表里消失[\s\S]{0,120}设置 →「会话」里可以恢复/);
    assert.match(HISTORY, /归档（数据一字不动，可在 设置 → 会话 里找回）/);
  });

  it('页签、标题键与展示钩子一一对上（否则点进设置是空白页）', () => {
    assert.match(INDEX, /data-settings-tab="sessions"/);
    assert.match(INDEX, /data-settings="sessions"/);
    assert.match(INDEX, /id="archived-sessions-list"/);
    assert.match(INDEX, /src="\.\/renderer-sessions-settings\.js"/);
    assert.match(SHELL, /sessions: \['settings_sessions'/);
    assert.match(SHELL, /tab === 'sessions'[\s\S]{0,120}onSessionsSettingsTabShown/);
    assert.match(SOURCE, /window\.onSessionsSettingsTabShown = /);
  });

  it('删除复用侧栏那一份清理（撤回快照 / 缓存 / 终端），不另写一份', () => {
    assert.match(SOURCE, /await purgeSessionRecords\(sid\)/);
    assert.ok(!/memory\.session_delete/.test(SOURCE), '删除只该走 purgeSessionRecords');
  });
});
