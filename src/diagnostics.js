'use strict';
// Developer diagnostics, opt-in via a CLI flag. None of this runs in normal use.
//
//   --autotest    Offline smoke test in a throwaway profile: the shell bridge, the
//                 IPC guards, view geometry, the account payload, the download toast.
//   --experiment  Offline end-to-end flows against a lab on 127.0.0.1: downloads,
//                 popups, link handling, sign-in windows and bridges, compose windows, shortcuts, unread
//                 counts and new-mail detection (title-based and feed-based),
//                 a sender's picture on a banner, auto-sleep, and leaving by
//                 closing the window. With MINIMAIL_EXPERIMENT_LOG=<file>, its
//                 output goes to that file too (for a desktop of its own).
//   --leave       Offline, and short: a page with unsaved changes, a download still
//                 running and what quitting does about both; what "Copy activity"
//                 tells of a link; an account put to sleep while it was loading;
//                 what counts as the user's own click.
//   --shot        Renders the shell (or, with SHOT=settings, the settings window)
//                 from an isolated copy of the real settings; prints layout metrics
//                 and writes a PNG (SHOT_OUT).
//   --probe       Reports on the real, signed-in profile: counts, avatars, and —
//                 in a hidden window — where the start URL and a compose link lead.
//   --online      ASK THE USER FIRST. The only mode that loads a mail service's
//                 real sign-in page, which puts sign-in prompts (passkeys, Hello,
//                 authenticator pushes) on their screen. Refuses to run unless
//                 MINIMAIL_ALLOW_SIGNIN_PAGES=1 is set.
//
// "Offline" is meant literally: the offline modes register their own services,
// whose start URL, compose link and feed are all served from 127.0.0.1, and
// they record toasts and "open in the browser" calls instead of showing them.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
// The lab's second address (see setupLab): 127.0.0.2 where the system answers on it, IPv6's loopback on macOS.
const SIGN_IN_ADDRESS = process.platform === 'darwin' ? '::1' : '127.0.0.2';
const SIGN_IN_HOST = process.platform === 'darwin' ? '[::1]' : '127.0.0.2';
const { app, BrowserWindow, session, nativeImage, screen, net } = require('electron');
const { createRiseTracker, parseWebmailTitle, parseProtonTitle } = require('./parsers');
const { composeQuery } = require('./providers');
const { encodePngRect } = require('./png');
const { mailClientEntries } = require('./mailclient');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RUN_LIMIT_MINUTES = 6;

function checklist(tag) {
  const results = [];
  const list = {
    check(name, ok, detail) {
      results.push(!!ok);
      console.log(`[${tag}] ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  —  ' + detail : ''}`);
    },
    // Print the tally without exiting; the caller decides how to leave.
    done() {
      clearTimeout(watchdog);
      const failed = results.filter((r) => !r).length;
      console.log(`[${tag}] ${results.length - failed}/${results.length} checks passed`);
      return failed;
    },
    finish() {
      const failed = list.done();
      app.exit(failed ? 1 : 0);
      setTimeout(() => process.exit(failed ? 1 : 0), 5000); // a hard stop if app.exit() were ever to hang
    },
  };
  // A run that stops without reporting — a thrown error nobody caught, a wait
  // that never ends — must still end, and say why.
  const watchdog = setTimeout(() => {
    console.log(`[${tag}] FAIL  the run did not finish within ${RUN_LIMIT_MINUTES} minutes`);
    process.exit(4);
  }, RUN_LIMIT_MINUTES * 60000);
  return list;
}

// Leaves through the same door a user does — closing the window — and fails
// loudly if the process is still alive afterwards: a leftover process holding
// the single-instance lock would make the next launch appear to do nothing.
// `closer` is how the door is closed this time; by default the window's own.
async function quitLikeAUser(target, suite, closer) {
  suite.check('every window but the main one is closed', BrowserWindow.getAllWindows().length === 1, windowList().join(' | '));
  const failed = suite.done() ? 1 : 0;
  const watchdog = setTimeout(() => {
    console.log('[exp] FAIL  the process is still running 8s after the window was closed');
    process.exit(3);
  }, 8000);
  const quitting = new Promise((resolve) => app.once('will-quit', resolve));
  if (closer) await closer();
  else target.win.close();
  await quitting;
  clearTimeout(watchdog);
  app.exit(failed);
}

const windowList = () =>
  BrowserWindow.getAllWindows().map((w) => `${w.id}:${w.isVisible() ? 'visible' : 'hidden'}:${w.webContents.getURL().slice(0, 48) || '""'}`);

const METRICS = `(() => {
  const rect = (s) => {
    const el = document.querySelector(s);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: Math.round(r.top * 10) / 10, bottom: Math.round(r.bottom * 10) / 10, left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10 };
  };
  return {
    dpr: devicePixelRatio, iw: innerWidth, ih: innerHeight,
    titlebar: rect('#titlebar'), sidebar: rect('#sidebar'), accounts: rect('#accounts'),
    acct: rect('.acct'), add: rect('#add'), gear: rect('#settings'), collapse: rect('#collapse'),
    contentHeight: Math.ceil(document.body.getBoundingClientRect().bottom),
    scrollbar: window.innerWidth - document.documentElement.clientWidth,
    account: (document.getElementById('account') || {}).textContent,
    unreadChip: (document.getElementById('unread') || {}).textContent,
    logoLoaded: !!(document.getElementById('logo') && document.getElementById('logo').naturalWidth),
    toast: (() => {
      const t = document.getElementById('dl-toast');
      return t ? { shown: t.classList.contains('show'), file: document.getElementById('dl-file').textContent, right: rect('#dl-toast').right } : null;
    })(),
  };
})()`;

// ---------------------------------------------------------------------------
// The lab: mail services that exist only on 127.0.0.1
// ---------------------------------------------------------------------------

const escapeXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Three stand-ins for real services. `localfeed` behaves like Gmail (a feed
// that works with the page closed), `local` like Outlook/Yahoo/Proton (page
// title only), and `localbare` additionally has no compose link, like Proton.
//
// `lab.feed.entries[].email` is who an entry is from (x@y.z unless set), and
// with `lab.page.pictures` set to { address: picture address } the pages show
// an Inbox list with Gmail's markup, one row per address: a sender whose
// address is null there has Gmail's blank placeholder in the picture's place.

// The rows of an Inbox list, with the markup Gmail uses (read off its page and
// from its code on 2026-12-06): a row is tr.zA, the sender's address sits in
// an [email] span, and the picture is the image of the row's apU cell. Kept
// out of the page's layout, which other checks measure.
const BLANK_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const inboxRows = (pictures) =>
  '<table style="position:absolute;left:-9999px"><tbody>' +
  Object.entries(pictures)
    .map(([email, src]) =>
      `<tr class="zA"><td class="PF xY PE"></td><td class="oZ-x3 xY"></td><td class="apU xY"><span class="aXw T-KT"><img class="T-KT-JX" src="${src || BLANK_PIXEL}"></span></td>` +
      `<td class="yX xY"><span class="yP xX" email="${email}" name="x">x</span></td></tr>`,
    )
    .join('') +
  '</tbody></table>';

async function setupLab(target) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'test', 'download-page.html'), 'utf8'); // text: the rows go into it
  // A 20x12 picture: its size is how a check tells it was the one on a banner.
  const pixels = Buffer.alloc(20 * 12 * 4);
  for (let i = 0; i < pixels.length; i += 4) Buffer.from([0x2b, 0xb6, 0x73, 0xff]).copy(pixels, i); // the lab's colour
  const lab = { hits: [], feed: { count: 0, entries: [] }, page: { pictures: null }, feedStatus: null, feedDown: false, picture: encodePngRect(20, 12, pixels) };
  // Standing in for GitHub's answer to "which release is the newest?": `release`
  // as GitHub lays that answer out, and what can go wrong with asking.
  Object.assign(lab, { release: {}, releaseStatus: null, releaseDown: false, releaseHang: false, releaseRedirect: false, releaseHeaders: null });
  const handler = (req, res) => {
    lab.hits.push({ path: req.url, at: Date.now() });
    if (req.url === '/release-latest') {
      lab.releaseHeaders = req.headers;
      if (lab.releaseDown) return req.socket.destroy();
      if (lab.releaseHang) return; // never answers
      if (lab.releaseRedirect) {
        res.writeHead(302, { location: '/inbox' });
        return res.end();
      }
      res.writeHead(lab.releaseStatus || 200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(lab.release || {}));
    }
    if (req.url === '/feed') {
      if (lab.feedDown) return req.socket.destroy(); // the service cannot be reached at all
      res.writeHead(lab.feedStatus || 200, { 'content-type': 'application/atom+xml; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(
        `<feed><title>Inbox</title><fullcount>${lab.feed.count}</fullcount>` +
          lab.feed.entries.map((e) => `<entry><title>${escapeXml(e.subject)}</title>${e.link ? `<link rel="alternate" href="${escapeXml(e.link)}" type="text/html"/>` : ''}<id>tag:lab,2004:${escapeXml(e.id)}</id><name>${escapeXml(e.sender)}</name><email>${escapeXml(e.email || 'x@y.z')}</email></entry>`).join('') +
          '</feed>',
      );
    }
    if (req.url === '/picture.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      return res.end(lab.picture);
    }
    if (req.url === '/hang') return; // a page that never comes
    if (req.url === '/slow-download') {
      // Begins, and never ends by itself.
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="slow.bin"', 'content-length': 10000000 });
      return res.write(Buffer.alloc(200000));
    }
    if (req.url === '/redirect-to-inbox' || req.url === '/redirect-away') {
      res.writeHead(302, { location: req.url === '/redirect-to-inbox' ? '/inbox' : 'https://outside.example.test/redirect' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(lab.page.pictures ? html.replace('</body>', inboxRows(lab.page.pictures) + '</body>') : html);
  };
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  lab.base = `http://127.0.0.1:${server.address().port}`;
  lab.url = (route, query) => `${lab.base}/${route}${query || ''}`;
  // The same pages on a second address, standing for a service's sign-in area:
  // as accounts.google.com is to mail.google.com — kept inside, but not where
  // the mail is.
  // macOS only answers on 127.0.0.1 out of the box, so there the second address is IPv6's loopback.
  const signIn = http.createServer(handler);
  await new Promise((resolve) => signIn.listen(server.address().port, SIGN_IN_ADDRESS, resolve));
  lab.signIn = `http://${SIGN_IN_HOST}:${server.address().port}`;
  // …and a third, under another name, for a site that is neither but that
  // signing in passes through: as www.google.com is to accounts.google.com.
  // One path of it is a bridge. (Still this machine: localhost is loopback.)
  const bridgeSite = http.createServer(handler);
  await new Promise((resolve) => bridgeSite.listen(0, '127.0.0.1', resolve));
  lab.bridgeSite = `http://localhost:${bridgeSite.address().port}`;
  const servers = [server, signIn, bridgeSite];
  // Each says what it still holds, so a close that does not finish says which one; one that
  // hangs on a connection is made to let go of it rather than hold the whole run.
  lab.close = () => Promise.all(servers.map((s, i) => new Promise((resolve) => {
    s.getConnections((_err, count) => console.log(`[lab] closing service ${i + 1} with ${count} connection(s) open`));
    const giveUp = setTimeout(() => {
      console.log(`[lab] service ${i + 1} still open after 3 s: letting go of what it holds`);
      s.closeAllConnections();
    }, 3000);
    s.close(() => {
      clearTimeout(giveUp);
      resolve();
    });
  })));

  const shared = { mailHosts: ['127.0.0.1'], hosts: ['127.0.0.1'], testOrigin: lab.base, inbox: parseWebmailTitle, color: '#2bb673' };
  Object.assign(target.PROVIDERS, {
    local: {
      ...shared,
      id: 'local',
      name: 'Local test service',
      short: 'Local',
      start: lab.url('start'),
      compose: (mailto) => {
        const query = composeQuery(mailto);
        return query === null ? null : lab.url('compose', '?' + query);
      },
    },
    localbare: { ...shared, id: 'localbare', name: 'Local test service, no compose link', short: 'Local', start: lab.url('start') },
    // One whose compose link is safe to open before the app knows whether it is signed in, like Proton Mail's.
    localcold: {
      ...shared, id: 'localcold', name: 'Local test service, cold compose', short: 'Local', start: lab.url('start'), composeCold: true,
      compose: (mailto) => {
        const query = composeQuery(mailto);
        return query === null ? null : lab.url('compose', '?' + query);
      },
    },
    // The lab page, read with Proton Mail's title parser.
    localproton: { ...shared, id: 'localproton', name: 'Local test service, Proton Mail titles', short: 'Local', start: lab.url('start'), inbox: parseProtonTitle },
    // Like Gmail, its pages can show a sender's picture, kept on the service's own address.
    // …and with a sign-in area of its own, on the lab's second address, and a bridge on a third — a path signing in passes through that is neither.
    localfeed: { ...shared, id: 'localfeed', name: 'Local test service with a feed', short: 'Local', start: lab.url('start'), feed: { url: lab.url('feed'), cookiesFor: lab.base }, senderPicture: lab.base, hosts: [...shared.hosts, SIGN_IN_HOST], bridges: [`${lab.bridgeSite}/bridge/`], testOrigin: [lab.base, lab.signIn, lab.bridgeSite] },
  });
  return lab;
}

// "Offline" is enforced, not merely intended: every request the app tries to
// make beyond 127.0.0.1 is cancelled and recorded, so a mistake in this file
// cannot reach a real sign-in page.
const offMachine = [];
const guarded = new WeakSet();
function enforceOffline() {
  app.on('web-contents-created', (_e, wc) => {
    const ses = wc.session;
    if (guarded.has(ses)) return;
    guarded.add(ses);
    ses.webRequest.onBeforeRequest((details, callback) => {
      if (/^(https?:\/\/(?:127\.0\.0\.[12]|\[::1\]|localhost)(?::\d+)?\/|file:|data:|blob:|about:|devtools:)/i.test(details.url)) return callback({});
      offMachine.push(details.url.slice(0, 120));
      callback({ cancel: true });
    });
  });
}

async function runOffline(target, body) {
  // Run on a desktop of its own (scripts/offscreen-desktop.ps1 — where nobody's
  // clicks reach the test window), the console reaches nobody. With
  // MINIMAIL_EXPERIMENT_LOG=<file> every line is written to that file as well.
  const logFile = process.env.MINIMAIL_EXPERIMENT_LOG;
  if (logFile) {
    const say = console.log;
    console.log = (...args) => {
      say(...args);
      try {
        fs.appendFileSync(logFile, `${args.map((a) => String(a)).join(' ')}\n`);
      } catch {
        /* nowhere left to say it */
      }
    };
  }
  enforceOffline();
  const toasts = [];
  const sounds = [];
  const muteMenus = { mute: [] };
  const opened = [];
  // With the picture a banner carried, by its size: what tells the sender's from the account's.
  // What a banner knows, and the way it is taken back: the real one comes back from the same seam.
  target.setNotifier((id, title, text, icon, opts) => {
    const banner = { id, title, text, silent: !!opts.silent, icon: icon ? `${icon.getSize().width}x${icon.getSize().height}` : null, open: opts.open || null, closed: false };
    banner.close = () => {
      banner.closed = true;
    };
    toasts.push(banner);
    return banner;
  });
  target.setSound(() => sounds.push(Date.now()));
  target.setMuteMenu((x, y) => muteMenus.mute.push({ x, y }));
  target.setOpener((url) => {
    opened.push(String(url));
    return Promise.resolve();
  });
  process.env.MINIMAIL_POLL_MS = '1500'; // the lab's feed is polled briskly
  const lab = await setupLab(target);
  try {
    return await body({ lab, toasts, sounds, muteMenus, opened, offMachine });
  } finally {
    await lab.close();
  }
}

// ---------------------------------------------------------------------------
// --autotest
// ---------------------------------------------------------------------------

async function autotest(target) {
  const suite = checklist('autotest');
  const { check } = suite;
  await runOffline(target, async ({ lab, offMachine, muteMenus, toasts, sounds }) => {
    await sleep(1500);
    const wc = target.win.webContents;
    const run = (code) => wc.executeJavaScript(code);
    check('the shell bridge is exposed', (await run('typeof window.minimail')) === 'object');
    const listed = await run('window.minimail.list()');
    check('accounts:list returns { accounts, prefs }', Array.isArray(listed.accounts) && typeof listed.prefs.prefetchAccounts === 'boolean', JSON.stringify(listed).slice(0, 110));
    const unknown = await run('window.minimail.setPref("notARealKey", true)');
    check('prefs:set ignores unknown keys', !('notARealKey' in unknown));
    const badType = await run('window.minimail.setPref("showBadge", "yes")');
    check('prefs:set ignores non-boolean values', typeof badType.showBadge === 'boolean');
    const version = await run('window.minimail.getVersion()');
    check('app:version resolves', typeof version === 'string' && version.length > 0, version);

    // The "+" button must ask which mail service, where it was clicked. The
    // menu itself is recorded rather than opened.
    const menus = [];
    target.setProviderMenu((x, y) => menus.push({ x, y }));
    const plus = await run(`(() => {
      const r = document.getElementById('add').getBoundingClientRect();
      const x = Math.round(r.left + 5), y = Math.round(r.top + 5);
      document.getElementById('add').dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, bubbles: true }));
      return { x, y };
    })()`);
    await sleep(300);
    check('the + button asks which mail service, at the click position', menus.length === 1 && menus[0].x === plus.x && menus[0].y === plus.y, JSON.stringify(menus));

    const { PROVIDER_ORDER } = require('./providers');
    const { dotImage } = require('./badge');
    const sizes = PROVIDER_ORDER.map((id) => {
      const image = dotImage(target.PROVIDERS[id].color);
      const size = image.getSize();
      return `${id} ${size.width}x${size.height}${image.isEmpty() ? ' EMPTY' : ''}`;
    });
    check('every mail service has a usable menu icon', sizes.every((s) => s.endsWith('16x16')), sizes.join(', '));
    check('the menu lists the services, Gmail first', PROVIDER_ORDER.join(',') === 'gmail,outlook,outlook-work,yahoo,aol,proton' && PROVIDER_ORDER.every((id) => target.PROVIDERS[id]?.name), PROVIDER_ORDER.map((id) => target.PROVIDERS[id]?.name || id).join(' | '));

    const id = target.addAccount('local');
    const view = target.views.get(id).view.webContents;
    for (let i = 0; i < 100 && !(view.getURL().startsWith(lab.base) && !view.isLoading()); i++) await sleep(100);
    check('an account view loads its service\u2019s start page', view.getURL().endsWith('/start'), view.getURL());
    const b = target.views.get(id).view.getBounds();
    check('the view sits beside the sidebar, below the title bar', b.x === 56 && b.y === 40 && b.width > 500 && b.height > 400, JSON.stringify(b));
    const me = (await run('window.minimail.list()')).accounts.find((a) => a.id === id);
    check('the sidebar is told which service the account is on', me && me.provider === 'local' && /^hsl\(/.test(me.color) && me.active, JSON.stringify(me));

    // --- the service badge on an avatar --------------------------------------------------
    // What an avatar shows: its letter (text directly in the button), whether the
    // service's mark fills it, and what its badge carries.
    const avatarOf = (label) =>
      run(`(() => {
        const b = [...document.querySelectorAll('.acct')].find((el) => el.title.startsWith(${JSON.stringify(label)}));
        if (!b) return null;
        const badge = b.querySelector('.provider');
        const path = badge && badge.querySelector('svg path');
        return {
          letter: [...b.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(''),
          photo: !!b.querySelector('img'),
          filledByMark: !!b.querySelector('svg.mark'),
          badge: badge ? (path ? path.getAttribute('d') : badge.textContent) : null,
          badgeColour: badge ? badge.style.background : null,
        };
      })()`);
    check('a freshly added account with no outline shows the service\u2019s initial, and no badge', JSON.stringify(await avatarOf('Local')) === JSON.stringify({ letter: 'L', photo: false, filledByMark: false, badge: null, badgeColour: null }), JSON.stringify(await avatarOf('Local')));

    // The real services' marks, sent to the shell the way the main process does.
    const { PROVIDERS: P } = require('./providers');
    const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const fake = (over) => ({ id: 'fake-' + over.label, label: over.label, avatar: over.avatar || null, color: 'hsl(0 0% 40%)', provider: over.provider, providerName: P[over.provider].short || P[over.provider].name, providerColor: P[over.provider].color, mark: over.mark !== undefined ? over.mark : P[over.provider].mark, count: 0, active: false, asleep: false, loading: false });
    const show = async (...accounts) => {
      wc.send('state:changed', { accounts, prefs: listed.prefs });
      await sleep(350);
    };

    await show(fake({ label: 'Proton Mail', provider: 'proton' }));
    let a = await avatarOf('Proton Mail');
    check('a freshly added Proton account shows the Proton mark as its avatar', a && a.filledByMark && a.badge === null, JSON.stringify(a));
    await run("document.querySelector('.acct').focus()");
    await show({ ...fake({ label: 'Proton Mail', provider: 'proton' }), count: 3 });
    check('an unread update keeps focus on the same account button', await run("document.activeElement === document.querySelector('.acct')"));
    check('the hidden download toast cannot take focus', await run("document.getElementById('dl-open').focus(); document.activeElement.id !== 'dl-open'"));
    check('the hidden find box cannot take focus either', await run("document.getElementById('find-text').focus(); document.activeElement.id !== 'find-text'"));

    await show(fake({ label: 'example@proton.me', provider: 'proton' })); // the usual Proton case: address known, never a photo
    a = await avatarOf('example@proton.me');
    check('a Proton account known by its address shows its initial, with a Proton badge', a && a.letter === 'E' && a.badge === P.proton.mark && a.badgeColour === 'rgb(109, 74, 255)', JSON.stringify(a));

    await show(fake({ label: 'someone@gmail.com', provider: 'gmail', avatar: PIXEL }));
    a = await avatarOf('someone@gmail.com');
    check('a Gmail account with a photo shows the photo, with a Gmail badge', a && a.photo && a.badge === P.gmail.mark && a.badgeColour === 'rgb(234, 67, 53)', JSON.stringify(a));

    await show(fake({ label: 'someone@outlook.com', provider: 'outlook' }));
    a = await avatarOf('someone@outlook.com');
    check('a service without an outline shows its initial on the badge', a && a.badge === 'O', JSON.stringify(a));

    // Nothing but an outline of drawing commands may be drawn into the page.
    await show(fake({ label: 'evil@example.com', provider: 'proton', mark: '"><img src=x onerror=window.__pwned=1>' }));
    a = await avatarOf('evil@example.com');
    const injected = await run(`!!document.querySelector('.acct img[src="x"]') || !!window.__pwned`);
    check('a "mark" that is not an outline is not put into the page', a && a.badge === 'P' && injected === false, JSON.stringify(a));

    // --- a name and a colour, as given in Settings ------------------------------------------
    await show({ ...fake({ label: 'example@proton.me', provider: 'proton' }), name: 'Work', ring: '#34a853' });
    a = await run(`(() => {
      const b = [...document.querySelectorAll('.acct')].find((el) => el.title.startsWith('Work'));
      if (!b) return null;
      return {
        letter: [...b.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(''),
        ring: b.classList.contains('ring'), colour: getComputedStyle(b, '::after').borderTopColor,
        title: b.title, badge: !!b.querySelector('.provider'),
      };
    })()`);
    check('an account with a name and a colour shows the first letter of the name, its badge, and the colour as a ring', JSON.stringify(a) === JSON.stringify({ letter: 'W', ring: true, colour: 'rgb(52, 168, 83)', title: 'Work — example@proton.me (Proton Mail) (Ctrl+1)', badge: true }), JSON.stringify(a));
    const named = await run(`window.minimail.describeAccount(${JSON.stringify(id)}, { name: '  Main   account ' })`);
    const afterNaming = (await run('window.minimail.list()')).accounts.find((one) => one.id === id);
    check('a name is kept as one line, and told to the sidebar; the address is not touched', JSON.stringify(named) === JSON.stringify({ name: 'Main account', color: null }) && afterNaming.name === 'Main account' && afterNaming.ring === null && typeof afterNaming.label === 'string', JSON.stringify({ named, name: afterNaming.name, ring: afterNaming.ring }));
    const notAColor = await run(`window.minimail.describeAccount(${JSON.stringify(id)}, { color: 'not a colour' })`);
    check('a colour not written "#rrggbb" is not kept, and the name is left alone', JSON.stringify(notAColor) === JSON.stringify({ name: 'Main account', color: null }), JSON.stringify(notAColor));
    check('…and no account, no change', (await run(`window.minimail.describeAccount('no-such-account', { name: 'x' })`)) === null);
    await run(`window.minimail.describeAccount(${JSON.stringify(id)}, { name: '' })`);

    // --- the newest release: never asked for from a test run -----------------------------------
    const releaseView = await run('window.minimail.checkForRelease()');
    check('a test run asks nothing about the newest release, by its own timer or by hand', target.releaseTimers() === 0 && releaseView.state === 'failed' && releaseView.on === true && offMachine.length === 0, JSON.stringify(releaseView));

    await show([]); // leave the shell empty again for the checks below
    await run('window.minimail.list()').then((real) => wc.send('state:changed', real));

    // --- each account's switches --------------------------------------------------------
    const saved = await run(`window.minimail.setAccountPref(${JSON.stringify(id)}, 'count', false)`);
    check('an account\u2019s "unread count" switch can be turned off', JSON.stringify(saved) === JSON.stringify({ count: false, sound: true, banner: true }), JSON.stringify(saved));
    let listed2 = await run('window.minimail.list()');
    check('…and the sidebar is told not to show its number', listed2.accounts[0].showCount === false && listed2.accounts[0].notify.count === false, JSON.stringify(listed2.accounts[0].notify));
    // A count of 5 with the switch off must not draw the red number.
    const pillShown = async (showCount) => {
      const state = await run('window.minimail.list()');
      state.accounts = [{ ...state.accounts[0], count: 5, showCount }];
      wc.send('state:changed', state);
      await sleep(300);
      return run(`!!document.querySelector('.acct .dot')`);
    };
    check('…so no number is drawn on its avatar', (await pillShown(false)) === false);
    check('…while it is drawn when the switch is on', (await pillShown(true)) === true);
    const refused = [await run(`window.minimail.setAccountPref(${JSON.stringify(id)}, 'nope', false)`), await run(`window.minimail.setAccountPref('no-such-account', 'sound', false)`), await run(`window.minimail.setAccountPref(${JSON.stringify(id)}, 'sound', 'yes')`)];
    check('a switch that does not exist, an unknown account, or a value that is not on/off is refused', refused.every((r) => r === null || r === undefined) && (await run('window.minimail.list()')).accounts[0].notify.sound === true, JSON.stringify(refused));

    // --- the global mute -------------------------------------------------------------------
    await run(`(() => { const r = document.getElementById('mute').getBoundingClientRect(); document.getElementById('mute').dispatchEvent(new MouseEvent('click', { clientX: r.left + 4, clientY: r.top + 4, bubbles: true })); return true; })()`);
    await sleep(300);
    check('the speaker button asks for how long to mute, beside itself', muteMenus.mute.length === 1 && muteMenus.mute[0].x > 0 && muteMenus.mute[0].y > 0, JSON.stringify(muteMenus.mute));
    const until = await run(`window.minimail.setMute(Date.now() + 30 * 60000)`);
    check('muting for a while is remembered and reported to the sidebar', until.mutedUntil > Date.now() + 29 * 60000, JSON.stringify(until));
    const mutedLook = await run(`({ muted: document.getElementById('mute').classList.contains('muted'), title: document.getElementById('mute').title })`);
    check('…the speaker lights up as muted, with the time left in its tooltip', mutedLook.muted === true && /muted — \d+ minutes left/.test(mutedLook.title), JSON.stringify(mutedLook));
    const forever = await run(`window.minimail.setMute(8640000000000000)`);
    check('…"until I turn it back on" has no end time', forever.mutedUntil === 8640000000000000 && /until you turn them back on/.test(await run(`document.getElementById('mute').title`)), JSON.stringify(forever));
    const off = await run('window.minimail.setMute(0)');
    check('…and it turns back off', off.mutedUntil === 0 && (await run(`document.getElementById('mute').classList.contains('muted')`)) === false, JSON.stringify(off));
    const past = await run('window.minimail.setMute(Date.now() - 1000)');
    check('a mute that already ran out is not a mute', past.mutedUntil === 0, JSON.stringify(past));
    check('nothing made a sound or popped up during this', toasts.length === 0 && sounds.length === 0, `${toasts.length} banners, ${sounds.length} sounds`);

    if (process.env.MINIMAIL_FAKE_DL) {
      wc.send('download:done', { file: path.basename(process.env.MINIMAIL_FAKE_DL), path: process.env.MINIMAIL_FAKE_DL });
      await sleep(600);
      const toast = (await wc.executeJavaScript(METRICS)).toast;
      check('the download toast is shown with the file name', toast && toast.shown && toast.file === path.basename(process.env.MINIMAIL_FAKE_DL), JSON.stringify(toast));
    }
    await sleep(300);
    check('exactly one window is open', BrowserWindow.getAllWindows().length === 1, windowList().join(' | '));
    check('nothing was requested from outside this machine', offMachine.length === 0, offMachine.slice(0, 4).join(' | '));
  }).catch((err) => check('the run itself completed without throwing', false, String((err && err.stack) || err).slice(0, 400)));
  suite.finish();
}

// ---------------------------------------------------------------------------
// --experiment
// ---------------------------------------------------------------------------

async function experiment(target) {
  const suite = checklist('exp');
  const { check } = suite;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minimail-downloads-'));
  process.env.MINIMAIL_DOWNLOADS_DIR = dir; // nothing an experiment downloads can touch the real Downloads folder
  let quitWith = null; // set by the run where the window's own close is not the way out

  await runOffline(target, async ({ lab, toasts, sounds, opened, offMachine }) => {
    const state = () => target.win.webContents.executeJavaScript('window.minimail.list()');
    const account = async (id) => (await state()).accounts.find((a) => a.id === id);
    const wcOf = (id) => target.views.get(id).view.webContents;
    const onPage = (wc) => wc.getURL().startsWith(lab.base) && !wc.isLoading();
    const add = async (providerId) => {
      const id = target.addAccount(providerId);
      for (let i = 0; i < 100 && !onPage(wcOf(id)); i++) await sleep(100);
      return id;
    };
    const until = async (condition, ms = 8000) => {
      for (let i = 0; i < ms / 100 && !condition(); i++) await sleep(100);
      return condition();
    };
    // A page loaded only to be read is closed the moment its check ends, and
    // under load that can be before it answers a script — which then never
    // comes back. So a script sent to one of those pages is given longer than
    // any check may last, and a page that was lost says so, instead of
    // leaving the run waiting until its time is up.
    const toCheckPage = (wc, code) =>
      Promise.race([
        wc.executeJavaScript(code),
        sleep(10000).then(() => { throw new Error(`the page closed before it could answer: ${code.slice(0, 60)}`); }),
      ]);
    const setTitle = async (wc, title) => {
      await toCheckPage(wc, `document.title = ${JSON.stringify(title)}`);
      await sleep(350);
    };
    const closeExtras = async () => {
      for (const w of BrowserWindow.getAllWindows()) if (w !== target.win) w.close();
      await sleep(600);
    };
    const composeHits = () => lab.hits.filter((h) => h.path.startsWith('/compose?')).map((h) => h.path);

    const id = await add('local');
    const wc = wcOf(id);
    check('mail pages get no bridge', (await wc.executeJavaScript('typeof window.minimail')) === 'undefined');
    const mine = await account(id);
    check('a new account reports its service and takes the service\u2019s colour', mine.provider === 'local' && mine.providerName === 'Local' && /^hsl\(1[0-9][0-9] /.test(mine.color), JSON.stringify(mine));

    // --- downloads -------------------------------------------------------------------------
    const files = () => fs.readdirSync(dir).sort();
    const doneFiles = () => files().filter((file) => !/\.crdownload$/i.test(file)); // without what is still being written
    // Every step of every download, with its moment: where a slow one spends its time.
    const downloadSteps = [];
    wc.session.on('will-download', (_e, item) => {
      const started = Date.now();
      const note = (what) => downloadSteps.push(`"${item.getFilename().slice(0, 24)}" ${what} after ${Date.now() - started} ms`);
      note(`began (${item.state}, ${item.getMimeType() || 'no type yet'}, ${item.getTotalBytes()} bytes expected)`);
      item.on('updated', (_e, state) => note(`${state} (${item.state}, ${item.getReceivedBytes()} received)`));
      item.once('done', (_e, state) => note(`done ${state} (${item.state})`));
    });
    // Each download is waited for (up to half a minute) and how long it took is
    // said: one that is only slow must not read as one that never came.
    const waitFor = async (done, ms = 30000) => {
      const started = Date.now();
      for (let i = 0; i < ms / 50 && !done(); i++) await sleep(50);
      return Date.now() - started;
    };
    let took;
    await wc.executeJavaScript('popupBlob()');
    await sleep(500);
    console.log('[exp]   popup opened: ' + windowList().join(' | '));
    took = await waitFor(() => doneFiles().length === 1);
    console.log(`[exp]   the window.open(blob:) download was on disk after ${took} ms`);
    await sleep(Math.max(0, 4000 - took)); // its hidden window is closed two seconds after the download starts
    check('window.open(blob:) downloads the file', doneFiles().length === 1, files().join(', '));
    check('…and its hidden window is closed afterwards', BrowserWindow.getAllWindows().length === 1, windowList().join(' | '));

    await wc.executeJavaScript('anchorBlob("minimail-test-b.txt")');
    took = await waitFor(() => doneFiles().includes('minimail-test-b.txt'));
    console.log(`[exp]   the <a download> download was on disk after ${took} ms`);
    check('<a download> keeps its file name', doneFiles().includes('minimail-test-b.txt'), files().join(', '));

    const before = doneFiles().length;
    await wc.executeJavaScript('navigateBlob()');
    took = await waitFor(() => doneFiles().length === before + 1);
    console.log(`[exp]   the main-frame blob navigation download was on disk after ${took} ms`);
    check('a main-frame blob navigation becomes a download', doneFiles().length === before + 1, files().join(', '));
    check('…without navigating the page away', wc.getURL().endsWith('/start'), wc.getURL());

    await wc.executeJavaScript('anchorBlob("minimail-test-c.txt"); anchorBlob("minimail-test-c.txt")');
    took = await waitFor(() => doneFiles().includes('minimail-test-c.txt') && doneFiles().includes('minimail-test-c (1).txt'));
    console.log(`[exp]   two downloads at once were on disk after ${took} ms`);
    check('two same-named downloads at once do not overwrite each other', doneFiles().includes('minimail-test-c.txt') && doneFiles().includes('minimail-test-c (1).txt'), files().join(', '));
    const contents = fs.readFileSync(path.join(dir, 'minimail-test-c (1).txt'), 'utf8');
    check('…and both files have real contents', contents.includes('minimail-test-c.txt'), JSON.stringify(contents));
    check('no download shell windows are left behind', BrowserWindow.getAllWindows().length === 1, windowList().join(' | '));
    for (const step of downloadSteps) console.log(`[exp]   download ${step}`);
    if (process.platform === 'win32') {
      await wc.executeJavaScript('anchorBlob("minimail-case.txt"); anchorBlob("MINIMAIL-CASE.TXT")');
      check('case variants use separate download paths on Windows', await until(() => doneFiles().filter((file) => /^minimail-case.*\.txt$/i.test(file)).length === 2));
    }

    // --- popups and links -------------------------------------------------------------------
    const blank = await wc.executeJavaScript('blankPopup()');
    await sleep(2000);
    check('a page may open an about:blank window of its own', blank === true && BrowserWindow.getAllWindows().length === 2, windowList().join(' | '));
    await closeExtras();

    await wc.executeJavaScript("location.href = 'https://outside.example.test/article'");
    await sleep(900);
    check('a link outside the service goes to the browser, and the page stays put', wc.getURL().endsWith('/start') && opened.includes('https://outside.example.test/article'), `${wc.getURL()} | opened: ${opened.join(', ')}`);
    await wc.executeJavaScript(`location.href = ${JSON.stringify(lab.url('inbox'))}`);
    await until(() => onPage(wc) && wc.getURL().endsWith('/inbox'));
    await wc.loadURL(lab.url('redirect-to-inbox'));
    check('a server redirect within the service stays in the account', wc.getURL() === lab.url('inbox'));
    await wc.loadURL(lab.url('redirect-away')).catch(() => {});
    check('an off-provider server redirect is blocked without launching the browser', wc.getURL() === lab.url('inbox') && opened.length === 1);
    check('a link inside the service stays in the account view', wc.getURL().endsWith('/inbox'), wc.getURL());

    // Empty windows a page opened for an address that then went to the browser
    // must not linger; a redirect that follows a click is part of the click.
    // (The page never sees a synthetic mouse press, but the app's input tracking does.)
    const press = () => {
      wc.sendInputEvent({ type: 'mouseDown', x: 300, y: 300, button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x: 300, y: 300, button: 'left', clickCount: 1 });
    };
    const popups = () => BrowserWindow.getAllWindows().length - 1;
    await wc.executeJavaScript("window.open('about:blank').location.href = 'https://outside.example.test/from-popup'");
    await sleep(1500);
    check('an empty window opened for an outside link is closed once the link is in the browser', opened.includes('https://outside.example.test/from-popup') && popups() === 0, windowList().join(' | '));
    await wc.executeJavaScript("!!window.open('about:blank')");
    await sleep(1200);
    check('\u2026while an empty window nothing was done with is left alone', popups() === 1, windowList().join(' | '));
    await closeExtras();

    press();
    await wc.executeJavaScript('!!window.open(' + JSON.stringify(lab.url('redirect-away')) + ')'); // a boolean: a window object cannot come back
    await sleep(1500);
    check('a popup that bounces to an outside page after a click goes to the browser, and closes', opened.filter((u) => u === 'https://outside.example.test/redirect').length === 1 && popups() === 0, windowList().join(' | '));
    press();
    await wc.executeJavaScript('(() => { const a = document.createElement("a"); a.href = ' + JSON.stringify(lab.url('redirect-away')) + '; document.body.appendChild(a); a.click(); return 1; })()');
    await sleep(1000);
    check('\u2026and so does a link in the page itself', opened.filter((u) => u === 'https://outside.example.test/redirect').length === 2 && wc.getURL().endsWith('/inbox'), wc.getURL() + ' | opened: ' + opened.join(', '));

    // --- a compose opened in the page is noted, with what the page offers to pop it out --------
    const beforeCompose = target.activity.length;
    await wc.executeJavaScript("(() => { const b = document.createElement('button'); b.id = 'pop-lab'; b.setAttribute('data-tooltip', 'Pop-out draft'); b.textContent = 'x'; b.style.cssText = 'position:fixed;left:400px;top:400px'; document.body.appendChild(b); location.hash = '#inbox?compose=lab-draft'; return 1; })()");
    await sleep(1500);
    const composeLines = target.activity.slice(beforeCompose).map((line) => line.replace(/^\S+ /, '')).filter((line) => line.startsWith('compose '));
    check('a compose opened in the page is noted, with the controls the page offers to pop it out', composeLines.length === 2 && composeLines[0].endsWith('?compose=\u2026') && composeLines[1].includes('Pop-out draft <button'), JSON.stringify(composeLines));
    await wc.executeJavaScript("document.getElementById('pop-lab').remove(); history.replaceState(null, '', location.pathname); 1"); // back to the address it had
    await sleep(500);

    // --- unread count and new mail from the page title (Outlook, Yahoo, Proton) --------------
    const rec = target.views.get(id);
    rec.rise = createRiseTracker(300, 1000); // settle in 0.3 s; a drop must outlast each 0.35 s step below to count
    const toastsFor = (accountId) => toasts.filter((t) => t.id === accountId).map((t) => t.text);
    await setTitle(wc, 'Inbox (5) - Local Mail');
    check('the Inbox title sets the unread count', (await account(id)).count === 5);
    await sleep(450);
    await setTitle(wc, 'Inbox (8) - Local Mail');
    check('a rise in that count is new mail', JSON.stringify(toastsFor(id)) === JSON.stringify(['3 new messages']), JSON.stringify(toastsFor(id)));
    await setTitle(wc, 'Inbox (0) - Local Mail');
    await setTitle(wc, 'Inbox (8) - Local Mail');
    check('a count that dips and bounces back is not', toastsFor(id).length === 1 && (await account(id)).count === 8, JSON.stringify(toastsFor(id)));
    await setTitle(wc, 'Re: quarterly numbers - Local Mail');
    check('with a conversation open the count is unknown, not zero', (await account(id)).count === 8);
    await setTitle(wc, '(2) Inbox - Local Mail');
    check('…and it follows once an Inbox is showing again, in either order', (await account(id)).count === 2);
    await setTitle(wc, 'Inbox (2) - someone@example.com - Local Mail');
    const named = await account(id);
    check('the account is named after the address in its title', named.label === 'someone@example.com' && /^hsl\(\d+ 45% 42%\)$/.test(named.color), `${named.label} | ${named.color}`);

    // --- the same path in Proton Mail's title format -----------------------------------------
    const protonId = await add('localproton');
    const pwc = wcOf(protonId);
    target.views.get(protonId).rise = createRiseTracker(300, 1000);
    await setTitle(pwc, '(5) Inbox | someone@proton.me | Proton Mail');
    const proton = await account(protonId);
    check('Proton Mail\u2019s title gives the count and the address', proton.count === 5 && proton.label === 'someone@proton.me', `${proton.count} | ${proton.label}`);
    await sleep(450);
    await setTitle(pwc, '(8) Inbox | someone@proton.me | Proton Mail');
    check('…and a rise in it is new mail', JSON.stringify(toastsFor(protonId)) === JSON.stringify(['3 new messages']), JSON.stringify(toastsFor(protonId)));
    await setTitle(pwc, 'Archive | someone@proton.me | Proton Mail');
    check('…another folder leaves the inbox count alone', (await account(protonId)).count === 8);
    await setTitle(pwc, '(1) Inbox | someone@proton.me | Proton Mail');
    await setTitle(pwc, 'Inbox | someone@proton.me | Proton Mail');
    check('…and an Inbox with no number means nothing is unread', (await account(protonId)).count === 0);

    // --- each account's switches, and the global mute ---------------------------------------
    target.switchTo(id);
    const notifyOf = (accountId) => target.settings.accounts.find((a) => a.id === accountId).notify;
    const bannersFor = (accountId) => toasts.filter((t) => t.id === accountId);
    let level = 30;
    const moreMail = async () => {
      await setTitle(wc, `Inbox (${++level}) - someone@example.com - Local Mail`);
      await sleep(250);
    };
    await moreMail(); // a first rise settles the tracker at this level; what it reports is not under test
    await sleep(450);
    await moreMail();
    check('with every switch on, new mail is a pop-up that sounds', bannersFor(id).at(-1).silent === false && sounds.length === 0, JSON.stringify(bannersFor(id).at(-1)));

    Object.assign(notifyOf(id), { sound: false });
    const banners1 = bannersFor(id).length;
    await moreMail();
    check('…with sound off, the pop-up is silent', bannersFor(id).length === banners1 + 1 && bannersFor(id).at(-1).silent === true && sounds.length === 0, JSON.stringify(bannersFor(id).at(-1)));

    Object.assign(notifyOf(id), { sound: true, banner: false });
    const banners2 = bannersFor(id).length;
    await moreMail();
    check('…with the pop-up off but sound on, only a sound is played', bannersFor(id).length === banners2 && sounds.length === 1, `${bannersFor(id).length - banners2} banners, ${sounds.length} sounds`);

    Object.assign(notifyOf(id), { sound: false, banner: false });
    const banners3 = bannersFor(id).length;
    await moreMail();
    check('…with both off, nothing at all happens for that account', bannersFor(id).length === banners3 && sounds.length === 1, `${bannersFor(id).length - banners3} banners, ${sounds.length} sounds`);

    Object.assign(notifyOf(id), { sound: true, banner: true });
    target.setMute(Date.now() + 60 * 60000);
    const banners4 = bannersFor(id).length;
    await moreMail();
    await moreMail();
    check('the global mute silences sound and pop-up together', bannersFor(id).length === banners4 && sounds.length === 1, `${bannersFor(id).length - banners4} banners, ${sounds.length} sounds`);
    check('…while the unread count keeps counting', (await account(id)).count === level);
    check('…and other accounts are silenced too', notifyOf(protonId) && target.settings.mutedUntil > Date.now());

    target.setMute(0);
    await moreMail();
    check('turning the mute off brings notifications straight back', bannersFor(id).length === banners4 + 1, `${bannersFor(id).length - banners4} banners`);

    target.setMute(Date.now() + 1500);
    for (let i = 0; i < 40 && (await state()).prefs.mutedUntil !== 0; i++) await sleep(100);
    check('a timed mute runs out on its own', (await state()).prefs.mutedUntil === 0);
    const banners5 = bannersFor(id).length;
    await moreMail();
    check('…and notifications resume when it does', bannersFor(id).length === banners5 + 1, `${bannersFor(id).length - banners5} banners`);

    // --- the Settings window: one row per account, with its three switches -----------------
    target.openSettings();
    for (let i = 0; i < 60 && !target.settingsWin; i++) await sleep(100);
    const sw = target.settingsWin.webContents;
    const waitRows = async () => {
      for (let i = 0; i < 80 && !(await sw.executeJavaScript('document.querySelectorAll(".acc-row").length').catch(() => 0)); i++) await sleep(100);
      await sleep(400);
    };
    await waitRows();
    const rowIndex = target.settings.accounts.findIndex((a) => a.id === id);
    const switches = (row, column) => sw.executeJavaScript(`(() => { const b = document.querySelectorAll('.acc-row')[${row}].querySelectorAll('.toggle')[${column}]; return { on: b.classList.contains('on'), label: b.getAttribute('aria-label') }; })()`);
    const clickSwitch = async (row, column) => {
      await sw.executeJavaScript(`document.querySelectorAll('.acc-row')[${row}].querySelectorAll('.toggle')[${column}].click()`);
      await sleep(400);
    };
    check('Settings shows one row per account, with three switches each', (await sw.executeJavaScript('document.querySelectorAll(".acc-row").length')) === target.settings.accounts.length && (await sw.executeJavaScript('document.querySelectorAll(".acc-row")[0].querySelectorAll(".toggle").length')) === 3);
    check('…each switch saying which account and setting it is', JSON.stringify(await switches(rowIndex, 2)) === JSON.stringify({ on: true, label: 'someone@example.com: Pop-up' }), JSON.stringify(await switches(rowIndex, 2)));
    const beforeClick = target.settings.accounts.map((a) => ({ ...a.notify }));
    await clickSwitch(rowIndex, 1); // Sound
    check('clicking a switch in Settings saves it, for that account only', notifyOf(id).sound === false && target.settings.accounts.every((a, i) => a.id === id || JSON.stringify(a.notify) === JSON.stringify(beforeClick[i])));
    check('…and the switch shows the saved state', (await switches(rowIndex, 1)).on === false);
    await clickSwitch(rowIndex, 1);
    check('…and clicking again turns it back on', notifyOf(id).sound === true && (await switches(rowIndex, 1)).on === true);

    // --- how Settings draws an account: as the sidebar does, from what the app sends -------------
    // Accounts made up for this, put back afterwards.
    const drawnAs = await sw.executeJavaScript(`(() => {
      const base = { providerName: 'Gmail', providerColor: '#ea4335', color: '#2b6777', notify: { count: true, sound: true, banner: true } };
      renderAccounts([
        { ...base, id: 'drawn-photo', label: 'with@example.com', mark: 'M2 2h4v4H2z', avatar: 'data:image/png;base64,${lab.picture.toString('base64')}' },
        { ...base, id: 'drawn-letter', label: 'letter@example.com', mark: 'M2 2h4v4H2z', avatar: null },
        { ...base, id: 'drawn-outline', label: 'Gmail', mark: 'M2 2h4v4H2z', avatar: null },
        { ...base, id: 'drawn-initial', label: 'Outlook', mark: null, avatar: null },
        { ...base, id: 'drawn-injected', label: 'x@example.com', mark: '"><img src=x onerror=window.__pwned=1>', avatar: null },
      ]);
      return [...document.querySelectorAll('.acc-row')].map((row) => {
        const shown = (selector) => { const el = row.querySelector(selector); return !!el && !el.hidden; };
        return { photo: shown('.avatar img'), letter: shown('.avatar > span'), outline: shown('.avatar svg'), text: row.querySelector('.avatar > span').textContent, service: row.querySelector('.service').textContent };
      });
    })()`);
    await sleep(300); // a data: picture is at once there, but the image still has to be decoded
    const photoLoaded = await sw.executeJavaScript("(() => { const img = document.querySelector('.acc-row .avatar img'); return !!(img && !img.hidden && img.complete && img.naturalWidth > 0); })()");
    check('Settings draws an account as the sidebar does: its photo where it has one, else the initial of its address', photoLoaded && JSON.stringify(drawnAs.slice(0, 2)) === JSON.stringify([
      { photo: true, letter: false, outline: false, text: 'W', service: 'Gmail' },
      { photo: false, letter: true, outline: false, text: 'L', service: 'Gmail' },
    ]), JSON.stringify(drawnAs));
    check('\u2026the service\u2019s outline until an address shows up, or its initial where the service has none', JSON.stringify(drawnAs.slice(2, 4)) === JSON.stringify([
      { photo: false, letter: false, outline: true, text: 'G', service: '' },
      { photo: false, letter: true, outline: false, text: 'O', service: '' },
    ]), JSON.stringify(drawnAs.slice(2)));
    check('\u2026and nothing of what arrives as an outline is taken for anything but drawing commands', drawnAs[4].outline === false && drawnAs[4].letter === true && !(await sw.executeJavaScript('!!window.__pwned')), JSON.stringify(drawnAs[4]));
    // The window is sized to its whole page, words that arrive late included: the mail-app status is one of those.
    // Two accounts, so that the page is shorter than the screen: at the screen's limit the check would say nothing.
    await sw.executeJavaScript(`renderAccounts([{ id: 'drawn-letter', label: 'letter@example.com', providerName: 'Gmail', providerColor: '#ea4335', color: '#2b6777', mark: 'M2 2h4v4H2z', avatar: null }, { id: 'drawn-outline', label: 'Gmail', providerName: 'Gmail', providerColor: '#ea4335', color: '#ea4335', mark: 'M2 2h4v4H2z', avatar: null }])`);
    await sleep(300);
    await sw.executeJavaScript("showMailStatus({ supported: true, registered: true, default: false })");
    await sleep(400);
    const sized = await sw.executeJavaScript('({ bottom: Math.ceil(document.body.getBoundingClientRect().bottom), view: document.documentElement.clientHeight })');
    const tallest = screen.getPrimaryDisplay().workAreaSize.height - 40; // never taller than the screen, less a margin
    check('Settings is sized to its whole page, words that arrive late included', sized.view === Math.min(sized.bottom, tallest), JSON.stringify({ ...sized, tallest }));
    await sw.executeJavaScript("showMailStatus({ supported: true, registered: false, default: false, dev: true })");
    target.pushAccounts(); // the real accounts again
    await sleep(400);
    check('\u2026and the real accounts are back', (await sw.executeJavaScript('document.querySelectorAll(".acc-row").length')) === target.settings.accounts.length);
    target.settingsWin.close();
    await sleep(600);

    // --- compose windows --------------------------------------------------------------------
    target.switchTo(id);
    target.openMailTo('mailto:a@b.com?subject=Hi&body=There');
    await sleep(2500);
    check('a compose window opens in the account\u2019s session', composeHits().length === 1 && composeHits()[0].includes('to=a%40b.com') && composeHits()[0].includes('subject=Hi'), composeHits().join(' | '));
    check('…leaving the account view where it was', wc.getURL().endsWith('/inbox'));
    await closeExtras();

    const fresh = await add('local'); // a second account of the same service, not signed in yet
    const earlier = composeHits().length;
    target.openMailTo('mailto:c@d.com?subject=Later');
    await sleep(3500);
    check('for an account that has not signed in yet: sign in first, then compose', composeHits().length === earlier + 1 && composeHits()[earlier].includes('to=c%40d.com'), composeHits().join(' | '));
    await sleep(3000);
    check('…exactly once (it must not reload the compose on every page load)', composeHits().length === earlier + 1, composeHits().join(' | '));
    await closeExtras();

    const bare = await add('localbare');
    const windows = BrowserWindow.getAllWindows().length;
    target.openMailTo('mailto:x@y.z');
    await sleep(900);
    check('a service without a compose link just switches to the account', BrowserWindow.getAllWindows().length === windows && target.settings.activeId === bare);

    const cold = await add('localcold');
    await sleep(1200); // its own start page is in and done
    const since = Date.now();
    const starts = () => lab.hits.filter((h) => h.path === '/start' && h.at > since).length;
    const beforeCold = { composes: composeHits().length };
    target.openMailTo('mailto:cold@example.com?subject=Direct', null, cold);
    await sleep(2500);
    check('a service whose compose link is safe to open cold gets it in one go, with no detour through its start page', composeHits().length === beforeCold.composes + 1 && composeHits()[beforeCold.composes].includes('to=cold%40example.com') && starts() === 0, composeHits().slice(-1) + ' | start pages: ' + starts());
    await closeExtras();

    // --- an email link from outside the app: which account sends? ---------------------------
    const pickerIsUp = () => BrowserWindow.getAllWindows().find((w) => w === target.pickerWin);
    const waitPicker = async () => {
      for (let i = 0; i < 40 && !(pickerIsUp() && target.pickerWin.isVisible()); i++) await sleep(100);
      await sleep(500);
      return pickerIsUp();
    };
    const sessionOf = (accountId) => session.fromPartition('persist:' + accountId);
    const expected = target.settings.accounts.map((a) => (/@/.test(a.label || '') ? a.label + ' | badge' : 'Local | none'));
    target.mailToFromOutside('mailto:picker@example.com?subject=Which');
    const picker = await waitPicker();
    const main = target.win.getBounds();
    const box = picker ? picker.getBounds() : null;
    check('with several accounts, an email link from outside opens the picker over the window', !!picker && picker.getParentWindow() === target.win, picker ? '' : 'no picker window');
    check(
      '…centred, just under the window\u2019s title bar, and inside the window',
      !!picker && Math.abs(box.x + box.width / 2 - (main.x + main.width / 2)) < 4 && box.y - main.y >= 30 && box.y - main.y <= 70 && box.y + box.height <= main.y + main.height,
      box ? 'picker ' + JSON.stringify(box) + ' main ' + JSON.stringify(main) : '',
    );
    const pickerRows = picker ? await picker.webContents.executeJavaScript('[...document.querySelectorAll(".acct")].map((b) => b.querySelector(".label").textContent + " | " + (b.querySelector(".provider") ? "badge" : "none"))') : null;
    check('…listing every account in the sidebar\u2019s order', JSON.stringify(pickerRows) === JSON.stringify(expected), JSON.stringify(pickerRows));
    check('…and saying who the email is for', picker && (await picker.webContents.executeJavaScript('document.getElementById("to").textContent')) === 'To picker@example.com');
    check('…without opening anything yet', composeHits().length === beforeCold.composes + 1, composeHits().slice(-1).join(' | '));
    const beforePick = composeHits().length;
    const chosen = target.settings.accounts[0].id; // the second account in the list is the one whose service cannot compose
    await picker.webContents.executeJavaScript('document.querySelectorAll(".acct")[0].click()');
    await sleep(2500);
    const composeWindow = BrowserWindow.getAllWindows().find((w) => w !== target.win && w.webContents.session === sessionOf(chosen));
    check('choosing an account opens a compose in that account', composeWindow && composeHits().length === beforePick + 1 && composeHits()[beforePick].includes('to=picker%40example.com'), composeHits().slice(-1).join(' | ') + ' | ' + windowList().join(' | '));
    check('…and the picker is gone', !pickerIsUp() && picker.isDestroyed());
    check('…and one choice is not remembered', !target.settings.composeFrom);
    await closeExtras();

    target.mailToFromOutside('mailto:picker@example.com?subject=Remember');
    const picker2 = await waitPicker();
    if (picker2) await picker2.webContents.executeJavaScript('document.getElementById("always").click(); document.querySelectorAll(".acct")[0].click()');
    await sleep(2500);
    check('\u2026unless "always" was ticked: that account is remembered', target.settings.composeFrom === chosen && (await target.win.webContents.executeJavaScript('window.minimail.getPrefs()')).composeFrom === chosen, String(target.settings.composeFrom));
    await closeExtras();

    const beforeRemembered = composeHits().length;
    target.mailToFromOutside('mailto:picker@example.com?subject=Third');
    await sleep(2500);
    check('with an account remembered, the picker is skipped', !pickerIsUp() && composeHits().length === beforeRemembered + 1 && composeHits()[beforeRemembered].includes('subject=Third'));
    await closeExtras();
    check('Settings can go back to asking each time', target.setComposeFrom(null) === null);

    target.mailToFromOutside('mailto:picker@example.com?subject=Dismiss');
    const picker3 = await waitPicker();
    if (picker3) await picker3.webContents.executeJavaScript('document.getElementById("cancel").click()');
    await sleep(700);
    check('cancel closes the picker without opening anything', !!picker3 && picker3.isDestroyed() && !pickerIsUp() && composeHits().length === beforeRemembered + 1, windowList().join(' | '));

    const allAccounts = target.settings.accounts;
    target.settings.accounts = allAccounts.slice(0, 1); // as if only one account existed
    const beforeOnly = composeHits().length;
    target.mailToFromOutside('mailto:only@example.com');
    await sleep(2500);
    check('with a single account there is nothing to pick: it opens straight away', !pickerIsUp() && composeHits().length === beforeOnly + 1 && composeHits().at(-1).includes('to=only%40example.com'), composeHits().slice(-1).join(' | '));
    target.settings.accounts = allAccounts;
    await closeExtras();

    // --- Ctrl+Shift+B: the page's own bold / add-Bcc shortcut wherever you can type ----------
    // Focus is moved explicitly: a synthetic mouse click does not move focus in
    // a view that has been hidden and shown again by account switching (a real
    // click activates the window first). The clicks are still sent, because the
    // app re-checks focus after every mouse-up and after plain typing.
    target.switchTo(id);
    wc.focus();
    const start = target.settings.sidebarCollapsed;
    const pressSidebarShortcut = async (source = wc) => {
      source.sendInputEvent({ type: 'keyDown', keyCode: 'B', modifiers: ['control', 'shift'] });
      source.sendInputEvent({ type: 'keyUp', keyCode: 'B', modifiers: ['control', 'shift'] });
      await sleep(400);
    };
    const clickAt = async (selector) => {
      const r = await wc.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
      wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 });
      await sleep(600);
    };
    const typePlain = async () => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'C' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'C' });
      await sleep(600);
    };
    const focused = () =>
      wc.executeJavaScript('({ tag: document.activeElement && document.activeElement.tagName, editable: !!(document.activeElement && document.activeElement.isContentEditable) })');

    // Clicked into a text field, then the shortcut.
    await wc.executeJavaScript("document.querySelector('#typing').focus()");
    await clickAt('#typing');
    await pressSidebarShortcut();
    check('Ctrl+Shift+B in a text field is left to the page', target.settings.sidebarCollapsed === start, 'focused: ' + JSON.stringify(await focused()));

    // The field was opened by typing (Gmail\u2019s "c"), with no click at all.
    await wc.executeJavaScript("document.activeElement.blur(); document.body.focus()");
    await typePlain();
    await wc.executeJavaScript("document.querySelector('#typing').focus()");
    await typePlain();
    await pressSidebarShortcut();
    check('…also when the field was reached by typing, not clicking', target.settings.sidebarCollapsed === start, 'focused: ' + JSON.stringify(await focused()));

    // Clicked away onto the page, then the shortcut.
    await wc.executeJavaScript("document.activeElement.blur()");
    await clickAt('#heading');
    await pressSidebarShortcut();
    check('Ctrl+Shift+B stays with the mail page outside a text field too', target.settings.sidebarCollapsed === start);
    const shellWc = target.win.webContents;
    shellWc.focus();
    await pressSidebarShortcut(shellWc);
    check('Ctrl+Shift+B in the Minimail shell toggles the sidebar', target.settings.sidebarCollapsed !== start);
    await pressSidebarShortcut(shellWc);
    check('…and toggles back', target.settings.sidebarCollapsed === start);

    // --- a service with a feed (the Gmail path) ---------------------------------------------
    lab.feed = { count: 12, entries: [{ id: '1', sender: 'Ann', subject: 'First' }] };
    const feedId = await add('localfeed'); // becomes the active account
    await until(() => target.views.get(feedId).feedState === 'ok');
    check('an account with a feed is polled while it is open', target.views.get(feedId).feedState === 'ok');
    check('…its count comes from the feed', (await account(feedId)).count === 12);
    check('…and the first poll is a silent baseline', toastsFor(feedId).length === 0, JSON.stringify(toastsFor(feedId)));
    lab.feed = { count: 14, entries: [{ id: '3', sender: 'Cy', subject: 'Third' }, { id: '2', sender: 'Bob', subject: 'Second' }, { id: '1', sender: 'Ann', subject: 'First' }] };
    await until(() => toastsFor(feedId).length > 0);
    check('new feed entries raise one toast with sender and subject', JSON.stringify(toastsFor(feedId)) === JSON.stringify(['Cy: Third (+1 more)']), JSON.stringify(toastsFor(feedId)));
    lab.feed = { count: 10, entries: [{ id: '3', sender: 'Cy', subject: 'Third' }] }; // two were read
    await sleep(2500);
    check('reading or archiving mail raises nothing', toastsFor(feedId).length === 1 && (await account(feedId)).count === 10, JSON.stringify(toastsFor(feedId)));

    // --- auto-sleep: only a service with a feed can be unloaded -----------------------------
    target.switchTo(id); // the others are in the background now
    target.sleepView(bare);
    await sleep(400);
    check('a service without a feed is never unloaded (it could not be checked)', !!target.views.get(bare).view);
    target.sleepView(feedId);
    await sleep(500);
    const slept = await account(feedId);
    check('a service with a feed unloads in the background', !target.views.get(feedId).view && slept.asleep === true, JSON.stringify(slept));
    lab.feed = { count: 13, entries: [{ id: '5', sender: 'Eve', subject: 'Fifth' }, { id: '4', sender: 'Dee', subject: 'Fourth' }, { id: '3', sender: 'Cy', subject: 'Third' }] };
    await until(() => toastsFor(feedId).length > 1);
    check('…and still notifies for new mail while unloaded', JSON.stringify(toastsFor(feedId)[1]) === JSON.stringify('Eve: Fifth (+1 more)'), JSON.stringify(toastsFor(feedId)));
    check('…with its count keeping up', (await account(feedId)).count === 13);
    target.switchTo(feedId);
    const woken = target.views.get(feedId);
    check('switching to it reloads it', !!woken.view && woken.loading === true);
    await sleep(4000);
    check('…and clears the loading state once the page is up', woken.loading === false);
    await setTitle(woken.view.webContents, 'Inbox (7) - Local Mail');
    target.switchTo(id);
    target.sleepView(feedId);
    const stale = await account(feedId);
    check('the last Inbox count is marked stale when its page unloads', stale.count === 7 && stale.countStale && stale.asleep);

    // --- a sender's picture on the banner, where the Inbox page shows one (Gmail) -------------
    const bannersOf = () => toasts.filter((t) => t.id === feedId);
    const entriesSoFar = lab.feed.entries;
    const withNew = (entry, count) => ({ count, entries: [entry, ...entriesSoFar] });
    // Three senders on the page: one with a picture, one without, and one with a picture that no banner asks for while the page is open.
    lab.page.pictures = { 'shop@example.test': lab.url('picture.png'), 'plain@example.test': null, 'later@example.test': lab.url('picture.png') };
    target.switchTo(feedId); // its page opens, and now shows a row for each of them
    await until(() => target.views.get(feedId).loading === false);
    await sleep(600);
    const seenShop = bannersOf().length;
    lab.feed = withNew({ id: '6', sender: 'Shop', subject: 'Sixth', email: 'shop@example.test' }, 14);
    await until(() => bannersOf().length > seenShop);
    const shop = bannersOf().at(-1);
    check('a banner for a sender whose picture the Inbox page shows carries that picture', shop.text === 'Shop: Sixth' && shop.icon === '20x12', JSON.stringify(shop));
    const seenPlain = bannersOf().length;
    lab.feed = withNew({ id: '7', sender: 'Plain', subject: 'Seventh', email: 'plain@example.test' }, 15);
    await until(() => bannersOf().length > seenPlain);
    const plain = bannersOf().at(-1);
    check('\u2026and one for a sender the page shows no picture for carries the account\u2019s (none here: no picture at all)', plain.text === 'Plain: Seventh' && plain.icon === null, JSON.stringify(plain));
    target.switchTo(id);
    target.sleepView(feedId); // the page is closed: what it showed is remembered
    await sleep(400);
    const seenAgain = bannersOf().length;
    lab.feed = withNew({ id: '8', sender: 'Later', subject: 'Eighth', email: 'later@example.test' }, 16);
    await until(() => bannersOf().length > seenAgain);
    // Nothing asked for this sender's picture while its row was showing: the page is read again with every feed poll, and what it shows is remembered.
    check('\u2026and a sender whose picture the page showed, but that no banner asked for, has it on a banner raised while the page is closed', bannersOf().at(-1).text === 'Later: Eighth' && bannersOf().at(-1).icon === '20x12', JSON.stringify(bannersOf().at(-1)));
    // The same picture, but written into the page itself: not kept on the service's own picture host. (A page
    // fetches whatever sits in that place, so anything else there would be asked for by the page, not the app.)
    lab.page.pictures = { 'spoof@example.test': `data:image/png;base64,${lab.picture.toString('base64')}` };
    target.switchTo(feedId);
    await until(() => target.views.get(feedId).loading === false);
    await sleep(600);
    const seenSpoof = bannersOf().length;
    lab.feed = withNew({ id: '9', sender: 'Spoof', subject: 'Ninth', email: 'spoof@example.test' }, 17);
    await until(() => bannersOf().length > seenSpoof);
    const spoof = bannersOf().at(-1);
    check('\u2026while a picture kept anywhere but the service\u2019s own picture host is not taken', spoof.text === 'Spoof: Ninth' && spoof.icon === null, JSON.stringify(spoof));
    // What each read of the Inbox page found is in the activity: the only way to
    // see why a real page that should show pictures raises banners without them.
    const readLines = target.activity.filter((line) => / picture read /.test(line)).map((line) => line.replace(/^\S+ picture read /, ''));
    check('what each read of the Inbox page found is in the activity', readLines.includes('this page shows no Inbox rows') && readLines.includes('3 rows: 2 with a picture (1 distinct), 1 still blank; 0 newly kept') && readLines.at(-1) === '1 row: 0 with a picture, 1 still blank; 0 newly kept. First row: img.T-KT-JX in td.apU.xY, showing data:', readLines.slice(-3).join(' | '));
    lab.page.pictures = null;

    // --- a service's sign-in area is the account's own business -------------------------------
    // On the lab's second address, as accounts.google.com is to mail.google.com:
    // kept inside, but not where the mail is. A page that opens it as a window
    // gets no window — the account itself goes there, switched to if it was not in front.
    const feedPage = target.views.get(feedId).view.webContents;
    const outsideBefore = opened.length;
    const windowsBefore = BrowserWindow.getAllWindows().length;
    target.switchTo(id); // …and from the background, as a page signs itself back in behind another account
    const gotWindow = await feedPage.executeJavaScript(`!!window.open(${JSON.stringify(`${lab.signIn}/renew`)}, '_blank')`);
    await until(() => feedPage.getURL().startsWith(lab.signIn));
    check('a window a page opens for its service\u2019s sign-in area is no window: the account itself goes there', gotWindow === false && BrowserWindow.getAllWindows().length === windowsBefore && feedPage.getURL() === `${lab.signIn}/renew`, `${gotWindow}; ${BrowserWindow.getAllWindows().length - windowsBefore} more window(s); at ${feedPage.getURL()}`);
    check('…and the account is switched to, so that the page is in front', target.settings.activeId === feedId, `active: ${target.settings.activeId}`);
    check('…and nothing was handed to the browser, the activity saying where it went', opened.length === outsideBefore && target.activity.some((line) => /window\.open sign-in in the account itself$/.test(line)), JSON.stringify(opened.slice(outsideBefore)));
    // A link to the same area, on the sign-in page itself, is a page of the service like any other.
    await feedPage.executeJavaScript(`location.assign(${JSON.stringify(`${lab.signIn}/choose`)})`);
    await until(() => feedPage.getURL() === `${lab.signIn}/choose`);
    check('…and a link to the sign-in area stays in the account', opened.length === outsideBefore && BrowserWindow.getAllWindows().length === windowsBefore, JSON.stringify(opened.slice(outsideBefore)));
    // A bridge the sign-in passes through — as Google's sign-out, on its main site — is on no list of the service's own pages, and yet stays inside too.
    await feedPage.executeJavaScript(`location.assign(${JSON.stringify(`${lab.bridgeSite}/bridge/out`)})`);
    await until(() => feedPage.getURL() === `${lab.bridgeSite}/bridge/out`);
    check('…and a link to a bridge the sign-in passes through stays in the account', opened.length === outsideBefore, JSON.stringify(opened.slice(outsideBefore)));
    const bridgeWindow = await feedPage.executeJavaScript(`!!window.open(${JSON.stringify(`${lab.bridgeSite}/bridge/back`)}, '_blank')`);
    await until(() => feedPage.getURL() === `${lab.bridgeSite}/bridge/back`);
    check('…and a window opened for one is no window either', bridgeWindow === false && BrowserWindow.getAllWindows().length === windowsBefore && opened.length === outsideBefore, `${bridgeWindow}; ${BrowserWindow.getAllWindows().length - windowsBefore} more window(s); at ${feedPage.getURL()}`);
    // Any other page of that site is neither: a link in a message could lead there, so outside it goes.
    const otherPage = await feedPage.executeJavaScript(`!!window.open(${JSON.stringify(`${lab.bridgeSite}/elsewhere`)}, '_blank')`);
    await sleep(500);
    check('…while a window opened for any other page of that site still goes to the browser', otherPage === false && opened.length === outsideBefore + 1 && opened.at(-1) === `${lab.bridgeSite}/elsewhere`, JSON.stringify(opened.slice(outsideBefore)));
    target.switchTo(id);
    target.sleepView(feedId);

    // --- dozing: a service with no feed, unloaded and checked out of sight (a switch) ---------
    const shell = (code) => target.win.webContents.executeJavaScript(code);
    const setPref = (key, value) => shell(`window.minimail.setPref(${JSON.stringify(key)}, ${value})`);
    const inWindow = (v) => target.win.contentView.children.includes(v);
    // Time is simulated with short intervals: idle before unloading, between
    // checks, how long a count has to hold, and how long a check may last.
    const timings = { MINIMAIL_SLEEP_MS: '1200', MINIMAIL_DOZE_MS: '1200', MINIMAIL_SETTLE_MS: '500', MINIMAIL_ZERO_MS: '1500', MINIMAIL_CHECKIN_MS: '6000' };
    Object.assign(process.env, timings);
    const protonRec = () => target.views.get(protonId);
    target.switchTo(id); // the Proton-titled account is in the background now
    await setPref('dozeOthers', true);
    check('once "doze" is on, a service with no feed unloads like the others', await until(() => !protonRec().view), `still loaded: ${!!protonRec().view}`);

    // A check: the page comes back, out of sight, is read, and is closed again.
    await until(() => protonRec().checking);
    const midCheck = protonRec().view;
    const listed = await account(protonId);
    check('…then comes back out of sight to look for new mail', protonRec().checking && !!midCheck && !inWindow(midCheck), JSON.stringify(listed));
    check('…counting as unloaded the while (there is nothing to click away from)', listed.asleep === true && listed.loading === false, JSON.stringify(listed));
    const openedBefore = opened.length;
    await toCheckPage(midCheck.webContents, 'blankPopup()'); // nobody is looking at this page: it may not put a window on screen
    await toCheckPage(midCheck.webContents, "location.href = 'https://outside.example.test/check'");
    await sleep(900);
    check('…and it may not open windows of its own', BrowserWindow.getAllWindows().length === 1, windowList().join(' | '));
    check('…and it may not open the browser either', opened.length === openedBefore, opened.slice(openedBefore).join(', '));
    const beforeCheck = toastsFor(protonId).length;
    await setTitle(midCheck.webContents, '(5) Inbox | someone@proton.me | Proton Mail');
    const sawRise = () => toastsFor(protonId).length > beforeCheck && JSON.stringify(toastsFor(protonId).slice(beforeCheck)) === JSON.stringify(['5 new messages']);
    check('…reporting the new mail it saw', await until(sawRise), JSON.stringify(toastsFor(protonId).slice(beforeCheck)));
    check('…and closing its page again', await until(() => !protonRec().checking && !protonRec().view));
    check('…with its count brought up to date', (await account(protonId)).count === 5, JSON.stringify(await account(protonId)));

    // Proton Mail shows "Inbox | …" (no number) before "(1200) Inbox | …" on
    // every load, and shows nothing at all for an empty Inbox.
    await until(() => protonRec().checking);
    await setTitle(protonRec().view.webContents, 'Inbox | someone@proton.me | Proton Mail');
    await until(() => !protonRec().checking);
    check('an empty Inbox, once it has held, is taken as read', (await account(protonId)).count === 0, JSON.stringify(await account(protonId)));
    check('…and raised nothing', toastsFor(protonId).length === beforeCheck + 1, JSON.stringify(toastsFor(protonId)));

    await until(() => protonRec().checking);
    const readPage = protonRec().view.webContents;
    target.switchTo(protonId); // clicked while it was being read
    check('clicking it while it is being read keeps that very page', protonRec().view && !protonRec().checking && protonRec().view.webContents === readPage && inWindow(protonRec().view));
    // From here on it is watched like any open page: the next count is a
    // baseline, and a rise inside the 15 s settling time of a freshly opened
    // page is not new mail.
    await setTitle(readPage, '(4) Inbox | someone@proton.me | Proton Mail');
    await sleep(450);
    await setTitle(readPage, '(6) Inbox | someone@proton.me | Proton Mail');
    check('…and from there it is watched like any open page', (await account(protonId)).count === 6 && toastsFor(protonId).length === beforeCheck + 1, `${(await account(protonId)).count} | toasts: ${toastsFor(protonId).length}`);

    target.switchTo(id);
    await until(() => !protonRec().view); // in the background: unloaded again
    await setPref('dozeOthers', false);
    check('turning "doze" off brings back what it had unloaded without covering the active account', !!protonRec().view && !protonRec().checking && inWindow(protonRec().view) && !protonRec().view.getVisible(), JSON.stringify(await account(protonId)));

    // A zero seen only in passing: the page could not be read long enough to be
    // sure, so the old count stands — and the next rise is counted from it.
    process.env.MINIMAIL_ZERO_MS = '60000'; // longer than a check is allowed to last…
    process.env.MINIMAIL_CHECKIN_MS = '1500'; // …so zero can never be confirmed here
    await setPref('dozeOthers', true);
    await until(() => !protonRec().view);
    await until(() => protonRec().checking);
    await setTitle(protonRec().view.webContents, 'Inbox | someone@proton.me | Proton Mail');
    await until(() => !protonRec().checking);
    check('a zero seen only in passing is not taken for an empty Inbox', (await account(protonId)).count === 6, JSON.stringify(await account(protonId)));
    await until(() => protonRec().checking);
    await setTitle(protonRec().view.webContents, '(8) Inbox | someone@proton.me | Proton Mail');
    await until(() => !protonRec().checking);
    check('…so mail after it is counted from the last count, not from zero', JSON.stringify(toastsFor(protonId).slice(-1)) === JSON.stringify(['2 new messages']), JSON.stringify(toastsFor(protonId).slice(-2)));

    // A check that lands on a sign-in page must not be repeated — reloading a
    // sign-in page over and over is what puts passkey prompts on screen.
    // (about:blank stands in for the sign-in page: off the service's own site.)
    await until(() => protonRec().checking);
    protonRec().view.webContents.loadURL('about:blank').catch(() => {});
    check('a check that ends on a sign-in page stops the checks', await until(() => !protonRec().checking && protonRec().checkPaused), `paused: ${protonRec().checkPaused}`);
    await sleep(1500); // longer than one interval between checks
    check('…for good: nothing is loaded again', !protonRec().checkTimer && !protonRec().view && !protonRec().checking);
    target.switchTo(protonId);
    check('…until the account is opened, which starts over', !!protonRec().view && !protonRec().checkPaused);
    await setPref('dozeOthers', false);
    process.env.MINIMAIL_CHECKIN_MS = '6000';

    // --- "sleep when away": the account on screen, once the window is out of sight -----------
    // The shell reports its page's visibility; this is the call it makes.
    const seen = (visible) => shell(`window.minimail.setVisible(${visible})`);
    target.switchTo(feedId); // the Gmail-like account is showing
    await setPref('sleepWhenAway', true);
    await seen(false); // minimized, or fully covered
    check('the account on screen unloads once the window has been out of sight', await until(() => !target.views.get(feedId).view), JSON.stringify(await account(feedId)));
    await seen(true);
    check('…and comes back as soon as the window is seen again', !!target.views.get(feedId).view && (await account(feedId)).loading === true, JSON.stringify(await account(feedId)));

    target.switchTo(protonId); // a service with no feed: nothing would keep notifying
    await seen(false);
    await sleep(1800); // past the idle time
    check('never the account on screen of a service without a feed', !!protonRec().view);
    await seen(true);

    // Not while something is in progress. No compose marker is known for the
    // lab's services, so a focused text field counts.
    target.switchTo(feedId);
    const shownWc = target.views.get(feedId).view.webContents;
    await until(() => onPage(shownWc));
    await shownWc.executeJavaScript("document.querySelector('#typing').focus()");
    shownWc.sendInputEvent({ type: 'keyDown', keyCode: 'C' }); // the app re-checks focus after plain typing
    shownWc.sendInputEvent({ type: 'keyUp', keyCode: 'C' });
    await sleep(700);
    await seen(false);
    await sleep(1800);
    check('not while a text field of the page has focus', !!target.views.get(feedId).view);

    // …or a window of the account is open (here: a pop-up of its own).
    await shownWc.executeJavaScript("document.activeElement.blur(); blankPopup()");
    await sleep(1200);
    await seen(true);
    await seen(false);
    await sleep(1800);
    check('not while a window of that account is open', !!target.views.get(feedId).view && BrowserWindow.getAllWindows().length === 2, windowList().join(' | '));
    await closeExtras();
    await shownWc.sendInputEvent({ type: 'keyDown', keyCode: 'C' });
    await shownWc.sendInputEvent({ type: 'keyUp', keyCode: 'C' });
    await shownWc.executeJavaScript("document.activeElement.blur()");
    await seen(true);
    await seen(false);
    check('…but once they are gone', await until(() => !target.views.get(feedId).view));
    await seen(true);

    // Gmail's compose body carries g_editable, and nothing else on an Inbox
    // page does (checked on the real pages): a lab service under that name.
    target.PROVIDERS.gmail = { ...target.PROVIDERS.localfeed, id: 'gmail', name: 'Gmail (lab stand-in)' };
    const gmailId = target.addAccount('gmail'); // the showing account now
    const gmailWc = target.views.get(gmailId).view.webContents;
    await until(() => onPage(gmailWc));
    await gmailWc.executeJavaScript("const box = document.createElement('div'); box.id = 'compose-box'; box.setAttribute('g_editable', 'true'); document.body.appendChild(box)");
    target.switchTo(id);
    await sleep(1800);
    check('background auto-sleep also leaves an open draft alone', target.views.get(gmailId).view?.webContents === gmailWc);
    target.switchTo(gmailId);
    await seen(false);
    await sleep(1800);
    check('not while the page has a compose box open', !!target.views.get(gmailId).view);
    await gmailWc.executeJavaScript("document.getElementById('compose-box').remove()");
    await seen(true);
    await seen(false);
    check('…but once it is closed', await until(() => !target.views.get(gmailId).view));
    await seen(true);
    await setPref('sleepWhenAway', false);

    // --- the switches themselves -------------------------------------------------------------
    target.openSettings();
    for (let i = 0; i < 60 && !target.settingsWin; i++) await sleep(100);
    const sw2 = target.settingsWin.webContents; // an earlier Settings window has been and gone
    for (let i = 0; i < 80 && !(await sw2.executeJavaScript('!!document.getElementById("p-dozeOthers")').catch(() => false)); i++) await sleep(100);
    await sleep(400);
    const appSwitch = (key) => sw2.executeJavaScript(`(() => { const b = document.getElementById('p-${key}'); return b && { on: b.classList.contains('on'), label: b.getAttribute('aria-label') }; })()`);
    const dozeSwitch = await appSwitch('dozeOthers');
    check('Settings has a switch for unloading the other services', !!dozeSwitch && dozeSwitch.on === false && dozeSwitch.label.length > 10, JSON.stringify(dozeSwitch));
    check('…and one for unloading the account on screen when away', (await appSwitch('sleepWhenAway')).on === false, JSON.stringify(await appSwitch('sleepWhenAway')));
    check('…and the two for running on past the window, both off', (await appSwitch('closeToTray')).on === false && (await appSwitch('startHidden')).on === false && /Keep running/.test((await appSwitch('closeToTray')).label) && /Start hidden/.test((await appSwitch('startHidden')).label), JSON.stringify([await appSwitch('closeToTray'), await appSwitch('startHidden')]));
    await sw2.executeJavaScript("document.getElementById('p-dozeOthers').click()");
    await sleep(400);
    check('…and they save what they are clicked to', target.settings.dozeOthers === true && (await appSwitch('dozeOthers')).on === true);
    await setPref('dozeOthers', false);
    target.settingsWin.close();
    await sleep(600);
    for (const key of Object.keys(timings)) delete process.env[key];

    // --- an account that has signed out: marked on its avatar, and said once --------------------
    // A feed refuses an account that is not signed in. A service without a feed can only be seen
    // to have landed on its sign-in page.
    const order = target.settings.accounts.map((a) => a.id);
    const railOf = (accountId) =>
      shell(`(() => { const b = document.querySelectorAll('#accounts .acct')[${order.indexOf(accountId)}]; return { cls: b.className, mark: !!b.querySelector('.signed'), tip: b.title }; })()`);
    const signedOutBanners = (accountId) => toasts.filter((t) => t.id === accountId && /^Signed out/.test(t.text));
    const feedPageNow = () => target.views.get(feedId).view.webContents;
    target.switchTo(feedId); // it is unloaded by now: open it
    await until(() => onPage(feedPageNow()));
    await setTitle(feedPageNow(), 'Inbox (7) | feeder@example.com - Local Mail'); // known by its address, as an account that has signed in before
    target.switchTo(id); // …with another account in front, as there is when a session ends behind one
    lab.feedStatus = 401;
    await until(() => target.views.get(feedId).feedState === 'signed out');
    const refused = await account(feedId);
    const refusedRail = await railOf(feedId);
    check('a feed that refuses the account marks its avatar signed out', refused.label === 'feeder@example.com' && refused.signedOut === true && /signed-out/.test(refusedRail.cls) && refusedRail.mark === true && /— signed out, select to sign in again/.test(refusedRail.tip), JSON.stringify({ refused, refusedRail }));
    await sleep(2000); // more than one poll, in the lab’s brisk rhythm
    const said = signedOutBanners(feedId);
    check('…and says so with one silent banner, in the account’s name', said.length === 1 && said[0].silent === true && said[0].title === 'feeder@example.com', JSON.stringify(said));
    lab.feedStatus = null;
    await until(() => target.views.get(feedId).feedState === 'ok');
    const backIn = await account(feedId);
    check('…until it is signed in again', backIn.signedOut === false && (await railOf(feedId)).mark === false, JSON.stringify(backIn));
    lab.feedDown = true;
    await until(() => target.views.get(feedId).feedState === 'request failed');
    const unreachable = await account(feedId);
    check('a service that cannot be reached is not a signed-out account', unreachable.signedOut === false && (await railOf(feedId)).mark === false, JSON.stringify(unreachable));
    lab.feedDown = false;
    await until(() => target.views.get(feedId).feedState === 'ok');

    // The page itself: on the sign-in area for good, it is signed out; passed through, it is not.
    // (The Gmail stand-in is the one of the lab's services with a sign-in area.)
    target.switchTo(gmailId);
    const signInWc = wcOf(gmailId);
    await until(() => onPage(signInWc));
    await setTitle(signInWc, 'Inbox (7) | signer@example.com - Local Mail'); // known by its address, as an account that has signed in before
    target.switchTo(id); // another account in front: a session that ends behind one is news, and gets its banner. (One that ends on the page being looked at does not, and whether this test window counts as looked at is not for a test to say.)
    const offSignIn = async () => until(() => onPage(signInWc) && !signInWc.getURL().startsWith(lab.signIn));
    process.env.MINIMAIL_SIGNIN_MS = '3000';
    await signInWc.loadURL(`${lab.signIn}/renew`).catch(() => {});
    await until(() => signInWc.getURL().startsWith(lab.signIn) && !signInWc.isLoading());
    await signInWc.goBack(); // a session that is still good goes straight on
    await offSignIn();
    await sleep(3600);
    check('a sign-in page that is only passed through is not a signed-out account', (await account(gmailId)).signedOut === false && signedOutBanners(gmailId).length === 0, JSON.stringify(await account(gmailId)));
    process.env.MINIMAIL_SIGNIN_MS = '500';
    await signInWc.loadURL(`${lab.signIn}/renew`).catch(() => {});
    await until(() => target.views.get(gmailId).signInPage === true);
    const staying = await account(gmailId);
    check('a sign-in page that stays marks the avatar signed out, the same way', staying.signedOut === true && (await railOf(gmailId)).mark === true, JSON.stringify(staying));
    const saidToo = signedOutBanners(gmailId);
    check('…and says so once, here too', saidToo.length === 1 && saidToo[0].title === 'signer@example.com', JSON.stringify(saidToo));
    await signInWc.reload();
    await sleep(1800);
    check('…only once, however often that page loads', signedOutBanners(gmailId).length === 1 && (await account(gmailId)).signedOut === true, JSON.stringify(signedOutBanners(gmailId)));
    target.openSettings();
    for (let i = 0; i < 60 && !target.settingsWin; i++) await sleep(100);
    const sw3 = target.settingsWin.webContents;
    for (let i = 0; i < 80 && !(await sw3.executeJavaScript('document.querySelectorAll(".acc-row").length').catch(() => 0)); i++) await sleep(100);
    await sleep(400);
    const rowShown = await sw3.executeJavaScript(`(() => { const row = [...document.querySelectorAll('.acc-row')].find((r) => r.querySelector('.name').textContent === 'signer@example.com'); const chip = row.querySelector('.avatar .signed'); return { marked: row.classList.contains('signed-out'), chip: !!chip && !chip.hidden, service: row.querySelector('.service').textContent }; })()`);
    check('Settings says it on the account’s row, as the sidebar does', rowShown.marked && rowShown.chip && rowShown.service === 'Local — signed out. Choose the account in the sidebar to sign in.', JSON.stringify(rowShown));
    target.settingsWin.close();
    await sleep(600);
    await signInWc.goBack();
    await offSignIn();
    await setTitle(signInWc, 'Inbox (30) | signer@example.com - Local Mail');
    const signedInAgain = await account(gmailId);
    check('signed in again, the mark goes from the avatar', signedInAgain.signedOut === false && (await railOf(gmailId)).mark === false, JSON.stringify(signedInAgain));
    delete process.env.MINIMAIL_SIGNIN_MS;

    // --- where the window is put is kept, for the next start -------------------------------------
    const wasAt = target.win.getBounds();
    target.win.setBounds({ x: wasAt.x + 60, y: wasAt.y + 40, width: wasAt.width - 100, height: wasAt.height - 60 });
    await sleep(1500);
    const kept = target.settings.winBounds;
    check('a window that is moved and resized is put back the same way next time', !!kept && kept.x === wasAt.x + 60 && kept.y === wasAt.y + 40 && kept.width === wasAt.width - 100 && kept.height === wasAt.height - 60 && kept.maximized === false, JSON.stringify({ wasAt, kept }));
    target.win.setBounds(wasAt);
    await sleep(1200);

    // --- the keys a browser has: back and forward, the next account, zoom ------------------------
    target.switchTo(id);
    const mineWc = wcOf(id);
    await until(() => onPage(mineWc));
    const key = async (source, keyCode, modifiers = []) => {
      source.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      source.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
      await sleep(450);
    };
    const at = mineWc.getURL();
    const elsewhere = at.endsWith('/inbox') ? lab.url('start') : lab.url('inbox');
    mineWc.focus();
    await mineWc.executeJavaScript(`location.assign(${JSON.stringify(elsewhere)})`, true); // as by a click: Chromium's Back passes over a page nobody used
    await until(() => onPage(mineWc) && mineWc.getURL() === elsewhere);
    const couldGoBack = mineWc.navigationHistory.canGoBack();
    await key(mineWc, 'Left', ['alt']);
    check('Alt+Left goes back in the page', await until(() => mineWc.getURL() === at), `${at} → ${mineWc.getURL()}; back was possible: ${couldGoBack}`);
    await key(mineWc, 'Right', ['alt']);
    check('…and Alt+Right forward again', await until(() => mineWc.getURL() === elsewhere) && mineWc.getURL() === elsewhere, mineWc.getURL());
    const nextOf = (accountId, step) => order[(order.indexOf(accountId) + step + order.length) % order.length];
    await key(mineWc, 'Tab', ['control']);
    check('Ctrl+Tab goes on to the next account', target.settings.activeId === nextOf(id, 1), `${id} → ${target.settings.activeId}; ${order.join(', ')}`);
    const nowWc = wcOf(target.settings.activeId);
    nowWc.focus();
    await key(nowWc, 'Tab', ['control', 'shift']);
    check('…and Ctrl+Shift+Tab back to the one before', target.settings.activeId === id, target.settings.activeId);

    const zoomOf = (accountId) => target.settings.accounts.find((a) => a.id === accountId).zoom;
    const near = (page, factor) => Math.abs(page.getZoomFactor() - factor) < 1e-9;
    target.switchTo(id);
    mineWc.focus();
    await key(mineWc, '=', ['control']);
    check('Ctrl+= zooms the page a step, kept for that account alone', near(mineWc, 1.1) && zoomOf(id) === 1.1, `${mineWc.getZoomFactor()} | ${zoomOf(id)}`);
    await key(mineWc, '=', ['control']);
    await key(mineWc, '-', ['control']);
    check('…and Ctrl+- a step back down', near(mineWc, 1.1) && zoomOf(id) === 1.1, `${mineWc.getZoomFactor()} | ${zoomOf(id)}`);
    await key(mineWc, '0', ['control']);
    check('…while Ctrl+0 is the usual size again, which is no setting of the account’s', mineWc.getZoomFactor() === 1 && zoomOf(id) === undefined, `${mineWc.getZoomFactor()} | ${zoomOf(id)}`);
    check('…and another account’s page was left at its own size', wcOf(protonId).getZoomFactor() === 1 && zoomOf(protonId) === undefined, `${wcOf(protonId).getZoomFactor()} | ${zoomOf(protonId)}`);
    target.switchTo(feedId);
    const zoomed = feedPageNow();
    zoomed.focus();
    await key(zoomed, '=', ['control']);
    await key(zoomed, '=', ['control']);
    target.switchTo(id);
    target.sleepView(feedId);
    await sleep(400);
    target.switchTo(feedId);
    const reopened = feedPageNow();
    await until(() => onPage(reopened) && !target.views.get(feedId).loading);
    check('a page unloaded and opened again comes back at its zoom', near(reopened, 1.25) && zoomOf(feedId) === 1.25, `${reopened.getZoomFactor()} | ${zoomOf(feedId)}`);
    // Ctrl and the wheel asks to zoom; the request reaches the app as an event on the page.
    // (A test cannot turn a real wheel: the event is made here, and the wheel is yours to try.)
    reopened.emit('zoom-changed', {}, 'in');
    await sleep(900);
    check('Ctrl and the wheel take the same steps', near(reopened, 1.5) && zoomOf(feedId) === 1.5, `${reopened.getZoomFactor()} | ${zoomOf(feedId)}`);
    const shellPage = target.win.webContents;
    shellPage.setZoomFactor(1.5);
    shellPage.emit('zoom-changed', {}, 'in');
    await sleep(600);
    check('…while Minimail’s own bar keeps its size', shellPage.getZoomFactor() === 1, String(shellPage.getZoomFactor()));
    reopened.focus();
    await key(reopened, '0', ['control']);
    const saidAll = toasts.filter((t) => /^Signed out/.test(t.text));
    check('no account was said to be signed out more than once in all', new Set(saidAll.map((t) => t.id)).size === saidAll.length, JSON.stringify(saidAll));

    // --- a banner’s message: opened by a click, and the banner taken back once it is read ---------------
    // Gmail is the one service whose banners know their messages: they come from its feed.
    const feedNow = () => target.views.get(feedId).view.webContents;
    target.switchTo(feedId);
    const shownPage = feedNow();
    await until(() => onPage(shownPage));
    await shownPage.loadURL(lab.url('inbox')).catch(() => {});
    await until(() => shownPage.getURL() === lab.url('inbox') && onPage(shownPage));
    target.switchTo(id); // …with another account in front, as there is when a banner is clicked
    const message = `${lab.url('inbox')}#inbox/a`;
    const raised = bannersFor(feedId).length;
    lab.feed = { count: 18, entries: [{ id: '10', sender: 'Linky', subject: 'Tenth', email: 'link@example.test', link: message }, ...lab.feed.entries] };
    await until(() => bannersFor(feedId).length > raised);
    const linky = bannersFor(feedId).at(-1);
    check('a banner carries the address of its message, taken from the feed', linky.text === 'Linky: Tenth' && !!linky.open && linky.open.url === message && linky.open.by === 'the feed’s own link', JSON.stringify(linky));
    target.bannerOpened(feedId, linky.open);
    check('clicking it opens the message in its account, which comes in front', await until(() => shownPage.getURL() === message) && target.settings.activeId === feedId, `${target.settings.activeId}; ${shownPage.getURL()}`);
    const afterClick = await account(feedId);
    check('…as a move inside the page, which does not load again', feedNow() === shownPage && afterClick.loading === false && afterClick.asleep === false, JSON.stringify(afterClick));
    check('…and the activity says where the address came from', target.activity.some((line) => /banner open the feed’s own link$/.test(line)), target.activity.filter((line) => / banner /.test(line)).slice(-3).join(' | '));
    target.switchTo(id);
    target.sleepView(feedId);
    await sleep(400);
    target.bannerOpened(feedId, linky.open);
    await until(() => target.views.get(feedId).view && onPage(feedNow()) && feedNow().getURL().endsWith('#inbox/a'));
    check('…and when the account was unloaded, its page opens on the message', target.settings.activeId === feedId && !!target.views.get(feedId).view && feedNow().getURL() === message, target.views.get(feedId).view ? feedNow().getURL() : 'no page');

    const ninth = bannersFor(feedId).find((t) => t.text === 'Spoof: Ninth');
    target.switchTo(id);
    lab.feed = { count: 17, entries: lab.feed.entries.filter((e) => e.id !== '10') }; // read
    await until(() => linky.closed === true);
    check('once its message has been read, the banner is taken back', linky.closed === true && !!ninth && ninth.closed === false, JSON.stringify({ read: linky.closed, unread: ninth && ninth.closed }));
    const beforeTwo = bannersFor(feedId).length;
    lab.feed = { count: 19, entries: [{ id: '12', sender: 'Dee', subject: 'Twelfth', email: 'dee@example.test' }, { id: '11', sender: 'Cy', subject: 'Eleventh', email: 'cy@example.test' }, ...lab.feed.entries] };
    await until(() => bannersFor(feedId).length > beforeTwo);
    const both = bannersFor(feedId).at(-1);
    check('a banner for several messages has no one message to open', both.text === 'Dee: Twelfth (+1 more)' && both.open === null, JSON.stringify(both));
    target.bannerOpened(feedId, both.open);
    await sleep(500);
    check('…so a click brings the account in front, and sends no page anywhere', target.settings.activeId === feedId && feedNow().getURL() === message, feedNow().getURL());
    target.switchTo(id);
    lab.feed = { count: 18, entries: lab.feed.entries.filter((e) => e.id !== '12') }; // one of the two read
    await sleep(2500);
    check('a banner for several messages stays while any of them is unread', both.closed === false, String(both.closed));
    lab.feed = { count: 17, entries: lab.feed.entries.filter((e) => e.id !== '11') };
    await until(() => both.closed === true);
    check('…and is taken back once the last of them is', both.closed === true, String(both.closed));

    // Where a service has an address for each mailbox, the message’s own number makes the address: Gmail’s way.
    target.PROVIDERS.gmail.urlForMailbox = () => lab.url('inbox');
    const byIdBefore = bannersFor(gmailId).length;
    const noLinkBefore = bannersFor(feedId).length;
    lab.feed = { count: 18, entries: [{ id: '13', sender: 'Bo', subject: 'Thirteenth', email: 'bo@example.test' }, ...lab.feed.entries] };
    await until(() => bannersFor(gmailId).length > byIdBefore && bannersFor(feedId).length > noLinkBefore);
    const byId = bannersFor(gmailId).at(-1);
    check('where the service has an address for each mailbox, the message’s number in the entry’s id makes it', byId.text === 'Bo: Thirteenth' && !!byId.open && byId.open.url === `${lab.url('inbox')}#inbox/d` && byId.open.by === 'the entry’s id', JSON.stringify(byId));
    check('…and without that, and with no link either, a click opens the account as it is', bannersFor(feedId).at(-1).open === null, JSON.stringify(bannersFor(feedId).at(-1)));
    const outsideBefore2 = opened.length;
    const beforeOut = bannersFor(feedId).length;
    lab.feed = { count: 19, entries: [{ id: '14', sender: 'Eve', subject: 'Fourteenth', email: 'eve@example.test', link: 'https://outside.example.test/track' }, ...lab.feed.entries] };
    await until(() => bannersFor(feedId).length > beforeOut);
    check('a link in the feed to another site is not taken for the message', bannersFor(feedId).at(-1).open === null && opened.length === outsideBefore2, JSON.stringify(bannersFor(feedId).at(-1)));
    delete target.PROVIDERS.gmail.urlForMailbox;

    // --- Ctrl+F: find in the page being looked at --------------------------------------------------
    target.switchTo(id);
    const searchWc = wcOf(id);
    await until(() => onPage(searchWc));
    await searchWc.executeJavaScript("(() => { let p = document.getElementById('find-me'); if (!p) { p = document.createElement('p'); p.id = 'find-me'; p.textContent = 'alpha beta gamma alpha delta alpha'; document.body.appendChild(p); } return 1; })()");
    searchWc.focus();
    await key(searchWc, 'F', ['control']);
    await sleep(500);
    const boxState = () =>
      shell("(() => { const box = document.getElementById('find'); return { shown: box.classList.contains('show'), inert: box.inert, focused: document.activeElement ? document.activeElement.id : '', count: document.getElementById('find-count').textContent, none: box.classList.contains('none'), text: document.getElementById('find-text').value }; })()");
    const typeInto = async (text) => {
      await shell(`(() => { const input = document.getElementById('find-text'); input.value = ${JSON.stringify(text)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await sleep(800);
    };
    const pressIn = async (name, shiftKey = false) => {
      await shell(`(() => { const input = document.getElementById('find-text'); input.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(name)}, shiftKey: ${shiftKey}, bubbles: true, cancelable: true })); })()`);
      await sleep(600);
    };
    // What find marks in the page is Chromium's own overlay, which no script in the page can see: the page is
    // captured before, during and after, and compared pixel for pixel. The marks
    // are some two thousand of them; one or two may differ between any two
    // captures where the page is drawn in software, as on a build machine.
    const pagePixels = async () => {
      for (let i = 0; i < 6; i++) {
        const image = await searchWc.capturePage().catch(() => null);
        if (image && !image.isEmpty()) return image.toBitmap();
        await sleep(300);
      }
      return null;
    };
    const differing = (a, b) => {
      if (!a || !b || a.length !== b.length) return -1;
      let n = 0;
      for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++;
      return n;
    };
    let finder = await boxState();
    check('Ctrl+F brings up a find box in the title bar, ready to type', finder.shown && finder.inert === false && finder.focused === 'find-text', JSON.stringify(finder));
    const barePage = await pagePixels();
    await typeInto('alpha');
    finder = await boxState();
    check('what is typed is looked for in the page, and the box says how much it found', finder.count === '1 of 3' && finder.none === false, JSON.stringify(finder));
    const whileFinding = await pagePixels();
    check('…and the matches are marked in the page', differing(barePage, whileFinding) > 0, `${differing(barePage, whileFinding)} of ${barePage ? barePage.length / 4 : 0} pixels differ`);
    await pressIn('Enter');
    check('Enter goes on to the next match', (await boxState()).count === '2 of 3', JSON.stringify(await boxState()));
    await pressIn('Enter', true);
    check('…and Shift+Enter back to the one before', (await boxState()).count === '1 of 3', JSON.stringify(await boxState()));
    await shell("document.getElementById('find-next').click()");
    await sleep(600);
    finder = await boxState();
    check('…as the arrow beside it does, leaving the typing where it was', finder.count === '2 of 3' && finder.focused === 'find-text', JSON.stringify(finder));
    await typeInto('zzz');
    finder = await boxState();
    check('a word that is not there is said to be missing', finder.count === 'No matches' && finder.none === true, JSON.stringify(finder));
    await typeInto('gamma');
    check('typing again looks for the new word', (await boxState()).count === '1 of 1', JSON.stringify(await boxState()));
    await pressIn('Escape');
    finder = await boxState();
    check('Esc closes the box and clears its words', finder.shown === false && finder.inert === true && finder.count === '' && finder.text === '', JSON.stringify(finder));
    const afterFinding = await pagePixels();
    check('…unmarks what was found, and gives the page the focus back', differing(barePage, afterFinding) >= 0 && differing(barePage, afterFinding) < differing(barePage, whileFinding) / 100 && (await searchWc.executeJavaScript('document.hasFocus()')), `${differing(barePage, afterFinding)} pixels differ`);
    searchWc.focus();
    await key(searchWc, 'F', ['control']);
    await sleep(400);
    finder = await boxState();
    check('opened again, the box is empty', finder.shown && finder.text === '' && finder.count === '', JSON.stringify(finder));
    await pressIn('Escape');
    const barWc = target.win.webContents;
    barWc.focus();
    await key(barWc, 'F', ['control']);
    await sleep(500);
    finder = await boxState();
    check('Ctrl+F in Minimail’s own bar searches the account in front', finder.shown && finder.focused === 'find-text', JSON.stringify(finder));
    await typeInto('delta');
    check('…and finds there', (await boxState()).count === '1 of 1', JSON.stringify(await boxState()));
    target.switchTo(protonId);
    await sleep(400);
    finder = await boxState();
    check('switching accounts closes it', finder.shown === false && finder.inert === true, JSON.stringify(finder));

    // --- a name and a colour for an account, to tell it from another on the same service -----------------
    // Gone over on the account with the feed: a banner raised for it should be titled with the name.
    const nmAcct = target.settings.accounts.find((one) => one.id === feedId);
    const nmAddress = nmAcct.label;
    const nmDescribe = (accountId, change) => shell(`window.minimail.describeAccount(${JSON.stringify(accountId)}, ${JSON.stringify(change)})`);
    const nmSidebar = (accountId) => shell(`(() => {
      const b = document.getElementById('accounts').children[${target.settings.accounts.findIndex((one) => one.id === accountId)}];
      return { title: b.title, text: b.textContent, ring: b.classList.contains('ring'), prop: b.style.getPropertyValue('--ring'), colour: getComputedStyle(b, '::after').borderTopColor };
    })()`);
    const nmTitleBar = () => shell("(() => { const t = document.getElementById('account'); return { text: t.textContent, title: t.title, hidden: t.hidden }; })()");
    const nmSaved = await nmDescribe(feedId, { name: '  Main   account\n' });
    check('a name is kept as one line, runs of spaces made one; the address is left as it was', JSON.stringify(nmSaved) === JSON.stringify({ name: 'Main account', color: null }) && nmAcct.name === 'Main account' && nmAcct.label === nmAddress, JSON.stringify({ nmSaved, name: nmAcct.name, label: nmAcct.label }));
    const nmOnDisk = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8')).accounts.find((one) => one.id === feedId);
    check('…and written to settings with the account', nmOnDisk.name === 'Main account' && nmOnDisk.label === nmAddress && !('color' in nmOnDisk), JSON.stringify({ name: nmOnDisk.name, label: nmOnDisk.label, color: nmOnDisk.color }));
    let nmSide = await nmSidebar(feedId);
    check('the sidebar calls it by that name first, then by the address it is reached by', nmSide.title.startsWith(`Main account — ${nmAddress} (`) && nmSide.ring === false, JSON.stringify(nmSide));
    const nmPhoto = !!(await account(feedId)).avatar;
    check('…and, where it has no photo, by the first letter of the name', nmPhoto || nmSide.text.startsWith('M'), JSON.stringify({ photo: nmPhoto, text: nmSide.text }));
    target.switchTo(feedId);
    await sleep(300);
    let nmTitle = await nmTitleBar();
    check('the title bar shows the name, and says the address under the mouse', nmTitle.text === 'Main account' && nmTitle.title === `Main account — ${nmAddress}` && nmTitle.hidden === false, JSON.stringify(nmTitle));
    const nmBadColor = await nmDescribe(feedId, { color: 'red' });
    check('a colour not written "#rrggbb" is not kept', JSON.stringify(nmBadColor) === JSON.stringify({ name: 'Main account', color: null }) && !('color' in nmAcct), JSON.stringify(nmBadColor));
    const nmColored = await nmDescribe(feedId, { color: '#34A853' });
    nmSide = await nmSidebar(feedId);
    check('one that is, is kept in lower case and worn as a ring inside the avatar', JSON.stringify(nmColored) === JSON.stringify({ name: 'Main account', color: '#34a853' }) && nmSide.ring === true && nmSide.prop === '#34a853' && nmSide.colour === 'rgb(52, 168, 83)', JSON.stringify({ nmColored, nmSide }));

    // As Settings shows it, and as it is typed in there.
    target.openSettings();
    for (let i = 0; i < 60 && !target.settingsWin; i++) await sleep(100);
    const nmPage = target.settingsWin.webContents;
    const nmIndex = target.settings.accounts.findIndex((one) => one.id === feedId);
    for (let i = 0; i < 80 && !(await nmPage.executeJavaScript('document.querySelectorAll(".name-row").length').catch(() => 0)); i++) await sleep(100);
    await sleep(400);
    const nmRows = await nmPage.executeJavaScript(`[...document.querySelectorAll('.name-row')].map((row) => ({ value: row.querySelector('.name-input').value, address: row.querySelector('.address').textContent, swatches: row.querySelectorAll('.swatch').length, pressed: [...row.querySelectorAll('.swatch')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.title) }))`);
    const nmTableRow = await nmPage.executeJavaScript(`(() => { const row = document.querySelectorAll('.acc-row')[${nmIndex}]; return { name: row.querySelector('.name').textContent, service: row.querySelector('.service').textContent, ring: row.querySelector('.avatar').classList.contains('ring') }; })()`);
    const nmSent = await account(feedId);
    check('Settings has an Accounts group: one row per account, a box for its name over a line saying which account it is, and nine colours', nmRows.length === target.settings.accounts.length && nmRows.every((row) => row.swatches === 9 && row.address !== ''), JSON.stringify(nmRows).slice(0, 420));
    check('…showing the account as the app has it: its name, the colour chosen, and the address said under the name', JSON.stringify(nmRows[nmIndex]) === JSON.stringify({ value: 'Main account', address: `${nmAddress} · ${nmSent.providerName}`, swatches: 9, pressed: ['Green'] }) && JSON.stringify(nmTableRow) === JSON.stringify({ name: 'Main account', service: `${nmAddress} · ${nmSent.providerName}`, ring: true }), JSON.stringify({ row: nmRows[nmIndex], nmTableRow }));
    nmPage.focus();
    await nmPage.executeJavaScript(`document.querySelectorAll('.name-row')[${nmIndex}].querySelector('.name-input').focus()`);
    await sleep(200);
    nmPage.sendInputEvent({ type: 'char', keyCode: '2' });
    await sleep(400);
    const nmTyped = await nmPage.executeJavaScript(`document.querySelectorAll('.name-row')[${nmIndex}].querySelector('.name-input').value`);
    check('a name typed in Settings is not taken until the box is left', nmTyped === 'Main account2' && nmAcct.name === 'Main account', JSON.stringify({ nmTyped, kept: nmAcct.name }));
    await key(nmPage, 'Return');
    const nmKept = await until(() => nmAcct.name === 'Main account2');
    const nmBox = await nmPage.executeJavaScript(`document.querySelectorAll('.name-row')[${nmIndex}].querySelector('.name-input').value`);
    check('…and kept, as it was typed, when Enter leaves the box', nmKept && nmBox === 'Main account2', JSON.stringify({ kept: nmAcct.name, nmBox }));
    nmSide = await nmSidebar(feedId);
    check('…with the sidebar told at once', nmSide.title.startsWith('Main account2 — '), JSON.stringify(nmSide));
    const nmOption = await nmPage.executeJavaScript(`(() => { const o = [...document.querySelectorAll('#compose-from option')].find((one) => one.value === ${JSON.stringify(feedId)}); return o ? o.textContent : null; })()`);
    check('the list of accounts to compose from calls it by its name too', nmOption === 'Main account2', String(nmOption));

    // A banner raised while it is another account that is in front.
    target.switchTo(id);
    const nmRaised = bannersFor(feedId).length;
    lab.feed = { count: 20, entries: [{ id: '15', sender: 'Fi', subject: 'Fifteenth', email: 'fi@example.test', link: message }, ...lab.feed.entries] };
    await until(() => bannersFor(feedId).length > nmRaised);
    const nmBanner = bannersFor(feedId).at(-1) || {};
    check('a banner is titled with the name', nmBanner.title === 'Main account2' && nmBanner.text === 'Fi: Fifteenth', JSON.stringify({ title: nmBanner.title, text: nmBanner.text }));

    // And both come off again.
    await nmPage.executeJavaScript(`document.querySelectorAll('.name-row')[${nmIndex}].querySelector('.swatch.none').click()`);
    const nmNoColor = await until(() => !('color' in nmAcct));
    nmSide = await nmSidebar(feedId);
    check('the colour comes off with the first swatch, the one with the line through it', nmNoColor && nmSide.ring === false, JSON.stringify(nmSide));
    const nmUnnamed = await nmDescribe(feedId, { name: '' });
    nmSide = await nmSidebar(feedId);
    target.switchTo(feedId);
    await sleep(300);
    nmTitle = await nmTitleBar();
    check('…and the name with an empty box: the address is what is shown again', JSON.stringify(nmUnnamed) === JSON.stringify({ name: null, color: null }) && nmSide.title.startsWith(`${nmAddress} (`) && nmTitle.text === nmAddress && nmTitle.title === nmAddress, JSON.stringify({ nmUnnamed, nmSide, nmTitle }));
    target.settingsWin.close();
    await sleep(600);

    // --- which release is the newest: asked of a stand-in for GitHub, and only the release page is ever opened ---------------
    // The lab's own service answers, to a request made exactly as the app makes it. Nothing leaves this machine.
    const { requestOptions } = require('./updatecheck');
    process.env.MINIMAIL_RELEASE_MS = '1500'; // an answer that does not come is given up on quickly
    const rlAsked = () => lab.hits.filter((h) => h.path === '/release-latest').length;
    const rlRelease = (tag, over = {}) => ({ tag_name: tag, name: `Minimail ${tag}`, draft: false, prerelease: false, html_url: `https://github.com/austingregoryus/MINIMAIL/releases/tag/${tag}`, ...over });
    const rlPageOf999 = 'https://github.com/austingregoryus/MINIMAIL/releases/tag/v9.9.9';
    let rl = target.releaseSummary();
    check('a test run never asks on its own', rlAsked() === 0 && rl.state === 'unchecked' && target.releaseTimers() === 0, JSON.stringify(rl));
    target.setReleaseFetch((url, options) => net.fetch(lab.url('release-latest'), options));
    lab.release = rlRelease('v9.9.9');
    const rlAskedAt = Date.now();
    rl = await target.askForRelease({ forced: true });
    check('asked by hand, the answer is read: which release is the newest, and that it is newer than this one', rl.state === 'available' && rl.available === '9.9.9' && rl.page === rlPageOf999 && rlAsked() === 1, JSON.stringify(rl));
    const rlHeaders = lab.releaseHeaders || {};
    check('…having been asked as the app itself, with no account of any kind', /^Minimail\/\d+\.\d+\.\d+/.test(rlHeaders['user-agent']) && rlHeaders.accept === 'application/vnd.github+json' && !rlHeaders.cookie && !rlHeaders.authorization, JSON.stringify(rlHeaders));
    const rlOnDisk = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8')).update;
    check('…and written down, with the time', rlOnDisk.checkedAt >= rlAskedAt - 1000 && rlOnDisk.available === '9.9.9', JSON.stringify(rlOnDisk));
    await target.askForRelease();
    check('the same answer is not asked for again until the day has come round', rlAsked() === 1, String(rlAsked()));

    // As Settings says it.
    target.openSettings();
    for (let i = 0; i < 60 && !target.settingsWin; i++) await sleep(100);
    const rlPage = target.settingsWin.webContents;
    for (let i = 0; i < 80 && !(await rlPage.executeJavaScript("document.getElementById('update-label').textContent").catch(() => '')).startsWith('Minimail 9.9.9'); i++) await sleep(100);
    const rlShown = await rlPage.executeJavaScript("({ label: document.getElementById('update-label').textContent, hint: document.getElementById('update-hint').textContent, button: document.getElementById('update-action').textContent, hidden: document.getElementById('update-action').hidden })");
    check('Settings says which release is available, and offers nothing but its page', rlShown.label === 'Minimail 9.9.9 is available' && /^Checked just now\. Nothing is downloaded or installed/.test(rlShown.hint) && rlShown.button === 'Open the release page' && rlShown.hidden === false, JSON.stringify(rlShown));
    const rlOpenedBefore = opened.length;
    await rlPage.executeJavaScript("document.getElementById('update-action').click()");
    await sleep(400);
    check('…which opens in the browser, and nowhere else', opened.length === rlOpenedBefore + 1 && opened.at(-1) === rlPageOf999, opened.slice(-2).join(' | '));

    // What is not a newer release.
    lab.release = rlRelease('v0.0.1');
    rl = await target.askForRelease({ forced: true });
    check('a release that is not newer than this one is not held up as one', rl.state === 'current' && rl.latest === '0.0.1' && rl.available === null && rl.page === null, JSON.stringify(rl));
    lab.release = rlRelease('v9.9.9', { prerelease: true });
    rl = await target.askForRelease({ forced: true });
    check('nor is a pre-release', rl.state === 'current', JSON.stringify(rl));
    lab.release = rlRelease('v9.9.9', { html_url: 'https://evil.example/releases/tag/v9.9.9' });
    rl = await target.askForRelease({ forced: true });
    check('nor an answer whose page is not that release’s own on GitHub', rl.state === 'current' && rl.page === null, JSON.stringify(rl));
    lab.releaseStatus = 403;
    lab.release = { message: 'API rate limit exceeded' };
    rl = await target.askForRelease({ forced: true });
    check('an answer GitHub refuses to give is no answer; the last good one still stands', rl.state === 'current' && rl.failedAt === 0 && rl.latest === '0.0.1', JSON.stringify(rl));

    // What comes to nothing.
    lab.releaseStatus = 200;
    target.settings.update.checkedAt = Date.now() - 2 * 24 * 60 * 60 * 1000; // as if the last answer were two days old
    lab.releaseDown = true;
    rl = await target.askForRelease({ forced: true });
    const rlDownAt = rl.failedAt;
    const rlAsksSoFar = rlAsked();
    await target.askForRelease();
    check('a service that cannot be reached is a failed ask, not repeated within the hour', rl.state === 'failed' && rlDownAt > 0 && rlAsked() === rlAsksSoFar, JSON.stringify(rl));
    lab.releaseDown = false;
    lab.releaseRedirect = true;
    lab.release = {};
    rl = await target.askForRelease({ forced: true });
    const rlFollowed = await net.fetch(lab.url('redirect-to-inbox'), { ...requestOptions('Minimail/test'), redirect: 'follow', signal: AbortSignal.timeout(5000) }).then((r) => `followed to ${r.status}`, () => 'refused');
    const rlStraight = await net.fetch(lab.url('redirect-to-inbox'), { ...requestOptions('Minimail/test'), signal: AbortSignal.timeout(5000) }).then((r) => `followed to ${r.status}`, (err) => `refused (${err.name})`);
    check('an answer that is only a way in to another page is not taken, because the request follows no redirect', rl.state === 'failed' && rlFollowed === 'followed to 200' && rlStraight.startsWith('refused'), `${JSON.stringify(rl)} | as made to follow: ${rlFollowed} | as the app makes it: ${rlStraight}`);
    lab.releaseRedirect = false;
    lab.releaseHang = true;
    const rlHangStart = Date.now();
    rl = await target.askForRelease({ forced: true });
    const rlHangMs = Date.now() - rlHangStart;
    check('an answer that does not come is given up on', rl.state === 'failed' && rlHangMs < 5000, `${rlHangMs} ms, ${JSON.stringify(rl)}`);

    // The switch.
    lab.releaseHang = false;
    lab.release = rlRelease('v9.9.9');
    // The switch, as it is used: clicked in Settings.
    await rlPage.executeJavaScript("document.getElementById('p-checkUpdates').click()");
    await sleep(400);
    const rlOffBefore = rlAsked();
    rl = await target.askForRelease({ forced: true });
    const rlOffShown = await rlPage.executeJavaScript("({ label: document.getElementById('update-label').textContent, hidden: document.getElementById('update-action').hidden, off: !document.getElementById('p-checkUpdates').classList.contains('on') })");
    check('with the switch off, Minimail does not ask, not even by hand, and Settings says so', rl.on === false && rlAsked() === rlOffBefore && rlOffShown.label === 'Checking is off' && rlOffShown.hidden === true && rlOffShown.off === true, JSON.stringify({ rl, rlOffShown }));
    await rlPage.executeJavaScript("document.getElementById('p-checkUpdates').click()");
    await sleep(400);
    rl = await target.askForRelease({ forced: true });
    check('and on again, it asks', rl.state === 'available' && rl.available === '9.9.9' && rlAsked() === rlOffBefore + 1, JSON.stringify(rl));
    // Each line of the activity begins with the time it happened.
    const rlLines = target.activity.filter((line) => /^\d\d:\d\d:\d\d update /.test(line));
    check('…and the activity says what was asked and what came back', ['ask', 'newer', 'newest', 'failed', 'open'].every((verb) => rlLines.some((line) => line.includes(` update ${verb} `))), rlLines.slice(-3).join(' | '));
    target.settingsWin.close();
    await sleep(600);

    // --- the icon next to the clock, and a window that can close without an end to Minimail -----------
    // A stand-in stands in for the icon: nothing of a test run may reach the notification area.
    const trayLog = { images: [], titles: [], tooltips: [], menus: [], raw: [], handlers: {} };
    const standInTray = {
      on: (name, fn) => {
        trayLog.handlers[name] = fn;
      },
      setImage: (image) => trayLog.images.push(image.getSize()),
      setToolTip: (text) => trayLog.tooltips.push(text),
      setTitle: (text) => trayLog.titles.push(text), // macOS: the count is text beside the icon, which stays as it is
      // Linux and macOS are given the menu ahead of time, headed by a line that opens the window.
      setContextMenu: (menu) => {
        trayLog.opener = menu.items[0];
        standInTray.popUpContextMenu({ items: menu.items.slice(2) });
      },
      popUpContextMenu: (menu) => {
        trayLog.raw.push(menu);
        trayLog.menus.push(menu.items.map((item) => (item.submenu ? { label: item.label, submenu: (Array.isArray(item.submenu) ? item.submenu : item.submenu.items || []).map((one) => one.label) } : item.label)));
      },
      isDestroyed: () => false,
    };
    const onMac = process.platform === 'darwin';
    const menuAhead = process.platform === 'linux' || onMac;
    const iconChanges = () => trayLog.images.length + trayLog.titles.length;
    // A click on a macOS menu bar icon opens its menu, and it is the menu's first line that opens the window.
    const openFromIcon = (click) => (onMac ? trayLog.opener.click() : trayLog.handlers[click]());
    target.setTray(() => standInTray);
    target.createTray();
    const lastIcon = trayLog.images[trayLog.images.length - 1];
    check('Minimail has an icon next to the clock, saying how much is unread', iconChanges() === 1 && (onMac ? /^(\d+|99\+)?$/.test(trayLog.titles[0]) : lastIcon.width === lastIcon.height && lastIcon.width >= 16) && /^Minimail( — ~?[\d,]+ unread)?$/.test(trayLog.tooltips[trayLog.tooltips.length - 1] || ''), JSON.stringify({ images: trayLog.images, titles: trayLog.titles, tooltip: trayLog.tooltips[trayLog.tooltips.length - 1] }));
    await nmDescribe(feedId, { name: 'The feeder' }); // an account with a name is listed by it
    if (!menuAhead) trayLog.handlers['right-click']();
    else check('the menu set ahead of time is headed by a line that opens the window', trayLog.opener.label === 'Open Minimail', trayLog.opener.label);
    const menu = trayLog.menus[trayLog.menus.length - 1];
    const menuLabels = menu.map((item) => (typeof item === 'string' ? item : item.label));
    const quiet = menu.find((item) => item && item.label === 'Notifications');
    check('…with a right-click menu: every account (by its name where it has one), how long to stay quiet, Settings, and Quit', JSON.stringify(menu.slice(0, target.settings.accounts.length)) === JSON.stringify(target.settings.accounts.map((a) => (a.id === feedId ? 'The feeder' : a.label))) && menuLabels.includes('Settings') && menuLabels[menuLabels.length - 1] === 'Quit Minimail' && JSON.stringify(quiet && quiet.submenu) === JSON.stringify(['Mute for 15 minutes', 'Mute for 1 hour', 'Mute for 4 hours', 'Mute until I turn it back on']), JSON.stringify(menu));
    await nmDescribe(feedId, { name: '' });
    // A newer release, heard of just above, has a line of its own, which opens its page.
    const releaseItem = trayLog.raw[trayLog.raw.length - 1].items.find((item) => item.label === 'Minimail 9.9.9 is available');
    const rlMenuOpened = opened.length;
    if (releaseItem) await releaseItem.click();
    await sleep(300);
    check('the icon’s menu has a line for a release that is available, which opens its page', !!releaseItem && opened.length === rlMenuOpened + 1 && opened.at(-1) === 'https://github.com/austingregoryus/MINIMAIL/releases/tag/v9.9.9', `${releaseItem && releaseItem.label} | ${opened.slice(-1).join('')}`);
    target.switchTo(id);
    trayLog.raw[trayLog.raw.length - 1].items[target.settings.accounts.findIndex((a) => a.id === feedId)].click();
    await sleep(300);
    check('choosing an account on the menu brings the window in front, on that account', target.settings.activeId === feedId && target.win.isVisible(), JSON.stringify({ active: target.settings.activeId, visible: target.win.isVisible() }));
    const iconsBefore = iconChanges();
    lab.feed = { count: 25, entries: lab.feed.entries };
    await until(() => iconChanges() > iconsBefore);
    await sleep(300);
    const totalNow = (await state()).accounts.reduce((sum, a) => sum + a.count, 0);
    const lastTip = trayLog.tooltips[trayLog.tooltips.length - 1];
    check('…and the count on it follows the mail', lastTip.replace('~', '') === `Minimail — ${totalNow.toLocaleString('en-US')} unread`, `${lastTip} | ${totalNow} unread in all`);
    const prefsNow = (key, value) => shell(`window.minimail.setPref(${JSON.stringify(key)}, ${value})`);
    check('both switches for it are off to begin with', (await state()).prefs.closeToTray === false && (await state()).prefs.startHidden === false);
    await prefsNow('closeToTray', true);
    await sleep(300);
    target.win.close();
    await sleep(800);
    const pollsSoFar = lab.hits.filter((h) => h.path === '/feed').length;
    const polledAgain = await until(() => lab.hits.filter((h) => h.path === '/feed').length > pollsSoFar, 6000);
    check('with "keep running" on, closing the window only hides it, and mail keeps being checked', !target.win.isVisible() && BrowserWindow.getAllWindows().length === 1 && polledAgain, JSON.stringify({ visible: target.win.isVisible(), windows: windowList().join(' | '), polls: lab.hits.filter((h) => h.path === '/feed').length - pollsSoFar }));
    openFromIcon('click');
    await sleep(300);
    check('…and the icon brings the window back', target.win.isVisible() && !target.win.isMinimized());
    target.win.webContents.focus();
    await key(target.win.webContents, 'W', ['control']);
    await sleep(800);
    check('Ctrl+W closes the window as the X does', !target.win.isVisible() && BrowserWindow.getAllWindows().length === 1, windowList().join(' | '));
    openFromIcon('double-click');
    await sleep(300);
    check('…and a double-click on the icon brings it back', target.win.isVisible());
    check('no hidden windows are left behind', BrowserWindow.getAllWindows().every((w) => w.isVisible()), windowList().join(' | '));
    check('nothing was sent to a browser but the four outside links, the one other page of the bridge site, and the release page, twice', opened.length === 7 && opened[4] === `${lab.bridgeSite}/elsewhere` && opened.slice(5).every((url) => url === 'https://github.com/austingregoryus/MINIMAIL/releases/tag/v9.9.9'), opened.join(', '));

    // --- registered with Windows as a mail app (under a scratch key, removed again) -----------
    if (process.platform === 'win32') {
      const scratch = 'Software\\minimail-test-' + process.pid;
      const entries = mailClientEntries({ exe: 'C:\\Program Files\\Minimail\\Minimail.exe', description: 'test', root: scratch });
      const failure = await target.writeRegistryEntries(entries);
      const last = (text) => text.trim().split(/\r?\n/).filter((line) => line.trim()).at(-1);
      const read = await target.reg(['query', 'HKCU\\' + scratch + '\\Software\\Clients\\Mail\\Minimail\\Capabilities\\UrlAssociations', '/v', 'mailto']);
      const command = await target.reg(['query', 'HKCU\\' + scratch + '\\Software\\Classes\\mailto\\shell\\open\\command']);
      await target.reg(['delete', 'HKCU\\' + scratch, '/f']);
      check('the mail app registration is written as designed, and is removable', !failure && read.text.includes('Minimail.Url.mailto') && command.text.includes('Minimail.exe') && command.text.includes('%1'), (failure || '') + ' ' + (last(read.text) || '') + ' | ' + (last(command.text) || ''));
    }

    check('nothing was requested from outside this machine', offMachine.length === 0, offMachine.slice(0, 4).join(' | '));

    // Left on for the way out: with "keep running" on, closing the window is not quitting. Quit is on the icon's menu.
    await prefsNow('closeToTray', true);
    target.win.close();
    await sleep(600);
    const menuItems = trayLog.raw[trayLog.raw.length - 1].items;
    quitWith = () => menuItems[menuItems.length - 1].click();
  });

  fs.rmSync(dir, { recursive: true, force: true });
  await quitLikeAUser(target, suite, quitWith).catch((err) => {
    check('the run itself completed without throwing', false, String((err && err.stack) || err).slice(0, 400));
    suite.finish();
  });
}

// ---------------------------------------------------------------------------
// --leave
// ---------------------------------------------------------------------------

async function leave(target) {
  const suite = checklist('leave');
  const { check } = suite;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minimail-downloads-'));
  process.env.MINIMAIL_DOWNLOADS_DIR = dir;

  await runOffline(target, async ({ lab, opened, offMachine }) => {
    const until = async (condition, ms = 8000) => {
      for (let i = 0; i < ms / 50 && !condition(); i++) await sleep(50);
      return !!condition();
    };
    const state = () => target.win.webContents.executeJavaScript('window.minimail.list()');
    const id = target.addAccount('local');
    const wc = target.views.get(id).view.webContents;
    const settled = () => wc.getURL().startsWith(lab.base) && !wc.isLoading();
    await until(settled);

    // --- what counts as the user's own click ------------------------------------------------
    const redirectAway = () => wc.loadURL(lab.url('redirect-away')).catch(() => {}).then(() => sleep(300));
    wc.sendInputEvent({ type: 'mouseEnter', x: 300, y: 300 });
    wc.sendInputEvent({ type: 'mouseMove', x: 310, y: 310 });
    wc.sendInputEvent({ type: 'mouseLeave', x: 0, y: 0 });
    await sleep(200);
    await redirectAway();
    check('the pointer passing over a page is no click: a redirect the page starts then stays stopped', opened.length === 0, opened.join(', '));
    wc.sendInputEvent({ type: 'mouseDown', x: 300, y: 300, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: 300, y: 300, button: 'left', clickCount: 1 });
    await sleep(200);
    await redirectAway();
    check('…while one that follows a click goes to the browser', opened.length === 1 && opened[0] === 'https://outside.example.test/redirect', opened.join(', '));

    // --- what "Copy activity" tells of a link -------------------------------------------------
    const secret = 'https://outside.example.test/reset?token=SECRET123&email=someone@example.com#SECRET456';
    await wc.executeJavaScript(`!!window.open(${JSON.stringify(secret)})`);
    await until(() => opened.includes(secret));
    await wc.executeJavaScript(`location.href = ${JSON.stringify(secret + '7')}; 1`);
    await until(() => opened.includes(secret + '7'));
    check('a link reaches the browser whole', opened.includes(secret) && opened.includes(secret + '7'), opened.join(', '));
    target.openMailTo('mailto:someone@example.com?subject=SECRET789', wc);
    await until(() => BrowserWindow.getAllWindows().length === 2);
    for (const w of BrowserWindow.getAllWindows()) if (w !== target.win) w.close();
    await until(() => BrowserWindow.getAllWindows().length === 1);
    const told = target.activity.join('\n');
    check('…but the activity tells only where it went, not what it carried', !/SECRET|someone/.test(told) && ['window.open external', 'navigate external', 'browser'].every((step) => told.includes(`${step} https://outside.example.test/reset?token=\u2026&email=\u2026#\u2026`)), told.split('\n').slice(-6).join(' | '));

    // --- put to sleep while it was still loading ----------------------------------------------
    target.PROVIDERS.localhang = { ...target.PROVIDERS.localfeed, id: 'localhang', start: lab.url('hang') };
    const hanging = target.addAccount('localhang');
    await sleep(400);
    const row = async () => (await state()).accounts.find((a) => a.id === hanging);
    const before = await row();
    target.switchTo(id);
    target.sleepView(hanging, { manual: true });
    await sleep(300);
    const after = await row();
    check('an account put to sleep before its page has loaded is asleep, and not loading for good', before.loading === true && after.asleep === true && after.loading === false, JSON.stringify({ before: before.loading, asleep: after.asleep, loading: after.loading }));

    // --- a page with unsaved changes ---------------------------------------------------------
    const asked = [];
    let answer = false; // true = leave the page
    target.setAskToLeave((page) => {
      asked.push(page.getURL());
      return answer;
    });
    const others = () => BrowserWindow.getAllWindows().filter((w) => w !== target.win);
    // A page only gets to object once it has been used: the script counts as the user's doing (true).
    const unsaved = `addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'x'; }); 1`;
    const openUnsaved = async () => {
      await wc.executeJavaScript(`!!window.open(${JSON.stringify(lab.url('compose'))})`, true);
      await until(() => others().length === 1 && others()[0].webContents.getURL().endsWith('/compose') && !others()[0].webContents.isLoading());
      await others()[0].webContents.executeJavaScript(unsaved, true);
      return others()[0];
    };
    let popup = await openUnsaved();
    popup.close();
    await until(() => asked.length === 1);
    await sleep(500);
    check('closing a window with unsaved changes asks, and keeps it if told to', asked.length === 1 && !popup.isDestroyed(), `${asked.length} asked; ${windowList().join(' | ')}`);

    let ended = false;
    app.on('will-quit', () => {
      ended = true;
    });
    const stillHere = () => !ended && !!target.win && !target.win.isDestroyed() && target.win.isVisible() && !popup.isDestroyed();
    app.quit();
    await until(() => asked.length === 2);
    await sleep(700);
    check('quitting asks too, and keeping the page keeps all of Minimail, main window included', asked.length === 2 && stillHere(), `${asked.length} asked; ${windowList().join(' | ')}`);
    target.win.close();
    await until(() => asked.length === 3);
    await sleep(700);
    check('…and so does closing the main window', asked.length === 3 && stillHere(), `${asked.length} asked; ${windowList().join(' | ')}`);
    answer = true;
    popup.close();
    check('told to leave it, the window closes', await until(() => popup.isDestroyed()), windowList().join(' | '));

    // --- a download still running -------------------------------------------------------------
    const downloads = [];
    let quitAnyway = false;
    target.setAskToDropDownloads(async (count) => {
      downloads.push(count);
      await sleep(400); // someone reading the question
      return quitAnyway;
    });
    let item = null;
    wc.session.once('will-download', (_e, started) => {
      item = started;
    });
    wc.downloadURL(lab.url('slow-download'));
    await until(() => item && item.getReceivedBytes() > 0);
    popup = await openUnsaved();
    const askedSoFar = asked.length;
    app.quit();
    await until(() => downloads.length === 1);
    app.quit(); // asked for twice, the question is still put once
    await sleep(700);
    check('quitting with a download under way asks first, and told to wait leaves everything as it was', downloads.join() === '1' && item.getState() === 'progressing' && asked.length === askedSoFar && stillHere(), JSON.stringify({ downloads, state: item.getState(), asked: asked.length - askedSoFar }));
    check('nothing was requested from outside this machine', offMachine.length === 0, offMachine.slice(0, 4).join(' | '));

    // --- and out ---------------------------------------------------------------------------------
    quitAnyway = true;
    app.once('will-quit', () => {
      check('told to go, Minimail quits, with both questions put once', downloads.join() === '1,1' && asked.length === askedSoFar + 1, JSON.stringify({ downloads, asked: asked.length - askedSoFar }));
      // The tally comes before the tidying: an error thrown from here would let the app quit as if all were well.
      const failed = suite.done();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows does not let go of a file whose download is only now being cancelled: it is left in the temp folder
      }
      app.exit(failed ? 1 : 0);
    });
    target.win.close();
    await sleep(10000);
    check('told to go, Minimail quits', false, `still running after 10 s; ${windowList().join(' | ')}`);
  }).catch((err) => check('the run itself completed without throwing', false, String((err && err.stack) || err).slice(0, 400)));
  suite.finish();
}

// ---------------------------------------------------------------------------
// --shot
// ---------------------------------------------------------------------------

async function shot(target) {
  await sleep(3000);
  if (process.env.MINIMAIL_FAKE_DL) {
    target.win.webContents.send('download:done', { file: path.basename(process.env.MINIMAIL_FAKE_DL), path: process.env.MINIMAIL_FAKE_DL });
  }
  const ofSettings = process.env.SHOT === 'settings';
  const ofPicker = process.env.SHOT === 'picker'; // the "Send email from" window, asking about one link
  if (ofPicker) {
    target.mailToFromOutside(process.env.SHOT_MAILTO || 'mailto:jordan@example.org?subject=Lunch%20on%20Friday');
    for (let i = 0; i < 40 && !(target.pickerWin && target.pickerWin.isVisible()); i++) await sleep(100);
  }
  if (ofSettings) {
    target.openSettings();
    for (let i = 0; i < 40 && !(target.settingsWin && target.settingsWin.isVisible()); i++) await sleep(100);
    // SHOT_SECTION=accounts|notifications|email|memory|general|about shows that section of Settings.
    if (process.env.SHOT_SECTION) {
      await target.settingsWin.webContents.executeJavaScript(`document.querySelector('[data-section=${JSON.stringify(process.env.SHOT_SECTION)}]')?.click(); 1`).catch(() => {});
    }
  }
  // An unpacked run cannot be the default mail app; a screenshot can still show
  // what the installed app would say (SHOT_MAIL_STATUS=default|registered|none).
  if (ofSettings && process.env.SHOT_MAIL_STATUS) {
    target.settingsWin.webContents.send('mail:status', { supported: true, os: { linux: 'linux', darwin: 'mac' }[process.platform] || 'win', registered: process.env.SHOT_MAIL_STATUS !== 'none', default: process.env.SHOT_MAIL_STATUS === 'default' });
  }
  // SHOT_PAGE=<html file> puts a made-up page where the account being shown would be
  // (scripts/demo-inbox.html for the README): a shot otherwise loads no mail page at all.
  let shotPage = null;
  if (process.env.SHOT_PAGE && !ofSettings && !ofPicker) {
    const { WebContentsView } = require('electron');
    const page = (shotPage = new WebContentsView({ webPreferences: { sandbox: true, javascript: false } }));
    page.setBackgroundColor('#1e1f24');
    target.win.contentView.addChildView(page);
    const [w, h] = target.win.getContentSize();
    const x = target.settings.sidebarCollapsed ? 16 : 56;
    page.setBounds({ x, y: 40, width: w - x, height: h - 40 });
    await page.webContents.loadFile(path.resolve(process.env.SHOT_PAGE)).catch(() => {});
  }
  if (process.env.SHOT_FIND) {
    // The find box as it looks with a search under way. Nothing is searched here: the words and the count are put in.
    target.win.webContents.send('find:show');
    target.win.webContents.send('find:result', { ordinal: 2, matches: 7 });
    await target.win.webContents.executeJavaScript("document.getElementById('find-text').value = 'invoice'; 1").catch(() => {});
  }
  await sleep(2500); // let any resize settle so the capture is not a torn frame
  const w = ofPicker ? target.pickerWin : ofSettings ? target.settingsWin : target.win;
  const metrics = await w.webContents.executeJavaScript(METRICS);
  console.log('[shot] metrics = ' + JSON.stringify(metrics));
  const out = process.env.SHOT_OUT || path.join(os.tmpdir(), ofSettings ? 'minimail-settings-shot.png' : 'minimail-shot.png');
  let image = await w.webContents.capturePage();
  if (shotPage) {
    // A capture of the window's own page leaves out the views laid over it: draw the made-up page in.
    const b = shotPage.getBounds();
    const scale = image.getSize().width / target.win.getContentSize()[0];
    const size = image.getSize();
    const pageImage = (await shotPage.webContents.capturePage()).resize({ width: Math.round(b.width * scale), height: Math.round(b.height * scale) });
    const base = Buffer.from(image.toBitmap());
    const top = pageImage.toBitmap();
    const pw = pageImage.getSize().width;
    const ph = pageImage.getSize().height;
    const ox = Math.round(b.x * scale);
    const oy = Math.round(b.y * scale);
    for (let y = 0; y < ph && oy + y < size.height; y++) {
      top.copy(base, ((oy + y) * size.width + ox) * 4, y * pw * 4, (y * pw + Math.min(pw, size.width - ox)) * 4);
    }
    image = nativeImage.createFromBitmap(base, size);
  }
  fs.writeFileSync(out, image.toPNG());
  console.log('[shot] saved ' + out);
  app.exit(0);
}

// ---------------------------------------------------------------------------
// --probe (an explicitly selected profile copy)
// ---------------------------------------------------------------------------

// Runs against the REAL profile, unlike the modes above: reports what the mail
// services actually return for the signed-in accounts and opens one empty
// Gmail compose in a hidden window (an empty compose is never saved as a
// draft). It loads the user's own account pages, so say so before running it.
async function probe(target) {
  await sleep(16000); // accounts loading, first feed poll, first avatar probe
  for (const [index, acct] of target.settings.accounts.entries()) {
    const rec = target.views.get(acct.id);
    if (!rec) continue;
    const size = acct.avatar ? nativeImage.createFromDataURL(acct.avatar).getSize() : null;
    console.log(
      `[probe] account ${index + 1} [${acct.provider || 'gmail'}]: feed=${rec.feedState} feedCount=${rec.feedCount} inboxTitleCount=${rec.titleCount} shown=${rec.count} ` +
        `view=${rec.view ? 'loaded' : 'unloaded'} host=${rec.host} avatar=${size ? size.width + 'x' + size.height : 'none'}`,
    );
  }

  // Any signed-in Gmail account will do; the active one may be signed out.
  const [id] = [...target.views].find(([, r]) => r.feedState === 'ok') || [];
  if (!id) {
    console.log('[probe] no signed-in Gmail account — start URL and compose checks skipped');
    return app.exit(0);
  }
  const ses = session.fromPartition('persist:' + id);
  const gmail = target.PROVIDERS.gmail;
  const slot = gmail.mailboxFromUrl(target.views.get(id).view?.webContents.getURL()) || target.settings.accounts.find((acct) => acct.id === id)?.mailboxSlot || '0';
  const start = new BrowserWindow({ show: false, webPreferences: { session: ses } });
  start.loadURL(gmail.startForMailbox(slot)).catch(() => {});
  await sleep(9000);
  console.log('[probe] start matched the expected mailbox: ' + (gmail.mailboxFromUrl(start.webContents.getURL()) === slot));
  start.destroy();

  const hidden = new BrowserWindow({ show: false, webPreferences: { session: ses } });
  await hidden.loadURL(gmail.compose('mailto:', null, slot)).catch(() => {});
  await sleep(8000);
  const info = await hidden.webContents
    .executeJavaScript(`!!document.querySelector('[g_editable="true"]')`)
    .catch(() => false);
  console.log('[probe] signed-in compose -> ' + JSON.stringify(info));
  hidden.destroy();
  app.exit(0);
}

// ---------------------------------------------------------------------------
// --online (real sign-in pages; ask the user first)
// ---------------------------------------------------------------------------

async function online(target) {
  if (process.env.MINIMAIL_ALLOW_SIGNIN_PAGES !== '1') {
    console.log('[online] not run: this mode loads real sign-in pages, which put sign-in prompts on the screen.');
    console.log('[online] ask the user first, then re-run with MINIMAIL_ALLOW_SIGNIN_PAGES=1');
    return app.exit(0);
  }
  const suite = checklist('online');
  const { check } = suite;
  console.log('[online] loading Google\u2019s sign-in page in a throwaway profile — expect passkey prompts');
  const trace = (webContents, label, ms) =>
    new Promise((resolve) => {
      const hops = [];
      webContents.on('did-navigate', (_e, url) => hops.push('= ' + String(url)));
      webContents.on('did-start-navigation', (d) => {
        if (d.isMainFrame) hops.push(String(d.url));
      });
      setTimeout(() => {
        const line = hops
          .join('  >  ')
          .replace(/\?continue=[^&]*/g, '')
          .replace(/&(?:emr|followup|osid|passive|flowName|flowEntry|dsh|theme|ifkv)=[^&]*/g, '');
        console.log(`[online]     ${label}\n[online]         ${line.slice(0, 230)}\n[online]         title: "${webContents.getTitle().slice(0, 40)}"`);
        resolve();
      }, ms);
    });

  await sleep(1500);
  const id = target.addAccount('gmail');
  await sleep(9000);
  const wc = target.views.get(id).view.webContents;
  const url = wc.getURL();
  check("a fresh Gmail account reaches Google's sign-in page", /accounts\.google\.com.*service=mail/.test(url), url.slice(0, 90));
  await trace(wc, 'the app\u2019s start URL — signed out, a later visit', 7000);
  check('a signed-out account gets the sign-in page, however often it reloads', /^https:\/\/accounts\.google\.com\//.test(wc.getURL()), wc.getURL().slice(0, 90));

  target.openMailTo('mailto:test@example.com?subject=Hello');
  await sleep(6000);
  const compose = BrowserWindow.getAllWindows().find((w) => w !== target.win);
  check('mailto: for a signed-out account opens the sign-in page, not an ad', compose && /^https:\/\/accounts\.google\.com\//.test(compose.webContents.getURL()), compose ? compose.webContents.getURL().slice(0, 90) : 'no window');
  suite.finish();
}

function run(flag, target) {
  // An exception thrown inside an event listener would otherwise bring up a
  // modal error box on the user's screen, blocking everything until it is dismissed.
  process.on('uncaughtException', (err) => console.log('[harness] FAIL  ' + flag + ': uncaught ' + String((err && err.stack) || err).slice(0, 600)));
  process.on('unhandledRejection', (err) => console.log('[harness] FAIL  ' + flag + ': unhandled rejection ' + String((err && err.stack) || err).slice(0, 600)));
  const task =
    flag === '--autotest' ? autotest(target)
    : flag === '--leave' ? leave(target)
    : flag === '--shot' ? shot(target)
    : flag === '--probe' ? probe(target)
    : flag === '--online' ? online(target)
    : experiment(target);
  // Last resort, for every mode: a run that throws or never reaches its end
  // reports why and exits, instead of sitting there until someone kills it.
  task.catch((err) => {
    console.log(`[harness] FAIL  ${flag} threw: ${String((err && err.stack) || err).slice(0, 600)}`);
    process.exit(5);
  });
  setTimeout(() => {
    console.log(`[harness] FAIL  ${flag} did not finish within ${RUN_LIMIT_MINUTES + 2} minutes`);
    process.exit(4);
  }, (RUN_LIMIT_MINUTES + 2) * 60000).unref();
}

module.exports = { run };
