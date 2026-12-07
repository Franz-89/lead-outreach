#!/usr/bin/env node
/**
 * Bridge for MCP clients that only start local processes (stdio): it forwards every message to the HTTP endpoint
 * of the running Lead Outreach app, which does the real work.
 *
 *   LEAD_OUTREACH_MCP_TOKEN=...  lead-outreach-mcp [--url http://127.0.0.1:4780/mcp]
 *
 * The token comes from the environment variable `LEAD_OUTREACH_MCP_TOKEN` (preferred: arguments are visible in the
 * process list) or from `--token`. It is shown in the app, under Impostazioni. Nothing is written to stdout except
 * protocol messages; diagnostics go to stderr and never include the token.
 * Compiled with the server (`npm run build`): `package.json` `bin` points at dist/server/mcp/bridge.js.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

const DEFAULT_URL = 'http://127.0.0.1:4780/mcp';

function option(name: string): string | undefined {
  const args = process.argv.slice(2);
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

const token = process.env.LEAD_OUTREACH_MCP_TOKEN ?? option('token');
const url = process.env.LEAD_OUTREACH_MCP_URL ?? option('url') ?? DEFAULT_URL;

if (!token) {
  console.error('lead-outreach-mcp: token missing. Set LEAD_OUTREACH_MCP_TOKEN (or pass --token); you find it in the app, under Impostazioni.');
  process.exit(1);
}

const stdio = new StdioServerTransport();
const http = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });

/** A request that could not reach the app is answered with an error, so the client does not wait forever. */
function failure(message: JSONRPCMessage, reason: string): void {
  if ('id' in message && 'method' in message) {
    void stdio.send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: `Lead Outreach non risponde: ${reason}` } });
  }
}

stdio.onmessage = (message) => {
  http.send(message).catch((err: unknown) => {
    const reason = err instanceof Error ? err.message.replaceAll(token, '***') : 'errore sconosciuto';
    console.error(`lead-outreach-mcp: ${reason}`);
    failure(message, reason);
  });
};
http.onmessage = (message) => {
  void stdio.send(message);
};
http.onerror = (err) => console.error(`lead-outreach-mcp: ${err.message.replaceAll(token, '***')}`);
stdio.onerror = (err) => console.error(`lead-outreach-mcp: ${err.message}`);
stdio.onclose = () => {
  void http.close().finally(() => process.exit(0));
};

await http.start();
await stdio.start();
