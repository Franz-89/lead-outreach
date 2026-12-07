# Nota legale: cold email B2B in Italia e nell'UE

> **Questa non è consulenza legale.** Riassume la ricerca in `docs/research/deliverability.md` (sezione 6), fatta su snippet e riassunti di provvedimenti non letti per intero. **Va verificata con un consulente** (avvocato o DPO) prima di inviare email a contatti reali. L'app non risolve la questione della base giuridica: la valutazione spetta a te.

## Il quadro

- **Art. 130 Codice privacy (D.Lgs. 196/2003) e ePrivacy.** Le comunicazioni promozionali via email richiedono in via generale il **consenso preventivo**. L'eccezione "soft spam" riguarda indirizzi forniti dall'interessato in occasione dell'acquisto di un prodotto o servizio analogo, con possibilità di opporsi gratuitamente a ogni messaggio. **Non copre un primo contatto a freddo.**
- **Persone giuridiche.** Il Garante (caso OneDirect, 25 marzo 2021) applica l'art. 130 anche ai contraenti persone giuridiche. Un indirizzo di studio professionale è stato trattato come dato personale.
- **Provvedimento del Garante del 14 maggio 2026** (doc. 10263918): una società di lead generation B2B ha scritto a contatti professionali presi da Apollo.io. Il Garante ha ritenuto che i contatti aziendali restano dati personali; che il **legittimo interesse** (art. 6.1.f GDPR) non sostituisce il consenso per le email promozionali; che fonti pubbliche o piattaforme online non bastano; che il titolare deve verificare la filiera dei dati; che l'informativa nel footer era incompleta (art. 14 GDPR). È la posizione più recente e pertinente: **il cold email B2B verso indirizzi nominativi senza consenso è ad alto rischio in Italia**.
- **Indirizzi generici** (`info@`, `amministrazione@`): il rischio è minore se non riferibili a una persona fisica, ma non è escluso. Il modello "opt-out" per le imprese è una tesi dottrinale, non diritto vigente.

## Cosa fa l'app per ridurre il rischio

- Ogni email ha un modo semplice e gratuito per **disiscriversi** (`List-Unsubscribe` con `mailto:` e riga di disiscrizione nel testo).
- La **lista di esclusione** è sempre rispettata e ricontrollata prima di ogni invio. Disiscritti e indirizzi rimbalzati non vengono più contattati.
- Ogni lead ha un campo **provenienza** (registro dell'origine del dato).
- Un solo destinatario per email, nessun tracking, mittente identificato dalla firma dell'azienda.
- Si risponde solo ai thread avviati dall'app.

## Cosa resta a te

- Verificare con un consulente la **base giuridica** di ogni contatto (consenso, rapporto commerciale esistente, altro) e se il legittimo interesse sia sostenibile nel tuo caso.
- Controllare che l'**informativa** art. 13/14 GDPR sia completa (o linkata) in ogni messaggio e che il mittente sia chiaramente identificato.
- Verificare la **filiera dei dati**: da dove arrivano i lead su Jira e con quali garanzie.
- Rispondere alle richieste di accesso e cancellazione dei dati.
- Tenere un registro dell'origine dei dati e della base giuridica. La ricerca suggerisce anche di bloccare l'invio ai contatti senza base giuridica documentata: nell'app questo non è imposto, quindi va gestito da te.
- Verificare i Termini di IONOS sull'uso per email commerciali.
