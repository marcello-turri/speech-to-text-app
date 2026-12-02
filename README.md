# Nota

Carica le registrazioni di una lezione, riordinale e scarica un documento PDF o Word con la trascrizione completa in italiano.

## Avvio

Serve Python 3.10–3.12. Dalla cartella del progetto:

```sh
python -m venv .venv
```

Attiva l'ambiente con `source .venv/bin/activate` su macOS/Linux oppure `.venv\Scripts\Activate.ps1` in PowerShell. Poi esegui:

```sh
python -m pip install -r requirements.txt
python -m uvicorn app:app
```

Apri <http://127.0.0.1:8000>. Il primo audio avvia il download dei pesi di Whisper da Hugging Face e richiede Internet. Le trascrizioni avvengono sulla CPU del computer con faster-whisper, senza chiavi API o servizi a pagamento. Il server non conserva audio né trascrizioni. Tieni aperta la scheda durante il lavoro: mentre trascrive, Nota chiede al telefono di non spegnere lo schermo.

Il modello predefinito è `small` (multilingue, quantizzato a 8 bit). Imposta la variabile d'ambiente `WHISPER_MODEL` a `medium` per provare un modello più grande, con maggiore uso di memoria e tempi di calcolo più lunghi.

Sono supportati MP3, WAV, M4A, AAC, OGG, OPUS, FLAC, WebM e MP4. Puoi aggiungere più registrazioni alla coda e riordinarle. Dopo ogni audio è disponibile un documento parziale che include tutti gli audio completati. Alla fine Nota scarica il documento unico. Se una richiesta fallisce, riprovare nella stessa scheda riutilizza le trascrizioni già completate.

### Registrazioni lunghe

Ogni richiesta trascrive circa 2 minuti di audio e dura al massimo pochi
minuti, anche per lezioni di ore. Nessuna connessione deve restare aperta a
lungo. Il browser divide il file senza decodificarlo: legge solo i byte del
pezzo da inviare, quindi funziona anche sui telefoni. M4A/MP4 (AAC o
MP3), AAC, MP3 e WAV si dividono così. Per OGG, OPUS, FLAC, WebM o M4A in ALAC
il server crea prima una copia AAC compatta, che poi si divide allo stesso modo.
Se il server non riesce, il browser prova a decodificare il file.

Ogni pezzo si ferma in una pausa del parlato vicina ai 2 minuti, così nessuna
parola viene tagliata. Il testo finale del pezzo precedente guida la
punteggiatura di quello successivo.

Se la connessione cade, Nota riprova da sola e riprende dal pezzo interrotto.
Se il telefono sospende la pagina (schermo bloccato, altra app in primo piano),
il lavoro riprende quando la pagina torna visibile. Quando la rete manca, Nota
aspetta che torni. Se il server supera il tempo massimo, i pezzi diventano più
corti. Dopo diversi errori consecutivi Nota si ferma. Il pulsante «Riprendi la
trascrizione» riparte dal punto raggiunto.

Il punto raggiunto e il testo già trascritto restano nel browser
(`localStorage`) finché il documento finale non viene scaricato, per al massimo
14 giorni. Se la scheda viene chiusa o ricaricata, aggiungi di nuovo gli stessi
file: Nota riprende da dove si era fermata.

## Cloud Run

Il container include Whisper `small` e lo esegue in INT8 su CPU. Il download
del modello avviene durante la build. Il deploy usa Milano (`europe-west8`) per
impostazione predefinita, 2 vCPU, 4 GiB, fatturazione a richiesta e zero istanze
minime. Il servizio accetta una trascrizione alla volta e può scalare fino a
un'istanza. Gli audio non vengono conservati tra richieste e non serve un bucket.

Ogni richiesta di trascrizione è indipendente, resta sotto i 24 MiB e dura
pochi minuti al massimo. Per questo l'app funziona anche con le impostazioni
predefinite di Cloud Run: HTTP/1, timeout di 300 secondi e più istanze. Un
deploy continuo da GitHub, con Cloud Build che pubblica ogni push su `main`,
non richiede altre modifiche. Solo la copia compatta di OGG, FLAC e WebM
richiede l'invio del file intero in una richiesta: con HTTP/1 il limite è di
32 MiB. Oltre questo limite, Nota prova a decodificare il file nel browser.

Da Cloud Shell o da un terminale con Google Cloud CLI autenticata, usa un
progetto con fatturazione attiva e permessi di deploy da sorgente. Alla prima
esecuzione, Google Cloud può chiedere di abilitare Cloud Run, Cloud Build e
Artifact Registry e di creare il repository per le immagini.

```sh
./deploy-cloud-run.sh PROJECT_ID
gcloud run services proxy nota --project=PROJECT_ID --region=europe-west8 --port=8080
```

Apri <http://127.0.0.1:8080> dal computer che esegue il proxy, oppure usa
**Anteprima web** sulla porta 8080 in Cloud Shell. Il servizio è privato e il
proxy usa l'account Google Cloud attivo, che deve avere il permesso di invocarlo.
Lo script imposta un timeout di 60 minuti per richiesta, ma i pezzi di 2
minuti ne usano solo una piccola parte.

Cloud Run fattura il tempo di elaborazione. Anche le build e le immagini
conservate in Artifact Registry possono generare costi.

### Diagnosi di una trascrizione

Quando Nota mostra un riferimento, cercalo in Esplora log con
`jsonPayload.request_id="RIFERIMENTO"`. Per trovare anche il log HTTP nativo
di Cloud Run, usa l'orario e, se presente, il valore di `jsonPayload.trace_id`
come ultimo componente del campo `trace` nei log delle richieste.

`request_started` indica che la richiesta è arrivata all'app.
`request_body_received` indica che l'upload del pezzo è completo. Gli eventi
`audio_decoded`, `model_lock_wait`, `model_lock_acquired` e
`segment_started` / `segment_finished` mostrano dove è arrivata
l'elaborazione. `result_reused` indica un nuovo tentativo che riusa un
risultato già calcolato. `audio_converted` riguarda la copia compatta dei
formati non divisibili nel browser. `request_error` riporta il tipo di
eccezione e la fase. Un timeout o l'arresto del container può lasciare come
ultima voce l'inizio di una fase. Nessun evento contiene nomi dei file, audio
o trascrizioni.
