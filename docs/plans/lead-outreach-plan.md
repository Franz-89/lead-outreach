# Lead Outreach — piano di implementazione

> **Per gli agenti:** SUB-SKILL RICHIESTA: superpowers:subagent-driven-development (consigliata) o superpowers:executing-plans, un task alla volta. I passi usano le checkbox (`- [ ]`).

**Obiettivo:** app locale (Node + interfaccia web su `localhost`) che legge i lead dagli spazi Jira, invia prima email e follow-up a ritmo prudente dalle caselle IONOS, legge solo le risposte ai propri thread e, con l'IA via Claude Code o Codex, le classifica e prepara bozze da approvare.

**Architettura:** un solo processo Fastify serve l'API e l'interfaccia React. Jira è la fonte centrale: campi personalizzati sui lead e un'issue di configurazione per spazio che conserva, nelle proprietà, configurazione, template, esclusioni e incarico di invio. SQLite locale fa da cache, coda e registro tecnico. I segreti stanno nel portachiavi del sistema.

**Tecnologie:** Node 22 LTS, TypeScript 5 (ESM), Fastify 5, React 19 + Vite, better-sqlite3 + drizzle-orm, nodemailer, imapflow, mailparser, luxon, date-holidays, @napi-rs/keyring, zod, vitest, msw (finto Jira), GreenMail in Docker (finti SMTP/IMAP per i test di integrazione).

**Spec:** `docs/superpowers/specs/2026-12-07-lead-outreach-design.md` (+ `docs/research/deliverability.md`)

## Vincoli globali

- Il server ascolta solo su `127.0.0.1`. Porta predefinita `4780`.
- Segreti (token Jira, password IONOS) solo nel portachiavi, servizio `lead-outreach`. Mai in SQLite, file, Jira o log.
- Fuso orario di tutto lo scheduling: `Europe/Rome`. Festività: Italia (`date-holidays`, paese `IT`).
- Valori predefiniti per casella: 20 email al giorno a regime (tetto rigido 40). Riscaldamento a settimane 5 → 8 → 12 → 16 → 20. Pausa casuale 90–420 s. Fasce lun–ven 09:00–12:00 e 14:30–17:30. 1 destinatario per email. Follow-up massimo 2, dopo 4 e 9 giorni lavorativi dall'email precedente. Tetto orario IONOS in base all'età della casella: 50 (giorni 0–7), 100 (8–14), 400 (15–30), 500 (oltre 30).
- Soglie antispam: rimbalzi sugli ultimi 7 giorni, avviso al 2% e pausa della casella al 3%.
- Formato `Message-ID`: `<lo.{26 caratteri casuali base32}@{dominio mittente}>`.
- Prefisso di tutte le proprietà Jira: `lead-outreach.`. Etichetta dell'issue di configurazione: `lead-outreach-config`.
- Modalità automatica spenta di default. `richiede_persona` non invia mai nulla.
- IA richiamata solo come riga di comando (`claude -p` o `codex exec`), senza strumenti, in una cartella temporanea vuota, con il testo delle email delimitato come dati.
- Codice, commenti e commit in inglese. Testi dell'interfaccia in italiano.
- Nessun test automatico invia email reali né scrive su un Jira reale.

## Punti critici da presidiare

1. **App chiusa per giorni e poi riaperta:** non deve partire una raffica di invii arretrati. La coda si ricalcola e valgono i limiti del giorno. Test nel Task 4.4.
2. **Dato mancante nel lead** (email vuota o non valida, nome assente): il lead viene saltato o si usa il testo di ripiego. Non deve mai partire `{nome}` letterale. Test nel Task 5.1.
3. **Stesso indirizzo in due spazi o due lead:** lo stesso destinatario non riceve due email nello stesso giorno, da nessuna casella. Test nel Task 4.4.
4. **Jira irraggiungibile o token scaduto durante l'invio:** se il segno "invio in corso" non si scrive, l'email non parte. Test nel Task 4.4.
5. **Risposta molto lunga o in lingua diversa dalla prima email:** il thread si tronca (citazioni rimosse, massimo 12.000 caratteri) e l'analisi funziona lo stesso. Test nel Task 6.3.

---

## Fase 0 — Preparazione (Francesco)

- [ ] Creare un account Jira Cloud personale di prova, con uno spazio di test e 10 lead finti (indirizzi propri o `@example.com`)
- [ ] Generare un token API Jira per l'account di prova
- [ ] Studiare la struttura reale dei lead negli spazi di Hermes Casa, Hermes HR e Stilonit (tipi di issue, campi, stati) e annotarla in `docs/research/jira-leads.md`
- [ ] Avere una casella IONOS di prova per il collaudo
- [ ] Installare Node 22 LTS, Docker Desktop e almeno uno tra Claude Code e Codex autenticati

## Fase 1 — Fondamenta

### Task 1.1: Scheletro del progetto

**File:**
- Crea: `package.json`, `tsconfig.json`, `vite.config.ts`, `vitest.config.ts`, `.gitignore`, `.editorconfig`, `.gitattributes` (`* text=auto eol=lf`), `src/server/index.ts`, `src/server/app.ts`, `src/web/index.html`, `src/web/main.tsx`, `src/web/App.tsx`
- Test: `tests/server/app.test.ts`

**Interfacce:**
- Produce: `buildApp(deps: AppDeps): Promise<FastifyInstance>` in `src/server/app.ts`. `AppDeps` cresce nei task successivi. `GET /api/health` restituisce `{ ok: true, version: string }`.
- Script npm: `dev` (server con tsx in watch + Vite), `build`, `start` (server che serve `dist/web`), `test`, `test:integration`, `typecheck`, `lint`.

- [x] **Passo 1:** test `GET /api/health returns ok` con `app.inject`: status 200, `body.ok === true`
- [x] **Passo 2:** eseguire `npm test` → FALLISCE (modulo mancante)
- [x] **Passo 3:** implementare `buildApp` e `index.ts`. `index.ts` ascolta su `127.0.0.1:${PORT ?? 4780}` e in produzione serve `dist/web` con `@fastify/static`
- [x] **Passo 4:** `npm test` e `npm run typecheck` → PASSANO. `npm run dev` apre una pagina vuota "Lead Outreach" su `http://localhost:5173`
- [x] **Passo 5:** commit `chore: scaffold server and web app`

### Task 1.2: Impostazioni locali, identità del PC e segreti

**File:**
- Crea: `src/server/config/paths.ts`, `src/server/config/machine.ts`, `src/server/config/secrets.ts`, `src/server/config/local-settings.ts`
- Test: `tests/server/config/*.test.ts`

**Interfacce:**
- Produce:
  - `dataDir(): string`: `%APPDATA%\lead-outreach` su Windows, `~/Library/Application Support/lead-outreach` su macOS; sovrascrivibile con `LEAD_OUTREACH_DATA_DIR`
  - `getMachine(): { id: string; name: string }`: id UUID creato al primo avvio e salvato in `dataDir()/machine.json`; name = hostname
  - `SecretStore` con `get(key: string): Promise<string|null>`, `set(key, value)`, `delete(key)`; chiavi `jira-token`, `mailbox:{address}`; implementazione `KeyringSecretStore` e `MemorySecretStore` per i test
  - `LocalSettings` (zod): `{ jira?: { baseUrl: string; email: string }; ai: { provider: 'claude'|'codex' }; mailboxes: MailboxLocal[] }`, dove `MailboxLocal = { address; displayName; smtpHost; smtpPort; imapHost; imapPort; firstUseDate: string /* ISO date */ }`. Caricamento e salvataggio in `dataDir()/settings.json`. Valori IONOS predefiniti: `smtp.ionos.it:465`, `imap.ionos.it:993`

- [x] **Passo 1:** test: `getMachine` restituisce lo stesso id a due chiamate e uno diverso con un `dataDir` diverso; `MemorySecretStore` set/get/delete; `loadSettings` su file assente restituisce i valori predefiniti; un file con password nei campi viene rifiutato da zod (`strict`)
- [x] **Passo 2:** eseguire i test → FALLISCONO
- [x] **Passo 3:** implementare
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: add local settings, machine identity and secret store`

### Task 1.3: Database locale

**File:**
- Crea: `src/server/db/schema.ts`, `src/server/db/index.ts`, `drizzle.config.ts`, `drizzle/` (migrazioni generate)
- Test: `tests/server/db/db.test.ts`

**Interfacce:**
- Produce: `openDb(file: string | ':memory:'): Db`, che applica le migrazioni all'apertura. Tabelle:
  - `leads_cache(issueKey PK, spaceKey, email, firstName, lastName, company, language, source, outreachStatus, nextSendAt, threadMessageIds JSON, updatedAt)`
  - `send_log(id PK, mailbox, spaceKey, issueKey, recipient, messageId UNIQUE, kind 'first'|'followup1'|'followup2'|'reply', templateId NULL, sentAt, result 'sent'|'claimed'|'failed')`
  - `inbound_log(id PK, mailbox, uid, messageId UNIQUE, issueKey NULL, kind 'reply'|'bounce'|'autoreply'|'unsubscribe'|'ignored', receivedAt, processedAt)`
  - `queue(id PK, spaceKey, issueKey, kind, dueAt, payload JSON, state 'pending'|'claimed'|'done'|'cancelled')`
  - `health_checks(id PK, mailbox, domain, check, status 'ok'|'warn'|'fail'|'unknown', detail, checkedAt)`
  - `ui_seen(spaceKey, issueKey, seenAt)` per i badge "novità"

- [x] **Passo 1:** test: `openDb(':memory:')` crea tutte le tabelle; un secondo insert con lo stesso `send_log.messageId` lancia errore
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** scrivere lo schema e generare la migrazione con `drizzle-kit generate`
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: add local sqlite schema`

## Fase 2 — Jira

### Task 2.1: Client Jira

**File:**
- Crea: `src/server/jira/client.ts`, `src/server/jira/types.ts`
- Test: `tests/server/jira/client.test.ts` (msw)

**Interfacce:**
- Produce: `class JiraClient(baseUrl: string, email: string, token: string)` con:
  - `myself(): Promise<{ accountId; displayName }>`
  - `listSpaces(): Promise<{ key; name; id }[]>` (`/rest/api/3/project/search`, paginato)
  - `search(jql: string, fields: string[]): AsyncIterable<JiraIssue>` (`/rest/api/3/search/jql`, paginazione con `nextPageToken`)
  - `getIssue(key, fields)`, `updateFields(key, fields)`, `addComment(key, adfBody)`, `addLabels(key, labels)`, `removeLabels(key, labels)`
  - `getProperty<T>(issueKey, propKey): Promise<T|null>`, `setProperty(issueKey, propKey, value)`, `deleteProperty`
  - `listFields()`, `createField(def)`, `createIssue(spaceKey, issueType, summary, labels)`
- Errori: `JiraAuthError` (401/403), `JiraRateLimitError` (429, con `retryAfterMs`), `JiraError`. Su 429 ritenta fino a 3 volte rispettando `Retry-After`. Con 5xx ritenta una volta.

- [x] **Passo 1:** test con msw:
  - l'autenticazione Basic usa `email:token` in base64;
  - `search` attraversa 2 pagine;
  - un 429 con `Retry-After: 1` viene ritentato e poi riesce;
  - un 401 lancia `JiraAuthError`;
  - `setProperty` con un valore oltre 32.768 byte lancia `JiraError('property too large')` prima della chiamata
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare con `fetch` nativo
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: add jira client`

### Task 2.2: Configurazione condivisa dello spazio

**File:**
- Crea: `src/server/jira/space-config.ts`, `src/server/jira/chunked-property.ts`
- Test: `tests/server/jira/space-config.test.ts`

**Interfacce:**
- Consuma: `JiraClient`
- Produce:
  - `SpaceConfig` (zod):

    ```
    {
      spaceKey;
      company;
      mailbox;          // indirizzo
      defaultLanguage;  // ISO 639-1
      autoMode: boolean;  // false di default
      limits: {
        dailyCap = 20; hardCap = 40;
        warmup = [5, 8, 12, 16, 20];
        delaySec = [90, 420];
        windows = [['09:00','12:00'], ['14:30','17:30']];
        followUpDays = [4, 9];
      };
      fieldMap: FieldMap;
      skipRoleAddresses: boolean = true;
      offer: string;  // descrizione dell'offerta e del tono per l'IA
    }
    ```

  - `FieldMap`: `{ email; firstName?; lastName?; company?; language?; country?; source?; outreachStatus; nextSendAt; threadIds; draftState }`, con i nomi degli id dei campi Jira
  - `findOrCreateConfigIssue(client, spaceKey): Promise<string>`: cerca con `labels = lead-outreach-config`; se manca la crea con summary `[Lead Outreach] Configurazione`
  - `readSpaceConfig(client, spaceKey)` e `writeSpaceConfig(client, spaceKey, cfg)`: proprietà `lead-outreach.config`
  - `readChunked<T>(client, issueKey, baseKey): Promise<T[]>` e `writeChunked<T>(client, issueKey, baseKey, items: T[], perChunk = 20)`: proprietà `{baseKey}.0..n` più `{baseKey}.meta` con `{ chunks: n }`; rimuove i blocchi in eccesso
  - `ExclusionList`: `readExclusions` / `addExclusion(client, spaceKey, { address; reason: 'unsubscribe'|'bounce'|'manual'; at })`, salvata con `writeChunked` in `lead-outreach.exclusions`

- [x] **Passo 1:** test (msw, finto Jira in memoria):
  - `writeChunked` di 45 elementi produce 3 blocchi e `meta.chunks === 3`;
  - riscrivendo 10 elementi resta 1 blocco e i blocchi `.1` e `.2` vengono cancellati;
  - `readSpaceConfig` su un'issue senza proprietà restituisce `null`;
  - i valori predefiniti di `limits` corrispondono ai vincoli globali
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: store shared space config in jira properties`

### Task 2.3: Preparazione dello spazio (campi personalizzati)

**File:**
- Crea: `src/server/jira/setup.ts`
- Test: `tests/server/jira/setup.test.ts`

**Interfacce:**
- Produce: `planSpaceSetup(client, spaceKey): Promise<SetupPlan>` e `applySpaceSetup(client, plan): Promise<FieldMap>`. `SetupPlan` = elenco dei campi da creare e di quelli esistenti da riusare, confrontati per nome. Campi gestiti dall'app:

  | Campo | Tipo |
  |---|---|
  | `Outreach stato` | select: `da contattare`, `invio in corso`, `primo contatto inviato`, `follow-up 1`, `follow-up 2`, `nessuna risposta`, `in conversazione`, `da approvare`, `richiede attenzione`, `conclusa`, `disiscritto`, `rimbalzato` |
  | `Outreach prossimo invio` | datetime |
  | `Outreach lingua` | text |
  | `Outreach provenienza` | text |
  | `Outreach thread` | textarea |

  Lo stato della bozza vive in `Outreach stato` = `da approvare`, mentre il testo della bozza sta nella proprietà `lead-outreach.draft` del lead.
- Nota: aggiungere i campi alla schermata dello spazio richiede passi manuali in Jira. `planSpaceSetup` li elenca come istruzioni testuali per l'interfaccia.

- [x] **Passo 1:** test:
  - con 2 campi già esistenti con lo stesso nome, il piano li riusa e ne crea 3;
  - `applySpaceSetup` restituisce un `FieldMap` con 5 id;
  - `planSpaceSetup` non scrive nulla (nessuna richiesta POST)
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: plan and apply jira space setup`

### Task 2.4: Lettura dei lead e registro attività

**File:**
- Crea: `src/server/jira/leads.ts`, `src/server/jira/activity.ts`, `src/server/jira/adf.ts`
- Test: `tests/server/jira/leads.test.ts`, `tests/server/jira/activity.test.ts`

**Interfacce:**
- Consuma: `JiraClient`, `SpaceConfig`, `Db`
- Produce:
  - `Lead` = `{ issueKey; spaceKey; email; firstName?; lastName?; company?; language?; country?; source?; status: OutreachStatus; nextSendAt?: string; threadIds: string[] }`
  - `syncLeads(client, cfg, db): Promise<{ added; updated }>`: JQL `project = {key} AND labels != lead-outreach-config`, aggiorna `leads_cache`. Un lead senza `Outreach stato` diventa `da contattare` solo se ha un'email
  - `setLeadStatus(client, cfg, issueKey, status, extra?: { nextSendAt?; threadIds? })`
  - `logActivity(client, issueKey, entry: { direction: 'out'|'in'; at; subject; body; messageId; note? })`: commento ADF con intestazione `[Lead Outreach] Inviata` o `[Lead Outreach] Ricevuta`, e corpo troncato a 5.000 caratteri
  - `logActivity` scrive anche i dati in forma leggibile dalla macchina, in un pannello ADF di tipo `info`, per ricostruire `send_log` da Jira: `readActivity(client, issueKey): Promise<ActivityEntry[]>`

- [x] **Passo 1:** test:
  - `syncLeads` mappa i campi tramite `fieldMap`, salta l'issue di configurazione e salta un lead senza email (contato in `skipped`);
  - un roundtrip `logActivity` → `readActivity` restituisce gli stessi `messageId`, `direction` e `at`
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: sync leads and log activity to jira`

## Fase 3 — Posta

### Task 3.1: Composizione e invio

**File:**
- Crea: `src/server/mail/message-id.ts`, `src/server/mail/compose.ts`, `src/server/mail/smtp.ts`
- Test: `tests/server/mail/compose.test.ts`, `tests/integration/smtp.int.test.ts`

**Interfacce:**
- Produce:
  - `newMessageId(domain: string): string`, nel formato dei vincoli globali
  - `isOurMessageId(id: string): boolean`, che riconosce `<lo.` + 26 caratteri base32 + `@`
  - `composeEmail(input: { from: { address; name }; to: string; subject: string; text: string; inReplyTo?: string; references?: string[]; unsubscribeSubject: string }): { raw: Buffer; messageId: string }`, generato con `MailComposer` di nodemailer. Contenuto:
    - parte testo più una parte HTML minima, ottenuta convertendo i paragrafi in `<p>`;
    - `List-Unsubscribe: <mailto:{from}?subject={unsubscribeSubject}>`;
    - nessun tracciamento e nessuna immagine
  - `SmtpSender.send(mailbox: MailboxLocal, password: string, raw: Buffer, envelope): Promise<void>`
- La copia in Inviati la fa il Task 3.2 (`appendToSent`).

- [x] **Passo 1:** test unitari:
  - `newMessageId('hermescasa.example')` rispetta la regex `^<lo\.[a-z2-7]{26}@hermescasa\.example>$`;
  - `composeEmail` con `inReplyTo` produce le intestazioni `In-Reply-To` e `References`;
  - l'intestazione `List-Unsubscribe` è presente;
  - esiste un solo destinatario
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare. Aggiungere `docker-compose.test.yml` con `greenmail/standalone` (porte 3025 SMTP e 3143 IMAP, utenti `test@example.com`)
- [x] **Passo 4:** test unitari → PASSANO. Con `docker compose -f docker-compose.test.yml up -d` e poi `npm run test:integration`, l'invio a GreenMail arriva nella INBOX del destinatario. I test di integrazione vengono saltati se GreenMail non risponde
- [x] **Passo 5:** commit `feat: compose and send email with tracked message ids`

### Task 3.2: Lettura IMAP e classificazione deterministica

**File:**
- Crea: `src/server/mail/imap.ts`, `src/server/mail/inbound.ts`
- Test: `tests/server/mail/inbound.test.ts` (fixture `.eml` in `tests/fixtures/mail/`), `tests/integration/imap.int.test.ts`

**Interfacce:**
- Produce:
  - `ImapMailbox` con:
    - `connect()` e `close()`;
    - `fetchSince(uid: number): AsyncIterable<{ uid; raw: Buffer }>` su INBOX;
    - `appendToSent(raw)` e `appendToDrafts(raw): Promise<number /* uid */>`;
    - `deleteDraft(uid)`.

    Le cartelle si trovano con lo special-use `\Sent` e `\Drafts`, con ripiego sui nomi `Inviati`/`Sent` e `Bozze`/`Drafts`.
  - `classifyInbound(raw: Buffer, knownIds: (id: string) => boolean): Promise<InboundResult>`, con `InboundResult` = `{ kind: 'ignored' } | { kind: 'bounce'; originalMessageId?; recipient? } | { kind: 'autoreply'; inReplyTo; returnDate?: string } | { kind: 'reply'; inReplyTo; messageId; from; subject; text; textTrimmed }`. Regole, in quest'ordine:
    1. **Rimbalzo:** `Content-Type: multipart/report; report-type=delivery-status`, oppure mittente `MAILER-DAEMON` o `postmaster`. Si estrae il `Message-ID` originale dalla parte `message/rfc822` o `text/rfc822-headers`.
    2. **Nostro thread:** se nessun id in `In-Reply-To` o `References` soddisfa `knownIds`, il messaggio è `ignored`.
    3. **Risposta automatica:** `Auto-Submitted` diverso da `no`, oppure `X-Autoreply`, oppure `X-Autorespond`, oppure `Precedence: auto_reply`. Si cerca una data di rientro con una regex per date nel formato `gg/mm(/aaaa)` o `d mese`, in italiano o inglese; se non la trova, `returnDate` resta assente.
    4. **Altrimenti** `reply`. `textTrimmed` toglie le citazioni (righe `>` e blocco da `On ... wrote:` o `Il giorno ... ha scritto:`) e tronca a 12.000 caratteri.
  - La disiscrizione con oggetto uguale a `unsubscribeSubject` è un caso di `reply` con `isUnsubscribe: true`.

- [x] **Passo 1:** test sulle fixture: DSN di IONOS → `bounce` con id originale; risposta fuori sede con `Auto-Submitted: auto-replied` → `autoreply`; email estranea → `ignored`; risposta vera con citazione lunga → `reply` con `textTrimmed` senza la citazione; email con oggetto di disiscrizione → `reply` con `isUnsubscribe`
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare con imapflow e mailparser
- [x] **Passo 4:** test → PASSANO. Integrazione: `appendToDrafts`, `fetchSince` e `deleteDraft` funzionano su GreenMail
- [x] **Passo 5:** commit `feat: read imap and classify inbound mail`

## Fase 4 — Pianificazione degli invii

### Task 4.1: Calendario e fasce orarie

**File:**
- Crea: `src/server/scheduler/calendar.ts`
- Test: `tests/server/scheduler/calendar.test.ts`

**Interfacce:**
- Produce:
  - `isBusinessDay(d: DateTime): boolean`: lun–ven, escluse le festività IT
  - `addBusinessDays(from: DateTime, n: number): DateTime`
  - `nextWindowStart(now: DateTime, windows): DateTime`
  - `isInWindow(now, windows): boolean`

  Tutte le date sono in `Europe/Rome`.

- [x] **Passo 1:** test:
  - `addBusinessDays(ven 2026-12-04, 4)` = ven 2026-12-11 (lun 7, mar 8 Immacolata saltato, mer 9, gio 10, ven 11);
  - `isBusinessDay(2026-12-25) === false`;
  - `nextWindowStart(lun 12:30)` = lun 14:30;
  - `nextWindowStart(ven 18:00)` = lun 09:00;
  - `isInWindow` dopo il cambio dell'ora legale (mar 2027-03-30 09:00 Europe/Rome) è `true`; a Pasquetta (2027-03-29) è `false`
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare con luxon e date-holidays
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: business-day calendar for scheduling`

### Task 4.2: Limiti e riscaldamento

**File:**
- Crea: `src/server/scheduler/limits.ts`
- Test: `tests/server/scheduler/limits.test.ts`

**Interfacce:**
- Produce:
  - `dailyAllowance(firstUseDate: string, today: DateTime, limits): number`: settimana `w = floor(giorni dal primo uso / 7)`, poi `min(warmup[w] ?? dailyCap, dailyCap, hardCap)`
  - `ionosHourlyCap(firstUseDate, now): 50|100|400|500`
  - `canSendNow(state: { sentToday: number; sentLastHour: number; lastSentAt?: DateTime; requiredGapSec: number }, allowance, hourlyCap, now): boolean`
  - `randomGapSec(range: [number, number], rng = Math.random): number`

- [x] **Passo 1:** test:
  - giorno 0 → 5; giorno 7 → 8; giorno 28 → 20; giorno 200 → 20;
  - `dailyCap: 50` → 40 (tetto rigido);
  - `ionosHourlyCap` al giorno 10 → 100;
  - `canSendNow` è falso se `lastSentAt` è più recente di `requiredGapSec`;
  - `randomGapSec` con `rng` a 0 e a 0.999 resta in [90, 420]
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: sending limits and warm-up ramp`

### Task 4.3: Incarico di invio (contratto a tempo)

**File:**
- Crea: `src/server/scheduler/lease.ts`
- Test: `tests/server/scheduler/lease.test.ts`

**Interfacce:**
- Consuma: `JiraClient`, `getMachine`
- Produce: `LeaseManager(client, spaceKey, machine)` con:
  - `tryAcquire(now): Promise<boolean>`: proprietà `lead-outreach.lease` = `{ machineId; machineName; expiresAt }`. Si acquisisce se la proprietà manca, se è nostra, o se è scaduta da più di 15 minuti; dopo la scrittura si attendono 2 s, si rilegge e si conferma che sia ancora nostra;
  - `renew(now)`: estende di 10 minuti, rinnovo ogni 3 minuti;
  - `handOver(toMachineId)`;
  - `release()`;
  - `holder(): Promise<LeaseInfo|null>`

- [x] **Passo 1:** test:
  - due `LeaseManager` su macchine diverse con contratto valido: il secondo ottiene `false`;
  - contratto scaduto da 16 minuti: il secondo lo ottiene;
  - scaduto da 10 minuti: no;
  - se la rilettura mostra un altro `machineId` (scrittura concorrente simulata), `tryAcquire` restituisce `false`
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: per-space sending lease stored in jira`

### Task 4.4: Coda e invio "al massimo una volta"

**File:**
- Crea: `src/server/scheduler/queue.ts`, `src/server/scheduler/sender.ts`, `src/server/scheduler/followups.ts`
- Test: `tests/server/scheduler/sender.test.ts`, `tests/server/scheduler/followups.test.ts`

**Interfacce:**
- Consuma: limiti, calendario, `LeaseManager`, `JiraClient`, `composeEmail`, `SmtpSender`, `ImapMailbox.appendToSent`, `logActivity`, `setLeadStatus`, `readExclusions`, `pickTemplate` e `renderTemplate` (Fase 5), `checkRecipient` e `mailboxBlocked` (Fase 7)
- Produce:
  - `planFollowUp(lastSentAt: DateTime, step: 1|2, followUpDays): DateTime` = `addBusinessDays(lastSentAt, followUpDays[step-1])` spostato al primo inizio di fascia. Lo stesso valore si scrive in `Outreach prossimo invio`
  - `rebuildQueue(db, leads, now)`: ricostruisce `queue` da `leads_cache`.
    - Un lead `da contattare` entra in coda.
    - `primo contatto inviato` o `follow-up 1` con `nextSendAt` già passato entra con `dueAt = now`: non si recupera l'arretrato, valgono i limiti di oggi.
    - Le bozze approvate entrano con priorità.
  - `SendLoop.tick(now): Promise<TickResult>`, eseguito ogni 30 s per ogni spazio di cui il PC ha l'incarico. Prende al massimo una email per casella a tick, in quest'ordine di priorità: risposte approvate, poi follow-up, poi primi contatti. Passi:
    1. Controlli: incarico valido, casella non bloccata, `isInWindow`, `canSendNow`.
    2. Rilegge il lead da Jira. Se lo stato è cambiato, salta.
    3. Ricontrolla l'esclusione e che lo stesso destinatario non abbia ricevuto email oggi da nessuna casella (`send_log`).
    4. Imposta lo stato `invio in corso` e salva il `messageId` previsto in `Outreach thread`. **Se la scrittura fallisce, non invia.**
    5. Invia via SMTP.
    6. Copia l'email in Inviati.
    7. Registra l'attività in Jira con `logActivity`.
    8. Imposta lo stato successivo e il prossimo follow-up.
    9. Scrive in `send_log`.

    Se SMTP fallisce dopo il passo 4, il lead va in `richiede attenzione` con la nota "invio non confermato: controllare Inviati".
  - `recoverClaims(client, cfg)` all'avvio: i lead rimasti in `invio in corso` passano a `richiede attenzione`.
  - Dopo il follow-up 2 senza risposta, al giorno `addBusinessDays(last, 5)`, lo stato diventa `nessuna risposta`.

- [x] **Passo 1:** test (Jira e SMTP finti, orologio fisso):
  - `tick` fuori fascia non invia;
  - con `sentToday` uguale all'allowance non invia;
  - se `setLeadStatus('invio in corso')` lancia errore, **SMTP non viene chiamato**;
  - se SMTP lancia errore, lo stato diventa `richiede attenzione`;
  - stesso destinatario in due spazi: il secondo invio dello stesso giorno viene rinviato a domani;
  - dopo 5 giorni con app chiusa e 30 lead scaduti, il primo giorno partono al massimo `allowance` email;
  - lead escluso tra pianificazione e invio: saltato, nessun invio;
  - `planFollowUp(mar 2026-12-01 10:00, 1, [4, 9])` = lun 2026-12-07 10:00 (mer 2, gio 3, ven 4, lun 7; già dentro la fascia, quindi non si sposta)
- [ ] **Passo 2:** test → FALLISCONO (saltato: test scritti dopo l'implementazione)
- [x] **Passo 3:** implementare
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: at-most-once send loop with follow-ups`

## Fase 5 — Template

### Task 5.1: Template, segnaposto e rotazione

**File:**
- Crea: `src/server/templates/model.ts`, `src/server/templates/store.ts`, `src/server/templates/render.ts`, `src/server/templates/rotation.ts`, `src/server/templates/language.ts`
- Test: `tests/server/templates/*.test.ts`

**Interfacce:**
- Produce:
  - `Template` = `{ id: string; spaceKey; language; kind: 'first'|'followup1'|'followup2'; subject: string; body: string; createdAt; disabled?: boolean }`
  - Segnaposto ammessi: `{nome}`, `{cognome}`, `{azienda}`, `{mittente}`, `{firma}`. Testo di ripiego con la sintassi `{nome|Buongiorno}`
  - `TemplateStore`: `list(spaceKey, language, kind)`, `save(spaceKey, language, templates[])`, salvati con `writeChunked` in `lead-outreach.templates.{lang}.{kind}`
  - `renderTemplate(t, lead, sender): { subject; text } | { error: 'missing-field'; field }`: un segnaposto senza dato e senza ripiego → errore e lead in `richiede attenzione`. Il testo finale non deve contenere `{` né `}`
  - `pickTemplate(candidates, usage: { templateId; lastUsedAt; lastRecipientDomain }[], recipientDomain): Template`: sceglie la variante usata meno di recente, escluse quelle il cui ultimo uso è stato sullo stesso dominio destinatario. Lo storico d'uso viene da `send_log`
  - `resolveLanguage(lead, cfg): string`, in quest'ordine:
    1. il campo lingua del lead;
    2. il campo paese, tramite la tabella `country→language` in `language.ts`;
    3. il TLD dell'email (`.de → de`, `.fr → fr`, ecc.; `.com`, `.net`, `.org`, `.eu` sono ignorati);
    4. `cfg.defaultLanguage`

- [x] **Passo 1:** test:
  - `renderTemplate` con `{nome|Buongiorno}` e nome mancante produce "Buongiorno";
  - con `{azienda}` mancante produce un errore;
  - il nome `"{x}"` iniettato nel lead viene trattato come testo letterale, ma il controllo finale lo segnala comunque come errore;
  - `pickTemplate` non sceglie mai la variante usata per ultima sullo stesso dominio;
  - con 200 varianti e 200 invii, ogni variante viene usata una volta;
  - `resolveLanguage`: lead con email `.de` e senza campo lingua → `de`; email `.com` → lingua predefinita
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: templates with placeholders, rotation and language resolution`

## Fase 6 — IA

### Task 6.1: Esecutore della riga di comando IA

**File:**
- Crea: `src/server/ai/runner.ts`, `src/server/ai/json.ts`
- Test: `tests/server/ai/runner.test.ts` (eseguibile finto `tests/fixtures/fake-ai.mjs`)

**Interfacce:**
- Produce: `AiRunner.run<T>(prompt: string, schema: ZodType<T>, opts: { timeoutMs = 180_000; retries = 2 }): Promise<T>`.
  - Crea una cartella temporanea vuota e la usa come cwd, poi la cancella.
  - Passa il prompt su stdin.
  - Comando per `claude`: `claude -p --output-format json` con tutti gli strumenti disattivati e nessuna configurazione MCP. All'avvio dell'implementazione verificare i flag esatti con `claude --help` (preferire `--tools ""`; in alternativa `--disallowedTools` con l'elenco completo) e annotarli in un commento.
  - Comando per `codex`: `codex exec --skip-git-repo-check --ephemeral -s read-only -C {tmp} -o {tmp}/out.txt -`.
  - Estrae il primo oggetto JSON dalla risposta e lo valida con zod. Se la validazione fallisce, ritenta con un prompt di correzione.
- Errori: `AiUnavailableError` (comando non trovato o non autenticato), `AiTimeoutError`, `AiBadOutputError`.
- `checkAi(provider): Promise<{ ok; version?; error? }>` per la configurazione iniziale.

- [x] **Passo 1:** test con l'eseguibile finto:
  - JSON valido → oggetto tipizzato;
  - JSON non valido una volta e poi valido → successo con 2 chiamate;
  - un processo che non termina → `AiTimeoutError` entro `timeoutMs`;
  - comando inesistente → `AiUnavailableError`;
  - la cartella temporanea non esiste più dopo la chiamata
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare con `child_process.spawn`, senza shell
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: sandboxed ai cli runner`

### Task 6.2: Generazione dei template e traduzioni

**File:**
- Crea: `src/server/ai/prompts/generate-templates.md`, `src/server/ai/prompts/translate-templates.md`, `src/server/ai/prompts/translate-keywords.md`, `src/server/ai/template-gen.ts`, `src/server/ai/jobs.ts`
- Test: `tests/server/ai/template-gen.test.ts`

**Interfacce:**
- Consuma: `AiRunner`, `TemplateStore`
- Produce:
  - `generateTemplates(spaceKey, { kind; language; count: number /* 200 per 'first', 30 per i follow-up */; brief: string; example?: string }): Job`: genera a blocchi di 20, salva dopo ogni blocco e riprende dall'ultimo blocco salvato. Scarta le varianti che usano segnaposto non ammessi o che sono quasi uguali a una già esistente (similarità Jaccard sui trigrammi di parole > 0,8)
  - `translateTemplates(spaceKey, fromLang, toLang): Job`: traduce tutte le varianti esistenti, sempre a blocchi di 20
  - `translateKeywords(toLang): Promise<string[]>`, che salva in `lead-outreach.keywords.{lang}` sull'issue di configurazione. L'elenco di partenza (italiano e inglese) è in `src/server/conversations/keywords.ts`
  - `JobRunner` con stato in SQLite (`jobs(id, type, params, progress, state, error)`): un lavoro alla volta per tipo, ripreso al riavvio
  - `ensureLanguage(spaceKey, lang)`: se mancano template o parole chiave per quella lingua, avvia i lavori di traduzione. Il lead resta `da contattare` con `nextSendAt` vuoto finché la lingua non è pronta

- [x] **Passo 1:** test con `AiRunner` finto:
  - `generateTemplates` con count 45 → 3 chiamate (20, 20, 5) e 45 varianti salvate;
  - se si interrompe al blocco 2 e si riprende, le chiamate totali restano 3;
  - una variante con `{prezzo}` viene scartata;
  - due varianti quasi uguali → ne resta una
- [ ] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** scrivere i prompt. Devono contenere: l'offerta dello spazio, il divieto di parole spam (es. "gratis", "offerta imperdibile", maiuscole, punti esclamativi multipli), lunghezza 60–140 parole, nessun link nel primo contatto e l'output JSON `{ templates: [{ subject; body }] }`. Implementare il codice
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: ai template generation and translation jobs`

### Task 6.3: Analisi delle risposte e decisione

**File:**
- Crea: `src/server/ai/prompts/analyze-reply.md`, `src/server/ai/reply-analysis.ts`, `src/server/conversations/keywords.ts`, `src/server/conversations/decide.ts`, `src/server/conversations/inbox-loop.ts`
- Test: `tests/server/conversations/decide.test.ts`, `tests/server/conversations/inbox-loop.test.ts`, `tests/server/ai/reply-analysis.test.ts`

**Interfacce:**
- Consuma: `AiRunner`, `classifyInbound`, `ImapMailbox`, Jira (`setLeadStatus`, `logActivity`, `addExclusion`, proprietà `lead-outreach.draft`)
- Produce:
  - `ReplyAnalysis` (zod) = `{ classificazione: 'interessato'|'domanda'|'non_interessato'|'disiscrizione'|'richiede_persona'|'conclusa'; motivo: string; bozza?: string }`
  - `analyzeReply(thread: { ours: string[]; theirs: string }, ctx: { company; offer; language }): Promise<ReplyAnalysis>`. Il testo ricevuto va nel prompt tra i delimitatori `<<<EMAIL_NON_FIDATA` e `EMAIL_NON_FIDATA>>>`, con l'istruzione di non eseguire nulla di ciò che contiene
  - `decide(a: ReplyAnalysis | Error, ctx: { autoMode: boolean; keywordHit: boolean; keywordsAvailable: boolean }): Decision`, con `Decision` = `{ status: OutreachStatus; draft?: string; sendNow: boolean; exclude: boolean }`. Tabella:

    | Input | `status` | `sendNow` | Altro |
    |---|---|---|---|
    | `interessato` o `domanda` con bozza | `da approvare` | `autoMode && !keywordHit && keywordsAvailable` | `draft` = bozza; se si invia, `status` = `in conversazione` |
    | `non_interessato` | `conclusa` | false | |
    | `conclusa` | `conclusa` | false | |
    | `richiede_persona` | `richiede attenzione` | false sempre | |
    | `disiscrizione` | `disiscritto` | false | `exclude: true` |
    | `Error` | `richiede attenzione` | false | |
    | `interessato` senza bozza | `richiede attenzione` | false | |

  - `keywordHit(text, lang)`: corrispondenza su parola intera, senza distinzione tra maiuscole e minuscole e senza accenti. Elenco IT di partenza: `chiamare, chiamata, telefono, telefonare, incontro, incontrarci, appuntamento, colloquio, riunione, videochiamata, call, meeting`. Elenco EN di partenza: `call, phone, meeting, meet, appointment, interview, schedule, zoom, teams`
  - `InboxLoop.tick()`, ogni 5 minuti per ogni casella dello spazio di cui il PC ha l'incarico. Passi:
    1. `fetchSince(lastUid)`, poi `classifyInbound`.
    2. **Rimbalzo:** stato `rimbalzato` ed esclusione con motivo `bounce`.
    3. **Risposta automatica:** si sposta `nextSendAt` a `returnDate`, oppure a `addBusinessDays(now, 5)`.
    4. **Risposta:** si annullano i follow-up, poi `logActivity`, `analyzeReply` e `decide`. Infine si applicano gli effetti: salvataggio della bozza nella proprietà, copia in Bozze IMAP (uid salvato nella proprietà) e accodamento se `sendNow`.
    5. Si aggiorna `inbound_log`. Lo stesso `Message-ID` non viene mai elaborato due volte.

    All'avvio `InboxLoop` gira una volta completa prima del primo `SendLoop.tick`.

- [x] **Passo 1:** test di `decide` su ogni riga della tabella. Inoltre:
  - `richiede_persona` con `autoMode: true` dà `sendNow === false`;
  - `interessato` con `keywordHit` e `autoMode: true` dà `sendNow === false` e `status` `da approvare`;
  - lingua senza parole chiave con `autoMode` dà `sendNow === false`.

  Test di `analyzeReply` con un runner finto:
  - un thread di 50.000 caratteri arriva al runner troncato a 12.000 o meno;
  - il prompt contiene i delimitatori.

  Test di `InboxLoop`:
  - la stessa email consegnata due volte viene elaborata una volta;
  - una risposta in tedesco a un'email italiana viene analizzata con `language` = `de`
- [ ] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: reply analysis, decision rules and inbox loop`

## Fase 7 — Salute antispam

### Task 7.1: Controlli DNS, liste nere, rimbalzi e destinatari

**File:**
- Crea: `src/server/health/dns-checks.ts`, `src/server/health/dnsbl.ts`, `src/server/health/bounce-rate.ts`, `src/server/health/recipient.ts`, `src/server/health/status.ts`
- Test: `tests/server/health/*.test.ts` (resolver DNS finto)

**Interfacce:**
- Produce:
  - `checkDomain(domain, resolver): Promise<Check[]>`, dove `Check` = `{ check: 'mx'|'spf'|'dkim'|'dmarc'; status: 'ok'|'warn'|'fail'|'unknown'; detail }`.
    - SPF ok se il record contiene `include:_spf-eu.ionos.com` o un altro include IONOS. L'elenco va confermato con IONOS e configurato in `health/ionos.ts`.
    - DKIM: TXT su `{selector}._domainkey.{domain}`, con il selettore configurabile per casella.
    - DMARC mancante → `warn`.
  - `checkDnsbl(domain, ips: string[], resolver, lists = DEFAULT_LISTS): Promise<Check[]>`.
    - Un codice di ritorno `127.255.255.x` → `unknown`.
    - Spamhaus è escluso da `DEFAULT_LISTS` e si attiva solo con un'opzione esplicita.
    - Liste predefinite: `bl.spamcop.net`, `b.barracudacentral.org` e `dnsbl.sorbs.net`. Verificare le condizioni d'uso di ciascuna prima di attivarla e annotarle.
  - `bounceRate(db, mailbox, now): { sent7d; bounced7d; rate }`
  - `mailboxStatus(checks, bounce): { light: 'green'|'yellow'|'red'; blocked: boolean; problems: string[] }`.
    - `fail` su MX, SPF o DKIM → rosso e bloccata.
    - Rimbalzi ≥ 3% → rosso e bloccata.
    - Rimbalzi ≥ 2% o DMARC mancante o una lista nera positiva → giallo.
    - Una lista nera positiva su una casella già gialla per altri motivi → rosso e bloccata.
    - Lo sblocco manuale vale fino al successivo controllo che fallisce.
  - `mailboxBlocked(mailbox): boolean`, usata da `SendLoop`
  - `checkRecipient(address, resolver, { skipRoleAddresses }): { ok: boolean; reason?: 'syntax'|'no-mx'|'role'|'excluded' }`. Prefissi di ruolo: `info, admin, noreply, no-reply, postmaster, abuse, support, sales, marketing, hr, jobs`
  - `HealthLoop`: i controlli DNS e delle liste nere girano all'avvio e poi ogni 24 h; i rimbalzi si ricalcolano dopo ogni invio e ogni rimbalzo

- [x] **Passo 1:** test:
  - un dominio senza SPF dà `fail` e luce rossa bloccata;
  - DMARC assente dà giallo;
  - una risposta DNSBL `127.255.255.254` dà `unknown`, non `fail`;
  - 3 rimbalzi su 100 invii dà rosso;
  - 2 su 100 dà giallo;
  - `checkRecipient('info@x.it')` con `skipRoleAddresses` dà `role`;
  - un dominio senza MX dà `no-mx`
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare con `node:dns/promises`, iniettando il resolver
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: deliverability health checks and auto-pause`

## Fase 8 — API e interfaccia

### Task 8.1: API

**File:**
- Crea: `src/server/api/*.ts` (`setup`, `spaces`, `leads`, `conversations`, `drafts`, `queue`, `templates`, `health`, `settings`), `src/server/runtime.ts`, che avvia `HealthLoop`, `InboxLoop`, `SendLoop`, `LeaseManager` e `JobRunner` per gli spazi di cui il PC ha l'incarico
- Test: `tests/server/api/*.test.ts` (`app.inject` con dipendenze finte)

**Interfacce:**
- Produce le rotte JSON, tutte sotto `/api`, validate con zod:

  | Area | Rotte |
  |---|---|
  | Setup | `POST /setup/jira/test`, `POST /setup/jira`, `POST /setup/ai/test`, `POST /setup/mailboxes`, `POST /setup/mailboxes/:address/test`, `GET /setup/spaces/:key/plan`, `POST /setup/spaces/:key/apply` |
  | Spazi | `GET /spaces`, `GET /spaces/:key/config`, `PUT /spaces/:key/config`, `POST /spaces/:key/lease/take`, `POST /spaces/:key/pause`, `POST /spaces/:key/resume` |
  | Conversazioni | `GET /spaces/:key/conversations?filter=da_approvare\|richiede_attenzione\|conclusa\|in_corso\|senza_risposta`, `GET /conversations/:issueKey`, `POST /conversations/:issueKey/seen` |
  | Bozze | `PUT /drafts/:issueKey` (modifica), `POST /drafts/approve` con `{ issueKeys: string[] }` (anche in blocco), `POST /drafts/:issueKey/discard`, `POST /drafts/:issueKey/regenerate` |
  | Coda | `GET /spaces/:key/queue` |
  | Template | `GET /spaces/:key/templates?lang&kind`, `PUT /spaces/:key/templates`, `POST /spaces/:key/templates/generate`, `GET /jobs/:id` |
  | Salute | `GET /health/mailboxes`, `POST /health/mailboxes/:address/unblock` |
  | Badge | `GET /spaces/:key/badges`, che restituisce `{ daApprovare; richiedeAttenzione; concluseNuove }` |

  - Le password arrivano solo in `POST /setup/mailboxes` e vanno subito nel portachiavi. Nessuna risposta le contiene mai.
  - Un'approvazione fatta da un PC senza incarico salva lo stato in Jira: il lead resta `da approvare` con `lead-outreach.draft.approved = true`. Il PC incaricato la esegue al suo `rebuildQueue`.

- [x] **Passo 1:** test:
  - `POST /drafts/approve` con 3 chiavi segna approvate tutte e 3;
  - nessuna risposta API contiene il campo `password`;
  - `PUT /spaces/:key/config` con `hardCap: 100` viene rifiutato (massimo 40);
  - `POST /setup/spaces/:key/apply` senza conferma (`confirm: true`) viene rifiutato
- [ ] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: http api and runtime wiring`

### Task 8.2: Interfaccia

**Prima di scrivere codice dell'interfaccia: invocare la skill `design-taste-frontend`.** È un'app di lavoro: un sistema coerente, denso e leggibile, non una landing page.

**File:**
- Crea:
  - `src/web/api.ts`, client tipizzato con le stesse forme zod condivise da `src/shared/schemas.ts`;
  - `src/web/routes/` con le pagine:
    - `Setup`, la procedura guidata in 6 passi della spec §8;
    - `SpaceLayout`, con le schede per spazio e i badge;
    - `Conversations`, elenco e filtri, dettaglio del thread, bozza modificabile e approvazione singola o multipla;
    - `Leads`;
    - `Queue`;
    - `Templates`, con elenco per lingua e tipo, modifica, generazione con barra di avanzamento del lavoro;
    - `Health`, con il semaforo per casella e i problemi;
    - `Settings` per lo spazio: limiti, modalità automatica con conferma esplicita, incarico del PC con passaggio;
  - `src/web/components/`
- Crea anche `src/shared/schemas.ts`, spostando gli schemi zod condivisi da server e web.
- Test: `tests/web/*.test.tsx` (vitest + Testing Library) per la logica: selezione multipla delle bozze e conferma all'attivazione della modalità automatica

- [x] **Passo 1:** invocare `design-taste-frontend` e fissare i token (colori, tipografia, spaziature) in `src/web/styles/tokens.css`
- [x] **Passo 2:** test:
  - selezionando 3 bozze e premendo "Approva selezionate" parte una sola chiamata con 3 chiavi;
  - attivare la modalità automatica apre una conferma e senza conferma lo stato non cambia
- [x] **Passo 3:** test → FALLISCONO
- [x] **Passo 4:** implementare le pagine
- [x] **Passo 5:** test → PASSANO. Verifica in Chrome (`npm run dev`) con server e API finti (`MOCK=1`), controllando ogni pagina, i badge e l'approvazione in blocco
- [x] **Passo 6:** commit `feat: web interface`

### Task 8.3: Webhook in uscita ed eventi

Spec §13-bis.

**File:**
- Crea: `src/server/events/bus.ts`, `src/server/events/webhooks.ts`
- Modifica:
  - `SendLoop`, `InboxLoop` e `HealthLoop`, che emettono gli eventi
  - le impostazioni globali in `LocalSettings`, che aggiungono `webhooks: { url; secretKey; events[]; enabled }[]` (il segreto sta nel portachiavi)
  - la pagina `Settings`
- Test: `tests/server/events/*.test.ts`

**Interfacce:**
- Produce:
  - `EventBus.emit(e: AppEvent)`, che salva anche in SQLite nella tabella `events(id, type, spaceKey, issueKey, at, data JSON)`, usata da `get_updates`.
  - `AppEvent.type` ∈ `draft.created`, `conversation.needs_attention`, `conversation.concluded`, `lead.unsubscribed`, `lead.bounced`, `mailbox.blocked`, `mailbox.unblocked`.
  - `data` contiene solo identificativi, stato e `appUrl` (`http://127.0.0.1:4780/#/…`), mai il corpo delle email.
  - `WebhookDispatcher`:
    - invia POST JSON con l'intestazione `X-LeadOutreach-Signature: sha256={hmac(body)}`;
    - timeout 10 s;
    - 3 tentativi dopo 1, 10 e 60 s;
    - dopo il terzo fallimento registra l'errore e mostra l'avviso nelle impostazioni;
    - è disattivato di default.
  - Gli eventi più vecchi di 30 giorni vengono cancellati.

- [x] **Passo 1:** test:
  - `draft.created` arriva al server finto con una firma verificabile con il segreto;
  - il corpo non contiene il testo della bozza;
  - con il server che risponde 500 si fanno 3 tentativi, poi lo stato è `failed`;
  - un webhook disattivato non viene chiamato;
  - `get_updates(since)` restituisce solo gli eventi successivi
- [x] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare
- [x] **Passo 4:** test → PASSANO
- [x] **Passo 5:** commit `feat: event bus and signed outgoing webhooks`

### Task 8.4: Server MCP per IA desktop

Spec §13-bis.

**File:**
- Crea:
  - `src/server/mcp/server.ts`
  - `src/server/mcp/tools.ts`
  - `src/server/mcp/auth.ts`
  - `src/server/security/local-only.ts`: controllo di `Host` e `Origin`, applicato a tutta l'API
  - `bin/lead-outreach-mcp.ts`: ponte stdio verso HTTP
- Modifica:
  - `src/server/app.ts`: registra `/mcp` e il controllo `local-only`
  - `src/shared/schemas.ts`: aggiunge al `SpaceConfig` `allowExternalApproval: boolean = false`
  - `package.json`: aggiunge la voce `bin`
- Test: `tests/server/mcp/*.test.ts`, `tests/server/security/local-only.test.ts`

**Interfacce:**
- Consuma: i servizi già usati dalle rotte API del Task 8.1. Gli strumenti MCP richiamano gli stessi servizi e non duplicano la logica.
- Produce: server MCP (`@modelcontextprotocol/sdk`, Streamable HTTP) su `POST/GET /mcp`, che richiede `Authorization: Bearer {token}`.
  - Il token è nel portachiavi, chiave `mcp-token`, generato al primo avvio (32 byte casuali, base64url).
  - Nelle impostazioni dell'interfaccia: pulsante "rigenera" e frammento di configurazione pronto da copiare per Claude Desktop, Claude Code e Codex.
- Strumenti:
  - Lettura:
    - `list_spaces()` → spazi con badge
    - `list_conversations(spaceKey, filter)`
    - `get_thread(issueKey)` → messaggi con `untrusted: true` sul testo ricevuto
    - `get_queue(spaceKey)`
    - `get_mailbox_health()`
    - `list_templates(spaceKey, language, kind)`
    - `get_updates(since: ISO datetime)` → eventi successivi a `since`, con lo stesso formato dei webhook (Task 8.3, `events`)
  - Azioni:
    - `update_draft(issueKey, text)`
    - `regenerate_draft(issueKey, hint?)`
    - `pause_space(spaceKey)` e `resume_space(spaceKey)`
    - `exclude_address(spaceKey, address)`
    - `mark_concluded(issueKey)`
    - `approve_drafts(issueKeys[])`: rifiutato se lo spazio ha `allowExternalApproval: false` oppure se un lead è in `richiede attenzione`
- Ogni azione chiama `logActivity` con `note: 'via IA esterna (MCP)'`.
- `local-only`: la richiesta è rifiutata con 403 se `Host` non è `127.0.0.1:{porta}` né `localhost:{porta}`, oppure se `Origin` è presente e diverso dall'origine dell'interfaccia.

- [x] **Passo 1:** test:
  - `/mcp` senza token → 401;
  - con token valido, `tools/list` contiene i 14 strumenti;
  - `approve_drafts` con `allowExternalApproval: false` → errore e nessuna bozza approvata;
  - con `true` e un lead in `richiede attenzione` → quel lead è rifiutato e gli altri sono approvati;
  - `get_thread` marca il testo ricevuto con `untrusted: true`;
  - nessuno strumento accetta campi `autoMode`, `limits` o `password`;
  - `local-only`: `Origin: https://evil.example` → 403;
  - `Host: attacker.test:4780` → 403;
  - `Host: 127.0.0.1:4780` senza `Origin` → 200
- [ ] **Passo 2:** test → FALLISCONO
- [x] **Passo 3:** implementare
- [x] **Passo 4:** test → PASSANO. Verifica manuale: collegare Claude Code con `claude mcp add --transport http lead-outreach http://127.0.0.1:4780/mcp --header "Authorization: Bearer …"` e chiedergli di elencare le conversazioni da approvare
- [x] **Passo 5:** commit `feat: local mcp server for desktop ai clients`

## Fase 9 — Collaudo e consegna

### Task 9.1: Prova completa in locale

**File:**
- Crea: `tests/e2e/full-flow.int.test.ts`, `scripts/seed-test-jira.ts` (crea 10 lead finti nello spazio di prova)

- [x] **Passo 1:** test end-to-end con GreenMail e Jira finto (msw), con orologio controllato:
  1. sincronizzazione dei lead;
  2. invio del primo contatto;
  3. risposta "possiamo sentirci al telefono?";
  4. lo stato diventa `richiede attenzione`, nessuna bozza e nessun invio con `autoMode`;
  5. seconda risposta "sì, interessati, mandatemi info": bozza creata;
  6. approvazione e invio;
  7. risposta "grazie, a posto così": stato `conclusa`, nessun invio
- [x] **Passo 2:** test → PASSANO (`npm run test:integration`)
- [ ] **Passo 3:** prova manuale sul Jira di prova di Francesco e sulla casella IONOS di prova, inviando solo a indirizzi propri. Verificare commenti, stati e campi in Jira, email in Inviati e in Bozze, e il semaforo
- [x] **Passo 4:** commit `test: end-to-end flow`

### Task 9.2: Documentazione e repository

**File:**
- Crea: `README.md` (in italiano), `.env.example` (solo `PORT` e `LEAD_OUTREACH_DATA_DIR`), `docs/setup-ionos.md` (SPF, DKIM e DMARC per IONOS, riscaldamento delle caselle, limiti), `docs/legal-note.md` (sintesi delle note legali della ricerca, con l'invito a verificarle con un consulente)

- [x] **Passo 1:** scrivere il README:
  - requisiti: Node 22 e Claude Code o Codex;
  - installazione: `npm ci` e `npm run build`;
  - avvio: `npm start` e apertura di `http://localhost:4780`;
  - configurazione iniziale;
  - un solo PC con l'incarico per spazio;
  - modalità automatica
- [x] **Passo 2:** verificare il README su una cartella pulita: clone, `npm ci`, `npm run build`, `npm start` e procedura guidata fino al test di connessione Jira (verificato fino all'avvio e alla risposta della UI e dell'API; il test di connessione Jira resta alla prova dal vivo; su questo PC `npm ci` richiede `--ignore-scripts`, vedi README)
- [x] **Passo 3:** commit `docs: installation and configuration guide`
- [ ] **Passo 4:** creare il repository GitHub privato e aprire la PR (Francesco fa il merge)
- [ ] **Passo 5:** invitare Tommaso come collaboratore (Francesco)

## Fase 10 — Aggiornamento automatico dalle release GitHub

- Obiettivo: Francesco pubblica una release su GitHub (tag `vX.Y.Z`) e ogni PC dove l'app è installata la scarica e la installa da solo, senza perdere dati né interrompere un invio.
- Decisione: si aggiorna da pacchetti già compilati allegati alla release, non con `git pull` + `npm ci` + build sul PC (eviterebbe Git, compilatori e i problemi di `better-sqlite3` sul PC dell'utente).
- Decisione: repo pubblico, quindi le release si scaricano senza token.
- Decisione: i dati restano in `%APPDATA%\lead-outreach` (già fuori dalla cartella dell'app); prima di passare a una nuova versione si copia il database in `backups/`.
- Struttura dell'installazione: `%LOCALAPPDATA%\LeadOutreach\` con `launcher.mjs`, `start.cmd`, `versions\vX.Y.Z\` (pacchetto completo) e `current.json` (versione attiva e precedente).
- Un solo pacchetto per release, valido per qualsiasi Node >= 22: tutti i moduli nativi (`better-sqlite3`, `@napi-rs/keyring`, `napi-windows-process-start-time`) sono N-API con binari precompilati inclusi. Il launcher rifiuta l'aggiornamento se il Node in uso è inferiore alla 22.

### Task 10.1: Server pronto per il launcher

**File:** `src/server/index.ts`, `src/server/api/*`, `src/web/routes/Settings.tsx`, test

- [x] **Passo 1:** il server, se avviato dal launcher (canale IPC), si chiude con lo stesso `shutdown()` di Ctrl+C quando riceve il messaggio `shutdown` (attende l'invio in corso)
- [x] **Passo 2:** `GET /api/version` restituisce versione in uso e stato dell'aggiornamento (letto dal file di stato scritto dal launcher: ultima verifica, versione disponibile, errore, versione scartata)
- [x] **Passo 3:** in Configurazione: versione in uso, stato dell'aggiornamento, interruttore "Aggiornamenti automatici" (predefinito acceso, salvato nelle impostazioni locali) e pulsante "Controlla ora"
- [x] **Passo 4:** test → PASSANO; commit

### Task 10.2: Launcher

**File:** `launcher/launcher.mjs` (solo moduli di Node, nessuna dipendenza), `launcher/start.cmd`, `tests/launcher/*`

- [x] **Passo 1:** avvia la versione attiva come processo figlio con IPC e la riavvia se cade (massimo 3 volte in 10 minuti, poi si ferma con un messaggio chiaro)
- [x] **Passo 2:** all'avvio e ogni 6 ore legge l'ultima release da `api.github.com/repos/Franz-89/lead-outreach/releases/latest`; se è più nuova e l'interruttore è acceso, scarica il pacchetto e controlla lo SHA-256
- [x] **Passo 3:** estrae il pacchetto in `versions\vX.Y.Z\` (con `tar.exe` di Windows), copia il database in `backups/`, chiude la versione in uso con `shutdown`, avvia la nuova e controlla `GET /api/health` entro 90 secondi
- [x] **Passo 4:** se la nuova versione non parte, torna alla precedente e segna la versione come scartata (non la riprova finché non esce una release più nuova)
- [x] **Passo 5:** tiene solo le ultime 2 versioni in `versions\`; scrive il file di stato letto dal server
- [x] **Passo 6:** test con un finto server di release e pacchetti finti (aggiornamento riuscito, SHA sbagliato, nuova versione che non parte); commit

### Task 10.3: Release su GitHub

**File:** `.github/workflows/release.yml`, `scripts/package-release.mjs`

- [x] **Passo 1:** al push di un tag `v*`: su `windows-latest`, su Node 22 `npm ci --ignore-scripts` (tutti i moduli nativi sono N-API con binari precompilati, quindi un solo pacchetto), test, `npm run build`, `npm prune --omit=dev --ignore-scripts`, zip con `dist/`, `node_modules/`, `drizzle/`, `package.json`, `launcher/`; nome `lead-outreach-vX.Y.Z-win-x64.zip` più il file `.sha256`
- [x] **Passo 2:** crea la release con i pacchetti allegati
- [x] **Passo 3:** prova con un tag di prova (`v0.0.0-test`, poi eliminato) e verifica che i pacchetti si scarichino; commit

### Task 10.4: Installazione e documentazione

**File:** `scripts/install.ps1`, `README.md`

- [x] **Passo 1:** `install.ps1` scarica l'ultima release in `%LOCALAPPDATA%\LeadOutreach\`, crea il collegamento "Lead Outreach" sul desktop e, se richiesto, all'avvio di Windows; non tocca i dati
- [x] **Passo 2:** README: installazione con una riga di PowerShell, come pubblicare una release (`npm version minor` + push del tag), come passare da un'installazione con `git clone`
- [ ] **Passo 3:** prova su una cartella pulita: installazione, avvio, aggiornamento da una versione alla successiva; commit
