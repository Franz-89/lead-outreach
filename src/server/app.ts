import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerApi } from './api/index.js';
import type { ApiDeps } from './api/deps.js';

export type AppDeps = ApiDeps;

const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string };

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  // No request logger: bodies of setup routes carry passwords and must never be logged.
  const app = Fastify({ logger: false });

  // Task 8.4 adds its `onRequest` hooks (Host/Origin check, MCP token) here, before the routes are registered,
  // so they apply to the whole API.

  app.get('/api/health', async () => ({ ok: true, version: pkg.version, mock: deps.mock === true }));
  await registerApi(app, deps);

  return app;
}
