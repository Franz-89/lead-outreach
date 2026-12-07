import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import {
  JiraAuthError,
  JiraClient,
  JiraError,
  JiraRateLimitError,
} from '../../../src/server/jira/client.js';

const BASE = 'https://example.atlassian.net';
const server = setupServer();

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function makeClient() {
  const sleep = vi.fn(async () => {});
  const client = new JiraClient(BASE, 'me@example.com', 'secret-token', { sleep });
  return { client, sleep };
}

describe('JiraClient', () => {
  it('sends Basic auth built from email:token', async () => {
    let auth: string | null = null;
    server.use(
      http.get(`${BASE}/rest/api/3/myself`, ({ request }) => {
        auth = request.headers.get('authorization');
        return HttpResponse.json({ accountId: 'a1', displayName: 'Me', extra: 1 });
      }),
    );
    const { client } = makeClient();
    expect(await client.myself()).toEqual({ accountId: 'a1', displayName: 'Me' });
    expect(auth).toBe(`Basic ${Buffer.from('me@example.com:secret-token').toString('base64')}`);
  });

  it('search traverses pages using nextPageToken', async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      http.post(`${BASE}/rest/api/3/search/jql`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if (!body.nextPageToken) {
          return HttpResponse.json({
            issues: [{ key: 'A-1', id: '1', fields: {} }],
            nextPageToken: 'tok2',
            isLast: false,
          });
        }
        return HttpResponse.json({
          issues: [{ key: 'A-2', id: '2', fields: {} }],
          isLast: true,
        });
      }),
    );
    const { client } = makeClient();
    const keys: string[] = [];
    for await (const issue of client.search('project = A', ['summary'])) keys.push(issue.key);
    expect(keys).toEqual(['A-1', 'A-2']);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ jql: 'project = A', fields: ['summary'] });
    expect(bodies[1]).toMatchObject({ nextPageToken: 'tok2' });
  });

  it('listSpaces paginates project/search', async () => {
    server.use(
      http.get(`${BASE}/rest/api/3/project/search`, ({ request }) => {
        const start = Number(new URL(request.url).searchParams.get('startAt') ?? 0);
        if (start === 0) {
          return HttpResponse.json({
            values: [{ key: 'A', name: 'Alpha', id: '1', self: 'x' }],
            isLast: false,
            startAt: 0,
            maxResults: 1,
          });
        }
        return HttpResponse.json({
          values: [{ key: 'B', name: 'Beta', id: '2' }],
          isLast: true,
          startAt: 1,
          maxResults: 1,
        });
      }),
    );
    const { client } = makeClient();
    expect(await client.listSpaces()).toEqual([
      { key: 'A', name: 'Alpha', id: '1' },
      { key: 'B', name: 'Beta', id: '2' },
    ]);
  });

  it('retries a 429 honoring Retry-After and then succeeds', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/rest/api/3/myself`, () => {
        calls++;
        if (calls === 1) {
          return new HttpResponse(null, { status: 429, headers: { 'Retry-After': '1' } });
        }
        return HttpResponse.json({ accountId: 'a1', displayName: 'Me' });
      }),
    );
    const { client, sleep } = makeClient();
    await expect(client.myself()).resolves.toMatchObject({ accountId: 'a1' });
    expect(calls).toBe(2);
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  it('gives up with JiraRateLimitError after 3 retries', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/rest/api/3/myself`, () => {
        calls++;
        return new HttpResponse(null, { status: 429, headers: { 'Retry-After': '2' } });
      }),
    );
    const { client } = makeClient();
    const err = await client.myself().catch((e) => e);
    expect(err).toBeInstanceOf(JiraRateLimitError);
    expect(err.retryAfterMs).toBe(2000);
    expect(calls).toBe(4);
  });

  it('fails at once with JiraRateLimitError when Retry-After asks for more than 60 s', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/rest/api/3/myself`, () => {
        calls++;
        return new HttpResponse(null, { status: 429, headers: { 'Retry-After': '3600' } });
      }),
    );
    const { client, sleep } = makeClient();
    const err = await client.myself().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JiraRateLimitError);
    expect((err as JiraRateLimitError).retryAfterMs).toBe(3_600_000);
    expect(calls).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('gives every request a timeout (30 s by default)', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const hanging: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        signals.push(init?.signal);
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      });
    const client = new JiraClient(BASE, 'me@example.com', 'secret-token', { fetch: hanging, timeoutMs: 20 });
    const err = await client.myself().catch((e: unknown) => e);
    expect((err as Error).name).toBe('TimeoutError');
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it('retries a 5xx once', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/rest/api/3/myself`, () => {
        calls++;
        if (calls === 1) return new HttpResponse(null, { status: 503 });
        return HttpResponse.json({ accountId: 'a1', displayName: 'Me' });
      }),
    );
    const { client } = makeClient();
    await expect(client.myself()).resolves.toBeDefined();
    expect(calls).toBe(2);

    calls = 0;
    server.use(
      http.get(`${BASE}/rest/api/3/myself`, () => {
        calls++;
        return new HttpResponse(null, { status: 500 });
      }),
    );
    const err = await client.myself().catch((e) => e);
    expect(err).toBeInstanceOf(JiraError);
    expect(calls).toBe(2);
  });

  it('retries a 5xx on getIssue once after sleep(500)', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/rest/api/3/issue/A-1`, () => {
        calls++;
        if (calls === 1) return new HttpResponse(null, { status: 502 });
        return HttpResponse.json({ key: 'A-1', id: '1', fields: {} });
      }),
    );
    const { client, sleep } = makeClient();
    await expect(client.getIssue('A-1', ['summary'])).resolves.toMatchObject({ key: 'A-1' });
    expect(calls).toBe(2);
    expect(sleep).toHaveBeenCalledWith(500);
  });

  it('does not retry a 5xx on non-idempotent POSTs', async () => {
    let calls = 0;
    server.use(
      http.post(`${BASE}/rest/api/3/issue/A-1/comment`, () => {
        calls++;
        return new HttpResponse(null, { status: 504 });
      }),
    );
    const { client, sleep } = makeClient();
    const err = await client.addComment('A-1', { type: 'doc', version: 1, content: [] }).catch((e) => e);
    expect(err).toBeInstanceOf(JiraError);
    expect(calls).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('listSpaces requests pages of 50', async () => {
    let max: string | null = null;
    server.use(
      http.get(`${BASE}/rest/api/3/project/search`, ({ request }) => {
        max = new URL(request.url).searchParams.get('maxResults');
        return HttpResponse.json({ values: [], isLast: true });
      }),
    );
    const { client } = makeClient();
    await client.listSpaces();
    expect(max).toBe('50');
  });

  it('setProperty rejects an undefined value before any request', async () => {
    const { client } = makeClient();
    const err = await client.setProperty('A-1', 'p', undefined).catch((e) => e);
    expect(err).toBeInstanceOf(JiraError);
    expect(err.message).toBe('property value is undefined');
  });

  it('throws JiraAuthError on 401 and 403 without leaking the token', async () => {
    for (const status of [401, 403]) {
      server.use(http.get(`${BASE}/rest/api/3/myself`, () => new HttpResponse(null, { status })));
      const { client } = makeClient();
      const err = await client.myself().catch((e) => e);
      expect(err).toBeInstanceOf(JiraAuthError);
      expect(String(err.message)).not.toContain('secret-token');
      expect(String(err.message)).not.toContain('Basic');
    }
  });

  it('setProperty rejects values over 32768 bytes before any request', async () => {
    const seen = vi.fn();
    server.use(
      http.put(`${BASE}/rest/api/3/issue/A-1/properties/p`, () => {
        seen();
        return new HttpResponse(null, { status: 200 });
      }),
    );
    const { client } = makeClient();
    const big = { text: 'é'.repeat(20000) }; // 2 bytes per char in UTF-8
    const err = await client.setProperty('A-1', 'p', big).catch((e) => e);
    expect(err).toBeInstanceOf(JiraError);
    expect(err.message).toBe('property too large');
    expect(seen).not.toHaveBeenCalled();
  });

  it('property get/set/delete', async () => {
    let stored: unknown;
    server.use(
      http.get(`${BASE}/rest/api/3/issue/A-1/properties/p`, () =>
        stored === undefined
          ? new HttpResponse(null, { status: 404 })
          : HttpResponse.json({ key: 'p', value: stored }),
      ),
      http.put(`${BASE}/rest/api/3/issue/A-1/properties/p`, async ({ request }) => {
        stored = await request.json();
        return new HttpResponse(null, { status: 200 });
      }),
      http.delete(`${BASE}/rest/api/3/issue/A-1/properties/p`, () => {
        stored = undefined;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { client } = makeClient();
    expect(await client.getProperty('A-1', 'p')).toBeNull();
    await client.setProperty('A-1', 'p', { a: 1 });
    expect(await client.getProperty<{ a: number }>('A-1', 'p')).toEqual({ a: 1 });
    await client.deleteProperty('A-1', 'p');
    expect(await client.getProperty('A-1', 'p')).toBeNull();
    // deleting a missing property is not an error
    server.use(
      http.delete(`${BASE}/rest/api/3/issue/A-1/properties/p`, () => new HttpResponse(null, { status: 404 })),
    );
    await expect(client.deleteProperty('A-1', 'p')).resolves.toBeUndefined();
  });

  it('issue operations send the expected payloads', async () => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    server.use(
      http.all(`${BASE}/rest/api/3/*`, async ({ request }) => {
        const url = new URL(request.url);
        const text = await request.text();
        calls.push({
          method: request.method,
          path: url.pathname + url.search,
          body: text ? JSON.parse(text) : undefined,
        });
        if (request.method === 'GET' && url.pathname.endsWith('/field')) {
          return HttpResponse.json([{ id: 'customfield_1', name: 'X', custom: true }]);
        }
        if (request.method === 'GET') {
          return HttpResponse.json({ key: 'A-1', id: '1', fields: { summary: 's' } });
        }
        if (request.method === 'POST' && url.pathname.endsWith('/field')) {
          return HttpResponse.json({ id: 'customfield_2', name: 'N' });
        }
        if (request.method === 'POST' && url.pathname.endsWith('/issue')) {
          return HttpResponse.json({ key: 'A-9', id: '9' });
        }
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { client } = makeClient();
    expect(await client.getIssue('A-1', ['summary', 'labels'])).toMatchObject({ key: 'A-1' });
    await client.updateFields('A-1', { summary: 'n' });
    await client.addComment('A-1', { type: 'doc', version: 1, content: [] });
    await client.addLabels('A-1', ['x']);
    await client.removeLabels('A-1', ['y']);
    expect(await client.listFields()).toHaveLength(1);
    await client.createField({ name: 'N', description: 'd', type: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield' });
    expect(await client.createIssue('A', 'Task', 'sum', ['l'])).toEqual({ key: 'A-9', id: '9' });

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /rest/api/3/issue/A-1?fields=summary%2Clabels',
      'PUT /rest/api/3/issue/A-1',
      'POST /rest/api/3/issue/A-1/comment',
      'PUT /rest/api/3/issue/A-1',
      'PUT /rest/api/3/issue/A-1',
      'GET /rest/api/3/field',
      'POST /rest/api/3/field',
      'POST /rest/api/3/issue',
    ]);
    expect(calls[1].body).toEqual({ fields: { summary: 'n' } });
    expect(calls[2].body).toEqual({ body: { type: 'doc', version: 1, content: [] } });
    expect(calls[3].body).toEqual({ update: { labels: [{ add: 'x' }] } });
    expect(calls[4].body).toEqual({ update: { labels: [{ remove: 'y' }] } });
    expect(calls[7].body).toEqual({
      fields: { project: { key: 'A' }, issuetype: { name: 'Task' }, summary: 'sum', labels: ['l'] },
    });
  });

  it('reads contexts and options, creates contexts and adds options', async () => {
    const { client } = makeClient();
    const calls: { method: string; path: string; body: unknown }[] = [];
    server.use(
      http.get(`${BASE}/rest/api/3/field/customfield_1/context`, ({ request }) => {
        calls.push({ method: 'GET', path: new URL(request.url).pathname, body: null });
        return HttpResponse.json({ values: [{ id: '5', name: 'c', isGlobalContext: true }], isLast: true });
      }),
      http.post(`${BASE}/rest/api/3/field/customfield_1/context`, async ({ request }) => {
        calls.push({ method: 'POST', path: new URL(request.url).pathname, body: await request.json() });
        return HttpResponse.json({ id: '6', name: 'g' }, { status: 201 });
      }),
      http.get(`${BASE}/rest/api/3/field/customfield_1/context/5/option`, ({ request }) => {
        calls.push({ method: 'GET', path: new URL(request.url).pathname, body: null });
        return HttpResponse.json({ values: [{ id: '1', value: 'a' }], isLast: true });
      }),
      http.post(`${BASE}/rest/api/3/field/customfield_1/context/5/option`, async ({ request }) => {
        calls.push({ method: 'POST', path: new URL(request.url).pathname, body: await request.json() });
        return HttpResponse.json({ options: [] });
      }),
    );
    expect(await client.getFieldContexts('customfield_1')).toEqual([{ id: '5', name: 'c', isGlobalContext: true }]);
    expect(await client.createFieldContext('customfield_1', 'g')).toEqual({ id: '6', name: 'g' });
    expect(await client.listFieldOptions('customfield_1', '5')).toEqual([{ id: '1', value: 'a' }]);
    await client.addFieldOptions('customfield_1', '5', ['x', 'y']);
    expect(calls[1]!.body).toEqual({ name: 'g' });
    expect(calls[3]).toEqual({
      method: 'POST',
      path: '/rest/api/3/field/customfield_1/context/5/option',
      body: { options: [{ value: 'x' }, { value: 'y' }] },
    });
  });

  it('reads project mappings, gets a space and enables options', async () => {
    const { client } = makeClient();
    let put: unknown;
    let url = '';
    server.use(
      http.get(`${BASE}/rest/api/3/field/f/context/projectmapping`, ({ request }) => {
        url = request.url;
        return HttpResponse.json({ values: [{ contextId: '5', projectId: '10' }], isLast: true });
      }),
      http.get(`${BASE}/rest/api/3/project/LO`, () => HttpResponse.json({ key: 'LO', name: 'L', id: '10', x: 1 })),
      http.put(`${BASE}/rest/api/3/field/f/context/5/option`, async ({ request }) => {
        put = await request.json();
        return HttpResponse.json({});
      }),
    );
    expect(await client.getContextProjectMappings('f', ['5', '6'])).toEqual([{ contextId: '5', projectId: '10' }]);
    expect(url).toContain('contextId=5&contextId=6');
    expect(await client.getSpace('LO')).toEqual({ key: 'LO', name: 'L', id: '10' });
    await client.enableFieldOptions('f', '5', [{ id: '1', value: 'a', disabled: true }]);
    expect(put).toEqual({ options: [{ id: '1', value: 'a', disabled: false }] });
  });
  it('listComments paginates with startAt/maxResults until total is reached', async () => {
    const { client } = makeClient();
    const urls: string[] = [];
    const all = Array.from({ length: 5 }, (_, i) => ({ id: String(i), created: `c${i}`, body: { n: i }, author: 'x' }));
    server.use(
      http.get(`${BASE}/rest/api/3/issue/LO-1/comment`, ({ request }) => {
        urls.push(request.url);
        const startAt = Number(new URL(request.url).searchParams.get('startAt'));
        return HttpResponse.json({ startAt, total: 5, comments: all.slice(startAt, startAt + 2) });
      }),
    );
    const out: unknown[] = [];
    for await (const c of client.listComments('LO-1')) out.push(c);
    expect(out).toEqual(all.map(({ id, created, body }) => ({ id, created, body })));
    expect(urls[0]).toContain('startAt=0');
  });
});
