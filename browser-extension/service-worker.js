'use strict';

const APP_ORIGIN = 'http://127.0.0.1:5179';
const NATIVE_HOST = 'com.meimei.material_downloader';
const SESSION_KEY = 'shiye-tab-sessions';
const MAX_CAPTURE_BYTES = 40 * 1024 * 1024;
const MAX_SESSION_BYTES = 3 * 1024 * 1024;
const STARTUP_TIMEOUT_MS = 20000;
let batch = null;
let sessionWrite = Promise.resolve();
let offscreenCreating = null;
let offscreenUsers = 0;

async function status(timeoutMs = 2000) {
  try {
    const response = await fetch(`${APP_ORIGIN}/api/library/status`, {cache: 'no-store', signal: AbortSignal.timeout(Math.max(1, timeoutMs))});
    const data = await response.json();
    return response.ok && data.serviceId === 'material-downloader';
  } catch { return false; }
}

async function withTimeout(promise, timeoutMs, description) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(description)), Math.max(1, timeoutMs));
    })]);
  } finally { clearTimeout(timer); }
}

async function ensureService(start = false) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  if (await status()) return {online: true};
  if (!start) return {online: false};
  try {
    const answer = await withTimeout(chrome.runtime.sendNativeMessage(NATIVE_HOST, {action: 'start'}),
      deadline - Date.now(), '启动组件在 20 秒内未回应，可双击“启动素材下载器.command”后重试');
    if (answer?.error || answer?.ok === false) throw new Error(answer?.error || '启动组件未能启动');
    while (Date.now() < deadline) {
      if (await status(Math.min(2000, deadline - Date.now()))) return {online: true};
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(500, remaining)));
    }
    return {online: false, error: '启动组件已响应，但下载器在 20 秒内未就绪。请稍后重试或双击“启动素材下载器.command”。'};
  } catch (error) {
    return {online: false, error: `启动组件未连接：${String(error?.message || '未收到回应').slice(0, 300)}。可双击“安装自动启动组件.command”后重试。`};
  }
}

function jsonBytes(value) { return new TextEncoder().encode(JSON.stringify(value)).byteLength; }

async function libraryRequest({method = 'GET', path, body, start = false}) {
  const readAllowed = /^\/api\/library\/(?:status|jobs(?:\/[A-Za-z0-9_-]{1,120})?)$/;
  const writeAllowed = /^\/api\/library\/(?:captures|jobs(?:\/[A-Za-z0-9_-]{1,120}\/cancel)?|files\/[A-Za-z0-9_-]{1,120}\/[A-Za-z0-9_-]{1,120}\/reveal)$/;
  if (!((method === 'GET' && readAllowed.test(path)) || (method === 'POST' && writeAllowed.test(path)))) {
    throw new Error('不允许访问这个本地接口。');
  }
  const service = await ensureService(start);
  if (!service.online) throw new Error(service.error || '本地下载组件尚未连接。请点击“连接”或双击“启动素材下载器.command”。');
  if (body !== undefined && jsonBytes(body) > MAX_CAPTURE_BYTES) throw new Error('采集内容超过 40 MB，请减少素材或使用浏览器直接保存整页。');
  const response = await fetch(`${APP_ORIGIN}${path}`, {
    method, cache: 'no-store', signal: AbortSignal.timeout(30000),
    ...(body !== undefined ? {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {}),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : `本地保存失败（${response.status}）。`);
  return result;
}

async function submitJob(message) {
  const {capture, mode = 'media', assetIds, options = {}} = message;
  if (!capture || typeof capture !== 'object' || !/^https?:\/\//.test(capture.sourceUrl || '')) throw new Error('请先采集当前网页。');
  if (!['media', 'transcript', 'article', 'page'].includes(mode)) throw new Error('保存方式无效。');
  if (mode === 'media' && (!Array.isArray(assetIds) || !assetIds.length)) throw new Error('请先选择要下载的素材。');
  const saved = await libraryRequest({method: 'POST', path: '/api/library/captures', body: capture, start: true});
  if (!saved.id) throw new Error('本地下载组件未返回采集编号，请更新组件后重试。');
  const job = await libraryRequest({method: 'POST', path: '/api/library/jobs', body: {
    captureId: saved.id, url: capture.sourceUrl, mode, options,
    ...(mode === 'media' ? {assetIds} : {}),
  }});
  return {job: job.job || job};
}

async function getMhtmlReader() {
  const url = chrome.runtime.getURL('mhtml-reader.html');
  const findClient = async () => (await clients.matchAll({type: 'window', includeUncontrolled: true})).find(client => client.url === url);
  let client = await findClient();
  if (client) return client;
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen.createDocument({url: 'mhtml-reader.html', reasons: ['BLOBS'],
      justification: '在后台文档读取 Chrome 生成的临时网页文件，关闭浮层后仍能完成保存。'}).finally(() => { offscreenCreating = null; });
  }
  await offscreenCreating;
  client = await findClient();
  if (!client) throw new Error('未找到后台网页读取组件，请重新加载扩展后重试。');
  return client;
}

async function captureMhtmlText(tabId) {
  offscreenUsers++;
  let channel, finished = false;
  try {
    const client = await withTimeout(getMhtmlReader(), 10000, '后台网页读取组件启动超时，请重试。');
    return await withTimeout(new Promise((resolve, reject) => {
      chrome.pageCapture.saveAsMHTML({tabId}, blob => {
        if (finished) return;
        if (chrome.runtime.lastError) { reject(new Error(`生成网页快照失败：${chrome.runtime.lastError.message}`)); return; }
        if (!blob) { reject(new Error('Chrome 未生成网页快照，请等待页面加载完成后重试。')); return; }
        if (blob.size > MAX_CAPTURE_BYTES) { reject(new Error('此网页超过 40 MB，请分别保存素材或使用 Chrome 的“网页，全部”另存功能。')); return; }
        try {
          channel = new MessageChannel();
          channel.port1.onmessage = event => {
            if (typeof event.data?.error === 'string') reject(new Error(event.data.error));
            else if (typeof event.data?.mhtml === 'string') resolve(event.data.mhtml);
            else reject(new Error('后台网页读取组件返回了无效内容，请重试。'));
          };
          channel.port1.onmessageerror = () => reject(new Error('网页快照传输失败，请重试。'));
          // Transfer synchronously inside Chrome's callback, before its native
          // binding acknowledges and releases the temporary-file reference.
          // Client.postMessage supports structured cloning; runtime.sendMessage does not.
          client.postMessage({action: 'read-mhtml-blob', blob}, [channel.port2]);
        } catch (error) { reject(new Error(`传递网页快照失败：${error.message}`)); }
      });
    }), 45000, '生成或读取网页快照超过 45 秒，请等待页面稳定后重试。');
  } finally {
    finished = true;
    channel?.port1.close();
    channel?.port2.close();
    offscreenUsers--;
    if (!offscreenUsers) await chrome.offscreen.closeDocument().catch(() => {});
  }
}

async function submitPage({tabId, options = {}}) {
  if (!Number.isInteger(tabId) || tabId < 0) throw new Error('当前标签页无效。');
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:\/\//.test(tab?.url || '')) throw new Error('请在需要保存的网站页面使用整页保存。');
  const service = await ensureService(true);
  if (!service.online) throw new Error(service.error || '整页保存需要本地下载组件，请先连接。');
  if (!chrome.pageCapture?.saveAsMHTML) throw new Error('此版本的 Chrome 无法在后台保存网页，请更新 Chrome 后重试。');
  const mhtml = await captureMhtmlText(tabId);
  return submitJob({mode: 'page', options: {...options, exportFormat: 'mhtml'}, capture: {
    sourceUrl: tab.url, title: tab.title || '网页', platform: 'website', assets: [], article: {}, page: {mhtml},
    warnings: ['只保存当前已经加载的网页状态；视频文件和在线交互功能需另行保存。'],
  }});
}

function downloadAddress(asset) {
  if (typeof asset?.url !== 'string' || !['image', 'video', 'audio'].includes(asset.kind)) return '';
  if (asset.audioUrl || asset.requiresMerge || /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(asset.url)) return '';
  if (asset.url.startsWith('data:')) {
    return asset.kind === 'image' && asset.url.length <= 14 * 1024 * 1024 &&
      /^data:image\/(?:png|jpeg|webp|gif|avif);base64,[A-Za-z\d+/=]+$/i.test(asset.url) ? asset.url : '';
  }
  try {
    const url = new URL(asset.url);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

function downloadFilename(asset, title, index, total = 1) {
  let extension;
  if (asset.url.startsWith('data:')) extension = asset.url.match(/^data:image\/(png|jpeg|webp|gif|avif);/i)?.[1];
  else extension = new URL(asset.url).pathname.match(/\.(jpg|jpeg|png|gif|webp|avif|mp4|webm|mov|m4a|mp3|ogg|wav)$/i)?.[1];
  // The real MIME type is not known for extensionless CDN URLs. Let Chrome decide.
  if (!extension) return undefined;
  if (extension === 'jpeg') extension = 'jpg';
  const cleaned = String(typeof title === 'string' ? title : '素材').replace(/(?:[\s_\-—｜|·]+(?:哔哩哔哩[\s_]*bilibili|bilibili|哔哩哔哩|YouTube|小红书|抖音|知乎))+$/gi, '').trim() || String(title || '素材');
  const safe = cleaned.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').slice(0, 100) || '素材';
  return total > 1 ? `${safe}_${String(index + 1).padStart(3, '0')}.${extension}` : `${safe}.${extension}`;
}

async function browserDownload({assets, title}) {
  if (!Array.isArray(assets) || !assets.length) throw new Error('请先选择要下载的素材。');
  let submitted = 0, failed = 0, skipped = Math.max(0, assets.length - 1500);
  const seen = new Set();
  const list = assets.slice(0, 1500);
  for (const [index, asset] of list.entries()) {
    const url = downloadAddress(asset);
    if (!url || seen.has(url)) { skipped++; continue; }
    seen.add(url);
    const filename = downloadFilename(asset, title, index, list.length);
    try {
      await chrome.downloads.download({url, ...(filename ? {filename} : {}), conflictAction: 'uniquify', saveAs: false});
      submitted++;
    } catch { failed++; }
  }
  return {submitted, failed, skipped};
}

function persistTabState(message) {
  if (!Number.isInteger(message.tabId) || message.tabId < 0) return Promise.reject(new Error('当前标签页无效。'));
  // Serialize read/modify/write operations so scans and selection updates cannot overwrite each other.
  const save = async () => {
    const stored = await chrome.storage.session.get(SESSION_KEY);
    const sessions = stored[SESSION_KEY] || {};
    const state = {...(sessions[message.tabId] || {}), updatedAt: Date.now(), tabId: message.tabId};
    for (const key of ['capture', 'selection', 'settings', 'mode']) if (Object.hasOwn(message, key)) state[key] = message[key];
    if (message.capture) {
      state.needsRescan = false; state.sourceUrl = message.capture.sourceUrl;
      delete state.warning; delete state.snapshotNotStored;
    }
    // Keep large archive payloads out of Chrome's 10 MB in-memory session quota.
    if (state.capture?.page?.mhtml) {
      state.capture = {...state.capture, page: {...state.capture.page}};
      delete state.capture.page.mhtml;
      state.snapshotNotStored = true;
    }
    if (jsonBytes(state) > MAX_SESSION_BYTES) {
      state.capture = null;
      state.needsRescan = true;
      state.warning = '此页面较大，关闭浮层后需要重新扫描；筛选和保存选项仍会保留。';
    }
    if (jsonBytes(state) > MAX_SESSION_BYTES) throw new Error('选项数据过大，无法保留这次浮层状态。');
    sessions[message.tabId] = state;
    const recent = [[String(message.tabId), state], ...Object.entries(sessions)
      .filter(([id]) => id !== String(message.tabId)).sort((a, b) => b[1].updatedAt - a[1].updatedAt)].slice(0, 3);
    await chrome.storage.session.set({[SESSION_KEY]: Object.fromEntries(recent)});
    return {saved: true, ...(state.warning ? {warning: state.warning} : {})};
  };
  const pending = sessionWrite.then(save);
  sessionWrite = pending.catch(() => {});
  return pending;
}

async function loadTabState(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) throw new Error('当前标签页无效。');
  await sessionWrite;
  const stored = await chrome.storage.session.get(SESSION_KEY);
  const state = stored[SESSION_KEY]?.[tabId] || null;
  if (!state) return {state: null};
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab?.url && state.sourceUrl && tab.url !== state.sourceUrl) {
    return {state: {settings: state.settings, mode: state.mode, selection: [], capture: null, needsRescan: true}};
  }
  return {state};
}

async function collectTab(tabId, options) {
  await chrome.scripting.executeScript({target: {tabId}, files: ['collector.js']});
  const result = await chrome.scripting.executeScript({target: {tabId}, func: opts => globalThis.MaterialCollector.collect(document, opts), args: [options || {}]});
  if (!result[0]?.result) throw new Error('未能读取页面，请等待页面加载后重试。');
  return result[0].result;
}

async function waitLoaded(tabId) {
  for (let i = 0; i < 45; i++) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') return;
    await new Promise(resolve => setTimeout(resolve, 700));
  }
  throw new Error('页面加载超时');
}

async function collectAllParts(capture, tabId) {
  if (batch?.running) throw new Error('已有分段采集正在进行。');
  const allowed = await chrome.permissions.contains({origins: ['https://www.bilibili.com/*']});
  if (!allowed) throw new Error('采集其他分段需要允许访问 B站页面。');
  const parts = (capture.parts || []).filter(part => {
    try { const url = new URL(part.url); return url.origin === 'https://www.bilibili.com' && /^\/video\//.test(url.pathname); } catch { return false; }
  }).slice(0, 50);
  if (!parts.length) throw new Error('当前页面没有可识别的分段列表。');
  batch = {running: true, done: 0, total: parts.length, failures: [], cancelled: false, current: '', capture: {...capture,
    assets: capture.assets.filter(asset => asset.kind === 'image'), warnings: [...capture.warnings.filter(w => !w.includes('本次只采集'))]}};
  const job = batch;
  (async () => {
    try {
      for (const part of parts) {
        if (job.cancelled) break;
        job.current = `第 ${part.index} 段 · ${part.title}`;
        let tab;
        try {
          tab = await chrome.tabs.create({url: part.url, active: false});
          await waitLoaded(tab.id);
          let result;
          for (let attempt = 0; attempt < 8; attempt++) {
            if (job.cancelled) break;
            result = await collectTab(tab.id, {images: false, backgrounds: false});
            if (result.assets.some(asset => asset.kind === 'video' && asset.pageIndex === part.index)) break;
            await new Promise(resolve => setTimeout(resolve, 1000));
          }
          if (job.cancelled) break;
          const media = result?.assets.filter(asset => ['video', 'audio'].includes(asset.kind) && asset.pageIndex === part.index) || [];
          if (!media.some(asset => asset.kind === 'video')) throw new Error('未取得实际播放地址，请手动打开并播放后重试');
          job.capture.assets.push(...media.map(asset => ({...asset, id: `part-${part.index}-${asset.id}`, filename: part.title, pageIndex: part.index})));
        } catch (error) {
          job.failures.push({index: part.index, title: part.title, message: error.message, url: part.url});
        } finally {
          if (tab?.id) await chrome.tabs.remove(tab.id).catch(() => {});
          job.done++;
          if (Number.isInteger(tabId)) await persistTabState({tabId, capture: job.capture}).catch(() => {});
        }
      }
      if (capture.parts.length > 50) job.capture.warnings.push('分段超过 50，本次仅采集前 50 段。');
      if (job.cancelled) job.capture.warnings.push(`已取消分段采集，完成 ${job.done}/${job.total} 段；只保留已取得的素材。`);
      for (const failure of job.failures) job.capture.warnings.push(`第 ${failure.index} 段未采集成功：${failure.message}。${failure.url}`);
      job.capture.warnings.push('各分段的播放地址可能过期，请采集完成后尽快下载。');
    } finally {
      job.running = false; job.current = '';
      if (Number.isInteger(tabId)) await persistTabState({tabId, capture: job.capture}).catch(() => {});
    }
  })();
  return {started: true};
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({id: 'shiye-open', title: '用拾页采集当前页', contexts: ['page', 'image', 'video', 'audio']});
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'shiye-open') return;
  if (!tab?.id || !/^https?:/.test(tab.url || info.pageUrl || '')) return;
  let captured = false;
  try {
    const capture = await collectTab(tab.id, {images: true, videos: true, backgrounds: true});
    await persistTabState({tabId: tab.id, capture, mode: 'media'});
    captured = true;
  } catch (error) {
    await persistTabState({tabId: tab.id, settings: {lastError: error.message}}).catch(() => {});
  }
  try { await chrome.action.openPopup({windowId: tab.windowId}); }
  catch {
    // Chrome versions that cannot open an action popup still keep the capture for the next click.
    await chrome.action.setBadgeText({tabId: tab.id, text: captured ? '✓' : '!'});
    await chrome.action.setTitle({tabId: tab.id, title: captured ? '已采集当前页，点击拾页继续保存' : '点击拾页重新采集当前页面'});
  }
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return false;
  (async () => {
    switch (message?.action) {
      case 'status': return ensureService(Boolean(message.start));
      case 'collect': {
        const capture = await collectTab(message.tabId, message.options);
        await persistTabState({tabId: message.tabId, capture}).catch(() => {});
        return {capture};
      }
      case 'capture-save': return persistTabState(message);
      case 'capture-load': return loadTabState(message.tabId);
      case 'submit-job': return submitJob(message);
      case 'submit-page': return submitPage(message);
      case 'browser-download': return browserDownload(message);
      case 'library-request': return libraryRequest(message);
      case 'library-jobs': return libraryRequest({path: '/api/library/jobs', start: Boolean(message.start)});
      case 'cancel-job': {
        if (!/^[A-Za-z0-9_-]{1,120}$/.test(message.jobId || '')) throw new Error('任务编号无效。');
        const job = await libraryRequest({method: 'POST', path: `/api/library/jobs/${message.jobId}/cancel`, body: {}});
        return {job: job.job || job};
      }
      case 'reveal-file': {
        if (!/^[A-Za-z0-9_-]{1,120}$/.test(message.jobId || '') || !/^[A-Za-z0-9_-]{1,120}$/.test(message.fileId || '')) {
          throw new Error('文件编号无效。');
        }
        return libraryRequest({method: 'POST', path: `/api/library/files/${message.jobId}/${message.fileId}/reveal`, body: {}, start: true});
      }
      case 'parts-start': return collectAllParts(message.capture, message.tabId);
      case 'parts-status': return batch ? {running: batch.running, done: batch.done, total: batch.total,
        failures: batch.failures, current: batch.current, cancelled: batch.cancelled, sourceUrl: batch.capture.sourceUrl,
        ...(!batch.running ? {capture: batch.capture} : {})} : {running: false};
      case 'parts-cancel': if (batch) batch.cancelled = true; return {ok: true};
      default: throw new Error('无法识别的操作');
    }
  })().then(respond).catch(error => respond({error: error.message || '操作失败'}));
  return true;
});
