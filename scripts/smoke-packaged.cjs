'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {spawn,spawnSync} = require('node:child_process');
const root=path.resolve(__dirname,'..');

async function main() {
  const executable=path.resolve(process.argv[2] || path.join(root,'release','win-unpacked','NexoraStudio.exe'));
  if (!fs.existsSync(executable)) throw new Error('Packaged executable not found: '+executable);
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'Muse V7 packaged smoke '));
  const reportFile=path.join(directory,'smoke-report.json'),token=crypto.randomBytes(24).toString('hex');
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
  let output='';
  try {
    await new Promise((resolve,reject)=>{
      const child=spawn(executable,['--muse-smoke-test','--muse-smoke-dir='+path.join(directory,'isolated-data'),'--muse-smoke-report='+reportFile,'--muse-smoke-token='+token],{cwd:path.dirname(executable),env,stdio:['ignore','pipe','pipe'],windowsHide:false});
      let settled=false;
      const finish=(error)=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(error):resolve();};
      const capture=chunk=>{output=(output+chunk.toString()).slice(-1024*1024);};child.stdout.on('data',capture);child.stderr.on('data',capture);
      const timer=setTimeout(()=>{
        if (settled) return;
        if (process.platform==='win32' && child.pid) spawnSync(path.join(process.env.SystemRoot||'C:\\Windows','System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore',timeout:5000});
        else child.kill('SIGKILL');
        finish(new Error('The packaged app did not finish its desktop self-check within 90 real seconds.'));
      },90000);
      child.once('error',error=>finish(error));
      child.once('close',(code,signal)=>finish(code===0?null:new Error('Packaged app exited with code '+code+' (signal '+signal+').')));
    });
    if (!fs.existsSync(reportFile)) throw new Error('Packaged app closed without the required smoke report.');
    const report=JSON.parse(fs.readFileSync(reportFile,'utf8'));
    if (report.token!==token || report.ok!==true || report.windowLoaded!==true || report.bridgeReady!==true || report.sqlitePersisted!==true) throw new Error('Desktop self-check failed: '+(report.error || JSON.stringify(report)));
    const expected=require('../package.json').version;
    if (report.version!==expected) throw new Error('Packaged version mismatch: '+report.version+'; expected '+expected);
    if (process.platform==='win32' && (report.platform!=='win32'||report.arch!=='x64')) throw new Error('Packaged runtime is not Windows x64.');
    console.log('Packaged app passed: real desktop window, renderer bridge and SQLite close/reopen persistence.');
    try {fs.rmSync(directory,{recursive:true,force:true,maxRetries:5,retryDelay:150});}
    catch {console.warn('The successful test directory is temporarily in use and may be removed later: '+directory);}
  } catch (error) {
    fs.writeFileSync(path.join(directory,'smoke-output.log'),output+'\n'+(error.stack||error.message),'utf8');
    throw new Error(error.message+'\nIsolated smoke diagnostics: '+directory,{cause:error});
  }
}
main().catch(error=>{console.error('PACKAGED APP CHECK FAILED: '+error.message);process.exitCode=1;});
