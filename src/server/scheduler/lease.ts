import { DateTime } from 'luxon';
import { z } from 'zod';
import type { JiraClient } from '../jira/client.js';
import { findConfigIssue } from '../jira/space-config.js';
import type { Machine } from '../config/machine.js';

const LEASE_PROPERTY = 'lead-outreach.lease';
const LEASE_DURATION_MS = 10 * 60 * 1000;
const TAKEOVER_GRACE_MS = 15 * 60 * 1000;
const CONFIRM_DELAY_MS = 2000;

/** The runtime renews the lease this often (scheduled elsewhere; no timers here). */
export const RENEW_INTERVAL_MS = 3 * 60 * 1000;

const leaseSchema = z.object({
  machineId: z.string().min(1),
  machineName: z.string(),
  expiresAt: z.iso.datetime({ offset: true }),
  acquiredAt: z.iso.datetime({ offset: true }),
});
export type LeaseInfo = z.infer<typeof leaseSchema>;

export interface LeaseOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => DateTime;
}

/**
 * Per-space sending lease stored as an issue property on the space's config issue.
 * Only the holder sends. A lease is takeable once it has been expired for 15+ minutes,
 * or explicitly handed over by the holder.
 */
export class LeaseManager {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly nowFn: () => DateTime;

  constructor(
    private readonly client: JiraClient,
    private readonly spaceKey: string,
    private readonly machine: Machine,
    opts: LeaseOptions = {},
  ) {
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.nowFn = opts.now ?? (() => DateTime.utc());
  }

  async holder(): Promise<LeaseInfo | null> {
    const issueKey = await findConfigIssue(this.client, this.spaceKey);
    if (!issueKey) return null;
    return this.read(issueKey);
  }

  async tryAcquire(now: DateTime = this.nowFn()): Promise<boolean> {
    const issueKey = await findConfigIssue(this.client, this.spaceKey);
    if (!issueKey) return false;
    const current = await this.read(issueKey);
    if (current && current.machineId !== this.machine.id) {
      const takeableAt = DateTime.fromISO(current.expiresAt).toMillis() + TAKEOVER_GRACE_MS;
      if (now.toMillis() < takeableAt) return false;
    }
    await this.write(issueKey, this.machine, now, current && current.machineId === this.machine.id ? current.acquiredAt : undefined);
    await this.sleep(CONFIRM_DELAY_MS);
    const confirmed = await this.read(issueKey);
    return confirmed?.machineId === this.machine.id;
  }

  async renew(now: DateTime = this.nowFn()): Promise<boolean> {
    const issueKey = await findConfigIssue(this.client, this.spaceKey);
    if (!issueKey) return false;
    const current = await this.read(issueKey);
    if (current?.machineId !== this.machine.id) return false;
    await this.write(issueKey, this.machine, now, current.acquiredAt);
    const confirmed = await this.read(issueKey);
    return confirmed?.machineId === this.machine.id;
  }

  /** Writes the lease for another machine; allowed for the current holder, or for others once the lease is absent or expired 15+ minutes. */
  async handOver(toMachineId: string, toMachineName = ''): Promise<boolean> {
    const issueKey = await findConfigIssue(this.client, this.spaceKey);
    if (!issueKey) return false;
    const now = this.nowFn();
    const current = await this.read(issueKey);
    if (current) {
      const ours = current.machineId === this.machine.id;
      const takeableAt = DateTime.fromISO(current.expiresAt).toMillis() + TAKEOVER_GRACE_MS;
      if (!ours && now.toMillis() < takeableAt) return false;
    }
    await this.write(issueKey, { id: toMachineId, name: toMachineName }, now);
    return true;
  }

  async release(): Promise<void> {
    const issueKey = await findConfigIssue(this.client, this.spaceKey);
    if (!issueKey) return;
    const current = await this.read(issueKey);
    if (current?.machineId !== this.machine.id) return;
    await this.client.deleteProperty(issueKey, LEASE_PROPERTY);
  }

  private async read(issueKey: string): Promise<LeaseInfo | null> {
    const raw = await this.client.getProperty<unknown>(issueKey, LEASE_PROPERTY);
    if (raw === null) return null;
    const parsed = leaseSchema.safeParse(raw);
    if (!parsed.success) {
      console.warn(`Ignoring invalid sending lease value on space ${this.spaceKey}`);
      return null;
    }
    return parsed.data;
  }

  private async write(issueKey: string, target: Machine, now: DateTime, acquiredAt?: string): Promise<void> {
    const value: LeaseInfo = {
      machineId: target.id,
      machineName: target.name,
      expiresAt: now.plus({ milliseconds: LEASE_DURATION_MS }).toUTC().toISO()!,
      acquiredAt: acquiredAt ?? now.toUTC().toISO()!,
    };
    await this.client.setProperty(issueKey, LEASE_PROPERTY, value);
  }
}
