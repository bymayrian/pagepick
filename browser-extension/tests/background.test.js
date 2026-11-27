'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../service-worker'), 'utf8');

function harness({allowed = true, serviceId = 'material-downloader', session = {}, nativeBehavior = 'success', nativeElapsedMs = 0, readerError = '', mhtml = 'MIME-Version: 1.0\nContent-Type: multipart/related; boundary="test"\n\n--test--'} = {}) {
  const calls = [], removed = [], timerDelays = [], tabs = new Map([[7, {id: 7, url: 'https://example.com/article', title: '正文', status: 'complete'}]]);
  let nextTab = 10, listener, ready = false, contextClick, clock = Date.now(), offscreen = false;
  class ClockDate extends Date { static now() { return clock; } }
  class FakeMessageChannel {
    constructor() {
      this.port1 = {close() {}, onmessage: null}; this.port2 = {close() {}, onmessage: null};
      this.port1.postMessage = data => queueMicrotask(() => this.port2.onmessage?.({data}));
      this.port2.postMessage = data => queueMicrotask(() => this.port1.onmessage?.({data}));
    }
  }
  const readerClient = {url: 'chrome-extension://extension-id/mhtml-reader.html', postMessage(message, ports) {
    calls.push(['blob-transfer', message.action]);
    // Structured cloning creates a DOM-context Blob, without the worker's failing read method.
    const copy = structuredClone(message.blob);
    copy.text().then(text => ports[0].postMessage(readerError ? {error: readerError} : {mhtml: text}));
  }};
  const context = vm.createContext({
    URL, AbortSignal, TextEncoder, Date: ClockDate, MessageChannel: FakeMessageChannel,
    clients: {matchAll: async () => offscreen ? [readerClient] : []},
    setTimeout: (fn, delay = 0) => { timerDelays.push(delay); return setImmediate(() => { clock += delay; fn(); }); },
    clearTimeout: clearImmediate,
    fetch: async (url, init) => {
      calls.push(['fetch', url, init]);
      let data;
      if (url.endsWith('/status')) data = {serviceId: ready ? serviceId : 'other-service'};
      else if (url.endsWith('/captures')) data = {id: 'capture-1'};
      else if (url.endsWith('/cancel')) data = {id: 'job-1', status: 'cancelled'};
      else if (init?.method === 'POST') data = {id: 'job-1', status: 'queued'};
      else data = {jobs: [{id: 'job-1', status: 'queued'}]};
      return {ok: true, json: async () => data};
    },
    chrome: {
      runtime: {id: 'extension-id', onInstalled: {addListener() {}}, onMessage: {addListener(fn) { listener = fn; }},
        getURL: path => `chrome-extension://extension-id/${path}`,
        sendNativeMessage: async (host, payload) => {
          calls.push(['native', host, payload]);
          if (nativeBehavior === 'hang') return new Promise(() => {});
          if (nativeBehavior === 'reject') throw new Error('Native host has exited.');
          clock += nativeElapsedMs;
          ready = true; return {ok: true};
        }},
      contextMenus: {onClicked: {addListener(fn) { contextClick = fn; }}, removeAll() {}, create() {}},
      storage: {session: {get: async key => ({[key]: structuredClone(session[key])}), set: async value => { Object.assign(session, structuredClone(value)); }}},
      action: {openPopup: async options => { calls.push(['popup', options]); }, setBadgeText: async () => {}, setTitle: async () => {}},
      downloads: {download: async options => { calls.push(['download', options]); if (options.url.includes('/fail.')) throw new Error('failed download'); return 1; }},
      offscreen: {createDocument: async options => { calls.push(['offscreen-create', options]); offscreen = true; }, closeDocument: async () => { calls.push(['offscreen-close']); offscreen = false; }},
      pageCapture: {saveAsMHTML: (options, callback) => {
        calls.push(['mhtml', options]);
        const blob = new Blob([mhtml]);
        blob.text = async () => { throw new Error('A requested file or directory could not be found.'); };
        callback(blob);
        calls.push(['capture-callback-ended']);
      }},
      permissions: {contains: async () => allowed},
      tabs: {
        create: async options => { calls.push(['tab', options]); const tab = {id: ++nextTab, ...options, status: 'complete'}; tabs.set(tab.id, tab); return tab; },
        get: async id => tabs.get(id),
        remove: async id => { removed.push(id); },
      },
      scripting: {executeScript: async options => {
        if (options.files) return [];
        if (options.target.tabId === 7) return [{result: {sourceUrl: 'https://example.com/article', title: '正文', assets: [{id: 'image-1', kind: 'image', url: 'https://cdn.example/image.jpg'}], warnings: []}}];
        const url = new URL(tabs.get(options.target.tabId).url);
        const part = Number(url.searchParams.get('p'));
        if (part === 2) throw new Error('fixture page unavailable');
        return [{result: {assets: [{id: 'v1', kind: 'video', pageIndex: part, url: `https://cdn.example/p${part}.mp4`}], warnings: []}}];
      }},
    },
  });
  vm.runInContext(source, context);
  const send = payload => new Promise(resolve => listener(payload, {id: 'extension-id'}, resolve));
  return {send, calls, removed, contextClick, timerDelays, now: () => clock};
}

test('native startup uses only start action and validates the library service identity', async () => {
  const app = harness();
  assert.equal((await app.send({action: 'status', start: false})).online, false);
  assert.equal((await app.send({action: 'status', start: true})).online, true);
  assert.ok(app.calls.filter(call => call[0] === 'fetch').every(call => call[1] === 'http://127.0.0.1:5179/api/library/status'));
  const native = app.calls.find(call => call[0] === 'native');
  assert.equal(native[1], 'com.meimei.material_downloader');
  assert.equal(JSON.stringify(native[2]), '{"action":"start"}');
  const unrelated = harness({serviceId: 'other-service'});
  assert.equal((await unrelated.send({action: 'status', start: true})).online, false);
});

test('an unresponsive native host releases the popup with a readable error after 20 seconds', async () => {
  const app = harness({nativeBehavior: 'hang'});
  const before = app.now();
  const result = await app.send({action: 'status', start: true});
  assert.equal(result.online, false);
  assert.match(result.error, /20 秒内未回应/);
  assert.match(result.error, /启动素材下载器\.command/);
  assert.equal(app.now() - before, 20000);
  assert.ok(app.timerDelays.includes(20000));
});

test('a 12-second native startup is allowed and native error diagnostics remain visible', async () => {
  const app = harness({nativeElapsedMs: 12000});
  const before = app.now();
  assert.equal((await app.send({action: 'status', start: true})).online, true);
  assert.equal(app.now() - before, 12000);
  const failed = await harness({nativeBehavior: 'reject'}).send({action: 'status', start: true});
  assert.match(failed.error, /Native host has exited/);
});

test('service readiness polling shares the same 20-second startup deadline', async () => {
  const app = harness({serviceId: 'unrelated-service', nativeElapsedMs: 12000});
  const before = app.now();
  const result = await app.send({action: 'status', start: true});
  assert.equal(result.online, false);
  assert.match(result.error, /20 秒内未就绪/);
  assert.equal(app.now() - before, 20000);
});

test('multi-part capture retains success, records missing parts and closes every temporary tab', async () => {
  const app = harness();
  const capture = {sourceUrl: 'https://www.bilibili.com/video/BVfixture/', title: '分段', assets: [], warnings: [], parts: [1, 2, 3].map(index => ({index, title: `P${index}`, url: `https://www.bilibili.com/video/BVfixture/?p=${index}`}))};
  assert.equal((await app.send({action: 'parts-start', capture})).started, true);
  let state;
  for (let i = 0; i < 30; i++) {
    state = await app.send({action: 'parts-status'});
    if (!state.running) break;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(state.running, false);
  assert.equal(state.done, 3);
  assert.equal(state.failures.length, 1);
  assert.equal(state.failures[0].index, 2);
  assert.equal(JSON.stringify(state.capture.assets.map(asset => asset.pageIndex)), '[1,3]');
  assert.equal(app.removed.length, 3);
  assert.match(state.capture.warnings.join('\n'), /第 2 段未采集成功/);
});

test('multi-part navigation is denied until Bilibili host permission is granted', async () => {
  const app = harness({allowed: false});
  const result = await app.send({action: 'parts-start', capture: {parts: []}});
  assert.match(result.error, /允许访问 B站/);
  assert.equal(app.removed.length, 0);
});

test('submitting a job stays in the popup flow and forwards only selected asset IDs', async () => {
  const app = harness();
  const result = await app.send({action: 'submit-job', capture: {sourceUrl: 'https://example.com/article', title: '文章', assets: [{id: 'one'}, {id: 'two'}]}, mode: 'media', assetIds: ['two'], options: {format: 'mp4'}});
  assert.equal(result.job.id, 'job-1');
  assert.equal(app.calls.filter(call => call[0] === 'tab').length, 0);
  const request = app.calls.find(call => call[0] === 'fetch' && call[1].endsWith('/jobs') && call[2]?.method === 'POST');
  assert.deepEqual(JSON.parse(request[2].body), {captureId: 'capture-1', url: 'https://example.com/article', mode: 'media', options: {format: 'mp4'}, assetIds: ['two']});
  assert.equal((await app.send({action: 'library-jobs'})).jobs.length, 1);
  assert.equal((await app.send({action: 'cancel-job', jobId: 'job-1'})).job.status, 'cancelled');
});

test('local API bridge refuses arbitrary paths and malformed cancellation IDs', async () => {
  const app = harness();
  for (const path of ['https://evil.example', '/api/settings', '/api/library/jobs/../captures', '/api/library/jobs?url=bad']) {
    assert.match((await app.send({action: 'library-request', path, method: 'GET'})).error, /不允许/);
  }
  assert.match((await app.send({action: 'cancel-job', jobId: '../capture'})).error, /编号无效/);
  assert.equal(app.calls.length, 0);
});

test('transcript bridge preserves caption capture and options without media selection', async () => {
  const app = harness();
  const capture = {sourceUrl: 'https://example.com/video', title: '视频', assets: [], transcript: {tracks: [{entries: [{start: 0, end: 1, text: '原文'}]}]}};
  const options = {transcriptFormat: 'srt', transcribeFallback: false};
  const result = await app.send({action: 'submit-job', mode: 'transcript', capture, options});
  assert.equal(result.job.id, 'job-1');
  const captured = app.calls.find(call => call[0] === 'fetch' && call[1].endsWith('/captures'));
  assert.deepEqual(JSON.parse(captured[2].body), capture);
  const submitted = app.calls.find(call => call[0] === 'fetch' && call[1].endsWith('/jobs'));
  assert.deepEqual(JSON.parse(submitted[2].body), {captureId: 'capture-1', url: capture.sourceUrl, mode: 'transcript', options});
});

test('capture and selections survive a worker restart through session storage', async () => {
  const session = {};
  const first = harness({session});
  await first.send({action: 'collect', tabId: 7});
  await first.send({action: 'capture-save', tabId: 7, selection: ['image-1'], settings: {quality: '1080'}, mode: 'media'});
  const second = harness({session});
  const restored = await second.send({action: 'capture-load', tabId: 7});
  assert.equal(restored.state.capture.title, '正文');
  assert.equal(JSON.stringify(restored.state.selection), '["image-1"]');
  assert.equal(restored.state.settings.quality, '1080');
  await second.send({action: 'capture-save', tabId: 7, capture: {sourceUrl: 'https://example.com/other', title: '旧页', assets: []}});
  assert.equal((await second.send({action: 'capture-load', tabId: 7})).state.needsRescan, true);
});

test('browser download rejects unsafe or incomplete media and continues after one submission fails', async () => {
  const app = harness();
  const result = await app.send({action: 'browser-download', title: '测试', assets: [
    {kind: 'image', url: 'https://cdn.example/good.webp?signature=123'},
    {kind: 'video', url: 'https://cdn.example/fail.mp4'},
    {kind: 'video', url: 'https://cdn.example/manifest.m3u8'},
    {kind: 'video', url: 'https://cdn.example/dash.mp4', audioUrl: 'https://cdn.example/a.m4a'},
    {kind: 'page-video', url: 'https://youtube.com/watch?v=id'},
    {kind: 'image', url: 'file:///private/file'},
    {kind: 'image', url: 'data:image/svg+xml;base64,AAAA'},
  ]});
  assert.equal(JSON.stringify(result), '{"submitted":1,"failed":1,"skipped":5}');
  const request = app.calls.find(call => call[0] === 'download')[1];
  assert.equal(request.url, 'https://cdn.example/good.webp?signature=123');
  assert.equal(request.filename, '测试_001.webp');
});

test('whole-page saving captures and submits MHTML in the worker without opening a tab', async () => {
  const app = harness();
  const result = await app.send({action: 'submit-page', tabId: 7, options: {saveTarget: 'default'}});
  assert.equal(result.job.id, 'job-1');
  assert.equal(app.calls.filter(call => call[0] === 'tab').length, 0);
  const request = app.calls.find(call => call[0] === 'fetch' && call[1].endsWith('/captures'));
  assert.match(JSON.parse(request[2].body).page.mhtml, /^MIME-Version: 1\.0/);
  assert.ok(app.calls.findIndex(call => call[0] === 'offscreen-create') < app.calls.findIndex(call => call[0] === 'mhtml'));
  assert.ok(app.calls.findIndex(call => call[0] === 'blob-transfer') < app.calls.findIndex(call => call[0] === 'capture-callback-ended'));
  assert.equal(app.calls.filter(call => call[0] === 'offscreen-close').length, 1);
});

test('a DOM-context MHTML read failure remains visible and never creates a misleading job', async () => {
  const app = harness({readerError: '读取 Chrome 网页快照失败：找不到临时文件。'});
  const result = await app.send({action: 'submit-page', tabId: 7});
  assert.match(result.error, /读取 Chrome 网页快照失败/);
  assert.equal(app.calls.filter(call => call[0] === 'fetch' && call[1].endsWith('/jobs')).length, 0);
  assert.equal(app.calls.filter(call => call[0] === 'offscreen-close').length, 1);
});

test('context-menu capture opens the extension popup without opening a workspace tab', async () => {
  const app = harness();
  await app.contextClick({menuItemId: 'shiye-open', pageUrl: 'https://example.com/article'}, {id: 7, windowId: 1, url: 'https://example.com/article'});
  assert.equal(app.calls.filter(call => call[0] === 'popup').length, 1);
  assert.equal(app.calls.filter(call => call[0] === 'tab').length, 0);
  assert.equal((await app.send({action: 'capture-load', tabId: 7})).state.capture.title, '正文');
});
