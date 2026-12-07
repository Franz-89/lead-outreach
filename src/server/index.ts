import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { buildApp } from './app.js';
import { loadSettings, saveSettings } from './config/local-settings.js';
import { getMachine } from './config/machine.js';
import { KeyringSecretStore } from './config/secrets.js';
import { defaultDbFile, openDb } from './db/index.js';
import { Runtime } from './runtime.js';

const port = Number(process.env.PORT ?? 4780);
const host = '127.0.0.1';

const runtime = new Runtime({
  db: openDb(defaultDbFile()),
  machine: getMachine(),
  secrets: new KeyringSecretStore(),
  settings: { load: () => loadSettings(), save: (settings) => saveSettings(settings) },
});

const app = await buildApp(runtime.apiDeps());

if (process.env.NODE_ENV === 'production') {
  await app.register(fastifyStatic, {
    root: fileURLToPath(new URL('../web', import.meta.url)),
  });
}

await app.listen({ host, port });
console.log(`Lead Outreach listening on http://${host}:${port}`);

let closing = false;
const shutdown = async (): Promise<void> => {
  if (closing) return;
  closing = true;
  await runtime.stop();
  await app.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

// After the server is listening: the first pass may take a while (Jira, inbox) and must not delay the UI.
await runtime.start();
