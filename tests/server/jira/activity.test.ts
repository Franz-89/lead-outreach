import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setupServer } from 'msw/node';
import { JiraClient } from '../../../src/server/jira/client.js';
import { logActivity, readActivity } from '../../../src/server/jira/activity.js';
import { adfToText, findPanelMarker, textToAdf } from '../../../src/server/jira/adf.js';
import { createFakeJira } from '../../helpers/fake-jira.js';

const BASE = 'https://example.atlassian.net';
const server = setupServer();
let fake = createFakeJira(BASE);
const client = new JiraClient(BASE, 'me@example.com', 'secret-token');

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
beforeEach(() => {
  fake = createFakeJira(BASE);
  server.use(...fake.handlers);
});
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('adf helpers', () => {
  it('converts text to paragraphs and back', () => {
    const doc = textToAdf('one\ntwo');
    expect(doc).toMatchObject({ type: 'doc', version: 1 });
    expect(adfToText(doc)).toBe('one\ntwo');
  });

  it('finds the panel marker and ignores malformed ones', () => {
    const panel = (text: string) => ({
      type: 'doc',
      version: 1,
      content: [{ type: 'panel', attrs: { panelType: 'info' }, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }],
    });
    expect(findPanelMarker(panel('lead-outreach:{"v":1}'))).toEqual({ v: 1 });
    expect(findPanelMarker(panel('lead-outreach:{oops'))).toBeNull();
    expect(findPanelMarker(panel('something else'))).toBeNull();
    expect(findPanelMarker('plain string')).toBeNull();
    expect(findPanelMarker(null)).toBeNull();
  });
});

describe('logActivity / readActivity', () => {
  const issue = () => fake.addIssue('LO', 'lead', []);

  it('roundtrips entries, sorted by at', async () => {
    const i = issue();
    await logActivity(client, i.key, {
      direction: 'in', at: '2026-12-09T10:00:00.000Z', subject: 'Re: Hi', body: 'thanks', messageId: '<b@x>',
    });
    await logActivity(client, i.key, {
      direction: 'out', at: '2026-12-08T10:00:00.000Z', subject: 'Hi', body: 'hello', messageId: '<a@x>', note: 'first',
    });
    expect(await readActivity(client, i.key)).toEqual([
      { v: 1, direction: 'out', at: '2026-12-08T10:00:00.000Z', messageId: '<a@x>', subject: 'Hi', note: 'first' },
      { v: 1, direction: 'in', at: '2026-12-09T10:00:00.000Z', messageId: '<b@x>', subject: 'Re: Hi' },
    ]);
  });

  it('writes headings, subject/body paragraphs and an info panel', async () => {
    const i = issue();
    await logActivity(client, i.key, { direction: 'out', at: '2026-12-08T10:00:00.000Z', subject: 'S', body: 'B', messageId: '<a@x>' });
    await logActivity(client, i.key, { direction: 'in', at: '2026-12-09T10:00:00.000Z', subject: 'S', body: 'B', messageId: '<b@x>' });
    const [out, inn] = i.comments.map((c) => c.body as { content: { type: string; attrs?: unknown }[] });
    expect(adfToText(out)).toContain('[Lead Outreach] Inviata');
    expect(adfToText(inn)).toContain('[Lead Outreach] Ricevuta');
    expect(adfToText(out)).toContain('S');
    expect(out!.content.find((n) => n.type === 'panel')!.attrs).toEqual({ panelType: 'info' });
  });

  it('truncates the body to 5000 characters with an ellipsis', async () => {
    const i = issue();
    await logActivity(client, i.key, { direction: 'out', at: '2026-12-08T10:00:00.000Z', subject: 'S', body: 'x'.repeat(8000), messageId: '<a@x>' });
    const text = adfToText(i.comments[0]!.body);
    expect(text).toContain('…');
    expect(text).not.toContain('x'.repeat(5001));
    expect(text.match(/x/g)!.length).toBeLessThanOrEqual(5000);
  });

  it('ignores foreign and malformed comments without throwing', async () => {
    const i = issue();
    i.comments.push({ id: '90', created: 'c', body: textToAdf('just a human note') });
    i.comments.push({ id: '91', created: 'c', body: { type: 'doc', version: 1, content: [{ type: 'panel', attrs: { panelType: 'info' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'lead-outreach:{broken' }] }] }] } });
    i.comments.push({ id: '92', created: 'c', body: 'legacy string body' });
    i.comments.push({ id: '93', created: 'c', body: textToAdf('lead-outreach:{"v":1,"direction":"sideways"}') });
    await logActivity(client, i.key, { direction: 'out', at: '2026-12-08T10:00:00.000Z', subject: 'S', body: 'B', messageId: '<a@x>' });
    const entries = await readActivity(client, i.key);
    expect(entries.map((e) => e.messageId)).toEqual(['<a@x>']);
  });
});
