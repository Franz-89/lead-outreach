import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { buildApp } from './app.js';
import { loadSettings, saveSettings } from './config/local-settings.js';
import { getMachine } from './config/machine.js';
import { KeyringSecretStore } from './config/secrets.js';
import { defaultDbFile, openDb } from './db/index.js';
import { createMockApp, MOCK_BANNER, mockRequested } from './mock/index.js';
import { appPort } from './port.js';
import { Runtime } from './runtime.js';
import { listenToLauncher } from './update/launcher-ipc.js';

const port = appPort();
const host = '127.0.0.1';

// Mock mode: env-only (`MOCK=1`), refused in production. Fake Jira data, no mail, no AI, no keyring, a temporary data dir.
const mock = mockRequested() ? await createMockApp() : undefined;
if (mock) console.log(MOCK_BANNER);

const runtime = mock
  ? undefined
  : new Runtime({
      db: openDb(defaultDbFile()),
      machine: getMachine(),
      secrets: new KeyringSecretStore(),
      settings: { load: () => loadSettings(), save: (settings) => saveSettings(settings) },
    });

const app = await buildApp((mock?.deps ?? runtime?.apiDeps())!, { port });

if (process.env.NODE_ENV === 'production') {
  await app.register(fastifyStatic, {
    root: fileURLToPath(new URL('../web', import.meta.url)),
  });
}

await app.listen({ host, port });
console.log(`Lead Outreach listening on http://${host}:${port}${mock ? ' (MOCK)' : ''}`);

let closing = false;
const shutdown = async (): Promise<void> => {
  if (closing) return;
  closing = true;
  await runtime?.stop();
  await mock?.stop();
  await app.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
// Started by the launcher (IPC channel): it asks for the same graceful stop as Ctrl+C.
listenToLauncher(() => void shutdown());

// After the server is listening: the first pass may take a while (Jira, inbox) and must not delay the UI.
await runtime?.start();
