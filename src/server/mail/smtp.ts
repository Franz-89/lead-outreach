import nodemailer from 'nodemailer';
import type { MailboxLocal } from '../config/local-settings.js';

export type SmtpEnvelope = {
  from: string;
  to: string;
};

export class SmtpSender {
  /** Sends a prebuilt raw message. A transport is created per call and closed afterwards. */
  async send(mailbox: MailboxLocal, password: string, raw: Buffer, envelope: SmtpEnvelope): Promise<void> {
    const transport = nodemailer.createTransport({
      host: mailbox.smtpHost,
      port: mailbox.smtpPort,
      secure: mailbox.smtpPort === 465,
      auth: { user: mailbox.address, pass: password },
    });
    try {
      await transport.sendMail({ envelope, raw });
    } finally {
      transport.close();
    }
  }
}
