# docs/archive/ — 归档规则

这里放**已经没人会照着改代码**的历史文档。判断标准只有一条：

> 文档里写的路径 / 函数 / 数字，还会不会被**代码、测试、脚本或 `docs/` 里的现行台账**引用？

- **会 → 留在 `docs/`**。已有实现的设计记录（`*-PLAN.md` 里带「已实施」的那些）、审查台账（`CODE-CLEANLINESS-REVIEW-*` / `DEFENSIVE-CODE-AUDIT-*` / `MODULE-CHAOS-REVIEW` / `REDUNDANCY-REVIEW-*`）都属于这一类：`AGENTS.md` 与后续审查按「§ / :行号」引用它们，搬走等于让引用集体失联。
- **不会 → 可以进 `docs/archive/`**。典型是：一次性测试报告（`TEST-REPORT-*`）、做过的对照 / 选型比较、已经被后来者取代的旧方案。

## 搬迁时必做

1. **改完全部引用**再搬：`grep -r "<文件名>" --include=*.js --include=*.cjs --include=*.rs --include=*.md --include=*.json .`（`node_modules` / `target` / `dist` / `build` 除外）。
2. 搬完跑一次漂移检查，确认没有新死链：

   ```bash
   node docs/audit/2026-11-cleanliness/tools/doc-path-drift.cjs
   ```

   该脚本只扫 `AGENTS.md` 与 `docs/*.md`（不含本目录），退出码非 0 = 还有真漂移。
3. 不要往这里塞「暂时不用的源码 / 构建产物」—— 归档是文档的事，产物走 `.gitignore`。
4. **`issue/` 下的记录不搬这里**。它们是源码注释里的结论出处（`src/undo/*`、`renderer-chat-history.js` 等处按 `issue/<日期>-<主题>.md` 路径引用），搬走等于把注释里的证据改成死链；要清理就整条链一起改。

## 现有内容

| 目录 / 文件 | 说明 |
|---|---|
| `2026-10-22-agent-output-truncation.md` | 工具输出截断的一次性分析 |
| `BACKGROUND-TASK-NOTIFY-COMPARISON.md` | 后台任务通知方案对照（已选型） |
| `DESIGN-CONTRADICTION-PLAN.md` | 早期设计矛盾清单（已处理） |
| `TEST-PLAN-2026-11-18.md`、`TEST-REPORT-2026-1*.md` | 各次全量测试的计划与报告快照 |
