#!/bin/zsh
set -e
cd "$(dirname "$0")"
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"
echo '此组件允许“素材下载器”Chrome 扩展自动启动本地下载服务。'
node scripts/install-native-host.cjs
echo '安装完成。可关闭此窗口。'
read -r '?按回车关闭…'
