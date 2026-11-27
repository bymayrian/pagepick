const form = document.querySelector('#downloadForm');
const chatForm = document.querySelector('#chatForm');
const chatInput = document.querySelector('#chatInput');
const chatSendButton = document.querySelector('#chatSendButton');
const chatMessages = document.querySelector('#chatMessages');
const chatPanel = document.querySelector('.chat-panel');
const chatImageInput = document.querySelector('#chatImageInput');
const chatVideoInput = document.querySelector('#chatVideoInput');
const chatAttachButton = document.querySelector('#chatAttachButton');
const chatVideoButton = document.querySelector('#chatVideoButton');
const chatAttachmentPreview = document.querySelector('#chatAttachmentPreview');
const urlInput = document.querySelector('#urlInput');
const analyzeButton = document.querySelector('#analyzeButton');
const downloadButton = document.querySelector('#downloadButton');
const cancelButton = document.querySelector('#cancelButton');
const refreshButton = document.querySelector('#refreshButton');
const engineStatus = document.querySelector('#engineStatus');
const aiStatus = document.querySelector('#aiStatus');
const settingsOpenButton = document.querySelector('#settingsOpenButton');
const settingsOverlay = document.querySelector('#settingsOverlay');
const settingsPanel = document.querySelector('#settingsPanel');
const settingsBody = document.querySelector('#settingsBody');
const settingsToggleButton = document.querySelector('#settingsToggleButton');
const providerInputs = [...document.querySelectorAll('input[name="aiProvider"]')];
const tokenInput = document.querySelector('#tokenInput');
const baseUrlInput = document.querySelector('#baseUrlInput');
const modelPresetSelect = document.querySelector('#modelPresetSelect');
const modelInput = document.querySelector('#modelInput');
const toggleTokenButton = document.querySelector('#toggleTokenButton');
const testAiButton = document.querySelector('#testAiButton');
const saveTokenButton = document.querySelector('#saveTokenButton');
const clearTokenButton = document.querySelector('#clearTokenButton');
const tokenHint = document.querySelector('#tokenHint');
const configStatus = document.querySelector('#configStatus');
const engineNotice = document.querySelector('#engineNotice');
const downloadDir = document.querySelector('#downloadDir');
const transcriptPdfOption = document.querySelector('#transcriptPdfOption');
const analysisPdfOption = document.querySelector('#analysisPdfOption');
const aiTranscriptOption = document.querySelector('#aiTranscriptOption');
const qualitySelect = document.querySelector('#qualitySelect');
const useCookiesOption = document.querySelector('#useCookiesOption');
const analysisCard = document.querySelector('#analysisCard');
const analysisPlatform = document.querySelector('#analysisPlatform');
const analysisTitle = document.querySelector('#analysisTitle');
const analysisMeta = document.querySelector('#analysisMeta');
const analysisTags = document.querySelector('#analysisTags');
const jobStage = document.querySelector('#jobStage');
const progressFill = document.querySelector('#progressFill');
const progressText = document.querySelector('#progressText');
const bytesText = document.querySelector('#bytesText');
const logBox = document.querySelector('#logBox');
const filesBody = document.querySelector('#filesBody');

let currentJobId = '';
let pollTimer = null;
let lastAnalyzedUrl = '';
let currentFormatMode = 'best';
let currentQuality = 'best';
let pendingImages = [];
let lastSubmittedImages = [];
let chatHistory = [];
let latestDiscoveryResults = [];

const MAX_CHAT_IMAGES = 6;
const MAX_CHAT_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_UPLOAD_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_CHAT_HISTORY = 24;
const CHAT_SESSION_STORAGE_KEY = 'videoDownloader.chatHistory';
const DISCOVERY_SESSION_STORAGE_KEY = 'videoDownloader.latestDiscoveryResults';
const LEGACY_TOKEN_STORAGE_KEY = 'videoDownloader.openaiApiKey';
const AI_PROVIDER_STORAGE_KEY = 'videoDownloader.aiProvider';
const AI_PROVIDER_VALUES = new Set(['openai', 'qwen']);
const AI_DEFAULTS = {
  openai: {
    label: 'OpenAI',
    tokenPlaceholder: 'sk-...',
    baseUrl: 'https://api.openai.com/v1',
    model: 'auto',
    hint: 'OpenAI：可用于图片找来源、AI 分析 PDF 和无字幕转写。',
    models: [
      ['auto', '自动选择（推荐）'],
      ['gpt-4o-mini', 'gpt-4o-mini'],
      ['gpt-4o', 'gpt-4o'],
      ['gpt-4.1-mini', 'gpt-4.1-mini'],
      ['custom', '自定义模型']
    ]
  },
  qwen: {
    label: '千问',
    tokenPlaceholder: 'DashScope API Key',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'auto',
    hint: '千问：填写你自己的 URL、Token 和模型；也可以让它自动按任务选择。',
    models: [
      ['auto', '自动选择（推荐）'],
      ['qwen-plus', 'qwen-plus（均衡）'],
      ['qwen-turbo', 'qwen-turbo（更快）'],
      ['qwen-long', 'qwen-long（长文本）'],
      ['qwen-vl-plus', 'qwen-vl-plus（图片）'],
      ['qwen-vl-max', 'qwen-vl-max（图片增强）'],
      ['custom', '自定义模型']
    ]
  }
};

if (window.location.protocol === 'file:') {
  engineStatus.textContent = '需要启动服务';
  engineStatus.className = 'status-pill warn';
  downloadDir.textContent = '当前打开的是本地 HTML 文件';
  engineNotice.className = 'notice warn';
  engineNotice.textContent = '请先在终端运行 npm start，然后访问 http://127.0.0.1:5179。';
  downloadButton.disabled = true;
  analyzeButton.disabled = true;
  logBox.textContent =
    '当前是 file:// 预览模式，不能调用下载接口。\n\n请在项目目录运行 npm start，再打开终端显示的工作台地址。';
  throw new Error('File preview mode');
}

function aiStorageKey(provider, field) {
  return `videoDownloader.ai.${provider}.${field}`;
}

function getProvider() {
  const stored = localStorage.getItem(AI_PROVIDER_STORAGE_KEY);
  return AI_PROVIDER_VALUES.has(stored) ? stored : 'openai';
}

function normalizeAiBaseUrlInput(value, fallback = '') {
  let normalized = String(value || fallback || '').trim().replace(/\/+$/g, '');
  while (/\/(?:chat\/completions|responses|audio\/transcriptions)$/i.test(normalized)) {
    normalized = normalized.replace(/\/(?:chat\/completions|responses|audio\/transcriptions)$/i, '');
  }
  return normalized;
}

function setProvider(provider) {
  const normalized = AI_PROVIDER_VALUES.has(provider) ? provider : 'openai';
  localStorage.setItem(AI_PROVIDER_STORAGE_KEY, normalized);
  for (const input of providerInputs) {
    input.checked = input.value === normalized;
  }
  updateTokenUi();
}

function getAiSettings(provider = getProvider()) {
  const defaults = AI_DEFAULTS[provider] || AI_DEFAULTS.openai;
  const legacyToken = provider === 'openai' ? localStorage.getItem(LEGACY_TOKEN_STORAGE_KEY) || '' : '';
  return {
    provider,
    label: defaults.label,
    apiKey: localStorage.getItem(aiStorageKey(provider, 'apiKey')) || legacyToken,
    baseUrl: normalizeAiBaseUrlInput(localStorage.getItem(aiStorageKey(provider, 'baseUrl')), defaults.baseUrl),
    model: localStorage.getItem(aiStorageKey(provider, 'model')) || defaults.model
  };
}

function modelPresetValues(provider = getProvider()) {
  return new Set((AI_DEFAULTS[provider] || AI_DEFAULTS.openai).models.map(([value]) => value));
}

function renderModelPresets(provider, selectedModel) {
  const defaults = AI_DEFAULTS[provider] || AI_DEFAULTS.openai;
  const presetValues = modelPresetValues(provider);
  modelPresetSelect.innerHTML = '';
  for (const [value, label] of defaults.models) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    modelPresetSelect.append(option);
  }

  const isPreset = presetValues.has(selectedModel);
  modelPresetSelect.value = isPreset ? selectedModel : 'custom';
  modelInput.value = isPreset ? (selectedModel === 'auto' ? '自动按任务选择' : selectedModel) : selectedModel;
  modelInput.disabled = modelPresetSelect.value !== 'custom';
  modelInput.placeholder = defaults.model === 'auto' ? '例如 qwen-plus' : defaults.model;
}

function selectedModelValue() {
  if (modelPresetSelect.value === 'custom') {
    return modelInput.value.trim() || (AI_DEFAULTS[getProvider()] || AI_DEFAULTS.openai).model;
  }
  return modelPresetSelect.value;
}

function modelDisplayName(model) {
  return model === 'auto' ? '自动选择' : model || '默认模型';
}

function configSummary(settings) {
  return `${settings.label} · ${modelDisplayName(settings.model)} · ${settings.baseUrl ? 'URL 已设置' : 'URL 未填'}`;
}

function hasAiConfig() {
  return Boolean(getAiSettings().apiKey);
}

function setConfigStatus(message, tone = '') {
  configStatus.textContent = message;
  configStatus.className = `config-status${tone ? ` ${tone}` : ''}`;
}

function setSettingsOpen(open) {
  settingsOverlay.hidden = !open;
  settingsBody.hidden = false;
  settingsPanel.classList.toggle('is-open', open);
  document.body.classList.toggle('has-modal', open);
  settingsToggleButton.textContent = '关闭';
}

function openSettingsPanel() {
  setSettingsOpen(true);
  settingsPanel.focus?.();
}

function markConfigDirty() {
  setConfigStatus('有未保存更改，点“保存”后生效。', 'pending');
}

function authHeaders() {
  const settings = getAiSettings();
  const headers = {
    'X-AI-Provider': settings.provider,
    'X-AI-Base-URL': settings.baseUrl,
    'X-AI-Model': settings.model
  };
  if (settings.apiKey) {
    headers['X-AI-API-Key'] = settings.apiKey;
    headers['X-OpenAI-API-Key'] = settings.apiKey;
  }
  return headers;
}

function formAuthHeaders() {
  const provider = getProvider();
  const settings = getAiSettings(provider);
  const token = tokenInput.value.trim() || settings.apiKey;
  const baseUrl = normalizeAiBaseUrlInput(baseUrlInput.value.trim(), settings.baseUrl);
  const model = selectedModelValue();
  const headers = {
    'X-AI-Provider': provider,
    'X-AI-Base-URL': baseUrl,
    'X-AI-Model': model
  };
  if (token) {
    headers['X-AI-API-Key'] = token;
    headers['X-OpenAI-API-Key'] = token;
  }
  return headers;
}

function maskToken(token) {
  if (!token) return '';
  if (token.length <= 12) return '已保存';
  return `${token.slice(0, 7)}...${token.slice(-4)}`;
}

function updateTokenUi() {
  const provider = getProvider();
  const defaults = AI_DEFAULTS[provider] || AI_DEFAULTS.openai;
  const settings = getAiSettings(provider);
  for (const input of providerInputs) {
    input.checked = input.value === provider;
  }
  tokenInput.value = settings.apiKey;
  baseUrlInput.value = settings.baseUrl;
  tokenInput.placeholder = defaults.tokenPlaceholder;
  baseUrlInput.placeholder = defaults.baseUrl;
  renderModelPresets(provider, settings.model);

  const aiTranscriptItem = aiTranscriptOption.closest('.option-item');
  if (provider === 'qwen') {
    aiTranscriptOption.checked = false;
    aiTranscriptOption.disabled = true;
    aiTranscriptItem?.classList.add('disabled');
    aiTranscriptOption.title = '千问当前只用于图片找来源和 AI 分析 PDF；本地音频转写请用 OpenAI。';
  } else {
    aiTranscriptOption.disabled = false;
    aiTranscriptItem?.classList.remove('disabled');
    aiTranscriptOption.title = '';
  }

  if (settings.apiKey) {
    aiStatus.textContent = `${settings.label} 已配置`;
    aiStatus.className = 'status-pill ready';
    tokenHint.textContent = `${settings.label} 已保存：${maskToken(settings.apiKey)}。URL 和模型也会随请求发送。`;
    setConfigStatus(`已保存 · ${configSummary(settings)}`, 'ready');
  } else {
    aiStatus.textContent = 'AI 未配置';
    aiStatus.className = 'status-pill warn';
    tokenHint.textContent = defaults.hint;
    setConfigStatus(`未配置 · ${settings.label} · 填写 Token 后点保存`, '');
  }
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 10 || unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function formatTime(iso) {
  if (!iso) return '-';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(new Date(iso));
}

function setProgress(job) {
  const progress = Math.max(0, Math.min(100, Number(job?.progress || 0)));
  progressFill.style.width = `${progress}%`;
  progressText.textContent = `${Math.round(progress)}%`;

  if (job?.totalBytes) {
    bytesText.textContent = `${formatBytes(job.downloadedBytes)} / ${formatBytes(job.totalBytes)}`;
  } else if (job?.downloadedBytes) {
    bytesText.textContent = formatBytes(job.downloadedBytes);
  } else {
    bytesText.textContent = '0 B';
  }
}

function setLogs(job) {
  if (!job?.logs?.length) {
    logBox.textContent = '准备就绪';
    return;
  }
  const logs = job.logs.map((entry) => entry.message);
  if (job.artifacts?.length) {
    logs.push('');
    logs.push('生成文件：');
    for (const artifact of job.artifacts) {
      logs.push(`- ${artifact.label || artifact.type}: ${artifact.name}`);
    }
  }
  logBox.textContent = logs.join('\n');
  logBox.scrollTop = logBox.scrollHeight;
}

function friendlyJobError(message) {
  const text = String(message || '').trim();
  if (/Sign in to confirm|not a bot|cookies-from-browser|cookies for the authentication|GVS PO Token|PO Token/i.test(text) && /youtube/i.test(text)) {
    return 'YouTube 触发了登录/机器人校验。工具已优先尝试 Android 下载通道；如果仍失败，就需要浏览器登录态 cookies 或 PO Token。';
  }
  if (/HTTP Error 403|403:\s*Forbidden|Forbidden/i.test(text) && /youtube|SABR|PO token|video data/i.test(text)) {
    return 'YouTube 拒绝了这次下载（403）。通常是平台风控、格式需要浏览器凭证，或 yt-dlp 需要更新/配置 PO Token。';
  }
  if (/Python version 3\.9 has been deprecated/i.test(text)) {
    return '下载引擎提示 Python 3.9 已过时，建议升级到 Python 3.10+ 后再试。';
  }
  if (/B站播放 API 没有返回 \d+p|Requested format is not available|cookies-from-browser/i.test(text) && /B站|Bilibili|bilibili/i.test(text)) {
    return '没有拿到你选择的 B站清晰度。1080p 通常需要浏览器已登录 B站、账号有对应画质权限，并勾选“使用登录态”；否则平台可能只返回 480p。';
  }
  return friendlyErrorText(text);
}

function setJob(job) {
  const hasActiveJob = job && ['queued', 'downloading'].includes(job.status);
  downloadButton.disabled = hasActiveJob;
  chatVideoButton.disabled = hasActiveJob;
  cancelButton.disabled = !hasActiveJob;

  if (!job) {
    jobStage.textContent = '暂无任务';
    setProgress(null);
    setLogs(null);
    return;
  }

  const statusText = {
    queued: '排队中',
    downloading: '下载中',
    done: '完成',
    error: '出错',
    canceled: '已取消'
  };

  jobStage.textContent = `${statusText[job.status] || job.status} - ${job.stage || ''}`;
  if (job.error) {
    jobStage.textContent = `出错 - ${friendlyJobError(job.error)}`;
  }
  setProgress(job);
  setLogs(job);
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(friendlyErrorText(payload.error || '请求失败'));
  }
  return payload;
}

function friendlyErrorText(message) {
  const text = String(message || '请求失败').trim();
  if (/^(fetch failed|failed to fetch)$/i.test(text)) {
    return '请求失败：可能是本地服务、AI 接口或平台搜索暂时连不上。图片识别需要访问你配置的模型接口，找来源会搜索可下载站点和网页候选。';
  }
  if (/chat\/completions\/chat\/completions|No static resource/i.test(text)) {
    return 'AI 请求地址不对：URL / Base URL 只需要填到 /v1，不要带 /chat/completions。';
  }
  if (/api key|apikey|token|unauthorized|forbidden|401|403/i.test(text)) {
    return 'AI Token 验证失败，请检查 Token 是否完整、URL 是否正确、账号是否有模型权限。';
  }
  if (/model|模型/i.test(text)) {
    return text.length > 180 ? `${text.slice(0, 180)}...` : text;
  }
  return text.length > 220 ? `${text.slice(0, 220)}...` : text;
}

async function loadStatus() {
  const status = await fetchJson('/api/status');
  downloadDir.textContent = `保存位置：${status.downloadDir}`;

  if (status.ytdlp.available) {
    engineStatus.textContent = status.ytdlp.ffmpegAvailable ? '平台模式' : 'yt-dlp 已启用';
    engineStatus.className = 'status-pill ready';
    engineNotice.className = 'notice';
    engineNotice.textContent = status.ytdlp.ffmpegAvailable
      ? '直链视频/音频、小宇宙单集和 yt-dlp 支持的平台链接都可以下载。请只下载你拥有权利或已获授权的内容。'
      : 'yt-dlp 已启用，但未找到 ffmpeg；部分平台可能只能下载低清或无法合成音视频。';
  } else {
    engineStatus.textContent = '直链模式';
    engineStatus.className = 'status-pill warn';
    engineNotice.className = 'notice warn';
    engineNotice.textContent =
      '当前只能下载 mp4、webm、mov、mp3、m4a 等媒体直链和小宇宙单集。B 站、YouTube 等平台页面需要启用 yt-dlp 下载引擎。';
  }

  if (status.ai?.analysisAvailable) {
    analysisPdfOption.title = `使用 ${status.ai.analysisModel} 生成分析 PDF`;
  } else {
    analysisPdfOption.title = getAiSettings().apiKey
      ? '使用页面保存的 AI 配置生成分析 PDF'
      : '未配置 Token 时会生成本地摘要分析';
  }
}

async function loadFiles() {
  const payload = await fetchJson('/api/downloads');
  if (!payload.files.length) {
    filesBody.innerHTML = '<tr><td colspan="4" class="empty-cell">还没有下载文件</td></tr>';
    return;
  }

  filesBody.innerHTML = '';
  for (const file of payload.files) {
    const row = document.createElement('tr');

    const nameCell = document.createElement('td');
    nameCell.className = 'file-name';
    nameCell.textContent = file.name;

    const sizeCell = document.createElement('td');
    sizeCell.textContent = formatBytes(file.size);

    const timeCell = document.createElement('td');
    timeCell.textContent = formatTime(file.modifiedAt);

    const actionCell = document.createElement('td');
    const link = document.createElement('a');
    link.className = 'download-link';
    link.href = `/api/files/${encodeURIComponent(file.name)}`;
    link.download = file.name;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = '保存';
    actionCell.append(link);

    row.append(nameCell, sizeCell, timeCell, actionCell);
    filesBody.append(row);
  }
}

function getOptions() {
  const selectedQuality = qualitySelect?.value || currentQuality || 'best';
  return {
    transcriptPdf: transcriptPdfOption.checked,
    analysisPdf: analysisPdfOption.checked,
    aiTranscript: aiTranscriptOption.checked,
    formatMode: selectedQuality === 'audio' ? 'audio' : currentFormatMode,
    quality: selectedQuality === 'audio' ? 'best' : selectedQuality,
    useCookies: Boolean(useCookiesOption?.checked)
  };
}

function applyOptions(options = {}) {
  if (Object.prototype.hasOwnProperty.call(options, 'transcriptPdf')) {
    transcriptPdfOption.checked = Boolean(options.transcriptPdf);
  }
  if (Object.prototype.hasOwnProperty.call(options, 'analysisPdf')) {
    analysisPdfOption.checked = Boolean(options.analysisPdf);
  }
  if (Object.prototype.hasOwnProperty.call(options, 'aiTranscript')) {
    aiTranscriptOption.checked = Boolean(options.aiTranscript);
  }
  if (Object.prototype.hasOwnProperty.call(options, 'useCookies') && useCookiesOption) {
    useCookiesOption.checked = Boolean(options.useCookies);
  }
  if (options.formatMode === 'audio' || options.formatMode === 'best') {
    currentFormatMode = options.formatMode;
  }
  if (Object.prototype.hasOwnProperty.call(options, 'quality')) {
    currentQuality = normalizeQualityValue(options.quality);
  }
  if (qualitySelect) {
    qualitySelect.value = currentFormatMode === 'audio' ? 'audio' : currentQuality;
  }
}

function normalizeQualityValue(value) {
  const text = String(value || '').toLowerCase();
  const match = text.match(/2160|1440|1080|720|480|360/);
  return match ? match[0] : 'best';
}

function qualityFromText(text) {
  const lower = String(text || '').toLowerCase();
  if (/4k|2160/.test(lower)) return '2160';
  if (/2k|1440/.test(lower)) return '1440';
  return normalizeQualityValue(lower);
}

function qualityLabel(value) {
  return value === 'best' ? '最佳可用' : `${value}p`;
}

function qualityOptionsFromFormats(formats = []) {
  const heights = [...new Set(
    formats
      .map((format) => Number(format.height || String(format.label || '').match(/(2160|1440|1080|720|480|360)p?/i)?.[1] || 0))
      .filter((height) => height >= 240)
  )].sort((a, b) => b - a);
  const options = [['best', '最佳可用']];
  for (const height of heights) {
    options.push([String(height), `${height}p`]);
  }
  for (const fallback of ['1080', '720', '480', '360']) {
    if (!options.some(([value]) => value === fallback)) {
      options.push([fallback, `${fallback}p`]);
    }
  }
  options.push(['audio', '只下音频']);
  return options;
}

function renderQualityOptions(formats = []) {
  if (!qualitySelect) return;
  const selected = qualitySelect.value || (currentFormatMode === 'audio' ? 'audio' : currentQuality);
  qualitySelect.innerHTML = '';
  for (const [value, label] of qualityOptionsFromFormats(formats)) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    qualitySelect.append(option);
  }
  qualitySelect.value = [...qualitySelect.options].some((option) => option.value === selected) ? selected : 'best';
  currentFormatMode = qualitySelect.value === 'audio' ? 'audio' : 'best';
  currentQuality = qualitySelect.value === 'audio' ? 'best' : qualitySelect.value;
}

function tag(text) {
  const span = document.createElement('span');
  span.className = 'tag';
  span.textContent = text;
  return span;
}

function setAnalysis(payload) {
  analysisCard.hidden = false;
  analysisPlatform.textContent = payload.platform || '未知平台';
  analysisTitle.textContent = payload.title || '未读取到标题';

  const meta = [];
  if (payload.uploader) meta.push(payload.uploader);
  if (payload.duration) meta.push(`时长 ${Math.round(payload.duration / 60)} 分钟`);
  if (payload.extractor) meta.push(payload.extractor);
  analysisMeta.textContent = meta.length ? meta.join(' · ') : payload.notice || '可以开始下载。';

  renderQualityOptions(payload.formats || []);
  analysisTags.innerHTML = '';
  analysisTags.append(tag(payload.engineAvailable ? 'yt-dlp 可用' : '直链模式'));
  analysisTags.append(tag(`${payload.formats?.length || 0} 个格式`));
  analysisTags.append(tag(`${payload.subtitles?.length || 0} 组字幕`));
}

async function analyzeCurrentUrl() {
  const url = urlInput.value.trim();
  if (!url) return;

  analyzeButton.disabled = true;
  analyzeButton.textContent = '分析中';
  try {
    const payload = await fetchJson('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ url })
    });
    lastAnalyzedUrl = url;
    setAnalysis(payload);
  } catch (error) {
    analysisCard.hidden = false;
    analysisPlatform.textContent = '分析失败';
    analysisTitle.textContent = error.message;
    analysisMeta.textContent = '链接仍可直接尝试下载，失败原因会显示在当前任务里。';
    analysisTags.innerHTML = '';
  } finally {
    analyzeButton.disabled = false;
    analyzeButton.textContent = '检测链接';
  }
}

async function startDownload(url, options = getOptions()) {
  if (!url) return null;

  downloadButton.disabled = true;
  const job = await fetchJson('/api/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ url, options })
  });
  currentJobId = job.id;
  setJob(job);
  clearInterval(pollTimer);
  pollTimer = setInterval(pollJob, 700);
  await pollJob();
  return job;
}

function isVideoFile(file) {
  return file && (String(file.type || '').startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(file.name || ''));
}

function firstVideoFile(files) {
  return [...(files || [])].find(isVideoFile) || null;
}

async function uploadVideoForAudio(file) {
  if (!isVideoFile(file)) {
    throw new Error('请选择一个视频文件。');
  }
  if (file.size > MAX_UPLOAD_VIDEO_BYTES) {
    throw new Error('视频太大了，当前最多支持 2GB。');
  }

  const formData = new FormData();
  formData.set('video', file, file.name || 'uploaded-video');
  chatVideoButton.disabled = true;
  downloadButton.disabled = true;
  setJob({
    status: 'downloading',
    stage: `上传视频：${file.name || '本地视频'}`,
    progress: 3,
    downloadedBytes: 0,
    totalBytes: file.size,
    logs: [{ message: '正在上传本地视频，上传完成后会自动提取音频。' }]
  });

  const response = await fetch('/api/upload-audio', {
    method: 'POST',
    body: formData
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(friendlyErrorText(payload.error || payload.error?.message || '上传失败'));
  }

  currentJobId = payload.id;
  setJob(payload);
  clearInterval(pollTimer);
  pollTimer = setInterval(pollJob, 700);
  await pollJob();
  return payload;
}

async function pollJob() {
  if (!currentJobId) return;

  try {
    const job = await fetchJson(`/api/jobs/${currentJobId}`);
    setJob(job);

    if (['done', 'error', 'canceled'].includes(job.status)) {
      clearInterval(pollTimer);
      pollTimer = null;
      currentJobId = '';
      downloadButton.disabled = false;
      chatVideoButton.disabled = false;
      cancelButton.disabled = true;
      await loadFiles();
    }
  } catch (error) {
    clearInterval(pollTimer);
    pollTimer = null;
    currentJobId = '';
    chatVideoButton.disabled = false;
    setJob({
      status: 'error',
      stage: 'Error',
      error: error.message,
      progress: 0,
      logs: [{ message: error.message }]
    });
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const url = urlInput.value.trim();
  if (!url) return;

  try {
    await startDownload(url);
  } catch (error) {
    downloadButton.disabled = false;
    setJob({
      status: 'error',
      stage: 'Error',
      error: error.message,
      progress: 0,
      logs: [{ message: error.message }]
    });
  }
});

function imageId() {
  return `img-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function readImageFile(file) {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      reject(new Error(`${file.name || '文件'} 不是图片。`));
      return;
    }
    if (file.size > MAX_CHAT_IMAGE_BYTES) {
      reject(new Error(`${file.name || '图片'} 超过 6 MB。`));
      return;
    }

    const reader = new FileReader();
    reader.addEventListener('load', () => {
      resolve({
        id: imageId(),
        name: file.name || '粘贴的图片',
        size: file.size,
        type: file.type,
        dataUrl: reader.result
      });
    });
    reader.addEventListener('error', () => reject(new Error('图片读取失败。')));
    reader.readAsDataURL(file);
  });
}

function renderPendingImages() {
  chatAttachmentPreview.innerHTML = '';
  chatAttachmentPreview.hidden = pendingImages.length === 0;

  for (const image of pendingImages) {
    const chip = document.createElement('div');
    chip.className = 'attachment-chip';

    const preview = document.createElement('img');
    preview.src = image.dataUrl;
    preview.alt = image.name;

    const remove = document.createElement('button');
    remove.className = 'attachment-remove';
    remove.type = 'button';
    remove.setAttribute('aria-label', `移除 ${image.name}`);
    remove.textContent = 'x';
    remove.addEventListener('click', () => {
      pendingImages = pendingImages.filter((item) => item.id !== image.id);
      renderPendingImages();
    });

    const name = document.createElement('span');
    name.className = 'attachment-name';
    name.textContent = image.name;

    chip.append(preview, remove, name);
    chatAttachmentPreview.append(chip);
  }
}

async function addImageFiles(files) {
  const imageFiles = [...files].filter((file) => file.type.startsWith('image/'));
  if (!imageFiles.length) return;

  const availableSlots = MAX_CHAT_IMAGES - pendingImages.length;
  if (availableSlots <= 0) {
    appendChatMessage('assistant', `一次最多添加 ${MAX_CHAT_IMAGES} 张图片。`);
    return;
  }

  const selected = imageFiles.slice(0, availableSlots);
  try {
    const images = await Promise.all(selected.map(readImageFile));
    pendingImages = [...pendingImages, ...images];
    renderPendingImages();
    if (imageFiles.length > selected.length) {
      appendChatMessage('assistant', `已添加前 ${selected.length} 张图片，一次最多 ${MAX_CHAT_IMAGES} 张。`);
    }
  } catch (error) {
    appendChatMessage('assistant', error.message || '图片添加失败。');
  }
}

function saveChatHistory() {
  try {
    sessionStorage.setItem(CHAT_SESSION_STORAGE_KEY, JSON.stringify(chatHistory.slice(-MAX_CHAT_HISTORY)));
  } catch {
    // Session storage is optional; the chat still works without persistence.
  }
}

function loadChatHistory() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(CHAT_SESSION_STORAGE_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => ['user', 'assistant'].includes(item?.role) && item?.content)
      .map((item) => ({
        role: item.role,
        content: String(item.content).slice(0, 1200)
      }))
      .slice(-MAX_CHAT_HISTORY);
  } catch {
    return [];
  }
}

function appendChatBubble(role, message, images = []) {
  const bubble = document.createElement('div');
  bubble.className = `chat-message ${role}`;

  if (message) {
    const text = document.createElement('div');
    text.className = 'chat-message-text';
    text.textContent = message;
    bubble.append(text);
  }

  if (images.length) {
    const gallery = document.createElement('div');
    gallery.className = 'message-images';
    for (const image of images) {
      const link = document.createElement('a');
      link.className = 'message-image-link';
      link.href = image.dataUrl;
      link.target = '_blank';
      link.rel = 'noopener';

      const preview = document.createElement('img');
      preview.src = image.dataUrl;
      preview.alt = image.name;

      link.append(preview);
      gallery.append(link);
    }
    bubble.append(gallery);
  }

  chatMessages.append(bubble);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function appendChatMessage(role, message, images = []) {
  appendChatBubble(role, message, images);
  if (message && (role === 'user' || role === 'assistant')) {
    chatHistory.push({ role, content: String(message).slice(0, 1200) });
    if (chatHistory.length > MAX_CHAT_HISTORY) {
      chatHistory = chatHistory.slice(-MAX_CHAT_HISTORY);
    }
    saveChatHistory();
  }
}

function restoreChatHistory() {
  const restored = loadChatHistory();
  if (!restored.length) return;
  chatHistory = restored;
  for (const item of restored) {
    appendChatBubble(item.role, item.content);
  }
}

function saveDiscoveryResults() {
  try {
    sessionStorage.setItem(DISCOVERY_SESSION_STORAGE_KEY, JSON.stringify(latestDiscoveryResults.slice(0, 8)));
  } catch {
    // Candidate persistence is optional.
  }
}

function loadDiscoveryResults() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(DISCOVERY_SESSION_STORAGE_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item?.url && item?.title)
      .map((item) => ({
        title: String(item.title).slice(0, 240),
        url: String(item.url).slice(0, 1000),
        platform: String(item.platform || '').slice(0, 80),
        uploader: String(item.uploader || '').slice(0, 120),
        duration: Number(item.duration || 0),
        thumbnail: String(item.thumbnail || '').slice(0, 2000)
      }))
      .slice(0, 8);
  } catch {
    return [];
  }
}

function imagesFromRecentChat() {
  const links = [...chatMessages.querySelectorAll('.chat-message.user .message-image-link')].slice(-2);
  return links
    .map((link, index) => ({
      id: `recent-${index}-${Date.now()}`,
      name: `最近的图片 ${index + 1}`,
      type: 'image/*',
      dataUrl: link.href
    }))
    .filter((image) => image.dataUrl.startsWith('data:image/'));
}

function reusableImages(images = []) {
  if (images.length) return images;
  if (lastSubmittedImages.length) return lastSubmittedImages;
  return imagesFromRecentChat();
}

function extractUrl(text) {
  const match = String(text || '').match(/https?:\/\/[^\s"'<>，。；、]+/i);
  return match ? match[0].replace(/[),，。；、]+$/g, '') : '';
}

function commandIncludes(text, words) {
  return words.some((word) => text.includes(word));
}

function wantsSourceSearch(text) {
  const lower = String(text || '').toLowerCase();
  return (
    commandIncludes(text, [
      '找',
      '搜索',
      '搜',
      '来源',
      '原视频',
      '原片',
      '出处',
      '哪里',
      '是哪',
      '以图搜',
      '图搜',
      '识图搜',
      '根据图片',
      '根据截图',
      '视频来源',
      '帮我找',
      '帮我搜'
    ]) || commandIncludes(lower, ['find', 'search', 'source', 'reverse image'])
  );
}

function wantsCandidateRecommendation(text) {
  const lower = String(text || '').toLowerCase();
  return (
    commandIncludes(text, [
      '下载哪一个',
      '下载哪个',
      '下哪一个',
      '下哪个',
      '应该下载',
      '帮我判断',
      '帮我选',
      '推荐哪个',
      '推荐哪一个',
      '选哪个',
      '选哪一个',
      '哪个视频',
      '哪一个视频',
      '哪条',
      '哪個'
    ]) || commandIncludes(lower, ['which one', 'which video', 'recommend'])
  );
}

function wantsImageBasedLookup(text) {
  const lower = String(text || '').toLowerCase();
  return (
    commandIncludes(text, [
      '这个',
      '这条',
      '这段',
      '图里',
      '图中',
      '截图里',
      '画面里',
      '视频里',
      '我要下',
      '我要下载',
      '下载这个',
      '下这个',
      '帮我下',
      '保存这个',
      '存这个'
    ]) || commandIncludes(lower, ['this one', 'download this'])
  );
}

function interpretRequest(message) {
  const text = String(message || '').trim();
  const lower = text.toLowerCase();
  const url = extractUrl(text) || urlInput.value.trim();
  const options = getOptions();

  if (/(不要|不用|不需要|取消|关闭).*(字幕|字幕\s*pdf)/i.test(text) || /不生成字幕/.test(text)) {
    options.transcriptPdf = false;
  } else if (commandIncludes(lower, ['字幕 pdf', '字幕pdf']) || commandIncludes(text, ['字幕文件', '字幕'])) {
    options.transcriptPdf = true;
  }

  if (/(不要|不用|不需要|取消|关闭).*(ai|分析|总结|摘要)/i.test(text) || /不生成.*分析/.test(text)) {
    options.analysisPdf = false;
  } else if (
    commandIncludes(lower, ['ai 分析', 'ai分析', 'analysis pdf']) ||
    commandIncludes(text, ['分析 PDF', '分析PDF', '总结', '摘要', '重点'])
  ) {
    options.analysisPdf = true;
  }

  if (/(不要|不用|不需要|取消|关闭).*(转写|转录)/i.test(text)) {
    options.aiTranscript = false;
  } else if (commandIncludes(text, ['转写', '转录', '无字幕', '没字幕', '没有字幕'])) {
    options.aiTranscript = true;
  }

  if (/(不要|不用|不需要|取消|关闭).*(登录态|cookie|cookies|浏览器登录|会员权限)/i.test(text)) {
    options.useCookies = false;
  } else if (commandIncludes(lower, ['cookie', 'cookies']) || commandIncludes(text, ['登录态', '浏览器登录', '会员权限', '会员画质'])) {
    options.useCookies = true;
  }

  if (commandIncludes(text, ['取消', '停止', '停下'])) {
    return { action: 'cancel', options };
  }
  if (
    commandIncludes(text, ['只要音频', '只下载音频', '提取音频', '保存音频', '音频版']) ||
    commandIncludes(lower, ['audio only'])
  ) {
    options.formatMode = 'audio';
    options.quality = 'best';
  } else {
    const requestedQuality = qualityFromText(text);
    if (requestedQuality !== 'best') {
      options.formatMode = 'best';
      options.quality = requestedQuality;
    }
  }
  if (commandIncludes(text, ['刷新', '更新列表', '下载列表', '已下载', '文件列表'])) {
    return { action: 'refresh', options };
  }
  if (!url && wantsSourceSearch(text)) {
    return { action: 'discover', url, options };
  }
  if (commandIncludes(text, ['分析', '看看', '识别', '检测']) && !commandIncludes(text, ['下载'])) {
    return { action: 'analyze', url, options };
  }
  if (commandIncludes(text, ['下载', '保存', '存下来', '抓取', '下这个'])) {
    return { action: 'download', url, options };
  }
  if (extractUrl(text)) {
    return { action: 'analyze', url, options };
  }
  if (
    commandIncludes(text, ['字幕', '分析 PDF', '分析PDF', '转写', '转录', '无字幕', '没字幕', '没有字幕']) ||
    commandIncludes(lower, ['ai 分析', 'ai分析'])
  ) {
    return { action: 'configure', url, options };
  }
  return { action: 'unknown', url, options };
}

function describeOptions(options) {
  const parts = [];
  if (options.formatMode === 'audio') parts.push('只保存音频');
  else if (options.quality && options.quality !== 'best') parts.push(`${qualityLabel(options.quality)} 清晰度`);
  if (options.useCookies) parts.push('使用登录态');
  if (options.transcriptPdf) parts.push('字幕 PDF');
  if (options.analysisPdf) parts.push('AI 分析 PDF');
  if (options.aiTranscript) parts.push('无字幕时转写');
  return parts.length ? `（${parts.join('，')}）` : '';
}

function formatDuration(seconds) {
  const value = Number(seconds || 0);
  if (!value) return '';
  const minutes = Math.round(value / 60);
  return minutes ? `${minutes} 分钟` : '';
}

function expectedDiscoveryModel(settings, hasImages) {
  if (settings.model && settings.model !== 'auto') return settings.model;
  if (settings.provider === 'qwen') return hasImages ? 'qwen-vl-plus' : 'qwen-plus';
  return 'gpt-4o-mini';
}

function appendProgressCard(title, steps) {
  const bubble = document.createElement('div');
  bubble.className = 'chat-message assistant progress-card';

  const heading = document.createElement('div');
  heading.className = 'progress-card-title';
  heading.textContent = title;

  const list = document.createElement('div');
  list.className = 'progress-steps';

  const rows = steps.map((label, index) => {
    const row = document.createElement('div');
    row.className = `progress-step${index === 0 ? ' active' : ''}`;

    const dot = document.createElement('span');
    dot.className = 'progress-step-dot';

    const text = document.createElement('span');
    text.className = 'progress-step-text';
    text.textContent = label;

    row.append(dot, text);
    list.append(row);
    return { row, text };
  });

  bubble.append(heading, list);
  chatMessages.append(bubble);
  chatMessages.scrollTop = chatMessages.scrollHeight;

  return {
    set(index, state, text) {
      const item = rows[index];
      if (!item) return;
      item.row.className = `progress-step ${state}`;
      if (text) item.text.textContent = text;
      chatMessages.scrollTop = chatMessages.scrollHeight;
    },
    finish(text) {
      heading.textContent = text;
      bubble.classList.add('done');
    },
    fail(text) {
      heading.textContent = '找来源失败';
      bubble.classList.add('error');
      const row = rows.at(-1);
      if (row) {
        row.row.className = 'progress-step error';
        row.text.textContent = text;
      }
      chatMessages.scrollTop = chatMessages.scrollHeight;
    }
  };
}

function appendDiscoveryResults(payload) {
  latestDiscoveryResults = Array.isArray(payload.results) ? payload.results.slice(0, 8) : [];
  saveDiscoveryResults();
  const bubble = document.createElement('div');
  bubble.className = 'chat-message assistant discovery-message';

  const intro = document.createElement('div');
  intro.className = 'chat-message-text';
  intro.textContent = payload.results?.length
    ? `我用“${payload.query}”找到了这些候选来源。${payload.note || ''}`
    : `我用“${payload.query}”搜了一下，还没有找到候选来源。${payload.note || ''}`;
  bubble.append(intro);

  if (payload.results?.length) {
    const list = document.createElement('div');
    list.className = 'discovery-list';

    for (const result of payload.results) {
      const card = document.createElement('div');
      card.className = 'discovery-card';

      if (result.thumbnail) {
        const image = document.createElement('img');
        image.className = 'discovery-thumb';
        image.src = result.thumbnail;
        image.alt = result.title;
        card.append(image);
      }

      const body = document.createElement('div');
      body.className = 'discovery-body';

      const title = document.createElement('a');
      title.className = 'discovery-title';
      title.href = result.url;
      title.target = '_blank';
      title.rel = 'noopener';
      title.textContent = result.title || result.url;

      const meta = document.createElement('div');
      meta.className = 'discovery-meta';
      meta.textContent = [result.platform, result.uploader, formatDuration(result.duration)].filter(Boolean).join(' · ');

      const actions = document.createElement('div');
      actions.className = 'discovery-actions';

      const analyze = document.createElement('button');
      analyze.type = 'button';
      analyze.className = 'secondary-button';
      analyze.textContent = '分析';
      analyze.addEventListener('click', async () => {
        urlInput.value = result.url;
        await analyzeCurrentUrl();
      });

      const download = document.createElement('button');
      download.type = 'button';
      download.className = 'primary-button';
      download.textContent = '下载';
      download.addEventListener('click', async () => {
        urlInput.value = result.url;
        await startDownload(result.url, getOptions());
      });

      actions.append(analyze, download);
      body.append(title, meta, actions);
      card.append(body);
      list.append(card);
    }

    bubble.append(list);
  }

  chatMessages.append(bubble);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function resultScore(result) {
  let score = 0;
  const title = String(result.title || '');
  const platform = String(result.platform || '');
  if (/YouTube|B站|Bilibili/i.test(platform)) score += 3;
  if (result.thumbnail) score += 2;
  if (title.length >= 8) score += 2;
  if (/直播|完整版|完整|主题演讲|演講| keynote|gtc|nvidia|taipei/i.test(title)) score += 2;
  if (Number(result.duration || 0) >= 60) score += 1;
  return score;
}

function bestDiscoveryResult() {
  if (!latestDiscoveryResults.length) {
    latestDiscoveryResults = discoveryResultsFromDom();
    if (latestDiscoveryResults.length) saveDiscoveryResults();
  }
  if (!latestDiscoveryResults.length) return null;
  return [...latestDiscoveryResults].sort((a, b) => resultScore(b) - resultScore(a))[0];
}

function discoveryResultsFromDom() {
  return [...chatMessages.querySelectorAll('.discovery-card')]
    .map((card) => {
      const link = card.querySelector('.discovery-title');
      const meta = card.querySelector('.discovery-meta')?.textContent || '';
      const image = card.querySelector('.discovery-thumb')?.getAttribute('src') || '';
      const parts = meta.split('·').map((part) => part.trim()).filter(Boolean);
      return {
        title: link?.textContent?.trim() || '',
        url: link?.href || '',
        platform: parts[0] || '',
        uploader: parts[1] || '',
        duration: 0,
        thumbnail: image
      };
    })
    .filter((item) => item.title && item.url)
    .slice(-8);
}

function appendRecommendationMessage(message) {
  const best = bestDiscoveryResult();
  if (!best) return false;

  const bubble = document.createElement('div');
  bubble.className = 'chat-message assistant discovery-message';

  const text = document.createElement('div');
  text.className = 'chat-message-text';
  const candidateCount = latestDiscoveryResults.length;
  text.textContent =
    candidateCount === 1
      ? `目前只有 1 个候选，我建议先下载这个：${best.title}。它和截图/描述最接近，下载前可以先点“分析”确认格式和字幕。`
      : `我建议先下载这个：${best.title}。它在当前 ${candidateCount} 个候选里信息最完整、来源更明确；如果你只是想保留声音，可以点“只下音频”再下载。`;
  bubble.append(text);

  const card = document.createElement('div');
  card.className = 'discovery-card recommendation-card';

  if (best.thumbnail) {
    const image = document.createElement('img');
    image.className = 'discovery-thumb';
    image.src = best.thumbnail;
    image.alt = best.title;
    card.append(image);
  }

  const body = document.createElement('div');
  body.className = 'discovery-body';

  const title = document.createElement('a');
  title.className = 'discovery-title';
  title.href = best.url;
  title.target = '_blank';
  title.rel = 'noopener';
  title.textContent = best.title || best.url;

  const meta = document.createElement('div');
  meta.className = 'discovery-meta';
  meta.textContent = [best.platform, best.uploader, formatDuration(best.duration)].filter(Boolean).join(' · ');

  const actions = document.createElement('div');
  actions.className = 'discovery-actions';

  const analyze = document.createElement('button');
  analyze.type = 'button';
  analyze.className = 'secondary-button';
  analyze.textContent = '先分析';
  analyze.addEventListener('click', async () => {
    urlInput.value = best.url;
    await analyzeCurrentUrl();
  });

  const download = document.createElement('button');
  download.type = 'button';
  download.className = 'primary-button';
  download.textContent = '下载这个';
  download.addEventListener('click', async () => {
    urlInput.value = best.url;
    await startDownload(best.url, getOptions());
  });

  actions.append(analyze, download);
  body.append(title, meta, actions);
  card.append(body);
  bubble.append(card);

  chatMessages.append(bubble);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  chatHistory.push({ role: 'assistant', content: text.textContent.slice(0, 1200) });
  saveChatHistory();
  return true;
}

async function discoverSourcesFromChat(message, images) {
  const settings = getAiSettings();
  const imageCount = images.length;
  const willUseAi = Boolean(settings.apiKey && (imageCount || message.trim()));
  const willUseVision = Boolean(imageCount && settings.apiKey);
  const modelName = expectedDiscoveryModel(settings, imageCount > 0);
  const status = appendProgressCard('找来源进度', [
    imageCount ? `已收到 ${imageCount} 张图片${message ? '和文字描述' : ''}` : '已收到文字描述',
    willUseAi
      ? imageCount
        ? `准备调用 ${settings.label} · ${modelName} 识别图片并生成搜索词`
        : `准备调用 ${settings.label} · ${modelName} 理解描述并生成搜索词`
      : imageCount
        ? '未配置 AI Token：不会识图，只能用文字描述搜索'
        : '未配置 AI Token：直接用文字搜索',
    '搜索可下载站点和网页候选来源'
  ]);

  status.set(0, 'done');
  status.set(1, 'active');

  try {
    const payload = await fetchJson('/api/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({
        text: message,
        images: images.slice(0, 2).map((image) => ({
          name: image.name,
          type: image.type,
          dataUrl: image.dataUrl
        }))
      })
    });

    status.set(
      1,
      payload.usedAi ? 'done' : 'warn',
      payload.usedVision
        ? `已调用模型识图，生成搜索词：${payload.query}`
        : payload.usedAi
          ? `已调用模型理解描述，生成搜索词：${payload.query}`
          : `没有调用模型，使用搜索词：${payload.query || '无'}`
    );
    const searchedSources = Array.isArray(payload.searchedSources) && payload.searchedSources.length
      ? payload.searchedSources.join('、')
      : '候选来源';
    status.set(2, 'done', `搜索完成：${searchedSources}，找到 ${payload.results?.length || 0} 个候选`);
    status.finish(payload.usedVision ? '图片识别完成，已搜索候选来源' : '已搜索候选来源');
    appendDiscoveryResults(payload);
  } catch (error) {
    status.fail(friendlyErrorText(error.message || error));
  }
}

function chatPageState() {
  const settings = getAiSettings();
  const options = getOptions();
  return {
    currentUrl: urlInput.value.trim(),
    options,
    provider: settings.label,
    model: settings.model,
    baseUrlSet: Boolean(settings.baseUrl),
    aiConfigured: Boolean(settings.apiKey),
    analysisPlatform: analysisCard.hidden ? '' : analysisPlatform.textContent,
    analysisTitle: analysisCard.hidden ? '' : analysisTitle.textContent,
    analysisMeta: analysisCard.hidden ? '' : analysisMeta.textContent,
    jobStage: jobStage.textContent
  };
}

async function askAiFromChat(message) {
  const lastMessage = chatHistory.at(-1);
  const priorHistory =
    lastMessage?.role === 'user' && lastMessage.content === message ? chatHistory.slice(0, -1) : chatHistory;
  const history = priorHistory
    .filter((item) => item.content)
    .slice(-20);
  const payload = await fetchJson('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ message, history, state: chatPageState() })
  });
  appendChatMessage('assistant', payload.reply || 'AI 没有返回内容。');
}

async function handleChatCommand(message, images = []) {
  const command = interpretRequest(message);
  const effectiveImages = reusableImages(images);
  applyOptions(command.options);

  if (command.url) {
    urlInput.value = command.url;
    if (command.url !== lastAnalyzedUrl) analysisCard.hidden = true;
  }

  if (command.action === 'cancel') {
    if (!currentJobId) {
      appendChatMessage('assistant', '当前没有正在运行的任务。');
      return;
    }
    await fetchJson(`/api/jobs/${currentJobId}/cancel`, { method: 'POST' });
    await pollJob();
    appendChatMessage('assistant', '已请求取消当前任务。');
    return;
  }

  if (command.action === 'refresh') {
    await loadFiles();
    appendChatMessage('assistant', '已刷新下载列表。');
    return;
  }

  if (command.action === 'configure') {
    appendChatMessage('assistant', '选项已按你的要求调整。');
    return;
  }

  if (wantsCandidateRecommendation(message)) {
    if (appendRecommendationMessage(message)) return;
    if (effectiveImages.length) {
      await discoverSourcesFromChat(message, effectiveImages);
      return;
    }
  }

  if (
    !command.url &&
    effectiveImages.length &&
    (command.action === 'download' || command.action === 'analyze' || wantsImageBasedLookup(message))
  ) {
    appendChatMessage('assistant', '我先根据图片找可下载来源。');
    await discoverSourcesFromChat(message, effectiveImages);
    return;
  }

  if (command.action === 'discover' || (!command.url && effectiveImages.length && wantsSourceSearch(message))) {
    await discoverSourcesFromChat(message, effectiveImages);
    return;
  }

  if (!command.url && ['analyze', 'download'].includes(command.action)) {
    if (wantsCandidateRecommendation(message) && appendRecommendationMessage(message)) return;
    if (effectiveImages.length && wantsSourceSearch(message)) {
      await discoverSourcesFromChat(message, effectiveImages);
      return;
    }
    appendChatMessage('assistant', '我需要一个链接才能继续。');
    return;
  }

  if (command.action === 'analyze') {
    appendChatMessage('assistant', '我先帮你分析这个链接。');
    await analyzeCurrentUrl();
    return;
  }

  if (command.action === 'download') {
    appendChatMessage('assistant', `收到，开始下载${describeOptions(command.options)}。`);
    await startDownload(command.url, command.options);
    return;
  }

  if (hasAiConfig()) {
    await askAiFromChat(message);
    return;
  }

  appendChatMessage('assistant', '我还没理解这句。你可以直接把链接和要做的事放在同一句里；如果没有链接，可以说“帮我找这个视频来源 + 描述”。');
}

chatForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const message = chatInput.value.trim();
  const images = pendingImages;
  if (!message && !images.length) return;

  appendChatMessage('user', message, images);
  if (images.length) {
    lastSubmittedImages = images;
  }
  chatInput.value = '';
  pendingImages = [];
  renderPendingImages();
  chatSendButton.disabled = true;
  try {
    if (!message && images.length) {
      await discoverSourcesFromChat('', images);
    } else {
      await handleChatCommand(message, images);
    }
  } catch (error) {
    appendChatMessage('assistant', error.message || '执行失败。');
  } finally {
    chatSendButton.disabled = false;
    chatInput.focus();
  }
});

chatAttachButton.addEventListener('click', () => {
  chatImageInput.click();
});

chatVideoButton.addEventListener('click', () => {
  chatVideoInput.click();
});

document.querySelectorAll('.prompt-chips button').forEach((button) => {
  button.addEventListener('click', () => {
    const prompt = button.dataset.prompt || '';
    if (!prompt) return;
    chatInput.value = prompt;
    chatInput.focus();
  });
});

settingsOpenButton.addEventListener('click', openSettingsPanel);
aiStatus.addEventListener('click', openSettingsPanel);

settingsToggleButton.addEventListener('click', () => {
  setSettingsOpen(false);
});

settingsOverlay.addEventListener('click', (event) => {
  if (event.target === settingsOverlay) {
    setSettingsOpen(false);
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !settingsOverlay.hidden) {
    setSettingsOpen(false);
  }
});

saveTokenButton.addEventListener('click', () => {
  const provider = getProvider();
  const existingToken = getAiSettings(provider).apiKey;
  const token = tokenInput.value.trim();
  const tokenToStore = token || existingToken;
  const originalBaseUrl = baseUrlInput.value.trim();
  const baseUrl = normalizeAiBaseUrlInput(originalBaseUrl);
  const model = selectedModelValue();
  if (tokenToStore) localStorage.setItem(aiStorageKey(provider, 'apiKey'), tokenToStore);
  if (baseUrl) localStorage.setItem(aiStorageKey(provider, 'baseUrl'), baseUrl);
  else localStorage.removeItem(aiStorageKey(provider, 'baseUrl'));
  if (model) localStorage.setItem(aiStorageKey(provider, 'model'), model);
  else localStorage.removeItem(aiStorageKey(provider, 'model'));
  updateTokenUi();
  if (tokenToStore) {
    const suffix = originalBaseUrl && originalBaseUrl !== baseUrl ? ' · 已自动修正 URL' : '';
    setConfigStatus(`刚刚保存 · ${configSummary(getAiSettings(provider))}${suffix}`, 'ready');
    const originalText = saveTokenButton.textContent;
    saveTokenButton.textContent = '已保存';
    window.setTimeout(() => {
      saveTokenButton.textContent = originalText;
    }, 1400);
  } else {
    setConfigStatus(`${getAiSettings(provider).label} URL/模型已保存，还需要填写 Token。`, 'pending');
  }
});

clearTokenButton.addEventListener('click', () => {
  const provider = getProvider();
  localStorage.removeItem(aiStorageKey(provider, 'apiKey'));
  localStorage.removeItem(aiStorageKey(provider, 'baseUrl'));
  localStorage.removeItem(aiStorageKey(provider, 'model'));
  updateTokenUi();
  setConfigStatus(`已清除 · ${getAiSettings(provider).label}`, 'pending');
});

toggleTokenButton.addEventListener('click', () => {
  const showing = tokenInput.type === 'text';
  tokenInput.type = showing ? 'password' : 'text';
  toggleTokenButton.textContent = showing ? '显示' : '隐藏';
});

testAiButton.addEventListener('click', async () => {
  const provider = getProvider();
  const settings = {
    ...getAiSettings(provider),
    apiKey: tokenInput.value.trim() || getAiSettings(provider).apiKey,
    baseUrl: normalizeAiBaseUrlInput(baseUrlInput.value.trim(), getAiSettings(provider).baseUrl),
    model: selectedModelValue()
  };

  if (!settings.apiKey) {
    setConfigStatus(`测试失败 · ${settings.label} 还没有 Token`, 'pending');
    return;
  }

  const originalText = testAiButton.textContent;
  testAiButton.disabled = true;
  testAiButton.textContent = '测试中';
  setConfigStatus(`正在测试 · ${settings.label} · ${modelDisplayName(settings.model)}`, 'pending');

  try {
    const payload = await fetchJson('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...formAuthHeaders() },
      body: JSON.stringify({
        message: `模型连通性测试。请只回复“${settings.label}_OK”。`,
        history: [],
        state: {
          provider: settings.label,
          model: settings.model,
          baseUrlSet: Boolean(settings.baseUrl),
          aiConfigured: true
        }
      })
    });
    const reply = String(payload.reply || '').replace(/\s+/g, ' ').trim();
    const suffix = reply ? ` · 返回：${reply.slice(0, 40)}` : '';
    setConfigStatus(`测试成功 · ${settings.label} · ${modelDisplayName(settings.model)}${suffix}`, 'ready');
  } catch (error) {
    setConfigStatus(`测试失败 · ${friendlyErrorText(error.message || error)}`, 'pending');
  } finally {
    testAiButton.disabled = false;
    testAiButton.textContent = originalText;
  }
});

for (const input of providerInputs) {
  input.addEventListener('change', () => {
    if (!input.checked) return;
    setProvider(input.value);
  });
}

modelPresetSelect.addEventListener('change', () => {
  const provider = getProvider();
  const defaults = AI_DEFAULTS[provider] || AI_DEFAULTS.openai;
  if (modelPresetSelect.value === 'custom') {
    modelInput.disabled = false;
    modelInput.value = '';
    modelInput.placeholder = provider === 'qwen' ? '例如 qwen-max / qwen3-coder-plus' : defaults.model;
    modelInput.focus();
    markConfigDirty();
    return;
  }

  modelInput.disabled = true;
  modelInput.value = modelPresetSelect.value === 'auto' ? '自动按任务选择' : modelPresetSelect.value;
  markConfigDirty();
});

for (const input of [tokenInput, baseUrlInput, modelInput]) {
  input.addEventListener('input', markConfigDirty);
}

qualitySelect?.addEventListener('change', () => {
  currentFormatMode = qualitySelect.value === 'audio' ? 'audio' : 'best';
  currentQuality = qualitySelect.value === 'audio' ? 'best' : qualitySelect.value;
});

engineStatus.addEventListener('click', () => {
  document.querySelector('#downloadTitle')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  urlInput.focus();
  appendChatMessage(
    'assistant',
    '平台模式已启用：可以下直链视频/音频、小宇宙单集，以及 yt-dlp 支持的平台链接。'
  );
});

chatImageInput.addEventListener('change', async () => {
  await addImageFiles(chatImageInput.files || []);
  chatImageInput.value = '';
});

chatVideoInput.addEventListener('change', async () => {
  const file = chatVideoInput.files?.[0];
  chatVideoInput.value = '';
  if (!file) return;

  appendChatMessage('user', `上传视频提取音频：${file.name || '本地视频'}`);
  try {
    await uploadVideoForAudio(file);
    appendChatMessage('assistant', '音频提取任务已完成，可以在“已下载”里保存。');
  } catch (error) {
    chatVideoButton.disabled = false;
    downloadButton.disabled = false;
    setJob({
      status: 'error',
      stage: 'Error',
      error: error.message,
      progress: 0,
      logs: [{ message: error.message }]
    });
    appendChatMessage('assistant', error.message || '视频上传失败。');
  }
});

chatInput.addEventListener('paste', async (event) => {
  const files = [...(event.clipboardData?.items || [])]
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter(Boolean);
  const video = firstVideoFile(files);
  if (video) {
    event.preventDefault();
    appendChatMessage('user', `上传视频提取音频：${video.name || '本地视频'}`);
    try {
      await uploadVideoForAudio(video);
      appendChatMessage('assistant', '音频提取任务已完成，可以在“已下载”里保存。');
    } catch (error) {
      chatVideoButton.disabled = false;
      downloadButton.disabled = false;
      setJob({
        status: 'error',
        stage: 'Error',
        error: error.message,
        progress: 0,
        logs: [{ message: error.message }]
      });
      appendChatMessage('assistant', error.message || '视频上传失败。');
    }
    return;
  }
  await addImageFiles(files);
});

chatForm.addEventListener('dragover', (event) => {
  if ([...(event.dataTransfer?.items || [])].some((item) => item.kind === 'file')) {
    event.preventDefault();
  }
});

chatForm.addEventListener('drop', async (event) => {
  const files = [...(event.dataTransfer?.files || [])];
  if (!files.length) return;
  event.preventDefault();
  const video = firstVideoFile(files);
  if (video) {
    appendChatMessage('user', `上传视频提取音频：${video.name || '本地视频'}`);
    try {
      await uploadVideoForAudio(video);
      appendChatMessage('assistant', '音频提取任务已完成，可以在“已下载”里保存。');
    } catch (error) {
      chatVideoButton.disabled = false;
      downloadButton.disabled = false;
      setJob({
        status: 'error',
        stage: 'Error',
        error: error.message,
        progress: 0,
        logs: [{ message: error.message }]
      });
      appendChatMessage('assistant', error.message || '视频上传失败。');
    }
    return;
  }
  await addImageFiles(files);
});

chatInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    chatForm.requestSubmit();
  }
});

function wheelScrollTarget(event) {
  const target = event.target;
  if (!(target instanceof Element)) return null;
  if (chatInput.contains(target)) return chatInput;
  if (chatMessages.contains(target)) return chatMessages;
  return null;
}

chatPanel.addEventListener(
  'wheel',
  (event) => {
    const scroller = wheelScrollTarget(event);
    const canScroll = scroller && scroller.scrollHeight > scroller.clientHeight + 1;

    if (canScroll) {
      const atTop = scroller.scrollTop <= 0;
      const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
      const scrollingUp = event.deltaY < 0;
      const scrollingDown = event.deltaY > 0;

      if ((scrollingUp && atTop) || (scrollingDown && atBottom)) {
        event.preventDefault();
      }
    } else {
      event.preventDefault();
    }

    event.stopPropagation();
  },
  { passive: false }
);

async function handleLaunchParams() {
  const params = new URLSearchParams(window.location.search);
  const url = params.get('url') || '';
  if (!url) return;

  const action = params.get('action') || 'analyze';
  const formatMode = params.get('format') === 'audio' ? 'audio' : 'best';
  const options = {
    ...getOptions(),
    formatMode,
    quality: normalizeQualityValue(params.get('quality') || qualitySelect?.value || 'best'),
    analysisPdf: params.get('analysisPdf') === '1' || analysisPdfOption.checked,
    aiTranscript: params.get('aiTranscript') === '1' || aiTranscriptOption.checked
  };

  urlInput.value = url;
  applyOptions(options);
  window.history.replaceState({}, document.title, window.location.pathname);

  try {
    if (action === 'download') {
      appendChatMessage('assistant', `已从浏览器扩展接收链接，开始下载${describeOptions(options)}。`);
      await startDownload(url, options);
    } else {
      appendChatMessage('assistant', '已从浏览器扩展接收链接，先帮你分析。');
      await analyzeCurrentUrl();
    }
  } catch (error) {
    appendChatMessage('assistant', error.message || '执行失败。');
  }
}

analyzeButton.addEventListener('click', analyzeCurrentUrl);

urlInput.addEventListener('change', () => {
  if (urlInput.value.trim() !== lastAnalyzedUrl) {
    analysisCard.hidden = true;
  }
});

cancelButton.addEventListener('click', async () => {
  if (!currentJobId) return;
  await fetchJson(`/api/jobs/${currentJobId}/cancel`, { method: 'POST' });
  await pollJob();
});

refreshButton.addEventListener('click', loadFiles);

setSettingsOpen(false);
restoreChatHistory();
latestDiscoveryResults = loadDiscoveryResults();
updateTokenUi();

Promise.all([loadStatus(), loadFiles()])
  .then(handleLaunchParams)
  .catch((error) => {
    engineStatus.textContent = '服务异常';
    engineStatus.className = 'status-pill warn';
    logBox.textContent = error.message;
  });
