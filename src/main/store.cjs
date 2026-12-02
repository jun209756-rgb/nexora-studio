'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { defaultState, validateState } = require('./domain.cjs');

const MAX_DATABASE_BYTES = 256 * 1024 * 1024;

// V8.1.6: 按状态清理 / 归档排帖行（纯函数，供 main.cjs dispatch 在
// store.update 里调用；domain.cjs 未提供同名方法时由这里兜底）。
// 白名单与 src/renderer/counts.mjs 的 CLEANABLE_STATUSES /
// ROW_DELETABLE_STATUSES / ARCHIVABLE_STATUSES 同源：
//   可清理：queued / canceled / failed（批量），单行删除另加 draft /
//           armed / waiting_interval / paused；后端取两者并集，只删排帖行，
//   可归档：needs_review / awaiting_review / posted——只把任务行移出
//           列表，发布记录与防重发标记保留，不会重发。
//   永不删：running / rechecking，以及进入过提交阶段的任务
//           （submissionAttemptedAt，非 needs_review 也一样——先核对
//           真实链接再处理；这比界面计划更严，多删的宁可跳过上报）。
// 返回 {deleted|archived, deletedIds|archivedIds, skipped:[{id,reason}]}。
const CLEANABLE_JOB_STATUSES = new Set(['queued', 'canceled', 'failed']);
const ROW_DELETABLE_JOB_STATUSES = new Set(['draft', 'queued', 'armed', 'waiting_interval', 'paused', 'failed']);
const ARCHIVABLE_JOB_STATUSES = new Set(['needs_review', 'awaiting_review', 'posted']);
function deleteJobRows(state, {statuses, ids} = {}) {
  if (!state || !Array.isArray(state.jobs)) throw new Error('工作区排帖格式无效。');
  if (!Array.isArray(ids) || !ids.length) return {deleted: 0, deletedIds: [], skipped: []};
  const wanted = Array.isArray(statuses) && statuses.length ? new Set(statuses.map(String)) : null;
  const allowed = new Set([...CLEANABLE_JOB_STATUSES, ...ROW_DELETABLE_JOB_STATUSES]);
  const wantedIds = new Set(ids.map(String));
  const deletedIds = [], skipped = [];
  for (const job of state.jobs) {
    if (!wantedIds.has(String(job.id))) continue;
    if (wanted && !wanted.has(String(job.status))) { skipped.push({id: job.id, reason: '当前状态不在本次清理范围'}); continue; }
    if (job.submissionAttemptedAt) { skipped.push({id: job.id, reason: '待核查：需先核对真实发布链接'}); continue; }
    if (!allowed.has(job.status)) { skipped.push({id: job.id, reason: '当前状态不可清理：' + String(job.status)}); continue; }
    deletedIds.push(job.id);
  }
  if (deletedIds.length) {
    const doomed = new Set(deletedIds.map(String));
    state.jobs = state.jobs.filter(j => !doomed.has(String(j.id)));
  }
  return {deleted: deletedIds.length, deletedIds, skipped};
}
function archiveJobRows(state, {ids} = {}) {
  if (!state || !Array.isArray(state.jobs)) throw new Error('工作区排帖格式无效。');
  if (!Array.isArray(ids) || !ids.length) return {archived: 0, archivedIds: [], skipped: []};
  const wantedIds = new Set(ids.map(String));
  const archivedIds = [], skipped = [];
  for (const job of state.jobs) {
    if (!wantedIds.has(String(job.id))) continue;
    if (job.status === 'running') { skipped.push({id: job.id, reason: '执行中：仅可请求停止'}); continue; }
    if (!ARCHIVABLE_JOB_STATUSES.has(job.status)) { skipped.push({id: job.id, reason: '当前状态不可归档：' + String(job.status)}); continue; }
    // V8.1.23: 已提交但还没有发布记录的任务行是唯一的防重发标记，不能归档删除。
    if (job.status !== 'posted' && job.submissionAttemptedAt && !(state.records || []).some(r => r.post === job.post && r.page === job.page && r.target === job.target)) { skipped.push({id: job.id, reason: '已提交但未回填链接：归档会丢失防重发标记，请先核对并回填链接'}); continue; }
    archivedIds.push(job.id);
  }
  if (archivedIds.length) {
    const doomed = new Set(archivedIds.map(String));
    state.jobs = state.jobs.filter(j => !doomed.has(String(j.id)));
  }
  return {archived: archivedIds.length, archivedIds, skipped};
}
let sqlPromise;
function loadSQL(wasmPath) {
  if (wasmPath) return require('sql.js')({ locateFile: () => wasmPath });
  if (!sqlPromise) sqlPromise = require('sql.js')({ locateFile: () => require.resolve('sql.js/dist/sql-wasm.wasm') });
  return sqlPromise;
}

function atomicWriteFile(destination, bytes) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = destination + '.writing-' + crypto.randomBytes(8).toString('hex');
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor); descriptor = undefined;
    fs.renameSync(temporary, destination);
    // Windows does not support opening a directory for fsync. The file itself is
    // already flushed; directory fsync is an additional durability step on Unix.
    if (process.platform !== 'win32') {
      try { const directory = fs.openSync(path.dirname(destination), 'r'); try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); } } catch {}
    }
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function sqlValue(db, query) {
  const result = db.exec(query);
  return result.length && result[0].values.length ? result[0].values[0][0] : undefined;
}

async function openStore({ dataDir, wasmPath, writeBytes = atomicWriteFile }) {
  if (!dataDir) throw new Error('未设置数据目录。');
  const directory = path.resolve(dataDir);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(directory, 'media'), { recursive: true, mode: 0o700 });
  const filename = path.join(directory, 'workspace.sqlite3');
  const SQL = await loadSQL(wasmPath);
  let bytes, db, state, closed = false;
  const listeners = new Set();
  if (fs.existsSync(filename)) {
    if (fs.statSync(filename).size > MAX_DATABASE_BYTES) throw new Error('数据库超过 256 MB，请先保留原文件并导出诊断。');
    bytes = fs.readFileSync(filename);
    try {
      db = new SQL.Database(bytes);
      if (sqlValue(db, 'PRAGMA quick_check') !== 'ok') throw new Error('SQLite integrity');
      const json = sqlValue(db, 'SELECT body FROM workspace WHERE id=1');
      if (typeof json !== 'string') throw new Error('missing workspace');
      state = validateState(JSON.parse(json));
    } catch (error) {
      if (db) db.close();
      throw new Error('本地数据库损坏或格式不支持；已保留原文件，未创建空白工作区。请使用备份恢复。', { cause: error });
    }
  } else {
    db = new SQL.Database();
    state = defaultState();
    db.run('CREATE TABLE workspace(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, body TEXT NOT NULL)');
    db.run('INSERT INTO workspace(id,revision,body) VALUES(1,?,?)', [state.revision, JSON.stringify(state)]);
    bytes = Buffer.from(db.export());
    try { writeBytes(filename, bytes); } catch (error) { db.close(); throw new Error('无法创建本地数据库：' + error.message, { cause: error }); }
  }
  function assertOpen() { if (closed) throw new Error('数据库已经关闭。'); }
  return {
    filename, dataDir: directory,
    read() { assertOpen(); return structuredClone(state); },
    update(label, mutate) {
      assertOpen();
      if (typeof mutate !== 'function') throw new TypeError('工作区修改必须是函数。');
      const candidate = structuredClone(state);
      const returned = mutate(candidate);
      if (returned && typeof returned.then === 'function') throw new Error('数据库事务内不能执行异步操作。');
      candidate.revision = state.revision + 1;
      if (label) candidate.logs.unshift({ id: crypto.randomUUID(), time: new Date().toISOString(), text: String(label).slice(0,500) });
      candidate.logs = candidate.logs.slice(0,1000);
      validateState(candidate);
      const json = JSON.stringify(candidate);
      if (Buffer.byteLength(json) > 64 * 1024 * 1024) throw new Error('工作区数据超过 64 MB，请先导出较早的历史记录。');
      // Work in a separate SQLite image. A failed disk write cannot mutate the
      // currently visible in-memory state, even if SQLite COMMIT already ran.
      const next = new SQL.Database(bytes);
      let nextBytes;
      try {
        next.run('BEGIN IMMEDIATE');
        next.run('UPDATE workspace SET revision=?,body=? WHERE id=1', [candidate.revision, json]);
        next.run('COMMIT');
        nextBytes = Buffer.from(next.export());
        writeBytes(filename, nextBytes);
      } catch (error) {
        next.close();
        throw new Error('保存失败，工作区未变更：' + error.message, { cause: error });
      }
      db.close(); db = next; bytes = nextBytes; state = candidate;
      for (const listener of listeners) { try { listener({ revision: state.revision, label: String(label || '') }); } catch {} }
      return structuredClone(state);
    },
    subscribe(listener) { assertOpen(); listeners.add(listener); return () => listeners.delete(listener); },
    health() { assertOpen(); return { ok: sqlValue(db,'PRAGMA quick_check') === 'ok', revision:state.revision, databaseBytes:bytes.length, file:filename, counts:Object.fromEntries(Object.entries(state).filter(([,value])=>Array.isArray(value)).map(([key,value])=>[key,value.length])) }; },
    exportBytes() { assertOpen(); return Buffer.from(bytes); },
    close() { if (!closed) { closed = true; listeners.clear(); db.close(); } }
  };
}

async function readLegacyDatabase(bytes, wasmPath) {
  if (bytes.length > MAX_DATABASE_BYTES) throw new Error('旧数据库超过 256 MB。');
  const SQL = await loadSQL(wasmPath);
  const db = new SQL.Database(bytes);
  try {
    if (sqlValue(db,'PRAGMA quick_check') !== 'ok') throw new Error('旧数据库完整性检查失败。');
    const tables = new Set((db.exec("SELECT name FROM sqlite_master WHERE type='table'")[0]?.values || []).map(row=>row[0]));
    let body;
    if (tables.has('v6_workspace')) body = sqlValue(db,'SELECT body FROM v6_workspace WHERE id=1');
    else if (tables.has('workspace')) body = sqlValue(db,'SELECT body FROM workspace WHERE id=1');
    if (typeof body !== 'string') throw new Error('未找到 V6 / V7 工作区表。');
    const media = [];
    if (tables.has('media')) {
      const rows = db.exec('SELECT id,path,name,mime FROM media');
      for (const row of rows[0]?.values || []) media.push({id:row[0],path:row[1],name:row[2],mime:row[3]});
    }
    return { state: JSON.parse(body), media };
  } finally { db.close(); }
}

module.exports = { openStore, atomicWriteFile, readLegacyDatabase, loadSQL, deleteJobRows, archiveJobRows, CLEANABLE_JOB_STATUSES, ROW_DELETABLE_JOB_STATUSES, ARCHIVABLE_JOB_STATUSES };
