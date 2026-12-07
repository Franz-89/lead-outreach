import { vi } from 'vitest';

export interface Call {
  method: string;
  path: string;
  body: unknown;
}

type Handler = unknown | ((call: Call) => unknown);

/**
 * Replaces `fetch` with a stub that answers by `"METHOD /path"` (query string included when given, otherwise
 * matched on the path alone). Returns the list of calls made, so tests can assert on what the page sent.
 */
export function mockFetch(routes: Record<string, Handler>): { calls: Call[] } {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      const call = { method, path: url.pathname + url.search, body };
      calls.push(call);
      const key = [`${method} ${url.pathname}${url.search}`, `${method} ${url.pathname}`].find((k) => k in routes);
      if (!key) return new Response(JSON.stringify({ error: 'not-mocked', message: `${method} ${url.pathname}` }), { status: 404 });
      const h = routes[key];
      const out = typeof h === 'function' ? (h as (c: Call) => unknown)(call) : h;
      return new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }),
  );
  return { calls };
}
