import { useEffect, useId, useRef, useState } from 'react';
import type { HealthSnapshot, UpdateCheck, UpdateProgress, UpdateResult } from '../../shared/protocol';
import { describeError, store } from '../store';
import { Icon } from './Icon';

type UpdateState =
  | { phase: 'idle' }
  | { phase: 'checking'; progress?: UpdateProgress }
  | { phase: 'checked' | 'done'; preview: UpdateCheck }
  | { phase: 'applying'; preview: UpdateCheck; progress?: UpdateProgress }
  | { phase: 'restartingBackend' | 'reconnecting'; preview: UpdateCheck; progress?: UpdateProgress; ahpVersion: string }
  | { phase: 'failed'; message: string; preview?: UpdateCheck; progress?: UpdateProgress };

function ElapsedTime() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span role="timer">Прошло {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>;
}

function updateStatus(state: UpdateState, connected: boolean) {
  switch (state.phase) {
    case 'checking': return state.progress?.status ?? 'Проверяем версии…';
    case 'applying': return state.progress?.status ?? 'Устанавливаем обновления и перезапускаем службы…';
    case 'restartingBackend': return 'Перезапускаем backend…';
    case 'reconnecting': return connected ? 'Проверяем версию клиента AHP…' : 'Ждём подключения к backend…';
  }
}

function Versions({ preview, done, verifiedHosts }: {
  preview: UpdateCheck;
  done: boolean;
  verifiedHosts?: string[];
}) {
  return (
    <ul className="update-changes" aria-label={done ? 'Обновлённые версии' : 'План обновления'}>
      {preview.changes.map(change => {
        const verified = done || (change.hostId && verifiedHosts?.includes(change.hostId));
        return (
          <li key={`${change.hostId}/${change.name}`}>
            <span>{change.name}</span>
            <span className="muted">
              <span>{change.current ?? 'без SDK'} → <strong>{change.available}</strong></span>
              {verified && (
                <span className="update-verified" role="img" aria-label="Версия проверена" title="Версия проверена">
                  <Icon name="check" size={15} />
                </span>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function UpdatesButton({ connected }: { connected: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [state, setState] = useState<UpdateState>({ phase: 'idle' });
  const status = updateStatus(state, connected);
  const applying = state.phase === 'applying';
  const progress = 'progress' in state ? state.progress : undefined;
  const completed = progress && `Выполнено ${progress.completed} из ${progress.total} шагов`;
  const preview = 'preview' in state ? state.preview : undefined;

  useEffect(() => {
    // План хранится на сервере только для того сокета, с которого проверяли версии.
    if (state.phase === 'checked' && !connected && state.preview.changes.length) {
      setState({ phase: 'failed', message: 'Связь с backend прервалась. Проверьте версии заново.' });
    }
    if (state.phase === 'restartingBackend' && !connected) {
      setState({ ...state, phase: 'reconnecting' });
    }
    if (state.phase !== 'reconnecting' || !connected) return;
    const { preview, ahpVersion } = state;
    let cancelled = false;
    void store.call<HealthSnapshot>({ op: 'health' }).then(snapshot => {
      if (cancelled) return;
      const running = snapshot?.backend?.ahpVersion;
      if (!running || !ahpVersion) {
        setState({ ...state, phase: 'failed', message: 'Не удалось подтвердить версию клиента AHP. Проверьте версии снова.' });
      } else if (running !== ahpVersion) {
        setState({ ...state, phase: 'failed', message: `Backend запущен с клиентом AHP ${running} вместо ${ahpVersion}.` });
      } else {
        setState({ phase: 'done', preview });
      }
    }, error => {
      if (!cancelled) setState({ ...state, phase: 'failed', message: `Не удалось проверить версию клиента AHP. ${describeError(error)}` });
    });
    return () => { cancelled = true; };
  }, [state, connected]);

  const check = async () => {
    setState({ phase: 'checking' });
    try {
      const preview = await store.call<UpdateCheck>({ op: 'checkUpdates' }, progress => setState({ phase: 'checking', progress }));
      setState({ phase: 'checked', preview });
    } catch (error) {
      setState({ phase: 'failed', message: describeError(error) });
    }
  };

  const apply = async (preview: UpdateCheck) => {
    setState({ phase: 'applying', preview });
    try {
      const result = await store.call<UpdateResult>({ op: 'applyUpdates' }, progress => setState({ phase: 'applying', preview, progress }));
      if (result.restartBackend) {
        setState(current => current.phase === 'applying'
          ? { ...current, phase: 'restartingBackend', ahpVersion: result.ahpVersion } : current);
      } else {
        setState({ phase: 'done', preview });
      }
    } catch (error) {
      const message = store.getState().connection === 'open' ? describeError(error)
        : 'Связь с backend прервалась. Обновление могло продолжиться. После подключения проверьте версии снова.';
      setState(current => ({ ...current, phase: 'failed', message }));
    }
  };

  return (
    <>
      <button className="icon-button updates-trigger" type="button" aria-label="Обновления" aria-haspopup="dialog" aria-busy={!!status}
        title={status ?? 'Проверить обновления'} disabled={!connected && !status} onClick={() => {
          dialog.current?.showModal();
          if (!status) void check();
        }}>
        <Icon name="refresh" />
      </button>
      <dialog ref={dialog} className="dialog updates-dialog" aria-labelledby={heading} onCancel={event => { if (applying) event.preventDefault(); }}>
        <h3 id={heading}>Обновления</h3>
        {status && (
          <div className="update-progress">
            <div className="update-status" role="status"><Icon name="refresh" size={16} />{status}</div>
            <progress aria-label="Завершённые шаги" aria-valuetext={completed} value={progress?.completed} max={progress?.total} />
            <div className="update-meta muted">
              <span>{completed}</span>
              <ElapsedTime />
            </div>
          </div>
        )}
        {state.phase === 'done' && <p className="update-success" role="status">Обновление завершено.</p>}
        {state.phase === 'failed' && <p className="error-text" role="alert">{state.message}</p>}
        {preview && (status || state.phase === 'failed') && <div className="update-plan muted">План обновления</div>}
        {!!preview?.changes.length && <Versions preview={preview} done={state.phase === 'done'} verifiedHosts={progress?.verifiedHosts} />}
        {state.phase === 'checked' && !state.preview.changes.length && <p role="status">Всё актуально.</p>}
        {preview?.restartBlocked && <p className="error-text" role="status">{preview.restartBlocked}</p>}
        <div className="dialog-actions">
          {state.phase === 'checked' && !!state.preview.changes.length && !state.preview.restartBlocked && (
            <button type="button" className="primary" disabled={!connected} onClick={() => void apply(state.preview)}>Обновить и перезапустить</button>
          )}
          {(state.phase === 'failed' || preview?.restartBlocked) && (
            <button type="button" disabled={!connected} onClick={() => void check()}>Проверить снова</button>
          )}
          <button type="button" disabled={applying} onClick={() => dialog.current?.close()}>Закрыть</button>
        </div>
      </dialog>
    </>
  );
}
