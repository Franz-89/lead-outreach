import { createHmac } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { WebhookLocal } from '../config/local-settings.js';
import type { SecretStore } from '../config/secrets.js';
import type { Db } from '../db/index.js';
import { webhookStatus } from '../db/schema.js';
import { appBaseUrl } from '../port.js';
import { type EventPayload } from './bus.js';

export type WebhookConfig = WebhookLocal;

export const SIGNATURE_HEADER = 'X-LeadOutreach-Signature';
export const REQUEST_TIMEOUT_MS = 10_000;
/** Waits before each retry: one try now, then three retries after 1 s, 10 s and 60 s. */
export const RETRY_DELAYS_MS: readonly number[] = [1_000, 10_000, 60_000];

/** Injectable timer: tests fire it by hand, so nothing ever waits for real. */
export interface WebhookTimer {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realTimer: WebhookTimer = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export interface DeliveryResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export interface WebhookStatusRow {
  state: 'ok' | 'failed';
  lastError: string | null;
  at: string;
}

export interface WebhookDispatcherDeps {
  db: Db;
  /** The configured webhooks, read at every delivery (the settings may change at any time). */
  webhooks: () => WebhookConfig[];
  secrets: SecretStore;
  fetch?: typeof fetch;
  timer?: WebhookTimer;
  now?: () => Date;
}

const sign = (secret: string, body: string): string => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

/** Never the URL (it may carry a token) and never the body: only what kind of failure it was. */
function failureText(err: unknown): string {
  const code = (err as { cause?: { code?: unknown }; code?: unknown } | null)?.cause?.code ?? (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? `errore di rete (${code})` : 'errore di rete';
}

export function readWebhookStatus(db: Db, webhookId: string): WebhookStatusRow | null {
  const row = db.select().from(webhookStatus).where(eq(webhookStatus.webhookId, webhookId)).get();
  return row ? { state: row.state, lastError: row.lastError, at: row.at } : null;
}

/**
 * Sends the events to the configured webhooks: a signed JSON POST, 10 s timeout, three retries after 1, 10
 * and 60 s. The outcome of the last delivery of each webhook is kept in `webhook_status` for the settings page.
 */
export class WebhookDispatcher {
  private readonly fetchFn: typeof fetch;
  private readonly timer: WebhookTimer;
  private readonly now: () => Date;
  private readonly inflight = new Set<Promise<void>>();
  private readonly sleeps = new Map<unknown, () => void>();
  private readonly controllers = new Set<AbortController>();
  private stopped = false;

  constructor(private readonly deps: WebhookDispatcherDeps) {
    this.fetchFn = deps.fetch ?? fetch;
    this.timer = deps.timer ?? realTimer;
    this.now = deps.now ?? (() => new Date());
  }

  /** Allows deliveries again after a `stop()` (the runtime can be started again). */
  start(): void {
    this.stopped = false;
  }

  /** Starts the deliveries of an event and returns at once. */
  dispatch(event: EventPayload): void {
    if (this.stopped) return;
    for (const hook of this.deps.webhooks()) {
      if (!hook.enabled || !hook.events.includes(event.type)) continue;
      const run = this.deliver(hook.id, event)
        .catch(() => undefined)
        .finally(() => this.inflight.delete(run));
      this.inflight.add(run);
    }
  }

  /** The "Invia prova" button: one signed test event, no retries, also for a disabled webhook. Not stored. */
  async sendTest(webhookId: string): Promise<DeliveryResult> {
    const hook = this.deps.webhooks().find((h) => h.id === webhookId);
    if (!hook) return { ok: false, error: 'webhook non trovato' };
    const secret = await this.deps.secrets.get(hook.secretKey);
    if (!secret) return { ok: false, error: 'segreto non configurato' };
    const event = {
      id: 0,
      type: 'webhook.test',
      at: this.now().toISOString(),
      spaceKey: null,
      issueKey: null,
      data: { appUrl: `${appBaseUrl()}/#/` },
    };
    return this.attempt(hook, secret, JSON.stringify(event), 'webhook.test');
  }

  /** Waits for the deliveries in flight (tests). */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.inflight]);
  }

  /** Cancels the pending retries and aborts the requests in flight. Events stay in SQLite. */
  stop(): void {
    this.stopped = true;
    for (const [handle, wake] of this.sleeps) {
      this.timer.clearTimeout(handle);
      wake();
    }
    this.sleeps.clear();
    for (const c of this.controllers) c.abort();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const handle = this.timer.setTimeout(() => {
        this.sleeps.delete(handle);
        resolve();
      }, ms);
      this.sleeps.set(handle, resolve);
    });
  }

  private record(webhookId: string, result: DeliveryResult): void {
    // A webhook deleted while a delivery was running must not leave a status row behind.
    if (!this.deps.webhooks().some((h) => h.id === webhookId)) return;
    const row = { webhookId, state: result.ok ? ('ok' as const) : ('failed' as const), lastError: result.ok ? null : (result.error ?? 'errore'), at: this.now().toISOString() };
    this.deps.db.insert(webhookStatus).values(row).onConflictDoUpdate({ target: webhookStatus.webhookId, set: row }).run();
  }

  private async deliver(webhookId: string, event: EventPayload): Promise<void> {
    const body = JSON.stringify(event);
    let last: DeliveryResult | undefined;
    for (let tryNo = 0; ; tryNo++) {
      // Re-read at every try: a webhook switched off or deleted meanwhile gets nothing more.
      const hook = this.deps.webhooks().find((h) => h.id === webhookId);
      if (!hook || !hook.enabled || this.stopped) return;
      const secret = await this.deps.secrets.get(hook.secretKey);
      if (!secret) {
        this.record(webhookId, { ok: false, error: 'segreto non configurato' });
        return;
      }
      last = await this.attempt(hook, secret, body, event.type);
      if (last.ok) break;
      const delay = RETRY_DELAYS_MS[tryNo];
      if (delay === undefined) break;
      await this.sleep(delay);
    }
    if (!this.stopped && last) this.record(webhookId, last);
  }

  private async attempt(hook: WebhookConfig, secret: string, body: string, type: string): Promise<DeliveryResult> {
    const controller = new AbortController();
    this.controllers.add(controller);
    let timedOut = false;
    const timeout = this.timer.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    try {
      const res = await this.fetchFn(hook.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'lead-outreach',
          'X-LeadOutreach-Event': type,
          [SIGNATURE_HEADER]: sign(secret, body),
        },
        body,
        signal: controller.signal,
        redirect: 'manual',
      });
      await res.body?.cancel().catch(() => undefined);
      return res.status >= 200 && res.status < 300 ? { ok: true, status: res.status } : { ok: false, status: res.status, error: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: timedOut ? 'timeout dopo 10 s' : this.stopped ? 'interrotto' : failureText(err) };
    } finally {
      this.timer.clearTimeout(timeout);
      this.controllers.delete(controller);
    }
  }
}
