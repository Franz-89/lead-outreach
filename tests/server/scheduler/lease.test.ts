import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupServer } from 'msw/node';
import { DateTime } from 'luxon';
import { JiraClient } from '../../../src/server/jira/client.js';
import { LeaseManager, RENEW_INTERVAL_MS } from '../../../src/server/scheduler/lease.js';
import { createFakeJira } from '../../helpers/fake-jira.js';

const BASE = 'https://example.atlassian.net';
const server = setupServer();
let fake = createFakeJira(BASE);
const client = new JiraClient(BASE, 'me@example.com', 'secret-token');

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
beforeEach(() => {
  fake = createFakeJira(BASE);
  server.use(...fake.handlers);
});
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const A = { id: 'machine-a', name: 'PC-A' };
const B = { id: 'machine-b', name: 'PC-B' };
const T0 = DateTime.fromISO('2026-12-07T10:00:00Z', { zone: 'utc' });
const sleeps: number[] = [];
const sleep = async (ms: number) => {
  sleeps.push(ms);
};

function mgr(machine = A, now = T0) {
  return new LeaseManager(client, 'LO', machine, { sleep, now: () => now });
}

function setupConfigIssue() {
  const issue = fake.addIssue('LO', '[Lead Outreach] Configurazione', ['lead-outreach-config']);
  return issue;
}

function writeLease(machine: { id: string; name: string }, expiresAt: DateTime) {
  const issue = fake.find('LO-1')!;
  issue.properties.set('lead-outreach.lease', {
    machineId: machine.id,
    machineName: machine.name,
    expiresAt: expiresAt.toUTC().toISO(),
    acquiredAt: expiresAt.minus({ minutes: 10 }).toUTC().toISO(),
  });
}

beforeEach(() => {
  sleeps.length = 0;
  setupConfigIssue();
});

describe('LeaseManager', () => {
  it('acquires an absent lease, waits 2s, and confirms', async () => {
    expect(await mgr(A).tryAcquire(T0)).toBe(true);
    expect(sleeps).toEqual([2000]);
    const info = await mgr(A).holder();
    expect(info?.machineId).toBe('machine-a');
    expect(info?.machineName).toBe('PC-A');
    expect(DateTime.fromISO(info!.expiresAt).toMillis()).toBe(T0.plus({ minutes: 10 }).toMillis());
  });

  it('refuses a valid lease held by another machine', async () => {
    await mgr(A).tryAcquire(T0);
    expect(await mgr(B).tryAcquire(T0.plus({ minutes: 1 }))).toBe(false);
  });

  it('refuses a lease expired for only 10 minutes', async () => {
    writeLease(A, T0);
    expect(await mgr(B).tryAcquire(T0.plus({ minutes: 10 }))).toBe(false);
    expect((await mgr(B).holder())?.machineId).toBe('machine-a');
  });

  it('takes a lease expired for 16 minutes', async () => {
    writeLease(A, T0);
    expect(await mgr(B).tryAcquire(T0.plus({ minutes: 16 }))).toBe(true);
    expect((await mgr(B).holder())?.machineId).toBe('machine-b');
  });

  it('takes it exactly at 15 minutes after expiry', async () => {
    writeLease(A, T0);
    expect(await mgr(B).tryAcquire(T0.plus({ minutes: 15 }))).toBe(true);
  });

  it('re-acquires its own lease', async () => {
    writeLease(A, T0.plus({ minutes: 5 }));
    expect(await mgr(A).tryAcquire(T0)).toBe(true);
  });

  it('returns false when the re-read shows another machine (concurrent write)', async () => {
    const racing = new LeaseManager(client, 'LO', A, {
      now: () => T0,
      sleep: async () => {
        writeLease(B, T0.plus({ minutes: 10 }));
      },
    });
    expect(await racing.tryAcquire(T0)).toBe(false);
  });

  it('treats an invalid lease value as expired', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fake.find('LO-1')!.properties.set('lead-outreach.lease', { nonsense: 'secret-marker' });
    expect(await mgr(A).holder()).toBeNull();
    expect(await mgr(A).tryAcquire(T0)).toBe(true);
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-marker');
    warn.mockRestore();
  });

  it('does nothing when the config issue does not exist', async () => {
    fake.issues.length = 0;
    expect(await mgr(A).tryAcquire(T0)).toBe(false);
    expect(await mgr(A).holder()).toBeNull();
    expect(fake.issues).toHaveLength(0);
  });

  it('renews only when ours, extending to now + 10 minutes', async () => {
    await mgr(A).tryAcquire(T0);
    const later = T0.plus({ minutes: 3 });
    expect(await mgr(A).renew(later)).toBe(true);
    expect(DateTime.fromISO((await mgr(A).holder())!.expiresAt).toMillis()).toBe(
      later.plus({ minutes: 10 }).toMillis(),
    );
    expect(await mgr(B).renew(later)).toBe(false);
    expect((await mgr(A).holder())?.machineId).toBe('machine-a');
    expect(RENEW_INTERVAL_MS).toBe(180_000);
  });

  it('renew returns false when no lease exists', async () => {
    expect(await mgr(A).renew(T0)).toBe(false);
    expect(await mgr(A).holder()).toBeNull();
  });

  it('hands over only from the current holder; target then confirms via tryAcquire', async () => {
    await mgr(A).tryAcquire(T0);
    expect(await mgr(B).handOver('machine-b', 'PC-B')).toBe(false);
    expect(await mgr(A).handOver('machine-b', 'PC-B')).toBe(true);
    expect((await mgr(A).holder())?.machineId).toBe('machine-b');
    expect(await mgr(B).tryAcquire(T0)).toBe(true);
  });

  it('non-holder cannot hand over within 15 minutes of expiry', async () => {
    writeLease(B, T0);
    expect(await mgr(A, T0.plus({ minutes: 1 })).handOver('machine-a', 'PC-A')).toBe(false);
    expect((await mgr(A).holder())?.machineId).toBe('machine-b');
  });

  it('non-holder can hand over 16 minutes after expiry', async () => {
    writeLease(B, T0);
    expect(await mgr(A, T0.plus({ minutes: 16 })).handOver('machine-a', 'PC-A')).toBe(true);
    expect((await mgr(A).holder())?.machineId).toBe('machine-a');
  });

  it('hands over when there is no lease', async () => {
    expect(await mgr(A).handOver('machine-b', 'PC-B')).toBe(true);
    expect((await mgr(A).holder())?.machineId).toBe('machine-b');
  });

  it('renew returns false when overwritten between write and re-read', async () => {
    await mgr(A).tryAcquire(T0);
    const original = client.setProperty.bind(client);
    const spy = vi.spyOn(client, 'setProperty').mockImplementation(async (k, p, v) => {
      await original(k, p, v);
      writeLease(B, T0.plus({ minutes: 20 }));
    });
    expect(await mgr(A).renew(T0.plus({ minutes: 3 }))).toBe(false);
    spy.mockRestore();
  });

  it('releases only when ours', async () => {
    await mgr(A).tryAcquire(T0);
    await mgr(B).release();
    expect((await mgr(A).holder())?.machineId).toBe('machine-a');
    await mgr(A).release();
    expect(await mgr(A).holder()).toBeNull();
  });
});
