import type { Page } from '@playwright/test';
import { backToSessionList, createSession, ensureHostConnected } from './support/app';
import { expect, test } from './support/fixtures';

// Настоящие MediaRecorder и декодер Chromium, тестовый микрофон, без доступа к устройству.
test.use({ launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }, permissions: ['microphone'] });

async function setup(page: Page) {
  const recordings: { id: number; bytes: number; progress(status: string): void; reply(text: string): void }[] = [];
  const cancellations: number[] = [];
  const inputs: string[] = [];
  await page.routeWebSocket('**/ws', socket => {
    const server = socket.connectToServer();
    socket.onMessage(raw => {
      const { t, id, call } = JSON.parse(String(raw));
      if (t === 'cancelTranscription') {
        cancellations.push(id);
        return;
      }
      if (call?.op === 'transcribe') {
        recordings.push({
          id, bytes: Buffer.from(call.pcmBase64, 'base64').length,
          progress: status => socket.send(JSON.stringify({ t: 'transcriptionProgress', id, status })),
          reply: text => socket.send(JSON.stringify({ t: 'result', id, ok: true, data: text })),
        });
        return;
      }
      if (call?.op === 'terminalInput') inputs.push(call.data);
      server.send(raw);
    });
  });
  await page.reload();
  await ensureHostConnected(page);
  return { recordings, cancellations, inputs };
}

async function record(page: Page) {
  await page.getByRole('button', { name: 'Голосовой ввод' }).click();
  await expect(page.locator('.dictation-time')).toHaveText(/^(?!0:00 )\d:\d\d /);
  await page.getByRole('button', { name: 'Завершить диктовку' }).click();
  await expect(page.getByText('Распознаём речь…')).toBeVisible();
}

test('диктовка заменяет выделение в черновике, оставляет курсор и не отправляет сообщение', async ({ app }) => {
  const { recordings } = await setup(app);
  await createSession(app);
  const draft = app.getByRole('textbox', { name: 'Сообщение агенту' });
  await draft.fill('Проверь код!');
  await draft.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(8, 11));
  await record(app);
  await expect.poll(() => recordings.length).toBe(1);
  expect(recordings[0]!.bytes).toBeGreaterThan(16_000);
  recordings[0]!.progress('Собираем whisper-cli…');
  await expect(app.getByText('Собираем whisper-cli…')).toBeVisible();
  await expect(draft).toHaveValue('Проверь код!');
  recordings[0]!.reply('русский текст');
  await expect(draft).toHaveValue('Проверь русский текст!');
  await expect(draft).toBeFocused();
  await app.keyboard.insertText(' здесь');
  await expect(draft).toHaveValue('Проверь русский текст здесь!');
  await expect(app.locator('.message-user')).toHaveCount(0);
  await app.getByRole('button', { name: 'Отправить', exact: true }).click();
  await expect(app.locator('.message-user')).toContainText('Проверь русский текст здесь!');
});

test('отмена записи и уход к списку с телефона отбрасывают запоздалое распознавание', async ({ app }) => {
  const { recordings, cancellations } = await setup(app);
  await app.setViewportSize({ width: 360, height: 800 });
  await createSession(app);
  const mic = app.getByRole('button', { name: 'Голосовой ввод' });
  const draft = app.getByRole('textbox', { name: 'Сообщение агенту' });
  await draft.fill('Не потерять');
  await mic.click();
  await expect(app.getByText('Идёт запись')).toBeVisible();
  expect(await app.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await app.keyboard.press('Escape');
  await expect(mic).toBeEnabled();
  await record(app);
  await expect.poll(() => recordings.length).toBe(1);
  recordings[0]!.progress('Загружаем модель (1,62 ГБ) · 63%');
  await expect(app.getByText('Загружаем модель (1,62 ГБ) · 63%')).toBeVisible();
  await expect(app.getByRole('button', { name: 'Отменить диктовку' })).toBeInViewport();
  expect(await app.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await backToSessionList(app);
  await expect.poll(() => cancellations).toEqual([recordings[0]!.id]);
  recordings[0]!.progress('Запоздалая установка');
  recordings[0]!.reply('чужой текст');
  await app.setViewportSize({ width: 1000, height: 800 });
  await expect(mic).toBeEnabled();
  await expect(app.locator('.dictation-panel')).toHaveCount(0);
  await expect(draft).toHaveValue('Не потерять');
});

test('после отмены поздно выданный микрофон освобождается, при отказе сохраняется текст', async ({ app }) => {
  const { recordings } = await setup(app);
  await createSession(app);
  const track = await app.evaluateHandle(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {
      window.addEventListener('grant-test-mic', () => resolve(stream), { once: true });
    });
    return stream.getAudioTracks()[0]!;
  });
  const mic = app.getByRole('button', { name: 'Голосовой ввод' });
  const draft = app.getByRole('textbox', { name: 'Сообщение агенту' });
  await draft.fill('Черновик');
  await mic.click();
  await app.getByRole('button', { name: 'Отменить диктовку' }).click();
  await app.evaluate(() => {
    window.dispatchEvent(new Event('grant-test-mic'));
    navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
  });
  await expect.poll(() => track.evaluate(value => value.readyState)).toBe('ended');
  await mic.click();
  await expect(app.getByText(/Разрешите доступ к микрофону/)).toBeVisible();
  await expect(mic).toBeEnabled();
  await expect(draft).toHaveValue('Черновик');
  expect(recordings).toHaveLength(0);
});

async function newTerminal(app: Page) {
  await expect(app.locator('.terminal-form, .terminal-new').first()).toBeVisible();
  if (await app.getByRole('button', { name: 'Новый терминал' }).isVisible()) {
    await app.getByRole('button', { name: 'Новый терминал' }).click();
  }
  await app.getByRole('button', { name: 'Открыть терминал' }).click();
  await expect(app.getByRole('button', { name: 'Голосовой ввод' })).toBeVisible();
}

test('терминал даёт проверить диктовку и вставляет только после подтверждения без Enter', async ({ app }) => {
  const { recordings, inputs } = await setup(app);
  await app.setViewportSize({ width: 390, height: 844 });
  await app.getByRole('button', { name: 'Терминал', exact: true }).click();
  await newTerminal(app);
  await record(app);
  await expect.poll(() => recordings.length).toBe(1);
  recordings[0]!.reply('echo привет\r\nмир');
  const preview = app.getByRole('textbox', { name: 'Текст для терминала' });
  await expect(preview).toHaveValue('echo привет мир');
  expect(inputs).toEqual([]);
  expect(await app.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await preview.fill('echo проверка\nправки');
  await app.getByRole('button', { name: 'Вставить', exact: true }).click();
  await expect.poll(() => inputs).toEqual(['echo проверка правки']);
  const pane = app.locator('.terminal-pane[data-active="true"]');
  await expect(pane.locator('.xterm-helper-textarea')).toBeFocused();
  await app.keyboard.press('Enter');
  await expect(pane).toContainText('проверка правки');
  await app.getByRole('button', { name: 'К списку сессий' }).click();
  await app.locator('.terminal-row[aria-current="true"] ~ .terminal-row-close').click();
});

test('возврат к списку с телефона отменяет диктовку в скрытом терминале', async ({ app }) => {
  const { recordings, inputs, cancellations } = await setup(app);
  await app.setViewportSize({ width: 390, height: 844 });
  await app.getByRole('button', { name: 'Терминал', exact: true }).click();
  await newTerminal(app);
  await record(app);
  await expect.poll(() => recordings.length).toBe(1);
  await backToSessionList(app);
  await expect.poll(() => cancellations).toEqual([recordings[0]!.id]);
  recordings[0]!.reply('echo старый');
  await app.getByRole('button', { name: 'К терминалу' }).click();
  await expect(app.getByRole('button', { name: 'Голосовой ввод' })).toBeEnabled();
  await expect(app.locator('.dictation-panel')).toHaveCount(0);
  expect(inputs).toEqual([]);
  await backToSessionList(app);
  await app.locator('.terminal-row[aria-current="true"] ~ .terminal-row-close').click();
});

test('переключение между двумя открытыми PTY отменяет распознавание для старого терминала', async ({ app }) => {
  const { recordings, inputs, cancellations } = await setup(app);
  await app.getByRole('button', { name: 'Терминал', exact: true }).click();
  await newTerminal(app);
  await newTerminal(app);
  await record(app);
  await expect.poll(() => recordings.length).toBe(1);
  await app.locator('.terminal-row:not([aria-current])').first().click();
  await expect.poll(() => cancellations).toEqual([recordings[0]!.id]);
  recordings[0]!.reply('echo старый');
  await expect(app.getByRole('button', { name: 'Голосовой ввод' })).toBeEnabled();
  await expect(app.locator('.dictation-panel')).toHaveCount(0);
  expect(inputs).toEqual([]);
  await app.locator('.terminal-row-close').last().click();
  await app.locator('.terminal-row-close').first().click();
});
