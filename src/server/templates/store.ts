import { z } from 'zod';
import type { JiraClient } from '../jira/client.js';
import { readChunked, writeChunked } from '../jira/chunked-property.js';
import { findConfigIssue, findOrCreateConfigIssue } from '../jira/space-config.js';
import { TEMPLATE_KINDS, templateSchema, type Template, type TemplateKind } from '../../shared/schemas.js';

/** Worst case 3200 chars of 3-byte UTF-8 (~9.8 KB) per template: 3 per chunk stays under Jira's 32768-byte property limit. */
const PER_CHUNK = 3;

const propertyKey = (language: string, kind: TemplateKind) => `lead-outreach.templates.${language}.${kind}`;
const emptiedKey = (language: string) => `lead-outreach.templates.${language}.emptied`;
const emptiedSchema = z.array(z.enum(TEMPLATE_KINDS));

export class TemplateStore {
  constructor(private readonly client: JiraClient) {}

  /** Templates of one language and kind (disabled ones included); [] when the space has no config issue. */
  async list(spaceKey: string, language: string, kind: TemplateKind): Promise<Template[]> {
    const issueKey = await findConfigIssue(this.client, spaceKey);
    if (!issueKey) return [];
    const raw = await readChunked<unknown>(this.client, issueKey, propertyKey(language, kind));
    return raw.map((t) => templateSchema.parse(t));
  }

  /** Languages that have at least one stored template property (chunks included). */
  async languages(spaceKey: string): Promise<string[]> {
    const issueKey = await findConfigIssue(this.client, spaceKey);
    if (!issueKey) return [];
    const found = new Set<string>();
    for (const key of await this.client.listPropertyKeys(issueKey)) {
      const m = /^lead-outreach\.templates\.([a-z]{2})\.(?:first|followup1|followup2)\.(?:meta|\d+)$/.exec(key);
      if (m) found.add(m[1]!);
    }
    return [...found].sort();
  }

  /** Replaces all templates of a language: every kind is rewritten, so removed templates disappear. */
  async save(spaceKey: string, language: string, templates: Template[]): Promise<void> {
    const parsed = templates.map((t) => templateSchema.parse(t));
    for (const t of parsed) {
      if (t.spaceKey !== spaceKey || t.language !== language) {
        throw new Error(`template ${t.id} does not belong to ${spaceKey}/${language}`);
      }
    }
    const issueKey = await findOrCreateConfigIssue(this.client, spaceKey);
    for (const kind of TEMPLATE_KINDS) {
      await writeChunked(
        this.client,
        issueKey,
        propertyKey(language, kind),
        parsed.filter((t) => t.kind === kind),
        PER_CHUNK,
      );
    }
  }

  /** Kinds the user intentionally emptied or disabled completely for this language; [] when missing. */
  async emptiedByUser(spaceKey: string, language: string): Promise<TemplateKind[]> {
    const issueKey = await findConfigIssue(this.client, spaceKey);
    if (!issueKey) return [];
    const raw = await this.client.getProperty<unknown>(issueKey, emptiedKey(language));
    if (raw === null) return [];
    const parsed = emptiedSchema.parse(raw);
    return TEMPLATE_KINDS.filter((k) => parsed.includes(k));
  }

  /** Persists the kinds the user intentionally left without enabled templates for this language. */
  async setEmptiedByUser(spaceKey: string, language: string, kinds: TemplateKind[]): Promise<void> {
    const parsed = emptiedSchema.parse(kinds);
    const unique = TEMPLATE_KINDS.filter((k) => parsed.includes(k));
    const issueKey = await findOrCreateConfigIssue(this.client, spaceKey);
    await this.client.setProperty(issueKey, emptiedKey(language), unique);
  }
}
