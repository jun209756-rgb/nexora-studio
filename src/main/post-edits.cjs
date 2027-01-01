'use strict';

// V8.1.73: 改帖任务调度器（支持单条 / 多选批量、立即改帖 / 定时改帖、改前互动快照与重试）。

const crypto = require('node:crypto');
const { effectiveMaxBrowsersForState, rankHealthyAccountsForPage } = require('./domain.cjs');
const { normalizeMetricsSnapshot, normalizePostEdit, formatIntervalDuration } = require('./post-edit-summary.cjs');
const { normalizeAutoEditConfig, normalizePostAutoEditPolicy, generateFrontLoadedRoute, ruleMatchesRecord, formatOffsetLabel, buildRouteStepsForPost } = require('./auto-edit-rules.cjs');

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
      row.scheduledAt = '';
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

  // V8.1.79: 支持直接编辑某条改帖记录的文案与定时时间（可同时改状态为待定时或立即执行）
  function updateEdit({ id = '', newCaption = undefined, scheduledAt = undefined, runImmediately = false } = {}) {
    const eid = text(id);
    if (!eid) throw new Error('请指定要编辑的改帖记录。');
    let updated = null;
    const nowMs = clock();
    const nowIso = new Date(nowMs).toISOString();
    store.update('编辑改帖记录', s => {
      if (!Array.isArray(s.postEdits)) s.postEdits = [];
      const row = s.postEdits.find(e => e.id === eid);
      if (!row) throw new Error('改帖记录不存在。');
      if (row.status === 'running') throw new Error('该改帖正在执行中，暂不能修改。');
      if (newCaption !== undefined) {
        const cap = String(newCaption ?? '');
        if (cap.length > 20000) throw new Error('改帖文案过长（最多 20000 字）。');
        if (row.editKind !== 'auto_rule' && !cap.trim()) throw new Error('改帖文案不能为空。');
        row.newCaption = cap;
        // V8.1.91: 用户在编辑框输入的内容同时锁定到 newCaption 与 fixedCaption，执行时严格一字不差按此修改，绝不被随机规则覆写！
        row.fixedCaption = cap.trim() ? cap : '';
        if (cap.trim() && row.editKind === 'auto_rule') {
          row.editKind = 'manual';
          row.triggerSummary = '已人工修改为指定改帖文案（严格按编辑框内容修改）';
        }
      }
      if (runImmediately) {
        if (row.status === 'succeeded') throw new Error('该改帖已完成；如需再次修改请点「改帖」新建一条。');
        row.mode = 'now';
        row.status = 'queued';
        row.scheduledAt = '';
        row.error = '';
      } else if (scheduledAt !== undefined && String(scheduledAt || '').trim()) {
        const parsed = Date.parse(String(scheduledAt));
        if (!Number.isFinite(parsed)) throw new Error('请选择有效的定时改帖时间。');
        row.scheduledAt = new Date(parsed).toISOString();
        if (row.status !== 'succeeded') {
          row.mode = 'scheduled';
          row.status = parsed <= nowMs ? 'queued' : 'scheduled';
          row.error = '';
        }
      }
      updated = { ...row };
    });
    emit();
    if (updated?.status === 'queued') setImmediate(() => { if (!closed) tick().catch(() => {}); });
    return updated;
  }

  async function tick() {
    if (ticking || closed || !store || !browser || typeof browser.editPost !== 'function') return { dispatched: 0 };
    ticking = true;
    let dispatched = 0;
    try {
      const liveState = store.read();
      const nowMs = clock();
      const nowIso = new Date(nowMs).toISOString();
      const cfg = normalizeAutoEditConfig(liveState.autoEditConfig);
      const overdueSkipMinutes = Number(cfg.overdueSkipMinutes) || 0;

      // V8.1.89: 严格按本机绝对时间执行 —— 关机/离线超过 overdueSkipMinutes 分钟的已过期定时轮次自动标记跳过，绝不扎堆补改！
      if (overdueSkipMinutes > 0) {
        const cutoffMs = overdueSkipMinutes * 60000;
        const missed = (liveState.postEdits || []).filter(e => {
          if (!e || inFlight.has(e.id) || e.status !== 'scheduled') return false;
          const t = Date.parse(e.scheduledAt || '');
          return Number.isFinite(t) && (nowMs - t) > cutoffMs;
        });
        if (missed.length) {
          const missedById = new Map(missed.map(e => [e.id, nowMs - Date.parse(e.scheduledAt)]));
          store.update('按本机时间跳过离线错过的改帖轮次', s => {
            for (const row of s.postEdits || []) {
              if (!row || !missedById.has(row.id) || row.status !== 'scheduled') continue;
              const lateMs = missedById.get(row.id);
              row.status = 'skipped';
              row.triggeredAction = 'overdue_skip';
              row.executedAt = nowIso;
              row.error = '';
              row.triggerSummary = `已按本机时间跳过：关机/离线错过计划时间（超时 ${formatIntervalDuration(lateMs)}），不再补改`;
            }
          });
          logger?.info?.('定时改帖已按本机时间跳过离线过期轮次', JSON.stringify({ count: missed.length, overdueSkipMinutes, ids: missed.map(x => x.id) }));
          emit();
        }
      }

      const freshState = store.read();
      const due = (freshState.postEdits || [])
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

      const maxBrowsers = effectiveMaxBrowsersForState(freshState);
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

  function getAutoEditConfig() {
    return normalizeAutoEditConfig(store?.read?.()?.autoEditConfig);
  }

  function saveAutoEditConfig(patch = {}) {
    let saved = null;
    let syncedPending = 0;
    const nowIso = new Date(clock()).toISOString();
    store.update('更新自动改帖规则配置', s => {
      const prev = normalizeAutoEditConfig(s.autoEditConfig);
      const merged = { ...prev, ...(patch && typeof patch === 'object' ? patch : {}) };
      if (
        patch && typeof patch === 'object'
        && Object.hasOwn(patch, 'offsetsMinutes')
        && !Object.hasOwn(patch, 'routeRounds')
        && !Object.hasOwn(patch, 'perPostRandomize')
      ) {
        if (Array.isArray(patch.offsetsMinutes) && patch.offsetsMinutes.length) {
          merged.routeRounds = patch.offsetsMinutes.length;
        }
        merged.perPostRandomize = false;
      }
      // V8.1.92: 保存全局「② 改前采数判定」时，清理旧版 hotGuardEnabled 避免误触发跳过，并立即同步全局生效到所有待改轮次！
      if (!(patch && typeof patch === 'object' && Object.hasOwn(patch, 'hotGuardEnabled'))) {
        merged.hotGuardEnabled = false;
      }
      merged.globalRuleUpdatedAt = nowIso;
      saved = normalizeAutoEditConfig(merged);
      s.autoEditConfig = saved;
      for (const row of s.postEdits || []) {
        if (!row || row.editKind !== 'auto_rule' || !['scheduled', 'queued'].includes(row.status)) continue;
        row.ruleSnapshot = {
          ...(row.ruleSnapshot && typeof row.ruleSnapshot === 'object' ? row.ruleSnapshot : {}),
          deferOnGrowthEnabled: saved.deferOnGrowthEnabled,
          deferWindowMinutes: saved.deferWindowMinutes,
          deferGrowthMetric: saved.deferGrowthMetric,
          deferGrowthDelta: saved.deferGrowthDelta,
          deferDelayMinutes: saved.deferDelayMinutes,
          thresholdMetric: saved.thresholdMetric,
          thresholdValue: saved.thresholdValue,
          promoCtaText: saved.promoCtaText,
          promoCtaPosition: saved.promoCtaPosition,
          stopAfterThreshold: saved.stopAfterThreshold,
          overdueSkipMinutes: saved.overdueSkipMinutes,
          hotGuardEnabled: saved.hotGuardEnabled,
          globalRuleUpdatedAt: saved.globalRuleUpdatedAt,
        };
        syncedPending++;
      }
    });
    logger?.info?.('post-edit:auto-config', JSON.stringify({
      enabled: saved.enabled,
      offsets: saved.offsetsMinutes,
      thresholdMetric: saved.thresholdMetric,
      thresholdValue: saved.thresholdValue,
      deferOnGrowthEnabled: saved.deferOnGrowthEnabled,
      deferDelayMinutes: saved.deferDelayMinutes,
      syncedPending,
      emojiCount: saved.emojiTable.filter(x => x.enabled !== false).length,
    }));
    emit();
    return saved;
  }

  function scheduleAutoEditsForRecords({
    recordIds = [],
    configOverride = null,
    accountId = '',
    baseTimeMode = 'now', // 'publish'（按发布时间推算）| 'now'（按当前时间推算）
    skipPastOffsets = false,
    replaceExisting = false,
  } = {}) {
    const ids = [...new Set((Array.isArray(recordIds) ? recordIds : [recordIds]).map(text).filter(Boolean))];
    if (!ids.length) throw new Error('请先选择至少一条已发布的帖文记录。');
    if (ids.length > 500) throw new Error('单次最多为 500 条记录安排自动改帖计划。');

    const baseCfg = getAutoEditConfig();
    const cfg = configOverride && typeof configOverride === 'object'
      ? normalizeAutoEditConfig({ ...baseCfg, ...configOverride })
      : baseCfg;
    if (!cfg.offsetsMinutes.length && !(cfg.customRouteSteps || []).length) throw new Error('请至少选择一个发帖后的自动改帖时间点。');
    // 若调用方显式只传了固定 offsetsMinutes 且未声明 perPostRandomize/routeRounds，或 offsetsMinutes 与 routeRounds 长度不一致且未显式覆盖，保留其精确时间点
    const overrideRequestsRandomRoute = Boolean(
      configOverride && typeof configOverride === 'object'
      && (Object.hasOwn(configOverride, 'routeRounds') || configOverride.perPostRandomize === true)
    );
    const explicitFixedOverride = Boolean(
      configOverride && typeof configOverride === 'object'
      && Object.hasOwn(configOverride, 'offsetsMinutes')
      && !Object.hasOwn(configOverride, 'perPostRandomize')
      && !Object.hasOwn(configOverride, 'routeRounds')
    );
    const offsetsMismatchedWithoutOverride = !overrideRequestsRandomRoute && cfg.offsetsMinutes.length !== cfg.routeRounds;
    const honorPerPostRandomize = !explicitFixedOverride && !offsetsMismatchedWithoutOverride && cfg.perPostRandomize !== false;

    const nowMs = clock();
    const nowIso = new Date(nowMs).toISOString();
    const preferredAccount = text(accountId);
    const batchId = 'pedit_auto_' + crypto.randomUUID().slice(0, 8);
    const created = [];
    let skipped = 0;

    store.update(`安排多轮自动改帖计划（${ids.length} 条帖文 × ${cfg.offsetsMinutes.length} 轮）`, s => {
      if (!Array.isArray(s.postEdits)) s.postEdits = [];
      for (const rid of ids) {
        const rec = (s.records || []).find(r => r.id === rid);
        if (!rec || !rec.link) { skipped++; continue; }

        if (replaceExisting) {
          for (const old of s.postEdits) {
            if (old && old.recordId === rid && old.editKind === 'auto_rule' && ['scheduled', 'queued'].includes(old.status)) {
              old.status = 'canceled';
              old.triggerSummary = '已被新的自动改帖计划替代';
            }
          }
        }

        let accId = preferredAccount;
        let accName = '';
        if (accId) {
          const acc = (s.accounts || []).find(a => a.id === accId);
          if (!acc) throw new Error('所选执行账号不存在。');
          accName = acc.name || acc.email || acc.id;
        }

        const anchorMs = baseTimeMode === 'publish' && Number.isFinite(Date.parse(rec.published || ''))
          ? Date.parse(rec.published)
          : nowMs;
        const baseCaption = (rec.contentSnapshot && rec.contentSnapshot.known !== false && typeof rec.contentSnapshot.caption === 'string')
          ? rec.contentSnapshot.caption
          : currentCaptionOfRecord(rec);
        // V8.1.83: 每条帖文独立生成路线步骤（含次数上下随机浮动与时间浮动；若用户手动编辑了路线预览步骤，则按编辑后的步骤执行）
        const postSteps = buildRouteStepsForPost(cfg, { honorPerPostRandomize });
        const totalRounds = postSteps.length;

        postSteps.forEach((stepItem, idx) => {
          const offsetMinutes = stepItem.offsetMinutes;
          const fixedCaption = stepItem.locked && stepItem.caption ? stepItem.caption : '';
          const targetMs = anchorMs + offsetMinutes * 60000;
          if (skipPastOffsets && targetMs < nowMs - 60000) {
            skipped++;
            return;
          }
          const existsSame = s.postEdits.some(e => e && e.recordId === rid && e.editKind === 'auto_rule' && ['scheduled', 'queued', 'running'].includes(e.status) && Number(e.offsetMinutes) === offsetMinutes);
          if (existsSame) { skipped++; return; }

          const schedIso = new Date(Math.max(targetMs, nowMs)).toISOString();
          const row = normalizePostEdit({
            id: 'pedit_' + crypto.randomUUID(),
            recordId: rec.id,
            pageId: rec.page,
            target: rec.target || '@page',
            link: rec.link,
            accountId: accId,
            accountName: accName,
            mode: 'scheduled',
            editKind: 'auto_rule',
            scheduledAt: schedIso,
            createdAt: nowIso,
            status: targetMs <= nowMs ? 'queued' : 'scheduled',
            baseCaption,
            previousCaption: currentCaptionOfRecord(rec),
            newCaption: fixedCaption,
            fixedCaption,
            beforeMetrics: normalizeMetricsSnapshot({
              likes: rec.likes,
              comments: rec.comments,
              shares: rec.shares,
              views: rec.views,
              capturedAt: rec.captured || '',
              source: rec.captured ? '排程前已有采集' : '',
            }),
            ruleSnapshot: {
              thresholdMetric: cfg.thresholdMetric,
              thresholdValue: cfg.thresholdValue,
              promoCtaText: cfg.promoCtaText,
              promoCtaPosition: cfg.promoCtaPosition,
              stopAfterThreshold: cfg.stopAfterThreshold,
              deferOnGrowthEnabled: cfg.deferOnGrowthEnabled,
              deferWindowMinutes: cfg.deferWindowMinutes,
              deferGrowthMetric: cfg.deferGrowthMetric,
              deferGrowthDelta: cfg.deferGrowthDelta,
              deferDelayMinutes: cfg.deferDelayMinutes,
              hotGuardEnabled: cfg.hotGuardEnabled,
              hotGuardWindowHours: cfg.hotGuardWindowHours,
              hotGuardMetric: cfg.hotGuardMetric,
              hotGuardThreshold: cfg.hotGuardThreshold,
              hotGuardCheckRate: cfg.hotGuardCheckRate,
              overdueSkipMinutes: cfg.overdueSkipMinutes,
              globalRuleUpdatedAt: cfg.globalRuleUpdatedAt || '',
              captionStrategy: cfg.captionStrategy,
              emojiMinCount: cfg.emojiMinCount,
              emojiMaxCount: cfg.emojiMaxCount,
              captionTable: cfg.captionTable,
              emojiTable: cfg.emojiTable,
              routePace: cfg.routePace,
            },
            roundIndex: idx + 1,
            totalRounds,
            offsetMinutes,
            triggerSummary: fixedCaption
              ? `第 ${idx + 1}/${totalRounds} 轮（${formatOffsetLabel(offsetMinutes)} · 手动编辑路线）`
              : cfg.captionStrategy === 'emoji_only'
                ? `第 ${idx + 1}/${totalRounds} 轮（${formatOffsetLabel(offsetMinutes)}）：只追加表情（保留原正文，随机加减 ${cfg.emojiMinCount}-${cfg.emojiMaxCount} 个表情）`
                : cfg.captionStrategy === 'combo_always'
                  ? `第 ${idx + 1}/${totalRounds} 轮（${formatOffsetLabel(offsetMinutes)}）：完整改帖（软件随机文案 + 表情组合）`
                  : `第 ${idx + 1}/${totalRounds} 轮（${formatOffsetLabel(offsetMinutes)}）：达标前${cfg.captionTable.some(x => x.enabled !== false) ? '无正文随机文案+表情、已有正文追加表情' : `自动加减 ${cfg.emojiMinCount}-${cfg.emojiMaxCount} 个表情`}，达标加引导语`,
            batchId,
          });
          s.postEdits.push(row);
          created.push(row);
        });
      }
      if (s.postEdits.length > 5000) s.postEdits = s.postEdits.slice(-5000);
    });

    logger?.info?.('post-edit:auto-schedule', JSON.stringify({ records: ids.length, created: created.length, skipped, baseTimeMode, batchId }));
    emit();
    if (created.some(x => x.status === 'queued')) {
      setImmediate(() => { if (!closed) tick().catch(() => {}); });
    }
    return { created: created.length, skipped, batchId, items: created };
  }

  function autoEnrollPublishedRecord(recordId) {
    const rid = text(recordId);
    if (!rid || !store) return { enrolled: 0 };
    const s = store.read();
    const cfg = normalizeAutoEditConfig(s.autoEditConfig);
    const rec = (s.records || []).find(r => r.id === rid);
    if (!rec || !rec.link) return { enrolled: 0 };

    // V8.1.97: 优先读取单条帖文（尤其是合成图/上传时）独立配置的自动改帖策略：
    //   - { enabled: false } -> 本帖明确不自动改帖（即使全局自动改帖开关是开的，也跳过）；
    //   - { enabled: true, mode: 'emoji_only' | 'full', rounds } -> 即使全局自动改帖开关未开，也按本帖设定的模式与次数自动排程！
    //   - 未单独配置 (null) -> 沿用全局自动改帖规则。
    const livePost = (s.posts || []).find(p => p.id === rec.post) || null;
    const postPolicy = normalizePostAutoEditPolicy(livePost?.autoEditPolicy ?? rec.contentSnapshot?.autoEditPolicy);
    if (postPolicy && postPolicy.enabled === false) {
      return { enrolled: 0, skippedReason: 'post_auto_edit_disabled' };
    }

    let effectiveCfg = cfg;
    if (postPolicy && postPolicy.enabled === true) {
      const rounds = postPolicy.rounds;
      const generatedOffsets = generateFrontLoadedRoute({
        rounds,
        pace: cfg.routePace,
        totalMinutes: cfg.routeTotalMinutes,
        jitter: true,
      });
      effectiveCfg = normalizeAutoEditConfig({
        ...cfg,
        enabled: true,
        captionStrategy: postPolicy.mode === 'full' ? 'combo_always' : 'emoji_only',
        routeRounds: rounds,
        offsetsMinutes: generatedOffsets,
        customRouteSteps: [],
        perPostRandomize: false,
        roundsJitterPct: 0,
      });
    } else {
      if (!cfg.enabled || !ruleMatchesRecord(cfg, rec)) return { enrolled: 0 };
    }

    try {
      const res = scheduleAutoEditsForRecords({
        recordIds: [rid],
        configOverride: effectiveCfg,
        baseTimeMode: 'publish',
        skipPastOffsets: true,
        replaceExisting: false,
      });
      return { enrolled: res.created, batchId: res.batchId, mode: postPolicy?.mode || effectiveCfg.captionStrategy };
    } catch (e) {
      logger?.warn?.('post-edit:auto-enroll-failed', JSON.stringify({ recordId: rid, error: String(e?.message || e) }));
      return { enrolled: 0 };
    }
  }

  if (autoTick && intervalMs > 0) {
    timer = setInterval(() => { if (!closed) tick().catch(() => {}); }, Math.max(2000, Number(intervalMs) || 5000));
    timer.unref?.();
  }

  return {
    createEdits,
    updateEdit,
    cancelEdit,
    runNow,
    deleteEdit,
    getAutoEditConfig,
    saveAutoEditConfig,
    scheduleAutoEditsForRecords,
    autoEnrollPublishedRecord,
    tick,
    onBrowserTaskDone,
    close,
  };
}

module.exports = {
  createPostEditScheduler,
  currentCaptionOfRecord,
};
