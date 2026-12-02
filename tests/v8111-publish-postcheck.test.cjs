'use strict';
// V8.1.11 A 路测试: 作者误判回归 (assessPostCheckAuthor, 纯函数, 模拟)。
// 只用假的详情页扫描 (articles + canonical), 不打开浏览器、不发帖。
// 覆盖 12 条待核查同类路径: 详情页作者确实不匹配 / 暂时读不到重试 /
// acting ID 场景, 以及 V8.1.11 的两处收紧: canonical 不再算作者证据,
// 作者兜底只扫前 3 篇。
const test = require('node:test');
const assert = require('node:assert/strict');

const {assessPostCheckAuthor, authorEvidenceOf} = require('../src/main/browser.cjs');

const PAGE_ID = '106030242480926';
const ACTING_ID = '100092016173950';
const OTHER_PAGE_ID = '61580026990078';
const LINK = 'https://www.facebook.com/106030242480926/posts/123456789012345';
const PAGE_URL = 'https://www.facebook.com/106030242480926';

const pageEntity = {id: PAGE_ID, name: 'Манастир Тумане у мом срцу', fbName: 'Манастир Тумане у мом срцу'};

function article(overrides = {}) {
  return {postLinks: [], authorLinks: [], authorNames: [], body: 'Амин', images: [], ...overrides};
}
function targetArticle(overrides = {}) {
  return article({authorLinks: [PAGE_URL], authorNames: ['Манастир Тумане у мом срцу'], ...overrides});
}
function otherArticle(overrides = {}) {
  return article({authorLinks: ['https://www.facebook.com/' + OTHER_PAGE_ID], authorNames: ['Other Page'], ...overrides});
}

// ---------- 11:06:13 重建: 不再只看 articles[0] ----------

test('模拟: 表头链接定位 —— 目标帖文在第 2 篇 (articleIndex 1), 不再只看 articles[0]', () => {
  const detail = {
    canonical: LINK,
    articles: [
      otherArticle({body: 'older post'}),
      targetArticle({postLinks: [LINK], body: 'Амин'}),
    ],
  };
  const result = assessPostCheckAuthor(detail, LINK, pageEntity);
  assert.equal(result.articleIndex, 1);
  assert.equal(result.matchedVia, 'header-permalink');
  assert.equal(result.authorOk, true);
  assert.equal(result.authorUnknown, false);
  assert.equal(result.articleConfirmed, true);
  assert.equal(result.fallbackArticle, false);
  assert.equal(result.article.body, 'Амин');
});

// ---------- 确实不匹配 vs 暂时读不到 ----------

test('模拟: 详情页作者确实不是目标专页 —— authorOk=false, authorUnknown=false (有证据, 不是读不到)', () => {
  const detail = {
    canonical: LINK,
    articles: [otherArticle({postLinks: [LINK], body: 'someone else post'})],
  };
  const result = assessPostCheckAuthor(detail, LINK, pageEntity);
  assert.equal(result.articleIndex, 0);
  assert.equal(result.matchedVia, 'header-permalink');
  assert.equal(result.authorOk, false);
  assert.equal(result.authorUnknown, false);
  assert.equal(result.evidence.hasEvidence, true);
});

test('模拟: 作者信息暂时读不到 —— authorOk=false, authorUnknown=true (应重试 3 次, 不是直接判发错身份)', () => {
  const detail = {
    canonical: LINK,
    articles: [article({postLinks: [LINK], body: 'Амин'})],
  };
  const result = assessPostCheckAuthor(detail, LINK, pageEntity);
  assert.equal(result.authorOk, false);
  assert.equal(result.authorUnknown, true);
  assert.equal(result.evidence.hasEvidence, false);
  assert.equal(result.evidence.authorLinkCount, 0);
  assert.equal(result.evidence.authorNameCount, 0);
});

test('模拟: 空扫描 —— 没有文章时 authorUnknown=true, article=null', () => {
  const result = assessPostCheckAuthor({canonical: LINK, articles: []}, LINK, pageEntity);
  assert.equal(result.authorOk, false);
  assert.equal(result.authorUnknown, true);
  assert.equal(result.article, null);
  assert.equal(result.articleIndex, -1);
});

// ---------- acting ID 场景 ----------

test('模拟: acting ID 场景 —— 作者链接是 acting ID (100092016173950) 也算目标专页', () => {
  const entity = {...pageEntity, actingId: ACTING_ID};
  const detail = {
    canonical: LINK,
    articles: [article({postLinks: [LINK], authorLinks: ['https://www.facebook.com/' + ACTING_ID]})],
  };
  const result = assessPostCheckAuthor(detail, LINK, entity);
  assert.equal(result.authorOk, true);
  assert.equal(result.authorUnknown, false);
});

test('模拟: 作者名与专页显示名一致 —— 也算匹配 (fbName 口径)', () => {
  const detail = {
    canonical: LINK,
    articles: [article({postLinks: [LINK], authorLinks: [], authorNames: ['Манастир Тумане у мом срцу']})],
  };
  const result = assessPostCheckAuthor(detail, LINK, pageEntity);
  assert.equal(result.authorOk, true);
});

// ---------- V8.1.11 收紧 (a): canonical 不再是作者证据 ----------

test('模拟: canonical 是专页主页 URL 时, 零作者证据也不能判 authorOk (V8.1.11 修复)', () => {
  const detail = {
    canonical: PAGE_URL,
    articles: [article({postLinks: [LINK], body: 'Амин'})],
  };
  const result = assessPostCheckAuthor(detail, LINK, pageEntity);
  assert.equal(result.authorOk, false);
  assert.equal(result.authorUnknown, true);
});

test('模拟: authorEvidenceOf —— canonical 有值也不算作者证据', () => {
  const evidence = authorEvidenceOf(article({}), PAGE_URL);
  assert.equal(evidence.hasCanonical, true);
  assert.equal(evidence.hasEvidence, false);
  const withAuthor = authorEvidenceOf(targetArticle({}), PAGE_URL);
  assert.equal(withAuthor.hasEvidence, true);
  assert.deepEqual(withAuthor.authorIds, [PAGE_ID]);
});

// ---------- V8.1.11 收紧 (b): 作者兜底只扫前 3 篇 ----------

test('模拟: 作者兜底只扫前 3 篇 —— 第 4 篇的同专页旧帖文不能被选中 (相关推荐陷阱)', () => {
  const detail = {
    canonical: LINK,
    articles: [
      otherArticle({body: 'new post 1'}),
      otherArticle({body: 'new post 2'}),
      otherArticle({body: 'new post 3'}),
      targetArticle({body: 'old related post by same page'}),
    ],
  };
  const result = assessPostCheckAuthor(detail, LINK, pageEntity);
  assert.equal(result.articleIndex, 0);
  assert.equal(result.matchedVia, 'first-article');
  assert.equal(result.authorOk, false);
  assert.equal(result.fallbackArticle, false);
  assert.equal(result.article.body, 'new post 1');
});

test('模拟: 作者兜底在前 3 篇内找到 —— fallbackArticle=true, articleConfirmed=false', () => {
  const detail = {
    canonical: LINK,
    articles: [
      otherArticle({body: 'new post 1'}),
      targetArticle({body: 'Амин'}),
      otherArticle({body: 'new post 3'}),
    ],
  };
  const result = assessPostCheckAuthor(detail, LINK, pageEntity);
  assert.equal(result.articleIndex, 1);
  assert.equal(result.matchedVia, 'author-match');
  assert.equal(result.authorOk, true);
  assert.equal(result.fallbackArticle, true);
  assert.equal(result.articleConfirmed, false);
  assert.equal(result.article.body, 'Амин');
});
