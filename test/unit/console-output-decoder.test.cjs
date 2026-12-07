'use strict';

/**
 * 控制台输出解码（`src/console-output-decoder.js`）的不变量。
 *
 * 这一份对应 2026-12-05 自用 Bug 报告 BUG-1：`host_exec` 把子进程输出当 UTF-8 解，
 * 而简中 Windows 上 cmd / python 是按 936(GBK) 写管道的 —— 所有中文变 `�`。
 * 三个必须成立的点：GBK 能解出来、UTF-8 不被误伤、跨块被切开的字符能续上。
 */

const {
  createOutputStreamDecoder,
  decodeConsoleBytes
} = require('../../src/console-output-decoder');

/** 「中文」的 GBK 字节（手工核对过：D6 D0 CE C4） */
const GBK_ZHONGWEN = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);

describe('console-output-decoder', () => {
  it('GBK 字节按控制台码页解出中文（不是 U+FFFD）', () => {
    expect(decodeConsoleBytes(GBK_ZHONGWEN)).toBe('中文');
    const dec = createOutputStreamDecoder();
    expect(dec(GBK_ZHONGWEN)).toBe('中文');
  });

  it('UTF-8 优先：合法 UTF-8 不被 GBK 抢去解成乱码', () => {
    const utf8 = Buffer.from('中文OK', 'utf8');
    expect(decodeConsoleBytes(utf8)).toBe('中文OK');
    const dec = createOutputStreamDecoder();
    expect(dec(utf8)).toBe('中文OK');
  });

  it('跨块被切开的汉字能续上（管道块边界可以落在字符中间）', () => {
    const dec = createOutputStreamDecoder();
    const utf8 = Buffer.from('中文写入测试 ok', 'utf8');
    let out = '';
    for (const byte of utf8) out += dec(Buffer.from([byte]));
    expect(out).toBe('中文写入测试 ok');

    // GBK 同理：一个汉字两个字节，逐字节喂进去
    const gbk = createOutputStreamDecoder();
    expect(gbk(Buffer.from([0xd6])) + gbk(Buffer.from([0xd0]))).toBe('中');
  });

  it('文件尾巴从字符中间开始读：先对齐到字符边界，不整段退回 GBK', () => {
    const utf8 = Buffer.from('中文测试', 'utf8');
    // 从第二个汉字的首字节之后开始（落在多字节字符中间）
    const tail = utf8.subarray(4);
    expect(decodeConsoleBytes(tail)).toBe('测试');
  });

  it('GBK 前导字节 0x81–0xBF 与 UTF-8 续字节同区间，也不许被「对齐」吃掉', () => {
    // 0x81 0x40 是 GBK「丂」：若先把 0x81 当 UTF-8 续字节跳掉，就只剩 '@'
    expect(decodeConsoleBytes(Buffer.from([0x81, 0x40]))).toBe('丂');
    expect(decodeConsoleBytes(Buffer.from([0x81, 0x40, 0xd6, 0xd0, 0xce, 0xc4]))).toBe('丂中文');
  });

  it('一旦按 GBK 起头，后续块继续按 GBK 收尾（不许 UTF-8 抢尾字节）', () => {
    const dec = createOutputStreamDecoder();
    // 「中」的 GBK 双字节 + 后接 GBK「文」
    const first = dec(Buffer.from([0xd6]));
    const second = dec(Buffer.from([0xd0, 0xce, 0xc4]));
    expect(first + second).toBe('中文');
  });
});
