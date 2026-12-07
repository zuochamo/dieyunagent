'use strict';

/**
 * 控制台子进程输出的**解码唯一实现**：UTF-8 优先、GBK（OEM 码页）回落，跨块续接被切开的字符。
 *
 * 为什么必须有它：Windows 上 `child_process` 的 `chunk.toString()` 默认按 UTF-8 解，
 * 而 cmd.exe 与它拉起的程序（`dir`、`python -c`、`findstr`……）默认按**控制台码页**
 * （简中机器 = 936/GBK）写管道 —— 于是「子进程 GBK 输出 + 父进程 UTF-8 解码」，
 * 中文一律变成 `�` / 乱码，而且从命令侧治不了：`chcp 65001` 只改控制台代码页，
 * 改不了 Python 走 `locale.getpreferredencoding()` 的那条路
 * （issue：2026-12-05 叠云 Agent 自用 Bug 报告 BUG-1）。
 *
 * 两个方向都必须留着：
 * - **UTF-8 优先**：Windows 输出不总是同一个码页 —— 控制台走 OEM，而部分程序（Win11 `sudo`
 *   提示等）直接写 UTF-8。写死 GBK 会把这类输出整行变成乱码。
 * - **GBK 回落**：严格 UTF-8 解不开时才走它，且**一旦按 GBK 起了头就继续按 GBK 收尾**，
 *   否则 UTF-8 会把配对的尾字节抢去拼成别的字。
 *
 * 调用方：`terminal/session.js`（终端面板）与 `gateway/host-control.js`（`host_exec` 前台
 * 输出 + detached 日志回读）。**不要再在调用点各写一份** `toString('utf8')` /
 * 「是不是 GBK」的猜测 —— 那是这轮 bug 的原始形态。
 */

/**
 * 末尾「像是被切开的多字节字符」的字节数（0 = 没有被切开）。
 * 只往回看最多 4 个字节，用于跨数据块续接：管道读到的块可以切断任意一个多字节字符。
 * @param {Buffer} buf
 */
function utf8IncompleteTailLen(buf) {
  for (let i = buf.length - 1; i >= 0 && buf.length - i <= 4; i--) {
    const b = buf[i];
    if ((b & 0xc0) === 0x80) continue; // 续字节，继续往前找首字节
    let need = 0;
    if ((b & 0xe0) === 0xc0) need = 2;
    else if ((b & 0xf0) === 0xe0) need = 3;
    else if ((b & 0xf8) === 0xf0) need = 4;
    else return 0; // ASCII / 非法首字节：没有半截
    const have = buf.length - i;
    return have < need ? have : 0;
  }
  return 0;
}

/**
 * GBK（控制台码页）版本：末字节是前导字节但身后没有配对字节 → 被切开了，返回 1。
 * 前导字节 0x81–0xFE；若倒数第二字节也是前导字节，说明这一对是完整的。
 * 只在 UTF-8 严格解码失败后才会被问到（那时流已经是 GBK 或二进制），不会误伤 UTF-8 流。
 * @param {Buffer} buf
 */
function gbkIncompleteTailLen(buf) {
  const n = buf.length;
  if (!n) return 0;
  const last = buf[n - 1];
  if (last < 0x81 || last > 0xfe) return 0;
  if (n >= 2) {
    const prev = buf[n - 2];
    if (prev >= 0x81 && prev <= 0xfe) return 0;
  }
  return 1;
}

/**
 * 按控制台码页（GBK）解码。
 *
 * 为什么不直接 `new TextDecoder('gbk')`：只带 small-icu 的 Node 构建**只认 utf-8/latin1**，
 * 构造会抛 `RangeError`。而这个函数是在管道 `data` 回调里被调到的 —— 抛出去就是进程级
 * 未捕获异常（Main 直接崩），比「解成乱码」糟得多。所以加载时探测一次：
 * 没有 GBK 就退回 UTF-8 非严格解码（= 以前的老行为：乱码，但不崩）。
 */
const GBK_SUPPORTED = (() => {
  try {
    new TextDecoder('gbk');
    return true;
  } catch {
    return false;
  }
})();

function decodeGbk(bytes) {
  return GBK_SUPPORTED
    ? new TextDecoder('gbk').decode(bytes)
    : new TextDecoder('utf-8').decode(bytes);
}
/**
 * 流式解码器（每条管道一个）：`decode(chunk)` 逐块喂 Buffer，返回可拼的文本。
 *
 * - UTF-8 优先：Windows 上 cmd 的输出不总是同一个码页（控制台 OEM / 部分程序直接写 UTF-8）。
 * - 跨块续接：管道块能切断任意一个多字节字符，每块新建解码器会直接解成 U+FFFD。
 * - 一旦按 GBK 起了头，后续块必须继续按 GBK 收尾：否则 UTF-8 会把配对的尾字节抢去拼成别的字。
 * @returns {(buf: Buffer) => string}
 */
function createOutputStreamDecoder() {
  /** 上一块末尾留下的半截字符 */
  let carry = Buffer.alloc(0);
  /** carry 是按 GBK 留的吗（决定下一块走哪条路） */
  let carryIsGbk = false;
  let utf8 = new TextDecoder('utf-8', { fatal: true });

  return function decode(buf) {
    if (!buf || !buf.length) return '';
    const all = carry.length ? Buffer.concat([carry, buf]) : buf;
    carry = Buffer.alloc(0);

    if (carryIsGbk) {
      const tail = gbkIncompleteTailLen(all);
      if (tail) carry = Buffer.from(all.subarray(all.length - tail));
      carryIsGbk = tail > 0;
      return decodeGbk(tail ? all.subarray(0, all.length - tail) : all);
    }

    const tail = utf8IncompleteTailLen(all);
    const head = tail ? all.subarray(0, all.length - tail) : all;
    try {
      const text = utf8.decode(head);
      if (tail) carry = Buffer.from(all.subarray(all.length - tail));
      return text;
    } catch {
      // 严格 UTF-8 解不开：整块按 OEM 码页收（含上面留的 tail，交给下面的配对规则重算）
      utf8 = new TextDecoder('utf-8', { fatal: true });
      const tailGbk = gbkIncompleteTailLen(all);
      if (tailGbk) carry = Buffer.from(all.subarray(all.length - tailGbk));
      carryIsGbk = tailGbk > 0;
      return decodeGbk(tailGbk ? all.subarray(0, all.length - tailGbk) : all);
    }
  };
}

/**
 * 开头是不是「被切断的 UTF-8 字符」：是则返回要跳过的续字节数，否则 0。
 *
 * 光看「前几个字节是不是 0x80–0xBF」不够：GBK 的前导字节也落在这个区间
 * （实测 `81 40` 是 GBK「丂」，只跳字节就只剩 `40` → `@`，汉字被吃掉）。
 * 所以续字节后面**必须跟一个合法的 UTF-8 首字节（0xC2–0xF4）**才认。
 * @param {Buffer} buf
 */
function utf8DanglingHeadLen(buf) {
  let k = 0;
  while (k < 4 && k < buf.length && (buf[k] & 0xc0) === 0x80) k += 1;
  if (!k) return 0;
  const lead = buf[k];
  return lead >= 0xc2 && lead <= 0xf4 ? k : 0;
}

/**
 * 一次性解码一段完整字节（日志文件尾巴、日志增量读）。
 *
 * 顺序是：**原样严格 UTF-8 → 确认是 UTF-8 尾巴时对齐后严格 UTF-8 → 原样 GBK**。
 * 「对齐」只在能证明开头是被截断的 UTF-8 字符时才做（见 `utf8DanglingHeadLen`），
 * 否则会把 GBK 的前导字节当半截字符吃掉；GBK 一律解**原始字节**。
 * @param {Buffer} buf
 * @returns {string}
 */
function decodeConsoleBytes(buf) {
  if (!buf || !buf.length) return '';
  const strict = () => new TextDecoder('utf-8', { fatal: true });
  try {
    return strict().decode(buf);
  } catch {
    const skip = utf8DanglingHeadLen(buf);
    if (skip) {
      try {
        return strict().decode(buf.subarray(skip));
      } catch {
        // 对齐后仍不是 UTF-8：往下按控制台码页解原始字节
      }
    }
    return decodeGbk(buf);
  }
}

module.exports = {
  createOutputStreamDecoder,
  decodeConsoleBytes,
  utf8IncompleteTailLen,
  gbkIncompleteTailLen
};
