'use strict';

/**
 * 前置条件缺失时「跳过」的**唯一出口**。
 *
 * 为什么要有它：`console.log('SKIP: ...') + return` 会让「这条链路一次都没验」
 * 变成 `npm test` 的绿色。实测（2026-12-05 模块化审查 item 3）：
 * `test:rust-agent-loop-smoke` 在没配 LLM 时 0.1s 打印 SKIP、退出 0 —— 于是
 * agent loop 唯一的端到端冒烟长期是空的；`--require-core` 也管不到它
 * （它只检 core 二进制在不在，而这条缺的是 LLM 凭据）。
 *
 * 现在的口径：
 * - 默认**失败**（exit 1），并在 stderr 说清缺什么、怎么补 —— 缺前置就是没验过；
 * - 确实「本机就是没有」时显式 `DIEYUN_TEST_ALLOW_SKIP=1`，此时打印
 *   `SKIP(allowlisted)` 并 exit 0。跳过必须是一个被记录的决定，不是默认结果。
 *
 * 用在：`test:rust-agent-loop-smoke`（缺 LLM）、`test:headless`（缺 core 产物）、
 * `test:planner-e2e`（缺 core 产物）。纯 opt-in 脚本（`DIEYUN_LIVE_SSH`、
 * `test:renderer-csp` 的浏览器）仍按各自的分支跳过 —— 它们本来就不在套件里。
 */
function skipOrFail(reason, hint) {
  const allowed = process.env.DIEYUN_TEST_ALLOW_SKIP === '1';
  const lines = [
    `${allowed ? 'SKIP(allowlisted)' : 'SKIP-AS-FAILURE'}: ${reason}`,
    hint ? `  补法：${hint}` : '',
    allowed
      ? '  已按 DIEYUN_TEST_ALLOW_SKIP=1 显式放过：这条链路本次一个断言都没跑。'
      : '  要显式放过（不推荐）：设 DIEYUN_TEST_ALLOW_SKIP=1 再跑'
  ].filter(Boolean);
  const text = lines.join('\n');
  if (allowed) {
    console.log(text);
    process.exit(0);
  }
  console.error(text);
  process.exit(1);
}

module.exports = { skipOrFail };
