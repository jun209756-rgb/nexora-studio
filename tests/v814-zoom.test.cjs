'use strict';
// V8.1.4: whole-app zoom (zoomFactor) + navigation order (library first).
// The zoom rules live in the pure module src/main/zoom.cjs so they can be
// tested without Electron; the domain tests prove the value is persisted
// in settings and that the retired uiScale setting is migrated, never
// stacked on top of zoomFactor.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {ZOOM_MIN, ZOOM_MAX, ZOOM_STEP, ZOOM_DEFAULT, normalizeZoomFactor, zoomPercent, zoomFactorFromPercent, stepZoomFactor, migrateZoomSettings} = require('../src/main/zoom.cjs');
const {createDomain, validateState, defaultState, normalizeLegacyState} = require('../src/main/domain.cjs');

function domainFor(s) {
  return createDomain({update: (_label, fn) => fn(s)});
}

// --- Pure zoom normalisation ---

test('V8.1.4 zoom: constants are 60%-175%, step 5%, default 100%', () => {
  assert.equal(ZOOM_MIN, 0.6);
  assert.equal(ZOOM_MAX, 1.75);
  assert.equal(ZOOM_STEP, 0.05);
  assert.equal(ZOOM_DEFAULT, 1);
});

test('V8.1.4 zoom: out-of-range values clamp to 60%-175%', () => {
  assert.equal(normalizeZoomFactor(0.5), 0.6);
  assert.equal(normalizeZoomFactor(0), 0.6);
  assert.equal(normalizeZoomFactor(-3), 0.6);
  assert.equal(normalizeZoomFactor(2), 1.75);
  assert.equal(normalizeZoomFactor(1.76), 1.75);
  assert.equal(normalizeZoomFactor(0.6), 0.6);
  assert.equal(normalizeZoomFactor(1.75), 1.75);
});

test('V8.1.4 zoom: values round to the nearest 5% step', () => {
  assert.equal(normalizeZoomFactor(1.23), 1.25);
  assert.equal(normalizeZoomFactor(1.22), 1.2);
  assert.equal(normalizeZoomFactor(0.63), 0.65);
  assert.equal(normalizeZoomFactor(1.07), 1.05);
  assert.equal(normalizeZoomFactor(1.08), 1.1);
  assert.equal(normalizeZoomFactor(1.25), 1.25);
  assert.equal(normalizeZoomFactor('1.3'), 1.3);
});

test('V8.1.4 zoom: illegal values fall back to the 100% default', () => {
  assert.equal(normalizeZoomFactor(undefined), 1);
  assert.equal(normalizeZoomFactor(null), 1);
  assert.equal(normalizeZoomFactor(''), 1);
  assert.equal(normalizeZoomFactor('abc'), 1);
  assert.equal(normalizeZoomFactor(NaN), 1);
  assert.equal(normalizeZoomFactor(Infinity), 1);
  assert.equal(normalizeZoomFactor({}), 1);
});

test('V8.1.4 zoom: percent helpers round-trip through the 5% grid', () => {
  assert.equal(zoomPercent(1.25), 125);
  assert.equal(zoomPercent(0.6), 60);
  assert.equal(zoomFactorFromPercent(125), 1.25);
  assert.equal(zoomFactorFromPercent(100), 1);
  assert.equal(zoomFactorFromPercent(63), 0.65);
  assert.equal(zoomFactorFromPercent(200), 1.75);
  assert.equal(zoomFactorFromPercent(50), 0.6);
  assert.equal(zoomFactorFromPercent('nonsense'), 1);
});

test('V8.1.4 zoom: stepping stops at the 60% and 175% ends', () => {
  assert.equal(stepZoomFactor(1, 1), 1.05);
  assert.equal(stepZoomFactor(1, -1), 0.95);
  assert.equal(stepZoomFactor(1.75, 1), 1.75);
  assert.equal(stepZoomFactor(0.6, -1), 0.6);
  assert.equal(stepZoomFactor(1.7, 1), 1.75);
});

// --- uiScale migration: one zoom source, never two stacked ---

test('V8.1.4 zoom: default state carries zoomFactor 1 and no uiScale', () => {
  const s = defaultState();
  assert.equal(s.settings.zoomFactor, 1);
  assert.equal('uiScale' in s.settings, false);
});

test('V8.1.4 zoom: migrate converts a legacy uiScale and deletes it', () => {
  assert.deepEqual(migrateZoomSettings({uiScale: 150}), {zoomFactor: 1.5});
  assert.deepEqual(migrateZoomSettings({uiScale: 125}), {zoomFactor: 1.25});
  assert.deepEqual(migrateZoomSettings({uiScale: 110}), {zoomFactor: 1.1});
  assert.deepEqual(migrateZoomSettings({uiScale: 100}), {zoomFactor: 1});
  // An off-grid legacy value still lands on the 5% grid.
  assert.deepEqual(migrateZoomSettings({uiScale: 133}), {zoomFactor: 1.35});
});

test('V8.1.4 zoom: an explicit zoomFactor wins over a legacy uiScale', () => {
  // Both present must NOT multiply (1.1 x 1.5); zoomFactor is the value.
  assert.deepEqual(migrateZoomSettings({zoomFactor: 1.1, uiScale: 150}), {zoomFactor: 1.1});
  assert.deepEqual(migrateZoomSettings({zoomFactor: 2, uiScale: 100}), {zoomFactor: 1.75});
});

test('V8.1.4 zoom: migrate fills the default when neither value exists', () => {
  assert.deepEqual(migrateZoomSettings({}), {zoomFactor: 1});
  assert.deepEqual(migrateZoomSettings({timezone: 'Europe/Athens'}), {timezone: 'Europe/Athens', zoomFactor: 1});
});

// --- Persistence through the domain (settings:save path) ---

test('V8.1.4 zoom: saveSettings persists zoomFactor and clamps/rounds it', () => {
  const s = defaultState();
  const saved = domainFor(s).saveSettings({zoomFactor: 1.25});
  assert.equal(saved.zoomFactor, 1.25);
  assert.equal(s.settings.zoomFactor, 1.25);
  assert.equal('uiScale' in s.settings, false);
  assert.equal(domainFor(s).saveSettings({zoomFactor: 2}).zoomFactor, 1.75);
  assert.equal(domainFor(s).saveSettings({zoomFactor: 1.23}).zoomFactor, 1.25);
  assert.equal(domainFor(s).saveSettings({zoomFactor: 'abc'}).zoomFactor, 1);
});

test('V8.1.4 zoom: saveSettings migrates a legacy uiScale write once', () => {
  const s = defaultState();
  // Simulate an old workspace: no zoomFactor key yet, only uiScale.
  delete s.settings.zoomFactor;
  const saved = domainFor(s).saveSettings({uiScale: 150});
  assert.equal(saved.zoomFactor, 1.5);
  assert.equal('uiScale' in s.settings, false);
  // A second save without any zoom key keeps 1.5 instead of resetting.
  assert.equal(domainFor(s).saveSettings({timezone: 'Asia/Shanghai'}).zoomFactor, 1.5);
});

test('V8.1.4 zoom: validateState migrates an old stored uiScale on load', () => {
  const s = defaultState();
  s.settings = {timezone: 'Europe/Athens', uiScale: 110};
  const out = validateState(s);
  assert.equal(out.settings.zoomFactor, 1.1);
  assert.equal('uiScale' in out.settings, false);
  // Idempotent: validating the migrated state changes nothing.
  assert.equal(validateState(out).settings.zoomFactor, 1.1);
});

test('V8.1.4 zoom: normalizeLegacyState also migrates uiScale', () => {
  const out = normalizeLegacyState({settings: {uiScale: 125}});
  assert.equal(out.settings.zoomFactor, 1.25);
  assert.equal('uiScale' in out.settings, false);
});

// --- Wiring: native zoom, shortcuts, preload bridge, nav order ---

function read(rel) {
  return fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
}

test('V8.1.4 zoom: main process applies the native factor and handles Ctrl/Cmd + - 0', () => {
  const main = read('src/main/main.cjs');
  assert.match(main, /setZoomFactor/);
  assert.match(main, /before-input-event/);
  assert.match(main, /case 'zoom:set'/);
  assert.match(main, /case 'zoom:step'/);
  assert.match(main, /case 'zoom:reset'/);
  // The persisted value is restored when the window is created.
  assert.match(main, /storedZoomFactor\(\)/);
});

test('V8.1.4 zoom: preload exposes the zoom calls and whitelists them', () => {
  const preload = read('src/main/preload.cjs');
  for (const method of ['zoom:set', 'zoom:step', 'zoom:reset']) assert.ok(preload.includes(`'${method}'`), method + ' must be in the preload whitelist');
  assert.match(preload, /setZoomFactor/);
  assert.match(preload, /zoomStep/);
  assert.match(preload, /zoomReset/);
});

test('V8.1.4 zoom: renderer uses the native factor, never a second body zoom', () => {
  const ui = read('src/renderer/ui.jsx');
  assert.match(ui, /window\.muse\?\.setZoomFactor/);
  assert.match(ui, /ctrlKey.*wheel|wheel.*ctrlKey/s);
  assert.match(ui, /zoomStep/);
  assert.ok(!ui.includes('state.settings.uiScale'), 'renderer must not read the retired uiScale setting');
  // body.style.zoom survives only as the browser-preview fallback (no
  // window.muse there); in Electron the native factor is the only zoom,
  // and the two branches are mutually exclusive (if/else).
  const bodyZoomUses = [...ui.matchAll(/document\.body\.style\.zoom/g)].length;
  assert.ok(bodyZoomUses >= 1, 'preview fallback should still exist');
  assert.match(ui, /if \(window\.muse\?\.setZoomFactor\)[\s\S]{0,200}?else document\.body\.style\.zoom/);
});

test('V8.1.4 zoom: settings page offers 60-175% in 5% steps and shows the current value', () => {
  const settings = read('src/renderer/Settings.jsx');
  assert.match(settings, /ZOOM_PERCENTS/);
  assert.match(settings, /60 \+ i \* 5/);
  assert.match(settings, /界面缩放/);
  assert.match(settings, /zoomFactor/);
  assert.match(settings, /恢复 100%/);
  // No uiScale form field or patch write (the word may still appear in
  // the explanatory comment above ZoomControl).
  assert.ok(!settings.includes('name="uiScale"'), 'settings page must not render a uiScale field');
  assert.ok(!settings.includes("form.get('uiScale')"), 'settings page must not read uiScale from the form');
});

test('V8.1.4 nav: 帖文库 comes before 专页排帖 in the sidebar definition', () => {
  const app = read('src/renderer/App.jsx');
  const lib = app.indexOf("'library'");
  const sched = app.indexOf("'schedule'");
  assert.ok(lib > 0 && sched > 0, 'both routes must exist');
  assert.ok(lib < sched, '帖文库 must be listed before 专页排帖');
  // Routes themselves are untouched: both still navigate.
  assert.match(app, /case'library':/);
  assert.match(app, /case'schedule':/);
});

test('V8.1.4 styles: macOS palette tokens are present and no body text is below #1d1d1f / #6e6e73', () => {
  const css = read('src/renderer/styles.css');
  assert.match(css, /V8\.1\.4 macOS/);
  assert.match(css, /--text:#1d1d1f/);
  assert.match(css, /--muted:#6e6e73/);
  assert.match(css, /backdrop-filter:blur\(20px\)/);
  assert.match(css, /--radius:12px/);
  assert.match(css, /#007aff/);
  // Wide modals cannot overflow a small window. V8.1.5 widened the schedule
  // modal to 90-95% of the window (was 960px): width min(1400px, 94vw).
  assert.match(css, /\.modal\.wide\{[^}]*width:min\(1400px,94vw\)/);
  assert.match(css, /\.modal\.wide\{[^}]*max-width:min\(1400px,calc\(100vw - 40px\)\)/);
});
