'use strict';
// V8.1.12 lane C：Gemini 多 Key 轮换 + 403 未启用识别 + 健康记录持久化。
// 全部用 mock fetch 注入，绝不真实调用 Gemini；只用 test-key-* 这类假 Key。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {fetchSafe} = require('../src/main/network.cjs');
const {Vault, validatePayload, geminiHealthBlocked} = require('../src/main/vault.cjs');
const {AIService} = require('../src/main/ai.cjs');

const KEY1 = 'test-key-aaa1', KEY2 = 'test-key-bbb2', KEY3 = 'test-key-ccc3';
const ALL_KEYS = [KEY1, KEY2, KEY3];
const PROJECT_ID = '148018974038';
const ENABLE_URL = 'https://console.developers.google.com/apis/api/generativelanguage.googleapis.com/overview?project=' + PROJECT_ID;
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {status, headers: {'content-type': 'application/json', ...headers}});
const plainStore = initial => {let state = structuredClone(initial);return {read: () => structuredClone(state), update: (label, mutate) => {const next = structuredClone(state);mutate(next);state = next;return structuredClone(state);}};};
// 日志实证原文（2026-11-29 14:05:53 / 14:06:08，ai:analyze）：403，
// "Gemini API has not been used in project 148018974038 before or it is
// disabled. Enable it by visiting https://console.developers.google.com/
// apis/api/generativelanguage.googleapis.com/overview?project=148018974038 ..."
const disabledBody = (projectId = PROJECT_ID) => ({error: {code: 403, message: `Gemini API has not been used in project ${projectId} before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/generativelanguage.googleapis.com/overview?project=${projectId}. If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.`}});
const generateOk = text => ({candidates: [{content: {parts: [{text}]}}]});
const assertNoFullKey = (...texts) => {for (const text of texts) for (const key of ALL_KEYS) assert.equal(String(text).includes(key), false, '输出里出现了完整 Key');};

function secureStorageFixture() {
  const key = crypto.randomBytes(32);let fail = false;
  return {isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'test_encrypted_backend', setFail: value => {fail = value;},
    encryptString: value => {if (fail) throw Error('simulated encryption failure');const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]);},
    decryptString: bytes => {const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));decipher.setAuthTag(bytes.subarray(-16));return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8');}};
}
function vaultFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v812c-vault-'));t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const safe = secureStorageFixture();return {dir, safe, vault: new Vault({dataDir: dir, safeStorage: safe})};
}
function aiFixture(vault, settings = {geminiModel: 'fixture-model'}) {
  return new AIService({store: plainStore({settings}), vault});
}
function keyOf(options) {return options.headers['x-goog-api-key'];}

test('Gemini 多 Key 轮换：第一把 403 未启用、第二把 429、第三把成功', async t => {
  const {vault} = vaultFixture(t);vault.saveKeys({gemini: [KEY1, KEY2, KEY3]});
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const key = keyOf(options);seen.push(key);
    if (key === KEY1) return json(disabledBody(), 403);
    if (key === KEY2) return json({error: {code: 429, message: 'Quota exceeded for quota metric.'}}, 429);
    return json(generateOk('third key analysis'));
  });
  const result = await aiFixture(vault).generate('gemini', 'test prompt');
  assert.equal(result.text, 'third key analysis');assert.deepEqual(seen, [KEY1, KEY2, KEY3]);
  const health = vault.getKeys().geminiHealth;
  assert.equal(health.find(h => h.last4 === 'aaa1')?.status, 'disabled');
  assert.equal(health.find(h => h.last4 === 'aaa1')?.projectId, PROJECT_ID);
  assert.equal(health.find(h => h.last4 === 'bbb2')?.status, 'quota');
  assert.equal(health.some(h => h.last4 === 'ccc3'), false);
  const status = vault.status();
  assert.equal(status.keys.gemini, 3);
  assert.equal(status.keys.geminiKeys.find(k => k.last4 === 'aaa1')?.status, 'disabled');
  assert.equal(status.keys.geminiKeys.find(k => k.last4 === 'aaa1')?.enableUrl, ENABLE_URL);
  assert.equal(status.keys.geminiKeys.find(k => k.last4 === 'ccc3')?.status, 'ok');
  assertNoFullKey(JSON.stringify(status), JSON.stringify(health));
});

test('全部失败时返回每把 Key 的汇总状态（末 4 位 + 原因 + 启用链接），不含完整 Key', async t => {
  const {vault} = vaultFixture(t);vault.saveKeys({gemini: [KEY1, KEY2]});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (keyOf(options) === KEY1) return json(disabledBody(), 403);
    return json({error: {code: 401, message: 'API key not valid. Please pass a valid API key.'}}, 401);
  });
  let caught;await aiFixture(vault).generate('gemini', 'test prompt').catch(e => {caught = e;});
  assert.ok(caught, '应抛出汇总错误');
  assert.match(caught.message, /aaa1/);assert.match(caught.message, /bbb2/);
  assert.match(caught.message, /未启用/);assert.match(caught.message, /无效/);
  assert.match(caught.message, /148018974038/);
  assert.equal(caught.message.includes(ENABLE_URL), true);
  assert.equal(caught.keyStatuses.length, 2);
  assert.deepEqual(caught.keyStatuses.map(s => s.status), ['disabled', 'invalid']);
  assert.equal(caught.keyStatuses[0].projectId, PROJECT_ID);
  assert.equal(caught.keyStatuses[0].enableUrl, ENABLE_URL);
  assertNoFullKey(caught.message, JSON.stringify(caught.keyStatuses));
});

test('旧单字符串 Key 迁移进数组不丢失，重启后仍在', t => {
  assert.deepEqual(validatePayload({keys: {gemini: 'test-key-aaa1'}}).keys.gemini, [KEY1]);
  assert.deepEqual(validatePayload({keys: {gemini: ['test-key-aaa1', ' test-key-aaa1 ', '', 'test-key-bbb2']}}).keys.gemini, [KEY1, KEY2]);
  assert.deepEqual(validatePayload({keys: {}}).keys.gemini, []);
  const {dir, safe, vault} = vaultFixture(t);
  vault.saveKeys({gemini: 'test-key-aaa1'});
  assert.deepEqual(vault.getKeys().gemini, [KEY1]);
  const reopened = new Vault({dataDir: dir, safeStorage: safe});
  assert.deepEqual(reopened.getKeys().gemini, [KEY1]);
});

test('401 标记为无效并顺延到下一把', async t => {
  const {vault} = vaultFixture(t);vault.saveKeys({gemini: [KEY1, KEY2]});
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    seen.push(keyOf(options));
    if (keyOf(options) === KEY1) return json({error: {code: 401, message: 'API key not valid. Please pass a valid API key.'}}, 401);
    return json(generateOk('second key analysis'));
  });
  const result = await aiFixture(vault).generate('gemini', 'test prompt');
  assert.equal(result.text, 'second key analysis');assert.deepEqual(seen, [KEY1, KEY2]);
  assert.equal(vault.getKeys().geminiHealth.find(h => h.last4 === 'aaa1')?.status, 'invalid');
});

test('健康记录持久化：重启后不再重试坏 Key（零次网络请求）', async t => {
  const {dir, safe, vault} = vaultFixture(t);vault.saveKeys({gemini: [KEY1]});
  t.mock.method(globalThis, 'fetch', async () => json(disabledBody(), 403));
  await assert.rejects(aiFixture(vault).generate('gemini', 'test prompt'), /未启用/);
  assert.equal(vault.getKeys().geminiHealth.find(h => h.last4 === 'aaa1')?.status, 'disabled');
  const reopened = new Vault({dataDir: dir, safeStorage: safe});
  assert.equal(reopened.getKeys().geminiHealth.find(h => h.last4 === 'aaa1')?.status, 'disabled');
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {requests++;return json(generateOk('should not happen'));});
  let caught;await aiFixture(reopened).generate('gemini', 'test prompt').catch(e => {caught = e;});
  assert.ok(caught, '应抛出汇总错误');assert.equal(requests, 0);
  assert.match(caught.message, /aaa1/);assert.match(caught.message, /未启用/);
  assert.match(caught.message, /未重试/);assert.equal(caught.message.includes(ENABLE_URL), true);
  assertNoFullKey(caught.message);
});

test('fetchSafe 错误带 8KB 原始响应体，message 仍截断', async () => {
  const longBody = JSON.stringify({...disabledBody(), note: 'x'.repeat(2000)});
  const fetchImpl = async () => new Response(longBody, {status: 403, headers: {'content-type': 'application/json'}});
  let caught;await fetchSafe('https://generativelanguage.googleapis.com/v1beta/models', {hosts: ['generativelanguage.googleapis.com'], fetchImpl}).catch(e => {caught = e;});
  assert.ok(caught);assert.equal(caught.status, 403);
  assert.equal(caught.bodyText.includes(ENABLE_URL), true);
  assert.equal(caught.bodyText.includes(PROJECT_ID), true);
  assert.ok(caught.bodyText.length > caught.message.length, 'bodyText 应比截断后的 message 长');
  assert.equal(caught.message.includes('wait a few minutes for the action to propagate'), false, 'message 仍应被截断，不含链接后的长尾文本');
});

test('模型列表请求同样轮询：第一把 403，第二把返回模型并成功', async t => {
  const {vault} = vaultFixture(t);vault.saveKeys({gemini: [KEY1, KEY2]});
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const key = keyOf(options);seen.push([String(url).includes(':generateContent') ? 'generate' : 'list', key]);
    if (String(url).includes(':generateContent')) return json(generateOk('listed model analysis'));
    if (key === KEY1) return json(disabledBody(), 403);
    return json({models: [{name: 'models/gemini-3.7-flash', supportedGenerationMethods: ['generateContent']}]});
  });
  const result = await aiFixture(vault, {geminiModel: ''}).generate('gemini', 'test prompt');
  assert.equal(result.model, 'gemini-3.7-flash');assert.equal(result.text, 'listed model analysis');
  assert.deepEqual(seen, [['list', KEY1], ['list', KEY2], ['generate', KEY2]]);
});

test('非 Key 问题不轮换、不标记：500 直接抛原错', async t => {
  const {vault} = vaultFixture(t);vault.saveKeys({gemini: [KEY1, KEY2]});
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {requests++;return json({error: {message: 'fixture internal error'}}, 500);});
  await assert.rejects(aiFixture(vault).generate('gemini', 'test prompt'), /HTTP 500/);
  assert.equal(requests, 1);assert.deepEqual(vault.getKeys().geminiHealth, []);
});

test('saveKeys：追加不覆盖、按末 4 位单删、clear 清空、clearHealth 只清标记', t => {
  const {vault} = vaultFixture(t);
  vault.saveKeys({gemini: [KEY1]});
  vault.saveKeys({gemini: [KEY2]});
  assert.deepEqual(vault.getKeys().gemini, [KEY1, KEY2]);
  vault.markGeminiKey(KEY1, 'disabled', {projectId: PROJECT_ID, reason: '未启用'});
  assert.equal(vault.getKeys().geminiHealth.length, 1);
  vault.saveKeys({removeGemini: ['aaa1']});
  assert.deepEqual(vault.getKeys().gemini, [KEY2]);
  assert.deepEqual(vault.getKeys().geminiHealth, [], '删 Key 连带清掉它的健康记录');
  vault.saveKeys({gemini: [KEY1]});
  vault.markGeminiKey(KEY1, 'disabled', {projectId: PROJECT_ID, reason: '未启用'});
  vault.saveKeys({clearHealth: ['gemini']});
  assert.deepEqual(vault.getKeys().gemini, [KEY2, KEY1]);
  assert.deepEqual(vault.getKeys().geminiHealth, [], '重新检测只清标记，不动 Key');
  vault.saveKeys({clear: ['gemini']});
  assert.deepEqual(vault.getKeys().gemini, []);
  assert.deepEqual(vault.getKeys().geminiHealth, []);
  vault.saveKeys({clear: ['gemini'], gemini: [KEY3]});
  assert.deepEqual(vault.getKeys().gemini, [KEY3], 'clear + 新增同一次调用 = 整表替换');
});

test('status() 只给数量与每把 Key 的末 4 位 + 状态，绝不含完整 Key', t => {
  const {vault} = vaultFixture(t);
  vault.saveKeys({gemini: [KEY1, KEY2]});
  vault.markGeminiKey(KEY2, 'invalid', {reason: 'Key 无效'});
  const status = vault.status();
  assert.equal(status.keys.gemini, 2);
  assert.deepEqual(status.keys.geminiKeys, [
    {last4: 'aaa1', status: 'ok', projectId: '', enableUrl: '', updatedAt: ''},
    {last4: 'bbb2', status: 'invalid', projectId: '', enableUrl: '', updatedAt: status.keys.geminiKeys[1].updatedAt},
  ]);
  assertNoFullKey(JSON.stringify(status));
});

test('配额标记会过期：过期后不再跳过，成功后清除旧标记', async t => {
  // 运行时判定（geminiHealthBlocked）：1 小时内的配额跳过，超过则重试。
  assert.equal(geminiHealthBlocked({status: 'quota', updatedAt: new Date().toISOString()}), true);
  assert.equal(geminiHealthBlocked({status: 'quota', updatedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString()}), false);
  assert.equal(geminiHealthBlocked({status: 'disabled', updatedAt: new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString()}), true);
  assert.equal(geminiHealthBlocked({status: 'invalid', updatedAt: ''}), true);
  // validatePayload 在载入时丢弃过期的配额标记。
  assert.deepEqual(validatePayload({keys: {gemini: [KEY1], geminiHealth: [{last4: 'aaa1', status: 'quota', projectId: '', reason: '配额已用完', updatedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString()}]}}).keys.geminiHealth, []);
  // 内存里残留的过期配额标记：ai.cjs 应重试该 Key，成功后清除标记（自愈）。
  const cleared = [];
  const fakeVault = {getKeys: () => ({gemini: [KEY1], geminiHealth: [{last4: 'aaa1', status: 'quota', projectId: '', reason: '配额已用完', updatedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString()}]}), markGeminiKey: () => {}, clearGeminiHealth: last4 => {cleared.push(last4);}};
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {requests++;return json(generateOk('retried after quota expiry'));});
  const result = await aiFixture(fakeVault).generate('gemini', 'test prompt');
  assert.equal(result.text, 'retried after quota expiry');assert.equal(requests, 1);
  assert.deepEqual(cleared, ['aaa1']);
});

test('classifyGeminiError 不只看状态码：403 未启用文案才认作未启用', async t => {
  const {classifyGeminiError} = require('../src/main/ai.cjs');
  const disabled = classifyGeminiError({status: 403, bodyText: JSON.stringify(disabledBody())});
  assert.equal(disabled.kind, 'disabled');assert.equal(disabled.projectId, PROJECT_ID);assert.equal(disabled.enableUrl, ENABLE_URL);
  // 同样 403 但没有未启用文案 → 权限被拒绝（仍轮换），不是“未启用”。
  assert.equal(classifyGeminiError({status: 403, bodyText: JSON.stringify({error: {message: 'The caller does not have permission'}})}).kind, 'invalid');
  assert.equal(classifyGeminiError({status: 429, bodyText: '{}'}).kind, 'quota');
  assert.equal(classifyGeminiError({status: 500, bodyText: '{}'}).kind, 'other');
});
