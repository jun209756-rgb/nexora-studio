'use strict';
// V8.1.6: Google 授权改文件选择器 —— 界面不再粘贴 JSON / Token，
// 主进程用 Electron 文件选择器读文件，内容只进 vault 加密存储。
// 存储键（全部在 vault.cjs 加密 payload 的 keys 里，绝不明文落盘）：
//   googleServiceAccount     服务账号 JSON 全文（沿用旧键）
//   googleServiceAccountMeta 服务账号元数据 JSON {fileName,filePath,
//                            clientEmail,projectId,importedAt}（新键，
//                            不含 private_key）
//   googleOAuthToken         OAuth Token 对象 JSON {access_token,
//                            refresh_token,client_id,client_secret,
//                            expiry_date,fileName,filePath,importedAt}
//                            （新键）
//   driveToken               旧键：明文 / JSON 旧值，只做一次性迁移
//                            读取，迁移后立即清空，不再写入新值。
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {fetchSafe,jsonRequest,GOOGLE}=require('./network.cjs');
const {driveId}=require('./domain.cjs');
const {maskTokenTail,redactText}=require('./logger.cjs');
const TOKEN_URL='https://oauth2.googleapis.com/token';
const DRIVE_ABOUT_URL='https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress),storageQuota';
const MAX_CREDENTIAL_FILE_BYTES=1024*1024;
const CLIENT_CONFIG_MESSAGE='这是客户端配置文件，不是已授权的 Token 文件，请用已授权的 Token 文件';
const EXPIRED_NO_REFRESH_MESSAGE='访问令牌已过期且无刷新凭据，请重新授权';

// ---- 纯解析辅助（不碰 vault / 网络，可单测）----

function parseJSONText(text,label){
  if(text&&typeof text==='object'&&!Array.isArray(text))return text;
  if(typeof text!=='string'||!text.trim())throw Error(label+'不是有效的 JSON。');
  try{return JSON.parse(text);}catch{throw Error(label+'不是有效的 JSON。');}
}
// 服务账号 JSON：必须含 type=service_account、client_email、
// private_key、project_id，缺哪个就报哪个，不笼统报错。
function parseServiceAccount(input){
  const o=parseJSONText(input,'服务账号文件');
  if(!o||typeof o!=='object'||Array.isArray(o))throw Error('服务账号文件不是有效的 JSON 对象。');
  const missing=[];
  if(o.type!=='service_account')missing.push('type（应为 service_account）');
  if(!o.client_email)missing.push('client_email');
  if(!o.private_key)missing.push('private_key');
  if(!o.project_id)missing.push('project_id');
  if(missing.length)throw Error('服务账号 JSON 缺少必要字段：'+missing.join('、')+'。');
  return {service:o,clientEmail:String(o.client_email),projectId:String(o.project_id)};
}
function tokenExpiryMs(token){
  if(!token||typeof token!=='object')return null;
  if(Number.isFinite(Number(token.expiry_date))&&Number(token.expiry_date)>0)return Number(token.expiry_date);
  if(Number.isFinite(Number(token.expires_at))&&Number(token.expires_at)>0)return Number(token.expires_at);
  if(Number.isFinite(Number(token.expires_in))&&Number(token.expires_in)>0)return Date.now()+Number(token.expires_in)*1000;
  return null;
}
function isTokenExpired(token,skewMs=60000){
  const expiry=tokenExpiryMs(token);
  if(expiry===null)return false;
  return expiry<=Date.now()+skewMs;
}
// OAuth Token 文件解析。区分两种文件：
// (a) 已授权 Token 文件：含 access_token 和/或 refresh_token；
// (b) OAuth 客户端配置文件：含 installed/web.client_id + client_secret
//     而无任何 token —— 必须明确拒绝，绝不能把它当 Token 存起来。
function parseOAuthTokenFile(input){
  const o=parseJSONText(input,'OAuth Token 文件');
  if(!o||typeof o!=='object'||Array.isArray(o))throw Error('OAuth Token 文件不是有效的 JSON 对象。');
  const nested=(o.installed&&typeof o.installed==='object'?o.installed:null)||(o.web&&typeof o.web==='object'?o.web:null);
  if(o.access_token||o.refresh_token){
    const token={
      access_token:o.access_token?String(o.access_token):'',
      refresh_token:o.refresh_token?String(o.refresh_token):'',
      client_id:o.client_id?String(o.client_id):(nested?.client_id?String(nested.client_id):''),
      client_secret:o.client_secret?String(o.client_secret):(nested?.client_secret?String(nested.client_secret):''),
      token_type:o.token_type?String(o.token_type):'',
      scope:o.scope?String(o.scope):'',
      expiry_date:tokenExpiryMs(o),
    };
    return {kind:'token',token,hasRefreshToken:Boolean(token.refresh_token),expiresAt:token.expiry_date?new Date(token.expiry_date).toISOString():null};
  }
  if(nested&&(nested.client_id||nested.client_secret)||(o.client_id&&o.client_secret))throw Error(CLIENT_CONFIG_MESSAGE+'。');
  if(o.client_id||o.client_secret)throw Error(CLIENT_CONFIG_MESSAGE+'。');
  throw Error('OAuth Token 文件缺少 access_token 或 refresh_token，请用已授权的 Token 文件。');
}
// vault 里已存的 OAuth Token 对象（新键 googleOAuthToken 的 JSON
// 字符串）。无效 JSON 直接报错，不静默当作未配置。
function parseStoredOAuthToken(raw){
  if(!raw||!String(raw).trim())return null;
  let o;
  try{o=JSON.parse(String(raw));}catch{throw Error('已保存的 Google OAuth Token 格式无效，请重新导入 OAuth Token 文件。');}
  if(!o||typeof o!=='object'||Array.isArray(o))throw Error('已保存的 Google OAuth Token 格式无效，请重新导入 OAuth Token 文件。');
  return {
    access_token:o.access_token?String(o.access_token):'',
    refresh_token:o.refresh_token?String(o.refresh_token):'',
    client_id:o.client_id?String(o.client_id):'',
    client_secret:o.client_secret?String(o.client_secret):'',
    token_type:o.token_type?String(o.token_type):'',
    scope:o.scope?String(o.scope):'',
    expiry_date:tokenExpiryMs(o),
    fileName:o.fileName?String(o.fileName):'',
    filePath:o.filePath?String(o.filePath):'',
    importedAt:o.importedAt?String(o.importedAt):'',
  };
}
// 旧 driveToken 的一次性迁移读取：明文 token 或旧 JSON（access /
// refresh）都归一化成新格式对象。客户端配置文件旧值会按规则拒绝。
function migrateLegacyDriveToken(raw){
  const s=String(raw||'').trim();
  if(!s)return null;
  if(!s.startsWith('{'))return {access_token:s,refresh_token:'',client_id:'',client_secret:'',token_type:'',scope:'',expiry_date:null};
  let o;
  try{o=JSON.parse(s);}catch{throw Error('已保存的旧 Google Token JSON 无效，请重新导入 OAuth Token 文件。');}
  return parseOAuthTokenFile(o).token;
}
// 只做迁移写盘：新值进 googleOAuthToken，旧 driveToken 明文清空。
// vault 没有 saveKeys（如单测假 vault）时静默跳过，不阻塞本次使用。
function tryMigrateLegacyDriveToken(vault,keys){
  const migrated=migrateLegacyDriveToken(keys.driveToken);
  if(!migrated)return null;
  try{
    if(typeof vault?.saveKeys==='function')vault.saveKeys({googleOAuthToken:JSON.stringify({...migrated,importedAt:migrated.importedAt||new Date().toISOString()}),clear:['driveToken']});
  }catch{}
  return migrated;
}
function parseServiceAccountMeta(raw){
  if(!raw||!String(raw).trim())return null;
  try{const o=JSON.parse(String(raw));return o&&typeof o==='object'?o:null;}catch{return null;}
}
// 只返回可展示的元数据：邮箱、文件名、过期时间、token 尾部 4 位。
// 绝不返回 private_key / access_token / refresh_token 全文。
function getGoogleAuthStatus(vault){
  const keys=vault.getKeys();
  const status={serviceAccount:{configured:false,clientEmail:'',projectId:'',fileName:'',filePath:'',importedAt:''},oauth:{configured:false,hasRefreshToken:false,expiresAt:null,expired:false,tokenTail:'',fileName:'',filePath:'',importedAt:''}};
  if(keys.googleServiceAccount){
    status.serviceAccount.configured=true;
    try{const parsed=parseServiceAccount(keys.googleServiceAccount);status.serviceAccount.clientEmail=parsed.clientEmail;status.serviceAccount.projectId=parsed.projectId;}catch{}
    const meta=parseServiceAccountMeta(keys.googleServiceAccountMeta);
    if(meta){status.serviceAccount.fileName=String(meta.fileName||'');status.serviceAccount.filePath=String(meta.filePath||'');status.serviceAccount.importedAt=String(meta.importedAt||'');if(!status.serviceAccount.clientEmail)status.serviceAccount.clientEmail=String(meta.clientEmail||'');}
  }
  let stored=null;
  try{stored=parseStoredOAuthToken(keys.googleOAuthToken);}catch{stored=null;}
  if(!stored&&keys.driveToken){try{stored=migrateLegacyDriveToken(keys.driveToken);}catch{stored=null;}}
  if(stored&&(stored.access_token||stored.refresh_token)){
    status.oauth.configured=true;
    status.oauth.hasRefreshToken=Boolean(stored.refresh_token);
    status.oauth.expiresAt=stored.expiry_date?new Date(stored.expiry_date).toISOString():null;
    status.oauth.expired=Boolean(stored.access_token)&&isTokenExpired(stored);
    status.oauth.tokenTail=maskTokenTail(stored.access_token);
    status.oauth.fileName=stored.fileName||'';
    status.oauth.filePath=stored.filePath||'';
    status.oauth.importedAt=stored.importedAt||'';
  }
  return status;
}

// ---- 文件导入（主进程文件选择器选完后调这里）----

function saveVaultKeys(vault,patch){
  if(typeof vault?.saveKeys!=='function')throw Error('凭据库不支持保存 Google 凭据。');
  vault.saveKeys(patch);
}
function readCredentialFile(filePath,label){
  if(!filePath||typeof filePath!=='string')throw Error('请选择'+label+'文件。');
  let stat;
  try{stat=fs.statSync(filePath);}catch{throw Error(label+'文件不存在：'+path.basename(filePath));}
  if(!stat.isFile())throw Error(label+'不是普通文件：'+path.basename(filePath));
  if(stat.size>MAX_CREDENTIAL_FILE_BYTES)throw Error(label+'文件过大（超过 1 MB），请确认选择的是正确的 JSON 文件。');
  return fs.readFileSync(filePath,'utf8');
}
function importServiceAccountContent(vault,{content,filePath='',fileName=''}={}){
  const parsed=parseServiceAccount(content);
  const name=fileName||(filePath?path.basename(filePath):'service-account.json');
  const meta={fileName:name,filePath:String(filePath||''),clientEmail:parsed.clientEmail,projectId:parsed.projectId,importedAt:new Date().toISOString()};
  saveVaultKeys(vault,{googleServiceAccount:JSON.stringify(parsed.service),googleServiceAccountMeta:JSON.stringify(meta)});
  try{vault.remember?.({private_key:parsed.service.private_key,private_key_id:parsed.service.private_key_id});}catch{}
  return {fileName:name,filePath:String(filePath||''),clientEmail:parsed.clientEmail,projectId:parsed.projectId,importedAt:meta.importedAt};
}
function importServiceAccountFile(vault,filePath){
  const content=readCredentialFile(filePath,'服务账号 JSON');
  return importServiceAccountContent(vault,{content,filePath});
}
// 目录选择：列出目录内全部 *.json 逐个验证，只返回有效账号供界面
// 选择；无效文件不阻塞，只计入 invalid 供界面提示。
function listServiceAccountsInDir(dirPath){
  if(!dirPath||typeof dirPath!=='string')throw Error('请选择包含服务账号 JSON 文件的文件夹。');
  let entries;
  try{entries=fs.readdirSync(dirPath,{withFileTypes:true});}catch{throw Error('无法读取所选文件夹：'+String(dirPath));}
  const accounts=[],invalid=[];
  for(const entry of entries){
    if(!entry.isFile()||!entry.name.toLowerCase().endsWith('.json'))continue;
    const filePath=path.join(dirPath,entry.name);
    try{
      const parsed=parseServiceAccount(readCredentialFile(filePath,'服务账号 JSON'));
      accounts.push({fileName:entry.name,filePath,clientEmail:parsed.clientEmail});
    }catch(error){invalid.push({fileName:entry.name,error:String(error?.message||error)});}
  }
  return {accounts,invalid,total:accounts.length+invalid.length};
}
function importOAuthTokenContent(vault,{content,filePath='',fileName=''}={}){
  const parsed=parseOAuthTokenFile(content);
  const name=fileName||(filePath?path.basename(filePath):'oauth-token.json');
  const stored={...parsed.token,fileName:name,filePath:String(filePath||''),importedAt:new Date().toISOString()};
  saveVaultKeys(vault,{googleOAuthToken:JSON.stringify(stored)});
  try{vault.remember?.({access_token:parsed.token.access_token,refresh_token:parsed.token.refresh_token});}catch{}
  return {fileName:name,filePath:String(filePath||''),hasRefreshToken:parsed.hasRefreshToken,expiresAt:parsed.expiresAt,tokenTail:maskTokenTail(parsed.token.access_token)};
}
function importOAuthTokenFile(vault,filePath){
  const content=readCredentialFile(filePath,'OAuth Token JSON');
  return importOAuthTokenContent(vault,{content,filePath});
}
// 只清软件内存储的凭据与元数据，绝不删除用户电脑上的原始文件。
function clearServiceAccount(vault){
  saveVaultKeys(vault,{clear:['googleServiceAccount','googleServiceAccountMeta']});
  return {cleared:true};
}
function clearOAuth(vault){
  saveVaultKeys(vault,{clear:['googleOAuthToken','driveToken']});
  return {cleared:true};
}

// ---- 错误分类：文件缺失 / 过期 / API 未启用 / 权限不足 / 网络错误要区分 ----

function parseGoogleApiDisabledError(error,fallbackProjectId=''){
  const full=redactText(String(error?.bodyText||'')+'\n'+String(error?.message||error||''));
  const m=full.match(/(Google\s+(?:Sheets|Drive)\s+API)\s+has not been used in project\s+(\d+)\s+before or it is disabled/i);
  const serviceMatch=full.match(/apis\/api\/([a-z0-9.-]+\.googleapis\.com)/i);
  const isDisabled=Boolean(m)||(/SERVICE_DISABLED|API has not been used in project/i.test(full));
  if(!isDisabled)return null;
  const apiName=m?.[1]||(serviceMatch?.[1]?.includes('sheets')?'Google Sheets API':serviceMatch?.[1]?.includes('drive')?'Google Drive API':'Google API');
  const apiService=serviceMatch?.[1]||(apiName.toLowerCase().includes('sheets')?'sheets.googleapis.com':apiName.toLowerCase().includes('drive')?'drive.googleapis.com':'sheets.googleapis.com');
  const projectNumber=m?.[2]||(full.match(/project[=\s]+(\d{6,})/i)?.[1]||'');
  const projectId=String(fallbackProjectId||'').trim();
  const projectTarget=projectId||projectNumber;
  const projectLabel=projectId&&projectNumber?`${projectId}（编号 ${projectNumber}）`:(projectId||projectNumber||'当前服务账号项目');
  const enableUrl=projectTarget
    ?`https://console.cloud.google.com/apis/library/${apiService}?project=${encodeURIComponent(projectTarget)}`
    :`https://console.cloud.google.com/apis/library/${apiService}`;
  return {apiName,apiService,projectNumber,projectId,projectLabel,enableUrl};
}

function classifyGoogleError(error,what,options={}){
  const raw=String(error?.message||error||'');
  const status=error?.status;
  const isOAuth=options?.source==='oauth';
  // 先过一遍完整脱敏：错误正文里可能带回显的 token / 私钥 / API Key 片段。
  const message=redactText(raw);
  const disabled=parseGoogleApiDisabledError(error,isOAuth?'':(options?.projectId||''));
  if(disabled){
    const err=isOAuth
      ?Error(`${what}失败：Google OAuth 授权所属项目「${disabled.projectNumber?'编号 '+disabled.projectNumber:'当前 OAuth 项目'}」尚未启用 ${disabled.apiName}。请启用该项目的 ${disabled.apiName}，或在配置中心清除旧的 Google OAuth 授权后改用服务账号。启用地址：${disabled.enableUrl}`)
      :Error(`${what}失败：服务账号所属项目「${disabled.projectLabel}」尚未启用 ${disabled.apiName}。请在 Google Cloud 左上角切换到项目「${disabled.projectId||disabled.projectNumber}」（不要只启用了 My First Project 等其他项目），启用后约 1–2 分钟生效。启用地址：${disabled.enableUrl}`);
    err.code='GOOGLE_API_DISABLED';
    err.apiDisabled=disabled;
    return err;
  }
  if(status===401||/HTTP 401|invalid_token|UNAUTHENTICATED/i.test(message))return Error(what+'失败：授权无效或已过期（HTTP 401），请重新授权。');
  if(status===403||/HTTP 403|PERMISSION_DENIED|insufficient/i.test(message))return Error(what+'失败：权限不足（HTTP 403），请确认账号有权访问该表格或文件。');
  if(/invalid_grant/i.test(message))return Error(what+'失败：刷新凭据已失效，请重新授权。');
  if(status===400||/HTTP 400/.test(message))return Error(what+'失败：请求被 Google 拒绝（HTTP 400）：'+message.slice(0,200));
  if(/fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network|socket hang up/i.test(message))return Error(what+'失败：网络错误（'+message.slice(0,200)+'），请检查网络后重试。');
  if(/未返回有效 JSON/.test(message))return Error(what+'失败：Google 未返回有效响应，请稍后重试。');
  return Error(what+'失败：'+message.slice(0,300));
}

class GoogleService{
  constructor(vault,options={}){this.vault=vault;this.cached=null;this._saCache=null;this._jsonRequest=options.jsonRequest||jsonRequest;this._fetchSafe=options.fetchSafe||fetchSafe;}
  // 内部：只读新格式 OAuth Token（已迁移的旧值也先转新格式）。
  // 返回 {token, stored}；stored 为 null 表示未配置 OAuth。
  _readOAuth(){
    const keys=this.vault.getKeys();
    let stored=null;
    if(keys.googleOAuthToken)stored=parseStoredOAuthToken(keys.googleOAuthToken);
    if(!stored&&keys.driveToken)stored=tryMigrateLegacyDriveToken(this.vault,keys);
    return {stored};
  }
  async _oauthAccessToken(){
    const {stored}=this._readOAuth();
    if(!stored||(!stored.access_token&&!stored.refresh_token))throw Error('请先选择 OAuth Token 文件完成 Google 授权。');
    if(stored.access_token&&!isTokenExpired(stored))return stored.access_token;
    if(stored.access_token&&isTokenExpired(stored)&&!stored.refresh_token)throw Error(EXPIRED_NO_REFRESH_MESSAGE);
    if(!stored.access_token&&!stored.refresh_token)throw Error('已保存的 Google OAuth Token 缺少 access_token 或刷新凭据，请重新导入。');
    const refreshed=await this.refreshOAuthToken();
    return refreshed.accessToken;
  }
  async _getServiceAccountCachedToken(rawSa){
    const identity=crypto.createHash('sha256').update(String(rawSa||'')).digest('hex');
    if(this._saCache?.identity===identity&&this._saCache.expires>Date.now()+60000)return this._saCache.token;
    const access=await this.serviceAccountToken();
    this._saCache={identity,token:access,expires:Date.now()+55*60000};
    return access;
  }
  // V8.1.61: 凭据优先级与自动回退列表。
  // 当用户已导入 Service Account 时，优先使用 Service Account（显式共享、
  // 不过期、与当前所选 JSON 项目一致），避免旧残留的 Google OAuth 令牌
  // 静默劫持表格/网盘请求并报旧项目的 API 未启用错误；若同时保存了两种
  // 凭据且第一种失败，则自动回退尝试第二种。
  _authCandidates(){
    const keys=this.vault.getKeys();
    const list=[];
    if(keys.googleServiceAccount){
      list.push({
        source:'service_account',
        projectId:this._serviceAccountProjectId(),
        getToken:()=>this._getServiceAccountCachedToken(keys.googleServiceAccount),
      });
    }
    let stored=null;
    try{stored=this._readOAuth().stored;}catch{stored=null;}
    if(stored&&(stored.access_token||stored.refresh_token)){
      list.push({
        source:'oauth',
        projectId:'',
        getToken:()=>this._oauthAccessToken(),
      });
    }
    return list;
  }
  async serviceAccountToken(){
    const keys=this.vault.getKeys();
    if(!keys.googleServiceAccount)throw Error('请先选择服务账号 JSON 文件完成 Google 授权。');
    // 取 token 时只要求 client_email + private_key（老数据可能没有
    // project_id）；文件导入时的严格校验在 parseServiceAccount 里。
    let o;
    try{o=JSON.parse(keys.googleServiceAccount);}catch{throw Error('Google 服务账号必须为完整 JSON');}
    if(!o?.client_email||!o?.private_key)throw Error('Google 服务账号 JSON 缺少必要字段');
    const now=Math.floor(Date.now()/1000);
    const b64=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
    const message=b64({alg:'RS256',typ:'JWT'})+'.'+b64({iss:o.client_email,scope:'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets',aud:'https://oauth2.googleapis.com/token',iat:now,exp:now+3600});
    const signature=crypto.sign('RSA-SHA256',Buffer.from(message),o.private_key).toString('base64url');
    const body=new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion:message+'.'+signature});
    let data;
    try{data=await this._jsonRequest(TOKEN_URL,{hosts:['oauth2.googleapis.com'],method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:body.toString()});}
    catch(error){throw classifyGoogleError(error,'服务账号换取访问令牌',{projectId:o.project_id||''});}
    if(!data.access_token)throw Error('Google 未返回可用的访问令牌');
    try{this.vault.remember?.({access_token:data.access_token});}catch{}
    return data.access_token;
  }
  // 有 refresh_token 时用它换新的 access_token 并更新 vault 与
  // expiry；只有短期 access_token 且已过期时明确失败，绝不假装成功。
  async refreshOAuthToken(){
    const {stored}=this._readOAuth();
    if(!stored||!stored.refresh_token)throw Error(EXPIRED_NO_REFRESH_MESSAGE);
    if(!stored.client_id||!stored.client_secret)throw Error('OAuth Token 缺少 client_id 或 client_secret，无法刷新访问令牌，请重新授权。');
    const body=new URLSearchParams({grant_type:'refresh_token',refresh_token:stored.refresh_token,client_id:stored.client_id,client_secret:stored.client_secret});
    let data;
    try{data=await this._jsonRequest(TOKEN_URL,{hosts:['oauth2.googleapis.com'],method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:body.toString()});}
    catch(error){throw classifyGoogleError(error,'刷新 Google 访问令牌',{source:'oauth'});}
    if(!data.access_token)throw Error('Google 未返回可用的访问令牌');
    const expiresIn=Number(data.expires_in||3600);
    const expiryDate=Date.now()+expiresIn*1000;
    const updated={...stored,access_token:data.access_token,expiry_date:expiryDate,...(data.refresh_token?{refresh_token:data.refresh_token}:{}),...(data.token_type?{token_type:data.token_type}:{})};
    try{if(typeof this.vault?.saveKeys==='function')this.vault.saveKeys({googleOAuthToken:JSON.stringify(updated)});}catch{}
    try{this.vault.remember?.({access_token:data.access_token});}catch{}
    this.cached={identity:crypto.createHash('sha256').update(JSON.stringify(updated)).digest('hex'),token:data.access_token,expires:expiryDate};
    return {accessToken:data.access_token,expiresAt:new Date(expiryDate).toISOString(),expiresIn};
  }
  async token(required=false){
    const keys=this.vault.getKeys();
    const identity=crypto.createHash('sha256').update((keys.googleServiceAccount||'')+'\0'+(keys.googleOAuthToken||'')+'\0'+(keys.driveToken||'')).digest('hex');
    if(this.cached?.identity===identity&&this.cached.expires>Date.now()+60000)return this.cached.token;
    // V8.1.61: Service Account 优先（导入后长期稳定且项目明确）；未配置
    // Service Account 时走 OAuth（含已迁移的旧 driveToken）；两者都配置
    // 时若 Service Account 失败则自动回退到 OAuth。
    let saErr=null;
    if(keys.googleServiceAccount){
      try{
        const access=await this._getServiceAccountCachedToken(keys.googleServiceAccount);
        this.cached={identity,token:access,expires:Date.now()+55*60000};
        return access;
      }catch(error){
        saErr=error;
      }
    }
    const {stored}=this._readOAuth();
    if(stored&&(stored.access_token||stored.refresh_token)){
      const access=await this._oauthAccessToken();
      this.cached={identity,token:access,expires:tokenExpiryMs(stored)||Date.now()+3600000};
      return access;
    }
    if(saErr)throw saErr;
    if(required)throw Error('请先在配置中心保存 Google 服务账号或 Drive OAuth Token');
    return '';
  }
  _serviceAccountProjectId(){
    try{
      const keys=this.vault.getKeys();
      if(keys.googleServiceAccount)return parseServiceAccount(keys.googleServiceAccount).projectId||'';
    }catch{}
    return '';
  }
  // 轻量验证：用实际 token 调一次 Drive about（只读元数据），
  // 不下载任何文件内容。返回 {ok, detail}，detail 只含邮箱与
  // 展示名，不含 token。
  async testServiceAccount(){
    const keys=this.vault.getKeys();
    if(!keys.googleServiceAccount)throw Error('未导入服务账号文件，请先选择服务账号 JSON 文件。');
    let clientEmail='',projectId='';
    try{const parsed=parseServiceAccount(keys.googleServiceAccount);clientEmail=parsed.clientEmail;projectId=parsed.projectId;}catch{}
    let access;
    try{access=await this.serviceAccountToken();}
    catch(error){throw error instanceof Error&&/重新授权|权限不足|网络错误|失败/.test(error.message)?error:classifyGoogleError(error,'服务账号验证',{projectId});}
    try{
      const about=await this._jsonRequest(DRIVE_ABOUT_URL,{hosts:GOOGLE,headers:{Authorization:'Bearer '+access}});
      const who=about?.user?.emailAddress||about?.user?.displayName||clientEmail||'服务账号';
      return {ok:true,detail:'服务账号验证通过：'+who+(projectId?'（项目：'+projectId+'）':''),clientEmail,projectId};
    }catch(error){throw classifyGoogleError(error,'服务账号验证',{projectId});}
  }
  async testOAuth(){
    const {stored}=this._readOAuth();
    if(!stored||(!stored.access_token&&!stored.refresh_token))throw Error('未导入 OAuth Token 文件，请先选择已授权的 Token 文件。');
    let access;
    try{access=await this._oauthAccessToken();}
    catch(error){throw error instanceof Error&&/重新授权|权限不足|网络错误|失败/.test(error.message)?error:classifyGoogleError(error,'OAuth 验证',{source:'oauth'});}
    try{
      const about=await this._jsonRequest(DRIVE_ABOUT_URL,{hosts:GOOGLE,headers:{Authorization:'Bearer '+access}});
      const who=about?.user?.emailAddress||about?.user?.displayName||'已授权账号';
      return {ok:true,detail:'OAuth 验证通过：'+who+(stored.refresh_token?'（含刷新凭据）':'（仅短期令牌，过期后需重新授权）')};
    }catch(error){throw classifyGoogleError(error,'OAuth 验证',{source:'oauth'});}
  }
  async download(link,{signal}={}){
    const id=driveId(link);
    const candidates=this._authCandidates();
    const failures=[];
    for(const cand of candidates){
      try{
        const token=await cand.getToken();
        const metadata=await this._jsonRequest('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id)+'?fields=id,name,mimeType,thumbnailLink,capabilities(canDownload),size&supportsAllDrives=true',{hosts:GOOGLE,headers:{Authorization:'Bearer '+token},signal});
        if(metadata.capabilities?.canDownload===false){const e=Error('此 Google 文件未允许下载');e._nonAuthFatal=true;throw e;}
        if(metadata.mimeType?.startsWith('application/vnd.google-apps.')){const e=Error('请选择图片或视频文件，不能使用 Google 文档或文件夹');e._nonAuthFatal=true;throw e;}
        const r=await this._fetchSafe('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id)+'?alt=media&supportsAllDrives=true',{hosts:GOOGLE,headers:{Authorization:'Bearer '+token},timeout:300000,maxBytes:512*1024*1024,signal});
        return {...r,name:metadata.name,mime:metadata.mimeType||r.headers.get('content-type'),thumbnail:metadata.thumbnailLink||'',thumbnailToken:token};
      }catch(error){
        if(error?._nonAuthFatal||error?.name==='AbortError')throw error;
        failures.push({cand,error});
      }
    }
    let apiError=null;
    if(failures.length){
      const primaryFail=failures.find(f=>f.cand.source==='service_account')||failures[failures.length-1];
      apiError=classifyGoogleError(primaryFail.error,'下载 Google Drive 素材',{projectId:primaryFail.cand.projectId,source:primaryFail.cand.source});
    }
    let r;
    try{
      r=await this._fetchSafe('https://drive.usercontent.google.com/download?id='+encodeURIComponent(id)+'&export=download&confirm=t',{hosts:GOOGLE,timeout:300000,maxBytes:512*1024*1024,signal});
    }catch(pubErr){
      if(apiError)throw apiError;
      throw pubErr;
    }
    if((r.headers.get('content-type')||'').includes('text/html')){
      if(apiError)throw apiError;
      throw Error('Google 返回了登录或下载确认页面。请配置有权读取该文件的 Google 凭据，或确认文件分享权限。');
    }
    const filename=r.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]||r.headers.get('content-disposition')?.match(/filename="([^"]+)"/i)?.[1]||id;
    let name=filename;try{name=decodeURIComponent(filename);}catch{}
    return {...r,name,mime:r.headers.get('content-type'),thumbnail:'https://drive.google.com/thumbnail?id='+encodeURIComponent(id)+'&sz=w1200',thumbnailToken:''};
  }
  // V8.1.24 / V8.1.60 / V8.1.61: 把导入结果按精确行号 batchUpdate 写回 Google 表格的“导入日志”列
  // （只更新本次处理/出错的行，绝不清空被跳过的历史导入日志）。优先使用 Service Account，
  // 失败时自动回退 OAuth；失败只返回清晰原因与启用链接，不影响导入结果。
  async writeImportLog(value,{headers=[],entries=[],header='导入日志'}={}){
    let u;try{u=new URL(String(value));}catch{return {ok:false,message:'表格链接无效，未写回导入日志'};}
    if(u.protocol!=='https:'||u.hostname!=='docs.google.com'||u.username||u.password||(u.port&&u.port!=='443'))return {ok:false,message:'不是 Google 表格链接，未写回导入日志'};
    if(u.pathname.includes('/spreadsheets/d/e/'))return {ok:false,message:'“发布为 CSV”的链接无法回写，请使用表格的编辑链接'};
    const id=u.pathname.match(/\/spreadsheets\/d\/([\w-]+)/)?.[1];if(!id)return {ok:false,message:'无法识别 Google 表格 ID'};
    if(!entries.length)return {ok:false,message:'没有需要写回的新行（已有导入日志的行已跳过并保留原日志）'};
    const candidates=this._authCandidates();
    if(!candidates.length)return {ok:false,message:'未配置 Google 凭据（服务账号或 OAuth），导入已完成，但无法把“导入日志”写回表格'};
    const requestedGid=u.searchParams.get('gid')||new URLSearchParams(u.hash.slice(1)).get('gid'),gid=requestedGid||'0';
    const failures=[];
    for(const cand of candidates){
      try{
        const token=await cand.getToken();
        const auth={Authorization:'Bearer '+token};
        const meta=await this._jsonRequest('https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id)+'?fields=sheets(properties(sheetId,title))',{hosts:GOOGLE,headers:auth});
        const tab=meta.sheets?.find(s=>String(s.properties.sheetId)===gid)||(!requestedGid?meta.sheets?.[0]:null);
        if(!tab)return {ok:false,message:'找不到对应的工作表，未写回导入日志'};
        const title="'"+tab.properties.title.replace(/'/g,"''")+"'";
        const head=await this._jsonRequest('https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id)+'/values/'+encodeURIComponent(title+'!1:1'),{hosts:GOOGLE,headers:auth});
        const norm=v=>String(v??'').replace(/^\uFEFF/,'').trim();
        const sheetHeaders=(head.values?.[0]||[]).map(norm);
        const isLogHeader=h=>{
          const clean=h.replace(/[（(].*?[）)]/g,'').replace(/[\s_-]+/g,'').toLowerCase();
          return h===header||['导入日志','导入状态','导入结果','日志','importlog','log'].includes(clean);
        };
        // 安全核对：导入内容的表头必须与当前表格第一行一致，否则不写，避免写错行。
        if(!headers.every((h,i)=>!norm(h)||isLogHeader(norm(h))||norm(h)===sheetHeaders[i]))return {ok:false,message:'表格表头已变化，与导入内容不一致，未写回导入日志'};
        let col=sheetHeaders.findIndex(isLogHeader);
        const needHeader=col<0;
        if(col<0)col=sheetHeaders.length;
        const letter=require('./imports.cjs').columnLetter(col);
        const data=[];
        if(needHeader)data.push({range:`${title}!${letter}1`,values:[[header]]});
        const dedupByRow=new Map();
        for(const e of entries){
          const r=Number(e.row);
          if(Number.isInteger(r)&&r>=2)dedupByRow.set(r,String(e.message||'').slice(0,500));
        }
        for(const [r,msg] of [...dedupByRow.entries()].sort((a,b)=>a[0]-b[0])){
          data.push({range:`${title}!${letter}${r}`,values:[[msg]]});
        }
        if(!data.length)return {ok:false,message:'没有需要写回的有效行号'};
        await this._jsonRequest('https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id)+'/values:batchUpdate',{hosts:GOOGLE,method:'POST',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({valueInputOption:'RAW',data})});
        return {ok:true,column:letter,rows:dedupByRow.size,authSource:cand.source,message:'已把导入日志写回表格 '+letter+' 列（更新 '+dedupByRow.size+' 行，保留历史日志）'};
      }catch(error){
        failures.push({cand,error});
      }
    }
    const primaryFail=failures.find(f=>f.cand.source==='service_account')||failures[failures.length-1];
    const isOAuth=primaryFail.cand.source==='oauth';
    const disabled=parseGoogleApiDisabledError(primaryFail.error,isOAuth?'':primaryFail.cand.projectId);
    if(disabled){
      return {
        ok:false,
        apiDisabled:true,
        enableUrl:disabled.enableUrl,
        projectId:disabled.projectId||disabled.projectNumber,
        message:isOAuth
          ?`Google OAuth 授权所属项目「${disabled.projectNumber?'编号 '+disabled.projectNumber:'当前 OAuth 项目'}」尚未启用 Google Sheets API，暂无法把“导入日志”写回表格。请启用该项目的 Google Sheets API 或改用服务账号。`
          :`服务账号所属项目「${disabled.projectLabel}」尚未启用 Google Sheets API，暂无法把“导入日志”写回表格。请在 Google Cloud 左上角切换到该项目并启用 Google Sheets API。`,
      };
    }
    const msg=redactText(String(primaryFail.error?.message||primaryFail.error));
    if(/403|permission|PERMISSION|insufficient/i.test(msg))return {ok:false,message:'没有写入表格的权限：请把表格共享给服务账号邮箱（编辑者），或使用带写权限的 OAuth 授权'};
    return {ok:false,message:'写回导入日志失败：'+msg.slice(0,220)};
  }
  // V8.1.66: 通用多列精准回写 Google 表格（供“表格自动化”回填专页ID/链接/归属账号/建页状态及帖文链接/发布状态）。
  // 只更新指定行号和指定列，缺失的回填列会自动在表头末尾补建，绝不覆盖其他列或无关行。
  async writeSheetColumns(value,{columns=[],rows=[]}={}){
    let u;try{u=new URL(String(value));}catch{return {ok:false,message:'表格链接无效，未写回表格'};}
    if(u.protocol!=='https:'||u.hostname!=='docs.google.com'||u.username||u.password||(u.port&&u.port!=='443'))return {ok:false,message:'不是 Google 表格链接，未写回表格'};
    if(u.pathname.includes('/spreadsheets/d/e/'))return {ok:false,message:'“发布为 CSV”的链接无法回写，请使用表格的编辑链接'};
    const id=u.pathname.match(/\/spreadsheets\/d\/([\w-]+)/)?.[1];if(!id)return {ok:false,message:'无法识别 Google 表格 ID'};
    const validRows=(Array.isArray(rows)?rows:[]).filter(r=>Number.isInteger(Number(r?.row))&&Number(r.row)>=2&&r?.values&&typeof r.values==='object');
    if(!validRows.length)return {ok:false,message:'没有需要回写的有效行'};
    const colSpecs=(Array.isArray(columns)?columns:[]).filter(c=>c&&c.key&&c.header);
    if(!colSpecs.length)return {ok:false,message:'未指定要回写的列定义'};
    const candidates=this._authCandidates();
    if(!candidates.length)return {ok:false,message:'未配置 Google 凭据（服务账号或 OAuth），无法自动回填表格'};
    const requestedGid=u.searchParams.get('gid')||new URLSearchParams(u.hash.slice(1)).get('gid'),gid=requestedGid||'0';
    const normKey=v=>String(v??'').replace(/^\uFEFF/,'').replace(/[（(].*?[）)]/g,'').replace(/[\s_-]+/g,'').toLowerCase();
    const failures=[];
    for(const cand of candidates){
      try{
        const token=await cand.getToken();
        const auth={Authorization:'Bearer '+token};
        const meta=await this._jsonRequest('https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id)+'?fields=sheets(properties(sheetId,title))',{hosts:GOOGLE,headers:auth});
        const tab=meta.sheets?.find(s=>String(s.properties.sheetId)===gid)||(!requestedGid?meta.sheets?.[0]:null);
        if(!tab)return {ok:false,message:'找不到对应的工作表，未写回表格'};
        const title="'"+tab.properties.title.replace(/'/g,"''")+"'";
        const head=await this._jsonRequest('https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id)+'/values/'+encodeURIComponent(title+'!1:1'),{hosts:GOOGLE,headers:auth});
        const sheetHeaders=(head.values?.[0]||[]).map(v=>String(v??'').replace(/^\uFEFF/,'').trim());
        const sheetNorms=sheetHeaders.map(normKey);
        const {columnLetter}=require('./imports.cjs');
        let nextCol=sheetHeaders.length;
        const usedCols=new Set();
        const keyToLetter=new Map();
        const data=[];
        const keysUsedInRows=new Set();
        for(const r of validRows){
          for(const k of Object.keys(r.values||{}))if(r.values[k]!==undefined)keysUsedInRows.add(k);
        }
        for(const spec of colSpecs){
          if(!spec.alwaysEnsure&&!keysUsedInRows.has(spec.key))continue;
          const aliasSet=new Set([spec.header,...(Array.isArray(spec.aliases)?spec.aliases:[])].map(normKey).filter(Boolean));
          let col=sheetNorms.findIndex((h,idx)=>h&&aliasSet.has(h)&&!usedCols.has(idx));
          if(col<0){
            col=nextCol++;
            const letter=columnLetter(col);
            data.push({range:`${title}!${letter}1`,values:[[String(spec.header)]]});
            keyToLetter.set(spec.key,letter);
          }else{
            keyToLetter.set(spec.key,columnLetter(col));
          }
          usedCols.add(col);
        }
        const mergedByRow=new Map();
        for(const entry of validRows){
          const rowNum=Number(entry.row);
          const prev=mergedByRow.get(rowNum)||{};
          for(const [k,v] of Object.entries(entry.values||{})){
            if(v!==undefined&&keyToLetter.has(k))prev[k]=String(v??'').replace(/\x00/g,'').slice(0,1000);
          }
          mergedByRow.set(rowNum,prev);
        }
        let updatedCells=0;
        for(const [rowNum,vals] of [...mergedByRow.entries()].sort((a,b)=>a[0]-b[0])){
          for(const [k,val] of Object.entries(vals)){
            const letter=keyToLetter.get(k);
            if(!letter)continue;
            data.push({range:`${title}!${letter}${rowNum}`,values:[[val]]});
            updatedCells++;
          }
        }
        if(!data.length)return {ok:false,message:'没有需要写回的单元格'};
        await this._jsonRequest('https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id)+'/values:batchUpdate',{hosts:GOOGLE,method:'POST',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({valueInputOption:'RAW',data})});
        return {ok:true,updatedRows:mergedByRow.size,updatedCells,columns:Object.fromEntries(keyToLetter.entries()),authSource:cand.source,message:`已自动回填表格 ${mergedByRow.size} 行（共 ${updatedCells} 个单元格）`};
      }catch(error){
        failures.push({cand,error});
      }
    }
    const primaryFail=failures.find(f=>f.cand.source==='service_account')||failures[failures.length-1];
    const isOAuth=primaryFail.cand.source==='oauth';
    const disabled=parseGoogleApiDisabledError(primaryFail.error,isOAuth?'':primaryFail.cand.projectId);
    if(disabled){
      return {
        ok:false,
        apiDisabled:true,
        enableUrl:disabled.enableUrl,
        projectId:disabled.projectId||disabled.projectNumber,
        message:isOAuth
          ?`Google OAuth 授权所属项目「${disabled.projectNumber?'编号 '+disabled.projectNumber:'当前 OAuth 项目'}」尚未启用 Google Sheets API，暂无法自动回填表格。`
          :`服务账号所属项目「${disabled.projectLabel}」尚未启用 Google Sheets API，暂无法自动回填表格。`,
      };
    }
    const msg=redactText(String(primaryFail.error?.message||primaryFail.error));
    if(/403|permission|PERMISSION|insufficient/i.test(msg))return {ok:false,message:'没有写入表格的权限：请把表格共享给服务账号邮箱（编辑者），或使用带写权限的 OAuth 授权'};
    return {ok:false,message:'自动回填表格失败：'+msg.slice(0,220)};
  }
  // V8.1.70: 往“登记表”末尾追加整行（专页 ↔ 有权限的账号）。缺失的表头会自动补建；绝不改动已有行。
  async appendSheetRows(value,{columns=[],rows=[]}={}){
    let u;try{u=new URL(String(value));}catch{return {ok:false,message:'登记表链接无效，未登记'};}
    if(u.protocol!=='https:'||u.hostname!=='docs.google.com'||u.username||u.password||(u.port&&u.port!=='443'))return {ok:false,message:'不是 Google 表格链接，未登记'};
    if(u.pathname.includes('/spreadsheets/d/e/'))return {ok:false,message:'“发布为 CSV”的链接无法写入，请使用表格的编辑链接'};
    const id=u.pathname.match(/\/spreadsheets\/d\/([\w-]+)/)?.[1];if(!id)return {ok:false,message:'无法识别 Google 表格 ID'};
    const colSpecs=(Array.isArray(columns)?columns:[]).filter(c=>c&&c.key&&c.header);
    const list=(Array.isArray(rows)?rows:[]).filter(r=>r&&typeof r==='object');
    if(!colSpecs.length||!list.length)return {ok:false,message:'没有需要登记的内容'};
    const candidates=this._authCandidates();
    if(!candidates.length)return {ok:false,message:'未配置 Google 凭据（服务账号或 OAuth），无法登记到表格'};
    const requestedGid=u.searchParams.get('gid')||new URLSearchParams(u.hash.slice(1)).get('gid'),gid=requestedGid||'0';
    const normKey=v=>String(v??'').replace(/^\uFEFF/,'').replace(/[（(].*?[）)]/g,'').replace(/[\s_-]+/g,'').toLowerCase();
    const clean=v=>String(v??'').replace(/\x00/g,'').slice(0,1000);
    const failures=[];
    for(const cand of candidates){
      try{
        const token=await cand.getToken();
        const auth={Authorization:'Bearer '+token};
        const base='https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id);
        const meta=await this._jsonRequest(base+'?fields=sheets(properties(sheetId,title))',{hosts:GOOGLE,headers:auth});
        const tab=meta.sheets?.find(s=>String(s.properties.sheetId)===gid)||(!requestedGid?meta.sheets?.[0]:null);
        if(!tab)return {ok:false,message:'找不到对应的工作表，未登记'};
        const title="'"+tab.properties.title.replace(/'/g,"''")+"'";
        const head=await this._jsonRequest(base+'/values/'+encodeURIComponent(title+'!1:1'),{hosts:GOOGLE,headers:auth});
        const sheetHeaders=(head.values?.[0]||[]).map(v=>String(v??'').replace(/^\uFEFF/,'').trim());
        const norms=sheetHeaders.map(normKey);
        const colIndex=new Map();
        const used=new Set();
        const headerWrites=[];
        let width=sheetHeaders.length;
        const {columnLetter}=require('./imports.cjs');
        for(const spec of colSpecs){
          const aliasSet=new Set([spec.header,...(Array.isArray(spec.aliases)?spec.aliases:[])].map(normKey).filter(Boolean));
          let col=norms.findIndex((h,idx)=>h&&aliasSet.has(h)&&!used.has(idx));
          if(col<0){col=width++;headerWrites.push({range:`${title}!${columnLetter(col)}1`,values:[[String(spec.header)]]});}
          used.add(col);colIndex.set(spec.key,col);
        }
        if(headerWrites.length)await this._jsonRequest(base+'/values:batchUpdate',{hosts:GOOGLE,method:'POST',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({valueInputOption:'RAW',data:headerWrites})});
        const matrix=list.map(r=>{const arr=new Array(width).fill('');for(const [k,i] of colIndex.entries())arr[i]=clean(r[k]);return arr;});
        const range=title+'!A1';
        await this._jsonRequest(base+'/values/'+encodeURIComponent(range)+':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS',{hosts:GOOGLE,method:'POST',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({majorDimension:'ROWS',values:matrix})});
        return {ok:true,appendedRows:matrix.length,authSource:cand.source,message:`已登记 ${matrix.length} 个专页到表格`};
      }catch(error){
        failures.push({cand,error});
      }
    }
    const primaryFail=failures.find(f=>f.cand.source==='service_account')||failures[failures.length-1];
    const isOAuth=primaryFail.cand.source==='oauth';
    const disabled=parseGoogleApiDisabledError(primaryFail.error,isOAuth?'':primaryFail.cand.projectId);
    if(disabled){
      return {ok:false,apiDisabled:true,enableUrl:disabled.enableUrl,projectId:disabled.projectId||disabled.projectNumber,message:isOAuth?'Google OAuth 授权所属项目尚未启用 Google Sheets API，暂无法登记到表格。':`服务账号所属项目「${disabled.projectLabel}」尚未启用 Google Sheets API，暂无法登记到表格。`};
    }
    const msg=redactText(String(primaryFail.error?.message||primaryFail.error));
    if(/403|permission|PERMISSION|insufficient/i.test(msg))return {ok:false,message:'没有写入登记表的权限：请把表格共享给服务账号邮箱（编辑者）'};
    return {ok:false,message:'登记到表格失败：'+msg.slice(0,220)};
  }
  async _fetchPublicSheetCSV(id,gid){
    const exportUrl='https://docs.google.com/spreadsheets/d/'+encodeURIComponent(id)+'/export?format=csv&gid='+encodeURIComponent(gid);
    const gvizUrl='https://docs.google.com/spreadsheets/d/'+encodeURIComponent(id)+'/gviz/tq?tqx=out:csv&gid='+encodeURIComponent(gid);
    let lastErr=null;
    for(const candidate of [exportUrl,gvizUrl]){
      try{
        const r=await this._fetchSafe(candidate,{hosts:GOOGLE,maxBytes:16*1024*1024});
        const text=r.bytes.toString('utf8');
        if(!/<!doctype|<html/i.test(text.slice(0,500)))return text;
        lastErr=Error('无法公开读取表格，请确认表格已设为“知道链接的任何人可查看”，或配置 Google 凭据');
      }catch(error){
        lastErr=error;
      }
    }
    throw lastErr||Error('无法公开读取表格，请配置 Google 凭据或发布 CSV');
  }
  async sheetCSVWithMeta(value){
    const u=new URL(String(value));if(u.protocol!=='https:'||u.hostname!=='docs.google.com'||u.username||u.password||(u.port&&u.port!=='443'))throw Error('请输入 Google 表格链接');
    if(u.pathname.includes('/spreadsheets/d/e/')){u.pathname=u.pathname.replace(/\/pubhtml\/?$/,'/pub');u.searchParams.set('output','csv');const r=await this._fetchSafe(u.href,{hosts:GOOGLE,maxBytes:16*1024*1024});const text=r.bytes.toString('utf8');if(/<!doctype|<html/i.test(text.slice(0,500)))throw Error('表格返回网页，请使用发布为 CSV 的链接');return {text,via:'published-csv',warning:'',enableUrl:'',apiDisabled:null};}
    const id=u.pathname.match(/\/spreadsheets\/d\/([\w-]+)/)?.[1];if(!id)throw Error('无法识别 Google 表格 ID');
    const requestedGid=u.searchParams.get('gid')||new URLSearchParams(u.hash.slice(1)).get('gid'),gid=requestedGid||'0';
    const candidates=this._authCandidates();
    if(candidates.length){
      const failures=[];
      for(const cand of candidates){
        try{
          const token=await cand.getToken();
          const meta=await this._jsonRequest('https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id)+'?fields=sheets(properties(sheetId,title))',{hosts:GOOGLE,headers:{Authorization:'Bearer '+token}});
          const tab=meta.sheets?.find(s=>String(s.properties.sheetId)===gid)||(!requestedGid?meta.sheets?.[0]:null);
          if(!tab){const e=Error(requestedGid?'指定 gid 的工作表不存在，请确认链接中的工作表编号':'表格没有可读取的工作表');e._nonAuthFatal=true;throw e;}
          const range="'"+tab.properties.title.replace(/'/g,"''")+"'!A1:AZ20000";
          const data=await this._jsonRequest('https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id)+'/values/'+encodeURIComponent(range),{hosts:GOOGLE,headers:{Authorization:'Bearer '+token},maxBytes:16*1024*1024});
          const quote=v=>'"'+String(v??'').replace(/"/g,'""')+'"';
          const text=(data.values||[]).map(row=>row.map(quote).join(',')).join('\r\n');
          return {text,via:'sheets-api',authSource:cand.source,warning:'',enableUrl:'',apiDisabled:null};
        }catch(apiErr){
          if(apiErr?._nonAuthFatal)throw apiErr;
          failures.push({cand,error:apiErr});
        }
      }
      const primaryFail=failures.find(f=>f.cand.source==='service_account')||failures[failures.length-1];
      const isOAuth=primaryFail.cand.source==='oauth';
      const disabled=parseGoogleApiDisabledError(primaryFail.error,isOAuth?'':primaryFail.cand.projectId);
      const canPublicFallback=failures.some(({cand,error})=>{
        if(parseGoogleApiDisabledError(error,cand.source==='oauth'?'':cand.projectId))return true;
        return error?.status===401||error?.status===403||error?.status===404||/HTTP 40[134]|PERMISSION_DENIED|UNAUTHENTICATED|invalid_grant|过期/i.test(String(error?.message||''));
      });
      if(canPublicFallback){
        // 表格若已开启“知道链接的任何人可查看/编辑”，自动降级用公开 CSV 读出，绝不阻塞导入！
        try{
          const text=await this._fetchPublicSheetCSV(id,gid);
          const warning=disabled
            ?(isOAuth
              ?`已通过表格公开链接成功读取数据。提示：Google OAuth 授权所属项目尚未启用 Google Sheets API，所以本次暂无法自动把「导入日志」写回表格；请启用该项目的 Google Sheets API 或改用服务账号。`
              :`已通过表格公开链接成功读取数据。提示：服务账号所属项目「${disabled.projectLabel}」尚未启用 Google Sheets API，所以本次暂无法自动把「导入日志」写回表格；请在 Google Cloud 切换到项目「${disabled.projectId||disabled.projectNumber}」启用 Google Sheets API（约 1–2 分钟生效）。`)
            :'已通过表格公开链接成功读取数据。提示：当前 Google 凭据暂缺该表格的 API 访问权限，如需自动写回「导入日志」，请把表格以“编辑者”身份共享给服务账号邮箱。';
          return {text,via:'public-csv-fallback',warning,enableUrl:disabled?.enableUrl||'',apiDisabled:disabled||null};
        }catch{
          throw classifyGoogleError(primaryFail.error,'读取 Google 表格',{projectId:primaryFail.cand.projectId,source:primaryFail.cand.source});
        }
      }
      throw classifyGoogleError(primaryFail.error,'读取 Google 表格',{projectId:primaryFail.cand.projectId,source:primaryFail.cand.source});
    }
    const text=await this._fetchPublicSheetCSV(id,gid);
    return {text,via:'public-csv',warning:'',enableUrl:'',apiDisabled:null};
  }
  async sheetCSV(value){
    const res=await this.sheetCSVWithMeta(value);
    return res.text;
  }
  // V8.1.67: 列出 Google Drive 文件夹里的视频（供“批量铺帖”按文件夹自动分发到多个专页）。
  // 需要服务账号/OAuth；文件夹必须共享给服务账号邮箱（查看者即可）。只读，不下载任何文件内容。
  async listFolderFiles(folderLink,{kind='video',maxFiles=1000}={}){
    const raw=String(folderLink||'').trim();
    let id='';
    if(/^[A-Za-z0-9_-]{10,200}$/.test(raw))id=raw;
    else{
      let u;try{u=new URL(raw);}catch{throw Error('请输入有效的 Google Drive 文件夹链接。');}
      if(u.protocol!=='https:'||u.hostname!=='drive.google.com'||u.username||u.password||(u.port&&u.port!=='443'))throw Error('请输入 drive.google.com 的文件夹链接。');
      id=u.pathname.match(/\/folders\/([A-Za-z0-9_-]+)/)?.[1]||u.searchParams.get('id')||'';
    }
    if(!/^[A-Za-z0-9_-]{10,200}$/.test(id))throw Error('无法识别文件夹 ID，请粘贴形如 https://drive.google.com/drive/folders/xxxx 的链接。');
    const candidates=this._authCandidates();
    if(!candidates.length)throw Error('读取 Drive 文件夹需要 Google 凭据：请先在配置中心导入服务账号，并把该文件夹共享给服务账号邮箱（查看者即可）。');
    const mimeClause=kind==='image'?" and mimeType contains 'image/'":kind==='any'?" and (mimeType contains 'video/' or mimeType contains 'image/')":" and mimeType contains 'video/'";
    const q="'"+id+"' in parents and trashed=false"+mimeClause;
    const failures=[];
    for(const cand of candidates){
      try{
        const token=await cand.getToken();
        const files=[];
        let pageToken='';
        for(let guard=0;guard<20&&files.length<maxFiles;guard++){
          const url='https://www.googleapis.com/drive/v3/files?q='+encodeURIComponent(q)+'&pageSize=200&orderBy=name&fields='+encodeURIComponent('nextPageToken,files(id,name,mimeType,size)')+'&supportsAllDrives=true&includeItemsFromAllDrives=true'+(pageToken?'&pageToken='+encodeURIComponent(pageToken):'');
          const data=await this._jsonRequest(url,{hosts:GOOGLE,headers:{Authorization:'Bearer '+token}});
          for(const f of data.files||[])if(f?.id&&f?.name)files.push({id:String(f.id),name:String(f.name),mime:String(f.mimeType||''),size:Number(f.size)||0,url:'https://drive.google.com/file/d/'+f.id+'/view'});
          pageToken=data.nextPageToken||'';
          if(!pageToken)break;
        }
        files.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN',{numeric:true,sensitivity:'base'}));
        return {folderId:id,files:files.slice(0,maxFiles),authSource:cand.source};
      }catch(error){
        failures.push({cand,error});
      }
    }
    const primaryFail=failures.find(f=>f.cand.source==='service_account')||failures[failures.length-1];
    throw classifyGoogleError(primaryFail.error,'读取 Drive 文件夹',{projectId:primaryFail.cand.projectId,source:primaryFail.cand.source});
  }
  async uploadThumbnail(bytes,name,mime,folder){
    const id=String(folder).match(/\/folders\/([\w-]+)/)?.[1]||String(folder).trim();if(!/^[\w-]{10,200}$/.test(id))throw Error('缩略图文件夹 ID 无效');
    const candidates=this._authCandidates();
    if(!candidates.length)throw Error('请先在配置中心保存 Google 服务账号或 Drive OAuth Token');
    const boundary='muse_'+crypto.randomBytes(16).toString('hex');
    const safeMime=/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(String(mime||'').trim())?String(mime).trim():'application/octet-stream';
    const head=Buffer.from('--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify({name,parents:[id]})+'\r\n--'+boundary+'\r\nContent-Type: '+safeMime+'\r\n\r\n');
    const body=Buffer.concat([head,bytes,Buffer.from('\r\n--'+boundary+'--')]);
    const failures=[];
    for(const cand of candidates){
      try{
        const token=await cand.getToken();
        return await this._jsonRequest('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink',{hosts:GOOGLE,headers:{Authorization:'Bearer '+token,'Content-Type':'multipart/related; boundary='+boundary},method:'POST',body,timeout:60000});
      }catch(error){
        failures.push({cand,error});
      }
    }
    const primaryFail=failures.find(f=>f.cand.source==='service_account')||failures[failures.length-1];
    throw classifyGoogleError(primaryFail.error,'上传缩略图',{projectId:primaryFail.cand.projectId,source:primaryFail.cand.source});
  }
}
module.exports={GoogleService,driveId,parseServiceAccount,parseOAuthTokenFile,parseStoredOAuthToken,migrateLegacyDriveToken,tokenExpiryMs,isTokenExpired,getGoogleAuthStatus,importServiceAccountContent,importServiceAccountFile,listServiceAccountsInDir,importOAuthTokenContent,importOAuthTokenFile,clearServiceAccount,clearOAuth,parseGoogleApiDisabledError,classifyGoogleError,maskTokenTail,CLIENT_CONFIG_MESSAGE,EXPIRED_NO_REFRESH_MESSAGE};
