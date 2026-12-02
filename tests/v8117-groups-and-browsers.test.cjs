'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {createDomain, defaultState, validateState} = require('../src/main/domain.cjs');
const {clampMaxBrowsers, MAX_BROWSERS} = require('../src/main/browser-queue.cjs');
const {parseImport} = require('../src/main/imports.cjs');

const ROOT = path.resolve(__dirname, '..');

function makeMemDomain(initial = {}) {
  let state = validateState({...defaultState(), ...initial});
  const store = {
    read: () => state,
    update: (_label, fn) => {
      const next = structuredClone(state);
      const out = fn(next);
      state = validateState(next);
      return out;
    },
  };
  return {domain: createDomain(store), store};
}

test('V8.1.17: custom group CRUD + rename cascades + delete moves items back to ungrouped for posts, groups, and accounts', () => {
  const {domain, store} = makeMemDomain();
  const post = domain.saveEntity('posts', {foreign: 'Hello world'});
  const grp = domain.saveEntity('groups', {id: '123456', name: 'Test Group'});
  const acc = domain.saveEntity('accounts', {name: 'Acc 1', email: 'a@example.com'});

  // Ungrouped by default
  assert.equal(post.group || '', '');
  assert.equal(grp.group || '', '');
  assert.equal(acc.group || '', '');

  for (const [kind, id] of [['posts', post.id], ['groups', grp.id], ['accounts', acc.id]]) {
    // Add custom groups
    const added = domain.manageGroup({kind, action: 'add', name: '第一组'});
    assert.ok(added.groups.includes('第一组'));
    domain.manageGroup({kind, action: 'add', name: '第二组'});

    // Reject reserved names
    assert.throws(() => domain.manageGroup({kind, action: 'add', name: '未分组'}));
    assert.throws(() => domain.manageGroup({kind, action: 'add', name: '全部'}));

    // Assign item to group, then move to another group
    const assigned = domain.assignGroup({kind, ids: [id], group: '第一组'});
    assert.equal(assigned.updatedCount, 1);
    assert.equal(store.read()[kind].find(x => x.id === id).group, '第一组');

    domain.assignGroup({kind, ids: [id], group: '第二组'});
    assert.equal(store.read()[kind].find(x => x.id === id).group, '第二组');

    // Rename group updates assigned item automatically
    const renamed = domain.manageGroup({kind, action: 'rename', name: '第二组', newName: '核心组'});
    assert.equal(renamed.updatedCount, 1);
    assert.equal(store.read()[kind].find(x => x.id === id).group, '核心组');
    assert.ok(store.read().settings.customGroups[kind].includes('核心组'));
    assert.equal(store.read().settings.customGroups[kind].includes('第二组'), false);

    // Delete group moves item safely back to ungrouped ('') without deleting the entity
    const deleted = domain.manageGroup({kind, action: 'delete', name: '核心组'});
    assert.equal(deleted.updatedCount, 1);
    assert.equal(store.read()[kind].find(x => x.id === id).group, '');
    assert.equal(store.read()[kind].length, 1);
  }
});

test('V8.1.17: groups CSV/Sheet import supports optional 分组 column', () => {
  const csv = '小组ID,小组名称,小组链接,分组\n987654321,祷告交流群,https://www.facebook.com/groups/987654321,重点小组';
  const parsed = parseImport('groups', csv);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].group, '重点小组');
});

test('V8.1.17: maxBrowsers supports 1–300 in backend queue, domain settings, and Settings UI', () => {
  assert.equal(MAX_BROWSERS, 300);
  assert.equal(clampMaxBrowsers(1), 1);
  assert.equal(clampMaxBrowsers(150), 150);
  assert.equal(clampMaxBrowsers(300), 300);
  assert.equal(clampMaxBrowsers(500), 300);

  const {domain} = makeMemDomain();
  const saved = domain.saveSettings({maxBrowsers: 250});
  assert.equal(saved.maxBrowsers, 250);
  const clamped = domain.saveSettings({maxBrowsers: 500});
  assert.equal(clamped.maxBrowsers, 300);

  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'Settings.jsx'), 'utf8');
  assert.equal(settingsSrc.includes('max="300"'), true);
  assert.equal(settingsSrc.includes('1–300'), true);
});

test('V8.1.17: preload whitelist exposes groups:manage and entities:assign-group', () => {
  const preload = fs.readFileSync(path.join(ROOT, 'src', 'main', 'preload.cjs'), 'utf8');
  assert.equal(preload.includes("'groups:manage'"), true);
  assert.equal(preload.includes("'entities:assign-group'"), true);
});
