'use strict';
// Minimail — one window for all your web mail.
//
// A shell window (title bar + account sidebar) hosts a WebContentsView per
// account, each in its own `persist:` session partition, showing that
// account's mail service as-is. No preload is injected into mail pages.
// What differs between services lives in src/providers.js: where to start,
// which hosts stay in the app, how to read the unread count from the page
// title, and — for Gmail only — a feed that works with the page closed.

const { app, BrowserWindow, WebContentsView, session, shell, ipcMain, Menu, net, Notification, nativeImage, clipboard, dialog, screen, Tray, powerMonitor } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { badgeImage, dotImage, trayImage } = require('./badge');
const { envelopeGlyph } = require('./glyph');
const { parseEmail, parseFeed, mergeFeed, unwrapGoogleRedirect, sanitizeFilename, formatCount, createRiseTracker, riseStep, settleCheckIn, CHECKIN_ZERO_HOLD_MS, MUTE_UNTIL_TURNED_OFF, isMuted, notificationPlan, withNotifyDefaults, senderPictureUrl, cleanAddress, placeWindow, zoomStep, samePage, loginItemArgs, autostartEntry, cleanName, cleanColor, mailToRecipients, reorderAccounts, SLEEP_MINUTES_CHOICES, DEFAULT_SLEEP_MINUTES, cleanSleepMinutes, describeLink } = require('./parsers');
const { PROVIDERS, PROVIDER_ORDER, classifyUrl, isSignInUrl, signedOut, messageUrl, webUrl, accountColor } = require('./providers');
const { mailClientEntries, CLIENT_KEY } = require('./mailclient');
const { RELEASES_URL, isNewer, readRelease, requestOptions, keptState, shouldCheck, afterAsk, describeUpdate } = require('./updatecheck');

const DIAGNOSTIC = ['--autotest', '--shot', '--experiment', '--online', '--probe', '--bench', '--leave'].find((flag) => process.argv.includes(flag));
// Started by Windows at login with the window done away with (see loginItemArgs).
const START_HIDDEN = process.argv.includes('--hidden');
const IS_MAC = process.platform === 'darwin';
if (DIAGNOSTIC && app.isPackaged) process.exit(2);

// The profile holds sign-ins, cookies and settings. Releases up to 0.3 were
// called "Gmail Lite" and kept it in `gmail-lite`: move it along on the first
// start, so nobody has to sign in again.
let dataDir = path.join(app.getPath('appData'), 'minimail');
const legacyDataDir = path.join(app.getPath('appData'), 'gmail-lite');
if (!DIAGNOSTIC) {
  try {
    if (!fs.existsSync(dataDir) && fs.existsSync(legacyDataDir)) fs.renameSync(legacyDataDir, dataDir);
  } catch (err) {
    console.log('[settings] could not move the old profile folder:', String(err));
  }
  if (!fs.existsSync(dataDir) && fs.existsSync(legacyDataDir)) dataDir = legacyDataDir; // the move failed: keep using the old one
}
if (DIAGNOSTIC === '--bench' || DIAGNOSTIC === '--probe') {
  const profileVar = DIAGNOSTIC === '--bench' ? 'MINIMAIL_BENCH_PROFILE' : 'MINIMAIL_PROBE_PROFILE';
  const copy = process.env[profileVar];
  if (process.env.MINIMAIL_ALLOW_ACCOUNT_PAGES !== '1' || !copy || !isProfileCopy(copy, [dataDir, legacyDataDir])) {
    console.log(`Set MINIMAIL_ALLOW_ACCOUNT_PAGES=1 and ${profileVar} to a separate copy of the profile.`);
    process.exit(2);
  }
  dataDir = fs.realpathSync.native(copy);
}
app.setPath('userData', dataDir);

function isProfileCopy(copy, liveProfiles) {
  const canonical = (dir) => {
    const real = fs.realpathSync.native(dir);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  try {
    const copyDir = canonical(copy);
    if (!fs.statSync(copyDir).isDirectory()) return false;
    return liveProfiles.filter((dir) => fs.existsSync(dir)).every((dir) => canonical(dir) !== copyDir);
  } catch {
    return false;
  }
}

// Chromium switches for the measurement rig, so one setting can be tried per
// run without a code change: MINIMAIL_BENCH_SWITCHES="disable-features=A,B js-flags=--x".
if (DIAGNOSTIC === '--bench' && process.env.MINIMAIL_BENCH_SWITCHES) {
  for (const item of process.env.MINIMAIL_BENCH_SWITCHES.split(/\s+/).filter(Boolean)) {
    const eq = item.indexOf('=');
    const name = eq < 0 ? item : item.slice(0, eq);
    const value = eq < 0 ? '' : item.slice(eq + 1);
    const current = app.commandLine.getSwitchValue(name);
    app.commandLine.appendSwitch(name, current && /features$/.test(name) ? `${current},${value}` : value);
  }
}

if (DIAGNOSTIC && DIAGNOSTIC !== '--probe' && DIAGNOSTIC !== '--bench') {
  // Diagnostics run in their own profile so they never touch the real one.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `minimail${DIAGNOSTIC.slice(1)}-`));
  if (DIAGNOSTIC === '--shot' && process.env.SHOT !== 'welcome') { // SHOT=welcome renders the first-run screen instead
    const fixture = process.env.SHOT_SETTINGS || path.join(__dirname, '..', 'scripts', 'demo-settings.json');
    fs.copyFileSync(fixture, path.join(dir, 'settings.json'));
  }
  app.setPath('userData', dir);
}

const APP_NAME = 'Minimail';
// An unpackaged run (npm start, the test harness) is Electron itself, logo and
// all. It gets its own identity so the taskbar never files that logo away under
// the installed app's name — which is what leaves the installed app showing it.
const APP_ID = app.isPackaged ? 'io.github.minimail' : 'io.github.minimail.dev';
const DEBUG = !app.isPackaged || !!process.env.MINIMAIL_DEBUG;
const SIDEBAR_W = 56;
const COLLAPSED_W = 16; // thin strip that stays clickable when the sidebar is hidden
const TITLEBAR_H = 40;
const SETTINGS_W = 800; // the Settings window: its section pane on the left, the section beside it
const SETTINGS_H = 640;
const PREFETCH_DELAY_MS = 3000;
// An account nobody has looked at for this long is unloaded (auto-sleep).
const sleepDelay = () => Number(process.env.MINIMAIL_SLEEP_MS) || cleanSleepMinutes(settings.sleepMinutes) * 60 * 1000;
// A service that can only be checked while its page is open, and is set to
// unload anyway ("dozing"), reloads out of sight this often to look for mail.
const dozeDelay = () => Number(process.env.MINIMAIL_DOZE_MS) || 5 * 60 * 1000;
const CHECK_FIRST_MS = 2000; // …except for one whose count has never been read: that one is checked straight away
const AWAY_RECHECK_MS = 60000; // when the showing account could not be unloaded (something in progress), look again this soon
// A page loaded out of sight is believed once its count has held this long,
// after the page finished loading: pages report no count, or zero, while
// starting up. A count of zero has to hold longer still (CHECKIN_ZERO_HOLD_MS).
const settleDelay = () => Number(process.env.MINIMAIL_SETTLE_MS) || 2500;
const zeroHold = () => Number(process.env.MINIMAIL_ZERO_MS) || CHECKIN_ZERO_HOLD_MS;
const checkInLimit = () => Number(process.env.MINIMAIL_CHECKIN_MS) || 45000; // whatever happens, a check ends
// Gmail's feed is polled this often, page open or not: it is what keeps counts
// current when no Inbox is showing and what new-mail notifications come from.
const pollInterval = () => Number(process.env.MINIMAIL_POLL_MS) || 60 * 1000;
// How long a page of an account's sign-in area has to stay after it loaded
// before the account counts as signed out.
const signInSettleDelay = () => Number(process.env.MINIMAIL_SIGNIN_MS) || 4000;
const FEED_RETRY_MS = 10000; // when the title saw new mail that the feed has not listed yet

// Errors and a few app-level events also go to logs/main.log in the profile,
// so a crash or a failure can be looked at after the fact. Nothing about mail,
// links or addresses is written there: those stay in the in-memory activity list.
const LOG_MAX_BYTES = 512 * 1024; // past this, main.log becomes main.old.log and a new one starts
let logFile = null;
function writeLog(line) {
  try {
    if (!logFile) {
      logFile = path.join(app.getPath('userData'), 'logs', 'main.log');
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
    }
    try {
      if (fs.statSync(logFile).size > LOG_MAX_BYTES) fs.renameSync(logFile, logFile.replace(/\.log$/, '.old.log'));
    } catch {
      // no log yet
    }
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // a log that cannot be written must never take the app down with it
  }
}

const log = (...args) => {
  console.log(...args);
  writeLog(args.map((a) => String(a)).join(' '));
};
const errorText = (err) => String((err && err.stack) || err).slice(0, 2000);
process.on('uncaughtException', (err) => log('[error] uncaught exception:', errorText(err)));
process.on('unhandledRejection', (reason) => log('[error] unhandled rejection:', errorText(reason)));
const debug = (...args) => {
  if (DEBUG) console.log(...args);
};

// The last few hundred link and download steps, in memory only — nothing is
// written to disk. Settings can copy them, for when a link or a download does
// not behave and there is no other way to see what the page actually did.
// They end up in bug reports, so an address only goes in through describeLink().
const ACTIVITY_LINES = 300;
const activity = [];
function trace(kind, ...parts) {
  const line = `${new Date().toTimeString().slice(0, 8)} ${kind} ${parts.map((p) => String(p).slice(0, 400)).join(' ')}`;
  if (DEBUG) console.log(line);
  if (activity.length >= ACTIVITY_LINES) activity.shift();
  activity.push(line);
}

let win = null;
let settingsWin = null;
let pickerWin = null; // "Send email from" — which account a mailto: link should open
let lastDownload = null; // consumed by the shell on startup, so early downloads never lose their toast
// accountId -> { view|null, count, titleCount, email, seenKeys, rise, host, signedIn, loading,
//                sleepTimer, pollTimer, polling, repoll, lastCrash }
const views = new Map();
const downloadShells = new Set(); // hidden popup windows whose only job is to start a download
const reservedPaths = new Set(); // save paths handed out for downloads still in flight

// Notifications, sounds, "open in the browser" and menus go through seams, so
// the offline test harness can record them instead of putting anything on the
// user's screen or making a sound.
let notifier = (id, title, body, icon, { silent, open }) => {
  if (!Notification.isSupported()) return null;
  // Unless silent, the banner carries Windows' own notification sound.
  const toast = new Notification({ title, body, icon, silent });
  toast.on('click', () => bannerOpened(id, open));
  toast.on('failed', (_e, error) => debug('[toast] failed:', error));
  toast.show();
  return toast;
};

// A banner was clicked: the account is brought in front, and where the banner
// knows which message it was about, that message is opened (see messageUrl).
function bannerOpened(id, open) {
  focusApp(id);
  if (!open) return;
  trace('banner', 'open', open.by);
  openMessage(id, open.url);
}

// The message a banner announced, in the account's own page. Where only the
// fragment of the address differs, the page takes it as a move inside itself
// and does not load again. Otherwise the address is loaded — in a page of its
// own first if the account's was closed (see showInAccount).
function openMessage(id, url) {
  const rec = views.get(id);
  if (!rec || removingAccounts.has(id) || classifyUrl(url, providerOf(id)) !== 'app') return;
  const wc = rec.view && !rec.checking ? rec.view.webContents : null;
  if (wc && !wc.isDestroyed() && samePage(wc.getURL(), url)) wc.loadURL(url).catch(() => {});
  else showInAccount(id, url);
  if (settings.activeId !== id) switchTo(id);
}

// A banner is kept so that it can be taken back once its mail has been read
// (see settleBanners). Only the last few are; the rest are for Windows to keep.
const BANNERS_KEPT = 5;
function keepBanner(id, entries, toast) {
  const rec = views.get(id);
  if (!rec || !toast || !entries || !entries.length) return;
  rec.banners.push({ keys: entries.map((entry) => entry.id), toast });
  if (rec.banners.length > BANNERS_KEPT) rec.banners.splice(0, rec.banners.length - BANNERS_KEPT);
}

// Once every message a banner announced has left the feed — read, archived or
// moved on — the banner is taken out of the notification centre, at the poll
// that saw it. A banner with no messages of its own (a count that rose) is
// left to Windows.
function settleBanners(id, present) {
  const rec = views.get(id);
  if (!rec || !rec.banners.length) return;
  const kept = [];
  for (const banner of rec.banners) {
    if (banner.keys.some((key) => present.has(key))) kept.push(banner);
    else {
      trace('banner', 'close', 'its mail has been read');
      try {
        banner.toast?.close?.();
      } catch (err) {
        debug('[toast] could not be closed:', String(err));
      }
    }
  }
  rec.banners = kept;
}
let playSound = () => {
  // Sound without a pop-up: the shell plays a short chime of its own.
  if (win && !win.isDestroyed()) win.webContents.send('shell:sound');
};
let openInBrowser = (url, options) =>
  shell.openExternal(url, options).catch((err) => {
    debug('[link] could not be opened');
    trace('browser', 'could not open', String(err).slice(0, 160));
  });

const settingsPath = path.join(app.getPath('userData'), 'settings.json');
const backupPath = settingsPath.replace(/\.json$/, '.bak.json');
let settings = {
  accounts: [],
  activeId: null,
  sidebarCollapsed: false,
  prefetchAccounts: true,
  showBadge: true,
  sleepAccounts: true,
  sleepMinutes: DEFAULT_SLEEP_MINUTES,
  sleepWhenAway: false, // also unload the account being shown, once the window has been out of sight for a while (Gmail only)
  dozeOthers: false, // also unload services that have no feed, and reload them out of sight now and then to check
  launchOnStartup: false,
  composeFrom: null, // the account mailto: links from outside the app open in, instead of asking; null = ask
  mutedUntil: 0, // when the global mute ends (ms); MUTE_UNTIL_TURNED_OFF for "until I turn it back on"; 0 = not muted
  winBounds: null, // { x, y, width, height, maximized }: where the window last was; null = it has not been placed yet
  closeToTray: false, // closing the window only hides it, and Minimail goes on checking for mail (see createTray)
  startHidden: false, // started by Windows at login, it is only an icon next to the clock; needs closeToTray
  checkUpdates: true, // ask GitHub once a day which release is the newest (see askForRelease)
  update: { checkedAt: 0, latest: null, available: null, page: null, failedAt: 0 }, // what the last ask found
};

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function loadSettings() {
  // The backup exists for exactly this: fall back to it if the main file is unreadable.
  const main = readJson(settingsPath);
  const stored = main || readJson(backupPath);
  if (!stored) return;
  if (!main) log('[settings] settings.json is unreadable — using the backup copy');
  settings.accounts = Array.isArray(stored.accounts) ? stored.accounts.filter((a) => a && typeof a.id === 'string') : [];
  for (const key of Object.keys(stored)) if (key !== 'accounts') settings[key] = stored[key];
  for (const acct of settings.accounts) {
    if (acct.avatar && acct.avatarSize !== 128) acct.avatarRefreshPending = true; // cached at the old, blurrier size: fetch a better one, keeping this until it arrives
    // Each account's own notification switches. Accounts saved before these
    // existed take their defaults from the global switches that used to cover them.
    acct.notify = withNotifyDefaults(acct.notify, settings);
  }
  delete settings.showCounts; // now each account's "count" switch
  delete settings.notificationsEnabled; // now each account's "banner" switch
  if (typeof settings.mutedUntil !== 'number' || !Number.isFinite(settings.mutedUntil)) settings.mutedUntil = 0;
  settings.sleepMinutes = cleanSleepMinutes(settings.sleepMinutes);
}

let pendingSaveTimer = null;
function scheduleSaveSettings() {
  clearTimeout(pendingSaveTimer);
  pendingSaveTimer = setTimeout(saveSettings, 800);
  pendingSaveTimer.unref?.();
}

function saveSettings() {
  clearTimeout(pendingSaveTimer);
  pendingSaveTimer = null;
  try {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    // Write-then-rename so an interrupted save can never leave a half-written file.
    const tmp = settingsPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
    try {
      fs.copyFileSync(settingsPath, backupPath);
    } catch {
      /* first save has nothing to back up */
    }
    fs.renameSync(tmp, settingsPath);
  } catch (err) {
    log('[settings] could not save:', String(err));
  }
}

function publicPrefs() {
  const { showBadge, prefetchAccounts, sleepAccounts, sleepWhenAway, dozeOthers, sidebarCollapsed, launchOnStartup, closeToTray, startHidden } = settings;
  return {
    showBadge,
    prefetchAccounts,
    sleepAccounts,
    sleepMinutes: cleanSleepMinutes(settings.sleepMinutes),
    sleepWhenAway,
    dozeOthers,
    sidebarCollapsed,
    launchOnStartup,
    closeToTray,
    startHidden,
    checkUpdates: settings.checkUpdates !== false,
    update: releaseSummary(),
    composeFrom: accountRecord(settings.composeFrom) ? settings.composeFrom : null, // an account that was removed is not a choice
    mutedUntil: isMuted(settings.mutedUntil) ? Number(settings.mutedUntil) : 0, // 0 = not muted
  };
}

function accountRecord(id) {
  return settings.accounts.find((a) => a.id === id);
}

function providerOf(id) {
  const acct = accountRecord(id);
  return PROVIDERS[acct && acct.provider] || PROVIDERS.gmail;
}

function accountsPayload() {
  const siblings = new Map(); // provider -> colourless accounts seen so far, so they can be told apart
  return settings.accounts.map((a) => {
    const rec = views.get(a.id);
    const provider = providerOf(a.id);
    const named = /@/.test(a.label || '');
    const index = named ? 0 : siblings.get(provider.id) || 0;
    if (!named) siblings.set(provider.id, index + 1);
    return {
      id: a.id,
      label: a.label,
      name: cleanName(a.name) || null, // what the user calls it, where they have given a name; the address stays the label
      ring: cleanColor(a.color), // the colour it wears round its avatar, where one was chosen; null = none
      avatar: a.avatar || null,
      color: accountColor(a.label, provider.id, index),
      provider: provider.id,
      providerName: provider.short || provider.name,
      providerColor: provider.color,
      mark: provider.mark || null, // outline drawn on the badge; null = show the service's initial
      count: rec ? rec.count : 0,
      countStale: !!rec && rec.countStale,
      loadFailed: !!rec && rec.loadFailed,
      showCount: !a.notify || a.notify.count !== false, // this account's "unread count" switch
      notify: a.notify || null, // { count, sound, banner } for the Settings window
      active: a.id === settings.activeId,
      signedOut: named && signedOut(rec), // it has signed in before, and its session is gone (see signedOut)
      // No page of its own right now: unloaded by auto-sleep, or never loaded
      // (prefetch off). A page that is only being read out of sight counts as
      // unloaded too: it is gone in a moment.
      asleep: !!rec && (!rec.view || rec.checking) && !rec.previewLoaded,
      loading: !!rec && rec.loading && !rec.checking,
    };
  });
}

const lastPushedState = new WeakMap();
function pushAccounts() {
  const payload = { accounts: accountsPayload(), prefs: publicPrefs() };
  const serialized = JSON.stringify(payload);
  for (const w of [win, settingsWin]) {
    if (!w || w.isDestroyed()) continue;
    if (lastPushedState.get(w.webContents) === serialized) continue;
    lastPushedState.set(w.webContents, serialized);
    w.webContents.send('state:changed', payload);
  }
  if (process.platform === 'linux' || IS_MAC) refreshTrayMenu(); // set ahead of time there, and it lists the accounts by name
}

// What all the accounts have unread between them, and whether any of it is a last known count.
function unreadTotal() {
  const recs = [...views.values()];
  return { total: recs.reduce((sum, r) => sum + r.count, 0), stale: recs.some((r) => r.countStale) };
}

let lastWinTitleKey = null;
let lastWinBadgeKey = null;
function updateBadge() {
  updateTray();
  if (!win || win.isDestroyed()) return;
  const { total, stale } = unreadTotal();
  const titleKey = `${total}|${stale}`;
  if (titleKey !== lastWinTitleKey) {
    lastWinTitleKey = titleKey;
    win.setTitle(total ? `${APP_NAME} (${stale ? '~' : ''}${formatCount(total)})` : APP_NAME);
  }
  const shown = settings.showBadge === false ? 0 : total;
  const badgeKey = `${shown}|${total}|${stale}`;
  if (badgeKey !== lastWinBadgeKey) {
    lastWinBadgeKey = badgeKey;
    if (process.platform === 'win32') win.setOverlayIcon(badgeImage(shown), `${formatCount(total)} unread${stale ? ' (includes last known counts)' : ''}`);
    else app.setBadgeCount(shown); // macOS's dock; on Linux, launchers that show a count (Unity, KDE), and nothing elsewhere
  }
}

// ---------------------------------------------------------------------------
// Sessions and downloads
// ---------------------------------------------------------------------------

const configuredSessions = new Set();
const sessionToAccount = new WeakMap();
const removingAccounts = new Set();

function permittedOrigin(id, wc, url, isMainFrame) {
  if (!isMainFrame || !wc || wc.isDestroyed() || removingAccounts.has(id) || isCheckPage(wc)) return null;
  const origin = webUrl(url)?.origin;
  const provider = providerOf(id);
  return origin && webUrl(wc.getURL())?.origin === origin && classifyUrl(origin, provider) === 'app' &&
    provider.mailHosts.includes(hostOf(origin)) ? origin : null;
}

function sessionFor(id) {
  const ses = session.fromPartition('persist:' + id);
  sessionToAccount.set(ses, id);
  if (configuredSessions.has(ses)) return ses; // configure each session exactly once
  configuredSessions.add(ses);
  // Present as plain Chrome: mail services balk at the Electron UA token.
  ses.setUserAgent(app.userAgentFallback.replace(/ Electron\/[\d.]+/i, ''));
  // Web mail's own notifications can't focus the app or switch account on
  // click, so new-mail toasts come from us instead. Deny the permission so
  // pages never fire duplicates.
  const allowed = ['fullscreen', 'clipboard-sanitized-write'];
  const mediaGrants = new Map();
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    const origin = permittedOrigin(id, wc, requestingOrigin, details.isMainFrame);
    if (!origin) return false;
    if (permission === 'media') return mediaGrants.get(origin)?.has(details.mediaType) === true;
    return allowed.includes(permission);
  });
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const requestUrl = details.requestingUrl || details.securityOrigin;
    const origin = permittedOrigin(id, wc, requestUrl, details.isMainFrame);
    if (!origin || permission !== 'media') return callback(!!origin && allowed.includes(permission));
    const devices = details.mediaTypes || [];
    if (!devices.length || devices.some((type) => type !== 'audio' && type !== 'video')) return callback(false);
    const granted = mediaGrants.get(origin) || new Set();
    if (devices.every((type) => granted.has(type))) return callback(true);
    const owner = BrowserWindow.fromWebContents(wc) || (settings.activeId === id ? win : null);
    if (!owner || owner.isDestroyed() || !owner.isVisible()) return callback(false);
    dialog.showMessageBox(owner, {
      type: 'question', buttons: ['Block', 'Allow'], defaultId: 0, cancelId: 0,
      message: `Allow ${origin} to use your ${devices.map((type) => type === 'audio' ? 'microphone' : 'camera').join(' and ')}?`,
      detail: 'This approval lasts until Minimail closes.',
    }).then(({ response }) => {
      const approved = response === 1 && permittedOrigin(id, wc, requestUrl, details.isMainFrame) === origin;
      if (approved) {
        for (const device of devices) granted.add(device);
        mediaGrants.set(origin, granted);
      }
      callback(approved);
    }, () => callback(false));
  });
  ses.on('will-download', (_e, item, wc) => startDownload(item, wc));
  return ses;
}

function downloadDir() {
  return process.env.MINIMAIL_DOWNLOADS_DIR || app.getPath('downloads');
}

// Two downloads started at once with the same name would both be told to save
// to the same path before either file exists, so paths are reserved until the
// download finishes.
function uniquePath(dir, name) {
  const ext = path.extname(name);
  const base = path.basename(name, ext) || 'download';
  let p = path.join(dir, name);
  for (let i = 1; fs.existsSync(p) || reservedPaths.has(downloadPathKey(p)); i++) p = path.join(dir, `${base} (${i})${ext}`);
  reservedPaths.add(downloadPathKey(p));
  return p;
}

const downloadPathKey = (file) => process.platform === 'win32' ? file.toLowerCase() : file;

const isBlankUrl = (url) => !url || /^about:blank$|^blob:/i.test(url);

function startDownload(item, wc) {
  const savePath = uniquePath(downloadDir(), sanitizeFilename(item.getFilename()));
  item.setSavePath(savePath);
  trace('download', 'start', JSON.stringify(item.getFilename()), `from ${wc && !wc.isDestroyed() ? describeLink(wc.getURL()) : 'a closed page'} via ${describeLink(item.getURL())}`);
  item.once('done', (_e, state) => {
    reservedPaths.delete(downloadPathKey(savePath));
    lastDownload = { id: crypto.randomUUID(), file: path.basename(savePath), path: state === 'completed' ? savePath : null, failed: state !== 'completed' };
    trace('download', state, JSON.stringify(item.getFilename()), `${item.getReceivedBytes()} of ${item.getTotalBytes()} bytes`, item.getMimeType());
    if (win && !win.isDestroyed()) win.webContents.send('download:done', lastDownload);
  });
  // The window that started the download has done its job: close the hidden
  // shell we opened for it, or a popup that never got past its blank page.
  const w = wc && BrowserWindow.fromWebContents(wc);
  if (w && w !== win && w !== settingsWin && (downloadShells.has(w) || isBlankUrl(wc.getURL()))) {
    setTimeout(() => {
      if (!w.isDestroyed()) w.close();
    }, 2000);
  }
}

// ---------------------------------------------------------------------------
// Unread counts and new-mail notifications
// ---------------------------------------------------------------------------

// Fetch Gmail's atom feed with the account's own session cookies attached
// explicitly — the net stack does not send them by default, which is a 401.
function feedFetch(id, slot) {
  const provider = providerOf(id);
  const feed = provider.feed;
  return new Promise((resolve, reject) => {
    if (!feed) return reject(new Error('this service has no feed'));
    const ses = sessionFor(id);
    const url = provider.feedForMailbox ? provider.feedForMailbox(slot) : feed.url;
    ses.cookies
      .get({ url })
      .then((cookies) => {
        if (removingAccounts.has(id) || !accountRecord(id)) throw new Error('Account is being removed');
        const req = net.request({ method: 'GET', url, session: ses, redirect: 'manual' });
        const header = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
        if (header) req.setHeader('Cookie', header);
        const timer = setTimeout(() => req.abort(), 20000); // without this a hung request would stall polling for good
        const settle = (fn) => (arg) => {
          clearTimeout(timer);
          fn(arg);
        };
        req.on('response', (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', settle(() => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') })));
          res.on('error', settle(reject));
        });
        req.on('error', settle(reject));
        req.on('abort', () => settle(reject)(new Error('timed out')));
        req.on('redirect', settle((status) => resolve({ status, text: '' })));
        req.end();
      })
      .catch(reject);
  });
}

function setFeedState(id, rec, state) {
  if (rec.feedState === state) return;
  const was = rec.feedState === 'signed out';
  rec.feedState = state;
  debug('[feed]', id, state);
  if (state === 'signed out') tellSignedOut(id);
  else if (state === 'ok') rec.signedOutTold = false; // signed in again: the next time it ends is news
  if (was || state === 'signed out') pushAccounts(); // its avatar wears a mark for exactly as long as this lasts
}

// An account that has signed out is said once, with a banner that goes to that
// account — unless its sign-in page is already in front of the user. Once,
// because the feed keeps answering "signed out" on every poll until it is
// signed in again, and a check of its page says the same. An account with no
// address yet has not signed in at all: it is on its way in, not out.
function tellSignedOut(id) {
  const rec = views.get(id);
  const acct = accountRecord(id);
  if (!rec || removingAccounts.has(id) || !acct || rec.signedOutTold || !/@/.test(acct.label || '')) return;
  rec.signedOutTold = true;
  trace('account', 'signed out', 'its session has ended');
  if (settings.activeId === id && win && !win.isDestroyed() && win.isFocused()) return;
  const plan = notificationPlan(acct.notify, settings.mutedUntil);
  if (!plan.banner) return;
  const picture = acct.avatar ? nativeImage.createFromDataURL(acct.avatar) : undefined;
  notifier(id, accountTitle(acct), 'Signed out. Select the account to sign in again.', picture, { silent: true });
}

// Whether the account's page is a sign-in page that stayed. Called whenever
// its page settles somewhere. Off the sign-in area, the mark goes at once. On
// it, the page first gets the time it needs to go on to the mail by itself,
// which is what one does whose session is still good.
function watchSignInPage(id) {
  const rec = views.get(id);
  if (!rec) return;
  const view = rec.view;
  if (!view || rec.checking || removingAccounts.has(id) || !isSignInUrl(view.webContents.getURL(), providerOf(id))) {
    clearTimeout(rec.signInTimer);
    rec.signInTimer = null;
    if (rec.signInPage) {
      rec.signInPage = false;
      pushAccounts();
    }
    return;
  }
  if (rec.signInTimer || rec.signInPage) return; // already waiting, or already counted
  rec.signInTimer = setTimeout(() => {
    rec.signInTimer = null;
    if (rec.view !== view || rec.checking || removingAccounts.has(id) || !isSignInUrl(view.webContents.getURL(), providerOf(id))) return;
    rec.signInPage = true;
    debug('[account]', id, 'signed out: its page is a sign-in page');
    pushAccounts();
    tellSignedOut(id);
  }, signInSettleDelay());
  rec.signInTimer.unref?.();
}

function pollFeed(id, opts = {}) {
  const rec = views.get(id);
  if (!rec || removingAccounts.has(id)) return;
  if (rec.polling) {
    rec.repoll = opts; // a poll is already in flight: run this one too once it settles
    return;
  }
  rec.polling = true;
  const slot = mailboxSlot(id);
  const revision = rec.mailboxRevision;
  feedFetch(id, slot)
    .then((res) => {
      if (views.get(id) !== rec || removingAccounts.has(id) || rec.mailboxRevision !== revision) return;
      if ([401, 403].includes(res.status) || (res.status >= 300 && res.status < 400)) return setFeedState(id, rec, 'signed out');
      if (res.status !== 200) return setFeedState(id, rec, 'http ' + res.status);
      const feed = parseFeed(res.text);
      if (!feed) return setFeedState(id, rec, 'no feed (is the account signed in?)');
      setFeedState(id, rec, 'ok');
      const { fresh, retry } = mergeFeed(rec, feed, opts);
      settleBanners(id, new Set(feed.entries.map((entry) => entry.id)));
      if (fresh.length) {
        const first = fresh[0];
        const text = [first.sender, first.subject].filter(Boolean).join(': ').replace(/\s+/g, ' ');
        showToast(id, text + (fresh.length > 1 ? ` (+${fresh.length - 1} more)` : ''), first.email, fresh);
      }
      if (retry) setTimeout(() => {
        if (rec.mailboxRevision === revision) pollFeed(id, { retries: opts.retries - 1 });
      }, FEED_RETRY_MS);
      // Only probe the Inbox DOM when new mail arrived — avoids waking throttled background Gmail tabs every 60s.
      if (fresh.length) readPictures(id).catch(() => {});
      updateBadge();
      pushAccounts();
    })
    .catch(() => {
      if (views.get(id) === rec && rec.mailboxRevision === revision) setFeedState(id, rec, 'request failed');
    })
    .finally(() => {
      rec.polling = false;
      if (rec.repoll) {
        const again = rec.repoll;
        rec.repoll = null;
        pollFeed(id, again);
      }
    });
}

function showToast(id, body, sender, entries = null) {
  const acct = accountRecord(id);
  if (!acct) return;
  const plan = notificationPlan(acct.notify, settings.mutedUntil);
  if (!plan.sound && !plan.banner) return; // switched off for this account, or muted
  debug('[mail]', id, `sound:${plan.sound} banner:${plan.banner}`);
  if (plan.banner) {
    // The sender's picture where there is one, else the account's. Unless
    // silent, the banner carries Windows' own notification sound.
    const accountPicture = acct.avatar ? nativeImage.createFromDataURL(acct.avatar) : undefined;
    // A feed lists the newest first: a click on the banner goes to the first of its messages.
    const open = entries && entries.length ? messageUrl(entries[0], providerOf(id), mailboxSlot(id)) : null;
    Promise.race([senderPicture(id, sender).catch(() => null), new Promise((resolve) => setTimeout(() => resolve(null), PICTURE_BUDGET_MS))])
      .then((picture) => keepBanner(id, entries, notifier(id, accountTitle(acct), body || 'New mail', picture || accountPicture, { silent: !plan.sound, open })));
  } else {
    playSound();
  }
}

// The global mute: silences sounds and pop-ups for every account until a
// moment in time, or until it is turned off. Unread counts are unaffected.
let muteTimer = null;
function setMute(until) {
  const t = Number(until);
  settings.mutedUntil = t === MUTE_UNTIL_TURNED_OFF || t > Date.now() ? t : 0;
  saveSettings();
  armMuteExpiry();
  pushAccounts();
  log('[mute]', settings.mutedUntil ? (settings.mutedUntil === MUTE_UNTIL_TURNED_OFF ? 'until turned off' : `until ${new Date(settings.mutedUntil).toLocaleTimeString()}`) : 'off');
  return publicPrefs();
}
function armMuteExpiry() {
  clearTimeout(muteTimer);
  muteTimer = null;
  if (!isMuted(settings.mutedUntil) || settings.mutedUntil >= MUTE_UNTIL_TURNED_OFF) return;
  muteTimer = setTimeout(() => {
    muteTimer = null;
    if (!isMuted(settings.mutedUntil)) pushAccounts(); // let the sidebar show notifications as back on
  }, settings.mutedUntil - Date.now() + 250);
}
function remainingLabel(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours ? `${hours} hour${hours === 1 ? '' : 's'}${rest ? ` ${rest} min` : ''}` : `${minutes} minute${minutes === 1 ? '' : 's'}`;
}
const MUTE_CHOICES = [[15, '15 minutes'], [60, '1 hour'], [240, '4 hours']];
let muteMenu = (x, y) => {
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  const items = [];
  if (isMuted(settings.mutedUntil)) {
    const left = settings.mutedUntil >= MUTE_UNTIL_TURNED_OFF ? 'until you turn them back on' : `for ${remainingLabel(settings.mutedUntil - now)} more`;
    items.push({ label: 'Turn notifications back on', click: () => setMute(0) }, { label: `Muted ${left}`, enabled: false }, { type: 'separator' });
  }
  for (const [minutes, text] of MUTE_CHOICES) items.push({ label: `Mute for ${text}`, click: () => setMute(now + minutes * 60000) });
  items.push({ label: 'Mute until I turn it back on', click: () => setMute(MUTE_UNTIL_TURNED_OFF) });
  Menu.buildFromTemplate(items).popup({ window: win, x, y });
};

let showMaximized = false; // started out of sight with a maximized place remembered: the first time it comes in

function focusApp(id) {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    if (showMaximized && !win.isVisible()) {
      showMaximized = false;
      win.maximize(); // shows it too
    }
    win.show();
    win.focus();
  }
  if (id) switchTo(id);
}

// ---------------------------------------------------------------------------
// Account views
// ---------------------------------------------------------------------------

function layout() {
  if (!win || win.isDestroyed()) return;
  const [w, h] = win.getContentSize();
  const x = settings.sidebarCollapsed ? COLLAPSED_W : SIDEBAR_W;
  for (const rec of views.values()) {
    if (rec.view) rec.view.setBounds({ x, y: TITLEBAR_H, width: w - x, height: h - TITLEBAR_H });
  }
}

function newRecord() {
  return {
    view: null,
    count: 0,
    titleCount: undefined,
    mailboxRevision: 0,
    countStale: false,
    loadFailed: false,
    email: null,
    seenKeys: undefined,
    rise: createRiseTracker(),
    host: null,
    signedIn: false,
    loading: false,
    sleepTimer: null,
    pollTimer: null,
    polling: false,
    repoll: null,
    lastCrash: 0,
    // Dozing (a service that has no feed, set to unload anyway).
    checking: false, // a page is loaded out of sight right now, being read
    checkSeen: undefined, // the last count that page's title showed
    checkTitleAt: 0, // when it last showed one
    checkLoadedAt: 0, // when that page finished loading
    checkTimer: null,
    settleTimer: null,
    checkPaused: false, // it turned out to be signed out: no more checks until it is opened
    signInPage: false, // its page is a sign-in page that stayed: signed out (see watchSignInPage)
    signInTimer: null,
    signedOutTold: false, // its being signed out has been said once already
    banners: [], // the last few banners raised for it, to be taken back once their mail is read (see settleBanners)
    avatarTimers: [], // scheduled avatar probes for this view
    pictureTimers: [], // scheduled sender-picture reads for this view
    countKnown: false, // its count has been read at least once this session
    everLoaded: false,
    awayAsleep: false, // unloaded because the window was out of sight
  };
}

// Every account gets a record, loaded or not. A service with a feed is polled
// from here even while unloaded; the others can only be watched while their
// page is open.
function ensureRecord(id) {
  if (views.has(id)) return views.get(id);
  const rec = newRecord();
  views.set(id, rec);
  if (providerOf(id).feed) {
    rec.pollTimer = setInterval(() => pollFeed(id), pollInterval());
    setTimeout(() => pollFeed(id), 2000).unref?.();
  }
  return rec;
}

const hostOf = (url) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
};

function mailboxSlot(id) {
  const slot = accountRecord(id)?.mailboxSlot;
  return typeof slot === 'string' && /^\d+$/.test(slot) ? slot : '0';
}

function startUrl(id) {
  const provider = providerOf(id);
  return provider.startForMailbox ? provider.startForMailbox(mailboxSlot(id)) : provider.start;
}

function trackMailbox(id, wc) {
  const rec = views.get(id);
  if (rec?.view?.webContents !== wc || removingAccounts.has(id)) return;
  const provider = providerOf(id);
  const url = wc.getURL();
  rec.host = hostOf(url);
  if (!provider.mailHosts.includes(rec.host)) rec.signedIn = false;
  const slot = provider.mailboxFromUrl?.(url);
  if (slot != null && slot !== mailboxSlot(id)) {
    const account = accountRecord(id);
    account.mailboxSlot = slot;
    rec.mailboxRevision++;
    account.label = provider.short || provider.name;
    delete account.avatar;
    delete account.avatarSize;
    delete account.avatarRefreshPending;
    Object.assign(rec, { email: null, titleCount: undefined, count: 0, countStale: false, feedState: undefined, seenKeys: undefined });
    saveSettings();
    pollFeed(id);
    updateBadge();
  } else if (rec.titleCount !== undefined && provider.isInboxUrl && !provider.isInboxUrl(url)) {
    if (!rec.countStale) {
      rec.countStale = true;
      updateBadge();
    }
  }
  watchSignInPage(id);
  pushAccounts();
}

// What a page offers for moving a compose into a window of its own: the labels
// of controls that sound like that, and nothing else. Read only, like the
// avatar probe. It is noted so that an option that pops replies out for the
// user can be built on what the page really has.
const POP_OUT_CONTROLS = `(() => {
  const seen = new Set(), out = [];
  for (const el of document.querySelectorAll('[data-tooltip],[aria-label],[title]')) {
    const text = ['data-tooltip', 'aria-label', 'title'].map((a) => el.getAttribute(a)).filter(Boolean).join(' | ');
    if (!/pop|full-?screen|new window|expand|maximi|undock/i.test(text) || seen.has(text)) continue;
    seen.add(text);
    const cls = typeof el.className === 'string' ? el.className : (el.className && el.className.baseVal) || '';
    out.push(text.slice(0, 40) + ' <' + el.tagName.toLowerCase() + ' class="' + cls.slice(0, 40) + '">');
  }
  return out;
})()`;

function noteCompose(id, wc, url) {
  trace('compose', 'open in the page', describeLink(url));
  // The controls of a reply that has just opened are drawn a moment later.
  setTimeout(() => {
    if (wc.isDestroyed()) return;
    wc.executeJavaScript(POP_OUT_CONTROLS, true).then(
      (found) => trace('compose', 'pop-out controls', Array.isArray(found) && found.length ? found.join(' ; ') : 'none found'),
      () => {},
    );
  }, 700);
}

// Each account keeps its own zoom in its saved settings, and a view is given
// it as it is made — so it holds across unloading and restarts. 100% is not
// saved: it is what an account with no zoom of its own has.
function applyZoom(id, wc) {
  const zoom = accountRecord(id)?.zoom;
  if (typeof zoom === 'number' && zoom > 0 && zoom !== 1 && !wc.isDestroyed()) wc.setZoomFactor(zoom);
}

function setZoom(id, wc, factor) {
  const acct = accountRecord(id);
  if (!acct || !Number.isFinite(factor) || factor <= 0) return;
  if (factor === 1) delete acct.zoom;
  else acct.zoom = factor;
  if (!wc.isDestroyed()) wc.setZoomFactor(factor);
  debug('[zoom]', id, `${Math.round(factor * 100)}%`);
  scheduleSaveSettings(); // a wheel sends several notches at once
}

function stepZoom(id, wc, direction) {
  setZoom(id, wc, zoomStep(accountRecord(id)?.zoom || 1, direction));
}

function attachView(id) {
  sessionFor(id);
  const view = new WebContentsView({
    webPreferences: { partition: 'persist:' + id, backgroundThrottling: true },
  });
  view.setBackgroundColor('#141519'); // the app's own background, so loading into a dark-themed inbox doesn't flash white
  const wc = view.webContents;
  applyZoom(id, wc); // before its first page
  wc.on('did-navigate', () => trackMailbox(id, wc));
  wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (!isMainFrame) return;
    trackMailbox(id, wc);
    // Gmail marks its address with "?compose=<draft id>" while a compose or a
    // reply is open — as remembered from the page, not yet confirmed on a real one.
    if (/[?&]compose=/.test(url)) noteCompose(id, wc, url);
  });
  wc.on('page-title-updated', (_e, title) => onTitle(id, title));
  wc.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    const rec = views.get(id);
    if (!isMainFrame || code === -3 || rec?.view !== view || rec.checking) return;
    rec.loading = false;
    rec.loadFailed = true;
    pushAccounts();
  });
  wc.on('did-finish-load', () => {
    const rec = views.get(id);
    if (rec) {
      rec.loading = false;
      rec.loadFailed = false;
      rec.host = hostOf(wc.getURL());
      if (rec.checking) {
        rec.checkLoadedAt = Date.now();
        armCheckSettle(id);
      }
      pushAccounts();
    }
    if (providerOf(id).avatar) scheduleAvatarProbe(id);
    schedulePictureRead(id);
    watchSignInPage(id);
  });
  wc.on('render-process-gone', () => {
    const rec = views.get(id);
    if (!rec || rec.view !== view) return;
    if (Date.now() - rec.lastCrash < 15000) {
      // Crashed again straight after the reload: stop reloading, and show the account as failed
      // so its sidebar entry says so and "Reload" is there to try again by hand.
      rec.loading = false;
      rec.loadFailed = true;
      pushAccounts();
      return;
    }
    rec.lastCrash = Date.now();
    setTimeout(() => {
      const r = views.get(id);
      if (r && r.view && !r.view.webContents.isDestroyed()) r.view.webContents.reload();
    }, 2000);
  });
  return view;
}

function wakeView(id) {
  const rec = views.get(id);
  if (!rec || removingAccounts.has(id) || !win || win.isDestroyed()) return;
  if (rec.view) {
    if (rec.checking) keepCheckingPage(id); // it was loading out of sight a moment ago: the same page is now the account's own
    else if (rec.loadFailed) loadAccount(id, rec);
    return;
  }
  disarmCheckIn(id);
  rec.view = attachView(id);
  rec.loading = true;
  rec.signedIn = false;
  rec.rise = createRiseTracker(); // the first count this page reports is a baseline, not new mail
  rec.awayAsleep = false;
    rec.checkPaused = false;
    rec.signInPage = false; // a new page: whether it is a sign-in one is not known yet
    rec.everLoaded = true;
  win.contentView.addChildView(rec.view);
  rec.view.setVisible(id === settings.activeId);
  layout();
  loadAccount(id, rec);
  debug('[sleep]', id, 'loaded');
}

function loadAccount(id, rec, url = startUrl(id)) {
  const view = rec.view;
  rec.loadFailed = false;
  rec.loading = true;
  view.webContents.loadURL(url).catch((err) => {
    if (rec.view !== view || rec.checking || view.webContents.isDestroyed()) return;
    if (err.code === 'ERR_ABORTED' && view.webContents.isLoadingMainFrame()) return;
    rec.loading = false;
    rec.loadFailed = true;
    pushAccounts();
  });
}

// A sign-in page is the account's own business. It opens in the account's
// view — opened again first if it was closed — and never in a window of its
// own, where it would leave a second copy of the mail behind it. The account
// is switched to, so that the page is in front of the person signing in.
function showInAccount(id, url) {
  const rec = views.get(id);
  if (!rec || removingAccounts.has(id)) return;
  wakeView(id);
  if (!rec.view || rec.view.webContents.isDestroyed()) return;
  loadAccount(id, rec, url);
  if (settings.activeId !== id) switchTo(id);
}

function disarmSleep(id) {
  const rec = views.get(id);
  if (!rec) return;
  clearTimeout(rec.sleepTimer);
  rec.sleepTimer = null;
}

// Auto-sleep: an account nobody has looked at for sleepDelay() unloads its
// page. A service with a feed (Gmail) keeps counts and notifications going
// without it, and its session stays on disk, so waking is instant and still
// signed in. The others can only be watched while their page is open, so they
// are unloaded only when "dozing" is on for them (below).
// Idempotent: an account that already has a timer keeps it.
function armSleep(id) {
  const rec = views.get(id);
  if (!rec || !rec.view || rec.checking || rec.sleepTimer) return;
  if (!settings.sleepAccounts || id === settings.activeId || !win || win.isDestroyed()) return;
  if (!providerOf(id).feed && !settings.dozeOthers) return; // nothing else would keep watching it
  rec.sleepTimer = setTimeout(async () => {
    const view = rec.view;
    rec.sleepTimer = null;
    if (await inUse(id)) return armSleep(id);
    if (rec.view === view) sleepView(id);
  }, sleepDelay());
}

function sleepView(id, opts = {}) {
  const rec = views.get(id);
  if (!rec || !rec.view || rec.checking || removingAccounts.has(id) || (!opts.manual && !settings.sleepAccounts) || !win || win.isDestroyed()) return false;
  if (id === settings.activeId && !opts.away) return false; // being looked at: only the away timer may unload it
  if (!providerOf(id).feed && !(settings.dozeOthers && (!opts.manual || settings.sleepAccounts))) return false; // nothing else would keep watching it
  disarmSleep(id);
  clearProbeTimers(rec);
  const showing = id === settings.activeId;
  if (!rec.checking) win.contentView.removeChildView(rec.view);
  rec.view.webContents.close();
  rec.view = null;
  rec.loading = false; // it may have been put to sleep before its page had finished loading
  if (rec.titleCount !== undefined) {
    rec.countStale = true;
    updateBadge();
  }
  if (showing) rec.awayAsleep = true;
  debug('[sleep]', id, showing ? 'unloaded — the window is out of sight' : 'unloaded');
  reconcile();
  pushAccounts();
  return true;
}

// ---------------------------------------------------------------------------
// Dozing: a service with no feed, watched without keeping its page open
// ---------------------------------------------------------------------------

// Only Gmail can be checked with its page closed. With the switch on, the
// others are unloaded like any other account, and instead their page is loaded
// out of sight every dozeDelay(), read, and closed again. New mail shows up
// then — which is why their notifications can be that late, and why this is a
// switch. Idempotent, like armSleep.
function armCheckIn(id) {
  const rec = views.get(id);
  if (!rec || rec.view || rec.checkTimer) return;
  if (!settings.dozeOthers || !settings.sleepAccounts || rec.checkPaused || id === settings.activeId || !win || win.isDestroyed()) return;
  if (providerOf(id).feed) return;
  rec.checkTimer = setTimeout(() => {
    rec.checkTimer = null;
    checkIn(id);
  }, rec.countKnown ? dozeDelay() : CHECK_FIRST_MS);
}

function disarmCheckIn(id) {
  const rec = views.get(id);
  if (!rec) return;
  clearTimeout(rec.checkTimer);
  rec.checkTimer = null;
  if (!rec.checking) {
    // A check in progress keeps its own timers: without them its page would never be closed.
    clearTimeout(rec.settleTimer);
    rec.settleTimer = null;
  }
}

function checkIn(id) {
  const rec = views.get(id);
  if (!rec || rec.view || removingAccounts.has(id) || !settings.dozeOthers || !settings.sleepAccounts || id === settings.activeId || !win || win.isDestroyed()) return;
  rec.checking = true;
  rec.checkSeen = undefined;
  rec.checkTitleAt = 0;
  rec.checkLoadedAt = 0;
  rec.signedIn = false;
  rec.view = attachView(id); // never added to the window: nobody is looking
  rec.view.webContents.loadURL(startUrl(id)).catch(() => {});
  rec.checkTimer = setTimeout(endCheckIn, checkInLimit(), id);
  debug('[doze]', id, 'checking');
}

// The page out of sight has said something: is that enough to read it? Its
// count has to hold for settleDelay() after the page finished loading, and a
// count of zero — which is what a page shows while starting up — has to hold
// for zeroHold() on top of that.
function armCheckSettle(id) {
  const rec = views.get(id);
  if (!rec || !rec.checking) return;
  clearTimeout(rec.settleTimer);
  rec.settleTimer = null;
  if (rec.checkSeen === undefined || !rec.checkLoadedAt) return;
  const stableSince = Math.max(rec.checkLoadedAt, rec.checkTitleAt);
  const wait = stableSince + (rec.checkSeen === 0 ? zeroHold() : 0) + settleDelay() - Date.now();
  if (wait <= 0) return endCheckIn(id);
  rec.settleTimer = setTimeout(armCheckSettle, wait, id);
}

function endCheckIn(id) {
  const rec = views.get(id);
  if (!rec || !rec.checking) return;
  clearTimeout(rec.settleTimer);
  clearTimeout(rec.checkTimer);
  clearProbeTimers(rec);
  rec.settleTimer = rec.checkTimer = null;
  rec.checking = false;
  const wc = rec.view && rec.view.webContents;
  const url = wc && !wc.isDestroyed() ? wc.getURL() : '';
  if (wc && !wc.isDestroyed()) wc.close();
  rec.view = null;
  if (url && !providerOf(id).mailHosts.includes(hostOf(url))) {
    // It was sent away to a sign-in page. Loading that again every few minutes
    // is the last thing anyone wants (it is what puts passkey prompts on the
    // screen), so it waits for the user to open the account.
    rec.checkPaused = true;
    tellSignedOut(id);
    debug('[doze]', id, 'signed out, waiting until opened');
  } else if (rec.checkSeen !== undefined) {
    const { count, fresh } = settleCheckIn(rec.count, rec.checkSeen, {
      known: rec.countKnown,
      heldMs: rec.checkLoadedAt ? Date.now() - Math.max(rec.checkLoadedAt, rec.checkTitleAt) : 0,
      holdMs: zeroHold(), // the same amount armCheckSettle() waited
    });
    rec.count = count;
    rec.countKnown = true;
    if (fresh) showToast(id, `${fresh} new message${fresh > 1 ? 's' : ''}`);
    updateBadge();
  }
  debug('[doze]', id, 'checked');
  pushAccounts();
  armCheckIn(id);
}

// The user clicked an account while it was loading out of sight, or dozing
// was switched off under it: stop reading, and keep that page — it is the
// same page — as the account's own.
function keepCheckingPage(id) {
  const rec = views.get(id);
  clearTimeout(rec.settleTimer);
  clearTimeout(rec.checkTimer);
  clearProbeTimers(rec);
  rec.settleTimer = rec.checkTimer = null;
  rec.checking = false;
  rec.loading = !rec.checkLoadedAt;
  if (rec.checkSeen > 0) {
    rec.count = rec.checkSeen; // what it has shown so far; the next count is a baseline, not new mail
    rec.countKnown = true;
  }
  rec.rise = createRiseTracker();
  if (win && !win.isDestroyed()) {
    rec.view.setVisible(id === settings.activeId);
    win.contentView.addChildView(rec.view);
    layout();
  }
}

// After anything that changes who is being looked at, who is loaded, or
// whether the window is in sight: give every account the timers it should
// have now. The timers are idempotent, so an account that is already waiting
// keeps its place.
function reconcile() {
  for (const [id, rec] of views) {
    if (id === settings.activeId && !rec.checking) {
      disarmSleep(id);
      disarmCheckIn(id);
    } else if (rec.view) armSleep(id);
    else armCheckIn(id);
  }
  armAwaySleep();
}

// ---------------------------------------------------------------------------
// Away: the window is minimized, or fully covered
// ---------------------------------------------------------------------------

let hiddenSince = 0; // when the shell last reported the window out of sight; 0 = it is in sight
let awayTimer = null;

// Chromium tells a page when its window has gone out of sight — the same
// signal it throttles the page on — and the shell passes it on.
function windowSeen(visible) {
  if (visible) {
    hiddenSince = 0;
    clearTimeout(awayTimer);
    awayTimer = null;
    const rec = views.get(settings.activeId);
    if (rec && rec.awayAsleep) wakeView(settings.activeId); // back to an account that was unloaded meanwhile
    return;
  }
  hiddenSince = Date.now();
  armAwaySleep();
}

function armAwaySleep() {
  if (awayTimer || !hiddenSince || !settings.sleepWhenAway || !settings.sleepAccounts) return;
  awayTimer = setTimeout(awayCheck, sleepDelay());
}

// With "sleep when away" on, the account being shown is unloaded like a
// background one once the window has been out of sight for sleepDelay(). Only
// a service with a feed can be (nothing must stop notifying), and never while
// something is in progress in it.
async function awayCheck() {
  awayTimer = null;
  const id = settings.activeId;
  const rec = views.get(id);
  const view = rec?.view;
  if (!hiddenSince || !view || !settings.sleepWhenAway || !settings.sleepAccounts || !providerOf(id).feed) return;
  if (await inUse(id)) {
    if (hiddenSince && !awayTimer && settings.sleepWhenAway && settings.sleepAccounts) awayTimer = setTimeout(awayCheck, AWAY_RECHECK_MS);
    return;
  }
  if (hiddenSince && settings.sleepWhenAway && settings.activeId === id && rec.view === view) sleepView(id, { away: true });
}

// Whether unloading an account's page now would lose something the user is
// doing: a window of that account is open (a pop-out compose, a call), or the
// page has a compose box in it. Gmail marks its compose body with g_editable,
// and nothing else on an Inbox page carries it; where no marker is known, a
// focused text field counts.
const COMPOSE_MARKERS = { gmail: '[g_editable="true"]' };
const EDITABLE_PROBE = `!!document.activeElement && (document.activeElement.isContentEditable === true || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName))`;
const IN_USE_TIMEOUT_MS = 1500;
async function inUse(id) {
  const ses = session.fromPartition('persist:' + id);
  if (BrowserWindow.getAllWindows().some((w) => w !== win && w !== settingsWin && !w.isDestroyed() && w.webContents.session === ses)) return true;
  const rec = views.get(id);
  const wc = rec && rec.view && rec.view.webContents;
  if (!wc || wc.isDestroyed()) return false;
  const marker = COMPOSE_MARKERS[providerOf(id).id];
  const probe = marker ? `!!document.querySelector(${JSON.stringify(marker)})` : EDITABLE_PROBE;
  let timer;
  try {
    return (
      (await Promise.race([
        wc.executeJavaScript(probe, false),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(true), IN_USE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ])) === true
    );
  } catch {
    return true; // could not tell: do not risk it
  } finally {
    clearTimeout(timer);
  }
}

function switchTo(id) {
  if (!accountRecord(id) || removingAccounts.has(id)) return;
  if (findIn && accountIdFor(findIn) !== id) endFind({ refocus: false }); // the box belongs to the page in front
  ensureRecord(id); // never loaded this session (prefetch off)
  wakeView(id);
  settings.activeId = id;
  for (const [k, rec] of views) if (rec.view) rec.view.setVisible(k === id);
  reconcile();
  scheduleSaveSettings();
  pushAccounts();
}

function startAccounts() {
  if (DIAGNOSTIC === '--shot') {
    // A render-only run loads nothing. A preview settings file may say what
    // unread count to show for an account (previewCount), and whether the sidebar
    // shows it loaded rather than asleep (previewLoaded); real settings never have them.
    for (const acct of settings.accounts) views.set(acct.id, { ...newRecord(), count: Number(acct.previewCount) || 0, feedState: acct.previewSignedOut ? 'signed out' : undefined, previewLoaded: !!acct.previewLoaded });
    return pushAccounts();
  }
  for (const acct of settings.accounts) ensureRecord(acct.id);
  const first = settings.accounts.find((a) => a.id === settings.activeId) || settings.accounts[0];
  if (first) {
    settings.activeId = first.id;
    wakeView(first.id);
  }
  if (settings.prefetchAccounts) {
    const others = settings.accounts.filter((a) => !first || a.id !== first.id);
    if (DIAGNOSTIC) {
      setTimeout(() => {
        if (!win || win.isDestroyed()) return;
        for (const acct of others) wakeView(acct.id);
        layout();
        reconcile();
      }, PREFETCH_DELAY_MS);
    } else {
      // Stagger background loads so multiple heavy webmail SPAs don't spike CPU/RAM at once.
      others.forEach((acct, idx) => {
        const t = setTimeout(() => {
          if (!win || win.isDestroyed() || !accountRecord(acct.id)) return;
          wakeView(acct.id);
          layout();
          reconcile();
        }, PREFETCH_DELAY_MS + idx * 2500);
        t.unref?.();
      });
    }
  }
  reconcile(); // with prefetch off, an account set to doze is checked from here
  pushAccounts();
}

// ---------------------------------------------------------------------------
// Avatars (Gmail only: it is the one service whose account chip is known)
// ---------------------------------------------------------------------------

// The profile photo sits in the Gmail header's account chip. The chip's
// aria-label must contain the account's own email: the page shows other
// lh3.googleusercontent.com images (contacts, loading rings) that would
// otherwise be mistaken for it.
const AVATAR_SNIPPET = `(() => {
  const EMAIL = __EMAIL__;
  const scopes = [document.querySelector('#gb'), document.querySelector('header'), document.querySelector('[role="banner"]')].filter(Boolean);
  for (const scope of scopes) {
    for (const img of scope.querySelectorAll('img')) {
      const src = img.getAttribute('src') || '';
      if (!/^https:\\/\\/lh3\\.googleusercontent\\.com\\//.test(src)) continue;
      const a = img.closest('a');
      if (a && (a.getAttribute('aria-label') || '').toLowerCase().includes(EMAIL)) return src;
    }
  }
  return null;
})()`;
const AVATAR_PROBE_DELAYS = [2500, 6000, 12000, 30000, 60000];

function clearTimers(list) {
  if (!Array.isArray(list)) return;
  for (const t of list) clearTimeout(t);
  list.length = 0;
}

function clearProbeTimers(rec) {
  if (!rec) return;
  clearTimers(rec.avatarTimers);
  clearTimers(rec.pictureTimers);
}

function scheduleAvatarProbe(id) {
  const rec = views.get(id);
  const acct = accountRecord(id);
  if (!rec || !acct || (acct.avatar && !acct.avatarRefreshPending)) return; // cached, and nobody asked for a refresh
  if (!rec.email) return debug('[avatar]', id, 'no email identified yet');
  clearTimers(rec.avatarTimers);
  for (const delay of AVATAR_PROBE_DELAYS) {
    const t = setTimeout(() => probeAvatar(id), delay);
    t.unref?.();
    rec.avatarTimers.push(t);
  }
}

// Returns whether a photo was found and cached.
async function probeAvatar(id) {
  const rec = views.get(id);
  const acct = accountRecord(id);
  if (!rec || !rec.view || !acct || !rec.email || (acct.avatar && !acct.avatarRefreshPending)) return false;
  const wc = rec.view.webContents;
  const provider = providerOf(id);
  const email = rec.email;
  if (wc.isDestroyed() || provider.mailboxFromUrl?.(wc.getURL()) !== mailboxSlot(id)) return false;
  try {
    const src = await wc.executeJavaScript(AVATAR_SNIPPET.replace('__EMAIL__', JSON.stringify(email)));
    if (webUrl(src)?.origin !== 'https://lh3.googleusercontent.com') return false;
    // The chip serves a 32px image; ask for a larger cut so the avatar stays sharp on HiDPI screens.
    let res = await net.fetch(src.replace(/=s\d+(-[a-z-]+)?$/i, '=s128'), { redirect: 'error' });
    if (!res.ok) res = await net.fetch(src, { redirect: 'error' });
    const type = (res.headers.get('content-type') || '').split(';')[0].toLowerCase();
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok || !type.startsWith('image/') || !buf.length || buf.length > 512 * 1024 || rec.email !== email ||
      accountRecord(id) !== acct || removingAccounts.has(id)) return false;
    acct.avatar = `data:${type};base64,${buf.toString('base64')}`;
    acct.avatarSize = 128;
    delete acct.avatarRefreshPending;
    saveSettings();
    pushAccounts();
    return true;
  } catch {
    debug('[avatar]', id, 'request failed');
    return false;
  }
}

// "Refresh avatar": the old photo stays on screen until a new one has been
// fetched; if none can be found right now, later page loads try again.
async function refreshAvatar(id) {
  const acct = accountRecord(id);
  if (!acct) return;
  acct.avatarRefreshPending = true;
  if (!(await probeAvatar(id))) scheduleAvatarProbe(id);
}

// ---------------------------------------------------------------------------
// Senders' pictures (Gmail: its Inbox page shows one for a sender that has one)
// ---------------------------------------------------------------------------

// Read only, like the avatar probe. For every row of the Inbox list that is
// showing a sender's picture: the address it belongs to, and where the picture
// is. The markup is Gmail's, read off the page and from its own code on
// 2026-12-06: a row is tr.zA, the sender's address sits in an [email] span,
// and the picture — once Gmail has looked it up by that address — is the image
// of the row's apU cell. Until then that image is a blank placeholder, and a
// sender with no picture never gets one there. What the page has in that
// place is only believed once it has been checked against the service's own
// picture host. Should the markup change, nothing is found and banners keep
// the account's picture.
//
// The page is read as it starts up, again with every feed poll while it is
// open, and once more when a banner is waiting for a picture — a banner
// often comes before the page has the new row, and the next one for the
// same sender then finds the picture remembered.
const PICTURES_SNIPPET = `(() => {
  const out = { found: {}, rows: 0, blank: 0, all: 0, shape: '' };
  const named = (el) => String(el.className || '').trim().split(/\\s+/).filter(Boolean).join('.');
  let first = null;
  for (const row of document.querySelectorAll('tr.zA')) {
    out.all++;
    const who = row.querySelector('[email]');
    const cell = row.querySelector('td.apU');
    const img = (cell && cell.querySelector('img')) || row.querySelector('img'); // the picture cell's, else the row's first
    if (!who || !img) continue;
    out.rows++;
    const src = img.getAttribute('src') || '';
    if (/^https?:\\/\\//.test(src) && !/cleardot\\.gif/.test(src)) out.found[(who.getAttribute('email') || '').toLowerCase()] = src;
    else out.blank++;
    if (!first) {
      const place = img.closest('td');
      first = img.tagName.toLowerCase() + '.' + named(img) + ' in ' + (place ? place.tagName.toLowerCase() + '.' + named(place) : 'no cell') + ', showing ' + (/^https?:\\/\\//.test(src) ? new URL(src).host : /^[a-z]+:/.exec(src)?.[0] || 'nothing');
    }
  }
  out.shape = first ? first.slice(0, 160) : '';
  return out;
})()`;
// After a page has loaded, look again over its first three minutes: Gmail fills the pictures in on its own time.
const PICTURE_READ_DELAYS = [6000, 20000, 45000, 90000, 180000];
const PICTURE_SOURCES = 500; // addresses whose picture place is remembered
const PICTURE_IMAGES = 60; // and the pictures themselves, each a few KB, in memory only
const PICTURE_NONE_MS = 2 * 60 * 1000; // how long "the page shows none for this sender" is believed
const PICTURE_RETRY_MS = 10 * 60 * 1000; // a picture that could not be fetched is not asked for again at once
const PICTURE_ASK_MS = 800; // a page may be closed before it answers
const PICTURE_FETCH_MS = 1500;
const PICTURE_BUDGET_MS = 1500; // a banner is never held back longer than this for a picture
const pictureSources = new Map(); // address -> { src, asServed, failedAt? } | { none: true, at }
const pictureImages = new Map(); // address -> data URL

// A page that closes before it answers never answers at all (seen with the
// test harness), so an ask is given its moment, and no more.
const askPage = (wc, code, ms = PICTURE_ASK_MS) =>
  Promise.race([wc.executeJavaScript(code, false).catch(() => null), new Promise((resolve) => setTimeout(() => resolve(null), ms))]);

function notePictureSources(found, origin) {
  if (!found || typeof found !== 'object') return 0;
  let noted = 0;
  for (const [raw, src] of Object.entries(found)) {
    const address = cleanAddress(raw);
    const url = senderPictureUrl(src, origin);
    if (!address || !url) continue; // only the service's own picture host: what is in that place could be put there by a message
    const known = pictureSources.get(address);
    if (known && known.src === url) continue;
    pictureSources.delete(address); // newest last, for when there are too many
    pictureSources.set(address, { src: url, asServed: String(src), failedAt: 0 });
    if (known && known.src !== url) pictureImages.delete(address); // another picture: fetch that one
    noted++;
  }
  while (pictureSources.size > PICTURE_SOURCES) pictureSources.delete(pictureSources.keys().next().value);
  return noted;
}

// Counts only — "Copy activity" is pasted into bug reports — and, when a read
// found no picture, where in a row it looked: what tells a changed page from
// one that has not filled its pictures in yet.
function describePictureRead(seen, kept) {
  if (!seen.rows) return seen.all ? `${seen.all} rows, none with both an address and a picture cell` : 'this page shows no Inbox rows';
  const pictures = Object.keys(seen.found).length;
  const counts = `${seen.rows} row${seen.rows === 1 ? '' : 's'}: ${pictures} with a picture${pictures > 1 ? ` (${new Set(Object.values(seen.found)).size} distinct)` : ''}, ${seen.blank} still blank; ${kept} newly kept`;
  return pictures || !seen.shape ? counts : `${counts}. First row: ${seen.shape}`;
}

// Reads the pictures the account's Inbox page is showing now, so that they are
// at hand later, when the page may be closed. Returns how many were new.
// `asked`: a banner is waiting for one, which is when a read that found nothing is still worth a line.
async function readPictures(id, asked = false) {
  const rec = views.get(id);
  const provider = rec && providerOf(id);
  const wc = rec && rec.view ? rec.view.webContents : null;
  if (!provider?.senderPicture || !wc || wc.isDestroyed() || removingAccounts.has(id)) return 0;
  const page = webUrl(wc.getURL())?.origin; // only the service's own page is asked
  if (!page || !provider.mailHosts.includes(hostOf(page))) return 0;
  const seen = await askPage(wc, PICTURES_SNIPPET);
  if (!seen || typeof seen !== 'object') return 0;
  const kept = notePictureSources(seen.found, provider.senderPicture);
  if (asked || kept) trace('picture read', describePictureRead(seen, kept));
  return kept;
}

function schedulePictureRead(id) {
  const rec = views.get(id);
  if (!rec || !providerOf(id).senderPicture) return;
  clearTimers(rec.pictureTimers);
  for (const delay of PICTURE_READ_DELAYS) {
    const t = setTimeout(() => readPictures(id), delay);
    t.unref?.();
    rec.pictureTimers.push(t);
  }
}

// The picture itself, as a data URL, or null. Asked for in a size that stays
// sharp on a banner; if that cut does not exist, as the page has it.
async function fetchPicture(place) {
  for (const url of [place.src, place.asServed]) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), PICTURE_FETCH_MS);
    try {
      const res = await net.fetch(url, { redirect: 'error', signal: abort.signal }); // not the account's: a public picture
      const type = (res.headers.get('content-type') || '').split(';')[0].toLowerCase();
      if (!res.ok || !/^image\/(png|jpeg|gif|webp|bmp)$/.test(type)) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      const picture = buf.length && buf.length <= 256 * 1024 ? nativeImage.createFromBuffer(buf) : null;
      if (!picture || picture.isEmpty()) continue;
      const { width } = picture.getSize();
      return (width > 128 ? picture.resize({ width: 128 }) : picture).toDataURL();
    } catch {
      /* this cut did not come: the next is tried */
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

// The picture for a banner: the sender's, where the Inbox page has it — now,
// or remembered from an earlier look — else null, and the banner shows the
// account's. Never holds a banner back: its caller gives it a moment only.
async function senderPicture(id, address) {
  const rec = views.get(id);
  const origin = rec && !removingAccounts.has(id) ? providerOf(id).senderPicture : null;
  const who = cleanAddress(address);
  if (!origin || !who) return null;
  let place = pictureSources.get(who);
  if (!place || (place.none && Date.now() - place.at > PICTURE_NONE_MS)) {
    await readPictures(id, true);
    place = pictureSources.get(who);
  }
  if (!place) {
    place = { none: true, at: Date.now() };
    pictureSources.set(who, place);
    while (pictureSources.size > PICTURE_SOURCES) pictureSources.delete(pictureSources.keys().next().value);
  }
  // The domain only is noted: what "Copy activity" hands out is pasted into bug reports.
  const from = who.slice(who.lastIndexOf('@') + 1);
  if (place.none) {
    trace('picture', from, rec.view ? 'the Inbox page shows none for this sender' : 'no page open to ask, and none remembered');
    return null;
  }
  if (place.failedAt && Date.now() - place.failedAt < PICTURE_RETRY_MS) return null;
  let image = pictureImages.get(who);
  if (!image) {
    image = await fetchPicture(place);
    if (!image) {
      place.failedAt = Date.now();
      trace('picture', from, 'could not be fetched');
      return null;
    }
    pictureImages.delete(who);
    pictureImages.set(who, image);
    while (pictureImages.size > PICTURE_IMAGES) pictureImages.delete(pictureImages.keys().next().value);
  }
  trace('picture', from, 'on the banner');
  return nativeImage.createFromDataURL(image);
}

// ---------------------------------------------------------------------------
// Page titles
// ---------------------------------------------------------------------------

function onTitle(id, title) {
  const rec = views.get(id);
  if (!rec || !rec.view || removingAccounts.has(id)) return;
  const provider = providerOf(id);
  const wc = rec.view.webContents;
  trackMailbox(id, wc);
  const url = wc.getURL();
  rec.host = hostOf(url);
  if (!provider.mailHosts.includes(rec.host) || classifyUrl(url, provider) !== 'app') return;

  const email = parseEmail(title);
  if (email && email !== rec.email) {
    rec.email = email;
    const acct = accountRecord(id);
    if (acct && acct.label !== email) {
      acct.label = email;
      saveSettings();
    }
    if (provider.avatar) scheduleAvatarProbe(id);
    pushAccounts();
  }

  // Only a title that shows the Inbox carries the unread count. With a
  // conversation open the count is unknown — not zero — and is left alone.
  const inbox = provider.inbox(title, url);
  if (!inbox) return;
  if (rec.checking) {
    // Loaded out of sight to be read and closed again: note the count and wait
    // for it to settle. endCheckIn() decides what it means.
    if (rec.checkSeen !== inbox.count) {
      rec.checkSeen = inbox.count;
      rec.checkTitleAt = Date.now();
    }
    rec.signedIn = true;
    armCheckSettle(id);
    return;
  }
  rec.signedIn = true;
  rec.signedOutTold = false; // signed in again: the next time it ends is news
  rec.count = inbox.count;
  rec.countKnown = true;
  rec.countStale = false;

  if (provider.feed) {
    // An Inbox is showing again after a sign-in: ask the feed now, so the mark does not wait for the next poll.
    if (rec.feedState === 'signed out') pollFeed(id);
    if (rec.titleCount !== undefined && inbox.count > rec.titleCount) pollFeed(id, { retries: 2 });
    rec.titleCount = inbox.count;
  } else {
    // No feed to ask: new mail is a rise in this count (see riseStep).
    const fresh = riseStep(rec.rise, inbox.count, Date.now());
    if (fresh) showToast(id, `${fresh} new message${fresh > 1 ? 's' : ''}`);
  }
  updateBadge();
  pushAccounts();
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

function addAccount(providerId) {
  const provider = PROVIDERS[providerId] || PROVIDERS.gmail;
  const id = 'a' + crypto.randomBytes(6).toString('hex');
  settings.accounts.push({ id, provider: provider.id, label: provider.short || provider.name, notify: { count: true, sound: true, banner: true } });
  ensureRecord(id);
  switchTo(id);
  saveSettings(); // persist newly added account immediately
  return id;
}

function reorderAccount(id, direction) {
  if (direction !== 'up' && direction !== 'down') return false;
  const next = reorderAccounts(settings.accounts, id, direction);
  if (!next) return false;
  settings.accounts = next;
  saveSettings();
  pushAccounts();
  return true;
}

// One of an account's notification switches. Returns the account's switches.
const NOTIFY_KEYS = ['count', 'sound', 'banner'];
function setAccountPref(id, key, value) {
  const acct = accountRecord(id);
  if (!acct || !NOTIFY_KEYS.includes(key) || typeof value !== 'boolean') return null;
  acct.notify = { ...acct.notify, [key]: value };
  saveSettings();
  pushAccounts();
  return acct.notify;
}

// What an account is called on a banner and on the icon's menu: its name where
// it has one, else its address.
function accountTitle(acct) {
  return cleanName(acct.name) || acct.label;
}

// An account's name and its colour, as typed and picked in Settings. Either may
// be left out to stay as it is; empty means "none". The address is not touched:
// it is what tells the account apart, and what it signs in with.
function describeAccount(id, change) {
  const acct = accountRecord(id);
  if (!acct || !change || typeof change !== 'object') return null;
  if (change.name !== undefined) {
    const name = cleanName(change.name);
    if (name) acct.name = name;
    else delete acct.name;
  }
  if (change.color !== undefined) {
    const color = cleanColor(change.color);
    if (color) acct.color = color;
    else delete acct.color;
  }
  saveSettings();
  pushAccounts();
  return { name: cleanName(acct.name) || null, color: cleanColor(acct.color) };
}

async function removeAccount(id) {
  const acct = accountRecord(id);
  const rec = views.get(id);
  if (!acct || !rec || removingAccounts.has(id)) return;
  // Removing wipes the saved sign-in, so a mis-click must not be enough.
  const { response } = await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
    type: 'warning',
    buttons: ['Remove', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: 'Remove account',
    message: `Remove ${acct.label} from ${APP_NAME}?`,
    detail: 'Its saved sign-in is cleared. Your mailbox is not affected; you can add the account again at any time.',
  });
  if (response !== 0 || accountRecord(id) !== acct || removingAccounts.has(id)) return;
  const ses = sessionFor(id);
  removingAccounts.add(id);
  try {
    disarmSleep(id);
    clearTimeout(rec.checkTimer);
    clearTimeout(rec.settleTimer);
    clearTimeout(rec.signInTimer);
    clearProbeTimers(rec);
    rec.checkTimer = rec.settleTimer = rec.signInTimer = null;
    for (const popup of BrowserWindow.getAllWindows()) {
      if (!popup.isDestroyed() && popup.webContents.session === ses) popup.destroy();
    }
    if (rec.view) {
      if (win && !win.isDestroyed() && !rec.checking) win.contentView.removeChildView(rec.view);
      rec.view.webContents.close();
      rec.view = null;
    }
    rec.checking = false;
    await ses.closeAllConnections();
    await Promise.all([ses.clearStorageData(), ses.clearCache()]);
  } catch {
    dialog.showErrorBox('Could not remove account', 'The saved session could not be cleared. Try removing the account again.');
    reconcile();
    pushAccounts();
    return;
  } finally {
    removingAccounts.delete(id);
  }
  clearInterval(rec.pollTimer);
  sessionToAccount.delete(ses);
  views.delete(id);
  settings.accounts = settings.accounts.filter((a) => a.id !== id);
  if (settings.composeFrom === id) settings.composeFrom = null; // a removed account cannot be the one mailto: links open in
  if (settings.activeId === id) {
    settings.activeId = settings.accounts.length ? settings.accounts[0].id : null;
    if (settings.activeId) switchTo(settings.activeId);
  }
  saveSettings();
  pushAccounts();
  updateBadge();
}

function toggleSidebar() {
  settings.sidebarCollapsed = !settings.sidebarCollapsed;
  saveSettings();
  layout();
  pushAccounts();
}

function showAccountMenu(id, x, y) {
  const rec = views.get(id);
  if (!rec) return;
  const loaded = !!rec.view && !rec.checking;
  const items = [{ label: loaded ? 'Reload' : 'Load', click: () => (loaded ? rec.view.webContents.reload() : switchTo(id)) }];
  const canSleep = loaded && id !== settings.activeId && (!!providerOf(id).feed || (settings.sleepAccounts && settings.dozeOthers));
  if (canSleep) items.push({ label: 'Sleep now', click: () => sleepView(id, { manual: true }) });
  if (providerOf(id).avatar) items.push({ label: 'Refresh avatar', click: () => refreshAvatar(id) });
  items.push({ type: 'separator' }, { label: 'Remove account…', click: () => removeAccount(id) });
  Menu.buildFromTemplate(items).popup({ window: win, x, y });
}

// "Add an account": which mail service. A native menu, so it costs nothing
// until it is opened. (Behind a seam like the toasts, so tests can record the
// request instead of putting a menu on the user's screen.)
let providerMenu = (x, y) => {
  if (!win || win.isDestroyed()) return;
  Menu.buildFromTemplate(
    PROVIDER_ORDER.filter((id) => PROVIDERS[id]).map((id) => ({
      label: PROVIDERS[id].name,
      icon: dotImage(PROVIDERS[id].color),
      click: () => addAccount(id),
    })),
  ).popup({ window: win, x, y });
};

// ---------------------------------------------------------------------------
// Where URLs may go
// ---------------------------------------------------------------------------

function openExternally(url, inBackground) {
  const target = webUrl(url);
  if (!target) return;
  trace('browser', describeLink(target.href));
  openInBrowser(target.href, process.platform === 'darwin' ? { activate: !inBackground } : undefined);
}

function accountIdFor(wc) {
  const mapped = wc && wc.session ? sessionToAccount.get(wc.session) : null;
  if (mapped && views.has(mapped)) return mapped;
  for (const [id, rec] of views) {
    if (rec.view && rec.view.webContents === wc) return id;
  }
  return null;
}

const providerForWebContents = (wc) => {
  const id = accountIdFor(wc);
  return id && !removingAccounts.has(id) ? providerOf(id) : null;
};

// ---------------------------------------------------------------------------
// "Send email from" — a mailto: link from outside the app
// ---------------------------------------------------------------------------

const PICKER_WIDTH = 340;
let pickerMailTo = null; // the link the picker is about
let pickerFocusedAt = 0;

function closePicker() {
  const picker = pickerWin;
  pickerWin = null;
  pickerMailTo = null;
  if (picker && !picker.isDestroyed()) picker.destroy();
}

function setComposeFrom(id) {
  settings.composeFrom = accountRecord(id) ? id : null;
  saveSettings();
  pushAccounts();
  return settings.composeFrom;
}

const pickerAccounts = () =>
  accountsPayload().map(({ id, label, name, ring, avatar, color, providerName, providerColor, mark }) => ({ id, label, name, ring, avatar, color, providerName, providerColor, mark }));

// A mailto: link from outside the app. Where there is a choice to make, a
// small picker appears over the top of the window — unless an account is set
// to always be used, or only one exists.
function mailToFromOutside(mailtoUrl) {
  const chosen = accountRecord(settings.composeFrom) ? settings.composeFrom : null;
  if (!chosen && settings.accounts.length > 1) return showComposePicker(mailtoUrl);
  closePicker();
  const only = accountRecord(chosen || settings.accounts[0]?.id);
  if (only) return openMailTo(mailtoUrl, null, only.id);
  focusApp(); // no account yet: the welcome screen is what there is to show
}

function showComposePicker(mailtoUrl) {
  closePicker();
  focusApp(); // the picker sits over the window, so the window has to be up
  pickerMailTo = mailtoUrl;
  pickerFocusedAt = 0;
  const picker = new BrowserWindow({
    width: PICKER_WIDTH,
    height: 240, // sized to its content just before it is shown
    useContentSize: true,
    show: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    parent: win && !win.isDestroyed() ? win : undefined, // stays above the main window, and goes with it when it is minimized
    backgroundColor: '#1b1d23',
    title: 'Send email',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preloads', 'shell.js'), sandbox: true },
  });
  pickerWin = picker;
  picker.setMenu(null);
  picker.once('ready-to-show', async () => {
    const height = await picker.webContents.executeJavaScript('Math.ceil(document.body.getBoundingClientRect().bottom)').catch(() => 0);
    if (pickerWin !== picker || picker.isDestroyed() || !height) return;
    picker.setContentSize(PICKER_WIDTH, height);
    placePicker(height);
    trace('mailto', 'asking which account', describeLink(pickerMailTo));
    (DIAGNOSTIC ? picker.showInactive() : picker.show());
  });
  // Clicking anywhere else lets it go — but only once it has had focus to
  // lose, so one that appears behind another window is not gone unseen.
  picker.on('focus', () => {
    pickerFocusedAt = Date.now();
  });
  picker.on('blur', () => {
    if (pickerWin === picker && pickerFocusedAt && Date.now() - pickerFocusedAt > 300) closePicker();
  });
  picker.on('closed', () => {
    if (pickerWin === picker) closePicker();
  });
  picker.loadFile(path.join(__dirname, 'picker', 'index.html'));
}

// Over the top of the main window, centred, and kept on screen.
function placePicker(height) {
  if (!pickerWin || pickerWin.isDestroyed() || !win || win.isDestroyed()) return;
  const main = win.getBounds();
  const area = screen.getDisplayMatching(main).workArea;
  const clamp = (value, low, high) => Math.min(Math.max(value, low), high);
  const x = clamp(Math.round(main.x + (main.width - PICKER_WIDTH) / 2), area.x + 8, area.x + area.width - PICKER_WIDTH - 8);
  const y = clamp(main.y + TITLEBAR_H + 12, area.y + 8, area.y + area.height - height - 8);
  pickerWin.setPosition(x, y, false);
}

// ---------------------------------------------------------------------------
// Default mail app (Windows)
// ---------------------------------------------------------------------------

// reg.exe straight from Windows, whatever the PATH says.
const reg = (args) =>
  new Promise((resolve) => {
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    execFile(exe, [...args, '/reg:64'], { windowsHide: true, timeout: 10000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, text: String(stdout || '') + String(stderr || '') });
    });
  });

// Writes every entry ([key, value name, data]); the first failure is returned.
async function writeRegistryEntries(entries) {
  for (const [key, value, data] of entries) {
    const args = ['add', 'HKCU\\' + key, '/f'];
    if (value) args.push('/v', value);
    args.push('/t', typeof data === 'number' ? 'REG_DWORD' : 'REG_SZ', '/d', String(data));
    const result = await reg(args);
    if (!result.ok) return `${key}: ${result.text.trim()}`;
  }
  return null;
}

// Puts Minimail on Windows' list of mail apps (src/mailclient.js has the
// keys): the first time an installed build runs, and again after an update,
// which a stamp keeps track of. Nothing here makes it the default — Windows
// guards that choice — only able to be chosen.
let registering = null; // the attempt in progress
function registerMailClient() {
  if (process.platform !== 'win32' || !app.isPackaged || DIAGNOSTIC) return Promise.resolve(false);
  if (!registering) {
    registering = (async () => {
      const stamp = `${app.getVersion()}|${process.execPath}`;
      const done = await reg(['query', `HKCU\\${CLIENT_KEY}\\InstallInfo`, '/v', 'Build']);
      if (done.ok && done.text.includes(stamp)) return true;
      const entries = mailClientEntries({ exe: process.execPath, description: 'One window for all your web mail' });
      const failure = await writeRegistryEntries([...entries, [`${CLIENT_KEY}\\InstallInfo`, 'Build', stamp]]);
      registering = null; // an attempt that failed is tried again next time
      if (failure) log('[mail] could not register as a mail app —', failure);
      else trace('mail app', 'registered with Windows');
      return !failure;
    })();
  }
  return registering;
}

// Linux: the .deb puts minimail.desktop, which handles mailto:, among the
// system's apps, and xdg-settings can then make it the default. An AppImage
// has no such file unless a tool like AppImageLauncher made one.
function linuxDesktopFile() {
  const home = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  const dirs = [home, ...(process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':')];
  return dirs.some((dir) => dir && fs.existsSync(path.join(dir, 'applications', 'minimail.desktop')));
}

async function mailStatus() {
  if (process.platform === 'linux') {
    if (!app.isPackaged) return { supported: true, os: 'linux', dev: true };
    if (!linuxDesktopFile()) return { supported: false };
    return { supported: true, os: 'linux', registered: true, default: app.isDefaultProtocolClient('mailto') };
  }
  // macOS lets an app make itself the default for a link, as Linux does, with no file needed.
  if (IS_MAC) {
    if (!app.isPackaged) return { supported: true, os: 'mac', dev: true };
    return { supported: true, os: 'mac', registered: true, default: app.isDefaultProtocolClient('mailto') };
  }
  if (process.platform !== 'win32') return { supported: false };
  // An unpacked run (development, the tests) must not touch the real registration.
  if (!app.isPackaged) return { supported: true, os: 'win', registered: false, dev: true };
  const registered = await registerMailClient();
  return { supported: true, os: 'win', registered, default: registered && app.isDefaultProtocolClient('mailto') };
}

// Opens Windows' own Settings on the page that makes this app the default.
// Linux lets an app make itself the default (xdg-settings), so there it is done here.
async function makeDefaultMailApp() {
  if (process.platform === 'linux') return app.isPackaged && linuxDesktopFile() && app.setAsDefaultProtocolClient('mailto');
  if (IS_MAC) return app.isPackaged && app.setAsDefaultProtocolClient('mailto'); // unpacked, it would be the bare Electron.app
  if (process.platform !== 'win32' || !app.isPackaged) return false;
  if (!(await registerMailClient())) return false;
  return await openInBrowser(`ms-settings:defaultapps?registeredAppUser=${APP_NAME}`).then(
    () => true,
    () => false,
  );
}

// A page that is loaded only to be read (a check, see "dozing") belongs to
// nobody: it is not in the window, and it may not put anything on screen.
const isCheckPage = (wc) => {
  for (const rec of views.values()) if (rec.checking && rec.view && rec.view.webContents === wc) return true;
  return false;
};

// Windows a compose link was opened in. They start out empty, so they must not
// be swept up with the empty popups a page leaves behind (see closeIfEmptyPopup).
const composeWindows = new WeakSet();

// mailto: links open a compose window. Clicked inside a mail page, it is that
// page's account; from outside the app, the account is the picker's choice
// (mailToFromOutside) or `accountId`.
function openMailTo(mailtoUrl, wc, accountId = null) {
  const id = accountId || (wc ? accountIdFor(wc) : settings.activeId);
  const acct = accountRecord(id);
  if (!acct || removingAccounts.has(id)) return trace('mailto', 'no account', String(id));
  const provider = providerOf(id);
  const rec = views.get(id);
  const slot = provider.mailboxFromUrl?.(wc?.getURL()) ?? mailboxSlot(id);
  const composeFor = (host) => provider.compose?.(mailtoUrl, host, slot);
  const compose = composeFor(hostOf(wc?.getURL()) || rec?.host);
  if (!compose || classifyUrl(compose, provider) !== 'app') {
    trace('mailto', id, 'this service has no compose link');
    return focusApp(id);
  }

  const popup = new BrowserWindow({
    width: 640,
    height: 560,
    parent: win && !win.isDestroyed() ? win : undefined,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#141519',
    webPreferences: { session: sessionFor(id) },
  });
  popup.setMenu(null);
  composeWindows.add(popup.webContents);
  popup.once('ready-to-show', () => (DIAGNOSTIC ? popup.showInactive() : popup.show()));
  const signedIn = provider.feed ? !!rec && rec.feedState === 'ok' : !!rec && rec.signedIn;
  trace('mailto', id, signedIn ? 'compose' : 'sign-in first', describeLink(mailtoUrl));
  debug('[mailto]', id, signedIn ? 'opening compose' : 'opening sign-in');
  // A service whose compose link is safe to open cold (composeCold) is opened
  // directly unless the session is known to be signed out.
  const onSignInPage = !!(rec && rec.view && rec.host && !provider.mailHosts.includes(rec.host));
  if (signedIn || (provider.composeCold && !onSignInPage)) return popup.loadURL(compose).catch(() => {});

  // Not signed in (or unknown). Loading the compose link cold gets thrown out
  // to a marketing page, so open the service, let the user sign in, and load
  // the compose once the mail app itself is up — once, not on every load.
  let opened = false;
  popup.webContents.on('did-finish-load', () => {
    const url = popup.webContents.getURL();
    const host = hostOf(url);
    const selectedSlot = provider.mailboxFromUrl?.(url);
    const destination = provider.mailboxFromUrl && selectedSlot !== slot ? null : composeFor(host);
    if (!opened && !popup.isDestroyed() && provider.mailHosts.includes(host) && destination && classifyUrl(destination, provider) === 'app') {
      opened = true;
      popup.loadURL(destination).catch(() => {});
    }
  });
  popup.loadURL(provider.startForMailbox?.(slot) || provider.start).catch(() => {});
}

// When a person last clicked or typed in a page. Nothing says whether a
// navigation was their doing; input just before it is a good sign (Chromium
// keeps a click "active" for about five seconds as well).
const lastInput = new WeakMap(); // web contents -> when the last key or mouse input reached the page
const guestInfo = new WeakMap(); // a popup's web contents -> { openedAt, byUser }
const MOUSE_INPUT = ['mouseDown', 'mouseUp', 'mouseWheel', 'contextMenu']; // the pointer passing over a page, or leaving it, is not input
const INPUT_FRESH_MS = 5000;
const POPUP_FRESH_MS = 15000;
const recentlyUsed = (wc) => Date.now() - (lastInput.get(wc) || 0) < INPUT_FRESH_MS;
const userInitiated = (wc) => {
  if (recentlyUsed(wc)) return true;
  const guest = guestInfo.get(wc);
  return !!guest && guest.byUser && Date.now() - guest.openedAt < POPUP_FRESH_MS;
};

// A popup that was opened for an address we then sent elsewhere — to the
// browser, to a compose window — has nothing left to show: close it, unless
// its page gets something to show in the meantime. One that already shows a
// page keeps it.
function closeIfEmptyPopup(wc) {
  const popup = wc && !wc.isDestroyed() ? BrowserWindow.fromWebContents(wc) : null;
  if (!popup || popup === win || popup === settingsWin || popup === pickerWin || composeWindows.has(wc)) return;
  setTimeout(() => {
    if (!popup.isDestroyed() && isBlankUrl(popup.webContents.getURL())) popup.close();
  }, 300);
}

function wireNavigation(wc) {
  const isAppChrome = () => wc === (win && win.webContents) || wc === (settingsWin && settingsWin.webContents) || wc === (pickerWin && pickerWin.webContents);

  wc.setWindowOpenHandler(({ url, disposition }) => {
    const provider = providerForWebContents(wc);
    if (isAppChrome() || !provider || isCheckPage(wc)) return { action: 'deny' };
    const target = unwrapGoogleRedirect(url);
    const kind = classifyUrl(target, provider);
    trace('window.open', kind, describeLink(url));
    if (kind === 'blocked') return { action: 'deny' };
    if (kind === 'mailto') {
      openMailTo(target, wc);
      return { action: 'deny' };
    }
    if (kind === 'external') {
      openExternally(target, disposition === 'background-tab');
      return { action: 'deny' };
    }
    // …except a sign-in page, which is no window's business but the account's.
    if (kind === 'app' && isSignInUrl(target, provider)) {
      trace('window.open', 'sign-in', 'in the account itself');
      showInAccount(accountIdFor(wc), target);
      return { action: 'deny' };
    }
    // 'download' opens hidden: the window's only job is to start the download,
    // after which startDownload() closes it. 'app' and 'blank' open normally.
    const options = { autoHideMenuBar: true, backgroundColor: '#141519' };
    if (kind === 'download') options.show = false;
    return { action: 'allow', overrideBrowserWindowOptions: options };
  });

  wc.on('will-navigate', (e, url) => {
    const provider = providerForWebContents(wc);
    if (isAppChrome() || !provider) {
      e.preventDefault(); // the shell, Settings and the picker never leave their local page
      return;
    }
    const target = unwrapGoogleRedirect(url);
    const kind = classifyUrl(target, provider);
    if (kind === 'app' || kind === 'blank') return;
    e.preventDefault();
    trace('navigate', kind, describeLink(url));
    if (isCheckPage(wc)) return;
    if (kind === 'download') return wc.downloadURL(target); // save the file instead of replacing the page
    if (kind === 'mailto') openMailTo(target, wc);
    else if (kind === 'external') openExternally(target);
    closeIfEmptyPopup(wc); // whatever this window was opened for now happens elsewhere
  });

  wc.on('will-redirect', (e) => {
    if (!e.isMainFrame) return;
    const provider = providerForWebContents(wc);
    if (isAppChrome() || !provider) return e.preventDefault();
    const target = unwrapGoogleRedirect(e.url);
    const kind = classifyUrl(target, provider);
    if (kind === 'app') return;
    e.preventDefault();
    if (isCheckPage(wc)) return;
    // A redirect that follows a click is part of the click. One a page starts
    // on its own (a signed-out session bounced to a marketing site) stays stopped.
    const clicked = userInitiated(wc);
    trace('redirect', kind, clicked ? 'after input' : 'not asked for', describeLink(e.url));
    if (kind === 'download') return wc.downloadURL(e.url);
    if (clicked && kind === 'external') openExternally(target);
    else if (clicked && kind === 'mailto') openMailTo(target, wc);
    closeIfEmptyPopup(wc);
  });

  wc.on('did-create-window', (popup, details) => {
    popup.setMenu(null); // popups would otherwise carry Electron's default menu behind Alt
    guestInfo.set(popup.webContents, { openedAt: Date.now(), byUser: recentlyUsed(wc) });
    const provider = providerForWebContents(wc);
    if (!provider || classifyUrl(details.url, provider) !== 'download') return;
    downloadShells.add(popup);
    popup.once('closed', () => downloadShells.delete(popup));
    setTimeout(() => {
      if (!popup.isDestroyed()) popup.close(); // nothing was downloaded: don't leak a hidden window
    }, 30000).unref?.();
  });
}

function showContextMenu(wc, params) {
  const provider = providerForWebContents(wc);
  const items = [];
  const add = (...entries) => items.push(...entries);
  const sep = () => {
    const last = items[items.length - 1];
    if (last && last.type !== 'separator') items.push({ type: 'separator' });
  };

  if (params.linkURL) {
    const target = unwrapGoogleRedirect(params.linkURL);
    if (provider && classifyUrl(target, provider) === 'mailto') add({ label: 'Send email', click: () => openMailTo(target, wc) });
    else if (webUrl(target)) add({ label: 'Open link in browser', click: () => openExternally(target) });
    add({ label: 'Copy link address', click: () => clipboard.writeText(target) });
  }
  if (params.srcURL && params.mediaType === 'image') {
    const kind = classifyUrl(params.srcURL, provider || undefined);
    sep();
    if (kind === 'external') add({ label: 'Open image in browser', click: () => openExternally(params.srcURL) });
    add({ label: 'Copy image', click: () => wc.copyImageAt(params.x, params.y) });
    if (/^https?:/i.test(params.srcURL)) add({ label: 'Save image', click: () => wc.downloadURL(params.srcURL) }); // lands in Downloads, with a toast
  }
  if (params.isEditable) {
    const flags = params.editFlags;
    sep();
    add(
      { label: 'Cut', role: 'cut', enabled: flags.canCut },
      { label: 'Copy', role: 'copy', enabled: flags.canCopy },
      { label: 'Paste', role: 'paste', enabled: flags.canPaste },
      { label: 'Select all', role: 'selectAll', enabled: flags.canSelectAll },
    );
  } else if (params.selectionText.trim()) {
    sep();
    add({ label: 'Copy', role: 'copy' }, { label: 'Select all', role: 'selectAll' });
  }
  if (!items.length) {
    // Nothing under the cursor to act on. (Gmail's own menus, e.g. on mail rows,
    // cancel this event and are unaffected.)
    const nav = wc.navigationHistory;
    if (!nav.canGoBack() && !nav.canGoForward()) return;
    if (nav.canGoBack()) add({ label: 'Back', click: () => nav.goBack() });
    if (nav.canGoForward()) add({ label: 'Forward', click: () => nav.goForward() });
    add({ label: 'Reload', click: () => wc.reload() });
  }
  const owner = BrowserWindow.fromWebContents(wc) || win; // account views belong to no window of their own
  Menu.buildFromTemplate(items).popup(owner ? { window: owner } : {});
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------

// Find in the page being looked at. The box is in the shell's own bar, the one
// strip no account view covers; the looking itself is Chromium's, in the page.
// Minimail passes the text along and reports where the page has got to.
let findIn = null; // the page being searched
let findText = '';

function startFind(wc) {
  if (!wc || wc.isDestroyed() || !win || win.isDestroyed()) return;
  if (findIn !== wc) {
    endFind({ refocus: false });
    findIn = wc;
    wc.once('destroyed', () => {
      if (findIn === wc) endFind({ refocus: false });
    });
  }
  win.webContents.focus(); // the box is part of the shell's own page
  win.webContents.send('find:show');
  if (findText) typeFind(findText);
}

function typeFind(text) {
  findText = String(text || '');
  if (!findIn || findIn.isDestroyed() || !win || win.isDestroyed()) return;
  if (!findText) return win.webContents.send('find:result', { ordinal: 0, matches: 0 });
  findIn.findInPage(findText, { forward: true, findNext: true, matchCase: false });
}

function stepFind(direction) {
  if (!findIn || findIn.isDestroyed() || !findText) return;
  findIn.findInPage(findText, { forward: direction !== 'backward', findNext: false, matchCase: false });
}

// The box goes, and what was found is no longer marked in the page. The focus
// goes back to the page, unless it is on its way out of sight.
function endFind({ refocus = true } = {}) {
  const wc = findIn;
  findIn = null;
  findText = '';
  if (wc && !wc.isDestroyed()) {
    wc.stopFindInPage('clearSelection');
    if (refocus) wc.focus();
  }
  if (win && !win.isDestroyed()) win.webContents.send('find:hidden');
}

function handleKey(event, input, wc) {
  if (input.type !== 'keyDown' || input.isAutoRepeat || wc.isDestroyed()) return;
  if (wc.getURL().startsWith('devtools:')) return;
  const ctrl = input.control || input.meta;
  const key = input.key.toLowerCase();
  const appChrome = wc === (win && win.webContents) || wc === (settingsWin && settingsWin.webContents);

  if (ctrl && !input.alt && !input.shift && input.key >= '1' && input.key <= '9') {
    const acct = settings.accounts[Number(input.key) - 1];
    if (acct) {
      switchTo(acct.id);
      event.preventDefault();
    }
  } else if (ctrl && input.shift && !input.alt && key === 'b') {
    // Mail pages own their shortcuts. Focus can change before an async DOM
    // probe returns, so only handle this shortcut in the Minimail shell.
    if (wc === (win && win.webContents)) {
      toggleSidebar();
      event.preventDefault();
    }
  } else if (ctrl && !input.alt && input.key === 'Tab' && wc !== (settingsWin && settingsWin.webContents)) {
    // (In Settings, Ctrl+Tab steps through its sections instead.)
    // The next account, or the previous one with Shift, in the sidebar's order.
    if (settings.accounts.length > 1) {
      const at = settings.accounts.findIndex((a) => a.id === settings.activeId);
      switchTo(settings.accounts[(at + (input.shift ? -1 : 1) + settings.accounts.length) % settings.accounts.length].id);
      event.preventDefault();
    }
  } else if (wc === (settingsWin && settingsWin.webContents) || wc === (pickerWin && pickerWin.webContents)) {
    if (ctrl && !input.alt && !input.shift && key === 'w' && wc === (settingsWin && settingsWin.webContents)) {
      settingsWin.close();
      event.preventDefault();
    }
    return; // Ctrl+R and the like do nothing in Settings or the picker: the account behind it is not what is being looked at
  } else if (ctrl && !input.alt && !input.shift && key === 'f') {
    // Find in the page being looked at — the mail window that has focus, else the active account.
    const page = appChrome ? views.get(settings.activeId)?.view?.webContents : wc;
    if (page && !page.isDestroyed()) {
      startFind(page);
      event.preventDefault();
    }
  } else if (input.alt && !ctrl && (input.key === 'ArrowLeft' || input.key === 'ArrowRight') && !appChrome) {
    // Back and forward in the page being looked at, as in a browser.
    const nav = wc.navigationHistory;
    const back = input.key === 'ArrowLeft';
    if (back ? nav.canGoBack() : nav.canGoForward()) {
      if (back) nav.goBack();
      else nav.goForward();
      event.preventDefault();
    }
  } else if (ctrl && !input.alt && !input.shift && key === 'w') {
    // As in a browser, Ctrl+W closes the window in front: a pop-out of its own, else the main one —
    // which, with "keep running" on, only leaves the screen (see the icon next to the clock).
    const owner = BrowserWindow.fromWebContents(wc) || win;
    if (owner && !owner.isDestroyed()) {
      owner.close();
      event.preventDefault();
    }
  } else if (ctrl && !input.alt && (input.key === '+' || (!input.shift && (input.key === '=' || input.key === '-' || input.key === '0')))) {
    // Zoom the page being looked at — the mail window that has focus, else the active account.
    const page = appChrome ? views.get(settings.activeId)?.view?.webContents : wc;
    const accountId = page && accountIdFor(page);
    if (accountId && !page.isDestroyed()) {
      if (input.key === '0') setZoom(accountId, page, 1);
      else stepZoom(accountId, page, input.key === '-' ? 'out' : 'in');
      event.preventDefault();
    }
  } else if (input.key === 'F5' || (ctrl && !input.shift && key === 'r')) {
    // Reload what the user is actually looking at: the focused mail window if
    // so, otherwise the active account (the shortcut was pressed in our chrome).
    if (!appChrome) wc.reload();
    else {
      const rec = views.get(settings.activeId);
      if (rec && rec.view) rec.view.webContents.reload();
    }
    event.preventDefault();
  } else if (input.key === 'F12' || (ctrl && input.shift && key === 'i')) {
    wc.toggleDevTools();
    event.preventDefault();
  }
}

// ---------------------------------------------------------------------------
// Leaving: a page with unsaved changes, and quitting with something under way
// ---------------------------------------------------------------------------

// Both questions go through seams, so that a test run can answer them. One that
// does not is never asked anything: there is nobody to answer.
const dialogOwner = (preferred) => [preferred, win].find((w) => w && !w.isDestroyed() && w.isVisible());
const askIn = (ask, owner, options) => (owner ? ask(owner, options) : ask(options));

// Answered on the spot: Chromium waits for the answer. True = leave the page.
let askToLeave = (wc) => {
  if (DIAGNOSTIC) return true;
  return askIn(dialog.showMessageBoxSync, dialogOwner(BrowserWindow.fromWebContents(wc)), {
    type: 'warning',
    buttons: ['Keep editing', 'Leave anyway'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: APP_NAME,
    message: 'Leave without saving?',
    detail: 'This page says that it has changes which are not saved yet.',
  }) === 1;
};

let askToDropDownloads = async (count) => {
  if (DIAGNOSTIC) return true;
  const { response } = await askIn(dialog.showMessageBox, dialogOwner(), {
    type: 'warning',
    buttons: ['Keep downloading', 'Quit anyway'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: APP_NAME,
    message: count === 1 ? 'A download is still under way.' : `${count} downloads are still under way.`,
    detail: `Quitting ${APP_NAME} now cancels ${count === 1 ? 'it' : 'them'}.`,
  });
  return response === 1;
};

// A page may object to being left, as mail pages do over a draft they have not
// saved. Electron then keeps the page and says nothing, which looks like a
// close button that does not work: so the user is asked.
function wireUnload(wc) {
  wc.on('will-prevent-unload', (event) => {
    const popup = BrowserWindow.fromWebContents(wc);
    // Nobody is looking at a page that is only being read, or at a window that is only there for its download.
    if (isCheckPage(wc) || (popup && downloadShells.has(popup)) || askToLeave(wc)) event.preventDefault(); // preventing the objection, that is: the page goes
    else trace('page', 'kept open', 'it has unsaved changes');
  });
}

const downloadsUnderWay = () => reservedPaths.size; // a path is held for exactly as long as its download runs
const pageWindows = () => BrowserWindow.getAllWindows().filter((w) => w !== win && w !== settingsWin && w !== pickerWin && !w.isDestroyed());

// Closes one of the windows pages have opened. False if its page is to be kept.
const CLOSE_LIMIT_MS = 5000; // a page that hangs answers nothing: its window is then taken down
const closePageWindow = (w) =>
  new Promise((resolve) => {
    if (w.isDestroyed()) return resolve(true);
    const giveUp = setTimeout(() => !w.isDestroyed() && w.destroy(), CLOSE_LIMIT_MS);
    const settle = (gone) => {
      clearTimeout(giveUp);
      resolve(gone);
    };
    w.once('closed', () => settle(true));
    // After the listener in wireUnload(), which has put the question by now.
    w.webContents.once('will-prevent-unload', (event) => {
      if (!event.defaultPrevented) settle(false);
    });
    w.close();
  });

// Quitting closes every window at once, the main one with them. One window that
// stayed for its unsaved changes would then be all that is left: Minimail still
// running, with no way back into it. So whatever could stand in the way is
// settled first, while everything is still there, and only then does it quit.
let leaving = null; // null, 'asking', or 'going' once nothing stands in the way
const mustAskToLeave = () => leaving !== 'going' && (leaving === 'asking' || downloadsUnderWay() > 0 || pageWindows().length > 0);
async function leaveApp() {
  if (leaving) return;
  leaving = 'asking';
  let go = false;
  try {
    go = !downloadsUnderWay() || (await askToDropDownloads(downloadsUnderWay()));
    for (const w of go ? pageWindows() : []) {
      if (!(await closePageWindow(w))) {
        go = false;
        break;
      }
    }
  } finally {
    leaving = go ? 'going' : null;
  }
  if (go) app.quit();
}

// ---------------------------------------------------------------------------
// The icon next to the clock
// ---------------------------------------------------------------------------

let tray = null;
// Windows takes a packaged app's icon from its exe. Linux takes none from the
// binary, so its windows are given the picture itself.
function windowIcon() {
  if (process.platform === 'linux') return path.join(__dirname, '..', 'build', 'icon.png');
  return app.isPackaged ? undefined : path.join(__dirname, '..', 'build', 'icon.ico');
}

let quitting = false; // Quit was asked for: a window closing now is the app ending, not the window leaving the screen
// The icon goes through a seam like the banners, so that a test run can stand one in
// instead of putting an icon in the user's notification area.
let trayMaker = () => (DIAGNOSTIC ? null : new Tray(trayIcon(0)));
let trayLogo = null;
let trayGlyph = null;
// The menu bar's picture: an envelope drawn in black, at 1x and 2x, marked as a
// template so that macOS shows it light or dark to suit the menu bar.
function trayTemplate() {
  if (!trayGlyph) {
    trayGlyph = nativeImage.createEmpty();
    for (const scaleFactor of [1, 2]) trayGlyph.addRepresentation({ scaleFactor, buffer: envelopeGlyph(18 * scaleFactor) });
    trayGlyph.setTemplateImage(true);
  }
  return trayGlyph;
}

function trayIcon(total) {
  if (IS_MAC) return trayTemplate(); // the count goes beside it, as text (see updateTray)
  trayLogo = trayLogo || nativeImage.createFromPath(path.join(__dirname, 'shell', 'logo.png'));
  return trayImage(trayLogo, settings.showBadge === false ? 0 : total, Math.round(16 * screen.getPrimaryDisplay().scaleFactor));
}

let lastTrayIconKey = null;
let lastTrayTipKey = null;

function createTray() {
  if (tray || !trayMaker) return;
  tray = trayMaker();
  if (!tray) return;
  lastTrayIconKey = null;
  lastTrayTipKey = null;
  // A click opens the window, where the tray passes clicks on (Windows, and Linux
  // trays such as KDE's). A macOS menu bar icon opens its menu on any click instead.
  if (!IS_MAC) {
    tray.on('click', () => focusApp());
    tray.on('double-click', () => focusApp());
  }
  // Most Linux tray hosts (AppIndicator) never pass a click on: they show a menu
  // set ahead of time, so the menu is set there, and set again when it changes.
  // macOS takes the same menu.
  if (process.platform === 'linux' || IS_MAC) setInterval(refreshTrayMenu, 30000).unref?.(); // keeps a mute's end time in it current
  else tray.on('right-click', () => tray.popUpContextMenu(Menu.buildFromTemplate(trayMenu())));
  updateTray();
}

let lastTrayMenuKey = null;
function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  // With no click to open the window, the menu opens it.
  const template = [{ label: `Open ${APP_NAME}`, click: () => focusApp() }, { type: 'separator' }, ...trayMenu()];
  const key = JSON.stringify(template, (_k, v) => (typeof v === 'function' ? undefined : v));
  if (key === lastTrayMenuKey) return;
  lastTrayMenuKey = key;
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function updateTray() {
  if (!tray || tray.isDestroyed()) return;
  const { total, stale } = unreadTotal();
  const shown = settings.showBadge === false ? 0 : total;
  const scale = screen.getPrimaryDisplay().scaleFactor;
  // macOS: one black-and-clear glyph the menu bar colours itself, with the count as text beside it.
  const iconKey = IS_MAC ? `mac|${shown > 99 ? '99+' : shown || ''}` : `${shown > 99 ? 99 : shown}|${scale}`;
  if (iconKey !== lastTrayIconKey) {
    lastTrayIconKey = iconKey;
    if (IS_MAC) tray.setTitle(shown ? (shown > 99 ? '99+' : String(shown)) : '', { fontType: 'monospacedDigit' });
    else tray.setImage(trayIcon(total));
  }
  const tipKey = `${total}|${stale}`;
  if (tipKey !== lastTrayTipKey) {
    lastTrayTipKey = tipKey;
    tray.setToolTip(total ? `${APP_NAME} — ${stale ? '~' : ''}${formatCount(total)} unread` : APP_NAME);
  }
  if (process.platform === 'linux' || IS_MAC) refreshTrayMenu();
}

// Made afresh each time it is opened, so that it says what is true then.
function trayMenu() {
  const items = settings.accounts.map((a) => ({ label: accountTitle(a), click: () => focusApp(a.id) }));
  if (items.length) items.push({ type: 'separator' });
  const now = Date.now();
  const quiet = [];
  if (isMuted(settings.mutedUntil)) quiet.push({ label: 'Turn notifications back on', click: () => setMute(0) }, { type: 'separator' });
  for (const [minutes, text] of MUTE_CHOICES) quiet.push({ label: `Mute for ${text}`, click: () => setMute(now + minutes * 60000) });
  quiet.push({ label: 'Mute until I turn it back on', click: () => setMute(MUTE_UNTIL_TURNED_OFF) });
  items.push({ label: 'Notifications', submenu: quiet });
  // A newer release, where one was heard of: the line opens its page, and does nothing else.
  const release = releaseSummary();
  if (release.state === 'available') items.push({ label: `${APP_NAME} ${release.available} is available`, click: () => openReleasePage() });
  items.push({ label: 'Settings', click: () => { focusApp(); openSettings(); } }, { type: 'separator' }, { label: `Quit ${APP_NAME}`, click: () => app.quit() });
  return items;
}

// What the system does at login follows the switches; it is told again whenever one of them moves.
function syncLoginItem() {
  if (!app.isPackaged || DIAGNOSTIC) return;
  if (process.platform === 'linux') return syncAutostartFile();
  app.setLoginItemSettings({ openAtLogin: !!settings.launchOnStartup, args: loginItemArgs(settings) });
}

// Linux has no login item for Electron to set: desktops start what has a file
// in ~/.config/autostart. An AppImage runs from a mount that is gone once it
// ends, so the file names the AppImage itself (APPIMAGE), not this binary.
function syncAutostartFile() {
  const file = path.join(app.getPath('appData'), 'autostart', 'minimail.desktop');
  try {
    if (settings.launchOnStartup) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, autostartEntry({ exec: process.env.APPIMAGE || process.execPath, args: loginItemArgs(settings), name: APP_NAME }));
    } else {
      fs.rmSync(file, { force: true });
    }
  } catch (err) {
    log('[startup] could not update the autostart file —', err.message);
  }
}

// ---------------------------------------------------------------------------
// New releases
// ---------------------------------------------------------------------------

// The one request Minimail makes that is not to a mail service. Through a seam,
// so that a test run can answer for GitHub — and from a test run it is never
// made.
let releaseFetch = (url, options) => (DIAGNOSTIC ? Promise.reject(new Error('not from a test run')) : net.fetch(url, options));
let releaseAsking = false;
let releaseFirstAsk = null; // a minute into the run, and no sooner: the accounts are still loading before that
let releaseHourly = null; // looks every hour whether the day has come round again

const releaseTimeout = () => Number(process.env.MINIMAIL_RELEASE_MS) || 10000;
const releaseStartDelay = () => Number(process.env.MINIMAIL_RELEASE_START_MS) || 60000;

function releaseSummary() {
  return describeUpdate(settings.update, { on: settings.checkUpdates !== false, current: app.getVersion(), checking: releaseAsking, now: Date.now() });
}

// Asks GitHub which release is the newest, unless it was asked not long ago.
// `forced` is the "Check now" button, which waits for no day. With the switch
// off it is never asked. Returns what Settings is told.
async function askForRelease({ forced = false } = {}) {
  if (settings.checkUpdates === false || releaseAsking) return releaseSummary();
  const kept = keptState(settings.update);
  if (!forced && !shouldCheck({ on: true, checkedAt: kept.checkedAt, failedAt: kept.failedAt }, Date.now())) return releaseSummary();
  releaseAsking = true;
  pushAccounts(); // so that Settings can say that it is asking
  trace('update', 'ask', forced ? 'asked for by hand' : 'once a day');
  let outcome;
  try {
    const response = await releaseFetch(RELEASES_URL, { ...requestOptions(`${APP_NAME}/${app.getVersion()}`), signal: AbortSignal.timeout(releaseTimeout()) });
    if (!response.ok) outcome = { failed: `status ${response.status}` };
    else {
      const release = readRelease(await response.json());
      outcome = release ? { answer: { ...release, newer: isNewer(release.version, app.getVersion()) } } : { failed: 'the answer was not a release' };
    }
  } catch (err) {
    outcome = { failed: String((err && err.message) || err).slice(0, 80) };
  }
  releaseAsking = false;
  settings.update = afterAsk(settings.update, outcome, Date.now());
  saveSettings();
  trace('update', outcome.answer ? (outcome.answer.newer ? 'newer' : 'newest') : 'failed', outcome.answer ? outcome.answer.version : outcome.failed);
  pushAccounts();
  return releaseSummary();
}

// Opens the page of the newer release in the browser: all Minimail does about
// it. The page is the one that was kept with the answer, never one sent back.
async function openReleasePage() {
  const kept = keptState(settings.update);
  if (!kept.available || !kept.page) return false;
  await openInBrowser(kept.page);
  trace('update', 'open', kept.page);
  return true;
}

// Asks a minute into the run, then looks every hour whether the day has come
// round again. Never from a test run, and never with the switch off.
function scheduleReleaseCheck() {
  clearTimeout(releaseFirstAsk);
  clearInterval(releaseHourly);
  releaseFirstAsk = releaseHourly = null;
  if (DIAGNOSTIC || settings.checkUpdates === false) return;
  releaseFirstAsk = setTimeout(() => askForRelease(), releaseStartDelay());
  releaseHourly = setInterval(() => askForRelease(), 60 * 60 * 1000);
}

const TITLE_BAR = { color: '#17181c', symbolColor: '#c4c7cc', height: TITLEBAR_H };
// The frame of a window with our own title bar. Windows and Linux draw their
// buttons over its right end (titleBarOverlay); macOS keeps its traffic lights
// at the left, moved down so they sit in the middle of the 40px bar.
const TRAFFIC_LIGHTS = { x: 14, y: Math.round((TITLEBAR_H - 16) / 2) };
const titleBarFrame = () => (IS_MAC ? { titleBarStyle: 'hidden', trafficLightPosition: TRAFFIC_LIGHTS } : { titleBarStyle: 'hidden', titleBarOverlay: TITLE_BAR });

function createWindow() {
  // Where the window was last put, if that is still a place a window can be. A test run starts from the usual size.
  const placed = DIAGNOSTIC ? null : placeWindow(settings.winBounds, screen.getAllDisplays().map((display) => display.workArea));
  win = new BrowserWindow({
    ...(placed ? { x: placed.x, y: placed.y, width: placed.width, height: placed.height } : { width: 1200, height: 820 }),
    minWidth: 720,
    minHeight: 480,
    show: false,
    backgroundColor: '#141519',
    autoHideMenuBar: true,
    icon: windowIcon(),
    ...titleBarFrame(), // native window buttons stay (resize, snap and rounded corners intact), tinted to match our own bar
    webPreferences: { preload: path.join(__dirname, 'preloads', 'shell.js'), sandbox: true },
  });
  win.setMenu(null);
  for (const ev of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, layout);
  // Where the window is, kept as it is moved and resized, and saved once it has stopped.
  const noteBounds = () => {
    if (!win || win.isDestroyed()) return;
    settings.winBounds = { ...win.getNormalBounds(), maximized: win.isMaximized() }; // the un-maximized place, so it comes back there
    scheduleSaveSettings();
  };
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) win.on(ev, noteBounds);
  if (!DIAGNOSTIC) {
    win.on('hide', () => windowSeen(false));
    win.on('minimize', () => windowSeen(false));
    win.on('show', () => windowSeen(true));
    win.on('restore', () => windowSeen(true));
  }
  // Windows shutting down or signing out sends no before-quit: write any change still waiting to be saved.
  win.on('session-end', () => {
    log('[quit] Windows session ending');
    saveSettings();
  });
  // Hiding the window takes its taskbar button away, overlay badge and all: put the badge back on it.
  win.on('show', () => {
    lastWinBadgeKey = null;
    updateBadge();
  });
  win.on('close', (event) => {
    // With "keep running" on, the X and Ctrl+W only take the window out of sight: Minimail goes on
    // checking for mail, the icon next to the clock is the way back in, and quitting is on its menu.
    // On macOS that is how every app behaves: the Dock icon brings the window back, and Cmd+Q quits.
    if (!quitting && ((IS_MAC && !DIAGNOSTIC) || (settings.closeToTray && tray && !tray.isDestroyed()))) {
      event.preventDefault();
      // A full-screen window hidden as it is would leave its own empty Space behind: leave full screen first.
      if (win.isFullScreen()) {
        win.once('leave-full-screen', () => win && !win.isDestroyed() && win.hide());
        win.setFullScreen(false);
      } else win.hide();
    } else if (mustAskToLeave()) {
      event.preventDefault(); // this close ends the app: see leaveApp()
      leaveApp();
    }
  });
  win.on('closed', () => {
    win = null;
    app.quit(); // closing the main window closes the app, whatever popups are still open
  });
  win.loadFile(path.join(__dirname, 'shell', 'index.html'));
  // A test run shows its window without taking focus: it must not interrupt what the user is doing.
  // The measurement rig keeps it hidden altogether unless its plan says otherwise.
  win.once('ready-to-show', () => {
    windowReady = true;
    if (DIAGNOSTIC === '--bench') return;
    if (DIAGNOSTIC) win.showInactive();
    else {
      // Started by Windows with the window done away with (see loginItemArgs), it stays out of sight.
      if (START_HIDDEN && settings.closeToTray && tray) showMaximized = !!placed?.maximized; // for when the icon brings it in
      else {
        if (placed?.maximized) win.maximize(); // it was maximized when it was last closed
        win.show();
      }
      if (pendingMailTo) {
        const mailto = pendingMailTo;
        pendingMailTo = null;
        setTimeout(() => mailToFromOutside(mailto), 150).unref?.();
      }
    }
  });
}

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (settingsWin.isMinimized()) settingsWin.restore();
    settingsWin.focus();
    return;
  }
  // One size whichever section is showing, so the window does not jump as they are switched between:
  // the section pane scrolls when there is more of it. Never taller than the screen it opens on.
  const workArea = screen.getDisplayMatching(win && !win.isDestroyed() ? win.getBounds() : screen.getPrimaryDisplay().bounds).workAreaSize;
  settingsWin = new BrowserWindow({
    width: SETTINGS_W, // the section pane is then wide enough for an address beside its three switches
    height: Math.min(SETTINGS_H, workArea.height - 40),
    minWidth: SETTINGS_W,
    minHeight: 420,
    useContentSize: true,
    parent: win && !win.isDestroyed() ? win : undefined,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#141519',
    title: `${APP_NAME} Settings`,
    icon: windowIcon(),
    ...titleBarFrame(),
    webPreferences: { preload: path.join(__dirname, 'preloads', 'shell.js'), sandbox: true },
  });
  settingsWin.setMenu(null);
  settingsWin.once('ready-to-show', () => {
    if (settingsWin && !settingsWin.isDestroyed()) (DIAGNOSTIC ? settingsWin.showInactive() : settingsWin.show());
  });
  // Back from Windows' own Settings, where the default mail app is chosen: the answer may have changed.
  settingsWin.on('focus', () => {
    const target = settingsWin;
    mailStatus().then((status) => {
      if (settingsWin === target && target && !target.isDestroyed()) target.webContents.send('mail:status', status);
    });
  });
  settingsWin.on('closed', () => {
    settingsWin = null;
  });
  settingsWin.loadFile(path.join(__dirname, 'settings', 'index.html'));
}

// ---------------------------------------------------------------------------
// IPC — only our own shell/settings pages carry the preload, and nothing else
// is allowed through.
// ---------------------------------------------------------------------------

const SHELL_URL = pathToFileURL(path.join(__dirname, 'shell', 'index.html')).href;
const SETTINGS_URL = pathToFileURL(path.join(__dirname, 'settings', 'index.html')).href;
const PICKER_URL = pathToFileURL(path.join(__dirname, 'picker', 'index.html')).href;
const trusted = (e) => {
  const url =
    e.sender === win?.webContents ? SHELL_URL
    : e.sender === settingsWin?.webContents ? SETTINGS_URL
    : e.sender === pickerWin?.webContents ? PICKER_URL
    : null;
  const frame = e.senderFrame;
  return !!url && !!frame && frame === e.sender.mainFrame && frame.url === url;
};
// A throwing handler must not take anything down with it: log it and move on.
const ipcHandle = (channel, fn) =>
  ipcMain.handle(channel, async (e, ...args) => {
    if (!trusted(e)) return undefined;
    try {
      return await fn(...args);
    } catch (err) {
      log('[ipc]', channel, String(err));
      return undefined;
    }
  });
const ipcOn = (channel, fn) =>
  ipcMain.on(channel, (e, ...args) => {
    if (trusted(e)) fn(...args);
  });

const PREF_KEYS = ['showBadge', 'prefetchAccounts', 'sleepAccounts', 'sleepWhenAway', 'dozeOthers', 'launchOnStartup', 'closeToTray', 'startHidden', 'checkUpdates'];

function setPref(key, value) {
  if (key === 'sleepMinutes' && SLEEP_MINUTES_CHOICES.includes(Number(value))) {
    settings.sleepMinutes = Number(value);
    for (const id of views.keys()) disarmSleep(id);
    clearTimeout(awayTimer);
    awayTimer = null;
    reconcile();
    saveSettings();
    pushAccounts();
    return publicPrefs();
  }
  if (PREF_KEYS.includes(key) && typeof value === 'boolean') {
    settings[key] = value;
    if ((key === 'launchOnStartup' || key === 'closeToTray' || key === 'startHidden') && app.isPackaged) syncLoginItem();
    if (key === 'checkUpdates') scheduleReleaseCheck();
    if (key === 'showBadge') updateBadge();
    if (key === 'sleepAccounts' || key === 'sleepWhenAway' || key === 'dozeOthers') sleepPrefsChanged(key);
    saveSettings();
    pushAccounts();
  }
  return publicPrefs();
}

// One of the three unloading switches moved. Going on only starts timers
// (reconcile()); going off also undoes what it had done.
function sleepPrefsChanged(key) {
  if (key === 'sleepAccounts' && !settings.sleepAccounts) {
    for (const id of views.keys()) disarmSleep(id);
    clearTimeout(awayTimer);
    awayTimer = null;
  }
  if (!settings[key] && key !== 'sleepWhenAway') {
    // No more checks for any service that has no feed. One that was loaded for
    // a check, or unloaded to be checked, goes back to being a normal account —
    // except one that turned out to be signed out, which waits for a click.
    for (const [id, rec] of views) {
      if (providerOf(id).feed || rec.checkPaused) continue;
      if (rec.checking) keepCheckingPage(id);
      else if (!rec.view && rec.everLoaded) wakeView(id);
    }
  }
  if (!settings[key] && key === 'sleepWhenAway') {
    clearTimeout(awayTimer);
    awayTimer = null;
  }
  reconcile();
}

ipcHandle('accounts:list', () => ({ accounts: accountsPayload(), prefs: publicPrefs() }));
ipcHandle('accounts:add', (provider) => addAccount(String(provider || 'gmail')));
ipcHandle('accounts:remove', (id) => removeAccount(String(id)));
ipcOn('accounts:switch', (id) => switchTo(String(id)));
ipcOn('shell:toggle-sidebar', toggleSidebar);
ipcOn('shell:menu', (p) => showAccountMenu(String(p.id), Math.round(p.x), Math.round(p.y)));
ipcOn('shell:add-account', (p) => providerMenu(Math.round(p.x), Math.round(p.y)));
ipcOn('shell:mute-menu', (p) => muteMenu(Math.round(p.x), Math.round(p.y)));
ipcOn('window:open-settings', openSettings);
// Find in page: the box in the shell's bar, for the page the main process is searching.
ipcHandle('find:input', (text) => typeFind(text));
ipcHandle('find:step', (direction) => stepFind(String(direction)));
ipcHandle('find:close', () => endFind());
// Only the shell's own page reports whether the window is in sight (the
// Settings window carries the same bridge, and its being covered means nothing).
ipcMain.on('shell:visibility', (e, visible) => {
  if (trusted(e) && e.sender === win?.webContents) windowSeen(visible === true);
});
ipcHandle('prefs:get', publicPrefs);
ipcHandle('prefs:set', (p) => setPref(String(p.key), p.value));
ipcHandle('mute:set', (until) => setMute(until));
ipcHandle('account:set-pref', (p) => setAccountPref(String(p.id), String(p.key), p.value));
ipcHandle('account:describe', (p) => describeAccount(String(p && p.id), p && p.change));
ipcHandle('accounts:reorder', (p) => reorderAccount(String(p && p.id), String(p && p.direction)));
// The newest release: asked for by hand, and its page opened.
ipcHandle('update:check', () => askForRelease({ forced: true }));
ipcHandle('update:open-page', () => openReleasePage());
ipcHandle('app:version', () => app.getVersion());
// The "Send email from" picker: what it is asking about, and its answer.
ipcHandle('picker:open', () => (pickerWin && !pickerWin.isDestroyed() && pickerMailTo ? { to: pickerMailTo, recipients: mailToRecipients(pickerMailTo), accounts: pickerAccounts() } : null));
ipcOn('picker:pick', (p) => {
  const mailto = pickerMailTo;
  const acct = p && accountRecord(String(p.id));
  if (!pickerWin || pickerWin.isDestroyed() || typeof mailto !== 'string' || !acct) return;
  if (p.always === true) setComposeFrom(acct.id);
  trace('mailto', acct.id, p.always === true ? 'picked, and remembered' : 'picked');
  closePicker(); // first, so the compose window is what gets the focus
  openMailTo(mailto, null, acct.id);
});
ipcOn('picker:cancel', closePicker);
ipcHandle('compose:set-from', (id) => setComposeFrom(id ? String(id) : null));
// Windows' default mail app.
ipcHandle('mail:status', mailStatus);
ipcHandle('mail:make-default', makeDefaultMailApp);
// The last few hundred link and download steps, as text, for a bug report.
ipcHandle('diag:copy-activity', () => {
  clipboard.writeText(activity.join('\n'));
  return activity.length;
});
ipcHandle('shell:open-file', (p) => shell.openPath(String(p)));
ipcHandle('shell:show-item', (p) => {
  shell.showItemInFolder(String(p));
  return true;
});
// Consume-once: the shell pulls this at startup to toast downloads that
// finished before its listener existed.
ipcHandle('downloads:last', () => {
  const d = lastDownload;
  lastDownload = null;
  return d;
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

// Applies to the shell, every account view, and every popup a page opens.
app.on('web-contents-created', (_e, wc) => {
  wireNavigation(wc);
  wireUnload(wc);
  wc.on('context-menu', (_e, params) => showContextMenu(wc, params));
  wc.on('before-input-event', (event, input) => {
    if (!input.isAutoRepeat) lastInput.set(wc, Date.now());
    handleKey(event, input, wc);
  });
  wc.on('before-mouse-event', (_e, mouse) => {
    if (MOUSE_INPUT.includes(mouse.type)) lastInput.set(wc, Date.now());
  });
  // The Back and Forward buttons of a mouse come as commands on Windows.
  wc.on('app-command', (_e, command) => {
    if (command !== 'browser-backward' && command !== 'browser-forward') return;
    const nav = wc.navigationHistory;
    const back = command === 'browser-backward';
    if (!(back ? nav.canGoBack() : nav.canGoForward())) return;
    trace('navigation', back ? 'back' : 'forward', 'mouse button');
    if (back) nav.goBack();
    else nav.goForward();
  });
  // Ctrl and the wheel asks to zoom. Minimail's own parts keep their size; a mail page takes a step of its own.
  wc.on('zoom-changed', (_e, direction) => {
    if ([win, settingsWin, pickerWin].some((w) => w && !w.isDestroyed() && w.webContents === wc)) return wc.setZoomFactor(1);
    const id = accountIdFor(wc);
    if (!id || removingAccounts.has(id) || wc.isDestroyed()) return;
    setTimeout(() => stepZoom(id, wc, direction), 0);
    setTimeout(() => applyZoom(id, wc), 300); // should the page have taken a step of its own after that, this puts Minimail's back
  });
  // Where a find in this page has got to, for as long as it is the page being searched.
  wc.on('found-in-page', (_e, result) => {
    if (wc === findIn && win && !win.isDestroyed()) win.webContents.send('find:result', { ordinal: result.activeMatchOrdinal, matches: result.matches });
  });
  if (DIAGNOSTIC === '--autotest' || DIAGNOSTIC === '--experiment') {
    wc.on('console-message', (details) => {
      if (details.level === 'warning' || details.level === 'error') debug('[renderer]', details.message);
    });
  }
});

// macOS keeps an app's menu at the top of the screen, where Cmd+Q, Cmd+, and the
// editing shortcuts (Cmd+C, Cmd+V…) live. Elsewhere windows have no menu at all.
// Reload is left out: in Minimail's own windows it would reload them, not the mail.
function setMacMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: APP_NAME,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { label: 'Settings…', accelerator: 'Cmd+,', click: () => { focusApp(); openSettings(); } },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      { role: 'editMenu' },
      { role: 'windowMenu' },
    ]),
  );
}

function argWithMailTo(argv) {
  return (argv || []).find((a) => typeof a === 'string' && /^mailto:/i.test(a));
}

let pendingMailTo = null;
let windowReady = false; // the main window's ready-to-show has come, and with it any pendingMailTo was dealt with
let resumeTimer = null;
let screenLocked = false;

function registerPowerHandlers() {
  if (DIAGNOSTIC) return;
  const shownNow = () => !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  powerMonitor.on('suspend', () => windowSeen(false));
  powerMonitor.on('lock-screen', () => {
    screenLocked = true;
    windowSeen(false);
  });
  powerMonitor.on('unlock-screen', () => {
    screenLocked = false;
    if (shownNow()) windowSeen(true);
  });
  powerMonitor.on('resume', () => {
    // A wake without the lock screen sends no unlock-screen: the window is in sight again if it is shown.
    // A wake onto the lock screen waits for unlock-screen instead.
    if (!screenLocked && shownNow()) windowSeen(true);
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => {
      resumeTimer = null;
      if (!win || win.isDestroyed()) return;
      for (const [id, rec] of views) {
        if (removingAccounts.has(id)) continue;
        if (providerOf(id).feed) pollFeed(id);
        if (rec.view && !rec.checking && rec.loadFailed) loadAccount(id, rec);
      }
    }, 3000);
    resumeTimer.unref?.();
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (DIAGNOSTIC) return;
    // "Minimail --quit" is how an update asks a Minimail that keeps running past its window to end.
    if ((argv || []).includes('--quit')) return app.quit();
    focusApp();
    const mailto = argWithMailTo(argv);
    if (mailto) mailToFromOutside(mailto);
  });
  // macOS hands a mailto: link to the running app, or to the app it starts for it, here and not in argv.
  // One that comes before the window is ready waits for it, as one in argv does (see createWindow).
  app.on('open-url', (event, url) => {
    event.preventDefault();
    if (DIAGNOSTIC || !/^mailto:/i.test(url)) return;
    if (windowReady && win && !win.isDestroyed()) mailToFromOutside(url);
    else pendingMailTo = url;
  });
  // Clicking the Dock icon brings the window back, the macOS way back in once it is closed.
  app.on('activate', () => {
    if (!DIAGNOSTIC && windowReady) focusApp();
  });
  // A page or helper process that ends other than cleanly is noted in the log.
  app.on('render-process-gone', (_e, wc, details) => {
    const id = accountIdFor(wc);
    const which = id ? `account ${id}` : wc === win?.webContents ? 'main window' : wc === settingsWin?.webContents ? 'settings' : 'other page';
    log('[crash] page process gone:', which, details.reason, `exit ${details.exitCode}`);
  });
  app.on('child-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    log('[crash] helper process gone:', details.type, details.name || '', details.reason, `exit ${details.exitCode}`);
  });
  app.whenReady().then(() => {
    log('[start]', APP_NAME, app.getVersion(), `electron ${process.versions.electron}`, DIAGNOSTIC || '');
    if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
    if (IS_MAC) setMacMenu();
    loadSettings(); // before anything below: they decide what the login item should be
    armMuteExpiry(); // a mute set before this launch may run out while the app is open
    if (app.isPackaged && !DIAGNOSTIC) registerMailClient().catch(() => {}); // Windows lists Minimail among its mail apps from now on
    syncLoginItem();
    createTray();
    pendingMailTo = DIAGNOSTIC ? null : pendingMailTo || argWithMailTo(process.argv) || null; // macOS may have given one already (open-url)
    createWindow();
    registerPowerHandlers();
    scheduleReleaseCheck();
    if (DIAGNOSTIC !== '--bench') startAccounts(); // the measurement rig loads accounts on its own timetable
    if (DIAGNOSTIC) {
      const target = {
        get win() {
          return win;
        },
        get settingsWin() {
          return settingsWin;
        },
        get pickerWin() {
          return pickerWin;
        },
        views,
        settings,
        PROVIDERS,
        mailToFromOutside,
        setComposeFrom,
        mailStatus,
        writeRegistryEntries,
        reg,
        activity,
        addAccount,
        ensureRecord,
        wakeView,
        reconcile,
        pushAccounts,
        switchTo,
        sleepView,
        openSettings,
        openMailTo,
        updateBadge,
        setNotifier(fn) {
          notifier = fn;
        },
        setOpener(fn) {
          openInBrowser = fn;
        },
        setProviderMenu(fn) {
          providerMenu = fn;
        },
        setMuteMenu(fn) {
          muteMenu = fn;
        },
        setSound(fn) {
          playSound = fn;
        },
        setAskToLeave(fn) {
          askToLeave = fn;
        },
        setAskToDropDownloads(fn) {
          askToDropDownloads = fn;
        },
        setAccountPref,
        setMute,
        bannerOpened,
        createTray,
        trayMenu,
        setTray(fn) {
          trayMaker = fn;
        },
        askForRelease,
        releaseSummary,
        setReleaseFetch(fn) {
          releaseFetch = fn;
        },
        releaseTimers() {
          return [releaseFirstAsk, releaseHourly].filter(Boolean).length;
        },
        senderPicture,
        readPictures,
      };
      // A harness that cannot even be loaded must say so and end. Its own net
      // against an error box is put up by its run(), which is never reached
      // then: without this, the process would sit there, hidden, for good.
      try {
        require(DIAGNOSTIC === '--bench' ? './bench' : './diagnostics').run(DIAGNOSTIC, target);
      } catch (err) {
        console.log(`[harness] FAIL  ${DIAGNOSTIC}: the harness could not be loaded: ${String((err && err.stack) || err).slice(0, 600)}`);
        process.exit(5);
      }
    }
  });
  app.on('window-all-closed', () => {
    if (!IS_MAC) app.quit(); // on macOS the app stays until it is quit (the main window only ever hides there)
  });
  app.on('before-quit', (event) => {
    saveSettings();
    if (mustAskToLeave()) {
      event.preventDefault();
      leaveApp();
      return;
    }
    quitting = true;
  });
}
