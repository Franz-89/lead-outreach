import { JiraError, type JiraClient } from './client.js';
import { withKeyedLock } from '../util/keyed-mutex.js';

interface ChunkMeta {
  chunks: number;
}

const metaKey = (baseKey: string) => `${baseKey}.meta`;
const chunkKey = (baseKey: string, i: number) => `${baseKey}.${i}`;

/** Reads a list stored as `{baseKey}.0..n-1` plus `{baseKey}.meta`. No meta means an empty list. */
export async function readChunked<T>(
  client: JiraClient,
  issueKey: string,
  baseKey: string,
): Promise<T[]> {
  const meta = await client.getProperty<ChunkMeta>(issueKey, metaKey(baseKey));
  if (!meta) return [];
  const items: T[] = [];
  for (let i = 0; i < meta.chunks; i++) {
    const chunk = await client.getProperty<T[]>(issueKey, chunkKey(baseKey, i));
    if (!chunk) throw new JiraError(`chunk missing: ${chunkKey(baseKey, i)}`);
    items.push(...chunk);
  }
  return items;
}

/**
 * Writes a list in chunks of `perChunk` items. Order: chunks, then meta, then surplus chunks
 * are deleted, so a reader never sees a meta that points at missing chunks.
 */
export async function writeChunked<T>(
  client: JiraClient,
  issueKey: string,
  baseKey: string,
  items: T[],
  perChunk = 20,
): Promise<void> {
  return withKeyedLock(`chunked:${issueKey}:${baseKey}`, () =>
    writeChunkedUnlocked(client, issueKey, baseKey, items, perChunk),
  );
}

async function writeChunkedUnlocked<T>(
  client: JiraClient,
  issueKey: string,
  baseKey: string,
  items: T[],
  perChunk: number,
): Promise<void> {
  const previous = await client.getProperty<ChunkMeta>(issueKey, metaKey(baseKey));
  const chunks = Math.ceil(items.length / perChunk);
  for (let i = 0; i < chunks; i++) {
    await client.setProperty(issueKey, chunkKey(baseKey, i), items.slice(i * perChunk, (i + 1) * perChunk));
  }
  await client.setProperty(issueKey, metaKey(baseKey), { chunks } satisfies ChunkMeta);
  for (let i = chunks; i < (previous?.chunks ?? 0); i++) {
    await client.deleteProperty(issueKey, chunkKey(baseKey, i));
  }
}
