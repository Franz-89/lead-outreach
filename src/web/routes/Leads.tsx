import { useMemo, useState } from 'react';
import { api } from '../api';
import { StatusChip } from '../components/Badges';
import { Loaded } from '../components/Loaded';
import { fmtDateTime, leadName } from '../format';
import { Link, path } from '../router';
import { useAsync } from '../useAsync';
import { STATUS_OPTIONS } from '../../shared/schemas';

const WITH_HISTORY = new Set<string>(STATUS_OPTIONS.filter((s) => s !== 'da contattare'));

export function Leads({ spaceKey }: { spaceKey: string }) {
  const leads = useAsync(() => api.leads(spaceKey), [spaceKey]);
  const [status, setStatus] = useState('');
  const [text, setText] = useState('');

  const rows = useMemo(() => {
    const t = text.trim().toLowerCase();
    return (leads.data ?? []).filter(
      (l) => (!status || l.status === status) && (!t || [l.company, l.email, l.firstName, l.lastName, l.issueKey].some((v) => v?.toLowerCase().includes(t))),
    );
  }, [leads.data, status, text]);

  const counts = useMemo(() => {
    const c = new Map<string, number>();
    for (const l of leads.data ?? []) c.set(l.status, (c.get(l.status) ?? 0) + 1);
    return c;
  }, [leads.data]);

  return (
    <div className="stack">
      <div className="row">
        <div className="field" style={{ width: '16rem' }}>
          <label htmlFor="lead-search">Cerca</label>
          <input id="lead-search" className="input" type="search" placeholder="Azienda, nome o email" value={text} onChange={(e) => setText(e.target.value)} />
        </div>
        <div className="field" style={{ width: '14rem' }}>
          <label htmlFor="lead-status">Stato</label>
          <select id="lead-status" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Tutti gli stati ({leads.data?.length ?? 0})</option>
            {STATUS_OPTIONS.filter((s) => counts.has(s)).map((s) => (
              <option key={s} value={s}>{s.charAt(0).toUpperCase() + s.slice(1)} ({counts.get(s)})</option>
            ))}
          </select>
        </div>
      </div>
      <Loaded state={leads} what="i lead">
        {() => (
          <section className="panel" aria-label="Elenco dei lead">
            {rows.length === 0 ? (
              <div className="empty"><h3>Nessun lead</h3><p>Nessun lead corrisponde alla ricerca. I lead si leggono da Jira ogni 30 minuti.</p></div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr><th>Azienda</th><th>Contatto</th><th>Stato</th><th>Prossimo invio</th><th>Lingua</th><th>Provenienza</th></tr>
                  </thead>
                  <tbody>
                    {rows.map((l) => (
                      <tr key={l.issueKey}>
                        <td>
                          {WITH_HISTORY.has(l.status) ? (
                            <Link to={path(['spazi', spaceKey, 'conversazioni', l.issueKey])}><strong>{l.company ?? '—'}</strong></Link>
                          ) : (
                            <strong>{l.company ?? '—'}</strong>
                          )}
                          <span className="muted small mono" style={{ display: 'block' }}>{l.issueKey}</span>
                        </td>
                        <td>{leadName({ ...l, email: null })}<span className="muted small" style={{ display: 'block' }}>{l.email ?? 'senza email'}</span></td>
                        <td><StatusChip status={l.status} /></td>
                        <td className="nowrap">{l.nextSendAt ? fmtDateTime(l.nextSendAt) : '—'}</td>
                        <td>{l.language ? l.language.toUpperCase() : '—'}{l.country ? ` · ${l.country}` : ''}</td>
                        <td>{l.source ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </Loaded>
      <p className="hint">Per i lead già contattati il nome dell’azienda porta alla conversazione, con tutto lo storico delle email.</p>
    </div>
  );
}
