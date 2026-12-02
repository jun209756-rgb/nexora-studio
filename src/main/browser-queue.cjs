'use strict';

// Global browser-task queue (V8.1.4, task 6).
//
// The browser service used to run exactly one task at a time through a
// single worker loop, so a second account's publish waited behind the
// first even when a free browser slot existed. This module is the one
// place that decides what runs next. It is deliberately pure — no
// Electron, no Playwright, no store — so the scheduling rules can be
// unit-tested without a browser.
//
// Rules:
// - At most `maxBrowsers` tasks run at once (clamped 1-50, default 2).
//   The limit counts browser tasks, not accounts: a task with no account
//   (background-only collect that may still need a browser) takes a slot
//   but locks no account.
// - Lowering the limit never interrupts a running task: `setMaxBrowsers`
//   only changes the cap consulted by `tryAcquire()`, so tasks already
//   running finish normally and only later admissions are throttled.
//   (V8.1.6: the old 1-10 cap is widened to 1-50; the scheduler and the
//   browser service both read the same `queue.maxBrowsers`, so a change
//   in the config center applies immediately, without restarting.)
// - One account runs at most one exclusive browser task at a time. The
//   exclusivity key is the task's `accountIds` list: a publish task locks
//   its whole candidate chain (it may fall back to another account
//   mid-run), a login-all task locks every account it will visit, and a
//   single-account task locks just that account.
// - FIFO with skipping, never deadlock: entries are scanned in enqueue
//   order and the first entry whose slot AND accounts are free runs. A
//   blocked head never starves the entries behind it.
// - One release exit: `release()` is the only way a running entry leaves
//   the running set. Callers must call it exactly once per acquired
//   entry, in a `finally`, whether the task succeeded, failed or was
//   canceled. The auto-close step (task 8) runs inside the task, before
//   this release, so closing a browser can never leak or double-free a
//   slot.
// - `completed` counts entries released after running to a terminal
//   state. Entries canceled while still waiting are dropped by
//   `cancelWaiting()` and are NOT counted as completed.

const DEFAULT_MAX_BROWSERS = 2;
const MIN_BROWSERS = 1;
const MAX_BROWSERS = 300;

function clampMaxBrowsers(value, fallback = DEFAULT_MAX_BROWSERS) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_BROWSERS, Math.max(MIN_BROWSERS, Math.trunc(n)));
}

function createBrowserQueue({maxBrowsers = DEFAULT_MAX_BROWSERS} = {}) {
  let max = clampMaxBrowsers(maxBrowsers);
  let seq = 0;
  // Waiting entries in enqueue order: {taskId, accountIds, type, enqueuedAt, seq}.
  const waiting = [];
  // Running entries by taskId: {accountIds, type, startedAt}.
  const running = new Map();
  let completed = 0;

  const accountIdsOf = entry => [...new Set((entry?.accountIds || []).map(String).filter(Boolean))];
  const busyAccounts = () => {
    const busy = new Set();
    for (const entry of running.values()) for (const id of entry.accountIds) busy.add(id);
    return busy;
  };
  const findWaiting = taskId => waiting.findIndex(e => e.taskId === taskId);

  const queue = {
    get maxBrowsers() { return max; },
    // V8.1.6: lowering the cap only throttles later admissions
    // (tryAcquire reads `max`); running entries are never evicted or
    // interrupted by a smaller limit — they finish and release normally.
    // V8.1.6: lowering the cap only throttles later admissions
    // (tryAcquire reads `max`); running entries are never evicted or
    // interrupted by a smaller limit — they finish and release normally.
    setMaxBrowsers(value) { max = clampMaxBrowsers(value, max); return max; },
    waitingCount() { return waiting.length; },
    runningCount() { return running.size; },
    enqueue(taskId, accountIds = [], meta = {}) {
      if (running.has(taskId)) return {position: 0, alreadyRunning: true};
      const at = findWaiting(taskId);
      if (at >= 0) return {position: at + 1, alreadyQueued: true};
      waiting.push({taskId: String(taskId), accountIds: accountIdsOf({accountIds}), type: meta.type || '', enqueuedAt: new Date().toISOString(), seq: seq++});
      return {position: waiting.length, alreadyQueued: false};
    },
    // Take the first entry that may run now: a free slot AND none of its
    // accounts busy. Returns the entry (now running) or null when nothing
    // is runnable — including when every waiting entry is account-blocked
    // while other tasks still run. Callers re-poll after each release.
    tryAcquire() {
      if (running.size >= max) return null;
      const busy = busyAccounts();
      for (let i = 0; i < waiting.length; i++) {
        const entry = waiting[i];
        if (entry.accountIds.some(id => busy.has(id))) continue;
        waiting.splice(i, 1);
        running.set(entry.taskId, {accountIds: entry.accountIds, type: entry.type, startedAt: new Date().toISOString()});
        return {...entry};
      }
      return null;
    },
    // The single release exit. Returns true when a running entry was
    // released (and counted as completed); false for unknown ids, so a
    // double release is visible instead of silently counted twice.
    release(taskId) {
      if (!running.has(taskId)) return false;
      running.delete(taskId);
      completed++;
      return true;
    },
    // Drop a still-waiting entry (user canceled before it started). Never
    // touches a running entry: a running task stops through its own
    // cancellation flag and is released by the normal exit.
    cancelWaiting(taskId) {
      const at = findWaiting(taskId);
      if (at < 0) return false;
      waiting.splice(at, 1);
      return true;
    },
    // Drop a running entry without counting it as completed (defensive
    // path only: an entry whose task vanished before it could start).
    // Normal completions always go through release().
    discard(taskId) {
      if (!running.has(taskId)) return false;
      running.delete(taskId);
      return true;
    },
    // Remove every waiting entry (shutdown). Running entries are not
    // counted as completed; the caller marks them canceled itself.
    drainWaiting() { return waiting.splice(0).map(e => ({...e})); },
    busyAccounts() { return [...busyAccounts()]; },
    isAccountBusy(accountId) { return busyAccounts().has(String(accountId)); },
    status() {
      return {
        maxBrowsers: max,
        running: running.size,
        waiting: waiting.length,
        completed,
        runningTasks: [...running.entries()].map(([taskId, entry]) => ({taskId, accountIds: [...entry.accountIds], type: entry.type})),
        waitingTasks: waiting.map((entry, i) => ({taskId: entry.taskId, accountIds: [...entry.accountIds], type: entry.type, position: i + 1})),
        busyAccounts: [...busyAccounts()],
      };
    },
  };
  return queue;
}

module.exports = {createBrowserQueue, clampMaxBrowsers, DEFAULT_MAX_BROWSERS, MIN_BROWSERS, MAX_BROWSERS};
