'use strict';

// V8.1.56 / V8.1.58: Facebook Cookie 多格式解析与安全校验（纯函数，无 Electron 依赖）。
// 支持：
// 1. Base64 编码的 Cookie 串（解码后支持 JSON 数组、分号/换行分隔 JSON 对象 {...};{...}、Netscape 或 c_user=...; xs=...;）
// 2. Cookie-Editor / EditThisCookie / J2TEAM JSON 数组与 Playwright storageState 对象
// 3. 分号或换行分隔的多个 JSON 对象（{...};{...};{...} / NDJSON）
// 4. Netscape cookies.txt
// 5. 原始 Cookie 请求头字符串（c_user=...; xs=...;）
// 只允许写入官方 facebook.com 域名 Cookie，绝不向第三方域名注入，且绝不记录明文 Cookie 值。

const MAX_COOKIE_INPUT_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_COOKIE_COUNT = 300;
const FB_USER_ID_RE = /^\d{5,30}$/;

function isOfficialFacebookCookieDomain(rawDomain) {
  const clean = String(rawDomain || '').trim().toLowerCase().replace(/^\.+/, '');
  if (!clean) return false;
  return clean === 'facebook.com' || clean.endsWith('.facebook.com');
}

function normalizeCookieDomain(rawDomain) {
  const trimmed = String(rawDomain || '').trim().toLowerCase();
  if (!trimmed) return '.facebook.com';
  const bare = trimmed.replace(/^\.+/, '');
  if (!isOfficialFacebookCookieDomain(bare)) return '';
  if (bare === 'facebook.com') return '.facebook.com';
  return trimmed.startsWith('.') ? trimmed : bare;
}

function normalizeSameSite(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  if (lower === 'none' || lower === 'no_restriction' || lower === 'norestriction') return 'None';
  if (lower === 'strict') return 'Strict';
  return 'Lax';
}

function normalizeExpires(raw, nowSec = Math.floor(Date.now() / 1000)) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  let num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  // 部分插件导出毫秒级时间戳，转换为 Playwright 要求的秒级时间戳
  if (num > 1e11) num = Math.floor(num / 1000);
  else num = Math.floor(num);
  // 明显已过期（早于当前时间 60 秒以上）的 Cookie 跳过
  if (num < nowSec - 60) return 'EXPIRED';
  return num;
}

function hasControlChars(str) {
  return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(String(str || ''));
}

function sanitizeCookieEntry(entry, { nowSec = Math.floor(Date.now() / 1000), stats } = {}) {
  if (!entry || typeof entry !== 'object') return null;
  const name = String(entry.name || '').trim();
  const value = entry.value === undefined || entry.value === null ? '' : String(entry.value);
  if (!name || name.length > 256 || value.length > 16384 || hasControlChars(name) || hasControlChars(value)) {
    return null;
  }
  const rawDomain = entry.domain || entry.host || '.facebook.com';
  const domain = normalizeCookieDomain(rawDomain);
  if (!domain) {
    if (stats) stats.skippedNonFacebook++;
    return null;
  }
  const rawExp = entry.expirationDate !== undefined ? entry.expirationDate : entry.expires;
  const exp = entry.session === true ? undefined : normalizeExpires(rawExp, nowSec);
  if (exp === 'EXPIRED') {
    if (stats) stats.skippedExpired++;
    return null;
  }
  const sameSite = normalizeSameSite(entry.sameSite);
  const pathVal = String(entry.path || '/').trim() || '/';
  const secure = sameSite === 'None' ? true : (entry.secure !== false);
  const httpOnly = entry.httpOnly === true;
  const normalized = {
    name,
    value,
    domain,
    path: pathVal.startsWith('/') ? pathVal : '/' + pathVal,
    httpOnly,
    secure,
    sameSite,
  };
  if (exp !== undefined) normalized.expires = exp;
  return normalized;
}

// V8.1.58: 解析分号 / 换行 / 逗号分隔的多个 JSON Cookie 对象：{...};{...};{...}
function extractJsonObjectSequence(text) {
  const objects = [];
  let i = 0;
  const len = text.length;
  while (i < len) {
    while (i < len && /[\s;,]+/.test(text[i])) i++;
    if (i >= len) break;
    if (text[i] !== '{') return null;
    const start = i;
    let depth = 0;
    let inString = false;
    let escaped = false;
    while (i < len) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else {
        if (ch === '"') inString = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
      }
      i++;
    }
    if (depth !== 0) return null;
    const slice = text.slice(start, i);
    try {
      const parsed = JSON.parse(slice);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        objects.push(parsed);
      } else {
        return null;
      }
    } catch {
      return null;
    }
    if (objects.length > MAX_COOKIE_COUNT * 4) break;
  }
  return objects.length ? objects : null;
}

// V8.1.58: 自动识别并解码 Base64 / Base64URL 包装的 Cookie 文本（支持可选 base64: 前缀及最多 2 层编码）
function tryDecodeBase64CookiePayload(raw) {
  const cleaned = String(raw || '').replace(/^base64\s*:\s*/i, '').replace(/\s+/g, '');
  if (cleaned.length < 24 || cleaned.length > MAX_COOKIE_INPUT_BYTES) return '';
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(cleaned)) return '';
  // 若本身明显是 c_user=...; xs=...; 形式而非 Base64，则跳过
  if (cleaned.includes(';') || cleaned.includes('{') || cleaned.includes('[')) return '';
  let b64 = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  const rem = b64.length % 4;
  if (rem === 1) return '';
  if (rem > 0) b64 += '='.repeat(4 - rem);
  try {
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length || buf.length > MAX_COOKIE_INPUT_BYTES) return '';
    const decoded = buf.toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!decoded) return '';
    // 解码结果必须是可读文本（不能含 NUL 或大比例替换字符）
    if (decoded.includes('\u0000') || decoded.includes('\uFFFD')) return '';
    const looksLikeCookieText =
      decoded.startsWith('[')
      || decoded.startsWith('{')
      || decoded.includes('\t')
      || /(?:^|[;\s])(?:c_user|xs|datr|sb|fr)=/i.test(decoded)
      || /"domain"\s*:|"name"\s*:/i.test(decoded);
    return looksLikeCookieText ? decoded : '';
  } catch {
    return '';
  }
}

function parseNetscapeCookies(text) {
  const rawEntries = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let body = trimmed;
    let httpOnly = false;
    if (body.startsWith('#HttpOnly_')) {
      httpOnly = true;
      body = body.slice('#HttpOnly_'.length);
    } else if (body.startsWith('#')) {
      continue;
    }
    const cols = body.split('\t');
    if (cols.length < 7) continue;
    const [domain, _includeSub, pathVal, secureStr, expStr, name, ...rest] = cols;
    const value = rest.join('\t');
    rawEntries.push({
      domain,
      path: pathVal || '/',
      secure: String(secureStr || '').toUpperCase() === 'TRUE',
      httpOnly,
      expires: Number(expStr) || undefined,
      name,
      value,
      sameSite: 'None',
    });
  }
  return rawEntries;
}

function parseHeaderCookieString(text) {
  const rawEntries = [];
  const flat = text.replace(/^cookie\s*:\s*/i, '').replace(/[\r\n]+/g, '; ');
  for (const seg of flat.split(';')) {
    const piece = seg.trim();
    if (!piece) continue;
    const eq = piece.indexOf('=');
    if (eq <= 0) continue;
    const name = piece.slice(0, eq).trim();
    const value = piece.slice(eq + 1).trim();
    if (!name || !value) continue;
    const lower = name.toLowerCase();
    // 跳过 Set-Cookie 属性字段而非真实 Cookie 名
    if (['path', 'domain', 'expires', 'max-age', 'samesite', 'secure', 'httponly', 'priority'].includes(lower)) continue;
    rawEntries.push({
      name,
      value,
      domain: '.facebook.com',
      path: '/',
      secure: true,
      httpOnly: ['xs', 'datr', 'sb', 'fr', 'oo', 'dbln'].includes(lower),
      sameSite: 'None',
    });
  }
  return rawEntries;
}

function parseFacebookCookies(rawText, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  let raw = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!raw) throw new Error('请粘贴导出的 Facebook Cookie（支持 Base64 / JSON / 分号 JSON / Netscape / Cookie 字符串），或选择导出的文件。');
  if (Buffer.byteLength(raw, 'utf8') > MAX_COOKIE_INPUT_BYTES) {
    throw new Error('Cookie 内容过大（超过 2 MB），请仅导出 facebook.com 域名的 Cookie。');
  }

  // 支持单层或双层 Base64 编码的 Cookie 串（如多账号工具导出的 eyJ...==）
  let base64Wrapped = false;
  for (let depth = 0; depth < 2; depth++) {
    const decoded = tryDecodeBase64CookiePayload(raw);
    if (!decoded) break;
    raw = decoded;
    base64Wrapped = true;
  }

  let format = '';
  let rawList = [];

  if (raw.startsWith('[') || raw.startsWith('{')) {
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    if (Array.isArray(parsed)) {
      format = base64Wrapped ? 'base64-json-array' : 'json-array';
      rawList = parsed;
    } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.cookies)) {
      format = base64Wrapped ? 'base64-json-storage' : 'json-storage';
      rawList = parsed.cookies;
    } else if (parsed && typeof parsed === 'object' && typeof parsed.name === 'string') {
      format = base64Wrapped ? 'base64-json-single' : 'json-single';
      rawList = [parsed];
    } else {
      // 尝试解析分号/换行分隔的多个 JSON Cookie 对象：{...};{...};{...}
      const seq = extractJsonObjectSequence(raw);
      if (seq && seq.length) {
        format = base64Wrapped ? 'base64-json-sequence' : 'json-sequence';
        rawList = seq;
      } else {
        throw new Error('JSON 格式解析失败：请确认完整复制了导出的 Cookie 内容（支持 JSON 数组、{...};{...} 或 Base64 编码）。');
      }
    }
  } else if (raw.includes('\t') && (raw.includes('facebook.com') || raw.includes('# Netscape') || raw.includes('#HttpOnly_'))) {
    format = base64Wrapped ? 'base64-netscape' : 'netscape';
    rawList = parseNetscapeCookies(raw);
  } else if (raw.includes('=')) {
    format = base64Wrapped ? 'base64-header-string' : 'header-string';
    rawList = parseHeaderCookieString(raw);
  } else {
    throw new Error('未识别到有效的 Cookie 格式，请粘贴 Base64 Cookie、JSON 数组、{...};{...}、Netscape cookies.txt 或 c_user=...; xs=...; 字符串。');
  }

  const stats = { skippedNonFacebook: 0, skippedExpired: 0 };
  const dedup = new Map();
  for (const item of rawList) {
    const clean = sanitizeCookieEntry(item, { nowSec, stats });
    if (!clean) continue;
    const key = `${clean.domain.toLowerCase()}|${clean.path}|${clean.name}`;
    dedup.set(key, clean);
    if (dedup.size >= MAX_COOKIE_COUNT) break;
  }

  const cookies = [...dedup.values()];
  if (!cookies.length) {
    throw new Error('未在粘贴内容中找到任何有效的 facebook.com Cookie（可能已全部过期或属于其他网站）。');
  }

  const cUserCookie = cookies.find(c => c.name === 'c_user' && FB_USER_ID_RE.test(String(c.value || '').trim()));
  const xsCookie = cookies.find(c => c.name === 'xs' && String(c.value || '').trim().length >= 8);

  if (!cUserCookie || !xsCookie) {
    const missing = [];
    if (!cUserCookie) missing.push('c_user（账号 ID）');
    if (!xsCookie) missing.push('xs（登录会话令牌，HttpOnly）');
    throw new Error(`缺少 Facebook 关键登录 Cookie：${missing.join('、')}。请确认在已登录的 facebook.com 页面上导出了包含 HttpOnly 令牌的完整 Cookie。`);
  }

  return {
    cookies,
    format,
    cUser: String(cUserCookie.value).trim(),
    hasXs: true,
    totalParsed: cookies.length,
    skippedNonFacebook: stats.skippedNonFacebook,
    skippedExpired: stats.skippedExpired,
  };
}

module.exports = {
  parseFacebookCookies,
  tryDecodeBase64CookiePayload,
  extractJsonObjectSequence,
  isOfficialFacebookCookieDomain,
  normalizeCookieDomain,
  normalizeSameSite,
  MAX_COOKIE_INPUT_BYTES,
  MAX_COOKIE_COUNT,
};
