// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Webhooks } from '../../src/web/components/Webhooks';
import { mockFetch, type Call } from './fetch-mock';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const TYPES = ['draft.created', 'conversation.needs_attention', 'conversation.concluded', 'lead.unsubscribed', 'lead.bounced', 'mailbox.blocked', 'mailbox.unblocked'];
const hook = (patch: Record<string, unknown> = {}) => ({
  id: 'wh_abcdefghij',
  url: 'https://hooks.example.test/in',
  events: ['draft.created'],
  enabled: false,
  hasSecret: true,
  failure: null,
  ...patch,
});
const list = (webhooks: unknown[]) => ({ webhooks, eventTypes: TYPES });
const calls = (all: Call[], method: string) => all.filter((c) => c.method === method && c.path.startsWith('/api/webhooks'));

describe('Webhooks settings', () => {
  it('shows an empty state and adds a webhook: off by default, secret sent once and not shown again', async () => {
    let stored: unknown[] = [];
    const { calls: all } = mockFetch({
      'GET /api/webhooks': () => list(stored),
      'POST /api/webhooks': (c: Call) => {
        stored = [hook({ url: (c.body as { url: string }).url, events: (c.body as { events: string[] }).events })];
        return { webhook: stored[0] };
      },
    });
    render(<Webhooks />);
    expect(await screen.findByText('Nessun webhook configurato.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Aggiungi un webhook' }));
    const submit = screen.getByRole('button', { name: 'Aggiungi il webhook' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Indirizzo (URL)'), { target: { value: 'ftp://x.test' } });
    expect(screen.getByText(/deve iniziare con http/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Indirizzo (URL)'), { target: { value: 'https://hooks.example.test/in' } });
    fireEvent.change(screen.getByLabelText('Segreto di firma'), { target: { value: 'tiny' } });
    expect(screen.getByText(/almeno 8 caratteri/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Segreto di firma'), { target: { value: 'un-segreto-lungo' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Bozza creata/ }));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() => expect(calls(all, 'POST')).toHaveLength(1));
    expect(calls(all, 'POST')[0]!.body).toEqual({ url: 'https://hooks.example.test/in', secret: 'un-segreto-lungo', events: ['draft.created'] });
    // The list is read again: the new webhook shows as off, and no input holds a secret.
    const row = await screen.findByTestId('webhook-wh_abcdefghij');
    expect(within(row).getByText('Spento')).toBeTruthy();
    expect(document.body.textContent).not.toContain('un-segreto-lungo');
    expect(Array.from(document.querySelectorAll('input')).every((i) => i.value !== 'un-segreto-lungo')).toBe(true);
  });

  it('switching a webhook on and off sends only the enabled flag', async () => {
    let current = hook();
    const { calls: all } = mockFetch({
      'GET /api/webhooks': () => list([current]),
      'PUT /api/webhooks/wh_abcdefghij': (c: Call) => {
        current = { ...current, ...(c.body as object) };
        return { webhook: current };
      },
    });
    render(<Webhooks />);
    fireEvent.click(await screen.findByRole('switch', { name: /Attivo/ }));
    await waitFor(() => expect(calls(all, 'PUT')).toHaveLength(1));
    expect(calls(all, 'PUT')[0]!.body).toEqual({ enabled: true });
    await waitFor(() => expect(screen.getByText('Acceso')).toBeTruthy());
  });

  it('edits the events and the address; an empty secret is not sent', async () => {
    const { calls: all } = mockFetch({
      'GET /api/webhooks': () => list([hook()]),
      'PUT /api/webhooks/wh_abcdefghij': () => ({ webhook: hook() }),
    });
    render(<Webhooks />);
    fireEvent.click(await screen.findByRole('button', { name: 'Modifica' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Email rimbalzata/ }));
    fireEvent.change(screen.getByLabelText('Indirizzo (URL)'), { target: { value: 'http://localhost:5678/hook' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salva le modifiche' }));
    await waitFor(() => expect(calls(all, 'PUT')).toHaveLength(1));
    expect(calls(all, 'PUT')[0]!.body).toEqual({ url: 'http://localhost:5678/hook', events: ['draft.created', 'lead.bounced'] });
  });

  it('shows the failure warning with the last error and time after 3 failed attempts', async () => {
    mockFetch({ 'GET /api/webhooks': () => list([hook({ enabled: true, failure: { error: 'HTTP 500', at: '2026-12-07T09:00:00.000Z' } })]) });
    render(<Webhooks />);
    const row = await screen.findByTestId('webhook-wh_abcdefghij');
    expect(row.textContent).toMatch(/fallito dopo 3 tentativi/);
    expect(row.textContent).toMatch(/HTTP 500/);
    expect(row.textContent).toMatch(/07 dic/);
  });

  it('"Invia prova" reports the answer of the receiver', async () => {
    let answer: unknown = { ok: true, status: 200 };
    const { calls: all } = mockFetch({
      'GET /api/webhooks': () => list([hook()]),
      'POST /api/webhooks/wh_abcdefghij/test': () => answer,
    });
    render(<Webhooks />);
    fireEvent.click(await screen.findByRole('button', { name: 'Invia prova' }));
    expect(await screen.findByText('Prova inviata: il server ha risposto 200.')).toBeTruthy();
    answer = { ok: false, status: 500, error: 'HTTP 500' };
    fireEvent.click(screen.getByRole('button', { name: 'Invia prova' }));
    expect(await screen.findByText('Prova non riuscita: HTTP 500.')).toBeTruthy();
    expect(calls(all, 'POST')).toHaveLength(2);
  });

  it('deleting asks first, and only the confirmation deletes', async () => {
    const { calls: all } = mockFetch({
      'GET /api/webhooks': () => list([hook()]),
      'DELETE /api/webhooks/wh_abcdefghij': () => ({ ok: true }),
    });
    render(<Webhooks />);
    fireEvent.click(await screen.findByRole('button', { name: 'Elimina' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/dimentica il segreto/);
    expect(calls(all, 'DELETE')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Annulla' }));
    expect(calls(all, 'DELETE')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Elimina' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Elimina il webhook' }));
    await waitFor(() => expect(calls(all, 'DELETE')).toHaveLength(1));
  });

  it('a webhook without a stored secret cannot be switched on or tested', async () => {
    mockFetch({ 'GET /api/webhooks': () => list([hook({ hasSecret: false })]) });
    render(<Webhooks />);
    expect((await screen.findByRole('switch', { name: /Attivo/ }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Invia prova' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Manca il segreto di firma/)).toBeTruthy();
  });
});
