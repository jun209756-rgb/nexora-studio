'use strict';

const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {Zip,ZipPassThrough,ZipDeflate,Unzip,UnzipInflate}=require('fflate');
const {normalizeLegacyState,validateState,HASH}=require('./domain.cjs');
const {readLegacyDatabase}=require('./store.cjs');

const MAX_ARCHIVE=3*1024**3,MAX_JSON=64*1024**2,MAX_ENTRY=2*1024**3,MAX_FILES=60000;
const AAD_V7=Buffer.from('MusePublishBackup-v1'),AAD_V6=Buffer.from('FBPostManagerBackup-v1');
const fileDigest=async filename=>{const hash=crypto.createHash('sha256');for await(const chunk of fs.createReadStream(filename))hash.update(chunk);return hash.digest('hex');};
const b64=bytes=>Buffer.from(bytes).toString('base64');
function validB64(value){if(typeof value!=='string'||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))throw new Error('加密备份格式无效。');return Buffer.from(value,'base64');}
function encryptCredentials(payload,password){
  if(typeof password!=='string'||password.length<10)throw new Error('包含凭据的备份密码至少需要 10 个字符。');
  const salt=crypto.randomBytes(16),nonce=crypto.randomBytes(12),key=crypto.pbkdf2Sync(password,salt,600000,32,'sha256');
  const cipher=crypto.createCipheriv('aes-256-gcm',key,nonce);cipher.setAAD(AAD_V7);
  const encrypted=Buffer.concat([cipher.update(JSON.stringify(payload),'utf8'),cipher.final(),cipher.getAuthTag()]);
  return Buffer.from(JSON.stringify({v:1,kdf:'PBKDF2-SHA256',iterations:600000,salt:b64(salt),nonce:b64(nonce),ciphertext:b64(encrypted)}));
}
function decryptCredentials(bytes,password,legacy=false){
  if(typeof password!=='string'||!password)throw new Error('此备份包含加密凭据，请输入备份密码。');
  try{
    const d=JSON.parse(Buffer.from(bytes).toString('utf8'));
    if(d.v!==1||d.kdf!=='PBKDF2-SHA256'||d.iterations!==600000)throw new Error('format');
    const salt=validB64(d.salt),nonce=validB64(d.nonce),data=validB64(d.ciphertext);
    if(salt.length!==16||nonce.length!==12||data.length<16)throw new Error('length');
    const key=crypto.pbkdf2Sync(password,salt,600000,32,'sha256'),dec=crypto.createDecipheriv('aes-256-gcm',key,nonce);
    dec.setAAD(legacy?AAD_V6:AAD_V7);dec.setAuthTag(data.subarray(-16));
    return JSON.parse(Buffer.concat([dec.update(data.subarray(0,-16)),dec.final()]).toString('utf8'));
  }catch{throw new Error('备份密码不正确或凭据数据已损坏，当前数据未修改。');}
}
function legacyCredentials(payload){
  const raw=payload?.vault;if(!raw||raw.version!==1||!raw.accounts||!raw.api)throw new Error('V6 凭据备份格式无效。');
  const api={...raw.api};
  for(const[field,value]of Object.entries(payload.google_files||{}))if(['service','driveToken'].includes(field)&&value&&typeof value==='object')api[field]=JSON.stringify(value);
  return{version:1,accounts:structuredClone(raw.accounts),keys:{gemini:api.gemini||'',groq:api.groq||[],meta:api.meta||{},pagePicture:api.pagePicture||'',googleServiceAccount:api.service||'',driveToken:api.driveToken||''}};
}
function readJSON(filename,max=MAX_JSON){const stat=fs.statSync(filename);if(stat.size>max)throw new Error('备份 JSON 过大。');return JSON.parse(fs.readFileSync(filename,'utf8').replace(/^\uFEFF/,''));}
const SAFE_BACKUP_MEDIA_RE=/^media\/[a-f0-9]{64}\.(?:png|jpe?g|gif|webp|mp4|webm|bmp|avif|mov|m4v)$/i;
function checkedName(name){if(typeof name!=='string'||name.includes('\\')||name.startsWith('/')||name.split('/').some(x=>!x||x==='.'||x==='..'))throw new Error('备份包含不安全路径。');if(!['manifest.json','workspace.json','credentials.enc'].includes(name)&&!SAFE_BACKUP_MEDIA_RE.test(name))throw new Error('备份包含不支持的文件：'+name);return name;}

// Read only the ZIP central directory first. Reject excessive declared sizes and
// unsupported encryption/Zip64 before inflation; streaming output enforces sizes
// again, so a forged small declaration cannot become an allocation bomb.
function inspectZip(filename){
  const size=fs.statSync(filename).size;if(size>MAX_ARCHIVE||size<22)throw new Error('备份大小无效；单个备份最多 3 GiB。');
  const fd=fs.openSync(filename,'r');
  try{
    const length=Math.min(size,65557),tail=Buffer.alloc(length);fs.readSync(fd,tail,0,length,size-length);
    let eocd=-1;for(let i=length-22;i>=0;i--)if(tail.readUInt32LE(i)===0x06054b50&&i+22+tail.readUInt16LE(i+20)===length){eocd=i;break;}
    if(eocd<0)throw new Error('ZIP 目录损坏。');
    const count=tail.readUInt16LE(eocd+10),directorySize=tail.readUInt32LE(eocd+12),directoryOffset=tail.readUInt32LE(eocd+16);
    if(tail.readUInt16LE(eocd+4)!==0||tail.readUInt16LE(eocd+6)!==0||count===65535||directoryOffset===0xffffffff||directorySize===0xffffffff)throw new Error('不支持分卷或 Zip64 备份；请分开备份素材。');
    if(count>MAX_FILES||directoryOffset+directorySize>size-length+eocd)throw new Error('备份目录无效。');
    const entries=new Map();let offset=directoryOffset,total=0;
    for(let i=0;i<count;i++){
      const header=Buffer.alloc(46);if(fs.readSync(fd,header,0,46,offset)!==46||header.readUInt32LE(0)!==0x02014b50)throw new Error('备份目录损坏。');
      const flags=header.readUInt16LE(8),method=header.readUInt16LE(10),crc=header.readUInt32LE(16),compressed=header.readUInt32LE(20),original=header.readUInt32LE(24),nameLength=header.readUInt16LE(28),extraLength=header.readUInt16LE(30),commentLength=header.readUInt16LE(32);
      const mode=header.readUInt32LE(38)>>>16;
      if(flags&1||![0,8].includes(method)||(mode&0o170000)===0o120000)throw new Error('备份包含加密、链接或不支持的压缩方法。');
      if(original>MAX_ENTRY||original===0xffffffff||compressed===0xffffffff||original>10*1024**2&&original/Math.max(1,compressed)>1000)throw new Error('备份条目大小或压缩比异常。');
      const nameBytes=Buffer.alloc(nameLength);fs.readSync(fd,nameBytes,0,nameLength,offset+46);const name=checkedName(nameBytes.toString('utf8'));
      if(entries.has(name))throw new Error('备份包含重复文件。');
      if(!name.startsWith('media/')&&original>MAX_JSON)throw new Error('备份元数据过大。');
      entries.set(name,{name,original,compressed,method,crc});total+=original;
      if(total>MAX_ARCHIVE)throw new Error('解压后数据超过 3 GiB，请分开备份素材。');
      offset+=46+nameLength+extraLength+commentLength;
    }
    if(offset!==directoryOffset+directorySize||!entries.has('manifest.json')||!entries.has('workspace.json'))throw new Error('缺少有效的备份目录或工作区。');
    return entries;
  }finally{fs.closeSync(fd);}
}
const CRC_TABLE=Array.from({length:256},(_,i)=>{let c=i;for(let j=0;j<8;j++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
function crcChunk(crc,bytes){for(let i=0;i<bytes.length;i++)crc=CRC_TABLE[(crc^bytes[i])&255]^(crc>>>8);return crc>>>0;}
async function extractZip(filename,destination){
  const entries=inspectZip(filename),seen=new Set(),openFiles=new Set();let failure;
  const unzip=new Unzip(file=>{
    if(failure)return;
    try{
      checkedName(file.name);const expected=entries.get(file.name);
      if(!expected||seen.has(file.name)||file.compression!==expected.method)throw new Error('备份条目与目录不一致。');
      seen.add(file.name);const target=path.join(destination,file.name);fs.mkdirSync(path.dirname(target),{recursive:true});
      const fd=fs.openSync(target,'wx',0o600);openFiles.add(fd);let size=0,crc=0xffffffff;
      file.ondata=(error,data,final)=>{
        if(failure)return;
        try{
          if(error)throw error;size+=data.length;if(size>expected.original)throw new Error('解压数据超过声明大小。');
          crc=crcChunk(crc,data);fs.writeFileSync(fd,data);
          if(final){fs.closeSync(fd);openFiles.delete(fd);if(size!==expected.original||((crc^0xffffffff)>>>0)!==expected.crc)throw new Error('备份条目校验失败。');expected.complete=true;}
        }catch(error){failure=error;}
      };file.start();
    }catch(error){failure=error;}
  });unzip.register(UnzipInflate);
  try{
    for await(const chunk of fs.createReadStream(filename,{highWaterMark:1024*1024})){unzip.push(chunk,false);if(failure)throw failure;}
    unzip.push(new Uint8Array(),true);if(failure)throw failure;
    if(seen.size!==entries.size||[...entries.values()].some(row=>!row.complete))throw new Error('备份解压不完整。');
    return entries;
  }finally{for(const fd of openFiles)try{fs.closeSync(fd);}catch{}}
}
async function writeZip(destination,entries){
  const temp=destination+'.writing-'+crypto.randomBytes(8).toString('hex');fs.mkdirSync(path.dirname(destination),{recursive:true});
  const fd=fs.openSync(temp,'wx',0o600);let failure,total=0,finished=false;
  const archive=new Zip((error,data,final)=>{if(error){failure=error;return;}try{total+=data.length;if(total>MAX_ARCHIVE)throw new Error('备份超过 3 GiB，请取消包含素材或分开保存素材。');fs.writeFileSync(fd,data);if(final)finished=true;}catch(error){failure=error;}});
  try{
    for(const entry of entries){const item=entry.filename?new ZipPassThrough(entry.name):new ZipDeflate(entry.name,{level:6});archive.add(item);
      if(entry.filename){for await(const chunk of fs.createReadStream(entry.filename,{highWaterMark:1024*1024})){item.push(chunk,false);if(failure)throw failure;}item.push(new Uint8Array(),true);}
      else item.push(entry.bytes,true);
      if(failure)throw failure;
    }
    archive.end();if(failure)throw failure;if(!finished)throw new Error('备份写入未完成。');fs.fsyncSync(fd);fs.closeSync(fd);fs.renameSync(temp,destination);
  }catch(error){try{fs.closeSync(fd);}catch{}throw error;}finally{try{fs.unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}}
}

function createBackups({store,dataDir,vault,isBusy=()=>false}){
  const root=path.resolve(dataDir),mediaDir=path.join(root,'media');
  let importing=false;
  async function guardedImport(operation){if(importing)throw new Error('已有恢复任务正在运行，请等待结束。');importing=true;try{return await operation();}finally{importing=false;}}
  const assertIdle=()=>{const s=store.read();if(isBusy()||s.jobs.some(j=>j.status==='running')||s.accounts.some(a=>a.status==='logging_in'))throw new Error('请等待登录、采集或发布任务结束后再恢复备份。');};
  async function exportTo(destination,{includeMedia=false,includeSecrets=false,password=''}={}){
    const normCmp=p=>{const r=path.resolve(p);return process.platform==='win32'?r.toLowerCase():r;};
    const filename=normCmp(destination);
    if(filename===normCmp(store.filename)||filename.startsWith(normCmp(mediaDir)+path.sep)||filename.startsWith(normCmp(path.join(root,'profiles'))+path.sep))throw new Error('备份不能覆盖正在使用的数据文件。');
    const state=store.read(),manifest={format:'MusePublishBackup',version:1,appVersion:require('../../package.json').version,created:new Date().toISOString(),encryptedCredentials:!!includeSecrets,includesMedia:!!includeMedia,browserProfiles:false,media:[],missingMedia:[]};
    const entries=[{name:'workspace.json',bytes:Buffer.from(JSON.stringify(state))}];
    if(includeSecrets){if(!vault)throw new Error('加密凭据库不可用。');entries.push({name:'credentials.enc',bytes:encryptCredentials(vault.readAll(),password)});}
    let total=entries.reduce((sum,e)=>sum+e.bytes.length,0);
    if(includeMedia)for(const item of state.media){
      if(!HASH.test(item.id)||path.basename(item.file)!==item.file)throw new Error('本地素材索引无效。');
      const filename=path.join(mediaDir,item.file);if(!fs.existsSync(filename)){manifest.missingMedia.push(item.id);continue;}
      const st=fs.lstatSync(filename);if(!st.isFile()||st.isSymbolicLink())throw new Error('素材不是普通本地文件。');
      if(st.size>MAX_ENTRY||total+st.size>MAX_ARCHIVE-1024*1024)throw new Error('包含素材的备份超过支持大小，请先导出不含素材的设置备份。');
      if(await fileDigest(filename)!==item.id)throw new Error('素材内容校验失败：'+item.name);
      total+=st.size;const entry='media/'+item.file;manifest.media.push({...item,entry,size:st.size});entries.push({name:entry,filename});
    }
    entries.unshift({name:'manifest.json',bytes:Buffer.from(JSON.stringify(manifest))});await writeZip(filename,entries);
    return{path:filename,mediaCount:manifest.media.length,missingMedia:manifest.missingMedia,encrypted:!!includeSecrets,size:fs.statSync(filename).size};
  }
  async function restore(candidate,media,secrets){
    assertIdle();validateState(candidate);
    const before=store.read();let priorSecrets,vaultSnapshot=false;if(secrets){if(!vault)throw new Error('凭据库不可用。');vaultSnapshot=typeof vault.snapshot==='function'&&typeof vault.restoreSnapshot==='function';priorSecrets=vaultSnapshot?vault.snapshot():vault.readAll();}
    const safety=path.join(root,'backups','before-restore-'+Date.now()+'-'+crypto.randomBytes(3).toString('hex')+'.musebackup');
    await exportTo(safety,{includeMedia:false,includeSecrets:false});
    const added=[];let secretsAttempted=false;
    try{
      // Media names are content hashes. Existing bytes must match before reuse;
      // old files are never overwritten during a restore transaction.
      for(const item of media){const final=path.join(mediaDir,item.row.file);if(fs.existsSync(final)){if(await fileDigest(final)!==item.row.id)throw new Error('现有素材文件损坏，请先导出诊断：'+item.row.id);continue;}fs.copyFileSync(item.path,final,fs.constants.COPYFILE_EXCL);added.push(final);}
      if(store.read().revision!==before.revision)throw new Error('恢复期间有新数据写入，已保留新更改，请完成其他操作后重试恢复。');
      if(secrets){secretsAttempted=true;vault.replaceAll(secrets);}
      assertIdle();
      store.update('已恢复备份；排帖暂停，账号需重新验证',s=>{if(s.revision!==before.revision)throw new Error('工作区在恢复期间改变，恢复已取消。');for(const key of Object.keys(s))delete s[key];Object.assign(s,structuredClone(candidate));});
      return{restored:true,safetyBackup:safety,counts:Object.fromEntries(['pages','groups','posts','accounts','jobs','records'].map(k=>[k,candidate[k].length])),mediaCount:media.length,credentialsRestored:!!secrets};
    }catch(error){
      const errors=[];
      if(secretsAttempted)try{if(vaultSnapshot)vault.restoreSnapshot(priorSecrets);else vault.replaceAll(priorSecrets);}catch{errors.push('凭据回滚失败');}
      for(const file of added)try{fs.unlinkSync(file);}catch{errors.push('素材清理失败');}
      // The store only exposes candidate state after atomic disk replacement.
      if(errors.length)throw new Error('恢复未完成：'+errors.join('、')+'。恢复前备份：'+safety,{cause:error});
      throw error;
    }
  }
  async function importFrom(filename,{password=''}={}){
    assertIdle();const extension=path.extname(filename).toLowerCase();if(['.sqlite3','.sqlite','.db','.json'].includes(extension))return importLegacy(filename);
    const staging=fs.mkdtempSync(path.join(root,'.restore-'));
    try{
      await extractZip(filename,staging);const manifest=readJSON(path.join(staging,'manifest.json'));
      const legacy=manifest.format==='FBPostManagerBackup';
      if(!['MusePublishBackup','FBPostManagerBackup'].includes(manifest.format)||manifest.version!==1)throw new Error('不支持的备份版本。');
      const candidate=normalizeLegacyState(readJSON(path.join(staging,'workspace.json'))),media=[],seen=new Set();
      const entries=manifest.media||[];if(!Array.isArray(entries)||entries.length>MAX_FILES)throw new Error('素材目录无效。');
      for(const item of entries){
        const id=String(item.id||''),entry=String(item.entry||'');checkedName(entry);
        if(!HASH.test(id)||!entry.startsWith('media/'+id+'.')||seen.has(id)||!Number.isSafeInteger(item.size)||item.size<0)throw new Error('素材索引无效。');seen.add(id);
        const file=path.join(staging,entry);if(!fs.existsSync(file)||fs.statSync(file).size!==item.size||await fileDigest(file)!==id)throw new Error('备份素材校验失败，当前工作区未修改。');
        media.push({path:file,row:{id,file:path.basename(entry),name:String(item.name||path.basename(entry)),mime:String(item.mime||'application/octet-stream'),size:item.size,created:item.created||manifest.created||new Date().toISOString()}});
      }
      const mediaMap=new Map(candidate.media.map(m=>[m.id,m]));for(const item of media)mediaMap.set(item.row.id,item.row);candidate.media=[...mediaMap.values()];
      let secrets=null;if(manifest.encryptedCredentials||manifest.encrypted_credentials){const encrypted=path.join(staging,'credentials.enc');if(!fs.existsSync(encrypted))throw new Error('备份缺少加密凭据。');secrets=decryptCredentials(fs.readFileSync(encrypted),password,legacy);if(legacy)secrets=legacyCredentials(secrets);}
      return await restore(candidate,media,secrets);
    }finally{fs.rmSync(staging,{recursive:true,force:true});}
  }
  async function importLegacy(filename){
    assertIdle();let raw,oldMedia=[];
    if(path.extname(filename).toLowerCase()==='.json')raw=readJSON(filename);
    else{
      const stat=fs.statSync(filename);if(!stat.isFile()||stat.size>256*1024*1024)throw new Error('旧数据库超过 256 MB 或不是普通文件。');
      const wal=filename+'-wal';if(fs.existsSync(wal)&&fs.statSync(wal).size>0)throw new Error('旧数据库仍有 WAL 日志，请完全退出旧版后再导入，或使用旧版导出的完整备份。');
      const read=await readLegacyDatabase(fs.readFileSync(filename));raw=read.state;oldMedia=read.media;
    }
    const candidate=normalizeLegacyState(raw),media=[],directory=path.join(path.dirname(path.resolve(filename)),'media');
    const needed=new Set([...oldMedia,...candidate.media].map(row=>row.id).filter(id=>HASH.test(String(id))));for(const item of [...candidate.posts,...candidate.jobs,...candidate.records,...candidate.pages,...candidate.groups,...candidate.backgrounds,...candidate.records.map(r=>r.contentSnapshot||{})])for(const[key,value]of Object.entries(item))if(/Media$|mediaId$/.test(key)&&HASH.test(String(value)))needed.add(value);
    const files=fs.existsSync(directory)&&fs.lstatSync(directory).isDirectory()?fs.readdirSync(directory):[];
    const lookup=new Map(oldMedia.map(r=>[r.id,r]));
    for(const id of needed){const name=files.find(f=>f.startsWith(id+'.')&&/^[a-f0-9]{64}\.(?:png|jpe?g|gif|webp|mp4|webm|bmp|avif|mov|m4v)$/i.test(f));if(!name)continue;const source=path.join(directory,name),st=fs.lstatSync(source);if(!st.isFile()||st.isSymbolicLink()||st.size>MAX_ENTRY)continue;if(await fileDigest(source)!==id)throw new Error('旧版素材校验失败。');const old=lookup.get(id);media.push({path:source,row:{id,file:name,name:old?.name||name,mime:old?.mime||'application/octet-stream',size:st.size,created:new Date().toISOString()}});}
    const map=new Map(candidate.media.map(m=>[m.id,m]));for(const item of media)map.set(item.row.id,item.row);candidate.media=[...map.values()];
    const result=await restore(candidate,media,null);result.notice='旧版数据库与素材已复制；旧数据保留。账号凭据请重新填写，或导入旧版包含加密凭据的 .fbbackup。';return result;
  }
  return{exportTo,importFrom:(...args)=>guardedImport(()=>importFrom(...args)),importLegacy:(...args)=>guardedImport(()=>importLegacy(...args))};
}

module.exports={createBackups,encryptCredentials,decryptCredentials,legacyCredentials,inspectZip,extractZip,writeZip,checkedName};
