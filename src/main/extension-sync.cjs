'use strict';

// V8.1.69 / V8.1.95: 把“一个账号浏览器里装好、设置好的插件”批量复制到其他账号的浏览器。
// 支持两类插件：
//   1. Chrome 应用商店安装的打包插件（<profile>/<subdir>/Extensions/<id>/<ver>）；
//   2. 开发者模式「加载已解压的扩展程序」（登记在 Preferences / Secure Preferences 的 extensions.settings，location=4，本体在本地文件夹）。
// 绝不碰 Cookies / Local Storage / 登录状态 —— 目标账号的 Facebook 登录不受影响。
const fs = require('node:fs');
const path = require('node:path');

const EXT_ID_RE = /^[a-p]{32}$/;
const EXT_DIRS_CORE = ['Extensions'];
const EXT_DIRS_SETTINGS = ['Local Extension Settings', 'Sync Extension Settings', 'Managed Extension Settings', 'Extension State', 'Extension Rules', 'Extension Scripts'];
const EXT_FILES = ['Secure Preferences', 'Preferences'];
const SYNCED_UNPACKED_DIR = '.nexora-synced-extensions';
const SYNCED_MANIFEST_FILE = '.nexora-synced-extensions.json';

// Chrome 内置组件扩展（location 5=COMPONENT, 10=EXTERNAL_COMPONENT）及常见系统内置扩展 ID，不计入用户插件
const BUILTIN_EXT_LOCATIONS = new Set([5, 10]);
const BUILTIN_EXT_IDS = new Set([
  'ahfgeienlihckogmohjhadlkjgocpleb', // Chrome Web Store
  'mhjfbmdgcfjbbpaeojofohoefgiehjai', // Chromium PDF Viewer
  'nmmhkkegccagdldgiimedpiccmgmieda', // Chrome Web Store Payments
  'pkedcjkdefgpdelpbcmbmeomcjbeemfm', // Chrome Media Router
  'ghbmnnjooekpmoecnnnilnnbdlolhkhi', // Google Docs Offline
  'blpcfgokakmgnkcojhhkbfbldkacnbeo', // YouTube built-in
  'pjkljhegncpnkpknbcohdijeoejaedia', // Gmail built-in
  'aapocclcgogkmnckokdopfmhonfmgoek', // Google Slides built-in
  'felcaaldnbdncclmgdcncolpebgiejap', // Google Sheets built-in
  'aohghmighlieiainnegkcijnfilokake', // Google Docs built-in
  'neajdppkdcdipfabeoofebfddakdcjhd', // Google Network Speech
  'nkeimhogjdpnpccoofpliimaahmaaome', // Google Hangouts
]);

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

function resolveManifestName(extDir, manifest) {
  const raw = String(manifest?.name || '');
  const m = raw.match(/^__MSG_(.+)__$/);
  if (!m) return raw.trim();
  const key = m[1].toLowerCase();
  const locales = [manifest?.default_locale, 'zh_CN', 'zh_TW', 'en', 'en_US'].filter(Boolean);
  for (const loc of locales) {
    const msgs = readJson(path.join(extDir, '_locales', loc, 'messages.json'));
    if (!msgs) continue;
    const hit = Object.entries(msgs).find(([k]) => k.toLowerCase() === key);
    if (hit && hit[1]?.message) return String(hit[1].message).trim();
  }
  return '';
}

function listCandidateProfileSubdirs(profileRoot) {
  const out = [];
  const push = name => {
    const clean = String(name || '').trim();
    if (!clean || clean.includes('..') || clean.includes('/') || clean.includes('\\')) return;
    if (!out.includes(clean)) out.push(clean);
  };
  const localState = readJson(path.join(profileRoot, 'Local State'));
  if (localState?.profile?.last_used) push(localState.profile.last_used);
  push('Default');
  try {
    for (const ent of fs.readdirSync(profileRoot, { withFileTypes: true })) {
      if (ent.isDirectory() && /^Profile\s+\d+$/i.test(ent.name)) push(ent.name);
    }
  } catch {}
  return out;
}

function resolveActiveProfileSubdir(profileRoot) {
  const candidates = listCandidateProfileSubdirs(profileRoot);
  for (const sub of candidates) {
    const full = path.join(profileRoot, sub);
    if (fs.existsSync(path.join(full, 'Preferences')) || fs.existsSync(path.join(full, 'Secure Preferences')) || fs.existsSync(path.join(full, 'Extensions'))) {
      return sub;
    }
  }
  return 'Default';
}

function scanExtensionsInSubdir(profileRoot, subdir) {
  const subPath = path.join(profileRoot, subdir);
  const found = new Map();

  // 1) 扫描打包插件目录 <subdir>/Extensions/<id>/<ver>/manifest.json
  const dir = path.join(subPath, 'Extensions');
  let ids = [];
  try { ids = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
  for (const ent of ids) {
    if (!ent.isDirectory() || !EXT_ID_RE.test(ent.name) || BUILTIN_EXT_IDS.has(ent.name)) continue;
    const idDir = path.join(dir, ent.name);
    let versions = [];
    try { versions = fs.readdirSync(idDir, { withFileTypes: true }).filter(v => v.isDirectory()).map(v => v.name).sort(); } catch {}
    const ver = versions[versions.length - 1];
    if (!ver) continue;
    const extDir = path.join(idDir, ver);
    const manifest = readJson(path.join(extDir, 'manifest.json'));
    if (!manifest) continue;
    found.set(ent.name, {
      id: ent.name,
      name: resolveManifestName(extDir, manifest) || ent.name,
      version: String(manifest.version || ''),
      unpacked: false,
      path: extDir,
      profileSubdir: subdir,
      location: 1,
    });
  }

  // 2) 扫描 Preferences / Secure Preferences 中登记的所有用户插件（尤其是开发者模式「加载已解压的扩展程序」location=4！）
  for (const prefName of ['Preferences', 'Secure Preferences']) {
    const pref = readJson(path.join(subPath, prefName));
    const settings = pref?.extensions?.settings;
    if (!settings || typeof settings !== 'object') continue;
    for (const [extId, entry] of Object.entries(settings)) {
      if (!EXT_ID_RE.test(extId) || BUILTIN_EXT_IDS.has(extId)) continue;
      if (!entry || typeof entry !== 'object') continue;
      const loc = Number(entry.location);
      if (BUILTIN_EXT_LOCATIONS.has(loc)) continue;
      if (entry.was_installed_by_default === true && loc !== 4 && !found.has(extId)) continue;
      const rawPath = String(entry.path || '').trim();
      const isUnpacked = loc === 4 || (rawPath && path.isAbsolute(rawPath) && !isInside(path.join(subPath, 'Extensions'), rawPath));
      let resolvedDir = '';
      if (rawPath) {
        resolvedDir = path.isAbsolute(rawPath) ? rawPath : path.join(subPath, 'Extensions', rawPath);
      }
      const diskManifest = resolvedDir ? readJson(path.join(resolvedDir, 'manifest.json')) : null;
      const manifest = diskManifest || (entry.manifest && typeof entry.manifest === 'object' ? entry.manifest : null);
      if (!manifest && !resolvedDir) continue;
      // 如果磁盘上已卸载且非 unpacked 且未在 Extensions 目录找到，跳过残留死记录
      if (!found.has(extId) && !diskManifest && (!entry.manifest || Number(entry.state) === 0)) continue;
      const resolvedName = (resolvedDir && diskManifest ? resolveManifestName(resolvedDir, diskManifest) : '')
        || String(manifest?.name || '').replace(/^__MSG_.+__$/, '').trim()
        || found.get(extId)?.name
        || extId;
      const version = String(manifest?.version || found.get(extId)?.version || '');
      const existing = found.get(extId);
      if (!existing || isUnpacked) {
        found.set(extId, {
          id: extId,
          name: resolvedName,
          version,
          unpacked: Boolean(isUnpacked),
          path: resolvedDir || existing?.path || '',
          profileSubdir: subdir,
          location: Number.isFinite(loc) ? loc : (isUnpacked ? 4 : 1),
        });
      }
    }
  }

  return found;
}

function listProfileExtensions(profileRoot) {
  const merged = new Map();
  for (const sub of listCandidateProfileSubdirs(profileRoot)) {
    const subMap = scanExtensionsInSubdir(profileRoot, sub);
    for (const [id, item] of subMap.entries()) {
      if (!merged.has(id) || item.unpacked) merged.set(id, item);
    }
  }
  // 3) 也检查通过本软件同步过来的已解压插件清单与缓存目录（.nexora-synced-extensions.json / .nexora-synced-extensions/<id>）
  const syncedManifest = readJson(path.join(profileRoot, SYNCED_MANIFEST_FILE));
  if (Array.isArray(syncedManifest?.unpackedEntries)) {
    for (const ent of syncedManifest.unpackedEntries) {
      const id = String(ent?.id || '').trim();
      if (!EXT_ID_RE.test(id) || BUILTIN_EXT_IDS.has(id)) continue;
      const sourceDir = String(ent?.sourceDir || '').trim();
      const fallbackDir = String(ent?.fallbackDir || '').trim();
      const activeDir = (sourceDir && fs.existsSync(path.join(sourceDir, 'manifest.json')))
        ? path.resolve(sourceDir)
        : ((fallbackDir && fs.existsSync(path.join(fallbackDir, 'manifest.json'))) ? path.resolve(fallbackDir) : '');
      if (!activeDir) continue;
      const manifest = readJson(path.join(activeDir, 'manifest.json'));
      if (!manifest) continue;
      if (!merged.has(id) || merged.get(id)?.unpacked) {
        merged.set(id, {
          id,
          name: resolveManifestName(activeDir, manifest) || String(ent?.name || id),
          version: String(manifest.version || ''),
          unpacked: true,
          path: activeDir,
          profileSubdir: resolveActiveProfileSubdir(profileRoot),
          location: 4,
        });
      }
    }
  }
  const syncedRoot = path.join(profileRoot, SYNCED_UNPACKED_DIR);
  try {
    for (const ent of fs.readdirSync(syncedRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !EXT_ID_RE.test(ent.name) || BUILTIN_EXT_IDS.has(ent.name)) continue;
      const extDir = path.join(syncedRoot, ent.name);
      const manifest = readJson(path.join(extDir, 'manifest.json'));
      if (!manifest) continue;
      if (!merged.has(ent.name)) {
        merged.set(ent.name, {
          id: ent.name,
          name: resolveManifestName(extDir, manifest) || ent.name,
          version: String(manifest.version || ''),
          unpacked: true,
          path: extDir,
          profileSubdir: 'Default',
          location: 4,
        });
      }
    }
  } catch {}
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

// V8.1.95 / V8.1.97: 启动账号浏览器时读取该账号所有开发者模式（已解压）插件目录，自动通过 --load-extension 加载：
// 1. 优先使用同机原始解压目录 sourceDir（保持 Chrome 按路径哈希得到的 32 位扩展 ID 与源账号 100% 一致，
//    确保复制过去的 Local Extension Settings / IndexedDB 填表配置直接生效）；若原目录已移动再回落本地备份目录；
// 2. 同时扫描该账号自身 Preferences / Secure Preferences 登记的开发者模式插件（让源账号与手动安装的账号也绝不在重启后丢失插件）；
// 3. 按扩展 ID 去重，避免同一个插件被重复加载两次。
function readSyncedLoadExtensionDirs(profileRoot) {
  if (!profileRoot) return [];
  const dirs = [];
  const seenIds = new Set();
  const pushValid = (dirPath, extId = '') => {
    const raw = String(dirPath || '').trim();
    if (!raw) return false;
    const resolved = path.resolve(raw);
    const idKey = EXT_ID_RE.test(String(extId || '').trim()) ? String(extId).trim() : '';
    if (idKey && seenIds.has(idKey)) return false;
    if (dirs.includes(resolved)) {
      if (idKey) seenIds.add(idKey);
      return true;
    }
    try {
      if (fs.existsSync(path.join(resolved, 'manifest.json'))) {
        dirs.push(resolved);
        if (idKey) seenIds.add(idKey);
        return true;
      }
    } catch {}
    return false;
  };
  const manifestList = readJson(path.join(profileRoot, SYNCED_MANIFEST_FILE));
  if (Array.isArray(manifestList?.unpackedEntries)) {
    for (const ent of manifestList.unpackedEntries) {
      const id = String(ent?.id || '').trim();
      if (!pushValid(ent?.sourceDir, id)) {
        pushValid(ent?.fallbackDir, id);
      }
    }
  }
  if (Array.isArray(manifestList?.unpackedDirs)) {
    for (const d of manifestList.unpackedDirs) {
      const base = path.basename(String(d || ''));
      pushValid(d, EXT_ID_RE.test(base) ? base : '');
    }
  }
  // 同时读取账号自身 Preferences / Secure Preferences 里的开发者模式已解压插件（保护源账号与单账号手动安装）
  for (const sub of listCandidateProfileSubdirs(profileRoot)) {
    const subMap = scanExtensionsInSubdir(profileRoot, sub);
    for (const ext of subMap.values()) {
      if (ext.unpacked && ext.path) {
        pushValid(ext.path, ext.id);
      }
    }
  }
  const syncedRoot = path.join(profileRoot, SYNCED_UNPACKED_DIR);
  try {
    for (const ent of fs.readdirSync(syncedRoot, { withFileTypes: true })) {
      if (ent.isDirectory()) pushValid(path.join(syncedRoot, ent.name), EXT_ID_RE.test(ent.name) ? ent.name : '');
    }
  } catch {}
  return dirs;
}

function copyDirReplace(src, dest) {
  if (!fs.existsSync(src)) { fs.rmSync(dest, {recursive: true, force: true}); return false; }
  fs.rmSync(dest, {recursive: true, force: true});
  fs.mkdirSync(path.dirname(dest), {recursive: true});
  fs.cpSync(src, dest, {recursive: true, force: true, dereference: false});
  return true;
}

function mergePreferencesExtensions(srcPrefPath, tgtPrefPath, unpackedPathMap) {
  const srcJson = readJson(srcPrefPath);
  if (!srcJson || !srcJson.extensions) return false;
  const tgtJson = readJson(tgtPrefPath) || {};
  const nextExt = structuredClone(srcJson.extensions);
  if (nextExt.settings && typeof nextExt.settings === 'object' && unpackedPathMap && unpackedPathMap.size > 0) {
    for (const [extId, newPath] of unpackedPathMap.entries()) {
      if (nextExt.settings[extId] && typeof nextExt.settings[extId] === 'object') {
        nextExt.settings[extId].path = newPath;
      }
    }
    nextExt.ui = { ...(nextExt.ui || {}), developer_mode: true };
  }
  tgtJson.extensions = nextExt;
  fs.mkdirSync(path.dirname(tgtPrefPath), { recursive: true });
  fs.writeFileSync(tgtPrefPath, JSON.stringify(tgtJson), 'utf8');
  return true;
}

function syncExtensions({dataDir, sourceId, targetIds, profilePathFn, copySettings = true}) {
  if (!dataDir || typeof profilePathFn !== 'function') throw new Error('缺少目录信息。');
  const srcRoot = path.resolve(profilePathFn(dataDir, sourceId));
  if (!isInside(dataDir, srcRoot)) throw new Error('源账号浏览器目录不在数据目录内，已拒绝。');
  const srcExts = listProfileExtensions(srcRoot);
  if (!srcExts.length) throw new Error('源账号的浏览器里还没有装任何插件。请先打开它的浏览器装好并设置好插件，关闭浏览器后再同步。');
  const srcSubdir = srcExts[0]?.profileSubdir || resolveActiveProfileSubdir(srcRoot);
  const srcProfileDir = path.join(srcRoot, srcSubdir);
  const unpackedExts = srcExts.filter(e => e.unpacked && e.path && fs.existsSync(path.join(e.path, 'manifest.json')));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const results = [];
  for (const tid of [...new Set(targetIds || [])]) {
    if (!tid || tid === sourceId) continue;
    const tgtRoot = path.resolve(profilePathFn(dataDir, tid));
    const res = {id: tid, ok: false, copied: [], error: ''};
    try {
      if (!isInside(dataDir, tgtRoot)) throw new Error('目标账号浏览器目录不在数据目录内。');
      const tgtSubdir = resolveActiveProfileSubdir(tgtRoot);
      const tgtProfileDir = path.join(tgtRoot, tgtSubdir);
      fs.mkdirSync(tgtProfileDir, {recursive: true});
      // 先把目标原来的插件登记文件备份一份，万一不满意可以手动还原
      const backupDir = path.join(tgtRoot, '.nexora-ext-backup', stamp);
      for (const f of EXT_FILES) {
        const p = path.join(tgtProfileDir, f);
        if (fs.existsSync(p)) { fs.mkdirSync(backupDir, {recursive: true}); fs.copyFileSync(p, path.join(backupDir, f)); }
      }
      for (const d of EXT_DIRS_CORE) { if (copyDirReplace(path.join(srcProfileDir, d), path.join(tgtProfileDir, d))) res.copied.push(d); }
      // 复制开发者模式「已解压的扩展程序」备份到目标账号的 .nexora-synced-extensions/<id>，
      // 同时在清单中优先登记同机原始路径 sourceDir（保持 Chrome 按路径计算的 32 位扩展 ID 与源账号完全一致，
      // 这样「FB 发帖填表工具 V3」等插件的表格配置与数据不会因扩展 ID 变动而失效！）。
      const unpackedPathMap = new Map();
      const unpackedEntries = [];
      const syncedDirs = [];
      const tgtSyncedRoot = path.join(tgtRoot, SYNCED_UNPACKED_DIR);
      fs.rmSync(tgtSyncedRoot, { recursive: true, force: true });
      for (const ext of unpackedExts) {
        const sourceDir = path.resolve(ext.path);
        const destExtDir = path.join(tgtSyncedRoot, ext.id);
        fs.mkdirSync(path.dirname(destExtDir), { recursive: true });
        fs.cpSync(sourceDir, destExtDir, { recursive: true, force: true, dereference: false });
        const preferredPath = fs.existsSync(path.join(sourceDir, 'manifest.json')) ? sourceDir : destExtDir;
        unpackedPathMap.set(ext.id, preferredPath);
        unpackedEntries.push({ id: ext.id, name: ext.name, sourceDir, fallbackDir: destExtDir });
        syncedDirs.push(preferredPath);
      }
      if (unpackedEntries.length) {
        fs.writeFileSync(path.join(tgtRoot, SYNCED_MANIFEST_FILE), JSON.stringify({
          updatedAt: new Date().toISOString(),
          sourceId,
          unpackedEntries,
          unpackedDirs: syncedDirs,
        }, null, 2), 'utf8');
        res.copied.push(`Unpacked(${unpackedEntries.length})`);
      } else {
        fs.rmSync(path.join(tgtRoot, SYNCED_MANIFEST_FILE), { force: true });
      }
      if (copySettings) {
        for (const d of EXT_DIRS_SETTINGS) { if (copyDirReplace(path.join(srcProfileDir, d), path.join(tgtProfileDir, d))) res.copied.push(d); }
        // 插件自己的 IndexedDB（只复制 chrome-extension_* 开头的，不碰网站数据）
        const idbSrc = path.join(srcProfileDir, 'IndexedDB'), idbTgt = path.join(tgtProfileDir, 'IndexedDB');
        let names = [];
        try { names = fs.readdirSync(idbSrc).filter(n => /^chrome-extension_/.test(n)); } catch {}
        try { for (const n of fs.readdirSync(idbTgt).filter(n => /^chrome-extension_/.test(n))) fs.rmSync(path.join(idbTgt, n), {recursive: true, force: true}); } catch {}
        for (const n of names) { fs.mkdirSync(idbTgt, {recursive: true}); fs.cpSync(path.join(idbSrc, n), path.join(idbTgt, n), {recursive: true, force: true}); }
        if (names.length) res.copied.push('IndexedDB(' + names.length + ')');
      }
      // V8.1.97: 避免把源账号跨目录 HMAC 签名的 Secure Preferences 强行覆盖到纯开发者模式目标账号
      // （Chrome 检测到跨目录 MAC 不一致会直接清空扩展列表导致重启后插件消失！）。
      // 仅当源账号包含 Chrome 商店打包插件（!unpacked）时才复制 Secure Preferences；
      // Preferences 始终安全合并 extensions 区块并开启 developer_mode。
      const hasPackedStoreExts = srcExts.some(e => !e.unpacked);
      for (const f of EXT_FILES) {
        if (f === 'Secure Preferences' && !hasPackedStoreExts) continue;
        const srcP = path.join(srcProfileDir, f);
        const tgtP = path.join(tgtProfileDir, f);
        if (!fs.existsSync(srcP)) continue;
        if (f === 'Preferences' && fs.existsSync(tgtP)) {
          if (mergePreferencesExtensions(srcP, tgtP, unpackedPathMap)) res.copied.push(f);
          else { fs.copyFileSync(srcP, tgtP); res.copied.push(f); }
        } else {
          fs.copyFileSync(srcP, tgtP);
          if (f === 'Preferences' && unpackedPathMap.size > 0) {
            mergePreferencesExtensions(srcP, tgtP, unpackedPathMap);
          }
          res.copied.push(f);
        }
      }
      res.ok = true;
      res.extensions = listProfileExtensions(tgtRoot).length;
    } catch (error) {
      res.error = String(error?.message || error).slice(0, 200);
    }
    results.push(res);
  }
  return {sourceExtensions: srcExts, results, okCount: results.filter(r => r.ok).length, failCount: results.filter(r => !r.ok).length};
}

module.exports = {listProfileExtensions, readSyncedLoadExtensionDirs, syncExtensions, EXT_DIRS_CORE, EXT_DIRS_SETTINGS, EXT_FILES};
