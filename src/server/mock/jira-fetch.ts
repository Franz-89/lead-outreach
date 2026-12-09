/**
 * In-memory fake of the Jira Cloud endpoints the app uses, exposed as a `fetch` function so that the real
 * `JiraClient` (and every route and engine part built on it) runs unchanged against it. Mock mode only:
 * nothing here talks to a network.
 */

export interface MockIssue {
  key: string;
  id: string;
  project: string;
  summary: string;
  labels: string[];
  issueType: string;
  properties: Map<string, unknown>;
  fields: Record<string, unknown>;
  comments: { id: string; created: string; body: unknown }[];
}

interface MockField {
  id: string;
  name: string;
  custom: boolean;
  schema: { type: string; custom: string };
  contexts: { id: string; name: string; isGlobalContext: boolean; projectIds: string[]; options: { id: string; value: string; disabled?: boolean }[] }[];
}

export interface MockJira {
  fetch: typeof fetch;
  issues: MockIssue[];
  addIssue(project: string, summary: string, labels: string[], issueType?: string): MockIssue;
  addProject(key: string, name: string): void;
  addField(id: string, name: string, customType: string): void;
  find(key: string): MockIssue | undefined;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const empty = (status: number): Response => new Response(null, { status });

export function createMockJira(): MockJira {
  const issues: MockIssue[] = [];
  const projects: { key: string; name: string; id: string }[] = [];
  const fields: MockField[] = [];
  const counters = new Map<string, number>();
  let nextId = 20000;
  let nextFieldId = 30000;
  let nextContextId = 40000;
  let nextOptionId = 50000;
  let commentClock = Date.now() - 60 * 24 * 3600 * 1000;

  // Every project has one company-managed default screen (screen id = 100 + project index) with one tab.
  const screenFields = new Map<string, string[]>();
  const screenIdOf = (projectId: string) => String(100 + Number(projectId));
  const projectOfScreen = (screenId: string) => projects.find((p) => screenIdOf(p.id) === screenId);

  const find = (key: string) => issues.find((i) => i.key === key);
  const findField = (id: string) => fields.find((f) => f.id === id);

  function addIssue(project: string, summary: string, labels: string[], issueType = 'Task'): MockIssue {
    const n = (counters.get(project) ?? 0) + 1;
    counters.set(project, n);
    const issue: MockIssue = { key: `${project}-${n}`, id: String(nextId++), project, summary, labels, issueType, properties: new Map(), fields: {}, comments: [] };
    issues.push(issue);
    return issue;
  }

  function addProject(key: string, name: string): void {
    projects.push({ key, name, id: String(10 + projects.length) });
  }

  function addField(id: string, name: string, customType: string): void {
    fields.push({
      id,
      name,
      custom: true,
      schema: { type: 'string', custom: customType },
      contexts: [{ id: String(nextContextId++), name: `${name} context`, isGlobalContext: true, projectIds: [], options: [] }],
    });
  }

  async function handle(method: string, url: URL, body: unknown): Promise<Response> {
    const path = url.pathname.replace(/^\/rest\/api\/3/, '');
    let m: RegExpExecArray | null;

    if (method === 'GET' && path === '/myself') return json({ accountId: 'mock-user', displayName: 'Utente di prova' });

    if (method === 'GET' && path === '/project/search') {
      return json({ values: projects, isLast: true });
    }
    if (method === 'GET' && (m = /^\/project\/([^/]+)$/.exec(path))) {
      const p = projects.find((x) => x.key === decodeURIComponent(m![1]!));
      return p ? json({ ...p, style: 'classic', simplified: false }) : empty(404);
    }

    if (method === 'GET' && path === '/issuetypescreenscheme/project') {
      const wanted = url.searchParams.getAll('projectId');
      return json({ values: wanted.map((id) => ({ issueTypeScreenScheme: { id }, projectIds: [id] })), isLast: true });
    }
    if (method === 'GET' && path === '/issuetypescreenscheme/mapping') {
      const wanted = url.searchParams.getAll('issueTypeScreenSchemeId');
      return json({ values: wanted.map((id) => ({ issueTypeId: 'default', issueTypeScreenSchemeId: id, screenSchemeId: id })), isLast: true });
    }
    if (method === 'GET' && path === '/screenscheme') {
      const values = url.searchParams.getAll('id').map((id) => {
        const screen = Number(screenIdOf(id));
        return { id: Number(id), name: `Schema ${id}`, screens: { default: screen, create: screen, edit: screen, view: screen } };
      });
      return json({ values, isLast: true });
    }
    if (method === 'GET' && path === '/screens') {
      const values = url.searchParams.getAll('id').flatMap((id) => {
        const p = projectOfScreen(id);
        return p ? [{ id: Number(id), name: `${p.key}: Schermata predefinita` }] : [];
      });
      return json({ values, isLast: true });
    }
    if ((m = /^\/screens\/([^/]+)\/tabs$/.exec(path)) && method === 'GET') {
      return projectOfScreen(m[1]!) ? json([{ id: 1, name: 'Campi' }]) : empty(404);
    }
    if ((m = /^\/screens\/([^/]+)\/tabs\/1\/fields$/.exec(path))) {
      if (!projectOfScreen(m[1]!)) return empty(404);
      const onScreen = screenFields.get(m[1]!) ?? [];
      if (method === 'GET') return json(onScreen.map((id) => ({ id, name: findField(id)?.name ?? id })));
      if (method === 'POST') {
        const { fieldId } = body as { fieldId: string };
        if (onScreen.includes(fieldId)) return empty(400);
        screenFields.set(m[1]!, [...onScreen, fieldId]);
        return json({ id: fieldId, name: findField(fieldId)?.name ?? fieldId });
      }
    }

    if (method === 'POST' && path === '/search/jql') {
      const { jql } = body as { jql: string };
      const project = /project\s*=\s*"?([A-Za-z0-9_]+)"?/.exec(jql)?.[1];
      const label = /labels\s*=\s*"?([\w-]+)"?/.exec(jql)?.[1];
      const excluded = /labels\s*!=\s*"?([\w-]+)"?/.exec(jql)?.[1];
      const matches = issues.filter(
        (i) => (!project || i.project === project) && (!label || i.labels.includes(label)) && (!excluded || !i.labels.includes(excluded)),
      );
      return json({ issues: matches.map((i) => ({ key: i.key, id: i.id, fields: { summary: i.summary, labels: i.labels, ...i.fields } })), isLast: true });
    }

    if (method === 'POST' && path === '/issue') {
      const f = (body as { fields: { project: { key: string }; issuetype: { name: string }; summary: string; labels: string[] } }).fields;
      const issue = addIssue(f.project.key, f.summary, f.labels, f.issuetype.name);
      return json({ key: issue.key, id: issue.id }, 201);
    }

    if ((m = /^\/issue\/([^/]+)$/.exec(path))) {
      const issue = find(decodeURIComponent(m[1]!));
      if (!issue) return empty(404);
      if (method === 'GET') return json({ key: issue.key, id: issue.id, fields: { summary: issue.summary, labels: issue.labels, ...issue.fields } });
      if (method === 'PUT') {
        const b = body as { fields?: Record<string, unknown>; update?: { labels?: { add?: string; remove?: string }[] } };
        Object.assign(issue.fields, b.fields ?? {});
        for (const op of b.update?.labels ?? []) {
          if (op.add && !issue.labels.includes(op.add)) issue.labels.push(op.add);
          if (op.remove) issue.labels = issue.labels.filter((l) => l !== op.remove);
        }
        return empty(204);
      }
    }

    if ((m = /^\/issue\/([^/]+)\/comment$/.exec(path))) {
      const issue = find(decodeURIComponent(m[1]!));
      if (!issue) return empty(404);
      if (method === 'GET') {
        const startAt = Number(url.searchParams.get('startAt') ?? 0);
        const maxResults = Number(url.searchParams.get('maxResults') ?? 50);
        return json({ startAt, maxResults, total: issue.comments.length, comments: issue.comments.slice(startAt, startAt + maxResults) });
      }
      if (method === 'POST') {
        commentClock += 60_000;
        const comment = { id: String(issue.comments.length + 1), created: new Date(commentClock).toISOString(), body: (body as { body: unknown }).body };
        issue.comments.push(comment);
        return json(comment, 201);
      }
    }

    if (method === 'GET' && (m = /^\/issue\/([^/]+)\/properties$/.exec(path))) {
      const issue = find(decodeURIComponent(m[1]!));
      if (!issue) return empty(404);
      return json({ keys: [...issue.properties.keys()].map((key) => ({ key })) });
    }
    if ((m = /^\/issue\/([^/]+)\/properties\/([^/]+)$/.exec(path))) {
      const issue = find(decodeURIComponent(m[1]!));
      const prop = decodeURIComponent(m[2]!);
      if (!issue) return empty(404);
      if (method === 'GET') return issue.properties.has(prop) ? json({ key: prop, value: issue.properties.get(prop) }) : empty(404);
      if (method === 'PUT') {
        issue.properties.set(prop, body);
        return empty(200);
      }
      if (method === 'DELETE') return issue.properties.delete(prop) ? empty(204) : empty(404);
    }

    if (path === '/field') {
      if (method === 'GET') return json(fields.map((f) => ({ id: f.id, name: f.name, custom: f.custom, schema: f.schema })));
      if (method === 'POST') {
        const b = body as { name: string; type: string };
        addField(`customfield_${nextFieldId++}`, b.name, b.type);
        const f = fields[fields.length - 1]!;
        return json({ id: f.id, name: f.name, custom: true, schema: f.schema }, 201);
      }
    }
    if ((m = /^\/field\/([^/]+)\/context$/.exec(path))) {
      const field = findField(decodeURIComponent(m[1]!));
      if (!field) return empty(404);
      if (method === 'GET') return json({ values: field.contexts.map(({ id, name, isGlobalContext }) => ({ id, name, isGlobalContext })), isLast: true });
      if (method === 'POST') {
        const b = body as { name: string; projectIds?: string[] };
        const ctx = { id: String(nextContextId++), name: b.name, isGlobalContext: !b.projectIds?.length, projectIds: b.projectIds ?? [], options: [] };
        field.contexts.push(ctx);
        return json({ id: ctx.id, name: ctx.name }, 201);
      }
    }
    if (method === 'GET' && (m = /^\/field\/([^/]+)\/context\/projectmapping$/.exec(path))) {
      const field = findField(decodeURIComponent(m[1]!));
      if (!field) return empty(404);
      const wanted = url.searchParams.getAll('contextId');
      const values = field.contexts
        .filter((c) => wanted.includes(c.id))
        .flatMap((c): object[] => (c.isGlobalContext ? [{ contextId: c.id, isGlobalContext: true }] : c.projectIds.map((projectId) => ({ contextId: c.id, projectId }))));
      return json({ values, isLast: true });
    }
    if ((m = /^\/field\/([^/]+)\/context\/([^/]+)\/option$/.exec(path))) {
      const ctx = findField(decodeURIComponent(m[1]!))?.contexts.find((c) => c.id === m![2]);
      if (!ctx) return empty(404);
      if (method === 'GET') return json({ values: ctx.options, isLast: true });
      if (method === 'POST') {
        const created = (body as { options: { value: string }[] }).options.map((o) => ({ id: String(nextOptionId++), value: o.value }));
        ctx.options.push(...created);
        return json({ options: created });
      }
      if (method === 'PUT') {
        for (const o of (body as { options: { id: string; disabled?: boolean }[] }).options) {
          const target = ctx.options.find((x) => x.id === o.id);
          if (target) target.disabled = o.disabled;
        }
        return json({ options: [] });
      }
    }
    return empty(404);
  }

  const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    return handle(method, url, body);
  }) as typeof fetch;

  return { fetch: fakeFetch, issues, addIssue, addProject, addField, find };
}
