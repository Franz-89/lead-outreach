import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app.js';

describe('buildApp', () => {
  it('GET /api/health returns ok', async () => {
    const app = await buildApp({});
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(typeof body.version).toBe('string');
    await app.close();
  });
});
