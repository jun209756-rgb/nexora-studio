'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {registerProtocol,assetPath,rangeFor,CSP}=require('../src/main/protocol.cjs');

function fixture(t){
  const appPath=fs.mkdtempSync(path.join(os.tmpdir(),'muse-protocol-'));
  fs.mkdirSync(path.join(appPath,'dist','renderer'),{recursive:true});fs.mkdirSync(path.join(appPath,'assets'));
  fs.writeFileSync(path.join(appPath,'dist','renderer','index.html'),'<!doctype html><title>Local fixture</title>');
  fs.writeFileSync(path.join(appPath,'assets','app.js'),'window.testFixture=true;');
  const id='a'.repeat(64),video=path.join(appPath,id+'.mp4'),bytes=Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');fs.writeFileSync(video,bytes);
  let handle;registerProtocol({protocol:{handle:(name,fn)=>{assert.equal(name,'muse');handle=fn;}},appPath,media:{pathFor:key=>{if(key!==id)throw Error('missing');return video;}}});
  t.after(()=>fs.rmSync(appPath,{recursive:true,force:true}));
  return{appPath,id,bytes,handle,url:'muse://media/'+id};
}

test('static resources stay inside the installed renderer/assets roots and unsafe decoded paths fail',()=>{
  const root=path.resolve('fixture-app');
  assert.equal(assetPath(new URL('muse://app/index.html'),root),path.join(root,'dist','renderer','index.html'));
  assert.equal(assetPath(new URL('muse://app/assets/app.js'),root),path.join(root,'assets','app.js'));
  for(const value of ['muse://other/index.html','muse://app/%00anything','muse://app/%5cwindows','muse://app/%2e%2e%2fsecret'])assert.throws(()=>assetPath(new URL(value),root));
  const normalized=assetPath(new URL('muse://app/../../src/main/main.cjs'),root);assert.equal(normalized.startsWith(path.join(root,'dist','renderer')+path.sep),true);
});

test('byte ranges support full/suffix/open-ended reads and reject unsatisfiable or multi-range requests',()=>{
  assert.equal(rangeFor(null,100),null);assert.deepEqual(rangeFor('bytes=0-9',100),{start:0,end:9});
  assert.deepEqual(rangeFor('bytes=90-',100),{start:90,end:99});assert.deepEqual(rangeFor('bytes=-10',100),{start:90,end:99});
  assert.deepEqual(rangeFor('bytes=95-999',100),{start:95,end:99});
  for(const value of ['bytes=100-','bytes=20-19','bytes=-0','bytes=-','bytes=0-2,7-9','items=0-9'])assert.throws(()=>rangeFor(value,100));
  assert.throws(()=>rangeFor('bytes=0-',0));
});

test('media protocol streams the exact requested slice with CORS/Range headers for video and canvas',async t=>{
  const f=fixture(t),response=await f.handle(new Request(f.url,{headers:{range:'bytes=3-8',origin:'muse://app'}}));
  assert.equal(response.status,206);assert.equal(response.headers.get('content-type'),'video/mp4');
  assert.equal(response.headers.get('content-range'),'bytes 3-8/'+f.bytes.length);assert.equal(response.headers.get('content-length'),'6');
  assert.equal(response.headers.get('access-control-allow-origin'),'muse://app');assert.equal(response.headers.get('accept-ranges'),'bytes');
  assert.equal(response.headers.get('x-content-type-options'),'nosniff');assert.equal(await response.text(),'345678');
  const suffix=await f.handle(new Request(f.url,{headers:{range:'bytes=-3'}}));assert.equal(await suffix.text(),'xyz');
});

test('media HEAD and preflight responses do not emit file bodies; invalid ranges return 416',async t=>{
  const f=fixture(t),head=await f.handle(new Request(f.url,{method:'HEAD'}));assert.equal(head.status,200);assert.equal(head.headers.get('content-length'),String(f.bytes.length));assert.equal(await head.text(),'');
  const options=await f.handle(new Request(f.url,{method:'OPTIONS'}));assert.equal(options.status,204);assert.equal(options.headers.get('access-control-allow-headers'),'Range');assert.equal(await options.text(),'');
  const invalid=await f.handle(new Request(f.url,{headers:{range:'bytes=9999-'}}));assert.equal(invalid.status,416);assert.equal(invalid.headers.get('content-range'),'bytes */'+f.bytes.length);
});

test('protocol refuses wrong schemes, methods, arbitrary file paths, missing media and malformed IDs',async t=>{
  const f=fixture(t);
  assert.equal((await f.handle(new Request('https://app/index.html'))).status,403);
  assert.equal((await f.handle(new Request('muse://app/index.html',{method:'POST',body:'x'}))).status,403);
  assert.equal((await f.handle(new Request('muse://app/../../src/main/main.cjs'))).status,404);
  assert.equal((await f.handle(new Request('muse://media/'+('b'.repeat(64))))).status,404);
  assert.equal((await f.handle(new Request('muse://media/../../etc/passwd'))).status,404);
  const app=await f.handle(new Request('muse://app/index.html'));assert.equal(app.status,200);assert.equal(app.headers.get('content-security-policy'),CSP);assert.match(await app.text(),/Local fixture/);
});
