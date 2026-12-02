'use strict';
// V8.1.11 A 路测试: 彩色背景直接适配上传失败诊断与提交三态 (模拟)。
// 只用与 Playwright APIRequestContext 同形的假 request 驱动
// publishColorPost, 不登录、不发帖、不碰网络、不碰真实账号。
// 令牌只出现在假响应与内存缓存里。测试名里的“模拟”指这些假夹具。
const test = require('node:test');
const assert = require('node:assert/strict');

const adapter = require('../src/main/color-post-adapter.cjs');
const {
  DTSG_URL,
  UPLOAD_URL,
  GRAPHQL_URL,
  ADAPTER_UPLOAD_MAX_BYTES,
  validateImageFile,
  describeUploadResponse,
  summarizeResponseShape,
  publishColorPost,
  createTokenCache,
  newUuid,
} = adapter;

const FAKE_TOKEN = 'FAKE_TOKEN_FOR_TEST_ONLY_0123456789';
const ACTOR = '61580026990078';
const GROUP = '777888';
const BG = '123456789';

function fakeResponse(status, textBody, contentType = 'application/json') {
  return {
    status: () => status,
    text: async () => textBody,
    json: async () => JSON.parse(textBody),
    headers: () => ({'content-type': contentType}),
  };
}

function makeFakeRequest(handlers) {
  const calls = [];
  return {
    calls,
    get: async (url, opts) => {
      calls.push({method: 'GET', url, opts});
      return handlers.GET(url, opts);
    },
    post: async (url, opts) => {
      calls.push({method: 'POST', url, opts});
      return handlers.POST(url, opts);
    },
  };
}

function dtsgBody(token = FAKE_TOKEN) {
  return 'for (;;);{"payload":{"token":"' + token + '"}}';
}
function uploadBody(photoId) {
  return 'for (;;);{"payload":{"photoID":"' + photoId + '"}}';
}
function storyBody(url, id) {
  return JSON.stringify({data: {story_create: {story: {url, id: id === undefined ? '' : id}}}});
}

function baseArgs(overrides = {}) {
  return {
    request: null, jobId: 'job-sim-adapter-1', text: 'Амин', bgId: BG,
    actorId: ACTOR, pageId: ACTOR, targetKind: 'group', groupId: GROUP,
    imageFiles: [{buffer: Buffer.from([1, 2, 3]), filename: 'a.jpg', mimeType: 'image/jpeg'}],
    cacheKey: 'acc-sim-1', tokenCache: createTokenCache(),
    ...overrides,
  };
}

// ---------- validateImageFile: 四种上传失败之二 (文件本身) ----------

test('模拟: validateImageFile —— 空文件 / 空文件名 / 格式不合规 / 超大都在发请求前拦截', () => {
  const empty = validateImageFile({buffer: Buffer.alloc(0), filename: 'a.jpg', mimeType: 'image/jpeg'});
  assert.equal(empty.ok, false);
  assert.match(empty.error, /为空或不可读/);

  const noName = validateImageFile({buffer: Buffer.from([1]), filename: '  ', mimeType: 'image/jpeg'});
  assert.equal(noName.ok, false);
  assert.match(noName.error, /文件名为空/);

  const badMime = validateImageFile({buffer: Buffer.from([1]), filename: 'a.bmp', mimeType: 'image/bmp'});
  assert.equal(badMime.ok, false);
  assert.match(badMime.error, /格式不受支持/);
  assert.match(badMime.error, /PNG \/ JPEG \/ WebP \/ GIF/);

  // 超大: 只传带 length 的假 buffer, 不真分配 100MB。
  const huge = validateImageFile({buffer: {length: ADAPTER_UPLOAD_MAX_BYTES + 1}, filename: 'a.jpg', mimeType: 'image/jpeg'});
  assert.equal(huge.ok, false);
  assert.match(huge.error, /过大/);
  assert.equal(huge.sizeBytes, ADAPTER_UPLOAD_MAX_BYTES + 1);

  const good = validateImageFile({buffer: Buffer.from([1, 2]), filename: 'a.webp', mimeType: 'image/webp'});
  assert.equal(good.ok, true);
  assert.equal(good.sizeBytes, 2);
  assert.equal(good.mimeType, 'image/webp');
});

// ---------- describeUploadResponse / summarizeResponseShape ----------

test('模拟: describeUploadResponse 记脱敏后的响应形态, 不只写“没有 photoID”', () => {
  const shape = describeUploadResponse({
    status: 200,
    contentType: 'application/json; charset=utf-8',
    raw: 'for (;;);{"payload":{}}',
  });
  assert.equal(shape.status, 200);
  assert.equal(shape.contentType, 'application/json; charset=utf-8');
  assert.ok(shape.bodyLength > 0);
  assert.deepEqual(shape.topKeys, ['payload']);
  assert.deepEqual(shape.payloadKeys, []);
  assert.ok(shape.bodyPreview.length > 0);
  // 响应体里即使有令牌也不应原样出现在预览里 (redactToken)。
  const withToken = describeUploadResponse({status: 200, contentType: 'text/html', raw: 'fb_dtsg=SECRET_TOKEN_VALUE_1234567890abcdef'});
  assert.ok(!withToken.bodyPreview.includes('SECRET_TOKEN_VALUE_1234567890abcdef'));

  const summary = summarizeResponseShape(shape);
  assert.match(summary, /HTTP 200/);
  assert.match(summary, /payload/);
});

test('模拟: describeUploadResponse 非 JSON 体也不抛错, 键列表为空', () => {
  const shape = describeUploadResponse({status: 500, contentType: 'text/html', raw: '<html>error</html>'});
  assert.equal(shape.status, 500);
  assert.deepEqual(shape.topKeys, []);
  assert.deepEqual(shape.payloadKeys, []);
  assert.match(summarizeResponseShape(shape), /HTTP 500/);
});

// ---------- publishColorPost: 成功路径带 submitted:'yes' ----------

test('模拟: publishColorPost 成功 —— 令牌→传图得 photoID→发帖得 story.url, submitted=yes', async () => {
  const req = makeFakeRequest({
    GET: async (url) => {
      assert.equal(url, DTSG_URL);
      return fakeResponse(200, dtsgBody());
    },
    POST: async (url, opts) => {
      if (url.startsWith(UPLOAD_URL)) {
        // 上传 URL 与参数 (V8.1.10 已按插件源码核对过一次): av /
        // __user / __a / fb_dtsg 必须在查询串里。
        const parsed = new URL(url);
        assert.equal(parsed.searchParams.get('av'), ACTOR);
        assert.equal(parsed.searchParams.get('__user'), ACTOR);
        assert.equal(parsed.searchParams.get('__a'), '1');
        assert.equal(parsed.searchParams.get('fb_dtsg'), FAKE_TOKEN);
        return fakeResponse(200, uploadBody('98765'));
      }
      assert.equal(url, GRAPHQL_URL);
      return fakeResponse(200, storyBody('https://www.facebook.com/groups/777888/posts/123456789012345', '123456789012345'));
    },
  });
  const result = await publishColorPost(baseArgs({request: req}));
  assert.equal(result.ok, true);
  assert.equal(result.submitted, 'yes');
  assert.equal(result.url, 'https://www.facebook.com/groups/777888/posts/123456789012345');
  assert.deepEqual(result.photoIds, ['98765']);
  assert.equal(req.calls.length, 3);
});

// ---------- 上传失败: 无 photoID / HTTP 4xx (12:22 回归) ----------

test('模拟: 传图响应无 photoID —— 2026-11-29 12:22 job_5f906f2c 回归: submitted=no, 不发帖, 日志带响应形态', async () => {
  const req = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async (url) => {
      if (url.startsWith(UPLOAD_URL)) return fakeResponse(200, 'for (;;);{"payload":{}}');
      throw new Error('发帖接口不应被调用');
    },
  });
  const result = await publishColorPost(baseArgs({request: req}));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'upload-photos');
  assert.equal(result.submitted, 'no');
  assert.equal(result.kind, 'upload-failed');
  // 失败里带脱敏后的响应形态, 不只写“没有 photoID”。
  assert.equal(result.uploadStatus, 200);
  assert.ok(result.uploadResponseShape);
  assert.equal(result.uploadResponseShape.status, 200);
  assert.deepEqual(result.uploadResponseShape.topKeys, ['payload']);
  assert.match(result.error, /没有 photoID/);
  assert.match(result.error, /HTTP 200/);
  assert.match(result.error, /payload/);
  // 传图失败即停: 发帖接口一次都没调。
  assert.equal(req.calls.filter(c => c.url === GRAPHQL_URL).length, 0);
  assert.equal(req.calls.length, 2);
});

test('模拟: 传图 HTTP 429 —— 立即停下不重试, submitted=no, 不发帖', async () => {
  const req = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async (url) => {
      if (url.startsWith(UPLOAD_URL)) return fakeResponse(429, 'for (;;);{"error":429}');
      throw new Error('发帖接口不应被调用');
    },
  });
  const result = await publishColorPost(baseArgs({request: req}));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'upload-photos');
  assert.equal(result.submitted, 'no');
  assert.equal(result.uploadStatus, 429);
  assert.equal(result.retryable, false);
  assert.equal(req.calls.filter(c => c.url === GRAPHQL_URL).length, 0);
});

test('模拟: 传图 HTTP 400 —— submitted=no, 响应形态记进结果', async () => {
  const req = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async (url) => {
      if (url.startsWith(UPLOAD_URL)) return fakeResponse(400, '{"error":{"message":"bad request"}}');
      throw new Error('发帖接口不应被调用');
    },
  });
  const result = await publishColorPost(baseArgs({request: req}));
  assert.equal(result.ok, false);
  assert.equal(result.submitted, 'no');
  assert.equal(result.uploadStatus, 400);
  assert.ok(result.uploadResponseShape);
  assert.match(result.error, /HTTP 400/);
});

// ---------- 其他失败路径的三态 ----------

test('模拟: 取令牌失败 —— submitted=no, 传图与发帖一次都不调', async () => {
  const req = makeFakeRequest({
    GET: async () => fakeResponse(200, 'for (;;);{"payload":{}}'),
    POST: async () => { throw new Error('不应被调用'); },
  });
  const result = await publishColorPost(baseArgs({request: req}));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'fetch-token');
  assert.equal(result.submitted, 'no');
  assert.equal(req.calls.length, 1);
});

test('模拟: 图片文件本身无效 —— submitted=no, 一个请求都不发', async () => {
  const req = makeFakeRequest({
    GET: async () => { throw new Error('不应被调用'); },
    POST: async () => { throw new Error('不应被调用'); },
  });
  const result = await publishColorPost(baseArgs({
    request: req,
    imageFiles: [{buffer: Buffer.alloc(0), filename: 'empty.jpg', mimeType: 'image/jpeg'}],
  }));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'validate-input');
  assert.equal(result.submitted, 'no');
  assert.equal(req.calls.length, 0);
});

test('模拟: 发帖接口明确拒绝 (errors 数组) —— submitted=no', async () => {
  const req = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async (url) => {
      if (url.startsWith(UPLOAD_URL)) return fakeResponse(200, uploadBody('98765'));
      return fakeResponse(200, JSON.stringify({errors: [{message: 'Unknown doc_id'}]}));
    },
  });
  const result = await publishColorPost(baseArgs({request: req}));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'post-graphql');
  assert.equal(result.submitted, 'no');
  assert.match(result.error, /Unknown doc_id/);
});

test('模拟: 发帖请求异常中断 —— submitted=unknown (请求可能已发出, 绝不自动重发)', async () => {
  const req = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async (url) => {
      if (url.startsWith(UPLOAD_URL)) return fakeResponse(200, uploadBody('98765'));
      throw new Error('network down');
    },
  });
  const result = await publishColorPost(baseArgs({request: req}));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'post-graphql');
  assert.equal(result.submitted, 'unknown');
  assert.match(result.error, /无法确认/);
});

test('模拟: 发帖 HTTP 200 但响应读不到链接且无明确拒绝 —— submitted=unknown', async () => {
  const req = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async (url) => {
      if (url.startsWith(UPLOAD_URL)) return fakeResponse(200, uploadBody('98765'));
      return fakeResponse(200, 'not json at all');
    },
  });
  const result = await publishColorPost(baseArgs({request: req}));
  assert.equal(result.ok, false);
  assert.equal(result.submitted, 'unknown');
});

test('模拟: 发帖返回的链接校验不过 —— submitted=unknown', async () => {
  const req = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async (url) => {
      if (url.startsWith(UPLOAD_URL)) return fakeResponse(200, uploadBody('98765'));
      return fakeResponse(200, storyBody('https://www.example.com/not-facebook', '1'));
    },
  });
  const result = await publishColorPost(baseArgs({request: req}));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'verify-link');
  assert.equal(result.submitted, 'unknown');
});

test('模拟: 无会话请求对象 —— submitted=no, 不发请求', async () => {
  const result = await publishColorPost(baseArgs({request: null}));
  assert.equal(result.ok, false);
  assert.equal(result.submitted, 'no');
  assert.equal(result.stage, 'validate-input');
});
