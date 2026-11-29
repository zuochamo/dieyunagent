'use strict';

const path = require('path');
const { launchUpdateBootstrap } = require('../update-bootstrap/launch');
const {
  getSelfNoNewPrivs,
  installDebInCleanTree,
  manualInstallCommand,
  resolveSystemdRun,
  relaunchInCleanTree
} = require('./linux-deb-install');

/**
 * 统一 feed 目录根的写法（generic provider 要「目录」语义，末尾带 `/`）。
 *
 * 空值一律返回 `''`：以前的实现把空串补成 `'/'`，于是「只配了备用源」或
 * 「把 primaryUrl 显式置空」的客户端每次启动都先拿 `/`（本机根）当更新源撞一次、
 * 必然失败后再切备用源 —— 日志与界面每次都先闪一遍错误，且这条假源永远排在真源前面。
 * 没有配置就是没有：交给调用方跳过检查。
 *
 * @param {string} url
 * @returns {string}
 */
function normalizeUpdateFeedUrl(url) {
  const u = String(url || '').trim();
  if (!u) return '';
  return u.endsWith('/') ? u : u + '/';
}

/**
 * 候选更新源（内网优先，备用源在后）。空值不参与候选，所以「一个都没配」返回空数组。
 * @param {string} primaryUrl
 * @param {string} fallbackUrl
 * @returns {string[]}
 */
function getUpdateFeedCandidates(primaryUrl, fallbackUrl) {
  const list = [];
  for (const raw of [primaryUrl, fallbackUrl]) {
    const url = normalizeUpdateFeedUrl(raw);
    if (url && !list.includes(url)) list.push(url);
  }
  return list;
}

/**
 * electron-updater wiring (feed fallback, UI state, bootstrap install).
 * @param {object} deps
 */
function createAppUpdater(deps) {
  const {
    app,
    autoUpdater,
    BrowserWindow,
    log,
    getUpdateConfig,
    refreshTrayContextMenu,
    notifyUpdateTray
  } = deps;

  let activeUpdateFeedIndex = 0;
  let updateCheckTimer = null;
  let updateRetryTimer = null;
  let updateProgressBucket = -1;
  /** @type {import('electron-updater').UpdateInfo | null} */
  let pendingUpdateInfo = null;
  /**
   * 上一次自动安装失败的原因（重启后消失）。失败后 `pendingUpdateInfo` 仍然在，
   * 于是定时检查会一直走「已下载，跳过」——没有这条记录，用户就永远看不到失败原因。
   * @type {{ message: string, debPath: string|null, command: string, at: number } | null}
   */
  let lastInstallError = null;
  /** @type {Record<string, unknown> | null} */
  let lastAppUpdateState = null;

  function cfg() {
    return getUpdateConfig() || {};
  }

  function candidates() {
    const c = cfg();
    return getUpdateFeedCandidates(c.UPDATE_URL, c.UPDATE_URL_FALLBACK);
  }

  /** 当前生效的更新源；没有配置任何源时返回 `''`（此时不检查、不下载）。 */
  function getActiveUpdateFeedUrl() {
    const feeds = candidates();
    if (!feeds.length) return '';
    return feeds[Math.min(activeUpdateFeedIndex, feeds.length - 1)];
  }

  function switchToFallbackUpdateFeed() {
    const feeds = candidates();
    if (activeUpdateFeedIndex >= feeds.length - 1) return false;
    activeUpdateFeedIndex += 1;
    autoUpdater.setFeedURL({ provider: 'generic', url: getActiveUpdateFeedUrl() });
    log.info('切换备用更新源:', getActiveUpdateFeedUrl());
    return true;
  }

  function clearUpdateRetryTimer() {
    if (updateRetryTimer) {
      clearTimeout(updateRetryTimer);
      updateRetryTimer = null;
    }
  }

  function disposeTimers() {
    if (updateCheckTimer) {
      clearInterval(updateCheckTimer);
      updateCheckTimer = null;
    }
    clearUpdateRetryTimer();
  }

  function scheduleUpdateRetry() {
    if (!app.isPackaged) return;
    clearUpdateRetryTimer();
    const retryMin = Math.max(1, Number(cfg().UPDATE_RETRY_MIN) || 15);
    const ms = retryMin * 60 * 1000;
    updateRetryTimer = setTimeout(() => {
      updateRetryTimer = null;
      checkForUpdatesNow();
    }, ms);
    log.info(`将在 ${retryMin} 分钟后重试检查更新`);
  }

  function broadcastAppUpdateState(payload) {
    const data = { ...payload, at: Date.now() };
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send('app:update-state', data);
      } catch {
        // ignore
      }
    }
  }

  /**
   * 状态快照只保留**当前阶段有的**字段。
   *
   * 以前用上一份快照打底（为了让 UI 不必每次都给全量），于是进入 `checking` / `idle` 时会把
   * 上一轮的 `version` / `percent:100` / 失败详情一起带过去 —— 界面会把旧版本号说成新版本，
   * 「已是最新版本」旁边还挂着上次的安装包路径。这几项只属于下载/就绪/失败态，换阶段就清掉。
   */
  const PHASE_BOUND_FIELDS = ['version', 'percent', 'transferred', 'total', 'manualCommand', 'installerPath'];

  function sendUpdateUiState(patch) {
    const next = {
      currentVersion: app.getVersion(),
      ...(lastAppUpdateState || {}),
      ...patch,
      at: Date.now()
    };
    const phase = patch && patch.phase;
    if (phase === 'checking' || phase === 'idle') {
      for (const key of PHASE_BOUND_FIELDS) {
        if (!patch || !(key in patch)) delete next[key];
      }
    }
    lastAppUpdateState = next;
    broadcastAppUpdateState(next);
  }

  function checkForUpdatesNow() {
    if (!app.isPackaged) {
      log.info('开发模式，跳过更新检查');
      return;
    }
    if (!getActiveUpdateFeedUrl()) {
      log.info('未配置更新源，跳过更新检查');
      sendUpdateUiState({
        phase: 'idle',
        message: '未配置更新源（UPDATE_URL 或 deploy.json → updates）'
      });
      return;
    }
    // 新一轮检查开始，排队中的那次「失败重试」就作废 —— 否则定时/手动检查刚成功，
    // 15 分钟前那次失败留下的重试计时器还会再撞一次同样的源。
    clearUpdateRetryTimer();
    if (pendingUpdateInfo) {
      // 上次安装已经失败过：继续报同一个错（带手动安装命令），不要退回「已下载，可安装」
      // 把失败咽掉——那正是现场「一直更新失败但看不到原因」的形态。
      if (lastInstallError) {
        sendUpdateUiState(installErrorState(lastInstallError));
        return;
      }
      log.info('更新安装包已下载，跳过本次更新检查');
      sendUpdateUiState({
        phase: 'ready',
        version: pendingUpdateInfo.version || null,
        message: pendingUpdateInfo.version
          ? `新版本 v${pendingUpdateInfo.version} 已下载，可安装并重启`
          : '更新包已下载，可安装并重启',
        percent: 100
      });
      return;
    }
    autoUpdater.checkForUpdates().catch((err) => {
      log.error('检查更新失败:', err && (err.message || err));
      if (switchToFallbackUpdateFeed()) {
        log.info('将使用备用源重试检查更新');
        autoUpdater.checkForUpdates().catch((err2) => {
          log.error('备用源检查更新失败:', err2 && (err2.message || err2));
          scheduleUpdateRetry();
        });
        return;
      }
      scheduleUpdateRetry();
    });
  }

  /**
   * 已下载安装包的真实文件路径。
   *
   * 必须先取 `downloadedUpdateHelper.file`：Linux 上 `autoUpdater.installerPath` 是
   * `LinuxUpdater` 为**拼 shell 命令行**准备的转义串（空格 → `\ `、`\` → `\\`），
   * 不是文件路径。拿它当路径再经 `shellSingleQuote` 包一层，dpkg 只会收到一个不存在的
   * 名字（当前 `~/.cache/dieyunagent-updater/…` 恰好没有空格才一直没暴露 —— 那取决于
   * `app-update.yml` 里有没有 `updaterCacheDirName`）。
   */
  function getPendingInstallerPath() {
    try {
      if (autoUpdater.downloadedUpdateHelper && autoUpdater.downloadedUpdateHelper.file) {
        return autoUpdater.downloadedUpdateHelper.file;
      }
      if (typeof autoUpdater.installerPath === 'string' && autoUpdater.installerPath) {
        return autoUpdater.installerPath;
      }
    } catch {
      // ignore
    }
    return null;
  }

  function showRestartUpdateDialog(info) {
    pendingUpdateInfo = info || pendingUpdateInfo;
    // 走到这里只有两种情况：刚下载完（`lastInstallError` 早就清了），或者用户自己点了
    // 「检查更新」/「安装」。后者是对上一次失败的**重新尝试**，必须把旧失败记录清掉 ——
    // 否则这次界面说「已下载，可安装」，20 分钟后的周期检查又按旧记录翻回那条错误，
    // 两个来源互相打架，用户也永远不知道该信哪个。
    lastInstallError = null;
    refreshTrayContextMenu();
    const ver = pendingUpdateInfo && pendingUpdateInfo.version ? pendingUpdateInfo.version : '';
    log.info('更新已下载', ver ? `v${ver}` : '', '，等待用户确认安装');
    sendUpdateUiState({
      phase: 'ready',
      version: ver,
      message: ver ? `新版本 v${ver} 已下载，可安装并重启` : '更新包已下载，可安装并重启',
      percent: 100
    });
    notifyUpdateTray(
      '叠云 Agent',
      ver ? `新版本 v${ver} 已就绪，点击安装` : '更新已下载，点击安装',
      () => installPendingUpdate()
    );
  }

  /** 失败态的 UI 快照（含可照抄的手动安装命令）。 */
  function installErrorState(err) {
    const message = err && err.message ? err.message : '更新安装失败';
    return {
      phase: 'error',
      message: err && err.command ? `${message}；可手动安装：${err.command}` : message,
      manualCommand: (err && err.command) || null,
      installerPath: (err && err.debPath) || null,
      percent: null
    };
  }

  /**
   * 记下安装失败：必须让用户看见原因与出口（`sudo dpkg -i <包>`）。
   * @param {string} message
   * @param {string|null} [debPath]
   */
  function failInstall(message, debPath) {
    const command = debPath ? manualInstallCommand(debPath) : '';
    lastInstallError = { message, debPath: debPath || null, command, at: Date.now() };
    log.error('自动更新安装失败:', message);
    if (command) log.error('可手动安装:', command);
    sendUpdateUiState(installErrorState(lastInstallError));
  }

  /**
   * Linux（deb）的安装：**不在本进程里提权**。
   *
   * electron-updater 的 DebUpdater 用 `pkexec → dpkg` 提权，但一旦本进程带
   * `NoNewPrivs=1`，内核不再认 setuid 位，pkexec 直接退 127（`must be setuid root`），
   * sudo 也一样——而 NNP 无法撤销。所以这里改让 systemd 用户实例另起一棵干净进程树去
   * 提权（见 linux-deb-install.js 顶部实测记录）。
   *
   * 没有 systemd 用户实例时按旧行为分流：NNP=0 才让 electron-updater 自己装；
   * NNP=1 则直接给出失败原因与手动命令，不去撞一次必定失败的 pkexec。
   *
   * Windows 那套引导脚本依赖 powershell.exe / explorer.exe，在 Linux 上必然失败，
   * 所以按平台分流，而不是让它先抛错再兜底。
   */
  function installOnLinux() {
    const debPath = getPendingInstallerPath();
    if (!debPath) {
      failInstall('找不到已下载的安装包');
      return false;
    }
    // 只有 deb 需要 root；AppImage 是自己覆盖文件，和提权无关，走下面的旧路径。
    const isDeb = /\.deb$/i.test(debPath);
    if (isDeb && resolveSystemdRun()) {
      // 异步：提权要等用户在 polkit 窗里输密码（可达数十秒），同步等会把窗口和 IPC 一起冻住。
      // 这里返回 true 只表示「已受理」，最终结果通过 UI 状态（installing → error / 重启）告知。
      void installDebInCleanTree({ debPath })
        .then(async (r) => {
          if (!r.ok) {
            const reason = r.stderr || r.error || `退出码 ${r.exitCode}`;
            failInstall(`自动安装失败（${reason}）`, debPath);
            return;
          }
          log.info('deb 安装完成，正在用独立进程树重启应用');
          const relaunch = await relaunchInCleanTree({ exePath: process.execPath });
          if (!relaunch.ok) {
            // 重启没拉起来就别退出：退出后用户面对的是一台「应用消失、更新没生效」的机器。
            failInstall(`安装已完成，但自动重启失败；可手动启动：${relaunch.command}`, debPath);
            return;
          }
          app.isQuitting = true;
          setTimeout(() => {
            try {
              app.quit();
            } catch {
              process.exit(0);
            }
          }, 800);
        })
        .catch((err) => {
          failInstall((err && (err.message || String(err))) || '更新安装失败', debPath);
        });
      return true;
    }
    if (isDeb && getSelfNoNewPrivs() === 1) {
      failInstall(
        '本进程 NoNewPrivs=1（pkexec/sudo 无法提权），且没有可用的 systemd 用户实例',
        debPath
      );
      return false;
    }
    try {
      autoUpdater.quitAndInstall(false, true);
      return true;
    } catch (err) {
      failInstall((err && (err.message || String(err))) || '更新安装失败', debPath);
      return false;
    }
  }

  /**
   * 升级窗（WinForms 独立窗口）的颜色跟随界面主题。
   *
   * 主题的唯一来源仍然在渲染层：`localStorage['diecloud.theme.v1']`，缺省浅色
   * （见 `renderer/renderer-theme.js` / `renderer-theme-bootstrap.js`）。Main **不另存一份主题**，
   * 只在拉起安装前问一次当前窗口；窗口不可用 / 读不出来就按应用缺省（浅色）。
   */
  const UI_THEME_READ_JS = "localStorage.getItem('diecloud.theme.v1') === 'dark' ? 'dark' : 'light'";
  const UI_THEME_READ_TIMEOUT_MS = 1500;

  /** 读一次某窗口的主题；失败或超时返回空串（调用方继续找下一个窗口） */
  function readThemeFrom(wc) {
    return new Promise((resolve) => {
      if (!wc || wc.isDestroyed()) {
        resolve('');
        return;
      }
      const timer = setTimeout(() => resolve(''), UI_THEME_READ_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
      wc.executeJavaScript(UI_THEME_READ_JS, true).then(
        (value) => {
          clearTimeout(timer);
          resolve(typeof value === 'string' ? value : '');
        },
        () => {
          clearTimeout(timer);
          resolve('');
        }
      );
    });
  }

  async function readUiTheme() {
    for (const win of BrowserWindow.getAllWindows()) {
      const theme = await readThemeFrom(win.isDestroyed() ? null : win.webContents);
      if (theme === 'light' || theme === 'dark') return theme;
    }
    return 'light';
  }

  async function installPendingUpdate() {
    if (!pendingUpdateInfo) return false;
    // 用户手动再装一次 = 重新尝试：旧失败记录先清掉（真的再失败会重新记一条）。
    lastInstallError = null;
    if (process.platform === 'linux') {
      sendUpdateUiState({
        phase: 'installing',
        version: pendingUpdateInfo.version || null,
        message: '正在启动安装程序…',
        percent: null
      });
      return installOnLinux();
    }
    const installerPath = getPendingInstallerPath();
    if (!installerPath) {
      sendUpdateUiState({ phase: 'error', message: '找不到已下载的安装包' });
      return false;
    }
    // 窗口按界面当前主题上色（纯黑 / 纯白）；必须在主窗口还活着的时候问
    const theme = await readUiTheme();
    sendUpdateUiState({
      phase: 'installing',
      version: pendingUpdateInfo.version || null,
      message: '正在启动安装程序…',
      percent: null
    });
    try {
      autoUpdater.autoInstallOnAppQuit = false;
      launchUpdateBootstrap({
        installerPath,
        version: pendingUpdateInfo.version || '',
        fromVersion: app.getVersion(),
        installDir: path.dirname(process.execPath),
        theme
      });
    } catch (err) {
      log.error('启动安装引导失败，尝试 quitAndInstall:', err && (err.message || err));
      try {
        autoUpdater.quitAndInstall(false, true);
        return true;
      } catch (err2) {
        sendUpdateUiState({
          phase: 'error',
          message: err && (err.message || String(err))
        });
        return false;
      }
    }
    app.isQuitting = true;
    setTimeout(() => {
      try {
        app.quit();
      } catch {
        try {
          app.exit(0);
        } catch {
          process.exit(0);
        }
      }
    }, 800);
    return true;
  }

  function startPeriodicUpdateChecks() {
    if (!app.isPackaged) return;
    if (updateCheckTimer) clearInterval(updateCheckTimer);
    const intervalMin = Math.max(15, Number(cfg().UPDATE_CHECK_INTERVAL_MIN) || 20);
    const ms = intervalMin * 60 * 1000;
    updateCheckTimer = setInterval(checkForUpdatesNow, ms);
    log.info(`已启用定时更新检查，间隔 ${intervalMin} 分钟`);
  }

  function setupAutoUpdater() {
    if (!getActiveUpdateFeedUrl()) {
      // 没有更新源就是没有：不注册事件、不排定时器、也不 setFeedURL。
      log.info('未配置更新源，跳过自动更新检查');
      return;
    }
    autoUpdater.logger = log;
    autoUpdater.autoDownload = true;
    // Linux 上安装由 installOnLinux 自己负责（deb 走独立进程树提权）。留 true 的话退出时
    // electron-updater 还会在**本进程**再调一次 pkexec，命中 NNP 就又是一次静默 127。
    autoUpdater.autoInstallOnAppQuit = process.platform !== 'linux';
    autoUpdater.allowDowngrade = false;

    const feedUrl = getActiveUpdateFeedUrl();
    autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });
    log.info('自动更新源:', feedUrl, `(候选 ${candidates().length} 个，内网优先)`);
    if (process.platform === 'linux') {
      const nnp = getSelfNoNewPrivs();
      log.info(
        `NoNewPrivs=${nnp === null ? '未知' : nnp}，deb 安装方式: ${
          resolveSystemdRun() ? 'systemd 独立进程树 + pkexec' : '进程内 pkexec（electron-updater）'
        }`
      );
    }

    autoUpdater.on('checking-for-update', () => {
      log.info('检查更新中...');
      sendUpdateUiState({ phase: 'checking', message: '正在检查更新…', percent: null });
    });

    autoUpdater.on('update-available', (info) => {
      clearUpdateRetryTimer();
      updateProgressBucket = -1;
      const ver = info && info.version ? info.version : '未知';
      log.info('发现新版本:', ver, '，正在自动下载');
      sendUpdateUiState({
        phase: 'downloading',
        version: ver,
        message: `正在下载 v${ver}…`,
        percent: 0,
        transferred: 0,
        total: 0
      });
    });

    autoUpdater.on('update-not-available', () => {
      clearUpdateRetryTimer();
      log.info('已是最新版本:', app.getVersion());
      sendUpdateUiState({ phase: 'idle', message: '已是最新版本' });
    });

    autoUpdater.on('download-progress', (progress) => {
      const pct = progress && Number.isFinite(progress.percent) ? progress.percent : 0;
      const transferred = progress && progress.transferred;
      const total = progress && progress.total;
      const bucket = Math.min(10, Math.floor(pct / 10));
      if (bucket !== updateProgressBucket) {
        updateProgressBucket = bucket;
        log.info(`更新下载进度: ${pct.toFixed(1)}%`);
      }
      sendUpdateUiState({
        phase: 'downloading',
        percent: pct,
        transferred: transferred || 0,
        total: total || 0,
        message: '正在下载更新…'
      });
    });

    autoUpdater.on('update-downloaded', (info) => {
      clearUpdateRetryTimer();
      lastInstallError = null;
      pendingUpdateInfo = info;
      showRestartUpdateDialog(info);
    });

    autoUpdater.on('error', (err) => {
      const msg = err && (err.message || String(err));
      log.error('自动更新错误:', msg);
      sendUpdateUiState({ phase: 'error', message: msg || '更新失败' });
      if (switchToFallbackUpdateFeed()) {
        checkForUpdatesNow();
        return;
      }
      scheduleUpdateRetry();
    });

    if (!app.isPackaged) {
      log.info('开发模式，跳过自动更新检查');
      return;
    }

    const delaySec = Math.max(0, Number(cfg().UPDATE_CHECK_DELAY_SEC) || 0);
    const delayMs = delaySec * 1000;
    const runInitialCheck = () => {
      log.info(delayMs > 0 ? `启动 ${delaySec} 秒后检查更新` : '启动后立即检查更新');
      checkForUpdatesNow();
      startPeriodicUpdateChecks();
    };
    if (delayMs > 0) setTimeout(runInitialCheck, delayMs);
    else runInitialCheck();
  }

  return {
    checkForUpdatesNow,
    installPendingUpdate,
    showRestartUpdateDialog,
    setupAutoUpdater,
    disposeTimers,
    getPendingUpdateInfo: () => pendingUpdateInfo,
    getLastAppUpdateState: () => lastAppUpdateState,
    getActiveUpdateFeedUrl
  };
}

module.exports = {
  createAppUpdater,
  normalizeUpdateFeedUrl,
  getUpdateFeedCandidates
};
