// Splits a recording into short pieces that can be decoded on their own,
// without decoding the audio in the browser. M4A/MP4 (AAC or MP3), AAC
// (ADTS), MP3 and WAV are read directly; only a few bytes of the file are in
// memory at any time, so long lectures work on phones too.

export class UnsupportedMedia extends Error {}

const BLOCK = 1 << 20;
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
// Frames sent before the requested start: the decoder needs them to warm up.
const PRIMING_FRAMES = { adts: 2, mp3: 3 };

const u16 = (b, i) => (b[i] << 8) | b[i + 1];
const u32 = (b, i) => b[i] * 0x1000000 + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
const u64 = (b, i) => u32(b, i) * 0x100000000 + u32(b, i + 4);
const le16 = (b, i) => b[i] | (b[i + 1] << 8);
const le32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + b[i + 3] * 0x1000000;
const fourcc = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);

function unsupported(reason) {
  return new UnsupportedMedia(reason);
}

async function readBytes(blob, start, end) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

// Sequential reads through a 1 MiB window.
class Cursor {
  constructor(blob) {
    this.blob = blob;
    this.start = 0;
    this.data = new Uint8Array(0);
  }

  async read(position, length) {
    const end = Math.min(this.blob.size, position + length);
    if (position < this.start || end > this.start + this.data.length) {
      this.start = position;
      this.data = await readBytes(this.blob, position, Math.min(this.blob.size, position + Math.max(length, BLOCK)));
    }
    return this.data.subarray(position - this.start, end - this.start);
  }
}

// Index of the last frame that starts at or before `time`.
function frameAt(starts, count, time) {
  let low = 0;
  let high = count - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= time) low = middle;
    else high = middle - 1;
  }
  return low;
}

// Index of the first frame that starts at or after `time` (or `count`).
function frameFrom(starts, count, time) {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (starts[middle] < time) low = middle + 1;
    else high = middle;
  }
  return low;
}

function startTimes(durations, scale) {
  const starts = new Float64Array(durations.length + 1);
  let ticks = 0;
  for (let i = 0; i < durations.length; i++) {
    starts[i] = ticks / scale;
    ticks += durations[i];
  }
  starts[durations.length] = ticks / scale;
  return starts;
}

async function readFrames(blob, offsets, sizes, first, last) {
  const frames = [];
  let i = first;
  while (i < last) {
    // Merge frames that are close together into one read.
    const start = offsets[i];
    let end = start + sizes[i];
    let j = i + 1;
    while (j < last && offsets[j] >= end && offsets[j] - end <= 65536 && offsets[j] + sizes[j] - start <= 8 * BLOCK) {
      end = offsets[j] + sizes[j];
      j++;
    }
    const data = await readBytes(blob, start, end);
    if (data.length < end - start) throw unsupported('file troncato');
    for (let k = i; k < j; k++) frames.push(data.subarray(offsets[k] - start, offsets[k] - start + sizes[k]));
    i = j;
  }
  return frames;
}

function adtsWrapper({ profile, rateIndex, channels }) {
  return frames => {
    let total = 0;
    for (const frame of frames) total += 7 + frame.length;
    const output = new Uint8Array(total);
    let position = 0;
    for (const frame of frames) {
      const length = 7 + frame.length;
      if (length > 0x1fff) throw unsupported('frame AAC troppo grande');
      output.set([
        0xff,
        0xf1,
        (profile << 6) | (rateIndex << 2) | (channels >> 2),
        ((channels & 3) << 6) | (length >> 11),
        (length >> 3) & 0xff,
        ((length & 7) << 5) | 0x1f,
        0xfc,
      ], position);
      output.set(frame, position + 7);
      position += length;
    }
    return output;
  };
}

function concatenate(frames) {
  let total = 0;
  for (const frame of frames) total += frame.length;
  const output = new Uint8Array(total);
  let position = 0;
  for (const frame of frames) {
    output.set(frame, position);
    position += frame.length;
  }
  return output;
}

// A source made of compressed frames that can be cut at any frame boundary.
function frameSource({ blob, kind, offsets, sizes, starts, wrap, contiguous }) {
  const count = sizes.length;
  if (!count || !(starts[count] > 0) || !Number.isFinite(offsets[0] + offsets[count - 1])) {
    throw unsupported('nessun frame audio');
  }
  const priming = PRIMING_FRAMES[kind] ?? 0;
  let bytes = 0;
  for (let i = 0; i < count; i++) bytes += sizes[i];
  return {
    kind,
    duration: starts[count],
    bytesPerSecond: bytes / starts[count],
    async piece(start, length) {
      const first = Math.max(0, frameAt(starts, count, start) - priming);
      const last = Math.max(first + 1, frameFrom(starts, count, start + length));
      let data;
      if (contiguous) {
        data = blob.slice(offsets[first], offsets[last - 1] + sizes[last - 1]);
      } else {
        const frames = await readFrames(blob, offsets, sizes, first, last);
        data = new Blob([wrap ? wrap(frames) : concatenate(frames)]);
      }
      return {
        blob: data,
        kind,
        skip: Math.max(0, start - starts[first]),
        end: starts[last],
        final: last >= count,
      };
    },
  };
}

// ---------- MP4 / M4A ----------

function* boxes(b, start, end) {
  let position = start;
  while (position + 8 <= end) {
    let size = u32(b, position);
    let header = 8;
    if (size === 1) {
      if (position + 16 > end) return;
      size = u64(b, position + 8);
      header = 16;
    } else if (size === 0) {
      size = end - position;
    }
    if (size < header || position + size > end) return;
    yield { type: fourcc(b, position + 4), start: position, body: position + header, end: position + size };
    position += size;
  }
}

function child(b, box, type) {
  if (!box) return undefined;
  for (const item of boxes(b, box.body, box.end)) if (item.type === type) return item;
  return undefined;
}

function children(b, box, type) {
  return box ? Array.from(boxes(b, box.body, box.end)).filter(item => item.type === type) : [];
}

async function topLevelBoxes(blob) {
  const cursor = new Cursor(blob);
  const found = [];
  let position = 0;
  while (position + 8 <= blob.size) {
    const head = await cursor.read(position, 16);
    let size = u32(head, 0);
    let header = 8;
    if (size === 1) {
      size = u64(head, 8);
      header = 16;
    } else if (size === 0) {
      size = blob.size - position;
    }
    if (size < header) throw unsupported('struttura MP4 non valida');
    found.push({ type: fourcc(head, 4), start: position, end: Math.min(blob.size, position + size) });
    position += size;
  }
  return found;
}

function parseDescriptor(b, position) {
  const tag = b[position++];
  let length = 0;
  for (let i = 0; i < 4; i++) {
    const byte = b[position++];
    length = (length << 7) | (byte & 0x7f);
    if (!(byte & 0x80)) break;
  }
  return { tag, body: position, end: position + length };
}

function parseEsds(b, esds) {
  const es = parseDescriptor(b, esds.body + 4);
  if (es.tag !== 0x03) throw unsupported('esds');
  let position = es.body + 2;
  const flags = b[position++];
  if (flags & 0x80) position += 2;
  if (flags & 0x40) position += 1 + b[position];
  if (flags & 0x20) position += 2;
  const config = parseDescriptor(b, position);
  if (config.tag !== 0x04) throw unsupported('esds');
  const objectType = b[config.body];
  let specific;
  if (config.body + 13 < config.end) {
    const info = parseDescriptor(b, config.body + 13);
    if (info.tag === 0x05) specific = b.subarray(info.body, Math.min(info.end, esds.end));
  }
  return { objectType, specific };
}

function parseAudioSpecificConfig(config) {
  let bit = 0;
  const bits = count => {
    let value = 0;
    for (let i = 0; i < count; i++, bit++) {
      if ((bit >> 3) >= config.length) throw unsupported('configurazione AAC');
      value = value * 2 + ((config[bit >> 3] >> (7 - (bit & 7))) & 1);
    }
    return value;
  };
  const objectType = () => {
    const type = bits(5);
    return type === 31 ? 32 + bits(6) : type;
  };
  const rateIndex = () => {
    const index = bits(4);
    if (index !== 15) return index;
    const index24 = AAC_RATES.indexOf(bits(24));
    if (index24 < 0) throw unsupported('frequenza AAC');
    return index24;
  };
  let type = objectType();
  const rate = rateIndex();
  const channels = bits(4);
  if (type === 5 || type === 29) {
    // HE-AAC: the core is plain AAC; decoders detect SBR/PS by themselves.
    rateIndex();
    type = objectType();
  }
  return { type, rateIndex: rate, channels };
}

function aacSettings(b, entry) {
  // AudioSampleEntry: 8 bytes SampleEntry, then version-dependent fields.
  const version = u16(b, entry.body + 8);
  const channelCount = u16(b, entry.body + 16);
  const sampleRate = u32(b, entry.body + 24) >>> 16;
  const extra = version === 1 ? 16 : version === 2 ? 36 : 0;
  const area = { body: entry.body + 28 + extra, end: entry.end };
  const esds = child(b, area, 'esds') ?? child(b, child(b, area, 'wave'), 'esds');
  if (!esds) throw unsupported('esds mancante');
  const { objectType, specific } = parseEsds(b, esds);
  if (objectType === 0x69 || objectType === 0x6b) return { kind: 'mp3' };
  let settings;
  if (objectType === 0x40 && specific?.length) {
    settings = parseAudioSpecificConfig(specific);
  } else if (objectType >= 0x66 && objectType <= 0x68) {
    settings = specific?.length
      ? parseAudioSpecificConfig(specific)
      : { type: objectType - 0x65, rateIndex: AAC_RATES.indexOf(sampleRate), channels: channelCount };
  } else {
    throw unsupported('codec MP4 non supportato');
  }
  if (settings.type < 1 || settings.type > 4) throw unsupported('profilo AAC non supportato');
  if (settings.rateIndex < 0 || settings.rateIndex > 12) throw unsupported('frequenza AAC');
  if (settings.channels < 1 || settings.channels > 7) throw unsupported('canali AAC');
  return { kind: 'adts', profile: settings.type - 1, rateIndex: settings.rateIndex, channels: settings.channels };
}

function sampleTable(b, stbl, fileSize) {
  const stsz = child(b, stbl, 'stsz');
  const stz2 = child(b, stbl, 'stz2');
  let sizes;
  if (stsz) {
    const fixed = u32(b, stsz.body + 4);
    const count = u32(b, stsz.body + 8);
    sizes = new Uint32Array(count);
    for (let i = 0; i < count; i++) sizes[i] = fixed || u32(b, stsz.body + 12 + 4 * i);
  } else if (stz2) {
    const field = b[stz2.body + 7];
    const count = u32(b, stz2.body + 8);
    sizes = new Uint32Array(count);
    const base = stz2.body + 12;
    for (let i = 0; i < count; i++) {
      if (field === 16) sizes[i] = u16(b, base + 2 * i);
      else if (field === 8) sizes[i] = b[base + i];
      else sizes[i] = (b[base + (i >> 1)] >> (i & 1 ? 0 : 4)) & 15;
    }
  } else {
    return { sizes: new Uint32Array(0), offsets: new Float64Array(0), durations: new Float64Array(0) };
  }
  const count = sizes.length;

  const stts = child(b, stbl, 'stts');
  const durations = new Float64Array(count);
  if (stts) {
    let sample = 0;
    const entries = u32(b, stts.body + 4);
    for (let e = 0; e < entries && sample < count; e++) {
      const run = u32(b, stts.body + 8 + 8 * e);
      const delta = u32(b, stts.body + 12 + 8 * e);
      for (let i = 0; i < run && sample < count; i++) durations[sample++] = delta;
    }
  }

  const stco = child(b, stbl, 'stco');
  const co64 = child(b, stbl, 'co64');
  const chunkBox = stco ?? co64;
  if (!chunkBox) throw unsupported('offset mancanti');
  const chunkCount = u32(b, chunkBox.body + 4);
  const chunkOffset = i => (stco ? u32(b, stco.body + 8 + 4 * i) : u64(b, co64.body + 8 + 8 * i));
  const stsc = child(b, stbl, 'stsc');
  if (!stsc) throw unsupported('stsc mancante');
  const entries = u32(b, stsc.body + 4);
  const offsets = new Float64Array(count);
  let sample = 0;
  for (let e = 0; e < entries && sample < count; e++) {
    const firstChunk = u32(b, stsc.body + 8 + 12 * e);
    const perChunk = u32(b, stsc.body + 12 + 12 * e);
    const nextChunk = e + 1 < entries ? u32(b, stsc.body + 8 + 12 * (e + 1)) : chunkCount + 1;
    for (let chunk = firstChunk; chunk < nextChunk && chunk <= chunkCount && sample < count; chunk++) {
      let offset = chunkOffset(chunk - 1);
      for (let i = 0; i < perChunk && sample < count; i++, sample++) {
        offsets[sample] = offset;
        offset += sizes[sample];
      }
    }
  }
  // Keep only complete samples (a recording may have been cut short).
  let usable = sample;
  while (usable > 0 && offsets[usable - 1] + sizes[usable - 1] > fileSize) usable--;
  return { sizes: sizes.subarray(0, usable), offsets: offsets.subarray(0, usable), durations: durations.subarray(0, usable) };
}

async function fragmentTable(blob, top, trackId, defaults) {
  const cursor = new Cursor(blob);
  const offsets = [];
  const sizes = [];
  const durations = [];
  for (const box of top) {
    if (box.type !== 'moof') continue;
    const b = await cursor.read(box.start, box.end - box.start);
    const moof = { body: 8, end: b.length };
    for (const traf of children(b, moof, 'traf')) {
      const tfhd = child(b, traf, 'tfhd');
      if (!tfhd || u32(b, tfhd.body + 4) !== trackId) continue;
      const flags = u32(b, tfhd.body) & 0xffffff;
      let position = tfhd.body + 8;
      let base = box.start;
      if (flags & 0x1) {
        base = u64(b, position);
        position += 8;
      }
      if (flags & 0x2) position += 4;
      let duration = defaults.duration;
      let size = defaults.size;
      if (flags & 0x8) { duration = u32(b, position); position += 4; }
      if (flags & 0x10) { size = u32(b, position); position += 4; }
      let next = base;
      for (const trun of children(b, traf, 'trun')) {
        const runFlags = u32(b, trun.body) & 0xffffff;
        const count = u32(b, trun.body + 4);
        let p = trun.body + 8;
        let dataOffset = next;
        if (runFlags & 0x1) {
          dataOffset = base + (u32(b, p) | 0);
          p += 4;
        }
        if (runFlags & 0x4) p += 4;
        for (let i = 0; i < count; i++) {
          let sampleDuration = duration;
          let sampleSize = size;
          if (runFlags & 0x100) { sampleDuration = u32(b, p); p += 4; }
          if (runFlags & 0x200) { sampleSize = u32(b, p); p += 4; }
          if (runFlags & 0x400) p += 4;
          if (runFlags & 0x800) p += 4;
          offsets.push(dataOffset);
          sizes.push(sampleSize);
          durations.push(sampleDuration);
          dataOffset += sampleSize;
        }
        next = dataOffset;
      }
    }
  }
  let usable = sizes.length;
  while (usable > 0 && offsets[usable - 1] + sizes[usable - 1] > blob.size) usable--;
  return {
    offsets: Float64Array.from(offsets.slice(0, usable)),
    sizes: Uint32Array.from(sizes.slice(0, usable)),
    durations: Float64Array.from(durations.slice(0, usable)),
  };
}

async function openMp4(blob) {
  const top = await topLevelBoxes(blob);
  const moovBox = top.find(box => box.type === 'moov');
  if (!moovBox) throw unsupported('moov mancante');
  const b = await readBytes(blob, moovBox.start, moovBox.end);
  const moov = { body: 8, end: b.length };
  let lastError = unsupported('nessuna traccia audio');
  for (const trak of children(b, moov, 'trak')) {
    const mdia = child(b, trak, 'mdia');
    const hdlr = child(b, mdia, 'hdlr');
    if (!hdlr || fourcc(b, hdlr.body + 8) !== 'soun') continue;
    try {
      const tkhd = child(b, trak, 'tkhd');
      const mdhd = child(b, mdia, 'mdhd');
      const stbl = child(b, child(b, mdia, 'minf'), 'stbl');
      const stsd = child(b, stbl, 'stsd');
      if (!tkhd || !mdhd || !stbl || !stsd) throw unsupported('traccia incompleta');
      const trackId = u32(b, tkhd.body + (b[tkhd.body] === 1 ? 20 : 12));
      const timescale = u32(b, mdhd.body + (b[mdhd.body] === 1 ? 20 : 12));
      const entry = boxes(b, stsd.body + 8, stsd.end).next().value;
      if (!entry || !timescale) throw unsupported('traccia incompleta');
      let settings;
      if (entry.type === 'mp4a') settings = aacSettings(b, entry);
      else if (entry.type === '.mp3') settings = { kind: 'mp3' };
      else throw unsupported(`codec ${entry.type} non supportato`);

      let table = sampleTable(b, stbl, blob.size);
      if (!table.sizes.length && top.some(box => box.type === 'moof')) {
        const trex = children(b, child(b, moov, 'mvex'), 'trex').find(box => u32(b, box.body + 4) === trackId);
        const defaults = trex ? { duration: u32(b, trex.body + 12), size: u32(b, trex.body + 16) } : { duration: 0, size: 0 };
        table = await fragmentTable(blob, top, trackId, defaults);
      }
      return frameSource({
        blob,
        kind: settings.kind,
        offsets: table.offsets,
        sizes: table.sizes,
        starts: startTimes(table.durations, timescale),
        wrap: settings.kind === 'adts' ? adtsWrapper(settings) : undefined,
      });
    } catch (failure) {
      if (!(failure instanceof UnsupportedMedia)) throw failure;
      lastError = failure;
    }
  }
  throw lastError;
}

// ---------- MP3 and AAC (ADTS) streams ----------

const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const MP3_BITRATES = {
  v1l1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  v1l2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  v1l3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  v2l1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  v2l23: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};

function mp3Frame(b) {
  if (b.length < 4 || b[0] !== 0xff || (b[1] & 0xe0) !== 0xe0) return null;
  const version = (b[1] >> 3) & 3;
  const layer = (b[1] >> 1) & 3;
  const bitrateIndex = b[2] >> 4;
  const rateIndex = (b[2] >> 2) & 3;
  if (version === 1 || layer === 0 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const sampleRate = MP3_RATES[version][rateIndex];
  const padding = (b[2] >> 1) & 1;
  const mpeg1 = version === 3;
  const table = layer === 3
    ? (mpeg1 ? MP3_BITRATES.v1l1 : MP3_BITRATES.v2l1)
    : mpeg1 ? (layer === 2 ? MP3_BITRATES.v1l2 : MP3_BITRATES.v1l3) : MP3_BITRATES.v2l23;
  const bitrate = table[bitrateIndex] * 1000;
  let length;
  let samples;
  if (layer === 3) {
    length = (Math.floor(12 * bitrate / sampleRate) + padding) * 4;
    samples = 384;
  } else if (layer === 2 || mpeg1) {
    length = Math.floor(144 * bitrate / sampleRate) + padding;
    samples = 1152;
  } else {
    length = Math.floor(72 * bitrate / sampleRate) + padding;
    samples = 576;
  }
  return { length, samples, sampleRate, key: (version << 4) | (layer << 2) | rateIndex };
}

function adtsFrame(b) {
  if (b.length < 7 || b[0] !== 0xff || (b[1] & 0xf6) !== 0xf0) return null;
  const rateIndex = (b[2] >> 2) & 15;
  if (rateIndex > 12) return null;
  const length = ((b[3] & 3) << 11) | (b[4] << 3) | (b[5] >> 5);
  if (length < ((b[1] & 1) ? 7 : 9)) return null;
  return {
    length,
    samples: 1024 * ((b[6] & 3) + 1),
    sampleRate: AAC_RATES[rateIndex],
    key: (b[2] << 8) | (b[3] & 0xc0),
  };
}

async function scanFrames(blob, start, parse, kind) {
  const cursor = new Cursor(blob);
  const offsets = [];
  const sizes = [];
  const durations = [];
  let position = start;
  let key;
  let sampleRate;
  let skipped = 0;
  while (position + 4 <= blob.size) {
    const frame = parse(await cursor.read(position, 10));
    let valid = frame && position + frame.length <= blob.size && (key === undefined || frame.key === key);
    if (valid && key === undefined) {
      // A sync word can appear by chance: the next frame must match too.
      const next = position + frame.length;
      valid = next + 4 > blob.size || parse(await cursor.read(next, 10))?.key === frame.key;
      if (valid) {
        key = frame.key;
        sampleRate = frame.sampleRate;
      }
    }
    if (valid) {
      offsets.push(position);
      sizes.push(frame.length);
      durations.push(frame.samples);
      position += frame.length;
      skipped = 0;
    } else {
      position += 1;
      if (++skipped > BLOCK) break;
    }
  }
  if (!offsets.length) throw unsupported('nessun frame audio');
  // Frames are back to back, apart from tags: send the original bytes.
  return frameSource({
    blob,
    kind,
    offsets: Float64Array.from(offsets),
    sizes: Uint32Array.from(sizes),
    starts: startTimes(durations, sampleRate),
    contiguous: true,
  });
}

// ---------- WAV ----------

async function openWav(blob) {
  const cursor = new Cursor(blob);
  let position = 12;
  let format;
  let data;
  while (position + 8 <= blob.size) {
    const head = await cursor.read(position, 8);
    const id = fourcc(head, 0);
    const size = le32(head, 4);
    if (id === 'fmt ') {
      format = await readBytes(blob, position, position + 8 + size + (size & 1));
    } else if (id === 'data') {
      const available = blob.size - position - 8;
      data = { start: position + 8, size: size && size <= available ? size : available };
      break;
    }
    position += 8 + size + (size & 1);
  }
  if (!format || format.length < 24 || !data) throw unsupported('WAV incompleto');
  const byteRate = le32(format, 16);
  const blockAlign = le16(format, 20);
  if (!byteRate || !blockAlign) throw unsupported('WAV non valido');
  const usable = Math.floor(data.size / blockAlign) * blockAlign;
  if (!usable) throw unsupported('WAV vuoto');
  const byteAt = time => Math.min(usable, Math.floor(Math.max(0, time) * byteRate / blockAlign) * blockAlign);
  return {
    kind: 'wav',
    duration: usable / byteRate,
    bytesPerSecond: byteRate,
    async piece(start, length) {
      const from = byteAt(start);
      const to = Math.max(from + blockAlign, byteAt(start + length));
      const header = new Uint8Array(12 + format.length + 8);
      const view = new DataView(header.buffer);
      header.set([0x52, 0x49, 0x46, 0x46], 0);
      view.setUint32(4, header.length - 8 + (to - from), true);
      header.set([0x57, 0x41, 0x56, 0x45], 8);
      header.set(format, 12);
      header.set([0x64, 0x61, 0x74, 0x61], 12 + format.length);
      view.setUint32(16 + format.length, to - from, true);
      return {
        blob: new Blob([header, blob.slice(data.start + from, data.start + to)]),
        kind: 'wav',
        skip: Math.max(0, start - from / byteRate),
        end: to / byteRate,
        final: to >= usable,
      };
    },
  };
}

// ---------- Entry point ----------

export async function openSource(blob) {
  const head = await readBytes(blob, 0, Math.min(blob.size, 16));
  if (head.length < 12) throw unsupported('file troppo corto');
  if (fourcc(head, 0) === 'RIFF' && fourcc(head, 8) === 'WAVE') return openWav(blob);
  if (['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot'].includes(fourcc(head, 4))) return openMp4(blob);
  let start = 0;
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    // ID3v2 tag before MP3 or AAC frames.
    start = 10 + ((head[6] & 0x7f) << 21 | (head[7] & 0x7f) << 14 | (head[8] & 0x7f) << 7 | (head[9] & 0x7f));
    if (head[5] & 0x10) start += 10;
  }
  const probe = await readBytes(blob, start, Math.min(blob.size, start + 10));
  if (adtsFrame(probe)) return scanFrames(blob, start, adtsFrame, 'adts');
  return scanFrames(blob, start, mp3Frame, 'mp3');
}
