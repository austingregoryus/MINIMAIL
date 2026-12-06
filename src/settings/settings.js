'use strict';
const api = window.minimail;
const APP_KEYS = ['showBadge', 'prefetchAccounts', 'sleepAccounts', 'dozeOthers', 'sleepWhenAway', 'launchOnStartup'];
// Each account's switches, and the column each appears in.
const ACCOUNT_KEYS = ['count', 'sound', 'banner'];
const COLUMN_LABELS = { count: 'Unread count', sound: 'Sound', banner: 'Pop-up' };

const accountsEl = document.getElementById('accounts');
let rows = []; // one per account, in the order the accounts arrive

function setToggle(btn, on) {
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', String(on));
}

function buildRow(account) {
  const row = document.createElement('div');
  row.className = 'acc-row';

  const who = document.createElement('div');
  who.className = 'who';
  const dot = document.createElement('span');
  dot.className = 'dot';
  dot.style.background = account.providerColor || '#5f6368';
  const name = document.createElement('span');
  name.className = 'name';
  who.append(dot, name);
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
  return { id: account.id, el: row, dot, name, toggles };
}

function renderAccounts(accounts) {
  const same = accounts.length === rows.length && accounts.every((a, i) => a.id === rows[i].id);
  if (!same) {
    accountsEl.textContent = '';
    rows = accounts.map(buildRow);
    for (const row of rows) accountsEl.appendChild(row.el);
    api.fit(); // the window is sized to its content, which just changed
  }
  accounts.forEach((a, i) => {
    const row = rows[i];
    if (row.name.textContent !== a.label) row.name.textContent = a.label;
    row.dot.style.background = a.providerColor || '#5f6368';
    const initial = (/@/.test(a.label || '') ? a.label[0] : (a.providerName || '?')[0]).toUpperCase();
    if (row.dot.textContent !== initial) row.dot.textContent = initial;
    for (const key of ACCOUNT_KEYS) {
      setToggle(row.toggles[key], !a.notify || a.notify[key] !== false);
      row.toggles[key].setAttribute('aria-label', `${a.label}: ${COLUMN_LABELS[key]}`);
      row.toggles[key].title = `${COLUMN_LABELS[key]} for ${a.label}`;
    }
  });
}

// Which account email links from outside the app open in: a choice, or asking each time.
function renderComposeFrom(accounts, composeFrom) {
  const select = document.getElementById('compose-from');
  const ids = ['', ...accounts.map((a) => a.id)];
  const same = ids.length === select.options.length && ids.every((id, i) => select.options[i].value === id);
  if (!same) {
    select.textContent = '';
    for (const id of ids) {
      const option = document.createElement('option');
      option.value = id;
      const account = accounts.find((a) => a.id === id);
      option.textContent = account ? account.label || account.providerName : 'Ask each time';
      select.appendChild(option);
    }
  }
  select.value = accounts.some((a) => a.id === composeFrom) ? composeFrom : '';
  select.disabled = accounts.length < 2; // with one account there is nothing to choose
}

// Whether Windows opens email links here. Windows decides that in its own
// Settings; the button opens them on this app's page there, and the text says
// what to do once they are open.
function showMailStatus(status) {
  const row = document.getElementById('mail-row');
  const hint = document.getElementById('mail-status');
  const button = document.getElementById('mail-default');
  if (!status || !status.supported) {
    row.hidden = true;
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

async function init() {
  document.getElementById('version').textContent = await api.getVersion();
  const { accounts, prefs } = await api.list();
  renderAccounts(accounts);
  renderComposeFrom(accounts, prefs.composeFrom);
  for (const key of APP_KEYS) {
    const btn = document.getElementById('p-' + key);
    setToggle(btn, !!prefs[key]);
    btn.addEventListener('click', async () => {
      const updated = await api.setPref(key, !btn.classList.contains('on'));
      if (updated) setToggle(btn, !!updated[key]);
    });
  }

  const select = document.getElementById('compose-from');
  select.addEventListener('change', async () => {
    select.value = (await api.setComposeFrom(select.value || null)) || ''; // show what the app saved
  });
  document.getElementById('mail-default').addEventListener('click', async () => {
    const hint = document.getElementById('mail-status');
    // The status is asked for again when this window gets the focus back.
    hint.textContent = await api.makeDefaultMail()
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
}

init();
api.onState((state) => {
  renderAccounts(state.accounts || []);
  renderComposeFrom(state.accounts || [], (state.prefs || {}).composeFrom);
});
