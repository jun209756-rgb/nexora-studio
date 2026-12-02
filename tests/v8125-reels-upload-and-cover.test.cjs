const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { classifyReelUploadState } = require('../src/main/browser.cjs');

test('V8.1.25: classifyReelUploadState blocks premature completion while 正在上传0% even when 下一页 is enabled', () => {
  // Real V8.1.24 regression: Facebook enables 下一页 at 正在上传0% within 1.2s of selecting the video.
  const res = classifyReelUploadState({
    text: '创建 Reels\n已上传的影音内容\n0:32\n正在上传0%\n下一页',
    visibleProgress: true,
    hasCoverBtn: true,
    hasPlayPause: false,
    hasCanvasOrVideo: true,
    inFlightUploads: 0,
    nextOrShareEnabled: true,
    elapsedMs: 1260,
    sinceLastNetworkMs: Infinity,
    sawNetworkUpload: false,
  });
  assert.equal(res.state, 'uploading');
  assert.match(res.detail, /正在上传\s*0%/);
});

test('V8.1.25: classifyReelUploadState detects multi-locale uploading/processing, network chunks, and grace window', () => {
  for (const sample of ['正在上传 68%', '正在上傳 40%', '上传中 12%', 'Uploading 55%', '正在处理', 'Processing', 'Otpremanje']) {
    const r = classifyReelUploadState({
      text: sample,
      nextOrShareEnabled: true,
      elapsedMs: 10000,
    });
    assert.equal(r.state, 'uploading', `should treat "${sample}" as uploading`);
  }

  // Active rupload request must keep state uploading even without visible text
  const inFlight = classifyReelUploadState({
    text: '创建 Reels',
    inFlightUploads: 1,
    nextOrShareEnabled: true,
    elapsedMs: 12000,
    sawNetworkUpload: true,
    sinceLastNetworkMs: 100,
  });
  assert.equal(inFlight.state, 'uploading');

  // Chunk quiet window (< 2000ms after last rupload request finishes) must still wait
  const chunkGap = classifyReelUploadState({
    text: '创建 Reels',
    inFlightUploads: 0,
    nextOrShareEnabled: true,
    elapsedMs: 12000,
    sawNetworkUpload: true,
    sinceLastNetworkMs: 800,
  });
  assert.equal(chunkGap.state, 'uploading');

  // First 4000ms grace period without strong ready banner must not declare ready
  const grace = classifyReelUploadState({
    text: '创建 Reels\n封面',
    hasCoverBtn: true,
    nextOrShareEnabled: true,
    elapsedMs: 1500,
  });
  assert.equal(grace.state, 'waiting_grace');

  // Visible spinner without strong ready text keeps state uploading
  const spinner = classifyReelUploadState({
    text: '创建 Reels\n封面',
    visibleProgress: true,
    hasCoverBtn: true,
    nextOrShareEnabled: true,
    elapsedMs: 8000,
  });
  assert.equal(spinner.state, 'uploading');

  // Disabled Next/Share button always means not ready
  const disabledBtn = classifyReelUploadState({
    text: '你的 Reels 可以安全发布了！',
    hasCoverBtn: true,
    nextOrShareEnabled: false,
    elapsedMs: 8000,
  });
  assert.equal(disabledBtn.state, 'uploading');
});

test('V8.1.25: classifyReelUploadState recognizes strong ready banner, fallback ready, and upload failures', () => {
  // Real Facebook completion banner ("你的 Reels 可以安全发布了！") -> strong ready even if player has progressbar
  const strongReady = classifyReelUploadState({
    text: '创建 Reels\n你的 Reels 可以安全发布了！\n版权检查未发现问题',
    visibleProgress: true,
    hasCoverBtn: true,
    hasPlayPause: true,
    hasCanvasOrVideo: true,
    inFlightUploads: 0,
    nextOrShareEnabled: true,
    elapsedMs: 3200,
    sawNetworkUpload: true,
    sinceLastNetworkMs: 2600,
  });
  assert.equal(strongReady.state, 'ready');
  assert.equal(strongReady.strong, true);

  // Fallback ready after grace period when cover/preview exists and no uploading/network activity
  const fallbackReady = classifyReelUploadState({
    text: '创建 Reels\n封面\n下一页',
    visibleProgress: false,
    hasCoverBtn: true,
    hasPlayPause: true,
    hasCanvasOrVideo: true,
    inFlightUploads: 0,
    nextOrShareEnabled: true,
    elapsedMs: 6500,
    sawNetworkUpload: true,
    sinceLastNetworkMs: 3000,
  });
  assert.equal(fallbackReady.state, 'ready');
  assert.equal(fallbackReady.strong, false);

  // Upload error strings fail fast
  for (const errText of ['上传失败，请重试', '无法上传此视频', 'Upload failed', 'Video too long']) {
    const failed = classifyReelUploadState({
      text: errText,
      nextOrShareEnabled: true,
      elapsedMs: 5000,
    });
    assert.equal(failed.state, 'failed', `should detect failure for "${errText}"`);
    assert.equal(failed.strong, true);
  }
});

test('V8.1.25: browser.cjs Reels cover modal & upload guards are wired end-to-end', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'browser.cjs'), 'utf8');

  // Cover dialog helper and cleanup exist
  assert.ok(src.includes('async function findReelCoverDialog('), 'missing findReelCoverDialog');
  assert.ok(src.includes('async function dismissReelCoverDialog('), 'missing dismissReelCoverDialog');

  // Exclude background Page cover photo button ("编辑封面照片")
  assert.ok(src.includes('编辑封面照片'), 'must exclude background page cover photo button');
  assert.ok(src.includes('excludePageCoverRe'), 'must pass excludePageCoverRe to findReelButton');

  // Match the exact 2-char "上传" button in Facebook's "选择缩略图" modal
  const uploadReLine = src.match(/const uploadBtnRe\s*=\s*(\/[^;]+\/i);/);
  assert.ok(uploadReLine, 'uploadBtnRe regex missing in tryUploadReelCover');
  const uploadRe = eval(uploadReLine[1]);
  assert.equal(uploadRe.test('上传'), true, 'uploadBtnRe must match exact 2-char "上传"');
  assert.equal(uploadRe.test('Upload'), true, 'uploadBtnRe must match "Upload"');
  assert.equal(uploadRe.test('上传图片'), true, 'uploadBtnRe must match "上传图片"');

  // Wait for 保存 button to enable (checking aria-disabled) and modal to close, plus dismiss in finally
  assert.ok(src.includes('isButtonReallyEnabled'), 'missing aria-disabled aware enabled check for 保存');
  assert.ok(src.includes('Reels 封面已上传，点击保存封面'), 'missing 保存 click step');
  assert.ok(src.includes('await dismissReelCoverDialog(page,'), 'must dismiss cover dialog in finally if unsaved');

  // Network rupload tracking & scoped video input & pre-submit uploading check
  assert.ok(src.includes('rupload\\.facebook\\.com'), 'must track rupload.facebook.com upload requests');
  assert.ok(src.includes("'[role=\"form\"] input[type=\"file\"]'"), 'must prefer [role="form"] video input over background inputs');
  assert.ok(src.includes('stableReadyTicks >= 3'), 'must require 3 consecutive stable ticks for non-strong ready');
  assert.ok(src.includes('stillUploading'), 'must verify video is not still uploading before clicking 发布');
});
