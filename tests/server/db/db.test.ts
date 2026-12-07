import { describe, expect, it } from 'vitest';
import { openDb } from '../../../src/server/db/index.js';
import { sendLog, uiSeen } from '../../../src/server/db/schema.js';

const TABLES = ['leads_cache', 'send_log', 'inbound_log', 'queue', 'health_checks', 'ui_seen'];

function sendRow(messageId: string) {
  return {
    mailbox: 'a@example.test',
    spaceKey: 'SP',
    issueKey: 'SP-1',
    recipient: 'b@example.test',
    messageId,
    kind: 'first' as const,
    sentAt: '2026-01-01T00:00:00.000Z',
    result: 'sent' as const,
  };
}

describe('openDb', () => {
  it('creates all tables by applying migrations', () => {
    const db = openDb(':memory:');
    const rows = db.$client
      .prepare("select name from sqlite_master where type = 'table'")
      .all() as { name: string }[];
    const names = rows.map((r) => r.name);
    for (const t of TABLES) expect(names).toContain(t);
  });

  it('rejects a second send_log row with the same messageId', () => {
    const db = openDb(':memory:');
    db.insert(sendLog).values(sendRow('<lo.x@example.test>')).run();
    expect(() => db.insert(sendLog).values(sendRow('<lo.x@example.test>')).run()).toThrow();
  });

  it('uses a composite primary key on ui_seen', () => {
    const db = openDb(':memory:');
    const row = { spaceKey: 'SP', issueKey: 'SP-1', seenAt: '2026-01-01T00:00:00.000Z' };
    db.insert(uiSeen).values(row).run();
    expect(() => db.insert(uiSeen).values(row).run()).toThrow();
  });
});
