const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  isSafeAiTarget,
  parseAiLocateJson,
  resolveAiLocateResult,
  pickBestLocalTarget,
} = require('../src/main/browser-ai-vision.cjs');
const { AIService } = require('../src/main/ai.cjs');

test('V8.1.27: parseAiLocateJson parses raw JSON, markdown-fenced JSON, and noisy responses safely', () => {
  assert.deepEqual(parseAiLocateJson('{"found":true,"markId":2,"reason":"上传"}'), { found: true, markId: 2, reason: '上传' });
  assert.deepEqual(parseAiLocateJson('```json\n{"found":true,"markId":3}\n```'), { found: true, markId: 3 });
  assert.deepEqual(parseAiLocateJson('分析如下：{"found":false,"reason":"灰色禁用"} 完毕'), { found: false, reason: '灰色禁用' });
  assert.equal(parseAiLocateJson('not json at all'), null);
});

test('V8.1.27: resolveAiLocateResult resolves valid markId/box and hard-blocks dangerous or forbidden targets', () => {
  const candidates = [
    { id: 1, text: '', aria: '关闭编辑工具对话框', enabled: true, cx: 740, cy: 190, inModal: true, topHit: true },
    { id: 2, text: '上传', aria: '上传缩略图', enabled: true, cx: 430, cy: 680, inModal: true, topHit: true },
    { id: 3, text: '保存', aria: '保存缩略图', enabled: false, cx: 640, cy: 680, inModal: true, topHit: true },
    { id: 4, text: '速推帖子', aria: '速推帖子', enabled: true, cx: 200, cy: 520, inModal: false, topHit: true },
  ];

  const uploadExclude = /关闭|保存|取消|速推|Boost/i;
  const ok = resolveAiLocateResult('{"found":true,"markId":2,"reason":"底部左侧上传按钮"}', candidates, {
    vw: 1280,
    vh: 800,
    forbidRe: uploadExclude,
    requireEnabled: true,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.source, 'ai-mark');
  assert.equal(ok.cx, 430);
  assert.equal(ok.cy, 680);

  // If AI ever tries to pick 关闭编辑工具对话框 -> BLOCKED
  const blockedClose = resolveAiLocateResult('{"found":true,"markId":1}', candidates, {
    vw: 1280,
    vh: 800,
    forbidRe: uploadExclude,
  });
  assert.equal(blockedClose.ok, false);
  assert.match(blockedClose.reason, /^blocked-forbid:/);

  // If AI ever tries to pick 速推帖子 -> HARD-BLOCKED even without forbidRe
  const blockedBoost = resolveAiLocateResult('{"found":true,"markId":4}', candidates, {
    vw: 1280,
    vh: 800,
  });
  assert.equal(blockedBoost.ok, false);
  assert.match(blockedBoost.reason, /^blocked-dangerous:/);

  // Disabled 保存 button rejected when requireEnabled: true
  const disabledSave = resolveAiLocateResult('{"found":true,"markId":3}', candidates, {
    vw: 1280,
    vh: 800,
    requireEnabled: true,
  });
  assert.equal(disabledSave.ok, false);
  assert.equal(disabledSave.reason, 'candidate-disabled');

  // Normalized 0-1000 box fallback converts to exact viewport center
  const boxOk = resolveAiLocateResult('{"found":true,"markId":null,"box":[800,300,900,500],"reason":"左下角上传按钮"}', candidates, {
    vw: 1000,
    vh: 800,
  });
  assert.equal(boxOk.ok, true);
  assert.equal(boxOk.source, 'ai-box');
  assert.equal(boxOk.cx, 400);
  assert.equal(boxOk.cy, 680);

  // Hard danger check helper
  assert.equal(isSafeAiTarget({ text: '速推帖子' }).safe, false);
  assert.equal(isSafeAiTarget({ aria: 'Boost post' }).safe, false);
  assert.equal(isSafeAiTarget({ text: '上传' }).safe, true);
});

test('V8.1.27: pickBestLocalTarget prioritizes modal top-hit 上传 button and ignores background controls', () => {
  const uploadBtnRe = /(?:上传|上傳|Upload|选择图片|本地上传)/i;
  const uploadExcludeRe = /(?:保存|关闭|取消|已上传|影音|视频|编辑封面照片|速推|Boost)/i;

  const picked = pickBestLocalTarget([
    { id: 1, text: '已上传的影音内容', aria: '', enabled: true, inModal: false, topHit: false, w: 120, h: 40, cx: 100, cy: 300 },
    { id: 2, text: '', aria: '关闭编辑工具对话框', enabled: true, inModal: true, topHit: true, w: 36, h: 36, cx: 740, cy: 190 },
    { id: 3, text: '上传', aria: '', enabled: true, inModal: true, topHit: true, w: 180, h: 38, cx: 430, cy: 680 },
    { id: 4, text: '保存', aria: '', enabled: false, inModal: true, topHit: true, w: 180, h: 38, cx: 640, cy: 680 },
  ], uploadBtnRe, uploadExcludeRe, { preferEnabled: true, preferInModal: true });

  assert.ok(picked);
  assert.equal(picked.id, 3);
  assert.equal(picked.text, '上传');
});

test('V8.1.27: AIService.hasAssistKey detects configured Gemini or Groq keys cleanly', () => {
  const mk = (keys) => new AIService({
    store: { read: () => ({ settings: {} }) },
    vault: { getKeys: () => keys },
  });
  assert.equal(mk({ gemini: [], groq: [] }).hasAssistKey(), false);
  assert.equal(mk({ gemini: ['AIza-test-key-1234'], groq: [] }).hasAssistKey(), true);
  assert.equal(mk({ gemini: [], groq: ['gsk_test_key'] }).hasAssistKey(), true);
});

test('V8.1.27: main.cjs injects ai into createBrowserService and browser.cjs wires dual-engine vision rescue', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'main.cjs'), 'utf8');
  const browserSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'browser.cjs'), 'utf8');
  const aiSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'ai.cjs'), 'utf8');

  assert.ok(mainSrc.includes('createBrowserService({store,vault,dataDir,media,logger,ai,emit:notify'), 'main.cjs must pass ai into createBrowserService');
  assert.ok(browserSrc.includes("require('./browser-ai-vision.cjs')"), 'browser.cjs must import browser-ai-vision.cjs');
  assert.ok(browserSrc.includes('scanTopLayerTargets'), 'browser.cjs must run Engine 1 full top-layer scan');
  assert.ok(browserSrc.includes('locateTargetWithAI'), 'browser.cjs must invoke Engine 2 AI vision rescue');
  assert.ok(aiSrc.includes('async locateUIElement('), 'ai.cjs must implement locateUIElement');
  assert.ok(aiSrc.includes('groq-vision'), 'ai.cjs must support Groq vision / DOM fallback');
});
