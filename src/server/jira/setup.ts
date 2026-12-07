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
  create: PlannedField[];
  reuse: ReusedField[];
  conflicts: ConflictField[];
  /** Italian instructions for steps Jira does not allow via API. */
  manualSteps: string[];
}

/** Read-only: compares the managed fields with the existing ones by exact name. */
export async function planSpaceSetup(client: JiraClient, spaceKey: string): Promise<SetupPlan> {
  const existing = await client.listFields();
  const create: PlannedField[] = [];
  const reuse: ReusedField[] = [];
  const conflicts: ConflictField[] = [];
  for (const spec of MANAGED_FIELDS) {
    const found = existing.find((f) => f.name === spec.name);
    if (!found) {
      create.push(spec);
      continue;
    }
    const schema = found.schema as { custom?: string } | undefined;
    const existingType = schema?.custom ?? 'sconosciuto';
    if (existingType === spec.type) reuse.push({ ...spec, id: found.id });
    else conflicts.push({ ...spec, id: found.id, existingType });
  }
  const manualSteps = [
    'Servono i permessi di amministratore Jira per creare i campi personalizzati e modificare le schermate.',
    ...MANAGED_FIELDS.map(
      (f) =>
        `Aggiungi il campo «${f.name}» alla schermata dello spazio ${spaceKey} in Impostazioni progetto → Schermate`,
    ),
  ];
  return { spaceKey, create, reuse, conflicts, manualSteps };
}

async function ensureOptions(client: JiraClient, fieldId: string, options: readonly string[]): Promise<void> {
  const contexts = await client.getFieldContexts(fieldId);
  const context = contexts[0] ?? (await client.createFieldContext(fieldId, 'Lead Outreach'));
  const present = new Set((await client.listFieldOptions(fieldId, context.id)).map((o) => o.value));
  const missing = options.filter((o) => !present.has(o));
  if (missing.length > 0) await client.addFieldOptions(fieldId, context.id, missing);
}

/** Creates missing fields and select options. Throws, before any write, if the plan has conflicts. */
export async function applySpaceSetup(client: JiraClient, plan: SetupPlan): Promise<ManagedFieldIds> {
  if (plan.conflicts.length > 0) {
    const list = plan.conflicts.map((c) => `«${c.name}» (tipo esistente: ${c.existingType}, atteso: ${c.type})`).join('; ');
    throw new Error(`Campi esistenti con tipo incompatibile, rinominali o eliminali in Jira: ${list}`);
  }
  const ids: Partial<ManagedFieldIds> = {};
  for (const f of plan.reuse) {
    ids[f.key] = f.id;
    if (f.options) await ensureOptions(client, f.id, f.options);
  }
  for (const f of plan.create) {
    const created = await client.createField({ name: f.name, type: f.type, searcherKey: f.searcherKey });
    ids[f.key] = created.id;
    if (f.options) await ensureOptions(client, created.id, f.options);
  }
  return ids as ManagedFieldIds;
}

/** Merges managed field ids into a field map; the draft state lives in the status field. */
export function mergeManagedFields(fieldMap: Partial<FieldMap>, ids: ManagedFieldIds): Partial<FieldMap> {
  return { ...fieldMap, ...ids, draftState: ids.outreachStatus };
}
