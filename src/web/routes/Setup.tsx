import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, type FieldMapping, type LocalSettingsView, type SetupPlan, type SpaceInfo } from '../api';
import { Chip } from '../components/Badges';
import { Loaded } from '../components/Loaded';
import { Notice } from '../components/Notice';
import { errorText } from '../format';
import { Link, navigate, path } from '../router';
import { useAsync } from '../useAsync';

const STEPS = ['Jira', 'IA', 'Caselle', 'Spazi', 'Preparazione', 'Mappatura'] as const;

interface SpaceChoice {
  enabled: boolean;
  company: string;
  mailbox: string;
  language: string;
}

interface Props {
  step?: number;
}

/** The setup wizard of spec section 8: six steps, each saved on its own so it can be left and resumed. */
export function Setup({ step: initial = 1 }: Props) {
  const settings = useAsync(() => api.settings(), []);
  const [step, setStep] = useState(Math.min(Math.max(initial, 1), STEPS.length));
  const [choices, setChoices] = useState<Record<string, SpaceChoice>>({});

  const jiraOk = settings.data?.jira?.credentialsStored === true;
  const go = (n: number) => {
    setStep(n);
    navigate(path(['configurazione'], { passo: String(n) }), true);
  };

  return (
    <div className="page page-narrow">
      <header className="stack-sm" style={{ marginBottom: 'var(--s-5)' }}>
        <h1>Configurazione</h1>
        <p className="muted">Sei passi, uno alla volta. Ogni passo si salva da solo: puoi fermarti e riprendere quando vuoi.</p>
      </header>
      <ol className="steps" aria-label="Passi della configurazione">
        {STEPS.map((label, i) => (
          <li key={label}>
            <button
              aria-current={step === i + 1 ? 'step' : undefined}
              data-done={i === 0 ? jiraOk : i === 2 ? (settings.data?.mailboxes.length ?? 0) > 0 : undefined}
              disabled={i > 0 && !jiraOk}
              onClick={() => go(i + 1)}
            >
              {label}
            </button>
          </li>
        ))}
      </ol>
      <Loaded state={settings} what="le impostazioni">
        {(s) => (
          <>
            {step === 1 && <StepJira settings={s} onSaved={() => { settings.reload(); go(2); }} />}
            {step === 2 && <StepAi settings={s} onSaved={() => { settings.reload(); go(3); }} onBack={() => go(1)} />}
            {step === 3 && <StepMailboxes settings={s} onChanged={settings.reload} onNext={() => go(4)} onBack={() => go(2)} />}
            {step === 4 && <StepSpaces settings={s} choices={choices} setChoices={setChoices} onNext={() => go(5)} onBack={() => go(3)} />}
            {step === 5 && <StepPlan choices={choices} onNext={() => go(6)} onBack={() => go(4)} />}
            {step === 6 && <StepMapping choices={choices} onBack={() => go(5)} />}
          </>
        )}
      </Loaded>
    </div>
  );
}

function StepCard({ title, intro, children, actions }: { title: string; intro: string; children?: ReactNode; actions: ReactNode }) {
  return (
    <section className="panel panel-pad stack" aria-labelledby="step-title">
      <div className="stack-sm">
        <h2 id="step-title">{title}</h2>
        <p className="muted">{intro}</p>
      </div>
      {children}
      <div className="row">{actions}</div>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------- 1. Jira

function StepJira({ settings, onSaved }: { settings: LocalSettingsView; onSaved: () => void }) {
  const [baseUrl, setBaseUrl] = useState(settings.jira?.baseUrl ?? 'https://');
  const [email, setEmail] = useState(settings.jira?.email ?? '');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<Awaited<ReturnType<typeof api.setup.jiraTest>> | null>(null);
  const [error, setError] = useState<unknown>(null);
  const ready = /^https?:\/\/.+\..+/.test(baseUrl) && /.+@.+/.test(email) && token.length > 0;

  async function run(save: boolean) {
    setBusy(true);
    setError(null);
    setTest(null);
    try {
      const creds = { baseUrl: baseUrl.trim(), email: email.trim(), token };
      if (save) {
        await api.setup.jiraSave(creds);
        setToken('');
        onSaved();
      } else {
        setTest(await api.setup.jiraTest(creds));
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <StepCard
      title="1. Jira"
      intro="Indirizzo del sito, email e token API. Il token resta nel portachiavi di Windows: non viene scritto in nessun file."
      actions={
        <>
          <button className="btn" disabled={!ready || busy} onClick={() => void run(false)}>Prova la connessione</button>
          <button className="btn btn-primary" disabled={!ready || busy} onClick={() => void run(true)}>Salva e continua</button>
        </>
      }
    >
      {settings.jira?.credentialsStored && <Notice tone="ok">Jira è già collegato come {settings.jira.email}. Inserisci di nuovo il token solo se vuoi cambiarlo.</Notice>}
      <div className="form-grid">
        <div className="field">
          <label htmlFor="jira-url">Indirizzo del sito Jira</label>
          <input id="jira-url" className="input" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://azienda.atlassian.net" />
        </div>
        <div className="field">
          <label htmlFor="jira-email">Email dell’account</label>
          <input id="jira-email" className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="jira-token">Token API</label>
          <input id="jira-token" className="input" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
          <span className="hint">Si crea da id.atlassian.com, sezione Sicurezza.</span>
        </div>
      </div>
      {test && (test.ok ? <Notice tone="ok" live title={`Connesso come ${test.user?.displayName ?? ''}`}>Spazi trovati: {test.spaces?.map((s) => s.name).join(', ') || 'nessuno'}.</Notice> : <Notice tone="bad" title="Connessione non riuscita">{test.error}</Notice>)}
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------- 2. AI

function StepAi({ settings, onSaved, onBack }: { settings: LocalSettingsView; onSaved: () => void; onBack: () => void }) {
  const [provider, setProvider] = useState<'claude' | 'codex'>(settings.ai.provider);
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<Awaited<ReturnType<typeof api.setup.aiTest>> | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function check() {
    setBusy(true);
    setError(null);
    try {
      setTest(await api.setup.aiTest(provider));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api.setAi(provider);
      onSaved();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <StepCard
      title="2. Strumento di IA"
      intro="L’app chiama l’IA come riga di comando, senza strumenti e in una cartella vuota. Scegli quella che hai installato e verifica che risponda."
      actions={
        <>
          <button className="btn" onClick={onBack}>Indietro</button>
          <button className="btn" disabled={busy} onClick={() => void check()}>Verifica il comando</button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void save()}>Salva e continua</button>
        </>
      }
    >
      <fieldset style={{ border: 0, padding: 0, margin: 0 }} className="stack-sm">
        <legend className="label" style={{ fontWeight: 600, fontSize: 'var(--text-sm)' }}>Quale IA usare</legend>
        {(['claude', 'codex'] as const).map((p) => (
          <label key={p} className="checkline">
            <input type="radio" name="ai-provider" checked={provider === p} onChange={() => { setProvider(p); setTest(null); }} />
            <span>{p === 'claude' ? 'Claude Code (comando claude)' : 'Codex (comando codex)'}</span>
          </label>
        ))}
      </fieldset>
      {test && (test.ok ? <Notice tone="ok" live title="Il comando risponde">Versione: {test.version ?? 'sconosciuta'}.</Notice> : <Notice tone="bad" title="Il comando non risponde">{test.error ?? 'Controlla che sia installato e che l’accesso sia fatto.'}</Notice>)}
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------- 3. Mailboxes

type MailboxTest = Awaited<ReturnType<typeof api.setup.testMailbox>>;
const verdict = (v: string) => (v === 'ok' ? 'riuscito' : v === 'fail' ? 'rifiutato' : 'non verificabile');

function StepMailboxes({ settings, onChanged, onNext, onBack }: { settings: LocalSettingsView; onChanged: () => void; onNext: () => void; onBack: () => void }) {
  const today = new Date().toISOString().slice(0, 10);
  const [f, setF] = useState({ address: '', displayName: '', password: '', smtpHost: 'smtp.ionos.it', smtpPort: '465', imapHost: 'imap.ionos.it', imapPort: '993', firstUseDate: today });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [tests, setTests] = useState<Record<string, MailboxTest | string>>({});
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const ready = /.+@.+\..+/.test(f.address) && f.displayName.trim() !== '' && f.password !== '' && Number(f.smtpPort) > 0 && Number(f.imapPort) > 0;

  async function test(address: string) {
    setTests((t) => ({ ...t, [address]: 'in corso' }));
    try {
      const res = await api.setup.testMailbox(address);
      setTests((t) => ({ ...t, [address]: res }));
    } catch (err) {
      setTests((t) => ({ ...t, [address]: errorText(err) }));
    }
  }

  async function add() {
    setBusy(true);
    setError(null);
    try {
      const address = f.address.trim().toLowerCase();
      await api.setup.addMailbox({ address, displayName: f.displayName.trim(), password: f.password, smtpHost: f.smtpHost, smtpPort: Number(f.smtpPort), imapHost: f.imapHost, imapPort: Number(f.imapPort), firstUseDate: f.firstUseDate });
      setF({ ...f, address: '', displayName: '', password: '' });
      onChanged();
      await test(address);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <StepCard
      title="3. Caselle IONOS"
      intro="Per ogni casella: indirizzo, nome del mittente e password. La password va nel portachiavi e non si rivede più. La data di inizio serve al piano di riscaldamento."
      actions={
        <>
          <button className="btn" onClick={onBack}>Indietro</button>
          <button className="btn btn-primary" disabled={settings.mailboxes.length === 0} onClick={onNext}>Continua</button>
        </>
      }
    >
      {settings.mailboxes.length > 0 && (
        <ul className="stack-sm" style={{ listStyle: 'none', padding: 0, margin: 0 }} aria-label="Caselle configurate">
          {settings.mailboxes.map((m) => {
            const t = tests[m.address];
            return (
              <li key={m.address} className="panel panel-pad row-between">
                <div>
                  <strong className="mono">{m.address}</strong>
                  <span className="muted small" style={{ display: 'block' }}>
                    {m.displayName} · in uso dal {m.firstUseDate} · {m.credentialsStored ? 'password salvata' : 'password mancante'}
                  </span>
                  {typeof t === 'string' && <span className="small">{t}</span>}
                  {t && typeof t === 'object' && (
                    <span className="small" role="status">
                      Invio (SMTP) {verdict(t.smtp)} · lettura (IMAP) {verdict(t.imap)}
                      {t.imapError ? ` · ${t.imapError}` : ''}
                    </span>
                  )}
                </div>
                <button className="btn btn-sm" onClick={() => void test(m.address)}>Prova invio e lettura</button>
              </li>
            );
          })}
        </ul>
      )}
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ready) void add(); }} aria-label="Aggiungi una casella">
        <h3>Aggiungi una casella</h3>
        <div className="form-grid">
          <div className="field"><label htmlFor="mb-address">Indirizzo</label><input id="mb-address" className="input" type="email" value={f.address} onChange={set('address')} /></div>
          <div className="field"><label htmlFor="mb-name">Nome del mittente</label><input id="mb-name" className="input" value={f.displayName} onChange={set('displayName')} /></div>
          <div className="field"><label htmlFor="mb-pass">Password</label><input id="mb-pass" className="input" type="password" autoComplete="new-password" value={f.password} onChange={set('password')} /></div>
          <div className="field"><label htmlFor="mb-date">In uso dal</label><input id="mb-date" className="input" type="date" value={f.firstUseDate} onChange={set('firstUseDate')} /></div>
          <div className="field"><label htmlFor="mb-smtp">Server SMTP</label><input id="mb-smtp" className="input" value={f.smtpHost} onChange={set('smtpHost')} /></div>
          <div className="field"><label htmlFor="mb-smtpport">Porta SMTP</label><input id="mb-smtpport" className="input" inputMode="numeric" value={f.smtpPort} onChange={set('smtpPort')} /></div>
          <div className="field"><label htmlFor="mb-imap">Server IMAP</label><input id="mb-imap" className="input" value={f.imapHost} onChange={set('imapHost')} /></div>
          <div className="field"><label htmlFor="mb-imapport">Porta IMAP</label><input id="mb-imapport" className="input" inputMode="numeric" value={f.imapPort} onChange={set('imapPort')} /></div>
        </div>
        {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
        <div><button className="btn" type="submit" disabled={!ready || busy}>Aggiungi e prova</button></div>
      </form>
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------- 4. Spaces

function StepSpaces({ settings, choices, setChoices, onNext, onBack }: { settings: LocalSettingsView; choices: Record<string, SpaceChoice>; setChoices: (c: Record<string, SpaceChoice>) => void; onNext: () => void; onBack: () => void }) {
  const spaces = useAsync(() => api.spaces(), []);

  // First time here: spaces that already have a configuration come in prefilled and selected.
  useEffect(() => {
    if (!spaces.data || Object.keys(choices).length > 0) return;
    setChoices(Object.fromEntries(spaces.data.map((s) => [s.key, { enabled: s.configured, company: s.company ?? s.name, mailbox: s.mailbox ?? settings.mailboxes[0]?.address ?? '', language: 'it' }])));
  }, [spaces.data]);

  const chosen = Object.entries(choices).filter(([, c]) => c.enabled);
  const valid = chosen.length > 0 && chosen.every(([, c]) => c.company.trim() !== '' && c.mailbox !== '' && /^[a-z]{2}$/.test(c.language));
  const patch = (key: string, p: Partial<SpaceChoice>) => setChoices({ ...choices, [key]: { ...choices[key]!, ...p } });

  return (
    <StepCard
      title="4. Spazi"
      intro="Gli spazi Jira che puoi usare. Scegli quelli da cui scrivere e indica per ognuno l’azienda, la casella mittente e la lingua predefinita."
      actions={
        <>
          <button className="btn" onClick={onBack}>Indietro</button>
          <button className="btn btn-primary" disabled={!valid} onClick={onNext}>Continua</button>
        </>
      }
    >
      <Loaded state={spaces} what="gli spazi di Jira">
        {(list: SpaceInfo[]) => (
          <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {list.map((s) => {
              const c = choices[s.key];
              if (!c) return null;
              return (
                <li key={s.key} className="panel panel-pad stack-sm">
                  <label className="checkline">
                    <input type="checkbox" checked={c.enabled} onChange={(e) => patch(s.key, { enabled: e.target.checked })} />
                    <span><strong>{s.name}</strong> <span className="mono muted small">{s.key}</span> {s.configured && <Chip tone="ok">Già configurato</Chip>}</span>
                  </label>
                  {c.enabled && (
                    <div className="form-grid">
                      <div className="field"><label htmlFor={`co-${s.key}`}>Azienda</label><input id={`co-${s.key}`} className="input" value={c.company} onChange={(e) => patch(s.key, { company: e.target.value })} /></div>
                      <div className="field">
                        <label htmlFor={`mb-${s.key}`}>Casella mittente</label>
                        <select id={`mb-${s.key}`} value={c.mailbox} onChange={(e) => patch(s.key, { mailbox: e.target.value })}>
                          <option value="">Scegli…</option>
                          {settings.mailboxes.map((m) => <option key={m.address} value={m.address}>{m.address}</option>)}
                        </select>
                      </div>
                      <div className="field"><label htmlFor={`lg-${s.key}`}>Lingua predefinita</label><input id={`lg-${s.key}`} className="input" maxLength={2} value={c.language} onChange={(e) => patch(s.key, { language: e.target.value.toLowerCase() })} /></div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Loaded>
      {settings.mailboxes.length === 0 && <Notice tone="warn">Non c’è nessuna casella: aggiungila al passo 3.</Notice>}
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------- 5. Plan

function StepPlan({ choices, onNext, onBack }: { choices: Record<string, SpaceChoice>; onNext: () => void; onBack: () => void }) {
  const keys = useMemo(() => Object.entries(choices).filter(([, c]) => c.enabled).map(([k]) => k), [choices]);
  return (
    <StepCard
      title="5. Preparazione degli spazi"
      intro="Ecco che cosa serve in Jira. Qui non cambia nulla: i campi mancanti si creano solo all’ultimo passo, dopo la tua conferma. Se un campo esiste già, viene usato così com’è."
      actions={
        <>
          <button className="btn" onClick={onBack}>Indietro</button>
          <button className="btn btn-primary" onClick={onNext}>Continua</button>
        </>
      }
    >
      {keys.length === 0 && <Notice tone="warn">Nessuno spazio scelto: torna al passo 4.</Notice>}
      {keys.map((k) => <PlanOf key={k} spaceKey={k} />)}
    </StepCard>
  );
}

function PlanOf({ spaceKey }: { spaceKey: string }) {
  const plan = useAsync(() => api.setup.plan(spaceKey), [spaceKey]);
  return (
    <div className="panel panel-pad stack-sm">
      <h3>Spazio {spaceKey}</h3>
      <Loaded state={plan} what="il piano">
        {(p: SetupPlan) => (
          <>
            <dl className="kv">
              <dt>Da creare</dt>
              <dd>{p.create.length === 0 ? 'Nessun campo: ci sono già tutti' : p.create.map((f) => f.name).join(', ')}</dd>
              <dt>Già presenti</dt>
              <dd>{p.reuse.length === 0 ? 'Nessuno' : p.reuse.map((f) => f.name).join(', ')}</dd>
              <dt>Schermate</dt>
              <dd>{p.screens.length === 0 ? 'Tutte le schermate hanno già i campi' : `Aggiunge i campi alle schermate: ${p.screens.map((s) => s.name).join(', ')}`}</dd>
            </dl>
            {p.conflicts.length > 0 && (
              <Notice tone="bad" title="Campi in conflitto">
                Questi campi esistono con un tipo incompatibile: rinominali o eliminali in Jira. {p.conflicts.map((c) => `«${c.name}» (tipo ${c.existingType})`).join('; ')}.
              </Notice>
            )}
            <p className="small muted">Verrà creata anche l’issue «[Lead Outreach] Configurazione», che tiene configurazione, template e lista di esclusione.</p>
            <details>
              <summary>Passi da fare a mano in Jira</summary>
              <ul>{p.manualSteps.map((s) => <li key={s}>{s}</li>)}</ul>
            </details>
          </>
        )}
      </Loaded>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------- 6. Mapping

const MAP_FIELDS: { key: keyof FieldMapping; label: string; required?: boolean; hint: string }[] = [
  { key: 'email', label: 'Email del lead', required: true, hint: 'obbligatorio' },
  { key: 'firstName', label: 'Nome', hint: 'se manca si usa «Buongiorno»' },
  { key: 'lastName', label: 'Cognome', hint: 'facoltativo' },
  { key: 'company', label: 'Azienda del lead', hint: 'facoltativo' },
  { key: 'language', label: 'Lingua', hint: 'altrimenti campo «Outreach lingua»' },
  { key: 'country', label: 'Paese', hint: 'aiuta a capire la lingua' },
  { key: 'source', label: 'Provenienza', hint: 'altrimenti campo «Outreach provenienza»' },
];
const GUESS: Record<string, RegExp> = {
  email: /e-?mail|posta/i, firstName: /^(nome|first.?name)$/i, lastName: /cognome|last.?name|surname/i,
  company: /azienda|company|ragione/i, language: /lingua|language/i, country: /paese|country|nazione/i, source: /provenienza|source|fonte/i,
};

function StepMapping({ choices, onBack }: { choices: Record<string, SpaceChoice>; onBack: () => void }) {
  const keys = useMemo(() => Object.entries(choices).filter(([, c]) => c.enabled).map(([k]) => k), [choices]);
  const fields = useAsync(() => api.setup.fields(), []);
  const [maps, setMaps] = useState<Record<string, Record<string, string>>>({});
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Record<string, { ok: boolean; text: string; manual?: string[] }>>({});

  // Suggest a field for each attribute from its name, once the list is there.
  useEffect(() => {
    if (!fields.data) return;
    const guess: Record<string, string> = {};
    for (const m of MAP_FIELDS) {
      const found = fields.data.find((f) => !/^Outreach /.test(f.name) && GUESS[m.key]!.test(f.name));
      if (found) guess[m.key] = found.id;
    }
    setMaps((cur) => Object.fromEntries(keys.map((k) => [k, { ...guess, ...cur[k] }])));
  }, [fields.data, keys.join(',')]);

  const complete = keys.length > 0 && keys.every((k) => maps[k]?.email);

  async function apply() {
    setBusy(true);
    const results: typeof outcome = {};
    for (const k of keys) {
      const c = choices[k]!;
      const map = Object.fromEntries(Object.entries(maps[k] ?? {}).filter(([, v]) => v)) as unknown as FieldMapping;
      try {
        const res = await api.setup.apply(k, { confirm: true, company: c.company.trim(), mailbox: c.mailbox, defaultLanguage: c.language, fieldMap: map });
        results[k] = { ok: true, text: 'Spazio pronto.', manual: res.manualSteps };
      } catch (err) {
        results[k] = { ok: false, text: errorText(err) };
      }
    }
    setOutcome(results);
    setBusy(false);
  }

  const allDone = keys.length > 0 && keys.every((k) => outcome[k]?.ok);

  return (
    <StepCard
      title="6. Mappatura dei campi"
      intro="Per ogni spazio indica quale campo dell’issue contiene i dati del lead. L’app usa per gli stati un suo campo («Outreach stato»), quindi non serve mappare gli stati."
      actions={
        <>
          <button className="btn" onClick={onBack}>Indietro</button>
          <button className="btn btn-primary" disabled={!complete || !confirm || busy} onClick={() => void apply()}>Prepara gli spazi</button>
          {allDone && <Link to={path(['spazi', keys[0]!, 'conversazioni'])} className="btn">Vai a {keys[0]}</Link>}
        </>
      }
    >
      <Loaded state={fields} what="i campi di Jira">
        {(list) => (
          <>
            {keys.map((k) => (
              <fieldset key={k} className="panel panel-pad stack" style={{ margin: 0 }}>
                <legend style={{ fontWeight: 700, padding: '0 var(--s-2)' }}>Spazio {k}</legend>
                <div className="form-grid">
                  {MAP_FIELDS.map((m) => (
                    <div className="field" key={m.key}>
                      <label htmlFor={`map-${k}-${m.key}`}>{m.label}{m.required ? ' *' : ''}</label>
                      <select id={`map-${k}-${m.key}`} value={maps[k]?.[m.key] ?? ''} onChange={(e) => setMaps({ ...maps, [k]: { ...maps[k], [m.key]: e.target.value } })}>
                        <option value="">{m.required ? 'Scegli un campo…' : 'Nessuno'}</option>
                        {list.map((f) => <option key={f.id} value={f.id}>{f.name} ({f.id})</option>)}
                      </select>
                      <span className="hint">{m.hint}</span>
                    </div>
                  ))}
                </div>
                {outcome[k] && (
                  <Notice tone={outcome[k]!.ok ? 'ok' : 'bad'} live={outcome[k]!.ok} title={outcome[k]!.ok ? `Spazio ${k} pronto` : `Spazio ${k}: non riuscito`}>
                    {outcome[k]!.text}
                    {outcome[k]!.manual && outcome[k]!.manual!.length > 0 && (
                      <details><summary>Ancora da fare a mano in Jira</summary><ul>{outcome[k]!.manual!.map((s) => <li key={s}>{s}</li>)}</ul></details>
                    )}
                  </Notice>
                )}
              </fieldset>
            ))}
            <label className="checkline">
              <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
              <span>Confermo: l’app può creare in Jira i campi che mancano e l’issue di configurazione degli spazi scelti.</span>
            </label>
          </>
        )}
      </Loaded>
    </StepCard>
  );
}
