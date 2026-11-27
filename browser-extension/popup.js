'use strict';

const APP_ORIGIN = 'http://127.0.0.1:5179';
const $ = selector => document.querySelector(selector);
const selected = new Set();
let currentTab, capture = null, mode = 'media', online = false, busy = false, historyOpen = false;
let batchTimer, jobsTimer, saveTimer;
const PREFERENCE_KEY = 'shiye.popup.preferences';

function message(text, error = false) {
  $('#feedback').textContent = text; $('#feedback').className = `feedback${error ? ' error' : ''}`;
}
function safeName(value) { return (value || '网页').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').slice(0, 100) || '网页'; }
async function call(action, extra = {}) {
  const result = await chrome.runtime.sendMessage({action, ...extra});
  if (!result || result.error) throw new Error(result?.error || '后台暂未响应，请重新打开插件。');
  return result;
}
function requirePage() {
  if (!currentTab?.id || !/^https?:\/\//.test(currentTab.url || '')) throw new Error('请在需要保存的网站上打开拾页。Chrome 内置页面和扩展商店无法采集。');
}
async function task(action) {
  if (busy) return;
  busy = true;
  const controls = [...document.querySelectorAll('button,input,select')].map(control => [control, control.disabled]);
  controls.forEach(([control]) => { control.disabled = true; });
  updateSelection();
  message('正在处理…');
  try { await action(); } catch (error) { message(error.message || '操作失败，请稍后重试。', true); }
  finally { busy = false; controls.forEach(([control, disabled]) => { control.disabled = disabled; }); updateSelection(); }
}
function markConnection(value, explanation = '') {
  online = value;
  $('#status').textContent = online ? '下载服务已就绪' : '图片可直接保存';
  $('#status').className = online ? 'ready' : '';
  $('#reconnect').hidden = online;
  $('#offlineHelp').hidden = online;
  $('#offlineHelp').textContent = explanation || '视频、口播文稿与离线图文需要后台组件。首次使用请运行“安装自动启动组件.command”，之后在这里直接下载。';
}
async function connect(start = false) {
  const result = await call('status', {start});
  markConnection(Boolean(result.online), result.error || '');
  return online;
}
function settings() {
  return Object.fromEntries(['quality', 'mediaFormat', 'transcriptFormat', 'articleFormat', 'pageFormat', 'saveTarget', 'directory', 'filename', 'minimumSize'].map(id => [id, $(`#${id}`).value]).concat(['audioOnly', 'transcriptOriginal', 'transcriptReading', 'transcriptTimestamps', 'transcribeFallback', 'includeImages', 'includeVideos', 'includeBackgrounds'].map(id => [id, $(`#${id}`).checked])));
}
async function persist() {
  const values = settings();
  await chrome.storage.local.set({[PREFERENCE_KEY]: values});
  if (currentTab?.id) await call('capture-save', {tabId: currentTab.id, selection: [...selected], settings: values, mode});
}
function remember() { clearTimeout(saveTimer); saveTimer = setTimeout(() => persist().catch(() => {}), 100); }
function restoreSettings(values = {}) {
  for (const id of ['quality', 'transcriptFormat', 'articleFormat', 'pageFormat', 'saveTarget', 'directory', 'filename', 'minimumSize']) {
    if (typeof values[id] === 'string') $(`#${id}`).value = values[id];
  }
  for (const id of ['audioOnly', 'transcriptOriginal', 'transcriptReading', 'transcriptTimestamps', 'transcribeFallback', 'includeImages', 'includeVideos', 'includeBackgrounds']) if (typeof values[id] === 'boolean') $(`#${id}`).checked = values[id];
  updateFormats();
  if ([...$('#mediaFormat').options].some(option => option.value === values.mediaFormat)) $('#mediaFormat').value = values.mediaFormat;
  updateDirectory();
}
function updateFormats() {
  const audio = $('#audioOnly').checked, old = $('#mediaFormat').value;
  $('#mediaFormat').replaceChildren();
  const formats = audio ? [['original', '原音轨 · 不转码'], ['m4a', 'M4A'], ['mp3', 'MP3']] : [['mp4', 'MP4'], ['mkv', 'MKV']];
  for (const [value, label] of formats) { const option = document.createElement('option'); option.value = value; option.textContent = label; $('#mediaFormat').append(option); }
  if (formats.some(([value]) => value === old)) $('#mediaFormat').value = old;
  $('#quality').disabled = audio;
}
function updateDirectory() {
  const target = $('#saveTarget').value;
  $('#directoryField').hidden = target === 'default';
}
function optionsFor(targetMode) {
  if (targetMode === 'transcript' && !$('#transcriptOriginal').checked && !$('#transcriptReading').checked) throw new Error('请至少勾选原文或整理稿。');
  const target = $('#saveTarget').value;
  const directory = $('#directory').value.trim();
  if (target !== 'default' && !directory) throw new Error('请在保存设置中填写目标文件夹的完整路径。');
  return {quality: $('#quality').value, audioOnly: targetMode === 'media' && $('#audioOnly').checked,
    format: targetMode === 'media' ? $('#mediaFormat').value : 'mp4',
    exportFormat: targetMode === 'article' ? $('#articleFormat').value : targetMode === 'page' ? $('#pageFormat').value : undefined,
    ...(targetMode === 'transcript' ? {transcriptOriginal: $('#transcriptOriginal').checked,
      transcriptReading: $('#transcriptReading').checked, transcriptFormat: $('#transcriptFormat').value,
      transcriptTimestamps: $('#transcriptTimestamps').checked, transcribeFallback: $('#transcribeFallback').checked} : {}),
    saveTarget: target, ...(target !== 'default' ? {directory} : {}), folderPerCapture: true,
    ...($('#filename').value.trim() ? {filename: $('#filename').value.trim()} : {})};
}
function visibleAssets() {
  const minimum = Number($('#minimumSize').value);
  return (capture?.assets || []).filter(asset => asset.kind === 'image' ?
    $('#includeImages').checked && (!asset.width || asset.width >= minimum) && (!asset.height || asset.height >= minimum) : $('#includeVideos').checked);
}
function chooseBest() {
  selected.clear();
  const available = visibleAssets(), groups = new Map(), maximum = $('#quality').value === 'best' ? Infinity : Number($('#quality').value);
  for (const asset of available) {
    if (asset.kind === 'audio' && available.some(a => a.kind === 'video' && a.audioUrl === asset.url)) continue;
    if (asset.kind === 'page-video' && available.some(a => a.kind === 'video')) continue;
    const key = `${asset.kind}:${asset.groupId || asset.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(asset);
  }
  for (const variants of groups.values()) {
    variants.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.width || 0) - (a.width || 0) || (b.fps || 0) - (a.fps || 0));
    const best = variants[0].kind === 'video' ? variants.find(asset => !asset.height || asset.height <= maximum) || variants.at(-1) : variants[0];
    selected.add(best.id);
  }
}
function selectedAssets() {
  const assets = visibleAssets().filter(asset => selected.has(asset.id));
  if (!assets.length) throw new Error('请先勾选至少一项素材。');
  return assets;
}
function updateSelection() {
  const count = visibleAssets().filter(asset => selected.has(asset.id)).length;
  const original = $('#transcriptOriginal').checked, reading = $('#transcriptReading').checked;
  const transcriptSummary = [original ? `原文 ${$('#transcriptFormat').selectedOptions[0]?.textContent?.split(' · ')[0] || 'TXT'}` : '', reading ? '整理稿 Markdown' : ''].filter(Boolean).join(' + ') || '请选择文稿版本';
  $('#assetCount').textContent = `${visibleAssets().length} 项 · 已选 ${count}`;
  $('#saveButtonText').textContent = busy ? '处理中…' : mode === 'media' ? `下载所选${count ? `（${count}）` : ''}` : mode === 'transcript' ? '下载文案' : mode === 'article' ? '保存图文' : $('#pageFormat').value === 'mhtml' ? '保存离线网页' : '保存静态正文';
  $('#saveButton').disabled = busy || (mode === 'media' && !count) || (mode === 'transcript' && !original && !reading);
  $('#settingsSummary').textContent = `${mode === 'media' ? $('#audioOnly').checked ? '仅音频' : $('#quality').selectedOptions[0]?.textContent || '最高画质' : mode === 'transcript' ? transcriptSummary : mode === 'article' ? $('#articleFormat').selectedOptions[0]?.textContent : $('#pageFormat').selectedOptions[0]?.textContent} · ${$('#saveTarget').selectedOptions[0]?.textContent || '桌面'}`;
  $('#transcriptFormatField').hidden = !original;
  $('#transcriptFormat').disabled = busy || !original;
  $('#transcriptSelectionHint').hidden = original || reading;
  $('#transcriptTimestamps').disabled = busy || (!reading && (!original || $('#transcriptFormat').value === 'srt'));
  $('#transcriptStrategy').textContent = $('#transcribeFallback').checked ? '优先使用字幕，没有字幕时提取音频并在本机转写。' : '只下载可获取的字幕；没有字幕时会提示，不进行音频转写。';
}
function renderWarnings(warnings = []) {
  $('#warnings').replaceChildren(); $('#warnings').hidden = !warnings.length;
  for (const warning of warnings) { const p = document.createElement('p'); p.textContent = warning; $('#warnings').append(p); }
}
function render() {
  if (!capture) { updateSelection(); return; }
  $('#assets').replaceChildren(); $('#results').hidden = false;
  const labels = {image: '图片', video: '视频', audio: '音频', 'page-video': '页面解析'};
  for (const asset of visibleAssets()) {
    const row = document.createElement('label'); row.className = 'asset';
    const check = document.createElement('input'); check.type = 'checkbox'; check.checked = selected.has(asset.id);
    check.setAttribute('aria-label', `选择${asset.pageIndex ? `第 ${asset.pageIndex} 段` : labels[asset.kind]} ${asset.quality || ''}`);
    check.addEventListener('change', () => { if (check.checked) selected.add(asset.id); else selected.delete(asset.id); updateSelection(); remember(); });
    row.append(check);
    if (asset.kind === 'image' || asset.thumbnail) {
      const image = document.createElement('img'); image.src = asset.kind === 'image' ? asset.url : asset.thumbnail;
      image.alt = ''; image.loading = 'lazy'; image.referrerPolicy = 'no-referrer';
      image.addEventListener('error', () => { image.style.visibility = 'hidden'; }); row.append(image);
    } else { const icon = document.createElement('span'); icon.className = 'asset-placeholder'; icon.textContent = labels[asset.kind]; row.append(icon); }
    const body = document.createElement('div'); body.className = 'asset-body';
    const heading = document.createElement('strong');
    heading.textContent = [asset.pageIndex ? `P${asset.pageIndex}` : labels[asset.kind], asset.width && asset.height ? `${asset.width}×${asset.height}` : '', asset.quality || ''].filter(Boolean).join(' · ');
    const detail = document.createElement('small');
    try { detail.textContent = `${new URL(asset.url).hostname || '页面内嵌图片'}${asset.audioUrl ? ' · 自动合并声音' : ''}${asset.codec ? ` · ${asset.codec}` : ''}`; } catch { detail.textContent = '页面图片'; }
    body.append(heading, detail); row.append(body); $('#assets').append(row);
  }
  $('#partControls').hidden = !capture.parts?.length || capture.parts.length < 2;
  $('#partSummary').textContent = `共 ${capture.parts?.length || 1} 段`;
  $('#partLinks').replaceChildren();
  for (const part of capture.parts || []) {
    const link = document.createElement('a'); link.href = part.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.textContent = `P${part.index} · ${part.title}${part.isCurrent ? '（当前）' : ''}`; $('#partLinks').append(link);
  }
  const article = capture.article;
  $('#articleSummary').textContent = article?.text ? `${article.title || capture.title} · ${article.text.length.toLocaleString()} 字符` : '没有识别到正文，可尝试保存整页。';
  $('#articlePreview').hidden = !article?.text;
  $('#articlePreview').textContent = article?.text?.slice(0, 18000) || '';
  const currentPart = capture.parts?.find(part => part.isCurrent);
  $('#transcriptSummary').textContent = currentPart ? `当前分段：P${currentPart.index} · ${currentPart.title || capture.title}` : `当前视频：${capture.title || currentTab?.title || '当前页面'}`;
  renderWarnings(mode === 'transcript' ? [] : capture.warnings || []); updateSelection();
}
async function scan(targetMode = 'media') {
  requirePage();
  const forArticle = targetMode === 'article';
  const options = targetMode === 'transcript' ? {images: false, videos: true, backgrounds: false, subtitles: true} : {images: forArticle || $('#includeImages').checked, videos: !forArticle && $('#includeVideos').checked, backgrounds: !forArticle && $('#includeBackgrounds').checked};
  const result = await call('collect', {tabId: currentTab.id, options});
  capture = result.capture; chooseBest(); render(); await persist();
  message(targetMode === 'transcript' ? '已读取当前视频，正在准备文稿任务。' : `已识别 ${visibleAssets().length} 项素材，可直接在面板中保存。`);
  return capture;
}
function setMode(value) {
  mode = ['media', 'transcript', 'article', 'page'].includes(value) ? value : 'media';
  document.querySelectorAll('[data-mode]').forEach(tab => tab.setAttribute('aria-pressed', String(tab.dataset.mode === mode)));
  for (const name of ['media', 'transcript', 'article', 'page']) { $(`#${name}Panel`).hidden = name !== mode; $(`#${name}Settings`).hidden = name !== mode; }
  renderWarnings(mode === 'transcript' ? [] : capture?.warnings || []);
  updateSelection(); remember();
}
async function submit() {
  requirePage();
  const targetMode = mode;
  const options = optionsFor(targetMode);
  let result;
  if (targetMode === 'page' && options.exportFormat === 'mhtml') {
    message('正在保存网页，提交后关闭面板也会继续处理…');
    result = await call('submit-page', {tabId: currentTab.id, options});
  } else {
    if (targetMode !== 'media' || !capture) await scan(targetMode);
    const assets = targetMode === 'media' ? selectedAssets() : undefined;
    message('正在提交保存任务…');
    result = await call('submit-job', {capture, mode: targetMode, ...(assets ? {assetIds: assets.map(asset => asset.id)} : {}), options});
  }
  markConnection(true); await persist();
  await showHistory(result.job);
  message('任务已提交。关闭面板也会继续，再点插件图标可查看记录。');
}
function bytes(value) { if (!value) return '0 B'; const index = Math.min(3, Math.floor(Math.log(value) / Math.log(1024))); return `${(value / 1024 ** index).toFixed(index ? 1 : 0)} ${['B', 'KB', 'MB', 'GB'][index]}`; }
function jobElement(job) {
  const item = document.createElement('article'); item.className = 'job';
  const heading = document.createElement('strong'); heading.textContent = job.title || '保存任务'; item.append(heading);
  const status = document.createElement('p'); status.className = 'job-status';
  status.textContent = `${{queued: '等待中', running: '处理中', done: '已完成', failed: '未全部完成', canceled: '已取消'}[job.status] || job.status} · ${job.stage || ''}`; item.append(status);
  if (['queued', 'running'].includes(job.status)) {
    const progress = document.createElement('progress'); progress.max = 100;
    if (job.progress > 0) progress.value = job.progress;
    progress.setAttribute('aria-label', '任务进度'); item.append(progress);
    const row = document.createElement('div'); row.className = 'row';
    const amount = document.createElement('small'); amount.textContent = job.totalBytes ? `${bytes(job.bytes)} / ${bytes(job.totalBytes)}` : '关闭面板后继续处理';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'text-button'; cancel.textContent = '取消';
    cancel.addEventListener('click', () => task(async () => { await call('cancel-job', {jobId: job.id}); await loadJobs(); message('任务已取消，已完成的文件保留。'); }));
    row.append(amount, cancel); item.append(row);
  }
  if (job.error) { const error = document.createElement('p'); error.className = 'error'; error.textContent = job.error; item.append(error); }
  if (job.warnings?.length) { const details = document.createElement('details'); const summary = document.createElement('summary'); summary.textContent = `${job.warnings.length} 条提示`; const text = document.createElement('p'); text.textContent = job.warnings.join('\n'); details.append(summary, text); item.append(details); }
  if (job.files?.length) {
    const details = document.createElement('details'), summary = document.createElement('summary'); summary.textContent = `${job.files.length} 个文件 · 查看保存位置`; details.append(summary);
    for (const file of job.files) {
      const block = document.createElement('div'); block.className = 'job-file';
      const name = document.createElement('strong'); name.textContent = file.name;
      const location = document.createElement('p'); location.textContent = file.path;
      const spec = document.createElement('small'); spec.textContent = [bytes(file.size), file.media?.width && file.media?.height ? `${file.media.width}×${file.media.height}` : '', file.media?.fps ? `${file.media.fps} fps` : '', file.media?.audioCodec || ''].filter(Boolean).join(' · ');
      const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'text-button'; copy.textContent = '复制路径';
      copy.addEventListener('click', () => navigator.clipboard.writeText(file.path).then(() => message('已复制文件路径。')).catch(() => message('复制失败，可直接选中路径复制。', true)));
      block.append(name, location, spec, copy); details.append(block);
    }
    item.append(details);
  }
  return item;
}
function renderJobs(jobs) {
  $('#jobs').replaceChildren();
  if (!jobs.length) { const p = document.createElement('p'); p.className = 'hint'; p.textContent = '还没有保存记录。回到当前页面，选择需要的素材。'; $('#jobs').append(p); }
  for (const job of jobs.slice(0, 30)) $('#jobs').append(jobElement(job));
  clearTimeout(jobsTimer);
  if (historyOpen && jobs.some(job => ['queued', 'running'].includes(job.status))) jobsTimer = setTimeout(() => loadJobs().catch(error => message(error.message, true)), 1800);
}
async function loadJobs() { const result = await call('library-jobs'); renderJobs(result.jobs || []); }
async function showHistory(job) {
  historyOpen = true; $('#workspacePanel').hidden = true; $('#historyPanel').hidden = false;
  $('#historyButton').hidden = true; $('#backButton').hidden = false;
  if (job) renderJobs([job]);
  try { await loadJobs(); } catch (error) { if (!job) { $('#jobs').textContent = '下载记录需要后台组件。连接后可查看之前保存的文件。'; message(error.message, true); } }
}
async function directMedia() {
  const result = await call('browser-download', {assets: selectedAssets(), title: capture.title});
  message(`已提交 ${result.submitted} 个 Chrome 下载${result.failed ? `，${result.failed} 个失败` : ''}${result.skipped ? `；${result.skipped} 项需点击“下载所选”合并或解析` : ''}。保存位置按 Chrome 下载设置。`, Boolean(result.failed));
}
async function pollBatch() {
  const result = await call('parts-status');
  if (!result.total || !(currentTab?.url || '').includes((result.sourceUrl || '').match(/\/video\/([^/?#]+)/)?.[1] || '\u0000')) return;
  $('#batchProgress').hidden = false;
  $('#batchLabel').textContent = result.running ? `采集 ${result.done}/${result.total} · ${result.current}` : `已采集 ${result.done}/${result.total} · ${result.failures.length} 段失败`;
  $('#batchMeter').max = result.total; $('#batchMeter').value = result.done;
  $('#cancelBatch').hidden = !result.running; $('#allParts').disabled = result.running;
  if (result.running) batchTimer = setTimeout(() => pollBatch().catch(error => message(error.message, true)), 1000);
  else if (result.capture) { capture = result.capture; chooseBest(); render(); await persist(); message('分段已采集，可以直接下载所选内容。'); }
}
async function init() {
  [currentTab] = await chrome.tabs.query({active: true, currentWindow: true});
  $('#pageTitle').textContent = currentTab?.title || '请选择网页标签页';
  const preferences = await chrome.storage.local.get(PREFERENCE_KEY);
  restoreSettings(preferences[PREFERENCE_KEY] || {});
  if (currentTab?.id) {
    const {state} = await call('capture-load', {tabId: currentTab.id});
    if (state?.capture && state.capture.sourceUrl === currentTab.url) { capture = state.capture; restoreSettings(state.settings || {}); for (const id of state.selection || []) selected.add(id); if (!Array.isArray(state.selection)) chooseBest(); render(); setMode(state.mode); }
  }
  setMode(mode);
  await connect(false);
  if (!capture && /^https?:\/\//.test(currentTab?.url || '')) await task(() => scan());
  else if (!capture) message('请切到要保存的网站，再点击拾页图标。');
  await pollBatch();
}

function mount() {
  document.querySelectorAll('[data-mode]').forEach(button => button.addEventListener('click', () => { setMode(button.dataset.mode); message(''); }));
  $('#scan').addEventListener('click', () => task(scan));
  $('#reconnect').addEventListener('click', () => task(async () => { await connect(true); message(online ? '已就绪，可以在面板中直接保存。' : '请先安装自动启动组件；原图仍可直接保存。'); }));
  $('#saveButton').addEventListener('click', () => task(submit));
  $('#directMedia').addEventListener('click', () => task(directMedia));
  $('#selectBest').addEventListener('click', () => { chooseBest(); render(); remember(); });
  $('#selectAll').addEventListener('click', () => { visibleAssets().forEach(asset => selected.add(asset.id)); render(); remember(); });
  $('#selectNone').addEventListener('click', () => { selected.clear(); render(); remember(); });
  for (const id of ['minimumSize', 'includeImages', 'includeVideos', 'quality']) $(`#${id}`).addEventListener('change', () => { chooseBest(); render(); remember(); });
  $('#audioOnly').addEventListener('change', () => { updateFormats(); updateSelection(); remember(); });
  $('#saveTarget').addEventListener('change', () => { updateDirectory(); updateSelection(); remember(); });
  for (const id of ['mediaFormat', 'transcriptOriginal', 'transcriptReading', 'transcriptFormat', 'transcriptTimestamps', 'transcribeFallback', 'articleFormat', 'pageFormat', 'directory', 'filename', 'includeBackgrounds']) $(`#${id}`).addEventListener('change', () => { updateSelection(); remember(); });
  $('#historyButton').addEventListener('click', () => showHistory().catch(error => message(error.message, true)));
  $('#backButton').addEventListener('click', () => { historyOpen = false; clearTimeout(jobsTimer); $('#historyPanel').hidden = true; $('#workspacePanel').hidden = false; $('#historyButton').hidden = false; $('#backButton').hidden = true; message(''); });
  $('#directArticle').addEventListener('click', () => task(async () => {
    const data = await scan('article');
    if (!data.article.markdown) throw new Error('没有识别到正文，可改用“保存整页”。');
    const markdown = `# ${data.title}\n\n来源：<${data.sourceUrl}>\n\n${data.article.markdown}\n`;
    await chrome.downloads.download({url: `data:text/markdown;charset=utf-8,${encodeURIComponent(markdown)}`, filename: `${safeName(data.title)}.md`, conflictAction: 'uniquify', saveAs: true});
    message('已交给 Chrome 保存，配图为在线链接。');
  }));
  $('#printPage').addEventListener('click', () => task(async () => { requirePage(); await chrome.scripting.executeScript({target: {tabId: currentTab.id}, func: () => { setTimeout(() => window.print(), 100); }}); window.close(); }));
  $('#screenshot').addEventListener('click', () => task(async () => {
    requirePage(); const [active] = await chrome.tabs.query({active: true, currentWindow: true});
    if (active.id !== currentTab.id) throw new Error('当前网页已变更，请重新打开插件。');
    const url = await chrome.tabs.captureVisibleTab(currentTab.windowId, {format: 'png'});
    await chrome.downloads.download({url, filename: `${safeName(currentTab.title)}_当前画面.png`, conflictAction: 'uniquify', saveAs: true}); message('已交给 Chrome 保存当前可见区域截图。');
  }));
  $('#allParts').addEventListener('click', async () => {
    if (!capture?.parts?.length) return;
    try { const allowed = await chrome.permissions.request({origins: ['https://www.bilibili.com/*']}); if (!allowed) return message('仍可逐段打开页面采集。'); await call('parts-start', {capture, tabId: currentTab.id}); await pollBatch(); } catch (error) { message(error.message, true); }
  });
  $('#cancelBatch').addEventListener('click', () => call('parts-cancel').then(() => message('正在停止，已采集内容会保留。')).catch(error => message(error.message, true)));
  window.addEventListener('pagehide', () => { clearTimeout(jobsTimer); clearTimeout(batchTimer); clearTimeout(saveTimer); persist().catch(() => {}); });
  init().catch(error => message(error.message, true));
}
if (typeof document !== 'undefined') mount();
