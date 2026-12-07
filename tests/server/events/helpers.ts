import type { WebhookConfig, WebhookTimer } from '../../../src/server/events/webhooks.js';

/** A timer that never waits: tests fire the pending timers by hand. */
export class FakeTimer implements WebhookTimer {
  pending: { id: number; fn: () => void; ms: number }[] = [];
  /** Delays of every timer fired by `runAll`, in order. */
  fired: number[] = [];
  private next = 1;
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.pending.push({ id, fn, ms });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.pending = this.pending.filter((t) => t.id !== handle);
  }
  /** Lets promise continuations run (fetch fakes, awaits). */
  async settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  }
  /** Fires the pending timers one at a time until none is left. */
  async runAll(): Promise<void> {
    await this.settle();
    while (this.pending.length > 0) {
      const t = this.pending.shift()!;
      this.fired.push(t.ms);
      t.fn();
      await this.settle();
    }
  }
}

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal | undefined;
}

/** A fetch stand-in: answers with the queued statuses (the last one repeats) and records every call. */
export function fakeFetch(statuses: number[] = [200]) {
  const calls: FetchCall[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string>) },
      body: String(init?.body ?? ''),
      signal: init?.signal ?? undefined,
    });
    const status = statuses[Math.min(calls.length - 1, statuses.length - 1)]!;
    return new Response(null, { status });
  }) as typeof fetch;
  return { fn, calls };
}

export const hook = (patch: Partial<WebhookConfig> = {}): WebhookConfig => ({
  id: 'wh_test000001',
  url: 'https://hooks.example.test/in',
  secretKey: 'webhook:wh_test000001',
  events: ['draft.created', 'mailbox.blocked'],
  enabled: true,
  ...patch,
});
