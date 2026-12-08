'use strict';

// Which release of Minimail is the newest: the rules for asking GitHub, at
// most once a day, and for reading its answer. Pure. The request itself is
// made in main.js, and never from a test run.

const OWNER = 'austingregoryus';
const REPO = 'MINIMAIL';
// GitHub's public answer to "which is the newest release?". Asked without an
// account, which GitHub allows 60 times an hour from one address.
const RELEASES_URL = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;
// The only page an answer may point at: a release of this repository on GitHub.
const RELEASE_PAGE_PREFIX = `https://github.com/${OWNER}/${REPO}/releases/tag/`;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // asked at most once a day
const RETRY_AFTER_FAILURE_MS = 60 * 60 * 1000; // an ask that failed is not repeated before an hour has passed
const RELEASE_TIMEOUT_MS = 10000; // given up on after this long

// The numbers in a version: "v0.7.2" and "0.7.2" are both [0, 7, 2]. Anything
// else — words, a pre-release tag — is null, so that it is never mistaken for one.
function versionParts(version) {
  if (typeof version !== 'string') return null;
  const match = /^v?(\d+(?:\.\d+)*)$/.exec(version.trim());
  return match ? match[1].split('.').map(Number) : null;
}

// Whether `latest` names a newer release than `current`. A version that cannot
// be read is never held up as newer.
function isNewer(latest, current) {
  const a = versionParts(latest);
  const b = versionParts(current);
  if (!a || !b) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

// What GitHub's answer says, where it is an answer: the release's version and
// its page. Null where it is not one — a draft, a pre-release, a version that is
// not numbers, or a page other than that release's own on GitHub, which is the
// release's address followed by its tag and nothing more.
function readRelease(answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer) || answer.draft === true || answer.prerelease === true) return null;
  const tag = typeof answer.tag_name === 'string' ? answer.tag_name.trim() : '';
  const page = typeof answer.html_url === 'string' ? answer.html_url.trim() : '';
  if (!versionParts(tag) || page !== RELEASE_PAGE_PREFIX + tag) return null;
  return { version: tag.replace(/^v/, ''), page };
}

// How the question is asked: as the app itself, with no account of any kind,
// from nothing cached, and following no redirect.
function requestOptions(userAgent) {
  return {
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': userAgent },
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
  };
}

// What is kept about asking, from whatever was stored: each field as it should
// be, or blank.
function keptState(stored) {
  const s = stored && typeof stored === 'object' ? stored : {};
  const page = typeof s.page === 'string' && s.page.startsWith(RELEASE_PAGE_PREFIX) ? s.page : null;
  return {
    checkedAt: Number(s.checkedAt) > 0 ? Number(s.checkedAt) : 0, // when GitHub last answered; 0 = never
    latest: versionParts(s.latest) ? String(s.latest) : null, // the newest release, as GitHub last said
    available: versionParts(s.available) ? String(s.available) : null, // a release newer than this one, where there is
    page,
    failedAt: Number(s.failedAt) > 0 ? Number(s.failedAt) : 0, // when an ask last came to nothing; 0 = not since the last answer
  };
}

// Whether an answer is still fresh enough to go by: less than a day old.
const isFresh = (state, now) => state.checkedAt > 0 && now - state.checkedAt < CHECK_INTERVAL_MS;

// Whether the time has come to ask: not more than once a day, and an hour at
// the least after an ask that came to nothing. Off means never.
function shouldCheck({ on, checkedAt, failedAt } = {}, now) {
  if (on !== true) return false;
  const checked = Number(checkedAt) > 0 ? Number(checkedAt) : 0;
  const failed = Number(failedAt) > 0 ? Number(failedAt) : 0;
  if (checked && now - checked < CHECK_INTERVAL_MS) return false;
  if (failed && now - failed < RETRY_AFTER_FAILURE_MS) return false;
  return true;
}

// What is kept after an ask, from what was kept before. `outcome.answer` is
// what readRelease made of the answer, with `newer` set by isNewer; without
// one, the ask came to nothing, and what was kept is kept — an answer less than
// a day old still stands, so that is no failure as far as the next ask goes.
function afterAsk(stored, outcome, now) {
  const before = keptState(stored);
  if (outcome && outcome.answer) {
    const { version, page, newer } = outcome.answer;
    return { checkedAt: now, latest: version, available: newer ? version : null, page: newer ? page : null, failedAt: 0 };
  }
  return { ...before, failedAt: isFresh(before, now) ? 0 : now };
}

// What Settings and the icon's menu are told.
function describeUpdate(stored, { on, current, checking, now }) {
  const state = keptState(stored);
  const failed = state.failedAt > state.checkedAt;
  return {
    on: on === true,
    checking: checking === true,
    state: !state.checkedAt && !failed ? 'unchecked' : failed ? 'failed' : state.available ? 'available' : 'current',
    available: state.available,
    latest: state.latest,
    page: state.available ? state.page : null, // a page to open only while a newer release is said to be there
    current: versionParts(current) ? String(current) : null,
    checkedAt: state.checkedAt,
    failedAt: state.failedAt,
  };
}

module.exports = {
  OWNER,
  REPO,
  RELEASES_URL,
  RELEASE_PAGE_PREFIX,
  CHECK_INTERVAL_MS,
  RETRY_AFTER_FAILURE_MS,
  RELEASE_TIMEOUT_MS,
  versionParts,
  isNewer,
  readRelease,
  requestOptions,
  keptState,
  shouldCheck,
  afterAsk,
  describeUpdate,
};
