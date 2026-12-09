# Lead Outreach

App locale per Windows (server Fastify + interfaccia React) che invia email commerciali ai lead degli spazi Jira da caselle IONOS: prima email, follow-up, lettura delle risposte ai propri thread, classificazione con l'IA e bozze da approvare. Progettata per **inviare poco e bene**: la priorità è non finire nello spam.

Tutto gira sul tuo PC: il database è un file SQLite locale e le credenziali (token Jira, password IONOS) stanno nel portachiavi di Windows (Gestione credenziali), mai in file. Il documento di design è in `docs/superpowers/specs/2026-12-07-lead-outreach-design.md`.

**Vuoi solo vederla?** Vai a [Prova rapida con dati finti](#prova-rapida-con-dati-finti): 5 minuti, nessun account, nessuna email inviata. Per provarla con Jira e una casella vera, senza rischi, segui [Prova reale sui tuoi indirizzi](#prova-reale-sui-tuoi-indirizzi).

## Come funziona, in breve

1. I lead sono le issue degli spazi Jira (Hermes Casa, Hermes HR, Stilonit, …). Jira resta la fonte di tutto: stato del lead, storico degli invii, bozze, configurazione condivisa.
2. Per ogni lead "da contattare" l'app sceglie a rotazione un template nella lingua del lead e lo invia dalla casella IONOS dello spazio, con limiti giornalieri, fasce orarie, pause casuali tra un invio e l'altro e riscaldamento delle caselle nuove. Primo contatto e follow-up (dopo 4 e 9 giorni lavorativi) partono da soli.
3. L'app legge la posta in arrivo ogni 5 minuti, ma considera **solo le risposte ai propri messaggi**. L'IA locale (Claude Code o Codex) classifica la risposta e scrive una bozza.
4. Le bozze aspettano la tua **approvazione** (anche in blocco). Le conversazioni concluse non ricevono "grazie"; le richieste di chiamata o incontro vengono segnalate e mai gestite in automatico; le richieste di disiscrizione escludono il lead per sempre.
5. Una casella con rimbalzi alti o DNS non a posto (SPF, DKIM, DMARC) viene fermata da sola.

## Requisiti

- **Node.js 22 o successivo** (`node -v`).
- **Claude Code** (consigliato) oppure **Codex**, già installato e autenticato sul PC: l'app lo richiama come riga di comando. I testi delle email passano dai server di Anthropic o OpenAI.
- Un account Jira Cloud con un **token API** (si crea da id.atlassian.com, sezione Sicurezza) e almeno una casella IONOS.
- Per la deliverability leggi `docs/setup-ionos.md`; per gli aspetti legali `docs/legal-note.md`.

## Installazione consigliata (con aggiornamenti automatici)

Serve solo **Node.js 22 o successivo**: niente Git, niente compilazione. Da PowerShell:

```
irm https://raw.githubusercontent.com/Franz-89/lead-outreach/main/scripts/install.ps1 | iex
```

Lo script scarica l'ultima release da GitHub in `%LOCALAPPDATA%\LeadOutreach`, controlla il SHA-256 del pacchetto e crea il collegamento **Lead Outreach** sul desktop. Per far partire l'app anche all'avvio di Windows lancia lo script da una copia del repo con `-Autostart`. Rilanciarlo aggiorna all'ultima versione. Non tocca mai i tuoi dati in `%APPDATA%\lead-outreach`.

Finché lo script non è sul ramo `main`, l'indirizzo sopra non funziona: da una copia del repo esegui `powershell -ExecutionPolicy Bypass -File scripts\install.ps1` (aggiungi `-Autostart` se vuoi).

Avvia l'app dal collegamento e apri **http://localhost:4780**.

### Come funzionano gli aggiornamenti automatici

- Il collegamento avvia un piccolo programma (il launcher) che fa partire l'app e, all'avvio e **ogni 6 ore**, controlla se su GitHub c'è una release più nuova.
- Se l'interruttore "Aggiornamenti automatici" in Configurazione è acceso, scarica il pacchetto, controlla il SHA-256 e passa alla nuova versione **aspettando che l'eventuale invio in corso sia finito**.
- Se la nuova versione non si avvia, il launcher torna da solo alla precedente e non riprova quella versione finché non esce una release più nuova (rollback).
- Prima di ogni cambio di versione il database viene copiato in `%APPDATA%\lead-outreach\backups`.
- Da Configurazione puoi vedere la versione in uso, spegnere gli aggiornamenti automatici e premere "Controlla ora".

### Passare da un'installazione con `git clone`

I dati sono condivisi (stanno in `%APPDATA%\lead-outreach`): basta **fermare la vecchia app** (`Ctrl+C`), eseguire lo script qui sopra e avviare dal nuovo collegamento. Due copie non devono girare insieme sullo stesso PC. La vecchia cartella si può cancellare quando tutto funziona.

### Pubblicare un aggiornamento (per chi mantiene il progetto)

```
npm version patch   # oppure minor
git push --follow-tags
```

`npm version` aggiorna `package.json` e crea il tag `vX.Y.Z`; il push del tag fa partire il workflow `Release`, che esegue i test, compila un unico pacchetto Windows (valido per qualsiasi Node 22 o successivo) e pubblica la release su GitHub. Un tag con un trattino (per esempio `v0.0.0-test`) diventa una pre-release, che gli utenti non ricevono.

## Installazione per sviluppatori (git clone)

Serve anche **Git**. Da PowerShell, nella cartella dove vuoi il progetto:

```
git clone https://github.com/Franz-89/lead-outreach.git
cd lead-outreach
npm ci
npm run build
```

`npm run build` compila l'interfaccia e il server in `dist/`. Serve anche per il ponte MCP (vedi sotto).

Se `npm ci` fallisce con errori di `node-gyp` su `better-sqlite3` ("find VS", Visual Studio non trovato), il pacchetto contiene già i binari precompilati per Windows e non serve compilare nulla: usa `npm ci --ignore-scripts`.

## Avvio

```
npm start
```

Poi apri **http://localhost:4780**. Per cambiare porta imposta la variabile `PORT`; per spostare i dati imposta `LEAD_OUTREACH_DATA_DIR` (vedi `.env.example`: l'app legge solo le variabili d'ambiente, non il file `.env`).

L'app invia e legge la posta **solo mentre è aperta**: al riavvio riprende dalla coda e ricalcola gli orari. Per fermarla premi `Ctrl+C` nella finestra di PowerShell.

## Prova rapida con dati finti

Per vedere l'interfaccia e il flusso senza toccare nulla di reale. Dopo l'installazione:

```
npm run dev:mock
```

Apri **http://localhost:5173** (in questa modalità l'interfaccia è sulla porta 5173, non 4780). Un riquadro nella console conferma "MODALITA' MOCK".

- Ci sono tre spazi finti (Hermes Casa, Hermes HR, Stilonit) con lead, conversazioni, bozze da approvare, coda di invio, template e semafori di salute già pronti.
- Puoi approvare, modificare e scartare bozze, mettere in pausa uno spazio, cambiare impostazioni e provare la procedura guidata.
- **Non parte nessuna email**, non c'è IA vera (le risposte sono simulate) e non si usa il portachiavi. I dati stanno in una cartella temporanea e si azzerano a ogni avvio.

Per fermarla: `Ctrl+C`.

## Configurazione iniziale

Alla prima apertura parte la procedura guidata (**Configurazione**), in sei passi. Ogni passo si salva da solo e puoi riprendere in qualsiasi momento.

1. **Jira**: indirizzo del sito, email, token API; pulsante di test della connessione.
2. **IA**: scegli Claude Code o Codex e verifica che il comando risponda.
3. **Caselle IONOS**: indirizzo, nome del mittente, password, data di inizio uso (serve al piano di riscaldamento). I server sono precompilati (`smtp.ionos.it`, `imap.ionos.it`).
4. **Spazi**: scegli gli spazi Jira da usare e per ciascuno azienda, casella mittente e lingua predefinita. Ogni spazio deve essere un progetto **gestito dall'azienda** (company-managed): i progetti gestiti dal team non sono supportati e la preparazione li rifiuta con un messaggio chiaro.
5. **Preparazione**: l'app mostra i campi personalizzati e l'issue di configurazione che le servono, e le schermate del progetto a cui aggiungerà i campi; crea e aggiunge tutto solo all'ultimo passo, dopo la tua conferma. Se un campo esiste già, lo usa; se è già su una schermata, non lo tocca. Aggiungere i campi alle schermate richiede i **permessi di amministratore Jira**: senza, Jira rifiuta la modifica e l'app te lo dice, indicando quali schermate sono state aggiornate.
6. **Mappatura dei campi**: quale campo dell'issue contiene email, nome, cognome, azienda, lingua e provenienza del lead.

Prima di inviare qualunque cosa:

- configura SPF, DKIM e DMARC del dominio e rispetta il riscaldamento (`docs/setup-ionos.md`);
- controlla la pagina **Salute casella** dello spazio: con il semaforo rosso gli invii della casella sono fermi;
- genera o scrivi i **Template** dello spazio e rivedili.

Sezioni di ogni spazio: Conversazioni, Lead, Coda di invio, Template, Salute casella, Impostazioni.

## Quali lead vengono contattati

L'app contatta solo le issue che hai segnato tu. Un'issue senza il campo **Outreach stato** non riceve nulla, a meno che non corrisponda al filtro dello spazio (vedi sotto). Così nessuna issue finisce in un invio per sbaglio.

Due modi per segnare i lead:

- **Campo Outreach stato = "da contattare".** Impostalo sulle singole issue oppure su molte insieme con la modifica in blocco di Jira: cerca le issue, poi **Strumenti** (o "...") → **Modifica in blocco** → seleziona le issue → **Modifica issue** → campo **Outreach stato** → "da contattare" → conferma.
- **Filtro JQL dello spazio.** In **Impostazioni** dello spazio, sezione "Lead da contattare", puoi indicare un filtro JQL, per esempio `labels = da-contattare`. Le issue senza Outreach stato che corrispondono al filtro vengono contattate. Il filtro vale solo dentro lo spazio e l'app lo verifica con Jira quando lo salvi e di nuovo prima di ogni primo contatto. Se lo lasci vuoto, contano solo le issue con "da contattare".

## Prova reale sui tuoi indirizzi

Per provare tutto il giro vero (Jira, invio, risposta, bozza) **scrivendo solo a te stesso**. Non usare gli spazi Jira veri: i primi contatti partono senza approvazione.

**Cosa ti serve**

- Uno **spazio Jira di prova** (per esempio con chiave `TEST`), separato da Hermes Casa, Hermes HR e Stilonit. Deve essere un progetto **gestito dall'azienda** (company-managed), non gestito dal team.
- Un account Jira con i **permessi di amministratore**: il passo di preparazione aggiunge i campi dell'app alle schermate del progetto.
- Il campo che contiene l'email del lead (per esempio **Email lead**), se lo crei tu, va **associato alle schermate del progetto** al momento della creazione: la procedura guidata di creazione dei campi personalizzati di Jira lo propone. Senza, Jira può rifiutare di scriverlo con l'errore «It is not on the appropriate screen».
- Una **casella IONOS** con SPF, DKIM e DMARC già configurati (`docs/setup-ionos.md`). Se il controllo DNS non passa, la casella resta bloccata e non parte nulla: è voluto.
- Due o tre **indirizzi tuoi** (per esempio un Gmail e un Outlook) che faranno da lead.
- Claude Code installato e autenticato (`claude` deve rispondere in PowerShell).

**Passi**

1. Avvia l'app con una cartella dati separata, così la prova non si mescola con l'uso vero:

   ```
   $env:LEAD_OUTREACH_DATA_DIR = "$HOME\lead-outreach-prova"
   npm start
   ```

   Apri http://localhost:4780.
2. Nella procedura guidata collega Jira e la casella, e alla voce **Spazi** scegli **solo lo spazio di prova**. Completa preparazione e mappatura dei campi.
3. Crea 10 lead finti che puntano ai tuoi indirizzi. In un'altra finestra di PowerShell, nella cartella del progetto, imposta la stessa cartella dati (lo script legge da lì le impostazioni dell'app) e fai prima una prova a secco (non scrive nulla):

   ```
   $env:LEAD_OUTREACH_DATA_DIR = "$HOME\lead-outreach-prova"
   npx tsx scripts/seed-test-jira.ts --space TEST --to tuo.indirizzo@gmail.com,tuo.indirizzo@outlook.it
   ```

   Se l'elenco è giusto, ripeti con `--confirm` alla fine per crearli davvero. Lo script usa le credenziali già salvate dall'app e imposta i lead a "da contattare".
4. Nella scheda **Template** dello spazio genera alcuni template con l'IA e rileggili.
5. Controlla **Salute casella**: deve essere verde. Se è rossa, il motivo è scritto lì (di solito SPF o DKIM: vedi `docs/setup-ionos.md`).
6. Guarda la **Coda di invio**. Le email partono solo nei giorni lavorativi, nelle fasce 09:00–12:00 e 14:30–17:30, con una pausa casuale di 1,5–7 minuti tra due invii. Una casella nuova nella prima settimana invia al massimo 5 email al giorno: la prova è lenta di proposito.
7. Quando ricevi un'email, **rispondi** dal tuo indirizzo. Entro 5 minuti l'app legge la risposta e in **Conversazioni** compare la bozza da approvare. Approvala e controlla che la risposta arrivi nello stesso thread.
8. Prova anche i casi speciali, rispondendo a email diverse:
   - "Grazie, non siamo interessati" → conversazione conclusa, nessuna risposta;
   - "Mi può chiamare domani?" → segnalata come "richiede attenzione", nessuna risposta automatica;
   - il pulsante **Annulla iscrizione** di Gmail o Outlook, oppure una risposta "non scrivetemi più" → lead "disiscritto" ed escluso.
9. Alla fine: ferma l'app (`Ctrl+C`), cancella le issue di prova in Jira e, se vuoi, la cartella `lead-outreach-prova`. Le credenziali restano in Gestione credenziali di Windows, alla voce `lead-outreach`: puoi toglierle da lì.

## Un solo PC invia per ogni spazio

Per ogni spazio Jira solo **un PC alla volta** invia email e legge la posta: quello che ha l'**incarico di invio** (Impostazioni dello spazio, sezione "Incarico di invio"). Gli altri PC vedono tutto, approvano le bozze e modificano template e impostazioni.

- L'incarico è un contratto a tempo, salvato in Jira e rinnovato mentre l'app è aperta.
- Un altro PC lo prende da solo solo **15 minuti dopo la scadenza**, oppure subito se il PC attuale lo rilascia dalle sue impostazioni ("Rilascia l'incarico"); l'altro PC poi usa "Prendi l'incarico".
- Un PC che ha rilasciato l'incarico non lo riprende da solo.

## Bozze e modalità automatica

Di default ogni risposta dell'IA diventa una **bozza** nella lista "Da approvare": puoi modificarla, approvarla (anche in blocco), scartarla o rigenerarla. Le bozze approvate entrano nella coda e rispettano limiti e fasce orarie.

La **modalità automatica** (Impostazioni dello spazio) è spenta di default. Se la attivi, l'app invia da sola le risposte ai lead quando l'IA le giudica sicure. Anche così:

- le conversazioni che richiedono una persona (chiamata, incontro) non ricevono mai una risposta automatica;
- se nel testo compaiono parole come "chiamare" o "incontro" l'app crea solo una bozza;
- le risposte in una lingua senza elenco di parole di sicurezza non partono in automatico.

## Collegare un'IA desktop (MCP)

L'app espone un server MCP su `http://127.0.0.1:4780/mcp` (accessibile solo da questo PC, con token Bearer). Il token è generato dall'app, salvato nel portachiavi e mostrato nella scheda **Impostazioni** di uno spazio, sezione "Collegamento a un'IA desktop", dove si può anche rigenerare (poi vanno riconfigurati i client). Quella sezione offre i comandi pronti da copiare:

- **Claude Code**: `claude mcp add --transport http lead-outreach http://127.0.0.1:4780/mcp --header "Authorization: Bearer <token>"`
- **Codex**: blocco `[mcp_servers.lead-outreach]` in `~/.codex/config.toml` con `bearer_token_env_var = "LEAD_OUTREACH_MCP_TOKEN"`, e la variabile d'ambiente con il token.
- **Claude Desktop** (accetta solo processi locali): usa il ponte stdio `lead-outreach-mcp`, cioè il file compilato `dist/server/mcp/bridge.js`. Esegui prima `npm run build`, poi in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "lead-outreach": {
      "command": "node",
      "args": ["<cartella del progetto>/dist/server/mcp/bridge.js"],
      "env": {
        "LEAD_OUTREACH_MCP_URL": "http://127.0.0.1:4780/mcp",
        "LEAD_OUTREACH_MCP_TOKEN": "<token>"
      }
    }
  }
}
```

L'app deve essere in esecuzione. Il testo delle email restituito via MCP è contrassegnato come non fidato. Ogni azione via MCP è registrata in Jira come "via IA esterna (MCP)".

## Webhook in uscita

Per n8n, Make o script propri: nella scheda Impostazioni di uno spazio, sezione "Webhook in uscita". Sono **spenti di default**. Ogni richiesta è un POST firmato HMAC-SHA256 con l'intestazione `X-LeadOutreach-Signature: sha256=…`. Eventi: `draft.created`, `conversation.needs_attention`, `conversation.concluded`, `lead.unsubscribed`, `lead.bounced`, `mailbox.blocked`, `mailbox.unblocked`. Il contenuto ha solo identificativi, stato e collegamenti, mai il testo delle email. Se una consegna fallisce viene ritentata dopo 1, 10 e 60 secondi (4 richieste in totale).

## Limiti noti / sicurezza

- **Sandbox di Codex.** La sandbox in sola lettura di Codex può comunque leggere file indicati con percorso assoluto. Per questo il provider consigliato e predefinito è **Claude Code**, richiamato senza strumenti. L'analisi delle email con l'IA produce solo bozze, e l'invio automatico è spento di default.
- **Approvazione da IA esterna.** Se attivi `allowExternalApproval` ("Consenti approvazione da IA esterna", spenta di default), un'IA desktop collegata via MCP può approvare bozze, quindi far partire email. Il testo delle email è non fidato: resta un rischio residuo di prompt injection. Ti consigliamo di lasciarla spenta. Anche attiva, le conversazioni "richiede attenzione" e le bozze fermate da un controllo di sicurezza (per esempio una richiesta di chiamata) non si approvano via MCP, e limiti e fasce orarie restano.
- **Node e ponte MCP.** Serve Node >= 22. Il ponte stdio è `dist/server/mcp/bridge.js` (bin `lead-outreach-mcp`): prima `npm run build`.
- **Risposte.** Le risposte a un lead che ci ha scritto possono partire lo stesso giorno del primo contatto; rispettano comunque fasce orarie, tetti giornaliero e orario e la pausa tra invii. I primi contatti a freddo e i follow-up non colpiscono mai lo stesso indirizzo due volte nello stesso giorno.
- **Webhook.** Spenti di default, firmati HMAC, ritentati dopo 1, 10 e 60 secondi (4 richieste in tutto).
- **Spazi.** Un solo PC per spazio invia e legge la posta (incarico a tempo, vedi sopra).
- **Casella condivisa tra spazi.** Se due spazi inviano dalla stessa casella, fai tenere l'incarico di entrambi allo stesso PC. Un PC che prende l'incarico ricostruisce da Jira gli invii degli ultimi 7 giorni, ma solo quelli del proprio spazio.
- **Limiti per spazio, non per casella.** Limite giornaliero, tetto rigido, fasce orarie e riscaldamento si configurano per spazio. Gli invii del giorno e dell'ora e la pausa tra due invii si contano sulla casella, ma ogni spazio li confronta con i propri limiti: se due spazi sulla stessa casella hanno limiti diversi, in pratica vale il più alto. Dai a questi spazi gli stessi limiti.
- **Disiscrizioni.** Chi chiede di non essere più contattato finisce nella lista di esclusione dello spazio e il lead passa allo stato "disiscritto". Non viene aggiunta un'etichetta Jira.
- **Controllo continuo del rischio spam.** Del controllo continuo previsto (spec §14) c'è solo il tasso di rimbalzo sugli ultimi 7 giorni: avviso al 2%, pausa della casella al 3% (anche con meno di 20 invii, se i rimbalzi sono almeno 3). Il conteggio di lamentele e disiscrizioni e il confronto con il piano di riscaldamento non sono implementati.
- **Sicurezza locale.** Il server ascolta solo su `127.0.0.1` e rifiuta richieste con `Host` o `Origin` non locali. L'eccezione `LEAD_OUTREACH_DEV=1` (impostata da `npm run dev`) serve solo allo sviluppo: non usarla nell'uso normale.
- **SPF/DKIM di IONOS non confermati.** I valori attesi dal controllo di salute (include SPF e selettori DKIM) non sono stati confermati su un account IONOS reale: vedi `docs/setup-ionos.md`.
- **Aspetti legali.** Il cold email B2B in Italia e nell'UE ha rischi legali: vedi `docs/legal-note.md`. Non è consulenza legale.

## Sviluppo

- `npm run dev:mock`: avvia server e interfaccia (Vite) con dati Jira finti, senza posta, IA né portachiavi (imposta `MOCK=1` e `LEAD_OUTREACH_DEV=1`; rifiutato con `NODE_ENV=production`).
- `npm run dev`: sviluppo con servizi reali.
- `npm test`, `npm run test:integration` (usa `docker-compose.test.yml` con un server di posta di prova), `npm run typecheck`, `npm run lint`.
