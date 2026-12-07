'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  compactionTelemetryRow,
  recordCompactionTelemetry,
  summarizeCompactionTelemetry,
  clearCompactionTelemetry,
  compactionTelemetryPath
} = require('../../src/agent/compaction-telemetry');

function tempUserDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'compaction-telemetry-'));
}

describe('compactionTelemetryRow', () => {
  it('未触发不记：低于触发线的早退每轮都会发生，记下来只会把成功率稀释成没意义的数', () => {
    expect(
      compactionTelemetryRow({
        payload: { compacted: false, triggered: false },
        startedAt: Date.now()
      })
    ).toBeNull();
  });

  it('成功：result=compacted + 记录节省量、档位与折叠条数', () => {
    const row = compactionTelemetryRow({
      payload: {
        compacted: true,
        triggered: true,
        tokensBefore: 9000,
        tokensAfter: 4000,
        level: 2,
        triggerSource: 'usage',
        foldedToolResults: 3,
        foldedTexts: 1,
        foldedImages: 2
      },
      force: false,
      startedAt: Date.now() - 1200
    });
    expect(row).toMatchObject({
      trigger: 'auto',
      result: 'compacted',
      tokensBefore: 9000,
      tokensAfter: 4000,
      savedTokens: 5000,
      level: 2,
      triggerSource: 'usage',
      foldedToolResults: 3,
      foldedTexts: 1,
      foldedImages: 2
    });
    expect(row.reason).toBeUndefined();
    expect(row.ms).toBeGreaterThanOrEqual(1000);
  });

  it('强制折叠记 trigger=force', () => {
    const row = compactionTelemetryRow({
      payload: { compacted: true, triggered: true, tokensBefore: 100, tokensAfter: 90 },
      force: true
    });
    expect(row.trigger).toBe('force');
  });

  it('触发但无可折：result=noop + reason=no_foldable（说明预算/触发比可能配错了）', () => {
    const row = compactionTelemetryRow({
      payload: { compacted: false, triggered: true }
    });
    expect(row).toMatchObject({ result: 'noop', reason: 'no_foldable' });
    expect(row.savedTokens).toBeUndefined();
  });

  it('折叠器报错：result=failed（不是 noop）+ reason=rpc_error，detail 入库前截断到 200', () => {
    const row = compactionTelemetryRow({
      payload: {
        compacted: false,
        triggered: true,
        foldSkipped: 'rpc_error',
        foldError: 'x'.repeat(500)
      }
    });
    // 失败不许混进「没事可折」：2026-12-05 BUG-5 里 64 次
    // 「未知 RPC: compaction.fold」全落成 noop，面板上看着一切正常。
    expect(row.result).toBe('failed');
    expect(row.reason).toBe('rpc_error');
    expect(row.detail).toHaveLength(200);
    expect(row.savedTokens).toBeUndefined();
  });

  it('记会话标识，且写入侧已归一化（否则读取侧按会话过滤时匹配不上）', () => {
    const withSid = compactionTelemetryRow({
      payload: { compacted: true, triggered: true, tokensBefore: 10, tokensAfter: 5 },
      sessionId: 'sess-1'
    });
    expect(withSid.sessionId).toBe('sess-1');
    expect(
      compactionTelemetryRow({
        payload: { compacted: true, triggered: true, tokensBefore: 10, tokensAfter: 5 },
        sessionId: '  sess-2  '
      }).sessionId
    ).toBe('sess-2');
  });

  it('没有会话上下文时不写 sessionId 字段（旧行与新行都不带该键）', () => {
    const bare = compactionTelemetryRow({
      payload: { compacted: true, triggered: true, tokensBefore: 10, tokensAfter: 5 }
    });
    expect(bare.sessionId).toBeUndefined();
    // 落盘形态才是关键：undefined 会被 JSON.stringify 丢掉，行里不出现该字段
    expect(JSON.stringify(bare)).not.toContain('sessionId');
  });
});

describe('summarizeCompactionTelemetry', () => {
  it('文件不存在时返回全零（不抛）', () => {
    const s = summarizeCompactionTelemetry(tempUserDir());
    expect(s).toMatchObject({
      attempted: 0,
      auto: 0,
      forced: 0,
      ok: 0,
      failed: 0,
      successRate: 0,
      savedTokensAvg: 0,
      byReason: []
    });
  });

  it('失败与空转分开数：noop（没有可折的内容）不算失败', () => {
    const dir = tempUserDir();
    recordCompactionTelemetry(dir, { trigger: 'auto', result: 'compacted', savedTokens: 10, ms: 10 });
    for (let i = 0; i < 3; i += 1) {
      recordCompactionTelemetry(dir, { trigger: 'auto', result: 'noop', reason: 'no_foldable', ms: 5 });
    }
    for (let i = 0; i < 2; i += 1) {
      recordCompactionTelemetry(dir, { trigger: 'auto', result: 'failed', reason: 'rpc_error', ms: 5 });
    }
    const s = summarizeCompactionTelemetry(dir);
    expect(s.attempted).toBe(6);
    expect(s.ok).toBe(1);
    // 只有「压了但没成」算失败；3 次 noop 单列，不许混进失败数
    expect(s.failed).toBe(2);
    expect(s.noop).toBe(3);
    expect(s.byReason).toEqual([{ reason: 'rpc_error', count: 2 }]);
  });

  it('历史行（旧版本把 RPC 失败记成 noop + detail）要按失败重判，不能继续显示成「没事可折」', () => {
    const dir = tempUserDir();
    // 2026-12-05 BUG-5 期间落盘的真实形态：result 是 noop，但 detail 里是 RPC 报错
    recordCompactionTelemetry(dir, {
      trigger: 'auto',
      result: 'noop',
      reason: 'rpc_error',
      detail: '未知 RPC: compaction.fold',
      ms: 3
    });
    // 真空转行没有 detail（只有 foldError 才写 detail），不许被误判成失败
    recordCompactionTelemetry(dir, { trigger: 'auto', result: 'noop', reason: 'no_foldable', ms: 3 });
    const s = summarizeCompactionTelemetry(dir);
    expect(s.failed).toBe(1);
    expect(s.noop).toBe(1);
    expect(s.byReason).toEqual([{ reason: 'rpc_error', count: 1 }]);
  });

  it('按次数 / 动态 / 强制 / 失败原因聚合，成功率只以触发数为分母', () => {
    const dir = tempUserDir();
    const rows = [
      { trigger: 'auto', result: 'compacted', savedTokens: 5000, ms: 1000 },
      { trigger: 'auto', result: 'compacted', savedTokens: 3000, ms: 3000 },
      { trigger: 'auto', result: 'failed', reason: 'llm_error', ms: 500 },
      { trigger: 'force', result: 'failed', reason: 'llm_error', ms: 200 },
      { trigger: 'force', result: 'failed', reason: 'content_policy', ms: 100 }
    ];
    for (const row of rows) recordCompactionTelemetry(dir, row);

    const s = summarizeCompactionTelemetry(dir);
    expect(s.attempted).toBe(5);
    expect(s.auto).toBe(3);
    expect(s.forced).toBe(2);
    expect(s.ok).toBe(2);
    expect(s.failed).toBe(3);
    expect(s.successRate).toBe(40);
    expect(s.savedTokensTotal).toBe(8000);
    expect(s.savedTokensAvg).toBe(4000);
    expect(s.elapsedMsAvg).toBe(960);
    expect(s.byReason).toEqual([
      { reason: 'llm_error', count: 2 },
      { reason: 'content_policy', count: 1 }
    ]);
  });

  it('窗口只取最近 limit 行，且破损行被跳过而不影响其余统计', () => {
    const dir = tempUserDir();
    recordCompactionTelemetry(dir, { trigger: 'auto', result: 'compacted', savedTokens: 1, ms: 10 });
    recordCompactionTelemetry(dir, { trigger: 'auto', result: 'failed', reason: 'llm_error', ms: 10 });
    // 直接追加一行坏 JSON：真实场景里进程被杀会留下截断行
    fs.appendFileSync(compactionTelemetryPath(dir), '{not json\n', 'utf8');

    const all = summarizeCompactionTelemetry(dir);
    expect(all.attempted).toBe(2);
    expect(all.failed).toBe(1);

    const one = summarizeCompactionTelemetry(dir, 1);
    expect(one.attempted).toBe(1);
    expect(one.ok).toBe(0);
  });

  it('按会话过滤：窗口是「该会话的最近 limit 次」，不被别的会话挤掉', () => {
    const dir = tempUserDir();
    // A 的三条在前、B 的五条在后 —— 若先取窗口再过滤，A 一条都剩不下
    for (let i = 0; i < 3; i += 1) {
      recordCompactionTelemetry(dir, {
        sessionId: 'A',
        trigger: 'auto',
        result: 'compacted',
        savedTokens: 100,
        ms: 10
      });
    }
    for (let i = 0; i < 5; i += 1) {
      recordCompactionTelemetry(dir, {
        sessionId: 'B',
        trigger: 'auto',
        result: 'failed',
        reason: 'llm_error',
        ms: 10
      });
    }

    // 不传 sessionId 仍是全局口径（既有调用方不受影响）
    expect(summarizeCompactionTelemetry(dir).attempted).toBe(8);
    expect(summarizeCompactionTelemetry(dir, 200, 'A')).toMatchObject({
      attempted: 3,
      ok: 3,
      failed: 0
    });
    expect(summarizeCompactionTelemetry(dir, 200, 'B')).toMatchObject({
      attempted: 5,
      ok: 0,
      failed: 5
    });
    // 窗口按会话自己的次数算：A 的最近 2 次
    expect(summarizeCompactionTelemetry(dir, 2, 'A').attempted).toBe(2);
    // 没有任何记录的会话 → 空，而不是回落到全局数字
    expect(summarizeCompactionTelemetry(dir, 200, 'C').attempted).toBe(0);
  });

  it('会话子串不误配：abc 不吞 abcd 的记录；无会话的行不属于任何具名会话', () => {
    const dir = tempUserDir();
    recordCompactionTelemetry(dir, { trigger: 'auto', result: 'compacted', savedTokens: 1, ms: 1 });
    recordCompactionTelemetry(dir, {
      sessionId: 'abc',
      trigger: 'auto',
      result: 'compacted',
      savedTokens: 1,
      ms: 1
    });
    recordCompactionTelemetry(dir, {
      sessionId: 'abcd',
      trigger: 'auto',
      result: 'compacted',
      savedTokens: 1,
      ms: 1
    });

    expect(summarizeCompactionTelemetry(dir, 200, 'abc').attempted).toBe(1);
    expect(summarizeCompactionTelemetry(dir, 200, 'abcd').attempted).toBe(1);
    // 归一化口径一致：带空格的查询值与写入值等价
    expect(summarizeCompactionTelemetry(dir, 200, ' abc ').attempted).toBe(1);
    expect(summarizeCompactionTelemetry(dir, 200, 'abc').savedTokensTotal).toBe(1);
  });
});

describe('clearCompactionTelemetry', () => {
  it('清空后汇总归零，缓冲里未落盘的行不会回灌，且后续记录照常可读', () => {
    const dir = tempUserDir();
    for (let i = 0; i < 3; i += 1) {
      recordCompactionTelemetry(dir, { trigger: 'auto', result: 'compacted', savedTokens: 100, ms: 10 });
    }
    expect(summarizeCompactionTelemetry(dir).attempted).toBe(3);

    expect(clearCompactionTelemetry(dir)).toBe(true);
    // 关键回归点：清空若只 truncate 不 flush，缓冲里的 3 行会被 summarize 的 flushLog
    // 写回来，这里就会读到 3 而不是 0 —— 即「点了清空、数字自己回来了」。
    expect(summarizeCompactionTelemetry(dir).attempted).toBe(0);

    recordCompactionTelemetry(dir, { trigger: 'force', result: 'failed', reason: 'llm_error', ms: 5 });
    expect(summarizeCompactionTelemetry(dir)).toMatchObject({ attempted: 1, forced: 1, failed: 1 });
  });

  it('没有 userDataPath 时不动手，返回 false', () => {
    expect(clearCompactionTelemetry('')).toBe(false);
  });
});
