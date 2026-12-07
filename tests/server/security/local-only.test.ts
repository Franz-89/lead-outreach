import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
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

  it('without the dev flag the Vite origin and host are rejected, whatever NODE_ENV is', async () => {
    const saved = process.env.NODE_ENV;
    delete process.env.NODE_ENV;
    try {
      const h = await makeHarness({ app: { dev: false } });
      expect((await h.inject('GET', '/api/health', undefined, { origin: 'http://127.0.0.1:5173' })).status).toBe(403);
      expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:5173' })).status).toBe(403);
      expect((await h.inject('GET', '/api/settings/mcp', undefined, { origin: 'http://localhost:5173' })).status).toBe(403);
      expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:4780', origin: 'http://127.0.0.1:4780' })).status).toBe(200);
    } finally {
      if (saved !== undefined) process.env.NODE_ENV = saved;
    }
  });

  it('with LEAD_OUTREACH_DEV the Vite origin (behind the proxy, Host :4780) is accepted, the Vite host never', async () => {
    const h = await makeHarness({ app: { dev: true } });
    expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:4780', origin: 'http://127.0.0.1:5173' })).status).toBe(200);
    expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:4780', origin: 'http://localhost:5173' })).status).toBe(200);
    expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:5173' })).status).toBe(403);
    expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' })).status).toBe(403);
    expect((await h.inject('GET', '/api/health', undefined, { origin: 'http://127.0.0.1:5174' })).status).toBe(403);
  });

  it('the dev flag is read from LEAD_OUTREACH_DEV=1 only', async () => {
    const saved = process.env.LEAD_OUTREACH_DEV;
    try {
      process.env.LEAD_OUTREACH_DEV = '1';
      expect((await (await makeHarness()).inject('GET', '/api/health', undefined, { origin: 'http://127.0.0.1:5173' })).status).toBe(200);
      process.env.LEAD_OUTREACH_DEV = 'true';
      expect((await (await makeHarness()).inject('GET', '/api/health', undefined, { origin: 'http://127.0.0.1:5173' })).status).toBe(403);
    } finally {
      if (saved === undefined) delete process.env.LEAD_OUTREACH_DEV;
      else process.env.LEAD_OUTREACH_DEV = saved;
    }
  });

  it('rejects Sec-Fetch-Site: cross-site even with a good Host and no Origin; same-origin and none pass', async () => {
    const h = await makeHarness();
    expect((await h.inject('GET', '/api/health', undefined, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await h.inject('GET', '/api/settings/mcp', undefined, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await h.inject('GET', '/api/health', undefined, { 'sec-fetch-site': 'same-origin' })).status).toBe(200);
    expect((await h.inject('GET', '/api/health', undefined, { 'sec-fetch-site': 'none' })).status).toBe(200);
  });

  it('covers the static UI too (fastifyStatic as in production): a foreign Host gets 403', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lo-static-'));
    try {
      writeFileSync(join(dir, 'index.html'), '<!doctype html><title>ui</title>');
      const h = await makeHarness();
      await h.app.register(fastifyStatic, { root: dir });
      expect((await h.inject('GET', '/index.html')).status).toBe(200);
      expect((await h.inject('GET', '/index.html', undefined, { host: 'attacker.test:4780' })).status).toBe(403);
      expect((await h.inject('GET', '/index.html', undefined, { origin: 'https://evil.example' })).status).toBe(403);
      expect((await h.inject('GET', '/missing.js', undefined, { host: 'attacker.test:4780' })).status).toBe(403);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('follows the configured port', async () => {
    const h = await makeHarness({ app: { port: 5000 } });
    expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:5000' })).status).toBe(200);
    expect((await h.inject('GET', '/api/health', undefined, { host: '127.0.0.1:4780' })).status).toBe(403);
  });
});
