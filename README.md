# 拾页 · 素材下载器

拾页是一个 Chrome 扩展。打开网页，点工具栏图标，就能挑选图片、视频或音轨，导出字幕、保存图文，也可以把当前网页存成 MHTML。文件保存在本机，图文和 Markdown 文稿可直接归档到 Obsidian。

| 功能 | 可保存的内容 |
| --- | --- |
| 素材下载 | 图片原格式、视频 MP4 或 MKV、原音轨或 M4A / MP3 |
| 文案下载 | 原字幕 TXT、Markdown 或 SRT，及带可选时间戳的 Markdown 整理稿 |
| 图文收藏 | 正文、配图和来源，导出 Markdown、HTML 或纯文本 |
| 整页保存 | MHTML、静态正文 HTML、浏览器打印 PDF、当前可见区域截图 |

## 安装

1. 下载本仓库源码并解压，或运行 `git clone https://github.com/rw174655-ux/pagepick.git`。
2. 在 Chrome 打开 `chrome://extensions`，启用「开发者模式」，通过「加载已解压的扩展程序」选择 `browser-extension` 文件夹。
3. 需要下载视频、导出字幕、保存离线图文或 MHTML 时，启动下面的本地助手。只想用「浏览器直接保存」下载图片、直接导出带在线图片的 Markdown，或使用截图和打印入口，可以只安装扩展。

### 启动本地助手

从源码启动需要 Node.js 18 或更新版本。视频下载与媒体校验使用 [yt-dlp](https://github.com/yt-dlp/yt-dlp) 和 [FFmpeg](https://ffmpeg.org/)，请先按上游说明安装，并确保 `yt-dlp` 和 `ffmpeg` 能从终端执行。没有这些媒体依赖时，本地助手仍可保存图文和 MHTML。

在项目目录执行 `npm start`。扩展使用位于 `127.0.0.1:5179` 的本地助手。如被其他程序占用，先释放 5179 端口，再启动拾页。保持终端运行，或在 macOS 上运行以下命令注册 Chrome 自动启动组件。

```sh
node scripts/install-native-host.cjs
```

注册后，在拾页面板点「连接」可唤起本地助手。移动源码目录或更换 Node.js、媒体工具的安装位置后，请从新目录重新注册。组件日志位于 `~/Library/Logs/拾页/native-host.log`，源码运行数据位于项目目录的 `.runtime/`。卸载时在 Chrome 移除扩展，并删除 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.meimei.material_downloader.json`。已保存文件由用户自行保管。

## 使用

打开有访问权限的目标网页，点「拾页」。如果视频或图片尚未识别，可以先播放视频、滚动加载图片，再重新采集。媒体的可用画质和字幕取决于浏览器、网站和下载工具。支持按当前分段导出字幕。整理稿调整段落和时间戳的位置，保留原字幕内容。

默认目录为桌面的 `网页素材`，每个任务创建独立文件夹。「Obsidian」与「自定义文件夹」需要填写目标文件夹的完整路径。图文收藏用 Markdown 时，可把 Obsidian 库或库下的子目录作为目标。

MHTML 保存 Chrome 已加载的页面资源。保存前可滚动并展开想保留的部分。依赖在线服务的播放器或交互可能无法离线使用，视频可单独保存。

## 可选的本地中文转写

有可用字幕时，拾页优先导出字幕。启用无字幕转写后，音频和识别结果在本机处理。识别文本未经逐句校对。

需要 macOS、Python 3.11 或更新版本、FFmpeg 和 whisper.cpp。安装 Xcode Command Line Tools 后，在项目目录编译简体校验工具。

```sh
xcrun swiftc transcription/check_simplified.swift -o transcription/check_simplified
mkdir -p transcription/Whisper
```

把以下三个文件放到 `transcription/Whisper/`。

- `whisper-cli`。从 [whisper.cpp](https://github.com/ggml-org/whisper.cpp) 构建支持 VAD 的 CLI，或把已安装的可执行文件软链接到该目录。
- `ggml-large-v3-turbo-q5_0.bin`。从 [whisper.cpp 模型仓库](https://huggingface.co/ggerganov/whisper.cpp) 获取。
- `ggml-silero-v6.2.0.bin`。从 [whisper.cpp VAD 模型仓库](https://huggingface.co/ggml-org/whisper-vad) 获取。

重新启动本地助手后，打开「文案下载」，勾选「无字幕时本地转写」。如果自动启动组件找不到合适的 Python，请从能找到 Python 3.11+ 的终端重新注册，或用 `YTDLP_PYTHON=/path/to/python3 npm start` 手动启动。模型、可执行文件和 npm 依赖由用户按需安装，分别沿用各自的上游许可证。

## 数据与权限

扩展在你打开面板或触发右键入口时读取当前页。Chrome 的页面权限用于提取素材和生成快照，下载权限用于保存文件，Native Messaging 用于启动本地助手。采集 B 站全部分段时会单独请求网站权限。工具栏工作流不调用云端 AI，使用的是网页已有的访问权限。请只保存你有权留存的内容。

新版本网页工作台可在本机 `http://127.0.0.1:5179` 打开。源码保留了旧版工作台 `/legacy.html`。旧版独立选项可在用户主动开启后使用 Chrome 登录态，也可在用户自行配置后调用 AI API，这些设置与工具栏功能分开。

## 开发检查

```sh
npm ci
npm run check
npm test
```

`linkedom` 只用于自动测试。已有 FFmpeg 和 Python 3.11+ 的环境可覆盖媒体合并及本地转写适配器的测试。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
