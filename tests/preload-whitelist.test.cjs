'use strict';
// Regression test for V7.2.2: the "立即执行" button and the "查看操作窗口"
// button were dead in the real app because their methods were handled in
// main.cjs dispatch but never added to the preload bridge whitelist.
// The scheduler-level tests never caught it because they call the service
// directly, bypassing window.muse.call. This test reads both files and
// asserts every dispatch case is reachable through the bridge.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function dispatchMethods() {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/main.cjs'), 'utf8');
  return [...new Set([...source.matchAll(/^\s*case '([^']+)':/gm)].map(m => m[1]))];
}
function preloadMethods() {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/preload.cjs'), 'utf8');
  const set = source.match(/new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(set, 'preload methods Set not found');
  return new Set([...set[1].matchAll(/'([^']+)'/g)].map(m => m[1]));
}

test('every main-process dispatch case is reachable through the preload bridge', () => {
  const dispatch = dispatchMethods();
  const allowed = preloadMethods();
  assert.ok(dispatch.length > 20, 'expected the dispatch table to list many methods, got ' + dispatch.length);
  const missing = dispatch.filter(method => !allowed.has(method));
  assert.deepEqual(missing, [], 'dispatch cases missing from the preload whitelist: ' + missing.join(', '));
  for (const method of ['jobs:run-now', 'accounts:focus', 'jobs:cleanup', 'posts:delete']) {
    assert.ok(allowed.has(method), method + ' must be in the preload whitelist');
  }
});
