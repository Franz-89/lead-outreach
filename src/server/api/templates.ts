import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { generateTemplates } from '../ai/template-gen.js';
import { TEMPLATE_KINDS, templateSchema, type TemplateKind } from '../../shared/schemas.js';
import { TemplateStore } from '../templates/store.js';
import { withKeyedLock } from '../util/keyed-mutex.js';
import { HttpError, type ApiDeps } from './deps.js';
import { parse, spaceKeyParams } from './errors.js';
import { requireConfig } from './leads.js';

export const languageCode = z.string().regex(/^[a-z]{2}$/);
const language = languageCode;
const listQuery = z.object({ lang: language.optional(), kind: z.enum(TEMPLATE_KINDS).optional() });
const saveBody = z.strictObject({ language, templates: z.array(templateSchema).max(2000) });
const generateBody = z.strictObject({
  kind: z.enum(TEMPLATE_KINDS),
  language,
  /** Default: 200 variants for the first email, 30 for each follow-up. */
  count: z.number().int().positive().max(500).optional(),
  brief: z.string().optional(),
  example: z.string().optional(),
});
const jobParams = z.object({ id: z.coerce.number().int().positive() });

/** The templates of a space for one language (default: the space's) and kind (default: all three). */
export async function listTemplates(deps: ApiDeps, spaceKey: string, query: { lang?: string | undefined; kind?: TemplateKind | undefined } = {}) {
  const client = deps.jira();
  const cfg = await requireConfig(client, spaceKey);
  const store = new TemplateStore(client);
  const lang = query.lang ?? cfg.defaultLanguage;
  const kinds = query.kind ? [query.kind] : TEMPLATE_KINDS;
  const [templatesByKind, languages, emptied] = await Promise.all([
    Promise.all(kinds.map((kind) => store.list(spaceKey, lang, kind))),
    store.languages(spaceKey),
    store.emptiedByUser(spaceKey, lang),
  ]);
  return { spaceKey, language: lang, languages, templates: templatesByKind.flat(), emptied };
}

export const templateRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get('/spaces/:key/templates', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      return listTemplates(deps, key, parse(listQuery, req.query));
    });

    /** Replaces all the templates of one language (including the removal of the ones left out). */
    app.put('/spaces/:key/templates', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      const body = parse(saveBody, req.body);
      for (const t of body.templates) {
        if (t.spaceKey !== key || t.language !== body.language) {
          throw new HttpError(400, 'validation', `Il template ${t.id} non appartiene a ${key}/${body.language}`);
        }
      }
      const client = deps.jira();
      await requireConfig(client, key);
      // The same lock the AI jobs use to append variants.
      await withKeyedLock(`templates:${key}:${body.language}`, async () => {
        const store = new TemplateStore(client);
        const previousByKind = new Map<TemplateKind, number>();
        for (const kind of TEMPLATE_KINDS) {
          previousByKind.set(kind, (await store.list(key, body.language, kind)).length);
        }
        const prevEmptied = await store.emptiedByUser(key, body.language);
        const nextEmptiedSet = new Set<TemplateKind>(prevEmptied);
        for (const kind of TEMPLATE_KINDS) {
          const nextEnabled = body.templates.filter((t) => t.kind === kind && !t.disabled).length;
          if (nextEnabled >= 1) {
            nextEmptiedSet.delete(kind);
          } else if ((previousByKind.get(kind) ?? 0) >= 1) {
            nextEmptiedSet.add(kind);
          }
        }
        const nextEmptied = TEMPLATE_KINDS.filter((k) => nextEmptiedSet.has(k));
        const changed = nextEmptied.length !== prevEmptied.length || nextEmptied.some((k, i) => k !== prevEmptied[i]);
        await store.save(key, body.language, body.templates);
        if (changed) await store.setEmptiedByUser(key, body.language, nextEmptied);
      });
      return { ok: true, count: body.templates.length };
    });

    app.post('/spaces/:key/templates/generate', async (req, reply) => {
      const { key } = parse(spaceKeyParams, req.params);
      const body = parse(generateBody, req.body);
      const cfg = await requireConfig(deps.jira(), key);
      const job = generateTemplates(key, {
        kind: body.kind,
        language: body.language,
        count: body.count ?? (body.kind === 'first' ? 200 : 30),
        brief: body.brief ?? cfg.offer,
        ...(body.example !== undefined ? { example: body.example } : {}),
      });
      return reply.code(202).send({ jobId: deps.jobs.enqueue(job) });
    });

    /** Recent AI jobs of a space (newest first), failed ones included: the page shows why a language is not ready. */
    app.get('/spaces/:key/jobs', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      const mine = deps.jobs
        .list()
        .filter((j) => (j.params as { spaceKey?: unknown } | null)?.spaceKey === key)
        .reverse()
        .slice(0, 30);
      return { jobs: mine.map((j) => ({ id: j.id, type: j.type, state: j.state, progress: j.progress, error: j.error, updatedAt: j.updatedAt, params: j.params })) };
    });

    app.get('/jobs/:id', async (req) => {
      const { id } = parse(jobParams, req.params);
      const job = deps.jobs.get(id);
      if (!job) throw new HttpError(404, 'job-not-found', `Job ${id} non trovato`);
      return { id: job.id, type: job.type, state: job.state, progress: job.progress, error: job.error, updatedAt: job.updatedAt, params: job.params };
    });
  };
