'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {normalizeEntries, parseSubtitle, validateTranscript, tracksFromMetadata, renderTranscript, chooseTranscriptAudio} = require('../lib/transcript-service');

test('Bilibili and YouTube captions preserve full multilingual speech at time zero', () => {
  assert.deepEqual(parseSubtitle(JSON.stringify({body: [{from: 0, to: 1.25, content: '你好，world &amp; AI'}]}), 'bilibili-json'), [{start: 0, end: 1.25, text: '你好，world & AI'}]);
  assert.deepEqual(parseSubtitle(JSON.stringify({events: [{tStartMs: 0, dDurationMs: 2000, segs: [{utf8: 'hello '}, {utf8: '世界'}]}]}), 'json3'), [{start: 0, end: 2, text: 'hello 世界'}]);
});
test('rolling caption prefixes are removed only during overlapping display times', () => {
  const entries = parseSubtitle(JSON.stringify({events: [{tStartMs: 0, dDurationMs: 3000, segs: [{utf8: '你好'}]}, {tStartMs: 2000, dDurationMs: 2000, segs: [{utf8: '你好\n朋友'}]}, {tStartMs: 5000, dDurationMs: 1000, segs: [{utf8: '朋友'}]}]}), 'json3');
  assert.deepEqual(entries.map(row => row.text), ['你好', '朋友', '朋友']);
  const repeated = [{start: 0, end: 2, text: '我'}, {start: 1, end: 3, text: '我'}];
  assert.deepEqual(normalizeEntries(normalizeEntries(repeated)), repeated);
});
test('VTT settings, cue identifiers and SRT hours round-trip without prose inside SRT', () => {
  const entries = parseSubtitle('WEBVTT\n\nNOTE ignored\ntext\n\ncue-1\n01:02:03.045 --> 01:02:05.230 align:start\n<v Speaker>hello &lt;world&gt;</v>\n');
  assert.equal(entries[0].start, 3723.045);
  assert.equal(entries[0].text, 'hello <world>');
  assert.equal(normalizeEntries(entries)[0].text, 'hello <world>');
  const rendered = renderTranscript({title: 'title', sourceUrl: 'https://example.com', entries: [{start: 0, end: 1, text: '你好'}], source: 'local-asr'}, 'srt', false);
  assert.match(rendered.text, /^1\n00:00:00,000 --> 00:00:01,000\n你好\n$/);
  assert.match(rendered.notes, /未经逐句人工校对/);
});
test('malformed, empty or oversized captions never become partial transcripts', () => {
  assert.throws(() => parseSubtitle('<html>Sign in</html>', 'vtt'), /没有/);
  assert.throws(() => normalizeEntries([{start: 0, end: NaN, text: '正文'}]), /时间戳/);
  assert.throws(() => normalizeEntries([{start: 0, end: 2, text: '字'.repeat(1500001)}]), /截断/);
  const capture = validateTranscript({tracks: [{entries: [{start: 0, end: 0, text: '失效'}]}, {url: 'http://127.0.0.1/private'}]});
  assert.equal(capture.tracks.length, 0);
});
test('Markdown exports speech literally without executable HTML or embedded resources', () => {
  const doc = renderTranscript({title: '<img src=x>', sourceUrl: 'https://example.com', entries: [{start: 0, end: 1, text: '&lt;script&gt;evil&lt;/script&gt; ![x](https://tracker.test)'}], source: 'platform-subtitle'}, 'markdown');
  assert.doesNotMatch(doc.text, /<script>|<img/);
  assert.match(doc.text, /\\!\\\[x\\\]/);
});
test('metadata selects supported subtitle formats and rejects private caption URLs', () => {
  const tracks = tracksFromMetadata({subtitles: {en: [{ext: 'vtt', url: 'https://example.com/en'}], zh: [{ext: 'json3', url: 'https://example.com/zh'}]}, automatic_captions: {zh: [{ext: 'json3', url: 'http://localhost/secret'}]}});
  assert.deepEqual(tracks.map(track => track.language), ['zh', 'en']);
});
test('audio fallback selects only the current part and rejects stale or ambiguous media', () => {
  const assets = [{kind: 'audio', pageIndex: 1, url: 'https://example.com/p1'}, {kind: 'audio', pageIndex: 2, url: 'https://example.com/p2'}];
  assert.equal(chooseTranscriptAudio({sourceUrl: 'https://www.bilibili.com/video/BV1/?p=2', assets}).url, 'https://example.com/p2');
  assert.equal(chooseTranscriptAudio({sourceUrl: 'https://example.com', assets, transcript: {mediaMatchesPage: false}}), null);
  assert.equal(chooseTranscriptAudio({sourceUrl: 'https://example.com', assets: assets.map(({pageIndex, ...asset}) => asset)}), null);
  assert.equal(chooseTranscriptAudio({sourceUrl: 'https://example.com', assets: [{kind: 'video', url: 'https://example.com/main.mp4', audioUrl: 'https://example.com/main.m4a'}, {kind: 'audio', url: 'https://example.com/background.mp3'}]}), null);
  assert.equal(chooseTranscriptAudio({sourceUrl: 'https://example.com', assets: [{kind: 'video', url: 'https://example.com/main.mp4'}, {kind: 'audio', url: 'https://example.com/background.mp3'}]}), null);
});
