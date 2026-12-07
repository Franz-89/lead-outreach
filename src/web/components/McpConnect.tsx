import { useState } from 'react';
import { api, type McpView } from '../api';
import { errorText } from '../format';
import { useAsync } from '../useAsync';
import { Dialog } from './Dialog';
import { Loaded } from './Loaded';
import { Notice } from './Notice';

const MASK = '••••••••••••••••••••';

interface Snippet {
  id: string;
  title: string;
  hint: string;
  /** The text to copy; `{token}` is replaced by the real token, or by dots on screen. */
  text: string;
}

function snippets(url: string): Snippet[] {
  return [
    {
      id: 'claude-code',
      title: 'Claude Code',
      hint: 'Esegui questo comando nel terminale.',
      text: `claude mcp add --transport http lead-outreach ${url} --header "Authorization: Bearer {token}"`,
    },
    {
      id: 'codex',
      title: 'Codex',
      hint: 'Aggiungi questo blocco a ~/.codex/config.toml e imposta la variabile d’ambiente LEAD_OUTREACH_MCP_TOKEN con il token.',
      text: `[mcp_servers.lead-outreach]\nurl = "${url}"\nbearer_token_env_var = "LEAD_OUTREACH_MCP_TOKEN"\n\n# variabile d’ambiente (PowerShell):\n# $env:LEAD_OUTREACH_MCP_TOKEN = "{token}"`,
    },
    {
      id: 'claude-desktop',
      title: 'Claude Desktop',
      hint: 'Aggiungi questo blocco a claude_desktop_config.json e sostituisci il percorso con quello della cartella del progetto (dopo «npm run build»).',
      text: JSON.stringify(
        { mcpServers: { 'lead-outreach': { command: 'node', args: ['<cartella del progetto>/dist/server/mcp/bridge.js'], env: { LEAD_OUTREACH_MCP_URL: url, LEAD_OUTREACH_MCP_TOKEN: '{token}' } } } },
        null,
        2,
      ),
    },
  ];
}

/** Settings of this PC: how a desktop AI connects to the app's MCP endpoint (spec 13-bis). */
export function McpConnect() {
  const state = useAsync(() => api.mcp(), []);
  return (
    <section className="panel panel-pad stack" aria-labelledby="mcp-title">
      <h2 id="mcp-title">Collegamento a un’IA desktop</h2>
      <p className="muted">
        Claude Desktop, Claude Code e Codex possono leggere le conversazioni e fare alcune azioni tramite MCP. Funziona solo da questo PC e con il token qui sotto.
        L’approvazione delle bozze è spenta in ogni spazio finché non la consenti dalle sue impostazioni.
      </p>
      <Loaded state={state} what="il collegamento MCP">
        {(mcp) => <Details mcp={mcp} onChanged={(next) => state.set(next)} />}
      </Loaded>
    </section>
  );
}

function Details({ mcp, onChanged }: { mcp: McpView; onChanged: (m: McpView) => void }) {
  const [shown, setShown] = useState(false);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [copied, setCopied] = useState<string | null>(null);

  async function regenerate() {
    setBusy(true);
    setError(null);
    try {
      onChanged(await api.regenerateMcp());
      setShown(false);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  async function copy(snippet: Snippet) {
    try {
      await navigator.clipboard.writeText(snippet.text.replaceAll('{token}', mcp.token));
      setCopied(snippet.id);
    } catch {
      setError(new Error('Impossibile copiare: seleziona il testo e copialo a mano.'));
    }
  }

  return (
    <>
      <dl className="kv">
        <dt>Indirizzo</dt>
        <dd className="mono">{mcp.url}</dd>
        <dt>Token</dt>
        <dd className="mono" style={{ overflowWrap: 'anywhere' }}>{shown ? mcp.token : MASK}</dd>
      </dl>
      <div className="row">
        <button className="btn btn-sm" onClick={() => setShown((v) => !v)}>{shown ? 'Nascondi il token' : 'Mostra il token'}</button>
        <button className="btn btn-sm" disabled={busy} onClick={() => setAsking(true)}>Rigenera</button>
      </div>
      {snippets(mcp.url).map((s) => (
        <div className="stack-sm" key={s.id}>
          <div className="row-between">
            <h3 style={{ margin: 0 }}>{s.title}</h3>
            <button className="btn btn-sm" onClick={() => void copy(s)}>{copied === s.id ? 'Copiato' : 'Copia'}</button>
          </div>
          <p className="hint">{s.hint}</p>
          <pre className="msg-body mono" style={{ margin: 0 }} aria-label={`Configurazione per ${s.title}`}>{s.text.replaceAll('{token}', shown ? mcp.token : MASK)}</pre>
        </div>
      ))}
      {error != null && <Notice tone="bad">{errorText(error)}</Notice>}
      <Dialog
        title="Rigenerare il token?"
        open={asking}
        onClose={() => setAsking(false)}
        actions={
          <>
            <button className="btn" onClick={() => setAsking(false)}>Annulla</button>
            <button className="btn btn-primary" disabled={busy} onClick={() => void regenerate()}>Rigenera</button>
          </>
        }
      >
        <p>Il token attuale smette subito di funzionare: dovrai configurare di nuovo ogni IA collegata con il nuovo token.</p>
      </Dialog>
    </>
  );
}
