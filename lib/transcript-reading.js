'use strict';

// Reading copies change whitespace and paragraph boundaries only. They never
// rewrite, reorder, deduplicate, or infer speakers from the transcript.
const SENTENCE_END = /[。！？!?…](?:[”’」』）》）"']*)$|[.](?:[”’」』）》）"']*)$/u;
const WORD_EDGE = /[\p{Script=Latin}\p{Number}\p{Mark}]/u;
const CJK_EDGE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function withoutWhitespace(text) { return text.replace(/\s/gu, ''); }

function joinText(left, right) {
  if (!left) return right;
  if (!right) return left;
  const last = Array.from(left).at(-1), first = Array.from(right)[0];
  // Keep English words apart, including across a subtitle line/cue boundary.
  // Chinese subtitle layout breaks do not introduce a space between characters.
  const needsSpace = (WORD_EDGE.test(last) && (WORD_EDGE.test(first) || CJK_EDGE.test(first)))
    || (CJK_EDGE.test(last) && WORD_EDGE.test(first))
    || (/[.!?,;:]/u.test(last) && WORD_EDGE.test(first));
  return left + (needsSpace ? ' ' : '') + right;
}

function flattenCue(text) {
  return text.split(/\r\n?|\n/u).map(line => line.trim()).filter(Boolean).reduce(joinText, '');
}

function buildReadingParagraphs(entries) {
  if (!Array.isArray(entries) || !entries.length) throw new Error('原文为空，无法生成整理稿。');
  const paragraphs = [];
  let current = null, previous = null, original = '';
  const flush = () => { if (current) { paragraphs.push(current); current = null; } };
  for (const entry of entries) {
    if (!entry || typeof entry.text !== 'string' || !entry.text.trim()
      || !Number.isFinite(entry.start) || !Number.isFinite(entry.end)
      || entry.start < 0 || entry.end <= entry.start) {
      throw new Error('原文条目无效，无法确认整理稿完整性。');
    }
    original += entry.text;
    const text = flattenCue(entry.text);
    // A substantial silence can end a paragraph before its usual size. Never
    // split tiny utterances repeatedly simply because each cue is one sentence.
    if (current && previous && entry.start - previous.end >= 5
      && Array.from(current.text).length >= 60) flush();
    if (!current) current = {start: entry.start, end: entry.end, text};
    else {
      current.text = joinText(current.text, text);
      current.end = Math.max(current.end, entry.end);
    }
    const length = Array.from(current.text).length;
    const duration = current.end - current.start;
    // Soft limits are evaluated at original cue boundaries: no fabricated cue
    // times and no slicing a single caption in the middle of a word.
    if ((SENTENCE_END.test(current.text) && (length >= 140 || duration >= 45))
      || length >= 300 || (duration >= 80 && length >= 80)) flush();
    previous = entry;
  }
  flush();
  const before = withoutWhitespace(original);
  const after = withoutWhitespace(paragraphs.map(row => row.text).join(''));
  if (before !== after) throw new Error('整理稿全文校验失败：正文与原文不一致，已停止导出。');
  return paragraphs;
}

function markdownLiteral(value) {
  // All ASCII punctuation is escapable in CommonMark. Escape before rendering
  // to preserve literal headings, lists, links, HTML, Obsidian embeds and math.
  return String(value).replace(/[!-/:-@\[-`{-~]/g, character => {
    if (character === '&') return '&amp;';
    if (character === '<') return '&lt;';
    if (character === '>') return '&gt;';
    return '\\' + character;
  });
}

function timecode(time) {
  const seconds = Math.floor(Math.max(0, time));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
}

function renderReadingTranscript({title, sourceUrl, entries, source, language}, timestamps = true) {
  const paragraphs = buildReadingParagraphs(entries);
  const provenance = source === 'local-asr' ? '本地机器转写，未经逐句人工校对。'
    : source === 'automatic-subtitle' ? '平台自动字幕，未经逐句人工校对。'
      : '平台字幕，按提供的原文保存，未经逐句人工校对。';
  const safeUrl = String(sourceUrl || '').replace(/[<>\r\n\s]/g, character => encodeURIComponent(character));
  const header = `# ${markdownLiteral(String(title || '文稿').replace(/\s+/gu, ' '))} · 整理稿\n\n`
    + `来源：<${safeUrl}>\n\n${provenance}\n\n`
    + (language ? `语言：${markdownLiteral(String(language).replace(/\s+/gu, ' '))}\n\n` : '')
    + '仅调整断行和分段；原文字词、顺序及重复表达均保留，已通过全文一致性校验。\n\n';
  const body = paragraphs.map(row => `${timestamps ? `*${timecode(row.start)}*\n\n` : ''}${markdownLiteral(row.text)}`).join('\n\n');
  return {extension: '.md', text: header + body + '\n', paragraphCount: paragraphs.length, integrity: 'verbatim-whitespace-only'};
}

module.exports = {buildReadingParagraphs, renderReadingTranscript};
