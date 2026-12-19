import { ensureWhisper } from '../server/whisper-setup.js';

const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());

try {
  const { cli, model } = await ensureWhisper(process.env, controller.signal, text => console.log(text));
  console.log(`Диктовка готова.\nCLI  ${cli}\nGGML ${model}`);
} catch (error) {
  console.error(controller.signal.aborted ? 'Установка отменена.' : error instanceof Error ? error.message : String(error));
  process.exitCode = controller.signal.aborted ? 130 : 1;
}
