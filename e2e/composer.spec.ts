import { SessionStatus } from '@microsoft/agent-host-protocol';
import type { Page } from '@playwright/test';
import type { ClientMessage, HostCall } from '../shared/protocol';
import { selectionToHash } from '../shared/routing';
import { expect, test } from './support/fixtures';

// Учебный хост не публикует режимы и thinkingLevel. Здесь отвечаем на том же
// WebSocket-контракте, чтобы проверить настройки и команды без реального агента.
async function openConfiguredChat(page: Page) {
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
  const config = {
    schema: { properties: {
      mode: { type: 'string', enum: ['interactive', 'plan', 'autopilot'], sessionMutable: true },
      'codex.permissionsPreset': { type: 'string', enum: ['default', 'auto-review', 'full-access'], chatMutable: true },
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
    socket.onMessage(raw => {
      const message: ClientMessage = JSON.parse(String(raw));
      if (message.t === 'watch') snapshot(message.uri);
      if (message.t !== 'call') return;
      const { id, call } = message;
      if (call.op === 'updateSessionConfig' || call.op === 'updateChatConfig') {
        calls.push(call);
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

test('компактная панель сохраняет область настроек, модель и уровень рассуждения', async ({ page }) => {
  const { calls, hostId, sessionUri, chatUri } = await openConfiguredChat(page);
  const model = page.getByRole('combobox', { name: 'Модель' });
  const effort = page.getByRole('combobox', { name: 'Уровень reasoning' });
  await expect(model.locator('option:checked')).toHaveText('GPT-6.3-Astra · по умолчанию');
  await expect(effort.locator('option:checked')).toHaveText('Medium · по умолчанию');
  await page.getByRole('combobox', { name: 'Режим' }).selectOption('plan');
  await page.getByRole('combobox', { name: 'Разрешения' }).selectOption('full-access');
  await expect(page.locator('.composer-select[data-icon="unlock"]')).toBeVisible();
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

test('четыре настройки доступны в один ряд на телефоне и рядом с боковой панелью', async ({ page }) => {
  await openConfiguredChat(page);
  const controls = page.getByRole('group', { name: 'Параметры сообщения' });
  await expect(controls.locator('.composer-select > span')).toHaveText(['Совместно', 'Стандарт', 'GPT-6.3-Astra', 'Medium']);
  await page.getByRole('combobox', { name: 'Модель' }).selectOption('long');
  for (const width of [1280, 900, 761, 390, 320]) {
    await page.setViewportSize({ width, height: 568 });
    const bounds = await controls.evaluate(element => {
      const boxes = Array.from(element.querySelectorAll('select'), select => select.getBoundingClientRect());
      const form = element.closest('form')!;
      return {
        rows: new Set(boxes.map(box => box.top)).size,
        fits: boxes.every((box, index) => box.left >= (boxes[index - 1]?.right ?? 0) && box.right <= innerWidth),
        minSize: Math.min(...boxes.map(box => Math.min(box.width, box.height))),
        height: form.offsetHeight,
        overflow: Math.max(element.scrollWidth - element.clientWidth, document.documentElement.scrollWidth - innerWidth),
      };
    });
    expect(bounds.rows, String(width)).toBe(1);
    expect(bounds.fits, String(width)).toBe(true);
    expect(bounds.minSize, String(width)).toBeGreaterThanOrEqual(width <= 760 ? 40 : 28);
    expect(bounds.height, String(width)).toBeLessThanOrEqual(100);
    expect(bounds.overflow, String(width)).toBeLessThanOrEqual(0);
  }

  await controls.getByRole('combobox', { name: 'Режим' }).selectOption('autopilot');
  await controls.getByRole('combobox', { name: 'Уровень reasoning' }).selectOption('xhigh');
  for (const [value, label] of [['auto-review', 'Автопроверка'], ['full-access', 'Полный доступ']] as const) {
    await controls.getByRole('combobox', { name: 'Разрешения' }).selectOption(value);
    for (const caption of ['Автопилот', label, 'XHigh']) {
      const current = controls.getByText(caption, { exact: true }).filter({ visible: true });
      await expect(current).toBeInViewport();
      expect(await current.evaluate(element => element.scrollWidth - element.clientWidth), caption).toBeLessThanOrEqual(0);
    }
  }
});
