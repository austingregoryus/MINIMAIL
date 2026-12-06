'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mailClientEntries, CLIENT_KEY, PROG_ID } = require('../src/mailclient');

const exe = 'C:\\Users\\somebody\\AppData\\Local\\Programs\\minimail\\Minimail.exe';
const entries = mailClientEntries({ exe, description: 'One window for all your web mail' });
const value = (key, name) => entries.find(([k, n]) => k === key && n === name)?.[2];
// Every command that opens a link (the client record's own command launches the app with no link at all).
const commands = () => entries.filter(([k]) => k.endsWith('\\shell\\open\\command') && k !== `${CLIENT_KEY}\\shell\\open\\command`).map(([, , data]) => data);

test('mail app: Windows is pointed at the app by a client record listed in RegisteredApplications', () => {
  assert.equal(value(CLIENT_KEY, ''), 'Minimail');
  assert.equal(value(`${CLIENT_KEY}\\Capabilities`, 'ApplicationName'), 'Minimail');
  assert.equal(value(`${CLIENT_KEY}\\Capabilities`, 'ApplicationDescription'), 'One window for all your web mail');
  assert.equal(value(`${CLIENT_KEY}\\Capabilities\\UrlAssociations`, 'mailto'), PROG_ID);
  assert.equal(value('Software\\RegisteredApplications', 'Minimail'), `${CLIENT_KEY}\\Capabilities`);
});

test('mail app: the mailto ProgId carries the link to the exe, quoted, with the link itself quoted', () => {
  const prog = `Software\\Classes\\${PROG_ID}`;
  assert.equal(value(prog, 'URL Protocol'), '');
  assert.equal(value(prog, 'FriendlyTypeName'), 'Email link');
  assert.equal(value(`${prog}\\DefaultIcon`, ''), `"${exe}",0`);
  assert.equal(value(`${prog}\\shell\\open\\command`, ''), `"${exe}" "%1"`);
});

test('mail app: every place that runs the app agrees on the command, and launching the app itself is the exe alone', () => {
  assert.ok(commands().length >= 3);
  for (const command of commands()) assert.equal(command, `"${exe}" "%1"`);
  assert.equal(value(`${CLIENT_KEY}\\shell\\open\\command`, ''), `"${exe}"`);
});

test('mail app: the client record describes the protocol as Windows expects one to be described', () => {
  const protocol = `${CLIENT_KEY}\\Protocols\\mailto`;
  assert.equal(value(protocol, ''), 'URL:MailTo Protocol');
  assert.equal(value(protocol, 'URL Protocol'), '');
  assert.equal(value(protocol, 'EditFlags'), 2); // a DWORD
  assert.equal(value(`${protocol}\\shell\\open\\command`, ''), `"${exe}" "%1"`);
});

test('mail app: the fallback mailto key, used while Windows has no stored choice, is complete and names the app', () => {
  assert.equal(value('Software\\Classes\\mailto', 'URL Protocol'), '');
  assert.equal(value('Software\\Classes\\mailto', 'FriendlyTypeName'), 'Email link');
  assert.equal(value('Software\\Classes\\mailto\\DefaultIcon', ''), `"${exe}",0`);
  assert.equal(value('Software\\Classes\\mailto\\shell\\open\\command', ''), `"${exe}" "%1"`);
});

test('mail app: nothing is written outside HKCU\\Software, and a test root covers every key', () => {
  for (const [key, , data] of entries) {
    assert.ok(key.startsWith('Software\\'), key);
    assert.ok(!key.endsWith('\\'), key);
    assert.ok(typeof data === 'string' || (typeof data === 'number' && Number.isInteger(data)), key);
  }
  const rooted = mailClientEntries({ exe, description: 'test', root: 'Software\\minimail-test' });
  assert.equal(rooted.length, entries.length);
  for (const [key] of rooted) assert.ok(key.startsWith('Software\\minimail-test\\Software\\'), key);
});
