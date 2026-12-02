'use strict';
// V8.1.11 C1 路: P2-2/P2-3 小组人数数据层。纯函数与 fake store,
// 不登录、不发帖。
const test = require('node:test');
const assert = require('node:assert/strict');
const {parseMemberCount, formatMemberCount, isKnownMemberCount} = require('../src/main/member-count.cjs');
const {createDomain, defaultState, validateState, prepareEntity, groupUpsertKey, GROUP_MEMBER_COUNT_IMPORT} = require('../src/main/domain.cjs');

test('P2-2: parseMemberCount 覆盖常见格式', () => {
  assert.equal(parseMemberCount(6898), 6898);
  assert.equal(parseMemberCount('6898'), 6898);
  assert.equal(parseMemberCount('6,898'), 6898);
  assert.equal(parseMemberCount('6,898 人'), 6898);
  assert.equal(parseMemberCount('6.9k'), 6900);
  assert.equal(parseMemberCount('6.9K'), 6900);
  assert.equal(parseMemberCount('1.2万'), 12000);
  assert.equal(parseMemberCount('约 6,898 人'), 6898);
  assert.equal(parseMemberCount('6898 members'), 6898);
  assert.equal(parseMemberCount(0), 0, '0 是合法人数, 不是未知');
});

test('P2-2: parseMemberCount 空值/非法字符串返回 null, 绝不默认为 0', () => {
  assert.equal(parseMemberCount(''), null);
  assert.equal(parseMemberCount('   '), null);
  assert.equal(parseMemberCount(null), null);
  assert.equal(parseMemberCount(undefined), null);
  assert.equal(parseMemberCount('abc'), null);
  assert.equal(parseMemberCount('未知'), null);
  assert.equal(parseMemberCount('-5'), null);
  assert.equal(parseMemberCount('6.9.1'), null);
  assert.equal(parseMemberCount(NaN), null);
});

test('P2-2: formatMemberCount 有数显示千位分隔, 未知显示“未知”', () => {
  assert.equal(formatMemberCount(6898), '6,898');
  assert.equal(formatMemberCount('6.9k'), '6,900');
  assert.equal(formatMemberCount(null), '未知');
  assert.equal(formatMemberCount(''), '未知');
  assert.equal(formatMemberCount('abc'), '未知');
  assert.equal(isKnownMemberCount('6,898'), true);
  assert.equal(isKnownMemberCount(null), false);
});

test('P2-2: 渲染侧与主进程共用同一份解析逻辑 (不各写一份)', async () => {
  const renderer = await import('../src/renderer/member-count.mjs');
  for (const v of [6898, '6,898', '6,898 人', '6.9k', '', 'abc', null]) {
    assert.equal(renderer.parseMemberCount(v), parseMemberCount(v), '渲染侧与主进程解析结果一致: ' + String(v));
    assert.equal(renderer.formatMemberCount(v), formatMemberCount(v), '渲染侧与主进程显示一致: ' + String(v));
  }
});

test('P2-3: 小组导入更新以小组 ID 为主要匹配依据, 不重复创建', () => {
  const s = defaultState();
  const domain = createDomain({read: () => s, update: (_label, fn) => fn(s)});
  const first = domain.importEntities('groups', [{id: '777', name: '小组 A', url: 'https://www.facebook.com/groups/777', memberCount: '6,898'}]);
  assert.equal(first.length, 1);
  assert.equal(s.groups.length, 1);
  assert.equal(s.groups[0].memberCount, 6898);
  assert.ok(s.groups[0].memberCountUpdatedAt, '保存人数时打上最近更新时间');
  const second = domain.importEntities('groups', [{id: '777', name: '小组 A', url: 'https://www.facebook.com/groups/777', memberCount: '7,000'}]);
  assert.equal(s.groups.length, 1, '同一小组 ID 更新, 不新建行');
  assert.equal(s.groups[0].memberCount, 7000);
  assert.equal(second[0].id, '777');
});

test('P2-3: 导入行无 ID 但有小组链接时从链接取 ID, 仍按 ID 去重', () => {
  const s = defaultState();
  const domain = createDomain({read: () => s, update: (_label, fn) => fn(s)});
  domain.importEntities('groups', [{id: '777', name: '小组 A', url: 'https://www.facebook.com/groups/777', memberCount: 6898}]);
  domain.importEntities('groups', [{name: '小组 A', url: 'https://www.facebook.com/groups/777', memberCount: '7,000'}]);
  assert.equal(s.groups.length, 1, '链接推导出的 ID 与已有行合并');
  assert.equal(s.groups[0].memberCount, 7000);
  assert.equal(groupUpsertKey({url: 'https://www.facebook.com/groups/777'}), '777');
  assert.equal(groupUpsertKey({id: '777'}), '777');
  assert.equal(groupUpsertKey({}), null);
  assert.throws(() => domain.importEntities('groups', [{name: '无 ID 小组'}]), /编号无效/);
});

test('P2-3: 人数不变不刷新更新时间, 人数变化才刷新', () => {
  const past = '2026-01-01T00:00:00.000Z';
  const row = prepareEntity('groups', {id: '777', name: '小组 A', url: 'https://www.facebook.com/groups/777', memberCount: 6898});
  row.memberCountUpdatedAt = past;
  const same = prepareEntity('groups', {id: '777', name: '小组 A', url: 'https://www.facebook.com/groups/777', memberCount: '6,898'}, row);
  assert.equal(same.memberCountUpdatedAt, past, '人数没变, 更新时间不动');
  const changed = prepareEntity('groups', {id: '777', name: '小组 A', url: 'https://www.facebook.com/groups/777', memberCount: '7,000'}, row);
  assert.ok(Date.parse(changed.memberCountUpdatedAt) > Date.parse(past), '人数变了, 更新时间刷新');
  const cleared = prepareEntity('groups', {id: '777', name: '小组 A', url: 'https://www.facebook.com/groups/777', memberCount: ''}, row);
  assert.equal(cleared.memberCount, null);
  assert.equal(cleared.memberCountUpdatedAt, '');
});

test('P2-2: 字段缺失保持 null (界面显示“未知”), 不默认为 0', () => {
  const s = defaultState();
  s.groups = [{id: '777', name: '小组 A', url: 'https://www.facebook.com/groups/777'}];
  const out = validateState(s);
  assert.equal(out.groups[0].memberCount, null);
  assert.notEqual(out.groups[0].memberCount, 0);
  assert.equal(out.groups[0].memberCountUpdatedAt, '');
});

test('P2-2: 读库时非法存值归一化为 null, 不致整库打不开', () => {
  const s = defaultState();
  s.groups = [
    {id: '777', name: 'A', url: 'https://www.facebook.com/groups/777', memberCount: 'bad', memberCountUpdatedAt: 'not-a-time'},
    {id: '778', name: 'B', url: 'https://www.facebook.com/groups/778', memberCount: -5},
    {id: '779', name: 'C', url: 'https://www.facebook.com/groups/779', memberCount: '6,898', memberCountUpdatedAt: '2026-11-29T00:00:00.000Z'},
  ];
  const out = validateState(s);
  assert.equal(out.groups[0].memberCount, null);
  assert.equal(out.groups[0].memberCountUpdatedAt, '');
  assert.equal(out.groups[1].memberCount, null);
  assert.equal(out.groups[2].memberCount, 6898);
  assert.equal(out.groups[2].memberCountUpdatedAt, '2026-11-29T00:00:00.000Z');
});

test('P2-3: 字段定义供 C2 路接模板/手动录入 (字段名与别名固定)', () => {
  assert.equal(GROUP_MEMBER_COUNT_IMPORT.field, 'memberCount');
  assert.equal(GROUP_MEMBER_COUNT_IMPORT.updatedAtField, 'memberCountUpdatedAt');
  assert.equal(GROUP_MEMBER_COUNT_IMPORT.unknownLabel, '未知');
  assert.ok(GROUP_MEMBER_COUNT_IMPORT.aliases.includes('小组成员数'));
  assert.ok(GROUP_MEMBER_COUNT_IMPORT.aliases.includes('小组人数'));
  assert.ok(GROUP_MEMBER_COUNT_IMPORT.aliases.includes('memberCount'));
});
