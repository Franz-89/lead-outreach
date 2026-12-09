import { z } from 'zod';

/**
 * Zod schemas and constants shared by the server and the web interface.
 * Plain data shapes only: nothing here may import from `src/server` or `src/web`.
 */

// ------------------------------------------------------------------ outreach statuses

export const STATUS_OPTIONS = [
  'da contattare',
  'invio in corso',
  'primo contatto inviato',
  'follow-up 1',
  'follow-up 2',
  'nessuna risposta',
  'in conversazione',
  'da approvare',
  'richiede attenzione',
  'conclusa',
  'disiscritto',
  'rimbalzato',
] as const;

// ------------------------------------------------------------------ space configuration

export const SPACE_KEY_RE = /^[A-Z][A-Z0-9_]+$/;

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** Jira field ids (e.g. `customfield_10001`) for each lead attribute. */
export const fieldMapSchema = z.object({
  email: z.string().min(1),
  firstName: z.string().min(1).optional(),
  lastName: z.string().min(1).optional(),
  company: z.string().min(1).optional(),
  language: z.string().min(1).optional(),
  country: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
  outreachStatus: z.string().min(1),
  nextSendAt: z.string().min(1),
  threadIds: z.string().min(1),
  draftState: z.string().min(1),
});
export type FieldMap = z.infer<typeof fieldMapSchema>;

export const limitsSchema = z
  .object({
  dailyCap: z.number().int().positive().default(20),
  hardCap: z.number().int().positive().max(40).default(40),
  warmup: z.array(z.number().int().positive()).default([5, 8, 12, 16, 20]),
  delaySec: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).default([90, 420]),
  windows: z
    .array(z.tuple([time, time]))
    .default([
      ['09:00', '12:00'],
      ['14:30', '17:30'],
    ]),
  followUpDays: z.array(z.number().int().positive()).default([4, 9]),
  })
  .refine((l) => l.delaySec[0] <= l.delaySec[1], { message: 'delaySec min must be <= max', path: ['delaySec'] })
  .refine((l) => l.windows.every(([start, end]) => start < end), {
    message: 'each window must start before it ends',
    path: ['windows'],
  });

export const EMAIL_FONTS = ['arial', 'helvetica', 'verdana', 'tahoma', 'trebuchet', 'georgia', 'times', 'segoe', 'calibri'] as const;
export type EmailFont = (typeof EMAIL_FONTS)[number];

export const emailStyleSchema = z.object({
  font: z.enum(EMAIL_FONTS),
  sizePx: z.number().int().min(12).max(20),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
});
export type EmailStyle = z.infer<typeof emailStyleSchema>;
export const DEFAULT_EMAIL_STYLE: EmailStyle = { font: 'arial', sizePx: 14, color: '#222222' };

export const spaceConfigSchema = z.object({
  spaceKey: z.string().min(1),
  company: z.string().min(1),
  mailbox: z.email(),
  defaultLanguage: z.string().regex(/^[a-z]{2}$/),
  autoMode: z.boolean().default(false),
  /**
   * Lets an external AI (MCP) approve drafts of this space. Off by default: approving sends the email, so it
   * removes the human approval. Never settable through MCP; only from the settings page.
   */
  allowExternalApproval: z.boolean().default(false),
  /**
   * Sending of the space is paused (spec 13). Shared by every PC through Jira: the PC holding the lease honours it at
   * its next configuration refresh; replies are still read.
   */
  paused: z.boolean().default(false),
  /** The mailbox of the space is paused (spec 13): nothing leaves it, for any space. Written to every space using it. */
  mailboxPaused: z.boolean().default(false),
  /**
   * JQL filter (within the space) of the issues without an Outreach stato that are leads to contact. Empty: only
   * issues explicitly set to `da contattare` are contacted.
   */
  contactJql: z.string().max(2000).default(''),
  limits: limitsSchema.default(() => limitsSchema.parse({})),
  fieldMap: fieldMapSchema,
  skipRoleAddresses: z.boolean().default(true),
  /** HTML signature of the emails (sanitized on save). Empty: the simple signature, sender name and company. */
  signatureHtml: z.string().max(10000).default(''),
  /** Look of the HTML part of every email of the space (font, size, colour). */
  emailStyle: emailStyleSchema.default(() => ({ ...DEFAULT_EMAIL_STYLE })),
  /** Description of the offer and tone, given to the AI. */
  offer: z.string(),
});
export type SpaceConfig = z.infer<typeof spaceConfigSchema>;

// ------------------------------------------------------------------ templates

export const TEMPLATE_KINDS = ['first', 'followup1', 'followup2'] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

export const templateSchema = z.object({
  id: z.string().regex(/^t_[a-z2-7]{10}$/),
  spaceKey: z.string().min(1),
  language: z.string().regex(/^[a-z]{2}$/),
  kind: z.enum(TEMPLATE_KINDS),
  subject: z.string().min(1).max(200),
  body: z.string().min(1).max(3000),
  createdAt: z.string().min(1),
  disabled: z.boolean().optional(),
});
export type Template = z.infer<typeof templateSchema>;

// ------------------------------------------------------------------ events and webhooks (spec 13-bis)

export const EVENT_TYPES = [
  'draft.created',
  'conversation.needs_attention',
  'conversation.concluded',
  'lead.unsubscribed',
  'lead.bounced',
  'mailbox.blocked',
  'mailbox.unblocked',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
