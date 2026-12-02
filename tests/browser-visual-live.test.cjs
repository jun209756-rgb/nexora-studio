'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {DEFAULT_PACE, operationPace, clickMarkerScript, installClickMarker, showVisualStep, visualClick, visualFill} = require('../src/main/browser-visual.cjs');

test('visual action pace is deterministic, bounded, and defaults to readable speed', () => {
  assert.equal(operationPace(), DEFAULT_PACE);
  assert.equal(operationPace(360), 360);
  assert.equal(operationPace(-10), 0);
  assert.equal(operationPace(5000), 1200);
  assert.equal(operationPace('broken'), DEFAULT_PACE);
});

test('visible click moves to the actual element center, shows the step, and performs exactly one real click', async () => {
  const actions = [], context = {addInitScript: async fn => {actions.push('install'); assert.equal(fn, clickMarkerScript);}};
  const page = {
    context: () => context,
    evaluate: async (_fn, label) => {actions.push(['hint',label]);},
    mouse: {move: async (x,y,options) => actions.push(['move',x,y,options.steps])},
  };
  const target = {
    scrollIntoViewIfNeeded: async () => actions.push('scroll'),
    boundingBox: async () => ({x:100,y:60,width:100,height:40}),
    click: async () => actions.push('click'),
  };
  await installClickMarker(context,null,{showClickIndicator:true});
  await visualClick(page,target,{settings:{showBrowserWindow:true,showClickIndicator:true,operationPaceMs:200},label:'点击发布',sleep:async ms => actions.push(['wait',ms])});
  assert.deepEqual(actions, ['install',['hint','点击发布'],'scroll',['move',150,80,16],['wait',200],'click']);
});

test('secret input values are not used as browser action labels or logged by the visual step', async () => {
  const labels=[], moves=[], context={addInitScript: async () => {}};
  const page={context:()=>context,evaluate:async (_fn,label)=>{labels.push(label)},mouse:{move:async (...args)=>moves.push(args)}};
  let captured='';
  const field={scrollIntoViewIfNeeded:async()=>{},boundingBox:async()=>({x:0,y:0,width:60,height:30}),click:async()=>{},fill:async value=>{captured=value}};
  await installClickMarker(context,null,{});
  await visualFill(page,field,'do-not-show-password',{settings:{operationPaceMs:0},label:'填写密码（内容隐藏）'});
  assert.equal(captured,'do-not-show-password');
  assert.ok(labels.length>0);
  assert.ok(labels.every(x=>!x.includes('do-not-show-password')));
  assert.equal(moves.length,1);
});

test('visible fill types character by character instead of instantly assigning the whole value', async () => {
  const labels = [], typed = [];
  let value = 'previous-value';
  const context = {addInitScript: async () => {}};
  const page = {context: () => context, evaluate: async (_fn, label) => {labels.push(label)}, mouse: {move: async () => {}}};
  const field = {
    scrollIntoViewIfNeeded: async () => {}, boundingBox: async () => ({x: 0, y: 0, width: 60, height: 30}), click: async () => {},
    pressSequentially: async (text, options) => {typed.push([text, options.delay]);value += text;},
    fill: async text => {assert.equal(text, '', 'only clearing may be instant');value = text;},
  };
  await installClickMarker(context, null, {});
  await visualFill(page, field, 'p@ssw0rd', {settings: {operationPaceMs: 280}, label: '填写密码（内容隐藏）'});
  assert.deepEqual(typed, [['p@ssw0rd', 56]]);
  assert.equal(value, 'p@ssw0rd');
  assert.ok(labels.every(x => !x.includes('p@ssw0rd')));
});

test('cannot clear an existing field: stop before typing instead of appending', async () => {
  let typed = false;
  const field = {fill: async () => {throw Error('field is read-only');}, pressSequentially: async () => {typed = true;}};
  await assert.rejects(visualFill({}, field, 'new value', {settings: {showBrowserWindow:false, operationPaceMs:280}}), /read-only/);
  assert.equal(typed, false);
});

test('visible fill falls back to instant fill when the driver cannot type sequentially', async () => {
  const context = {addInitScript: async () => {}};
  const page = {context: () => context, evaluate: async () => {}, mouse: {move: async () => {}}};
  let captured = '';
  const field = {scrollIntoViewIfNeeded: async () => {}, boundingBox: async () => ({x: 0, y: 0, width: 60, height: 30}), click: async () => {}, fill: async value => {captured = value;}};
  await installClickMarker(context, null, {});
  await visualFill(page, field, 'fallback-text', {settings: {operationPaceMs: 280}, label: '填写内容'});
  assert.equal(captured, 'fallback-text');
});
test('long caption fills once within the short locator timeout and keeps exact text', async () => {
  const caption='视频正文 '.repeat(55);
  let value='旧草稿',typed=0;
  const field={fill:async (text,options)=>{value=text;assert.equal(options.timeout,30000);},pressSequentially:async()=>{typed++;throw Error('slow typing must not run');}};
  await visualFill({},field,caption,{settings:{showBrowserWindow:false,operationPaceMs:280},label:'填写发帖内容'});
  assert.equal(value,caption);assert.equal(typed,0);
});

test('disabled or mock-only click indicators do not evaluate page scripts and still submit once', async () => {
  const page={evaluate:async()=>{throw Error('should not evaluate')},mouse:{move:async()=>{throw Error('should not move')}}};
  const target={click:async()=>{target.count++},count:0};
  assert.equal(await installClickMarker({},page,{showClickIndicator:true}),false);
  await visualClick(page,target,{settings:{showBrowserWindow:false,showClickIndicator:false}});
  await showVisualStep(page,'test',{showClickIndicator:true});
  assert.equal(target.count,1);
});
