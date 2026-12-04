'use strict';
// V8.1.11 集成测试: 总协调接线部分 (Lane A/B/C1/C2 各自的测试已覆盖
// 各路逻辑; 这里只测接线点本身)。
// 本机无浏览器、无真实账号, 全部为代码级测试, 不冒充真实执行。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const {templates, aliases, parseImport} = require('../src/main/imports.cjs');
const {createDomain, defaultState} = require('../src/main/domain.cjs');

test('V8.1.11 集成: 小组导入模板与别名含小组总人数', () => {
  assert.ok(templates.groups.headers.includes('小组总人数'));
  assert.ok(templates.groups.fields.includes('memberCount'));
  assert.ok(aliases.groups.memberCount.includes('小组总人数'));
  assert.ok(aliases.groups.memberCount.includes('memberCount'));
});

test('V8.1.11 集成: 小组导入解析千位分隔符与缩写为数值, 未知为 null 绝不为 0', () => {
  const csv = '小组ID,小组名称,小组链接,小组总人数\n111,甲组,https://www.facebook.com/groups/111,"6,898"\n222,乙组,https://www.facebook.com/groups/222,6.9k\n333,丙组,https://www.facebook.com/groups/333,\n444,丁组,https://www.facebook.com/groups/444,写错了\n';
  const parsed = parseImport('groups', csv);
  assert.equal(parsed.errors.length, 0, JSON.stringify(parsed.errors));
  assert.equal(parsed.rows.length, 4);
  assert.equal(parsed.rows[0].memberCount, 6898);
  assert.equal(parsed.rows[1].memberCount, 6900);
  assert.equal(parsed.rows[2].memberCount, null);
  // 无法解析的人数按未知处理 (null), 不阻塞整批导入, 也不写成 0。
  assert.equal(parsed.rows[3].memberCount, null);
  // 同一小组再次导入按 ID 匹配更新, 不重复创建。
  const s = defaultState();
  const domain = createDomain({read: () => s, update: (_label, fn) => fn(s)});
  const first = domain.importEntities('groups', parsed.rows);
  assert.equal(first.length, 4);
  const again = domain.importEntities('groups', [{id: '111', name: '甲组', url: 'https://www.facebook.com/groups/111', memberCount: 7000}]);
  assert.equal(again.length, 1);
  assert.equal(s.groups.length, 4);
  assert.equal(s.groups.find(g => g.id === '111').memberCount, 7000);
});

test('V8.1.11 集成: settings:save 接受 groupsViewMode, 非法值回落到 card', () => {
  const s = defaultState();
  const domain = createDomain({read: () => s, update: (_label, fn) => fn(s)});
  const saved = domain.saveSettings({groupsViewMode: 'list'});
  assert.equal(saved.groupsViewMode, 'list');
  assert.equal(domain.saveSettings({groupsViewMode: 'bogus'}).groupsViewMode, 'card');
  assert.equal(defaultState().settings.groupsViewMode, 'card');
});

test('V8.1.12 集成: preload 白名单与 main.cjs 只有 collect:test-single，env-check 已删', () => {
  const preload = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');
  assert.ok(preload.includes("'collect:test-single'"), 'preload 缺 collect:test-single');
  assert.ok(!preload.includes('collect:env-check'), 'preload 仍有 collect:env-check');
  const main = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  assert.ok(main.includes("case 'collect:test-single':"), 'main.cjs 缺 collect:test-single');
  assert.ok(!main.includes("case 'collect:env-check':"), 'main.cjs 仍有 collect:env-check');
  assert.ok(main.includes('browser.collectSingle'), 'main.cjs 未调 browser.collectSingle');
  assert.ok(!main.includes('collectSingleViaPython'), 'main.cjs 仍调 Python 单条采集');
  assert.ok(!main.includes('checkPythonEnv'), 'main.cjs 仍调 Python 环境检测');
});

test('V8.1.12 集成: 打包配置已去掉 Python 采集脚本 (files + asarUnpack)，脚本文件已删', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.52', '版本号已升级至 8.1.44');
  assert.ok(!pkg.build.files.includes('scripts/collect/fb_public_collect.py'), 'build.files 仍有采集脚本');
  assert.ok(!pkg.build.asarUnpack.includes('scripts/collect/fb_public_collect.py'), 'asarUnpack 仍有采集脚本');
  assert.ok(!fs.existsSync(path.join(ROOT, 'scripts/collect/fb_public_collect.py')), '采集脚本仍存在');
  assert.ok(!fs.existsSync(path.join(ROOT, 'src/main/python-collect.cjs')), 'python-collect.cjs 仍存在');
});

test('V8.1.12 集成: browser.cjs 采集只走账号浏览器，Python/匿名路径已删', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/browser.cjs'), 'utf8');
  assert.ok(!src.includes("require('./python-collect.cjs')"), 'browser.cjs 仍引入 python-collect');
  assert.ok(!src.includes('collectViaPython'), 'browser.cjs 仍有 Python 批量采集');
  assert.ok(!src.includes('collectPostMetrics'), 'browser.cjs 仍有匿名 fetch 采集');
  assert.ok(src.includes('ensureCollectBrowser'), 'browser.cjs 缺会话复用校验');
  assert.ok(src.includes('collectSingleViaAccount'), 'browser.cjs 缺单条测试复用');
  assert.ok(src.includes('extractPartialMetrics'), '浏览器内页面解析补采被误删');
});

test('V8.1.11 集成: SchedulePostModal 已显示小组人数与排序 (C2 §5)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/Publishing.jsx'), 'utf8');
  assert.ok(src.includes("from './groups-library.mjs'"), 'Publishing.jsx 未引入 groups-library.mjs');
  assert.ok(src.includes('compareGroups(a,b,groupSort,stats)'), '小组列表未按人数排序');
  assert.ok(src.includes('formatMemberCount(target)'), '小组行未显示总人数');
  assert.ok(src.includes('已发布 {stats.publishedCount.get(target.id)||0} 次'), '小组行未显示已发布次数');
});
