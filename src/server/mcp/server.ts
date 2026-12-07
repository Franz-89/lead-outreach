import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import type { ApiDeps } from '../api/deps.js';
import { McpTokenStore } from './auth.js';
import { buildTools, toolErrorText } from './tools.js';

/** One MCP server instance with the 14 tools. Stateless: a new one serves each request. */
export function createMcpServer(deps: ApiDeps): McpServer {
  const server = new McpServer({ name: 'lead-outreach', version: '0.1.0' });
  for (const tool of buildTools(deps)) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.input,
        annotations: { readOnlyHint: tool.readOnly, destructiveHint: false, openWorldHint: false },
      },
      async (args: unknown) => {
        try {
          const result = await tool.run(args);
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        } catch (err) {
          return { isError: true, content: [{ type: 'text' as const, text: toolErrorText(err) }] };
        }
      },
    );
  }
  return server;
}

/**
 * `POST /mcp` (Streamable HTTP, stateless, plain JSON answers) behind the bearer token. The Host/Origin check of
 * `registerLocalOnly` runs before it. `GET`/`DELETE` have no session to serve and answer 405 once authenticated.
 */
export function registerMcp(app: FastifyInstance, deps: ApiDeps, tokens: McpTokenStore): void {
  app.route({
    method: ['POST', 'GET', 'DELETE'],
    url: '/mcp',
    onRequest: async (req, reply) => {
      if (await tokens.verify(McpTokenStore.bearer(req.headers.authorization))) return undefined;
      return reply.code(401).header('www-authenticate', 'Bearer realm="lead-outreach"').send({ error: 'unauthorized', message: 'Token MCP mancante o non valido' });
    },
    handler: async (req, reply) => {
      const server = createMcpServer(deps);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      reply.raw.on('close', () => {
        void transport.close();
        void server.close();
      });
      reply.hijack();
      try {
        await server.connect(transport);
        await transport.handleRequest(req.raw, reply.raw, req.body);
      } catch {
        if (!reply.raw.headersSent) {
          reply.raw.writeHead(500, { 'content-type': 'application/json' });
          reply.raw.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
        }
      }
    },
  });
}

/** The settings endpoints behind the "Collegamento IA desktop" panel: the only place that returns the token. */
export function registerMcpSettings(app: FastifyInstance, tokens: McpTokenStore, port: number): void {
  {
    const url = `http://127.0.0.1:${port}/mcp`;
    const view = (token: string) => ({
      token,
      url,
      approvalNote: 'L’approvazione delle bozze da IA esterna è spenta in ogni spazio finché non la accendi dalle impostazioni dello spazio.',
    });
    app.get('/api/settings/mcp', async () => view(await tokens.get()));
    app.post('/api/settings/mcp/regenerate', async () => view(await tokens.regenerate()));
  }
}
