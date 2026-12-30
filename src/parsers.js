'use strict';
// Pure helpers with no Electron dependency, so they can be unit-tested with
// plain node (`npm test`). Everything here parses text that comes from Gmail
// or from web pages, i.e. untrusted input — none of it is ever executed.

// Gmail's title is "<location> (<unread>) - <account> - <product>" while a
// folder that has unread mail is open, "<location> - <account> - <product>"
// while that folder has none, and "<subject> - <account> - <product>" while a
// conversation is. Only an Inbox title carries the inbox count, and the number
// is grouped by locale ("216,447", "1 234", "1.234"). Returns null for every
// other title: "unknown", not "zero" — and 0 for an Inbox with nothing unread.
// The separator is required so a subject such as "Inbox (2) is full" is not
// mistaken for a count.
function parseInboxCount(title) {
  const counted = /^Inbox\s*\(([\d.,\s\u00a0\u202f]+)\)\s+[-\u2013\u2014]\s/.exec(title);
  if (counted) {
    const n = Number(counted[1].replace(/\D/g, ''));
    return Number.isSafeInteger(n) ? n : null;
  }
  return /^Inbox\s+[-\u2013\u2014]\s/.test(title) ? 0 : null;
}

// The account is the last "-"- or "|"-separated part that is exactly an email
// address, so subjects that happen to contain one are never mistaken for it.
// (Proton separates the parts of its title with " | ", the others with " - ".)
function parseEmail(title) {
  const parts = String(title).split(/\s+(?:[-\u2013\u2014]|\|)\s+/);
  for (let i = parts.length - 1; i >= 0; i--) {
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parts[i])) return parts[i].toLowerCase();
  }
  return null;
}

// Every other web mail app puts the unread count next to the word "Inbox" at
// the start of the title, in either order: "Inbox (3) - you@x.com - Outlook"
// or "(3) Inbox - Yahoo Mail". Returns null for any other title, and 0 for an
// Inbox with nothing unread. The exact wording of each provider has not been
// confirmed against a signed-in page — Proton has its own parser below.
function parseWebmailTitle(title) {
  const m = /^Inbox\s*\(([\d.,\s\u00a0\u202f]+)\)/.exec(title) || /^\(([\d.,\s\u00a0\u202f]+)\)\s*Inbox\b/.exec(title);
  const count = m ? Number(m[1].replace(/\D/g, '')) : /^Inbox\s+[-\u2013\u2014|]\s/.test(title) ? 0 : NaN;
  return Number.isSafeInteger(count) ? { count, email: parseEmail(title) } : null;
}

// Proton Mail, taken from its own source (useMailboxPageTitle.ts):
//   "(3) Inbox | you@proton.me | Proton Mail"
// The count is left out when nothing is unread — and also when Proton's "Show
// unread count in favicon" setting is on, which therefore has to stay off.
// Proton's title follows the folder being viewed, not whether a conversation
// is open, so the count keeps updating while you read.
function parseProtonTitle(title) {
  const m = /^(?:\(([\d.,]+)\)\s+)?Inbox\s+\|\s+.+?\|\s+Proton Mail$/.exec(title);
  if (!m) return null;
  const count = m[1] === undefined ? 0 : Number(m[1].replace(/\D/g, ''));
  return Number.isSafeInteger(count) ? { count, email: parseEmail(title) } : null;
}

function decodeXml(s) {
  if (!s) return '';
  const codePoint = (match, n) => {
    const cp = Number(n);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
  };
  return s
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => codePoint(m, parseInt(h, 16)))
    .replace(/&#(\d+);/g, codePoint)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

// Gmail's atom feed (https://mail.google.com/mail/feed/atom): newest unread
// inbox threads first, at most 20 of them, plus the total unread count.
// Returns null for anything that is not a Gmail feed (sign-in pages, errors).
function parseFeed(xml) {
  const count = Number((/<fullcount>(\d+)<\/fullcount>/.exec(xml) || [])[1]);
  if (!Number.isSafeInteger(count)) return null;
  const entries = [];
  const re = /<entry>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = re.exec(xml))) {
    const field = (tag) => {
      const f = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(m[1]);
      return f ? decodeXml(f[1]).trim() : '';
    };
    entries.push({ id: field('id'), sender: field('name'), email: field('email'), subject: field('title'), link: feedLink(m[1]) });
  }
  return { count, entries };
}

// Where an entry of a feed says its message is: the address of its alternate
// link, if it gives one (else of any link it carries).
function feedLink(entry) {
  const links = entry.match(/<link\b[^>]*>/gi) || [];
  const tag = links.find((one) => /\brel\s*=\s*["']alternate["']/i.test(one)) || links[0];
  const found = tag && /\bhref\s*=\s*["']([^"']*)["']/i.exec(tag);
  return found ? decodeXml(found[1]).trim() : '';
}

// Whether two addresses are the same page with another fragment: a page takes
// such a move inside itself, without loading again.
function samePage(a, b) {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.href !== y.href && x.origin === y.origin && x.pathname === y.pathname && x.search === y.search;
  } catch {
    return false;
  }
}

// Keep a bounded history because unread entries can leave the feed window and
// return. The feed and Inbox title count different things. Use the feed total
// only before an Inbox title is available and keep the last title value after.
const FEED_HISTORY_LIMIT = 1000;
function mergeFeed(state, feed, opts = {}) {
  const initialized = !!state.seenKeys;
  const seen = state.seenKeys || new Set();
  const fresh = [];
  for (const entry of feed.entries) {
    if (!entry.id) continue;
    if (initialized && !seen.has(entry.id)) fresh.push(entry);
    seen.delete(entry.id);
    seen.add(entry.id);
  }
  while (seen.size > FEED_HISTORY_LIMIT) seen.delete(seen.values().next().value);
  state.seenKeys = seen;
  state.feedCount = feed.count;
  if (state.titleCount === undefined) state.count = feed.count;
  return { fresh, retry: initialized && !fresh.length && opts.retries > 0 };
}

// Gmail rewrites outbound links as www.google.com/url?q=<real-url>. Returns
// the real destination, or the input unchanged if it is not such a redirect.
function unwrapGoogleRedirect(url) {
  try {
    const u = new URL(url);
    if ((u.hostname === 'www.google.com' || u.hostname === 'google.com') && u.pathname === '/url') {
      const target = u.searchParams.get('q') || u.searchParams.get('url');
      if (target && /^https?:\/\//i.test(target)) return target;
    }
  } catch {
    /* not a parseable URL — callers treat it as external, which is a no-op */
  }
  return url;
}

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])$/i;
const MAX_FILENAME = 150; // leaves room for the Downloads path and " (2)" suffixes

// Attachment names arrive from web pages: make them safe for the file system.
function sanitizeFilename(name) {
  let s = String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, ''); // Windows silently drops these, which collides names like "a.txt." with "a.txt"
  if (!s) return 'download';
  if (s.length > MAX_FILENAME) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 ? s.slice(dot).slice(0, 20) : '';
    s = s.slice(0, MAX_FILENAME - ext.length).trimEnd() + ext;
  }
  if (WINDOWS_RESERVED.test(s.split('.')[0].trimEnd())) s = '_' + s;
  return s;
}

// The parts of a mailto: link, decoded. Null if it is not a mailto: URL.
function parseMailTo(mailtoUrl) {
  try {
    const u = new URL(String(mailtoUrl));
    if (u.protocol !== 'mailto:') return null;
    const out = { to: '', subject: '', body: '', cc: '', bcc: '' };
    try {
      out.to = decodeURIComponent(u.pathname); // malformed percent-encoding: an empty recipient beats a bogus one
    } catch {
      /* leave empty */
    }
    const fields = new URLSearchParams(u.search.slice(1).replace(/\+/g, '%2B'));
    for (const [name, value] of fields) {
      const key = name.toLowerCase();
      if (key === 'to' && value) out.to = [out.to, value].filter(Boolean).join(',');
      else if (['subject', 'body', 'cc', 'bcc'].includes(key) && !out[key]) out[key] = value;
    }
    return out;
  } catch {
    return null;
  }
}

// mailto:a@b.com?subject=..&body=.. -> Gmail's compose URL. Gmail spells the
// subject parameter `su`.
function mailToComposeUrl(mailtoUrl, slot = '0') {
  const m = parseMailTo(mailtoUrl);
  if (!m) return null;
  const params = new URLSearchParams();
  const gmail = { to: m.to, su: m.subject, body: m.body, cc: m.cc, bcc: m.bcc };
  for (const key of Object.keys(gmail)) if (gmail[key]) params.set(key, gmail[key]);
  const mailbox = /^\d+$/.test(slot) ? slot : '0';
  return `https://mail.google.com/mail/u/${mailbox}/?view=cm&fs=1&tf=1&${params}`;
}

// Page titles are the only signal a web mail app gives for free, so outside
// Gmail new mail means "the Inbox count went up". Two things make a rise that
// is not new mail: a page still filling in after it loaded, and a count that
// dips and bounces back (a reconnect). This decides, from each count a title
// reports, whether mail has actually arrived.
const RISE_SETTLE_MS = 15000; // after a (re)load, rises are the page catching up
const RISE_HOLD_MS = 10000; // a drop only counts once it has lasted this long

function createRiseTracker(settleMs = RISE_SETTLE_MS, holdMs = RISE_HOLD_MS) {
  return { base: undefined, settleUntil: 0, dip: undefined, dipAt: 0, settleMs, holdMs };
}

// Feeds one Inbox count to a tracker. Returns how many new messages arrived
// with it, or 0 if the change was not an arrival.
function riseStep(state, count, now) {
  if (state.base === undefined) {
    state.base = count; // the first count after a load is a baseline, never "new mail"
    state.settleUntil = now + state.settleMs;
    return 0;
  }
  if (state.dip !== undefined && now - state.dipAt >= state.holdMs) {
    state.base = state.dip; // the drop was real: mail was read or archived
    state.dip = undefined;
  }
  if (state.dip !== undefined) {
    if (count < state.base) {
      if (count !== state.dip) {
        state.dip = count;
        state.dipAt = now;
      }
      return 0;
    }
    // Back up while the drop is still unconfirmed. Measured against the level
    // before the drop, so 5 → 0 → 7 is two new messages and 5 → 0 → 5 is none.
    const fresh = count > state.base ? count - state.base : 0;
    state.base = count;
    state.dip = undefined;
    return now < state.settleUntil ? 0 : fresh;
  }
  if (count === state.base) return 0;
  if (count < state.base) {
    state.dip = count;
    state.dipAt = now;
    return 0;
  }
  const fresh = count - state.base;
  state.base = count;
  return now < state.settleUntil ? 0 : fresh;
}

// A check-in (main.js, "dozing") loads a page out of sight, reads its title
// and closes it again, every few minutes. What the title last showed cannot
// simply be taken as the count, because a page reports no count — or zero —
// while it is still starting up (Proton Mail shows "Inbox | …" before
// "(1200) Inbox | …"). So, between the count before and the last one seen:
// - a rise is real: no page reports more than it has while loading;
// - a drop to a number above zero is real, for the same reason;
// - a drop to zero is real only once the page has finished loading and has
//   stayed at zero for CHECKIN_ZERO_HOLD_MS. Until then the old count stands,
//   so a slow page can never turn its own start-up into "1200 new messages"
//   at the next check.
// Returns the count to show and how many new messages arrived. `known` false
// means the account's count has never been read this session: the first
// reading is a baseline, never new mail. `heldMs` is how long the page has
// shown zero since it finished loading; `holdMs` is how long it has to, and
// exists so that tests can shorten it (main.js waits the same amount).
const CHECKIN_ZERO_HOLD_MS = 8000;

function settleCheckIn(previous, seen, { known = true, heldMs = 0, holdMs = CHECKIN_ZERO_HOLD_MS } = {}) {
  if (!known || seen === previous) return { count: seen, fresh: 0 };
  if (seen > previous) return { count: seen, fresh: seen - previous };
  if (seen > 0 || previous === 0) return { count: seen, fresh: 0 };
  return heldMs >= holdMs ? { count: 0, fresh: 0 } : { count: previous, fresh: 0 };
}

function formatCount(n) {
  return Number(n || 0).toLocaleString('en-US');
}

// What a new-mail event should do for an account. Each account has its own
// switches — `notify = { count, sound, banner }`, a missing one meaning "on" —
// and a global mute silences sound and pop-up for every account at once. The
// mute lasts until a moment in time, or until it is turned off.
const MUTE_UNTIL_TURNED_OFF = 8640000000000000; // the largest moment Date knows

function isMuted(mutedUntil, now = Date.now()) {
  return Number(mutedUntil) > now;
}

function notificationPlan(notify, mutedUntil, now = Date.now()) {
  if (isMuted(mutedUntil, now)) return { sound: false, banner: false, muted: true };
  const on = (key) => !notify || notify[key] !== false;
  return { sound: on('sound'), banner: on('banner'), muted: false };
}

// An account's three switches, each "on" unless it was saved as off. Accounts
// saved before the switches existed take their defaults from the two global
// switches that used to cover everything (absent in `legacy` means "on").
function withNotifyDefaults(notify, legacy = {}) {
  const saved = notify && typeof notify === 'object' ? notify : {};
  return {
    count: typeof saved.count === 'boolean' ? saved.count : legacy.showCounts !== false,
    sound: typeof saved.sound === 'boolean' ? saved.sound : true,
    banner: typeof saved.banner === 'boolean' ? saved.banner : legacy.notificationsEnabled !== false,
  };
}

// A sender's picture, as an Inbox page gives its address. Only what comes from
// the service's own picture host is taken — anything else in that place would
// be an address a message put there. A picture the host serves in a chosen
// size is asked for in one that stays sharp where a banner shows it larger.
// Returns null for anything else.
function senderPictureUrl(src, origin) {
  const s = String(src || '');
  if (typeof origin !== 'string' || !s.startsWith(`${origin}/`)) return null;
  try {
    const u = new URL(s);
    if (u.origin !== origin || u.username || u.password) return null;
  } catch {
    return null;
  }
  return s.replace(/=s\d+(-[a-z-]+)?(?=[?#]|$)/i, (_m, flags) => `=s128${flags || ''}`);
}

// An address as feeds and pages write it, reduced to what is compared. A feed
// may write it as "Name <address>", so only the address is taken.
function cleanAddress(address) {
  const s = String(address || '');
  const found = /[^\s<>@,;:"'()[\]]+@[^\s<>@,;:"'()[\]]+/.exec(s);
  return (found ? found[0] : s).trim().toLowerCase().replace(/[.,;:!?]+$/, '');
}

// Where to put the window, given where it was last and the work areas of the
// screens there are now. One saved on a screen that is no longer attached
// comes back on the nearest one, and one larger than any screen is cut to fit.
// Nothing usable saved is null: the caller then uses its own default.
function placeWindow(saved, workAreas) {
  const areas = (Array.isArray(workAreas) ? workAreas : []).filter((a) => a && a.width > 0 && a.height > 0);
  if (!saved || !areas.length || ![saved.x, saved.y, saved.width, saved.height].every((n) => Number.isFinite(n))) return null;
  const x2 = saved.x + saved.width;
  const y2 = saved.y + saved.height;
  const overlap = (a) => Math.max(0, Math.min(x2, a.x + a.width) - Math.max(saved.x, a.x)) * Math.max(0, Math.min(y2, a.y + a.height) - Math.max(saved.y, a.y));
  // Nearest, measured from the window's centre to the nearest point of the area.
  const cx = saved.x + saved.width / 2;
  const cy = saved.y + saved.height / 2;
  const distance = (a) => {
    const dx = Math.max(a.x - cx, cx - (a.x + a.width), 0);
    const dy = Math.max(a.y - cy, cy - (a.y + a.height), 0);
    return dx * dx + dy * dy;
  };
  const area = areas.reduce((best, a) => (overlap(a) > overlap(best) || (overlap(a) === overlap(best) && distance(a) < distance(best)) ? a : best), areas[0]);
  const width = Math.min(saved.width, area.width);
  const height = Math.min(saved.height, area.height);
  return {
    x: Math.min(Math.max(saved.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(saved.y, area.y), area.y + area.height - height),
    width,
    height,
    maximized: saved.maximized === true,
  };
}

// Zoom as a browser offers it: fixed steps rather than a multiple of whatever
// is showing, so the same presses always land on the same sizes and 100% is a
// step of its own. A size that is not a step (one set by something else) goes
// to the next step beyond it.
const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5];
function zoomStep(factor, direction) {
  const now = Number(factor) > 0 ? Number(factor) : 1;
  if (direction === 'in') return ZOOM_STEPS.find((step) => step > now) || ZOOM_STEPS[ZOOM_STEPS.length - 1];
  if (direction === 'out') return [...ZOOM_STEPS].reverse().find((step) => step < now) || ZOOM_STEPS[0];
  return now;
}

// With what Windows is told to start Minimail at login: only whether to start
// it out of sight, which needs the window to be closable without an end to
// Minimail.
function loginItemArgs(prefs) {
  return prefs && prefs.startHidden === true && prefs.closeToTray === true ? ['--hidden'] : [];
}

// What Linux desktops read at login to start Minimail: a file in
// ~/.config/autostart, written to the freedesktop.org Desktop Entry spec.
// An argument with a space or another reserved character is put in double
// quotes, with " ` $ and \ escaped inside them; a backslash is then escaped
// once more, as every string value in the file is, and a % is doubled so it is
// not read as a field code.
function autostartEntry({ exec, args = [], name = 'Minimail' }) {
  const word = (value) => {
    let text = String(value).replace(/[\r\n]/g, ' ');
    if (/[\s"'\\><~|&;$*?#()`]/.test(text) || text === '') text = `"${text.replace(/(["`$\\])/g, '\\$1')}"`;
    return text.replace(/\\/g, '\\\\').replace(/%/g, '%%');
  };
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${String(name).replace(/[\r\n]/g, ' ')}`,
    `Exec=${[exec, ...args].map(word).join(' ')}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

// What an account may be called, from whatever was typed: one line of at most
// 40 characters, or nothing. The address it is reached by is kept apart, and
// never changed by this.
function cleanName(value) {
  if (typeof value !== 'string') return '';
  return Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, 40).join('');
}

// The colour an account was given: "#rrggbb" in lower case, or null for none.
function cleanColor(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
}

// Formatted recipient list from a mailto: URL (pathname + ?to= query param).
function mailToRecipients(mailtoUrl) {
  const m = parseMailTo(mailtoUrl);
  if (!m || !m.to) return '';
  return m.to.split(',').map((s) => s.trim()).filter(Boolean).join(', ');
}

// Reorder an account list by moving `id` one step up (-1) or down (+1).
// Returns a new array, or null if the move is invalid or already at the edge.
function reorderAccounts(accounts, id, direction) {
  if (!Array.isArray(accounts) || (direction !== 'up' && direction !== 'down')) return null;
  const from = accounts.findIndex((a) => a && a.id === id);
  if (from < 0) return null;
  const to = from + (direction === 'up' ? -1 : 1);
  if (to < 0 || to >= accounts.length) return null;
  const next = accounts.slice();
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

// Idle auto-sleep delay in minutes: one of the offered choices, else the default.
const SLEEP_MINUTES_CHOICES = [5, 10, 30];
const DEFAULT_SLEEP_MINUTES = 10;
function cleanSleepMinutes(value) {
  const n = Number(value);
  return SLEEP_MINUTES_CHOICES.includes(n) ? n : DEFAULT_SLEEP_MINUTES;
}

// An address as the activity list may show it: that list is pasted into bug
// reports. Which site and page it was is what tells a misrouted link from a
// good one; what a link carries — a reset token, a search, who a mail is to —
// is left out, and a mark stands where it was.
const LINK_GAP = '\u2026';
const LINK_NAMES = 12; // query names shown at most
const looksPrivate = (part) => part.length >= 20 || /@|%40/i.test(part) || (part.length >= 10 && /\d/.test(part) && /[a-z]/i.test(part));
function linkQuery(query) {
  if (!query) return '';
  const parts = query.split('&').filter(Boolean);
  const names = parts.slice(0, LINK_NAMES).map((part) => {
    const at = part.indexOf('=');
    const name = at < 0 ? '' : part.slice(0, at); // with no "=", the whole part may be the secret
    return name && !looksPrivate(name) ? `${name}=${LINK_GAP}` : LINK_GAP;
  });
  if (parts.length > LINK_NAMES) names.push(LINK_GAP);
  return '?' + names.join('&');
}
function describeLink(raw) {
  const text = String(raw || '');
  if (!text) return '(no address)';
  if (/^about:blank$/i.test(text)) return 'about:blank';
  let url;
  try {
    url = new URL(text);
  } catch {
    return '(not an address)';
  }
  if (url.protocol === 'mailto:') return `mailto:${LINK_GAP}${linkQuery(url.search.slice(1))}`;
  if (url.protocol === 'blob:') return `blob:${/^https?:/.test(url.origin) ? url.origin : ''}/${LINK_GAP}`;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return url.protocol + LINK_GAP;
  const route = url.pathname.split('/').map((part) => (looksPrivate(part) ? LINK_GAP : part)).join('/');
  // Gmail keeps its place in the fragment, searches included; only the names after a "?" in it are told.
  const inner = url.hash.indexOf('?');
  const hash = url.hash ? '#' + LINK_GAP + (inner < 0 ? '' : linkQuery(url.hash.slice(inner + 1))) : '';
  return url.origin + route + linkQuery(url.search.slice(1)) + hash;
}

module.exports = {
  describeLink,
  parseInboxCount,
  parseEmail,
  parseWebmailTitle,
  parseProtonTitle,
  parseFeed,
  mergeFeed,
  unwrapGoogleRedirect,
  sanitizeFilename,
  parseMailTo,
  mailToComposeUrl,
  mailToRecipients,
  createRiseTracker,
  riseStep,
  RISE_SETTLE_MS,
  RISE_HOLD_MS,
  settleCheckIn,
  CHECKIN_ZERO_HOLD_MS,
  formatCount,
  MUTE_UNTIL_TURNED_OFF,
  isMuted,
  notificationPlan,
  withNotifyDefaults,
  senderPictureUrl,
  cleanAddress,
  placeWindow,
  zoomStep,
  ZOOM_STEPS,
  samePage,
  loginItemArgs,
  autostartEntry,
  cleanName,
  cleanColor,
  reorderAccounts,
  SLEEP_MINUTES_CHOICES,
  DEFAULT_SLEEP_MINUTES,
  cleanSleepMinutes,
};
