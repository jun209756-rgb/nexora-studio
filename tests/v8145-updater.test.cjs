'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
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
  createUpdater,
} = require('../src/main/updater.cjs');
const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');

const ROOT = path.resolve(__dirname, '..');

function mkTempDir(prefix = 'nexora-updater-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('normalizeUpdateRepo accepts clean owner/repo and HTTPS GitHub URLs and rejects unsafe inputs', () => {
  assert.equal(normalizeUpdateRepo(''), '');
  assert.equal(normalizeUpdateRepo('  '), '');
  assert.equal(normalizeUpdateRepo('alice/nexora-studio-releases'), 'alice/nexora-studio-releases');
  assert.equal(normalizeUpdateRepo('https://github.com/alice/nexora-studio-releases'), 'alice/nexora-studio-releases');
  assert.equal(normalizeUpdateRepo('https://github.com/alice/nexora-studio-releases.git'), 'alice/nexora-studio-releases');
  assert.equal(normalizeUpdateRepo('https://github.com/alice/nexora-studio-releases/'), 'alice/nexora-studio-releases');

  for (const bad of [
    'http://github.com/alice/repo',
    'https://evil.example.com/alice/repo',
    'https://user:pass@github.com/alice/repo',
    'https://github.com:8443/alice/repo',
    'https://github.com/alice/repo?x=1',
    'https://github.com/alice/repo/releases',
    '../etc/passwd',
    'alice/..',
    'alice/repo with space',
    'onlyowner',
  ]) {
    assert.throws(() => normalizeUpdateRepo(bad), `should reject: ${bad}`);
  }
});

test('parseSemver and compareSemver handle release ordering and prereleases strictly', () => {
  assert.equal(compareSemver('v8.1.45', '8.1.44'), 1);
  assert.equal(compareSemver('8.1.44', 'v8.1.44'), 0);
  assert.equal(compareSemver('8.1.43', '8.1.44'), -1);
  assert.equal(compareSemver('8.2.0', '8.1.99'), 1);
  assert.equal(compareSemver('8.1.45', '8.1.45-beta.1'), 1);
  assert.equal(compareSemver('8.1.45-beta.10', '8.1.45-beta.2'), 1);
  assert.equal(parseSemver('not-a-version'), null);
  assert.equal(safeUpdateFilename('v8.1.45'), 'NexoraStudio-Setup-8.1.45.exe');
});

test('parseAssetDigest and parseSha256Sums extract verified 64-hex SHA-256 values', () => {
  const hex = 'a'.repeat(64);
  assert.equal(parseAssetDigest(`sha256:${hex.toUpperCase()}`), hex);
  assert.equal(parseAssetDigest('md5:' + 'a'.repeat(32)), '');
  assert.equal(parseAssetDigest('sha256:short'), '');

  const hex2 = 'b'.repeat(64);
  const parsed = parseSha256Sums([
    '# comment',
    `${hex}  NexoraStudio-Setup-8.1.45.exe`,
    `SHA256 (NexoraStudio-Setup-8.1.45.exe.blockmap) = ${hex2}`,
  ].join('\n'));
  assert.equal(parsed.get('nexorastudio-setup-8.1.45.exe'), hex);
  assert.equal(parsed.get('nexorastudio-setup-8.1.45.exe.blockmap'), hex2);
});

test('verifyAllowedGitHubUrl enforces HTTPS and exact GitHub host allowlist', () => {
  assert.equal(verifyAllowedGitHubUrl('https://api.github.com/repos/a/b/releases/latest', GITHUB_API_HOSTS).hostname, 'api.github.com');
  assert.equal(verifyAllowedGitHubUrl('https://objects.githubusercontent.com/github-production-release-asset/123', GITHUB_DOWNLOAD_HOSTS).hostname, 'objects.githubusercontent.com');
  assert.equal(verifyAllowedGitHubUrl('https://release-assets.githubusercontent.com/asset.exe', GITHUB_DOWNLOAD_HOSTS).hostname, 'release-assets.githubusercontent.com');

  for (const bad of [
    'http://github.com/a/b/releases/download/v1/x.exe',
    'https://raw.githubusercontent.com/a/b/main/x.exe',
    'https://evil.example.com/x.exe',
    'https://github.com.evil.com/x.exe',
    'https://github.com:8443/a/b',
    'https://tok@github.com/a/b',
  ]) {
    assert.throws(() => verifyAllowedGitHubUrl(bad, GITHUB_DOWNLOAD_HOSTS), `should block: ${bad}`);
  }
});

test('selectWindowsInstallerAsset picks NSIS Setup exe and ignores uninstaller/blockmap', () => {
  const { installerAsset, checksumAsset } = selectWindowsInstallerAsset([
    { name: 'NexoraStudio-Setup-8.1.45.__uninstaller.exe', browser_download_url: 'https://github.com/a/b/releases/download/v8.1.45/u.exe' },
    { name: 'NexoraStudio-Setup-8.1.45.exe.blockmap', browser_download_url: 'https://github.com/a/b/releases/download/v8.1.45/b' },
    { name: 'NexoraStudio-Setup-8.1.45.exe', browser_download_url: 'https://github.com/a/b/releases/download/v8.1.45/NexoraStudio-Setup-8.1.45.exe' },
    { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/a/b/releases/download/v8.1.45/SHA256SUMS.txt' },
  ], '8.1.45');
  assert.equal(installerAsset?.name, 'NexoraStudio-Setup-8.1.45.exe');
  assert.equal(checksumAsset?.name, 'SHA256SUMS.txt');
});

function makeResponse(status, bodyBuf, headers = {}) {
  const h = new Headers(headers);
  const bytes = Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(String(bodyBuf ?? ''));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: h,
    body: {
      async cancel() {},
      async *[Symbol.asyncIterator]() {
        const step = 1024;
        for (let off = 0; off < bytes.length; off += step) {
          yield bytes.subarray(off, Math.min(bytes.length, off + step));
        }
      },
    },
    async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
  };
}

test('updater end-to-end flow: check -> redirect -> download -> SHA-256 verify -> TOCTOU protection -> safe install', async () => {
  const tempDir = mkTempDir();
  const payload = Buffer.from('MZ-fake-nexora-installer-binary-payload-8.1.45-' + 'X'.repeat(4096));
  const payloadSha = sha256(payload);

  let mode = 'valid';
  const fetchImpl = async (url) => {
    if (url === 'https://api.github.com/repos/acme/nexora-releases/releases/latest') {
      if (mode === 'older') {
        return makeResponse(200, JSON.stringify({
          tag_name: 'v8.1.43',
          name: 'V8.1.43',
          body: 'old',
          html_url: 'https://github.com/acme/nexora-releases/releases/tag/v8.1.43',
          assets: [],
        }), { 'content-type': 'application/json' });
      }
      const digest = mode === 'no-checksum' ? undefined : (mode === 'conflict' ? `sha256:${'f'.repeat(64)}` : `sha256:${payloadSha}`);
      const assets = [
        {
          name: 'NexoraStudio-Setup-8.1.45.exe',
          size: payload.length,
          digest,
          browser_download_url: 'https://github.com/acme/nexora-releases/releases/download/v8.1.45/NexoraStudio-Setup-8.1.45.exe',
        },
      ];
      if (mode !== 'no-checksum') {
        assets.push({
          name: 'SHA256SUMS.txt',
          size: 120,
          browser_download_url: 'https://github.com/acme/nexora-releases/releases/download/v8.1.45/SHA256SUMS.txt',
        });
      }
      return makeResponse(200, JSON.stringify({
        tag_name: 'v8.1.45',
        name: 'Nexora Studio V8.1.45',
        body: '- 新增安全在线更新',
        published_at: '2026-12-02T15:00:00Z',
        html_url: 'https://github.com/acme/nexora-releases/releases/tag/v8.1.45',
        assets,
      }), { 'content-type': 'application/json' });
    }
    if (url === 'https://github.com/acme/nexora-releases/releases/download/v8.1.45/SHA256SUMS.txt') {
      return makeResponse(302, '', { location: 'https://objects.githubusercontent.com/github-production-release-asset/sums.txt' });
    }
    if (url === 'https://objects.githubusercontent.com/github-production-release-asset/sums.txt') {
      return makeResponse(200, `${payloadSha}  NexoraStudio-Setup-8.1.45.exe\n`, { 'content-type': 'text/plain' });
    }
    if (url === 'https://github.com/acme/nexora-releases/releases/download/v8.1.45/NexoraStudio-Setup-8.1.45.exe') {
      if (mode === 'evil-redirect') {
        return makeResponse(302, '', { location: 'https://evil.example.com/NexoraStudio-Setup-8.1.45.exe' });
      }
      return makeResponse(302, '', { location: 'https://objects.githubusercontent.com/github-production-release-asset/installer.exe' });
    }
    if (url === 'https://objects.githubusercontent.com/github-production-release-asset/installer.exe') {
      if (mode === 'tampered') {
        const bad = Buffer.from(payload);
        bad[10] ^= 0xff;
        return makeResponse(200, bad, { 'content-type': 'application/octet-stream', 'content-length': String(bad.length) });
      }
      return makeResponse(200, payload, { 'content-type': 'application/octet-stream', 'content-length': String(payload.length) });
    }
    return makeResponse(404, 'not found');
  };

  try {
    let busyFlag = false;
    let quitCalled = false;
    let spawned = null;
    const updater = createUpdater({
      currentVersion: '8.1.44',
      defaultRepo: 'acme/nexora-releases',
      updatesDir: path.join(tempDir, 'updates'),
      isBusy: () => busyFlag,
      fetchImpl,
      spawnImpl: (file, args, opts) => {
        spawned = { file, args, opts };
        return { unref() {} };
      },
      quitApp: () => { quitCalled = true; },
    });

    // 1. Rejects downgrade
    mode = 'older';
    let st = await updater.check();
    assert.equal(st.status, 'up_to_date');

    // 2. Rejects checksum conflict between GitHub digest and SHA256SUMS.txt
    mode = 'conflict';
    st = await updater.check();
    assert.equal(st.status, 'error');
    assert.match(st.error, /冲突/);

    // 3. Refuses download when release has no SHA-256 checksum
    mode = 'no-checksum';
    st = await updater.check();
    assert.equal(st.status, 'available');
    assert.equal(st.expectedSha256, '');
    assert.throws(() => updater.startDownload(), /SHA-256/);

    // 4. Blocks malicious redirect outside official GitHub release hosts
    mode = 'evil-redirect';
    st = await updater.check();
    assert.equal(st.status, 'available');
    const evilDownload = await updater.startDownload().promise;
    assert.equal(evilDownload.status, 'error');
    assert.match(evilDownload.error, /非 GitHub 官方域名/);

    // 5. Detects tampered download bytes and deletes .part file
    mode = 'tampered';
    st = await updater.check();
    assert.equal(st.status, 'available');
    assert.equal(st.expectedSha256, payloadSha);
    assert.equal(st.checksumSource, 'github-digest+SHA256SUMS');
    const badDownload = await updater.startDownload().promise;
    assert.equal(badDownload.status, 'error');
    assert.match(badDownload.error, /SHA-256 校验失败/);
    assert.deepEqual(fs.readdirSync(path.join(tempDir, 'updates')), []);

    // 6. Valid download via official GitHub 302 redirect passes SHA-256 verification
    mode = 'valid';
    const okDownload = await updater.startDownload().promise;
    assert.equal(okDownload.status, 'downloaded');
    assert.equal(okDownload.verifiedSha256, payloadSha);
    assert.equal(okDownload.progressPercent, 100);
    assert.ok(fs.existsSync(okDownload.downloadedFile));

    // 7. Busy task guard blocks install
    busyFlag = true;
    await assert.rejects(() => updater.install(), /正在执行或待执行/);
    assert.equal(spawned, null);
    busyFlag = false;

    // 8. Re-check recognizes already-verified file on disk
    const recheck = await updater.check();
    assert.equal(recheck.status, 'downloaded');

    // 9. TOCTOU protection: tampering with file before install aborts and deletes it
    fs.writeFileSync(recheck.downloadedFile, Buffer.from('tampered-after-download'));
    await assert.rejects(() => updater.install(), /二次 SHA-256 校验失败/);
    assert.equal(fs.existsSync(recheck.downloadedFile), false);
    assert.equal(spawned, null);

    // 10. Re-download and install cleanly with shell: false
    await updater.check();
    await updater.startDownload().promise;
    const installed = await updater.install();
    assert.equal(installed.launching, true);
    assert.equal(installed.sha256, payloadSha);
    assert.ok(spawned);
    assert.deepEqual(spawned.args, []);
    assert.equal(spawned.opts.shell, false);
    assert.equal(spawned.opts.detached, true);
    await new Promise(r => setTimeout(r, 420));
    assert.equal(quitCalled, true);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('domain settings validate and persist autoCheckUpdates and updateRepo', async () => {
  const tempDir = mkTempDir('nexora-updater-domain-');
  const store = await openStore({ dataDir: tempDir });
  try {
    const domain = createDomain(store);
    assert.equal(store.read().settings.autoCheckUpdates, true);
    assert.equal(store.read().settings.updateRepo, '');

    const saved = domain.saveSettings({
      autoCheckUpdates: false,
      updateRepo: 'https://github.com/acme/nexora-studio-releases.git',
    });
    assert.equal(saved.autoCheckUpdates, false);
    assert.equal(saved.updateRepo, 'acme/nexora-studio-releases');

    assert.throws(() => domain.saveSettings({ updateRepo: 'https://evil.example.com/a/b' }), /GitHub/);
  } finally {
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('release workflow and preload bridge enforce security invariants', () => {
  const preload = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');
  for (const method of [
    'update:status',
    'update:check',
    'update:download',
    'update:cancel',
    'update:install',
    'update:open-folder',
    'update:open-release',
  ]) {
    assert.ok(preload.includes(`'${method}'`), `preload.cjs must whitelist ${method}`);
  }

  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
  assert.match(workflow, /actions\/checkout@[a-f0-9]{40}/);
  assert.match(workflow, /actions\/setup-node@[a-f0-9]{40}/);
  assert.match(workflow, /contents:\s*read/);
  assert.match(workflow, /prepare-release-assets\.cjs/);
  assert.match(workflow, /verify-windows-artifact\.cjs/);
  // Ensure untrusted expressions are passed via env, never interpolated directly inside PowerShell run commands
  assert.equal(/\$\{\{\s*github\.event\.inputs\.|\$\{\{\s*inputs\./.test(workflow.split('run:').slice(1).join('')), false);
});
