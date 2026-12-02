'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {createDomain, defaultState, validateState} = require('../src/main/domain.cjs');
const {parseImport} = require('../src/main/imports.cjs');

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

test('V8.1.35: accounts support note persistence, CSV/TSV note import, and accountsViewMode setting', () => {
  const store = memoryStore();
  const domain = createDomain(store);

  const saved = domain.saveEntity('accounts', {
    id: 'acc_note_1',
    name: 'Mick Jonathan',
    email: 'mick@example.com',
    note: '主力稳定发帖号 · 贝尔格莱德代理',
  });
  assert.equal(saved.note, '主力稳定发帖号 · 贝尔格莱德代理');

  // Inline note update preserves existing account fields
  const updated = domain.saveEntity('accounts', {...saved, note: '已切至新代理，观察 3 天'});
  assert.equal(updated.note, '已切至新代理，观察 3 天');
  assert.equal(updated.email, 'mick@example.com');

  // Spreadsheet import recognizes 备注 column for accounts
  const tsv = '账号名称\t登录用户名\t备注\nAlice\talice@example.com\t新买耐用号';
  const parsed = parseImport('accounts', tsv);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].note, '新买耐用号');

  // accountsViewMode setting persists card/list and falls back cleanly on invalid input
  domain.saveSettings({accountsViewMode: 'list'});
  assert.equal(store.read().settings.accountsViewMode, 'list');
  domain.saveSettings({accountsViewMode: 'card'});
  assert.equal(store.read().settings.accountsViewMode, 'card');
  domain.saveSettings({accountsViewMode: 'invalid'});
  assert.equal(store.read().settings.accountsViewMode, 'card');
});

test('V8.1.35: reorderAccounts persists full order and subset drag-reorder within filtered groups without losing hidden accounts', () => {
  const s = defaultState();
  s.accounts.push(
    {id: 'a1', name: 'A1', group: 'G1'},
    {id: 'a2', name: 'A2', group: 'G2'},
    {id: 'a3', name: 'A3', group: 'G1'},
    {id: 'a4', name: 'A4', group: 'G2'},
    {id: 'a5', name: 'A5', group: 'G1'},
  );
  const store = memoryStore(s);
  const domain = createDomain(store);

  // Full reorder: move a5 to the top
  const res1 = domain.reorderAccounts(['a5', 'a1', 'a2', 'a3', 'a4']);
  assert.deepEqual(res1.order, ['a5', 'a1', 'a2', 'a3', 'a4']);
  assert.deepEqual(store.read().accounts.map(a => a.id), ['a5', 'a1', 'a2', 'a3', 'a4']);

  // Filtered subset reorder (only G1 accounts [a5, a1, a3] -> [a3, a5, a1]):
  // Hidden G2 accounts a2 (index 2) and a4 (index 4) stay in their exact slots!
  const res2 = domain.reorderAccounts(['a3', 'a5', 'a1']);
  assert.deepEqual(res2.order, ['a3', 'a5', 'a2', 'a1', 'a4']);
  assert.deepEqual(store.read().accounts.map(a => a.id), ['a3', 'a5', 'a2', 'a1', 'a4']);
});

test('V8.1.35: deleting an account preserves historical records, hands off pending jobs, cleans backup chains & nurture refs, and blocks running tasks', () => {
  const s = defaultState();
  s.pages.push({id: '652125141327128', name: 'Marija Marković', url: 'https://www.facebook.com/652125141327128', maxConcurrentBrowsers: 2});
  s.groups.push({id: '255386397062636', name: 'Tumane u srcu', url: 'https://www.facebook.com/groups/255386397062636'});
  s.pools.push({page: '652125141327128', group: '255386397062636', enabled: true});
  s.accounts.push(
    {id: 'acc_del', name: 'Old Account', status: 'verified', verified: true},
    {id: 'acc_keep', name: 'Healthy Account', status: 'verified', verified: true, publishSuccessCount: 3},
  );
  s.bindings.push(
    {page: '652125141327128', account: 'acc_del'},
    {page: '652125141327128', account: 'acc_keep'},
  );
  s.settings.collector = 'acc_del';
  s.posts.push(
    {id: 'post_1', foreign: 'Post 1', zh: '', drive: ''},
    {id: 'post_2', foreign: 'Post 2', zh: '', drive: ''},
    {id: 'post_3', foreign: 'Post 3', zh: '', drive: ''},
  );
  // Historical publish record MUST be preserved when deleting acc_del
  s.records.push({
    id: 'rec_hist',
    page: '652125141327128',
    post: 'post_1',
    target: '@page',
    account: 'acc_del',
    link: 'https://www.facebook.com/652125141327128/posts/1001',
    published: '2026-12-01T10:00:00.000Z',
    captured: '2026-12-01T11:00:00.000Z',
    likes: 88,
    comments: 12,
    shares: 5,
    history: [],
  });
  // Pending job on acc_del -> should automatically hand off to acc_keep
  s.jobs.push({
    id: 'job_pending',
    post: 'post_2',
    page: '652125141327128',
    target: '255386397062636',
    account: 'acc_del',
    accounts: ['acc_del', 'acc_keep'],
    time: '2026-12-02T10:00:00.000Z',
    mode: 'automatic',
    status: 'armed',
    armedAt: '2026-12-01T10:00:00.000Z',
    created: '2026-12-01T10:00:00.000Z',
  });
  // Another job where acc_del is only in backup `accounts` array -> must strip acc_del cleanly
  s.jobs.push({
    id: 'job_backup_ref',
    post: 'post_3',
    page: '652125141327128',
    target: '@page',
    account: 'acc_keep',
    accounts: ['acc_keep', 'acc_del'],
    time: '2026-12-02T11:00:00.000Z',
    mode: 'automatic',
    status: 'armed',
    armedAt: '2026-12-01T10:00:00.000Z',
    created: '2026-12-01T10:00:00.000Z',
  });
  // Nurture reference on acc_del
  s.nurture.accountPools.acc_del = ['255386397062636'];
  s.nurture.accountGroups.acc_del = '新号期';

  const store = memoryStore(s);
  const domain = createDomain(store);

  const res = domain.deleteEntity('accounts', 'acc_del');
  assert.equal(res.deleted, 'acc_del');
  assert.equal(res.reassignedJobs, 1);
  assert.equal(res.preservedRecords, 1);

  const after = store.read();
  assert.deepEqual(after.accounts.map(a => a.id), ['acc_keep']);
  assert.equal(after.settings.collector, '');
  assert.equal(after.pages[0].maxConcurrentBrowsers, 1);
  assert.equal(after.records.length, 1, 'Historical record must be preserved');
  assert.equal(after.records[0].likes, 88);
  assert.equal(after.records[0].deletedAccountName, 'Old Account');
  assert.equal(after.jobs.find(j => j.id === 'job_pending').account, 'acc_keep');
  assert.deepEqual(after.jobs.find(j => j.id === 'job_backup_ref').accounts, ['acc_keep']);
  assert.equal(after.nurture.accountPools.acc_del, undefined);

  // Running job blocks deletion
  store.update('mark running', st => {
    st.jobs.find(j => j.id === 'job_pending').status = 'running';
  });
  assert.throws(() => domain.deleteEntity('accounts', 'acc_keep'), /正在执行中的任务/);
});

test('V8.1.35: static IPC, UI list mode, inline note, delete, drag-reorder, and version 8.1.35 checks', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.45');

  const preload = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  const mgmt = fs.readFileSync(path.join(ROOT, 'src/renderer/Management.jsx'), 'utf8');
  const forms = fs.readFileSync(path.join(ROOT, 'src/renderer/Forms.jsx'), 'utf8');

  assert.ok(preload.includes("'accounts:reorder'"), 'preload must whitelist accounts:reorder');
  assert.ok(main.includes("case 'accounts:reorder':"), 'main.cjs must handle accounts:reorder');
  assert.ok(mgmt.includes('accountsViewMode') && mgmt.includes('accounts-list-table'), 'AccountsView must support card/list view mode');
  assert.ok(mgmt.includes('AccountNoteInline') && mgmt.includes('添加备注…'), 'AccountsView must support inline account notes');
  assert.ok(mgmt.includes('accounts:reorder') && mgmt.includes('handleDragStart') && mgmt.includes('account-drag-handle'), 'AccountsView must support drag-and-drop vertical reordering');
  assert.ok(mgmt.includes('deleteAccount') && mgmt.includes('batchDeleteAccounts'), 'AccountsView must support single and batch account deletion');
  assert.ok(forms.includes('name="note"') && forms.includes('账号备注'), 'AccountEditor modal must expose account note textarea');
});
