'use strict';
// electron-builder's afterAllArtifactBuild hook (see package.json). electron-builder
// signs, notarizes and staples the .app inside each DMG, but leaves the DMG itself
// unsigned. This does the rest for every .dmg the build made: codesign with the
// same Developer ID Application identity, notarytool, then stapler. The DMG can
// then pass Gatekeeper as a file of its own (spctl -t install), offline too.
//
// It does nothing for Windows and Linux builds (no .dmg), and leaves the DMGs
// unsigned, saying so, when APPLE_KEYCHAIN_PROFILE is not set, as electron-builder
// does for the app. A rejected notarization fails the build with notarytool's id.
const { execFile } = require('node:child_process');
const path = require('node:path');

const run = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else resolve({ stdout, stderr });
    });
  });

const log = (...parts) => console.log('  • notarize-dmg:', ...parts);

// The Developer ID Application identities in the keychain, as `security` lists them:
//   1) <40 hex digits> "Developer ID Application: Name (TEAMID)"
function developerIds(listing) {
  const found = [];
  for (const line of String(listing).split('\n')) {
    const m = /^\s*\d+\)\s+([0-9A-F]{40})\s+"(Developer ID Application: [^"]+)"/.exec(line);
    if (m) found.push({ hash: m[1], name: m[2] });
  }
  return found;
}

// The one to sign with. CSC_NAME, where set, picks it as it does for electron-builder,
// with or without the "Developer ID Application: " in front; otherwise the first one.
function pickIdentity(ids, cscName) {
  const wanted = (cscName || '').replace(/^Developer ID Application:\s*/, '').trim();
  const pool = wanted ? ids.filter((id) => id.name.replace(/^Developer ID Application:\s*/, '') === wanted || id.hash === wanted.toUpperCase()) : ids;
  return pool[0] || null;
}

// notarytool's --output-format json answer, also when it ends in an error.
function notaryResult(text) {
  try {
    return JSON.parse(String(text).trim().split('\n').pop());
  } catch {
    return null;
  }
}

async function notarizeDmgs(buildResult, { env = process.env, exec = run, say = log } = {}) {
  const dmgs = (buildResult.artifactPaths || []).filter((file) => file.toLowerCase().endsWith('.dmg'));
  if (!dmgs.length) return [];
  const profile = env.APPLE_KEYCHAIN_PROFILE;
  if (!profile) {
    for (const dmg of dmgs) say(`${path.basename(dmg)} left unsigned and not notarized: APPLE_KEYCHAIN_PROFILE is not set`);
    return [];
  }
  const ids = developerIds((await exec('security', ['find-identity', '-v', '-p', 'codesigning'])).stdout);
  const identity = pickIdentity(ids, env.CSC_NAME);
  if (!identity) throw new Error(`notarize-dmg: no Developer ID Application identity in the keychain${env.CSC_NAME ? ` matching CSC_NAME "${env.CSC_NAME}"` : ''}`);
  for (const dmg of dmgs) {
    const name = path.basename(dmg);
    say(`signing ${name} as "${identity.name}"`);
    await exec('codesign', ['--sign', identity.hash, '--timestamp', '--force', dmg]);
    say(`notarizing ${name} (this waits for Apple, usually a few minutes)`);
    let out;
    try {
      out = (await exec('xcrun', ['notarytool', 'submit', dmg, '--keychain-profile', profile, '--wait', '--output-format', 'json'])).stdout;
    } catch (err) {
      out = err.stdout;
      if (!notaryResult(out)) throw new Error(`notarize-dmg: notarytool failed for ${name}: ${String(err.stderr || err.message).trim()}`);
    }
    const result = notaryResult(out);
    if (!result || result.status !== 'Accepted') {
      const id = result && result.id;
      throw new Error(
        `notarize-dmg: Apple did not accept ${name} (status ${result ? result.status : 'unknown'}${id ? `, id ${id}` : ''}).` +
          (id ? ` See why with: xcrun notarytool log ${id} --keychain-profile ${profile}` : ''),
      );
    }
    say(`${name} notarized (id ${result.id}); stapling`);
    await exec('xcrun', ['stapler', 'staple', dmg]);
  }
  return []; // nothing new to publish: the DMGs were already artifacts
}

module.exports = notarizeDmgs;
module.exports.default = notarizeDmgs;
module.exports.developerIds = developerIds;
module.exports.pickIdentity = pickIdentity;
module.exports.notaryResult = notaryResult;
