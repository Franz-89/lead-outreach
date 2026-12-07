import { ImapFlow } from 'imapflow';
import type { MailboxLocal } from '../config/local-settings.js';

export interface ImapMailboxOptions {
  /** Login name when it differs from the mailbox address. */
  authUser?: string;
  /** TLS on connect. Defaults to true for port 993. */
  secure?: boolean;
}

export interface FetchedMessage {
  uid: number;
  raw: Buffer;
}

const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;

const FALLBACKS = {
  sent: ['Inviati', 'Sent'],
  drafts: ['Bozze', 'Drafts'],
} as const;

/** IMAP access to one mailbox. The password is only handed to the client, never stored or logged. */
export class ImapMailbox {
  private client: ImapFlow | undefined;
  private readonly folders = new Map<'sent' | 'drafts', string>();

  constructor(
    private readonly mailbox: MailboxLocal,
    private readonly password: string,
    private readonly opts: ImapMailboxOptions = {},
  ) {}

  async connect(): Promise<void> {
    const client = new ImapFlow({
      host: this.mailbox.imapHost,
      port: this.mailbox.imapPort,
      secure: this.opts.secure ?? this.mailbox.imapPort === 993,
      auth: { user: this.opts.authUser ?? this.mailbox.address, pass: this.password },
      logger: false,
    });
    // Without a listener a dropped connection would crash the process; the next call reports it.
    client.on('error', () => undefined);
    await client.connect();
    this.client = client;
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (client?.usable) await client.logout();
  }

  /** UIDVALIDITY of the INBOX. When it changes, the uids seen so far are meaningless. */
  async uidValidity(): Promise<string | undefined> {
    const client = this.requireClient();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const box = client.mailbox;
      return box && box.uidValidity !== undefined ? String(box.uidValidity) : undefined;
    } finally {
      lock.release();
    }
  }

  /**
   * Messages in INBOX with uid greater than `uid`, in uid order. The INBOX lock is released before anything
   * is yielded, so callers may append or delete while iterating. Messages over 10 MB are skipped.
   */
  async *fetchSince(uid: number): AsyncIterable<FetchedMessage> {
    const client = this.requireClient();
    const messages: FetchedMessage[] = [];
    const lock = await client.getMailboxLock('INBOX');
    try {
      // `N:*` always includes the last message even when its uid is below N, hence the filter.
      const listed = (await client.fetchAll(`${uid + 1}:*`, { uid: true, size: true }, { uid: true }))
        .filter((m) => m.uid > uid)
        .sort((a, b) => a.uid - b.uid);
      for (const m of listed) {
        if ((m.size ?? 0) > MAX_MESSAGE_BYTES) {
          console.warn(`IMAP: skipping uid ${m.uid}, message larger than ${MAX_MESSAGE_BYTES} bytes`);
          continue;
        }
        const msg = await client.fetchOne(String(m.uid), { source: true, uid: true }, { uid: true });
        if (msg && msg.source) messages.push({ uid: msg.uid, raw: msg.source });
      }
    } finally {
      lock.release();
    }
    yield* messages;
  }

  async appendToSent(raw: Buffer): Promise<void> {
    await this.append('sent', raw, ['\\Seen']);
  }

  /** Stores the message in the Drafts folder and returns its uid there. */
  async appendToDrafts(raw: Buffer): Promise<number> {
    const uid = await this.append('drafts', raw, ['\\Draft']);
    if (!uid) throw new Error('IMAP server did not report the uid of the appended draft');
    return uid;
  }

  async deleteDraft(uid: number): Promise<void> {
    const client = this.requireClient();
    const path = await this.folder('drafts');
    const lock = await client.getMailboxLock(path);
    try {
      await client.messageDelete(String(uid), { uid: true });
    } finally {
      lock.release();
    }
  }

  private async append(kind: 'sent' | 'drafts', raw: Buffer, flags: string[]): Promise<number | undefined> {
    const client = this.requireClient();
    const result = await client.append(await this.folder(kind), raw, flags);
    return result ? result.uid : undefined;
  }

  /** Special-use flag first, then the localized and English folder names. */
  private async folder(kind: 'sent' | 'drafts'): Promise<string> {
    const cached = this.folders.get(kind);
    if (cached) return cached;
    const list = await this.requireClient().list();
    const flag = kind === 'sent' ? '\\Sent' : '\\Drafts';
    const found =
      list.find((m) => m.specialUse === flag) ??
      FALLBACKS[kind].map((name) => list.find((m) => m.path.toLowerCase() === name.toLowerCase())).find(Boolean);
    if (!found) throw new Error(`IMAP folder for ${kind} not found`);
    this.folders.set(kind, found.path);
    return found.path;
  }

  private requireClient(): ImapFlow {
    if (!this.client) throw new Error('ImapMailbox is not connected');
    return this.client;
  }
}
