import { ImapFlow } from 'imapflow';
import type { MailboxLocal } from '../config/local-settings.js';

export interface ImapMailboxOptions {
  /** Login name when it differs from the mailbox address. */
  authUser?: string;
  /** TLS on connect. Defaults to true for port 993. */
  secure?: boolean;
  /** Messages downloaded per batch (the INBOX lock is released between batches). Defaults to 50. */
  batchSize?: number;
  /** Larger messages are not downloaded, only their headers. Defaults to 10 MB. */
  maxMessageBytes?: number;
}

export interface FetchedMessage {
  uid: number;
  /** The whole message, or only its header block when `oversized`. */
  raw: Buffer;
  oversized?: true;
}

const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
const BATCH_SIZE = 50;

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
   * The uid to read after for a mailbox seen for the first time: just below the first INBOX message received
   * since `since` (SEARCH SINCE, day granularity), else the newest uid (nothing to read yet).
   */
  async startUid(since: Date): Promise<number> {
    const client = this.requireClient();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const found = (await client.search({ since }, { uid: true })) || [];
      if (found.length > 0) return Math.min(...found) - 1;
      return Math.max(0, (client.mailbox ? client.mailbox.uidNext : 1) - 1);
    } finally {
      lock.release();
    }
  }

  /**
   * Messages in INBOX with uid greater than `uid`, in uid order, downloaded in batches. The INBOX lock is
   * released before each batch is yielded, so callers may append or delete while iterating. Messages over
   * the size limit come with their headers only and `oversized: true`.
   */
  async *fetchSince(uid: number): AsyncIterable<FetchedMessage> {
    const client = this.requireClient();
    const maxBytes = this.opts.maxMessageBytes ?? MAX_MESSAGE_BYTES;
    const batchSize = this.opts.batchSize ?? BATCH_SIZE;
    let listed: { uid: number; size: number }[];
    {
      const lock = await client.getMailboxLock('INBOX');
      try {
        // `N:*` always includes the last message even when its uid is below N, hence the filter.
        listed = (await client.fetchAll(`${uid + 1}:*`, { uid: true, size: true }, { uid: true }))
          .filter((m) => m.uid > uid)
          .map((m) => ({ uid: m.uid, size: m.size ?? 0 }))
          .sort((a, b) => a.uid - b.uid);
      } finally {
        lock.release();
      }
    }
    for (let i = 0; i < listed.length; i += batchSize) {
      const batch = listed.slice(i, i + batchSize);
      const messages: FetchedMessage[] = [];
      const lock = await client.getMailboxLock('INBOX');
      try {
        for (const m of batch) {
          if (m.size > maxBytes) {
            console.warn(`IMAP: uid ${m.uid} is larger than ${maxBytes} bytes, reading its headers only`);
            const msg = await client.fetchOne(String(m.uid), { headers: true, uid: true }, { uid: true });
            if (msg && msg.headers) messages.push({ uid: msg.uid, raw: msg.headers, oversized: true });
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
