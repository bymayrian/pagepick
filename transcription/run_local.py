#!/usr/bin/env python3
"""本地音视频转写工具的单文件批处理入口；不联网，不修改源文件。"""
import argparse, datetime, fcntl, hashlib, json, os, re, shutil, subprocess, sys, time, wave
from pathlib import Path
from collections import Counter

RUNTIME = Path(__file__).resolve().parent / 'Whisper'
PIPELINE_REVISION = 'vad-simplified-6'
ASR_MODEL = RUNTIME / 'ggml-large-v3-turbo-q5_0.bin'
MODEL_LABEL = 'whisper.cpp large-v3-turbo-q5_0'
FFMPEG = Path(os.environ.get('FFMPEG_PATH') or shutil.which('ffmpeg') or 'ffmpeg')

def save_json(path, data):
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
    tmp.replace(path)

def parse_srt(srt):
    rows = []
    def ms(t):
        h, m, s, f = map(int, re.split('[:,]', t))
        return ((h * 60 + m) * 60 + s) * 1000 + f
    for block in re.split(r'\n\s*\n', srt.strip()):
        lines = block.splitlines()
        for i, line in enumerate(lines):
            match = re.fullmatch(r'(\d\d:\d\d:\d\d,\d{3}) --> (\d\d:\d\d:\d\d,\d{3})', line.strip())
            if match:
                text = ' '.join(lines[i + 1:]).strip()
                if text:
                    rows.append(dict(start_ms=ms(match[1]), end_ms=ms(match[2]), text=text))
                break
    return rows

def timestamp(ms):
    seconds = int(ms / 1000)
    return f'{seconds//3600:02d}:{seconds//60%60:02d}:{seconds%60:02d}'

def short_loop_repetitions(text):
    cleaned = re.sub(r'[\W_]+', '', text)
    for match in re.finditer(r'(.{2,20}?)\1{7,}', cleaned):
        unit = match.group(1)
        if len(set(unit)) >= 2:
            return len(match.group(0)) // len(unit)
    return None

def paragraphs(rows):
    counts = Counter(r['text'] for r in rows)
    result = []
    for row in rows:
        loop_repeats = short_loop_repetitions(row['text'])
        suspect = counts[row['text']] >= 5 and len(row['text']) >= 6
        if loop_repeats:
            result.append(dict(row, suspect_loop=True, repeat_count=loop_repeats))
        elif suspect:
            if result and result[-1].get('suspect_text') == row['text'] and row['start_ms'] - result[-1]['end_ms'] < 120000:
                result[-1]['repeat_count'] += 1
                result[-1]['end_ms'] = row['end_ms']
            else:
                result.append(dict(row, suspect_text=row['text'], repeat_count=1))
        elif result and not result[-1].get('suspect_text') and not result[-1].get('suspect_loop') and len(result[-1]['text']) < 220 and row['start_ms'] - result[-1]['end_ms'] < 3000:
            result[-1]['text'] += ' ' + row['text']
            result[-1]['end_ms'] = row['end_ms']
        else:
            result.append(row.copy())
    for row in result:
        if row.get('suspect_loop'):
            row['text'] = f"[待回听核对] 模型在本区间出现连续短词循环，约重复 {row['repeat_count']} 次。疑似非语音误识别；此处未取得可靠文稿，请结合录音核对。原始输出完整保存在 SRT/TXT/JSON 中。"
        elif row.get('suspect_text'):
            row['text'] = f"[待回听核对] 模型在本区间输出了 {row['repeat_count']} 次重复片段：{row['suspect_text']}。疑似非语音误识别；此处未取得可靠文稿，原始输出完整保存在 SRT/TXT/JSON 中。"
    return result

def export_documents(out, source, rows, duration):
    groups = paragraphs([dict(r, end_ms=min(r['end_ms'], int(duration*1000))) for r in rows])
    md = [f'# 转写文稿 · {source.stem}', '', f'音频时长：{timestamp(duration * 1000)}', '']
    for row in groups:
        md.extend([f'**{timestamp(row["start_ms"])} - {timestamp(row["end_ms"])}**', '', row['text'], ''])
    (out / '转写文稿.md').write_text('\n'.join(md), encoding='utf-8')
    return len(groups)

def validate_repetition(rows):
    texts = [re.sub(r'[\W_]+', '', r['text']) for r in rows]
    counts = Counter(texts)
    if any(len(t) >= 6 and count >= 10 for t, count in counts.items()):
        raise RuntimeError('转写质量检查未通过：同一长句反复出现至少10次，原始输出已保留；不生成正式文稿。')

def validate_simplified(out):
    helper = Path(__file__).with_name('check_simplified')
    for ext in ['txt', 'srt', 'json']:
        path = out / ('原始转写.' + ext)
        if ext == 'json':
            value = json.loads(path.read_text())
            text = '\n'.join(r.get('text', '') for r in value.get('transcription', []))
        else:
            text = path.read_text()
        check = subprocess.run([str(helper)], input=text, text=True, capture_output=True)
        if check.returncode:
            raise RuntimeError(check.stderr.strip() or '简体字形校验失败；未自动转换')

def simplified_offenders(text):
    helper = Path(__file__).with_name('check_simplified')
    check = subprocess.run([str(helper), '--list-offenders'], input=text,
                           text=True, capture_output=True)
    if check.returncode:
        raise RuntimeError(check.stderr.strip() or '无法定位非简体字形')
    offenders = {line for line in check.stdout.splitlines() if line}
    if any(len(char) != 1 or not ('\u3400' <= char <= '\u9fff'
                                  or '\uf900' <= char <= '\ufaff')
           for char in offenders):
        raise RuntimeError('检测到无法安全约束的非简体字形；原始输出已保留。')
    return offenders

def utf8_trie_regex(characters, contains=False):
    root = {}
    for character in sorted(characters):
        node = root
        for byte in character.encode('utf-8'):
            node = node.setdefault(byte, {})
        node[None] = {}

    def render(node):
        parts = []
        for byte, child in sorted((item for item in node.items() if item[0] is not None)):
            parts.append(rf'\x{byte:02X}' + render(child))
        if None in node:
            parts.append('')
        if len(parts) == 1:
            return parts[0]
        return '(?:' + '|'.join(parts) + ')'

    pattern = render(root)
    return f'.*{pattern}.*' if contains else pattern

def transcription_command(wav, out, suppressed=None, contains=False):
    command = [RUNTIME/'whisper-cli', '-m', ASR_MODEL,
               '-f', wav, '-l', 'zh', '--prompt',
               '以下是中国大陆规范简体中文的语音转写。请始终使用简体字，不使用繁体字。',
               '--carry-initial-prompt', '-mc', '32', '--vad', '-vm',
               RUNTIME/'ggml-silero-v6.2.0.bin', '-vsd', '500', '-vp', '200',
               '-t', '4']
    if suppressed:
        command.extend(['--suppress-regex', utf8_trie_regex(suppressed, contains)])
    command.extend(['-osrt', '-otxt', '-oj', '-of', out/'原始转写', '-pp'])
    return command

def preserve_transcription_attempt(out, work, attempt):
    for ext in ['txt', 'srt', 'json']:
        source = out / ('原始转写.' + ext)
        if source.is_file():
            source.replace(work / f'模型输出_第{attempt}次.{ext}')

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('video', type=Path)
    p.add_argument('--output', required=True, type=Path)
    p.add_argument('--suppress-from', type=Path,
                   help=argparse.SUPPRESS)
    args = p.parse_args()
    source = args.video.resolve(strict=True)
    if not source.is_file():
        p.error('输入必须是文件')
    out = args.output.resolve()
    if out == source.parent:
        p.error('输出请使用独立文件夹')
    for dep in [FFMPEG, RUNTIME/'whisper-cli', ASR_MODEL, RUNTIME/'ggml-silero-v6.2.0.bin', Path(__file__).with_name('check_simplified')]:
        if not dep.is_file():
            p.error(f'缺少现有本地组件：{dep}')
    out.mkdir(parents=True, exist_ok=True)
    with (out / '.processing.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            p.error('该输出目录已有任务运行')
        manifest_path = out/'处理记录.json'
        digest = hashlib.file_digest(source.open('rb'), 'sha256').hexdigest()
        if manifest_path.exists():
            old = json.loads(manifest_path.read_text())
            if old.get('sha256') == digest and old.get('status') == 'completed' and old.get('pipeline_revision') == PIPELINE_REVISION and all((out/x).is_file() for x in old.get('deliverables', [])):
                print('已完成，跳过重复处理。', flush=True)
                return
            p.error('输出目录存在其他或未完成的记录；请另选目录以保留结果')
        work = out/'运行记录'
        work.mkdir(exist_ok=True)
        initial_stat = source.stat()
        state = dict(source=str(source), sha256=digest, source_bytes=initial_stat.st_size, source_mtime_ns=initial_stat.st_mtime_ns, status='running', started_at=datetime.datetime.now().astimezone().isoformat(), model=MODEL_LABEL, language='zh', speaker_labels=False, local_only=True, pipeline_revision=PIPELINE_REVISION, vad_model='silero-v6.2.0', vad_settings={'threshold':0.5,'min_silence_ms':500,'speech_pad_ms':200})
        save_json(manifest_path,state)
        def run(name, argv):
            print(name, flush=True)
            state['stage'] = name
            save_json(manifest_path,state)
            start = time.monotonic()
            with (work/(name+'.log')).open('wb') as log:
                subprocess.run([str(x) for x in argv], stdout=log, stderr=subprocess.STDOUT, check=True)
            state.setdefault('stage_seconds',{})[name] = round(time.monotonic()-start,2)
        try:
            audio = out/'音频.mp3'
            wav = work/'识别音频.wav'
            run('01_提取音频', [FFMPEG,'-nostdin','-hide_banner','-loglevel','error','-n','-i',source,'-map','0:a:0','-vn','-c:a','libmp3lame','-b:a','128k',audio,'-map','0:a:0','-vn','-ac','1','-ar','16000','-c:a','pcm_s16le',wav])
            with wave.open(str(wav)) as w:
                duration = w.getnframes()/w.getframerate()
                assert w.getnchannels()==1 and w.getframerate()==16000 and duration>0
            state['duration_seconds'] = round(duration,3)
            suppressed = set()
            if args.suppress_from is not None:
                seed = args.suppress_from.resolve(strict=True)
                if not seed.is_file():
                    raise RuntimeError('简体约束参考不是普通文件')
                suppressed.update(simplified_offenders(seed.read_text(encoding='utf-8')))
            contains = False
            for attempt in range(1, 5):
                stage = '02_本地转写' if attempt == 1 else f'02_{attempt}_简体约束重试'
                run(stage, transcription_command(wav, out, suppressed, contains))
                try:
                    validate_simplified(out)
                    break
                except UnicodeDecodeError as error:
                    raise RuntimeError('模型输出含不完整字符，原始输出已保留，未生成正式文稿。') from error
                except RuntimeError:
                    if attempt == 4:
                        raise
                    offenders = simplified_offenders((out/'原始转写.txt').read_text(encoding='utf-8'))
                    if not offenders:
                        raise
                    preserve_transcription_attempt(out, work, attempt)
                    if offenders.issubset(suppressed):
                        if contains:
                            raise
                        contains = True
                    else:
                        suppressed.update(offenders)
            state['script_retry_count'] = max(0, attempt - 1)
            state['decoder_suppressed_character_count'] = len(suppressed)
            state['decoder_suppression_scope'] = ('未启用' if not suppressed else
                                                  '包含目标字的词元' if contains else
                                                  '目标单字词元')
            state['output_script'] = '简体中文（模型直接输出）'
            state['script_conversion'] = False
            srt = (out/'原始转写.srt').read_text()
            rows = parse_srt(srt)
            if not rows:
                raise RuntimeError('没有识别到有效文本')
            validate_repetition(rows)
            previous = 0
            for r in rows:
                if not (0 <= r['start_ms'] <= r['end_ms'] <= duration*1000+3000) or r['start_ms'] < previous:
                    raise RuntimeError('转写时间戳异常，保留原始结果供检查')
                previous = r['start_ms']
            after = source.stat()
            if (after.st_size,after.st_mtime_ns)!=(initial_stat.st_size,initial_stat.st_mtime_ns):
                raise RuntimeError('处理期间源文件变化，结果不能视为完成')
            print('03_生成文稿', flush=True)
            count = export_documents(out,source,rows,duration)
            repeats = Counter(r['text'] for r in rows)
            quality = dict(segment_count=len(rows), paragraphs=count, first_start_ms=rows[0]['start_ms'], last_end_ms=rows[-1]['end_ms'], repeated_segment_types=sum(1 for v in repeats.values() if v>=5), suspicious_intervals=[dict(start_ms=r['start_ms'], end_ms=min(r['end_ms'], int(duration*1000)), repeated_count=r['repeat_count'], kind='short_loop' if r.get('suspect_loop') else 'repeated_segment') for r in paragraphs(rows) if r.get('suspect_text') or r.get('suspect_loop')], note='阅读版标记并归并重复异常区间；原始转写未改动。识别准确率未经逐句校对。')
            save_json(out/'检查记录.json',quality)
            state.update(status='completed', stage='completed', finished_at=datetime.datetime.now().astimezone().isoformat(), deliverables=['音频.mp3','转写文稿.md','原始转写.srt','原始转写.txt','原始转写.json','检查记录.json'])
            save_json(manifest_path,state)
            print(json.dumps(quality, ensure_ascii=False), flush=True)
        except BaseException as e:
            state.update(status='failed', error=str(e))
            save_json(manifest_path,state)
            raise

if __name__ == '__main__':
    main()
