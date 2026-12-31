'use strict';

const {prepareEntity,postContentKey} = require('./domain.cjs');
const {parseFacebookCookies} = require('./cookie-import.cjs');
const templates = {
  pages:{headers:['专页ID','专页名称','专页链接','导入日志'],fields:['id','name','url'],sample:['123456789012345','示例专页','https://www.facebook.com/123456789012345','']},
  groups:{headers:['头像','小组链接','小组ID','小组名称','小组总人数','导入日志'],fields:['avatar','url','id','name','memberCount'],sample:['','https://www.facebook.com/groups/123456789012345','123456789012345','示例小组','6898','']},
  accounts:{headers:['账号名称','登录用户名','登录密码','二步验证','Facebook账号ID','Cookie','用途（可选）','导入日志'],fields:['name','email','password','totp','fbid','cookie','role'],sample:['工作账号','your-account@example.com','','','','','','']},
  posts:{headers:['分组（可选）','引导语','中文引导语（参考，不发布）','引导语编号','推广链接','背景图ID','封面（Reels/视频可选）','Google Drive 素材链接','帖文类型（可选）','置顶留言（可选）','备注（可选）','导入日志'],fields:['group','foreign','zh','guideNo','promo','bgId','cover','drive','publishMode','pinnedComment','note'],sample:['示例分组','','中文参考','','','','https://drive.google.com/file/d/EXAMPLE_COVER_ID/view','https://drive.google.com/file/d/EXAMPLE_FILE_ID/view','Reels','','','']},
  backgrounds:{headers:['背景图ID','背景图名称（可选）','图片链接（可选）','背景预览图链接（可选）','背景分类（可选）','建议文字颜色（可选）','导入日志'],fields:['id','name','url','previewUrl','category','suggestedInk'],sample:['168094414044546','背景图','','','','','']}
};
function normalized(value){return String(value).replace(/^\uFEFF/,'').replace(/[（(].*?[）)]/g,'').replace(/[\s_-]+/g,'').toLowerCase();}
const aliases={
  pages:{id:['专页ID','pageId','id','Facebook专页ID'],name:['专页名称','专页名字','name','pageName'],url:['专页链接','url','pageUrl']},
  groups:{id:['小组ID','groupId','id'],name:['小组名称','小组名字','name','groupName'],url:['小组链接','url','groupUrl'],avatar:['头像链接','小组头像','小组头像链接','谷歌头像链接','谷歌头像','Google头像链接','Google头像','头像','avatar','avatarUrl','Google Drive头像链接'],memberCount:['小组总人数','总人数','小组人数','成员数','memberCount','members'],group:['分组','小组分组','分类','group']},
  accounts:{id:['账号ID','id','accountId'],name:['账号名称','账号名字','name'],email:['登录用户名','用户名','登录邮箱或手机号','登录邮箱','登录账号','邮箱','email','username','login','账号'],password:['登录密码','密码','password','pass','pwd'],totp:['二步验证','二步验证码','二步验证密钥','验证器密钥','2FA','2fa','totp','secret','otp'],fbid:['Facebook账号ID','FacebookID','Facebook ID','FB账号ID','facebookId','fbid','uid'],cookie:['Cookie','Cookies','Facebook Cookie','FB Cookie','登录Cookie','会话Cookie','cookie','cookies'],role:['用途','角色','role'],group:['分组','账号分组','账号组别','分组名称','group'],note:['备注','账号备注','说明','note','remark','memo'],avatarUrl:['头像链接','谷歌头像链接','谷歌头像','Google头像链接','头像','avatarUrl','avatar']},
  posts:{id:['帖文ID','id','postId'],group:['分组','帖文分组','内容分组','分类','group'],foreign:['引导语','外文引导语','外文内容','外文文案','外文正文','foreign','foreignText','caption'],zh:['中文引导语','中文内容','中文文案','中文翻译','中文参考','中文正文','中文说明','中文译文','内容中文','中文','译文','翻译','zh','zhText','chinese','chineseText','translation'],guideNo:['引导语编号','guideNo'],promo:['推广链接','promo'],bgId:['背景图ID','bgId','backgroundId'],cover:['封面','封面链接','封面图','封面图片','Reels封面','视频封面','cover','coverUrl','coverImage','thumbnail'],drive:['Google Drive素材链接','Google Drive素材','Google Drive链接','谷歌网盘链接','网盘链接','素材链接','drive','driveUrl','videoUrl'],note:['备注','说明','note','remark','memo'],aiLabel:['内部AI标签','aiLabel'],fbAiLabel:['AI标签','AI标签开关','Facebook AI标签','FB AI标签','添加AI标签','fbAiLabel'],whatsappButton:['WhatsApp按钮','WhatsApp','WhatsApp开关','添加WhatsApp按钮','whatsappButton'],publishMode:['帖文类型','发布模式','类型','帖文模式','发布类型','publishMode','mode','postType','type'],pinnedComment:['置顶留言','置顶评论','首评','自动置顶留言','自动评论','留言置顶','置頂留言','釘選留言','pinnedComment','pinned_comment','firstComment']},
  backgrounds:{id:['背景图ID','id','backgroundId'],name:['背景图名称','名称','name'],url:['图片链接','背景图链接','url','imageUrl'],previewUrl:['背景预览图链接','预览图链接','previewUrl','previewImage'],category:['背景分类','分类','category'],suggestedInk:['建议文字颜色','文字颜色','suggestedInk','ink']}
};
function separator(text){let comma=0,tab=0,quote=false;for(let i=0;i<text.length;i++){const ch=text[i];if(ch==='"'){if(quote&&text[i+1]==='"'){i++;continue;}quote=!quote;}else if(!quote){if(ch==='\n'||ch==='\r')break;if(ch===',')comma++;if(ch==='\t')tab++;}}return tab>comma?'\t':',';}
function parseDelimited(source){
  const input=String(source).replace(/^\uFEFF/,''),delimiter=separator(input),rows=[];
  let row=[],field='',quoted=false,closed=false,line=1,startLine=1,record=0;
  // record = 表格行号（含空行，第 1 行是表头），用于把导入结果写回 Google 表格对应行。
  const push=()=>{row.push(field);record++;if(row.some(v=>v.trim()))rows.push({values:row,line:startLine,record});row=[];field='';closed=false;startLine=line;};
  for(let i=0;i<input.length;i++){
    const ch=input[i];
    if(quoted){if(ch==='"'){if(input[i+1]==='"'){field+='"';i++;}else{quoted=false;closed=true;}}else{field+=ch;if(ch==='\n')line++;}continue;}
    if(ch==='"'){const fs0=field.trimStart();if(fs0.startsWith('=')||fs0.startsWith('[')||fs0.startsWith('{')){field+=ch;continue;}if(field!=='')throw new Error('第 '+line+' 行引号位置无效。');quoted=true;continue;}
    if(ch===delimiter){row.push(field);field='';closed=false;continue;}
    if(ch==='\n'||ch==='\r'){if(ch==='\r'&&input[i+1]==='\n')i++;line++;push();continue;}
    if(closed&&ch.trim())throw new Error('第 '+line+' 行引号后存在多余内容。');
    if(!closed)field+=ch;
  }
  if(quoted)throw new Error('CSV 引号未闭合。');
  if(row.length||field||closed)push();
  return rows;
}
const IMPORT_LOG_HEADER='导入日志';
const IMPORT_LOG_ALIASES=['导入日志','导入状态','导入结果','日志','importLog','import_log','log'];
function isImportLogHeader(header){
  const norm=normalized(header);
  return Boolean(norm)&&IMPORT_LOG_ALIASES.some(a=>normalized(a)===norm);
}
function isAlreadyImportedLog(value){
  const s=String(value??'').trim();
  if(!s)return false;
  if(/^(?:✅|🔄|✔|🎉)/.test(s))return true;
  if(/^(?:❌|⚠️|⚠|🚫|🔗|🍪|🔁|📝|⏸|❗)/.test(s))return false;
  if(/(?:导入失败|失败|未导入|出错|错误|无效|缺少|重复编号|格式有误|信息不完整)/i.test(s))return false;
  return true;
}
function errorEmojiForMessage(message){
  const s=String(message||'');
  if(/Cookie|c_user|xs/i.test(s))return '🍪';
  if(/缺少|不能为空|必须提供|至少填写|名称不能为空/i.test(s))return '⚠️';
  if(/链接|Drive|URL|域名|文件夹|表格链接|HTTPS/i.test(s))return '🔗';
  if(/重复/i.test(s))return '🔁';
  if(/ID|数字|背景样式|发布模式|列数|引号|格式/i.test(s))return '📝';
  return '❌';
}
function rowDisplayLabel(kind,item,line){
  const first=String(item.name||item.foreign||item.zh||item.email||item.id||item.url||'').trim();
  return first?first.slice(0,48):`第 ${line} 行`;
}
function parseImport(kind,content,options={}){
  const skipLogged=options?.skipLogged===true;
  if(!templates[kind])throw new Error('仅支持专页、小组、账号、帖文库和背景图库导入。');
  if(typeof content!=='string'||Buffer.byteLength(content)>32*1024*1024)throw new Error('导入内容需为 32 MB 以内的 CSV / TSV 文本。');
  let parsed;try{parsed=parseDelimited(content);}catch(error){return{rows:[],errors:[{row:0,message:error.message,emoji:'📝'}],skippedRows:[],headers:[],fatalError:true,hasLogColumn:false,allSkipped:false};}
  if(!parsed.length)return{rows:[],errors:[{row:1,message:'文件为空。',emoji:'⚠️'}],skippedRows:[],headers:[],fatalError:true,hasLogColumn:false,allSkipped:false};
  const headers=parsed.shift().values,map=headers.map(h=>Object.entries(aliases[kind]).find(([,list])=>list.some(a=>normalized(a)===normalized(h)))?.[0]||'');
  const logColIndex=headers.findIndex(isImportLogHeader);
  const errors=[],rows=[],skippedRows=[],seen=new Set(),accountSecrets=[],secretFlags=[],rowSheetRows=[];
  if(!map.some(Boolean))errors.push({row:1,message:'无法识别表头，请下载对应模板。',emoji:'📝'});
  const mapped=map.filter(Boolean);if(new Set(mapped).size!==mapped.length)errors.push({row:1,message:'表头中有重复的同类字段。',emoji:'📝'});
  if(parsed.length>50000)errors.push({row:0,message:'一次最多导入 50000 行。',emoji:'⚠️'});
  if(errors.length)return{rows,errors,skippedRows,headers,fatalError:true,hasLogColumn:logColIndex>=0,allSkipped:false};
  for(const source of parsed){
    const item={};
    map.forEach((key,index)=>{if(key)item[key]=['foreign','zh','pinnedComment'].includes(key)?source.values[index]??'':String(source.values[index]??'').trim();});
    const rawLogText=logColIndex>=0?String(source.values[logColIndex]??'').trim():'';
    // V8.1.30: 兼容表格里用 =IMAGE("https://...") 函数包裹的头像列，自动提取内部图片链接。
    for (const imgKey of ['avatar', 'avatarUrl']) {
      if (typeof item[imgKey] === 'string' && /^\s*=?\s*IMAGE\s*\(/i.test(item[imgKey])) {
        const m = item[imgKey].match(/IMAGE\s*\(\s*["']([^"']+)["']/i);
        item[imgKey] = m ? m[1].trim() : '';
      }
    }
    const sheetRow=source.record||source.line;
    const label=rowDisplayLabel(kind,item,sheetRow);
    const hasExtraNonEmpty=source.values.length>headers.length&&source.values.slice(headers.length).some(v=>String(v??'').trim());
    if(hasExtraNonEmpty){
      errors.push({row:source.line,sheetRow,message:'数据列数超过表头，请检查逗号与引号。',emoji:'📝',label});
      continue;
    }
    // V8.1.24: 若整行有效数据列都为空（例如删除了内容但仍残留“导入日志”列文字），按空行忽略。
    if(!Object.values(item).some(v=>String(v??'').trim()))continue;
    // V8.1.60: 若开启“跳过已有导入日志”，且该行“导入日志”列已有成功记录（不含失败/错误提示），直接跳过！
    if(skipLogged&&isAlreadyImportedLog(rawLogText)){
      skippedRows.push({row:source.line,sheetRow,label,logText:rawLogText});
      continue;
    }
    if(item.aiLabel!==undefined)item.aiLabel=!['0','false','否','关','关闭'].includes(String(item.aiLabel).toLowerCase());
    // V8.1.23: “AI标签 / WhatsApp按钮”列：填 是 / 开 / 1 / true / on 表示发布时开启，留空或其他为关。
    for(const flag of ['fbAiLabel','whatsappButton'])if(item[flag]!==undefined)item[flag]=['1','true','是','开','开启','on','yes','y','√','✓'].includes(String(item[flag]).trim().toLowerCase());
    let importedPassword='',importedTotp='',importedCookie='';
    if(kind==='accounts'){
      if(item.password!==undefined){importedPassword=String(item.password||'').trim();delete item.password;}
      if(item.totp!==undefined){importedTotp=String(item.totp||'').trim();delete item.totp;}
      if(item.cookie!==undefined){importedCookie=String(item.cookie||'').trim();delete item.cookie;}
    }
    try{
      if(kind==='accounts'&&importedCookie){
        const parsedCookie=parseFacebookCookies(importedCookie);
        if(!item.fbid&&parsedCookie.cUser)item.fbid=parsedCookie.cUser;
      }
      const row=prepareEntity(kind,item);
      if(kind==='posts'&&!item.id){row.id='post_import_'+postContentKey(row).slice(0,32);row._importGeneratedId=true;}
      if(kind==='accounts'&&!item.id){row._importGeneratedId=true;}
      if(seen.has(row.id)&&!row._importGeneratedId)throw new Error('同一文件中存在重复编号：'+row.id);
      seen.add(row.id);
      if(kind==='accounts'){
        if(importedPassword||importedTotp||importedCookie)accountSecrets.push({index:rows.length,password:importedPassword,totp:importedTotp,cookie:importedCookie});
        secretFlags.push({hasPassword:Boolean(importedPassword),hasTotp:Boolean(importedTotp),...(importedCookie?{hasCookie:true}:{})});
      }
      rows.push(row);rowSheetRows.push(sheetRow);
    }catch(error){errors.push({row:source.line,sheetRow,message:error.message,emoji:errorEmojiForMessage(error.message),label});}
  }
  const allSkipped=!rows.length&&!errors.length&&skippedRows.length>0;
  if(!rows.length&&!errors.length&&!skippedRows.length)errors.push({row:2,message:'没有可导入的数据行。',emoji:'⚠️'});
  const base={rows,errors,skippedRows,headers,rowSheetRows,hasLogColumn:logColIndex>=0,fatalError:false,allSkipped};
  return kind==='accounts'?{...base,accountSecrets,secretFlags}:base;
}
function commitImport(domain,kind,input,options={}){
  if(!templates[kind])throw new Error('不支持的导入类型。');
  const allowPartial=options?.allowPartial===true;
  const parsed=typeof input==='string'?parseImport(kind,input,{skipLogged:options?.skipLogged===true}):Array.isArray(input)?{rows:input,errors:[],skippedRows:[]}:input;
  if(!parsed||!Array.isArray(parsed.rows))throw new Error('导入预览无效。');
  if(!allowPartial){
    if(parsed.errors?.length)throw new Error('导入未执行：第 '+parsed.errors[0].row+' 行 '+parsed.errors[0].message);
    if(!parsed.rows.length)throw new Error('没有可导入的数据。');
    const before=new Set(domain.store?.read()[kind]?.map(row=>row.id)||[]);
    const result=domain.importEntities(kind,parsed.rows),unique=new Set(result.map(row=>row.id));
    const addedCount=[...unique].filter(id=>!before.has(id)).length;
    // V8.1.24: 每一行的导入结果（新增 / 更新），用于写回表格“导入日志”列。
    const rowStatuses=result.map(row=>before.has(row.id)?'updated':'added');
    return{count:result.length,uniqueCount:unique.size,addedCount,reusedCount:result.length-addedCount,rows:result,rowStatuses};
  }
  if(parsed.fatalError)throw new Error('导入未执行：'+(parsed.errors?.[0]?.message||'导入格式无效。'));
  const parseErrors=Array.isArray(parsed.errors)?parsed.errors:[];
  const skippedCount=Array.isArray(parsed.skippedRows)?parsed.skippedRows.length:0;
  if(!parsed.rows.length){
    return {count:0,uniqueCount:0,addedCount:0,reusedCount:0,skippedCount,failedCount:parseErrors.length,rows:[],rowStatuses:[],committedIndices:[],rowErrors:[...parseErrors],commitErrors:[]};
  }
  const before=new Set(domain.store?.read()[kind]?.map(row=>row.id)||[]);
  let savedRows=[],committedIndices=[],commitErrors=[];
  try{
    savedRows=domain.importEntities(kind,parsed.rows);
    committedIndices=savedRows.map((_,idx)=>idx);
  }catch{
    // 批量提交异常时降级逐行写入，确保单行错误绝不连累其他正常行！
    for(let i=0;i<parsed.rows.length;i++){
      try{
        const one=domain.importEntities(kind,[parsed.rows[i]]);
        if(one&&one[0]){savedRows.push(one[0]);committedIndices.push(i);}
      }catch(err){
        const sheetRow=parsed.rowSheetRows?.[i]||(i+2);
        const msg=String(err?.message||err||'写入失败');
        commitErrors.push({row:sheetRow,sheetRow,message:msg,emoji:errorEmojiForMessage(msg),label:rowDisplayLabel(kind,parsed.rows[i],sheetRow)});
      }
    }
  }
  const unique=new Set(savedRows.map(row=>row.id));
  const addedCount=[...unique].filter(id=>!before.has(id)).length;
  const rowStatuses=savedRows.map(row=>before.has(row.id)?'updated':'added');
  const rowErrors=[...parseErrors,...commitErrors];
  return {
    count:savedRows.length,
    uniqueCount:unique.size,
    addedCount,
    reusedCount:savedRows.length-addedCount,
    skippedCount,
    failedCount:rowErrors.length,
    rows:savedRows,
    rowStatuses,
    committedIndices,
    rowErrors,
    commitErrors,
  };
}
function toCSV(rows,headers){
  const columns=headers.map(h=>typeof h==='string'?{key:h,label:h}:h);
  const cell=value=>{let t=value==null?'':String(value);if(!/^-?\d+(?:\.\d+)?$/.test(t)&&/^[\s\x00-\x1f]*[=+\-@\t\r]/.test(t))t="'"+t;return /[",\r\n]/.test(t)?'"'+t.replaceAll('"','""')+'"':t;};
  return '\uFEFF'+[columns.map(c=>cell(c.label??c.key)).join(','),...rows.map(row=>columns.map((c,index)=>cell(Array.isArray(row)?row[index]:row[c.key])).join(','))].join('\r\n')+'\r\n';
}
function templateCSV(kind){const t=templates[kind];if(!t)throw new Error('未知模板。');return toCSV([],t.headers);}
// V8.1.24 / V8.1.60: 按导入结果生成“导入日志”每一行的带表情符号说明（纯函数，便于测试）。
function buildImportLogEntries({parsed={},saved=null,error='',stamp=''}={}){
  const out=[];
  if(!saved&&(error||(parsed.errors||[]).length)){
    for(const e of parsed.errors||[])if(e.sheetRow>1)out.push({row:e.sheetRow,status:'failed',emoji:e.emoji||errorEmojiForMessage(e.message),message:'❌ 导入失败 '+stamp+' · '+String(e.message||'').slice(0,300)});
    const failedRows=new Set(out.map(e=>e.row));
    for(const row of parsed.rowSheetRows||[])if(!failedRows.has(row))out.push({row,status:'paused',emoji:'⏸',message:'⏸ 未导入 '+stamp+' · 本次有其他行出错，整批未写入，请修正后重新导入'});
    return out;
  }
  const sheetRows=parsed.rowSheetRows||[];
  const committedIndices=Array.isArray(saved?.committedIndices)?saved.committedIndices:sheetRows.map((_,i)=>i);
  const savedRows=Array.isArray(saved?.rows)?saved.rows:[];
  for(let i=0;i<savedRows.length;i++){
    const origIdx=committedIndices[i];
    const row=sheetRows[origIdx];
    if(!(row>1))continue;
    const st=saved?.rowStatuses?.[i];
    const id=savedRows[i]?.id||'';
    const hasCookie=Boolean(parsed.secretFlags?.[origIdx]?.hasCookie);
    const cookieTag=hasCookie?'（含 Cookie）':'';
    out.push({
      row,
      status:st==='updated'?'updated':'added',
      emoji:st==='updated'?'🔄':'✅',
      message:(st==='updated'?'🔄 已更新 ':'✅ 已导入 ')+stamp+cookieTag+(id?' · '+id:''),
    });
  }
  const allErrors=[...(parsed.errors||[]),...(saved?.commitErrors||[])];
  for(const e of allErrors){
    if(!(e.sheetRow>1))continue;
    const em=e.emoji||errorEmojiForMessage(e.message);
    const prefix=em&&em!=='❌'?`❌ ${em} 导入失败 `:'❌ 导入失败 ';
    out.push({
      row:e.sheetRow,
      status:'failed',
      emoji:em,
      message:prefix+stamp+' · '+String(e.message||'').slice(0,300),
    });
  }
  out.sort((a,b)=>a.row-b.row);
  return out;
}
function columnLetter(index){let n=Number(index)+1,s='';while(n>0){const m=(n-1)%26;s=String.fromCharCode(65+m)+s;n=Math.floor((n-1)/26);}return s;}
module.exports={templates,aliases,parseImport,commitImport,toCSV,templateCSV,parseDelimited,buildImportLogEntries,columnLetter,IMPORT_LOG_HEADER,IMPORT_LOG_ALIASES,isImportLogHeader,isAlreadyImportedLog,errorEmojiForMessage};
