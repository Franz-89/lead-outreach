import { http, HttpResponse } from 'msw';

/**
 * Minimal in-memory fake of the Jira Cloud endpoints used by JiraClient, for msw.
 *
 * Supports: create issue, search/jql (only `project = "X"` and `labels = Y` clauses
 * joined by AND), and issue properties (GET/PUT/DELETE). Everything else is unhandled.
 *
 * Usage: `const fake = createFakeJira(BASE); server.use(...fake.handlers);`
 */
export interface FakeIssue {
  key: string;
  id: string;
  project: string;
  summary: string;
  labels: string[];
  issueType: string;
  properties: Map<string, unknown>;
  /** Custom/system field values returned by search and written by PUT issue. */
  fields: Record<string, unknown>;
  comments: { id: string; created: string; body: unknown }[];
}

export interface FakeField {
  id: string;
  name: string;
  custom: boolean;
  schema: { type: string; custom: string };
  contexts: {
    id: string;
    name: string;
    isGlobalContext: boolean;
    /** Projects the context is limited to (empty when global). */
    projectIds: string[];
    options: { id: string; value: string; disabled?: boolean }[];
  }[];
}

export interface FakeJiraOptions {
  /** When false, new select fields get no default context (Jira normally creates a global one). */
  defaultContext?: boolean;
}

export function createFakeJira(baseUrl: string, fakeOptions: FakeJiraOptions = {}) {
  const issues: FakeIssue[] = [];
  let nextId = 10000;
  const counters = new Map<string, number>();

  /** Ordered log of property writes/deletes, as `PUT key` / `DELETE key`, for ordering assertions. */
  const propertyLog: string[] = [];
  /** JQL strings received by search/jql. */
  const searchLog: string[] = [];

  function addIssue(project: string, summary: string, labels: string[], issueType = 'Task') {
    const n = (counters.get(project) ?? 0) + 1;
    counters.set(project, n);
    const issue: FakeIssue = {
      key: `${project}-${n}`,
      id: String(nextId++),
      project,
      summary,
      labels,
      issueType,
      properties: new Map(),
      fields: {},
      comments: [],
    };
    issues.push(issue);
    return issue;
  }

  const fields: FakeField[] = [];
  let nextFieldId = 10100;
  let nextContextId = 20000;
  let nextOptionId = 30000;

  function addField(name: string, customType: string, withContext = true): FakeField {
    const field: FakeField = {
      id: `customfield_${nextFieldId++}`,
      name,
      custom: true,
      schema: { type: 'string', custom: customType },
      contexts: [],
    };
    if (withContext) {
      field.contexts.push({ id: String(nextContextId++), name: `${name} context`, isGlobalContext: true, projectIds: [], options: [] });
    }
    fields.push(field);
    return field;
  }

  /** Project ids by key, assigned on first use. */
  const projects = new Map<string, string>();
  const projectId = (key: string) => {
    if (!projects.has(key)) projects.set(key, String(10 + projects.size));
    return projects.get(key)!;
  };
  const findField = (id: string) => fields.find((f) => f.id === id);
  const find = (key: string) => issues.find((i) => i.key === key);
  const base = `${baseUrl}/rest/api/3`;

  const handlers = [
    http.post(`${base}/search/jql`, async ({ request }) => {
      const { jql } = (await request.json()) as { jql: string };
      const project = /project\s*=\s*"?([A-Za-z0-9_]+)"?/.exec(jql)?.[1];
      const label = /labels\s*=\s*"?([\w-]+)"?/.exec(jql)?.[1];
      const excluded = /labels\s*!=\s*"?([\w-]+)"?/.exec(jql)?.[1];
      searchLog.push(jql);
      const matches = issues.filter(
        (i) =>
          (!project || i.project === project) &&
          (!label || i.labels.includes(label)) &&
          (!excluded || !i.labels.includes(excluded)),
      );
      return HttpResponse.json({
        issues: matches.map((i) => ({
          key: i.key,
          id: i.id,
          fields: { summary: i.summary, labels: i.labels, ...i.fields },
        })),
        isLast: true,
      });
    }),
    http.post(`${base}/issue`, async ({ request }) => {
      const body = (await request.json()) as {
        fields: {
          project: { key: string };
          issuetype: { name: string };
          summary: string;
          labels: string[];
        };
      };
      const f = body.fields;
      const issue = addIssue(f.project.key, f.summary, f.labels, f.issuetype.name);
      return HttpResponse.json({ key: issue.key, id: issue.id }, { status: 201 });
    }),
    http.put(`${base}/issue/:key`, async ({ params, request }) => {
      const issue = find(String(params.key));
      if (!issue) return new HttpResponse(null, { status: 404 });
      const { fields: updates } = (await request.json()) as { fields?: Record<string, unknown> };
      Object.assign(issue.fields, updates ?? {});
      return new HttpResponse(null, { status: 204 });
    }),
    http.get(`${base}/issue/:key/comment`, ({ params, request }) => {
      const issue = find(String(params.key));
      if (!issue) return new HttpResponse(null, { status: 404 });
      const url = new URL(request.url);
      const startAt = Number(url.searchParams.get('startAt') ?? 0);
      const maxResults = Number(url.searchParams.get('maxResults') ?? 50);
      return HttpResponse.json({
        startAt,
        maxResults,
        total: issue.comments.length,
        comments: issue.comments.slice(startAt, startAt + maxResults),
      });
    }),
    http.post(`${base}/issue/:key/comment`, async ({ params, request }) => {
      const issue = find(String(params.key));
      if (!issue) return new HttpResponse(null, { status: 404 });
      const { body } = (await request.json()) as { body: unknown };
      const comment = {
        id: String(issue.comments.length + 1),
        created: new Date(Date.UTC(2026, 0, 1, 0, 0, issue.comments.length)).toISOString(),
        body,
      };
      issue.comments.push(comment);
      return HttpResponse.json(comment, { status: 201 });
    }),
    http.get(`${base}/issue/:key/properties`, ({ params }) => {
      const issue = find(String(params.key));
      if (!issue) return new HttpResponse(null, { status: 404 });
      return HttpResponse.json({ keys: [...issue.properties.keys()].map((key) => ({ key, self: `${base}/issue/${issue.key}/properties/${key}` })) });
    }),
    http.get(`${base}/issue/:key/properties/:prop`, ({ params }) => {
      const issue = find(String(params.key));
      const prop = String(params.prop);
      if (!issue || !issue.properties.has(prop)) return new HttpResponse(null, { status: 404 });
      return HttpResponse.json({ key: prop, value: issue.properties.get(prop) });
    }),
    http.put(`${base}/issue/:key/properties/:prop`, async ({ params, request }) => {
      const issue = find(String(params.key));
      if (!issue) return new HttpResponse(null, { status: 404 });
      issue.properties.set(String(params.prop), await request.json());
      propertyLog.push(`PUT ${String(params.prop)}`);
      return new HttpResponse(null, { status: 200 });
    }),
    http.delete(`${base}/issue/:key/properties/:prop`, ({ params }) => {
      const issue = find(String(params.key));
      const prop = String(params.prop);
      if (!issue || !issue.properties.delete(prop)) return new HttpResponse(null, { status: 404 });
      propertyLog.push(`DELETE ${prop}`);
      return new HttpResponse(null, { status: 204 });
    }),
    http.get(`${base}/field`, () =>
      HttpResponse.json(fields.map((f) => ({ id: f.id, name: f.name, custom: f.custom, schema: f.schema }))),
    ),
    http.post(`${base}/field`, async ({ request }) => {
      const body = (await request.json()) as { name: string; type: string };
      const field = addField(body.name, body.type, fakeOptions.defaultContext ?? true);
      return HttpResponse.json(
        { id: field.id, name: field.name, custom: true, schema: field.schema },
        { status: 201 },
      );
    }),
    http.get(`${base}/field/:id/context`, ({ params }) => {
      const field = findField(String(params.id));
      if (!field) return new HttpResponse(null, { status: 404 });
      return HttpResponse.json({
        values: field.contexts.map(({ id, name, isGlobalContext }) => ({ id, name, isGlobalContext })),
        isLast: true,
      });
    }),
    http.get(`${base}/project/:key`, ({ params }) =>
      HttpResponse.json({ key: String(params.key), name: String(params.key), id: projectId(String(params.key)) }),
    ),
    http.get(`${base}/field/:id/context/projectmapping`, ({ params, request }) => {
      const field = findField(String(params.id));
      if (!field) return new HttpResponse(null, { status: 404 });
      const wanted = new URL(request.url).searchParams.getAll('contextId');
      const values = field.contexts
        .filter((c) => wanted.includes(c.id))
        .flatMap((c): { contextId: string; projectId?: string; isGlobalContext?: boolean }[] =>
          c.isGlobalContext
            ? [{ contextId: c.id, isGlobalContext: true }]
            : c.projectIds.map((projectId) => ({ contextId: c.id, projectId })),
        );
      return HttpResponse.json({ values, isLast: true });
    }),
    http.put(`${base}/field/:id/context/:ctx/option`, async ({ params, request }) => {
      const ctx = findField(String(params.id))?.contexts.find((c) => c.id === String(params.ctx));
      if (!ctx) return new HttpResponse(null, { status: 404 });
      const { options } = (await request.json()) as { options: { id: string; disabled?: boolean }[] };
      for (const o of options) {
        const target = ctx.options.find((x) => x.id === o.id);
        if (target) target.disabled = o.disabled;
      }
      return HttpResponse.json({ options });
    }),
    http.post(`${base}/field/:id/context`, async ({ params, request }) => {
      const field = findField(String(params.id));
      if (!field) return new HttpResponse(null, { status: 404 });
      const { name, projectIds } = (await request.json()) as { name: string; projectIds?: string[] };
      const ctx = {
        id: String(nextContextId++),
        name,
        isGlobalContext: !projectIds?.length,
        projectIds: projectIds ?? [],
        options: [],
      };
      field.contexts.push(ctx);
      return HttpResponse.json({ id: ctx.id, name: ctx.name }, { status: 201 });
    }),
    http.get(`${base}/field/:id/context/:ctx/option`, ({ params }) => {
      const ctx = findField(String(params.id))?.contexts.find((c) => c.id === String(params.ctx));
      if (!ctx) return new HttpResponse(null, { status: 404 });
      return HttpResponse.json({ values: ctx.options, isLast: true });
    }),
    http.post(`${base}/field/:id/context/:ctx/option`, async ({ params, request }) => {
      const ctx = findField(String(params.id))?.contexts.find((c) => c.id === String(params.ctx));
      if (!ctx) return new HttpResponse(null, { status: 404 });
      const { options } = (await request.json()) as { options: { value: string }[] };
      const created = options.map((o) => ({ id: String(nextOptionId++), value: o.value }));
      ctx.options.push(...created);
      return HttpResponse.json({ options: created });
    }),
  ];

  return { handlers, issues, addIssue, find, propertyLog, searchLog, fields, addField, projectId };
}
