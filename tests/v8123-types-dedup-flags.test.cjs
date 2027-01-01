'use strict';
// V8.1.23: 6 种帖文类型、跨专页同小组防重复、排帖随机错开 2–5 分钟、帖文库 AI 标签 / WhatsApp 开关、
// 任务进度最新在上，以及代码审查修复（防重发标记、逾期误判、卡住的执行中任务、夏令时等）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {openStore, archiveJobRows} = require('../src/main/store.cjs');
const {createDomain, normalizePublishModeInput, resolvePublishMode, planPageTimes, dedupKey, PUBLISH_MODE_LABELS, computeQuickStartTime, mergeDuplicateJobs} = require('../src/main/domain.cjs');
const {createScheduler} = require('../src/main/scheduler.cjs');
const {parseImport} = require('../src/main/imports.cjs');

async function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v8123-'));
  const store = await openStore({dataDir: dir});
  t.after(() => { try { store.close(); } catch {} fs.rmSync(dir, {recursive: true, force: true}); });
  const domain = createDomain(store);
  return {dir, store, domain};
}
function seed(domain) {
  const pageA = domain.saveEntity('pages', {id: '111111', name: 'A 专页'});
  const pageB = domain.saveEntity('pages', {id: '222222', name: 'B 专页'});
  const group = domain.saveEntity('groups', {id: '555555', name: 'C 小组'});
  const account = domain.saveEntity('accounts', {name: '账号', email: 'a@example.invalid'});
  for (const p of [pageA, pageB]) { domain.setBindings(p.id, [account.id]); domain.setPool(p.id, [group.id]); }
  return {pageA, pageB, group, account};
}

test('V8.1.23: 帖文类型只有 6 种，表格写法按用户定义识别', () => {
  const cases = {
    '文字帖': 'text', '文字贴': 'text', '纯文字': 'text', '1': 'text',
    '图文帖': 'text_image', '图文': 'text_image', '图片+文字': 'text_image', '2': 'text_image', '图片': 'image',
    '彩帖': 'bg_text', '彩色背景文字': 'bg_text', '背景文字': 'bg_text', '3': 'bg_text',
    '视频帖': 'video', '视频': 'video', '4': 'video',
    '合成图': 'bg_text_image', '彩色背景图文': 'bg_text_image', 'bg_text_image': 'bg_text_image', '背景图文': 'bg_text_image', '5': 'bg_text_image',
    '本地拼接': 'local_composite',
    'Reels': 'reels', '短视频': 'reels', '6': 'reels',
  };
  for (const [input, mode] of Object.entries(cases)) assert.equal(normalizePublishModeInput(input), mode, input);
  assert.equal(PUBLISH_MODE_LABELS.text, '1 文字帖');
  assert.equal(PUBLISH_MODE_LABELS.image, '2 图文帖');
  assert.equal(PUBLISH_MODE_LABELS.text_image, '2 图文帖');
  assert.equal(PUBLISH_MODE_LABELS.bg_text, '3 彩帖');
  assert.equal(PUBLISH_MODE_LABELS.video, '4 视频帖');
  assert.equal(PUBLISH_MODE_LABELS.bg_text_image, '5 合成图（背景ID+原图）');
  assert.equal(PUBLISH_MODE_LABELS.reels, '6 Reels');
  // 自动识别：没有背景图 ID 的文字 / 图文永远不加彩色背景；有背景图 ID + 图片 = Facebook 原生 bg_text_image（非本地拼接）。
  assert.equal(resolvePublishMode({foreign: 'Amin'}), 'text');
  assert.equal(resolvePublishMode({foreign: 'Amin', mediaId: 'a'.repeat(64)}), 'text_image');
  assert.equal(resolvePublishMode({foreign: 'Amin', bgId: '248623902401250'}), 'bg_text');
  assert.equal(resolvePublishMode({foreign: 'Amin', bgId: '248623902401250', mediaId: 'a'.repeat(64)}), 'bg_text_image');
});

test('V8.1.23: 明确写了文字帖 / 图文帖时，即使表格里填了背景图 ID，任务也不带彩色背景', async t => {
  const {domain} = await workspace(t); const e = seed(domain);
  const post = domain.saveEntity('posts', {foreign: 'Amin', bgId: '248623902401250', publishMode: '文字帖'});
  assert.equal(post.publishMode, 'text');
  const [job] = domain.createJobs({entries: [{post: post.id, page: e.pageA.id, target: '@page', account: e.account.id}], startAt: '2027-01-01T09:00:00Z', intervalMinutes: 15});
  assert.equal(job.publishMode, 'text');
  assert.equal(job.colorBg, false);
  assert.equal(job.bgId, '');
  assert.equal(job.bgStyleId, '');
});

test('V8.1.23: 同一帖文 A 专页发到 C 小组后，B 专页也不能再发 C 小组；专页主页各自独立', async t => {
  const {domain, store} = await workspace(t); const e = seed(domain);
  const post = domain.saveEntity('posts', {foreign: 'Amin'});
  domain.createJobs({entries: [{post: post.id, page: e.pageA.id, target: e.group.id, account: e.account.id}], startAt: '2027-01-01T09:00:00Z', intervalMinutes: 15});
  assert.throws(() => domain.createJobs({entries: [{post: post.id, page: e.pageB.id, target: e.group.id, account: e.account.id}], startAt: '2027-01-01T10:00:00Z', intervalMinutes: 15}), /同一小组不论哪个专页身份都只发一次/);
  // V8.1.24: 专页主页也只能由一个专页发布（A 发了 B 就不能发）。
  domain.createJobs({entries: [{post: post.id, page: e.pageA.id, target: '@page', account: e.account.id}], startAt: '2027-01-01T11:00:00Z', intervalMinutes: 15});
  assert.throws(() => domain.createJobs({entries: [{post: post.id, page: e.pageB.id, target: '@page', account: e.account.id}], startAt: '2027-01-01T12:00:00Z', intervalMinutes: 15}), /每个帖文只能由一个专页发布/);
  assert.equal(store.read().jobs.length, 2);
  assert.equal(dedupKey({post: 'p', page: 'A', target: 'G'}), dedupKey({post: 'p', page: 'B', target: 'G'}));
  assert.equal(dedupKey({post: 'p', page: 'A', target: '@page'}), dedupKey({post: 'p', page: 'B', target: '@page'}));
  assert.notEqual(dedupKey({post: 'p', page: 'A', target: '@page'}), dedupKey({post: 'p', page: 'A', target: 'G'}));
});

test('V8.1.23: 排帖界面把“其他专页已发/已排到该小组”标为不可再排', async () => {
  const {positionStatus} = await import('../src/renderer/binding.mjs');
  const jobs = [{id: 'j1', post: 'p1', page: 'A', target: 'G', status: 'armed', time: '2027-01-01T09:00:00Z'}];
  const st = positionStatus('p1', 'B', 'G', jobs, []);
  assert.equal(st.kind, 'scheduled'); assert.equal(st.otherPage, true);
  const posted = positionStatus('p1', 'B', 'G', [], [{post: 'p1', page: 'A', target: 'G', link: 'https://www.facebook.com/groups/G/posts/1/'}]);
  assert.equal(posted.kind, 'published'); assert.equal(posted.otherPage, true);
  assert.equal(positionStatus('p1', 'B', '@page', jobs, []).kind, 'free');
  // V8.1.24: 专页主页同样占位
  const homeJobs = [{id: 'h1', post: 'p1', page: 'A', target: '@page', status: 'armed', time: '2027-01-01T09:00:00Z'}];
  const home = positionStatus('p1', 'B', '@page', homeJobs, []);
  assert.equal(home.kind, 'scheduled'); assert.equal(home.otherPage, true);
});

test('V8.1.23: 连续排多条帖文时，同专页之间自动随机错开 2–5 分钟', async t => {
  const {domain} = await workspace(t); const e = seed(domain);
  const times = [];
  for (let i = 0; i < 4; i++) {
    const post = domain.saveEntity('posts', {foreign: 'Amin ' + i});
    const [job] = domain.createJobs({entries: [{post: post.id, page: e.pageA.id, target: '@page', account: e.account.id}], startAt: '2027-01-01T09:00:00Z', intervalMinutes: 15});
    times.push(Date.parse(job.time));
  }
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    assert.ok(gap >= 2 * 60000 && gap <= 5 * 60000, 'gap ' + gap / 60000 + ' min');
    assert.equal(gap % 60000, 0);
  }
  // 不传 minGapMs 时保持旧行为（只避开完全相同的时刻）。
  const plain = planPageTimes({startTime: '2027-01-01T09:00:00Z', intervalMinutes: 15, count: 1, existingTimes: ['2027-01-01T09:01:00Z'], page: 'x'});
  assert.equal(plain[0].time, '2027-01-01T09:00:00.000Z');
});

test('V8.1.23: 帖文库 AI 标签 / WhatsApp 开关：单条、批量、表格导入、写入任务快照', async t => {
  const {domain, store} = await workspace(t); const e = seed(domain);
  const post = domain.saveEntity('posts', {foreign: 'Amin'});
  assert.equal(post.fbAiLabel, false); assert.equal(post.whatsappButton, false);
  domain.setPostFlags({ids: [post.id], patch: {fbAiLabel: true, whatsappButton: true}});
  const saved = store.read().posts.find(p => p.id === post.id);
  assert.equal(saved.fbAiLabel, true); assert.equal(saved.whatsappButton, true);
  // 编辑别的字段不会丢开关。
  const edited = domain.saveEntity('posts', {...saved, note: '备注'});
  assert.equal(edited.fbAiLabel, true);
  const [job] = domain.createJobs({entries: [{post: post.id, page: e.pageA.id, target: '@page', account: e.account.id}], startAt: '2027-01-01T09:00:00Z', intervalMinutes: 15});
  assert.equal(job.fbAiLabel, true); assert.equal(job.whatsappButton, true);
  assert.throws(() => domain.setPostFlags({ids: [], patch: {fbAiLabel: true}}), /请先选择帖文/);
  const csv = ['引导语,AI标签,WhatsApp按钮', 'Hello,是,开', 'World,,否'].join('\n');
  const r = parseImport('posts', csv);
  assert.deepEqual(r.errors, []);
  assert.equal(r.rows[0].fbAiLabel, true); assert.equal(r.rows[0].whatsappButton, true);
  assert.equal(r.rows[1].fbAiLabel, false); assert.equal(r.rows[1].whatsappButton, false);
});

test('V8.1.23: 归档不能删掉“已提交但未回填链接”的任务（唯一防重发标记）', () => {
  const state = {jobs: [
    {id: 'a', post: 'p', page: 'P', target: 'G', status: 'needs_review', submissionAttemptedAt: '2027-01-01T09:00:00Z'},
    {id: 'b', post: 'p2', page: 'P', target: 'G', status: 'needs_review', submissionAttemptedAt: '2027-01-01T09:00:00Z'},
    {id: 'c', post: 'p3', page: 'P', target: 'G', status: 'posted', submissionAttemptedAt: '2027-01-01T09:00:00Z'},
  ], records: [{post: 'p2', page: 'P', target: 'G', link: 'https://www.facebook.com/groups/G/posts/2/'}]};
  const r = archiveJobRows(state, {ids: ['a', 'b', 'c']});
  assert.deepEqual(r.archivedIds.sort(), ['b', 'c']);
  assert.equal(r.skipped[0].id, 'a');
  assert.ok(state.jobs.some(j => j.id === 'a'));
});

test('V8.1.23: 合并重复任务时保留已提交的那条，取消未提交的重复任务', () => {
  const s = {records: [], jobs: [
    {id: 'armed', post: 'p', page: 'P', target: 'G', status: 'armed', time: '2027-01-01T09:00:00Z'},
    {id: 'sub', post: 'p', page: 'P', target: 'G', status: 'needs_review', submissionAttemptedAt: '2027-01-01T08:00:00Z', time: '2027-01-01T08:00:00Z'},
  ]};
  mergeDuplicateJobs(s);
  assert.equal(s.jobs.find(j => j.id === 'sub').status, 'needs_review');
  assert.equal(s.jobs.find(j => j.id === 'armed').status, 'canceled');
});

test('V8.1.23: “明天指定时间”跨夏令时切换也按当地墙钟计算', () => {
  // Europe/Athens 2026-10-25 凌晨从夏令时切回冬令时；前一天选“明天 09:00”。
  const nowMs = Date.parse('2026-10-24T05:00:00Z'); // 当地 08:00 (EEST)
  const r = computeQuickStartTime({option: 'tomorrow', nowMs, timeOfDay: '09:00', timezone: 'Europe/Athens'});
  assert.equal(r.time, '2026-10-25T07:00:00.000Z'); // 当地 09:00 (EET, UTC+2)
});

function schedulerFixture(jobs, {nowMs = Date.parse('2027-01-01T12:00:00Z'), tasks = []} = {}) {
  let state = {jobs, bindings: [{page: 'P', account: 'acct'}], pools: [{page: 'P', group: 'G', enabled: true}], records: [], settings: {overdueMaxMinutes: 60, overduePolicy: 'confirm'}};
  const store = {read: () => structuredClone(state), update: (label, fn) => { const next = structuredClone(state); fn(next); state = next; return structuredClone(state); }};
  const calls = [];
  let clock = nowMs;
  const browser = {listTasks: () => tasks, prepare: (id, options) => { calls.push({id, ...options}); }, cancel: () => {}};
  const scheduler = createScheduler({store, browser, now: () => clock, autoTick: false});
  return {scheduler, store, calls, advance: ms => { clock += ms; }};
}

test('V8.1.23: 卡在“执行中”但浏览器任务已结束的排帖会被纠正，不再一直挡住同专页', async () => {
  const old = '2027-01-01T11:00:00Z';
  const f = schedulerFixture([]);
  f.store.update('seed', s => { s.jobs.push(
    {id: 'r1', post: 'p', page: 'P', target: 'G', account: 'acct', status: 'running', mode: 'automatic', time: old, updated: old},
    {id: 'r2', post: 'p2', page: 'P', target: 'G', account: 'acct', status: 'running', mode: 'automatic', time: old, updated: old, submissionAttemptedAt: old},
  ); });
  await f.scheduler.tick();
  const jobs = f.store.read().jobs;
  assert.equal(jobs.find(j => j.id === 'r1').status, 'failed');
  assert.equal(jobs.find(j => j.id === 'r2').status, 'needs_review');
  f.scheduler.close();
});

test('V8.1.23: 调度器自己排队延后的任务不会被当成“逾期”暂停；手动启动过的旧任务也不会', async () => {
  const time = '2027-01-01T09:00:00Z'; // 已过 3 小时（超过 60 分钟补发窗口）
  const f = schedulerFixture([{id: 'j1', post: 'p', page: 'P', target: 'G', account: 'acct', status: 'paused', mode: 'automatic', time}]);
  f.scheduler.start(['j1']);
  await f.scheduler.tick();
  assert.notEqual(f.store.read().jobs[0].status, 'paused', '手动恢复的任务不应立即又被逾期策略暂停');
  assert.ok(f.calls.length >= 1, '已派发');
  assert.ok(f.calls.every(c => c.id === 'j1'));
  f.scheduler.close();
});

test('V8.1.23: 源码检查 —— Reels 选择器、专页受限判定、备用账号、任务进度排序、帖文库开关', () => {
  const browserSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'browser.cjs'), 'utf8');
  assert.ok(!browserSrc.includes(`firstVisible(page, ['[role="main"]`), 'Reels 选择器必须是字符串');
  assert.ok(browserSrc.includes('const notPublished = probe.composerOpen === true;'));
  assert.ok(browserSrc.includes("clone.querySelectorAll('[contenteditable=\"true\"]').forEach(e => e.remove());"), '受限判定不读用户正文');
  assert.ok(browserSrc.includes("y.status === 'verified'"));
  assert.ok(!browserSrc.includes('loginStatus'));
  assert.ok(browserSrc.includes('reelIdsBefore'));
  assert.ok(browserSrc.includes('applyComposerPublishOptions'));
  assert.ok(browserSrc.includes("job.target === '@page' && (livePost ? livePost.whatsappButton"));
  const ui = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'ui.jsx'), 'utf8');
  assert.ok(!ui.includes('tasks.slice().reverse()'), '任务进度不再二次反转');
  assert.ok(ui.includes('(stamp(b.t)-stamp(a.t))'));
  const pub = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Publishing.jsx'), 'utf8');
  assert.ok(pub.includes('已排 {scheduledCount} 次'));
  assert.ok(pub.includes("posts:set-flags"));
  assert.ok(pub.includes('AI 标签 · '));
  assert.ok(pub.includes('WhatsApp 按钮 · '));
  const preload = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'preload.cjs'), 'utf8');
  assert.ok(preload.includes("'posts:set-flags'"));
});
