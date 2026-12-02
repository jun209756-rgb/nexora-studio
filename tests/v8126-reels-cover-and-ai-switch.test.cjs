const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  selectOptionSwitchCandidate,
  matchReelCoverControl,
  BOOST_POST_EXCLUDE_RE,
} = require('../src/main/browser.cjs');

test('V8.1.26: selectOptionSwitchCandidate picks 添加 AI 标签 and NEVER toggles 速推帖子 on Reels 设置 page', () => {
  const aiRe = /AI\s*(?:标签|標籤|label|info|信息|資訊|oznak|ознак)|标记你的内容|標記你的內容|Label\s*your\s*content/i;
  const fullPanelText = '创建 Reels 编辑 › 设置 分享 帖子分享对象 公开 合拍和使用原声 添加 AI 标签 对于借助 AI 制作的特定逼真内容，我们要求为其添加标签。 分享到小组 分享到快拍 速推帖子 你将在点击“发帖”后选择设置。';
  const candidates = [
    {
      id: 'ai-switch',
      ownLabel: '',
      rowText: '添加 AI 标签 对于借助 AI 制作的特定逼真内容，我们要求为其添加标签。详细了解',
      containerText: fullPanelText,
      containerSingleSwitch: false,
    },
    {
      id: 'boost-switch',
      ownLabel: '',
      rowText: '速推帖子 你将在点击“发帖”后选择设置。',
      containerText: fullPanelText,
      containerSingleSwitch: false,
    },
  ];
  const picked = selectOptionSwitchCandidate(candidates, aiRe, BOOST_POST_EXCLUDE_RE);
  assert.ok(picked, 'must find AI switch');
  assert.equal(picked.candidate.id, 'ai-switch');

  // Even when ONLY 速推帖子 is visible in a multi-switch container whose text mentions AI, MUST return null!
  const onlyBoost = selectOptionSwitchCandidate([candidates[1]], aiRe, BOOST_POST_EXCLUDE_RE);
  assert.equal(onlyBoost, null, 'must NEVER match 速推帖子 even if container text contains AI');

  // Even if someone passes a single-switch Boost modal, excludeRe still blocks it!
  const boostModal = selectOptionSwitchCandidate([{
    id: 'boost-modal',
    ownLabel: 'Boost post',
    rowText: 'Boost post',
    containerText: 'Boost post AI tips',
    containerSingleSwitch: true,
  }], aiRe, BOOST_POST_EXCLUDE_RE);
  assert.equal(boostModal, null, 'must block Boost post switch');

  // Single-switch dedicated AI label sub-dialog still works!
  const singleAiDialog = selectOptionSwitchCandidate([{
    id: 'single-ai-dlg',
    ownLabel: '',
    rowText: '',
    containerText: '标记你的内容\n添加 AI 标签\n对于借助 AI 制作的内容开启标签',
    containerSingleSwitch: true,
  }], aiRe, BOOST_POST_EXCLUDE_RE);
  assert.ok(singleAiDialog);
  assert.equal(singleAiDialog.candidate.id, 'single-ai-dlg');
});

test('V8.1.26: matchReelCoverControl matches 上传 and 保存 even when Facebook sets descriptive aria-labels', () => {
  const uploadBtnRe = /(?:上传|上傳|Upload|选择图片|選擇圖片|从设备|從裝置|本地上传|自定义封面|自訂封面|自定义缩略图|Отпреми)/i;
  const uploadExcludeRe = /(?:保存|儲存|Save|关闭|關閉|Close|取消|Cancel|删除|刪除|Delete|移除|Remove|选择缩略图|選擇縮圖|Select\s*thumbnail|已上传|已上傳|影音|视频|影片|video)/i;
  const saveBtnRe = /(?:保存|儲存|完成|确定|確定|应用|套用|Save|Done|Apply|Confirm|Сачувај|Готово)/i;
  const saveExcludeRe = /(?:上传|上傳|Upload|取消|Cancel|关闭|關閉|Close|删除|刪除|Delete)/i;

  const dialogControls = [
    { id: 'close', ariaLabel: '关闭', text: '', enabled: true },
    { id: 'upload', ariaLabel: '上传缩略图', text: '上传', enabled: true },
    { id: 'save', ariaLabel: '保存缩略图', text: '保存', enabled: false },
  ];

  const up = matchReelCoverControl(dialogControls, uploadBtnRe, uploadExcludeRe);
  assert.ok(up, 'must match 上传 button with descriptive aria-label "上传缩略图"');
  assert.equal(up.id, 'upload');

  // Also works when aria-label is English/generic but visible text is "上传"
  const upByText = matchReelCoverControl([
    { id: 'upload-2', ariaLabel: 'Custom frame', text: '上传', enabled: true },
    { id: 'save-2', ariaLabel: 'Save changes', text: '保存', enabled: true },
  ], uploadBtnRe, uploadExcludeRe);
  assert.ok(upByText);
  assert.equal(upByText.id, 'upload-2');

  // Matches 保存 when aria-label is "保存缩略图" or "Save thumbnail"
  const afterUploadControls = [
    { id: 'close', ariaLabel: '关闭', text: '', enabled: true },
    { id: 'upload', ariaLabel: '上传缩略图', text: '上传', enabled: true },
    { id: 'save', ariaLabel: '保存缩略图', text: '保存', enabled: true },
  ];
  const sv = matchReelCoverControl(afterUploadControls, saveBtnRe, saveExcludeRe);
  assert.ok(sv, 'must match 保存 button with aria-label "保存缩略图"');
  assert.equal(sv.id, 'save');
});

test('V8.1.26: browser.cjs Reels submit regex accepts 发帖 and excludes 分享到小组/快拍', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'browser.cjs'), 'utf8');
  const shareLine = src.match(/const shareRe\s*=\s*(\/[^;]+\/i);/);
  assert.ok(shareLine, 'shareRe missing in publishReelPost');
  const shareRe = eval(shareLine[1]);
  assert.equal(shareRe.test('发帖'), true, 'shareRe must match 发帖');
  assert.equal(shareRe.test('發帖'), true, 'shareRe must match 發帖');
  assert.equal(shareRe.test('发布'), true, 'shareRe must match 发布');
  assert.equal(shareRe.test('分享'), true, 'shareRe must match 分享');
  assert.equal(shareRe.test('分享到小组'), false, 'shareRe must NOT match 分享到小组');
  assert.equal(shareRe.test('分享到快拍'), false, 'shareRe must NOT match 分享到快拍');

  assert.ok(src.includes('findOptionSwitch(page, AI_LABEL_BUTTON_RE, {excludeRe: BOOST_POST_EXCLUDE_RE})'), 'Reels AI toggle must exclude Boost post');
  assert.ok(src.includes('selectOptionSwitchCandidate'), 'findOptionSwitch must use selectOptionSwitchCandidate');
});
