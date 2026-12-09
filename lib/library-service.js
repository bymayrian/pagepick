'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { parsePublicUrl, detectSystemProxy, resolvePublic, downloadPublic, createPublicProxy } = require('./library-network');
const { validateTranscript, normalizeEntries, parseSubtitle, orderTracks, tracksFromMetadata, renderTranscript, chooseTranscriptAudio } = require('./transcript-service');
const { getLocalTranscriberStatus, transcribeLocal } = require('./local-transcriber');
const { renderReadingTranscript } = require('./transcript-reading');

const CAPTURE_LIMIT = 40 * 1024 * 1024;
const MAX_CAPTURES = 12;
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.svg', '.heic', '.bmp', '.tif', '.tiff', '.ico']);
const MEDIA_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.opus', '.mka', '.ts']);
const MIME_EXTENSIONS = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/avif': '.avif', 'image/svg+xml': '.svg', 'image/heic': '.heic', 'image/bmp': '.bmp', 'image/tiff': '.tiff', 'image/x-icon': '.ico', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/webm': '.webm', 'audio/ogg': '.ogg', 'audio/flac': '.flac', 'audio/wav': '.wav', 'audio/aac': '.aac' };

function cleanSiteTitle(value) {
  const raw = String(value || '').normalize('NFC').trim();
  const stripped = raw
    .replace(/(?:[\s_\-—｜|·]+(?:小宇宙(?:\s*[-—]\s*听播客[，,]上小宇宙)?|哔哩哔哩[\s_]*bilibili|bilibili|哔哩哔哩|YouTube|小红书|抖音|知乎|少数派|微信公众号))+$/gi, '')
    .trim();
  return stripped || raw;
}
function safeFilename(value, fallback = '网页素材') {
  let name = cleanSiteTitle(value).replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, ' ').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 100);
  while (Buffer.byteLength(name) > 160) name = Array.from(name).slice(0, -1).join('');
  return name.replace(/[.\s_\-—｜|]+$/g, '') || fallback;
}
function plain(value, maximum = 2000) { return typeof value === 'string' ? value.slice(0, maximum) : ''; }
function parseDataImage(value) {
  if (typeof value !== 'string' || value.length > 14 * 1024 * 1024) throw new Error('内嵌图片超过 10 MiB 限制。');
  const match = value.match(/^data:(image\/(?:png|jpeg|gif|webp|avif|svg\+xml));base64,([A-Za-z0-9+/=\r\n]+)$/);
  if (!match) throw new Error('此内嵌图片格式暂不支持。');
  const encoded = match[2].replace(/[\r\n]/g, '');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new Error('内嵌图片编码无效。');
  const buffer = Buffer.from(encoded, 'base64');
  if (!buffer.length || buffer.length > 10 * 1024 * 1024) throw new Error('内嵌图片为空或超过 10 MiB 限制。');
  return { buffer, contentType: match[1] };
}
function positive(value) { const parts = typeof value === 'string' ? value.split('/') : []; const n = parts.length === 2 ? Number(parts[0]) / Number(parts[1]) : Number(value); return Number.isFinite(n) && n > 0 ? n : undefined; }
function escapeHtml(value) { return String(value || '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char])); }
function cleanError(error) {
  return String(error?.message || error || '任务失败。').replace(/https?:\/\/[^\s<>"']+/g, '[网站链接]').replace(/\x1b\[[0-9;]*m/g, '').slice(-1600);
}
function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}
async function readJson(req, limit = 1024 * 1024) {
  if (Number(req.headers['content-length']) > limit) { const error = new Error('提交内容过大。'); error.status = 413; throw error; }
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) { const error = new Error('提交内容过大。'); error.status = 413; throw error; }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw new Error('提交内容不是有效的 JSON。'); }
}
function validateCapture(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('网页内容格式不正确。');
  const sourceUrl = parsePublicUrl(input.sourceUrl).href;
  const warnings = (Array.isArray(input.warnings) ? input.warnings : []).slice(0, 30).map(item => plain(item, 500)).filter(Boolean);
  const ids = new Set();
  const assets = [];
  for (const raw of (Array.isArray(input.assets) ? input.assets : []).slice(0, 1500)) {
    if (!raw || !['image', 'video', 'audio', 'page-video'].includes(raw.kind)) continue;
    let url;
    try {
      if (raw.kind === 'image' && String(raw.url).startsWith('data:')) { parseDataImage(raw.url); url = raw.url; }
      else url = parsePublicUrl(raw.url).href;
    } catch (error) {
      if (String(raw.url).startsWith('data:')) warnings.push(cleanError(error));
      continue;
    }
    let id = plain(raw.id, 160) || crypto.randomUUID();
    if (ids.has(id)) id = crypto.randomUUID();
    ids.add(id);
    const asset = { id, kind: raw.kind, url };
    if (raw.requiresMerge === true) asset.requiresMerge = true;
    for (const field of ['filename', 'quality', 'groupId', 'codec', 'mimeType', 'extension', 'label']) {
      if (typeof raw[field] === 'string') asset[field] = plain(raw[field], 400);
    }
    for (const field of ['width', 'height', 'fps', 'duration', 'pageIndex']) {
      if (positive(raw[field])) asset[field] = positive(raw[field]);
    }
    if (raw.audioUrl) { try { asset.audioUrl = parsePublicUrl(raw.audioUrl).href; } catch {} }
    if (raw.thumbnail) { try {
      if (String(raw.thumbnail).startsWith('data:')) { parseDataImage(raw.thumbnail); asset.thumbnail = raw.thumbnail; }
      else asset.thumbnail = parsePublicUrl(raw.thumbnail).href;
    } catch {} }
    assets.push(asset);
  }
  if (Array.isArray(input.assets) && input.assets.length > 1500) warnings.push('此页面素材较多，已保留前 1500 项。');
  const article = input.article && typeof input.article === 'object' ? {
    title: plain(input.article.title, 500), byline: plain(input.article.byline, 500),
    text: plain(input.article.text, 4 * 1024 * 1024), markdown: plain(input.article.markdown, 4 * 1024 * 1024),
  } : null;
  const page = input.page && typeof input.page === 'object' ? { mhtml: plain(input.page.mhtml, CAPTURE_LIMIT), html: plain(input.page.html, CAPTURE_LIMIT) } : null;
  const parts = [];
  for (const part of (Array.isArray(input.parts) ? input.parts : []).slice(0, 500)) {
    if (!part || typeof part !== 'object') continue;
    const item = { title: plain(part.title, 500), id: plain(String(part.id || ''), 100), pageIndex: positive(part.pageIndex || part.page || part.index), index: positive(part.index || part.pageIndex || part.page), isCurrent: part.isCurrent === true, duration: positive(part.duration) };
    if (part.cid) item.cid = plain(String(part.cid), 100);
    try { item.url = parsePublicUrl(part.url || sourceUrl).href; } catch { continue; }
    parts.push(item);
  }
  return { sourceUrl, title: plain(input.title, 500) || article?.title || new URL(sourceUrl).hostname, platform: plain(input.platform, 60) || 'website', assets, article, page, parts, transcript: validateTranscript(input.transcript), warnings: [...new Set(warnings)].slice(0, 40) };
}
function validateOptions(raw = {}) {
  const options = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {};
  const normalized = {
    quality: options.quality || 'best', audioOnly: options.audioOnly === true, useBrowserCookies: options.useBrowserCookies === true,
    format: options.format || (options.audioOnly ? 'm4a' : 'mp4'), exportFormat: options.exportFormat || 'markdown',
    saveTarget: options.saveTarget || 'default', folderPerCapture: options.folderPerCapture !== false,
    filename: safeFilename(options.filename, ''), directory: plain(options.directory, 4000),
    transcriptFormat: options.transcriptFormat || 'text', transcriptTimestamps: options.transcriptTimestamps !== false, transcribeFallback: options.transcribeFallback !== false,
    transcriptOriginal: options.transcriptOriginal !== false, transcriptReading: options.transcriptReading === true, transcriptPageCopy: options.transcriptPageCopy === true,
  };
  if (!['best', '2160', '1440', '1080', '720', '480'].includes(normalized.quality)) throw new Error('不支持所选清晰度。');
  if (!['mp4', 'mkv', 'm4a', 'mp3', 'original'].includes(normalized.format)) throw new Error('不支持所选媒体格式。');
  if (['m4a', 'mp3', 'original'].includes(normalized.format)) normalized.audioOnly = true;
  if (!['markdown', 'html', 'mhtml', 'text'].includes(normalized.exportFormat)) throw new Error('不支持所选导出格式。');
  if (!['text', 'markdown', 'srt'].includes(normalized.transcriptFormat)) throw new Error('不支持所选文案格式。');
  for (const key of ['transcriptOriginal', 'transcriptReading', 'transcriptPageCopy']) if (options[key] !== undefined && typeof options[key] !== 'boolean') throw new Error('文稿选择需要有效的勾选状态。');
  if (!['default', 'custom', 'obsidian'].includes(normalized.saveTarget)) throw new Error('保存位置无效。');
  if (normalized.saveTarget !== 'default' && !normalized.directory) throw new Error('请选择完整的本地文件夹路径。');
  if (normalized.directory && !path.isAbsolute(normalized.directory)) throw new Error('保存位置需要完整的本地文件夹路径。');
  return normalized;
}
function inferExtension(asset, contentType) {
  if (MIME_EXTENSIONS[contentType]) return MIME_EXTENSIONS[contentType];
  const allowed = asset.kind === 'image' ? IMAGE_EXTENSIONS : MEDIA_EXTENSIONS;
  const hinted = `.${String(asset.extension || '').replace(/^\./, '').toLowerCase()}`;
  if (allowed.has(hinted)) return hinted;
  if (asset.mimeType && MIME_EXTENSIONS[asset.mimeType.split(';')[0]]) return MIME_EXTENSIONS[asset.mimeType.split(';')[0]];
  for (const value of [asset.filename || '', new URL(asset.url).pathname]) {
    const extension = path.extname(value).toLowerCase();
    if (allowed.has(extension)) return extension;
  }
  return asset.kind === 'image' ? '.jpg' : asset.kind === 'audio' ? '.m4a' : '.mp4';
}
function publicJob(job) {
  const { controller, children, capture, options, url, assetIds, directory, ...view } = job;
  return view;
}
async function uniquePath(directory, name) {
  const original = path.parse(name);
  const parsed = { name: safeFilename(original.name), ext: /^\.[a-z0-9]{1,8}$/i.test(original.ext) ? original.ext : '' };
  for (let i = 0; i < 10000; i++) {
    const candidate = path.join(directory, `${parsed.name}${i ? ` (${i + 1})` : ''}${parsed.ext}`);
    try { await fsp.access(candidate); } catch (error) { if (error.code === 'ENOENT') return candidate; throw error; }
  }
  throw new Error('同名文件过多，请使用其他文件名。');
}
async function renameComplete(from, to) {
  // link() fails if the destination exists, unlike rename(); never overwrite a user's file.
  await fsp.link(from, to);
  await fsp.unlink(from);
}
function markdownText(text) { return String(text || '').replace(/\r\n/g, '\n'); }
function sourceFooter(capture) { return `来源：${capture.sourceUrl}\n保存时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`; }
function renderArticleHtml(capture, localImages) {
  const title = capture.article?.title || capture.title;
  const body = capture.article?.text || capture.article?.markdown || '';
  return `<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'"><title>${escapeHtml(title)}</title><style>body{max-width:780px;margin:48px auto;padding:0 24px;color:#242725;font:17px/1.9 system-ui,sans-serif}h1{font-size:2em;line-height:1.35}p{white-space:pre-wrap}img{max-width:100%;height:auto}footer{margin-top:3em;border-top:1px solid #ddd;padding-top:1em;color:#666;font-size:14px}a{color:#315e44}@media print{body{margin:0;max-width:none}}</style></head><body><h1>${escapeHtml(title)}</h1>${capture.article?.byline ? `<p>${escapeHtml(capture.article.byline)}</p>` : ''}${body.split(/\n\s*\n/).map(paragraph => `<p>${escapeHtml(paragraph)}</p>`).join('\n')}${localImages.map(image => `<figure><img src="${escapeHtml(image.relative)}" alt="${escapeHtml(image.label)}" loading="lazy"></figure>`).join('\n')}<footer><a href="${escapeHtml(capture.sourceUrl)}" rel="noreferrer">查看来源网页</a><br>${escapeHtml(sourceFooter(capture))}</footer></body></html>\n`;
}
function sanitizeMarkdown(markdown) {
  // Documents remain ordinary Markdown: remove executable raw HTML and remote
  // embedded content. Original source remains explicitly linked in metadata.
  return markdownText(markdown)
    .replace(/\]\(<((?:https?:\/\/|attachments\/)[^>\n]+)>\)/g, ']($1)')
    .replace(/<(script|style|iframe|object|embed|form|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/!\[([^\]]*)\]\(([^\n]*?)\)/g, (whole, _label, target) => /^attachments\/[^/\\\r\n]+$/.test(target) && !target.includes('..') ? whole : '')
    .replace(/!\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/\[([^\]]+)\]\(\s*(?:javascript|data|file|vbscript):[^)]*\)/gi, '$1');
}

function defaultRevealFile(filePath) {
  return new Promise((resolve, reject) => {
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    const args = process.platform === 'darwin' ? ['-R', filePath] : process.platform === 'win32' ? [`/select,${filePath}`] : [path.dirname(filePath)];
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', reject);
    child.on('spawn', () => { child.unref(); resolve(); });
  });
}

function createLibraryService({ getEngine, defaultDownloadDir, historyPath, downloadAsset = downloadPublic, revealFile = defaultRevealFile, transcriber = {status: getLocalTranscriberStatus, transcribe: transcribeLocal} } = {}) {
  if (typeof getEngine !== 'function') throw new Error('getEngine is required');
  const defaultDirectory = path.resolve(defaultDownloadDir || path.join(os.homedir(), 'Desktop', '网页素材'));
  const captures = new Map();
  const jobs = new Map();
  let running = false;
  let closed = false;
  let historyLoaded = false;
  let persistChain = Promise.resolve();

  async function loadHistory() {
    if (historyLoaded) return;
    historyLoaded = true;
    if (!historyPath) return;
    try {
      const stored = JSON.parse(await fsp.readFile(historyPath, 'utf8'));
      for (const item of (Array.isArray(stored.jobs) ? stored.jobs : []).slice(-100)) {
        if (!/^[\w-]+$/.test(item.id) || !Array.isArray(item.files)) continue;
        jobs.set(item.id, { ...item, status: ['queued', 'running'].includes(item.status) ? 'failed' : item.status, error: ['queued', 'running'].includes(item.status) ? '程序上次退出时任务尚未完成，请重新提取页面后再试。' : item.error, children: new Set(), controller: new AbortController() });
      }
    } catch { /* First run or unavailable history: downloads on disk stay intact. */ }
  }
  function persistHistory() {
    if (!historyPath) return;
    const stored = [...jobs.values()].slice(-100).map(publicJob);
    persistChain = persistChain.then(async () => {
      await fsp.mkdir(path.dirname(historyPath), { recursive: true });
      const tmp = `${historyPath}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify({ version: 1, jobs: stored }, null, 2), { mode: 0o600 });
      await fsp.rename(tmp, historyPath);
    }).catch(() => {});
  }
  function canceled(job) { if (job.controller.signal.aborted || job.status === 'canceled') { const error = new Error('任务已取消。'); error.name = 'AbortError'; throw error; } }
  function warn(job, message) { if (!job.warnings.includes(message)) job.warnings.push(message); }
  function updateProgress(job, bytes, total, index = 0, count = 1) {
    job.bytes = bytes; job.totalBytes = total;
    job.progress = Math.min(94, Math.round((index + (total ? bytes / total : 0)) / count * 94));
  }
  async function addFile(job, filePath, media) {
    canceled(job);
    const info = await fsp.stat(filePath);
    if (!info.isFile() || !info.size) throw new Error('生成的文件为空。');
    const id = crypto.randomUUID();
    const file = { id, name: path.basename(filePath), path: filePath, size: info.size, url: `/api/library/files/${job.id}/${id}` };
    if (media) file.media = media;
    job.files.push(file);
    return file;
  }
  async function uniqueDirectory(base, rawName) {
    let baseName = safeFilename(rawName);
    while (Buffer.byteLength(baseName) > 150) baseName = Array.from(baseName).slice(0, -1).join('');
    baseName = baseName.trimEnd() || '网页素材';
    for (let i = 0; i < 10000; i++) {
      const candidate = path.join(base, `${baseName}${i ? ` (${i + 1})` : ''}`);
      try {
        await fsp.mkdir(candidate);
        return candidate;
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        throw error;
      }
    }
    throw new Error('同名文件夹过多，请清理或自定义保存名称。');
  }
  function needsDedicatedFolder(job) {
    if (!job.options.folderPerCapture) return false;
    if (job.options.saveTarget === 'obsidian') return true;
    if (job.mode === 'article') return true;
    if (job.mode === 'transcript') {
      const onlyPageCopy = job.options.transcriptPageCopy && !job.options.transcriptOriginal && !job.options.transcriptReading;
      return !onlyPageCopy;
    }
    if (job.mode === 'page') return false;
    const count = selectedAssets(job).length || 1;
    return count > 1;
  }
  async function jobDirectory(job) {
    const target = job.options.saveTarget;
    const base = target === 'default' ? defaultDirectory : job.options.directory;
    await fsp.mkdir(base, { recursive: true });
    if (!needsDedicatedFolder(job)) return base;
    const now = new Date();
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    return uniqueDirectory(base, `${date} ${safeFilename(job.options.filename || job.title)}`);
  }
  function runChild(job, command, args, { allowedCodes = [0], onLine, env, maxOutput = 2 * 1024 * 1024, timeoutMs = 0 } = {}) {
    canceled(job);
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', env: env || process.env });
      job.children.add(child);
      let stdout = '', stderr = '', pending = '';
      let settled = false, timedOut = false;
      const timer = timeoutMs ? setTimeout(() => { timedOut = true; stopChildren(job); }, timeoutMs) : null;
      timer?.unref();
      const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); job.children.delete(child); error ? reject(error) : resolve(value); };
      child.stdout.on('data', chunk => {
        const text = chunk.toString(); stdout = (stdout + text).slice(-maxOutput);
        if (onLine) {
          pending += text;
          const lines = pending.split(/[\r\n]+/); pending = lines.pop().slice(-20000);
          for (const line of lines) onLine(line);
        }
      });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-maxOutput); });
      child.on('error', error => finish(error));
      child.on('close', code => {
        if (pending && onLine) onLine(pending);
        if (job.controller.signal.aborted) return finish(new Error('任务已取消。'));
        if (timedOut) return finish(new Error('字幕解析超时。'));
        if (!allowedCodes.includes(code)) return finish(new Error(cleanError(stderr) || `本地处理程序退出（${code}）。`));
        finish(null, { stdout, stderr, code });
      });
    });
  }
  function stopChildren(job) {
    for (const child of job.children) {
      try { if (process.platform === 'win32') child.kill('SIGTERM'); else process.kill(-child.pid, 'SIGTERM'); } catch {}
      const timer = setTimeout(() => { try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch {} }, 2000);
      timer.unref();
    }
  }
  async function inspectMedia(job, filePath, engine, expected = {}) {
    canceled(job);
    if (!engine.ffmpegPath) throw new Error('缺少 FFmpeg，无法验证媒体完整性。请先安装本地依赖。');
    job.stage = '检查音视频规格与首尾完整性';
    const result = await runChild(job, engine.ffmpegPath, ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file,pipe,crypto,data', '-i', filePath, '-t', '0', '-f', 'null', '-']);
    const report = result.stderr;
    const durationMatch = report.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    const videoLine = report.split('\n').find(line => /Stream.*Video:/.test(line)) || '';
    const audioLine = report.split('\n').find(line => /Stream.*Audio:/.test(line)) || '';
    const dimensions = videoLine.match(/\b(\d{2,5})x(\d{2,5})\b/);
    const fps = videoLine.match(/\b([\d.]+) fps\b/);
    const duration = durationMatch ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3]) : 0;
    const media = { width: Number(dimensions?.[1]) || null, height: Number(dimensions?.[2]) || null, fps: Number(fps?.[1]) || null, duration: duration || null, videoCodec: videoLine.match(/Video:\s*([^,\s]+)/)?.[1] || null, audioCodec: audioLine.match(/Audio:\s*([^,\s]+)/)?.[1] || null };
    media.channels = /\bstereo\b/.test(audioLine) ? 2 : /\bmono\b/.test(audioLine) ? 1 : Number(audioLine.match(/(\d+) channels/)?.[1]) || null;
    if (!media.videoCodec && !media.audioCodec) throw new Error('文件中没有可识别的音视频轨道。');
    if (expected.video && !media.videoCodec) throw new Error('下载文件缺少视频轨道。');
    if (expected.audio && !media.audioCodec) throw new Error('下载文件缺少音频轨道。');
    if (!duration) throw new Error('无法确认媒体时长，文件可能不完整。');
    if (expected.duration && Math.abs(duration - expected.duration) > Math.max(3, expected.duration * 0.015)) throw new Error('下载文件时长与网页素材不一致，已保留文件供检查。');
    if (expected.bilibili && !job.options.audioOnly) {
      const minimum = job.options.quality === 'best' ? 720 : Math.min(Number(job.options.quality), 720);
      if ((media.height || 0) < minimum) throw new Error(`实际视频只有 ${media.height || '未知'}P，未达到高清要求。请在已登录的 B站页面通过扩展重新提取，或明确选择 480P。`);
    }
    if (media.height && job.options.quality !== 'best' && media.height !== Number(job.options.quality)) warn(job, `所选素材的实际画质为 ${media.width}×${media.height}；未通过转码改变原素材清晰度。`);
    for (const start of [0, Math.max(0, duration - 2)]) {
      canceled(job);
      await runChild(job, engine.ffmpegPath, ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', '-err_detect', 'explode', '-ss', String(start), '-protocol_whitelist', 'file,pipe,crypto,data', '-i', filePath, '-t', '2', '-map', '0:v:0?', '-map', '0:a:0?', '-f', 'null', '-']);
    }
    media.validation = 'metadata-and-edge-decode';
    if (!media.audioCodec && !job.options.audioOnly) warn(job, '此素材没有音轨（可能为官网静音演示视频）。');
    return media;
  }
  async function ffmpegConvert(job, input, audio, output, engine, audioOnly = job.options.audioOnly) {
    if (!engine.ffmpegPath) throw new Error('需要 FFmpeg 才能合并或转换媒体。请先安装本地依赖。');
    job.stage = audioOnly ? '提取音频' : '合并音视频';
    const args = ['-hide_banner', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe,crypto,data', '-i', input];
    if (audio) args.push('-protocol_whitelist', 'file,pipe,crypto,data', '-i', audio);
    if (audioOnly) {
      args.push('-map', audio ? '1:a:0' : '0:a:0', '-vn');
      if (job.options.format === 'original') args.push('-c:a', 'copy');
      else if (job.options.format === 'mp3') args.push('-c:a', 'libmp3lame', '-q:a', '2');
      else args.push('-c:a', 'aac', '-b:a', '192k');
    } else {
      args.push('-map', '0:v:0', '-map', audio ? '1:a:0' : '0:a:0?', '-c', 'copy');
      if (job.options.format === 'mp4') args.push('-movflags', '+faststart');
    }
    args.push('-n', output);
    await runChild(job, engine.ffmpegPath, args);
  }
  async function directAsset(job, asset, index, count, engine, directory = job.directory, filenamePrefix) {
    canceled(job);
    const baseTitle = safeFilename(job.options.filename || (asset.filename ? path.parse(asset.filename).name : asset.label || (asset.kind === 'image' && count > 1 ? '图片' : job.title)));
    const label = filenamePrefix || (count > 1 ? `${String(index + 1).padStart(3, '0')}-${baseTitle}` : baseTitle);
    const temporary = path.join(directory, `.${crypto.randomUUID()}.part`);
    job.stage = `下载${asset.kind === 'image' ? '图片' : '媒体'} ${index + 1}/${count}`;
    const isAudio = job.options.audioOnly || asset.kind === 'audio';
    if (asset.requiresMerge && !asset.audioUrl && !isAudio) throw new Error('此视频的音轨尚未提取，无法保证声音完整。请播放视频后重新提取。');
    let result;
    if (asset.kind === 'image' && asset.url.startsWith('data:')) {
      const image = parseDataImage(asset.url);
      await fsp.writeFile(temporary, image.buffer, { flag: 'wx', mode: 0o600 });
      result = { bytes: image.buffer.length, total: image.buffer.length, contentType: image.contentType };
      updateProgress(job, result.bytes, result.total, index, count);
    } else result = await downloadAsset(job.options.audioOnly && asset.audioUrl ? asset.audioUrl : asset.url, temporary, {
      signal: job.controller.signal, referer: job.capture?.sourceUrl || job.url, kind: asset.kind,
      maxBytes: asset.kind === 'image' ? 100 * 1024 * 1024 : undefined,
      onProgress: (bytes, total) => updateProgress(job, bytes, total, index, count),
    });
    canceled(job);
    if (asset.kind === 'image') {
      const final = await uniquePath(directory, `${label}${inferExtension(asset, result.contentType)}`);
      await renameComplete(temporary, final);
      return addFile(job, final);
    }
    let audioTemporary;
    if (asset.audioUrl && !job.options.audioOnly) {
      audioTemporary = path.join(directory, `.${crypto.randomUUID()}.audio.part`);
      job.stage = `下载音轨 ${index + 1}/${count}`;
      await downloadAsset(asset.audioUrl, audioTemporary, { signal: job.controller.signal, referer: job.capture?.sourceUrl || job.url, kind: 'audio', onProgress: (bytes, total) => updateProgress(job, bytes, total, index, count) });
    }
    const originalExtension = inferExtension(asset, result.contentType);
    let audioExtension = job.options.format === 'mp3' ? '.mp3' : '.m4a';
    if (isAudio && job.options.format === 'original') {
      if (!engine.ffmpegPath) throw new Error('需要 FFmpeg 才能无损提取原音轨。');
      const info = await runChild(job, engine.ffmpegPath, ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file,pipe,crypto,data', '-i', temporary, '-t', '0', '-f', 'null', '-']);
      const codec = info.stderr.match(/Stream[^\n]*Audio:\s*([^,\s]+)/)?.[1];
      audioExtension = ({ aac: '.m4a', alac: '.m4a', opus: '.opus', mp3: '.mp3', flac: '.flac', vorbis: '.ogg' })[codec] || (String(codec).startsWith('pcm_') ? '.wav' : '.mka');
    }
    const extension = isAudio ? audioExtension : `.${job.options.format === 'mkv' ? 'mkv' : 'mp4'}`;
    const final = await uniquePath(directory, `${label}${extension}`);
    const needConversion = Boolean(audioTemporary || isAudio || originalExtension !== extension);
    let output = temporary;
    if (needConversion) {
      output = path.join(directory, `.${crypto.randomUUID()}${extension}`);
      await ffmpegConvert(job, temporary, audioTemporary, output, engine, isAudio);
    }
    const media = await inspectMedia(job, output, engine, { video: !isAudio, audio: Boolean(audioTemporary || isAudio), duration: asset.duration, bilibili: /(^|\.)bilibili\.com$/i.test(new URL(job.capture?.sourceUrl || job.url).hostname) });
    await renameComplete(output, final);
    if (needConversion) await fsp.unlink(temporary).catch(() => {});
    if (audioTemporary) await fsp.unlink(audioTemporary).catch(() => {});
    return addFile(job, final, media);
  }
  async function websiteVideo(job, sourceUrl, index, count, engine) {
    if (await detectSystemProxy()) parsePublicUrl(sourceUrl);
    else await resolvePublic(sourceUrl);
    if (!engine.available) throw new Error('尚未安装网站视频下载引擎，请先运行安装程序。');
    if (!engine.ffmpegPath) throw new Error('缺少 FFmpeg，无法合并并验证网站视频。');
    const proxy = await createPublicProxy({ signal: job.controller.signal });
    const work = await fsp.mkdtemp(path.join(job.directory, '.website-'));
    const bilibili = /(^|\.)bilibili\.com$/i.test(new URL(sourceUrl).hostname);
    const height = job.options.quality === 'best' ? '' : `[height<=${Number(job.options.quality)}]`;
    // An unauthenticated 480P Bilibili fallback must be a visible failure.
    const minimum = bilibili && (job.options.quality === 'best' || Number(job.options.quality) >= 720) ? '[height>=720]' : '';
    const selector = job.options.audioOnly ? 'bestaudio/best' : `bestvideo${height}${minimum}+bestaudio/best${height}${minimum}`;
    const outputFormat = job.options.audioOnly ? (job.options.format === 'original' ? 'best' : job.options.format === 'mp3' ? 'mp3' : 'm4a') : job.options.format;
    const args = [ ...(engine.argsPrefix || []), '--ignore-config', '--no-playlist', '--no-warnings', '--newline', '--no-color', '--no-cache-dir', '--no-overwrites', '--no-mtime', '--socket-timeout', '40', '--retries', '3', '--fragment-retries', '3', '--concurrent-fragments', '2', '--downloader', 'native', '--hls-prefer-native', '--postprocessor-args', 'ffmpeg_i:-protocol_whitelist file,pipe,crypto,data', '--proxy', proxy.url, '--windows-filenames', '--trim-filenames', '170', '--max-filesize', '30G', '--paths', work, '-o', 'media.%(ext)s', '--format', selector, '--ffmpeg-location', engine.ffmpegPath, '--progress-template', 'download:LIB_PROGRESS:%(progress.downloaded_bytes)s:%(progress.total_bytes)s:%(progress.total_bytes_estimate)s', '--print', 'after_move:LIB_FILE:%(filepath)s' ];
    if (job.options.useBrowserCookies) args.push('--cookies-from-browser', 'chrome');
    if (job.options.audioOnly) args.push('--extract-audio', '--audio-format', outputFormat, '--audio-quality', '0');
    else args.push('--merge-output-format', outputFormat, '--remux-video', outputFormat);
    args.push('--', sourceUrl);
    const reported = [];
    try {
      job.stage = `解析并下载网站视频 ${index + 1}/${count}`;
      await runChild(job, engine.command, args, {
        env: { ...process.env, HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, ALL_PROXY: proxy.url, http_proxy: proxy.url, https_proxy: proxy.url, all_proxy: proxy.url, NO_PROXY: '', no_proxy: '' },
        onLine(line) {
          if (line.startsWith('LIB_PROGRESS:')) {
            const [bytes, total, estimate] = line.slice(13).split(':').map(Number);
            updateProgress(job, Number.isFinite(bytes) ? bytes : 0, Number.isFinite(total) ? total : Number.isFinite(estimate) ? estimate : 0, index, count);
          }
          if (line.startsWith('LIB_FILE:')) reported.push(line.slice(9).trim());
        },
      });
      canceled(job);
      const candidates = reported.length ? reported : (await fsp.readdir(work)).filter(name => MEDIA_EXTENSIONS.has(path.extname(name).toLowerCase())).map(name => path.join(work, name));
      if (!candidates.length) throw new Error('网站未返回可下载的视频。请在网页中播放视频后，通过扩展重新提取。');
      for (const file of candidates) {
        const resolved = path.resolve(file);
        if (path.dirname(resolved) !== path.resolve(work)) throw new Error('下载引擎返回了无效的文件位置。');
        const stat = await fsp.lstat(resolved);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('下载结果不是普通媒体文件。');
        const media = await inspectMedia(job, resolved, engine, { video: !job.options.audioOnly, audio: job.options.audioOnly, bilibili });
        const itemLabel = count > 1 ? `${String(index + 1).padStart(3, '0')}-${safeFilename(job.options.filename || job.title)}` : safeFilename(job.options.filename || job.title);
        const final = await uniquePath(job.directory, `${itemLabel}${path.extname(resolved)}`);
        await renameComplete(resolved, final);
        await addFile(job, final, media);
      }
      await fsp.rmdir(work).catch(() => {});
    } catch (error) {
      if (bilibili && /requested format|not available|does not pass filter/i.test(error.message)) throw new Error('B站当前未提供所选高清资源。请在已登录的 B站视频页使用扩展提取；如只需要公开画质，可明确选择 480P 后重试。');
      if (/Sign in to confirm|cookies-from-browser/i.test(error.message) && !job.options.useBrowserCookies) {
        throw new Error('当前代理节点触发了网站登录校验：请展开面板中的「保存设置」，勾选「使用 Chrome 已登录账号」后再点下载（首次会弹出 macOS 钥匙串授权），或切换其他代理节点。');
      }
      throw error;
    } finally { proxy.close(); }
  }
  function selectedAssets(job) {
    const assets = job.capture?.assets || [];
    if (Array.isArray(job.assetIds)) return assets.filter(asset => job.assetIds.includes(asset.id));
    const selected = [];
    const groups = new Map();
    for (const asset of assets) {
      if (asset.groupId && asset.kind === 'video') {
        const max = job.options.quality === 'best' ? Infinity : Number(job.options.quality);
        const previous = groups.get(asset.groupId);
        const candidateHeight = asset.height || 0;
        if (candidateHeight <= max && (!previous || candidateHeight > (previous.height || 0))) groups.set(asset.groupId, asset);
      } else selected.push(asset);
    }
    return [...selected, ...groups.values()];
  }
  async function runMedia(job, engine) {
    let assets = selectedAssets(job);
    if (!assets.length) {
      if (Array.isArray(job.assetIds)) throw new Error('请至少选择一项可下载的素材。');
      return websiteVideo(job, job.url || job.capture.sourceUrl, 0, 1, engine);
    }
    const failures = [];
    for (let index = 0; index < assets.length; index++) {
      canceled(job);
      const asset = assets[index];
      try {
        if (asset.kind === 'page-video' || /\.(m3u8|mpd)(?:[?#]|$)/i.test(asset.url)) await websiteVideo(job, asset.url, index, assets.length, engine);
        else await directAsset(job, asset, index, assets.length, engine);
      } catch (error) {
        canceled(job);
        failures.push(`第 ${index + 1} 项：${cleanError(error)}`);
        warn(job, failures[failures.length - 1]);
      }
    }
    if (failures.length) throw new Error(`${failures.length} 项素材未完成；已完成文件已保留。${failures.slice(0, 2).join(' ')}`);
  }
  async function subtitleMetadata(job, engine) {
    if (!engine.available) return {tracks: []};
    const proxy = await createPublicProxy({signal: job.controller.signal});
    try {
      job.stage = '查询网站字幕';
      const args = [...(engine.argsPrefix || []), '--ignore-config', '--no-playlist', '--skip-download', '--dump-single-json', '--no-warnings', '--no-color', '--no-cache-dir', '--socket-timeout', '15', '--retries', '0', '--extractor-retries', '0', '--proxy', proxy.url];
      if (job.options.useBrowserCookies) args.push('--cookies-from-browser', 'chrome');
      args.push('--', job.capture.sourceUrl);
      const result = await runChild(job, engine.command, args, {timeoutMs: 60000, maxOutput: 16 * 1024 * 1024,
        env: {...process.env, HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, ALL_PROXY: proxy.url, http_proxy: proxy.url, https_proxy: proxy.url, all_proxy: proxy.url, NO_PROXY: '', no_proxy: ''}});
      const info = JSON.parse(result.stdout);
      return {tracks: tracksFromMetadata(info), duration: positive(info.duration)};
    } finally { proxy.close(); }
  }
  async function readSubtitleTracks(job, tracks, duration) {
    for (const track of orderTracks(tracks).slice(0, 12)) {
      canceled(job);
      let temporary;
      try {
        job.stage = '读取视频字幕';
        let entries = track.entries;
        if (!entries && track.url) {
          temporary = path.join(job.directory, `.${crypto.randomUUID()}.subtitle`);
          await downloadAsset(track.url, temporary, {signal: job.controller.signal, referer: job.capture.sourceUrl, maxBytes: 20 * 1024 * 1024});
          entries = parseSubtitle(await fsp.readFile(temporary), track.format);
        }
        entries = normalizeEntries(entries);
        const end = Math.max(...entries.map(row => row.end));
        if (duration && duration - end > Math.max(30, duration * 0.03)) throw new Error('平台字幕结束时间明显早于视频结尾，无法确认全文，改用其他字幕或音频转写。');
        return {entries, source: track.automatic ? 'automatic-subtitle' : 'platform-subtitle', language: track.language};
      } catch (error) {
        canceled(job);
        warn(job, `一条字幕未能使用：${cleanError(error)}`);
      } finally { if (temporary) await fsp.unlink(temporary).catch(() => {}); }
    }
    return null;
  }
  function renderPageCopyDocument(capture, preferText = false) {
    const rawText = (capture.article?.text || '').trim();
    const rawMarkdown = sanitizeMarkdown(capture.article?.markdown || '').trim();
    if (!rawText && !rawMarkdown) return null;
    const title = cleanSiteTitle(capture.article?.title || capture.title) || '页面文案';
    if (preferText) {
      return {
        kind: 'page-copy',
        suffix: ' 页面文案',
        extension: '.txt',
        text: `${title}\n来源：${capture.sourceUrl}\n${capture.article?.byline ? `作者/栏目：${capture.article.byline}\n` : ''}\n${rawText || rawMarkdown}\n`,
      };
    }
    return {
      kind: 'page-copy',
      suffix: ' 页面文案',
      extension: '.md',
      text: `# ${title.replace(/\n/g, ' ')}\n\n来源：<${capture.sourceUrl.replace(/</g, '%3C').replace(/>/g, '%3E')}>\n${capture.article?.byline ? `\n作者/栏目：${capture.article.byline}\n` : ''}\n---\n\n${rawMarkdown || rawText}\n`,
    };
  }
  async function runTranscript(job, engine) {
    const capture = job.capture;
    const needSpeech = Boolean(job.options.transcriptOriginal || job.options.transcriptReading);
    const documents = [];
    let result = null;
    if (needSpeech) {
      const captions = capture.transcript || {tracks: []};
      result = await readSubtitleTracks(job, captions.tracks, captions.duration);
      const isPodcastAudio = /(^|\.)xiaoyuzhoufm\.com$/i.test(new URL(capture.sourceUrl).hostname) && Boolean(chooseTranscriptAudio(capture));
      if (!result && !isPodcastAudio) {
        try {
          const metadata = await subtitleMetadata(job, engine);
          result = await readSubtitleTracks(job, metadata.tracks, captions.duration || metadata.duration);
        } catch (error) { canceled(job); warn(job, `网站字幕未能读取：${cleanError(error)}`); }
      }
      if (!result) {
        if (!job.options.transcribeFallback) throw new Error('未取得可用的完整字幕。可开启“无字幕时转写音频”后重试。');
        const status = await transcriber.status();
        if (!status.available) throw new Error(status.reason || '本地转写工具尚未就绪，请重新安装下载服务。');
        if (!engine.ffmpegPath) throw new Error('缺少 FFmpeg，无法提取音频并转写。');
        warn(job, '未取得完整字幕，已使用本地中文转写；机器转写未经逐句人工校对。');
        const originalOptions = job.options;
        const previousFiles = job.files.length;
        try {
          job.options = {...originalOptions, audioOnly: true, format: 'original'};
          const asset = chooseTranscriptAudio(capture);
          if (asset && !/\.(m3u8|mpd)(?:[?#]|$)/i.test(asset.audioUrl || asset.url)) {
            try { await directAsset(job, asset, 0, 1, engine, job.directory, '原音频'); }
            catch (error) { canceled(job); warn(job, `页面音频未能读取，将重新解析当前视频：${cleanError(error)}`); await websiteVideo(job, capture.sourceUrl, 0, 1, engine); }
          } else await websiteVideo(job, capture.sourceUrl, 0, 1, engine);
        } finally { job.options = originalOptions; }
        canceled(job);
        const audioFiles = job.files.slice(previousFiles);
        if (audioFiles.length !== 1) throw new Error('未能确定当前视频的唯一音轨，已保留下载文件，请打开单个视频页面后重试。');
        result = await transcriber.transcribe({job, audioPath: audioFiles[0].path, engine, runChild});
        result.entries = normalizeEntries(result.entries);
        if (result.quality?.suspicious_intervals?.length) warn(job, '转写中存在待回听片段，详见同目录的转写检查记录。');
      }
      canceled(job);
      const input = {...result, title: capture.title, sourceUrl: capture.sourceUrl};
      if (job.options.transcriptOriginal) documents.push({kind: 'original', suffix: job.options.transcriptReading ? ' 原文' : '', ...renderTranscript(input, job.options.transcriptFormat, job.options.transcriptTimestamps)});
      if (job.options.transcriptReading) documents.push({kind: 'reading', suffix: ' 整理稿', ...renderReadingTranscript(input, job.options.transcriptTimestamps)});
    }
    if (job.options.transcriptPageCopy) {
      const pageDoc = renderPageCopyDocument(capture, false);
      if (pageDoc) documents.push(pageDoc);
      else if (!needSpeech) throw new Error('当前页面未识别到简介或正文文案。');
      else warn(job, '当前页面未识别到简介文案，已保存口播文稿。');
    }
    canceled(job);
    job.stage = needSpeech ? '保存完整口播文稿' : '保存页面文案'; job.progress = 97;
    // Render and verify all selected documents before publishing any of them.
    // Reserve filename space for the labels even when the video title is long.
    const documentName = (suffix, baseDefault = `${capture.title} 文稿`) => {
      let base = safeFilename(job.options.filename || baseDefault);
      while (base.length + suffix.length > 100 || Buffer.byteLength(base + suffix) > 160) base = Array.from(base).slice(0, -1).join('');
      return base.trimEnd() + suffix;
    };
    for (const document of documents) {
      canceled(job);
      const name = document.kind === 'page-copy'
        ? documentName(needSpeech ? ' 页面文案' : ' 文案', capture.title)
        : documentName(document.suffix);
      const final = await uniquePath(job.directory, name + document.extension);
      await fsp.writeFile(final, document.text, {flag: 'wx', mode: 0o600});
      await addFile(job, final);
      if (document.notes) {
        const notes = await uniquePath(job.directory, documentName(document.suffix + ' 说明') + '.txt');
        await fsp.writeFile(notes, document.notes, {flag: 'wx', mode: 0o600});
        await addFile(job, notes);
      }
      if (job.options.saveTarget === 'obsidian' && document.extension === '.md') job.obsidianUri = `obsidian://open?path=${encodeURIComponent(final)}`;
    }
    job.transcript = {
      source: result?.source || 'page-copy',
      language: result?.language || 'zh',
      segmentCount: result?.entries?.length || 0,
      outputs: documents.map(document => document.kind),
    };
  }
  async function runArticle(job, engine) {
    const capture = job.capture;
    if (!capture?.article || !(capture.article.text || capture.article.markdown)) throw new Error('尚未提取到正文，请在网页完全加载后重新提取。');
    if (job.options.exportFormat === 'mhtml') throw new Error('图文导出请选择 Markdown、HTML 或纯文本；MHTML 用于保存整页。');
    const images = selectedAssets(job).filter(asset => asset.kind === 'image');
    const localImages = [];
    const attachmentDirectory = path.join(job.directory, 'attachments');
    if (images.length && job.options.exportFormat !== 'text') await fsp.mkdir(attachmentDirectory, { recursive: true });
    for (let index = 0; index < images.length && job.options.exportFormat !== 'text'; index++) {
      canceled(job);
      try {
        const file = await directAsset(job, images[index], index, images.length, engine, attachmentDirectory, `${String(index + 1).padStart(3, '0')}-图片`);
        if (file) localImages.push({ relative: `attachments/${path.basename(file.path)}`, label: `图片 ${index + 1}`, url: images[index].url });
      } catch (error) { canceled(job); warn(job, `图片 ${index + 1} 未能保存：${cleanError(error)}`); }
    }
    canceled(job);
    job.stage = '整理正文与本地图片';
    const title = capture.article.title || capture.title;
    const exportFormat = job.options.exportFormat;
    const extension = exportFormat === 'html' ? '.html' : exportFormat === 'text' ? '.txt' : '.md';
    const final = await uniquePath(job.directory, `${safeFilename(job.options.filename || title)}${extension}`);
    let body;
    if (exportFormat === 'html') body = renderArticleHtml(capture, localImages);
    else if (exportFormat === 'text') body = `${title}\n\n${capture.article.byline || ''}\n\n${capture.article.text || sanitizeMarkdown(capture.article.markdown)}\n\n${sourceFooter(capture)}\n`;
    else {
      let markdown = capture.article.markdown || capture.article.text;
      for (const image of localImages) markdown = markdown.split(image.url).join(image.relative);
      markdown = sanitizeMarkdown(markdown);
      const missing = localImages.filter(image => !markdown.includes(image.relative));
      body = `---\ntitle: ${JSON.stringify(title)}\nsource: ${JSON.stringify(capture.sourceUrl)}\nsaved_at: ${JSON.stringify(new Date().toISOString())}\n---\n\n# ${title.replace(/\n/g, ' ')}\n\n${capture.article.byline ? `${capture.article.byline}\n\n` : ''}${markdown}\n\n${missing.map(image => `![${image.label}](${image.relative})`).join('\n\n')}\n\n---\n来源：[原始网页](${capture.sourceUrl})\n`;
    }
    await fsp.writeFile(final, body, { flag: 'wx', mode: 0o600 });
    await addFile(job, final);
    if (localImages.length !== (exportFormat === 'text' ? 0 : images.length)) warn(job, '部分图片未能保存，正文已保留；可回到网页重新提取失败的图片。');
    if (job.options.saveTarget === 'obsidian') job.obsidianUri = `obsidian://open?path=${encodeURIComponent(final)}`;
  }
  async function runPage(job) {
    const capture = job.capture;
    if (!capture) throw new Error('保存整页需要先通过浏览器扩展提取页面。');
    const isMhtml = job.options.exportFormat === 'mhtml';
    if (!isMhtml && job.options.exportFormat !== 'html') throw new Error('整页导出请选择 MHTML 或静态 HTML；PDF 请使用浏览器打印入口。');
    if (isMhtml && !capture.page?.mhtml) throw new Error('此次提取没有整页快照。请从扩展选择“保存整页”，或选择静态 HTML。');
    const final = await uniquePath(job.directory, `${safeFilename(job.options.filename || capture.title)}.${isMhtml ? 'mhtml' : 'html'}`);
    job.stage = '保存网页快照';
    let body;
    if (isMhtml) {
      body = capture.page.mhtml;
      if (!/MIME-Version:\s*1\.0/i.test(body.slice(0, 8192)) || !/Content-Type:\s*multipart\//i.test(body.slice(0, 8192))) throw new Error('浏览器返回的 MHTML 快照格式无效，请重新提取。');
      warn(job, 'MHTML 保留浏览器捕获时的页面资源；流媒体视频、在线演示和交互需要另外下载或联网使用。');
    } else {
      // Do not execute arbitrary captured page scripts on localhost, or export
      // a raw DOM document that silently keeps live trackers and credentials.
      if (!capture.article?.text && !capture.article?.markdown) throw new Error('没有可用于静态 HTML 的正文。请使用 MHTML 保存当前页面排版。');
      body = renderArticleHtml(capture, []);
      warn(job, '此文件为可离线阅读的静态正文 HTML，未保留原网页布局、动画及在线交互；保留页面样式请选择 MHTML。');
    }
    canceled(job);
    await fsp.writeFile(final, body, { flag: 'wx', mode: 0o600 });
    await addFile(job, final);
  }
  async function runQueue() {
    if (running || closed) return;
    running = true;
    try {
      for (const job of jobs.values()) {
        if (job.status !== 'queued' || closed) continue;
        try {
          canceled(job);
          job.status = 'running'; job.stage = '准备保存位置';
          job.directory = await jobDirectory(job);
          const engine = await getEngine();
          if (job.mode === 'media') await runMedia(job, engine);
          else if (job.mode === 'transcript') await runTranscript(job, engine);
          else if (job.mode === 'article') await runArticle(job, engine);
          else await runPage(job);
          canceled(job);
          job.status = 'done'; job.stage = '已完成'; job.progress = 100;
        } catch (error) {
          if (job.controller.signal.aborted || job.status === 'canceled') { job.status = 'canceled'; job.stage = '已取消'; }
          else { job.status = 'failed'; job.stage = '未全部完成'; job.error = cleanError(error); }
        } finally { job.finishedAt = new Date().toISOString(); persistHistory(); }
      }
    } finally { running = false; }
  }
  async function createJob(input) {
    if (closed) throw new Error('本地服务正在关闭。');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('任务格式不正确。');
    const mode = input.mode || 'media';
    if (!['media', 'transcript', 'article', 'page'].includes(mode)) throw new Error('任务类型无效。');
    const capture = input.captureId ? captures.get(String(input.captureId)) : null;
    if (input.captureId && !capture) throw new Error('网页提取记录已过期，请在扩展中重新提取。');
    const url = input.url ? parsePublicUrl(input.url).href : capture?.sourceUrl;
    if (!url) throw new Error('请先提取网页，或提供视频链接。');
    if (mode !== 'media' && !capture) throw new Error('请先在扩展中提取当前页面。');
    const options = validateOptions(input.options);
    if (mode === 'transcript' && !options.transcriptOriginal && !options.transcriptReading && !options.transcriptPageCopy) throw new Error('请至少勾选“原文”、“整理稿”或“页面本身的文案”。');
    if (input.assetIds !== undefined && (!Array.isArray(input.assetIds) || input.assetIds.some(id => typeof id !== 'string'))) throw new Error('素材选择格式无效。');
    if (Array.isArray(input.assetIds) && input.assetIds.some(id => !capture?.assets.some(asset => asset.id === id))) throw new Error('选中的素材已失效，请刷新提取结果。');
    const pending = [...jobs.values()].filter(job => ['queued', 'running'].includes(job.status)).length;
    if (pending >= 20) throw new Error('等待中的任务较多，请等部分任务完成后再添加。');
    const job = { id: crypto.randomUUID(), title: capture?.title || new URL(url).hostname, mode, status: 'queued', stage: '等待开始', progress: 0, bytes: 0, totalBytes: 0, files: [], warnings: [], error: null, createdAt: new Date().toISOString(), capture, url, options, assetIds: input.assetIds, controller: new AbortController(), children: new Set() };
    if (capture?.warnings && mode !== 'transcript') job.warnings.push(...capture.warnings);
    jobs.set(job.id, job);
    persistHistory();
    setImmediate(runQueue);
    return publicJob(job);
  }
  async function handle(req, res, pathname) {
    if (!pathname.startsWith('/api/library/')) return false;
    try {
      await loadHistory();
      if (req.method === 'GET' && pathname === '/api/library/status') {
        const engine = await getEngine();
        json(res, 200, { serviceId: 'material-downloader', version: '2.0.0', downloadDir: defaultDirectory, engine: { ytdlp: Boolean(engine.available), ffmpeg: Boolean(engine.ffmpegPath) }, formats: { media: ['mp4', 'mkv', 'm4a', 'mp3', 'original'], transcript: ['text', 'markdown', 'srt'], article: ['markdown', 'html', 'text'], page: ['mhtml', 'html'] }, capabilities: { noCloudAI: true, localTranscription: await transcriber.status(), browserCookies: false, signedPageMedia: true, maximumCaptureBytes: CAPTURE_LIMIT, persistedHistory: Boolean(historyPath) }, warnings: engine.available && engine.ffmpegPath ? [] : ['下载依赖尚未完整安装；图片、图文和网页快照仍可保存。'] });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/library/captures') {
        const capture = validateCapture(await readJson(req, CAPTURE_LIMIT));
        capture.id = crypto.randomUUID(); capture.createdAt = new Date().toISOString();
        captures.set(capture.id, capture);
        while (captures.size > MAX_CAPTURES) captures.delete(captures.keys().next().value);
        json(res, 201, { id: capture.id, assetCount: capture.assets.length, warnings: capture.warnings });
        return true;
      }
      const captureMatch = pathname.match(/^\/api\/library\/captures\/([\w-]+)$/);
      if (req.method === 'GET' && captureMatch) {
        const capture = captures.get(captureMatch[1]);
        json(res, capture ? 200 : 404, capture || { error: '提取记录不存在或已过期，请重新提取。' }); return true;
      }
      if (req.method === 'GET' && pathname === '/api/library/jobs') { json(res, 200, { jobs: [...jobs.values()].reverse().map(publicJob).slice(0, 100) }); return true; }
      if (req.method === 'POST' && pathname === '/api/library/jobs') { json(res, 201, await createJob(await readJson(req))); return true; }
      const jobMatch = pathname.match(/^\/api\/library\/jobs\/([\w-]+)(\/cancel)?$/);
      if (jobMatch) {
        const job = jobs.get(jobMatch[1]);
        if (!job) { json(res, 404, { error: '任务不存在。' }); return true; }
        if (req.method === 'GET' && !jobMatch[2]) { json(res, 200, publicJob(job)); return true; }
        if (req.method === 'POST' && jobMatch[2]) {
          if (['queued', 'running'].includes(job.status)) {
            job.status = 'canceled'; job.stage = '已取消'; job.finishedAt = new Date().toISOString();
            job.controller.abort(); stopChildren(job); persistHistory();
          }
          json(res, 200, publicJob(job)); return true;
        }
      }
      const revealMatch = pathname.match(/^\/api\/library\/files\/([\w-]+)\/([\w-]+)\/reveal$/);
      if (req.method === 'POST' && revealMatch) {
        await readJson(req, 4096);
        const job = jobs.get(revealMatch[1]); const file = job?.files.find(item => item.id === revealMatch[2]);
        if (!file) { json(res, 404, { error: '文件不存在。' }); return true; }
        let stat;
        try { stat = await fsp.lstat(file.path); } catch { json(res, 404, { error: '文件已移动或删除。' }); return true; }
        if (!stat.isFile() || stat.isSymbolicLink()) { json(res, 404, { error: '文件已移动或替换。' }); return true; }
        await revealFile(file.path);
        json(res, 200, { ok: true });
        return true;
      }
      const fileMatch = pathname.match(/^\/api\/library\/files\/([\w-]+)\/([\w-]+)$/);
      if (req.method === 'GET' && fileMatch) {
        const job = jobs.get(fileMatch[1]); const file = job?.files.find(item => item.id === fileMatch[2]);
        if (!file) { json(res, 404, { error: '文件不存在。' }); return true; }
        let stat;
        try { stat = await fsp.lstat(file.path); } catch { json(res, 404, { error: '文件已移动或删除。' }); return true; }
        if (!stat.isFile() || stat.isSymbolicLink()) { json(res, 404, { error: '文件已移动或替换。' }); return true; }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': stat.size, 'Content-Disposition': `attachment; filename="download${path.extname(file.name).replace(/[^.a-z0-9]/gi, '')}"; filename*=UTF-8''${encodeURIComponent(file.name)}`, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'", 'Cache-Control': 'no-store' });
        const stream = fs.createReadStream(file.path);
        stream.on('error', () => res.destroy());
        res.on('close', () => stream.destroy()); stream.pipe(res); return true;
      }
      json(res, 404, { error: '接口不存在。' }); return true;
    } catch (error) { if (!res.headersSent) json(res, error.status || 400, { error: cleanError(error) }); else res.destroy(); return true; }
  }
  async function close() {
    closed = true;
    for (const job of jobs.values()) if (['queued', 'running'].includes(job.status)) { job.controller.abort(); stopChildren(job); job.status = 'canceled'; job.stage = '服务关闭，任务已停止'; }
    persistHistory(); await persistChain;
  }
  return { handle, close };
}

module.exports = { createLibraryService, cleanSiteTitle, safeFilename, validateCapture, validateOptions, inferExtension, renderArticleHtml, sanitizeMarkdown, parseDataImage };
