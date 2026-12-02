'use strict';

// V7.2.5 operator layer: a deterministic, rule-based helper that makes the
// browser posting flow behave more like a visible operator. It never logs
// in, never posts, never touches a login/OTP/checkpoint form, never force
// clicks and never removes a disabled attribute. Clicks still go through
// visualClick (a real mouse move plus a real Playwright click); this module
// only decides WHAT to click and recovers AFTER a failure.
//
// Everything here is offline and deterministic on purpose: no model API is
// involved, so the same page always produces the same decision.
const fs = require('node:fs');
const path = require('node:path');
const {visualClick} = require('./browser-visual.cjs');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Word lists are kept next to the code so a UI wording change is a one-line
// edit instead of a selector hunt. They mirror the regular expressions in
// browser-selectors.cjs (SELECTORS.createNames / submitNames) plus the
// dismissal words this module needs.
const CREATE_POST_LABELS = Object.freeze([
  'Create post', '创建帖子', '建立帖子', '创建帖文', '建立貼文', '發佈貼文', '发布帖子',
  'Write something', "What's on your mind", '写点什么', '寫些什麼',
  '有什么新鲜事', '有什麼新鮮事', '你在想什么', '你在想什麼', '你想说点什么', '分享新鲜事',
  'Kreiraj objavu', 'Napravi objavu', 'Napiši nešto', 'Napišite nešto', 'Šta vam je na umu', 'Što vam je na umu', 'O čemu razmišljate', 'Podelite nešto', 'Objavi nešto',
  'Направи објаву', 'Напиши нешто', 'Напишите нешто', 'Шта вам је на уму', 'О чему размишљате', 'Поделите нешто', 'Објави нешто', 'Креирај објаву',
  'Създай публикация', 'Δημιουργία δημοσίευσης',
]);
const SUBMIT_LABELS = Object.freeze([
  'Post', 'Publish', '发布', '發佈', '发表', '發表',
  'Objavi', 'Објави', 'Објавити', 'Публикуване', 'Δημοσίευση',
]);
const CONTINUE_LABELS = Object.freeze([
  'Continue', '继续', '繼續', 'Nastavi', 'Настави', 'Продължи', 'Продължаване', 'Συνέχεια',
]);
const CLOSE_LABELS = Object.freeze([
  '关闭', '關閉', 'Close', 'Zatvori', 'Затвори', 'Затваряне', 'Затвори прозореца', 'Κλείσιμο',
]);
const COOKIE_ACCEPT_LABELS = Object.freeze([
  '接受全部', '接受所有 Cookie', '接受全部 Cookie', '允许全部 Cookie', '允许所有 Cookie',
  'Accept all', 'Accept all cookies', 'Allow all cookies',
  'Прихвати све', 'Прихвати све колачиће', 'Приеми всички', 'Приемам всички', 'Приеми всички бисквитки',
  'Αποδοχή όλων', 'Αποδοχή όλων των cookies',
]);
const NOT_NOW_LABELS = Object.freeze([
  '以后再说', '以後再說', '稍后再说', '稍後再說', '下次再说',
  'Not now', 'Not Now', 'Ne sada', 'Не сада', 'Не сега', 'По-късно', 'Όχι τώρα',
]);
const STAY_LABELS = Object.freeze([
  '留在此页', '留在此頁', '留在頁面', '留在本页', '取消',
  'Stay on this page', 'Stay', 'Cancel',
  'Остани', 'Остани на тази страница', 'Отказ',
  'Παραμονή σε αυτήν τη σελίδα', 'Παραμονή', 'Ακύρωση',
]);

// A page whose URL is a login / OTP / checkpoint form is never touched by
// dismissal: the user (or the login state machine) owns those screens.
const SENSITIVE_URL = /\/login|\/checkpoint|\/two_step_verification|\/recover|\/confirmemail/i;
const LEAVE_PAGE_TEXT = /离开此页面|離開此頁面|leave (?:this )?page|напусни (?:тази )?страница|напускане на страницата|αποχώρηση από (?:αυτή )?τη σελίδα/i;
const SENSITIVE_DIALOG_TEXT = /验证码|驗證碼|密码|密碼|password|one-time code|two.factor|checkpoint|身份验证|身份驗證|лозинка|парола|κωδικός/i;
const DELETE_DIALOG_TEXT = /删除|刪除|delete|избриши|изтрий|διαγραφή/i;

function normalizeLabel(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Score a control's visible text against a list of candidate words.
// Exact match scores highest, a leading match next, a contained match after
// that; unrelated text scores 0. Both sides are normalized first (case,
// whitespace and punctuation insensitive).
function scoreLabel(text, candidates) {
  const target = normalizeLabel(text);
  if (!target) return {score: 0, matched: ''};
  const list = Array.isArray(candidates) ? candidates : [candidates];
  let best = {score: 0, matched: ''};
  for (const candidate of list) {
    const word = normalizeLabel(candidate);
    if (!word) continue;
    let score = 0;
    if (target === word) score = 100;
    else if (target.startsWith(word)) score = 80;
    else if (target.includes(word)) score = 60;
    if (score > best.score || (score === best.score && score > 0 && word.length > normalizeLabel(best.matched).length)) {
      best = {score, matched: String(candidate)};
    }
  }
  return best;
}

async function controlLabel(item) {
  for (const attribute of ['aria-label', 'title']) {
    try { const value = await item.getAttribute(attribute); if (value && String(value).trim()) return value; } catch {}
  }
  try { const text = await item.innerText(); if (text && String(text).trim()) return text; } catch {}
  for (const attribute of ['value', 'placeholder']) {
    try { const value = await item.getAttribute(attribute); if (value && String(value).trim()) return value; } catch {}
  }
  return '';
}

async function controlRole(item) {
  try {
    const role = await item.getAttribute('role');
    if (role && String(role).trim()) return String(role).trim().toLowerCase();
  } catch {}
  try {
    if (typeof item.evaluate === 'function') {
      const tag = await item.evaluate(el => String(el.tagName || '').toLowerCase());
      if (tag === 'a') return 'link';
      if (tag === 'input') return 'textbox';
      if (tag) return tag;
    }
  } catch {}
  return '';
}

// Find one control by its visible wording inside scope (a Page or a dialog
// Locator; the whole page by default). Only visible controls are considered.
// Returns the locator when exactly one control has the highest score above
// zero; returns null when nothing matches or when two controls tie for the
// top score — a tie is never guessed.
async function findControlByText(page, {roles, labels, scope, allowTie = false} = {}) {
  const root = scope || page;
  if (!root || typeof root.locator !== 'function') return null;
  const list = (Array.isArray(labels) ? labels : [labels]).filter(x => x != null && String(x).trim());
  if (!list.length) return null;
  let found;
  const wantTextbox = Array.isArray(roles) && roles.some(r => String(r).toLowerCase() === 'textbox');
  const selector = wantTextbox ? 'button, [role="button"], [role="textbox"], a, input' : 'button, [role="button"], a, input';
  try { found = root.locator(selector); } catch { return null; }
  let count = 0;
  try { count = Math.min(await found.count(), 250); } catch { return null; }
  let best = null, bestScore = 0, tie = false;
  for (let i = 0; i < count; i++) {
    const item = found.nth(i);
    let visible = false;
    try { visible = await item.isVisible(); } catch { continue; }
    if (!visible) continue;
    if (roles && roles.length) {
      const role = await controlRole(item);
      if (role && !roles.map(r => String(r).toLowerCase()).includes(role)) continue;
    }
    const {score} = scoreLabel(await controlLabel(item), list);
    if (score <= 0) continue;
    if (score > bestScore) { best = item; bestScore = score; tie = false; }
    else if (score === bestScore) tie = true;
  }
  return !best || (tie && !allowTie) ? null : best;
}

async function clickControl(page, target, label) {
  try {
    await visualClick(page, target, {settings: {}, label, sleep});
    return true;
  } catch { return false; }
}

function isSensitivePage(page) {
  try { return SENSITIVE_URL.test(String(page.url() || '')); } catch { return false; }
}

async function dialogTexts(page) {
  const out = [];
  let dialogs;
  try { dialogs = page.locator('[role="dialog"], [role="alertdialog"]'); } catch { return out; }
  let count = 0;
  try { count = Math.min(await dialogs.count(), 10); } catch { return out; }
  for (let i = 0; i < count; i++) {
    const dialog = dialogs.nth(i);
    let visible = false;
    try { visible = await dialog.isVisible(); } catch { continue; }
    if (!visible) continue;
    let text = '';
    try { text = await dialog.innerText(); } catch { text = ''; }
    out.push({dialog, text: String(text || '')});
  }
  return out;
}

// Dismiss only the popups that can safely be dismissed on the posting path:
// a cookie consent banner, a "not now" prompt, the stay-side of a
// "leave this page?" confirmation, and the close button of a plain
// informational dialog. Never touches a login/OTP/checkpoint form, the post
// composer itself, or any delete/confirm-submit dialog. Returns the list of
// actions taken (empty when nothing was in the way).
async function dismissInterruptions(page, {onStep} = {}) {
  const actions = [];
  const report = async action => {
    actions.push(action);
    if (typeof onStep === 'function') { try { await onStep(action); } catch {} }
  };
  if (!page || isSensitivePage(page)) return actions;

  // 1. Cookie consent banner: the "accept all" wording only exists there.
  const cookie = await findControlByText(page, {roles: ['button'], labels: COOKIE_ACCEPT_LABELS});
  if (cookie && await clickControl(page, cookie, '接受全部 Cookie')) await report('已处理 Cookie 同意横幅');

  // 2. "Not now" style prompts (save-login, notifications, ...).
  const later = await findControlByText(page, {roles: ['button'], labels: NOT_NOW_LABELS});
  if (later && await clickControl(page, later, '以后再说')) await report('已点“以后再说”');

  // 3. Dialogs, one at a time. A dialog that holds the composer, a login /
  // OTP form, or a delete confirmation is left alone.
  for (const {dialog, text} of await dialogTexts(page)) {
    const flat = String(text || '');
    if (SENSITIVE_DIALOG_TEXT.test(flat) || DELETE_DIALOG_TEXT.test(flat)) continue;
    let hasEditor = false;
    try { hasEditor = (await dialog.locator('[contenteditable="true"]').count()) > 0; } catch {}
    if (hasEditor) continue;
    if (LEAVE_PAGE_TEXT.test(flat)) {
      // A "leave this page?" confirmation: only ever take the stay side.
      const stay = await findControlByText(page, {roles: ['button'], labels: STAY_LABELS, scope: dialog});
      if (stay && await clickControl(page, stay, '留在此页')) await report('已点“留在此页”，未离开当前页面');
      continue;
    }
    const close = await findControlByText(page, {roles: ['button'], labels: CLOSE_LABELS, scope: dialog});
    if (close && await clickControl(page, close, '关闭弹窗')) await report('已关闭信息弹窗');
  }
  return actions;
}

// Only a cancellation means "stop, never retry". Any other failure (a
// control not found, a timeout, a popup in the way) may be retried once
// after clearing interruptions; if the retry also fails, the original
// error is rethrown untouched.
function isPassThroughError(error) {
  return !!error && (error.name === 'TaskCanceled' || error.code === 'canceled');
}

// Run fn; on failure, clear blocking popups and retry once (retries: 1).
// A fn that returns a value can also ask for a retry through retryIf
// (for example an identity check that came back unverified); in that case
// the last result is returned instead of throwing. Cancellation is
// rethrown untouched, and a second failure throws the original error.
// retryable, when given, decides per-error whether a retry is even allowed.
async function withRecovery(page, task, label, fn, {retries = 1, dismiss, onStep, retryIf, retryable} = {}) {
  const report = async message => {
    try {
      if (task && typeof task.step === 'function') await task.step(message);
      else if (typeof onStep === 'function') await onStep(message);
    } catch {}
  };
  const clear = async () => {
    try {
      if (typeof dismiss === 'function') await dismiss(page);
      else await dismissInterruptions(page);
    } catch {}
  };
  let attempt = 0, lastResult;
  for (;;) {
    try {
      const result = await fn();
      if (typeof retryIf === 'function' && retryIf(result)) {
        lastResult = result;
        if (attempt >= retries) return result;
        attempt++;
        await report(String(label) + '：页面有弹窗挡住了，正在处理后重试');
        await clear();
        continue;
      }
      return result;
    } catch (error) {
      if (isPassThroughError(error)) throw error;
      if (typeof retryable === 'function' && !retryable(error)) throw error;
      if (attempt >= retries) throw error;
      attempt++;
      await report(String(label) + '：页面有弹窗挡住了，正在处理后重试');
      await clear();
    }
  }
}

// Summarize where the browser is, for the "needs review" message. Never
// throws: every read is guarded, and a broken read becomes an empty field.
async function describePageState(page) {
  const state = {url: '', title: '', dialogTexts: []};
  try { state.url = String(page.url() || ''); } catch {}
  try { const title = await page.title(); state.title = String(title || ''); } catch {}
  try {
    const dialogs = page.locator('[role="dialog"], [role="alert"]');
    const count = Math.min(await dialogs.count(), 3);
    for (let i = 0; i < count; i++) {
      try {
        const text = String((await dialogs.nth(i).innerText()) || '').replace(/\s+/g, ' ').trim();
        if (text) state.dialogTexts.push(text.slice(0, 120));
      } catch {}
    }
  } catch {}
  return state;
}

// Save a diagnostic screenshot under <dataDir>/reports/. Returns the
// relative path (reports/<file>) on success, '' on any failure.
async function saveDiagnosticScreenshot(page, dataDir, tag) {
  try {
    if (!page || typeof page.screenshot !== 'function' || !dataDir) return '';
    const dir = path.join(path.resolve(String(dataDir)), 'reports');
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeTag = String(tag || 'diagnostic').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 40) || 'diagnostic';
    const filename = stamp + '-' + safeTag + '.png';
    const fullPath = path.join(dir, filename);
    await page.screenshot({path: fullPath});
    try { fs.chmodSync(fullPath, 0o600); } catch {}
    // Keep only the most recent 30 diagnostic screenshots to bound local exposure and disk use.
    try {
      const pngs = fs.readdirSync(dir).filter(f => f.endsWith('.png')).sort().reverse();
      for (const old of pngs.slice(30)) {
        try { fs.unlinkSync(path.join(dir, old)); } catch {}
      }
    } catch {}
    return 'reports/' + filename;
  } catch { return ''; }
}

module.exports = {
  CREATE_POST_LABELS, SUBMIT_LABELS, CONTINUE_LABELS, CLOSE_LABELS,
  COOKIE_ACCEPT_LABELS, NOT_NOW_LABELS, STAY_LABELS,
  scoreLabel, findControlByText, dismissInterruptions, withRecovery,
  describePageState, saveDiagnosticScreenshot,
};
