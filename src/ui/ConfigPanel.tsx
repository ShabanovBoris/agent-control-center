import { useId, useRef, type KeyboardEvent } from 'react';
import type { ChatConfigState, SessionConfigState } from '@microsoft/agent-host-protocol';
import { Icon, type IconName } from './Icon';

type ModeOption = { label: string; icon: IconName; description: string };

const FIELDS: readonly { key: string; label: string; options: Readonly<Record<string, ModeOption>> }[] = [
  { key: 'mode', label: 'Режим', options: {
    interactive: { label: 'Совместная работа', icon: 'chat', description: 'Агент уточняет детали у вас по ходу работы.' },
    plan: { label: 'Планирование', icon: 'plan', description: 'Сначала агент предлагает план изменений.' },
    autopilot: { label: 'Автопилот', icon: 'autopilot', description: 'Агент сам выбирает следующие шаги в рамках разрешений.' },
  } },
  { key: 'permissionMode', label: 'Режим', options: {
    default: { label: 'По умолчанию', icon: 'shield', description: 'Агент просит подтвердить отдельные действия.' },
    acceptEdits: { label: 'Принимать правки', icon: 'edit', description: 'Агент может редактировать файлы без отдельного подтверждения.' },
    plan: { label: 'Планирование', icon: 'plan', description: 'Агент готовит план и не приступает к его выполнению.' },
    auto: { label: 'Автоматический', icon: 'review', description: 'Модель решает, какие действия разрешить.' },
    bypassPermissions: { label: 'Без подтверждений', icon: 'unlock', description: 'Агент может выполнять команды и менять файлы без вашего подтверждения.' },
  } },
  { key: 'codex.permissionsPreset', label: 'Разрешения', options: {
    default: { label: 'По умолчанию', icon: 'shield', description: 'Хост определяет, когда нужно ваше подтверждение.' },
    'auto-review': { label: 'Автопроверка', icon: 'review', description: 'Система автоматически проверяет запросы разрешений.' },
    'full-access': { label: 'Полный доступ', icon: 'unlock', description: 'Агент может выполнять команды и менять файлы за пределами рабочей папки.' },
  } },
];

interface ConfigPanelProps {
  sessionConfig: SessionConfigState | undefined;
  chatConfig: ChatConfigState | undefined;
  isDefaultChat: boolean;
  supportsChatConfig: boolean;
  disabled: boolean;
  pending: boolean;
  onChange(scope: 'chat' | 'session', key: string, value: string): void;
}

export function modeFields({ sessionConfig, chatConfig, isDefaultChat, supportsChatConfig }: Pick<ConfigPanelProps, 'sessionConfig' | 'chatConfig' | 'isDefaultChat' | 'supportsChatConfig'>) {
  const schema = chatConfig?.schema ?? sessionConfig?.schema;
  const fields = FIELDS.flatMap(({ key, label, options: presets }) => {
    const property = schema?.properties[key];
    if (property?.type !== 'string') return [];

    const options = property.enum?.flatMap((value, index) => {
      if (typeof value !== 'string') return [];
      const preset = Object.hasOwn(presets, value) ? presets[value] : undefined;
      return [{
        value,
        label: preset?.label ?? property.enumLabels?.[index] ?? value,
        icon: preset?.icon ?? 'settings',
        description: property.enumDescriptions?.[index]?.trim() || preset?.description,
      }];
    }) ?? [];
    if (!options.length) return [];

    const chatValue = property.chatMutable ? chatConfig?.values[key] : undefined;
    const usesSession = !chatConfig?.schema && (!property.chatMutable || isDefaultChat);
    const value = chatValue ?? (usesSession ? sessionConfig?.values[key] : undefined) ?? property.default;
    const current = options.find(option => option.value === value);
    const scope: 'chat' | 'session' = property.chatMutable && supportsChatConfig ? 'chat' : 'session';
    const mutable = !property.readOnly && (scope === 'chat' || (usesSession && property.sessionMutable && chatValue === undefined));

    return [{ key, label, options, scope, mutable, current, value, description: property.description }];
  });
  return fields;
}

export function ConfigPanel({ disabled, pending, onChange, fields }: Pick<ConfigPanelProps, 'disabled' | 'pending' | 'onChange'> & { fields: ReturnType<typeof modeFields> }) {
  if (!fields.length) return null;
  return (
    <div className="composer-modes">
      {fields.map(field => (
        <ModePicker
          key={field.key}
          field={field}
          disabled={disabled || !field.mutable}
          pending={pending}
          onChange={next => onChange(field.scope, field.key, next)}
        />
      ))}
    </div>
  );
}

function ModePicker({ field, disabled, pending, onChange }: {
  field: ReturnType<typeof modeFields>[number];
  disabled: boolean;
  pending: boolean;
  onChange(value: string): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const { current, value, label, description, options } = field;
  const name = current?.label ?? (typeof value === 'string' ? value : 'Не указан');
  const title = `${label}: ${name}`;
  const icon = current?.icon ?? 'settings';

  const open = () => {
    const picker = dialog.current;
    // Пока хост отвечает, aria-disabled сохраняет фокус на кнопке после закрытия диалога.
    if (!picker || pending) return;
    picker.showModal();
    picker.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
  };

  // Перемещение фокуса не должно менять разрешения до явного выбора.
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
    const index = buttons.findIndex(button => button === event.target);
    if (index < 0) return;
    event.preventDefault();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    buttons[(index + step + buttons.length) % buttons.length]?.focus();
  };

  return (
    <>
      <button
        type="button"
        className="icon-button mode-trigger"
        data-icon={icon}
        aria-label={title}
        aria-haspopup="dialog"
        aria-disabled={pending || undefined}
        title={[title, current?.description ?? description].filter(Boolean).join('\n')}
        disabled={disabled}
        onClick={open}
      >
        <Icon name={icon} />
      </button>
      <dialog ref={dialog} className="dialog mode-picker" aria-labelledby={heading} onClick={event => {
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}>
        <header>
          <strong id={heading}>{label}</strong>
          <button type="button" className="icon-button" aria-label="Закрыть" onClick={() => dialog.current?.close()}>
            <Icon name="close" />
          </button>
        </header>
        <div className="mode-options" onKeyDown={moveFocus}>
          {description && <p className="muted">{description}</p>}
          {!current && <p className="muted">{title}</p>}
          {options.map((option, index) => {
            const selected = current?.value === option.value;
            const descriptionId = `${heading}-description-${index}`;
            return (
              <button
                type="button"
                key={option.value}
                data-icon={option.icon}
                aria-pressed={selected}
                aria-label={option.label}
                aria-describedby={option.description ? descriptionId : undefined}
                disabled={disabled || pending}
                onClick={() => {
                  dialog.current?.close();
                  if (!selected) onChange(option.value);
                }}
              >
                <Icon name={option.icon} />
                <span>
                  <strong>{option.label}</strong>
                  {option.description && <small id={descriptionId}>{option.description}</small>}
                </span>
                {selected && <Icon name="check" />}
              </button>
            );
          })}
        </div>
      </dialog>
    </>
  );
}
