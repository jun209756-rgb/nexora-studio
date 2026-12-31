import rules from '../main/auto-edit-rules.cjs';

export const {
  THRESHOLD_METRICS,
  PROMO_POSITIONS,
  ROUTE_PACES,
  CAPTION_STRATEGIES,
  PRESET_OFFSETS_MINUTES,
  DEFAULT_EMOJI_TABLE,
  parseEmojiPaste,
  parseCaptionLines,
  generateFrontLoadedRoute,
  buildRouteStepsForPost,
  normalizeCustomRouteSteps,
  defaultAutoEditConfig,
  normalizeAutoEditConfig,
  formatOffsetLabel,
  buildSmartRandomCaption,
  checkGrowthDefer,
  checkHotPostVelocity,
  evaluateAutoEditDecision,
  previewAutoEditSequence,
} = rules;
