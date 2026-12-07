import { and, eq } from 'drizzle-orm';
import type { SettingsStore, SpaceControl, SpaceState } from '../api/deps.js';
import type { Machine } from '../config/machine.js';
import { readDraft } from '../conversations/drafts.js';
import type { Db } from '../db/index.js';
import { leadsCache, queue } from '../db/schema.js';
import type { JiraClient } from '../jira/client.js';
import { readSpaceConfig, writeSpaceConfig } from '../jira/space-config.js';
import { LeaseManager } from '../scheduler/lease.js';


/**
 * `SpaceControl` for mock mode: the same lease rules as the real runtime (it uses the real `LeaseManager`
 * against the fake Jira), the pause in the shared configuration (as the real runtime), a hand-over flag kept in the
 * settings, and a `requeue` that only adds
 * the approved replies to the queue table. Nothing is ever sent.
 */
export class MockControl implements SpaceControl {
  constructor(
    private readonly client: JiraClient,
    private readonly machine: Machine,
    private readonly settings: SettingsStore,
    private readonly db: Db,
  ) {}

  private lease(spaceKey: string): LeaseManager {
    return new LeaseManager(this.client, spaceKey, this.machine, { sleep: async () => undefined });
  }

  async state(spaceKey: string): Promise<SpaceState> {
    const lease = await this.lease(spaceKey).holder();
    const s = this.settings.load();
    return {
      lease,
      heldByThisPc: lease !== null && lease.machineId === this.machine.id && new Date(lease.expiresAt) > new Date(),
      paused: (await readSpaceConfig(this.client, spaceKey))?.paused ?? false,
      handedOver: (s.handedOverSpaces ?? []).includes(spaceKey),
    };
  }

  private flag(key: 'handedOverSpaces', spaceKey: string, on: boolean): void {
    const s = this.settings.load();
    const rest = (s[key] ?? []).filter((k) => k !== spaceKey);
    this.settings.save({ ...s, [key]: on ? [...rest, spaceKey] : rest });
  }

  async takeLease(spaceKey: string): Promise<{ ok: boolean; state: SpaceState }> {
    const ok = await this.lease(spaceKey).tryAcquire();
    if (ok) this.flag('handedOverSpaces', spaceKey, false);
    return { ok, state: await this.state(spaceKey) };
  }

  async releaseLease(spaceKey: string, target?: { machineId: string; machineName?: string }): Promise<{ ok: boolean; state: SpaceState }> {
    const before = await this.state(spaceKey);
    if (!before.heldByThisPc) return { ok: false, state: before };
    this.flag('handedOverSpaces', spaceKey, true);
    if (target) await this.lease(spaceKey).handOver(target.machineId, target.machineName ?? '');
    else await this.lease(spaceKey).release();
    return { ok: true, state: await this.state(spaceKey) };
  }

  private async setPaused(spaceKey: string, paused: boolean): Promise<void> {
    const cfg = await readSpaceConfig(this.client, spaceKey);
    if (cfg) await writeSpaceConfig(this.client, spaceKey, { ...cfg, paused });
  }
  async pause(spaceKey: string): Promise<void> {
    await this.setPaused(spaceKey, true);
  }
  async resume(spaceKey: string): Promise<void> {
    await this.setPaused(spaceKey, false);
  }
  async refreshSpace(): Promise<void> {}
  async reload(): Promise<void> {}

  /** Approved replies enter the queue, so that approving in the UI visibly changes the queue page. */
  async requeue(spaceKey: string): Promise<void> {
    const rows = this.db.select().from(leadsCache).where(and(eq(leadsCache.spaceKey, spaceKey), eq(leadsCache.outreachStatus, 'da approvare'))).all();
    for (const row of rows) {
      const draft = await readDraft(this.client, row.issueKey);
      if (!draft?.approved) continue;
      const pending = this.db
        .select()
        .from(queue)
        .where(and(eq(queue.issueKey, row.issueKey), eq(queue.kind, 'reply'), eq(queue.state, 'pending')))
        .get();
      if (pending) continue;
      this.db
        .insert(queue)
        .values({ spaceKey, issueKey: row.issueKey, kind: 'reply', dueAt: new Date(Date.now() + 12 * 60_000).toISOString(), payload: { mailbox: draft.mailbox } })
        .run();
    }
  }
}
