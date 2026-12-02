'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {EventEmitter} = require('node:events');
const {createBrowserService} = require('../src/main/browser.cjs');
const {SELECTORS, postIdentity, samePost, targetMatches, cleanPublishedLink} = require('../src/main/browser-selectors.cjs');

// --- V8.1.1: a photo opened from a group post is that post's page.
// The user's screenshot tab was:
// /photo/?fbid=1097901973286998&set=gm.1209090668358866&id=vanity=255386397062636
const PHOTO_URL = 'https://www.facebook.com/photo/?fbid=1097901973286998&set=gm.1209090668358866&id=vanity=255386397062636';
const POST_URL = 'https://www.facebook.com/groups/255386397062636/posts/1209090668358866/';

test('V8.1.1 photo: group photo viewer maps to the group post', () => {
  assert.deepEqual(postIdentity(PHOTO_URL), {type: 'post', id: '1209090668358866', ownerType: 'group', owner: '255386397062636'});
  assert.equal(samePost(PHOTO_URL, POST_URL), true);
  assert.equal(targetMatches(PHOTO_URL, {target: '255386397062636', page: '106030242480926'}, {id: '106030242480926'}), true);
  assert.equal(cleanPublishedLink(PHOTO_URL), POST_URL);
});

test('V8.1.1 photo: plain photo links and non-group sets stay photos', () => {
  assert.equal(postIdentity('https://www.facebook.com/photo/?fbid=123456789').type, 'photo');
  assert.equal(postIdentity('https://www.facebook.com/photo/?fbid=123&set=gm.999').type, 'photo');
  assert.equal(postIdentity('https://www.facebook.com/photo/?fbid=123&set=a.456&id=789').type, 'photo');
  assert.equal(samePost(PHOTO_URL, 'https://www.facebook.com/groups/255386397062636/posts/1111111111111111/'), false);
});

// --- V8.1.1: the acting ID learned at composer check must take effect
// in the SAME run's submit verification, not only in the next run.
// Replays the logged 20:03 V8.1.0 run: composer verified via the Page slug
// with activePageId 222 != stored Page ID 111; the new post's author link
// is the group member route under 222; media-only image job.
function fixture(t, {verifyImage}) {
  let url = 'https://www.facebook.com/groups/777/', caption = '', published = false;
  const stats = {navigations: [], submits: 0, fills: 0};
  const empty = {count: async () => 0, nth() { return this; }, isVisible: async () => false};
  const one = extra => ({count: async () => 1, nth() { return this; }, isVisible: async () => true, ...extra});
  const button = one({isEnabled: async () => true, click: async () => { stats.submits++; published = true; }});
  const input = one({getAttribute: async () => 'image/png', setInputFiles: async () => {}});
  const dialog = one({evaluate: async fn => { // V8.1.11: 上传状态探针按 fn.name 分发 (与 articleScan 同款): 探针要编辑器里的图片数/进度条/失败提示; 其他 evaluate 调用 (身份核对) 仍返回作者链接。
    if (typeof fn === 'function' && fn.name === 'composerUploadProbe') return {imageCount: 1, hasProgress: false, text: ''};
    return {authorLinks: ['https://www.facebook.com/MyActualPage'], authorNames: ['Страница']}; }, locator: sel => sel === 'input[type="file"]' ? input : empty, getByRole: () => button});
  const editor = one({fill: async text => { stats.fills++; caption = text; }, innerText: async () => caption, locator: () => dialog});
  const link = 'https://www.facebook.com/groups/777/posts/999/', img = 'https://scontent.fbcdn.net/test-image.jpg';
  const page = {url: () => url, goto: async next => { stats.navigations.push(next); url = next; }, bringToFront: async () => {}, keyboard: {press: async () => {}}, getByRole: () => empty,
    locator: sel => sel === 'body' ? one({innerText: async () => 'Facebook'}) : sel === SELECTORS.authenticated ? one({}) : sel === SELECTORS.editor ? editor : empty,
    evaluate: async () => published ? {articles: [{authorLinks: ['https://www.facebook.com/groups/777/user/222/'], body: '', postLinks: [link], links: [link], recentPostLinks: [link], images: [img]}]} : {articles: []}};
  const context = new EventEmitter(); Object.assign(context, {pages: () => [page], newPage: async () => page, setDefaultTimeout: () => {}, close: async () => {}, cookies: async () => [{name: 'c_user', value: '500'}, {name: 'i_user', value: '222'}]});
  const data = {accounts: [{id: 'acct', name: '账号备注', fbid: '500'}], pages: [{id: '111', name: '我的中文备注', fbName: 'Страница', url: 'https://www.facebook.com/MyActualPage'}], groups: [{id: '777', name: '小组'}], posts: [{id: 'p', foreign: '仅本地测试'}], jobs: [{id: 'job', post: 'p', page: '111', target: '777', account: 'acct', caption: '', mode: 'automatic', status: 'armed', armedAt: new Date().toISOString(), assetMedia: 'image-fixture', assetMime: 'image/webp'}], records: [], pools: [{page: '111', group: '777'}], bindings: [{page: '111', account: 'acct'}], settings: {showBrowserWindow: false}};
  const store = {read: () => structuredClone(data), update: (_label, fn) => fn(data)};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-811-'));
  const file = path.join(dir, 'fixture.png'); fs.writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')); // V8.1.11: 真实 1x1 PNG 魔数, 上传前文件头校验要认得出它是图片。
  const service = createBrowserService({store, dataDir: dir, vault: {getAccount: async () => ({}), redact: String}, media: {pathFor: async () => file, verifyPublishedImage: verifyImage}, launchContext: async () => context, sleep: async () => {}});
  t.after(async () => { await service.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  return {service, data, stats, link};
}

test('V8.1.1 acting ID: media-only image post by the acting profile confirms in the same run', async t => {
  let proofs = 0;
  const {service, data, stats, link} = fixture(t, {verifyImage: async () => { proofs++; return {matched: true}; }});
  const result = await service.waitForTask(service.prepare('job', {submit: true}).taskId);
  assert.equal(result.status, 'succeeded', result.errorDetail || result.message);
  assert.equal(stats.submits, 1);
  assert.equal(data.jobs[0].status, 'posted');
  assert.equal(data.records.length, 1);
  assert.equal(data.records[0].link, link);
  assert.equal(proofs, 1);
  assert.equal(data.pages[0].actingId, '222');
});
