'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const MODEL = 'whisper.cpp large-v3-turbo-q5_0';
const MODEL_FILE = 'ggml-large-v3-turbo-q5_0.bin';
const VAD_FILE = 'ggml-silero-v6.2.0.bin';
const RUNNER = [
  'import importlib.util, pathlib, sys',
  'script, runtime, ffmpeg, audio, output = sys.argv[1:]',
  'spec = importlib.util.spec_from_file_location("shiye_local_transcription", script)',
  'module = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(module)',
  'module.RUNTIME = pathlib.Path(runtime)',
  `module.ASR_MODEL = module.RUNTIME / ${JSON.stringify(MODEL_FILE)}`,
  'module.FFMPEG = pathlib.Path(ffmpeg)',
  'sys.argv = [script, audio, "--output", output]',
  'module.main()',
].join('\n');

function cleanEnvironment() {
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1' };
  for (const name of ['PYTHONHOME', 'PYTHONPATH', 'PYTHONUSERBASE', 'VIRTUAL_ENV']) delete env[name];
  return env;
}

async function pythonSupported(python) {
  try {
    await execFileAsync(python, ['-I', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3,11) else 1)'], { timeout: 5000, env: cleanEnvironment() });
    return true;
  } catch { return false; }
}

async function fileExists(filename, executable = false) {
  try {
    if (!(await fsp.stat(filename)).isFile()) return false;
    await fsp.access(filename, executable ? fs.constants.X_OK : fs.constants.R_OK);
    return true;
  } catch { return false; }
}

function createLocalTranscriber({ projectDir = path.resolve(__dirname, '..'), checkPython = pythonSupported } = {}) {
  async function configuration(engine = {}) {
    const installed = path.join(projectDir, 'transcription');
    const installedPython = path.join(projectDir, 'python', 'bin', 'python3');
    const component = {
      script: path.join(installed, 'run_local.py'), helper: path.join(installed, 'check_simplified'),
      runtime: path.join(installed, 'Whisper'),
    };
    for (const [filename, executable] of [[component.script, false], [component.helper, true], [path.join(component.runtime, 'whisper-cli'), true], [path.join(component.runtime, MODEL_FILE), false], [path.join(component.runtime, VAD_FILE), false]]) {
      if (!(await fileExists(filename, executable))) throw new Error('本地转写组件不完整；请按 README 配置 whisper.cpp 和模型。');
    }
    const pythonCandidates = [process.env.YTDLP_PYTHON, installedPython, path.join(projectDir, '.venv-media', 'bin', 'python3'), 'python3'];
    let python;
    for (const candidate of pythonCandidates.filter(Boolean)) {
      if (await checkPython(candidate)) { python = candidate; break; }
    }
    if (!python) throw new Error('本地转写需要 Python 3.11 或更新版本。');
    const ffmpegCandidates = [engine.ffmpegPath, process.env.FFMPEG_PATH, path.join(projectDir, 'bin', 'ffmpeg')];
    let ffmpeg;
    for (const candidate of ffmpegCandidates.filter(Boolean)) if (await fileExists(candidate, true)) { ffmpeg = candidate; break; }
    if (!ffmpeg) throw new Error('缺少本地 FFmpeg，无法提取语音。');
    return { ...component, python, ffmpeg };
  }

  async function getLocalTranscriberStatus(engine) {
    try { await configuration(engine); return { available: true, language: 'zh', model: MODEL, localOnly: true }; }
    catch (error) { return { available: false, reason: error.message, language: 'zh', model: MODEL, localOnly: true }; }
  }

  async function transcribeLocal({ job, audioPath, engine, runChild }) {
    const checkCanceled = () => { if (job.controller?.signal.aborted) throw new Error('任务已取消。'); };
    checkCanceled();
    const config = await configuration(engine);
    const directory = await fsp.realpath(job.directory);
    const output = await fsp.mkdtemp(path.join(directory, '转写记录-'));
    let stage = '01_提取音频';
    let polling = false;
    let active = true;
    const setStage = name => {
      stage = name;
      if (name === '01_提取音频') { job.stage = '准备本地语音识别'; job.progress = 35; }
      else if (/^02_(?:本地转写|\d+_简体约束重试)$/.test(name)) {
        const retry = name.match(/^02_(\d+)_/);
        job.stage = retry ? `本地转写 · 校验简体文字（第 ${retry[1]} 次）` : '本地转写';
        job.progress = 40;
      } else if (name === '03_生成文稿') { job.stage = '校验完整文稿'; job.progress = 96; }
    };
    setStage(stage);
    const timer = setInterval(async () => {
      if (polling || job.controller?.signal.aborted || !stage.startsWith('02_')) return;
      polling = true;
      let handle;
      try {
        handle = await fsp.open(path.join(output, '运行记录', `${stage}.log`), 'r');
        const info = await handle.stat();
        const length = Math.min(info.size, 32768);
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, Math.max(0, info.size - length));
        const matches = [...buffer.toString('utf8').matchAll(/whisper_print_progress_callback:\s*progress\s*=\s*(\d+)%/g)];
        if (active && matches.length && !job.controller?.signal.aborted) {
          const percent = Math.max(0, Math.min(100, Number(matches.at(-1)[1])));
          job.progress = 40 + Math.round(percent * 0.54);
          job.stage = stage === '02_本地转写' ? `本地转写 ${percent}%` : `本地转写 · 校验简体文字 ${percent}%`;
        }
      } catch { /* A stage may not have created its log yet. */ }
      finally { if (handle) await handle.close(); polling = false; }
    }, 1000);
    timer.unref();
    try {
      await runChild(job, config.python, ['-I', '-u', '-c', RUNNER, config.script, config.runtime, config.ffmpeg, path.resolve(audioPath), output], {
        env: cleanEnvironment(), maxOutput: 65536,
        onLine(line) { if (/^(01_提取音频|02_(?:本地转写|\d+_简体约束重试)|03_生成文稿)$/.test(line)) setStage(line); },
      });
      checkCanceled();
      const read = async filename => {
        const file = path.join(output, filename);
        if ((await fsp.stat(file)).size > 32 * 1024 * 1024) throw new Error('本地转写检查文件过大。');
        return JSON.parse(await fsp.readFile(file, 'utf8'));
      };
      const [record, quality, transcript] = await Promise.all([read('处理记录.json'), read('检查记录.json'), read('原始转写.json')]);
      if (record.status !== 'completed' || !(quality.segment_count > 0) || !(record.duration_seconds > 0)) throw new Error('本地转写未通过完整性检查，已保留处理记录。');
      const duration = Number(record.duration_seconds);
      const raw = transcript.transcription;
      if (!Array.isArray(raw) || raw.length !== quality.segment_count) throw new Error('本地转写片段不完整，已保留原始结果。');
      let previous = 0;
      const entries = raw.map(row => {
        const start = Number(row.offsets?.from) / 1000;
        const end = Number(row.offsets?.to) / 1000;
        const text = typeof row.text === 'string' ? row.text.trim() : '';
        if (!text || !Number.isFinite(start) || !Number.isFinite(end) || start < previous || start < 0 || start > duration || start > end || end > duration + 3) throw new Error('本地转写片段或时间戳异常，已保留原始结果。');
        previous = start;
        return { start, end: Math.min(end, duration), text };
      });
      for (const name of ['转写文稿.md', '音频.mp3', '原始转写.srt']) if (!(await fsp.stat(path.join(output, name))).size) throw new Error('本地转写产物不完整，已保留处理记录。');
      checkCanceled();
      return { entries, duration, source: 'local-asr', language: 'zh', transcriptDirectory: output, quality };
    } finally { active = false; clearInterval(timer); }
  }
  return { getLocalTranscriberStatus, transcribeLocal };
}

module.exports = { ...createLocalTranscriber(), createLocalTranscriber };
