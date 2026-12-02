// Pure binding / identity helpers shared by the scheduling modal, the pool
// view and the account cards. No React, no I/O: every derivation that used
// to be an inline `===` filter lives here, so a malformed reference can be
// reasoned about (and tested) in one place.
//
// Why the normalisation matters: bindings are `{page, account}` rows and
// pages carry numeric-string IDs. A row whose page/account differs only by
// type (number 111 vs string '111') or stray whitespace used to fail the
// strict `b.page === pageId` check and silently vanish from the modal —
// the exact "page shows no bound accounts" symptom — while the group pool
// (a different table) kept working. The store still validates references
// strictly on write; this resolver only makes the *read* side tolerant, so
// a stray row is shown instead of silently dropped.
export function sameId(a, b) {
  const left = a === null || a === undefined ? '' : String(a).trim();
  const right = b === null || b === undefined ? '' : String(b).trim();
  return left !== '' && left === right;
}

function dedupeById(rows) {
  const seen = new Set();
  return rows.filter(row => {
    const key = String(row?.id ?? '').trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Accounts bound to a page, in binding order (first bound = first tried at
// publish time, the rest are fallbacks). Dangling references (an account
// that no longer exists) are dropped, never crash the list.
export function resolveBoundAccounts(pageId, bindings, accounts) {
  if (!pageId || !Array.isArray(bindings) || !Array.isArray(accounts)) return [];
  const byId = new Map(accounts.map(a => [String(a?.id ?? '').trim(), a]));
  const found = [];
  for (const b of bindings) {
    if (!b || !sameId(b.page, pageId)) continue;
    const account = byId.get(String(b.account ?? '').trim());
    if (account) found.push(account);
  }
  return dedupeById(found);
}

// Pages an account is bound to, in binding order.
export function resolveBoundPages(accountId, bindings, pages) {
  if (!accountId || !Array.isArray(bindings) || !Array.isArray(pages)) return [];
  const byId = new Map(pages.map(p => [String(p?.id ?? '').trim(), p]));
  const found = [];
  for (const b of bindings) {
    if (!b || !sameId(b.account, accountId)) continue;
    const page = byId.get(String(b.page ?? '').trim());
    if (page) found.push(page);
  }
  return dedupeById(found);
}

// Is the account's browser currently acting as this Page? The acting
// profile ID can differ from the canonical Page ID (new Pages experience
// reports the acting profile in i_user), so a learned actingId counts too.
// Never guess from the stored name: only the verified currentIdentity.
export function isCurrentPageIdentity(account, page) {
  const current = account?.currentIdentity;
  if (!current || current.type !== 'page' || !page) return false;
  if (sameId(current.id, page.id) || sameId(current.pageId, page.id)) return true;
  if (page.actingId && sameId(current.id, page.actingId)) return true;
  return false;
}

// Resolve the avatar entity for an item in account.availableIdentities.
export function identityOptionAvatarEntity(identity, account, pages = []) {
  if (!identity) return account || {name: ''};
  if (account?.fbid && sameId(identity.id, account.fbid)) {
    return {
      name: identity.name || account.name,
      avatarMedia: account.avatarMedia || identity.avatarMedia || '',
      avatar: account.avatar || identity.avatar || '',
    };
  }
  const page = Array.isArray(pages)
    ? pages.find(p => sameId(p?.id, identity.pageId) || sameId(p?.id, identity.id) || (p?.actingId && sameId(p.actingId, identity.id)))
    : null;
  if (page) {
    return {
      name: page.name || identity.name,
      avatarMedia: page.avatarMedia || identity.avatarMedia || '',
      avatar: page.avatar || identity.avatar || '',
    };
  }
  return {
    name: identity.name || '',
    avatarMedia: identity.avatarMedia || '',
    avatar: identity.avatar || '',
  };
}

// Resolve the avatar entity shown on the account card (and scheduling rows):
// when switched to a Page or other Facebook profile, show that active
// identity's avatar; when on personal or not yet switched, show the personal
// account's avatar.
export function activeIdentityAvatarEntity(account, pages = []) {
  if (!account) return {name: ''};
  const current = account.currentIdentity;
  if (!current || current.type === 'personal' || (account.fbid && sameId(current.id, account.fbid))) {
    return account;
  }
  const page = Array.isArray(pages)
    ? pages.find(p => sameId(p?.id, current.pageId) || sameId(p?.id, current.id) || (p?.actingId && sameId(p.actingId, current.id)))
    : null;
  const avail = Array.isArray(account.availableIdentities)
    ? account.availableIdentities.find(x => (current.id && sameId(x?.id, current.id)) || (current.name && x?.name === current.name))
    : null;
  const avatarMedia = page?.avatarMedia || current.avatarMedia || avail?.avatarMedia || '';
  const avatar = page?.avatar || current.avatar || avail?.avatar || '';
  return {
    name: page?.name || current.name || account.name,
    avatarMedia,
    avatar,
  };
}

// V8.1.5: group search for the scheduling modal. Matches a literal,
// case-insensitive substring against the group's name, ID, note (tag)
// and link. Chinese, Latin and Cyrillic are matched literally —
// toLowerCase() folds case for Latin and Cyrillic alike; no
// transliteration is done, so 'Свети' only matches Cyrillic text and
// 'Sveti' only matches Latin text. An empty query matches everything.
export function matchGroup(group, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return true;
  const haystack = [group?.name, group?.id, group?.tag, group?.url]
    .filter(v => v != null && String(v) !== '')
    .join(' ').toLowerCase();
  return haystack.includes(q);
}

// Posting-position status for one (post, page, target). The never-repost
// rule itself lives in domain.cjs (tuple); this is display only, but the
// modal also uses it to disable a position, so a malformed-but-matching
// row can never be re-scheduled from the UI either.
export function positionStatus(postId, pageId, targetId, jobs, records) {
  const list = Array.isArray(jobs) ? jobs : [];
  const history = Array.isArray(records) ? records : [];
  const record = history.find(r => r?.post === postId && sameId(r.page, pageId) && sameId(r.target, targetId));
  if (record) return {kind: 'published', record};
  const live = list
    .filter(j => j?.post === postId && sameId(j.page, pageId) && sameId(j.target, targetId) && j.status !== 'canceled')
    .sort((a, b) => new Date(b.time || 0) - new Date(a.time || 0));
  const job = live[0];
  if (!job) {
    // V8.1.24: 同一帖文同一发布位置只发一次 —— 其他专页已发布/已排到这个小组或专页主页时也占位。
    if (targetId) {
      const otherRecord = history.find(r => r?.post === postId && sameId(r.target, targetId));
      if (otherRecord) return {kind: 'published', record: otherRecord, otherPage: true};
      const otherJob = list.find(j => j?.post === postId && sameId(j.target, targetId) && j.status !== 'canceled');
      if (otherJob) return {kind: otherJob.status === 'posted' ? 'published' : 'scheduled', job: otherJob, otherPage: true};
    }
    return {kind: 'free'};
  }
  if (job.status === 'posted') return {kind: 'published', job};
  if (job.status === 'queued' || job.status === 'paused') return {kind: 'scheduled', job};
  if (job.status === 'armed' || job.status === 'running') return {kind: 'running', job};
  if (job.status === 'awaiting_review' || job.status === 'needs_review') return {kind: 'review', job};
  if (job.status === 'failed') return {kind: 'failed', job};
  return {kind: 'scheduled', job};
}
