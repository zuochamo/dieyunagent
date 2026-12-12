'use strict';
/**
 * 「开通道用哪条 SSH 连接」必须现问端点，不许用建槽时的快照。
 *
 * 现场（2026-12-11）：SSH 面板显示「已连接」、`host.exec` 在同一个会话作用域里跑得通
 * （`pwd` 就是会话副本根），但文件区 / 远端索引一直报
 * `SSH 会话未就绪，无法连接远端 Agent`（`SSH_NOT_CONNECTED`），三个会话全中。
 *
 * 根因：槽位在 ensure 时把当时的 sshManager 记了下来（快照），而 `openAgentChannel()`
 * 直接读快照开 direct-streamlocal 通道。端点的连接对象会在断开重连 / 闲置回收时被换掉，
 * 槽位不会跟着更新 —— 于是「SSH 已连接」与「远端 Agent 连不上」同时成立，且点「重连」
 * 也修不好（`tryReconnectCurrentSshWorkspace` 看到已连接就 `already: true` 短路）。
 *
 * 这里锁四件事：
 *  1. 判定本身：注入点（现问端点）优先，快照只在没有注入点时兜底；
 *  2. 端点确实没有活连接 → 返回 null（不是回落快照去敲一条死连接）；
 *  3. 池子建槽时把**端点 key**绑进现问函数（装配漏了这一步，判定就等于没有）；
 *  4. 源码形状：开通道 / 探活 / 交出 info 都不许再直接读快照。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { resolveChannelSshManager } = require('../../src/ssh/remote-gateway-manager');

const SRC_MANAGER = fs.readFileSync(
  path.join(__dirname, '..', '..', 'src', 'ssh', 'remote-gateway-manager.js'),
  'utf8'
);
const SRC_POOL = fs.readFileSync(
  path.join(__dirname, '..', '..', 'src', 'ssh', 'remote-gateway-pool.js'),
  'utf8'
);
const SRC_RUNTIME = fs.readFileSync(
  path.join(__dirname, '..', '..', 'src', 'main', 'workspace-remote-runtime.js'),
  'utf8'
);

/** 死连接：getClient() 会抛（session-manager 的 assertConnected 就是这么干的） */
const deadSsh = {
  status: () => ({ connected: false }),
  getClient: () => {
    throw Object.assign(new Error('SSH 未连接，请在工作空间菜单中连接远程主机'), {
      code: 'SSH_NOT_CONNECTED'
    });
  }
};
/** 活连接 */
const liveSsh = { status: () => ({ connected: true }), getClient: () => ({ openssh_forwardOutStreamLocal() {} }) };

describe('resolveChannelSshManager：现问端点 > 建槽快照', () => {
  it('快照已死、端点换成了新连接：必须用新的（这就是 2026-12-11 那个洞）', () => {
    const got = resolveChannelSshManager(() => liveSsh, deadSsh);
    assert.equal(got, liveSsh, '开通道要拿当前这条活连接，而不是建槽时那条');
  });

  it('端点当前没有活连接：返回 null，不回落死快照', () => {
    assert.equal(
      resolveChannelSshManager(() => null, deadSsh),
      null,
      '回落快照只会把「SSH 会话未就绪」再抛一次，没有意义'
    );
  });

  it('注入点抛错（池子没就绪 / key 解析不了）→ null，不许把异常漏进 RPC', () => {
    const got = resolveChannelSshManager(() => {
      throw new Error('boom');
    }, liveSsh);
    assert.equal(got, null);
  });

  it('没有注入点（单测 / 老装配）→ 用快照', () => {
    assert.equal(resolveChannelSshManager(null, liveSsh), liveSsh);
    assert.equal(resolveChannelSshManager(undefined, null), null);
  });
});

describe('池子建槽时把端点 key 绑进现问函数', () => {
  it('ensureForTarget 交给 manager 的 resolveSshManager 是「这个端点」的问法', async () => {
    const managerPath = require.resolve('../../src/ssh/remote-gateway-manager');
    const poolPath = require.resolve('../../src/ssh/remote-gateway-pool');
    const realManager = require.cache[managerPath];
    const realPool = require.cache[poolPath];
    const slots = [];
    const seenKeys = [];
    try {
      // 替身 manager：只记下装配期传进来的 opts
      require.cache[managerPath] = {
        id: managerPath,
        filename: managerPath,
        loaded: true,
        exports: {
          createRemoteGatewayManager: (opts = {}) => {
            const slot = { opts, active: true, ensureRemoteGateway: async () => slot.getInfo(), getInfo: () => null, isActive: () => true, stop: async () => {} };
            slots.push(slot);
            return slot;
          }
        }
      };
      delete require.cache[poolPath];
      const { createRemoteGatewayPool } = require('../../src/ssh/remote-gateway-pool');
      const pool = createRemoteGatewayPool({
        log: () => {},
        resolveSshManager: (key) => {
          seenKeys.push(key);
          return liveSsh;
        }
      });
      const target = { kind: 'ssh', host: 'h1', port: 22, username: 'u', remotePath: '/srv/p' };
      await pool.ensureForTarget(target, {}, {});
      assert.equal(slots.length, 1, '应当建了一个槽');
      const bound = slots[0].opts.resolveSshManager;
      assert.equal(typeof bound, 'function', '装配必须把「现问端点」交给 manager');
      // 建的是另一台机器的槽位时，问回去的 key 必须是它自己的端点（不是全局/最近一条）
      await pool.ensureForTarget(
        { kind: 'ssh', host: 'h2', port: 2222, username: 'v', remotePath: '/srv/p' },
        {},
        {}
      );
      const otherBound = slots[1].opts.resolveSshManager;
      otherBound();
      assert.deepEqual(seenKeys.at(-1), 'v@h2:2222', '槽位问的是自己的端点 key');
    } finally {
      if (realManager) require.cache[managerPath] = realManager;
      else delete require.cache[managerPath];
      if (realPool) require.cache[poolPath] = realPool;
      else delete require.cache[poolPath];
    }
  });
});

describe('源码形状：运行期不许读连接快照', () => {
  it('openAgentChannel 只用 currentSshManager()', () => {
    const at = SRC_MANAGER.indexOf('function openAgentChannel');
    assert.ok(at > 0);
    const body = SRC_MANAGER.slice(at, SRC_MANAGER.indexOf('\n  function isActive', at));
    assert.equal(
      /lastSshManager/.test(body),
      false,
      '开通道读快照 = 端点换过连接后永久「SSH 会话未就绪」'
    );
    assert.match(body, /currentSshManager\(\)/);
  });

  it('探活同样现问端点（否则会把「快照死了」判成「daemon 没了」，白重建一次）', () => {
    const at = SRC_MANAGER.indexOf('async function isAliveNow');
    const body = SRC_MANAGER.slice(at, SRC_MANAGER.indexOf('async function stop', at));
    assert.match(body, /currentSshManager\(\)/);
    assert.equal(/probeAgentSocket\(lastSshManager/.test(body), false);
  });

  it('端点没活连接时 getInfo() 交 null（调用方按 SFTP 兜底，而不是甩错）', () => {
    const at = SRC_MANAGER.indexOf('function getInfo()');
    const body = SRC_MANAGER.slice(at, SRC_MANAGER.indexOf('function openAgentChannel', at));
    assert.match(body, /if \(resolveSshManager && !currentSshManager\(\)\)/);
    assert.match(body, /return null;/);
  });

  it('装配层必须注入 resolveSshManager（漏了就等于没修）', () => {
    assert.match(SRC_RUNTIME, /resolveSshManager:\s*\(targetKey\)\s*=>/, 'remote-gateway-pool 要拿到现问函数');
    assert.match(SRC_RUNTIME, /sshConnectionPool\.getConnectedManager\(/, '现问的答案来自 SSH 连接池');
  });

  it('池子的默认 manager 装配里带上绑定后的现问函数', () => {
    assert.match(SRC_POOL, /resolveSshManager:\s*resolveSshManagerForEndpoint/);
    assert.match(SRC_POOL, /newManagerForSlot\(/);
  });
});
