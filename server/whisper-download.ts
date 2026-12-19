import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { CallFailure } from './errors.js';

export interface WhisperAsset {
  label: string;
  url: string;
  bytes: number;
  sha256: string;
}

/** Частичный файл принадлежит только одному загрузчику, даже если запущены два backend. */
export async function downloadWhisperAsset(
  asset: WhisperAsset, destination: string, signal: AbortSignal, report: (text: string) => void,
): Promise<void> {
  signal.throwIfAborted();
  const stage = await mkdtemp(join(dirname(destination), '.download-'));
  const file = join(stage, 'payload');
  const partial = destination + '.part';
  const idle = new AbortController();
  const timeout = setTimeout(() => idle.abort(), 90_000);
  const transfer = AbortSignal.any([signal, idle.signal]);
  let received = 0;
  let lastPercent = -1;
  const progress = () => {
    const percent = Math.floor(received * 100 / asset.bytes);
    if (percent !== lastPercent) report(`Загружаем ${asset.label} · ${percent}%`);
    lastPercent = percent;
  };
  try {
    try {
      const existing = await lstat(partial);
      if (!existing.isFile() || existing.nlink !== 1) throw new CallFailure('Недопустимый временный файл Whisper.');
      await rename(partial, file);
      if (existing.size <= asset.bytes) received = existing.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    signal.throwIfAborted();
    progress();
    // Если отменили на проверке SHA-256, все байты уже на диске. Проверим их без сети.
    if (received < asset.bytes) {
      const response = await fetch(asset.url, {
        headers: received ? { Range: `bytes=${received}-` } : {},
        signal: transfer,
      });
      // Если CDN не поддерживает Range, ответ 200 заменяет файл с самого начала.
      if (response.status === 200) received = 0;
      else if (response.status !== 206) {
        throw new CallFailure(`Не удалось загрузить ${asset.label} (HTTP ${response.status}). Повторите диктовку.`);
      } else if (response.headers.get('content-range') !== `bytes ${received}-${asset.bytes - 1}/${asset.bytes}`) {
        throw new CallFailure('Сервер вернул неверный диапазон байтов для докачки Whisper.');
      }
      if (!response.body || !response.url.startsWith('https:')) throw new CallFailure('Некорректный ответ при загрузке Whisper.');
      await pipeline(response.body, async function* (chunks) {
        for await (const chunk of chunks) {
          timeout.refresh();
          received += chunk.length;
          if (received > asset.bytes) throw new CallFailure('Файл Whisper больше ожидаемого размера.');
          progress();
          yield chunk;
        }
      }, createWriteStream(file, { flags: received ? 'a' : 'w', mode: 0o600 }), { signal: transfer });
    }
    clearTimeout(timeout);
    if (received !== asset.bytes) throw new CallFailure('Загрузка не завершена. Повторите попытку для докачки.');
    report(`Проверяем ${asset.label}…`);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    if (hash.digest('hex') !== asset.sha256) throw new CallFailure('Контрольная сумма Whisper не совпала. Повторите загрузку.');
    signal.throwIfAborted();
    await rename(file, destination);
  } catch (error) {
    if (received > 0 && (received < asset.bytes || signal.aborted)) {
      await rename(file, partial).catch(() => undefined);
    }
    signal.throwIfAborted();
    if (error instanceof CallFailure || (error as NodeJS.ErrnoException).syscall) throw error;
    throw new CallFailure(`Не удалось загрузить ${asset.label}. Проверьте подключение к интернету.`);
  } finally {
    clearTimeout(timeout);
    idle.abort();
    await rm(stage, { recursive: true, force: true });
  }
}
