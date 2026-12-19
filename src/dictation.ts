import { DICTATION_SAMPLE_RATE, MAX_DICTATION_SECONDS } from '../shared/protocol';

export async function recordDictation(signal: AbortSignal, onStart: (stop: () => void) => void): Promise<Blob> {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder || !window.OfflineAudioContext) {
    throw new Error('Для диктовки нужен браузер с доступом к микрофону через HTTPS или localhost.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } }).catch((error: unknown) => {
    if (error instanceof DOMException && error.name === 'NotAllowedError') {
      throw new Error('Разрешите доступ к микрофону в настройках браузера и системы.');
    }
    throw new Error('Микрофон недоступен. Проверьте подключение и доступ к нему.');
  });
  let timer: number | undefined;
  let onAbort: (() => void) | undefined;
  try {
    // Системный запрос разрешения может завершиться уже после ухода со страницы.
    signal.throwIfAborted();
    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    return await new Promise<Blob>((resolve, reject) => {
      let finished = false;
      const stop = () => {
        if (recorder.state === 'inactive') return;
        finished = true;
        recorder.stop();
      };
      onAbort = () => {
        stop();
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      recorder.ondataavailable = event => chunks.push(event.data);
      recorder.onerror = () => reject(new Error('Ошибка записи с микрофона.'));
      recorder.onstop = () => {
        if (!finished) reject(new Error('Запись прервана. Проверьте подключение микрофона.'));
        else resolve(new Blob(chunks, { type: recorder.mimeType }));
      };
      recorder.start();
      timer = window.setTimeout(stop, MAX_DICTATION_SECONDS * 1000);
      onStart(stop);
    });
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    window.clearTimeout(timer);
    for (const track of stream.getTracks()) track.stop();
  }
}

/** Браузер декодирует собственный формат записи и приводит речь к частоте Whisper. */
export async function encodeDictation(blob: Blob): Promise<string> {
  if (!blob.size) throw new Error('Запись пуста. Попробуйте ещё раз.');
  const decoder = new OfflineAudioContext(1, 1, DICTATION_SAMPLE_RATE);
  const audio = await decoder.decodeAudioData(await blob.arrayBuffer()).catch(() => {
    throw new Error('Не удалось прочитать запись. Попробуйте говорить чуть дольше.');
  });
  // channelCount у getUserMedia — пожелание. Стереомикрофон может писать речь только справа.
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
  const length = Math.min(audio.length, MAX_DICTATION_SECONDS * DICTATION_SAMPLE_RATE);
  const pcm = new DataView(new ArrayBuffer(length * 2));
  for (let i = 0; i < length; i++) {
    let sample = 0;
    for (const channel of channels) sample += channel[i]!;
    pcm.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, sample / channels.length)) * 32767), true);
  }
  // Размер блока кратен трём: промежуточного padding в Base64 не будет.
  const bytes = new Uint8Array(pcm.buffer);
  let encoded = '';
  for (let i = 0; i < bytes.length; i += 24_576) {
    encoded += btoa(String.fromCharCode(...bytes.subarray(i, i + 24_576)));
  }
  return encoded;
}

/** Диктовка не склеивает соседние слова и не добавляет пробел перед пунктуацией. */
export function dictationInsertion(draft: string, start: number, end: number, text: string): string {
  const before = /[\p{L}\p{N}.,!?:;»)\]]$/u.test(draft.slice(0, start)) && !/^[.,!?:;»)\]]/u.test(text);
  const after = /^[\p{L}\p{N}«(\[]/u.test(draft.slice(end));
  return (before ? ' ' : '') + text + (after ? ' ' : '');
}

/** xterm превращает переводы строк во ввод Enter. В PTY допустима только одна строка. */
export function terminalDictation(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ');
}
