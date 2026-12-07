import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type JobInfo } from '../api';
import { Chip } from '../components/Badges';
import { Loaded } from '../components/Loaded';
import { Notice } from '../components/Notice';
import { Progress } from '../components/Progress';
import { errorText, fmtDateTime, KIND_LABEL, languageName } from '../format';
import { useAsync } from '../useAsync';
import { TEMPLATE_KINDS, type Template, type TemplateKind } from '../../shared/schemas';

const PAGE = 40;

export function Templates({ spaceKey }: { spaceKey: string }) {
  const config = useAsync(() => api.config(spaceKey), [spaceKey]);
  const [lang, setLang] = useState<string | undefined>(undefined);
  const data = useAsync(() => api.templates(spaceKey, lang), [spaceKey, lang]);
  const jobs = useAsync(() => api.jobs(spaceKey), [spaceKey]);

  const [local, setLocal] = useState<Template[]>([]);
  const [dirty, setDirty] = useState(false);
  const [kind, setKind] = useState<TemplateKind>('first');
  const [shown, setShown] = useState(PAGE);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);

  // Take what the server has, unless there are unsaved edits.
  useEffect(() => {
    if (data.data && !dirty) setLocal(data.data.templates);
  }, [data.data, dirty]);
  useEffect(() => setShown(PAGE), [kind, lang]);

  const language = data.data?.language ?? lang ?? config.data?.defaultLanguage ?? 'it';

  // While a job runs, look at it every 1.5 s; when one finishes, the templates are read again.
  const active = (jobs.data ?? []).filter((j) => j.state === 'pending' || j.state === 'running');
  const activeIds = active.map((j) => j.id).join(',');
  const seenActive = useRef('');
  useEffect(() => {
    if (activeIds === '') {
      if (seenActive.current !== '') data.reload();
      seenActive.current = '';
      return;
    }
    seenActive.current = activeIds;
    const t = setInterval(jobs.reload, 1500);
    return () => clearInterval(t);
  }, [activeIds]);

  const byKind = useMemo(() => {
    const m: Record<TemplateKind, Template[]> = { first: [], followup1: [], followup2: [] };
    for (const t of local) m[t.kind].push(t);
    return m;
  }, [local]);

  const change = (next: Template[]) => {
    setLocal(next);
    setDirty(true);
    setSaved(false);
  };
  const update = (t: Template) => change(local.map((x) => (x.id === t.id ? t : x)));
  const remove = (id: string) => change(local.filter((x) => x.id !== id));

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await api.saveTemplates(spaceKey, language, local);
      setDirty(false);
      setSaved(true);
      data.reload();
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  }

  const languages = useMemo(() => [...new Set([...(data.data?.languages ?? []), language, config.data?.defaultLanguage ?? 'it'])].sort(), [data.data, language, config.data]);

  return (
    <div className="stack">
      <section className="panel panel-pad row-between" aria-label="Lingua dei template">
        <div className="row">
          <div className="field" style={{ width: '12rem' }}>
            <label htmlFor="tpl-lang">Lingua</label>
            <select id="tpl-lang" value={language} disabled={dirty} onChange={(e) => setLang(e.target.value)}>
              {languages.map((l) => <option key={l} value={l}>{languageName(l)} ({l})</option>)}
            </select>
          </div>
          <AddLanguage disabled={dirty} existing={languages} onAdd={(l) => setLang(l)} />
        </div>
        <div className="row">
          {dirty && <Chip tone="warn">Modifiche non salvate</Chip>}
          {dirty && <button className="btn" onClick={() => { setDirty(false); setLocal(data.data?.templates ?? []); }}>Annulla le modifiche</button>}
          <button className="btn btn-primary" disabled={!dirty || saving} onClick={() => void save()}>Salva i template</button>
        </div>
      </section>
      {error != null && <Notice tone="bad" title="Salvataggio non riuscito">{errorText(error)}</Notice>}
      {saved && !dirty && <Notice tone="ok" live>Template salvati.</Notice>}

      <JobsPanel jobs={jobs.data ?? []} />

      <div className="cols cols-2" style={{ alignItems: 'start' }}>
        <section className="panel" aria-label="Elenco dei template">
          <div className="panel-head">
            <div className="filters" role="tablist" aria-label="Tipo di email">
              {TEMPLATE_KINDS.map((k) => (
                <button key={k} role="tab" aria-selected={kind === k} className="filter" aria-current={kind === k ? 'true' : undefined} onClick={() => setKind(k)}>
                  {KIND_LABEL[k]} <span className="count count-quiet">{byKind[k].length}</span>
                </button>
              ))}
            </div>
          </div>
          <Loaded state={data} what="i template">
            {() =>
              byKind[kind].length === 0 ? (
                <div className="empty">
                  <h3>Nessuna variante</h3>
                  <p>Per {KIND_LABEL[kind].toLowerCase()} in {languageName(language).toLowerCase()} non c’è ancora nessun template. Generali con l’IA qui a fianco.</p>
                </div>
              ) : (
                <>
                  <div>
                    {byKind[kind].slice(0, shown).map((t) => <TemplateItem key={t.id} template={t} onChange={update} onRemove={() => remove(t.id)} />)}
                  </div>
                  {byKind[kind].length > shown && (
                    <div className="panel-pad"><button className="btn btn-sm" onClick={() => setShown(shown + PAGE)}>Mostra altre ({byKind[kind].length - shown})</button></div>
                  )}
                </>
              )
            }
          </Loaded>
        </section>

        <Generator
          spaceKey={spaceKey}
          language={language}
          defaultBrief={config.data?.offer ?? ''}
          busy={active.some((j) => j.type === 'generate-templates')}
          onStarted={jobs.reload}
        />
      </div>
    </div>
  );
}

function AddLanguage({ onAdd, existing, disabled }: { onAdd: (l: string) => void; existing: string[]; disabled: boolean }) {
  const [code, setCode] = useState('');
  const valid = /^[a-z]{2}$/.test(code) && !existing.includes(code);
  return (
    <form className="row" onSubmit={(e) => { e.preventDefault(); if (valid) { onAdd(code); setCode(''); } }}>
      <div className="field" style={{ width: '9rem' }}>
        <label htmlFor="tpl-newlang">Nuova lingua</label>
        <input id="tpl-newlang" className="input" placeholder="de, fr, es…" maxLength={2} value={code} onChange={(e) => setCode(e.target.value.toLowerCase())} disabled={disabled} />
      </div>
      <button className="btn" type="submit" disabled={!valid || disabled} style={{ alignSelf: 'flex-end' }}>Aggiungi</button>
    </form>
  );
}

function TemplateItem({ template: t, onChange, onRemove }: { template: Template; onChange: (t: Template) => void; onRemove: () => void }) {
  const [editing, setEditing] = useState(false);
  const [subject, setSubject] = useState(t.subject);
  const [body, setBody] = useState(t.body);
  const bad = subject.trim() === '' || body.trim() === '' || subject.length > 200 || body.length > 3000;

  if (editing) {
    return (
      <div className="tpl">
        <div className="field">
          <label htmlFor={`s-${t.id}`}>Oggetto</label>
          <input id={`s-${t.id}`} className="input" value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={`b-${t.id}`}>Testo</label>
          <textarea id={`b-${t.id}`} style={{ minHeight: '10rem' }} value={body} onChange={(e) => setBody(e.target.value)} />
          <span className="hint">Segnaposto: {'{nome|Buongiorno}'}, {'{cognome}'}, {'{azienda|la vostra azienda}'}, {'{mittente}'}. Il testo finisce con {'{firma}'}. Dopo la barra c’è il testo di ripiego.</span>
        </div>
        <div className="row">
          <button className="btn btn-primary btn-sm" disabled={bad} onClick={() => { onChange({ ...t, subject: subject.trim(), body: body.trim() }); setEditing(false); }}>Fatto</button>
          <button className="btn btn-sm" onClick={() => { setSubject(t.subject); setBody(t.body); setEditing(false); }}>Annulla</button>
        </div>
      </div>
    );
  }
  return (
    <div className="tpl" data-disabled={t.disabled ? 'true' : undefined}>
      <div className="row-between">
        <strong>{t.subject}</strong>
        <span className="row">
          {t.disabled && <Chip plain>Disattivata</Chip>}
          <span className="muted small">{fmtDateTime(t.createdAt)}</span>
        </span>
      </div>
      <pre>{t.body}</pre>
      <div className="row">
        <button className="btn btn-sm" aria-label={`Modifica «${t.subject}»`} onClick={() => setEditing(true)}>Modifica</button>
        <button className="btn btn-sm" aria-label={`${t.disabled ? 'Riattiva' : 'Disattiva'} «${t.subject}»`} onClick={() => onChange({ ...t, disabled: t.disabled ? undefined : true })}>{t.disabled ? 'Riattiva' : 'Disattiva'}</button>
        <button className="btn btn-ghost btn-sm" aria-label={`Elimina «${t.subject}»`} onClick={onRemove}>Elimina</button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ AI jobs

function jobTitle(j: JobInfo): string {
  const p = j.params;
  if (j.type === 'generate-templates') return `Generazione di ${p.count ?? '?'} varianti «${KIND_LABEL[p.kind ?? 'first']}» in ${languageName(p.language ?? '')}`;
  if (j.type === 'translate-templates') return `Traduzione dei template da ${languageName(p.fromLang ?? '')} a ${languageName(p.toLang ?? '')}`;
  if (j.type === 'translate-keywords') return `Traduzione delle parole di sicurezza in ${languageName(p.toLang ?? '')}`;
  return j.type;
}
const JOB_STATE: Record<JobInfo['state'], string> = { pending: 'Lavoro in attesa', running: 'Lavoro in corso', done: 'Lavoro completato', failed: 'Lavoro non riuscito' };

function JobsPanel({ jobs }: { jobs: JobInfo[] }) {
  const failed = jobs.filter((j) => j.state === 'failed');
  if (jobs.length === 0) return null;
  return (
    <section className="panel" aria-labelledby="jobs-title">
      <div className="panel-head">
        <h2 id="jobs-title">Lavori dell’IA</h2>
        {failed.length > 0 && <Chip tone="bad">{failed.length === 1 ? '1 non riuscito' : `${failed.length} non riusciti`}</Chip>}
      </div>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {jobs.slice(0, 8).map((j) => (
          <li key={j.id} className="job" aria-label={`${JOB_STATE[j.state]}: ${jobTitle(j)}`}>
            <div className="row-between">
              <strong>{jobTitle(j)}</strong>
              <Chip tone={j.state === 'failed' ? 'bad' : j.state === 'done' ? 'ok' : 'info'}>{JOB_STATE[j.state].replace('Lavoro ', '')}</Chip>
            </div>
            {(j.state === 'running' || j.state === 'pending') && (
              <>
                <Progress value={j.progress} max={j.type === 'generate-templates' ? j.params.count : undefined} label={jobTitle(j)} />
                <span className="muted small">{j.type === 'generate-templates' && j.params.count ? `${j.progress} di ${j.params.count} varianti scritte` : `${j.progress} elaborate`}</span>
              </>
            )}
            {j.state === 'failed' && (
              <p>
                <strong>Motivo:</strong> {j.error ?? 'errore sconosciuto'}
                <span className="muted small" style={{ display: 'block' }}>L’app riprova da sola dopo qualche minuto, quando un lead ha bisogno di quella lingua.</span>
              </p>
            )}
            <span className="muted small">{fmtDateTime(j.updatedAt)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Generator({ spaceKey, language, defaultBrief, busy, onStarted }: { spaceKey: string; language: string; defaultBrief: string; busy: boolean; onStarted: () => void }) {
  const [kind, setKind] = useState<TemplateKind>('first');
  const [count, setCount] = useState('');
  const [brief, setBrief] = useState('');
  const [example, setExample] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [sending, setSending] = useState(false);
  const defaultCount = kind === 'first' ? 200 : 30;
  const n = count.trim() === '' ? defaultCount : Number(count);
  const valid = Number.isInteger(n) && n > 0 && n <= 500;

  async function start() {
    setSending(true);
    setError(null);
    try {
      await api.generate(spaceKey, {
        kind, language, count: n,
        ...(brief.trim() ? { brief: brief.trim() } : {}),
        ...(example.trim() ? { example: example.trim() } : {}),
      });
      onStarted();
    } catch (err) {
      setError(err);
    } finally {
      setSending(false);
    }
  }

  return (
    <form className="panel panel-pad stack" aria-labelledby="gen-title" onSubmit={(e) => { e.preventDefault(); if (valid) void start(); }}>
      <h2 id="gen-title">Genera varianti con l’IA</h2>
      <p className="muted">Le varianti si aggiungono a quelle che hai già e poi le puoi rivedere, modificare o eliminare. Lingua: <strong>{languageName(language)}</strong>.</p>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="gen-kind">Tipo di email</label>
          <select id="gen-kind" value={kind} onChange={(e) => setKind(e.target.value as TemplateKind)}>
            {TEMPLATE_KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="gen-count">Quante varianti</label>
          <input id="gen-count" className="input" inputMode="numeric" placeholder={String(defaultCount)} value={count} onChange={(e) => setCount(e.target.value)} aria-invalid={!valid} />
          <span className="hint">{valid ? `Se lasci vuoto: ${defaultCount}.` : 'Un numero da 1 a 500.'}</span>
        </div>
      </div>
      <div className="field">
        <label htmlFor="gen-brief">Descrizione dell’offerta e del tono</label>
        <textarea id="gen-brief" placeholder={defaultBrief || 'Che cosa offri e con che tono scrivi'} value={brief} onChange={(e) => setBrief(e.target.value)} />
        <span className="hint">Se la lasci vuota si usa quella delle impostazioni dello spazio.</span>
      </div>
      <div className="field">
        <label htmlFor="gen-example">Email di esempio (facoltativa)</label>
        <textarea id="gen-example" style={{ minHeight: '5rem' }} value={example} onChange={(e) => setExample(e.target.value)} />
        <span className="hint">Serve solo a mostrare lo stile: l’IA non la copia.</span>
      </div>
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
      <div className="row">
        <button className="btn btn-primary" type="submit" disabled={!valid || sending || busy}>Genera varianti</button>
        {busy && <span className="muted small">Una generazione è già in corso.</span>}
      </div>
    </form>
  );
}
