import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { webhookUrlSchema, type WebhookLocal } from '../config/local-settings.js';
import { webhookStatus } from '../db/schema.js';
import { readWebhookStatus } from '../events/webhooks.js';
import { EVENT_TYPES } from '../../shared/schemas.js';
import { HttpError, type ApiDeps } from './deps.js';
import { parse } from './errors.js';

const MAX_WEBHOOKS = 20;
const secretField = z.string().min(8, 'the secret needs at least 8 characters').max(200);
const eventsField = z.array(z.enum(EVENT_TYPES)).min(1, 'choose at least one event');

const createBody = z.strictObject({
  url: webhookUrlSchema,
  secret: secretField,
  events: eventsField,
  /** Webhooks are off unless somebody switches them on. */
  enabled: z.boolean().default(false),
});
const updateBody = z.strictObject({
  url: webhookUrlSchema.optional(),
  secret: secretField.optional(),
  events: eventsField.optional(),
  enabled: z.boolean().optional(),
});
const idParams = z.object({ id: z.string().regex(/^wh_[a-z0-9]{10}$/, 'invalid webhook id') });

const secretKeyOf = (id: string): string => `webhook:${id}`;

/** Outgoing webhooks as the UI may see them: the secret is never returned, only whether one is stored. */
export const webhookRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    const view = async (w: WebhookLocal) => {
      const status = readWebhookStatus(deps.db, w.id);
      return {
        id: w.id,
        url: w.url,
        events: w.events,
        enabled: w.enabled,
        hasSecret: (await deps.secrets.get(w.secretKey)) !== null,
        failure: status?.state === 'failed' ? { error: status.lastError ?? 'errore', at: status.at } : null,
      };
    };
    const find = (id: string): WebhookLocal => {
      const hook = (deps.settings.load().webhooks ?? []).find((w) => w.id === id);
      if (!hook) throw new HttpError(404, 'webhook-not-found', 'Webhook non trovato');
      return hook;
    };
    const replace = (next: WebhookLocal[]): void => {
      deps.settings.save({ ...deps.settings.load(), webhooks: next });
    };

    app.get('/webhooks', async () => ({
      eventTypes: EVENT_TYPES,
      webhooks: await Promise.all((deps.settings.load().webhooks ?? []).map(view)),
    }));

    app.post('/webhooks', async (req, reply) => {
      const body = parse(createBody, req.body);
      const current = deps.settings.load().webhooks ?? [];
      if (current.length >= MAX_WEBHOOKS) throw new HttpError(409, 'too-many-webhooks', `Al massimo ${MAX_WEBHOOKS} webhook`);
      const id = `wh_${randomBytes(8).toString('hex').slice(0, 10)}`;
      const hook: WebhookLocal = { id, url: body.url, secretKey: secretKeyOf(id), events: body.events, enabled: body.enabled };
      await deps.secrets.set(hook.secretKey, body.secret);
      try {
        replace([...current, hook]);
      } catch (err) {
        await deps.secrets.delete(hook.secretKey);
        throw err;
      }
      return reply.code(201).send({ webhook: await view(hook) });
    });

    app.put('/webhooks/:id', async (req) => {
      const { id } = parse(idParams, req.params);
      const patch = parse(updateBody, req.body);
      const hook = find(id);
      const hasSecret = patch.secret !== undefined || (await deps.secrets.get(hook.secretKey)) !== null;
      if (patch.enabled === true && !hasSecret) {
        throw new HttpError(409, 'secret-missing', 'Imposta un segreto prima di attivare il webhook');
      }
      if (patch.secret !== undefined) await deps.secrets.set(hook.secretKey, patch.secret);
      const next: WebhookLocal = {
        ...hook,
        ...(patch.url !== undefined ? { url: patch.url } : {}),
        ...(patch.events !== undefined ? { events: patch.events } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      };
      replace((deps.settings.load().webhooks ?? []).map((w) => (w.id === id ? next : w)));
      // A new address or secret starts from a clean slate: the old failure no longer says anything.
      if (patch.url !== undefined || patch.secret !== undefined) deps.db.delete(webhookStatus).where(eq(webhookStatus.webhookId, id)).run();
      return { webhook: await view(next) };
    });

    app.delete('/webhooks/:id', async (req) => {
      const { id } = parse(idParams, req.params);
      const hook = find(id);
      replace((deps.settings.load().webhooks ?? []).filter((w) => w.id !== id));
      await deps.secrets.delete(hook.secretKey);
      deps.db.delete(webhookStatus).where(eq(webhookStatus.webhookId, id)).run();
      return { ok: true };
    });

    app.post('/webhooks/:id/test', async (req) => {
      const { id } = parse(idParams, req.params);
      find(id);
      if (!deps.webhooks) throw new HttpError(409, 'webhooks-unavailable', 'L’invio dei webhook non è attivo');
      return deps.webhooks.sendTest(id);
    });
  };
