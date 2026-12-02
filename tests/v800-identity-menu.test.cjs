'use strict';
// V8.0.0: the identity switcher is a modal dialog, not the page's link list.
// These tests replay the user's exact failure — a scheduled post that could
// not switch to Манастир Тумане у мом срцу even though the menu was open
// and the Page was right there — against a faithful mock of that dialog:
// 200 navigation links before the dialog in DOM order, rows that are plain
// divs instead of links, a virtualised list, and a stored name (Chinese)
// that differs from the Facebook display name (Serbian).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {pickIdentityLink, createBrowserService} = require('../src/main/browser.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');
const {MediaService} = require('../src/main/media.cjs');

const boolLoc = visible => ({count: async () => visible ? 1 : 0, nth() { return this; }, isVisible: async () => visible});
function loginPage() {
  return {
    url: () => 'https://www.facebook.com/',
    bringToFront: async () => {},
    locator: selector => selector === 'body'
      ? {innerText: async () => 'Манастир Тумане у мом срцу · Најновије објаве'}
      : selector === SELECTORS.authenticated ? boolLoc(true)
      : selector === '[role="navigation"],nav' ? boolLoc(true)
      : selector === '[role="main"],main,[role="feed"]' ? boolLoc(true)
      : selector.startsWith('a[href^="/groups/"]') ? boolLoc(true)
      : boolLoc(false),
  };
}

// A world that looks like real Facebook: nav links first, then the identity
// dialog (a portal at the end of the DOM) with one row per identity.
// Options: menuAlreadyOpen (the classic dropdown is open before the switch
// starts), collapsedMenu (the classic menu shows only the first profile plus
// a "see all" row; the full list appears only in the dialog it opens).
function makeWorld({rows, navCount = 200, initialIdentity = '615794229298881', virtualised = 0, dialogPresent = true, menuAlreadyOpen = false, collapsedMenu = false}) {
  const world = {identity: initialIdentity, menuOpened: menuAlreadyOpen, menuClicks: 0, query: '', filledQueries: [], dialogNow: false};
  const navLinks = Array.from({length: navCount}, (_, i) => ({href: 'https://www.facebook.com/groups/' + (1000 + i), text: '小组 ' + (1000 + i), targetId: ''}));
  const rowEl = row => ({
    isVisible: async () => true,
    getAttribute: async name => name === 'href' ? (row.href || '') : name === 'aria-checked' ? (world.identity === row.targetId ? 'true' : 'false') : '',
    innerText: async () => row.text,
    click: async () => { if (row.seeAll) { world.dialogNow = true; world.menuOpened = false; } else { world.identity = row.targetId; world.menuOpened = false; } },
  });
  const visibleRows = () => {
    if (world.query) return rows.filter(r => r.text.toLowerCase().includes(world.query.toLowerCase()));
    return virtualised > 0 ? rows.slice(0, virtualised) : rows;
  };
  const searchInput = {
    isVisible: async () => true,
    fill: async value => { world.query = value; world.filledQueries.push(value); },
    click: async () => {},
  };
  const dialog = {
    count: async () => ((dialogPresent && world.menuOpened) || world.dialogNow) ? 1 : 0,
    first() { return this; },
    isVisible: async () => (dialogPresent && world.menuOpened) || world.dialogNow,
    locator: sel => sel === 'input'
      ? {count: async () => 1, nth: () => searchInput}
      : {count: async () => visibleRows().length, nth: i => rowEl(visibleRows()[i])},
  };
  // Whole-page candidates, in DOM order: nav first, classic-menu rows last.
  // A collapsed classic menu renders only the first profile plus "see all".
  const menuRows = collapsedMenu
    ? [rows[0], {text: '查看所有个人主页和公共主页', targetId: '', seeAll: true}]
    : rows;
  const allPageLinks = [...navLinks.map(rowEl), ...menuRows.map(rowEl)];
  const page = loginPage();
  page.keyboard = {press: async () => { world.menuOpened = false; }};
  const menuButton = {isVisible: async () => true, click: async () => { world.menuClicks++; world.menuOpened = true; }};
  page.locator = selector => {
    if (selector === 'body') return {innerText: async () => 'Манастир Тумане у мом срцу · Најновије објаве'};
    if (selector === SELECTORS.authenticated) return boolLoc(true);
    if (selector === '[role="navigation"],nav') return boolLoc(true);
    if (selector === '[role="main"],main,[role="feed"]') return boolLoc(true);
    if (selector.startsWith('a[href^="/groups/"]')) return boolLoc(true);
    if (selector.startsWith('[role="dialog"]')) return dialog;
    if (selector.startsWith(':text(')) return boolLoc(world.menuOpened);
    if (selector.includes('aria-label="Account"')) return {count: async () => 1, nth: () => menuButton, isVisible: async () => true};
    if (selector.includes('a[href]')) return {count: async () => allPageLinks.length, nth: i => allPageLinks[i]};
    return boolLoc(false);
  };
  const context = new EventEmitter();
  Object.assign(context, {
    pages: () => [page],
    newPage: async () => page,
    setDefaultTimeout: () => {},
    close: async () => { context.emit('close'); },
    cookies: async () => [{name: 'c_user', value: '615794229298881'}, {name: 'i_user', value: world.identity}],
  });
  return {world, page, context, allPageLinks};
}

function serviceFor(t, data, context, folder, media) {
  const store = {read: () => structuredClone(data), update: (_label, fn) => { fn(data); }};
  const service = createBrowserService({store, vault: {getAccount: async () => ({}), redact: s => s}, dataDir: folder, media: media || {}, launchContext: async () => context, sleep: async () => {}});
  t.after(async () => { await service.close(); fs.rmSync(folder, {recursive: true, force: true}); });
  return service;
}
function baseData() {
  return {accounts: [{id: 'a', email: 'carroll@example.invalid', fbid: '615794229298881', name: 'Carroll Rosemary'}],
    pages: [{id: '106030242480926', name: '我心中的图景与影像', url: 'https://www.facebook.com/Saintvasilije02'}],
    groups: [], posts: [], jobs: [], records: [],
    bindings: [{page: '106030242480926', account: 'a'}], pools: [],
    settings: {showBrowserWindow: true, autoSelectPageIdentity: true, autoLoginOnTask: true}};
}

test('pickIdentityLink matches the Facebook display name when the stored name differs', () => {
  const items = [
    {id: '', text: 'Манастир Тумане у мом срцу', slug: ''},
    {id: '', text: 'Тиха светлост испод Острога', slug: ''},
  ];
  assert.equal(pickIdentityLink(items, {id: '106030242480926', name: '我心中的图景与影像', altName: 'Манастир Тумане у мом срцу', slug: ''}), 0);
  const tied = [
    {id: '', text: 'Манастир Тумане у мом срцу', slug: ''},
    {id: '', text: 'Манастир Тумане у мом срцу', slug: ''},
  ];
  assert.equal(pickIdentityLink(tied, {id: '999', name: '我心中的图景与影像', altName: 'Манастир Тумане у мом срцу', slug: ''}), -1);
});

test('the user’s exact failure: 200 nav links hide the dialog rows from a whole-page read, but the dialog-scoped read finds the Page by slug', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-800-dialog-'));
  const rows = [
    {href: 'https://www.facebook.com/Saintvasilije02', text: 'Манастир Тумане у мом срцу\n134条通知', targetId: '106030242480926'},
    {href: 'https://www.facebook.com/profile.php?id=615794229298881', text: 'Carroll Rosemary', targetId: '615794229298881'},
  ];
  const {world, context, allPageLinks} = makeWorld({rows, navCount: 200});
  // Root cause, proven on the mock DOM: the old whole-page read capped at
  // 180 links never reached the dialog rows at index 200+.
  const first180 = await Promise.all(allPageLinks.slice(0, 180).map(async el => el.getAttribute('href')));
  assert.equal(first180.some(h => h.includes('Saintvasilije02')), false);
  const data = baseData();
  const service = serviceFor(t, data, context, folder, {pageDisplayName: async () => 'Манастир Тумане у мом срцу'});
  const switched = await service.waitForTask(service.switchIdentity('a', '106030242480926').taskId);
  assert.equal(switched.status, 'succeeded');
  assert.equal(switched.message, '当前身份：专页 · 我心中的图景与影像');
  assert.equal(data.accounts[0].currentIdentity.id, '106030242480926');
  assert.equal(world.identity, '106030242480926');
  // The Facebook display name is saved on the Page for later switches.
  assert.equal(data.pages[0].fbName, 'Манастир Тумане у мом срцу');
});

test('non-link rows in a virtualised list: the search box finds the Page by its Facebook display name', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-800-search-'));
  const rows = [
    {text: 'Carroll Rosemary', targetId: '615794229298881'},
    {text: 'Тиха светлост испод Острога', targetId: '61580026990078'},
    {text: 'Anka Jovanović', targetId: '615000000000001'},
    {text: 'Sofija Popović', targetId: '615000000000002'},
    {text: 'Marija Ilić', targetId: '615000000000003'},
    {text: 'Вечная Надежда', targetId: '615000000000004'},
    {text: 'Света ПЕТКА † Sveta PETKA', targetId: '615000000000005'},
    {text: 'Православна Sveta Petka', targetId: '615000000000006'},
    {text: 'Манастир Тумане у мом срцу', targetId: '106030242480926'},
  ];
  const {world, context} = makeWorld({rows, navCount: 200, virtualised: 5});
  const data = baseData();
  const service = serviceFor(t, data, context, folder, {pageDisplayName: async () => 'Манастир Тумане у мом срцу'});
  const switched = await service.waitForTask(service.switchIdentity('a', '106030242480926').taskId);
  assert.equal(switched.status, 'succeeded');
  assert.deepEqual(world.filledQueries, ['Манастир Тумане у мом срцу']);
  assert.equal(world.identity, '106030242480926');
});

test('already acting as the Page: no menu is opened at all', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-800-current-'));
  const rows = [
    {href: 'https://www.facebook.com/Saintvasilije02', text: 'Манастир Тумане у мом срцу', targetId: '106030242480926'},
    {href: 'https://www.facebook.com/profile.php?id=615794229298881', text: 'Carroll Rosemary', targetId: '615794229298881'},
  ];
  const {world, context} = makeWorld({rows, initialIdentity: '106030242480926'});
  const data = baseData();
  const service = serviceFor(t, data, context, folder, {pageDisplayName: async () => 'Манастир Тумане у мом срцу'});
  const switched = await service.waitForTask(service.switchIdentity('a', '106030242480926').taskId);
  assert.equal(switched.status, 'succeeded');
  assert.equal(world.menuClicks, 0);
});

test('no dialog (classic dropdown): the deep scan still finds the Page past 120 links', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-800-classic-'));
  const rows = [
    {href: 'https://www.facebook.com/Saintvasilije02', text: 'Манастир Тумане у мом срцу', targetId: '106030242480926'},
    {href: 'https://www.facebook.com/profile.php?id=615794229298881', text: 'Carroll Rosemary', targetId: '615794229298881'},
  ];
  const {world, context} = makeWorld({rows, navCount: 230, dialogPresent: false});
  const data = baseData();
  const service = serviceFor(t, data, context, folder, {pageDisplayName: async () => 'Манастир Тумане у мом срцу'});
  const switched = await service.waitForTask(service.switchIdentity('a', '106030242480926').taskId);
  assert.equal(switched.status, 'succeeded');
  assert.equal(world.identity, '106030242480926');
});

test('pageDisplayName reads the Facebook display name and caches it', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    requests++;
    assert.match(String(url), /graph\.facebook\.com\/v27\.0\/106030242480926\?fields=name/);
    return new Response(JSON.stringify({name: 'Манастир Тумане у мом срцу'}), {headers: {'content-type': 'application/json'}});
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-800-name-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const store = {read: () => ({settings: {graphVersion: 'v27.0'}}), update: () => {}};
  const media = new MediaService({store, dataDir: dir, google: {}, vault: {getKeys: () => ({appToken: 'fixture-app-token'})}, imageTools: {}, emit: () => {}});
  assert.equal(await media.pageDisplayName('106030242480926'), 'Манастир Тумане у мом срцу');
  assert.equal(await media.pageDisplayName('106030242480926'), 'Манастир Тумане у мом срцу');
  assert.equal(requests, 1);
  assert.equal(await media.pageDisplayName('not-an-id'), '');
});

// --- V8.0.1: the classic dropdown in the user's 16:57 screenshots. The
// menu is open, the Page is the first row, and the browser is already on
// the Page — yet the job failed. Three gaps the V8.0.0 code still had:
// (1) on a long page the 500-link deep scan still stops before the menu
// portal; (2) a menu that is already open gets toggled shut by the avatar
// click; (3) a collapsed menu only shows the first profile plus "see all".

test('classic menu on a 600-link page: the from-end scan finds the Page where the 500 deep scan stops', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-801-longpage-'));
  const rows = [
    {href: 'https://www.facebook.com/Saintvasilije02', text: 'Манастир Тумане у мом срцу', targetId: '106030242480926'},
    {href: 'https://www.facebook.com/profile.php?id=615794229298881', text: 'Carroll Rosemary', targetId: '615794229298881'},
  ];
  const {world, context, allPageLinks} = makeWorld({rows, navCount: 600, dialogPresent: false});
  // The old deep scan (first 500 candidates) never reaches the menu rows
  // at index 600+ on a group page full of posts.
  const first500 = await Promise.all(allPageLinks.slice(0, 500).map(async el => el.getAttribute('href')));
  assert.equal(first500.some(h => h.includes('Saintvasilije02')), false);
  const data = baseData();
  const service = serviceFor(t, data, context, folder, {pageDisplayName: async () => 'Манастир Тумане у мом срцу'});
  const switched = await service.waitForTask(service.switchIdentity('a', '106030242480926').taskId);
  assert.equal(switched.status, 'succeeded');
  assert.equal(world.identity, '106030242480926');
});

test('classic menu already open: the avatar button is not clicked again', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-801-open-'));
  const rows = [
    {href: 'https://www.facebook.com/Saintvasilije02', text: 'Манастир Тумане у мом срцу', targetId: '106030242480926'},
    {href: 'https://www.facebook.com/profile.php?id=615794229298881', text: 'Carroll Rosemary', targetId: '615794229298881'},
  ];
  const {world, context} = makeWorld({rows, navCount: 230, dialogPresent: false, menuAlreadyOpen: true});
  const data = baseData();
  const service = serviceFor(t, data, context, folder, {pageDisplayName: async () => 'Манастир Тумане у мом срцу'});
  const switched = await service.waitForTask(service.switchIdentity('a', '106030242480926').taskId);
  assert.equal(switched.status, 'succeeded');
  assert.equal(world.menuClicks, 0, 'clicking the avatar would have toggled the open menu shut');
  assert.equal(world.identity, '106030242480926');
});

test('collapsed classic menu: "see all" opens the dialog, and the switch goes through it', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-801-seeall-'));
  const rows = [
    {href: 'https://www.facebook.com/profile.php?id=615794229298881', text: 'Carroll Rosemary', targetId: '615794229298881'},
    {text: 'Манастир Тумане у мом срцу', targetId: '106030242480926'},
  ];
  const {world, context} = makeWorld({rows, navCount: 230, dialogPresent: false, collapsedMenu: true});
  const data = baseData();
  const service = serviceFor(t, data, context, folder, {pageDisplayName: async () => 'Манастир Тумане у мом срцу'});
  const switched = await service.waitForTask(service.switchIdentity('a', '106030242480926').taskId);
  assert.equal(switched.status, 'succeeded');
  assert.equal(world.dialogNow, true, 'the see-all row should have opened the modal dialog');
  assert.equal(world.identity, '106030242480926');
});

test('library thumbnails show the whole frame, not a cropped centre', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
  assert.match(css, /\.post-visual>\.media img\{object-fit:contain\}/);
  assert.match(css, /\.post-visual\{height:240px/);
});
