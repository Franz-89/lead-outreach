import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Timestamps are ISO-8601 UTC strings. */

export const leadsCache = sqliteTable('leads_cache', {
  issueKey: text('issue_key').primaryKey(),
  spaceKey: text('space_key').notNull(),
  email: text('email'),
  firstName: text('first_name'),
  lastName: text('last_name'),
  company: text('company'),
  language: text('language'),
  country: text('country'),
  source: text('source'),
  outreachStatus: text('outreach_status'),
  nextSendAt: text('next_send_at'),
  threadMessageIds: text('thread_message_ids', { mode: 'json' }).$type<string[]>(),
  updatedAt: text('updated_at').notNull(),
});

export const sendLog = sqliteTable('send_log', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  mailbox: text('mailbox').notNull(),
  spaceKey: text('space_key').notNull(),
  issueKey: text('issue_key').notNull(),
  recipient: text('recipient').notNull(),
  messageId: text('message_id').notNull().unique(),
  kind: text('kind', { enum: ['first', 'followup1', 'followup2', 'reply'] }).notNull(),
  templateId: text('template_id'),
  sentAt: text('sent_at').notNull(),
  /** `foreign` = sent by another PC, rebuilt from the Jira activity: counted like `sent`, never finalized here. */
  result: text('result', { enum: ['sent', 'claimed', 'failed', 'foreign'] }).notNull(),
});

export const inboundLog = sqliteTable('inbound_log', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  mailbox: text('mailbox').notNull(),
  uid: integer('uid').notNull(),
  messageId: text('message_id').notNull().unique(),
  issueKey: text('issue_key'),
  kind: text('kind', {
    enum: ['reply', 'bounce', 'autoreply', 'unsubscribe', 'ignored', 'failed'],
  }).notNull(),
  receivedAt: text('received_at').notNull(),
  processedAt: text('processed_at').notNull(),
});

export const queue = sqliteTable('queue', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  spaceKey: text('space_key').notNull(),
  issueKey: text('issue_key').notNull(),
  kind: text('kind').notNull(),
  dueAt: text('due_at').notNull(),
  payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>(),
  state: text('state', { enum: ['pending', 'claimed', 'done', 'cancelled'] })
    .notNull()
    .default('pending'),
});

export const healthChecks = sqliteTable('health_checks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  mailbox: text('mailbox').notNull(),
  domain: text('domain').notNull(),
  check: text('check').notNull(),
  status: text('status', { enum: ['ok', 'warn', 'fail', 'unknown'] }).notNull(),
  detail: text('detail'),
  checkedAt: text('checked_at').notNull(),
});

export const uiSeen = sqliteTable(
  'ui_seen',
  {
    spaceKey: text('space_key').notNull(),
    issueKey: text('issue_key').notNull(),
    seenAt: text('seen_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.spaceKey, t.issueKey] })],
);

/** Persistent AI jobs (template generation / translation). `params` is JSON text. */
export const jobs = sqliteTable('jobs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  type: text('type').notNull(),
  params: text('params').notNull(),
  progress: integer('progress').notNull().default(0),
  state: text('state', { enum: ['pending', 'running', 'done', 'failed'] })
    .notNull()
    .default('pending'),
  error: text('error'),
  updatedAt: text('updated_at').notNull(),
});

/** Inbox progress per mailbox: the highest INBOX uid already processed and the UIDVALIDITY it belongs to. */
export const mailboxState = sqliteTable('mailbox_state', {
  mailbox: text('mailbox').primaryKey(),
  lastUid: integer('last_uid').notNull().default(0),
  uidValidity: text('uid_validity'),
});

/** First transient failure of a message still being retried, so a stuck message is escalated after 24 h. */
export const inboundRetry = sqliteTable('inbound_retry', {
  messageId: text('message_id').primaryKey(),
  firstFailedAt: text('first_failed_at').notNull(),
});

/**
 * Days in a row on which a lead's email could not be built (no template, render failure, no opt-out line).
 * After a few days the lead goes to a person; a send clears the row.
 */
export const deferStreaks = sqliteTable('defer_streaks', {
  issueKey: text('issue_key').primaryKey(),
  reason: text('reason').notNull(),
  days: integer('days').notNull(),
  /** Calendar day (Europe/Rome) of the latest counted deferral. */
  lastDay: text('last_day').notNull(),
});

/** App events (spec 13-bis): feed of `get_updates` and of the outgoing webhooks. `data` is JSON text with no email content. */
export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    type: text('type').notNull(),
    spaceKey: text('space_key'),
    issueKey: text('issue_key'),
    at: text('at').notNull(),
    data: text('data', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  },
  (t) => [index('events_at_idx').on(t.at)],
);

/** Outcome of the latest delivery of each outgoing webhook; the row exists only after a delivery was tried. */
export const webhookStatus = sqliteTable('webhook_status', {
  webhookId: text('webhook_id').primaryKey(),
  state: text('state', { enum: ['ok', 'failed'] }).notNull(),
  /** Short reason of the last failure (never the URL or any secret). */
  lastError: text('last_error'),
  at: text('at').notNull(),
});
