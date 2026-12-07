import type { MailboxLocal } from '../config/local-settings.js';
import type { HealthService } from './service.js';

export const DNS_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface Scheduler {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const realScheduler: Scheduler = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
};

export interface HealthLoopOptions {
  scheduler?: Scheduler;
  spamhaus?: boolean;
  onError?: (err: unknown) => void;
  /** Runs a pass as work somebody can wait for (the Runtime's `idle()`); default: fire and forget. */
  track?: (run: () => Promise<void>) => void;
}

/** DNS and DNSBL checks at start and every 24 h; bounce rate on demand after each send or bounce. */
export class HealthLoop {
  private timer: unknown;
  private readonly scheduler: Scheduler;

  constructor(
    private readonly service: HealthService,
    private readonly mailboxes: () => MailboxLocal[],
    private readonly options: HealthLoopOptions = {},
  ) {
    this.scheduler = options.scheduler ?? realScheduler;
  }

  /** One full pass over every mailbox. A failing mailbox does not stop the others. */
  async runOnce(): Promise<void> {
    for (const mailbox of this.mailboxes()) {
      try {
        await this.service.runDnsChecks(mailbox, { spamhaus: this.options.spamhaus });
        this.service.recomputeBounce(mailbox.address);
      } catch (err) {
        this.options.onError?.(err);
      }
    }
  }

  /** Call after every send and every detected bounce. */
  onSendOrBounce(mailbox: string): void {
    this.service.recomputeBounce(mailbox);
  }

  private trigger(): void {
    const run = () => this.runOnce();
    if (this.options.track) this.options.track(run);
    else void run();
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.trigger();
    this.timer = this.scheduler.setInterval(() => this.trigger(), DNS_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer === undefined) return;
    this.scheduler.clearInterval(this.timer);
    this.timer = undefined;
  }
}
