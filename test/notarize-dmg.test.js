'use strict';
// The build hook that signs, notarizes and staples the DMGs (scripts/notarize-dmg.js),
// with the commands it would run recorded instead of run.
const test = require('node:test');
const assert = require('node:assert');
const notarizeDmgs = require('../scripts/notarize-dmg');
const { developerIds, pickIdentity, notaryResult } = notarizeDmgs;

const HASH_A = 'A'.repeat(40);
const HASH_B = 'B'.repeat(40);
const LISTING = [
  `  1) ${'C'.repeat(40)} "Apple Development: Someone (AAAAAAAAAA)"`,
  `  2) ${HASH_A} "Developer ID Application: First Person (TEAM111111)"`,
  `  3) ${HASH_B} "Developer ID Application: Second Person (TEAM222222)"`,
  '     3 valid identities found',
].join('\n');

function recorder(notary = { id: 'abc-123', status: 'Accepted' }) {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'security') return { stdout: LISTING, stderr: '' };
    if (args[0] === 'notarytool') return { stdout: JSON.stringify(notary), stderr: '' };
    return { stdout: '', stderr: '' };
  };
  return { calls, exec };
}
const quiet = () => {};

test('notarize-dmg: Windows and Linux builds (no .dmg) run nothing', async () => {
  const { calls, exec } = recorder();
  const out = await notarizeDmgs({ artifactPaths: ['dist/Minimail Setup.exe', 'dist/x.AppImage', 'dist/x.deb'] }, { env: { APPLE_KEYCHAIN_PROFILE: 'p' }, exec, say: quiet });
  assert.deepStrictEqual(out, []);
  assert.deepStrictEqual(calls, []);
});

test('notarize-dmg: without APPLE_KEYCHAIN_PROFILE the DMGs are left as they are, and it says so', async () => {
  const { calls, exec } = recorder();
  const said = [];
  const out = await notarizeDmgs({ artifactPaths: ['dist/a.dmg', 'dist/a.dmg.blockmap'] }, { env: {}, exec, say: (m) => said.push(m) });
  assert.deepStrictEqual(out, []);
  assert.deepStrictEqual(calls, []);
  assert.match(said.join('\n'), /a\.dmg left unsigned and not notarized/);
});

test('notarize-dmg: each DMG is signed, notarized, then stapled, in that order', async () => {
  const { calls, exec } = recorder();
  const out = await notarizeDmgs({ artifactPaths: ['dist/a.dmg', 'dist/a.dmg.blockmap', 'dist/b.dmg'] }, { env: { APPLE_KEYCHAIN_PROFILE: 'prof' }, exec, say: quiet });
  assert.deepStrictEqual(out, []);
  assert.deepStrictEqual(calls, [
    ['security', 'find-identity', '-v', '-p', 'codesigning'],
    ['codesign', '--sign', HASH_A, '--timestamp', '--force', 'dist/a.dmg'],
    ['xcrun', 'notarytool', 'submit', 'dist/a.dmg', '--keychain-profile', 'prof', '--wait', '--output-format', 'json'],
    ['xcrun', 'stapler', 'staple', 'dist/a.dmg'],
    ['codesign', '--sign', HASH_A, '--timestamp', '--force', 'dist/b.dmg'],
    ['xcrun', 'notarytool', 'submit', 'dist/b.dmg', '--keychain-profile', 'prof', '--wait', '--output-format', 'json'],
    ['xcrun', 'stapler', 'staple', 'dist/b.dmg'],
  ]);
});

test('notarize-dmg: a rejected notarization fails the build with its id, and nothing is stapled', async () => {
  const { calls, exec } = recorder({ id: 'bad-id-9', status: 'Invalid' });
  await assert.rejects(notarizeDmgs({ artifactPaths: ['dist/a.dmg'] }, { env: { APPLE_KEYCHAIN_PROFILE: 'prof' }, exec, say: quiet }), /status Invalid, id bad-id-9.*notarytool log bad-id-9/);
  assert.ok(!calls.some((c) => c[1] === 'stapler'));
});

test('notarize-dmg: the identity is a Developer ID Application one; CSC_NAME picks it, with or without the prefix', () => {
  const ids = developerIds(LISTING);
  assert.deepStrictEqual(ids.map((i) => i.hash), [HASH_A, HASH_B]);
  assert.strictEqual(pickIdentity(ids, undefined).hash, HASH_A);
  assert.strictEqual(pickIdentity(ids, 'Second Person (TEAM222222)').hash, HASH_B);
  assert.strictEqual(pickIdentity(ids, 'Developer ID Application: Second Person (TEAM222222)').hash, HASH_B);
  assert.strictEqual(pickIdentity(ids, 'Nobody (X)'), null);
  assert.strictEqual(pickIdentity([], undefined), null);
});

test('notarize-dmg: notarytool’s JSON is read, and anything else is no answer', () => {
  assert.deepStrictEqual(notaryResult('{"id":"x","status":"Accepted"}\n'), { id: 'x', status: 'Accepted' });
  assert.strictEqual(notaryResult('Error: HTTP status code: 401'), null);
});
