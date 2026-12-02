'use strict';
// V8.1.11 C2 路 (P2 小组管理与帖文库分类): 纯函数单测, 无浏览器、
// 无真实账号、无真实发布。只测 C2 新增的渲染层纯函数
// (src/renderer/groups-library.mjs) 与已有的按 ID 去重导入行为
// (src/main/imports.cjs + domain.cjs)。
const test = require('node:test');
const assert = require('node:assert/strict');
const {createDomain, defaultState, parseMemberCount} = require('../src/main/domain.cjs');
const {parseImport, commitImport} = require('../src/main/imports.cjs');

let lib;
test.before(async () => {
  lib = await import('../src/renderer/groups-library.mjs');
});

const G = (id, memberCount, extra = {}) => ({id, name: '小组' + id, tag: '', ...extra, memberCount});
const stateFor = () => ({
  pages: [{id: 'p1', name: '专页一'}, {id: 'p2', name: '专页二'}],
  pools: [{page: 'p1', group: 'g1', enabled: true}, {page: 'p2', group: 'g1', enabled: true}, {page: 'p1', group: 'g2', enabled: false}],
  records: [
    {post: 'post1', page: 'p1', target: 'g1', published: '2026-11-20T10:00:00.000Z'},
    {post: 'post2', page: 'p1', target: 'g1', published: '2026-11-25T10:00:00.000Z'},
    {post: 'post1', page: 'p1', target: '@page', published: '2026-11-26T10:00:00.000Z'},
  ],
  jobs: [],
});
function domainFor(s) {
  const store = {read: () => structuredClone(s), update: (_label, fn) => { fn(s); }};
  return createDomain(store);
}

// --- P2-1: 人数展示: 未知是 null, 0 是已知值 -------------------------

test('formatMemberCount: 6898 显示 6,898 人; null/undefined 显示 未知; 0 显示 0 人 (不是未知)', () => {
  assert.equal(lib.formatMemberCount(G('g1', 6898)), '6,898 人');
  assert.equal(lib.formatMemberCount(G('g1', null)), '未知');
  assert.equal(lib.formatMemberCount(G('g1', undefined)), '未知');
  assert.equal(lib.formatMemberCount(G('g1', 0)), '0 人');
  assert.equal(lib.formatMemberCount(6898), '6,898 人');
  assert.equal(lib.formatMemberCount(null), '未知');
});

test('memberCountValue: 只接受数值与纯数字字符串; 文本格式不解析 (那是 C1 parseMemberCount 的职责)', () => {
  assert.equal(lib.memberCountValue(G('g1', 6898)), 6898);
  assert.equal(lib.memberCountValue(G('g1', '6898')), 6898);
  assert.equal(lib.memberCountValue(G('g1', null)), null);
  assert.equal(lib.memberCountValue(G('g1', '')), null);
  assert.equal(lib.memberCountValue(G('g1', '6,898')), null);
  assert.equal(lib.memberCountValue(G('g1', '6.9k')), null);
  assert.equal(lib.memberCountValue(G('g1', '未知')), null);
});

// --- P2-1: 小组排序: 从多到少 / 从少到多, 未知排最后 ------------------

test('compareGroups: 人数从多到少, 未知排最后 (不当 0 排)', () => {
  const rows = [G('a', null), G('b', 900), G('c', 6898), G('d', 0), G('e', 1000)];
  const sorted = lib.sortGroupRows(rows, 'member-desc', {});
  assert.deepEqual(sorted.map(r => r.id), ['c', 'e', 'b', 'd', 'a']);
});

test('compareGroups: 人数从少到多, 未知仍排最后 (不当 0 排)', () => {
  const rows = [G('a', null), G('b', 900), G('c', 6898), G('d', 0), G('e', 1000)];
  const sorted = lib.sortGroupRows(rows, 'member-asc', {});
  assert.deepEqual(sorted.map(r => r.id), ['d', 'b', 'e', 'c', 'a']);
});

test('compareGroups: 1000 排在 900 前面 (数值比较, 不是字符串比较); 输入数组不被改动', () => {
  const rows = [G('b', 900), G('e', 1000)];
  const before = rows.map(r => r.id);
  const sorted = lib.sortGroupRows(rows, 'member-desc', {});
  assert.deepEqual(sorted.map(r => r.id), ['e', 'b']);
  assert.deepEqual(rows.map(r => r.id), before);
});

test('compareGroups: 发布次数 / 最近发布排序, 无记录的排最后', () => {
  const stats = lib.groupStats(stateFor());
  const rows = [G('g2', 10), G('g1', 5), G('g3', 99)];
  assert.deepEqual(lib.sortGroupRows(rows, 'published-desc', stats).map(r => r.id), ['g1', 'g2', 'g3']);
  assert.deepEqual(lib.sortGroupRows(rows, 'recent-desc', stats).map(r => r.id), ['g1', 'g2', 'g3']);
});

// --- P2-1: 搜索过滤与多选批量选择 ------------------------------------

test('filterGroups: 按名称/ID/备注搜索; 空查询返回全部', () => {
  const rows = [G('111', 10, {name: 'Domaće Na Najbolji Način'}), G('222', 20, {name: '祷告小组', tag: '家庭'}), G('333', 30, {name: 'Sveti Nikola'})];
  assert.deepEqual(lib.filterGroups(rows, 'domaće').map(r => r.id), ['111']);
  assert.deepEqual(lib.filterGroups(rows, '222').map(r => r.id), ['222']);
  assert.deepEqual(lib.filterGroups(rows, '家庭').map(r => r.id), ['222']);
  assert.deepEqual(lib.filterGroups(rows, '').map(r => r.id), ['111', '222', '333']);
  assert.deepEqual(lib.filterGroups(rows, '不存在').map(r => r.id), []);
});

test('多选: toggleIdList 切换单个; selectAllIds/deselectIds 全选与清空当前列表, 不改原数组', () => {
  assert.deepEqual(lib.toggleIdList(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(lib.toggleIdList(['a', 'b'], 'a'), ['b']);
  const sel = ['a'];
  assert.deepEqual(lib.selectAllIds(sel, ['b', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(sel, ['a']);
  assert.deepEqual(lib.deselectIds(['a', 'b', 'c'], ['a', 'c']), ['b']);
  assert.deepEqual(lib.selectAllIds(['a', 'b'], ['b', 'c']), ['a', 'b', 'c']);
});

test('groupStats: 所属专页 (禁用的池不算)、发布次数、最近发布时间; @page 记录不算小组发布', () => {
  const stats = lib.groupStats(stateFor());
  assert.deepEqual(stats.pageNames.get('g1').map(p => p.id), ['p1', 'p2']);
  assert.equal((stats.pageNames.get('g2') || []).length, 0);
  assert.equal(stats.publishedCount.get('g1'), 2);
  assert.equal(stats.publishedCount.get('g2') || 0, 0);
  assert.equal(stats.lastPublishedAt.get('g1'), '2026-11-25T10:00:00.000Z');
  assert.equal(stats.lastPublishedAt.get('g2'), undefined);
});

// --- P2-2: 导入按 ID 匹配更新、不重复建组 -----------------------------

test('导入: 同一小组 ID 导入两次, 第二次复用不新建 (addedCount 0, reusedCount 1)', () => {
  const s = defaultState();
  const domain = domainFor(s);
  const csv = '小组ID,小组名称,小组链接,头像链接\n123456,示例小组,https://www.facebook.com/groups/123456,\n';
  const first = commitImport(domain, 'groups', parseImport('groups', csv));
  assert.equal(first.addedCount, 1);
  assert.equal(s.groups.length, 1);
  const second = commitImport(domain, 'groups', parseImport('groups', csv));
  assert.equal(second.addedCount, 0);
  assert.equal(second.reusedCount, 1);
  assert.equal(s.groups.length, 1);
  assert.equal(s.groups[0].id, '123456');
});

// --- P2-2: C1 依赖 parseMemberCount (未落地时跳过, 不冒充通过) -------

test('C1 依赖: domain.cjs 导出 parseMemberCount, 解析千位分隔符与缩写 (未落地时跳过)', (t) => {
  if (typeof parseMemberCount !== 'function') {
    t.skip('C1 路尚未在 domain.cjs 提供 parseMemberCount; 渲染层未自写解析, 见 docs-for-integration/lane-c2-needs.md');
    return;
  }
  assert.equal(parseMemberCount('6,898'), 6898);
  assert.equal(parseMemberCount('6 898'), 6898);
  assert.equal(parseMemberCount('6898'), 6898);
  assert.equal(parseMemberCount('6.9k'), 6900);
  assert.equal(parseMemberCount(''), null);
  assert.equal(parseMemberCount('未知'), null);
  assert.equal(parseMemberCount(null), null);
});

test('C2 未自写文本解析: groups-library.mjs 不导出 parseMemberCount', () => {
  assert.equal(typeof lib.parseMemberCount, 'undefined');
});

// --- P2-4: 帖文库五类分类与计数 ---------------------------------------

const media = [
  {id: 'm-img', mime: 'image/jpeg', size: 204800, created: '2026-11-10T08:00:00.000Z'},
  {id: 'm-vid', mime: 'video/mp4', size: 5242880, created: '2026-11-11T08:00:00.000Z'},
];
const mediaById = new Map(media.map(m => [m.id, m]));
const posts = [
  {id: 'p-img', foreign: '图', mediaId: 'm-img', mediaMime: 'image/jpeg', importedAt: '2026-11-10T09:00:00.000Z'},
  {id: 'p-vid', foreign: '视频', mediaId: 'm-vid', mediaMime: 'video/mp4', importedAt: '2026-11-11T09:00:00.000Z'},
  {id: 'p-vid-nomime', foreign: '视频无mime', mediaId: 'm-vid', importedAt: '2026-11-11T09:00:00.000Z'},
  {id: 'p-text', foreign: '纯文字'},
  {id: 'p-bg', foreign: '彩色', bgId: '248623902401250', mediaId: 'm-img', mediaMime: 'image/jpeg'},
  {id: 'p-bg-text', foreign: '彩色文字', bgId: '248623902401250'},
  {id: 'p-comp', foreign: '拼接', compositeMedia: 'm-img', publishMode: 'local_composite'},
];

test('classifyPostCategory: 全部/图片/视频/纯文字/彩色背景五类判定正确; ⑤ 带图仍属彩色背景, 不属图片', () => {
  assert.equal(lib.classifyPostCategory(posts[0], mediaById), 'image');
  assert.equal(lib.classifyPostCategory(posts[1], mediaById), 'video');
  assert.equal(lib.classifyPostCategory(posts[2], mediaById), 'video');
  assert.equal(lib.classifyPostCategory(posts[3], mediaById), 'text');
  assert.equal(lib.classifyPostCategory(posts[4], mediaById), 'bg');
  assert.equal(lib.classifyPostCategory(posts[5], mediaById), 'bg');
  assert.equal(lib.classifyPostCategory(posts[6], mediaById), 'image');
});

test('libraryCategoryCounts: 五类计数正确 (全部 7 = 图片 2 + 视频 2 + 纯文字 1 + 彩色背景 2)', () => {
  assert.deepEqual(lib.libraryCategoryCounts(posts, media), {all: 7, image: 2, video: 2, text: 1, bg: 2});
});

test('filterPostsByCategory: 各类过滤正确; 切换分类不改动原数组与行对象 (发布历史与排帖记录不受影响)', () => {
  const before = posts.map(p => p.id);
  assert.deepEqual(lib.filterPostsByCategory(posts, 'video', media).map(p => p.id), ['p-vid', 'p-vid-nomime']);
  assert.deepEqual(lib.filterPostsByCategory(posts, 'bg', media).map(p => p.id), ['p-bg', 'p-bg-text']);
  assert.deepEqual(lib.filterPostsByCategory(posts, 'text', media).map(p => p.id), ['p-text']);
  assert.deepEqual(lib.filterPostsByCategory(posts, 'all', media).map(p => p.id), before);
  assert.deepEqual(posts.map(p => p.id), before);
  assert.equal(lib.filterPostsByCategory(posts, 'image', media).length, 2);
});

// --- P2-4: 视频元数据: 大小真实、时长未知不编造 -----------------------

test('videoMetaForPost: 文件大小来自媒体记录 size; 时长无字段显示 未知; 导入时间回退媒体 created', () => {
  const meta = lib.videoMetaForPost(posts[1], mediaById);
  assert.equal(meta.size, 5242880);
  assert.equal(meta.sizeText, '5.0 MB');
  assert.equal(meta.durationText, '未知');
  assert.equal(meta.importedAt, '2026-11-11T09:00:00.000Z');
  const noSize = lib.videoMetaForPost({id: 'p-x', mediaId: 'm-missing', mediaMime: 'video/mp4'}, mediaById);
  assert.equal(noSize.sizeText, '未知');
  assert.equal(noSize.durationText, '未知');
  assert.equal(noSize.importedAt, null);
});

test('formatFileSize: B/KB/MB 换算; 未知返回 未知', () => {
  assert.equal(lib.formatFileSize(512), '512 B');
  assert.equal(lib.formatFileSize(204800), '200.0 KB');
  assert.equal(lib.formatFileSize(5242880), '5.0 MB');
  assert.equal(lib.formatFileSize(null), '未知');
  assert.equal(lib.formatFileSize(undefined), '未知');
});
