'use strict';
const test = require('node:test');
const assert = require('node:assert');
const u = require('../src/updatecheck');

const page = (tag) => `${u.RELEASE_PAGE_PREFIX}${tag}`;
const answer = (over = {}) => ({ tag_name: 'v0.7.1', name: 'Minimail 0.7.1', draft: false, prerelease: false, html_url: page('v0.7.1'), body: '…', ...over });
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = 1800000000000; // a fixed moment, so that nothing depends on when this runs

test('the question goes to GitHub’s public list of releases, for this repository alone', () => {
  assert.equal(u.RELEASES_URL, 'https://api.github.com/repos/austingregoryus/MINIMAIL/releases/latest');
  assert.equal(u.RELEASE_PAGE_PREFIX, 'https://github.com/austingregoryus/MINIMAIL/releases/tag/');
});

test('versionParts: numbers separated by dots, with or without a "v"; anything else is not a version', () => {
  assert.deepEqual(u.versionParts('v0.7.2'), [0, 7, 2]);
  assert.deepEqual(u.versionParts('0.7.2'), [0, 7, 2]);
  assert.deepEqual(u.versionParts(' 0.8 '), [0, 8]);
  assert.deepEqual(u.versionParts('v1.2.3.4.5'), [1, 2, 3, 4, 5]);
  for (const value of ['', 'v', '0.7.2-beta.1', 'latest', '0.7.2+', 'zero', undefined, null, 7, ['0.7.2'], {}]) assert.equal(u.versionParts(value), null, String(value));
});

test('isNewer: by the numbers, not as text; what cannot be read is never newer', () => {
  assert.equal(u.isNewer('v0.7.2', '0.7.1'), true);
  assert.equal(u.isNewer('0.8', '0.7.9'), true);
  assert.equal(u.isNewer('1.0.0', '0.9.9'), true);
  assert.equal(u.isNewer('0.7.10', '0.7.9'), true); // as text, "0.7.10" would come first
  assert.equal(u.isNewer('0.7.1', '0.7.10'), false);
  assert.equal(u.isNewer('v0.7.1', '0.7.1'), false);
  assert.equal(u.isNewer('0.7', '0.7.0'), false);
  assert.equal(u.isNewer('0.7.1', '0.7.1.1'), false);
  assert.equal(u.isNewer('0.8.0-beta.1', '0.7.1'), false);
  assert.equal(u.isNewer('not a version', '0.7.1'), false);
  assert.equal(u.isNewer('9.0.0', 'not a version'), false);
  assert.equal(u.isNewer(undefined, '0.7.1'), false);
});

test('readRelease: the version and the page of the release GitHub names', () => {
  assert.deepEqual(u.readRelease(answer()), { version: '0.7.1', page: page('v0.7.1') });
  assert.deepEqual(u.readRelease(answer({ tag_name: '0.8.0', html_url: page('0.8.0') })), { version: '0.8.0', page: page('0.8.0') });
});

test('readRelease: nothing else is taken for a release', () => {
  const notOne = [
    undefined, null, 'v0.7.1', 7, [], ['v0.7.1'], {},
    { message: 'Not Found' },
    answer({ draft: true }),
    answer({ prerelease: true }),
    answer({ tag_name: 'nightly' }),
    answer({ tag_name: 'v0.8.0-beta.1', html_url: page('v0.8.0-beta.1') }),
    answer({ html_url: 'https://evil.example/releases/tag/v0.7.1' }), // another site
    answer({ html_url: `https://github.com/austingregoryus/MINIMAIL/releases/tag/v0.7.1?x=1` }), // more than the release’s own address
    answer({ html_url: 'https://github.com/austingregoryus/MINIMAIL/releases/tag/v0.7.2' }), // not the page of the release named
    answer({ html_url: 'https://github.com/someone-else/MINIMAIL/releases/tag/v0.7.1' }),
    answer({ html_url: page('v0.7.1').replace('https://github.com/', 'http://github.com/') }),
  ];
  for (const value of notOne) assert.equal(u.readRelease(value), null, JSON.stringify(value));
});

test('requestOptions: asked as the app, with no account, from nothing cached, and following no redirect', () => {
  const options = u.requestOptions('Minimail/0.7.2');
  assert.equal(options.headers['User-Agent'], 'Minimail/0.7.2');
  assert.equal(options.headers.Accept, 'application/vnd.github+json');
  assert.equal(options.redirect, 'error');
  assert.equal(options.credentials, 'omit');
  assert.equal(options.cache, 'no-store');
  assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'User-Agent', 'X-GitHub-Api-Version']); // nothing that names an account
});

test('keptState: only what is written the right way is kept', () => {
  assert.deepEqual(u.keptState(undefined), { checkedAt: 0, latest: null, available: null, page: null, failedAt: 0 });
  assert.deepEqual(u.keptState('x'), u.keptState(undefined));
  assert.deepEqual(
    u.keptState({ checkedAt: '5', latest: 'v0.8.0', available: '0.8.0', page: page('v0.8.0'), failedAt: -3, extra: 1 }),
    { checkedAt: 5, latest: 'v0.8.0', available: '0.8.0', page: page('v0.8.0'), failedAt: 0 },
  );
  assert.deepEqual(u.keptState({ latest: 'soon', available: 'yes', page: 'https://evil.example/', checkedAt: NaN }), u.keptState(undefined));
});

test('shouldCheck: never when off; otherwise at most once a day, and an hour at the least after a failed ask', () => {
  assert.equal(u.shouldCheck({ on: false, checkedAt: 0 }, NOW), false);
  assert.equal(u.shouldCheck({}, NOW), false); // not said to be on
  assert.equal(u.shouldCheck(undefined, NOW), false);
  assert.equal(u.shouldCheck({ on: true, checkedAt: 0 }, NOW), true); // never asked
  assert.equal(u.shouldCheck({ on: true, checkedAt: NOW - 23 * HOUR }, NOW), false);
  assert.equal(u.shouldCheck({ on: true, checkedAt: NOW - 25 * HOUR }, NOW), true);
  assert.equal(u.shouldCheck({ on: true, checkedAt: 0, failedAt: NOW - 5 * 60000 }, NOW), false); // just failed
  assert.equal(u.shouldCheck({ on: true, checkedAt: 0, failedAt: NOW - 61 * 60000 }, NOW), true);
  assert.equal(u.shouldCheck({ on: true, checkedAt: NOW - 2 * HOUR, failedAt: NOW - 5 * 60000 }, NOW), false); // an answer less than a day old stands
});

test('afterAsk: an answer replaces what was kept; one that came to nothing keeps it and notes the time', () => {
  const answered = u.afterAsk({ checkedAt: 1, latest: '0.7.0', available: null, page: null, failedAt: 0 }, { answer: { version: '0.8.0', page: page('v0.8.0'), newer: true } }, NOW);
  assert.deepEqual(answered, { checkedAt: NOW, latest: '0.8.0', available: '0.8.0', page: page('v0.8.0'), failedAt: 0 });
  const same = u.afterAsk(answered, { answer: { version: '0.8.0', page: page('v0.8.0'), newer: false } }, NOW + 1000);
  assert.deepEqual(same, { checkedAt: NOW + 1000, latest: '0.8.0', available: null, page: null, failedAt: 0 }); // no longer said to be available
  const failed = u.afterAsk(same, { failed: 'status 403' }, NOW + 2000);
  assert.deepEqual(failed, { ...same, failedAt: 0 }); // the answer is a second old: still the one to go by
  const stale = { checkedAt: NOW - 2 * DAY, latest: '0.8.0', available: null, page: null, failedAt: 0 };
  assert.deepEqual(u.afterAsk(stale, { failed: 'offline' }, NOW), { ...stale, failedAt: NOW });
  assert.deepEqual(u.afterAsk(undefined, {}, NOW), { checkedAt: 0, latest: null, available: null, page: null, failedAt: NOW });
});

test('describeUpdate: what Settings is told, by what is kept', () => {
  const base = { on: true, current: '0.7.1', now: NOW };
  const none = u.describeUpdate(undefined, base);
  assert.equal(none.state, 'unchecked');
  assert.equal(none.page, null);
  const newer = u.afterAsk(undefined, { answer: { version: '0.8.0', page: page('v0.8.0'), newer: true } }, NOW - 60000);
  assert.deepEqual(u.describeUpdate(newer, base), { on: true, checking: false, state: 'available', available: '0.8.0', latest: '0.8.0', page: page('v0.8.0'), current: '0.7.1', checkedAt: NOW - 60000, failedAt: 0 });
  const latest = u.afterAsk(undefined, { answer: { version: '0.7.1', page: page('v0.7.1'), newer: false } }, NOW - 60000);
  assert.equal(u.describeUpdate(latest, base).state, 'current');
  assert.equal(u.describeUpdate(latest, base).page, null); // nothing to open
  const failed = { checkedAt: NOW - 2 * DAY, latest: '0.7.1', available: null, page: null, failedAt: NOW - 60000 };
  assert.equal(u.describeUpdate(failed, base).state, 'failed');
  assert.equal(u.describeUpdate(failed, base).latest, '0.7.1'); // what was last heard is still said
  assert.equal(u.describeUpdate(newer, { ...base, checking: true }).checking, true);
  assert.equal(u.describeUpdate(newer, { ...base, on: false }).on, false);
  assert.equal(u.describeUpdate(newer, { ...base, current: 'not a version' }).current, null);
});
