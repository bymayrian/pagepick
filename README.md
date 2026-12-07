# 拾页 · PagePick (v2.0)

**中文** | [English](#english)

拾页是一个原生 macOS 工具风格的 Chrome 扩展。打开网页点击工具栏图标，即可挑选图片、视频或音轨，将播客音频与无字幕视频离线转成文字文稿，顺带保存节目简介（Shownotes）或离线图文，也可把当前网页打包成单文件 MHTML。所有文件保存在本机，支持一键在访达（Finder）中定位，图文和 Markdown 文稿可直接归档到 Obsidian。

| 模式 | 可保存的内容 |
| --- | --- |
| 素材下载 | 图片原格式、视频 MP4 或 MKV、原音轨或 M4A / MP3；音视频行支持一键跳转「转文字」 |
| 转文字 | 原字幕或本机 Whisper 语音转写（TXT / Markdown / SRT）、Markdown 段落整理稿，以及可选存的**页面本身的文案（Shownotes / 视频简介）** |
| 图文收藏 | 标题、正文、本地配图和来源链接，导出 Markdown、HTML 或纯文本 |
| 整页保存 | MHTML 单文件离线网页、静态正文 HTML、浏览器打印 PDF、当前可见区域截图 |

## 2.0 主要更新

- **原生 macOS 工具风界面**：重构浮层视觉层级、毛玻璃顶栏与底栏、分段控制器、彩色类型与状态胶囊，提升中文字号与对比度，阅读更清晰。
- **播客与音视频「转文字」直达**：支持小宇宙等播客页面在未点击播放前直接识别原音频与时长；音频/视频卡片内置 `转文字 →` 快捷入口，面板直接展示格式、时间戳与离线转写开关。
- **页面本身的文案选存**：转文字时可按需勾选保存页面简介 / Shownotes（也可单独秒存页面文案），自动归入同一任务目录。
- **清爽命名与智能归档**：自动剔除标题末尾的 `_哔哩哔哩_bilibili`、`小宇宙`、`YouTube`、`小红书` 等平台尾巴；单文件直接保存不套多余文件夹，多文件自动归入本地日期文件夹，重名自动编号绝不覆盖。
- **静默自动唤醒与访达定位**：打开面板自动静默唤醒本地后台服务，平时仅显示极简状态绿点；下载记录支持一键「在访达中显示」。

## 安装

1. 下载本仓库源码并解压，或运行 `git clone https://github.com/bymayrian/pagepick.git`。
2. 在 Chrome 打开 `chrome://extensions`，启用「开发者模式」，通过「加载已解压的扩展程序」选择 `browser-extension` 文件夹。
3. 需要下载合并高清视频、音频转文字、保存离线图文或 MHTML 时，配置下面的本地助手。只想用「浏览器直接保存」下载单张原图、导出在线配图 Markdown，或使用截图和打印入口，可仅安装扩展。

### 启动本地助手

从源码启动需要 Node.js 18 或更新版本。视频下载与媒体校验使用 [yt-dlp](https://github.com/yt-dlp/yt-dlp) 和 [FFmpeg](https://ffmpeg.org/)，请先按上游说明安装，并确保 `yt-dlp` 和 `ffmpeg` 能从终端执行。没有这些媒体依赖时，本地助手仍可保存图文和 MHTML。

在项目目录执行 `npm start`。扩展连接位于 `127.0.0.1:5179` 的本地助手。如被其他程序占用，请先释放 5179 端口。保持终端运行，或在 macOS 上运行以下命令注册 Chrome 自动启动组件（注册后点开扩展即可自动静默唤醒）：

```sh
node scripts/install-native-host.cjs
```

移动源码目录或更换 Node.js、媒体工具的安装位置后，请从新目录重新注册。组件日志位于 `~/Library/Logs/拾页/native-host.log`，源码运行数据位于项目目录的 `.runtime/`。卸载时在 Chrome 移除扩展，并删除 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.meimei.material_downloader.json`。已保存文件由用户自行保管。

## 使用说明

打开有访问权限的目标网页，点击工具栏「拾页」。如果动态加载的视频或图片尚未识别，可以先播放视频或滚动加载图片，再点「重新识别」。支持按当前分段导出字幕；整理稿自动合并碎句成自然段落并保留原字幕全部字词。

默认保存目录为桌面的 `网页素材`：单个视频、图片或网页快照直接保存；多图合集、图文带附件或转写文稿自动创建日期文件夹。「Obsidian」与「自定义文件夹」需在保存设置中填写目标文件夹的完整路径。

## 可选的本地中文转写

有可用字幕时，拾页优先导出平台字幕；播客或无字幕视频开启本地转写后，音频提取与语音识别均在本机离线完成，不消耗云端 API Token。机器识别文本会自动标注“未经逐句人工校对”。

需要 macOS、Python 3.11 或更新版本、FFmpeg 和 whisper.cpp。安装 Xcode Command Line Tools 后，在项目目录编译简体校验工具：

```sh
xcrun swiftc transcription/check_simplified.swift -o transcription/check_simplified
mkdir -p transcription/Whisper
```

把以下三个文件放到 `transcription/Whisper/`：

- `whisper-cli`：从 [whisper.cpp](https://github.com/ggml-org/whisper.cpp) 构建支持 VAD 的 CLI，或将可执行文件软链接到该目录。
- `ggml-large-v3-turbo-q5_0.bin`：从 [whisper.cpp 模型仓库](https://huggingface.co/ggerganov/whisper.cpp) 获取。
- `ggml-silero-v6.2.0.bin`：从 [whisper.cpp VAD 模型仓库](https://huggingface.co/ggml-org/whisper-vad) 获取。

重新启动本地助手后，打开「转文字」即可使用离线中文转写。如果自动启动组件找不到合适的 Python，请从能找到 Python 3.11+ 的终端重新注册，或用 `YTDLP_PYTHON=/path/to/python3 npm start` 手动启动。模型、可执行文件和 npm 依赖由用户按需安装，分别沿用各自的上游许可证。

## 数据与权限

扩展仅在你主动打开面板或触发右键菜单时读取当前页。Chrome 的页面权限用于提取素材和生成快照，下载权限用于保存文件，Native Messaging 用于唤醒本地助手；采集 B 站全部分段时会单独请求站点权限。工具栏工作流不调用云端 AI，请仅保存你有权留存的内容。

## 开发检查

```sh
npm ci
npm run check
npm test
```

## 问题反馈与联系

使用过程中如果遇到网站无法识别、下载报错或有任何改进建议：

- **插件内一键提单**：在「拾页」浮层底部点击 **「反馈问题」**（报错提示条和失败任务卡片旁也会直接出现 **「提交工单 ↗」** 按钮），会自动带上插件版本、当前模式与报错信息跳转到预填好的工单页。
- **GitHub 工单入口**：直接前往 [Issues 页面新建问题反馈或功能建议](https://github.com/bymayrian/pagepick/issues/new/choose)。
- **联系作者**：[mayrian.top](https://mayrian.top) · GitHub [@bymayrian](https://github.com/bymayrian)

## 许可证

本项目采用 [MIT 许可证](LICENSE)。

---

<a id="english"></a>

## English

**PagePick (拾页)** is a native macOS-styled Chrome extension for extracting and downloading media and reading materials from web pages—saving everything locally on your Mac with one-click Finder reveal and optional Obsidian archiving.

| Mode | What You Can Save |
| --- | --- |
| **Media Download** | Original-format images, MP4/MKV videos, and raw/M4A/MP3 audio tracks |
| **Transcription** | Platform subtitles or offline local **Whisper** speech-to-text (`TXT` / `Markdown` / `SRT`), paragraph-merged transcripts, plus optional page **Shownotes** |
| **Article Clipper** | Clean article title, body, local images, and source link exported as Markdown, HTML, or plain text |
| **Full-Page Archive** | Single-file MHTML snapshot, static article HTML, print PDF, or visible-viewport screenshot |

### Quick Start

1. Clone the repository:
   ```sh
   git clone https://github.com/bymayrian/pagepick.git
   cd pagepick
   ```
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `browser-extension/` folder.
3. For HD video merging, audio transcription, offline articles, and MHTML archiving, install **Node.js 18+**, **yt-dlp**, and **FFmpeg**, then start the local companion (`127.0.0.1:5179`):
   ```sh
   npm start
   # Optional on macOS: register Chrome Native Messaging for silent auto-wake
   node scripts/install-native-host.cjs
   ```
   *(See the Chinese section above for optional offline `whisper.cpp` setup.)*

### Feedback & Support

- **One-Click Diagnostic Ticket in Extension**: Click **反馈问题 / 提交工单 ↗** inside the popup (automatically appears next to errors and failed jobs) to open a pre-filled GitHub Issue with diagnostic details.
- **GitHub Issues**: [Submit a Bug Report or Feature Request](https://github.com/bymayrian/pagepick/issues/new/choose)
- **Contact Author**: [mayrian.top](https://mayrian.top) · [@bymayrian](https://github.com/bymayrian)

### License

Released under the [MIT License](LICENSE).
