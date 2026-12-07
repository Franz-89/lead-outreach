import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { makeHarness, server } from '../api/harness.js';
import { TOOL_NAMES, tokenOf } from './helpers.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const BRIDGE = fileURLToPath(new URL('../../../src/server/mcp/bridge.ts', import.meta.url));

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function connect(url: string, token: string | undefined): Promise<Client> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), LEAD_OUTREACH_MCP_URL: url };
  delete env.LEAD_OUTREACH_MCP_TOKEN;
  if (token) env.LEAD_OUTREACH_MCP_TOKEN = token;
  const client = new Client({ name: 'bridge-test', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', BRIDGE], env, stderr: 'pipe' }));
  return client;
}

describe('lead-outreach-mcp bridge (stdio to HTTP, src/server/mcp/bridge.ts)', () => {
  it('forwards initialize, tools/list and tools/call to the running app', async () => {
    const port = await freePort();
    const live = await makeHarness({ app: { port } });
    await live.app.listen({ host: '127.0.0.1', port });
    const client = await connect(`http://127.0.0.1:${port}/mcp`, await tokenOf(live));
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
      const out = await client.callTool({ name: 'get_mailbox_health', arguments: {} });
      expect(out.isError).toBeFalsy();
      expect(JSON.stringify(out.content)).toContain('sender@example.com');
    } finally {
      await client.close();
      await live.app.close();
    }
  }, 30_000);

  it('refuses to start without a token', async () => {
    await expect(connect('http://127.0.0.1:1/mcp', undefined)).rejects.toThrow();
  }, 30_000);
});
