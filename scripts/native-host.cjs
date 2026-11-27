#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const identity = require('../config/extension-identity.json');
const projectDir = path.resolve(__dirname, '..');

function serviceEnvironment() {
  const env = { ...process.env, PORT: '5179' };
  const python = path.join(projectDir, 'python', 'bin', 'python3');
  const ffmpeg = path.join(projectDir, 'bin', 'ffmpeg');
  if (fs.existsSync(python) && fs.existsSync(ffmpeg)) {
    // The installed copy owns its engines. Do not inherit an old venv or a
    // Documents-based executable from the browser's environment.
    for (const name of ['PYTHONHOME', 'PYTHONPATH', 'PYTHONUSERBASE', 'VIRTUAL_ENV']) delete env[name];
    env.PATH = [path.join(projectDir, 'bin'), path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter);
    env.YTDLP_PYTHON = python;
    env.FFMPEG_PATH = ffmpeg;
    env.PYTHONNOUSERSITE = '1';
    env.PYTHONDONTWRITEBYTECODE = '1';
    env.DOWNLOAD_DIR = path.join(path.dirname(projectDir), 'downloads');
  }
  return env;
}

function status() {
  return new Promise(resolve => {
    const request = http.get('http://127.0.0.1:5179/api/library/status', { timeout: 1500 }, response => {
      let data = '';
      response.on('data', chunk => { data += chunk; if (data.length > 65536) request.destroy(); });
      response.on('end', () => {
        try { const result = JSON.parse(data); resolve(result.serviceId === 'material-downloader' ? result : null); }
        catch { resolve(null); }
      });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(null));
  });
}

async function startService() {
  if (await status()) return { ok: true, url: 'http://127.0.0.1:5179' };
  const runtimeDir = path.join(projectDir, '.runtime');
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const log = fs.openSync(path.join(runtimeDir, 'service.log'), 'a', 0o600);
  const child = spawn(process.execPath, [path.join(projectDir, 'server.js')], {
    cwd: projectDir, detached: true,
    env: serviceEnvironment(), stdio: ['ignore', log, log],
  });
  fs.closeSync(log);
  child.on('error', () => {});
  child.unref();
  for (let attempt = 0; attempt < 24; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 400));
    if (await status()) return { ok: true, url: 'http://127.0.0.1:5179' };
  }
  return { ok: false, error: '启动未完成。请双击“启动素材下载器”，或查看本地服务是否占用 5179 端口。' };
}

function reply(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4); header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]), () => process.exit());
}

async function main() {
  if (process.argv[2] !== `chrome-extension://${identity.id}/`) {
    reply({ ok: false, error: '扩展身份不匹配。' }); return;
  }
  let input = Buffer.alloc(0), handled = false;
  const timer = setTimeout(() => reply({ ok: false, error: '启动请求超时。' }), 15000);
  process.stdin.on('data', async chunk => {
    if (handled) return;
    input = Buffer.concat([input, chunk]);
    if (input.length < 4) return;
    const length = input.readUInt32LE(0);
    if (length > 4096) { handled = true; clearTimeout(timer); reply({ ok: false, error: '启动请求过大。' }); return; }
    if (input.length < 4 + length) return;
    handled = true; clearTimeout(timer);
    try {
      const message = JSON.parse(input.subarray(4, 4 + length));
      if (message.action === 'start') reply(await startService());
      else if (message.action === 'status') reply({ ok: Boolean(await status()) });
      else reply({ ok: false, error: '仅支持启动和状态检查。' });
    } catch (error) {
      console.error('[native-host]', error.stack || error.message);
      reply({ ok: false, error: `启动组件未能完成请求${error.code ? `（${error.code}）` : ''}。请查看本地启动日志。` });
    }
  });
}

if (require.main === module) main();
module.exports = { startService, status, serviceEnvironment };
