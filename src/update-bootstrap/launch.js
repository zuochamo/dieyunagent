'use strict';

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { buildInstallRunnerScript } = require('./install-runner-script');

const PROGRESS_FILE = path.join(os.tmpdir(), 'dieyun-update-progress.json');
const LOG_FILE = path.join(os.tmpdir(), 'dieyun-update-launch.log');

function vbsQuote(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function writeLaunchLog(message) {
  try {
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
  } catch {
    // ignore
  }
}

/**
 * 下载完成后启动 NSIS 安装向导：先弹出 WinForms 进度窗，再等待主进程退出并拉起 NSIS。
 *
 * @param {{ installerPath: string, version?: string, fromVersion?: string, installDir?: string,
 *   theme?: 'light'|'dark' }} opts `theme` = 界面当前主题（宿主问渲染层要，见 app-updater）
 */
function launchUpdateBootstrap(opts) {
  const installerPath = opts && opts.installerPath ? String(opts.installerPath) : '';
  if (!installerPath || !fs.existsSync(installerPath)) {
    throw new Error('安装包不存在');
  }

  const parentPid = process.pid;
  const targetExeName = path.basename(process.execPath);
  const stamp = `${Date.now()}-${parentPid}`;
  const psPath = path.join(os.tmpdir(), `dieyun-guided-update-${stamp}.ps1`);
  const vbsPath = path.join(os.tmpdir(), `dieyun-guided-update-${stamp}.vbs`);

  try {
    const utf8Payload = JSON.stringify({ percent: 4, message: '正在启动安装程序…' });
    fs.writeFileSync(PROGRESS_FILE, `\ufeff${utf8Payload}`, 'utf8');
  } catch {
    // ignore
  }

  const psScript = buildInstallRunnerScript({
    installerPath,
    progressFile: PROGRESS_FILE,
    bootstrapPid: parentPid,
    targetExeName,
    targetVersion: opts.version || '',
    fromVersion: opts.fromVersion || '',
    theme: opts.theme
  });

  fs.writeFileSync(psPath, `\ufeff${psScript}`, 'utf8');
  const psCommand = `powershell.exe -NoProfile -ExecutionPolicy Bypass -Sta -WindowStyle Hidden -File "${psPath}"`;
  const vbsScript = [
    'Set shell = CreateObject("WScript.Shell")',
    `shell.Run ${vbsQuote(psCommand)}, 0, False`,
    ''
  ].join('\r\n');
  fs.writeFileSync(vbsPath, vbsScript, 'utf8');

  writeLaunchLog(`guided update prepared installer=${installerPath}`);
  writeLaunchLog(`guided update scripts ps=${psPath} vbs=${vbsPath}`);

  const child = spawn('explorer.exe', [vbsPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: os.tmpdir()
  });
  // spawn 失败（找不到 explorer.exe / 临时目录不可用）是**异步** error 事件：没人监听就变成
  // 未捕获异常，主进程当场崩；而崩溃前 800ms 我们就要退出，用户看到的是「更新后应用消失」。
  child.on('error', (err) => {
    writeLaunchLog(`guided update launch error: ${err && (err.message || String(err))}`);
  });
  // 同一件事的同步判据：真的拉起来了才有 pid。没有就如实抛出去，让调用方退回 quitAndInstall，
  // 而不是先关掉应用。
  if (!child.pid) {
    writeLaunchLog('guided update launch failed: no pid');
    throw new Error('无法启动更新引导程序（explorer.exe）');
  }
  child.unref();
  writeLaunchLog(`guided update launched WinForms runner pid=${child.pid}`);

  return PROGRESS_FILE;
}

module.exports = { launchUpdateBootstrap };
