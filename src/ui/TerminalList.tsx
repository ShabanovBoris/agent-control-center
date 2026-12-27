import { useEffect, useRef } from 'react';
import type { TerminalState } from '../../shared/protocol';
import { terminalStatusText } from '../terminal-session';
import { Icon } from './Icon';

export interface TerminalListEntry {
  key: string;
  hostId: string;
  uri: string;
  title: string;
  hostLabel: string;
  /** Последняя известная папка. В сводке хоста нет cwd. */
  cwd?: string;
  lifecycle?: TerminalState['lifecycle'];
}

export function TerminalStatusDot({ lifecycle }: { lifecycle?: TerminalState['lifecycle'] }) {
  let color = 'dot';
  if (!lifecycle) color += ' dot-connecting';
  else if (lifecycle.status === 'running') color += ' dot-connected';
  else if (lifecycle.exitCode) color += ' dot-failed';
  return <span className={color} title={terminalStatusText(lifecycle)} aria-hidden />;
}

export function TerminalList({ items, activeKey, onSelect, onClose, onRename, closeInFlight }: {
  items: readonly TerminalListEntry[];
  activeKey: string | undefined;
  onSelect(hostId: string, uri: string): void;
  onClose(hostId: string, uri: string): void;
  onRename(hostId: string, uri: string): void;
  /** Строки с запросом `disposeTerminal` в полёте: их действия недоступны до ответа. */
  closeInFlight: ReadonlySet<string>;
}) {
  const current = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    current.current?.scrollIntoView({ block: 'nearest' });
  }, [activeKey]);

  return (
    <section className="terminal-group" aria-label="Открытые терминалы">
      <h2>Терминалы <span>{items.length}</span></h2>
      <ul className="terminal-list">
        {items.map(item => (
          <li key={item.key}>
            <button
              type="button"
              className="terminal-row"
              ref={item.key === activeKey ? current : undefined}
              aria-current={item.key === activeKey ? 'true' : undefined}
              disabled={closeInFlight.has(item.key)}
              onClick={() => onSelect(item.hostId, item.uri)}
            >
              <span className="terminal-row-heading">
                <Icon name="terminal" size={16} />
                <span className="terminal-row-title" title={item.title}>{item.title}</span>
              </span>
              <span className="terminal-row-meta">
                <TerminalStatusDot lifecycle={item.lifecycle} />
                <span className="terminal-row-host" title={item.hostLabel}>{item.hostLabel}</span>
                {item.cwd && <code className="terminal-row-cwd" title={item.cwd}><bdi>{item.cwd}</bdi></code>}
                {item.lifecycle?.status !== 'exited' && <span className="visually-hidden">{terminalStatusText(item.lifecycle)}</span>}
              </span>
              {item.lifecycle?.status === 'exited' && (
                <span className="terminal-row-status">{terminalStatusText(item.lifecycle)}</span>
              )}
            </button>
            <button
              type="button"
              className="terminal-row-rename"
              aria-label={`Переименовать терминал «${item.title}»`}
              title="Переименовать"
              disabled={closeInFlight.has(item.key)}
              onClick={() => onRename(item.hostId, item.uri)}
            ><Icon name="edit" size={16} /></button>
            <button
              type="button"
              className="terminal-row-close"
              aria-label={`Закрыть терминал «${item.title}»`}
              title={item.lifecycle?.status === 'exited' ? 'Убрать завершённый терминал' : 'Завершить терминал'}
              disabled={closeInFlight.has(item.key)}
              onClick={() => onClose(item.hostId, item.uri)}
            ><Icon name="close" /></button>
          </li>
        ))}
      </ul>
    </section>
  );
}
