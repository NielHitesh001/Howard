/**
 * Heard text that is Howard's own recent words coming back through a mic.
 * An echo repeats its words in order, so a heard word counts only inside a run
 * of 3+ consecutive words that Howard also said in a row (first 4 letters is
 * enough: recognizers mishear a little). Echo = 4+ words, 70% of them in such
 * runs. You reusing a few of its words in your own sentence is not an echo.
 * Same rule as the server's is_own_echo.
 */
export function isPastEcho(heard: string, said: string[]): boolean {
  const words = (s: string) => s.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  const h = words(heard);
  const p = words(said.join(' '));
  if (h.length < 4) return false;
  const same = (a: string, b: string) => a === b || (a.length >= 4 && b.startsWith(a.slice(0, 4)));
  const cut = new Array(h.length).fill(false);
  for (let i = 0; i < h.length; i++) {
    for (let j = 0; j < p.length; j++) {
      let k = 0;
      while (i + k < h.length && j + k < p.length && same(h[i + k], p[j + k])) k++;
      if (k >= 3) for (let n = i; n < i + k; n++) cut[n] = true;
    }
  }
  return cut.filter(Boolean).length >= 0.7 * h.length;
}

const BARGE_NOISE_WORDS = new Set([
  'um', 'uh', 'umm', 'uhh', 'er', 'erm', 'ah', 'oh', 'hmm', 'hm', 'mm', 'so', 'well', 'the', 'a', 'an',
]);

const BARGE_INTENT_WORDS = new Set([
  'howard', 'hey', 'yes', 'yeah', 'yep', 'no', 'nope', 'cancel', 'send', 'nevermind',
  'actually', 'instead', 'open', 'close', 'quit', 'lock', 'mute', 'unmute', 'check',
  'what', 'whats', "what's", 'when', 'where', 'who', 'why', 'how', 'tell', 'show', 'read',
  'switch', 'turn', 'play', 'pause', 'skip', 'next', 'search', 'remind',
]);

/**
 * You talking over Howard (so it should stop immediately within one recognition cycle):
 * - Any explicit command/confirmation word (`open`, `what`, `cancel`, `yes`, `howard`, ...)
 *   that Howard is NOT currently saying, paired with at least 2 non-filler words (or an
 *   unambiguous confirmation/abort word like `cancel`/`nevermind`), OR
 * - 3+ substantive words (>3 chars) with <30% overlap with Howard's current reply.
 * Echo of Howard's own voice and short filler (`hmm so`) return `false`.
 */
export function isBargeIn(heard: string, speaking: string): boolean {
  const said = speaking.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  const matchesSpeaking = (w: string) =>
    said.some((r) => r === w || (w.length >= 4 && r.startsWith(w.slice(0, 4))));

  const rawWords = heard.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  const contentWords = rawWords.filter((w) => w.length >= 2 && !BARGE_NOISE_WORDS.has(w));
  if (contentWords.length >= 2) {
    const overlap = contentWords.filter(matchesSpeaking).length / contentWords.length;
    if (overlap < 0.3 && contentWords.some((w) => BARGE_INTENT_WORDS.has(w))) {
      return true;
    }
  }

  const long = rawWords.filter((w) => w.length > 3 && !BARGE_NOISE_WORDS.has(w));
  const mine = long.filter(matchesSpeaking);
  return long.length >= 3 && mine.length < 0.3 * long.length;
}

/** Saying just one of these while Howard is thinking or speaking stops it. */
export const STOP_WORDS =
  /^\s*(ok(ay)?\s+)?((howard|howard)\s+)?(stop|wait|hold on|enough|shut up|quiet|ruko|bas|chup)\b[\s.!,]*(howard|howard|please)?[\s.!]*$/i;

/**
 * Whether live recognition text should cut Howard off now. Stop words work
 * while it is thinking or speaking; other speech only counts as talking over
 * it while it is actually speaking. During "thinking" a late result of the
 * user's own question must not abort the in-flight reply.
 */
export function shouldBargeIn(
  phase: string,
  heard: string,
  speaking: string,
  enabled: boolean,
): boolean {
  if (!enabled) return false;
  if (STOP_WORDS.test(heard)) return phase === 'speaking' || phase === 'thinking';
  return phase === 'speaking' && isBargeIn(heard, speaking);
}

const BARE_AFFIRMATIVE_RE =
  /^\s*(send|yes|yeah|yep|yup|sure|ok|okay|haan|confirm)[\s.!,]*$/i;

/**
 * Safety guard for mid-sentence barge-in while a confirmation prompt ("Say yes...",
 * "Say send to send it...") is being spoken:
 * Blocks a bare 1-word affirmative ("yes", "send", "ok") if:
 * 1. `stripEcho` had to strip Howard's own words out of `rawHeard` to produce it
 *    (e.g. open-speaker echo `"to send it send"` -> `"send"`), OR
 * 2. The utterance started while Howard was actively speaking (or within 1,200 ms
 *    after a barge-in cut) AND Howard's own spoken text contained that same word.
 *
 * Cancel/no/stop, unrelated new commands, multi-word explicit confirmations
 * ("yes send the email"), and clean "yes"/"send" spoken after Howard finishes
 * speaking are never blocked.
 */
export function isUnsafeBargeAffirmative(opts: {
  rawHeard: string;
  strippedHeard: string;
  startedWhileSpeaking: boolean;
  msSinceBarge: number;
  spokenPrompt: string;
}): boolean {
  const clean = opts.strippedHeard.trim();
  if (!BARE_AFFIRMATIVE_RE.test(clean)) return false;

  const rawNorm = opts.rawHeard.replace(/\s+/g, ' ').trim();
  const cleanNorm = clean.replace(/\s+/g, ' ').trim();
  // 1. Never trust a bare "yes"/"send" carved out of a longer echo-contaminated phrase.
  if (cleanNorm.length < rawNorm.length) return true;

  // 2. If spoken during active playback or immediately on a barge-in cut, reject
  //    a bare single-word affirmative that overlaps Howard's own prompt words.
  if (opts.startedWhileSpeaking || (opts.msSinceBarge >= 0 && opts.msSinceBarge < 1200)) {
    const token = (cleanNorm.toLowerCase().match(/[a-z0-9']+/) ?? [''])[0];
    const promptWords: string[] = opts.spokenPrompt.toLowerCase().match(/[a-z0-9']+/g) ?? [];
    if (token && promptWords.includes(token)) return true;
  }
  return false;
}

/**
 * A reply of 1-2 words ("yes", "stop", "cancel it") is too short to tell whose voice
 * it is: its clip is mostly room noise or Howard's own last words, which made voice ID
 * reject the owner's "yes" while "I said yes" passed. Counted by the recognized
 * words, not the audio, so background noise can't make it look longer.
 */
export function tooShortToJudge(heard: string): boolean {
  return (heard.match(/[\p{L}\p{N}']+/gu) ?? []).length <= 2;
}
