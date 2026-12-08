'use strict';
// V8.1.44: Gemini & Groq 密钥批量添加（多分隔符自动解析去重追加）、逐把真实检测与健康状态管理：
// 1) parseBatchKeyList 解析换行/逗号/分号/空格/序号/引号并去重；
// 2) Vault 支持 Groq 批量追加(addGroq)、单删/批删(removeGroq)、groqHealth 持久化与 status().keys.groqKeys / geminiDetails（严禁泄露完整 Key）；
// 3) AIService.testKeys 逐把真实探活 Gemini 与 Groq，准确分辨可用 / 无效(401) / API 未启用(403) / 节点受限(403) / 配额限流(429) / 网络异常；
// 4) AIService.generate('groq') 自动跳过已知无效 Key 并在 401/403 时轮换下一把健康 Key；
// 5) main.cjs / preload.cjs / Settings.jsx 完整接入 keys:test 与批量密钥池界面。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pkg = require('../package.json');
const {Vault, parseBatchKeyList, groqHealthBlocked} = require('../src/main/vault.cjs');
const {AIService, classifyGroqError} = require('../src/main/ai.cjs');

const ROOT = path.join(__dirname, '..');
const jsonResp = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {status, headers: {'content-type': 'application/json', ...headers}});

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8141-vault-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const safe = secureStorageFixture();
  return {dir, safe, vault: new Vault({dataDir: dir, safeStorage: safe})};
}

function plainStore(settings = {}) {
  const state = {settings};
  return {read: () => structuredClone(state), update: (_l, fn) => { fn(state); return structuredClone(state); }};
}

test('V8.1.44: package version is 8.1.44', () => {
  assert.equal(pkg.version, '8.1.58');
});

test('V8.1.44: parseBatchKeyList parses multi-separator batch paste, strips list prefixes/quotes, and deduplicates', () => {
  const raw = `
    1. "AIzaSy-key-one-1111"
    2) AIzaSy-key-two-2222, AIzaSy-key-three-3333
    - 'AIzaSy-key-two-2222'；AIzaSy-key-four-4444
    AIzaSy-key-five-5555\tAIzaSy-key-one-1111
  `;
  assert.deepEqual(parseBatchKeyList(raw), [
    'AIzaSy-key-one-1111',
    'AIzaSy-key-two-2222',
    'AIzaSy-key-three-3333',
    'AIzaSy-key-four-4444',
    'AIzaSy-key-five-5555',
  ]);
});

test('V8.1.44: Vault supports Groq batch append (addGroq), per-key health persistence, removeGroq, and zero full-key leakage', t => {
  const {dir, safe, vault} = vaultFixture(t);
  const G1 = 'gsk_fixture_alpha_1111';
  const G2 = 'gsk_fixture_bravo_2222';
  const G3 = 'gsk_fixture_charlie_3333';

  vault.saveKeys({addGroq: `${G1}\n${G2}`});
  vault.saveKeys({addGroq: `${G2}, ${G3}`});
  assert.deepEqual(vault.getKeys().groq, [G1, G2, G3]);

  vault.markGroqKey(G1, 'ok', {reason: '验证通过', model: 'llama-3.3-70b-versatile', latencyMs: 245});
  vault.markGroqKey(G2, 'invalid', {reason: 'Key 无效或已吊销 (401)', latencyMs: 120});
  vault.markGroqKey(G3, 'blocked', {reason: '当前代理/IP 节点被 Groq 拒绝 (403)，请更换代理节点', latencyMs: 180});

  // Reopen vault from disk to verify persistence
  const reopened = new Vault({dataDir: dir, safeStorage: safe});
  const st = reopened.status();
  assert.equal(st.keys.groq, 3);
  assert.equal(st.keys.groqKeys.length, 3);
  assert.equal(st.keys.groqKeys[0].last4, '1111');
  assert.equal(st.keys.groqKeys[0].status, 'ok');
  assert.equal(st.keys.groqKeys[0].verified, true);
  assert.equal(st.keys.groqKeys[0].model, 'llama-3.3-70b-versatile');
  assert.equal(st.keys.groqKeys[0].latencyMs, 245);
  assert.equal(st.keys.groqKeys[1].status, 'invalid');
  assert.equal(st.keys.groqKeys[2].status, 'blocked');

  // Ensure ZERO full keys leak anywhere in status()
  const serialized = JSON.stringify(st);
  for (const full of [G1, G2, G3]) {
    assert.equal(serialized.includes(full), false, 'status() must never expose full API key');
  }

  // groqHealthBlocked blocks invalid & fresh quota, does NOT permanently block blocked/ok/error
  assert.equal(groqHealthBlocked({status: 'invalid', updatedAt: ''}), true);
  assert.equal(groqHealthBlocked({status: 'quota', updatedAt: new Date().toISOString()}), true);
  assert.equal(groqHealthBlocked({status: 'blocked', updatedAt: new Date().toISOString()}), false);
  assert.equal(groqHealthBlocked({status: 'ok', updatedAt: new Date().toISOString()}), false);

  // removeGroq deletes matching key and its health record
  reopened.saveKeys({removeGroq: ['2222']});
  assert.deepEqual(reopened.getKeys().groq, [G1, G3]);
  assert.equal(reopened.status().keys.groqKeys.some(k => k.last4 === '2222'), false);

  // clearHealth clears groqHealth only, leaving keys intact
  reopened.saveKeys({clearHealth: ['groq']});
  assert.deepEqual(reopened.getKeys().groq, [G1, G3]);
  assert.deepEqual(reopened.status().keys.groqKeys.map(k => k.status), ['untested', 'untested']);
});

test('V8.1.44: AIService.testKeys accurately probes Gemini & Groq keys (all / single / subset) and classifies every error', async t => {
  const {vault} = vaultFixture(t);
  const GEM_OK = 'AIzaSy-test-gem-ok-a111';
  const GEM_DIS = 'AIzaSy-test-gem-dis-b222';
  const GEM_BAD = 'AIzaSy-test-gem-bad-c333';
  const GRQ_OK = 'gsk_test_groq_ok_d444';
  const GRQ_403 = 'gsk_test_groq_403_e555';
  const GRQ_401 = 'gsk_test_groq_401_f666';
  const ALL_SECRETS = [GEM_OK, GEM_DIS, GEM_BAD, GRQ_OK, GRQ_403, GRQ_401];

  vault.saveKeys({gemini: [GEM_OK, GEM_DIS, GEM_BAD], addGroq: [GRQ_OK, GRQ_403, GRQ_401]});

  const probedUrls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const u = String(url);
    probedUrls.push(u);
    if (u.includes('generativelanguage.googleapis.com')) {
      const k = options.headers?.['x-goog-api-key'] || '';
      if (k === GEM_OK) {
        if (u.includes(':generateContent')) return jsonResp({candidates: [{content: {parts: [{text: 'ok'}]}}]}, 200);
        return jsonResp({models: [{name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['generateContent']}]}, 200);
      }
      if (k === GEM_DIS) {
        return jsonResp({error: {code: 403, message: 'Gemini API has not been used in project 987654321 before or it is disabled.'}}, 403);
      }
      return jsonResp({error: {code: 401, message: 'API key not valid. Please pass a valid API key.'}}, 401);
    }
    if (u.includes('api.groq.com')) {
      const auth = String(options.headers?.authorization || options.headers?.Authorization || '');
      if (auth.includes(GRQ_OK)) {
        if (u.includes('/chat/completions')) return jsonResp({choices: [{message: {content: 'ok'}}]}, 200);
        return jsonResp({data: [{id: 'llama-3.3-70b-versatile', active: true}]}, 200);
      }
      if (auth.includes(GRQ_403)) {
        return jsonResp({error: {message: 'Access denied. Please check your network settings.'}}, 403);
      }
      return jsonResp({error: {message: 'Invalid API Key'}}, 401);
    }
    throw Error('unexpected url: ' + u);
  });

  const ai = new AIService({store: plainStore({geminiModel: '', groqModel: ''}), vault});

  // 1) Full probe of all Gemini & Groq keys
  const allRes = await ai.testKeys({provider: 'all'});
  assert.equal(allRes.summary.total, 6);
  assert.equal(allRes.summary.ok, 2);
  assert.equal(allRes.summary.failed, 4);

  const byKey = new Map(allRes.results.map(r => [`${r.provider}:${r.last4}`, r]));
  assert.equal(byKey.get('gemini:a111').status, 'ok');
  assert.equal(byKey.get('gemini:a111').model, 'gemini-3.5-flash');
  assert.equal(byKey.get('gemini:b222').status, 'disabled');
  assert.equal(byKey.get('gemini:b222').projectId, '987654321');
  assert.match(byKey.get('gemini:b222').enableUrl, /987654321/);
  assert.equal(byKey.get('gemini:c333').status, 'invalid');

  assert.equal(byKey.get('groq:d444').status, 'ok');
  assert.equal(byKey.get('groq:d444').model, 'llama-3.3-70b-versatile');
  assert.equal(byKey.get('groq:e555').status, 'blocked');
  assert.match(byKey.get('groq:e555').reason, /代理|IP|403/);
  assert.equal(byKey.get('groq:f666').status, 'invalid');

  // Verify status reflects results and contains ZERO full keys
  const statusStr = JSON.stringify(allRes);
  for (const secret of ALL_SECRETS) {
    assert.equal(statusStr.includes(secret), false, 'testKeys output must never leak full key');
  }
  const st = vault.status();
  assert.equal(st.keys.geminiDetails.find(k => k.last4 === 'a111')?.verified, true);
  assert.equal(st.keys.geminiDetails.find(k => k.last4 === 'b222')?.status, 'disabled');
  assert.equal(st.keys.groqKeys.find(k => k.last4 === 'd444')?.verified, true);
  assert.equal(st.keys.groqKeys.find(k => k.last4 === 'e555')?.status, 'blocked');

  // 2) Single-key probe only calls fetch for that key
  const beforeCount = probedUrls.length;
  const oneRes = await ai.testKeys({provider: 'groq', last4: 'd444'});
  assert.equal(oneRes.summary.total, 1);
  assert.equal(oneRes.summary.ok, 1);
  assert.equal(probedUrls.length - beforeCount, 2, 'only models + chat ping for single Groq key');
});

test('V8.1.44: AIService.generate(groq) skips invalid keys, rotates on 401 to healthy key, and reports per-key summary when all fail', async t => {
  const {vault} = vaultFixture(t);
  const BAD = 'gsk_fixture_bad_7777';
  const GOOD = 'gsk_fixture_good_8888';
  vault.saveKeys({addGroq: [BAD, GOOD]});

  const triedAuths = [];
  t.mock.method(globalThis, 'fetch', async (_url, options = {}) => {
    const auth = String(options.headers?.authorization || options.headers?.Authorization || '');
    triedAuths.push(auth);
    if (auth.includes(BAD)) return jsonResp({error: {message: 'Invalid API Key'}}, 401);
    return jsonResp({choices: [{message: {content: 'healthy groq reply'}}]}, 200);
  });

  const ai = new AIService({store: plainStore({groqModel: 'llama-3.3-70b-versatile'}), vault});
  const res = await ai.generate('groq', 'hello');
  assert.equal(res.text, 'healthy groq reply');
  assert.equal(triedAuths.length, 2, 'rotated past 401 BAD key to GOOD key');
  assert.equal(vault.status().keys.groqKeys.find(k => k.last4 === '7777')?.status, 'invalid');

  // Next call skips BAD key completely (only 1 request -> GOOD)
  const before = triedAuths.length;
  const res2 = await ai.generate('groq', 'hello again');
  assert.equal(res2.text, 'healthy groq reply');
  assert.equal(triedAuths.length - before, 1, 'known-invalid Groq key was skipped automatically');

  // Verify classifyGroqError helper directly
  assert.equal(classifyGroqError({status: 403, bodyText: '{"error":{"message":"Access denied. Please check your network settings."}}'}).kind, 'blocked');
  assert.equal(classifyGroqError({status: 401, bodyText: '{"error":{"message":"Invalid API key"}}'}).kind, 'invalid');
  assert.equal(classifyGroqError({status: 429, bodyText: '{}'}).kind, 'quota');
});

test('V8.1.44: static IPC, preload, and Settings.jsx wiring checks for batch AI keys and live testing', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');
  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Settings.jsx'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/styles.css'), 'utf8');

  assert.ok(mainSrc.includes("case 'keys:test':"), 'main.cjs must handle keys:test');
  assert.ok(preloadSrc.includes("'keys:test'"), 'preload.cjs must whitelist keys:test');
  assert.ok(settingsSrc.includes('function AIKeyPoolCard('), 'Settings.jsx must define AIKeyPoolCard');
  assert.ok(settingsSrc.includes("perform('keys:test'"), 'Settings.jsx must call keys:test for live key probing');
  assert.ok(settingsSrc.includes('一键检测全部') && settingsSrc.includes('一键清理失效 Key'), 'Settings.jsx must offer one-click test all and clean invalid keys');
  assert.ok(settingsSrc.includes('addGroq:incoming'), 'Settings.jsx must append Groq batch keys by default');
  assert.ok(cssSrc.includes('.ai-key-table') && cssSrc.includes('.ai-key-textarea'), 'styles.css must style AI key pool table and batch textarea');
});
