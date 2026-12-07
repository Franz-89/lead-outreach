import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobRunner } from '../ai/jobs.js';
import { createTemplateGen } from '../ai/template-gen.js';
import type { ApiDeps, SettingsStore } from '../api/deps.js';
import { LocalSettingsSchema, type LocalSettings } from '../config/local-settings.js';
import type { Machine } from '../config/machine.js';
import { MemorySecretStore } from '../config/secrets.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { WebhookDispatcher } from '../events/webhooks.js';
import type { DnsResolver } from '../health/dns-checks.js';
import { HealthService } from '../health/service.js';
import { JiraClient } from '../jira/client.js';
import { LeaseManager } from '../scheduler/lease.js';
import { TemplateStore } from '../templates/store.js';
import { MockControl } from './control.js';
import { createFakeAi } from './fake-ai.js';
import { createMockJira } from './jira-fetch.js';
import { seedMock } from './seed.js';

/**
 * Mock mode is enabled only by the environment variable `MOCK=1` and only outside production. It is never read
 * from a file, a request or a setting. Anything else (including `MOCK=1` together with `NODE_ENV=production`)
 * leaves the real application, or refuses to start.
 */
export function mockRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.MOCK === undefined || env.MOCK === '' || env.MOCK === '0') return false;
  if (env.MOCK !== '1') throw new Error(`MOCK must be "1" to enable mock mode, got "${env.MOCK}"`);
  if (env.NODE_ENV === 'production') {
    throw new Error('MOCK=1 is not allowed with NODE_ENV=production: refusing to start');
  }
  return true;
}

export const MOCK_BANNER = [
  '',
  '################################################################',
  '#  MODALITA\' MOCK: dati finti, nessuna email, nessun Jira reale  #',
  '#  Nessun IMAP/SMTP, nessuna IA, nessun portachiavi.           #',
  '#  Archivio temporaneo: non tocca i dati veri.                 #',
  '################################################################',
  '',
].join('\n');

const emptyResolver: DnsResolver = {
  resolveTxt: async () => [],
  resolveMx: async () => [],
  resolve4: async () => [],
};

export interface MockApp {
  deps: ApiDeps;
  dir: string;
  stop(): Promise<void>;
}

/** Builds the API dependencies of mock mode: real routes and engine parts over in-memory fakes. */
export async function createMockApp(): Promise<MockApp> {
  const dir = mkdtempSync(join(tmpdir(), 'lead-outreach-mock-'));
  // Anything that still asks for the data directory gets the temporary one, never the real one.
  process.env.LEAD_OUTREACH_DATA_DIR = dir;

  const db = openDb(join(dir, 'mock.sqlite'));
  const jira = createMockJira();
  const client = new JiraClient('https://mock.atlassian.example', 'utente@prova.example', 'mock-token', { fetch: jira.fetch });
  const machine: Machine = { id: randomUUID(), name: 'PC-di-prova' };
  const secrets = new MemorySecretStore();
  let current: LocalSettings = LocalSettingsSchema.parse({});
  const settings: SettingsStore = {
    load: () => current,
    save: (s) => (current = LocalSettingsSchema.parse(s)),
  };

  await seedMock({ client, jira, db, machine, settings, secrets });

  const ai = createFakeAi();
  const gen = createTemplateGen({ ai, store: new TemplateStore(client), client });
  const jobs = new JobRunner(db, gen.handlers);
  jobs.start();
  // Real event bus and dispatcher, but the HTTP client is a fake that answers 200: mock mode never sends a real request.
  const events = new EventBus(db);
  const webhooks = new WebhookDispatcher({
    db,
    webhooks: () => current.webhooks ?? [],
    secrets,
    fetch: (async () => new Response(null, { status: 200 })) as typeof fetch,
  });
  events.subscribe((e) => webhooks.dispatch(e));
  const health = new HealthService(db, emptyResolver, () => new Date(), async () => 'ok', events);
  const control = new MockControl(client, machine, settings, db);

  // The lease of the space this PC holds is renewed like the real runtime does, so the demo stays stable.
  const renew = setInterval(() => {
    for (const key of ['HCASA']) {
      if (!(current.handedOverSpaces ?? []).includes(key)) void new LeaseManager(client, key, machine, { sleep: async () => undefined }).renew().catch(() => undefined);
    }
  }, 3 * 60_000);
  renew.unref();

  const deps: ApiDeps = {
    db,
    machine,
    secrets,
    settings,
    jira: () => client,
    makeJiraClient: () => new JiraClient('https://mock.atlassian.example', 'utente@prova.example', 'mock-token', { fetch: jira.fetch }),
    checkAi: async (provider) => ({ ok: true, version: `${provider} (finto)` }),
    testMailbox: async () => ({ smtp: 'ok', imap: 'ok' }),
    health,
    jobs,
    ai,
    runtime: control,
    events,
    webhooks,
    now: () => new Date(),
    mock: true,
  };

  return {
    deps,
    dir,
    async stop() {
      clearInterval(renew);
      webhooks.stop();
      await jobs.stop();
      db.$client.close();
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // a leftover temporary folder is harmless
      }
    },
  };
}
