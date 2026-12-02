'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createDomain, defaultState, validateState, driveId, driveIds, splitDriveEntries} = require('../src/main/domain.cjs');
const {parseImport} = require('../src/main/imports.cjs');
const {MediaService} = require('../src/main/media.cjs');

const ROOT = path.resolve(__dirname, '..');

function memoryStore(initial) {
  let current = structuredClone(initial || defaultState());
  return {
    read: () => structuredClone(current),
    update: (_label, fn) => {
      const next = structuredClone(current);
      fn(next);
      validateState(next);
      current = next;
    },
  };
}

// 1x1 PNG bytes
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=', 'base64');
const TINY_PNG_2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('V8.1.15: Google Sheet single cell with 2+ Drive links parses, syncs all images, and snapshots onto job', async () => {
  const cellNewline = 'https://drive.google.com/file/d/1ABCdefGHIjklMNOpq1/view\nhttps://drive.google.com/file/d/2XYZuvwRSTopqLMNpq2/view';
  const cellComma = 'https://drive.google.com/file/d/1ABCdefGHIjklMNOpq1/view, https://drive.google.com/file/d/2XYZuvwRSTopqLMNpq2/view';
  const cellConcat = 'https://drive.google.com/file/d/1ABCdefGHIjklMNOpq1/viewhttps://drive.google.com/file/d/2XYZuvwRSTopqLMNpq2/view';

  assert.deepEqual(driveIds(cellNewline), ['1ABCdefGHIjklMNOpq1', '2XYZuvwRSTopqLMNpq2']);
  assert.deepEqual(driveIds(cellComma), ['1ABCdefGHIjklMNOpq1', '2XYZuvwRSTopqLMNpq2']);
  assert.deepEqual(driveIds(cellConcat), ['1ABCdefGHIjklMNOpq1', '2XYZuvwRSTopqLMNpq2']);
  assert.equal(splitDriveEntries(cellNewline).length, 2);
  assert.equal(driveId('https://drive.google.com/file/d/1ABCdefGHIjklMNOpq1/view'), '1ABCdefGHIjklMNOpq1');

  // Import CSV with multi-link cell
  const csv = `引导语,Google Drive素材链接\n"双图测试","${cellNewline}"`;
  const parsed = parseImport('posts', csv);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.rows.length, 1);

  // Sync both images via MediaService
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'starflow-v8115-'));
  try {
    const store = memoryStore();
    const domain = createDomain(store);
    const savedPost = domain.saveEntity('posts', parsed.rows[0]);
    const downloads = [];
    const media = new MediaService({
      store,
      dataDir: tmpDir,
      google: {
        download: async url => {
          downloads.push(url);
          const isSecond = url.includes('2XYZuvw');
          return {bytes: isSecond ? TINY_PNG_2 : TINY_PNG, name: isSecond ? 'img2.png' : 'img1.png', mime: 'image/png', thumbnail: '', thumbnailToken: ''};
        },
      },
      vault: {redact: v => String(v), getKeys: () => ({})},
      imageTools: {thumbnail: async b => b},
      emit: () => {},
      catalog: {items: []},
    });
    const synced = await media.ensurePost(savedPost.id);
    assert.equal(downloads.length, 2, 'should download both images');
    assert.equal(synced.mediaIds.length, 2, 'post should record both mediaIds');
    assert.equal(synced.mediaId, synced.mediaIds[0]);

    // Schedule job snapshots both mediaIds
    const page = domain.saveEntity('pages', {id: '900000000000102', name: 'Test Page'});
    const acc = domain.saveEntity('accounts', {name: 'Acc1', email: 'a@test.com'});
    domain.setBindings(page.id, [acc.id]);
    const jobs = domain.createJobs({
      entries: [{post: savedPost.id, page: page.id, target: '@page', account: acc.id}],
      startAt: new Date(Date.now() + 600000).toISOString(),
      intervalMinutes: 15,
      mode: 'automatic',
    });
    assert.deepEqual(jobs[0].assetMediaIds, synced.mediaIds);
    assert.deepEqual(jobs[0].originalMediaIds, synced.mediaIds);
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});

test('V8.1.15: deletePosts with force:true deletes selected posts along with old jobs & records while protecting running jobs', () => {
  const s = defaultState();
  s.pages.push({id: '900000000000102', name: 'Page', url: 'https://www.facebook.com/900000000000102'});
  s.posts.push(
    {id: 'p1', foreign: 'Used by record', zh: '', guideNo: '', promo: '', bgId: '', drive: '', aiLabel: true},
    {id: 'p2', foreign: 'Used by running job', zh: '', guideNo: '', promo: '', bgId: '', drive: '', aiLabel: true},
    {id: 'p3', foreign: 'Unused', zh: '', guideNo: '', promo: '', bgId: '', drive: '', aiLabel: true}
  );
  s.records.push({
    id: 'rec_1', page: '900000000000102', post: 'p1', target: '@page', account: '',
    link: 'https://www.facebook.com/900000000000102/posts/1234567890/',
    published: new Date().toISOString(), captured: '', likes: null, comments: null, shares: null, history: [], source: 'test',
  });
  s.jobs.push({
    id: 'job_run', page: '900000000000102', post: 'p2', target: '@page', account: '',
    status: 'running', mode: 'automatic', time: new Date().toISOString(), caption: 'Used by running job',
  });
  const store = memoryStore(s);
  const domain = createDomain(store);
  const res = domain.deletePosts(['p1', 'p2', 'p3'], {force: true});
  assert.equal(res.deleted, 2);
  assert.deepEqual(res.deletedIds.sort(), ['p1', 'p3']);
  assert.deepEqual(res.keptIds, ['p2']);
  assert.equal(res.removedRecords, 1);
  assert.equal(store.read().posts.map(p => p.id).join(','), 'p2');
});

test('V8.1.15: account role (用途) is completely optional', () => {
  const store = memoryStore();
  const domain = createDomain(store);
  const saved = domain.saveEntity('accounts', {name: 'NoRoleAccount', email: 'norole@example.com'});
  assert.equal(saved.role, '');

  const csv = '账号名称,登录用户名,Facebook账号ID\n测试号,user@example.com,615500112233';
  const parsed = parseImport('accounts', csv);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.rows[0].role, '');
});

test('V8.1.15/V8.1.16: rebranded to Nexora Studio with zero native date/time inputs and zero Muse Publish brand text in renderer', () => {
  const rendererDir = path.join(ROOT, 'src/renderer');
  const files = fs.readdirSync(rendererDir).filter(f => /\.(jsx|mjs)$/.test(f));
  for (const file of files) {
    const src = fs.readFileSync(path.join(rendererDir, file), 'utf8');
    assert.equal(src.includes('type="date"'), false, `${file} must not use native input type="date"`);
    assert.equal(src.includes('type="time"'), false, `${file} must not use native input type="time"`);
    assert.equal(src.includes('Muse Publish'), false, `${file} must not show old Muse Publish brand`);
    assert.equal(src.includes('MUSE PUBLISH'), false, `${file} must not show old MUSE PUBLISH brand`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.50');
  assert.equal(pkg.build.productName, 'Nexora Studio');
  assert.equal(pkg.build.nsis.shortcutName, 'Nexora Studio');
});
