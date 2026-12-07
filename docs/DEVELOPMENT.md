# 叠云 Agent 开发文档

本文档记录版本规划与发版流程。产品名：**叠云 Agent**（npm 包名 `dieyunagent`）。

**设计原则**：叠云 Agent 的代码尽量场景通用，靠 Agent 自身的工具与推理能力完成任务，避免为单一业务场景堆叠专用代码。

### 部署默认值（内网 / COS）

配置集中在 `src/deploy-config.js`，按优先级加载（后者覆盖前者）：

1. 代码内置叠云内网默认（`BUILTIN_DEFAULTS`）
2. `~/.dieyun/deploy.json`
3. 开发机可选 `deploy.local.json`（已加入 `.gitignore`）
4. 环境变量（`SERVER_URL`、`UPDATE_URL` 等，优先级最高）

外网或自建部署时，用 `deploy.json` 或环境变量覆盖即可。仓库根 [`deploy.defaults.example.json`](../deploy.defaults.example.json) 与内置默认一致，便于复制修改。

`deploy*.json` 里的 `openApi` 段（叠云四系统 URL/Key）自 2026-11 起**没有运行时消费者**：叠云 Open API 四件套不再预装，读取它的 `src/mcp/open-api-deploy-env.js` 已随之下线。要在开发机上连过去，就在设置 → 技能 → MCP 里「新增远端」填 URL + API Key（凭据存在 `mcp-secrets.json`），或在对话里让 Agent 用 `mcp_manage` 按需接入。别再往 `openApi` 段填 key —— 没人生效，还会随安装包一起分发。

---

## Agent 架构边界（阶段 2）

桌面 Agent 采用 **三层进程**，阶段 2 起统一 **`AgentRunEvent` 事件协议**（`src/agent/run-events.js`），便于后续将循环下沉 Main/Gateway。

| 层 | 目录 | 职责 |
|----|------|------|
| **Renderer** | `src/renderer/` | UI：聊天气泡、输入、Plan 进度展示；通过 `dispatchAgentRunEvent` 消费事件，**不**承载长期 Agent 内核 |
| **Main** | `src/main-entry.js`、`src/agent/coordinator.js` | Electron 壳、Worktree、LLM 代理、`AgentRunCoordinator`、手机 `AgentService` |
| **Gateway** | `src/gateway/` | 工具 RPC（fs/host/web）、SQLite 记忆、远程 SSH |

### 事件类型（`AgentRunEvent`）

`run_start` · `prep` · `trace` · `stream` · `tool` · `round_limit` · `arbitration` · `done` · `error` · `stopped`

Renderer 内：`updateSessionRunProgress(trace, …)` 为兼容层，内部转为 `trace` 事件并 `dispatchAgentRunEvent`。

### 会话上下文（共享）

`src/agent/session-transcript.js`：会话账本过滤（只保留 user/assistant）。  
`src/agent/session-context.js`：与 UI 无关的纯函数（历史投影、assistant 正文提取、弱回复落库折叠、压缩归档投影）。  
Renderer 薄封装：`renderer-agent-session.js`（绑定 `messages` 与 meta 解析）。

### 后续（阶段 3 — 已完成）

Agent 循环与 Plan 编排均在 **Main + dieyun-core**：

- Agent：`agent:rust-loop-run` → `agent.loop.*`
- Planner：`agent:planner-run` → `planner.run.*`（`src/agent/rust-planner-runner.js`）
- Renderer 仅 IPC + 事件展示；Agent/Planner loop 均在 dieyun-core（`planner-orchestrator.js` 已删除）

### dieyun-core 开发与测试

```bash
npm run cargo:test
npm run pack:dieyun-core          # 发布前重建 sidecar
npm run test:rust-agent-loop
npm run test:rust-planner-pipeline
npm run test:rust-planner-smoke  # mock LLM + Gateway 端到端
```

**AI Agent 在本仓库开发**：见根目录 [`AGENTS.md`](../AGENTS.md) 与 [`docs/AGENT-DEV.md`](./AGENT-DEV.md)。日常用 `npm run dev:fast`；改完跑 `npm test`（按 diff）或 `npm run test:agent`（全量 smoke）。Renderer 模块见 [`src/renderer/README.md`](../src/renderer/README.md)。

环境变量：`DIEYUN_CORE=0` 禁用 sidecar；开发可用 `DIEYUN_CORE_BIN=target/debug/dieyun-core.exe`。

---

## 当前版本能力（v1.3.0）

### 桌面客户端

- 无边框主界面、设置弹窗（模型 / 主题）
- 模型设置：**文本模型**、**多模态模型** 子标签；配置存 `localStorage`（`diecloud.model.settings.v1`）
- 本地 Gateway（loopback）、技能、本机控制工具
- Agent 工具轮次无硬上限，依赖用户停止 + 上下文压缩；展示**思考过程**
- 开机自启、单实例（含 Windows 命名管道兜底）、generic 自动更新

## 本地开发指引

### 打包与发布

#### 版本号

完整发布时用根目录 `build-installer.bat` 输入版本号。脚本会同步更新桌面端 `package.json` / `package-lock.json` 和手机端 `mobile-app/android/gradle.properties`（协议版号 = PC / 手机统一版号）。

`scripts\build-installer-version.bat` 是带版号辅助的同一条发布链：不带参数时会自动识别开发版版号（`package.json`）+1 patch 作为建议协议版号并预填，**回车确认或改写后才开始构建**；带参数（`build-installer-version.bat 0.1.36`）则原样透传、不再交互。版号解析与推导的单一来源是 `scripts/app-version.cjs`（CLI：`scripts/resolve-next-version.cjs`）。

#### 完整发布

```bat
cd <仓库根>
build-installer.bat 0.0.29
```

脚本会依次执行：

- 更新 PC 与手机端版本号
- 构建 Windows NSIS 安装包
- 构建 Ubuntu deb（`npm run pack:deb:remote`，跨机打到 Linux 构建机；没配 `dieyun-linux-build.local.json` / `DIEYUN_LINUX_CORE_SSH` 或加 `-SkipDeb` 时跳过）
- 构建 Android APK
- 构建无界面服务器包（`npm run build:headless` = `pack:dieyun-core:linux` → `pack:deb:headless` → 结构自检 → `publish:headless-apt` 更新本仓 apt 源目录 → 索引自检；随后把该目录 `--out` 发到站点的子路径 `<Y:>\client-electron\updates-published\apt\dieyun`，服务器侧 `apt upgrade` 即更新，见 `docs/HEADLESS.md` §8）
- 发布到 `Y:\client-electron\updates-published`（PC + Android + Ubuntu deb，deb 与 `latest-linux.yml` 成对）
- 上传到腾讯 COS（同上，deb 与 `latest-linux.yml` 成对）

> **服务器版 apt 源必须跟着发版走**：它不走桌面自动更新通道，「有没有新版本」完全等于「apt 源目录里有没有更新的 deb」。
> 这一步曾经只在文档里、脚本里根本没有 —— 结果 2026-11-08 到 12-06 之间发了 16 个版本，服务器的 apt 源一直停在
> 0.1.76，服务器上 `apt-cache policy` 与网页「检查更新」都如实报「已是最新（0.1.75）」，看着像没发版。
> 现在它是发版链第 7 步，`npm run check:contracts` 会断言它还在（`scripts/check-repo-contracts.cjs`）。

发布前确认：

| 项目 | 要求 |
|------|------|
| 构建机 Node | **≥ 22.12**（`electron@44` 的 `@electron/get` / `@electron/rebuild` / `node-abi` 要求；`pack-deb-remote` 会按 nvm 里最高版本选 node 并在低于 22.12 时当场失败）。2026-11-04 已把 `192.168.31.62` 升到 v22.23.4（`npm ci` 不再刷 EBADENGINE） |
| Y: | `Y:\client-electron\updates-published` 已映射且可写 |
| Android | `ANDROID_HOME` 可用，且手机端需要参与发布 |
| COS | `COS_SECRET_ID`、`COS_SECRET_KEY` 已设置 |

#### 本机构建

```bash
cd <仓库根>
npm run build:nsis     # 仅 PC 安装包
npm run sync:updates   # 可选：同步到 updates-published/ 供本机静态服测试
```

产物目录 `dist/`：

| 文件 | 用途 |
|------|------|
| `dieyunagent-Setup-<version>.exe` | NSIS 安装包 |
| `dieyunagent-Setup-<version>.exe.blockmap` | 增量更新 blockmap |
| `latest.yml` | 桌面端更新清单 |
| `dieyunagent_<version>_amd64.deb` | Ubuntu 安装包（跨机打包拉回） |
| `latest-linux.yml` | Ubuntu 更新清单（与 deb 成对，缺它 Linux 端不会更新） |
| `mobile/mobile-latest.json` | 手机端更新清单 |
| `mobile/dieyun-mobile-<version>.apk` | 手机端安装包 |
| `dieyun-headless_<version>_amd64.deb` | **无界面（服务器）** Debian 包：`npm run build:headless` 产出；同时被收进内网 apt 源 `release/headless-apt/pool/`（服务器侧 `apt upgrade` 即更新，见 `docs/HEADLESS.md` §8） |
| `dieyun-headless-<version>-linux-x64.tgz` | 同上，非 Debian 发行版用的 tarball |

客户端内置更新源与 `package.json` → `build.publish.url` 一致，默认 **`http://192.168.31.62:3099/`**（`UPDATE_URL` 可覆盖）。

打包后校验（`verify:asar` / `verify:remote-pack` / `verify:mcp-bundled`）**Windows 与 Linux 都跑**，
由 `scripts/build-desktop.cjs` 默认开启；校验对象按当前平台取 `<dist>/win-unpacked` 或 `<dist>/linux-unpacked`
（唯一来源 `scripts/build-dist-root.cjs:getPackagedAppDir`），排障才用 `--no-verify`。

打包**前**还有一道测试门禁：`build-desktop.cjs` 在 electron-builder 之前跑 `npm test`
（`check:contracts` + 按 git diff 选测）。默认只在 Windows 侧生效——发布链从 PC 包开始，源是同一份，
而远端构建的源码包不含 `.git`，diff 选测会退化成最小集，在那边跑只是假绿。排障才用 `--no-tests`。

#### 离线预装的 MCP（内网可用性）

`mcp-postgres`（PostgreSQL 只读）是**离线预装**：npm 包与平台二进制在构建期取好、随安装包分发到
`<resources>/mcp/bundled/mcp-postgres`，运行时既不 `npm install` 也不从 GitHub Releases 下载。
原因是该包默认在**首次使用时**才下载平台二进制，且用的是 Node `fetch` —— 内网不可达，企业 TLS
代理下即使「有网」也会 `fetch failed`（本机实测：curl 200 / Node fetch 失败）。

```bash
npm run pack:mcp-bundled     # 取产物 + 校 sha256 → build/mcp-bundled/
npm run verify:mcp-bundled   # 打包后校验安装包内产物与 registry 锁定版本/校验和一致
```

- 包名与版本的唯一来源是 `src/mcp/registry.js` 的 `mcp-postgres` 条目（`-y postgres-mcp-hardened@<ver>`），
  sha256 的唯一来源是该 npm 包自带的 `checksums.json`；**勿在别处再写一份版本或校验和**。
- 断网/内网构建：把 `postgres-mcp-hardened-<ver>.tgz` 与
  `postgres-mcp-hardened-x86_64-pc-windows-msvc.zip` 放进 `build/.cache/` 后重跑即可跳过下载（仍校 sha256）。
- `npm run dev` / `start` 会先执行 `scripts/ensure-mcp-bundled.cjs`；取不到产物只告警不阻断
  （该 MCP `defaultEnabled: false`，属可选能力）。
- 目前只做 Windows x64；新增平台改 `scripts/pack-mcp-bundled.cjs` 的 `TARGETS` 并确认随对应安装包分发。

#### 只发布已有产物

当 `dist\latest.yml` 与匹配安装包已经存在时，可以只执行发布：

```bat
scripts\publish-updates-to-y.bat
node scripts\upload-updates-cos.mjs
```

`publish-updates-to-y.bat` 会清空 `Y:\client-electron\updates-published\` 下旧文件，再复制当前版本产物，避免目录里残留多版本清单导致客户端拉错包。`upload-updates-cos.mjs` 上传成功后同样会删除 COS 上旧版 `dieyunagent-Setup-*.exe` / `.blockmap` 和 `dieyun-mobile-*.apk`，只保留本次上传的最新版（`optional/` 与 `latest.yml` 不动）。需要保留历史包时设 `COS_KEEP_OLD=1`。

#### 本地更新联调

本地开发可不必映射 Y:，用 `sync:updates` + `serve:updates` 即可：

```bash
npm run sync:updates
npm run serve:updates
```

#### Ubuntu deb 自动更新：安装在「干净进程树」里提权

`electron-updater` 的 `DebUpdater` 是在**本进程内**用 `pkexec` 提权调 `dpkg -i`。Linux 上
只要本进程带 `NoNewPrivs=1`，内核就不再认 setuid 位 → `pkexec` 退 127、只打一行
`pkexec must be setuid root`，`sudo` 同样失效；而 NNP 是线程级、**设了不能撤**，子进程还会继承。

现场（dieyun17 / Ubuntu 26.04，2026-11-04）：0.1.72 已下载 155MB、装不上，日志反复
`自动更新错误: Command pkexec exited with code 127`，之后每 20 分钟一句「更新安装包已下载，
跳过本次检查」。同机对照：这次安装（12:05:58）的 `pkexec` 是**成功**的（`auth.log` 有
`pam_unix(polkit-1:session): session opened for user root`），失败的是安装成功后
`isForceRunAfter` 自重启回来的那份实例 —— 它整棵树带 `NoNewPrivs: 1`。

所以 `src/main/linux-deb-install.js` 换了提权所在的进程树：由 `systemd-run --user`（用户实例
fork 出来的进程 NNP=0）执行 `pkexec → dpkg`，装完也用同样方式重启应用（晚 3 秒起，否则抢不到
旧实例的 Electron 单实例锁，装完反而没应用）。只有 `.deb` 走这条路——AppImage 是覆盖文件、
不需要 root。没有 systemd 用户实例时退回老路径，但 `NoNewPrivs=1` 会直接给出失败原因与
`sudo dpkg -i <包>`，不再去撞一次必定失败的 pkexec；Linux 上 `autoInstallOnAppQuit` 也关掉了，
免得「退出时再装一次」又落回进程内 pkexec（见 `src/main/app-updater.js` 的 `installOnLinux`）。

> 顺带：`chrome-sandbox` 的 SUID 位与本故障**无关**（同机 A/B：0755 与 4755 两种模式主进程
> 都是 `NoNewPrivs: 0`）。renderer 跑 `--no-sandbox` 是 `src/main/window-tray.js` 里
> `webPreferences.sandbox: false` 决定的，不是 deb postinst。

排查同类问题时先看这两处：

```bash
grep NoNewPrivs /proc/$(pgrep -f 'Agent/dieyunagent$' | head -1)/status   # 1 => 进程内提权必然失效
ls -l /run/user/$(id -u)/systemd/private                                  # 用户实例总线（干净树的来源）
```

---

## Rust 依赖升级约定（`crates/dieyun-core`）

**工具链**：`edition = "2024"`、`rust-version = "1.90"`（在根 `Cargo.toml` 的
`[workspace.package]` 声明，crate 用 `.workspace = true` 继承）。

**升级分两档，别混在同一个提交里**：

| 档位 | 命令 | 判据 |
|------|------|------|
| 补丁 / 次版本（semver 内） | `cargo update` | 跑 `cargo test --workspace --lib` 全绿即可（Rust 已拆成 5 个 crate，`-p dieyun-core` 只跑 bin） |
| 主版本 / 预发布跨段 | 手改 `Cargo.toml` 版本号 | 需单独评估 API 变更 + 预下载产物，见下 |

**已完成的升级（2026-10）**：`rusqlite 0.32 → 0.41`（`libsqlite3-sys` 0.39，FTS5 trigram 与
`auto_vacuum` 行为已由测试覆盖）、`tree-sitter 0.24 → 0.27` + `tree-sitter-javascript/python/go → 0.25`、
`base64 0.22 → 0.23`、`sha2 0.10 → 0.11`。

**升级 `tree-sitter` 时必须先跑 `treesitter::lang::tests::every_language_parses_a_minimal_sample`。**
该测试是护栏：grammar 的 ABI 超出 `tree-sitter` 支持范围时 `set_language` 会失败、
`parse_source` 返回 `None`，整条 AST 抽取就**静默**退回正则启发式 —— 表现是「符号还在、
跨文件边和调用边全没了」。`tree-sitter-rust 0.24.2` 配 `tree-sitter 0.24` 就是这个状态：
Rust 从来没走过 AST 路径，`mod util;` 的模块边一直是正则兜出来的。升到 0.27 后 AST 才真正生效，
`collect_rust` 也补上了 `mod_item`（无 body）→ 模块依赖 import（`mod:` spec 约定）。

**暂时固定在旧版的（有硬理由，不要盲目 `cargo update`）**：

| crate | 固定值 | 为什么 |
|-------|--------|--------|
| `reqwest` | `0.12` | 0.13 的 `rustls` 特性默认走 `aws-lc-rs`，它需要 `cmake` + NASM 才能构建（本机与打包机都没有）；改 `rustls-no-provider` 要在运行时装 crypto provider，改 `native-tls` 会让 Linux 产物多一条 OpenSSL 依赖。0.13 把 `rustls-tls` 特性名也改成了 `rustls`。 |

**不要随手跑 `cargo fmt`。** 仓库现有代码按旧 rustfmt 排序（`{json, Value}`），
edition 2024 的 import 排序规则会把它改成 `{Value, json}` —— 一次 `cargo fmt`
会产生整仓无关 diff。要格式化就只格式化自己新增的文件。

---

## 相关文档

- [README.md](../README.md) — 安装与监控上报

---

## 修订记录

| 日期 | 版本 | 说明 |
|------|------|------|
| 2026-06-20 | v1.3.82 | 更新为 `build-installer.bat` 统一发布流程 |
| 2026-05-21 | v1.3.18 | 补充 Y: 映射与 `publish-updates-to-y.bat` 每次发版流程 |
