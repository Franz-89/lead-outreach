import { and, asc, eq, inArray } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { leadsCache, queue } from '../db/schema.js';
import { readSpaceConfig } from '../jira/space-config.js';
import type { ApiDeps } from './deps.js';
import { parse, spaceKeyParams } from './errors.js';

export const queueRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get('/spaces/:key/queue', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      const [state, cfg] = await Promise.all([deps.runtime.state(key), readSpaceConfig(deps.jira(), key).catch(() => null)]);
      const rows = deps.db
        .select()
        .from(queue)
        .where(and(eq(queue.spaceKey, key), inArray(queue.state, ['pending', 'claimed'])))
        .orderBy(asc(queue.dueAt), asc(queue.id))
        .all();
      const leads = new Map(
        deps.db.select().from(leadsCache).where(eq(leadsCache.spaceKey, key)).all().map((l) => [l.issueKey, l]),
      );
      return {
        paused: state.paused,
        heldByThisPc: state.heldByThisPc,
        handedOver: state.handedOver ?? false,
        items: rows.map((r) => {
          const lead = leads.get(r.issueKey);
          const mailbox = (r.payload as { mailbox?: string } | null)?.mailbox ?? cfg?.mailbox ?? null;
          return {
            id: r.id,
            issueKey: r.issueKey,
            kind: r.kind,
            dueAt: r.dueAt,
            state: r.state,
            mailbox,
            email: lead?.email ?? null,
            name: [lead?.firstName, lead?.lastName].filter(Boolean).join(' ') || null,
            company: lead?.company ?? null,
          };
        }),
      };
    });
  };
