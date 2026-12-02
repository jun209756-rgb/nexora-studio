'use strict';
// V8.1.4: interface zoom — the ONE zoom source for the whole app.
//
// The old `uiScale` setting (100/110/125/150, applied with
// `document.body.style.zoom` in the renderer) is retired. It now only
// survives as a migration input: an old workspace that still stores
// `uiScale` is converted once to `zoomFactor` (uiScale / 100) and the
// `uiScale` key is deleted, so the two can never stack (e.g. 150% x 125%).
//
// The live zoom itself is Electron-native: the main process calls
// `webContents.setZoomFactor()` on the app window, which scales the
// entire interface — sidebar, top bar, text, cards, buttons, tables and
// modals — in one step. The renderer never sets `body.style.zoom` when
// it runs inside Electron (only the browser preview fallback does).
//
// Range 60%-175%, step 5%. Every value is clamped into range and
// rounded to the nearest 5% step; anything unparseable falls back to
// 100% instead of throwing, so a corrupt setting can never break startup.
const ZOOM_MIN = 0.6;
const ZOOM_MAX = 1.75;
const ZOOM_STEP = 0.05;
const ZOOM_DEFAULT = 1;

function normalizeZoomFactor(value) {
  // Missing / blank means "no preference": fall back to 100% instead of
  // letting Number(null) / Number('') become 0 and clamp to 60%.
  if (value === null || value === undefined || value === '') return ZOOM_DEFAULT;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return ZOOM_DEFAULT;
  const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, n));
  const stepped = Math.round(clamped / ZOOM_STEP) * ZOOM_STEP;
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, stepped)) * 100) / 100;
}

function zoomPercent(factor) {
  return Math.round(normalizeZoomFactor(factor) * 100);
}

function zoomFactorFromPercent(percent) {
  return normalizeZoomFactor(Number(percent) / 100);
}

function stepZoomFactor(current, direction) {
  return normalizeZoomFactor(normalizeZoomFactor(current) + (direction >= 0 ? ZOOM_STEP : -ZOOM_STEP));
}

// Migrate a settings object in place: `zoomFactor` wins when present;
// otherwise a legacy `uiScale` (100/110/125/150) is converted to
// `zoomFactor`; otherwise the default 1.0 is used. `uiScale` is always
// removed afterwards, so it is never written back to disk.
function migrateZoomSettings(settings) {
  if (!settings || typeof settings !== 'object') return settings;
  const hasZoom = settings.zoomFactor !== undefined && settings.zoomFactor !== null && settings.zoomFactor !== '';
  const hasLegacy = settings.uiScale !== undefined && settings.uiScale !== null && settings.uiScale !== '';
  if (hasZoom) settings.zoomFactor = normalizeZoomFactor(settings.zoomFactor);
  else if (hasLegacy) settings.zoomFactor = normalizeZoomFactor(Number(settings.uiScale) / 100);
  else settings.zoomFactor = ZOOM_DEFAULT;
  delete settings.uiScale;
  return settings;
}

module.exports = {ZOOM_MIN, ZOOM_MAX, ZOOM_STEP, ZOOM_DEFAULT, normalizeZoomFactor, zoomPercent, zoomFactorFromPercent, stepZoomFactor, migrateZoomSettings};
