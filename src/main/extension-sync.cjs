'use strict';

// V8.1.69: 把“一个账号浏览器里装好、设置好的插件”批量复制到其他账号的浏览器。
// 做法：复制 Chrome 用户目录里和插件有关的文件（插件本体、插件设置/数据、插件登记信息），
// 绝不碰 Cookies / Local Storage / 登录状态 —— 目标账号的 Facebook 登录不受影响。
// 要求：源和目标账号的浏览器都已关闭（调用方负责关闭）；仅限同一台电脑（插件登记信息带本机校验）。
const fs = require('node:fs');
const path = require('node:path');

const EXT_ID_RE = /^[a-p]{32}$/;
// 都在 <profile>/Default/ 下
const EXT_DIRS_CORE = ['Extensions'];
const EXT_DIRS_SETTINGS = ['Local Extension Settings', 'Sync Extension Settings', 'Managed Extension Settings', 'Extension State', 'Extension Rules', 'Extension Scripts'];
const EXT_FILES = ['Secure Preferences', 'Preferences'];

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

function listProfileExtensions(profileRoot) {
  const dir = path.join(profileRoot, 'Default', 'Extensions');
  const out = [];
  let ids;
  try { ids = fs.readdirSync(dir, {withFileTypes: true}); } catch { return out; }
  for (const ent of ids) {
    if (!ent.isDirectory() || !EXT_ID_RE.test(ent.name)) continue;
    const idDir = path.join(dir, ent.name);
    let versions = [];
    try { versions = fs.readdirSync(idDir, {withFileTypes: true}).filter(v => v.isDirectory()).map(v => v.name).sort(); } catch {}
    const ver = versions[versions.length - 1];
    if (!ver) continue;
    const extDir = path.join(idDir, ver);
    const manifest = readJson(path.join(extDir, 'manifest.json'));
    if (!manifest) continue;
    out.push({id: ent.name, name: resolveManifestName(extDir, manifest) || ent.name, version: String(manifest.version || '')});
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

function copyDirReplace(src, dest) {
  if (!fs.existsSync(src)) { fs.rmSync(dest, {recursive: true, force: true}); return false; }
  fs.rmSync(dest, {recursive: true, force: true});
  fs.mkdirSync(path.dirname(dest), {recursive: true});
  fs.cpSync(src, dest, {recursive: true, force: true, dereference: false});
  return true;
}

function syncExtensions({dataDir, sourceId, targetIds, profilePathFn, copySettings = true}) {
  if (!dataDir || typeof profilePathFn !== 'function') throw new Error('缺少目录信息。');
  const srcRoot = path.resolve(profilePathFn(dataDir, sourceId));
  if (!isInside(dataDir, srcRoot)) throw new Error('源账号浏览器目录不在数据目录内，已拒绝。');
  const srcExts = listProfileExtensions(srcRoot);
  if (!srcExts.length) throw new Error('源账号的浏览器里还没有装任何插件。请先打开它的浏览器装好并设置好插件，关闭浏览器后再同步。');
  const srcDefault = path.join(srcRoot, 'Default');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const results = [];
  for (const tid of [...new Set(targetIds || [])]) {
    if (!tid || tid === sourceId) continue;
    const tgtRoot = path.resolve(profilePathFn(dataDir, tid));
    const res = {id: tid, ok: false, copied: [], error: ''};
    try {
      if (!isInside(dataDir, tgtRoot)) throw new Error('目标账号浏览器目录不在数据目录内。');
      const tgtDefault = path.join(tgtRoot, 'Default');
      fs.mkdirSync(tgtDefault, {recursive: true});
      // 先把目标原来的插件登记文件备份一份，万一不满意可以手动还原
      const backupDir = path.join(tgtRoot, '.nexora-ext-backup', stamp);
      for (const f of EXT_FILES) {
        const p = path.join(tgtDefault, f);
        if (fs.existsSync(p)) { fs.mkdirSync(backupDir, {recursive: true}); fs.copyFileSync(p, path.join(backupDir, f)); }
      }
      for (const d of EXT_DIRS_CORE) { if (copyDirReplace(path.join(srcDefault, d), path.join(tgtDefault, d))) res.copied.push(d); }
      if (copySettings) {
        for (const d of EXT_DIRS_SETTINGS) { if (copyDirReplace(path.join(srcDefault, d), path.join(tgtDefault, d))) res.copied.push(d); }
        // 插件自己的 IndexedDB（只复制 chrome-extension_* 开头的，不碰网站数据）
        const idbSrc = path.join(srcDefault, 'IndexedDB'), idbTgt = path.join(tgtDefault, 'IndexedDB');
        let names = [];
        try { names = fs.readdirSync(idbSrc).filter(n => /^chrome-extension_/.test(n)); } catch {}
        try { for (const n of fs.readdirSync(idbTgt).filter(n => /^chrome-extension_/.test(n))) fs.rmSync(path.join(idbTgt, n), {recursive: true, force: true}); } catch {}
        for (const n of names) { fs.mkdirSync(idbTgt, {recursive: true}); fs.cpSync(path.join(idbSrc, n), path.join(idbTgt, n), {recursive: true, force: true}); }
        if (names.length) res.copied.push('IndexedDB(' + names.length + ')');
      }
      for (const f of EXT_FILES) {
        const p = path.join(srcDefault, f);
        if (fs.existsSync(p)) { fs.copyFileSync(p, path.join(tgtDefault, f)); res.copied.push(f); }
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

module.exports = {listProfileExtensions, syncExtensions, EXT_DIRS_CORE, EXT_DIRS_SETTINGS, EXT_FILES};
