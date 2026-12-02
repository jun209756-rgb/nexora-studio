'use strict';
// V8.1.9 热修复回归测试: V8.1.8 打开配置中心即白屏崩溃
// "durationToDisplay is not defined"。
// 根因: Settings.jsx 调用了 time.mjs 导出的多个名字
// (durationToDisplay / durationToMs / durationConvert /
// buildPublishSettingsPatch / PUBLISH_SETTINGS_DEFAULTS /
// MAX_PREFLIGHT_PAGE_LOAD_WAIT_MS / MAX_PREFLIGHT_CONTENT_WAIT_MS /
// MAX_POST_PUBLISH_CHECK_WAIT_MS / MAX_MANUAL_WAIT_MS),
// 但 import 行只写了 displayDate。Vite 构建不会报错(未定义变量
// 只在运行时抛错), 旧测试也不覆盖渲染层, 所以直到用户在
// Windows 上点开配置中心才暴露。
// 本测试做两件事:
//   1. 锁定 Settings.jsx 必须从 './time.mjs' 导入上述全部名字;
//   2. 全面扫描 src/renderer/*.jsx/*.mjs: 任何文件用到某个本地
//      模块导出的名字, 就必须 import 它(或在文件内自行定义、
//      或经 export...from 再导出), 防止同类"漏 import 导致白屏"
//      再次发生。扫描时先去掉注释与字符串字面量(模板字面量
//      保留 ${} 内的代码), 避免注释/文案里的同名词误报。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RENDERER = path.join(__dirname, '..', 'src', 'renderer');

function read(file) { return fs.readFileSync(path.join(RENDERER, file), 'utf8'); }

// 去注释与字符串, 但保留模板字面量 ${} 内的代码。
function stripNonCode(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^\w$:'"\\/])\/\/[^\n]*/g, '$1')
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, ' ')
    .replace(/`(?:\\.|[^`\\])*`/g, match => {
      const parts = [...match.matchAll(/\$\{([^}]*)\}/g)].map(m => m[1]);
      return parts.length ? ' ' + parts.join(' ') + ' ' : ' ';
    });
}

function exportedNames(src) {
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const n of m[1].split(',')) {
      const parts = n.trim().split(/\s+as\s+/);
      if (parts[0]) names.add((parts[1] || parts[0]).trim());
    }
  }
  return names;
}

function importedNames(src) {
  const names = new Set();
  // import {a, b} from '...' 与 export {a, b} from '...' 都算引入。
  for (const m of src.matchAll(/(?:import|export)\s*\{([^}]+)\}\s*from\s*['"][^'"]+['"]/g)) {
    for (const n of m[1].split(',')) {
      const parts = n.trim().split(/\s+as\s+/);
      if (parts[0]) names.add((parts[1] || parts[0]).trim());
    }
  }
  return names;
}

function localNames(src) {
  const names = new Set();
  const code = stripNonCode(src);
  for (const m of code.matchAll(/(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  // const {a, b} = ... 解构定义。
  for (const m of code.matchAll(/(?:const|let|var)\s*\{([^}]+)\}\s*=/g)) {
    for (const n of m[1].split(',')) {
      const parts = n.trim().split(/\s*[:=]\s*/);
      if (parts[0]) names.add(parts[0].trim());
    }
  }
  return names;
}

function findMissingImports() {
  const files = fs.readdirSync(RENDERER).filter(f => /\.(jsx|mjs)$/.test(f) && !f.endsWith('.test.mjs'));
  const modules = {};
  for (const f of files) modules['./' + f] = exportedNames(read(f));
  const violations = [];
  for (const f of files) {
    const src = read(f);
    const code = stripNonCode(src);
    const imported = importedNames(src);
    const local = localNames(src);
    for (const [mod, names] of Object.entries(modules)) {
      if (mod === './' + f) continue;
      for (const name of names) {
        if (imported.has(name) || local.has(name)) continue;
        const re = new RegExp('(^|[^\\w$."\'`])' + name.replace(/\$/g, '\\$') + '\\b');
        if (re.test(code)) violations.push(`${f}: uses ${name} from ${mod} WITHOUT import`);
      }
    }
  }
  return violations;
}

const SETTINGS_TIME_IMPORTS = [
  'displayDate', 'durationToDisplay', 'durationToMs', 'durationConvert',
  'buildPublishSettingsPatch', 'PUBLISH_SETTINGS_DEFAULTS',
  'MAX_PREFLIGHT_PAGE_LOAD_WAIT_MS', 'MAX_PREFLIGHT_CONTENT_WAIT_MS',
  'MAX_POST_PUBLISH_CHECK_WAIT_MS', 'MAX_MANUAL_WAIT_MS',
];

// V8.1.10: V8.1.9 的热修复只补了 time.mjs 的 9 个名字, 漏了
// Settings.jsx 第 171 行用的 useRef (autoSaveTimer) 与第 184 行用
// 的 useCallback (autoSave) —— React 导入行只有 {useState,
// useEffect}, 配置中心在 V8.1.9 上仍然白屏, 新诊断
// MusePublish-diagnostics-2026-11-29T11-13-41.json 里 11:05:48 /
// 11:05:56 / 11:06:31 三条 [error] 界面错误全是
// "ReferenceError: useRef is not defined" (版本 8.1.9)。
// 下面的扫描覆盖全部 .jsx: 文件里实际调用的每个 React Hook
// (含 createContext) 都必须在 react 导入里, 识别
// `import React, {useState, ...} from 'react'` 与
// `import {useState} from 'react'` 两种写法, 以及 `React.useRef`
// 这种写法 (此时须有 React 默认导入或 `import * as React`)。
const REACT_HOOKS = [
  'useState', 'useEffect', 'useRef', 'useMemo', 'useCallback',
  'useContext', 'useLayoutEffect', 'useReducer', 'useId',
  'useTransition', 'useDeferredValue', 'useSyncExternalStore',
  'useInsertionEffect', 'createContext',
];

function reactImport(src) {
  const names = new Set();
  let hasDefault = false, hasNamespace = false;
  for (const m of src.matchAll(/import\s+([^;]+?)\s+from\s*['"]react['"]/g)) {
    const clause = m[1].trim();
    if (/^\*\s+as\s+[A-Za-z_$][\w$]*/.test(clause)) { hasNamespace = true; continue; }
    if (/^[A-Za-z_$][\w$]*\s*(,|$)/.test(clause)) hasDefault = true;
    const braced = clause.match(/\{([^}]*)\}/);
    if (braced) for (const n of braced[1].split(',')) {
      const parts = n.trim().split(/\s+as\s+/);
      if (parts[0]) names.add((parts[1] || parts[0]).trim());
    }
  }
  return {names, hasDefault, hasNamespace};
}

function findMissingHookImports() {
  const files = fs.readdirSync(RENDERER).filter(f => /\.jsx$/.test(f));
  const violations = [];
  for (const f of files) {
    const src = read(f);
    const code = stripNonCode(src);
    const {names, hasDefault, hasNamespace} = reactImport(src);
    for (const hook of REACT_HOOKS) {
      const bare = new RegExp('(^|[^\\w$.])' + hook + '\\s*\\(');
      if (bare.test(code) && !names.has(hook)) {
        violations.push(`${f}: uses ${hook}() WITHOUT importing it from 'react'`);
      }
      const viaReact = new RegExp('React\\.' + hook + '\\s*\\(');
      if (viaReact.test(code) && !hasDefault && !hasNamespace) {
        violations.push(`${f}: uses React.${hook}() WITHOUT importing React`);
      }
    }
    // React.Component / React.Fragment 等非 Hook 用法同样需要 React 导入。
    if (/React\.[A-Za-z_$][\w$]*/.test(code) && !hasDefault && !hasNamespace) {
      violations.push(`${f}: uses React.* WITHOUT importing React`);
    }
  }
  return violations;
}

test('V8.1.9: Settings.jsx 必须导入 time.mjs 的全部时间设置名字（白屏回归）', () => {
  const timeSrc = read('time.mjs');
  const exported = exportedNames(timeSrc);
  for (const name of SETTINGS_TIME_IMPORTS) {
    assert.ok(exported.has(name), `time.mjs 必须导出 ${name}`);
  }
  const settingsSrc = read('Settings.jsx');
  const importLine = settingsSrc.match(/import\s*\{([^}]+)\}\s*from\s*['"]\.\/time\.mjs['"]/);
  assert.ok(importLine, 'Settings.jsx 必须从 ./time.mjs 导入');
  const names = importLine[1].split(',').map(s => s.trim());
  for (const name of SETTINGS_TIME_IMPORTS) {
    assert.ok(names.includes(name), `Settings.jsx 的 time.mjs 导入里缺少 ${name}，实际为: ${names.join(', ')}`);
  }
  // 这些函数在 Settings.jsx 里确实被调用（不是死导入）。
  for (const name of ['durationToDisplay', 'durationToMs', 'durationConvert', 'buildPublishSettingsPatch']) {
    assert.ok((settingsSrc.match(new RegExp(name + '\\(', 'g')) || []).length >= 1, `Settings.jsx 应调用 ${name}`);
  }
});

test('V8.1.9: 渲染层不得有任何漏 import 的本地模块引用', () => {
  const violations = findMissingImports();
  assert.deepEqual(violations, [], '发现漏 import 的引用:\n' + violations.join('\n'));
});

test('V8.1.10: Settings.jsx 必须导入 useRef 与 useCallback（V8.1.9 白屏回归）', () => {
  const settingsSrc = read('Settings.jsx');
  const {names} = reactImport(settingsSrc);
  for (const hook of ['useRef', 'useCallback']) {
    assert.ok(names.has(hook), `Settings.jsx 的 react 导入里缺少 ${hook}`);
  }
  // 这两个 Hook 在 Settings.jsx 里确实被调用（不是死导入）。
  assert.ok(/useRef\s*\(/.test(settingsSrc), 'Settings.jsx 应调用 useRef（autoSaveTimer）');
  assert.ok(/useCallback\s*\(/.test(settingsSrc), 'Settings.jsx 应调用 useCallback（autoSave）');
});

test('V8.1.10: 渲染层每个 .jsx 用到的 React Hook 必须从 react 导入', () => {
  const violations = findMissingHookImports();
  assert.deepEqual(violations, [], '发现漏 import 的 React Hook:\n' + violations.join('\n'));
});
