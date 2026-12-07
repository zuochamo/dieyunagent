'use strict';

/**
 * Agent-oriented smoke runner.
 *
 * Usage:
 *   node scripts/test-agent-smoke.cjs           # git diff -> mapped tests（源码没映射 = 报错）
 *   node scripts/test-agent-smoke.cjs --all     # agent suite (skip core tests if no sidecar)
 *   node scripts/test-agent-smoke.cjs --full    # agent-full (+ rust smokes)
 *   node scripts/test-agent-smoke.cjs --suite agent-full
 *   node scripts/test-agent-smoke.cjs --paths src/mobile/public/app.js
 *   node scripts/test-agent-smoke.cjs --all --require-core   # CI 口径：缺内核 = 失败，不许静默跳过
 *
 * 两条「不许静默」的规矩（2026-12-05 模块化审查 item 1/3）：
 * 1. **改到的源码文件没有 pathRule = 报错**。以前这里静默降级到 minimal 套件并打印
 *    `OK` —— 改 `src/plans/goal-run.js`（AGENTS.md 点名的语义单一来源）、
 *    `src/workspace/target.js`（全仓第二大 hub）都是这么「验过」的。
 *    只有「工作树干净 / 只改了文档配置」才走 minimal。
 * 2. **有套件被跳过就不许打印 `OK`**，改打印 `PASS-WITH-SKIPS` 并列出跳过了什么 ——
 *    跳过的套件这次一个断言都没跑。
 */

const { execSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CODEMAP = path.join(ROOT, 'docs', 'CODEMAP.json');

/** npm scripts that need a built dieyun-core binary */
const REQUIRES_CORE = new Set([
  'test:core-bridge',
  'test:core-event-channel',
  'test:headless',
  'test:request-snapshot',
  'test:rust-agent-loop',
  'test:rust-agent-loop-smoke',
  'test:rust-planner-pipeline',
  'test:rust-planner-smoke',
  'test:planner-e2e',
  'test:dieyun-core-pack'
]);

/**
 * npm scripts that need a reachable LLM（DIEYUN_TEST_LLM_* 或 model-settings.json）。
 * 与 REQUIRES_CORE 分开：core 二进制存在 ≠ 有模型可用。
 */
const REQUIRES_LLM = new Set(['test:rust-agent-loop-smoke']);

function resolveDieyunCoreBinary() {
  try {
    return require(path.join(ROOT, 'src', 'core-bridge-path')).resolveDieyunCoreBinary();
  } catch {
    return null;
  }
}

function resolveLlmConfigured() {
  try {
    const { loadModelSettings } = require(path.join(ROOT, 'src', 'model-settings'));
    const settings = loadModelSettings(process.env.DIEYUN_USER_DATA || require('os').tmpdir());
    const baseUrl = process.env.DIEYUN_TEST_LLM_BASE_URL || settings.baseUrl;
    const model = process.env.DIEYUN_TEST_LLM_MODEL || settings.textModel;
    return Boolean(baseUrl && model);
  } catch {
    return false;
  }
}

function ensureDeps() {
  const ws = path.join(ROOT, 'node_modules', 'ws', 'package.json');
  if (fs.existsSync(ws)) return;
  console.error('[dieyun:test] node_modules missing (e.g. after workspace cleanup).');
  console.error('[dieyun:test] Run: npm ci && npm run bootstrap');
  process.exit(1);
}

function loadCodemap() {
  return JSON.parse(fs.readFileSync(CODEMAP, 'utf8'));
}

function gitChangedPaths() {
  const cmds = [
    'git diff --name-only HEAD',
    'git diff --name-only --cached',
    'git ls-files --others --exclude-standard'
  ];
  const set = new Set();
  for (const cmd of cmds) {
    try {
      const out = execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of out.split(/\r?\n/)) {
        const p = line.trim().replace(/\\/g, '/');
        if (p) set.add(p);
      }
    } catch {
      // not a git repo or git missing
    }
  }
  return [...set];
}

function normalizePaths(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--paths') {
      while (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        out.push(String(argv[++i]).replace(/\\/g, '/'));
      }
    }
  }
  return out;
}

/** `src/a.js` 这类要挑测试的文件；文档 / JSON 配置不参与「有没有映射」的判定。 */
const SOURCE_FILE_RE = /\.(js|cjs|mjs|ts|rs|py)$/;

/**
 * 统一路径形状：反斜杠 → 正斜杠、去掉 `./`、绝对路径转成相对仓库。
 * 不做这三件事，`--paths ./src/x.js` 与编辑器给的绝对路径都会「看起来没映射」。
 */
function normalizeChangedPath(p) {
  let s = String(p || '').trim().replace(/\\/g, '/');
  if (!s) return '';
  if (path.isAbsolute(s)) s = path.relative(ROOT, s).replace(/\\/g, '/');
  s = s.replace(/^\.\//, '');
  return s;
}

function hasRule(norm, pathRules) {
  return (pathRules || []).some((rule) => rule.prefix && (norm === rule.prefix || norm.startsWith(rule.prefix)));
}

function testsForPaths(changed, pathRules) {
  const tests = new Set();
  for (const file of changed) {
    const norm = file.replace(/\\/g, '/');
    for (const rule of pathRules) {
      if (norm === rule.prefix || norm.startsWith(rule.prefix)) {
        for (const t of rule.tests || []) tests.add(t);
      }
    }
  }
  return [...tests];
}

/** 被跳过的套件（缺前置条件）。非空时结尾不许打印 OK。 */
const SKIPPED = [];

/**
 * @param {string} scriptName
 * @param {{ allowSkip?: boolean, requireCore?: boolean }} [opts]
 *   allowSkip：缺内核时跳过（本地开发默认，方便没有 pack 过的人）
 *   requireCore：缺内核即失败 —— CI 用这条，否则「CI 全绿」并不代表这几条链路验过
 */
function runNpmScript(scriptName, { allowSkip = false, requireCore = false } = {}) {
  const label = `npm run ${scriptName}`;
  if (REQUIRES_LLM.has(scriptName) && !resolveLlmConfigured()) {
    if (allowSkip) {
      SKIPPED.push(scriptName);
      console.log(
        `\n[dieyun:test] SKIP ${scriptName} (没配 LLM：DIEYUN_TEST_LLM_BASE_URL / DIEYUN_TEST_LLM_MODEL 或 model-settings.json)`
      );
      return;
    }
  }
  if (REQUIRES_CORE.has(scriptName) && !resolveDieyunCoreBinary()) {
    if (requireCore) {
      throw new Error(
        `${label} 需要 dieyun-core，但没找到可执行文件（先跑 cargo build -p dieyun-core，或 npm run pack:dieyun-core）`
      );
    }
    if (allowSkip) {
      SKIPPED.push(scriptName);
      console.log(`\n[dieyun:test] SKIP ${scriptName} (dieyun-core not built; run npm run pack:dieyun-core)`);
      return;
    }
  }
  console.log(`\n[dieyun:test] >> ${label}`);
  const r = spawnSync(label, {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
    shell: true
  });
  if (r.status !== 0) {
    throw new Error(`${label} failed with exit ${r.status}`);
  }
}

function main() {
  ensureDeps();
  const argv = process.argv.slice(2);
  const map = loadCodemap();
  let scripts = [];

  if (argv.includes('--all')) {
    scripts = map.suites.agent || map.suites['agent-full'];
  } else if (argv.includes('--full')) {
    scripts = map.suites['agent-full'] || map.suites.agent;
  } else if (argv.includes('--suite')) {
    const idx = argv.indexOf('--suite');
    const name = argv[idx + 1];
    if (!name || !map.suites[name]) {
      console.error(`Unknown suite: ${name || '(missing)'}. Available: ${Object.keys(map.suites).join(', ')}`);
      process.exit(1);
    }
    scripts = map.suites[name];
  } else {
    const explicit = normalizePaths(argv);
    const changed = (explicit.length ? explicit : gitChangedPaths())
      .map(normalizeChangedPath)
      .filter(Boolean);
    if (changed.length) {
      console.log('[dieyun:test] changed paths:');
      for (const p of changed.slice(0, 40)) console.log('  ', p);
      if (changed.length > 40) console.log(`  ... +${changed.length - 40} more`);
      scripts = testsForPaths(changed, map.pathRules || []);

      // 改了源码却没有规则 = 这次「按 diff 选测」没东西可跑。以前这里静默降级到
      // minimal 并打印 OK，等于告诉改代码的人「验过了」。现在直接失败并点名文件。
      // 「哪里算源码」与 check:contracts 共用 CODEMAP 的 sourceRoots，不各写一份。
      const sourceRoots = map.sourceRoots || ['src', 'crates'];
      const inSourceRoot = (p) => sourceRoots.some((r) => p === r || p.startsWith(`${r}/`));
      const unmapped = changed.filter(
        (p) =>
          SOURCE_FILE_RE.test(p) &&
          inSourceRoot(p) &&
          // 删掉的文件不要求有规则（规则本身由 check:contracts 的「prefix 必须存在」管）
          fs.existsSync(path.join(ROOT, p)) &&
          !hasRule(p, map.pathRules || [])
      );
      if (unmapped.length) {
        console.error('\n[dieyun:test] 这些源码文件在 docs/CODEMAP.json 的 pathRules 里没有任何规则：');
        for (const p of unmapped.slice(0, 40)) console.error('  -', p);
        if (unmapped.length > 40) console.error(`  ... +${unmapped.length - 40} more`);
        console.error(
          '[dieyun:test] 改它们时「按 diff 选测」挑不出测试 —— 以前会静默跑 minimal 并报 OK。\n' +
            '[dieyun:test] 修法：在 docs/CODEMAP.json 的 pathRules 里给这些路径加一条 {"prefix": ..., "tests": [...]}；\n' +
            '[dieyun:test] 没专属套件就挂 test:unit（或 cargo:test）。check:contracts 也会在这里拦一次。'
        );
        process.exit(1);
      }
    }
    if (!scripts.length) {
      console.log('[dieyun:test] 没有代码改动（或只改了文档/配置）→ minimal 套件');
      scripts = map.suites.minimal || ['test:agent-limits'];
    }
  }

  if (!argv.includes('--skip-contracts')) {
    runNpmScript('check:contracts');
  }

  console.log('[dieyun:test] running:', scripts.join(', '));
  // CI 传 --require-core：缺内核的套件不许静默跳过（跳过 = 这条链路一次没验）
  const requireCore = argv.includes('--require-core');
  if (requireCore && !resolveDieyunCoreBinary()) {
    console.error('[dieyun:test] --require-core 需要 dieyun-core 可执行文件，先 cargo build -p dieyun-core');
    process.exit(1);
  }
  for (const script of scripts) {
    runNpmScript(script, { allowSkip: true, requireCore });
  }

  // 有跳过就不打印 OK：跳过的套件这次一个断言都没跑，那个「绿」不属于它们。
  if (SKIPPED.length) {
    console.log(
      `\n[dieyun:test] PASS-WITH-SKIPS: ${scripts.length - SKIPPED.length}/${scripts.length} 套跑过；` +
        `跳过 ${SKIPPED.length} 套：${SKIPPED.join(', ')}`
    );
    console.log('[dieyun:test] 被跳过的套件这次**一个断言都没跑** —— 它们没被验证。');
    console.log('[dieyun:test] 要跑齐：先 npm run pack:dieyun-core，再传 --require-core。');
    return;
  }
  console.log('\n[dieyun:test] OK');
}

main();
