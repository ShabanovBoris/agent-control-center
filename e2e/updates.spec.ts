import type { Page, WebSocketRoute } from '@playwright/test';
import type { ClientMessage, ServerMessage, UpdateCheck, UpdateProgress } from '../shared/protocol';
import { expect, test } from './support/fixtures';

const preview: UpdateCheck = {
  changes: [
    { name: 'Codex · Основной хост', hostId: 'local', current: '1.0.0', available: '1.2.0' },
    { name: 'Codex · WBLLM', hostId: 'wbllm', current: null, available: '1.2.0' },
  ],
};

// Даже при ошибке теста команды установки не должны попасть на реальный хост.
async function openUpdates(page: Page) {
  const calls: { socket: WebSocketRoute; id: number; op: string }[] = [];
  await page.routeWebSocket('**/ws', socket => {
    socket.onMessage(raw => {
      const message: ClientMessage = JSON.parse(String(raw));
      if (message.t === 'call') calls.push({ socket, id: message.id, op: message.call.op });
    });
  });
  await page.goto('/');
  const open = page.getByRole('button', { name: 'Обновления', exact: true });
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Обновления' });
  const apply = dialog.getByRole('button', { name: 'Обновить и перезапустить' });
  const retry = dialog.getByRole('button', { name: 'Проверить снова' });
  async function request(index: number, op: 'checkUpdates' | 'applyUpdates' | 'health') {
    await expect.poll(() => calls[index]?.op).toBe(op);
    const { socket, id } = calls[index]!;
    const send = (message: ServerMessage) => socket.send(JSON.stringify(message));
    return {
      progress: (progress: UpdateProgress) => send({ t: 'updateProgress', id, progress }),
      reply: (data: unknown) => send({ t: 'result', id, ok: true, data }),
      fail: (message: string) => send({ t: 'result', id, ok: false, error: { message } }),
      disconnect: () => socket.close(),
    };
  }
  return { open, dialog, apply, retry, request, calls };
}

test('backend без локальных хостов объясняет, почему проверка недоступна', async ({ app }) => {
  await app.getByRole('button', { name: 'Обновления', exact: true }).click();
  const dialog = app.getByRole('dialog', { name: 'Обновления' });
  await expect(dialog.getByRole('alert')).toContainText('подключите локальный Agent Host');
  await expect(dialog.getByRole('button', { name: 'Обновить и перезапустить' })).toHaveCount(0);
});

test('повторное открытие сохраняет проверку, а установка показывает версии и ход работы на телефоне', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const { open, dialog, apply, request, calls } = await openUpdates(page);
  const check = await request(0, 'checkUpdates');
  check.progress({ completed: 3, total: 5, status: 'Проверяем версии…\nCodex' });
  const bar = dialog.getByRole('progressbar');
  await expect(bar).toHaveAttribute('value', '3');
  await page.keyboard.press('Escape');
  await open.click();
  await expect(dialog).toContainText('Выполнено 3 из 5');
  check.reply(preview);
  await expect(dialog).toContainText('без SDK → 1.2.0');
  await apply.click();
  const install = await request(1, 'applyUpdates');
  install.progress({ completed: 1, total: 4, status: 'Загружаем Codex 1.2.0…' });
  await expect(dialog.getByRole('status')).toContainText('Загружаем Codex');
  await expect(dialog).toContainText('1.0.0 → 1.2.0');
  await expect(bar).toHaveAttribute('max', '4');
  await expect(bar).toHaveAttribute('value', '1');
  await expect(dialog.getByRole('timer')).toHaveText(/Прошло (?!0:00)\d+:\d{2}/);
  await expect(dialog.getByRole('button', { name: 'Закрыть' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  install.progress({ completed: 3, total: 4, status: 'Перезапускаем «WBLLM» и ждём подключения…', verifiedHosts: ['local'] });
  await expect(dialog).toContainText('Выполнено 3 из 4');
  await expect(dialog.getByRole('status')).toContainText('WBLLM');
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  install.reply({ restartBackend: false });
  await expect(dialog.getByRole('status')).toHaveText('Обновление завершено.');
  await expect(dialog.getByRole('img', { name: 'Версия проверена' })).toHaveCount(2);
  await expect(dialog.getByRole('button', { name: 'Закрыть' })).toBeEnabled();
  expect(calls.map(call => call.op)).toEqual(['checkUpdates', 'applyUpdates']);
});

test('при ошибке второго хоста галочка остаётся только у проверенной версии первого хоста', async ({ page }) => {
  const { dialog, apply, request } = await openUpdates(page);
  (await request(0, 'checkUpdates')).reply(preview);
  await apply.click();
  const install = await request(1, 'applyUpdates');
  install.progress({ completed: 3, total: 4, status: 'Проверяем версии на хосте «WBLLM»…', verifiedHosts: ['local'] });
  const verified = dialog.getByRole('listitem').filter({ has: page.getByRole('img', { name: 'Версия проверена' }) });
  await expect(verified).toHaveCount(1);
  install.fail('На WBLLM осталась прежняя версия Codex.');
  await expect(dialog.getByRole('alert')).toContainText('WBLLM');
  await expect(verified).toContainText('Основной хост');
  await expect(dialog.getByRole('progressbar')).toHaveCount(0);
});

test('обрыв соединения отменяет старый план и не повторяет установку с неизвестным результатом', async ({ page }) => {
  const { dialog, apply, retry, request, calls } = await openUpdates(page);
  const check = await request(0, 'checkUpdates');
  check.reply(preview);
  await expect(apply).toBeEnabled();
  await check.disconnect();
  await expect(dialog.getByRole('alert')).toContainText('Проверьте версии заново');
  await expect(apply).toHaveCount(0);
  await retry.click();
  (await request(1, 'checkUpdates')).reply(preview);
  await apply.click();
  await (await request(2, 'applyUpdates')).disconnect();
  await expect(dialog.getByRole('alert')).toContainText('Обновление могло продолжиться');
  await expect(retry).toBeEnabled();
  expect(calls.map(call => call.op)).toEqual(['checkUpdates', 'checkUpdates', 'applyUpdates']);
});

test('блокировка, ошибка и повторная проверка без обновлений не оставляют кнопки установки', async ({ page }) => {
  const { dialog, apply, retry, request } = await openUpdates(page);
  (await request(0, 'checkUpdates')).reply({ ...preview, restartBlocked: 'Завершите активные задачи.' });
  await expect(dialog).toContainText('Завершите активные задачи.');
  await expect(apply).toHaveCount(0);
  await retry.click();
  (await request(1, 'checkUpdates')).reply(preview);
  await apply.click();
  (await request(2, 'applyUpdates')).fail('Не удалось установить Codex.');
  await expect(dialog.getByRole('alert')).toHaveText('Не удалось установить Codex.');
  await expect(apply).toHaveCount(0);
  await retry.click();
  (await request(3, 'checkUpdates')).reply({ changes: [] });
  await expect(dialog.getByRole('status')).toHaveText('Всё актуально.');
  await expect(dialog).not.toContainText('Codex');
  await expect(apply).toHaveCount(0);
});

for (const version of ['2.0.0', '1.0.0']) {
  test(`после перезапуска backend результат зависит от версии запущенного клиента AHP (${version})`, async ({ page }) => {
    const { dialog, apply, retry, request } = await openUpdates(page);
    (await request(0, 'checkUpdates')).reply({ changes: [{ name: 'Клиент AHP', current: '1.0.0', available: '2.0.0' }] });
    await apply.click();
    const install = await request(1, 'applyUpdates');
    install.reply({ restartBackend: true, ahpVersion: '2.0.0' });
    await expect(dialog.getByRole('status')).toContainText('Перезапускаем backend');
    await install.disconnect();
    await expect(dialog.getByRole('status')).toContainText('Ждём подключения');
    const health = await request(2, 'health');
    await expect(dialog.getByRole('status')).toContainText('Проверяем версию клиента AHP');
    health.reply({ backend: { ahpVersion: version } });
    if (version === '2.0.0') {
      await expect(dialog.getByRole('status')).toHaveText('Обновление завершено.');
    } else {
      await expect(dialog.getByRole('alert')).toContainText('1.0.0 вместо 2.0.0');
      await expect(retry).toBeEnabled();
    }
  });
}
