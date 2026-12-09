import { randomBytes } from 'node:crypto';
import type { SettingsStore } from '../api/deps.js';
import type { Machine } from '../config/machine.js';
import type { MemorySecretStore } from '../config/secrets.js';
import { saveDraft } from '../conversations/drafts.js';
import type { Db } from '../db/index.js';
import { healthChecks, jobs, queue, uiSeen } from '../db/schema.js';
import { logActivity } from '../jira/activity.js';
import type { JiraClient } from '../jira/client.js';
import { syncLeads } from '../jira/leads.js';
import { findConfigIssue, readSpaceConfig, writeSpaceConfig } from '../jira/space-config.js';
import { LeaseManager } from '../scheduler/lease.js';
import { newTemplateId } from '../templates/model.js';
import { TemplateStore } from '../templates/store.js';
import { spaceConfigSchema, type SpaceConfig, type Template, type TemplateKind } from '../../shared/schemas.js';
import type { MockJira } from './jira-fetch.js';

export interface MockWorld {
  client: JiraClient;
  jira: MockJira;
  db: Db;
  machine: Machine;
  settings: SettingsStore;
  secrets: MemorySecretStore;
}

const FIELD_IDS = {
  email: 'customfield_10001',
  firstName: 'customfield_10002',
  lastName: 'customfield_10003',
  company: 'customfield_10004',
  language: 'customfield_10005',
  country: 'customfield_10006',
  source: 'customfield_10007',
  outreachStatus: 'customfield_10010',
  nextSendAt: 'customfield_10011',
  threadIds: 'customfield_10012',
  draftState: 'customfield_10013',
};
const T = 'com.atlassian.jira.plugin.system.customfieldtypes';
const FIELD_DEFS: [string, string, string][] = [
  [FIELD_IDS.email, 'Email contatto', `${T}:textfield`],
  [FIELD_IDS.firstName, 'Nome', `${T}:textfield`],
  [FIELD_IDS.lastName, 'Cognome', `${T}:textfield`],
  [FIELD_IDS.company, 'Azienda', `${T}:textfield`],
  [FIELD_IDS.country, 'Paese', `${T}:textfield`],
  [FIELD_IDS.outreachStatus, 'Outreach stato', `${T}:select`],
  [FIELD_IDS.nextSendAt, 'Outreach prossimo invio', `${T}:datetime`],
  [FIELD_IDS.language, 'Outreach lingua', `${T}:textfield`],
  [FIELD_IDS.source, 'Outreach provenienza', `${T}:textfield`],
  [FIELD_IDS.threadIds, 'Outreach thread', `${T}:textarea`],
  [FIELD_IDS.draftState, 'Outreach stato bozza', `${T}:textfield`],
];

const DAY = 24 * 3600 * 1000;
const now = Date.now();
/** A moment `days` days ago at `hour:min` local time (the week-day does not matter for the demo). */
function ago(days: number, hour = 10, min = 0): string {
  const d = new Date(now - days * DAY);
  d.setHours(hour, min, 0, 0);
  return d.toISOString();
}
/** A moment `days` days ahead at `hour:min` local time. */
function ahead(days: number, hour = 10, min = 0): string {
  return ago(-days, hour, min);
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const outId = (domain: string): string => {
  let r = '';
  for (const b of randomBytes(26)) r += B32[b % 32];
  return `<lo.${r}@${domain}>`;
};

interface Msg {
  dir: 'out' | 'in';
  at: string;
  subject: string;
  body: string;
  note?: string;
  /** Explicit id (defaults to a generated one; 'n/a' for an event that is not an email). */
  id?: string;
}
interface Lead {
  first?: string;
  last?: string;
  company: string;
  email: string;
  language?: string;
  country?: string;
  source?: string;
  status: string;
  nextSendAt?: string;
  thread?: Msg[];
  draft?: { subject: string; body: string; approved?: boolean; language?: string; createdAt: string };
  seen?: boolean;
}

interface SpaceSpec {
  key: string;
  name: string;
  config: Omit<SpaceConfig, 'fieldMap' | 'limits' | 'allowExternalApproval' | 'paused' | 'mailboxPaused' | 'contactJql' | 'signatureHtml' | 'emailStyle'> & {
    limits?: Record<string, unknown>;
    paused?: boolean;
  };
  domain: string;
  leads: Lead[];
}

const sign = (who: string, company: string) => `${who}\n${company}`;

const first = (company: string, lead: string, d: number, who: string, firm: string): Msg => ({
  dir: 'out',
  at: ago(d, 10, 14),
  subject: `Una domanda per ${lead}`,
  body: `Buongiorno,\n\nmi presento: lavoro con ${firm} e scrivo per capire se la vostra attività ha bisogno di una fornitura più semplice e puntuale. Abbiamo un listino stabile, consegne in pochi giorni e un solo referente.\n\nLe andrebbe di dirmi se è la persona giusta?\n\n${sign(who, company)}`,
});
const follow = (company: string, lead: string, d: number, who: string, n: 1 | 2): Msg => ({
  dir: 'out',
  at: ago(d, 15, 2),
  subject: `Re: Una domanda per ${lead}`,
  body:
    n === 1
      ? `Buongiorno,\n\nriprendo la mia email di qualche giorno fa. Se non è il momento mi basta un cenno e non la disturbo oltre.\n\n${sign(who, company)}`
      : `Buongiorno,\n\nè l'ultimo messaggio da parte mia. Se in futuro avrete bisogno di una fornitura, sapete dove trovarci.\n\n${sign(who, company)}`,
});
const reply = (d: number, from: string, body: string, subject = 'Re: Una domanda'): Msg => ({ dir: 'in', at: ago(d, 11, 40), subject, body });

const HCASA_LEADS: Lead[] = [
  {
    first: 'Marco', last: 'Bianchi', company: 'Arredamenti Bianchi', email: 'marco.bianchi@arredibianchi.example', language: 'it', country: 'IT', source: 'Fiera Milano 2026', status: 'da approvare',
    thread: [first('Hermes Casa', 'Arredamenti Bianchi', 6, 'Tommaso', 'Hermes Casa'), reply(2, 'Marco Bianchi', 'Buongiorno Tommaso, la vostra proposta ci interessa. Potete mandarci il listino con i tempi di consegna per la zona di Bergamo? Grazie, Marco Bianchi')],
    draft: { subject: 'Re: Una domanda per Arredamenti Bianchi', body: 'Buongiorno Marco,\n\ngrazie per la risposta. Le invio il listino aggiornato in giornata; per Bergamo la consegna richiede in media tre giorni lavorativi.\n\nSe preferisce, possiamo sentirci cinque minuti per capire quali linee le interessano di più.\n\nTommaso\nHermes Casa', createdAt: ago(2, 12, 5) },
  },
  {
    first: 'Giulia', last: 'Ferrari', company: 'Casa & Design Ferrari', email: 'giulia@casaedesignferrari.example', language: 'it', country: 'IT', source: 'Elenco camera di commercio', status: 'da approvare',
    thread: [first('Hermes Casa', 'Casa & Design Ferrari', 11, 'Tommaso', 'Hermes Casa'), follow('Hermes Casa', 'Casa & Design Ferrari', 7, 'Tommaso', 1), reply(1, 'Giulia Ferrari', 'Buongiorno, al momento non abbiamo necessità. Riprovate a marzo quando rinnoviamo il magazzino.', 'Re: Una domanda per Casa & Design Ferrari')],
    draft: { subject: 'Re: Una domanda per Casa & Design Ferrari', body: 'Buongiorno Giulia,\n\ncapisco, nessun problema. La ricontatterò a inizio marzo, prima che rinnovi il magazzino.\n\nIntanto buon lavoro.\n\nTommaso\nHermes Casa', createdAt: ago(1, 12, 20) },
  },
  {
    first: 'Peter', last: 'Collins', company: 'Collins Home Interiors', email: 'peter@collinshome.example', language: 'en', country: 'GB', source: 'Fiera Milano 2026', status: 'da approvare',
    thread: [
      { dir: 'out', at: ago(5, 10, 31), subject: 'A quick question for Collins Home Interiors', body: 'Good morning,\n\nI work with Hermes Casa and I am writing to see whether your shops could use a simpler, more punctual supply of home goods. We offer a stable price list and one contact person.\n\nWould you tell me if you are the right person?\n\nTommaso\nHermes Casa' },
      { dir: 'in', at: ago(1, 9, 12), subject: 'Re: A quick question for Collins Home Interiors', body: 'Hello Tommaso, yes please send the catalogue and your minimum order. Also: do you ship to the UK after Brexit?\n\nPeter' },
    ],
    draft: { subject: 'Re: A quick question for Collins Home Interiors', body: 'Hello Peter,\n\nthank you for your reply. I will send the catalogue today. The minimum order is one pallet and we do ship to the UK, with the customs paperwork handled by our carrier.\n\nBest regards\nTommaso\nHermes Casa', language: 'en', approved: true, createdAt: ago(1, 9, 40) },
  },
  {
    first: 'Paolo', last: 'Greco', company: 'Greco Arredi', email: 'p.greco@grecoarredi.example', language: 'it', country: 'IT', source: 'Elenco camera di commercio', status: 'richiede attenzione',
    thread: [
      { dir: 'out', at: ago(3, 10, 48), subject: 'Una domanda per Greco Arredi', body: 'Invio non confermato: l’app si è chiusa durante l’invio. Controllare la cartella Inviati della casella prima di riprovare.', id: 'n/a', note: 'Invio non confermato: l’app si è chiusa durante l’invio. Controllare la cartella Inviati della casella prima di riprovare.' },
    ],
  },
  {
    first: 'Elena', last: 'Rinaldi', company: 'Rinaldi Casa', email: 'elena.rinaldi@rinaldicasa.example', language: 'it', country: 'IT', source: 'Passaparola', status: 'in conversazione',
    thread: [
      first('Hermes Casa', 'Rinaldi Casa', 14, 'Tommaso', 'Hermes Casa'),
      reply(12, 'Elena Rinaldi', 'Buongiorno, siamo interessati ai set di stoviglie. Che sconti fate sopra i 500 pezzi?', 'Re: Una domanda per Rinaldi Casa'),
      { dir: 'out', at: ago(11, 9, 20), subject: 'Re: Una domanda per Rinaldi Casa', body: 'Buongiorno Elena,\n\nsopra i 500 pezzi il listino prevede una fascia dedicata. Le preparo un preventivo con tre combinazioni.\n\nTommaso\nHermes Casa' },
      reply(4, 'Elena Rinaldi', 'Grazie, attendo il preventivo. Se possibile con consegna a gennaio.', 'Re: Una domanda per Rinaldi Casa'),
    ],
  },
  { first: 'Davide', last: 'Conti', company: 'Conti Mobili', email: 'davide@contimobili.example', language: 'it', country: 'IT', source: 'Elenco camera di commercio', status: 'primo contatto inviato', thread: [first('Hermes Casa', 'Conti Mobili', 2, 'Tommaso', 'Hermes Casa')] },
  { first: 'Sara', last: 'Moretti', company: 'Moretti Interni', email: 'sara.moretti@morettiinterni.example', language: 'it', country: 'IT', source: 'Fiera Milano 2026', status: 'follow-up 1', nextSendAt: ahead(3, 10, 0), thread: [first('Hermes Casa', 'Moretti Interni', 6, 'Tommaso', 'Hermes Casa'), follow('Hermes Casa', 'Moretti Interni', 2, 'Tommaso', 1)] },
  { first: 'Luca', last: 'Gallo', company: 'Gallo Arredamenti', email: 'luca@galloarredamenti.example', language: 'it', country: 'IT', source: 'Elenco camera di commercio', status: 'follow-up 2', thread: [first('Hermes Casa', 'Gallo Arredamenti', 14, 'Tommaso', 'Hermes Casa'), follow('Hermes Casa', 'Gallo Arredamenti', 10, 'Tommaso', 1), follow('Hermes Casa', 'Gallo Arredamenti', 3, 'Tommaso', 2)] },
  { first: 'Anna', last: 'Fontana', company: 'Fontana Home', email: 'anna.fontana@fontanahome.example', language: 'it', country: 'IT', source: 'Passaparola', status: 'nessuna risposta', thread: [first('Hermes Casa', 'Fontana Home', 25, 'Tommaso', 'Hermes Casa'), follow('Hermes Casa', 'Fontana Home', 21, 'Tommaso', 1), follow('Hermes Casa', 'Fontana Home', 15, 'Tommaso', 2)] },
  {
    first: 'Roberto', last: 'Esposito', company: 'Esposito Casa', email: 'roberto@espositocasa.example', language: 'it', country: 'IT', source: 'Fiera Milano 2026', status: 'conclusa',
    thread: [first('Hermes Casa', 'Esposito Casa', 20, 'Tommaso', 'Hermes Casa'), reply(17, 'Roberto Esposito', 'Ci interessa, facciamo un ordine di prova di 200 pezzi.', 'Re: Una domanda per Esposito Casa'), { dir: 'out', at: ago(16, 9, 5), subject: 'Re: Una domanda per Esposito Casa', body: 'Ottimo Roberto, le mando la conferma d’ordine entro domani.\n\nTommaso\nHermes Casa' }, reply(2, 'Roberto Esposito', 'Ordine ricevuto, tutto a posto. Grazie.', 'Re: Una domanda per Esposito Casa')],
  },
  {
    first: 'Chiara', last: 'Marino', company: 'Marino Design', email: 'chiara@marinodesign.example', language: 'it', country: 'IT', source: 'Elenco camera di commercio', status: 'conclusa', seen: true,
    thread: [first('Hermes Casa', 'Marino Design', 30, 'Tommaso', 'Hermes Casa'), reply(27, 'Chiara Marino', 'Grazie ma abbiamo già un fornitore esclusivo fino al 2028.', 'Re: Una domanda per Marino Design')],
  },
  { first: 'Stefano', last: 'Villa', company: 'Villa Arredi', email: 'stefano@villaarredi.example', language: 'it', country: 'IT', source: 'Elenco camera di commercio', status: 'disiscritto', thread: [first('Hermes Casa', 'Villa Arredi', 9, 'Tommaso', 'Hermes Casa'), reply(8, 'Stefano Villa', 'Vi chiedo di non scrivermi più.', 'Re: Una domanda per Villa Arredi')] },
  { first: 'Franco', last: 'Leone', company: 'Leone Casa', email: 'franco@leonecasa.example', language: 'it', country: 'IT', source: 'Passaparola', status: 'rimbalzato', thread: [first('Hermes Casa', 'Leone Casa', 8, 'Tommaso', 'Hermes Casa')] },
  { first: 'Silvia', last: 'Rossi', company: 'Rossi Arredamenti', email: 'silvia@rossiarredamenti.example', language: 'it', country: 'IT', source: 'Fiera Milano 2026', status: 'da contattare', nextSendAt: ahead(0, 15, 10) },
  { first: 'Andrea', last: 'Costa', company: 'Costa Casalinghi', email: 'andrea.costa@costacasalinghi.example', language: 'it', country: 'IT', source: 'Fiera Milano 2026', status: 'da contattare', nextSendAt: ahead(1, 9, 30) },
  { last: 'Giordano', company: 'Giordano Interni', email: 'info@giordanointerni.example', language: 'it', country: 'IT', source: 'Elenco camera di commercio', status: 'da contattare', nextSendAt: ahead(1, 10, 45) },
  { first: 'Oliver', last: 'Smith', company: 'Smith & Sons Interiors', email: 'oliver@smithsons.example', language: 'en', country: 'GB', source: 'Fiera Milano 2026', status: 'da contattare', nextSendAt: ahead(1, 11, 20) },
  { first: 'Ilaria', last: 'Benedetti', company: 'Benedetti Casa', email: 'ilaria@benedetticasa.example', language: 'it', country: 'IT', source: 'Passaparola', status: 'da contattare', nextSendAt: ahead(2, 9, 55) },
];

const HHR_LEADS: Lead[] = [
  {
    first: 'Valentina', last: 'Serra', company: 'Serra Logistica', email: 'valentina.serra@serralogistica.example', language: 'it', country: 'IT', source: 'LinkedIn', status: 'da approvare',
    thread: [first('Hermes HR', 'Serra Logistica', 4, 'Francesco', 'Hermes HR'), reply(1, 'Valentina Serra', 'Buongiorno, gestiamo 60 dipendenti con un consulente esterno. Cosa offrite in più per le buste paga?', 'Re: Una domanda per Serra Logistica')],
    draft: { subject: 'Re: Una domanda per Serra Logistica', body: 'Buongiorno Valentina,\n\ngrazie per la risposta. In più rispetto a un consulente esterno offriamo un cruscotto con presenze, ferie e cedolini in un unico posto, con un referente dedicato.\n\nSe vuole le mostro un esempio in venti minuti.\n\nFrancesco\nHermes HR', createdAt: ago(1, 10, 30) },
  },
  { first: 'Matteo', last: 'Longo', company: 'Longo Impianti', email: 'matteo@longoimpianti.example', language: 'it', country: 'IT', source: 'LinkedIn', status: 'primo contatto inviato', thread: [first('Hermes HR', 'Longo Impianti', 3, 'Francesco', 'Hermes HR')] },
  { first: 'Federica', last: 'Neri', company: 'Neri Consulting', email: 'federica@nericonsulting.example', language: 'it', country: 'IT', source: 'LinkedIn', status: 'in conversazione', thread: [first('Hermes HR', 'Neri Consulting', 9, 'Francesco', 'Hermes HR'), reply(7, 'Federica Neri', 'Ci piacerebbe vedere una demo, giovedì pomeriggio?', 'Re: Una domanda per Neri Consulting'), { dir: 'out', at: ago(6, 10, 10), subject: 'Re: Una domanda per Neri Consulting', body: 'Giovedì alle 15 va benissimo, le mando un invito.\n\nFrancesco\nHermes HR' }] },
  { first: 'Gianni', last: 'Parisi', company: 'Parisi Trasporti', email: 'gianni@parisitrasporti.example', language: 'it', country: 'IT', source: 'Elenco camera di commercio', status: 'nessuna risposta', thread: [first('Hermes HR', 'Parisi Trasporti', 22, 'Francesco', 'Hermes HR'), follow('Hermes HR', 'Parisi Trasporti', 18, 'Francesco', 1), follow('Hermes HR', 'Parisi Trasporti', 12, 'Francesco', 2)] },
  { first: 'Monica', last: 'Barbieri', company: 'Barbieri Group', email: 'monica@barbierigroup.example', language: 'it', country: 'IT', source: 'LinkedIn', status: 'conclusa', thread: [first('Hermes HR', 'Barbieri Group', 18, 'Francesco', 'Hermes HR'), reply(15, 'Monica Barbieri', 'Grazie, abbiamo scelto un altro fornitore.', 'Re: Una domanda per Barbieri Group')] },
  { first: 'Cristina', last: 'De Luca', company: 'De Luca Studio', email: 'cristina@delucastudio.example', language: 'it', country: 'IT', source: 'LinkedIn', status: 'da contattare', nextSendAt: ahead(1, 10, 15) },
  { first: 'Fabio', last: 'Testa', company: 'Testa Servizi', email: 'fabio@testaservizi.example', language: 'it', country: 'IT', source: 'LinkedIn', status: 'da contattare', nextSendAt: ahead(1, 14, 50) },
];

const STILO_LEADS: Lead[] = [
  { first: 'Massimo', last: 'Pellegrini', company: 'Pellegrini Tessuti', email: 'massimo@pellegrinitessuti.example', language: 'it', country: 'IT', source: 'Catalogo clienti', status: 'primo contatto inviato', thread: [first('Stilonit', 'Pellegrini Tessuti', 5, 'Francesco', 'Stilonit')] },
  { first: 'Laura', last: 'Sanna', company: 'Sanna Maglieria', email: 'laura@sannamaglieria.example', language: 'it', country: 'IT', source: 'Catalogo clienti', status: 'follow-up 1', thread: [first('Stilonit', 'Sanna Maglieria', 7, 'Francesco', 'Stilonit'), follow('Stilonit', 'Sanna Maglieria', 3, 'Francesco', 1)] },
  { first: 'Klaus', last: 'Brandt', company: 'Brandt Textil', email: 'k.brandt@brandttextil.example', language: 'de', country: 'DE', source: 'Fiera Francoforte', status: 'da contattare', nextSendAt: ahead(1, 9, 40) },
  { first: 'Ines', last: 'Moreau', company: 'Moreau Mailles', email: 'ines@moreaumailles.example', language: 'fr', country: 'FR', source: 'Fiera Francoforte', status: 'da contattare', nextSendAt: ahead(2, 10, 10) },
  { first: 'Dario', last: 'Fabbri', company: 'Fabbri Confezioni', email: 'dario@fabbriconfezioni.example', language: 'it', country: 'IT', source: 'Catalogo clienti', status: 'richiede attenzione', thread: [first('Stilonit', 'Fabbri Confezioni', 6, 'Francesco', 'Stilonit'), reply(2, 'Dario Fabbri', 'Vorrei parlare con una persona, non con un indirizzo automatico. Potete chiamarmi?', 'Re: Una domanda per Fabbri Confezioni')] },
  { first: 'Paola', last: 'Cattaneo', company: 'Cattaneo Filati', email: 'paola@cattaneofilati.example', language: 'it', country: 'IT', source: 'Catalogo clienti', status: 'conclusa', thread: [first('Stilonit', 'Cattaneo Filati', 19, 'Francesco', 'Stilonit'), reply(16, 'Paola Cattaneo', 'Ordine di prova concluso, grazie.', 'Re: Una domanda per Cattaneo Filati')] },
];

const SPACES: SpaceSpec[] = [
  {
    key: 'HCASA', name: 'Hermes Casa', domain: 'hermescasa.example', leads: HCASA_LEADS,
    config: { spaceKey: 'HCASA', company: 'Hermes Casa', mailbox: 'tommaso@hermescasa.example', defaultLanguage: 'it', autoMode: false, skipRoleAddresses: true, offer: 'Forniture di articoli per la casa a negozi e rivenditori: listino stabile, consegne in pochi giorni, un solo referente. Tono cordiale e diretto.' },
  },
  {
    key: 'HHR', name: 'Hermes HR', domain: 'hermeshr.example', leads: HHR_LEADS,
    config: { spaceKey: 'HHR', company: 'Hermes HR', mailbox: 'francesco@hermeshr.example', defaultLanguage: 'it', autoMode: true, skipRoleAddresses: true, offer: 'Servizi di gestione del personale per piccole e medie imprese: presenze, ferie, cedolini. Tono professionale e breve.', limits: { dailyCap: 12 } },
  },
  {
    key: 'STILO', name: 'Stilonit', domain: 'stilonit.example', leads: STILO_LEADS,
    config: { spaceKey: 'STILO', company: 'Stilonit', mailbox: 'vendite@stilonit.example', defaultLanguage: 'it', autoMode: false, skipRoleAddresses: false, offer: 'Maglieria e filati per produttori di abbigliamento. Tono tecnico e sobrio.', limits: { dailyCap: 8 }, paused: true },
  },
];

const body = (n: number) => `Buongiorno {nome|a voi},\n\nscrivo da parte di {mittente} per presentarvi in poche righe cosa facciamo. Variante ${n}: forniture puntuali, un solo referente, condizioni chiare.\n\nLe andrebbe di dirmi se è la persona giusta?\n\n{firma}`;
function templates(spaceKey: string, language: string, counts: Record<TemplateKind, number>, subjects: Record<TemplateKind, string[]>): Template[] {
  const out: Template[] = [];
  for (const kind of ['first', 'followup1', 'followup2'] as const) {
    for (let i = 0; i < counts[kind]; i++) {
      out.push({
        id: newTemplateId(), spaceKey, language, kind,
        subject: subjects[kind][i % subjects[kind].length]!,
        body: kind === 'first' ? body(i + 1) : kind === 'followup1' ? `Buongiorno {nome|a voi},\n\nriprendo la mia email di qualche giorno fa (variante ${i + 1}). Se non è il momento, basta un cenno e non la disturbo oltre.\n\n{firma}` : `Buongiorno {nome|a voi},\n\nè l'ultimo messaggio da parte mia (variante ${i + 1}). Se in futuro vi servisse qualcosa, sapete dove trovarci.\n\n{firma}`,
        createdAt: ago(20 - i),
        ...(i === 4 && kind === 'first' ? { disabled: true } : {}),
      });
    }
  }
  return out;
}

const CHECK = (mailbox: string, check: string, status: 'ok' | 'warn' | 'fail' | 'unknown', detail: string, at: string) => ({
  mailbox, domain: mailbox.slice(mailbox.lastIndexOf('@') + 1), check, status, detail, checkedAt: at,
});

function seedHealth(db: Db): void {
  const rows: ReturnType<typeof CHECK>[] = [];
  const at = ago(0, 6, 5);
  const hard = (m: string) => [
    CHECK(m, 'mx', 'ok', 'MX di IONOS presenti', at),
    CHECK(m, 'spf', 'ok', 'SPF include IONOS', at),
    CHECK(m, 'dkim', 'ok', 'DKIM presente (selettore s1-ionos)', at),
    CHECK(m, 'smtp', 'ok', 'Accesso SMTP riuscito', at),
  ];
  // Green.
  const green = 'tommaso@hermescasa.example';
  rows.push(...hard(green), CHECK(green, 'dmarc', 'ok', 'DMARC presente (p=quarantine)', at), CHECK(green, 'dnsbl:bl.spamcop.net', 'ok', 'Non in elenco', at), CHECK(green, 'bounce', 'ok', JSON.stringify({ sent7d: 84, bounced7d: 0, rate: 0 }), at));
  // Red, but unblocked by hand: the bounce rate is over the pause threshold, then a person unblocked.
  const manual = 'francesco@hermeshr.example';
  rows.push(...hard(manual), CHECK(manual, 'dmarc', 'ok', 'DMARC presente (p=none)', at), CHECK(manual, 'bounce', 'fail', JSON.stringify({ sent7d: 139, bounced7d: 5, rate: 5 / 139 }), ago(1, 17, 40)), CHECK(manual, 'manual-unblock', 'ok', JSON.stringify({ bounced7d: 5 }), ago(1, 18, 2)));
  // Yellow: DMARC missing and a bounce rate at the warning level.
  const yellow = 'vendite@stilonit.example';
  rows.push(...hard(yellow), CHECK(yellow, 'dmarc', 'warn', 'Record DMARC assente', at), CHECK(yellow, 'dnsbl:bl.spamcop.net', 'ok', 'Non in elenco', at), CHECK(yellow, 'bounce', 'warn', JSON.stringify({ sent7d: 50, bounced7d: 1, rate: 0.02 }), at));
  // Red and blocked: DKIM missing.
  const red = 'ordini@hermescasa.example';
  rows.push(
    CHECK(red, 'mx', 'ok', 'MX di IONOS presenti', at), CHECK(red, 'spf', 'ok', 'SPF include IONOS', at),
    CHECK(red, 'dkim', 'fail', 'Nessun selettore DKIM di IONOS trovato', at), CHECK(red, 'smtp', 'ok', 'Accesso SMTP riuscito', at),
    CHECK(red, 'dmarc', 'ok', 'DMARC presente (p=none)', at),
  );
  for (const r of rows) db.insert(healthChecks).values(r).run();
}

/** Fills the fake Jira, the local database and the settings with demo data. Returns nothing: everything is read back through the API. */
export async function seedMock(w: MockWorld): Promise<void> {
  const { client, jira, db, machine, settings, secrets } = w;

  for (const [id, name, type] of FIELD_DEFS) jira.addField(id, name, type);
  for (const s of SPACES) jira.addProject(s.key, s.name);
  jira.addProject('ALTRO', 'Progetto non configurato');

  // Local settings: the PC, the mailboxes and the passwords (placeholders, in memory only).
  const mailbox = (address: string, displayName: string, daysAgoFirstUse: number) => ({
    address, displayName, smtpHost: 'smtp.ionos.it', smtpPort: 465, imapHost: 'imap.ionos.it', imapPort: 993,
    firstUseDate: new Date(now - daysAgoFirstUse * DAY).toISOString().slice(0, 10),
  });
  const mailboxes = [
    mailbox('tommaso@hermescasa.example', 'Tommaso di Hermes Casa', 60),
    mailbox('francesco@hermeshr.example', 'Francesco di Hermes HR', 45),
    mailbox('vendite@stilonit.example', 'Francesco di Stilonit', 12),
    mailbox('ordini@hermescasa.example', 'Ordini Hermes Casa', 3),
  ];
  settings.save({
    autoUpdate: true,
    jira: { baseUrl: 'https://mock.atlassian.example', email: 'utente@prova.example' },
    ai: { provider: 'claude' },
    mailboxes,
    handedOverSpaces: ['STILO'],
  });
  await secrets.set('jira-token', 'mock-token');
  for (const m of mailboxes) await secrets.set(`mailbox:${m.address}`, 'mock-password');

  const store = new TemplateStore(client);
  for (const s of SPACES) {
    const cfg = spaceConfigSchema.parse({ ...s.config, fieldMap: { ...FIELD_IDS } });
    await writeSpaceConfig(client, s.key, cfg);

    for (const lead of s.leads) {
      const issue = jira.addIssue(s.key, lead.company, []);
      issue.fields = {
        [FIELD_IDS.email]: lead.email,
        ...(lead.first ? { [FIELD_IDS.firstName]: lead.first } : {}),
        ...(lead.last ? { [FIELD_IDS.lastName]: lead.last } : {}),
        [FIELD_IDS.company]: lead.company,
        ...(lead.language ? { [FIELD_IDS.language]: lead.language } : {}),
        ...(lead.country ? { [FIELD_IDS.country]: lead.country } : {}),
        ...(lead.source ? { [FIELD_IDS.source]: lead.source } : {}),
        [FIELD_IDS.outreachStatus]: { value: lead.status },
        ...(lead.nextSendAt ? { [FIELD_IDS.nextSendAt]: lead.nextSendAt } : {}),
      };
      const mailboxAddress = cfg.mailbox;
      const ids: string[] = [];
      for (const m of lead.thread ?? []) {
        const messageId = m.id ?? (m.dir === 'out' ? outId(s.domain) : `<reply-${randomBytes(6).toString('hex')}@${lead.email.split('@')[1]}>`);
        if (m.dir === 'out' && messageId !== 'n/a') ids.push(messageId);
        await logActivity(client, issue.key, { direction: m.dir, at: m.at, subject: m.subject, body: m.body, messageId, ...(m.note ? { note: m.note } : {}) });
      }
      if (ids.length > 0) issue.fields[FIELD_IDS.threadIds] = ids.join('\n');
      if (lead.draft) {
        await saveDraft(client, issue.key, {
          subject: lead.draft.subject,
          body: lead.draft.body,
          inReplyTo: '<reply-original@example.invalid>',
          references: ids,
          mailbox: mailboxAddress,
          language: lead.draft.language ?? 'it',
          approved: lead.draft.approved ?? false,
          createdAt: lead.draft.createdAt,
        });
      }
    }
  }

  // Templates: Hermes Casa in two languages, Hermes HR in Italian, Stilonit none (it has a failed job instead).
  const subjects = {
    first: ['Una domanda per {azienda|voi}', 'Forniture per {azienda|la vostra azienda}', 'Un contatto diretto', 'Presentazione breve', 'Una proposta semplice', 'Sulle vostre forniture'],
    followup1: ['Re: una domanda', 'Riprendo la mia email', 'Un breve promemoria'],
    followup2: ['Ultimo messaggio', 'Chiudo il discorso'],
  };
  const subjectsEn = {
    first: ['A quick question for {azienda|you}', 'Supplies for {azienda|your company}', 'A direct contact', 'A short introduction'],
    followup1: ['Following up', 'A short reminder'],
    followup2: ['Last note'],
  };
  await store.save('HCASA', 'it', templates('HCASA', 'it', { first: 6, followup1: 3, followup2: 2 }, subjects));
  await store.save('HCASA', 'en', templates('HCASA', 'en', { first: 4, followup1: 2, followup2: 1 }, subjectsEn).map((t) => ({ ...t, body: t.body.replace(/Buongiorno/g, 'Good morning').replace('scrivo da parte di', 'I write on behalf of') })));
  await store.save('HHR', 'it', templates('HHR', 'it', { first: 4, followup1: 2, followup2: 1 }, subjects));

  // Leases: this PC holds Hermes Casa, another PC holds Hermes HR, Stilonit is free (handed over from here).
  await new LeaseManager(client, 'HCASA', machine, { sleep: async () => undefined }).tryAcquire();
  const hhrConfig = await findConfigIssue(client, 'HHR');
  await client.setProperty(hhrConfig!, 'lead-outreach.lease', {
    machineId: 'machine-ufficio-0001',
    machineName: 'PC-Ufficio-Tommaso',
    expiresAt: new Date(now + 8 * 60_000).toISOString(),
    acquiredAt: ago(0, 8, 30),
  });

  // The lead cache, as the first sync of the runtime would fill it.
  for (const s of SPACES) {
    await syncLeads(client, (await readSpaceConfig(client, s.key))!, db);
  }
  for (const s of SPACES) {
    for (const l of s.leads) {
      if (!l.seen) continue;
      const key = jira.issues.find((i) => i.project === s.key && i.summary === l.company)!.key;
      db.insert(uiSeen).values({ spaceKey: s.key, issueKey: key, seenAt: ago(1) }).run();
    }
  }

  // The send queue: the contacts and follow-ups that are due soon.
  const keyOf = (space: string, company: string) => jira.issues.find((i) => i.project === space && i.summary === company)!.key;
  for (const s of SPACES) {
    for (const l of s.leads) {
      if (!l.nextSendAt) continue;
      const kind = l.status === 'da contattare' ? 'first' : l.status === 'follow-up 1' ? 'followup1' : 'followup2';
      db.insert(queue).values({ spaceKey: s.key, issueKey: keyOf(s.key, l.company), kind, dueAt: l.nextSendAt, payload: { mailbox: s.config.mailbox } }).run();
    }
  }
  db.insert(queue).values({ spaceKey: 'HCASA', issueKey: keyOf('HCASA', 'Rinaldi Casa'), kind: 'reply', dueAt: ahead(0, 16, 5), state: 'claimed', payload: { mailbox: 'tommaso@hermescasa.example' } }).run();

  // AI jobs: a finished generation and a failed translation (Stilonit has no starting template).
  const done = ago(8, 10, 0);
  db.insert(jobs).values([
    { type: 'generate-templates', params: JSON.stringify({ spaceKey: 'HCASA', kind: 'first', language: 'it', count: 20, brief: 'Forniture per la casa' }), progress: 20, state: 'done', updatedAt: done },
    { type: 'translate-templates', params: JSON.stringify({ spaceKey: 'STILO', fromLang: 'it', toLang: 'de' }), progress: 0, state: 'failed', error: 'nessun template di partenza', updatedAt: ago(0, 8, 15) },
  ]).run();

  seedHealth(db);
}
