'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createLocalTranscriber } = require('../lib/local-transcriber');
const exec = promisify(execFile);

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shiye-asr-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pythonCommand = process.env.YTDLP_PYTHON || 'python3';
  let python;
  try {
    const { stdout } = await exec(pythonCommand, ['-I', '-c', 'import sys; assert sys.version_info >= (3, 11); print(sys.executable)']);
    python = stdout.trim();
  } catch { t.skip('Python 3.11+ is required for this fixture.'); return null; }
  const component = path.join(root, 'transcription');
  await fs.mkdir(path.join(component, 'Whisper'), { recursive: true });
  await fs.mkdir(path.join(root, 'python/bin'), { recursive: true });
  await fs.symlink(python, path.join(root, 'python/bin/python3'));
  for (const file of ['check_simplified', 'Whisper/whisper-cli', 'Whisper/ggml-large-v3-turbo-q5_0.bin', 'Whisper/ggml-silero-v6.2.0.bin']) {
    await fs.writeFile(path.join(component, file), 'fixture', { mode: 0o700 });
  }
  await fs.mkdir(path.join(root, 'bin'));
  await fs.writeFile(path.join(root, 'bin/ffmpeg'), 'fixture', { mode: 0o700 });
  await fs.writeFile(path.join(component, 'run_local.py'), [
    'import json, pathlib, sys',
    'RUNTIME = ASR_MODEL = FFMPEG = pathlib.Path("/fixture-must-be-rebound")',
    'def main():',
    '    assert RUNTIME.is_dir() and ASR_MODEL.is_file() and FFMPEG.is_file()',
    '    assert sys.argv[2] == "--output"',
    '    out = pathlib.Path(sys.argv[3])',
    '    mode = pathlib.Path(sys.argv[1]).read_text()',
    '    print("02_本地转写", flush=True)',
    '    (out / "处理记录.json").write_text(json.dumps({"status": "completed", "duration_seconds": 1}))',
    '    (out / "检查记录.json").write_text(json.dumps({"segment_count": 1}))',
    '    entries = [{"offsets": {"from": 0, "to": 500}, "text": "  测试语音  "}] if mode != "truncated" else []',
    '    (out / "原始转写.json").write_text(json.dumps({"transcription": entries}))',
    '    for name in ["转写文稿.md", "音频.mp3", "原始转写.srt"]:',
    '        (out / name).write_text("fixture")',
    '    if mode == "failure": raise RuntimeError("fixture recognition failed")',
    '    print("03_生成文稿", flush=True)',
  ].join('\n'));
  const directory = path.join(root, 'job');
  await fs.mkdir(directory);
  const audioPath = path.join(directory, 'source.audio');
  await fs.writeFile(audioPath, 'valid');
  const job = { directory, controller: new AbortController() };
  const runChild = async (_job, command, args, options) => {
    const result = await exec(command, args, { env: options.env });
    for (const line of result.stdout.split('\n')) options.onLine(line);
    return result;
  };
  return { root, component, job, audioPath, runChild, transcriber: createLocalTranscriber({ projectDir: root }) };
}

test('local adapter executes reusable Python with installed paths and validates timed output', async t => {
  const f = await fixture(t); if (!f) return;
  assert.equal((await f.transcriber.getLocalTranscriberStatus()).available, true);
  const result = await f.transcriber.transcribeLocal(f);
  assert.deepEqual(result.entries, [{ start: 0, end: 0.5, text: '测试语音' }]);
  assert.equal(result.source, 'local-asr');
  assert.equal(result.language, 'zh');
  assert.equal(result.duration, 1);
  assert.equal(path.dirname(result.transcriptDirectory), await fs.realpath(f.job.directory));
  assert.equal(await fs.readFile(f.audioPath, 'utf8'), 'valid');
  assert.equal(f.job.stage, '校验完整文稿');
});

test('zero exit with truncated segments cannot become a complete transcript', async t => {
  const f = await fixture(t); if (!f) return;
  await fs.writeFile(f.audioPath, 'truncated');
  await assert.rejects(f.transcriber.transcribeLocal(f), /片段不完整/);
  assert.ok((await fs.readdir(f.job.directory)).some(name => name.startsWith('转写记录-')));
});

test('recognition failure preserves diagnostics even when output files exist', async t => {
  const f = await fixture(t); if (!f) return;
  await fs.writeFile(f.audioPath, 'failure');
  await assert.rejects(f.transcriber.transcribeLocal(f), /recognition failed/);
  const outputs = (await fs.readdir(f.job.directory)).filter(name => name.startsWith('转写记录-'));
  assert.equal(outputs.length, 1);
  await fs.access(path.join(f.job.directory, outputs[0], '处理记录.json'));
});

test('cancelled job does not invoke local recognition or create output', async t => {
  const f = await fixture(t); if (!f) return;
  f.job.controller.abort();
  await assert.rejects(f.transcriber.transcribeLocal({ ...f, runChild: () => assert.fail('should not start') }), /已取消/);
  assert.deepEqual(await fs.readdir(f.job.directory), ['source.audio']);
});

test('missing installed model is unavailable', async t => {
  const f = await fixture(t); if (!f) return;
  await fs.unlink(path.join(f.component, 'Whisper/ggml-large-v3-turbo-q5_0.bin'));
  const status = await f.transcriber.getLocalTranscriberStatus();
  assert.equal(status.available, false);
  assert.match(status.reason, /组件不完整/);
});
