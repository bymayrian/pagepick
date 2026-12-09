'use strict';

const APP_ORIGIN = 'http://127.0.0.1:5179';
const $ = selector => document.querySelector(selector);
const selected = new Set();
let currentTab, capture = null, mode = 'media', online = false, busy = false, historyOpen = false;
let batchTimer, jobsTimer, saveTimer;
const PREFERENCE_KEY = 'shiye.popup.preferences';
const ISSUE_NEW_URL = 'https://github.com/bymayrian/pagepick/issues/new';
let lastErrorText = '';

function message(text, error = false) {
  const bar = $('#feedbackBar');
  const node = $('#feedback');
  const reportBtn = $('#feedbackReport');
  node.textContent = text;
  node.className = `feedback${error ? ' error' : ''}`;
  if (bar) {
    bar.hidden = !text;
    bar.className = `feedback-bar${error ? ' error' : ''}`;
  }
  if (error && text) lastErrorText = text;
  if (reportBtn) reportBtn.hidden = !(error && text);
}

function buildIssueUrl({errorText = lastErrorText, contextMode = mode} = {}) {
  const version = chrome.runtime.getManifest?.()?.version || '2.0.0';
  const modeLabels = {media: '素材下载', transcript: '转文字', article: '图文收藏', page: '整页保存'};
  const modeLabel = modeLabels[contextMode] || contextMode;
  let siteHost = '';
  try {
    const rawUrl = capture?.sourceUrl || currentTab?.url || '';
    if (/^https?:\/\//.test(rawUrl)) siteHost = new URL(rawUrl).hostname;
  } catch { /* Restricted tab */ }
  const cleanErr = String(errorText || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const titleSummary = cleanErr ? cleanErr.slice(0, 48) : `${modeLabel}问题反馈`;
  const diagnostics = [
    `插件版本：v${version}`,
    `当前模式：${modeLabel} (${contextMode})`,
    `本地服务：${online ? '已连接' : '未连接'}`,
    ...(siteHost ? [`页面域名：${siteHost}`] : []),
    ...(cleanErr ? [`最近提示：${cleanErr}`] : []),
  ].join('\n');
  const url = new URL(ISSUE_NEW_URL);
  url.searchParams.set('template', 'bug_report.yml');
  url.searchParams.set('title', `[问题反馈] ${siteHost ? `${siteHost} · ` : ''}${titleSummary}`);
  if (siteHost) url.searchParams.set('site', siteHost);
  url.searchParams.set('diagnostics', diagnostics);
  return url.href;
}

async function openIssueTicket(details = {}) {
  const url = buildIssueUrl(details);
  await chrome.tabs.create({url});
}

function cleanTitleText(value) {
  const raw = String(value || '').trim();
  return raw
    .replace(/(?:[\s_\-—｜|·]+(?:小宇宙(?:\s*[-—]\s*听播客[，,]上小宇宙)?|哔哩哔哩[\s_]*bilibili|bilibili|哔哩哔哩|YouTube|小红书|抖音|知乎))+$/gi, '')
    .trim() || raw;
}

function formatDurationMinutes(seconds) {
  const total = Math.round(Number(seconds));
  if (!Number.isFinite(total) || total <= 0) return '';
  if (total < 60) return `${total} 秒`;
  const mins = Math.round(total / 60);
  return `约 ${mins} 分钟`;
}

function safeName(value) {
  return cleanTitleText(value || '网页').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').slice(0, 100) || '网页';
}

function shortPath(fullPath) {
  return String(fullPath || '').replace(/^\/(?:Users|home)\/[^/]+/, '~');
}

async function call(action, extra = {}) {
  const result = await chrome.runtime.sendMessage({action, ...extra});
  if (!result || result.error) throw new Error(result?.error || '后台暂未响应，请重新打开插件。');
  return result;
}

function requirePage() {
  if (!currentTab?.id || !/^https?:\/\//.test(currentTab.url || '')) {
    throw new Error('请在需要保存的网站上打开拾页。Chrome 内置页面和扩展商店无法采集。');
  }
}

async function task(action) {
  if (busy) return;
  busy = true;
  const controls = [...document.querySelectorAll('button,input,select')].map(control => [control, control.disabled]);
  controls.forEach(([control]) => { control.disabled = true; });
  updateSelection();
  message('正在处理…');
  try {
    await action();
  } catch (error) {
    message(error.message || '操作失败，请稍后重试。', true);
  } finally {
    busy = false;
    controls.forEach(([control, disabled]) => { control.disabled = disabled; });
    updateSelection();
  }
}

function markConnection(value, explanation = '', waking = false) {
  online = Boolean(value);
  const badge = $('#status');
  if (online) {
    badge.textContent = '';
    badge.className = 'ready';
    badge.title = '本地服务已就绪';
    badge.setAttribute('aria-label', '本地服务已就绪');
    $('#reconnect').hidden = true;
    $('#offlineHelp').hidden = true;
    return;
  }
  if (waking) {
    badge.textContent = '启动中…';
    badge.className = 'waking';
    badge.title = '正在后台唤醒本地下载服务';
    badge.setAttribute('aria-label', '正在后台唤醒本地下载服务');
    $('#reconnect').hidden = true;
    $('#offlineHelp').hidden = true;
    return;
  }
  badge.textContent = '未连接';
  badge.className = 'offline';
  badge.title = '本地服务未连接';
  badge.setAttribute('aria-label', '本地服务未连接');
  $('#reconnect').hidden = false;
  $('#offlineHelp').hidden = false;
  $('#offlineHelp').textContent = explanation || '本地后台服务未能自动启动（原图仍可直接保存）。可点击上方「重试」，或运行一次“安装自动启动组件.command”。';
}

async function connect(start = false) {
  if (start) markConnection(false, '', true);
  const result = await call('status', {start});
  markConnection(Boolean(result.online), result.error || '', false);
  return online;
}

async function ensureConnectedSilently() {
  try {
    const quick = await call('status', {start: false});
    if (quick.online) {
      markConnection(true);
      return true;
    }
    markConnection(false, '', true);
    const woken = await call('status', {start: true});
    markConnection(Boolean(woken.online), woken.error || '', false);
    return online;
  } catch (error) {
    markConnection(false, error.message || '', false);
    return false;
  }
}

function settings() {
  return Object.fromEntries(
    ['quality', 'mediaFormat', 'transcriptFormat', 'articleFormat', 'pageFormat', 'saveTarget', 'directory', 'filename', 'minimumSize']
      .map(id => [id, $(`#${id}`).value])
      .concat(
        ['audioOnly', 'useBrowserCookies', 'transcriptOriginal', 'transcriptReading', 'transcriptPageCopy', 'transcriptTimestamps', 'transcribeFallback', 'includeImages', 'includeVideos', 'includeBackgrounds']
          .map(id => [id, Boolean($(`#${id}`)?.checked)])
      )
  );
}

async function persist() {
  const values = settings();
  await chrome.storage.local.set({[PREFERENCE_KEY]: values});
  if (currentTab?.id) await call('capture-save', {tabId: currentTab.id, selection: [...selected], settings: values, mode});
}

function remember() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => persist().catch(() => {}), 100);
}

function restoreSettings(values = {}) {
  for (const id of ['quality', 'transcriptFormat', 'articleFormat', 'pageFormat', 'saveTarget', 'directory', 'filename', 'minimumSize']) {
    if (typeof values[id] === 'string') $(`#${id}`).value = values[id];
  }
  for (const id of ['audioOnly', 'useBrowserCookies', 'transcriptOriginal', 'transcriptReading', 'transcriptPageCopy', 'transcriptTimestamps', 'transcribeFallback', 'includeImages', 'includeVideos', 'includeBackgrounds']) {
    if (typeof values[id] === 'boolean' && $(`#${id}`)) $(`#${id}`).checked = values[id];
  }
  updateFormats();
  if ([...$('#mediaFormat').options].some(option => option.value === values.mediaFormat)) {
    $('#mediaFormat').value = values.mediaFormat;
  }
  updateDirectory();
}

function updateFormats() {
  const audio = $('#audioOnly').checked;
  const old = $('#mediaFormat').value;
  $('#mediaFormat').replaceChildren();
  const formats = audio
    ? [['original', '原音轨 · 不转码'], ['m4a', 'M4A · 音频'], ['mp3', 'MP3 · 音频']]
    : [['mp4', 'MP4 · 视频'], ['mkv', 'MKV · 视频']];
  for (const [value, label] of formats) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    $('#mediaFormat').append(option);
  }
  if (formats.some(([value]) => value === old)) $('#mediaFormat').value = old;
  $('#quality').disabled = audio;
}

function updateDirectory() {
  const target = $('#saveTarget').value;
  $('#directoryField').hidden = target === 'default';
  $('#directory').placeholder = target === 'obsidian' ? 'Obsidian 库或子文件夹的完整路径' : '目标文件夹的完整路径';
}

function optionsFor(targetMode) {
  if (targetMode === 'transcript' && !$('#transcriptOriginal').checked && !$('#transcriptReading').checked && !$('#transcriptPageCopy').checked) {
    throw new Error('请至少勾选原文、整理稿或页面本身的文案。');
  }
  const target = $('#saveTarget').value;
  const directory = $('#directory').value.trim();
  if (target !== 'default' && !directory) {
    throw new Error('请在保存设置中填写目标文件夹的完整路径。');
  }
  return {
    quality: $('#quality').value,
    audioOnly: targetMode === 'media' && $('#audioOnly').checked,
    ...(Boolean($('#useBrowserCookies')?.checked) ? {useBrowserCookies: true} : {}),
    format: targetMode === 'media' ? $('#mediaFormat').value : 'mp4',
    exportFormat: targetMode === 'article' ? $('#articleFormat').value : targetMode === 'page' ? $('#pageFormat').value : undefined,
    ...(targetMode === 'transcript' ? {
      transcriptOriginal: $('#transcriptOriginal').checked,
      transcriptReading: $('#transcriptReading').checked,
      transcriptPageCopy: $('#transcriptPageCopy').checked,
      transcriptFormat: $('#transcriptFormat').value,
      transcriptTimestamps: $('#transcriptTimestamps').checked,
      transcribeFallback: $('#transcribeFallback').checked,
    } : {}),
    saveTarget: target,
    ...(target !== 'default' ? {directory} : {}),
    folderPerCapture: true,
    ...($('#filename').value.trim() ? {filename: $('#filename').value.trim()} : {}),
  };
}

function visibleAssets() {
  const minimum = Number($('#minimumSize').value);
  return (capture?.assets || []).filter(asset =>
    asset.kind === 'image'
      ? $('#includeImages').checked && (!asset.width || asset.width >= minimum) && (!asset.height || asset.height >= minimum)
      : $('#includeVideos').checked
  );
}

function chooseBest() {
  selected.clear();
  const available = visibleAssets();
  const groups = new Map();
  const maximum = $('#quality').value === 'best' ? Infinity : Number($('#quality').value);
  for (const asset of available) {
    if (asset.kind === 'audio' && available.some(a => a.kind === 'video' && a.audioUrl === asset.url)) continue;
    if (asset.kind === 'page-video' && available.some(a => a.kind === 'video')) continue;
    const key = `${asset.kind}:${asset.groupId || asset.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(asset);
  }
  for (const variants of groups.values()) {
    variants.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.width || 0) - (a.width || 0) || (b.fps || 0) - (a.fps || 0));
    const best = variants[0].kind === 'video'
      ? variants.find(asset => !asset.height || asset.height <= maximum) || variants.at(-1)
      : variants[0];
    selected.add(best.id);
  }
}

function selectedAssets() {
  const assets = visibleAssets().filter(asset => selected.has(asset.id));
  if (!assets.length) throw new Error('请先勾选至少一项素材。');
  return assets;
}

function updateSelection() {
  const visible = visibleAssets();
  const count = visible.filter(asset => selected.has(asset.id)).length;
  const original = $('#transcriptOriginal').checked;
  const reading = $('#transcriptReading').checked;
  const pageCopy = $('#transcriptPageCopy').checked;
  const hasSpeechEdition = original || reading;
  const transcriptSummary = [
    original ? `原文 ${$('#transcriptFormat').selectedOptions[0]?.textContent?.split(' · ')[0] || 'TXT'}` : '',
    reading ? '整理稿 Markdown' : '',
    pageCopy ? '页面文案' : '',
  ].filter(Boolean).join(' + ') || '请选择文稿版本';

  $('#assetCount').textContent = `共 ${visible.length} 项 · 已选 ${count} 项`;
  $('#saveButtonText').textContent = busy
    ? '处理中…'
    : mode === 'media'
      ? `下载所选${count ? `（${count}）` : ''}`
      : mode === 'transcript'
        ? (hasSpeechEdition ? '提取文字文稿' : pageCopy ? '保存页面文案' : '提取文字文稿')
        : mode === 'article'
          ? '保存图文'
          : $('#pageFormat').value === 'mhtml'
            ? '保存离线网页'
            : '保存静态正文';

  $('#saveButton').disabled = busy || (mode === 'media' && !count) || (mode === 'transcript' && !hasSpeechEdition && !pageCopy);

  const modeSummary = mode === 'media'
    ? ($('#audioOnly').checked ? '仅音频' : ($('#quality').selectedOptions[0]?.textContent || '最高画质'))
    : mode === 'transcript'
      ? transcriptSummary
      : mode === 'article'
        ? $('#articleFormat').selectedOptions[0]?.textContent
        : $('#pageFormat').selectedOptions[0]?.textContent;
  const targetLabel = ($('#saveTarget').selectedOptions[0]?.textContent || '桌面').replace(/…$/, '');
  $('#settingsSummary').textContent = `${modeSummary} · ${targetLabel}`;

  $('#transcriptFormatField').hidden = !original;
  $('#transcriptFormat').disabled = busy || !original;
  $('#transcriptSelectionHint').hidden = hasSpeechEdition || pageCopy;
  $('#transcriptTimestamps').disabled = busy || !hasSpeechEdition || (!reading && $('#transcriptFormat').value === 'srt');
  $('#transcribeFallback').disabled = busy || !hasSpeechEdition;
  $('#transcriptStrategy').textContent = $('#transcribeFallback').checked
    ? '优先读取平台字幕；没有字幕时自动提取音频并在本机离线转写。'
    : '仅下载平台提供的现成字幕；没有字幕时会提示，不进行音频转写。';
}

function renderWarnings(warnings = []) {
  $('#warnings').replaceChildren();
  $('#warnings').hidden = !warnings.length;
  for (const warning of warnings) {
    const p = document.createElement('p');
    p.textContent = warning;
    $('#warnings').append(p);
  }
}

function render() {
  if (!capture) {
    updateSelection();
    return;
  }
  $('#assets').replaceChildren();
  $('#results').hidden = false;
  const labels = {image: '图片', video: '视频', audio: '音频', 'page-video': '解析'};
  for (const asset of visibleAssets()) {
    const isChecked = selected.has(asset.id);
    const row = document.createElement('label');
    row.className = `asset${isChecked ? ' is-selected' : ''}`;

    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = isChecked;
    check.setAttribute('aria-label', `选择${asset.pageIndex ? `第 ${asset.pageIndex} 段` : labels[asset.kind]} ${asset.quality || ''}`);
    check.addEventListener('change', () => {
      if (check.checked) selected.add(asset.id);
      else selected.delete(asset.id);
      row.classList.toggle('is-selected', check.checked);
      updateSelection();
      remember();
    });
    row.append(check);

    if (asset.kind === 'image' || asset.thumbnail) {
      const image = document.createElement('img');
      image.className = 'asset-thumb';
      image.src = asset.kind === 'image' ? asset.url : asset.thumbnail;
      image.alt = '';
      image.loading = 'lazy';
      image.referrerPolicy = 'no-referrer';
      image.addEventListener('error', () => {
        const fallback = document.createElement('span');
        fallback.className = `asset-placeholder kind-${asset.kind}`;
        fallback.textContent = labels[asset.kind];
        image.replaceWith(fallback);
      });
      row.append(image);
    } else {
      const icon = document.createElement('span');
      icon.className = `asset-placeholder kind-${asset.kind}`;
      icon.textContent = labels[asset.kind];
      row.append(icon);
    }

    const body = document.createElement('div');
    body.className = 'asset-body';

    const titleLine = document.createElement('div');
    titleLine.className = 'asset-title-line';

    const badge = document.createElement('span');
    badge.className = `kind-badge kind-${asset.kind}`;
    badge.textContent = asset.pageIndex ? `P${asset.pageIndex}` : labels[asset.kind];

    const heading = document.createElement('strong');
    const specs = [
      asset.width && asset.height ? `${asset.width}×${asset.height}` : '',
      asset.quality || '',
      asset.fps ? `${Math.round(asset.fps)}fps` : '',
    ].filter(Boolean).join(' · ');
    heading.textContent = specs || (asset.filename || labels[asset.kind]);
    titleLine.append(badge, heading);

    const detail = document.createElement('small');
    try {
      const host = new URL(asset.url).hostname.replace(/^www\./, '') || '内嵌资源';
      const extras = [
        host,
        asset.audioUrl ? '自动合并音轨' : '',
        asset.codec ? asset.codec : '',
      ].filter(Boolean);
      detail.textContent = extras.join(' · ');
    } catch {
      detail.textContent = '页面内嵌图片';
    }

    body.append(titleLine, detail);
    row.append(body);

    if (['audio', 'video', 'page-video'].includes(asset.kind)) {
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.className = 'transcribe-jump';
      jump.textContent = '转文字 →';
      jump.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        setMode('transcript');
        message('已切到「转文字」，确认格式后点底部蓝色按钮即可开始。');
      });
      row.append(jump);
    }

    $('#assets').append(row);
  }

  $('#partControls').hidden = !capture.parts?.length || capture.parts.length < 2;
  $('#partSummary').textContent = `检测到 ${capture.parts?.length || 1} 个视频分段`;
  $('#partLinks').replaceChildren();
  for (const part of capture.parts || []) {
    const link = document.createElement('a');
    link.href = part.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = `P${part.index} · ${part.title}${part.isCurrent ? '（当前）' : ''}`;
    $('#partLinks').append(link);
  }

  const article = capture.article;
  const displayTitle = cleanTitleText(article?.title || capture.title);
  $('#articleSummary').textContent = article?.text
    ? `${displayTitle} · 约 ${article.text.length.toLocaleString()} 字`
    : '当前页面未识别到结构化正文，可切换到「整页保存」。';
  $('#articlePreview').hidden = !article?.text;
  $('#articlePreview').textContent = article?.text?.slice(0, 18000) || '';
  const pageCopyMeta = $('#transcriptPageCopyMeta');
  if (pageCopyMeta) {
    pageCopyMeta.textContent = article?.text
      ? `已识别页面简介 / Shownotes（约 ${article.text.length.toLocaleString()} 字），勾选后一并保存为 Markdown`
      : '一并保存页面上的节目简介、Shownotes 或帖子正文';
  }

  const currentPart = capture.parts?.find(part => part.isCurrent);
  const hasVideo = capture.assets?.some(asset => asset.kind === 'video' || asset.kind === 'page-video');
  const primaryAudio = capture.assets?.find(asset => asset.kind === 'audio');
  const mediaLength = formatDurationMinutes(
    capture.assets?.find(asset => Number(asset.duration) > 0)?.duration || capture.transcript?.duration
  );
  const sourceBadge = $('#transcriptSourceBadge');
  if (sourceBadge) {
    if (currentPart) {
      sourceBadge.textContent = `分段 P${currentPart.index}`;
      sourceBadge.className = 'kind-badge kind-video';
    } else if (!hasVideo && primaryAudio) {
      sourceBadge.textContent = '已识别音频';
      sourceBadge.className = 'kind-badge kind-audio';
    } else if (hasVideo) {
      sourceBadge.textContent = '已识别视频';
      sourceBadge.className = 'kind-badge kind-video';
    } else {
      sourceBadge.textContent = '待识别';
      sourceBadge.className = 'kind-badge';
    }
  }
  const baseLabel = currentPart
    ? (currentPart.title || displayTitle)
    : (displayTitle || cleanTitleText(currentTab?.title) || '当前页面');
  $('#transcriptSummary').textContent = [baseLabel, mediaLength].filter(Boolean).join(' · ');
  $('#transcriptSummary').title = $('#transcriptSummary').textContent;

  renderWarnings(mode === 'transcript' ? [] : capture.warnings || []);
  updateSelection();
}

async function scan(targetMode = 'media') {
  requirePage();
  const forArticle = targetMode === 'article';
  const options = targetMode === 'transcript'
    ? {images: false, videos: true, backgrounds: false, subtitles: true}
    : {images: forArticle || $('#includeImages').checked, videos: !forArticle && $('#includeVideos').checked, backgrounds: !forArticle && $('#includeBackgrounds').checked};
  const result = await call('collect', {tabId: currentTab.id, options});
  capture = result.capture;
  chooseBest();
  render();
  await persist();
  message(targetMode === 'transcript' ? '已读取当前视频，正在准备文稿任务。' : `已识别 ${visibleAssets().length} 项素材，勾选后即可保存。`);
  return capture;
}

function setMode(value) {
  mode = ['media', 'transcript', 'article', 'page'].includes(value) ? value : 'media';
  document.querySelectorAll('[data-mode]').forEach(tab => tab.setAttribute('aria-pressed', String(tab.dataset.mode === mode)));
  for (const name of ['media', 'transcript', 'article', 'page']) {
    $(`#${name}Panel`).hidden = name !== mode;
    $(`#${name}Settings`).hidden = name !== mode;
  }
  const scroller = $('.workspace-scroll');
  if (scroller) scroller.scrollTop = 0;
  renderWarnings(mode === 'transcript' ? [] : capture?.warnings || []);
  updateSelection();
  remember();
}

async function submit() {
  requirePage();
  const targetMode = mode;
  const options = optionsFor(targetMode);
  let result;
  if (targetMode === 'page' && options.exportFormat === 'mhtml') {
    message('正在打包网页快照，关闭窗口也会在后台继续…');
    result = await call('submit-page', {tabId: currentTab.id, options});
  } else {
    if (targetMode !== 'media' || !capture) await scan(targetMode);
    const assets = targetMode === 'media' ? selectedAssets() : undefined;
    message('正在提交保存任务…');
    result = await call('submit-job', {capture, mode: targetMode, ...(assets ? {assetIds: assets.map(asset => asset.id)} : {}), options});
  }
  markConnection(true);
  await persist();
  await showHistory(result.job);
  message('任务已提交。关闭面板也会继续处理，随时可回来查看。');
}

function bytes(value) {
  if (!value) return '0 B';
  const index = Math.min(3, Math.floor(Math.log(value) / Math.log(1024)));
  return `${(value / 1024 ** index).toFixed(index ? 1 : 0)} ${['B', 'KB', 'MB', 'GB'][index]}`;
}

function jobElement(job, index = 0) {
  const item = document.createElement('article');
  item.className = 'card job';

  const top = document.createElement('div');
  top.className = 'job-header';

  const heading = document.createElement('strong');
  heading.className = 'job-title';
  heading.textContent = cleanTitleText(job.title) || '保存任务';

  const statusMap = {
    queued: ['等待中', 'queued'],
    running: ['处理中', 'running'],
    done: ['已完成', 'done'],
    failed: ['未全部完成', 'failed'],
    canceled: ['已取消', 'canceled'],
  };
  const [statusLabel, statusTone] = statusMap[job.status] || [job.status, 'queued'];
  const badge = document.createElement('span');
  badge.className = `status-pill status-${statusTone}`;
  badge.textContent = statusLabel;

  top.append(heading, badge);
  item.append(top);

  if (job.stage && job.stage !== statusLabel) {
    const stage = document.createElement('p');
    stage.className = 'job-stage';
    stage.textContent = job.stage;
    item.append(stage);
  }

  if (['queued', 'running'].includes(job.status)) {
    const progress = document.createElement('progress');
    progress.max = 100;
    if (job.progress > 0) progress.value = job.progress;
    progress.setAttribute('aria-label', '任务进度');
    item.append(progress);

    const row = document.createElement('div');
    row.className = 'row job-progress-meta';
    const amount = document.createElement('small');
    amount.textContent = job.totalBytes ? `${bytes(job.bytes)} / ${bytes(job.totalBytes)}` : '后台处理中，可随时关闭面板';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'text-button danger-text';
    cancel.textContent = '取消任务';
    cancel.addEventListener('click', () => task(async () => {
      await call('cancel-job', {jobId: job.id});
      await loadJobs();
      message('任务已取消，已完成的文件已保留。');
    }));
    row.append(amount, cancel);
    item.append(row);
  }

  if (job.error) {
    const wrap = document.createElement('div');
    wrap.className = 'job-error-wrap';
    const error = document.createElement('p');
    error.className = 'job-error';
    error.textContent = job.error;
    const actions = document.createElement('div');
    actions.className = 'job-error-actions';
    const report = document.createElement('button');
    report.type = 'button';
    report.className = 'feedback-report-btn';
    report.textContent = '提交工单 ↗';
    report.addEventListener('click', () => openIssueTicket({errorText: job.error, contextMode: job.mode || mode}).catch(() => {}));
    actions.append(report);
    wrap.append(error, actions);
    item.append(wrap);
  }

  if (job.warnings?.length) {
    const details = document.createElement('details');
    details.className = 'job-warnings';
    const summary = document.createElement('summary');
    summary.textContent = `${job.warnings.length} 条说明提示`;
    const text = document.createElement('p');
    text.textContent = job.warnings.join('\n');
    details.append(summary, text);
    item.append(details);
  }

  if (job.files?.length) {
    const details = document.createElement('details');
    details.className = 'job-files';
    if (index === 0 && job.files.length <= 3) details.open = true;
    const summary = document.createElement('summary');
    summary.textContent = `已保存 ${job.files.length} 个文件`;
    details.append(summary);

    for (const file of job.files) {
      const block = document.createElement('div');
      block.className = 'job-file';

      const name = document.createElement('strong');
      name.textContent = file.name;

      const specText = [
        bytes(file.size),
        file.media?.width && file.media?.height ? `${file.media.width}×${file.media.height}` : '',
        file.media?.fps ? `${Math.round(file.media.fps)} fps` : '',
        file.media?.audioCodec ? file.media.audioCodec.toUpperCase() : '',
      ].filter(Boolean).join(' · ');
      const spec = document.createElement('small');
      spec.className = 'job-file-spec';
      spec.textContent = specText;

      const location = document.createElement('p');
      location.className = 'job-file-path';
      location.textContent = shortPath(file.path);
      location.title = file.path;

      const actions = document.createElement('div');
      actions.className = 'job-file-actions';

      if (file.id && job.id) {
        const reveal = document.createElement('button');
        reveal.type = 'button';
        reveal.className = 'action-chip primary-chip';
        reveal.textContent = '在访达中显示';
        reveal.addEventListener('click', () =>
          call('reveal-file', {jobId: job.id, fileId: file.id})
            .then(() => message('已在访达中定位该文件。'))
            .catch(err => message(err.message || '无法定位文件，可能已被移动。', true))
        );
        actions.append(reveal);
      }

      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'action-chip';
      copy.textContent = '复制路径';
      copy.addEventListener('click', () =>
        navigator.clipboard.writeText(file.path)
          .then(() => message('已复制完整文件路径。'))
          .catch(() => message('复制失败，可直接选中路径文字复制。', true))
      );
      actions.append(copy);

      block.append(name, spec, location, actions);
      details.append(block);
    }
    item.append(details);
  }
  return item;
}

function renderJobs(jobs) {
  $('#jobs').replaceChildren();
  if (!jobs.length) {
    const empty = document.createElement('div');
    empty.className = 'card jobs-empty';
    empty.textContent = '还没有保存记录。回到采集页勾选需要的素材即可开始。';
    $('#jobs').append(empty);
  }
  jobs.slice(0, 30).forEach((job, idx) => $('#jobs').append(jobElement(job, idx)));
  clearTimeout(jobsTimer);
  if (historyOpen && jobs.some(job => ['queued', 'running'].includes(job.status))) {
    jobsTimer = setTimeout(() => loadJobs().catch(error => message(error.message, true)), 1800);
  }
}

async function loadJobs() {
  const result = await call('library-jobs');
  renderJobs(result.jobs || []);
}

async function showHistory(job) {
  historyOpen = true;
  $('#workspacePanel').hidden = true;
  $('#historyPanel').hidden = false;
  $('#historyButton').hidden = true;
  $('#backButton').hidden = false;
  if (job) renderJobs([job]);
  try {
    await loadJobs();
  } catch (error) {
    if (!job) {
      $('#jobs').replaceChildren();
      const empty = document.createElement('div');
      empty.className = 'card jobs-empty';
      empty.textContent = '暂时无法连接本地后台服务。点击顶部「重试」恢复连接后即可查看记录。';
      $('#jobs').append(empty);
      message(error.message, true);
    }
  }
}

async function directMedia() {
  const result = await call('browser-download', {assets: selectedAssets(), title: capture.title});
  message(
    `已提交 ${result.submitted} 个浏览器下载${result.failed ? `，${result.failed} 个失败` : ''}${result.skipped ? `；${result.skipped} 项需点击底部“下载所选”合并音视频` : ''}。`,
    Boolean(result.failed)
  );
}

async function pollBatch() {
  const result = await call('parts-status');
  if (!result.total || !(currentTab?.url || '').includes((result.sourceUrl || '').match(/\/video\/([^/?#]+)/)?.[1] || '\u0000')) return;
  $('#batchProgress').hidden = false;
  $('#batchLabel').textContent = result.running
    ? `正在采集 ${result.done}/${result.total} · ${result.current}`
    : `采集完成 ${result.done}/${result.total}${result.failures.length ? ` · ${result.failures.length} 段需手动播放重试` : ''}`;
  $('#batchMeter').max = result.total;
  $('#batchMeter').value = result.done;
  $('#cancelBatch').hidden = !result.running;
  $('#allParts').disabled = result.running;
  if (result.running) {
    batchTimer = setTimeout(() => pollBatch().catch(error => message(error.message, true)), 1000);
  } else if (result.capture) {
    capture = result.capture;
    chooseBest();
    render();
    await persist();
    message('全部分段已采集就绪，可直接点击底部下载。');
  }
}

async function init() {
  [currentTab] = await chrome.tabs.query({active: true, currentWindow: true});
  $('#pageTitle').textContent = cleanTitleText(currentTab?.title) || '请选择网页标签页';
  $('#pageTitle').title = currentTab?.title || '';
  const preferences = await chrome.storage.local.get(PREFERENCE_KEY);
  restoreSettings(preferences[PREFERENCE_KEY] || {});
  if (currentTab?.id) {
    const {state} = await call('capture-load', {tabId: currentTab.id});
    if (state?.capture && state.capture.sourceUrl === currentTab.url) {
      capture = state.capture;
      restoreSettings(state.settings || {});
      for (const id of state.selection || []) selected.add(id);
      if (!Array.isArray(state.selection)) chooseBest();
      render();
      setMode(state.mode);
    }
  }
  setMode(mode);
  const wakePromise = ensureConnectedSilently();
  if (!capture && /^https?:\/\//.test(currentTab?.url || '')) await task(() => scan());
  else if (!capture) message('请切到要保存的网站，再点击拾页图标。');
  await Promise.all([wakePromise, pollBatch()]);
}

function mount() {
  document.querySelectorAll('[data-mode]').forEach(button =>
    button.addEventListener('click', () => {
      setMode(button.dataset.mode);
      message('');
    })
  );
  $('#scan').addEventListener('click', () => task(scan));
  $('#reconnect').addEventListener('click', () => task(async () => {
    await connect(true);
    message(online ? '后台服务已恢复连接，可直接保存。' : '仍未连上后台服务，请参考上方提示检查。', !online);
  }));
  $('#saveButton').addEventListener('click', () => task(submit));
  $('#directMedia').addEventListener('click', () => task(directMedia));
  $('#selectBest').addEventListener('click', () => { chooseBest(); render(); remember(); });
  $('#selectAll').addEventListener('click', () => { visibleAssets().forEach(asset => selected.add(asset.id)); render(); remember(); });
  $('#selectNone').addEventListener('click', () => { selected.clear(); render(); remember(); });
  for (const id of ['minimumSize', 'includeImages', 'includeVideos', 'quality']) {
    $(`#${id}`).addEventListener('change', () => { chooseBest(); render(); remember(); });
  }
  $('#audioOnly').addEventListener('change', () => { updateFormats(); updateSelection(); remember(); });
  $('#saveTarget').addEventListener('change', () => { updateDirectory(); updateSelection(); remember(); });
  $('#settings').addEventListener('toggle', () => {
    if ($('#settings').open) {
      setTimeout(() => $('#settings').scrollIntoView?.({behavior: 'smooth', block: 'nearest'}), 30);
    }
  });
  for (const id of ['mediaFormat', 'useBrowserCookies', 'transcriptOriginal', 'transcriptReading', 'transcriptPageCopy', 'transcriptFormat', 'transcriptTimestamps', 'transcribeFallback', 'articleFormat', 'pageFormat', 'directory', 'filename', 'includeBackgrounds']) {
    $(`#${id}`)?.addEventListener('change', () => { updateSelection(); remember(); });
  }
  $('#historyButton').addEventListener('click', () => showHistory().catch(error => message(error.message, true)));
  for (const id of ['reportIssueButton', 'historyReportButton', 'feedbackReport']) {
    $(`#${id}`)?.addEventListener('click', () => openIssueTicket().catch(() => {}));
  }
  $('#backButton').addEventListener('click', () => {
    historyOpen = false;
    clearTimeout(jobsTimer);
    $('#historyPanel').hidden = true;
    $('#workspacePanel').hidden = false;
    $('#historyButton').hidden = false;
    $('#backButton').hidden = true;
    message('');
  });
  $('#directArticle').addEventListener('click', () => task(async () => {
    const data = await scan('article');
    if (!data.article.markdown) throw new Error('没有识别到正文，可改用“整页保存”。');
    const markdown = `# ${data.title}\n\n来源：<${data.sourceUrl}>\n\n${data.article.markdown}\n`;
    await chrome.downloads.download({
      url: `data:text/markdown;charset=utf-8,${encodeURIComponent(markdown)}`,
      filename: `${safeName(data.title)}.md`,
      conflictAction: 'uniquify',
      saveAs: true,
    });
    message('已交给浏览器保存 Markdown，配图保留在线链接。');
  }));
  $('#printPage').addEventListener('click', () => task(async () => {
    requirePage();
    await chrome.scripting.executeScript({
      target: {tabId: currentTab.id},
      func: () => { setTimeout(() => window.print(), 100); },
    });
    window.close();
  }));
  $('#screenshot').addEventListener('click', () => task(async () => {
    requirePage();
    const [active] = await chrome.tabs.query({active: true, currentWindow: true});
    if (active.id !== currentTab.id) throw new Error('当前网页已切换，请重新打开插件。');
    const url = await chrome.tabs.captureVisibleTab(currentTab.windowId, {format: 'png'});
    await chrome.downloads.download({
      url,
      filename: `${safeName(currentTab.title)}_截图.png`,
      conflictAction: 'uniquify',
      saveAs: true,
    });
    message('已交给浏览器保存当前画面截图。');
  }));
  $('#allParts').addEventListener('click', async () => {
    if (!capture?.parts?.length) return;
    try {
      const allowed = await chrome.permissions.request({origins: ['https://www.bilibili.com/*']});
      if (!allowed) return message('未授予权限，仍可手动逐段打开页面采集。');
      await call('parts-start', {capture, tabId: currentTab.id});
      await pollBatch();
    } catch (error) {
      message(error.message, true);
    }
  });
  $('#cancelBatch').addEventListener('click', () =>
    call('parts-cancel')
      .then(() => message('正在停止，已采集的分段会保留。'))
      .catch(error => message(error.message, true))
  );
  window.addEventListener('pagehide', () => {
    clearTimeout(jobsTimer);
    clearTimeout(batchTimer);
    clearTimeout(saveTimer);
    persist().catch(() => {});
  });
  init().catch(error => message(error.message, true));
}

if (typeof document !== 'undefined') mount();
