import { DateTime } from 'luxon';
import type { ZodType } from 'zod';
import { HttpError, type ApiDeps, type MailboxTestResult, type SettingsStore, type SpaceControl, type SpaceState } from './api/deps.js';
import { JobRunner, makeLanguageGate, type JobHandler, type JobType } from './ai/jobs.js';
import { AiRunner, checkAi as realCheckAi, type AiProvider, type RunOptions } from './ai/runner.js';
import { createTemplateGen, type AiLike } from './ai/template-gen.js';
import type { MailboxLocal } from './config/local-settings.js';
import type { Machine } from './config/machine.js';
import type { SecretStore } from './config/secrets.js';
import { createDraftSource, type ImapFor } from './conversations/drafts.js';
import { INBOX_INTERVAL_MS, InboxLoop, type InboxImap, type InboxMailbox } from './conversations/inbox-loop.js';
import { readOptOut } from './conversations/keywords.js';
import type { Db } from './db/index.js';
import { EventBus, pruneEvents } from './events/bus.js';
import { WebhookDispatcher, type WebhookTimer } from './events/webhooks.js';
import { systemResolver, type DnsResolver } from './health/dns-checks.js';
import { HealthLoop, type Scheduler } from './health/loop.js';
import { HealthService } from './health/service.js';
import { createSmtpVerifier } from './health/smtp-verify.js';
import { JiraClient } from './jira/client.js';
import { syncLeads } from './jira/leads.js';
import { readSpaceConfig, writeSpaceConfig } from './jira/space-config.js';
import { type SpaceConfig } from '../shared/schemas.js';
import { ImapMailbox } from './mail/imap.js';
import { SmtpSender } from './mail/smtp.js';
import { LeaseManager, RENEW_INTERVAL_MS, type LeaseOptions } from './scheduler/lease.js';
import { importSentActivity } from './scheduler/import-sends.js';
import { recoverClaims, SendLoop, type MailboxRuntime, type SpaceRuntime } from './scheduler/sender.js';
import { TemplateStore } from './templates/store.js';

export const SEND_INTERVAL_MS = 30 * 1000;
/** Leads are read from Jira into the local cache this often (spec 11). */
export const SYNC_INTERVAL_MS = 30 * 60 * 1000;
/** Events older than 30 days are deleted at startup and then this often. */
export const EVENT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

const realScheduler: Scheduler = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
};

export interface RuntimeOptions {
  db: Db;
  machine: Machine;
  secrets: SecretStore;
  settings: SettingsStore;
  now?: () => DateTime;
  /** Every timer of the runtime goes through this, so tests never run a real one. */
  scheduler?: Scheduler;
  makeJiraClient?: (baseUrl: string, email: string, token: string) => JiraClient;
  smtp?: SmtpSender;
  resolver?: DnsResolver;
  makeImap?: (mailbox: MailboxLocal, password: string) => ImapMailbox;
  makeAi?: (provider: AiProvider) => AiLike;
  checkAi?: typeof realCheckAi;
  leaseOptions?: LeaseOptions;
  /** HTTP client and timer of the outgoing webhooks (tests inject fakes: no real request, no real wait). */
  webhookFetch?: typeof fetch;
  webhookTimer?: WebhookTimer;
  onError?: (err: unknown) => void;
  onWarn?: (message: string) => void;
}

/** Everything that depends on the Jira client; rebuilt when the credentials change. */
interface Services {
  client: JiraClient;
  store: TemplateStore;
  imapFor: ImapFor;
}

interface SpaceEntry {
  space: SpaceRuntime;
  lease: LeaseManager;
  send: SendLoop;
  /** This PC holds the sending lease. */
  held: boolean;
  /** Recovery, inbox pass and queue rebuild are done: sending may start. */
  ready: boolean;
  sendTimer: unknown;
  /** The send tick in flight, if any: recovery and hand-over wait for it. */
  sending: Promise<unknown> | undefined;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Wires the engine parts together and runs them: lease renewal, recovery, inbox, send loop, lead sync,
 * health checks and AI jobs, per space this PC holds the sending lease for. Every timer is stoppable
 * with `stop()`; nothing here starts a timer before `start()`.
 */
export class Runtime implements SpaceControl {
  readonly health: HealthService;
  readonly events: EventBus;
  readonly webhooks: WebhookDispatcher;
  readonly jobs: JobRunner;
  readonly ai: AiLike;

  private readonly scheduler: Scheduler;
  private readonly smtp: SmtpSender;
  private readonly healthLoop: HealthLoop;
  private services: Services | undefined;
  private fingerprint = '';
  private readonly entries = new Map<string, SpaceEntry>();
  private inbox: InboxLoop | undefined;
  private timers: unknown[] = [];
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly busy = new Set<string>();
  private stopped = true;
  /** Serialises every inbox pass of every InboxLoop instance (the loop is recreated when the spaces change). */
  private inboxChain: Promise<unknown> = Promise.resolve();
  /** Serialises lease work: renewal, activation, explicit take and hand-over never interleave. */
  private leaseChain: Promise<unknown> = Promise.resolve();
  /**
   * Serialises the send decisions of every space (gate check to claim insert): spaces sharing a mailbox or a
   * recipient cannot both pass the gap, the caps or the same-day rule before either claimed.
   */
  private sendChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: RuntimeOptions) {
    this.scheduler = opts.scheduler ?? realScheduler;
    this.smtp = opts.smtp ?? new SmtpSender();
    const resolver = opts.resolver ?? systemResolver;
    this.events = new EventBus(opts.db, { now: () => this.now().toJSDate() });
    this.webhooks = new WebhookDispatcher({
      db: opts.db,
      webhooks: () => opts.settings.load().webhooks ?? [],
      secrets: opts.secrets,
      now: () => this.now().toJSDate(),
      ...(opts.webhookFetch ? { fetch: opts.webhookFetch } : {}),
      ...(opts.webhookTimer ? { timer: opts.webhookTimer } : {}),
    });
    this.events.subscribe((e) => this.webhooks.dispatch(e));
    this.health = new HealthService(
      opts.db,
      resolver,
      () => this.now().toJSDate(),
      createSmtpVerifier(() => opts.settings.load().mailboxes, (a) => this.password(a), this.smtp),
      this.events,
    );
    this.healthLoop = new HealthLoop(this.health, () => opts.settings.load().mailboxes, {
      scheduler: this.scheduler,
      onError: (err) => this.error(err),
      // The start and the daily pass are tracked work: `idle()` and `stop()` wait for them.
      track: (run) => void this.track(run),
    });
    this.jobs = new JobRunner(opts.db, {
      'generate-templates': this.jobHandler('generate-templates'),
      'translate-templates': this.jobHandler('translate-templates'),
      'translate-keywords': this.jobHandler('translate-keywords'),
    });
    this.ai = {
      run: <T>(prompt: string, schema: ZodType<T>, runOpts?: RunOptions) =>
        this.makeAi(opts.settings.load().ai.provider).run(prompt, schema, runOpts),
    };
  }

  // ------------------------------------------------------------ plumbing

  private now(): DateTime {
    return this.opts.now?.() ?? DateTime.utc();
  }
  private error(err: unknown): void {
    (this.opts.onError ?? ((e) => console.error('lead-outreach:', message(e))))(err);
  }
  private warn(text: string): void {
    (this.opts.onWarn ?? ((t) => console.warn(`lead-outreach: ${t}`)))(text);
  }
  private makeAi(provider: AiProvider): AiLike {
    return this.opts.makeAi ? this.opts.makeAi(provider) : new AiRunner(provider);
  }
  private async password(address: string): Promise<string | undefined> {
    return (await this.opts.secrets.get(`mailbox:${address}`)) ?? undefined;
  }
  private localMailbox(address: string): MailboxLocal | undefined {
    return this.opts.settings.load().mailboxes.find((m) => m.address.toLowerCase() === address.toLowerCase());
  }
  private makeImap(mailbox: MailboxLocal, password: string): ImapMailbox {
    return (this.opts.makeImap ?? ((m, p) => new ImapMailbox(m, p)))(mailbox, password);
  }
  private requireServices(): Services {
    if (!this.services) throw new HttpError(409, 'jira-not-configured', 'Jira non è ancora configurato');
    return this.services;
  }

  /** Runs `fn` as tracked work: errors go to `onError`, `stop()` waits for it. */
  private track(fn: () => Promise<unknown>): Promise<void> {
    const p = fn()
      .then(() => undefined)
      .catch((err: unknown) => this.error(err))
      .finally(() => this.inflight.delete(p));
    this.inflight.add(p);
    return p;
  }

  /** `track` for a timer: skipped while the previous run of the same timer is still going, and after `stop()`. */
  private tickOf(name: string, fn: () => Promise<unknown>): () => void {
    return () => {
      if (this.stopped || this.busy.has(name)) return;
      this.busy.add(name);
      void this.track(fn).finally(() => this.busy.delete(name));
    };
  }

  private leaseSerial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.leaseChain.then(fn, fn);
    this.leaseChain = run.catch(() => undefined);
    return run;
  }

  /** `leaseSerial` as tracked work, so `stop()` waits for it; keeps the result and the error of `fn`. */
  private leaseTracked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.leaseSerial(fn);
    const done = run.then(
      () => undefined,
      () => undefined,
    ).finally(() => this.inflight.delete(done));
    this.inflight.add(done);
    return run;
  }

  private sendSerial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.sendChain.then(fn, fn);
    this.sendChain = run.catch(() => undefined);
    return run;
  }

  private inboxSerial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.inboxChain.then(fn, fn);
    this.inboxChain = run.catch(() => undefined);
    return run;
  }

  private async drain(): Promise<void> {
    await Promise.allSettled([...this.inflight]);
  }

  private jobHandler(type: JobType): JobHandler {
    return (params, ctx) => {
      const { client, store } = this.requireServices();
      return createTemplateGen({ ai: this.ai, store, client, now: () => this.now().toJSDate() }).handlers[type](params, ctx);
    };
  }

  // ------------------------------------------------------------ the API's view

  apiDeps(): ApiDeps {
    const { opts } = this;
    return {
      db: opts.db,
      machine: opts.machine,
      secrets: opts.secrets,
      settings: opts.settings,
      jira: () => this.requireServices().client,
      makeJiraClient: (baseUrl, email, token) =>
        opts.makeJiraClient ? opts.makeJiraClient(baseUrl, email, token) : new JiraClient(baseUrl, email, token),
      checkAi: (provider) => (opts.checkAi ?? realCheckAi)(provider),
      testMailbox: (mailbox, password) => this.testMailbox(mailbox, password),
      health: this.health,
      jobs: this.jobs,
      ai: this.ai,
      imapFor: (address) => this.services?.imapFor(address),
      runtime: this,
      events: this.events,
      webhooks: this.webhooks,
      now: () => this.now().toJSDate(),
    };
  }

  private pruneEvents(): void {
    try {
      pruneEvents(this.opts.db, this.now().toJSDate());
    } catch (err) {
      this.error(err);
    }
  }

  private async testMailbox(mailbox: MailboxLocal, password: string): Promise<MailboxTestResult> {
    const smtp = await this.smtp.verify(mailbox, password);
    try {
      const imap = this.makeImap(mailbox, password);
      await imap.connect();
      await imap.close();
      return { smtp, imap: 'ok' };
    } catch (err) {
      return { smtp, imap: 'fail', imapError: message(err).slice(0, 200) };
    }
  }

  // ------------------------------------------------------------ lifecycle

  /** Starts the timers, then does the first pass (spaces, lease, recovery, inbox, queue). */
  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.jobs.start();
    this.webhooks.start();
    this.pruneEvents();
    this.healthLoop.start();
    this.timers.push(
      this.scheduler.setInterval(() => {
        if (!this.stopped) this.pruneEvents();
      }, EVENT_PRUNE_INTERVAL_MS),
      this.scheduler.setInterval(this.tickOf('renew', () => this.renewAll()), RENEW_INTERVAL_MS),
      this.scheduler.setInterval(this.tickOf('inbox', () => this.inboxTick()), INBOX_INTERVAL_MS),
      this.scheduler.setInterval(this.tickOf('sync', () => this.syncAll()), SYNC_INTERVAL_MS),
    );
    await this.track(() => this.rebuild());
  }

  /** Stops every timer and waits for the work in flight. Leases are left to expire (or be handed over). */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers.splice(0)) this.scheduler.clearInterval(t);
    for (const entry of this.entries.values()) this.stopSending(entry);
    this.healthLoop.stop();
    this.webhooks.stop();
    await this.jobs.stop();
    await this.drain();
  }

  /** Waits for the work in flight (tests and shutdown). */
  async idle(): Promise<void> {
    await this.drain();
  }

  /** Called after a setup change (Jira, mailboxes, space preparation). */
  async reload(): Promise<void> {
    if (this.stopped) return;
    // New credentials: nothing started with the old ones may still be sending.
    if ((await this.currentFingerprint()) !== this.fingerprint) await this.drain();
    await this.track(() => this.rebuild());
    void this.track(() => this.healthLoop.runOnce());
  }

  private async currentFingerprint(): Promise<string> {
    const { jira } = this.opts.settings.load();
    const token = await this.opts.secrets.get('jira-token');
    return jira && token ? `${jira.baseUrl}
${jira.email}
${token}` : '';
  }

  /** Reads settings and Jira again: credentials, spaces, leases. Existing spaces keep their running state. */
  private async rebuild(): Promise<void> {
    const fingerprint = await this.currentFingerprint();
    if (fingerprint === '') {
      this.dropAll();
      return;
    }
    if (fingerprint !== this.fingerprint || !this.services) {
      this.dropAll();
      this.fingerprint = fingerprint;
      const { jira } = this.opts.settings.load();
      const token = (await this.opts.secrets.get('jira-token'))!;
      const client = this.opts.makeJiraClient
        ? this.opts.makeJiraClient(jira!.baseUrl, jira!.email, token)
        : new JiraClient(jira!.baseUrl, jira!.email, token);
      this.services = {
        client,
        store: new TemplateStore(client),
        imapFor: (address) => {
          const mailbox = this.localMailbox(address);
          return mailbox ? this.oneShotImap(mailbox) : undefined;
        },
      };
    }
    await this.syncSpaces();
    await this.evaluateAll();
    for (const entry of this.entries.values()) if (!entry.held) await this.syncOne(entry);
  }

  private dropAll(): void {
    for (const entry of this.entries.values()) this.stopSending(entry);
    this.entries.clear();
    this.inbox = undefined;
    this.services = undefined;
    this.fingerprint = '';
  }

  // ------------------------------------------------------------ spaces

  private oneShotImap(mailbox: MailboxLocal): Pick<ImapMailbox, 'appendToSent' | 'deleteDraft'> {
    const use = async <T>(fn: (imap: ImapMailbox) => Promise<T>): Promise<T> => {
      const password = await this.password(mailbox.address);
      if (!password) throw new Error(`no stored password for ${mailbox.address}`);
      const imap = this.makeImap(mailbox, password);
      await imap.connect();
      try {
        return await fn(imap);
      } finally {
        await imap.close().catch(() => undefined);
      }
    };
    return {
      appendToSent: (raw) => use((imap) => imap.appendToSent(raw)),
      deleteDraft: (uid) => use((imap) => imap.deleteDraft(uid)),
    };
  }

  /** The inbox connection of a mailbox: the password is fetched when the connection is opened. */
  private lazyInbox(mailbox: MailboxLocal): InboxImap {
    let real: ImapMailbox | undefined;
    const need = (): ImapMailbox => {
      if (!real) throw new Error('inbox connection is not open');
      return real;
    };
    return {
      connect: async () => {
        const password = await this.password(mailbox.address);
        if (!password) throw new Error(`no stored password for ${mailbox.address}`);
        real = this.makeImap(mailbox, password);
        await real.connect();
      },
      close: async () => {
        const open = real;
        real = undefined;
        await open?.close();
      },
      uidValidity: () => need().uidValidity(),
      startUid: (since) => need().startUid(since),
      fetchSince: (uid) => need().fetchSince(uid),
      appendToDrafts: (raw) => need().appendToDrafts(raw),
      deleteDraft: (uid) => need().deleteDraft(uid),
    };
  }

  private mailboxRuntime(address: string): MailboxRuntime | undefined {
    const settings = this.localMailbox(address);
    if (!settings) return undefined;
    return {
      settings,
      getPassword: async () => {
        const password = await this.password(settings.address);
        if (!password) throw new Error(`no stored password for ${settings.address}`);
        return password;
      },
      imap: this.oneShotImap(settings),
    };
  }

  private inboxMailbox(address: string): InboxMailbox | undefined {
    const settings = this.localMailbox(address);
    return settings ? { settings, imap: this.lazyInbox(settings) } : undefined;
  }

  private createEntry(cfg: SpaceConfig): SpaceEntry {
    const { client, store, imapFor } = this.requireServices();
    const lease = new LeaseManager(client, cfg.spaceKey, this.opts.machine, this.opts.leaseOptions);
    const space: SpaceRuntime = { cfg, lease };
    const send = new SendLoop({
      db: this.opts.db,
      client,
      machineId: this.opts.machine.id,
      spaces: [space],
      mailbox: (address) => this.mailboxRuntime(address),
      smtp: this.smtp,
      health: this.health,
      resolver: this.opts.resolver ?? systemResolver,
      templates: store,
      drafts: createDraftSource({ db: this.opts.db, client, imapFor }),
      languageReady: makeLanguageGate({ jobs: this.jobs, store, client, now: () => this.now().toJSDate() }),
      optOutLine: (spaceKey, lang) => readOptOut(client, spaceKey, lang),
      events: this.events,
      sendLock: (fn) => this.sendSerial(fn),
      mailboxPaused: (address) => this.isMailboxPaused(address),
      clock: () => this.now(),
    });
    return { space, lease, send, held: false, ready: false, sendTimer: undefined, sending: undefined };
  }

  private buildInbox(): InboxLoop {
    const { client } = this.requireServices();
    return new InboxLoop({
      db: this.opts.db,
      client,
      machineId: this.opts.machine.id,
      spaces: [...this.entries.values()].map((e) => e.space),
      mailbox: (address) => this.inboxMailbox(address),
      ai: this.ai,
      now: () => this.now(),
      requeue: () => this.requeueAll(),
      onBounce: (mailbox) => this.healthLoop.onSendOrBounce(mailbox),
      onError: (err) => this.error(err),
      events: this.events,
    });
  }

  /** Registers the spaces that have a configuration in Jira; refreshes the configuration of known ones. */
  private async syncSpaces(): Promise<void> {
    const { client } = this.requireServices();
    const found = new Map<string, SpaceConfig | undefined>();
    for (const space of await client.listSpaces()) {
      try {
        const cfg = await readSpaceConfig(client, space.key);
        if (cfg) found.set(space.key, cfg);
      } catch (err) {
        // Keep what we know about a space whose configuration cannot be read right now.
        this.warn(`configuration of ${space.key} not read: ${message(err)}`);
        if (this.entries.has(space.key)) found.set(space.key, undefined);
      }
    }
    let changed = false;
    for (const [key, cfg] of found) {
      const entry = this.entries.get(key);
      if (entry) {
        if (cfg) entry.space.cfg = cfg;
      } else if (cfg) {
        this.entries.set(key, this.createEntry(cfg));
        changed = true;
      }
    }
    for (const [key, entry] of [...this.entries]) {
      if (found.has(key)) continue;
      this.stopSending(entry);
      this.entries.delete(key);
      changed = true;
    }
    if (changed || !this.inbox) this.inbox = this.buildInbox();
  }

  private async refreshConfig(entry: SpaceEntry): Promise<void> {
    const cfg = await readSpaceConfig(this.requireServices().client, entry.space.cfg.spaceKey);
    if (!cfg) return;
    entry.space.cfg = cfg;
    this.applyPause(entry);
  }

  /** The pause lives in the shared configuration: whoever wrote it, the send ticks follow it. */
  private applyPause(entry: SpaceEntry): void {
    if (entry.space.cfg.paused) this.stopSending(entry);
    else this.startSending(entry);
  }

  /** A mailbox is paused when the shared configuration of any space using it says so. */
  private isMailboxPaused(address: string): boolean {
    const a = address.toLowerCase();
    return [...this.entries.values()].some((e) => e.space.cfg.mailboxPaused && e.space.cfg.mailbox.toLowerCase() === a);
  }

  private async syncOne(entry: SpaceEntry): Promise<void> {
    try {
      await syncLeads(this.requireServices().client, entry.space.cfg, this.opts.db);
    } catch (err) {
      this.warn(`lead sync of ${entry.space.cfg.spaceKey} failed: ${message(err)}`);
    }
  }

  // ------------------------------------------------------------ lease and activation

  /**
   * Renews the lease this PC holds, or takes a lease nobody holds (only for spaces whose mailbox is on this PC).
   * A lease of another PC is never taken here: that is `takeLease`, an explicit decision.
   */
  private async evaluateLease(entry: SpaceEntry): Promise<void> {
    if (await this.checkLease(entry)) await this.activate(entry);
  }

  /** Renews or takes the lease for every space first; only then activates the newly held ones, one after the other. */
  private evaluateAll(): Promise<void> {
    return this.leaseSerial(() => this.evaluateAllNow());
  }

  private async evaluateAllNow(): Promise<void> {
    const toActivate: SpaceEntry[] = [];
    for (const entry of this.entries.values()) if (await this.checkLease(entry)) toActivate.push(entry);
    for (const entry of toActivate) await this.activate(entry);
  }

  /** True when the lease was just gained and the space needs its activation. */
  private async checkLease(entry: SpaceEntry): Promise<boolean> {
    const key = entry.space.cfg.spaceKey;
    // A space handed over from the UI stays off until an explicit take, whoever holds the lease now.
    if (!this.localMailbox(entry.space.cfg.mailbox) || this.isHandedOver(key)) {
      this.release(entry);
      return false;
    }
    try {
      const holder = await entry.lease.holder();
      let held = false;
      if (holder?.machineId === this.opts.machine.id) held = await entry.lease.renew(this.now());
      else if (holder === null) held = await entry.lease.tryAcquire(this.now());
      if (!held) {
        this.release(entry);
        return false;
      }
      return !entry.held;
    } catch (err) {
      // Jira unreachable: keep the current state. The send loop checks the lease before every send anyway.
      this.warn(`lease of ${key} not checked: ${message(err)}`);
      return false;
    }
  }

  private release(entry: SpaceEntry): void {
    entry.held = false;
    entry.ready = false;
    this.stopSending(entry);
  }

  /**
   * Lease just acquired: recovery of interrupted sends first (while holding the lease), then one complete
   * inbox pass, then the queue, and only then do the send ticks start.
   */
  private async activate(entry: SpaceEntry): Promise<void> {
    const { client } = this.requireServices();
    const cfg = (): SpaceConfig => entry.space.cfg;
    const key = cfg().spaceKey;
    entry.held = true;
    entry.ready = false;
    // A lease flap must not flag a send still in flight as "not confirmed".
    await entry.sending?.catch(() => undefined);
    try {
      const touched = await recoverClaims(client, cfg(), this.opts.db, this.now(), this.events, (issueKey, err) =>
        this.warn(`${key}: recovery of interrupted sends failed for ${issueKey}: ${message(err)}`),
      );
      if (touched.length > 0) this.warn(`${key}: ${touched.length} interrupted send(s) need a look: ${touched.join(', ')}`);
    } catch (err) {
      this.warn(`${key}: recovery of interrupted sends failed: ${message(err)}`);
    }
    // Caps, gap and the same-day rule must count what another PC sent before the hand-over (spec 11).
    try {
      await importSentActivity(client, cfg(), this.opts.db, this.now());
    } catch (err) {
      // Without the history the caps could be exceeded: no sending yet; the next lease renewal activates again.
      this.warn(`${key}: send history not rebuilt from Jira, sending waits: ${message(err)}`);
      entry.held = false;
      return;
    }
    await this.syncOne(entry);
    try {
      const result = await this.inboxSerial(async () => this.inbox?.runOnce());
      for (const w of result?.warnings ?? []) this.warn(w);
    } catch (err) {
      this.warn(`${key}: first inbox pass failed: ${message(err)}`);
    }
    try {
      await entry.send.rebuild(this.now());
    } catch (err) {
      this.warn(`${key}: queue rebuild failed: ${message(err)}`);
    }
    if (this.stopped || !entry.held) return;
    entry.ready = true;
    this.startSending(entry);
  }

  private startSending(entry: SpaceEntry): void {
    if (entry.sendTimer !== undefined || this.stopped || !entry.held || !entry.ready) return;
    if (entry.space.cfg.paused) return;
    entry.sendTimer = this.scheduler.setInterval(
      this.tickOf(`send:${entry.space.cfg.spaceKey}`, () => this.sendTick(entry)),
      SEND_INTERVAL_MS,
    );
  }

  private stopSending(entry: SpaceEntry): void {
    if (entry.sendTimer === undefined) return;
    this.scheduler.clearInterval(entry.sendTimer);
    entry.sendTimer = undefined;
  }

  private async sendTick(entry: SpaceEntry): Promise<void> {
    const run = entry.send.tick(this.now());
    entry.sending = run;
    try {
      const result = await run;
      for (const sent of result.sent) this.healthLoop.onSendOrBounce(sent.mailbox);
      for (const w of result.warnings) this.warn(w);
    } finally {
      if (entry.sending === run) entry.sending = undefined;
    }
  }

  // ------------------------------------------------------------ timers

  private async renewAll(): Promise<void> {
    await this.evaluateAll();
  }

  /** The configuration is read again before every inbox pass: the mode and limits may have changed on another PC. */
  private async inboxTick(): Promise<void> {
    for (const entry of this.entries.values()) {
      try {
        await this.refreshConfig(entry);
      } catch (err) {
        this.warn(`configuration of ${entry.space.cfg.spaceKey} not refreshed: ${message(err)}`);
      }
    }
    const result = await this.inboxSerial(async () => this.inbox?.tick());
    for (const w of result?.warnings ?? []) this.warn(w);
  }

  private async syncAll(): Promise<void> {
    await this.syncSpaces();
    for (const entry of this.entries.values()) {
      await this.syncOne(entry);
      if (entry.held && entry.ready) await entry.send.rebuild(this.now());
    }
  }

  private async requeueAll(): Promise<void> {
    for (const entry of this.entries.values()) if (entry.held && entry.ready) await entry.send.rebuild(this.now());
  }

  // ------------------------------------------------------------ SpaceControl

  async state(spaceKey: string): Promise<SpaceState> {
    const entry = this.entries.get(spaceKey);
    const lease = await (entry?.lease ?? new LeaseManager(this.requireServices().client, spaceKey, this.opts.machine, this.opts.leaseOptions)).holder();
    const heldByThisPc =
      lease !== null && lease.machineId === this.opts.machine.id && DateTime.fromISO(lease.expiresAt) > this.now();
    const paused = entry ? entry.space.cfg.paused : ((await readSpaceConfig(this.requireServices().client, spaceKey))?.paused ?? false);
    return { lease, heldByThisPc, paused, handedOver: this.isHandedOver(spaceKey) };
  }

  takeLease(spaceKey: string): Promise<{ ok: boolean; state: SpaceState }> {
    return this.leaseTracked(async () => {
      if (!this.entries.has(spaceKey)) await this.syncSpaces();
      const entry = this.entries.get(spaceKey);
      if (!entry) return { ok: false, state: await this.state(spaceKey) };
      if (!this.localMailbox(entry.space.cfg.mailbox)) {
        throw new HttpError(409, 'mailbox-not-local', `La casella ${entry.space.cfg.mailbox} non è configurata su questo PC`);
      }
      const ok = await entry.lease.tryAcquire(this.now());
      if (ok) {
        this.setHandedOver(spaceKey, false); // only an explicit take undoes a hand-over
        await this.evaluateLease(entry);
      }
      return { ok, state: await this.state(spaceKey) };
    });
  }

  /** Hands the sending over (to `target`, or to whoever takes it next): stops sending here first. */
  releaseLease(
    spaceKey: string,
    target?: { machineId: string; machineName?: string },
  ): Promise<{ ok: boolean; state: SpaceState }> {
    return this.leaseTracked(async () => {
      const entry = this.entries.get(spaceKey);
      const before = await this.state(spaceKey);
      if (!entry || !before.heldByThisPc) return { ok: false, state: before };
      this.setHandedOver(spaceKey, true); // persisted: a restart must not take it back either
      this.release(entry);
      await entry.sending?.catch(() => undefined);
      if (target) await entry.lease.handOver(target.machineId, target.machineName ?? '');
      else await entry.lease.release();
      return { ok: true, state: await this.state(spaceKey) };
    });
  }

  private isHandedOver(spaceKey: string): boolean {
    return (this.opts.settings.load().handedOverSpaces ?? []).includes(spaceKey);
  }

  private setHandedOver(spaceKey: string, handedOver: boolean): void {
    const settings = this.opts.settings.load();
    const rest = (settings.handedOverSpaces ?? []).filter((k) => k !== spaceKey);
    this.opts.settings.save({ ...settings, handedOverSpaces: handedOver ? [...rest, spaceKey] : rest });
  }

  /**
   * Writes the pause to the shared configuration in Jira, so it holds on every PC and across a hand-over. This PC
   * applies it at once; the PC holding the lease applies it at its next configuration refresh. The inbox keeps
   * reading: replies must not be lost while paused.
   */
  private async setPaused(spaceKey: string, paused: boolean): Promise<void> {
    const { client } = this.requireServices();
    const cfg = await readSpaceConfig(client, spaceKey);
    if (!cfg) throw new HttpError(404, 'space-not-configured', `Lo spazio ${spaceKey} non è ancora configurato`);
    const next = { ...cfg, paused };
    await writeSpaceConfig(client, spaceKey, next);
    const entry = this.entries.get(spaceKey);
    if (entry) {
      entry.space.cfg = next;
      this.applyPause(entry);
    }
  }

  async pause(spaceKey: string): Promise<void> {
    await this.setPaused(spaceKey, true);
  }

  async resume(spaceKey: string): Promise<void> {
    await this.setPaused(spaceKey, false);
  }

  async refreshSpace(spaceKey: string): Promise<void> {
    const entry = this.entries.get(spaceKey);
    if (entry) await this.refreshConfig(entry);
    else await this.syncSpaces();
  }

  async requeue(spaceKey: string): Promise<void> {
    const entry = this.entries.get(spaceKey);
    if (entry?.held && entry.ready) await entry.send.rebuild(this.now());
  }
}
