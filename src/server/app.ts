import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerApi } from './api/index.js';
import type { ApiDeps } from './api/deps.js';
import { McpTokenStore } from './mcp/auth.js';
import { registerMcp, registerMcpSettings } from './mcp/server.js';
import { DEFAULT_PORT } from './port.js';
import { DEV_FLAG, registerLocalOnly } from './security/local-only.js';

export type AppDeps = ApiDeps;

export interface AppOptions {
  /** The port the app listens on; the Host and Origin checks and the MCP endpoint URL use it. Default 4780. */
  port?: number;
  /** Default: `LEAD_OUTREACH_DEV === '1'` (set by `npm run dev`). Accepts the Vite dev server's Origin too; never the default. */
  dev?: boolean;
}

export { DEFAULT_PORT };

const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string };

export async function buildApp(deps: AppDeps, options: AppOptions = {}): Promise<FastifyInstance> {
  const port = options.port ?? DEFAULT_PORT;
  const dev = options.dev ?? process.env[DEV_FLAG] === '1';
  // No request logger: bodies of setup routes carry passwords and must never be logged.
  const app = Fastify({ logger: false });

  // First hook of the app, so it covers every route registered later: the API, /mcp and the static UI.
  registerLocalOnly(app, { port, dev });

  app.get('/api/health', async () => ({ ok: true, version: pkg.version, mock: deps.mock === true }));
  await registerApi(app, deps);

  const tokens = new McpTokenStore(deps.secrets);
  // The token is created at start. If the keyring cannot be read, the app still starts and the token check
  // fails closed: every MCP call is answered 401 (see McpTokenStore.verify).
  await tokens.get().catch(() => console.error('mcp token unavailable: the MCP endpoint refuses every request'));
  registerMcp(app, deps, tokens);
  registerMcpSettings(app, tokens, port);

  return app;
}
