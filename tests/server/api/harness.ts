import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { vi } from 'vitest';
import type { ZodType } from 'zod';
import type { FastifyInstance } from 'fastify';
import { buildApp, type AppOptions } from '../../../src/server/app.js';
import { HttpError, type ApiDeps, type SpaceControl, type SpaceState } from '../../../src/server/api/deps.js';
import { JobRunner } from '../../../src/server/ai/jobs.js';
import type { AiLike } from '../../../src/server/ai/template-gen.js';
import { type LocalSettings } from '../../../src/server/config/local-settings.js';
import { MemorySecretStore } from '../../../src/server/config/secrets.js';
import { leadsCache } from '../../../src/server/db/schema.js';
import { openDb, type Db } from '../../../src/server/db/index.js';
import type { AppEvent } from '../../../src/server/events/bus.js';
import { HealthService } from '../../../src/server/health/service.js';
import { JiraClient } from '../../../src/server/jira/client.js';
import { spaceConfigSchema, type SpaceConfig } from '../../../src/shared/schemas.js';
import { createFakeJira } from '../../helpers/fake-jira.js';
import { fakeResolver } from '../health/fake-resolver.js';

/** The Host a browser or an MCP client sends to the local app. Every request the app accepts carries it. */
export const LOCAL_HEADERS = { host: '127.0.0.1:4780' } as const;

export const BASE = 'https://example.atlassian.net';
export const MAILBOX = 'sender@example.com';
export const fieldMap = {
  email: 'customfield_1',
  firstName: 'customfield_2',
  outreachStatus: 'customfield_8',
  nextSendAt: 'customfield_9',
  threadIds: 'customfield_10',
  draftState: 'customfield_8',
};

export const server = setupServer();
export type Fake = ReturnType<typeof createFakeJira>;

export const testConfig = (patch: Partial<SpaceConfig> = {}): SpaceConfig =>
  spaceConfigSchema.parse({
    spaceKey: 'LO',
    company: 'Acme',
    mailbox: MAILBOX,
    defaultLanguage: 'it',
    fieldMap,
    offer: 'We sell widgets.',
    ...patch,
  });

export interface Harness {
  app: FastifyInstance;
  db: Db;
  fake: Fake;
  client: JiraClient;
  secrets: MemorySecretStore;
  settings: { current: LocalSettings };
  runtime: SpaceControl & { calls: string[]; state: ReturnType<typeof vi.fn> };
  runtimeState: { current: SpaceState };
  aiAnswer: { current: unknown };
  prompts: string[];
  jobs: JobRunner;
  health: HealthService;
  /** Events the API caused. */
  events: AppEvent[];
  /** The fake behind the webhook test button. */
  sendTest: ReturnType<typeof vi.fn>;
  jiraConfigured: { current: boolean };
  /** Config issue of the space LO with its shared configuration property. */
  seedSpace(cfg?: SpaceConfig): void;
  /** A lead issue in Jira and in the local cache. */
  seedLead(opts: { status?: string; email?: string; draft?: Record<string, unknown> | null; cache?: boolean }): { key: string };
  // `json` is loosely typed on purpose: tests dig into response bodies.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inject: (method: string, url: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; json: any; raw: string }>;
}

/** Installs the Jira fake (plus the endpoints the fake does not have) on the shared msw server. */
export function installJira(): Fake {
  const fake = createFakeJira(BASE);
  server.use(
    http.get(`${BASE}/rest/api/3/project/search`, () =>
      HttpResponse.json({ values: [{ key: 'LO', name: 'Leads', id: '10' }, { key: 'XX', name: 'Other', id: '11' }], isLast: true }),
    ),
    http.get(`${BASE}/rest/api/3/issue/:key`, ({ params }) => {
      const issue = fake.find(String(params.key));
      return issue ? HttpResponse.json({ key: issue.key, id: issue.id, fields: issue.fields }) : new HttpResponse(null, { status: 404 });
    }),
    ...fake.handlers,
  );
  return fake;
}

export async function makeHarness(
  opts: { jira?: boolean; app?: AppOptions; secrets?: MemorySecretStore; now?: () => Date } = {},
): Promise<Harness> {
  const fake = installJira();
  const db = openDb(':memory:');
  const secrets = opts.secrets ?? new MemorySecretStore();
  const settings = {
    current: {
      jira: { baseUrl: BASE, email: 'me@example.com' },
      ai: { provider: 'claude' as const },
      autoUpdate: true,
      mailboxes: [{ address: MAILBOX, displayName: 'Sales Acme', smtpHost: 'smtp.ionos.it', smtpPort: 465, imapHost: 'imap.ionos.it', imapPort: 993, firstUseDate: '2026-11-01' }],
    } as LocalSettings,
  };
  const client = new JiraClient(BASE, 'me@example.com', 'secret-token');
  const runtimeState = { current: { lease: null, heldByThisPc: true, paused: false } as SpaceState };
  const calls: string[] = [];
  const runtime = {
    calls,
    state: vi.fn(async () => runtimeState.current),
    takeLease: vi.fn(async (key: string) => {
      calls.push(`takeLease ${key}`);
      return { ok: runtimeState.current.heldByThisPc, state: runtimeState.current };
    }),
    releaseLease: vi.fn(async (key: string, target?: { machineId: string }) => {
      calls.push(`release ${key}${target ? ` to ${target.machineId}` : ''}`);
      return { ok: runtimeState.current.heldByThisPc, state: runtimeState.current };
    }),
    pause: async (key: string) => void calls.push(`pause ${key}`),
    resume: async (key: string) => void calls.push(`resume ${key}`),
    refreshSpace: async (key: string) => void calls.push(`refresh ${key}`),
    requeue: async (key: string) => void calls.push(`requeue ${key}`),
    reload: async () => void calls.push('reload'),
  };
  const aiAnswer: { current: unknown } = { current: { classificazione: 'domanda', motivo: 'asks', bozza: 'Ecco la risposta nuova.' } };
  const prompts: string[] = [];
  const ai: AiLike = {
    async run<T>(prompt: string, schema: ZodType<T>): Promise<T> {
      prompts.push(prompt);
      if (aiAnswer.current instanceof Error) throw aiAnswer.current;
      return schema.parse(aiAnswer.current);
    },
  };
  const jobs = new JobRunner(db, {});
  const health = new HealthService(db, fakeResolver({}), () => new Date('2026-12-07T10:00:00Z'), async () => 'ok');
  const events: AppEvent[] = [];
  const sendTest = vi.fn<(id: string) => Promise<{ ok: boolean; status?: number; error?: string }>>(async () => ({ ok: true, status: 200 }));
  const jiraConfigured = { current: opts.jira ?? true };
  const deps: ApiDeps = {
    db,
    machine: { id: 'machine-1', name: 'test-pc' },
    secrets,
    settings: {
      load: () => settings.current,
      save: (s) => {
        settings.current = s;
        return s;
      },
    },
    jira: () => {
      if (!jiraConfigured.current) throw new HttpError(409, 'jira-not-configured', 'no jira');
      return client;
    },
    makeJiraClient: () => ({
      myself: async () => ({ accountId: 'a', displayName: 'Tommaso' }),
      listSpaces: async () => [{ key: 'LO', name: 'Leads', id: '10' }],
    }),
    checkAi: async (provider) => ({ ok: true, version: `${provider} 1.0` }),
    testMailbox: async () => ({ smtp: 'ok', imap: 'ok' }),
    health,
    jobs,
    ai,
    runtime,
    events: { emit: (e) => void events.push(e) },
    webhooks: { sendTest },
    now: opts.now ?? (() => new Date('2026-12-07T10:00:00Z')),
  };
  const app = await buildApp(deps, opts.app);
  const h: Harness = {
    app,
    db,
    fake,
    client,
    secrets,
    settings,
    runtime,
    runtimeState,
    aiAnswer,
    prompts,
    jobs,
    health,
    events,
    sendTest,
    jiraConfigured,
    seedSpace(cfg = testConfig()) {
      const issue = fake.addIssue('LO', '[Lead Outreach] Configurazione', ['lead-outreach-config']);
      issue.properties.set('lead-outreach.config', cfg);
    },
    seedLead({ status = 'da approvare', email = 'mario@example.it', draft = null, cache = true }) {
      const issue = fake.addIssue('LO', 'lead', []);
      issue.fields = { [fieldMap.email]: email, [fieldMap.outreachStatus]: { value: status } };
      if (draft) issue.properties.set('lead-outreach.draft', draft);
      if (cache) {
        db.insert(leadsCache).values({ issueKey: issue.key, spaceKey: 'LO', email, outreachStatus: status, updatedAt: '2026-12-07T09:00:00.000Z' }).run();
      }
      return { key: issue.key };
    },
    async inject(method, url, body, headers) {
      const res = await app.inject({ method: method as 'GET', url, headers: { ...LOCAL_HEADERS, ...headers }, ...(body !== undefined ? { payload: body as object } : {}) });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let json: any = null;
      try {
        json = res.json();
      } catch {
        // not JSON
      }
      return { status: res.statusCode, json, raw: res.body };
    },
  };
  return h;
}

export const draftOf = (patch: Record<string, unknown> = {}) => ({
  subject: 'Re: Proposta',
  body: 'Grazie, restiamo a disposizione.\n\nSales Acme\nAcme',
  inReplyTo: '<reply-1@example.it>',
  references: ['<lo.abcdefghijklmnopqrstuvwxyz@example.com>', '<reply-1@example.it>'],
  mailbox: MAILBOX,
  language: 'it',
  approved: false,
  createdAt: '2026-12-07T09:30:00.000Z',
  ...patch,
});
