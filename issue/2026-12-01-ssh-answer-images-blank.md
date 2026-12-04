# SSH 会话里「回答区不出图」

> 报障时间：2026-12-01（内网同事，SSH 会话指向 Linux 主机）
> 取证材料：`%APPDATA%/dieyunagent/diecloud-memory.sqlite`（501 行 `agent_traces` / 5144 条工具行）、
> 桌面端渲染逻辑（`src/renderer/renderer-answer-figures.js` / `renderer-artifacts.js`）、
> 同事自查（`issue.txt` / `1.txt`，含桌面端 asar 的判定复刻）
> 结论分两级：**[确定]** 有实测/代码证据 / **[推断]** 现象确定、成因靠阅读得出

---

## 结论先行

「回答不出图」不是一条链，是**三条互相独立的缺口**；同一个症状在三种输入下表现一致（一片空白）。

| # | 缺口 | 证据强度 | 谁受影响 |
|---|------|----------|----------|
| 1 | **本轮媒体条读错字段**：渲染侧读 `tool.result.imagePaths`，而工具行只把凭证放在 `tool.imagePaths`（`result` 从不进渲染层） | [确定] | 所有环境的 `computer` / `browser_observe` / MCP 截图（自 2026-11-04 上线起就没生效） |
| 2 | **`\\?\` 扩展长度前缀没剥**：`std::fs::canonicalize` 在 Windows 上吐 `\\?\C:\…`，Node 侧 `isPathInside` 比不中白名单根 → 判成「不是本机副本」→ SSH 会话里被发去远端找 `C:\Users\…` | [确定] 同事复刻 + 本机账本里确有该形态 `imagePaths` | 本机图片（`local:` 读图 / tool-output 副本） |
| 3 | **路径命名空间被判错**：(a) `local:` 被当成 URL scheme 拒掉；(b) 宿主副本虚拟路径 `.dieyun/tool-output/…`（字节在**本机** userData）被渲染层拼成远端根 | [确定] 本机复现脚本 | 仅 SSH 会话（本地会话不会出现 `local:`，相对路径也能被 cwd 解析） |

叠加第四条体验问题：**读失败时静默 `el.remove()`**，界面连一句话都没有 —— 这是「一片空白、无法自查」的直接来源。

---

## 一、[确定] 本轮媒体条读了一个渲染层永远拿不到的字段

`renderer-answer-figures.js#traceToolMediaPaths` 读 `tool.result.imagePaths`，
但工具行只做 `liftToolImagePaths(tool, t.result)` → 写的是 `tool.imagePaths`：

```
git show 52bc6f7:src/renderer/renderer-agent-rust-loop.js   # 工具行构造：只有 liftToolImagePaths，没有 result
git show 52bc6f7:src/renderer/renderer-answer-figures.js    # traceToolMediaPaths 一开始就读 result.imagePaths
git log -S"result: t.result" -- src/renderer               # 空：渲染层从来没有把 result 放进工具行
```

本机账本口径（5144 条工具行）：带 `result` 的 1604 条**全部来自 Main 写账本的轮次**
（`alive_*` / `host_exec` / `fs_*`，即生命感 / 计划那类），普通对话轮一条都没有；
`imagePaths` 有 238 条，正是对话轮。

**没受影响的三条通道**（这也解释了「为什么以前能显示」）：
① 正文 markdown `![](路径)`；② `browser_screenshot` 的 `args.filePath`；③ 模型用
`fs_read_file` + `encoding=base64` 读过这张图（`isImagePreviewToolCall`）。

---

## 二、[确定] `\\?\` 扩展长度前缀（同事自查，技术上完全正确）

链路：`dieyun-base/config.rs:normalize_path`（`std::fs::canonicalize`）→
`assert_allowed_path` 原样返回 → `dieyun-runtime/src/fs_ops.rs:read_file` 的
`ReadFileResult.path` 带着前缀出 Rust → 模型/渲染层拿到 `\\?\C:\…`。

Node 侧 `host-sidecar.js:isPathInside` 用 `path.resolve` 归一，**不剥前缀**，于是：

```
isPathInside(tool-output, \\?\c:\…\tool-output\vision\17\x.png) = false   ← 误判
isPathInside(tool-output, c:\…\tool-output\vision\17\x.png)     = true
```

误判后 `artifact.read_file` 落到 `getRemoteFs().readFile()` → 远端 Linux 找 `C:\Users\…` → ENOENT。

**一处需要更正的旁证**：同事记录里「第一关 `isRenderableAnswerMediaPath` 就返回 false，连占位都不生成」
不成立。判据是 `!DRIVE_RE && SCHEME_RE` —— `\\?\C:` 既不是盘符也不是 scheme，两个 test 都是
false，于是**不触发拒绝**，最终 `answerFigureExtOk` 通过、返回 `true`（已用 `new Function` 装载
真实实现实测）。所以占位是**建了又被异步失败移除**的（`fillAnswerFigure` 的 `el.remove()`），
不是没建。结论不变（根因在读盘那侧），但**别去改 `ANSWER_FIGURE_DRIVE_RE`** —— 那会把
「病态路径形态」当成渲染问题处理，真正的修复点是 `resolveHostSidecarLocalPath`。

---

## 三、[确定] 命名空间在 SSH 会话里被判错

- `local:C:\…`（SSH 会话里读本机图片的必备写法，`gateway/host-local.js`）被
  `ANSWER_FIGURE_SCHEME_RE` 当 URL scheme 拒掉；
- 读字节走的是 `artifact.read_file`，那个 RPC **不认 `local:`**（只有 `fs.read_file` 的
  `resolveFsTarget` 认全本机 / 远端 / `local:` / 宿主副本四种命名空间）；
- `resolveArtifactReadPath` 还会把 `.dieyun/tool-output/vision/…`（字节在**本机** userData）
  拼到远端根上：本机复现 → `/run/media/…/proj/.dieyun/tool-output/vision/ab/abc.png`，
  而本地会话原样通过。

---

## 四、修法（已实施）

| 文件 | 改动 |
|---|---|
| `src/renderer/renderer-answer-figures.js` | 媒体凭证改读 `tool.imagePaths`（保留 `result.*` 兼容 Main 写账本的轮次）；判 scheme 前先剥 `local:`；读失败不再 `remove()`，改为「文件名 · 图片读不出来」+ `console.warn{code,message,path}` |
| `src/agent/live-loop-trace.js` | `CARD_TOOL_KEYS` 补 `imagePaths`（子 Agent 卡片不再丢凭证） |
| `src/renderer/renderer-artifact-diff-view.js` | `resolveArtifactReadPath` 不再做工作区映射（归属判定交回 Gateway 的 `resolveFsTarget`） |
| `src/renderer/renderer-artifacts.js` | 图片 / Office 字节改以 `fs.read_file` 为首选，`artifact.read_file` 退为 handler 缺失兜底 |
| `src/renderer/styles.css` | 新增 `.answer-figure-unreadable`（虚线框，不留空框） |
| `crates/dieyun-base/src/config.rs` | 新增 `strip_win_extended_prefix()` / `display_path()`：对外吐路径一律去 `\\?\`（含 UNC） |
| `crates/dieyun-runtime/src/fs_ops.rs` | `read_file` 的 `path` 走 `display_path` —— 新结果不再泄漏前缀 |
| `src/agent/host-sidecar.js` | 接收侧容忍（旧账本 / 旧 trace 已存着带前缀的 `imagePaths`）：`resolveHostSidecarLocalPath` 与 `isPathInside` 都先剥前缀；白名单未放宽 |
| `src/agent/tool-bridge-main.js` | `local:` 读图的凭证保留 `local:` 前缀（不再回传 `\\?\` 形态的 `raw.path`） |

### 4.1 自查补的三处（修完回看自己改的东西时打回来的）

| # | 问题 | 补法 |
|---|------|------|
| 1 | **「读不到」时把 `<img>` 删了** → 通道恢复后的重试必然失败（`fillAnswerFigure` 找不到 img 就 `fig.remove()`） | 失败只**藏**不删（`img.hidden = true` + 清 src），补上时恢复可点 |
| 2 | **通道未就绪被永久标成「图片读不出来」**：开 SSH 会话时远端还在重连，一屏图全被写死成失败，且不会自己恢复 | 复用附件读图那套口径：`isTransientChatImageError` 判 `SSH_NOT_CONNECTED` / `REMOTE_TARGET_UNRESOLVED` / `GATEWAY_UNAVAILABLE` → 文案「等待远端连接，连上后自动显示」+ 排队等 `gateway:ssh-reconnected` 补读一次 |
| 3 | **`dieyun-media://` 仍走 `artifact.read_file`**：渲染层已放行 `local:` 媒体路径，但那个 RPC 不认 `local:` → 音视频恒定播不了（退成「用系统播放器打开」） | 媒体分块改走 `fs.read_file`（命名空间权威同一份），`test/unit/media-protocol.test.cjs` 的断言同步 |

另补一条同族的稳健性（顺手在同一个状态机里）：**显式空 trace 的事件不许清空已流出的思考**
（`createAgentRunEvent` 对缺省 trace 给 `undefined` 不覆盖，但调用方传 `[]` 时会落进赋值分支；
一轮里出现一次就够把思考区清空，观感与 prep 覆盖完全一样）。

测试：`test/unit/renderer-answer-figures.test.cjs`（新增 2 条：落库形状 `imagePaths` 无 `result`、`local:` 可渲染）、
`test/unit/artifact-read-namespace.test.cjs`（新增）、`test/unit/host-sidecar-extended-path.test.cjs`（新增）、
`test/unit/renderer-answer-figure-retry.test.cjs`（新增 2 条：通道类失败保留节点 + 重连补读）、
`test/unit/agent-run-events-prep.test.cjs`（新增 1 条：空 trace 不清思考）、
`crates/dieyun-base/src/config.rs` 内 2 条 Rust 单测。

---

## 五、验证口径（给报障人）

重建 core（`npm run pack:dieyun-core`）+ 重建 renderer 后，在 **SSH 会话**里：

1. 让 agent 截一张图并作答 → 回答下方应出现缩略图（缺口 1）；
2. 让它处理一张**本机**图片（`local:…` 路径）→ 应出图；`fs_read_file` 返回的 `path` 应是干净的 `C:\…`（缺口 2）；
3. 让它把图写成 `![](路径)` → 干净盘符、`local:`、`.dieyun/tool-output/…` 三种写法都应出图（缺口 3）；
4. 故意给一个不存在的图片路径 → 应显示「文件名 · 图片读不出来」（不再是一片空白），
   devtools 里能看到 `[answer-figure] 图片读取失败 {code,message,path}`。

---

## 六、负向清单（别再犯）

- **别用 `ANSWER_FIGURE_DRIVE_RE` / `SCHEME_RE` 去挡 `\\?\`**：那是读盘侧的名字空间问题，改渲染判定只会把「能修的」变成「不尝试」。
- **别在渲染层再拼一份「这台机器还是那台机器」的判定**：`fs.read_file` 的 `resolveFsTarget` 是唯一来源。
- **别再往工具行塞整包 `result`**：那是 IPC 与卡片体积的老问题；要的是凭证（`imagePaths`）能在整形/落库里活下来。
- **读图失败不许静默**：`el.remove()` 让「有图但读不出来」和「本来没有图」在界面上长得一模一样。
- **别再让 Rust 把 `canonicalize` 的结果直接交给外人**：内部比较用 canonical，对外一律 `display_path`。
- **别在失败时删 DOM 节点**：删了就没法重试（本轮自查里真踩了一次：`<img>` 删掉 → 重连后必然 remove）。
- **别把「通道还没就绪」写成「读不出来」**：前者会自愈，后者是终态；两者文案必须分开。
- **读字节的 RPC 只有一条**（`fs.read_file`）：`artifact.read_file` 不认 `local:`，媒体协议也别再用它。
