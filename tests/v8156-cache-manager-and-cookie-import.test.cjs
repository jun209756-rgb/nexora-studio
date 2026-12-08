const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const pkg = require('../package.json');
const {
  parseFacebookCookies,
  isOfficialFacebookCookieDomain,
} = require('../src/main/cookie-import.cjs');
const {
  detectAppBoundEncryption,
  importChromeProfileToAccount,
} = require('../src/main/chrome-profiles.cjs');
const {
  collectActiveMediaIds,
  collectActiveProfileDirNames,
  scanCache,
  cleanOrphanedCache,
} = require('../src/main/cache-manager.cjs');
const { createBrowserService, profilePath } = require('../src/main/browser.cjs');
const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');

const makeHash = seed => crypto.createHash('sha256').update(String(seed)).digest('hex');

test('V8.1.56: version is 8.1.56', () => {
  assert.equal(pkg.version, '8.1.56');
});

test('V8.1.56: parseFacebookCookies supports JSON array, storageState, Netscape cookies.txt, and header string while filtering third-party & expired cookies', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const futureSec = nowSec + 86400 * 30;

  // 1. Cookie-Editor JSON array
  const jsonInput = JSON.stringify([
    { name: 'c_user', value: '1000888777666', domain: '.facebook.com', path: '/', secure: true, httpOnly: false, sameSite: 'no_restriction', expirationDate: futureSec },
    { name: 'xs', value: '42%3AAbcDefGhIjKlMnOpQrStUv%3A2%3A1700000000', domain: '.facebook.com', path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction', expirationDate: futureSec * 1000 },
    { name: 'datr', value: 'expired_val', domain: '.facebook.com', path: '/', secure: true, httpOnly: true, expirationDate: nowSec - 3600 },
    { name: 'other_site', value: 'secret', domain: '.google.com', path: '/', secure: true, httpOnly: true, expirationDate: futureSec },
  ]);
  const r1 = parseFacebookCookies(jsonInput, { nowSec });
  assert.equal(r1.format, 'json-array');
  assert.equal(r1.cUser, '1000888777666');
  assert.equal(r1.cookies.length, 2);
  assert.equal(r1.skippedNonFacebook, 1);
  assert.equal(r1.skippedExpired, 1);
  assert.equal(r1.cookies.find(c => c.name === 'xs').sameSite, 'None');
  assert.equal(r1.cookies.find(c => c.name === 'xs').expires, futureSec);

  // 2. storageState object
  const r2 = parseFacebookCookies(JSON.stringify({ cookies: [
    { name: 'c_user', value: '1000111222333', domain: 'www.facebook.com', path: '/' },
    { name: 'xs', value: 'token_storage_123456', domain: '.facebook.com', path: '/', httpOnly: true, secure: true },
  ] }), { nowSec });
  assert.equal(r2.format, 'json-storage');
  assert.equal(r2.cUser, '1000111222333');

  // 3. Netscape cookies.txt (with #HttpOnly_)
  const netscape = [
    '# Netscape HTTP Cookie File',
    `.facebook.com\tTRUE\t/\tTRUE\t${futureSec}\tc_user\t1000555666777`,
    `#HttpOnly_.facebook.com\tTRUE\t/\tTRUE\t${futureSec}\txs\tnetscape_xs_token_999`,
    `.example.com\tTRUE\t/\tTRUE\t${futureSec}\tfoo\tbar`,
  ].join('\n');
  const r3 = parseFacebookCookies(netscape, { nowSec });
  assert.equal(r3.format, 'netscape');
  assert.equal(r3.cUser, '1000555666777');
  assert.equal(r3.cookies.find(c => c.name === 'xs').httpOnly, true);
  assert.equal(r3.skippedNonFacebook, 1);

  // 4. Raw Cookie header string
  const r4 = parseFacebookCookies('Cookie: c_user=1000999888777; xs=raw_header_xs_token; datr=abc123;');
  assert.equal(r4.format, 'header-string');
  assert.equal(r4.cUser, '1000999888777');
  assert.equal(r4.cookies.length, 3);

  // 5. Rejects missing HttpOnly xs or non-Facebook domain
  assert.throws(() => parseFacebookCookies('c_user=1000999888777; datr=only_non_httponly'), /xs/);
  assert.throws(() => parseFacebookCookies(JSON.stringify([{ name: 'c_user', value: '1000999888777', domain: 'evil.com' }])), /facebook\.com/);
  assert.equal(isOfficialFacebookCookieDomain('facebook.com'), true);
  assert.equal(isOfficialFacebookCookieDomain('.facebook.com'), true);
  assert.equal(isOfficialFacebookCookieDomain('facebook.com.evil.com'), false);
});

test('V8.1.56: Chrome profile importer detects Windows App-Bound Encryption (v20) and preserves LevelDB .log files', () => {
  const abeWin = detectAppBoundEncryption({ os_crypt: { app_bound_encrypted_key: 'QVBBQl8xMjM=' } }, 'C:\\Users\\Test\\AppData\\Local\\Google\\Chrome\\User Data', 'win32', { LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local' });
  assert.equal(abeWin.appBoundEncrypted, true);
  assert.equal(abeWin.isDefaultChromeDir, true);

  const v10Win = detectAppBoundEncryption({ os_crypt: { encrypted_key: 'RFBBUEk=' } }, 'D:\\CustomChrome', 'win32', { LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local' });
  assert.equal(v10Win.appBoundEncrypted, false);
  assert.equal(v10Win.isDefaultChromeDir, false);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8156-leveldb-'));
  try {
    const src = path.join(root, 'User Data');
    const p130 = path.join(src, 'Profile 130');
    fs.mkdirSync(path.join(p130, 'Local Storage', 'leveldb'), { recursive: true });
    fs.writeFileSync(path.join(src, 'Local State'), JSON.stringify({ os_crypt: { app_bound_encrypted_key: 'QVBQQg==' }, profile: { info_cache: { 'Profile 130': { name: 'Griselda' } } } }));
    fs.writeFileSync(path.join(p130, 'Local Storage', 'leveldb', '000003.log'), 'leveldb-active-log');
    fs.writeFileSync(path.join(p130, 'chrome_debug.log'), 'debug-log-should-skip');

    const dst = path.join(root, 'account-target');
    const res = importChromeProfileToAccount({ sourceUserDataDir: src, profileDirName: 'Profile 130', targetProfileDir: dst, platform: 'win32' });
    assert.equal(res.appBoundEncrypted, true);
    assert.equal(fs.existsSync(path.join(dst, 'Default', 'Local Storage', 'leveldb', '000003.log')), true);
    assert.equal(fs.existsSync(path.join(dst, 'Default', 'chrome_debug.log')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('V8.1.56: cache-manager scans and cleans ONLY deleted post media and deleted account browser dirs while strictly protecting all active data', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8156-cache-'));
  try {
    const dataDir = path.join(root, 'data');
    const store = await openStore({ dataDir });
    const domain = createDomain(store);

    // 1. Create active entities referencing various media hashes
    const activePostMedia = makeHash('active-post-media');
    const activePostThumb = makeHash('active-post-thumb');
    const activeJobMedia = makeHash('active-job-media');
    const activeRecordThumb = makeHash('active-record-thumb');
    const activeAvatar = makeHash('active-page-avatar');
    const activeBgMedia = makeHash('active-bg-media');
    const activeNurtureMedia = makeHash('active-nurture-media');

    // Orphaned hashes belonging to deleted posts
    const deletedPostMedia1 = makeHash('deleted-post-media-1');
    const deletedPostMedia2 = makeHash('deleted-post-media-2');
    const deletedIndexOnly = makeHash('deleted-index-only');

    const activeAccount = domain.saveEntity('accounts', { name: 'Active Acc' });
    const deletedAccount = domain.saveEntity('accounts', { name: 'Deleted Acc' });

    const activeProfileDir = profilePath(dataDir, activeAccount.id);
    const deletedProfileDir = profilePath(dataDir, deletedAccount.id);
    fs.mkdirSync(path.join(activeProfileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(activeProfileDir, 'Default', 'Preferences'), '{"active":true}');
    fs.mkdirSync(path.join(deletedProfileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(deletedProfileDir, 'Default', 'CacheData'), Buffer.alloc(4096, 7));
    // Unrecognized custom folder in profiles/ must NEVER be deleted
    const customDir = path.join(dataDir, 'profiles', 'my-custom-notes');
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, 'readme.txt'), 'keep me');

    // Now delete the second account from workspace (leaving its folder behind on disk!)
    domain.deleteEntity('accounts', deletedAccount.id);

    // Populate state with active references + orphan media index rows
    store.update('测试缓存引用状态', s => {
      s.pages.push({ id: '1234567890', name: 'Page 1', url: 'https://www.facebook.com/1234567890', avatarMedia: activeAvatar });
      s.posts.push({ id: 'post_keep', foreign: 'Keep me', zh: '', mediaId: activePostMedia, mediaIds: [activePostMedia], thumbMedia: activePostThumb });
      s.jobs.push({ id: 'job_keep', post: 'post_keep', page: '1234567890', target: '@page', time: new Date().toISOString(), status: 'queued', mode: 'automatic', assetMedia: activeJobMedia });
      s.records.push({ id: 'rec_keep', post: 'post_keep', page: '1234567890', target: '@page', link: 'https://www.facebook.com/1234567890/posts/1', published: new Date().toISOString(), history: [], thumbMedia: activeRecordThumb });
      s.backgrounds.push({ id: '1234567890123', name: 'BG', mediaId: activeBgMedia });
      s.nurture.posts.push({ id: 'np_keep', foreign: 'Nurture', mediaId: activeNurtureMedia });
      for (const id of [activePostMedia, activePostThumb, activeJobMedia, activeRecordThumb, activeAvatar, activeBgMedia, activeNurtureMedia, deletedPostMedia1, deletedPostMedia2, deletedIndexOnly]) {
        s.media.push({ id, file: `${id}.jpg`, name: `${id}.jpg`, mime: 'image/jpeg', size: 100, created: new Date().toISOString() });
      }
    });

    // Write active + orphan + custom files in dataDir/media
    const mediaDir = path.join(dataDir, 'media');
    for (const id of [activePostMedia, activePostThumb, activeJobMedia, activeRecordThumb, activeAvatar, activeBgMedia, activeNurtureMedia]) {
      fs.writeFileSync(path.join(mediaDir, `${id}.jpg`), Buffer.alloc(1024, 1));
    }
    fs.writeFileSync(path.join(mediaDir, `${deletedPostMedia1}.jpg`), Buffer.alloc(2048, 2));
    fs.writeFileSync(path.join(mediaDir, `${deletedPostMedia2}.mp4`), Buffer.alloc(3072, 3));
    fs.writeFileSync(path.join(mediaDir, 'user-custom-note.txt'), 'do not touch');

    // Verify active collectors
    const activeIds = collectActiveMediaIds(store.read());
    for (const id of [activePostMedia, activePostThumb, activeJobMedia, activeRecordThumb, activeAvatar, activeBgMedia, activeNurtureMedia]) {
      assert.equal(activeIds.has(id), true, `must protect ${id}`);
    }
    assert.equal(activeIds.has(deletedPostMedia1), false);
    assert.equal(activeIds.has(deletedPostMedia2), false);

    const activeProfNames = collectActiveProfileDirNames(dataDir, store.read(), profilePath);
    assert.equal(activeProfNames.has(path.basename(activeProfileDir).toLowerCase()), true);
    assert.equal(activeProfNames.has(path.basename(deletedProfileDir).toLowerCase()), false);

    // Scan before cleaning
    const scan1 = scanCache({ dataDir, state: store.read(), profilePathFn: profilePath });
    assert.equal(scan1.media.activeFiles, 7);
    assert.equal(scan1.media.orphanFiles, 2);
    assert.equal(scan1.media.orphanBytes, 2048 + 3072);
    assert.equal(scan1.media.otherFiles, 1);
    assert.equal(scan1.profiles.activeDirs, 1);
    assert.equal(scan1.profiles.orphanDirs, 1);
    assert.equal(scan1.profiles.orphanBytes, 4096);
    assert.equal(scan1.profiles.otherDirs, 1);

    // Busy guards refuse cleaning
    assert.throws(() => cleanOrphanedCache({ dataDir, store, profilePathFn: profilePath, scope: 'media', isMediaBusy: () => true }), /正在运行/);
    assert.throws(() => cleanOrphanedCache({ dataDir, store, profilePathFn: profilePath, scope: 'profiles', isBrowserBusy: () => true }), /正在运行/);

    // Clean media ONLY first -> deleted profiles untouched!
    const cleanMediaRes = cleanOrphanedCache({ dataDir, store, profilePathFn: profilePath, scope: 'media' });
    assert.equal(cleanMediaRes.mediaRemovedFiles, 2);
    assert.equal(cleanMediaRes.mediaRemovedIndexRows, 3);
    assert.equal(cleanMediaRes.mediaFreedBytes, 2048 + 3072);
    assert.equal(cleanMediaRes.profilesRemovedDirs, 0);
    assert.equal(fs.existsSync(deletedProfileDir), true);

    // Clean profiles ONLY next -> deleted profile removed, active profile & custom dir untouched!
    const cleanProfRes = cleanOrphanedCache({ dataDir, store, profilePathFn: profilePath, scope: 'profiles' });
    assert.equal(cleanProfRes.profilesRemovedDirs, 1);
    assert.equal(cleanProfRes.profilesFreedBytes, 4096);

    // Verify ALL active files, custom files, active profile dir, and custom dir survived!
    for (const id of [activePostMedia, activePostThumb, activeJobMedia, activeRecordThumb, activeAvatar, activeBgMedia, activeNurtureMedia]) {
      assert.equal(fs.existsSync(path.join(mediaDir, `${id}.jpg`)), true);
    }
    assert.equal(fs.existsSync(path.join(mediaDir, `${deletedPostMedia1}.jpg`)), false);
    assert.equal(fs.existsSync(path.join(mediaDir, `${deletedPostMedia2}.mp4`)), false);
    assert.equal(fs.existsSync(path.join(mediaDir, 'user-custom-note.txt')), true);
    assert.equal(fs.existsSync(path.join(activeProfileDir, 'Default', 'Preferences')), true);
    assert.equal(fs.existsSync(deletedProfileDir), false);
    assert.equal(fs.existsSync(path.join(customDir, 'readme.txt')), true);
    assert.equal(cleanProfRes.after.totals.reclaimableCount, 0);

    store.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('V8.1.56: browser.importCookies injects validated Facebook cookies into isolated account context and marks account verified', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8156-cookie-'));
  try {
    const dataDir = path.join(root, 'data');
    const store = await openStore({ dataDir });
    const domain = createDomain(store);
    const acc = domain.saveEntity('accounts', { name: 'Profile 130 Demo' });

    let addedCookies = [];
    let closedContext = false;
    const mockPage = {
      url: () => 'https://www.facebook.com/',
      isClosed: () => false,
      goto: async () => {},
      bringToFront: async () => {},
      evaluate: async () => ({}),
      locator: () => ({ count: async () => 0, nth: () => ({ isVisible: async () => false }) }),
      getByRole: () => ({ count: async () => 0, nth: () => ({ isVisible: async () => false }) }),
    };
    const mockContext = {
      pages: () => [mockPage],
      newPage: async () => mockPage,
      on: () => {},
      setDefaultTimeout: () => {},
      clearCookies: async () => {},
      addCookies: async list => { addedCookies = list; },
      cookies: async () => addedCookies,
      close: async () => { closedContext = true; },
    };

    const browser = createBrowserService({
      store,
      vault: { getAccount: async () => ({}), redact: v => String(v || '') },
      dataDir,
      launchContext: async () => mockContext,
    });

    const cookieJson = JSON.stringify([
      { name: 'c_user', value: '6155000111222', domain: '.facebook.com', path: '/', secure: true },
      { name: 'xs', value: 'mock_valid_xs_token_abcdef123456', domain: '.facebook.com', path: '/', secure: true, httpOnly: true },
    ]);

    const res = await browser.importCookies(acc.id, cookieJson, { openAfter: false, verify: false });
    assert.equal(res.imported, true);
    assert.equal(res.verified, true);
    assert.equal(res.fbid, '6155000111222');
    assert.equal(res.cookieCount, 2);
    assert.equal(addedCookies.length, 2);
    assert.equal(closedContext, true);

    const updated = store.read().accounts.find(a => a.id === acc.id);
    assert.equal(updated.fbid, '6155000111222');
    assert.equal(updated.status, 'verified');
    assert.ok(updated.sessionImportedAt);

    await browser.close();
    store.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('V8.1.56: preload, main, Settings, Management, and Publishing expose cache manager and Cookie import flows', () => {
  const preload = fs.readFileSync(path.join(__dirname, '..', 'src/main/preload.cjs'), 'utf8');
  const main = fs.readFileSync(path.join(__dirname, '..', 'src/main/main.cjs'), 'utf8');
  const settings = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/Settings.jsx'), 'utf8');
  const mgmt = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/Management.jsx'), 'utf8');
  const pub = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/Publishing.jsx'), 'utf8');

  for (const ch of ['accounts:import-cookies', 'accounts:pick-cookie-file', 'cache:scan', 'cache:open', 'cache:clean']) {
    assert.ok(preload.includes(`'${ch}'`), `preload missing ${ch}`);
    assert.ok(main.includes(`case '${ch}'`), `main missing ${ch}`);
  }
  assert.ok(settings.includes('CacheStorageCard'));
  assert.ok(settings.includes('打开帖文缓存路径'));
  assert.ok(settings.includes('打开浏览器缓存路径'));
  assert.ok(mgmt.includes('accounts:import-cookies'));
  assert.ok(mgmt.includes('App-Bound Encryption'));
  assert.ok(pub.includes('帖文缓存路径'));
});
