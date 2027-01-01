'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {atomicWriteFile}=require('./store.cjs');
const HEADER=Buffer.from('MUSE-VAULT-1\n');
const EMPTY=()=>({version:1,accounts:{},museProxies:{},museMcp:{token:'',graceTokens:[],tunnelToken:''},keys:{gemini:[],geminiHealth:[],groq:[],groqHealth:[],keyMeta:{gemini:{},groq:{},tokens:{}},meta:{},pagePicture:'',userToken:'',appToken:'',googleServiceAccount:'',googleServiceAccountMeta:'',googleOAuthToken:'',driveToken:''}});
const DEFAULT_KEY_ROTATION_DAYS=90;
const SINGLE_TOKEN_FIELDS=['pagePicture','userToken','appToken','googleServiceAccount','driveToken'];
// V8.1.12 lane C：Gemini 配额标记只在一段时间内跳过该 Key（配额会恢复，
// 不能永久拉黑）；未启用 / 无效则一直跳过，直到删 Key 或点“重新检测”。
const GEMINI_QUOTA_SKIP_MS=60*60*1000;
const GEMINI_ENABLE_BASE='https://console.developers.google.com/apis/api/generativelanguage.googleapis.com/overview?project=';
const VALID_KEY_HEALTH_STATUSES=new Set(['disabled','invalid','quota','ok','blocked','error']);
// V8.1.61: 脱敏记忆白名单——仅记住真正的秘密值（密码、私钥、Token、API Key、Cookie 值），
// 绝不把 Service Account 的公共元数据（如 universe_domain:"googleapis.com"、project_id、
// client_email、token_uri）或健康记录状态（如 status:"blocked"）加入脱敏集合，
// 防止把正常错误提示与启用链接误改写成 sheets.[已隐藏]?project=[已隐藏]。
const NON_SECRET_OBJECT_KEYS=new Set([
  'type','project_id','projectId','client_email','clientEmail','client_id','clientId',
  'auth_uri','token_uri','auth_provider_x509_cert_url','client_x509_cert_url','universe_domain',
  'fileName','filePath','importedAt','updatedAt','addedAt','rotatedAt','expiry_date','expires_at','expires_in',
  'token_type','scope','googleServiceAccountMeta','keyMeta','geminiHealth','groqHealth',
  'reason','model','status','last4','latencyMs','version',
  'name','domain','path','sameSite','secure','httpOnly','hostOnly','session','storeId','expirationDate',
]);
const NON_SECRET_LITERAL_VALUES=new Set([
  'googleapis.com','google.com','facebook.com','.facebook.com','www.facebook.com',
  'service_account','Bearer','bearer','blocked','invalid','disabled','untested',
  'no_restriction','unspecified','strict','pending','active',
]);
function isNonSecretLiteral(s){
  if(NON_SECRET_LITERAL_VALUES.has(s))return true;
  if(/^https?:\/\/(?:accounts|oauth2|www)\.google(?:apis)?\.com\b/i.test(s))return true;
  if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(s))return true;
  return false;
}
function geminiEnableUrl(projectId){return GEMINI_ENABLE_BASE+String(projectId||'');}
function geminiHealthBlocked(record,now=Date.now()){
  if(!record||typeof record!=='object')return false;
  if(record.status==='disabled'||record.status==='invalid')return true;
  if(record.status==='quota'){const t=Date.parse(record.updatedAt||'');return Number.isFinite(t)?now-t<GEMINI_QUOTA_SKIP_MS:true;}
  return false;
}
function groqHealthBlocked(record,now=Date.now()){
  if(!record||typeof record!=='object')return false;
  if(record.status==='invalid')return true;
  if(record.status==='quota'){const t=Date.parse(record.updatedAt||'');return Number.isFinite(t)?now-t<GEMINI_QUOTA_SKIP_MS:true;}
  return false;
}
// V8.1.41: 批量粘贴 Key 解析（支持换行、中英文逗号、分号、制表符、空格，
// 自动清理引号与常见序号前缀并去重）。
function parseBatchKeyList(input){
  const chunks=Array.isArray(input)?input.map(x=>String(x??'')):[String(input??'')];
  const out=[];
  for(const chunk of chunks){
    for(const rawLine of chunk.split(/\r?\n/)){
      const stripped=rawLine.replace(/^\s*(?:\d{1,3}[.)、:：]\s*|[-*•]\s*)/,'').trim();
      if(!stripped)continue;
      for(const part of stripped.split(/[,，;；\t\s]+/)){
        const token=part.replace(/^["'`]+|["'`]+$/g,'').trim();
        if(token)out.push(token);
      }
    }
  }
  return [...new Set(out)];
}
const clone=v=>JSON.parse(JSON.stringify(v));
const validAccountId=id=>typeof id==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(id)&&!['__proto__','constructor','prototype'].includes(id);
function normalizeTotp(value){
  const s=String(value||'').replace(/\s/g,'').replace(/=+$/,'').toUpperCase();
  if(!s)return '';
  if(!/^[A-Z2-7]{16,512}$/.test(s))throw Error('二步验证需要 Base32 长期密钥，不是六位验证码。');
  return s;
}
function validatePayload(input){
  if(!input||typeof input!=='object'||Array.isArray(input))throw Error('凭据格式错误');
  const out=EMPTY();
  for(const [id,a] of Object.entries(input.accounts||{})){
    if(!validAccountId(id)||!a||typeof a!=='object')throw Error('账号凭据格式错误');
    const cookies=typeof a.cookies==='string'?a.cookies.trim():'';
    if(cookies.length>512*1024)throw Error('账号 Cookie 数据过大（上限 512 KB）');
    out.accounts[id]={password:String(a.password||''),totp:normalizeTotp(a.totp||''),...(cookies?{cookies}:{})};
    if(out.accounts[id].password.length>4096)throw Error('密码字段过长');
  }
  for(const [id,proxy] of Object.entries(input.museProxies||{})){
    if(!validAccountId(id))continue;
    const pStr=String(proxy||'').trim();
    if(pStr&&pStr.length<=1024)out.museProxies[id]=pStr;
  }
  const mm=input.museMcp&&typeof input.museMcp==='object'&&!Array.isArray(input.museMcp)?input.museMcp:{};
  out.museMcp={
    token:String(mm.token||'').trim().slice(0,256),
    graceTokens:(Array.isArray(mm.graceTokens)?mm.graceTokens:[])
      .filter(x=>x&&typeof x==='object'&&typeof x.token==='string'&&x.token.trim())
      .map(x=>({token:String(x.token).trim().slice(0,256),expiresAt:Number(x.expiresAt)||0}))
      .filter(x=>x.expiresAt>Date.now())
      .slice(-8),
    tunnelToken:String(mm.tunnelToken||'').trim().slice(0,2048),
  };
  const k=input.keys||{};
  for(const n of ['pagePicture','userToken','appToken','googleServiceAccount','googleServiceAccountMeta','googleOAuthToken','driveToken'])out.keys[n]=String(k[n]||'');
  // V8.1.12 lane C：keys.gemini 由单个字符串改成数组（与 groq 同口径：
  // 去重、trim、去空、上限 100）。旧的单字符串一次性迁移进单元素数组，
  // 绝不丢用户已存的 Key；备份 / 旧备份里的字符串形式也在这里归一化。
  out.keys.gemini=[...new Set((Array.isArray(k.gemini)?k.gemini:typeof k.gemini==='string'?[k.gemini]:[]).map(String).map(x=>x.trim()).filter(Boolean))];
  if(out.keys.gemini.length>100)throw Error('Gemini 密钥最多保存 100 个');
  // 健康记录只存末 4 位与状态，绝不存完整 Key。两把 Key 末 4 位撞上的
  // 概率极低，撞上时按最近一条处理（Map 后写覆盖先写）。过期的配额
  // 标记在这里丢弃（配额会恢复）；无对应 Key 的记录也丢弃。
  const knownLast4=new Set(out.keys.gemini.map(x=>x.slice(-4)));
  const healthByLast4=new Map();
  for(const h of Array.isArray(k.geminiHealth)?k.geminiHealth:[]){
    if(!h||typeof h!=='object')continue;
    const last4=String(h.last4||'').slice(-4);
    if(!last4||!knownLast4.has(last4))continue;
    if(!VALID_KEY_HEALTH_STATUSES.has(h.status))continue;
    const updatedAt=String(h.updatedAt||'');
    if(h.status==='quota'&&Number.isFinite(Date.parse(updatedAt))&&Date.now()-Date.parse(updatedAt)>=GEMINI_QUOTA_SKIP_MS)continue;
    const latencyNum=Number(h.latencyMs);
    healthByLast4.set(last4,{last4,status:h.status,projectId:String(h.projectId||'').replace(/[^0-9]/g,'').slice(0,32),reason:String(h.reason||'').slice(0,200),...(h.model?{model:String(h.model).slice(0,80)}:{}),...(Number.isFinite(latencyNum)&&latencyNum>=0?{latencyMs:Math.round(latencyNum)}:{}),updatedAt:updatedAt||new Date().toISOString()});
  }
  out.keys.geminiHealth=[...healthByLast4.values()];
  out.keys.groq=[...new Set((Array.isArray(k.groq)?k.groq:typeof k.groq==='string'?[k.groq]:[]).map(String).map(x=>x.trim()).filter(Boolean))];
  if(out.keys.groq.length>100)throw Error('Groq 密钥最多保存 100 个');
  const knownGroqLast4=new Set(out.keys.groq.map(x=>x.slice(-4)));
  const groqHealthByLast4=new Map();
  for(const h of Array.isArray(k.groqHealth)?k.groqHealth:[]){
    if(!h||typeof h!=='object')continue;
    const last4=String(h.last4||'').slice(-4);
    if(!last4||!knownGroqLast4.has(last4))continue;
    if(!VALID_KEY_HEALTH_STATUSES.has(h.status))continue;
    const updatedAt=String(h.updatedAt||'');
    if(h.status==='quota'&&Number.isFinite(Date.parse(updatedAt))&&Date.now()-Date.parse(updatedAt)>=GEMINI_QUOTA_SKIP_MS)continue;
    const latencyNum=Number(h.latencyMs);
    groqHealthByLast4.set(last4,{last4,status:h.status,reason:String(h.reason||'').slice(0,200),...(h.model?{model:String(h.model).slice(0,80)}:{}),...(Number.isFinite(latencyNum)&&latencyNum>=0?{latencyMs:Math.round(latencyNum)}:{}),updatedAt:updatedAt||new Date().toISOString()});
  }
  out.keys.groqHealth=[...groqHealthByLast4.values()];
  // 密钥生命周期元数据（只存末 4 位或字段名与时间戳，绝不存完整密钥），用于轮换老化提醒。
  const rawMeta=k.keyMeta&&typeof k.keyMeta==='object'&&!Array.isArray(k.keyMeta)?k.keyMeta:{};
  const normIso=v=>{const s=String(v||'').trim();return s&&Number.isFinite(Date.parse(s))?new Date(Date.parse(s)).toISOString():'';};
  const nowIso=new Date().toISOString();
  const cleanPoolMeta=(poolKeys,srcObj)=>{
    const res={};
    const src=srcObj&&typeof srcObj==='object'&&!Array.isArray(srcObj)?srcObj:{};
    for(const full of poolKeys){
      const l4=full.slice(-4);
      const entry=Object.hasOwn(src,l4)&&src[l4]&&typeof src[l4]==='object'?src[l4]:{};
      const addedAt=normIso(entry.addedAt)||nowIso;
      const rotatedAt=normIso(entry.rotatedAt)||'';
      res[l4]={addedAt,...(rotatedAt?{rotatedAt}:{})};
    }
    return res;
  };
  out.keys.keyMeta={
    gemini:cleanPoolMeta(out.keys.gemini,rawMeta.gemini),
    groq:cleanPoolMeta(out.keys.groq,rawMeta.groq),
    tokens:{},
  };
  const srcTokens=rawMeta.tokens&&typeof rawMeta.tokens==='object'&&!Array.isArray(rawMeta.tokens)?rawMeta.tokens:{};
  for(const field of SINGLE_TOKEN_FIELDS){
    if(out.keys[field]){
      const entry=Object.hasOwn(srcTokens,field)&&srcTokens[field]&&typeof srcTokens[field]==='object'?srcTokens[field]:{};
      out.keys.keyMeta.tokens[field]={updatedAt:normIso(entry.updatedAt)||nowIso};
    }
  }
  for(const [id,t] of Object.entries(k.meta||{})){
    if(!/^\d{5,30}$/.test(id))throw Error('Page Token 对应的专页 ID 必须为数字');
    if(String(t).trim())out.keys.meta[id]=String(t).trim();
  }
  if(out.keys.googleServiceAccount){
    let service;try{service=JSON.parse(out.keys.googleServiceAccount);}catch{throw Error('Google 服务账号必须为完整 JSON');}
    if(service.type!=='service_account'||!service.client_email||!service.private_key)throw Error('Google 服务账号 JSON 缺少必要字段');
  }
  // V8.1.6: 服务账号元数据（文件名/路径/邮箱/导入时间）与 OAuth Token
  // 对象都以 JSON 字符串存在同一加密 vault 里，绝不含私钥或 token
  // 全文以外的秘密以外的字段——元数据里出现 private_key /
  // access_token / refresh_token 即拒收，防止误把秘密写进元数据。
  if(out.keys.googleServiceAccountMeta){
    let meta;try{meta=JSON.parse(out.keys.googleServiceAccountMeta);}catch{throw Error('Google 服务账号元数据格式无效');}
    if(!meta||typeof meta!=='object'||Array.isArray(meta))throw Error('Google 服务账号元数据格式无效');
    if(meta.private_key||meta.access_token||meta.refresh_token)throw Error('Google 服务账号元数据不能包含私钥或令牌');
  }
  if(out.keys.googleOAuthToken){
    let token;try{token=JSON.parse(out.keys.googleOAuthToken);}catch{throw Error('Google OAuth Token 格式无效');}
    if(!token||typeof token!=='object'||Array.isArray(token))throw Error('Google OAuth Token 格式无效');
    if(!token.access_token&&!token.refresh_token)throw Error('Google OAuth Token 缺少 access_token 或 refresh_token');
    if(token.private_key)throw Error('Google OAuth Token 不能包含私钥');
  }
  if(Buffer.byteLength(JSON.stringify(out))>8*1024*1024)throw Error('凭据数据过大');
  return out;
}
class Vault{
  constructor({dataDir,safeStorage}){
    this.path=path.join(dataDir,'credentials.vault');this.safe=safeStorage;this.payload=EMPTY();this.locked=false;this.warning='';this.known=new Set();
    fs.mkdirSync(dataDir,{recursive:true,mode:0o700});
    if(fs.existsSync(this.path)){
      try{
        this.assertAvailable();const raw=fs.readFileSync(this.path);
        if(raw.length>8*1024*1024||!raw.subarray(0,HEADER.length).equals(HEADER))throw Error('凭据文件格式无效');
        this.payload=validatePayload(JSON.parse(this.safe.decryptString(raw.subarray(HEADER.length))));this.remember();
      }catch{this.locked=true;this.warning='本机凭据无法解密。数据仍可查看，请使用原 Windows 用户，或导入带密码的凭据备份。';}
    }
  }
  available(){try{return Boolean(this.safe?.isEncryptionAvailable())&&!(process.platform==='linux'&&this.safe.getSelectedStorageBackend?.()==='basic_text');}catch{return false;}}
  assertAvailable(){if(!this.available())throw Error('操作系统加密服务不可用，无法安全保存账号密码或密钥。');}
  assertUnlocked(){if(this.locked)throw Error(this.warning);}
  remember(value=this.payload){
    const addSecret=(s,maxLen=1024)=>{
      if(typeof s!=='string'||s.length<6||s.length>maxLen||isNonSecretLiteral(s))return;
      this.known.add(s);
      this.known.add(JSON.stringify(s).slice(1,-1));
      if(s.length<=1024)this.known.add(encodeURIComponent(s));
    };
    const walk=(v,depth=0,key='')=>{
      if(depth>8||v==null)return;
      if(typeof v==='string'){
        if(key==='cookies'&&v.length<=512*1024){
          try{
            const {parseFacebookCookies}=require('./cookie-import.cjs');
            const parsed=parseFacebookCookies(v);
            for(const c of parsed.cookies||[])if(c?.value)addSecret(String(c.value),1024);
          }catch{}
        }
        if(/^[\s]*[\[{]/.test(v)&&v.length<=512*1024){
          try{walk(JSON.parse(v),depth+1,key);return;}catch{}
        }
        addSecret(v,key==='private_key'?8192:1024);
      }else if(Array.isArray(v)){
        v.forEach(x=>walk(x,depth+1,key));
      }else if(typeof v==='object'){
        for(const [k,x] of Object.entries(v)){
          if(NON_SECRET_OBJECT_KEYS.has(k))continue;
          walk(x,depth+1,k);
        }
      }
    };
    walk(value);
  }
  readAll(){this.assertUnlocked();return clone(this.payload);}
  // Internal transaction snapshot only. It deliberately works while the old
  // vault is locked by another OS account: a portable backup can replace it,
  // and a failed database commit can restore the original opaque bytes.
  snapshot(){
    const exists=fs.existsSync(this.path);
    if(exists&&fs.statSync(this.path).size>8*1024*1024)throw Error('原凭据文件过大，请先保留文件并排查。');
    return {version:1,exists,bytes:exists?fs.readFileSync(this.path):null,payload:clone(this.payload),locked:this.locked,warning:this.warning,known:[...this.known]};
  }
  restoreSnapshot(snapshot){
    if(!snapshot||snapshot.version!==1||typeof snapshot.exists!=='boolean'||!snapshot.payload||snapshot.exists&&!(snapshot.bytes instanceof Uint8Array))throw Error('凭据回滚快照无效。');
    if(snapshot.exists){if(snapshot.bytes.length>8*1024*1024)throw Error('凭据回滚快照过大。');atomicWriteFile(this.path,Buffer.from(snapshot.bytes));}
    else if(fs.existsSync(this.path))fs.unlinkSync(this.path);
    this.payload=clone(snapshot.payload);this.locked=Boolean(snapshot.locked);this.warning=String(snapshot.warning||'');this.known=new Set([...this.known,...snapshot.known||[]]);this.remember();
  }
  getAccount(id){this.assertUnlocked();if(!validAccountId(id))throw Error('账号编号无效');return clone(Object.hasOwn(this.payload.accounts,id)?this.payload.accounts[id]:{password:'',totp:'',cookies:''});}
  getMuseProxy(id){this.assertUnlocked();if(!validAccountId(id))return '';return Object.hasOwn(this.payload.museProxies||{},id)?String(this.payload.museProxies[id]||''):'';}
  saveMuseProxy(id,proxyUrl){if(!validAccountId(id))throw Error('Muse 账号编号无效');const value=this.readAll();if(!value.museProxies||typeof value.museProxies!=='object')value.museProxies={};const s=String(proxyUrl||'').trim();if(s)value.museProxies[id]=s.slice(0,1024);else delete value.museProxies[id];return this.replaceAll(value);}
  deleteMuseProxy(id){if(!validAccountId(id))return;const value=this.readAll();if(value.museProxies&&Object.hasOwn(value.museProxies,id)){delete value.museProxies[id];this.replaceAll(value);}}
  getMuseMcpSecrets(){
    this.assertUnlocked();
    const mm=this.payload.museMcp&&typeof this.payload.museMcp==='object'?this.payload.museMcp:{token:'',graceTokens:[],tunnelToken:''};
    const now=Date.now();
    return {
      token:String(mm.token||''),
      graceTokens:(Array.isArray(mm.graceTokens)?mm.graceTokens:[]).filter(x=>x&&x.token&&Number(x.expiresAt)>now).map(x=>({token:String(x.token),expiresAt:Number(x.expiresAt)})),
      tunnelToken:String(mm.tunnelToken||''),
    };
  }
  saveMuseMcpSecrets(patch={}){
    const value=this.readAll();
    const prev=value.museMcp&&typeof value.museMcp==='object'?value.museMcp:{token:'',graceTokens:[],tunnelToken:''};
    const next={
      token:Object.hasOwn(patch,'token')?String(patch.token||'').trim().slice(0,256):String(prev.token||''),
      graceTokens:Object.hasOwn(patch,'graceTokens')&&Array.isArray(patch.graceTokens)?patch.graceTokens:Array.isArray(prev.graceTokens)?prev.graceTokens:[],
      tunnelToken:Object.hasOwn(patch,'tunnelToken')?String(patch.tunnelToken||'').trim().slice(0,2048):String(prev.tunnelToken||''),
    };
    value.museMcp=next;
    this.replaceAll(value);
    return this.getMuseMcpSecrets();
  }
  getKeys(){this.assertUnlocked();return clone(this.payload.keys);}
  replaceAll(value){
    this.assertAvailable();const payload=validatePayload(value);this.remember(payload);const encrypted=Buffer.concat([HEADER,this.safe.encryptString(JSON.stringify(payload))]);
    const tmp=this.path+'.'+crypto.randomUUID()+'.tmp';let fd;
    try{fd=fs.openSync(tmp,'wx',0o600);fs.writeFileSync(fd,encrypted);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(tmp,this.path);}
    finally{if(fd!==undefined)fs.closeSync(fd);if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
    this.payload=payload;this.locked=false;this.warning='';this.remember();return this.status();
  }
  saveAccount(id,{password,totp,cookies,clear=[]}){
    if(!validAccountId(id))throw Error('账号编号无效');
    const value=this.readAll();const a=value.accounts[id]||{password:'',totp:''};
    if(typeof password==='string'&&password)a.password=password;
    if(typeof totp==='string'&&totp.trim())a.totp=normalizeTotp(totp);
    if(typeof cookies==='string'&&cookies.trim()){
      if(cookies.trim().length>512*1024)throw Error('账号 Cookie 数据过大（上限 512 KB）');
      a.cookies=cookies.trim();
    }
    for(const key of clear){
      if(['password','totp'].includes(key))a[key]='';
      else if(key==='cookies')delete a.cookies;
    }
    value.accounts[id]=a;return this.replaceAll(value);
  }
  saveKeys(patch){
    if(!patch||typeof patch!=='object'||Array.isArray(patch))throw Error('密钥参数格式无效');
    const value=this.readAll();
    const clearList=Array.isArray(patch.clear)?patch.clear:[];
    const nowIso=new Date().toISOString();
    if(!value.keys.keyMeta||typeof value.keys.keyMeta!=='object')value.keys.keyMeta={gemini:{},groq:{},tokens:{}};
    if(!value.keys.keyMeta.gemini)value.keys.keyMeta.gemini={};
    if(!value.keys.keyMeta.groq)value.keys.keyMeta.groq={};
    if(!value.keys.keyMeta.tokens)value.keys.keyMeta.tokens={};
    for(const n of ['pagePicture','userToken','appToken','googleServiceAccount','googleServiceAccountMeta','googleOAuthToken','driveToken']){
      if(typeof patch[n]==='string'&&patch[n].trim()){
        value.keys[n]=patch[n].trim();
        if(SINGLE_TOKEN_FIELDS.includes(n))value.keys.keyMeta.tokens[n]={updatedAt:nowIso};
      }
    }
    if(clearList.includes('groq')){value.keys.groq=[];value.keys.groqHealth=[];value.keys.keyMeta.groq={};}
    if(patch.groq!==undefined){
      const incoming=parseBatchKeyList(patch.groq);
      if(incoming.length){
        if(patch.groqMode==='append'){
          const merged=[...new Set([...value.keys.groq,...incoming])];
          if(merged.length>100)throw Error('Groq 密钥最多保存 100 个');
          value.keys.groq=merged;
        }else{
          if(incoming.length>100)throw Error('Groq 密钥最多保存 100 个');
          value.keys.groq=incoming;
        }
        for(const k of incoming){const l4=k.slice(-4);if(!value.keys.keyMeta.groq[l4])value.keys.keyMeta.groq[l4]={addedAt:nowIso};}
      }
    }
    if(patch.addGroq!==undefined){
      const incoming=parseBatchKeyList(patch.addGroq);
      if(incoming.length){
        const merged=[...new Set([...value.keys.groq,...incoming])];
        if(merged.length>100)throw Error('Groq 密钥最多保存 100 个');
        value.keys.groq=merged;
        for(const k of incoming){const l4=k.slice(-4);if(!value.keys.keyMeta.groq[l4])value.keys.keyMeta.groq[l4]={addedAt:nowIso};}
      }
    }
    if(patch.rotateGroq&&typeof patch.rotateGroq==='object'){
      const oldL4=String(patch.rotateGroq.oldLast4||'').trim().slice(-4);
      const fresh=parseBatchKeyList(patch.rotateGroq.newKey)[0]||'';
      if(!oldL4||!fresh)throw Error('轮换 Groq 密钥需要提供旧密钥末 4 位与新密钥。');
      const nextList=value.keys.groq.filter(x=>x.slice(-4)!==oldL4);
      if(!nextList.includes(fresh))nextList.push(fresh);
      if(nextList.length>100)throw Error('Groq 密钥最多保存 100 个');
      value.keys.groq=nextList;
      value.keys.groqHealth=(value.keys.groqHealth||[]).filter(h=>String(h.last4||'')!==oldL4&&String(h.last4||'')!==fresh.slice(-4));
      delete value.keys.keyMeta.groq[oldL4];
      value.keys.keyMeta.groq[fresh.slice(-4)]={addedAt:nowIso,rotatedAt:nowIso};
    }
    if(Array.isArray(patch.removeGroq)&&patch.removeGroq.length){
      const targets=new Set(patch.removeGroq.map(x=>String(x).trim().slice(-4)).filter(Boolean));
      if(targets.size){value.keys.groq=value.keys.groq.filter(x=>!targets.has(x.slice(-4)));value.keys.groqHealth=(value.keys.groqHealth||[]).filter(h=>!targets.has(String(h.last4||'')));for(const t of targets)delete value.keys.keyMeta.groq[t];}
    }
    for(const [id,t] of Object.entries(patch.meta||{})){if(!/^\d{5,30}$/.test(id))throw Error('Page Token 对应的专页 ID 必须为数字');if(String(t).trim())value.keys.meta[id]=String(t).trim();}
    // V8.1.12 lane C：Gemini 多 Key。渲染层永远读不回已存 Key 全文，所
    // 以 patch.gemini 是“新增（追加、去重）”而不是替换——整表替换 =
    // clear:['gemini'] + gemini:[...] 同一次调用（先清后加）。单把删除
    // 按末 4 位（removeGemini:[last4]），删 Key 时连带清掉它的健康记录。
    if(clearList.includes('gemini')){value.keys.gemini=[];value.keys.geminiHealth=[];value.keys.keyMeta.gemini={};}
    if(patch.gemini!==undefined){
      const incoming=parseBatchKeyList(patch.gemini);
      if(incoming.length){const merged=[...new Set([...value.keys.gemini,...incoming])];if(merged.length>100)throw Error('Gemini 密钥最多保存 100 个');value.keys.gemini=merged;for(const k of incoming){const l4=k.slice(-4);if(!value.keys.keyMeta.gemini[l4])value.keys.keyMeta.gemini[l4]={addedAt:nowIso};}}
    }
    if(patch.rotateGemini&&typeof patch.rotateGemini==='object'){
      const oldL4=String(patch.rotateGemini.oldLast4||'').trim().slice(-4);
      const fresh=parseBatchKeyList(patch.rotateGemini.newKey)[0]||'';
      if(!oldL4||!fresh)throw Error('轮换 Gemini 密钥需要提供旧密钥末 4 位与新密钥。');
      const nextList=value.keys.gemini.filter(x=>x.slice(-4)!==oldL4);
      if(!nextList.includes(fresh))nextList.push(fresh);
      if(nextList.length>100)throw Error('Gemini 密钥最多保存 100 个');
      value.keys.gemini=nextList;
      value.keys.geminiHealth=(value.keys.geminiHealth||[]).filter(h=>String(h.last4||'')!==oldL4&&String(h.last4||'')!==fresh.slice(-4));
      delete value.keys.keyMeta.gemini[oldL4];
      value.keys.keyMeta.gemini[fresh.slice(-4)]={addedAt:nowIso,rotatedAt:nowIso};
    }
    if(Array.isArray(patch.removeGemini)&&patch.removeGemini.length){
      const targets=new Set(patch.removeGemini.map(x=>String(x).trim().slice(-4)).filter(Boolean));
      if(targets.size){value.keys.gemini=value.keys.gemini.filter(x=>!targets.has(x.slice(-4)));value.keys.geminiHealth=(value.keys.geminiHealth||[]).filter(h=>!targets.has(String(h.last4||'')));for(const t of targets)delete value.keys.keyMeta.gemini[t];}
    }
    // “清除健康标记”：只清健康标记，不动 Key。
    if(Array.isArray(patch.clearHealth)&&patch.clearHealth.includes('gemini'))value.keys.geminiHealth=[];
    if(Array.isArray(patch.clearHealth)&&patch.clearHealth.includes('groq'))value.keys.groqHealth=[];
    for(const key of clearList){if(key.startsWith('meta:'))delete value.keys.meta[key.slice(5)];else if(key==='groq'||key==='gemini'){/* 已在上方处理（含健康记录） */}else if(Object.hasOwn(value.keys,key)){value.keys[key]='';if(SINGLE_TOKEN_FIELDS.includes(key))delete value.keys.keyMeta.tokens[key];}}
    return this.replaceAll(value);
  }
  reencrypt(){
    const value=this.readAll();
    return this.replaceAll(value);
  }
  // V8.1.12 lane C / V8.1.41：Gemini & Groq Key 健康标记。只存末 4 位与状态，
  // 完整 Key 只在内存里用来算末 4 位，绝不写入健康记录。
  markGeminiKey(key,status,{projectId='',reason='',model='',latencyMs=null}={}){
    const last4=String(key||'').slice(-4);if(!last4||!VALID_KEY_HEALTH_STATUSES.has(status))return this.status();
    const value=this.readAll();const health=Array.isArray(value.keys.geminiHealth)?value.keys.geminiHealth:[];
    const latencyNum=Number(latencyMs);
    const record={last4,status,projectId:String(projectId||'').replace(/[^0-9]/g,'').slice(0,32),reason:String(reason||'').slice(0,200),...(model?{model:String(model).slice(0,80)}:{}),...(Number.isFinite(latencyNum)&&latencyNum>=0?{latencyMs:Math.round(latencyNum)}:{}),updatedAt:new Date().toISOString()};
    const idx=health.findIndex(h=>String(h.last4||'')===last4);
    if(idx>=0)health[idx]=record;else health.push(record);
    value.keys.geminiHealth=health.slice(-100);return this.replaceAll(value);
  }
  clearGeminiHealth(last4){
    const value=this.readAll();
    if(last4){const t=String(last4).slice(-4);value.keys.geminiHealth=(value.keys.geminiHealth||[]).filter(h=>String(h.last4||'')!==t);}
    else value.keys.geminiHealth=[];
    return this.replaceAll(value);
  }
  markGroqKey(key,status,{reason='',model='',latencyMs=null}={}){
    const last4=String(key||'').slice(-4);if(!last4||!VALID_KEY_HEALTH_STATUSES.has(status))return this.status();
    const value=this.readAll();const health=Array.isArray(value.keys.groqHealth)?value.keys.groqHealth:[];
    const latencyNum=Number(latencyMs);
    const record={last4,status,reason:String(reason||'').slice(0,200),...(model?{model:String(model).slice(0,80)}:{}),...(Number.isFinite(latencyNum)&&latencyNum>=0?{latencyMs:Math.round(latencyNum)}:{}),updatedAt:new Date().toISOString()};
    const idx=health.findIndex(h=>String(h.last4||'')===last4);
    if(idx>=0)health[idx]=record;else health.push(record);
    value.keys.groqHealth=health.slice(-100);return this.replaceAll(value);
  }
  clearGroqHealth(last4){
    const value=this.readAll();
    if(last4){const t=String(last4).slice(-4);value.keys.groqHealth=(value.keys.groqHealth||[]).filter(h=>String(h.last4||'')!==t);}
    else value.keys.groqHealth=[];
    return this.replaceAll(value);
  }
  status(rotationDays=DEFAULT_KEY_ROTATION_DAYS){
    const rotLimit=Math.min(365,Math.max(7,Math.trunc(Number(rotationDays)||DEFAULT_KEY_ROTATION_DAYS)));
    const nowMs=Date.now();
    const ageInfo=iso=>{
      const t=Date.parse(iso||'');
      const ageDays=Number.isFinite(t)?Math.max(0,Math.floor((nowMs-t)/86400000)):0;
      return {addedAt:Number.isFinite(t)?new Date(t).toISOString():'',ageDays,rotationDue:ageDays>=rotLimit};
    };
    const keyMeta=this.payload.keys.keyMeta||{gemini:{},groq:{},tokens:{}};
    const overdueItems=[];
    const healthByLast4=new Map((this.payload.keys.geminiHealth||[]).map(h=>[String(h.last4||''),h]));
    const geminiKeys=this.payload.keys.gemini.map(k=>{
      const last4=k.slice(-4),h=healthByLast4.get(last4);
      const blocked=geminiHealthBlocked(h);
      return{last4,status:!h||!blocked?'ok':h.status,projectId:h?.projectId||'',enableUrl:h?.status==='disabled'&&h?.projectId?geminiEnableUrl(h.projectId):'',updatedAt:h?.updatedAt||''};
    });
    const geminiDetails=this.payload.keys.gemini.map(k=>{
      const last4=k.slice(-4),h=healthByLast4.get(last4);
      const expiredQuota=h?.status==='quota'&&!geminiHealthBlocked(h);
      const st=!h||expiredQuota?'untested':h.status;
      const meta=keyMeta.gemini?.[last4]||{};
      const age=ageInfo(meta.rotatedAt||meta.addedAt);
      if(age.rotationDue)overdueItems.push({provider:'gemini',last4,ageDays:age.ageDays});
      return{last4,status:st,verified:st==='ok',reason:expiredQuota?'':(h?.reason||''),model:h?.model||'',latencyMs:Number.isFinite(Number(h?.latencyMs))?Number(h.latencyMs):null,projectId:h?.projectId||'',enableUrl:h?.status==='disabled'&&h?.projectId?geminiEnableUrl(h.projectId):'',updatedAt:expiredQuota?'':(h?.updatedAt||''),addedAt:meta.addedAt||age.addedAt,rotatedAt:meta.rotatedAt||'',ageDays:age.ageDays,rotationDue:age.rotationDue};
    });
    const groqHealthByLast4=new Map((this.payload.keys.groqHealth||[]).map(h=>[String(h.last4||''),h]));
    const groqKeys=this.payload.keys.groq.map(k=>{
      const last4=k.slice(-4),h=groqHealthByLast4.get(last4);
      const expiredQuota=h?.status==='quota'&&!groqHealthBlocked(h);
      const st=!h||expiredQuota?'untested':h.status;
      const meta=keyMeta.groq?.[last4]||{};
      const age=ageInfo(meta.rotatedAt||meta.addedAt);
      if(age.rotationDue)overdueItems.push({provider:'groq',last4,ageDays:age.ageDays});
      return{last4,status:st,verified:st==='ok',reason:expiredQuota?'':(h?.reason||''),model:h?.model||'',latencyMs:Number.isFinite(Number(h?.latencyMs))?Number(h.latencyMs):null,updatedAt:expiredQuota?'':(h?.updatedAt||''),addedAt:meta.addedAt||age.addedAt,rotatedAt:meta.rotatedAt||'',ageDays:age.ageDays,rotationDue:age.rotationDue};
    });
    const tokenAges={};
    for(const field of SINGLE_TOKEN_FIELDS){
      if(!this.payload.keys[field])continue;
      const meta=keyMeta.tokens?.[field]||{};
      const age=ageInfo(meta.updatedAt);
      tokenAges[field]={updatedAt:age.addedAt,ageDays:age.ageDays,rotationDue:age.rotationDue};
      if(age.rotationDue)overdueItems.push({provider:field,last4:'',ageDays:age.ageDays});
    }
    return {secureStorage:this.available(),locked:this.locked,warning:this.warning,accounts:Object.fromEntries(Object.entries(this.payload.accounts).map(([id,a])=>[id,{password:Boolean(a.password),totp:Boolean(a.totp),cookies:Boolean(a.cookies)}])),keys:{gemini:this.payload.keys.gemini.length,geminiKeys,geminiDetails,groq:this.payload.keys.groq.length,groqKeys,tokenAges,rotationSummary:{rotationDays:rotLimit,dueCount:overdueItems.length,overdueItems},pagePicture:Boolean(this.payload.keys.pagePicture),userToken:Boolean(this.payload.keys.userToken),appToken:Boolean(this.payload.keys.appToken),googleServiceAccount:Boolean(this.payload.keys.googleServiceAccount),googleOAuthToken:Boolean(this.payload.keys.googleOAuthToken),driveToken:Boolean(this.payload.keys.driveToken),metaPages:Object.keys(this.payload.keys.meta)}};
  }
  redact(value){let text=String(value??'');for(const secret of [...this.known].sort((a,b)=>b.length-a.length))text=text.split(secret).join('[已隐藏]');return text.replace(/(Bearer\s+)[^\s"']+/gi,'$1[已隐藏]').replace(/\b((?:xs|c_user|datr|fr|sb)\s*=\s*)[^;\s"'&]+/gi,'$1[已隐藏]').replace(/((?:password|passwd|totp|access_token|refresh_token|private_key|client_secret|x-goog-api-key|api[_-]?key|fb_dtsg|secret|token)["']?\s*[=:]\s*)(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s,;&}]+)/gi,'$1"[已隐藏]"').replace(/\b(?:AIza[0-9A-Za-z\-_]{20,}|gsk_[0-9A-Za-z]{20,}|EAA[A-Za-z0-9]{20,})\b/g,'[密钥已隐藏]').replace(/-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/g,'[私钥已隐藏]');}
}
module.exports={Vault,normalizeTotp,validatePayload,geminiEnableUrl,geminiHealthBlocked,groqHealthBlocked,parseBatchKeyList,GEMINI_QUOTA_SKIP_MS,DEFAULT_KEY_ROTATION_DAYS};
