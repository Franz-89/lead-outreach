import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { jobs } from '../db/schema.js';
import type { JiraClient } from '../jira/client.js';
import { readSpaceConfig } from '../jira/space-config.js';
import { readKeywords, readOptOut } from '../conversations/keywords.js';
import { TEMPLATE_KINDS, type TemplateKind } from '../../shared/schemas.js';
import type { TemplateStore } from '../templates/store.js';
import { keywordsJob, translateTemplates } from './template-gen.js';

export const JOB_TYPES = ['generate-templates', 'translate-templates', 'translate-keywords'] as const;
export type JobType = (typeof JOB_TYPES)[number];

/** A unit of AI work: plain data, persisted by the JobRunner and executed by the handler of its type. */
export interface Job<P = unknown> {
  type: JobType;
  params: P;
}

export interface JobContext {
  jobId: number;
  /** Progress saved by an earlier run of this job (0 on the first run). */
  progress: number;
  /** Persists progress; a restarted job resumes from it. */
  setProgress(value: number): void;
  /** True once stop() was requested: handlers return 'stopped' at the next safe point. */
  shouldStop(): boolean;
}

export type JobHandler = (params: unknown, ctx: JobContext) => Promise<'done' | 'stopped'>;

export type JobState = 'pending' | 'running' | 'done' | 'failed';
export interface JobRow {
  id: number;
  type: string;
  params: unknown;
  progress: number;
  state: JobState;
  error: string | null;
  updatedAt: string;
}

/**
 * Runs jobs stored in SQLite: one at a time per type, resumed after a restart. There are no
 * timers: `runPending()` processes everything that is pending and resolves; `start()` additionally
 * kicks the loops whenever a job is enqueued.
 */
export class JobRunner {
  private readonly loops = new Map<string, Promise<void>>();
  private stopping = false;
  private started = false;

  constructor(
    private readonly db: Db,
    private readonly handlers: Partial<Record<JobType, JobHandler>>,
    private readonly now: () => Date = () => new Date(),
  ) {
    // A job left 'running' by a crash is picked up again from its saved progress.
    this.db
      .update(jobs)
      .set({ state: 'pending', updatedAt: this.stamp() })
      .where(eq(jobs.state, 'running'))
      .run();
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  enqueue(job: Job): number {
    const row = this.db
      .insert(jobs)
      .values({ type: job.type, params: JSON.stringify(job.params), updatedAt: this.stamp() })
      .returning({ id: jobs.id })
      .get();
    if (this.started) this.kick();
    return row.id;
  }

  /**
   * Enqueues `job` unless a job of the same type whose params satisfy `same` is already queued or
   * running. A failed twin is requeued (keeping its progress) once `retryAfterMs` has passed since
   * it failed, so an unavailable AI is not hammered on every call.
   */
  enqueueUnique(
    job: Job,
    same: (params: unknown) => boolean,
    retryAfterMs: number,
  ): { id: number; created: boolean } {
    const twin = this.list(job.type, ['pending', 'running', 'failed']).find((r) => same(r.params));
    if (!twin) return { id: this.enqueue(job), created: true };
    if (twin.state === 'failed' && this.now().getTime() - Date.parse(twin.updatedAt) >= retryAfterMs) {
      this.db.update(jobs).set({ state: 'pending', error: null, updatedAt: this.stamp() }).where(eq(jobs.id, twin.id)).run();
      if (this.started) this.kick();
      return { id: twin.id, created: false };
    }
    return { id: twin.id, created: false };
  }

  list(type?: JobType, states?: JobState[]): JobRow[] {
    const conditions = [];
    if (type) conditions.push(eq(jobs.type, type));
    if (states) conditions.push(inArray(jobs.state, states));
    return this.db
      .select()
      .from(jobs)
      .where(and(...conditions))
      .orderBy(asc(jobs.id))
      .all()
      .map((r) => ({ ...r, params: JSON.parse(r.params) as unknown }));
  }

  get(id: number): JobRow | undefined {
    return this.list().find((r) => r.id === id);
  }

  /** True when a job of `type` matching `same` is pending or running. */
  hasActive(type: JobType, same: (params: unknown) => boolean): boolean {
    return this.list(type, ['pending', 'running']).some((r) => same(r.params));
  }

  /** Processes all pending jobs (different types in parallel, one at a time within a type). */
  async runPending(): Promise<void> {
    const types = new Set(this.list(undefined, ['pending']).map((r) => r.type));
    await Promise.all([...types].map((t) => this.loop(t)));
  }

  start(): void {
    this.stopping = false;
    this.started = true;
    this.kick();
  }

  /** Asks running jobs to stop at the next safe point (they stay pending) and waits for them. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    await Promise.all([...this.loops.values()]);
  }

  private kick(): void {
    void this.runPending().catch(() => {
      // execute() never rejects; nothing else can fail here
    });
  }

  private loop(type: string): Promise<void> {
    const running = this.loops.get(type);
    if (running) return running;
    const p = (async () => {
      while (!this.stopping) {
        const next = this.list(undefined, ['pending']).find((r) => r.type === type);
        if (!next) break;
        await this.execute(next);
      }
    })().finally(() => this.loops.delete(type));
    this.loops.set(type, p);
    return p;
  }

  private setState(id: number, state: JobState, error: string | null = null): void {
    this.db.update(jobs).set({ state, error, updatedAt: this.stamp() }).where(eq(jobs.id, id)).run();
  }

  private async execute(row: JobRow): Promise<void> {
    const handler = this.handlers[row.type as JobType];
    if (!handler) {
      this.setState(row.id, 'failed', `no handler for job type ${row.type}`);
      return;
    }
    this.setState(row.id, 'running');
    const ctx: JobContext = {
      jobId: row.id,
      progress: row.progress,
      setProgress: (value) => {
        this.db.update(jobs).set({ progress: value, updatedAt: this.stamp() }).where(eq(jobs.id, row.id)).run();
      },
      shouldStop: () => this.stopping,
    };
    try {
      const outcome = await handler(row.params, ctx);
      this.setState(row.id, outcome === 'done' ? 'done' : 'pending');
    } catch (e) {
      this.setState(row.id, 'failed', (e instanceof Error ? e.message : String(e)).slice(0, 500));
    }
  }
}

export interface LanguageDeps {
  jobs: JobRunner;
  store: TemplateStore;
  client: JiraClient;
  now?: () => Date;
  /** Minimum wait before a failed job is retried. Default 10 minutes. */
  retryAfterMs?: number;
}

const DEFAULT_RETRY_MS = 10 * 60_000;

const isTranslationOf = (spaceKey: string, toLang: string) => (params: unknown) => {
  const p = params as { spaceKey?: string; toLang?: string };
  return p.spaceKey === spaceKey && p.toLang === toLang;
};

/**
 * Starts the translation jobs needed to make `lang` usable in a space: templates of every missing
 * kind that the user did not intentionally empty (source: the space default language if it has
 * templates of that kind, else the language with the most) and the safety keywords. Idempotent:
 * nothing is queued twice.
 */
export async function ensureLanguage(deps: LanguageDeps, spaceKey: string, lang: string): Promise<void> {
  const retry = deps.retryAfterMs ?? DEFAULT_RETRY_MS;
  const same = isTranslationOf(spaceKey, lang);
  const cfg = await readSpaceConfig(deps.client, spaceKey);
  const defaultLang = cfg?.defaultLanguage;

  const emptied = new Set(await deps.store.emptiedByUser(spaceKey, lang));
  const missing: TemplateKind[] = [];
  for (const kind of TEMPLATE_KINDS) {
    if (emptied.has(kind)) continue;
    const own = (await deps.store.list(spaceKey, lang, kind)).filter((t) => !t.disabled);
    if (own.length === 0) missing.push(kind);
  }

  if (missing.length > 0 && !deps.jobs.hasActive('translate-templates', same)) {
    const candidates = [...new Set([...(defaultLang ? [defaultLang] : []), ...(await deps.store.languages(spaceKey))])].filter(
      (l) => l !== lang,
    );
    const bySource = new Map<string, TemplateKind[]>();
    const noSource: TemplateKind[] = [];
    for (const kind of missing) {
      let best: { lang: string; count: number } | undefined;
      for (const candidate of candidates) {
        const count = (await deps.store.list(spaceKey, candidate, kind)).filter((t) => !t.disabled).length;
        if (count === 0) continue;
        if (candidate === defaultLang) {
          best = { lang: candidate, count };
          break;
        }
        if (!best || count > best.count) best = { lang: candidate, count };
      }
      if (best) bySource.set(best.lang, [...(bySource.get(best.lang) ?? []), kind]);
      else noSource.push(kind);
    }
    if (noSource.length > 0) {
      // Recorded as a failed job (error "nessun template di partenza") so the cooldown prevents a busy loop.
      deps.jobs.enqueueUnique(translateTemplates(spaceKey, lang, lang, noSource), (p) => same(p) && (p as { fromLang?: string }).fromLang === lang, retry);
    }
    for (const [from, kinds] of bySource) {
      deps.jobs.enqueueUnique(translateTemplates(spaceKey, from, lang, kinds), (p) => same(p) && (p as { fromLang?: string }).fromLang === from, retry);
    }
  }

  if ((await readKeywords(deps.client, spaceKey, lang)) === null || (await readOptOut(deps.client, spaceKey, lang)) === null) {
    deps.jobs.enqueueUnique(keywordsJob(spaceKey, lang), same, retry);
  }
}

/**
 * The SendLoop's `languageReady`: true only when templates of all three kinds and the keywords
 * exist for the language and no translation is still running. Otherwise it makes sure the missing
 * pieces (excluding kinds intentionally emptied by the user) are being produced and returns false.
 */
export function makeLanguageGate(deps: LanguageDeps): (spaceKey: string, lang: string) => Promise<boolean> {
  return async (spaceKey, lang) => {
    let ready = true;
    for (const kind of TEMPLATE_KINDS) {
      const own = (await deps.store.list(spaceKey, lang, kind)).filter((t) => !t.disabled);
      if (own.length === 0) ready = false;
    }
    if ((await readKeywords(deps.client, spaceKey, lang)) === null) ready = false;
    if ((await readOptOut(deps.client, spaceKey, lang)) === null) ready = false;
    if (deps.jobs.hasActive('translate-templates', isTranslationOf(spaceKey, lang))) ready = false;
    if (deps.jobs.hasActive('translate-keywords', isTranslationOf(spaceKey, lang))) ready = false;
    if (!ready) await ensureLanguage(deps, spaceKey, lang);
    return ready;
  };
}
