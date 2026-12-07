import type { FastifyPluginAsync } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { MailboxLocalSchema } from '../config/local-settings.js';
import { applySpaceSetup, mergeManagedFields, planSpaceSetup } from '../jira/setup.js';
import { readSpaceConfig, writeSpaceConfig } from '../jira/space-config.js';
import { fieldMapSchema, spaceConfigSchema } from '../../shared/schemas.js';
import { SCHEDULE_ZONE } from '../scheduler/calendar.js';
import { HttpError, nowOf, type ApiDeps } from './deps.js';
import { parse, spaceKeyParams } from './errors.js';

const jiraCredentials = z.object({
  baseUrl: z.url({ protocol: /^https?$/ }),
  email: z.email(),
  token: z.string().min(1),
});

const aiTestBody = z.object({ provider: z.enum(['claude', 'codex']) });

const mailboxBody = z.strictObject({
  ...MailboxLocalSchema.shape,
  address: z.email(),
  displayName: z.string().min(1),
  firstUseDate: MailboxLocalSchema.shape.firstUseDate.optional(),
  /** The only place a password enters the API. It goes straight to the keyring and is never echoed. */
  password: z.string().min(1),
});

const addressParams = z.object({ address: z.string().min(3) });

const mappingBody = z.strictObject({
  email: z.string().min(1),
  firstName: z.string().min(1).optional(),
  lastName: z.string().min(1).optional(),
  company: z.string().min(1).optional(),
  language: z.string().min(1).optional(),
  country: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
});

const applyBody = z.strictObject({
  /** Fields and the config issue are created only after an explicit confirmation. */
  confirm: z.literal(true),
  company: z.string().min(1),
  mailbox: z.email(),
  defaultLanguage: z.string().regex(/^[a-z]{2}$/),
  offer: z.string().optional(),
  skipRoleAddresses: z.boolean().optional(),
  fieldMap: mappingBody,
});

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : 'errore sconosciuto');

async function testJira(deps: ApiDeps, creds: z.infer<typeof jiraCredentials>) {
  try {
    const client = deps.makeJiraClient(creds.baseUrl.replace(/\/+$/, ''), creds.email, creds.token);
    const user = await client.myself();
    const spaces = await client.listSpaces();
    return {
      ok: true as const,
      user: { displayName: user.displayName },
      spaces: spaces.map((s) => ({ key: s.key, name: s.name })),
    };
  } catch (err) {
    return { ok: false as const, error: messageOf(err) };
  }
}

/** Setup wizard routes (spec 8). Request bodies are never logged: the server runs without a request logger. */
export const setupRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.post('/setup/jira/test', async (req) => testJira(deps, parse(jiraCredentials, req.body)));

    app.post('/setup/jira', async (req, reply) => {
      const creds = parse(jiraCredentials, req.body);
      const result = await testJira(deps, creds);
      if (!result.ok) return reply.code(422).send({ error: 'jira-test-failed', message: result.error });
      await deps.secrets.set('jira-token', creds.token);
      deps.settings.save({
        ...deps.settings.load(),
        jira: { baseUrl: creds.baseUrl.replace(/\/+$/, ''), email: creds.email },
      });
      await deps.runtime.reload();
      return result;
    });

    app.post('/setup/ai/test', async (req) => {
      const { provider } = parse(aiTestBody, req.body);
      return { provider, ...(await deps.checkAi(provider)) };
    });

    app.post('/setup/mailboxes', async (req) => {
      const { password, ...rest } = parse(mailboxBody, req.body);
      const today = DateTime.fromJSDate(nowOf(deps)).setZone(SCHEDULE_ZONE).toISODate()!;
      const mailbox = MailboxLocalSchema.parse({
        ...rest,
        address: rest.address.trim().toLowerCase(),
        firstUseDate: rest.firstUseDate ?? today,
      });
      await deps.secrets.set(`mailbox:${mailbox.address}`, password);
      const settings = deps.settings.load();
      deps.settings.save({
        ...settings,
        mailboxes: [...settings.mailboxes.filter((m) => m.address.toLowerCase() !== mailbox.address), mailbox],
      });
      await deps.runtime.reload();
      return { mailbox };
    });

    app.post('/setup/mailboxes/:address/test', async (req) => {
      const { address } = parse(addressParams, req.params);
      const mailbox = deps.settings.load().mailboxes.find((m) => m.address.toLowerCase() === address.toLowerCase());
      if (!mailbox) throw new HttpError(404, 'mailbox-not-found', `Casella ${address} non configurata`);
      const password = await deps.secrets.get(`mailbox:${mailbox.address}`);
      if (!password) throw new HttpError(409, 'no-credentials', `Nessuna password salvata per ${mailbox.address}`);
      return deps.testMailbox(mailbox, password);
    });

    /** Jira fields (id and name) for the mapping step of the wizard. */
    app.get('/setup/fields', async () => ({
      fields: (await deps.jira().listFields()).map((f) => ({ id: f.id, name: f.name, custom: f.custom === true })),
    }));

    app.get('/setup/spaces/:key/plan', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      return { plan: await planSpaceSetup(deps.jira(), key) };
    });

    app.post('/setup/spaces/:key/apply', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      const body = parse(applyBody, req.body);
      const client = deps.jira();
      const plan = await planSpaceSetup(client, key);
      if (plan.conflicts.length > 0) {
        const list = plan.conflicts.map((c) => `«${c.name}» (tipo esistente: ${c.existingType})`).join('; ');
        throw new HttpError(409, 'field-conflict', `Campi esistenti con tipo incompatibile, rinominali o eliminali in Jira: ${list}`);
      }
      // Keeps the limits and the automatic mode of a space that is being prepared again.
      const existing = await readSpaceConfig(client, key);
      const ids = await applySpaceSetup(client, plan);
      const merged = mergeManagedFields(body.fieldMap, ids);
      // A language or source field the user mapped explicitly wins over the managed one.
      const fieldMap = fieldMapSchema.parse({
        ...merged,
        ...(body.fieldMap.language ? { language: body.fieldMap.language } : {}),
        ...(body.fieldMap.source ? { source: body.fieldMap.source } : {}),
      });
      const config = spaceConfigSchema.parse({
        ...existing,
        spaceKey: key,
        company: body.company,
        mailbox: body.mailbox,
        defaultLanguage: body.defaultLanguage,
        offer: body.offer ?? existing?.offer ?? '',
        skipRoleAddresses: body.skipRoleAddresses ?? existing?.skipRoleAddresses ?? true,
        fieldMap,
      });
      await writeSpaceConfig(client, key, config);
      await deps.runtime.reload();
      return { ok: true, config, manualSteps: plan.manualSteps };
    });
  };
