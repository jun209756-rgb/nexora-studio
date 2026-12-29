'use strict';

// V8.1.66: Facebook 专页自动创建执行器（模块化，独立于 browser.cjs 主文件）。
// 职责：
//   1. 确保当前账号处于个人主页身份（Facebook 仅允许个人身份创建新公共主页）。
//   2. 打开 https://www.facebook.com/pages/creation/，检测是否触发风控/验证码/建页上限（绝不尝试绕过验证码）。
//   3. 自动填写专页名称、选择类别下拉建议、填写简介，点击创建。
//   4. 自动推进建页向导：按表格提供的本地图片上传头像与封面图，自动跳过联系信息/WhatsApp/邀请好友等步骤并点击完成。
//   5. 提取新建专页的真实数字 Page ID、专页链接与 actingId 返回给上层，自动入库绑定权限并回填 Google 表格。

const { profileKey } = require('./browser-identity.cjs');

const PAGE_CREATION_URL = 'https://www.facebook.com/pages/creation/';
const YOUR_PAGES_URL = 'https://www.facebook.com/pages/?category=your_pages';

const RATE_LIMIT_RE = /you have created too many pages|created too many pages recently|too many pages|can['’]t create page|can['’]t create new pages|cannot create (?:a )?page|最近创建的公共主页过多|创建的公共主页过多|无法创建公共主页|无法创建新的公共主页|目前无法创建|此时无法创建|建立太多粉絲專頁|建立的粉絲專頁過多|你暂时无法使用此功能|你暫時無法使用此功能|temporarily blocked|action blocked|cannot create a page right now|目前无法创建公共主页/i;
const VERIFICATION_RE = /checkpoint|two_step_verification|captcha|security check|安全验证|安全檢查|验证身份|驗證身份|确认你的身份|確認你的身分|人机验证|人機驗證|confirm your identity|we suspended your account/i;
const NAME_ERROR_RE = /名称无效|名稱無效|invalid.*name|name.*isn['’]t allowed|cannot use this name|不能使用此名称|建议使用|建議使用|please enter a valid name|输入有效的公共主页名称/i;
const WIZARD_EXPLICIT_RE = /你的公共主页已创建|你的公共主頁已建立|你的粉絲專頁已建立|公共主页已创建|粉絲專頁已建立|your page (?:was|has been) created|page created|选择公共主页类型|選擇粉絲專頁類型|choose (?:your|a) page type|select page type|把\s*whatsapp\s*绑定到|关联\s*whatsapp|連結\s*whatsapp|connect whatsapp|link whatsapp|完成公共主页设置|完成粉絲專頁設定|自定义公共主页|自定义你的公共主页|自訂粉絲專頁|添加头像|新增大頭貼照|add profile picture|添加封面照片|新增封面相片|add cover photo|finish setting up|customize your page|build your page audience|stay informed about your page|邀请好友|邀請朋友|invite friends|联系信息|聯絡資料|公共主页健康度|page health/i;
const WIZARD_BUTTON_TEXT_RE = /(?:^|[\s\n])(?:下一页|下一頁|下一步|繼續|完成|跳过|略過|next|continue|skip|done|finish)(?:$|[\s\n])/i;
const STEP1_REQUIRED_RE = /创建公共主页.*必填|公共主页名称.*必填|create a page.*required/i;
const PAGE_TYPE_STEP_RE = /选择公共主页类型|選擇粉絲專頁類型|choose (?:your|a) page type|select page type/i;

function isWizardStep2Surface(surface = {}) {
  const body = String(surface?.bodyText || '');
  const url = String(surface?.url || '');
  if (!/\/pages\/creation/i.test(url) && /facebook\.com\//i.test(url)) return true;
  if (WIZARD_EXPLICIT_RE.test(body) && !STEP1_REQUIRED_RE.test(body)) return true;
  if (WIZARD_BUTTON_TEXT_RE.test(body) && !STEP1_REQUIRED_RE.test(body) && !/选择公共主页名称|choose a page name|公共主页名称（必填）|page name \(required\)/i.test(body)) return true;
  return false;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

function classifyPageCreateFailureText(text = '', url = '') {
  const s = String(text || '');
  const u = String(url || '');
  if (/\/(?:login|checkpoint|two_step_verification|recover)(?:\/|\?|$)/i.test(u) || VERIFICATION_RE.test(s)) {
    return {
      code: 'verification-required',
      needsManual: true,
      rateLimited: false,
      message: 'Facebook 要求身份验证或登录确认，已暂停该账号后续建页，请人工处理后重试。',
    };
  }
  if (RATE_LIMIT_RE.test(s)) {
    return {
      code: 'too-many-pages',
      needsManual: false,
      rateLimited: true,
      message: 'Facebook 提示该账号近期创建公共主页过多或受限，已自动暂停该账号后续建页任务。',
    };
  }
  if (NAME_ERROR_RE.test(s)) {
    return {
      code: 'invalid-page-name',
      needsManual: false,
      rateLimited: false,
      message: 'Facebook 拒绝了该专页名称（请修改表格中的专页名称后重试）。',
    };
  }
  return null;
}

function extractNumericPageIdFromHtmlOrUrl({ url = '', canonical = '', ogUrl = '', html = '', cookieId = '', personalId = '' } = {}) {
  const blocked = new Set([String(personalId || '').trim()].filter(Boolean));
  const isValidId = id => {
    const s = String(id || '').trim();
    return /^\d{5,30}$/.test(s) && !blocked.has(s);
  };
  if (isValidId(cookieId)) return String(cookieId).trim();
  for (const candidateUrl of [url, canonical, ogUrl]) {
    if (!candidateUrl) continue;
    const pk = profileKey(candidateUrl);
    if (pk?.id && isValidId(pk.id)) return pk.id;
    const m = String(candidateUrl).match(/\/pages\/creation\/?.*[?&](?:page_id|id)=(\d{5,30})/i)
      || String(candidateUrl).match(/\/(?:profile\.php\?id=|pages\/[^/]+\/)(\d{5,30})/i);
    if (m && isValidId(m[1])) return m[1];
  }
  if (html && typeof html === 'string') {
    const patterns = [
      /"delegate_page_id"\s*:\s*"(\d{5,30})"/,
      /"pageID"\s*:\s*"(\d{5,30})"/,
      /"page_id"\s*:\s*"(\d{5,30})"/,
      /"associated_page_id"\s*:\s*"(\d{5,30})"/,
      /"owning_profile_id"\s*:\s*"(\d{5,30})"/,
      /"profile_id"\s*:\s*"(\d{5,30})"/,
      /"actorID"\s*:\s*"(\d{5,30})"/,
    ];
    for (const re of patterns) {
      const m = html.match(re);
      if (m && isValidId(m[1])) return m[1];
    }
  }
  return '';
}

function canonicalPageUrl({ pageId = '', url = '', canonical = '' } = {}) {
  for (const cand of [canonical, url]) {
    if (!cand) continue;
    try {
      const u = new URL(String(cand));
      if (!/(?:^|\.)facebook\.com$/i.test(u.hostname)) continue;
      if (/\/pages\/creation/i.test(u.pathname)) continue;
      if (/\/pages\/?\b/i.test(u.pathname) && u.searchParams.get('category') === 'your_pages') continue;
      const pk = profileKey(u.href);
      if (pk?.id) return `https://www.facebook.com/profile.php?id=${pk.id}`;
      if (pk?.slug) return `https://www.facebook.com/${pk.slug}`;
    } catch {}
  }
  if (/^\d{5,30}$/.test(String(pageId || '').trim())) {
    return `https://www.facebook.com/profile.php?id=${String(pageId).trim()}`;
  }
  return '';
}

async function readPageSurface(page) {
  return page.evaluate(() => {
    const bodyText = String(document.body?.innerText || '').slice(0, 6000);
    const lang = String(document.documentElement?.lang || '').toLowerCase();
    const canonical = document.querySelector('link[rel="canonical"]')?.href || '';
    const ogUrl = document.querySelector('meta[property="og:url"]')?.content || '';
    const ogTitle = document.querySelector('meta[property="og:title"]')?.content || '';
    const h1 = [...document.querySelectorAll('h1')].map(el => String(el.innerText || '').trim()).filter(Boolean)[0] || '';
    const alerts = [...document.querySelectorAll('[role="alert"],[role="dialog"]')].map(el => String(el.innerText || '').trim()).filter(Boolean).slice(0, 4).join('\n');
    const htmlHead = (document.documentElement?.innerHTML || '').slice(0, 120000);
    return { url: location.href, lang, bodyText, alerts, canonical, ogUrl, ogTitle, h1, htmlHead };
  }).catch(() => ({ url: page.url?.() || '', lang: '', bodyText: '', alerts: '', canonical: '', ogUrl: '', ogTitle: '', h1: '', htmlHead: '' }));
}

async function fillFirstVisibleInput(page, selectorList, value, { clearFirst = true } = {}) {
  for (const sel of selectorList) {
    try {
      const loc = page.locator(sel);
      const count = await loc.count();
      for (let i = 0; i < Math.min(count, 6); i++) {
        const el = loc.nth(i);
        const vis = await el.isVisible().catch(() => false);
        if (!vis) continue;
        await el.scrollIntoViewIfNeeded().catch(() => {});
        await el.click({ timeout: 4000 }).catch(() => {});
        if (clearFirst) await el.fill('').catch(() => {});
        await el.fill(String(value)).catch(async () => {
          await el.type(String(value), { delay: 25 }).catch(() => {});
        });
        await sleep(250);
        const actual = await el.inputValue().catch(() => '');
        if (actual && actual.trim().length > 0) return { ok: true, selector: sel, value: actual.trim() };
      }
    } catch {}
  }
  return { ok: false, selector: '', value: '' };
}

const NORM = s => String(s || '').toLowerCase().replace(/[\s·•\-_|/\\]+/g, '');

// 候选类别选项打分：完全一致 > 包含 > 被包含 > 共有字符比例（Facebook 的建议词常常和我们输入的不完全一样，
// 例如输入“数字创作者”时下拉里是“数字内容创作者”）。
function rankCategoryOptions(options, query) {
  const q = NORM(query);
  return (Array.isArray(options) ? options : []).map(o => {
    const t = NORM(o.text);
    let score = 0;
    if (t && q) {
      if (t === q) score = 100;
      else if (t.includes(q)) score = 90;
      else if (q.includes(t)) score = 80;
      else { const hit = [...q].filter(ch => t.includes(ch)).length; score = Math.round((hit / q.length) * 70); }
    }
    return { ...o, score };
  }).sort((a, b) => b.score - a.score);
}

async function findCategoryInput(page) {
  const selectors = [
    'input[aria-label*="类别"]', 'input[aria-label*="類別"]', 'input[aria-label*="Category" i]',
    'input[placeholder*="类别"]', 'input[placeholder*="類別"]', 'input[placeholder*="Category" i]',
    'input[role="combobox"]',
  ];
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel);
      const count = await loc.count();
      for (let i = 0; i < Math.min(count, 5); i++) {
        const el = loc.nth(i);
        if (await el.isVisible().catch(() => false)) return el;
      }
    } catch {}
  }
  // 兜底：建页表单内第 2 个可见 text input（第 1 个是专页名称）
  try {
    const inputs = page.locator('form input[type="text"], form input:not([type]), [role="main"] input[type="text"]');
    const n = await inputs.count();
    let seen = 0;
    for (let i = 0; i < Math.min(n, 8); i++) {
      const el = inputs.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      if (++seen === 2) return el;
    }
  } catch {}
  return null;
}

// 读取类别下拉里当前可见的建议项（带中心坐标，供真实鼠标点击）。
async function readCategoryOptions(page) {
  const res = await page.evaluate(() => {
    /*READ_CATEGORY_OPTIONS*/
    const vis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const active = document.activeElement && document.activeElement.tagName === 'INPUT' ? document.activeElement : null;
    const input = active || [...document.querySelectorAll('input')].find(i => vis(i) && /类别|類別|category/i.test((i.getAttribute('aria-label') || '') + ' ' + (i.getAttribute('placeholder') || '')));
    const ir = input ? input.getBoundingClientRect() : null;
    const out = [];
    const seen = new Set();
    const push = el => {
      if (!vis(el)) return;
      const text = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 60 || seen.has(text)) return;
      const r = el.getBoundingClientRect();
      if (ir && (r.top < ir.bottom - 6 || r.top > ir.bottom + 460 || r.right < ir.left - 60 || r.left > ir.right + 60)) return;
      seen.add(text);
      out.push({ text, cx: Math.round(r.left + Math.min(r.width / 2, 120)), cy: Math.round(r.top + r.height / 2) });
    };
    document.querySelectorAll('[role="option"], [role="listbox"] [role="button"], [role="listbox"] li, ul[role="listbox"] > *, [role="menu"] [role="menuitem"]').forEach(push);
    if (!out.length && ir) {
      // 没有标准 role：取输入框下方“最里层、带文字”的可点击块
      document.querySelectorAll('li, [tabindex], [role="button"], div[data-visualcompletion]').forEach(el => {
        const kids = [...el.children].filter(c => vis(c) && String(c.innerText || '').trim());
        if (kids.length <= 1) push(el);
      });
    }
    return { options: out.slice(0, 14), inputBottom: ir ? Math.round(ir.bottom) : 0 };
  }).catch(() => null);
  return Array.isArray(res?.options) ? res.options : [];
}

async function readCreateButtonState(page) {
  const res = await page.evaluate(() => {
    /*READ_CREATE_STATE*/
    const re = /^(创建公共主页|建立粉絲專頁|create page)$/i;
    const btn = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')].find(el => {
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12) return false;
      return re.test(String(el.innerText || el.getAttribute('aria-label') || el.value || '').replace(/\s+/g, ' ').trim());
    });
    if (!btn) return { found: false, enabled: false };
    return { found: true, enabled: !(btn.disabled === true || btn.getAttribute('aria-disabled') === 'true') };
  }).catch(() => null);
  return res || { found: false, enabled: false };
}

async function waitCreateEnabled(page, timeoutMs = 3500) {
  const end = Date.now() + timeoutMs;
  let last = { found: false, enabled: false };
  while (Date.now() < end) {
    last = await readCreateButtonState(page);
    if (last.enabled) return last;
    await sleep(350);
  }
  return last;
}

async function fillCategoryAndPickOption(page, rawCategories, isChineseUi) {
  const defaults = isChineseUi ? ['数字内容创作者', '创作者', '视频创作者'] : ['Digital creator', 'Creator', 'Video creator'];
  const requested = String(rawCategories || '').split(/[,，、;\n]+/).map(s => s.trim()).filter(Boolean);
  const queries = [...new Set([...requested, ...defaults])].slice(0, 6);
  const catInput = await findCategoryInput(page);
  if (!catInput) return { ok: false, selected: '', reason: '未找到专页类别输入框' };
  const diag = [];
  for (const query of queries) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await catInput.scrollIntoViewIfNeeded().catch(() => {});
        await catInput.click({ timeout: 4000 }).catch(() => {});
        await catInput.fill('').catch(() => {});
        await catInput.type(query, { delay: 45 }).catch(async () => { await catInput.fill(query); });
      } catch {}
      let options = [];
      for (let w = 0; w < 8 && !options.length; w++) { await sleep(450); options = await readCategoryOptions(page); }
      if (!options.length) { diag.push(`「${query}」没有下拉建议`); break; }
      const ranked = rankCategoryOptions(options, query);
      const opt = ranked[Math.min(attempt, ranked.length - 1)];
      // Facebook 的下拉项要真实鼠标事件才会选中（DOM click 经常无效），所以用坐标点击。
      try { await page.mouse.move(opt.cx, opt.cy); await sleep(120); await page.mouse.click(opt.cx, opt.cy); } catch {}
      await sleep(800);
      let st = await readCreateButtonState(page);
      if (!st.enabled) {
        const after = await readCategoryOptions(page);
        const dropdownGone = !after.some(o => o.text === opt.text);
        if (dropdownGone) st = await waitCreateEnabled(page, 2500);
        if (!st.enabled && !dropdownGone) {
          // 键盘兜底：重新聚焦输入框，方向键选第一项再回车
          try { await catInput.click({ timeout: 2000 }).catch(() => {}); await page.keyboard.press('ArrowDown'); await sleep(150); await page.keyboard.press('Enter'); } catch {}
          await sleep(700);
          st = await waitCreateEnabled(page, 2500);
        }
      }
      if (st.enabled) return { ok: true, selected: opt.text, query, attempt };
      diag.push(`「${query}」→选了「${opt.text}」但“创建”按钮仍不可点`);
      if (ranked.length < 2) break;
    }
  }
  return { ok: false, selected: '', reason: '类别没选上：' + (diag.slice(0, 4).join('；') || '下拉没有出现') };
}

async function clickButtonByLabels(page, patterns, { requireEnabled = true } = {}) {
  return page.evaluate(({ patternSources, requireEnabled }) => {
    const regexes = patternSources.map(src => new RegExp(src, 'i'));
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const isDisabled = el => el.disabled === true || el.getAttribute('aria-disabled') === 'true' || el.getAttribute('tabindex') === '-1';
    const buttons = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')]
      .filter(isVis)
      .map(el => ({
        el,
        text: String(el.innerText || el.getAttribute('aria-label') || el.value || '').replace(/\s+/g, ' ').trim(),
        disabled: isDisabled(el),
      }))
      .filter(b => b.text && b.text.length < 80);
    for (const re of regexes) {
      const match = buttons.find(b => re.test(b.text) && (!requireEnabled || !b.disabled));
      if (match) {
        match.el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const rect = match.el.getBoundingClientRect();
        match.el.click();
        return { clicked: true, text: match.text, btnX: Math.round(rect.left + rect.width / 2), btnY: Math.round(rect.top + rect.height / 2) };
      }
    }
    const disabledMatch = buttons.find(b => regexes.some(re => re.test(b.text)) && b.disabled);
    return { clicked: false, disabledText: disabledMatch ? disabledMatch.text : '' };
  }, { patternSources: patterns.map(r => r.source), requireEnabled }).catch(() => ({ clicked: false, disabledText: '' }));
}

async function ensurePageTypeSelected(page) {
  return page.evaluate(() => {
    /*ENSURE_PAGE_TYPE*/
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const checked = [...document.querySelectorAll('input[type="radio"]:checked, [role="radio"][aria-checked="true"]')].find(isVis);
    if (checked) return { ok: true, already: true };
    const candidates = [...document.querySelectorAll('[role="radio"], label, [role="button"], div[tabindex="0"]')].filter(isVis);
    const prefer = candidates.find(el => /(?:^|\n|\s)(?:创作者|創作者|creator)(?:$|\n|\s)/i.test(String(el.innerText || el.getAttribute('aria-label') || '').trim()));
    const target = prefer || candidates.find(el => el.matches('[role="radio"]')) || document.querySelector('input[type="radio"]');
    if (!target) return { ok: false };
    target.scrollIntoView({ block: 'center', behavior: 'instant' });
    target.click();
    return { ok: true, clicked: true };
  }).catch(() => ({ ok: false }));
}

async function uploadWizardImage(page, { filePath, buttonPatterns, inputIndex = 0, label = '图片' }) {
  if (!filePath) return { uploaded: false, skipped: true };
  // 优先尝试点击按钮触发 filechooser
  try {
    const btnFound = await page.evaluate(patternSources => {
      const regexes = patternSources.map(src => new RegExp(src, 'i'));
      const isVis = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 12 || r.height < 12) return false;
        const st = getComputedStyle(el);
        return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
      };
      const buttons = [...document.querySelectorAll('button, [role="button"], label')].filter(isVis);
      for (const el of buttons) {
        const txt = String(el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (txt && txt.length < 80 && regexes.some(re => re.test(txt))) {
          const r = el.getBoundingClientRect();
          return { found: true, text: txt, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
        }
      }
      return { found: false };
    }, buttonPatterns.map(r => r.source)).catch(() => ({ found: false }));

    if (btnFound?.found) {
      const chooserPromise = page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null);
      await page.mouse.click(btnFound.cx, btnFound.cy).catch(async () => {
        await clickButtonByLabels(page, buttonPatterns, { requireEnabled: false });
      });
      const chooser = await chooserPromise;
      if (chooser) {
        await chooser.setFiles(filePath);
        await sleep(3200);
        return { uploaded: true, via: 'filechooser', text: btnFound.text };
      }
    }
  } catch {}

  // 兜底：直接定位页面上对应的 image file input
  try {
    const inputs = page.locator('input[type="file"][accept*="image"], input[type="file"]');
    const count = await inputs.count();
    if (count > 0) {
      const targetIdx = Math.min(inputIndex, count - 1);
      await inputs.nth(targetIdx).setInputFiles(filePath);
      await sleep(3200);
      return { uploaded: true, via: 'file-input', index: targetIdx };
    }
  } catch (e) {
    return { uploaded: false, error: `${label}上传失败：${String(e?.message || e).slice(0, 120)}` };
  }
  return { uploaded: false, error: `未找到${label}上传入口` };
}

async function findNewlyCreatedPageInYourPages(page, pageName, personalId, { exact = false } = {}) {
  try {
    await page.goto(YOUR_PAGES_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(2500);
    const wantedLow = String(pageName || '').trim().toLowerCase();
    const hit = await page.evaluate(({ wanted, personal, exact }) => {
      const links = [...document.querySelectorAll('a[href]')];
      for (const a of links) {
        const href = String(a.href || '');
        const txt = String(a.innerText || a.getAttribute('aria-label') || '').trim();
        const firstLine = txt.split(/\r?\n/)[0].trim();
        if (!txt || (txt.toLowerCase() !== wanted && firstLine.toLowerCase() !== wanted)) continue;
        if (!/facebook\.com\//i.test(href)) continue;
        if (/\/pages\/|\/groups\/|\/friends|\/watch|\/marketplace|\/notifications|\/settings/i.test(href)) continue;
        if (personal && href.includes(personal)) continue;
        return { href, text: firstLine || txt };
      }
      if (exact) return null;
      for (const a of links) {
        const href = String(a.href || '');
        const txt = String(a.innerText || a.getAttribute('aria-label') || '').trim();
        if (!txt || !txt.toLowerCase().includes(wanted)) continue;
        if (!/facebook\.com\/(?:profile\.php\?id=\d+|[A-Za-z0-9.\-_]{3,})/i.test(href)) continue;
        if (/\/pages\/|\/groups\/|\/friends|\/watch|\/marketplace|\/notifications|\/settings/i.test(href)) continue;
        if (personal && href.includes(personal)) continue;
        return { href, text: txt };
      }
      return null;
    }, { wanted: wantedLow, personal: String(personalId || ''), exact: !!exact }).catch(() => null);
    if (!hit?.href) return null;
    const pk = profileKey(hit.href);
    return { url: hit.href, pageId: pk?.id || '', slug: pk?.slug || '', fbName: hit.text || pageName };
  } catch {
    return null;
  }
}

async function createFacebookPageInBrowser({
  page,
  context,
  account,
  task,
  spec = {},
  ensurePersonalIdentity,
  identityCookieId,
  personalIdentityId,
  step = async () => {},
  logger = null,
}) {
  const pageName = String(spec.name || '').trim();
  const category = String(spec.category || '').trim();
  const bio = String(spec.bio || '').trim();
  const avatarFilePath = String(spec.avatarFilePath || '').trim();
  const coverFilePath = String(spec.coverFilePath || '').trim();

  if (!pageName) throw new Error('专页名称不能为空。');

  const personalId = String((await personalIdentityId(context).catch(() => '')) || account?.fbid || '').trim();
  const currentIdentity = String((await identityCookieId(context).catch(() => '')) || '').trim();

  // 1. 建专页必须在个人账号身份下操作，若当前正停在某个专页身份上先切回个人身份
  if (currentIdentity && personalId && currentIdentity !== personalId && typeof ensurePersonalIdentity === 'function') {
    await step(task, page, '正在切回个人账号身份以创建新专页…');
    const sw = await ensurePersonalIdentity(page, context, account, task);
    if (!sw?.verified) {
      throw new Error('未能切回个人账号身份，无法创建新专页（请先在浏览器中切回个人主页）。');
    }
    await sleep(1200);
  }

  // 1.5 防重复：这个账号下已经有同名专页（上次建到一半 / 软件中断）就直接认领，绝不重复创建
  await step(task, page, '先检查这个账号下是否已经有同名专页…');
  try {
    const existing = await findNewlyCreatedPageInYourPages(page, pageName, personalId, { exact: true });
    if (existing) {
      let existingId = existing.pageId || '';
      let existingUrl = existing.url || '';
      if (!existingId && existingUrl) {
        try {
          await page.goto(existingUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
          await sleep(1800);
          const s0 = await readPageSurface(page);
          existingId = extractNumericPageIdFromHtmlOrUrl({ url: s0.url, canonical: s0.canonical, ogUrl: s0.ogUrl, html: s0.htmlHead, personalId });
          existingUrl = canonicalPageUrl({ pageId: existingId, url: s0.url, canonical: s0.canonical }) || existingUrl;
        } catch {}
      }
      if (existingId) {
        return { ok: true, adopted: true, pageId: existingId, actingId: existingId, pageUrl: canonicalPageUrl({ pageId: existingId, url: existingUrl }) || existingUrl, fbName: pageName, categorySelected: '', avatarUploaded: false, coverUploaded: false, wizardStepsCompleted: 0 };
      }
    }
  } catch {}

  // 2. 打开 Facebook 创建专页页面
  await step(task, page, `正在打开 Facebook 建专页页面（目标专页：${pageName}）…`);
  await page.goto(PAGE_CREATION_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(2200);

  let surface = await readPageSurface(page);
  const preBlock = classifyPageCreateFailureText(surface.alerts + '\n' + surface.bodyText, surface.url);
  if (preBlock) {
    return { ok: false, ...preBlock };
  }

  const isChineseUi = /zh|cn|tw|hk/i.test(surface.lang) || /创建公共主页|公共主页名称|建立粉絲專頁|粉絲專頁名稱/.test(surface.bodyText);

  // 3. 填写专页名称
  await step(task, page, `正在填写专页名称：${pageName}`);
  const nameFill = await fillFirstVisibleInput(page, [
    'input[aria-label*="公共主页名称"]',
    'input[aria-label*="粉絲專頁名稱"]',
    'input[aria-label*="专页名称"]',
    'input[aria-label*="Page name" i]',
    'input[placeholder*="公共主页名称"]',
    'input[placeholder*="Page name" i]',
    'form input[type="text"]',
    '[role="main"] input[type="text"]',
  ], pageName);
  if (!nameFill.ok) {
    return { ok: false, code: 'form-not-found', message: '未在 Facebook 建专页页面找到“专页名称”输入框，可能是页面布局变化或账号受限。' };
  }

  // 4. 填写并点选专页类别
  await step(task, page, `正在选择专页类别：${category || (isChineseUi ? '数字创作者' : 'Digital creator')}`);
  const catFill = await fillCategoryAndPickOption(page, category, isChineseUi);
  if (!catFill.ok) {
    return { ok: false, code: 'category-not-selected', message: '未能选中有效的 Facebook 专页类别：' + (catFill.reason || '请检查类别名称') };
  }

  // 5. 填写简介（可选）
  if (bio) {
    await step(task, page, '正在填写专页简介…');
    await fillFirstVisibleInput(page, [
      'textarea[aria-label*="简介"]',
      'textarea[aria-label*="個人簡介"]',
      'textarea[aria-label*="Bio" i]',
      'textarea[placeholder*="简介"]',
      'textarea[placeholder*="Bio" i]',
      'form textarea',
      '[role="main"] textarea',
    ], bio).catch(() => {});
  }

  await sleep(700);
  surface = await readPageSurface(page);
  const preSubmitErr = classifyPageCreateFailureText(surface.alerts + '\n' + surface.bodyText, surface.url);
  if (preSubmitErr) return { ok: false, ...preSubmitErr };

  // 6. 点击「创建公共主页 / Create Page」
  await step(task, page, '正在提交创建 Facebook 专页…');
  await waitCreateEnabled(page, 3000);
  const createBtn = await clickButtonByLabels(page, [
    /^创建公共主页$/,
    /^建立粉絲專頁$/,
    /^create page$/i,
    /创建公共主页|建立粉絲專頁|create page/i,
  ], { requireEnabled: true });
  if (!createBtn.clicked) {
    const reason = createBtn.disabledText
      ? `「${createBtn.disabledText}」按钮当前不可点击，可能是专页名称未通过校验或类别未选中。`
      : '未找到“创建公共主页”按钮，请检查页面状态。';
    return { ok: false, code: 'create-button-unavailable', message: reason };
  }

  // 7. 等待创建结果（最多 25 秒）：检测报错或进入向导第 2 步 / 新专页身份生效
  let createdConfirmed = false;
  let capturedPageId = '';
  let capturedUrl = '';
  const createDeadline = Date.now() + 25000;
  while (Date.now() < createDeadline) {
    await sleep(1200);
    const nowCookie = String((await identityCookieId(context).catch(() => '')) || '').trim();
    surface = await readPageSurface(page);
    const errBlock = classifyPageCreateFailureText(surface.alerts + '\n' + surface.bodyText, surface.url);
    if (errBlock) return { ok: false, ...errBlock };

    const foundId = extractNumericPageIdFromHtmlOrUrl({
      url: surface.url,
      canonical: surface.canonical,
      ogUrl: surface.ogUrl,
      html: surface.htmlHead,
      cookieId: nowCookie,
      personalId,
    });
    if (foundId) {
      capturedPageId = foundId;
      capturedUrl = canonicalPageUrl({ pageId: foundId, url: surface.url, canonical: surface.canonical });
    }

    const onWizardStep2Plus = isWizardStep2Surface(surface);
    if (onWizardStep2Plus || (capturedPageId && nowCookie && nowCookie !== personalId)) {
      createdConfirmed = true;
      break;
    }
  }

  if (!createdConfirmed) {
    const finalCheck = classifyPageCreateFailureText(surface.alerts + '\n' + surface.bodyText, surface.url);
    if (finalCheck) return { ok: false, ...finalCheck };
    // 兜底核对：即使 Facebook 换了全新提示文案，如果“你的公共主页”里已经能看到该专页，也直接认领成功。
    const fallbackFound = await findNewlyCreatedPageInYourPages(page, pageName, personalId, { exact: true });
    if (fallbackFound?.pageId || fallbackFound?.url) {
      createdConfirmed = true;
      if (fallbackFound.pageId) capturedPageId = fallbackFound.pageId;
      if (fallbackFound.url) capturedUrl = canonicalPageUrl({ pageId: capturedPageId, url: fallbackFound.url }) || fallbackFound.url;
    } else {
      return { ok: false, code: 'create-timeout', message: '点击创建专页后 25 秒内未收到 Facebook 建页成功确认，请人工检查该账号窗口。' };
    }
  }

  await step(task, page, '专页主体已创建，正在自动完成头像/封面上传与向导设置…');

  // 8. 逐步走完建页向导：遇到类型选择（商企/创作者）点下一页，遇到头像/封面上传图片，其余 WhatsApp/联系信息/邀请好友自动跳过或下一步，最后点「完成」
  let avatarUploaded = false;
  let coverUploaded = false;
  let wizardStepsCompleted = 0;
  let lastSig = '';
  let lastBtn = null;
  let stalledClicks = 0;
  for (let w = 0; w < 12; w++) {
    await sleep(1400);
    surface = await readPageSurface(page);
    const nowCookie = String((await identityCookieId(context).catch(() => '')) || '').trim();
    const idNow = extractNumericPageIdFromHtmlOrUrl({
      url: surface.url,
      canonical: surface.canonical,
      ogUrl: surface.ogUrl,
      html: surface.htmlHead,
      cookieId: nowCookie,
      personalId,
    });
    if (idNow && !capturedPageId) {
      capturedPageId = idNow;
      capturedUrl = canonicalPageUrl({ pageId: idNow, url: surface.url, canonical: surface.canonical });
    }

    // 检查是否已离开建页向导并进入新建好的专页主页
    if (!/\/pages\/creation/i.test(surface.url) && (capturedPageId || profileKey(surface.url))) {
      break;
    }

    const curSig = surface.url + '|' + String(surface.bodyText || '').replace(/\s+/g, ' ').slice(0, 350);
    if (w > 0 && curSig === lastSig) {
      stalledClicks++;
      if (stalledClicks === 1 && lastBtn && lastBtn.btnX > 0 && lastBtn.btnY > 0 && page.mouse?.click) {
        await step(task, page, `建页向导用鼠标点击「${lastBtn.text || '继续'}」…`);
        await page.mouse.move?.(lastBtn.btnX, lastBtn.btnY).catch(() => {});
        await sleep(120);
        await page.mouse.click(lastBtn.btnX, lastBtn.btnY).catch(() => {});
        continue;
      }
      if (stalledClicks >= 2) break;
    } else {
      stalledClicks = 0;
      lastSig = curSig;
      lastBtn = null;
    }

    const isPageTypeStep = PAGE_TYPE_STEP_RE.test(surface.bodyText);
    if (isPageTypeStep) {
      const sel = await ensurePageTypeSelected(page);
      if (sel?.clicked) await sleep(450);
    }

    const hasAvatarStep = /添加头像|新增大頭貼照|add profile picture|添加封面照片|新增封面相片|add cover photo/i.test(surface.bodyText);
    if (hasAvatarStep) {
      if (avatarFilePath && !avatarUploaded) {
        await step(task, page, '正在上传专页头像…');
        const upA = await uploadWizardImage(page, {
          filePath: avatarFilePath,
          buttonPatterns: [/添加头像|新增大頭貼照|add profile picture|编辑头像|edit profile picture/i],
          inputIndex: 0,
          label: '头像',
        });
        if (upA.uploaded) avatarUploaded = true;
        else logger?.warn?.('建页头像上传跳过', JSON.stringify({ pageName, error: upA.error || '' }));
      }
      if (coverFilePath && !coverUploaded) {
        await step(task, page, '正在上传专页封面图…');
        const upC = await uploadWizardImage(page, {
          filePath: coverFilePath,
          buttonPatterns: [/添加封面照片|新增封面相片|add cover photo|添加封面|upload cover/i],
          inputIndex: 1,
          label: '封面图',
        });
        if (upC.uploaded) coverUploaded = true;
        else logger?.warn?.('建页封面上传跳过', JSON.stringify({ pageName, error: upC.error || '' }));
      }
    }

    // 优先点「完成 / Done / 前往公共主页」
    const doneClick = await clickButtonByLabels(page, [/^完成$/, /^完成设置$/, /^完成設定$/, /^保存并完成$/, /^前往公共主页$/, /^前往粉絲專頁$/, /^查看公共主页$/, /^done$/i, /^finish$/i, /^go to page$/i], { requireEnabled: true });
    if (doneClick.clicked) {
      wizardStepsCompleted++;
      await step(task, page, `建页向导点击「${doneClick.text}」，正在完成创建…`);
      await sleep(2500);
      break;
    }

    // WhatsApp 或邀请好友页优先点「跳过 / Skip」（排除“选择公共主页类型”的面包屑干扰）
    const isSkipPreferred = !isPageTypeStep && !hasAvatarStep && /whatsapp|邀请好友|邀請朋友|invite friends|连接 whatsapp|連結 whatsapp/i.test(surface.bodyText);
    if (isSkipPreferred) {
      const skipClick = await clickButtonByLabels(page, [/^跳过$/, /^略過$/, /^跳过此步$/, /^skip$/i, /^以后再说$/, /^稍后再说$/, /^稍後再說$/, /^暂不绑定$/, /^暫不連結$/, /^not now$/i], { requireEnabled: true });
      if (skipClick.clicked) {
        wizardStepsCompleted++;
        lastBtn = skipClick;
        await step(task, page, `建页向导第 ${wizardStepsCompleted} 步：点击「${skipClick.text}」…`);
        continue;
      }
    }

    // 常规推进：「下一页 / 下一步 / 继续 / Next / Continue / 跳过」
    const nextClick = await clickButtonByLabels(page, [/^下一页$/, /^下一頁$/, /^下一步$/, /^继续$/, /^繼續$/, /^保存并继续$/, /^next$/i, /^continue$/i, /^跳过$/, /^略過$/, /^skip$/i, /^以后再说$/, /^not now$/i], { requireEnabled: true });
    if (nextClick.clicked) {
      wizardStepsCompleted++;
      lastBtn = nextClick;
      await step(task, page, `建页向导第 ${wizardStepsCompleted} 步：点击「${nextClick.text}」…`);
      continue;
    }
    break;
  }

  // 9. 最终提取新专页的真实数字 ID 与规范链接
  await sleep(1500);
  surface = await readPageSurface(page);
  const finalCookie = String((await identityCookieId(context).catch(() => '')) || '').trim();
  const finalId = extractNumericPageIdFromHtmlOrUrl({
    url: surface.url,
    canonical: surface.canonical,
    ogUrl: surface.ogUrl,
    html: surface.htmlHead,
    cookieId: finalCookie,
    personalId,
  }) || capturedPageId;
  if (finalId) capturedPageId = finalId;
  capturedUrl = canonicalPageUrl({ pageId: capturedPageId, url: surface.url, canonical: surface.canonical }) || capturedUrl;

  if (!capturedPageId) {
    await step(task, page, '正在从「你的公共主页」列表核对新专页 ID 与链接…');
    let found = await findNewlyCreatedPageInYourPages(page, pageName, personalId);
    if (!found) {
      await sleep(3000);
      found = await findNewlyCreatedPageInYourPages(page, pageName, personalId);
    }
    if (found) {
      if (found.pageId) capturedPageId = found.pageId;
      if (found.url) capturedUrl = canonicalPageUrl({ pageId: capturedPageId, url: found.url }) || found.url;
      // 如果拿到的是 vanity slug URL，点进专页主页以解析出真实数字 Page ID
      if (!capturedPageId && found.url) {
        try {
          await page.goto(found.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
          await sleep(1800);
          const detailSurface = await readPageSurface(page);
          const resolvedId = extractNumericPageIdFromHtmlOrUrl({
            url: detailSurface.url,
            canonical: detailSurface.canonical,
            ogUrl: detailSurface.ogUrl,
            html: detailSurface.htmlHead,
            cookieId: String((await identityCookieId(context).catch(() => '')) || '').trim(),
            personalId,
          });
          if (resolvedId) capturedPageId = resolvedId;
          capturedUrl = canonicalPageUrl({ pageId: capturedPageId, url: detailSurface.url, canonical: detailSurface.canonical }) || capturedUrl;
        } catch {}
      }
    }
  }

  if (!capturedPageId) {
    return {
      ok: false,
      code: 'page-id-not-captured',
      needsManual: true,
      message: '专页可能已创建，但未能自动提取到数字专页 ID，请到该账号的 Facebook 公共主页列表核对后手动补充。',
    };
  }

  const actingId = /^\d{5,30}$/.test(finalCookie) && finalCookie !== personalId ? finalCookie : capturedPageId;
  const pageUrl = capturedUrl || `https://www.facebook.com/profile.php?id=${capturedPageId}`;

  return {
    ok: true,
    pageId: capturedPageId,
    actingId,
    pageUrl,
    fbName: pageName,
    categorySelected: catFill.selected || category,
    avatarUploaded,
    coverUploaded,
    wizardStepsCompleted,
  };
}

module.exports = {
  PAGE_CREATION_URL,
  YOUR_PAGES_URL,
  classifyPageCreateFailureText,
  isWizardStep2Surface,
  extractNumericPageIdFromHtmlOrUrl,
  canonicalPageUrl,
  createFacebookPageInBrowser,
};
