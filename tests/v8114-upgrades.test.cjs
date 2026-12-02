'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {parseStoryCreatePayload, parseStoryCreateResponseText} = require('../src/main/color-post-adapter.cjs');
const {createDomain, defaultState, validateState, canonicalPostURL} = require('../src/main/domain.cjs');
const {parseImport, commitImport} = require('../src/main/imports.cjs');
const {postIdentity} = require('../src/main/browser-selectors.cjs');
const {warmUpBrowse} = require('../src/main/browser-warmup.cjs');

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

test('V8.1.14: GraphQL story_create succeeds even when non-fatal Relay fragment errors accompany data', () => {
  const withUrl = {
    data: {
      story_create: {
        story: {
          url: 'https://www.facebook.com/groups/9000000000000103/posts/999888777666/',
          post_id: '999888777666',
        },
      },
    },
    errors: [
      {message: 'Missing required variable value for fragment', code: 1675004, path: ['story_create', 'story', 'comet_sections']},
      {message: 'field_exception on optional relay field'},
    ],
  };
  const parsed = parseStoryCreatePayload(withUrl, {targetKind: 'group', groupId: '9000000000000103', jobId: 'job_1'});
  assert.equal(parsed.ok, true);
  assert.equal(parsed.url, 'https://www.facebook.com/groups/9000000000000103/posts/999888777666/');
  assert.equal(parsed.postId, '999888777666');
  assert.ok(Array.isArray(parsed.warnings) && parsed.warnings.length === 2);

  // Pending-approval group post with NDJSON chunks + non-fatal errors
  const ndjson = [
    JSON.stringify({
      data: {story_create: {story: {id: 'S:_I9000000000000103:VK:12345'}}},
      errors: [{message: 'missing_required_variable_value'}],
    }),
    JSON.stringify({data: {node: null}, errors: [{message: 'field_exception'}]}),
  ].join('\n');
  const pendingParsed = parseStoryCreateResponseText(ndjson, {targetKind: 'group', groupId: '9000000000000103', jobId: 'job_pending_42'});
  assert.equal(pendingParsed.ok, true);
  assert.equal(pendingParsed.pendingApproval, true);
  assert.equal(pendingParsed.url, 'https://www.facebook.com/groups/9000000000000103/my_pending_content#pending_job_pending_42');

  // Pending link is accepted by domain canonicalPostURL and browser-selectors postIdentity
  assert.equal(canonicalPostURL(pendingParsed.url), 'group-pending:9000000000000103:pending_job_pending_42');
  const idInfo = postIdentity(pendingParsed.url);
  assert.equal(idInfo?.type, 'post');
  assert.equal(idInfo?.ownerType, 'group');
  assert.equal(idInfo?.owner, '9000000000000103');
});

test('V8.1.14: deleteEntity supports force cascade delete while blocking actively running jobs', () => {
  const s = defaultState();
  s.pages.push({id: '900000000000102', name: 'Test Page', url: 'https://www.facebook.com/900000000000102'});
  s.groups.push({id: '900000000000110', name: 'Test Group', url: 'https://www.facebook.com/groups/900000000000110'});
  s.posts.push({id: 'post_1', foreign: 'Hello world', zh: '', guideNo: '', promo: '', bgId: '', drive: '', aiLabel: true});
  s.records.push({
    id: 'rec_1', page: '900000000000102', post: 'post_1', target: '900000000000110', account: '',
    link: 'https://www.facebook.com/groups/900000000000110/posts/900000000000111/',
    published: new Date().toISOString(), captured: '', likes: null, comments: null, shares: null, history: [], source: 'test',
  });
  const store = memoryStore(s);
  const domain = createDomain(store);

  // Default (force: false) still blocks deletion
  assert.throws(() => domain.deleteEntity('posts', 'post_1'), /被排帖或发布历史使用/);

  // force: true removes blocking records & entity cleanly
  const res = domain.deleteEntity('posts', 'post_1', {force: true});
  assert.equal(res.deleted, 'post_1');
  assert.equal(res.removedRecords, 1);
  assert.equal(store.read().posts.length, 0);
  assert.equal(store.read().records.length, 0);

  // Actively running job is still protected even with force: true
  const s2 = defaultState();
  s2.pages.push({id: '900000000000102', name: 'Test Page', url: 'https://www.facebook.com/900000000000102'});
  s2.posts.push({id: 'post_run', foreign: 'Running post', zh: '', guideNo: '', promo: '', bgId: '', drive: '', aiLabel: true});
  s2.jobs.push({
    id: 'job_run', page: '900000000000102', post: 'post_run', target: '@page', account: '',
    status: 'running', mode: 'automatic', time: new Date().toISOString(), caption: 'Running post',
  });
  const domain2 = createDomain(memoryStore(s2));
  assert.throws(() => domain2.deleteEntity('posts', 'post_run', {force: true}), /正在执行中/);
});

test('V8.1.14: beginRecheck and reconcilePostedJobs auto-heal needs_review jobs that already have a record', () => {
  const s = defaultState();
  s.pages.push({id: '900000000000102', name: 'Test Page', url: 'https://www.facebook.com/900000000000102'});
  s.groups.push({id: '900000000000110', name: 'Test Group', url: 'https://www.facebook.com/groups/900000000000110'});
  s.posts.push({id: 'post_1', foreign: 'Hello', zh: '', guideNo: '', promo: '', bgId: '', drive: '', aiLabel: true});
  s.jobs.push({
    id: 'job_1', page: '900000000000102', post: 'post_1', target: '900000000000110', account: '',
    status: 'needs_review', mode: 'automatic', time: new Date().toISOString(),
    submissionAttemptedAt: new Date().toISOString(), caption: 'Hello',
    error: '发布后核查异常：未匹配到目标专页作者标识',
  });
  s.records.push({
    id: 'rec_1', page: '900000000000102', post: 'post_1', target: '900000000000110', account: '',
    link: 'https://www.facebook.com/groups/900000000000110/posts/900000000000111/',
    published: new Date().toISOString(), captured: '', likes: null, comments: null, shares: null, history: [], source: 'test',
  });
  const store = memoryStore(s);
  const domain = createDomain(store);

  const recheck = domain.beginRecheck('job_1');
  assert.equal(recheck.reconciled, true);
  assert.equal(recheck.status, 'posted');
  assert.equal(store.read().jobs[0].status, 'posted');
  assert.equal(store.read().jobs[0].link, 'https://www.facebook.com/groups/900000000000110/posts/900000000000111/');
});

test('V8.1.14: account import extracts password and 2FA into accountSecrets without leaking into SQLite rows', () => {
  const csv = [
    '账号名称,登录用户名,登录密码,二步验证,Facebook账号ID,用途',
    '主发账号A,alice@example.com,MySecretPass123!,JBSWY3DPEHPK3PXP,61550000111222,发布 / 采集',
    '备用账号B,bob@example.com,,,61550000333444,发布',
  ].join('\n');
  const parsed = parseImport('accounts', csv);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.accountSecrets.length, 1);
  assert.equal(parsed.accountSecrets[0].index, 0);
  assert.equal(parsed.accountSecrets[0].password, 'MySecretPass123!');
  assert.equal(parsed.accountSecrets[0].totp, 'JBSWY3DPEHPK3PXP');
  assert.deepEqual(parsed.secretFlags, [
    {hasPassword: true, hasTotp: true},
    {hasPassword: false, hasTotp: false},
  ]);

  // Verify SQLite state validation accepts committed rows with zero secret keys
  const store = memoryStore();
  const domain = createDomain(store);
  const first = commitImport(domain, 'accounts', parsed);
  assert.equal(first.addedCount, 2);
  const stored = store.read().accounts;
  assert.equal(stored.length, 2);
  for (const a of stored) {
    assert.equal(Object.hasOwn(a, 'password'), false);
    assert.equal(Object.hasOwn(a, 'totp'), false);
  }

  // Re-importing updates existing accounts by fbid/email instead of duplicating
  const second = commitImport(domain, 'accounts', parseImport('accounts', csv));
  assert.equal(second.addedCount, 0);
  assert.equal(store.read().accounts.length, 2);
});

test('V8.1.14: warmUpBrowse visits Facebook home and group feed naturally when groupUrl is given', async () => {
  const visited = [];
  let curUrl = 'https://www.facebook.com/groups/900000000000110';
  const page = {
    url: () => curUrl,
    goto: async u => { curUrl = u; visited.push(u); },
    evaluate: async () => 0,
    mouse: {wheel: async () => {}},
    goBack: async () => {},
  };
  const result = await warmUpBrowse(page, {
    sleep: async () => {},
    step: () => {},
    full: true,
    groupUrl: 'https://www.facebook.com/groups/900000000000110',
    targetDurationMs: 25000,
    jitterRatio: 0,
    rng: () => 0.8,
  });
  assert.ok(result.stages > 0, 'warmUpBrowse should run browse stages');
  assert.ok(visited.some(u => u === 'https://www.facebook.com/'), 'should browse Facebook Home feed');
  assert.ok(visited.some(u => u.includes('/groups/900000000000110')), 'should browse target group feed');
});

test('V8.1.14: renderer uses themed confirm dialog everywhere (zero native window.confirm)', () => {
  const rendererDir = path.join(ROOT, 'src/renderer');
  const files = fs.readdirSync(rendererDir).filter(f => /\.(jsx|mjs)$/.test(f));
  for (const file of files) {
    const content = fs.readFileSync(path.join(rendererDir, file), 'utf8');
    assert.equal(content.includes('window.confirm'), false, `${file} must not use native window.confirm`);
  }
  const management = fs.readFileSync(path.join(rendererDir, 'Management.jsx'), 'utf8');
  assert.ok(management.includes('<Avatar entity={activeIdentityAvatarEntity(a,state.pages)} size={36}/>'), 'RelationsView must show account avatars');
});
