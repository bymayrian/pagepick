#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const identity = require('../config/extension-identity.json');

const quote = value => `'${String(value).replace(/'/g, "'\\''")}'`;

function install() {
  if (process.platform !== 'darwin') throw new Error('此安装入口适用于 macOS；其他系统可手动运行 npm start。');
  const support = path.join(os.homedir(), 'Library', 'Application Support', '拾页');
  const logs = path.join(os.homedir(), 'Library', 'Logs', '拾页');
  const folder = path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts');
  for (const dir of [support, logs, folder]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const launcher = path.join(support, 'native-launcher');
  const manifestPath = path.join(folder, `${identity.nativeHost}.json`);
  const source = path.resolve(__dirname, 'native-host.cjs');
  const log = path.join(logs, 'native-host.log');
  const searchPath = [...new Set([path.dirname(process.execPath), ...String(process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir)), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])];
  const launcherSource = [
    '#!/bin/sh',
    `export PATH=${quote(searchPath.join(path.delimiter))}`,
    `exec ${quote(process.execPath)} ${quote(source)} "$@" 2>> ${quote(log)}`,
    '',
  ].join('\n');
  const manifest = { name: identity.nativeHost, description: '启动拾页本地服务', path: launcher, type: 'stdio', allowed_origins: [`chrome-extension://${identity.id}/`] };

  const launcherTemporary = `${launcher}.${process.pid}.tmp`;
  const manifestTemporary = `${manifestPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(launcherTemporary, launcherSource, { mode: 0o700, flag: 'wx' });
    fs.writeFileSync(manifestTemporary, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(launcherTemporary, launcher);
    fs.renameSync(manifestTemporary, manifestPath);
  } finally {
    fs.rmSync(launcherTemporary, { force: true });
    fs.rmSync(manifestTemporary, { force: true });
  }
  console.log(`已注册 Chrome 自动启动组件：${manifestPath}`);
  console.log('移动项目目录或变更 Node.js 安装位置后，请重新运行此命令。');
  return { manifestPath };
}

if (require.main === module) {
  try { install(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { install };
