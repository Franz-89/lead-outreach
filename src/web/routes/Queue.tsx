import { useState } from 'react';
import { api } from '../api';
import { Chip } from '../components/Badges';
import { Loaded } from '../components/Loaded';
import { Notice } from '../components/Notice';
import { useSpaces } from '../components/spaces';
import { errorText, fmtDateTime, KIND_LABEL, leadName } from '../format';
import { Link, path } from '../router';
import { useAsync } from '../useAsync';

export function Queue({ spaceKey }: { spaceKey: string }) {
  const queue = useAsync(() => api.queue(spaceKey), [spaceKey]);
  const shell = useSpaces();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function toggle(paused: boolean) {
    setBusy(true);
    setError(null);
    try {
      if (paused) await api.resume(spaceKey);
      else await api.pause(spaceKey);
      queue.reload();
      shell.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <Loaded state={queue} what="la coda di invio">
        {(q) => {
          return (
            <>
              <div className="row-between">
                <div className="row">
                  <Chip tone={q.paused ? 'warn' : 'ok'}>{q.paused ? 'Invio in pausa' : 'Invio attivo'}</Chip>
                  <span className="muted small">{q.items.length === 0 ? 'Niente in coda' : `${q.items.length} in coda`}</span>
                </div>
                <button className={`btn ${q.paused ? 'btn-primary' : ''}`} disabled={busy} onClick={() => void toggle(q.paused)}>
                  {q.paused ? 'Riprendi gli invii' : 'Metti in pausa'}
                </button>
              </div>
              {q.paused && (
                <Notice tone="warn" title="Gli invii di questo spazio sono in pausa">
                  Questo PC non invia nulla finché non riprendi. La posta in arrivo continua a essere letta: le risposte non si perdono.
                </Notice>
              )}
              {!q.heldByThisPc && (
                <Notice tone="info" title="Questo PC non sta inviando">
                  {q.handedOver ? 'Hai passato l’incarico da questo PC: non lo riprende da solo.' : 'L’incarico è di un altro PC, oppure nessuno lo ha preso: la coda qui sotto la esegue chi ha l’incarico.'}{' '}
                  <Link to={path(['spazi', spaceKey, 'impostazioni'])}>Gestisci l’incarico nelle impostazioni</Link>.
                </Notice>
              )}
              {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
              <section className="panel" aria-label="Coda di invio">
                {q.items.length === 0 ? (
                  <div className="empty"><h3>La coda è vuota</h3><p>Quando ci sono lead da contattare, follow-up o risposte approvate compaiono qui con l’orario previsto.</p></div>
                ) : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr><th>Quando</th><th>Tipo</th><th>Destinatario</th><th>Dalla casella</th><th>Stato</th></tr>
                      </thead>
                      <tbody>
                        {q.items.map((i) => (
                          <tr key={i.id}>
                            <td className="nowrap">{fmtDateTime(i.dueAt)}</td>
                            <td>{KIND_LABEL[i.kind] ?? i.kind}</td>
                            <td>
                              <strong>{i.company ?? leadName({ firstName: i.name, lastName: null, email: i.email })}</strong>
                              <span className="muted small" style={{ display: 'block' }}>{i.name ? `${i.name} · ` : ''}{i.email ?? i.issueKey}</span>
                            </td>
                            <td className="mono small">{i.mailbox ?? '—'}</td>
                            <td>{i.state === 'claimed' ? <Chip tone="info">In invio</Chip> : <Chip plain>In attesa</Chip>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
              <p className="hint">Gli orari rispettano i limiti giornalieri, le fasce orarie e le festività italiane. Se un limite è raggiunto, l’invio slitta al giorno lavorativo dopo.</p>
            </>
          );
        }}
      </Loaded>
    </div>
  );
}
