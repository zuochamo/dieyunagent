'use strict';

/**
 * Fail the build when npm scripts or docs/CODEMAP.json point at missing files.
 * This is the gate for "工程契约" (package.json / CODEMAP vs disk).
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PKG_PATH = path.join(ROOT, 'package.json');
const CODEMAP_PATH = path.join(ROOT, 'docs', 'CODEMAP.json');

function exists(rel) {
  const clean = String(rel).replace(/\\/g, '/').split('#')[0];
  if (!clean) return true;
  return fs.existsSync(path.join(ROOT, clean));
}

function extractScriptFiles(cmd) {
  const files = [];
  const chunks = String(cmd).split(/&&|;/).map((s) => s.trim()).filter(Boolean);
  for (const chunk of chunks) {
    let m = chunk.match(/^(?:node|python3?)\s+(\S+)/i);
    if (m && !m[1].startsWith('-')) files.push({ kind: 'file', value: m[1].replace(/^["']|["']$/g, '') });
    m = chunk.match(/-File\s+(\S+)/i);
    if (m) files.push({ kind: 'file', value: m[1] });
    m = chunk.match(/^(scripts[\\/][^\s]+)/i);
    if (m) files.push({ kind: 'file', value: m[1] });
    m = chunk.match(/^npm run (\S+)/);
    if (m) files.push({ kind: 'npm', value: m[1] });
  }
  return files;
}

/**
 * CODEMAP 覆盖率闸门：`src/` 与 `crates/` 下**每个源文件都必须有 pathRule**。
 *
 * 为什么：`pathRules` 是 `npm test`「按 diff 选测」的唯一依据。文件没规则时，
 * 改它挑不出任何套件 —— 以前会静默降级到 minimal 并打印 OK（改
 * `src/plans/goal-run.js`、`src/workspace/target.js` 就是这样「验过」的）。
 * 这里只查「有没有规则」，不判断规则选得对不对 —— 后者得靠人。
 */
const SOURCE_FILE_RE = /\.(js|cjs|mjs|ts|rs|py)$/;
const COVERAGE_SKIP_DIRS = new Set(['node_modules', 'dist', 'target', '.git', 'release', 'build']);

function walkSourceFiles(relDir, out) {
  const abs = path.join(ROOT, relDir);
  if (!fs.existsSync(abs)) return;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (COVERAGE_SKIP_DIRS.has(entry.name)) continue;
      walkSourceFiles(rel, out);
      continue;
    }
    if (SOURCE_FILE_RE.test(entry.name)) out.push(rel);
  }
}

function checkPathRuleCoverage(map, errors) {
  const prefixes = (map.pathRules || []).map((r) => r.prefix).filter(Boolean);
  const files = [];
  // 扫描范围与 test-agent-smoke 的判定共用 `sourceRoots`：两侧不能各有一套「哪里算源码」。
  for (const dir of map.sourceRoots || ['src', 'crates']) walkSourceFiles(dir, files);
  const uncovered = files.filter(
    (f) => !prefixes.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p))
  );
  for (const f of uncovered) {
    errors.push(
      `CODEMAP pathRules 没有覆盖 ${f}（改它时 npm test 挑不出测试；加一条 {"prefix": "${f}", "tests": [...]}）`
    );
  }
}

/**
 * 发版链闸门：服务器版（headless）必须**真的在发版脚本里**，而不是「文档说它在」。
 *
 * 为什么这条要机械校验：`docs/DEVELOPMENT.md` 与 `docs/HEADLESS.md` 都写过「发版时顺带
 * `build:headless`」，但 `scripts/build-installer-ui.ps1` 里六个步骤从头到尾没有它。
 * 于是 2026-11-08 → 12-06 发了 16 个版本，站点的 apt 源一直停在 0.1.76，服务器上
 * `apt-cache policy` 显示候选 = 已安装 = 0.1.75，网页「检查更新」还如实说「已是最新」——
 * 三条链路各自都没错，错在发版链少了一步。文档会漂，这个断言不会。
 */
const RELEASE_SCRIPT_REL = 'scripts/build-installer-ui.ps1';
const RELEASE_CHAIN_NEEDLES = [
  { needle: 'build:headless', why: '发版脚本没有跑 build:headless（服务器版 deb 永远不会产出）' },
  {
    needle: 'publish-headless-apt.cjs',
    why: '发版脚本没有把 apt 源发到站点（deb 只落本仓 release/headless-apt/）'
  },
  { needle: '--out', why: '发版脚本没有用 --out 指定站点目录（源目录落不到服务器读的位置）' }
];

function checkReleaseChain(errors) {
  const abs = path.join(ROOT, RELEASE_SCRIPT_REL);
  if (!fs.existsSync(abs)) {
    errors.push(`发版脚本不存在：${RELEASE_SCRIPT_REL}`);
    return;
  }
  const text = fs.readFileSync(abs, 'utf8');
  for (const { needle, why } of RELEASE_CHAIN_NEEDLES) {
    if (!text.includes(needle)) errors.push(`${RELEASE_SCRIPT_REL}: ${why}（缺 ${needle}）`);
  }
}

function main() {
  const errors = [];
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  const scripts = pkg.scripts || {};

  for (const [name, cmd] of Object.entries(scripts)) {
    for (const ref of extractScriptFiles(cmd)) {
      if (ref.kind === 'npm') {
        if (!scripts[ref.value]) {
          errors.push(`package.json scripts.${name} -> missing npm run ${ref.value}`);
        }
        continue;
      }
      if (!exists(ref.value)) {
        errors.push(`package.json scripts.${name} -> missing file ${ref.value}`);
      }
    }
  }

  const map = JSON.parse(fs.readFileSync(CODEMAP_PATH, 'utf8'));
  const npmNeeded = new Set();

  for (const mod of map.modules || []) {
    for (const p of mod.paths || []) {
      if (!exists(p)) errors.push(`CODEMAP modules.${mod.id} path missing: ${p}`);
    }
    for (const d of mod.docs || []) {
      if (!exists(d)) errors.push(`CODEMAP modules.${mod.id} docs missing: ${d}`);
    }
    for (const t of mod.tests || []) npmNeeded.add(t);
  }
  for (const rule of map.pathRules || []) {
    if (rule.prefix && !exists(rule.prefix) && !rule.prefix.endsWith('/')) {
      errors.push(`CODEMAP pathRule prefix missing: ${rule.prefix}`);
    }
    if (rule.prefix && rule.prefix.endsWith('/') && !exists(rule.prefix)) {
      errors.push(`CODEMAP pathRule prefix missing: ${rule.prefix}`);
    }
    for (const t of rule.tests || []) npmNeeded.add(t);
  }
  for (const [suite, list] of Object.entries(map.suites || {})) {
    for (const t of list || []) {
      npmNeeded.add(t);
      if (!scripts[t]) errors.push(`CODEMAP suites.${suite} unknown npm script: ${t}`);
    }
  }
  for (const t of npmNeeded) {
    if (!scripts[t]) errors.push(`CODEMAP references unknown npm script: ${t}`);
  }

  checkPathRuleCoverage(map, errors);
  checkReleaseChain(errors);

  if (errors.length) {
    console.error(`[check-repo-contracts] ${errors.length} problem(s):`);
    for (const e of errors.slice(0, 40)) console.error('  -', e);
    if (errors.length > 40) console.error(`  ... +${errors.length - 40} more`);
    process.exit(1);
  }
  console.log('[check-repo-contracts] OK');
  console.log(`  npm scripts: ${Object.keys(scripts).length}`);
  console.log(`  CODEMAP modules: ${(map.modules || []).length}`);
  console.log(`  CODEMAP pathRules: ${(map.pathRules || []).length}`);
}

main();
