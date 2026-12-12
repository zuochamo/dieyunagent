'use strict';

const fs = require('fs');
const path = require('path');
const { createSshCredentialsStore } = require('../ssh/credentials-store');
const { getSshConfigBlocks } = require('../ssh/ssh-config');
const { tryAutoReconnectSsh } = require('../ssh/auto-reconnect');
const { createPortForwardManager } = require('../ssh/port-forward-manager');
const { createSshConnectionPool } = require('../ssh/connection-pool');
const { createRemoteGatewayPool } = require('../ssh/remote-gateway-pool');
const { createSessionRemoteTransport } = require('../session/session-remote-transport');
const { sshTargetFromKey } = require('../workspace/target');
const { invalidateRemoteAgentClient } = require('../gateway/remote-agent-client');
const { inspectRemotePack, REMOTE_PACK_NODE_REL } = require('../remote/remote-pack-layout');

function endpointKeyFromScope(scopeKey) {
  return String(scopeKey || '').split('|')[0] || scopeKey;
}

function invalidateRemoteAgentsForScope(pool, scopeKey, invalidateFn) {
  const invalidate = invalidateFn || invalidateRemoteAgentClient;
  if (pool && scopeKey) {
    const hostKey = String(scopeKey).split('|')[0];
    for (const row of pool.getStatusSummary()) {
      if (row.targetKey === hostKey && row.info) {
        invalidate(row.info);
      }
    }
    return;
  }
  invalidate();
}

function describeRemoteGatewayPack(packRoot, fsApi = fs) {
  const root = String(packRoot || '');
  const manifestPath = path.join(root, 'manifest.json');
  if (!fsApi.existsSync(manifestPath)) {
    return { ok: false, detail: '(缺失，dev 启动时会自动打包)' };
  }
  try {
    JSON.parse(fsApi.readFileSync(manifestPath, 'utf8'));
  } catch {
    return { ok: false, detail: '(manifest 无效)' };
  }
  // 完整性清单与远程注入校验同源（src/remote/remote-pack-layout.js）：
  // 这里显示 ok 就必须真的能注入，否则只会把问题推迟到远程报错。
  const check = inspectRemotePack(root, { fsApi });
  if (!check.ok) {
    if (check.missing.length === 1 && check.missing[0] === REMOTE_PACK_NODE_REL) {
      return { ok: false, detail: '(缺失内置 Node，dev 启动时会自动打包)' };
    }
    return { ok: false, detail: `(包不完整：${check.detail})` };
  }
  const mb = Math.round(fsApi.statSync(path.join(root, REMOTE_PACK_NODE_REL)).size / 1024 / 1024);
  return { ok: true, detail: `(Node ${mb}MB)` };
}

function logRemoteGatewayPack(remoteGatewayRuntime, log) {
  try {
    const packRoot = remoteGatewayRuntime.getRemoteGatewayPackRoot();
    const { detail } = describeRemoteGatewayPack(packRoot);
    log.info(`Remote Agent 本地包: ${packRoot} ${detail}`);
  } catch (e) {
    log.warn('Remote Agent 包检查失败:', e && e.message);
  }
}

/**
 * SSH pools, LocalGateway inject, session remote transport.
 * @param {object} deps
 */
function bootWorkspaceRemoteRuntime(deps) {
  const {
    userDataPath,
    readableDir,
    extraReadRoots,
    gatewayLog,
    gatewayLogDebug,
    appVersion,
    appRoot,
    safeStorage,
    log,
    getTerminalPool,
    remoteGatewayRuntime,
    sshReconnect,
    LocalGateway
  } = deps;

  /**
   * 建池顺序：先 SSH 连接池，再远端 Gateway 池 —— 后者运行期开通道时要向它要
   * 「这条端点现在那条活连接」（槽位里的连接快照会在断开重连 / 回收后失效，
   * 见 `remote-gateway-manager#resolveChannelSshManager`）。
   * @type {ReturnType<typeof createRemoteGatewayPool> | null}
   */
  let remoteGatewayPool = null;
  const sshConnectionPool = createSshConnectionPool({
    userDataPath,
    maxConnections: 8,
    log: (m) => log.info(m),
    onTargetClose: (scopeKey) => {
      const hostKey = endpointKeyFromScope(scopeKey);
      const terminalPool = getTerminalPool && getTerminalPool();
      if (terminalPool) terminalPool.killForRemoteEndpoint(hostKey, 'ssh');
      // 这个回调只在连接断开时跑（此时池子早已建好）；拿不到池子时按全局失效处理
      invalidateRemoteAgentsForScope(remoteGatewayPool, scopeKey, invalidateRemoteAgentClient);
      sshReconnect.scheduleSshAutoReconnect('connection_closed');
    }
  });
  remoteGatewayPool = createRemoteGatewayPool({
    log: (m) => log.info(m),
    // 端点 key → 该端点当前活着的连接（端点级资源的唯一来源）
    resolveSshManager: (targetKey) => {
      const target = sshTargetFromKey(targetKey);
      return target ? sshConnectionPool.getConnectedManager(target) : null;
    }
  });
  const portForwardManager = createPortForwardManager({ log: (m) => log.info(m) });
  logRemoteGatewayPack(remoteGatewayRuntime, log);

  const sshCredentialsStore = createSshCredentialsStore({ safeStorage, userDataPath });
  /** @type {ReturnType<typeof createSessionRemoteTransport> | null} */
  let sessionRemoteTransport = null;
  /**
   * 远端 Agent 连接的取法：**声明根 = 本次调用的作用域根**（见 `session-remote-transport`）。
   * `scope.target` 是调用作用域里解析出来的 workspace target（本地/ssh），没给则沿用会话绑定。
   */
  const remoteAgentInfoForScope = (scope) => {
    if (sessionRemoteTransport) return sessionRemoteTransport.getRemoteAgentInfoForScope(scope);
    const target = scope && scope.target;
    if (target && target.kind === 'ssh') {
      return remoteGatewayPool.getInfoForWorkspace(target);
    }
    if (target) return null; // 本地作用域：这次调用没有远端通道
    return remoteGatewayRuntime.getActiveRemoteGatewayInfo();
  };
  const localGateway = new LocalGateway({
    userDataPath,
    readableDir,
    extraReadRoots,
    log: gatewayLog,
    logDebug: gatewayLogDebug,
    appVersion,
    appRoot,
    ssh: null,
    getRemoteAgentInfo: remoteAgentInfoForScope
  });
  const sshSessionManager = sshConnectionPool.createFacade(() => localGateway.getEffectiveWorkspaceTarget());
  localGateway.setSshManager(sshSessionManager);
  localGateway.setSshConnectionPool(sshConnectionPool);
  localGateway.setRemoteGatewayPool(remoteGatewayPool);
  // 内置浏览器在 SSH 工作空间预览远端 localhost 时，由 Gateway 侧按需建转发
  localGateway.setPortForwardManager(portForwardManager);

  try {
    localGateway.start();
    sessionRemoteTransport = createSessionRemoteTransport({
      localGateway,
      sshPool: sshConnectionPool,
      remoteGatewayPool,
      sshFacade: sshSessionManager,
      sshCredentialsStore,
      tryAutoReconnectSsh,
      getSshConfigBlocks,
      buildRemoteGatewayPackContext: () => remoteGatewayRuntime.buildRemoteGatewayPackContext(),
      invalidateRemoteAgentClient,
      log: (m) => log.info(m)
    });
    localGateway.setRemoteAgentInfoProvider(remoteAgentInfoForScope);
    localGateway.setHealRemoteAgentTransport((healOpts) => sshReconnect.healRemoteAgentTransport(healOpts || {}));
    localGateway.setLeasedSessionIdsProvider(() =>
      sessionRemoteTransport ? sessionRemoteTransport.getLeasedSessionIds() : []
    );
    localGateway.setRemoteDisconnectGuard((kind) =>
      sessionRemoteTransport ? sessionRemoteTransport.anyLeaseHeldForKind(kind) : false
    );
    sshReconnect.scheduleSshAutoReconnect('startup');
  } catch (e) {
    log.error('本地 Gateway 启动失败:', e);
  }

  return {
    remoteGatewayPool,
    portForwardManager,
    sshConnectionPool,
    sshCredentialsStore,
    localGateway,
    sshSessionManager,
    sessionRemoteTransport
  };
}

module.exports = {
  bootWorkspaceRemoteRuntime,
  describeRemoteGatewayPack,
  endpointKeyFromScope,
  invalidateRemoteAgentsForScope
};
