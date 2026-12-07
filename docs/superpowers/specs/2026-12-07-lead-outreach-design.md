# Lead Outreach — documento di design

- Data: 2026-12-07
- Stato: bozza da approvare
- Ricerca di supporto: `docs/research/deliverability.md` (limiti IONOS, regole Gmail/Yahoo/Outlook, valori consigliati, note legali)

## 1. Scopo e perché

Tommaso gestisce i lead commerciali di tre aziende (Hermes Casa, Hermes HR, Stilonit) su Jira. Oggi il primo contatto, i follow-up e lo smistamento delle risposte sono manuali. L'app automatizza la parte ripetitiva, in modo che Tommaso parli solo con chi è davvero interessato.

Principio guida: **software tradizionale e deterministico**. L'IA si usa solo per scrivere testi (template, traduzioni, risposte) e per interpretare le risposte ricevute. Le decisioni su cosa inviare, quando e a chi le prende il codice.

## 2. Obiettivi

1. Leggere i lead dagli spazi Jira tramite API.
2. Inviare la prima email e i follow-up a ritmo controllato, rispettando i limiti di IONOS e riducendo il rischio di finire nello spam.
3. Ruotare circa 200 varianti di prima email per spazio e per lingua, perché nessuna email sia uguale alla precedente.
4. Leggere le risposte **solo ai thread avviati dall'app**, classificarle con l'IA e preparare una bozza di risposta.
5. Approvazione umana di default: bozze approvabili singolarmente o in blocco. Modalità automatica attivabile.
6. Riconoscere le conversazioni concluse e quelle che richiedono una persona (chiamata, incontro) ed evidenziarle a Tommaso, senza rispondere.
7. Segnalare quando una casella o un dominio è a rischio spam e fermare gli invii se serve.
8. Uso da più PC: Jira è la fonte centrale dei dati condivisi.

## 3. Non obiettivi (versione 1)

- Integrazione calendario: rimandata a una fase successiva. Nella v1 la conversazione viene segnalata "richiede attenzione" e basta.
- App Windows impacchettata (installer, icona nella barra): nella v1 si avvia da riga di comando e si usa dal browser su `localhost`. L'impacchettamento (Electron o simile) è una fase successiva.
- Server online o accesso da Internet.
- Statistiche avanzate, A/B test dei template.
- Gestione di caselle non IONOS (l'architettura SMTP/IMAP è generica, ma si testa solo IONOS).

## 4. Anti-obiettivi (fallimento anche se "funziona")

- Inviare due volte la stessa email allo stesso lead (es. due PC aperti insieme).
- Rispondere a email che non fanno parte di un thread avviato dall'app.
- Rispondere in automatico a una richiesta di chiamata o di incontro.
- Inviare "grazie", "va bene" o altre risposte inutili a conversazioni concluse.
- Bruciare la reputazione di un dominio aziendale: meglio inviare poco che finire in lista nera.
- Contattare chi si è disiscritto.

## 5. Vincoli

- Gira sul PC di chi lo usa (Windows prima di tutto; deve funzionare anche su macOS per lo sviluppo).
- Caselle IONOS via SMTP (invio) e IMAP (lettura, bozze, cartella Inviati).
- IA senza API a pagamento: il software richiama **Claude Code** (`claude -p`) o **Codex** (`codex exec`) già installati e autenticati sul PC, con l'abbonamento dell'utente. Il provider si sceglie nelle impostazioni. Nota: i testi delle email passano dai server di Anthropic/OpenAI.
- Jira Cloud, API REST v3, autenticazione con email + token API dell'utente.
- Le credenziali (token Jira, password IONOS) restano sul PC, nel portachiavi del sistema operativo (Gestione credenziali di Windows), mai in file versionati né in Jira.
- Rispetto di Gmail/Yahoo/Outlook: SPF, DKIM, intestazione `List-Unsubscribe`, un destinatario per email.
- Legale (vedi ricerca, provvedimento del Garante del 14/05/2026): ogni email ha un modo semplice per disiscriversi, la lista di esclusione è sempre rispettata, ogni lead ha un campo "provenienza". La valutazione legale della base giuridica spetta a Tommaso e a un consulente: l'app non la risolve.

## 6. Approcci considerati

| Approccio | Pro | Contro |
|---|---|---|
| **A. TypeScript: server Node locale + interfaccia web (scelto)** | Le librerie email migliori (nodemailer, imapflow); un solo linguaggio; diventa app Windows (Electron) e resta usabile da browser | Serve Node installato nella v1 |
| B. Python: server locale + interfaccia web | Ottimo per DNS e liste nere | Librerie email più spartane; secondo linguaggio per l'interfaccia; impacchettamento scomodo |
| C. App desktop .NET | Integrazione Windows nativa | Niente uso da browser |

Scelta di Francesco: **A**.

## 7. Architettura

Un solo processo Node avviato sul PC:

- **Server** (Fastify, TypeScript): API per l'interfaccia, motore di invio, lettore della posta, client Jira, chiamate all'IA, controlli antispam.
- **Interfaccia** (React + Vite), servita dal server su `http://localhost:<porta>`. Ascolta solo su `127.0.0.1`.
- **Database locale** SQLite (better-sqlite3 + Drizzle): cache dei lead, coda di invio, bozze, registro delle email inviate, risultati dei controlli. È ricostruibile da Jira e dalle caselle: se lo si cancella non si perde nulla di essenziale.
- **Portachiavi del sistema** (`@napi-rs/keyring`) per token e password.

Lo scheduler gira solo mentre l'app è aperta. Al riavvio riprende dalla coda senza recuperare gli invii "persi": gli orari si ricalcolano.

### 7.1 Dove stanno i dati

| Dato | Dove | Perché |
|---|---|---|
| Lead, stato del lead, storico attività | Jira (issue dello spazio, commenti, etichette/campi) | Fonte centrale, visibile da tutti i PC |
| Configurazione condivisa dello spazio (azienda, casella mittente, mappatura campi, limiti, modalità automatica, PC incaricato dell'invio) | Jira, proprietà dello spazio (project entity properties) | Uguale su tutti i PC |
| Template e traduzioni | Jira, condivisi per spazio (meccanismo a scelta del builder: proprietà dello spazio suddivise in blocchi o allegati JSON su un'issue di configurazione) | Uguale su tutti i PC |
| Lista di esclusione (disiscritti, indirizzi rimbalzati) | Jira (etichetta sul lead) + elenco nella configurazione dello spazio | Non deve mai perdersi |
| Credenziali | Portachiavi del PC | Sicurezza |
| Coda, bozze, cache, registro tecnico | SQLite locale | Lavoro in corso, ricostruibile |

### 7.2 Un solo PC invia per ogni spazio

Nella configurazione condivisa di ogni spazio c'è il "PC incaricato dell'invio" (nome macchina + identificativo generato al primo avvio). Solo quel PC invia email e legge la posta per quello spazio. Gli altri PC vedono tutto, approvano le bozze (l'approvazione si salva in Jira e il PC incaricato la esegue) e modificano template e impostazioni. Dall'interfaccia si può passare l'incarico a un altro PC.

Questa scelta rende possibile approvare da un PC diverso. Quindi anche **le bozze devono stare in Jira** (es. commento o proprietà sul lead con stato "da approvare"), non solo in SQLite.

**Garanzia contro i doppi invii (scelta di design):**
- L'incarico è un "contratto a tempo" salvato nella configurazione dello spazio: identificativo del PC + scadenza, rinnovata ogni pochi minuti mentre l'app è aperta. Un altro PC può prendere l'incarico solo se il contratto è scaduto da almeno 15 minuti, oppure con un passaggio esplicito dall'interfaccia.
- Invio "al massimo una volta". Prima di ogni invio il PC rilegge il lead da Jira e scrive sul lead un segno "invio in corso" con il proprio identificativo e il `Message-ID` previsto. Solo dopo invia via SMTP, poi segna "inviato".
- Se l'app si blocca a metà, il lead resta "invio in corso" e finisce in "richiede attenzione" (da verificare in Inviati). Il compromesso accettato è un'email forse persa contro un'email doppia.

## 8. Configurazione iniziale

Procedura guidata al primo avvio:

1. **Jira**: URL del sito, email, token API. Test di connessione.
2. **IA**: scelta tra Claude Code e Codex, verifica che il comando esista e risponda.
3. **Caselle**: per ogni casella IONOS indirizzo, nome mittente, password, server SMTP/IMAP (precompilati per IONOS). Test di invio e lettura. Data di inizio uso della casella (per il riscaldamento).
4. **Spazi**: elenco degli spazi Jira accessibili. Per ognuno: azienda, casella mittente, lingua predefinita.
5. **Preparazione dello spazio**. Gli spazi Jira sono modificabili e Tommaso è amministratore. L'app propone di creare, e con conferma crea:
   - i campi personalizzati che le servono (stato outreach, prossimo invio, lingua, provenienza, `Message-ID` del thread, stato della bozza);
   - un'issue di configurazione per spazio, che contiene configurazione condivisa, template e lista di esclusione.

   Se un campo esiste già, si mappa invece di crearlo.
6. **Mappatura campi**, per spazio: quale campo dell'issue contiene email, nome, cognome, azienda del lead, lingua, provenienza. Quali stati o etichette indicano "da contattare", "contattato", "ha risposto", "concluso", "escluso". La mappatura è configurabile perché la struttura dei lead in Jira non è ancora nota (vedi checklist: studio della struttura dei lead).

## 9. Lead e stati

Ciclo di vita di un lead gestito dall'app (gli stati dell'app si mappano su stati, etichette o campi Jira come configurato al punto 8.6):

`da contattare` → `primo contatto inviato` → `follow-up 1` → `follow-up 2` → `nessuna risposta` (fine sequenza)

Da qualunque punto dopo l'invio: `ha risposto` → `in conversazione` / `conclusa` / `richiede attenzione`; oppure `disiscritto`, `rimbalzato`.

Ogni email inviata o ricevuta lascia un commento sull'issue Jira (data, direzione, oggetto, testo o riassunto, identificativo del messaggio).

## 10. Template

- **Prima email**: circa 200 varianti per spazio, simili nel contenuto ma diverse nella forma (apertura, ordine degli argomenti, lunghezza, chiusura, oggetto).
- **Follow-up**: varianti più poche (indicativamente 30 per ciascun follow-up), stessa logica.
- **Generazione**: dall'interfaccia, per uno spazio, l'utente scrive una descrizione dell'offerta e del tono (o un'email di esempio) e chiede all'IA di generare le varianti nella lingua principale. L'utente le rivede e può modificarle o eliminarle.
- **Segnaposto**: `{nome}`, `{azienda}`, `{mittente}` e simili, sostituiti dal codice al momento dell'invio. Se un dato manca, si usa la variante di ripiego definita nel template (es. "Buongiorno" senza nome), mai un segnaposto vuoto.
- **Lingue**: nessun limite, i lead possono essere di qualunque nazionalità. La lingua del lead viene dal campo mappato, altrimenti dal paese o dal dominio dell'email se è chiaro, altrimenti dalla lingua predefinita dello spazio. Quando compare una lingua nuova, oltre ai template l'IA traduce anche l'elenco di parole di sicurezza (12.1). Finché quell'elenco non c'è, le risposte in quella lingua non vengono mai inviate in automatico. Se per quella lingua non ci sono varianti, l'app le genera traducendo quelle esistenti con l'IA, le salva e le usa. Il lead resta in attesa finché la traduzione non è pronta.
- **Rotazione**: si sceglie la variante usata meno di recente in quello spazio e lingua. Non si usa mai la stessa variante per due lead dello stesso dominio destinatario.
- **Formato**: testo semplice (con una versione HTML minima e identica nel contenuto), nessuna immagine, al massimo un link, firma dell'azienda, riga di disiscrizione.

## 11. Motore di invio

**Priorità: non essere marcati come spam, non la velocità.** Ogni spazio ha qualche centinaio di lead e non c'è fretta di smaltirli. In caso di dubbio il motore rallenta. Dalla coda si leggono i lead da Jira con una ricerca JQL periodica (es. ogni 30 minuti): non servono webhook.

Valori predefiniti, tutti modificabili per casella (fonte: `docs/research/deliverability.md`):

| Parametro | Predefinito |
|---|---|
| Massimo email al giorno per casella a regime | 20 (limite rigido 40) |
| Riscaldamento casella nuova | circa 4 settimane: 5 → 8 → 12 → 16 → 20 al giorno |
| Pausa tra due invii della stessa casella | casuale tra 90 e 420 secondi |
| Fasce orarie | lun–ven 09:00–12:00 e 14:30–17:30, ora di Roma |
| Destinatari per email | 1 |
| Follow-up | massimo 2, dopo 4 e 9 giorni lavorativi, solo se nessuna risposta |
| Limite orario IONOS | rispettato come tetto di sicurezza (50/100/400/500 l'ora in base all'età della casella) |

Le risposte alle conversazioni in corso hanno la precedenza sui primi contatti e contano nel limite giornaliero.

**Scelte di design sul motore:**
- **Caselle e spazi.** Normalmente uno spazio ha una casella. Se più spazi condividono la stessa casella, limiti e riscaldamento si contano per casella. Lo stato dei controlli antispam si conta per dominio.
- **Contatori.** I contatori giornalieri sono ricostruiti dal registro degli invii in Jira, così restano corretti anche cambiando PC.
- **Calcolo dei follow-up.**
  - Si contano in giorni lavorativi dall'email precedente, con il calendario delle festività italiane e il fuso orario di Roma.
  - Sono sospesi finché c'è una bozza da approvare o il lead è in "richiede attenzione".
  - Una risposta automatica sposta il follow-up alla data di rientro, se si riesce a leggerla nel testo. Altrimenti lo sposta di 5 giorni lavorativi.
- **Ordine all'avvio.** All'avvio dell'app il lettore di posta lavora prima del motore di invio. Così le disiscrizioni e le risposte arrivate ad app chiusa vengono registrate prima di qualunque invio.
- **Controllo prima di ogni invio.** Prima di ogni invio si ricontrolla la lista di esclusione in Jira.

**Identificazione delle email dell'app.** Ogni email inviata ha un `Message-ID` generato dall'app nel formato `<lo.{idCasuale}@{dominio-mittente}>`. Il `Message-ID` viene salvato nel commento Jira del lead e nel database locale. Una risposta appartiene all'app solo se `In-Reply-To` o `References` contengono un `Message-ID` dell'app. Tutte le altre email della casella vengono ignorate. Ogni email inviata viene copiata anche nella cartella Inviati della casella (IMAP APPEND), così è visibile in webmail.

**Disiscrizione.** Intestazione `List-Unsubscribe` con indirizzo `mailto:` della casella mittente e oggetto riconoscibile. Il lettore di posta riconosce queste email e le richieste esplicite nel testo (le classifica l'IA) e mette il lead in esclusione. Il link "con un clic" (RFC 8058) richiederebbe un server pubblico. Non serve sotto le 5.000 email al giorno, quindi nella v1 si accetta solo `mailto:`.

## 12. Lettura della posta e risposte

- Il PC incaricato controlla ogni casella via IMAP a intervalli regolari (predefinito 5 minuti) mentre l'app è aperta.
- Per ogni email che appartiene a un thread dell'app:
  - **Rimbalzo** (notifica di mancata consegna): il lead va in `rimbalzato` e conta nel tasso di rimbalzo. Riconoscimento deterministico, senza IA.
  - **Risposta automatica** (fuori sede, ecc., riconosciuta da intestazioni come `Auto-Submitted` o simili): nessuna risposta. Il follow-up eventualmente previsto viene spostato.
  - **Risposta vera**: si interrompono i follow-up e si passa all'IA.

### 12.1 Ruolo dell'IA

Il software richiama Claude Code o Codex in modalità non interattiva, passando il thread completo, il contesto dello spazio (azienda, offerta, tono) e un prompt fisso. L'IA restituisce **solo JSON** con:

- `classificazione`: `interessato`, `domanda`, `non_interessato`, `disiscrizione`, `richiede_persona` (chiamata, incontro, colloquio, trattativa), `conclusa`;
- `motivo`: una frase;
- `bozza`: testo della risposta, presente solo per `interessato` e `domanda`.

L'IA non invia nulla e non avvisa nessuno. È il software che decide:

| Classificazione | Azione del software |
|---|---|
| `interessato`, `domanda` | Crea la bozza. In modalità automatica la invia. |
| `non_interessato` | Etichetta `conclusa`, nessuna bozza. |
| `conclusa` | Etichetta `conclusa`, nessuna bozza (niente "grazie" o "va bene"). |
| `richiede_persona` | Etichetta `richiede attenzione`, nessuna bozza, **mai invio** anche in automatico. |
| `disiscrizione` | Lead in esclusione, etichetta `conclusa`. |
| JSON non valido o errore | Etichetta `richiede attenzione` con il messaggio di errore. |

Se il codice deterministico trova parole come "chiamare", "telefono", "incontro", "appuntamento" e l'IA non ha classificato `richiede_persona`, la modalità automatica non invia e crea solo una bozza da approvare (doppia sicurezza). L'elenco di parole esiste per ogni lingua attiva.

**Uso sicuro della riga di comando dell'IA (scelta di design):**
- Le email ricevute sono testo non fidato. L'IA viene richiamata senza strumenti: niente file, niente comandi, niente web. Con Claude Code gli strumenti si disattivano. Con Codex si usa la modalità di sola lettura in una cartella temporanea vuota.
- Il testo dell'email va al modello delimitato e marcato come dati, non come istruzioni.
- Ogni chiamata ha un tempo massimo e due tentativi. Se fallisce, la conversazione va in "richiede attenzione".
- La generazione dei template avviene a blocchi (es. 20 varianti per volta) e riprende da dove si era fermata.

### 12.2 Bozze e approvazione

- **Modalità automatica**: impostazione per spazio, spenta di default.
- Con la modalità spenta, ogni bozza va nella lista "Da approvare" dello spazio. Tommaso può modificarla, approvarla, scartarla o rigenerarla. Si possono approvare più bozze in blocco (selezione multipla).
- Una bozza approvata entra nella coda di invio e rispetta limiti e fasce orarie.
- Le bozze vengono copiate anche nella cartella Bozze della casella IONOS, così sono visibili in webmail. L'approvazione però avviene solo nell'app: le modifiche fatte in webmail non vengono rilette.

## 13. Notifiche e interfaccia

L'interfaccia è divisa **per spazio Jira**. Per ogni spazio:

- **Conversazioni**: elenco con filtri (da approvare, richiede attenzione, conclusa, in corso, senza risposta). I badge mostrano le novità dall'ultima apertura: le "notifiche" sono questi badge, visibili quando Tommaso apre l'app.
- **Lead**: stato, prossimo invio previsto, storico.
- **Coda di invio**: cosa partirà e quando, con possibilità di pausa per casella o per spazio.
- **Template**: varianti per lingua, generazione, modifica.
- **Salute della casella**: esito dei controlli antispam (vedi 14).
- **Impostazioni** dello spazio.

Il design dell'interfaccia segue la skill `design-taste-frontend`.

## 13-bis. Collegamento con IA desktop e altri strumenti

Aggiunta dopo l'approvazione, su richiesta di Francesco: un'IA desktop (Claude Desktop, Claude Code, Codex) deve poter dialogare con l'app, e viceversa.

**Dall'IA all'app: server MCP integrato.**
- MCP è il protocollo standard con cui le IA desktop usano strumenti esterni.
- L'app espone un server MCP su `http://127.0.0.1:4780/mcp` (trasporto Streamable HTTP).
- Per i client che accettano solo processi locali c'è anche il comando `lead-outreach-mcp`, che inoltra stdio verso lo stesso endpoint.

**Strumenti MCP.**
- Lettura:
  - elenco spazi e badge;
  - conversazioni filtrate;
  - thread completo di un lead;
  - coda di invio;
  - salute delle caselle;
  - template;
  - novità dopo una certa data (`get_updates`).
- Azioni:
  - modificare il testo di una bozza;
  - rigenerare una bozza;
  - mettere in pausa o riprendere uno spazio;
  - aggiungere un indirizzo alla lista di esclusione;
  - segnare una conversazione come conclusa.
- Approvazione e invio:
  - L'approvazione delle bozze (quindi l'invio) via MCP è **disattivata di default**. Si attiva per spazio con l'impostazione "consenti approvazione da IA esterna", perché equivale a togliere l'approvazione umana.
  - Anche quando è attiva, valgono le regole della §12.1: `richiede attenzione` non si approva mai via MCP, e limiti e fasce orarie restano invariati.
- Non esposti via MCP:
  - modalità automatica;
  - limiti;
  - credenziali;
  - incarico del PC.

**Dall'app all'esterno: webhook in uscita.**
- Un'IA desktop non riceve notifiche in arrivo. Per lei l'app mette a disposizione `get_updates`, da interrogare quando serve.
- Per strumenti di automazione (n8n, Make, script propri) l'app invia richieste POST firmate (HMAC-SHA256) agli URL configurati.
- Eventi inviati:
  - `draft.created`;
  - `conversation.needs_attention`;
  - `conversation.concluded`;
  - `lead.unsubscribed`;
  - `lead.bounced`;
  - `mailbox.blocked`;
  - `mailbox.unblocked`.
- Contenuto: identificativi, stato e collegamenti. Mai il testo completo delle email né credenziali.
- Se un invio fallisce, si ritenta 3 volte con attesa crescente. Il webhook è disattivato di default.

**Sicurezza (vale per tutta l'API locale, non solo MCP):**
- Ascolto solo su `127.0.0.1`.
- Controllo delle intestazioni `Host` e `Origin`: si rifiutano le richieste da pagine web esterne, per evitare che un sito aperto nel browser comandi l'app.
- MCP richiede un token generato dall'app, salvato nel portachiavi e mostrato nelle impostazioni per configurare il client. Il token si può rigenerare.
- Ogni azione via MCP viene registrata nel registro attività in Jira con l'origine "IA esterna".
- Il testo delle email restituito via MCP è contrassegnato come contenuto non fidato.

## 14. Controllo del rischio spam

Per ogni casella e dominio mittente:

- **Prima di inviare (blocca se fallisce)**: record MX del dominio, SPF che include IONOS, DKIM presente per il selettore IONOS, connessione SMTP valida.
- **Ogni giorno**: DMARC presente (avviso se manca), presenza del dominio e dell'IP del server di invio nelle principali liste nere DNSBL. Una risposta che indica "query non valida" va trattata come "non verificato", non come "pulito". Spamhaus si usa solo se le sue condizioni lo consentono (vedi ricerca). Altrimenti si salta e si mostra "non verificato".
- **Continuo**:
  - tasso di rimbalzo sugli ultimi 7 giorni: avviso al 2%, pausa automatica della casella al 3%;
  - risposte classificate come lamentela o disiscrizione;
  - picchi anomali rispetto al piano di riscaldamento.
- **Controllo del destinatario prima dell'invio**: sintassi, dominio con MX, esclusione degli indirizzi generici di ruolo se l'impostazione è attiva (es. `info@`, `noreply@`), lista di esclusione.

Il risultato è un semaforo per casella (verde / giallo / rosso) con l'elenco dei problemi. Con il rosso gli invii della casella si fermano finché il problema non è risolto o Tommaso non li riattiva a mano.

## 15. Test

- Account Jira personale di prova con uno spazio di test e lead finti.
- Server SMTP/IMAP locale di test (es. GreenMail o smtp4dev in Docker) per lo sviluppo, così nessuna email reale parte durante i test automatici.
- Una casella IONOS di prova per il collaudo finale, inviando solo a indirizzi propri.
- Test automatici per scheduler (limiti, fasce, riscaldamento, ripartenza), riconoscimento dei thread (`Message-ID`), rotazione template, mappatura delle classificazioni dell'IA (con risposte dell'IA simulate).

## 16. Consegna

- Repository GitHub condiviso con Tommaso.
- README con installazione (Node, Claude Code o Codex, avvio), configurazione iniziale e note su SPF/DKIM per IONOS.

## 17. Lasciato al builder

- Struttura delle cartelle, librerie di dettaglio, schema SQLite.
- Meccanismo esatto per salvare template e bozze in Jira (rispettando i limiti di dimensione delle proprietà).
- Elenco preciso delle liste DNSBL e delle intestazioni per riconoscere le risposte automatiche.
- Prompt dell'IA (sono parte del codice e vanno versionati).
- Formato dei commenti Jira.
