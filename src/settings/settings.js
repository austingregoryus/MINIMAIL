'use strict';
const api = window.minimail;
// On macOS the title bar is laid out around the traffic lights (see .mac in the stylesheet).
if (/^Mac/i.test(navigator.platform)) document.documentElement.classList.add('mac');
const APP_KEYS = ['showBadge', 'prefetchAccounts', 'sleepAccounts', 'dozeOthers', 'sleepWhenAway', 'launchOnStartup', 'closeToTray', 'startHidden', 'checkUpdates'];
// Each account's switches, and the column each appears in.
const ACCOUNT_KEYS = ['count', 'sound', 'banner'];
const COLUMN_LABELS = { count: 'Unread count', sound: 'Sound', banner: 'Pop-up' };
// The colours an account can be given, worn round its avatar in the sidebar.
const COLORS = [
  ['#ea4335', 'Red'], ['#f9ab00', 'Amber'], ['#34a853', 'Green'], ['#12b5cb', 'Teal'],
  ['#8ab4f8', 'Blue'], ['#c58af9', 'Purple'], ['#f28b82', 'Pink'], ['#9aa0a6', 'Grey'],
];

const accountsEl = document.getElementById('accounts');
const namesEl = document.getElementById('names');
let rows = []; // one per account in the table under "Notifications", in the order the accounts arrive
let nameRows = []; // the same accounts under "Accounts": their name and their colour

// What the app sends as a service's outline: drawing commands alone.
const OUTLINE = /^[MmZzLlHhVvCcSsQqTtAaEe][MmZzLlHhVvCcSsQqTtAaEe0-9.,\s+-]*$/;
const SVG = 'http://www.w3.org/2000/svg';

// An empty <svg> holding one <path>: filled in by showOutline.
function outlineSvg() {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  svg.appendChild(path);
  return { svg, path };
}

// An account as the sidebar shows it without its badge (the service is named
// in words beside it): its photo, else the initial of what it is called — its
// name, else its address — or the service's outline until it has either.
function buildAvatar() {
  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  const photo = document.createElement('img');
  photo.alt = '';
  photo.draggable = false;
  photo.hidden = true;
  const letter = document.createElement('span');
  const mark = outlineSvg();
  mark.svg.classList.add('mark');
  mark.svg.hidden = true;
  const signed = document.createElement('span'); // shown only for an account that has signed out
  signed.className = 'signed';
  signed.textContent = '!';
  signed.hidden = true;
  avatar.append(photo, letter, mark.svg, signed);
  return { avatar, photo, letter, mark, signed };
}

// Put into an avatar what the app says about its account.
function paintAvatar(parts, a) {
  const called = a.name || a.label || ''; // what it is called
  const named = /@/.test(a.label || '');
  const providerName = a.providerName || '';
  const outline = typeof a.mark === 'string' && OUTLINE.test(a.mark) ? a.mark : '';
  parts.avatar.style.background = a.color || a.providerColor || '#5f6368';
  parts.photo.hidden = !a.avatar;
  if (a.avatar && parts.photo.getAttribute('src') !== a.avatar) parts.photo.src = a.avatar;
  // The initial is what stands for the account unless it has a photo, or the service's outline.
  parts.letter.hidden = !!a.avatar || (!a.name && !named && !!outline);
  const initial = Array.from(called || providerName || '?')[0].toUpperCase(); // as the sidebar: of the name, else of the address
  if (parts.letter.textContent !== initial) parts.letter.textContent = initial;
  showOutline(a.avatar || a.name || named ? '' : outline, parts.mark);
  // The colour chosen for it, worn as the sidebar wears it.
  parts.avatar.classList.toggle('ring', !!a.ring);
  if (a.ring) parts.avatar.style.setProperty('--ring', a.ring);
  else parts.avatar.style.removeProperty('--ring');
  parts.signed.hidden = !a.signedOut;
}

function buildRow(account) {
  const row = document.createElement('div');
  row.className = 'acc-row';

  const who = document.createElement('div');
  who.className = 'who';
  const parts = buildAvatar();
  const text = document.createElement('span');
  text.className = 'text';
  const name = document.createElement('span');
  name.className = 'name';
  const service = document.createElement('span');
  service.className = 'service';
  text.append(name, service);
  who.append(parts.avatar, text);
  row.appendChild(who);

  const toggles = {};
  for (const key of ACCOUNT_KEYS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toggle';
    setToggle(btn, true);
    btn.addEventListener('click', async () => {
      const saved = await api.setAccountPref(account.id, key, !btn.classList.contains('on'));
      // Show what the app saved, not what was clicked: the app may have refused.
      if (saved) for (const k of ACCOUNT_KEYS) setToggle(toggles[k], saved[k] !== false);
    });
    toggles[key] = btn;
    row.appendChild(btn);
  }
  return { id: account.id, el: row, ...parts, name, service, toggles, signedOut: false };
}

// One account under "Accounts": its avatar, a box for its name, and the colours.
function buildNameRow(account) {
  const row = document.createElement('div');
  row.className = 'name-row';
  const parts = buildAvatar();
  const text = document.createElement('div');
  text.className = 'text';
  const input = document.createElement('input');
  input.className = 'name-input';
  input.type = 'text';
  input.maxLength = 40;
  input.placeholder = 'Add a name';
  input.spellcheck = false;
  input.autocomplete = 'off';
  const address = document.createElement('span');
  address.className = 'address';
  text.append(input, address);

  const swatches = document.createElement('div');
  swatches.className = 'swatches';
  swatches.setAttribute('role', 'group');
  const set = (color) => api.describeAccount(account.id, { color });
  const none = document.createElement('button');
  none.type = 'button';
  none.className = 'swatch none';
  none.title = 'No colour';
  none.setAttribute('aria-label', 'No colour');
  none.addEventListener('click', () => set(null));
  swatches.appendChild(none);
  const colors = COLORS.map(([color, title]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'swatch';
    button.style.setProperty('--swatch', color);
    button.title = title;
    button.setAttribute('aria-label', title);
    button.addEventListener('click', () => set(color));
    swatches.appendChild(button);
    return { button, color };
  });

  // The name is saved when the box is left. What is kept is what the app saved,
  // which may be shorter or plainer than what was typed.
  input.addEventListener('change', async () => {
    const saved = await api.describeAccount(account.id, { name: input.value });
    if (saved && document.activeElement !== input) input.value = saved.name || '';
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
  });

  const moveCol = document.createElement('div');
  moveCol.className = 'move-col';
  const makeMove = (dir, glyph, label) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'move-btn';
    btn.textContent = glyph;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.addEventListener('click', () => {
      pendingMoveFocus = { id: account.id, dir };
      api.reorderAccount(account.id, dir);
    });
    return btn;
  };
  const moveUp = makeMove('up', '\u25B2', 'Move account up');
  const moveDown = makeMove('down', '\u25BC', 'Move account down');
  moveCol.append(moveUp, moveDown);

  row.append(moveCol, parts.avatar, text, swatches);
  return { id: account.id, el: row, ...parts, input, address, swatches, none, colors, moveCol, moveUp, moveDown };
}

let pendingMoveFocus = null;

function setToggle(btn, on) {
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', String(on));
}

// The outline as a filled-in <svg>, or nothing shown where no outline came.
function showOutline(outline, parts) {
  parts.svg.hidden = !outline;
  if (parts.path.getAttribute('d') !== outline) parts.path.setAttribute('d', outline);
}

function renderAccounts(accounts) {
  const same = accounts.length === rows.length && accounts.every((a, i) => a.id === rows[i].id);
  if (!same) {
    accountsEl.textContent = '';
    namesEl.textContent = '';
    rows = accounts.map(buildRow);
    nameRows = accounts.map(buildNameRow);
    for (const row of rows) accountsEl.appendChild(row.el);
    for (const row of nameRows) namesEl.appendChild(row.el);
  }
  accounts.forEach((a, i) => {
    const row = rows[i];
    paintAvatar(row, a);
    const named = /@/.test(a.label || '');
    const providerName = a.providerName || '';
    const called = a.name || a.label; // its name where it has one; the address is then said below
    if (row.name.textContent !== called) row.name.textContent = called;
    // Under it the service, with the address before it when the name above is not the address.
    // Until an address shows up there is nothing to say: the name above says which service it is.
    let serviceLine = named ? (a.name ? `${a.label} · ${providerName}` : providerName) : '';
    // One that has signed out says so here too, as its avatar does in the sidebar.
    if (named && a.signedOut) serviceLine += `${serviceLine ? ' — ' : ''}signed out. Choose the account in the sidebar to sign in.`;
    if (row.service.textContent !== serviceLine) row.service.textContent = serviceLine;
    row.el.classList.toggle('signed-out', !!a.signedOut);
    for (const key of ACCOUNT_KEYS) {
      setToggle(row.toggles[key], !a.notify || a.notify[key] !== false);
      row.toggles[key].setAttribute('aria-label', `${called}: ${COLUMN_LABELS[key]}`);
      row.toggles[key].title = `${COLUMN_LABELS[key]} for ${called}`;
    }

    // The same account under "Accounts": its name may be typed there, and its colour picked.
    const naming = nameRows[i];
    paintAvatar(naming, a);
    naming.el.classList.toggle('signed-out', !!a.signedOut);
    // While the box is being typed in, what is there is the user's; the saved name is put back only once they have left it.
    if (document.activeElement !== naming.input && naming.input.value !== (a.name || '')) naming.input.value = a.name || '';
    const addressLine = named ? `${a.label} · ${providerName}` : `${providerName} — no address yet`;
    if (naming.address.textContent !== addressLine) naming.address.textContent = addressLine;
    naming.input.setAttribute('aria-label', `Name for ${called}`);
    naming.swatches.setAttribute('aria-label', `Colour for ${called}`);
    naming.none.setAttribute('aria-pressed', String(!a.ring));
    for (const { button, color } of naming.colors) button.setAttribute('aria-pressed', String(a.ring === color));
    const multi = accounts.length > 1;
    naming.moveCol.hidden = !multi;
    naming.moveUp.disabled = i === 0;
    naming.moveDown.disabled = i === accounts.length - 1;
    naming.moveUp.setAttribute('aria-label', `Move ${called} up`);
    naming.moveDown.setAttribute('aria-label', `Move ${called} down`);
  });
  if (pendingMoveFocus) {
    const moved = nameRows.find((r) => r.id === pendingMoveFocus.id);
    const targetBtn = moved && (pendingMoveFocus.dir === 'up' ? (moved.moveUp.disabled ? moved.moveDown : moved.moveUp) : (moved.moveDown.disabled ? moved.moveUp : moved.moveDown));
    pendingMoveFocus = null;
    if (targetBtn && !targetBtn.disabled) targetBtn.focus();
  }
}

// Which account email links from outside the app open in: a choice, or asking each time.
function renderComposeFrom(accounts, composeFrom) {
  const select = document.getElementById('compose-from');
  const ids = ['', ...accounts.map((a) => a.id)];
  // Called by its name where it has one: the address would only repeat what the other choices say.
  const textOf = (id) => {
    const account = accounts.find((a) => a.id === id);
    return account ? account.name || account.label || account.providerName : 'Ask each time';
  };
  // Made again when an account comes or goes, and when what one is called changes.
  const same = ids.length === select.options.length && ids.every((id, i) => select.options[i].value === id && select.options[i].textContent === textOf(id));
  if (!same) {
    select.textContent = '';
    for (const id of ids) {
      const option = document.createElement('option');
      option.value = id;
      option.textContent = textOf(id);
      select.appendChild(option);
    }
  }
  select.value = accounts.some((a) => a.id === composeFrom) ? composeFrom : '';
  select.disabled = accounts.length < 2; // with one account there is nothing to choose
}

// Whether Windows opens email links here. Windows decides that in its own
// Settings; the button opens them on this app's page there, and the text says
// what to do once they are open.
// On Linux and macOS the app makes itself the default, so the words differ there.
function showMailStatus(status) {
  const row = document.getElementById('mail-row');
  const hint = document.getElementById('mail-status');
  const button = document.getElementById('mail-default');
  if (!status || !status.supported) {
    row.hidden = true;
    return;
  }
  row.hidden = false;
  if (status.os === 'mac') {
    hint.textContent = status.dev
      ? 'Only the installed app can be your default mail app.'
      : status.default
        ? 'Minimail is your default mail app: email links open here.'
        : 'Make Minimail the app your Mac opens for email links.';
    button.hidden = !!(status.dev || status.default);
    return;
  }
  if (status.os === 'linux') {
    hint.textContent = status.dev
      ? 'Only the installed app can be your default mail app.'
      : status.default
        ? 'Minimail is your default mail app: email links open here.'
        : 'Make Minimail the app your desktop opens for email links.';
    button.hidden = !!(status.dev || status.default);
    return;
  }
  if (status.dev) {
    hint.textContent = 'Only the installed app can be Windows’ default mail app.';
    button.hidden = true;
  } else if (status.default) {
    hint.textContent = 'Minimail is Windows’ default mail app: email links open here.';
    button.hidden = true;
  } else {
    hint.textContent = 'Make Minimail the app Windows opens for email links. Windows keeps that choice in its own Settings, so this button opens them on Minimail’s page.';
    button.hidden = false;
  }
}

// How long ago a moment was, in a few words.
function ago(then, now) {
  const minutes = Math.round((now - then) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} day${days === 1 ? '' : 's'} ago`;
}

// The newest release: what was heard, and when, and the one thing to do about it.
const updateLabel = document.getElementById('update-label');
const updateHint = document.getElementById('update-hint');
const updateAction = document.getElementById('update-action');
let lastUpdate = null;
let updateShown = '';

function renderUpdate(update) {
  if (!update) {
    document.getElementById('update-row').hidden = true; // an older app that says nothing about releases
    return;
  }
  lastUpdate = update;
  // "About" in the pane wears a dot while a newer release is out.
  document.getElementById('about-dot').hidden = !(update.on && update.state === 'available');
  const checked = update.checkedAt ? `Checked ${ago(update.checkedAt, Date.now())}.` : '';
  let label;
  let hint;
  let action;
  if (update.checking) {
    label = 'Checking…';
    hint = 'Minimail is asking GitHub which release is the newest.';
    action = null;
  } else if (!update.on) {
    label = 'Checking is off';
    hint = 'With the switch below on, Minimail asks once a day.';
    action = null;
  } else if (update.state === 'available') {
    label = `Minimail ${update.available} is available`;
    hint = `${checked} Nothing is downloaded or installed: the release page has the installer.`;
    action = 'Open the release page';
  } else if (update.state === 'failed') {
    label = 'Could not check for a new release';
    hint = `${update.latest ? `${update.latest} was the newest last time it could say, and this is ${update.current}. ` : ''}Minimail tries again in an hour or two.`;
    action = 'Check now';
  } else if (update.state === 'current') {
    label = 'You’re up to date';
    hint = `${checked} ${update.latest} is the newest release; this is ${update.current}.`;
    action = 'Check now';
  } else {
    label = 'Has not checked yet';
    hint = 'Minimail checks once a day.';
    action = 'Check now';
  }
  const asText = `${label}|${hint}|${action}`;
  if (asText === updateShown) return;
  updateShown = asText;
  updateLabel.textContent = label;
  updateHint.textContent = hint;
  updateAction.textContent = action || '';
  updateAction.hidden = !action;
}

updateAction.addEventListener('click', () => {
  // The page of a newer release, where there is one; otherwise an ask, for now.
  if (lastUpdate && lastUpdate.state === 'available') api.openReleasePage();
  else api.checkForRelease();
});

function setRowDisabled(control, disabled) {
  if (!control) return;
  control.disabled = disabled;
  control.closest('.row')?.classList.toggle('disabled', disabled);
}

function renderPrefs(prefs = {}) {
  for (const key of APP_KEYS) {
    const btn = document.getElementById('p-' + key);
    if (btn) setToggle(btn, !!prefs[key]);
  }
  const sleepSelect = document.getElementById('sleep-minutes');
  if (sleepSelect && prefs.sleepMinutes) sleepSelect.value = String(prefs.sleepMinutes);
  const sleepOff = !prefs.sleepAccounts;
  setRowDisabled(sleepSelect, sleepOff);
  setRowDisabled(document.getElementById('p-dozeOthers'), sleepOff);
  setRowDisabled(document.getElementById('p-sleepWhenAway'), sleepOff);
  setRowDisabled(document.getElementById('p-startHidden'), !prefs.launchOnStartup || !prefs.closeToTray);
}

// The sections, one at a time, chosen in the pane on the left. The one last
// looked at comes back the next time Settings is opened.
const SECTION_KEY = 'minimail.settings.section';
const tabs = [...document.querySelectorAll('#nav [role="tab"]')];

function showSection(name, { focusTab = false } = {}) {
  const tab = tabs.find((t) => t.dataset.section === name) || tabs[0];
  for (const t of tabs) {
    const chosen = t === tab;
    t.setAttribute('aria-selected', String(chosen));
    t.tabIndex = chosen ? 0 : -1; // one stop in the tab order; the arrow keys move within the pane
    document.getElementById(t.getAttribute('aria-controls')).hidden = !chosen;
  }
  document.querySelector('.page').scrollTop = 0;
  if (focusTab) tab.focus();
  try {
    localStorage.setItem(SECTION_KEY, tab.dataset.section);
  } catch {
    // not remembered: no harm done
  }
}

function setUpNav() {
  let saved = null;
  try {
    saved = localStorage.getItem(SECTION_KEY);
  } catch {
    // nothing remembered
  }
  showSection(saved);
  for (const tab of tabs) tab.addEventListener('click', () => showSection(tab.dataset.section));
  document.getElementById('nav').addEventListener('keydown', (e) => {
    const at = tabs.indexOf(document.activeElement);
    if (at < 0) return;
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    showSection(tabs[(to + tabs.length) % tabs.length].dataset.section, { focusTab: true });
  });
  // Ctrl+Tab and Ctrl+Shift+Tab step through the sections from anywhere in the window.
  document.addEventListener('keydown', (e) => {
    if (!e.ctrlKey || e.altKey || e.key !== 'Tab') return;
    e.preventDefault();
    const at = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
    const to = (at + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length;
    showSection(tabs[to].dataset.section, { focusTab: tabs.includes(document.activeElement) });
  });
}
setUpNav();

// Which system this is. The page is written for Windows; elements with a
// data-linux or data-mac (text) or data-linux-label or data-mac-label (aria-label)
// say it that system's way. data-mac-hidden rows mean nothing on macOS: there
// closing the window always only hides it, and the Dock icon brings it back.
const OS = /^Win/i.test(navigator.platform) ? 'win' : /^Mac/i.test(navigator.platform) ? 'mac' : 'linux';
function useSystemWords() {
  if (OS === 'win') return;
  for (const el of document.querySelectorAll(`[data-${OS}]`)) el.textContent = el.dataset[OS];
  for (const el of document.querySelectorAll(`[data-${OS}-label]`)) el.setAttribute('aria-label', el.dataset[`${OS}Label`]);
  if (OS === 'mac') for (const el of document.querySelectorAll('[data-mac-hidden]')) el.hidden = true;
}

async function init() {
  useSystemWords();
  document.getElementById('about-version').textContent = await api.getVersion();
  const { accounts, prefs } = await api.list();
  renderAccounts(accounts);
  renderComposeFrom(accounts, prefs.composeFrom);
  renderUpdate(prefs.update);
  renderPrefs(prefs);
  for (const key of APP_KEYS) {
    const btn = document.getElementById('p-' + key);
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const updated = await api.setPref(key, !btn.classList.contains('on'));
      if (updated) renderPrefs(updated);
    });
  }
  const sleepSelect = document.getElementById('sleep-minutes');
  sleepSelect.addEventListener('change', async () => {
    const updated = await api.setPref('sleepMinutes', Number(sleepSelect.value));
    if (updated) renderPrefs(updated);
  });

  const select = document.getElementById('compose-from');
  select.addEventListener('change', async () => {
    select.value = (await api.setComposeFrom(select.value || null)) || ''; // show what the app saved
  });
  document.getElementById('mail-default').addEventListener('click', async () => {
    const hint = document.getElementById('mail-status');
    const done = await api.makeDefaultMail();
    if (OS === 'linux') {
      if (done) showMailStatus({ supported: true, os: 'linux', default: true });
      else hint.textContent = 'Your desktop did not take the change. Choose Minimail for email in your system’s default apps settings.';
      return;
    }
    // macOS may ask first: the status is asked for again when this window gets the focus back.
    if (OS === 'mac') {
      if (done) showMailStatus(await api.mailStatus());
      else hint.textContent = 'Your Mac did not take the change. In Mail, choose Settings, then General, and pick Minimail as the default email reader.';
      return;
    }
    // The status is asked for again when this window gets the focus back.
    hint.textContent = done
      ? 'Windows’ Settings is open on Minimail’s page: click Set default at the top of it, then come back here.'
      : 'Windows’ Settings did not open. Open the Start menu, type “default apps”, choose Minimail, then click Set default.';
  });
  showMailStatus(await api.mailStatus());
  api.onMailStatus(showMailStatus);
  const copy = document.getElementById('copy-activity');
  copy.addEventListener('click', async () => {
    const count = await api.copyActivity();
    copy.textContent = count ? `Copied ${count} steps` : 'Nothing recorded yet';
    setTimeout(() => (copy.textContent = 'Copy activity'), 1800);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'SELECT')) active.blur();
    else window.close();
  });
}

init();
api.onState((state) => {
  renderAccounts(state.accounts || []);
  renderComposeFrom(state.accounts || [], (state.prefs || {}).composeFrom);
  renderUpdate((state.prefs || {}).update);
  renderPrefs(state.prefs || {});
});
// "Five minutes ago" goes stale while the window is open.
setInterval(() => {
  if (!lastUpdate || lastUpdate.checking || !lastUpdate.on) return;
  updateShown = '';
  renderUpdate(lastUpdate);
}, 60000);
