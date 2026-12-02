'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {fetchSafe, allowedURL, GOOGLE} = require('../src/main/network.cjs');
const {Vault} = require('../src/main/vault.cjs');
const {GoogleService} = require('../src/main/google.cjs');
const {MediaService} = require('../src/main/media.cjs');
const {AIService, evidence} = require('../src/main/ai.cjs');
const {openStore} = require('../src/main/store.cjs');
const {createDomain} = require('../src/main/domain.cjs');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKioAAAAASUVORK5CYII=', 'base64');
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {status, headers: {'content-type': 'application/json', ...headers}});
const plainStore = initial => {let state=structuredClone(initial);return {read:()=>structuredClone(state),update:(label,mutate)=>{const next=structuredClone(state);mutate(next);state=next;return structuredClone(state);}};};

test('cross-origin downloads remove credentials regardless of header case, and never forward a POST body', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => {seen.push({url: url.href, options});return seen.length === 1 ? new Response('', {status: 302, headers: {location: 'https://test.googleusercontent.com/asset'}}) : new Response('image');};
  const result = await fetchSafe('https://www.googleapis.com/drive/v3/files/test?alt=media', {hosts: GOOGLE, fetchImpl, headers: {AUTHORIZATION:'Bearer fixture-token', 'X-Goog-Api-Key':'fixture-key', Cookie:'fixture-cookie', 'X-Public':'keep'}});
  assert.equal(result.bytes.toString(), 'image');
  const headers = new Headers(seen[1].options.headers);
  for (const key of ['Authorization', 'X-Goog-Api-Key', 'Cookie']) assert.equal(headers.has(key), false);
  assert.equal(headers.get('x-public'), 'keep');
  let requests = 0;
  await assert.rejects(fetchSafe('https://oauth2.googleapis.com/token', {hosts: GOOGLE, method:'POST', body:'refresh_token=fixture', fetchImpl:async()=>{requests++;return new Response('', {status:307, headers:{location:'https://test.googleusercontent.com/token'}});}}), /请求正文/);
  assert.equal(requests, 1);
});

test('network blocks lookalike hosts, missing redirect locations and oversized streamed responses', async () => {
  assert.throws(() => allowedURL('https://drive.google.com.attacker.invalid/file', GOOGLE), /域名/);
  await assert.rejects(fetchSafe('https://drive.google.com/file', {hosts: GOOGLE, fetchImpl:async()=>new Response('',{status:302})}), /目标地址/);
  await assert.rejects(fetchSafe('https://drive.google.com/file', {hosts: GOOGLE, maxBytes:4, fetchImpl:async()=>new Response(Buffer.alloc(5))}), /上限/);
});

test('public Google Drive downloads use the allowed download host and tolerate literal percent signs in filenames', async t => {
  let requested;
  t.mock.method(globalThis,'fetch',async url=>{requested=url;return new Response(PNG,{headers:{'content-type':'image/png','content-disposition':'attachment; filename="100% photo.png"'}});});
  const google=new GoogleService({getKeys:()=>({})});
  const result=await google.download('https://drive.google.com/file/d/FILE_0123456789/view');
  assert.equal(requested.hostname,'drive.usercontent.google.com');assert.equal(result.name,'100% photo.png');assert.deepEqual(result.bytes,PNG);
});

test('explicit nonexistent Google Sheets gid fails instead of importing a different worksheet', async t => {
  let requests=0;t.mock.method(globalThis,'fetch',async()=>{requests++;return json({sheets:[{properties:{sheetId:0,title:'Wrong worksheet'}}]});});
  const google=new GoogleService({getKeys:()=>({driveToken:'fixture-token'})});
  await assert.rejects(google.sheetCSV('https://docs.google.com/spreadsheets/d/SHEET_0123456789/edit#gid=55'),/指定 gid/);
  assert.equal(requests,1);
});

function secureStorageFixture(){
  const key=crypto.randomBytes(32);let fail=false;
  return {isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=> 'test_encrypted_backend',setFail:value=>{fail=value;},
    encryptString:value=>{if(fail)throw Error('simulated encryption failure');const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv);return Buffer.concat([iv,cipher.update(value,'utf8'),cipher.final(),cipher.getAuthTag()]);},
    decryptString:bytes=>{const decipher=crypto.createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));decipher.setAuthTag(bytes.subarray(-16));return Buffer.concat([decipher.update(bytes.subarray(12,-16)),decipher.final()]).toString('utf8');}};
}
function vaultFixture(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'muse-vault-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const safe=secureStorageFixture();return {dir,safe,vault:new Vault({dataDir:dir,safeStorage:safe})};}

test('vault blank fields preserve credentials, explicit clear removes them, and encrypted data reopens', t => {
  const {dir,safe,vault}=vaultFixture(t);
  vault.saveAccount('account-1',{password:'fixture-long-password',totp:'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'});
  vault.saveKeys({groq:['fixture-groq-key-one','fixture-groq-key-two','fixture-groq-key-one']});
  vault.saveAccount('account-1',{password:'',totp:' '});vault.saveKeys({groq:''});
  assert.equal(vault.getAccount('account-1').password,'fixture-long-password');assert.equal(vault.getKeys().groq.length,2);
  assert.equal(fs.readFileSync(vault.path).includes(Buffer.from('fixture-long-password')),false);
  const reopened=new Vault({dataDir:dir,safeStorage:safe});assert.equal(reopened.getAccount('account-1').password,'fixture-long-password');
  reopened.saveAccount('account-1',{clear:['totp']});assert.equal(reopened.getAccount('account-1').totp,'');assert.equal(reopened.getAccount('account-1').password,'fixture-long-password');
  assert.throws(()=>vault.saveAccount('__proto__',{password:'fixture'}),/编号/);
  assert.equal(JSON.stringify(vault.status()).includes('fixture-long-password'),false);
});

test('vault encryption or decryption failure preserves the existing file and in-memory values', t => {
  const {dir,safe,vault}=vaultFixture(t);vault.saveAccount('account-1',{password:'old-fixture-password'});
  const bytes=fs.readFileSync(vault.path);safe.setFail(true);
  assert.throws(()=>vault.saveAccount('account-1',{password:'new-fixture-password'}),/encryption failure/);
  assert.deepEqual(fs.readFileSync(vault.path),bytes);assert.equal(vault.getAccount('account-1').password,'old-fixture-password');
  const unreadable=new Vault({dataDir:dir,safeStorage:secureStorageFixture()});assert.equal(unreadable.status().locked,true);assert.throws(()=>unreadable.readAll(),/无法解密/);
  assert.deepEqual(fs.readFileSync(vault.path),bytes);assert.equal(vault.redact('new-fixture-password'),'[已隐藏]');
});

test('OAuth JSON nested secrets and derived access tokens are redacted individually', t => {
  const {vault}=vaultFixture(t);vault.saveKeys({driveToken:JSON.stringify({refresh_token:'fixture-refresh-secret',client_id:'fixture-client-id',client_secret:'fixture-client-secret'})});
  vault.remember({access_token:'fixture-derived-token'});
  const raw='HTTP error fixture-refresh-secret; fixture-client-secret; fixture-derived-token; '+JSON.stringify({access_token:'unknown-but-labeled-secret'});
  const redacted=vault.redact(raw);for(const secret of ['fixture-refresh-secret','fixture-client-secret','fixture-derived-token','unknown-but-labeled-secret'])assert.equal(redacted.includes(secret),false);
});

async function mediaFixture(t,{download,videoThumbnail}={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'muse-media-test-')),store=await openStore({dataDir:dir}),domain=createDomain(store);
  t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
  const page=domain.saveEntity('pages',{id:'123456789',name:'Page'}),account=domain.saveEntity('accounts',{name:'Account'});domain.setBindings(page.id,[account.id]);
  const media=new MediaService({store,dataDir:dir,google:{download:download||(async()=>({bytes:PNG,name:'photo.png',mime:'image/png'}))},vault:{redact:x=>x},imageTools:{thumbnail:async bytes=>Buffer.concat([PNG,Buffer.from('thumbnail:'+crypto.createHash('sha256').update(bytes).digest('hex'))]),videoThumbnail:videoThumbnail||(async()=>{throw Error('fixture decoder missing');})},catalog:{items:[]}});
  const post=domain.saveEntity('posts',{foreign:'',zh:'中文仅供参考',drive:'FILE_0123456789'});
  const schedule=()=>domain.createJobs({entries:[{page:page.id,account:account.id,post:post.id,target:'@page'}],startAt:'2026-12-01T12:00:00Z',intervalMinutes:15,mode:'review'})[0];
  return {dir,store,domain,media,post,schedule};
}

test('Drive-only content downloads to local cache and propagates thumbnail to pending schedules without inventing caption', async t => {
  let downloads=0;const f=await mediaFixture(t,{download:async()=>{downloads++;return {bytes:PNG,name:'photo.png',mime:'image/png'};}}),job=f.schedule();
  const post=await f.media.ensurePost(f.post.id),saved=f.store.read().jobs.find(j=>j.id===job.id);
  assert.equal(post.foreign,'');assert.equal(saved.caption,'');assert.equal(saved.assetMedia,post.mediaId);assert.equal(saved.assetThumbMedia,post.thumbMedia);
  assert.deepEqual(fs.readFileSync(f.media.pathFor(post.mediaId)),PNG);assert.ok(fs.existsSync(f.media.pathFor(post.thumbMedia)));
  await f.media.ensurePost(post.id);assert.equal(downloads,1);
});

test('changed Drive content never replaces a pinned missing job asset and generates a fresh thumbnail', async t => {
  let bytes=PNG;const f=await mediaFixture(t,{download:async()=>({bytes,name:'photo.png',mime:'image/png'})});
  const original=await f.media.ensurePost(f.post.id),job=f.schedule();fs.unlinkSync(f.media.pathFor(original.mediaId));
  bytes=Buffer.concat([PNG,Buffer.from('different-drive-content')]);const updated=await f.media.ensurePost(f.post.id),saved=f.store.read().jobs.find(j=>j.id===job.id);
  assert.notEqual(updated.mediaId,original.mediaId);assert.notEqual(updated.thumbMedia,original.thumbMedia);
  assert.equal(saved.assetMedia,original.mediaId);assert.equal(saved.assetThumbMedia,original.thumbMedia);assert.throws(()=>f.media.pathFor(saved.assetMedia),/丢失/);
});

test('video thumbnail failure preserves downloaded media and retries only thumbnail generation', async t => {
  let downloads=0,attempts=0;const video=Buffer.concat([Buffer.alloc(4),Buffer.from('ftypisom'),Buffer.alloc(20)]);
  const f=await mediaFixture(t,{download:async()=>{downloads++;return {bytes:video,name:'video.mp4',mime:'video/mp4'};},videoThumbnail:async()=>{attempts++;throw Error('test codec unavailable');}});
  const first=await f.media.ensurePost(f.post.id);assert.equal(first.mediaSyncStatus,'partial');assert.ok(fs.existsSync(f.media.pathFor(first.mediaId)));
  await f.media.ensurePost(f.post.id);assert.equal(downloads,1);assert.equal(attempts,2);
});

test('a source edit during asynchronous media download cannot attach the old file to the new source', async t => {
  let finish;const response=new Promise(resolve=>{finish=resolve;});const f=await mediaFixture(t,{download:()=>response});
  const pending=f.media.ensurePost(f.post.id);f.domain.saveEntity('posts',{id:f.post.id,drive:'OTHER_0123456789'});finish({bytes:PNG,name:'old.png',mime:'image/png'});
  await assert.rejects(pending,/发生变化/);const current=f.store.read().posts[0];assert.equal(current.drive,'OTHER_0123456789');assert.equal(current.mediaId,undefined);
});

test('AI evidence preserves unknown counts and excludes unknown historical captions from attribution', async () => {
  const state={settings:{},pages:[{id:'111',name:'Page'}],groups:[],records:[{id:'r1',page:'111',post:'p1',target:'@page',likes:null,comments:0,shares:null,contentSnapshot:{known:false,caption:'This is NOT known historical text',zh:'也不确定'}},{id:'r2',page:'111',post:'p2',target:'@page',likes:10,comments:2,shares:1,contentSnapshot:{known:true,caption:'Real published caption',mime:'video/mp4'}}],analyses:[]};
  const rows=evidence(state);assert.equal(rows[0].likes,null);assert.equal(rows[0].comments,0);assert.equal(rows[0].caption,'');assert.equal(rows[0].historicalContentKnown,false);
  const store=plainStore(state),ai=new AIService({store,vault:{}});let prompt;ai.generate=async(provider,p)=>{prompt=p;return{model:'fixture',text:'fixture analysis'};};
  const analysis=await ai.analyze({recordIds:['r1']});assert.deepEqual(analysis.recordIds,['r1']);assert.match(prompt,/"likes":null/);assert.equal(prompt.includes('NOT known historical text'),false);assert.equal(store.read().analyses.length,1);
  store.update('',s=>{s.records[0].comments=null;});await assert.rejects(ai.analyze({recordIds:['r1']}),/尚无可用互动数据/);
});

test('Groq Retry-After HTTP date pauses requests without falling through to another key', async t => {
  let requests=0;t.mock.method(globalThis,'fetch',async()=>{requests++;return json({error:{message:'fixture rate limit'}},429,{'retry-after':new Date(Date.now()+120000).toUTCString()});});
  const ai=new AIService({store:plainStore({settings:{groqModel:'fixture-model'}}),vault:{getKeys:()=>({groq:['fixture-first-key','fixture-second-key']})}});
  await assert.rejects(ai.generate('groq','test'),/HTTP 429/);assert.ok(Number.isFinite(ai.blockedUntil));assert.ok(ai.blockedUntil>Date.now());
  await assert.rejects(ai.generate('groq','test'),/限流/);assert.equal(requests,1);
});

test('AI tags do not overwrite content edited during inference or claim unsaved updates', async () => {
  const store=plainStore({settings:{},posts:[{id:'p1',foreign:'Original',zh:'',aiLabel:true,mediaMime:'image/png'}]}),ai=new AIService({store,vault:{}});
  ai.generate=async()=>{store.update('',s=>{s.posts[0].foreign='Changed';});return {model:'fixture',text:'[{"id":"p1","tags":["Old tag"]}]'};};
  const result=await ai.tag({postIds:['p1']});assert.equal(result.updated,0);assert.equal(store.read().posts[0].aiTags,undefined);
});
