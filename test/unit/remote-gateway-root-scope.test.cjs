'use strict';
/**
 * 远端连接的「声明根 = 本次调用的作用域根」。
 *
 * 现场（2026-11-28）：SSH 会话跑在副本 `<repo>/.dieyun/worktrees/<id>/main`，知识归纳要写
 * `<repo>/.dieyun/memory.md`（项目记忆必须落仓库根，副本会被回收）。旧实现按「激活会话」取
 * 连接，隧道 `hello{workspace}` 声明的是副本根；远端 daemon 的可用根是按**声明根**派生的
 * （声明根 + `$HOME` + `/tmp`，见 `gateway/path-policy.remoteAllowedRoots`），于是仓库根的
 * 路径被拒：`fs.write_file` 的撤回快照读不到原文 → `已放弃本次写入（.dieyun/memory.md）：
 * 路径不在白名单内`。改法是只让连接声明的根跟调用作用域走（同一个 daemon、同一个 socket）。
 *
 * 这里锁住五件事：
 *  1. 同主机的不同根共用同一个 socket，但 key / 声明的根是**本次调用要的那个**；
 *  2. 本来就是这个根：原样交出 manager 的 info（不重拼 key，缓存不吃额外条目）；
 *  3. 拿不到活槽 / 非 ssh 目标 → null（调用方按 SFTP 兜底，绝不拿错根凑）；
 *  4. daemon 建会话不再预热索引 core（否则「只为写一个文件的根」会常驻一份 core + 索引库）；
 *  5. `gateway/rpc.js` 交出去的 scope 就是**路径解析用的那份** `resolveCallWorkspaceTarget()`。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRemoteGatewayPool } = require('../../src/ssh/remote-gateway-pool');
const { createRemoteGatewayHandlers } = require('../../src/remote/minimal-gateway-host');
const { createRemoteAgentFsAdapter } = require('../../src/gateway/remote-agent-fs');
const { createFsHandlers } = require('../../src/gateway/handlers/fs');
const { createRpcHandlers } = require('../../src/gateway/rpc');
const { remoteAllowedRoots, assertAllowedPath } = require('../../src/gateway/path-policy');

const HOST = { kind: 'ssh', host: 'h1', port: 22, username: 'u' };
const WT_ROOT = '/run/media/u/repo/.dieyun/worktrees/sess-1/main';
const REPO_ROOT = '/run/media/u/repo';
const HOST_HOME = '/home/u';
const OTHER_ROOT = '/run/media/u/other';

const wtTarget = { ...HOST, remotePath: WT_ROOT };
const repoTarget = { ...HOST, remotePath: REPO_ROOT };
const otherTarget = { ...HOST, remotePath: OTHER_ROOT };

/** 假 manager：只需 isActive / getInfo / ensureRemoteGateway，验的是池子的派发而不是部署 */
function makePool() {
  const managers = [];
  const pool = createRemoteGatewayPool({
    log: () => {},
    createManager: () => {
      const state = { root: '', active: true };
      /** 与真 manager 一致：同一个根反复问拿到的是**同一份** info（缓存/身份都用它） */
      let cached = null;
      const manager = {
        state,
        async ensureRemoteGateway(ctx) {
          state.root = String(ctx.workspaceRemotePath || '/');
          cached = null;
          return manager.getInfo();
        },
        isActive: () => state.active,
        getInfo: () => {
          if (!state.active) return null;
          if (!cached) {
            cached = {
              key: `/sock#${state.root}`,
              socketPath: '/sock',
              workspaceRoot: state.root,
              openChannel: () => {}
            };
          }
          return cached;
        },
        stop: async () => {
          state.active = false;
        }
      };
      managers.push(manager);
      return manager;
    }
  });
  return { pool, managers };
}

describe('声明根 = 本次调用作用域根', () => {
  it('会话在副本里、调用要仓库根：同一个 socket，但声明的根是仓库根', async () => {
    const { pool } = makePool();
    // 会话激活时只为副本根 ensure 过（这就是 daemon 上唯一活着的槽）
    await pool.ensureForTarget(wtTarget, {}, {});

    const info = pool.getInfoForWorkspace(repoTarget);
    assert.ok(info, '应当能从同主机活槽借到 socket');
    assert.equal(info.socketPath, '/sock');
    assert.equal(info.workspaceRoot, REPO_ROOT, '声明的根必须是本次调用要的根');
    // key 必须带声明根：同一 socket 上一条连接一个 workspace
    assert.equal(info.key, `/sock#${REPO_ROOT}`);
    assert.equal(typeof info.openChannel, 'function');
  });

  it('调用要的就是会话那个根：原样交出 manager 的 info', async () => {
    const { pool } = makePool();
    await pool.ensureForTarget(wtTarget, {}, {});
    const exact = pool.getInfoForTarget(wtTarget);
    const viaWorkspace = pool.getInfoForWorkspace(wtTarget);
    assert.equal(viaWorkspace, exact);
  });

  it('同主机第三个根同样按调用根声明（不是按槽位根）', async () => {
    const { pool } = makePool();
    await pool.ensureForTarget(wtTarget, {}, {});
    await pool.ensureForTarget(otherTarget, {}, {});
    const info = pool.getInfoForWorkspace(repoTarget);
    assert.equal(info.workspaceRoot, REPO_ROOT);
    assert.equal(info.key, `/sock#${REPO_ROOT}`);
  });

  it('没有活槽：返回 null（调用方按 SFTP 兜底，不拿错根凑）', async () => {
    const { pool } = makePool();
    assert.equal(pool.getInfoForWorkspace(repoTarget), null, '一次都没 ensure 过 → 没有远端通道');

    await pool.ensureForTarget(wtTarget, {}, {});
    const status = pool.getStatusSummary();
    assert.equal(status.length, 1);
    // daemon 被停掉（isActive=false）后也不许再借出来
    await pool.stopForTarget(wtTarget, {});
    assert.equal(pool.getInfoForWorkspace(repoTarget), null);
  });

  it('别的机器不借：主机/登录不同就是另一台', async () => {
    const { pool } = makePool();
    await pool.ensureForTarget(wtTarget, {}, {});
    assert.equal(
      pool.getInfoForWorkspace({ kind: 'ssh', host: 'h2', port: 22, username: 'u', remotePath: REPO_ROOT }),
      null
    );
    assert.equal(
      pool.getInfoForWorkspace({ kind: 'ssh', host: 'h1', port: 22, username: 'other', remotePath: REPO_ROOT }),
      null
    );
    assert.equal(pool.getInfoForWorkspace({ kind: 'local', path: 'C:/tmp' }), null);
  });
});

describe('daemon 会话不再预热索引 core', () => {
  it('建会话只建 handlers：没有 __warmupRemoteIndex 这个钩子', () => {
    const handlers = createRemoteGatewayHandlers(WT_ROOT, { packRoot: process.cwd(), log: () => {} });
    assert.equal(typeof handlers['fs.write_file'], 'function');
    assert.equal(
      handlers.__warmupRemoteIndex,
      undefined,
      '建会话即预热 = 每多一个被声明的根就多一份常驻 core + <根>/.dieyun/index.sqlite'
    );
    // 关会话时的清理还在（宿主自己用）
    assert.equal(typeof handlers.__disposeRemoteIndex, 'function');
  });
});

describe('gateway/rpc 交出去的 scope 就是路径解析的那份作用域', () => {
  /** 最小可跑的 Gateway 装配：只验「取远端连接时带出去的根」，不碰真 SSH / core */
  function makeGateway(opts = {}) {
    const scopes = [];
    const fakeSsh = {
      status: () => ({ connected: true, host: HOST.host, port: HOST.port, username: HOST.username }),
      getHomeDir: () => HOST_HOME,
      sftpStat: async () => ({ size: 5, mode: 0o100644, mtime: 1 }),
      sftpReadFile: async () => ({ buf: Buffer.from('hi'), truncated: false })
    };
    const bundle = createRpcHandlers({
      allowedReadRoots: [],
      writableRoots: [],
      permissions: { hostControl: true, fsRead: true, fsWrite: true },
      getWorkspaceTarget: () => opts.workspaceTarget || null,
      getSshManagerForTarget: () => fakeSsh,
      isSshTargetConnected: () => true,
      ssh: fakeSsh,
      getRemoteAgentInfo: (scope) => {
        scopes.push(scope);
        return null; // 一律「没有远端通道」→ 这轮只验 scope 的形状
      }
    });
    return { bundle, scopes };
  }

  it('ssh 的 runWorkspaceRoot：带出去的就是那个远端根（不是会话绑定的根）', async () => {
    const { bundle, scopes } = makeGateway({
      // 会话视图在副本里（这就是旧实现会误用的那个根）
      workspaceTarget: wtTarget
    });
    await bundle.runWithCallContext({ runWorkspaceRoot: `ssh://${HOST.username}@${HOST.host}${REPO_ROOT}` }, async () => {
      await bundle.handlers['fs.stat']({ filePath: 'a.txt' });
    });
    assert.ok(scopes.length >= 1, '取远端连接时必须问过 provider');
    assert.equal(scopes[0].target.kind, 'ssh');
    assert.equal(scopes[0].target.remotePath, REPO_ROOT, '必须是调用作用域的根，不是视图/激活会话的副本根');
  });

  it('本地的 runWorkspaceRoot：根本不问远端通道（本地调用不许借远端隧道）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-root-scope-'));
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'hi');
    try {
      const { bundle, scopes } = makeGateway({ workspaceTarget: wtTarget });
      await bundle.runWithCallContext({ runWorkspaceRoot: dir }, async () => {
        const st = await bundle.handlers['fs.stat']({ filePath: file });
        assert.equal(st.size, 2);
      });
      assert.deepEqual(scopes, [], '本地作用域不该去问远端连接');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('没有作用域时用视图目标（与路径解析同一份，不猜激活会话）', async () => {
    const { bundle, scopes } = makeGateway({ workspaceTarget: repoTarget });
    await bundle.runWithCallContext({}, async () => {
      await bundle.handlers['fs.stat']({ filePath: 'a.txt' });
    });
    assert.equal(scopes[0].target.remotePath, REPO_ROOT);
    assert.equal(scopes[0].sessionId, null);
  });
});

/**
 * 回归：就是 2026-11-28 那条告警本身
 * `[dieyun:memory] memory add failed: 写入前的原文读取失败，撤回快照不可用，已放弃本次写入
 *  （.dieyun/memory.md）：路径不在白名单内`
 *
 * 这里把三样东西接起来跑：真 fs handler（远端分支）+ 真适配器（路径先按调用根解析）
 * + 假 daemon（白名单按 `hello{workspace}` 声明的根派生，与 `minimal-gateway-host` 同一份
 * `remoteAllowedRoots`）。声明根取错的旧口径必须失败，取对必须成功。
 */
function makeFsWriteStack(declaredInfo) {
  const calls = [];
  const adapter = createRemoteAgentFsAdapter(
    declaredInfo,
    { kind: 'ssh', host: 'h1', port: 22, username: 'u', remotePath: REPO_ROOT },
    {
      roots: remoteAllowedRoots(REPO_ROOT, HOST_HOME),
      // 假 daemon：resolvePath = assertAllowedPath(声明根派生的根)
      call: async (method, params) => {
        calls.push(method);
        assertAllowedPath(params.filePath, remoteAllowedRoots(declaredInfo.workspaceRoot, HOST_HOME));
        if (method === 'fs.read_file') {
          throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
        }
        return { ok: true, path: params.filePath, remote: true };
      }
    }
  );
  const handlers = createFsHandlers({
    perms: { hostControl: true, fsRead: true, fsWrite: true },
    getRemoteFs: () => adapter,
    resolveCallWorkspaceTarget: () => ({ kind: 'ssh', host: 'h1', port: 22, username: 'u', remotePath: REPO_ROOT }),
    resolveFsTarget: (p) => ({ remote: adapter, path: p, base: null, explicitLocal: false }),
    assertSandboxWritable: async () => {},
    assertHostEnabled: () => {},
    captureUndoWrite: () => {},
    summarizeLineDiff: () => null,
    ctx: {}
  });
  return { handlers, calls };
}

describe('回归：项目记忆写仓库根', () => {
  it('声明根 = 调用根时写得进去（旧口径会被副本根白名单拒）', async () => {
    const { pool } = makePool();
    await pool.ensureForTarget(wtTarget, {}, {});
    const info = pool.getInfoForWorkspace(repoTarget);
    const { handlers, calls } = makeFsWriteStack(info);
    const res = await handlers['fs.write_file']({
      filePath: '.dieyun/memory.md',
      data: '# memory\n',
      encoding: 'utf8'
    });
    assert.equal(res.ok, true);
    assert.equal(res.path, `${REPO_ROOT}/.dieyun/memory.md`);
    assert.ok(calls.includes('fs.write_file'));
  });

  it('声明根仍是会话副本根时复现原告警（改回按会话取就会再出现）', async () => {
    const { handlers } = makeFsWriteStack({
      key: `/sock#${WT_ROOT}`,
      socketPath: '/sock',
      workspaceRoot: WT_ROOT,
      openChannel: () => {}
    });
    await assert.rejects(
      () =>
        handlers['fs.write_file']({
          filePath: '.dieyun/memory.md',
          data: '# memory\n',
          encoding: 'utf8'
        }),
      (err) => {
        assert.equal(err.code, 'UNDO_SNAPSHOT_UNAVAILABLE');
        assert.match(err.message, /已放弃本次写入（\.dieyun\/memory\.md）/);
        assert.match(err.message, /路径不在白名单内/);
        return true;
      }
    );
  });
});
