'use strict';
// V8.1.10 B3 测试: 彩色背景直接适配模块 (src/main/color-post-adapter.cjs)。
// 只测本路新增内容; 不登录、不发帖、不碰浏览器、不碰网络 ——
// 会话接入层用与 Playwright APIRequestContext 同形的假 request
// ({get, post} 返回 {status(), text(), json()}) 驱动。
// 令牌只出现在假响应与内存缓存里, 测试本身不把令牌写进任何文件。
const test = require('node:test');
const assert = require('node:assert/strict');

const adapter = require('../src/main/color-post-adapter.cjs');
const colorBg = require('../src/main/color-bg-publish.cjs');

const {
  COLOR_POST_ADAPTER_METHOD,
  DTSG_URL,
  UPLOAD_URL,
  GRAPHQL_URL,
  COMPOSER_DOC_ID,
  COMPOSER_FRIENDLY_NAME,
  ORIGIN_HEADER,
  TOKEN_TTL_MS,
  ADAPTER_RISK_NOTICE,
  newUuid,
  parseDtsgResponseText,
  parseUploadResponseText,
  parseStoryCreateResponseText,
  parseStoryCreatePayload,
  buildComposerVariables,
  buildGraphqlFields,
  buildUploadUrl,
  adapterRequestHeaders,
  createTokenCache,
  clearTokenCache,
  classifyAdapterError,
  redactToken,
  formatAdapterLog,
  validateAdapterInput,
  fetchDtsgToken,
  uploadPhoto,
  publishColorPost,
} = adapter;

const FAKE_TOKEN = 'FAKE_TOKEN_FOR_TEST_ONLY_0123456789';
const ACTOR = '61500000000103';
const GROUP = '777888';
const BG = '123456789';

function fakeResponse(status, textBody) {
  return {
    status: () => status,
    text: async () => textBody,
    json: async () => JSON.parse(textBody),
  };
}

// 记录每一次请求的假 request; handlers 按 URL 前缀路由。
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

test('顶部常量: 接口编号与地址集中一处, 与插件源码一致', () => {
  assert.equal(COLOR_POST_ADAPTER_METHOD, 'color-post-adapter');
  assert.equal(DTSG_URL, 'https://www.facebook.com/ajax/dtsg/?__a=true');
  assert.equal(UPLOAD_URL, 'https://www.facebook.com/life_event/composer/upload/');
  assert.equal(GRAPHQL_URL, 'https://www.facebook.com/api/graphql/');
  assert.equal(COMPOSER_DOC_ID, '9132198736792632');
  assert.equal(COMPOSER_FRIENDLY_NAME, 'ComposerStoryCreateMutation');
  assert.equal(ORIGIN_HEADER, 'https://www.facebook.com');
  assert.equal(TOKEN_TTL_MS, 3600000);
  assert.match(ADAPTER_RISK_NOTICE, /绝不重试/);
  assert.match(ADAPTER_RISK_NOTICE, /进人工状态/);
});

test('newUuid: 与插件 uuid() 同形 (8-4-4-4-12, 版本 4)', () => {
  assert.match(newUuid(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(newUuid(), newUuid());
});

test('parseDtsgResponseText: 去前缀取 token; 无 token / 非 JSON 失败', () => {
  const ok = parseDtsgResponseText(dtsgBody());
  assert.equal(ok.ok, true);
  assert.equal(ok.token, FAKE_TOKEN);
  assert.equal(parseDtsgResponseText('for (;;);{"payload":{}}').ok, false);
  assert.equal(parseDtsgResponseText('not json').ok, false);
  assert.equal(parseDtsgResponseText('').ok, false);
});

test('parseUploadResponseText: 去前缀取 photoID; 缺失失败', () => {
  assert.deepEqual(parseUploadResponseText(uploadBody('98765')), {ok: true, photoId: '98765', error: ''});
  assert.equal(parseUploadResponseText('for (;;);{"payload":{}}').ok, false);
  assert.equal(parseUploadResponseText('garbage').ok, false);
});

test('parseStoryCreatePayload: 取 url 与 story.id; errors 数组即失败', () => {
  const ok = parseStoryCreatePayload(JSON.parse(storyBody('https://www.facebook.com/x/posts/123', '555')));
  assert.equal(ok.ok, true);
  assert.equal(ok.url, 'https://www.facebook.com/x/posts/123');
  assert.equal(ok.postId, '555');
  const noId = parseStoryCreatePayload(JSON.parse(storyBody('https://www.facebook.com/x/posts/123')));
  assert.equal(noId.postId, '123');
  const err = parseStoryCreatePayload({errors: [{message: 'Unknown doc_id'}]});
  assert.equal(err.ok, false);
  assert.match(err.error, /Unknown doc_id/);
  assert.equal(parseStoryCreatePayload({data: {story_create: {story: {}}}}).ok, false);
  assert.equal(parseStoryCreatePayload(null).ok, false);
});

test('parseStoryCreateResponseText: postGroup 首行格式与 postTimeline 整段都接受', () => {
  const firstLine = parseStoryCreateResponseText(storyBody('https://www.facebook.com/x/posts/123') + '\n{"extra":1}');
  assert.equal(firstLine.ok, true);
  assert.equal(firstLine.url, 'https://www.facebook.com/x/posts/123');
  assert.equal(parseStoryCreateResponseText('not json').ok, false);
});

test('buildComposerVariables 小组: 与插件 groupPost 的 variables 逐字一致', () => {
  const v = buildComposerVariables({
    text: 'Амин', bgId: BG, actorId: ACTOR, targetKind: 'group', groupId: GROUP,
    photoIds: ['111', '222'], sessionId: 'sess-1',
  });
  assert.equal(v.input.composer_entry_point, 'inline_composer');
  assert.equal(v.input.composer_source_surface, 'group');
  assert.equal(v.input.composer_type, 'group');
  assert.deepEqual(v.input.logging, {composer_session_id: 'sess-1'});
  assert.equal(v.input.source, 'WWW');
  assert.deepEqual(v.input.message, {text: 'Амин'});
  assert.deepEqual(v.input.inline_activities, []);
  assert.equal(v.input.explicit_place_id, '0');
  assert.equal(v.input.text_format_preset_id, BG);
  assert.equal(typeof v.input.text_format_preset_id, 'string');
  assert.deepEqual(v.input.event_share_metadata, {});
  assert.deepEqual(v.input.audience, {to_id: GROUP});
  assert.equal(v.input.actor_id, ACTOR);
  assert.equal(v.input.client_mutation_id, '2');
  assert.deepEqual(v.input.attachments, [{photo: {id: '111'}}, {photo: {id: '222'}}]);
  assert.equal(v.feedbackSource, 0);
  assert.equal(v.scale, 2);
  assert.equal(v.privacySelectorRenderLocation, 'COMET_STREAM');
  assert.equal(v.checkPhotosToReelsUpsellEligibility, false);
  assert.equal(v.useDefaultActor, false);
  for (const k of ['isFeed', 'isFundraiser', 'isFunFactPost', 'isEvent', 'isSocialLearning', 'isPageNewsFeed', 'isProfileReviews', 'isWorkSharedDraft']) assert.equal(v[k], false, k);
  assert.equal(v.canUserManageOffers, false);
  assert.equal(v.__relay_internal__pv__CometUFIShareActionMigrationrelayprovider, false);
  assert.equal(v.__relay_internal__pv__IncludeCommentWithAttachmentrelayprovider, true);
  assert.equal(v.__relay_internal__pv__StoriesArmadilloReplyEnabledrelayprovider, true);
  assert.equal(v.__relay_internal__pv__EventCometCardImage_prefetchEventImagerelayprovider, false);
});

test('buildComposerVariables 时间线: 无 composer_type, audience 为 EVERYONE; 无图不写 attachments', () => {
  const v = buildComposerVariables({text: 'Амин', bgId: BG, actorId: ACTOR, targetKind: 'page', sessionId: 'sess-2'});
  assert.equal(v.input.composer_source_surface, 'timeline');
  assert.equal('composer_type' in v.input, false);
  assert.deepEqual(v.input.audience, {privacy: {allow: [], base_state: 'EVERYONE', deny: [], tag_expansion_state: 'UNSPECIFIED'}});
  assert.equal('attachments' in v.input, false);
});

test('buildComposerVariables: 正文逐字保留 (首尾空格/换行/标点不动), bgId 全字符串, 附件去重', () => {
  const v = buildComposerVariables({
    text: '  Амин!\n第二行  ', bgId: 123456789, actorId: ACTOR, targetKind: 'page',
    photoIds: ['111', '111', '222'], sessionId: 's',
  });
  assert.equal(v.input.message.text, '  Амин!\n第二行  ');
  assert.equal(v.input.text_format_preset_id, '123456789');
  assert.deepEqual(v.input.attachments, [{photo: {id: '111'}}, {photo: {id: '222'}}]);
});

test('buildGraphqlFields / buildUploadUrl / adapterRequestHeaders: 与插件表单一致', () => {
  const vars = buildComposerVariables({text: 'x', bgId: BG, actorId: ACTOR, sessionId: 's'});
  const fields = buildGraphqlFields({token: FAKE_TOKEN, variables: vars});
  assert.equal(fields.fb_dtsg, FAKE_TOKEN);
  assert.equal(fields.fb_api_req_friendly_name, 'ComposerStoryCreateMutation');
  assert.equal(fields.doc_id, '9132198736792632');
  assert.deepEqual(JSON.parse(fields.variables), vars);
  const url = buildUploadUrl({actorId: ACTOR, token: FAKE_TOKEN});
  assert.ok(url.startsWith('https://www.facebook.com/life_event/composer/upload/?'));
  const q = new URL(url).searchParams;
  assert.equal(q.get('av'), ACTOR);
  assert.equal(q.get('__user'), ACTOR);
  assert.equal(q.get('__a'), '1');
  assert.equal(q.get('fb_dtsg'), FAKE_TOKEN);
  assert.deepEqual(adapterRequestHeaders(), {Origin: 'https://www.facebook.com'});
});

test('令牌内存缓存: 1 小时内复用、过期重取、clear 生效、只存内存', () => {
  let now = 1000000;
  const cache = createTokenCache({nowFn: () => now});
  assert.equal(cache.get('acc1'), '');
  cache.set('acc1', FAKE_TOKEN);
  assert.equal(cache.get('acc1'), FAKE_TOKEN);
  now += 3599999;
  assert.equal(cache.get('acc1'), FAKE_TOKEN);
  now += 1; // 正好 1 小时: 过期
  assert.equal(cache.get('acc1'), '');
  cache.set('acc1', FAKE_TOKEN);
  cache.clear('acc1');
  assert.equal(cache.get('acc1'), '');
  cache.set('a', 't1');
  cache.set('b', 't2');
  cache.clear();
  assert.equal(cache.size(), 0);
});

test('classifyAdapterError: 限流/编号失效/账号受限/各阶段, 一律不重试', () => {
  for (const c of [
    classifyAdapterError({stage: 'post-graphql', status: 429, bodyText: ''}),
    classifyAdapterError({stage: 'post-graphql', status: 200, bodyText: '{"errors":[{"message":"Unknown doc_id"}]}'}),
    classifyAdapterError({stage: 'fetch-token', status: 403, bodyText: ''}),
    classifyAdapterError({stage: 'fetch-token', status: 500, bodyText: ''}),
    classifyAdapterError({stage: 'upload-photos', status: 400, bodyText: ''}),
    classifyAdapterError({stage: 'verify-link'}),
    classifyAdapterError({stage: 'post-graphql', status: 200, bodyText: 'checkpoint required'}),
  ]) {
    assert.equal(c.retryable, false, JSON.stringify(c));
    assert.equal(c.needsManual, true, JSON.stringify(c));
    assert.ok(c.kind);
    assert.ok(c.message);
  }
  assert.equal(classifyAdapterError({stage: 'post-graphql', status: 429}).kind, 'rate-limited');
  assert.equal(classifyAdapterError({stage: 'post-graphql', status: 200, bodyText: 'Unknown doc_id'}).kind, 'doc-id-invalid');
  assert.equal(classifyAdapterError({stage: 'fetch-token', status: 403}).kind, 'account-restricted');
  assert.equal(classifyAdapterError({stage: 'fetch-token', status: 500}).kind, 'token-fetch-failed');
  assert.equal(classifyAdapterError({stage: 'verify-link'}).kind, 'no-story-url');
});

test('日志脱敏: formatAdapterLog 与 redactToken 绝不输出令牌值', () => {
  const line = formatAdapterLog({jobId: 'job_1', stage: 'fetch-token', ok: true, detail: 'fb_dtsg=' + FAKE_TOKEN});
  assert.ok(!line.includes(FAKE_TOKEN), line);
  assert.ok(!line.includes('0123456789'), line);
  assert.match(line, /job_1/);
  assert.match(line, /fetch-token/);
  assert.equal(redactToken('token=' + FAKE_TOKEN + ' end').includes(FAKE_TOKEN), false);
  assert.equal(redactToken('plain text without token').includes('[已脱敏]'), false);
});

test('validateAdapterInput: 空正文/坏 bgId/坏身份/坏小组/坏图片都在发请求前拦住', () => {
  const base = {text: 'Амин', bgId: BG, actorId: ACTOR, targetKind: 'page', groupId: '', imageFiles: []};
  assert.equal(validateAdapterInput(base).ok, true);
  assert.equal(validateAdapterInput({...base, text: ''}).ok, false);
  // 只有空白字符的正文不拦 (正文逐字保留, 是否有效由调用方/人工核对决定)。
  assert.equal(validateAdapterInput({...base, text: '   '}).ok, true);
  assert.equal(validateAdapterInput({...base, bgId: 'abc'}).ok, false);
  assert.equal(validateAdapterInput({...base, actorId: 'not-a-number'}).ok, false);
  assert.equal(validateAdapterInput({...base, targetKind: 'group', groupId: ''}).ok, false);
  assert.equal(validateAdapterInput({...base, targetKind: 'group', groupId: GROUP}).ok, true);
  assert.equal(validateAdapterInput({...base, imageFiles: [{filename: 'a.jpg'}]}).ok, false);
  assert.equal(validateAdapterInput({...base, imageFiles: 'nope'}).ok, false);
});

test('fetchDtsgToken: 缓存命中不发请求; 过期后重取并写缓存; 失败不写缓存', async () => {
  const cache = createTokenCache();
  cache.set('acc1', FAKE_TOKEN);
  const req = makeFakeRequest({GET: async () => fakeResponse(200, dtsgBody('OTHER')), POST: async () => fakeResponse(200, '')});
  const hit = await fetchDtsgToken(req, {cacheKey: 'acc1', tokenCache: cache});
  assert.equal(hit.ok, true);
  assert.equal(hit.token, FAKE_TOKEN);
  assert.equal(hit.fromCache, true);
  assert.equal(req.calls.length, 0);
  cache.clear('acc1');
  const fresh = await fetchDtsgToken(req, {cacheKey: 'acc1', tokenCache: cache});
  assert.equal(fresh.ok, true);
  assert.equal(fresh.token, 'OTHER');
  assert.equal(fresh.fromCache, false);
  assert.equal(cache.get('acc1'), 'OTHER');
  assert.equal(req.calls.length, 1);
  assert.equal(req.calls[0].url, DTSG_URL);
  assert.equal(req.calls[0].opts.headers.Origin, 'https://www.facebook.com');
  const badReq = makeFakeRequest({GET: async () => fakeResponse(500, 'err'), POST: async () => fakeResponse(200, '')});
  const badCache = createTokenCache();
  const bad = await fetchDtsgToken(badReq, {cacheKey: 'acc2', tokenCache: badCache});
  assert.equal(bad.ok, false);
  assert.equal(badCache.get('acc2'), '');
});

test('uploadPhoto: 表单含原图与 upload_id, 请求头带 Origin, 取 photoID', async () => {
  const req = makeFakeRequest({
    GET: async () => fakeResponse(200, ''),
    POST: async (url) => {
      assert.ok(url.startsWith(UPLOAD_URL + '?av=' + ACTOR));
      return fakeResponse(200, uploadBody('98765'));
    },
  });
  const r = await uploadPhoto(req, {
    actorId: ACTOR, token: FAKE_TOKEN,
    file: {buffer: Buffer.from([0xff, 0xd8, 0xff]), filename: 'icon.jpg', mimeType: 'image/jpeg'},
    uploadId: 'up-1',
  });
  assert.equal(r.ok, true);
  assert.equal(r.photoId, '98765');
  const call = req.calls[0];
  assert.equal(call.opts.headers.Origin, 'https://www.facebook.com');
  assert.equal(call.opts.multipart.upload_id, 'up-1');
  assert.equal(call.opts.multipart.file.name, 'icon.jpg');
  assert.equal(call.opts.multipart.file.mimeType, 'image/jpeg');
  assert.deepEqual(call.opts.multipart.file.buffer, Buffer.from([0xff, 0xd8, 0xff]));
  const bad = await uploadPhoto(makeFakeRequest({
    GET: async () => fakeResponse(200, ''),
    POST: async () => fakeResponse(200, 'for (;;);{"payload":{}}'),
  }), {actorId: ACTOR, token: FAKE_TOKEN, file: {buffer: Buffer.from([1]), filename: 'a.jpg'}, uploadId: 'up-2'});
  assert.equal(bad.ok, false);
});

test('publishColorPost 小组带图全流程: 令牌→逐张传图→发帖, 链接校验后返回真实链接', async () => {
  const uuids = ['up-1', 'up-2', 'sess-1'];
  let uuidIdx = 0;
  const req = makeFakeRequest({
    GET: async (url) => {
      assert.equal(url, DTSG_URL);
      return fakeResponse(200, dtsgBody());
    },
    POST: async (url, opts) => {
      if (url.startsWith(UPLOAD_URL)) {
        assert.equal(opts.headers.Origin, 'https://www.facebook.com');
        return fakeResponse(200, uploadBody(url.includes('av=') ? 'photo-' + (req.calls.filter(c => c.url.startsWith(UPLOAD_URL)).length) : 'x'));
      }
      assert.equal(url, GRAPHQL_URL);
      assert.equal(opts.headers.Origin, 'https://www.facebook.com');
      const fields = opts.multipart;
      assert.equal(fields.fb_dtsg, FAKE_TOKEN);
      assert.equal(fields.fb_api_req_friendly_name, 'ComposerStoryCreateMutation');
      assert.equal(fields.doc_id, '9132198736792632');
      const vars = JSON.parse(fields.variables);
      assert.equal(vars.input.message.text, 'Амин');
      assert.equal(vars.input.text_format_preset_id, BG);
      assert.equal(vars.input.composer_type, 'group');
      assert.equal(vars.input.audience.to_id, GROUP);
      assert.deepEqual(vars.input.attachments, [{photo: {id: 'photo-1'}}, {photo: {id: 'photo-2'}}]);
      return fakeResponse(200, storyBody('https://www.facebook.com/groups/777888/posts/123456789012345', '123456789012345'));
    },
  });
  const result = await publishColorPost({
    request: req, jobId: 'job_1', text: 'Амин', bgId: BG, actorId: ACTOR,
    pageId: ACTOR, targetKind: 'group', groupId: GROUP,
    imageFiles: [
      {buffer: Buffer.from([1]), filename: 'a.jpg', mimeType: 'image/jpeg'},
      {buffer: Buffer.from([2]), filename: 'b.jpg', mimeType: 'image/jpeg'},
    ],
    cacheKey: 'acc1', tokenCache: createTokenCache(),
    uuidFn: () => uuids[uuidIdx++] || newUuid(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.url, 'https://www.facebook.com/groups/777888/posts/123456789012345');
  assert.equal(result.postId, '123456789012345');
  assert.deepEqual(result.photoIds, ['photo-1', 'photo-2']);
  assert.equal(result.jobStatus, 'posted');
  assert.equal(result.retryable, false);
  // 顺序: 取令牌 1 次 → 传图 2 次 → 发帖 1 次, 传图逐张 (不是并行一批)。
  assert.equal(req.calls.length, 4);
  assert.equal(req.calls[0].method, 'GET');
  assert.ok(req.calls[1].url.startsWith(UPLOAD_URL));
  assert.ok(req.calls[2].url.startsWith(UPLOAD_URL));
  assert.equal(req.calls[3].url, GRAPHQL_URL);
});

test('publishColorPost 时间线纯文字: 无传图, 直接发帖取链接', async () => {
  const req = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async (url, opts) => {
      const vars = JSON.parse(opts.multipart.variables);
      assert.equal(vars.input.composer_source_surface, 'timeline');
      assert.equal(vars.input.audience.privacy.base_state, 'EVERYONE');
      assert.equal('attachments' in vars.input, false);
      return fakeResponse(200, storyBody('https://www.facebook.com/x/posts/999', '999'));
    },
  });
  const result = await publishColorPost({
    request: req, jobId: 'job_2', text: 'Амин', bgId: BG, actorId: ACTOR,
    pageId: ACTOR, targetKind: 'page', imageFiles: [],
    cacheKey: 'acc1', tokenCache: createTokenCache(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.url, 'https://www.facebook.com/x/posts/999');
  assert.equal(result.postId, '999');
  assert.deepEqual(result.photoIds, []);
  assert.equal(req.calls.length, 2);
});

test('publishColorPost 失败链: 取令牌失败即停 (不传图不发帖); 传图失败即停 (不发帖)', async () => {
  const tokenFailReq = makeFakeRequest({
    GET: async () => fakeResponse(403, 'checkpoint'),
    POST: async () => fakeResponse(200, '{}'),
  });
  const r1 = await publishColorPost({
    request: tokenFailReq, jobId: 'job_3', text: 'Амин', bgId: BG, actorId: ACTOR,
    pageId: ACTOR, targetKind: 'page', imageFiles: [{buffer: Buffer.from([1]), filename: 'a.jpg'}],
    cacheKey: 'acc1', tokenCache: createTokenCache(),
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.stage, 'fetch-token');
  assert.equal(r1.needsManual, true);
  assert.equal(r1.jobStatus, 'needs_review');
  assert.equal(r1.retryable, false);
  assert.equal(tokenFailReq.calls.length, 1);

  const uploadFailReq = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async (url) => {
      if (url.startsWith(UPLOAD_URL)) return fakeResponse(500, 'upload error');
      return fakeResponse(200, storyBody('https://www.facebook.com/x/posts/1'));
    },
  });
  const r2 = await publishColorPost({
    request: uploadFailReq, jobId: 'job_4', text: 'Амин', bgId: BG, actorId: ACTOR,
    pageId: ACTOR, targetKind: 'page', imageFiles: [{buffer: Buffer.from([1]), filename: 'a.jpg'}],
    cacheKey: 'acc1', tokenCache: createTokenCache(),
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.stage, 'upload-photos');
  assert.equal(r2.retryable, false);
  assert.equal(uploadFailReq.calls.filter(c => c.url === GRAPHQL_URL).length, 0);
});

test('publishColorPost 失败链: 接口报错 / 读不到链接 / 链接校验不过 → needs_review, 不重发不编造', async () => {
  const graphqlErrReq = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async () => fakeResponse(200, JSON.stringify({errors: [{message: 'Something went wrong'}]})),
  });
  const r1 = await publishColorPost({
    request: graphqlErrReq, jobId: 'job_5', text: 'Амин', bgId: BG, actorId: ACTOR,
    pageId: ACTOR, targetKind: 'page', imageFiles: [],
    cacheKey: 'acc1', tokenCache: createTokenCache(),
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.stage, 'post-graphql');
  assert.equal(r1.kind, 'graphql-error');
  assert.equal(r1.url, '');
  assert.equal(r1.retryable, false);

  const noUrlReq = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async () => fakeResponse(200, JSON.stringify({data: {story_create: {story: {}}}})),
  });
  const r2 = await publishColorPost({
    request: noUrlReq, jobId: 'job_6', text: 'Амин', bgId: BG, actorId: ACTOR,
    pageId: ACTOR, targetKind: 'page', imageFiles: [],
    cacheKey: 'acc1', tokenCache: createTokenCache(),
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.needsManual, true);

  // 响应给了链接但不在目标小组 → 校验不过, 不认作成功。
  const wrongGroupReq = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async () => fakeResponse(200, storyBody('https://www.facebook.com/groups/999/posts/123', '123')),
  });
  const r3 = await publishColorPost({
    request: wrongGroupReq, jobId: 'job_7', text: 'Амин', bgId: BG, actorId: ACTOR,
    pageId: ACTOR, targetKind: 'group', groupId: GROUP, imageFiles: [],
    cacheKey: 'acc1', tokenCache: createTokenCache(),
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.stage, 'verify-link');
  assert.equal(r3.url, '');
});

test('publishColorPost: 输入无效或无会话时不发任何请求', async () => {
  const req = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async () => fakeResponse(200, '{}'),
  });
  const bad = await publishColorPost({
    request: req, jobId: 'job_8', text: 'Амин', bgId: 'abc', actorId: ACTOR,
    pageId: ACTOR, targetKind: 'page', imageFiles: [],
    cacheKey: 'acc1', tokenCache: createTokenCache(),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.stage, 'validate-input');
  assert.equal(req.calls.length, 0);
  const noSession = await publishColorPost({
    request: null, jobId: 'job_9', text: 'Амин', bgId: BG, actorId: ACTOR,
    pageId: ACTOR, targetKind: 'page', imageFiles: [],
  });
  assert.equal(noSession.ok, false);
  assert.equal(noSession.stage, 'validate-input');
});

test('publishColorPost 限流: 429 立即停下, 不重试', async () => {
  const req = makeFakeRequest({
    GET: async () => fakeResponse(200, dtsgBody()),
    POST: async () => fakeResponse(429, 'Too Many Requests'),
  });
  const r = await publishColorPost({
    request: req, jobId: 'job_10', text: 'Амин', bgId: BG, actorId: ACTOR,
    pageId: ACTOR, targetKind: 'page', imageFiles: [],
    cacheKey: 'acc1', tokenCache: createTokenCache(),
  });
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'rate-limited');
  assert.equal(r.retryable, false);
  assert.equal(req.calls.filter(c => c.url === GRAPHQL_URL).length, 1);
});

test('color-bg-publish 扩展: 直接评估 / 直接任务 / 链接回填覆盖, 人工默认行为不变', () => {
  const direct = colorBg.assessColorBgDirectCapability({caption: 'Амин', bgId: BG, hasMedia: false, target: '@page'});
  assert.equal(direct.ok, true);
  assert.equal(direct.publishMethod, 'color-post-adapter');
  assert.equal(direct.autoPublishSupported, true);
  assert.equal(direct.requiresManual, false);
  assert.equal(direct.fallbackMethod, 'manual-plugin-assist');
  assert.equal(direct.fallbackStatus, 'awaiting_manual');
  assert.match(direct.warnings.join('\n'), /绝不重试/);
  const directBad = colorBg.assessColorBgDirectCapability({caption: 'x', bgId: 'abc'});
  assert.equal(directBad.ok, false);
  assert.equal(directBad.publishMethod, 'color-post-adapter');

  const task = colorBg.buildColorBgTask({
    jobId: 'job_d', postId: 'post_d', caption: 'Амин', bgId: BG,
    pageId: ACTOR, target: '@page', publishMethod: 'color-bg-direct',
  });
  assert.equal(task.publishMethod, 'color-bg-direct');
  assert.equal(task.status, 'armed');
  assert.equal(task.capability.publishMethod, 'color-post-adapter');
  assert.equal(task.capability.autoPublishSupported, true);
  // 默认仍是人工辅助, 不变。
  const manual = colorBg.buildColorBgTask({jobId: 'job_m', caption: 'Амин', bgId: BG, pageId: ACTOR, target: '@page'});
  assert.equal(manual.publishMethod, 'manual-plugin-assist');
  assert.equal(manual.status, 'awaiting_manual');
  assert.equal(manual.capability.autoPublishSupported, false);
  assert.equal(colorBg.COLOR_BG_PUBLISH_METHOD, 'manual-plugin-assist');
  assert.equal(colorBg.COLOR_BG_DIRECT_PUBLISH_METHOD, 'color-post-adapter');

  const row = colorBg.buildLinkBackfill({
    jobId: 'job_d', pageId: ACTOR, target: '@page', postId: 'post_d',
    link: 'https://www.facebook.com/x/posts/123',
    publishMethod: 'color-post-adapter', source: 'color-post-adapter',
  });
  assert.equal(row.publishMethod, 'color-post-adapter');
  assert.equal(row.source, 'color-post-adapter');
  const rowDefault = colorBg.buildLinkBackfill({
    jobId: 'job_m', pageId: ACTOR, target: '@page', postId: 'post_m',
    link: 'https://www.facebook.com/x/posts/123',
  });
  assert.equal(rowDefault.publishMethod, 'manual-plugin-assist');
  assert.equal(rowDefault.source, 'manual-plugin-assist');

  const notice = colorBg.capabilityNoticeText(direct);
  assert.match(notice, /直接适配自动发布/);
  assert.match(notice, /绝不重试/);
  const manualNotice = colorBg.capabilityNoticeText(colorBg.assessColorBgCapability({caption: 'Амин', bgId: BG}));
  assert.match(manualNotice, /人工插件辅助发布/);
});

test('适配器不碰文件系统、不启动浏览器: 模块源码无 fs/launch 引用', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'color-post-adapter.cjs'), 'utf8');
  assert.ok(!src.includes("require('node:fs')") && !src.includes('require("node:fs")'), '不得读文件');
  assert.ok(!src.includes('chromium.launch') && !src.includes('playwright'), '不得自己启动浏览器');
  assert.ok(!src.includes('raz1ner.com'), '不得访问插件网站');
  assert.ok(!src.includes('chrome.storage'), '令牌不得写入扩展存储');
  assert.ok(src.includes('TOKEN_TTL_MS'), '缓存过期常量应在场');
});
