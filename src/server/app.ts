import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerApi } from './api/index.js';
import type { ApiDeps } from './api/deps.js';
import { McpTokenStore } from './mcp/auth.js';
import { registerMcp, registerMcpSettings } from './mcp/server.js';
import { registerLocalOnly } from './security/local-only.js';

export type AppDeps = ApiDeps;

export interface AppOptions {
  /** The port the app listens on; the Host and Origin checks and the MCP endpoint URL use it. Default 4780. */
  port?: number;
  /** Default: `NODE_ENV === 'production'`. Outside production the Vite dev server's origin is accepted too. */
  production?: boolean;
}

export const DEFAULT_PORT = 4780;

const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string };

export async function buildApp(deps: AppDeps, options: AppOptions = {}): Promise<FastifyInstance> {
  const port = options.port ?? DEFAULT_PORT;
  const production = options.production ?? process.env.NODE_ENV === 'production';
  // No request logger: bodies of setup routes carry passwords and must never be logged.
  const app = Fastify({ logger: false });

  // First hook of the app, so it covers every route registered later: the API, /mcp and the static UI.
  registerLocalOnly(app, { port, production });

  app.get('/api/health', async () => ({ ok: true, version: pkg.version, mock: deps.mock === true }));
  await registerApi(app, deps);

  const tokens = new McpTokenStore(deps.secrets);
  // The token is created at start; a keyring that cannot be read only disables MCP (every call is 401).
  await tokens.get().catch(() => console.error('mcp token unavailable: the MCP endpoint refuses every request'));
  registerMcp(app, deps, tokens);
  registerMcpSettings(app, tokens, port);

  return app;
}
