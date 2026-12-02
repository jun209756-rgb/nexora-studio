'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createDomain,
  defaultState,
  validateState,
  PUBLISH_MODES,
  PUBLISH_MODE_LABELS,
  normalizePublishModeInput,
  checkPostForScheduling,
  validateCoverLink,
} = require('../src/main/domain.cjs');
const { parseImport, templates } = require('../src/main/imports.cjs');
const { openStore } = require('../src/main/store.cjs');
const { MediaService } = require('../src/main/media.cjs');

// Minimal valid 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000002050102a71d7e730000000049454e44ae426082',
  'hex'
);
// Minimal MP4 ftyp header bytes recognized by media sniff()
const TINY_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
  0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
]);

test('V8.1.20: PUBLISH_MODES includes reels and normalizePublishModeInput maps all Chinese/English sheet values', () => {
  assert.ok(PUBLISH_MODES.includes('reels'));
  assert.equal(PUBLISH_MODE_LABELS.reels, '6 Reels');

  assert.equal(normalizePublishModeInput('Reels'), 'reels');
  assert.equal(normalizePublishModeInput('reels'), 'reels');
  assert.equal(normalizePublishModeInput('reels帖文'), 'reels');
  assert.equal(normalizePublishModeInput('Reels短视频'), 'reels');
  assert.equal(normalizePublishModeInput('短视频'), 'reels');
  assert.equal(normalizePublishModeInput('视频'), 'video');
  assert.equal(normalizePublishModeInput('视频帖'), 'video');
  assert.equal(normalizePublishModeInput('图文'), 'text_image');
  assert.equal(normalizePublishModeInput('图片'), 'image');
  assert.equal(normalizePublishModeInput('文字贴'), 'text');
  assert.equal(normalizePublishModeInput('文字帖'), 'text');
  assert.equal(normalizePublishModeInput('纯文字'), 'text');
  assert.equal(normalizePublishModeInput('合成图'), 'local_composite');
  assert.equal(normalizePublishModeInput('本地拼接'), 'local_composite');
  assert.equal(normalizePublishModeInput('彩色背景文字'), 'bg_text');
  assert.equal(normalizePublishModeInput('彩色背景图文'), 'local_composite');
  assert.equal(normalizePublishModeInput(''), '');
  assert.equal(normalizePublishModeInput('unknown_mode_xyz'), null);
});

test('V8.1.20: Google Sheet with 分组 / 帖文类型 / 封面 / 备注 parses cleanly into posts', () => {
  assert.ok(templates.posts.headers.some(h => h.includes('帖文类型')));
  assert.ok(templates.posts.headers.some(h => h.includes('封面')));

  const tsv = [
    '分组\t帖文类型\t引导语\t中文引导语\t引导语编号（可选）\t推广链接（可选）\t背景图ID（可选）\t封面\tGoogle Drive 素材链接（可选）\t备注',
    '正统之光\tReels\tBlessings today\t今日祝福\tR001\t\t\thttps://drive.google.com/file/d/COVER1234567890/view\thttps://drive.google.com/file/d/VIDEO1234567890/view\t专页主推 Reels',
    '正统之光\t视频\tWatch this\t看视频\tV001\t\t\t\thttps://drive.google.com/file/d/VIDEO2234567890/view\t普通视频',
    '未分组\t图文\tHello world\t你好世界\tT001\t\t\t\thttps://drive.google.com/file/d/IMAGE1234567890/view\t图文贴',
    '\t文字贴\tPure text post\t纯文字\tTXT1\t\t\t\t\t纯文字备注',
    '\t合成图\tComposite text\t合成图参考\tC001\t\t168094414044546\t\thttps://drive.google.com/file/d/IMAGE2234567890/view\t合成图',
  ].join('\n');

  const parsed = parseImport('posts', tsv);
  assert.equal(parsed.errors.length, 0, JSON.stringify(parsed.errors));
  assert.equal(parsed.rows.length, 5);

  assert.equal(parsed.rows[0].publishMode, 'reels');
  assert.equal(parsed.rows[0].publishModeSource, 'manual');
  assert.equal(parsed.rows[0].cover, 'https://drive.google.com/file/d/COVER1234567890/view');
  assert.equal(parsed.rows[0].note, '专页主推 Reels');
  assert.equal(parsed.rows[0].group, '正统之光');

  assert.equal(parsed.rows[1].publishMode, 'video');
  assert.equal(parsed.rows[2].publishMode, 'text_image');
  assert.equal(parsed.rows[3].publishMode, 'text');
  assert.equal(parsed.rows[4].publishMode, 'local_composite');
});

test('V8.1.20: Reels requires video material for scheduling & validates cover link', () => {
  assert.match(checkPostForScheduling({ publishMode: 'reels', publishModeSource: 'manual', foreign: 'hi' }), /Reels/);
  assert.equal(checkPostForScheduling({ publishMode: 'reels', publishModeSource: 'manual', drive: 'https://drive.google.com/file/d/VIDEO1234567890/view' }), '');
  assert.equal(validateCoverLink('https://drive.google.com/file/d/COVER1234567890/view'), 'https://drive.google.com/file/d/COVER1234567890/view');
  assert.throws(() => validateCoverLink('http://insecure.example.com/a.jpg'));
});

test('V8.1.20: media.ensurePost downloads & caches Reels coverMedia and snapshots assetCover onto jobs', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8120-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = await openStore({ dataDir: dir, defaultState, validate: validateState });
  t.after(() => store.close());
  const domain = createDomain(store);
  const fakeGoogle = {
    async download(source) {
      if (String(source).includes('COVER')) {
        return { bytes: TINY_PNG, name: 'cover.png', mime: 'image/png', thumbnail: '', thumbnailToken: '' };
      }
      return { bytes: TINY_MP4, name: 'reel.mp4', mime: 'video/mp4', thumbnail: '', thumbnailToken: '' };
    },
  };
  const fakeImageTools = {
    async thumbnail(bytes) { return bytes; },
    async videoThumbnail() { return TINY_PNG; },
  };
  const media = new MediaService({
    dataDir: dir,
    store,
    google: fakeGoogle,
    vault: { redact: s => String(s || ''), getKeys: () => ({}) },
    imageTools: fakeImageTools,
  });

  const post = domain.saveEntity('posts', {
    group: '正统之光',
    publishMode: 'Reels',
    foreign: 'Reel caption',
    cover: 'https://drive.google.com/file/d/COVER1234567890/view',
    drive: 'https://drive.google.com/file/d/VIDEO1234567890/view',
  });
  assert.equal(post.publishMode, 'reels');

  const synced = await media.ensurePost(post.id);
  assert.ok(synced.mediaId, 'video media cached');
  assert.ok(synced.coverMedia, 'cover media cached');
  assert.ok(synced.thumbMedia, 'thumbnail generated from cover');
  assert.equal(media.exists(synced.coverMedia), true);

  domain.saveEntity('pages', { id: '1234567890', name: 'Test Page' });
  const acc = domain.saveEntity('accounts', { name: 'Acc 1', email: 'a@example.com' });
  domain.setBindings('1234567890', [acc.id]);

  const jobs = domain.createJobs({
    entries: [{ post: post.id, page: '1234567890', target: '@page', account: acc.id }],
    startAt: new Date(Date.now() + 600000).toISOString(),
  });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].publishMode, 'reels');
  assert.equal(jobs[0].assetCover, synced.coverMedia);
  assert.equal(jobs[0].assetCoverSource, 'https://drive.google.com/file/d/COVER1234567890/view');
});

test('V8.1.20: SmartGroupSelect & SmartSelect replace native group/mode selects across UI', () => {
  const pubSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Publishing.jsx'), 'utf8');
  const mgmtSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Management.jsx'), 'utf8');
  const formsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Forms.jsx'), 'utf8');
  const gsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'GroupSelect.jsx'), 'utf8');

  assert.ok(gsSrc.includes('export function SmartGroupSelect'));
  assert.ok(gsSrc.includes('export function SmartSelect'));
  assert.ok(pubSrc.includes('<SmartGroupSelect'));
  assert.ok(mgmtSrc.includes('<SmartGroupSelect'));
  assert.ok(formsSrc.includes('<SmartGroupSelect'));
  assert.ok(formsSrc.includes('<SmartSelect'));
  assert.ok(!pubSrc.includes('className="compact-select group-filter-select"'));
  assert.ok(!mgmtSrc.includes('className="compact-select group-filter-select"'));
});
