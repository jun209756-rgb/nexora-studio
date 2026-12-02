'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const root = path.resolve(__dirname,'..');

function run(file,label) {
  return new Promise((resolve,reject)=>{
    console.log(label);
    const environment = {...process.env};
    for (const key of [
      'ELECTRON_SKIP_BINARY_DOWNLOAD',
      'ELECTRON_RUN_AS_NODE',
      'NODE_TLS_REJECT_UNAUTHORIZED',
      'NODE_OPTIONS',
      'ESBUILD_BINARY_PATH',
      'ELECTRON_MIRROR',
      'npm_config_electron_mirror',
      'ELECTRON_CUSTOM_DIR',
      'ELECTRON_CUSTOM_FILENAME',
      'ELECTRON_OVERRIDE_DIST_PATH',
      'electron_use_remote_checksums',
      'npm_config_electron_use_remote_checksums',
    ]) delete environment[key];
    // Preserve a user's configured HTTPS proxy or cache; never disable TLS or
    // package checksums and never silently switch to an unverified mirror.
    const child = spawn(process.execPath,[file],{cwd:root,env:environment,stdio:'inherit',windowsHide:true});
    let finished=false;
    const timeout=setTimeout(()=>{if(!finished){child.kill();reject(new Error(label + ' exceeded 15 minutes. Check your network and run the BAT again.'));}},15*60*1000);
    child.once('error',error=>{finished=true;clearTimeout(timeout);reject(error);});
    child.once('close',(code,signal)=>{finished=true;clearTimeout(timeout);if(code===0)resolve();else reject(new Error(label+' failed (exit '+code+', signal '+signal+').'));});
  });
}
async function main() {
  for (const relative of ['node_modules/electron/install.js','node_modules/esbuild/install.js']) {
    if (!fs.existsSync(path.join(root,relative))) throw new Error('Dependency missing: '+relative+'. Run npm ci --ignore-scripts first.');
  }
  await run(path.join(root,'node_modules/esbuild/install.js'),'Preparing the pinned esbuild binary...');
  delete process.env.ESBUILD_BINARY_PATH;
  const esbuild = require('esbuild');
  esbuild.transformSync('const packagingCheck = 1;', {loader:'js'});
  await run(path.join(root,'node_modules/electron/install.js'),'Preparing the pinned Electron desktop runtime...');
  const base=path.join(root,'node_modules/electron');
  const pkg=JSON.parse(fs.readFileSync(path.join(base,'package.json'),'utf8'));
  const version=fs.readFileSync(path.join(base,'dist/version'),'utf8').trim().replace(/^v/,'');
  const relative=fs.readFileSync(path.join(base,'path.txt'),'utf8').trim();
  const binary=path.resolve(base,'dist',relative),dist=path.resolve(base,'dist');
  if (!binary.startsWith(dist+path.sep) || version!==pkg.version || !fs.existsSync(binary) || fs.statSync(binary).size<1024*1024) throw new Error('Electron runtime verification failed. Re-run the BAT after checking network and antivirus quarantine.');
  if (process.platform==='win32') {
    const fd=fs.openSync(binary,'r');try{const header=Buffer.alloc(2);fs.readSync(fd,header,0,2,0);if(header.toString()!=='MZ')throw new Error('The downloaded Electron runtime is not a Windows executable.');}finally{fs.closeSync(fd);}
  }
  console.log('Tools ready: Electron '+version+', esbuild '+esbuild.version+'.');
}
main().catch(error=>{console.error('TOOL PREPARATION FAILED: '+(error.stack||error.message));process.exitCode=1;});
