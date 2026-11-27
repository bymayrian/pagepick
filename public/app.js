(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const modes = ['media', 'article', 'page'];
  const modeNames = { media: '素材下载', article: '图文收藏', page: '整页保存' };
  const state = { mode: 'media', capture: null, groups: [], filter: 'all', submitting: false, loading: false, jobs: [], timer: null, serviceReady: false, preserveCaptureSelection: false, seenJobs: new Map() };
  const SETTINGS_KEY = 'shiyepage.preferences.v1';
  const statusNames = { queued: '排队中', running: '处理中', done: '已完成', failed: '失败', canceled: '已取消', cancelled: '已取消' };
  const activeStatuses = new Set(['queued', 'running']);
  let pollGeneration = 0;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function announce(message) { $('announcer').textContent = message; }
  function showNotice(message, tone = '') {
    $('notice').textContent = message;
    $('notice').className = `notice ${tone}`.trim();
    $('notice').hidden = !message;
  }
  function safeUrl(value, allowImageData = false) {
    if (typeof value !== 'string') return '';
    if (allowImageData && /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml);/i.test(value)) return value;
    try {
      const url = new URL(value, location.href);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
    } catch { return ''; }
  }
  function sourceUrl() {
    const value = $('sourceUrl').value.trim();
    if (!value) return '';
    try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url.href : ''; } catch { return ''; }
  }
  function isSameSource(a, b) {
    try { const first = new URL(a); const second = new URL(b); first.hash = ''; second.hash = ''; return first.href === second.href; } catch { return a === b; }
  }
  function kindOf(asset) { return ['video', 'page-video'].includes(asset.kind) ? 'video' : asset.kind; }
  function bytes(value) {
    const size = Number(value);
    if (!Number.isFinite(size) || size <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const rank = Math.min(Math.floor(Math.log(size) / Math.log(1024)), units.length - 1);
    return `${(size / (1024 ** rank)).toFixed(rank < 2 ? 0 : 1)} ${units[rank]}`;
  }
  function duration(value) {
    const seconds = Math.round(Number(value));
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    const h = Math.floor(seconds / 3600); const m = Math.floor(seconds % 3600 / 60); const s = seconds % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }
  function numericHeight(asset) {
    const parsed = Number(asset.height) || parseInt(String(asset.quality || '').match(/\d{3,4}/)?.[0] || '0', 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  function qualityScore(asset) { return numericHeight(asset) * 100000 + (Number(asset.width) || 0) * 10 + (Number(asset.fps) || 0); }
  function chooseVariant(variants, quality = $('quality').value) {
    const sorted = [...variants].sort((a, b) => qualityScore(b) - qualityScore(a));
    if (quality === 'best' || kindOf(sorted[0]) !== 'video') return sorted[0];
    return sorted.find((asset) => numericHeight(asset) <= Number(quality)) || sorted[sorted.length - 1];
  }
  function buildGroups(assets) {
    const map = new Map();
    assets.forEach((asset, index) => {
      if (!asset || !asset.id || !['image', 'video', 'page-video', 'audio'].includes(asset.kind)) return;
      const key = `${kindOf(asset)}:${asset.groupId || asset.id}`;
      if (!map.has(key)) map.set(key, { key, variants: [], enabled: true, index });
      map.get(key).variants.push(asset);
    });
    const concreteVideos = assets.filter((asset) => asset.kind === 'video');
    const includedAudio = new Set(concreteVideos.map((asset) => asset.audioUrl).filter(Boolean));
    return [...map.values()].map((group) => {
      const asset = chooseVariant(group.variants);
      const redundantAudio = asset.kind === 'audio' && includedAudio.has(asset.url);
      const redundantPage = asset.kind === 'page-video' && concreteVideos.length > 0 && (asset.groupId === 'page-link' || (asset.pageIndex && concreteVideos.some((video) => video.pageIndex === asset.pageIndex)));
      return { ...group, selectedId: asset.id, enabled: !redundantAudio && !redundantPage };
    });
  }
  function selectedAsset(group) { return group.variants.find((asset) => asset.id === group.selectedId) || group.variants[0]; }
  function visibleGroups() {
    const min = Number($('minSize').value);
    return state.groups.filter((group) => {
      const asset = selectedAsset(group); const kind = kindOf(asset);
      if (state.filter !== 'all' && kind !== state.filter) return false;
      if (kind === 'image' && min > 0 && Math.min(Number(asset.width) || 0, Number(asset.height) || 0) < min) return false;
      return true;
    });
  }
  function selectedGroups() { return state.groups.filter((group) => group.enabled); }
  function assetTitle(asset, index) {
    if (asset.filename) return asset.filename;
    if (asset.title || asset.label) return asset.title || asset.label;
    if (asset.pageIndex != null) return `分段 ${asset.pageIndex}`;
    if (asset.isCover || asset.role === 'cover' || /封面/.test(asset.quality || '')) return '封面图片';
    return `${{ image: '图片', video: '视频', audio: '音频' }[kindOf(asset)] || '素材'} ${String(index + 1).padStart(2, '0')}`;
  }
  function assetMeta(asset) {
    const parts = [];
    if (asset.width && asset.height) parts.push(`${asset.width} × ${asset.height}`);
    else if (asset.quality) parts.push(String(asset.quality));
    if (asset.fps) parts.push(`${asset.fps} fps`);
    if (duration(asset.duration)) parts.push(duration(asset.duration));
    if (!parts.length) parts.push(kindOf(asset) === 'image' ? '来源格式 · 尺寸待核验' : '下载后核验实际规格');
    return parts.join(' · ');
  }
  async function api(path, options = {}) {
    const response = await fetch(path, { ...options, credentials: 'same-origin', headers: { ...((options.body || options.method === 'POST') ? { 'Content-Type': 'application/json' } : {}), ...options.headers } });
    let payload;
    try { payload = await response.json(); } catch { throw new Error(response.ok ? '服务返回了无法识别的结果，请刷新页面后重试。' : `本地服务暂不可用（${response.status}），请确认新版服务已启动。`); }
    if (!response.ok) throw new Error(typeof payload.error === 'string' ? payload.error : payload.error?.message || payload.message || `请求失败（${response.status}）`);
    return payload;
  }
  function savePreferences() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ quality: $('quality').value, audioOnly: $('audioOnly').checked, format: $('mediaFormat').value, articleFormat: $('articleFormat').value, pageFormat: $('pageFormat').value, saveTarget: $('saveTarget').value, directory: $('directory').value }));
    } catch { /* Storage may be unavailable in a private session. */ }
  }
  function restorePreferences() {
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      for (const [id, key] of [['quality', 'quality'], ['articleFormat', 'articleFormat'], ['pageFormat', 'pageFormat'], ['saveTarget', 'saveTarget']]) {
        if ([...$(id).options].some((option) => option.value === saved[key])) $(id).value = saved[key];
      }
      $('audioOnly').checked = saved.audioOnly === true;
      updateFormatOptions(saved.format);
      if (typeof saved.directory === 'string') $('directory').value = saved.directory;
    } catch { updateFormatOptions(); }
    updateDirectory();
  }
  function updateFormatOptions(preferred) {
    const audio = $('audioOnly').checked;
    const old = preferred || $('mediaFormat').value;
    $('mediaFormat').replaceChildren();
    const choices = audio ? [['original', '原音轨 · 不转码'], ['m4a', 'M4A · 音频'], ['mp3', 'MP3 · 通用音频']] : [['mp4', 'MP4 · 通用播放'], ['mkv', 'MKV · 保留编码']];
    choices.forEach(([value, label]) => { const option = el('option', '', label); option.value = value; $('mediaFormat').append(option); });
    if (choices.some(([value]) => value === old)) $('mediaFormat').value = old;
    $('quality').disabled = audio;
    $('formatLabel').textContent = audio ? '音频格式' : '视频容器';
    $('formatHint').textContent = audio ? '原音轨不重新编码；M4A / MP3 在需要时转换。图片仍按来源格式保存。' : '按来源可用版本选择画质；仅有更高版本时保留原素材。图片按来源格式保存，不转码。';
  }
  function updateDirectory() {
    const target = $('saveTarget').value;
    $('directoryField').hidden = target === 'default';
    $('directory').placeholder = target === 'obsidian' ? 'Obsidian 库或子文件夹的完整路径' : '目标文件夹的完整路径';
    $('saveHint').textContent = target === 'obsidian' ? '每次新建笔记及附件目录；仅在选择此位置时归档到 Obsidian。' : '每次任务新建文件夹，同名内容不会覆盖。';
  }
  function updateSaveButton() {
    let label = state.mode === 'media' ? '开始下载' : state.mode === 'article' ? '保存图文' : '保存整页';
    let valid = Boolean(sourceUrl());
    if (state.mode === 'media' && state.capture) {
      const count = selectedGroups().length;
      label = count ? `下载 ${count} 项素材` : '请选择素材';
      valid = valid && count > 0;
    }
    if (state.mode === 'article') valid = valid && Boolean(state.capture?.article?.text || state.capture?.article?.markdown);
    if (state.mode === 'page') valid = valid && ($('pageFormat').value === 'mhtml' ? Boolean(state.capture?.page?.mhtml) : Boolean(state.capture?.article?.text || state.capture?.article?.markdown));
    if (state.loading) { label = '正在读取页面…'; valid = false; }
    if (state.submitting) { label = '正在创建任务…'; valid = false; }
    $('saveButtonText').textContent = label;
    $('saveButton').disabled = !valid;
  }
  function setMode(mode, syncUrl = true) {
    if (!modes.includes(mode)) mode = 'media';
    state.mode = mode;
    modes.forEach((name) => {
      $(`tab-${name}`).setAttribute('aria-selected', String(name === mode));
      $(`tab-${name}`).tabIndex = name === mode ? 0 : -1;
      $(`panel-${name}`).hidden = name !== mode;
      $(`${name}Settings`).hidden = name !== mode;
    });
    if (syncUrl) { const url = new URL(location.href); url.searchParams.set('mode', mode); history.replaceState({}, '', url); }
    updateSaveButton();
  }
  function updateSelection() {
    const visible = visibleGroups(); const selected = visible.filter((group) => group.enabled).length;
    $('selectAll').checked = visible.length > 0 && selected === visible.length;
    $('selectAll').indeterminate = selected > 0 && selected < visible.length;
    $('selectAll').disabled = visible.length === 0;
    const hiddenSelected = selectedGroups().length - selected;
    $('selectedCount').textContent = `已选 ${selectedGroups().length} 项${hiddenSelected > 0 ? `（含筛选外 ${hiddenSelected} 项）` : ''}`;
    updateSaveButton();
  }
  function renderAssets() {
    const grid = $('assetGrid'); grid.replaceChildren();
    const groups = visibleGroups();
    $('allCount').textContent = state.groups.length;
    $('mediaToolbar').hidden = !state.groups.length;
    $('selectionRow').hidden = !state.groups.length;
    $('mediaEmpty').hidden = state.groups.length > 0;
    if (state.capture && !state.groups.length) {
      $('mediaEmptyText').textContent = '当前页面暂未识别到可下载素材。可以先播放视频、滚动加载图片，再从扩展重新发送页面。';
      $('emptyLinkHint').textContent = '也可以清除当前页面，粘贴链接交给下载引擎解析。';
    } else {
      $('mediaEmptyText').textContent = '在 B站、抖音、小红书、YouTube 或官网打开扩展，识别当前页，再到这里挑选要保存的内容。';
      $('emptyLinkHint').textContent = '也可以在上方粘贴链接，直接创建下载任务。';
    }
    if (state.groups.length && !groups.length) grid.append(el('p', 'no-filter-results', '当前筛选下没有素材，试试其他类型或图片尺寸。'));
    groups.forEach((group) => {
      const asset = selectedAsset(group); const kind = kindOf(asset); const title = assetTitle(asset, group.index);
      const item = el('article', `asset-item${group.enabled ? ' is-selected' : ''}`);
      const preview = el('div', 'asset-preview');
      const button = el('button', 'asset-preview-button'); button.type = 'button'; button.setAttribute('aria-label', `预览 ${title}`);
      const thumb = safeUrl(asset.thumbnail || (kind === 'image' ? asset.url : ''), true);
      if (thumb) {
        const img = el('img'); img.src = thumb; img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
        img.addEventListener('error', () => { img.hidden = true; const placeholder = el('span', 'asset-symbol', kind === 'image' ? '▧' : '▷'); button.append(placeholder); }, { once: true });
        button.append(img);
      }
      if (kind !== 'image' || !thumb) button.append(el('span', 'asset-symbol', kind === 'audio' ? '♫' : kind === 'video' ? '▷' : '▧'));
      button.addEventListener('click', () => openPreview(asset, title));
      preview.append(button);
      const label = el('label', 'asset-check');
      const checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.checked = group.enabled; checkbox.setAttribute('aria-label', `选择 ${title}`);
      checkbox.addEventListener('change', () => { group.enabled = checkbox.checked; item.classList.toggle('is-selected', group.enabled); updateSelection(); });
      label.append(checkbox); preview.append(label);
      preview.append(el('span', 'asset-kind', asset.isCover || asset.role === 'cover' || /封面/.test(asset.quality || '') ? '封面' : { image: '图片', video: '视频', audio: '音频' }[kind]));
      const heading = el('h3', 'asset-name', title); heading.title = title;
      item.append(preview, heading, el('p', 'asset-meta', assetMeta(asset)));
      if (group.variants.length > 1) {
        const variant = el('select', 'asset-variant'); variant.setAttribute('aria-label', `${title} 的版本`);
        [...group.variants].sort((a, b) => qualityScore(b) - qualityScore(a)).forEach((candidate) => { const option = el('option', '', assetMeta(candidate)); option.value = candidate.id; option.selected = candidate.id === group.selectedId; variant.append(option); });
        variant.addEventListener('change', () => { group.selectedId = variant.value; renderAssets(); }); item.append(variant);
      }
      grid.append(item);
    });
    updateSelection();
  }
  function renderCapture() {
    const capture = state.capture;
    $('captureHeader').hidden = !capture;
    $('clearButton').hidden = !capture;
    $('captureWarnings').replaceChildren();
    const warnings = Array.isArray(capture?.warnings) ? capture.warnings : [];
    $('captureWarnings').hidden = !warnings.length;
    warnings.forEach((warning) => $('captureWarnings').append(el('p', '', typeof warning === 'string' ? warning : warning.message || JSON.stringify(warning))));
    if (capture) {
      $('capturePlatform').textContent = capture.platform || '已识别页面';
      $('captureTitle').textContent = capture.title || '未命名网页';
      $('captureDescription').textContent = `${state.groups.length} 项素材 · 同一视频的不同画质合并展示`;
      $('captureSource').href = safeUrl(capture.sourceUrl);
      $('sourceHint').textContent = '已收到浏览器页面。勾选素材后下载，也可以切换为图文收藏或整页保存。';
    } else $('sourceHint').textContent = '链接可直接下载视频；图片挑选、图文与整页保存，请从 Chrome 扩展发送页面。';
    const article = capture?.article;
    const hasArticle = Boolean(article?.text || article?.markdown);
    $('articleEmpty').hidden = hasArticle; $('articlePreview').hidden = !hasArticle;
    if (hasArticle) {
      $('articleTitle').textContent = article.title || capture.title || '未命名文章';
      const text = article.text || article.markdown;
      $('articleMeta').textContent = [article.byline, `${text.length.toLocaleString('zh-CN')} 字符`, '完整正文导出'].filter(Boolean).join(' · ');
      $('articleText').textContent = text;
      const count = (capture.assets || []).filter((asset) => asset.kind === 'image').length;
      $('articleFootnote').textContent = `页面识别到 ${count} 张图片。正文与配图依据网页结构提取，复杂页面请核对导出结果。`;
    }
    const page = capture?.page;
    const hasPage = Boolean(page?.mhtml || page?.html || hasArticle);
    const pageFormats = { mhtml: Boolean(page?.mhtml), html: hasArticle };
    $('pageReady').hidden = !hasPage;
    $('pageSummaryTitle').textContent = hasPage ? '网页内容已准备好' : '给整个网页留一份快照';
    $('pageSummaryText').textContent = hasPage ? capture.title || '可选择快照格式，或预览后打印为 PDF。' : '在目标网页打开扩展，选择「整页保存」。页面排版与已加载的内容会一起带回来。';
    $('mhtmlState').textContent = page?.mhtml ? '已捕获 · 可保存 MHTML' : '未捕获 · 请从扩展选择整页保存';
    $('htmlState').textContent = hasArticle ? '正文可导出 · 不含原布局与图片' : '未提取正文 · 请从扩展选择图文收藏';
    $('printPreviewButton').disabled = !page?.html;
    $('printHint').textContent = page?.html ? '打印效果取决于网页样式，可在打印窗口另存为 PDF。' : '打印预览需要 HTML 快照。可先保存 MHTML，再在 Chrome 中打开打印。';
    [...$('pageFormat').options].forEach((option) => { option.disabled = Boolean(capture) && !pageFormats[option.value]; });
    if (hasPage && !pageFormats[$('pageFormat').value]) $('pageFormat').value = pageFormats.mhtml ? 'mhtml' : 'html';
    renderAssets(); updatePageHint();
  }
  function updatePageHint() {
    $('pageFormatHint').textContent = $('pageFormat').value === 'mhtml' ? 'MHTML 尽量打包已加载资源，可用 Chrome 离线打开。' : 'HTML 仅保存静态正文，不含原网页布局与图片。保留页面样式请选 MHTML；图文配图请选「图文收藏」。';
    updateSaveButton();
  }
  function clearCapture(clearUrl = true) {
    state.capture = null; state.groups = []; state.preserveCaptureSelection = false;
    if (clearUrl) $('sourceUrl').value = '';
    const url = new URL(location.href); url.searchParams.delete('capture'); url.searchParams.delete('selection'); history.replaceState({}, '', url);
    renderCapture(); showNotice('');
  }
  async function loadCapture(id) {
    state.loading = true; updateSaveButton();
    try {
      const result = await api(`/api/library/captures/${encodeURIComponent(id)}`);
      state.capture = result.capture || result;
      if (!state.capture.id) throw new Error('页面记录缺少标识，请从扩展重新发送。');
      state.capture.assets = Array.isArray(state.capture.assets) ? state.capture.assets : [];
      state.groups = buildGroups(state.capture.assets);
      if (state.preserveCaptureSelection) state.groups.forEach((group) => { group.enabled = true; });
      $('sourceUrl').value = state.capture.sourceUrl || '';
      renderCapture(); announce(`页面已读取，识别到 ${state.groups.length} 项素材。`);
    } catch (error) { clearCapture(false); showNotice(`无法读取页面：${error.message}`, 'error'); }
    finally { state.loading = false; updateSaveButton(); }
  }
  function openPreview(asset, title) {
    $('previewTitle').textContent = title; $('previewContent').replaceChildren();
    const kind = kindOf(asset); const url = safeUrl(asset.url, kind === 'image');
    if (asset.kind === 'page-video' || !url) {
      $('previewContent').append(el('p', 'subtle', '此素材需要下载引擎解析，暂不能在此预览。'));
      $('previewHint').textContent = '下载后会显示实际画质、音轨和文件结果。';
    } else {
      const media = el(kind === 'image' ? 'img' : kind === 'audio' ? 'audio' : 'video'); media.src = url;
      if (kind === 'image') { media.alt = title; media.referrerPolicy = 'no-referrer'; }
      else { media.controls = true; media.preload = 'metadata'; }
      media.addEventListener('error', () => { $('previewHint').textContent = '浏览器无法预览此地址，可能需要来源页面权限或音视频合并。可以尝试下载后查看。'; }, { once: true });
      $('previewContent').append(media);
      $('previewHint').textContent = [assetMeta(asset), asset.audioUrl ? '此预览仅为视频轨，下载时会合并音轨。' : '预览直接读取来源素材；部分站点限制跨页面预览。'].join(' · ');
    }
    $('previewDialog').showModal();
  }
  function staticPrintHtml(rawHtml) {
    const documentCopy = new DOMParser().parseFromString(String(rawHtml), 'text/html');
    documentCopy.querySelectorAll('script,iframe,frame,object,embed,form,base,meta[http-equiv],link[rel="preload"],link[rel="modulepreload"]').forEach((node) => node.remove());
    documentCopy.querySelectorAll('*').forEach((node) => {
      [...node.attributes].forEach((attr) => { if (/^on/i.test(attr.name) || ['srcdoc', 'action', 'formaction', 'autofocus'].includes(attr.name)) node.removeAttribute(attr.name); });
      for (const attr of ['src', 'href', 'poster']) if (node.hasAttribute(attr)) {
        const raw = node.getAttribute(attr);
        try { const url = new URL(raw, state.capture.sourceUrl); if (['http:', 'https:', 'data:'].includes(url.protocol)) node.setAttribute(attr, url.href); else node.removeAttribute(attr); } catch { node.removeAttribute(attr); }
      }
    });
    const policy = documentCopy.createElement('meta'); policy.httpEquiv = 'Content-Security-Policy';
    policy.content = "default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline' https: http:; font-src https: http: data:; media-src 'none'; frame-src 'none'; script-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'";
    documentCopy.head.prepend(policy);
    const title = documentCopy.createElement('title'); title.textContent = state.capture.title || '网页快照'; documentCopy.head.append(title);
    return `<!doctype html>\n${documentCopy.documentElement.outerHTML}`;
  }
  async function submitJob() {
    if (state.submitting || state.loading) return;
    const url = sourceUrl();
    if (!url) { showNotice('请先输入有效的 http / https 链接，或从扩展发送页面。', 'warn'); $('sourceUrl').focus(); return; }
    if (state.mode !== 'media' && !state.capture) { showNotice('请在目标网页打开扩展并发送页面，再保存图文或整页快照。', 'warn'); return; }
    if (state.mode === 'media' && state.capture && !selectedGroups().length) { showNotice('请先勾选至少一项素材。', 'warn'); return; }
    const target = $('saveTarget').value;
    if (target !== 'default' && !$('directory').value.trim()) { showNotice('请填写保存文件夹的完整路径。', 'warn'); $('directory').focus(); return; }
    const options = { quality: $('quality').value, audioOnly: $('audioOnly').checked, format: $('mediaFormat').value, exportFormat: state.mode === 'article' ? $('articleFormat').value : state.mode === 'page' ? $('pageFormat').value : undefined, saveTarget: target, folderPerCapture: true };
    if (target !== 'default') options.directory = $('directory').value.trim();
    if ($('filename').value.trim()) options.filename = $('filename').value.trim();
    const payload = { url, mode: state.mode, options };
    if (state.capture) payload.captureId = state.capture.id;
    if (state.mode === 'media' && state.capture) payload.assetIds = selectedGroups().map((group) => selectedAsset(group).id);
    state.submitting = true; updateSaveButton(); showNotice(''); savePreferences();
    try {
      const result = await api('/api/library/jobs', { method: 'POST', body: JSON.stringify(payload) });
      const job = result.job || result;
      if (job.id) state.jobs = [job, ...state.jobs.filter((item) => item.id !== job.id)];
      renderJobs();
      showNotice('任务已创建。可以在下方查看进度、实际规格和保存结果。');
      announce('任务已创建，正在处理。');
      await loadJobs(true);
      $('jobsSection').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    } catch (error) { showNotice(`创建任务失败：${error.message}`, 'error'); }
    finally { state.submitting = false; updateSaveButton(); }
  }
  function actualSpecs(media) {
    if (!media || typeof media !== 'object') return '';
    const specs = [];
    if (media.width && media.height) specs.push(`${media.width} × ${media.height}`);
    if (media.fps || media.frameRate) specs.push(`${media.fps || media.frameRate} fps`);
    if (duration(media.duration)) specs.push(duration(media.duration));
    if (media.videoCodec) specs.push(media.videoCodec);
    if (media.audioCodec) specs.push(media.audioCodec);
    if (media.channels) specs.push(`${media.channels} 声道`);
    return specs.join(' · ');
  }
  function renderJobs() {
    const list = $('jobsList');
    const openDetails = new Set([...list.querySelectorAll('details[open]')].map((node) => node.dataset.jobId));
    const focusedCancel = document.activeElement?.dataset?.cancelId;
    list.replaceChildren();
    const jobs = [...state.jobs].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    $('jobCount').textContent = jobs.length;
    const active = jobs.filter((job) => activeStatuses.has(job.status)).length;
    $('activeCount').hidden = !active; $('activeCount').textContent = active;
    if (!jobs.length) { list.append(el('p', 'jobs-empty', '还没有任务。保存的文件和处理结果会显示在这里。')); return; }
    jobs.forEach((job) => {
      const node = el('article', 'job'); node.dataset.jobId = job.id;
      const top = el('div', 'job-top'); const main = el('div');
      main.append(el('h3', 'job-title', job.title || job.url || '下载任务'));
      const date = new Date(job.createdAt);
      const time = Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
      const size = job.totalBytes ? `${bytes(job.bytes)} / ${bytes(job.totalBytes)}` : job.bytes ? bytes(job.bytes) : '';
      main.append(el('p', 'job-meta', [modeNames[job.mode] || '下载', time, typeof job.stage === 'string' ? job.stage : '', size].filter(Boolean).join(' · ')));
      const right = el('div', 'job-right');
      const progress = Number(job.progress);
      const percentage = Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : 0;
      right.append(el('span', `job-status ${job.status || ''}`, `${statusNames[job.status] || job.status || '等待处理'}${job.status === 'running' && percentage > 0 ? ` · ${percentage.toFixed(0)}%` : ''}`));
      if (activeStatuses.has(job.status)) {
        const cancel = el('button', 'job-cancel', '取消'); cancel.type = 'button'; cancel.dataset.cancelId = job.id; cancel.setAttribute('aria-label', `取消 ${job.title || '此任务'}`);
        cancel.addEventListener('click', async () => { cancel.disabled = true; try { await api(`/api/library/jobs/${encodeURIComponent(job.id)}/cancel`, { method: 'POST' }); await loadJobs(true); } catch (error) { showNotice(`取消失败：${error.message}`, 'error'); cancel.disabled = false; } }); right.append(cancel);
      }
      top.append(main, right); node.append(top);
      if (activeStatuses.has(job.status)) {
        const track = el('div', `progress-track${percentage <= 0 ? ' indeterminate' : ''}`); const fill = el('span'); if (percentage > 0) fill.style.width = `${percentage}%`;
        track.setAttribute('role', 'progressbar'); track.setAttribute('aria-label', job.title || '下载进度'); track.setAttribute('aria-valuemin', '0'); track.setAttribute('aria-valuemax', '100'); if (percentage > 0) track.setAttribute('aria-valuenow', percentage.toFixed(0)); track.append(fill); node.append(track);
      }
      const spec = Array.isArray(job.media) ? job.media.map(actualSpecs).filter(Boolean).join('；') : actualSpecs(job.media);
      if (spec) node.append(el('p', 'job-specs', `实际规格：${spec}`));
      if (job.error) node.append(el('p', 'job-message error', typeof job.error === 'string' ? job.error : job.error.message || JSON.stringify(job.error)));
      if (Array.isArray(job.warnings) && job.warnings.length) node.append(el('p', 'job-message', job.warnings.map((warning) => typeof warning === 'string' ? warning : warning.message || JSON.stringify(warning)).join('\n')));
      if (Array.isArray(job.files) && job.files.length) {
        const details = el('details', 'job-files'); details.dataset.jobId = job.id; details.open = openDetails.has(job.id) || (job.status === 'done' && job.files.length <= 3);
        details.append(el('summary', '', `${job.files.length} 个文件 · 查看保存结果`));
        job.files.forEach((file) => {
          const row = el('div', 'file-row'); const info = el('div'); const name = file.name || file.filename || '下载文件';
          const filePath = `/api/library/files/${encodeURIComponent(job.id)}/${encodeURIComponent(file.id)}`;
          let fileUrl = safeUrl(file.url || filePath);
          if (fileUrl) { const parsed = new URL(fileUrl); if (parsed.origin !== location.origin || parsed.pathname !== filePath || parsed.username || parsed.password) fileUrl = ''; }
          if (fileUrl) { const link = el('a', '', `${name} ↗`); link.href = fileUrl; link.target = '_blank'; link.rel = 'noopener noreferrer'; info.append(link); } else info.append(el('span', '', name));
          if (file.path) info.append(el('span', 'file-path', file.path));
          const fileSpec = actualSpecs(file.media); if (fileSpec) info.append(el('span', 'file-path', `实际规格：${fileSpec}`));
          row.append(info, el('small', '', file.size ? bytes(file.size) : '已保存')); details.append(row);
        });
        node.append(details);
      }
      const previous = state.seenJobs.get(job.id);
      if (previous && previous !== job.status && !activeStatuses.has(job.status)) announce(`${job.title || '任务'}${statusNames[job.status] || job.status}`);
      state.seenJobs.set(job.id, job.status);
      list.append(node);
    });
    if (focusedCancel) [...list.querySelectorAll('[data-cancel-id]')].find((node) => node.dataset.cancelId === focusedCancel)?.focus({ preventScroll: true });
  }
  function schedulePoll() {
    clearTimeout(state.timer); state.timer = null;
    if (state.jobs.some((job) => activeStatuses.has(job.status))) state.timer = setTimeout(() => loadJobs(false), document.hidden ? 10000 : 2000);
  }
  async function loadJobs(showErrors = false) {
    const generation = ++pollGeneration;
    try {
      const result = await api('/api/library/jobs');
      if (generation !== pollGeneration) return;
      state.jobs = Array.isArray(result.jobs) ? result.jobs : [];
      renderJobs();
    } catch (error) { if (showErrors) showNotice(`无法刷新任务：${error.message}`, 'error'); }
    finally { if (generation === pollGeneration) schedulePoll(); }
  }
  async function loadStatus() {
    try {
      const result = await api('/api/library/status'); state.serviceReady = true;
      $('serviceState').textContent = ''; $('serviceState').append(el('i'), document.createTextNode('本地服务已连接')); $('serviceState').className = 'service-state ready';
      const missing = [];
      if (result.engine?.ytdlp === false) missing.push('平台视频解析引擎');
      if (result.engine?.ffmpeg === false) missing.push('音视频合并引擎');
      if (missing.length) showNotice(`本地服务已连接，${missing.join('、')}尚未就绪，部分视频功能受限。`, 'warn');
    } catch (error) {
      state.serviceReady = false;
      $('serviceState').textContent = ''; $('serviceState').append(el('i'), document.createTextNode('服务未连接')); $('serviceState').className = 'service-state error';
      showNotice(`${error.message} 请启动新版下载器后刷新页面。`, 'error');
    }
  }

  document.querySelectorAll('[data-mode]').forEach((button) => {
    button.addEventListener('click', () => setMode(button.dataset.mode));
    button.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault(); const index = modes.indexOf(state.mode);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? 2 : (index + (event.key === 'ArrowRight' ? 1 : -1) + 3) % 3;
      setMode(modes[next]); $(`tab-${modes[next]}`).focus();
    });
  });
  document.querySelectorAll('[data-filter]').forEach((button) => button.addEventListener('click', () => {
    state.filter = button.dataset.filter;
    document.querySelectorAll('[data-filter]').forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
    renderAssets();
  }));
  $('selectAll').addEventListener('change', () => { visibleGroups().forEach((group) => { group.enabled = $('selectAll').checked; }); renderAssets(); });
  $('minSize').addEventListener('change', renderAssets);
  $('quality').addEventListener('change', () => { state.groups.forEach((group) => { if (kindOf(selectedAsset(group)) === 'video') group.selectedId = chooseVariant(group.variants).id; }); renderAssets(); savePreferences(); });
  $('audioOnly').addEventListener('change', () => { updateFormatOptions(); savePreferences(); });
  $('mediaFormat').addEventListener('change', savePreferences);
  $('articleFormat').addEventListener('change', savePreferences);
  $('pageFormat').addEventListener('change', () => { updatePageHint(); savePreferences(); });
  $('saveTarget').addEventListener('change', () => { updateDirectory(); savePreferences(); });
  $('directory').addEventListener('input', savePreferences);
  $('sourceUrl').addEventListener('input', () => { if (state.capture && !isSameSource($('sourceUrl').value.trim(), state.capture.sourceUrl)) clearCapture(false); updateSaveButton(); });
  $('sourceForm').addEventListener('submit', (event) => { event.preventDefault(); submitJob(); });
  $('saveButton').addEventListener('click', submitJob);
  $('pasteButton').addEventListener('click', async () => {
    try { const text = (await navigator.clipboard.readText()).trim(); if (state.capture) clearCapture(); $('sourceUrl').value = text; updateSaveButton(); if (!sourceUrl()) showNotice('剪贴板里没有有效网页链接，请手动粘贴。', 'warn'); $('sourceUrl').focus(); }
    catch { showNotice('浏览器暂未允许读取剪贴板，请在输入框中按 ⌘V 粘贴链接。', 'warn'); $('sourceUrl').focus(); }
  });
  $('clearButton').addEventListener('click', () => { clearCapture(); $('sourceUrl').focus(); });
  ['helpButton', 'extensionHelpButton'].forEach((id) => $(id).addEventListener('click', () => $('helpDialog').showModal()));
  document.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', () => $(button.dataset.close).close()));
  $('previewDialog').addEventListener('close', () => { $('previewContent').querySelectorAll('video,audio').forEach((media) => { media.pause(); media.removeAttribute('src'); media.load(); }); $('previewContent').replaceChildren(); });
  $('printPreviewButton').addEventListener('click', () => { if (!state.capture?.page?.html) return; $('printFrame').srcdoc = staticPrintHtml(state.capture.page.html); $('printDialog').showModal(); });
  $('printButton').addEventListener('click', () => { try { $('printFrame').contentWindow.focus(); $('printFrame').contentWindow.print(); } catch { showNotice('浏览器未允许打印预览，请保存网页后用 Chrome 打开，再按 ⌘P 打印。', 'warn'); } });
  $('printDialog').addEventListener('close', () => { $('printFrame').removeAttribute('srcdoc'); });
  $('refreshJobsButton').addEventListener('click', () => loadJobs(true));
  document.addEventListener('visibilitychange', () => { if (!document.hidden && state.jobs.some((job) => activeStatuses.has(job.status))) loadJobs(false); else schedulePoll(); });
  window.addEventListener('beforeunload', () => clearTimeout(state.timer));

  restorePreferences();
  const params = new URLSearchParams(location.search);
  state.preserveCaptureSelection = params.get('selection') === 'provided';
  if (params.get('url')) $('sourceUrl').value = params.get('url');
  setMode(params.get('mode') || 'media', false);
  renderCapture();
  loadStatus();
  loadJobs(false);
  if (params.get('capture')) loadCapture(params.get('capture'));
})();
