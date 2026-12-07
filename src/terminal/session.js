'use strict';

const fs = require('fs');
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');

/**
 * 输出解码器（每条管道一个）：UTF-8 优先、GBK 回落，并跨块续接被切开的字符。
 *
 * 实现搬到 `src/console-output-decoder.js`（`host_exec` 的控制台输出走同一份：
 * 那里长期是 `chunk.toString()` 裸 UTF-8，简中机器上中文全变乱码）。
 * 本模块只保留导出名，别再在这里写第二份解码逻辑。
 */
const { createOutputStreamDecoder } = require('../console-output-decoder');

function pathExists(dir) {
  if (!dir) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function resolveSafeCwd(requested) {
  const candidates = [];
  if (requested && String(requested).trim()) {
    try {
      candidates.push(path.resolve(String(requested).trim()));
    } catch {
      // ignore invalid path
    }
  }
  candidates.push(os.homedir(), process.cwd());
  for (const dir of candidates) {
    if (pathExists(dir)) return dir;
  }
  return os.homedir();
}

function resolveWindowsShell() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    process.env.COMSPEC,
    path.join(systemRoot, 'System32', 'cmd.exe'),
    path.join(systemRoot, 'Sysnative', 'cmd.exe'),
    'C:\\Windows\\System32\\cmd.exe'
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const resolved = path.normalize(candidate);
      if (fs.existsSync(resolved)) return resolved;
    } catch {
      // try next
    }
  }
  return 'cmd.exe';
}

function buildSpawnEnv() {
  const env = { ...process.env };
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  if (process.platform === 'win32') {
    if (!env.SystemRoot) env.SystemRoot = systemRoot;
    if (!env.WINDIR) env.WINDIR = systemRoot;
    if (!env.COMSPEC) env.COMSPEC = path.join(systemRoot, 'System32', 'cmd.exe');
    const system32 = path.join(systemRoot, 'System32');
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'Path';
    if (!String(env[pathKey] || '').toLowerCase().includes('system32')) {
      env[pathKey] = env[pathKey] ? `${system32};${env[pathKey]}` : system32;
    }
  }
  return env;
}

/**
 * @param {{ cwd?: string, onData?: (text: string) => void, onExit?: (code: number | null) => void }} opts
 */
function createTerminalSession(opts = {}) {
  const onData = opts.onData || (() => {});
  const onExit = opts.onExit || (() => {});
  const requestedCwd = opts.cwd && String(opts.cwd).trim() ? String(opts.cwd).trim() : '';
  const cwd = resolveSafeCwd(requestedCwd);
  const cwdFallback = requestedCwd && path.resolve(requestedCwd) !== cwd;

  const isWin = process.platform === 'win32';
  const shell = isWin ? resolveWindowsShell() : process.env.SHELL || '/bin/bash';
  const args = isWin ? [] : ['-i'];

  if (!isWin && !fs.existsSync(shell)) {
    const err = new Error(`Shell 不存在: ${shell}`);
    err.code = 'ENOENT';
    throw err;
  }
  if (isWin && shell !== 'cmd.exe' && !fs.existsSync(shell)) {
    const err = new Error(`找不到 cmd.exe: ${shell}`);
    err.code = 'ENOENT';
    throw err;
  }

  // 非 Windows 一律 UTF-8；Windows 走「UTF-8 严格优先 → GBK 回落」的自适应解码
  const makeDecoder = () =>
    isWin ? createOutputStreamDecoder() : (buf) => buf.toString('utf8');
  const decodeStdout = makeDecoder();
  const decodeStderr = makeDecoder();

  const proc = spawn(shell, args, {
    cwd,
    env: buildSpawnEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  proc.on('error', (err) => {
    onData(`\r\n[终端启动失败] ${err.message || err}\r\n`);
    onExit(1);
  });

  const write = (data) => {
    if (proc.stdin && !proc.stdin.destroyed) {
      try {
        proc.stdin.write(String(data));
      } catch {
        // ignore
      }
    }
  };

  const kill = () => {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  };

  // 每条管道各一个解码器：stdout / stderr 的半截多字节字符不能互相续接
  proc.stdout.on('data', (buf) => onData(decodeStdout(buf)));
  proc.stderr.on('data', (buf) => onData(decodeStderr(buf)));
  proc.on('exit', (code) => onExit(code));

  if (cwdFallback) {
    onData(`[工作目录不可用，已改用] ${cwd}\r\n`);
  }

  return { write, kill, pid: proc.pid, shell, cwd };
}

module.exports = {
  createTerminalSession,
  createOutputStreamDecoder
};
