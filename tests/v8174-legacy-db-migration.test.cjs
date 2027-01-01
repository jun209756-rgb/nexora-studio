'use strict';

// V8.1.88: 旧版数据库无损升级回归测试（确保从 V8.1.72 / V8.1.67 等无 postEdits/batches 字段的旧库启动时直接无损打开，绝不误报“本地数据库损坏或格式不支持”）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openStore, loadSQL } = require('../src/main/store.cjs');
const { defaultState, createDomain } = require('../src/main/domain.cjs');
const { createPostEditScheduler } = require('../src/main/post-edits.cjs');

const ROOT = path.join(__dirname, '..');

test('V8.1.88: 版本号与 validateState 中可选列表默认值必须在 LISTS 校验循环之前', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.94');

  const domainSrc = fs.readFileSync(path.join(ROOT, 'src/main/domain.cjs'), 'utf8');
  const loopIdx = domainSrc.indexOf('for (const kind of LISTS)');
  const batchesIdx = domainSrc.indexOf('if (!Array.isArray(s.batches))');
  const postEditsIdx = domainSrc.indexOf('if (!Array.isArray(s.postEdits))');
  assert.ok(loopIdx > 0, 'LISTS loop must exist');
  assert.ok(batchesIdx > 0 && batchesIdx < loopIdx, 's.batches default must run BEFORE LISTS validation loop');
  assert.ok(postEditsIdx > 0 && postEditsIdx < loopIdx, 's.postEdits default must run BEFORE LISTS validation loop');

  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  assert.ok(mainSrc.includes("startup/runtime:cause"), 'fatal() must also record error.cause in startup.log');
});

test('V8.1.88: 真实 V8.1.72 与 V8.1.67 旧 SQLite 数据库（缺少 postEdits / batches）可直接无损打开并正常创建改帖', async t => {
  const SQL = await loadSQL();

  for (const label of ['v8172-no-postEdits', 'v8167-no-batches-no-postEdits']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexora-${label}-`));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    // 1. 写入一份真实旧版 workspace.sqlite3（不含 postEdits，第二轮连 batches 也不含）
    const legacy = defaultState();
    delete legacy.postEdits;
    if (label === 'v8167-no-batches-no-postEdits') delete legacy.batches;
    legacy.revision = 42;
    legacy.accounts.push({ id: 'acc_legacy', name: '旧版账号', email: 'old@example.test', fbid: '100001', status: 'verified' });
    legacy.pages.push({ id: '61500000000088', name: '旧版专页', url: 'https://www.facebook.com/61500000000088' });
    legacy.bindings.push({ page: '61500000000088', account: 'acc_legacy' });
    legacy.posts.push({ id: 'post_legacy_1', foreign: 'Legacy post text', zh: '旧版中文', drive: '', promo: '', bgId: '', guideNo: 'G1', aiLabel: true });
    legacy.records.push({
      id: 'rec_legacy_1',
      post: 'post_legacy_1',
      page: '61500000000088',
      target: '@page',
      link: 'https://www.facebook.com/61500000000088/posts/123456789/',
      published: '2026-12-27T10:00:00.000Z',
      likes: 25,
      comments: 4,
      shares: 2,
      captured: '2026-12-27T12:00:00.000Z',
      history: [],
    });

    const db = new SQL.Database();
    db.run('CREATE TABLE workspace(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, body TEXT NOT NULL)');
    db.run('INSERT INTO workspace(id,revision,body) VALUES(1,?,?)', [legacy.revision, JSON.stringify(legacy)]);
    fs.writeFileSync(path.join(dir, 'workspace.sqlite3'), Buffer.from(db.export()));
    db.close();

    // 2. 用新版 openStore 打开旧库：必须无报错且完整保留全部旧数据
    const store = await openStore({ dataDir: dir });
    const loaded = store.read();
    assert.equal(loaded.revision, 42);
    assert.equal(loaded.pages.length, 1);
    assert.equal(loaded.posts.length, 1);
    assert.equal(loaded.records.length, 1);
    assert.deepEqual(loaded.postEdits, []);
    assert.deepEqual(loaded.batches, []);

    // 3. 在迁移后的旧库上创建改帖、关闭并重新打开，验证持久化完全正常
    const domain = createDomain(store);
    domain.setPostPinnedComment({ ids: ['post_legacy_1'], pinnedComment: '旧库升级后的置顶留言' });
    const sched = createPostEditScheduler({
      store,
      browser: { listTasks: () => [], editPost: () => ({ taskId: 't1' }) },
      autoTick: false,
      intervalMs: 0,
    });
    const res = sched.createEdits({
      recordIds: ['rec_legacy_1'],
      newCaption: '旧库升级后的新文案',
      mode: 'scheduled',
      scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    assert.equal(res.created, 1);
    sched.close();
    store.close();

    const reopened = await openStore({ dataDir: dir });
    t.after(() => reopened.close());
    const after = reopened.read();
    assert.equal(after.posts[0].pinnedComment, '旧库升级后的置顶留言');
    assert.equal(after.postEdits.length, 1);
    assert.equal(after.postEdits[0].newCaption, '旧库升级后的新文案');
    assert.equal(after.postEdits[0].beforeMetrics.likes, 25);
  }
});
