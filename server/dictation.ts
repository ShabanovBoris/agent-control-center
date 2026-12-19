import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DICTATION_SAMPLE_RATE, MAX_DICTATION_SECONDS } from '../shared/protocol.js';
import { CallFailure } from './errors.js';

const bytesPerSecond = DICTATION_SAMPLE_RATE * 2;
const maxBytes = bytesPerSecond * MAX_DICTATION_SECONDS;

async function findModel(env: NodeJS.ProcessEnv): Promise<string> {
  if (env.ACC_WHISPER_MODEL) {
    await access(env.ACC_WHISPER_MODEL, constants.R_OK).catch(() => {
      throw new CallFailure('Не удалось прочитать модель из ACC_WHISPER_MODEL.');
    });
    return env.ACC_WHISPER_MODEL;
  }
  const hub = env.HF_HUB_CACHE || join(env.HF_HOME || join(homedir(), '.cache/huggingface'), 'hub');
  const snapshots = join(hub, 'models--ggerganov--whisper.cpp', 'snapshots');
  const revisions = await readdir(snapshots).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw new CallFailure('Не удалось прочитать кэш Whisper. Проверьте права на каталог или задайте ACC_WHISPER_MODEL.');
  });
  for (const name of ['ggml-large-v3-turbo.bin', 'ggml-large-v3-turbo-q8_0.bin']) {
    for (const revision of revisions) {
      const file = join(snapshots, revision, name);
      if (await access(file, constants.R_OK).then(() => true, () => false)) return file;
    }
  }
  throw new CallFailure('Whisper Large v3 Turbo не найден в кэше ScreenPipe. Укажите путь к модели в ACC_WHISPER_MODEL.');
}

async function findCli(env: NodeJS.ProcessEnv): Promise<string> {
  if (env.ACC_WHISPER_CLI) return env.ACC_WHISPER_CLI;
  for (const path of ['.local/bin/whisper-cli', '/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli']) {
    if (await access(path, constants.X_OK).then(() => true, () => false)) return path;
  }
  return 'whisper-cli';
}

/** Заголовок WAV формируем сами, чтобы декодер получал только PCM заданного формата. */
export function dictationWav(encoded: string): Buffer | undefined {
  if (typeof encoded !== 'string' || !encoded.length || encoded.length > Math.ceil(maxBytes / 3) * 4) {
    throw new CallFailure('Некорректный размер записи.');
  }
  const pcm = Buffer.from(encoded, 'base64');
  if (pcm.length % 2 || pcm.length > maxBytes || pcm.toString('base64') !== encoded) {
    throw new CallFailure('Некорректный формат записи.');
  }
  // На тишине Whisper может выдумать фразу. Проверяем энергию по 100 мс,
  // чтобы паузы не заглушали короткую реплику в середине записи.
  let energy = 0;
  const windowSize = DICTATION_SAMPLE_RATE / 10;
  const minEnergy = windowSize * (0.015 * 32768) ** 2;
  for (let i = 0; i < pcm.length; i += 2) {
    if (i % (2 * windowSize) === 0) energy = 0;
    energy += pcm.readInt16LE(i) ** 2;
    if (energy >= minEnergy) break;
  }
  if (energy < minEnergy) return undefined;

  // Для коротких слов ScreenPipe дополняет вход Whisper до одной секунды.
  const dataLength = Math.max(bytesPerSecond, pcm.length);
  const wav = Buffer.alloc(44 + dataLength);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataLength, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(DICTATION_SAMPLE_RATE, 24);
  wav.writeUInt32LE(bytesPerSecond, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataLength, 40);
  pcm.copy(wav, 44);
  return wav;
}

// Каждый процесс загружает свою копию модели в память, в том числе при диктовке с телефона.
let busy = false;

export async function transcribe(pcmBase64: string, signal: AbortSignal, env = process.env): Promise<string> {
  signal.throwIfAborted();
  if (busy) throw new CallFailure('Whisper занят другой записью. Попробуйте ещё раз.');
  const wav = dictationWav(pcmBase64);
  if (!wav) return '';
  busy = true;
  try {
    const [cli, model] = await Promise.all([findCli(env), findModel(env)]);
    signal.throwIfAborted();
    return await new Promise<string>((resolve, reject) => {
      // При stdin «-» новые версии whisper-cli отключают обычный вывод сегментов,
      // если не задать basename. Без флагов экспорта файл на диске не создаётся.
      const child = execFile(cli, [
        '-m', model, '-l', 'ru', '-np', '-nt', '-sns', '-bs', '1', '-bo', '1', '-of', 'dictation', '-f', '-',
      ], { signal, timeout: 90_000, maxBuffer: 256 * 1024 }, (error, stdout) => {
        if (signal.aborted) return reject(signal.reason);
        if (error) {
          if (error.code === 'ENOENT' || error.code === 'EACCES') {
            reject(new CallFailure('Установите whisper-cli или укажите путь к нему в ACC_WHISPER_CLI.'));
          } else {
            reject(new CallFailure(error.killed ? 'Whisper не ответил вовремя.' : 'Не удалось распознать речь в локальном Whisper.'));
          }
          return;
        }
        resolve(stdout.trim());
      });
      // При отмене или сбое запуска CLI закрывает stdin до конца записи.
      child.stdin?.on('error', () => child.kill());
      child.stdin?.end(wav);
    });
  } finally {
    busy = false;
  }
}
