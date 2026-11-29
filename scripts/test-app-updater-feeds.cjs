'use strict';

const { normalizeUpdateFeedUrl, getUpdateFeedCandidates } = require('../src/main/app-updater');

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assert failed');
}

assert(normalizeUpdateFeedUrl('http://a.example/upd') === 'http://a.example/upd/', 'slash appended');
assert(normalizeUpdateFeedUrl('http://a.example/upd/') === 'http://a.example/upd/', 'already slashed');
// 空值必须保持「没有」，不能补成 '/'：那个根目录 feed 会让每次启动都先撞一次必然失败的源。
assert(normalizeUpdateFeedUrl('') === '', 'empty stays empty');
assert(normalizeUpdateFeedUrl('   ') === '', 'blank stays empty');
assert(normalizeUpdateFeedUrl(null) === '', 'null stays empty');

const dual = getUpdateFeedCandidates('http://lan/u', 'https://cos/u');
assert(dual.length === 2, 'primary+fallback');
assert(dual[0] === 'http://lan/u/', 'primary first');
assert(dual[1] === 'https://cos/u/', 'fallback second');

const same = getUpdateFeedCandidates('http://x/u/', 'http://x/u');
assert(same.length === 1, 'dedupe same feed');

// 只配了一个源（或另一个被显式置空）：候选里不能出现 '/' 这种假源
const onlyFallback = getUpdateFeedCandidates('', 'https://cos/u');
assert(onlyFallback.length === 1, 'empty primary dropped');
assert(onlyFallback[0] === 'https://cos/u/', 'fallback becomes the only candidate');

const noFeeds = getUpdateFeedCandidates('', '');
assert(noFeeds.length === 0, 'no feed -> empty candidate list (caller skips auto-update)');

console.log('test-app-updater-feeds.cjs ok');
