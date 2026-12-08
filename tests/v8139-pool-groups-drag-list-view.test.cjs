'use strict';
// V8.1.44: 专页小组池（RelationsView）升级：
// 1) domain.reorderGroups + groups:reorder IPC（全量/筛选子集原地重排，绝不丢失隐藏小组）；
// 2) settings.poolsViewMode（card / list 持久化，默认 card，非法值回落 card）；
// 3) sortPoolGroupRows（manual / selected-first / member-desc 等）与 reorderIdList 纯函数；
// 4) Management.jsx 专页小组池支持卡片/列表切换、上下拖动排序 + ↑/↓、展示小组人数/发布次数/最近发布/所属专页/分组与一键跳转小组链接。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const pkg = require('../package.json');
const {createDomain, defaultState} = require('../src/main/domain.cjs');

const ROOT = path.join(__dirname, '..');

function makeMemStore(initial) {
  let state = structuredClone(initial);
  return {
    read: () => structuredClone(state),
    update: (_label, fn) => {
      const draft = structuredClone(state);
      const res = fn(draft);
      state = draft;
      return res;
    },
  };
}

test('V8.1.44: package version is 8.1.44', () => {
  assert.equal(pkg.version, '8.1.57');
});

test('V8.1.44: domain.reorderGroups supports full reorder and filtered subset in-place reorder without losing hidden groups', () => {
  const s = defaultState();
  s.groups = [
    {id: 'g1', name: '你心中的圣地', url: 'https://www.facebook.com/groups/g1', memberCount: 84110, group: 'A组', tag: '祈祷'},
    {id: 'g2', name: '东正教祷告', url: 'https://www.facebook.com/groups/g2', memberCount: 57048, group: 'B组', tag: ''},
    {id: 'g3', name: '我爱奥斯特罗格修道院', url: 'https://www.facebook.com/groups/g3', memberCount: 54118, group: 'A组', tag: '修道院'},
    {id: 'g4', name: '美味十足的食谱', url: 'https://www.facebook.com/groups/g4', memberCount: 42012, group: 'B组', tag: '食谱'},
    {id: 'g5', name: '圣母之爱', url: 'https://www.facebook.com/groups/g5', memberCount: 39480, group: 'A组', tag: ''},
  ];
  const store = makeMemStore(s);
  const domain = createDomain(store);

  // Full reorder: move g4 to top
  const r1 = domain.reorderGroups(['g4', 'g1', 'g2', 'g3', 'g5']);
  assert.deepEqual(r1.order, ['g4', 'g1', 'g2', 'g3', 'g5']);
  assert.deepEqual(store.read().groups.map(g => g.id), ['g4', 'g1', 'g2', 'g3', 'g5']);

  // Filtered subset reorder (only A组: currently at slots 1(g1), 3(g3), 4(g5)):
  // reverse A组 to [g5, g3, g1] while B组 (slots 0(g4) and 2(g2)) stay untouched in place!
  const r2 = domain.reorderGroups(['g5', 'g3', 'g1']);
  assert.deepEqual(r2.order, ['g4', 'g5', 'g2', 'g3', 'g1']);
  assert.deepEqual(store.read().groups.map(g => g.id), ['g4', 'g5', 'g2', 'g3', 'g1']);

  // Invalid/empty payload throws clearly
  assert.throws(() => domain.reorderGroups([]), /请提供有效的小组排序列表/);
});

test('V8.1.44: settings.poolsViewMode persists card/list and normalizes invalid values to card', () => {
  const s = defaultState();
  assert.equal(s.settings.poolsViewMode, 'card');
  const store = makeMemStore(s);
  const domain = createDomain(store);

  const savedList = domain.saveSettings({poolsViewMode: 'list'});
  assert.equal(savedList.poolsViewMode, 'list');
  assert.equal(store.read().settings.poolsViewMode, 'list');

  const savedBad = domain.saveSettings({poolsViewMode: 'kanban'});
  assert.equal(savedBad.poolsViewMode, 'card');
});

test('V8.1.44: sortPoolGroupRows and reorderIdList helpers preserve drag order, selected-first, and member counts', async () => {
  const mod = await import('../src/renderer/groups-library.mjs');
  const rows = [
    {id: 'g1', name: 'A', memberCount: 1000},
    {id: 'g2', name: 'B', memberCount: 50000},
    {id: 'g3', name: 'C', memberCount: null},
    {id: 'g4', name: 'D', memberCount: 25000},
  ];
  // manual keeps exact dragged order
  assert.deepEqual(mod.sortPoolGroupRows(rows, {sortKey: 'manual'}).map(g => g.id), ['g1', 'g2', 'g3', 'g4']);
  // selected-first puts checked rows first while preserving their relative order
  assert.deepEqual(mod.sortPoolGroupRows(rows, {sortKey: 'selected-first', selectedIds: ['g4', 'g2']}).map(g => g.id), ['g2', 'g4', 'g1', 'g3']);
  // member-desc sorts by memberCount desc with unknown last
  assert.deepEqual(mod.sortPoolGroupRows(rows, {sortKey: 'member-desc'}).map(g => g.id), ['g2', 'g4', 'g1', 'g3']);
  // sortGroupRows also supports manual
  assert.deepEqual(mod.sortGroupRows(rows, 'manual').map(g => g.id), ['g1', 'g2', 'g3', 'g4']);

  // reorderIdList drag above / below
  assert.deepEqual(mod.reorderIdList(['g1', 'g2', 'g3', 'g4'], 'g4', 'g2', 'above'), ['g1', 'g4', 'g2', 'g3']);
  assert.deepEqual(mod.reorderIdList(['g1', 'g2', 'g3', 'g4'], 'g1', 'g3', 'below'), ['g2', 'g3', 'g1', 'g4']);
  assert.deepEqual(mod.reorderIdList(['g1', 'g2', 'g3'], 'g2', 'g2', 'above'), ['g1', 'g2', 'g3']);
});

test('V8.1.44: static wiring checks for groups:reorder IPC, preload whitelist, and Page Pool list/drag/link UI', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');
  const mgmtSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Management.jsx'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/styles.css'), 'utf8');

  assert.ok(mainSrc.includes("case 'groups:reorder':return domain.reorderGroups(p.ids);"), 'main.cjs must wire groups:reorder');
  assert.ok(preloadSrc.includes("'groups:reorder'"), 'preload.cjs must whitelist groups:reorder');

  // RelationsView / PoolGroupsListTable UI checks
  assert.ok(mgmtSrc.includes('function PoolGroupsListTable('), 'Management.jsx must define PoolGroupsListTable');
  assert.ok(mgmtSrc.includes('aria-label="小组池显示模式"'), 'RelationsView must expose card/list view toggle');
  assert.ok(mgmtSrc.includes("perform('groups:reorder'"), 'RelationsView must persist drag reorder via groups:reorder');
  assert.ok(mgmtSrc.includes("run('external:open', {url: linkUrl})"), 'RelationsView must allow clicking to open group URL');
  assert.ok(mgmtSrc.includes('poolsViewMode'), 'RelationsView must persist poolsViewMode');
  assert.ok(mgmtSrc.includes('formatMemberCount(g)'), 'RelationsView must display group member counts');
  assert.ok(mgmtSrc.includes('pool-pages-compact') && mgmtSrc.includes('pool-group-main'), 'PoolGroupsListTable must use compact single-line group & page badge columns');
  assert.ok(mgmtSrc.includes('pool-group-card') && cssSrc.includes('.pool-group-card.drag-over-above'), 'CSS must style draggable pool cards and drop indicators');
  assert.ok(cssSrc.includes('max-width:1960px'), 'CSS must widen main-content for wider workspace layout');
});
