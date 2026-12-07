import { useEffect, useMemo } from 'react';
import { api, type LocalSettingsView } from './api';
import { Loaded } from './components/Loaded';
import { Notice } from './components/Notice';
import { SpacesContext } from './components/spaces';
import { Link, navigate, path, useRoute } from './router';
import { SECTIONS, SpaceLayout, asFilter, type SectionId } from './routes/SpaceLayout';
import { Setup } from './routes/Setup';
import { useAsync } from './useAsync';

export function App() {
  const route = useRoute();
  // Read again when the wizard moves on, so a freshly saved Jira connection is noticed.
  const settings = useAsync(() => api.settings(), [route.parts[0], route.query.get('passo')]);
  const health = useAsync(() => fetch('/api/health').then((r) => r.json() as Promise<{ mock?: boolean }>), []);
  if (settings.data === undefined) {
    return <div className="page"><Loaded state={settings} what="l’app">{() => null}</Loaded></div>;
  }
  return <Shell settings={settings.data} mock={health.data?.mock === true} />;
}

function Shell({ settings, mock }: { settings: LocalSettingsView; mock: boolean }) {
  const route = useRoute();
  const jiraOk = settings.jira?.credentialsStored === true;
  const spaces = useAsync(() => (jiraOk ? api.spaces() : Promise.resolve([])), [jiraOk]);

  const ctx = useMemo(() => ({ spaces: spaces.data ?? [], reload: spaces.reload }), [spaces.data, spaces.reload]);
  const [head, key, section, issueKey] = route.parts;

  // The first page: the first prepared space, or the setup wizard when nothing is ready yet.
  const firstConfigured = ctx.spaces.find((s) => s.configured);
  const home = head === undefined;
  useEffect(() => {
    if (!home || spaces.data === undefined) return;
    if (jiraOk && firstConfigured) navigate(path(['spazi', firstConfigured.key, 'conversazioni']), true);
    else navigate(path(['configurazione'], { passo: jiraOk ? '4' : '1' }), true);
  }, [home, jiraOk, firstConfigured?.key, spaces.data]);

  return (
    <SpacesContext.Provider value={ctx}>
      <a className="skip-link" href="#main">Vai al contenuto</a>
      {mock && (
        <div className="mock-ribbon" role="note">MODALITÀ MOCK: dati finti. Nessuna email parte, nessun Jira reale, archivio temporaneo.</div>
      )}
      <header className="appbar">
        <Link to="/" className="brand"><span className="brand-mark" aria-hidden="true">LO</span>Lead Outreach</Link>
        <nav className="space-tabs" aria-label="Spazi">
          {ctx.spaces.filter((s) => s.configured).map((s) => (
            <Link key={s.key} to={path(['spazi', s.key, 'conversazioni'])} className="space-tab" aria-current={head === 'spazi' && key === s.key ? 'page' : undefined}>
              {s.name}
              {s.paused && <span className="sr-only">(in pausa)</span>}
            </Link>
          ))}
        </nav>
        <div className="appbar-right">
          <Link to="/configurazione" className="plain">Configurazione</Link>
        </div>
      </header>
      <main id="main" tabIndex={-1}>
        {head === 'configurazione' ? (
          <Setup step={Number(route.query.get('passo')) || 1} />
        ) : head === 'spazi' && key ? (
          jiraOk ? (
            spaces.data === undefined ? (
              <div className="page"><Loaded state={spaces} what="gli spazi">{() => null}</Loaded></div>
            ) : (
              <SpaceLayout
                spaceKey={key}
                section={(SECTIONS.find((s) => s.id === section)?.id ?? 'conversazioni') as SectionId}
                issueKey={issueKey}
                filter={asFilter(route.query.get('filtro'))}
              />
            )
          ) : (
            <div className="page"><Notice tone="warn" title="Jira non è collegato">Completa la <Link to="/configurazione">configurazione</Link> per iniziare.</Notice></div>
          )
        ) : (
          <div className="page"><p className="muted">Caricamento…</p></div>
        )}
      </main>
    </SpacesContext.Provider>
  );
}
