'use strict';

// This deliberately small packaging gate uses real SQLite and real files.
// The complete development suite is available separately through test_all.bat.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const {openStore} = require('../src/main/store.cjs');
const {createDomain} = require('../src/main/domain.cjs');
const {createBackups} = require('../src/main/backups.cjs');

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'Muse V7 自检 '));
  let store;
  try {
    store = await openStore({dataDir:directory});
    let domain = createDomain(store);
    domain.saveEntity('pages',{id:'100000000000007',name:'SQLite restart verification'});
    domain.saveEntity('posts',{foreign:'Exact caption\n第二行',zh:'中文参考'});
    assert.equal(store.health().ok,true);
    assert.ok(fs.readFileSync(store.filename).subarray(0,16).equals(Buffer.from('SQLite format 3\0')));
    const first = store.read();
    store.close();
    store = await openStore({dataDir:directory});
    domain = createDomain(store);
    assert.equal(store.read().pages[0].name,'SQLite restart verification');
    assert.equal(store.read().posts[0].foreign,'Exact caption\n第二行');
    const archive = path.join(directory,'selftest.musebackup');
    const backups = createBackups({store,dataDir:directory});
    await backups.exportTo(archive);
    domain.saveEntity('pages',{id:'100000000000007',name:'Changed'});
    await backups.importFrom(archive);
    assert.equal(store.read().pages[0].name,first.pages[0].name);
    assert.equal(store.health().ok,true);
    console.log('Self-test passed: real SQLite write, close/reopen, Unicode path and backup restore.');
  } finally {
    if (store) store.close();
    try { fs.rmSync(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100}); }
    catch (error) {
      // Antivirus can briefly hold a harmless test file on Windows. Do not turn
      // a successful persistence check into the former startup.log cleanup bug.
      console.warn('Temporary self-test directory could not yet be removed: ' + directory + '\n' + error.message);
    }
  }
}
const timeout = setTimeout(()=>{
  console.error('SELF-TEST FAILED: exceeded 30 real seconds while checking local SQLite files.');
  process.exit(1);
},30000);
main().catch(error=>{console.error('SELF-TEST FAILED: ' + (error.stack || error.message));process.exitCode=1;}).finally(()=>clearTimeout(timeout));
