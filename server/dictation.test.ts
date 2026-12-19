import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DICTATION_SAMPLE_RATE, MAX_DICTATION_SECONDS, parseClientMessage } from '../shared/protocol.js';
import { dictationWav, transcribe } from './dictation.js';

const second = DICTATION_SAMPLE_RATE * 2;
const voice = Buffer.alloc(second / 4, 17);

test('диктовка проверяет PCM, отсекает тишину и дополняет короткое слово до секунды', () => {
  for (const invalid of ['', '!!!', 'AQ==', 'AAAAAA==;', 'a'.repeat(second * MAX_DICTATION_SECONDS * 4 / 3 + 4)]) {
    assert.throws(() => dictationWav(invalid), /записи/);
  }
  assert.equal(dictationWav(Buffer.alloc(second).toString('base64')), undefined);
  const wav = dictationWav(voice.toString('base64'))!;
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), second);
  assert.deepEqual(wav.subarray(44, 44 + voice.length), voice);
  assert.ok(wav.subarray(44 + voice.length).every(byte => !byte));
  const withPauses = Buffer.concat([Buffer.alloc(10 * second), voice, Buffer.alloc(15 * second)]);
  assert.deepEqual(dictationWav(withPauses.toString('base64'))?.subarray(44), withPauses);
});

test('локальный CLI получает WAV по stdin и русский язык, находит обе модели ScreenPipe', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acc-voice-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, 'whisper cli');
  const cache = join(root, 'models--ggerganov--whisper.cpp/snapshots/test');
  const env = { ACC_WHISPER_CLI: cli, HF_HUB_CACHE: root, ACC_STATE_DIR: root, ACC_WHISPER_AUTO_INSTALL: '0' };
  const pcm = voice.toString('base64');
  const signal = new AbortController().signal;
  assert.equal(await transcribe(Buffer.alloc(second).toString('base64'), signal, env), '');
  await assert.rejects(transcribe(pcm, signal, env), /ACC_WHISPER_MODEL/);
  await mkdir(cache, { recursive: true });
  const quantized = join(cache, 'ggml-large-v3-turbo-q8_0.bin');
  const full = join(cache, 'ggml-large-v3-turbo.bin');
  await writeFile(quantized, 'quantized');
  await assert.rejects(transcribe(pcm, signal, env), /whisper-cli/);
  await writeFile(cli, [
    '#!/bin/sh',
    'test "$1" = "-m" && test "$3" = "-l" && test "$4" = "ru" || exit 1',
    'test "$(head -c 4)" = "RIFF" || exit 2',
    'cat >/dev/null',
    'echo "  Привет из $2  "',
  ].join('\n'), { mode: 0o700 });
  assert.equal(await transcribe(pcm, signal, env), 'Привет из ' + quantized);
  await writeFile(full, 'full');
  assert.equal(await transcribe(pcm, signal, env), 'Привет из ' + full);
  assert.equal(await transcribe(pcm, signal, { ...env, ACC_WHISPER_MODEL: quantized }), 'Привет из ' + quantized);
});

test('отмена адресована записи, прерывает процесс и снимает занятость', async t => {
  const cancel = { t: 'cancelTranscription', id: 8 };
  assert.deepEqual(parseClientMessage(JSON.stringify(cancel)), cancel);
  assert.equal(parseClientMessage('{"t":"cancelTranscription"}'), undefined);
  const root = await mkdtemp(join(tmpdir(), 'acc-voice-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, 'cli');
  await writeFile(cli, '#!/bin/sh\necho $$ > "$0.pid"\nexec sleep 10\n', { mode: 0o700 });
  const env = { ACC_WHISPER_CLI: cli, ACC_WHISPER_MODEL: cli };
  const controller = new AbortController();
  const pcm = voice.toString('base64');
  const running = transcribe(pcm, controller.signal, env);
  await assert.rejects(transcribe(pcm, new AbortController().signal, env), /занят/);
  const pid = Number(await t.waitFor(() => readFile(cli + '.pid', 'utf8')));
  assert.ok(pid > 1);
  controller.abort();
  await assert.rejects(running, { name: 'AbortError' });
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }));
  await assert.rejects(transcribe(pcm, new AbortController().signal, { ...env, ACC_WHISPER_MODEL: join(root, 'missing') }), /ACC_WHISPER_MODEL/);
});

test('при отказе буфера Metal та же запись распознаётся на CPU один раз, другие ошибки не повторяются', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acc-voice-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, 'cli');
  const env = { ACC_WHISPER_CLI: cli, ACC_WHISPER_MODEL: cli };
  const pcm = voice.toString('base64');
  const signal = new AbortController().signal;
  const statuses: string[] = [];
  await writeFile(cli, [
    '#!/bin/sh',
    'echo "$*" >> "$0.calls"',
    'cat > "$0.input"',
    'case " $* " in *" -ng "*) echo "Получилось"; exit 0;; esac',
    'echo "ggml_backend_metal_buffer_type_alloc_buffer: failed to allocate Metal buffer" >&2',
    'exit 1',
  ].join('\n'), { mode: 0o700 });
  assert.equal(await transcribe(pcm, signal, env, text => statuses.push(text)), 'Получилось');
  assert.match(statuses.at(-1)!, /CPU/);
  assert.deepEqual(await readFile(cli + '.input'), dictationWav(pcm));
  const calls = (await readFile(cli + '.calls', 'utf8')).trim().split('\n');
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[0]!, /-ng/);
  assert.match(calls[1]!, /-ng/);
  await writeFile(cli, '#!/bin/sh\necho error >> "$0.calls"\necho "bad model" >&2\nexit 1');
  await assert.rejects(transcribe(pcm, signal, env), /Не удалось распознать/);
  assert.equal((await readFile(cli + '.calls', 'utf8')).trim().split('\n').length, 3);
});
