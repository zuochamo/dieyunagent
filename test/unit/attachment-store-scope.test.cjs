'use strict';

/* globals describe, it, expect */

/**
 * 附件落点（`attachment-store.js`）：**用户级附件库**，不落进任何工作区。
 *
 * 这是「重启后图片读取失败」的成因链：SSH 会话的工作区是它自己的 git worktree
 * （`<repo>/.dieyun/worktrees/<sess>/main`），而 worktree 要到**第一次开跑**才建出来 ——
 * 「新建会话 → 立刻粘贴截图」正抢在它之前，若按工作区落盘就会落在仓库根；之后会话进了
 * worktree，历史图片读回按会话作用域只认 worktree + `$HOME` + `/tmp`，仓库根在范围外 →
 * `PATH_NOT_ALLOWED`，界面只剩「图片读取失败」。
 *
 * 所以落点必须与「这条会话跑在哪」解耦：本机 `<userData>/gateway-readable/attachments`、
 * 远端 `<远端 HOME>/.dieyun/attachments`（两个都在恒定允许根里）。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { stageAttachment, resolveAttachmentsDir } = require('../../src/attachment-store');

const REPO_ROOT = '/run/media/dieyunx/dieyunserver/dieyundaizhang';
const SESSION_WORKTREE = `${REPO_ROOT}/.dieyun/worktrees/sess-61baa491/main`;
const REMOTE_HOME = '/home/dieyunx';

/** 远端 sftp 替身：只记住写了哪条路径，不碰真网络。 */
function fakeSsh(homeDir) {
  const writes = [];
  const mkdirs = [];
  let home = homeDir;
  return {
    writes,
    mkdirs,
    getHomeDir: () => home,
    primeHomeDir: async () => {
      home = home || REMOTE_HOME;
      return home;
    },
    sftpMkdirp: async (dir) => {
      mkdirs.push(dir);
    },
    sftpWriteFile: async (p, buf) => {
      writes.push({ path: p, size: buf.length });
    }
  };
}

const tmpDirs = [];
function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-attach-scope-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('attachment store: 用户级附件库', () => {
  it('远端会话：写进远端 HOME 的附件库，不碰会话 worktree，也不碰仓库根', async () => {
    const ssh = fakeSsh(REMOTE_HOME);
    const staged = await stageAttachment({
      target: { kind: 'ssh', host: 'dieyunx', port: 22, username: 'dieyunx', remotePath: SESSION_WORKTREE },
      ssh,
      readableDirPath: makeDir(),
      userDataPath: makeDir(),
      buffer: Buffer.from('png-bytes'),
      originalName: 'paste-1.png',
      mime: 'image/png'
    });
    expect(ssh.mkdirs).toEqual([`${REMOTE_HOME}/.dieyun/attachments`]);
    expect(ssh.writes).toHaveLength(1);
    expect(ssh.writes[0].path.startsWith(`${REMOTE_HOME}/.dieyun/attachments/`)).toBe(true);
    // 与「会话跑在哪」解耦：worktree 与仓库根都不该出现在落点里
    expect(ssh.writes[0].path.includes('/worktrees/')).toBe(false);
    expect(ssh.writes[0].path.startsWith(REPO_ROOT)).toBe(false);
    expect(staged.absolutePath).toBe(ssh.writes[0].path);
    expect(staged.path).toBe(ssh.writes[0].path);
    expect(staged.workspaceRelative).toBe('');
    expect(staged.remote).toBe(true);
    expect(staged.size).toBe(Buffer.from('png-bytes').length);
  });

  it('本地会话：写进 <userData>/gateway-readable/attachments（本机恒定可读根）', async () => {
    const userData = makeDir();
    const root = makeDir();
    const staged = await stageAttachment({
      target: { kind: 'local', path: root },
      readableDirPath: path.join(userData, 'gateway-readable'),
      userDataPath: userData,
      buffer: Buffer.from('png-bytes'),
      originalName: 'paste-2.png',
      mime: 'image/png'
    });
    const expectedDir = path.join(userData, 'gateway-readable', 'attachments');
    expect(path.dirname(staged.absolutePath)).toBe(expectedDir);
    expect(fs.existsSync(staged.absolutePath)).toBe(true);
    // 不进工作区：本地会话换了工作区 / 工作区被删，历史图仍读得到
    expect(staged.absolutePath.startsWith(root)).toBe(false);
    // 与既有的泛用 uploads/ 池分开：那里躺着历史上传件，不该被附件保留策略一起降采样
    expect(path.dirname(staged.absolutePath)).not.toBe(path.join(userData, 'gateway-readable', 'uploads'));
    expect(staged.workspaceRelative).toBe('');
    expect(staged.remote).toBeUndefined();
  });

  it('没有会话工作区：同样落到本机附件库（同一个库，不分叉）', async () => {
    const userData = makeDir();
    const staged = await stageAttachment({
      target: null,
      readableDirPath: path.join(userData, 'gateway-readable'),
      userDataPath: userData,
      buffer: Buffer.from('png-bytes'),
      originalName: 'paste-3.png'
    });
    expect(path.dirname(staged.absolutePath)).toBe(path.join(userData, 'gateway-readable', 'attachments'));
  });

  it('远端会话没连上 / 拿不到远端 HOME：明确报错，不悄悄落到本机', async () => {
    const opts = {
      target: { kind: 'ssh', host: 'h', username: 'u', remotePath: SESSION_WORKTREE },
      readableDirPath: makeDir(),
      userDataPath: makeDir(),
      buffer: Buffer.from('x'),
      originalName: 'paste-4.png'
    };
    await assert.rejects(
      () => stageAttachment({ ...opts, ssh: null }),
      (err) => err && err.code === 'SSH_NOT_CONNECTED'
    );
    await assert.rejects(
      () => stageAttachment({ ...opts, ssh: fakeSsh('') }),
      (err) => err && err.code === 'REMOTE_HOME_UNKNOWN'
    );
  });

  it('SSH 会话 + **本机**源文件（拖入 / 选择 / 粘贴）：读本机磁盘再上传，不去远端找', async () => {
    // 2026-12-07 回归：这一层一度「一律按落点那台机器读源」，于是 SSH 会话里
    // 拖入本机图片必然 FILE_NOT_FOUND（拿 C:\… 去远端 sftpStat），整个 files:stage 拒绝。
    const srcDir = makeDir();
    const srcPath = path.join(srcDir, 'local-shot.png');
    fs.writeFileSync(srcPath, Buffer.from('local-bytes'));
    const ssh = fakeSsh(REMOTE_HOME);
    const remoteReads = [];
    ssh.sftpStat = async (p) => {
      remoteReads.push(['stat', p]);
      throw new Error('远端没有这个文件');
    };
    ssh.sftpReadFile = async (p) => {
      remoteReads.push(['read', p]);
      throw new Error('远端没有这个文件');
    };
    const staged = await stageAttachment({
      target: { kind: 'ssh', host: 'dieyunx', port: 22, username: 'dieyunx', remotePath: SESSION_WORKTREE },
      ssh,
      readableDirPath: makeDir(),
      userDataPath: makeDir(),
      srcPath,
      originalName: 'local-shot.png'
    });
    expect(remoteReads).toEqual([]);
    expect(ssh.writes).toHaveLength(1);
    expect(ssh.writes[0].size).toBe(Buffer.byteLength('local-bytes'));
    expect(ssh.writes[0].path.startsWith(`${REMOTE_HOME}/.dieyun/attachments/`)).toBe(true);
    expect(staged.remote).toBe(true);
  });

  it("srcMachine:'session'（交付媒体固定）：源文件在会话那台机器上，用 sftp 读", async () => {
    const ssh = fakeSsh(REMOTE_HOME);
    const remoteReads = [];
    ssh.sftpStat = async (p) => {
      remoteReads.push(['stat', p]);
      return { size: 9 };
    };
    ssh.sftpReadFile = async (p, len, off) => {
      remoteReads.push(['read', p, len, off]);
      return { buf: Buffer.alloc(len, 0x41) };
    };
    const staged = await stageAttachment({
      target: { kind: 'ssh', host: 'dieyunx', port: 22, username: 'dieyunx', remotePath: SESSION_WORKTREE },
      ssh,
      readableDirPath: makeDir(),
      userDataPath: makeDir(),
      srcPath: `${SESSION_WORKTREE}/.dieyun/tmp/shot-1.png`,
      srcMachine: 'session',
      originalName: 'shot-1.png'
    });
    expect(remoteReads).toEqual([
      ['stat', `${SESSION_WORKTREE}/.dieyun/tmp/shot-1.png`],
      ['read', `${SESSION_WORKTREE}/.dieyun/tmp/shot-1.png`, 9, 0]
    ]);
    expect(ssh.writes).toHaveLength(1);
    expect(ssh.writes[0].size).toBe(9);
    expect(staged.remote).toBe(true);
  });

  it('机器选错时明确报错，不静默交空文件', async () => {
    const ssh = fakeSsh(REMOTE_HOME);
    ssh.sftpStat = async () => {
      throw new Error('no such file');
    };
    await assert.rejects(
      () =>
        stageAttachment({
          target: { kind: 'ssh', remotePath: SESSION_WORKTREE },
          ssh,
          readableDirPath: makeDir(),
          userDataPath: makeDir(),
          srcPath: `${SESSION_WORKTREE}/gone.png`,
          srcMachine: 'session',
          originalName: 'gone.png'
        }),
      (err) => err && err.code === 'FILE_NOT_FOUND'
    );
  });

  it('保留策略与落盘用同一份目录解析（resolveAttachmentsDir 是唯一来源）', () => {
    const ssh = fakeSsh(REMOTE_HOME);
    expect(resolveAttachmentsDir({ target: { kind: 'ssh', remotePath: SESSION_WORKTREE }, ssh })).toEqual({
      kind: 'ssh',
      dir: `${REMOTE_HOME}/.dieyun/attachments`,
      ssh
    });
    const local = resolveAttachmentsDir({ target: { kind: 'local', path: 'E:/work/proj' }, userDataPath: 'E:/ud' });
    expect(local).toEqual({ kind: 'local', dir: path.join('E:/ud', 'gateway-readable', 'attachments') });
    // 远端目标 + 没有 ssh 通道 = 无落点（不是「退回本机」）
    expect(resolveAttachmentsDir({ target: { kind: 'ssh', remotePath: SESSION_WORKTREE }, ssh: null })).toBe(null);
  });
});
