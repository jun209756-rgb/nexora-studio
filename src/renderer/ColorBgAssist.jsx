import React, { useState } from 'react';
import { useMuse, Button, Badge, Note, Field, humanStatus } from './ui.jsx';

// V8.1.10 B 路: 彩色背景人工插件辅助 UI。
// 挂接方式 (总协调集成, 本文件不改其他文件): 在 Publishing.jsx
// 的 JobDetails 里, 对彩色背景任务 (isColorBgJob(job) 为真)
// 渲染 <ColorBgAssist job={job} post={post} />; 在帖文库卡片
// (LibraryView) 里, 对带 bgId 且选择了彩色背景发布的帖文,
// 在排帖入口旁放同一组件的入口按钮。精确补丁见 B 路汇报。
// 本组件只调已有的桌面操作: clipboard:copy / media:reveal /
// media:download / external:open / records:save, 不新增 IPC。
// 链接登记的最终校验在主进程 domain.saveRecord (位置一致、
// 去重、防改写), 这里的格式检查只是输入提示, 绝不代替它。

// 与主进程 src/main/color-bg-publish.cjs 同名的常量镜像,
// 改动时两边一起改。
export const COLOR_BG_MANUAL_STATUS = 'awaiting_manual';
export const COLOR_BG_MANUAL_STATUS_LABEL = '等待人工操作';
export const COLOR_BG_TEXT_LIMIT = 130;

export function isColorBgJob(job) {
  if (!job || typeof job !== 'object') return false;
  return job.colorBg === true || job.publishMethod === 'color-bg-manual' || job.publishMethod === 'color-bg-direct' || job.publishMode === 'bg_text' || job.publishMode === 'bg_text_image';
}

// 界面侧轻量链接格式检查 (只作输入提示; 主进程才是权威)。
export function looksLikeFacebookPostLink(url) {
  try {
    const u = new URL(String(url || '').trim());
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (host !== 'facebook.com' && !host.endsWith('.facebook.com') && host !== 'fb.watch') return false;
    return /\/(?:posts|permalink|reels?|videos|share|photo(?:\.php)?|story\.php|watch)(?:\/|$)/i.test(u.pathname)
      || ['story_fbid', 'fbid', 'v'].some(k => u.searchParams.has(k));
  } catch { return false; }
}

const COLOR_BG_STEPS = [
  '核对本次任务：确认专页、目标小组、正文与背景样式 ID 无误；有图片时先确认要发的是原图。',
  '复制正文与背景 ID：点下方“一键复制帖文文案”“一键复制背景 ID”，粘贴到浏览器插件里；不要改动文案。',
  '在浏览器中打开目标位置：点“在浏览器中打开”，到专页主页或目标小组；插件面板在你自己装好插件的浏览器里出现。',
  '在插件中确认并完成发布：在插件里选背景、贴正文、按需附加图片，确认身份是目标专页后点发布；本软件不会自动点发布。',
  '打开实际帖文核对：确认作者是目标专页、正文一致、背景是否按预期显示；有图片时核对图片也在。',
  '登记实际帖文链接：把帖文详情页的真实链接粘贴回来登记；链接须通过格式校验才会写入，登记后任务变“已发布”。',
];

export function ColorBgAssist({ job, post }) {
  const { state, run, perform, notify } = useMuse();
  const [link, setLink] = useState('');
  const [linkError, setLinkError] = useState('');
  const [registered, setRegistered] = useState(false);
  const page = state.pages.find(p => p.id === job.page);
  const group = job.target !== '@page' ? state.groups.find(g => g.id === job.target) : null;
  const caption = job.caption || post?.foreign || '';
  const bgId = job.bgId || post?.bgId || '';
  // V8.1.10: 附件只取原始图片 (originalMediaId / assetMedia /
  // post.mediaId); 历史拼接图 (compositeMedia) 已停用, 绝不能当
  // 附件 —— 只有模式 ⑦ (local_composite) 才用拼接图。
  const mediaId = job.publishMode === 'local_composite'
    ? (job.assetComposite || post?.compositeMedia || '')
    : (job.originalMediaId || job.assetMedia || post?.mediaId || '');
  const hasMedia = Boolean(mediaId);
  const textLength = [...String(caption)].length;
  const existingRecord = state.records.find(r => r.post === job.post && r.page === job.page && r.target === job.target);
  const targetUrl = job.target === '@page'
    ? (page?.url || `https://www.facebook.com/${encodeURIComponent(job.page)}`)
    : (group?.url || `https://www.facebook.com/groups/${encodeURIComponent(job.target)}`);
  const captionForPlugin = caption + (job.promo ? '\n' + job.promo : '');

  async function registerLink() {
    const value = link.trim();
    if (!value) { setLinkError('请先粘贴实际帖文链接。'); return; }
    if (!looksLikeFacebookPostLink(value)) { setLinkError('这不是 Facebook 帖文/照片链接：请粘贴帖文详情页的链接，不能使用专页或小组首页。'); return; }
    setLinkError('');
    try {
      await perform('records:save', { record: { jobId: job.id, page: job.page, post: job.post, target: job.target, link: value } }, '发布链接已登记，任务已标记为已发布');
      setRegistered(true);
    } catch (e) { notify(e.message || '登记失败，请核对链接后重试。', 'error'); }
  }

  return <div className="stack color-bg-assist">
    <div className="row wrap">
      <Badge tone="orange">{job.publishMethod === 'color-bg-direct' ? '直接适配自动发布' : '人工插件辅助发布'}</Badge>
      <Badge>{job.status === 'awaiting_manual' ? COLOR_BG_MANUAL_STATUS_LABEL : humanStatus(job.status)}</Badge>
      <small className="muted">{job.publishMethod === 'color-bg-direct' ? '直接适配主路径 · 失败时降级回人工插件辅助' : '人工插件辅助发布（降级 fallback）'}</small>
    </div>
    <Note tone="warning">{job.publishMethod === 'color-bg-direct'
      ? '发布方式：直接适配自动发布（主路径）。复现插件的发布数据流自动发帖：正文＋背景样式 ID＋原始图片一次提交。风险：走的是插件一直在用的内部接口路径，Facebook 可能随时改接口编号、限流或限制账号；遇到 4xx、限流、账号受限或接口编号失效时立即停下、任务进人工状态，绝不重试刷请求、绝不绕过账号锁定。失败后可按下面步骤在插件里人工完成，再登记真实链接。'
      : '发布方式：人工插件辅助发布（降级 fallback）。由你在插件里确认并完成发布，本软件不会自动发帖。能力限制：彩色背景只对纯文字帖生效，加图片/视频/链接后 Facebook 会去掉背景（插件同时传背景与图片时背景是否保留未经核实，发完请核对实际帖文）；正文约 ' + COLOR_BG_TEXT_LIMIT + ' 字符以内背景才保留；以专页身份在网页编辑器发帖时没有背景选项；绝不悄悄退回拼接图片（合成图）模式。'}</Note>
    <div className="post-meta-lines">
      <small>发布专页：{page?.name || job.page}（ID · {job.page}）</small>
      <small>目标小组：{job.target === '@page' ? '专页主页' : (group?.name || job.target)}</small>
      <small>背景样式 ID：{bgId || '未填写'}</small>
      <small>正文长度：{textLength} 字符{textLength > COLOR_BG_TEXT_LIMIT ? '（超过约 130 字符，背景可能被去掉）' : ''}</small>
      {hasMedia && <small>附件：本次任务带有图片/视频，背景可能被去掉，发完请在实际帖文里核对。</small>}
    </div>
    <ol className="color-bg-steps">
      {COLOR_BG_STEPS.map((step, i) => <li key={i}><small>{step}</small></li>)}
    </ol>
    <div className="row wrap">
      <Button icon="copy" variant="small" onClick={() => run('clipboard:copy', { text: captionForPlugin }, '帖文文案已复制')}>一键复制帖文文案</Button>
      <Button icon="copy" variant="small" disabled={!bgId} onClick={() => run('clipboard:copy', { text: String(bgId) }, '背景 ID 已复制')}>一键复制背景 ID</Button>
      <Button icon="globe" variant="small" onClick={() => run('external:open', { url: targetUrl }, '已在默认浏览器中打开目标位置')}>在浏览器中打开目标位置</Button>
      {hasMedia && <Button icon="folder" variant="small ghost" onClick={() => run('media:reveal', { mediaId }, '已在文件管理器中打开原图位置')}>打开原始图片所在位置</Button>}
      {hasMedia && <Button icon="download" variant="small ghost" onClick={() => run('media:download', { mediaId })}>导出原图</Button>}
    </div>
    {existingRecord?.link
      ? <Note>该位置已有发布记录（{existingRecord.link}），同一帖文在同一专页、小组只发一次，不可重复登记。</Note>
      : <Field label="登记实际帖文链接（在插件中发完后，把帖文详情页的真实链接粘贴回来）">
        <input type="url" value={link} onChange={e => { setLink(e.target.value); setLinkError(''); }} placeholder="https://www.facebook.com/……/posts/……（不能是专页或小组首页）" aria-label="实际帖文链接" />
        {linkError && <small className="inline-error">{linkError}</small>}
        <div className="row wrap" style={{ marginTop: 8 }}>
          <Button icon="link" variant="primary small" disabled={!link.trim() || registered} onClick={registerLink}>{registered ? '已登记' : '登记链接并标记已发布'}</Button>
          <small className="muted">登记前请先打开实际帖子核对作者、正文与背景；链接须通过格式校验才会写入，虚假链接写不进去。</small>
        </div>
      </Field>}
  </div>;
}
