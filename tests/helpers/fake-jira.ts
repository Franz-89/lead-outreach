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
}

export function createFakeJira(baseUrl: string) {
  const issues: FakeIssue[] = [];
  let nextId = 10000;
  const counters = new Map<string, number>();

  /** Ordered log of property writes/deletes, as `PUT key` / `DELETE key`, for ordering assertions. */
  const propertyLog: string[] = [];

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
    };
    issues.push(issue);
    return issue;
  }

  const find = (key: string) => issues.find((i) => i.key === key);
  const base = `${baseUrl}/rest/api/3`;

  const handlers = [
    http.post(`${base}/search/jql`, async ({ request }) => {
      const { jql } = (await request.json()) as { jql: string };
      const project = /project\s*=\s*"?([A-Za-z0-9_]+)"?/.exec(jql)?.[1];
      const label = /labels\s*=\s*"?([\w-]+)"?/.exec(jql)?.[1];
      const matches = issues.filter(
        (i) => (!project || i.project === project) && (!label || i.labels.includes(label)),
      );
      return HttpResponse.json({
        issues: matches.map((i) => ({ key: i.key, id: i.id, fields: { summary: i.summary } })),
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
  ];

  return { handlers, issues, addIssue, find, propertyLog };
}
