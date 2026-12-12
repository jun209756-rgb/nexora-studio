'use strict';
// V8.1.62 回归测试：
// 1. 帖文库 Reels / 视频帖文缩略图始终取帖文实际素材（视频帧），绝不用 Reels 自定义封面顶替；
// 2. 启动后台 repairCoverThumbs 自动把旧版本用封面图生成的 thumbMedia 替换为视频真实缩略图，且不破坏 coverMedia；
// 3. 导入表头识别「中文内容」「中文」「中文翻译」「中文参考」等列名并映射到 post.zh；
// 4. 帖文库卡片使用 PostThumb（不回退 coverMedia）并清晰渲染「中文内容」块。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openStore } = require('../src/main/store.cjs');
const { createDomain, defaultState, validateState } = require('../src/main/domain.cjs');
const { MediaService } = require('../src/main/media.cjs');
const { parseImport } = require('../src/main/imports.cjs');

// 两张内容不同的合法 PNG 字节（用于严格区分“Reels 封面缩略图”与“视频真实帧缩略图”）
const COVER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);
const VIDEO_FRAME_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QzwAEjAwMACSGAwH4x4nPAAAAAElFTkSuQmCC',
  'base64',
);
const TINY_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
  0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
]);

test('V8.1.62 版本号与前端 PostThumb / 中文内容展示代码就位', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.62');

  const uiSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/ui.jsx'), 'utf8');
  assert.ok(uiSrc.includes('export function isLegacyCoverThumb'));
  assert.ok(uiSrc.includes('export function PostThumb'));
  // imageFor 绝不能再回退到 post.coverMedia
  const imageForBlock = uiSrc.slice(uiSrc.indexOf('export function imageFor'), uiSrc.indexOf('export const PUBLISH_MODES'));
  assert.equal(imageForBlock.includes('coverMedia'), false, 'imageFor must not fall back to coverMedia');

  const pubSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/Publishing.jsx'), 'utf8');
  assert.ok(pubSrc.includes('<PostThumb post={post}'));
  assert.ok(pubSrc.includes('function PostZhBlock'));
  assert.ok(pubSrc.includes('<PostZhBlock text={post.zh}/>'));
  assert.match(pubSrc, /中文内容/);
});

test('V8.1.62: Reels 同步生成的 thumbMedia 必须来自视频本身，而不是 Reels 自定义封面', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8162-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = await openStore({ dataDir: dir, defaultState, validate: validateState });
  t.after(() => store.close());
  const domain = createDomain(store);

  const fakeGoogle = {
    async download(source) {
      if (String(source).includes('COVER')) {
        return { bytes: COVER_PNG, name: 'cat-cover.png', mime: 'image/png', thumbnail: '', thumbnailToken: '' };
      }
      return { bytes: TINY_MP4, name: 'demo-reel.mp4', mime: 'video/mp4', thumbnail: '', thumbnailToken: '' };
    },
  };
  let videoThumbCalls = 0;
  let coverThumbCalls = 0;
  const fakeImageTools = {
    async thumbnail(bytes) {
      coverThumbCalls++;
      return bytes;
    },
    async videoThumbnail() {
      videoThumbCalls++;
      return VIDEO_FRAME_PNG;
    },
  };
  const media = new MediaService({
    dataDir: dir,
    store,
    google: fakeGoogle,
    vault: { redact: s => String(s || ''), getKeys: () => ({}) },
    imageTools: fakeImageTools,
  });

  const post = domain.saveEntity('posts', {
    group: '测试分组',
    publishMode: 'Reels',
    foreign: 'Sample foreign caption',
    zh: '这是用于展示在卡片下方的中文内容参考',
    cover: 'https://drive.google.com/file/d/COVER1111111111/view',
    drive: 'https://drive.google.com/file/d/VIDEO2222222222/view',
  });

  const synced = await media.ensurePost(post.id);
  const coverHash = crypto.createHash('sha256').update(COVER_PNG).digest('hex');
  const videoFrameHash = crypto.createHash('sha256').update(VIDEO_FRAME_PNG).digest('hex');

  assert.equal(synced.coverMedia, coverHash, 'coverMedia 仍正常缓存，供 Reels 发布上传');
  assert.equal(synced.thumbMedia, videoFrameHash, 'thumbMedia 必须是视频帧缩略图，不能是封面图');
  assert.equal(synced.thumbSource, synced.mediaId, 'thumbSource 记录实际素材 ID');
  assert.equal(videoThumbCalls, 1);
  assert.equal(coverThumbCalls, 0);
});

test('V8.1.62: repairCoverThumbs 自动修复旧版封面缩略图，不破坏 coverMedia 且幂等', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8162-repair-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = await openStore({ dataDir: dir, defaultState, validate: validateState });
  t.after(() => store.close());
  const domain = createDomain(store);

  let videoThumbCalls = 0;
  const media = new MediaService({
    dataDir: dir,
    store,
    google: {},
    vault: { redact: s => String(s || ''), getKeys: () => ({}) },
    imageTools: {
      async thumbnail(bytes) { return bytes; },
      async videoThumbnail() { videoThumbCalls++; return VIDEO_FRAME_PNG; },
    },
  });

  const videoSaved = media.saveBuffer(TINY_MP4, 'old-reel.mp4', 'video/mp4');
  const coverSaved = media.saveBuffer(COVER_PNG, 'old-cover.png', 'image/png');
  const post = domain.saveEntity('posts', {
    publishMode: 'Reels',
    foreign: 'Old reel post',
    zh: '旧帖文的中文内容',
    cover: 'https://drive.google.com/file/d/COVER3333333333/view',
    drive: 'https://drive.google.com/file/d/VIDEO4444444444/view',
  });

  // 模拟 <= V8.1.61 遗留状态：thumbMedia 是封面图，且无 thumbSource
  store.update('模拟旧版封面缩略图', s => {
    const p = s.posts.find(x => x.id === post.id);
    p.mediaId = videoSaved.id;
    p.mediaIds = [videoSaved.id];
    p.mediaMime = 'video/mp4';
    p.coverMedia = coverSaved.id;
    p.thumbMedia = coverSaved.id;
    delete p.thumbSource;
  });

  domain.saveEntity('pages', { id: '998877665544', name: 'Test Page' });
  const acc = domain.saveEntity('accounts', { name: 'Acc', email: 'a@example.invalid' });
  domain.setBindings('998877665544', [acc.id]);
  const [job] = domain.createJobs({
    entries: [{ post: post.id, page: '998877665544', target: '@page', account: acc.id }],
    startAt: new Date(Date.now() + 600000).toISOString(),
  });
  assert.equal(job.assetThumbMedia, coverSaved.id);

  const r1 = await media.repairCoverThumbs();
  const videoFrameHash = crypto.createHash('sha256').update(VIDEO_FRAME_PNG).digest('hex');
  assert.equal(r1.repaired, 1);
  assert.equal(videoThumbCalls, 1);

  const after = store.read();
  const fixedPost = after.posts.find(x => x.id === post.id);
  const fixedJob = after.jobs.find(x => x.id === job.id);
  assert.equal(fixedPost.thumbMedia, videoFrameHash);
  assert.equal(fixedPost.thumbSource, videoSaved.id);
  assert.equal(fixedPost.coverMedia, coverSaved.id, 'coverMedia 不受影响');
  assert.equal(fixedJob.assetThumbMedia, videoFrameHash, '待发布排帖同步更新为真实视频缩略图');

  // 再次执行应幂等跳过
  const r2 = await media.repairCoverThumbs();
  assert.equal(r2.repaired, 0);
  assert.equal(videoThumbCalls, 1);
});

test('V8.1.62: 帖文导入识别「中文内容」「中文」「中文翻译」「中文参考」列并写入 zh', () => {
  for (const header of ['中文内容', '中文', '中文翻译', '中文参考', '中文引导语']) {
    const csv = `分组,引导语,${header},Google Drive素材链接,帖文类型\n测试组,Foreign text,这里是中文内容测试,https://drive.google.com/file/d/1SyntheticVideoFileId01/view,Reels`;
    const parsed = parseImport('posts', csv);
    assert.equal(parsed.errors.length, 0, `header ${header} should parse cleanly`);
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0].zh, '这里是中文内容测试', `header ${header} must map to row.zh`);
  }
});
