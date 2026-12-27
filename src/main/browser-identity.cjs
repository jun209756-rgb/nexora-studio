'use strict';

// Identity keys come from profile URLs, never from the user's editable remark.
function profileKey(value) {
  try {
    const u = new URL(String(value), 'https://www.facebook.com/');
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || !(u.hostname === 'facebook.com' || u.hostname.endsWith('.facebook.com'))) return null;
    const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts[0] === 'profile.php' && /^\d+$/.test(u.searchParams.get('id') || '')) return {id:u.searchParams.get('id'), slug:''};
    // Group member headers may link to an identity inside the group.
    if (parts.length === 4 && parts[0] === 'groups' && parts[2] === 'user' && /^\d+$/.test(parts[3])) return {id:parts[3],slug:''};
    if (parts.length === 1 && /^\d+$/.test(parts[0])) return {id:parts[0], slug:''};
    if (parts.length === 3 && ['people','pages'].includes(parts[0]) && /^\d+$/.test(parts[2])) return {id:parts[2], slug:''};
    if (parts.length === 1 && !/^(?:profile\.php|groups|pages|people|watch|reels?|stories|marketplace|friends|notifications|settings|login|help|photo|photos|videos|me|home\.php)$/i.test(parts[0])) return {id:'',slug:parts[0].toLowerCase()};
  } catch {}
  return null;
}
function pageKnownIds(expected) {
  const out = [];
  if (!expected || typeof expected !== 'object') return out;
  const push = v => { const s = String(v || '').trim(); if (/^\d+$/.test(s) && !out.includes(s)) out.push(s); };
  push(expected.id);
  push(expected.actingId);
  const configured = profileKey(expected.url || '');
  if (configured?.id) push(configured.id);
  return out;
}
function profileMatches(link, expected) {
  const actual=profileKey(link), configured=profileKey(expected.url || '');
  if (!actual) return false;
  // A Page can act under a different numeric profile ID than its canonical
  // Page ID (the new Pages experience reports the acting profile in i_user,
  // in profile.php?id=<actingId> URLs, and in group member headers). Accept
  // the stored Page ID, the learned actingId, and the numeric ID configured
  // directly in expected.url (e.g. https://www.facebook.com/profile.php?id=...).
  if (actual.id) return pageKnownIds(expected).includes(actual.id);
  return !!actual.slug && actual.slug === (configured?.slug || expected.slug || '').toLowerCase();
}
// The ONE author check for feed scans and opened-post detail pages. A Page
// is recognised by any of: its stored Page ID, its learned acting profile
// ID, its vanity slug (from the stored Page URL), or its Facebook display
// name (fbName, e.g. what the identity menu shows). The user's own stored
// label (page.name) is never an author alias: it often differs from the
// Facebook name. Feed and detail checks must both call this — never a
// separate inline author comparison — or the two disagree on the same post.
function pageAuthorMatches({authorLinks = [], authorNames = [], canonical = ''} = {}, page = {}) {
  if ((authorLinks || []).some(l => profileMatches(l, page))) return true;
  if (canonical && profileMatches(canonical, page)) return true;
  const display = String(page.fbName || '').trim().toLowerCase();
  if (display) for (const raw of authorNames || []) if (String(raw || '').trim().toLowerCase() === display) return true;
  return false;
}
function groupSlugFromURL(value) {
  try {
    const u = new URL(String(value || ''), 'https://www.facebook.com/');
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || !(u.hostname === 'facebook.com' || u.hostname.endsWith('.facebook.com'))) return '';
    const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts[0] === 'groups' && parts[1] && !/^(?:feed|discover|joins|search|create|notifications|requests|settings|about)$/i.test(parts[1])) {
      return String(parts[1]).trim().toLowerCase();
    }
  } catch {}
  return '';
}
function groupKnownOwners(job = {}, group = null) {
  const out = [];
  const push = v => {
    const s = String(v || '').trim().toLowerCase();
    if (s && s !== '@page' && !out.includes(s)) out.push(s);
  };
  if (job?.target && job.target !== '@page') push(job.target);
  if (Array.isArray(job?.targetAliases)) for (const a of job.targetAliases) push(a);
  if (group && typeof group === 'object') {
    push(group.id);
    push(group.slug);
    push(groupSlugFromURL(group.url));
  }
  return out;
}
function onPublishTarget(value, job, page, group = null) {
  try {
    const u=new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || !(u.hostname === 'facebook.com' || u.hostname.endsWith('.facebook.com'))) return false;
    if (job.target === '@page') return profileMatches(value,page);
    const m = u.pathname.replace(/\/$/,'').match(/^\/groups\/([^/]+)$/i);
    if (!m) return false;
    const owner = decodeURIComponent(m[1]).toLowerCase();
    return groupKnownOwners(job, group).includes(owner);
  } catch { return false; }
}

// V8.1.71: Facebook 有时会把“创建帖子”弹窗放到独立路由 /post/create（地址栏不再带专页/小组信息）。
// 这只是编辑器所在的路由；身份已由 verifyComposer 单独核对，所以不能因为 URL 变了就误判“离开目标位置”。
function isComposerRoute(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || !(u.hostname === 'facebook.com' || u.hostname.endsWith('.facebook.com'))) return false;
    return /^\/(?:post\/create|composer)(?:\/|$)/i.test(u.pathname);
  } catch { return false; }
}
function onPublishTargetOrComposer(value, job, page, group = null) {
  return onPublishTarget(value, job, page, group) || isComposerRoute(value);
}

// Runs in the visible composer only; feed authors and unrelated page links
// must never qualify as the author of the new post.
function scanComposer(el) {
  const box=el.querySelector('[role="textbox"][contenteditable="true"],[data-lexical-editor="true"]');
  const visible=n=>!!(n.getBoundingClientRect().width && n.getBoundingClientRect().height);
  const before=n=>(!box || !!(n.compareDocumentPosition(box)&Node.DOCUMENT_POSITION_FOLLOWING)) && !n.contains(box) && visible(n);
  const links=[...el.querySelectorAll('a[href]')].filter(before);
  const names=[...el.querySelectorAll('a[href],button,[role="button"],strong,h2,h3,span')].filter(before)
    .filter(n=>!n.children.length || n.matches('a,button,strong,h2,h3')).map(n=>n.innerText || n.getAttribute('aria-label') || '').map(n=>n.trim()).filter(n=>n && n.length<180);
  return {menuOpen:[...el.querySelectorAll('[role="menu"],[role="listbox"]')].some(visible),authorLinks:links.map(n=>n.href),authorNames:[...new Set(names)]};
}
module.exports={profileKey,pageKnownIds,profileMatches,pageAuthorMatches,groupSlugFromURL,groupKnownOwners,onPublishTarget,isComposerRoute,onPublishTargetOrComposer,scanComposer};
