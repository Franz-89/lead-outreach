import { describe, expect, it } from 'vitest';
import { EventBus, listEventsSince, pruneEvents, emitLeadTransition } from '../../../src/server/events/bus.js';
import { openDb } from '../../../src/server/db/index.js';
import { events } from '../../../src/server/db/schema.js';

const T = (iso: string) => () => new Date(iso);

describe('EventBus', () => {
  it('stores the event with identifiers and an appUrl, and tells the subscribers', () => {
    const db = openDb(':memory:');
    const bus = new EventBus(db, { now: T('2026-12-07T10:00:00Z') });
    const seen: unknown[] = [];
    bus.subscribe((e) => seen.push(e));
    const stored = bus.emit({ type: 'draft.created', spaceKey: 'LO', issueKey: 'LO-7', data: { status: 'da approvare' } });
    expect(stored).toMatchObject({
      type: 'draft.created',
      spaceKey: 'LO',
      issueKey: 'LO-7',
      at: '2026-12-07T10:00:00.000Z',
      data: { status: 'da approvare', appUrl: 'http://127.0.0.1:4780/#/spazi/LO/conversazioni/LO-7' },
    });
    expect(seen).toEqual([stored]);
    expect(db.select().from(events).all()).toHaveLength(1);
  });

  it('a mailbox event links to the app home and carries only the mailbox id', () => {
    const db = openDb(':memory:');
    const bus = new EventBus(db);
    const e = bus.emit({ type: 'mailbox.blocked', data: { mailbox: 'sender@example.com' } });
    expect(e.data).toEqual({ mailbox: 'sender@example.com', appUrl: 'http://127.0.0.1:4780/#/' });
  });

  it('the appUrl follows the PORT the app listens on', () => {
    const before = process.env.PORT;
    process.env.PORT = '5123';
    try {
      const bus = new EventBus(openDb(':memory:'));
      const e = bus.emit({ type: 'draft.created', spaceKey: 'LO', issueKey: 'LO-7', data: {} });
      expect(e.data).toMatchObject({ appUrl: 'http://127.0.0.1:5123/#/spazi/LO/conversazioni/LO-7' });
    } finally {
      if (before === undefined) delete process.env.PORT;
      else process.env.PORT = before;
    }
  });

  it('a throwing subscriber does not lose the event nor stop the others', () => {
    const db = openDb(':memory:');
    const bus = new EventBus(db);
    const seen: unknown[] = [];
    bus.subscribe(() => {
      throw new Error('boom');
    });
    bus.subscribe((e) => seen.push(e));
    bus.emit({ type: 'lead.bounced', spaceKey: 'LO', issueKey: 'LO-1' });
    expect(seen).toHaveLength(1);
    expect(db.select().from(events).all()).toHaveLength(1);
  });
});

describe('listEventsSince (the feed of get_updates)', () => {
  it('returns only the events after `since`, oldest first, with the webhook format', () => {
    const db = openDb(':memory:');
    let now = '2026-12-07T10:00:00Z';
    const bus = new EventBus(db, { now: () => new Date(now) });
    bus.emit({ type: 'draft.created', spaceKey: 'LO', issueKey: 'LO-1' });
    now = '2026-12-07T11:00:00Z';
    bus.emit({ type: 'lead.bounced', spaceKey: 'LO', issueKey: 'LO-2' });
    now = '2026-12-07T12:00:00Z';
    bus.emit({ type: 'lead.unsubscribed', spaceKey: 'XX', issueKey: 'XX-3' });

    const after = listEventsSince(db, '2026-12-07T10:00:00.000Z');
    expect(after.map((e) => e.type)).toEqual(['lead.bounced', 'lead.unsubscribed']);
    expect(after[0]).toMatchObject({ id: expect.any(Number), type: 'lead.bounced', at: '2026-12-07T11:00:00.000Z', spaceKey: 'LO', issueKey: 'LO-2' });
    expect(listEventsSince(db, '2026-12-07T10:00:00.000Z', { spaceKey: 'XX' }).map((e) => e.issueKey)).toEqual(['XX-3']);
    expect(listEventsSince(db, '2026-12-07T10:00:00.000Z', { limit: 1 })).toHaveLength(1);
    expect(listEventsSince(db, '2026-12-08T00:00:00.000Z')).toEqual([]);
  });

  it('rejects a `since` that is not an ISO date', () => {
    expect(() => listEventsSince(openDb(':memory:'), 'yesterday')).toThrow(/ISO/);
  });
});

describe('pruneEvents', () => {
  it('deletes events older than 30 days and keeps the rest', () => {
    const db = openDb(':memory:');
    let now = '2026-10-01T10:00:00Z';
    const bus = new EventBus(db, { now: () => new Date(now) });
    bus.emit({ type: 'draft.created', issueKey: 'LO-1' });
    now = '2026-11-20T10:00:00Z';
    bus.emit({ type: 'draft.created', issueKey: 'LO-2' });
    expect(pruneEvents(db, new Date('2026-12-07T10:00:00Z'))).toBe(1);
    expect(db.select().from(events).all().map((e) => e.issueKey)).toEqual(['LO-2']);
  });
});

describe('emitLeadTransition', () => {
  const run = (from: string | null | undefined, to: string) => {
    const db = openDb(':memory:');
    const bus = new EventBus(db);
    emitLeadTransition(bus, { spaceKey: 'LO', issueKey: 'LO-1', from, to });
    return db.select().from(events).all().map((e) => e.type);
  };
  it('emits for the four statuses that have an event, only when the status really changed', () => {
    expect(run('in conversazione', 'richiede attenzione')).toEqual(['conversation.needs_attention']);
    expect(run('in conversazione', 'conclusa')).toEqual(['conversation.concluded']);
    expect(run('in conversazione', 'disiscritto')).toEqual(['lead.unsubscribed']);
    expect(run('primo contatto inviato', 'rimbalzato')).toEqual(['lead.bounced']);
    expect(run(undefined, 'rimbalzato')).toEqual(['lead.bounced']);
    expect(run('richiede attenzione', 'richiede attenzione')).toEqual([]);
    expect(run('primo contatto inviato', 'da approvare')).toEqual([]);
  });
  it('is a no-op without a bus', () => {
    expect(() => emitLeadTransition(undefined, { spaceKey: 'LO', issueKey: 'LO-1', from: null, to: 'conclusa' })).not.toThrow();
  });
});
