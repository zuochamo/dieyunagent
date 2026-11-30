'use strict';

/* globals describe, it, expect */

/**
 * 历史图片的读回（`renderer-chat-bubbles.js`）：两条都是「重启后图片读取失败」的成因。
 *
 * 1. **作用域**：附件落在用户级附件库里（本机 `<userData>/gateway-readable/attachments`、
 *    远端 `<远端 HOME>/.dieyun/attachments`，见 `attachment-store.js`），远端那一份只在远端
 *    主机上。读的时候不带会话作用域，Gateway 只能按**当前视图工作区**猜去哪台机器/哪套允许根 ——
 *    在 A 会话里看 B 会话的历史图、或重启后视图还没切回来时就会失败，界面只剩一句
 *    「图片读取失败」。作用域装配只认既有实现 `withSessionRpcScope`
 *    （`renderer-gateway.js`），这里连它一起摘出来跑，避免「渲染层又拼一份」。
 *    （老记录里还有落在工作区 `.dieyun/attachments/` 的绝对路径，读法不变：都用记录下的
 *    `absolutePath`，只是必须走会话作用域。）
 * 2. **通道未就绪 ≠ 图没了**：窗口刚起来就渲染历史，SSH 会话 + 远端 Agent 要晚几秒才连上
 *    （本机日志：启动后约 3~4s）。把 `SSH_NOT_CONNECTED` 当终态，就会稳定复现
 *    「有时候重启后图片读取失败」；它必须被识别成「等通道就绪再试」的一类。
 *
 * 这是浏览器脚本（没有 module.exports），用 `new Function` 摘函数来验，
 * 手法同 `renderer-chat-history-edge.test.cjs`。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const BUBBLES = fs.readFileSync(
  path.join(__dirname, '..', '..', 'src', 'renderer', 'renderer-chat-bubbles.js'),
  'utf8'
);
const GATEWAY = fs.readFileSync(
  path.join(__dirname, '..', '..', 'src', 'renderer', 'renderer-gateway.js'),
  'utf8'
);

function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `没找到 function ${name}`);
  const end = src.indexOf('\n}', start);
  assert.ok(end > start, `function ${name} 没闭合`);
  return src.slice(start, end + 2);
}

function extractDecl(src, marker, terminator) {
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `没找到 ${marker}`);
  const end = src.indexOf(terminator, start);
  assert.ok(end > start, `${marker} 没闭合`);
  return src.slice(start, end + terminator.length);
}

/** 会话工作区解析的唯一来源（`renderer-gateway.js#resolveSessionWorkspacePathForRpc`）的替身 */
function resolveSessionWorkspacePathForRpc(sessionId) {
  if (sessionId === 's-ssh') {
    return 'ssh://dieyunx@192.168.31.62/run/media/dieyunx/dieyunserver/dieyundaizhang/.dieyun/worktrees/sess-d4c52285/main';
  }
  if (sessionId === 's-local') return 'E:/work/proj';
  return null;
}

const api = new Function(
  'resolveSessionWorkspacePathForRpc',
  'currentSessionId',
  `${extractDecl(BUBBLES, 'const CHAT_IMAGE_TRANSIENT_CODES = new Set([', ']);')}
   ${extractFn(BUBBLES, 'attachmentReadPath')}
   ${extractFn(GATEWAY, 'withSessionRpcScope')}
   ${extractFn(BUBBLES, 'chatImageReadParams')}
   ${extractFn(BUBBLES, 'isTransientChatImageError')}
   return { chatImageReadParams, isTransientChatImageError, attachmentReadPath, withSessionRpcScope };`
)(resolveSessionWorkspacePathForRpc, 's-ssh');

const ATT = {
  originalName: 'paste-1795935219234.png',
  path: '.dieyun/attachments/1795935219235-bgikol-paste-1795935219234.png',
  workspaceRelative: '.dieyun/attachments/1795935219235-bgikol-paste-1795935219234.png',
  absolutePath:
    '/run/media/dieyunx/dieyunserver/dieyundaizhang/.dieyun/worktrees/sess-d4c52285/main/.dieyun/attachments/1795935219235-bgikol-paste-1795935219234.png',
  size: 14670,
  mime: 'image/png'
};

describe('chat image read params', () => {
  it('读的是落盘时记下的绝对路径', () => {
    expect(api.attachmentReadPath(ATT)).toBe(ATT.absolutePath);
    expect(api.chatImageReadParams(ATT, 's-ssh', 1024).filePath).toBe(ATT.absolutePath);
  });

  it('带上会话作用域：sessionId + 该会话的工作区根（缺了就会按当前视图工作区解析）', () => {
    const p = api.chatImageReadParams(ATT, 's-ssh', 8 * 1024 * 1024);
    expect(p.sessionId).toBe('s-ssh');
    expect(p.runWorkspaceRoot).toMatch(/^ssh:\/\/dieyunx@192\.168\.31\.62\//);
    expect(p.encoding).toBe('base64');
    expect(p.maxBytes).toBe(8 * 1024 * 1024);
  });

  it('本地会话走同一份装配（不按路径形状分叉）', () => {
    const p = api.chatImageReadParams(ATT, 's-local', 1024);
    expect(p.sessionId).toBe('s-local');
    expect(p.runWorkspaceRoot).toBe('E:/work/proj');
  });

  it('解析不出工作区时只带 sessionId，不硬塞空 root', () => {
    const p = api.chatImageReadParams(ATT, 's-unknown', 1024);
    expect(p.sessionId).toBe('s-unknown');
    expect(p.runWorkspaceRoot).toBeUndefined();
  });
});

describe('transient chat image errors', () => {
  it('通道没就绪那几类：不是终态（等重连后自动补上）', () => {
    for (const code of ['SSH_NOT_CONNECTED', 'REMOTE_TARGET_UNRESOLVED', 'GATEWAY_UNAVAILABLE']) {
      expect(api.isTransientChatImageError({ code })).toBe(true);
    }
  });

  it('真的读不出来（文件没了 / 其它错误）仍按失败处理', () => {
    expect(api.isTransientChatImageError({ code: 'ENOENT', message: 'x' })).toBe(false);
    expect(api.isTransientChatImageError({ code: 'EXEC_ERROR', message: '路径不在白名单内' })).toBe(false);
    expect(api.isTransientChatImageError(new Error('boom'))).toBe(false);
    expect(api.isTransientChatImageError(null)).toBe(false);
    expect(api.isTransientChatImageError(undefined)).toBe(false);
  });
});
