// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Health } from '../../src/web/routes/Health';
import { Templates } from '../../src/web/routes/Templates';
import { mockFetch } from './fetch-mock';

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
  it('shows a failed AI job with its reason, e.g. "nessun template di partenza"', async () => {
    mockFetch({
      'GET /api/spaces/STILO/config': { config: { spaceKey: 'STILO', company: 'Stilonit', mailbox: 'v@stilonit.example', defaultLanguage: 'it', autoMode: false, offer: 'Maglieria', limits: {}, fieldMap: {}, skipRoleAddresses: false } },
      'GET /api/spaces/STILO/templates': { spaceKey: 'STILO', language: 'it', languages: [], templates: [] },
      'GET /api/spaces/STILO/jobs': { jobs: [{ id: 2, type: 'translate-templates', state: 'failed', progress: 0, error: 'nessun template di partenza', updatedAt: '2026-12-07T07:15:00.000Z', params: { spaceKey: 'STILO', fromLang: 'it', toLang: 'de' } }] },
    });
    render(<Templates spaceKey="STILO" />);
    const job = await screen.findByRole('listitem', { name: /Lavoro non riuscito/ });
    expect(job.textContent).toContain('nessun template di partenza');
    expect(job.textContent).toMatch(/Traduzione/);
  });
});
