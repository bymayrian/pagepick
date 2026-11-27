'use strict';

const { parsePublicUrl } = require('./library-network');
const MAX_ENTRIES = 60000;
const MAX_TEXT = 1500000;

function cleanText(value) {
  return String(value ?? '').replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot|apos|nbsp);/g, entity => ({'&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' '}[entity]))
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (whole, code) => { const n = code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : Number(code); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole; })
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').replace(/\r/g, '').trim();
}
function normalizeEntries(raw) {
  if (!Array.isArray(raw) || !raw.length) throw new Error('字幕中没有可保存的口播内容。');
  if (raw.length > MAX_ENTRIES) throw new Error('字幕条目过多，未导出截断文稿。');
  let size = 0;
  const entries = [];
  for (const row of raw) {
    const start = Number(row?.start), end = Number(row?.end), text = String(row?.text ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').replace(/\r/g, '').trim();
    if (!text) continue;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) throw new Error('字幕时间戳无效，无法确认完整文稿。');
    size += text.length;
    if (size > MAX_TEXT) throw new Error('字幕正文过大，未导出截断文稿。');
    entries.push({start, end, text});
  }
  entries.sort((a, b) => a.start - b.start || a.end - b.end);
  if (!entries.length) throw new Error('字幕中没有可保存的口播内容。');
  return entries;
}
function removeRollingPrefixes(entries) {
  // Rolling captions repeat the previous line while it remains on screen.
  // Only remove a shared prefix when cue time ranges overlap; repeated speech
  // at a later time is kept verbatim.
  const result = [];
  let previous;
  for (const entry of entries) {
    const original = {...entry};
    if (previous && entry.start < previous.end && entry.text.startsWith(previous.text)) {
      entry.text = entry.text.slice(previous.text.length).trim();
      if (!entry.text) { if (result.length) result[result.length - 1].end = Math.max(result[result.length - 1].end, entry.end); previous = original; continue; }
    }
    result.push(entry); previous = original;
  }
  return result;
}
function seconds(value) {
  const pieces = value.replace(',', '.').split(':').map(Number);
  if (pieces.length < 2 || pieces.length > 3 || pieces.some(n => !Number.isFinite(n) || n < 0)) return NaN;
  return pieces.reduce((sum, n) => sum * 60 + n, 0);
}
function parseSubtitle(body, format = '') {
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
  if (Buffer.byteLength(text) > 20 * 1024 * 1024) throw new Error('字幕文件过大，未导出截断文稿。');
  if (/json/.test(format) || /^\s*[{[]/.test(text)) {
    const data = JSON.parse(text);
    if (Array.isArray(data.body)) return normalizeEntries(data.body.map(row => ({start: row.from, end: row.to, text: cleanText(row.content)})));
    if (Array.isArray(data.events)) return removeRollingPrefixes(normalizeEntries(data.events.filter(row => row.segs?.some(seg => String(seg.utf8 || '').trim())).map(row => ({
      start: Number(row.tStartMs) / 1000, end: (Number(row.tStartMs) + Number(row.dDurationMs)) / 1000,
      text: cleanText(row.segs.map(seg => seg.utf8 || '').join('')),
    }))));
    throw new Error('未识别此字幕 JSON 格式。');
  }
  const entries = [];
  for (const block of text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n\s*\n/)) {
    const lines = block.split('\n');
    if (/^(NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0])) continue;
    const i = lines.findIndex(line => line.includes('-->'));
    if (i < 0) continue;
    const match = lines[i].match(/^\s*([\d:.,]+)\s+-->\s+([\d:.,]+)(?:\s|$)/);
    if (!match) throw new Error('字幕时间戳无法读取。');
    entries.push({start: seconds(match[1]), end: seconds(match[2]), text: cleanText(lines.slice(i + 1).join('\n'))});
  }
  return normalizeEntries(entries);
}
function validateTranscript(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {tracks: []};
  const tracks = [];
  for (const row of (Array.isArray(raw.tracks) ? raw.tracks : []).slice(0, 32)) {
    if (!row || typeof row !== 'object') continue;
    const item = {id: String(row.id || tracks.length).slice(0, 160), language: String(row.language || 'und').slice(0, 40), label: String(row.label || '').slice(0, 200), automatic: row.automatic === true, format: String(row.format || '').slice(0, 40)};
    if (row.url) { try { item.url = parsePublicUrl(row.url).href; } catch {} }
    if (row.entries !== undefined) { try { item.entries = normalizeEntries(row.entries); } catch { /* Reject the entire bad track; a valid URL can still be retried. */ } }
    if (item.entries || item.url) tracks.push(item);
  }
  const duration = Number(raw.duration);
  return {tracks, ...(Number.isFinite(duration) && duration > 0 ? {duration} : {}), mediaMatchesPage: raw.mediaMatchesPage !== false, unavailableReason: typeof raw.unavailableReason === 'string' ? raw.unavailableReason.slice(0, 500) : ''};
}
function rankTrack(track) {
  const lang = String(track.language || '').replace(/^ai-/, '');
  return (/^(zh|cmn|yue)/i.test(lang) ? 0 : /-orig$/.test(lang) ? 10 : /^en/i.test(lang) ? 20 : 30) + (track.automatic ? 2 : 0);
}
function orderTracks(tracks) { return [...tracks].sort((a, b) => rankTrack(a) - rankTrack(b)); }
function tracksFromMetadata(info) {
  if (!info || typeof info !== 'object' || info._type === 'playlist') return [];
  const tracks = [];
  for (const [key, automatic] of [['subtitles', false], ['automatic_captions', true]]) {
    for (const [language, formats] of Object.entries(info[key] || {})) {
      if (!Array.isArray(formats)) continue;
      // Prefer the source JSON; it preserves text and timing without VTT styling.
      for (const format of ['json3', 'srt', 'vtt', 'json']) {
        const row = formats.find(item => item.ext === format && item.url);
        if (row) { tracks.push({id: `${key}-${language}`, language, label: row.name || language, automatic, format, url: row.url}); break; }
      }
    }
  }
  return validateTranscript({tracks: orderTracks(tracks).slice(0, 12)}).tracks;
}
function timecode(time, srt = false) {
  const milliseconds = Math.round(Math.max(0, time) * 1000);
  const hours = Math.floor(milliseconds / 3600000), minutes = Math.floor(milliseconds / 60000) % 60, seconds = Math.floor(milliseconds / 1000) % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}${srt ? ',' + String(milliseconds % 1000).padStart(3, '0') : ''}`;
}
function markdownLiteral(value) { return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/([\\`*_[\]#!|])/g, '\\$1'); }
function renderTranscript({title, sourceUrl, entries, source, language}, format, timestamps = true) {
  const checked = normalizeEntries(entries);
  const provenance = source === 'local-asr' ? '本地机器转写，未经逐句人工校对。' : source === 'automatic-subtitle' ? '平台自动字幕，未经逐句人工校对。' : '平台字幕，按提供的原文保存，未经逐句人工校对。';
  const metadata = `${title}\n来源：${sourceUrl}\n文稿来源：${provenance}\n${language ? `语言：${language}\n` : ''}`;
  if (format === 'srt') return {extension: '.srt', text: checked.map((row, i) => `${i + 1}\n${timecode(row.start, true)} --> ${timecode(row.end, true)}\n${row.text}`).join('\n\n') + '\n', notes: metadata};
  const body = checked.map(row => `${timestamps ? `[${timecode(row.start)}] ` : ''}${format === 'markdown' ? markdownLiteral(row.text) : row.text}`).join(format === 'markdown' ? '\n\n' : '\n');
  if (format === 'markdown') return {extension: '.md', text: `# ${markdownLiteral(title.replace(/\n/g, ' '))}\n\n来源：<${sourceUrl.replace(/</g, '%3C').replace(/>/g, '%3E')}>\n\n${provenance}\n\n${body}\n`};
  return {extension: '.txt', text: `${metadata}\n${body}\n`};
}
function chooseTranscriptAudio(capture) {
  if (capture.transcript?.mediaMatchesPage === false) return null;
  const page = Math.max(1, Number(new URL(capture.sourceUrl).searchParams.get('p')) || 1);
  const assets = capture.assets.filter(asset => (!asset.pageIndex || asset.pageIndex === page) && ['audio', 'video'].includes(asset.kind));
  const candidates = assets.filter(asset => asset.kind === 'audio' || asset.audioUrl || !asset.requiresMerge);
  const urls = new Map(candidates.map(asset => [asset.audioUrl || asset.url, asset]));
  // Never concatenate unrelated media from a feed or arbitrary website.
  return urls.size === 1 ? [...urls.values()][0] : null;
}
module.exports = {normalizeEntries, parseSubtitle, validateTranscript, orderTracks, tracksFromMetadata, renderTranscript, chooseTranscriptAudio};
