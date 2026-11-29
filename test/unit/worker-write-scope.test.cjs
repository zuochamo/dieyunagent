'use strict';

/**
 * planner 并行 worker 的写作用域（`createWorkerWriteScope` / delegate 路径映射）。
 *
 * 这条边界是「多路写入子 Agent 能并行」的前提：没有它，模型用主工作区绝对路径
 * （system prompt 里写的就是它）就能绕过 worktree，等于两路同时改同一份文件。
 */

const path = require('path');
const {
  delegateAgentToolViaGateway,
  createWorkerWriteScope
} = require('../../src/agent/delegate-tool-gateway');

const WS = path.resolve(path.sep, 'ws');
const WT = path.join(WS, '.dieyun', 'worktrees', 'run1', 'A');

function fakeGateway() {
  const calls = [];
  return {
    calls,
    invokeRpc: async (method, params) => {
      calls.push({ method, params });
      return { ok: true };
    }
  };
}

function ctx(extra = {}) {
  return { workspacePath: WS, worktreePath: WT, sessionId: 's1', ...extra };
}

describe('worker 写作用域 · createWorkerWriteScope', () => {
  it('没有 worktreePath 时不启用作用域（普通对话 / 只读勘察 / 远端会话行为不变）', () => {
    expect(createWorkerWriteScope(WS, '')).toBeNull();
    expect(createWorkerWriteScope('ssh://host/srv/app', '')).toBeNull();
    // 远端工作区即便误传了 worktreePath 也不启用：本机 path.resolve 解析 POSIX 路径会得到假路径
    // 远端（SSH）现在按 POSIX 语义启用（见下面的「远端副本写作用域」用例）
    expect(createWorkerWriteScope('ssh://host/srv/app', '/srv/app/.wt')).not.toBeNull();
    // worktree 与工作区同一个目录（= 没有隔离）也不启用
    expect(createWorkerWriteScope(WS, WS)).toBeNull();
  });

  it('worktree 内原样、主工作区内重映射、两者之外拒绝', () => {
    const scope = createWorkerWriteScope(WS, WT);
    expect(scope).not.toBeNull();

    const insideWt = path.join(WT, 'src', 'a.js');
    expect(scope.map(insideWt)).toEqual({ path: insideWt });

    const insideWs = path.join(WS, 'src', 'a.js');
    expect(scope.map(insideWs)).toEqual({ path: path.join(WT, 'src', 'a.js') });

    const outside = path.resolve(path.sep, 'somewhere', 'else', 'a.js');
    const denied = scope.map(outside);
    expect(denied.denied.errorCode).toBe('WORKER_SCOPE_DENIED');
    expect(denied.denied.retryable).toBe(false);
    expect(String(denied.denied.error)).toContain(WT);
  });
});

describe('worker 写作用域 · 工具委托真的按它走', () => {
  it('fs_write_file 写主工作区绝对路径 → 落到 worktree 的同名相对路径', async () => {
    const gw = fakeGateway();
    const target = path.join(WS, 'src', 'a.js');
    await delegateAgentToolViaGateway(gw, 'fs_write_file', { filePath: target, content: 'x' }, ctx());
    expect(gw.calls[0].method).toBe('fs.write_file');
    expect(gw.calls[0].params.filePath).toBe(path.join(WT, 'src', 'a.js'));
  });

  it('fs_edit 的相对路径按 worktree 解析（模型写 workspace 相对路径也正确隔离）', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(
      gw,
      'fs_edit',
      { filePath: 'src/b.js', oldString: 'a', newString: 'b' },
      ctx()
    );
    expect(gw.calls[0].method).toBe('fs.edit_file');
    expect(gw.calls[0].params.filePath).toBe(path.join(WT, 'src', 'b.js'));
  });

  it('fs_write_file 目标在工作区之外 → 结构化拒绝，且不发起 RPC', async () => {
    const gw = fakeGateway();
    const outside = path.resolve(path.sep, 'somewhere', 'else.txt');
    const res = await delegateAgentToolViaGateway(
      gw,
      'fs_write_file',
      { filePath: outside, content: 'x' },
      ctx()
    );
    expect(res.errorCode).toBe('WORKER_SCOPE_DENIED');
    expect(gw.calls).toHaveLength(0);
  });

  it('host_exec 的绝对 cwd 同样收口（否则 cd 到主工作区即可绕过）', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(
      gw,
      'host_exec',
      { command: 'npm test', cwd: path.join(WS, 'pkg') },
      ctx()
    );
    expect(gw.calls[0].method).toBe('host.exec');
    expect(gw.calls[0].params.cwd).toBe(path.join(WT, 'pkg'));
  });

  it('浏览器落盘路径（screenshot filePath）也要落到 worktree', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(
      gw,
      'browser_screenshot',
      { filePath: path.join(WS, 'shot.png') },
      ctx()
    );
    expect(gw.calls[0].params.filePath).toBe(path.join(WT, 'shot.png'));
  });

  it('没有 worktreePath 时一切照旧（读写的路径不被改写）', async () => {
    const gw = fakeGateway();
    const target = path.join(WS, 'src', 'a.js');
    await delegateAgentToolViaGateway(
      gw,
      'fs_write_file',
      { filePath: target, content: 'x' },
      { workspacePath: WS, sessionId: 's1' }
    );
    expect(gw.calls[0].params.filePath).toBe(target);
  });
});

describe('worker 写作用域 · 写完必须能读回来（副本有就读副本）', () => {
  const fs = require('fs');
  const os = require('os');
  let root = '';
  let ws = '';
  let wt = '';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'dieyun-worker-scope-'));
    ws = path.join(root, 'ws');
    wt = path.join(ws, '.dieyun', 'worktrees', 'run1', 'A');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  });

  afterEach(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不影响断言 */
    }
  });

  it('副本里有的文件 → 读副本（否则「写完再读」会看到旧内容，模型会无限重试）', async () => {
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), '主工作区的旧内容');
    fs.writeFileSync(path.join(wt, 'src', 'a.js'), '副本里的新内容');
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(
      gw,
      'fs_read_file',
      { filePath: path.join(ws, 'src', 'a.js') },
      { workspacePath: ws, worktreePath: wt, sessionId: 's1' }
    );
    expect(gw.calls[0].method).toBe('fs.read_file');
    expect(gw.calls[0].params.filePath).toBe(path.join(wt, 'src', 'a.js'));
  });

  it('副本里没有的文件（未跟踪 / 构建产物）→ 读主工作区那一份', async () => {
    fs.writeFileSync(path.join(ws, 'src', 'vendor.js'), '只在主工作区');
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(
      gw,
      'fs_read_file',
      { filePath: path.join(ws, 'src', 'vendor.js') },
      { workspacePath: ws, worktreePath: wt, sessionId: 's1' }
    );
    expect(gw.calls[0].params.filePath).toBe(path.join(ws, 'src', 'vendor.js'));
  });

  it('host_exec 的相对 cwd 也落到副本（不处理会被 Gateway 按主工作区解析）', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(
      gw,
      'host_exec',
      { command: 'npm test', cwd: 'src' },
      { workspacePath: ws, worktreePath: wt, sessionId: 's1' }
    );
    expect(gw.calls[0].method).toBe('host.exec');
    expect(gw.calls[0].params.cwd).toBe(path.join(wt, 'src'));
  });
});

describe('远端（SSH）副本写作用域 · POSIX 语义', () => {
  const WS_URI = 'ssh://host/srv/app/.dieyun/worktrees/sess-1/main';
  const WT_POSIX = '/srv/app/.dieyun/worktrees/run-1/A';

  it('会话副本 URI + per-role POSIX 副本 → 启用作用域（以前直接不启用）', () => {
    const scope = createWorkerWriteScope(WS_URI, WT_POSIX);
    expect(scope).not.toBeNull();
    expect(scope.remote).toBe(true);
    expect(scope.root).toBe(WT_POSIX);
    // 会话副本与它所属的仓库根都算主侧
    expect(scope.mainRoots).toContain('/srv/app/.dieyun/worktrees/sess-1/main');
    expect(scope.mainRoots).toContain('/srv/app');
  });

  it('副本内原样 / 会话副本内重映射 / 仓库根内重映射 / 其余拒绝', () => {
    const scope = createWorkerWriteScope(WS_URI, WT_POSIX);

    expect(scope.map('/srv/app/.dieyun/worktrees/run-1/A/src/a.go')).toEqual({
      path: '/srv/app/.dieyun/worktrees/run-1/A/src/a.go'
    });
    expect(scope.map('/srv/app/.dieyun/worktrees/sess-1/main/src/a.go')).toEqual({
      path: '/srv/app/.dieyun/worktrees/run-1/A/src/a.go'
    });
    // 远端 worker 最常见的绝对路径：仓库根下的文件
    expect(scope.map('/srv/app/internal/api/x.go')).toEqual({
      path: '/srv/app/.dieyun/worktrees/run-1/A/internal/api/x.go'
    });

    const denied = scope.map('/home/someone/elsewhere/x.go');
    expect(denied.denied.errorCode).toBe('WORKER_SCOPE_DENIED');
    expect(denied.denied.retryable).toBe(false);
    expect(String(denied.denied.error)).toContain(WT_POSIX);
  });

  it('相对路径不在这里重映射（已由 resolvePath 拼到副本）', () => {
    const scope = createWorkerWriteScope(WS_URI, WT_POSIX);
    expect(scope.map('src/a.go')).toEqual({ path: 'src/a.go' });
  });

  it('读不重映射（远端没有本机 fs 可判存在性）', () => {
    const scope = createWorkerWriteScope(WS_URI, WT_POSIX);
    expect(scope.mapRead('/srv/app/internal/api/x.go')).toBe('/srv/app/internal/api/x.go');
  });

  it('会话副本与副本同一条路径（没有隔离）→ 不启用', () => {
    expect(createWorkerWriteScope(WS_URI, '/srv/app/.dieyun/worktrees/sess-1/main')).toBeNull();
  });

  it('owns() 只认副本里的 POSIX 绝对路径（声明根靠它判）', () => {
    const scope = createWorkerWriteScope(WS_URI, WT_POSIX);
    expect(scope.owns(`${WT_POSIX}/src/a.go`)).toBe(true);
    expect(scope.owns(WT_POSIX)).toBe(true);
    expect(scope.owns('/srv/app/.dieyun/worktrees/sess-1/main/src/a.go')).toBe(false);
    expect(scope.owns('src/a.go')).toBe(false);
    expect(scope.owns('')).toBe(false);
  });
});

/**
 * 回归（2026-11-29 SSH + `fan_out`）：
 *
 * 会话副本 `…/worktrees/<sess>/main` 与并行副本 `…/worktrees/<run>/<role>` 同级。写作用域把每一次
 * 写都指向副本，而远端白名单（`remoteAllowedRoots` = 声明根 + $HOME + /tmp）只认「这条连接声明的
 * 那个根」—— 声明会话副本根时副本落点不在白名单里，`PATH_NOT_ALLOWED` 与 `WORKER_SCOPE_DENIED`
 * 互锁，子 Agent 读得动、一行都写不进去。
 *
 * 修法：声明根跟着落点走（副本里 → 声明副本，其余 → 照旧声明会话副本），不放宽远端白名单。
 */
describe('远端（SSH）副本写作用域 · 声明根跟着落点走', () => {
  const WS_URI = 'ssh://dieyunx@192.168.31.62/srv/app/.dieyun/worktrees/sess-1/main';
  const SESSION_ROOT = '/srv/app/.dieyun/worktrees/sess-1/main';
  const WT_POSIX = '/srv/app/.dieyun/worktrees/run-1/A';
  const WT_URI = `ssh://dieyunx@192.168.31.62${WT_POSIX}`;

  function remoteCtx(extra = {}) {
    return { workspacePath: WS_URI, worktreePath: WT_POSIX, sessionId: 's1', ...extra };
  }

  it('写副本 → 声明副本根（否则远端白名单必拒）', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(gw, 'fs_write_file', { filePath: 'src/a.go', content: 'x' }, remoteCtx());
    expect(gw.calls[0].params.filePath).toBe(`${WT_POSIX}/src/a.go`);
    expect(gw.calls[0].params.runWorkspaceRoot).toBe(WT_URI);
  });

  it('写会话副本的绝对路径 → 重映射到副本，声明副本根', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(
      gw,
      'fs_write_file',
      { filePath: `${SESSION_ROOT}/src/a.go`, content: 'x' },
      remoteCtx()
    );
    expect(gw.calls[0].params.filePath).toBe(`${WT_POSIX}/src/a.go`);
    expect(gw.calls[0].params.runWorkspaceRoot).toBe(WT_URI);
  });

  it('读会话副本（system prompt 里给模型的就是它）→ 声明根不变，仍然是会话副本', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(
      gw,
      'fs_read_file',
      { filePath: `${SESSION_ROOT}/src/a.go` },
      remoteCtx()
    );
    expect(gw.calls[0].params.filePath).toBe(`${SESSION_ROOT}/src/a.go`);
    expect(gw.calls[0].params.runWorkspaceRoot).toBe(WS_URI);
  });

  it('host_exec 默认 cwd = 副本，声明副本根', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(gw, 'host_exec', { command: 'touch ./probe' }, remoteCtx());
    expect(gw.calls[0].params.cwd).toBe(WT_POSIX);
    expect(gw.calls[0].params.runWorkspaceRoot).toBe(WT_URI);
  });

  it('host_exec 的相对 cwd 按副本的 POSIX 方言拼（不能拼成 \\srv\\…\\src）', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(
      gw,
      'host_exec',
      { command: 'npm test', cwd: 'packages/api' },
      remoteCtx()
    );
    expect(gw.calls[0].params.cwd).toBe(`${WT_POSIX}/packages/api`);
    expect(gw.calls[0].params.runWorkspaceRoot).toBe(WT_URI);
  });

  it('host_exec local:true 不拿远端副本当本机 cwd', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(
      gw,
      'host_exec',
      { command: 'dir', local: true },
      remoteCtx()
    );
    expect(gw.calls[0].params.cwd).toBeUndefined();
    expect(gw.calls[0].params.local).toBe(true);
  });

  it('没有路径参数的 grep / glob 声明副本根（本轮真正在工作的那棵树）', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(gw, 'grep', { pattern: 'x' }, remoteCtx());
    expect(gw.calls[0].params.runWorkspaceRoot).toBe(WT_URI);
    await delegateAgentToolViaGateway(gw, 'glob', { pattern: '**/*.go' }, remoteCtx());
    expect(gw.calls[1].params.runWorkspaceRoot).toBe(WT_URI);
  });

  it('codebase / graph 显式 workspaceRoot（会话副本）→ 声明根仍是会话副本，不制造 WORKSPACE_SCOPE_MISMATCH', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(gw, 'codebase_search', { query: 'x' }, remoteCtx());
    expect(gw.calls[0].params.workspaceRoot).toBe(WS_URI);
    expect(gw.calls[0].params.runWorkspaceRoot).toBe(WS_URI);
  });

  it('本地 worker（非 SSH）不受影响：runWorkspaceRoot 仍是 workspacePath', async () => {
    const gw = fakeGateway();
    await delegateAgentToolViaGateway(gw, 'fs_write_file', { filePath: 'src/a.js', content: 'x' }, ctx());
    expect(gw.calls[0].params.runWorkspaceRoot).toBe(WS);
  });
});
