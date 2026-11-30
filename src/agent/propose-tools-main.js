'use strict';

const {
  loadBundledTemplate,
  applySectionUpdates,
  agentsRelativePath,
  agentsMetaRelativePath,
  agentsDraftRelativePath,
  agentsBackupDir,
  contentHash,
  defaultMeta,
  normalizeMeta,
  EDITABLE_SECTION_IDS
} = require('../agents-md');
const { getAgentLimits } = require('./agent-limits');
const { readAgentsMdPrefs } = require('./agents-md-prefs');
const { changeReceipt, fingerprintText } = require('./change-receipt');

const AGENTS_PENDING_REL = '.dieyun/agents-pending.json';
// section 白名单唯一来源在 agents-md.js，避免模板 / Main / Renderer 各写一份。
const AGENTS_MD_TOOL_SECTIONS = new Set(EDITABLE_SECTION_IDS);

function withWs(params, ctx) {
  const ws = ctx.workspacePath || ctx.worktreePath || '';
  const out = { ...(params || {}) };
  if (ws) out.runWorkspaceRoot = ws;
  if (ctx.sessionId) out.sessionId = String(ctx.sessionId);
  return out;
}

function resolveWorkspacePath(args, ctx) {
  return String(
    (ctx && (ctx.workspacePath || ctx.worktreePath)) || (args && args.workspaceRoot) || ''
  ).trim();
}

async function gwReadText(gateway, filePath, ctx) {
  try {
    const r = await gateway.invokeRpc(
      'fs.read_file',
      withWs({ filePath, encoding: 'utf8', maxBytes: 96000 }, ctx)
    );
    if (!r || r.encoding === 'base64') return '';
    return String(r.data || '');
  } catch {
    return '';
  }
}

async function gwWriteText(gateway, filePath, data, ctx) {
  return gateway.invokeRpc(
    'fs.write_file',
    withWs({ filePath, data: String(data || ''), encoding: 'utf8' }, ctx)
  );
}

async function ensureAgentsMdFile(gateway, ctx) {
  const rel = agentsRelativePath();
  const existing = await gwReadText(gateway, rel, ctx);
  if (existing && existing.trim()) return existing;
  const template = loadBundledTemplate();
  await gwWriteText(gateway, rel, template, ctx);
  return template;
}

/**
 * 写入回执（模型可读的**唯一**措辞）。
 *
 * 三件事必须出现在回执里：当前体积 vs 注入预算（超了就是白写）、这次覆盖/删了多少行
 * 及动了哪几段、原文备份在哪。少了后两项，一次「小 append」顺手覆盖掉 40 行 gotchas
 * 会表现成完全成功的操作 —— 模型没有任何理由据此收敛（2026-11-30 复核）。
 */
function buildAgentsMdReceipt(appliedCount, sizeMeta) {
  const length = Number(sizeMeta && sizeMeta.contentLength) || 0;
  const budget = Number(sizeMeta && sizeMeta.injectBudget) || 0;
  const bits = [
    `已更新 AGENTS.md（${appliedCount} 条；当前 ${length.toLocaleString()} 字${
      budget ? `，注入预算 ${budget.toLocaleString()} 字` : ''
    }）`
  ];
  const removedLines = Number(sizeMeta && sizeMeta.removedLines) || 0;
  const backupPath = String((sizeMeta && sizeMeta.backupPath) || '').trim();
  if (removedLines > 0) {
    const bySection = ((sizeMeta && sizeMeta.removed) || [])
      .map((r) => `${r.section} ${r.droppedLines} 行`)
      .join('、');
    bits.push(
      `本次覆盖/删除了 ${removedLines} 行${bySection ? `（${bySection}）` : ''}` +
        (backupPath ? `，原文已备份 ${backupPath}` : '')
    );
  }
  if (budget && length > budget) {
    bits.push('已超出注入预算：超出部分后续轮次进不了上下文，下次请先合并同主题条目（merge + anchor）或整段重写');
  }
  return bits.join('；');
}

async function executeAgentsMdProposeMain(gateway, args, ctx = {}, userDataPath = '') {
  const a = args || {};
  const section = String(a.section || '').trim();
  const content = String(a.content || '').trim();
  const action = String(a.action || 'append').trim() || 'append';
  const reason = String(a.reason || '').trim();
  if (!section || !content) {
    return { error: 'section 与 content 必填', errorCode: 'MISSING_ARG', retryable: false };
  }
  if (!AGENTS_MD_TOOL_SECTIONS.has(section)) {
    return {
      error: `section 无效，可用：${[...AGENTS_MD_TOOL_SECTIONS].join(', ')}`,
      errorCode: 'MISSING_ARG',
      retryable: false
    };
  }
  if (!gateway || typeof gateway.invokeRpc !== 'function') {
    return { error: 'Gateway 未就绪', errorCode: 'GATEWAY', retryable: true };
  }
  const workspacePath = resolveWorkspacePath(a, ctx);
  if (!workspacePath) {
    return { error: '请先选择工作空间', errorCode: 'MISSING_WORKSPACE', retryable: false };
  }
  const prefs = readAgentsMdPrefs(userDataPath);
  if (prefs.mode === 'off') {
    return { error: '项目地图维护已关闭（设置 → 电脑权限）', errorCode: 'DISABLED', retryable: false };
  }

  const line = reason ? `- ${content}（${reason}）` : content.startsWith('- ') ? content : `- ${content}`;
  // 回执的 target：写到哪份文件的哪一段（同一个 section 反复改时能看出是同一处）
  const relSection = `${agentsRelativePath()}#${section}`;
  const before = await ensureAgentsMdFile(gateway, ctx);
  const merged = applySectionUpdates(
    before,
    [{ section, action, anchor: a.anchor, content: line, confidence: 0.92 }],
    { source: 'agents_md_propose' }
  );
  const applied = merged.applied || [];
  if (!applied.length) {
    // merge 找不到 anchor 之类的失败要把原因回给模型，否则它只会以为「重复了」再试一次。
    const why = (merged.skipped || [])[0];
    return {
      ok: true,
      applied: 0,
      skipped: merged.skipped || [],
      message: (why && why.reason) || '变更已存在或置信度过低，已跳过'
    };
  }
  const limits = getAgentLimits(userDataPath);
  const sizeMeta = {
    contentLength: merged.contentLength || String(merged.content || '').length,
    injectBudget: Number(limits.agentsMdMaxChars) || 0,
    removed: merged.removed || [],
    removedLines: Number(merged.removedLines) || 0,
    backupPath: merged.backupPath || ''
  };

  if (prefs.mode === 'draft-only') {
    const draftBody =
      `# AGENTS.md 维护草稿\n\n\`\`\`json\n${JSON.stringify(
        {
          before,
          after: merged.content,
          updates: applied,
          source: 'agents_md_propose',
          at: new Date().toISOString()
        },
        null,
        2
      )}\n\`\`\`\n`;
    await gwWriteText(gateway, agentsDraftRelativePath(), draftBody, ctx);
    return {
      ok: true,
      draft: true,
      applied: applied.length,
      sizeMeta,
      message: '已写入草稿 .dieyun/agents-draft.md，未修改 AGENTS.md',
      change: changeReceipt(userDataPath, {
        target: relSection,
        before: fingerprintText(before),
        after: fingerprintText(merged.content),
        effectiveFrom: 'user-accept',
        verifyWith: `fs_read_file(${agentsDraftRelativePath()})`
      })
    };
  }

  if (prefs.preview) {
    const pending = {
      before,
      after: merged.content,
      updates: applied,
      source: 'agents_md_propose',
      workspacePath,
      sizeMeta,
      at: Date.now()
    };
    await gwWriteText(gateway, AGENTS_PENDING_REL, JSON.stringify(pending, null, 2), ctx);
    return {
      ok: true,
      pending: true,
      ui: 'agents_md_preview',
      applied: applied.length,
      workspacePath,
      sizeMeta,
      message: '已打开 Diff 预览，请采纳或放弃',
      change: changeReceipt(userDataPath, {
        target: relSection,
        before: fingerprintText(before),
        after: fingerprintText(merged.content),
        effectiveFrom: 'user-accept',
        verifyWith: 'fs_read_file(.dieyun/AGENTS.md)'
      })
    };
  }

  if (sizeMeta.backupPath) {
    // 这次写入会让既有文字消失（merge 覆盖 / replace 重写 / 去重）→ 先留原文，破坏性操作必须可回滚。
    // 目录要先建：`fs.write_file` 只在**本机**分支 mkdir，SSH/SFTP 分支不建父目录 ——
    // 少了这一步，远端工作区的第一次覆盖写入会以「备份失败」告终（fail-closed 反而挡住正常写入）。
    await gateway
      .invokeRpc('fs.mkdir', withWs({ dirPath: agentsBackupDir() }, ctx))
      .catch(() => {});
    // 备份失败就不写：宁可不改，也不能一边删内容一边报「已备份」。
    const bk = await gwWriteText(gateway, sizeMeta.backupPath, before, ctx).catch((err) => ({
      ok: false,
      error: err && err.message
    }));
    if (!bk || bk.ok === false) {
      return {
        ok: false,
        error: `备份原文失败，未写入 AGENTS.md：${(bk && bk.error) || '未知错误'}`,
        errorCode: 'BACKUP_FAILED',
        retryable: true
      };
    }
  }
  const wr = await gwWriteText(gateway, agentsRelativePath(), merged.content, ctx);
  if (wr && wr.ok === false) {
    return { error: wr.error || '写入 AGENTS.md 失败', errorCode: 'WRITE_FAILED', retryable: false };
  }
  let meta = defaultMeta();
  try {
    const raw = await gwReadText(gateway, agentsMetaRelativePath(), ctx);
    if (raw && raw.trim()) meta = normalizeMeta(JSON.parse(raw));
  } catch {
    meta = defaultMeta();
  }
  meta.updatedAt = Date.now();
  meta.lastMaintenanceAt = Date.now();
  meta.contentHash = contentHash(merged.content);
  meta.coldStartDone = true;
  await gwWriteText(gateway, agentsMetaRelativePath(), JSON.stringify(meta, null, 2), ctx);
  await gwWriteText(gateway, AGENTS_PENDING_REL, '', ctx);
  return {
    ok: true,
    applied: applied.length,
    sizeMeta,
    message: buildAgentsMdReceipt(applied.length, sizeMeta),
    change: changeReceipt(userDataPath, {
      target: relSection,
      before: fingerprintText(before),
      after: fingerprintText(merged.content),
      // 项目地图是在**下一轮**装配系统提示时才进上下文，不是这一轮
      effectiveFrom: 'next-round',
      verifyWith: `fs_read_file(${agentsRelativePath()})`
    })
  };
}

module.exports = {
  executeAgentsMdProposeMain
};
