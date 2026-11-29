'use strict';

/* globals describe, it, expect, afterEach */

/**
 * `src/main/app-updater.js` 的状态机（不碰真实 electron-updater / Electron）。
 *
 * 这里钉的是三条**用户能看见**的行为，它们都不需要真机：
 * 1. 没配更新源就不检查 —— 以前空串被归一化成 `'/'`，于是每次启动都先拿本机根目录当更新源撞一次；
 * 2. 已下载的包在，就不重复检查（直接报「可安装」）；
 * 3. 换阶段时上一轮的 `version` / `percent` 不能留在快照里（界面会说错版本号）。
 *
 * 安装失败那条链要真的让 dpkg / pkexec 失败，属于 linux-deb-install + 真机范畴，
 * 不在这里造假（`scripts/test-linux-deb-install.cjs` 管参数形状）。
 */

const { EventEmitter } = require('events');
const { createAppUpdater } = require('../../src/main/app-updater');

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

function fakeAutoUpdater() {
  const u = new EventEmitter();
  u.checks = 0;
  u.feed = null;
  u.installerPath = null;
  u.downloadedUpdateHelper = null;
  u.setFeedURL = (opts) => {
    u.feed = opts && opts.url;
  };
  u.checkForUpdates = () => {
    u.checks += 1;
    return Promise.resolve(null);
  };
  u.quitAndInstall = () => {
    u.quitInstalled = true;
  };
  return u;
}

function makeUpdater(config) {
  const autoUpdater = fakeAutoUpdater();
  const updater = createAppUpdater({
    app: { isPackaged: true, getVersion: () => '0.1.89' },
    autoUpdater,
    BrowserWindow: { getAllWindows: () => [] },
    log: silentLog,
    getUpdateConfig: () => config,
    refreshTrayContextMenu() {},
    notifyUpdateTray() {}
  });
  return { updater, autoUpdater };
}

const created = [];

function track(updater) {
  created.push(updater);
  return updater;
}

afterEach(() => {
  for (const u of created.splice(0)) u.disposeTimers();
});

describe('升级状态机：未配置更新源', () => {
  it('没有源时 setupAutoUpdater 不设置 feed、不发起检查', () => {
    const { updater, autoUpdater } = makeUpdater({ UPDATE_URL: '', UPDATE_URL_FALLBACK: '' });
    track(updater);
    updater.setupAutoUpdater();
    expect(updater.getActiveUpdateFeedUrl()).toBe('');
    expect(autoUpdater.feed).toBe(null);
    expect(autoUpdater.checks).toBe(0);
  });

  it('没有源时点「检查更新」如实说没配源，而不是拿 "/" 撞一次', () => {
    const { updater, autoUpdater } = makeUpdater({ UPDATE_URL: '', UPDATE_URL_FALLBACK: '' });
    track(updater);
    updater.checkForUpdatesNow();
    expect(autoUpdater.checks).toBe(0);
    const state = updater.getLastAppUpdateState();
    expect(state.phase).toBe('idle');
    expect(String(state.message)).toContain('更新源');
  });

  it('只配了备用源：那一条就是唯一候选（不会多出 "/"）', () => {
    const { updater, autoUpdater } = makeUpdater({ UPDATE_URL: '', UPDATE_URL_FALLBACK: 'https://cos/u' });
    track(updater);
    updater.setupAutoUpdater();
    expect(updater.getActiveUpdateFeedUrl()).toBe('https://cos/u/');
    expect(autoUpdater.feed).toBe('https://cos/u/');
  });
});

describe('升级状态机：已下载不再重复检查', () => {
  it('下载完成后 pending 存在，再检查直接报 ready 且不再发请求', () => {
    const { updater, autoUpdater } = makeUpdater({ UPDATE_URL: 'http://lan/u' });
    track(updater);
    updater.setupAutoUpdater();
    autoUpdater.emit('update-downloaded', { version: '0.1.90' });
    expect(updater.getPendingUpdateInfo()).toBeTruthy();
    const before = autoUpdater.checks;
    updater.checkForUpdatesNow();
    expect(autoUpdater.checks).toBe(before);
    const state = updater.getLastAppUpdateState();
    expect(state.phase).toBe('ready');
    expect(state.version).toBe('0.1.90');
  });
});

describe('升级状态机：换阶段不带走上一轮字段', () => {
  it('「已是最新」不再挂着上一轮的版本号与百分比', () => {
    const { updater, autoUpdater } = makeUpdater({ UPDATE_URL: 'http://lan/u' });
    track(updater);
    updater.setupAutoUpdater();
    autoUpdater.emit('update-available', { version: '0.1.90' });
    autoUpdater.emit('download-progress', { percent: 42, transferred: 10, total: 20 });
    expect(updater.getLastAppUpdateState().version).toBe('0.1.90');

    autoUpdater.emit('update-not-available', {});
    const state = updater.getLastAppUpdateState();
    expect(state.phase).toBe('idle');
    expect(state.version).toBeUndefined();
    expect(state.percent).toBeUndefined();
    expect(state.transferred).toBeUndefined();
  });
});
