import { SessionStatus, type SessionConfigState } from '@microsoft/agent-host-protocol';
import type { Page } from '@playwright/test';
import type { ClientMessage, HostCall } from '../shared/protocol';
import { selectionToHash } from '../shared/routing';
import { expect, test } from './support/fixtures';

// Учебный хост не публикует режимы и thinkingLevel. Здесь отвечаем на том же
// WebSocket-контракте, чтобы проверить настройки и команды без реального агента.
async function openConfiguredChat(page: Page, options: { config?: SessionConfigState; configReady?: Promise<void> } = {}) {
  const hostId = 'test';
  const sessionUri = 'ahp-session:/one';
  const chatUri = 'ahp-chat:/one';
  const configSchema = { properties: {
    thinkingLevel: { type: 'string', enum: ['medium', 'high', 'xhigh'], enumLabels: ['Medium', 'High', 'Extra High'], default: 'medium' },
  } };
  const agent = {
    provider: 'codex', displayName: 'Codex', defaultModelId: 'auto',
    models: [
      { id: 'auto', name: 'GPT-6.3-Astra', configSchema },
      { id: 'long', name: 'Модель с очень длинным названием для проверки ширины панели', configSchema },
      { id: 'basic', name: 'Lite' },
    ],
  };
  const host = { id: hostId, label: 'Тест', status: 'connected', agents: [agent], protocolVersion: '1.1.0' };
  const config: SessionConfigState = options.config ?? {
    schema: { type: 'object', properties: {
      mode: {
        type: 'string', title: 'Режим', enum: ['interactive', 'plan', 'autopilot'], sessionMutable: true,
        enumDescriptions: ['Задавайте вопросы и обсуждайте изменения с агентом.'],
      },
      'codex.permissionsPreset': { type: 'string', title: 'Разрешения', enum: ['default', 'auto-review', 'full-access'], chatMutable: true },
    } },
    values: { mode: 'interactive', 'codex.permissionsPreset': 'default' },
  };
  const chat = { resource: chatUri, status: SessionStatus.Idle, title: 'Чат', turns: [] };
  const session = { provider: agent.provider, title: 'Сессия', defaultChat: chatUri, chats: [chat], status: SessionStatus.Idle, config };
  const calls: HostCall[] = [];
  await page.routeWebSocket('**/ws', socket => {
    const snapshot = (uri: string) => socket.send(JSON.stringify({
      t: 'snapshot', hostId, uri, state: uri === sessionUri ? session : chat,
    }));
    socket.send(JSON.stringify({ t: 'overview', overview: { hosts: [host], sessions: [] } }));
    socket.onMessage(async raw => {
      const message: ClientMessage = JSON.parse(String(raw));
      if (message.t === 'watch') snapshot(message.uri);
      if (message.t !== 'call') return;
      const { id, call } = message;
      if (call.op === 'updateSessionConfig' || call.op === 'updateChatConfig') {
        calls.push(call);
        if (options.configReady) await options.configReady;
        Object.assign(config.values, call.config);
        snapshot(sessionUri);
      }
      if (call.op === 'sendMessage') calls.push(call);
      socket.send(JSON.stringify({ t: 'result', id, ok: true }));
    });
  });
  await page.goto('/' + selectionToHash({ hostId, sessionUri }));
  await expect(page.getByRole('group', { name: 'Параметры сообщения' })).toBeVisible();
  return { calls, hostId, sessionUri, chatUri };
}

async function chooseSetting(page: Page, setting: 'Режим' | 'Разрешения', option: string) {
  const trigger = page.getByRole('button', { name: new RegExp(`^${setting}:`) });
  await trigger.click();
  const picker = page.getByRole('dialog', { name: setting, exact: true });
  await picker.getByRole('button', { name: option, exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(trigger).toHaveAccessibleName(`${setting}: ${option}`);
}

test('компактная панель сохраняет область настроек, модель и уровень рассуждения', async ({ page }) => {
  const { calls, hostId, sessionUri, chatUri } = await openConfiguredChat(page);
  const model = page.getByRole('combobox', { name: 'Модель' });
  const effort = page.getByRole('combobox', { name: 'Уровень reasoning' });
  await expect(model.locator('option:checked')).toHaveText('GPT-6.3-Astra · по умолчанию');
  await expect(effort.locator('option:checked')).toHaveText('Medium · по умолчанию');
  await chooseSetting(page, 'Режим', 'Планирование');
  await chooseSetting(page, 'Разрешения', 'Полный доступ');
  await expect(page.locator('.mode-trigger[data-icon="unlock"]')).toBeVisible();
  await effort.selectOption('high');
  await model.selectOption('basic');
  await expect(effort).toHaveCount(0);
  await model.selectOption('long');
  await expect(effort).toHaveValue('');
  await effort.selectOption('xhigh');
  await expect(effort.locator('option:checked')).toHaveText('Extra High');
  await expect(page.getByText('XHigh', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Сообщение агенту' }).fill('Проверь проект');
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
  await expect.poll(() => calls).toEqual([
    { op: 'updateSessionConfig', hostId, sessionUri, config: { mode: 'plan' }, waitForHost: true },
    { op: 'updateChatConfig', hostId, chatUri, config: { 'codex.permissionsPreset': 'full-access' }, waitForHost: true },
    { op: 'sendMessage', hostId, chatUri, text: 'Проверь проект', modelId: 'long', modelConfig: { thinkingLevel: 'xhigh' }, waitForHost: true },
  ]);
});

test('выбор режима показывает описание от хоста и меняет настройку только после подтверждения', async ({ page, browserName }) => {
  let confirm!: () => void;
  const configReady = new Promise<void>(resolve => { confirm = resolve; });
  const { calls } = await openConfiguredChat(page, { configReady });
  const trigger = page.getByRole('button', { name: 'Режим: Совместная работа' });
  const picker = page.getByRole('dialog', { name: 'Режим' });
  await trigger.press('Enter');
  const current = picker.getByRole('button', { name: 'Совместная работа', pressed: true });
  await expect(current).toBeFocused();
  await expect(current).toHaveAccessibleDescription('Задавайте вопросы и обсуждайте изменения с агентом.');
  await expect(picker.getByText('Задавайте вопросы и обсуждайте изменения с агентом.')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  const plan = picker.getByRole('button', { name: 'Планирование', pressed: false });
  await expect(plan).toBeFocused();
  await expect(plan).toHaveAccessibleDescription(/предлагает план/);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await chooseSetting(page, 'Режим', 'Совместная работа');
  expect(calls).toEqual([]);
  await trigger.press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(trigger).toBeDisabled();
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(picker).toBeHidden();
  confirm();
  const updated = page.getByRole('button', { name: 'Режим: Планирование' });
  await expect(updated).toBeEnabled();
  await expect(updated).toBeFocused();
  // В WebKit на macOS обход обычных кнопок с клавиатуры включается через Option+Tab.
  await page.keyboard.press(browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab');
  await expect(page.getByRole('button', { name: 'Разрешения: По умолчанию' })).toBeFocused();
  expect(calls).toHaveLength(1);
});

test('четыре настройки доступны в один ряд на телефоне и рядом с боковой панелью', async ({ page }) => {
  await openConfiguredChat(page);
  const controls = page.getByRole('group', { name: 'Параметры сообщения' });
  await expect(controls.locator('.mode-trigger')).toHaveText(['', '']);
  await expect(controls.locator('.mode-trigger > svg')).toHaveCount(2);
  await expect(controls.locator('.composer-select > span')).toHaveText(['GPT-6.3-Astra', 'Medium']);
  await page.getByRole('combobox', { name: 'Модель' }).selectOption('long');
  for (const width of [1280, 900, 761, 390, 320]) {
    await page.setViewportSize({ width, height: 568 });
    const bounds = await controls.evaluate(element => {
      const boxes = Array.from(element.querySelectorAll('.mode-trigger, select'), control => control.getBoundingClientRect());
      const form = element.closest('form')!;
      return {
        count: boxes.length,
        rows: new Set(boxes.map(box => box.top + box.height / 2)).size,
        fits: boxes.every((box, index) => box.left >= (boxes[index - 1]?.right ?? 0) && box.right <= innerWidth),
        minSize: Math.min(...boxes.map(box => Math.min(box.width, box.height))),
        height: form.offsetHeight,
        overflow: Math.max(element.scrollWidth - element.clientWidth, document.documentElement.scrollWidth - innerWidth),
      };
    });
    expect(bounds.count, String(width)).toBe(4);
    expect(bounds.rows, String(width)).toBe(1);
    expect(bounds.fits, String(width)).toBe(true);
    expect(bounds.minSize, String(width)).toBeGreaterThanOrEqual(width <= 760 ? 40 : 28);
    expect(bounds.height, String(width)).toBeLessThanOrEqual(100);
    expect(bounds.overflow, String(width)).toBeLessThanOrEqual(0);
  }

  const model = controls.getByRole('combobox', { name: 'Модель' });
  const initialBounds = await model.boundingBox();
  await chooseSetting(page, 'Режим', 'Автопилот');
  await controls.getByRole('combobox', { name: 'Уровень reasoning' }).selectOption('xhigh');
  for (const label of ['Автопроверка', 'Полный доступ']) {
    await chooseSetting(page, 'Разрешения', label);
    await expect(controls.getByRole('button', { name: `Разрешения: ${label}` })).toBeInViewport();
    expect((await model.boundingBox())?.x).toBe(initialBounds?.x);
  }
  const effort = controls.getByText('XHigh', { exact: true });
  await expect(effort).toBeInViewport();
  expect(await effort.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
});

test('длинный список режимов остаётся в окне, показывает варианты хоста и учитывает readOnly', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 390 });
  const config: SessionConfigState = {
    schema: { type: 'object', properties: {
      permissionMode: {
        type: 'string', title: 'Режим', sessionMutable: true,
        enum: ['custom', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
        enumLabels: ['Режим хоста'], enumDescriptions: ['Правила рабочего пространства.'],
      },
      'codex.permissionsPreset': { type: 'string', title: 'Разрешения', enum: ['default'], sessionMutable: true, readOnly: true },
    } },
    values: { permissionMode: 'custom', 'codex.permissionsPreset': 'default' },
  };
  const { calls } = await openConfiguredChat(page, { config });
  await expect(page.getByRole('button', { name: 'Разрешения: По умолчанию' })).toBeDisabled();
  await page.getByRole('button', { name: 'Режим: Режим хоста' }).click();
  const picker = page.getByRole('dialog', { name: 'Режим' });
  await expect(picker).toBeInViewport({ ratio: 1 });
  await expect(picker.getByRole('button', { name: 'Режим хоста', pressed: true })).toHaveAccessibleDescription('Правила рабочего пространства.');
  await page.keyboard.press('ArrowUp');
  const last = picker.getByRole('button', { name: 'Без подтверждений' });
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport();
  const close = picker.getByRole('button', { name: 'Закрыть' });
  await expect(close).toBeInViewport({ ratio: 1 });
  await close.click();
  expect(calls).toEqual([]);
});

test.describe('на телефоне', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 568 } });

  test('разрешения открываются снизу, касание фона сохраняет черновик и текущий выбор', async ({ page }) => {
    const { calls } = await openConfiguredChat(page);
    const draft = page.getByRole('textbox', { name: 'Сообщение агенту' });
    await draft.fill('Черновик');
    const trigger = page.getByRole('button', { name: 'Разрешения: По умолчанию' });
    await trigger.tap();
    const picker = page.getByRole('dialog', { name: 'Разрешения' });
    await expect(picker).toBeInViewport({ ratio: 1 });
    expect(await picker.evaluate(el => innerHeight - el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(12);
    const full = picker.getByRole('button', { name: 'Полный доступ', pressed: false });
    await expect(full).toBeInViewport({ ratio: 1 });
    await expect(full).toHaveAccessibleDescription(/за пределами рабочей папки/);
    await page.touchscreen.tap(22, 24);
    await expect(picker).toBeHidden();
    await expect(draft).toHaveValue('Черновик');
    expect(calls).toEqual([]);
    await trigger.tap();
    await full.tap();
    await expect(page.getByRole('button', { name: 'Разрешения: Полный доступ' })).toBeVisible();
    expect(calls).toHaveLength(1);
  });
});
