# Lead Outreach

App locale per Windows (server Fastify + interfaccia React) che invia email commerciali ai lead degli spazi Jira da caselle IONOS: prima email, follow-up, lettura delle risposte ai propri thread, classificazione con l'IA e bozze da approvare. Progettata per **inviare poco e bene**: la priorità è non finire nello spam.

Tutto gira sul tuo PC: il database è un file SQLite locale e le credenziali (token Jira, password IONOS) stanno nel portachiavi di Windows (Gestione credenziali), mai in file. Il documento di design è in `docs/superpowers/specs/2026-12-07-lead-outreach-design.md`.

## Requisiti

- **Node.js 22 o successivo** (`node -v`).
- **Claude Code** (consigliato) oppure **Codex**, già installato e autenticato sul PC: l'app lo richiama come riga di comando. I testi delle email passano dai server di Anthropic o OpenAI.
- Un account Jira Cloud con un **token API** (si crea da id.atlassian.com, sezione Sicurezza) e almeno una casella IONOS.
- Per la deliverability leggi `docs/setup-ionos.md`; per gli aspetti legali `docs/legal-note.md`.

## Installazione

```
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

L'app invia e legge la posta **solo mentre è aperta**: al riavvio riprende dalla coda e ricalcola gli orari.

## Configurazione iniziale

Alla prima apertura parte la procedura guidata (**Configurazione**), in sei passi. Ogni passo si salva da solo e puoi riprendere in qualsiasi momento.

1. **Jira**: indirizzo del sito, email, token API; pulsante di test della connessione.
2. **IA**: scegli Claude Code o Codex e verifica che il comando risponda.
3. **Caselle IONOS**: indirizzo, nome del mittente, password, data di inizio uso (serve al piano di riscaldamento). I server sono precompilati (`smtp.ionos.it`, `imap.ionos.it`).
4. **Spazi**: scegli gli spazi Jira da usare e per ciascuno azienda, casella mittente e lingua predefinita.
5. **Preparazione**: l'app mostra i campi personalizzati e l'issue di configurazione che le servono; li crea solo all'ultimo passo, dopo la tua conferma. Se un campo esiste già, lo usa.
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
