import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { JiraError } from '../jira/client.js';
import { checkContactFilter } from '../jira/leads.js';
import { readSpaceConfig, writeSpaceConfig } from '../jira/space-config.js';
import { emailStyleSchema, fieldMapSchema, spaceConfigSchema } from '../../shared/schemas.js';
import { HttpError, type ApiDeps } from './deps.js';
import { parse, spaceKeyParams } from './errors.js';
import { requireConfig } from './leads.js';
import { renderEmailHtml } from '../mail/compose.js';
import { sanitizeSignatureHtml, signatureToText } from '../mail/signature.js';
import { appendOptOut, BUILTIN_OPT_OUT } from '../templates/render.js';

const configPatch = z.strictObject({
  spaceKey: z.string().optional(),
  company: z.string().min(1).optional(),
  mailbox: z.email().optional(),
  defaultLanguage: z.string().regex(/^[a-z]{2}$/).optional(),
  autoMode: z.boolean().optional(),
  allowExternalApproval: z.boolean().optional(),
  skipRoleAddresses: z.boolean().optional(),
  offer: z.string().optional(),
  contactJql: z.string().max(2000).optional(),
  signatureHtml: z.string().max(10000).optional(),
  emailStyle: emailStyleSchema.optional(),
  /** Values are checked by `spaceConfigSchema` after merging (hard cap at most 40, windows, ...). */
  limits: z
    .strictObject({
      dailyCap: z.unknown().optional(),
      hardCap: z.unknown().optional(),
      warmup: z.unknown().optional(),
      delaySec: z.unknown().optional(),
      windows: z.unknown().optional(),
      followUpDays: z.unknown().optional(),
    })
    .optional(),
  fieldMap: fieldMapSchema.partial().optional(),
});

const signaturePreviewBody = z.strictObject({ html: z.string().max(10000) });
const emailPreviewBody = z.strictObject({ signatureHtml: z.string().max(10000), style: emailStyleSchema });

/** Fixed Italian sample of an email body, shown in the preview of the email look. */
const PREVIEW_BODY = [
  'Buongiorno,',
  'mi chiamo Mario Rossi e le scrivo perché crediamo che la nostra proposta possa interessare alla sua azienda.',
  'Se le fa piacere, possiamo fissare una breve chiamata nei prossimi giorni.',
].join('\n\n');

/** Optional target of the hand-over; without it the lease is simply released for any PC to take. */
const releaseBody = z.strictObject({ toMachineId: z.string().min(1).optional(), toMachineName: z.string().optional() });

const checkedConfig = spaceConfigSchema.refine((c) => c.limits.dailyCap <= c.limits.hardCap, {
  path: ['limits', 'dailyCap'],
  message: 'dailyCap must not exceed hardCap',
});

const defined = <T extends object>(o: T | undefined): Partial<T> =>
  Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;

/** Every space of the Jira site, with its configuration summary and the state of this PC when it is configured. */
export async function listSpaces(deps: ApiDeps) {
  const client = deps.jira();
  const spaces = [];
  for (const space of await client.listSpaces()) {
    const entry: Record<string, unknown> = { key: space.key, name: space.name, configured: false };
    try {
      const cfg = await readSpaceConfig(client, space.key);
      if (cfg) {
        const state = await deps.runtime.state(space.key);
        Object.assign(entry, {
          configured: true,
          company: cfg.company,
          mailbox: cfg.mailbox,
          autoMode: cfg.autoMode,
          allowExternalApproval: cfg.allowExternalApproval,
          paused: state.paused,
          heldByThisPc: state.heldByThisPc,
          handedOver: state.handedOver ?? false,
          leaseHolder: state.lease ? { machineName: state.lease.machineName, expiresAt: state.lease.expiresAt } : null,
        });
      }
    } catch (err) {
      // One broken space must not hide the others.
      entry.error = err instanceof Error ? err.message : 'errore sconosciuto';
    }
    spaces.push(entry);
  }
  return { spaces };
}

export const spaceRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get('/spaces', async () => listSpaces(deps));

    app.get('/spaces/:key/config', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      return { config: await requireConfig(deps.jira(), key) };
    });

    app.put('/spaces/:key/config', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      const patch = parse(configPatch, req.body);
      if (patch.spaceKey !== undefined && patch.spaceKey !== key) {
        throw new HttpError(400, 'validation', 'spaceKey does not match the URL');
      }
      const client = deps.jira();
      const current = await requireConfig(client, key);
      const { limits, fieldMap, ...top } = patch;
      const next = checkedConfig.parse({
        ...current,
        ...defined(top),
        // Stored sanitized: whatever the client sends, the Jira property only ever holds the allowlisted markup.
        ...(top.signatureHtml !== undefined ? { signatureHtml: sanitizeSignatureHtml(top.signatureHtml) } : {}),
        spaceKey: key,
        limits: { ...current.limits, ...defined(limits) },
        fieldMap: { ...current.fieldMap, ...defined(fieldMap) },
      });
      if (next.contactJql !== current.contactJql) {
        try {
          await checkContactFilter(client, next);
        } catch (err) {
          if (err instanceof JiraError && err.status === 400) {
            throw new HttpError(400, 'invalid-jql', 'Jira non accetta il filtro JQL dei lead da contattare: controlla la sintassi');
          }
          throw err;
        }
      }
      await writeSpaceConfig(client, key, next);
      await deps.runtime.refreshSpace(key);
      return { config: next };
    });

    // Preview of a signature as it will be sent; nothing is written.
    app.post('/spaces/:key/signature/preview', async (req) => {
      parse(spaceKeyParams, req.params);
      const { html } = parse(signaturePreviewBody, req.body);
      const clean = sanitizeSignatureHtml(html);
      return { html: clean, text: signatureToText(clean) };
    });

    // Preview of the whole email (sample body, signature, opt-out line) as it will be sent; nothing is written.
    app.post('/spaces/:key/email/preview', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      const { signatureHtml, style } = parse(emailPreviewBody, req.body);
      const cfg = await requireConfig(deps.jira(), key);
      const clean = sanitizeSignatureHtml(signatureHtml);
      const sigText = clean !== '' ? signatureToText(clean) : '';
      const signature = sigText !== '' ? { text: sigText, html: clean } : { text: cfg.company, html: '' };
      const text = appendOptOut(`${PREVIEW_BODY}

${signature.text}`, BUILTIN_OPT_OUT.it!);
      return { html: renderEmailHtml(text, { ...(signature.html ? { signature } : {}), style }), text };
    });

    app.post('/spaces/:key/lease/take', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      const { ok, state } = await deps.runtime.takeLease(key);
      if (!ok) {
        const holder = state.lease;
        throw new HttpError(
          409,
          'lease-not-takeable',
          holder
            ? `L'incarico è del PC ${holder.machineName} fino a ${holder.expiresAt}: si può prendere 15 minuti dopo la scadenza, oppure quel PC deve passarlo.`
            : 'Impossibile prendere l’incarico: lo spazio non è configurato.',
        );
      }
      return { ok: true, state };
    });

    app.post('/spaces/:key/lease/release', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      const target = parse(releaseBody, req.body ?? {});
      const { ok, state } = await deps.runtime.releaseLease(key, target.toMachineId ? { machineId: target.toMachineId, machineName: target.toMachineName } : undefined);
      if (!ok) throw new HttpError(409, 'not-lease-holder', 'Questo PC non ha l’incarico di questo spazio');
      return { ok: true, state };
    });

    app.post('/spaces/:key/pause', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      await deps.runtime.pause(key);
      return { paused: true };
    });

    app.post('/spaces/:key/resume', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      await deps.runtime.resume(key);
      return { paused: false };
    });
  };
