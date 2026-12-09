// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Settings } from '../../src/web/routes/Settings';
import { mockFetch, type Call } from './fetch-mock';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const config = (autoMode: boolean) => ({
  config: {
    spaceKey: 'HCASA', company: 'Hermes Casa', mailbox: 'tommaso@hermescasa.example', defaultLanguage: 'it', autoMode,
    limits: { dailyCap: 20, hardCap: 40, warmup: [5, 8, 12, 16, 20], delaySec: [90, 420], windows: [['09:00', '12:00'], ['14:30', '17:30']], followUpDays: [4, 9] },
    fieldMap: { email: 'a', outreachStatus: 'b', nextSendAt: 'c', threadIds: 'd', draftState: 'e' },
    skipRoleAddresses: true, offer: 'Forniture',
  },
});
const space = (patch: Record<string, unknown> = {}) => ({
  spaces: [{ key: 'HCASA', name: 'Hermes Casa', configured: true, company: 'Hermes Casa', mailbox: 'tommaso@hermescasa.example', autoMode: false, paused: false, heldByThisPc: true, handedOver: false, leaseHolder: { machineName: 'PC-di-prova', expiresAt: '2026-12-07T18:00:00.000Z' }, ...patch }],
});
const routes = (autoMode: boolean, spacePatch: Record<string, unknown> = {}, onPut?: (c: Call) => unknown) => ({
  'GET /api/spaces/HCASA/config': config(autoMode),
  'GET /api/spaces': space(spacePatch),
  'GET /api/webhooks': { webhooks: [], eventTypes: [] },
  'GET /api/version': { version: '0.2.0', launcher: true, autoUpdate: true, status: null },
  'GET /api/settings': { machine: { id: 'm', name: 'PC-di-prova' }, jira: null, ai: { provider: 'claude' }, mailboxes: [] },
  'PUT /api/spaces/HCASA/config': (c: Call) => onPut?.(c) ?? config((c.body as { autoMode: boolean }).autoMode),
});
const puts = (calls: Call[]) => calls.filter((c) => c.method === 'PUT' && c.path === '/api/spaces/HCASA/config');

describe('contact filter', () => {
  it('saves the JQL filter of the leads to contact, with its explanation', async () => {
    const { calls } = mockFetch(routes(false, {}, (c) => ({ config: { ...config(false).config, ...(c.body as object) } })));
    render(<Settings spaceKey="HCASA" />);
    const input = (await screen.findByLabelText(/Filtro JQL dei lead da contattare/)) as HTMLInputElement;
    expect(document.body.textContent).toMatch(/senza «Outreach stato»/);
    fireEvent.change(input, { target: { value: 'labels = invia' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salva il filtro' }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]!.body).toEqual({ contactJql: 'labels = invia' });
  });
});

describe('automatic mode', () => {
  it('turning it ON opens a confirmation that explains it; without confirmation nothing changes', async () => {
    const { calls } = mockFetch(routes(false));
    render(<Settings spaceKey="HCASA" />);
    const toggle = (await screen.findByRole('switch', { name: /Modalità automatica/ })) as HTMLInputElement;
    expect(toggle.checked).toBe(false);

    fireEvent.click(toggle);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/senza che nessuno le approvi/i);
    expect(dialog.textContent).toMatch(/richiede_persona|richiede una persona/i);
    expect(puts(calls)).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Annulla' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(puts(calls)).toHaveLength(0);
    expect((screen.getByRole('switch', { name: /Modalità automatica/ }) as HTMLInputElement).checked).toBe(false);
  });

  it('confirming sends autoMode true and the switch turns on', async () => {
    const { calls } = mockFetch(routes(false));
    render(<Settings spaceKey="HCASA" />);
    fireEvent.click(await screen.findByRole('switch', { name: /Modalità automatica/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Attiva la modalità automatica' }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]!.body).toEqual({ autoMode: true });
    await waitFor(() => expect((screen.getByRole('switch', { name: /Modalità automatica/ }) as HTMLInputElement).checked).toBe(true));
  });

  it('turning it OFF needs no confirmation', async () => {
    const { calls } = mockFetch(routes(true));
    render(<Settings spaceKey="HCASA" />);
    fireEvent.click(await screen.findByRole('switch', { name: /Modalità automatica/ }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]!.body).toEqual({ autoMode: false });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('lease of the space', () => {
  it.each([
    [{}, /Questo PC invia/, 'Rilascia l’incarico'],
    [{ heldByThisPc: false, leaseHolder: { machineName: 'PC-Ufficio', expiresAt: '2026-12-07T18:00:00.000Z' } }, /PC-Ufficio/, 'Prendi l’incarico'],
    [{ heldByThisPc: false, leaseHolder: null }, /Nessun PC ha l’incarico/, 'Prendi l’incarico'],
    [{ heldByThisPc: false, leaseHolder: null, handedOver: true }, /passato da questo PC/i, 'Riprendi l’incarico'],
  ])('shows the state and the right action (%#)', async (patch, text, action) => {
    mockFetch(routes(false, patch));
    render(<Settings spaceKey="HCASA" />);
    expect((await screen.findByTestId('lease-state')).textContent).toMatch(text);
    expect(screen.getByRole('button', { name: action })).toBeTruthy();
  });
});

describe('updates panel', () => {
  const view = (patch: Record<string, unknown> = {}) => ({
    version: '0.2.0', launcher: true, autoUpdate: true,
    status: { current: '0.2.0', checkedAt: '2026-12-09T10:00:00.000Z', latest: '0.2.0', state: 'idle', error: null, rejected: [], autoUpdate: true },
    ...patch,
  });
  const base = routes(false);

  it('shows the version and "Aggiornata"; the switch and "Controlla ora" call the API', async () => {
    const { calls } = mockFetch({
      ...base,
      'GET /api/version': view(),
      'PUT /api/settings/auto-update': { autoUpdate: false },
      'POST /api/version/check': { ok: true },
    });
    render(<Settings spaceKey="HCASA" />);
    expect((await screen.findByTestId('update-state')).textContent).toMatch(/Aggiornata/);
    expect(document.body.textContent).toMatch(/Versione in uso0\.2\.0/);
    fireEvent.click(screen.getByRole('switch', { name: 'Aggiornamenti automatici' }));
    await waitFor(() => expect(calls.find((c) => c.path === '/api/settings/auto-update')?.body).toEqual({ enabled: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Controlla ora' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/version/check')).toBe(true));
  });

  it('explains a new version, a rejected one and an error', async () => {
    const st = (p: Record<string, unknown>) => view({ status: { ...view().status, ...p } });
    mockFetch({ ...base, 'GET /api/version': st({ latest: '0.3.0' }) });
    render(<Settings spaceKey="HCASA" />);
    expect((await screen.findByTestId('update-state')).textContent).toMatch(/Nuova versione 0\.3\.0 disponibile/);
    cleanup();
    mockFetch({ ...base, 'GET /api/version': st({ latest: '0.3.0', rejected: ['0.3.0'] }) });
    render(<Settings spaceKey="HCASA" />);
    expect((await screen.findByTestId('update-state')).textContent).toMatch(/non è partita[\s\S]*tornati alla versione precedente/);
    cleanup();
    mockFetch({ ...base, 'GET /api/version': st({ state: 'error', error: 'SHA-256 diverso' }) });
    render(<Settings spaceKey="HCASA" />);
    expect((await screen.findByTestId('update-state')).textContent).toMatch(/SHA-256 diverso/);
  });

  it('disables "Controlla ora" with an explanation when not started by the launcher', async () => {
    mockFetch({ ...base, 'GET /api/version': view({ launcher: false, status: null }) });
    render(<Settings spaceKey="HCASA" />);
    const btn = (await screen.findByRole('button', { name: 'Controlla ora' })) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(document.body.textContent).toMatch(/start\.cmd/);
  });
});
