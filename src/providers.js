'use strict';
// The web mail services the app can show. Pure data and functions — no
// Electron — so `npm test` covers everything here.
//
// Which hosts belong to each service is the part that decides whether signing
// in works. Redirects to a host outside the provider policy are stopped. The lists
// for Outlook, Yahoo, AOL and Proton have not been confirmed against a real
// sign-in yet.
const { parseInboxCount, parseEmail, parseWebmailTitle, parseProtonTitle, parseMailTo, mailToComposeUrl } = require('./parsers');
const MARKS = require('./marks');

// ?to=..&subject=..&body=.. with whatever is present in the mailto: link.
function composeQuery(mailto) {
  const m = parseMailTo(mailto);
  if (!m) return null;
  const params = new URLSearchParams();
  for (const key of ['to', 'subject', 'body', 'cc', 'bcc']) if (m[key]) params.set(key, m[key]);
  return params.toString();
}

const OUTLOOK_MAIL = ['outlook.live.com', 'outlook.office.com', 'outlook.office365.com'];
const MICROSOFT_LOGIN = ['login.live.com', 'login.microsoftonline.com', 'login.microsoft.com'];
const PROTON_MAIL_HOSTS = ['mail.proton.me', 'mail.protonmail.com'];
// The consent hop every Yahoo and AOL sign-in goes through.
const YAHOO_LOGIN = (login) => [login, `api.${login}`, 'guce.yahoo.com', 'consent.yahoo.com'];

const GMAIL_ORIGIN = 'https://mail.google.com';
const gmailMailboxUrl = (slot = '0') => `${GMAIL_ORIGIN}/mail/u/${slot}/`;
const gmailStart = (slot = '0') => {
  const params = new URLSearchParams({ service: 'mail', continue: gmailMailboxUrl(slot) });
  return `https://accounts.google.com/ServiceLogin?${params}`;
};

function gmailMailbox(url) {
  try {
    const parsed = new URL(url);
    if (parsed.origin !== GMAIL_ORIGIN) return null;
    return /^\/mail\/u\/(\d+)(?:\/|$)/.exec(parsed.pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

function isGmailInbox(url) {
  if (gmailMailbox(url) === null) return false;
  const { pathname, hash, searchParams } = new URL(url);
  return /^\/mail\/u\/\d+\/?$/.test(pathname) && !searchParams.has('view') && (!hash || hash === '#inbox');
}

function outlookCompose(defaultHost) {
  return (mailto, host) => {
    const selectedHost = OUTLOOK_MAIL.includes(host) ? host : defaultHost;
    const prefix = selectedHost === OUTLOOK_MAIL[0] ? '/mail/0' : '/mail';
    const query = composeQuery(mailto);
    return query === null ? null : `https://${selectedHost}${prefix}/deeplink/compose?${query}`;
  };
}

const PROVIDERS = {
  gmail: {
    id: 'gmail',
    name: 'Gmail',
    color: '#ea4335',
    start: gmailStart(),
    startForMailbox: gmailStart,
    urlForMailbox: gmailMailboxUrl,
    mailboxFromUrl: gmailMailbox,
    isInboxUrl: isGmailInbox,
    mailHosts: ['mail.google.com'],
    hosts: ['mail.google.com', 'accounts.google.com'],
    // Not a page of the service, but part of signing in: a sign-out starts
    // here, on Google's main site, and comes straight back to the sign-in page
    // (seen 2026-12-07, asked without a session). Clicked, it stays inside.
    bridges: ['https://www.google.com/accounts/'],
    downloadSuffixes: ['googleusercontent.com'],
    // The one service that can be checked with its page closed: a feed that
    // accepts the account's own cookies. What makes auto-sleep possible.
    feed: { url: `${GMAIL_ORIGIN}/mail/feed/atom`, cookiesFor: GMAIL_ORIGIN },
    feedForMailbox: (slot) => slot === '0' ? `${GMAIL_ORIGIN}/mail/feed/atom` : `${gmailMailboxUrl(slot)}feed/atom`,
    avatar: true,
    // Where the pictures its Inbox page gives senders live: read off the page, and fetched without the account.
    senderPicture: 'https://lh3.googleusercontent.com',
    inbox: (title, url) => {
      if (!isGmailInbox(url)) return null;
      const count = parseInboxCount(title);
      return count === null ? null : { count, email: parseEmail(title) };
    },
    compose: (mailto, _host, slot) => mailToComposeUrl(mailto, slot),
  },
  outlook: {
    id: 'outlook',
    name: 'Outlook (personal)',
    short: 'Outlook',
    color: '#0f6cbd',
    start: 'https://outlook.live.com/mail/0/',
    mailHosts: OUTLOOK_MAIL,
    hosts: [...OUTLOOK_MAIL, ...MICROSOFT_LOGIN],
    inbox: parseWebmailTitle,
    compose: outlookCompose(OUTLOOK_MAIL[0]),
  },
  'outlook-work': {
    id: 'outlook-work',
    name: 'Outlook (work or school)',
    short: 'Outlook',
    color: '#0f6cbd',
    start: 'https://outlook.office.com/mail/',
    mailHosts: OUTLOOK_MAIL,
    hosts: [...OUTLOOK_MAIL, ...MICROSOFT_LOGIN],
    inbox: parseWebmailTitle,
    compose: outlookCompose(OUTLOOK_MAIL[1]),
  },
  yahoo: {
    id: 'yahoo',
    name: 'Yahoo Mail',
    color: '#6001d2',
    start: 'https://mail.yahoo.com/',
    mailHosts: ['mail.yahoo.com'],
    hosts: ['mail.yahoo.com', 'compose.mail.yahoo.com', ...YAHOO_LOGIN('login.yahoo.com')],
    inbox: parseWebmailTitle,
    compose: (mailto) => {
      const query = composeQuery(mailto);
      return query === null ? null : `https://compose.mail.yahoo.com/?${query}`;
    },
  },
  aol: {
    id: 'aol',
    name: 'AOL Mail',
    color: '#b58900',
    start: 'https://mail.aol.com/',
    mailHosts: ['mail.aol.com'],
    hosts: ['mail.aol.com', ...YAHOO_LOGIN('login.aol.com')],
    inbox: parseWebmailTitle, // AOL Mail runs on Yahoo's platform
  },
  proton: {
    id: 'proton',
    name: 'Proton Mail',
    color: '#6d4aff',
    start: 'https://mail.proton.me/',
    mailHosts: PROTON_MAIL_HOSTS,
    hosts: [...PROTON_MAIL_HOSTS, 'account.proton.me', 'account.protonmail.com'],
    // The one title format known from the service's own source rather than
    // from a signed-in page. Needs Proton's "Show unread count in favicon"
    // setting left off, or the count disappears from the title.
    inbox: parseProtonTitle,
    // Proton Mail takes an email link in its address: #mailto=<the link>, which
    // is what it registers as a browser's own mailto handler (useMailtoHash in
    // its source). Read from the source, not yet tried on a signed-in account.
    compose: (mailto, host) =>
      parseMailTo(mailto) ? `https://${PROTON_MAIL_HOSTS.includes(host) ? host : 'mail.proton.me'}/inbox/#mailto=${encodeURIComponent(mailto)}` : null,
    // Opening that link in a session that is signed out lands on the sign-in
    // page, so it may be opened before the app knows whether it is signed in.
    composeCold: true,
  },
};

// The mark shown on the badge of each account avatar: an outline for the
// services that have one, nothing for the others (they show their initial).
for (const provider of Object.values(PROVIDERS)) provider.mark = MARKS[provider.id] || null;

// The order of the "add an account" menu.
const PROVIDER_ORDER = ['gmail', 'outlook', 'outlook-work', 'yahoo', 'aol', 'proton'];

// What should happen when a page of `provider` is pointed at `url`:
//   'app'      stays in the app (the mail service and its sign-in flow)
//   'download' saved to Downloads without leaving the app (attachment and blob URLs)
//   'blank'    an empty popup target — let the page have its window
//   'mailto'   opens a compose window in the account the link was clicked in
//   'external' handed to the default browser
//   'blocked'  rejected
function webUrl(url) {
  try {
    const parsed = new URL(url);
    if (['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return parsed;
  } catch {
    // Invalid or unsupported URL.
  }
  return null;
}

function classifyUrl(url, provider = PROVIDERS.gmail) {
  const s = String(url || '');
  if (/^mailto:/i.test(s)) return 'mailto';
  if (/^blob:/i.test(s)) return 'download';
  if (!s || /^about:(blank|srcdoc)$/i.test(s)) return 'blank';
  const u = webUrl(s);
  if (!u) return 'blocked';
  const host = u.hostname.toLowerCase();
  const under = (suffix) => host === suffix || host.endsWith('.' + suffix);
  // testOrigin is the test lab's stand-in for https: one http origin, or several.
  const labOrigins = [].concat(provider.testOrigin || []);
  const trustedTransport = (u.protocol === 'https:' && !u.port) || labOrigins.includes(u.origin);
  if (trustedTransport && (provider.hosts || []).includes(host)) return 'app';
  if (trustedTransport && (provider.bridges || []).some((prefix) => u.href.startsWith(prefix))) return 'app';
  if (trustedTransport && (provider.downloadSuffixes || []).some(under)) return 'download';
  return 'external';
}

// Whether an address is one a service's account signs in through: a page on
// one of the hosts Minimail keeps, but not one its mail is on — or one of the
// bridges. Not the pages under /o/, where a service asks a person to let
// another one in: those belong to that other one.
function isSignInUrl(url, provider) {
  const u = webUrl(url);
  if (!u || /^\/o\//.test(u.pathname)) return false;
  if ((provider.bridges || []).some((prefix) => u.href.startsWith(prefix))) return true;
  const host = u.hostname.toLowerCase();
  return (provider.hosts || []).includes(host) && !provider.mailHosts.includes(host);
}

// Where one message of a feed is, to open it in its account's own page. An
// entry's id ends in the message's number, which the mail's own address writes
// in hexadecimal after "#inbox/": that address is made where the service has
// one for a mailbox. Failing that, the link the entry carries is taken when it
// is a page of the service's mail — never its feed, never another site.
// Neither: null, and a banner for it opens the account as it is.
function messageUrl(entry, provider, slot) {
  if (!entry || !provider) return null;
  const tail = /:([1-9]\d*)$/.exec(String(entry.id || ''));
  if (tail && typeof provider.urlForMailbox === 'function') {
    return { url: `${provider.urlForMailbox(slot)}#inbox/${BigInt(tail[1]).toString(16)}`, by: 'the entry’s id' };
  }
  const link = String(entry.link || '');
  const u = webUrl(link);
  if (u && provider.mailHosts.includes(u.hostname.toLowerCase()) && !/\/feed(?:\/|$)/i.test(u.pathname) && classifyUrl(link, provider) === 'app') {
    return { url: u.href, by: 'the feed’s own link' };
  }
  return null;
}

// Whether an account is signed out, from what the app has seen. Its feed
// refusing it says so outright, and so does a check of its page that ended on a
// sign-in page. So does its page being a sign-in page that stayed: main.js
// waits a moment before it counts, because a session that is still good can
// pass through the sign-in area on its way to the mail. Being offline, or a
// service that is down, says nothing.
function signedOut(rec) {
  return !!rec && (rec.feedState === 'signed out' || rec.checkPaused === true || rec.signInPage === true);
}

function hexToHsl(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, Math.round(l * 100)];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [Math.round(h * 60), Math.round(s * 100), Math.round(l * 100)];
}

// Background colour of an account's letter avatar. Accounts whose address is
// known get a colour derived from it; the others take their provider's colour,
// shaded apart so two Outlook accounts do not look identical.
function accountColor(label, providerId, siblingIndex) {
  if (/@/.test(label || '')) {
    let h = 0;
    for (const ch of label) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return `hsl(${h % 360} 45% 42%)`;
  }
  const [h, s, l] = hexToHsl(PROVIDERS[providerId]?.color || '#5f6368');
  const shades = [0, -12, 12, -20, 20, 28];
  return `hsl(${h} ${Math.max(s, 8)}% ${l + shades[siblingIndex % shades.length]}%)`;
}

module.exports = { PROVIDERS, PROVIDER_ORDER, classifyUrl, isSignInUrl, signedOut, messageUrl, webUrl, accountColor, composeQuery };
