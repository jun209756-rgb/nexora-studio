'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {parseImport} = require('../src/main/imports.cjs');
const {driveIds} = require('../src/main/domain.cjs');
const {fetchSafe, GOOGLE} = require('../src/main/network.cjs');
const {mediaVerificationCandidates} = require('../src/main/browser-selectors.cjs');
const {visualFill} = require('../src/main/browser-visual.cjs');

const ROOT = path.resolve(__dirname, '..');

test('V8.1.16: posts sheet with 分组 column + empty caption + 2 newline-separated Drive links parses cleanly', () => {
  const csv = [
    '分组,引导语,中文引导语,引导语编号（可选）,推广链接（可选）,背景图ID（可选）,Google Drive 素材链接（可选）',
    '日常祷告,,,,,,"https://drive.google.com/file/d/1ABCdefGHIjklMNOpqr1/view?usp=sharing\nhttps://drive.google.com/file/d/2XYZuvwRSTopqLMNijk2/view?usp=sharing"',
  ].join('\r\n');
  const parsed = parseImport('posts', csv);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].group, '日常祷告');
  assert.equal(parsed.rows[0].foreign, '');
  assert.deepEqual(driveIds(parsed.rows[0].drive), ['1ABCdefGHIjklMNOpqr1', '2XYZuvwRSTopqLMNijk2']);
});

test('V8.1.16: fetchSafe retries transient GET network failure once and surfaces readable cause', async () => {
  let calls = 0;
  const ok = await fetchSafe('https://docs.google.com/spreadsheets/d/abc/export?format=csv&gid=0', {
    hosts: GOOGLE,
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        const err = new TypeError('fetch failed');
        err.cause = {code: 'ECONNRESET'};
        throw err;
      }
      return new Response('a,b\n1,2', {status: 200});
    },
  });
  assert.equal(calls, 2);
  assert.equal(ok.bytes.toString('utf8'), 'a,b\n1,2');

  await assert.rejects(
    fetchSafe('https://docs.google.com/spreadsheets/d/abc/export?format=csv&gid=0', {
      hosts: GOOGLE,
      fetchImpl: async () => {
        const err = new TypeError('fetch failed');
        err.cause = {code: 'ETIMEDOUT'};
        throw err;
      },
    }),
    /无法连接远程服务（ETIMEDOUT）/
  );
});

test('V8.1.16: mediaVerificationCandidates supports multi-image posts when expectedImageCount > 1', () => {
  const page = {id: '111', url: 'https://www.facebook.com/111'};
  const job = {target: '777', page: '111'};
  const link = 'https://www.facebook.com/groups/777/posts/999/';
  const img1 = 'https://scontent.xx.fbcdn.net/v/photo1.jpg';
  const img2 = 'https://scontent.xx.fbcdn.net/v/photo2.jpg';
  const scan = {
    articles: [{
      authorLinks: ['https://www.facebook.com/111'],
      postLinks: [link],
      recentPostLinks: [link],
      images: [img1, img2],
    }],
  };
  assert.equal(mediaVerificationCandidates({scan, job, page, beforeLinks: []}).length, 0);
  const multi = mediaVerificationCandidates({scan, job, page, beforeLinks: [], expectedImageCount: 2});
  assert.equal(multi.length, 1);
  assert.equal(multi[0].link, link);
  assert.deepEqual(multi[0].images, [img1, img2]);
});

test('V8.1.16: visualFill falls back cleanly when an overlay intercepts pointer events', async () => {
  let filled = '';
  let focused = false;
  const page = {mouse: {move: async () => {}}, evaluate: async () => {}};
  const target = {
    scrollIntoViewIfNeeded: async () => {},
    boundingBox: async () => ({x: 10, y: 10, width: 100, height: 30}),
    click: async () => { throw new Error('locator.click: Timeout 7000ms exceeded. subtree intercepts pointer events'); },
    focus: async () => { focused = true; },
    fill: async v => { filled = v; },
  };
  await visualFill(page, target, 'user@example.com', {settings: {showBrowserWindow: true, operationPaceMs: 0}});
  assert.equal(focused, true);
  assert.equal(filled, 'user@example.com');
});

test('V8.1.16: Nexora Studio rebrand complete & 发布记录/数据采集 merged into one sidebar entry', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'App.jsx'), 'utf8');
  assert.equal(appSrc.includes("['collect'"), false, 'sidebar should not have separate duplicate collect menu item');
  assert.equal(appSrc.includes("['records','records','发布记录与采集']"), true);
  assert.equal(appSrc.includes('Nexora'), true);
  assert.equal(appSrc.includes('StarFlow'), false);
  assert.equal(appSrc.includes('星航智发'), false);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.58');
  assert.equal(pkg.build.productName, 'Nexora Studio');
  assert.equal(pkg.build.win.executableName, 'NexoraStudio');
  assert.equal(pkg.build.nsis.artifactName, 'NexoraStudio-Setup-${version}.${ext}');
});
