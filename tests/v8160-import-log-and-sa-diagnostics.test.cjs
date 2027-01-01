'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const pkg = require('../package.json');
const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');
const {
  parseImport,
  commitImport,
  buildImportLogEntries,
  isAlreadyImportedLog,
  errorEmojiForMessage,
  templates,
  IMPORT_LOG_HEADER,
} = require('../src/main/imports.cjs');
const {
  GoogleService,
  parseGoogleApiDisabledError,
  classifyGoogleError,
} = require('../src/main/google.cjs');

async function makeWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8160-'));
  const store = await openStore({ dataDir: dir });
  const domain = createDomain(store);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, domain };
}

test('V8.1.88: version is 8.1.88', () => {
  assert.equal(pkg.version, '8.1.88');
});

test('V8.1.88: isAlreadyImportedLog skips succeeded logs and retries failed/empty rows', () => {
  assert.equal(isAlreadyImportedLog(''), false);
  assert.equal(isAlreadyImportedLog('   '), false);
  assert.equal(isAlreadyImportedLog('✅ 已导入 2026-12-09 18:00 · post_1'), true);
  assert.equal(isAlreadyImportedLog('🔄 已更新 2026-12-09 18:00 · post_2'), true);
  assert.equal(isAlreadyImportedLog('已导入 2026-12-09'), true);
  // Previous error logs MUST be retried so users can fix the row without manually clearing the log
  assert.equal(isAlreadyImportedLog('❌ 导入失败 2026-12-09 18:00 · 链接格式无效'), false);
  assert.equal(isAlreadyImportedLog('❌ 🔗 导入失败 2026-12-09 18:00 · 无法识别 Google Drive 文件 ID'), false);
  assert.equal(isAlreadyImportedLog('⚠️ 缺少必填信息'), false);
  assert.equal(isAlreadyImportedLog('⏸ 未导入 2026-12-09 · 其他行出错'), false);
});

test('V8.1.88: skipLogged skips already-imported rows across posts, accounts, and groups while isolating bad rows without blocking valid rows', async t => {
  const { domain, store } = await makeWorkspace(t);

  // Posts CSV:
  // Row 2: already has ✅ log -> SKIPPED
  // Row 3: brand new valid post -> IMPORTED
  // Row 4: broken Drive folder URL -> FAILED (🔗 emoji), does NOT block Row 3 or Row 5!
  // Row 5: previously had ❌ error log, now fixed -> RETRIED & IMPORTED
  // Row 6: empty foreign + empty drive -> FAILED (⚠️ emoji)
  const postCsv = [
    templates.posts.headers.join(','),
    'A,Already Imported Post,,,,,,,,,,✅ 已导入 2026-12-08 12:00 · post_old',
    'A,Fresh Valid Post,,,,,,,,,,',
    'A,,中文,,,,,https://drive.google.com/drive/folders/FAKEFOLDER1234567890,,,,',
    'B,Fixed Retry Post,,,,,,,,,,❌ 🔗 导入失败 2026-12-08 12:00 · 旧错误',
    'B,,只有中文没有引导语也没有素材,,,,,,,,,',
  ].join('\r\n');

  const parsed = parseImport('posts', postCsv, { skipLogged: true });
  assert.equal(parsed.fatalError, false);
  assert.equal(parsed.skippedRows.length, 1);
  assert.equal(parsed.skippedRows[0].sheetRow, 2);
  assert.equal(parsed.rows.length, 2);
  assert.deepEqual(parsed.rowSheetRows, [3, 5]);
  assert.equal(parsed.errors.length, 2);
  assert.equal(parsed.errors[0].sheetRow, 4);
  assert.equal(parsed.errors[0].emoji, '🔗');
  assert.equal(parsed.errors[1].sheetRow, 6);
  assert.equal(parsed.errors[1].emoji, '⚠️');

  // Partial commit MUST succeed for the 2 valid rows without throwing on the 2 bad rows!
  const saved = commitImport(domain, 'posts', parsed, { allowPartial: true });
  assert.equal(saved.addedCount, 2);
  assert.equal(saved.skippedCount, 1);
  assert.equal(saved.failedCount, 2);
  assert.equal(store.read().posts.length, 2);

  // Generated log entries MUST cover rows 3, 4, 5, 6 and NEVER touch skipped row 2!
  const entries = buildImportLogEntries({ parsed, saved, stamp: '2026-12-09 19:30' });
  assert.deepEqual(entries.map(e => e.row), [3, 4, 5, 6]);
  assert.match(entries[0].message, /^✅ 已导入 2026-12-09 19:30/);
  assert.match(entries[1].message, /^❌ 🔗 导入失败 2026-12-09 19:30/);
  assert.match(entries[2].message, /^✅ 已导入 2026-12-09 19:30/);
  assert.match(entries[3].message, /^❌ ⚠️ 导入失败 2026-12-09 19:30/);

  // Accounts CSV: invalid Cookie on one row does NOT block valid account on another row, and already-logged row is skipped
  const accCsv = [
    templates.accounts.headers.join(','),
    'Account Logged,a1@example.test,,,,,,"✅ 已导入 2026-12-08 10:00"',
    'Account Bad Cookie,a2@example.test,,,,"not_a_valid_cookie",发布,',
    'Account Good,a3@example.test,pw123,,61500000123456,,发布,',
  ].join('\r\n');
  const accParsed = parseImport('accounts', accCsv, { skipLogged: true });
  assert.equal(accParsed.skippedRows.length, 1);
  assert.equal(accParsed.rows.length, 1);
  assert.equal(accParsed.errors.length, 1);
  assert.equal(accParsed.errors[0].emoji, '🍪');
  const accSaved = commitImport(domain, 'accounts', accParsed, { allowPartial: true });
  assert.equal(accSaved.addedCount, 1);
  assert.equal(store.read().accounts.length, 1);
  assert.equal(store.read().accounts[0].name, 'Account Good');

  // Groups CSV: all rows already logged -> allSkipped = true, 0 errors
  const grpCsv = [
    templates.groups.headers.join(','),
    ',https://www.facebook.com/groups/111222333,111222333,Group One,5000,✅ 已导入 2026-12-08',
  ].join('\r\n');
  const grpParsed = parseImport('groups', grpCsv, { skipLogged: true });
  assert.equal(grpParsed.allSkipped, true);
  assert.deepEqual(grpParsed.errors, []);
  assert.equal(grpParsed.skippedRows.length, 1);
});

test('V8.1.88: parseGoogleApiDisabledError detects project-mismatch 403 and sheetCSVWithMeta falls back to public CSV', async t => {
  const rawErr = new Error('远程服务返回 HTTP 403');
  rawErr.status = 403;
  rawErr.bodyText = JSON.stringify({
    error: {
      code: 403,
      message: 'Google Sheets API has not been used in project 123456789012 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=123456789012 then retry.',
      status: 'PERMISSION_DENIED',
    },
  });

  const parsed = parseGoogleApiDisabledError(rawErr, 'synthetic-proj-123');
  assert.ok(parsed);
  assert.equal(parsed.apiName, 'Google Sheets API');
  assert.equal(parsed.projectNumber, '123456789012');
  assert.equal(parsed.projectId, 'synthetic-proj-123');
  assert.match(parsed.enableUrl, /sheets\.googleapis\.com\?project=synthetic-proj-123/);

  const classified = classifyGoogleError(rawErr, '服务账号验证', { projectId: 'synthetic-proj-123' });
  assert.match(classified.message, /synthetic-proj-123/);
  assert.match(classified.message, /Google Sheets API/);
  assert.match(classified.message, /console\.cloud\.google\.com/);

  // Test public CSV fallback when Service Account Sheets API is disabled + non-destructive batchUpdate in writeImportLog
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const fakeVault = {
    getKeys: () => ({
      googleServiceAccount: JSON.stringify({
        type: 'service_account',
        project_id: 'synthetic-proj-123',
        client_email: 'sa@synthetic-proj-123.iam.gserviceaccount.com',
        private_key: pem,
      }),
    }),
  };

  let batchBody = null;
  const google = new GoogleService(fakeVault, {
    jsonRequest: async (url, opts = {}) => {
      const href = String(url);
      if (href.includes('oauth2.googleapis.com/token')) return { access_token: 'tok-synthetic', expires_in: 3600 };
      if (href.includes('values:batchUpdate')) {
        batchBody = JSON.parse(opts.body);
        return { totalUpdatedCells: batchBody.data.length };
      }
      if (href.includes('/values/')) {
        return { values: [['专页ID', '专页名称', '专页链接', IMPORT_LOG_HEADER]] };
      }
      if (href.includes('sheets.googleapis.com/v4/spreadsheets/SHEET_DISABLED')) {
        throw rawErr;
      }
      if (href.includes('sheets.googleapis.com/v4/spreadsheets/SHEET_OK')) {
        return { sheets: [{ properties: { sheetId: 0, title: 'Sheet1' } }] };
      }
      throw new Error('Unexpected jsonRequest: ' + href);
    },
  });

  // Mock public CSV fallback for SHEET_DISABLED
  t.mock.method(google, '_fetchPublicSheetCSV', async () => '专页ID,专页名称,专页链接,导入日志\r\n12345,Test Page,,\r\n');
  const fetched = await google.sheetCSVWithMeta('https://docs.google.com/spreadsheets/d/SHEET_DISABLED/edit#gid=0');
  assert.equal(fetched.via, 'public-csv-fallback');
  assert.match(fetched.text, /Test Page/);
  assert.match(fetched.warning, /synthetic-proj-123/);
  assert.match(fetched.enableUrl, /sheets\.googleapis\.com/);

  // Verify writeImportLog uses values:batchUpdate and ONLY writes rows 3 and 5 (never clearing skipped row 2 or 4!)
  const writeRes = await google.writeImportLog('https://docs.google.com/spreadsheets/d/SHEET_OK/edit#gid=0', {
    headers: ['专页ID', '专页名称', '专页链接', IMPORT_LOG_HEADER],
    entries: [
      { row: 3, message: '✅ 已导入 2026-12-09 19:30 · 12345' },
      { row: 5, message: '❌ 📝 导入失败 2026-12-09 19:30 · 专页 ID 必须是数字。' },
    ],
    header: IMPORT_LOG_HEADER,
  });
  assert.equal(writeRes.ok, true);
  assert.equal(writeRes.column, 'D');
  assert.equal(writeRes.rows, 2);
  assert.ok(batchBody);
  assert.deepEqual(
    batchBody.data.map(d => d.range),
    ["'Sheet1'!D3", "'Sheet1'!D5"],
  );
  assert.equal(errorEmojiForMessage('专页 ID 必须是数字。'), '📝');
});
