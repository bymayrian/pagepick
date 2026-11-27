#!/bin/zsh
set -e
cd "$(dirname "$0")"
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"
node - <<'JS'
require('./scripts/native-host.cjs').startService().then(result => {
  if (!result.ok) { console.error(result.error); process.exitCode = 1; }
  else console.log('拾页后台已就绪。请在 Chrome 中点击工具栏的拾页图标。');
});
JS
