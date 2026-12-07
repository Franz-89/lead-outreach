import { useEffect, useMemo, useState } from 'react';
import { api, type ApproveResponse, type ConversationFilter, type DraftView, type LeadSummary, type ThreadMessage } from '../api';
import { Chip, StatusChip } from '../components/Badges';
import { Dialog } from '../components/Dialog';
import { Loaded } from '../components/Loaded';
import { Notice } from '../components/Notice';
import { approveReason, errorText, fmtDateTime, leadName } from '../format';
import { Link, path } from '../router';
import { useAsync } from '../useAsync';

export const FILTERS: { id: ConversationFilter | undefined; label: string }[] = [
  { id: undefined, label: 'Tutte' },
  { id: 'da_approvare', label: 'Da approvare' },
  { id: 'richiede_attenzione', label: 'Richiede attenzione' },
  { id: 'in_corso', label: 'In corso' },
  { id: 'senza_risposta', label: 'Senza risposta' },
  { id: 'conclusa', label: 'Concluse' },
];

interface Props {
  spaceKey: string;
  filter?: ConversationFilter;
  issueKey?: string;
  /** Called when something that the badges count may have changed. */
  onChanged?: () => void;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function Conversations({ spaceKey, filter, issueKey, onChanged }: Props) {
  const list = useAsync(() => api.conversations(spaceKey, filter), [spaceKey, filter]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ response: ApproveResponse; names: Record<string, string> } | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    setSelected(new Set());
    setResult(null);
  }, [spaceKey, filter]);

  const rows = list.data ?? [];
  const approvable = useMemo(() => rows.filter((r) => r.status === 'da approvare' && !r.draftApproved && r.draftCreatedAt), [rows]);
  const allSelected = approvable.length > 0 && approvable.every((r) => selected.has(r.issueKey));

  const toggle = (key: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  async function approveSelected() {
    // Each draft goes with the version the list showed: a draft that changed since then is refused.
    const keys = approvable
      .filter((r) => selected.has(r.issueKey))
      .map((r) => ({ issueKey: r.issueKey, createdAt: r.draftCreatedAt! }));
    if (keys.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      // One call for every selected draft: the server answers per key.
      const response = await api.approve(keys);
      const names = Object.fromEntries(rows.map((r) => [r.issueKey, r.company ?? leadName(r)]));
      setResult({ response, names });
      setSelected(new Set(response.results.filter((r) => !r.ok).map((r) => r.issueKey)));
      list.reload();
      onChanged?.();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <nav className="filters" aria-label="Filtri delle conversazioni">
        {FILTERS.map((f) => (
          <Link key={f.label} to={path(['spazi', spaceKey, 'conversazioni'], { filtro: f.id })} className="filter" aria-current={f.id === filter ? 'true' : undefined}>
            {f.label}
          </Link>
        ))}
      </nav>

      <div className="cols cols-list-detail">
        <section className="panel" aria-label="Elenco delle conversazioni">
          {approvable.length > 0 && (
            <div className="bulkbar">
              <label className="checkline">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(approvable.map((r) => r.issueKey)))}
                />
                <span>Seleziona tutte le bozze</span>
              </label>
              <button className="btn btn-primary btn-sm" disabled={selected.size === 0 || busy} onClick={() => void approveSelected()}>
                Approva selezionate ({selected.size})
              </button>
            </div>
          )}
          <Loaded state={list} what="le conversazioni">
            {(data) =>
              data.length === 0 ? (
                <div className="empty">
                  <h3>Nessuna conversazione</h3>
                  <p>{filter ? 'Nessuna conversazione con questo filtro.' : 'Appena arrivano le prime risposte le trovi qui.'}</p>
                </div>
              ) : (
                <ul className="conv-list">
                  {data.map((r) => (
                    <Row key={r.issueKey} row={r} spaceKey={spaceKey} filter={filter} current={r.issueKey === issueKey} checked={selected.has(r.issueKey)} onToggle={() => toggle(r.issueKey)} />
                  ))}
                </ul>
              )
            }
          </Loaded>
        </section>

        <div className="stack">
          {error != null && <Notice tone="bad" title="Approvazione non riuscita">{errorText(error)}</Notice>}
          {result && <BulkResult response={result.response} names={result.names} />}
          {issueKey ? (
            <Thread key={issueKey} issueKey={issueKey} onChanged={() => { list.reload(); onChanged?.(); }} />
          ) : (
            !result && (
              <div className="panel empty">
                <h3>Scegli una conversazione</h3>
                <p>Il thread e la bozza si aprono qui. Per approvare più bozze insieme, selezionale nell’elenco.</p>
              </div>
            )
          )}
        </div>
      </div>
    </div>
  );
}

function Row({ row, spaceKey, filter, current, checked, onToggle }: { row: LeadSummary; spaceKey: string; filter?: ConversationFilter; current: boolean; checked: boolean; onToggle: () => void }) {
  const name = row.company ?? leadName(row);
  return (
    <li className="conv-item" aria-current={current ? 'true' : undefined}>
      {row.status === 'da approvare' && !row.draftApproved && (
        <span className="select">
          <input type="checkbox" aria-label={`Seleziona ${name}`} checked={checked} onChange={onToggle} />
        </span>
      )}
      <Link to={path(['spazi', spaceKey, 'conversazioni', row.issueKey], { filtro: filter })} className="conv-link">
        <span className="conv-title">
          <span className={!row.seen && row.status === 'conclusa' ? 'unseen' : undefined}>{name}</span>
          {row.status === 'da approvare' && row.draftApproved ? <span className="chip chip-info">Approvata – in attesa di invio</span> : <StatusChip status={row.status} />}
        </span>
        <span className="muted small">
          {leadName(row)} · <span className="mono">{row.issueKey}</span>
        </span>
      </Link>
    </li>
  );
}

function BulkResult({ response, names }: { response: ApproveResponse; names: Record<string, string> }) {
  const failed = response.results.filter((r) => !r.ok).length;
  const elsewhere = Object.entries(response.sendsFromThisPc).filter(([, here]) => !here).map(([k]) => k);
  return (
    <Notice tone={failed ? 'warn' : 'ok'} live title={`${plural(response.approved, 'bozza approvata', 'bozze approvate')}${failed ? `, ${plural(failed, 'non approvata', 'non approvate')}` : ''}`}>
      <ul className="results">
        {response.results.map((r) => (
          <li key={r.issueKey}>
            <span aria-hidden="true">{r.ok ? '✓' : '✕'}</span>
            <span>
              <span className="mono">{r.issueKey}</span> {names[r.issueKey] ? `· ${names[r.issueKey]}` : ''}: {r.ok ? 'approvata' : approveReason(r.error)}
            </span>
          </li>
        ))}
      </ul>
      {elsewhere.length > 0 && <p className="small" style={{ marginTop: 8 }}>L’approvazione è salvata in Jira, ma l’invio lo esegue il PC incaricato dello spazio, non questo.</p>}
    </Notice>
  );
}

// ------------------------------------------------------------------------------------------------ thread

function Thread({ issueKey, onChanged }: { issueKey: string; onChanged: () => void }) {
  const data = useAsync(() => api.conversation(issueKey), [issueKey]);

  useEffect(() => {
    // Opening a conversation counts as reading it (the badge of the new conclusions).
    api.markSeen(issueKey).then(onChanged, () => undefined);
  }, [issueKey]);

  return (
    <Loaded state={data} what="la conversazione">
      {({ lead, messages, draft }) => (
        <div className="stack">
          <header className="panel panel-pad row-between">
            <div>
              <h2>{lead.company ?? leadName(lead)}</h2>
              <p className="muted small">
                {leadName(lead)} · {lead.email} · <span className="mono">{lead.issueKey}</span>
                {lead.language ? ` · ${lead.language.toUpperCase()}` : ''}
                {lead.country ? ` · ${lead.country}` : ''}
              </p>
            </div>
            <StatusChip status={lead.status} />
          </header>

          {lead.status === 'richiede attenzione' && (
            <Notice tone="warn" title="Serve una persona">
              L’app non invia più nulla a questo lead finché non lo gestisci tu, in Jira o dalla casella.
            </Notice>
          )}

          {draft && lead.status === 'da approvare' && <DraftEditor key={`${draft.createdAt}`} issueKey={issueKey} draft={draft} onChanged={() => { data.reload(); onChanged(); }} />}

          <section className="panel panel-pad stack" aria-label="Storico dei messaggi">
            <h3>Storico</h3>
            {messages.length === 0 ? <p className="muted">Nessun messaggio registrato in Jira per questo lead.</p> : <MessageList messages={messages} />}
          </section>
        </div>
      )}
    </Loaded>
  );
}

function MessageList({ messages }: { messages: ThreadMessage[] }) {
  return (
    <ol className="thread">
      {messages.map((m, i) =>
        m.kind === 'note' ? (
          <li key={i} className="event" aria-label={`Evento, ${fmtDateTime(m.at)}`}>
            <span className="when">{fmtDateTime(m.at)}</span>
            <span>
              <strong>Evento, non è un’email.</strong> {m.text || m.subject}
            </span>
          </li>
        ) : (
          <li key={i} className={`msg ${m.kind === 'sent' ? 'msg-out' : 'msg-in'}`} aria-label={`${m.kind === 'sent' ? 'Email inviata' : 'Email ricevuta'}, ${fmtDateTime(m.at)}`}>
            <div className="msg-head">
              <strong>{m.kind === 'sent' ? 'Inviata' : 'Ricevuta'}</strong>
              <span>{fmtDateTime(m.at)}</span>
            </div>
            <p className="small muted">Oggetto: {m.subject}</p>
            <p className="msg-body">{m.text}</p>
          </li>
        ),
      )}
    </ol>
  );
}

function DraftEditor({ issueKey, draft, onChanged }: { issueKey: string; draft: DraftView; onChanged: () => void }) {
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'discard' | 'regenerate' | null>(null);
  const dirty = subject !== draft.subject || body !== draft.body;

  async function run(name: string, fn: () => Promise<string | void>) {
    setBusy(name);
    setError(null);
    setInfo(null);
    try {
      const message = await fn();
      if (message) setInfo(message);
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  }

  return (
    <section className="draft-box" aria-label="Bozza di risposta">
      <header>
        <h3>Bozza di risposta</h3>
        <Chip tone={draft.approved ? 'ok' : 'warn'}>{draft.approved ? 'Approvata: parte alla prossima finestra utile' : 'Da approvare'}</Chip>
      </header>
      <div className="draft-body">
        <p className="muted small">
          Parte da <span className="mono">{draft.mailbox}</span> · lingua {draft.language.toUpperCase()} · creata il {fmtDateTime(draft.createdAt)}
        </p>
        <div className="field">
          <label htmlFor={`subject-${issueKey}`}>Oggetto</label>
          <input id={`subject-${issueKey}`} className="input" value={subject} onChange={(e) => setSubject(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={`body-${issueKey}`}>Testo</label>
          <textarea id={`body-${issueKey}`} style={{ minHeight: '12rem' }} value={body} onChange={(e) => setBody(e.target.value)} />
          <span className="hint">Se modifichi la bozza, l’approvazione va data di nuovo.</span>
        </div>
        {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
        {info && <Notice tone="ok" live>{info}</Notice>}
        <div className="row">
          <button className="btn btn-primary" disabled={busy !== null || dirty || draft.approved} onClick={() => void run('approve', async () => {
            const [result] = (await api.approve([{ issueKey, createdAt: draft.createdAt }])).results;
            if (!result?.ok) throw new Error(approveReason(result?.error));
            return 'Bozza approvata: entra nella coda di invio.';
          })}>
            {draft.approved ? 'Già approvata' : 'Approva'}
          </button>
          <button className="btn" disabled={busy !== null || !dirty || body.trim() === ''} onClick={() => void run('save', async () => { await api.editDraft(issueKey, { subject, body }); return 'Modifiche salvate. Ora puoi approvare.'; })}>
            Salva modifiche
          </button>
          <button className="btn" disabled={busy !== null} onClick={() => (dirty ? setConfirm('regenerate') : void run('regenerate', async () => { await api.regenerateDraft(issueKey); return 'Bozza riscritta dall’IA.'; }))}>
            Rigenera con l’IA
          </button>
          <button className="btn btn-ghost" disabled={busy !== null} onClick={() => setConfirm('discard')}>Scarta</button>
        </div>
        {dirty && !draft.approved && <p className="hint">Salva le modifiche per poter approvare.</p>}
      </div>

      <Dialog
        title="Scartare la bozza?"
        open={confirm === 'discard'}
        onClose={() => setConfirm(null)}
        actions={
          <>
            <button className="btn" onClick={() => setConfirm(null)}>Annulla</button>
            <button className="btn btn-danger" onClick={() => void run('discard', async () => { await api.discardDraft(issueKey); return 'Bozza scartata.'; })}>Scarta la bozza</button>
          </>
        }
      >
        <p>La bozza viene eliminata e il lead passa a «richiede attenzione»: l’app non gli scrive più finché non lo gestisci tu.</p>
      </Dialog>
      <Dialog
        title="Rigenerare la bozza?"
        open={confirm === 'regenerate'}
        onClose={() => setConfirm(null)}
        actions={
          <>
            <button className="btn" onClick={() => setConfirm(null)}>Annulla</button>
            <button className="btn btn-primary" onClick={() => void run('regenerate', async () => { await api.regenerateDraft(issueKey); return 'Bozza riscritta dall’IA.'; })}>Rigenera e perdi le modifiche</button>
          </>
        }
      >
        <p>Le modifiche che hai fatto al testo vanno perse: l’IA riscrive la bozza dalla risposta ricevuta.</p>
      </Dialog>
    </section>
  );
}
