'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Readable, Writable } = require('node:stream');
const { execFileSync } = require('node:child_process');
const { createLibraryService, validateCapture, validateOptions, sanitizeMarkdown } = require('../lib/library-service');
const {renderTranscript} = require('../lib/transcript-service');
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1sAAAAASUVORK5CYII=';
const engine = { available: false, command: '', argsPrefix: [], ffmpegPath: '' };
let ffmpegPath = '';
for (const python of ['.venv-media/bin/python', '.venv/bin/python']) {
  try { ffmpegPath = execFileSync(python, ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); break; } catch {}
}

async function request(service, method, pathname, payload) {
  const raw = payload === undefined ? '' : JSON.stringify(payload);
  const req = Readable.from(raw ? [Buffer.from(raw)] : []);
  req.method = method; req.headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) };
  const chunks = [];
  const res = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
  res.headersSent = false;
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; res.headersSent = true; };
  const done = new Promise((resolve, reject) => { res.on('finish', resolve); res.on('error', reject); });
  const handled = await service.handle(req, res, pathname);
  if (!handled) { res.end(); await done; return { handled }; }
  await done;
  const body = Buffer.concat(chunks);
  const data = String(res.headers?.['Content-Type'] || '').startsWith('application/json') ? JSON.parse(body.toString()) : body;
  return { status: res.statusCode, headers: res.headers, data };
}
async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'material-library-test-'));
  const service = createLibraryService({ getEngine: async () => engine, defaultDownloadDir: directory, ...options });
  t.after(async () => { await service.close(); await fs.rm(directory, { recursive: true, force: true }); });
  return { service, directory };
}
async function waitJob(service, id) {
  for (let i = 0; i < 1000; i++) {
    const { data: job } = await request(service, 'GET', `/api/library/jobs/${id}`);
    if (!['queued', 'running'].includes(job.status)) return job;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Job did not finish');
}
async function capture(service, data = {}) {
  const result = await request(service, 'POST', '/api/library/captures', { sourceUrl: 'https://example.com/story', title: '测试文章', assets: [], article: { title: '测试文章', text: '第一段。\n\n第二段。', markdown: '第一段。\n\n第二段。' }, ...data });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data.id;
}
async function startJob(service, payload) {
  const result = await request(service, 'POST', '/api/library/jobs', payload);
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return waitJob(service, result.data.id);
}

test('capture preserves real media metadata, parts and bounded inline images', () => {
  const result = validateCapture({ sourceUrl: 'https://example.com/', assets: [{ id: 'i', kind: 'image', url: PNG }, { id: 'v', kind: 'video', url: 'https://example.com/v', fps: '30000/1001', codec: 'avc1', mimeType: 'video/mp4', requiresMerge: true }, { id: 'bad', kind: 'image', url: 'data:image/png;base64,???' }], parts: [{ index: 2, title: '第二段', url: 'https://example.com/?p=2', isCurrent: true }] });
  assert.equal(result.assets.length, 2);
  assert.ok(Math.abs(result.assets[1].fps - 29.97002997) < 0.0001);
  assert.equal(result.assets[1].requiresMerge, true);
  assert.equal(result.parts[0].pageIndex, 2);
  assert.equal(result.parts[0].isCurrent, true);
  assert.equal(result.warnings.length, 1);
  assert.throws(() => validateCapture({ sourceUrl: 'http://127.0.0.1/' }), /内网/);
});

test('export options validate paths and support original audio', () => {
  assert.equal(validateOptions({ format: 'original' }).audioOnly, true);
  assert.throws(() => validateOptions({ format: 'exe' }), /格式/);
  assert.throws(() => validateOptions({ saveTarget: 'custom', directory: '../../private' }), /完整/);
  assert.throws(() => validateOptions({ exportFormat: 'pdf' }), /格式/);
});

test('transcript uses captions before any media work, preserves repetitions and never uses article text', async t => {
  let downloaded = 0, transcribed = 0;
  const {service} = await fixture(t, {downloadAsset: async () => { downloaded++; throw new Error('unexpected download'); }, transcriber: {status: async () => ({available: false}), transcribe: async () => { transcribed++; }}});
  const id = await capture(service, {transcript: {tracks: [{language: 'zh', automatic: true, entries: [{start: 0, end: 2, text: '我'}, {start: 1, end: 3, text: '我'}]}]}});
  const job = await startJob(service, {captureId: id, mode: 'transcript', options: {transcriptFormat: 'srt'}});
  assert.equal(job.status, 'done', job.error);
  assert.equal(downloaded, 0); assert.equal(transcribed, 0);
  assert.equal(job.transcript.segmentCount, 2);
  const body = await fs.readFile(job.files.find(file => file.name.endsWith('.srt')).path, 'utf8');
  assert.equal((body.match(/\n我/g) || []).length, 2);
  assert.doesNotMatch(body, /第一段|来源/);
  assert.equal(job.files.length, 2);
});

test('caption URL downloads are bounded, parsed, and omitted from public job history', async t => {
  const {service} = await fixture(t, {downloadAsset: async (url, destination, options) => {
    assert.equal(url, 'https://example.com/sub?token=secret');
    assert.equal(options.maxBytes, 20 * 1024 * 1024);
    assert.equal(options.kind, undefined);
    await fs.writeFile(destination, 'WEBVTT\n\n00:00.000 --> 00:03.000\n字幕原文\n');
  }});
  const id = await capture(service, {transcript: {tracks: [{url: 'https://example.com/sub?token=secret', format: 'vtt', language: 'zh'}]}});
  const job = await startJob(service, {captureId: id, mode: 'transcript', options: {transcribeFallback: false, transcriptTimestamps: false}});
  assert.equal(job.status, 'done', job.error);
  assert.doesNotMatch(JSON.stringify(job), /token=secret|字幕原文/);
  assert.match(await fs.readFile(job.files[0].path, 'utf8'), /字幕原文/);
});

test('original and reading copy can be exported together without changing the original', async t => {
  const {service} = await fixture(t);
  const entries = [{start: 0, end: 3, text: '原文第一句，'}, {start: 3, end: 6, text: '接着读完这一句。'}, {start: 6, end: 8, text: '重复。'}, {start: 8, end: 10, text: '重复。'}];
  const title = '很长的标题'.repeat(40);
  const id = await capture(service, {title, transcript: {tracks: [{language: 'zh', entries}]}});
  const options = {transcriptFormat: 'markdown', transcriptOriginal: true, transcriptReading: true, folderPerCapture: false};
  const job = await startJob(service, {captureId: id, mode: 'transcript', options});
  assert.equal(job.status, 'done', job.error); assert.equal(job.files.length, 2);
  const original = job.files.find(file => file.name.endsWith(' 原文.md'));
  const reading = job.files.find(file => file.name.endsWith(' 整理稿.md'));
  assert.ok(original); assert.ok(reading); assert.notEqual(original.path, reading.path);
  assert.equal(await fs.readFile(original.path, 'utf8'), renderTranscript({title, sourceUrl: 'https://example.com/story', entries, source: 'platform-subtitle', language: 'zh'}, 'markdown').text);
  assert.deepEqual(job.transcript.outputs, ['original', 'reading']);
  const second = await startJob(service, {captureId: id, mode: 'transcript', options});
  assert.equal(second.status, 'done'); assert.ok(second.files.every(file => !job.files.some(old => old.path === file.path)));
});

test('reading-only export creates just one Markdown even if an old original format is SRT', async t => {
  const {service} = await fixture(t);
  const id = await capture(service, {transcript: {tracks: [{entries: [{start: 0, end: 2, text: '这是原话。'}]}]}});
  const job = await startJob(service, {captureId: id, mode: 'transcript', options: {transcriptOriginal: false, transcriptReading: true, transcriptFormat: 'srt', transcriptTimestamps: false}});
  assert.equal(job.status, 'done', job.error); assert.equal(job.files.length, 1);
  assert.match(job.files[0].name, / 整理稿\.md$/);
  assert.match(await fs.readFile(job.files[0].path, 'utf8'), /这是原话。/);
  assert.doesNotMatch(await fs.readFile(job.files[0].path, 'utf8'), /00:00:00/);
  assert.deepEqual(job.transcript.outputs, ['reading']);
});

test('invalid document selection is rejected before a transcript job can start', async t => {
  const {service} = await fixture(t);
  const id = await capture(service);
  const result = await request(service, 'POST', '/api/library/jobs', {captureId: id, mode: 'transcript', options: {transcriptOriginal: false, transcriptReading: false}});
  assert.equal(result.status, 400); assert.match(result.data.error, /至少勾选/);
  assert.throws(() => validateOptions({transcriptOriginal: 'false'}), /勾选状态/);
  assert.equal((await request(service, 'GET', '/api/library/jobs')).data.jobs.length, 0);
});

test('missing or visibly partial captions fail without fallback; article text is never substituted', async t => {
  const {service} = await fixture(t);
  for (const transcript of [{tracks: []}, {duration: 1000, tracks: [{entries: [{start: 0, end: 800, text: '只有前一部分'}]}]}]) {
    const id = await capture(service, {transcript});
    const job = await startJob(service, {captureId: id, mode: 'transcript', options: {transcribeFallback: false}});
    assert.equal(job.status, 'failed'); assert.equal(job.files.length, 0);
    assert.match(job.error, /完整字幕/);
  }
});

test('unavailable transcription fails before spending bandwidth on audio', async t => {
  let downloads = 0;
  const {service} = await fixture(t, {downloadAsset: async () => { downloads++; }, transcriber: {status: async () => ({available: false, reason: '缺少模型'})}});
  const id = await capture(service, {assets: [{id: 'audio', kind: 'audio', url: 'https://example.com/audio.m4a'}]});
  const job = await startJob(service, {captureId: id, mode: 'transcript'});
  assert.equal(job.status, 'failed'); assert.match(job.error, /缺少模型/); assert.equal(downloads, 0);
});

test('fallback retains original audio and exports timed local speech; recognition failure retains only audio', {skip: !ffmpegPath}, async t => {
  let fail = false, calls = 0;
  const {service, directory} = await fixture(t, {getEngine: async () => ({...engine, ffmpegPath}), downloadAsset: async (_url, destination) => {
    await fs.copyFile(path.join(directory, 'fixture.wav'), destination);
    return {contentType: 'audio/wav'};
  }, transcriber: {status: async () => ({available: true}), transcribe: async ({audioPath, job}) => {
    calls++; assert.ok((await fs.stat(audioPath)).size > 0); assert.ok(audioPath.startsWith(job.directory));
    if (fail) throw new Error('识别失败');
    return {entries: [{start: 0, end: 1, text: '完整的本地原文'}], source: 'local-asr', language: 'zh'};
  }}});
  execFileSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', path.join(directory, 'fixture.wav')]);
  const id = await capture(service, {assets: [{id: 'audio', kind: 'audio', url: 'https://example.com/audio.wav', duration: 1}]});
  const job = await startJob(service, {captureId: id, mode: 'transcript'});
  assert.equal(job.status, 'done', job.error); assert.equal(calls, 1); assert.equal(job.files.length, 2);
  assert.match(await fs.readFile(job.files.find(file => file.name.endsWith('.txt')).path, 'utf8'), /未经逐句人工校对[\s\S]*\[00:00:00\] 完整的本地原文/);
  fail = true;
  const failed = await startJob(service, {captureId: id, mode: 'transcript'});
  assert.equal(failed.status, 'failed'); assert.match(failed.error, /识别失败/); assert.equal(failed.files.length, 1);
  assert.ok((await fs.stat(failed.files[0].path)).size > 0);
});

test('Markdown keeps local images in reading order and strips active HTML/remote embeds', () => {
  const input = '前文\n![图](<attachments/001-图片.png>)\n后文\n<script>alert(1)</script>\n![远程](https://tracker.test/a)\n![越界](attachments/../../private.png)\n[链接](javascript:alert(1))';
  const output = sanitizeMarkdown(input);
  assert.match(output, /前文\n!\[图\]\(attachments\/001-图片.png\)\n后文/);
  assert.doesNotMatch(output, /<script|tracker\.test|private\.png|javascript:/);
});

test('service status identifies API version and unsupported routes stay isolated', async t => {
  const { service } = await fixture(t);
  const status = await request(service, 'GET', '/api/library/status');
  assert.equal(status.data.serviceId, 'material-downloader');
  assert.equal(status.data.version, '2.0.0');
  assert.deepEqual(status.data.engine, { ytdlp: false, ffmpeg: false });
  assert.ok(status.data.formats.media.includes('original'));
  assert.equal((await request(service, 'GET', '/api/unrelated')).handled, false);
});

test('article archive saves local images inline, source metadata, attachment-safe downloads and no overwrites', async t => {
  const { service, directory } = await fixture(t);
  const id = await capture(service, { assets: [{ id: 'image', kind: 'image', url: PNG }], article: { title: '很长的标题'.repeat(40), text: '前文\n后文', markdown: `前文\n\n![原图](<${PNG}>)\n\n后文` } });
  const payload = { captureId: id, mode: 'article', options: { folderPerCapture: false, exportFormat: 'markdown' } };
  const job = await startJob(service, payload);
  assert.equal(job.status, 'done', job.error);
  assert.equal(job.files.length, 2);
  const document = job.files.find(file => file.name.endsWith('.md'));
  assert.ok(document);
  const content = await fs.readFile(document.path, 'utf8');
  assert.match(content, /source: "https:\/\/example\.com\/story"/);
  assert.match(content, /前文\n\n!\[原图\]\(attachments\/001-图片.png\)\n\n后文/);
  assert.ok(document.path.startsWith(directory + path.sep));
  const download = await request(service, 'GET', document.url);
  assert.match(download.headers['Content-Disposition'], /^attachment;/);
  assert.equal(download.headers['X-Content-Type-Options'], 'nosniff');
  const second = await startJob(service, payload);
  assert.equal(second.status, 'done', second.error);
  assert.notEqual(second.files.find(file => file.name.endsWith('.md')).path, document.path);
  assert.equal(await fs.readFile(document.path, 'utf8'), content);
});

test('MHTML snapshots preserve full archive and HTML export never runs captured scripts', async t => {
  const { service } = await fixture(t);
  const mhtml = 'MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary="snapshot"\r\n\r\n--snapshot\r\nContent-Type: text/html\r\n\r\n<html>offline</html>\r\n--snapshot--\r\n';
  const id = await capture(service, { page: { mhtml, html: '<script>fetch("http://localhost/private")</script>' }, article: { title: '<svg onload="alert(1)">', text: '正文 <script>alert(1)</script>' } });
  const archive = await startJob(service, { captureId: id, mode: 'page', options: { exportFormat: 'mhtml' } });
  assert.equal(archive.status, 'done', archive.error);
  assert.equal(await fs.readFile(archive.files[0].path, 'utf8'), mhtml);
  const html = await startJob(service, { captureId: id, mode: 'page', options: { exportFormat: 'html' } });
  assert.equal(html.status, 'done', html.error);
  const body = await fs.readFile(html.files[0].path, 'utf8');
  assert.doesNotMatch(body, /<script>|<svg|fetch\(/);
  assert.match(body, /Content-Security-Policy/);
  assert.ok(html.warnings.some(warning => warning.includes('未保留原网页布局')));
});

test('inline image selection works even with audioOnly and filename traversal cannot escape directory', async t => {
  const { service, directory } = await fixture(t);
  const id = await capture(service, { title: '../../outside', assets: [{ id: 'image', kind: 'image', url: PNG, filename: '../../evil.png' }] });
  const job = await startJob(service, { captureId: id, mode: 'media', assetIds: ['image'], options: { audioOnly: true, format: 'original' } });
  assert.equal(job.status, 'done', job.error);
  assert.equal(job.files.length, 1);
  assert.ok(job.files[0].path.startsWith(directory + path.sep));
  assert.equal((await fs.readFile(job.files[0].path)).toString('base64'), PNG.split(',')[1]);
});

test('cancellation interrupts a queued job and never labels it complete', async t => {
  let releaseEngine;
  const pendingEngine = new Promise(resolve => { releaseEngine = resolve; });
  const { service } = await fixture(t, { getEngine: () => pendingEngine });
  const id = await capture(service);
  const result = await request(service, 'POST', '/api/library/jobs', { captureId: id, mode: 'article' });
  const canceled = await request(service, 'POST', `/api/library/jobs/${result.data.id}/cancel`, {});
  assert.equal(canceled.data.status, 'canceled');
  releaseEngine(engine);
  const job = await waitJob(service, result.data.id);
  assert.equal(job.status, 'canceled');
  assert.equal(job.files.length, 0);
});

test('completed history survives restart without captured signed URLs', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'material-history-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const options = { getEngine: async () => engine, defaultDownloadDir: directory, historyPath: path.join(directory, 'state', 'history.json') };
  const service = createLibraryService(options);
  const id = await capture(service, { assets: [{ id: 'image', kind: 'image', url: PNG, thumbnail: 'https://example.com/secret?token=signed-test-token' }] });
  const job = await startJob(service, { captureId: id, mode: 'media', assetIds: ['image'] });
  await service.close();
  const history = await fs.readFile(options.historyPath, 'utf8');
  assert.doesNotMatch(history, /signed-test-token|data:image/);
  const restarted = createLibraryService(options);
  t.after(() => restarted.close());
  const previous = await request(restarted, 'GET', `/api/library/jobs/${job.id}`);
  assert.equal(previous.data.status, 'done');
  assert.equal((await request(restarted, 'GET', previous.data.files[0].url)).status, 200);
});

test('real FFmpeg merges video/audio, checks specs and extracts original audio without re-encoding', { skip: !ffmpegPath }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'material-ffmpeg-test-'));
  const videoPath = path.join(directory, 'video.mp4');
  const audioPath = path.join(directory, 'audio.m4a');
  execFileSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=1280x720:r=30:d=3', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', videoPath]);
  execFileSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'aac', audioPath]);
  const service = createLibraryService({
    getEngine: async () => ({ ...engine, ffmpegPath }), defaultDownloadDir: directory,
    downloadAsset: async (url, destination, { signal }) => {
      assert.equal(signal.aborted, false);
      const from = url.includes('/audio') ? audioPath : videoPath;
      await fs.copyFile(from, destination);
      const { size } = await fs.stat(from);
      return { bytes: size, total: size, contentType: from === audioPath ? 'audio/mp4' : 'video/mp4' };
    },
  });
  t.after(async () => { await service.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const id = await capture(service, { assets: [{ id: 'av', kind: 'video', url: 'https://example.com/video', audioUrl: 'https://example.com/audio', duration: 3, requiresMerge: true }] });
  const merged = await startJob(service, { captureId: id, mode: 'media', assetIds: ['av'] });
  assert.equal(merged.status, 'done', merged.error);
  assert.equal(merged.files[0].media.width, 1280);
  assert.equal(merged.files[0].media.height, 720);
  assert.equal(merged.files[0].media.fps, 30);
  assert.equal(merged.files[0].media.audioCodec, 'aac');
  assert.equal(merged.files[0].media.validation, 'metadata-and-edge-decode');
  const original = await startJob(service, { captureId: id, mode: 'media', assetIds: ['av'], options: { audioOnly: true, format: 'original' } });
  assert.equal(original.status, 'done', original.error);
  assert.equal(original.files[0].media.videoCodec, null);
  assert.equal(original.files[0].media.audioCodec, 'aac');
  assert.ok(original.files[0].name.endsWith('.m4a'));
  const before = execFileSync(ffmpegPath, ['-v', 'error', '-i', audioPath, '-map', '0:a:0', '-c', 'copy', '-f', 'hash', '-hash', 'sha256', '-'], { encoding: 'utf8' });
  const after = execFileSync(ffmpegPath, ['-v', 'error', '-i', original.files[0].path, '-map', '0:a:0', '-c', 'copy', '-f', 'hash', '-hash', 'sha256', '-'], { encoding: 'utf8' });
  assert.equal(before, after, 'original audio packet content must remain identical');
});

test('single media saves directly with clean title, multi-asset creates dated folder, and reveal locates saved file', async t => {
  const revealed = [];
  const { service, directory } = await fixture(t, { revealFile: async target => { revealed.push(target); } });
  const singleId = await capture(service, { title: 'AI漫剧岗面试复盘_哔哩哔哩_bilibili', assets: [{ id: 'one', kind: 'image', url: PNG }] });
  const singleJob = await startJob(service, { captureId: singleId, mode: 'media', assetIds: ['one'] });
  assert.equal(singleJob.status, 'done', singleJob.error);
  assert.equal(singleJob.files[0].name, 'AI漫剧岗面试复盘.png');
  assert.equal(path.dirname(singleJob.files[0].path), directory);

  const multiId = await capture(service, { title: '多图合集 - 小红书', assets: [{ id: 'a', kind: 'image', url: PNG }, { id: 'b', kind: 'image', url: PNG }] });
  const multiJob = await startJob(service, { captureId: multiId, mode: 'media', assetIds: ['a', 'b'] });
  assert.equal(multiJob.status, 'done', multiJob.error);
  assert.match(path.basename(path.dirname(multiJob.files[0].path)), /^\d{4}-\d{2}-\d{2} 多图合集$/);
  assert.equal(multiJob.files[0].name, '001-图片.png');
  assert.equal(multiJob.files[1].name, '002-图片.png');

  const ok = await request(service, 'POST', `/api/library/files/${singleJob.id}/${singleJob.files[0].id}/reveal`, {});
  assert.equal(ok.status, 200);
  assert.deepEqual(revealed, [singleJob.files[0].path]);
  const missing = await request(service, 'POST', `/api/library/files/${singleJob.id}/nonexistent/reveal`, {});
  assert.equal(missing.status, 404);
});

test('optional page copy can be saved alongside spoken transcript or standalone without audio work', async t => {
  let downloads = 0;
  const { service, directory } = await fixture(t, { downloadAsset: async () => { downloads++; } });
  const id = await capture(service, {
    title: 'Vol.35 和一线AI产品经理聊聊 | 小宇宙 - 听播客，上小宇宙',
    article: { title: 'Vol.35 和一线AI产品经理聊聊', byline: '灰度上线', text: '本期节目简介与时间轴。', markdown: '本期节目简介与时间轴。' },
    transcript: { tracks: [{ language: 'zh', entries: [{ start: 0, end: 3, text: '大家好欢迎收听。' }] }] },
  });

  const together = await startJob(service, { captureId: id, mode: 'transcript', options: { transcriptOriginal: false, transcriptReading: true, transcriptPageCopy: true } });
  assert.equal(together.status, 'done', together.error);
  assert.deepEqual(together.transcript.outputs, ['reading', 'page-copy']);
  assert.equal(together.files.length, 2);
  const copyFile = together.files.find(file => file.name.endsWith(' 页面文案.md'));
  assert.ok(copyFile);
  assert.match(await fs.readFile(copyFile.path, 'utf8'), /本期节目简介与时间轴。/);

  const copyOnly = await startJob(service, { captureId: id, mode: 'transcript', options: { transcriptOriginal: false, transcriptReading: false, transcriptPageCopy: true } });
  assert.equal(copyOnly.status, 'done', copyOnly.error);
  assert.equal(downloads, 0);
  assert.deepEqual(copyOnly.transcript.outputs, ['page-copy']);
  assert.equal(copyOnly.files.length, 1);
  assert.equal(path.dirname(copyOnly.files[0].path), directory);
  assert.equal(copyOnly.files[0].name, 'Vol.35 和一线AI产品经理聊聊 文案.md');
});
