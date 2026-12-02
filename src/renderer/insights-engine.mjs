import insightsEngine from '../main/insights-engine.cjs';

export const {
  RECORDS_COPY_HEADERS,
  WEEKDAY_LABELS,
  MODE_LABELS,
  isPageOnlyRecord,
  resolveRecordThumbUrl,
  resolvePageAvatarUrl,
  wrapImageFormula,
  buildRecordsCopyTSV,
  extractContentSignals,
  computeGrowthAnalytics,
  buildDirectionProfileFromState,
  scorePostTargetWithDirection,
} = insightsEngine;

export default insightsEngine;
