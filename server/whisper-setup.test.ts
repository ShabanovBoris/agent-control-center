import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { downloadWhisperAsset } from './whisper-download.js';
import { ensureWhisper } from './whisper-setup.js';

const payload = '0123456789';
const asset = {
  label: 'модель', url: 'https://example.invalid/whisper', bytes: payload.length,
  sha256: createHash('sha256').update(payload).digest('hex'),
};
const signal = new AbortController().signal;
const ignore = () => {};

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'acc-whisper-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'model.bin');
  return { root, file, partial: file + '.part' };
}

function response(data: string, range?: string) {
  const result = new Response(data, range ? { status: 206, headers: { 'Content-Range': range } } : {});
  return Object.defineProperty(result, 'url', { value: asset.url });
}

test('загрузка докачивает оборванный файл и публикует его только после проверки SHA-256', async t => {
  const { root, file, partial } = await fixture(t);
  const statuses: string[] = [];
  const get = t.mock.method(globalThis, 'fetch', async () => response('0123'));
  await assert.rejects(downloadWhisperAsset(asset, file, signal, ignore), /докачки/);
  assert.deepEqual(await readdir(root), ['model.bin.part']);
  assert.equal(await readFile(partial, 'utf8'), '0123');
  get.mock.mockImplementation(async () => response('456789', 'bytes 4-9/10'));
  await downloadWhisperAsset(asset, file, signal, status => statuses.push(status));
  assert.deepEqual(get.mock.calls[1]!.arguments[1]?.headers, { Range: 'bytes=4-' });
  assert.match(statuses[0]!, /40%/);
  assert.match(statuses.at(-1)!, /Проверяем/);
  assert.deepEqual(await readdir(root), ['model.bin']);
  assert.equal(await readFile(file, 'utf8'), payload);
});

test('если сервер игнорирует Range, полный ответ заменяет частичный файл', async t => {
  const { file, partial } = await fixture(t);
  await writeFile(partial, 'abc');
  t.mock.method(globalThis, 'fetch', async () => response(payload));
  await downloadWhisperAsset(asset, file, signal, ignore);
  assert.equal(await readFile(file, 'utf8'), payload);
});

test('загрузчик не пишет по ссылке вместо частичного файла и не удаляет её', async t => {
  const { file, partial } = await fixture(t);
  await writeFile(file, 'оставить');
  await symlink(file, partial);
  const get = t.mock.method(globalThis, 'fetch', async () => response(payload));
  await assert.rejects(downloadWhisperAsset(asset, file, signal, ignore), /временный файл/);
  assert.equal(get.mock.callCount(), 0);
  assert.equal(await readFile(partial, 'utf8'), 'оставить');
});

test('ошибка HTTP, неверные границы и повреждённый архив не заменяют готовый файл', async t => {
  const { root, file, partial } = await fixture(t);
  await writeFile(file, 'прежний файл');
  await writeFile(partial, '0123');
  const get = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await assert.rejects(downloadWhisperAsset(asset, file, signal, ignore), /HTTP 503/);
  get.mock.mockImplementation(async () => response('3456789', 'bytes 3-9/10'));
  await assert.rejects(downloadWhisperAsset(asset, file, signal, ignore), /диапазон/);
  assert.equal(await readFile(partial, 'utf8'), '0123');
  get.mock.mockImplementation(async () => response('456780', 'bytes 4-9/10'));
  await assert.rejects(downloadWhisperAsset(asset, file, signal, ignore), /Контрольная сумма/);
  get.mock.mockImplementation(async () => response(payload + '!'));
  await assert.rejects(downloadWhisperAsset(asset, file, signal, ignore), /больше/);
  assert.deepEqual(await readdir(root), ['model.bin']);
  assert.equal(await readFile(file, 'utf8'), 'прежний файл');
});

test('отмена прерывает сетевой запрос и сохраняет уже полученную часть', async t => {
  const { root, file, partial } = await fixture(t);
  const cancel = new AbortController();
  await writeFile(partial, '0123');
  const pending: typeof fetch = (_url, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
  });
  const get = t.mock.method(globalThis, 'fetch', pending);
  const loading = downloadWhisperAsset(asset, file, cancel.signal, ignore);
  await t.waitFor(() => assert.equal(get.mock.callCount(), 1));
  cancel.abort();
  await assert.rejects(loading, { name: 'AbortError' });
  assert.deepEqual(await readdir(root), ['model.bin.part']);
  assert.equal(await readFile(partial, 'utf8'), '0123');
});

test('после отмены проверки целый файл повторно проверяется и устанавливается без сети', async t => {
  const { root, file, partial } = await fixture(t);
  const cancel = new AbortController();
  const get = t.mock.method(globalThis, 'fetch', async () => response(payload));
  await assert.rejects(downloadWhisperAsset(asset, file, cancel.signal, status => {
    if (status.startsWith('Проверяем')) cancel.abort();
  }), { name: 'AbortError' });
  assert.deepEqual(await readdir(root), ['model.bin.part']);
  assert.equal(await readFile(partial, 'utf8'), payload);
  await downloadWhisperAsset(asset, file, signal, ignore);
  assert.deepEqual(await readdir(root), ['model.bin']);
  assert.equal(await readFile(file, 'utf8'), payload);
  await writeFile(partial, payload.replace('0', 'x'));
  await assert.rejects(downloadWhisperAsset(asset, file, signal, ignore), /Контрольная сумма/);
  assert.equal(await readFile(file, 'utf8'), payload);
  assert.equal(get.mock.callCount(), 1);
});

test('готовый CLI из PATH и модель из HF_HOME не требуют установки или доступа к сети', async t => {
  const { root, file } = await fixture(t);
  const get = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Сеть отключена'); });
  const env = { ACC_STATE_DIR: root, HF_HOME: root, PATH: root, ACC_WHISPER_CLI: 'my-whisper' };
  const cli = join(root, 'my-whisper');
  const cache = join(root, 'hub/models--ggerganov--whisper.cpp/snapshots/version');
  await mkdir(cache, { recursive: true });
  await writeFile(cli, '#!/bin/sh\nexit 0', { mode: 0o700 });
  await writeFile(file, 'model');
  const model = join(cache, 'ggml-large-v3-turbo-q8_0.bin');
  await symlink(file, model);
  assert.deepEqual(await ensureWhisper(env, signal, ignore), { cli, model });
  await assert.rejects(ensureWhisper({ ...env, ACC_WHISPER_CLI: 'absent' }, signal, ignore), /ACC_WHISPER_CLI/);
  await assert.rejects(ensureWhisper({ ...env, ACC_WHISPER_MODEL: 'absent' }, signal, ignore), /ACC_WHISPER_MODEL/);
  assert.equal(get.mock.callCount(), 0);
});

test('при готовом CLI и отсутствующей модели запрашивается только модель, автоустановку можно отключить', async t => {
  const { root, file } = await fixture(t);
  const env = { ACC_STATE_DIR: root, HF_HUB_CACHE: root, ACC_WHISPER_CLI: file };
  await writeFile(file, '#!/bin/sh\nexit 0', { mode: 0o700 });
  const get = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await assert.rejects(ensureWhisper({ ...env, ACC_WHISPER_AUTO_INSTALL: '0' }, signal, ignore), /ACC_WHISPER_MODEL/);
  assert.equal(get.mock.callCount(), 0);
  if (process.platform !== 'darwin') {
    await assert.rejects(ensureWhisper(env, signal, ignore), /ACC_WHISPER_MODEL/);
    assert.equal(get.mock.callCount(), 0);
    return;
  }
  await assert.rejects(ensureWhisper(env, signal, ignore), /HTTP 503/);
  assert.equal(get.mock.callCount(), 1);
  assert.match(String(get.mock.calls[0]!.arguments[0]), /^https:\/\/huggingface\.co\/ggerganov\/whisper\.cpp\/resolve\/[a-f0-9]{40}\/ggml-large-v3-turbo\.bin$/);
  assert.deepEqual(await readdir(join(root, 'whisper')), []);
});
