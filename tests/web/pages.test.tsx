// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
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
