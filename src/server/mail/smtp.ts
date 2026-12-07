import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import type { MailboxLocal } from '../config/local-settings.js';

export type SmtpEnvelope = {
  from: string;
  to: string;
};

export type SmtpVerdict = 'ok' | 'fail' | 'unknown';

export interface VerifiableTransport {
  verify(): Promise<unknown>;
  close(): void;
}

export class SmtpSender {
  constructor(
    private readonly createTransport: (options: SMTPTransport.Options) => VerifiableTransport = (o) =>
      nodemailer.createTransport(o),
  ) {}

  /** Connects and logs in without sending. Rejected credentials = fail; network/timeout errors = unknown. */
  async verify(mailbox: MailboxLocal, password: string): Promise<SmtpVerdict> {
    const transport = this.createTransport({
      host: mailbox.smtpHost,
      port: mailbox.smtpPort,
      secure: mailbox.smtpPort === 465,
      auth: { user: mailbox.address, pass: password },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 20_000,
    });
    try {
      await transport.verify();
      return 'ok';
    } catch (err) {
      const e = err as { code?: unknown; responseCode?: unknown };
      return e.code === 'EAUTH' || e.responseCode === 535 ? 'fail' : 'unknown';
    } finally {
      transport.close();
    }
  }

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
