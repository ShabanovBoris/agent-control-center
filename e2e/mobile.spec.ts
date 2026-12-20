import { backToSessionList, createSession, expectCompletedTurn, sendMessage, sessionRow } from './support/app';
import { expect, test } from './support/fixtures';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test('на ширине 390 px лента не прокручивается горизонтально', async ({ app }) => {
  await createSession(app);
  await sendMessage(app, 'markdown');

  const answer = app.locator('.markdown-message').filter({ hasText: 'Учебный отчёт' });
  await expect(answer.getByRole('table')).toBeVisible();
  await expect(answer.locator('pre')).toContainText('https://example.test/');
  await expectCompletedTurn(app);

  const overflow = await app.evaluate(() => {
    const transcript = document.querySelector<HTMLElement>('.transcript');
    if (!transcript) throw new Error('Лента не найдена');
    return {
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      pageHeight: document.documentElement.scrollHeight - document.documentElement.clientHeight,
      transcript: transcript.scrollWidth - transcript.clientWidth,
    };
  });
  // Широкая таблица и code block прокручиваются внутри себя, а не растягивают ленту и страницу.
  expect(overflow.page, 'страница шире viewport').toBeLessThanOrEqual(0);
  expect(overflow.pageHeight, 'вместе с лентой прокручивается вся страница').toBeLessThanOrEqual(0);
  expect(overflow.transcript, 'лента шире viewport').toBeLessThanOrEqual(0);
});

test('меню строки на телефоне позволяет переименовать сессию и вернуться к черновику', async ({ app }) => {
  const title = await createSession(app);
  const draft = app.getByRole('textbox', { name: 'Сообщение агенту' });
  await draft.fill('Сохранить текст');
  await backToSessionList(app);
  const row = sessionRow(app, title);
  const actions = row.getByRole('button', { name: `Действия: ${title}` });
  const sheet = app.getByRole('dialog', { name: `Действия: ${title}` });
  const target = await row.locator('.session-open').boundingBox();
  await actions.tap();
  await expect(sheet).toBeVisible();
  // Тап на фоне закрывает меню, не открывая сессию под ним.
  await app.touchscreen.tap(target!.x + 12, target!.y + 12);
  await expect(sheet).not.toBeVisible();
  await actions.tap();
  await expect(row.getByRole('button', { name: `Закрепить: ${title}` })).toBeInViewport();
  await expect(row.getByRole('button', { name: `В архив: ${title}` })).toBeInViewport();
  await row.getByRole('button', { name: `Переименовать: ${title}` }).tap();
  await app.getByRole('textbox', { name: 'Название сессии' }).fill('Сессия на телефоне');
  await app.getByRole('button', { name: 'Сохранить' }).tap();
  await expect(sessionRow(app, 'Сессия на телефоне')).toBeVisible();
  await app.getByRole('button', { name: 'К открытому чату' }).tap();
  await expect(app.locator('.session-head h2')).toHaveText('Сессия на телефоне');
  await expect(draft).toHaveValue('Сохранить текст');
});

test('при уменьшении видимой области черновик и конец ленты остаются над клавиатурой', async ({ app }) => {
  await createSession(app);
  await sendMessage(app, 'markdown');
  await expectCompletedTurn(app);
  const draft = app.getByRole('textbox', { name: 'Сообщение агенту' });
  await draft.fill('Длинный черновик\n'.repeat(10));
  // Сценарий, при котором клавиатура уменьшает только visualViewport, без window.resize.
  await app.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: 430 });
    visualViewport!.dispatchEvent(new Event('resize'));
  });
  await expect.poll(() => app.locator('.composer').evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(430);
  const transcript = app.locator('.transcript');
  await expect.poll(() => transcript.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
  await transcript.evaluate(el => { el.scrollTop = 0; });
  await expect(app.locator('.message-user')).toBeInViewport();
  await draft.fill('Кратко');
  await expect.poll(() => transcript.evaluate(el => el.scrollTop)).toBe(0);
  await app.locator('.session-usage summary').first().tap();
  await expect(app.getByRole('button', { name: 'Отчёт по всем сессиям' })).toBeVisible();
  expect(await transcript.evaluate(el => el.clientHeight)).toBeGreaterThan(80);
});
