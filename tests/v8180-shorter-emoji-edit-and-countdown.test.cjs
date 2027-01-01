'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pkg = require('../package.json');
const {
  editFacebookPostInBrowser,
  captionsMatchForEdit,
  readEditorText,
} = require('../src/main/browser-post-actions.cjs');

test('V8.1.84 版本号为 8.1.84', () => {
  assert.equal(pkg.version, '8.1.84');
});

test('V8.1.84 长文案改短为纯表情（✝️✝️）不依赖 fill() 且通过真实键击激活灰色保存按钮', async () => {
  const originalLong = '这是一段很长的原始帖文文案，包含很多字符和换行。\n第二行原始正文内容，远大于两个表情符号的长度。';
  let editorText = originalLong;
  let dialogOpen = true;
  let fillCalled = 0;
  let keyboardTyped = [];
  let saveActivated = false;
  let saveClicked = false;

  const editor = {
    isVisible: async () => dialogOpen,
    getAttribute: async name => (name === 'aria-label' ? '编辑帖子正文' : ''),
    click: async () => {},
    innerText: async () => editorText,
    fill: async text => {
      fillCalled++;
      editorText = text;
    },
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('TEXTAREA')) {
        if (src.includes('tagName') && src.includes('hasEmojiImg')) return editorText;
        if (src.includes('includes')) return false; // contenteditable Lexical，不是原生 textarea
      }
      return undefined;
    },
  };

  const dialog = {
    isVisible: async () => dialogOpen,
    locator: () => ({
      count: async () => (dialogOpen ? 1 : 0),
      nth: () => editor,
    }),
  };

  const page = {
    url: () => 'https://www.facebook.com/reel/29828552266765703/',
    goto: async () => {},
    locator: sel => {
      if (sel === '[role="dialog"]') return { count: async () => (dialogOpen ? 1 : 0), nth: () => dialog };
      return { count: async () => 0, nth: () => editor };
    },
    keyboard: {
      press: async key => {
        if (key === 'Backspace') {
          if (editorText.endsWith(' ')) {
            editorText = editorText.slice(0, -1);
            saveActivated = true; // 模拟 Lexical 在真实 Space + Backspace 后激活「保存」按钮
          } else {
            editorText = '';
          }
        }
      },
      insertText: async text => {
        editorText += text;
      },
      type: async ch => {
        keyboardTyped.push(ch);
        editorText += ch;
      },
    },
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('/*OPEN_POST_MENU*/')) return { clicked: true, bx: 100, by: 100, totalCandidates: 1 };
      if (src.includes('/*CLICK_EDIT_POST_MENU*/')) return { menuOpen: true, clicked: true, text: '编辑帖子', bx: 110, by: 140, items: ['编辑帖子'] };
      if (src.includes('/*CLICK_MATCHING_BTN*/')) {
        if (!saveActivated) {
          return { clicked: false, disabledMatch: true, text: '保存', bx: 200, by: 500 };
        }
        saveClicked = true;
        dialogOpen = false;
        return { clicked: true, text: '保存', bx: 200, by: 500 };
      }
      return { clicked: false };
    },
  };

  const res = await editFacebookPostInBrowser({
    page,
    context: {},
    link: 'https://www.facebook.com/reel/29828552266765703/',
    newCaption: '✝️✝️',
    sleep: async () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(saveClicked, true);
  assert.equal(editorText, '✝️✝️');
  assert.equal(fillCalled, 0, 'Lexical 编辑框应优先走真实键盘清空+输入，不先调用 fill() 破坏脏状态');
  assert.ok(keyboardTyped.includes(' '), '检测到禁用保存按钮后应自动发送真实 Space+Backspace 键击激活保存按钮');
});

test('V8.1.84 表情变体选择符（✝️ vs ✝）与 <img alt> 表情节点读取兼容', async () => {
  assert.equal(captionsMatchForEdit('✝✝', '✝️✝️'), true);
  assert.equal(captionsMatchForEdit('✝️✝️', '✝✝'), true);
  assert.equal(captionsMatchForEdit('短文案', '这是很长的原始文案'), false);

  // 模拟 Facebook 把表情渲染成 <img alt="✝️">，导致 innerText 为空但 evaluate 节点遍历可读出表情
  const fakeImgEditor = {
    innerText: async () => '',
    evaluate: async () => '✝️✝️',
  };
  assert.equal(await readEditorText(fakeImgEditor, ''), '✝️✝️');
});

test('V8.1.84 修改已发布帖文弹窗与改帖记录行内编辑支持快速倒计时与自定义倒计时', () => {
  const modalSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'PostEditModal.jsx'), 'utf8');
  for (const label of ['10分钟后', '20分钟后', '30分钟后', '1小时后', '2小时后', '3小时后', '4小时后', '自定义倒计时']) {
    assert.ok(modalSrc.includes(label), `PostEditModal.jsx 应包含「${label}」快捷倒计时选项`);
  }
  assert.ok(modalSrc.includes('QuickCountdownPicker'));
  assert.ok((modalSrc.match(/<QuickCountdownPicker/g) || []).length >= 2, '主弹窗与改帖记录行内编辑均应集成快速倒计时选择器');

  const actionSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'browser-post-actions.cjs'), 'utf8');
  assert.ok(actionSrc.includes('querySelectorAll(scopeSelector)'), '应支持在多个 dialog 中优先匹配最顶层可见弹窗');
  assert.ok(actionSrc.includes('disabledMatch: true'), '应识别灰置的保存按钮以立即触发键盘激活');
});
