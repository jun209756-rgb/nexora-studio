import test from 'node:test';
import assert from 'node:assert/strict';
import {zonedInput,zonedISO,displayDate} from './time.mjs';

test('排帖时间按工作区时区转换，与运行电脑时区无关',()=>{
  assert.equal(zonedISO('2026-12-04T21:15','Europe/Athens'),'2026-12-04T19:15:00.000Z');
  assert.equal(zonedInput('2026-12-04T19:15:00.000Z','Europe/Athens'),'2026-12-04T21:15');
  assert.equal(zonedISO('2026-07-08T21:15','Europe/Athens'),'2026-07-08T18:15:00.000Z');
});
test('支持包含四十五分钟偏移的时区',()=>{
  assert.equal(zonedISO('2026-07-08T10:15','Asia/Kathmandu'),'2026-07-08T04:30:00.000Z');
});
test('拒绝春季夏令时中不存在的本地时间',()=>{
  assert.throws(()=>zonedISO('2026-03-29T03:30','Europe/Athens'),/不存在/);
});
test('拒绝秋季夏令时回拨的二义时间',()=>{
  assert.throws(()=>zonedISO('2026-10-25T03:30','Europe/Athens'),/重复时段/);
});
test('夏令时边界前后的明确时间都正确转换',()=>{
  assert.equal(zonedISO('2026-03-29T02:30','Europe/Athens'),'2026-03-29T00:30:00.000Z');
  assert.equal(zonedISO('2026-03-29T04:30','Europe/Athens'),'2026-03-29T01:30:00.000Z');
  assert.equal(zonedISO('2026-10-25T04:30','Europe/Athens'),'2026-10-25T02:30:00.000Z');
});
test('非日期和缺少时间不能被默默归一化为可用排帖',()=>{
  assert.throws(()=>zonedISO('2026-02-30T10:30','UTC'),/不存在/);
  assert.throws(()=>zonedISO('2026-12-04','UTC'),/完整/);
  assert.throws(()=>zonedISO('','UTC'),/完整/);
  assert.equal(displayDate(undefined),'—');
  assert.equal(displayDate('not a date'),'—');
});
