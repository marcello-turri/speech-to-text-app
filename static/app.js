import { openSource, UnsupportedMedia } from './media.js';

const files = document.querySelector('#files');
const drop = document.querySelector('#drop');
const queue = document.querySelector('#queue');
const form = document.querySelector('#workflow');
const start = document.querySelector('#start');
const download = document.querySelector('#download');
const progress = document.querySelector('#progress');
const bar = document.querySelector('#bar');
const totalPercent = document.querySelector('#total-percent');
const queueDetail = document.querySelector('#queue-detail');
const eta = document.querySelector('#eta');
const audioProgress = document.querySelector('#audio-progress');
const audioBar = document.querySelector('#audio-bar');
const audioProgressLabel = document.querySelector('#audio-progress-label');
const audioPercent = document.querySelector('#audio-percent');
const audioPosition = document.querySelector('#audio-position');
const audioSpeed = document.querySelector('#audio-speed');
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
const PAINT_INTERVAL_MS = 250;
// Until the first piece comes back, the bar eases towards the end of the piece.
const FIRST_PIECE_EASING_MS = 60_000;
let running = false;
let lastDocument;
let wakeLock;
let wakeLockPending = false;
let visibilityChanges = 0;
let interruptPause = () => {};
// What the progress bars show. `rate` is learned from finished pieces
// (milliseconds of work per second of audio); `flight` is the piece the
// server is working on right now.
const meter = { rate: undefined, flight: undefined, active: undefined, phase: '', retryAt: 0, overall: 0, timer: undefined };

// ---------- Progress kept in the browser ----------

function storageKey(file) {
  return STORAGE_PREFIX + JSON.stringify([file.name, file.size, file.lastModified]);
}

function saveProgress(recording) {
  const { job } = recording;
  const value = recording.text !== undefined
    ? { text: recording.text, duration: recording.duration, saved: Date.now() }
    : { position: job.position, parts: job.parts, duration: recording.duration, saved: Date.now() };
  try {
    localStorage.setItem(storageKey(recording.file), JSON.stringify(value));
  } catch {
    // Storage full or disabled: progress is kept in this tab only.
  }
}

function loadProgress(file) {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey(file)));
    const duration = Number.isFinite(value?.duration) && value.duration > 0 ? value.duration : undefined;
    if (typeof value?.text === 'string' && value.text) return { text: value.text, duration };
    if (Number.isFinite(value?.position) && value.position > 0 && Array.isArray(value.parts)
      && value.parts.every(part => typeof part === 'string')) {
      return { position: value.position, parts: value.parts, duration };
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

// ---------- Numbers shown to the user ----------

const decimal = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

// Rounded down, so 100% appears only when the work is really finished.
function percentText(fraction) {
  if (fraction >= 1) return '100%';
  return decimal.format(Math.max(0, Math.floor(fraction * 1000 + 1e-6) / 10)) + '%';
}

function clock(seconds, hours) {
  const total = Math.max(0, Math.floor(seconds));
  const rest = String(total % 60).padStart(2, '0');
  if (!hours) return `${Math.floor(total / 60)}:${rest}`;
  return `${Math.floor(total / 3600)}:${String(Math.floor(total / 60) % 60).padStart(2, '0')}:${rest}`;
}

function hoursAndMinutes(minutes) {
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

function lengthText(seconds) {
  return seconds < 59.5 ? `${Math.max(1, Math.round(seconds))} s` : hoursAndMinutes(Math.round(seconds / 60));
}

function remainingText(milliseconds) {
  const minutes = Math.round(milliseconds / 60_000);
  if (minutes < 1) return 'Manca meno di un minuto';
  return `${minutes === 1 ? 'Manca' : 'Mancano'} circa ${hoursAndMinutes(minutes)}`;
}

function resumeState(recording) {
  const fraction = recording.duration > 0 ? (recording.job?.position ?? 0) / recording.duration : 0;
  return fraction > 0 ? `Da riprendere · ${percentText(fraction)}` : 'Da riprendere';
}

// ---------- Interface ----------

function clearResult() {
  lastDocument = undefined;
  progress.hidden = true;
  audioProgress.hidden = true;
  meter.active = undefined;
  meter.overall = 0;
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
    row.innerHTML = '<span class="number"></span><span class="file-info"><b></b><small></small>'
      + '<span class="mini" hidden><span></span></span></span><span class="controls"></span>';
    row.querySelector('.number').textContent = index + 1;
    row.querySelector('b').textContent = recording.file.name;
    recording.view = { detail: row.querySelector('small'), mini: row.querySelector('.mini') };
    updateRow(recording);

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
      recording.duration = stored?.duration;
      if (stored?.text) {
        recording.text = stored.text;
        recording.state = 'Trascritto';
      } else if (stored) {
        recording.job = { position: stored.position, parts: stored.parts, segmentSeconds: SEGMENT_SECONDS };
        recording.state = resumeState(recording);
      }
      recordings.push(recording);
      measure(recording);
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

// ---------- Progress bars ----------

// While the server works on a piece the bar moves on at the measured speed,
// but never past the end of that piece and never backwards.
function advance(recording) {
  const { flight } = meter;
  if (flight?.recording !== recording) return;
  const elapsed = performance.now() - flight.started;
  const guess = meter.rate
    ? elapsed / meter.rate
    : 0.9 * flight.expected * (1 - Math.exp(-elapsed / FIRST_PIECE_EASING_MS));
  recording.shown = Math.max(recording.shown ?? 0, flight.from + Math.min(guess, 0.95 * flight.expected));
}

// Seconds of a recording shown as done.
function shownSeconds(recording) {
  if (recording.text !== undefined) return recording.duration ?? 0;
  recording.shown = Math.max(recording.shown ?? 0, recording.job?.position ?? 0);
  return recording.duration > 0 ? Math.min(recording.shown, recording.duration) : recording.shown;
}

function fractionOf(recording) {
  if (recording.text !== undefined) return 1;
  return recording.duration > 0 ? Math.min(1, shownSeconds(recording) / recording.duration) : 0;
}

// Each recording counts for its duration, or for its size while some durations are unknown.
function weights() {
  const known = recordings.every(recording => recording.duration > 0);
  return recordings.map(recording => (known ? recording.duration : recording.file.size));
}

function overallFraction() {
  const weight = weights();
  const total = weight.reduce((sum, value) => sum + value, 0);
  if (!total) return 0;
  return recordings.reduce((sum, recording, index) => sum + weight[index] * fractionOf(recording), 0) / total;
}

function remainingMilliseconds() {
  if (!meter.rate) return undefined;
  let seconds = 0;
  for (const recording of recordings) {
    if (recording.text !== undefined) continue;
    if (!(recording.duration > 0)) return undefined;
    seconds += Math.max(0, recording.duration - shownSeconds(recording));
  }
  return seconds * meter.rate;
}

function learnRate(milliseconds, seconds) {
  const sample = milliseconds / seconds;
  // Very short pieces are mostly overhead; instant answers come from the server cache.
  if (!(seconds >= 10) || !(sample > 1000 / 30)) return;
  meter.rate = meter.rate ? 0.6 * meter.rate + 0.4 * sample : sample;
}

// The piece in progress has an answer (or failed): keep what the bar shows.
function land() {
  if (!meter.flight) return;
  advance(meter.flight.recording);
  meter.flight = undefined;
}

function setMeter(element, fraction) {
  const value = Math.max(0, Math.min(1, fraction));
  element.querySelector('.fill').style.width = `${(100 * value).toFixed(3)}%`;
  element.setAttribute('aria-valuenow', (100 * value).toFixed(1));
  element.setAttribute('aria-valuetext', percentText(value));
}

// Thin gaps in the total bar where one recording ends and the next begins.
function drawTicks() {
  const weight = weights();
  const total = weight.reduce((sum, value) => sum + value, 0);
  const marks = [];
  let sum = 0;
  for (const value of weight.slice(0, -1)) {
    sum += value;
    marks.push((100 * sum / total).toFixed(3));
  }
  const key = total ? marks.join() : '';
  if (bar.dataset.ticks === key) return;
  bar.dataset.ticks = key;
  bar.querySelectorAll('.tick').forEach(tick => tick.remove());
  if (!total) return;
  for (const mark of marks) {
    const tick = document.createElement('i');
    tick.className = 'tick';
    tick.style.left = `${mark}%`;
    bar.append(tick);
  }
}

function rowText(recording) {
  if (recording.state === 'In corso' && recording.duration > 0) {
    const seconds = shownSeconds(recording);
    const hours = recording.duration >= 3600;
    return `In corso · ${percentText(seconds / recording.duration)} · `
      + `${clock(seconds, hours)} di ${clock(recording.duration, hours)}`;
  }
  return recording.duration > 0 ? `${recording.state} · ${lengthText(recording.duration)}` : recording.state;
}

function updateRow(recording) {
  const { view } = recording;
  if (!view) return;
  view.detail.textContent = rowText(recording);
  const fraction = fractionOf(recording);
  view.mini.hidden = !(fraction > 0 || recording.state === 'In corso');
  view.mini.classList.toggle('done', recording.text !== undefined);
  view.mini.firstElementChild.style.width = `${(100 * fraction).toFixed(3)}%`;
}

function phaseText() {
  const wait = Math.ceil((meter.retryAt - performance.now()) / 1000);
  return wait > 0 ? `${meter.phase} · riprovo tra ${wait} s` : meter.phase;
}

function paint() {
  // One estimate per paint, so every figure on screen agrees.
  recordings.forEach(advance);
  recordings.forEach(updateRow);
  if (progress.hidden) return;
  // The total never moves back, even when a duration turns out different than expected.
  const fraction = meter.overall = Math.max(meter.overall, overallFraction());
  totalPercent.textContent = percentText(fraction);
  setMeter(bar, fraction);
  bar.classList.toggle('busy', running && fraction < 1);
  bar.classList.toggle('complete', fraction >= 1);
  drawTicks();
  const completed = recordings.filter(recording => recording.text !== undefined).length;
  queueDetail.textContent = `Audio completati · ${completed}/${recordings.length}`;
  const remaining = running && fraction < 1 ? remainingMilliseconds() : undefined;
  if (!running || fraction >= 1) {
    eta.textContent = '';
  } else {
    eta.textContent = remaining === undefined ? 'Calcolo del tempo rimanente…' : remainingText(remaining);
  }

  const recording = meter.active;
  audioProgress.hidden = !recording;
  if (!recording) return;
  const finished = recording.text !== undefined;
  const measured = recording.duration > 0 && (finished || recording.job?.source !== undefined);
  const paused = running && (meter.retryAt > performance.now() || navigator.onLine === false);
  audioProgressLabel.textContent = phaseText();
  audioBar.classList.toggle('waiting', running && !measured);
  audioBar.classList.toggle('busy', running && measured && !finished && !paused);
  audioBar.classList.toggle('paused', paused);
  audioBar.classList.toggle('complete', finished);
  const hours = recording.duration >= 3600;
  if (measured) {
    const seconds = shownSeconds(recording);
    audioPercent.textContent = percentText(seconds / recording.duration);
    setMeter(audioBar, seconds / recording.duration);
    audioPosition.textContent = `${clock(seconds, hours)} / ${clock(recording.duration, hours)}`;
  } else {
    audioPercent.textContent = '';
    audioBar.removeAttribute('aria-valuenow');
    audioBar.removeAttribute('aria-valuetext');
    audioPosition.textContent = recording.duration > 0 ? `Durata ${clock(recording.duration, hours)}` : '';
  }
  audioSpeed.textContent = running && meter.rate && !finished ? `Velocità ${decimal.format(1000 / meter.rate)}×` : '';
}

function report(message, retryAt = 0) {
  meter.phase = message;
  meter.retryAt = retryAt;
  paint();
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
      report('Connessione interrotta', performance.now() + seconds * 1000);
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

// Reads the length of a recording as soon as it is added, so the bars and the
// time estimate cover the whole queue from the start.
function measure(recording) {
  recording.measured ??= (async () => {
    try {
      const source = await openSource(recording.file);
      recording.duration = source.duration;
      if (recording.text === undefined) recording.source = source;
    } catch (failure) {
      if (failure instanceof UnsupportedMedia) recording.duration ??= await audioDuration(recording.file);
      // Unreadable files are reported when their transcription starts.
    }
    paint();
  })();
  return recording.measured;
}

async function openRecording(recording, report) {
  if (recording.source) {
    const { source } = recording;
    recording.source = undefined;
    return source;
  }
  try {
    return await openSource(recording.file);
  } catch (failure) {
    if (unreadableFile(failure)) throw new Error(UNREADABLE_FILE);
    if (!(failure instanceof UnsupportedMedia)) throw failure;
  }
  const duration = recording.duration ?? await audioDuration(recording.file);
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
    report('Lettura del file');
    job.source = await openRecording(recording, report);
    if (job.source.kind === 'auto') {
      job.position = 0;
      job.parts = [];
      recording.shown = 0;
    }
  }
  recording.state = 'In corso';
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
    recording.duration = Math.max(source.duration, piece.end);
    const remaining = piece.end - job.position;
    const expected = piece.final ? remaining : Math.min(target, remaining);

    let result;
    let attempts = 0;
    let started;
    try {
      result = await withRetries(() => {
        attempts++;
        started = performance.now();
        meter.flight = { recording, from: job.position, expected, started };
        report('Trascrizione in corso');
        return sendPiece(piece, piece.final ? undefined : target, promptFor(job), extension);
      }, (message, retryAt) => {
        land();
        report(message, retryAt);
      });
    } catch (failure) {
      land();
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

    const elapsed = performance.now() - started;
    land();
    const consumed = piece.final || !(result.consumed > 0.5) ? remaining : Math.min(result.consumed, remaining);
    if (attempts === 1) learnRate(elapsed, consumed);
    job.parts.push(result.text);
    if (piece.final) break;
    job.position += consumed;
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
  response => response.blob(), EXPORT_TIMEOUT_MS), (message, retryAt) => {
    status.textContent = retryAt
      ? `${message} · riprovo tra ${Math.round((retryAt - performance.now()) / 1000)} s`
      : message;
  });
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
  recordings.forEach(recording => { recording.shown = undefined; });
  meter.active = undefined;
  meter.retryAt = 0;
  meter.overall = 0;
  render();
  progress.hidden = false;
  clearInterval(meter.timer);
  meter.timer = setInterval(paint, PAINT_INTERVAL_MS);
  paint();
  let active;
  try {
    status.textContent = 'Analisi delle registrazioni…';
    await Promise.all(recordings.map(measure));
    for (const [index, recording] of recordings.entries()) {
      if (recording.text === undefined) {
        active = recording;
        meter.active = recording;
        status.textContent = `Elaborazione audio ${index + 1} di ${recordings.length}. `
          + 'Tieni aperta questa scheda: se la connessione cade, Nota riprende da sola.';
        recording.text = await transcribeRecording(recording, report);
        recording.state = 'Trascritto';
        saveProgress(recording);
        report('Audio trascritto');
        active = undefined;
      }
      const completed = index + 1;
      if (!lastDocument || lastDocument.count < completed) {
        status.textContent = completed === recordings.length
          ? 'Preparazione del documento finale…'
          : `Preparazione del documento con ${completed} audio…`;
        await prepareDocument(format, completed);
      }
      render();
    }
    saveDocument();
    recordings.forEach(recording => forgetProgress(recording.file));
    status.textContent = 'Documento pronto · ' + recordings.length + (recordings.length === 1 ? ' audio trascritto.' : ' audio trascritti.');
  } catch (failure) {
    let resume = '';
    if (active) {
      const done = active.duration > 0 ? (active.job?.position ?? 0) / active.duration : 0;
      active.state = done > 0 ? resumeState(active) : 'Da riprovare';
      if (done > 0) {
        resume = ` Il lavoro fatto è salvato: premi «Riprendi la trascrizione» per continuare dal ${percentText(done)}.`;
      }
      meter.active = undefined;
    }
    error.textContent = (active ? active.file.name + ' · ' : '') + failure.message + resume;
    status.textContent = '';
  } finally {
    running = false;
    clearInterval(meter.timer);
    land();
    meter.retryAt = 0;
    allowScreenOff();
    render();
    paint();
  }
});

pruneProgress();
render();
