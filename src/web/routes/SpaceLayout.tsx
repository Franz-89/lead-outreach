import { api, type ConversationFilter } from '../api';
import { Chip, Count } from '../components/Badges';
import { leaseView } from '../components/lease';
import { Notice } from '../components/Notice';
import { useSpaces } from '../components/spaces';
import { Link, path } from '../router';
import { useAsync } from '../useAsync';
import { Conversations } from './Conversations';
import { Health } from './Health';
import { Leads } from './Leads';
import { Queue } from './Queue';
import { Settings } from './Settings';
import { Templates } from './Templates';

export const SECTIONS = [
  { id: 'conversazioni', label: 'Conversazioni' },
  { id: 'lead', label: 'Lead' },
  { id: 'coda', label: 'Coda di invio' },
  { id: 'template', label: 'Template' },
  { id: 'salute', label: 'Salute casella' },
  { id: 'impostazioni', label: 'Impostazioni' },
] as const;
export type SectionId = (typeof SECTIONS)[number]['id'];

const FILTER_IDS: ConversationFilter[] = ['da_approvare', 'richiede_attenzione', 'conclusa', 'in_corso', 'senza_risposta'];
export const asFilter = (v: string | null): ConversationFilter | undefined => FILTER_IDS.find((f) => f === v);

interface Props {
  spaceKey: string;
  section: SectionId;
  issueKey?: string;
  filter?: ConversationFilter;
}

/** One Jira space: its header (who sends, paused, automatic mode), the tabs with their badges, and the page of the tab. */
export function SpaceLayout({ spaceKey, section, issueKey, filter }: Props) {
  const { spaces, reload } = useSpaces();
  const space = spaces.find((s) => s.key === spaceKey);
  const badges = useAsync(() => api.badges(spaceKey), [spaceKey, section]);
  const mailboxes = useAsync(() => api.mailboxes(), [spaceKey]);

  if (!space) {
    return (
      <div className="page">
        <Notice tone="warn" title="Spazio non trovato">
          Lo spazio {spaceKey} non esiste in Jira o non è accessibile con le credenziali attuali. <Link to="/">Torna all’inizio</Link>.
        </Notice>
      </div>
    );
  }
  if (!space.configured) {
    return (
      <div className="page page-narrow stack">
        <h1>{space.name}</h1>
        <Notice tone="info" title="Questo spazio non è ancora preparato">
          Servono azienda, casella mittente e mappatura dei campi. <Link to="/configurazione?passo=4">Prepara lo spazio</Link>.
        </Notice>
      </div>
    );
  }

  const b = badges.data;
  const lease = leaseView(space);
  const own = mailboxes.data?.find((m) => m.address.toLowerCase() === space.mailbox?.toLowerCase());
  const refresh = () => {
    badges.reload();
    reload();
  };

  return (
    <div className="page">
      <header className="space-head">
        <div>
          <h1>{space.name}</h1>
          <p className="muted small">
            {space.company} · casella <span className="mono">{space.mailbox}</span> · chiave <span className="mono">{space.key}</span>
          </p>
        </div>
        <div className="meta" aria-label="Stato dello spazio">
          <Chip tone={lease.tone}>{lease.kind === 'this' ? 'Invia questo PC' : lease.kind === 'other' ? `Invia ${space.leaseHolder?.machineName}` : lease.kind === 'handedOver' ? 'Incarico passato' : 'Nessuno invia'}</Chip>
          {space.paused && <Chip tone="warn">In pausa</Chip>}
          <Chip tone={space.autoMode ? 'info' : undefined} plain={!space.autoMode}>{space.autoMode ? 'Modalità automatica' : 'Approvazione manuale'}</Chip>
        </div>
      </header>

      <nav className="subnav" aria-label={`Sezioni di ${space.name}`}>
        {SECTIONS.map((s) => (
          <Link key={s.id} to={path(['spazi', spaceKey, s.id])} aria-current={s.id === section ? 'page' : undefined}>
            {s.label}
            {s.id === 'conversazioni' && b && (
              <>
                <Count n={b.daApprovare} label="bozze da approvare" />
                <Count n={b.richiedeAttenzione} tone="bad" label="conversazioni che richiedono attenzione" />
                <Count n={b.concluseNuove} tone="quiet" label="nuove conclusioni" />
              </>
            )}
            {s.id === 'coda' && space.paused && <Chip tone="warn" plain>In pausa</Chip>}
            {s.id === 'salute' && own && own.light !== 'green' && <Count n={1} tone="bad" label={own.light === 'red' ? 'problema grave sulla casella' : 'avviso sulla casella'} />}
          </Link>
        ))}
      </nav>

      {b && section === 'conversazioni' && (b.daApprovare > 0 || b.richiedeAttenzione > 0 || b.concluseNuove > 0) && !issueKey && (
        <p className="muted small" style={{ marginBottom: 'var(--s-4)' }}>
          Da fare: {b.daApprovare} da approvare, {b.richiedeAttenzione} che richiedono attenzione, {b.concluseNuove} conclusioni mai aperte.
        </p>
      )}

      {section === 'conversazioni' && <Conversations spaceKey={spaceKey} filter={filter} issueKey={issueKey} onChanged={refresh} />}
      {section === 'lead' && <Leads spaceKey={spaceKey} />}
      {section === 'coda' && <Queue spaceKey={spaceKey} />}
      {section === 'template' && <Templates spaceKey={spaceKey} />}
      {section === 'salute' && <Health spaceKey={spaceKey} />}
      {section === 'impostazioni' && <Settings spaceKey={spaceKey} />}
    </div>
  );
}
