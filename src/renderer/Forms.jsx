import React, { useEffect, useRef, useState } from 'react';
import { useMuse, Modal, Field, Note, Button, Badge, Media, Table, Icon, mediaURL, safeRemote, postTitle, imageFor, known, requiresLinkCheck, DateTimePicker, PostPreview, PUBLISH_MODES, SELECTABLE_PUBLISH_MODES, selectablePublishMode, PUBLISH_MODE_LABELS, publishModeLabel, resolvePublishModeForView, isBackgroundMode, isLegacyCompositePost, groupsForKind, SmartGroupSelect, SmartSelect } from './ui.jsx';

export const importKinds = {pages:'专页',groups:'小组',accounts:'账号',posts:'帖文库',backgrounds:'背景图库'};
export const importHeaders = {
  pages:['专页ID','专页名称','专页链接','导入日志'],
  groups:['头像','小组链接','小组ID','小组名称','小组总人数','导入日志'],
  accounts:['账号名称','登录用户名','登录密码','二步验证','Facebook账号ID','Cookie','用途（可选）','导入日志'],
  posts:['分组（可选）','引导语','中文引导语（参考，不发布）','引导语编号','推广链接','背景图ID','封面（Reels/视频可选）','Google Drive 素材链接','帖文类型（可选）','置顶留言（可选）','备注（可选）','导入日志'],
  backgrounds:['背景图ID','背景图名称','图片链接','导入日志'],
};
const PUBLISH_MODE_DESCS = {
  text: '纯文字，不加彩色背景',
  image: '图片或图片＋文字，不加彩色背景（支持多图）',
  text_image: '图片或图片＋文字，不加彩色背景（支持多图）',
  bg_text: '文字＋彩色背景（填背景图 ID）',
  bg_text_image: '旧版彩色背景图文，已归入合成图',
  video: 'Facebook 选择视频发布（专页 / 小组）',
  local_composite: '背景图 ID＋文字＋图片，自动合成一张图发布',
  reels: '视频＋封面，专页 Reels 发布',
};
export function EntityEditor({kind,entity,onClose}) {
  const {state,perform}=useMuse();const isGroup=kind==='groups', isBackground=kind==='backgrounds', isPage=kind==='pages';
  const groupOptions=isGroup?groupsForKind(state,'groups'):[];
  const [groupVal,setGroupVal]=useState(entity?.group||'');
  const pageBoundCount=isPage&&entity?.id?state.bindings.filter(b=>String(b.page)===String(entity.id)).length:0;
  const pageMaxAllowed=Math.max(1,pageBoundCount);
  const pageConcDefault=Math.min(pageMaxAllowed,Math.max(1,Number(entity?.maxConcurrentBrowsers)||1));
  return <Modal title={`${entity?'编辑':'添加'}${importKinds[kind]}`} onClose={onClose} onSubmit={async form=>{await perform('entity:save',{kind,entity:{...entity,id:String(form.get('id')||entity?.id||'').trim(),name:String(form.get('name')||'').trim(),url:String(form.get('url')||'').trim(),...(isBackground?{previewUrl:String(form.get('previewUrl')||form.get('url')||'').trim(),category:String(form.get('category')||'').trim(),suggestedInk:String(form.get('suggestedInk')||'auto')}:{}),...((isGroup||isPage)?{avatar:String(form.get('avatar')||'').trim()}:{}),...(isPage?{maxConcurrentBrowsers:pageBoundCount>0?Math.min(pageBoundCount,Math.max(1,Math.trunc(Number(form.get('maxConcurrentBrowsers'))||1))):1}:{}),...(isGroup?{group:String(groupVal||'').trim(),tag:String(form.get('tag')||'').trim(),memberCount:(form.get('memberCount')===''||form.get('memberCount')==null)?null:Math.max(0,Math.trunc(Number(form.get('memberCount'))||0)),memberCountUpdatedAt:(form.get('memberCount')===''||form.get('memberCount')==null)?'':new Date().toISOString()}:{} )}},'已保存到本机');onClose();}}>
    <div className="form-grid"><Field label={isGroup?'小组 ID 或网址中的标识':isBackground?'背景样式 ID': 'Facebook 专页 ID'} hint={isBackground?'Facebook 彩色背景样式 ID（text_format_preset_id），字符串保存；不是本地图片文件 ID。输入后自动匹配对应背景预览，绝不随机用其他背景。':undefined}><input name="id" defaultValue={entity?.id||''} required readOnly={!!entity} pattern={!isGroup?'[0-9]+':undefined} placeholder={isBackground?'248623902401250':isGroup?'小组 ID 或短名称':'数字专页 ID'}/></Field><Field label={isBackground?'背景名称（可选）':isGroup?'小组名称':'专页备注名称'} hint={kind==='pages'?'备注可自由填写；发帖身份通过专页 ID、链接和 Facebook 实际身份核对。':undefined}><input name="name" defaultValue={entity?.name||''} required={!isBackground} placeholder="便于识别的名称"/></Field><Field className="span2" label={isBackground?'背景预览图 HTTPS 链接':'Facebook 链接（可选）'} hint={isBackground?'只供软件内展示，发布时不需要上传该图（Facebook 按样式 ID 渲染）。raz1ner 预览图中央自带 Raz1ner 水印，是素材自带的，不是正文。':undefined}><input name="url" defaultValue={entity?.url||''} type="url" placeholder={isBackground?'https://raz1ner.com/images/Background-Color/…-2x.png':'留空时根据 ID 生成'}/></Field>{isBackground&&<><Field label="背景分类（可选）"><input name="category" defaultValue={entity?.category||''} placeholder="例如：3D / 渐变 / 花朵"/></Field><Field label="建议文字颜色"><select name="suggestedInk" defaultValue={entity?.suggestedInk||'auto'}><option value="auto">自动（按背景亮度）</option><option value="#ffffff">白色</option><option value="#1d1d1f">深色</option></select></Field><div className="span2"><Note>样式是否有效、最近验证时间由软件在读取/验证后填写（未验证显示“尚未验证”，不编造）。本地缓存的预览图另有文件 ID（mediaId），与上面的样式 ID 不是同一个 ID。</Note></div>{entity?.isValid!==undefined&&entity?.isValid!==null&&<div className="span2"><small>样式有效性：{entity.isValid?'有效':'无效'}{entity.lastVerifiedAt?` · 最近验证 ${entity.lastVerifiedAt}`:''}</small></div>}</>}{isGroup&&<><Field label="所属分组（可选）" hint="不选则归入“未分组”；支持直接搜索或新建分组。"><SmartGroupSelect value={groupVal} onChange={setGroupVal} groups={groupOptions} includeAll={false} variant="field" ariaLabel="选择小组所属分组" onQuickCreate={async name=>{await perform('groups:manage',{kind:'groups',action:'add',name},`已新建分组“${name}”`);}}/></Field><Field label="小组总人数（可选）" hint="只填数字，例如 6898；留空表示未知，不会默认为 0。"><input name="memberCount" type="number" min="0" step="1" inputMode="numeric" defaultValue={entity?.memberCount??''} placeholder="例如：6898"/></Field><Field className="span2" label="小组头像 / Google Drive 图片链接（可选）"><input name="avatar" defaultValue={entity?.avatar||''} placeholder="粘贴头像的图片或网盘链接"/></Field><Field className="span2" label="我设置的小组标签" hint="标签由你在软件内编辑，用逗号分隔即可。"><input name="tag" defaultValue={entity?.tag||''} placeholder="例如：祷告、家庭、活跃小组"/></Field>{entity?.memberCountUpdatedAt&&<div className="span2"><small>人数最近更新：{entity.memberCountUpdatedAt}</small></div>}</>}{isPage&&<><Field className="span2" label="同时运行浏览器数量" hint={pageBoundCount>0?`允许该专页同时运行 1–${pageBoundCount} 个浏览器（不能大于已绑定的账号数量）；在范围内到点直接开启下一个浏览器，无需等上一个关闭。`:'该专页尚未绑定账号，请先到“专页小组池”绑定账号后再调高（未绑定时固定为 1）。'}><input name="maxConcurrentBrowsers" type="number" min="1" max={pageMaxAllowed} step="1" defaultValue={pageConcDefault} disabled={pageBoundCount<=1}/></Field><Field className="span2" label="专页头像图片链接（可选 · 备用）" hint="接口取不到头像时显示这张图；正常情况头像按专页 ID 自动获取。"><input name="avatar" defaultValue={entity?.avatar||''} placeholder="粘贴头像的图片链接"/></Field><div className="span2"><Note>头像根据专页 ID 获取。请在配置中心保存有相应访问权限的头像 Token，再点击刷新头像；没有自定义头像的专页会显示首字母，不再报错。</Note></div></>}</div>
  </Modal>;
}

export function AccountEditor({entity,onClose}) {
  const {state,perform,secretStatus}=useMuse();const id=useRef(entity?.id||`acc_${crypto.randomUUID()}`);const status=secretStatus.accounts?.[entity?.id]||{};
  const accountGroups=groupsForKind(state,'accounts');
  const [groupVal,setGroupVal]=useState(entity?.group||'');
  return <Modal title={entity?'编辑账号':'添加 Facebook 账号'} description="账号资料与浏览器会话分别保存；密码和验证器密钥只进入本机加密凭据库。" onClose={onClose} onSubmit={async form=>{const saved=await perform('entity:save',{kind:'accounts',entity:{...entity,id:id.current,name:form.get('name'),email:form.get('email'),fbid:form.get('fbid'),role:form.get('role'),group:groupVal,note:String(form.get('note')||'').trim(),avatarUrl:form.get('avatarUrl')}});id.current=saved?.id||id.current;await perform('accounts:secrets',{id:id.current,password:form.get('password')||'',totp:form.get('totp')||'',clear:['password','totp'].filter(k=>form.get('clear_'+k))},'账号已保存');onClose();}}>
    <div className="form-grid"><Field label="账号备注名称"><input name="name" defaultValue={entity?.name||''} required placeholder="例如：工作账号 01"/></Field><Field label="登录邮箱 / 手机号 / 用户名"><input name="email" defaultValue={entity?.email||''} placeholder="用于登录的账号" autoComplete="off"/></Field><Field label="Facebook 账号 ID（建议填写）" hint="填写后可额外核对已登录身份。"><input name="fbid" defaultValue={entity?.fbid||''} inputMode="numeric" pattern="[0-9]*"/></Field><Field label="账号用途（可选）" hint="可不填；留空或选择用途均可。"><select name="role" defaultValue={entity?.role??''}><option value="">不填写（通用）</option><option value="发布 / 采集">发布 / 采集</option><option value="发布">发布</option><option value="采集">采集</option></select></Field><Field label="账号分组（可选）" hint="不选则归入“未分组”；支持直接搜索或新建分组。"><SmartGroupSelect value={groupVal} onChange={setGroupVal} groups={accountGroups} includeAll={false} variant="field" ariaLabel="选择账号分组" onQuickCreate={async name=>{await perform('groups:manage',{kind:'accounts',action:'add',name},`已新建分组“${name}”`);}}/></Field><Field className="span2" label="账号备注（可选）" hint="可记录账号状态、来源、IP/养号情况等；在账号管理卡片和列表里也可直接点击快速修改。"><textarea name="note" rows={2} maxLength={300} defaultValue={entity?.note||''} placeholder="例如：主力稳定号 / 刚解封观察中 / 代理节点说明…"/></Field><Field className="span2" label="头像图片链接（可选 · Google Drive / 谷歌图片链接）" hint="填了就用这张图做头像，不再走 Facebook 接口同步；适合接口读不到头像的账号。"><input name="avatarUrl" defaultValue={entity?.avatarUrl||''} placeholder="https://lh3.googleusercontent.com/d/… 或 Drive 文件链接"/></Field><Field className="span2" label={`密码${status.password?' · 已保存':''}`} hint="留空保留已经保存的密码。"><input type="password" name="password" autoComplete="new-password" placeholder={status.password?'已加密保存，留空保持':'输入登录密码'}/></Field><Field className="span2" label={`二步验证器密钥${status.totp?' · 已保存':''}`} hint="填写 Base32 长期验证器密钥，可带空格；不是六位临时验证码。"><input type="password" name="totp" autoComplete="new-password" placeholder="验证器密钥（可选）" spellCheck="false"/></Field><div className="span2 row wrap"><label className="check"><input type="checkbox" name="clear_password"/>清除已存密码</label><label className="check"><input type="checkbox" name="clear_totp"/>清除已存二步验证密钥</label></div></div><Note>保存后点击“启动登录 / 验证”。遇到人机验证或设备确认时，任务会暂停并保留浏览器窗口，供你处理。</Note>
  </Modal>;
}

export function PostEditor({entity,onClose}) {
  const {state,perform,run,confirm}=useMuse();const[bgId,setBg]=useState(entity?.bgId||'');const bg=state.backgrounds.find(b=>b.id===bgId);const[publishCaption,setPublishCaption]=useState(entity?.publishCaptionWithComposite===true);
  // V8.1.10/V8.1.20 发布模式 (8 种，含 ⑧ Reels 短视频): 手动选了就按手动存;
  // 没选过时按字段自动推导 (同时有背景 ID、正文和图片 → 自动识别为 ⑤)。
  const autoMode=resolvePublishModeForView({...entity,bgId,foreign:entity?.foreign||''});
  const[mode,setMode]=useState(selectablePublishMode(entity?.publishMode||autoMode));
  const[fbAiLabel,setFbAiLabel]=useState(entity?.fbAiLabel===true);
  const[whatsappButton,setWhatsappButton]=useState(entity?.whatsappButton===true);
  const[groupVal,setGroupVal]=useState(entity?.group||'');
  const[foreign,setForeign]=useState(entity?.foreign||'');
  const modeIsBg=isBackgroundMode(mode);
  const legacyComposite=isLegacyCompositePost({...entity,bgId,publishMode:mode,publishModeSource:'manual'});
  const previewPost={...entity,foreign,bgId,publishMode:mode,publishModeSource:'manual'};
  const modeOptions=SELECTABLE_PUBLISH_MODES.map(m=>({value:m,label:PUBLISH_MODE_LABELS[m],desc:PUBLISH_MODE_DESCS[m]}));
  return <Modal title={entity?'编辑帖文':'新建帖文'} description="ID 自动生成。正文与素材至少填写一项，中文引导语只作参考；正文发布时逐字照发，不增删、不改措辞。" wide onClose={onClose} onSubmit={async form=>{const useBgId=(modeIsBg||mode==='local_composite')?(form.get('bgId')||''):'';let finalMode=mode;if(isBackgroundMode(finalMode)&&!useBgId)finalMode=resolvePublishModeForView({...entity,publishMode:undefined,publishModeSource:'auto',foreign:form.get('foreign')||'',bgId:''});await perform('entity:save',{kind:'posts',entity:{...entity,group:String(groupVal||'').trim(),foreign:form.get('foreign')||'',zh:form.get('zh')||'',guideNo:form.get('guideNo')||'',promo:form.get('promo')||'',bgId:useBgId,cover:String(form.get('cover')||'').trim(),drive:form.get('drive')||'',pinnedComment:String(form.get('pinnedComment')||'').trim(),note:String(form.get('note')||'').trim(),publishMode:finalMode,publishCaptionWithComposite:finalMode==='local_composite'?publishCaption:false,aiLabel:form.get('aiLabel')==='on',fbAiLabel,whatsappButton}},'帖文已保存');onClose();}}>
    <div className="form-grid"><Field label="发布模式"><SmartSelect value={mode} onChange={setMode} options={modeOptions} ariaLabel="选择发布模式" variant="field"/><small>表格“帖文类型”填：文字帖 / 图文帖 / 彩帖 / 视频帖 / 合成图 / Reels（或 1–6）。留空时：背景图 ID＋文字＝彩帖，背景图 ID＋文字＋图片＝合成图，没有背景图 ID 的文字或图文不会加彩色背景。</small></Field><Field label="帖文分组（可选）" hint="不选则归入“未分组”；支持直接搜索或新建分组。"><SmartGroupSelect value={groupVal} onChange={setGroupVal} groups={groupsForKind(state,'posts')} includeAll={false} variant="field" ariaLabel="选择帖文分组" onQuickCreate={async name=>{await perform('groups:manage',{kind:'posts',action:'add',name},`已新建分组“${name}”`);}}/></Field><Field className="span2" label="引导语 / 实际发布正文（可选）" hint="填写时按这里的原文发布；留空时必须提供 Google Drive 图片或视频。"><textarea name="foreign" rows={4} value={foreign} onChange={e=>setForeign(e.target.value)} placeholder="在这里填写需要发到 Facebook 的文案…"/></Field><Field className="span2" label="中文引导语（参考，不发布）" hint="只帮你对照和理解内容，发布时不会发出去。"><textarea name="zh" rows={3} defaultValue={entity?.zh||''} placeholder="中文对照，帮助你理解和分析内容"/></Field><Field className="span2" label="Google Drive 素材链接（支持多图 / 视频）" hint="单张图片或视频填一个链接；需要一次发多张图时，每行放一个链接（或逗号/空格分隔），不能使用文件夹链接。"><textarea name="drive" rows={2} defaultValue={entity?.drive||''} placeholder="https://drive.google.com/file/d/…/view（多张图可换行粘贴多个链接）"/></Field><Field className="span2" label="封面链接（Reels / 视频可选）" hint="填 Google Drive 图片链接或 HTTPS 图片链接；Reels 专页发布时会自动上传这张自定义封面（帖文库卡片仍显示帖文素材本身的缩略图，便于区分不同视频）。"><input name="cover" defaultValue={entity?.cover||''} placeholder="https://drive.google.com/file/d/…/view（Reels 封面图，可选）"/></Field>{entity?.coverMedia&&<div className="span2 background-mini"><Media id={entity.coverMedia}/><div><strong>已缓存自定义封面</strong><small>Reels 发布时将自动上传这张封面图</small></div></div>}<Field label="引导语编号（可选）"><input name="guideNo" defaultValue={entity?.guideNo||''} placeholder="你的文案编号"/></Field><Field label="推广链接（可选）" hint="发布时会在引导语之后另起一行追加这个链接。"><input name="promo" type="url" defaultValue={entity?.promo||''} placeholder="https://…"/></Field><Field className="span2" label="置顶留言（可选 · 填了即自动启用）" hint="填写内容后，帖文发布出去没一会，软件会自动以专页身份发这条留言并置顶（留空则不留评）。表格导入时对应 J 列「置顶留言（可选）」。"><textarea name="pinnedComment" rows={3} maxLength={4000} defaultValue={entity?.pinnedComment||''} placeholder="例如：把你的导流链接、祷告引导或置顶互动文案写在这里（留空则不自动留评）…"/></Field><Field className="span2" label="备注（可选）"><input name="note" defaultValue={entity?.note||''} placeholder="内部运营备注，不对外发布"/></Field><Field className="span2" label={mode==='local_composite'?'拼图顶部图案 ID（仅模式 ⑦ 本地取图用，不发给 Facebook）':'背景样式 ID（可选）'} hint={mode==='local_composite'?'模式 ⑦ 用这个 ID 到背景图库取顶部图案（本地拼图用）；不是发给 Facebook 的样式。':modeIsBg?'彩色背景样式 ID（Facebook text_format_preset_id）：正文＋该样式＋原始图片由 Facebook 直接渲染，不会把文字画进图片，也不需要拼接图。':'普通文字/图片/视频/Reels 模式不需要背景样式 ID；选 ④/⑤ 才填。'}><div className="input-action"><input name="bgId" value={bgId} onChange={e=>setBg(e.target.value.trim())} placeholder="从背景选择网站复制 ID" disabled={!modeIsBg&&mode!=='local_composite'}/><Button onClick={()=>run('background:resolve',{id:bgId},'背景已读取')} disabled={!bgId||(!modeIsBg&&mode!=='local_composite')}>读取图案</Button></div></Field>{bg?.mediaId&&<div className="span2 background-mini"><Media id={bg.mediaId}/><div><strong>{bg.name||'已识别背景图案'}</strong><small>{bg.id}{bg.category?` · ${bg.category}`:''}</small><p>{modeIsBg?'预览图只供展示；发布时 Facebook 按样式 ID 渲染。':'模式 ⑦ 拼图顶部用这张图案（本地取图）。'}</p></div></div>}{bg&&!bg.mediaId&&(bg.previewUrl||bg.url)&&<div className="span2 background-mini"><Media id="" src={safeRemote(bg.previewUrl||bg.url)}/><div><strong>{bg.name||'已识别背景样式'}</strong><small>{bg.id} · 预览图未缓存到本地，仅展示链接图片</small></div></div>}{legacyComposite&&<div className="span2"><Note tone="warning">历史拼接图已停用：这条帖文在 V8.1.8 下生成过一张上下拼接图（背景＋正文＋原图拼成一张），该做法已被纠正。拼接图文件保留在本地、不会删除，但绝不会再用于发布；彩色背景模式只发原始正文＋背景样式 ID＋原始图片。<Button variant="small" onClick={async()=>{if(!(await confirm('清除这张已停用的历史拼接图吗？原始图片和正文不受影响。',{title:'清除历史拼接图',confirmLabel:'清除',danger:true})))return;await perform('media:clear-composite',{postId:entity.id},'历史拼接图已清除，原始图片已恢复');}}>清除历史拼接图</Button></Note></div>}{mode==='local_composite'&&entity?.compositeMedia&&!legacyComposite&&<div className="span2"><Note>已生成模式 ⑦ 拼接图{entity.compositeMeta?.width?`（${entity.compositeMeta.width}×${entity.compositeMeta.height}）`:''}，排帖会上传这张拼接图。</Note></div>}{mode==='local_composite'&&!entity?.compositeMedia&&<div className="span2"><Note tone="warning">模式 ⑦ 需要先生成拼接图：保存后点帖文库里的“本地拼接”生成，排帖时会被拦截（不会静默发原图）。</Note></div>}{entity?.compositeError&&<div className="span2"><div className="form-error">{entity.compositeError}</div></div>}{mode==='local_composite'&&<label className="check span2"><input type="checkbox" checked={publishCaption} onChange={e=>setPublishCaption(e.target.checked)}/>模式 ⑦ 发布时，同时在 Facebook 正文里再发一遍引导语（默认不勾：文案只在拼接图上，不重复发正文）</label>}<div className="span2 post-publish-toggles"><label className="check"><input type="checkbox" checked={fbAiLabel} onChange={e=>setFbAiLabel(e.target.checked)}/>发布时开启 Facebook「AI 标签」（标记你的内容）</label><label className="check"><input type="checkbox" checked={whatsappButton} onChange={e=>setWhatsappButton(e.target.checked)}/>专页主页发布时添加 WhatsApp 按钮</label><small className="muted">帖文库卡片上也可直接开关；排帖后再改，发布时按最新开关执行。</small></div><label className="check span2"><input name="aiLabel" type="checkbox" defaultChecked={entity?entity.aiLabel!==false:state.settings.aiLabel!==false}/>允许软件为这条帖文生成内部 AI 内容分析标签（不影响 Facebook）</label><div className="span2"><PostPreview post={previewPost}/></div></div>
  </Modal>;
}

export function ImportModal({initialKind='posts',onClose}) {
  const {state,call,perform,run,notify}=useMuse();
  const savedUrlFor=k=>state.sources?.[k]?.url||(typeof localStorage!=='undefined'?localStorage.getItem('muse.sheetUrl.'+k):'')||'';
  const[kind,setKind]=useState(initialKind);const[text,setText]=useState('');const[stagedToken,setStagedToken]=useState('');const[url,setUrl]=useState(()=>savedUrlFor(initialKind));const[preview,setPreview]=useState(null);const[working,setWorking]=useState(false);const[error,setError]=useState('');const[skipLogged,setSkipLogged]=useState(true);const[report,setReport]=useState(null);
  useEffect(()=>()=>{setText('');setStagedToken('');},[]);
  const rememberUrl=(k,val)=>{try{if(typeof localStorage!=='undefined')localStorage.setItem('muse.sheetUrl.'+k,val);}catch{}};
  const switchKind=next=>{setKind(next);setUrl(savedUrlFor(next));setText('');setStagedToken('');setPreview(null);setReport(null);setError('');};
  const inspect=async(fromSheet,skipOverride)=>{
    const useSkip=skipOverride!==undefined?skipOverride:skipLogged;
    setWorking(true);setError('');setReport(null);
    try{
      if(fromSheet&&url.trim())rememberUrl(kind,url.trim());
      const data=fromSheet
        ?await call('import:sheet',{kind,url,preview:true,skipLogged:useSkip})
        :await call('import:preview',{kind,text:stagedToken?'':text,importToken:stagedToken||undefined,skipLogged:useSkip});
      if(fromSheet&&data.secretsStaged&&data.importToken){setText('');setStagedToken(data.importToken);}
      else if(fromSheet){setStagedToken('');if(typeof data.text==='string')setText(data.text);}
      setPreview(prev=>({...data,fromSheet,sheetWarning:fromSheet?(data.sheetWarning||''):(prev?.sheetWarning||''),enableUrl:fromSheet?(data.enableUrl||''):(prev?.enableUrl||'')}));
    }catch(e){setError(e.message);setPreview(null);setStagedToken('');}
    finally{setWorking(false);}
  };
  const toggleSkipLogged=next=>{
    setSkipLogged(next);
    if(preview&&(text.trim()||stagedToken)){
      inspect(false,next);
    }
  };
  const validRowsCount=preview?.rows?.length||0;
  const errorRowsCount=preview?.errors?.length||0;
  const skippedRowsCount=preview?.skippedRows?.length||0;
  const canCommit=Boolean(preview&&!preview.fatalError&&(validRowsCount>0||(preview.fromSheet&&errorRowsCount>0)));
  const submitLabel=report
    ?undefined
    :(validRowsCount>0&&errorRowsCount>0)
      ?`确认导入 ${validRowsCount} 条有效行（${errorRowsCount} 行记入失败日志）`
      :(validRowsCount===0&&preview?.fromSheet&&errorRowsCount>0)
        ?`写回 ${errorRowsCount} 条失败日志到表格`
        :(validRowsCount>0?`确认导入（${validRowsCount} 条）`:'确认导入');

  const copyReportLogs=()=>{
    if(!report)return;
    const lines=[];
    for(const e of report.logEntries||[])lines.push(`第 ${e.row} 行\t${e.message}`);
    for(const s of report.skippedRows||[])lines.push(`第 ${s.sheetRow||s.row} 行\t⏭️ 已跳过（原日志：${s.logText}）`);
    if(!lines.length)return;
    run('clipboard:copy',{text:lines.join('\n')},'导入日志已复制，可直接粘贴查看');
  };

  if(report){
    return <Modal
      title={`导入完成 · ${importKinds[kind]}导入日志`}
      description="每条数据的导入结果均已生成带表情符号的导入日志；下次导入时会自动跳过已有成功导入日志的行。"
      wide
      onClose={onClose}
      footer={<><Button icon="copy" onClick={copyReportLogs}>复制导入日志</Button><Button variant="primary" onClick={onClose}>完成</Button></>}
    >
      <div className="stack" style={{gap:14}}>
        <div className="row wrap" style={{gap:8}}>
          <Badge tone="green">✅ 新增 {report.addedCount||0} 条</Badge>
          {report.reusedCount>0&&<Badge tone="blue">🔄 更新 {report.reusedCount} 条</Badge>}
          {report.skippedCount>0&&<Badge>⏭️ 跳过已有日志 {report.skippedCount} 条</Badge>}
          {report.failedCount>0&&<Badge tone="red">❌ 信息有误未导入 {report.failedCount} 条（未影响其他行）</Badge>}
          {report.secretsSaved>0&&<Badge tone="green">🔐 写入 {report.secretsSaved} 个凭据{report.cookiesSaved?`（含 ${report.cookiesSaved} 个 Cookie）`:''}</Badge>}
        </div>
        {report.sheetLog&&(
          <Note tone={report.sheetLog.ok?'':'warning'}>
            <div>
              <strong>{report.sheetLog.ok?'✅ Google 表格导入日志已写回':'⚠️ Google 表格导入日志未写回'}：</strong>
              {report.sheetLog.message}
              {report.sheetLog.enableUrl&&(
                <div style={{marginTop:8}}>
                  <Button icon="globe" variant="small primary" onClick={()=>run('external:open',{url:report.sheetLog.enableUrl})}>
                    一键打开 Google Cloud 启用 Sheets API
                  </Button>
                </div>
              )}
            </div>
          </Note>
        )}
        <div className="import-log-panel">
          {(report.logEntries||[]).map((entry,i)=>(
            <div key={`e-${entry.row}-${i}`} className={`import-log-row ${entry.status||'added'}`}>
              <code>第 {entry.row} 行</code>
              <span>{entry.message}</span>
            </div>
          ))}
          {(report.skippedRows||[]).slice(0,30).map((s,i)=>(
            <div key={`s-${s.sheetRow}-${i}`} className="import-log-row skipped">
              <code>第 {s.sheetRow||s.row} 行</code>
              <span>⏭️ 已跳过（{s.label}）· 保留原日志：{s.logText}</span>
            </div>
          ))}
          {(report.skippedRows||[]).length>30&&<small className="muted">另有 {report.skippedRows.length-30} 条已跳过历史记录未全部展开。</small>}
        </div>
      </div>
    </Modal>;
  }

  return <Modal title="导入资料" description="自动识别「导入日志」列：已有成功导入日志的行自动跳过，信息有误的行单行记入失败日志（带表情符号），绝不影响其他正常行导入。" wide onClose={onClose} submitLabel={submitLabel} submitDisabled={!canCommit} onSubmit={async()=>{
    if(!canCommit)throw Error(preview?.allSkipped?'全部数据均已有成功「导入日志」，无需重复导入。':'请先读取表格或检查导入内容。');
    if(!text.trim()&&!stagedToken)throw Error('预览未返回原始表格内容，请下载 CSV 后导入，保证导入内容与预览一致。');
    if(url.trim())rememberUrl(kind,url.trim());
    const result=await perform('import:commit',{kind,text:stagedToken?'':text,importToken:stagedToken||undefined,sourceUrl:url.trim(),writeSheetLog:preview?.fromSheet===true,skipLogged});
    setText('');setStagedToken('');
    const secNote=result?.secretsSaved?` · 🔐 已加密写入 ${result.secretsSaved} 个账号凭据${result?.cookiesSaved?`（含 ${result.cookiesSaved} 个 Cookie 免重登）`:''}`:'';
    const skipNote=result?.skippedCount?` · ⏭️ 跳过 ${result.skippedCount} 条`:'';
    const failNote=result?.failedCount?` · ❌ 失败 ${result.failedCount} 条`:'';
    const logNote=result?.sheetLog?(result.sheetLog.ok?` · 📝 ${result.sheetLog.message}`:` · ⚠️ 表格日志未写回：${result.sheetLog.message}`):'';
    notify(`${importKinds[kind]}导入完成：✅ 新增 ${result?.addedCount||0} 条${result?.reusedCount?` · 🔄 更新 ${result.reusedCount} 条`:''}${skipNote}${failNote}${secNote}${logNote}`,(result?.failedCount||(result?.sheetLog&&!result.sheetLog.ok))?'warn':'success');
    if(result?.failedCount>0||(result?.sheetLog&&!result.sheetLog.ok)||((result?.logEntries?.length||0)>0&&!preview?.fromSheet)){
      setReport(result);
    }else{
      onClose();
    }
  }}>
    <div className="row import-selector"><Field label="导入类型"><select value={kind} onChange={e=>switchKind(e.target.value)}>{Object.entries(importKinds).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></Field><span className="spacer"/><Button icon="copy" onClick={()=>run('clipboard:copy',{text:importHeaders[kind].join('\t')},'表头已复制，可直接粘贴到表格第一行')}>复制表头</Button><Button icon="folder" onClick={async()=>{try{const r=await call('import:choose',{kind,skipLogged});if(r?.canceled)return;if(r?.secretsStaged&&r?.importToken){setText('');setStagedToken(r.importToken);setPreview({...r,fromSheet:false});setError('');}else if(typeof r?.text==='string'){setStagedToken('');setText(r.text);setPreview(null);}}catch(e){setError(e.message)}}}>选择文件</Button></div><div className="header-chips">{importHeaders[kind].map(x=><code key={x}>{x}</code>)}</div><Field label="Google 表格链接（自动记住）" hint={kind==='accounts'?'支持直接读取“账号名称 / 登录用户名 / 登录密码 / 二步验证 / Facebook账号ID / Cookie / 用途 / 导入日志”；密码、二步验证与 Cookie 仅暂存在主进程内存并直接加密写入本机凭据库，界面不回显明文。':kind==='posts'?'表头列可任意拖动顺序，软件严格按第一行表头文字自动识别。支持“帖文类型”列填写：视频、Reels、图文、图片、文字贴、彩帖、合成图（留空自动识别）；“导入日志”列记录每行成功/失败状态，下次导入自动跳过已成功行。':'表头列可任意拖动顺序，软件按第一行表头文字自动匹配。链接粘贴一次后自动记住，下次打开直接点“读取并预览”即可。'}><div className="input-action"><input value={url} onChange={e=>{const v=e.target.value;setUrl(v);rememberUrl(kind,v);setStagedToken('');setPreview(null);}} placeholder="https://docs.google.com/spreadsheets/d/…"/><Button disabled={working||!url.trim()} onClick={()=>inspect(true)}>{working?'读取中…':'读取并预览'}</Button></div></Field>
    <div className="row wrap" style={{gap:10,marginBottom:12}}>
      <label className="check"><input type="checkbox" checked={skipLogged} onChange={e=>toggleSkipLogged(e.target.checked)}/>⏭️ 自动跳过已有成功「导入日志」的行（上次失败的行会自动重试）</label>
    </div>
    {preview?.sheetWarning&&<Note tone="warning"><div>{preview.sheetWarning}{preview.enableUrl&&<div style={{marginTop:8}}><Button icon="globe" variant="small primary" onClick={()=>run('external:open',{url:preview.enableUrl})}>一键打开 Google Cloud 启用 Sheets API</Button></div>}</div></Note>}
    {stagedToken&&kind==='accounts'&&<Note>安全保护已生效：账号密码、二步验证密钥与 Cookie 已安全暂存在主进程内存中（不向界面回显明文），点击“确认导入”将直接加密写入本机凭据库。</Note>}
    <Field label="或粘贴带表头的 CSV / 表格文本"><textarea className={kind==='accounts'?'secret-json':''} value={text} onChange={e=>{setText(e.target.value);setStagedToken('');setPreview(null)}} rows={4} spellCheck="false" autoComplete="off" placeholder={stagedToken&&kind==='accounts'?'已从表格/文件安全暂存账号凭据（不显示明文）；如需改为手动粘贴，直接输入新内容即可替换':importHeaders[kind].join(',')}/></Field>
    <div className="row wrap" style={{gap:8}}><Button icon="eye" disabled={working||(!text.trim()&&!stagedToken)} onClick={()=>inspect(false)}>{working?'检查中…':'检查导入内容'}</Button>{preview&&<><Badge tone={validRowsCount>0?'green':''}>✅ 可导入 {validRowsCount} 行</Badge>{skippedRowsCount>0&&<Badge tone="blue">⏭️ 跳过已有日志 {skippedRowsCount} 行</Badge>}{errorRowsCount>0&&<Badge tone="orange">❌ 有误跳过 {errorRowsCount} 行（不影响其他行导入）</Badge>}</>}</div>
    {error&&(()=>{const errorCloudUrl=String(error||'').match(/https:\/\/console\.cloud\.google\.com\/apis\/library\/[^\s"'）)]+/)?.[0]||'';return <div className="form-error"><div>{error}</div>{errorCloudUrl&&<div style={{marginTop:8}}><Button icon="globe" variant="small primary" onClick={()=>run('external:open',{url:errorCloudUrl})}>一键打开 Google Cloud 启用 API</Button></div>}</div>;})()}
    {preview?.allSkipped&&<Note>🎉 表格中全部 <strong>{skippedRowsCount}</strong> 行均已有成功「导入日志」，本次已自动跳过，无需重复导入。如需强制重导，可取消勾选上方「自动跳过已有成功导入日志的行」。</Note>}
    {preview?.errors?.length>0&&<div className="import-errors"><p style={{fontWeight:600,marginBottom:6}}>以下 {preview.errors.length} 行信息有误，将跳过并在「导入日志」说明原因（不影响其余 {validRowsCount} 行正常导入）：</p>{preview.errors.slice(0,25).map((x,i)=><p key={i}>{x.emoji||'❌'} 第 {x.sheetRow??x.row??'?'} 行{x.label?`（${x.label}）`:''}：{x.message}</p>)}{preview.errors.length>25&&<p>……其余 {preview.errors.length-25} 行将在导入后写入完整导入日志。</p>}</div>}
    {preview?.rows?.length>0&&<div className="import-preview"><Table headers={['表行','名称 / 引导语','标识 / 类型 / 素材']}><>{preview.rows.slice(0,12).map((r,i)=>{const sf=preview.secretFlags?.[i];const sheetRowNo=preview.rowSheetRows?.[i]||(i+2);return <tr key={i}><td>{sheetRowNo}</td><td className="wrap-cell">{r.name||r.foreign||r.zh||'素材帖'}</td><td className="wrap-cell">{r.publishMode&&<Badge tone={r.publishMode==='reels'?'purple':'blue'}>{publishModeLabel(r.publishMode)}</Badge>} {r.group&&<Badge>{r.group}</Badge>} {r.cover&&<Badge tone="purple">含封面</Badge>} <code>{r.fbid||r.email||r.id||r.drive||r.url||'自动生成 ID'}</code>{r.memberCount!=null&&r.memberCount!==''&&<small> · 小组总人数 {Number(r.memberCount).toLocaleString('zh-CN')} 人</small>}{sf?.hasPassword&&<Badge tone="green">已含密码</Badge>}{sf?.hasTotp&&<Badge tone="blue">已含二步验证</Badge>}{sf?.hasCookie&&<Badge tone="green">已含 Cookie</Badge>}</td></tr>})}</></Table>{preview.rows.length>12&&<small>预览前 12 行；确认后导入全部 {preview.rows.length} 行有效数据。</small>}</div>}
  </Modal>;
}

export function RecordEditor({record,job,onClose}) {
  const {state,perform}=useMuse();const[page,setPage]=useState(record?.page||job?.page||state.pages[0]?.id||'');const[target,setTarget]=useState(record?.target||job?.target||'@page');const locked=!!job||!!record;
  return <Modal title={record?'更新发布链接':'回填实际发布链接'} description="保存有效的帖文链接后，发布记录和对应排帖状态会一并更新。" onClose={onClose} onSubmit={async form=>{await perform('records:save',{record:{...record,...(job?{jobId:job.id}:{}),page,post:form.get('post'),target,link:form.get('link'),manual:true}},'发布链接已保存');onClose();}}><div className="form-grid"><Field className="span2" label="对应帖文"><select name="post" defaultValue={record?.post||job?.post||''} required disabled={false}>{!locked&&<option value="">请选择帖文</option>}{state.posts.filter(p=>!locked||p.id===(record?.post||job?.post)).map(p=><option key={p.id} value={p.id}>{postTitle(p)}</option>)}</select></Field><Field label="使用的专页"><select value={page} onChange={e=>{setPage(e.target.value);setTarget('@page')}} disabled={locked} required>{state.pages.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></Field><Field label="发布位置"><select value={target} onChange={e=>setTarget(e.target.value)} disabled={locked}><option value="@page">专页主页</option>{state.groups.filter(g=>locked?g.id===target:state.pools.some(p=>p.page===page&&p.group===g.id&&p.enabled!==false)).map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</select></Field><Field className="span2" label="Facebook 实际帖文链接"><textarea name="link" defaultValue={record?.link||job?.reviewCandidateLink||job?.link||''} rows={3} required placeholder="粘贴发帖成功后的永久链接（支持小组别名链接、Reels 链接、分享链接）"/></Field></div><Note>没有可靠的发布结果时保留待确认状态。请先打开实际帖子，核对内容和发布身份后回填。</Note></Modal>;
}

export function MetricsEditor({record,onClose}) {const{perform}=useMuse();return <Modal title="人工修正互动数据" description="仅在你已核对帖子页面时填写。空白表示未知，0 表示已确认没有互动。" onClose={onClose} onSubmit={async form=>{const values=Object.fromEntries(['likes','comments','shares'].map(k=>[k,form.get(k)===''?null:Number(form.get(k))]));await perform('records:metrics',{id:record.id,values},'互动数据已保存');onClose();}}><div className="form-grid">{[['likes','点赞 / 反应'],['comments','评论'],['shares','分享']].map(([k,l])=><Field key={k} label={l}><input name={k} type="number" min="0" step="1" defaultValue={known(record[k])?record[k]:''}/></Field>)}</div></Modal>;}

export function JobTimeEditor({job,onClose}) {const {state,perform}=useMuse();const zone=state.settings.timezone;const [timeISO,setTimeISO]=useState(job.time||'');return <Modal title="修改排帖时间" onClose={onClose} onSubmit={async ()=>{if(requiresLinkCheck(job))throw Error('这条任务需要先核查真实发布结果，请回填实际帖文链接。');if(!timeISO||Number.isNaN(Date.parse(timeISO)))throw Error('请选择有效的计划时间。');await perform('jobs:update',{id:job.id,patch:{time:new Date(timeISO).toISOString()}},'排帖时间已更新');onClose();}}><Field label={`计划时间 · ${zone}`}><DateTimePicker value={timeISO} onChange={setTimeISO} timezone={zone} label="计划时间"/></Field><Note>更改时间不会替换排帖时保存的文案和素材。</Note></Modal>;}

export function BackupModal({mode,onClose}) {const{perform,notify}=useMuse();const[includeSecrets,setInclude]=useState(false);return <Modal title={mode==='export'?'导出工作区备份':'恢复工作区备份'} description={mode==='export'?'设置、专页、帖文、排帖和记录可以一次备份。':'选择 .musebackup 备份文件。恢复前会保留当前工作区副本。'} onClose={onClose} submitLabel={mode==='export'?'选择保存位置':'选择备份并恢复'} onSubmit={async form=>{const r=await perform(mode==='export'?'backup:export':'backup:import',mode==='export'?{includeMedia:form.get('includeMedia')==='on',includeSecrets,password:form.get('password')||''}:{password:form.get('password')||''},mode==='export'?'备份已导出':'备份已恢复，未完成排帖已暂停');if(r?.missingMedia?.length)notify(`备份已导出，但有 ${r.missingMedia.length} 个素材缓存文件缺失。资料仍已备份；请重新同步素材后再导出。`,'error');if(!r?.canceled&&!r?.cancelled)onClose();}}>{mode==='export'&&<div className="check-list"><label className="check"><input type="checkbox" name="includeMedia" defaultChecked/>包含本地素材和缩略图</label><label className="check"><input type="checkbox" checked={includeSecrets} onChange={e=>setInclude(e.target.checked)}/>包含加密的账号密码与 API 密钥</label></div>}{(includeSecrets||mode==='import')&&<Field label={mode==='export'?'备份密码（至少 10 个字符）':'备份密码（普通备份可留空）'}><input name="password" type="password" autoComplete="new-password" minLength={mode==='export'?10:undefined} required={mode==='export'}/></Field>}<Note>{mode==='export'?'浏览器会话不随备份导出。包含凭据时请妥善保管备份密码；错误排查请另用“导出诊断”。':'恢复会替换当前工作区，并暂停导入的排帖。请先结束正在运行的登录、采集和发布任务。'}</Note></Modal>;}

function loadImage(src) {return new Promise((resolve,reject)=>{const image=new Image();image.crossOrigin='anonymous';image.onload=()=>resolve(image);image.onerror=()=>reject(Error('图片读取失败，请先同步素材或重新选择图片。'));image.src=src;});}
function wrapText(ctx,text,width) {const lines=[];for(const paragraph of text.split('\n')){let line='';for(const char of paragraph){if(line&&ctx.measureText(line+char).width>width){lines.push(line);line=char}else line+=char;}lines.push(line);}return lines;}
const COMPOSITE_FONT_STACKS={sans:'-apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',serif:'Georgia, "Times New Roman", "Noto Serif CJK SC", "Microsoft YaHei", serif',yahei:'"Microsoft YaHei", "Noto Sans CJK SC", sans-serif'};
function compositeFontStack(key){return COMPOSITE_FONT_STACKS[key]||COMPOSITE_FONT_STACKS.sans;}
// 按背景平均亮度自动选墨色 (与主进程 pickInkForBackground 同一公式)。
function sampleInkFromImage(image){try{const c=document.createElement('canvas');c.width=32;c.height=32;const x=c.getContext('2d',{willReadFrequently:true});x.drawImage(image,0,0,32,32);const d=x.getImageData(0,0,32,32).data;let r=0,g=0,b=0,n=0;for(let i=0;i<d.length;i+=4){if(d[i+3]<128)continue;r+=d[i];g+=d[i+1];b+=d[i+2];n++;}if(!n)return '#ffffff';return (0.2126*r+0.7152*g+0.0722*b)/n>=128?'#1d1d1f':'#ffffff';}catch{return '#ffffff';}}
// 缺字检查: 系统字体画不出的字符 (拉丁/西里尔/中文/Emoji) 直接报错,
// 绝不静默画成方框。document.fonts.check 含系统回退字体, 是 Chromium
// 里最可靠的本地检查; 仍不能 100% 保证时以实际预览为准。
function missingGlyphs(text,font){const seen=new Set(),missing=[];for(const ch of String(text||'')){if(seen.has(ch)||ch==='\n'||ch===' '||ch==='\t')continue;seen.add(ch);try{if(document.fonts&&!document.fonts.check(font,ch))missing.push(ch);}catch{}}return missing;}
export function CompositeEditor({post,onClose}) {
  const {state,call,perform,notify,refresh,confirm}=useMuse();const mode=resolvePublishModeForView(post||{});
  const[bgId,setBg]=useState(post.bgId||'');const[caption,setCaption]=useState(post.foreign||'');const originalIsImage=(state.media.find(m=>m.id===post.mediaId)?.mime||(!post.compositeMedia?post.mediaMime:''))?.startsWith('image/');const[bottom,setBottom]=useState(originalIsImage?post.mediaId:'');const[bottomMode,setBottomMode]=useState(originalIsImage?'original':'none');const[ink,setInk]=useState('auto');const[fontFamily,setFontFamily]=useState('sans');const[fontWeight,setFontWeight]=useState(600);const[fontSizeMax,setFontSizeMax]=useState(72);const[lineHeight,setLineHeight]=useState(1.45);const[paddingX,setPaddingX]=useState(72);const[paddingY,setPaddingY]=useState(50);const[bgHeight,setBgHeight]=useState('auto');const[publishCaption,setPublishCaption]=useState(post.publishCaptionWithComposite===true);const[preview,setPreview]=useState('');const[meta,setMeta]=useState(null);const[error,setError]=useState('');const[rendering,setRendering]=useState(false);const[nonce,setNonce]=useState(0);const canvasRef=useRef(null);const bg=state.backgrounds.find(x=>x.id===bgId);const savedBg=state.backgrounds.filter(x=>x.mediaId);
  useEffect(()=>{let canceled=false;setPreview('');setMeta(null);if(!bg?.mediaId){setRendering(false);return;}setRendering(true);setError('');const timer=setTimeout(async()=>{try{const topImage=await loadImage(mediaURL(bg.mediaId));const bottomImage=bottom?await loadImage(mediaURL(bottom)):null;const width=1080,topHeight=bgHeight==='auto'?Math.round(width*topImage.naturalHeight/topImage.naturalWidth):Number(bgHeight),bottomHeight=bottomImage?Math.round(width*bottomImage.naturalHeight/bottomImage.naturalWidth):0;if(!topHeight||topHeight<100||topHeight+bottomHeight>9000)throw Error('图片比例不适合上下合成，请选用更常规的图片比例。');const canvas=canvasRef.current;if(!canvas||canceled)return;canvas.width=width;canvas.height=topHeight+bottomHeight;const ctx=canvas.getContext('2d');if(bgHeight==='auto')ctx.drawImage(topImage,0,0,width,topHeight);else{const scale=Math.max(width/topImage.naturalWidth,topHeight/topImage.naturalHeight),dw=topImage.naturalWidth*scale,dh=topImage.naturalHeight*scale;ctx.drawImage(topImage,(width-dw)/2,(topHeight-dh)/2,dw,dh);}if(bottomImage)ctx.drawImage(bottomImage,0,topHeight,width,bottomHeight);const stack=compositeFontStack(fontFamily);const missing=missingGlyphs(caption,`${fontWeight} ${fontSizeMax}px ${stack}`);if(missing.length)throw Error('以下字符在当前系统字体中无法显示：'+missing.join(' ')+'。请删改这些字符或更换字体。');let size=Math.min(120,Math.max(20,Number(fontSizeMax)||72)),lines=[];const maxTextWidth=width-paddingX*2,usable=topHeight-paddingY*2;while(size>=20){ctx.font=`${fontWeight} ${size}px ${stack}`;lines=wrapText(ctx,caption,maxTextWidth);if(lines.length*size*lineHeight<=usable)break;size-=2}if(lines.length*size*lineHeight>usable)throw Error('引导语过长，当前背景放不下，请缩短拼接图中的文字、调小字号或调大背景区域高度。');const effectiveInk=ink==='auto'?sampleInkFromImage(topImage):ink;ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillStyle=effectiveInk;ctx.shadowColor=effectiveInk==='#ffffff'?'rgba(0,0,0,.45)':'rgba(255,255,255,.45)';ctx.shadowBlur=12;const lh=size*lineHeight,first=topHeight/2-(lines.length-1)*lh/2;lines.forEach((line,i)=>ctx.fillText(line,width/2,first+i*lh));if(!canceled){setMeta({width,height:topHeight+bottomHeight,topHeight,bottomHeight,fontSize:size,lines:lines.length,ink:effectiveInk});setPreview(canvas.toDataURL('image/png'));}}catch(e){if(!canceled)setError(e.message)}finally{if(!canceled)setRendering(false)}},150);return()=>{canceled=true;clearTimeout(timer)};},[bg?.mediaId,bottom,caption,ink,fontFamily,fontWeight,fontSizeMax,lineHeight,paddingX,paddingY,bgHeight,nonce]);
  async function save(goSchedule){if(!preview||rendering)throw Error('请先完成图片预览。');await perform('media:save-composite',{postId:post.id,dataURL:preview,bgId,caption,publishCaptionWithComposite:publishCaption,render:meta},'拼接图已保存，可用于新排帖');onClose();if(goSchedule)notify('拼接图已保存，请在帖文库点“排帖”安排发布');}
  function download(){if(!preview)return;const a=document.createElement('a');a.href=preview;a.download='composite-'+post.id+'.png';a.click();}
  async function restoreOriginal(){if(!(await confirm('清除已保存的拼接图，恢复用原始图片排帖吗？已经安排的任务不受影响。',{title:'恢复原始图片',confirmLabel:'清除拼接图',danger:true})))return;try{await perform('media:clear-composite',{postId:post.id},'已恢复原图');onClose();}catch(e){setError(e.message)}}
  async function pickBottom(){try{const result=await call('media:pick-image');if(result?.mediaId){setBottom(result.mediaId);setBottomMode('pick');}}catch(e){setError(e.message)}}
  // V8.1.10: 这个编辑器只做模式 ⑦ 本地图片拼接。彩色背景模式 (④⑤)
  // 绝不拼图: 拦截放在全部 Hooks 声明之后 (避免模式切换时 Hooks
  // 数量变化), 只给改模式的入口, 不画拼接预览、不保存拼接图。
  if(isBackgroundMode(mode))return <Modal title="本地图片拼接（仅模式 ⑦）" description="这条帖文当前是彩色背景模式，发布时正文＋背景样式 ID＋原始图片由 Facebook 直接渲染，不需要、也不能拼成一张图。" wide onClose={onClose} submitLabel="改为本地拼接模式 ⑦" onSubmit={async()=>{await perform('entity:save',{kind:'posts',entity:{...post,publishMode:'local_composite'}},'已改为本地图片拼接模式，请再打开编辑器生成拼接图');}}><Note tone="warning">彩色背景模式下，之前 V8.1.8 生成的上下拼接图（如有）已标记停用，不会再用于发布。点“改为本地拼接模式 ⑦”后，这条帖文才改走本地拼图（顶部图案＋正文＋原始图片拼成一张 PNG 上传），且不再按彩色背景发布；不想拼图的话直接关闭，彩色背景模式不需要任何拼接图。</Note></Modal>;
  return <Modal title="制作本地图片拼接（仅模式 ⑦）" description="上方是背景图案与引导语，下方是你自己的图片，最终保存为一张 PNG。上下同宽，下图保持原始比例不裁剪不拉伸。这不是彩色背景模式：彩色背景（④⑤）由 Facebook 按样式 ID 渲染，绝不拼图。" wide onClose={onClose} submitLabel="保存拼接图" onSubmit={()=>save(false)}><div className="composite-layout"><div className="stack"><Field label="拼图顶部图案 ID" hint="只作本地取图依据（到背景图库找顶部图案），不发给 Facebook。严格按 ID 找对应图案，找不到会报错，不会随机换一张。"><div className="input-action"><input value={bgId} onChange={e=>setBg(e.target.value.trim())}/><Button onClick={async()=>{try{await perform('background:resolve',{id:bgId});await refresh()}catch(e){setError(e.message)}}}>读取</Button></div></Field>{savedBg.length>0&&<Field label="或从已加入的背景里选"><select value={bg?.mediaId?bgId:''} onChange={e=>setBg(e.target.value)}><option value="">— 按 ID 输入 —</option>{savedBg.map(b=><option key={b.id} value={b.id}>{b.name||b.id} · {b.id}</option>)}</select></Field>}<div className="row"><Button icon="globe" variant="small" onClick={()=>run('background:open-picker')}>打开背景选择网站</Button></div><Field label="拼接图上方文字"><textarea rows={5} value={caption} onChange={e=>setCaption(e.target.value)}/></Field><Field label="字体"><select value={fontFamily} onChange={e=>setFontFamily(e.target.value)}><option value="sans">无衬线（默认）</option><option value="serif">衬线</option><option value="yahei">微软雅黑</option></select></Field><div className="row"><Field label="字号上限"><input type="number" min="20" max="120" value={fontSizeMax} onChange={e=>setFontSizeMax(Number(e.target.value)||72)}/></Field><Field label="文字粗细"><select value={fontWeight} onChange={e=>setFontWeight(Number(e.target.value))}><option value="400">常规 400</option><option value="600">半粗 600</option><option value="700">粗体 700</option><option value="900">特粗 900</option></select></Field></div><Field label="文字颜色"><select value={ink} onChange={e=>setInk(e.target.value)}><option value="auto">按背景自动（亮底深字 / 暗底白字）</option><option value="#ffffff">白色</option><option value="#1d1d1f">深色</option></select></Field><div className="row"><Field label="文字行距"><input type="number" min="1.1" max="2" step="0.05" value={lineHeight} onChange={e=>setLineHeight(Number(e.target.value)||1.45)}/></Field><Field label="左右边距"><input type="number" min="24" max="200" value={paddingX} onChange={e=>setPaddingX(Number(e.target.value)||72)}/></Field></div><div className="row"><Field label="上下边距"><input type="number" min="16" max="200" value={paddingY} onChange={e=>setPaddingY(Number(e.target.value)||50)}/></Field><Field label="背景区域高度"><select value={bgHeight} onChange={e=>setBgHeight(e.target.value)}><option value="auto">自动（按背景图比例）</option><option value="540">540 px</option><option value="720">720 px</option><option value="1080">1080 px</option></select></Field></div><Field label="原始帖文图片（下半部分）"><select value={bottomMode} onChange={e=>{const v=e.target.value;setBottomMode(v);if(v==='original')setBottom(post.mediaId||'');else if(v==='none')setBottom('');else if(v==='pick')pickBottom();}}><option value="original">帖文原始图片</option><option value="pick">选择本地图片…</option><option value="none">仅背景文案，不拼下图</option></select></Field>{bottom&&<small>已选择图片。下半部分保持原始宽高比例，不裁剪、不拉伸。</small>}{!bottom&&bottomMode==='original'&&<small>这条帖文没有可用的原始图片，请选择本地图片或仅用背景文案。</small>}<label className="check"><input type="checkbox" checked={publishCaption} onChange={e=>setPublishCaption(e.target.checked)}/>发布时同时在正文里再发一遍引导语（默认不勾：文案只在图片上）</label><Note>上方文字同时保存为这条帖文的引导语，但默认只画在图片上、不再重复发正文。新排帖使用拼接图，已经安排的任务保留原内容快照。</Note>{error&&<div className="form-error">{error}</div>}</div><div className="stack"><div className="composite-preview">{preview?<img src={preview} alt="上下拼接图预览"/>:<div className="empty"><Icon name="image" size={36}/><p>{rendering?'正在生成预览…':bg?.mediaId?'请选择下方图片':'读取一个背景，再选择下方图片'}</p></div>}<canvas ref={canvasRef} hidden/></div>{meta&&<small>预览：{meta.width}×{meta.height} · 上 {meta.topHeight}px / 下 {meta.bottomHeight}px · 字号 {meta.fontSize}px · {meta.lines} 行 · 墨色 {meta.ink}</small>}<div className="row wrap"><Button icon="refresh" disabled={rendering||!bg?.mediaId} onClick={()=>{setPreview('');setNonce(n=>n+1)}}>重新生成</Button><Button icon="download" disabled={!preview} onClick={download}>下载拼接图</Button><Button variant="small ghost" disabled={!post.compositeMedia} onClick={restoreOriginal}>恢复原图</Button><Button icon="calendar" variant="primary" disabled={!preview||rendering} onClick={()=>save(true)}>使用拼接图安排发布</Button></div></div></div></Modal>;
}
