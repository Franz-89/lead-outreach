// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conversations } from '../../src/web/routes/Conversations';
import { mockFetch } from './fetch-mock';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const lead = (n: number, company: string, status = 'da approvare', draftApproved = false) => ({
  issueKey: `HCASA-${n}`, spaceKey: 'HCASA', email: `c${n}@example.it`, firstName: 'Nome', lastName: `Cognome${n}`, company,
  language: 'it', country: 'IT', source: null, status, nextSendAt: null, seen: false, draftApproved,
  ...(status === 'da approvare' ? { draftCreatedAt: `2026-12-07T09:0${n}:00.000Z` } : {}),
});

describe('bulk approval of drafts', () => {
  it('selecting 3 drafts and pressing "Approva selezionate" makes ONE call with the 3 keys and their draft versions, and shows each result', async () => {
    const { calls } = mockFetch({
      'GET /api/spaces/HCASA/conversations?filter=da_approvare': {
        conversations: [lead(2, 'Arredi Bianchi'), lead(3, 'Casa Ferrari'), lead(4, 'Collins Home'), lead(5, 'Altra Srl', 'richiede attenzione')],
      },
      'POST /api/drafts/approve': {
        approved: 2,
        results: [
          { issueKey: 'HCASA-2', ok: true },
          { issueKey: 'HCASA-3', ok: true },
          { issueKey: 'HCASA-4', ok: false, error: 'not-approvable: richiede attenzione' },
        ],
        sendsFromThisPc: { HCASA: true },
      },
    });
    render(<Conversations spaceKey="HCASA" filter="da_approvare" />);

    for (const company of ['Arredi Bianchi', 'Casa Ferrari', 'Collins Home']) {
      fireEvent.click(await screen.findByRole('checkbox', { name: `Seleziona ${company}` }));
    }
    // A conversation that is not a draft to approve cannot be selected for approval.
    expect(screen.queryByRole('checkbox', { name: 'Seleziona Altra Srl' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Approva selezionate (3)' }));

    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    const approveCalls = calls.filter((c) => c.method === 'POST' && c.path === '/api/drafts/approve');
    expect(approveCalls).toHaveLength(1);
    // Each key goes with the version of the draft the list showed: the approval is bound to that text.
    expect((approveCalls[0]!.body as { drafts: unknown[] }).drafts).toEqual([
      { issueKey: 'HCASA-2', createdAt: '2026-12-07T09:02:00.000Z' },
      { issueKey: 'HCASA-3', createdAt: '2026-12-07T09:03:00.000Z' },
      { issueKey: 'HCASA-4', createdAt: '2026-12-07T09:04:00.000Z' },
    ]);

    // The per-key results of the API are shown, the failed one with its reason.
    const results = within(screen.getByRole('status'));
    expect(results.getByText(/2 bozze approvate/)).toBeTruthy();
    expect(results.getByText(/HCASA-4/).closest('li')!.textContent).toMatch(/non approvabile/i);
  });

  it('the button is disabled until something is selected', async () => {
    mockFetch({ 'GET /api/spaces/HCASA/conversations?filter=da_approvare': { conversations: [lead(2, 'Arredi Bianchi')] } });
    render(<Conversations spaceKey="HCASA" filter="da_approvare" />);
    await screen.findByRole('checkbox', { name: 'Seleziona Arredi Bianchi' });
    expect((screen.getByRole('button', { name: /Approva selezionate/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('thread detail', () => {
  it('shows a Jira log entry that is not an email as an event, never as a sent email', async () => {
    mockFetch({
      'GET /api/conversations/HCASA-5': {
        lead: lead(5, 'Greco Arredi', 'richiede attenzione'),
        messages: [
          { kind: 'sent', at: '2026-12-01T10:00:00.000Z', subject: 'Una domanda', text: 'Buongiorno', messageId: '<lo.x@a.example>' },
          { kind: 'note', at: '2026-12-04T09:48:00.000Z', subject: 'Una domanda', text: 'Invio non confermato', messageId: 'n/a' },
        ],
        draft: null,
      },
      'POST /api/conversations/HCASA-5/seen': { ok: true },
      'GET /api/spaces/HCASA/conversations': { conversations: [lead(5, 'Greco Arredi', 'richiede attenzione')] },
    });
    render(<Conversations spaceKey="HCASA" issueKey="HCASA-5" />);
    const events = await screen.findAllByRole('listitem', { name: /Evento/ });
    expect(events).toHaveLength(1);
    expect(events[0]!.textContent).toContain('Invio non confermato');
    expect(screen.getAllByRole('listitem', { name: /Email inviata/ })).toHaveLength(1);
  });
});

describe('already approved drafts', () => {
  it('show the "Approvata – in attesa di invio" chip and are skipped by "Seleziona tutte le bozze"', async () => {
    const { calls } = mockFetch({
      'GET /api/spaces/HCASA/conversations?filter=da_approvare': {
        conversations: [lead(2, 'Arredi Bianchi'), lead(3, 'Casa Ferrari', 'da approvare', true), lead(4, 'Collins Home')],
      },
      'POST /api/drafts/approve': { approved: 2, results: [{ issueKey: 'HCASA-2', ok: true }, { issueKey: 'HCASA-4', ok: true }], sendsFromThisPc: { HCASA: true } },
    });
    render(<Conversations spaceKey="HCASA" filter="da_approvare" />);

    await screen.findByRole('checkbox', { name: 'Seleziona Arredi Bianchi' });
    expect(screen.getByText('Approvata – in attesa di invio')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Seleziona Casa Ferrari' })).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: /Seleziona tutte le bozze/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Approva selezionate (2)' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/drafts/approve')).toBe(true));
    const body = calls.find((c) => c.path === '/api/drafts/approve')!.body as { drafts: { issueKey: string }[] };
    expect(body.drafts.map((d) => d.issueKey)).toEqual(['HCASA-2', 'HCASA-4']);
  });
});

describe('approving one draft', () => {
  const detail = {
    lead: lead(2, 'Arredi Bianchi'),
    messages: [],
    draft: { subject: 'Re: Offerta', body: 'Grazie.', approved: false, mailbox: 'info@hermescasa.example', language: 'it', createdAt: '2026-12-07T09:30:00.000Z' },
  };

  it('sends the version it shows and reports a draft that changed meanwhile', async () => {
    const { calls } = mockFetch({
      'GET /api/conversations/HCASA-2': detail,
      'POST /api/conversations/HCASA-2/seen': { ok: true },
      'GET /api/spaces/HCASA/conversations': { conversations: [lead(2, 'Arredi Bianchi')] },
      'POST /api/drafts/approve': { approved: 0, results: [{ issueKey: 'HCASA-2', ok: false, error: 'draft-changed' }], sendsFromThisPc: {} },
    });
    render(<Conversations spaceKey="HCASA" issueKey="HCASA-2" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approva' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/drafts/approve')).toBe(true));
    expect(calls.find((c) => c.path === '/api/drafts/approve')!.body).toEqual({ drafts: [{ issueKey: 'HCASA-2', createdAt: '2026-12-07T09:30:00.000Z' }] });
    expect(await screen.findByText(/bozza è cambiata/i)).toBeTruthy();
    expect(screen.queryByText(/Bozza approvata: entra nella coda/)).toBeNull();
  });
});
