'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');
const { SELECTORS } = require('../src/main/browser-selectors.cjs');
const {
  createBrowserService,
  hydrateArticleTimestampLinks,
  clickArticleTimestampToOpenDetail,
} = require('../src/main/browser.cjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('V8.1.65: version and group video fast-probe, hydration, member-activity priority, and detail verify wiring', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.65');

  assert.equal(typeof hydrateArticleTimestampLinks, 'function');
  assert.equal(typeof clickArticleTimestampToOpenDetail, 'function');

  const browserSrc = fs.readFileSync(path.join(ROOT, 'src/main/browser.cjs'), 'utf8');
  assert.ok(browserSrc.includes('(attempt >= 12 && ((Date.now() - lastProbeAt >= 20000) || attempt === 12))'), 'should probe group videos starting at ~12s every 20s even if processing banner sticks');
  assert.ok(browserSrc.includes('hydrateArticleTimestampLinks(probePage'), 'probeGroupVideoSources should hydrate lazy # timestamp links');
  assert.ok(browserSrc.includes('clickArticleTimestampToOpenDetail(probePage'), 'probeGroupVideoSources should resolve unhydrated # timestamp links on member-activity page');
  assert.ok(browserSrc.includes(':verified-detail-post'), 'probeGroupVideoSources should verify truncated feed video posts on their detail page immediately');
  assert.ok(browserSrc.includes(':verified-detail-theater'), 'probeGroupVideoSources should support Facebook video theater layout');

  // Verify group-member-activity is pushed BEFORE group-chronological inside probeGroupVideoSources
  const probeIdx = browserSrc.indexOf('async function probeGroupVideoSources(');
  const probeBody = browserSrc.slice(probeIdx, probeIdx + 2500);
  const memberIdx = probeBody.indexOf("kind: 'group-member-activity'");
  const chronoIdx = probeBody.indexOf("kind: 'group-chronological'");
  assert.ok(memberIdx > 0 && chronoIdx > memberIdx, 'group-member-activity must be probed BEFORE group-chronological');
});

test('V8.1.65: group video post with stuck processing banner, 14-char truncated caption ("... 展开"), and lazy "#" timestamp is captured immediately via member-activity detail verification', async () => {
  const dir = makeTempDir('nexora-v8165-group-vid-');
  const store = await openStore({ dataDir: dir });
  let service = null;
  try {
    const domain = createDomain(store);
    domain.saveEntity('accounts', { id: 'acc_1', name: 'Synthetic Acc', fbid: '61500000008888', status: 'verified' });
    domain.saveEntity('pages', {
      id: '900000000000501',
      actingId: '100092016100001',
      name: 'Synthetic Monastery Page',
      fbName: 'Synthetic Monastery FB',
      url: 'https://www.facebook.com/profile.php?id=100092016100001',
    });
    domain.saveEntity('groups', {
      id: '966992681200001',
      name: 'Synthetic Community Group',
      url: 'https://www.facebook.com/groups/966992681200001/',
    });
    domain.setBindings('900000000000501', ['acc_1']);
    domain.setPool('900000000000501', ['966992681200001']);

    // Disable warm-up and post-publish wait so the test runs fast and deterministically
    domain.saveSettings({
      warmUpBeforePost: false,
      preflightPageLoadWaitMs: 0,
      preflightContentWaitMs: 0,
      preflightHomeCheckWaitMs: 0,
      preflightPageCheckWaitMs: 0,
      preflightGroupCheckWaitMs: 0,
      postPublishCheckWaitMs: 0,
      postPublishDisplayCheckWaitMs: 0,
      postPublishManualViewMs: 0,
      autoCloseBrowserAfterPost: false,
    });

    const fullCaption = 'Strong prayer for peace and protection over every family watching this short video today, please share with your loved ones.';
    // Create synthetic local video file so preparePost accepts it
    const mediaDir = path.join(dir, 'media');
    fs.mkdirSync(mediaDir, { recursive: true });
    const mediaId = 'a'.repeat(64);
    const fakeVideoPath = path.join(mediaDir, mediaId + '.mp4');
    fs.writeFileSync(fakeVideoPath, Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]), Buffer.alloc(1024, 1)]));

    store.update('register synthetic video media row', s => {
      s.media.push({
        id: mediaId,
        file: mediaId + '.mp4',
        mime: 'video/mp4',
        size: 1036,
        created: new Date().toISOString(),
      });
    });

    const post = domain.saveEntity('posts', {
      foreign: fullCaption,
      drive: 'https://drive.google.com/file/d/1synthetic_group_video_123456/view',
      publishMode: 'reels',
    });
    store.update('bind synthetic video media to post', s => {
      const pRow = s.posts.find(p => p.id === post.id);
      pRow.mediaId = mediaId;
      pRow.mediaMime = 'video/mp4';
    });

    const [job] = domain.createJobs({
      entries: [{ post: post.id, page: '900000000000501', target: '966992681200001', account: 'acc_1' }],
      startAt: new Date(Date.now() - 1000).toISOString(),
      intervalMinutes: 15,
    });

    const expectedPostUrl = 'https://www.facebook.com/groups/966992681200001/posts/999888777666555/';
    let submitClicked = false;
    let probePageCreated = 0;
    let detailOpenedViaTimestampClick = false;
    const errs = [];
    const fakePages = [];

    const emptyLoc = {
      count: async () => 0,
      nth() { return this; },
      first() { return this; },
      last() { return this; },
      isVisible: async () => false,
      locator() { return emptyLoc; },
      getAttribute: async () => '',
      innerText: async () => '',
    };
    const makeLoc = (overrides = {}) => ({
      count: async () => 1,
      nth() { return this; },
      first() { return this; },
      last() { return this; },
      isVisible: async () => true,
      isEnabled: async () => true,
      click: async () => {},
      fill: async () => {},
      focus: async () => {},
      setInputFiles: async () => {},
      getAttribute: async () => '',
      innerText: async () => '',
      locator() { return emptyLoc; },
      ...overrides,
    });

    const makeFakePage = (isProbe = false) => {
      let currentUrl = 'https://www.facebook.com/';
      let composerOpen = false;
      let editorText = '';
      let uploaded = false;
      const pageObj = {
        url: () => currentUrl,
        isClosed: () => false,
        goto: async (url) => { currentUrl = url; },
        bringToFront: async () => {},
        close: async () => {},
        waitForLoadState: async () => {},
        keyboard: {
          press: async () => {},
          insertText: async (t) => { editorText = t; },
          type: async (t) => { editorText += t; },
        },
        mouse: {
          move: async () => {},
          click: async (x, y) => {
            // Clicking the lazy "#" timestamp on /groups/<id>/user/<memberId>/ navigates to the real post URL!
            if (isProbe && currentUrl.includes('/user/100092016100001') && x === 320 && y === 420) {
              detailOpenedViaTimestampClick = true;
              currentUrl = expectedPostUrl;
            }
          },
        },
        getByRole: (role, opts = {}) => {
          const nameRe = opts?.name;
          if (composerOpen && role === 'button' && nameRe && nameRe.test('发布')) {
            return makeLoc({
              click: async () => { submitClicked = true; composerOpen = false; },
            });
          }
          if (!composerOpen && role === 'button' && nameRe && nameRe.test('写点什么')) {
            return makeLoc({
              click: async () => { composerOpen = true; },
            });
          }
          return emptyLoc;
        },
        locator: (sel) => {
          const s = String(sel || '');
          if (s === 'body') return makeLoc({ innerText: async () => 'Synthetic Community Group' });
          if (s === SELECTORS.authenticated) return makeLoc();
          const dialogLoc = makeLoc({
            innerText: async () => editorText,
            evaluate: async (fn) => {
              const fnSrc = String(fn || '');
              if (fnSrc.includes('videoCount') || fnSrc.includes('imageCount') || fnSrc.includes('progressbar')) {
                return { ready: uploaded, uploading: false, imageCount: 0, videoCount: uploaded ? 1 : 0, errorText: '' };
              }
              return {
                authorLinks: ['https://www.facebook.com/profile.php?id=100092016100001'],
                authorNames: ['Synthetic Monastery FB', '公开小组'],
              };
            },
            locator: (sub) => {
              const ss = String(sub || '');
              if (ss.includes('[contenteditable="true"]')) return editorLoc;
              if (ss.includes('input[type="file"]')) {
                return makeLoc({ setInputFiles: async () => { uploaded = true; } });
              }
              return emptyLoc;
            },
            getByRole: (role, opts = {}) => {
              if (role === 'button' && opts?.name && opts.name.test('发布')) {
                return makeLoc({
                  click: async () => { submitClicked = true; composerOpen = false; },
                });
              }
              return emptyLoc;
            },
          });
          const editorLoc = makeLoc({
            innerText: async () => editorText,
            click: async () => {},
            fill: async (v) => { editorText = v; },
            evaluate: async (fn, arg) => {
              if (typeof arg === 'string') editorText = arg;
              return editorText;
            },
            locator: (sub) => String(sub || '').includes('dialog') ? dialogLoc : emptyLoc,
          });
          if (s.includes('[contenteditable="true"]')) {
            return composerOpen ? editorLoc : emptyLoc;
          }
          if (s === '[role="dialog"]' || s.startsWith('[role="dialog"]')) {
            return composerOpen ? dialogLoc : emptyLoc;
          }
          if (s.includes('input[type="file"]')) {
            return composerOpen ? makeLoc({ setInputFiles: async () => { uploaded = true; } }) : emptyLoc;
          }
          if (s.includes('创建帖子') || s.includes('写点什么') || s.includes('Write something')) {
            return !composerOpen ? makeLoc({ click: async () => { composerOpen = true; } }) : emptyLoc;
          }
          return emptyLoc;
        },
        evaluate: async (fn) => {
          const src = String(fn || '');
          // scanCreateEntry (group preflight)
          if (src.includes('entryMethods') || src.includes('CREATE_ENTRY') || src.includes('canCreatePost')) {
            return { canCreatePost: true, entryMethods: ['div-role-button'], entryChecked: ['button-role'], articleCount: 2, pendingApproval: false, groupHasPendingBanner: false };
          }
          // composer upload probe
          if (src.includes('videoCount') && src.includes('imageCount')) {
            return { ready: uploaded, uploading: false, imageCount: 0, videoCount: uploaded ? 1 : 0, errorText: '' };
          }
          // stillUploading check in probeGroupVideoSources
          if (src.includes('[role="progressbar"]') && src.includes('[contenteditable="true"]')) {
            return false;
          }
          // wait for articles on probePage
          if (src.includes('arts.length > 0')) {
            return true;
          }
          // expandSeeMoreInPage
          if (src.includes('Prikaži')) {
            return 0;
          }
          // hydrateArticleTimestampLinks (simulate Facebook keeping lazy href="#", returning 1 hovered box)
          if (src.includes('pointerover') && src.includes('postHrefRe')) {
            return isProbe && currentUrl.includes('/user/100092016100001') ? [{ x: 320, y: 420 }] : [];
          }
          // clickArticleTimestampToOpenDetail
          if (src.includes('scrollIntoView') && src.includes('articles[idx]')) {
            return isProbe && currentUrl.includes('/user/100092016100001') ? { x: 320, y: 420 } : null;
          }
          // restriction probe
          if (src.includes('composerOpen') && src.includes('alertdialog')) {
            return { text: '', composerOpen };
          }
          // inspectOpenedReelPage
          if (src.includes('textParts.join')) {
            if (currentUrl === expectedPostUrl) {
              return {
                mainLinks: ['https://www.facebook.com/profile.php?id=100092016100001'],
                mainText: 'Synthetic Monastery FB\n' + fullCaption,
              };
            }
            return { mainLinks: [], mainText: '' };
          }
          // articleScan
          if (src.includes('videoProcessingRe') || src.includes('semanticRoot')) {
            // 1) Original group main feed stays stuck showing "正在处理视频" banner and NO new post!
            if (currentUrl.includes('/groups/966992681200001') && !currentUrl.includes('/user/') && !currentUrl.includes('/posts/')) {
              return {
                canonical: '',
                hasFeed: true,
                successNotice: false,
                alertCount: 1,
                confirmationLinks: [],
                pendingApproval: false,
                videoProcessing: submitClicked,
                pendingContentLinks: [],
                articles: [
                  {
                    index: 0,
                    links: ['https://www.facebook.com/groups/966992681200001/posts/111111111111/'],
                    postLinks: ['https://www.facebook.com/groups/966992681200001/posts/111111111111/'],
                    recentPostLinks: [],
                    postLinkAges: [{ link: 'https://www.facebook.com/groups/966992681200001/posts/111111111111/', ageMinutes: 60 }],
                    hasVideo: false,
                    authorLinks: ['https://www.facebook.com/profile.php?id=999999999'],
                    authorNames: ['Other Member'],
                    body: 'Some unrelated older post',
                    images: [],
                    labels: [],
                  },
                ],
              };
            }
            // 2) Member activity page (/groups/966992681200001/user/100092016100001/) has the newly published video
            //    with ONLY a 13-char truncated caption ("Strong prayer... 展开") AND NO postLinks (lazy href="#")!
            if (currentUrl.includes('/user/100092016100001')) {
              return {
                canonical: '',
                hasFeed: true,
                successNotice: false,
                alertCount: 0,
                confirmationLinks: [],
                pendingApproval: false,
                videoProcessing: false,
                pendingContentLinks: [],
                articles: [
                  {
                    index: 0,
                    links: ['https://www.facebook.com/profile.php?id=100092016100001'],
                    postLinks: [], // Lazy "#" timestamp — not hydrated!
                    recentPostLinks: [],
                    postLinkAges: [],
                    hasVideo: true,
                    authorLinks: ['https://www.facebook.com/profile.php?id=100092016100001'],
                    authorNames: ['Synthetic Monastery FB'],
                    body: 'Strong prayer... 展开',
                    images: [],
                    labels: [],
                  },
                ],
              };
            }
            // 3) Opened detail page (/groups/966992681200001/posts/999888777666555/) has the FULL caption + author!
            if (currentUrl === expectedPostUrl) {
              return {
                canonical: expectedPostUrl,
                hasFeed: false,
                successNotice: false,
                alertCount: 0,
                confirmationLinks: [],
                pendingApproval: false,
                videoProcessing: false,
                pendingContentLinks: [],
                articles: [
                  {
                    index: 0,
                    links: [expectedPostUrl, 'https://www.facebook.com/profile.php?id=100092016100001'],
                    postLinks: [expectedPostUrl],
                    recentPostLinks: [expectedPostUrl],
                    postLinkAges: [{ link: expectedPostUrl, ageMinutes: 1 }],
                    hasVideo: true,
                    authorLinks: ['https://www.facebook.com/profile.php?id=100092016100001'],
                    authorNames: ['Synthetic Monastery FB'],
                    body: fullCaption,
                    images: [],
                    labels: [],
                  },
                ],
              };
            }
          }
          return { articles: [], hasFeed: false, confirmationLinks: [], pendingApproval: false, videoProcessing: false };
        },
      };
      fakePages.push(pageObj);
      return pageObj;
    };

    const fakeContext = {
      pages: () => fakePages,
      newPage: async () => {
        const isProbe = fakePages.length >= 1;
        if (isProbe) probePageCreated++;
        return makeFakePage(isProbe);
      },
      setDefaultTimeout: () => {},
      cookies: async () => [
        { name: 'c_user', value: '61500000008888' },
        { name: 'i_user', value: '100092016100001' },
      ],
      close: async () => {},
      on: () => {},
    };

    service = createBrowserService({
      store,
      domain,
      vault: { getAccount: async () => ({}), redact: String },
      media: { pathFor: () => fakeVideoPath, ensurePost: async () => fakeVideoPath },
      logger: { info() {}, warn() {}, error(...a) { errs.push(a.join(' ')); }, clean: String },
      dataDir: dir,
      sleep: async () => {},
      launchContext: async () => fakeContext,
    });

    const queued = service.prepare(job.id, { submit: true });
    const done = await service.waitForTask(queued.taskId);
    assert.equal(done.status, 'succeeded', `Expected publish to succeed rapidly via probe detail verify, got: ${done.status} (${done.message}) | errs=${errs.join(' ; ')}`);
    assert.ok(probePageCreated >= 1, 'Should have opened read-only probe page');
    assert.equal(detailOpenedViaTimestampClick, true, 'Should have clicked lazy "#" timestamp on member-activity page to resolve real post permalink');

    const savedJob = store.read().jobs.find(j => j.id === job.id);
    assert.equal(savedJob.status, 'posted');
    assert.equal(savedJob.link, expectedPostUrl);
  } finally {
    if (service) await service.close().catch(() => {});
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
