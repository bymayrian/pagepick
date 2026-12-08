'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseHTML } = require('linkedom');
const { collect, extractArticle, assignedJson, mediaUrl, biliAssets, stateMedia, biliSubtitleEntries, youtubeSubtitleTracks } = require('../browser-extension/collector');

function documentOf(body) {
  const { document } = parseHTML(`<!doctype html><html><head><title>测试页面</title></head><body>${body}</body></html>`);
  Object.defineProperty(document, 'scripts', { get: () => document.querySelectorAll('script') });
  return document;
}
test('blank and unsafe media addresses cannot become page downloads', () => {
  for (const value of ['', '  ', undefined, 'javascript:alert(1)', 'file:///etc/passwd', 'https://user:pass@example.com/a']) {
    assert.equal(mediaUrl(value, 'https://example.com/article'), '');
  }
  const capture = collect(documentOf('<article><p>只有文字。</p></article>'), { sourceUrl: 'https://example.com/article', backgrounds: false });
  assert.equal(capture.assets.length, 0);
});
test('responsive images choose declared large source; form and editable contents are excluded', () => {
  const doc = documentOf('<article><picture><source srcset="/large.jpg 1600w, /medium.jpg 800w"><img src="/small.jpg" alt="示例"></picture><p>正文。</p><form><img src="/private.png"><input value="secret"></form><div contenteditable="true">私人草稿</div></article>');
  const capture = collect(doc, { sourceUrl: 'https://example.com/story', backgrounds: false });
  assert.deepEqual(capture.assets.map(a => a.url), ['https://example.com/large.jpg']);
  assert.match(capture.article.markdown, /large\.jpg/);
  assert.doesNotMatch(capture.article.text, /私人草稿|secret/);
});
test('article text retains paragraph boundaries and excludes executable markup', () => {
  const article = extractArticle(documentOf('<article><h1>标题</h1><p>第一段。</p><p>第二段。</p><script>alert(1)</script><a href="javascript:alert(2)">文本</a></article>'), 'https://example.com/', '标题');
  assert.match(article.text, /标题\n第一段。\n第二段。/);
  assert.doesNotMatch(article.markdown, /alert|javascript:/);
});
test('Bilibili quality list represents actual streams, not advertised menu labels', () => {
  const assets = biliAssets({ data: { accept_quality: [120, 80, 32], accept_description: ['4K', '1080P', '480P'], dash: { duration: 30, video: [{ id: 80, baseUrl: 'https://media.example/v1080.m4s', width: 1920, height: 1080, frameRate: '30000/1001' }], audio: [{ baseUrl: 'https://media.example/audio.m4s', bandwidth: 100 }] } } }, 'https://www.bilibili.com/video/BVexample/', 2);
  assert.equal(assets.filter(a => a.kind === 'video').length, 1);
  assert.equal(assets[0].quality, '1080P');
  assert.equal(assets[0].audioUrl, 'https://media.example/audio.m4s');
  assert.equal(assets[0].groupId, 'bilibili-p2');
});
test('platform state extraction stays within the current work', () => {
  const assets = stateMedia({ item: { aweme_id: '123', video: { play_addr: { url_list: ['https://cdn.example/current.mp4'] } } }, recommendations: [{ aweme_id: '123', video: { play_addr: { url_list: ['https://cdn.example/unrelated.mp4'] } } }], other: { aweme_id: '456', images: [{ url: 'https://cdn.example/other.jpg' }] } }, 'douyin', 'https://www.douyin.com/video/123');
  assert.deepEqual(assets.map(a => a.url), ['https://cdn.example/current.mp4']);
});
test('embedded state JSON parsing never evaluates page code', () => {
  assert.deepEqual(assignedJson('window.__playinfo__={"data":{"label":"a } b","value":undefined}};evil()', '__playinfo__'), { data: { label: 'a } b', value: null } });
  assert.equal(assignedJson('window.__playinfo__=(()=>{return 1})()', '__playinfo__'), null);
});
test('picture breakpoints choose the larger declared image even when density is equal', () => {
  const doc = documentOf('<article><picture><source media="(max-width:734px)" srcset="/small.jpg, /small-2x.jpg 2x"><source media="(min-width:1069px)" srcset="/large.jpg, /large-2x.jpg 2x"><img src="/large.jpg"></picture></article>');
  const capture = collect(doc, { sourceUrl: 'https://example.com/', backgrounds: false });
  assert.equal(capture.assets[0].url, 'https://example.com/large-2x.jpg');
  assert.match(capture.article.markdown, /large-2x\.jpg/);
});

function jsonResponse(value) {
  return {ok: true, headers: {get: () => null}, text: async () => JSON.stringify(value)};
}
function biliDocument(videoData) {
  return documentOf(`<script>window.__INITIAL_STATE__=${JSON.stringify({videoData})};</script><video></video>`);
}
test('subtitle collection is opt-in and uses only the current Bilibili part, preferring Chinese', async () => {
  const doc = biliDocument({bvid: 'BV1q3an6MEkd', pages: [{page: 1, cid: 101, duration: 10}, {page: 2, cid: 202, duration: 90}]});
  const requests = [];
  doc.defaultView.fetch = async (url, options) => {
    requests.push({url, options});
    if (new URL(url).pathname === '/x/player/wbi/v2') return jsonResponse({code: 0, data: {subtitle: {subtitles: [
      {lan: 'en', lan_doc: 'English', subtitle_url: '//aisubtitle.hdslb.com/en.json'},
      {lan: 'ai-zh', lan_doc: '中文（自动生成）', subtitle_url: '//aisubtitle.hdslb.com/zh.json'},
      {lan: 'danmaku', subtitle_url: 'https://example.com/not-subtitles.xml'},
    ]}}});
    assert.equal(url, 'https://aisubtitle.hdslb.com/zh.json');
    return jsonResponse({body: [{from: 0.25, to: 2.75, content: '第一句。'}, {from: 2.75, to: 8, content: '第二句。'}]});
  };
  const options = {sourceUrl: 'https://www.bilibili.com/video/BV1q3an6MEkd/?p=2', backgrounds: false};
  const regular = collect(doc, options);
  assert.equal(regular.then, undefined);
  assert.equal(regular.transcript, undefined);
  assert.equal(requests.length, 0);
  const result = await collect(doc, {...options, subtitles: true});
  assert.equal(requests.length, 2);
  assert.equal(new URL(requests[0].url).searchParams.get('cid'), '202');
  assert.equal(new URL(requests[0].url).searchParams.get('bvid'), 'BV1q3an6MEkd');
  assert.equal(requests[0].options.credentials, 'include');
  assert.equal(requests[1].options.credentials, 'omit');
  assert.equal(result.transcript.duration, 90);
  assert.equal(result.transcript.tracks.length, 2);
  assert.equal(result.transcript.tracks[0].automatic, true);
  assert.deepEqual(result.transcript.tracks[0].entries, [{start: 0.25, end: 2.75, text: '第一句。'}, {start: 2.75, end: 8, text: '第二句。'}]);
});
test('Bilibili SPA navigation refreshes metadata and never uses the previous video cid', async () => {
  const doc = biliDocument({bvid: 'BV1q3an6AAAA', pages: [{page: 1, cid: 111}]});
  const playinfo = doc.createElement('script');
  playinfo.textContent = 'window.__playinfo__={"data":{"dash":{"video":[{"baseUrl":"https://media.example/old-video.m4s"}],"audio":[{"baseUrl":"https://media.example/old-audio.m4s"}]}}};';
  doc.body.appendChild(playinfo);
  doc.querySelector('video').setAttribute('src', 'https://media.example/old-video.mp4');
  const requests = [];
  doc.defaultView.fetch = async url => {
    requests.push(new URL(url));
    if (requests.length === 1) return jsonResponse({code: 0, data: {bvid: 'BV1q3an6MEkd', pages: [{page: 1, cid: 222}]}});
    return jsonResponse({code: 0, data: {need_login_subtitle: true, subtitle: {subtitles: []}}});
  };
  const result = await collect(doc, {sourceUrl: 'https://www.bilibili.com/video/BV1q3an6MEkd/', backgrounds: false, subtitles: true});
  assert.equal(requests.length, 2);
  assert.equal(requests[0].pathname, '/x/web-interface/view');
  assert.equal(requests[1].searchParams.get('cid'), '222');
  assert.deepEqual(result.transcript.tracks, []);
  assert.match(result.transcript.unavailableReason, /登录/);
  assert.equal(result.transcript.videoId, 'BV1q3an6MEkd');
  assert.equal(result.transcript.pageIndex, 1);
  assert.equal(result.transcript.cid, 222);
  assert.equal(result.transcript.mediaMatchesPage, false);
  assert.deepEqual(result.assets.map(asset => asset.kind), ['page-video']);
});
test('Bilibili transcript fallback never uses another part’s audio, including ambiguous initial state', async () => {
  for (const initialPage of [1, undefined, 2]) {
    const videoData = {bvid: 'BV1q3an6MEkd', pages: [{page: 1, cid: 101}, {page: 2, cid: 202}]};
    const initial = {videoData, ...(initialPage ? {p: initialPage} : {})};
    const playinfo = {data: {dash: {video: [{baseUrl: 'https://media.example/video.m4s'}], audio: [{baseUrl: 'https://media.example/audio.m4s'}]}}};
    const doc = documentOf(`<script>window.__INITIAL_STATE__=${JSON.stringify(initial)};window.__playinfo__=${JSON.stringify(playinfo)};</script><video src="https://media.example/player.mp4"></video>`);
    doc.defaultView.fetch = async url => {
      assert.equal(new URL(url).searchParams.get('cid'), '202');
      return jsonResponse({code: 0, data: {subtitle: {subtitles: []}}});
    };
    const result = await collect(doc, {sourceUrl: 'https://www.bilibili.com/video/BV1q3an6MEkd/?p=2', backgrounds: false, subtitles: true});
    assert.equal(result.transcript.pageIndex, 2);
    assert.equal(result.transcript.cid, 202);
    assert.equal(result.transcript.mediaMatchesPage, initialPage === 2);
    assert.equal(result.assets.some(asset => ['audio', 'video'].includes(asset.kind)), initialPage === 2);
    if (initialPage !== 2) assert.deepEqual(result.assets.map(asset => asset.kind), ['page-video']);
  }
});
test('subtitle failures remain a usable media capture and do not expose request URLs', async () => {
  const doc = biliDocument({bvid: 'BV1q3an6MEkd', pages: [{page: 1, cid: 101}]});
  doc.defaultView.fetch = async () => { throw new Error('https://example.com/private?signature=secret'); };
  const result = await collect(doc, {sourceUrl: 'https://www.bilibili.com/video/BV1q3an6MEkd/', backgrounds: false, subtitles: true});
  assert.equal(result.assets.at(-1).kind, 'page-video');
  assert.deepEqual(result.transcript.tracks, []);
  assert.doesNotMatch(result.transcript.unavailableReason, /secret|https:/);
  assert.match(result.transcript.unavailableReason, /转写/);
});
test('malformed or oversized Bilibili subtitles cannot be returned as a complete transcript', () => {
  assert.equal(biliSubtitleEntries({body: [{from: -1, to: 2, content: '不完整'}]}), null);
  assert.equal(biliSubtitleEntries({body: [{from: 2, to: 1, content: '不完整'}]}), null);
  assert.equal(biliSubtitleEntries({body: [{from: 0, to: 1, content: '字'.repeat(1500001)}]}), null);
  assert.equal(biliSubtitleEntries({body: [{from: 0, to: 1, content: '首句'}, {from: 1, to: 2}]}), null);
});
test('YouTube tracks must belong to the current video and never include unrelated URL hosts', async () => {
  const state = {videoDetails: {videoId: 'video123456', lengthSeconds: '120'}, captions: {playerCaptionsTracklistRenderer: {captionTracks: [
    {baseUrl: 'https://www.youtube.com/api/timedtext?v=video123456&lang=en&xosf=1', languageCode: 'en', name: {simpleText: 'English'}},
    {baseUrl: 'https://www.youtube.com/api/timedtext?v=video123456&lang=zh-Hans', languageCode: 'zh-Hans', name: {runs: [{text: '中文'}]}, kind: 'asr'},
    {baseUrl: 'https://127.0.0.1/internal', languageCode: 'zh-Hans'},
  ]}}};
  const sourceUrl = 'https://www.youtube.com/watch?v=video123456';
  assert.deepEqual(youtubeSubtitleTracks(state, 'https://www.youtube.com/watch?v=other123456'), []);
  const tracks = youtubeSubtitleTracks(state, sourceUrl);
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0].language, 'zh-Hans');
  assert.equal(tracks[0].format, 'json3');
  assert.equal(new URL(tracks[1].url).searchParams.get('fmt'), 'json3');
  assert.equal(new URL(tracks[1].url).searchParams.has('xosf'), false);
  const doc = documentOf(`<script>var ytInitialPlayerResponse = ${JSON.stringify(state)};</script>`);
  const result = await collect(doc, {sourceUrl, subtitles: true, backgrounds: false});
  assert.deepEqual(result.transcript.tracks, tracks);
  assert.equal(result.transcript.duration, 120);
});
test('website subtitle tracks are separate from article content and reject non-network URLs', async () => {
  const doc = documentOf('<video><track kind="subtitles" src="/movie.zh.vtt" srclang="zh-CN" label="中文"><track kind="captions" src="file:///private.vtt"></video><article><p>网页简介</p></article>');
  const result = await collect(doc, {sourceUrl: 'https://example.com/movie', subtitles: true, backgrounds: false});
  assert.equal(result.transcript.tracks.length, 1);
  assert.equal(result.transcript.tracks[0].url, 'https://example.com/movie.zh.vtt');
  assert.equal(result.transcript.tracks[0].format, 'vtt');
  assert.equal(result.transcript.tracks[0].entries, undefined);
});
test('podcast pages like Xiaoyuzhou extract episode audio and duration even before play button is clicked', async () => {
  const nextData = {props: {pageProps: {episode: {title: 'Vol.35 和一线AI产品经理聊聊', duration: 4260, enclosure: {url: 'https://jt.ximalaya.com/podcast/ep35.m4a'}}}}};
  const doc = documentOf(`<meta property="og:title" content="Vol.35 和一线AI产品经理聊聊"><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script><audio></audio>`);
  const result = await collect(doc, {sourceUrl: 'https://www.xiaoyuzhoufm.com/episode/67890abc', images: false, videos: true, backgrounds: false, subtitles: true});
  const audios = result.assets.filter(item => item.kind === 'audio');
  assert.equal(audios.length, 1);
  assert.equal(audios[0].url, 'https://jt.ximalaya.com/podcast/ep35.m4a');
  assert.equal(audios[0].duration, 4260);
  assert.equal(result.transcript.duration, 4260);
});
test('X/Twitter pages upgrade photo URLs to orig, extract GIF MP4 from tweet_video_thumb, and normalize status URL', () => {
  const doc = documentOf('<img src="https://pbs.twimg.com/media/Gabcd123?format=jpg&name=medium"><img src="https://pbs.twimg.com/tweet_video_thumb/Ggif987.jpg">');
  const result = collect(doc, {sourceUrl: 'https://x.com/OfficialLoganK/status/2130088951138427261/photo/1', backgrounds: false});
  assert.equal(result.platform, 'x');
  assert.ok(result.assets.some(a => a.kind === 'image' && a.url === 'https://pbs.twimg.com/media/Gabcd123?format=jpg&name=orig'));
  assert.ok(result.assets.some(a => a.kind === 'video' && a.url === 'https://video.twimg.com/tweet_video/Ggif987.mp4'));
  assert.ok(result.assets.some(a => a.kind === 'page-video' && a.url === 'https://x.com/OfficialLoganK/status/2130088951138427261'));
});
