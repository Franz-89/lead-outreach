import type { ApiDeps } from './deps.js';
import { nowOf } from './deps.js';

/** How long the draft states read from Jira for the badges are reused. */
export const BADGE_CACHE_MS = 60_000;

type DraftStates = Map<string, { approved: boolean; createdAt: string }>;
interface Entry {
  at: number;
  /** The `da approvare` leads the states were read for; another set means a fresh read. */
  keys: string;
  states: DraftStates;
}

const cache = new WeakMap<ApiDeps, Map<string, Entry>>();

const spaceOf = (issueKey: string): string => issueKey.slice(0, issueKey.lastIndexOf('-'));

/** The draft states of `keys` in `spaceKey`, read with `read` at most once every 60 s for the same set of leads. */
export async function cachedDraftStates(
  deps: ApiDeps,
  spaceKey: string,
  keys: string[],
  read: () => Promise<DraftStates>,
): Promise<DraftStates> {
  const bySpace = cache.get(deps) ?? new Map<string, Entry>();
  cache.set(deps, bySpace);
  const id = [...keys].sort().join(',');
  const now = nowOf(deps).getTime();
  const hit = bySpace.get(spaceKey);
  if (hit && hit.keys === id && now - hit.at >= 0 && now - hit.at < BADGE_CACHE_MS) return hit.states;
  const states = await read();
  bySpace.set(spaceKey, { at: now, keys: id, states });
  return states;
}

/** A draft of the lead changed through this app (approved, edited, regenerated, discarded): read it again. */
export function forgetDraftStates(deps: ApiDeps, issueKey: string): void {
  cache.get(deps)?.delete(spaceOf(issueKey));
}
