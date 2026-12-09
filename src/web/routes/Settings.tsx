import { useEffect, useState } from 'react';
import { api, type SpaceInfo, type VersionView } from '../api';
import { Chip } from '../components/Badges';
import { Dialog } from '../components/Dialog';
import { leaseView } from '../components/lease';
import { Loaded } from '../components/Loaded';
import { Notice } from '../components/Notice';
import { McpConnect } from '../components/McpConnect';
import { Webhooks } from '../components/Webhooks';
import { useSpaces } from '../components/spaces';
import { errorText, fmtDateTime, languageName } from '../format';
import { useAsync } from '../useAsync';
import { DEFAULT_EMAIL_STYLE, EMAIL_FONTS, type EmailFont, type EmailStyle, type SpaceConfig } from '../../shared/schemas';

type Limits = SpaceConfig['limits'];

export function Settings({ spaceKey }: { spaceKey: string }) {
  const config = useAsync(() => api.config(spaceKey), [spaceKey]);
  const spaces = useAsync(() => api.spaces(), [spaceKey]);
  const settings = useAsync(() => api.settings(), []);
  const version = useAsync(() => api.version(), []);
  const shell = useSpaces();
  const space = spaces.data?.find((s) => s.key === spaceKey);

  const refresh = () => {
    spaces.reload();
    shell.reload();
  };

  return (
    <div className="stack">
      <Loaded state={config} what="le impostazioni dello spazio">
        {(cfg) => (
          <>
            <AutoMode cfg={cfg} onSaved={(c) => { config.set(c); shell.reload(); }} />
            <ExternalApproval cfg={cfg} onSaved={(c) => config.set(c)} />
            <LeaseSection spaceKey={spaceKey} space={space} onChanged={refresh} />
            <Limits cfg={cfg} onSaved={(c) => config.set(c)} />
            <Company cfg={cfg} onSaved={(c) => { config.set(c); shell.reload(); }} />
            <ContactFilter cfg={cfg} onSaved={(c) => config.set(c)} />
          </>
        )}
      </Loaded>
      <Loaded state={settings} what="le impostazioni di questo PC">
        {(s) => <ThisPc settings={s} onChanged={settings.reload} />}
      </Loaded>
      <Loaded state={version} what="la versione dell’app">
        {(v) => <Updates view={v} onChanged={version.reload} />}
      </Loaded>
      <McpConnect />
      <Webhooks />
    </div>
  );
}

// ------------------------------------------------------------------------------------------ automatic mode

function AutoMode({ cfg, onSaved }: { cfg: SpaceConfig; onSaved: (c: SpaceConfig) => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function set(autoMode: boolean) {
    setBusy(true);
    setError(null);
    try {
      onSaved(await api.saveConfig(cfg.spaceKey, { autoMode }));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  return (
    <section className="panel panel-pad stack" aria-labelledby="auto-title">
      <h2 id="auto-title">Modalità automatica</h2>
      <label className="switch">
        <input
          type="checkbox"
          role="switch"
          checked={cfg.autoMode}
          disabled={busy}
          aria-label="Modalità automatica"
          onChange={() => {
            // Turning it on needs an explicit confirmation; turning it off does not.
            if (cfg.autoMode) void set(false);
            else setAsking(true);
          }}
        />
        <span>
          <strong>{cfg.autoMode ? 'Accesa' : 'Spenta'}</strong>
          <span className="hint" style={{ display: 'block' }}>
            {cfg.autoMode ? 'Le risposte semplici vengono inviate senza approvazione.' : 'Ogni bozza aspetta la tua approvazione nella lista «Da approvare».'}
          </span>
        </span>
      </label>
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
      <Dialog
        title="Attivare la modalità automatica?"
        open={asking}
        onClose={() => setAsking(false)}
        actions={
          <>
            <button className="btn" onClick={() => setAsking(false)}>Annulla</button>
            <button className="btn btn-primary" disabled={busy} onClick={() => void set(true)}>Attiva la modalità automatica</button>
          </>
        }
      >
        <p>
          Con la modalità automatica l’app <strong>invia le risposte ai lead senza che nessuno le approvi</strong>, quando l’IA le giudica sicure.
          Valgono sempre i limiti giornalieri, le fasce orarie e le pause della casella.
        </p>
        <ul className="stack-sm" style={{ margin: 0, paddingLeft: '1.2rem' }}>
          <li>Le risposte che richiedono una persona (richiede_persona) non vengono mai inviate: restano da gestire a mano.</li>
          <li>Le risposte in una lingua senza elenco di parole di sicurezza non partono in automatico.</li>
          <li>Puoi spegnerla in qualsiasi momento, senza conferma. Le email già inviate non si possono richiamare.</li>
        </ul>
      </Dialog>
    </section>
  );
}

// ------------------------------------------------------------------------------------------ approval by an external AI

function ExternalApproval({ cfg, onSaved }: { cfg: SpaceConfig; onSaved: (c: SpaceConfig) => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function set(allowExternalApproval: boolean) {
    setBusy(true);
    setError(null);
    try {
      onSaved(await api.saveConfig(cfg.spaceKey, { allowExternalApproval }));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  return (
    <section className="panel panel-pad stack" aria-labelledby="ext-title">
      <h2 id="ext-title">Approvazione da IA esterna</h2>
      <label className="switch">
        <input
          type="checkbox"
          role="switch"
          checked={cfg.allowExternalApproval}
          disabled={busy}
          aria-label="Consenti approvazione da IA esterna"
          onChange={() => {
            // Turning it on needs an explicit confirmation; turning it off does not.
            if (cfg.allowExternalApproval) void set(false);
            else setAsking(true);
          }}
        />
        <span>
          <strong>{cfg.allowExternalApproval ? 'Consentita' : 'Non consentita'}</strong>
          <span className="hint" style={{ display: 'block' }}>
            {cfg.allowExternalApproval
              ? 'Un’IA collegata (Claude Desktop, Claude Code, Codex) può approvare le bozze di questo spazio.'
              : 'Un’IA collegata può leggere e proporre modifiche, ma non approvare le bozze.'}
          </span>
        </span>
      </label>
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
      <Dialog
        title="Consentire l’approvazione da IA esterna?"
        open={asking}
        onClose={() => setAsking(false)}
        actions={
          <>
            <button className="btn" onClick={() => setAsking(false)}>Annulla</button>
            <button className="btn btn-primary" disabled={busy} onClick={() => void set(true)}>Consenti</button>
          </>
        }
      >
        <p>
          Approvare una bozza significa che l’email <strong>parte senza che una persona l’abbia letta</strong>. Con questa opzione lo può fare
          un’IA collegata all’app tramite MCP.
        </p>
        <ul className="stack-sm" style={{ margin: 0, paddingLeft: '1.2rem' }}>
          <li>Le conversazioni che richiedono attenzione non si approvano mai in questo modo.</li>
          <li>Limiti giornalieri, fasce orarie e pause della casella restano invariati.</li>
          <li>Ogni azione dell’IA è registrata nel registro attività in Jira come «via IA esterna (MCP)».</li>
          <li>Puoi spegnerla in qualsiasi momento, senza conferma.</li>
        </ul>
      </Dialog>
    </section>
  );
}

// ------------------------------------------------------------------------------------------ lease

function LeaseSection({ spaceKey, space, onChanged }: { spaceKey: string; space: SpaceInfo | undefined; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [confirmRelease, setConfirmRelease] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  async function run(name: string, fn: () => Promise<unknown>, message: string) {
    setBusy(name);
    setError(null);
    setDone(null);
    try {
      await fn();
      setDone(message);
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
      setConfirmRelease(false);
    }
  }

  const view = space ? leaseView(space) : null;
  return (
    <section className="panel panel-pad stack" aria-labelledby="lease-title">
      <h2 id="lease-title">Incarico di invio</h2>
      <p className="muted">Per ogni spazio invia un solo PC alla volta. Gli altri PC vedono tutto e possono approvare le bozze.</p>
      {!view || !space ? (
        <div className="skeleton" />
      ) : (
        <>
          <div className="row" data-testid="lease-state">
            <Chip tone={view.tone}>{view.label}</Chip>
            {space.leaseHolder && <span className="muted small">valido fino alle {fmtDateTime(space.leaseHolder.expiresAt)}</span>}
          </div>
          <div className="row">
            {view.kind === 'this' ? (
              <button className="btn" disabled={busy !== null} onClick={() => setConfirmRelease(true)}>Rilascia l’incarico</button>
            ) : (
              <button className="btn btn-primary" disabled={busy !== null} onClick={() => void run('take', () => api.takeLease(spaceKey), 'Ora questo PC ha l’incarico.')}>
                {view.kind === 'handedOver' ? 'Riprendi l’incarico' : 'Prendi l’incarico'}
              </button>
            )}
          </div>
          {view.kind === 'other' && <p className="hint">Un altro PC si prende l’incarico solo 15 minuti dopo la scadenza, oppure quando quel PC lo passa dalle sue impostazioni.</p>}
        </>
      )}
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
      {done && <Notice tone="ok" live>{done}</Notice>}
      <Dialog
        title="Rilasciare l’incarico?"
        open={confirmRelease}
        onClose={() => setConfirmRelease(false)}
        actions={
          <>
            <button className="btn" onClick={() => setConfirmRelease(false)}>Annulla</button>
            <button className="btn btn-primary" disabled={busy !== null} onClick={() => void run('release', () => api.releaseLease(spaceKey), 'Incarico rilasciato: questo PC non invia più per lo spazio.')}>Rilascia l’incarico</button>
          </>
        }
      >
        <p>Questo PC smette di inviare e di leggere la posta di questo spazio. Un altro PC può prendere l’incarico subito; questo non lo riprenderà da solo.</p>
      </Dialog>
    </section>
  );
}

// ------------------------------------------------------------------------------------------ limits

const num = (v: string): number => (v.trim() === '' ? NaN : Number(v));

function Limits({ cfg, onSaved }: { cfg: SpaceConfig; onSaved: (c: SpaceConfig) => void }) {
  const l = cfg.limits;
  const [dailyCap, setDailyCap] = useState(String(l.dailyCap));
  const [hardCap, setHardCap] = useState(String(l.hardCap));
  const [delayMin, setDelayMin] = useState(String(l.delaySec[0]));
  const [delayMax, setDelayMax] = useState(String(l.delaySec[1]));
  const [windows, setWindows] = useState<[string, string][]>(l.windows.map(([a, b]) => [a, b]));
  const [followUps, setFollowUps] = useState(l.followUpDays.join(', '));
  const [warmup, setWarmup] = useState(l.warmup.join(', '));
  const [skipRole, setSkipRole] = useState(cfg.skipRoleAddresses);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => setSaved(false), [dailyCap, hardCap, delayMin, delayMax, windows, followUps, warmup, skipRole]);

  const list = (s: string): number[] => s.split(/[,\s]+/).filter(Boolean).map(Number);
  const problems: string[] = [];
  if (!(num(dailyCap) > 0)) problems.push('Il limite giornaliero deve essere un numero positivo.');
  if (!(num(hardCap) > 0 && num(hardCap) <= 40)) problems.push('Il tetto rigido è al massimo 40.');
  if (num(dailyCap) > num(hardCap)) problems.push('Il limite giornaliero non può superare il tetto rigido.');
  if (!(num(delayMin) >= 0 && num(delayMax) >= num(delayMin))) problems.push('La pausa minima non può superare quella massima.');
  if (windows.some(([a, b]) => !a || !b || a >= b)) problems.push('Ogni fascia deve iniziare prima di finire.');
  if (list(followUps).some((n) => !(n > 0)) || list(followUps).length === 0) problems.push('I giorni dei follow-up sono numeri positivi, separati da virgola.');
  if (list(warmup).some((n) => !(n > 0)) || list(warmup).length === 0) problems.push('Il piano di riscaldamento è una lista di numeri positivi.');

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const limits: Limits = {
        dailyCap: num(dailyCap), hardCap: num(hardCap), delaySec: [num(delayMin), num(delayMax)], windows,
        followUpDays: list(followUps), warmup: list(warmup),
      };
      onSaved(await api.saveConfig(cfg.spaceKey, { limits, skipRoleAddresses: skipRole }));
      setSaved(true);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel panel-pad stack" aria-labelledby="limits-title" onSubmit={(e) => { e.preventDefault(); if (problems.length === 0) void save(); }}>
      <h2 id="limits-title">Limiti di invio</h2>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="dailyCap">Email al giorno a regime</label>
          <input id="dailyCap" className="input" inputMode="numeric" value={dailyCap} onChange={(e) => setDailyCap(e.target.value)} />
          <span className="hint">Predefinito 20. Il riscaldamento sale per settimane fino a questo valore.</span>
        </div>
        <div className="field">
          <label htmlFor="hardCap">Tetto rigido al giorno</label>
          <input id="hardCap" className="input" inputMode="numeric" value={hardCap} onChange={(e) => setHardCap(e.target.value)} />
          <span className="hint">Mai oltre 40, qualunque cosa succeda.</span>
        </div>
        <div className="field">
          <label htmlFor="delayMin">Pausa tra due invii (secondi)</label>
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <input id="delayMin" aria-label="Pausa minima in secondi" className="input" inputMode="numeric" value={delayMin} onChange={(e) => setDelayMin(e.target.value)} />
            <span>–</span>
            <input aria-label="Pausa massima in secondi" className="input" inputMode="numeric" value={delayMax} onChange={(e) => setDelayMax(e.target.value)} />
          </div>
          <span className="hint">Casuale tra minimo e massimo. Predefinito 90–420.</span>
        </div>
        <div className="field">
          <label htmlFor="followUps">Giorni lavorativi dei follow-up</label>
          <input id="followUps" className="input" value={followUps} onChange={(e) => setFollowUps(e.target.value)} />
          <span className="hint">Dopo l’email precedente. Predefinito 4, 9.</span>
        </div>
        <div className="field">
          <label htmlFor="warmup">Riscaldamento (email al giorno per settimana)</label>
          <input id="warmup" className="input" value={warmup} onChange={(e) => setWarmup(e.target.value)} />
          <span className="hint">Predefinito 5, 8, 12, 16, 20.</span>
        </div>
      </div>
      <fieldset style={{ border: 0, padding: 0, margin: 0 }} className="stack-sm">
        <legend className="label" style={{ fontWeight: 600, fontSize: 'var(--text-sm)' }}>Fasce orarie (lunedì–venerdì, ora italiana)</legend>
        {windows.map(([a, b], i) => (
          <div className="row" key={i}>
            <input type="time" aria-label={`Inizio fascia ${i + 1}`} className="input" style={{ width: '8rem' }} value={a} onChange={(e) => setWindows(windows.map((w, j) => (j === i ? [e.target.value, w[1]] : w)))} />
            <span>–</span>
            <input type="time" aria-label={`Fine fascia ${i + 1}`} className="input" style={{ width: '8rem' }} value={b} onChange={(e) => setWindows(windows.map((w, j) => (j === i ? [w[0], e.target.value] : w)))} />
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setWindows(windows.filter((_, j) => j !== i))} disabled={windows.length === 1}>Togli</button>
          </div>
        ))}
        <div><button type="button" className="btn btn-sm" onClick={() => setWindows([...windows, ['09:00', '12:00']])}>Aggiungi una fascia</button></div>
      </fieldset>
      <label className="checkline">
        <input type="checkbox" checked={skipRole} onChange={(e) => setSkipRole(e.target.checked)} />
        <span>Salta gli indirizzi generici di ruolo (info@, noreply@…)</span>
      </label>
      {problems.length > 0 && <Notice tone="warn"><ul style={{ margin: 0, paddingLeft: '1.1rem' }}>{problems.map((p) => <li key={p}>{p}</li>)}</ul></Notice>}
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
      {saved && <Notice tone="ok" live>Limiti salvati.</Notice>}
      <div><button className="btn btn-primary" type="submit" disabled={busy || problems.length > 0}>Salva i limiti</button></div>
    </form>
  );
}

// ------------------------------------------------------------------------------------------ company

const FONT_LABELS: Record<EmailFont, string> = {
  arial: 'Arial',
  helvetica: 'Helvetica',
  verdana: 'Verdana',
  tahoma: 'Tahoma',
  trebuchet: 'Trebuchet MS',
  georgia: 'Georgia (con grazie)',
  times: 'Times New Roman (con grazie)',
  segoe: 'Segoe UI',
  calibri: 'Calibri',
};
const SIZES = [12, 13, 14, 15, 16, 17, 18, 19, 20];

function Company({ cfg, onSaved }: { cfg: SpaceConfig; onSaved: (c: SpaceConfig) => void }) {
  const [company, setCompany] = useState(cfg.company);
  const [offer, setOffer] = useState(cfg.offer);
  const [language, setLanguage] = useState(cfg.defaultLanguage);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const [signature, setSignature] = useState(cfg.signatureHtml ?? '');
  const savedStyle = cfg.emailStyle ?? DEFAULT_EMAIL_STYLE;
  const [style, setStyle] = useState<EmailStyle>(savedStyle);
  const [preview, setPreview] = useState<{ html: string; text: string } | null>(null);
  const [previewError, setPreviewError] = useState(false);
  const dirty =
    company !== cfg.company || offer !== cfg.offer || language !== cfg.defaultLanguage || signature !== (cfg.signatureHtml ?? '') ||
    style.font !== savedStyle.font || style.sizePx !== savedStyle.sizePx || style.color.toLowerCase() !== savedStyle.color.toLowerCase();
  const colorValid = /^#[0-9a-fA-F]{6}$/.test(style.color);

  // Debounced: the server builds the whole email, so what is shown is what will be sent.
  useEffect(() => {
    if (!colorValid) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .previewEmail(cfg.spaceKey, signature, style)
        .then((p) => { if (!cancelled) { setPreview(p); setPreviewError(false); } })
        .catch(() => { if (!cancelled) setPreviewError(true); });
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [signature, style, colorValid, cfg.spaceKey]);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      onSaved(await api.saveConfig(cfg.spaceKey, { company, offer, defaultLanguage: language, signatureHtml: signature, emailStyle: { ...style, color: style.color.toLowerCase() } }));
      setSaved(true);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel panel-pad stack" aria-labelledby="company-title" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <h2 id="company-title">Azienda e offerta</h2>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="company">Azienda mittente</label>
          <input id="company" className="input" value={company} onChange={(e) => { setCompany(e.target.value); setSaved(false); }} />
        </div>
        <div className="field">
          <label htmlFor="deflang">Lingua predefinita</label>
          <input id="deflang" className="input" maxLength={2} value={language} onChange={(e) => { setLanguage(e.target.value.toLowerCase()); setSaved(false); }} />
          <span className="hint">{/^[a-z]{2}$/.test(language) ? languageName(language) : 'Due lettere, per esempio it o en.'}</span>
        </div>
        <div className="field">
          <span className="label">Casella mittente</span>
          <span className="mono" style={{ paddingTop: 6 }}>{cfg.mailbox}</span>
        </div>
      </div>
      <div className="field">
        <label htmlFor="offer">Descrizione dell’offerta e del tono</label>
        <textarea id="offer" value={offer} onChange={(e) => { setOffer(e.target.value); setSaved(false); }} />
        <span className="hint">Serve all’IA per scrivere template e risposte.</span>
      </div>
      <div className="stack" role="group" aria-labelledby="signature-title">
        <h3 id="signature-title">Aspetto delle email</h3>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="email-font">Carattere</label>
            <select id="email-font" value={style.font} onChange={(e) => { setStyle({ ...style, font: e.target.value as EmailFont }); setSaved(false); }}>
              {EMAIL_FONTS.map((f) => <option key={f} value={f}>{FONT_LABELS[f]}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="email-size">Dimensione</label>
            <select id="email-size" value={style.sizePx} onChange={(e) => { setStyle({ ...style, sizePx: Number(e.target.value) }); setSaved(false); }}>
              {SIZES.map((n) => <option key={n} value={n}>{n} px</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="email-color">Colore del testo</label>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                type="color"
                aria-label="Scegli il colore del testo"
                value={colorValid ? style.color.toLowerCase() : '#222222'}
                onChange={(e) => { setStyle({ ...style, color: e.target.value }); setSaved(false); }}
              />
              <input
                id="email-color"
                className="input mono"
                maxLength={7}
                spellCheck={false}
                value={style.color}
                aria-invalid={!colorValid}
                onChange={(e) => { setStyle({ ...style, color: e.target.value }); setSaved(false); }}
              />
            </div>
            <span className="hint">{colorValid ? 'Vale per tutto il testo delle email, firma compresa se non ha colori propri.' : 'Esadecimale di sei cifre, per esempio #222222.'}</span>
          </div>
        </div>
        <div className="field">
          <label htmlFor="signature-html">Codice HTML della firma</label>
          <textarea
            id="signature-html"
            className="mono"
            rows={8}
            spellCheck={false}
            value={signature}
            maxLength={10000}
            onChange={(e) => { setSignature(e.target.value); setSaved(false); }}
          />
          <span className="hint">
            Lascia vuoto per usare la firma semplice (nome del mittente e azienda). Le immagini devono essere online a un
            indirizzo https: quelle incorporate sono bloccate da molti programmi di posta. Sono ammessi grassetto, link,
            colori, tabelle e immagini; script e moduli vengono rimossi.
          </span>
        </div>
        {previewError && <Notice tone="warn">Anteprima non disponibile.</Notice>}
        {preview && (
          <div className="stack">
            <span className="label">Anteprima dell’email</span>
            <iframe
              title="Anteprima dell’email"
              sandbox=""
              srcDoc={preview.html}
              style={{ width: '100%', height: 360, border: '1px solid var(--line, #ddd)', background: '#fff', borderRadius: 6 }}
            />
            <span className="label">Versione in testo semplice</span>
            <pre className="mono" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{preview.text}</pre>
          </div>
        )}
      </div>
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
      {saved && <Notice tone="ok" live>Salvato.</Notice>}
      <div><button className="btn btn-primary" type="submit" disabled={busy || !dirty || company.trim() === '' || !/^[a-z]{2}$/.test(language) || !colorValid}>Salva</button></div>
    </form>
  );
}

// ------------------------------------------------------------------------------------------ leads to contact

function ContactFilter({ cfg, onSaved }: { cfg: SpaceConfig; onSaved: (c: SpaceConfig) => void }) {
  const current = cfg.contactJql ?? '';
  const [jql, setJql] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      onSaved(await api.saveConfig(cfg.spaceKey, { contactJql: jql.trim() }));
      setSaved(true);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel panel-pad stack" aria-labelledby="contact-title" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <h2 id="contact-title">Lead da contattare</h2>
      <div className="field">
        <label htmlFor="contactJql">Filtro JQL dei lead da contattare</label>
        <input id="contactJql" className="input mono" maxLength={2000} placeholder="labels = da-contattare" value={jql} onChange={(e) => { setJql(e.target.value); setSaved(false); }} />
        <span className="hint">
          Facoltativo. Le issue senza «Outreach stato» vengono contattate solo se corrispondono a questo filtro. Se è vuoto,
          si contattano solo le issue con «Outreach stato» impostato a «da contattare» (anche con la modifica in blocco di Jira).
        </span>
      </div>
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
      {saved && <Notice tone="ok" live>Filtro salvato.</Notice>}
      <div><button className="btn btn-primary" type="submit" disabled={busy || jql.trim() === current}>Salva il filtro</button></div>
    </form>
  );
}

// ------------------------------------------------------------------------------------------ this PC

function ThisPc({ settings, onChanged }: { settings: Awaited<ReturnType<typeof api.settings>>; onChanged: () => void }) {
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function setAi(provider: 'claude' | 'codex') {
    setBusy(true);
    setError(null);
    try {
      await api.setAi(provider);
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel panel-pad stack" aria-labelledby="pc-title">
      <h2 id="pc-title">Questo PC</h2>
      <p className="muted">Valgono per tutti gli spazi di questo PC e non sono condivise con gli altri.</p>
      <dl className="kv">
        <dt>Nome del PC</dt>
        <dd>{settings.machine.name}</dd>
        <dt>Jira</dt>
        <dd>{settings.jira ? `${settings.jira.baseUrl} · ${settings.jira.email}${settings.jira.credentialsStored ? '' : ' · token mancante'}` : 'Non configurato'}</dd>
        <dt>Caselle</dt>
        <dd>{settings.mailboxes.length === 0 ? 'Nessuna' : settings.mailboxes.map((m) => m.address).join(', ')}</dd>
      </dl>
      <fieldset style={{ border: 0, padding: 0, margin: 0 }} className="stack-sm">
        <legend className="label" style={{ fontWeight: 600, fontSize: 'var(--text-sm)' }}>Strumento di IA</legend>
        <div className="row">
          {(['claude', 'codex'] as const).map((p) => (
            <label className="checkline" key={p}>
              <input type="radio" name="ai" checked={settings.ai.provider === p} disabled={busy} onChange={() => void setAi(p)} />
              <span>{p === 'claude' ? 'Claude Code' : 'Codex'}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
    </section>
  );
}

// ------------------------------------------------------------------------------------------ updates

/** Plain-language state of the automatic update, from the status file the launcher writes. */
export function updateState(v: VersionView): { label: string; tone: 'ok' | 'warn' | 'bad' | 'info'; detail?: string } {
  const st = v.status;
  if (!v.launcher || !st) return { label: 'Aggiornamenti non gestiti', tone: 'info' };
  if (st.state === 'checking') return { label: 'Controllo in corso', tone: 'info' };
  if (st.state === 'downloading') return { label: `Scarico la versione ${st.latest ?? ''}`.trim(), tone: 'info' };
  if (st.state === 'installing') return { label: 'Installazione in corso', tone: 'info', detail: 'L’app si riavvia da sola alla fine.' };
  if (st.state === 'error') return { label: 'Errore nell’aggiornamento', tone: 'bad', detail: st.error ?? undefined };
  if (st.latest && st.latest !== st.current) {
    if (st.rejected.includes(st.latest)) {
      return { label: `La versione ${st.latest} non è partita`, tone: 'warn', detail: 'Siamo tornati alla versione precedente. Non la riproviamo finché non esce una versione più nuova.' };
    }
    return { label: `Nuova versione ${st.latest} disponibile`, tone: 'warn', detail: view_autoOff(v) };
  }
  return { label: 'Aggiornata', tone: 'ok' };
}

const view_autoOff = (v: VersionView): string | undefined => (v.autoUpdate ? undefined : 'Gli aggiornamenti automatici sono spenti: accendili per installarla.');

function Updates({ view, onChanged }: { view: VersionView; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [checked, setChecked] = useState(false);
  const state = updateState(view);
  const st = view.status;
  const working = st?.state === 'checking' || st?.state === 'downloading' || st?.state === 'installing';

  async function run(fn: () => Promise<unknown>, afterCheck = false) {
    setBusy(true);
    setError(null);
    setChecked(false);
    try {
      await fn();
      if (afterCheck) setChecked(true);
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel panel-pad stack" aria-labelledby="updates-title">
      <h2 id="updates-title">Aggiornamenti</h2>
      <dl className="kv">
        <dt>Versione in uso</dt>
        <dd>{view.version}</dd>
        <dt>Stato</dt>
        <dd data-testid="update-state">
          <Chip tone={state.tone}>{state.label}</Chip>
          {state.detail && <span className="hint" style={{ display: 'block' }}>{state.detail}</span>}
        </dd>
        <dt>Ultimo controllo</dt>
        <dd>{st?.checkedAt ? fmtDateTime(st.checkedAt) : 'Mai'}</dd>
      </dl>
      <label className="switch">
        <input
          type="checkbox"
          role="switch"
          checked={view.autoUpdate}
          disabled={busy}
          aria-label="Aggiornamenti automatici"
          onChange={() => void run(() => api.setAutoUpdate(!view.autoUpdate))}
        />
        <span>
          <strong>Aggiornamenti automatici</strong>
          <span className="hint" style={{ display: 'block' }}>
            {view.autoUpdate ? 'Le nuove versioni si installano da sole, senza interrompere un invio.' : 'Le nuove versioni non si installano finché non lo riaccendi.'}
          </span>
        </span>
      </label>
      <div className="row">
        <button className="btn" disabled={busy || !view.launcher || working} onClick={() => void run(() => api.checkUpdates(), true)}>Controlla ora</button>
        {!view.launcher && <span className="hint">Disponibile solo avviando l’app con start.cmd (non con npm start).</span>}
      </div>
      {checked && <Notice tone="ok" live>Controllo richiesto.</Notice>}
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
    </section>
  );
}
