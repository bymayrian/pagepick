'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const dns = require('node:dns/promises');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const fs = require('node:fs');

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_MEDIA_BYTES = 30 * 1024 * 1024 * 1024;

function publicAddress(address) {
  const ip = String(address).replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(ip) === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  // Only global unicast IPv6 is usable. Also reject tunneling, documentation,
  // benchmarking and special-purpose ranges inside the otherwise global block.
  if (net.isIP(ip) !== 6 || !/^[23][0-9a-f]{3}:/.test(ip)) return false;
  const first = ip.split(':').slice(0, 2).map(x => parseInt(x || '0', 16));
  if (first[0] === 0x2002 || (first[0] === 0x2001 && first[1] <= 0x1ff)) return false;
  if (first[0] === 0x2001 && first[1] === 0xdb8) return false;
  if (first[0] === 0x3fff && first[1] <= 0x0fff) return false;
  return true;
}

function parsePublicUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('链接格式不正确。'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅支持 HTTP 或 HTTPS 链接。');
  if (url.username || url.password) throw new Error('链接不能包含账号或密码。');
  if (url.port && !['80', '443'].includes(url.port)) throw new Error('仅支持网站标准的 80 / 443 端口。');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('不允许下载本机或内网地址。');
  }
  if (net.isIP(host) && !publicAddress(host)) throw new Error('不允许下载本机或内网地址。');
  return url;
}

async function resolvePublic(value, lookup = dns.lookup) {
  const url = parsePublicUrl(value);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let dnsTimer;
  const addresses = net.isIP(hostname)
    ? [{ address: hostname, family: net.isIP(hostname) }]
    : await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise((_resolve, reject) => { dnsTimer = setTimeout(() => reject(new Error('网站域名解析超时，请稍后重试。')), 12000); }),
    ]).finally(() => clearTimeout(dnsTimer));
  if (!addresses.length || addresses.some(item => !publicAddress(item.address))) {
    throw new Error('网站解析到了本机、内网或保留地址，已停止下载。');
  }
  const preferred = addresses.find(item => item.family === 4) || addresses[0];
  const alternate = addresses.find(item => item.family !== preferred.family);
  const ordered = [preferred, ...(alternate ? [alternate] : []), ...addresses.filter(item => item !== preferred && item !== alternate)];
  return { url, hostname, ...preferred, addresses: ordered };
}

function abortError() {
  const error = new Error('任务已取消。');
  error.name = 'AbortError';
  return error;
}

async function openPublic(value, { signal, referer, redirects = 6, lookup, requestImpl } = {}) {
  if (signal?.aborted) throw abortError();
  const target = await resolvePublic(value, lookup);
  if (signal?.aborted) throw abortError();
  const headers = { 'User-Agent': USER_AGENT, Accept: '*/*', 'Accept-Encoding': 'identity' };
  if (referer) {
    try { headers.Referer = parsePublicUrl(referer).href; } catch { /* no untrusted header */ }
  }
  let response;
  let lastError;
  for (const candidate of target.addresses.slice(0, 3)) {
    if (signal?.aborted) throw abortError();
    try {
      response = await new Promise((resolve, reject) => {
        const requester = requestImpl || (target.url.protocol === 'https:' ? https.request : http.request);
        let deadline;
        const request = requester(target.url, {
          method: 'GET', headers, signal,
          lookup: (_hostname, options, callback) => {
            if (typeof options === 'function') { callback = options; options = {}; }
            if (options?.all) callback(null, [{ address: candidate.address, family: candidate.family }]);
            else callback(null, candidate.address, candidate.family);
          },
          agent: false,
        }, incoming => { clearTimeout(deadline); resolve(incoming); });
        // socket timeout does not cover DNS/connect/TLS on every Node version.
        deadline = setTimeout(() => request.destroy(new Error('连接网站超时，正在尝试其他公共地址。')), 12000);
        request.setTimeout(45000, () => request.destroy(new Error('下载长时间没有响应，请稍后重试。')));
        request.on('error', error => { clearTimeout(deadline); reject(error); });
        request.end();
      });
      break;
    } catch (error) { lastError = error; }
  }
  if (!response) throw lastError || new Error('无法连接素材网站。');
  if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
    response.destroy();
    if (!response.headers.location || redirects <= 0) throw new Error('网站重定向次数过多。');
    return openPublic(new URL(response.headers.location, target.url).href, { signal, referer, redirects: redirects - 1, lookup, requestImpl });
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    const status = response.statusCode;
    if ([401, 403, 412].includes(status)) throw new Error(`网站拒绝下载（${status}）。请在已登录的网页重新提取素材后重试。`);
    if (status === 429) throw new Error('网站请求过于频繁，请稍后重试。');
    throw new Error(`下载失败，网站返回 HTTP ${status}。`);
  }
  return response;
}

async function downloadPublic(value, destination, { signal, referer, onProgress, maxBytes = MAX_MEDIA_BYTES, kind } = {}) {
  const response = await openPublic(value, { signal, referer });
  const total = Number(response.headers['content-length']) || 0;
  const contentType = String(response.headers['content-type'] || '').split(';')[0].trim();
  if (total > maxBytes) { response.destroy(); throw new Error('素材超过单文件大小限制。'); }
  if (kind && /^(text\/html|application\/json)/i.test(contentType)) {
    response.destroy();
    throw new Error('素材链接已失效或返回登录页面，请回到网页重新提取。');
  }
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) return callback(new Error('素材超过单文件大小限制。'));
      onProgress?.(bytes, total);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(response, meter, fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  } catch (error) {
    // Keep a .part file for diagnosis; callers never present it as a completed file.
    throw error;
  }
  if (!bytes || (total > 0 && bytes !== total)) throw new Error('素材下载不完整，请重试。');
  return { bytes, total, contentType };
}

async function createPublicProxy({ signal } = {}) {
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') throw new Error('Unsupported proxy method');
      const target = await resolvePublic(req.url);
      const headers = { ...req.headers, host: target.url.host };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const upstream = (target.url.protocol === 'https:' ? https : http).request(target.url, {
        method: req.method, headers, signal, agent: false,
        autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 400,
        lookup: (_host, options, callback) => options?.all ? callback(null, target.addresses) : callback(null, target.address, target.family),
      }, incoming => {
        res.writeHead(incoming.statusCode, incoming.headers);
        incoming.pipe(res);
      });
      const deadline = setTimeout(() => upstream.destroy(new Error('Proxy connect timeout')), 15000);
      upstream.once('response', () => clearTimeout(deadline));
      upstream.once('close', () => clearTimeout(deadline));
      upstream.setTimeout(45000, () => upstream.destroy());
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('Upstream unavailable'); });
      req.on('aborted', () => upstream.destroy());
      req.pipe(upstream);
    } catch {
      res.writeHead(403); res.end('Public HTTP(S) targets only');
    }
  });
  server.on('connect', async (req, client, head) => {
    try {
      if (signal?.aborted) throw abortError();
      const target = await resolvePublic(`https://${req.url}`);
      const upstream = net.connect({ host: target.hostname, port: Number(target.url.port) || 443, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 400, lookup: (_host, options, callback) => options?.all ? callback(null, target.addresses) : callback(null, target.address, target.family) });
      sockets.add(upstream);
      upstream.once('close', () => sockets.delete(upstream));
      const deadline = setTimeout(() => upstream.destroy(new Error('Proxy connect timeout')), 15000);
      upstream.once('close', () => clearTimeout(deadline));
      upstream.setTimeout(60000, () => upstream.destroy());
      upstream.once('connect', () => {
        clearTimeout(deadline);
        if (client.destroyed) return upstream.destroy();
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client); client.pipe(upstream);
      });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
      client.on('close', () => upstream.destroy());
    } catch { client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const close = () => {
    for (const socket of sockets) socket.destroy();
    server.close();
    signal?.removeEventListener('abort', close);
  };
  signal?.addEventListener('abort', close, { once: true });
  return { url: `http://127.0.0.1:${server.address().port}`, close };
}

module.exports = { USER_AGENT, publicAddress, parsePublicUrl, resolvePublic, openPublic, downloadPublic, createPublicProxy };
