'use strict';
// V8.1.11 A 路测试: 发布阶段机与提交状态机 (纯函数 + 模拟)。
// 只用假任务对象/假编辑器快照/临时文件, 不启动浏览器、不发帖、
// 不碰网络、不碰真实数据库。测试名里的“模拟”指的就是这些假夹具。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createPublishStageTracker,
  withStageTimeout,
  StageTimeoutError,
  assessComposerUploadState,
  assessLocalUploadFile,
  inspectLocalUploadFile,
  waitForComposerUploadState,
  resolveSubmissionState,
  PUBLISH_STAGES_WEB,
  PUBLISH_STAGES_COLOR_BG,
  PUBLISH_STAGE_LABELS,
  PUBLISH_STAGE_TIMEOUTS_MS,
  buildPublishDetailLog,
} = require('../src/main/browser.cjs');

function fakeLogger() {
  const lines = [];
  return {lines, info: (msg, json) => lines.push({level: 'info', msg, json}), error: (msg, json) => lines.push({level: 'error', msg, json})};
}

// ---------- 阶段机: 两条路是分开的阶段序列 ----------

test('模拟: 普通图文与彩色背景是两条分开的阶段序列, 不是一个含糊的“正在发布”', () => {
  assert.deepEqual(PUBLISH_STAGES_WEB, ['open-editor', 'fill-caption', 'upload-media', 'verify-submit-ready', 'submit-publish', 'fetch-link', 'postcheck', 'close-browser']);
  assert.deepEqual(PUBLISH_STAGES_COLOR_BG, ['adapter-publish', 'postcheck', 'close-browser']);
  assert.ok(!PUBLISH_STAGES_COLOR_BG.includes('open-editor'));
  assert.ok(!PUBLISH_STAGES_COLOR_BG.includes('fill-caption'));
  assert.ok(!PUBLISH_STAGES_COLOR_BG.includes('submit-publish'));
  assert.ok(!PUBLISH_STAGES_COLOR_BG.includes('fetch-link'));
  for (const stage of [...PUBLISH_STAGES_WEB, ...PUBLISH_STAGES_COLOR_BG]) {
    assert.equal(typeof PUBLISH_STAGE_LABELS[stage], 'string');
    assert.ok(PUBLISH_STAGE_LABELS[stage].length > 0);
    assert.ok(Number.isFinite(PUBLISH_STAGE_TIMEOUTS_MS[stage]) && PUBLISH_STAGE_TIMEOUTS_MS[stage] > 0, stage + ' 应有正数超时');
  }
  // 每阶段都有超时, 绝不无限卡住。
  assert.equal(PUBLISH_STAGE_TIMEOUTS_MS['open-editor'], 60000);
  assert.equal(PUBLISH_STAGE_TIMEOUTS_MS['upload-media'], 120000);
  assert.equal(PUBLISH_STAGE_TIMEOUTS_MS['adapter-publish'], 180000);
  assert.equal(PUBLISH_STAGE_TIMEOUTS_MS['close-browser'], 30000);
});

test('模拟: 阶段 tracker 进出都记日志, 任务对象只存可克隆的纯数据', () => {
  const logger = fakeLogger();
  const task = {id: 'task-sim-1', jobId: 'job-sim-1'};
  const stages = createPublishStageTracker({task, jobId: 'job-sim-1', logger});
  stages.enter('open-editor');
  assert.equal(task.publishStage.current, 'open-editor');
  assert.equal(stages.current(), 'open-editor');
  const record = stages.exit('open-editor', true, {visible: true});
  assert.equal(record.stage, 'open-editor');
  assert.equal(record.ok, true);
  assert.ok(record.durationMs >= 0);
  assert.equal(task.publishStageLog.length, 1);
  assert.equal(task.publishStageLog[0].stage, 'open-editor');
  assert.equal(task.publishStage.current, '');
  // structuredClone 能过 (listTasks 会克隆任务对象)。
  assert.doesNotThrow(() => structuredClone(task));
  const starts = logger.lines.filter(l => l.msg === '发布阶段开始');
  const ends = logger.lines.filter(l => l.msg === '发布阶段结束');
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  assert.equal(JSON.parse(starts[0].json).stage, 'open-editor');
  assert.equal(JSON.parse(ends[0].json).ok, true);
});

test('模拟: 阶段失败退出记 ok=false, 供诊断区分成功/失败阶段', () => {
  const task = {id: 'task-sim-2'};
  const stages = createPublishStageTracker({task, logger: fakeLogger()});
  stages.enter('upload-media');
  const record = stages.exit('upload-media', false, {error: '上传失败'});
  assert.equal(record.ok, false);
  assert.equal(task.publishStageLog[0].ok, false);
  assert.equal(task.publishStageLog[0].detail.error, '上传失败');
});

// ---------- withStageTimeout ----------

test('模拟: withStageTimeout 按时 resolve, 不误判超时', async () => {
  const value = await withStageTimeout(Promise.resolve('ok'), 1000, 'fill-caption');
  assert.equal(value, 'ok');
});

test('模拟: 阶段超时抛 StageTimeoutError, 任务失败不无限卡住', async () => {
  const never = new Promise(() => {});
  await assert.rejects(
    () => withStageTimeout(never, 5, 'upload-media'),
    (error) => {
      assert.ok(error instanceof StageTimeoutError);
      assert.equal(error.stage, 'upload-media');
      assert.equal(error.timeoutMs, 5);
      assert.equal(error.code, 'failed');
      assert.match(error.message, /正在上传图片/);
      assert.match(error.message, /5 毫秒/);
      return true;
    },
  );
});

// ---------- 编辑器上传状态 ----------

test('模拟: assessComposerUploadState 只认明确信号', () => {
  // 有失败提示文本即失败。
  const failed = assessComposerUploadState({imageCount: 1, hasProgress: false, hasError: true, errorText: '上传失败，请重试'});
  assert.equal(failed.state, 'failed');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /上传失败/);
  // 有图片且无进度条即就绪。
  const ready = assessComposerUploadState({imageCount: 2, hasProgress: false, hasError: false});
  assert.equal(ready.state, 'ready');
  assert.equal(ready.ok, true);
  // 有图片但进度条还在转 = 仍在上传。
  assert.equal(assessComposerUploadState({imageCount: 1, hasProgress: true}).state, 'uploading');
  // 没图片没进度 = 仍在上传。
  assert.equal(assessComposerUploadState({imageCount: 0, hasProgress: false}).state, 'uploading');
  // 到时间上限仍未就绪 = 超时。
  const timedOut = assessComposerUploadState({imageCount: 0, hasProgress: false, elapsedMs: 120000, timeoutMs: 120000});
  assert.equal(timedOut.state, 'timeout');
  assert.equal(timedOut.ok, false);
});

test('模拟: waitForComposerUploadState 轮询假编辑器: 就绪 / 失败提示 / 超时', async () => {
  const noSleep = async () => {};
  const readyDialog = {evaluate: async () => ({imageCount: 1, hasProgress: false, text: 'some text'})};
  const ready = await waitForComposerUploadState(readyDialog, {timeoutMs: 5000, pollMs: 5, sleep: noSleep});
  assert.equal(ready.state, 'ready');
  assert.equal(ready.ok, true);
  assert.equal(ready.imageCount, 1);

  const failedDialog = {evaluate: async () => ({imageCount: 0, hasProgress: false, text: '上传失败，请重试'})};
  const failed = await waitForComposerUploadState(failedDialog, {timeoutMs: 5000, pollMs: 5, sleep: noSleep});
  assert.equal(failed.state, 'failed');
  assert.equal(failed.ok, false);

  const stuckDialog = {evaluate: async () => ({imageCount: 0, hasProgress: true, text: ''})};
  const timedOut = await waitForComposerUploadState(stuckDialog, {timeoutMs: 30, pollMs: 5, sleep: noSleep});
  assert.equal(timedOut.state, 'timeout');
  assert.equal(timedOut.ok, false);
});

// ---------- 本地上传文件校验 ----------

test('模拟: assessLocalUploadFile / inspectLocalUploadFile 在上传前拦截问题文件', () => {
  assert.equal(assessLocalUploadFile({exists: false, sizeBytes: 0, mime: 'image/jpeg'}).ok, false);
  assert.match(assessLocalUploadFile({exists: false, sizeBytes: 0, mime: 'image/jpeg'}).error, /不存在/);
  assert.equal(assessLocalUploadFile({exists: true, sizeBytes: 0, mime: 'image/jpeg'}).ok, false);
  assert.match(assessLocalUploadFile({exists: true, sizeBytes: 0, mime: 'image/jpeg'}).error, /为空/);
  assert.equal(assessLocalUploadFile({exists: true, sizeBytes: 10, mime: 'image/jpeg', sniffedMime: ''}).ok, false);
  assert.match(assessLocalUploadFile({exists: true, sizeBytes: 10, mime: 'image/jpeg', sniffedMime: ''}).error, /不是图片格式/);
  assert.equal(assessLocalUploadFile({exists: true, sizeBytes: 10, mime: 'image/jpeg', sniffedMime: 'image/png'}).ok, true);
  // 视频只验存在且非空, 不解码。
  assert.equal(assessLocalUploadFile({exists: true, sizeBytes: 10, mime: 'video/mp4', sniffedMime: ''}).ok, true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v8111-stages-'));
  try {
    const missing = inspectLocalUploadFile(path.join(dir, 'nope.jpg'), {assetMime: 'image/jpeg'});
    assert.equal(missing.ok, false);
    const emptyPath = path.join(dir, 'empty.jpg');
    fs.writeFileSync(emptyPath, Buffer.alloc(0));
    assert.equal(inspectLocalUploadFile(emptyPath, {assetMime: 'image/jpeg'}).ok, false);
    const textPath = path.join(dir, 'fake.jpg');
    fs.writeFileSync(textPath, Buffer.from('this is not an image at all', 'utf8'));
    const badHeader = inspectLocalUploadFile(textPath, {assetMime: 'image/jpeg'});
    assert.equal(badHeader.ok, false);
    assert.match(badHeader.error, /不是图片格式/);
    // 真实 PNG 文件头 (89 50 4E 47...) 应通过。
    const pngPath = path.join(dir, 'real.png');
    fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    const good = inspectLocalUploadFile(pngPath, {assetMime: 'image/png'});
    assert.equal(good.ok, true);
    assert.ok(good.sizeBytes > 0);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

// ---------- 提交状态机 ----------

test('模拟: resolveSubmissionState 三态: 默认未提交 / 已提交 / 结果未确认都算已确认提交', () => {
  assert.deepEqual(resolveSubmissionState({task: {}, job: {}}), {state: 'not-submitted', confirmed: false, method: ''});
  assert.deepEqual(
    resolveSubmissionState({task: {publishSubmission: {state: 'submitted', confirmed: true, method: 'web-composer'}}, job: {}}),
    {state: 'submitted', confirmed: true, method: 'web-composer'},
  );
  const unknown = resolveSubmissionState({task: {publishSubmission: {state: 'submitted-unknown', confirmed: true, method: 'color-post-adapter'}}, job: {}});
  assert.equal(unknown.state, 'submitted-unknown');
  assert.equal(unknown.confirmed, true);
  const notSubmitted = resolveSubmissionState({task: {publishSubmission: {state: 'not-submitted', confirmed: false, method: 'color-post-adapter'}}, job: {}});
  assert.equal(notSubmitted.confirmed, false);
  // 旧任务行只有 submissionAttemptedAt 时按“已提交”保守处理 (不能反推为未提交)。
  const legacy = resolveSubmissionState({task: {submissionAttempted: true}, job: {submissionAttemptedAt: '2026-11-29T12:00:00.000Z'}});
  assert.equal(legacy.state, 'submitted');
  assert.equal(legacy.confirmed, true);
});

// ---------- publishResult 不再“无链接即已提交” ----------

function detailJob(overrides = {}) {
  return {id: 'job-sim-1', bgId: '203233500491412', publishMode: 'bg_text_image', caption: 'Амин', status: 'failed', originalMediaId: 'media-1', ...overrides};
}

test('模拟: buildPublishDetailLog —— 传图失败写 not-submitted, 绝不写 submitted-link-unconfirmed', () => {
  // 2026-11-29 12:22 job_5f906f2c 的回归: 传图无 photoID, 根本没发帖。
  const detail = buildPublishDetailLog({
    task: {id: 'task-sim-3', publishSubmission: {state: 'not-submitted', confirmed: false, method: 'color-post-adapter'}},
    job: detailJob({status: 'failed'}),
    link: '',
    postcheck: null,
    closeResult: 'closed',
    submissionState: 'not-submitted',
  });
  assert.equal(detail.publishResult, 'not-submitted');
  assert.equal(detail.submissionState, 'not-submitted');
  assert.equal(detail.dbWriteResult, 'not-written');
  assert.equal(detail.publishedLink, '');
});

test('模拟: buildPublishDetailLog —— 已提交无链接才写 submitted-link-unconfirmed; 结果未确认写 submitted-unknown; 有链接写 published-link-saved', () => {
  const submitted = buildPublishDetailLog({
    task: {id: 'task-sim-4', publishSubmission: {state: 'submitted', confirmed: true, method: 'web-composer'}},
    job: detailJob({status: 'needs_review', submissionAttemptedAt: '2026-11-29T12:00:00.000Z'}),
    link: '',
    submissionState: 'submitted',
  });
  assert.equal(submitted.publishResult, 'submitted-link-unconfirmed');

  const unknown = buildPublishDetailLog({
    task: {id: 'task-sim-5', publishSubmission: {state: 'submitted-unknown', confirmed: true, method: 'color-post-adapter'}},
    job: detailJob({status: 'needs_review', submissionAttemptedAt: '2026-11-29T12:00:00.000Z'}),
    link: '',
    submissionState: 'submitted-unknown',
  });
  assert.equal(unknown.publishResult, 'submitted-unknown');

  const saved = buildPublishDetailLog({
    task: {id: 'task-sim-6', publishSubmission: {state: 'submitted', confirmed: true, method: 'color-post-adapter'}},
    job: detailJob({status: 'posted', link: 'https://www.facebook.com/900000000000102/posts/123'}),
    link: 'https://www.facebook.com/900000000000102/posts/123',
    submissionState: 'submitted',
  });
  assert.equal(saved.publishResult, 'published-link-saved');
  assert.equal(saved.dbWriteResult, 'written');
});
