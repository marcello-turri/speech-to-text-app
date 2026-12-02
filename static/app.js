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
// Keep each browser-generated WAV below the HTTP/1 request size limit.
const CHUNK_SECONDS = 5 * 60;
const CHUNK_SAMPLES = CHUNK_SECONDS * SAMPLE_RATE;
let running = false;
let lastDocument;

function clearResult() {
  lastDocument = undefined;
  progress.hidden = true;
  audioProgress.hidden = true;
  status.textContent = '';
  error.textContent = '';
}

function render() {
  files.disabled = running;
  start.disabled = running || recordings.length === 0;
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
      recordings.push({ file, state: 'In attesa' });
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

function requestFailure(message, reference, status, interrupted = false) {
  const failure = new Error(`${message} Riferimento: ${reference}.`);
  failure.status = status;
  failure.interrupted = interrupted;
  return failure;
}

async function post(url, options, expectedType) {
  const reference = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const headers = { ...options.headers, 'X-Nota-Request-Id': reference };
  let response;
  try {
    response = await fetch(url, { method: 'POST', ...options, headers });
  } catch {
    throw requestFailure('Connessione interrotta o sessione scaduta. Verifica la connessione e l’accesso a Nota.', reference, undefined, true);
  }

  const responseReference = response.headers.get('X-Nota-Request-Id');
  const id = /^[a-f0-9]{32}$/.test(responseReference ?? '') ? responseReference : reference;
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    let message = 'Richiesta non riuscita. Riprova.';
    if (response.status === 504) {
      message = 'Il server ha superato il tempo massimo per questa richiesta.';
    } else if (response.status === 401 || response.status === 403) {
      message = 'Accesso non autorizzato o sessione scaduta. Riapri Nota in un’altra scheda e accedi.';
    } else if (typeof body?.detail === 'string') {
      message = body.detail;
    } else if (response.status === 503) {
      message = 'Il servizio è temporaneamente indisponibile.';
    }
    throw requestFailure(`HTTP ${response.status} · ${message}`, id, response.status);
  }
  if (!response.headers.get('Content-Type')?.startsWith(expectedType)) {
    throw requestFailure('Risposta inattesa. Verifica che la sessione Google di Nota sia ancora attiva.', id, response.status);
  }
  return response;
}

const phaseLabels = {
  waiting: 'In attesa del modello',
  decoding: 'Lettura audio',
  model: 'Preparazione del modello',
  transcribing: 'Trascrizione in corso',
};

function updateAudioProgress(label, percent) {
  audioProgress.hidden = false;
  audioProgressLabel.textContent = Number.isFinite(percent) ? `${label} · ${percent}%` : label;
  if (Number.isFinite(percent)) {
    audioBar.value = percent;
  } else {
    audioBar.removeAttribute('value');
  }
}

async function transcribe(file, allowSilence = false, onProgress) {
  const data = new FormData();
  data.append('file', file);
  const url = '/api/transcribe?stream=true' + (allowSilence ? '&allow_silence=true' : '');
  onProgress('Caricamento audio');
  const response = await post(url, { body: data }, 'application/x-ndjson');
  const id = response.headers.get('X-Nota-Request-Id') ?? 'non disponibile';
  if (!response.body) throw requestFailure('Il server non ha inviato la trascrizione.', id, undefined, true);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let percent;
  try {
    let done;
    do {
      const result = await reader.read();
      done = result.done;
      buffer += decoder.decode(result.value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = done ? '' : lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (typeof event.error === 'string') {
          throw requestFailure(`HTTP ${event.status} · ${event.error}`, id, event.status);
        }
        if (typeof event.text === 'string') return event.text;
        if (phaseLabels[event.phase]) {
          if (Number.isFinite(event.percent)) percent = event.percent;
          onProgress(phaseLabels[event.phase], percent);
        }
      }
    } while (!done);
  } catch (failure) {
    if (failure.status) throw failure;
    throw requestFailure('La risposta in streaming si è interrotta.', id, undefined, true);
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  throw requestFailure('La risposta si è chiusa prima di consegnare la trascrizione.', id, undefined, true);
}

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

async function transcribePart(file) {
  const data = new FormData();
  data.append('file', file);
  const response = await post('/api/transcribe?allow_silence=true', { body: data }, 'application/json');
  const id = response.headers.get('X-Nota-Request-Id') ?? 'non disponibile';
  try {
    const result = await response.json();
    if (typeof result.text !== 'string') throw new TypeError();
    return result.text;
  } catch {
    throw requestFailure('La risposta del segmento si è interrotta. Riprova per riprendere da qui.', id);
  }
}

function encodeWavPart(audio, startSample, endSample) {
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
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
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
  return new File([buffer], 'parte.wav', { type: 'audio/wav' });
}

async function transcribeRecording(recording) {
  let initialFailure;
  if (!recording.parts && recording.file.size <= MAX_UPLOAD_BYTES) {
    updateAudioProgress('Verifica della durata');
    const duration = await audioDuration(recording.file);
    if (duration === undefined || duration <= CHUNK_SECONDS) {
      try {
        return await transcribe(recording.file, false, updateAudioProgress);
      } catch (failure) {
        if (!failure.interrupted && ![413, 502, 503, 504].includes(failure.status)) throw failure;
        initialFailure = failure;
      }
    }
  }

  recording.state = 'Suddivisione nel browser';
  updateAudioProgress(recording.state);
  render();
  let audio;
  try {
    const decoder = new OfflineAudioContext(1, 1, SAMPLE_RATE);
    audio = await decoder.decodeAudioData(await recording.file.arrayBuffer());
  } catch {
    if (!initialFailure && !recording.parts && recording.file.size <= MAX_UPLOAD_BYTES) {
      return transcribe(recording.file, false, updateAudioProgress);
    }
    if (initialFailure && initialFailure.status !== 413) throw initialFailure;
    throw new Error('Il browser non riesce a suddividere questo file. Prova a convertirlo in MP3 o a ridurne le dimensioni.');
  }

  recording.parts ??= [];
  const total = Math.ceil(audio.length / CHUNK_SAMPLES);
  for (let part = recording.parts.length; part < total; part++) {
    recording.state = `Trascrizione parte ${part + 1} di ${total}`;
    render();
    const startSample = part * CHUNK_SAMPLES;
    const endSample = Math.min(startSample + CHUNK_SAMPLES, audio.length);
    const file = encodeWavPart(audio, startSample, endSample);
    const partLabel = `Parte ${part + 1} di ${total}`;
    updateAudioProgress(`${partLabel} · Caricamento e trascrizione`, Math.floor(100 * startSample / audio.length));
    recording.parts.push(await transcribePart(file));
    updateAudioProgress(`${partLabel} · Completata`, Math.floor(100 * endSample / audio.length));
  }

  const text = recording.parts.filter(Boolean).join('\n');
  delete recording.parts;
  if (!text) throw new Error('Non è stato rilevato parlato in questo audio.');
  return text;
}

async function prepareDocument(format, count) {
  if (lastDocument?.format === format && lastDocument.count === count) return;
  const response = await post('/api/export', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      format,
      recordings: recordings.slice(0, count).map(({ file, text }) => ({ name: file.name, text })),
    }),
  }, format === 'pdf'
    ? 'application/pdf'
    : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  lastDocument = { blob: await response.blob(), format, count };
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
  progress.hidden = false;
  bar.max = recordings.length;
  bar.value = 0;
  queueProgressLabel.textContent = `Audio completati · 0/${recordings.length}`;
  let active;
  try {
    for (const [index, recording] of recordings.entries()) {
      if (!recording.text) {
        active = recording;
        recording.state = 'Trascrizione in corso';
        status.textContent = `Elaborazione audio ${index + 1} di ${recordings.length}. Tieni aperta questa scheda.`;
        render();
        recording.text = await transcribeRecording(recording);
        recording.state = 'Trascritto';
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
    status.textContent = 'Documento pronto · ' + recordings.length + (recordings.length === 1 ? ' audio trascritto.' : ' audio trascritti.');
  } catch (failure) {
    if (active) {
      active.state = 'Da riprovare';
      audioProgress.hidden = true;
    }
    error.textContent = (active ? active.file.name + ' · ' : '') + failure.message;
    status.textContent = '';
  } finally {
    running = false;
    render();
  }
});
