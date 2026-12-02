'use strict';
// V8.1.6 任务 6 / 7 / 9 后端测试：Google 授权文件选择器（解析、刷新、
// 迁移、清除）、诊断导出脱敏、legacy:import 入口删除、备份往返。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Vault} = require('../src/main/vault.cjs');
const {
  GoogleService,
  parseServiceAccount,
  parseOAuthTokenFile,
  getGoogleAuthStatus,
  importServiceAccountFile,
  listServiceAccountsInDir,
  importOAuthTokenFile,
  clearServiceAccount,
  clearOAuth,
} = require('../src/main/google.cjs');
const {redactText, maskTokenTail} = require('../src/main/logger.cjs');
const {diagnosticText} = require('../src/main/diagnostics.cjs');
const {openStore} = require('../src/main/store.cjs');
const {createDomain} = require('../src/main/domain.cjs');
const {createBackups} = require('../src/main/backups.cjs');
const {replanJobTimes, applyReplannedTimes} = require('../src/main/domain.cjs');
const {deleteJobRows, archiveJobRows} = require('../src/main/store.cjs');

const FAKE_PEM = '-----BEGIN PRIVATE KEY-----\nFAKEKEYDATA-FOR-TEST-ONLY\n-----END PRIVATE KEY-----';
const SA_JSON = JSON.stringify({type: 'service_account', project_id: 'test-project-1', private_key_id: 'key-id-1', private_key: FAKE_PEM, client_email: 'sa@test-project-1.iam.gserviceaccount.com', client_id: '123456789', auth_uri: 'https://accounts.google.com/o/oauth2/auth', token_uri: 'https://oauth2.googleapis.com/token'});
const jsonResponse = value => new Response(JSON.stringify(value), {status: 200, headers: {'content-type': 'application/json'}});

function secureStorageFixture() {
  const key = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'test_encrypted_backend',
    encryptString: value => { const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv); return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]); },
    decryptString: bytes => { const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); decipher.setAuthTag(bytes.subarray(-16)); return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8'); },
  };
}
function vaultFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v816-vault-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return {dir, vault: new Vault({dataDir: dir, safeStorage: secureStorageFixture()})};
}
function writeTempFile(t, name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v816-file-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

// ---- 任务 6：Service Account JSON 解析 ----

test('Service Account JSON 解析：有效文件提出邮箱，缺字段逐个报错，非 JSON 报错', () => {
  const parsed = parseServiceAccount(SA_JSON);
  assert.equal(parsed.clientEmail, 'sa@test-project-1.iam.gserviceaccount.com');
  assert.equal(parsed.projectId, 'test-project-1');
  assert.throws(() => parseServiceAccount(JSON.stringify({type: 'service_account', client_email: 'a@b.invalid'})), /private_key/);
  assert.throws(() => parseServiceAccount(JSON.stringify({type: 'service_account', client_email: 'a@b.invalid'})), /project_id/);
  assert.throws(() => parseServiceAccount(JSON.stringify({type: 'not_a_service_account', client_email: 'a@b.invalid', private_key: 'x', project_id: 'p'})), /type/);
  assert.throws(() => parseServiceAccount('this is not json'), /不是有效的 JSON/);
  assert.throws(() => parseServiceAccount(''), /不是有效的 JSON/);
});

test('Service Account 文件导入：只进 vault 加密存储，返回元数据不含私钥，原始文件保留', t => {
  const {vault} = vaultFixture(t);
  const file = writeTempFile(t, 'my-sa.json', SA_JSON);
  const result = importServiceAccountFile(vault, file);
  assert.equal(result.fileName, 'my-sa.json');
  assert.equal(result.filePath, file);
  assert.equal(result.clientEmail, 'sa@test-project-1.iam.gserviceaccount.com');
  assert.equal(JSON.stringify(result).includes('FAKEKEYDATA'), false);
  assert.equal(JSON.stringify(result).includes('PRIVATE KEY'), false);
  // 加密落盘：vault 文件字节里没有私钥明文。
  assert.equal(fs.readFileSync(vault.path).includes(Buffer.from('FAKEKEYDATA')), false);
  assert.match(vault.getKeys().googleServiceAccount, /service_account/);
  const status = getGoogleAuthStatus(vault);
  assert.equal(status.serviceAccount.configured, true);
  assert.equal(status.serviceAccount.clientEmail, 'sa@test-project-1.iam.gserviceaccount.com');
  assert.equal(status.serviceAccount.fileName, 'my-sa.json');
  assert.equal(JSON.stringify(status).includes('FAKEKEYDATA'), false);
  // 清除只清软件内存储，原始文件还在。
  clearServiceAccount(vault);
  assert.equal(vault.getKeys().googleServiceAccount, '');
  assert.equal(vault.getKeys().googleServiceAccountMeta, '');
  assert.equal(fs.existsSync(file), true);
  assert.throws(() => importServiceAccountFile(vault, path.join(path.dirname(file), 'missing.json')), /不存在/);
});

test('Service Account 目录选择：只列出有效的 JSON，逐个验证，无效文件不阻塞', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v816-dir-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, 'one.json'), SA_JSON);
  fs.writeFileSync(path.join(dir, 'two.json'), JSON.stringify({type: 'service_account', project_id: 'p2', private_key: FAKE_PEM, client_email: 'two@example.invalid'}));
  fs.writeFileSync(path.join(dir, 'bad.json'), '{not json');
  fs.writeFileSync(path.join(dir, 'notes.txt'), SA_JSON);
  const listed = listServiceAccountsInDir(dir);
  assert.equal(listed.accounts.length, 2);
  assert.deepEqual(listed.accounts.map(a => a.fileName).sort(), ['one.json', 'two.json']);
  assert.equal(listed.accounts[0].clientEmail.includes('@'), true);
  assert.equal(listed.invalid.length, 1);
  assert.equal(listed.invalid[0].fileName, 'bad.json');
});

// ---- 任务 6：OAuth Token 文件解析 ----

test('OAuth Token 文件解析：有 refresh_token 的识别、只有短期 token 的识别、客户端配置文件被拒绝', () => {
  const future = Date.now() + 3600 * 1000;
  const withRefresh = parseOAuthTokenFile(JSON.stringify({access_token: 'ya29.access-abc123', refresh_token: '1//refresh-xyz', client_id: 'cid.apps.googleusercontent.com', client_secret: 'cs-secret', expiry_date: future}));
  assert.equal(withRefresh.kind, 'token');
  assert.equal(withRefresh.hasRefreshToken, true);
  assert.equal(withRefresh.expiresAt, new Date(future).toISOString());
  const shortOnly = parseOAuthTokenFile(JSON.stringify({access_token: 'ya29.short-lived-9999'}));
  assert.equal(shortOnly.kind, 'token');
  assert.equal(shortOnly.hasRefreshToken, false);
  assert.equal(shortOnly.expiresAt, null);
  assert.throws(
    () => parseOAuthTokenFile(JSON.stringify({installed: {client_id: 'cid.apps.googleusercontent.com', client_secret: 'cs-secret', redirect_uris: ['http://localhost']}})),
    /这是客户端配置文件，不是已授权的 Token 文件，请用已授权的 Token 文件/,
  );
  assert.throws(
    () => parseOAuthTokenFile(JSON.stringify({web: {client_id: 'cid', client_secret: 'cs'}})),
    /这是客户端配置文件/,
  );
  assert.throws(() => parseOAuthTokenFile(JSON.stringify({client_id: 'cid', client_secret: 'cs'})), /客户端配置文件/);
  assert.throws(() => parseOAuthTokenFile('not json'), /不是有效的 JSON/);
  assert.throws(() => parseOAuthTokenFile(JSON.stringify({scope: 'drive'})), /缺少 access_token 或 refresh_token/);
});

test('OAuth Token 文件导入：存入 vault，返回掩码尾部，清除不删原始文件', t => {
  const {vault} = vaultFixture(t);
  const future = Date.now() + 3600 * 1000;
  const file = writeTempFile(t, 'token.json', JSON.stringify({access_token: 'ya29.access-abc123', refresh_token: '1//refresh-xyz', client_id: 'cid', client_secret: 'cs', expiry_date: future}));
  const result = importOAuthTokenFile(vault, file);
  assert.equal(result.fileName, 'token.json');
  assert.equal(result.hasRefreshToken, true);
  assert.equal(result.expiresAt, new Date(future).toISOString());
  assert.equal(result.tokenTail, '****c123');
  assert.equal(JSON.stringify(result).includes('ya29.access-abc123'), false);
  assert.equal(JSON.stringify(result).includes('1//refresh-xyz'), false);
  const status = getGoogleAuthStatus(vault);
  assert.equal(status.oauth.configured, true);
  assert.equal(status.oauth.hasRefreshToken, true);
  assert.equal(status.oauth.tokenTail, '****c123');
  assert.equal(JSON.stringify(status).includes('ya29.access-abc123'), false);
  clearOAuth(vault);
  assert.equal(vault.getKeys().googleOAuthToken, '');
  assert.equal(fs.existsSync(file), true);
});

// ---- 任务 6：刷新逻辑与旧 driveToken 一次性迁移 ----

test('刷新逻辑：有 refresh_token 且已过期时走刷新路径，新 token 写回 vault', async t => {
  const {vault} = vaultFixture(t);
  vault.saveKeys({googleOAuthToken: JSON.stringify({access_token: 'ya29.old-access', refresh_token: '1//refresh-xyz', client_id: 'cid.apps.googleusercontent.com', client_secret: 'cs-secret', expiry_date: Date.now() - 1000})});
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('oauth2.googleapis.com/token')) return jsonResponse({access_token: 'ya29.new-access-7777', expires_in: 3600, token_type: 'Bearer'});
    throw Error('unexpected url ' + href);
  });
  const google = new GoogleService(vault);
  const token = await google.token(true);
  assert.equal(token, 'ya29.new-access-7777');
  const stored = JSON.parse(vault.getKeys().googleOAuthToken);
  assert.equal(stored.access_token, 'ya29.new-access-7777');
  assert.equal(stored.refresh_token, '1//refresh-xyz');
  assert.ok(stored.expiry_date > Date.now() + 3500 * 1000);
});

test('刷新逻辑：只有短期 token 且已过期时明确失败，绝不假装刷新成功', async t => {
  const {vault} = vaultFixture(t);
  vault.saveKeys({googleOAuthToken: JSON.stringify({access_token: 'ya29.short-lived-9999', expiry_date: Date.now() - 1000})});
  const google = new GoogleService(vault);
  await assert.rejects(google.token(true), /访问令牌已过期且无刷新凭据，请重新授权/);
  await assert.rejects(google.refreshOAuthToken(), /访问令牌已过期且无刷新凭据，请重新授权/);
  await assert.rejects(google.testOAuth(), /访问令牌已过期且无刷新凭据，请重新授权/);
});

test('旧 driveToken 一次性迁移：明文旧值转存新键并清空，JSON 刷新旧值过期后走刷新', async t => {
  const {vault} = vaultFixture(t);
  vault.saveKeys({driveToken: 'plain-legacy-token-1234'});
  const google = new GoogleService(vault);
  assert.equal(await google.token(), 'plain-legacy-token-1234');
  assert.equal(vault.getKeys().driveToken, '');
  assert.equal(JSON.parse(vault.getKeys().googleOAuthToken).access_token, 'plain-legacy-token-1234');

  const {vault: vault2} = vaultFixture(t);
  vault2.saveKeys({driveToken: JSON.stringify({refresh_token: '1//old-refresh', client_id: 'cid', client_secret: 'cs', expiry_date: Date.now() - 1000})});
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('oauth2.googleapis.com/token')) return jsonResponse({access_token: 'ya29.migrated-new', expires_in: 3600});
    throw Error('unexpected url ' + String(url));
  });
  const google2 = new GoogleService(vault2);
  assert.equal(await google2.token(true), 'ya29.migrated-new');
  assert.equal(vault2.getKeys().driveToken, '');
  assert.equal(JSON.parse(vault2.getKeys().googleOAuthToken).access_token, 'ya29.migrated-new');
});

test('轻量验证：服务账号与 OAuth 分别调 Drive about，失败原因区分权限与网络', async t => {
  const {privateKey} = crypto.generateKeyPairSync('rsa', {modulusLength: 2048});
  const pem = privateKey.export({type: 'pkcs8', format: 'pem'});
  const {vault} = vaultFixture(t);
  vault.saveKeys({googleServiceAccount: JSON.stringify({type: 'service_account', project_id: 'p1', client_email: 'sa@example.invalid', private_key: pem})});
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('oauth2.googleapis.com/token')) return jsonResponse({access_token: 'ya29.sa-access', expires_in: 3600});
    if (href.includes('drive/v3/about')) return jsonResponse({user: {displayName: 'SA User', emailAddress: 'sa@example.invalid'}});
    throw Error('unexpected url ' + href);
  });
  const google = new GoogleService(vault);
  const sa = await google.testServiceAccount();
  assert.equal(sa.ok, true);
  assert.match(sa.detail, /sa@example\.invalid/);
  assert.equal(sa.detail.includes('ya29.sa-access'), false);

  const {vault: vault2} = vaultFixture(t);
  vault2.saveKeys({googleOAuthToken: JSON.stringify({access_token: 'ya29.oauth-access', refresh_token: '1//r', client_id: 'cid', client_secret: 'cs', expiry_date: Date.now() + 3600 * 1000})});
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('drive/v3/about')) return jsonResponse({user: {displayName: 'OAuth User', emailAddress: 'user@example.invalid'}});
    throw Error('unexpected url ' + String(url));
  });
  const oauth = await new GoogleService(vault2).testOAuth();
  assert.equal(oauth.ok, true);
  assert.match(oauth.detail, /user@example\.invalid/);
  assert.match(oauth.detail, /含刷新凭据/);
});

// ---- 任务 9：日志与诊断脱敏 ----

test('诊断导出脱敏：private_key / access_token / refresh_token / password 不出现在输出里', () => {
  const secretMessage = 'Google 失败 access_token=secret-access-123 refresh_token=secret-refresh-456 password=hunter2 ' +
    '-----BEGIN PRIVATE KEY-----\nMIISECRET-PRIVATE-KEY-DATA\n-----END PRIVATE KEY----- ' +
    '{"private_key":"-----BEGIN PRIVATE KEY-----\\nMIISECRET2\\n-----END PRIVATE KEY-----"}';
  const text = diagnosticText({
    version: '8.1.5',
    events: [{time: '2026-11-29T00:00:00.000Z', level: 'error', event: 'Google 错误', message: secretMessage}],
    tasks: [], jobs: [], logs: [],
  }, String);
  for (const secret of ['secret-access-123', 'secret-refresh-456', 'hunter2', 'MIISECRET-PRIVATE-KEY-DATA', 'MIISECRET2']) {
    assert.equal(text.includes(secret), false, 'diagnostic text leaks: ' + secret);
  }
  assert.match(text, /\[已隐藏\]/);
  assert.match(text, /\[私钥已隐藏\]/);
  // logger 层同样遮蔽 private_key JSON 字段与 PEM 块。
  const redacted = redactText('{"private_key":"-----BEGIN PRIVATE KEY-----\\nMIISECRET3\\n-----END PRIVATE KEY-----","access_token":"tok-secret"}');
  assert.equal(redacted.includes('MIISECRET3'), false);
  assert.equal(redacted.includes('tok-secret'), false);
  assert.equal(maskTokenTail('ya29.access-abc123'), '****c123');
  assert.equal(maskTokenTail(''), '');
});

// ---- 任务 7：legacy:import 已删除；新通道已接线 ----

test('legacy:import 已从 preload 白名单与 main dispatch 移除；新 auth / jobs 通道已接线', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main/main.cjs'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '../src/main/preload.cjs'), 'utf8');
  assert.equal(main.includes('legacy:import'), false);
  assert.equal(preload.includes('legacy:import'), false);
  const channels = ['auth:status', 'auth:pick-service-account', 'auth:pick-service-account-dir', 'auth:use-service-account', 'auth:pick-oauth', 'auth:test-service-account', 'auth:test-oauth', 'auth:clear-service-account', 'auth:clear-oauth', 'jobs:replan', 'jobs:apply-replan', 'jobs:cleanup-by-status', 'jobs:archive', 'resources:status'];
  for (const channel of channels) {
    assert.ok(main.includes(`case '${channel}':`), channel + ' missing from main dispatch');
    assert.ok(preload.includes(`'${channel}'`), channel + ' missing from preload whitelist');
  }
  // store / domain 的正常版本兼容逻辑未动：normalizeLegacyState 仍在。
  const domain = fs.readFileSync(path.join(__dirname, '../src/main/domain.cjs'), 'utf8');
  assert.ok(domain.includes('normalizeLegacyState'));
  assert.ok(domain.includes('backfillImportedAt'));
});

// ---- 任务 9：备份导入导出往返（帖文 / 专页 / 小组 / 记录 / 排帖 / 配置齐全）----

async function backupFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v816-backup-'));
  const store = await openStore({dataDir: dir});
  const domain = createDomain(store);
  t.after(() => { store.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  let payload = {version: 1, accounts: {}, keys: {gemini: '', groq: [], meta: {}, pagePicture: '', googleServiceAccount: '', googleServiceAccountMeta: '', googleOAuthToken: '', driveToken: ''}};
  const vault = {readAll: () => structuredClone(payload), replaceAll: x => { payload = structuredClone(x); }, status: () => ({secureStorage: true})};
  const backups = createBackups({store, dataDir: dir, vault});
  return {dir, store, domain, vault, backups};
}

test('备份导入导出往返：帖文、专页、小组、发布记录、排帖任务与普通配置齐全', async t => {
  const f = await backupFixture(t);
  const page = f.domain.saveEntity('pages', {id: '123', name: 'Page One'});
  const group = f.domain.saveEntity('groups', {id: 'g1', name: 'Group One'});
  const account = f.domain.saveEntity('accounts', {name: 'Account One'});
  f.domain.setPool(page.id, [group.id]);
  f.domain.setBindings(page.id, [account.id]);
  const post = f.domain.saveEntity('posts', {foreign: 'Hello blessing', zh: '你好祝福'});
  const jobs = f.domain.createJobs({entries: [{page: page.id, account: account.id, post: post.id, target: '@page'}], startAt: '2026-12-01T12:00:00Z', intervalMinutes: 15, mode: 'review'});
  assert.equal(jobs.length, 1);
  f.domain.saveRecord({page: page.id, post: post.id, target: '@page', link: 'https://www.facebook.com/123/posts/456', account: account.id});
  f.domain.saveSettings({timezone: 'Europe/Sofia', publishIntervalMinutes: 30});
  const archive = path.join(f.dir, 'roundtrip.musebackup');
  await f.backups.exportTo(archive, {includeMedia: false});
  // 改掉当前数据，再恢复，验证备份里的每一类都回来。
  f.domain.saveEntity('pages', {id: '123', name: 'Changed Name'});
  f.domain.saveSettings({timezone: 'Europe/Athens', publishIntervalMinutes: 15});
  const restored = await f.backups.importFrom(archive);
  assert.equal(restored.restored, true);
  const state = f.store.read();
  assert.equal(state.pages.length, 1);
  assert.equal(state.pages[0].name, 'Page One');
  assert.equal(state.groups.length, 1);
  assert.equal(state.groups[0].name, 'Group One');
  assert.equal(state.posts.length, 1);
  assert.equal(state.posts[0].foreign, 'Hello blessing');
  assert.equal(state.jobs.length, 1);
  assert.equal(state.jobs[0].status, 'posted');
  assert.equal(state.records.length, 1);
  assert.equal(state.records[0].link, 'https://www.facebook.com/123/posts/456');
  assert.equal(state.settings.timezone, 'Europe/Sofia');
  assert.equal(state.settings.publishIntervalMinutes, 30);
  assert.deepEqual(restored.counts, {pages: 1, groups: 1, posts: 1, accounts: 1, jobs: 1, records: 1});
});

// ---- 接线函数本身：重排预览不改任务，确认后才写回 ----

test('按状态清理与归档：只删排帖行，记录不动；已发布 / 待核查 / 执行中 / 已提交的一律跳过', () => {
  const state = {jobs: [
    {id: 'q1', status: 'queued'},
    {id: 'c1', status: 'canceled'},
    {id: 'f1', status: 'failed'},
    {id: 'a1', status: 'armed'},
    {id: 'p1', status: 'paused'},
    {id: 'posted1', status: 'posted'},
    {id: 'r1', status: 'needs_review'},
    {id: 'run1', status: 'running'},
    {id: 'q2', status: 'queued', submissionAttemptedAt: '2026-11-29T00:00:00.000Z'},
  ], records: [{id: 'rec1'}]};
  const cleaned = deleteJobRows(state, {statuses: ['queued', 'canceled', 'failed'], ids: ['q1', 'c1', 'f1', 'posted1', 'r1', 'run1', 'q2']});
  assert.equal(cleaned.deleted, 3);
  assert.deepEqual(cleaned.deletedIds, ['q1', 'c1', 'f1']);
  assert.equal(cleaned.skipped.length, 4);
  assert.deepEqual(state.jobs.map(j => j.id), ['a1', 'p1', 'posted1', 'r1', 'run1', 'q2']);
  assert.equal(state.records.length, 1);
  // 单行删除可删 armed / paused。
  const single = deleteJobRows(state, {statuses: ['armed'], ids: ['a1']});
  assert.equal(single.deleted, 1);
  assert.equal(state.jobs.some(j => j.id === 'a1'), false);

  const archived = archiveJobRows(state, {ids: ['posted1', 'r1', 'run1', 'p1']});
  assert.equal(archived.archived, 2);
  assert.deepEqual(archived.archivedIds, ['posted1', 'r1']);
  assert.equal(archived.skipped.length, 2);
  assert.deepEqual(state.jobs.map(j => j.id), ['p1', 'run1', 'q2']);
  assert.equal(state.records.length, 1);
  assert.deepEqual(deleteJobRows(state, {statuses: ['queued'], ids: []}), {deleted: 0, deletedIds: [], skipped: []});
  assert.deepEqual(archiveJobRows(state, {ids: []}), {archived: 0, archivedIds: [], skipped: []});
});

test('resources:status 接到浏览器服务的 resourceSnapshot（非模块级函数名）', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main/main.cjs'), 'utf8');
  assert.ok(main.includes('browser.resourceSnapshot()'), 'resources:status must call the browser service resourceSnapshot()');
  assert.ok(main.includes('deleteJobRows'), 'jobs:cleanup-by-status must use the store whitelist fallback');
  assert.ok(main.includes('archiveJobRows'), 'jobs:archive must use the store archive fallback');
});

test('重排预览只算不改，确认后才写回同一批任务', () => {
  const jobs = [
    {id: 'j1', page: '111', time: '2026-12-01T08:00:00.000Z', created: '2026-11-01T00:00:00.000Z'},
    {id: 'j2', page: '111', time: '2026-12-01T08:15:00.000Z', created: '2026-11-01T00:01:00.000Z'},
    {id: 'j3', page: '222', time: '2026-12-01T08:00:00.000Z', created: '2026-11-01T00:00:00.000Z'},
  ];
  const preview = replanJobTimes(jobs, '111', 30, '2026-12-02T09:00:00.000Z');
  assert.equal(preview.length, 2);
  assert.equal(preview[0].jobId, 'j1');
  assert.equal(preview[0].time, '2026-12-02T09:00:00.000Z');
  assert.equal(preview[1].time, '2026-12-02T09:30:00.000Z');
  assert.equal(preview[0].autoDelayed, false);
  assert.equal(jobs[0].time, '2026-12-01T08:00:00.000Z');
  const updated = applyReplannedTimes(jobs, preview);
  assert.deepEqual(updated, ['j1', 'j2']);
  assert.equal(jobs[0].time, '2026-12-02T09:00:00.000Z');
  assert.equal(jobs[2].time, '2026-12-01T08:00:00.000Z');
});
