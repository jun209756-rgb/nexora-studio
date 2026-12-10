const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../package.json');
const { buildPersistentLaunchOptions, discoverBrowser, createBrowserService } = require('../src/main/browser.cjs');
const { parseImport, templates } = require('../src/main/imports.cjs');
const { Vault } = require('../src/main/vault.cjs');
const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');

function makeFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from('ENC:' + Buffer.from(String(s), 'utf8').toString('base64'), 'utf8'),
    decryptString: b => {
      const s = Buffer.from(b).toString('utf8');
      if (!s.startsWith('ENC:')) throw new Error('bad');
      return Buffer.from(s.slice(4), 'base64').toString('utf8');
    },
  };
}

test('V8.1.61: version is 8.1.61', () => {
  assert.equal(pkg.version, '8.1.61');
});

test('V8.1.61: buildPersistentLaunchOptions uses native viewport and strips automation/mock flags for visible desktop Chrome', () => {
  const vis = buildPersistentLaunchOptions({ wantHeadless: false, chromiumSandbox: true });
  assert.equal(vis.headless, false);
  assert.equal(vis.viewport, null);
  assert.ok(vis.ignoreDefaultArgs.includes('--enable-automation'));
  assert.ok(vis.ignoreDefaultArgs.includes('--enable-unsafe-swiftshader'));
  assert.ok(vis.ignoreDefaultArgs.includes('--use-mock-keychain'));
  assert.ok(vis.ignoreDefaultArgs.includes('--password-store=basic'));
  assert.ok(vis.args.some(a => a.startsWith('--window-size=')));

  const hd = buildPersistentLaunchOptions({ wantHeadless: true, chromiumSandbox: true });
  assert.equal(hd.headless, true);
  assert.deepEqual(hd.viewport, { width: 1280, height: 900 });
  assert.ok(hd.ignoreDefaultArgs.includes('--enable-automation'));
});

test('V8.1.61: spreadsheet account import parses Cookie column into secrets only and auto-backfills Facebook ID', () => {
  assert.ok(templates.accounts.headers.includes('Cookie'));
  const cookieJson = JSON.stringify([
    { name: 'c_user', value: '6157000099999', domain: '.facebook.com', path: '/', secure: true },
    { name: 'xs', value: 'synthetic_sheet_xs_token_123456', domain: '.facebook.com', path: '/', secure: true, httpOnly: true },
  ]);
  const csv = [
    '账号名称\t登录用户名\t登录密码\t二步验证\tFacebook账号ID\tCookie\t用途（可选）\t导入日志',
    `Synthetic Acc\tsynth@example.invalid\tPass123456!\t\t\t${cookieJson}\t发布\t`,
  ].join('\n');

  const parsed = parseImport('accounts', csv);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.rows.length, 1);
  // Raw cookie must NEVER leak into SQLite row object
  assert.equal(Object.hasOwn(parsed.rows[0], 'cookie'), false);
  assert.equal(parsed.rows[0].fbid, '6157000099999');
  assert.equal(parsed.secretFlags[0].hasPassword, true);
  assert.equal(parsed.secretFlags[0].hasCookie, true);
  assert.equal(parsed.accountSecrets.length, 1);
  assert.equal(parsed.accountSecrets[0].cookie, cookieJson);
});

test('V8.1.61: Vault encrypts account cookies and browser auto-injects them on first launch without re-login', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8157-vault-cookie-'));
  try {
    const dataDir = path.join(root, 'data');
    const store = await openStore({ dataDir });
    const domain = createDomain(store);
    const vault = new Vault({ dataDir, safeStorage: makeFakeSafeStorage() });
    const acc = domain.saveEntity('accounts', { name: 'Sheet Cookie Acc' });

    const cookieStr = 'c_user=6157000088888; xs=synthetic_vault_xs_token_987654; datr=abc12345;';
    vault.saveAccount(acc.id, { cookies: cookieStr });
    const st = vault.status();
    assert.equal(st.accounts[acc.id].cookies, true);
    assert.equal(vault.getAccount(acc.id).cookies, cookieStr);

    let injected = [];
    const mockPage = {
      url: () => 'https://www.facebook.com/',
      isClosed: () => false,
      goto: async () => {},
      bringToFront: async () => {},
      evaluate: async () => ({}),
    };
    const mockContext = {
      pages: () => [mockPage],
      newPage: async () => mockPage,
      on: () => {},
      setDefaultTimeout: () => {},
      clearCookies: async () => {},
      addCookies: async list => { injected = list; },
      cookies: async () => injected,
      close: async () => {},
    };

    const browser = createBrowserService({
      store,
      vault,
      dataDir,
      launchContext: async () => mockContext,
    });

    const task = browser.open(acc.id, 'https://www.facebook.com/');
    await browser.waitForTask(task.taskId);

    assert.equal(injected.length, 3);
    assert.equal(injected.find(c => c.name === 'c_user')?.value, '6157000088888');
    const updated = store.read().accounts.find(a => a.id === acc.id);
    assert.equal(updated.fbid, '6157000088888');
    assert.ok(updated.appliedSessionHash);

    await browser.close();
    store.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('V8.1.61: Management UI removes Chrome directory import button, keeps Cookie import, and adds account search inside Cookie modal', () => {
  const mgmt = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/Management.jsx'), 'utf8');
  const forms = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/Forms.jsx'), 'utf8');
  assert.equal(mgmt.includes('从 Chrome 导入'), false);
  assert.equal(mgmt.includes('导入 Chrome'), false);
  assert.ok(mgmt.includes('导入 Cookie（免重登）'));
  assert.ok(mgmt.includes('搜索目标软件账号'));
  assert.ok(forms.includes("'Cookie'"));
  assert.ok(forms.includes('已含 Cookie'));
});
