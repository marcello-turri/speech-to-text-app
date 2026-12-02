import { openSource, UnsupportedMedia } from './media.js';

const files = document.querySelector('#files');
const drop = document.querySelector('#drop');
const queue = document.querySelector('#queue');
const form = document.querySelector('#workflow');
const start = document.querySelector('#start');
const download = document.querySelector('#download');
const progress = document.querySelector('#progress');
const bar = document.querySelector('#bar');
const queueProgressLabel = document.querySelector('#queue-progress-label');
const audioProgress = document.querySelector('#audio-progress');
const audioBar = document.querySelector('#audio-bar');
const audioProgressLabel = document.querySelector('#audio-progress-label');
const status = document.querySelector('#status');
const error = document.querySelector('#error');
const formats = Array.from(document.querySelectorAll('[name="format"]'));
const recordings = [];
const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;
const SAMPLE_RATE = 16_000;
// Each request carries about two minutes of audio, so it ends in about a
// minute even on a small server and a dropped connection costs little.
const SEGMENT_SECONDS = 120;
const LOOKAHEAD_SECONDS = 20;
const MIN_SEGMENT_SECONDS = 30;
// Below the 32 MiB request limit of HTTP/1 on Cloud Run.
const MAX_PIECE_BYTES = 24 * 1024 * 1024;
const MAX_ATTEMPTS = 8;
const PIECE_TIMEOUT_MS = 8 * 60_000;
const CONVERT_TIMEOUT_MS = 20 * 60_000;
const EXPORT_TIMEOUT_MS = 2 * 60_000;
const PROMPT_CHARACTERS = 400;
const RETRY_STATUSES = new Set([408, 425, 429, 500, 502, 503]);
const STORAGE_PREFIX = 'nota:progress:';
const STORAGE_DAYS = 14;
const UNREADABLE_FILE = 'Il browser non riesce più a leggere questo file. Rimuovilo e aggiungilo di nuovo: '
  + 'la trascrizione riprenderà da dove si è fermata.';
let running = false;
let lastDocument;
let wakeLock;
let wakeLockPending = false;
let visibilityChanges = 0;
let interruptPause = () => {};

// ---------- Progress kept in the browser ----------

function storageKey(file) {
  return STORAGE_PREFIX + JSON.stringify([file.name, file.size, file.lastModified]);
}

function saveProgress(recording) {
  const { job } = recording;
  const value = recording.text !== undefined
    ? { text: recording.text, saved: Date.now() }
    : { position: job.position, parts: job.parts, duration: job.source?.duration, saved: Date.now() };
  try {
    localStorage.setItem(storageKey(recording.file), JSON.stringify(value));
  } catch {
    // Storage full or disabled: progress is kept in this tab only.
  }
}

function loadProgress(file) {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey(file)));
    if (typeof value?.text === 'string' && value.text) return { text: value.text };
    if (Number.isFinite(value?.position) && value.position > 0 && Array.isArray(value.parts)
      && value.parts.every(part => typeof part === 'string')) {
      return { position: value.position, parts: value.parts, duration: value.duration };
    }
  } catch {
    // Unreadable entry: start again.
  }
  return undefined;
}

function forgetProgress(file) {
  try {
    localStorage.removeItem(storageKey(file));
  } catch {
    // Nothing to clean.
  }
}

function pruneProgress() {
  try {
    const oldest = Date.now() - STORAGE_DAYS * 86_400_000;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(STORAGE_PREFIX) && !(JSON.parse(localStorage.getItem(key))?.saved > oldest)) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Storage unavailable.
  }
}

function percentOf(position, duration) {
  return duration > 0 ? Math.min(99, Math.floor(100 * position / duration)) : 0;
}

// ---------- Interface ----------

function clearResult() {
  lastDocument = undefined;
  progress.hidden = true;
  audioProgress.hidden = true;
  status.textContent = '';
  error.textContent = '';
}

function hasProgress(recording) {
  return recording.text !== undefined || recording.job?.parts.length > 0;
}

function render() {
  files.disabled = running;
  start.disabled = running || recordings.length === 0;
  if (running) {
    start.textContent = 'Trascrizione in corso…';
  } else if (recordings.some(hasProgress) && recordings.some(recording => recording.text === undefined)) {
    start.textContent = 'Riprendi la trascrizione';
  } else {
    start.textContent = 'Trascrivi e scarica';
  }
  download.hidden = !lastDocument;
  if (lastDocument) {
    download.textContent = lastDocument.count === recordings.length
      ? 'Scarica documento'
      : `Scarica parziale (${lastDocument.count}/${recordings.length})`;
  }
  formats.forEach(input => { input.disabled = running; });
  queue.replaceChildren();

  recordings.forEach((recording, index) => {
    const row = document.createElement('li');
    row.innerHTML = '<span class="number"></span><span class="file-info"><b></b><small></small></span><span class="controls"></span>';
    row.querySelector('.number').textContent = index + 1;
    row.querySelector('b').textContent = recording.file.name;
    row.querySelector('small').textContent = recording.state;

    const actions = [
      ['↑', 'Sposta su', index === 0, () => {
        [recordings[index - 1], recordings[index]] = [recordings[index], recordings[index - 1]];
      }],
      ['↓', 'Sposta giù', index === recordings.length - 1, () => {
        [recordings[index], recordings[index + 1]] = [recordings[index + 1], recordings[index]];
      }],
      ['×', 'Rimuovi', false, () => recordings.splice(index, 1)],
    ];
    for (const [icon, label, disabled, action] of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = icon;
      button.title = label;
      button.setAttribute('aria-label', label + ' ' + recording.file.name);
      button.disabled = running || disabled;
      button.onclick = () => {
        action();
        clearResult();
        render();
        const updated = Array.from(queue.children).find(item =>
          item.querySelector('b').textContent === recording.file.name);
        const target = updated || queue.children[Math.min(index, recordings.length - 1)];
        (target?.querySelector('button:not(:disabled)') || files).focus();
      };
      row.querySelector('.controls').append(button);
    }
    queue.append(row);
  });
}

function addFiles(selection) {
  if (running) return;
  const issues = [];
  let added = false;
  for (const file of selection) {
    if (!/\.(mp3|wav|m4a|aac|ogg|opus|flac|webm|mp4)$/i.test(file.name)) {
      issues.push(file.name + ' · formato non supportato.');
    } else if (!file.size) {
      issues.push(file.name + ' · il file è vuoto.');
    } else {
      const recording = { file, state: 'In attesa' };
      const stored = loadProgress(file);
      if (stored?.text) {
        recording.text = stored.text;
        recording.state = 'Trascritto';
      } else if (stored) {
        recording.job = { position: stored.position, parts: stored.parts, segmentSeconds: SEGMENT_SECONDS };
        recording.state = `Da riprendere · ${percentOf(stored.position, stored.duration)}%`;
      }
      recordings.push(recording);
      added = true;
    }
  }
  if (added) clearResult();
  error.textContent = issues.join(' ');
  render();
}

files.addEventListener('change', () => {
  addFiles(files.files);
  files.value = '';
});
drop.addEventListener('dragover', event => {
  event.preventDefault();
  if (!files.disabled) drop.classList.add('dragging');
});
drop.addEventListener('dragleave', () => drop.classList.remove('dragging'));
drop.addEventListener('drop', event => {
  event.preventDefault();
  drop.classList.remove('dragging');
  addFiles(event.dataTransfer.files);
});
formats.forEach(input => input.addEventListener('change', () => {
  clearResult();
  render();
}));

function updateAudioProgress(label, percent) {
  audioProgress.hidden = false;
  audioProgressLabel.textContent = Number.isFinite(percent) ? `${label} · ${percent}%` : label;
  if (Number.isFinite(percent)) {
    audioBar.value = percent;
  } else {
    audioBar.removeAttribute('value');
  }
}

// ---------- Staying alive on phones ----------

async function keepScreenOn() {
  if (!running || wakeLock || wakeLockPending || document.visibilityState !== 'visible' || !navigator.wakeLock) return;
  wakeLockPending = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (running) {
      wakeLock = lock;
      lock.addEventListener('release', () => {
        if (wakeLock === lock) wakeLock = undefined;
      });
    } else {
      lock.release().catch(() => {});
    }
  } catch {
    // Not allowed (battery saver, unsupported browser): the work continues anyway.
  } finally {
    wakeLockPending = false;
  }
}

function allowScreenOff() {
  const lock = wakeLock;
  wakeLock = undefined;
  lock?.release().catch(() => {});
}

document.addEventListener('visibilitychange', () => {
  visibilityChanges++;
  if (document.visibilityState === 'visible') {
    keepScreenOn();
    interruptPause();
  }
});
window.addEventListener('online', () => interruptPause());
window.addEventListener('beforeunload', event => {
  if (running) event.preventDefault();
});

function pause(milliseconds) {
  return new Promise(resolve => {
    const timer = setTimeout(finish, milliseconds);
    function finish() {
      clearTimeout(timer);
      interruptPause = () => {};
      resolve();
    }
    interruptPause = finish;
  });
}

// ---------- Requests ----------

function requestFailure(message, reference, { status, retry = false } = {}) {
  const failure = new Error(`${message} Riferimento: ${reference}.`);
  failure.status = status;
  failure.retry = retry;
  return failure;
}

async function post(url, options, expectedType, read, timeout) {
  const reference = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const headers = { ...options.headers, 'X-Nota-Request-Id': reference };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    let response;
    try {
      response = await fetch(url, { method: 'POST', ...options, headers, signal: controller.signal });
    } catch {
      throw requestFailure('Connessione interrotta o accesso scaduto.', reference, { retry: true });
    }

    const responseReference = response.headers.get('X-Nota-Request-Id');
    const id = /^[a-f0-9]{32}$/.test(responseReference ?? '') ? responseReference : reference;
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      let message = 'Richiesta non riuscita.';
      if (response.status === 504) {
        message = 'Il server ha superato il tempo massimo per questa richiesta.';
      } else if (response.status === 401 || response.status === 403) {
        message = 'Accesso non autorizzato o sessione scaduta. Ricarica la pagina e accedi di nuovo.';
      } else if (typeof body?.detail === 'string') {
        message = body.detail;
      } else if (response.status === 503 || response.status === 429) {
        message = 'Il servizio è temporaneamente occupato o non disponibile.';
      }
      throw requestFailure(`HTTP ${response.status} · ${message}`, id,
        { status: response.status, retry: RETRY_STATUSES.has(response.status) });
    }
    if (!response.headers.get('Content-Type')?.startsWith(expectedType)) {
      throw requestFailure('Risposta inattesa. Ricarica la pagina e verifica di avere ancora accesso a Nota.', id,
        { status: response.status });
    }
    try {
      return { data: await read(response), id };
    } catch {
      throw requestFailure('Connessione interrotta durante la risposta.', id, { retry: true });
    }
  } finally {
    clearTimeout(timer);
  }
}

// Retries temporary failures. Failures while the page is hidden or offline
// (phone locked, another app in front) do not count towards the limit.
async function withRetries(task, report) {
  let attempts = 0;
  let failures = 0;
  for (;;) {
    while (navigator.onLine === false) {
      report('Connessione assente · riprendo appena torna');
      await pause(30_000);
    }
    const changes = visibilityChanges;
    try {
      return await task();
    } catch (failure) {
      if (!failure.retry) throw failure;
      attempts++;
      if (changes === visibilityChanges && document.visibilityState === 'visible' && navigator.onLine !== false) {
        failures++;
      }
      if (failures >= MAX_ATTEMPTS) throw failure;
      const seconds = Math.min(30, 2 ** attempts);
      report(`Connessione interrotta · nuovo tentativo tra ${seconds} s`);
      await pause(seconds * 1000);
    }
  }
}

// ---------- Audio sources ----------

function audioDuration(file) {
  return new Promise(resolve => {
    const audio = document.createElement('audio');
    const url = URL.createObjectURL(file);
    const timer = setTimeout(() => finish(), 5_000);
    function finish(seconds) {
      clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.removeAttribute('src');
      URL.revokeObjectURL(url);
      resolve(seconds);
    }
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : undefined);
    audio.onerror = () => finish();
    audio.src = url;
  });
}

function wholeFile(file, duration) {
  return {
    kind: 'auto',
    duration,
    bytesPerSecond: 0,
    piece: async () => ({ blob: file, kind: 'auto', skip: 0, end: duration, final: true }),
  };
}

function encodeWav(audio, startSample, endSample) {
  const length = endSample - startSample;
  const buffer = new ArrayBuffer(44 + length * 2);
  const view = new DataView(buffer);
  // PCM mono, 16 bit, little-endian.
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, buffer.byteLength - 8, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, audio.sampleRate, true);
  view.setUint32(28, audio.sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, length * 2, true);

  const channels = Array.from({ length: audio.numberOfChannels },
    (_, channel) => audio.getChannelData(channel));
  for (let sample = 0; sample < length; sample++) {
    let sum = 0;
    for (const channel of channels) sum += channel[startSample + sample];
    const value = Math.max(-1, Math.min(1, sum / channels.length));
    view.setInt16(44 + sample * 2, value * 32767, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

async function decodeInBrowser(file) {
  const context = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const audio = await context.decodeAudioData(await file.arrayBuffer());
  return {
    kind: 'wav',
    duration: audio.duration,
    bytesPerSecond: 2 * audio.sampleRate,
    async piece(start, length) {
      const from = Math.min(audio.length - 1, Math.floor(start * audio.sampleRate));
      const to = Math.min(audio.length, Math.max(from + 1, Math.ceil((start + length) * audio.sampleRate)));
      return {
        blob: encodeWav(audio, from, to),
        kind: 'wav',
        skip: Math.max(0, start - from / audio.sampleRate),
        end: to / audio.sampleRate,
        final: to >= audio.length,
      };
    },
  };
}

// For formats the browser cannot split (OGG, OPUS, FLAC, WebM…): the server
// sends back a compact AAC copy that can be split like any other file.
async function convertedSource(recording, report) {
  let conversionFailure;
  if (recording.file.size <= MAX_UPLOAD_BYTES) {
    report('Conversione del file sul server');
    try {
      const { data } = await withRetries(() => {
        const body = new FormData();
        body.append('file', recording.file);
        return post('/api/convert', { body }, 'audio/aac', response => response.blob(), CONVERT_TIMEOUT_MS);
      }, report);
      const source = await openSource(new File([data], 'convertito.aac', { type: 'audio/aac' }));
      return { ...source, fallback: true };
    } catch (failure) {
      if (failure.status === 401 || failure.status === 403) throw failure;
      conversionFailure = failure;
    }
  }
  report('Decodifica nel browser');
  try {
    return { ...await decodeInBrowser(recording.file), fallback: true };
  } catch {
    if (conversionFailure && conversionFailure.status !== 413) throw conversionFailure;
    throw new Error('Questo formato non si può dividere in parti. Convertilo in M4A o MP3 e riprova.');
  }
}

// Phones can revoke access to a picked file, for example after hours in the background.
function unreadableFile(failure) {
  return failure?.name === 'NotReadableError' || failure?.name === 'NotFoundError';
}

async function openRecording(recording, report) {
  try {
    return await openSource(recording.file);
  } catch (failure) {
    if (unreadableFile(failure)) throw new Error(UNREADABLE_FILE);
    if (!(failure instanceof UnsupportedMedia)) throw failure;
  }
  const duration = await audioDuration(recording.file);
  if (duration !== undefined && duration <= SEGMENT_SECONDS + LOOKAHEAD_SECONDS
    && recording.file.size <= MAX_PIECE_BYTES) {
    return wholeFile(recording.file, duration);
  }
  return convertedSource(recording, report);
}

// ---------- Transcription ----------

async function sendPiece(piece, target, prompt, extension) {
  const body = new FormData();
  body.append('kind', piece.kind);
  body.append('skip', String(piece.skip));
  if (target !== undefined) body.append('target', String(target));
  if (prompt) body.append('prompt', prompt);
  body.append('file', piece.blob, `parte.${piece.kind === 'auto' ? extension : piece.kind}`);
  const { data, id } = await post('/api/segment', { body }, 'application/json',
    response => response.json(), PIECE_TIMEOUT_MS);
  if (typeof data?.text !== 'string' || !Number.isFinite(data.consumed)) {
    throw requestFailure('Risposta del server non valida.', id, { retry: true });
  }
  return data;
}

function promptFor(job) {
  // The end of the previous piece keeps punctuation and terms consistent.
  return job.parts.join(' ').replace(/\s+/g, ' ').trim().slice(-PROMPT_CHARACTERS);
}

async function transcribeRecording(recording, report) {
  const job = recording.job ??= { position: 0, parts: [], segmentSeconds: SEGMENT_SECONDS };
  if (!job.source) {
    recording.state = 'Preparazione';
    render();
    report('Lettura del file');
    job.source = await openRecording(recording, report);
    if (job.source.kind === 'auto') {
      job.position = 0;
      job.parts = [];
    }
  }
  const extension = recording.file.name.split('.').pop().toLowerCase();

  for (;;) {
    const { source } = job;
    const span = Math.min(job.segmentSeconds + LOOKAHEAD_SECONDS, MAX_PIECE_BYTES / (source.bytesPerSecond || 1));
    const target = span * job.segmentSeconds / (job.segmentSeconds + LOOKAHEAD_SECONDS);
    let piece;
    try {
      piece = await source.piece(job.position, span);
      // Read the bytes once: retries reuse them without touching the file again.
      piece.blob = new Blob([await piece.blob.arrayBuffer()]);
    } catch (failure) {
      throw unreadableFile(failure) ? new Error(UNREADABLE_FILE) : failure;
    }
    const total = Math.max(source.duration, piece.end);
    const percent = percentOf(job.position, total);
    recording.state = `In corso · ${percent}%`;
    render();
    report('Trascrizione in corso', percent);

    let result;
    try {
      result = await withRetries(
        () => sendPiece(piece, piece.final ? undefined : target, promptFor(job), extension),
        message => report(message, percent),
      );
    } catch (failure) {
      if ([413, 504].includes(failure.status) && job.segmentSeconds > MIN_SEGMENT_SECONDS) {
        // The server needs shorter pieces: halve them and go on.
        job.segmentSeconds = Math.max(MIN_SEGMENT_SECONDS, job.segmentSeconds / 2);
        continue;
      }
      if (failure.status === 422 && source.kind !== 'auto' && !source.fallback) {
        // The split pieces of this file are not readable: let the server convert it.
        job.source = await convertedSource(recording, report);
        continue;
      }
      throw failure;
    }

    job.parts.push(result.text);
    if (piece.final) break;
    const remaining = piece.end - job.position;
    job.position += result.consumed > 0.5 ? Math.min(result.consumed, remaining) : remaining;
    saveProgress(recording);
  }

  const text = job.parts.filter(Boolean).join('\n');
  if (!text) throw new Error('Non è stato rilevato parlato in questo audio.');
  return text;
}

async function prepareDocument(format, count) {
  if (lastDocument?.format === format && lastDocument.count === count) return;
  const { data } = await withRetries(() => post('/api/export', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      format,
      recordings: recordings.slice(0, count).map(({ file, text }) => ({ name: file.name, text })),
    }),
  }, format === 'pdf'
    ? 'application/pdf'
    : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  response => response.blob(), EXPORT_TIMEOUT_MS), message => { status.textContent = message; });
  lastDocument = { blob: data, format, count };
}

function saveDocument() {
  const url = URL.createObjectURL(lastDocument.blob);
  const link = document.createElement('a');
  link.href = url;
  const partial = lastDocument.count === recordings.length ? '' : `-parziale-${lastDocument.count}`;
  link.download = `trascrizione-lezioni${partial}.${lastDocument.format}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

download.addEventListener('click', saveDocument);
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (running || !recordings.length) return;
  const format = new FormData(form).get('format');
  error.textContent = '';
  running = true;
  keepScreenOn();
  render();
  progress.hidden = false;
  bar.max = recordings.length;
  bar.value = 0;
  queueProgressLabel.textContent = `Audio completati · 0/${recordings.length}`;
  let active;
  try {
    for (const [index, recording] of recordings.entries()) {
      if (recording.text === undefined) {
        active = recording;
        status.textContent = `Elaborazione audio ${index + 1} di ${recordings.length}. `
          + 'Tieni aperta questa scheda: se la connessione cade, Nota riprende da sola.';
        recording.text = await transcribeRecording(recording, updateAudioProgress);
        recording.state = 'Trascritto';
        saveProgress(recording);
        updateAudioProgress('Audio trascritto', 100);
        active = undefined;
      }
      const completed = index + 1;
      if (!lastDocument || lastDocument.count < completed) {
        status.textContent = completed === recordings.length
          ? 'Preparazione del documento finale…'
          : `Preparazione del documento con ${completed} audio…`;
        await prepareDocument(format, completed);
      }
      bar.value = completed;
      queueProgressLabel.textContent = `Audio completati · ${completed}/${recordings.length}`;
      render();
    }
    saveDocument();
    recordings.forEach(recording => forgetProgress(recording.file));
    status.textContent = 'Documento pronto · ' + recordings.length + (recordings.length === 1 ? ' audio trascritto.' : ' audio trascritti.');
  } catch (failure) {
    let resume = '';
    if (active) {
      const done = active.job?.source ? percentOf(active.job.position, active.job.source.duration) : 0;
      active.state = done ? `Da riprendere · ${done}%` : 'Da riprovare';
      if (done) resume = ` Il lavoro fatto è salvato: premi «Riprendi la trascrizione» per continuare dal ${done}%.`;
      audioProgress.hidden = true;
    }
    error.textContent = (active ? active.file.name + ' · ' : '') + failure.message + resume;
    status.textContent = '';
  } finally {
    running = false;
    allowScreenOff();
    render();
  }
});

pruneProgress();
render();
