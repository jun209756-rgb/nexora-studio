'use strict';

const fs = require('node:fs');
const path = require('node:path');

// V8.1.56: 缓存目录定位与安全孤立缓存清理。
// 严格保护原则：
// 1. 帖文与素材缓存（<dataDir>/media）：深度扫描工作区除 media 索引和 logs 以外的全部现存数据
//    （帖文库、排帖队列、发布记录、养号帖文与队列、专页/小组/账号头像、背景图库等），
//    任何仍在被引用的 64 位 SHA-256 哈希素材绝不删除；仅清理“已删除帖文/素材”留下的孤立文件。
// 2. 账号浏览器缓存（<dataDir>/profiles）：按现存 state.accounts 计算每个账号的隔离目录名
//    （account-<32hex>），现存账号目录绝对受保护不触碰；仅清理“已删除账号”残留的孤立浏览器目录。
// 3. 永不跟随符号链接，永不删除无法识别的非软件缓存文件或目录。

const SHA256_RE = /^[a-f0-9]{64}$/;
const MEDIA_FILE_RE = /^([a-f0-9]{64})\.([a-z0-9]{1,8})$/i;
const MEDIA_TMP_RE = /^[a-f0-9]{64}\.[a-z0-9]{1,8}\.[a-z0-9-]+\.tmp$/i;
const ACCOUNT_PROFILE_DIR_RE = /^account-[a-f0-9]{32}$/i;
const CHROME_STAGING_DIR_RE = /^\.chrome-(?:import|backup)-[a-f0-9-]+$/i;
const DEFAULT_TEMP_GRACE_MS = 10 * 60 * 1000;

function collectActiveMediaIds(state) {
  const active = new Set();
  if (!state || typeof state !== 'object') return active;
  const seen = new Set();
  function walk(val, depth) {
    if (depth > 16 || val === null || val === undefined) return;
    if (typeof val === 'string') {
      const s = val.trim();
      if (s.length === 64 && SHA256_RE.test(s)) active.add(s);
      return;
    }
    if (typeof val !== 'object') return;
    if (seen.has(val)) return;
    seen.add(val);
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) walk(val[i], depth + 1);
      return;
    }
    for (const key of Object.keys(val)) {
      walk(val[key], depth + 1);
    }
  }
  for (const topKey of Object.keys(state)) {
    // 跳过 media 索引自身与 logs，其余全部工作区现存实体（posts / jobs / records / pages / groups / accounts / backgrounds / nurture / reports 等）全部纳入保护扫描。
    if (topKey === 'media' || topKey === 'logs') continue;
    walk(state[topKey], 0);
  }
  return active;
}

function collectActiveProfileDirNames(dataDir, state, profilePathFn) {
  const active = new Set();
  if (!state || !Array.isArray(state.accounts) || typeof profilePathFn !== 'function') return active;
  for (const acc of state.accounts) {
    if (!acc || typeof acc.id !== 'string' || !acc.id) continue;
    try {
      const full = profilePathFn(dataDir, acc.id);
      const base = path.basename(full).toLowerCase();
      if (ACCOUNT_PROFILE_DIR_RE.test(base)) active.add(base);
    } catch {}
  }
  return active;
}

function isStrictChildPath(parentDir, childPath) {
  const parent = path.resolve(parentDir);
  const child = path.resolve(childPath);
  const rel = path.relative(parent, child);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

function dirDiskUsage(targetDir, maxDepth = 30) {
  let bytes = 0;
  let files = 0;
  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      let lst;
      try { lst = fs.lstatSync(full); } catch { continue; }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(full, depth + 1);
      } else if (lst.isFile()) {
        files += 1;
        bytes += Number(lst.size) || 0;
      }
    }
  }
  walk(targetDir, 0);
  return { bytes, files };
}

function scanCache({
  dataDir,
  state,
  profilePathFn,
  nowMs = Date.now(),
  tempGraceMs = DEFAULT_TEMP_GRACE_MS,
} = {}) {
  const root = path.resolve(String(dataDir || ''));
  const mediaDir = path.join(root, 'media');
  const profilesDir = path.join(root, 'profiles');
  const activeMediaIds = collectActiveMediaIds(state);
  const activeProfileDirs = collectActiveProfileDirNames(root, state, profilePathFn);

  // 1. 扫描帖文与素材缓存目录 (<dataDir>/media)
  const mediaExists = fs.existsSync(mediaDir) && (() => { try { return fs.lstatSync(mediaDir).isDirectory(); } catch { return false; } })();
  const media = {
    path: mediaDir,
    exists: mediaExists,
    totalFiles: 0,
    totalBytes: 0,
    activeFiles: 0,
    activeBytes: 0,
    orphanFiles: 0,
    orphanBytes: 0,
    orphanIndexEntries: 0,
    otherFiles: 0,
    otherBytes: 0,
    orphanNames: [],
  };
  if (mediaExists) {
    let entries = [];
    try { entries = fs.readdirSync(mediaDir, { withFileTypes: true }); } catch {}
    for (const entry of entries) {
      const full = path.join(mediaDir, entry.name);
      let lst;
      try { lst = fs.lstatSync(full); } catch { continue; }
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      const size = Number(lst.size) || 0;
      media.totalFiles += 1;
      media.totalBytes += size;
      const m = entry.name.match(MEDIA_FILE_RE);
      if (m) {
        const hashId = m[1].toLowerCase();
        if (activeMediaIds.has(hashId)) {
          media.activeFiles += 1;
          media.activeBytes += size;
        } else {
          media.orphanFiles += 1;
          media.orphanBytes += size;
          if (media.orphanNames.length < 200) media.orphanNames.push(entry.name);
        }
      } else if (MEDIA_TMP_RE.test(entry.name) && (nowMs - (lst.mtimeMs || 0) >= tempGraceMs)) {
        media.orphanFiles += 1;
        media.orphanBytes += size;
        if (media.orphanNames.length < 200) media.orphanNames.push(entry.name);
      } else {
        media.otherFiles += 1;
        media.otherBytes += size;
      }
    }
  }
  if (Array.isArray(state?.media)) {
    for (const row of state.media) {
      if (row && typeof row.id === 'string' && SHA256_RE.test(row.id) && !activeMediaIds.has(row.id)) {
        media.orphanIndexEntries += 1;
      }
    }
  }

  // 2. 扫描账号浏览器缓存目录 (<dataDir>/profiles)
  const profilesExists = fs.existsSync(profilesDir) && (() => { try { return fs.lstatSync(profilesDir).isDirectory(); } catch { return false; } })();
  const profiles = {
    path: profilesDir,
    exists: profilesExists,
    activeAccounts: Array.isArray(state?.accounts) ? state.accounts.length : 0,
    totalDirs: 0,
    totalBytes: 0,
    activeDirs: 0,
    activeBytes: 0,
    orphanDirs: 0,
    orphanBytes: 0,
    otherDirs: 0,
    otherBytes: 0,
    orphanItems: [],
  };
  if (profilesExists) {
    let entries = [];
    try { entries = fs.readdirSync(profilesDir, { withFileTypes: true }); } catch {}
    for (const entry of entries) {
      const full = path.join(profilesDir, entry.name);
      let lst;
      try { lst = fs.lstatSync(full); } catch { continue; }
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      const usage = dirDiskUsage(full);
      profiles.totalDirs += 1;
      profiles.totalBytes += usage.bytes;
      const lower = entry.name.toLowerCase();
      if (ACCOUNT_PROFILE_DIR_RE.test(lower)) {
        if (activeProfileDirs.has(lower)) {
          profiles.activeDirs += 1;
          profiles.activeBytes += usage.bytes;
        } else {
          profiles.orphanDirs += 1;
          profiles.orphanBytes += usage.bytes;
          profiles.orphanItems.push({
            name: entry.name,
            bytes: usage.bytes,
            files: usage.files,
            kind: 'deleted-account',
            mtime: lst.mtime ? lst.mtime.toISOString() : '',
          });
        }
      } else if (CHROME_STAGING_DIR_RE.test(lower) && (nowMs - (lst.mtimeMs || 0) >= tempGraceMs)) {
        profiles.orphanDirs += 1;
        profiles.orphanBytes += usage.bytes;
        profiles.orphanItems.push({
          name: entry.name,
          bytes: usage.bytes,
          files: usage.files,
          kind: 'temp-staging',
          mtime: lst.mtime ? lst.mtime.toISOString() : '',
        });
      } else {
        profiles.otherDirs += 1;
        profiles.otherBytes += usage.bytes;
      }
    }
  }
  profiles.orphanItems.sort((a, b) => b.bytes - a.bytes);

  return {
    scannedAt: new Date(nowMs).toISOString(),
    dataDir: root,
    media,
    profiles,
    totals: {
      totalBytes: media.totalBytes + profiles.totalBytes,
      activeBytes: media.activeBytes + profiles.activeBytes,
      reclaimableBytes: media.orphanBytes + profiles.orphanBytes,
      reclaimableCount: media.orphanFiles + profiles.orphanDirs,
    },
  };
}

function cleanOrphanedCache({
  dataDir,
  store,
  profilePathFn,
  scope = 'all',
  isMediaBusy = () => false,
  isBrowserBusy = () => false,
  nowMs = Date.now(),
  tempGraceMs = DEFAULT_TEMP_GRACE_MS,
} = {}) {
  const cleanScope = ['all', 'media', 'profiles'].includes(scope) ? scope : 'all';
  const doMedia = cleanScope === 'all' || cleanScope === 'media';
  const doProfiles = cleanScope === 'all' || cleanScope === 'profiles';

  if (doMedia && isMediaBusy()) {
    throw new Error('当前有素材同步、合成图或备份任务正在运行，请等待结束后再清理帖文缓存。');
  }
  if (doProfiles && isBrowserBusy()) {
    throw new Error('当前有浏览器任务正在运行或排队，请等待结束或暂停后再清理已删除账号的浏览器缓存。');
  }

  const root = path.resolve(String(dataDir || ''));
  const mediaDir = path.join(root, 'media');
  const profilesDir = path.join(root, 'profiles');
  const freshState = store.read();
  const activeMediaIds = collectActiveMediaIds(freshState);
  const activeProfileDirs = collectActiveProfileDirNames(root, freshState, profilePathFn);

  let mediaRemovedFiles = 0;
  let mediaRemovedIndexRows = 0;
  let mediaFreedBytes = 0;
  let profilesRemovedDirs = 0;
  let profilesFreedBytes = 0;
  const skipped = [];

  // 1. 仅清理已删除帖文/实体留下的孤立素材文件
  if (doMedia) {
    const failedFileIds = new Set();
    if (fs.existsSync(mediaDir)) {
      let entries = [];
      try { entries = fs.readdirSync(mediaDir, { withFileTypes: true }); } catch {}
      for (const entry of entries) {
        const full = path.join(mediaDir, entry.name);
        if (!isStrictChildPath(mediaDir, full)) continue;
        let lst;
        try { lst = fs.lstatSync(full); } catch { continue; }
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        const m = entry.name.match(MEDIA_FILE_RE);
        const isOrphanMedia = Boolean(m && !activeMediaIds.has(m[1].toLowerCase()));
        const isStaleTmp = !m && MEDIA_TMP_RE.test(entry.name) && (nowMs - (lst.mtimeMs || 0) >= tempGraceMs);
        if (!isOrphanMedia && !isStaleTmp) continue;
        try {
          fs.unlinkSync(full);
          mediaRemovedFiles += 1;
          mediaFreedBytes += Number(lst.size) || 0;
        } catch (err) {
          if (m) failedFileIds.add(m[1].toLowerCase());
          skipped.push({ kind: 'media', name: entry.name, reason: String(err?.message || err).slice(0, 160) });
        }
      }
    }

    // 同步清理数据库 media 索引中的孤立记录（事务内再次重新计算现存引用，双重防止误删）
    const candidateOrphanIndex = (freshState.media || []).some(row => row && SHA256_RE.test(String(row.id || '')) && !activeMediaIds.has(row.id) && !failedFileIds.has(row.id));
    if (candidateOrphanIndex) {
      store.update('清理已删除帖文的孤立素材缓存索引', s => {
        const liveIds = collectActiveMediaIds(s);
        const beforeLen = Array.isArray(s.media) ? s.media.length : 0;
        s.media = (s.media || []).filter(row => {
          const id = String(row?.id || '');
          if (!SHA256_RE.test(id)) return true;
          if (liveIds.has(id) || failedFileIds.has(id)) return true;
          // 仅在磁盘文件已不存在时移除索引
          const fileName = String(row?.file || '');
          if (fileName && fs.existsSync(path.join(mediaDir, fileName))) return true;
          return false;
        });
        mediaRemovedIndexRows = Math.max(0, beforeLen - s.media.length);
      });
    }
  }

  // 2. 仅清理已删除账号留下的孤立浏览器目录
  if (doProfiles && fs.existsSync(profilesDir)) {
    let entries = [];
    try { entries = fs.readdirSync(profilesDir, { withFileTypes: true }); } catch {}
    for (const entry of entries) {
      const full = path.join(profilesDir, entry.name);
      if (!isStrictChildPath(profilesDir, full)) continue;
      let lst;
      try { lst = fs.lstatSync(full); } catch { continue; }
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      const isOrphanAccountDir = ACCOUNT_PROFILE_DIR_RE.test(lower) && !activeProfileDirs.has(lower);
      const isStaleStagingDir = CHROME_STAGING_DIR_RE.test(lower) && (nowMs - (lst.mtimeMs || 0) >= tempGraceMs);
      if (!isOrphanAccountDir && !isStaleStagingDir) continue;
      const usage = dirDiskUsage(full);
      try {
        fs.rmSync(full, { recursive: true, force: true });
        profilesRemovedDirs += 1;
        profilesFreedBytes += usage.bytes;
      } catch (err) {
        skipped.push({ kind: 'profile', name: entry.name, reason: String(err?.message || err).slice(0, 160) });
      }
    }
  }

  const after = scanCache({
    dataDir: root,
    state: store.read(),
    profilePathFn,
    nowMs: Date.now(),
    tempGraceMs,
  });

  return {
    cleanedAt: new Date().toISOString(),
    scope: cleanScope,
    mediaRemovedFiles,
    mediaRemovedIndexRows,
    mediaFreedBytes,
    profilesRemovedDirs,
    profilesFreedBytes,
    totalFreedBytes: mediaFreedBytes + profilesFreedBytes,
    skipped,
    after,
  };
}

// V8.1.67: 只清理某一个账号“浏览器缓存”（网页缓存/代码缓存/GPU 缓存/Service Worker 缓存），
// 绝不碰 Cookies、Local Storage、IndexedDB、Preferences 与 Extensions —— 登录状态与已装插件全部保留。
const ACCOUNT_BROWSER_CACHE_SUBPATHS = [
  'Default/Cache',
  'Default/Code Cache',
  'Default/GPUCache',
  'Default/DawnCache',
  'Default/Media Cache',
  'Default/Service Worker/CacheStorage',
  'Default/Service Worker/ScriptCache',
  'GrShaderCache',
  'ShaderCache',
  'GraphiteDawnCache',
  'DawnCache',
  'component_crx_cache',
];
function clearAccountBrowserCache({ dataDir, accountId, profilePathFn }) {
  if (!dataDir || !accountId || typeof profilePathFn !== 'function') throw new Error('缺少账号或目录信息。');
  const root = path.resolve(profilePathFn(dataDir, accountId));
  if (!isStrictChildPath(path.join(dataDir, 'profiles'), root) && !isStrictChildPath(dataDir, root)) throw new Error('账号浏览器目录不在数据目录内，已拒绝清理。');
  const removed = [], skipped = [];
  let freedBytes = 0;
  for (const rel of ACCOUNT_BROWSER_CACHE_SUBPATHS) {
    const target = path.join(root, ...rel.split('/'));
    if (!isStrictChildPath(root, target)) { skipped.push({ rel, reason: 'outside-root' }); continue; }
    let lst;
    try { lst = fs.lstatSync(target); } catch { continue; }
    if (lst.isSymbolicLink()) { skipped.push({ rel, reason: 'symlink' }); continue; }
    if (!lst.isDirectory()) continue;
    const usage = dirDiskUsage(target);
    try {
      fs.rmSync(target, { recursive: true, force: true });
      freedBytes += usage.bytes;
      removed.push(rel);
    } catch (error) {
      skipped.push({ rel, reason: String(error?.message || error).slice(0, 120) });
    }
  }
  return { accountId, root, removed, skipped, freedBytes };
}

function measureAccountBrowserCache({ dataDir, accountId, profilePathFn }) {
  const root = path.resolve(profilePathFn(dataDir, accountId));
  let bytes = 0, files = 0;
  for (const rel of ACCOUNT_BROWSER_CACHE_SUBPATHS) {
    const target = path.join(root, ...rel.split('/'));
    let lst;
    try { lst = fs.lstatSync(target); } catch { continue; }
    if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
    const u = dirDiskUsage(target);
    bytes += u.bytes; files += u.files;
  }
  return { bytes, files, exists: fs.existsSync(root) };
}

module.exports = {
  SHA256_RE,
  MEDIA_FILE_RE,
  ACCOUNT_PROFILE_DIR_RE,
  ACCOUNT_BROWSER_CACHE_SUBPATHS,
  collectActiveMediaIds,
  collectActiveProfileDirNames,
  dirDiskUsage,
  scanCache,
  cleanOrphanedCache,
  clearAccountBrowserCache,
  measureAccountBrowserCache,
};
