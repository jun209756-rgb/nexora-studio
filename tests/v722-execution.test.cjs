'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {inspectLogin, createBrowserService} = require('../src/main/browser.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');
const {createScheduler} = require('../src/main/scheduler.cjs');

function locator(visible = false) {
  return {count: async () => visible ? 1 : 0, nth() {return this;}, isVisible: async () => visible};
}
function makeLoginPage({cookie = '501', localized = true, authenticated = false, url = 'https://www.facebook.com/' } = {}) {
  const page = {
    url: () => url,
    locator: selector => selector === 'body'
      ? {innerText: async () => 'Манастир Тумане у мом срцу · Најновије објаве'}
      : selector === SELECTORS.authenticated ? locator(authenticated)
      : selector === '[role="navigation"],nav' ? locator(localized)
      : selector === '[role="main"],main,[role="feed"]' ? locator(localized)
      : selector.startsWith('a[href^="/groups/"]') ? locator(localized) : locator(false),
  };
  const context = {cookies: async () => cookie ? [{name: 'c_user', value: cookie}] : []};
  return {page, context};
}

test('Serbian Cyrillic logged-in shell with matching c_user is accepted without English labels', async () => {
  const {page, context} = makeLoginPage();
  const result = await inspectLogin(page, context, '501');
  assert.equal(result.state, 'authenticated');
  assert.equal(result.identityMatched, true);
});

test('different FB account ID is never silently treated as authorized', async () => {
  const {page, context} = makeLoginPage({cookie: '999'});
  const result = await inspectLogin(page, context, '501');
  assert.equal(result.state, 'wrong_account');
});

test('stale cookie without a signed-in UI does not count as verified', async () => {
  const {page, context} = makeLoginPage({localized: false});
  assert.equal((await inspectLogin(page, context, '501')).state, 'unknown');
});

test('a different due post runs even when another job needs review; old job never auto-retries', async () => {
  const now = Date.parse('2026-11-28T09:00:00Z');
  const jobs = [
    {id:'uncertain',page:'p1',post:'post1',account:'acct',target:'@page',status:'needs_review',submissionAttemptedAt:'2026-11-28T08:50:00Z',time:'2026-11-28T08:50:00Z'},
    {id:'new',page:'p1',post:'post2',account:'acct',target:'@page',status:'queued',mode:'automatic',time:'2026-11-28T08:55:00Z'},
  ];
  let state = {jobs, bindings:[{page:'p1',account:'acct'}],pools:[],records:[]};
  const store = {read:()=>structuredClone(state),update:(_label,fn)=>{state=structuredClone(state);fn(state);}};
  const requests = [];
  const browser = {listTasks:()=>[],prepare:(id,args)=>{requests.push({id,...args});store.update('',s=>{s.jobs.find(j=>j.id===id).status='running';});},cancel:()=>{}};
  const scheduler = createScheduler({store,browser,now:()=>now,autoTick:false});
  scheduler.start(['new']); await scheduler.tick();
  assert.deepEqual(requests,[{id:'new',submit:true}]);
  assert.equal(store.read().jobs.find(j=>j.id==='uncertain').status,'needs_review');
  scheduler.close();
});

test('persistent browser chooses the last signed-in Facebook tab rather than about:blank', async (t) => {
  const context = new EventEmitter();
  const visits = [];
  const fakePage = (origin) => ({url:()=>origin, bringToFront:async()=>{visits.push(origin);},goto:async()=>{},
    locator:()=>locator(false),getByRole:()=>locator(false),
    evaluate:async()=>{},isClosed:()=>false});
  const blank = fakePage('about:blank');
  const fb = fakePage('https://www.facebook.com/');
  Object.assign(context,{pages:()=>[blank,fb],newPage:async()=>fakePage('about:blank'),setDefaultTimeout:()=>{},close:async()=>{context.emit('close');}});
  const data = {accounts:[{id:'a',email:'sample@example.invalid',fbid:'501'}],pages:[],groups:[],posts:[],jobs:[],records:[],bindings:[],pools:[],settings:{showBrowserWindow:true}};
  const store = {read:()=>structuredClone(data),update:(_name,fn)=>fn(data)};
  const {mkdtempSync,rmSync} = require('node:fs');
  const {tmpdir} = require('node:os');
  const {join} = require('node:path');
  const folder = mkdtempSync(join(tmpdir(),'muse-722-'));
  const service = createBrowserService({store,vault:{getAccount:async()=>({}),redact:s=>s},dataDir:folder,media:{},launchContext:async()=>context,sleep:async()=>{}});
  t.after(async()=>{await service.close();rmSync(folder,{recursive:true,force:true});});
  const task = await service.waitForTask(service.open('a').taskId);
  assert.equal(task.status,'succeeded');
  assert.equal(visits.at(-1),'https://www.facebook.com/');
});
