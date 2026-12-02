'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {discoverBrowser} = require('../src/main/browser.cjs');
const {articleScan, chooseArticle, extractMetrics, selectThumbnail} = require('../src/main/browser-selectors.cjs');
let installed;
if (process.env.MUSE_TEST_BROWSER) installed = discoverBrowser(process.env.MUSE_TEST_BROWSER);

// Local, intercepted DOM fixture only. This does not log into Facebook or prove
// compatibility with Facebook's current remote UI. No browser download occurs.
test('real Chromium DOM fixture excludes caption counts, nested comments, avatars and recommendation articles', {skip: installed ? false : 'Optional: set MUSE_TEST_BROWSER to an installed Chromium executable; no browser download is required for the build.', timeout: 30000}, async () => {
  const {chromium} = require('playwright-core');
  const browser = await chromium.launch({...installed, headless: true, timeout: 15000});
  try {
    const context = await browser.newContext();
    await context.route('**/*', route => route.fulfill({status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300"><rect width="600" height="300" fill="#4477cc"/></svg>'}));
    const page = await context.newPage();
    const target = 'https://www.facebook.com/111/posts/888/';
    await page.setContent(`<!doctype html><html><head><link rel="canonical" href="${target}"><meta property="og:image" content="https://test.fbcdn.net/avatar.jpg"></head><body>
      <div role="feed"><div role="article" style="width:600px">
        <h2><a href="https://www.facebook.com/111/">Test Page</a></h2><a href="${target}">Today</a>
        <div data-ad-preview="message"><a role="button">10000 shares</a>Caption with numbers</div>
        <button aria-label="All reactions: 12">Reactions</button><button>3 comments</button><button>4 shares</button>
        <img src="https://test.fbcdn.net/avatar.jpg" width="600" height="300" alt="profile avatar">
        <a href="https://www.facebook.com/photo.php?fbid=777"><img src="https://test.fbcdn.net/real-post.jpg" width="600" height="300"></a>
        <video poster="https://test.fbcdn.net/video.jpg" width="600" height="300"></video>
        <div role="article"><button>99 comments</button><button>50 shares</button></div>
      </div><div role="article"><h2><a href="https://www.facebook.com/222/">Other Page</a></h2><a href="https://www.facebook.com/222/posts/999/">Recommended</a><button>999 comments</button></div></div>
      <div role="status">Your post was published <a href="${target}">View post</a></div>
      <div role="alert">Somebody commented <a href="https://www.facebook.com/222/posts/999/">View</a></div>
      </body></html>`, {waitUntil: 'load'});
    const scan = await page.evaluate(articleScan);
    assert.equal(scan.articles.length, 2); assert.deepEqual(scan.confirmationLinks, [target]);
    const selected = chooseArticle(target, target, scan), metrics = extractMetrics(selected.article.labels);
    assert.deepEqual([metrics.likes, metrics.comments, metrics.shares], [12, 3, 4]);
    assert.deepEqual(selected.article.images, ['https://test.fbcdn.net/real-post.jpg', 'https://test.fbcdn.net/video.jpg']);
    assert.equal(selectThumbnail(selected.article, scan, target), 'https://test.fbcdn.net/real-post.jpg');
  } finally { await browser.close(); }
});
