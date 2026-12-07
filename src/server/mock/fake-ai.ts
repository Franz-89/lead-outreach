import type { ZodType } from 'zod';
import type { AiLike } from '../ai/template-gen.js';

/**
 * A stand-in for the AI command line, for mock mode. It answers the prompts of the app with canned but
 * plausible JSON (the real prompts are recognised by their wording), after a short pause so that progress
 * bars have something to show. It never starts a process and never reads the network.
 */

const OPENINGS = [
  '{nome|Buongiorno}, mi presento: lavoro con {mittente} e scrivo a {azienda|la vostra azienda} per un motivo preciso.',
  '{nome|Buongiorno}, le scrivo perché {azienda|la vostra azienda} potrebbe avere un interesse concreto in ciò che facciamo.',
  'Buongiorno {nome|a voi}, ci occupiamo ogni giorno di un problema che molte aziende come la vostra incontrano.',
  '{nome|Buongiorno}, una breve nota per capire se è la persona giusta con cui parlare di forniture.',
  'Gentile {nome|referente}, le scrivo in modo diretto, senza giri di parole e senza allegati.',
  '{nome|Buongiorno}, ho visto il lavoro di {azienda|la vostra azienda} e mi è sembrato giusto contattarvi.',
  'Salve {nome|a tutti}, vi scrivo per presentarvi in due righe cosa possiamo fare per voi.',
];
const TOPICS_A = [
  'Seguiamo i nostri clienti con un solo referente, che conosce le loro abitudini di acquisto.',
  'Le consegne partono in pochi giorni e arrivano con una documentazione chiara e completa.',
  'Lavoriamo con quantità piccole e medie, così nessuno deve immobilizzare magazzino.',
  'Proponiamo un listino stabile per tutto l’anno, senza sorprese a metà stagione.',
  'Ogni ordine viene controllato prima della partenza e accompagnato da un recapito diretto.',
  'Offriamo un periodo di prova su una prima fornitura, da valutare insieme con calma.',
  'Preferiamo conoscere le esigenze prima di proporre qualsiasi cosa, per non farvi perdere tempo.',
  'Il nostro catalogo è ordinato per famiglie di prodotto e si consulta in pochi minuti.',
  'Rispondiamo alle richieste entro un giorno lavorativo, anche quando la risposta è un no.',
  'Collaboriamo con piccoli negozi e con realtà più strutturate, adattando il servizio.',
  'Possiamo organizzare una consegna campione per verificare la qualità di persona.',
];
const TOPICS_B = [
  'Chi lavora con noi apprezza soprattutto la puntualità e la chiarezza delle condizioni.',
  'Il rapporto che costruiamo è semplice: una persona, un numero, una risposta.',
  'Abbiamo ridotto i passaggi burocratici al minimo, perché il tempo è la risorsa più scarsa.',
  'Se oggi usate un altro fornitore, non serve cambiare nulla: possiamo affiancarvi su una linea.',
  'Molti clienti ci hanno conosciuto per un singolo ordine e sono rimasti per l’assistenza.',
  'Possiamo adattare i tempi di consegna al ritmo del vostro punto vendita.',
  'Prepariamo una proposta su misura solo dopo una breve telefonata, mai prima.',
  'La nostra priorità è che ogni consegna arrivi completa e senza sorprese.',
  'Il nostro team commerciale è piccolo e questo ci permette di ricordare ogni cliente.',
  'Abbiamo un percorso dedicato a chi inizia con noi, con un contatto fisso per i primi mesi.',
  'Non chiediamo impegni a lungo termine: si prova, si valuta, si decide.',
  'Quando serve possiamo gestire anche piccole personalizzazioni sul prodotto.',
  'Ogni anno rivediamo insieme ai clienti ciò che ha funzionato e ciò che si può migliorare.',
];
const ASKS = [
  'Le andrebbe di dirmi se è la persona giusta oppure a chi dovrei rivolgermi?',
  'Se ha qualche minuto questa settimana, posso raccontarle meglio come lavoriamo?',
  'Mi basta un suo cenno per inviarle una proposta breve e senza impegno.',
  'Posso chiederle se ha senso approfondire, oppure se preferisce che non la disturbi?',
  'Se l’argomento non la riguarda, mi dica pure e non scriverò di nuovo.',
  'C’è un momento della settimana in cui è più comodo sentirci per cinque minuti?',
  'Le sarebbe utile ricevere un esempio concreto di come impostiamo una prima fornitura?',
  'Mi farebbe piacere sapere come gestite oggi questo tipo di acquisti, anche in due righe.',
  'Preferisce che le mandi qualche dettaglio in più per email, o una breve chiamata?',
  'Se non è il momento, mi indichi quando potrei riscrivere con più calma.',
  'Possiamo fissare una chiamata breve nei prossimi giorni, quando le è più comodo?',
  'Vorrei capire se esiste un’esigenza reale prima di proporle qualsiasi cosa.',
  'Resto a disposizione per qualunque domanda, anche solo per chiarire un dubbio.',
  'Basta una risposta di una riga per dirmi se vale la pena sentirci.',
  'Se preferisce, posso lasciarle i miei recapiti e sarà lei a scegliere il momento.',
  'Le chiedo solo se l’argomento rientra tra i suoi compiti, nulla di più.',
  'Mi dica se posso inviarle un riepilogo scritto di una pagina.',
];
const SUBJECTS = [
  'Una domanda per {azienda|voi}',
  'Forniture per {azienda|la vostra azienda}',
  'Un contatto diretto per gli acquisti',
  'Presentazione breve',
  'Una proposta semplice',
  'Per {nome|il responsabile acquisti}',
  'Sulle vostre forniture',
  'Un’idea per {azienda|voi}',
  'Possiamo sentirci?',
  'Una nota veloce',
  'Collaborazione con {azienda|la vostra azienda}',
  'Chi si occupa degli acquisti?',
  'Un primo contatto',
  'Proposta di fornitura',
  'Breve presentazione',
  'Vi ho scritto per un motivo',
  'Un’opportunità concreta',
  'Mi presento in due righe',
  'Forniture più semplici',
];

let counter = 0;
const pick = <T>(pool: T[], i: number): T => pool[i % pool.length]!;

function variant(): { subject: string; body: string } {
  const i = counter++;
  const subject = pick(SUBJECTS, i * 3 + 1);
  const body = [
    pick(OPENINGS, i),
    '',
    `${pick(TOPICS_A, i)} ${pick(TOPICS_B, i)}`,
    '',
    pick(ASKS, i),
    '',
    'Grazie per l’attenzione e buona giornata.',
    '{firma}',
  ].join('\n');
  return { subject, body };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createFakeAi(): AiLike {
  return {
    async run<T>(prompt: string, schema: ZodType<T>): Promise<T> {
      await sleep(700);
      const generate = /Write (\d+) different email variants/.exec(prompt);
      if (generate) {
        const n = Number(generate[1]);
        return schema.parse({ templates: Array.from({ length: n }, variant) });
      }
      const translate = /<templates>\n([\s\S]*?)\n<\/templates>/.exec(prompt);
      if (translate) {
        const { templates } = JSON.parse(translate[1]!) as { templates: { subject: string; body: string }[] };
        return schema.parse({ templates: templates.map((t) => ({ subject: `[tradotto] ${t.subject}`, body: t.body })) });
      }
      if (prompt.includes('EMAIL_NON_FIDATA')) {
        return schema.parse({
          classificazione: 'domanda',
          motivo: 'Risposta di prova generata in modalità MOCK.',
          bozza: 'Buongiorno,\n\ngrazie per la risposta. Le confermo volentieri quanto richiesto e resto a disposizione per un breve confronto telefonico, quando le è più comodo.\n\nCordiali saluti',
        });
      }
      return schema.parse({
        keywords: ['disiscrivere', 'cancellare', 'non scrivere'],
        optOut: 'Se non desidera ricevere altre email, risponda con la parola «stop».',
      });
    },
  };
}
