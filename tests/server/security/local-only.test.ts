import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { makeHarness, server } from '../api/harness.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('local-only (Host and Origin check on the whole app)', () => {
  it('rejects a foreign Origin with 403', async () => {
    const h = await makeHarness();
    const res = await h.inject('GET', '/api/health', undefined, { origin: 'https://evil.example' });
    expect(res.status).toBe(403);
  });

  it('rejects a foreign Host (DNS rebinding) with 403', async () => {
    const h = await makeHarness();
    const res = await h.inject('GET', '/api/health', undefined, { host: 'attacker.test:4780' });
    expect(res.status).toBe(403);
  });

  it('accepts 127.0.0.1:4780 without Origin', async () => {
    const h = await makeHarness();
    const res = await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:4780' });
    expect(res.status).toBe(200);
  });

  it('accepts localhost:4780 and the same-origin Origin of the UI', async () => {
    const h = await makeHarness();
    expect((await h.inject('GET', '/api/health', undefined, { host: 'localhost:4780' })).status).toBe(200);
    expect((await h.inject('POST', '/api/spaces/LO/pause', undefined, { origin: 'http://127.0.0.1:4780' })).status).not.toBe(403);
    expect((await h.inject('GET', '/api/health', undefined, { host: 'localhost:4780', origin: 'http://localhost:4780' })).status).toBe(200);
  });

  it('rejects the right host on the wrong port, a missing Host, and the opaque Origin "null"', async () => {
    const h = await makeHarness();
    expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:9999' })).status).toBe(403);
    expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1' })).status).toBe(403);
    expect((await h.inject('GET', '/api/health', undefined, { origin: 'null' })).status).toBe(403);
    expect((await h.inject('GET', '/api/health', undefined, { origin: 'http://127.0.0.1:4780.evil.example' })).status).toBe(403);
  });

  it('applies to /mcp, the token endpoints and unknown paths, before any authentication', async () => {
    const h = await makeHarness();
    const evil = { origin: 'https://evil.example' };
    for (const [method, url] of [['POST', '/mcp'], ['GET', '/api/settings/mcp'], ['POST', '/api/settings/mcp/regenerate'], ['GET', '/anything']] as const) {
      expect((await h.inject(method, url, undefined, evil)).status, `${method} ${url}`).toBe(403);
    }
  });

  it('outside production the Vite dev origin and host are accepted, so `npm run dev` keeps working', async () => {
    const h = await makeHarness({ app: { production: false } });
    const dev = { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' };
    expect((await h.inject('GET', '/api/health', undefined, dev)).status).toBe(200);
    expect((await h.inject('GET', '/api/health', undefined, { host: 'localhost:5173', origin: 'http://localhost:5173' })).status).toBe(200);
  });

  it('in production mode the Vite origin and host are rejected', async () => {
    const h = await makeHarness({ app: { production: true } });
    expect((await h.inject('GET', '/api/health', undefined, { origin: 'http://127.0.0.1:5173' })).status).toBe(403);
    expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:5173' })).status).toBe(403);
    expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:4780', origin: 'http://127.0.0.1:4780' })).status).toBe(200);
  });

  it('follows the configured port', async () => {
    const h = await makeHarness({ app: { port: 5000 } });
    expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:5000' })).status).toBe(200);
    expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:4780' })).status).toBe(403);
  });
});
