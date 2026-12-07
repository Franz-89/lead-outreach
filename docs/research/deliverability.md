# Ricerca: invio sicuro di email commerciali B2B da caselle IONOS

Data della ricerca: 7 dicembre 2026. Le fonti "vendor" (Instantly, Woodpecker, Tomba, ecc.) hanno interesse commerciale: i loro numeri sono indicativi, non norme. Dove una pagina non riporta una data lo segnalo.

## 1. Limiti di invio IONOS

Fonte: https://www.ionos.com/help/email/general-topics/what-restrictions-apply-to-sending-bulk-emails/ (pagina internazionale, nessuna data di aggiornamento visibile, footer 2026). Una pagina gemella "what-are-the-mass-mailing-limits" dà 404 su .com; l'equivalente italiano (ionos.it/aiuto) non e' stato trovato dalla ricerca. I valori di altre versioni regionali (es. ionos.ca) coincidono nelle cifre orarie, ma non e' garantito per ionos.it.

| Prodotto | Limite | Valore |
|---|---|---|
| Mail Basic / Mail Business | email/ora per eta' dell'account | 0-7 gg: 50; 8-14 gg: 100; 15-30 gg: 400; oltre 30 gg: 500 |
| Microsoft Exchange (IONOS) | email/minuto via IMAP/POP | 1 / 2 / 7 / 10 (stesse fasce di eta') |
| Microsoft Exchange | destinatari/giorno (Outlook/ActiveSync) | 1.500 / 3.000 / 12.000 / 16.000 |
| Microsoft Exchange | destinatari per email (CC e BCC inclusi) | 500 (una lista conta 1) |
| Google Workspace (via IONOS) | email/giorno; destinatari/email via SMTP | 2.000; 100 (10.000 destinatari/giorno, 3.000 esterni, 3.000 unici) |

Note e incertezze:
- Per Mail Basic/Business la pagina non indica un tetto giornaliero ne' un limite di destinatari per messaggio: non so se esistano. Il "tetto" orario e' per mailbox o per contratto? La pagina non lo precisa (probabile per account/casella: da verificare con il supporto IONOS).
- L'eta' dell'"account/contratto" influisce: una casella nuova su contratto vecchio potrebbe avere il limite alto; non verificato.
- I limiti IONOS sono massimi tecnici, molto sopra cio' che e' sicuro per la reputazione (vedi sezione 4). Usarli come tetto di sicurezza duro (hard cap) nel tool.
- Verificare anche i Termini di IONOS sull'uso per marketing/email di massa: non analizzati qui.

## 2. Requisiti Gmail, Yahoo, Outlook.com

### Google (in vigore dal 1 feb 2024)
Fonte: https://support.google.com/a/answer/81126 (nessuna data di aggiornamento; footer 2026); https://support.google.com/mail/answer/14229414 (FAQ); annuncio https://blog.google/products-and-platforms/products/gmail/gmail-security-authentication-spam-protection/

- Tutti i mittenti: SPF o DKIM (chiave DKIM almeno 1024 bit, raccomandati 2048); DNS diretto e inverso (PTR) valido; TLS; messaggi conformi a RFC 5322; spam rate sotto 0,3% in Postmaster Tools, raccomandato sotto 0,10%; niente impersonificazione di header From Gmail.
- "Bulk sender" = piu' di 5.000 messaggi/giorno verso indirizzi Gmail: servono SPF + DKIM + DMARC (anche p=none), allineamento del dominio From con SPF o DKIM, one-click unsubscribe (header List-Unsubscribe e List-Unsubscribe-Post: List-Unsubscribe=One-Click, RFC 8058) piu' link visibile nel corpo, richieste evase entro 2 giorni. Solo per messaggi marketing/promozionali.
- Fino a 0,3% di spam rate si resta idonei a mitigazioni; sopra no; si torna idonei dopo 7 giorni consecutivi sotto 0,3% (FAQ).
- Raccomandazioni: aumentare il volume gradualmente e inviare a ritmo costante, evitare picchi; From singolo, Message-ID valido, header singoli (From/To/Subject/Date una sola volta).
- Rilevante per noi: pochi invii al giorno ci tengono sotto la soglia "bulk", ma i requisiti base (SPF/DKIM, TLS, PTR) valgono sempre, e le raccomandazioni su DMARC e unsubscribe sono comunque buona pratica per il cold mailing.

### Yahoo
Fonte: https://senders.yahooinc.com/faqs (nessuna data di pagina; enforcement da feb 2024, List-Unsubscribe da giu 2024).
- Non definisce una soglia numerica di "bulk" (solo "volume significativo"); applicazione a livello di dominio nel From.
- SPF (IP non elencati possono essere rifiutati), DKIM almeno 1024 bit (2048 raccomandato), DMARC fortemente raccomandato.
- One-click unsubscribe via header List-Unsubscribe (preferibilmente RFC 8058) per mail promozionali; se non onorato entro 2 giorni non e' conforme.
- La soglia 0,3% di reclami e' riportata dalla pagina best-practices (https://senders.yahooinc.com/best-practices, citata dai risultati di ricerca, non riletta integralmente); la FAQ non indica numeri.

### Outlook.com / Hotmail / Live (Microsoft)
Fonte: https://techcommunity.microsoft.com/blog/microsoftdefenderforoffice365blog/strengthening-email-ecosystem-outlook%E2%80%99s-new-requirements-for-high%E2%80%90volume-senders/4399730 (post del 2 apr 2025, aggiornato 29-30 apr 2025).
- Si applica a domini che inviano oltre 5.000 email/giorno (la pagina di supporto Microsoft parla di "5.000 o piu' verso servizi consumer Microsoft": confine esatto non univoco).
- SPF e DKIM devono passare; DMARC pubblicato almeno p=none con allineamento SPF o DKIM.
- Dal 5 maggio 2025 i messaggi non conformi vanno in Junk; il rifiuto (errore 550 5.7.515) era annunciato "a data da definire". Non ho verificato se nel 2026 sia scattato il rifiuto.
- Raccomandati: link di disiscrizione visibile, pulizia liste, From/Reply-To validi, oggetti accurati, consenso dei destinatari. Il blog non cita List-Unsubscribe.
- Rilevante: i destinatari italiani B2B usano spesso Microsoft 365 / Exchange Online (non Outlook.com consumer): per quelli valgono le regole anti-spam di Exchange Online Protection (autenticazione, reputazione), non queste soglie.

## 3. Come decidono i filtri antispam

Sintesi da: Google sender guidelines (sopra), Postmaster Tools https://support.google.com/mail/answer/14668346, e blog vendor (Instantly, Salesforge, Hunter) citati in sezione 4. Non esiste una formula pubblica; elenco dei segnali noti:

- Autenticazione: SPF/DKIM/DMARC passano e sono allineati; PTR/rDNS; TLS. Senza, il messaggio e' penalizzato o rifiutato.
- Reputazione di dominio e IP: Postmaster Tools la espone a 4 livelli (Bad, Low, Medium, High) basata su comportamento e spam rate. Con IONOS l'IP e' condiviso con altri clienti: la reputazione IP non e' sotto il nostro controllo, quella del dominio si'.
- Engagement: risposte, aperture/click (meno affidabili per via del privacy-proxy), spostamento fuori dallo spam. Zero risposte e molti segnalati come spam abbassano la reputazione.
- Reclami e segnalazioni: soglia pratica 0,1% (obiettivo) / 0,3% (limite) per Gmail.
- Bounce: tassi alti di indirizzi inesistenti indicano liste acquistate/non pulite. Vendor concordano: restare sotto 2% (Hunter, Tomba; Instantly stop gia' all'1%).
- Pattern di invio: picchi improvvisi di volume, invio a raffica, domini nuovi che iniziano subito con volumi alti sono segnali negativi (Google: volume graduale e ritmo costante).
- Contenuto: troppi link, link accorciati, tracking/pixel, immagini pesanti con poco testo, HTML complesso, parole da spam (urgenza, "gratis", maiuscolo, punti esclamativi), allegati; testo semplice/HTML minimale e' di norma piu' sicuro per il cold email (consenso generale dei vendor, non e' una prova ufficiale).
- Contenuto identico inviato a molti destinatari: i filtri raggruppano messaggi quasi identici (fingerprint); per questo i vendor consigliano variazioni nel testo. Evidenza solo vendor/aneddotica.
- Eta' del dominio: domini nuovi senza storico hanno reputazione neutra-bassa e richiedono warm-up.

## 4. Buone pratiche cold email (fonti vendor, qualita' variabile)

Fonti: https://instantly.ai/blog/slow-ramp-plan-for-new-cold-email-domains-deliverability/ ; https://tomba.io/blog/email-warmup-best-practices ; https://salesforge.ai/blog/how-many-cold-emails-to-send-per-day ; https://hunter.io/blog/cold-email-pointers/ ; https://woodpecker.co/docs/your_cold_email_checklist_for_2026_by_woodpecker.pdf ; https://www.fullenrich.com/content/how-many-cold-emails-to-send-per-day (date: articoli 2025-2026, alcuni "updated June 2026").

| Tema | Valori riportati |
|---|---|
| Volume/casella/giorno | Instantly: max 30 anche se scaldata; Tomba: 30-50; Woodpecker: ~50; FullEnrich: 50-100 (tesi piu' aggressiva) |
| Casella nuova | Partire da 5-10 invii/giorno; crescere ~30-50% a settimana; cold reali dalla settimana 2-3 |
| Durata warm-up | Salesforge 2-4 settimane; Woodpecker 1-3 mesi (domini nuovi); Instantly: sett. 2 a 22-25/giorno con inbox placement >=80%, sett. 3 a 30/giorno se sana |
| Bounce | Target sotto 2% (Hunter); oltre 3% trattato come acquirente di liste (Tomba); stop all'1% (Instantly) |
| Scalare | Piu' caselle/domini, non piu' volume per casella (300/giorno = 8-10 caselle su 2-3 domini, Tomba) |
| Ritardi tra invii | Randomizzati (es. 1-5 min o piu'); mai raffiche. Numeri precisi non standardizzati nelle fonti lette |
| Finestra | Orari lavorativi del destinatario, giorni feriali (consenso generale vendor; non una regola dei provider) |
| Follow-up | Tipicamente 2-3 follow-up in totale, distanziati di 3-7 giorni; fermarsi alla risposta o disiscrizione (convenzione di settore; nelle fonti lette non e' una cifra ufficiale) |
| Variazione | Template con variabili/spintax per evitare messaggi identici |
| Igiene lista | Verifica sintassi + record MX, scartare indirizzi ruolo (info@, admin@, noreply@: rischio trappole/alti reclami), gestire catch-all come "rischiosi", sopprimere subito hard bounce e disiscritti |

Incertezza: non ho trovato una fonte neutrale (provider o ricerca indipendente) con numeri di volume sicuri. Per IONOS (IP condivisi) conviene essere ancora piu' prudenti dei valori vendor.

## 5. Cosa si puo' controllare automaticamente

| Controllo | Come | Note |
|---|---|---|
| SPF | lookup TXT `v=spf1` del dominio; verificare include IONOS (`include:_spf-eu.ionos.com` o analogo: da confermare sul pannello IONOS), un solo record, max 10 lookup DNS, `~all` o `-all` | Se manca: blocco invio |
| DKIM | lookup TXT `<selector>._domainkey.<dominio>`; selettori IONOS da verificare nel pannello/documentazione | Chiave >=1024 bit, meglio 2048 |
| DMARC | lookup TXT `_dmarc.<dominio>`, policy almeno p=none, rua opzionale | Allineamento From |
| MX/PTR | MX presenti; rDNS dell'IP di invio | Da pagine Google (PTR) |
| Blacklist DNSBL | query DNS dell'IP e del dominio di invio contro Spamhaus ZEN/DBL, Spamcop, ecc. | Vedi nota Spamhaus sotto. L'IP di invio e' quello condiviso IONOS, non nostro |
| Bounce rate | contare NDR 5.x.x (IMAP o risposta SMTP) per casella e per campagna | Stop sopra soglia |
| Reclami/risposte | risposte negative, "stop/rimuovi", feedback loop dove disponibile; Yahoo CFL richiede Sender Hub | IONOS non offre FBL diretto (non verificato) |
| Google Postmaster Tools | richiede verifica DNS del dominio; mostra spam rate, reputazione IP/dominio, autenticazione | Con pochi invii/giorno su Gmail i dati spesso non compaiono (privacy, volume basso); nessuna soglia numerica pubblicata |
| Seed / inbox placement test | inviare a caselle di test (Gmail, Outlook, ecc.) e controllare cartella; servizi: GlockApps, mail-tester, ecc. | Mail-tester = punteggio contenuto/autenticazione, utile come checker pre-invio |

Spamhaus, termini d'uso (https://www.spamhaus.org/organization/dnsblusage/, senza data): l'accesso gratuito ai mirror pubblici e' limitato a piccole/medie organizzazioni non commerciali, con volume "ragionevole" (nessun numero), da resolver ricorsivo proprio o da resolver pubblico con ECS. I resolver pubblici senza ECS (es. molti 8.8.8.8/1.1.1.1) vengono bloccati: Spamhaus risponde con codici 127.255.255.x (dalla ricerca: .254 open resolver, .255 eccesso di query; non sulla pagina). Quindi: un tool che invia email a scopo commerciale potrebbe non rientrare nell'uso "non commerciale"; alternativa: Data Query Service gratuito con chiave personale (https://www.spamhaus.com/data-access/free-data-query-service/). Il checker deve trattare 127.255.255.x come "nessun risultato valido", non come "pulito". Licenza da verificare prima dell'uso.

## 6. Aspetti legali Italia/UE (non e' consulenza legale; da far verificare)

- Art. 130 Codice privacy (D.Lgs. 196/2003): comunicazioni promozionali via email richiedono in via generale consenso preventivo. Eccezione "soft spam" (comma 4): indirizzi forniti dall'interessato in occasione della vendita di un prodotto/servizio, per prodotti analoghi, con possibilita' di opporsi gratuita e agevole a ogni messaggio (fonte: https://www.osborneclarke.com/it/insights/soft-spam-italia-stiamo-correttamente-applicando-la-norma, 5 dic 2023). Non copre un primo contatto freddo.
- Persone giuridiche: il Garante (OneDirect, 25 mar 2021, doc. 9577323, https://www.garanteprivacy.it/garante/doc.jsp?ID=9577323) applica l'art. 130 anche ai "contraenti" persone giuridiche ex art. 121 c.1-bis lett. f; sanzione 30.000 euro; un indirizzo di studio professionale e' stato trattato come dato personale.
- Provvedimento del 14 mag 2026 (doc. 10263918, https://www.garanteprivacy.it/home/docweb/-/docweb-display/print/10263918): società di lead generation B2B con email a contatti professionali presi da Apollo.io. Il Garante: i contatti aziendali restano dati personali (persone fisiche); il legittimo interesse (art. 6.1.f GDPR) non sostituisce il consenso per le email promozionali; fonti pubbliche/piattaforme online non bastano; il titolare deve verificare la filiera dei dati; informativa nel footer incompleta (art. 14 GDPR). Sanzione 1.500 euro piu' ammonimento, divieto/cancellazione dati, ingiunzione. Questa e' la posizione piu' recente e piu' direttamente pertinente: cold email B2B verso indirizzi nominativi senza consenso e' ad alto rischio in Italia.
- Indirizzi generici aziendali (info@, amministrazione@): la tutela dell'art. 130 si estende comunque a persone giuridiche secondo il Garante (2021); il rischio e' minore per indirizzi non riferibili a persona fisica, ma non e' escluso. Esistono commenti dottrinali (Agenda Digitale) che sostengono un modello opt-out per le imprese, ma e' una tesi de iure condendo, non diritto vigente.
- Obblighi pratici comunque necessari: informativa art. 13/14 GDPR completa (o link a essa) in ogni messaggio, identificazione chiara del mittente, meccanismo di opt-out semplice e gratuito, lista di soppressione permanente, registro di origine dei dati e della base giuridica, risposta alle richieste di accesso/cancellazione.
- Incertezza: non ho letto per intero tutti i provvedimenti; snippet e riassunti automatici. Il tool dovrebbe supportare campi "base giuridica/fonte dato/data consenso" per contatto e bloccare l'invio senza di essi (decisione di prodotto, da valutare con un legale).

## Valori consigliati per la configurazione

Principio: restare ben sotto i limiti IONOS e sotto i "30/giorno" piu' prudenti dei vendor, perche' gli IP IONOS sono condivisi e i domini sono verosimilmente giovani.

| Parametro | Valore consigliato | Giustificazione |
|---|---|---|
| Tetto giornaliero casella warm (dopo ramp) | 25 email/giorno (configurabile, massimo 40) | Instantly 30 max, Tomba 30-50; margine per IP condiviso |
| Tetto giornaliero casella nuova | settimana 1: 5; sett. 2: 8-10; sett. 3: 12-15; sett. 4: 18-20; sett. 5+: 25 | Ramp ~30-50%/sett. (Tomba), partenza 5-10 |
| Giorni di warm-up minimi per casella nuova | 4 settimane prima del volume pieno; con domini appena registrati valutare 6-8 | Salesforge 2-4 sett., Woodpecker 1-3 mesi |
| Tetto orario | 6 email/ora e mai oltre 10% del limite IONOS orario (50 nei primi 7 giorni) | Rispetta fasce di eta' IONOS (50/100/400/500 per ora) |
| Ritardo tra invii | casuale 90-420 secondi (min 60, max 600), con jitter | Evitare raffiche (Google: ritmo costante) |
| Finestra di invio | lun-ven, 09:00-12:00 e 14:30-17:30 ora locale del destinatario (Europe/Rome), mai festivi italiani | Orario lavorativo B2B; fonte: consenso vendor |
| Destinatari per messaggio | 1 (mai CC/BCC multipli) | Evita pattern di massa e privacy; IONOS Google Workspace limita a 100 via SMTP |
| Follow-up | massimo 2 (3 email totali), a +4 e +9 giorni dal precedente; stop a risposta, bounce o opt-out | Convenzione di settore; riduce reclami |
| Soglia di stop per bounce (per casella, finestra ultimi 50-100 invii) | avviso a 2%; pausa casella a 3% (hard bounce); pausa automatica anche al primo blocco 5.7.x/554 | Hunter/Tomba <2%, >3% critico; Instantly 1% (troppo restrittivo con pochi invii) |
| Soglia reclami/segnalazioni spam | pausa casella a 0,3% (anche 1 segnalazione su 300) e revisione manuale a ogni reclamo | Google 0,1%/0,3% |
| Pre-flight checker | blocca invio se manca SPF o DKIM o MX; avvisa se manca DMARC (p=none minimo); controlla DNSBL ogni giorno | Requisiti Google/Yahoo/Microsoft |
| Contenuto | testo semplice o HTML minimo, max 1 link, nessun allegato, niente tracking pixel, niente link accorciati, firma con ragione sociale, informativa privacy e link/risposta STOP; header List-Unsubscribe (mailto, e se possibile One-Click RFC 8058) | Segnali di contenuto sez. 3; obblighi art. 130 sez. 6 |
| Variazione | 3+ varianti del testo piu' variabili (nome azienda, settore); mai lo stesso corpo identico a >20 destinatari al giorno | Fingerprinting dei filtri (fonte vendor) |
| Igiene lista | sintassi + MX + scarto indirizzi ruolo (o declassamento) + marcatura catch-all come rischiosi + soppressione immediata di hard bounce/opt-out (lista globale tra tutte le caselle e domini) | Consenso vendor, art. 130 |
| Distribuzione | una casella non invia piu' a una stessa azienda/dominio destinatario piu' di 2-3 contatti al giorno; stessi destinatari mai contattati da due caselle diverse | Evita segnali di spam coordinato |
| Monitoraggio | Google Postmaster Tools sul dominio mittente (se i volumi lo permettono), seed test settimanale su Gmail/Outlook/Libero/Aruba, controllo DNSBL giornaliero | Sez. 5 |

Da verificare prima del rilascio: limiti effettivi IONOS per il vostro piano (supporto), selettore DKIM e include SPF IONOS, ToS IONOS sul marketing, licenza Spamhaus, base giuridica per ogni contatto (sez. 6).
