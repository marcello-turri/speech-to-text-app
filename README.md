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

Apri <http://127.0.0.1:8000>. Il primo audio avvia il download dei pesi di Whisper da Hugging Face e richiede Internet. Le trascrizioni avvengono sulla CPU del computer con faster-whisper, senza chiavi API o servizi a pagamento. Audio e trascrizioni non vengono salvati dall'app. Tieni aperta la scheda durante il lavoro.

Il modello predefinito è `small` (multilingue, quantizzato a 8 bit). Imposta la variabile d'ambiente `WHISPER_MODEL` a `medium` per provare un modello più grande, con maggiore uso di memoria e tempi di calcolo più lunghi.

Sono supportati MP3, WAV, M4A, AAC, OGG, OPUS, FLAC, WebM e MP4. Puoi aggiungere più registrazioni alla coda e riordinarle. Dopo ogni audio è disponibile un documento parziale che include tutti gli audio completati. Alla fine Nota scarica il documento unico. Se una richiesta fallisce, riprovare nella stessa scheda riutilizza le trascrizioni già completate.

Nota prova a inviare gli audio più lunghi di 5 minuti in parti WAV da massimo 5 minuti. Ogni parte ha una richiesta separata. In caso di errore, riprovare nella stessa scheda riprende dalla prima parte incompleta. La suddivisione nel browser richiede memoria sufficiente e il supporto per il codec. Quando il browser non riesce a suddividere un file entro il limite di upload, il server può decodificarlo in segmenti da massimo 30 minuti nella stessa richiesta. Il testo viene ricomposto sotto il nome originale.

## Cloud Run

Il container include Whisper `small` e lo esegue in INT8 su CPU. Il download
del modello avviene durante la build. Il deploy usa Milano (`europe-west8`) per
impostazione predefinita, 2 vCPU, 4 GiB, fatturazione a richiesta e zero istanze
minime. Il servizio accetta una trascrizione alla volta e può scalare fino a
un'istanza. HTTP/2 end-to-end consente il caricamento dei file fino a 250 MB senza
un bucket per le registrazioni. Gli audio non vengono conservati tra richieste.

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
Il timeout è di 60 minuti per richiesta. Gli audio inviati interi vengono
suddivisi durante la decodifica, all’interno della stessa richiesta.

Cloud Run fattura il tempo di elaborazione. Anche le build e le immagini
conservate in Artifact Registry possono generare costi.

### Diagnosi di una trascrizione

Quando Nota mostra un riferimento, cercalo in Esplora log con
`jsonPayload.request_id="RIFERIMENTO"`. Per trovare anche il log HTTP nativo
di Cloud Run, usa l'orario e, se presente, il valore di `jsonPayload.trace_id`
come ultimo componente del campo `trace` nei log delle richieste.

`request_started` indica che la richiesta è arrivata all'app.
`request_body_received` indica che l'upload è completo. Gli eventi
`model_lock_wait`, `model_ready`, `audio_decode_started` e
`segment_started` / `segment_finished` mostrano dove è arrivata
l'elaborazione. `request_error` riporta il tipo di eccezione e la fase.
Un timeout o l'arresto del container può lasciare come ultima voce l'inizio
di una fase. Nessun evento contiene nomi dei file, audio o trascrizioni.
