'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const GITHUB_API_HOSTS = new Set(['api.github.com']);
const GITHUB_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const MAX_METADATA_BYTES = 4 * 1024 * 1024;
const MAX_CHECKSUM_BYTES = 256 * 1024;
const MAX_INSTALLER_BYTES = 512 * 1024 * 1024;

function normalizeUpdateRepo(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  let candidate = s;
  if (/^https?:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { throw new Error('GitHub 发布仓库链接格式无效。'); }
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com' || u.username || u.password || (u.port && u.port !== '443') || u.search || u.hash) {
      throw new Error('仅支持填写 GitHub 仓库（格式如 owner/repo 或 https://github.com/owner/repo）。');
    }
    const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length < 2 || parts.length > 2) {
      throw new Error('GitHub 发布仓库链接应为 https://github.com/用户名/仓库名。');
    }
    candidate = parts[0] + '/' + parts[1].replace(/\.git$/i, '');
  } else {
    candidate = candidate.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  }
  if (!REPO_RE.test(candidate)) {
    throw new Error('GitHub 发布仓库格式无效，应为 用户名/仓库名（例如 yourname/nexora-studio-releases）。');
  }
  const [owner, repo] = candidate.split('/');
  if (repo === '.' || repo === '..' || owner === '.' || owner === '..') {
    throw new Error('GitHub 发布仓库名称无效。');
  }
  return `${owner}/${repo}`;
}

function parseSemver(raw) {
  const s = String(raw ?? '').trim().replace(/^[vV]/, '');
  const m = s.match(/^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z.-]{1,64}))?(?:\+[0-9A-Za-z.-]{1,64})?$/);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  const pre = m[4] ? m[4].split('.').filter(Boolean) : [];
  return { major, minor, patch, pre, normalized: `${major}.${minor}.${patch}${pre.length ? '-' + pre.join('.') : ''}` };
}

function compareSemver(aRaw, bRaw) {
  const a = typeof aRaw === 'object' && aRaw ? aRaw : parseSemver(aRaw);
  const b = typeof bRaw === 'object' && bRaw ? bRaw : parseSemver(bRaw);
  if (!a || !b) throw new Error('版本号格式无效，无法比较版本。');
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (!a.pre.length && !b.pre.length) return 0;
  if (!a.pre.length) return 1;
  if (!b.pre.length) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    const ai = a.pre[i];
    const bi = b.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) > Number(bi) ? 1 : -1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai > bi ? 1 : -1;
  }
  return 0;
}

function parseAssetDigest(digest) {
  const s = String(digest ?? '').trim().toLowerCase();
  const m = s.match(/^sha256:([a-f0-9]{64})$/);
  return m ? m[1] : '';
}

function parseSha256Sums(text) {
  const map = new Map();
  const lines = String(text ?? '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let m = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (m) {
      const hex = m[1].toLowerCase();
      const name = path.basename(m[2].trim().replace(/^["']|["']$/g, '')).toLowerCase();
      if (name) map.set(name, hex);
      continue;
    }
    m = line.match(/^SHA256\s*\(([^)]+)\)\s*=\s*([a-fA-F0-9]{64})$/i);
    if (m) {
      const name = path.basename(m[1].trim()).toLowerCase();
      const hex = m[2].toLowerCase();
      if (name) map.set(name, hex);
    }
  }
  return map;
}

function selectWindowsInstallerAsset(assets, targetVersion) {
  const list = Array.isArray(assets) ? assets.filter(a => a && typeof a.name === 'string' && typeof a.browser_download_url === 'string') : [];
  const checksumAsset = list.find(a => /^sha256sums(?:\.txt)?$/i.test(a.name.trim())) || null;
  const exes = list.filter(a => {
    const lower = a.name.trim().toLowerCase();
    return lower.endsWith('.exe') && !lower.includes('uninstaller') && !lower.endsWith('.blockmap');
  });
  const verLower = String(targetVersion || '').toLowerCase();
  const exactName = verLower ? `nexorastudio-setup-${verLower}.exe` : '';
  const installerAsset =
    exes.find(a => a.name.trim().toLowerCase() === exactName) ||
    exes.find(a => /nexorastudio.*setup.*\.exe$/i.test(a.name.trim())) ||
    exes.find(a => /setup.*\.exe$/i.test(a.name.trim())) ||
    exes[0] ||
    null;
  return { installerAsset, checksumAsset };
}

function safeUpdateFilename(version) {
  const parsed = parseSemver(version);
  if (!parsed) throw new Error('目标版本号格式无效。');
  const preSafe = parsed.pre.length ? '-' + parsed.pre.join('.').replace(/[^0-9A-Za-z.-]/g, '') : '';
  return `NexoraStudio-Setup-${parsed.major}.${parsed.minor}.${parsed.patch}${preSafe}.exe`;
}

function verifyAllowedGitHubUrl(urlStr, allowedHosts) {
  let u;
  try { u = new URL(String(urlStr)); } catch { throw new Error('更新地址格式无效。'); }
  if (u.username || u.password) throw new Error('更新地址不允许包含凭据信息。');
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:') throw new Error('更新地址必须使用 HTTPS 协议。');
  if (u.port && u.port !== '443') throw new Error('更新地址不允许使用非标准端口。');
  if (!allowedHosts.has(host)) throw new Error('已拦截非 GitHub 官方域名的更新跳转：' + host);
  return u;
}

// Electron's `net.fetch(url, { redirect: 'manual' })` throws `Redirect was cancelled`
// on 302 responses (such as GitHub release asset downloads redirecting to
// objects.githubusercontent.com). Use `electron.net.request({ redirect: 'manual' })`
// instead so we keep Chromium's system proxy/VPN support while inspecting every
// redirect hop against GITHUB_DOWNLOAD_HOSTS and streaming large installer files.
function makeElectronManualFetch(electronNet) {
  return (urlStr, init = {}) => new Promise((resolve, reject) => {
    const req = electronNet.request({
      url: String(urlStr),
      method: init.method || 'GET',
      redirect: 'manual',
    });
    for (const [k, v] of Object.entries(init.headers || {})) {
      if (v !== undefined && v !== null) req.setHeader(k, String(v));
    }
    let settled = false;
    const cleanup = () => {
      if (init.signal) {
        try { init.signal.removeEventListener('abort', onAbort); } catch {}
      }
    };
    const finish = (fn, val) => {
      if (!settled) {
        settled = true;
        cleanup();
        fn(val);
      }
    };
    let onAbortStream = null;
    const onAbort = () => {
      try { req.abort(); } catch {}
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      if (onAbortStream) onAbortStream(err);
      finish(reject, err);
    };
    if (init.signal) {
      if (init.signal.aborted) { onAbort(); return; }
      init.signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(responseHeaders || {})) {
        try { headers.set(k, Array.isArray(v) ? v.join(', ') : String(v)); } catch {}
      }
      if (redirectUrl) {
        try { headers.set('location', String(redirectUrl)); } catch {}
      }
      finish(resolve, {
        status: Number(statusCode) || 302,
        ok: false,
        headers,
        body: null,
        async arrayBuffer() { return new ArrayBuffer(0); },
        async text() { return ''; },
      });
      try { req.abort(); } catch {}
    });
    req.on('response', res => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers || {})) {
        try { headers.set(k, Array.isArray(v) ? v.join(', ') : String(v)); } catch {}
      }
      const status = Number(res.statusCode) || 0;
      const queue = [];
      let waiter = null;
      let ended = false;
      let streamErr = null;
      const wake = () => { if (waiter) { const w = waiter; waiter = null; w(); } };
      onAbortStream = err => {
        if (!ended) { streamErr = err; ended = true; cleanup(); wake(); }
      };
      res.on('data', chunk => { queue.push(Buffer.from(chunk)); wake(); });
      res.on('end', () => { ended = true; cleanup(); wake(); });
      res.on('aborted', () => {
        if (!ended) {
          streamErr = init.signal?.aborted ? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }) : new Error('网络连接中断，下载未完成。');
          ended = true;
          cleanup();
          wake();
        }
      });
      res.on('error', err => { streamErr = err; ended = true; cleanup(); wake(); });
      const body = {
        async cancel() { try { req.abort(); } catch {} ended = true; cleanup(); wake(); },
        async *[Symbol.asyncIterator]() {
          while (true) {
            if (queue.length) { yield queue.shift(); continue; }
            if (streamErr) throw streamErr;
            if (ended) return;
            await new Promise(r => { waiter = r; });
          }
        },
      };
      if (!settled) {
        settled = true;
        resolve({
          status,
          ok: status >= 200 && status < 300,
          headers,
          body,
          async arrayBuffer() {
            const parts = [];
            for await (const c of body) parts.push(c);
            const buf = Buffer.concat(parts);
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          },
          async text() {
            const parts = [];
            for await (const c of body) parts.push(c);
            return Buffer.concat(parts).toString('utf8');
          },
        });
      }
    });
    req.on('error', err => {
      if (settled && onAbortStream) onAbortStream(err);
      finish(reject, err);
    });
    req.end();
  });
}

function resolveElectronFetch() {
  if (process.versions && process.versions.electron) {
    try {
      const electron = require('electron');
      if (electron?.app?.isReady?.() && typeof electron?.net?.request === 'function') {
        return makeElectronManualFetch(electron.net);
      }
    } catch {}
  }
  return null;
}

async function fetchGitHubStream(urlStr, { allowedHosts, headers = {}, timeoutMs = 30000, signal, maxRedirects = 5, fetchImpl } = {}) {
  const primaryFetch = fetchImpl || resolveElectronFetch() || fetch;
  let current = verifyAllowedGitHubUrl(urlStr, allowedHosts);
  const reqHeaders = { ...headers };
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await primaryFetch(current.href, {
      method: 'GET',
      headers: reqHeaders,
      redirect: 'manual',
      signal: combined,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel?.().catch(() => {});
      if (hop === maxRedirects) throw new Error('更新下载重定向次数过多。');
      const loc = response.headers.get('location');
      if (!loc) throw new Error('更新下载重定向缺少目标地址。');
      const next = verifyAllowedGitHubUrl(new URL(loc, current).href, allowedHosts);
      if (next.origin !== current.origin) {
        delete reqHeaders.authorization;
        delete reqHeaders.Authorization;
        delete reqHeaders.cookie;
        delete reqHeaders.Cookie;
      }
      current = next;
      continue;
    }
    return { response, url: current.href };
  }
  throw new Error('更新下载重定向次数过多。');
}

async function readBoundedBytes(response, maxBytes) {
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error('远程响应超过安全大小上限。');
  }
  if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const part of response.body) {
      total += part.length;
      if (total > maxBytes) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error('远程响应超过安全大小上限。');
      }
      chunks.push(Buffer.from(part));
    }
    return Buffer.concat(chunks);
  }
  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.length > maxBytes) throw new Error('远程响应超过安全大小上限。');
  return buf;
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function sha256Equal(a, b) {
  const ha = String(a || '').toLowerCase();
  const hb = String(b || '').toLowerCase();
  if (!SHA256_HEX_RE.test(ha) || !SHA256_HEX_RE.test(hb)) return false;
  return crypto.timingSafeEqual(Buffer.from(ha, 'hex'), Buffer.from(hb, 'hex'));
}

function isPathInsideDir(parentDir, targetPath) {
  const parent = path.resolve(parentDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(parent, target);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function createUpdater({
  currentVersion = '0.0.0',
  defaultRepo = '',
  updatesDir,
  getRepo,
  isBusy,
  onStateChange,
  logger,
  spawnImpl = spawn,
  fetchImpl,
  quitApp,
  cleanOnStart = false,
} = {}) {
  if (!updatesDir) throw new Error('updatesDir is required');
  const safeDefaultRepo = (() => { try { return normalizeUpdateRepo(defaultRepo); } catch { return ''; } })();

  let activeDownloadAbort = null;
  let downloadPromise = null;
  let assetDownloadUrl = '';
  let lastNotifyAt = 0;
  let cleanStartTimer = null;

  const state = {
    status: 'idle',
    currentVersion: String(currentVersion || '0.0.0'),
    defaultRepo: safeDefaultRepo,
    repo: safeDefaultRepo,
    checkedAt: '',
    latestVersion: '',
    releaseName: '',
    releaseNotes: '',
    releaseUrl: '',
    publishedAt: '',
    assetName: '',
    assetSize: 0,
    expectedSha256: '',
    checksumSource: '',
    downloadedBytes: 0,
    totalBytes: 0,
    progressPercent: 0,
    downloadedFile: '',
    verifiedSha256: '',
    error: '',
  };

  function resolveRepo(explicitRepo) {
    const candidate = explicitRepo !== undefined ? explicitRepo : (typeof getRepo === 'function' ? getRepo() : '');
    const cleaned = String(candidate ?? '').trim();
    if (cleaned) return normalizeUpdateRepo(cleaned);
    return safeDefaultRepo;
  }

  function snapshot() {
    try { state.repo = resolveRepo(); } catch {}
    return { ...state };
  }

  function emit(major = true) {
    if (typeof onStateChange !== 'function') return;
    const now = Date.now();
    if (!major && now - lastNotifyAt < 300) return;
    lastNotifyAt = now;
    try { onStateChange(snapshot(), { major }); } catch {}
  }

  function cleanupOldArtifacts(keepFilename = '') {
    try {
      if (!fs.existsSync(updatesDir)) return;
      for (const entry of fs.readdirSync(updatesDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (entry.name === keepFilename) continue;
        if (entry.name.endsWith('.part') || /^NexoraStudio-Setup-.*\.exe$/i.test(entry.name)) {
          try { fs.unlinkSync(path.join(updatesDir, entry.name)); } catch {}
        }
      }
    } catch {}
  }

  async function check({ repo, silent = false } = {}) {
    if (state.status === 'checking' || state.status === 'downloading' || state.status === 'installing') {
      return snapshot();
    }
    let effectiveRepo = '';
    try {
      effectiveRepo = resolveRepo(repo);
    } catch (error) {
      state.status = 'error';
      state.error = error.message || 'GitHub 发布仓库格式无效。';
      emit(true);
      return snapshot();
    }
    state.repo = effectiveRepo;
    if (!effectiveRepo) {
      state.status = 'idle';
      state.error = silent ? '' : '尚未配置 GitHub 发布仓库，请在下方填写公开 Release 仓库（例如 用户名/nexora-studio-releases）。';
      emit(true);
      return snapshot();
    }

    state.status = 'checking';
    state.error = '';
    emit(true);

    try {
      const apiUrl = `https://api.github.com/repos/${effectiveRepo}/releases/latest`;
      const { response } = await fetchGitHubStream(apiUrl, {
        allowedHosts: GITHUB_API_HOSTS,
        headers: {
          'Accept': 'application/vnd.github+json',
          'User-Agent': `NexoraStudio/${state.currentVersion}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        timeoutMs: 20000,
        fetchImpl,
      });

      const body = await readBoundedBytes(response, MAX_METADATA_BYTES);
      if (response.status === 404) {
        state.status = 'up_to_date';
        state.checkedAt = new Date().toISOString();
        state.latestVersion = state.currentVersion;
        state.error = '';
        emit(true);
        return snapshot();
      }
      if (response.status === 403) {
        throw new Error('GitHub API 访问频率受限（HTTP 403），请稍后再试或切换网络节点。');
      }
      if (!response.ok) {
        throw new Error(`检查更新失败（HTTP ${response.status}），请确认公开 Release 仓库地址是否正确。`);
      }

      let release;
      try { release = JSON.parse(body.toString('utf8')); } catch { throw new Error('GitHub Releases 返回的数据无法解析。'); }
      if (!release || typeof release !== 'object' || release.draft === true || release.prerelease === true) {
        state.status = 'up_to_date';
        state.checkedAt = new Date().toISOString();
        state.latestVersion = state.currentVersion;
        emit(true);
        return snapshot();
      }

      const latestParsed = parseSemver(release.tag_name || release.name);
      const currentParsed = parseSemver(state.currentVersion);
      if (!latestParsed) throw new Error('远端 Release 标签版本号格式无效：' + String(release.tag_name || '').slice(0, 60));
      if (!currentParsed) throw new Error('当前软件版本号格式无效。');

      const releaseHtmlUrl = (() => {
        try {
          const u = verifyAllowedGitHubUrl(release.html_url || `https://github.com/${effectiveRepo}/releases`, GITHUB_DOWNLOAD_HOSTS);
          return u.href;
        } catch {
          return `https://github.com/${effectiveRepo}/releases`;
        }
      })();

      state.checkedAt = new Date().toISOString();
      state.latestVersion = latestParsed.normalized;
      state.releaseName = String(release.name || release.tag_name || '').trim().slice(0, 200);
      state.releaseNotes = String(release.body || '').trim().slice(0, 8000);
      state.releaseUrl = releaseHtmlUrl;
      state.publishedAt = String(release.published_at || '');

      if (compareSemver(latestParsed, currentParsed) <= 0) {
        state.status = 'up_to_date';
        state.assetName = '';
        state.assetSize = 0;
        state.expectedSha256 = '';
        state.checksumSource = '';
        state.downloadedBytes = 0;
        state.totalBytes = 0;
        state.progressPercent = 0;
        state.downloadedFile = '';
        state.verifiedSha256 = '';
        assetDownloadUrl = '';
        emit(true);
        return snapshot();
      }

      const { installerAsset, checksumAsset } = selectWindowsInstallerAsset(release.assets, latestParsed.normalized);
      if (!installerAsset) {
        throw new Error(`检测到新版本 v${latestParsed.normalized}，但该 Release 中尚未找到 Windows 安装包（.exe）。`);
      }

      const validatedDownloadUrl = verifyAllowedGitHubUrl(installerAsset.browser_download_url, GITHUB_DOWNLOAD_HOSTS).href;
      const digestSha = parseAssetDigest(installerAsset.digest);
      let sumsSha = '';

      if (checksumAsset) {
        const sumsRes = await fetchGitHubStream(checksumAsset.browser_download_url, {
          allowedHosts: GITHUB_DOWNLOAD_HOSTS,
          headers: { 'User-Agent': `NexoraStudio/${state.currentVersion}` },
          timeoutMs: 20000,
          fetchImpl,
        });
        if (sumsRes.response.ok) {
          const sumsBuf = await readBoundedBytes(sumsRes.response, MAX_CHECKSUM_BYTES);
          const sumsMap = parseSha256Sums(sumsBuf.toString('utf8'));
          sumsSha = sumsMap.get(path.basename(installerAsset.name).toLowerCase()) || '';
        } else {
          await sumsRes.response.body?.cancel?.().catch(() => {});
        }
      }

      if (digestSha && sumsSha && !sha256Equal(digestSha, sumsSha)) {
        throw new Error('发布校验和冲突（GitHub 摘要与 SHA256SUMS.txt 不一致），已拒绝该更新包。');
      }

      const expectedSha256 = digestSha || sumsSha || '';
      const checksumSource = digestSha && sumsSha ? 'github-digest+SHA256SUMS' : (digestSha ? 'github-digest' : (sumsSha ? 'SHA256SUMS' : ''));

      assetDownloadUrl = validatedDownloadUrl;
      state.assetName = path.basename(installerAsset.name);
      state.assetSize = Number.isFinite(Number(installerAsset.size)) ? Number(installerAsset.size) : 0;
      state.expectedSha256 = expectedSha256;
      state.checksumSource = checksumSource;
      state.downloadedBytes = 0;
      state.totalBytes = state.assetSize;
      state.progressPercent = 0;
      state.downloadedFile = '';
      state.verifiedSha256 = '';

      // Check if an already-downloaded verified installer is waiting locally
      if (expectedSha256) {
        const targetPath = path.join(updatesDir, safeUpdateFilename(latestParsed.normalized));
        if (fs.existsSync(targetPath)) {
          try {
            const existingSha = await computeFileSha256(targetPath);
            if (sha256Equal(existingSha, expectedSha256)) {
              const st = fs.statSync(targetPath);
              state.status = 'downloaded';
              state.downloadedFile = targetPath;
              state.verifiedSha256 = existingSha;
              state.downloadedBytes = st.size;
              state.totalBytes = st.size;
              state.progressPercent = 100;
              emit(true);
              return snapshot();
            }
          } catch {}
        }
      }

      state.status = 'available';
      emit(true);
      return snapshot();
    } catch (error) {
      logger?.error?.('updater check', error);
      state.status = silent ? 'idle' : 'error';
      state.error = silent ? '' : String(error?.message || error || '检查更新失败').slice(0, 400);
      emit(true);
      return snapshot();
    }
  }

  async function runDownload() {
    const abortController = new AbortController();
    activeDownloadAbort = abortController;
    const filename = safeUpdateFilename(state.latestVersion);
    fs.mkdirSync(updatesDir, { recursive: true, mode: 0o700 });
    cleanupOldArtifacts(filename);
    const targetPath = path.join(updatesDir, filename);
    const partPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.part`;

    state.status = 'downloading';
    state.error = '';
    state.downloadedBytes = 0;
    state.totalBytes = state.assetSize || 0;
    state.progressPercent = 0;
    state.downloadedFile = '';
    state.verifiedSha256 = '';
    emit(true);

    let outStream = null;
    try {
      const { response } = await fetchGitHubStream(assetDownloadUrl, {
        allowedHosts: GITHUB_DOWNLOAD_HOSTS,
        headers: { 'User-Agent': `NexoraStudio/${state.currentVersion}` },
        timeoutMs: 15 * 60 * 1000,
        signal: abortController.signal,
        fetchImpl,
      });
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error(`下载更新包失败（HTTP ${response.status}）。`);
      }

      const headerLen = Number(response.headers.get('content-length') || 0);
      const totalBytes = (Number.isFinite(headerLen) && headerLen > 0) ? headerLen : state.assetSize;
      if (totalBytes > MAX_INSTALLER_BYTES) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error('更新包体积超过 512 MB 安全上限，已中止下载。');
      }
      state.totalBytes = totalBytes;

      const hash = crypto.createHash('sha256');
      outStream = fs.createWriteStream(partPath, { flags: 'wx', mode: 0o600 });
      let streamError = null;
      outStream.on('error', err => { streamError = err; });
      const writeChunk = chunk => new Promise((resolve, reject) => {
        if (streamError) { reject(streamError); return; }
        if (outStream.write(chunk)) { resolve(); return; }
        const onDrain = () => { outStream.off('error', onErr); resolve(); };
        const onErr = err => { outStream.off('drain', onDrain); reject(err); };
        outStream.once('drain', onDrain);
        outStream.once('error', onErr);
      });

      let downloaded = 0;
      if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of response.body) {
          if (abortController.signal.aborted) throw new Error('ABORTED');
          const buf = Buffer.from(chunk);
          downloaded += buf.length;
          if (downloaded > MAX_INSTALLER_BYTES) {
            await response.body?.cancel?.().catch(() => {});
            throw new Error('更新包体积超过 512 MB 安全上限，已中止下载。');
          }
          hash.update(buf);
          await writeChunk(buf);
          state.downloadedBytes = downloaded;
          state.progressPercent = state.totalBytes > 0 ? Math.min(99, Math.round((downloaded / state.totalBytes) * 100)) : 0;
          emit(false);
        }
      } else {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.length > MAX_INSTALLER_BYTES) throw new Error('更新包体积超过 512 MB 安全上限，已中止下载。');
        downloaded = buf.length;
        hash.update(buf);
        await writeChunk(buf);
        state.downloadedBytes = downloaded;
        state.totalBytes = downloaded;
      }

      await new Promise((resolve, reject) => {
        outStream.end(err => (err ? reject(err) : resolve()));
      });
      outStream = null;

      if (downloaded <= 0) throw new Error('下载到的更新包为空文件。');
      if (state.assetSize > 0 && downloaded !== state.assetSize) {
        throw new Error(`下载文件大小不匹配（预期 ${state.assetSize} 字节，实际 ${downloaded} 字节），已中止安装。`);
      }

      const actualSha = hash.digest('hex');
      if (!sha256Equal(actualSha, state.expectedSha256)) {
        throw new Error('安装包 SHA-256 校验失败，文件可能已损坏或被篡改，已自动删除。');
      }

      if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
      fs.renameSync(partPath, targetPath);

      state.status = 'downloaded';
      state.downloadedFile = targetPath;
      state.verifiedSha256 = actualSha;
      state.downloadedBytes = downloaded;
      state.totalBytes = downloaded;
      state.progressPercent = 100;
      state.error = '';
      logger?.info?.('updater downloaded', `v${state.latestVersion} sha256=${actualSha}`);
      emit(true);
      return snapshot();
    } catch (error) {
      if (outStream) {
        try { outStream.destroy(); } catch {}
        outStream = null;
      }
      try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
      if (abortController.signal.aborted || error?.name === 'AbortError' || error?.message === 'ABORTED') {
        state.status = 'available';
        state.downloadedBytes = 0;
        state.progressPercent = 0;
        state.error = '';
        emit(true);
        return snapshot();
      }
      logger?.error?.('updater download', error);
      state.status = 'error';
      state.error = String(error?.message || error || '下载更新包失败').slice(0, 400);
      emit(true);
      return snapshot();
    } finally {
      if (activeDownloadAbort === abortController) activeDownloadAbort = null;
      downloadPromise = null;
    }
  }

  function startDownload() {
    if (state.status === 'downloading') return { state: snapshot(), promise: downloadPromise };
    if (state.status === 'downloaded' && state.downloadedFile && fs.existsSync(state.downloadedFile)) {
      return { state: snapshot(), promise: Promise.resolve(snapshot()) };
    }
    if (!assetDownloadUrl || !state.latestVersion) {
      throw new Error('请先点击“检查更新”发现可用新版本后再下载。');
    }
    if (!SHA256_HEX_RE.test(state.expectedSha256)) {
      throw new Error('该版本缺少 SHA-256 校验摘要，出于安全原因拒绝自动下载安装；请核实 Release 的 SHA256SUMS.txt 后再试。');
    }
    downloadPromise = runDownload();
    return { state: snapshot(), promise: downloadPromise };
  }

  function cancelDownload() {
    if (activeDownloadAbort) {
      try { activeDownloadAbort.abort(); } catch {}
    }
    return snapshot();
  }

  async function install({ force = false, silent = true } = {}) {
    if (state.status !== 'downloaded' || !state.downloadedFile) {
      throw new Error('尚未下载并校验完成可用的新版本安装包。');
    }
    if (!isPathInsideDir(updatesDir, state.downloadedFile) || !state.downloadedFile.toLowerCase().endsWith('.exe')) {
      throw new Error('安装包路径不在受保护更新目录内，已拒绝启动。');
    }
    if (!fs.existsSync(state.downloadedFile)) {
      state.status = 'available';
      state.downloadedFile = '';
      emit(true);
      throw new Error('本地已下载的安装包已被移除，请重新下载。');
    }
    if (!force && typeof isBusy === 'function' && isBusy()) {
      throw new Error('当前有正在执行或待执行的后台/定时任务，请先暂停调度并等待当前任务完成后再安装更新。');
    }
    // Re-verify SHA-256 immediately before spawning (prevents TOCTOU tampering)
    const liveSha = await computeFileSha256(state.downloadedFile);
    if (!sha256Equal(liveSha, state.expectedSha256)) {
      try { fs.unlinkSync(state.downloadedFile); } catch {}
      state.status = 'error';
      state.downloadedFile = '';
      state.verifiedSha256 = '';
      state.error = '安装前二次 SHA-256 校验失败，文件已被改动，已自动删除并中止安装。';
      emit(true);
      throw new Error(state.error);
    }

    state.status = 'installing';
    state.error = '';
    emit(true);

    // NSIS assisted installer supports silent in-place upgrade + auto-relaunch:
    //   --updated   : waits gracefully for current app exit, preserves shortcuts & AppData
    //   /S          : silent mode (no NSIS wizard dialog)
    //   --force-run : automatically launches the upgraded app after silent install completes
    const useSilent = silent !== false;
    const installArgs = useSilent ? ['--updated', '/S', '--force-run'] : ['--updated'];
    const child = spawnImpl(state.downloadedFile, installArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: useSilent,
      shell: false,
    });
    child?.unref?.();
    logger?.info?.('updater install', `launching ${path.basename(state.downloadedFile)} silent=${useSilent} sha256=${liveSha}`);
    if (typeof quitApp === 'function') {
      const t = setTimeout(() => {
        try { quitApp(); } catch {}
      }, 250);
      t.unref?.();
    }
    return { launching: true, silent: useSilent, file: state.downloadedFile, sha256: liveSha, state: snapshot() };
  }

  function close() {
    if (cleanStartTimer) {
      clearTimeout(cleanStartTimer);
      cleanStartTimer = null;
    }
    if (activeDownloadAbort) {
      try { activeDownloadAbort.abort(); } catch {}
    }
  }

  if (cleanOnStart) {
    cleanStartTimer = setTimeout(() => {
      cleanStartTimer = null;
      cleanupOldArtifacts();
    }, 4000);
    cleanStartTimer.unref?.();
  }

  return {
    getState: snapshot,
    resolveRepo,
    check,
    startDownload,
    cancelDownload,
    install,
    close,
  };
}

module.exports = {
  GITHUB_API_HOSTS,
  GITHUB_DOWNLOAD_HOSTS,
  normalizeUpdateRepo,
  parseSemver,
  compareSemver,
  parseAssetDigest,
  parseSha256Sums,
  selectWindowsInstallerAsset,
  safeUpdateFilename,
  verifyAllowedGitHubUrl,
  makeElectronManualFetch,
  createUpdater,
};
