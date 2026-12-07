import { useState } from 'react';
import { api, type WebhookView } from '../api';
import { errorText, fmtDateTime } from '../format';
import { useAsync } from '../useAsync';
import { Chip } from './Badges';
import { Dialog } from './Dialog';
import { Loaded } from './Loaded';
import { Notice } from './Notice';

export const EVENT_LABELS: Record<string, string> = {
  'draft.created': 'Bozza creata',
  'conversation.needs_attention': 'Conversazione che richiede attenzione',
  'conversation.concluded': 'Conversazione conclusa',
  'lead.unsubscribed': 'Lead disiscritto',
  'lead.bounced': 'Email rimbalzata',
  'mailbox.blocked': 'Casella bloccata',
  'mailbox.unblocked': 'Casella sbloccata',
};

const MIN_SECRET = 8;
const isHttpUrl = (u: string): boolean => {
  try {
    return ['http:', 'https:'].includes(new URL(u).protocol);
  } catch {
    return false;
  }
};

interface TestResult {
  ok: boolean;
  text: string;
}

/** Settings of this PC: where the app sends signed notifications when something happens (spec 13-bis). */
export function Webhooks() {
  const state = useAsync(() => api.webhooks(), []);
  return (
    <section className="panel panel-pad stack" aria-labelledby="hooks-title">
      <h2 id="hooks-title">Webhook in uscita</h2>
      <p className="muted">
        Per strumenti di automazione (n8n, Make, script tuoi): quando succede qualcosa l’app invia una richiesta POST firmata all’indirizzo indicato.
        Il contenuto riporta solo identificativi, stato e un link all’app, mai il testo delle email. Ogni webhook è spento finché non lo accendi.
      </p>
      <Loaded state={state} what="i webhook">
        {(data) => <List webhooks={data.webhooks} eventTypes={data.eventTypes} onChanged={state.reload} />}
      </Loaded>
    </section>
  );
}

function List({ webhooks, eventTypes, onChanged }: { webhooks: WebhookView[]; eventTypes: string[]; onChanged: () => void }) {
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [asking, setAsking] = useState<WebhookView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [tests, setTests] = useState<Record<string, TestResult>>({});

  async function run(id: string, fn: () => Promise<unknown>) {
    setBusy(id);
    setError(null);
    try {
      await fn();
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  async function sendTest(w: WebhookView) {
    setBusy(w.id);
    setError(null);
    try {
      const r = await api.testWebhook(w.id);
      setTests((t) => ({
        ...t,
        [w.id]: r.ok ? { ok: true, text: `Prova inviata: il server ha risposto ${r.status ?? 'ok'}.` } : { ok: false, text: `Prova non riuscita: ${r.error ?? 'errore sconosciuto'}.` },
      }));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="stack">
      {webhooks.length === 0 && editing !== 'new' && <p className="muted">Nessun webhook configurato.</p>}
      {webhooks.map((w) =>
        editing === w.id ? (
          <WebhookForm key={w.id} initial={w} eventTypes={eventTypes} onCancel={() => setEditing(null)} onSaved={() => { setEditing(null); onChanged(); }} />
        ) : (
          <div key={w.id} className="stack-sm" data-testid={`webhook-${w.id}`} style={{ border: '1px solid var(--line)', borderRadius: 'var(--radius)', padding: 'var(--s-3) var(--s-4)' }}>
            <div className="row-between">
              <span className="mono" style={{ overflowWrap: 'anywhere' }}>{w.url}</span>
              <label className="switch">
                <input
                  type="checkbox"
                  role="switch"
                  checked={w.enabled}
                  disabled={busy !== null || !w.hasSecret}
                  aria-label={`Attivo: ${w.url}`}
                  onChange={() => void run(w.id, () => api.saveWebhook(w.id, { enabled: !w.enabled }))}
                />
                <strong>{w.enabled ? 'Acceso' : 'Spento'}</strong>
              </label>
            </div>
            <div className="row">
              {w.events.map((e) => <Chip key={e} plain>{EVENT_LABELS[e] ?? e}</Chip>)}
            </div>
            {!w.hasSecret && <Notice tone="warn">Manca il segreto di firma: modifica il webhook per impostarlo prima di accenderlo.</Notice>}
            {w.failure && (
              <Notice tone="warn" title="L’ultimo invio è fallito dopo 3 tentativi">
                {w.failure.error} · {fmtDateTime(w.failure.at)}. Controlla l’indirizzo e che il servizio sia raggiungibile.
              </Notice>
            )}
            {tests[w.id] && <Notice tone={tests[w.id]!.ok ? 'ok' : 'warn'} live>{tests[w.id]!.text}</Notice>}
            <div className="row">
              <button className="btn btn-sm" disabled={busy !== null || !w.hasSecret} onClick={() => void sendTest(w)}>Invia prova</button>
              <button className="btn btn-sm" disabled={busy !== null} onClick={() => setEditing(w.id)}>Modifica</button>
              <button className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => setAsking(w)}>Elimina</button>
            </div>
          </div>
        ),
      )}
      {editing === 'new' ? (
        <WebhookForm eventTypes={eventTypes} onCancel={() => setEditing(null)} onSaved={() => { setEditing(null); onChanged(); }} />
      ) : (
        <div><button className="btn" disabled={editing !== null} onClick={() => setEditing('new')}>Aggiungi un webhook</button></div>
      )}
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
      <Dialog
        title="Eliminare il webhook?"
        open={asking !== null}
        onClose={() => setAsking(null)}
        actions={
          <>
            <button className="btn" onClick={() => setAsking(null)}>Annulla</button>
            <button
              className="btn btn-danger"
              disabled={busy !== null}
              onClick={() => {
                const w = asking;
                setAsking(null);
                if (w) void run(w.id, () => api.deleteWebhook(w.id));
              }}
            >
              Elimina il webhook
            </button>
          </>
        }
      >
        <p>L’app smette di inviare notifiche a <span className="mono">{asking?.url}</span> e dimentica il segreto di firma.</p>
      </Dialog>
    </div>
  );
}

function WebhookForm({ initial, eventTypes, onCancel, onSaved }: { initial?: WebhookView; eventTypes: string[]; onCancel: () => void; onSaved: () => void }) {
  const [url, setUrl] = useState(initial?.url ?? '');
  const [secret, setSecret] = useState('');
  const [events, setEvents] = useState<string[]>(initial?.events ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const problems: string[] = [];
  if (!isHttpUrl(url.trim())) problems.push('L’indirizzo deve iniziare con http:// o https://.');
  if (!initial && secret.length < MIN_SECRET) problems.push(`Il segreto deve avere almeno ${MIN_SECRET} caratteri.`);
  if (initial && secret !== '' && secret.length < MIN_SECRET) problems.push(`Il nuovo segreto deve avere almeno ${MIN_SECRET} caratteri.`);
  if (events.length === 0) problems.push('Scegli almeno un evento.');

  async function save() {
    setBusy(true);
    setError(null);
    try {
      if (initial) {
        await api.saveWebhook(initial.id, { url: url.trim(), events, ...(secret !== '' ? { secret } : {}) });
      } else {
        await api.addWebhook({ url: url.trim(), secret, events });
      }
      onSaved();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  const toggle = (e: string) => setEvents((cur) => (cur.includes(e) ? cur.filter((x) => x !== e) : [...cur, e]));

  return (
    <form
      className="stack"
      aria-label={initial ? 'Modifica il webhook' : 'Nuovo webhook'}
      style={{ border: '1px solid var(--line)', borderRadius: 'var(--radius)', padding: 'var(--s-4)' }}
      onSubmit={(e) => {
        e.preventDefault();
        if (problems.length === 0) void save();
      }}
    >
      <h3>{initial ? 'Modifica il webhook' : 'Nuovo webhook'}</h3>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="hook-url">Indirizzo (URL)</label>
          <input id="hook-url" className="input" inputMode="url" autoComplete="off" placeholder="https://…" value={url} onChange={(e) => setUrl(e.target.value)} />
          <span className="hint">Solo http o https.</span>
        </div>
        <div className="field">
          <label htmlFor="hook-secret">{initial ? 'Nuovo segreto di firma' : 'Segreto di firma'}</label>
          <input id="hook-secret" className="input" type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} />
          <span className="hint">
            {initial ? 'Lascia vuoto per tenere quello attuale. ' : ''}
            Serve a verificare l’intestazione X-LeadOutreach-Signature (HMAC-SHA256). Resta nel portachiavi del PC e non viene più mostrato.
          </span>
        </div>
      </div>
      <fieldset style={{ border: 0, padding: 0, margin: 0 }} className="stack-sm">
        <legend className="label" style={{ fontWeight: 600, fontSize: 'var(--text-sm)' }}>Eventi da inviare</legend>
        {eventTypes.map((e) => (
          <label className="checkline" key={e}>
            <input type="checkbox" checked={events.includes(e)} onChange={() => toggle(e)} />
            <span>{EVENT_LABELS[e] ?? e} <span className="mono muted small">{e}</span></span>
          </label>
        ))}
      </fieldset>
      {problems.length > 0 && (url !== '' || secret !== '' || events.length > 0) && (
        <Notice tone="warn"><ul style={{ margin: 0, paddingLeft: '1.1rem' }}>{problems.map((p) => <li key={p}>{p}</li>)}</ul></Notice>
      )}
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
      <div className="row">
        <button className="btn btn-primary" type="submit" disabled={busy || problems.length > 0}>{initial ? 'Salva le modifiche' : 'Aggiungi il webhook'}</button>
        <button className="btn" type="button" onClick={onCancel} disabled={busy}>Annulla</button>
      </div>
    </form>
  );
}
