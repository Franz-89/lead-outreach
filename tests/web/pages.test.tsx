// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Health } from '../../src/web/routes/Health';
import { Templates } from '../../src/web/routes/Templates';
import { mockFetch, type Call } from './fetch-mock';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('health', () => {
  it('flags a red mailbox that a person unblocked as "sbloccata manualmente", and a blocked one as stopped', async () => {
    mockFetch({
      'GET /api/health/mailboxes': {
        mailboxes: [
          { address: 'francesco@hermeshr.example', displayName: 'Francesco', light: 'red', blocked: false, manuallyUnblocked: true, problems: ['bounce rate 3.6% (5/139) over 7 days'], checks: [] },
          { address: 'ordini@hermescasa.example', displayName: 'Ordini', light: 'red', blocked: true, manuallyUnblocked: false, problems: ['DKIM: Nessun selettore'], checks: [] },
          { address: 'tommaso@hermescasa.example', displayName: 'Tommaso', light: 'green', blocked: false, manuallyUnblocked: false, problems: [], checks: [] },
        ],
      },
      'GET /api/spaces': { spaces: [{ key: 'HHR', name: 'Hermes HR', configured: true, mailbox: 'francesco@hermeshr.example' }] },
    });
    render(<Health spaceKey="HHR" />);
    const unblocked = await screen.findByRole('article', { name: /francesco@hermeshr.example/ });
    expect(unblocked.textContent).toMatch(/sbloccata manualmente/i);
    expect(unblocked.textContent).toMatch(/Rosso/);
    const blocked = screen.getByRole('article', { name: /ordini@hermescasa.example/ });
    expect(blocked.textContent).toMatch(/Invii fermi/);
    expect(blocked.textContent).not.toMatch(/sbloccata manualmente/i);
    expect(screen.getByRole('article', { name: /tommaso@hermescasa.example/ }).textContent).toMatch(/Verde/);
  });
});

describe('mailbox pause', () => {
  it('shows a paused mailbox and lets a person pause and resume it', async () => {
    const { calls } = mockFetch({
      'GET /api/health/mailboxes': {
        mailboxes: [
          { address: 'tommaso@hermescasa.example', displayName: 'Tommaso', light: 'green', blocked: false, manuallyUnblocked: false, paused: true, problems: [], checks: [] },
          { address: 'ordini@hermescasa.example', displayName: 'Ordini', light: 'green', blocked: false, manuallyUnblocked: false, paused: false, problems: [], checks: [] },
        ],
      },
      'GET /api/spaces': { spaces: [] },
      'POST /api/health/mailboxes/tommaso%40hermescasa.example/resume': { paused: false, spaces: ['HCASA'] },
      'POST /api/health/mailboxes/ordini%40hermescasa.example/pause': { paused: true, spaces: ['HCASA'] },
    });
    render(<Health spaceKey="HCASA" />);
    const paused = await screen.findByRole('article', { name: /tommaso@hermescasa.example/ });
    expect(paused.textContent).toMatch(/Casella in pausa/);
    fireEvent.click(within(paused).getByRole('button', { name: 'Riprendi gli invii della casella' }));
    const active = screen.getByRole('article', { name: /ordini@hermescasa.example/ });
    expect(active.textContent).not.toMatch(/Casella in pausa/);
    fireEvent.click(within(active).getByRole('button', { name: 'Metti in pausa la casella' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2));
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.path).sort()).toEqual([
      '/api/health/mailboxes/ordini%40hermescasa.example/pause',
      '/api/health/mailboxes/tommaso%40hermescasa.example/resume',
    ]);
  });
});

describe('templates', () => {
  const spaceCfg = {
    config: {
      spaceKey: 'STILO',
      company: 'Stilonit',
      mailbox: 'v@stilonit.example',
      defaultLanguage: 'it',
      autoMode: false,
      offer: 'Maglieria',
      limits: {},
      fieldMap: {},
      skipRoleAddresses: false,
    },
  };
  const makeTpl = (id: string, kind: 'first' | 'followup1' | 'followup2', subject: string, disabled?: boolean) => ({
    id,
    spaceKey: 'STILO',
    language: 'it',
    kind,
    subject,
    body: 'Buongiorno {nome}, un testo breve.\n\n{firma}',
    createdAt: '2026-12-07T07:15:00.000Z',
    ...(disabled ? { disabled: true } : {}),
  });

  it('shows a failed AI job with its reason, e.g. "nessun template di partenza"', async () => {
    mockFetch({
      'GET /api/spaces/STILO/config': spaceCfg,
      'GET /api/spaces/STILO/templates': { spaceKey: 'STILO', language: 'it', languages: [], templates: [], emptied: [] },
      'GET /api/spaces/STILO/jobs': { jobs: [{ id: 2, type: 'translate-templates', state: 'failed', progress: 0, error: 'nessun template di partenza', updatedAt: '2026-12-07T07:15:00.000Z', params: { spaceKey: 'STILO', fromLang: 'it', toLang: 'de' } }] },
    });
    render(<Templates spaceKey="STILO" />);
    const job = await screen.findByRole('listitem', { name: /Lavoro non riuscito/ });
    expect(job.textContent).toContain('nessun template di partenza');
    expect(job.textContent).toMatch(/Traduzione/);
  });

  it('asks for inline confirmation before deleting and immediately persists the removal', async () => {
    let stored = [
      makeTpl('t_aaaaaaaaaa', 'first', 'Primo oggetto'),
      makeTpl('t_bbbbbbbbbb', 'first', 'Secondo oggetto'),
      makeTpl('t_cccccccccc', 'followup1', 'Follow 1'),
      makeTpl('t_dddddddddd', 'followup2', 'Follow 2'),
    ];
    const { calls } = mockFetch({
      'GET /api/spaces/STILO/config': spaceCfg,
      'GET /api/spaces/STILO/templates': () => ({ spaceKey: 'STILO', language: 'it', languages: ['it'], templates: stored, emptied: [] }),
      'GET /api/spaces/STILO/jobs': { jobs: [] },
      'PUT /api/spaces/STILO/templates': (c: Call) => {
        const body = c.body as { templates: typeof stored };
        stored = body.templates;
        return { ok: true, count: stored.length };
      },
    });
    render(<Templates spaceKey="STILO" />);
    const delBtn = await screen.findByRole('button', { name: 'Elimina «Primo oggetto»' });
    fireEvent.click(delBtn);
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);

    // Cancel aborts without saving.
    fireEvent.click(screen.getByRole('button', { name: 'Annulla' }));
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    expect(screen.getByText('Primo oggetto')).toBeTruthy();

    // Confirming persists immediately with the template removed.
    fireEvent.click(screen.getByRole('button', { name: 'Elimina «Primo oggetto»' }));
    fireEvent.click(screen.getByRole('button', { name: 'Conferma eliminazione «Primo oggetto»' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1));
    const sent = calls.find((c) => c.method === 'PUT')!.body as { language: string; templates: { id: string }[] };
    expect(sent.language).toBe('it');
    expect(sent.templates.map((t) => t.id)).toEqual(['t_bbbbbbbbbb', 't_cccccccccc', 't_dddddddddd']);
    expect(screen.queryByText('Primo oggetto')).toBeNull();
  });

  it('persists disable immediately and shows a warning when a kind has no enabled templates', async () => {
    let stored = [
      makeTpl('t_aaaaaaaaaa', 'first', 'Unico primo'),
      makeTpl('t_cccccccccc', 'followup1', 'Follow 1'),
      makeTpl('t_dddddddddd', 'followup2', 'Follow 2'),
    ];
    const { calls } = mockFetch({
      'GET /api/spaces/STILO/config': spaceCfg,
      'GET /api/spaces/STILO/templates': () => ({ spaceKey: 'STILO', language: 'it', languages: ['it'], templates: stored, emptied: [] }),
      'GET /api/spaces/STILO/jobs': { jobs: [] },
      'PUT /api/spaces/STILO/templates': (c: Call) => {
        const body = c.body as { templates: typeof stored };
        stored = body.templates;
        return { ok: true, count: stored.length };
      },
    });
    render(<Templates spaceKey="STILO" />);
    const disableBtn = await screen.findByRole('button', { name: 'Disattiva «Unico primo»' });
    expect(screen.queryByText(/Nessun template attivo/)).toBeNull();

    fireEvent.click(disableBtn);
    await waitFor(() => expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1));
    const sent = calls.find((c) => c.method === 'PUT')!.body as { templates: { id: string; disabled?: boolean }[] };
    expect(sent.templates.find((t) => t.id === 't_aaaaaaaaaa')?.disabled).toBe(true);
    expect(screen.getByText(/Nessun template attivo/)).toBeTruthy();
    const noticeBody = screen.getByText(/non li ricrea da sola/i);
    expect(noticeBody.textContent).toContain('Primo contatto');
  });

  it('restores the server list and shows an error notice when immediate save fails', async () => {
    const initial = [
      makeTpl('t_aaaaaaaaaa', 'first', 'Da tenere'),
      makeTpl('t_cccccccccc', 'followup1', 'Follow 1'),
      makeTpl('t_dddddddddd', 'followup2', 'Follow 2'),
    ];
    mockFetch({
      'GET /api/spaces/STILO/config': spaceCfg,
      'GET /api/spaces/STILO/templates': { spaceKey: 'STILO', language: 'it', languages: ['it'], templates: initial, emptied: [] },
      'GET /api/spaces/STILO/jobs': { jobs: [] },
      // PUT intentionally omitted -> returns 404 error
    });
    render(<Templates spaceKey="STILO" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Elimina «Da tenere»' }));
    fireEvent.click(screen.getByRole('button', { name: 'Conferma eliminazione «Da tenere»' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('Da tenere')).toBeTruthy();
  });
});
