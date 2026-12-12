'use strict';
// Bridge for the shell + settings windows. Mail pages get NO preload.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('minimail', {
  list: () => ipcRenderer.invoke('accounts:list'),
  // Opens the "which mail service?" menu at a point of the window.
  add: (x, y) => ipcRenderer.send('shell:add-account', { x, y }),
  remove: (id) => ipcRenderer.invoke('accounts:remove', id),
  switchTo: (id) => ipcRenderer.send('accounts:switch', id),
  toggleSidebar: () => ipcRenderer.send('shell:toggle-sidebar'),
  menu: (id, x, y) => ipcRenderer.send('shell:menu', { id, x, y }),
  openSettings: () => ipcRenderer.send('window:open-settings'),
  getPrefs: () => ipcRenderer.invoke('prefs:get'),
  setPref: (key, value) => ipcRenderer.invoke('prefs:set', { key, value }),
  getVersion: () => ipcRenderer.invoke('app:version'),
  openFile: (p) => ipcRenderer.invoke('shell:open-file', p),
  showFolder: (p) => ipcRenderer.invoke('shell:show-item', p),
  onDownload: (fn) => ipcRenderer.on('download:done', (_e, dl) => fn(dl)),
  lastDownload: () => ipcRenderer.invoke('downloads:last'),
  onState: (fn) => ipcRenderer.on('state:changed', (_e, state) => fn(state)),
  // One account's notification switches: key is "count", "sound" or "banner".
  setAccountPref: (id, key, value) => ipcRenderer.invoke('account:set-pref', { id, key, value }),
  // An account's name and the colour it wears in the sidebar: { name }, { color: "#rrggbb" }, or both; empty clears.
  describeAccount: (id, change) => ipcRenderer.invoke('account:describe', { id, change }),
  // Move an account up or down in the sidebar order ("up" | "down").
  reorderAccount: (id, direction) => ipcRenderer.invoke('accounts:reorder', { id, direction }),
  // The global mute. `until` is a moment in ms; 0 turns notifications back on.
  setMute: (until) => ipcRenderer.invoke('mute:set', until),
  muteMenu: (x, y) => ipcRenderer.send('shell:mute-menu', { x, y }),
  // The Settings window asks to be re-sized when its content grows or shrinks.
  fit: () => ipcRenderer.send('window:fit-settings'),
  // Whether the shell's page is on screen: not minimized, not fully covered.
  setVisible: (visible) => ipcRenderer.send('shell:visibility', visible === true),
  onSound: (fn) => ipcRenderer.on('shell:sound', () => fn()),
  // The "Send email from" window: what it is asking about, and its answer.
  pickerOpen: () => ipcRenderer.invoke('picker:open'),
  pick: (id, always) => ipcRenderer.send('picker:pick', { id, always }),
  cancelPick: () => ipcRenderer.send('picker:cancel'),
  // Which account mailto: links from outside the app open in; null = ask each time.
  setComposeFrom: (id) => ipcRenderer.invoke('compose:set-from', id),
  // Windows' default mail app.
  mailStatus: () => ipcRenderer.invoke('mail:status'),
  makeDefaultMail: () => ipcRenderer.invoke('mail:make-default'),
  onMailStatus: (fn) => ipcRenderer.on('mail:status', (_e, status) => fn(status)),
  // Find in page: the box is the shell's own, the looking is the page's.
  findInput: (text) => ipcRenderer.invoke('find:input', String(text || '')),
  findStep: (direction) => ipcRenderer.invoke('find:step', String(direction)),
  findClose: () => ipcRenderer.invoke('find:close'),
  onFindShow: (fn) => ipcRenderer.on('find:show', () => fn()),
  onFindHide: (fn) => ipcRenderer.on('find:hidden', () => fn()),
  onFindResult: (fn) => ipcRenderer.on('find:result', (_e, result) => fn(result)),
  // The newest release: asked for by hand, and the page of a newer one opened in the browser.
  checkForRelease: () => ipcRenderer.invoke('update:check'),
  openReleasePage: () => ipcRenderer.invoke('update:open-page'),
  // The last few hundred link and download steps, put on the clipboard for a bug report.
  copyActivity: () => ipcRenderer.invoke('diag:copy-activity'),
});
