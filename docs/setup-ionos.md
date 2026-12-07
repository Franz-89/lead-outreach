# Configurare IONOS: SPF, DKIM, DMARC, riscaldamento e limiti

Guida per Tommaso. Sintetizza `docs/research/deliverability.md` (dove ci sono le fonti). Le cifre dei vendor sono indicative; i limiti IONOS vanno verificati con il loro supporto per il tuo piano.

## 1. Cosa controlla l'app prima di inviare

Per ogni casella e dominio mittente (pagina **Salute casella**):

- **Blocca l'invio se fallisce**: record MX, SPF che include IONOS, DKIM presente per un selettore IONOS, connessione SMTP valida.
- **Avvisa (non blocca)**: DMARC mancante.
- **Ogni giorno**: liste nere DNSBL del dominio e dell'IP di invio. Una risposta "non valida" è trattata come "non verificato", mai come "pulito".
- **Continuo**: tasso di rimbalzo degli ultimi 7 giorni (avviso al 2%, pausa automatica della casella al 3%).

Il risultato è un semaforo: con il rosso gli invii della casella si fermano finché il problema non è risolto o non li riattivi a mano.

## 2. ATTENZIONE: valori IONOS non confermati

Il controllo SPF/DKIM cerca valori precisi, definiti in `src/server/health/ionos.ts`:

| Controllo | Valori accettati dal codice |
|---|---|
| Include SPF | `_spf-eu.ionos.com`, `_spf.ionos.com`, `_spf.perfora.net`, `_spf.kundenserver.de` |
| Selettori DKIM provati | `s1-ionos`, `s2-ionos` (se la casella non ne configura uno proprio) |

**Questi valori NON sono stati confermati su un account IONOS reale** (il codice li segna "da confermare con il supporto IONOS"). Procedi così:

1. Apri il pannello DNS di IONOS del dominio e guarda il record SPF (TXT `v=spf1 ...`) e il nome del record DKIM (`<selettore>._domainkey`) che IONOS ha creato.
2. Confrontali con la tabella sopra.
3. Se **differiscono**, la casella resta **bloccata** (il controllo è fail-closed) anche se la configurazione DNS è corretta. In quel caso vanno corretti i valori nel codice o nella configurazione dell'app (`src/server/health/ionos.ts`, oppure il selettore DKIM della casella, se configurabile): segnalalo a chi mantiene il progetto.

## 3. SPF

- Nel DNS del dominio deve esserci **un solo** record TXT che inizia con `v=spf1`, con l'include di IONOS (vedi sopra) e chiusura `~all` o `-all`.
- Massimo 10 lookup DNS in totale. Se hai già altri servizi che inviano per il dominio, aggiungi i loro include allo **stesso** record, non crearne un secondo.
- Se è assente, l'app blocca l'invio.

## 4. DKIM

- Attiva la firma DKIM dal pannello IONOS per il dominio: IONOS crea i record `<selettore>._domainkey.<dominio>`.
- Chiave di almeno 1024 bit, meglio 2048.
- Verifica nel pannello DNS che il selettore creato sia uno di quelli della sezione 2.
- Se è assente, l'app blocca l'invio.

## 5. DMARC

- Record TXT su `_dmarc.<dominio>`. Per iniziare basta `v=DMARC1; p=none; rua=mailto:<tuo indirizzo>`.
- Il controllo dell'app è un avviso (non blocca), ma Gmail, Yahoo e Outlook lo richiedono ai grandi mittenti ed è buona pratica per il cold email. Con pochi invii al giorno sei sotto le soglie "bulk" (5.000 al giorno), non sotto i requisiti base di SPF/DKIM.
- L'intestazione `List-Unsubscribe` (mailto) è già aggiunta dall'app a ogni email.

## 6. Riscaldamento delle caselle

Una casella nuova non deve partire con volumi pieni. Nella procedura guidata indichi la data "In uso dal": il piano di riscaldamento parte da lì.

| Settimana | Email al giorno (predefinito) |
|---|---|
| 1 | 5 |
| 2 | 8 |
| 3 | 12 |
| 4 | 16 |
| 5 e oltre | 20 (regime) |

- Il piano si modifica in Impostazioni dello spazio, "Limiti di invio" (riscaldamento, tetto giornaliero e rigido). Per un dominio appena registrato valuta 6-8 settimane invece di 4.
- Una casella nuova su un dominio nuovo ha reputazione neutra o bassa: meglio più lenti che più veloci.
- Più volume = più caselle e domini, non più email per casella.

## 7. Limiti

| Limite | Valore |
|---|---|
| Email al giorno per casella a regime | 20 predefinito, tetto rigido 40 |
| Pausa tra due invii della stessa casella | casuale tra 90 e 420 secondi |
| Fasce orarie | lun-ven 09:00-12:00 e 14:30-17:30, ora di Roma, mai festivi italiani |
| Destinatari per email | 1 |
| Follow-up | massimo 2, dopo 4 e 9 giorni lavorativi, solo se nessuna risposta |
| Limite orario IONOS (Mail Basic/Business), per età dell'account | 0-7 giorni: 50; 8-14: 100; 15-30: 400; oltre 30: 500 all'ora |

I limiti IONOS sono massimi tecnici molto sopra ciò che è sicuro per la reputazione: l'app li usa solo come tetto di sicurezza. Non è chiaro dalla pagina IONOS se il limite orario valga per casella o per contratto, e non sono stati analizzati i Termini IONOS sull'uso per marketing: verificali con il supporto. Questi limiti non sono stati verificati su ionos.it.

## 8. Da verificare prima di usarla davvero

- Include SPF e selettore DKIM reali nel pannello IONOS (sezione 2).
- Limiti effettivi del tuo piano IONOS e Termini sull'uso per email commerciali.
- Basi giuridiche dei contatti: vedi `docs/legal-note.md`.
- Un test di invio a indirizzi tuoi (Gmail, Outlook) prima del primo invio reale, controllando che le email non finiscano nello spam.
