'use strict';
// --bench: what the real mail pages cost in memory.
//
//   MINIMAIL_ALLOW_ACCOUNT_PAGES=1 MINIMAIL_BENCH_PROFILE=<a copy of the profile> npx electron . --bench
//   MINIMAIL_BENCH_PLAN=plain     skip the purge steps: just settle, and measure
//   MINIMAIL_BENCH_PLAN=frames    settle, then list which process holds what, over a few minutes
//   MINIMAIL_BENCH_PLAN=doze      watch the real accounts unload on short timers, and one
//                                 without a feed reload out of sight, be read and close again
//   MINIMAIL_BENCH_PLAN=linger    after an account unloads, how soon its memory is really back
//   MINIMAIL_BENCH_PLAN=shot      the main window as a picture for the README: needs
//                                 MINIMAIL_SHOT_OUT and captures the window offscreen
//   MINIMAIL_BENCH_PLAN=senders   how the Inbox page marks a sender's picture, what it takes
//                                 for the page to fill one in, and where they come from
//   MINIMAIL_BENCH_SHOW=1         also measure with the window shown (inactive) at the end; the
//                                 senders plan shows a page only with this set
//   MINIMAIL_BENCH_LOG=<file>     say it to this file as well: for a run that has no console
//   MINIMAIL_BENCH_CODE_DIR=<dir> senders: write every file of code the page loaded there
//   MINIMAIL_BENCH_PATIENCE_MS=n  senders: wait that long first, looking every 20 seconds
//   MINIMAIL_BENCH_STIMULI=1      senders: then a wheel turn and a pointer over the first row
//   MINIMAIL_BENCH_SWITCHES=...   Chromium switches to try (see main.js)
//   MINIMAIL_BENCH_BLOCK=a,b      also refuse these hosts (to see what a page costs without them)
//
// Unlike the offline modes this loads the user's real, signed-in mail pages, so
// say so before running it. It is built so that it cannot disturb anything:
//
// - it only runs on a COPY of the profile — it refuses the real one — so the
//   installed app keeps running untouched and nothing is written to it;
// - its window is never shown and never takes focus, and toasts and sounds are
//   switched off;
// - every sign-in host is blocked outright, so no sign-in page — and no passkey
//   or Hello prompt — can appear, however many times it runs;
// - an error thrown anywhere in it ends the run with a reason, instead of
//   putting an error box on the screen for each one (2026-12-06: a listener
//   here called an argument it was never given, and the user had to dismiss a
//   storm of them by hand). Run it on a desktop of its own as well
//   (kiwi-re\scripts\offscreen-desktop.ps1), and nothing it draws or raises
//   can reach anyone;
// - a listener of onResponseStarted is given the details and nothing else.
//
// Memory is sampled per process over a fixed timeline, so two runs are
// comparable. Two numbers per process: the private working set (what Task
// Manager's "Memory" column shows, and what the machine can really get back)
// and the commit charge (everything the process holds, resident or pushed out).
const { app, BrowserWindow, session, nativeImage, screen, net } = require('electron');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const EXTRA_SIGNIN_HOSTS = ['login.proton.me', 'account.live.com'];
const MB = 1024 * 1024;
const providerOf = (acct) => acct.provider || 'gmail';

let blockedSignIns = [];
let blockedExtra = 0;
function blockHosts(ses, signIns, extra) {
  const urls = [...new Set([...signIns, ...extra])].map((host) => `*://${host}/*`);
  ses.webRequest.onBeforeRequest({ urls }, (details, callback) => {
    const host = new URL(details.url).hostname;
    if (signIns.has(host)) blockedSignIns.push(host);
    else blockedExtra++;
    callback({ cancel: true });
  });
}
// Private working set per pid. Node cannot read it, so the perf counters are
// asked through PowerShell; one call per sample.
function privateWorkingSet(pids) {
  if (!pids.length) return {};
  const filter = pids.map((p) => `IDProcess=${p}`).join(' OR ');
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -Filter "${filter}" | Select-Object IDProcess,WorkingSetPrivate | ConvertTo-Json -Compress`],
    { encoding: 'utf8', windowsHide: true },
  );
  const parsed = JSON.parse(out.trim() || '[]');
  const map = {};
  for (const row of Array.isArray(parsed) ? parsed : [parsed]) map[row.IDProcess] = Number(row.WorkingSetPrivate); // bytes
  return map;
}

// "gmail1", "proton"…: an account's name here. Never the address.
function accountKey(target, index) {
  const acct = target.settings.accounts[index];
  const provider = providerOf(acct);
  return provider + (target.settings.accounts.slice(0, index).filter((a) => providerOf(a) === provider).length + 1);
}

// pid -> account name, for the renderer of each account view, and the shell's.
function roles(target) {
  const map = new Map();
  target.settings.accounts.forEach((acct, i) => {
    const rec = target.views.get(acct.id);
    if (rec && rec.view) map.set(rec.view.webContents.getOSProcessId(), accountKey(target, i));
  });
  if (target.win && !target.win.isDestroyed()) map.set(target.win.webContents.getOSProcessId(), 'shell');
  return map;
}

// Every process, and what it holds: the account a renderer belongs to, or —
// for a process that belongs to no account view — whose frames are in it and
// from which site. A page can pull in processes of its own: a frame from
// another site, a worker, a spare renderer.
function describe(target) {
  const held = new Map(); // pid -> { origins:Set, from:Map(account -> frames) }
  target.settings.accounts.forEach((acct, i) => {
    const rec = target.views.get(acct.id);
    if (!rec || !rec.view) return;
    const key = accountKey(target, i);
    for (const frame of rec.view.webContents.mainFrame.framesInSubtree) {
      const pid = frame.osProcessId;
      if (!held.has(pid)) held.set(pid, { origins: new Set(), from: new Map() });
      const h = held.get(pid);
      let origin = '(no page)';
      try {
        origin = new URL(frame.url).origin;
      } catch {
        /* about:blank and the like */
      }
      h.origins.add(origin);
      h.from.set(key, (h.from.get(key) || 0) + 1);
    }
  });
  const who = roles(target);
  const metrics = app.getAppMetrics();
  const ws = privateWorkingSet(metrics.map((m) => m.pid));
  const byPid = new Map(metrics.map((m) => [m.pid, m]));
  console.log(`[bench]   ${'pid'.padEnd(7)} ${'resident'.padStart(8)} ${'commit'.padStart(7)}  what`);
  for (const m of [...metrics].sort((a, b) => (ws[b.pid] || 0) - (ws[a.pid] || 0))) {
    const h = held.get(m.pid);
    const frames = h ? [...h.from].map(([account, n]) => `${n} frame(s) of ${account}`).join(', ') + ': ' : '';
    const sites = h ? [...h.origins].filter((o) => o !== 'null').slice(0, 4).join(' ') : '';
    console.log(
      `[bench]   ${String(m.pid).padEnd(7)} ${((ws[m.pid] || 0) / MB).toFixed(1).padStart(8)} ${(m.memory.privateBytes / 1024).toFixed(1).padStart(7)}  ${(who.get(m.pid) || m.name || m.serviceName || m.type).padEnd(15)} ${frames}${sites}`,
    );
  }
}

async function sample(target, seconds, phase) {
  const metrics = app.getAppMetrics();
  const ws = privateWorkingSet(metrics.map((m) => m.pid));
  const who = roles(target);
  const byRole = new Map();
  let total = 0;
  let commit = 0;
  let other = 0; // renderers that belong to no account view: another site's frame, a worker, a spare renderer
  for (const m of metrics) {
    const mb = (ws[m.pid] || 0) / MB;
    total += mb;
    commit += m.memory.privateBytes / 1024;
    let role = who.get(m.pid);
    if (!role) role = m.type === 'Browser' ? 'main' : m.type === 'GPU' ? 'gpu' : m.type === 'Utility' ? m.name || 'utility' : 'other-renderer';
    if (role === 'other-renderer') other++;
    byRole.set(role, (byRole.get(role) || 0) + mb);
  }
  const parts = [...byRole].sort((a, b) => b[1] - a[1]).map(([role, mb]) => `${role} ${mb.toFixed(1)}`);
  const cpu = metrics.reduce((sum, m) => sum + (m.cpu.percentCPUUsage || 0), 0);
  console.log(
    `[bench] t=${String(seconds).padStart(3)}s ${phase.padEnd(9)} resident ${total.toFixed(1).padStart(6)} MB  commit ${commit.toFixed(1).padStart(6)} MB  procs ${String(metrics.length).padStart(2)}  |  ${parts.join('  ')}  |  cpu ${cpu.toFixed(1)}%`,
  );
  return { t: seconds, phase, resident: +total.toFixed(1), commit: +commit.toFixed(1), byRole: Object.fromEntries(byRole), processes: metrics.length, otherRenderers: other };
}

// Through the DevTools protocol, which can ask a page to do what Chromium does
// on its own only under real memory pressure. Attached for the one call, and
// never for long: a command that does not come back must not hold the run.
async function protocol(wc, method, params) {
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${method} did not answer within 15s`)), 15000);
  });
  const call = (async () => {
    wc.debugger.attach('1.3');
    try {
      return await wc.debugger.sendCommand(method, params);
    } finally {
      if (wc.debugger.isAttached()) wc.debugger.detach();
    }
  })();
  try {
    return await Promise.race([call, expired]);
  } finally {
    clearTimeout(timer);
  }
}

// The two unloading switches, on short timers, on the real pages: what they
// free, and — the point — what the service without a feed reports when it is
// loaded out of sight, read and closed. Proton Mail shows "Inbox | …" (no
// number) before "(1200) Inbox | …" on every load; none of that may come out
// as new mail.
async function dozeTimeline(target, accounts, at) {
  let toasts = 0;
  target.setNotifier(() => toasts++);
  Object.assign(process.env, { MINIMAIL_SLEEP_MS: '20000', MINIMAIL_DOZE_MS: '9000' });
  target.settings.sleepAccounts = true;
  target.settings.dozeOthers = true;
  target.reconcile();
  const state = (acct) => {
    const r = target.views.get(acct.id);
    return (r.checking ? 'CHECKING' : r.view ? 'loaded' : 'unloaded').padEnd(9);
  };
  const when = (ms) => `${(ms / 1000).toFixed(1)}s`;
  for (const s of [12, 19, 24, 31, 34, 38, 44, 48, 53, 60]) {
    await at(s, 'doze');
    console.log(`[bench]   ${accounts.map((a, i) => `${accountKey(target, i)} ${state(a)} count=${target.views.get(a.id).count}`).join(' | ')}   notifications raised: ${JSON.stringify(toasts)}`);
  }
  const first = target.settings.accounts.find((a) => (a.provider || 'gmail') !== 'gmail');
  const rec = first && target.views.get(first.id);
  if (rec) console.log(`[bench]   ${accountKey(target, target.settings.accounts.indexOf(first))}: checks ended with seen=${rec.checkSeen}, paused=${rec.checkPaused}`);
  console.log('[bench] settle settings used: ' + JSON.stringify({ settleMs: Number(process.env.MINIMAIL_SETTLE_MS) || 2500, zeroHoldMs: Number(process.env.MINIMAIL_ZERO_MS) || 8000 }));
}

// Unloading an account is only worth what it gives back, when it gives it
// back: after a page with frames from other sites in it (Gmail with Google
// Chat and Meet) is closed, do their processes go with it — and how soon?
async function lingerTimeline(target, accounts, at) {
  await at(25, 'all-loaded');
  describe(target);
  // Unload the background Gmail account the way the app does, with one thing
  // varied: how its page is closed. "close" lets the page run its unload
  // handlers; "destroy" does not.
  const how = process.env.MINIMAIL_BENCH_UNLOAD || 'close';
  const index = accounts.findIndex((a, i) => i > 0 && (a.provider || 'gmail') === 'gmail');
  const acct = accounts[index];
  const rec = target.views.get(acct.id);
  const pid = rec.view.webContents.getOSProcessId();
  target.win.contentView.removeChildView(rec.view);
  rec.view.webContents[how]();
  rec.view = null;
  target.reconcile();
  console.log(`[bench]   ${accountKey(target, index)} (renderer pid ${pid}) unloaded with ${how}()`);
  for (const s of [28, 31, 34, 38, 43, 50, 60, 75, 95]) {
    await at(s, 'after-unload');
    const ws = privateWorkingSet([pid]);
    const alive = app.getAppMetrics().some((m) => m.pid === pid);
    const who = roles(target);
    const rest = app
      .getAppMetrics()
      .filter((m) => m.type === 'Tab' && !who.has(m.pid) && m.pid !== pid)
      .map((m) => `${((ws[m.pid] || 0) / MB).toFixed(0)}MB`);
    console.log(`[bench]   ${String(s - 25).padStart(3)}s after: its renderer ${alive ? `still alive, ${((ws[pid] || 0) / MB).toFixed(0)} MB` : 'gone'}   other renderers: ${rest.join(' ') || 'none'}`);
  }
}

// The main window as a picture for the README. Real pages, so everything above
// applies (a copy of the profile, sign-in hosts refused, toasts off), and what
// is private stays out of the picture two ways. Minimail's own chrome — title
// bar, sidebar — shows made-up account names, counts and no photos. The mail
// page is pixelated wherever mail is, and those places are read from the
// page's own layout rather than looked for by eye, so nobody has to see the
// mail to hide it. Capture remains offscreen.
// Invented names for Minimail's own chrome, on domains that are reserved for
// examples and so cannot be anybody's address.
const DEMO_LABELS = ['alex@example.com', 'sam@example.org', 'riley@example.net', 'casey@example.com', 'jordan@example.org', 'taylor@example.net'];
const DEMO_COUNTS = [3, 0, 12, 0, 0, 0];
const PIXEL = 9; // one pixelated block, in CSS pixels

// Where the private parts of a page are, in its own coordinates. For a service
// not listed here the whole page is pixelated. The rule for Gmail is built on
// two things its page certainly has — the header (logo, search, icons) and the
// folder column — rather than on guesses about the rest of its layout: below
// the toolbar row, everything is hidden. What stays visible is the header (its
// account chip aside), the Compose button and the toolbar's left-hand controls.
// A catch-all then hides any text that says how much mail there is, how much is
// stored, when the account was last used, or an address, wherever it is.
const WHOLE_VIEW = '({ zones: [{ x: 0, y: 0, w: innerWidth, h: innerHeight }], vw: innerWidth, vh: innerHeight })';
const PRIVATE_ZONES = {
  gmail: `(() => {
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const shown = (sel) => [...document.querySelectorAll(sel)].filter(visible);
    const box = (el) => { const q = el.getBoundingClientRect(); return { x: q.left, y: q.top, w: q.width, h: q.height }; };
    const union = (els) => {
      let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
      for (const el of els) { const q = el.getBoundingClientRect(); l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom); }
      return r === -Infinity ? null : { x: l, y: t, w: r - l, h: b - t };
    };
    const zones = [];
    const folders = union(shown('div[role="navigation"] a, div[role="navigation"] [role="treeitem"]'));
    if (folders) zones.push({ x: 0, y: folders.y, w: folders.x + folders.w, h: innerHeight - folders.y }); // the whole folder column, from the first folder down
    const left = folders ? folders.x + folders.w : 0; // where the folder column ends
    const header = document.querySelector('header[role="banner"], header');
    const headerBottom = header ? header.getBoundingClientRect().bottom : 100;
    const toolbar = document.querySelector('[role="toolbar"], [gh="tm"]');
    const bar = toolbar && toolbar.getBoundingClientRect();
    const toolbarBottom = bar && bar.top >= headerBottom - 4 && bar.top <= headerBottom + 40 ? Math.min(bar.bottom, headerBottom + 80) : headerBottom + 58;
    zones.push({ x: left, y: toolbarBottom, w: innerWidth - left, h: innerHeight - toolbarBottom }); // everything under the toolbar row
    zones.push({ x: (left + innerWidth) / 2, y: headerBottom, w: (innerWidth - left) / 2, h: toolbarBottom - headerBottom }); // the toolbar row's right end, where counts are
    for (const el of shown('[role="tablist"], a[aria-label*="Google Account"], [email], [data-hovercard-id], img[src^="https://lh3.googleusercontent.com"]')) zones.push(box(el));
    const tell = /\\d+\\s*[–-]\\s*\\d+\\s*of\\s*[\\d,.]+|\\d+(?:\\.\\d+)?%\\s*of\\s*[\\d,.]+\\s*[GTM]B|[GTM]B\\s+used|account\\s+activity|[\\w.+-]+@[\\w-]+\\.[\\w.-]+/;
    const seen = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node.parentElement;
      if (!el || seen.has(el) || el.children.length > 12 || !tell.test(el.textContent)) continue;
      seen.add(el); // tested as a whole: "1–50 of 1,234" and "25% of 15 GB used" are split across elements
      if (visible(el)) zones.push(box(el));
    }
    return { zones, vw: innerWidth, vh: innerHeight };
  })()`,
};

// Replaces each block of a region with its average colour: unreadable, and
// it reads as "hidden on purpose" rather than as a smudge.
function pixelate(image, rects, block) {
  const { width, height } = image.getSize();
  const from = image.toBitmap();
  const into = Buffer.from(from);
  for (const r of rects) {
    const x0 = Math.max(0, Math.floor(r.x - block / 2));
    const y0 = Math.max(0, Math.floor(r.y - block / 2));
    const x1 = Math.min(width, Math.ceil(r.x + r.w + block / 2));
    const y1 = Math.min(height, Math.ceil(r.y + r.h + block / 2));
    for (let by = y0; by < y1; by += block) {
      for (let bx = x0; bx < x1; bx += block) {
        const bw = Math.min(block, x1 - bx);
        const bh = Math.min(block, y1 - by);
        let blue = 0;
        let green = 0;
        let red = 0;
        for (let y = by; y < by + bh; y++) for (let x = 0, i = (y * width + bx) * 4; x < bw; x++, i += 4) (blue += from[i]), (green += from[i + 1]), (red += from[i + 2]);
        const n = bw * bh;
        blue = Math.round(blue / n);
        green = Math.round(green / n);
        red = Math.round(red / n);
        for (let y = by; y < by + bh; y++) for (let x = 0, i = (y * width + bx) * 4; x < bw; x++, i += 4) (into[i] = blue), (into[i + 1] = green), (into[i + 2] = red);
      }
    }
  }
  return nativeImage.createFromBitmap(into, { width, height });
}

// Draws `over` onto `base` with its top-left corner at (x, y). Both opaque.
function composite(base, over, x, y) {
  const { width, height } = base.getSize();
  const size = over.getSize();
  const into = base.toBitmap();
  const from = over.toBitmap();
  for (let row = 0; row < size.height && y + row < height; row++) {
    const to = ((y + row) * width + x) * 4;
    from.copy(into, to, row * size.width * 4, row * size.width * 4 + Math.min(size.width, width - x) * 4);
  }
  return nativeImage.createFromBitmap(into, { width, height });
}

// A page that is not painting (just shown without focus, or covered by another
// window) may refuse to be captured the first few times it is asked.
async function retrying(what, tries = 6) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await what();
    } catch (err) {
      last = err;
      await sleep(500);
    }
  }
  throw last;
}

async function shotTimeline(target, accounts) {
  const out = process.env.MINIMAIL_SHOT_OUT;
  if (!out) throw new Error('set MINIMAIL_SHOT_OUT to the PNG to write');
  const win = target.win;
  const work = screen.getPrimaryDisplay().workAreaSize;
  win.setContentSize(Math.min(1440, work.width - 80), Math.min(900, work.height - 80));
  win.center();
  await sleep(15000); // the pages up, and the first probes for profile photos over

  // Minimail's own chrome: made-up names, counts and switches, and no photos.
  // (Not saved: this is the copy's settings, and they are put back by nothing.)
  accounts.forEach((acct, i) => {
    acct.label = DEMO_LABELS[i] || `account${i + 1}@example.com`;
    acct.avatar = null;
    acct.notify = { count: true, sound: true, banner: true };
    const rec = target.views.get(acct.id);
    clearInterval(rec.pollTimer); // the count stays what it is set to here
    rec.count = DEMO_COUNTS[i] || 0;
  });
  target.updateBadge();
  target.pushAccounts();
  await sleep(700); // the sidebar has redrawn

  const id = target.settings.activeId;
  const view = target.views.get(id).view;
  const shown = target.settings.accounts.findIndex((a) => a.id === id);
  const zones = await view.webContents.executeJavaScript(PRIVATE_ZONES[providerOf(accounts[shown])] || WHOLE_VIEW);
  const at = view.getBounds();
  // For when a region is not where it was meant to be: where each one is (never what is in it).
  if (process.env.MINIMAIL_BENCH_DEBUG) console.log(`[bench] page ${zones.vw}x${zones.vh}; hidden regions: ${JSON.stringify(zones.zones.map((z) => [z.x, z.y, z.w, z.h].map(Math.round)))}`);

  const capture = (wc) => retrying(async () => {
    const image = await wc.capturePage(undefined, { stayHidden: true });
    if (image.isEmpty()) throw new Error('Offscreen capture returned an empty image');
    return image;
  });
  const chrome = await capture(win.webContents);
  const mail = await capture(view.webContents);
  const per = mail.getSize().width / zones.vw;
  const rects = zones.zones.map((z) => ({ x: z.x * per, y: z.y * per, w: z.w * per, h: z.h * per }));
  const redacted = pixelate(mail, rects, Math.max(4, Math.round(PIXEL * per)));
  const picture = composite(chrome, redacted, Math.round(at.x * per), Math.round(at.y * per));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, picture.toPNG());
  console.log(`[bench] saved ${out} (${picture.getSize().width}x${picture.getSize().height}); ${rects.length} region(s) of the mail page pixelated`);
}

// MINIMAIL_BENCH_PLAN=senders — how the Gmail page marks a sender's picture,
// what it takes for the page to fill one in, and where they come from. For the
// first Gmail account: an Inbox page drawn off screen and never shown; then a
// wheel turn and a pointer over the first row; then — only while
// MINIMAIL_BENCH_SHOW=1 is set, which is only safe on a desktop of its own —
// the same page shown (inactive) and focused, and the app's own window. At
// each step: how many senders have a picture, a letter, or a blank. At the end:
// the shape of a few rows (structure only — no subject, name or address leaves
// the page), the shape of the picture addresses (never the address itself),
// whether such a picture can be fetched from the main process, and — read
// through the debugger protocol, as a spectator — the shape of every request
// the page made, which of its replies carry a picture address, and every error
// its own code throws, with the code around it. Gmail's code is Google's, not
// the user's: it is shown as it is.
const SENDER_ROWS_SNIPPET = `(() => {
  const quiet = (node) => {
    const clone = node.cloneNode(true);
    const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
    const texts = [];
    while (walker.nextNode()) texts.push(walker.currentNode);
    for (const t of texts) t.textContent = t.textContent.trim() ? '#' + t.textContent.trim().length : '';
    return clone.outerHTML.replace(/\\s+/g, ' ').replace(/ (aria-label|alt|title|name|data-tooltip)="[^"]*"/g, ' $1="…"');
  };
  const shape = (u) => {
    try {
      const x = new URL(u, location.href);
      const path = x.pathname.split('/').map((s) => (s.length > 28 ? s.slice(0, 5) + '~' + s.length : s)).join('/');
      const query = [...x.searchParams].map(([k, v]) => k + '=' + (v.length > 20 ? '~' + v.length : v)).join('&');
      return x.host + path + (query ? '?' + query : '');
    } catch { return '(unparsable)'; }
  };
  const describeImg = (img, cells) => {
    const chain = [];
    for (let e = img, k = 0; e && k < 5; e = e.parentElement, k++) chain.push(e.tagName.toLowerCase() + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\\s+/).join('.') : ''));
    return {
      src: shape(img.getAttribute('src') || ''),
      cell: cells.indexOf(img.closest('td')),
      attrs: [...img.attributes].map((a) => a.name).join(','),
      loaded: img.complete && img.naturalWidth > 0 ? img.naturalWidth + 'x' + img.naturalHeight : 'not loaded',
      chain: chain.join(' < '),
    };
  };
  // Each row keeps the sender's picture in one cell. Until Gmail has decided
  // what to show there, it holds a blank 1x1 placeholder.
  const rows = [...document.querySelectorAll('tr.zA')];
  const out = {
    visibility: document.visibilityState, focus: document.hasFocus(), viewport: innerWidth + 'x' + innerHeight, rows: rows.length,
    pictures: 0, letters: 0, placeholders: 0, withPicture: [], letterOnly: [], placeholder: [], again: [], full: [],
  };
  const bySender = new Map();
  for (const row of rows) {
    const who = row.querySelector('[email]');
    const address = who ? (who.getAttribute('email') || '').toLowerCase() : '';
    const cells = [...row.children];
    const avatar = row.querySelector('td.apU');
    const imgs = avatar ? [...avatar.querySelectorAll('img')] : [];
    const real = imgs.filter((img) => !/cleardot\\.gif/.test(img.getAttribute('src') || ''));
    const kind = real.length ? 'pictures' : imgs.length ? 'placeholders' : 'letters';
    const src = real.length ? real[0].getAttribute('src') || '' : '';
    const before = bySender.get(address);
    if (before) {
      before.rows++;
      before.srcs.add(src);
    } else {
      bySender.set(address, { rows: 1, srcs: new Set([src]) });
      out[kind]++;
    }
    const sample = {
      shown: address.replace(/^[^@]+@/, '***@'),
      kind,
      rowClass: row.className,
      rowAttrs: [...row.attributes].map((a) => a.name).join(','),
      senderAttrs: who ? [...who.attributes].map((a) => a.name).join(',') : null,
      imgs: imgs.map((img) => describeImg(img, cells)),
      cells: cells.slice(0, 3).map((c) => quiet(c).slice(0, 600)),
    };
    const list = { pictures: 'withPicture', placeholders: 'placeholder', letters: 'letterOnly' }[kind];
    if (out[list].length < (kind === 'pictures' ? 3 : 1)) out[list].push(sample);
    if (real.length && out.full.length < 4 && /^https:\\/\\//.test(src)) out.full.push(src);
  }
  out.again = [...bySender].filter(([, v]) => v.rows > 1).slice(0, 6).map(([address, v]) => ({ shown: address.replace(/^[^@]+@/, '***@'), rows: v.rows, pictures: [...v.srcs].filter((s) => s).length }));
  return out;
})()`;

const pictureRequests = new Map(); // "status shape" -> how many
function shapeOf(url) {
  try {
    const u = new URL(url);
    const path = u.pathname.split('/').map((s) => (s.length > 28 ? `${s.slice(0, 5)}~${s.length}` : s)).join('/');
    const query = [...u.searchParams].map(([k, v]) => `${k}=${v.length > 20 ? `~${v.length}` : v}`).join('&');
    return u.host + path + (query ? `?${query}` : '');
  } catch {
    return '(unparsable)';
  }
}
function watchPictures(ses) {
  // onResponseStarted, not onBeforeRequest: one listener per session owns each event, and onBeforeRequest already belongs to the sign-in block.
  // Its listener is given the details and nothing else (electron.d.ts): on 2026-12-06 a call to a second argument that never came put an error box on the user's screen for every request.
  ses.webRequest.onResponseStarted({ urls: ['*://*.googleusercontent.com/*', '*://*.clients6.google.com/*'] }, (details) => {
    const shape = `${details.statusCode} ${shapeOf(details.url)}`;
    pictureRequests.set(shape, (pictureRequests.get(shape) || 0) + 1);
  });
}

// Not for anyone's eyes: what could name a person is cut down to its shape.
const mask = (s) =>
  String(s)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, (m) => `***@${m.split('@')[1]}`)
    .replace(/[A-Za-z0-9_-]{24,}/g, (m) => `~${m.length}`);
// The structure of a stretch of markup, and nothing of its content, but for addresses carrying a picture.
const skeleton = (s) =>
  mask(s)
    .replace(/"([^"]*)"/g, (m, v) => (/googleusercontent\.com/.test(v) ? `"${v}"` : '"…"'))
    .replace(/>[^<]{3,}</g, '>…<');

// The debugger protocol as a spectator: nothing is sent but "enable" and "give
// me that". What is kept is the shape of each request, which failed, which
// replies to a page's own requests carry a picture address, and every error
// the page's own code throws, with where it threw.
function watchRequests(wc) {
  const unparsed = new Map(); // address -> where it was, for every script the page could not make sense of
  const seen = { made: new Map(), failed: new Map(), carriers: new Map(), snippet: '', reported: [], errors: [], unparsed }; // shapes -> how many
  const told = new Map(); // what the spectator was told, by kind
  const addresses = new Map(); // requestId -> the shape of its address
  const replies = new Map(); // requestId -> what a reply worth a look was to
  const code = []; // the text of every script the page loaded
  const codeFrom = []; // and where each came from
  const sources = new Map(); // scriptId -> its text, once asked for
  const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);
  const send = (method, params) => wc.debugger.sendCommand(method, params).catch(() => ({}));
  wc.debugger.attach('1.3');
  wc.debugger.on('message', (_event, method, params) => {
    bump(told, method);
    seen.told = told;
    try {
      if (method === 'Network.requestWillBeSent') {
        addresses.set(params.requestId, shapeOf(params.request.url));
        bump(seen.made, `${params.request.method} ${addresses.get(params.requestId)}`);
        if (/\/jserror\b/.test(params.request.url)) {
          // What the page says went wrong, as words: it names its own jobs and its own code, never a person.
          let said = params.request.postData || '';
          try {
            said = decodeURIComponent(said);
          } catch {
            /* already words */
          }
          seen.reported.push(said.slice(0, 900));
        }
      } else if (method === 'Network.loadingFailed') {
        bump(seen.failed, `${params.errorText}${params.blockedReason ? ' (' + params.blockedReason + ')' : ''} ${addresses.get(params.requestId) || '?'}`);
      } else if (method === 'Network.responseReceived') {
        if (['XHR', 'Fetch', 'Document', 'Script'].includes(params.type)) replies.set(params.requestId, { what: `${params.type} ${addresses.get(params.requestId) || '?'}`, script: params.type === 'Script' });
      } else if (method === 'Network.loadingFinished' && replies.has(params.requestId)) {
        const { what, script } = replies.get(params.requestId);
        replies.delete(params.requestId);
        wc.debugger
          .sendCommand('Network.getResponseBody', { requestId: params.requestId })
          .then(({ body, base64Encoded }) => {
            const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
            const at = text.indexOf('googleusercontent.com');
            if (at < 0) return;
            bump(seen.carriers, what);
            if (!seen.snippet) seen.snippet = skeleton(text.slice(Math.max(0, at - 240), at + 160));
          })
          .catch(() => {});
      } else if (method === 'Debugger.scriptParsed' && /^https?:/.test(params.url || '') && params.url !== wc.getURL() && params.url.split('#')[0] !== wc.getURL().split('#')[0]) {
        // A file of code: it has an address of its own. A script written into the page itself carries the page's address, and what is in it is the user's: left alone.
        send('Debugger.getScriptSource', { scriptId: params.scriptId }).then(({ scriptSource }) => {
          if (!scriptSource) return;
          codeFrom.push(params.url);
          code.push(scriptSource);
        });
      } else if (method === 'Debugger.scriptFailedToParse' && !unparsed.has(params.url || '')) {
        unparsed.set(params.url || '(inline)', `from ${params.startLine}:${params.startColumn} to ${params.endLine}:${params.endColumn}, context ${params.executionContextId}`);
      } else if (method === 'Runtime.exceptionThrown') {
        const detail = params.exceptionDetails || {};
        const frames = ((detail.stackTrace && detail.stackTrace.callFrames) || []).slice(0, 4).map((f) => ({
          in: `${f.functionName || '(anonymous)'} at ${shapeOf(f.url)}:${f.location ? f.location.lineNumber : f.lineNumber}:${f.location ? f.location.columnNumber : f.columnNumber}`,
          scriptId: f.scriptId,
          // A stack trace's frames carry their place directly; a paused frame keeps it under "location".
          line: f.location ? f.location.lineNumber : f.lineNumber,
          column: f.location ? f.location.columnNumber : f.columnNumber,
        }));
        const description = mask(String((detail.exception && (detail.exception.description || detail.exception.value)) || detail.text || '').slice(0, 500));
        const key = description.slice(0, 160) + ' | ' + (frames[0] ? frames[0].in : '');
        if (!seen.errors.some((e) => e.key === key)) seen.errors.push({ key, description, frames });
      }
    } catch {
      /* a spectator never throws into what it watches */
    }
  });
  // The text around a place in a script the page loaded.
  seen.codeAt = async (frame, before = 700, after = 700) => {
    if (!sources.has(frame.scriptId)) {
      const { scriptSource } = await send('Debugger.getScriptSource', { scriptId: frame.scriptId });
      sources.set(frame.scriptId, scriptSource || '');
    }
    const text = sources.get(frame.scriptId);
    let at = 0;
    for (const line of text.split('\n').slice(0, frame.line)) at += line.length + 1;
    at += frame.column;
    return at > 0 && at <= text.length ? text.slice(Math.max(0, at - before), at + after) : '(that place is not in a script the page loaded)';
  };
  // The text around the first places a script the page loaded has these words.
  seen.codeAround = (needle, before = 700, after = 700, times = 2) => {
    const found = [];
    for (const text of code) {
      for (let at = text.indexOf(needle); at >= 0 && found.length < times; at = text.indexOf(needle, at + needle.length)) found.push(text.slice(Math.max(0, at - before), at + after));
    }
    return found;
  };
  // With MINIMAIL_BENCH_CODE_DIR set, every file of code the page loaded is
  // written there, to be read afterwards without another look: Google's code,
  // which is nobody's private matter. Says how many.
  seen.writeCode = () => {
    const dir = process.env.MINIMAIL_BENCH_CODE_DIR;
    if (!dir) return 0;
    fs.mkdirSync(dir, { recursive: true });
    code.forEach((text, n) => fs.writeFileSync(path.join(dir, `${String(n).padStart(3, '0')}.js`), text));
    fs.writeFileSync(path.join(dir, 'from.json'), JSON.stringify(codeFrom, null, 1));
    return code.length;
  };
  for (const domain of ['Network', 'Runtime', 'Debugger']) wc.debugger.sendCommand(`${domain}.enable`, {}).catch(() => {});
  return seen;
}

async function senderPictures(target, accounts) {
  const gmail = target.PROVIDERS.gmail;
  // Whether an account is signed in is read from its feed, and the first answer
  // lands a moment after its page starts: ask before that and the answer is
  // "not yet" (seen 2026-12-06: a look that skipped every account).
  const waiting = Date.now() + 40000;
  while (Date.now() < waiting && accounts.some((acct) => providerOf(acct) === 'gmail' && target.views.get(acct.id) && !target.views.get(acct.id).feedState)) await sleep(500);
  const entry = accounts.map((acct, index) => [index, acct]).find(([, acct]) => providerOf(acct) === 'gmail' && target.views.get(acct.id)?.feedState === 'ok');
  if (!entry) return console.log('[bench] no Gmail account answered with a working feed');
  const [i, acct] = entry;
  const rec = target.views.get(acct.id);
  const ses = session.fromPartition('persist:' + acct.id);
  const slot = (rec.view && gmail.mailboxFromUrl(rec.view.webContents.getURL())) || acct.mailboxSlot || '0';
  // Drawn off screen — to a bitmap nobody looks at — and never shown.
  const page = new BrowserWindow({ show: false, width: 1280, height: 960, webPreferences: { session: ses, offscreen: true } });
  page.webContents.setFrameRate(10);
  const seen = watchRequests(page.webContents);
  const started = Date.now();
  await page.loadURL(gmail.urlForMailbox(slot)).catch(() => {});
  const read = (wc) => wc.executeJavaScript(SENDER_ROWS_SNIPPET, false).catch((err) => ({ error: String(err).slice(0, 200) }));
  const state = async (step, info) => {
    const { rows = 0, pictures = 0, letters = 0, placeholders = 0 } = info || {};
    console.log(
      `[bench] ${step} at ${((Date.now() - started) / 1000).toFixed(1)}s: rows ${rows}, senders with a picture ${pictures}, with a letter ${letters}, still blank ${placeholders}, ` +
        `page ${info.visibility}, focus ${info.focus}, errors thrown so far ${seen.errors.length}${info.error ? ' — ' + info.error : ''}`,
    );
    return pictures + letters > 0;
  };
  const cdp = (method, params) => page.webContents.debugger.sendCommand(method, params).catch(() => {});
  // Where the first row's picture is, for the pointer.
  const firstPicture = () =>
    page.webContents
      .executeJavaScript('(() => { const c = document.querySelector("tr.zA td.apU"); if (!c) return null; const r = c.getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]; })()', false)
      .catch(() => null);
  await sleep(12000);
  let filled = await state(`${accountKey(target, i)}, drawn off screen and never shown`, await read(page.webContents));
  // With MINIMAIL_BENCH_PATIENCE_MS set, simply wait that long first, and look
  // every 20 seconds: maybe the page fills the pictures in, only later.
  const patience = Number(process.env.MINIMAIL_BENCH_PATIENCE_MS) || 0;
  for (let waited = 0; !filled && waited < patience; waited += 20000) {
    await sleep(20000);
    filled = await state('… and left alone', await read(page.webContents));
  }
  if (!filled && process.env.MINIMAIL_BENCH_STIMULI === '1') {
    // A wheel turn over the list and back, and the pointer resting on the first
    // row's picture. No click: a click would open the conversation.
    const spot = (await firstPicture()) || [300, 300];
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: spot[0] + 200, y: spot[1] + 200, deltaX: 0, deltaY: 120 });
    await sleep(2500);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: spot[0] + 200, y: spot[1] + 200, deltaX: 0, deltaY: -120 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spot[0] + 200, y: spot[1] + 200 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spot[0], y: spot[1] });
    await sleep(7000);
    filled = await state('… then after a wheel turn over the list and back, and the pointer on the first row', await read(page.webContents));
  }
  // Shown, from here on, only on a desktop of its own.
  if (!filled && process.env.MINIMAIL_BENCH_SHOW === '1') {
    page.showInactive();
    await sleep(10000);
    filled = await state('… then shown (inactive)', await read(page.webContents));
    if (!filled) {
      page.focus();
      await sleep(8000);
      filled = await state('… then shown and focused', await read(page.webContents));
    }
  }
  if (filled) await sleep(3000); // let what has been decided finish arriving
  const info = await read(page.webContents);
  const full = (info && info.full) || [];
  if (info) delete info.full;
  console.log(`[bench] ${accountKey(target, i)}, the Inbox rows: ${JSON.stringify(info, null, 1)}`);
  for (const [n, error] of seen.errors.slice(0, 6).entries()) {
    console.log(`[bench] error ${n + 1} of the page's own: ${error.description.replace(/\s+/g, ' ')}`);
    for (const frame of error.frames) console.log(`[bench]     ${frame.in}`);
    if (error.frames[0]) console.log(`[bench]     the code there: ${mask(await seen.codeAt(error.frames[0], 500, 500)).replace(/\s+/g, ' ')}`);
  }
  for (const [n, text] of seen.reported.slice(0, 8).entries()) console.log(`[bench] error ${n + 1} as the page reported it: ${text.replace(/\s+/g, ' ').slice(0, 900)}`);
  await sleep(2000); // the last files of code are still being handed over
  const codeDir = process.env.MINIMAIL_BENCH_CODE_DIR;
  const written = seen.writeCode();
  console.log(`[bench] files of code the page loaded: ${written}${codeDir ? ` (written to ${codeDir})` : ''}`);
  const couldNot = [...seen.unparsed];
  const kinds = new Map();
  for (const [url] of couldNot) {
    const kind = /^data:/.test(url) ? 'a data: address' : /^blob:/.test(url) ? 'a blob: address' : url === '(inline)' ? 'written into the page' : /^https?:/.test(url) ? shapeOf(url).replace(/\?.*/, '') : 'something else';
    kinds.set(kind, (kinds.get(kind) || 0) + 1);
  }
  console.log(`[bench] scripts the page could not make sense of: ${couldNot.length}`);
  for (const [kind, count] of [...kinds].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`[bench]     ${String(count).padStart(4)}  ${kind}`);
  for (const [url, where] of couldNot.slice(0, 4)) console.log(`[bench]     e.g. ${shapeOf(url)} — ${where}`);
  page.destroy();

  for (const src of full.slice(0, 3)) {
    const tries = [['as served', src, ses], ['a 128px cut', src.replace(/=s\d+(-[a-z-]+)?$/i, '=s128'), ses], ['without the account', src, session.defaultSession]];
    for (const [label, url, via] of tries) {
      try {
        const res = await net.fetch(url, { redirect: 'error', session: via });
        const buf = Buffer.from(await res.arrayBuffer());
        const size = buf.length ? nativeImage.createFromBuffer(buf).getSize() : { width: 0, height: 0 };
        console.log(`[bench]   fetch ${label}: ${res.status} ${(res.headers.get('content-type') || '').split(';')[0]} ${buf.length} bytes ${size.width ? size.width + 'x' + size.height : 'not an image'}`);
      } catch (err) {
        console.log(`[bench]   fetch ${label}: failed — ${String(err).slice(0, 120)}`);
      }
    }
  }
  const list = (map, title, n = 70) => {
    const rows = [...map].sort((a, b) => b[1] - a[1]);
    console.log(`[bench] ${title}: ${rows.reduce((sum, [, count]) => sum + count, 0)} (${rows.length} shapes)`);
    for (const [shape, count] of rows.slice(0, n)) console.log(`[bench]   ${String(count).padStart(3)}  ${shape}`);
  };
  list(seen.told, 'what the spectator was told, by kind', 40);
  list(seen.made, 'requests the page made');
  const aboutPeople = new Map();
  for (const [shape, count] of seen.made) if (/people|ookup|contact|hovercard|photo|avatar/i.test(shape)) aboutPeople.set(shape, count);
  list(aboutPeople, 'requests the page made that are about people (a lookup, a contact, a photo)', 30);
  list(seen.failed, 'requests that failed');
  list(seen.carriers, 'replies carrying a picture address', 12);
  if (seen.snippet) console.log(`[bench] the structure around the first picture address in such a reply: ${seen.snippet}`);
  const pictures = new Map();
  for (const [shape, count] of pictureRequests) pictures.set(shape, (pictures.get(shape) || 0) + count);
  list(pictures, 'picture requests answered (through the session)', 30);
}

async function measure(target) {
  // Nothing may reach the screen or the speakers.
  target.setNotifier(() => {});
  target.setSound(() => {});
  target.setOpener(async () => {});
  target.setProviderMenu(() => {});
  target.setMuteMenu(() => {});
  target.settings.sleepAccounts = false; // measure pages that are loaded and left alone

  const accounts = target.settings.accounts;
  const extra = (process.env.MINIMAIL_BENCH_BLOCK || '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => /^[a-z0-9.-]+$/.test(h));
  const signIns = new Set(EXTRA_SIGNIN_HOSTS);
  for (const provider of Object.values(target.PROVIDERS)) {
    for (const host of provider.hosts) if (!provider.mailHosts.includes(host)) signIns.add(host);
  }
  for (const acct of accounts) {
    const ses = session.fromPartition('persist:' + acct.id);
    blockHosts(ses, signIns, extra);
  }
  blockHosts(session.defaultSession, signIns, extra);
  // Start at the mail app itself. Signed in, it loads; signed out, it redirects
  // to a sign-in host — which is blocked, so that is where the page stops.
  target.PROVIDERS.gmail.startForMailbox = target.PROVIDERS.gmail.urlForMailbox;

  const plan = process.env.MINIMAIL_BENCH_PLAN || 'purge';
  console.log(`[bench] electron ${process.versions.electron}, chromium ${process.versions.chrome}, ${accounts.length} account(s), plan ${plan}`);
  console.log(`[bench] switches: ${process.env.MINIMAIL_BENCH_SWITCHES || '(none)'}   extra hosts refused: ${extra.join(', ') || '(none)'}`);
  if (plan === 'senders') for (const acct of accounts) watchPictures(session.fromPartition('persist:' + acct.id));

  const t0 = Date.now();
  for (const [i, acct] of accounts.entries()) {
    target.ensureRecord(acct.id);
    target.wakeView(acct.id);
    target.views.get(acct.id).view.setVisible(i === 0); // as in the app: one showing, the rest behind it
  }
  // How long until each page first shows its Inbox: what reloading it costs.
  // (What an "unload and check every few minutes" account would pay each time.)
  if (plan === 'senders') return senderPictures(target, accounts);

  const seen = new Set();
  const firstInbox = setInterval(() => {
    for (const [i, acct] of accounts.entries()) {
      const rec = target.views.get(acct.id);
      if (rec && rec.signedIn && !seen.has(acct.id)) {
        seen.add(acct.id);
        console.log(`[bench] inbox title first seen: ${accountKey(target, i)} at ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      }
    }
    if (Date.now() - t0 > 60000) clearInterval(firstInbox);
  }, 500);
  const at = async (s, phase) => {
    const wait = t0 + s * 1000 - Date.now();
    if (wait > 0) await sleep(wait);
    return sample(target, s, phase);
  };
  const samples = [];
  if (plan === 'linger') return lingerTimeline(target, accounts, at);
  if (plan === 'shot') return shotTimeline(target, accounts);
  if (plan === 'doze') {
    for (const s of [5, 10]) samples.push(await at(s, 'loaded'));
    await dozeTimeline(target, accounts, at);
    describe(target);
    return;
  }
  for (const s of [15, 30, 45, 60]) samples.push(await at(s, 'hidden'));

  if (plan === 'frames') {
    // Do the extra processes stay while the pages are left alone and hidden?
    for (const s of [60, 180, 300]) {
      await at(s, 'hidden');
      describe(target);
    }
  } else {
    for (const s of [90, 120]) samples.push(await at(s, 'hidden'));
  }

  const pages = accounts.map((a) => target.views.get(a.id).view).filter(Boolean).map((v) => v.webContents);
  if (plan === 'purge' && pages.length) {
    // 1. A full garbage collection of one page only.
    await protocol(pages[0], 'HeapProfiler.collectGarbage', {});
    for (const s of [135, 150]) samples.push(await at(s, 'gc-one'));
    if (pages[1]) {
      // 2. What Chromium tells every process when memory is getting short.
      await protocol(pages[1], 'Memory.simulatePressureNotification', { level: 'moderate' });
      for (const s of [165, 180, 195]) samples.push(await at(s, 'pressure'));
      await protocol(pages[1], 'Memory.simulatePressureNotification', { level: 'critical' });
      for (const s of [210, 225]) samples.push(await at(s, 'critical'));
    }
  }

  if (process.env.MINIMAIL_BENCH_SHOW === '1' && target.win && !target.win.isDestroyed()) {
    target.win.showInactive(); // on screen, but focus stays where the user left it
    await sleep(1000);
    for (const [s, phase] of [[125, 'shown-5s'], [145, 'shown-25s'], [175, 'shown-55s']]) samples.push(await at(s + (plan === 'plain' ? 0 : 110), phase));
    target.win.hide();
  }

  describe(target);
  // Is the marker that says "a compose box is open in this page" (Gmail's
  // g_editable) absent from a page that just shows the Inbox? If it were not,
  // Minimail could never safely unload a Gmail page it is showing.
  for (const [i, acct] of accounts.entries()) {
    const rec = target.views.get(acct.id);
    const wc = rec && rec.view ? rec.view.webContents : null;
    if (providerOf(acct) !== 'gmail' || !wc) continue;
    const open = await wc.executeJavaScript('!!document.querySelector(\'[g_editable="true"]\')', false).catch((err) => 'error: ' + String(err).slice(0, 80));
    console.log(`[bench] compose marker on ${accountKey(target, i)} (Inbox showing): ${open}`);
  }
  // Where each page ended up. A sign-in host cannot appear here: it is blocked.
  for (const [i, acct] of accounts.entries()) {    const rec = target.views.get(acct.id);
    const wc = rec && rec.view ? rec.view.webContents : null;
    let host = 'unloaded';
    if (wc) {
      try {
        host = new URL(wc.getURL()).host || '(no page)';
      } catch {
        host = '(no page)';
      }
    }
    console.log(`[bench] ${accountKey(target, i)}: ${host}  inboxSeen=${!!(rec && rec.signedIn)}`);
  }
  for (const [what, list] of [['sign-in', [...new Set(blockedSignIns)]], ['extra', [`${blockedExtra} request(s)`]]]) {
    if (list.length) console.log(`[bench] refused ${what} host requests: ${list.slice(0, 8).join(' | ')}`);
  }
  console.log(`[bench] ${samples.length} samples`);
  console.log('[bench] ' + JSON.stringify(samples));
}

// A mistake inside a listener, a timer or a callback would otherwise bring up
// a modal error box on the user's screen — one for each one. On 2026-12-06 a
// listener in this rig threw on every request the page made, and the user had
// to dismiss a storm of them by hand. So: say why, and end the run at once.
function endOnMistake(what, err) {
  console.log(`[bench] FAIL  ${what}: ${String((err && err.stack) || err).slice(0, 600)}`);
  process.exit(5);
}

function run(_flag, target) {
  if (process.env.MINIMAIL_ALLOW_ACCOUNT_PAGES !== '1') {
    console.log('[bench] not run: this mode loads your real mail pages (in a hidden window, on a copy of the profile).');
    console.log('[bench] say so, then re-run with MINIMAIL_ALLOW_ACCOUNT_PAGES=1 and MINIMAIL_BENCH_PROFILE=<copy>.');
    return app.exit(0);
  }
  process.on('uncaughtException', (err) => endOnMistake('uncaught', err));
  process.on('unhandledRejection', (err) => endOnMistake('unhandled rejection', err));
  // Run where there is no console to write to — on a desktop of its own, say,
  // where nothing it draws can reach anyone: say it to a file as well.
  if (process.env.MINIMAIL_BENCH_LOG) {
    const say = console.log;
    console.log = (...args) => {
      say(...args);
      try {
        fs.appendFileSync(process.env.MINIMAIL_BENCH_LOG, args.map(String).join(' ') + '\n');
      } catch {
        /* the file cannot be written: the console still has it */
      }
    };
  }
  // A run that throws must report why and exit, not sit there until the watchdog.
  measure(target)
    .then(() => app.exit(0))
    .catch((err) => {
      console.log(`[bench] FAIL  the run threw: ${String((err && err.stack) || err).slice(0, 600)}`);
      process.exit(5);
    });
}

// Last resort, like the other modes: never sit there until someone kills it.
setTimeout(() => {
  console.log('[bench] FAIL  the run did not finish within 9 minutes');
  process.exit(4);
}, 9 * 60000).unref();

module.exports = { run };
