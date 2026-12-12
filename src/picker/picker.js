'use strict';
// "Send email from" — which account a mailto: link should open. The list is
// whatever the app sends (window.minimail.pickerOpen); a click sends the choice back.
const api = window.minimail;
const OUTLINE = /^[MmZzLlHhVvCcSsQqTtAaEe][MmZzLlHhVvCcSsQqTtAaEe0-9.,\s+-]*$/; // a service's outline is drawing commands, or it is nothing

// The service's outline as an inline <svg>, or null if it has none.
function providerSvg(a, className) {
  if (typeof a.mark !== 'string' || !OUTLINE.test(a.mark)) return null;
  const span = document.createElement('span');
  span.innerHTML = `<svg class="${className}" viewBox="0 0 24 24" aria-hidden="true"><path d="${a.mark}"/></svg>`;
  return span.firstChild;
}

// The sidebar's avatar: a photo, else an initial, else the service's own mark.
function avatar(a) {
  const named = /@/.test(a.label || '');
  const box = document.createElement('span');
  box.className = 'avatar';
  const face = document.createElement('span');
  face.className = 'face' + (a.ring ? ' ring' : '');
  face.style.background = a.color;
  if (a.ring) face.style.setProperty('--ring', a.ring);
  const mark = providerSvg(a, 'mark');
  if (a.avatar) {
    const img = document.createElement('img');
    img.src = a.avatar;
    img.alt = '';
    img.draggable = false;
    face.appendChild(img);
  } else if (a.name || named || !mark) face.textContent = Array.from(a.name || (named ? a.label : a.providerName || '?'))[0].toUpperCase();
  else face.appendChild(mark);
  box.appendChild(face);
  // The badge would only repeat an avatar that already shows the service.
  if (a.avatar || a.name || named) {
    const badge = document.createElement('span');
    badge.className = 'provider';
    badge.style.background = a.providerColor;
    const outline = providerSvg(a, '');
    if (outline) badge.appendChild(outline);
    else badge.textContent = (a.providerName || '?')[0].toUpperCase();
    box.appendChild(badge);
  }
  return box;
}

// Who the link is for: "To a@b.com, c@d.com", from the mailto: address itself.
function recipientsOf(mailto) {
  try {
    const to = new URL(mailto).pathname.replace(/^\/+/, '');
    return to ? decodeURIComponent(to).split(',').map((s) => s.trim()).filter(Boolean).join(', ') : '';
  } catch {
    return '';
  }
}

async function init() {
  const open = await api.pickerOpen();
  if (!open) return;
  const list = document.getElementById('accounts');
  const to = typeof open.recipients === 'string' ? open.recipients : recipientsOf(open.to);
  document.getElementById('to').textContent = to ? `To ${to}` : 'A new email';
  const buttons = (open.accounts || []).map((a) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'acct';
    row.appendChild(avatar(a));
    const who = document.createElement('span');
    who.className = 'who';
    const named = /@/.test(a.label || '');
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = a.name || a.label || a.providerName || 'Account';
    const service = document.createElement('span');
    service.className = 'service';
    service.textContent = a.name && named ? `${a.label} \u00b7 ${a.providerName || ''}` : a.providerName || '';
    who.append(label, service);
    row.appendChild(who);
    row.title = `Send from ${label.textContent}`;
    row.setAttribute('aria-label', row.title);
    row.addEventListener('click', () => api.pick(a.id, document.getElementById('always').checked));
    list.appendChild(row);
    return row;
  });
  if (buttons[0]) buttons[0].focus();
  document.getElementById('cancel').addEventListener('click', () => api.cancelPick());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return api.cancelPick();
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const current = buttons.indexOf(document.activeElement);
    const step = e.key === 'ArrowDown' ? 1 : -1;
    const from = document.activeElement && current < 0 ? (step > 0 ? -1 : 0) : current; // from nothing: the first going down, the last going up
    buttons[(from + step + buttons.length) % buttons.length].focus();
    e.preventDefault();
  });
}

init();
