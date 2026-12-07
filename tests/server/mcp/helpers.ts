import type { Harness } from '../api/harness.js';

export const TOOL_NAMES = [
  'list_spaces',
  'list_conversations',
  'get_thread',
  'get_queue',
  'get_mailbox_health',
  'list_templates',
  'get_updates',
  'update_draft',
  'regenerate_draft',
  'pause_space',
  'resume_space',
  'exclude_address',
  'mark_concluded',
  'approve_drafts',
];

const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

/** The token the app generated at start, read from the (in-memory) secret store the harness injected. */
export async function tokenOf(h: Harness): Promise<string> {
  const token = await h.secrets.get('mcp-token');
  if (!token) throw new Error('the app did not create an MCP token');
  return token;
}

/** One JSON-RPC request to POST /mcp; the answer may come as plain JSON or as one SSE event. */
export async function rpc(h: Harness, token: string | null, method: string, params?: unknown, id = 1) {
  const headers: Record<string, string> = { ...MCP_HEADERS, ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const res = await h.inject('POST', '/mcp', { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }, headers);
  let message = res.json;
  if (message === null && res.raw.includes('data:')) {
    const line = res.raw.split('\n').find((l) => l.startsWith('data:'));
    message = line ? JSON.parse(line.slice(5)) : null;
  }
  return { status: res.status, raw: res.raw, message };
}

export interface ToolOutcome {
  /** True when the tool (or the argument validation) refused. */
  isError: boolean;
  text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

export async function callTool(h: Harness, token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> {
  const { status, message, raw } = await rpc(h, token, 'tools/call', { name, arguments: args });
  if (status !== 200) throw new Error(`tools/call ${name} -> HTTP ${status}: ${raw}`);
  if (message?.error) return { isError: true, text: String(message.error.message), data: null };
  const text: string = message.result.content.map((c: { text: string }) => c.text).join('\n');
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    // an error message is plain text
  }
  return { isError: message.result.isError === true, text, data };
}
