/* Runs in Chrome's isolated world. Subtitle requests are made only on explicit request. */
(function (root) {
  'use strict';

  const MAX_ASSETS = 500;
  const MAX_SCRIPT = 8 * 1024 * 1024;
  const MAX_SUBTITLE_BYTES = 4 * 1024 * 1024;
  const SKIP_KEYS = /^(?:cookie|cookies|token|accessToken|password|authorization|user|userInfo|author|owner|comments|recommendations|related)$/i;

  function mediaUrl(value, base) {
    if (typeof value !== 'string' || !value.trim() || value.length > 16384) return '';
    try {
      const url = new URL(value, base);
      return /^(https?:|data:)$/.test(url.protocol) && !url.username && !url.password &&
        (url.protocol !== 'data:' || /^data:image\/(?:png|jpeg|webp|gif|avif);base64,/i.test(value)) ? url.href : '';
    } catch { return ''; }
  }

  function platformFor(value) {
    try {
      const host = new URL(value).hostname.toLowerCase();
      if (/(^|\.)bilibili\.com$/.test(host)) return 'bilibili';
      if (/(^|\.)(douyin\.com|iesdouyin\.com)$/.test(host)) return 'douyin';
      if (/(^|\.)xiaohongshu\.com$/.test(host)) return 'xiaohongshu';
      if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) return 'youtube';
      if (/(^|\.)(x\.com|twitter\.com)$/.test(host)) return 'x';
    } catch { /* Unknown page */ }
    return 'website';
  }

  function inspectTwitterAsset(rawUrl, base) {
    const valid = mediaUrl(rawUrl, base);
    if (!valid || valid.startsWith('data:')) return { url: valid };
    try {
      const parsed = new URL(valid);
      if (parsed.hostname === 'pbs.twimg.com') {
        if (/^\/media\/[A-Za-z0-9_-]+/.test(parsed.pathname)) {
          parsed.searchParams.set('name', 'orig');
          return { url: parsed.href, qualityLabel: '原图 (orig)' };
        }
        const gifMatch = parsed.pathname.match(/^\/tweet_video_thumb\/([A-Za-z0-9_-]+)/);
        if (gifMatch) {
          return {
            url: parsed.href,
            qualityLabel: 'GIF 静态封面',
            gifId: gifMatch[1],
            gifMp4: `https://video.twimg.com/tweet_video/${gifMatch[1]}.mp4`,
          };
        }
      }
    } catch { /* Keep original valid URL */ }
    return { url: valid };
  }

  // Balanced JSON extraction, without evaluating any page JavaScript.
  function assignedJson(text, marker) {
    if (typeof text !== 'string' || text.length > MAX_SCRIPT) return null;
    const markerAt = text.indexOf(marker);
    if (markerAt < 0) return null;
    const equal = text.indexOf('=', markerAt + marker.length);
    if (equal < 0 || equal - markerAt > marker.length + 12) return null;
    const start = text.slice(equal + 1).search(/[\[{]/) + equal + 1;
    if (start <= equal) return null;
    let depth = 0, quote = false, escape = false;
    for (let i = start; i < text.length; i++) {
      const char = text[i];
      if (quote) {
        if (escape) escape = false;
        else if (char === '\\') escape = true;
        else if (char === '"') quote = false;
      } else if (char === '"') quote = true;
      else if (char === '{' || char === '[') depth++;
      else if ((char === '}' || char === ']') && --depth === 0) {
        return parseJson(text.slice(start, i + 1));
      }
    }
    return null;
  }

  function parseJson(text) {
    if (typeof text !== 'string' || text.length > MAX_SCRIPT) return null;
    try { return JSON.parse(text); } catch { /* Some public page states use undefined values. */ }
    // Replace the bare literal only outside JSON strings; never use eval/Function.
    const normalized = text.replace(/"(?:\\.|[^"\\])*"|\bundefined\b/g, value => value === 'undefined' ? 'null' : value);
    try { return JSON.parse(normalized); } catch { return null; }
  }

  function walkObjects(value, visit, maxDepth = 16) {
    let count = 0;
    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > maxDepth || ++count > 12000) return;
      visit(node);
      for (const [key, child] of Object.entries(node)) if (!SKIP_KEYS.test(key)) walk(child, depth + 1);
    }
    walk(value, 0);
  }

  function candidatesFromSrcset(text, base) {
    // data: URLs contain commas and are handled by the img src path instead.
    if (!text || /^data:/i.test(text.trim())) return [];
    return text.split(',').map(part => {
      const match = part.trim().match(/^(\S+)(?:\s+(\d+(?:\.\d+)?)(w|x))?$/);
      return match ? { url: mediaUrl(match[1], base), size: Number(match[2]) || 1, unit: match[3] || 'x' } : null;
    }).filter(item => item?.url).sort((a, b) => b.size - a.size);
  }

  function bestImageCandidate(img, base) {
    const picture = img.closest('picture');
    const sources = [...(picture?.querySelectorAll('source[srcset]') || [])];
    const win = img.ownerDocument?.defaultView;
    const naturalWidth = Number(img.naturalWidth) || 0;
    const declaredWidth = Number(img.getAttribute('width')) || Number(img.clientWidth) || naturalWidth;
    const viewport = Number(win?.innerWidth) || 1280;
    const mediaBounds = source => {
      const media = source.getAttribute('media') || '';
      const max = Number(media.match(/max-width\s*:\s*([\d.]+)px/i)?.[1]) || 0;
      const min = Number(media.match(/min-width\s*:\s*([\d.]+)px/i)?.[1]) || 0;
      return {media, max, min};
    };
    const largestBound = Math.max(viewport, ...sources.map(source => {
      const {min, max} = mediaBounds(source); return Math.max(min, max ? max + 1 : 0);
    }));
    const choices = [];
    function add(node, isPictureSource = false) {
      const bounds = mediaBounds(node);
      // A density descriptor is multiplied by a CSS-size estimate, never compared
      // numerically to a width descriptor (2x is not smaller than 300w).
      const estimatedLayout = isPictureSource && sources.some(source => mediaBounds(source).max) ?
        (bounds.max || Math.max(largestBound, bounds.min)) : (declaredWidth || viewport);
      for (const item of candidatesFromSrcset(node.getAttribute('srcset'), base)) {
        let matches = false;
        try { matches = Boolean(bounds.media && win?.matchMedia?.(bounds.media).matches); } catch { /* No matchMedia in non-browser fixtures. */ }
        choices.push({...item, score: item.unit === 'w' ? item.size : item.size * estimatedLayout,
          matches, isCurrent: item.url === mediaUrl(img.currentSrc, base), inferred: item.unit !== 'w'});
      }
    }
    add(img);
    sources.forEach(source => add(source, true));
    choices.sort((a, b) => b.score - a.score || Number(b.isCurrent) - Number(a.isCurrent) || Number(b.matches) - Number(a.matches));
    const best = choices[0];
    // Keep an already loaded image if its observed size exceeds inferred candidates.
    if (best && img.currentSrc && naturalWidth > best.score) return {url: mediaUrl(img.currentSrc, base), size: naturalWidth, unit: 'w', inferred: false};
    return best || null;
  }

  function biliAssets(playinfo, base, pageIndex = 1) {
    const data = playinfo?.data || playinfo?.result || playinfo || {};
    const dash = data.dash || {};
    const audios = [...(dash.audio || []), ...(dash.dolby?.audio || []), ...(dash.flac?.audio ? [dash.flac.audio] : [])];
    const audio = audios.filter(item => mediaUrl(item.baseUrl || item.base_url, base))
      .sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0];
    const labels = new Map((data.accept_quality || []).map((id, index) => [id, data.accept_description?.[index]]));
    const result = (dash.video || []).map(video => ({
      kind: 'video', url: mediaUrl(video.baseUrl || video.base_url, base),
      audioUrl: audio ? mediaUrl(audio.baseUrl || audio.base_url, base) : undefined,
      width: Number(video.width) || undefined, height: Number(video.height) || undefined,
      fps: frameRate(video.frameRate || video.frame_rate), quality: labels.get(video.id) || `${video.height || ''}P`,
      duration: Number(dash.duration || data.timelength / 1000) || undefined,
      mimeType: video.mimeType || video.mime_type || 'video/mp4', codec: video.codecs,
      pageIndex, groupId: `bilibili-p${pageIndex}`, requiresMerge: true,
    })).filter(item => item.url);
    if (audio) result.push({kind: 'audio', url: mediaUrl(audio.baseUrl || audio.base_url, base),
      quality: '音频', mimeType: audio.mimeType || audio.mime_type || 'audio/mp4', pageIndex,
      groupId: `bilibili-audio-p${pageIndex}`});
    if (!result.length && data.durl?.length === 1) result.push({kind: 'video', url: mediaUrl(data.durl[0].url, base),
      quality: labels.get(data.quality) || '页面可用画质', duration: Number(data.timelength) / 1000,
      pageIndex, groupId: `bilibili-p${pageIndex}`});
    return result.filter(item => item.url);
  }

  function frameRate(value) {
    const parts = String(value || '').split('/').map(Number);
    const fps = parts.length === 2 ? parts[0] / parts[1] : parts[0];
    return Number.isFinite(fps) && fps > 0 ? fps : undefined;
  }

  function stateMedia(state, platform, sourceUrl) {
    const base = new URL(sourceUrl);
    const id = platform === 'douyin' ? (base.pathname.match(/\/(?:video|note)\/(\d+)/)?.[1] || base.searchParams.get('modal_id')) :
      base.pathname.match(/\/(?:explore|item)\/([a-z\d]+)/i)?.[1];
    if (!id) return [];
    const targets = [];
    walkObjects(state, node => {
      if ([node.aweme_id, node.awemeId, node.noteId, node.note_id].some(value => String(value || '') === id)) targets.push(node);
    });
    const output = [];
    const push = (url, kind, extra = {}) => { const valid = mediaUrl(url, sourceUrl); if (valid) output.push({kind, url: valid, ...extra}); };
    for (const target of targets) {
      // Restrict to media fields of the current work; do not collect recommendations/profile assets.
      const images = target.imageList || target.images || target.image_post_info?.images || [];
      for (const [index, image] of images.entries()) {
        const actual = image.urlDefault || image.url || image.display_image?.url_list?.[0] || image.url_list?.[0];
        if (actual) push(actual, 'image', {width: image.width, height: image.height, groupId: `${platform}-image-${index}`});
        for (const info of image.infoList || []) push(info.url, 'image', {width: image.width, height: image.height,
          quality: info.imageScene || '页面提供版本', groupId: `${platform}-image-${index}`});
      }
      const video = target.video || {};
      const addresses = [video.play_addr, video.playAddr, ...(video.bit_rate || video.bitRate || []).map(v => v.play_addr || v.playAddr)].filter(Boolean);
      for (const addr of addresses) {
        const url = addr.url_list?.[0] || addr.urlList?.[0] || (typeof addr === 'string' ? addr : '');
        push(url, 'video', {width: addr.width || video.width, height: addr.height || video.height,
          groupId: `${platform}-video`, quality: addr.height ? `${addr.height}P` : '页面提供版本'});
      }
      const streams = video.media?.stream || {};
      for (const versions of Object.values(streams)) {
        if (!Array.isArray(versions)) continue;
        for (const stream of versions) push(stream.masterUrl || stream.master_url, 'video', {
          width: stream.width, height: stream.height, quality: stream.qualityType || stream.quality_type || `${stream.height || ''}P`,
          codec: stream.videoCodec, groupId: `${platform}-video`});
      }
    }
    return output;
  }

  function subtitleUrl(value, base, platform) {
    const valid = mediaUrl(value, base);
    if (!valid || !/^https?:/.test(valid)) return '';
    const url = new URL(valid);
    if (platform === 'bilibili' && (url.protocol !== 'https:' || !/(^|\.)(hdslb\.com|bilibili\.com)$/.test(url.hostname))) return '';
    if (platform === 'youtube' && (url.protocol !== 'https:' || !/(^|\.)youtube\.com$/.test(url.hostname) || url.pathname !== '/api/timedtext')) return '';
    return url.href;
  }

  function subtitlePriority(track) {
    return (/^(?:ai-)?(?:zh|cmn|yue)(?:-|$)/i.test(track.language || '') ? 0 : 2) + Number(Boolean(track.automatic));
  }

  function biliPageIdentity(sourceUrl) {
    const page = new URL(sourceUrl);
    const candidate = page.pathname.match(/\/video\/(BV[a-zA-Z0-9]{10})(?:\/|$)/)?.[1] || page.searchParams.get('bvid');
    const bvid = /^BV[a-zA-Z0-9]{10}$/.test(candidate || '') ? candidate : '';
    const aid = page.pathname.match(/\/video\/av(\d+)(?:\/|$)/i)?.[1] || '';
    return {bvid, aid, pageIndex: Math.max(1, Number(page.searchParams.get('p')) || 1)};
  }

  function biliInitialMediaMatches(initialState, sourceUrl) {
    const {bvid, aid, pageIndex} = biliPageIdentity(sourceUrl);
    const video = initialState?.videoData;
    if (!video || (!bvid && !aid)) return null;
    if (bvid ? video.bvid !== bvid : String(video.aid) !== aid) return false;
    const initialPage = Number(initialState.p);
    const hasInitialPage = Number.isInteger(initialPage) && initialPage > 0;
    if (hasInitialPage && initialPage !== pageIndex) return false;
    const initialCid = Number(initialState.cid) || Number(video.cid);
    const currentCid = Number(video.pages?.find(part => Number(part.page) === pageIndex)?.cid);
    if (initialCid > 0 && currentCid > 0 && initialCid !== currentCid) return false;
    if (hasInitialPage || (initialCid > 0 && currentCid > 0)) return true;
    if (video.pages?.length === 1 && pageIndex === 1) return true;
    // A list of all parts alone does not tell us which part produced __playinfo__.
    return null;
  }

  // Keep the transcript complete. An oversized or malformed subtitle is rejected,
  // rather than silently exporting a shortened document as the full video script.
  function biliSubtitleEntries(data) {
    if (!Array.isArray(data?.body) || !data.body.length || data.body.length > 60000) return null;
    const entries = [];
    let textLength = 0;
    for (const cue of data.body) {
      if (!cue || typeof cue.content !== 'string') return null;
      const start = Number(cue.from), end = Number(cue.to);
      const text = cue.content.replace(/\r\n?/g, '\n').trim();
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return null;
      if ((textLength += text.length) > 1500000) return null;
      if (text) entries.push({start, end, text});
    }
    return entries.length ? entries : null;
  }

  async function subtitleJson(fetcher, url, credentials = 'omit') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let reader;
    try {
      const response = await fetcher(url, {credentials, signal: controller.signal, redirect: 'error'});
      if (!response.ok || Number(response.headers?.get('content-length')) > MAX_SUBTITLE_BYTES) throw new Error('subtitle-response');
      if (response.body?.getReader) {
        reader = response.body.getReader();
        const decoder = new TextDecoder();
        let text = '', bytes = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if ((bytes += chunk.value.byteLength) > MAX_SUBTITLE_BYTES) throw new Error('subtitle-too-large');
          text += decoder.decode(chunk.value, {stream: true});
        }
        text += decoder.decode();
        return JSON.parse(text);
      }
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > MAX_SUBTITLE_BYTES) throw new Error('subtitle-too-large');
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
      if (reader) await reader.cancel().catch(() => {});
    }
  }

  function youtubeSubtitleTracks(state, sourceUrl) {
    const page = new URL(sourceUrl);
    const videoId = page.searchParams.get('v') || page.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]+)/)?.[1] ||
      (page.hostname === 'youtu.be' ? page.pathname.slice(1).split('/')[0] : '');
    // YouTube reuses the document when navigating between videos. Never use a
    // previous video's initial response for the newly visible URL.
    if (!videoId || state?.videoDetails?.videoId !== videoId) return [];
    const captions = state.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!Array.isArray(captions)) return [];
    return captions.slice(0, 12).map((track, index) => {
      const valid = subtitleUrl(track?.baseUrl, sourceUrl, 'youtube');
      if (!valid) return null;
      const url = new URL(valid);
      url.searchParams.set('fmt', 'json3'); url.searchParams.delete('xosf');
      return {id: `youtube-subtitle-${index + 1}`, language: String(track.languageCode || 'und').slice(0, 40),
        label: String(track.name?.simpleText || track.name?.runs?.map(run => run.text || '').join('') || track.languageCode || '字幕').slice(0, 120),
        automatic: track.kind === 'asr', url: url.href, format: 'json3'};
    }).filter(Boolean).sort((a, b) => subtitlePriority(a) - subtitlePriority(b));
  }

  async function collectTranscript(doc, capture, initialState, youtubeState) {
    const transcript = {tracks: []};
    const mediaDuration = capture.assets.find(asset => Number(asset.duration) > 0)?.duration || Number(doc.querySelector('video,audio')?.duration);
    if (Number.isFinite(mediaDuration) && mediaDuration > 0) transcript.duration = mediaDuration;
    if (capture.platform === 'bilibili') {
      const {bvid, aid, pageIndex} = biliPageIdentity(capture.sourceUrl);
      transcript.pageIndex = pageIndex;
      transcript.mediaMatchesPage = biliInitialMediaMatches(initialState, capture.sourceUrl) === true;
      if (!transcript.mediaMatchesPage) delete transcript.duration;
      if (!bvid && !aid) {
        transcript.unavailableReason = '当前页面未识别到视频编号，下载时将尝试解析页面。';
        return transcript;
      }
      transcript.videoId = bvid || `av${aid}`;
      const fetcher = doc.defaultView?.fetch?.bind(doc.defaultView) || root.fetch?.bind(root);
      if (!fetcher) return {...transcript, unavailableReason: '浏览器暂时无法读取字幕，下载时将继续尝试。'};
      try {
        let videoData = initialState?.videoData;
        const matches = bvid ? videoData?.bvid === bvid : String(videoData?.aid) === aid;
        // Refresh public metadata when the SPA still contains another video's
        // initial JSON, or when the selected part is absent from that JSON.
        if (!matches || !videoData?.pages?.some(part => Number(part.page) === pageIndex && Number(part.cid) > 0)) {
          const viewUrl = new URL('https://api.bilibili.com/x/web-interface/view');
          viewUrl.searchParams.set(bvid ? 'bvid' : 'aid', bvid || aid);
          const view = await subtitleJson(fetcher, viewUrl.href, 'include');
          videoData = view.code === 0 ? view.data : null;
        }
        const part = videoData?.pages?.find(item => Number(item.page) === pageIndex);
        if (!Number.isSafeInteger(Number(part?.cid)) || Number(part.cid) <= 0) {
          return {...transcript, unavailableReason: '未取得当前分段信息，下载时将尝试解析页面。'};
        }
        transcript.cid = Number(part.cid);
        if (Number(part.duration) > 0) transcript.duration = Number(part.duration);
        const playerUrl = new URL('https://api.bilibili.com/x/player/wbi/v2');
        playerUrl.searchParams.set(bvid ? 'bvid' : 'aid', bvid || aid);
        playerUrl.searchParams.set('cid', String(part.cid));
        const player = await subtitleJson(fetcher, playerUrl.href, 'include');
        if (player.code !== 0) throw new Error('subtitle-list-unavailable');
        const subtitles = player.data?.subtitle?.subtitles;
        transcript.tracks = (Array.isArray(subtitles) ? subtitles : []).slice(0, 12).map((track, index) => ({
          id: `bilibili-p${pageIndex}-subtitle-${index + 1}`, language: String(track?.lan || 'und').slice(0, 40),
          label: String(track?.lan_doc || track?.lan || '字幕').slice(0, 120),
          automatic: /^ai-/i.test(track?.lan || '') || Number(track?.ai_type) > 0,
          url: subtitleUrl(track?.subtitle_url, capture.sourceUrl, 'bilibili'), format: 'bilibili-json',
        })).filter(track => track.url).sort((a, b) => subtitlePriority(a) - subtitlePriority(b));
        if (!transcript.tracks.length) {
          transcript.unavailableReason = player.data?.need_login_subtitle ? '当前页面的字幕需要登录后读取，未取得时将转写音频。' : '当前分段未提供可读取字幕，将尝试转写音频。';
          return transcript;
        }
        // Fetch the preferred track while the page address is fresh; retaining
        // only a signed URL would make reopening the popup unreliable later.
        for (const track of transcript.tracks.slice(0, 2)) {
          try {
            const entries = biliSubtitleEntries(await subtitleJson(fetcher, track.url));
            if (entries) { track.entries = entries; break; }
          } catch { /* The backend can retry the supplied public subtitle URL. */ }
        }
        if (!transcript.tracks.some(track => track.entries)) transcript.unavailableReason = '已找到字幕地址，下载时将重试读取；仍不可用时转写音频。';
      } catch {
        transcript.unavailableReason = '暂未读取到字幕，下载时将继续尝试字幕或转写音频。';
      }
      return transcript;
    }
    if (capture.platform === 'youtube') {
      transcript.tracks = youtubeSubtitleTracks(youtubeState, capture.sourceUrl);
      const duration = Number(youtubeState?.videoDetails?.lengthSeconds);
      if (transcript.tracks.length && duration > 0) transcript.duration = duration;
    } else {
      for (const track of doc.querySelectorAll('video track[kind="subtitles"],video track[kind="captions"],audio track[kind="subtitles"],audio track[kind="captions"]')) {
        const url = subtitleUrl(track.src || track.getAttribute('src'), capture.sourceUrl);
        if (!url || transcript.tracks.length >= 12 || transcript.tracks.some(item => item.url === url)) continue;
        transcript.tracks.push({id: `page-subtitle-${transcript.tracks.length + 1}`, language: (track.srclang || track.getAttribute('srclang') || 'und').slice(0, 40),
          label: (track.label || track.getAttribute('label') || '网页字幕').slice(0, 120), automatic: false, url, format: 'vtt'});
      }
      transcript.tracks.sort((a, b) => subtitlePriority(a) - subtitlePriority(b));
    }
    if (!transcript.tracks.length) transcript.unavailableReason = '页面未提供可直接读取的字幕，下载时将继续尝试字幕或转写音频。';
    return transcript;
  }

  function collect(doc, options = {}) {
    const sourceUrl = doc.location?.href || options.sourceUrl || '';
    const platform = platformFor(sourceUrl);
    const meta = property => doc.querySelector(`meta[property="${property}"],meta[name="${property}"]`)?.content || '';
    const title = (meta('og:title') || doc.title || '未命名页面').trim().slice(0, 500);
    const assets = [], warnings = [], parts = [], seen = new Set();
    const push = asset => {
      asset.url = mediaUrl(asset.url, sourceUrl);
      if (!asset.url || assets.length >= MAX_ASSETS) return;
      const key = `${asset.kind}:${asset.url}`;
      if (seen.has(key)) return;
      seen.add(key);
      assets.push({...asset, id: `asset-${assets.length + 1}`});
    };

    let playinfo = null, initialState = null, youtubeState = null;
    for (const script of doc.scripts || []) {
      const text = script.textContent || '';
      if (text.length > MAX_SCRIPT) continue;
      if (platform === 'bilibili') {
        if (text.includes('__playinfo__')) playinfo = assignedJson(text, '__playinfo__') || playinfo;
        if (text.includes('__INITIAL_STATE__')) initialState = assignedJson(text, '__INITIAL_STATE__') || initialState;
      }
      if (options.subtitles === true && platform === 'youtube' && text.includes('ytInitialPlayerResponse')) {
        youtubeState = assignedJson(text, 'ytInitialPlayerResponse') || youtubeState;
      }
      if (platform === 'douyin' || platform === 'xiaohongshu') {
        let state = null;
        if (script.id === 'RENDER_DATA') { try { state = parseJson(decodeURIComponent(text)); } catch { /* Invalid JSON */ } }
        if (!state && /application\/json/.test(script.type)) state = parseJson(text);
        for (const marker of ['__INITIAL_STATE__', '_ROUTER_DATA', '__NEXT_DATA__']) {
          if (!state && text.includes(marker)) state = assignedJson(text, marker);
        }
        if (state) stateMedia(state, platform, sourceUrl).forEach(push);
      }
      if (script.type === 'application/ld+json') {
        const json = parseJson(text);
        walkObjects(json, node => {
          if ([node['@type']].flat().includes('VideoObject')) {
            push({kind: 'video', url: node.contentUrl, thumbnail: [node.thumbnailUrl].flat()[0], quality: '网页元数据'});
          }
        });
      }
    }

    const biliMediaMatches = platform === 'bilibili' ? biliInitialMediaMatches(initialState, sourceUrl) : true;
    if (platform === 'bilibili') {
      const pageIndex = Math.max(1, Number(new URL(sourceUrl).searchParams.get('p')) || 1);
      if (biliMediaMatches !== false && (options.subtitles !== true || biliMediaMatches === true)) {
        biliAssets(playinfo, sourceUrl, pageIndex).forEach(push);
      } else if (playinfo) {
        warnings.push('页面内的旧播放信息无法确认属于当前视频和分段，下载时将重新解析当前链接。');
      }
      const pages = initialState?.videoData?.pages || [];
      for (const page of pages) {
        const url = new URL(sourceUrl); url.searchParams.set('p', page.page);
        parts.push({index: page.page, pageIndex: page.page, title: page.part || `第 ${page.page} 段`, url: url.href, isCurrent: page.page === pageIndex});
      }
      if (parts.length > 1) warnings.push(`共有 ${parts.length} 个分段，本次只采集第 ${pageIndex} 段；其他分段请先打开再采集，或在下载器使用完整视频链接尝试下载全部。`);
      if (!assets.some(asset => asset.kind === 'video')) warnings.push('尚未读到 B站实际播放地址。请先播放当前视频再采集；页面链接也可交给下载器尝试解析。');
      if (assets.some(asset => asset.requiresMerge) && !assets.some(asset => asset.kind === 'audio')) warnings.push('当前只取得视频画面，尚未取得音轨；可先播放后重新采集，避免保存无声视频。');
      if ((playinfo?.data?.durl?.length || 0) > 1) warnings.push('当前播放地址由多个片段构成，请使用下载器解析页面链接，避免只保存其中一段。');
    }

    const xGifs = new Map();
    if (options.images !== false) {
      let imageIndex = 0;
      for (const img of doc.querySelectorAll('img')) {
        if (img.closest('form,[contenteditable="true"]')) continue;
        const groupId = `page-image-${++imageIndex}`;
        const best = bestImageCandidate(img, sourceUrl);
        const usesCurrent = !best || best.url === mediaUrl(img.currentSrc || img.src, sourceUrl);
        const rawCandidate = best?.url || img.currentSrc || img.src || img.getAttribute('data-src');
        const tw = inspectTwitterAsset(rawCandidate, sourceUrl);
        if (tw.gifId && tw.gifMp4) xGifs.set(tw.gifId, { url: tw.gifMp4, thumbnail: tw.url });
        push({kind: 'image', url: tw.url,
          width: best?.unit === 'w' ? best.size : usesCurrent ? img.naturalWidth || undefined : undefined,
          height: usesCurrent ? img.naturalHeight || undefined : undefined,
          quality: tw.qualityLabel || (best ? best.inferred ? `响应式大图候选 · ${best.size}x` : 'srcset 最大宽度候选' : '页面图片'), groupId,
          filename: (img.alt || '').slice(0, 140)});
      }
      const coverTw = inspectTwitterAsset(meta('og:image') || meta('twitter:image'), sourceUrl);
      if (coverTw.gifId && coverTw.gifMp4) xGifs.set(coverTw.gifId, { url: coverTw.gifMp4, thumbnail: coverTw.url });
      push({kind: 'image', url: coverTw.url, quality: coverTw.qualityLabel || '页面封面'});
      if (options.backgrounds !== false) {
        const win = doc.defaultView;
        let count = 0;
        for (const node of doc.querySelectorAll('body *')) {
          if (++count > 6000) { warnings.push('页面元素较多，背景图检查限于前 6000 个元素。'); break; }
          if (node.closest('form,[contenteditable="true"]')) continue;
          const background = win?.getComputedStyle(node).backgroundImage || '';
          for (const match of background.matchAll(/url\(["']?([^"')]+)["']?\)/g)) {
            push({kind: 'image', url: match[1], quality: '背景图'});
          }
        }
      }
    }
    if (options.videos !== false) {
      for (const img of doc.querySelectorAll('img[src*="tweet_video_thumb/"], video[poster*="tweet_video_thumb/"]')) {
        const tw = inspectTwitterAsset(img.getAttribute('poster') || img.getAttribute('src'), sourceUrl);
        if (tw.gifId && tw.gifMp4) xGifs.set(tw.gifId, { url: tw.gifMp4, thumbnail: tw.url });
      }
      for (const [gifId, gif] of xGifs.entries()) {
        push({kind: 'video', url: gif.url, thumbnail: gif.thumbnail, quality: 'GIF 动图 · MP4', groupId: `x-gif-${gifId}`});
      }
      for (const [index, media] of [...doc.querySelectorAll('video,audio')].entries()) {
        // During SPA navigation even a <video> can briefly contain the old work.
        // A transcript request must use a verified current stream or resolve the URL again.
        if (platform === 'bilibili' && options.subtitles === true && biliMediaMatches !== true) continue;
        const kind = media.tagName.toLowerCase() === 'audio' ? 'audio' : 'video';
        const urls = [media.currentSrc, media.src || media.getAttribute('src'), ...[...media.querySelectorAll('source')].map(s => s.src || s.getAttribute('src'))].filter(Boolean);
        for (const url of urls) {
          if (url.startsWith('blob:')) { if (!warnings.includes('部分播放器使用临时媒体流，页面中的 blob 地址不能直接下载。')) warnings.push('部分播放器使用临时媒体流，页面中的 blob 地址不能直接下载。'); continue; }
          push({kind, url, width: media.videoWidth || undefined, height: media.videoHeight || undefined,
            duration: Number.isFinite(media.duration) ? media.duration : undefined,
            thumbnail: media.poster || undefined, groupId: `page-media-${index}`, quality: '当前播放器'});
        }
      }
      if (!assets.some(asset => asset.kind === 'audio' || asset.kind === 'video')) {
        let nextEpisode = null;
        const nextScript = doc.getElementById?.('__NEXT_DATA__') || doc.querySelector?.('script#__NEXT_DATA__');
        if (nextScript?.textContent) {
          const parsed = parseJson(nextScript.textContent);
          nextEpisode = parsed?.props?.pageProps?.episode || parsed?.props?.pageProps?.podcastEpisode || null;
        }
        const episodeAudio = nextEpisode?.enclosure?.url || nextEpisode?.media?.source?.url || meta('og:audio:secure_url') || meta('og:audio');
        if (episodeAudio) {
          const epDuration = Number(nextEpisode?.duration);
          push({
            kind: 'audio',
            url: episodeAudio,
            duration: Number.isFinite(epDuration) && epDuration > 0 ? epDuration : undefined,
            thumbnail: mediaUrl(nextEpisode?.image?.picUrl || nextEpisode?.podcast?.image?.picUrl || meta('og:image'), sourceUrl) || undefined,
            groupId: 'page-episode-audio',
            quality: '播客音频',
          });
        }
      }
    }
    if (platform === 'x') {
      if (/\/status\/\d+/.test(sourceUrl)) {
        const cleanStatusUrl = sourceUrl.replace(/(\/status\/\d+)\/(?:photo|video)\/\d+.*$/, '$1');
        push({kind: 'page-video', url: cleanStatusUrl, quality: '由下载器解析推文视频', groupId: 'page-link'});
      }
    } else if (platform !== 'website') {
      push({kind: 'page-video', url: sourceUrl, quality: '由下载器解析页面', groupId: 'page-link'});
    }
    if (['douyin', 'xiaohongshu'].includes(platform)) warnings.push('只采集当前作品已加载的地址，不保证无水印；未加载的图集图片需在网页中浏览后重新采集。');
    if (platform === 'youtube') warnings.push('YouTube 视频通过本地下载器解析，浏览器扩展不提取账号凭据；受访问限制的视频可能无法下载。');
    if (assets.length >= MAX_ASSETS) warnings.push(`本次最多采集 ${MAX_ASSETS} 项素材，可缩小页面范围后再试。`);

    const article = extractArticle(doc, sourceUrl, title);
    if (!article.text) {
      const nextScript = doc.getElementById?.('__NEXT_DATA__') || doc.querySelector?.('script#__NEXT_DATA__');
      const ep = nextScript?.textContent ? parseJson(nextScript.textContent)?.props?.pageProps?.episode : null;
      if (typeof ep?.description === 'string' && ep.description.trim()) {
        const cleanDesc = ep.description.replace(/\r\n?/g, '\n').trim().slice(0, 1500000);
        article.text = cleanDesc;
        article.markdown = cleanDesc;
      }
    }
    const capture = {sourceUrl, title, platform, assets, article, warnings, parts,
      capturedAt: new Date().toISOString()};
    if (options.subtitles === true) return collectTranscript(doc, capture, initialState, youtubeState).then(transcript => ({...capture, transcript}));
    return capture;
  }

  function extractArticle(doc, sourceUrl, title) {
    const source = doc.querySelector('article') || doc.querySelector('[class*="shownotes" i], .sn-content') || doc.querySelector('main') || doc.querySelector('[role="main"]') || doc.body;
    if (!source) return {title, text: '', markdown: ''};
    const clone = source.cloneNode(true);
    clone.querySelectorAll('script,style,noscript,nav,footer,aside,form,input,textarea,button,select,iframe,svg,canvas,[contenteditable="true"],[hidden],[aria-hidden="true"]').forEach(node => node.remove());
    const escape = value => (value || '').replace(/[\\`*_{}[\]<>]/g, '\\$&');
    let count = 0;
    function render(node) {
      if (++count > 30000) return '';
      if (node.nodeType === 3) return escape(node.textContent).replace(/\s+/g, ' ');
      if (node.nodeType !== 1) return '';
      const tag = node.tagName.toLowerCase();
      if (tag === 'img') {
        const largest = bestImageCandidate(node, sourceUrl);
        const url = mediaUrl(largest?.url || node.getAttribute('src') || node.getAttribute('data-src'), sourceUrl);
        return url ? `\n\n![${escape(node.alt)}](<${url.replace(/>/g, '%3E')}>)\n\n` : '';
      }
      if (tag === 'br') return '\n';
      if (tag === 'hr') return '\n\n---\n\n';
      if (tag === 'pre') return `\n\n\`\`\`\n${node.textContent.replace(/```/g, '``\u200b`')}\n\`\`\`\n\n`;
      const content = [...node.childNodes].map(render).join('');
      if (/^h[1-6]$/.test(tag)) return `\n\n${'#'.repeat(Number(tag[1]))} ${content.trim()}\n\n`;
      if (tag === 'a') {
        const href = mediaUrl(node.getAttribute('href'), sourceUrl);
        return href && content.trim() ? `[${content.trim()}](<${href.replace(/>/g, '%3E')}>)` : content;
      }
      if (tag === 'strong' || tag === 'b') return content.trim() ? `**${content.trim()}**` : '';
      if (tag === 'em' || tag === 'i') return content.trim() ? `*${content.trim()}*` : '';
      if (tag === 'code') return `\`${content.replace(/`/g, 'ˋ')}\``;
      if (tag === 'li') return `\n- ${content.trim()}\n`;
      if (tag === 'blockquote') return `\n\n${content.trim().split('\n').map(line => `> ${line}`).join('\n')}\n\n`;
      if (['p', 'div', 'section', 'article', 'main', 'ul', 'ol', 'figure', 'figcaption', 'tr'].includes(tag)) return `\n\n${content.trim()}\n\n`;
      if (tag === 'td' || tag === 'th') return `${content.trim()} | `;
      return content;
    }
    const markdown = render(clone).replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1500000);
    for (const block of clone.querySelectorAll('p,div,section,article,main,li,h1,h2,h3,h4,h5,h6,tr,br')) {
      block.appendChild(doc.createTextNode('\n'));
    }
    const text = (clone.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1500000);
    const byline = doc.querySelector('meta[name="author"]')?.content;
    return {title, ...(byline ? {byline: byline.slice(0, 200)} : {}), text, markdown};
  }

  const api = {collect, extractArticle, mediaUrl, platformFor, assignedJson, parseJson, candidatesFromSrcset, bestImageCandidate, biliAssets, stateMedia,
    biliSubtitleEntries, youtubeSubtitleTracks};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MaterialCollector = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
