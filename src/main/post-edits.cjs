'use strict';

// V8.1.73: 改帖任务调度器（支持单条 / 多选批量、立即改帖 / 定时改帖、改前互动快照与重试）。

const crypto = require('node:crypto');
const { effectiveMaxBrowsersForState, rankHealthyAccountsForPage } = require('./domain.cjs');
const { normalizeMetricsSnapshot, normalizePostEdit } = require('./post-edit-summary.cjs');

function text(v) { return String(v ?? '').trim(); }

function currentCaptionOfRecord(record) {
  if (!record || typeof record !== 'object') return '';
  if (typeof record.currentCaption === 'string') return record.currentCaption;
  const snap = record.contentSnapshot;
  if (snap && snap.known !== false && typeof snap.caption === 'string') return snap.caption;
  return '';
}

function createPostEditScheduler({
  store,
  browser,
  emit = () => {},
  logger = null,
  rankHealthy = rankHealthyAccountsForPage,
  intervalMs = 5000,
  autoTick = true,
  clock = () => Date.now(),
} = {}) {
  let timer = null;
  let ticking = false;
  let closed = false;
  const inFlight = new Set();

  // 启动时把上次意外中断留在 running 的改帖标记清楚，避免永久卡在“正在改帖”
  if (autoTick && store) {
    try {
      const s0 = store.read();
      if ((s0.postEdits || []).some(e => e && e.status === 'running')) {
        store.update('清理上次中断的改帖任务', s => {
          if (!Array.isArray(s.postEdits)) s.postEdits = [];
          for (const e of s.postEdits) {
            if (e && e.status === 'running') {
              e.status = 'failed';
              e.error = '软件上次关闭时改帖尚未完成，请核对原帖后重试。';
            }
          }
        });
      }
    } catch {}
  }

  function createEdits({ recordIds = [], newCaption = '', mode = 'now', scheduledAt = '', accountId = '' } = {}) {
    const ids = [...new Set((Array.isArray(recordIds) ? recordIds : [recordIds]).map(text).filter(Boolean))];
    if (!ids.length) throw new Error('请先选择至少一条已发布的帖文记录。');
    if (ids.length > 500) throw new Error('单次批量改帖最多选择 500 条记录。');
    const caption = String(newCaption ?? '');
    if (!caption.trim()) throw new Error('请输入要修改后的帖文文案。');
    if (caption.length > 20000) throw new Error('改帖文案过长（最多 20000 字）。');

    const isScheduled = mode === 'scheduled';
    let schedIso = '';
    if (isScheduled) {
      const parsed = Date.parse(String(scheduledAt || ''));
      if (!Number.isFinite(parsed)) throw new Error('请选择有效的定时改帖时间。');
      if (parsed < clock() - 60000) throw new Error('定时改帖时间已经过去，请选择将来的时间，或改用“立即改帖”。');
      schedIso = new Date(parsed).toISOString();
    }

    const nowIso = new Date(clock()).toISOString();
    const preferredAccount = text(accountId);
    const batchId = ids.length > 1 ? 'pedit_batch_' + crypto.randomUUID().slice(0, 8) : '';
    const created = [];

    store.update(ids.length > 1 ? `创建批量改帖任务（${ids.length} 条）` : (isScheduled ? '创建定时改帖任务' : '创建立即改帖任务'), s => {
      if (!Array.isArray(s.postEdits)) s.postEdits = [];
      for (const rid of ids) {
        const rec = (s.records || []).find(r => r.id === rid);
        if (!rec) throw new Error('找不到对应的发布记录：' + rid);
        if (!rec.link) throw new Error('所选发布记录缺少帖文链接，无法改帖。');
        let accId = preferredAccount;
        let accName = '';
        if (accId) {
          const acc = (s.accounts || []).find(a => a.id === accId);
          if (!acc) throw new Error('所选执行账号不存在。');
          accName = acc.name || acc.email || acc.id;
        }
        const row = normalizePostEdit({
          id: 'pedit_' + crypto.randomUUID(),
          recordId: rec.id,
          pageId: rec.page,
          target: rec.target || '@page',
          link: rec.link,
          accountId: accId,
          accountName: accName,
          mode: isScheduled ? 'scheduled' : 'now',
          scheduledAt: isScheduled ? schedIso : nowIso,
          createdAt: nowIso,
          status: isScheduled ? 'scheduled' : 'queued',
          previousCaption: currentCaptionOfRecord(rec),
          newCaption: caption,
          beforeMetrics: normalizeMetricsSnapshot({
            likes: rec.likes,
            comments: rec.comments,
            shares: rec.shares,
            capturedAt: rec.captured || '',
            source: rec.captured ? '改前已有采集' : '',
          }),
          batchId,
        });
        s.postEdits.push(row);
        created.push(row);
      }
      if (s.postEdits.length > 5000) s.postEdits = s.postEdits.slice(-5000);
    });

    logger?.info?.('post-edit:create', JSON.stringify({ count: created.length, mode: isScheduled ? 'scheduled' : 'now', scheduledAt: schedIso || nowIso, batchId }));
    emit();
    if (!isScheduled) setImmediate(() => { if (!closed) tick().catch(() => {}); });
    return { created: created.length, batchId, items: created };
  }

  function cancelEdit(id) {
    const eid = text(id);
    if (!eid) throw new Error('请指定要取消的改帖任务。');
    let found = null;
    store.update('取消定时改帖', s => {
      if (!Array.isArray(s.postEdits)) s.postEdits = [];
      const row = s.postEdits.find(e => e.id === eid);
      if (!row) throw new Error('改帖记录不存在。');
      if (row.status === 'running') throw new Error('该改帖正在执行中，暂不能取消。');
      if (row.status === 'succeeded') throw new Error('该改帖已完成，不能取消。');
      row.status = 'canceled';
      row.error = '';
      found = { ...row };
    });
    emit();
    return found;
  }

  function runNow(id) {
    const eid = text(id);
    if (!eid) throw new Error('请指定要执行的改帖任务。');
    let found = null;
    const nowIso = new Date(clock()).toISOString();
    store.update('立即执行改帖', s => {
      if (!Array.isArray(s.postEdits)) s.postEdits = [];
      const row = s.postEdits.find(e => e.id === eid);
      if (!row) throw new Error('改帖记录不存在。');
      if (row.status === 'running') throw new Error('该改帖已在运行中。');
      if (row.status === 'succeeded') throw new Error('该改帖已完成；如需再次修改请点「改帖」新建一条。');
      row.mode = 'now';
      row.status = 'queued';
      row.scheduledAt = nowIso;
      row.error = '';
      found = { ...row };
    });
    emit();
    setImmediate(() => { if (!closed) tick().catch(() => {}); });
    return found;
  }

  function deleteEdit(id) {
    const eid = text(id);
    if (!eid) throw new Error('请指定要删除的改帖记录。');
    store.update('删除改帖记录', s => {
      if (!Array.isArray(s.postEdits)) s.postEdits = [];
      const row = s.postEdits.find(e => e.id === eid);
      if (!row) return;
      if (row.status === 'running') throw new Error('正在执行的改帖不能删除。');
      s.postEdits = s.postEdits.filter(e => e.id !== eid);
    });
    emit();
    return { deleted: eid };
  }

  async function tick() {
    if (ticking || closed || !store || !browser || typeof browser.editPost !== 'function') return { dispatched: 0 };
    ticking = true;
    let dispatched = 0;
    try {
      const liveState = store.read();
      const nowMs = clock();
      const due = (liveState.postEdits || [])
        .filter(e => {
          if (!e || inFlight.has(e.id)) return false;
          if (e.status === 'queued') return true;
          if (e.status === 'scheduled') {
            const t = Date.parse(e.scheduledAt || '');
            return !Number.isFinite(t) || t <= nowMs;
          }
          return false;
        })
        .sort((a, b) => (Date.parse(a.scheduledAt || a.createdAt || '') || 0) - (Date.parse(b.scheduledAt || b.createdAt || '') || 0));

      if (!due.length) return { dispatched: 0 };

      const maxBrowsers = effectiveMaxBrowsersForState(liveState);
      const activeTasks = typeof browser.listTasks === 'function'
        ? browser.listTasks().filter(t => ['queued', 'running'].includes(t.status) && !['recover-link', 'recheck-link'].includes(t.type))
        : [];
      let runningCount = activeTasks.length;
      const busyAccounts = new Set(activeTasks.flatMap(t => t.accountIds || [t.accountId]).filter(Boolean));
      const busyRecords = new Set(activeTasks.filter(t => t.type === 'edit-post' && t.recordId).map(t => t.recordId));

      for (const edit of due) {
        if (runningCount >= maxBrowsers) break;
        if (busyRecords.has(edit.recordId)) continue;

        const rec = (liveState.records || []).find(r => r.id === edit.recordId);
        if (!rec || !rec.link) {
          store.update('标记改帖失败（记录不存在）', s => {
            const r = (s.postEdits || []).find(x => x.id === edit.id);
            if (r) { r.status = 'failed'; r.error = '原发布记录已删除或缺少链接。'; }
          });
          emit();
          continue;
        }

        const isHealthy = acc => acc && acc.cooldown !== true && !['account_restricted', 'disabled', 'banned'].includes(String(acc.status || ''));
        const ranked = typeof rankHealthy === 'function' ? rankHealthy(edit.pageId, liveState) : [];
        const candidates = [];
        const pushUnique = acc => { if (acc && !candidates.some(c => c.id === acc.id)) candidates.push(acc); };
        if (edit.accountId) {
          const pref = (liveState.accounts || []).find(a => a.id === edit.accountId);
          if (isHealthy(pref)) pushUnique(pref);
        }
        if (rec.account) {
          const orig = (liveState.accounts || []).find(a => a.id === rec.account);
          if (isHealthy(orig)) pushUnique(orig);
        }
        for (const a of ranked) if (isHealthy(a)) pushUnique(a);

        if (!candidates.length) {
          store.update('标记改帖失败（无健康账号）', s => {
            const r = (s.postEdits || []).find(x => x.id === edit.id);
            if (r) { r.status = 'failed'; r.error = '该专页没有可用的健康绑定账号，请先在账号管理/专页绑定中恢复账号后再重试。'; }
          });
          emit();
          continue;
        }

        const chosen = candidates.find(a => !busyAccounts.has(a.id));
        if (!chosen) continue; // 账号正忙，等下一轮 tick

        inFlight.add(edit.id);
        busyAccounts.add(chosen.id);
        busyRecords.add(edit.recordId);
        runningCount++;

        const startIso = new Date(clock()).toISOString();
        store.update('开始执行改帖任务', s => {
          const r = (s.postEdits || []).find(x => x.id === edit.id);
          if (r) {
            r.status = 'running';
            r.startedAt = startIso;
            r.accountId = chosen.id;
            r.accountName = chosen.name || chosen.email || chosen.id;
            r.error = '';
          }
        });
        try {
          browser.editPost(edit.id, { accountId: chosen.id });
          dispatched++;
          logger?.info?.('post-edit:dispatched', JSON.stringify({ editId: edit.id, recordId: edit.recordId, accountId: chosen.id }));
        } catch (err) {
          inFlight.delete(edit.id);
          store.update('改帖派发失败', s => {
            const r = (s.postEdits || []).find(x => x.id === edit.id);
            if (r) { r.status = 'failed'; r.error = String(err?.message || err || '无法启动改帖任务').slice(0, 280); }
          });
          emit();
        }
      }
      return { dispatched };
    } finally {
      ticking = false;
    }
  }

  function onBrowserTaskDone(task) {
    if (!task) return Promise.resolve();
    if (task.editId) inFlight.delete(task.editId);
    if (!closed) setImmediate(() => { tick().catch(() => {}); });
    return Promise.resolve();
  }

  function close() {
    closed = true;
    if (timer) { clearInterval(timer); timer = null; }
  }

  if (autoTick && intervalMs > 0) {
    timer = setInterval(() => { if (!closed) tick().catch(() => {}); }, Math.max(2000, Number(intervalMs) || 5000));
    timer.unref?.();
  }

  return { createEdits, cancelEdit, runNow, deleteEdit, tick, onBrowserTaskDone, close };
}

module.exports = {
  createPostEditScheduler,
  currentCaptionOfRecord,
};
