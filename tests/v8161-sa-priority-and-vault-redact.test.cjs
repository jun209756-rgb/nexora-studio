'use strict';
// V8.1.61 回归测试：
// 1. 同时存在 Service Account 与旧 Google OAuth 令牌时，优先使用 Service Account（并在失败时自动回退 OAuth）；
// 2. 仅 OAuth 报错时明确提示 OAuth 项目，不误报服务账号；
// 3. Vault 脱敏记忆只遮蔽真实秘密（私钥/密钥/Token/密码），绝不误伤 googleapis.com、project_id、blocked 等正常文本。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Vault } = require('../src/main/vault.cjs');
const { GoogleService, importServiceAccountContent } = require('../src/main/google.cjs');

function secureStorageFixture() {
  const key = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'test_encrypted_backend',
    encryptString: value => {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    },
    decryptString: bytes => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8');
    },
  };
}

function vaultFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8161-vault-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new Vault({ dataDir: dir, safeStorage: secureStorageFixture() });
}

function makeSyntheticSA(projectId = 'synthetic-sa-proj-1') {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return {
    type: 'service_account',
    project_id: projectId,
    private_key_id: 'synth-private-key-id-9876543210',
    private_key: pem,
    client_email: `bot@${projectId}.iam.gserviceaccount.com`,
    client_id: '100000000000000000001',
    auth_uri: 'https://accounts.google.com/o/oauth2/auth',
    token_uri: 'https://oauth2.googleapis.com/token',
    universe_domain: 'googleapis.com',
  };
}

test('V8.1.61 版本号与界面双凭据提示、一键启用 API 按钮均已就位', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.61');
  const settings = fs.readFileSync(path.join(__dirname, '../src/renderer/Settings.jsx'), 'utf8');
  assert.match(settings, /优先使用 Service Account/);
  assert.match(settings, /当前优先/);
  const forms = fs.readFileSync(path.join(__dirname, '../src/renderer/Forms.jsx'), 'utf8');
  assert.match(forms, /一键打开 Google Cloud 启用 API/);
});

test('同时配置 Service Account 与旧 OAuth 时：读取表格、回写日志与下载网盘均优先使用 Service Account', async t => {
  const vault = vaultFixture(t);
  const sa = makeSyntheticSA('synthetic-sa-proj-1');
  importServiceAccountContent(vault, { content: JSON.stringify(sa), fileName: 'synth-sa.json' });
  vault.saveKeys({
    googleOAuthToken: JSON.stringify({
      access_token: 'ya29.stale-oauth-token-from-disabled-proj',
      refresh_token: '1//stale-refresh-token',
      token_type: 'Bearer',
      expiry_date: Date.now() + 3600 * 1000,
    }),
  });

  const seenAuthHeaders = [];
  const fakeJsonRequest = async (url, opts = {}) => {
    const href = String(url);
    if (href.includes('oauth2.googleapis.com/token')) {
      return { access_token: 'ya29.fresh-sa-token-ok', expires_in: 3600 };
    }
    const auth = opts?.headers?.Authorization || '';
    seenAuthHeaders.push(auth);
    if (auth.includes('stale-oauth-token')) {
      const err = Error('远程服务返回 HTTP 403：Google Sheets API has not been used in project 999888777666 before or it is disabled.');
      err.status = 403;
      err.bodyText = err.message;
      throw err;
    }
    if (href.includes('fields=sheets')) {
      return { sheets: [{ properties: { sheetId: 0, title: 'Posts' } }] };
    }
    if (href.includes('/values/')) {
      if (href.includes('1%3A1')) return { values: [['帖文ID', '外文引导语', '导入日志']] };
      return { values: [['帖文ID', '外文引导语', '导入日志'], ['P001', 'Hello synthetic', '']] };
    }
    if (href.includes('values:batchUpdate')) {
      return { totalUpdatedCells: 1 };
    }
    if (href.includes('drive/v3/files/')) {
      return { id: 'file_synth_1', name: 'demo.jpg', mimeType: 'image/jpeg', capabilities: { canDownload: true } };
    }
    throw Error('unexpected jsonRequest url: ' + href);
  };
  const fakeFetchSafe = async (url, opts = {}) => {
    const auth = opts?.headers?.Authorization || '';
    seenAuthHeaders.push(auth);
    assert.equal(auth, 'Bearer ya29.fresh-sa-token-ok');
    return {
      bytes: Buffer.from('fake-jpeg-bytes'),
      headers: new Headers({ 'content-type': 'image/jpeg' }),
    };
  };

  const google = new GoogleService(vault, { jsonRequest: fakeJsonRequest, fetchSafe: fakeFetchSafe });
  const sheetUrl = 'https://docs.google.com/spreadsheets/d/1SyntheticSheetIdForTest0001/edit?gid=0#gid=0';

  const readRes = await google.sheetCSVWithMeta(sheetUrl);
  assert.equal(readRes.via, 'sheets-api');
  assert.equal(readRes.authSource, 'service_account');
  assert.match(readRes.text, /Hello synthetic/);

  const writeRes = await google.writeImportLog(sheetUrl, {
    headers: ['帖文ID', '外文引导语', '导入日志'],
    entries: [{ row: 2, message: '✅ 新增成功' }],
  });
  assert.equal(writeRes.ok, true);
  assert.equal(writeRes.authSource, 'service_account');

  const dlRes = await google.download('https://drive.google.com/file/d/1SyntheticDriveFile000001/view');
  assert.equal(dlRes.name, 'demo.jpg');
  assert.equal(dlRes.thumbnailToken, 'ya29.fresh-sa-token-ok');

  assert.ok(seenAuthHeaders.length >= 5);
  assert.equal(seenAuthHeaders.some(h => h.includes('stale-oauth-token')), false);
});

test('Service Account 缺权限（403）且已保存有效 OAuth 时：自动回退使用 OAuth 成功读写', async t => {
  const vault = vaultFixture(t);
  const sa = makeSyntheticSA('synthetic-sa-no-perm');
  importServiceAccountContent(vault, { content: JSON.stringify(sa), fileName: 'sa-no-perm.json' });
  vault.saveKeys({
    googleOAuthToken: JSON.stringify({
      access_token: 'ya29.working-oauth-fallback',
      expiry_date: Date.now() + 3600 * 1000,
    }),
  });

  const fakeJsonRequest = async (url, opts = {}) => {
    const href = String(url);
    if (href.includes('oauth2.googleapis.com/token')) {
      return { access_token: 'ya29.sa-no-access', expires_in: 3600 };
    }
    const auth = opts?.headers?.Authorization || '';
    if (auth.includes('sa-no-access')) {
      const err = Error('远程服务返回 HTTP 403：The caller does not have permission (PERMISSION_DENIED)');
      err.status = 403;
      throw err;
    }
    if (href.includes('fields=sheets')) return { sheets: [{ properties: { sheetId: 0, title: 'Sheet1' } }] };
    if (href.includes('1%3A1')) return { values: [['账号名称', '导入日志']] };
    if (href.includes('/values/')) return { values: [['账号名称', '导入日志'], ['AccFallback', '']] };
    if (href.includes('values:batchUpdate')) return { totalUpdatedCells: 1 };
    throw Error('unexpected url: ' + href);
  };

  const google = new GoogleService(vault, { jsonRequest: fakeJsonRequest });
  const sheetUrl = 'https://docs.google.com/spreadsheets/d/1SyntheticFallbackSheet002/edit?gid=0';

  const readRes = await google.sheetCSVWithMeta(sheetUrl);
  assert.equal(readRes.via, 'sheets-api');
  assert.equal(readRes.authSource, 'oauth');
  assert.match(readRes.text, /AccFallback/);

  const writeRes = await google.writeImportLog(sheetUrl, {
    headers: ['账号名称', '导入日志'],
    entries: [{ row: 2, message: '✅ 新增成功' }],
  });
  assert.equal(writeRes.ok, true);
  assert.equal(writeRes.authSource, 'oauth');
});

test('仅配置 OAuth 且 API 未启用时：错误提示明确指出是 Google OAuth 项目，不误指服务账号', async t => {
  const vault = vaultFixture(t);
  vault.saveKeys({
    googleOAuthToken: JSON.stringify({
      access_token: 'ya29.oauth-only-disabled',
      expiry_date: Date.now() + 3600 * 1000,
    }),
  });
  const fakeJsonRequest = async () => {
    const err = Error('远程服务返回 HTTP 403：Google Sheets API has not been used in project 999888777666 before or it is disabled. https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=999888777666');
    err.status = 403;
    err.bodyText = err.message;
    throw err;
  };
  const fakeFetchSafe = async () => ({
    bytes: Buffer.from('<!doctype html><html>login required</html>'),
    headers: new Headers({ 'content-type': 'text/html' }),
  });
  const google = new GoogleService(vault, { jsonRequest: fakeJsonRequest, fetchSafe: fakeFetchSafe });
  const sheetUrl = 'https://docs.google.com/spreadsheets/d/1SyntheticPrivateSheet003/edit?gid=0';

  await assert.rejects(
    google.sheetCSVWithMeta(sheetUrl),
    err => {
      assert.equal(err.code, 'GOOGLE_API_DISABLED');
      assert.match(err.message, /Google OAuth 授权所属项目/);
      assert.match(err.message, /999888777666/);
      assert.doesNotMatch(err.message, /服务账号所属项目/);
      assert.match(err.message, /https:\/\/console\.cloud\.google\.com\/apis\/library\/sheets\.googleapis\.com\?project=999888777666/);
      return true;
    },
  );
});

test('Vault 脱敏：真实私钥/Token 全部隐藏，但 googleapis.com、project_id 与 blocked 等公共字段绝不被破坏', t => {
  const vault = vaultFixture(t);
  const sa = makeSyntheticSA('synthetic-proj-alpha');
  importServiceAccountContent(vault, { content: JSON.stringify(sa), fileName: 'alpha.json' });
  vault.saveKeys({
    googleOAuthToken: JSON.stringify({
      access_token: 'ya29.synth-access-secret-777',
      refresh_token: '1//synth-refresh-secret-888',
      client_secret: 'GOCSPX-synth-client-secret-999',
      token_type: 'Bearer',
      scope: 'https://www.googleapis.com/auth/drive',
      expiry_date: Date.now() + 3600 * 1000,
    }),
    gemini: ['AIzaSySyntheticKeyTestValue1234567890'],
  });
  vault.markGeminiKey('AIzaSySyntheticKeyTestValue1234567890', 'blocked', { reason: 'geo blocked' });

  // 1. 正常 URL、项目 ID 和日志键名绝不被改成 [已隐藏]
  const sampleError = '服务账号所属项目「synthetic-proj-alpha」尚未启用 Google Sheets API。启用地址：https://console.cloud.google.com/apis/library/sheets.googleapis.com?project=synthetic-proj-alpha';
  assert.equal(vault.redact(sampleError), sampleError);
  const schedulerSummary = '{"blockedPage":0,"blockedInterval":1,"status":"blocked"}';
  assert.equal(vault.redact(schedulerSummary), schedulerSummary);

  // 2. 真正的秘密值必须 100% 被隐藏
  const leakLine = `kid=${sa.private_key_id} tok=ya29.synth-access-secret-777 ref=1//synth-refresh-secret-888 cs=GOCSPX-synth-client-secret-999 pem=${sa.private_key}`;
  const cleaned = vault.redact(leakLine);
  assert.equal(cleaned.includes(sa.private_key_id), false);
  assert.equal(cleaned.includes('ya29.synth-access-secret-777'), false);
  assert.equal(cleaned.includes('1//synth-refresh-secret-888'), false);
  assert.equal(cleaned.includes('GOCSPX-synth-client-secret-999'), false);
  assert.equal(cleaned.includes('BEGIN PRIVATE KEY'), false);
});
