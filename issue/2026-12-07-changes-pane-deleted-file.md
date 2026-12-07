# 变更面板点开「已删除文件」显示 `无法加载 diff：ENOENT …`

> 报障时间：2026-12-07（Windows 客户端 + SSH 远端工作空间，0.1.91）
> 取证：`%APPDATA%/dieyunagent/undo-sessions/s-*.json`（`turn-1796624354151.touchedPaths[15]`）、
> 远端 worktree（文件已被删）、渲染层读盘链路（`renderer-changes-pane.js` / `renderer-artifact-diff-view.js`）
> 结论分两级：**[确定]** 有实测/代码证据 / **[推断]** 现象确定、成因靠阅读得出

---

## 结论先行

不是一条链，是**三层叠加**；核心是第 2 条 —— 变更面板的读盘走了一个「不知道文件是否存在」的读口。

| # | 缺口 | 证据强度 |
|---|------|----------|
| 1 | **列表是历史轨迹**：行来自 trace「这一轮写过哪些文件」，生成时不校验文件还在不在 → 删掉后条目残留 | [确定] `collectTraceEntryFileChanges` / `sessionArtifacts` 只记录写入，不 stat |
| 2 | **新增文件的 diff 必须读当前内容**，而那条读口是 `artifact.read_file` —— 远端分支直接 `fsp.stat`，原样抛 `ENOENT: … stat '…'`；`fs.read_file` 早就把同一件事归一成稳定错误码 `FILE_NOT_FOUND`，这条路径没接上 | [确定] `minimal-gateway-host.js#readFile` + `gateway/handlers/fs.js#annotateMissingPathError` |
| 3 | **面板把 `e.message` 原样打到界面**，用户据此判「diff 渲染坏了」，白排查一轮 | [确定] `showSessionChangePreview` 的 catch 末行 |

---

## 一、[确定] 为什么「新增文件」一定要读盘

新增行（`+115 / -0`）没有 git 基线 patch，`showSessionChangePreview` 只能把**当前内容**读回来
合成左右对比（`readArtifactFileText` → `renderChangesPaneDiffPreview`）。文件已被 `rm` 掉，于是：

```
ENOENT: no such file or directory, stat '/run/media/…/worktrees/sess-210cec2f/main/.dieyun/tmp/patch_split.py'
```

**同仓早有一条正确的对照**：`git/scm-service.js#readWorktreeSafe` 明确 catch 掉读失败、按内容为空处理，
注释写的是「文件被删 / 无权限：按内容为空处理，让 diff 仍能显示删除」。设计意图本就容忍文件消失，
artifacts 读路径漏了同样的处理。

## 二、[确定] 读口选错：`artifact.read_file` 没有「文件不存在」的错误码

两条读口对同一件事的说法：

| RPC | 命名空间（`local:` / 宿主副本 / 远端） | 文件不存在 |
|---|---|---|
| `fs.read_file` | 全（`resolveFsTarget` 唯一来源） | `FILE_NOT_FOUND`（`path-policy.isPathMissingError` 归一） |
| `artifact.read_file` | 不认 `local:` | 原样 `ENOENT: … stat '…'` |

这与 2026-12-01「SSH 会话回答不出图」是同一处漂移：那次只把**字节**读口改成了 `fs.read_file`，
**文本**读口仍留在旧口径（`issue/2026-12-01-ssh-answer-images-blank.md` §4）。渲染层于是只能靠
正则猜文案 —— 而三个方言（本机 `ENOENT` / SFTP 状态码 / 远端 RPC）的清单只该有一份。

## 三、[确定] 附「前导点丢了」的疑点：不成立

报障附注说报错里是 `main/dieyun/tmp/…`（无前导点）。同一条记录在「现象」里贴的报文是
`main/.dieyun/tmp/patch_split.py`，**带点**；读路径上也找不到任何会剥掉前导点的实现：

- `resolveArtifactReadPath` 只会在 `pathsMatch` 命中时换成**更长**的那条路径，不做字符串改写；
- `applyWorkspaceArtifactPath` 只做「按工作区根重新拼」，`joinPosixPath` / `normalizeRelPath`
  只动分隔符与首尾斜杠；
- 采集侧 `collectTraceEntryFileChanges` 用的 `editToolFilePath` 原样返回 `args.filePath`。

⇒ 视作转述时的截断（`issue` 附注自己也写了「也可能只是日志截断」）。修完之后界面显示的是
**会话账本里的真实路径**，这件事不再有观察空间。

---

## 四、修法（已实施）

| 文件 | 改动 |
|---|---|
| `src/renderer/renderer-artifact-diff-view.js` | 新增 `readArtifactFileRpc`：产物读盘的**唯一实现**（`fs.read_file` 优先、`artifact.read_file` 只作老 Gateway 兜底），文本 `readArtifactFileText` 改走它；新增 `isMissingArtifactReadError`（认 `FILE_NOT_FOUND`，文案兜底只为老方言） |
| `src/renderer/renderer-artifacts.js` | `readArtifactFileBase64` / `readArtifactTextFile` 同走 `readArtifactFileRpc`（三处克隆收成一份，`docs/audit/2026-11-cleanliness` 记的就是这对克隆）；缺文件从 `missing` 正则改用同一份判据；文件页「读取失败: ENOENT…」→「文件已删除，无法预览」 |
| `src/renderer/renderer-changes-pane.js` | 新增 `showDeletedChangeNotice`（终态文案 + 行标灰 `is-missing`）；catch 里先试 worktree / trace 正文，仍读不到且属于「文件已不存在」才走它；`getSessionChangeRows` / `syncChangesListRoundRows` 过滤本应用自有目录（见 §4.1） |
| `src/renderer/renderer-artifacts-session.js` | 新增 `AGENT_METADATA_DIR` + `isAgentMetadataArtifactPath`：`.dieyun/` 不是工作区内容（判据只此一份，只认目录段） |
| `src/renderer/styles.css` | `.artifacts-file-item.is-missing`（灰 + 划线，仍可点回复看说明） |

### 4.1 为什么连 `.dieyun/` 一起挡

报障的第 3 条建议是「把 `.dieyun/tmp` 等工具临时目录加进忽略名单」。这里没有列一串子目录，
而是挡整个 `.dieyun/`：**它本来就不是工作区内容**（索引 / worktree / 工具临时文件 / 落盘的大输出，
见 AGENTS.md「数据路径」）。另外两个来源早就这么做了 —— `gateway/artifact-scan.js` 的
`ARTIFACT_SKIP_DIRS` 与目录浏览都不进 `.dieyun`，只有 trace 驱动的变更行漏了这层，于是
「临时脚本用完即删」的 `.dieyun/tmp/*.py` 会永远挂在面板里（点开还只能报文件已删）。

过滤**只作用于变更列表**：思考轨迹仍如实记录那次写入（那是事实，不该抹掉）。

**刻意没动的**：「产物」页（`renderer-artifacts-panel.js`）仍会列 trace 里的 `.dieyun/…` 行。
那页回答的是「本会话产出过什么」，与「变更评审」不是同一个问题；点开它现在也只会看到
「文件已删除，无法预览」（同一份判据），不再有原始 fs 报错。要收，等那条口径被明确提出再说。

---

## 五、验证口径

`npx vitest run test/unit/artifact-read-namespace.test.cjs test/unit/renderer-changes-deleted-file.test.cjs`
（新增 8 条：读口顺序、老 Gateway 兜底、错误码透传、缺失判据、`.dieyun` 行过滤、终态文案与行标灰），
外加 `npm run check:renderer` / `npm test` / `npm run test:unit`。

手工复现（SSH 会话）：让 Agent 在 `.dieyun/tmp/` 写个脚本再 `rm` 掉 → 变更面板**不再出现**这一行；
把一个**真实工作区文件**写出来再删 → 点开显示「文件已删除，无法预览：<路径>」，该行标灰，
不再出现英文 fs 报错。

---

## 六、负向清单（别再犯）

- **别在渲染层再写一份「哪些方言算文件不存在」**：判据是 Gateway 的 `path-policy.isPathMissingError`，
  渲染层只认它归一出来的 `FILE_NOT_FOUND`。
- **别让新的读盘调用直接问 `artifact.read_file`**：它不认 `local:`、也没有缺失归一；读盘一律走
  `readArtifactFileRpc`。
- **别为「文件已经没了」抛原始 fs 报错**：那是终态，说人话（`showDeletedChangeNotice`）。
- **别把 `.dieyun/` 下的行当成「工作区变更」**，也别顺手把 `dist/` / `node_modules/` 一起挡掉 ——
  那些是被 Agent 改坏时要看的东西，挡掉等于把评审对象藏起来。
- **别在变更列表里做「磁盘存在性探测」**：一次一行 stat，在 SSH 会话里就是一屏几十趟往返；
  终态在读失败那一刻就知道。
