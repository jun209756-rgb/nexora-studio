'use strict';
// V8.1.24: Reels 登录确认与“下一页”、专页主页防重复、4–8 小时快捷排帖、表格“导入日志”回写。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {parseImport, commitImport, buildImportLogEntries, columnLetter, IMPORT_LOG_HEADER, templates} = require('../src/main/imports.cjs');
const {QUICK_SCHEDULE_OPTIONS, computeQuickStartTime} = require('../src/main/domain.cjs');

test('V8.1.24: Reels 创建页不再因“缺少首页导航”误判未登录，并支持“下一页”/“添加视频”/Reels 详情核查', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'browser.cjs'), 'utf8');
  assert.ok(src.includes('async function confirmReelsSession('));
  assert.ok(src.includes('async function findReelButton('));
  assert.ok(src.includes("await confirmReelsSession(task, page, context, a, '打开 Reels 创建页时');"));
  assert.ok(src.includes("await confirmReelsSession(task, page, context, a, '提交 Reels 前');"));
  assert.ok(!src.includes("throw new UserActionError('打开 Reels 创建页时登录状态未确认，已停止发布。');"));
  const m = src.match(/const nextRe = (\/.*\/i);/);
  const nextRe = eval(m[1]);
  for (const label of ['下一页', '下一步', 'Next', 'Next page', '继续']) assert.ok(nextRe.test(label), label);
  assert.ok(!nextRe.test('发布'));
  assert.ok(src.includes('await fillReelCaption();'), '第一页先填文案');
  assert.ok(src.includes('if (shareBtn && (descBox || reelCaptionFilled || !caption.trim())) break;'), '到达发布步即停');
  assert.ok(src.includes('点击“添加视频”并选择 Reels 视频素材'), '支持点击添加视频触发 filechooser');
  assert.ok(src.includes("matchedVia = 'reel-page-author'"), 'Reels 播放器页支持页面级身份核查');
  assert.ok(src.includes('标记你的内容'), 'AI 标签按钮兼容“标记你的内容”');
});

test('V8.1.24: 安排发布时间新增 4–8 小时后', () => {
  for (const [id, label] of [['240', '4小时后'], ['300', '5小时后'], ['360', '6小时后'], ['420', '7小时后'], ['480', '8小时后']]) {
    const o = QUICK_SCHEDULE_OPTIONS.find(x => x.id === id);
    assert.ok(o, id); assert.equal(o.label, label);
  }
  assert.equal(computeQuickStartTime({option: '480', nowMs: Date.parse('2026-11-30T10:00:00Z')}).time, '2026-11-30T18:00:00.000Z');
  const pub = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Publishing.jsx'), 'utf8');
  for (const label of ['4小时后', '5小时后', '6小时后', '7小时后', '8小时后']) assert.ok(pub.includes(label), label);
});

test('V8.1.24: 每个板块表头最后一列均为“导入日志”（帖文库在 L 列），并记录行号生成日志', () => {
  for (const kind of ['pages', 'groups', 'accounts', 'posts', 'backgrounds']) {
    assert.equal(templates[kind].headers.at(-1), IMPORT_LOG_HEADER, kind + ' 最后一列必须是导入日志');
  }
  // 帖文库模板 A–K 共 11 数据列（J 置顶留言、K 备注）+ 第 12 列（索引 11 = L 列）为“导入日志”
  assert.equal(columnLetter(templates.posts.headers.indexOf(IMPORT_LOG_HEADER)), 'L');
  assert.equal(columnLetter(0), 'A'); assert.equal(columnLetter(25), 'Z'); assert.equal(columnLetter(26), 'AA');
  const csv = [templates.posts.headers.join(','), 'G,Hello,,,,,,,,,,', ',,,,,,,,,,,', 'G,World,,,,,,,,,,', ',,,,,,,,,,,✅ 残留日志'].join('\r\n');
  const parsed = parseImport('posts', csv);
  assert.deepEqual(parsed.errors, [], '只残留导入日志的空行应自动跳过');
  assert.deepEqual(parsed.rowSheetRows, [2, 4]);
  const saved = {rows: [{id: 'post_a'}, {id: 'post_b'}], rowStatuses: ['added', 'updated']};
  const entries = buildImportLogEntries({parsed, saved, stamp: '2026-11-30 13:20'});
  assert.deepEqual(entries.map(e => e.row), [2, 4]);
  assert.match(entries[0].message, /^✅ 已导入 2026-11-30 13:20 · post_a$/);
  assert.match(entries[1].message, /^🔄 已更新 /);
  assert.equal(IMPORT_LOG_HEADER, '导入日志');
  // 表格里已有“导入日志”列时，重新导入会忽略它
  const again = parseImport('posts', [templates.posts.headers.join(','), 'G,Hello,,,,,,,,,,✅ 已导入'].join('\r\n'));
  assert.deepEqual(again.errors, []);
  assert.equal(again.rows[0].foreign, 'Hello');
});

test('V8.1.24: 导入出错时导入日志标出失败行和未导入行', () => {
  const parsed = {rowSheetRows: [2, 3], errors: [{row: 4, sheetRow: 4, message: '背景样式 ID 无效'}]};
  const entries = buildImportLogEntries({parsed, stamp: 'T', error: 'x'});
  assert.ok(entries.some(e => e.row === 4 && /❌ 导入失败 T · 背景样式 ID 无效/.test(e.message)));
  assert.ok(entries.some(e => e.row === 2 && /未导入/.test(e.message)));
});

test('V8.1.24: commitImport 返回每行新增/更新状态；主进程只在“从表格读取”时回写', () => {
  const rows = [{id: 'a'}, {id: 'b'}];
  const domain = {store: {read: () => ({posts: [{id: 'b'}]})}, importEntities: (kind, input) => input};
  const r = commitImport(domain, 'posts', {rows, errors: []});
  assert.deepEqual(r.rowStatuses, ['added', 'updated']);
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.cjs'), 'utf8');
  assert.ok(main.includes('p.writeSheetLog===true'));
  assert.ok(main.includes('google.writeImportLog('));
  const google = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'google.cjs'), 'utf8');
  assert.ok(google.includes('async writeImportLog('));
  assert.ok(google.includes("https://www.googleapis.com/auth/spreadsheets'"), '服务账号需要表格写权限');
  const forms = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Forms.jsx'), 'utf8');
  assert.ok(forms.includes('writeSheetLog:preview?.fromSheet===true'));
});
