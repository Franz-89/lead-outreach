import { describe, expect, it } from 'vitest';
import { MemorySecretStore } from '../../../src/server/config/secrets.js';
import { MCP_TOKEN_KEY, McpTokenStore } from '../../../src/server/mcp/auth.js';

describe('McpTokenStore', () => {
  it('generates 32 random bytes as base64url once and keeps it in the secret store under mcp-token', async () => {
    const secrets = new MemorySecretStore();
    const tokens = new McpTokenStore(secrets);
    const token = await tokens.get();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(await secrets.get(MCP_TOKEN_KEY)).toBe(token);
    expect(await tokens.get()).toBe(token);
    expect(await new McpTokenStore(secrets).get()).toBe(token);
  });

  it('verifies only the exact token', async () => {
    const tokens = new McpTokenStore(new MemorySecretStore());
    const token = await tokens.get();
    expect(await tokens.verify(token)).toBe(true);
    for (const bad of [undefined, '', 'x', `${token}x`, token.slice(0, -1), token.toUpperCase()]) {
      expect(await tokens.verify(bad), String(bad)).toBe(false);
    }
  });

  it('regenerate replaces the token and invalidates the old one', async () => {
    const secrets = new MemorySecretStore();
    const tokens = new McpTokenStore(secrets);
    const old = await tokens.get();
    const next = await tokens.regenerate();
    expect(next).not.toBe(old);
    expect(await secrets.get(MCP_TOKEN_KEY)).toBe(next);
    expect(await tokens.verify(old)).toBe(false);
    expect(await tokens.verify(next)).toBe(true);
  });

  it('parses a Bearer header', () => {
    expect(McpTokenStore.bearer('Bearer abc')).toBe('abc');
    expect(McpTokenStore.bearer('bearer abc')).toBe('abc');
    expect(McpTokenStore.bearer('Basic abc')).toBeUndefined();
    expect(McpTokenStore.bearer(undefined)).toBeUndefined();
  });
});
