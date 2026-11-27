const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { writeSimplePdf } = require('./lib/pdf');
const { checkLocalAccess } = require('./lib/local-access');
const { createLibraryService } = require('./lib/library-service');
const os = require('node:os');

const execFileAsync = promisify(execFile);

const HOST = '127.0.0.1';
const DEFAULT_PORT = Number(process.env.PORT || 5179);
const PUBLIC_DIR = path.join(__dirname, 'public');
const DOWNLOAD_DIR = path.resolve(process.env.DOWNLOAD_DIR || path.join(__dirname, 'downloads'));
const LOCAL_VENV_DIR = path.join(__dirname, '.venv');
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/125.0 Safari/537.36';

const VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.m4v',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.flv',
  '.ts',
  '.3gp'
]);

const AUDIO_EXTENSIONS = new Set([
  '.mp3',
  '.m4a',
  '.aac',
  '.wav',
  '.flac',
  '.ogg',
  '.opus'
]);

const MEDIA_EXTENSIONS = new Set([...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS]);

const CONTENT_TYPE_EXTENSIONS = new Map([
  ['video/mp4', '.mp4'],
  ['video/webm', '.webm'],
  ['video/quicktime', '.mov'],
  ['video/x-matroska', '.mkv'],
  ['video/x-msvideo', '.avi'],
  ['video/x-flv', '.flv'],
  ['video/3gpp', '.3gp'],
  ['audio/mpeg', '.mp3'],
  ['audio/mp3', '.mp3'],
  ['audio/mp4', '.m4a'],
  ['audio/x-m4a', '.m4a'],
  ['audio/aac', '.aac'],
  ['audio/wav', '.wav'],
  ['audio/x-wav', '.wav'],
  ['audio/flac', '.flac'],
  ['audio/ogg', '.ogg'],
  ['audio/opus', '.opus']
]);

const SUBTITLE_EXTENSIONS = new Set(['.srt', '.vtt', '.ass', '.ssa', '.lrc', '.ttml']);
const TEXT_ARTIFACT_EXTENSIONS = new Set(['.pdf', '.json', '.srt', '.vtt', '.txt']);
const DEFAULT_SUBTITLE_LANGS = 'zh.*,en.*';
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
const OPENAI_ANALYSIS_MODEL = process.env.OPENAI_ANALYSIS_MODEL || 'gpt-4o-mini';
const OPENAI_TRANSCRIBE_MODEL = process.env.OPENAI_TRANSCRIBE_MODEL || 'gpt-4o-mini-transcribe';
const OPENAI_DISCOVERY_MODEL = process.env.OPENAI_DISCOVERY_MODEL || OPENAI_ANALYSIS_MODEL;
const QWEN_BASE_URL = process.env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const QWEN_ANALYSIS_MODEL = process.env.QWEN_ANALYSIS_MODEL || process.env.DASHSCOPE_MODEL || 'qwen-plus';
const QWEN_DISCOVERY_MODEL = process.env.QWEN_DISCOVERY_MODEL || process.env.QWEN_VISION_MODEL || 'qwen-vl-plus';
const TRANSCRIBE_MAX_BYTES = 24 * 1024 * 1024;
const DISCOVERY_MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const UPLOAD_AUDIO_MAX_BYTES = 2 * 1024 * 1024 * 1024;

const jobs = new Map();
let engineCache = null;
let engineCacheAt = 0;
const libraryService = createLibraryService({
  getEngine: getYtDlpEngine,
  defaultDownloadDir: process.env.LIBRARY_DOWNLOAD_DIR || path.join(os.homedir(), 'Desktop', '网页素材'),
  historyPath: path.join(__dirname, '.runtime', 'library-history.json'),
});

function json(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function text(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

async function readJson(req, maxLength = 20_000) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > maxLength) {
      throw new Error('Request body is too large.');
    }
  }
  return raw ? JSON.parse(raw) : {};
}

async function readMultipartForm(req) {
  const contentType = String(req.headers['content-type'] || '');
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    throw new Error('请用表单方式上传视频文件。');
  }

  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > UPLOAD_AUDIO_MAX_BYTES) {
    throw new Error('视频文件太大，当前最多支持 2GB。');
  }

  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }

  const request = new Request(`http://${HOST}/api/upload-audio`, {
    method: 'POST',
    headers,
    body: Readable.toWeb(req),
    duplex: 'half'
  });
  return request.formData();
}

function publicJob(job) {
  return {
    id: job.id,
    url: job.url,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    downloadedBytes: job.downloadedBytes,
    totalBytes: job.totalBytes,
    fileName: job.fileName,
    filePath: job.filePath,
    platform: job.platform,
    options: job.options,
    artifacts: job.artifacts,
    error: job.error,
    logs: job.logs,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt
  };
}

function nowIso() {
  return new Date().toISOString();
}

function addLog(job, message) {
  job.logs.push({ at: nowIso(), message });
  if (job.logs.length > 80) {
    job.logs.shift();
  }
  job.updatedAt = nowIso();
}

function markJob(job, patch) {
  Object.assign(job, patch, { updatedAt: nowIso() });
}

function apiKeyFromRequest(req) {
  const headerValue = req?.headers?.['x-ai-api-key'] || req?.headers?.['x-openai-api-key'];
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
}

function headerString(req, name) {
  const headerValue = req?.headers?.[name];
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return typeof raw === 'string' ? raw.trim() : '';
}

function normalizeAiProvider(value) {
  const provider = String(value || '').trim().toLowerCase();
  return provider === 'qwen' || provider === 'dashscope' ? 'qwen' : 'openai';
}

function normalizeBaseUrl(value, fallback) {
  let normalized = String(value || fallback || '').trim().replace(/\/+$/g, '');
  while (/\/(?:chat\/completions|responses|audio\/transcriptions)$/i.test(normalized)) {
    normalized = normalized.replace(/\/(?:chat\/completions|responses|audio\/transcriptions)$/i, '');
  }
  return normalized;
}

function aiConfigFromRequest(req) {
  return {
    provider: normalizeAiProvider(headerString(req, 'x-ai-provider')),
    apiKey: apiKeyFromRequest(req),
    baseUrl: headerString(req, 'x-ai-base-url'),
    model: headerString(req, 'x-ai-model')
  };
}

function aiContextFromRequest(req) {
  const requestAiConfig = aiConfigFromRequest(req);
  return {
    aiProvider: requestAiConfig.provider,
    aiApiKey: requestAiConfig.apiKey,
    aiBaseUrl: requestAiConfig.baseUrl,
    aiModel: requestAiConfig.model
  };
}

function aiConfig(context = {}) {
  const provider = normalizeAiProvider(context.aiProvider || context.provider);
  const requestedModel = safeText(context.aiModel || context.model || '');
  if (provider === 'qwen') {
    return {
      provider,
      label: '千问',
      apiKey: context.aiApiKey || context.openaiApiKey || process.env.DASHSCOPE_API_KEY || '',
      baseUrl: normalizeBaseUrl(context.aiBaseUrl || context.baseUrl || process.env.DASHSCOPE_BASE_URL, QWEN_BASE_URL),
      requestedModel,
      analysisModel: requestedModel && requestedModel !== 'auto' ? requestedModel : QWEN_ANALYSIS_MODEL,
      discoveryModel: requestedModel && requestedModel !== 'auto' ? requestedModel : QWEN_DISCOVERY_MODEL,
      transcriptModel: 'qwen3-asr-flash',
      canTranscribeLocalFiles: false
    };
  }

  return {
    provider,
    label: 'OpenAI',
    apiKey: context.aiApiKey || context.openaiApiKey || process.env.OPENAI_API_KEY || '',
    baseUrl: normalizeBaseUrl(context.aiBaseUrl || context.baseUrl || process.env.OPENAI_BASE_URL, OPENAI_BASE_URL),
    requestedModel,
    analysisModel: requestedModel && requestedModel !== 'auto' ? requestedModel : OPENAI_ANALYSIS_MODEL,
    discoveryModel: requestedModel && requestedModel !== 'auto' ? requestedModel : OPENAI_DISCOVERY_MODEL,
    transcriptModel: OPENAI_TRANSCRIBE_MODEL,
    canTranscribeLocalFiles: true
  };
}

function aiKey(context = {}) {
  return aiConfig(context).apiKey;
}

function aiEndpoint(config, pathName) {
  return `${config.baseUrl}${pathName.startsWith('/') ? pathName : `/${pathName}`}`;
}

function parseErrorPayload(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function friendlyAiError(config, status, errorText, endpointPath) {
  const payload = parseErrorPayload(errorText);
  const message = safeText(payload.error?.message || payload.message || errorText);
  const baseHint =
    config.provider === 'qwen'
      ? '千问 URL 只需要填到 /v1，例如：https://dashscope.aliyuncs.com/compatible-mode/v1'
      : 'URL 只需要填到 /v1，例如：https://api.openai.com/v1';

  if (/chat\/completions\/chat\/completions|responses\/responses|audio\/transcriptions\/audio\/transcriptions/i.test(message)) {
    return `${config.label} 请求地址重复拼接了。${baseHint}，不要带 ${endpointPath}。`;
  }
  if (status === 404 || /No static resource|not found/i.test(message)) {
    return `${config.label} 请求地址不对。${baseHint}。`;
  }
  if (status === 401 || status === 403 || /api key|apikey|token|unauthorized|forbidden/i.test(message)) {
    return `${config.label} Token 验证失败，请检查 Token 是否复制完整、账号是否有该模型权限。`;
  }
  if (/model|模型/i.test(message)) {
    return `${config.label} 模型不可用：${message}`;
  }
  return `${config.label} 请求失败：${message || `HTTP ${status}`}`;
}

function chooseAiModel(config, purpose, meta = {}) {
  if (config.requestedModel && config.requestedModel !== 'auto') return config.requestedModel;
  if (config.provider === 'qwen') {
    if (purpose === 'discovery' && meta.hasImages) return QWEN_DISCOVERY_MODEL;
    if (purpose === 'analysis' && Number(meta.textLength || 0) > 60_000) return 'qwen-long';
    return QWEN_ANALYSIS_MODEL;
  }
  return purpose === 'discovery' ? config.discoveryModel : config.analysisModel;
}

function validateDownloadUrl(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('Please paste a video URL first.');
  }

  const parsed = new URL(raw.trim());
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Only http and https links are supported.');
  }

  return parsed.toString();
}

function sanitizeFileName(name) {
  const cleaned = name
    .replace(/[/\\?%*:|"<>]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  return cleaned || `video-${Date.now()}`;
}

function fileNameFromDisposition(disposition) {
  if (!disposition) return null;

  const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^"|"$/g, ''));
    } catch {
      return utf8Match[1].trim().replace(/^"|"$/g, '');
    }
  }

  const quotedMatch = disposition.match(/filename="([^"]+)"/i);
  if (quotedMatch) return quotedMatch[1];

  const plainMatch = disposition.match(/filename=([^;]+)/i);
  return plainMatch ? plainMatch[1].trim() : null;
}

function extFromContentType(contentType) {
  const normalized = contentType.split(';')[0].trim().toLowerCase();
  return CONTENT_TYPE_EXTENSIONS.get(normalized) || '';
}

function looksLikeDirectVideo(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return VIDEO_EXTENSIONS.has(path.extname(parsed.pathname).toLowerCase());
  } catch {
    return false;
  }
}

function looksLikeDirectMedia(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return MEDIA_EXTENSIONS.has(path.extname(parsed.pathname).toLowerCase());
  } catch {
    return false;
  }
}

function contentTypeLooksMedia(contentType) {
  const normalized = contentType.split(';')[0].trim().toLowerCase();
  return normalized.startsWith('video/') || normalized.startsWith('audio/') || CONTENT_TYPE_EXTENSIONS.has(normalized);
}

function mediaKindFromPath(filePath) {
  const extension = path.extname(filePath || '').toLowerCase();
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio';
  if (VIDEO_EXTENSIONS.has(extension)) return 'video';
  return 'media';
}

function mediaLabelFromPath(filePath) {
  return mediaKindFromPath(filePath) === 'audio' ? '音频' : '视频';
}

function isXiaoyuzhouUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.replace(/^www\./, '').toLowerCase();
    return host === 'xiaoyuzhoufm.com' || host.endsWith('.xiaoyuzhoufm.com');
  } catch {
    return false;
  }
}

function isYoutubeUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.replace(/^www\./, '').toLowerCase();
    return host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
  } catch {
    return false;
  }
}

function isBilibiliUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.replace(/^www\./, '').toLowerCase();
    return host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv';
  } catch {
    return false;
  }
}

function bilibiliBvid(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const match = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i) || parsed.pathname.match(/\/(BV[0-9A-Za-z]+)/i);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

function bilibiliHeaders(referer = 'https://www.bilibili.com/') {
  return {
    'User-Agent': USER_AGENT,
    Referer: referer,
    Origin: 'https://www.bilibili.com',
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
  };
}

function xiaoyuzhouEpisodeId(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const match = parsed.pathname.match(/\/episode\/([^/?#]+)/i);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

function detectPlatform(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.replace(/^www\./, '').toLowerCase();
    if (host.includes('bilibili.com') || host === 'b23.tv') return 'B站';
    if (host.includes('xiaohongshu.com') || host === 'xhslink.com') return '小红书';
    if (isXiaoyuzhouUrl(rawUrl)) return '小宇宙';
    if (host.includes('youtube.com') || host === 'youtu.be') return 'YouTube';
    if (host.includes('douyin.com') || host === 'iesdouyin.com') return '抖音';
    if (host.includes('tiktok.com')) return 'TikTok';
    return looksLikeDirectMedia(rawUrl) ? '一般媒体直链' : '一般网站';
  } catch {
    return '未知平台';
  }
}

function normalizeQualityOption(value) {
  const match = String(value || '').match(/2160|1440|1080|720|480|360/);
  return match ? match[0] : 'best';
}

function requestedQualityHeight(options = {}) {
  const quality = normalizeQualityOption(options.quality);
  return quality === 'best' ? 0 : Number(quality);
}

function normalizeOptions(options = {}) {
  const requestedFormat = String(options.formatMode || '').toLowerCase();
  return {
    transcriptPdf: options.transcriptPdf !== false,
    analysisPdf: Boolean(options.analysisPdf),
    aiTranscript: Boolean(options.aiTranscript),
    formatMode: requestedFormat === 'audio' ? 'audio' : 'best',
    quality: normalizeQualityOption(options.quality),
    useCookies: Boolean(options.useCookies),
    subtitleLangs:
      typeof options.subtitleLangs === 'string' && options.subtitleLangs.trim()
        ? options.subtitleLangs.trim()
        : DEFAULT_SUBTITLE_LANGS
  };
}

function safeText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function decodeBasicEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function stripHtmlTags(text) {
  return decodeBasicEntities(String(text || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;]*m/g, '');
}

function stripSubtitleTags(text) {
  return stripAnsi(text)
    .replace(/<[^>]+>/g, '')
    .replace(/\{\\[^}]+\}/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function parseTimestampToSeconds(value) {
  const match = String(value || '').match(/(?:(\d+):)?(\d{1,2}):(\d{2})(?:[,.](\d{1,3}))?/);
  if (!match) return 0;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  const millis = Number(String(match[4] || '0').padEnd(3, '0'));
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

function formatTimestamp(totalSeconds) {
  const safeSeconds = Math.max(0, Number(totalSeconds) || 0);
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = Math.floor(safeSeconds % 60);
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function formatTimestampRange(start, end) {
  return end ? `${formatTimestamp(start)} - ${formatTimestamp(end)}` : formatTimestamp(start);
}

function extractReadableTitle(fileName) {
  return path
    .parse(fileName || '')
    .name.replace(/\[[^\]]+\]$/g, '')
    .replace(/\.(zh|zh-CN|zh-Hans|en|en-US|live_chat)$/i, '')
    .replace(/[._-]+/g, ' ')
    .trim();
}

async function ensureDownloadDir() {
  await fsp.mkdir(DOWNLOAD_DIR, { recursive: true });
}

async function uniqueOutputPath(baseName) {
  await ensureDownloadDir();
  const parsed = path.parse(baseName);
  let candidate = path.join(DOWNLOAD_DIR, baseName);
  let counter = 2;

  while (true) {
    try {
      await fsp.access(candidate);
      candidate = path.join(DOWNLOAD_DIR, `${parsed.name} (${counter})${parsed.ext}`);
      counter += 1;
    } catch {
      return candidate;
    }
  }
}

async function findExecutable(commandName) {
  const pathValue = process.env.PATH || '';
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];

  for (const folder of pathValue.split(path.delimiter)) {
    if (!folder) continue;
    for (const extension of extensions) {
      const candidate = path.join(folder, `${commandName}${extension}`);
      try {
        await fsp.access(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Keep looking.
      }
    }
  }

  return null;
}

async function fileIsExecutable(filePath) {
  try {
    await fsp.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findLocalPython() {
  const candidates = [
    process.env.YTDLP_PYTHON,
    path.join(__dirname, '.venv-media', 'bin', 'python3'),
    process.platform === 'win32'
      ? path.join(LOCAL_VENV_DIR, 'Scripts', 'python.exe')
      : path.join(LOCAL_VENV_DIR, 'bin', 'python3'),
    path.join(LOCAL_VENV_DIR, 'bin', 'python')
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (await fileIsExecutable(candidate)) {
      return candidate;
    }
  }

  return null;
}

async function findBundledFfmpeg() {
  const explicitPath = process.env.FFMPEG_PATH;
  if (explicitPath && (await fileIsExecutable(explicitPath))) {
    return explicitPath;
  }

  const binariesDir = path.join(LOCAL_VENV_DIR, 'lib', 'python3.9', 'site-packages', 'imageio_ffmpeg', 'binaries');
  try {
    const entries = await fsp.readdir(binariesDir);
    for (const entry of entries) {
      if (!entry.startsWith('ffmpeg')) continue;
      const candidate = path.join(binariesDir, entry);
      if (await fileIsExecutable(candidate)) {
        return candidate;
      }
    }
  } catch {
    // The bundled Python environment may not include imageio-ffmpeg.
  }

  return '';
}

async function getImageioFfmpegPath(pythonPath) {
  if (!pythonPath) return '';

  try {
    const { stdout } = await execFileAsync(
      pythonPath,
      ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'],
      { timeout: 10_000, maxBuffer: 1024 * 1024 }
    );
    const ffmpegPath = stdout.trim();
    return ffmpegPath && (await fileIsExecutable(ffmpegPath)) ? ffmpegPath : '';
  } catch {
    return '';
  }
}

async function getYtDlpEngine({ fresh = false } = {}) {
  const cacheStillFresh = engineCache && Date.now() - engineCacheAt < 5_000;
  if (!fresh && cacheStillFresh) {
    return engineCache;
  }

  const ffmpegPath = (await findExecutable('ffmpeg')) || (await findBundledFfmpeg()) || '';
  const ytdlpPath = await findExecutable('yt-dlp');
  if (ytdlpPath) {
    engineCache = {
      available: true,
      source: 'executable',
      command: ytdlpPath,
      argsPrefix: [],
      path: ytdlpPath,
      ffmpegPath
    };
    engineCacheAt = Date.now();
    return engineCache;
  }

  const localPython = await findLocalPython();
  if (localPython) {
    try {
      await execFileAsync(localPython, ['-m', 'yt_dlp', '--version'], {
        timeout: 10_000,
        maxBuffer: 1024 * 1024
      });
      const bundledFfmpeg = ffmpegPath || (await getImageioFfmpegPath(localPython));
      engineCache = {
        available: true,
        source: 'local-python',
        command: localPython,
        argsPrefix: ['-m', 'yt_dlp'],
        path: `${localPython} -m yt_dlp`,
        ffmpegPath: bundledFfmpeg
      };
      engineCacheAt = Date.now();
      return engineCache;
    } catch {
      // Keep looking; the local venv may exist before dependencies are installed.
    }
  }

  engineCache = {
    available: false,
    source: '',
    command: '',
    argsPrefix: [],
    path: '',
    ffmpegPath: ''
  };
  engineCacheAt = Date.now();
  return engineCache;
}

async function getDownloadFiles() {
  await ensureDownloadDir();
  const entries = await fsp.readdir(DOWNLOAD_DIR, { withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .filter((entry) => !/\.(part|ytdl|tmp|temp)$/i.test(entry.name))
      .map(async (entry) => {
        const filePath = path.join(DOWNLOAD_DIR, entry.name);
        const stat = await fsp.stat(filePath);
        return {
          name: entry.name,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          modifiedAt: stat.mtime.toISOString()
        };
      })
  );

  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function runYtDlpJson(engine, args, { timeout = 60_000 } = {}) {
  const { stdout, stderr } = await execFileAsync(engine.command, [...engine.argsPrefix, ...args], {
    timeout,
    maxBuffer: 16 * 1024 * 1024
  });

  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(stderr.trim() || error.message || 'yt-dlp returned invalid metadata.');
  }
}

function summarizeFormats(info) {
  const seen = new Set();
  const formats = [];

  for (const format of info.formats || []) {
    if (!format.format_id) continue;
    const height = format.height || 0;
    const fps = format.fps || 0;
    const ext = format.ext || '';
    const vcodec = format.vcodec === 'none' ? '' : format.vcodec || '';
    const acodec = format.acodec === 'none' ? '' : format.acodec || '';
    const key = `${height}-${fps}-${ext}-${vcodec}-${acodec}`;
    if (seen.has(key)) continue;
    seen.add(key);

    formats.push({
      id: format.format_id,
      label:
        format.format_note ||
        [height ? `${height}p` : '', fps ? `${fps}fps` : '', ext.toUpperCase()].filter(Boolean).join(' ') ||
        format.format_id,
      height,
      fps,
      ext,
      vcodec,
      acodec,
      size: format.filesize || format.filesize_approx || 0
    });
  }

  return formats
    .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.fps || 0) - (a.fps || 0))
    .slice(0, 16);
}

function summarizeSubtitles(info) {
  const subtitles = [];
  for (const [language, entries] of Object.entries(info.subtitles || {})) {
    subtitles.push({
      language,
      source: 'manual',
      formats: entries.map((entry) => entry.ext).filter(Boolean)
    });
  }
  for (const [language, entries] of Object.entries(info.automatic_captions || {})) {
    subtitles.push({
      language,
      source: 'automatic',
      formats: entries.map((entry) => entry.ext).filter(Boolean)
    });
  }
  return subtitles.slice(0, 30);
}

function responseOutputText(payload) {
  if (payload.output_text) return payload.output_text;
  return (payload.output || [])
    .flatMap((item) => item.content || [])
    .map((item) => item.text || '')
    .filter(Boolean)
    .join('\n')
    .trim();
}

function chatOutputText(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((item) => item.text || item.content || '')
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return '';
}

async function callAiChat(config, messages, model) {
  const endpointPath = '/chat/completions';
  const response = await fetch(aiEndpoint(config, endpointPath), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model,
      messages
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(friendlyAiError(config, response.status, errorText.slice(0, 800), endpointPath));
  }

  return chatOutputText(await response.json());
}

function firstStringMatch(value, matcher) {
  if (typeof value === 'string' && matcher(value)) return value;
  if (!value || typeof value !== 'object') return '';

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstStringMatch(item, matcher);
      if (found) return found;
    }
    return '';
  }

  for (const item of Object.values(value)) {
    const found = firstStringMatch(item, matcher);
    if (found) return found;
  }
  return '';
}

function normalizeEscapedUrl(value) {
  return String(value || '')
    .replace(/\\u002F/g, '/')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&');
}

function findAudioUrlInObject(value) {
  return firstStringMatch(value, (item) => {
    try {
      const parsed = new URL(normalizeEscapedUrl(item));
      return AUDIO_EXTENSIONS.has(path.extname(parsed.pathname).toLowerCase());
    } catch {
      return false;
    }
  });
}

function findAudioUrlInHtml(html) {
  const nextDataMatch = String(html || '').match(
    /<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i
  );
  if (nextDataMatch) {
    try {
      const found = findAudioUrlInObject(JSON.parse(nextDataMatch[1]));
      if (found) return normalizeEscapedUrl(found);
    } catch {
      // Fall back to URL pattern matching below.
    }
  }

  const urlMatch = normalizeEscapedUrl(html).match(
    /https?:\/\/[^"'<>\\\s]+(?:\.mp3|\.m4a|\.aac|\.wav|\.flac|\.ogg|\.opus)(?:\?[^"'<>\\\s]*)?/i
  );
  return urlMatch ? urlMatch[0] : '';
}

function getNestedValue(value, paths) {
  for (const pathParts of paths) {
    let cursor = value;
    for (const part of pathParts) {
      cursor = cursor?.[part];
      if (cursor == null) break;
    }
    if (typeof cursor === 'string' && cursor.trim()) return cursor.trim();
    if (typeof cursor === 'number' && Number.isFinite(cursor)) return cursor;
  }
  return '';
}

async function fetchJsonMaybe(url, headers = {}) {
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

async function resolveXiaoyuzhouEpisode(rawUrl) {
  const normalizedUrl = validateDownloadUrl(rawUrl);
  const episodeId = xiaoyuzhouEpisodeId(normalizedUrl);
  if (!episodeId) {
    throw new Error('小宇宙目前支持单集链接，请使用 https://www.xiaoyuzhoufm.com/episode/... 格式。');
  }

  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'application/json,text/html,*/*;q=0.8',
    Referer: normalizedUrl
  };

  let payload = null;
  try {
    payload = await fetchJsonMaybe(`https://api.xiaoyuzhoufm.com/v1/episodes/${encodeURIComponent(episodeId)}`, headers);
  } catch {
    // The public page still contains the audio URL when the API is unavailable.
  }

  if (payload) {
    const audioUrl = normalizeEscapedUrl(
      getNestedValue(payload, [
        ['episode', 'audio', 'url'],
        ['data', 'episode', 'audio', 'url'],
        ['audio', 'url']
      ]) || findAudioUrlInObject(payload)
    );

    if (audioUrl) {
      const episode = payload.episode || payload.data?.episode || payload;
      return {
        audioUrl,
        title: getNestedValue(episode, [['title'], ['episodeTitle']]) || episodeId,
        podcastTitle: getNestedValue(episode, [
          ['podcast', 'title'],
          ['podcastTitle'],
          ['podcast', 'name']
        ]),
        duration: Number(getNestedValue(episode, [['duration'], ['durationInSeconds']]) || 0),
        webpageUrl: normalizedUrl
      };
    }
  }

  const response = await fetch(normalizedUrl, { headers });
  if (!response.ok) {
    throw new Error(`小宇宙页面返回 HTTP ${response.status}。`);
  }
  const html = await response.text();
  const audioUrl = findAudioUrlInHtml(html);
  if (!audioUrl) {
    throw new Error('没有在小宇宙页面中找到可下载的音频地址。');
  }

  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const title = titleMatch ? safeText(decodeBasicEntities(titleMatch[1]).replace(/\s*\|\s*小宇宙.*$/i, '')) : episodeId;
  return {
    audioUrl,
    title,
    podcastTitle: '',
    duration: 0,
    webpageUrl: normalizedUrl
  };
}

function cleanDiscoveryQuery(text) {
  return safeText(text)
    .replace(/https?:\/\/[^\s"'<>，。；、]+/gi, ' ')
    .replace(/(帮我|请|麻烦|根据|这个|这张|图片|截图|视频|来源|源头|原视频|原片|找一下|帮忙|搜索|寻找|看看|是哪|哪里|下载|分析|帮|找|一下|给我)/g, ' ')
    .replace(/[，。！？、；：,.!?;:()[\]{}"'“”‘’<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(^|\s)的(\s|$)/g, ' ')
    .trim()
    .slice(0, 160);
}

function parseJsonObject(text) {
  try {
    return JSON.parse(text);
  } catch {
    const match = String(text || '').match(/\{[\s\S]*\}/);
    if (!match) return {};
    try {
      return JSON.parse(match[0]);
    } catch {
      return {};
    }
  }
}

function normalizedDiscoveryImages(images) {
  if (!Array.isArray(images)) return [];
  return images
    .slice(0, 2)
    .map((image) => ({
      name: safeText(image?.name || 'image'),
      dataUrl: String(image?.dataUrl || '')
    }))
    .filter((image) => /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(image.dataUrl))
    .filter((image) => Buffer.byteLength(image.dataUrl, 'utf8') <= DISCOVERY_MAX_IMAGE_BYTES * 1.4);
}

async function queryFromImagesAndText(text, images, context = {}) {
  const textQuery = cleanDiscoveryQuery(text);
  const config = aiConfig(context);
  if (!config.apiKey) {
    return {
      query: textQuery,
      note: images.length
        ? textQuery
          ? '已收到图片；当前未配置 AI Token，所以先用文字描述搜索。'
          : '已收到图片；要只靠图片生成搜索词，需要配置 AI Token，或者补一句描述。'
        : '当前未配置 AI Token，所以直接用文字描述搜索。',
      usedVision: false,
      usedAi: false
    };
  }

  const prompt =
    '你在帮用户寻找视频来源。用户可能只给视频截图，也可能只给模糊文字描述。请先理解线索，再输出严格 JSON：{"query":"适合搜索视频来源的关键词","note":"一句中文说明"}。不要编造确定来源，只生成搜索词。' +
    `\n用户文字：${safeText(text) || '无'}`;

  let output = '';
  if (config.provider === 'qwen') {
    const content = images.length
      ? [
          { type: 'text', text: prompt },
          ...images.map((image) => ({
            type: 'image_url',
            image_url: { url: image.dataUrl }
          }))
        ]
      : prompt;
    output = await callAiChat(
      config,
      [
        {
          role: 'user',
          content
        }
      ],
      chooseAiModel(config, 'discovery', { hasImages: images.length > 0 })
    );
  } else {
    const endpointPath = '/responses';
    const response = await fetch(aiEndpoint(config, endpointPath), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: chooseAiModel(config, 'discovery', { hasImages: images.length > 0 }),
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: prompt },
              ...images.map((image) => ({
                type: 'input_image',
                image_url: image.dataUrl,
                detail: 'low'
              }))
            ]
          }
        ]
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(friendlyAiError(config, response.status, errorText.slice(0, 800), endpointPath));
    }

    output = responseOutputText(await response.json());
  }

  const parsed = parseJsonObject(output);
  const query = safeText(parsed.query || textQuery).slice(0, 160);
  return {
    query,
    note: safeText(parsed.note || '已根据图片和文字生成搜索词。'),
    usedVision: images.length > 0,
    usedAi: true
  };
}

function bestThumbnail(entry) {
  if (entry.thumbnail) return entry.thumbnail;
  const thumbnails = Array.isArray(entry.thumbnails) ? entry.thumbnails : [];
  return thumbnails.at(-1)?.url || thumbnails[0]?.url || '';
}

function discoveryResult(entry, fallbackPlatform = '') {
  const url = entry.webpage_url || entry.url || '';
  return {
    title: safeText(entry.title || entry.fulltitle || url || '未命名视频'),
    url,
    platform: detectPlatform(url) === '一般网站' ? fallbackPlatform : detectPlatform(url),
    uploader: safeText(entry.uploader || entry.channel || entry.creator || ''),
    duration: Number(entry.duration || 0),
    thumbnail: bestThumbnail(entry),
    extractor: entry.extractor_key || entry.extractor || fallbackPlatform
  };
}

async function enrichDiscoveryEntry(engine, entry, fallbackPlatform) {
  if (entry.title && (entry.webpage_url || entry.url)) {
    return discoveryResult(entry, fallbackPlatform);
  }

  const url = entry.webpage_url || entry.url;
  if (!url) return null;

  try {
    const info = await runYtDlpJson(engine, ['--dump-single-json', '--no-playlist', '--skip-download', url], {
      timeout: 30_000
    });
    return discoveryResult(info, fallbackPlatform);
  } catch {
    return discoveryResult(entry, fallbackPlatform);
  }
}

async function searchProvider(engine, provider, query) {
  const info = await runYtDlpJson(engine, ['--flat-playlist', '--dump-single-json', `${provider.prefix}:${query}`], {
    timeout: 45_000
  });
  const entries = Array.isArray(info.entries) ? info.entries.slice(0, 5) : [];
  const enriched = await Promise.all(entries.map((entry) => enrichDiscoveryEntry(engine, entry, provider.platform)));
  return enriched.filter(Boolean);
}

function platformFromWebUrl(rawUrl) {
  const platform = detectPlatform(rawUrl);
  if (platform !== '一般网站' && platform !== '未知平台') return platform;

  try {
    const host = new URL(rawUrl).hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'x.com' || host === 'twitter.com') return 'X / Twitter';
    if (host.includes('instagram.com')) return 'Instagram';
    if (host.includes('facebook.com')) return 'Facebook';
    if (host.includes('weibo.com')) return '微博';
    if (host.includes('zhihu.com')) return '知乎';
    return host;
  } catch {
    return '网页候选';
  }
}

function normalizeSearchResultUrl(rawUrl) {
  try {
    let url = decodeBasicEntities(rawUrl).trim();
    if (url.startsWith('//')) url = `https:${url}`;

    const parsed = new URL(url);
    const encodedBingUrl = parsed.hostname.includes('bing.com') ? parsed.searchParams.get('u') : '';
    if (encodedBingUrl?.startsWith('a1')) {
      try {
        const decoded = Buffer.from(encodedBingUrl.slice(2), 'base64').toString('utf8');
        if (/^https?:\/\//i.test(decoded)) return decoded;
      } catch {
        // Keep original URL.
      }
    }

    const duckDuckGoUrl = parsed.searchParams.get('uddg');
    if (duckDuckGoUrl && /^https?:\/\//i.test(duckDuckGoUrl)) return duckDuckGoUrl;
    return parsed.toString();
  } catch {
    return '';
  }
}

function shouldKeepWebCandidate(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.replace(/^www\./, '').toLowerCase();
    if (
      host.includes('bing.com') ||
      host.includes('microsoft.com') ||
      host.includes('duckduckgo.com') ||
      host.includes('google.com')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function parseBingResults(html) {
  const results = [];
  const blocks = String(html || '').match(/<li class="b_algo"[\s\S]*?<\/li>/gi) || [];
  for (const block of blocks) {
    const linkMatch = block.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const url = normalizeSearchResultUrl(linkMatch[1]);
    if (!url || !shouldKeepWebCandidate(url)) continue;
    const title = stripHtmlTags(linkMatch[2]) || url;
    const snippet = stripHtmlTags((block.match(/<p[^>]*>([\s\S]*?)<\/p>/i) || [])[1] || '');
    results.push({
      title,
      url,
      platform: platformFromWebUrl(url),
      uploader: snippet.slice(0, 120),
      duration: 0,
      thumbnail: '',
      extractor: 'web-search'
    });
  }
  return results;
}

function parseDuckDuckGoResults(html) {
  const results = [];
  const matches = String(html || '').matchAll(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi);
  for (const match of matches) {
    const url = normalizeSearchResultUrl(match[1]);
    if (!url || !shouldKeepWebCandidate(url)) continue;
    results.push({
      title: stripHtmlTags(match[2]) || url,
      url,
      platform: platformFromWebUrl(url),
      uploader: '',
      duration: 0,
      thumbnail: '',
      extractor: 'web-search'
    });
  }
  return results;
}

async function fetchSearchHtml(url) {
  const response = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
    },
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw new Error(`搜索服务返回 HTTP ${response.status}`);
  return response.text();
}

async function searchWebCandidates(query) {
  const searchQuery = `${query} 视频 OR video`;
  const results = [];

  try {
    const html = await fetchSearchHtml(`https://www.bing.com/search?q=${encodeURIComponent(searchQuery)}`);
    results.push(...parseBingResults(html));
  } catch {
    // Try the fallback below.
  }

  if (!results.length) {
    try {
      const html = await fetchSearchHtml(`https://duckduckgo.com/html/?q=${encodeURIComponent(searchQuery)}`);
      results.push(...parseDuckDuckGoResults(html));
    } catch {
      // Web search is best effort; platform search may still work.
    }
  }

  return results.slice(0, 8);
}

async function discoverSources(payload, context = {}) {
  const images = normalizedDiscoveryImages(payload.images);
  const { query, note, usedVision, usedAi } = await queryFromImagesAndText(payload.text || '', images, context);
  if (!query) {
    throw new Error('我需要一点文字描述，或者配置 AI Token 后再只用图片找来源。');
  }

  const engine = await getYtDlpEngine();

  const providers = [
    { prefix: 'bilisearch5', platform: 'B站' },
    { prefix: 'ytsearch5', platform: 'YouTube' }
  ];

  const searches = [];
  if (engine.available) {
    searches.push(...providers.map((provider) => searchProvider(engine, provider, query)));
  }
  searches.push(searchWebCandidates(query));

  const settled = await Promise.allSettled(searches);
  const results = [];
  const seen = new Set();
  for (const item of settled) {
    if (item.status !== 'fulfilled') continue;
    for (const result of item.value) {
      if (!result.url || seen.has(result.url)) continue;
      seen.add(result.url);
      results.push(result);
    }
  }

  return {
    query,
    note,
    usedVision,
    usedAi,
    aiAvailable: Boolean(aiKey(context)),
    searchedSources: engine.available ? ['B站', 'YouTube', '网页候选'] : ['网页候选'],
    results: results.slice(0, 8)
  };
}

async function analyzeUrl(url) {
  const normalizedUrl = validateDownloadUrl(url);
  const platform = detectPlatform(normalizedUrl);
  const engine = await getYtDlpEngine();

  if (looksLikeDirectMedia(normalizedUrl)) {
    return {
      url: normalizedUrl,
      platform,
      title: path.basename(new URL(normalizedUrl).pathname),
      extractor: '',
      duration: 0,
      thumbnail: '',
      formats: [
        {
          id: 'direct',
          ext: path.extname(new URL(normalizedUrl).pathname).replace('.', '') || 'media',
          note: mediaLabelFromPath(normalizedUrl),
          resolution: mediaKindFromPath(normalizedUrl) === 'audio' ? '音频' : '',
          acodec: mediaKindFromPath(normalizedUrl) === 'audio' ? 'direct' : '',
          vcodec: mediaKindFromPath(normalizedUrl) === 'video' ? 'direct' : 'none'
        }
      ],
      subtitles: [],
      engineAvailable: engine.available,
      notice: '这是媒体直链，可以直接下载。'
    };
  }

  if (isXiaoyuzhouUrl(normalizedUrl)) {
    const episode = await resolveXiaoyuzhouEpisode(normalizedUrl);
    return {
      url: normalizedUrl,
      platform,
      title: episode.title || '',
      extractor: 'xiaoyuzhou',
      duration: episode.duration || 0,
      thumbnail: '',
      uploader: episode.podcastTitle || '',
      webpageUrl: episode.webpageUrl,
      formats: [
        {
          id: 'audio',
          ext: path.extname(new URL(episode.audioUrl).pathname).replace('.', '') || 'audio',
          note: '小宇宙音频',
          resolution: '音频',
          acodec: 'direct',
          vcodec: 'none'
        }
      ],
      subtitles: [],
      engineAvailable: true,
      notice: '已解析到小宇宙音频直链，可以下载。'
    };
  }

  if (isBilibiliUrl(normalizedUrl)) {
    try {
      return await analyzeBilibiliViaApi(normalizedUrl);
    } catch (error) {
      if (!engine.available) throw error;
      // Fall through to yt-dlp so B站短链或临时 API 波动仍有第二条路。
    }
  }

  if (!engine.available) {
    return {
      url: normalizedUrl,
      platform,
      title: looksLikeDirectMedia(normalizedUrl) ? path.basename(new URL(normalizedUrl).pathname) : '',
      extractor: '',
      duration: 0,
      thumbnail: '',
      formats: [],
      subtitles: [],
      engineAvailable: false,
      notice: '当前未启用 yt-dlp，只能下载直接视频文件链接。'
    };
  }

  const info = await runYtDlpJson(engine, ['--dump-single-json', '--no-playlist', '--skip-download', normalizedUrl]);
  return {
    url: normalizedUrl,
    platform,
    title: info.title || '',
    extractor: info.extractor_key || info.extractor || '',
    duration: info.duration || 0,
    thumbnail: info.thumbnail || '',
    uploader: info.uploader || info.channel || info.creator || '',
    webpageUrl: info.webpage_url || normalizedUrl,
    formats: summarizeFormats(info),
    subtitles: summarizeSubtitles(info),
    engineAvailable: true,
    notice: info.is_live ? '这是直播内容，下载和字幕能力可能受平台限制。' : ''
  };
}

function parseSrt(content) {
  const entries = [];
  const blocks = String(content || '').replace(/\r\n/g, '\n').split(/\n{2,}/);

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (!lines.length) continue;

    const timeIndex = lines.findIndex((line) => line.includes('-->'));
    if (timeIndex === -1) continue;

    const [startRaw, endRaw] = lines[timeIndex].split('-->').map((part) => part.trim());
    const textLines = lines.slice(timeIndex + 1).map(stripSubtitleTags).filter(Boolean);
    if (!textLines.length) continue;

    entries.push({
      start: parseTimestampToSeconds(startRaw),
      end: parseTimestampToSeconds(endRaw),
      text: textLines.join(' ')
    });
  }

  return entries;
}

function parseVtt(content) {
  const normalized = String(content || '')
    .replace(/\r\n/g, '\n')
    .replace(/^WEBVTT[^\n]*\n/i, '');
  return parseSrt(normalized);
}

function parseAss(content) {
  const entries = [];
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    if (!rawLine.startsWith('Dialogue:')) continue;
    const parts = rawLine.slice('Dialogue:'.length).split(',');
    if (parts.length < 10) continue;
    const start = parts[1];
    const end = parts[2];
    const text = stripSubtitleTags(parts.slice(9).join(',').replace(/\\N/g, ' '));
    if (!safeText(text)) continue;
    entries.push({
      start: parseTimestampToSeconds(start),
      end: parseTimestampToSeconds(end),
      text: safeText(text)
    });
  }
  return entries;
}

async function readTranscriptFile(filePath) {
  const content = await fsp.readFile(filePath, 'utf8');
  const ext = path.extname(filePath).toLowerCase();
  let entries = [];
  if (ext === '.srt') entries = parseSrt(content);
  if (ext === '.vtt') entries = parseVtt(content);
  if (ext === '.ass' || ext === '.ssa') entries = parseAss(content);

  if (!entries.length) {
    const body = stripSubtitleTags(content)
      .split(/\r?\n/)
      .map(safeText)
      .filter(Boolean)
      .join('\n');
    return {
      sourcePath: filePath,
      entries: body ? [{ start: 0, end: 0, text: body }] : []
    };
  }

  return {
    sourcePath: filePath,
    entries
  };
}

function transcriptToText(entries) {
  return entries
    .map((entry) => `${formatTimestampRange(entry.start, entry.end)}  ${entry.text}`)
    .join('\n');
}

function fileArtifact(filePath, type, label) {
  return {
    type,
    label,
    name: path.basename(filePath),
    path: filePath
  };
}

function addArtifact(job, artifact) {
  if (!artifact?.name) return;
  const exists = job.artifacts.some((item) => item.path === artifact.path);
  if (!exists) job.artifacts.push(artifact);
}

async function listFilesSince(before) {
  const after = await getDownloadFiles();
  return after.filter((file) => !before.has(file.name) || before.get(file.name) !== file.mtimeMs);
}

async function findSubtitleFiles(files) {
  return files
    .filter((file) => SUBTITLE_EXTENSIONS.has(path.extname(file.name).toLowerCase()))
    .map((file) => path.join(DOWNLOAD_DIR, file.name));
}

function pickPrimaryVideo(files) {
  return files.find((file) => VIDEO_EXTENSIONS.has(path.extname(file.name).toLowerCase())) || null;
}

function pickPrimaryMedia(files) {
  return files.find((file) => MEDIA_EXTENSIONS.has(path.extname(file.name).toLowerCase())) || null;
}

function runCommand(command, args, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(stderr.trim() || `${path.basename(command)} exited with code ${code}.`));
    });
  });
}

async function extractAudioForTranscription(job, videoPath) {
  const engine = await getYtDlpEngine();
  const ffmpegPath = engine.ffmpegPath || (await findExecutable('ffmpeg'));
  if (!ffmpegPath) {
    throw new Error('没有找到 ffmpeg，无法从视频中提取音频。');
  }

  const audioPath = await uniqueOutputPath(`${sanitizeFileName(extractReadableTitle(job.fileName) || `audio-${Date.now()}`)}.transcribe.m4a`);
  await runCommand(
    ffmpegPath,
    ['-y', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audioPath],
    { signal: job.controller.signal }
  );

  const stat = await fsp.stat(audioPath);
  if (stat.size > TRANSCRIBE_MAX_BYTES) {
    throw new Error('音频太长，当前版本暂不支持自动转写超过 24MB 的音频。');
  }
  return audioPath;
}

async function transcribeAudio(audioPath, job) {
  const config = aiConfig(job);
  if (!config.apiKey) {
    throw new Error('未配置 AI Token，无法进行 AI 语音转写。');
  }
  if (!config.canTranscribeLocalFiles) {
    throw new Error('千问的 OpenAI 兼容语音识别需要公网音频 URL，当前本地下载文件暂不能直接转写。请改用 OpenAI，或先关闭“无字幕时转写”。');
  }

  const form = new FormData();
  form.set('model', config.transcriptModel);
  form.set('response_format', 'verbose_json');
  form.set('timestamp_granularities[]', 'segment');
  form.set('file', await fs.openAsBlob(audioPath), path.basename(audioPath));

  const endpointPath = '/audio/transcriptions';
  const response = await fetch(aiEndpoint(config, endpointPath), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`
    },
    body: form
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(friendlyAiError(config, response.status, errorText.slice(0, 800), endpointPath));
  }

  const payload = await response.json();
  const segments = Array.isArray(payload.segments) ? payload.segments : [];
  if (segments.length) {
    return {
      sourcePath: audioPath,
      entries: segments
        .map((segment) => ({
          start: Number(segment.start || 0),
          end: Number(segment.end || 0),
          text: safeText(segment.text)
        }))
        .filter((entry) => entry.text)
    };
  }

  return {
    sourcePath: audioPath,
    entries: safeText(payload.text) ? [{ start: 0, end: 0, text: safeText(payload.text) }] : []
  };
}

async function writeTranscriptPdf(job, transcript) {
  if (!transcript.entries.length) return null;
  const baseName = sanitizeFileName(
    extractReadableTitle(job.fileName) || extractReadableTitle(path.basename(transcript.sourcePath)) || `transcript-${Date.now()}`
  );
  const outputPath = await uniqueOutputPath(`${baseName}.transcript.pdf`);
  await writeSimplePdf(outputPath, {
    title: `${baseName} 字幕文本`,
    sections: [
      {
        title: '完整字幕',
        body: transcriptToText(transcript.entries)
      }
    ]
  });
  return outputPath;
}

function localAnalysis(transcript, job) {
  const text = transcript.entries.map((entry) => entry.text).join('\n');
  const compact = safeText(text);
  const sampleEntries = transcript.entries.slice(0, 12);
  const duration = transcript.entries.at(-1)?.end || transcript.entries.at(-1)?.start || 0;
  const lines = [
    `平台：${job.platform || detectPlatform(job.url)}`,
    `视频文件：${job.fileName || '未识别'}`,
    `字幕来源：${path.basename(transcript.sourcePath)}`,
    `字幕条数：${transcript.entries.length}`,
    `估计时长：${formatTimestamp(duration)}`,
    '',
    '摘要',
    compact ? `${compact.slice(0, 420)}${compact.length > 420 ? '...' : ''}` : '没有可分析的文本。',
    '',
    '时间戳预览',
    ...sampleEntries.map((entry) => `${formatTimestampRange(entry.start, entry.end)}  ${entry.text}`)
  ];
  return lines.join('\n');
}

async function aiAnalysis(transcript, job) {
  const config = aiConfig(job);
  if (!config.apiKey) {
    return localAnalysis(transcript, job);
  }

  const text = transcriptToText(transcript.entries).slice(0, 80_000);
  const systemPrompt =
    '你是视频内容分析助手。请用中文输出，结构清晰，包含摘要、章节、关键观点、可行动事项和适合回看定位的时间戳。';
  const userPrompt = `视频链接：${job.url}\n平台：${job.platform}\n字幕文本：\n${text}`;

  if (config.provider === 'qwen') {
    return callAiChat(
      config,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      chooseAiModel(config, 'analysis', { textLength: text.length })
    );
  }

  const endpointPath = '/responses';
  const response = await fetch(aiEndpoint(config, endpointPath), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: chooseAiModel(config, 'analysis', { textLength: text.length }),
      input: [
        {
          role: 'system',
          content: systemPrompt
        },
        {
          role: 'user',
          content: userPrompt
        }
      ]
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(friendlyAiError(config, response.status, errorText.slice(0, 800), endpointPath));
  }

  const payload = await response.json();
  return responseOutputText(payload);
}

async function writeAnalysisPdf(job, transcript) {
  if (!transcript.entries.length) return null;
  const baseName = sanitizeFileName(extractReadableTitle(job.fileName) || `analysis-${Date.now()}`);
  const outputPath = await uniqueOutputPath(`${baseName}.analysis.pdf`);
  const analysis = await aiAnalysis(transcript, job);
  await writeSimplePdf(outputPath, {
    title: `${baseName} AI 分析`,
    sections: [
      {
        title: aiKey(job) ? `${aiConfig(job).label} 分析` : '本地分析',
        body: analysis || localAnalysis(transcript, job)
      }
    ]
  });
  return outputPath;
}

async function createTextArtifacts(job, files) {
  if (!job.options.transcriptPdf && !job.options.analysisPdf) return;

  markJob(job, { stage: 'Processing text assets', progress: Math.max(job.progress, 96) });
  const subtitlePaths = await findSubtitleFiles(files);
  let transcript = null;

  if (subtitlePaths.length) {
    transcript = await readTranscriptFile(subtitlePaths[0]);
  } else if (job.options.aiTranscript) {
    const primaryMedia = job.filePath || pickPrimaryMedia(files)?.name;
    const videoPath = path.isAbsolute(primaryMedia || '') ? primaryMedia : path.join(DOWNLOAD_DIR, primaryMedia || '');
    if (!primaryMedia) {
      addLog(job, '没有找到可用媒体文件，无法进行 AI 语音转写。');
      return;
    }

    addLog(job, '没有找到可用字幕，开始提取音频并进行 AI 语音转写。');
    const audioPath = await extractAudioForTranscription(job, videoPath);
    addArtifact(job, fileArtifact(audioPath, 'audio', '转写音频'));
    transcript = await transcribeAudio(audioPath, job);
  } else {
    addLog(job, '没有找到可用字幕，已跳过文本 PDF。');
    return;
  }

  if (!transcript.entries.length) {
    addLog(job, '字幕文件为空，已跳过文本 PDF。');
    return;
  }

  if (job.options.transcriptPdf) {
    const transcriptPdf = await writeTranscriptPdf(job, transcript);
    if (transcriptPdf) {
      addArtifact(job, fileArtifact(transcriptPdf, 'transcript-pdf', '字幕 PDF'));
      addLog(job, `Saved ${path.basename(transcriptPdf)}.`);
    }
  }

  if (job.options.analysisPdf) {
    const analysisPdf = await writeAnalysisPdf(job, transcript);
    if (analysisPdf) {
      addArtifact(job, fileArtifact(analysisPdf, 'analysis-pdf', '分析 PDF'));
      addLog(job, `Saved ${path.basename(analysisPdf)}.`);
    }
  }
}

async function downloadDirect(job, sourceUrl = job.url, preferredFileName = '') {
  addLog(job, 'Using built-in direct media downloader.');
  markJob(job, { stage: 'Connecting', status: 'downloading', progress: 1 });

  const response = await fetch(sourceUrl, {
    redirect: 'follow',
    signal: job.controller.signal,
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'video/*,audio/*,*/*;q=0.8'
    }
  });

  if (!response.ok || !response.body) {
    throw new Error(`The server returned HTTP ${response.status}.`);
  }

  const contentType = response.headers.get('content-type') || '';
  const finalUrl = response.url || sourceUrl;
  const directByName = looksLikeDirectMedia(finalUrl);
  const directByType = contentTypeLooksMedia(contentType);

  if (!directByName && !directByType) {
    throw new Error(
      'This does not look like a direct video or audio file. Install yt-dlp to download supported platform pages.'
    );
  }

  const disposition = response.headers.get('content-disposition') || '';
  const urlName = path.basename(new URL(finalUrl).pathname);
  const guessedExt = extFromContentType(contentType) || path.extname(urlName) || '.mp4';
  let fileName =
    preferredFileName && path.extname(preferredFileName)
      ? preferredFileName
      : fileNameFromDisposition(disposition) || urlName || `media-${Date.now()}${guessedExt}`;

  if (preferredFileName && !path.extname(preferredFileName)) {
    fileName = `${preferredFileName}${guessedExt}`;
  }

  try {
    fileName = decodeURIComponent(fileName);
  } catch {
    // Keep the raw filename when decoding fails.
  }

  fileName = sanitizeFileName(fileName);
  if (!path.extname(fileName)) {
    fileName += guessedExt;
  }

  const outputPath = await uniqueOutputPath(fileName);
  const totalBytes = Number(response.headers.get('content-length')) || 0;
  let downloadedBytes = 0;

  markJob(job, {
    stage: 'Downloading',
    totalBytes,
    downloadedBytes,
    fileName: path.basename(outputPath),
    filePath: outputPath
  });

  const source = Readable.fromWeb(response.body);
  source.on('data', (chunk) => {
    downloadedBytes += chunk.length;
    const progress = totalBytes > 0 ? Math.max(1, Math.min(99, (downloadedBytes / totalBytes) * 100)) : 0;
    markJob(job, { downloadedBytes, progress });
  });

  await pipeline(source, fs.createWriteStream(outputPath));
  markJob(job, {
    stage: 'Processing',
    progress: job.options.transcriptPdf || job.options.analysisPdf ? 96 : 100,
    downloadedBytes,
    totalBytes: totalBytes || downloadedBytes,
    fileName: path.basename(outputPath),
    filePath: outputPath
  });
  addArtifact(job, fileArtifact(outputPath, mediaKindFromPath(outputPath), mediaLabelFromPath(outputPath)));
  await createTextArtifacts(job, [
    {
      name: path.basename(outputPath),
      size: downloadedBytes,
      mtimeMs: Date.now(),
      modifiedAt: new Date().toISOString()
    }
  ]);
  markJob(job, {
    status: 'done',
    stage: 'Done',
    progress: 100,
    downloadedBytes,
    totalBytes: totalBytes || downloadedBytes,
    fileName: path.basename(outputPath),
    filePath: outputPath
  });
  addLog(job, `Saved ${path.basename(outputPath)}.`);
}

async function fetchBilibiliJson(url, referer, signal) {
  const response = await fetch(url, {
    redirect: 'follow',
    signal,
    headers: bilibiliHeaders(referer)
  });

  const textBody = await response.text();
  if (!response.ok) {
    throw new Error(`B站 API 返回 HTTP ${response.status}。`);
  }

  let payload;
  try {
    payload = JSON.parse(textBody);
  } catch {
    throw new Error('B站 API 返回了无法解析的数据。');
  }

  if (payload.code !== 0) {
    throw new Error(`B站 API 拒绝请求：${payload.message || payload.msg || payload.code}`);
  }

  return payload.data;
}

async function resolveBilibiliBvid(rawUrl, signal) {
  const directBvid = bilibiliBvid(rawUrl);
  if (directBvid) return { bvid: directBvid, webpageUrl: rawUrl };

  const response = await fetch(rawUrl, {
    redirect: 'follow',
    signal,
    headers: bilibiliHeaders()
  });
  const finalUrl = response.url || rawUrl;
  const redirectedBvid = bilibiliBvid(finalUrl);
  if (!redirectedBvid) {
    throw new Error('没有从 B 站链接里识别到 BV 号。');
  }

  return { bvid: redirectedBvid, webpageUrl: finalUrl };
}

async function resolveBilibiliPlayback(rawUrl, signal) {
  const { bvid, webpageUrl } = await resolveBilibiliBvid(rawUrl, signal);
  const referer = `https://www.bilibili.com/video/${bvid}/`;
  const viewUrl = `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;
  const view = await fetchBilibiliJson(viewUrl, referer, signal);
  const page = (view.pages || [])[0] || {};
  const cid = page.cid || view.cid;
  if (!cid) {
    throw new Error('B站 API 没有返回 cid，无法获取播放流。');
  }

  const playUrl =
    `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}` +
    `&cid=${encodeURIComponent(cid)}&qn=120&fnval=16&fnver=0&fourk=1`;
  const play = await fetchBilibiliJson(playUrl, referer, signal);
  return { bvid, webpageUrl, referer, view, play };
}

function bilibiliStreamUrl(stream) {
  return stream?.baseUrl || stream?.base_url || '';
}

function selectBilibiliVideoStream(play, quality = 'best') {
  const streams = [...(play?.dash?.video || [])].filter((stream) => bilibiliStreamUrl(stream));
  const targetHeight = Number(normalizeQualityOption(quality));
  const candidates = targetHeight ? streams.filter((stream) => Number(stream.height || 0) === targetHeight) : streams;
  candidates.sort((a, b) => {
    const heightDelta = Number(b.height || 0) - Number(a.height || 0);
    if (heightDelta) return heightDelta;
    const aAvc = /^avc/i.test(a.codecs || '') ? 1 : 0;
    const bAvc = /^avc/i.test(b.codecs || '') ? 1 : 0;
    if (aAvc !== bAvc) return bAvc - aAvc;
    return Number(b.bandwidth || 0) - Number(a.bandwidth || 0);
  });
  return candidates[0] || null;
}

function selectBilibiliAudioStream(play) {
  const streams = [...(play?.dash?.audio || [])].filter((stream) => bilibiliStreamUrl(stream));
  streams.sort((a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0));
  return streams[0] || null;
}

function summarizeBilibiliApiFormats(play) {
  const videoFormats = (play?.dash?.video || [])
    .filter((stream) => bilibiliStreamUrl(stream))
    .map((stream) => ({
      id: String(stream.id || ''),
      label: [stream.height ? `${stream.height}p` : '', stream.codecs || '', stream.mimeType || stream.mime_type || '']
        .filter(Boolean)
        .join(' · '),
      height: stream.height || 0,
      fps: Number.parseFloat(stream.frameRate || stream.frame_rate || '') || 0,
      ext: 'mp4',
      vcodec: stream.codecs || '',
      acodec: '',
      size: 0
    }));

  const audioFormats = (play?.dash?.audio || [])
    .filter((stream) => bilibiliStreamUrl(stream))
    .map((stream) => ({
      id: String(stream.id || 'audio'),
      label: `音频 · ${Math.round(Number(stream.bandwidth || 0) / 1000)} kbps`,
      height: 0,
      fps: 0,
      ext: 'm4a',
      vcodec: 'none',
      acodec: stream.codecs || 'mp4a',
      size: 0
    }));

  return [...videoFormats, ...audioFormats].slice(0, 16);
}

async function analyzeBilibiliViaApi(normalizedUrl) {
  const { bvid, webpageUrl, view, play } = await resolveBilibiliPlayback(normalizedUrl);
  return {
    url: normalizedUrl,
    platform: 'B站',
    title: view.title || bvid,
    extractor: 'bilibili-api',
    duration: view.duration || Math.round((play.timelength || 0) / 1000) || 0,
    thumbnail: view.pic || '',
    uploader: view.owner?.name || '',
    webpageUrl,
    formats: summarizeBilibiliApiFormats(play),
    subtitles: [],
    engineAvailable: true,
    notice: 'yt-dlp 被 B站 412 风控时，将自动改用 B站播放 API 下载并合并音视频。'
  };
}

async function downloadStreamToFile(job, sourceUrl, outputPath, { referer, label, startProgress, endProgress }) {
  markJob(job, { status: 'downloading', stage: label, progress: startProgress });
  const response = await fetch(sourceUrl, {
    redirect: 'follow',
    signal: job.controller.signal,
    headers: bilibiliHeaders(referer)
  });

  if (!response.ok || !response.body) {
    throw new Error(`${label} 失败：HTTP ${response.status}`);
  }

  const totalBytes = Number(response.headers.get('content-length')) || 0;
  const baseBytes = job.downloadedBytes || 0;
  let downloadedBytes = 0;
  markJob(job, {
    totalBytes: job.totalBytes + totalBytes,
    downloadedBytes: baseBytes
  });

  const source = Readable.fromWeb(response.body);
  source.on('data', (chunk) => {
    downloadedBytes += chunk.length;
    const streamProgress = totalBytes > 0 ? downloadedBytes / totalBytes : 0;
    markJob(job, {
      downloadedBytes: baseBytes + downloadedBytes,
      progress: Math.max(startProgress, Math.min(endProgress, startProgress + (endProgress - startProgress) * streamProgress))
    });
  });

  await pipeline(source, fs.createWriteStream(outputPath));
  markJob(job, {
    downloadedBytes: baseBytes + downloadedBytes,
    progress: endProgress
  });
  return downloadedBytes;
}

async function runFfmpeg(job, ffmpegPath, args, label) {
  return new Promise((resolve, reject) => {
    markJob(job, { stage: label, progress: Math.max(job.progress, 88) });
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    job.child = child;
    let stderr = '';

    const abort = () => child.kill('SIGTERM');
    job.controller.signal.addEventListener('abort', abort, { once: true });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      job.child = null;
      job.controller.signal.removeEventListener('abort', abort);
      if (job.status === 'canceled' || job.controller.signal.aborted) {
        resolve();
        return;
      }
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}.`));
    });
  });
}

async function downloadBilibiliViaApi(job, engine) {
  if (!engine.ffmpegPath) {
    throw new Error('B站 API 下载需要 ffmpeg 合并音视频，但当前没有找到 ffmpeg。');
  }

  addLog(job, 'Using Bilibili API fallback for this link.');
  markJob(job, { status: 'downloading', stage: '解析 B站播放地址', progress: 2 });

  const { bvid, referer, view, play } = await resolveBilibiliPlayback(job.url, job.controller.signal);
  const title = sanitizeFileName(view.title || `bilibili-${bvid}`);
  const tmpBase = path.join(DOWNLOAD_DIR, `.bilibili-${job.id}`);
  const tempVideo = `${tmpBase}-video.m4s.part`;
  const tempAudio = `${tmpBase}-audio.m4s.part`;
  const tempFiles = [tempVideo, tempAudio];
  const outputPath = await uniqueOutputPath(`${title} [${bvid}].${job.options.formatMode === 'audio' ? 'm4a' : 'mp4'}`);
  const outputName = path.basename(outputPath);

  try {
    const audio = selectBilibiliAudioStream(play);
    if (!audio) {
      throw new Error('B站播放 API 没有返回可下载音频流。');
    }

    markJob(job, {
      fileName: outputName,
      filePath: outputPath
    });

    if (job.options.formatMode === 'audio') {
      addLog(job, 'Downloading Bilibili audio stream.');
      await downloadStreamToFile(job, bilibiliStreamUrl(audio), tempAudio, {
        referer,
        label: '下载 B站音频流',
        startProgress: 5,
        endProgress: 85
      });
      addLog(job, 'Merging audio container with ffmpeg.');
      await runFfmpeg(job, engine.ffmpegPath, ['-y', '-i', tempAudio, '-vn', '-c', 'copy', outputPath], '封装音频');
    } else {
      const video = selectBilibiliVideoStream(play, job.options.quality);
      if (!video) {
        const requestedHeight = requestedQualityHeight(job.options);
        throw new Error(
          requestedHeight
            ? `B站播放 API 没有返回 ${requestedHeight}p 视频流。高画质通常需要 B站登录态、会员权限，或改用 yt-dlp 携带浏览器 cookies。`
            : 'B站播放 API 没有返回可下载视频流。'
        );
      }

      addLog(
        job,
        `Selected Bilibili streams: ${video.height || 'unknown'}p video + ${Math.round(Number(audio.bandwidth || 0) / 1000)} kbps audio.`
      );
      await downloadStreamToFile(job, bilibiliStreamUrl(video), tempVideo, {
        referer,
        label: '下载 B站视频流',
        startProgress: 5,
        endProgress: 62
      });
      await downloadStreamToFile(job, bilibiliStreamUrl(audio), tempAudio, {
        referer,
        label: '下载 B站音频流',
        startProgress: 62,
        endProgress: 86
      });
      addLog(job, 'Merging Bilibili video and audio with ffmpeg.');
      await runFfmpeg(
        job,
        engine.ffmpegPath,
        ['-y', '-i', tempVideo, '-i', tempAudio, '-c', 'copy', '-movflags', '+faststart', outputPath],
        '合并音视频'
      );
    }

    if (job.status === 'canceled') return;

    const stat = await fsp.stat(outputPath);
    markJob(job, {
      stage: 'Processing',
      progress: job.options.transcriptPdf || job.options.analysisPdf ? 96 : 100,
      downloadedBytes: stat.size,
      totalBytes: stat.size,
      fileName: outputName,
      filePath: outputPath
    });
    addArtifact(job, fileArtifact(outputPath, mediaKindFromPath(outputPath), mediaLabelFromPath(outputPath)));
    await createTextArtifacts(job, [
      {
        name: outputName,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        modifiedAt: stat.mtime.toISOString()
      }
    ]);
    markJob(job, {
      status: 'done',
      stage: 'Done',
      progress: 100,
      downloadedBytes: stat.size,
      totalBytes: stat.size,
      fileName: outputName,
      filePath: outputPath
    });
    addLog(job, `Saved ${outputName}.`);
  } finally {
    await Promise.all(
      tempFiles.map(async (filePath) => {
        try {
          await fsp.unlink(filePath);
        } catch {
          // Temp cleanup best effort.
        }
      })
    );
  }
}

function isUploadVideoFile(file) {
  if (!file || typeof file !== 'object' || typeof file.stream !== 'function') return false;
  const type = String(file.type || '').toLowerCase();
  const extension = path.extname(file.name || '').toLowerCase();
  return type.startsWith('video/') || VIDEO_EXTENSIONS.has(extension);
}

async function saveUploadedVideoFile(file, id) {
  await ensureDownloadDir();
  const originalName = sanitizeFileName(file.name || `uploaded-video-${Date.now()}.mp4`);
  const extension = path.extname(originalName) || extFromContentType(file.type || '') || '.mp4';
  const uploadPath = path.join(DOWNLOAD_DIR, `.upload-${id}${extension}`);
  await pipeline(Readable.fromWeb(file.stream()), fs.createWriteStream(uploadPath));
  return { uploadPath, originalName, size: Number(file.size || 0) };
}

async function extractAudioFromUploadedVideo(job, uploadPath, originalName) {
  try {
    const engine = await getYtDlpEngine();
    const ffmpegPath = engine.ffmpegPath || (await findExecutable('ffmpeg'));
    if (!ffmpegPath) {
      throw new Error('没有找到 ffmpeg，无法从上传视频中提取音频。');
    }

    const baseName = sanitizeFileName(extractReadableTitle(originalName) || path.parse(originalName).name || `uploaded-audio-${Date.now()}`);
    const outputPath = await uniqueOutputPath(`${baseName}.m4a`);
    const outputName = path.basename(outputPath);

    addLog(job, `Received local video: ${originalName}.`);
    addLog(job, 'Extracting audio with ffmpeg.');
    markJob(job, {
      status: 'downloading',
      stage: '提取音频',
      progress: 15,
      fileName: outputName,
      filePath: outputPath
    });

    await runFfmpeg(
      job,
      ffmpegPath,
      ['-y', '-i', uploadPath, '-vn', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outputPath],
      '提取音频'
    );

    if (job.status === 'canceled' || job.controller.signal.aborted) return;

    const stat = await fsp.stat(outputPath);
    markJob(job, {
      status: 'done',
      stage: 'Done',
      progress: 100,
      downloadedBytes: stat.size,
      totalBytes: stat.size,
      fileName: outputName,
      filePath: outputPath
    });
    addArtifact(job, fileArtifact(outputPath, 'audio', '音频'));
    addLog(job, `Saved ${outputName}.`);
  } finally {
    try {
      await fsp.unlink(uploadPath);
    } catch {
      // Uploaded temp cleanup best effort.
    }
  }
}

function parseYtDlpLine(job, line) {
  const trimmed = line.trim();
  if (!trimmed) return;

  const progressMatch = trimmed.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
  if (progressMatch) {
    markJob(job, {
      stage: 'Downloading',
      progress: Math.min(99, Number(progressMatch[1]))
    });
    return;
  }

  if (trimmed.includes('[Merger]') || trimmed.includes('[ExtractAudio]') || trimmed.includes('[VideoConvertor]')) {
    markJob(job, { stage: 'Processing', progress: Math.max(job.progress, 96) });
    addLog(job, trimmed);
    return;
  }

  if (
    trimmed.includes('[download] Destination:') ||
    trimmed.includes('[download] 100%') ||
    trimmed.startsWith('[info]')
  ) {
    addLog(job, trimmed);
  }
}

function shouldRetryYoutubeWithAndroid(errorText) {
  return /HTTP Error 403|403:\s*Forbidden|SABR|PO Token|missing a url|Sign in to confirm/i.test(String(errorText || ''));
}

function youtubeAndroidFallbackFormat() {
  return '18/best[ext=mp4][vcodec!=none][acodec!=none]/best';
}

function videoFormatSelector(options, { youtubeAndroidFallback = false } = {}) {
  const quality = normalizeQualityOption(options.quality);
  if (youtubeAndroidFallback) {
    return quality === 'best'
      ? '18/best[ext=mp4][vcodec!=none][acodec!=none]/best'
      : `bv*[height=${quality}]+ba/b[height=${quality}]/best[height=${quality}]`;
  }
  return quality === 'best'
    ? 'bv*+ba/b'
    : `bv*[height=${quality}]+ba/b[height=${quality}]/best[height=${quality}]`;
}

function ytDlpFormatArgs(options, { youtubeAndroidFallback = false } = {}) {
  if (options.formatMode === 'audio') {
    return [
      '-x',
      '--audio-format',
      'm4a',
      '-f',
      youtubeAndroidFallback ? youtubeAndroidFallbackFormat() : 'ba/bestaudio/b'
    ];
  }

  return [
    '--merge-output-format',
    'mp4',
    '-f',
    videoFormatSelector(options, { youtubeAndroidFallback })
  ];
}

async function downloadWithYtDlp(job, engine) {
  addLog(job, 'Using yt-dlp for this link.');
  markJob(job, { status: 'downloading', stage: 'Starting yt-dlp', progress: 1 });

  const before = new Map((await getDownloadFiles()).map((file) => [file.name, file.mtimeMs]));
  const buildArgs = ({ youtubeAndroidFallback = false } = {}) => {
    const args = [
      ...engine.argsPrefix,
      '--newline',
      '--no-playlist',
      '--restrict-filenames',
      '-P',
      DOWNLOAD_DIR,
      '-o',
      '%(title).180B [%(id)s].%(ext)s'
    ];

    if (youtubeAndroidFallback) {
      args.push('--no-continue', '--extractor-args', 'youtube:player_client=android');
    } else {
      args.push('--user-agent', USER_AGENT);
    }

    if (isBilibiliUrl(job.url) && job.options.useCookies) {
      addLog(job, 'Using Chrome browser cookies for Bilibili high quality streams.');
      args.push('--cookies-from-browser', process.env.BROWSER_COOKIES || 'chrome');
    } else if (isBilibiliUrl(job.url)) {
      addLog(job, 'Not using browser cookies. Enable 使用登录态 if high quality requires Bilibili login.');
    }

    args.push(...ytDlpFormatArgs(job.options, { youtubeAndroidFallback }));

    if (job.options.transcriptPdf || job.options.analysisPdf) {
      args.push(
        '--write-subs',
        '--write-auto-subs',
        '--sub-langs',
        job.options.subtitleLangs,
        '--convert-subs',
        'srt'
      );
    }

    if (engine.ffmpegPath) {
      args.push('--ffmpeg-location', engine.ffmpegPath);
    }

    args.push(job.url);
    return args;
  };

  const runAttempt = (args) => new Promise((resolve, reject) => {
    const child = spawn(engine.command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    job.child = child;
    let stderr = '';

    const handleOutput = (chunk) => {
      chunk
        .toString()
        .split(/\r?\n/)
        .forEach((line) => parseYtDlpLine(job, line));
    };

    child.stdout.on('data', handleOutput);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      handleOutput(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      job.child = null;
      if (job.status === 'canceled') {
        resolve();
        return;
      }
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(stderr.trim() || `yt-dlp exited with code ${code}.`));
    });
  });

  try {
    if (isYoutubeUrl(job.url)) {
      addLog(job, 'Using YouTube Android client fallback first to avoid web bot verification.');
      markJob(job, { stage: 'Starting YouTube fallback', progress: Math.max(job.progress, 1) });
      await runAttempt(buildArgs({ youtubeAndroidFallback: true }));
    } else {
      await runAttempt(buildArgs());
    }
  } catch (error) {
    if (isYoutubeUrl(job.url) && shouldRetryYoutubeWithAndroid(error.message)) {
      addLog(job, 'YouTube returned 403/SABR. Retrying with Android client fallback without desktop user-agent.');
      markJob(job, { stage: 'Retrying YouTube fallback', progress: Math.max(job.progress, 1) });
      await runAttempt(buildArgs({ youtubeAndroidFallback: true }));
    } else {
      throw error;
    }
  }

  if (job.status === 'canceled') return;

  const changedFiles = await listFilesSince(before);
  const after = changedFiles.length ? changedFiles : await getDownloadFiles();
  const primaryMedia = pickPrimaryMedia(after);
  const changed = primaryMedia || after.find((file) => !TEXT_ARTIFACT_EXTENSIONS.has(path.extname(file.name).toLowerCase()));
  const fileName = changed ? changed.name : after[0]?.name || '';
  const filePath = fileName ? path.join(DOWNLOAD_DIR, fileName) : '';

  markJob(job, {
    stage: 'Processing',
    progress: 96,
    fileName,
    filePath
  });
  if (filePath) addArtifact(job, fileArtifact(filePath, mediaKindFromPath(filePath), mediaLabelFromPath(filePath)));

  await createTextArtifacts(job, changedFiles.length ? changedFiles : after);

  markJob(job, {
    status: 'done',
    stage: 'Done',
    progress: 100,
    fileName,
    filePath
  });
  addLog(job, fileName ? `Saved ${fileName}.` : 'Download finished.');
}

async function runDownload(job) {
  try {
    await ensureDownloadDir();
    const ytdlpEngine = await getYtDlpEngine();

    if (isXiaoyuzhouUrl(job.url)) {
      const episode = await resolveXiaoyuzhouEpisode(job.url);
      const extension = path.extname(new URL(episode.audioUrl).pathname) || '.m4a';
      const baseName = sanitizeFileName([episode.podcastTitle, episode.title].filter(Boolean).join(' - ') || `xiaoyuzhou-${Date.now()}`);
      await downloadDirect(job, episode.audioUrl, `${baseName}${extension}`);
      return;
    }

    if (looksLikeDirectMedia(job.url)) {
      await downloadDirect(job);
      return;
    }

    if (isBilibiliUrl(job.url)) {
      if (ytdlpEngine.available) {
        try {
          addLog(job, 'Trying yt-dlp first for Bilibili high quality download.');
          await downloadWithYtDlp(job, ytdlpEngine);
          return;
        } catch (error) {
          addLog(job, `B站 yt-dlp high quality attempt failed: ${error.message || String(error)}`);
          if (requestedQualityHeight(job.options)) throw error;
        }
      }

      try {
        await downloadBilibiliViaApi(job, ytdlpEngine);
        return;
      } catch (error) {
        addLog(job, `B站 API fallback failed: ${error.message || String(error)}`);
        throw error;
      }
    }

    if (ytdlpEngine.available) {
      await downloadWithYtDlp(job, ytdlpEngine);
      return;
    }

    await downloadDirect(job);
  } catch (error) {
    if (job.controller.signal.aborted || job.status === 'canceled') {
      markJob(job, { status: 'canceled', stage: 'Canceled', progress: job.progress });
      addLog(job, 'Canceled.');
      return;
    }

    markJob(job, {
      status: 'error',
      stage: 'Error',
      error: error.message || String(error)
    });
    addLog(job, error.message || String(error));
  }
}

async function createJob(req, res) {
  const body = await readJson(req);
  const url = validateDownloadUrl(body.url);
  const options = normalizeOptions(body.options);
  const requestAiConfig = aiConfigFromRequest(req);
  const id = crypto.randomUUID();
  const job = {
    id,
    url,
    platform: detectPlatform(url),
    options,
    artifacts: [],
    status: 'queued',
    stage: 'Queued',
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    fileName: '',
    filePath: '',
    error: '',
    logs: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
    controller: new AbortController(),
    child: null,
    aiProvider: requestAiConfig.provider,
    aiApiKey: requestAiConfig.apiKey,
    aiBaseUrl: requestAiConfig.baseUrl,
    aiModel: requestAiConfig.model
  };

  jobs.set(id, job);
  addLog(job, 'Queued.');
  setImmediate(() => runDownload(job));
  json(res, 202, publicJob(job));
}

async function createUploadAudioJob(req, res) {
  const form = await readMultipartForm(req);
  const file = form.get('video') || form.get('file');
  if (!isUploadVideoFile(file)) {
    throw new Error('请选择一个本地视频文件。');
  }

  const id = crypto.randomUUID();
  const originalName = sanitizeFileName(file.name || `uploaded-video-${Date.now()}.mp4`);
  const job = {
    id,
    url: `upload:${originalName}`,
    platform: '本地上传',
    options: {
      transcriptPdf: false,
      analysisPdf: false,
      aiTranscript: false,
      formatMode: 'audio',
      subtitleLangs: DEFAULT_SUBTITLE_LANGS
    },
    artifacts: [],
    status: 'queued',
    stage: '保存上传文件',
    progress: 5,
    downloadedBytes: 0,
    totalBytes: Number(file.size || 0),
    fileName: '',
    filePath: '',
    error: '',
    logs: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
    controller: new AbortController(),
    child: null,
    aiProvider: 'openai',
    aiApiKey: '',
    aiBaseUrl: '',
    aiModel: ''
  };

  jobs.set(id, job);
  addLog(job, 'Queued local video audio extraction.');

  let upload;
  try {
    upload = await saveUploadedVideoFile(file, id);
  } catch (error) {
    markJob(job, {
      status: 'error',
      stage: 'Error',
      error: error.message || String(error)
    });
    addLog(job, error.message || String(error));
    json(res, 400, publicJob(job));
    return;
  }

  markJob(job, {
    status: 'queued',
    stage: '等待提取音频',
    progress: 10,
    downloadedBytes: upload.size || Number(file.size || 0),
    totalBytes: upload.size || Number(file.size || 0)
  });
  setImmediate(() => {
    extractAudioFromUploadedVideo(job, upload.uploadPath, upload.originalName).catch((error) => {
      if (job.controller.signal.aborted || job.status === 'canceled') {
        markJob(job, { status: 'canceled', stage: 'Canceled', progress: job.progress });
        addLog(job, 'Canceled.');
        return;
      }
      markJob(job, {
        status: 'error',
        stage: 'Error',
        error: error.message || String(error)
      });
      addLog(job, error.message || String(error));
    });
  });
  json(res, 202, publicJob(job));
}

async function cancelJob(req, res, id) {
  const job = jobs.get(id);
  if (!job) {
    json(res, 404, { error: 'Job not found.' });
    return;
  }

  if (['done', 'error', 'canceled'].includes(job.status)) {
    json(res, 200, publicJob(job));
    return;
  }

  markJob(job, { status: 'canceled', stage: 'Canceling' });
  job.controller.abort();
  if (job.child) {
    job.child.kill('SIGTERM');
  }
  addLog(job, 'Cancel requested.');
  json(res, 200, publicJob(job));
}

async function analyze(req, res) {
  const body = await readJson(req);
  const payload = await analyzeUrl(body.url);
  json(res, 200, payload);
}

async function discover(req, res) {
  const body = await readJson(req, 20 * 1024 * 1024);
  const payload = await discoverSources(body, aiContextFromRequest(req));
  json(res, 200, payload);
}

function normalizeChatState(state = {}) {
  if (!state || typeof state !== 'object') return {};
  const options = state.options && typeof state.options === 'object' ? state.options : {};
  return {
    currentUrl: safeText(state.currentUrl).slice(0, 600),
    provider: safeText(state.provider).slice(0, 40),
    model: safeText(state.model).slice(0, 80),
    baseUrlSet: Boolean(state.baseUrlSet),
    aiConfigured: Boolean(state.aiConfigured),
    analysisPlatform: safeText(state.analysisPlatform).slice(0, 80),
    analysisTitle: safeText(state.analysisTitle).slice(0, 240),
    analysisMeta: safeText(state.analysisMeta).slice(0, 180),
    jobStage: safeText(state.jobStage).slice(0, 120),
    options: {
      formatMode: options.formatMode === 'audio' ? 'audio' : 'best',
      transcriptPdf: options.transcriptPdf !== false,
      analysisPdf: Boolean(options.analysisPdf),
      aiTranscript: Boolean(options.aiTranscript)
    }
  };
}

function chatStatePrompt(state) {
  const lines = [];
  if (state.provider || state.model) {
    lines.push(`AI 配置：${[state.provider, state.model].filter(Boolean).join(' · ') || '已配置'}`);
  }
  if (state.currentUrl) lines.push(`链接输入框：${state.currentUrl}`);
  if (state.analysisTitle) {
    lines.push(`最近分析结果：${[state.analysisPlatform, state.analysisTitle, state.analysisMeta].filter(Boolean).join(' · ')}`);
  }
  if (state.jobStage) lines.push(`当前任务状态：${state.jobStage}`);

  const optionParts = [
    state.options?.formatMode === 'audio' ? '只保存音频' : '保存视频/最佳格式',
    state.options?.transcriptPdf ? '字幕 PDF 开' : '字幕 PDF 关',
    state.options?.analysisPdf ? 'AI 分析 PDF 开' : 'AI 分析 PDF 关',
    state.options?.aiTranscript ? '无字幕转写开' : '无字幕转写关'
  ];
  lines.push(`下载选项：${optionParts.join('，')}`);

  return lines.length
    ? ['当前页面状态（来自用户这个网页窗口，不是长期记忆）：', ...lines.map((line) => `- ${line}`)].join('\n')
    : '';
}

function chatHistoryPrompt(history) {
  if (!history.length) return '';
  const roleLabel = (role) => (role === 'user' ? '用户' : '助手');
  const lines = history.map((item, index) => `${index + 1}. ${roleLabel(item.role)}：${item.content}`);
  return [
    '以下是当前对话窗口最近的上文，按时间从旧到新排列。',
    '回答当前问题时必须先理解这段上文；用户说“刚才、前面、上文、这个、那个、你不看上下文吗”时，直接沿着这里的最近话题接住，不要要求用户重新说明。',
    ...lines
  ].join('\n');
}

async function chat(req, res) {
  const body = await readJson(req, 1024 * 1024);
  const message = safeText(body.message || '');
  if (!message) {
    throw new Error('请输入要问 AI 的内容。');
  }

  const history = Array.isArray(body.history)
    ? body.history
        .filter((item) => ['user', 'assistant'].includes(item?.role) && safeText(item?.content))
        .slice(-20)
        .map((item) => ({
          role: item.role,
          content: safeText(item.content).slice(0, 1200)
        }))
    : [];

  const state = normalizeChatState(body.state);
  const statePrompt = chatStatePrompt(state);
  const historyPrompt = chatHistoryPrompt(history);

  const context = aiContextFromRequest(req);
  const config = aiConfig(context);
  if (!config.apiKey) {
    throw new Error('AI 未配置：请先在右侧 AI 配置里保存 Token。');
  }

  const model = chooseAiModel(config, 'analysis', { textLength: message.length });
  const conversationMessages = [
    {
      role: 'system',
      content: [
        '你是“视频下载器”的内置对话助手，运行在用户自己的本地网页工具里。',
        '',
        '你的定位：',
        '- 你不是通用闲聊机器人，而是一个会理解下载、找来源、音频提取、字幕 PDF、AI 分析 PDF、Token/Base URL/模型配置的产品助手。',
        '- 用户是中文母语者。始终用自然、简洁、具体的中文回答，像一个靠谱的工具搭子，不要官腔，不要长篇免责声明。',
        '- 用户问“你是谁”时，要说明你是这个本地视频下载器里的 AI 助手，可以帮他把自然语言请求转成下载/分析/找来源动作。',
        '',
        '上下文规则：',
        '- 你会收到最近几轮对话历史。回答时必须结合这些历史，不要假装看不到前文。',
        '- 如果用户说“刚才”“前面”“你没记住吗”“这个/那个”，优先回看历史里的最近指代。',
        '- 如果用户质疑“你不看上下文吗”，先直接接住上一轮语境，说清你理解到的指代，再继续回答，不要反问是哪件事。',
        '- 如果历史不足以判断，直接说缺哪一项，而不是编造。',
        '',
        '能力边界：',
        '- 你可以解释怎么使用这个工具、怎么填写 URL/Token/模型、为什么某个平台失败、下一步该怎么试。',
        '- 你不能假装已经执行下载、分析、转写或联网搜索；真正执行动作由网页工具完成。',
        '- 如果用户给了明确链接和动作，帮他把意图说清楚，例如“下载视频”“只下音频”“生成分析 PDF”。',
        '- 如果用户没有链接，但给了图片、视频截图、标题片段或模糊描述，默认理解为“先找视频来源”，不要一上来要求必须提供链接。',
        '- 如果用户要求“思考/判断/帮我选”，先说明你会根据现有上下文、截图/描述、候选来源和可下载性来判断，再给下一步建议。',
        '',
        '回答风格：',
        '- 优先 1 到 3 句话。复杂问题可以用短列表。',
        '- 不要输出原始接口 JSON、代码栈、英文错误堆栈。',
        '- 遇到配置问题时，直接指出应该检查 Token、URL/Base URL、模型权限、是否把 /chat/completions 填进了 Base URL。',
        '- 不要说“作为 AI 语言模型”。'
      ].join('\n')
    },
    ...(statePrompt ? [{ role: 'system', content: statePrompt }] : []),
    ...(historyPrompt ? [{ role: 'system', content: historyPrompt }] : []),
    ...history,
    {
      role: 'user',
      content: message
    }
  ];

  const reply = await callAiChat(
    config,
    conversationMessages,
    model
  );

  json(res, 200, {
    provider: config.provider,
    model,
    reply: reply || '我没有拿到模型回复。'
  });
}

async function status(res) {
  const ytdlpEngine = await getYtDlpEngine({ fresh: true });
  json(res, 200, {
    downloadDir: DOWNLOAD_DIR,
    ytdlp: {
      available: ytdlpEngine.available,
      source: ytdlpEngine.source,
      path: ytdlpEngine.path,
      ffmpegAvailable: Boolean(ytdlpEngine.ffmpegPath),
      ffmpegPath: ytdlpEngine.ffmpegPath
    },
    ai: {
      analysisAvailable: Boolean(process.env.OPENAI_API_KEY || process.env.DASHSCOPE_API_KEY),
      acceptsRequestToken: true,
      providers: {
        openai: {
          label: 'OpenAI',
          baseUrl: OPENAI_BASE_URL,
          analysisModel: OPENAI_ANALYSIS_MODEL,
          discoveryModel: OPENAI_DISCOVERY_MODEL,
          transcriptModel: OPENAI_TRANSCRIBE_MODEL,
          canTranscribeLocalFiles: true
        },
        qwen: {
          label: '千问',
          baseUrl: QWEN_BASE_URL,
          analysisModel: QWEN_ANALYSIS_MODEL,
          discoveryModel: QWEN_DISCOVERY_MODEL,
          transcriptModel: 'qwen3-asr-flash',
          canTranscribeLocalFiles: false
        }
      },
      analysisModel: OPENAI_ANALYSIS_MODEL,
      transcriptModel: OPENAI_TRANSCRIBE_MODEL
    },
    activeJobs: [...jobs.values()].filter((job) => ['queued', 'downloading'].includes(job.status)).length
  });
}

async function serveFileDownload(res, fileName) {
  await ensureDownloadDir();
  const safeName = path.basename(fileName);
  const resolved = path.resolve(DOWNLOAD_DIR, safeName);

  if (resolved !== DOWNLOAD_DIR && !resolved.startsWith(`${DOWNLOAD_DIR}${path.sep}`)) {
    json(res, 403, { error: 'Forbidden.' });
    return;
  }

  let stat;
  try {
    stat = await fsp.stat(resolved);
  } catch {
    json(res, 404, { error: 'File not found.' });
    return;
  }

  const asciiFallback = safeName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '');
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
  });
  fs.createReadStream(resolved).pipe(res);
}

function mimeType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml'
  };
  return types[extension] || 'application/octet-stream';
}

async function serveStatic(req, res, parsedUrl) {
  const pathname = decodeURIComponent(parsedUrl.pathname);
  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_DIR, relativePath);

  if (resolved !== PUBLIC_DIR && !resolved.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    json(res, 403, { error: 'Forbidden.' });
    return;
  }

  try {
    const stat = await fsp.stat(resolved);
    if (!stat.isFile()) {
      text(res, 404, 'Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': mimeType(resolved),
      'Content-Length': stat.size,
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(resolved).pipe(res);
  } catch {
    text(res, 404, 'Not found');
  }
}

async function handle(req, res) {
  try {
    if (!checkLocalAccess(req, res)) return;
    const parsedUrl = new URL(req.url, `http://${req.headers.host || HOST}`);
    const pathname = decodeURIComponent(parsedUrl.pathname);

    if (await libraryService.handle(req, res, pathname)) return;

    if (req.method === 'GET' && pathname === '/api/status') {
      await status(res);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/download') {
      await createJob(req, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/upload-audio') {
      await createUploadAudioJob(req, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/analyze') {
      await analyze(req, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/discover') {
      await discover(req, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/chat') {
      await chat(req, res);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/jobs/')) {
      const id = pathname.split('/').at(-1);
      const job = jobs.get(id);
      json(res, job ? 200 : 404, job ? publicJob(job) : { error: 'Job not found.' });
      return;
    }

    if (req.method === 'POST' && pathname.startsWith('/api/jobs/') && pathname.endsWith('/cancel')) {
      const id = pathname.split('/').at(-2);
      await cancelJob(req, res, id);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/downloads') {
      json(res, 200, { files: await getDownloadFiles() });
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/files/')) {
      await serveFileDownload(res, pathname.replace('/api/files/', ''));
      return;
    }

    if (req.method === 'GET') {
      await serveStatic(req, res, parsedUrl);
      return;
    }

    json(res, 405, { error: 'Method not allowed.' });
  } catch (error) {
    json(res, 400, { error: error.message || String(error) });
  }
}

function start(port, attemptsLeft = 10) {
  const server = http.createServer(handle);

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE' && attemptsLeft > 0) {
      start(port + 1, attemptsLeft - 1);
      return;
    }
    console.error(error);
    process.exitCode = 1;
  });

  server.listen(port, HOST, async () => {
    await ensureDownloadDir();
    console.log(`Video downloader running at http://${HOST}:${port}`);
    console.log(`Downloads folder: ${DOWNLOAD_DIR}`);
  });
}

start(DEFAULT_PORT, process.env.PORT ? 0 : 10);
