import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';

// Dependencies grow in later tasks.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface AppDeps {}

const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string };

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  void deps;
  const app = Fastify({ logger: false });

  app.get('/api/health', async () => ({ ok: true, version: pkg.version }));

  return app;
}
