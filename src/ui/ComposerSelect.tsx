import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

interface ComposerSelectProps {
  label: string;
  icon: IconName;
  caption: string;
  shortCaption?: string;
  description?: string;
  value: string;
  disabled?: boolean;
  onChange(value: string): void;
  children: ReactNode;
}

/** Нативный select занимает всю кнопку. Длина самого длинного option не влияет на ширину панели. */
export function ComposerSelect({ label, icon, caption, shortCaption, description, value, disabled, onChange, children }: ComposerSelectProps) {
  const title = [`${label}: ${caption}`, description].filter(Boolean).join('\n');
  return (
    <label className="composer-select" data-icon={icon} title={title}>
      <Icon name={icon} size={16} />
      <span aria-hidden="true">{shortCaption ?? caption}</span>
      <Icon name="down" size={13} />
      <select aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.currentTarget.value)}>
        {children}
      </select>
    </label>
  );
}
