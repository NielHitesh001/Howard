import { describe, expect, it } from 'vitest';
import { isBargeIn, isPastEcho, isUnsafeBargeAffirmative, shouldBargeIn, tooShortToJudge } from './echo';

const SAID = [
  'I started a change to add a restart button in the desktop app and the browser.',
  'Self test passed: all 20 checks good in 39 seconds. Say show the report to see every check.',
];

describe('isPastEcho', () => {
  it("ignores Howard's own words coming back through the mic", () => {
    expect(isPastEcho('self test passed all 20 checks good', SAID)).toBe(true);
    expect(isPastEcho('say show the report to see every check', SAID)).toBe(true);
    expect(isPastEcho('a restart button in the desktop app and the browser', SAID)).toBe(true);
  });
  it('lets the user through, even reusing its words', () => {
    expect(isPastEcho('Howard, can you add a restart button in desktop app as well as browser?', SAID)).toBe(false);
    expect(isPastEcho('make sure the restart button change is minimal', SAID)).toBe(false);
    expect(isPastEcho('show the report', SAID)).toBe(false); // short command
    expect(isPastEcho('self test passed all checks', [])).toBe(false); // nothing said
  });
});

describe('isBargeIn', () => {
  const NOW = 'I started a change to add a restart button in the desktop app and the browser.';
  it('stops for you', () => {
    expect(isBargeIn('wait open chrome instead please', NOW)).toBe(true);
  });
  it('keeps talking for its own voice, misheard or not, and for noise', () => {
    expect(isBargeIn('started change restart button', NOW)).toBe(false);
    expect(isBargeIn('restart button desktop browser lyrtron', NOW)).toBe(false);
    expect(isBargeIn('hmm so', NOW)).toBe(false);
  });
});

describe('shouldBargeIn', () => {
  const NOW = 'I started a change to add a restart button in the desktop app and the browser.';
  it('stops for stop words while both thinking and speaking', () => {
    for (const phase of ['thinking', 'speaking']) {
      expect(shouldBargeIn(phase, 'stop', NOW, true)).toBe(true);
      expect(shouldBargeIn(phase, 'Howard wait.', NOW, true)).toBe(true);
    }
  });
  it('does not react to other speech while thinking', () => {
    expect(shouldBargeIn('thinking', 'what is the weather today in pune', '', true)).toBe(false);
  });
  it('still lets you talk over it while speaking', () => {
    expect(shouldBargeIn('speaking', 'wait open chrome instead please', NOW, true)).toBe(true);
    expect(shouldBargeIn('speaking', 'started change restart button', NOW, true)).toBe(false);
  });
  it('does nothing when barge-in is off or Howard is not active', () => {
    expect(shouldBargeIn('speaking', 'stop', NOW, false)).toBe(false);
    expect(shouldBargeIn('thinking', 'stop', NOW, false)).toBe(false);
    expect(shouldBargeIn('listening', 'stop', NOW, true)).toBe(false);
    expect(shouldBargeIn('idle', 'what is the weather today in pune', NOW, true)).toBe(false);
  });
});

describe('tooShortToJudge', () => {
  it('lets one- and two-word replies through without a voice check', () => {
    for (const s of ['Yes.', 'yes please', 'Stop!', 'हाँ', 'cancel it']) expect(tooShortToJudge(s)).toBe(true);
  });
  it('still checks the voice of real sentences', () => {
    for (const s of ['I said yes.', 'close the calculator', 'send it to Ravi']) expect(tooShortToJudge(s)).toBe(false);
  });
});

describe('mid-sentence barge-in & playback queue cancellation (Task 4)', () => {
  const MULTI_SENTENCE =
    'An operating system kernel manages hardware resources. The scheduler picks which process runs next. Virtual memory extends physical RAM.';

  it('triggers within a single 2-word recognition event cycle when bargeIn=true', () => {
    expect(shouldBargeIn('speaking', 'what time', MULTI_SENTENCE, true)).toBe(true);
    expect(shouldBargeIn('speaking', 'open notes', MULTI_SENTENCE, true)).toBe(true);
    expect(shouldBargeIn('speaking', 'no cancel', MULTI_SENTENCE, true)).toBe(true);
    expect(shouldBargeIn('speaking', 'hey howard', MULTI_SENTENCE, true)).toBe(true);
  });

  it('never interrupts when bargeIn=false, even on stop words or new commands', () => {
    expect(shouldBargeIn('speaking', 'open notes', MULTI_SENTENCE, false)).toBe(false);
    expect(shouldBargeIn('speaking', 'stop', MULTI_SENTENCE, false)).toBe(false);
  });

  it('blocks echo-carved or mid-speech overlapping bare affirmatives from approving pending drafts', () => {
    const DRAFT_PROMPT =
      "Here's the draft to bob@gmail.com. Subject: Test. Say send to send it, or cancel to discard it.";

    // Open-speaker echo "to send it send" stripped down to bare "send" -> MUST BLOCK
    expect(
      isUnsafeBargeAffirmative({
        rawHeard: 'to send it send',
        strippedHeard: 'send',
        startedWhileSpeaking: true,
        msSinceBarge: 200,
        spokenPrompt: DRAFT_PROMPT,
      }),
    ).toBe(true);

    // Bare "send" captured while Howard is still saying "...Say send to send it..." -> MUST BLOCK
    expect(
      isUnsafeBargeAffirmative({
        rawHeard: 'send',
        strippedHeard: 'send',
        startedWhileSpeaking: true,
        msSinceBarge: 450,
        spokenPrompt: DRAFT_PROMPT,
      }),
    ).toBe(true);

    // Clean "send" or "yes" spoken AFTER Howard finished asking (not during speech, no recent barge) -> ALLOWED
    expect(
      isUnsafeBargeAffirmative({
        rawHeard: 'send',
        strippedHeard: 'send',
        startedWhileSpeaking: false,
        msSinceBarge: 5000,
        spokenPrompt: DRAFT_PROMPT,
      }),
    ).toBe(false);

    // "cancel" / "no" or fresh command during barge-in -> NEVER BLOCKED (fail-safe)
    expect(
      isUnsafeBargeAffirmative({
        rawHeard: 'to send it cancel',
        strippedHeard: 'cancel',
        startedWhileSpeaking: true,
        msSinceBarge: 100,
        spokenPrompt: DRAFT_PROMPT,
      }),
    ).toBe(false);
    expect(
      isUnsafeBargeAffirmative({
        rawHeard: 'what time is it',
        strippedHeard: 'what time is it',
        startedWhileSpeaking: true,
        msSinceBarge: 100,
        spokenPrompt: DRAFT_PROMPT,
      }),
    ).toBe(false);
  });
});
