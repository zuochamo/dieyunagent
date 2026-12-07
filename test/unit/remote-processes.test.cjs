'use strict';

/**
 * 远端（SSH）后台进程句柄表：detached 启动 → list / output / kill 三件事与本地同形。
 * 用假 ssh 适配器（exec / sftpStat / sftpReadFile）跑，不需要真主机。
 */

const {
  LOG_DIR,
  startRemoteDetached,
  listRemoteProcesses,
  readRemoteOutput,
  waitRemoteProcess,
  killRemoteProcess,
  takeSettledRemoteReports,
  resetRemoteHandlesForTest
} = require('../../src/gateway/remote-processes');

function fakeSsh(handlers = {}) {
  const calls = { exec: [], stat: [], read: [] };
  const ssh = {
    calls,
    async exec(script, cwd, timeoutMs) {
      calls.exec.push({ script, cwd, timeoutMs });
      if (handlers.exec) return handlers.exec(script, cwd, timeoutMs);
      return { code: 0, stdout: '', stderr: '' };
    },
    async sftpStat(p) {
      calls.stat.push(p);
      if (handlers.stat) return handlers.stat(p);
      const size = handlers.fileSize ? handlers.fileSize(p) : 0;
      return { size, mode: 0o100644 };
    },
    async sftpReadFile(p, limit, start = 0) {
      calls.read.push({ p, limit, start });
      const text = handlers.fileText ? handlers.fileText(p) : '';
      const buf = Buffer.from(text.slice(start, start + limit), 'utf8');
      return { buf, truncated: false, size: Buffer.byteLength(text) };
    }
  };
  return ssh;
}

beforeEach(() => resetRemoteHandlesForTest());

describe('startRemoteDetached', () => {
  it('setsid + 输出落盘 + 返回句柄与 pid', async () => {
    const ssh = fakeSsh({ exec: () => ({ code: 0, stdout: '4242\n', stderr: '' }) });
    const res = await startRemoteDetached({ ssh, cwd: '/srv/app', command: 'python3 app.py', sessionId: 's1' });
    expect(res.pid).toBe(4242);
    expect(res.id).toMatch(/^sshproc-\d+$/);
    expect(res.logPath.startsWith(`${LOG_DIR}/`)).toBe(true);
    expect(res.errLogPath).toContain('.err.log');
    expect(res.statusPath).toContain('.status');
    const script = ssh.calls.exec[0].script;
    expect(script).toContain('command -v setsid');
    expect(script).toContain('setsid bash -c');
    expect(script).toContain('echo $!');
    expect(script).toContain(res.logPath);
    // 退出码落在状态文件里：后台句柄没有 ssh exit-status，`host_exec waitMs` 靠它报 code
    expect(script).toContain('echo $? > ');
    expect(script).toContain(`${res.statusPath}`);
    expect(ssh.calls.exec[0].cwd).toBe('/srv/app');
  });

  it('命令里的单引号被安全转义（不会截断远端脚本）', async () => {
    const ssh = fakeSsh({ exec: () => ({ code: 0, stdout: '7\n' }) });
    const res = await startRemoteDetached({ ssh, command: `python3 -c 'print("a b")'` });
    const script = ssh.calls.exec[0].script;
    // '\'' 是 POSIX 单引号转义：命令里的每个 ' 都变成 '\''，不会提前闭合外层引号
    expect(script).toContain(`python3 -c '\\''print("a b")'\\''`);
    // 命令包在子 shell 里，退出码那一行紧跟其后 —— 命令自己 `exit 3` 时也跑得到
    const inner = script.slice(script.indexOf("setsid bash -c '"));
    expect(inner.indexOf('(\n')).toBeLessThan(inner.indexOf('print("a b")'));
    expect(inner.indexOf('echo $? > ')).toBeGreaterThan(inner.indexOf('print("a b")'));
    expect(inner.indexOf(`${res.statusPath}`)).toBeGreaterThan(inner.indexOf('echo $? > '));
  });
});

describe('listRemoteProcesses', () => {
  it('判活走 kill -0，活着的才列出；includeFinished 才带已结束的', async () => {
    let alive = true;
    const ssh = fakeSsh({
      exec: (script) => {
        if (script.includes('kill -0')) return { code: 0, stdout: alive ? '4242:1' : '4242:0' };
        return { code: 0, stdout: '4242\n' };
      }
    });
    await startRemoteDetached({ ssh, command: 'sleep 100', sessionId: 's1' });

    const running = await listRemoteProcesses({ ssh, sessionId: 's1' });
    expect(running.count).toBe(1);
    expect(running.processes[0]).toMatchObject({ pid: 4242, alive: true, remote: true, detached: true });

    alive = false;
    const hidden = await listRemoteProcesses({ ssh, sessionId: 's1' });
    expect(hidden.count).toBe(0);
    const shown = await listRemoteProcesses({ ssh, sessionId: 's1', includeFinished: true });
    expect(shown.count).toBe(1);
    expect(shown.processes[0].alive).toBe(false);
  });

  it('别的会话的句柄不串到本会话', async () => {
    const ssh = fakeSsh({ exec: () => ({ code: 0, stdout: '9\n' }) });
    await startRemoteDetached({ ssh, command: 'sleep 1', sessionId: 'other' });
    const res = await listRemoteProcesses({ ssh, sessionId: 'mine', includeFinished: true });
    expect(res.count).toBe(0);
  });
});

describe('readRemoteOutput', () => {
  it('读落盘日志的尾部，并支持 offset 增量', async () => {
    const text = 'line1\nline2\nline3\n';
    const ssh = fakeSsh({
      exec: (script) =>
        script.includes('kill -0') ? { code: 0, stdout: setAlive ? '4242:1' : '4242:0' } : { code: 0, stdout: '4242\n' },
      fileSize: () => Buffer.byteLength(text),
      fileText: () => text
    });
    let setAlive = true;
    const started = await startRemoteDetached({ ssh, command: 'tail -f x', sessionId: 's1' });

    const first = await readRemoteOutput({ ssh, id: started.id, tailBytes: 4096, sessionId: 's1' });
    expect(first.ok).toBe(true);
    expect(first.stdout).toContain('line3');
    expect(first.alive).toBe(true);
    expect(first.offset.stdout).toBe(text.length);

    const next = await readRemoteOutput({
      ssh,
      id: started.id,
      offset: first.offset.stdout,
      tailBytes: 4096,
      sessionId: 's1'
    });
    expect(next.stdout).toBe(''); // 没有新输出
    expect(next.offset.stdout).toBe(text.length);
  });

  it('未登记的句柄给出可执行提示（不允许猜任意远端进程）', async () => {
    const ssh = fakeSsh();
    const res = await readRemoteOutput({ ssh, id: 'sshproc-404' });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('PROC_NOT_FOUND');
    expect(res.hint).toContain('host_proc');
  });
});

describe('waitRemoteProcess（host_exec waitMs 的远端实现）', () => {
  /** 一个「日志 + 退出码状态文件」都在的假远端；`exited` 决定进程什么时候结束。 */
  function remoteWithLogs({ exited = 'atOnce', exitCode = '0', out = 'done\n' } = {}) {
    const state = { alive: exited !== 'atOnce', waitCalls: 0 };
    const ssh = fakeSsh({
      exec: (script) => {
        if (script.includes('command -v setsid')) return { code: 0, stdout: '4242\n' };
        if (script.includes('end=$(( $(date +%s)')) {
          state.waitCalls += 1;
          if (exited === 'duringWait') state.alive = false;
          return { code: 0, stdout: state.alive ? 'ALIVE' : 'DEAD' };
        }
        if (script.includes('kill -0')) return { code: 0, stdout: `4242:${state.alive ? 1 : 0}` };
        return { code: 0, stdout: '' };
      },
      fileSize: (p) => {
        if (p.endsWith('.out.log')) return Buffer.byteLength(out);
        if (p.endsWith('.status')) return exitCode == null ? 0 : 2;
        return 0;
      },
      fileText: (p) => {
        if (p.endsWith('.out.log')) return out;
        if (p.endsWith('.status')) return exitCode == null ? '' : `${exitCode}\n`;
        return '';
      }
    });
    ssh.state = state;
    return ssh;
  }

  it('等待用一条 ssh exec 完成（不在本地按 250ms 轮询判活）', async () => {
    const ssh = remoteWithLogs({ exited: 'duringWait' });
    const started = await startRemoteDetached({ ssh, command: 'npm run build', sessionId: 's1' });
    const res = await waitRemoteProcess({ ssh, id: started.id, sessionId: 's1', waitMs: 5000 });
    expect(res.ok).toBe(true);
    expect(res.alive).toBe(false);
    expect(res.stdout).toContain('done');
    expect(ssh.state.waitCalls).toBe(1);
    // 判活只在进入等待前问一次
    expect(ssh.calls.exec.filter((c) => c.script.includes('kill -0')).length).toBeLessThanOrEqual(2);
  });

  it('结束时报出真实退出码（后台句柄没有 ssh exit-status）', async () => {
    const ssh = remoteWithLogs({ exited: 'atOnce', exitCode: '2' });
    const started = await startRemoteDetached({ ssh, command: 'tsc --noEmit', sessionId: 's1' });
    const res = await waitRemoteProcess({ ssh, id: started.id, sessionId: 's1', waitMs: 5000 });
    expect(res.exitCode).toBe(2);
  });

  it('到点还在跑 → alive=true 且 exitCode 为 null（不猜「成功」）', async () => {
    const ssh = remoteWithLogs({ exited: 'never' });
    const started = await startRemoteDetached({ ssh, command: 'sleep 100', sessionId: 's1' });
    const res = await waitRemoteProcess({ ssh, id: started.id, sessionId: 's1', waitMs: 1000 });
    expect(res.alive).toBe(true);
    expect(res.exitCode).toBeNull();
  });

  it('未登记的句柄给出可执行提示', async () => {
    const ssh = fakeSsh();
    const res = await waitRemoteProcess({ ssh, id: 'sshproc-404', waitMs: 100 });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('PROC_NOT_FOUND');
  });

  it('窗口内跑完：已经投递过，下一轮不再当「后台任务已结束」补报一次', async () => {
    // 这条是 `readRemoteOutput` 早就有的口径（`rec.reportedAt`），`waitRemoteProcess` 漏了它：
    // 于是 `host_exec {waitMs}` 在窗口内跑完时，本轮已经拿到 code + 输出，
    // 下一轮系统提示里还会再插一条「某后台任务已结束」+ 同一份输出。
    const ssh = remoteWithLogs({ exited: 'atOnce', exitCode: '0' });
    const started = await startRemoteDetached({ ssh, command: 'npm run build', sessionId: 's1' });
    const res = await waitRemoteProcess({ ssh, id: started.id, sessionId: 's1', waitMs: 5000 });
    expect(res.alive).toBe(false);
    expect(res.stdout).toContain('done');
    const reports = await takeSettledRemoteReports({ ssh, sessionId: 's1' });
    expect(reports.count).toBe(0);
  });

  it('日志读不到：明确标成「结果不可读」，不把空串当成「命令没输出」', async () => {
    const base = remoteWithLogs({ exited: 'atOnce', exitCode: '2' });
    const broken = {
      ...base,
      sftpStat: async () => {
        throw new Error('sftp disabled');
      },
      sftpReadFile: async () => {
        throw new Error('sftp disabled');
      }
    };
    const started = await startRemoteDetached({ ssh: broken, command: 'tsc --noEmit', sessionId: 's1' });
    const res = await waitRemoteProcess({ ssh: broken, id: started.id, sessionId: 's1', waitMs: 5000 });
    expect(res.alive).toBe(false);
    expect(res.outputUnreadable).toBe(true);
    expect(res.stdout).toBe('');
    expect(res.logPath).toContain(LOG_DIR);
  });
});

describe('killRemoteProcess', () => {
  it('按进程组结束并回报结果', async () => {
    const ssh = fakeSsh({
      exec: (script) => {
        if (script.includes('kill -TERM')) return { code: 0, stdout: 'DEAD' };
        return { code: 0, stdout: '4242\n' };
      }
    });
    const started = await startRemoteDetached({ ssh, command: 'sleep 100', sessionId: 's1' });
    const res = await killRemoteProcess({ ssh, id: started.id, sessionId: 's1' });
    expect(res.ok).toBe(true);
    expect(res.killed[0]).toMatchObject({ id: started.id, pid: 4242, alive: false });
    const killScript = ssh.calls.exec.find((c) => c.script.includes('kill -TERM'));
    expect(killScript.script).toContain('kill -TERM -4242');
    expect(killScript.script).toContain('kill -KILL -4242');
  });

  it('拒绝结束不是 host_exec 启动的 PID', async () => {
    const ssh = fakeSsh();
    const res = await killRemoteProcess({ ssh, pid: 999999, sessionId: 's1' });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('PROC_NOT_FOUND');
  });

  it('会话不匹配时拒绝', async () => {
    const ssh = fakeSsh({ exec: () => ({ code: 0, stdout: '11\n' }) });
    const started = await startRemoteDetached({ ssh, command: 'sleep 1', sessionId: 'other' });
    const res = await killRemoteProcess({ ssh, id: started.id, sessionId: 'mine' });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('PROC_SESSION_MISMATCH');
  });
});
