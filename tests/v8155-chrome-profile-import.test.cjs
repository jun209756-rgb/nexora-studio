const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../package.json');
const {
  validateChromeProfileDirName,
  compareProfileDirNames,
  listChromeProfiles,
  importChromeProfileToAccount,
} = require('../src/main/chrome-profiles.cjs');
const { discoverBrowser, findChromeExecutable } = require('../src/main/browser.cjs');
const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');

test('V8.1.59: version is 8.1.59', () => {
  assert.equal(pkg.version, '8.1.59');
});

test('V8.1.59: validateChromeProfileDirName enforces strict allowlist and natural sort', () => {
  assert.equal(validateChromeProfileDirName('Default'), 'Default');
  assert.equal(validateChromeProfileDirName('Profile 1'), 'Profile 1');
  assert.equal(validateChromeProfileDirName('Profile 48'), 'Profile 48');

  for (const bad of ['', '../Default', 'Profile 48/../', 'Profile 48\\Network', 'System Profile', 'Guest Profile', 'Profile abc', 'Profile 1\0']) {
    assert.throws(() => validateChromeProfileDirName(bad), /Chrome 配置目录编号无效/);
  }

  const sorted = ['Profile 48', 'Profile 2', 'Default', 'Profile 10', 'Profile 1'].sort(compareProfileDirNames);
  assert.deepEqual(sorted, ['Default', 'Profile 1', 'Profile 2', 'Profile 10', 'Profile 48']);
});

test('V8.1.59: listChromeProfiles discovers profiles and importChromeProfileToAccount safely copies session while skipping caches', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8155-chrome-'));
  try {
    const fakeUserData = path.join(root, 'User Data');
    const p2 = path.join(fakeUserData, 'Profile 2');
    const p48 = path.join(fakeUserData, 'Profile 48');
    fs.mkdirSync(path.join(p2, 'Network'), { recursive: true });
    fs.mkdirSync(path.join(p48, 'Network'), { recursive: true });
    fs.mkdirSync(path.join(p48, 'Local Storage', 'leveldb'), { recursive: true });
    fs.mkdirSync(path.join(p48, 'Cache', 'Cache_Data'), { recursive: true });
    fs.mkdirSync(path.join(p48, 'GPUCache'), { recursive: true });

    const localStateObj = {
      os_crypt: {
        app_bound_encrypted_key: 'APPB_SYNTHETIC_KEY_BASE64_SAMPLE',
        encrypted_key: 'DPAPI_SYNTHETIC_KEY_SAMPLE',
      },
      profile: {
        last_used: 'Profile 2',
        info_cache: {
          'Profile 2': { name: 'Personal', user_name: 'p2@example.invalid', active_time: 100 },
          'Profile 48': { name: 'FB Work 48', user_name: 'p48@example.invalid', active_time: 500 },
        },
      },
    };
    fs.writeFileSync(path.join(fakeUserData, 'Local State'), JSON.stringify(localStateObj), 'utf8');
    fs.writeFileSync(path.join(p48, 'Network', 'Cookies'), Buffer.from('SQLite format 3\0synthetic-cookie-bytes'));
    fs.writeFileSync(path.join(p48, 'Preferences'), JSON.stringify({ profile: { name: 'FB Work 48' } }));
    fs.writeFileSync(path.join(p48, 'Local Storage', 'leveldb', '000001.ldb'), 'synthetic-ls');
    fs.writeFileSync(path.join(p48, 'Cache', 'Cache_Data', 'huge_junk.bin'), 'junk-cache');
    fs.writeFileSync(path.join(p48, 'GPUCache', 'shader.bin'), 'gpu-junk');
    fs.writeFileSync(path.join(p48, 'LOCK'), '');
    fs.writeFileSync(path.join(p48, 'temp.tmp'), 'tmp');

    const listed = listChromeProfiles({ userDataDir: fakeUserData });
    assert.equal(listed.exists, true);
    assert.equal(listed.hasLocalState, true);
    assert.deepEqual(listed.profiles.map(p => p.dirName), ['Profile 2', 'Profile 48']);
    assert.equal(listed.profiles[0].hasCookies, false);
    assert.equal(listed.profiles[1].hasCookies, true);
    assert.equal(listed.profiles[1].displayName, 'FB Work 48');

    const targetAccountDir = path.join(root, 'app-data', 'profiles', 'account-synthetic');
    // Seed an older file to ensure clean atomic replacement
    fs.mkdirSync(targetAccountDir, { recursive: true });
    fs.writeFileSync(path.join(targetAccountDir, 'stale.txt'), 'old');

    const imported = importChromeProfileToAccount({
      sourceUserDataDir: fakeUserData,
      profileDirName: 'Profile 48',
      targetProfileDir: targetAccountDir,
    });

    assert.equal(imported.imported, true);
    assert.equal(imported.dirName, 'Profile 48');
    assert.equal(imported.displayName, 'FB Work 48');
    assert.equal(imported.hasCookies, true);
    assert.equal(imported.hasLocalState, true);
    assert.ok(imported.copiedFiles >= 3);
    assert.ok(imported.skippedDirs >= 2);

    // Stale file removed, Local State preserves os_crypt byte-for-byte & sets last_used = Default
    assert.equal(fs.existsSync(path.join(targetAccountDir, 'stale.txt')), false);
    const copiedLocalState = JSON.parse(fs.readFileSync(path.join(targetAccountDir, 'Local State'), 'utf8'));
    assert.equal(copiedLocalState.os_crypt.app_bound_encrypted_key, 'APPB_SYNTHETIC_KEY_BASE64_SAMPLE');
    assert.equal(copiedLocalState.os_crypt.encrypted_key, 'DPAPI_SYNTHETIC_KEY_SAMPLE');
    assert.equal(copiedLocalState.profile.last_used, 'Default');
    assert.equal(copiedLocalState.profile.info_cache.Default.name, 'FB Work 48');

    // Essential session files copied to Default/, caches & locks skipped
    assert.ok(fs.existsSync(path.join(targetAccountDir, 'Default', 'Network', 'Cookies')));
    assert.ok(fs.existsSync(path.join(targetAccountDir, 'Default', 'Preferences')));
    assert.ok(fs.existsSync(path.join(targetAccountDir, 'Default', 'Local Storage', 'leveldb', '000001.ldb')));
    assert.equal(fs.existsSync(path.join(targetAccountDir, 'Default', 'Cache')), false);
    assert.equal(fs.existsSync(path.join(targetAccountDir, 'Default', 'GPUCache')), false);
    assert.equal(fs.existsSync(path.join(targetAccountDir, 'Default', 'LOCK')), false);
    assert.equal(fs.existsSync(path.join(targetAccountDir, 'Default', 'temp.tmp')), false);

    // Original source Profile 48 untouched
    assert.ok(fs.existsSync(path.join(p48, 'Cache', 'Cache_Data', 'huge_junk.bin')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('V8.1.59: discoverBrowser prefers chrome.exe when preferChrome=true for Chrome-imported accounts', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8155-bin-'));
  try {
    const pf = path.join(root, 'ProgramFiles');
    const edgeExe = path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    const chromeExe = path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe');
    fs.mkdirSync(path.dirname(edgeExe), { recursive: true });
    fs.mkdirSync(path.dirname(chromeExe), { recursive: true });
    fs.writeFileSync(edgeExe, '');
    fs.writeFileSync(chromeExe, '');

    const fakeEnv = { PROGRAMFILES: pf, 'PROGRAMFILES(X86)': '', LOCALAPPDATA: '' };
    assert.equal(findChromeExecutable('win32', fakeEnv), chromeExe);
    // V8.1.59: Default now prefers Google Chrome first (matching user's daily Chrome), falling back to Edge when Chrome is absent
    assert.equal(discoverBrowser('', 'win32', fakeEnv).executablePath, chromeExe);
    assert.equal(discoverBrowser('', 'win32', fakeEnv, { preferChrome: true }).executablePath, chromeExe);
    fs.unlinkSync(chromeExe);
    assert.equal(discoverBrowser('', 'win32', fakeEnv).executablePath, edgeExe);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('V8.1.59: domain preserves browserEngine and chromeProfile metadata across edits; IPC and UI are wired', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8155-dom-'));
  let store = null;
  try {
    store = await openStore({ dataDir: dir });
    const domain = createDomain(store);
    const acc = domain.saveEntity('accounts', { name: 'Profile 48 Account' });
    const bound = domain.setAccountChromeProfile(acc.id, { dirName: 'Profile 48', displayName: 'Work 48' });
    assert.equal(bound.browserEngine, 'chrome');
    assert.equal(bound.chromeProfile.dirName, 'Profile 48');
    assert.equal(bound.chromeProfile.displayName, 'Work 48');

    // Editing account note must preserve chromeProfile & browserEngine
    const edited = domain.saveEntity('accounts', { id: acc.id, note: 'Updated note' });
    assert.equal(edited.browserEngine, 'chrome');
    assert.equal(edited.chromeProfile.dirName, 'Profile 48');
    assert.equal(edited.note, 'Updated note');
  } finally {
    try { store?.close?.(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'preload.cjs'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.cjs'), 'utf8');
  const mgmtSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Management.jsx'), 'utf8');
  for (const ch of ['accounts:chrome-profiles', 'accounts:pick-chrome-dir', 'accounts:import-chrome-profile', 'accounts:reveal-profile']) {
    assert.ok(preloadSrc.includes(`'${ch}'`), `preload missing ${ch}`);
    assert.ok(mainSrc.includes(`case '${ch}'`), `main missing ${ch}`);
  }
  assert.ok(mainSrc.includes('approvedChromeUserDataDirs'));
  assert.ok(mgmtSrc.includes('function CookieImportModal'));
  assert.ok(mgmtSrc.includes("accounts:reveal-profile"));
  assert.ok(mgmtSrc.includes('打开路径'));
});
