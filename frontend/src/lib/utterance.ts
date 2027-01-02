/**
 * One spoken sentence for the local ears (Whisper), cut straight out of the mic's ring
 * buffer: no recorder to stop, encode and decode again, and the half second before the
 * voice was noticed is still there, so the first word isn't clipped.
 */
import { deviceTimeZone } from './timezone';

/** The last seconds of raw mic audio. `pos` counts every sample ever written. */
export type Ring = { buf: Float32Array; pos: number; rate: number; stop: () => void };

/** Samples [from, to) of the ring; what was already overwritten is left out. */
export function ringSlice(ring: Ring, from: number, to = ring.pos): Float32Array<ArrayBuffer> {
  const start = Math.max(0, Math.floor(from), Math.floor(to) - ring.buf.length);
  const out = new Float32Array(Math.max(0, Math.floor(to) - start));
  for (let i = 0; i < out.length; i++) out[i] = ring.buf[(start + i) % ring.buf.length];
  return out;
}

const toInt16 = (v: number) => Math.max(-1, Math.min(1, v)) * 32767;

/** 16 kHz mono WAV (what Whisper works in): a third of the upload of a 48 kHz one. */
export function toWav16k(samples: Float32Array, rate: number): Blob {
  const step = rate / 16000;
  const n = Math.floor(samples.length / step);
  const view = new DataView(new ArrayBuffer(44 + n * 2));
  const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + n * 2, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    // average the samples each one replaces, so high tones don't fold into speech
    const from = Math.floor(i * step);
    const to = Math.max(from + 1, Math.floor((i + 1) * step));
    let sum = 0;
    for (let j = from; j < to; j++) sum += samples[j];
    view.setInt16(44 + i * 2, toInt16(sum / (to - from)), true);
  }
  return new Blob([view.buffer as ArrayBuffer], { type: 'audio/wav' });
}

/** Words people stop on while thinking of the rest: "and", "to", "because"... A word that
 *  also ends whole sentences ("Mach die Tür zu.") is left out: it would slow those down. */
const STOPPED_ON = [
  'a an the and or nor yet but so because although though while since unless until whether if when where which that who whom whose than then to too into onto of for from with without within in on at by about as after before between through during under over against my your our their his her its this these those is are was were um+ uh+ er+ erm+ ah+ hmm+ hm+ like maybe',
  'und oder aber weil dass wenn für mit von der den dem eine einen meine meinen', // German
  'y o pero porque que de del para con por en el los las un una mi', // Spanish
  'et ou mais du des pour avec dans le les une mon', // French
  'e ma perché che di per il', // Italian
  'mas com em um uma', // Portuguese
  'of maar omdat het een van met voor naar', // Dutch
  'i lub ale że z w na', // Polish
  'и или но что чтобы в на с для к', // Russian
  'і й або але що щоб', // Ukrainian
  've veya ama için ile', // Turkish
  'और या लेकिन', // Hindi
].join(' ').replace(/ /g, '|');
// \b only knows a-z, so the word's start is spelled out
const UNFINISHED = new RegExp(`(?:^|[^\\p{L}\\p{M}])(?:${STOPPED_ON})[^\\p{L}\\p{M}\\p{N}]*$`, 'iu');

export const DEFAULT_PAUSE_MS_SHORT = 650;

/** Does this read as a whole sentence? Then there's no need to wait the full pause. */
export function soundsFinished(text: string): boolean {
  const t = text.trim();
  return /[.!?…।。！？؟۔]["”'’»」]?$/.test(t) && !/(\.\.\.|…)["”'’»」]?$/.test(t) && !UNFINISHED.test(t);
}

/**
 * Pure clause-continuation detector for adaptive speech endpointing.
 * True when `text` is empty or ends in a conjunction, preposition, determiner,
 * relative pronoun, hesitation filler ("um", "uh"), or open trailing punctuation
 * (comma, colon, dash, ellipsis) — indicating the speaker is likely mid-clause
 * and needs the full `pause_ms` ceiling rather than `pause_ms_short`.
 */
export function likelyIncomplete(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return /[,;:\-–—]$/.test(t) || /(\.\.\.|…)["”'’»」]?$/.test(t) || UNFINISHED.test(t);
}

/** The first part of a reply to say, if a long first sentence has a natural break: its
 *  voice is ready sooner than the whole sentence's. '' when there is none yet. */
export function firstClause(text: string): string {
  return text.match(/^[^.!?…।]{24,}?[^\d\s][,;:](?=\s)/)?.[0] ?? '';
}

const ABBREV_TAIL_RE = /\b(?:Mr|Mrs|Ms|Mx|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|No|Fig|Vol)\.\s*$/i;

/**
 * Drain completed sentences from a streaming LLM text buffer using the same
 * `[.!?।]` sentence boundary family as `howard_reply_stream` (`remember_said`),
 * without prematurely splitting decimal numbers (`3.14`) or titles (`Dr. Smith`).
 *
 * Unlike the old `^([\s\S]*?[.!?…।])(\s+)` check, this also flushes a completed
 * sentence at the end of the current chunk (`\s*$`) when followed by end-of-chunk
 * and non-numeric/non-abbreviation context, so single-sentence replies and BPE
 * tokens ending in `.`/`?`/`!` start TTS synthesis immediately without waiting
 * for the next token's leading space or stream close.
 */
export function drainCompleteSentences(buffer: string): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  let pending = buffer;

  for (;;) {
    // 1. Punctuation already followed by whitespace: examine earliest candidate.
    const wsMatch = pending.match(/^([\s\S]*?[.!?…।])(\s+)/);
    if (wsMatch) {
      const candidate = wsMatch[1].trim();
      const consumed = wsMatch[0].length;
      if (
        candidate &&
        !ABBREV_TAIL_RE.test(candidate) &&
        // Avoid splitting "1. " list markers with no words yet
        /[a-z\u0900-\u097f]/i.test(candidate)
      ) {
        sentences.push(candidate);
        pending = pending.slice(consumed);
        continue;
      }
      // If it was an abbreviation like "Dr. ", look past it for the next real boundary.
      const afterAbbrev = pending.slice(consumed);
      const nextMatch = afterAbbrev.match(/^([\s\S]*?[.!?…।])(\s+)/);
      if (nextMatch) {
        const joined = (pending.slice(0, consumed) + nextMatch[1]).trim();
        if (!ABBREV_TAIL_RE.test(joined) && /[a-z\u0900-\u097f]/i.test(joined)) {
          sentences.push(joined);
          pending = afterAbbrev.slice(nextMatch[0].length);
          continue;
        }
      }
    }

    // 2. Sentence boundary right at the end of the streamed buffer (`[.!?।]\s*$`,
    //    matching server-side `remember_said`). Guard `.` against digits (`3.` -> `3.14`),
    //    ellipses in progress (`..`), single initials (`A.`), and abbreviations (`Dr.`).
    const tailMatch = pending.match(/^([\s\S]*?([.!?…।]))\s*$/);
    if (tailMatch) {
      const candidate = tailMatch[1].trim();
      const punct = tailMatch[2];
      const isDot = punct === '.';
      const safeDot =
        !isDot ||
        (!/\d\.$/.test(candidate) &&
          !/\.\.$/.test(candidate) &&
          !/(?:^|\s)[A-Z]\.$/.test(candidate) &&
          !ABBREV_TAIL_RE.test(candidate));
      if (candidate && safeDot && /[a-z\u0900-\u097f]{2,}/i.test(candidate)) {
        sentences.push(candidate);
        pending = '';
      }
    }
    break;
  }

  return { sentences, rest: pending };
}

/**
 * Decoupled two-stage sentence TTS pipeline:
 * 1. `synthChain` runs TTS synthesis in strict FIFO sentence order (preventing
 *    backend lock inversion on Kokoro's `_pipeline_lock` while prefetching sentence N+1
 *    in parallel while sentence N is playing out loud).
 * 2. `playChain` plays resulting audio clips back-to-back in order, starting clip 1
 *    the instant clip 1 is synthesized without waiting for clip 2+.
 */
export function createOrderedAudioQueue<T>(opts: {
  synthesize: (text: string, index: number) => Promise<T | null>;
  afterSynthReady?: (clip: T | null, index: number) => Promise<void>;
  play: (clip: T | null, text: string, index: number) => Promise<void>;
  isCancelled?: () => boolean;
}) {
  let cancelled = false;
  let count = 0;
  let synthChain: Promise<unknown> = Promise.resolve();
  let playChain: Promise<void> = Promise.resolve();
  const stopped = () => cancelled || Boolean(opts.isCancelled?.());

  return {
    enqueue(text: string): void {
      if (stopped() || !text.trim()) return;
      const idx = count++;
      const clipPromise = synthChain.then(
        () => (stopped() ? null : opts.synthesize(text, idx)),
        () => null,
      ) as Promise<T | null>;
      synthChain = clipPromise.then(
        (clip) => (stopped() || !opts.afterSynthReady ? undefined : opts.afterSynthReady(clip, idx)),
        () => undefined,
      );
      playChain = playChain.then(async () => {
        if (stopped()) return;
        const clip = await clipPromise;
        if (stopped()) return;
        await opts.play(clip, text, idx);
      });
    },
    cancel(): void {
      cancelled = true;
    },
    drain(): Promise<void> {
      return playChain;
    },
    size(): number {
      return count;
    },
  };
}

export type WavStreamInfo = {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataOffset: number;
};

/**
 * Parse a standard RIFF/WAVE PCM16 header from the initial bytes of a streamed TTS response.
 * Returns `null` if the buffer is not PCM16 RIFF WAVE (caller can fall back to `decodeAudioData`).
 */
export function parseStreamingWavHeader(bytes: Uint8Array): WavStreamInfo | null {
  if (bytes.byteLength < 44) return null;
  const ascii = (from: number, len: number) =>
    String.fromCharCode(...bytes.subarray(from, from + len));
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 12;
  let audioFormat = 0;
  let channels = 1;
  let sampleRate = 24000;
  let bitsPerSample = 16;
  while (pos + 8 <= bytes.byteLength) {
    const id = ascii(pos, 4);
    const size = view.getUint32(pos + 4, true);
    if (id === 'fmt ') {
      if (pos + 8 + 16 > bytes.byteLength) return null;
      audioFormat = view.getUint16(pos + 8, true);
      channels = view.getUint16(pos + 10, true);
      sampleRate = view.getUint32(pos + 12, true);
      bitsPerSample = view.getUint16(pos + 22, true);
    } else if (id === 'data') {
      if (audioFormat !== 1 || bitsPerSample !== 16 || channels < 1) return null;
      return { sampleRate, channels, bitsPerSample, dataOffset: pos + 8 };
    }
    pos += 8 + size + (size % 2);
  }
  return null;
}

/**
 * Decode 16-bit signed little-endian PCM bytes into normalized Float32 mono samples,
 * returning any trailing odd byte in `carry` for the next streamed network chunk.
 */
export function pcm16ToFloat32(
  chunk: Uint8Array,
  channels = 1,
  prevCarry?: Uint8Array,
): { samples: Float32Array; carry: Uint8Array } {
  let merged = chunk;
  if (prevCarry && prevCarry.byteLength > 0) {
    merged = new Uint8Array(prevCarry.byteLength + chunk.byteLength);
    merged.set(prevCarry, 0);
    merged.set(chunk, prevCarry.byteLength);
  }
  const frameBytes = 2 * Math.max(1, channels);
  const usableBytes = merged.byteLength - (merged.byteLength % frameBytes);
  const frames = usableBytes / frameBytes;
  const samples = new Float32Array(frames);
  const view = new DataView(merged.buffer, merged.byteOffset, usableBytes);
  if (channels === 1) {
    for (let i = 0; i < frames; i++) {
      samples[i] = view.getInt16(i * 2, true) / 32768;
    }
  } else {
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) {
        sum += view.getInt16(i * frameBytes + c * 2, true) / 32768;
      }
      samples[i] = sum / channels;
    }
  }
  return {
    samples,
    carry: merged.slice(usableBytes),
  };
}

export type StreamedAudioClip = {
  sampleRate: number;
  firstAudioReady: Promise<void>;
  streamDone: Promise<void>;
  fallbackBlob: Blob | null;
  readChunk: () => Promise<Float32Array | null>;
};

/**
 * Incrementally consume a streaming `audio/wav` `Response` into float32 PCM chunks.
 * - `firstAudioReady` resolves the moment the first decoded audio frames arrive
 *   (so playback starts immediately before the rest of the clip finishes generating).
 * - `streamDone` resolves once the HTTP stream closes (so the next sentence's TTS
 *   prefetch begins right away while the current sentence is still playing out loud).
 */
export function consumeWavStream(res: Response): StreamedAudioClip {
  if (!res.body || typeof res.body.getReader !== 'function') {
    let fallbackBlob: Blob | null = null;
    const p = res
      .blob()
      .then((b) => {
        fallbackBlob = b;
      })
      .catch(() => undefined);
    const clip: StreamedAudioClip = {
      sampleRate: 24000,
      firstAudioReady: p,
      streamDone: p,
      get fallbackBlob() {
        return fallbackBlob;
      },
      readChunk: async () => null,
    };
    return clip;
  }

  const queue: Float32Array[] = [];
  let ended = false;
  let sampleRate = Number(res.headers.get('x-sample-rate')) || 24000;
  let fallbackBlob: Blob | null = null;
  let waiter: (() => void) | null = null;
  const wake = () => {
    const w = waiter;
    waiter = null;
    w?.();
  };

  let resolveFirst!: () => void;
  let firstResolved = false;
  const firstAudioReady = new Promise<void>((r) => {
    resolveFirst = r;
  });
  const markFirst = () => {
    if (!firstResolved) {
      firstResolved = true;
      resolveFirst();
    }
  };

  const streamDone = (async () => {
    const reader = res.body!.getReader();
    let headerBuf = new Uint8Array(0);
    let header: WavStreamInfo | null = null;
    let rawFallback: Uint8Array[] | null = null;
    let carry = new Uint8Array(0);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        if (rawFallback) {
          rawFallback.push(value);
          continue;
        }
        if (!header) {
          const next = new Uint8Array(headerBuf.byteLength + value.byteLength);
          next.set(headerBuf, 0);
          next.set(value, headerBuf.byteLength);
          headerBuf = next;
          if (headerBuf.byteLength < 44) continue;
          header = parseStreamingWavHeader(headerBuf);
          if (!header) {
            rawFallback = [headerBuf];
            continue;
          }
          sampleRate = header.sampleRate;
          const bodyBytes = headerBuf.subarray(header.dataOffset);
          headerBuf = new Uint8Array(0);
          if (bodyBytes.byteLength > 0) {
            const dec = pcm16ToFloat32(bodyBytes, header.channels, carry);
            carry = new Uint8Array(dec.carry);
            if (dec.samples.length > 0) {
              queue.push(dec.samples);
              markFirst();
              wake();
            }
          }
          continue;
        }
        const dec = pcm16ToFloat32(value, header.channels, carry);
        carry = new Uint8Array(dec.carry);
        if (dec.samples.length > 0) {
          queue.push(dec.samples);
          markFirst();
          wake();
        }
      }
      if (rawFallback) {
        fallbackBlob = new Blob(rawFallback as BlobPart[], { type: 'audio/wav' });
      } else if (!header && headerBuf.byteLength > 0) {
        fallbackBlob = new Blob([headerBuf], { type: 'audio/wav' });
      }
    } catch {
      // Aborted or interrupted stream: close out cleanly.
    } finally {
      ended = true;
      markFirst();
      wake();
    }
  })();

  return {
    get sampleRate() {
      return sampleRate;
    },
    firstAudioReady,
    streamDone,
    get fallbackBlob() {
      return fallbackBlob;
    },
    async readChunk(): Promise<Float32Array | null> {
      while (queue.length === 0 && !ended) {
        await new Promise<void>((r) => {
          waiter = r;
        });
      }
      return queue.shift() ?? null;
    },
  };
}

/** How long to stay quiet before a finished sentence is answered: well under the pause
 *  set in Settings, which stays the limit for one that sounds unfinished. */
export const finishedPauseMs = (pauseMs: number, pauseMsShort?: number): number => {
  if (typeof pauseMsShort === 'number' && Number.isFinite(pauseMsShort)) {
    return Math.min(pauseMs, Math.max(250, Math.round(pauseMsShort)));
  }
  return Math.max(500, pauseMs * 0.4);
};

/** True when a non-empty utterance explicitly trails on a connector, filler, comma, or ellipsis. */
export function isUnfinishedUtterance(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return likelyIncomplete(t);
}

/** Extended ceiling when a spoken utterance does not yet read as finished (e.g. mid-sentence
 *  thinking pause in raw VAD/Whisper mode). Bounded at <= 4.5 s so long pauses still terminate. */
export const unfinishedPauseMs = (pauseMs: number): number =>
  Math.min(4500, Math.max(pauseMs + 800, Math.round(pauseMs * 1.6)));

/** Silence cutoff for Whisper mode:
 *  - Resolved & finished -> fast short pause (`pauseMsShort`, capped by `pauseMs`)
 *  - Resolved & unfinished (or draft still transcribing) -> extended unfinishedPauseMs */
export function whisperCutoffMs(
  pauseMs: number,
  draft: { resolved?: boolean; finished: boolean } | null,
  pauseMsShort?: number,
): number {
  if (draft?.resolved) {
    return draft.finished ? finishedPauseMs(pauseMs, pauseMsShort) : unfinishedPauseMs(pauseMs);
  }
  return unfinishedPauseMs(pauseMs);
}

/** Adaptive silence cutoff for Browser SpeechRecognition mode (which rarely emits
 *  trailing punctuation on complete spoken commands):
 *  - Keeps `pauseMs` as the ceiling whenever `likelyIncomplete(liveText)` is true.
 *  - Uses the short timeout (`pauseMsShort`, default 650 ms, capped at `pauseMs`)
 *    when the utterance does not end on a clause-continuation cue. */
export function browserCutoffMs(
  pauseMs: number,
  liveText: string,
  _isFinal = false,
  pauseMsShort = DEFAULT_PAUSE_MS_SHORT,
): number {
  if (likelyIncomplete(liveText)) return pauseMs;
  return Math.min(pauseMs, Math.max(250, Math.round(pauseMsShort)));
}

export const VAD_ONSET_MS = 120;
export const VAD_PRE_ROLL_S = 0.5;

// Sensitivity 1 (Noisy room) .. 5 (Quiet room): adaptive SNR multipliers over rolling noise floor,
// paired with low hardware-zero guards so quiet trailing speech (~0.015 RMS) stays above sustain.
const ONSET_MULT = [4.5, 3.8, 3.2, 2.6, 2.2] as const;
const MIN_ONSET = [0.022, 0.016, 0.011, 0.008, 0.005] as const;
const SUSTAIN_MULT = [2.8, 2.4, 2.0, 1.8, 1.6] as const;
const MIN_SUSTAIN = [0.009, 0.007, 0.0045, 0.0035, 0.0025] as const;

export type VadState = {
  floor: number;
  aboveSince: number;
  belowSince: number;
  speech: boolean;
  speechStart: number;
  speechFrom: number;
};

export function createVadState(initialFloor = 0.003): VadState {
  return {
    floor: initialFloor,
    aboveSince: 0,
    belowSince: 0,
    speech: false,
    speechStart: 0,
    speechFrom: 0,
  };
}

export function vadThresholds(
  floor: number,
  sensitivity: number,
): { onset: number; sustain: number } {
  const idx = Math.max(0, Math.min(4, Math.round(sensitivity || 3) - 1));
  return {
    onset: Math.max(MIN_ONSET[idx], floor * ONSET_MULT[idx]),
    sustain: Math.max(MIN_SUSTAIN[idx], floor * SUSTAIN_MULT[idx]),
  };
}

export function updateVadFloor(v: VadState, micLevel: number, sensitivity: number): void {
  const { onset } = vadThresholds(v.floor, sensitivity);
  // Asymmetric rolling noise-floor tracker:
  // - Drops quickly toward true ambient silence so an initial high estimate never sticks.
  // - Drifts up slowly on steady room hum, but ONLY while below speech onset so loud
  //   speech during the 120 ms onset window never inflates the noise floor.
  if (micLevel < v.floor) {
    v.floor = v.floor * 0.9 + Math.max(micLevel, 0.0008) * 0.1;
  } else if (!v.speech && micLevel < onset) {
    v.floor = v.floor * 0.985 + Math.min(micLevel, 0.04) * 0.015;
  }
}

/** Peak 20 ms frame RMS across an utterance slice. */
export function utterancePeakRms(samples: Float32Array, rate: number): number {
  if (!samples.length) return 0;
  const win = Math.max(1, Math.floor((rate || 16000) * 0.02));
  let peak = 0;
  for (let i = 0; i < samples.length; i += win) {
    const end = Math.min(samples.length, i + win);
    let sum = 0;
    for (let j = i; j < end; j++) sum += samples[j] * samples[j];
    const rms = Math.sqrt(sum / (end - i));
    if (rms > peak) peak = rms;
  }
  return peak;
}

/** Whether a Browser SpeechRecognition utterance exceeded the adaptive sensitivity threshold. */
export function passesBrowserSensitivity(
  samples: Float32Array,
  rate: number,
  floor: number,
  sensitivity: number,
): boolean {
  if (!samples.length) return true;
  return utterancePeakRms(samples, rate) >= vadThresholds(floor, sensitivity).onset;
}

export function stepVad(
  v: VadState,
  micLevel: number,
  tMs: number,
  sensitivity: number,
  ringPos = 0,
  ringRate = 16000,
): { voiced: boolean; startedSpeech: boolean; quietMs: number; threshold: number } {
  const { onset, sustain } = vadThresholds(v.floor, sensitivity);
  const threshold = v.speech ? sustain : onset;
  updateVadFloor(v, micLevel, sensitivity);

  if (micLevel > threshold) {
    v.belowSince = 0;
    if (!v.aboveSince) v.aboveSince = tMs;
    let startedSpeech = false;
    if (!v.speech && tMs - v.aboveSince > VAD_ONSET_MS) {
      v.speech = true;
      v.speechStart = tMs;
      v.speechFrom = Math.max(0, ringPos - ringRate * VAD_PRE_ROLL_S);
      startedSpeech = true;
    }
    return { voiced: true, startedSpeech, quietMs: 0, threshold };
  }

  v.aboveSince = 0;
  if (!v.belowSince) v.belowSince = tMs;
  return {
    voiced: false,
    startedSpeech: false,
    quietMs: v.speech ? tMs - v.belowSince : 0,
    threshold,
  };
}

/** Runs one job at a time. `run` starts at once when nothing is running, and otherwise
 *  waits its turn; check `busy` first for a job that isn't worth queueing. */
export function oneAtATime() {
  let last: Promise<unknown> | null = null;
  return {
    busy: () => last !== null,
    run<T>(job: () => Promise<T>): Promise<T> {
      const result = last ? last.then(job, job) : job(); // a failed job doesn't stop the next
      last = result;
      const done = () => {
        if (last === result) last = null;
      };
      result.then(done, done);
      return result;
    },
  };
}

/** Does this browser point to somebody who speaks only English? Every language it lists
 *  has to be English, and nothing may point to India: many there run in US English. */
export function onlyEnglish(
  languages: readonly string[] = navigator.languages,
  timeZone: string = deviceTimeZone(),
): boolean {
  if (!languages.length || /^Asia\/(Kolkata|Calcutta)$/.test(timeZone)) return false;
  return languages.every((l) => /^en\b/i.test(l) && !/-IN$/i.test(l));
}

/**
 * The language Whisper should expect; '' lets it work that out, which takes as long as
 * writing the sentence down. en-IN is what everybody starts with, and Settings doesn't
 * offer every language, so it only means English for somebody who speaks nothing else.
 */
export function sttLanguage(lang: string, english: boolean): string {
  return lang === 'en-IN' && !english ? '' : lang.split('-')[0];
}
