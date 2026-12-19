import { execFile } from 'node:child_process';
import { DICTATION_SAMPLE_RATE, MAX_DICTATION_SECONDS } from '../shared/protocol.js';
import { CallFailure } from './errors.js';
import { ensureWhisper } from './whisper-setup.js';

const bytesPerSecond = DICTATION_SAMPLE_RATE * 2;
const maxBytes = bytesPerSecond * MAX_DICTATION_SECONDS;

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

export async function transcribe(
  pcmBase64: string, signal: AbortSignal, env = process.env, report: (text: string) => void = () => {},
): Promise<string> {
  signal.throwIfAborted();
  if (busy) throw new CallFailure('Whisper занят другой записью. Попробуйте ещё раз.');
  const wav = dictationWav(pcmBase64);
  if (!wav) return '';
  busy = true;
  try {
    const { cli, model } = await ensureWhisper(env, signal, report);
    signal.throwIfAborted();
    report('Распознаём речь…');
    const recognize = (cpu: boolean): Promise<string> => new Promise((resolve, reject) => {
      let inputFailed = false;
      // При stdin «-» новые версии whisper-cli отключают обычный вывод сегментов,
      // если не задать basename. Без флагов экспорта файл на диске не создаётся.
      const child = execFile(cli, [
        '-m', model, '-l', 'ru', '-nt', '-sns', '-bs', '1', '-bo', '1', '-of', 'dictation', '-f', '-',
        ...(cpu ? ['-ng'] : []),
      ], { signal, timeout: 90_000, maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
        if (signal.aborted) return reject(signal.reason);
        // Metal может обнаружиться, но отказать при выделении буфера. -np скрывает причину в stderr.
        if (error && !error.killed && !cpu && stderr.includes('failed to allocate Metal buffer')) {
          report('Распознаём речь на CPU…');
          return resolve(recognize(true));
        }
        if (error || inputFailed) {
          if (error?.code === 'ENOENT' || error?.code === 'EACCES') {
            reject(new CallFailure('Установите whisper-cli или укажите путь к нему в ACC_WHISPER_CLI.'));
          } else {
            reject(new CallFailure(error?.killed ? 'Whisper не ответил вовремя.' : 'Не удалось распознать речь в локальном Whisper.'));
          }
          return;
        }
        resolve(stdout.trim());
      });
      // EPIPE при раннем выходе CLI не должен маскировать его диагностику ошибкой таймаута.
      child.stdin?.on('error', () => { inputFailed = true; });
      child.stdin?.end(wav);
    });
    return await recognize(false);
  } finally {
    busy = false;
  }
}
