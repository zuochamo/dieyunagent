'use strict';

const { createRemoteGatewayManager } = require('./remote-gateway-manager');
const { sshGatewayKey, sshTargetKey, normalizeRemotePath } = require('../workspace/target');

/**
 * 一个主机只跑一个 daemon（Unix socket），所以「槽位」不再各占一个 TCP 端口，
 * 也不再需要端口分配：同主机的多个槽位探测到已有 daemon 就直接复用，
 * workspace 由每条 WS 连接的 `hello{workspace}` 决定。
 *
 * @param {{
 *   log?: (msg: string) => void,
 *   createManager?: typeof createRemoteGatewayManager,
 *   resolveSshManager?: (targetKey: string) => object | null
 * }} opts
 */
function createRemoteGatewayPool(opts = {}) {
  const log = opts.log || (() => {});
  /**
   * 「这条端点现在用哪条 SSH 连接」——由装配层（`main/workspace-remote-runtime`）注入，
   * 实现就是 SSH 连接池的 `getConnectedManager`。槽位不许自己存连接快照：断开重连 /
   * 闲置回收都会把端点的连接对象换掉，槽位留的那份会变成死连接
   * （2026-12-11 现场：SSH 显示已连接、host_exec 正常，文件区却永远「SSH 会话未就绪」）。
   */
  const resolveSshManagerForEndpoint =
    typeof opts.resolveSshManager === 'function' ? opts.resolveSshManager : null;

  /** 建槽：单测注入 `createManager`；否则真 manager，并把「端点 → 当前连接」的现问权绑上 key */
  function newManagerForSlot(targetKey) {
    if (typeof opts.createManager === 'function') return opts.createManager(targetKey);
    return createRemoteGatewayManager({
      log,
      resolveSshManager: resolveSshManagerForEndpoint
        ? () => resolveSshManagerForEndpoint(targetKey)
        : undefined
    });
  }
  /** @type {Map<string, { manager: ReturnType<createRemoteGatewayManager>, targetKey: string, refCount: number }>} */
  const entries = new Map();

  function getEntryForTarget(target) {
    const key = sshGatewayKey(target);
    return key ? entries.get(key) || null : null;
  }

  function getInfoForTarget(target) {
    const entry = getEntryForTarget(target);
    if (!entry || !entry.manager.isActive()) return null;
    return entry.manager.getInfo();
  }

  /**
   * 「这台机器上、声明**这个根**的那条连接」—— 远端 fs / 后台调用取连接的**唯一入口**。
   *
   * 为什么不能直接用 `getInfoForTarget`（= 会话绑定/槽位那个根）：远端 daemon 的可用根是
   * **按连接的 `hello{workspace}` 派生**的（声明根 + `$HOME` + `/tmp`，见
   * `gateway/path-policy.remoteAllowedRoots`）。而「本次调用要写的根」不一定等于「会话绑定的根」：
   * SSH 会话跑在副本 `<repo>/.dieyun/worktrees/<id>/main` 里，项目记忆却必须落 `<repo>/.dieyun/`
   * （副本会被回收，写进去就丢，见 `workspace/target.projectWorkspacePath`）。把这次写发到会话那条
   * 连接上，daemon 会用副本根的白名单拒掉它 —— 症状是 `路径不在白名单内`、写入被放弃，
   * 也就是 2026-11-28 那条 `[dieyun:memory] memory add failed: 写入前的原文读取失败…`。
   *
   * daemon 是每主机一个 socket、一条连接声明一个根，所以这里只做一件事：找同主机任意一条
   * **活着**的槽拿到 socket/openChannel，把声明根换成本次调用要的根。三件事不许做：
   * 换主机、换 SSH 登录、在没有活槽时编一个 info —— 拿不到就返回 null，调用方按 SFTP 兜底。
   *
   * @param {import('../workspace/target').SshWorkspaceTarget} target 本次调用的作用域目标
   * @returns {object | null}
   */
  function getInfoForWorkspace(target) {
    const tKey = sshTargetKey(target);
    if (!tKey) return null;
    const want = normalizeRemotePath((target && target.remotePath) || '/');
    const exact = getEntryForTarget(target);
    const rows = exact ? [exact, ...entries.values()] : [...entries.values()];
    for (const entry of rows) {
      if (!entry || entry.targetKey !== tKey) continue;
      if (!entry.manager.isActive()) continue;
      const info = entry.manager.getInfo();
      if (!info || !info.socketPath) continue;
      // 声明的根正好就是要的根：原样交出去（缓存 key 也不用重新拼）
      if (normalizeRemotePath(info.workspaceRoot) === want) return info;
      return {
        ...info,
        // key 必须带上本次声明的根：同一个 socket 上「一条连接 = 一个 workspace」，
        // 缺了它会和会话那条连接的缓存条目撞在一起（见 remote-agent-client 的 clientCache）
        key: `${info.socketPath}#${want}`,
        workspaceRoot: want
      };
    }
    return null;
  }

  function getStatusForTarget(target) {
    const entry = getEntryForTarget(target);
    if (!entry || !entry.manager.isActive()) return null;
    return entry.manager.getStatus();
  }

  /**
   * @param {import('../workspace/target').SshWorkspaceTarget} target
   * @param {ReturnType<import('./session-manager').createSshSessionManager>} sshManager
   * @param {object} ctx ensureRemoteGateway context (packRoot, appVersion, onProgress)
   */
  async function ensureForTarget(target, sshManager, ctx) {
    const gKey = sshGatewayKey(target);
    const tKey = sshTargetKey(target);
    if (!gKey || !tKey) {
      throw Object.assign(new Error('无效的远程 Gateway 目标'), { code: 'REMOTE_GATEWAY_INVALID_TARGET' });
    }
    let entry = entries.get(gKey);
    if (!entry) {
      entry = {
        manager: newManagerForSlot(tKey),
        targetKey: tKey,
        refCount: 0
      };
      entries.set(gKey, entry);
      log(`Remote Gateway pool slot ${gKey}`);
    }
    entry.refCount += 1;
    // 幂等判定只在 manager 里做一份（含活体探测）：池子自己再看一眼 isActive
    // 就等于把「active 就复用」这条错误假设复制一遍，探活永远不生效。
    const remotePath = normalizeRemotePath(target.remotePath || '/');
    return entry.manager.ensureRemoteGateway({
      ...ctx,
      sshManager,
      workspaceRemotePath: remotePath
    });
  }

  function releaseForTarget(target) {
    const gKey = sshGatewayKey(target);
    if (!gKey) return;
    const entry = entries.get(gKey);
    if (!entry) return;
    entry.refCount = Math.max(0, entry.refCount - 1);
  }

  /**
   * 单个 workspace 释放：**不杀**远端 daemon。
   *
   * daemon 是按主机一份的，同一台机器上别的 workspace 可能正连着它；
   * 切工作区就把 daemon 杀掉 = 让邻居重连一次。真正要收的是「SSH 断开 / 应用退出」
   * （`stopForEndpoint` / `stopAll`），那里才 killRemote。
   */
  async function stopForTarget(target, sshManager) {
    const gKey = sshGatewayKey(target);
    if (!gKey) return;
    const entry = entries.get(gKey);
    if (!entry) return;
    await entry.manager.stop(sshManager, { killRemote: false });
    entries.delete(gKey);
  }

  /**
   * 停掉同一 SSH 端点上的所有 Remote Gateway（跨 remotePath）。
   * `ssh:disconnect` 断连接是按端点前缀断的（connection-pool.disconnectEndpoint），
   * 这里若只停 exact key，同服务器其它项目的 agent 进程会变成远端孤儿。
   * @returns {Promise<string[]>} 被停掉的 gateway key
   */
  async function stopForEndpoint(target, sshManager) {
    const tKey = sshTargetKey(target);
    if (!tKey) return [];
    const stopped = [];
    for (const [gKey, entry] of [...entries.entries()]) {
      if (entry.targetKey !== tKey) continue;
      try {
        await entry.manager.stop(sshManager, { killRemote: true });
      } catch {
        // ignore — 单个槽失败不能挡住其它槽与 SSH 断开
      }
      entries.delete(gKey);
      stopped.push(gKey);
      log(`Remote Gateway pool stopped endpoint ${gKey}`);
    }
    return stopped;
  }

  /**
   * 退出时把**所有**远端 agent 停掉（先杀进程再断 SSH）。
   *
   * 不调用它的话，`nohup` 起的 agent 在远端成为孤儿：占着端口与
   * `<workspace>/.dieyun/index.sqlite`，下次启动要先靠「清孤儿 core」兜。
   */
  async function stopAll(sshPoolDisconnect) {
    for (const [gKey, entry] of [...entries.entries()]) {
      try {
        await entry.manager.stop(null, { killRemote: true });
      } catch {
        // ignore — 一个槽失败不能挡住退出
      }
      entries.delete(gKey);
      log(`Remote Gateway pool stopped ${gKey}`);
    }
    if (typeof sshPoolDisconnect === 'function') await sshPoolDisconnect();
  }

  function getStatusSummary() {
    return [...entries.entries()].map(([gKey, e]) => ({
      gatewayKey: gKey,
      targetKey: e.targetKey,
      refCount: e.refCount,
      active: e.manager.isActive(),
      info: e.manager.getInfo()
    }));
  }

  return {
    ensureForTarget,
    releaseForTarget,
    getInfoForTarget,
    getInfoForWorkspace,
    getStatusForTarget,
    stopForTarget,
    stopForEndpoint,
    stopAll,
    getStatusSummary
  };
}

module.exports = { createRemoteGatewayPool };
