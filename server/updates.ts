import type { UpdateCheck, UpdateProgress, UpdateResult } from '../shared/protocol.js';
import { agentPackages, compareVersions, resolveAgentSdk, stableVersion } from '../scripts/agent-sdks.mjs';
import { installedAhpVersion, installVersion, latestVersion, type UpdateComponent, type UpdateVersions } from '../scripts/update-agents.mjs';
import type { Hub } from './hub.js';
import { readHostBuild, type HostBuild } from './host-build.js';
import { canUpdateSdk, localInstance, restartLocalHost, runningSdks, type HostInstance, type LocalHost } from './local-hosts.js';

const agentNames = { codex: 'Codex', claude: 'Claude SDK' };
const componentNames = { ...agentNames, ahp: 'клиент AHP' };
const installActions = { download: 'Загружаем', verify: 'Проверяем', test: 'Тестируем', install: 'Устанавливаем' };
type Agent = keyof typeof agentPackages;
type Report = (progress: UpdateProgress) => void;

function hostLabel(host: LocalHost): string {
  return host.id === 'local' ? 'Основной хост' : host.label;
}

interface HostState {
  host: LocalHost;
  instance: HostInstance;
  build: HostBuild;
  active: number | undefined;
  versions: Record<Agent, string | null>;
}

interface RestartTarget {
  state: HostState;
  versions: Partial<Record<Agent, string>>;
  build?: HostBuild;
}

export interface UpdatePlan {
  preview: UpdateCheck;
  install: UpdateVersions;
  targets: RestartTarget[];
  backendVersion?: string;
}

async function latestHostBuild(): Promise<HostBuild> {
  const response = await fetch(`https://update.code.visualstudio.com/api/update/server-darwin-${process.arch}/stable/latest`, {
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`Служба обновлений VS Code вернула HTTP ${response.status}.`);
  const metadata = await response.json();
  const build = readHostBuild({ version: metadata.productVersion, commit: metadata.version });
  if (!build) throw new Error('Служба обновлений VS Code не вернула версию Agent Host.');
  return build;
}

function blocked(states: HostState[]): string | undefined {
  if (states.some(state => state.active === undefined)) return 'Статус активности хостов недоступен. Повторите проверку.';
  if (states.some(state => state.active !== 0)) return 'Завершите активные задачи на хостах и проверьте обновления снова.';
}

const services = { localInstance, runningSdks, latestHostBuild, latestVersion, resolveAgentSdk, installedAhpVersion, installVersion, restartLocalHost };

export class ProjectUpdates {
  private applying = false;
  private readonly restarting = new Set<string>();

  constructor(
    private readonly hosts: LocalHost[],
    private readonly hub: Pick<Hub, 'hostGeneration' | 'hostRoot'>,
    private readonly runningAhp: string,
    private readonly deps = services,
  ) {}

  isRestarting(hostId: string): boolean { return this.restarting.has(hostId); }

  async exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (this.applying) throw new Error('Обновление или перезапуск уже выполняется.');
    this.applying = true;
    try { return await run(); }
    finally {
      this.restarting.clear();
      this.applying = false;
    }
  }

  beginRestart(hostId: string): void { this.restarting.add(hostId); }

  private async inspect(host: LocalHost): Promise<HostState> {
    const instance = await this.deps.localInstance(host);
    if (!instance) throw new Error(`Хост «${host.label}» должен быть запущен скриптом этого проекта через VS Code Stable.`);
    const root = await this.hub.hostRoot(host.id);
    const build = readHostBuild(root._meta?.hostBuild);
    if (!build) throw new Error(`Хост «${host.label}» не сообщил версию Agent Host.`);
    return { host, instance, build, active: root.activeSessions, versions: await this.deps.runningSdks(host, instance, build) };
  }

  async check(report?: Report): Promise<UpdatePlan> {
    if (this.applying) throw new Error('Обновление уже выполняется.');
    const connected = this.hosts.filter(host => this.hub.hostGeneration(host.id) !== undefined);
    if (connected.length === 0) throw new Error('Для проверки подключите локальный Agent Host этого проекта.');
    const agents = [...new Set(connected.flatMap(host => host.agents))];
    const sources = { hosts: 'Локальные хосты', build: 'Agent Host', ...componentNames };
    const pending = new Set<keyof typeof sources>(['hosts', 'build', 'ahp', ...agents]);
    const total = pending.size + 1;
    const progress = () => report?.({
      completed: total - pending.size - 1, total,
      status: pending.size ? `Проверяем версии…\n${[...pending].map(key => sources[key]).join(' · ')}` : 'Сравниваем версии…',
    });
    const track = async <T>(source: keyof typeof sources, request: Promise<T>) => {
      const result = await request;
      if (pending.delete(source)) progress();
      return result;
    };
    progress();
    const [states, release, ahp, releases] = await Promise.all([
      track('hosts', Promise.all(connected.map(host => this.inspect(host)))),
      track('build', this.deps.latestHostBuild()),
      track('ahp', this.deps.latestVersion('ahp')),
      Promise.all(agents.map(async agent => [agent, await track(agent, this.deps.latestVersion(agent))] as const)),
    ]).finally(() => pending.clear());
    const latest = new Map(releases);
    const changes: UpdateCheck['changes'] = [];
    const install: UpdateVersions = {};
    const targets: RestartTarget[] = [];

    for (const state of states) {
      const { host, instance, build, versions } = state;
      const label = hostLabel(host);
      const target: RestartTarget = { state, versions: {} };
      if (release.commit !== build.commit && compareVersions(release.version, build.version) >= 0) {
        target.build = release;
        changes.push({ name: `Agent Host · ${label}`, hostId: host.id, current: build.version, available: release.version });
      }
      for (const agent of host.agents) {
        if (!canUpdateSdk(agent, host, instance)) continue;
        const version = latest.get(agent)!;
        const cached = await this.deps.resolveAgentSdk(agent, host.serverData);
        const cachedVersion = cached?.split('/').at(-2);
        const available = cachedVersion && stableVersion.test(cachedVersion) && compareVersions(cachedVersion, version) > 0
          ? cachedVersion : version;
        const current = versions[agent];
        if (current !== null && compareVersions(available, current) <= 0) continue;
        target.versions[agent] = available;
        if (available === version) install[agent] = available;
        changes.push({ name: `${agentNames[agent]} · ${label}`, hostId: host.id, current, available });
      }
      if (target.build || Object.keys(target.versions).length > 0) targets.push(target);
    }

    const installed = await this.deps.installedAhpVersion();
    const availableAhp = compareVersions(installed, ahp) > 0 ? installed : ahp;
    const backendVersion = compareVersions(availableAhp, this.runningAhp) > 0 ? availableAhp : undefined;
    if (backendVersion) {
      changes.push({ name: 'Клиент AHP', current: this.runningAhp, available: availableAhp });
      if (compareVersions(availableAhp, installed) > 0) install.ahp = availableAhp;
    }
    return { preview: { changes, restartBlocked: blocked(backendVersion ? states : targets.map(target => target.state)) }, install, targets, backendVersion };
  }

  private async ensureIdle(host: LocalHost, expected?: HostInstance): Promise<HostState> {
    const state = await this.inspect(host);
    if (expected && state.instance.id !== expected.id) throw new Error(`Хост «${host.label}» изменился. Проверьте обновления заново.`);
    const reason = blocked([state]);
    if (reason) throw new Error(reason);
    return state;
  }

  async apply(plan: UpdatePlan, report?: Report): Promise<UpdateResult> {
    if (!plan.preview.changes.length) throw new Error('Доступных обновлений нет.');
    return this.exclusive<UpdateResult>(async () => {
      const backendHosts = plan.backendVersion ? this.hosts.filter(host => this.hub.hostGeneration(host.id) !== undefined) : [];
      const downloads = Object.entries(plan.install) as [UpdateComponent, string][];
      // Общий пакет устанавливается один раз, даже если его используют несколько хостов.
      const total = 1 + downloads.length + plan.targets.length + (plan.backendVersion ? 1 : 0);
      let completed = 0;
      const verifiedHosts: string[] = [];
      const progress = (status: string) => report?.({ completed, total, status, verifiedHosts: [...verifiedHosts] });
      progress('Проверяем, свободны ли хосты…');
      for (const target of plan.targets) await this.ensureIdle(target.state.host, target.state.instance);
      for (const host of backendHosts) await this.ensureIdle(host);
      completed++;

      const installing = new Map(downloads.map(([component, version]) => [component, `Готовим ${componentNames[component]} ${version}…`]));
      const showPackages = () => {
        if (installing.size) progress([...installing.values()].join('\n'));
      };
      showPackages();
      const results = await Promise.allSettled(downloads.map(async ([component, version]) => {
        try {
          await this.deps.installVersion(component, version, stage => {
            installing.set(component, `${installActions[stage]} ${componentNames[component]} ${version}…`);
            showPackages();
          });
          completed++;
        } finally {
          installing.delete(component);
          showPackages();
        }
      }));
      const failed = results.findIndex(result => result.status === 'rejected');
      if (failed !== -1) {
        console.warn('[updates] Контроль установки', results[failed]);
        throw new Error(`Не удалось установить ${componentNames[downloads[failed]![0]]}. Службы не перезапускались. Проверьте журнал backend.`);
      }

      for (const { state } of plan.targets) this.restarting.add(state.host.id);
      for (const host of backendHosts) this.restarting.add(host.id);
      for (const target of plan.targets) {
        const label = hostLabel(target.state.host);
        progress(`Проверяем активность хоста «${label}»…`);
        const { host, instance, build } = await this.ensureIdle(target.state.host, target.state.instance);
        const previous = this.hub.hostGeneration(host.id);
        progress(`Перезапускаем «${label}» и ждём подключения…`);
        await this.deps.restartLocalHost(host, instance, build, () => {
          const generation = this.hub.hostGeneration(host.id);
          return generation !== undefined && generation !== previous;
        }, () => this.ensureIdle(host, instance).then(() => undefined));
        progress(`Проверяем версии на хосте «${label}»…`);
        const updated = await this.inspect(host);
        for (const agent of host.agents) {
          const expected = target.versions[agent];
          const actual = updated.versions[agent];
          if (expected && (!actual || compareVersions(actual, expected) < 0)) {
            throw new Error(`Хост «${host.label}» запущен с прежней версией ${agentNames[agent]}.`);
          }
        }
        if (target.build && (updated.build.commit === build.commit || compareVersions(updated.build.version, target.build.version) < 0)) {
          throw new Error(`Хост «${host.label}» не перешёл на ожидаемую сборку Agent Host ${target.build.version}.`);
        }
        verifiedHosts.push(host.id);
        completed++;
      }
      if (!plan.backendVersion) return { restartBackend: false };
      progress('Проверяем готовность к перезапуску backend…');
      for (const host of backendHosts) await this.ensureIdle(host);
      const ahpVersion = await this.deps.installedAhpVersion();
      if (compareVersions(ahpVersion, plan.backendVersion) < 0) {
        throw new Error(`Установлен клиент AHP ${ahpVersion}, ожидалась версия ${plan.backendVersion}. Проверьте обновления снова.`);
      }
      progress('Перезапускаем backend…');
      return { restartBackend: true, ahpVersion };
    });
  }
}
