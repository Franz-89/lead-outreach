import { connect } from 'node:net';
import { ImapFlow } from 'imapflow';
import { describe, expect, it } from 'vitest';
import type { MailboxLocal } from '../../src/server/config/local-settings.js';
import { composeEmail } from '../../src/server/mail/compose.js';
import { SmtpSender } from '../../src/server/mail/smtp.js';

// Needs GreenMail: docker compose -f docker-compose.test.yml up -d
const greenmailUp = await new Promise<boolean>((resolve) => {
  const socket = connect({ host: '127.0.0.1', port: 3025, timeout: 1000 });
  socket.once('connect', () => (socket.destroy(), resolve(true)));
  socket.once('error', () => resolve(false));
  socket.once('timeout', () => (socket.destroy(), resolve(false)));
});

// GreenMail's login is the part before the colon in greenmail.users ("test"), and SmtpSender
// authenticates as mailbox.address, so the address doubles as the login here.
const mailbox: MailboxLocal = {
  address: 'test',
  displayName: 'Test',
  smtpHost: '127.0.0.1',
  smtpPort: 3025,
  imapHost: '127.0.0.1',
  imapPort: 3143,
  firstUseDate: '2026-01-01',
};

describe.skipIf(!greenmailUp)('SmtpSender against GreenMail', () => {
  it('delivers a composed email to the recipient INBOX with the tracked Message-ID', async () => {
    const subject = `int-test ${Date.now()}`;
    const { raw, messageId } = await composeEmail({
      from: { address: 'test@example.com', name: 'Test' },
      to: 'test@example.com',
      subject,
      text: 'Hello\n\nWorld',
      unsubscribeSubject: 'unsubscribe',
    });
    await new SmtpSender().send(mailbox, 'test', raw, { from: 'test@example.com', to: 'test@example.com' });

    const client = new ImapFlow({
      host: '127.0.0.1',
      port: 3143,
      secure: false,
      auth: { user: 'test', pass: 'test' },
      logger: false,
    });
    await client.connect();
    try {
      const lock = await client.getMailboxLock('INBOX');
      try {
        let found: string | undefined;
        for (let i = 0; i < 20 && !found; i++) {
          for await (const msg of client.fetch('1:*', { envelope: true })) {
            if (msg.envelope?.subject === subject) found = msg.envelope.messageId;
          }
          if (!found) await new Promise((r) => setTimeout(r, 250));
        }
        expect(found).toBe(messageId);
      } finally {
        lock.release();
      }
    } finally {
      await client.logout();
    }
  }, 20_000);
});
