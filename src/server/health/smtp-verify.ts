import type { MailboxLocal } from '../config/local-settings.js';
import { SmtpSender } from '../mail/smtp.js';
import type { VerifySmtp } from './service.js';

/**
 * Default `verifySmtp` for HealthService: looks the mailbox up, fetches its password
 * (from the keychain, injected by the caller) and runs `SmtpSender.verify`.
 * A missing mailbox or password is `unknown`: the preflight then stays pending.
 */
export function createSmtpVerifier(
  mailboxes: () => MailboxLocal[],
  getPassword: (address: string) => Promise<string | undefined>,
  sender: Pick<SmtpSender, 'verify'> = new SmtpSender(),
): VerifySmtp {
  return async (address) => {
    const mailbox = mailboxes().find((m) => m.address === address);
    if (!mailbox) return 'unknown';
    const password = await getPassword(address);
    if (!password) return 'unknown';
    return sender.verify(mailbox, password);
  };
}
