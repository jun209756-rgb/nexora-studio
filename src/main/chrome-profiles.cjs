'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// V8.1.55: 本机 Google Chrome 配置文件（如 Default / Profile 48）只读扫描与安全克隆导入。
// Chrome 136+ 禁止自动化进程直接接管默认 User Data 目录且存在单进程目录锁；
// 将 Local State 与目标 Profile 会话文件复制到软件独立账号目录并由同机 chrome.exe 启动，
// 既保留同机 Windows App-Bound Encryption 下的已登录 Cookie，又与日常 Chrome 完全隔离不冲突。

const VALID_PROFILE_DIR_RE = /^(?:Default|Profile \d{1,5})$/;
const MAX_SINGLE_COPY_BYTES = 200 * 1024 * 1024; // 200 MB 单文件保护上限

// 跳过庞大缓存、着色器、崩溃转储与进程锁文件，只保留登录会话与站点状态。
const SKIP_DIR_NAMES = new Set([
  'cache',
  'code cache',
  'gpucache',
  'grshadercache',
  'dawncache',
  'dawngraphitecache',
  'dawnwebgpucache',
  'shadercache',
  'blob_storage',
  'file system',
  'crashpad',
  'component_crx_cache',
  'extensions',
  'extension state',
  'extension rules',
  'optimization_guide_hint_cache_store',
  'optimization_guide_model_metadata_store',
  'safe browsing',
  'site characteristics database',
  'budgetsdatabase',
  'feature engagement tracker',
  'gcm store',
  'sync data',
  'videodecodestats',
  'mediadevicesalts',
  'cachestorage',
  'scriptcache',
  'autofillstrikedatabase',
  'history provider cache',
  'download service',
  'commerce_subscription_db',
  'coupon_db',
  'discounts_db',
  'parcel_tracking_db',
  'segmentation_platform',
  'shared_proto_db',
  'persisted_permissions',
  'sync data',
]);

const MAX_COPY_DEPTH = 12;
const MAX_TOTAL_COPY_FILES = 15000;
const MAX_TOTAL_COPY_BYTES = 512 * 1024 * 1024;

const SKIP_FILE_NAMES = new Set([
  'lock',
  'singletonlock',
  'singletonsocket',
  'singletoncookie',
  'current session',
  'current tabs',
  'last session',
  'last tabs',
  'history',
  'history-journal',
  'favicons',
  'favicons-journal',
  'top sites',
  'top sites-journal',
  'visited links',
  'shortcuts',
  'shortcuts-journal',
  'network action predictor',
  'network action predictor-journal',
  'google profile.ico',
  // V8.1.63 安全加固：绝不复制本机 Chrome 保存的其他网站密码、自动填充/支付卡片与书签
  'login data',
  'login data-journal',
  'login data for account',
  'login data for account-journal',
  'web data',
  'web data-journal',
  'affiliation database',
  'affiliation database-journal',
  'extension cookies',
  'extension cookies-journal',
  'bookmarks',
  'bookmarks.bak',
]);

function defaultChromeUserDataDir(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'Google', 'Chrome', 'User Data');
  }
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
  }
  return path.join(os.homedir(), '.config', 'google-chrome');
}

function validateChromeProfileDirName(name) {
  const clean = String(name || '').trim();
  if (!VALID_PROFILE_DIR_RE.test(clean)) {
    throw new Error('Chrome 配置目录编号无效，仅支持 Default 或 Profile 数字编号（例如 Profile 48）。');
  }
  return clean;
}

function compareProfileDirNames(a, b) {
  if (a === b) return 0;
  if (a === 'Default') return -1;
  if (b === 'Default') return 1;
  const na = Number((a.match(/^Profile (\d+)$/) || [])[1]);
  const nb = Number((b.match(/^Profile (\d+)$/) || [])[1]);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a.localeCompare(b);
}

function readLocalStateJson(userDataDir) {
  const localStatePath = path.join(userDataDir, 'Local State');
  if (!fs.existsSync(localStatePath)) return { exists: false, raw: '', parsed: null, path: localStatePath };
  try {
    const raw = fs.readFileSync(localStatePath, 'utf8');
    const parsed = JSON.parse(raw);
    return { exists: true, raw, parsed, path: localStatePath };
  } catch {
    return { exists: true, raw: '', parsed: null, path: localStatePath };
  }
}

function profileCookiesFile(profileDir) {
  const modern = path.join(profileDir, 'Network', 'Cookies');
  if (fs.existsSync(modern)) return modern;
  const legacy = path.join(profileDir, 'Cookies');
  if (fs.existsSync(legacy)) return legacy;
  return '';
}

function detectAppBoundEncryption(localStateParsed, baseDir, platform = process.platform, env = process.env) {
  const hasAbeKey = Boolean(
    localStateParsed
    && typeof localStateParsed === 'object'
    && localStateParsed.os_crypt
    && typeof localStateParsed.os_crypt === 'object'
    && typeof localStateParsed.os_crypt.app_bound_encrypted_key === 'string'
    && localStateParsed.os_crypt.app_bound_encrypted_key.trim().length > 0
  );
  const defaultDir = path.resolve(defaultChromeUserDataDir(platform, env));
  const resolvedBase = path.resolve(String(baseDir || defaultDir));
  const isDefaultChromeDir = platform === 'win32'
    ? resolvedBase.toLowerCase() === defaultDir.toLowerCase()
    : resolvedBase === defaultDir;
  const appBoundEncrypted = platform === 'win32' && hasAbeKey;
  return {
    appBoundEncrypted,
    isDefaultChromeDir,
    cookiesMayRequireExport: appBoundEncrypted,
  };
}

function listChromeProfiles({ userDataDir = '', platform = process.platform, env = process.env } = {}) {
  const baseDir = path.resolve(String(userDataDir || '').trim() || defaultChromeUserDataDir(platform, env));
  if (!fs.existsSync(baseDir) || !fs.statSync(baseDir).isDirectory()) {
    return { userDataDir: baseDir, exists: false, hasLocalState: false, appBoundEncrypted: false, isDefaultChromeDir: false, cookiesMayRequireExport: false, profiles: [] };
  }
  const localState = readLocalStateJson(baseDir);
  const abe = detectAppBoundEncryption(localState.parsed, baseDir, platform, env);
  const infoCache = (localState.parsed && typeof localState.parsed === 'object' && localState.parsed.profile && typeof localState.parsed.profile.info_cache === 'object')
    ? localState.parsed.profile.info_cache
    : {};

  const discovered = new Set();
  for (const key of Object.keys(infoCache)) {
    if (VALID_PROFILE_DIR_RE.test(key)) discovered.add(key);
  }
  try {
    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (entry.isDirectory() && VALID_PROFILE_DIR_RE.test(entry.name)) {
        discovered.add(entry.name);
      }
    }
  } catch {}

  const profiles = [];
  for (const dirName of [...discovered].sort(compareProfileDirNames)) {
    const fullDir = path.join(baseDir, dirName);
    let stat;
    try { stat = fs.lstatSync(fullDir); } catch { continue; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    const meta = (infoCache && typeof infoCache[dirName] === 'object' && infoCache[dirName]) || {};
    const displayName = String(meta.name || meta.shortcut_name || meta.gaia_name || dirName).trim() || dirName;
    const userName = String(meta.user_name || '').trim();
    const cookiesPath = profileCookiesFile(fullDir);
    profiles.push({
      dirName,
      displayName,
      userName,
      profilePath: fullDir,
      hasCookies: Boolean(cookiesPath),
      activeTime: Number(meta.active_time) || 0,
    });
  }

  return {
    userDataDir: baseDir,
    exists: true,
    hasLocalState: localState.exists,
    ...abe,
    profiles,
  };
}

function assertFileReadableNotLocked(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    fs.readSync(fd, buf, 0, buf.length, 0);
  } catch (err) {
    if (err && ['EBUSY', 'EACCES', 'EPERM'].includes(err.code)) {
      const lockErr = new Error('检测到 Google Chrome 正在运行并占用 Cookie 文件，请先完全关闭电脑上的所有 Chrome 窗口（包含右下角托盘里的后台 Chrome），再点击导入；导入完成后即可照常打开 Chrome。');
      lockErr.code = 'CHROME_LOCKED';
      throw lockErr;
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function isLevelDbStoragePath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  return /(?:^|\/)(?:leveldb|indexeddb|local storage|session storage)(?:\/|$)/.test(norm);
}

function shouldSkipFileName(name, relPath = '') {
  const lower = String(name || '').toLowerCase();
  if (SKIP_FILE_NAMES.has(lower)) return true;
  if (lower.endsWith('.tmp') || lower.endsWith('.old')) return true;
  if (lower.endsWith('.log') && !isLevelDbStoragePath(relPath)) return true;
  return false;
}

function isCriticalSessionPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  return norm === 'cookies' || norm === 'network/cookies';
}

function copyProfileTree(srcDir, dstDir, stats, relPrefix = '', depth = 0) {
  if (depth > MAX_COPY_DEPTH) { stats.skippedDirs++; return; }
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (stats.copiedFiles >= MAX_TOTAL_COPY_FILES || stats.copiedBytes >= MAX_TOTAL_COPY_BYTES) {
      stats.skippedFiles++;
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    let lst;
    try { lst = fs.lstatSync(srcPath); } catch { stats.skippedFiles++; continue; }
    if (lst.isSymbolicLink()) { stats.skippedFiles++; continue; }
    if (lst.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name.toLowerCase())) { stats.skippedDirs++; continue; }
      copyProfileTree(srcPath, dstPath, stats, relPath, depth + 1);
      continue;
    }
    if (!lst.isFile()) { stats.skippedFiles++; continue; }
    if (shouldSkipFileName(entry.name, relPath)) { stats.skippedFiles++; continue; }
    if (lst.size > MAX_SINGLE_COPY_BYTES || stats.copiedBytes + lst.size > MAX_TOTAL_COPY_BYTES) { stats.skippedFiles++; continue; }
    try {
      fs.copyFileSync(srcPath, dstPath);
      stats.copiedFiles++;
      stats.copiedBytes += lst.size;
    } catch (err) {
      if (isCriticalSessionPath(relPath) && err && ['EBUSY', 'EACCES', 'EPERM'].includes(err.code)) {
        const lockErr = new Error('检测到 Google Chrome 正在运行并占用 Cookie 文件，请先完全关闭电脑上的所有 Chrome 窗口（包含右下角托盘里的后台 Chrome），再点击导入；导入完成后即可照常打开 Chrome。');
        lockErr.code = 'CHROME_LOCKED';
        throw lockErr;
      }
      stats.skippedFiles++;
    }
  }
}

function writeNormalizedLocalState(sourceLocalStatePath, targetLocalStatePath, profileDirName) {
  const raw = fs.readFileSync(sourceLocalStatePath);
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (parsed && typeof parsed === 'object') {
      // 严格保留 os_crypt 原样不动（Windows App-Bound Encryption 密钥依赖它），仅把默认启动配置对齐到 Default。
      parsed.profile = parsed.profile && typeof parsed.profile === 'object' ? parsed.profile : {};
      const cache = parsed.profile.info_cache && typeof parsed.profile.info_cache === 'object' ? parsed.profile.info_cache : {};
      const selectedMeta = cache[profileDirName];
      parsed.profile.last_used = 'Default';
      parsed.profile.last_active_profiles = ['Default'];
      if (selectedMeta && typeof selectedMeta === 'object') {
        parsed.profile.info_cache = { Default: selectedMeta };
      }
      fs.writeFileSync(targetLocalStatePath, JSON.stringify(parsed), { encoding: 'utf8', mode: 0o600 });
      return true;
    }
  } catch {}
  fs.writeFileSync(targetLocalStatePath, raw, { mode: 0o600 });
  return true;
}

function importChromeProfileToAccount({
  sourceUserDataDir = '',
  profileDirName = '',
  targetProfileDir = '',
  platform = process.platform,
  env = process.env,
} = {}) {
  const dirName = validateChromeProfileDirName(profileDirName);
  if (!targetProfileDir || typeof targetProfileDir !== 'string') {
    throw new Error('目标账号配置目录无效。');
  }
  const baseDir = path.resolve(String(sourceUserDataDir || '').trim() || defaultChromeUserDataDir(platform, env));
  if (!fs.existsSync(baseDir) || !fs.statSync(baseDir).isDirectory()) {
    throw new Error(`未找到本机 Google Chrome 配置目录：${baseDir}`);
  }
  const srcProfileDir = path.resolve(baseDir, dirName);
  const relCheck = path.relative(baseDir, srcProfileDir);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error('Chrome 配置路径越界，已拒绝导入。');
  }
  let srcStat;
  try { srcStat = fs.lstatSync(srcProfileDir); } catch {
    throw new Error(`未找到指定的 Chrome 配置文件：${dirName}`);
  }
  if (!srcStat.isDirectory() || srcStat.isSymbolicLink()) {
    throw new Error(`指定的 Chrome 配置不是有效目录：${dirName}`);
  }

  // 预检 Cookies 是否被正在运行的 Chrome 独占锁死
  const cookiesFile = profileCookiesFile(srcProfileDir);
  if (cookiesFile) assertFileReadableNotLocked(cookiesFile);

  const localState = readLocalStateJson(baseDir);
  const abe = detectAppBoundEncryption(localState.parsed, baseDir, platform, env);
  const infoMeta = localState.parsed?.profile?.info_cache?.[dirName] || {};
  const displayName = String(infoMeta.name || infoMeta.shortcut_name || infoMeta.gaia_name || dirName).trim() || dirName;

  const resolvedTarget = path.resolve(targetProfileDir);
  const parentDir = path.dirname(resolvedTarget);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });

  const stagingDir = path.join(parentDir, `.chrome-import-${crypto.randomUUID()}`);
  const backupDir = path.join(parentDir, `.chrome-backup-${crypto.randomUUID()}`);
  const stats = { copiedFiles: 0, copiedBytes: 0, skippedFiles: 0, skippedDirs: 0 };

  try {
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    if (localState.exists) {
      writeNormalizedLocalState(localState.path, path.join(stagingDir, 'Local State'), dirName);
    }
    copyProfileTree(srcProfileDir, path.join(stagingDir, 'Default'), stats);

    // 原子替换目标目录，失败时回滚保留原目录
    let backedUp = false;
    if (fs.existsSync(resolvedTarget)) {
      fs.renameSync(resolvedTarget, backupDir);
      backedUp = true;
    }
    try {
      fs.renameSync(stagingDir, resolvedTarget);
    } catch (swapErr) {
      if (backedUp && fs.existsSync(backupDir) && !fs.existsSync(resolvedTarget)) {
        try { fs.renameSync(backupDir, resolvedTarget); } catch {}
      }
      throw swapErr;
    }
    if (backedUp && fs.existsSync(backupDir)) {
      try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
    }

    return {
      imported: true,
      dirName,
      displayName,
      sourceUserDataDir: baseDir,
      targetProfileDir: resolvedTarget,
      hasLocalState: localState.exists,
      hasCookies: Boolean(cookiesFile),
      ...abe,
      copiedFiles: stats.copiedFiles,
      copiedBytes: stats.copiedBytes,
      skippedFiles: stats.skippedFiles,
      skippedDirs: stats.skippedDirs,
    };
  } catch (err) {
    try { if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

module.exports = {
  VALID_PROFILE_DIR_RE,
  defaultChromeUserDataDir,
  validateChromeProfileDirName,
  compareProfileDirNames,
  detectAppBoundEncryption,
  listChromeProfiles,
  importChromeProfileToAccount,
};
