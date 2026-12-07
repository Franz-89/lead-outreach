import type { AiLike } from '../ai/template-gen.js';
import type { AiProvider } from '../ai/runner.js';
import type { JobRunner } from '../ai/jobs.js';
import type { LocalSettings, MailboxLocal } from '../config/local-settings.js';
import type { Machine } from '../config/machine.js';
import type { SecretStore } from '../config/secrets.js';
import type { ImapFor } from '../conversations/drafts.js';
import type { Db } from '../db/index.js';
import type { EventSink } from '../events/bus.js';
import type { WebhookDispatcher } from '../events/webhooks.js';
import type { HealthService } from '../health/service.js';
import type { JiraClient } from '../jira/client.js';
import type { LeaseInfo } from '../scheduler/lease.js';
import type { SmtpVerdict } from '../mail/smtp.js';

/** An error that is meant for the caller: it carries the HTTP status and a stable machine-readable code. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface SettingsStore {
  load(): LocalSettings;
  save(settings: LocalSettings): LocalSettings;
}

export interface MailboxTestResult {
  smtp: SmtpVerdict;
  imap: 'ok' | 'fail';
  /** Short reason when imap failed; never contains the password. */
  imapError?: string;
}

/** What this PC does for a space right now. */
export interface SpaceState {
  /** Current holder of the sending lease (any PC), or null. */
  lease: LeaseInfo | null;
  heldByThisPc: boolean;
  paused: boolean;
  /** The lease was handed over from this PC: it will not take it back without an explicit take. */
  handedOver?: boolean;
}

/** The runtime's side of the API: lease, pause and queue control. Implemented by `Runtime`; tests pass fakes. */
export interface SpaceControl {
  state(spaceKey: string): Promise<SpaceState>;
  /** Tries to take over the sending lease (only allowed by the lease rules). */
  takeLease(spaceKey: string): Promise<{ ok: boolean; state: SpaceState }>;
  /** Hands the lease over (holder only): stops sending, waits for a send in flight, then writes the handover. */
  releaseLease(spaceKey: string, target?: { machineId: string; machineName?: string }): Promise<{ ok: boolean; state: SpaceState }>;
  pause(spaceKey: string): Promise<void>;
  resume(spaceKey: string): Promise<void>;
  /** Re-reads the shared configuration of a space after the API changed it. */
  refreshSpace(spaceKey: string): Promise<void>;
  /** Rebuilds the send queue now when this PC holds the lease; a no-op otherwise. */
  requeue(spaceKey: string): Promise<void>;
  /** Rebuilds the whole runtime after a setup change (Jira, mailboxes, space preparation). */
  reload(): Promise<void>;
}

/** Everything the HTTP API needs. All of it is injected, so tests run with fakes. */
export interface ApiDeps {
  db: Db;
  machine: Machine;
  secrets: SecretStore;
  settings: SettingsStore;
  /** The Jira client of the configured site; throws `HttpError(409, 'jira-not-configured')` when there is none. */
  jira(): JiraClient;
  /** Builds a throwaway client to test credentials that are not saved yet. */
  makeJiraClient(baseUrl: string, email: string, token: string): Pick<JiraClient, 'myself' | 'listSpaces'>;
  checkAi(provider: AiProvider): Promise<{ ok: boolean; version?: string; error?: string }>;
  testMailbox(mailbox: MailboxLocal, password: string): Promise<MailboxTestResult>;
  health: Pick<HealthService, 'status' | 'unblock'>;
  jobs: Pick<JobRunner, 'enqueue' | 'get' | 'list'>;
  ai: AiLike;
  imapFor?: ImapFor;
  runtime: SpaceControl;
  /** Receives the events of transitions the API causes (e.g. a discarded draft); absent = nobody listens. */
  events?: EventSink;
  /** Sends the test event of a webhook ("Invia prova"). Absent: the test button answers 409. */
  webhooks?: Pick<WebhookDispatcher, 'sendTest'>;
  now?: () => Date;
  /** True only in mock mode: the UI shows a ribbon so nobody mistakes the fake data for real ones. */
  mock?: boolean;
}

export const nowOf = (deps: ApiDeps): Date => (deps.now ?? (() => new Date()))();
