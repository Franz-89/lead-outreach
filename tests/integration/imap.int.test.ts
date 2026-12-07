import { connect } from 'node:net';
import { ImapFlow } from 'imapflow';
import { describe, expect, it } from 'vitest';
import type { MailboxLocal } from '../../src/server/config/local-settings.js';
import { composeEmail } from '../../src/server/mail/compose.js';
import { ImapMailbox } from '../../src/server/mail/imap.js';

// Needs GreenMail: docker compose -f docker-compose.test.yml up -d
const greenmailUp = await new Promise<boolean>((resolve) => {
  const socket = connect({ host: '127.0.0.1', port: 3143, timeout: 1000 });
  socket.once('connect', () => (socket.destroy(), resolve(true)));
  socket.once('error', () => resolve(false));
  socket.once('timeout', () => (socket.destroy(), resolve(false)));
});

const mailbox: MailboxLocal = {
  address: 'test@example.com',
  displayName: 'Test',
  smtpHost: '127.0.0.1',
  smtpPort: 3025,
  imapHost: '127.0.0.1',
  imapPort: 3143,
  firstUseDate: '2026-01-01',
};

const mk = (subject: string) =>
  composeEmail({
    from: { address: 'test@example.com', name: 'Test' },
    to: 'test@example.com',
    subject,
    text: 'Hello',
    unsubscribeSubject: 'unsubscribe',
  });

describe.skipIf(!greenmailUp)('ImapMailbox against GreenMail', () => {
  it('appends and deletes drafts, appends to Sent, and fetches INBOX messages in uid order', async () => {
    // GreenMail starts without Sent/Drafts folders (a real IONOS mailbox has them), so create them first.
    const seeder = new ImapFlow({ host: '127.0.0.1', port: 3143, secure: false, auth: { user: 'test', pass: 'test' }, logger: false });
    await seeder.connect();
    for (const name of ['Sent', 'Drafts']) {
      try {
        await seeder.mailboxCreate(name);
      } catch {
        // already exists from a previous run
      }
    }
    const box = new ImapMailbox(mailbox, 'test', { authUser: 'test' });
    await box.connect();
    try {
      // Draft round trip.
      const draft = await mk('draft-test');
      const draftUid = await box.appendToDrafts(draft.raw);
      expect(draftUid).toBeGreaterThan(0);
      await box.deleteDraft(draftUid);

      // Sent copy.
      await box.appendToSent((await mk('sent-test')).raw);

      // INBOX: seed two messages through a raw IMAP append, then read them back.
      const first = await seeder.append('INBOX', (await mk('in-1')).raw);
      const second = await seeder.append('INBOX', (await mk('in-2')).raw);
      await seeder.logout();
      if (!first || !second || !first.uid || !second.uid) throw new Error('seeding failed');
      const [firstUid, secondUid] = [first.uid, second.uid];

      const got: { uid: number; raw: Buffer }[] = [];
      for await (const m of box.fetchSince(firstUid - 1)) {
        got.push(m);
        // Must not deadlock on the INBOX lock.
        if (got.length === 1) await box.deleteDraft(await box.appendToDrafts((await mk('in-loop')).raw));
      }
      const uids = got.map((m) => m.uid);
      expect(uids).toEqual([...uids].sort((a, b) => a - b));
      expect(uids).toContain(firstUid);
      expect(uids).toContain(secondUid);
      expect(got.find((m) => m.uid === secondUid)?.raw.toString()).toContain('Subject: in-2');

      const none: number[] = [];
      for await (const m of box.fetchSince(secondUid)) none.push(m.uid);
      expect(none.filter((u) => u <= secondUid)).toEqual([]);
    } finally {
      await seeder.logout().catch(() => undefined);
      await box.close();
    }
  });

  it('starts the cursor from SEARCH SINCE and reads in batches, oversized messages as headers only', async () => {
    const seeder = new ImapFlow({ host: '127.0.0.1', port: 3143, secure: false, auth: { user: 'test', pass: 'test' }, logger: false });
    await seeder.connect();
    const box = new ImapMailbox(mailbox, 'test', { authUser: 'test', batchSize: 2, maxMessageBytes: 2000 });
    await box.connect();
    try {
      const appended: number[] = [];
      for (const subject of ['b-1', 'b-2', 'b-3']) {
        const res = await seeder.append('INBOX', (await mk(subject)).raw);
        if (!res || !res.uid) throw new Error('seeding failed');
        appended.push(res.uid);
      }
      const big = await composeEmail({
        from: { address: 'test@example.com', name: 'Test' },
        to: 'test@example.com',
        subject: 'b-big',
        text: 'x'.repeat(5000),
        unsubscribeSubject: 'unsubscribe',
      });
      const bigRes = await seeder.append('INBOX', big.raw);
      if (!bigRes || !bigRes.uid) throw new Error('seeding failed');
      const last = bigRes.uid;

      // Nothing received in the future: the cursor starts at the newest message.
      expect(await box.startUid(new Date(Date.now() + 3 * 24 * 60 * 60 * 1000))).toBe(last);
      // Everything since yesterday: the cursor starts below the oldest message of that range.
      const start = await box.startUid(new Date(Date.now() - 24 * 60 * 60 * 1000));
      expect(start).toBeLessThan(appended[0]!);

      const got: { uid: number; raw: Buffer; oversized?: true }[] = [];
      for await (const m of box.fetchSince(appended[0]! - 1)) got.push(m);
      expect(got.map((m) => m.uid)).toEqual([...appended, last]);
      const oversized = got.find((m) => m.uid === last)!;
      expect(oversized.oversized).toBe(true);
      expect(oversized.raw.toString()).toContain('Subject: b-big');
      expect(oversized.raw.toString()).not.toContain('xxxxxxxxxx');
      expect(got.filter((m) => m.oversized)).toHaveLength(1);
    } finally {
      await seeder.logout().catch(() => undefined);
      await box.close();
    }
  });
});
