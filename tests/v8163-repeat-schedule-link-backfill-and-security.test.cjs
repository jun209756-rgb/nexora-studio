'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { openStore } = require('../src/main/store.cjs');
const { createDomain, normalizeLegacyState } = require('../src/main/domain.cjs');
const { postIdentity } = require('../src/main/browser-selectors.cjs');
const { Vault } = require('../src/main/vault.cjs');
const { redactText } = require('../src/main/logger.cjs');
const { locateTargetWithAI } = require('../src/main/browser-ai-vision.cjs');
const { importChromeProfileToAccount } = require('../src/main/chrome-profiles.cjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('V8.1.63: package version and UI controls for quantity stepper, single/batch re-enable, manual backfill, and staged cookie import', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.63');

  const publishingJsx = fs.readFileSync(path.join(ROOT, 'src/renderer/Publishing.jsx'), 'utf8');
  assert.ok(publishingJsx.includes('target-qty-stepper'), 'Publishing.jsx should render quantity stepper controls');
  assert.ok(publishingJsx.includes('target-reenable-btn'), 'Publishing.jsx should render single-row re-enable button');
  assert.ok(publishingJsx.includes('批量启用'), 'Publishing.jsx should render batch re-enable toolbar');
  assert.ok(publishingJsx.includes('allowRepeat'), 'Publishing.jsx should forward allowRepeat on repeat/re-enabled schedules');

  const formsJsx = fs.readFileSync(path.join(ROOT, 'src/renderer/Forms.jsx'), 'utf8');
  assert.ok(formsJsx.includes('manual:true') || formsJsx.includes('manual: true'), 'RecordEditor should pass manual: true on records:save');

  const mgmtJsx = fs.readFileSync(path.join(ROOT, 'src/renderer/Management.jsx'), 'utf8');
  assert.ok(mgmtJsx.includes('cookieToken'), 'CookieImportModal should stage picked cookie files by token instead of raw text');

  const mainCjs = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  assert.ok(mainCjs.includes('stagedCookieFiles'), 'main.cjs should hold stagedCookieFiles in main process memory');
  assert.ok(!mainCjs.includes('devTools:!app.isPackaged||smoke'), 'main.cjs should not enable devTools in packaged smoke mode');
});

test('V8.1.63 Part A: allowRepeat creates multiple jobs for the same @page or group position while default still blocks duplicates', async () => {
  const dir = makeTempDir('nexora-v8163-repeat-');
  const store = await openStore({ dataDir: dir });
  try {
    const domain = createDomain(store);
    domain.saveEntity('accounts', { id: 'acc_1', name: 'Test Account 1', status: 'verified' });
    domain.saveEntity('pages', { id: '100000000001001', name: 'Sample Page A', url: 'https://www.facebook.com/100000000001001' });
    domain.saveEntity('groups', { id: '200000000002001', name: 'Sample Group A', url: 'https://www.facebook.com/groups/200000000002001/' });
    domain.setBindings('100000000001001', ['acc_1']);
    domain.setPool('100000000001001', ['200000000002001']);
    const post = domain.saveEntity('posts', { foreign: 'Sample repeat caption', zh: '重复排帖测试' });

    const t1 = new Date(Date.now() + 3600_000).toISOString();
    const t2 = new Date(Date.now() + 7200_000).toISOString();
    const t3 = new Date(Date.now() + 10800_000).toISOString();
    const t4 = new Date(Date.now() + 14400_000).toISOString();

    // Default (allowRepeat omitted) creates first @page job and rejects second @page job for same post.
    const first = domain.createJobs({
      entries: [{ post: post.id, page: '100000000001001', target: '@page', account: 'acc_1' }],
      startAt: t1,
      intervalMinutes: 15,
    });
    assert.equal(first.length, 1);
    assert.throws(() => {
      domain.createJobs({
        entries: [{ post: post.id, page: '100000000001001', target: '@page', account: 'acc_1' }],
        startAt: t2,
        intervalMinutes: 15,
      });
    }, /同一位置|重复|已经排帖或发布/);

    // Explicit allowRepeat: true creates a second @page job and two group jobs cleanly.
    const repeated = domain.createJobs({
      entries: [
        { post: post.id, page: '100000000001001', target: '@page', account: 'acc_1', allowRepeat: true },
        { post: post.id, page: '100000000001001', target: '200000000002001', account: 'acc_1', allowRepeat: true },
        { post: post.id, page: '100000000001001', target: '200000000002001', account: 'acc_1', allowRepeat: true },
      ],
      startAt: t2,
      intervalMinutes: 15,
    });
    assert.equal(repeated.length, 3);
    assert.equal(repeated.every(j => j.allowRepeat === true), true);

    // Backfilling distinct links on both @page jobs succeeds and creates 2 separate records.
    const rec1 = domain.saveRecord({
      jobId: first[0].id,
      page: '100000000001001',
      post: post.id,
      target: '@page',
      link: 'https://www.facebook.com/reel/111111111111111/',
      manual: true,
    });
    const rec2 = domain.saveRecord({
      jobId: repeated[0].id,
      page: '100000000001001',
      post: post.id,
      target: '@page',
      link: 'https://www.facebook.com/reel/222222222222222/',
      manual: true,
    });
    assert.notEqual(rec1.id, rec2.id);
    assert.equal(store.read().records.length, 2);

    // Reusing the exact same canonical Facebook URL on a third @page job MUST STILL fail.
    const [thirdPageJob] = domain.createJobs({
      entries: [{ post: post.id, page: '100000000001001', target: '@page', account: 'acc_1', allowRepeat: true }],
      startAt: t4,
      intervalMinutes: 15,
    });
    assert.throws(() => {
      domain.saveRecord({
        jobId: thirdPageJob.id,
        page: '100000000001001',
        post: post.id,
        target: '@page',
        link: 'https://www.facebook.com/reel/111111111111111/',
        manual: true,
      });
    }, /已登记/);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V8.1.63 Part B: manual link backfill handles vanity group slugs, http upgrade, zero-width chars, and slugged video URLs', async () => {
  // Selector identity check for /<page>/videos/<slug>/<numericId>/
  const vid = postIdentity('https://www.facebook.com/SamplePage/videos/sample-video-slug/987654321012345/');
  assert.equal(vid.type, 'video');
  assert.equal(vid.id, '987654321012345');

  const dir = makeTempDir('nexora-v8163-backfill-');
  const store = await openStore({ dataDir: dir });
  try {
    const domain = createDomain(store);
    domain.saveEntity('accounts', { id: 'acc_1', name: 'Backfill Account', status: 'verified' });
    domain.saveEntity('pages', { id: '100000000001002', name: 'Backfill Page', url: 'https://www.facebook.com/100000000001002' });
    domain.saveEntity('groups', { id: '200000000002010', name: 'Numeric Group Only', url: 'https://www.facebook.com/groups/200000000002010/' });
    domain.saveEntity('groups', { id: '200000000002020', name: 'Other Group With Slug', slug: 'other-group-slug', url: 'https://www.facebook.com/groups/other-group-slug/' });
    domain.setBindings('100000000001002', ['acc_1']);
    domain.setPool('100000000001002', ['200000000002010', '200000000002020']);
    const post = domain.saveEntity('posts', { foreign: 'Backfill test post' });

    const t1 = new Date(Date.now() + 3600_000).toISOString();
    const [groupJob, pageJob] = domain.createJobs({
      entries: [
        { post: post.id, page: '100000000001002', target: '200000000002010', account: 'acc_1' },
        { post: post.id, page: '100000000001002', target: '@page', account: 'acc_1' },
      ],
      startAt: t1,
      intervalMinutes: 15,
    });

    // Manual backfill with vanity slug URL for a numeric-ID group succeeds AND auto-learns the slug.
    const savedGroupRec = domain.saveRecord({
      jobId: groupJob.id,
      page: '100000000001002',
      post: post.id,
      target: '200000000002010',
      link: '\u200Bhttp://www.facebook.com/groups/vanity-kitchen-club/posts/555666777888999/\uFEFF',
      manual: true,
    });
    assert.equal(savedGroupRec.link, 'https://www.facebook.com/groups/vanity-kitchen-club/posts/555666777888999/');
    const learnedGroup = store.read().groups.find(g => g.id === '200000000002010');
    assert.equal(learnedGroup.slug, 'vanity-kitchen-club');

    // Manual backfill pointing to a DIFFERENT group's known slug MUST be rejected.
    const [groupJob2] = domain.createJobs({
      entries: [{ post: post.id, page: '100000000001002', target: '200000000002010', account: 'acc_1', allowRepeat: true }],
      startAt: t1,
      intervalMinutes: 15,
    });
    assert.throws(() => {
      domain.saveRecord({
        jobId: groupJob2.id,
        page: '100000000001002',
        post: post.id,
        target: '200000000002010',
        link: 'https://www.facebook.com/groups/other-group-slug/posts/999888777666555/',
        manual: true,
      });
    }, /此链接属于其他小组/);

    // Manual backfill for @page Reels URL with http:// auto-upgrades to https://.
    const savedReelRec = domain.saveRecord({
      jobId: pageJob.id,
      page: '100000000001002',
      post: post.id,
      target: '@page',
      link: 'http://www.facebook.com/reel/444555666777888/',
      manual: true,
    });
    assert.equal(savedReelRec.link, 'https://www.facebook.com/reel/444555666777888/');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V8.1.63 Part C: security regressions (backup import sanitization, AI vision sensitive page block, cookie redaction, Chrome profile minimal copy)', async () => {
  // 1. normalizeLegacyState resets updateRepo, openAtLogin, and browserPath on backup import.
  const normalized = normalizeLegacyState({
    settings: {
      updateRepo: 'attacker/evil-releases',
      openAtLogin: true,
      browserPath: 'C:\\evil\\chrome.exe',
    },
  });
  assert.equal(normalized.settings.updateRepo, '');
  assert.equal(normalized.settings.openAtLogin, false);
  assert.equal(normalized.settings.browserPath, '');

  // 2. locateTargetWithAI blocks ALL sensitive pages (including restricted settings/billing/messages) before calling AI API.
  let aiCalled = false;
  const fakePage = {
    url: () => 'https://www.facebook.com/settings/security',
    evaluate: async () => ({ hasPassword: false, text: 'Security and login' }),
    screenshot: async () => Buffer.from('fake'),
  };
  const fakeAi = {
    hasAssistKey: () => true,
    locateUIElement: async () => { aiCalled = true; return { ok: true, id: 1 }; },
  };
  const loc = await locateTargetWithAI(fakePage, fakeAi, {
    goal: 'click button',
    settings: { aiVisionSendScreenshot: true, aiVisionBlockSensitivePages: true },
  });
  assert.equal(loc.ok, false);
  assert.equal(loc.reason, 'sensitive-page-blocked');
  assert.equal(aiCalled, false, 'AI API must not be invoked on sensitive pages');

  // 3. Vault & logger redact long >1024B cookie strings and standalone xs=/c_user= tokens.
  const vaultDir = makeTempDir('nexora-v8163-vault-');
  try {
    const vault = new Vault({ dataDir: vaultDir });
    const syntheticXs = '31%3AsyntheticTokenValueForAuditTest987654321%3A2%3A1799999999';
    const syntheticCUser = '615000000099999';
    const padding = 'x'.repeat(1200);
    const longCookieHeader = `c_user=${syntheticCUser}; xs=${syntheticXs}; datr=syntheticDatrToken12345; extra=${padding}`;
    vault.remember({ accounts: { acc_1: { cookies: longCookieHeader } } });

    const redactedFromVault = vault.redact(`leaked value ${syntheticXs} and xs=otherSecretVal12345 c_user=615111222333444`);
    assert.ok(!redactedFromVault.includes(syntheticXs), 'Vault.redact should mask parsed cookie value even from >1024B cookie payload');
    assert.ok(!redactedFromVault.includes('otherSecretVal12345'), 'Vault.redact should mask standalone xs= tokens');
    assert.ok(!redactedFromVault.includes('615111222333444'), 'Vault.redact should mask standalone c_user= tokens');

    const redactedFromLogger = redactText('debug xs=sampleLoggerSecret999; c_user=615888777666555; datr=sampleDatrToken888');
    assert.ok(!redactedFromLogger.includes('sampleLoggerSecret999'));
    assert.ok(!redactedFromLogger.includes('615888777666555'));
    assert.ok(!redactedFromLogger.includes('sampleDatrToken888'));
  } finally {
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }

  // 4. importChromeProfileToAccount skips Login Data, Web Data, Bookmarks while copying Network/Cookies.
  const srcRoot = makeTempDir('nexora-v8163-chrome-src-');
  const dstRoot = makeTempDir('nexora-v8163-chrome-dst-');
  try {
    fs.writeFileSync(path.join(srcRoot, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Synthetic Profile' } } } }));
    const srcProfile = path.join(srcRoot, 'Default');
    fs.mkdirSync(path.join(srcProfile, 'Network'), { recursive: true });
    fs.writeFileSync(path.join(srcProfile, 'Network', 'Cookies'), 'synthetic-cookies');
    fs.writeFileSync(path.join(srcProfile, 'Login Data'), 'must-not-copy-passwords');
    fs.writeFileSync(path.join(srcProfile, 'Web Data'), 'must-not-copy-autofill');
    fs.writeFileSync(path.join(srcProfile, 'Bookmarks'), 'must-not-copy-bookmarks');

    importChromeProfileToAccount({
      sourceUserDataDir: srcRoot,
      profileDirName: 'Default',
      targetProfileDir: dstRoot,
    });

    assert.ok(fs.existsSync(path.join(dstRoot, 'Default', 'Network', 'Cookies')), 'Network/Cookies should be copied');
    assert.ok(!fs.existsSync(path.join(dstRoot, 'Default', 'Login Data')), 'Login Data must NOT be copied');
    assert.ok(!fs.existsSync(path.join(dstRoot, 'Default', 'Web Data')), 'Web Data must NOT be copied');
    assert.ok(!fs.existsSync(path.join(dstRoot, 'Default', 'Bookmarks')), 'Bookmarks must NOT be copied');
  } finally {
    fs.rmSync(srcRoot, { recursive: true, force: true });
    fs.rmSync(dstRoot, { recursive: true, force: true });
  }
});
