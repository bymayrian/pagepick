'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {buildReadingParagraphs, renderReadingTranscript} = require('../lib/transcript-reading');

const stripSpace = text => text.replace(/\s/gu, '');
const cue = (text, start = 0, end = start + 3) => ({text, start, end});
const input = entries => ({title: '测试文稿', sourceUrl: 'https://example.com/video', entries, source: 'automatic-subtitle', language: 'zh'});
// Read the literal values of escaped Markdown text, without stripping source
// punctuation or interpreting it as formatting. Entity decoding is one pass.
const readLiteral = text => text.replace(/\\([!-/:-@\[-`{-~])/g, '$1').replace(/&(amp|lt|gt);/g, (_, entity) => ({amp: '&', lt: '<', gt: '>'}[entity]));
const renderedBody = result => result.text.split('已通过全文一致性校验。\n\n')[1].trim();

test('merges fragmented captions while retaining repetitions and input order', () => {
  const entries = [
    cue('虽然我们上期其实也聊到一些，', 192, 194),
    cue('但是感觉整个国庆期间就发酵了，\n而且不止一款产品。', 195, 199),
    cue('OpenAI 的 DevDay 发布了 Dots，', 200, 203),
    cue('还有 Instinct。', 204, 205),
    cue('Instinct。', 206, 207),
    cue('它的创始人应该做了个播客，然后也是火了。', 208, 211),
  ];
  const copy = structuredClone(entries);
  const paragraphs = buildReadingParagraphs(entries);
  assert.equal(paragraphs.length, 1);
  assert.equal((paragraphs[0].text.match(/Instinct。/g) || []).length, 2);
  assert.equal(stripSpace(paragraphs[0].text), stripSpace(entries.map(row => row.text).join('')));
  assert.deepEqual(entries, copy, 'does not mutate original cues');
  assert.equal(buildReadingParagraphs([cue('先说的。', 10, 11), cue('后说的。', 0, 1)])[0].text, '先说的。后说的。', 'does not sort or drop input');
});

test('preserves natural English word spacing across cue and layout breaks', () => {
  const paragraphs = buildReadingParagraphs([
    cue('Personal\nAgent helps'), cue('you write.', 3, 6),
    cue('Next Token\nWeekly 支持 AI\n产品。', 6, 9), cue('中文\n断行合并。', 9, 12),
  ]);
  assert.equal(paragraphs[0].text, 'Personal Agent helps you write. Next Token Weekly 支持 AI 产品。中文断行合并。');
});

test('exports literal Markdown, HTML, entities and emoji without altering their text', () => {
  const source = '1. 标题\n> 引用 **不是粗体** [链接](https://example.com) ![[附件]] <script>alert(1)</script> &amp; &#65; $x$ `code` \\ 😀👨‍👩‍👧‍👦 é';
  const result = renderReadingTranscript(input([cue(source)]), false);
  const body = renderedBody(result);
  assert.equal(result.extension, '.md');
  assert.equal(result.integrity, 'verbatim-whitespace-only');
  assert.equal(stripSpace(readLiteral(body)), stripSpace(source));
  assert.equal(body.includes('<script>'), false);
  assert.equal(body.includes('![[附件]]'), false);
  assert.equal(body.includes('[链接]('), false);
  assert.equal(body.startsWith('1.'), false);
  assert.match(body, /&amp;amp/);
  assert.match(body, /😀👨‍👩‍👧‍👦/u);
});

test('long transcripts retain every character with readable paragraphs and sparse timestamps', () => {
  const entries = Array.from({length: 1800}, (_, i) => cue(`第${i}条，我我重复一下，这是 Personal Agent 的完整原话，不能删去。`, i * 4, i * 4 + 3.5));
  const paragraphs = buildReadingParagraphs(entries);
  assert.equal(stripSpace(paragraphs.map(row => row.text).join('')), stripSpace(entries.map(row => row.text).join('')));
  assert.ok(paragraphs.length < entries.length / 3);
  assert.ok(paragraphs.slice(0, -1).every(row => Array.from(row.text).length >= 140 && Array.from(row.text).length <= 340));
  const result = renderReadingTranscript(input(entries));
  const timestamps = [...result.text.matchAll(/^\*\d{2}:\d{2}:\d{2}\*$/gm)];
  assert.equal(timestamps.length, paragraphs.length);
  assert.match(result.text, /\*00:00:00\*/);
  assert.equal(result.text.includes('## '), false);
  const noTimestamps = renderReadingTranscript(input(entries), false);
  assert.equal(/^\*\d{2}:\d{2}:\d{2}\*$/m.test(noTimestamps.text), false);
  assert.equal(stripSpace(readLiteral(renderedBody(noTimestamps))), stripSpace(entries.map(row => row.text).join('')));
});

test('uses sentence endings and substantial pauses without guessing speakers or topics', () => {
  const entries = [
    cue('这是前一段的内容。'.repeat(8), 0, 10),
    cue('新的一段仍然只保留原话。', 20, 24),
    cue('嗯，嗯。', 24, 26),
  ];
  const paragraphs = buildReadingParagraphs(entries);
  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[1].start, 20);
  assert.equal(paragraphs[1].text, '新的一段仍然只保留原话。嗯，嗯。');
});

test('rejects malformed or empty input rather than claiming a complete reading copy', () => {
  for (const entries of [[], null, [cue('')], [cue('内容', -1, 1)], [{text: '内容', start: 0, end: NaN}], [{text: '内容', start: 3, end: 2}]]) {
    assert.throws(() => buildReadingParagraphs(entries), /原文/);
  }
  assert.match(renderReadingTranscript({...input([cue('完整原话。')]), source: 'local-asr'}, false).text, /本地机器转写，未经逐句人工校对/);
});
