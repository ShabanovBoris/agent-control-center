import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  childDirectoryPath, directoryName, parentDirectoryPath, sortDirectoryEntries,
} from '../../shared/directory';
import type { DirectoryListing } from '../../shared/protocol';
import { directorySourceHint, initialTreePath } from '../directory-tree';
import { describeError, store } from '../store';
import { Icon } from './Icon';

interface DirectoryTreeProps {
  hostId: string;
  initialPath: string;
  disabled: boolean;
  onChoose(path: string): void;
}

export function DirectoryTree(props: DirectoryTreeProps) {
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [props.hostId, props.initialPath]);
  return (
    <div className="directory-tree">
      <button type="button" className="directory-tree-toggle" aria-haspopup="dialog"
        disabled={props.disabled} onClick={() => setOpen(true)}>
        <Icon name="folder" size={16} />
        Дерево папок
      </button>
      {open && <DirectoryBrowser {...props} onClose={() => setOpen(false)} />}
    </div>
  );
}

type Branch = { listing: DirectoryListing } | { error: string };

function DirectoryBrowser({ hostId, initialPath, disabled, onChoose, onClose }: DirectoryTreeProps & { onClose(): void }) {
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [root, setRoot] = useState(() => initialTreePath(initialPath));
  const [selected, setSelected] = useState(root);
  const [expanded, setExpanded] = useState(() => new Set([root]));
  const [branches, setBranches] = useState(() => new Map<string, Branch>());
  const pending = useRef(new Set<string>());
  const tree = useRef<HTMLDivElement>(null);
  const pathBar = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
    tree.current?.querySelector<HTMLButtonElement>('.directory-tree-entry')?.focus();
  }, []);

  // Ответ принадлежит только своей ветке. Сворачивание и выбор соседней папки
  // не отменяют чтение и не позволяют позднему ответу сдвинуть выбор.
  useEffect(() => {
    if (disabled) return;
    for (const path of expanded) {
      if (branches.has(path) || pending.current.has(path)) continue;
      pending.current.add(path);
      void store.call<DirectoryListing>({ op: 'listDirectory', hostId, path }).then(result => {
        const listing = { ...result, entries: sortDirectoryEntries(result.entries) };
        setBranches(previous => new Map(previous).set(path, { listing }));
      }, failure => {
        const error = describeError(failure);
        setBranches(previous => new Map(previous).set(path, { error }));
      }).finally(() => pending.current.delete(path));
    }
  }, [branches, disabled, expanded, hostId]);

  useEffect(() => {
    const bar = pathBar.current;
    if (bar) bar.scrollLeft = bar.scrollWidth;
    tree.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const expand = (path: string) => {
    setExpanded(previous => new Set(previous).add(path));
  };

  const collapse = (path: string) => {
    setExpanded(previous => {
      const next = new Set(previous);
      next.delete(path);
      return next;
    });
    if (path === '/' || selected.startsWith(`${path}/`)) setSelected(path);
  };

  const select = (path: string) => {
    setSelected(path);
    if (path !== root && root.startsWith(path === '/' ? '/' : `${path}/`)) setRoot(path);
    expand(path);
  };

  const onKey = (event: KeyboardEvent<HTMLButtonElement>, path: string) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const buttons = Array.from(tree.current!.querySelectorAll<HTMLButtonElement>('.directory-tree-entry'));
    const index = buttons.indexOf(event.currentTarget);
    const parent = parentDirectoryPath(path);
    switch (event.key) {
      case 'ArrowDown': buttons[index + 1]?.focus(); break;
      case 'ArrowUp': buttons[index - 1]?.focus(); break;
      case 'Home': buttons[0]?.focus(); break;
      case 'End': buttons.at(-1)?.focus(); break;
      case 'ArrowRight':
        if (!expanded.has(path)) expand(path);
        else if (parentDirectoryPath(buttons[index + 1]?.dataset.path ?? '') === path) buttons[index + 1]?.focus();
        break;
      case 'ArrowLeft':
        if (expanded.has(path)) collapse(path);
        else buttons.find(button => button.dataset.path === parent)?.focus();
        break;
      default: return;
    }
    event.preventDefault();
  };

  const folder = (path: string, name: string): ReactNode => {
    const branch = branches.get(path);
    const opened = expanded.has(path);
    return (
      <>
        <div className="directory-tree-row">
          <button type="button" className="directory-disclosure" aria-expanded={opened} disabled={disabled}
            aria-label={`${opened ? 'Свернуть' : 'Развернуть'} папку «${name}»`} tabIndex={-1}
            onClick={() => opened ? collapse(path) : expand(path)}>
            <Icon name="down" size={16} />
          </button>
          <button type="button" className="directory-tree-entry" data-path={path} title={path} disabled={disabled}
            aria-pressed={path === selected} aria-expanded={opened} tabIndex={path === selected ? 0 : -1}
            onClick={() => select(path)} onKeyDown={event => onKey(event, path)}>
            <Icon name={opened ? 'folderOpen' : 'folder'} size={17} />
            <span>{name}</span>
          </button>
        </div>
        {opened && (
          <ul className="directory-tree-list" aria-label={name}>
            {!branch && <li className="directory-tree-status" role="status">Загрузка…</li>}
            {branch && 'error' in branch && (
              <li className="directory-tree-error">
                <span className="error-text" role="alert">{branch.error}</span>
                <button type="button" disabled={disabled} onClick={() => setBranches(previous => {
                  const next = new Map(previous);
                  next.delete(path);
                  return next;
                })}>Повторить</button>
              </li>
            )}
            {branch && 'listing' in branch && (branch.listing.entries.length === 0
              ? <li className="directory-tree-status">В папке нет элементов.</li>
              : branch.listing.entries.map(entry => (
                <li key={entry.name}>
                  {entry.type === 'directory'
                    ? folder(childDirectoryPath(path, entry.name)!, entry.name)
                    : <span className="directory-tree-file"><Icon name="file" size={16} />{entry.name}</span>}
                </li>
              )))}
          </ul>
        )}
      </>
    );
  };

  const parent = parentDirectoryPath(selected);
  const current = branches.get(selected);
  const listing = current && 'listing' in current ? current.listing : undefined;
  const segments = selected === '/' ? [''] : selected.split('/');
  return (
    <dialog ref={dialog} className="dialog directory-tree-panel" aria-labelledby={heading} onClose={onClose}>
      <header className="directory-tree-title">
        <h3 id={heading}>Выбор папки</h3>
        <button type="button" className="icon-button" aria-label="Скрыть дерево" onClick={() => dialog.current?.close()}>
          <Icon name="close" />
        </button>
      </header>
      <div className="directory-tree-head">
        <button type="button" className="icon-button" disabled={disabled || !parent}
          aria-label="Вверх" title="На уровень выше" onClick={() => { if (parent) select(parent); }}>
          <Icon name="up" size={17} />
        </button>
        <nav className="directory-tree-path" aria-label="Путь к выбранной папке" ref={pathBar}>
          {segments.map((name, index) => {
            const path = segments.slice(0, index + 1).join('/') || '/';
            return (
              <span key={path}>
                {index > 1 && '/'}
                <button type="button" title={path} disabled={disabled} aria-label={`Перейти к ${path}`}
                  aria-current={path === selected ? 'location' : undefined} onClick={() => select(path)}>
                  {name || '/'}
                </button>
              </span>
            );
          })}
        </nav>
      </div>
      <div className="directory-tree-branches" ref={tree} key={root}>
        {folder(root, directoryName(root)!)}
      </div>
      <div className="directory-tree-foot">
        <p className="directory-tree-source">{listing && directorySourceHint(listing.source)}</p>
        <button type="button" onClick={() => dialog.current?.close()}>Отмена</button>
        <button type="button" className="primary" title={selected} disabled={disabled || !listing} onClick={() => {
          dialog.current?.close();
          onChoose(selected);
        }}>Выбрать «{directoryName(selected)}»</button>
      </div>
    </dialog>
  );
}
