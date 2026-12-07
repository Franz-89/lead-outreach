import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { healthChecks } from '../db/schema.js';
import { HttpError, type ApiDeps } from './deps.js';
import { parse } from './errors.js';
import { z } from 'zod';

const addressParams = z.object({ address: z.string().min(3) });
const INTERNAL_CHECKS = new Set(['manual-unblock']);

export const healthRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    const describe = (address: string) => {
      const status = deps.health.status(address);
      const latest = new Map<string, typeof healthChecks.$inferSelect>();
      for (const row of deps.db.select().from(healthChecks).where(eq(healthChecks.mailbox, address)).all()) {
        const prev = latest.get(row.check);
        if (!prev || row.id > prev.id) latest.set(row.check, row);
      }
      return {
        ...status,
        // Red but allowed to send: a person unblocked the mailbox by hand.
        manuallyUnblocked: status.light === 'red' && !status.blocked,
        checks: [...latest.values()]
          .filter((r) => !INTERNAL_CHECKS.has(r.check) && r.check !== 'bounce')
          .map((r) => ({ check: r.check, status: r.status, detail: r.detail, checkedAt: r.checkedAt })),
      };
    };

    app.get('/health/mailboxes', async () => ({
      mailboxes: deps.settings.load().mailboxes.map((m) => ({ address: m.address, displayName: m.displayName, ...describe(m.address) })),
    }));

    app.post('/health/mailboxes/:address/unblock', async (req) => {
      const { address } = parse(addressParams, req.params);
      const mailbox = deps.settings.load().mailboxes.find((m) => m.address.toLowerCase() === address.toLowerCase());
      if (!mailbox) throw new HttpError(404, 'mailbox-not-found', `Casella ${address} non configurata`);
      if (!deps.health.status(mailbox.address).blocked) {
        throw new HttpError(409, 'not-blocked', 'La casella non è bloccata');
      }
      deps.health.unblock(mailbox.address);
      return { address: mailbox.address, ...describe(mailbox.address) };
    });
  };
