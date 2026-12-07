import { useState } from 'react';
import { api, type MailboxHealth } from '../api';
import { Chip, Light, lightLabel } from '../components/Badges';
import { Dialog } from '../components/Dialog';
import { Loaded } from '../components/Loaded';
import { Notice } from '../components/Notice';
import { checkLabel, errorText, fmtDateTime, problemText } from '../format';
import { useAsync } from '../useAsync';

const STATUS_TEXT = { ok: 'Ok', warn: 'Avviso', fail: 'Non riuscito', unknown: 'Non verificato' } as const;
const STATUS_TONE = { ok: 'ok', warn: 'warn', fail: 'bad', unknown: undefined } as const;

export function Health({ spaceKey }: { spaceKey: string }) {
  const mailboxes = useAsync(() => api.mailboxes(), []);
  const spaces = useAsync(() => api.spaces(), [spaceKey]);
  const own = spaces.data?.find((s) => s.key === spaceKey)?.mailbox?.toLowerCase();

  return (
    <div className="stack">
      <p className="muted">
        Il semaforo si ricalcola ogni giorno e dopo ogni invio o rimbalzo. Con il rosso gli invii della casella si fermano finché il problema non è risolto o non li riattivi tu a mano.
      </p>
      <Loaded state={mailboxes} what="la salute delle caselle">
        {(list) => {
          const sorted = [...list].sort((a, b) => Number(b.address.toLowerCase() === own) - Number(a.address.toLowerCase() === own));
          return sorted.length === 0 ? (
            <div className="panel empty"><h3>Nessuna casella configurata</h3><p>Aggiungi una casella dalla configurazione iniziale.</p></div>
          ) : (
            <div className="stack">
              {sorted.map((m) => (
                <MailboxCard key={m.address} mailbox={m} ofSpace={m.address.toLowerCase() === own} onChanged={mailboxes.reload} />
              ))}
            </div>
          );
        }}
      </Loaded>
    </div>
  );
}

function MailboxCard({ mailbox: m, ofSpace, onChanged }: { mailbox: MailboxHealth; ofSpace: boolean; onChanged: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function togglePause() {
    setBusy(true);
    setError(null);
    try {
      if (m.paused) await api.resumeMailbox(m.address);
      else await api.pauseMailbox(m.address);
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function unblock() {
    setBusy(true);
    setError(null);
    try {
      await api.unblock(m.address);
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  const heading = `Casella ${m.address}`;
  return (
    <article className="panel" aria-label={heading}>
      <header className="panel-head">
        <div className="row" style={{ flexWrap: 'nowrap' }}>
          <Light light={m.light} />
          <div>
            <h2>{m.address}</h2>
            <p className="muted small">{m.displayName}{ofSpace ? ' · usata da questo spazio' : ''}</p>
          </div>
        </div>
        <div className="row">
          <Chip tone={m.light === 'green' ? 'ok' : m.light === 'yellow' ? 'warn' : 'bad'}>{lightLabel(m.light)}</Chip>
          {m.paused && <Chip tone="warn">Casella in pausa</Chip>}
          {m.blocked && <Chip tone="bad">Invii fermi</Chip>}
          {m.manuallyUnblocked && <Chip tone="warn">Sbloccata manualmente</Chip>}
        </div>
      </header>
      <div className="panel-pad stack">
        {m.manuallyUnblocked && (
          <Notice tone="warn" title="Sbloccata manualmente">
            Il semaforo è rosso, ma la casella invia perché qualcuno l’ha riattivata a mano. Si ferma di nuovo se un nuovo controllo fallisce o arriva un nuovo rimbalzo.
          </Notice>
        )}
        {m.paused && (
          <Notice tone="warn" title="Casella in pausa">
            Nessuna email parte da questa casella, per nessuno spazio, finché non riprendi gli invii. Le risposte continuano a essere lette.
          </Notice>
        )}
        {m.blocked && (
          <Notice tone="bad" title="Invii fermi">
            Finché il problema non è risolto questa casella non invia nulla.
          </Notice>
        )}
        {m.problems.length > 0 ? (
          <div className="stack-sm">
            <h4>Problemi</h4>
            <ul style={{ margin: 0, paddingLeft: '1.1rem' }}>{m.problems.map((p) => <li key={p}>{problemText(p)}</li>)}</ul>
          </div>
        ) : (
          <p className="muted">Nessun problema: tutti i controlli sono a posto.</p>
        )}
        {m.checks.length > 0 && (
          <div className="stack-sm">
            <h4>Controlli</h4>
            <ul className="check-grid">
              {m.checks.map((c) => (
                <li key={c.check}>
                  <span className="grow">
                    <strong>{checkLabel(c.check)}</strong>
                    <span className="muted small" style={{ display: 'block' }}>{c.detail ?? ''} · {fmtDateTime(c.checkedAt)}</span>
                  </span>
                  <Chip tone={STATUS_TONE[c.status]}>{STATUS_TEXT[c.status]}</Chip>
                </li>
              ))}
            </ul>
          </div>
        )}
        {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
        <div className="row">
          <button className={`btn ${m.paused ? 'btn-primary' : ''}`} disabled={busy} onClick={() => void togglePause()}>
            {m.paused ? 'Riprendi gli invii della casella' : 'Metti in pausa la casella'}
          </button>
          {m.blocked && <button className="btn" disabled={busy} onClick={() => setAsking(true)}>Riattiva a mano</button>}
        </div>
      </div>
      <Dialog
        title="Riattivare gli invii della casella?"
        open={asking}
        onClose={() => setAsking(false)}
        actions={
          <>
            <button className="btn" onClick={() => setAsking(false)}>Annulla</button>
            <button className="btn btn-danger" disabled={busy} onClick={() => void unblock()}>Riattiva gli invii</button>
          </>
        }
      >
        <p>
          La casella {m.address} è ferma perché i controlli non sono a posto. Riattivandola a mano torna a inviare nonostante il rosso, con il rischio che le email finiscano in spam o che il dominio venga segnalato.
        </p>
        <p>Si ferma di nuovo da sola se un controllo fallisce ancora o arriva un nuovo rimbalzo.</p>
      </Dialog>
    </article>
  );
}
