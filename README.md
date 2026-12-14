# Fantacalcio PWA

App Fantacalcio **installabile sul telefono e condivisibile con un link**, indipendente da Muse. È un sito statico in HTML/CSS/JavaScript vanilla, senza build e senza dipendenze da installare.

Ogni utente che apre lo stesso link ha la **propria copia dei dati sul proprio telefono**: rosa, prezzi pagati, crediti, nome squadra e regole della lega sono salvati in `localStorage`. Non c'è account e i dati di un amico non sono visibili agli altri. L'unico server è quello piccolo delle notifiche push (vedi sotto), usato solo se l'utente le attiva.

## Cosa fa

- Menu semplificato a tre trattini ☰, interfaccia italiana mobile-first.
- Sezioni: Home, La mia squadra, Crea formazione, Notifiche rosa, Analizza scambio, Asta, Mercato e statistiche, Infortunati e probabili, Trasparenza e fonti.
- Catalogo Serie A 2026-27 caricato a runtime dall'API pubblica ESPN (squadre, rose/statistiche, classifica, calendario), con stagione visibile, fonte e orario di aggiornamento.
- Se la fetch live fallisce per rete/CORS, l'app mostra errore e orario del tentativo e usa cache locale o lo snapshot incluso in `data/catalog-snapshot.json`, dichiarandolo.
- Rosa personale: aggiungi/rimuovi giocatori dal catalogo, prezzo pagato, ruolo efficace modificabile secondo la tua lega (es. Chukwueze C anche se il catalogo lo classifica A), crediti totali/rimasti, regole bonus/malus, modificatore difesa, capitano attivo/non attivo e numero massimo di sostituzioni.
- Rosa vuota all'avvio, con pulsante opzionale **Carica rosa di esempio** (US TICCHIU, modificabile) e import/export JSON dei propri dati.
- Formazione intelligente: moduli standard, titolari, panchina protetta, capitano, indisponibili esclusi, dubbi/ballottaggi penalizzati, moduli alternativi.
- Analizza scambio: selettori DAI dalla propria rosa e RICEVI dal catalogo, ricerca senza accenti, più giocatori per lato, voto 1-10, verdetto e motivazione con valore futuro.
- Asta: budget per ruolo, prezzo massimo consigliato, simulazione offerta e rilancio avversario.
- Mercato/statistiche: migliori acquisti stimati, trend in crescita/calo quando esistono almeno due snapshot in giorni diversi (altrimenti “dato non disponibile”), confronto giocatori.
- **Si aggiorna da sola**: catalogo/statistiche/classifica/calendario e infortuni ESPN a ogni apertura e ogni 6 ore; nuova versione dell'app segnalata con banner “Tocca per aggiornare” (rosa e dati locali intatti). Vedi “Aggiornamento automatico” sotto.
- Infortunati/probabili: infortuni ESPN automatici + snapshot curato datato in `data/availability.json` per probabili/ballottaggi, con fonti linkate.
- **Notifiche rosa**: avvisi quando un giocatore della propria rosa fa gol, fa assist, prende giallo/rosso o risulta infortunato/indisponibile. Interruttori per tipo di evento, elenco ultimi avvisi e pulsante “Controlla ora”. Con **Attiva notifiche sul telefono** l'app si iscrive al server push `https://fanta-notifiche.gabrymary81.workers.dev` (Cloudflare Worker gratuito): da lì le notifiche arrivano **anche ad app chiusa e telefono bloccato**, su iPhone con app in schermata Home (iOS 16.4+) e su Android con app installata da Chrome. Rosa e preferenze vengono re-inviate al server quando cambiano e a ogni apertura; **Disattiva** cancella l'iscrizione da server e telefono. Se il server non è raggiungibile, l'app lo dichiara e gli avvisi valgono per ora solo ad app aperta (controllo ogni 60 secondi, deduplica persistita, baseline al primo controllo). **Privacy**: al server vanno solo l'iscrizione push del telefono, id/nomi/squadre dei giocatori in rosa e le preferenze eventi, con un id anonimo generato sul telefono: nessun nome, nessuna email, nessun account. L'infortunio in partita può non essere segnalato subito dalla fonte ESPN.
- Trasparenza: fonti, orari, limiti, export catalogo JSON/CSV e dati utente.
- PWA installabile: `manifest.webmanifest`, icone 192/512 e maskable, service worker network-first per HTML e JSON dati (niente utenti intrappolati su versioni vecchie) e fallback offline con cache dichiarata.

## Avvio locale

Serve un server HTTP locale (service worker e fetch dei JSON non funzionano bene da `file://`):

```bash
cd fantacalcio-pwa
python3 -m http.server 8000
```

Poi apri <http://localhost:8000> nel browser. Su telefono, per provare installazione e service worker serve **HTTPS** (oppure localhost sullo stesso dispositivo): usa uno degli hosting sotto.

## Test

```bash
node --check app.js
node --check sw.js
node tests/smoke.test.cjs
python3 -m py_compile scripts/update-snapshot.py
python3 tests/test_update_snapshot.py
```

Lo smoke test verifica manifest/icone, snapshot catalogo, rosa di esempio da 25 giocatori e 999 crediti, ricerca senza accenti, ruolo efficace di Chukwueze, formazione con 11 titolari ed esclusione dei cinque indisponibili noti, capitano disponibile solo con regola attiva e assente con capitano disattivato, sostituzioni dichiarate e copertura panchina, analisi scambio, budget asta, parser infortuni ESPN, merge con precedenza allo snapshot curato, esclusione in formazione di un indisponibile aggiunto da ESPN, workflow GitHub Actions e service worker. I test Python verificano parser infortuni, validazione catalogo e scrittura solo-se-cambiato, senza rete.

## Pubblicazione e link da condividere

Non è stato pubblicato nulla automaticamente: serve che il proprietario scelga un hosting e autorizzi la pubblicazione con il proprio account.

### Via consigliata per link + auto-aggiornamento completo: GitHub

È l'unica via gratuita in cui **dati e app si aggiornano da soli** senza che tu debba ricaricare file a mano: un robot gratuito di GitHub (GitHub Actions) aggiorna i dati ESPN ogni giorno e più spesso nei giorni di giornata, li salva nel repository e il sito si ripubblica da solo.

Passo-passo semplice:

1. Crea un account gratuito su <https://github.com> (se non ce l'hai).
2. Crea un nuovo repository, ad esempio `fantacalcio-pwa`. Può essere **pubblico** (consigliato per GitHub Pages gratuito).
3. Carica **il contenuto** di questa cartella nella root del repository, **inclusa la cartella nascosta `.github`** con il workflow di aggiornamento e il file `.nojekyll`. Se carichi da interfaccia web e `.github` non viene caricata, crea a mano il file `.github/workflows/update-data.yml` copiando quello incluso nel progetto.
4. Nel repository vai in **Settings → Actions → General → Workflow permissions** e scegli **Read and write permissions**, poi salva. Serve perché il robot possa salvare i dati aggiornati.
5. Vai in **Settings → Pages**: in **Build and deployment** scegli **Deploy from a branch**, branch `main`, cartella `/ (root)`, poi salva. Dopo qualche minuto il link sarà tipo `https://TUO-UTENTE.github.io/fantacalcio-pwa/`.
6. Vai nella scheda **Actions**, apri **Aggiorna dati Fantacalcio** e premi **Run workflow** una prima volta a mano: deve finire verde e, se i dati ESPN sono cambiati, creare un commit automatico.
7. Manda il link agli amici. Ognuno lo apre, installa l'app sulla schermata Home e inserisce la propria rosa sul proprio telefono.

Da quel momento non devi fare niente per i dati ESPN: il workflow gira da solo (vedi orari sotto), committa solo se i dati cambiano davvero e GitHub Pages ripubblica il sito. Gli utenti ricevono dati e nuova versione dell'app alla riapertura, con banner di aggiornamento quando serve.

**Alternativa con lo stesso auto-aggiornamento:** collega lo stesso repository GitHub a Netlify (Netlify → Add new site → Import an existing project → GitHub). Ogni commit automatico del robot fa ripubblicare Netlify. Il link sarà tipo `https://nome.netlify.app`.

### Netlify Drop manuale (semplice, ma NON si aggiorna da solo)

1. Vai su <https://app.netlify.com/drop>, crea un account gratuito o accedi.
2. Trascina la cartella `fantacalcio-pwa` (o decomprimi lo zip e trascina la cartella).
3. Netlify mostra un link tipo `https://nome-casuale.netlify.app` da mandare agli amici.

Attenzione: con Netlify Drop l'app sul telefono aggiorna comunque catalogo e infortuni ESPN a runtime quando la fonte risponde dal browser, ma i file pubblicati (snapshot incluso, infortuni pubblicati, nuove versioni dell'app) **non** si aggiornano finché non ricarichi tu la cartella in **Deploys**. Per l'auto-aggiornamento completo usa GitHub come sopra.

### Vercel

Collega il repository GitHub a Vercel (consigliato, si ripubblica a ogni commit automatico) oppure usa la CLI `vercel --prod` dalla cartella del progetto. Link tipo `https://fantacalcio-pwa.vercel.app`.

Attenzione sottocartelle: `start_url` e `scope` nel manifest sono relativi (`./`), quindi l'app funziona anche pubblicata in una sottocartella come su GitHub Pages.

## Installazione sul telefono

- **iPhone/iPad con Safari:** apri il link → **Condividi** → **Aggiungi a schermata Home** → **Aggiungi**.
- **Android/Chrome:** apri il link → **Installa app** se compare il prompt, oppure menu ⋮ → **Installa app** / **Aggiungi a schermata Home**.

L'installazione richiede HTTPS, tranne che su localhost.

## Aggiornamento automatico

### Cosa si aggiorna da solo

| Cosa | Come | Frequenza |
|---|---|---|
| Catalogo giocatori, statistiche, classifica, calendario | Fetch ESPN dall'app installata + snapshot pubblicato aggiornato da GitHub Actions | A ogni apertura, poi ogni 6 ore se l'app resta aperta/torna visibile; snapshot pubblicato ogni giorno e più spesso ven–lun |
| Infortuni | Endpoint ESPN `.../ita.1/injuries` dal telefono; se il browser lo blocca (CORS/formato), file `data/espn-injuries.json` aggiornato da GitHub Actions; in ultima istanza cache locale o infortuni nelle rose ESPN | Come sopra |
| Nuova versione dell'app | Service worker network-first per HTML/JSON + controllo aggiornamenti | A ogni apertura e ogni 6 ore; banner “Nuova versione disponibile, tocca per aggiornare”, rosa e dati locali intatti |
| Ripubblicazione del sito | GitHub Actions committa i JSON cambiati → GitHub Pages (o Netlify/Vercel collegati al repo) ripubblica | Quotidiano 05:17 UTC (06:17 in Italia d'inverno, 07:17 d'estate) + ven–lun anche 10:17 e 16:17 UTC |

In app vedi sempre: fonte, origine dei dati mostrati (live / file pubblicato / cache locale / snapshot incluso), orario dell'ultimo aggiornamento riuscito, prossimo tentativo automatico ed eventuali errori. Se sei offline o ESPN non risponde, l'app usa gli ultimi dati buoni in cache e lo dichiara con data e ora. Il pulsante **Aggiorna ora** resta disponibile in alto.

Lo script `scripts/update-snapshot.py` (usato da GitHub Actions) valida i dati prima di scrivere: se ESPN restituisce risposte vuote o incomplete (meno di 600 giocatori, squadre diverse da 20, infortuni vuoti), **non sovrascrive** i dati buoni già pubblicati. Scrive solo se il contenuto cambia davvero, così i commit automatici avvengono solo con cambiamenti reali.

### Cosa resta semi-manuale, e perché

**Probabili formazioni, ballottaggi e rientri in ottica Fantacalcio** non hanno una fonte API pubblica affidabile e gratuita: i siti che li pubblicano non offrono un feed stabile da interrogare automaticamente. Perciò restano uno **snapshot curato** in un unico file, `data/availability.json`, che ha precedenza sugli infortuni ESPN dove è più specifico (dubbi, percentuali di titolarità, rientri per giornata).

Chi mantiene l'app lo aggiorna a ogni giornata (giornata, `snapshotAt`, fonti linkate, giocatori con stato/percentuale/motivo) e committa: il sito si ripubblica da solo e gli utenti ricevono l'aggiornamento alla riapertura. Se lo snapshot ha più di 5 giorni, l'app lo segnala in rosso come vecchio e non affidabile.

Lo snapshot incluso è quello verificato l'**11 dicembre 2026 per la 15ª giornata**.

### Comandi manuali (facoltativi)

```bash
python3 scripts/update-snapshot.py              # catalogo + infortuni ESPN
python3 scripts/update-snapshot.py --catalog-only
python3 scripts/update-snapshot.py --injuries-only
python3 scripts/make-icons.py                   # rigenera icone (richiede Pillow)
```

## Limiti reali

- ESPN è una fonte pubblica non ufficiale per questo uso: rose, statistiche, classifica e calendario possono cambiare formato o non rispondere. L'app gestisce l'errore e usa cache/snapshot, dichiarandolo.
- ESPN non fornisce quotazioni ufficiali Fantacalcio, voti ufficiali, porta inviolata o probabili formazioni complete.
- Fantamedia, valore, titolarità stimata, trend, previsioni, voto scambio e prezzo massimo d'asta sono **stime trasparenti dell'app**, non dati ufficiali e non garanzie di rendimento.
- Per i portieri, in assenza del dato porta inviolata, la stima usa gol subiti e parate in modo prudente.
- Gli infortuni ESPN si aggiornano automaticamente, ma l'endpoint ESPN non è un'API ufficiale documentata: formato e disponibilità possono cambiare. L'app gestisce l'errore con file pubblicato, cache e snapshot curato, dichiarando origine e orario. Probabili/ballottaggi dipendono invece dallo snapshot curato datato: se non viene aggiornato, l'app lo segnala come vecchio, ma le decisioni possono essere sbagliate.
- L'auto-aggiornamento completo alla pubblicazione richiede GitHub (Actions + Pages, o Netlify/Vercel collegati al repository). Con Netlify Drop manuale i file pubblicati non si aggiornano da soli.
- Nessuna sincronizzazione tra dispositivi: export/import JSON è il modo per spostare la propria rosa. Cancellare i dati del browser cancella la rosa locale.
- Il modificatore difesa è registrato nelle regole, ma la tabella punti esatta dipende dalla lega dell'utente e non è nel feed ESPN.

## Struttura

```text
fantacalcio-pwa/
  index.html
  styles.css
  app.js
  manifest.webmanifest
  sw.js
  icons/
  .github/workflows/update-data.yml   (auto-aggiornamento dati)
  data/
    availability.json        (probabili/ballottaggi curati, semi-manuale)
    catalog-snapshot.json    (automatico)
    espn-injuries.json       (automatico)
    example-squad.json
  scripts/
    make-icons.py
    update-snapshot.py
  tests/
    smoke.test.cjs
    test_update_snapshot.py
  netlify.toml
  vercel.json
  .nojekyll
  README.md
```
