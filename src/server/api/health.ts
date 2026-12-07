import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { healthChecks } from '../db/schema.js';
import { HttpError, type ApiDeps } from './deps.js';
import { parse } from './errors.js';
import { z } from 'zod';

const addressParams = z.object({ address: z.string().min(3) });
const INTERNAL_CHECKS = new Set(['manual-unblock']);

/** A mailbox as the API shows it: traffic light, block state and the latest result of each check. */
function describeMailbox(deps: ApiDeps, address: string) {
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
}

/** Every configured mailbox with its health. */
export function listMailboxHealth(deps: ApiDeps) {
  return {
    mailboxes: deps.settings.load().mailboxes.map((m) => ({ address: m.address, displayName: m.displayName, ...describeMailbox(deps, m.address) })),
  };
}

export const healthRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get('/health/mailboxes', async () => listMailboxHealth(deps));

    app.post('/health/mailboxes/:address/unblock', async (req) => {
      const { address } = parse(addressParams, req.params);
      const mailbox = deps.settings.load().mailboxes.find((m) => m.address.toLowerCase() === address.toLowerCase());
      if (!mailbox) throw new HttpError(404, 'mailbox-not-found', `Casella ${address} non configurata`);
      if (!deps.health.status(mailbox.address).blocked) {
        throw new HttpError(409, 'not-blocked', 'La casella non è bloccata');
      }
      deps.health.unblock(mailbox.address);
      return { address: mailbox.address, ...describeMailbox(deps, mailbox.address) };
    });
  };
