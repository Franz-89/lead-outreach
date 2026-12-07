import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_HEADERS, makeHarness, server } from './api/harness.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterAll(() => server.close());

describe('buildApp', () => {
  it('GET /api/health returns ok', async () => {
    const { app } = await makeHarness();
    const res = await app.inject({ method: 'GET', url: '/api/health', headers: LOCAL_HEADERS });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(typeof body.version).toBe('string');
    await app.close();
  });

  it('answers unknown API routes with a JSON 404 and no stack trace', async () => {
    const { app } = await makeHarness();
    const res = await app.inject({ method: 'GET', url: '/api/nope', headers: LOCAL_HEADERS });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('at ');
  });
});
