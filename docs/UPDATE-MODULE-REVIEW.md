# 升级模块全面审查（桌面自动更新 / Linux deb / 服务器版 apt / 手机端 / 发布链）

审查对象：`src/main/app-updater.js`、`src/main/linux-deb-install.js`、`src/update-bootstrap/**`、`src/renderer/renderer-update.js`、
`src/headless/desktop-turn.js#checkUpdateFromBrowser` + `src/headless/desktop-ui.js`（更新部分）、`src/deploy-config.js` / `src/main/app-config.js`（更新源）、
`build/installer-progress.nsh`、发布链脚本（`scripts/build-installer-ui.ps1`、`publish-updates-to-y.bat`、`upload-updates-cos.mjs`、`sync-updates-from-dist.mjs`、`update-static-server.mjs`）、
`mobile-app/android/.../MainActivity.java#checkForUpdates`。

方法：逐文件读代码 + 回到 `node_modules/electron-updater` 核对真实语义（`main.js` 的更新器选择、`BaseUpdater.installerPath`、`LinuxUpdater.installerPath` 的转义）+ 交叉核对调用方与发布产物（`dist/win-unpacked/resources/app-update.yml`）+ 跑模块测试。

---

## 一、总体判断

**架构是清楚的，单一来源基本成立；问题集中在「畸形配置」与「失败之后」两条路径上 ——
也就是没人天天走、但一旦走了就会静默卡住或说错话的那些分支。**

好的部分（都有落点）：

| 项 | 落点 |
|---|---|
| 状态唯一来源 | Main `app-updater.js` → `app:update-state` → `renderer-update.js`（标题栏 + 关于页都只认这一份） |
| 三档安装执行按平台分流，各有注释说明为什么 | Windows 引导进程；Linux deb 干净进程树；AppImage/其它 `quitAndInstall` |
| 提权不在本进程内做（`NoNewPrivs=1` 现场记录） | `src/main/linux-deb-install.js` 顶部实测记录 + `test-linux-deb-install.cjs` 钉参数形状 |
| 失败必须让人看见 | `installErrorState` 带可照抄的 `sudo dpkg -i <包>`；标题栏 error 不静默 |
| 服务器版不自建更新客户端 | `desktop-turn.js#checkUpdateFromBrowser` 只做只读 `apt-get -s`，真装交管理员 |
| 发布产物成对校验 | `publish-updates-to-y.bat` / `upload-updates-cos.mjs` 都要求 deb 与 `latest-linux.yml` 版本一致才发 |
| 进度窗配色/尺寸只有一份 | `install-runner-script.js` 的 `UI_SCALE` / `UPDATE_WINDOW_PALETTES`，`update-window-theme.test.cjs` 钉住 |

本次修掉 13 条（见 §二）。**没有发现「同一条语义在两处各写一遍」的结构性问题** —— 这个模块的重复不在实现，而在「谁有权说结论」被越界改写（§2.3、§2.4）。

---

## 二、已修（按严重度）

### 2.1 【P1】空更新源被归一化成 `/`，客户端每次启动都先撞一次假源

- **症状**：只配了备用源（或把 `updates.primaryUrl` 显式置空）的客户端，启动后第一次检查必然失败一次，日志里一行错误、界面先闪一下失败，然后才切到备用源。一个源都没配时更糟：定时检查照跑，`/` 永远失败，每 20 分钟 + 每 15 分钟各撞一次。
- **根因**：`normalizeUpdateFeedUrl('')` 补成 `'/'`（`app-updater.js:24` 旧实现），于是「没有源」被表达成了「本机根目录这个源」。`getUpdateFeedCandidates` 又无条件把主源放进候选的第一位。
- **修法**：空值一律保持 `''` 且不进候选（`app-updater.js:24-45`）；`getActiveUpdateFeedUrl()` 无候选返回 `''`（`:85`）；`setupAutoUpdater()` 无源直接返回，不 `setFeedURL`、不排定时器（`:465-472`）；`checkForUpdatesNow()` 无源时如实回报「未配置更新源」（`:170-177`）。`main-entry.js` 里那条重复日志删掉（结论归会跳过检查的那一处）。
- **验证**：`scripts/test-app-updater-feeds.cjs`（新增「空值/仅备用源/零源」三例）+ `test/unit/app-updater-state.test.cjs`。

### 2.2 【P1·潜在】Linux 上把 shell 转义串当成文件路径

- **症状**：一旦「已下载安装包的目录」里出现空格，`dpkg -i` 会收到一个不存在的名字，自动安装永远失败。
- **根因**：`autoUpdater.installerPath` 在 Linux 上是 `LinuxUpdater` 为**拼 shell 命令行**准备的转义串（`space → "\ "`、`\ → \\`，见 `electron-updater/out/LinuxUpdater.js:19-22`），不是路径。`getPendingInstallerPath()` 却优先取它，再经 `shellSingleQuote` 包一层 → 双重转义。
- **为什么一直没爆**：缓存目录取自 `app-update.yml` 的 `updaterCacheDirName: dieyunagent-updater`（`dist/win-unpacked/resources/app-update.yml` 实测），没有空格；缺这一项时 electron-updater 退回 `app.name`＝「叠云 Agent」（**带空格**），也就是这个坑随时会因为一次打包配置变化而生效。
- **修法**：优先取 `downloadedUpdateHelper.file`（原始路径），`installerPath` 只作兜底（`app-updater.js:213-234`）。

### 2.3 【P1】「已下载」盖掉「安装失败」

- **症状**：自动安装失败后打开「帮助 → 关于」，看到的是「已下载，可以安装并重启」，失败原因与手动安装命令一起消失；再点一次「检查更新」，20 分钟后界面又翻回错误 —— 两个来源互相打架。
- **根因**：渲染层 `refreshUpdateState` 的条件是 `st.pending && phase !== 'ready'`（旧 `renderer-update.js:205`），把 `phase:'error'` 也翻译成 ready。它的本意只是「Main 还没报过任何阶段」。
- **修法**：`st.pending && !phase` 才翻译成 ready，其余原样显示 Main 说的话（`renderer-update.js:199-218`）。

### 2.4 【P2】失败记录粘住，没有任何「重新试一次」的清理点

- **症状**：安装失败 → `lastInstallError` 一直在 → 之后每次周期检查都推同一条错误，即使用户已经从关于页点了「检查更新」（界面变 ready），20 分钟后又被翻回去。
- **修法**：用户显式动作 = 重新尝试。`showRestartUpdateDialog()`（`:236-247`，只有「刚下载完」和「用户点检查更新」两个调用方）与 `installPendingUpdate()` 开头都清掉该记录（`:393-397`）；真的再失败 `failInstall` 会重记一条。
- **没做的**：没有加「重试 N 次后放弃」「退避表」这类机制 —— 失败原因、手动命令、重试按钮都已存在，再加状态只会多一处要维护的真相。

### 2.5 【P2】状态快照跨阶段残留 `version` / `percent`

- **症状**：一次「下载完成 → 装不了 → 再检查已是最新」之后，「关于」页的 idle 文案旁边挂着上一轮的版本号与 `100%`，标题栏也可能把旧版本号说成新版本。
- **根因**：`sendUpdateUiState` 用上一份快照打底（`...(lastAppUpdateState || {})`），而 `version/percent/…` 只属于下载/就绪/失败态。
- **修法**：进入 `checking` / `idle` 时清掉 `version / percent / transferred / total / manualCommand / installerPath`（`app-updater.js:139-163`）。

### 2.6 【P2】失败重试与周期检查互不知情

- 手动/定时检查刚成功，15 分钟前那次失败留下的 `updateRetryTimer` 还会再撞一次同样的源（一次网络抖动 = 两次请求 + 两段日志）。
- **修法**：每一轮检查开始先 `clearUpdateRetryTimer()`（`:178-180`）。electron-updater 自己会对「已在检查中」去重，所以这里只处理计时器，不新增在途标志。

### 2.7 【P2】服务器版「检查更新」用 `spawnSync` 冻住整个服务进程

- **症状**：`apt-get -s`（预算 20s）+ `apt-cache policy`（15s）是同步跑的；服务端一个进程服务所有手机端会话、Agent 轮次与 Gateway RPC，点一次「检查更新」最长可让全场停摆半分钟。
- **根因**：与本仓另一处明确写过的原则冲突 —— `src/main/linux-deb-install.js:45-52`：「用异步 spawn，不用 spawnSync：提权期间会弹密码窗，同步等待会把主进程连同窗口、IPC 一起冻住」。
- **修法**：`runApt` 改成异步 `spawn`（带超时与 `SIGKILL` 收尾），`checkUpdateFromBrowser` 变 `async`（`desktop-turn.js:104-157`、`:494`）；`handleCall` 本来就是 `async`，调用点不用改。纯函数解析（`parseAptUpgradeSimulation` / `parseAptPolicy`）一行未动。

### 2.8 【P2】引导进程 spawn 失败会崩在主进程里 / 崩在退出之前

- **症状**：`explorer.exe` 起不来时（非 Windows、临时目录不可用），`spawn` 的 `error` 事件没人监听 → 未捕获异常带走主进程；而按设计 800ms 后本来就要退出，用户看到的是「更新后应用消失」。
- **修法**：`launch.js:71-88` 挂 `error` 监听并写 launch 日志；同时用 `child.pid` 做**同步**判据，没拉起来就抛错，让 `installPendingUpdate` 走既有的「退回 `quitAndInstall`」分支，而不是先关掉应用。

### 2.9 【P3】升级脚本的日志文件可能和进度文件同路径

- `installLogFile` 原来靠 `progressFile.replace(/dieyun-update-progress\.json$/i, …)` 推出来：名字不匹配时得到**同一个路径**，PowerShell 的 `Add-Content` 会把日志行追加进进度 JSON，读端解析失败、进度窗一直不动。
- **修法**：直接取同目录、固定文件名，并保留原分隔符（`install-runner-script.js:57-61`）；`update-window-theme.test.cjs` 增加两个用例（路径里的单引号按 PowerShell 规则写两遍、日志与进度不同名）。

### 2.10 【P3】发布脚本里指向别人机器的死分支

- `publish-updates-to-y.bat` 会尝试 `copy "D:\opencode\dieyunagent\assets\icon.png" …` —— 那是另一台机器的路径，且全仓**没有任何消费方**读 `dieyun-mobile-icon.png`（手机端清单只有 `versionCode/versionName/apk/url`）。删掉该分支。

### 2.11 【P3】CODEMAP 缺口：改这几处 `npm test` 只跑最小集

- 原来只有 `src/main/app-updater.js`、`src/main/linux-deb-install.js` 有 pathRules。补：`src/update-bootstrap/` → `test:unit`、`src/renderer/renderer-update.js` → `check:renderer`、`src/headless/desktop-turn.js` → `test:headless-desktop-turn` + `test:headless-desktop-ui`。

### 2.12 【P3】本地联调脚本漏掉 Linux 产物

- `sync-updates-from-dist.mjs` 只同步 `yml/exe/blockmap/7z/apk`，**不发 deb 与 AppImage** —— 于是 `sync:updates` + `serve:updates` 这套本机联调对 Ubuntu 端根本跑不通（DebUpdater 只认 `latest-linux.yml` + 同名 deb 这一对）。补上 `.deb` / `.AppImage`，与 `publish-updates-to-y.bat`、`upload-updates-cos.mjs` 的产物清单对齐。

### 2.14 【P1】发版链里没有服务器版（headless）这一步 —— apt 源停更 16 个版本，服务器以为「已是最新」

- **现象**（2026-12-06 报障）：服务器 `apt-cache policy dieyun-headless` 候选 = 已安装 = **0.1.75**，一个月没动；网页「关于 → 检查更新」如实说「已是最新版本（0.1.75，按上次 apt update 的索引）」。三条链路各自都没错。
- **根因一（服务器侧）**：`/etc/apt/sources.list.d/dieyun-headless.list` 是 `deb [trusted=yes] file:/run/media/dieyunx/dieyunserver/harness/dieyunagent/apt ./` —— 挂载盘上一个 2026-11-05 手工建的目录（只有 0.1.73 / 0.1.75），**不是**站点子路径 `http://192.168.31.62:3099/apt/dieyun/pool/`。`apt-daily` 一直在跑，但每次都读到同一份冻结索引（`/var/lib/apt/lists` 里 dieyun 那两个文件 mtime 停在 11-05，官方索引是 12-05 —— 内容没变 apt 显示 Hit，不重写）。附带风险：`/run/media/…` 是可移动盘，没挂上时该源直接报错。
- **根因二（发布侧）**：站点的 `apt/dieyun/pool/` 最后更新是 **2026-11-08 13:39（0.1.76）**，之后 0.1.77 → 0.1.91 一个 headless 包都没有。`docs/DEVELOPMENT.md` / `docs/HEADLESS.md` 都写着「发版时顺带 `build:headless`」，但 `scripts/build-installer-ui.ps1` 六个步骤（版本 → NSIS → Ubuntu deb → APK → Y: → COS）里**从头到尾没有它**：headless 是另一条手动链，且 `build:headless` 只写本仓 `release/headless-apt/`，要上站点还得再手敲一次 `publish-headless-apt --out …`。没人记得，就停了一个月。
- **修**：① `build-installer-ui.ps1` 加第 7 步：`build:headless` → `publish-headless-apt --out <Y:>\client-electron\updates-published\apt\dieyun` → `--verify` 同一目录；没有 Linux 构建机 / `-SkipHeadless` 时在发版日志与结尾摘要里**显式**打印「apt source NOT refreshed」，不再静默。② `scripts/check-repo-contracts.cjs` 增加发版链闸门：脚本里必须出现 `build:headless` / `publish-headless-apt.cjs` / `--out`（文档会漂，断言不会）。③ `docs/DEVELOPMENT.md` 删掉「不进 COS / Y:」的自相矛盾说法，`docs/HEADLESS.md` §8 / §8.1 补「源地址只有一个：站点子路径」与 `file:` 手工源的自查方式。
- **未自动做（需要 root）**：改服务器源文件 + `apt update && apt install`。`dieyunx` 在 sudo 组但要密码，服务进程也没有 sudo —— 与「服务器版真装必须由管理员执行」的既有边界一致（`docs/HEADLESS.md` §8）。

### 2.13 【P3】文档漂移

- `DESIGN.md` §11.2 / `ARCHITECTURE.md` §14 仍写「默认更新 URL 在 `main-entry.js`」——实际唯一来源是 `src/deploy-config.js` 的 `BUILTIN_DEFAULTS.updates`（`main-entry.js` 只做转发）。
- `DESIGN.md` §11.3 说「静默跑 NSIS」——实际是带进度窗的安装向导（`installer-progress.nsh` 与 `launch.js` 都写了进度）。
- `DEVELOPMENT.md` 里两条 `cd d:\opencode\dieyunagent` 改成 `<仓库根>`。

---

## 三、观察（**不改**，附理由）

| 观察 | 为什么不改 |
|---|---|
| 失败后的 `pendingUpdateInfo` 不清，客户端不会自动去拿一个「修好的后续版本」 | 清了就会每 20 分钟重下 150MB。当前出口是「失败原因 + `sudo dpkg -i <包>` + 再点一次安装」，重装成功即自愈；重启也会重新检查 |
| 托盘菜单文案不跟阶段变（下载中仍写「检查更新」） | electron-updater 自带在途去重，重复点击不会重复下载；把阶段塞进托盘等于让托盘变成第二个状态展示面 |
| 「已就绪」提示会一直留在托盘 tooltip 里 | 那是把系统通知兜底成 tooltip 的既有实现（`tray-notify.js`），只影响 tooltip 文本 |
| 内网 apt 源用 `deb [trusted=yes]`、NSIS 安装包未签名 | 内网分发 + 无签名证书的既有取舍（`docs/HEADLESS.md` §8 已写明）；要改是证书与发布流程的事，不属于「升级模块」内部 |
| `publish-updates-to-y.bat` 先清空 Y: 再复制（本次没构建 deb/APK 时会连旧的一起删） | 目的就是「目录里不许残留多版本清单导致客户端拉错包」；脚本已对缺 deb / 缺 APK 各打一条警告，改成暂存目录再切换属于新增机制 |
| 手机端 `MainActivity` 自建一套 APK 检查（Java） | 平台不同、没有 Electron，无法复用 `app-updater.js`；清单格式（`mobile-latest.json`）与发布目录已与桌面共用 |
| 引导进程的临时 ps1 / vbs / 进度文件不主动删除 | 都在 `os.tmpdir()`，由系统与 NSIS 共用同一份进度文件，主动删反而会和安装向导抢文件 |

---

## 四、验证记录

```bash
npm run test:app-updater-feeds      # 候选源归一化（新增 3 例）
npm run test:linux-deb-install      # deb 安装参数形状
npm run test:headless-desktop-turn  # apt 输出解析（locales / 同版本对齐 / 没配源）
npm run test:headless-desktop-ui    # 浏览器版 shim 与桌面同 phase
npx vitest run test/unit/app-updater-state.test.cjs    # 新增，5 例（状态机）
npx vitest run test/unit/update-window-theme.test.cjs  # 升级窗尺寸/主题/拼串，11 例
npm run test:unit                   # 274 文件 / 2623 用例
npm run check:renderer              # 渲染层全局与死导出
npm run check:js                    # scoped checkJs
npm run check:contracts             # CODEMAP / npm scripts 与磁盘一致
```

2026-12-06 补测（§2.14，服务器版 apt 源停更）：

```bash
npm run build:headless               # 远端（dieyunx@192.168.31.62 / cargo-zigbuild）编 Linux core →
                                     #   dist/dieyun-headless_0.1.91_amd64.deb（52.2 MB）+ .tgz；
                                     #   publish/verify 本仓 release/headless-apt/pool 均 OK（最新 0.1.91）
node scripts/publish-headless-apt.cjs --out "Y:\client-electron\updates-published\apt\dieyun"
                                     # 5 个包入索引（0.1.72/73/75/76/91），最新 0.1.91
node scripts/publish-headless-apt.cjs --verify "Y:\client-electron\updates-published\apt\dieyun\pool"
                                     # 校验通过（Size / SHA256 与磁盘一致）
```

站点侧已核对（`curl http://192.168.31.62:3099/apt/dieyun/pool/Packages` → 有 0.1.91，
`Release` 的 Date 已是 12-06）。服务器侧用一个**不改 `/etc`、不需要 root** 的办法验完：
把源指向站点，`apt-get update` / `apt-cache policy` 的 `Dir::State::lists`、`Dir::Cache` 全指到 `/tmp` ——
候选从 0.1.75 变成 0.1.91，`LC_ALL=C apt-get -s install --only-upgrade dieyun-headless` 输出
`Inst dieyun-headless [0.1.75] (0.1.91 headless:headless [amd64])`。真装仍要管理员执行（§2.14 末条）。

真机部分（polkit 密码窗、NSIS 引导窗、AppImage 覆盖）本次没有环境，未复测；改到的两处运行时行为
（异步 `runApt`、`launch.js` 的 spawn 判据）都是「失败时才生效」的分支，正常路径的调用序列未变。

顺带核对了工作树里正在进行的「引导窗从 Electron 独立窗口迁到 PowerShell + WinForms」：`src/main.js` 的
`--update-bootstrap` 分支已删，`src/update-bootstrap/{run,renderer,preload}.js` / `index.html` / `styles.css` 已删，
全仓无残留引用（`grep update-bootstrap` 只剩 `launch.js` / `install-runner-script.js` 与文档），`launch.js` 走
`explorer.exe → vbs → powershell`，不再起 Electron 窗口。这条迁移本身是干净的。

---

## 五、后续建议（未做）

1. **`app-update.yml` 的 `updaterCacheDirName` 是一处隐式契约**：它一消失，Linux 安装包路径就会带空格（§2.2）。要么在打包校验里显式断言这行存在，要么彻底不依赖 `autoUpdater.installerPath`（现在是兜底）。
2. **失败态缺一个「打开日志」的直达入口**：关于页只有文字提示，`日志` 按钮在别处。若要接，应该由 `renderer-update.js` 复用现有的日志面板入口，别新开一条。
