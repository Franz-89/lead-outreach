import type { JiraClient } from './client.js';
import type { FieldMap } from './space-config.js';

const T = 'com.atlassian.jira.plugin.system.customfieldtypes';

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

export type ManagedKey = 'outreachStatus' | 'nextSendAt' | 'language' | 'source' | 'threadIds';
export type ManagedFieldIds = Record<ManagedKey, string>;

interface ManagedFieldSpec {
  key: ManagedKey;
  name: string;
  type: string;
  searcherKey: string;
  options?: readonly string[];
}

const MANAGED_FIELDS: ManagedFieldSpec[] = [
  { key: 'outreachStatus', name: 'Outreach stato', type: `${T}:select`, searcherKey: `${T}:multiselectsearcher`, options: STATUS_OPTIONS },
  { key: 'nextSendAt', name: 'Outreach prossimo invio', type: `${T}:datetime`, searcherKey: `${T}:datetimerange` },
  { key: 'language', name: 'Outreach lingua', type: `${T}:textfield`, searcherKey: `${T}:textsearcher` },
  { key: 'source', name: 'Outreach provenienza', type: `${T}:textfield`, searcherKey: `${T}:textsearcher` },
  { key: 'threadIds', name: 'Outreach thread', type: `${T}:textarea`, searcherKey: `${T}:textsearcher` },
];

export interface PlannedField {
  key: ManagedKey;
  name: string;
  type: string;
  searcherKey: string;
  options?: readonly string[];
}

export interface ReusedField extends PlannedField {
  id: string;
}

export interface ConflictField extends PlannedField {
  id: string;
  existingType: string;
}

export interface SetupPlan {
  spaceKey: string;
  /** Jira project id of the space, used to scope select contexts. */
  projectId: string;
  create: PlannedField[];
  reuse: ReusedField[];
  conflicts: ConflictField[];
  /** Italian instructions for steps Jira does not allow via API. */
  manualSteps: string[];
}

/** Read-only: compares the managed fields with the existing ones by exact name. */
export async function planSpaceSetup(client: JiraClient, spaceKey: string): Promise<SetupPlan> {
  const [existing, space] = await Promise.all([client.listFields(), client.getSpace(spaceKey)]);
  const create: PlannedField[] = [];
  const reuse: ReusedField[] = [];
  const conflicts: ConflictField[] = [];
  for (const spec of MANAGED_FIELDS) {
    const sameName = existing.filter((f) => f.name === spec.name);
    if (sameName.length === 0) {
      create.push(spec);
      continue;
    }
    const typeOf = (f: (typeof sameName)[number]) => (f.schema as { custom?: string } | undefined)?.custom;
    const compatible = sameName.find((f) => typeOf(f) === spec.type);
    if (compatible) reuse.push({ ...spec, id: compatible.id });
    else conflicts.push({ ...spec, id: sameName[0]!.id, existingType: typeOf(sameName[0]!) ?? 'sconosciuto' });
  }
  const manualSteps = [
    'Servono i permessi di amministratore Jira per creare i campi personalizzati e modificare le schermate.',
    ...MANAGED_FIELDS.map(
      (f) =>
        `Aggiungi il campo «${f.name}» alla schermata dello spazio ${spaceKey} in Impostazioni progetto → Schermate`,
    ),
  ];
  return { spaceKey, projectId: space.id, create, reuse, conflicts, manualSteps };
}

/** Finds a context covering the project: a global one, else one mapped to it, else creates a scoped one. */
async function contextForProject(client: JiraClient, fieldId: string, projectId: string): Promise<string> {
  const contexts = await client.getFieldContexts(fieldId);
  const global = contexts.find((c) => c.isGlobalContext === true);
  if (global) return global.id;
  const mappings = await client.getContextProjectMappings(
    fieldId,
    contexts.map((c) => c.id),
  );
  const mapped = mappings.find((m) => m.isGlobalContext === true || m.projectId === projectId);
  if (mapped) return mapped.contextId;
  return (await client.createFieldContext(fieldId, 'Lead Outreach', [projectId])).id;
}

/** Adds missing options and re-enables disabled ones; returns names that could not be re-enabled. */
async function ensureOptions(
  client: JiraClient,
  fieldId: string,
  projectId: string,
  options: readonly string[],
): Promise<string[]> {
  const contextId = await contextForProject(client, fieldId, projectId);
  const present = await client.listFieldOptions(fieldId, contextId);
  const byValue = new Map(present.map((o) => [o.value, o]));
  const missing = options.filter((o) => !byValue.has(o));
  if (missing.length > 0) await client.addFieldOptions(fieldId, contextId, missing);
  const disabled = options.map((o) => byValue.get(o)).filter((o) => o?.disabled === true) as typeof present;
  if (disabled.length === 0) return [];
  try {
    await client.enableFieldOptions(fieldId, contextId, disabled);
    return [];
  } catch {
    return disabled.map((o) => o.value);
  }
}

/** Creates missing fields and select options. Throws, before any write, if the plan has conflicts. */
export async function applySpaceSetup(client: JiraClient, plan: SetupPlan): Promise<ManagedFieldIds> {
  const notEnabled: string[] = [];
  if (plan.conflicts.length > 0) {
    const list = plan.conflicts.map((c) => `«${c.name}» (tipo esistente: ${c.existingType}, atteso: ${c.type})`).join('; ');
    throw new Error(`Campi esistenti con tipo incompatibile, rinominali o eliminali in Jira: ${list}`);
  }
  const ids: Partial<ManagedFieldIds> = {};
  for (const f of plan.reuse) {
    ids[f.key] = f.id;
    if (f.options) notEnabled.push(...(await ensureOptions(client, f.id, plan.projectId, f.options)));
  }
  for (const f of plan.create) {
    const created = await client.createField({ name: f.name, type: f.type, searcherKey: f.searcherKey });
    ids[f.key] = created.id;
    if (f.options) notEnabled.push(...(await ensureOptions(client, created.id, plan.projectId, f.options)));
  }
  if (notEnabled.length > 0) {
    plan.manualSteps.push(
      `Riattiva manualmente in Jira le opzioni disabilitate del campo «Outreach stato»: ${notEnabled.join(', ')}`,
    );
  }
  return ids as ManagedFieldIds;
}

/** Merges managed field ids into a field map; the draft state lives in the status field. */
export function mergeManagedFields(fieldMap: Partial<FieldMap>, ids: ManagedFieldIds): Partial<FieldMap> {
  return { ...fieldMap, ...ids, draftState: ids.outreachStatus };
}
