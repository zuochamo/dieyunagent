'use strict';

/**
 * SSH 远端的 `host_exec waitMs` 长任务语义（与本机 `runShell(keepOnTimeout)` 同一口径）。
 *
 * 钉住的事故（2026-12-05）：远端分支只认 `timeoutMs`，`waitMs` 被忽略 ——
 * 模型按 catalog 给 `waitMs=180000` 的长任务在默认 90s 被 SSH 通道砍掉，
 * 于是它改用 `timeoutMs=600000` + `sleep` 轮询在前台死等，两轮各卡 9.5 分钟无任何输出。
 *
 * 契约：
 *  - 窗口内跑完 → 与前台执行同形（code / stdout / stderr）；
 *  - 到点没跑完 → 不杀进程，交 handle + 已产生的输出（host_proc 续读）；
 *  - 判断依据走既有 detached 句柄表（setsid + 落盘 + 退出码文件），不另造机制。
 */

const { createHostHandlers } = require('../../src/gateway/handlers/host');
const { LOG_DIR, resetRemoteHandlesForTest } = require('../../src/gateway/remote-processes');

/**
 * 假 ssh：start / wait / probe 三类脚本按内容分辨，日志与状态文件走 sftp。
 * @param {{ alive?: boolean, exitCode?: string | null, stdout?: string, stderr?: string }} sim
 */
function fakeSsh(sim = {}) {
  const state = {
    alive: sim.alive === true,
    exitCode: sim.exitCode === undefined ? '0' : sim.exitCode,
    stdout: sim.stdout || '',
    stderr: sim.stderr || ''
  };
  const calls = { exec: [], stat: [], read: [], killed: 0 };
  const ssh = {
    calls,
    state,
    async exec(script, cwd, timeoutMs) {
      calls.exec.push({ script, cwd, timeoutMs });
      // 启动脚本：`{ mkdir -p …; if command -v setsid … }`
      if (script.includes('command -v setsid')) return { code: 0, stdout: '4242\n', stderr: '' };
      // 等待脚本：「等到结束或窗口用尽」
      if (script.includes('end=$(( $(date +%s)')) {
        return { code: 0, stdout: state.alive ? 'ALIVE\n' : 'DEAD\n', stderr: '' };
      }
      // kill -0 判活（probeAlive）
      if (script.includes('kill -0')) return { code: 0, stdout: `4242:${state.alive ? 1 : 0}`, stderr: '' };
      // kill（进程组结束）
      if (script.includes('kill -TERM')) {
        calls.killed += 1;
        state.alive = false;
        return { code: 0, stdout: 'DEAD' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
    async sftpStat(p) {
      calls.stat.push(p);
      if (p.endsWith('.out.log')) return { size: Buffer.byteLength(state.stdout), mode: 0o100644 };
      if (p.endsWith('.err.log')) return { size: Buffer.byteLength(state.stderr), mode: 0o100644 };
      if (p.endsWith('.status')) {
        return state.exitCode == null
          ? { size: 0, mode: 0o100644 }
          : { size: Buffer.byteLength(state.exitCode) + 1, mode: 0o100644 };
      }
      return { size: 0, mode: 0o100644 };
    },
    async sftpReadFile(p, limit, start = 0) {
      calls.read.push({ p, limit, start });
      const text = p.endsWith('.status') ? (state.exitCode == null ? '' : `${state.exitCode}\n`) : p.endsWith('.err.log') ? state.stderr : state.stdout;
      const buf = Buffer.from(text.slice(start, start + limit), 'utf8');
      return { buf, truncated: false, size: Buffer.byteLength(text) };
    }
  };
  return ssh;
}

function makeHandlers({ ssh, mode = 'danger-full-access' } = {}) {
  const calls = { shell: [], contexts: [], decisions: [] };
  const handlers = createHostHandlers({
    assertHostEnabled: () => {},
    ctx: { userDataPath: '' },
    perms: { shellExec: true },
    validateShellCommand: () => ({ ok: true }),
    resolveCallWorkspaceTarget: () => ({ kind: 'ssh', remotePath: '/srv/app' }),
    normalizeRemotePath: (p) => p,
    getRemoteFs: () => ({
      root: '/srv/app',
      resolve: (p) => (String(p).startsWith('/') ? String(p) : `/srv/app/${p}`)
    }),
    resolveFsTarget: (p) => ({ kind: 'remote', path: p }),
    requireSshForCall: () => ssh,
    cwdForCall: () => '/srv/app',
    readRootsForCall: () => [],
    runShellDetached: async (command, opts) => {
      calls.shell.push({ command, opts, detached: true });
      return { code: 0, handle: 'hostproc-9' };
    },
    runShell: async (command, opts) => {
      calls.shell.push({ command, opts });
      return { code: 0, stdout: 'LOCAL', stderr: '' };
    },
    listProcessHandles: () => ({ ok: true, processes: [] }),
    takeSettledReports: () => ({ ok: true, count: 0, jobs: [] }),
    killProcessHandle: async () => ({ ok: true }),
    readProcessOutput: async () => ({ ok: true, stdout: 'LOCAL_OUT' }),
    getActiveCallSessionId: () => 's1',
    isSshConnectedForCall: () => true,
    defaultCwd: null,
    openExternalUrl: async () => ({ ok: true }),
    normalizeFilePathInput: (p) => p,
    printImage: async (abs) => ({ ok: true, path: abs }),
    assertAllowedPath: (p) => p,
    remoteSandboxScope: () => ({ workspaceRoot: '/srv/app', allowedRoots: ['/srv/app', '/tmp'] }),
    sandbox: {
      context: (extra) => {
        calls.contexts.push(extra || {});
        return { mode, workspaceRoots: ['/srv/app', '/tmp'], internalRoots: [], cwd: extra && extra.cwd };
      },
      guard: async (decision) => {
        calls.decisions.push(decision);
        return null;
      }
    }
  });
  return { handlers, calls };
}

beforeEach(() => resetRemoteHandlesForTest());

describe('host_exec waitMs（SSH 远端）', () => {
  it('窗口内跑完 → 与前台执行同形：返回真实退出码与输出', async () => {
    const ssh = fakeSsh({ alive: false, exitCode: '2', stdout: 'TSC EXIT=2\nsome output\n' });
    const { handlers } = makeHandlers({ ssh });
    const out = await handlers['host.exec']({ command: 'tsc --noEmit', waitMs: 30000 });

    expect(out.remote).toBe(true);
    expect(out.code).toBe(2);
    expect(out.stdout).toContain('some output');
    expect(out.timedOut).toBeUndefined();
    expect(out.stillRunning).toBeUndefined();
    // 命令是「先脱管起成句柄」再等，而不是直接塞进一条 ssh exec（那条超时会把输出和句柄一起丢）
    const startCall = ssh.calls.exec.find((c) => c.script.includes('command -v setsid'));
    expect(startCall).toBeTruthy();
    expect(startCall.script).toContain(`${LOG_DIR}/`);
    // 退出码来自启动时落盘的状态文件
    expect(ssh.calls.read.some((r) => r.p.endsWith('.status'))).toBe(true);
  });

  it('到点没跑完 → 不杀进程，交 handle + 已产生的输出', async () => {
    const ssh = fakeSsh({ alive: true, stdout: 'building... 40%\n' });
    const { handlers } = makeHandlers({ ssh });
    const out = await handlers['host.exec']({ command: 'npm run build', waitMs: 2000 });

    expect(out).toMatchObject({ remote: true, timedOut: true, stillRunning: true, pid: 4242 });
    expect(out.handle).toMatch(/^sshproc-\d+$/);
    expect(out.code).toBeNull();
    expect(out.stdout).toContain('building');
    expect(out.hint).toContain('host_proc');
    expect(out.hint).toContain(out.handle);
    expect(ssh.calls.killed).toBe(0); // 绝不杀：这是「转后台」不是「超时终止」
  });

  it('keepOnTimeout 单独给时窗口取 timeoutMs（与本机同口径）', async () => {
    const ssh = fakeSsh({ alive: true });
    const { handlers } = makeHandlers({ ssh });
    const out = await handlers['host.exec']({ command: 'make', timeoutMs: 2000, keepOnTimeout: true });
    expect(out).toMatchObject({ timedOut: true, stillRunning: true });
    expect(out.waitedMs).toBeGreaterThan(0);
    // 等待脚本的等待窗口来自 timeoutMs（窗口上限同样走 exec-limits，不在这里另写数字）
    const waitCall = ssh.calls.exec.find((c) => c.script.includes('end=$(( $(date +%s)'));
    expect(waitCall).toBeTruthy();
    expect(waitCall.timeoutMs).toBe(2000 + 15000);
  });

  it('没给 waitMs / keepOnTimeout 时仍是原来那条前台 exec（不额外起后台进程）', async () => {
    // 前台路径走 ssh.exec 直连：让「非后台启动脚本」返回前台结果
    const execOnly = {
      calls: { exec: [] },
      async exec(command, cwd, timeoutMs) {
        execOnly.calls.exec.push({ command, cwd, timeoutMs });
        return { code: 0, stdout: 'FOREGROUND', stderr: '' };
      }
    };
    const { handlers } = makeHandlers({ ssh: execOnly });
    const out = await handlers['host.exec']({ command: 'echo hi' });
    expect(out).toMatchObject({ remote: true, code: 0, stdout: 'FOREGROUND' });
    expect(execOnly.calls.exec).toHaveLength(1);
    expect(execOnly.calls.exec[0].command).toBe('echo hi');
  });

  it('等待期间连接抖了（拿不到结论）→ 如实报「结果未知」并交句柄，不谎报失败', async () => {
    const ssh = fakeSsh({ alive: true });
    const brokenAfterStart = {
      calls: { exec: [] },
      async exec(script, cwd, timeoutMs) {
        brokenAfterStart.calls.exec.push({ script });
        if (script.includes('command -v setsid')) return { code: 0, stdout: '4242\n' };
        throw Object.assign(new Error('channel closed'), { code: 'SSH_EXEC_UNKNOWN_STATUS' });
      },
      async sftpStat(p) {
        return p.endsWith('.out.log') ? { size: 5, mode: 0o100644 } : { size: 0, mode: 0o100644 };
      },
      async sftpReadFile(p, limit, start = 0) {
        const buf = Buffer.from(p.endsWith('.out.log') ? 'start\n' : '', 'utf8');
        return { buf, truncated: false, size: 5 };
      }
    };
    const { handlers } = makeHandlers({ ssh: brokenAfterStart });
    const out = await handlers['host.exec']({ command: 'sleep 100', waitMs: 1000 });
    // kill -0 探活同样会失败 → 这条命令的结论未知
    expect(out.stillRunning).toBe(true);
    expect(out.handle).toMatch(/^sshproc-\d+$/);
    expect(String(out.hint)).toContain('host_proc');
    expect(ssh.calls.exec).toHaveLength(0); // 假 ssh 没被用到（确认走的是注入的那个）
  });
});
