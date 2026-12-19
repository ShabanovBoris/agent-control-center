import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { CallFailure } from './errors.js';
import { downloadWhisperAsset } from './whisper-download.js';

const modelName = 'ggml-large-v3-turbo.bin';
const modelAsset = {
  label: 'модель (1,62 ГБ)',
  url: `https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/${modelName}`,
  bytes: 1_624_555_275,
  sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69',
};
const sourceAsset = {
  label: 'whisper.cpp',
  url: 'https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v1.9.6.tar.gz',
  bytes: 10_064_959,
  sha256: '7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445',
};
const cmakeAsset = {
  label: 'CMake',
  url: 'https://github.com/Kitware/CMake/releases/download/v4.5.2/cmake-4.5.2-macos-universal.tar.gz',
  bytes: 92_800_526,
  sha256: '55d0cc30ab949dfa074a84cce5b90b45554ed035e032cd6470bc8dae09e86778',
};

async function available(path: string, mode: number, bytes?: number): Promise<boolean> {
  try {
    await access(path, mode);
    const file = await stat(path);
    return file.isFile() && file.size > 0 && (bytes === undefined || file.size === bytes);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

async function executable(name: string, directories: string[]): Promise<string | undefined> {
  for (const dir of name.includes('/') ? [''] : directories) {
    const path = resolve(dir, name);
    if (await available(path, constants.X_OK)) return path;
  }
}

async function findModel(env: NodeJS.ProcessEnv, managed: string): Promise<string | undefined> {
  if (env.ACC_WHISPER_MODEL) {
    if (!await available(env.ACC_WHISPER_MODEL, constants.R_OK)) {
      throw new CallFailure('Не удалось прочитать модель из ACC_WHISPER_MODEL.');
    }
    return env.ACC_WHISPER_MODEL;
  }
  const hub = env.HF_HUB_CACHE || join(env.HF_HOME || join(homedir(), '.cache/huggingface'), 'hub');
  const snapshots = join(hub, 'models--ggerganov--whisper.cpp', 'snapshots');
  const revisions = await readdir(snapshots).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw new CallFailure('Не удалось прочитать кэш Whisper. Проверьте права на каталог или задайте ACC_WHISPER_MODEL.');
  });
  for (const name of [modelName, 'ggml-large-v3-turbo-q8_0.bin']) {
    for (const revision of revisions) {
      const file = join(snapshots, revision, name);
      if (await available(file, constants.R_OK)) return file;
    }
    if (name === modelName && await available(managed, constants.R_OK, modelAsset.bytes)) return managed;
  }
}

/** У CMake есть дочерние make и clang. При отмене останавливаем всю свою группу до удаления каталога. */
async function run(command: string, args: string[], cwd: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((done, fail) => {
    const child = spawn(command, args, {
      cwd, detached: true, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, GIT_CEILING_DIRECTORIES: cwd },
    });
    let tail = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { tail = (tail + chunk).slice(-2000); });
    const abort = () => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGTERM'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') fail(error); }
      }
    };
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', fail);
    child.once('close', code => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) fail(signal.reason);
      else if (code !== 0) fail(new Error(tail || `Код завершения ${code}`));
      else done();
    });
  });
}

async function buildCli(root: string, binDirs: string[], signal: AbortSignal, report: (text: string) => void): Promise<string> {
  const stage = await mkdtemp(join(root, '.build-'));
  const command = (file: string, ...args: string[]) => run(file, args, stage, signal);
  try {
    await command('/usr/bin/xcode-select', '-p').catch(() => {
      signal.throwIfAborted();
      throw new CallFailure('Для сборки whisper-cli установите инструменты Apple командой xcode-select --install или задайте ACC_WHISPER_CLI.');
    });
    let cmake = await executable('cmake', binDirs);
    if (!cmake) {
      await downloadWhisperAsset(cmakeAsset, join(stage, 'cmake.tar.gz'), signal, report);
      await command('/usr/bin/tar', '-xzf', 'cmake.tar.gz', '--strip-components=1');
      cmake = join(stage, 'CMake.app/Contents/bin/cmake');
    }
    await downloadWhisperAsset(sourceAsset, join(stage, 'whisper.tar.gz'), signal, report);
    report('Собираем whisper-cli…');
    await mkdir(join(stage, 'src'));
    await command('/usr/bin/tar', '-xzf', 'whisper.tar.gz', '-C', 'src', '--strip-components=1');
    await command(cmake, '-S', 'src', '-B', 'build', '-G', 'Unix Makefiles', '-DCMAKE_BUILD_TYPE=Release',
      '-DBUILD_SHARED_LIBS=OFF', '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_BUILD_SERVER=OFF',
      '-DGGML_OPENMP=OFF', '-DGGML_CCACHE=OFF', `-DGGML_METAL=${process.arch === 'arm64' ? 'ON' : 'OFF'}`,
      '-DGGML_METAL_EMBED_LIBRARY=ON');
    await command(cmake, '--build', 'build', '--target', 'whisper-cli', '--parallel', '4');
    const built = join(stage, 'build/bin/whisper-cli');
    await command(built, '--help');
    const cli = join(root, 'whisper-cli');
    await rename(join(stage, 'src/LICENSE'), cli + '.LICENSE');
    signal.throwIfAborted();
    await rename(built, cli);
    return cli;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof CallFailure || (error as NodeJS.ErrnoException).code === 'ENOSPC') throw error;
    console.warn('[whisper] Сборка whisper-cli', error);
    throw new CallFailure('Не удалось собрать whisper-cli. Проверьте инструменты Apple и журнал backend или задайте ACC_WHISPER_CLI.');
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function ensureWhisper(env: NodeJS.ProcessEnv, signal: AbortSignal, report: (text: string) => void) {
  signal.throwIfAborted();
  const root = resolve(env.ACC_STATE_DIR || '.local', 'whisper');
  const managed = join(root, modelName);
  const auto = process.platform === 'darwin' && env.ACC_WHISPER_AUTO_INSTALL !== '0';
  const path = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const binDirs = ['/opt/homebrew/bin', '/usr/local/bin', ...path];
  try {
    const model = await findModel(env, managed);
    if (!model && !auto) throw new CallFailure('Whisper Large v3 Turbo не найден. Укажите путь к модели в ACC_WHISPER_MODEL.');
    const cli = env.ACC_WHISPER_CLI
      ? await executable(env.ACC_WHISPER_CLI, path)
      : await executable('whisper-cli', ['.local/bin', root, ...binDirs]);
    if (!cli && env.ACC_WHISPER_CLI) throw new CallFailure('Не удалось запустить whisper-cli из ACC_WHISPER_CLI.');
    if (!cli && !auto) throw new CallFailure('Установите whisper-cli или укажите путь к нему в ACC_WHISPER_CLI.');
    if (cli && model) return { cli, model };
    signal.throwIfAborted();
    await mkdir(root, { recursive: true, mode: 0o700 });
    const readyCli = cli ?? await buildCli(root, binDirs, signal, report);
    if (!model) await downloadWhisperAsset(modelAsset, managed, signal, report);
    return { cli: readyCli, model: model ?? managed };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof CallFailure) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new CallFailure('Для установки Whisper не хватает места на диске.');
    throw new CallFailure('Не удалось подготовить Whisper. Проверьте права доступа к каталогу данных панели.');
  }
}
