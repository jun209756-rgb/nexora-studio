'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const releaseDir = path.join(root, 'release');

const candidates = [
  `NexoraStudio-Setup-${version}.exe`,
  `NexoraStudio-Setup-${version}.exe.blockmap`,
];

const lines = [];
const details = [];
for (const name of candidates) {
  const fullPath = path.join(releaseDir, name);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    if (name.endsWith('.exe')) {
      throw new Error(`Expected Windows installer not found: ${fullPath}`);
    }
    continue;
  }
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
  lines.push(`${sha256}  ${name}`);
  details.push({ name, size: fs.statSync(fullPath).size, sha256 });
}

const outPath = path.join(releaseDir, 'SHA256SUMS.txt');
fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');
console.log(JSON.stringify({ ok: true, version, checksumFile: outPath, assets: details }, null, 2));
