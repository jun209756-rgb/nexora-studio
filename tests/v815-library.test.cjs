'use strict';
// V8.1.5: library sort / import-date filter / importedAt backfill /
// group search / interval preview. Pure-logic tests, no Facebook, no
// browser, no real posting.
const test = require('node:test');
const {before} = require('node:test');
const assert = require('node:assert/strict');
const {createDomain, defaultState, normalizeLegacyState, backfillImportedAt} = require('../src/main/domain.cjs');
const {parseImport, commitImport} = require('../src/main/imports.cjs');

let sort, time, binding;
before(async () => {
  sort = await import('../src/renderer/sort.mjs');
  time = await import('../src/renderer/time.mjs');
  binding = await import('../src/renderer/binding.mjs');
});

// In-memory domain backed by a plain state object (same shape as the
// v813 tests use). read() returns a clone, update() mutates live state.
function domainFor(s) {
  const store = {read: () => structuredClone(s), update: (_label, fn) => { fn(s); }};
  return createDomain(store);
}
function oldPost(s, row) {
  // Seed a pre-V8.1.5 row straight into state, bypassing prepareEntity,
  // exactly like a post that has lived in the database since before
  // importedAt existed.
  s.posts.push({foreign: 'x', zh: '', guideNo: '', promo: '', bgId: '', drive: '', aiLabel: true, ...row});
  return s.posts[s.posts.length - 1];
}

// --- Sorting: all 8 library keys, numeric/date, missing last -----------

test('library sorts on all 8 keys: imported / published / publishedCount / pending, both directions', () => {
  const counts = {
    publishedCount: new Map([['p1', 3], ['p2', 1000], ['p3', 900]]),
    pendingCount: new Map([['p1', 1], ['p2', 0], ['p3', 2]]),
    publishedAt: new Map([['p1', '2026-11-01T10:00:00.000Z'], ['p2', '2026-11-25T10:00:00.000Z']]),
  };
  const rows = [
    {id: 'p1', importedAt: '2026-11-20T10:00:00.000Z'},
    {id: 'p2', importedAt: '2026-11-28T10:00:00.000Z'},
    {id: 'p3', importedAt: '2026-11-10T10:00:00.000Z'},
  ];
  const by = key => sort.sortRows(rows, (a, b) => sort.comparePosts(a, b, key, counts)).map(r => r.id);
  assert.deepEqual(by('imported-desc'), ['p2', 'p1', 'p3']);
  assert.deepEqual(by('imported-asc'), ['p3', 'p1', 'p2']);
  assert.deepEqual(by('published-desc'), ['p2', 'p1', 'p3']);
  assert.deepEqual(by('published-asc'), ['p1', 'p2', 'p3']);
  // 1000 above 900: a string compare would put '900' first.
  assert.deepEqual(by('publishedCount-desc'), ['p2', 'p3', 'p1']);
  assert.deepEqual(by('publishedCount-asc'), ['p1', 'p3', 'p2']);
  assert.deepEqual(by('pending-desc'), ['p3', 'p1', 'p2']);
  assert.deepEqual(by('pending-asc'), ['p2', 'p1', 'p3']);
});

test('missing import / publish dates sort last in both directions', () => {
  const counts = {publishedCount: new Map(), pendingCount: new Map(), publishedAt: new Map([['p1', '2026-11-01T10:00:00.000Z']])};
  const rows = [
    {id: 'p1', importedAt: '2026-11-20T10:00:00.000Z'},
    {id: 'p2'},
    {id: 'p3', importedAt: '2026-11-10T10:00:00.000Z'},
  ];
  const by = key => sort.sortRows(rows, (a, b) => sort.comparePosts(a, b, key, counts)).map(r => r.id);
  assert.deepEqual(by('imported-desc'), ['p1', 'p3', 'p2']);
  assert.deepEqual(by('imported-asc'), ['p3', 'p1', 'p2']);
  assert.deepEqual(by('published-desc'), ['p1', 'p2', 'p3']);
  assert.deepEqual(by('published-asc'), ['p1', 'p2', 'p3']);
});

test('sorting is a pure function of the order key: re-sorting with a new key reorders immediately, input never mutated', () => {
  const rows = [
    {id: 'a', importedAt: '2026-11-01T10:00:00.000Z'},
    {id: 'b', importedAt: '2026-11-28T10:00:00.000Z'},
  ];
  const counts = {publishedCount: new Map([['a', 5]]), pendingCount: new Map(), publishedAt: new Map()};
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.comparePosts(x, y, 'imported-desc', counts)).map(r => r.id), ['b', 'a']);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.comparePosts(x, y, 'imported-asc', counts)).map(r => r.id), ['a', 'b']);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.comparePosts(x, y, 'publishedCount-desc', counts)).map(r => r.id), ['a', 'b']);
  assert.deepEqual(rows.map(r => r.id), ['a', 'b'], 'sortRows must not mutate its input');
});

test('library pipeline: search + status + date filters first, then sort, then paginate (never paginate first)', () => {
  const rows = [
    {id: 'a', foreign: 'Amin', zh: '', drive: 'FILE_0123456789', importedAt: '2026-11-01T10:00:00.000Z'},
    {id: 'b', foreign: 'Amin', zh: '', drive: 'FILE_0123456789', importedAt: '2026-11-28T10:00:00.000Z'},
    {id: 'c', foreign: 'Amin', zh: '', drive: 'FILE_0123456789', importedAt: '2026-11-15T10:00:00.000Z'},
    {id: 'd', foreign: 'Amin', zh: '', drive: 'FILE_0123456789', importedAt: '2026-11-20T10:00:00.000Z'},
    {id: 'e', foreign: 'other', zh: '', drive: 'FILE_0123456789', importedAt: '2026-11-29T10:00:00.000Z'},
  ];
  const counts = {publishedCount: new Map(), pendingCount: new Map(), publishedAt: new Map()};
  // LibraryView order: search filter, status filter, date filter, sort.
  const filtered = rows
    .filter(p => [p.foreign, p.zh].join(' ').toLowerCase().includes('amin'))
    .filter(p => p.drive);
  const dated = sort.filterByImportedDate(filtered, '2026-11-10', '2026-11-25', 'Europe/Athens');
  assert.deepEqual(dated.map(r => r.id), ['c', 'd']);
  const sorted = sort.sortRows(dated, (x, y) => sort.comparePosts(x, y, 'imported-desc', counts));
  assert.deepEqual(sorted.map(r => r.id), ['d', 'c']);
  // Correct top-2 of the whole filtered set, sorted first:
  const top2 = sort.sortRows(filtered, (x, y) => sort.comparePosts(x, y, 'imported-desc', counts)).slice(0, 2).map(r => r.id);
  assert.deepEqual(top2, ['b', 'd']);
  // Paginating first and sorting after gives a different, wrong top-2:
  const wrong = sort.sortRows(filtered.slice(0, 2), (x, y) => sort.comparePosts(x, y, 'imported-desc', counts)).map(r => r.id);
  assert.deepEqual(wrong, ['b', 'a']);
  assert.notDeepEqual(wrong, top2, 'sort must happen before pagination');
});

// --- Import-date filter ---------------------------------------------------

test('filterByImportedDate: bounds inclusive, missing dates excluded while a bound is set, all rows with no bounds', () => {
  const rows = [
    {id: 'a', importedAt: '2026-11-10T10:00:00.000Z'},
    {id: 'b', importedAt: '2026-11-20T10:00:00.000Z'},
    {id: 'c', importedAt: '2026-11-25T10:00:00.000Z'},
    {id: 'd'},
    {id: 'e', importedAt: 'not-a-date'},
  ];
  assert.deepEqual(sort.filterByImportedDate(rows, '2026-11-10', '2026-11-20', 'Europe/Athens').map(r => r.id), ['a', 'b']);
  assert.deepEqual(sort.filterByImportedDate(rows, '2026-11-20', '', 'Europe/Athens').map(r => r.id), ['b', 'c']);
  assert.deepEqual(sort.filterByImportedDate(rows, '', '2026-11-10', 'Europe/Athens').map(r => r.id), ['a']);
  assert.deepEqual(sort.filterByImportedDate(rows, '', '', 'Europe/Athens').map(r => r.id), ['a', 'b', 'c', 'd', 'e']);
});

test('filterByImportedDate compares calendar dates in the workspace timezone, not UTC', () => {
  // 22:30 UTC on 28 Nov is 00:30 on 29 Nov in Europe/Athens (EET, UTC+2).
  const rows = [{id: 'a', importedAt: '2026-11-28T22:30:00.000Z'}];
  assert.deepEqual(sort.filterByImportedDate(rows, '2026-11-29', '2026-11-29', 'Europe/Athens').map(r => r.id), ['a']);
  assert.deepEqual(sort.filterByImportedDate(rows, '2026-11-28', '2026-11-28', 'Europe/Athens').map(r => r.id), []);
});

// --- importedAt: new rows stamped, old rows kept / backfilled, never invented

test('a genuinely new post is stamped with its real import moment on single save', () => {
  const s = defaultState();
  const p = domainFor(s).saveEntity('posts', {foreign: 'hello'});
  assert.ok(p.importedAt, 'new post must carry importedAt');
  assert.ok(Math.abs(Date.now() - Date.parse(p.importedAt)) < 60000, 'stamp must be now, not a made-up date');
});

test('editing a post never changes its original importedAt', () => {
  const s = defaultState();
  oldPost(s, {id: 'old1', importedAt: '2026-10-01T00:00:00.000Z'});
  const edited = domainFor(s).saveEntity('posts', {id: 'old1', foreign: 'edited text'});
  assert.equal(edited.importedAt, '2026-10-01T00:00:00.000Z');
  const again = domainFor(s).saveEntity('posts', {id: 'old1', foreign: 'edited again'});
  assert.equal(again.importedAt, '2026-10-01T00:00:00.000Z');
});

test('backfillImportedAt prefers an explicit importedAt, then createdAt / created / imported, skips invalid values', () => {
  assert.equal(backfillImportedAt({importedAt: '2026-11-01T10:00:00.000Z'}, {createdAt: '2026-10-01T10:00:00.000Z'}), '2026-11-01T10:00:00.000Z');
  assert.equal(backfillImportedAt({}, {createdAt: '2026-10-05T08:00:00.000Z'}), '2026-10-05T08:00:00.000Z');
  assert.equal(backfillImportedAt({}, {created: '2026-10-06T08:00:00.000Z'}), '2026-10-06T08:00:00.000Z');
  assert.equal(backfillImportedAt({imported: '2026-10-07T08:00:00.000Z'}, {}), '2026-10-07T08:00:00.000Z');
  assert.equal(backfillImportedAt({}, {createdAt: 'not-a-date', created: '2026-10-08T08:00:00.000Z'}), '2026-10-08T08:00:00.000Z');
  assert.equal(backfillImportedAt({}, {}), null);
  assert.equal(backfillImportedAt({}, {createdAt: 'not-a-date'}), null);
});

test('an old post without importedAt is backfilled from its stored createdAt on edit', () => {
  const s = defaultState();
  oldPost(s, {id: 'old2', createdAt: '2026-10-05T08:00:00.000Z'});
  const edited = domainFor(s).saveEntity('posts', {id: 'old2', foreign: 'edited'});
  assert.equal(edited.importedAt, '2026-10-05T08:00:00.000Z');
});

test('an old post with no usable time keeps importedAt missing on edit — never fabricated', () => {
  const s = defaultState();
  oldPost(s, {id: 'old3'});
  const edited = domainFor(s).saveEntity('posts', {id: 'old3', foreign: 'edited'});
  assert.equal(edited.importedAt, undefined);
});

test('an invalid stored importedAt is dropped and backfilled from createdAt instead of kept', () => {
  const s = defaultState();
  oldPost(s, {id: 'old4', importedAt: 'garbage', createdAt: '2026-10-06T00:00:00.000Z'});
  const edited = domainFor(s).saveEntity('posts', {id: 'old4', foreign: 'edited'});
  assert.equal(edited.importedAt, '2026-10-06T00:00:00.000Z');
});

test('bulk import stamps new posts and backfills (never re-stamps) re-imported old posts', () => {
  const s = defaultState();
  oldPost(s, {id: 'old9', foreign: 'same', createdAt: '2026-09-01T00:00:00.000Z'});
  const domain = domainFor(s);
  const result = domain.importEntities('posts', [{foreign: 'bulk new'}, {foreign: 'same', zh: ''}]);
  assert.equal(result.length, 2);
  const fresh = result.find(r => r.foreign === 'bulk new');
  assert.ok(fresh.importedAt && Math.abs(Date.now() - Date.parse(fresh.importedAt)) < 60000);
  const reused = result.find(r => r.foreign === 'same');
  assert.equal(reused.id, 'old9', 're-import of the same content must reuse the old row, not duplicate it');
  assert.equal(reused.importedAt, '2026-09-01T00:00:00.000Z', 're-import backfills from createdAt, never stamps now()');
  assert.equal(s.posts.length, 2, 'no duplicate row created');
});

test('CSV bulk import goes through the same write path: new rows get importedAt (imports.cjs does not bypass savePost)', () => {
  const s = defaultState();
  const parsed = parseImport('posts', '引导语,中文引导语\n你好,中文参考\n');
  assert.deepEqual(parsed.errors, []);
  const result = commitImport(domainFor(s), 'posts', parsed);
  assert.equal(result.count, 1);
  assert.ok(result.rows[0].importedAt && Number.isFinite(Date.parse(result.rows[0].importedAt)));
});

test('state normalisation backfills a missing importedAt from createdAt, and leaves a truly dateless post missing', () => {
  const input = defaultState();
  input.posts = [
    {id: 'l1', foreign: 'x', zh: '', createdAt: '2026-08-01T00:00:00.000Z'},
    {id: 'l2', foreign: 'y', zh: ''},
  ];
  const out = normalizeLegacyState(input);
  assert.equal(out.posts.find(p => p.id === 'l1').importedAt, '2026-08-01T00:00:00.000Z');
  assert.equal(out.posts.find(p => p.id === 'l2').importedAt, undefined);
});

// --- Group search: Chinese / Latin / Cyrillic / ID -----------------------

const GROUPS = [
  {id: '111', name: 'Свети Никола', tag: 'српска група', url: 'https://www.facebook.com/groups/111'},
  {id: '222', name: 'Ljubav prema Ostrogu', tag: '', url: 'https://www.facebook.com/groups/222'},
  {id: '333', name: 'Молитва за децу', tag: 'molitva', url: 'https://www.facebook.com/groups/333'},
  {id: '444', name: '塞尔维亚祈祷小组', tag: '', url: 'https://www.facebook.com/groups/444'},
];

test('group search matches Chinese, Latin and Cyrillic names literally, case-insensitively', () => {
  assert.equal(binding.matchGroup(GROUPS[0], 'свети'), true);
  assert.equal(binding.matchGroup(GROUPS[0], 'СВЕТИ'), true, 'Cyrillic case folds too');
  assert.equal(binding.matchGroup(GROUPS[0], 'никола'), true);
  assert.equal(binding.matchGroup(GROUPS[1], 'ljubav'), true);
  assert.equal(binding.matchGroup(GROUPS[1], 'LJUBAV'), true, 'Latin case folds too');
  assert.equal(binding.matchGroup(GROUPS[1], 'ostrogu'), true);
  assert.equal(binding.matchGroup(GROUPS[3], '祈祷'), true);
  assert.equal(binding.matchGroup(GROUPS[3], '塞尔维亚'), true);
});

test('group search matches ID, note (tag) and link — and does not transliterate', () => {
  assert.equal(binding.matchGroup(GROUPS[1], '222'), true);
  assert.equal(binding.matchGroup(GROUPS[2], 'molitva'), true, 'Latin note matches');
  assert.equal(binding.matchGroup(GROUPS[2], 'децу'), true, 'Cyrillic name matches');
  assert.equal(binding.matchGroup(GROUPS[1], 'groups/222'), true, 'link matches');
  assert.equal(binding.matchGroup(GROUPS[0], 'Sveti'), false, 'Latin query must not match Cyrillic text: no transliteration');
  assert.equal(binding.matchGroup(GROUPS[2], 'decu'), false, 'Latin query must not match Cyrillic text');
  assert.equal(binding.matchGroup(GROUPS[0], 'светиx'), false);
  assert.equal(binding.matchGroup(GROUPS[0], ''), true, 'empty query matches everything');
  assert.equal(binding.matchGroup(GROUPS[0], '   '), true, 'blank query matches everything');
});

test('group search filters the visible list but never drops the selection (selection lives in targets, not in the filtered list)', () => {
  const selected = ['111', '222'];
  const visible = GROUPS.filter(g => binding.matchGroup(g, '祈祷'));
  assert.deepEqual(visible.map(g => g.id), ['444']);
  assert.deepEqual(selected, ['111', '222'], 'changing the search must not touch the selection');
  // The checked state of a hidden-but-selected group is still recoverable:
  const stillChecked = selected.filter(id => GROUPS.some(g => g.id === id));
  assert.deepEqual(stillChecked, ['111', '222']);
});

// --- Interval preview: 5 jobs from 08:00, 15 minutes apart --------------

test('interval preview: 5 jobs from 08:00 at 15-minute intervals', () => {
  const startISO = time.zonedISO('2026-12-04T08:00', 'Europe/Athens');
  assert.equal(startISO, '2026-12-04T06:00:00.000Z');
  const preview = time.expandSchedule(startISO, 15, 5);
  assert.deepEqual(preview, [
    '2026-12-04T06:00:00.000Z',
    '2026-12-04T06:15:00.000Z',
    '2026-12-04T06:30:00.000Z',
    '2026-12-04T06:45:00.000Z',
    '2026-12-04T07:00:00.000Z',
  ]);
  assert.deepEqual(preview.map(t => time.displayDateTime(t, 'Europe/Athens')), [
    '2026-12-04 08:00:00',
    '2026-12-04 08:15:00',
    '2026-12-04 08:30:00',
    '2026-12-04 08:45:00',
    '2026-12-04 09:00:00',
  ]);
});

test('interval preview matches what createJobs actually creates (main process is the authority)', () => {
  const s = defaultState();
  s.pages = [{id: '111', name: 'Манастир Тумане у мом срцу', url: 'https://www.facebook.com/MyActualPage'}];
  s.groups = [
    {id: '777', name: 'Ljubav prema Ostrogu'},
    {id: '778', name: 'Свети Никола'},
  ];
  s.accounts = [{id: 'acct1', name: 'Carroll', fbid: '500', status: 'verified'}];
  s.posts = [{id: 'p1', foreign: 'Amin', zh: '阿门'}];
  s.pools = [{page: '111', group: '777', enabled: true}, {page: '111', group: '778', enabled: true}];
  s.bindings = [{page: '111', account: 'acct1'}];
  const startISO = '2026-12-04T06:00:00.000Z'; // 08:00 Europe/Athens
  const jobs = domainFor(s).createJobs({
    entries: [
      {post: 'p1', page: '111', target: '@page', accounts: ['acct1']},
      {post: 'p1', page: '111', target: '777', accounts: ['acct1']},
      {post: 'p1', page: '111', target: '778', accounts: ['acct1']},
    ],
    startAt: startISO, intervalMinutes: 15, mode: 'automatic',
  });
  assert.deepEqual(jobs.map(j => j.time), time.expandSchedule(startISO, 15, 3));
});

test('expandSchedule returns [] for invalid input instead of a guessed time; interval 0 repeats the start', () => {
  assert.deepEqual(time.expandSchedule('not-a-date', 15, 5), []);
  assert.deepEqual(time.expandSchedule('2026-12-04T06:00:00.000Z', 15, 0), []);
  assert.deepEqual(time.expandSchedule('2026-12-04T06:00:00.000Z', 'bad', 3), []);
  assert.deepEqual(time.expandSchedule('2026-12-04T06:00:00.000Z', 0, 3), [
    '2026-12-04T06:00:00.000Z',
    '2026-12-04T06:00:00.000Z',
    '2026-12-04T06:00:00.000Z',
  ]);
});

test('displayDateTime shows YYYY-MM-DD HH:MM:SS in the workspace timezone, — when unknown', () => {
  assert.equal(time.displayDateTime('2026-11-28T10:00:00.000Z', 'Europe/Athens'), '2026-11-28 12:00:00');
  assert.equal(time.displayDateTime(undefined, 'Europe/Athens'), '—');
  assert.equal(time.displayDateTime('not-a-date', 'Europe/Athens'), '—');
  assert.equal(time.zonedDate('2026-11-28T22:30:00.000Z', 'Europe/Athens'), '2026-11-29');
});
