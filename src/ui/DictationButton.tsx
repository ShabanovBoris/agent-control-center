import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MAX_DICTATION_SECONDS } from '../../shared/protocol';
import { encodeDictation, recordDictation, terminalDictation } from '../dictation';
import { describeError, store } from '../store';

type Phase =
  | { kind: 'idle' | 'starting' }
  | { kind: 'processing'; status: string }
  | { kind: 'recording'; stop(): void }
  | { kind: 'review'; text: string };

function RecordingTime() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 250);
    return () => clearInterval(timer);
  }, []);
  const time = (value: number) => `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
  return <span className="dictation-time">{time(seconds)} / {time(MAX_DICTATION_SECONDS)}</span>;
}

export function DictationButton({ terminal = false, disabled = false, onInsert }: {
  terminal?: boolean;
  disabled?: boolean;
  onInsert(text: string): void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const request = useRef<AbortController | undefined>(undefined);
  const insert = useRef(onInsert);
  useLayoutEffect(() => { insert.current = onInsert; }, [onInsert]);

  const cancel = useCallback(() => {
    request.current?.abort();
    request.current = undefined;
    setPhase({ kind: 'idle' });
  }, []);

  useLayoutEffect(() => {
    if (disabled) cancel();
    return () => request.current?.abort();
  }, [cancel, disabled]);

  useEffect(() => {
    if (phase.kind === 'idle') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    const onHidden = () => {
      if (document.hidden && (phase.kind === 'starting' || phase.kind === 'recording')) cancel();
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', cancel);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', cancel);
    };
  }, [phase.kind, cancel]);

  const start = async () => {
    if (disabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setPhase({ kind: 'starting' });
    try {
      const audio = await recordDictation(signal, stop => setPhase({ kind: 'recording', stop }));
      signal.throwIfAborted();
      setPhase({ kind: 'processing', status: 'Распознаём речь…' });
      const pcm = await encodeDictation(audio);
      const result = await store.transcribe(pcm, signal, status => setPhase({ kind: 'processing', status }));
      signal.throwIfAborted();
      const text = (terminal ? terminalDictation(result) : result).trim();
      if (!text) throw new Error('Речь не распознана. Попробуйте ещё раз ближе к микрофону.');
      if (terminal) {
        setPhase({ kind: 'review', text });
        return;
      }
      insert.current(text);
    } catch (error) {
      if (signal.aborted) return;
      store.notify(describeError(error));
    }
    cancel();
  };

  const recording = phase.kind === 'recording';
  const label = recording ? 'Завершить диктовку' : 'Голосовой ввод';
  return (
    <>
      <button
        type="button"
        className="icon-button dictation-button"
        aria-label={label}
        title={recording ? label : 'Голосовой ввод · локальный Whisper · русский'}
        aria-pressed={recording}
        disabled={disabled || (!recording && phase.kind !== 'idle')}
        onClick={() => recording ? phase.stop() : void start()}
      >
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
          {recording ? <rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor" /> : (
            <>
              <rect x="9" y="2" width="6" height="13" rx="3" />
              <path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6" />
            </>
          )}
        </svg>
        {terminal && <span>{recording ? 'Готово' : 'Диктовка'}</span>}
      </button>
      {phase.kind !== 'idle' && (
        <div className="dictation-panel" data-phase={phase.kind} role="group" aria-label="Диктовка">
          {phase.kind === 'review' ? (
            <>
              <textarea aria-label="Текст для терминала" autoFocus rows={3} value={phase.text} onChange={event => {
                setPhase({ kind: 'review', text: terminalDictation(event.currentTarget.value) });
              }} />
              <span className="muted">Без нажатия Enter</span>
              <button type="button" onClick={cancel}>Отмена</button>
              <button type="button" className="primary" disabled={!phase.text.trim()} onClick={() => {
                onInsert(phase.text);
                cancel();
              }}>Вставить</button>
            </>
          ) : (
            <>
              <span className="dictation-status" role="status">
                <span className={recording ? 'dictation-dot' : 'dictation-spinner'} aria-hidden="true" />
                {phase.kind === 'processing' ? phase.status : recording ? 'Идёт запись' : 'Доступ к микрофону…'}
              </span>
              {recording && <RecordingTime />}
              <button type="button" className="icon-button dictation-cancel" aria-label="Отменить диктовку" title="Отменить диктовку (Esc)" onClick={cancel}>×</button>
            </>
          )}
        </div>
      )}
    </>
  );
}
