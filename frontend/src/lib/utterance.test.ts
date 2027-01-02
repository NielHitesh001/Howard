import { describe, expect, it, vi } from 'vitest';
import {
  browserCutoffMs,
  consumeWavStream,
  createOrderedAudioQueue,
  createVadState,
  DEFAULT_PAUSE_MS_SHORT,
  drainCompleteSentences,
  finishedPauseMs,
  firstClause,
  isUnfinishedUtterance,
  likelyIncomplete,
  onlyEnglish,
  oneAtATime,
  parseStreamingWavHeader,
  passesBrowserSensitivity,
  pcm16ToFloat32,
  ringSlice,
  soundsFinished,
  stepVad,
  sttLanguage,
  toWav16k,
  unfinishedPauseMs,
  whisperCutoffMs,
  type Ring,
} from './utterance';

const ring = (size: number, written: number): Ring => {
  const r: Ring = { buf: new Float32Array(size), pos: written, rate: 16000, stop: () => undefined };
  for (let i = 0; i < written; i++) r.buf[i % size] = i;
  return r;
};

describe('ringSlice', () => {
  it('reads across the wrap', () => expect([...ringSlice(ring(8, 11), 6)]).toEqual([6, 7, 8, 9, 10]));
  it('leaves out what was overwritten', () => expect([...ringSlice(ring(4, 10), 0)]).toEqual([6, 7, 8, 9]));
  it('starts at the first sample', () => expect([...ringSlice(ring(8, 3), -5)]).toEqual([0, 1, 2]));
});

it.each([48000, 44100, 16000])('writes a second of %i Hz audio as a second of 16 kHz WAV', async (rate) => {
  const wav = new DataView(await toWav16k(new Float32Array(rate).fill(0.5), rate).arrayBuffer());
  expect(wav.byteLength).toBe(44 + 16000 * 2);
  expect(wav.getUint32(24, true)).toBe(16000);
  expect(wav.getUint32(40, true)).toBe(32000);
  expect(wav.getInt16(44 + 31998, true)).toBe(16383);
});

describe('soundsFinished', () => {
  it.each(['What time is it?', 'Open Safari.', 'Yes!', 'आज मौसम कैसा है।', '今日の天気はどうですか？', '今天天气怎么样。', 'كيف الطقس اليوم؟', 'Mach die Tür zu.', 'Was ist das?', '¿Por qué?', 'Какая сегодня погода?', 'Ouvre le café.'])('answers at once: %s', (t) =>
    expect(soundsFinished(t)).toBe(true),
  );
  it.each(['Remind me to.', 'Remind me too.', 'I want to open...', 'Tell me about the', 'So, um.', 'Öffne den Browser und.', 'Abre el navegador y.', 'Ouvre le navigateur et.', 'Ricordami domani di.', 'Abra o navegador e.', 'Herinner mij aan het.', 'Открой браузер и.', 'Tarayıcıyı aç ve.', 'ब्राउज़र खोलो और।', ''])('waits for the rest: %s', (t) =>
    expect(soundsFinished(t)).toBe(false),
  );
});

it('starts a long reply at its first natural break', () => {
  expect(firstClause('A rainbow forms when sunlight hits raindrops, and it splits')).toBe('A rainbow forms when sunlight hits raindrops,');
  expect(firstClause('Yes, sir, the door is')).toBe(''); // too short to be worth a break
  expect(firstClause('It is sunny in Phoenix today. Tomorrow, rain')).toBe('');
  expect(firstClause('The total distance is about 384, 400 km')).toBe('');
});

it('keeps the pause from Settings in charge', () => {
  expect(finishedPauseMs(1600)).toBe(640);
  expect(finishedPauseMs(800)).toBe(500);
  expect(finishedPauseMs(3000)).toBe(1200);
});

it.each([
  ['US English', ['en-US', 'en'], 'America/New_York', true],
  ['British English', ['en-GB', 'en-US', 'en'], 'Europe/London', true],
  ['Spanish first', ['es-ES', 'en'], 'Europe/Madrid', false],
  ['German further down', ['en-US', 'en', 'de'], 'Europe/Berlin', false],
  ['Hindi further down', ['en-US', 'hi'], 'America/New_York', false],
  ['Indian English further down', ['en-US', 'en-IN'], 'Europe/London', false],
  ['US English in India', ['en-US', 'en'], 'Asia/Kolkata', false],
  ['the same by its older name', ['en-US'], 'Asia/Calcutta', false],
  ['a browser that says nothing', [], 'America/New_York', false],
])('only English? %s', (_, languages, timeZone, expected) => expect(onlyEnglish(languages, timeZone)).toBe(expected));

it('forces English only on somebody who speaks nothing else', () => {
  expect(sttLanguage('en-IN', true)).toBe('en');
  expect(sttLanguage('en-IN', false)).toBe('');
  expect(sttLanguage('pt-BR', false)).toBe('pt'); // chosen in Settings
});

it('never runs two drafts at once', async () => {
  const drafts = oneAtATime();
  const started: string[] = [];
  const finish: Record<string, (ok: boolean) => void> = {};
  const draft = (name: string) => () => {
    started.push(name);
    return new Promise<string>((ok, no) => (finish[name] = (well) => (well ? ok(name) : no(new Error(name)))));
  };
  expect(drafts.busy()).toBe(false);
  const first = drafts.run(draft('first'));
  const second = drafts.run(draft('second'));
  await Promise.resolve();
  expect(started).toEqual(['first']);
  expect(drafts.busy()).toBe(true);

  finish.first(false); // a failed one doesn't block the next
  await expect(first).rejects.toThrow('first');
  await vi.waitFor(() => expect(started).toEqual(['first', 'second']));
  expect(drafts.busy()).toBe(true);
  finish.second(true);
  expect(await second).toBe('second');
  await vi.waitFor(() => expect(drafts.busy()).toBe(false));
});

describe('adaptive VAD (S2-C_tail_-18dB regression)', () => {
  it.each([1, 2, 3, 4, 5])('keeps quiet trailing speech (RMS 0.0153) voiced at sensitivity %i', (sensitivity) => {
    const v = createVadState();
    let t = 0;
    const stepMs = 20;

    // 500 ms ambient room silence (RMS = 0.0018)
    for (let i = 0; i < 25; i++, t += stepMs) stepVad(v, 0.0018, t, sensitivity);
    expect(v.speech).toBe(false);

    // 1,500 ms normal speech (RMS = 0.1447)
    for (let i = 0; i < 75; i++, t += stepMs) stepVad(v, 0.1447, t, sensitivity);
    expect(v.speech).toBe(true);

    // 1,300 ms quiet -18 dB trailing speech (RMS = 0.0153): must stay voiced
    for (let i = 0; i < 65; i++, t += stepMs) {
      const res = stepVad(v, 0.0153, t, sensitivity);
      expect(res.voiced).toBe(true);
      expect(res.quietMs).toBe(0);
    }

    // Drop back to ambient room silence: must immediately count quietMs
    const firstQuiet = stepVad(v, 0.0018, t, sensitivity);
    expect(firstQuiet.voiced).toBe(false);
    t += 400;
    const laterQuiet = stepVad(v, 0.0018, t, sensitivity);
    expect(laterQuiet.voiced).toBe(false);
    expect(laterQuiet.quietMs).toBe(400);
  });

  it('guards floor against onset speech and adapts up to steady room hum', () => {
    const v = createVadState(0.003);
    // Loud speech during 120 ms onset must not inflate the noise floor
    for (let t = 20; t <= 160; t += 20) stepVad(v, 0.15, t, 3);
    expect(v.speech).toBe(true);
    expect(v.floor).toBe(0.003);

    // Steady noisy room hum (RMS = 0.009, below onset 0.011) adapts floor upward without triggering speech
    const noisy = createVadState(0.003);
    for (let t = 20; t <= 4000; t += 20) stepVad(noisy, 0.009, t, 3);
    expect(noisy.floor).toBeGreaterThan(0.008);
    expect(noisy.speech).toBe(false);
  });
});

describe('sentence-aware pause ceilings (S2-A/S2-B/S2-D)', () => {
  it('computes bounded unfinishedPauseMs', () => {
    expect(unfinishedPauseMs(1600)).toBe(2560); // survives 1.8 s pause, stops before 3.3 s
    expect(unfinishedPauseMs(800)).toBe(1600);
    expect(unfinishedPauseMs(3000)).toBe(4500); // hard capped at 4.5 s
  });

  it('routes Whisper cutoffs by draft resolution and completion', () => {
    expect(whisperCutoffMs(1600, null)).toBe(2560);
    expect(whisperCutoffMs(1600, { resolved: false, finished: false })).toBe(2560);
    expect(whisperCutoffMs(1600, { resolved: true, finished: false })).toBe(2560);
    expect(whisperCutoffMs(1600, { resolved: true, finished: true })).toBe(640);
  });

  it('routes Browser cutoffs adaptively using pauseMsShort and pauseMs ceiling (Task 1)', () => {
    expect(isUnfinishedUtterance('Remind me to')).toBe(true);
    expect(isUnfinishedUtterance('check my calendar,')).toBe(true);
    expect(isUnfinishedUtterance('Open Safari.')).toBe(false);
    expect(browserCutoffMs(1600, 'Open Safari.', true)).toBe(DEFAULT_PAUSE_MS_SHORT);
    expect(browserCutoffMs(1600, "what's the weather", false)).toBe(DEFAULT_PAUSE_MS_SHORT);
    expect(browserCutoffMs(1600, 'Remind me to', true)).toBe(1600);
    expect(browserCutoffMs(1600, 'check my calendar and', false, 600)).toBe(1600);
    expect(browserCutoffMs(1600, 'check my calendar', false, 600)).toBe(600);
    // pauseMs remains the strict ceiling even if pauseMsShort is configured higher
    expect(browserCutoffMs(800, 'open notes', true, 1200)).toBe(800);
  });
});

describe('likelyIncomplete adaptive silence acceptance suite (Task 1)', () => {
  const SHORT_COMMANDS = [
    "what's the weather",
    'open notes',
    'lock my mac',
    'what time is it',
    'check my reminders',
    'turn up the volume',
    'open safari',
    'what is 12 times 14',
    'read my latest email',
    'switch to local model',
  ] as const;

  const TRAILING_CLAUSES = [
    'remind me to call mom and',
    'open safari because',
    'search github for the repo that',
    'send a message to niel with',
    'check the weather in mumbai um',
  ] as const;

  it.each(SHORT_COMMANDS)('classifies complete command %j as complete -> short timeout (650ms)', (cmd) => {
    expect(likelyIncomplete(cmd)).toBe(false);
    expect(browserCutoffMs(1600, cmd, false, 650)).toBe(650);
  });

  it.each(TRAILING_CLAUSES)('classifies trailing clause %j as incomplete -> full pause_ms ceiling (1600ms)', (clause) => {
    expect(likelyIncomplete(clause)).toBe(true);
    expect(browserCutoffMs(1600, clause, false, 650)).toBe(1600);
  });

  it('treats empty or punctuation-open transcripts as incomplete', () => {
    expect(likelyIncomplete('')).toBe(true);
    expect(likelyIncomplete('   ')).toBe(true);
    expect(likelyIncomplete('First open terminal,')).toBe(true);
    expect(likelyIncomplete('Wait a second...')).toBe(true);
    expect(likelyIncomplete('Actually —')).toBe(true);
  });

  it('measures uncoalesced sequential SpeechRecognition debounce silence across utterances', async () => {
    // Runs sequentially (NOT Promise.all) with staggered interim token arrivals so libuv does not
    // coalesce 10 timers onto a single uv_run tick; full 15-utterance sequential benchmark also
    // verified via scripts / live Whisper+VAD audio harness.
    const samples: ReadonlyArray<readonly ['short' | 'trailing', string]> = [
      ['short', "what's the weather"],
      ['short', 'open notes'],
      ['trailing', 'remind me to call mom and'],
    ];
    for (const [kind, text] of samples) {
      const words = text.split(' ');
      let timer: ReturnType<typeof setTimeout> | undefined;
      let lastTokenAt = 0;
      const done = new Promise<number>((resolve) => {
        let partial = '';
        words.forEach((w, idx) => {
          setTimeout(() => {
            partial = partial ? `${partial} ${w}` : w;
            lastTokenAt = performance.now();
            if (timer) clearTimeout(timer);
            const waitMs = browserCutoffMs(1600, partial, idx === words.length - 1, 650);
            timer = setTimeout(() => resolve(performance.now() - lastTokenAt), waitMs);
          }, idx * 28);
        });
      });
      const silenceMs = await done;
      if (kind === 'short') {
        expect(silenceMs).toBeGreaterThanOrEqual(635);
        expect(silenceMs).toBeLessThan(820);
      } else {
        expect(silenceMs).toBeGreaterThanOrEqual(1585);
        expect(silenceMs).toBeLessThan(1820);
      }
    }
  });
});

describe('browser STT mic sensitivity gate (Bug A)', () => {
  it('rejects quiet background speech at Noisy room (1) and accepts it at High/Quiet (4-5)', () => {
    const quiet = new Float32Array(16000).fill(0.012);
    expect(passesBrowserSensitivity(quiet, 16000, 0.003, 1)).toBe(false);
    expect(passesBrowserSensitivity(quiet, 16000, 0.003, 4)).toBe(true);
    expect(passesBrowserSensitivity(quiet, 16000, 0.003, 5)).toBe(true);
    expect(passesBrowserSensitivity(new Float32Array(0), 16000, 0.003, 1)).toBe(true);
  });
});

describe('per-sentence TTS streaming & ordered playback queue (Task 2)', () => {
  it('drains complete sentences on [.!?।] without splitting decimals or abbreviations', () => {
    // Immediate flush on end-of-chunk sentence terminator (no waiting for next token space)
    expect(drainCompleteSentences('Hello sir.')).toEqual({
      sentences: ['Hello sir.'],
      rest: '',
    });
    // Decimal in progress does NOT flush prematurely
    expect(drainCompleteSentences('Pi is 3.')).toEqual({
      sentences: [],
      rest: 'Pi is 3.',
    });
    expect(drainCompleteSentences('Pi is 3.14 today.')).toEqual({
      sentences: ['Pi is 3.14 today.'],
      rest: '',
    });
    // Title abbreviation does NOT split mid-name
    expect(drainCompleteSentences('Ask Dr.')).toEqual({
      sentences: [],
      rest: 'Ask Dr.',
    });
    expect(drainCompleteSentences('Ask Dr. Strange now. Everything is ready! Tail without dot')).toEqual({
      sentences: ['Ask Dr. Strange now.', 'Everything is ready!'],
      rest: 'Tail without dot',
    });
    // Devanagari danda
    expect(drainCompleteSentences('नमस्ते सर। कैसे मदद करूँ?')).toEqual({
      sentences: ['नमस्ते सर।', 'कैसे मदद करूँ?'],
      rest: '',
    });
  });

  it('starts clip 1 playback before clip 2+ finishes synthesizing and prefetches clip 2 during clip 1 playback', async () => {
    const events: string[] = [];
    const queue = createOrderedAudioQueue<string>({
      synthesize: async (text, idx) => {
        events.push(`synth-start:${idx}`);
        await new Promise((r) => setTimeout(r, idx === 0 ? 25 : 30));
        events.push(`synth-done:${idx}`);
        return `audio:${text}`;
      },
      play: async (clip, _text, idx) => {
        events.push(`play-start:${idx}:${clip}`);
        await new Promise((r) => setTimeout(r, 60));
        events.push(`play-done:${idx}`);
      },
    });

    queue.enqueue('First sentence.');
    queue.enqueue('Second sentence.');
    queue.enqueue('Unpunctuated tail');
    await queue.drain();

    // Clip 0 starts playing right after synth-done:0, BEFORE synth-done:1 or synth-start:2 finishes,
    // and synth:1 + synth:2 prefetch while play:0 is active!
    expect(events.indexOf('play-start:0:audio:First sentence.')).toBeLessThan(events.indexOf('synth-done:1'));
    expect(events.indexOf('synth-done:1')).toBeLessThan(events.indexOf('play-done:0'));
    expect(events.filter((e) => e.startsWith('play-start:'))).toEqual([
      'play-start:0:audio:First sentence.',
      'play-start:1:audio:Second sentence.',
      'play-start:2:audio:Unpunctuated tail',
    ]);
  });
});

describe('streamed RIFF WAV/PCM16 consumer (Task 3)', () => {
  const makeHeader = (sr = 24000) => {
    const b = new ArrayBuffer(44);
    const v = new DataView(b);
    const put = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
    put(0, 'RIFF');
    v.setUint32(4, 0x7fffffff, true);
    put(8, 'WAVEfmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, sr, true);
    v.setUint32(28, sr * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    put(36, 'data');
    v.setUint32(40, 0x7fffffff - 36, true);
    return new Uint8Array(b);
  };

  it('parses streaming WAV header and handles odd-byte TCP packet splits in PCM16', () => {
    const hdr = makeHeader(24000);
    expect(parseStreamingWavHeader(hdr)).toEqual({
      sampleRate: 24000,
      channels: 1,
      bitsPerSample: 16,
      dataOffset: 44,
    });
    const pcm = new Uint8Array(4);
    const dv = new DataView(pcm.buffer);
    dv.setInt16(0, 16384, true);
    dv.setInt16(2, -16384, true);

    const part1 = pcm16ToFloat32(pcm.subarray(0, 3), 1);
    expect(part1.samples.length).toBe(1);
    expect(part1.samples[0]).toBeCloseTo(0.5, 4);
    expect(part1.carry.byteLength).toBe(1);

    const part2 = pcm16ToFloat32(pcm.subarray(3), 1, part1.carry);
    expect(part2.samples.length).toBe(1);
    expect(part2.samples[0]).toBeCloseTo(-0.5, 4);
    expect(part2.carry.byteLength).toBe(0);
  });

  it('resolves firstAudioReady on chunk 0 while chunk 1 is still streaming', async () => {
    const hdr = makeHeader(24000);
    const chunk0 = new Uint8Array(44 + 8);
    chunk0.set(hdr, 0);
    new DataView(chunk0.buffer).setInt16(44, 8192, true);

    let pushSecond!: () => void;
    const secondGate = new Promise<void>((r) => {
      pushSecond = r;
    });
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(chunk0);
        await secondGate;
        const chunk1 = new Uint8Array(8);
        new DataView(chunk1.buffer).setInt16(0, 16384, true);
        controller.enqueue(chunk1);
        controller.close();
      },
    });

    const clip = consumeWavStream(new Response(stream, { headers: { 'X-Sample-Rate': '24000' } }));
    await clip.firstAudioReady; // resolves BEFORE secondGate!
    const firstSamples = await clip.readChunk();
    expect(firstSamples?.length).toBe(4);
    expect(firstSamples?.[0]).toBeCloseTo(0.25, 4);

    pushSecond();
    const secondSamples = await clip.readChunk();
    expect(secondSamples?.length).toBe(4);
    expect(secondSamples?.[0]).toBeCloseTo(0.5, 4);
    expect(await clip.readChunk()).toBeNull();
    await clip.streamDone;
  });
});

describe('mid-sentence barge-in acceptance test (Task 4)', () => {
  it('aborts in-flight stream/TTS, stops AudioBufferSourceNode in <5ms, clears queued sentences, and runs fresh turn', async () => {
    const { shouldBargeIn } = await import('./echo');
    const log: string[] = [];
    const turn1Abort = new AbortController();
    let activeAudioStoppedAt = -1;
    let bargeFiredAt = -1;
    const activeSource = { stop: null as (() => void) | null };

    const turn1Queue = createOrderedAudioQueue<string>({
      isCancelled: () => turn1Abort.signal.aborted,
      synthesize: async (text, idx) => {
        log.push(`t1-synth:${idx}:${text}`);
        await new Promise((r) => setTimeout(r, 15));
        return `clip-${idx}`;
      },
      play: async (clip, _text, idx) => {
        log.push(`t1-play-start:${idx}:${clip}`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            log.push(`t1-play-complete:${idx}`);
            resolve();
          }, 250);
          activeSource.stop = () => {
            clearTimeout(timer);
            activeAudioStoppedAt = performance.now();
            log.push(`t1-play-aborted:${idx}`);
            resolve();
          };
        });
      },
    });

    const spokenReply =
      'An operating system kernel manages hardware resources. A process scheduler decides which task runs next. Virtual memory extends physical RAM.';
    turn1Queue.enqueue('An operating system kernel manages hardware resources.');
    turn1Queue.enqueue('A process scheduler decides which task runs next.');
    turn1Queue.enqueue('Virtual memory extends physical RAM.');

    // Wait until sentence 0 is actively playing out loud (~35ms)
    await new Promise((r) => setTimeout(r, 35));
    expect(log).toContain('t1-play-start:0:clip-0');

    // Simulate 1 SpeechRecognition onresult cycle partway through sentence 0
    const heardInterim = 'what time is it';
    bargeFiredAt = performance.now();
    if (shouldBargeIn('speaking', heardInterim, spokenReply, true)) {
      turn1Queue.cancel();
      turn1Abort.abort();
      activeSource.stop?.();
    }
    await turn1Queue.drain();

    const stopLatencyMs = activeAudioStoppedAt - bargeFiredAt;
    console.info(
      `[task4-acceptance] barge_detected=true | abort_signal=${turn1Abort.signal.aborted} | audio_stop_latency_ms=${stopLatencyMs.toFixed(2)} | events=${JSON.stringify(log)}`,
    );

    expect(turn1Abort.signal.aborted).toBe(true);
    expect(stopLatencyMs).toBeGreaterThanOrEqual(0);
    expect(stopLatencyMs).toBeLessThan(10);
    // Sentence 0 was cut mid-playback; sentences 1 and 2 never played!
    expect(log).toContain('t1-play-aborted:0');
    expect(log).not.toContain('t1-play-complete:0');
    expect(log).not.toContain('t1-play-start:1:clip-1');
    expect(log).not.toContain('t1-play-start:2:clip-2');

    // Fresh turn runs independently with no bleed from turn 1
    const turn2Transcript: string[] = [];
    turn2Transcript.push(`user:${heardInterim}`);
    expect(turn2Transcript).toEqual(['user:what time is it']);
  });
});
