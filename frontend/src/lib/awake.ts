/**
 * Wake *ctx*, or make a new one. An iPhone can leave an audio context asleep after a lock or a
 * call, with a resume() that never answers; waiting for it would leave the microphone button dead.
 */
export async function awake(ctx: AudioContext): Promise<AudioContext> {
  const wake = (c: AudioContext) => Promise.race([c.resume().catch(() => undefined), new Promise((r) => setTimeout(r, 1000))]);
  await wake(ctx);
  if (ctx.state === 'running') return ctx;
  const fresh = new AudioContext();
  await wake(fresh);
  void ctx.close().catch(() => undefined);
  return fresh;
}

/**
 * Call *quit* once *fine* has been false for *seconds* while the page is on screen. A locked phone
 * stands still without anything being wrong, so that time doesn't count. Returns a way to stop.
 */
export function giveUp(fine: () => boolean, quit: () => void, seconds: number): () => void {
  let bad = 0;
  const id = setInterval(() => {
    bad = document.hidden || fine() ? 0 : bad + 1;
    if (bad < seconds) return;
    clearInterval(id);
    quit();
  }, 1000);
  return () => clearInterval(id);
}

const refused = new WeakSet<AudioContext>();

/**
 * Play *src* to its end. A sleeping audio context never reports that end, which left the app
 * "speaking" for good: try to wake it, then go on without sound.
 */
export function playOut(ctx: AudioContext, src: AudioBufferSourceNode): Promise<void> {
  const running = () => {
    if (ctx.state === 'running') refused.delete(ctx);
    else void ctx.resume().catch(() => undefined);
    return ctx.state === 'running';
  };
  if (!running() && refused.has(ctx) && !document.hidden) return Promise.resolve(); // don't wait again for every sentence
  return new Promise((resolve) => {
    const stop = giveUp(running, () => {
      refused.add(ctx);
      src.onended = null;
      src.stop();
      resolve();
    }, 3);
    src.onended = () => (stop(), resolve());
    src.start();
  });
}

/**
 * Pure client-side, non-blocking <110 ms WebAudio acknowledgment earcon
 * fired the instant STT finalizes an utterance (Task 6).
 * Never awaits or blocks `/v1/howard/reply/stream`. Returns total duration in ms (95)
 * when scheduled, or 0 if no running/resumable AudioContext is available.
 */
export function playAckEarcon(ctx: AudioContext | null): number {
  if (!ctx) return 0;
  try {
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(528, now);
    osc.frequency.setValueAtTime(704, now + 0.042);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.032, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.018, now + 0.045);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.095);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.098);
    osc.onended = () => {
      try {
        osc.disconnect();
        gain.disconnect();
      } catch {
        /* ignore */
      }
    };
    return 95;
  } catch {
    return 0;
  }
}
