import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MemorySecretStore } from '../../../src/server/config/secrets.js';
import { openDb } from '../../../src/server/db/index.js';
import { webhookStatus } from '../../../src/server/db/schema.js';
import { EventBus, listEventsSince } from '../../../src/server/events/bus.js';
import { readWebhookStatus, WebhookDispatcher, type WebhookConfig } from '../../../src/server/events/webhooks.js';
import { fakeFetch, FakeTimer, hook } from './helpers.js';

const SECRET = 'a-shared-secret-0451';
const DRAFT_TEXT = 'Gentile Mario, il testo segreto della bozza non deve uscire.';

async function setup(opts: { hooks?: WebhookConfig[]; statuses?: number[]; secret?: string | null } = {}) {
  const db = openDb(':memory:');
  const secrets = new MemorySecretStore();
  if (opts.secret !== null) await secrets.set('webhook:wh_test000001', opts.secret ?? SECRET);
  const timer = new FakeTimer();
  const f = fakeFetch(opts.statuses);
  const hooks = opts.hooks ?? [hook()];
  const dispatcher = new WebhookDispatcher({
    db,
    webhooks: () => hooks,
    secrets,
    fetch: f.fn,
    timer,
    now: () => new Date('2026-12-07T10:00:00Z'),
  });
  const bus = new EventBus(db, { now: () => new Date('2026-12-07T10:00:00Z') });
  bus.subscribe((e) => dispatcher.dispatch(e));
  return { db, bus, dispatcher, timer, f, secrets };
}

describe('WebhookDispatcher', () => {
  it('posts draft.created with a signature the receiver can verify, and no draft text', async () => {
    const { bus, timer, f } = await setup();
    // A careless caller that tries to leak the draft: only identifiers and the status may be kept.
    bus.emit({ type: 'draft.created', spaceKey: 'LO', issueKey: 'LO-7', data: { status: 'da approvare', body: DRAFT_TEXT } as never });
    await timer.runAll();

    expect(f.calls).toHaveLength(1);
    const call = f.calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url).toBe('https://hooks.example.test/in');
    expect(call.headers['Content-Type']).toBe('application/json');
    const expected = `sha256=${createHmac('sha256', SECRET).update(call.body).digest('hex')}`;
    expect(call.headers['X-LeadOutreach-Signature']).toBe(expected);
    const payload = JSON.parse(call.body) as Record<string, unknown>;
    expect(payload).toMatchObject({ type: 'draft.created', spaceKey: 'LO', issueKey: 'LO-7', data: { status: 'da approvare', appUrl: expect.stringContaining('http://127.0.0.1:4780/#/') } });
    expect(call.body).not.toContain('segreto');
    expect(call.body).not.toContain(DRAFT_TEXT);
  });

  it('retries a 500 after 1 s, 10 s and 60 s, then records the failure', async () => {
    const { bus, db, timer, f } = await setup({ statuses: [500] });
    bus.emit({ type: 'mailbox.blocked', data: { mailbox: 'sender@example.com' } });
    await timer.runAll();
    // The first try plus the three retries; the waits are the ones of the spec.
    expect(f.calls).toHaveLength(4);
    expect(timer.fired).toEqual([1000, 10_000, 60_000]);
    const status = readWebhookStatus(db, 'wh_test000001');
    expect(status).toEqual({ state: 'failed', lastError: 'HTTP 500', at: '2026-12-07T10:00:00.000Z' });
    // Every retry carries the same body, so the signature stays valid.
    expect(new Set(f.calls.map((c) => c.body)).size).toBe(1);
  });

  it('stops retrying after a success and clears an earlier failure', async () => {
    const { bus, db, timer, f } = await setup({ statuses: [500, 200] });
    bus.emit({ type: 'mailbox.blocked', data: { mailbox: 'm' } });
    await timer.runAll();
    expect(f.calls).toHaveLength(2);
    expect(readWebhookStatus(db, 'wh_test000001')).toMatchObject({ state: 'ok', lastError: null });
  });

  it('does not call a disabled webhook, nor one that does not listen to the event', async () => {
    const { bus, timer, f } = await setup({ hooks: [hook({ enabled: false }), hook({ id: 'wh_other00002', secretKey: 'webhook:wh_other00002', events: ['lead.bounced'] })] });
    bus.emit({ type: 'draft.created', spaceKey: 'LO', issueKey: 'LO-1' });
    await timer.runAll();
    expect(f.calls).toHaveLength(0);
  });

  it('gives up on a request that does not answer within 10 s (AbortSignal)', async () => {
    const db = openDb(':memory:');
    const secrets = new MemorySecretStore();
    await secrets.set('webhook:wh_test000001', SECRET);
    const timer = new FakeTimer();
    const seen: AbortSignal[] = [];
    const hang = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(init!.signal!);
      return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
    }) as typeof fetch;
    const d = new WebhookDispatcher({ db, webhooks: () => [hook()], secrets, fetch: hang, timer, now: () => new Date('2026-12-07T10:00:00Z') });
    const test = d.sendTest('wh_test000001');
    await timer.settle();
    expect(timer.pending.map((t) => t.ms)).toEqual([10_000]);
    timer.pending[0]!.fn();
    const result = await test;
    expect(seen[0]!.aborted).toBe(true);
    expect(result).toEqual({ ok: false, error: 'timeout dopo 10 s' });
  });

  it('a webhook without a stored secret is not called and is reported as failed', async () => {
    const { bus, db, timer, f } = await setup({ secret: null });
    bus.emit({ type: 'draft.created', issueKey: 'LO-1' });
    await timer.runAll();
    expect(f.calls).toHaveLength(0);
    expect(readWebhookStatus(db, 'wh_test000001')).toMatchObject({ state: 'failed', lastError: 'segreto non configurato' });
  });

  it('sendTest posts a signed test event once, also to a disabled webhook, and does not store it', async () => {
    const { dispatcher, db, timer, f } = await setup({ hooks: [hook({ enabled: false })], statuses: [200] });
    const result = await dispatcher.sendTest('wh_test000001');
    await timer.settle();
    expect(result).toEqual({ ok: true, status: 200 });
    expect(f.calls).toHaveLength(1);
    const call = f.calls[0]!;
    expect(JSON.parse(call.body)).toMatchObject({ type: 'webhook.test' });
    expect(call.headers['X-LeadOutreach-Signature']).toBe(`sha256=${createHmac('sha256', SECRET).update(call.body).digest('hex')}`);
    expect(listEventsSince(db, '2000-01-01T00:00:00.000Z')).toEqual([]);
    expect(db.select().from(webhookStatus).all()).toEqual([]);
  });

  it('sendTest reports a failing endpoint without retrying', async () => {
    const { dispatcher, timer, f } = await setup({ statuses: [502] });
    expect(await dispatcher.sendTest('wh_test000001')).toEqual({ ok: false, status: 502, error: 'HTTP 502' });
    await timer.runAll();
    expect(f.calls).toHaveLength(1);
  });

  it('stop() cancels the pending retries', async () => {
    const { bus, dispatcher, timer, f } = await setup({ statuses: [500] });
    bus.emit({ type: 'mailbox.blocked', data: { mailbox: 'm' } });
    await timer.settle();
    expect(timer.pending).toHaveLength(1);
    dispatcher.stop();
    await timer.runAll();
    expect(f.calls).toHaveLength(1);
  });
});
