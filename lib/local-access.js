'use strict';

const identity = require('../config/extension-identity.json');

function checkLocalAccess(req, res) {
  const host = String(req.headers.host || '');
  const match = /^(127\.0\.0\.1|localhost):([0-9]{1,5})$/.exec(host);
  const localPort = req.socket.localPort;
  const reject = message => {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: message }));
    return false;
  };
  if (!match || Number(match[2]) !== localPort) return reject('仅允许从本机下载器访问。');
  const origin = req.headers.origin;
  const allowed = new Set([
    `http://127.0.0.1:${localPort}`,
    `http://localhost:${localPort}`,
    `chrome-extension://${identity.id}`,
  ]);
  if (origin && !allowed.has(origin)) return reject('此网页未获准访问本地下载器。');
  if (!origin && req.headers['sec-fetch-site'] === 'cross-site') return reject('请从扩展或本地工作台操作。');
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-AI-Provider, X-AI-Base-URL, X-AI-Model, X-AI-API-Key, X-OpenAI-API-Key');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return false;
  }
  if (req.method === 'POST' && !String(req.headers['content-type'] || '').match(/^(application\/json|multipart\/form-data)(?:;|$)/i)) {
    return reject('请使用下载器提交任务。');
  }
  return true;
}

module.exports = { checkLocalAccess };
