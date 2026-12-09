import type {
  Adf,
  JiraField,
  JiraFieldContext,
  JiraFieldDefinition,
  JiraFieldOption,
  JiraIssue,
  JiraScreenScheme,
  JiraScreenTab,
  JiraSpace,
  JiraUser,
} from './types.js';

export class JiraError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'JiraError';
  }
}

export class JiraAuthError extends JiraError {
  constructor(message: string, status: number) {
    super(message, status);
    this.name = 'JiraAuthError';
  }
}

export class JiraRateLimitError extends JiraError {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message, 429);
    this.name = 'JiraRateLimitError';
  }
}

export interface JiraClientOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Per-request timeout. Defaults to 30 s. */
  timeoutMs?: number;
}

const MAX_RATE_LIMIT_RETRIES = 3;
const DEFAULT_RETRY_AFTER_MS = 1000;
const MAX_PROPERTY_BYTES = 32768;
const PAGE_SIZE = 100;
const SPACES_PAGE_SIZE = 50; // documented max for /project/search
const SERVER_ERROR_RETRY_DELAY_MS = 500;
/** A longer Retry-After is not waited for: the call fails and the caller retries later. */
const MAX_RETRY_AFTER_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

function parseRetryAfter(header: string | null): number {
  if (header === null) return DEFAULT_RETRY_AFTER_MS;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return DEFAULT_RETRY_AFTER_MS;
}

export class JiraClient {
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;

  constructor(
    baseUrl: string,
    email: string,
    token: string,
    options: JiraClientOptions = {},
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.authHeader = `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  /** 5xx retries are limited to idempotent calls; POSTs that create things must not be repeated. */
  private isRetryableOnServerError(method: string, path: string): boolean {
    if (method === 'GET' || method === 'PUT' || method === 'DELETE') return true;
    return method === 'POST' && path.split('?')[0] === '/rest/api/3/search/jql';
  }

  /** Performs a request with retry policy; returns the raw response for 2xx (and 404 if allowed). */
  private async request(
    method: string,
    path: string,
    opts: { body?: unknown; allow404?: boolean } = {},
  ): Promise<Response> {
    let rateLimitRetries = 0;
    let serverErrorRetried = false;
    for (;;) {
      const res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: this.authHeader,
          Accept: 'application/json',
          ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.ok) return res;
      if (res.status === 404 && opts.allow404) return res;

      const where = `${method} ${path.split('?')[0]}`;
      if (res.status === 401 || res.status === 403) {
        throw new JiraAuthError(`Jira authentication failed (${res.status}) for ${where}`, res.status);
      }
      if (res.status === 429) {
        const retryAfterMs = parseRetryAfter(res.headers.get('Retry-After'));
        if (rateLimitRetries >= MAX_RATE_LIMIT_RETRIES || retryAfterMs > MAX_RETRY_AFTER_MS) {
          throw new JiraRateLimitError(`Jira rate limit exceeded for ${where}`, retryAfterMs);
        }
        rateLimitRetries++;
        await this.sleep(retryAfterMs);
        continue;
      }
      if (res.status >= 500 && !serverErrorRetried && this.isRetryableOnServerError(method, path)) {
        serverErrorRetried = true;
        await this.sleep(SERVER_ERROR_RETRY_DELAY_MS);
        continue;
      }
      throw new JiraError(`Jira request failed (${res.status}) for ${where}`, res.status);
    }
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, { body });
    return (await res.json()) as T;
  }

  async myself(): Promise<JiraUser> {
    const u = await this.json<JiraUser>('GET', '/rest/api/3/myself');
    return { accountId: u.accountId, displayName: u.displayName };
  }

  async listSpaces(): Promise<JiraSpace[]> {
    const spaces: JiraSpace[] = [];
    let startAt = 0;
    for (;;) {
      const page = await this.json<{
        values: { key: string; name: string; id: string }[];
        isLast?: boolean;
      }>('GET', `/rest/api/3/project/search?startAt=${startAt}&maxResults=${SPACES_PAGE_SIZE}`);
      for (const p of page.values) spaces.push({ key: p.key, name: p.name, id: p.id });
      if (page.isLast !== false || page.values.length === 0) break;
      startAt += page.values.length;
    }
    return spaces;
  }

  async *search(jql: string, fields: string[]): AsyncIterable<JiraIssue> {
    let nextPageToken: string | undefined;
    for (;;) {
      const page = await this.json<{
        issues: JiraIssue[];
        nextPageToken?: string;
        isLast?: boolean;
      }>('POST', '/rest/api/3/search/jql', {
        jql,
        fields,
        maxResults: PAGE_SIZE,
        ...(nextPageToken ? { nextPageToken } : {}),
      });
      for (const issue of page.issues) yield issue;
      if (page.isLast || !page.nextPageToken) return;
      nextPageToken = page.nextPageToken;
    }
  }

  getIssue(key: string, fields: string[]): Promise<JiraIssue> {
    const qs = new URLSearchParams({ fields: fields.join(',') });
    return this.json('GET', `/rest/api/3/issue/${encodeURIComponent(key)}?${qs}`);
  }

  async updateFields(key: string, fields: Record<string, unknown>): Promise<void> {
    await this.request('PUT', `/rest/api/3/issue/${encodeURIComponent(key)}`, { body: { fields } });
  }

  async addComment(key: string, adfBody: Adf): Promise<void> {
    await this.request('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, {
      body: { body: adfBody },
    });
  }

  /** Lists the comments of an issue, oldest first, following startAt/maxResults pagination. */
  async *listComments(key: string): AsyncIterable<{ id: string; created: string; body: unknown }> {
    let startAt = 0;
    for (;;) {
      const page = await this.json<{
        comments: { id: string; created: string; body: unknown }[];
        total: number;
      }>('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/comment?startAt=${startAt}&maxResults=${PAGE_SIZE}`);
      for (const c of page.comments) yield { id: c.id, created: c.created, body: c.body };
      startAt += page.comments.length;
      if (page.comments.length === 0 || startAt >= page.total) return;
    }
  }

  async addLabels(key: string, labels: string[]): Promise<void> {
    await this.request('PUT', `/rest/api/3/issue/${encodeURIComponent(key)}`, {
      body: { update: { labels: labels.map((add) => ({ add })) } },
    });
  }

  async removeLabels(key: string, labels: string[]): Promise<void> {
    await this.request('PUT', `/rest/api/3/issue/${encodeURIComponent(key)}`, {
      body: { update: { labels: labels.map((remove) => ({ remove })) } },
    });
  }

  private propertyPath(issueKey: string, propKey: string): string {
    return `/rest/api/3/issue/${encodeURIComponent(issueKey)}/properties/${encodeURIComponent(propKey)}`;
  }

  async getProperty<T>(issueKey: string, propKey: string): Promise<T | null> {
    const res = await this.request('GET', this.propertyPath(issueKey, propKey), { allow404: true });
    if (res.status === 404) return null;
    const data = (await res.json()) as { value: T };
    return data.value;
  }

  async setProperty(issueKey: string, propKey: string, value: unknown): Promise<void> {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new JiraError('property value is undefined');
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PROPERTY_BYTES) {
      throw new JiraError('property too large');
    }
    await this.request('PUT', this.propertyPath(issueKey, propKey), { body: value });
  }

  /** Keys of all properties of an issue (empty when the issue is missing). */
  async listPropertyKeys(issueKey: string): Promise<string[]> {
    const res = await this.request('GET', `/rest/api/3/issue/${encodeURIComponent(issueKey)}/properties`, { allow404: true });
    if (res.status === 404) return [];
    const data = (await res.json()) as { keys: { key: string }[] };
    return data.keys.map((k) => k.key);
  }

  async deleteProperty(issueKey: string, propKey: string): Promise<void> {
    await this.request('DELETE', this.propertyPath(issueKey, propKey), { allow404: true });
  }

  listFields(): Promise<JiraField[]> {
    return this.json('GET', '/rest/api/3/field');
  }

  createField(def: JiraFieldDefinition): Promise<JiraField> {
    return this.json('POST', '/rest/api/3/field', def);
  }

  private async paginate<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    let startAt = 0;
    for (;;) {
      const page = await this.json<{ values: T[]; isLast?: boolean }>(
        'GET',
        `${path}${path.includes('?') ? '&' : '?'}startAt=${startAt}&maxResults=${PAGE_SIZE}`,
      );
      out.push(...page.values);
      if (page.isLast !== false || page.values.length === 0) return out;
      startAt += page.values.length;
    }
  }

  getFieldContexts(fieldId: string): Promise<JiraFieldContext[]> {
    return this.paginate(`/rest/api/3/field/${encodeURIComponent(fieldId)}/context`);
  }

  /** Creates a context: global when no project ids are given, otherwise scoped to those projects. */
  createFieldContext(fieldId: string, name: string, projectIds?: string[]): Promise<JiraFieldContext> {
    return this.json('POST', `/rest/api/3/field/${encodeURIComponent(fieldId)}/context`, {
      name,
      ...(projectIds ? { projectIds } : {}),
    });
  }

  /** Project mappings of the given contexts (a global context is reported with isGlobalContext). */
  async getContextProjectMappings(
    fieldId: string,
    contextIds: string[],
  ): Promise<{ contextId: string; projectId?: string; isGlobalContext?: boolean }[]> {
    if (contextIds.length === 0) return [];
    const qs = contextIds.map((c) => `contextId=${encodeURIComponent(c)}`).join('&');
    return this.paginate(`/rest/api/3/field/${encodeURIComponent(fieldId)}/context/projectmapping?${qs}`);
  }

  async getSpace(key: string): Promise<JiraSpace> {
    const p = await this.json<{ key: string; name: string; id: string; style?: string; simplified?: boolean }>(
      'GET',
      `/rest/api/3/project/${encodeURIComponent(key)}`,
    );
    return { key: p.key, name: p.name, id: p.id, style: p.style, simplified: p.simplified };
  }

  /** Id of the issue type screen scheme a company-managed project uses (null when none is reported). */
  async getIssueTypeScreenSchemeId(projectId: string): Promise<string | null> {
    const items = await this.paginate<{ issueTypeScreenScheme: { id: string }; projectIds: string[] }>(
      `/rest/api/3/issuetypescreenscheme/project?projectId=${encodeURIComponent(projectId)}`,
    );
    const mine = items.find((i) => i.projectIds.includes(projectId));
    return mine ? String(mine.issueTypeScreenScheme.id) : null;
  }

  /** Issue type to screen scheme mappings of an issue type screen scheme. */
  getIssueTypeScreenSchemeMappings(id: string): Promise<{ issueTypeId: string; screenSchemeId: string }[]> {
    return this.paginate(`/rest/api/3/issuetypescreenscheme/mapping?issueTypeScreenSchemeId=${encodeURIComponent(id)}`);
  }

  async getScreenSchemes(ids: string[]): Promise<JiraScreenScheme[]> {
    if (ids.length === 0) return [];
    const schemes = await this.paginate<{ id: number | string; name: string; screens?: JiraScreenScheme['screens'] }>(
      `/rest/api/3/screenscheme?${ids.map((i) => `id=${encodeURIComponent(i)}`).join('&')}`,
    );
    return schemes.map((s) => ({ id: String(s.id), name: s.name, screens: s.screens ?? {} }));
  }

  async getScreens(ids: string[]): Promise<{ id: string; name: string }[]> {
    if (ids.length === 0) return [];
    const screens = await this.paginate<{ id: number | string; name: string }>(
      `/rest/api/3/screens?${ids.map((i) => `id=${encodeURIComponent(i)}`).join('&')}`,
    );
    return screens.map((s) => ({ id: String(s.id), name: s.name }));
  }

  /** Tabs of a screen (not paginated by Jira). */
  getScreenTabs(screenId: string): Promise<JiraScreenTab[]> {
    return this.json('GET', `/rest/api/3/screens/${encodeURIComponent(screenId)}/tabs`);
  }

  /** Fields on one screen tab (not paginated by Jira). */
  getScreenTabFields(screenId: string, tabId: string): Promise<{ id: string; name: string }[]> {
    return this.json(
      'GET',
      `/rest/api/3/screens/${encodeURIComponent(screenId)}/tabs/${encodeURIComponent(tabId)}/fields`,
    );
  }

  async addScreenTabField(screenId: string, tabId: string, fieldId: string): Promise<void> {
    await this.request(
      'POST',
      `/rest/api/3/screens/${encodeURIComponent(screenId)}/tabs/${encodeURIComponent(tabId)}/fields`,
      { body: { fieldId } },
    );
  }

  async enableFieldOptions(fieldId: string, contextId: string, options: JiraFieldOption[]): Promise<void> {
    await this.request(
      'PUT',
      `/rest/api/3/field/${encodeURIComponent(fieldId)}/context/${encodeURIComponent(contextId)}/option`,
      { body: { options: options.map((o) => ({ id: o.id, value: o.value, disabled: false })) } },
    );
  }

  listFieldOptions(fieldId: string, contextId: string): Promise<JiraFieldOption[]> {
    return this.paginate(
      `/rest/api/3/field/${encodeURIComponent(fieldId)}/context/${encodeURIComponent(contextId)}/option`,
    );
  }

  async addFieldOptions(fieldId: string, contextId: string, values: string[]): Promise<void> {
    await this.request(
      'POST',
      `/rest/api/3/field/${encodeURIComponent(fieldId)}/context/${encodeURIComponent(contextId)}/option`,
      { body: { options: values.map((value) => ({ value })) } },
    );
  }

  createIssue(
    spaceKey: string,
    issueType: string,
    summary: string,
    labels: string[],
  ): Promise<{ key: string; id: string }> {
    return this.json('POST', '/rest/api/3/issue', {
      fields: {
        project: { key: spaceKey },
        issuetype: { name: issueType },
        summary,
        labels,
      },
    });
  }
}
