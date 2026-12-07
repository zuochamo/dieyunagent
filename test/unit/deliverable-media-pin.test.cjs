'use strict';

/**
 * 交付媒体固定（2026-12-05 现场：模型交付前 `rm -rf .dieyun/tmp`，回答底部三张截图全成
 * 「文件已不在（可能已被清理）」）。
 *
 * 两件事各测一半：
 *   1. `attachment-store#pinDeliverableFiles` —— 把文件收进**用户级附件库**
 *      （本机 `<readable>/attachments` / 远端 `<HOME>/.dieyun/attachments`），
 *      源文件在会话那台机器上就读那台（SSH 会话走 sftp），缺失的只记 missing；
 *   2. `renderer-answer-figures#rewriteDeliverableMediaPaths` —— 把 trace 工具行与正文
 *      `![]()` 里的路径改写成正式副本，模型的 `toolArgs` 一个字不动。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { pinDeliverableFiles, stageAttachment, resetPinTableForTest } = require('../../src/attachment-store');
const { pinToolResultMedia, resolveAttachmentScope } = require('../../src/agent/deliverable-media');

beforeEach(() => resetPinTableForTest());

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dy-pin-${prefix}-`));
}

/** 假 ssh：sftp 三个动作都走内存，够覆盖远端落盘 + 远端读源文件。 */
function fakeSsh({ home = '/home/u', files = {} } = {}) {
  const written = new Map();
  return {
    written,
    getHomeDir: () => home,
    async sftpStat(p) {
      if (!(p in files)) {
        const err = new Error(`no such file: ${p}`);
        err.code = 'ENOENT';
        throw err;
      }
      const text = files[p];
      return { size: Buffer.byteLength(text), mode: 0o100644 };
    },
    async sftpReadFile(p, maxBytes, start = 0) {
      const buf = Buffer.from((files[p] || '').slice(start, start + maxBytes), 'utf8');
      return { buf, truncated: false, size: Buffer.byteLength(files[p] || '') };
    },
    async sftpWriteFile(p, buf) {
      written.set(p, buf);
    },
    async sftpMkdirp() {}
  };
}

describe('pinDeliverableFiles（收进附件库）', () => {
  it('本机会话：字节原样进 <readable>/attachments，并给出 原路径 → 副本 的映射', async () => {
    const readable = tmpDir('readable');
    const work = tmpDir('work');
    const src = path.join(work, 'shot.png');
    fs.writeFileSync(src, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));

    const res = await pinDeliverableFiles({ readableDirPath: readable, userDataPath: work }, [src]);
    assert.equal(res.ok, true);
    assert.deepEqual(res.missing, []);
    const dest = res.map[src];
    assert.ok(dest, '必须给出映射');
    assert.equal(path.dirname(dest), path.join(readable, 'attachments'));
    assert.deepEqual(fs.readFileSync(dest), fs.readFileSync(src));
    assert.ok(path.basename(dest).endsWith('shot.png'), '副本保留原文件名，便于辨认');
  });

  it('同一路径被重写 → 必须重新复制（不许把旧图当交付物）', async () => {
    const readable = tmpDir('readable-rewrite');
    const work = tmpDir('work-rewrite');
    const src = path.join(work, 'chart.png');
    fs.writeFileSync(src, Buffer.from('v1-old-content'));

    const first = await pinDeliverableFiles({ readableDirPath: readable, userDataPath: work }, [src], {
      sessionId: 's-rewrite'
    });
    const firstDest = first.map[src];
    assert.ok(firstDest, '第一次必须固定');

    // 模型改参数覆盖同一路径再读一次：内容变了（尺寸 + mtime 都变）
    fs.writeFileSync(src, Buffer.from('v2-brand-new-content-longer'));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(src, future, future);

    const second = await pinDeliverableFiles({ readableDirPath: readable, userDataPath: work }, [src], {
      sessionId: 's-rewrite'
    });
    const secondDest = second.map[src];
    assert.ok(secondDest, '第二次也要给出映射');
    assert.notEqual(secondDest, firstDest, '源变了就必须复制新的一份，不能命中路径缓存');
    assert.equal(fs.readFileSync(secondDest, 'utf8'), 'v2-brand-new-content-longer');
    // 旧副本不被改动（历史回答仍然指着它）
    assert.equal(fs.readFileSync(firstDest, 'utf8'), 'v1-old-content');
  });

  it('源文件已删但登记还在 → 继续用那份副本（这正是固定表存在的理由）', async () => {
    const readable = tmpDir('readable-gone');
    const work = tmpDir('work-gone');
    const src = path.join(work, 'shot.png');
    fs.writeFileSync(src, Buffer.from('bytes'));
    const first = await pinDeliverableFiles({ readableDirPath: readable, userDataPath: work }, [src], {
      sessionId: 's-gone'
    });
    fs.rmSync(src);
    const second = await pinDeliverableFiles({ readableDirPath: readable, userDataPath: work }, [src], {
      sessionId: 's-gone'
    });
    assert.equal(second.map[src], first.map[src], '源没了不代表要重新复制（也复制不出来）');
    assert.deepEqual(second.missing, []);
  });

  it('文件已经没了 → 只记 missing（FILE_NOT_FOUND），不影响其它几条', async () => {
    const readable = tmpDir('readable2');
    const work = tmpDir('work2');
    const good = path.join(work, 'ok.png');
    fs.writeFileSync(good, Buffer.from('x'));
    const gone = path.join(work, 'gone.png');

    const res = await pinDeliverableFiles({ readableDirPath: readable, userDataPath: work }, [gone, good]);
    assert.ok(!res.map[gone]);
    assert.deepEqual(res.missing, [{ path: gone, errorCode: 'FILE_NOT_FOUND' }]);
    assert.ok(res.map[good], '一条失败不该拖累其它');
  });

  it('SSH 会话：源文件用 sftp 读，副本落 <远端 HOME>/.dieyun/attachments', async () => {
    const readable = tmpDir('readable3');
    const src = '/srv/app/.dieyun/tmp/shot.png';
    const ssh = fakeSsh({ home: '/home/u', files: { [src]: 'PNGDATA' } });

    const res = await pinDeliverableFiles(
      { target: { kind: 'ssh', remotePath: '/srv/app' }, ssh, readableDirPath: readable, userDataPath: readable },
      [src]
    );
    assert.deepEqual(res.missing, []);
    const dest = res.map[src];
    assert.ok(dest && dest.startsWith('/home/u/.dieyun/attachments/'), `落点必须在远端附件库，实为 ${dest}`);
    assert.equal(ssh.written.get(dest).toString('utf8'), 'PNGDATA');
    // 本机这边一个字节都不该落（远端会话的图不许悄悄搬到本机）
    assert.ok(!fs.existsSync(path.join(readable, 'attachments')) || !fs.readdirSync(path.join(readable, 'attachments')).length);
  });

  it('stageAttachment 仍然接受 buffer（剪贴板粘贴那条路径没被改动）', async () => {
    const readable = tmpDir('readable4');
    const staged = await stageAttachment({
      readableDirPath: readable,
      userDataPath: readable,
      buffer: Buffer.from('abc'),
      originalName: 'p.png',
      mime: 'image/png'
    });
    assert.equal(fs.readFileSync(staged.path, 'utf8'), 'abc');
  });

  it('同一会话固定两次只有一个副本；源文件被删掉后照样拿得回副本', async () => {
    const readable = tmpDir('readable5');
    const work = tmpDir('work5');
    const src = path.join(work, 'shot.png');
    fs.writeFileSync(src, Buffer.from('PNG'));
    const scope = { readableDirPath: readable, userDataPath: work };

    const first = await pinDeliverableFiles(scope, [src], { sessionId: 's1' });
    const dest = first.map[src];
    fs.unlinkSync(src); // 模型清掉了临时目录
    const second = await pinDeliverableFiles(scope, [src], { sessionId: 's1' });

    assert.equal(second.map[src], dest, '源文件没了也要拿回同一份副本（靠会话内固定表）');
    assert.deepEqual(second.missing, []);
    const files = fs.readdirSync(path.join(readable, 'attachments'));
    assert.equal(files.length, 1, '同一张图不该被复制成两份');
  });

  it('已经在附件库里的路径原样认作已固定（不重复复制）', async () => {
    const readable = tmpDir('readable6');
    const work = tmpDir('work6');
    const scope = { readableDirPath: readable, userDataPath: work };
    const staged = await stageAttachment({
      ...scope,
      buffer: Buffer.from('x'),
      originalName: 'a.png'
    });
    const res = await pinDeliverableFiles(scope, [staged.path]);
    assert.equal(res.map[staged.path], staged.path);
    assert.equal(fs.readdirSync(path.join(readable, 'attachments')).length, 1);
  });
});

describe('pinToolResultMedia（工具结果一出就固定）', () => {
  function fakeGateway(target = null) {
    return {
      async hydrateSessionWorkspaceContext() {},
      getWorkspaceTarget: () => target,
      getSshManagerForTarget: () => null
    };
  }

  it('imagePaths 换成附件库副本（trace 随之落库的就是耐久路径）', async () => {
    const readable = tmpDir('readable7');
    const work = tmpDir('work7');
    const src = path.join(work, 'shot.png');
    fs.writeFileSync(src, Buffer.from('PNG'));

    const out = await pinToolResultMedia(
      { ok: true, imagePaths: [src], note: '看这张' },
      {
        gateway: fakeGateway(),
        sessionId: 's1',
        userDataPath: work,
        readableDirPath: readable,
        workspaceRoots: [work]
      }
    );
    const dest = out.imagePaths[0];
    assert.notEqual(dest, src, '界面要拿到副本路径');
    assert.equal(path.dirname(dest), path.join(readable, 'attachments'));
    assert.equal(out.note, '看这张', '其它字段原样');
    assert.deepEqual(fs.readFileSync(dest), Buffer.from('PNG'));
  });

  it('不在工作区里的图不固定（应用自己的 tool-output/vision 副本不该再存一份）', async () => {
    const readable = tmpDir('readable7b');
    const work = tmpDir('work7b');
    const outside = tmpDir('app-owned');
    const src = path.join(outside, 'shot.png');
    fs.writeFileSync(src, Buffer.from('PNG'));

    const res = { ok: true, imagePaths: [src] };
    const out = await pinToolResultMedia(res, {
      gateway: fakeGateway(),
      sessionId: 's1',
      userDataPath: work,
      readableDirPath: readable,
      workspaceRoots: [work]
    });
    assert.equal(out, res);
    assert.ok(!fs.existsSync(path.join(readable, 'attachments')), '一次多余的复制都不该发生');
  });

  it('同一张图被两次工具结果带出来 → 两次都拿到同一个副本路径（不重复复制）', async () => {
    const readable = tmpDir('readable7c');
    const work = tmpDir('work7c');
    const src = path.join(work, 'shot.png');
    fs.writeFileSync(src, Buffer.from('PNG'));
    const opts = {
      gateway: fakeGateway(),
      sessionId: 's1',
      userDataPath: work,
      readableDirPath: readable,
      workspaceRoots: [work]
    };
    const first = await pinToolResultMedia({ ok: true, imagePaths: [src] }, opts);
    const second = await pinToolResultMedia({ ok: true, imagePaths: [src] }, opts);
    assert.equal(second.imagePaths[0], first.imagePaths[0]);
    assert.equal(fs.readdirSync(path.join(readable, 'attachments')).length, 1);
  });

  it('没有 imagePaths / 没有 gateway / 文件已不在 → 结果原样返回', async () => {
    const same = { ok: true, note: 'x' };
    assert.equal(await pinToolResultMedia(same, { gateway: fakeGateway() }), same);

    const work = tmpDir('work8');
    const withPaths = { ok: true, imagePaths: [path.join(work, 'gone.png')] };
    const out = await pinToolResultMedia(withPaths, {
      gateway: fakeGateway(),
      sessionId: 's1',
      userDataPath: work,
      readableDirPath: tmpDir('readable8'),
      workspaceRoots: [work]
    });
    assert.equal(out, withPaths, '救不回来就原样，别报假成功');
  });

  it('resolveAttachmentScope：没有 gateway 时返回空作用域，不抛', async () => {
    assert.deepEqual(await resolveAttachmentScope(null, 's1'), { target: null, ssh: null });
  });
});

/** 从浏览器脚本里取这几个纯函数（renderer-answer-figures.js 没有 module.exports）。 */
function loadFigureHelpers() {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'renderer-answer-figures.js'), 'utf8');
  const factory = new Function(
    'window',
    'IMAGE_ARTIFACT_RE',
    'MEDIA_ARTIFACT_RE',
    // 与生产同义的既有全局（`renderer-artifacts.js`）：判定「这张图是否被给用户看过」
    'isImagePreviewToolCall',
    'toolArtifactPath',
    `${src}
     return { collectDeliverableMediaPaths, rewriteDeliverableMediaPaths, isRenderableAnswerMediaPath };`
  );
  return factory(
    {},
    /\.(png|jpe?g|gif|webp|bmp|svg)$/i,
    /\.(mp4|m4v|webm|mp3|wav)$/i,
    (tool) =>
      !!tool &&
      tool.name === 'fs_read_file' &&
      !!tool.toolArgs &&
      tool.toolArgs.encoding === 'base64',
    (tool) => (tool && tool.toolArgs ? tool.toolArgs.filePath : '')
  );
}

describe('交付引用的改写（renderer-answer-figures）', () => {
  const helpers = loadFigureHelpers();

  it('正文 ![]() 换成副本路径，alt 与 title 原样保留', () => {
    const out = helpers.rewriteDeliverableMediaPaths(
      {
        trace: [],
        content: '看这两张：\n\n![填报](/srv/.dieyun/tmp/a.png)\n\n![确认](/srv/.dieyun/tmp/b.png "提示")\n'
      },
      { '/srv/.dieyun/tmp/a.png': '/home/u/.dieyun/attachments/1-a.png', '/srv/.dieyun/tmp/b.png': '/home/u/.dieyun/attachments/2-b.png' }
    );
    assert.match(out.content, /!\[填报\]\(\/home\/u\/\.dieyun\/attachments\/1-a\.png\)/);
    assert.match(out.content, /!\[确认\]\(\/home\/u\/\.dieyun\/attachments\/2-b\.png "提示"\)/);
    assert.ok(!out.content.includes('/srv/.dieyun/tmp'), '临时路径不许留在交付正文里');
  });

  it('trace 工具行写上 imagePaths（replay 也读得到副本），模型 args 不动', () => {
    const tool = {
      name: 'fs_read_file',
      toolArgs: { filePath: '/srv/.dieyun/tmp/a.png', encoding: 'base64' },
      summary: '完成'
    };
    const out = helpers.rewriteDeliverableMediaPaths(
      { trace: [{ round: 1, tools: [tool] }], content: '' },
      { '/srv/.dieyun/tmp/a.png': '/home/u/.dieyun/attachments/1-a.png' }
    );
    assert.deepEqual(out.trace[0].tools[0].imagePaths, ['/home/u/.dieyun/attachments/1-a.png']);
    assert.deepEqual(out.trace[0].tools[0].toolArgs, { filePath: '/srv/.dieyun/tmp/a.png', encoding: 'base64' });
  });

  it('拼不上的路径原样留着（宁可别动，也别换成错的文件）', () => {
    const out = helpers.rewriteDeliverableMediaPaths(
      { trace: [], content: '![图](/srv/.dieyun/tmp/a.png)' },
      { '/other/path.png': '/home/u/.dieyun/attachments/x.png' }
    );
    assert.equal(out.content, '![图](/srv/.dieyun/tmp/a.png)');
  });

  it('收集口只收「会话那台机器上」的可渲染媒体，local: 前缀不搬', () => {
    const trace = [
      {
        tools: [
          { name: 'fs_read_file', toolArgs: { filePath: '/srv/app/shot.png', encoding: 'base64' }, summary: '完成' },
          { name: 'fs_read_file', toolArgs: { filePath: '/srv/app/notes.md', encoding: 'utf8' }, summary: '完成' }
        ]
      }
    ];
    const paths = helpers.collectDeliverableMediaPaths(trace, '![本地](local:C:\\tmp\\x.png) ![远端](/srv/app/other.png)');
    assert.deepEqual(paths.sort(), ['/srv/app/other.png', '/srv/app/shot.png']);
  });
});
