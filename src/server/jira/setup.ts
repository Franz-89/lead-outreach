import { JiraAuthError, type JiraClient } from './client.js';
import { STATUS_OPTIONS, type FieldMap } from '../../shared/schemas.js';

const T = 'com.atlassian.jira.plugin.system.customfieldtypes';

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

/** A problem the user can fix; the message is Italian and safe to show. */
export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupError';
  }
}

const TEAM_MANAGED_MESSAGE =
  "Lo spazio è un progetto gestito dal team: l'app richiede un progetto gestito dall'azienda (company-managed).";
const ADMIN_MESSAGE =
  'Servono i permessi di amministratore Jira per aggiungere i campi alle schermate dello spazio.';

/** A screen of the project that lacks some managed fields; they go on its first tab. */
export interface PlannedScreen {
  id: string;
  name: string;
  tabId: string;
  missing: ManagedKey[];
}

export interface SetupPlan {
  spaceKey: string;
  /** Jira project id of the space, used to scope select contexts. */
  projectId: string;
  create: PlannedField[];
  reuse: ReusedField[];
  conflicts: ConflictField[];
  /** Screens of the project that lack managed fields (empty when every screen has them). */
  screens: PlannedScreen[];
  /** Italian instructions for steps Jira does not allow via API. */
  manualSteps: string[];
}

function assertCompanyManaged(space: { style?: string; simplified?: boolean }): void {
  if (space.style === 'next-gen' || space.simplified === true) throw new SetupError(TEAM_MANAGED_MESSAGE);
}

/** Runs a screen read, turning a 403 (not a Jira admin) into the Italian admin-rights error. */
async function asAdmin<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof JiraAuthError && err.status === 403) throw new SetupError(ADMIN_MESSAGE);
    throw err;
  }
}

/** Unique screens of the project, with the id of their first tab and the field ids on any of their tabs. */
async function readProjectScreens(
  client: JiraClient,
  projectId: string,
): Promise<{ id: string; name: string; tabId: string | null; fieldIds: Set<string> }[]> {
  const schemeId = await client.getIssueTypeScreenSchemeId(projectId);
  if (schemeId === null) return [];
  const mappings = await client.getIssueTypeScreenSchemeMappings(schemeId);
  const schemes = await client.getScreenSchemes([...new Set(mappings.map((m) => m.screenSchemeId))]);
  const screenIds = new Set<string>();
  for (const scheme of schemes) {
    for (const id of [scheme.screens.default, scheme.screens.create, scheme.screens.edit, scheme.screens.view]) {
      if (id !== undefined && id !== null) screenIds.add(String(id));
    }
  }
  const names = new Map((await client.getScreens([...screenIds])).map((s) => [s.id, s.name]));
  const out = [];
  for (const id of screenIds) {
    const tabs = await client.getScreenTabs(id);
    const fieldIds = new Set<string>();
    for (const tab of tabs) {
      for (const f of await client.getScreenTabFields(id, String(tab.id))) fieldIds.add(f.id);
    }
    out.push({ id, name: names.get(id) ?? `schermata ${id}`, tabId: tabs[0] ? String(tabs[0].id) : null, fieldIds });
  }
  return out;
}

/** Read-only: compares the managed fields with the existing ones by exact name, and the project screens with them. */
export async function planSpaceSetup(client: JiraClient, spaceKey: string): Promise<SetupPlan> {
  const [existing, space] = await Promise.all([client.listFields(), client.getSpace(spaceKey)]);
  assertCompanyManaged(space);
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
  const reusedIds = new Map(reuse.map((f) => [f.key, f.id]));
  const screens: PlannedScreen[] = [];
  const noTabs: string[] = [];
  for (const screen of await asAdmin(readProjectScreens(client, space.id))) {
    // A field that does not exist yet (or is in conflict) is missing from every screen.
    const missing = MANAGED_FIELDS.filter((f) => {
      const id = reusedIds.get(f.key);
      return id === undefined || !screen.fieldIds.has(id);
    }).map((f) => f.key);
    if (missing.length === 0) continue;
    if (screen.tabId === null) noTabs.push(screen.name);
    else screens.push({ id: screen.id, name: screen.name, tabId: screen.tabId, missing });
  }
  const manualSteps = [
    'Servono i permessi di amministratore Jira per creare i campi personalizzati e modificare le schermate.',
    ...MANAGED_FIELDS.map(
      (f) =>
        `Se il campo «${f.name}» non compare nelle schermate dello spazio ${spaceKey}, aggiungilo in Impostazioni progetto → Schermate`,
    ),
    ...noTabs.map((name) => `La schermata «${name}» non ha schede: aggiungi una scheda e poi i campi dell'app`),
  ];
  return { spaceKey, projectId: space.id, create, reuse, conflicts, screens, manualSteps };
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

/** Adds the missing managed fields to the first tab of each planned screen; reports partial progress on failure. */
async function addFieldsToScreens(client: JiraClient, screens: PlannedScreen[], ids: ManagedFieldIds): Promise<void> {
  const done: string[] = [];
  for (const screen of screens) {
    try {
      for (const key of screen.missing) await client.addScreenTabField(screen.id, screen.tabId, ids[key]);
    } catch (err) {
      const forbidden = err instanceof JiraAuthError && err.status === 403;
      const pending = screens.slice(done.length).map((s) => s.name).join(', ');
      throw new SetupError(
        `${forbidden ? ADMIN_MESSAGE : `Jira ha rifiutato la modifica della schermata «${screen.name}».`} ` +
          `Schermate aggiornate: ${done.length > 0 ? done.join(', ') : 'nessuna'}. Non aggiornate: ${pending}. ` +
          'I campi sono stati creati: dopo aver risolto il problema ripeti la preparazione.',
      );
    }
    done.push(screen.name);
  }
}

/** Creates missing fields and select options, then puts them on the project screens. Throws, before any write, if the plan has conflicts or the space is team-managed. */
export async function applySpaceSetup(client: JiraClient, plan: SetupPlan): Promise<ManagedFieldIds> {
  const notEnabled: string[] = [];
  assertCompanyManaged(await client.getSpace(plan.spaceKey));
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
  await addFieldsToScreens(client, plan.screens, ids as ManagedFieldIds);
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
