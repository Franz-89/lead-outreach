import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { healthChecks } from '../db/schema.js';
import { readSpaceConfig, writeSpaceConfig } from '../jira/space-config.js';
import type { SpaceConfig } from '../../shared/schemas.js';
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

/** The configured spaces whose mailbox is `address` (the pause of a mailbox is written to each of them). */
async function spacesUsing(deps: ApiDeps, address: string): Promise<SpaceConfig[]> {
  const client = deps.jira();
  const out: SpaceConfig[] = [];
  for (const space of await client.listSpaces()) {
    const cfg = await readSpaceConfig(client, space.key);
    if (cfg && cfg.mailbox.toLowerCase() === address.toLowerCase()) out.push(cfg);
  }
  return out;
}

/** Mailboxes paused in the shared configuration of any space; empty when Jira cannot be read. */
async function pausedMailboxes(deps: ApiDeps): Promise<Set<string>> {
  const paused = new Set<string>();
  try {
    const client = deps.jira();
    for (const space of await client.listSpaces()) {
      const cfg = await readSpaceConfig(client, space.key).catch(() => null);
      if (cfg?.mailboxPaused) paused.add(cfg.mailbox.toLowerCase());
    }
  } catch {
    // Jira not configured or unreachable: the health of the mailboxes is still shown.
  }
  return paused;
}

/** Every configured mailbox with its health and whether it is paused. */
export async function listMailboxHealth(deps: ApiDeps) {
  const paused = await pausedMailboxes(deps);
  return {
    mailboxes: deps.settings.load().mailboxes.map((m) => ({
      address: m.address,
      displayName: m.displayName,
      paused: paused.has(m.address.toLowerCase()),
      ...describeMailbox(deps, m.address),
    })),
  };
}

/**
 * Pauses or resumes a mailbox (spec 13): the flag goes to the shared configuration of every space that sends from it,
 * so every PC honours it. The PC holding the lease applies it at its next configuration refresh, this PC at once.
 */
async function setMailboxPaused(deps: ApiDeps, address: string, paused: boolean) {
  const mailbox = deps.settings.load().mailboxes.find((m) => m.address.toLowerCase() === address.toLowerCase());
  if (!mailbox) throw new HttpError(404, 'mailbox-not-found', `Casella ${address} non configurata`);
  const spaces = await spacesUsing(deps, mailbox.address);
  if (spaces.length === 0) throw new HttpError(409, 'mailbox-not-used', `Nessuno spazio invia dalla casella ${mailbox.address}`);
  const client = deps.jira();
  for (const cfg of spaces) {
    await writeSpaceConfig(client, cfg.spaceKey, { ...cfg, mailboxPaused: paused });
    await deps.runtime.refreshSpace(cfg.spaceKey);
  }
  return { address: mailbox.address, paused, spaces: spaces.map((s) => s.spaceKey) };
}

export const healthRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get('/health/mailboxes', async () => listMailboxHealth(deps));

    app.post('/health/mailboxes/:address/pause', async (req) => setMailboxPaused(deps, parse(addressParams, req.params).address, true));

    app.post('/health/mailboxes/:address/resume', async (req) => setMailboxPaused(deps, parse(addressParams, req.params).address, false));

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
