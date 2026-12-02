// V8.1.7: renderer re-export of the shared tray / scheduler-panel logic.
// The single source of truth is src/main/scheduler-panel.cjs (CommonJS);
// esbuild bundles it into the renderer, and node --test imports this
// module to prove both sides agree. Do not duplicate logic here.
import panel from '../main/scheduler-panel.cjs';

export const {
  JOB_STATUSES_V817, STATUS_LABELS, statusLabel,
  WAIT_REASON_TEXT, WAIT_REASON_CODES, PAGE_BLOCKING_STATUSES, PENDING_SLEEP_STATUSES,
  SCHEDULER_DEFAULTS, DEFAULT_OVERDUE_MAX_MINUTES,
  deriveWaitReason, codeForDelayReason, findPageBlocker, findIntervalReadyAtMs, deriveJobBlockers,
  formatCountdown, formatShortTime, formatDateTime,
  deriveSchedulerStatus, buildTrayMenu, shouldPreventSleep, previewLegacyActivation,
  requiresLinkCheck, compareJobOrder,
} = panel;
export default panel;
