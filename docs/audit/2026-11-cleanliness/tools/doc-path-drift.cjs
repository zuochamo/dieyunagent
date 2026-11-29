'use strict';
// 检查文档里引用的文件路径是否还存在（doc → code 漂移）。
//
// 口径分三桶，只有「真漂移」会让退出码非 0：
//   1. 真漂移      —— 看起来是本仓路径、也没登记在白名单里，但文件不存在 → 必须改文档
//   2. 已登记      —— 白名单 doc-path-drift.allow.json：非仓库路径（userData 相对 / payload 内 / 别仓）
//                    或文档有意引用的「已删除 / 尚未创建的提案产物」
//   3. 命中的命中  —— 存在，不输出
//
// 白名单的维护规则写在 allow.json 的 `_doc` 里：能改写成现存路径的就改文档，别往白名单加。
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const docDir = path.join(ROOT, 'docs');
const docs = ['AGENTS.md', ...fs.readdirSync(docDir).filter((f) => f.endsWith('.md')).map((f) => 'docs/' + f)];
const re = /`([A-Za-z0-9_.\-/]+\.(?:js|cjs|mjs|rs|json|md|yml|yaml|ps1|html|css|jsonl|ts))`/g;
const extRe = /\.(js|cjs|mjs|rs|json|md|yml|yaml|ps1|html|css|jsonl|ts)$/;

const allowFile = path.join(__dirname, 'doc-path-drift.allow.json');
const allow = fs.existsSync(allowFile)
  ? JSON.parse(fs.readFileSync(allowFile, 'utf8'))
  : { nonRepoPrefixes: [], distRelative: [], gone: {} };

// 全仓路径集合，让短引用（如 "agent/llm.rs"）也能后缀匹配
const all = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (['node_modules', 'dist', 'release', 'target', '.git', 'build', '.dieyun'].includes(e.name)) continue;
      walk(p);
    } else all.push(path.relative(ROOT, p).replace(/\\/g, '/'));
  }
})(ROOT);

function exists(ref) {
  const r = ref.replace(/^src\//, '');
  if (fs.existsSync(path.join(ROOT, ref))) return true;
  return all.some((f) => f === ref || f.endsWith('/' + r) || f.endsWith('/' + ref));
}

/** 白名单类别；没登记返回 null */
function allowReason(ref) {
  if (ref.startsWith('/') || ref.startsWith('../')) return '绝对路径 / 相对别处的写法（不是仓库路径）';
  for (const prefix of allow.nonRepoPrefixes || []) {
    if (ref.startsWith(prefix)) return `不是仓库路径（前缀 ${prefix}）`;
  }
  if ((allow.distRelative || []).includes(ref)) return '相对 dist/ 的产物路径';
  const gone = allow.gone || {};
  if (Object.prototype.hasOwnProperty.call(gone, ref)) return gone[ref];
  return null;
}

const realByDoc = {};
const allowedByDoc = {};
const allReal = new Set();
for (const d of docs) {
  const text = fs.readFileSync(path.join(ROOT, d), 'utf8');
  let m;
  const real = new Set();
  const known = new Set();
  while ((m = re.exec(text))) {
    const p = m[1];
    if (!p.includes('/')) continue;
    if (!extRe.test(p)) continue;
    if (exists(p)) continue;
    const reason = allowReason(p);
    if (reason) known.add(`${p}  ← ${reason}`);
    else {
      real.add(p);
      allReal.add(p);
    }
  }
  if (real.size) realByDoc[d] = [...real];
  if (known.size) allowedByDoc[d] = [...known];
}

if (Object.keys(realByDoc).length) {
  console.log('## 真漂移（路径看起来是本仓的，但文件不存在 —— 改文档或改路径）');
  for (const [d, list] of Object.entries(realByDoc)) {
    console.log(`\n### ${d} (${list.length})`);
    for (const p of list) console.log('  ' + p);
  }
} else {
  console.log('## 真漂移：无');
}

const allowedCount = Object.values(allowedByDoc).reduce((n, l) => n + l.length, 0);
console.log(`\n## 已登记（非仓库路径 / 已删除 / 提案产物）：${allowedCount} 条，明细见 doc-path-drift.allow.json`);
if (process.argv.includes('--verbose')) {
  for (const [d, list] of Object.entries(allowedByDoc)) {
    console.log(`\n### ${d} (${list.length})`);
    for (const p of list) console.log('  ' + p);
  }
}

console.log(`\nTOTAL 真漂移 ${allReal.size} 条 · 已登记 ${allowedCount} 条`);
process.exitCode = allReal.size ? 1 : 0;
