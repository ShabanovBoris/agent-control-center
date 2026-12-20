import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { UpdateProgress } from '../shared/protocol.js';
import type { LocalHost } from './local-hosts.js';
import { ProjectUpdates } from './updates.js';

const hosts: LocalHost[] = [
  { id: 'local', label: 'Локальный', port: 8089, tokenFile: '', serverData: '', agents: ['codex'] },
  { id: 'wbllm', label: 'WBLLM', port: 8093, tokenFile: '', serverData: '', agents: ['codex'] },
];
const build = { version: '1.0.0', commit: 'a'.repeat(40) };

function setup() {
  const restarted: string[] = [];
  const installed: string[] = [];
  const active = new Set<string>();
  const hub = {
    hostGeneration: (id: string) => restarted.includes(id) ? 2 : 1,
    hostRoot: async (id: string) => ({ agents: [], activeSessions: Number(active.has(id)), _meta: { hostBuild: build } }),
  };
  const deps: NonNullable<ConstructorParameters<typeof ProjectUpdates>[3]> = {
    localInstance: async host => ({ id: host.id, pid: host.port, roots: {}, env: {} }),
    runningSdks: async host => ({ codex: restarted.includes(host.id) ? '2.0.0' : '1.0.0', claude: null }),
    latestHostBuild: async () => build,
    latestVersion: async component => {
      if (component === 'codex') await setImmediate();
      return '2.0.0';
    },
    installedAhpVersion: async () => installed.includes('ahp') ? '2.0.0' : '1.0.0',
    resolveAgentSdk: async () => undefined,
    installVersion: async (component, _version, report) => {
      report?.('download');
      await (component === 'ahp' ? setImmediate() : Promise.resolve());
      report?.('verify');
      installed.push(component);
    },
    restartLocalHost: async (host, _instance, _build, ready, beforeStop) => {
      await beforeStop?.();
      assert.equal(ready(), false);
      restarted.push(host.id);
      assert.equal(ready(), true);
    },
  };
  const updates = new ProjectUpdates(hosts, hub, '1.0.0', deps);
  return { updates, hub, deps, installed, restarted, active };
}

test('прогресс проверки показывает оставшиеся источники, установки — общие пакеты и каждый хост', async () => {
  const { updates, installed, restarted } = setup();
  const checking: UpdateProgress[] = [];
  const plan = await updates.check(step => checking.push(step));
  assert.deepEqual(checking.map(step => step.completed), [0, 1, 2, 3, 4]);
  assert.ok(checking.every(step => step.total === 5));
  assert.match(checking.at(-2)!.status, /Codex/);
  assert.doesNotMatch(checking.at(-2)!.status, /AHP/);
  assert.match(checking.at(-1)!.status, /Сравниваем/);
  assert.equal(plan.preview.changes.length, 3);
  assert.deepEqual(plan.preview.changes.map(change => change.hostId), ['local', 'wbllm', undefined]);

  const applying: UpdateProgress[] = [];
  const result = await updates.apply(plan, step => applying.push(step));
  assert.deepEqual(installed, ['codex', 'ahp']);
  assert.deepEqual(restarted, ['local', 'wbllm']);
  assert.deepEqual(result, { restartBackend: true, ahpVersion: '2.0.0' });
  assert.deepEqual([...new Set(applying.map(step => step.completed))], [0, 1, 2, 3, 4, 5]);
  assert.ok(applying.every((step, index) => step.total === 6 && step.completed >= (applying[index - 1]?.completed ?? 0)));
  assert.ok(applying.some(step => step.completed === 1 && /Загружаем Codex.*\nЗагружаем клиент AHP/.test(step.status)));
  assert.ok(applying.some(step => step.completed === 2 && /Проверяем клиент AHP/.test(step.status) && !step.status.includes('Codex')));
  assert.ok(applying.some(step => step.completed === 3 && /Проверяем версии.*Основной хост/.test(step.status)));
  assert.ok(applying.some(step => step.completed === 4 && /Перезапускаем.*WBLLM/.test(step.status)));
  assert.deepEqual(applying.find(step => step.completed === 4)?.verifiedHosts, ['local']);
  assert.deepEqual(applying.at(-1)?.verifiedHosts, ['local', 'wbllm']);
  assert.match(applying.at(-1)!.status, /Перезапускаем backend/);
});

test('SDK из кэша не добавляет шагов установки или перезапуска backend', async () => {
  const { updates, deps, installed, restarted } = setup();
  deps.latestVersion = async () => '1.0.0';
  deps.resolveAgentSdk = async () => '/cache/2.0.0/platform';
  const applying: UpdateProgress[] = [];
  const result = await updates.apply(await updates.check(), step => applying.push(step));
  assert.deepEqual(result, { restartBackend: false });
  assert.deepEqual(installed, []);
  assert.deepEqual(restarted, ['local', 'wbllm']);
  assert.ok(applying.every(step => step.total === 3));
  assert.equal(applying.at(-1)!.completed, 2);
});

test('ошибка установки не засчитывается как завершённый шаг и не приводит к перезапуску', async t => {
  const warning = t.mock.method(console, 'warn', () => {});
  const { updates, deps, restarted } = setup();
  const plan = await updates.check();
  const install = deps.installVersion;
  deps.installVersion = async (component, version, report) => {
    if (component === 'codex') throw new Error('test install failure');
    await install(component, version, report);
  };
  const applying: UpdateProgress[] = [];
  await assert.rejects(updates.apply(plan, step => applying.push(step)), /Codex.*не перезапускались/);
  assert.equal(warning.mock.callCount(), 1);
  assert.deepEqual(restarted, []);
  assert.ok(applying.every(step => step.completed <= 1));
});

test('после ошибки проверки хоста нет перехода к следующему хосту', async () => {
  const { updates, deps, restarted } = setup();
  const applying: UpdateProgress[] = [];
  deps.runningSdks = async () => ({ codex: '1.0.0', claude: null });
  await assert.rejects(updates.apply(await updates.check(), step => applying.push(step)), /прежней версией Codex/);
  assert.deepEqual(restarted, ['local']);
  assert.match(applying.at(-1)!.status, /Проверяем версии.*Основной хост/);
  assert.equal(updates.isRestarting('local'), false);
});

test('другой commit Agent Host с версией ниже запланированной не подтверждает обновление', async () => {
  const { updates, deps, hub, restarted } = setup();
  deps.latestVersion = async () => '1.0.0';
  deps.latestHostBuild = async () => ({ version: '2.0.0', commit: 'b'.repeat(40) });
  hub.hostRoot = async id => ({
    agents: [], activeSessions: 0,
    _meta: { hostBuild: restarted.includes(id) ? { version: '1.5.0', commit: 'c'.repeat(40) } : build },
  });
  await assert.rejects(updates.apply(await updates.check()), /Agent Host 2.0.0/);
  assert.deepEqual(restarted, ['local']);
});

test('версия AHP выше запущенной, но ниже запланированной, не приводит к перезапуску backend', async () => {
  const { updates, deps, installed, restarted } = setup();
  deps.latestVersion = async component => component === 'ahp' ? '2.0.0' : '1.0.0';
  deps.installedAhpVersion = async () => installed.includes('ahp') ? '1.5.0' : '1.0.0';
  await assert.rejects(updates.apply(await updates.check()), /AHP 1.5.0.*2.0.0/);
  assert.deepEqual(restarted, []);
});

test('новая активная задача блокирует установку даже после успешной проверки', async () => {
  const { updates, active, installed, restarted } = setup();
  const plan = await updates.check();
  active.add('wbllm');
  await assert.rejects(updates.apply(plan), /активные задачи/);
  assert.deepEqual(installed, []);
  assert.deepEqual(restarted, []);
  assert.match((await updates.check()).preview.restartBlocked!, /активные задачи/);
});
