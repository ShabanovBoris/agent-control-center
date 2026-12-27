import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import type { HostOverview, TerminalState } from '../shared/protocol';
import { directoryName, normalizeDirectoryPath } from '../shared/directory';
import { channelKey } from '../shared/reduce';
import { pathOf } from './format';
import { describeError, store, useChannels } from './store';
import {
  forgetSelectedTerminal, forgetTerminalLabel, lastTerminalForm, nextTerminalLabel,
  rememberAutoTerminalLabel, rememberCreatedTerminalLabel, rememberLastTerminalForm,
  rememberManualTerminalLabel, rememberSelectedTerminal, selectedTerminal, skipTerminalAutoLabel,
  terminalCommandLabel, terminalCwd, terminalLabel, terminalLabelBase, terminalRowLabels,
  terminalStateHasCommands, terminalStatusText,
} from './terminal-session';
import { DirectoryTree } from './ui/DirectoryTree';
import { TerminalStatusDot, type TerminalListEntry } from './ui/TerminalList';
import { Icon } from './ui/Icon';
import { directoryHistory, rememberDirectory } from './recent-directories';
import { isAbsoluteHostPath } from './session-config';

/**
 * xterm.js и его стили грузятся отдельным чанком: страница терминала — единственный
 * потребитель, и основной бандл панели не должен расти на размер эмулятора.
 */
const TerminalEmulator = lazy(() => import('./ui/TerminalEmulator'));

/** Терминал, созданный этим устройством и ещё не появившийся в overview. */
interface PendingTerminal {
  hostId: string;
  uri: string;
  title: string;
  directory: string;
}

/** Строка общего списка: всё, что нужно для выбора и статуса. */
interface TerminalEntry {
  hostId: string;
  hostLabel: string;
  uri: string;
  title: string;
  /** lifecycle из overview/pending: строка показывает статус до прихода снимка канала. */
  lifecycle?: TerminalState['lifecycle'];
  /** Запрошенная папка pending-терминала: cwd из состояния появится после снимка. */
  directory?: string;
}

const rowKey = (hostId: string, uri: string): string => channelKey(hostId, uri);

/** Приватный режим может запретить localStorage: страница открывается без выбора. */
function readSelection(): { hostId: string; uri: string } | undefined {
  try { return selectedTerminal(window.localStorage); } catch { return undefined; }
}

function readForm(): { hostId: string; directory: string } | undefined {
  try { return lastTerminalForm(window.localStorage); } catch { return undefined; }
}

/** Подпись строки из localStorage: в приватном режиме остаются хост-заголовки. */
function labelOf(hostId: string, uri: string): string | undefined {
  try { return terminalLabel(window.localStorage, hostId, uri); } catch { return undefined; }
}

/** Список в боковой панели и экран терминала разделяют один выбор и один набор PTY. */
export function useTerminals(hosts: readonly HostOverview[], overviewLoaded: boolean, showTerminal: boolean) {
  // Выбор читается синхронно при монтировании: после F5 он уже в состоянии к первой сводке.
  const [selected, setSelected] = useState(readSelection);
  const [pending, setPending] = useState<ReadonlyMap<string, PendingTerminal>>(() => new Map());
  /** Растёт после записи подписи: localStorage читается заново без общей карты в state. */
  const [labelVersion, bumpLabelVersion] = useState(0);
  const refreshLabels = useCallback(() => bumpLabelVersion(version => version + 1), []);
  const [closing, setClosing] = useState<ReadonlySet<string>>(() => new Set());
  /** Строки с `disposeTerminal` в полёте: их `×` заблокирована до ответа хоста. */
  const [closingBusy, setClosingBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [formOpen, setFormOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ hostId: string; uri: string; title: string }>();
  const [lastCwds, setLastCwds] = useState<ReadonlyMap<string, string>>(() => new Map());

  /** Overview + только что созданные PTY; закрываемые строки скрыты до обновления root. */
  const entries = useMemo(() => {
    const map = new Map<string, TerminalEntry>();
    for (const host of hosts) {
      for (const terminal of host.terminals ?? []) {
        map.set(rowKey(host.id, terminal.resource), {
          hostId: host.id,
          hostLabel: host.label,
          uri: terminal.resource,
          title: terminal.title,
          lifecycle: terminal.lifecycle,
        });
      }
    }
    for (const [key, item] of pending) {
      if (map.has(key)) continue;
      map.set(key, {
        hostId: item.hostId,
        hostLabel: hosts.find(host => host.id === item.hostId)?.label ?? item.hostId,
        uri: item.uri,
        title: item.title,
        directory: item.directory,
      });
    }
    return [...map.values()].filter(entry => !closing.has(rowKey(entry.hostId, entry.uri)));
  }, [hosts, pending, closing]);

  // Вне #terminal достаточно сводки. Подписка на вывод мешала бы автоочистке неактивных PTY.
  const watched = showTerminal ? entries : [];
  const entrySignature = watched.map(entry => rowKey(entry.hostId, entry.uri)).join('\n');

  // Живая команда наблюдаемого PTY. Подписка регистрируется до `useChannels`: действие,
  // пришедшее сразу после снимка, не должно потеряться между watch и монтированием xterm.
  useEffect(() => {
    const unsubscribe = watched.map(entry => store.subscribeTerminalCommands(entry.hostId, entry.uri, commandLine => {
      const parsed = terminalCommandLabel(commandLine);
      if (parsed.kind === 'empty') return;
      try {
        const storage = window.localStorage;
        if (parsed.kind === 'hidden') {
          if (skipTerminalAutoLabel(storage, entry.hostId, entry.uri)) refreshLabels();
          return;
        }
        if (rememberAutoTerminalLabel(storage, entry.hostId, entry.uri, parsed.title)) refreshLabels();
      } catch {
        // Приватный режим или переполненное хранилище: shell продолжает работать с дефолтом.
      }
    }));
    return () => { for (const off of unsubscribe) off(); };
    // Набор адресов, а не свежие объекты entries: иначе подписки пересоздавались бы каждый рендер.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entrySignature, refreshLabels]);

  // Другая вкладка того же origin обновила подпись — перечитываем из localStorage.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith('acc.terminals.v3.') || event.key === 'acc.terminals.v2.labels') {
        refreshLabels();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [refreshLabels]);

  // Все видимые терминалы под наблюдением backend-а: их вывод не теряется при переключении,
  // а вытеснение «старейшего без наблюдателей» не срабатывает, пока страница открыта.
  const channels = useChannels(watched);

  // PTY, закрытый на другом устройстве или хостом, исчезает из списка, а не висит мёртвым.
  const rows = entries.filter(entry => channels.get(rowKey(entry.hostId, entry.uri))?.missing !== true);
  const overviewSignature = rows.map(entry => rowKey(entry.hostId, entry.uri)).join('\n');

  /**
   * Снимок — граница наблюдения. Если в нём уже есть непустые команды, а запись ещё
   * ждёт первую, история могла быть обрезана: автоимя не берём, остаётся дефолт.
   */
  useEffect(() => {
    let changed = false;
    for (const entry of rows) {
      const state = channels.get(rowKey(entry.hostId, entry.uri))?.state as TerminalState | undefined;
      if (!terminalStateHasCommands(state)) continue;
      try {
        const storage = window.localStorage;
        if (terminalLabelBase(storage, entry.hostId, entry.uri)?.kind !== 'created') continue;
        if (skipTerminalAutoLabel(storage, entry.hostId, entry.uri)) changed = true;
      } catch { /* приватный режим */ }
    }
    if (changed) refreshLabels();
  }, [channels, overviewSignature, refreshLabels]);

  // Подтверждённый NotFound значит, что URI не вернётся: его локальная подпись не нужна.
  useEffect(() => {
    let changed = false;
    for (const entry of entries) {
      if (channels.get(rowKey(entry.hostId, entry.uri))?.missing !== true) continue;
      try { if (forgetTerminalLabel(window.localStorage, entry.hostId, entry.uri)) changed = true; }
      catch { /* приватный режим */ }
    }
    if (changed) refreshLabels();
  }, [channels, entrySignature, refreshLabels]);

  // Строка исчезла из набора (например, закрыта в другой вкладке): диалог не сохраняет ей имя.
  useEffect(() => {
    if (!renameTarget) return;
    const key = rowKey(renameTarget.hostId, renameTarget.uri);
    if (rows.some(entry => rowKey(entry.hostId, entry.uri) === key)) return;
    setRenameTarget(undefined);
  }, [rows, renameTarget]);

  const selectedKey = selected ? rowKey(selected.hostId, selected.uri) : undefined;
  // При закрытии учитываем актуальный выбор, даже если его сменили, пока шёл disposeTerminal.
  const candidates = rows.filter(entry => !closingBusy.has(rowKey(entry.hostId, entry.uri)));
  const active = rows.find(entry => rowKey(entry.hostId, entry.uri) === selectedKey)
    ?? candidates.find(entry => entry.hostId === selected?.hostId) ?? candidates[0] ?? rows[0];
  const activeKey = active ? rowKey(active.hostId, active.uri) : undefined;
  const rememberSelection = useCallback((hostId: string, uri: string) => {
    try { rememberSelectedTerminal(window.localStorage, hostId, uri); }
    catch (failure) { store.notify(`Выбор терминала не удалось запомнить: ${describeError(failure)}`); }
  }, []);

  const select = useCallback((hostId: string, uri: string) => {
    setSelected({ hostId, uri });
    rememberSelection(hostId, uri);
    setFormOpen(false);
  }, [rememberSelection]);

  /**
   * Выбор строки из списка. Строку, чей `disposeTerminal` ещё в полёте, выбрать нельзя:
   * её панель вот-вот исчезнет, и экран мигнул бы пустотой. Клик просто игнорируется —
   * строка уйдёт из списка ответом хоста.
   */
  const selectRow = useCallback((hostId: string, uri: string) => {
    const key = rowKey(hostId, uri);
    if (closing.has(key) || closingBusy.has(key)) return;
    select(hostId, uri);
  }, [closing, closingBusy, select]);

  useEffect(() => {
    if (!showTerminal) {
      setFormOpen(false);
      return;
    }
    // До первой сводки пустой список не означает, что сохранённый PTY исчез.
    if (!overviewLoaded) return;
    if (!active) {
      // Первый PTY из другой вкладки не должен закрыть заполняемую форму.
      setFormOpen(true);
      if (!selectedKey) return;
      setSelected(undefined);
      try { forgetSelectedTerminal(window.localStorage); } catch { /* приватный режим */ }
    } else if (activeKey && activeKey !== selectedKey && !closingBusy.has(activeKey)) {
      setSelected({ hostId: active.hostId, uri: active.uri });
      rememberSelection(active.hostId, active.uri);
    }
  }, [active, activeKey, closingBusy, overviewLoaded, rememberSelection, selectedKey, showTerminal]);

  const overviewKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const host of hosts) {
      for (const terminal of host.terminals ?? []) keys.add(rowKey(host.id, terminal.resource));
    }
    return keys;
  }, [hosts]);

  // Pending живёт до появления URI в overview или до NotFound канала.
  useEffect(() => {
    setPending(previous => {
      let changed = false;
      const next = new Map(previous);
      for (const key of previous.keys()) {
        if (overviewKeys.has(key) || channels.get(key)?.missing) {
          next.delete(key);
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [overviewKeys, channels]);

  // Строка закрытия исчезает, когда root перестал отдавать URI: overview — источник истины.
  useEffect(() => {
    setClosing(previous => {
      let changed = false;
      const next = new Set(previous);
      for (const key of previous) {
        if (!overviewKeys.has(key)) {
          next.delete(key);
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [overviewKeys]);

  /**
   * Закрывает строку, на которой нажали `×`, а не только выбранную. Выбор меняется
   * лишь если закрыли активный терминал: следующим становится первый терминал того же
   * хоста, иначе первый в списке. Закрытие неактивной строки оставляет экран как есть.
   */
  const closeTerminal = useCallback(async (hostId: string, uri: string) => {
    const key = rowKey(hostId, uri);
    if (closingBusy.has(key) || closing.has(key)) return;
    setClosingBusy(previous => new Set(previous).add(key));
    try {
      await store.call({ op: 'disposeTerminal', hostId, terminalUri: uri });
      // `closing` ставится после успешного ответа: иначе неудачное закрытие
      // размонтировало бы живой xterm и потеряло бы контекст.
      setClosing(previous => new Set(previous).add(key));
      setPending(previous => {
        if (!previous.has(key)) return previous;
        const next = new Map(previous);
        next.delete(key);
        return next;
      });
      store.forgetChannelData(hostId, uri);
      // Имя закрытого PTY больше не нужно: URI не вернётся под тем же shell.
      try { if (forgetTerminalLabel(window.localStorage, hostId, uri)) refreshLabels(); }
      catch { /* приватный режим */ }
    } catch (failure) {
      store.notify(`Терминал не закрыт: ${describeError(failure)}`);
    } finally {
      // Строка уже скрыта через `closing`; флаг в полёте снимается в любом исходе.
      setClosingBusy(previous => {
        if (!previous.has(key)) return previous;
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    }
  }, [closing, closingBusy, refreshLabels]);

  const labels = useMemo(() => new Map(entries.map(({ hostId, uri }) =>
    [rowKey(hostId, uri), labelOf(hostId, uri)])), [entries, labelVersion]);
  const rowDrafts = rows.map(entry => {
    const key = rowKey(entry.hostId, entry.uri);
    const state = channels.get(key)?.state as TerminalState | undefined;
    const lifecycle = state?.lifecycle ?? entry.lifecycle;
    const folder = terminalCwd(state, entry.directory ?? lastCwds.get(key) ?? '');
    return {
      key,
      hostId: entry.hostId,
      uri: entry.uri,
      hostLabel: entry.hostLabel,
      title: entry.title,
      folder: normalizeDirectoryPath(folder) ?? '',
      cwd: folder || undefined,
      lifecycle,
    };
  });
  // Сохранённое имя при создании и ручное имя важнее title хоста: у реальных хостов это «bash».
  const rowLabels = terminalRowLabels(rowDrafts, (hostId, uri) => labels.get(rowKey(hostId, uri)));
  const listItems: TerminalListEntry[] = rowDrafts.map((row, index) => ({ ...row, title: rowLabels[index]! }));

  // В сводке нет cwd. После отписки сохраняем последний путь только для подписи
  // строки, без записи на диск и без подстановки этого пути в форму нового PTY.
  useEffect(() => {
    const next = new Map<string, string>();
    for (const { key, cwd } of listItems) if (cwd) next.set(key, cwd);
    if (next.size !== lastCwds.size || listItems.some(item => item.cwd !== lastCwds.get(item.key))) {
      setLastCwds(next);
    }
  }, [listItems, lastCwds]);

  const startRename = useCallback((hostId: string, uri: string) => {
    const title = labelOf(hostId, uri) || rows.find(entry => entry.hostId === hostId && entry.uri === uri)?.title || 'Терминал';
    // В редактор идёт имя без различителя « · хвост URI».
    setRenameTarget({ hostId, uri, title });
  }, [rows]);

  /** Ручное имя PTY живёт в этом браузере: хост и другие устройства его не видят. */
  const saveRename = useCallback(async (title: string) => {
    const target = renameTarget;
    if (!target) throw new Error('Терминал не выбран');
    const key = rowKey(target.hostId, target.uri);
    if (closingBusy.has(key) || closing.has(key)) throw new Error('Терминал закрывается');
    if (!rows.some(entry => rowKey(entry.hostId, entry.uri) === key)) throw new Error('Терминал уже закрыт');
    try {
      rememberManualTerminalLabel(window.localStorage, target.hostId, target.uri, title);
      refreshLabels();
    } catch (failure) {
      throw new Error(`Имя не сохранено в этом браузере: ${describeError(failure)}`);
    }
  }, [closing, closingBusy, refreshLabels, renameTarget, rows]);

  const created = useCallback((item: PendingTerminal, activate: boolean) => {
    const { hostId, uri, title } = item;
    try {
      rememberCreatedTerminalLabel(window.localStorage, hostId, uri, title);
    } catch (failure) { store.notify(`Имя терминала не удалось запомнить: ${describeError(failure)}`); }
    setPending(previous => new Map(previous).set(rowKey(hostId, uri), item));
    if (activate) select(hostId, uri);
  }, [select]);

  return {
    rows, channels, active, activeKey, formOpen, setFormOpen, created, selectRow,
    items: listItems, closingBusy, closeTerminal, startRename, renameTarget, saveRename,
    cancelRename: () => setRenameTarget(undefined),
  };
}

export function TerminalView({ terminals, visible, hosts, connected, overviewLoaded, onShowSessions, onClose }: {
  terminals: ReturnType<typeof useTerminals>;
  visible: boolean;
  hosts: readonly HostOverview[];
  connected: boolean;
  overviewLoaded: boolean;
  onShowSessions(): void;
  onClose(): void;
}) {
  const { rows, channels, active, activeKey, formOpen, setFormOpen, created, closingBusy, renameTarget } = terminals;
  const activeTitle = terminals.items.find(item => item.key === activeKey)?.title;
  const activeView = activeKey ? channels.get(activeKey) : undefined;
  const activeState = activeView?.state as TerminalState | undefined;

  const [dictationSlot, setDictationSlot] = useState<HTMLDivElement | null>(null);
  const [formHostId, setFormHostId] = useState(() => readForm()?.hostId ?? '');
  const [formDirectory, setFormDirectory] = useState(() => readForm()?.directory ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [recent, setRecent] = useState(() => directoryHistory(window.localStorage, readForm()?.hostId ?? ''));

  // Форма подставляет хост из последней пары, иначе первый подключённый хост.
  useEffect(() => {
    if (!overviewLoaded) return;
    if (formHostId && hosts.some(candidate => candidate.id === formHostId)) return;
    const saved = readForm();
    const host = hosts.find(candidate => candidate.id === saved?.hostId)
      ?? hosts.find(candidate => candidate.status === 'connected')
      ?? hosts[0];
    setFormHostId(host?.id ?? '');
    setFormDirectory(saved && saved.hostId === host?.id ? saved.directory : pathOf(host?.defaultDirectory));
    setRecent(directoryHistory(window.localStorage, host?.id ?? ''));
  }, [overviewLoaded, formHostId, hosts]);

  const openForm = useCallback(() => {
    setError(undefined);
    setFormOpen(true);
    if (!active) return;
    const cwd = terminalCwd(channels.get(rowKey(active.hostId, active.uri))?.state as TerminalState | undefined, active.directory ?? '');
    setFormHostId(active.hostId);
    setFormDirectory(cwd || active.directory || '');
    setRecent(directoryHistory(window.localStorage, active.hostId));
  }, [active, channels]);

  /** Форма всегда создаёт новый PTY: старый по паре «хост+папка» не подхватывается. */
  const open = useCallback(async (form: HTMLFormElement) => {
    if (busy) return;
    const host = hosts.find(candidate => candidate.id === formHostId);
    if (!connected || host?.status !== 'connected') {
      setError('Хост не подключён');
      return;
    }
    if (!isAbsoluteHostPath(formDirectory)) {
      setError('Укажите абсолютный путь к папке на хосте, например /Users/me/project');
      return;
    }
    const directory = formDirectory.trim();
    // Имя строки закрепляется за адресом: реальный хост отдаёт title «bash» и не переименовывает PTY.
    const folder = normalizeDirectoryPath(directory);
    const used = rows.flatMap(entry => {
      if (entry.hostId !== formHostId) return [];
      const state = channels.get(rowKey(entry.hostId, entry.uri))?.state as TerminalState | undefined;
      if (normalizeDirectoryPath(terminalCwd(state, entry.directory ?? '')) !== folder) return [];
      return [labelOf(entry.hostId, entry.uri) || entry.title];
    });
    const title = nextTerminalLabel(directoryName(directory) ?? 'Терминал', used);
    setBusy(true);
    setError(undefined);
    try {
      rememberDirectory(window.localStorage, formHostId, directory);
      rememberLastTerminalForm(window.localStorage, formHostId, directory);
      setRecent(directoryHistory(window.localStorage, formHostId));
    } catch (failure) {
      store.notify(`Папку не удалось запомнить: ${describeError(failure)}`);
    }
    try {
      const { terminalUri } = await store.call<{ terminalUri: string }>({
        op: 'createTerminal',
        hostId: formHostId,
        directory,
        title,
      });
      // Если уже выбрали другую строку или ушли в чат, добавляем PTY без переключения.
      created({ hostId: formHostId, uri: terminalUri, title, directory }, form.isConnected);
    } catch (failure) {
      if (form.isConnected) setError(describeError(failure));
      else store.notify(`Терминал не открыт: ${describeError(failure)}`);
    } finally {
      setBusy(false);
    }
  }, [busy, channels, connected, formDirectory, formHostId, hosts, created, rows]);

  const changeHost = (nextId: string) => {
    setFormHostId(nextId);
    setFormDirectory(pathOf(hosts.find(candidate => candidate.id === nextId)?.defaultDirectory));
    setError(undefined);
    setRecent(directoryHistory(window.localStorage, nextId));
  };

  const lifecycle = activeState?.lifecycle ?? active?.lifecycle;
  const cwd = terminalCwd(activeState, active?.directory ?? '');
  const waitingOverview = !overviewLoaded && connected;
  const showForm = formOpen || rows.length === 0;
  const formAvailable = connected && hosts.find(candidate => candidate.id === formHostId)?.status === 'connected';

  return (
    <div className="terminal-page">
      <header className="terminal-header">
        <button className="mobile-back icon-button" aria-label="К списку сессий" aria-controls="sidebar" onClick={onShowSessions}><Icon name="back" size={22} /></button>
        <h2 aria-label="Терминал">
          <span>Терминал</span>
          {activeTitle && !showForm && <span className="terminal-active-title" title={activeTitle}>{activeTitle}</span>}
        </h2>
        <div className="terminal-actions">
          <div className="dictation-slot" ref={setDictationSlot} />
          {!waitingOverview && !showForm && (
            <button type="button" className="terminal-new" aria-label="Новый терминал" title="Новый терминал" disabled={busy} onClick={openForm}>
              <Icon name="plus" size={16} />
              <span>Новый терминал</span>
            </button>
          )}
          <button type="button" className="icon-button" aria-label="Скрыть терминал"
            title="Скрыть терминал без завершения процесса" onClick={onClose}><Icon name="minimize" /></button>
        </div>
      </header>

      {waitingOverview ? (
        <p className="terminal-placeholder" role="status">Загружаем список терминалов…</p>
      ) : (
        <>
          {!showForm && active && (
            <div className="terminal-status" aria-live="polite">
              <TerminalStatusDot lifecycle={lifecycle} />
              <strong>{active.hostLabel}</strong>
              <code className="terminal-cwd" title={cwd}>{cwd}</code>
              <span className="muted">{terminalStatusText(lifecycle)}</span>
              {activeState?.rows && activeState.cols ? <span className="muted terminal-size">{activeState.cols}×{activeState.rows}</span> : null}
            </div>
          )}
          {!showForm && activeView?.error && <p className="error-text" role="alert">{activeView.error}</p>}
          <div className="terminal-stage">
            <div className="terminal-stack" inert={showForm || !visible}>
              {rows.map(entry => {
                const key = rowKey(entry.hostId, entry.uri);
                const view = channels.get(key);
                const state = view?.state as TerminalState | undefined;
                const paneActive = key === activeKey;
                return (
                  <div className="terminal-pane" data-active={paneActive ? 'true' : 'false'} key={key}>
                    {state ? (
                      <Suspense fallback={<p className="terminal-placeholder" role="status">Загружаем эмулятор терминала…</p>}>
                        <TerminalEmulator
                          hostId={entry.hostId}
                          uri={entry.uri}
                          state={state}
                          epoch={view?.epoch}
                          active={paneActive && visible && !showForm}
                          dictationSlot={!renameTarget && !view?.error && !closingBusy.has(key)
                            && hosts.some(host => host.id === entry.hostId && host.status === 'connected' && !host.restarting)
                            ? dictationSlot : null}
                          // Resize нужен и скрытым панелям, поэтому interactive — только про ввод.
                          interactive={state.lifecycle.status === 'running' && connected}
                          onNotice={message => store.notify(message)}
                        />
                      </Suspense>
                    ) : (
                      <p className="terminal-placeholder" role="status">Открываем терминал…</p>
                    )}
                  </div>
                );
              })}
            </div>
            {showForm && (
              <form className="terminal-form terminal-form-overlay" onSubmit={event => { event.preventDefault(); void open(event.currentTarget); }}>
                <h3><Icon name="terminal" size={22} />Новый терминал</h3>
                <label>
                  Хост
                  <select value={formHostId} onChange={event => changeHost(event.target.value)} disabled={busy}>
                    {hosts.map(candidate => (
                      <option key={candidate.id} value={candidate.id} disabled={candidate.status !== 'connected'}>
                        {candidate.label}{candidate.status === 'connected' ? '' : ' (нет связи)'}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="directory-picker">
                  <label htmlFor="terminal-directory">Папка терминала на хосте</label>
                  <input
                    id="terminal-directory"
                    value={formDirectory}
                    onChange={event => setFormDirectory(event.target.value)}
                    placeholder="/Users/me/project"
                    spellCheck={false}
                    required
                    disabled={busy}
                  />
                  <div className="directory-actions">
                    <DirectoryTree hostId={formHostId} initialPath={formDirectory} disabled={!formAvailable || busy} onChoose={setFormDirectory} />
                  </div>
                </div>
                {recent.paths.length > 0 && (
                  <label>
                    Недавние папки
                    <select value={recent.paths.includes(formDirectory) ? formDirectory : ''} onChange={event => { if (event.target.value) setFormDirectory(event.target.value); }} disabled={busy}>
                      <option value="">Выберите недавнюю папку</option>
                      {recent.paths.map(path => <option key={path} value={path}>{path}</option>)}
                    </select>
                  </label>
                )}
                <p className="muted terminal-note">
                  Shell запускается на выбранном хосте без подтверждений команд и живёт до нажатия «×»
                  на строке списка. Каждое открытие создаёт новый PTY: в одной папке можно держать
                  несколько агентов.
                </p>
                {recent.error && <p className="error-text" role="alert">{recent.error}</p>}
                {error && <p className="error-text" role="alert">{error}</p>}
                <div className="row">
                  <button type="submit" className="primary" disabled={!formAvailable || busy}>
                    {busy ? 'Открываем…' : 'Открыть терминал'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      // Отмена не трогает живые панели: они остаются смонтированными под формой.
                      if (rows.length > 0) { setFormOpen(false); setError(undefined); }
                      else onClose();
                    }}
                  >Отмена</button>
                </div>
              </form>
            )}
          </div>
        </>
      )}
    </div>
  );
}
