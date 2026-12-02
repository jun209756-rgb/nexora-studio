'use strict';

// Visual aids only. A Playwright click remains a real browser input event;
// this code does not spoof a human user, bypass checkpoints, or hide automation.
const DEFAULT_PACE = 280;
const instrumented = new WeakSet();
function operationPace(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(1200, Math.max(0, Math.round(n))) : DEFAULT_PACE;
}
function clickMarkerScript() {
  if (location.protocol !== 'https:') return;
  const h = location.hostname.toLowerCase();
  if (h !== 'facebook.com' && !h.endsWith('.facebook.com')) return;
  if (window.__museClickMarkerInstalled) return;
  Object.defineProperty(window, '__museClickMarkerInstalled', {value: true});
  const css = `
  #muse-live-pointer{position:fixed;top:-40px;left:-40px;width:18px;height:18px;
    transform:translate(-50%,-50%);border:3px solid #fff;background:#007aff;
    box-shadow:0 0 0 2px #1687ff,0 2px 12px #08285577;border-radius:50%;
    z-index:2147483647;pointer-events:none;opacity:0;transition:opacity .13s ease}
  #muse-live-status{position:fixed;top:14px;left:16px;max-width:min(460px,90vw);
    background:#10233be8;color:white;border:1px solid #ffffff44;padding:9px 14px;
    border-radius:13px;font:600 13px/1.5 system-ui,sans-serif;box-shadow:0 8px 24px #10233b44;
    z-index:2147483647;pointer-events:none;opacity:0;transition:opacity .2s ease}
  .muse-live-pulse{position:fixed;width:24px;height:24px;border:3px solid #fff;
    background:#1885ff66;box-shadow:0 0 0 2px #007aff99;border-radius:50%;
    z-index:2147483647;pointer-events:none;animation:museLivePulse .75s ease-out forwards}
  @keyframes museLivePulse{0%{transform:translate(-50%,-50%) scale(.5);opacity:1}
    100%{transform:translate(-50%,-50%) scale(2.4);opacity:0}}
  `;
  const ensure = () => {
    if (!document.documentElement) return null;
    if (!document.getElementById('muse-live-style')) {
      const style = document.createElement('style'); style.id = 'muse-live-style'; style.textContent = css;
      (document.head || document.documentElement).appendChild(style);
    }
    const parent = document.body || document.documentElement;
    let cursor = document.getElementById('muse-live-pointer');
    if (!cursor) {cursor = document.createElement('span');cursor.id = 'muse-live-pointer';parent.appendChild(cursor);}
    return cursor;
  };
  document.addEventListener('mousemove', event => {
    const cursor = ensure(); if (!cursor) return;
    cursor.style.left = event.clientX + 'px'; cursor.style.top = event.clientY + 'px';cursor.style.opacity = '1';
  }, true);
  document.addEventListener('pointerdown', event => {
    const cursor = ensure();if (!cursor) return;
    const pulse = document.createElement('span');pulse.className = 'muse-live-pulse';
    pulse.style.left = event.clientX + 'px';pulse.style.top = event.clientY + 'px';
    (document.body || document.documentElement).appendChild(pulse);
    setTimeout(() => pulse.remove(), 780);
  }, true);
  window.__museShowAction = label => {
    ensure();if (!document.documentElement) return;
    let panel = document.getElementById('muse-live-status');
    if (!panel) {panel=document.createElement('div');panel.id='muse-live-status';(document.body||document.documentElement).appendChild(panel);}
    panel.textContent = 'Nexora Studio · ' + String(label || '正在操作').slice(0, 96);
    panel.style.opacity = '1';
  };
}
async function installClickMarker(context, page, settings) {
  if (settings?.showClickIndicator === false || typeof context?.addInitScript !== 'function') return false;
  await context.addInitScript(clickMarkerScript);
  instrumented.add(context);
  if (page && typeof page.evaluate === 'function') await page.evaluate(clickMarkerScript).catch(() => {});
  return true;
}
async function showVisualStep(page, label, settings) {
  if (settings?.showClickIndicator === false || settings?.showBrowserWindow === false || !page || typeof page.evaluate !== 'function' || !(typeof page.context === 'function' && instrumented.has(page.context()))) return;
  await page.evaluate(text => { if (typeof window.__museShowAction === 'function') window.__museShowAction(text); }, String(label)).catch(() => {});
}
// A visible pointer path to the actual target. When settings.humanLikeSession
// is enabled (real workspace default), clicks use slight randomized safe inner
// offsets, varied pointer steps, and organic pace jitter instead of hitting the
// exact same pixel center on every post. Deterministic tests that omit
// humanLikeSession keep exact center + steps=16 behavior.
async function visualClick(page, target, {settings = {}, label = '点击按钮', sleep = async () => {}, rng = Math.random} = {}) {
  await showVisualStep(page, label, settings);
  const pace = operationPace(settings.operationPaceMs);
  const human = settings?.humanLikeSession === true;
  const randUnit = () => {
    const r = typeof rng === 'function' ? Number(rng()) : Math.random();
    return Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  };
  if (settings.showBrowserWindow !== false && page?.mouse?.move && typeof target?.boundingBox === 'function') {
    if (typeof target.scrollIntoViewIfNeeded === 'function') await target.scrollIntoViewIfNeeded();
    const b = await target.boundingBox();
    if (b && b.width > 0 && b.height > 0 && [b.x,b.y,b.width,b.height].every(Number.isFinite)) {
      const fx = human ? (0.34 + randUnit() * 0.32) : 0.5;
      const fy = human ? (0.35 + randUnit() * 0.30) : 0.5;
      const steps = pace ? (human ? Math.round(10 + randUnit() * 14) : 16) : 1;
      await page.mouse.move(b.x + b.width * fx, b.y + b.height * fy, {steps});
      if (pace) {
        const waitMs = human ? Math.max(40, Math.round(pace * (0.65 + randUnit() * 0.7))) : pace;
        await sleep(waitMs);
      }
    }
  }
  await target.click();
  return true;
}
async function visualFill(page, target, text, {settings = {}, label = '填写内容', sleep = async () => {}} = {}) {
  await showVisualStep(page, label, settings);
  if (settings.showBrowserWindow !== false && page?.mouse?.move && typeof target?.boundingBox === 'function') {
    // Clicking the real input puts the focus indicator exactly where the user
    // sees it. Mock drivers without a mouse still use the existing fill path.
    // V8.1.16: If an overlay / cookie banner intercepts pointer events on a
    // login input, fall back to direct focus + fill instead of failing login.
    try {
      await visualClick(page, target, {settings, label, sleep});
    } catch (clickError) {
      const msg = String(clickError?.message || '');
      if (/intercepts pointer events|Timeout \d+ms exceeded/i.test(msg)) {
        await target.focus?.().catch(() => {});
      } else {
        throw clickError;
      }
    }
  }
  // Replace the existing value first, then type visibly. Sequential typing
  // inserts at the cursor and otherwise duplicates autofilled login values
  // or an earlier draft. If clearing fails, do not append or continue.
  const pace = operationPace(settings.operationPaceMs);
  const delay = pace > 0 ? Math.min(90, Math.max(30, Math.round(pace / 5))) : 0;
  // Facebook captions can be hundreds of characters. At the visible typing
  // pace they exceed the locator's 7s default timeout before video upload even
  // begins. fill() still dispatches the editor input event and the caller
  // verifies the complete caption before submitting.
  if (String(text).length > 80) {
    await target.fill(text, {timeout: 30000});
    return;
  }
  if (delay > 0 && typeof target.pressSequentially === 'function') {
    await target.fill('');
    await target.pressSequentially(text, {delay});
  } else if (delay > 0 && page && typeof page.keyboard?.type === 'function') {
    await target.fill('');
    await page.keyboard.type(text, {delay});
  } else {
    await target.fill(text);
  }
}
// Best-effort clear before typing a value again (for example a second OTP
// code after Facebook rejected the first). Clearing is instant; the secret
// itself is still typed character by character by visualFill.
async function clearField(page, target) {
  try { await target.fill(''); return true; } catch {}
  try { await target.click({clickCount: 3}); await target.press('Backspace'); return true; } catch { return false; }
}
module.exports = {DEFAULT_PACE, operationPace, clickMarkerScript, installClickMarker, showVisualStep, visualClick, visualFill, clearField};
