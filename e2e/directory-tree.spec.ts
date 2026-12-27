import type { ClientMessage } from '../shared/protocol';
import { ensureHostConnected } from './support/app';
import { expect, test } from './support/fixtures';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test('дерево папок на телефоне: навигация, выбор и createSession', async ({ app }) => {
  await app.getByRole('button', { name: 'Новая сессия' }).click();
  await expect(app.getByRole('heading', { name: 'Новая сессия' })).toBeVisible();
  const field = app.getByRole('textbox', { name: 'Рабочая папка на хосте' });
  await expect(field).toHaveValue('/mock/workspace');

  await app.getByRole('button', { name: 'Дерево папок' }).click();
  await expect(app.getByRole('dialog', { name: 'Выбор папки' })).toBeVisible();
  await expect(app.locator('.directory-tree-path')).toHaveText('/mock/workspace');
  // На телефоне дерево занимает почти всю ширину, строки остаются удобными для касания.
  const widths = await app.evaluate(() => ({
    panel: document.querySelector('.directory-tree-panel')?.getBoundingClientRect().width ?? 0,
    form: document.querySelector('.new-session')?.getBoundingClientRect().width ?? 0,
  }));
  expect(widths.panel).toBeGreaterThan(widths.form * 0.8);
  const rowHeight = (await app.getByRole('button', { name: 'src', exact: true }).boundingBox())?.height ?? 0;
  expect(rowHeight).toBeGreaterThanOrEqual(44);
  // Каталоги раньше файлов; файл — не кнопка и не открывается.
  const rows = app.locator('.directory-tree-list > li');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('docs');
  await expect(rows.nth(1)).toContainText('src');
  await expect(rows.nth(2)).toContainText('README.md');
  await expect(rows.nth(2).locator('button')).toHaveCount(0);

  await app.getByRole('button', { name: 'src', exact: true }).click();
  await expect(app.locator('.directory-tree-path')).toHaveText('/mock/workspace/src');
  await app.getByRole('button', { name: 'components', exact: true }).click();
  await expect(app.locator('.directory-tree-path')).toHaveText('/mock/workspace/src/components');
  await expect(app.getByText('В папке нет элементов.')).toBeVisible();

  await app.getByRole('button', { name: 'Вверх' }).click();
  await expect(app.locator('.directory-tree-path')).toHaveText('/mock/workspace/src');
  await app.getByRole('button', { name: 'components', exact: true }).click();

  const overflow = await app.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, 'страница шире viewport').toBeLessThanOrEqual(0);

  const choose = app.getByRole('button', { name: 'Выбрать «components»' });
  await expect(choose).toBeInViewport({ ratio: 1 });
  await choose.click();
  await expect(app.getByRole('button', { name: 'Дерево папок' })).toBeVisible();
  await expect(field).toHaveValue('/mock/workspace/src/components');

  const previousHash = await app.evaluate(() => location.hash);
  await app.getByRole('button', { name: 'Создать' }).click();
  await expect.poll(() => app.evaluate(() => location.hash)).not.toBe(previousHash);
  await expect(app.locator('.session-subtitle')).toContainText('/mock/workspace/src/components');
});

test('ошибка дерева показывается текстом и не ломает форму', async ({ app }) => {
  await app.getByRole('button', { name: 'Новая сессия' }).click();
  const field = app.getByRole('textbox', { name: 'Рабочая папка на хосте' });
  await field.fill('/mock/missing');

  await app.getByRole('button', { name: 'Дерево папок' }).click();
  await expect(app.getByRole('alert')).toContainText('не найдена');
  await expect(app.locator('.directory-tree-path')).toHaveText('/mock/missing');
  await expect(app.getByRole('button', { name: 'Выбрать «missing»' })).toBeDisabled();

  await app.getByRole('button', { name: 'Скрыть дерево' }).click();
  await expect(app.locator('.directory-tree-panel')).toHaveCount(0);
  await expect(app.getByRole('button', { name: 'Дерево папок' })).toBeVisible();
  await expect(field).toHaveValue('/mock/missing');
  await expect(app.getByRole('heading', { name: 'Новая сессия' })).toBeVisible();
  await expect(app.getByRole('button', { name: 'Создать' })).toBeEnabled();
});

test('ветки раскрываются независимо, ошибка запоздавшего запроса не меняет выбор', async ({ app }) => {
  const paths: string[] = [];
  let rejectDocs: (() => void) | undefined;
  await app.routeWebSocket('**/ws', socket => {
    const server = socket.connectToServer();
    socket.onMessage(raw => {
      const message: ClientMessage = JSON.parse(String(raw));
      if (message.t === 'call' && message.call.op === 'listDirectory') {
        paths.push(message.call.path);
        if (message.call.path === '/mock/workspace/docs' && !rejectDocs) {
          rejectDocs = () => socket.send(JSON.stringify({
            t: 'result', id: message.id, ok: false, error: { message: 'Не удалось прочитать docs' },
          }));
          return;
        }
      }
      server.send(raw);
    });
  });
  await app.reload();
  await ensureHostConnected(app);
  await app.getByRole('button', { name: 'Новая сессия' }).click();
  await app.getByRole('button', { name: 'Дерево папок' }).click();
  await app.getByRole('button', { name: 'Развернуть папку «docs»' }).click();
  await expect(app.getByText('Загрузка…', { exact: true })).toBeVisible();
  await expect(app.locator('.directory-tree-path')).toHaveText('/mock/workspace');
  const src = app.getByRole('button', { name: 'src', exact: true });
  const components = app.getByRole('button', { name: 'components', exact: true });
  await src.click();
  await expect(components).toBeVisible();
  expect((await components.boundingBox())!.x).toBeGreaterThan((await src.boundingBox())!.x);
  rejectDocs!();
  await expect(app.getByRole('alert')).toContainText('Не удалось прочитать docs');
  await expect(src).toHaveAttribute('aria-pressed', 'true');
  await expect(app.getByRole('button', { name: 'Выбрать «src»' })).toBeEnabled();
  await app.getByRole('button', { name: 'Повторить' }).click();
  await expect(app.getByText('guide.md')).toBeVisible();
  await components.click();
  await expect(app.getByText('В папке нет элементов.')).toBeVisible();
  await app.getByRole('button', { name: 'Свернуть папку «src»' }).click();
  await expect(components).toHaveCount(0);
  await expect(src).toHaveAttribute('aria-pressed', 'true');
  await expect(src).toHaveAttribute('aria-expanded', 'false');
  await expect(app.getByText('guide.md')).toBeVisible();
  await app.getByRole('button', { name: 'Развернуть папку «src»' }).click();
  await expect(components).toBeVisible();
  expect(paths).toEqual(['/mock/workspace', '/mock/workspace/docs', '/mock/workspace/src', '/mock/workspace/docs', '/mock/workspace/src/components']);
  await app.getByRole('dialog').getByRole('button', { name: 'Отмена' }).click();
  await expect(app.locator('#working-directory')).toHaveValue('/mock/workspace');
});

test('путь ведёт к предкам, стрелки перемещают фокус, Escape оставляет исходное значение', async ({ app }) => {
  await app.setViewportSize({ width: 1100, height: 720 });
  await app.getByRole('button', { name: 'Новая сессия' }).click();
  const toggle = app.getByRole('button', { name: 'Дерево папок' });
  await toggle.click();
  const workspace = app.getByRole('button', { name: 'workspace', exact: true });
  const src = app.getByRole('button', { name: 'src', exact: true });
  const components = app.getByRole('button', { name: 'components', exact: true });
  await expect(workspace).toBeFocused();
  await expect(src).toBeVisible();
  await workspace.press('End');
  await expect(src).toBeFocused();
  await src.press('ArrowRight');
  await expect(components).toBeVisible();
  await src.press('ArrowRight');
  await expect(components).toBeFocused();
  await components.press('Enter');
  await expect(app.getByRole('button', { name: 'Выбрать «components»' })).toBeEnabled();
  await components.press('ArrowLeft');
  await components.press('ArrowLeft');
  await expect(src).toBeFocused();
  await app.getByRole('button', { name: 'Перейти к /mock', exact: true }).click();
  await expect(app.locator('.directory-tree-path')).toHaveText('/mock');
  await expect(workspace).toBeVisible();
  await app.getByRole('button', { name: 'Вверх' }).click();
  await expect(app.getByRole('button', { name: 'Вверх' })).toBeDisabled();
  await expect(app.getByRole('button', { name: 'Выбрать «/»' })).toBeEnabled();
  await app.keyboard.press('Escape');
  await expect(toggle).toBeFocused();
  await expect(app.locator('#working-directory')).toHaveValue('/mock/workspace');
});
