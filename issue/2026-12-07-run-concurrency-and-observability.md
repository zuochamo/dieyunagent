# 会话并发写入与运行态不可观测（2026-12-07 问题单）

> 报障：小芸（叠云会计服务 AI 助理），2026-12-07 15:20，P0/P1/P2 三条 + 两条策略建议
> 取证：`%APPDATA%/dieyunagent/logs/main.log`（当日 166 次 run 起跑、6 次 freeze 快照、0 条结束记录）
> 结论分两级：**[已核实]** 有代码/日志证据 / **[待测]** 需现场数据才能定性

---

## 结论先行

问题单里「总断」的三条成因**两条成立、一条需要现场数据补证**；第四条（工具输出裁剪）**已实现，
建议只是不知道它在**。逐条：

| # | 问题单指控 | 结论 | 处置 |
|---|---|---|---|
| 1 | 同一会话新消息不取消旧 run，两个 run 并发写 | **[已核实]** Main 侧启动 run 时**没有任何排他**：`agent:rust-loop-run` / `agent:planner-run` 各自新建 AbortController 就跑，拦截全靠 Renderer 的 `sessionActiveRuns`（UI 镜像，冻结/丢事件/重载都会分叉） | **已修**：会话写入权收口 `run-cancel-registry.claimSessionRun`（abort 旧 run + **等它真正收尾**再开新 run） |
| 2 | 渲染进程 freeze 3–9 秒 | **[待测]** 取证链路本来就在：`[dieyun:renderer] freeze … payload={…longTasks[{duration, attribution}]}`。问题单里贴的只是截断版（丢了 `longTasks`），所以「卡在哪一步」这条最关键的信息没被取到 | 未改代码：先按 §3 取 `longTasks.attribution` 再动手（避免盲改渲染热路径） |
| 3 | run 生命周期不可观测（0 条 `run.end`） | **[已核实]** 除 Rust 的 `[rpc-usage] run=… round=…` 外，Node 侧**只没有**任何 run 结束日志；stall 日志甚至没接进 main.log（`setLoopRunnerLog` 只在桌面入口接） | **已修**：`runRustAgentLoop` 每条 run 一对 `run.start` / `run.end`（含 reason/rounds/tools/durationMs/supersededBy）；headless 也接上同一份日志出口 |
| 4 | 工具输出无裁剪、压缩触发晚 | **[已核实=已实现]** 落盘阈值 **8192 字**（`agent-limits.toolSpillCharThreshold`）→ `.dieyun/tool-output/`，上下文只留预览 + `outputFile`；截图 base64 走 `sanitizeToolResultForApi` 剥掉；折叠在 core 内按服务端 `usage.prompt_tokens` 触发 | 未改阈值：问题单里的「96% token 是重发」是无状态全量重发的固有成本，改阈值要有 `prompt_tokens` 实测对照（§5） |
| 5 | 语义召回端点头像超时 | **[非本仓]** `192.168.31.62:5018/v1/embeddings` 10s 超时 | 不改 |

---

## 一、[已核实] P0：Main 侧没有「一个会话一个写者」

代码证据（改动前）：

- `src/main/ipc/agent-runtime.js` 的 `agent:rust-loop-run`：进来就 `new AbortController()` + 跑，
  **不问**该会话是否已有 run；
- `planner:run` 同理（两条引擎共用一个会话的写入位置）；
- Renderer 侧唯一的拦截是 `gateSendMessage` 里的 `isCurrentSessionSending()`（`renderer-agent-send.js:61`），
  判据是 `sessionActiveRuns`（`renderer-chat-state.js:278`）——**UI 侧镜像**：
  渲染进程冻结（问题 2）、事件丢失、页面重载、从队列 `fromQueue` 发车（该分支**完全跳过**这条检查）、
  手机/频道任务，都会让它与真相分叉；
- 旧 run 的取消入口（`agent.run.cancel`）从未被「新 run」触发过：日志里 0 命中
  `cancel|abort|supersede` 与这条一致（那些词在本仓只在**用户点停止**时才出现）。

这解释了 `run-1796627220719-9zym9ly8` 能连跑 8 分 50 秒而「期间 4 次新消息各起一个 run」——
四个新 run 与它同时往同一会话写：trace 交错、正文互相覆盖、结论基于被写坏的历史继续推理。

### 修法：会话写入权（单一来源）

`src/agent/run-cancel-registry.js:claimSessionRun(sessionId, { label, abort })`：

1. 取写入权 → 若已有 owner，**先 abort 它**（`AbortController.abort(reason)`，
   `reason.code = 'RUN_SUPERSEDED'`，触发既有 `protocolAbort`：杀 shell 子进程 + `abortPending`）；
2. 返回旧 owner 的 `settled` Promise；新 run `await` 它（上限
   `agent-limits.sessionSupersedeWaitMs` = 8s，超时打 `run.supersede_timeout` 后照常开跑）；
3. `release()` 在**旧 run 的 finally 最后一行**调用 —— 只发 abort 不等收尾是不够的：旧 run 的
   收尾段（落撤回检查点 / 归档 trace / 会话目标判定）仍会写一次账本，那正是「交错」的来源。

接线：

| 文件 | 改动 |
|---|---|
| `src/agent/run-cancel-registry.js` | 新增 `claimSessionRun` / `getSessionRunOwner`（会话 → 当前 owner；被顶掉的 run 收尾时不许擦掉新 owner 的登记） |
| `src/main/ipc/agent-runtime.js` | `agent:rust-loop-run` / `planner:run` 开跑前 claim；`protocolAbort` **上移到第一个 await 之前**（否则「刚开始就被顶掉」那一下 abort 没人听）；finally 最后 release |
| `src/agent/agent-limits.js` | 新增 `sessionSupersedeWaitMs: 8000`（内部护栏，不进设置页） |
| `src/renderer/renderer-agent-rust-loop.js` | Main 返回 `{aborted:true}` 而本端没点停止 ⇒ 按「被新消息中断」收尾。**不改这段的后果**：空正文交付会往旧气泡补一句「本轮无正文」并落库 |

刻意**没有**做的：在 Renderer 判「谁该跑」、给旧 run 加「优雅降级为旁路」、给并发 run 建队列。
写者只有一个位置（Main 的 claim），Renderer 只负责把「被中断」显示出来。

**已知边界**：claim 只装在两条**宿主入口**（`agent:rust-loop-run` / `planner:run`）。频道 /
headless / 生命感走 `src/agent/main-turn-runner.js`（同一进程内的另一条装配），暂时不进这张表 ——
它们与桌面聊天撞同一会话的概率低，且各自已有单实例约束；要做就得把 claim 提到 `main-turn-runner`
（不能放进 `runRustAgentLoop`：子 Agent 也走那个函数，会把父 run 顶掉）。

---

## 二、[已核实] P2：run 生命周期现在有结束记录了

`src/agent/rust-loop-runner.js`（**每条 run 的唯一出入口**，chat / 子 Agent / planner worker /
headless / 频道共用）新增一对日志：

```
[dieyun:agent] run.start run=<id> session=<sid> source=chat model=<m>
[dieyun:agent] run.end   run=<id> session=<sid> source=chat reason=completed rounds=3 tools=7 durationMs=182340
[dieyun:agent] run.end   … reason=superseded rounds=38 tools=52 durationMs=530000 supersededBy=RUN_SUPERSEDED by rl-…
```

- `reason`：`completed` / `round_limit` / `context_overflow` / `aborted`（用户停止）/
  **`superseded`**（被新消息顶掉）/ `error`；
- supersede 的判定不靠猜：Main abort 时把 `code:'RUN_SUPERSEDED'` 放进 `signal.reason`，
  runner 只读这一个字段；
- 同一份日志出口在桌面（`electron-log`，`main-entry.js`）与服务器版（`headless/boot.js`，新增）
  都接上了 —— 此前 `RUN_STALL` 这类日志**桌面进了 main.log、服务器版一条都没有**。

诊断入口写在 `docs/LOGGING.md`「按问题查日志」表里（新增一行）。UI 侧的运行态指示 / 停止按钮
本来就有（`syncComposerForActiveSession` + `stopAgentRun`），未改。

**未做**：问题单建议的「诊断面板（当前会话 run 列表）」。理由：那是新界面，而 P0 的验收
（「1 秒内旧 run 变 superseded、后续不再写会话」）现在用**日志**即可判定；面板等 P2 的值被真正
用起来（有人查过两次）再加，避免先造一个没人看的界面。

---

## 三、[待测] P1：freeze 取证不缺，缺的是没被取到的那半截

问题单贴的四条快照只有 `silentMs / domNodes / workingSet`，**恰好丢掉了唯一的归因字段**：

```
[dieyun:renderer] freeze snapshot silentMs=8539 metrics={…} payload={"kind":"longtask","domNodes":12061,
  "longTasks":[{"start":812345,"duration":8200,"name":"self","attribution":"…"}]}
```

`renderer-freeze-watch.js` 的 `PerformanceObserver` 已经把 ≥500ms 的 longtask 记进
`longTasks[].attribution`（脚本名 / 调用点），只是问题单截断了 `payload=`。

**下一步（需要现场数据，不需要改码）**：

```bat
findstr /C:"[dieyun:renderer] freeze" main.log > freeze.txt
```

拿到 `longTasks[].duration + attribution` 后再决定动哪一段。当前可疑清单（按本仓现状排序，
**都还没验证，别按这个直接改**）：

1. `renderer-agent-rust-loop.js:472 cloneTraceSnapshot` —— 每次进度合批（40ms 一档）深拷贝**整份**
   trace；65 轮、每轮带大工具结果时是 O(n) 深拷贝 × 25Hz；
2. 思考区 / 正文的整块重建（`renderThinkingTrace` / markdown 重渲染）随历史线性变慢；
3. `domNodes=12448` 说明没有任何虚拟列表：长会话的 DOM 成本本来就是线性的。

问题单里的「批量提交 / 折叠 / 虚拟列表」三条方向都对，但要落到具体那一段，否则只是换一种卡法。
`domNodes` 与 `silentMs` 的相关性（12061→8539ms、12448→9309ms）**不能**证明是 DOM 数量导致卡顿：
两者都只是「历史很长」的代理变量。

---

## 四、[已核实] 问题 4：裁剪早就在跑，问题单的建议已经实现

- 工具输出 > **8192 字** → 全文落 `.dieyun/tool-output/`，上下文只留预览 + `outputFile`
  （`agent/tool-output-spill.js`，关卡在 `tool-gate.js`；`test:tool-harness` 有阈值两侧用例）；
- 截图 base64 **不进上下文**：`sanitizeToolResultForApi` 按工具剥掉二进制字段
  （`test/unit/computer-tool-pipeline.test.cjs`）；
- 折叠（compaction）在 core 内、按服务端 `usage.prompt_tokens` 触发，Node 不再自己预估
  （见 `docs/CONTEXT-FOLD.md`）。

所以「无裁剪直接入上下文」不成立。**96% 的 prompt token 是同一段对话反复重发**是无状态全量
重发的固有成本（问题单自己也这么写）；要判断「压缩触发点是否偏晚」，唯一可量化的口径是
请求快照里的 `usage.prompt_tokens` 与折叠事件对照（`docs/REQUEST-SNAPSHOT.md`），
不要凭单轮耗时反推。

---

## 五、验收标准对照（问题单 §八）

| # | 标准 | 现状 |
|---|---|---|
| 1 | 新消息 1 秒内旧 run 变 `superseded`，后续不再写会话；`run.end` 齐全 | **可判定**：`run.superseded`（旧 run 被 abort 的时刻）+ 旧 run 的 `run.end … reason=superseded` + 其后再无该 runId 的 `[rpc-usage]`。代码侧：abort 同步发出，等待上限 8s（正常 < 1s） |
| 2 | 30 条以上会话连续流式 60s 无 `silentMs > 1000` | **未达成**（P1 未修，等 §3 数据） |
| 3 | 诊断面板列出 run | **未做**，日志已具备等价信息（§2） |
| 4 | 单轮上下文增长速率下降 ≥30% | **口径问题**：需先量当前 `prompt_tokens` 基线（§4） |

---

## 六、测试

- `test/unit/session-run-claim.test.cjs`（新增 5 条）：无旧 owner 直接取权 / 顶掉时旧 owner 收到
  `RUN_SUPERSEDED` 且新 run 等它收尾 / 被顶掉的 run 收尾不清掉新登记 / 跨会话互不影响 /
  连开三条只顶掉当前那条；
- `scripts/test-rust-loop-runner.cjs`（新增 `testRunLifecycleLogs`）：正常收尾必须有一对
  `run.start`/`run.end` 且带 `reason=completed rounds= tools= durationMs=`；被顶掉的必须是
  `reason=superseded … supersededBy=…`；
- 回归：`npm run test:unit`（289 文件 / 2738 条）、`npm test`（34/35 套；`test:rust-agent-loop-smoke`
  因本机无 LLM 凭据按 allowlist 跳过）、`check:js`、`check:renderer`、`test:main-shell`、
  `test:agent-limits`、`test:rust-loop-runner`。

---

## 七、负向清单（别再犯）

- **别把「同一会话只许一个 run」交给 Renderer 判**：`sessionActiveRuns` 是 UI 镜像，冻结 / 丢事件 /
  重载都会分叉；而且 `fromQueue` 那条路根本不过它。写入权只能在 Main。
- **别只发 abort 不等收尾**：旧 run 的 finally 仍会写一次账本（撤回检查点 / trace 归档 / 目标判定），
  那正是「交错」的来源。`settled` 必须在 finally 最后一行 resolve。
- **别在 Renderer 给 `{aborted:true}` 走正常交付**：空正文交付会往旧气泡写「本轮无正文」并落库。
- **别用「日志里没有 cancel/abort 字样」当「没取消过」的证据**：取消路径历来不打这些词；
  要看 `run.end reason=`。
- **别为 run 结束再写第二份日志出口**：`runRustAgentLoop` 是每条 run 的唯一出入口，桌面与 headless
  只做「把日志接到哪里」。
- **别在没拿到 `longTasks.attribution` 之前动渲染热路径**：现在所有关于 freeze 的推断都还只是
  「历史很长」的代理变量。
