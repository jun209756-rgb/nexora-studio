'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const root = path.resolve(__dirname, '..');

function requireFile(relative, minSize = 1) {
  const filename = path.join(root, relative);
  if (!fs.existsSync(filename) || !fs.statSync(filename).isFile() || fs.statSync(filename).size < minSize) {
    throw new Error('Required build file is missing or empty: ' + relative);
  }
  return filename;
}
function filesIn(directory) {
  return fs.readdirSync(directory, {withFileTypes:true}).flatMap(entry => {
    const filename = path.join(directory, entry.name);
    return entry.isDirectory() ? filesIn(filename) : [filename];
  });
}

try {
  const [major,minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || major === 22 && minor < 12) throw new Error('Node.js >=22.12.0 is required. Run build_windows.bat to prepare a compatible Node.');
  if (process.platform === 'win32' && process.arch !== 'x64') throw new Error('The Windows build requires x64 Node.js.');
  const pkg = JSON.parse(fs.readFileSync(requireFile('package.json'),'utf8'));
  const lock = JSON.parse(fs.readFileSync(requireFile('package-lock.json'),'utf8'));
  if (!lock.packages?.[''] || lock.packages[''].version !== pkg.version) throw new Error('package-lock.json does not match package.json.');
  for (const section of ['dependencies','devDependencies']) {
    for (const [name,version] of Object.entries(pkg[section] || {})) {
      if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Dependency version must be pinned: ' + name);
      if (lock.packages[''][section]?.[name] !== version || lock.packages['node_modules/' + name]?.version !== version) throw new Error('Lockfile dependency does not match: ' + name);
      const installed = JSON.parse(fs.readFileSync(requireFile('node_modules/' + name + '/package.json'),'utf8'));
      if (installed.version !== version) throw new Error('Installed dependency does not match the lockfile: ' + name + '. Run npm ci --ignore-scripts.');
    }
  }
  for (const file of [pkg.main,'src/main/preload.cjs','dist/renderer/index.html','dist/renderer/app.js','dist/renderer/app.css','assets/app.ico','THIRD_PARTY_NOTICES.md',...['pages','groups','accounts','posts','backgrounds'].map(k=>'templates/'+k+'.csv')]) requireFile(file);
  const wasm = fs.readFileSync(requireFile('node_modules/sql.js/dist/sql-wasm.wasm',1000));
  if (!wasm.subarray(0,4).equals(Buffer.from([0,97,115,109]))) throw new Error('The packaged SQLite WASM file is invalid.');
  const htmlFile = path.join(root,'dist/renderer/index.html');
  const html = fs.readFileSync(htmlFile,'utf8');
  if (/<script\b(?![^>]*\bsrc=)[^>]*>/i.test(html)) throw new Error('Inline <script> tags are not allowed in desktop renderer HTML.');
  const htmlDir = path.resolve(path.dirname(htmlFile));
  const assets = [...html.matchAll(/<(?:script|link)\b[^>]*?(?:src|href)=["']([^"']+)["']/gi)].map(match=>match[1]);
  for (const asset of assets) {
    if (/^(?:https?:|data:|javascript:|vbscript:|file:|\/\/|\/)/i.test(asset)) throw new Error('Desktop renderer assets must use relative local paths: ' + asset);
    const resolved = path.resolve(htmlDir, asset.split(/[?#]/)[0]);
    const rel = path.relative(htmlDir, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(resolved)) throw new Error('Renderer asset is missing or outside dist/renderer: ' + asset);
  }
  const syntaxFiles = [...filesIn(path.join(root,'src/main')),...filesIn(path.join(root,'scripts')),path.join(root,'dist/renderer/app.js')].filter(file=>/\.(?:cjs|mjs|js)$/.test(file));
  for (const file of syntaxFiles) {
    const result = spawnSync(process.execPath,['--check',file],{encoding:'utf8',timeout:15000,windowsHide:true});
    if (result.error || result.status !== 0) throw new Error('JavaScript syntax check failed: ' + path.relative(root,file) + '\n' + (result.stderr || result.error?.message || 'unknown error'));
  }
  console.log('Build check passed: locked dependencies, local renderer assets, SQLite WASM and ' + syntaxFiles.length + ' JavaScript files.');
} catch (error) {
  console.error('BUILD CHECK FAILED: ' + error.message);
  process.exitCode = 1;
}
