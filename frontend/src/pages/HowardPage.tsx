import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { useNavigate } from 'react-router';
import { Brain, ChevronDown, Crosshair, Eye, History, LayoutGrid, MessageSquarePlus, Mic, MicOff, Send, Settings2, Square, Trash2, X } from 'lucide-react';
import { authHeaders, fetchHowardDiagnostics, synthesizeSpeechStream, transcribeAudio } from '../lib/api';
import { fetchHistory, hub, hudListening, logTurn } from '../lib/phone';
import { drawSphere, fire, makeMesh } from '../lib/neuralSphere';
import { createStarkCore, renderStarkCore } from '../lib/starkCore';
import { awake, playAckEarcon, playOut } from '../lib/awake';
import { isHindi, replyIn, replyLanguage } from '../lib/language';
import { isBargeIn, isPastEcho, isUnsafeBargeAffirmative, shouldBargeIn, STOP_WORDS } from '../lib/echo';
import { afterReply, backoff, BANNER, isDown, type Refusal } from '../lib/refusal';
import { checkNoAudio, checkOwnerPcm, ignoredNote, isIgnoredNote, type Verdict } from '../lib/voiceCheck';
import { browserCutoffMs, consumeWavStream, createOrderedAudioQueue, createVadState, DEFAULT_PAUSE_MS_SHORT, drainCompleteSentences, firstClause, likelyIncomplete, oneAtATime, onlyEnglish, passesBrowserSensitivity, ringSlice, soundsFinished, stepVad, sttLanguage, toWav16k, updateVadFloor, whisperCutoffMs, type Ring, type StreamedAudioClip } from '../lib/utterance';
import { shouldAutoStartMic, transcriptStandbyHint } from '../lib/handsFree';
import { useSupporter } from '../lib/early';
import { checkKey, saveKey } from '../lib/license';
import { NeuralOrb } from '../lib/neuralOrb';
import { HowardTour, VOICE } from '../components/HowardTour';
import { Tip } from '../components/Tip';
import { IN_APP, VisionMode, visionFrame } from '../components/VisionMode';
import { OrbParams, demoFrame, resolveOrbState, splitStatusFrames, type BrainErrorDetail, type Effort, type OrbEvent, type OrbState } from '../lib/orbStates';
import { ErrorReportPanel } from '../components/ErrorReportPanel';
import type { ErrorReportInput } from '../lib/errorReport';

/**
 * Howard voice mode — a holographic HUD around a reactive core.
 * Loop: listen (browser VAD) -> transcribe -> stream reply (OmniRoute cloud
 * combo, local model as backup) -> speak sentence by sentence -> listen.
 * Rings are SVG rotated by CSS (GPU, crisp at any DPI); the core is the v3
 * neural orb (WebGL, lib/neuralOrb.ts), with the classic canvas web as fallback.
 */

const REPO = 'github.com/NielHitesh001/Howard';
const CREATOR_HANDLE = 'NielHitesh001';

type Phase = 'idle' | 'listening' | 'thinking' | 'speaking';
type Look = 'orb' | 'humanoid';
type Line = {
  role: 'user' | 'howard' | 'system';
  text: string;
  meta?: string;
  ts?: number;
  sttMs?: number;
  ttftMs?: number;
  toolMs?: number;
  ttsMs?: number;
  durationMs?: number;
};

function fmtTime(ts?: number): string {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function fmtDur(ms?: number): string {
  if (ms == null) return '';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

const ACCENTS = {
  howard: { label: 'Stark cyan', c: '#5ec8ff' },
  arc: { label: 'Ice blue', c: '#8be9ff' },
  gold: { label: 'Stark bronze', c: '#d4a24c' },
  neon: { label: 'Cobalt', c: '#4d94ff' },
  emerald: { label: 'Telemetry green', c: '#4cc38a' },
  crimson: { label: 'Alert red', c: '#e5484d' },
} as const;
type Accent = keyof typeof ACCENTS;

const KOKORO_VOICES = [
  ['bm_george', 'George — British male'],
  ['bm_lewis', 'Lewis — British male'],
  ['bf_emma', 'Emma — British female'],
  ['bf_isabella', 'Isabella — British female'],
  ['am_adam', 'Adam — American male'],
  ['am_michael', 'Michael — American male'],
  ['af_heart', 'Heart — American female'],
  ['af_bella', 'Bella — American female'],
] as const;

/** "bm_george": the second letter says male or female. Android's own voice follows it. */
const isMaleVoice = (id: string) => id[1] === 'm';

export type Settings = {
  accent: Accent;
  ears: 'browser' | 'whisper'; // browser = Edge/Chrome cloud recognition, live + fast
  lang: 'en-IN' | 'en-GB' | 'en-US' | 'hi-IN' | 'pt-BR' | 'es-ES';
  engine: 'howard' | 'browser' | 'kokoro';
  browserVoice: string; // '' = best British voice available
  kokoroVoice: string;
  rate: number;
  model: 'howard-free' | 'qwen3.5:2b';
  localModel?: string;
  replyStyle: 'short' | 'detailed';
  callMe: string;
  creator: string; // used only on this PC, never sent to the cloud model
  autoListen: boolean; // start listening automatically without pressing Space
  wakeWord: boolean;
  sensitivity: number; // 1 (noisy room) .. 5 (quiet room)
  pauseMs: number; // ceiling silence for incomplete / trailing clauses
  pauseMsShort: number; // fast silence cutoff for complete utterances
  bargeIn: boolean; // talking while Howard speaks interrupts it
  ackTone: boolean; // <110ms optical chime on utterance finalization
  look: Look;
  orb: 'stark' | 'neural' | 'classic'; // stark = holographic construct (default), neural = WebGL dust, classic = filament web
};

const DEFAULTS: Settings = {
  accent: 'howard',
  ears: 'browser',
  lang: 'en-IN',
  engine: 'kokoro',
  browserVoice: '',
  kokoroVoice: 'bm_george',
  rate: 1.05,
  model: 'howard-free',
  localModel: 'qwen3.5:4b',
  replyStyle: 'short',
  callMe: 'sir',
  creator: '',
  autoListen: false,
  wakeWord: false,
  sensitivity: 3,
  pauseMs: 1600,
  pauseMsShort: DEFAULT_PAUSE_MS_SHORT,
  bargeIn: true,
  ackTone: true,
  look: 'orb',
  orb: 'stark',
};

const LOCAL_MODEL = 'qwen3.5:2b';
const MAX_UTTERANCE_MS = 20000;
const DRAFT_MS = 300; // this quiet: start writing the sentence down
const RING_S = MAX_UTTERANCE_MS / 1000 + 2;
const HISTORY_LIMIT = 12;
const FRESH_KEY = 'howard.freshFrom'; // history before this (unix s) isn't sent to the model
const NEW_CHAT = /^\W*(howard\W+)?(start (a )?)?(new|fresh) (conversation|chat)\W*$|^\W*(howard\W+)?forget (this|our) (conversation|chat)\W*$/i;
const FOLLOW_UP_MS = 30000; // wake word needed again after 30 s of quiet
// Saying just one of these while Howard talks stops it, with no reply.
const LEARN_VOICE = /\b(learn|train on|record|set up|remember) my voice\b/i;

/** A sentence being written down; `finished` once it reads like a whole one. */
type Draft = { resolved: boolean; finished: boolean; heard: Promise<{ said: string; owner: Verdict }> };

/** Ask the server whether samples [from, to) of the ring are the owner talking.
 * Raw 16-bit PCM, no encoding: the check takes ~0.3 s. Fails open. Short clips go
 * to the server too: it refuses them while a yes is pending. */
async function isOwnerVoice(ring: Ring, from: number, to: number): Promise<Verdict> {
  const n = Math.min(Math.max(0, Math.floor(to - from)), ring.buf.length);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const v = ring.buf[(Math.floor(from) + i) % ring.buf.length];
    pcm[i] = Math.max(-1, Math.min(1, v)) * 32767;
  }
  return checkOwnerPcm(pcm, ring.rate);
}

/** Linux's WebKitGTK window and Android's WebView have no speechSynthesis. */
const HAS_BROWSER_VOICE = typeof speechSynthesis !== 'undefined';

function loadSettings(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem('howard.settings') || '{}');
    // Howard -> Howard: move old saved settings onto Howard's colour and Kokoro natural voice once.
    if (saved.howard !== 2) {
      Object.assign(saved, { howard: 2, kokoroDefault: 1, engine: 'kokoro', accent: 'howard' });
    } else if (!saved.kokoroDefault && saved.engine === 'howard') {
      Object.assign(saved, { kokoroDefault: 1, engine: 'kokoro' });
      try {
        localStorage.setItem('howard.settings', JSON.stringify(saved));
      } catch {
        /* private mode */
      }
    }
    // Migrate legacy orb selection once onto the Stark holographic construct.
    if (!saved.starkCore) {
      saved.starkCore = 1;
      saved.orb = 'stark';
      if (!(saved.accent in ACCENTS)) saved.accent = 'howard';
      try {
        localStorage.setItem('howard.settings', JSON.stringify(saved));
      } catch {
        /* private mode */
      }
    }
    if (saved.orb !== 'stark' && saved.orb !== 'neural' && saved.orb !== 'classic') delete saved.orb;
    // Phone, once: everyone starts with the neural orb, then chooses their own default in Settings.
    if (!HAS_BROWSER_VOICE && saved.engine === 'browser') saved.engine = 'howard'; // it would be silent
    return { ...DEFAULTS, ...saved };
  } catch {
    return DEFAULTS;
  }
}

/** brief: for Gemma on the phone, which reads its rules slowly and has no PC setup to explain. */
function systemPrompt(s: Settings, brief = false): string {
  const length =
    s.replyStyle === 'short'
      ? 'Reply in one to three short spoken sentences.'
      : 'Reply thoroughly but conversationally, in short spoken sentences.';
  const language = replyLanguage(s.lang, brief);
  if (brief)
    return (
      'You are Howard, a calm, precise personal AI assistant speaking out loud. ' +
      'Asked who you are or who made you, say exactly: I am Howard, an Artificial Intelligence created by your creator. Never call yourself Gemma. ' +
      `${language} ${length} No markdown, lists or emoji. ` +
      (s.callMe ? `Call the user "${s.callMe}" sometimes. ` : '') +
      `It is ${new Date().toLocaleString()}.`
    );
  return (
    'Your name is Howard: a calm, confident, precise and highly capable personal AI assistant. You are speaking out loud. ' +
    'Never call yourself Nemotron, Qwen, Gemma or any model name, and never mention NVIDIA, Google or who trained you. ' +
    'If asked who you are or who made you, say exactly: I am Howard, an Artificial Intelligence created by your creator. ' +
    // Without this it gave that line to every question about OmniRoute, models or speed.
    'Questions about your setup are not that question: say plainly that you run on free cloud models through OmniRoute, ' +
    'and if asked for something you have no tool for (like testing model speeds), say so in one sentence. ' +
    'Speech-to-text can mishear; if a request looks garbled, briefly ask the user to repeat it. ' +
    `${language} ${length} Never use markdown, lists, code blocks or emoji. ` +
    (s.callMe ? `Address the user as "${s.callMe}" occasionally. ` : '') +
    `The current time is ${new Date().toLocaleString()}.`
  );
}

function cleanForSpeech(text: string, creator = ''): string {
  const by = creator ? `created by ${creator}` : 'created by my creator';
  return text
    .replace(/<think>[\s\S]*?(<\/think>|$)/g, '')
    // ponytail: Nemotron ignores persona prompts (verified against NVIDIA's API
    // directly), so rename it in the output. Swap models if this ever leaks.
    .replace(/\b(a |an )?(large )?language model (called |named )?Nemotron\b/gi, 'Howard')
    .replace(/\bNemotron\b/gi, 'Howard')
    .replace(/\b(a |an )?(large )?language model\b/gi, 'an Artificial Intelligence')
    .replace(/\b(trained|created|made|developed|built) by (the )?(researchers |team )?(from |at )?NVIDIA( researchers| team)?/gi, by)
    // Creator name is applied here, on this PC only; the cloud model never sees it.
    .replace(/\b(created |made |built )?by (your|my|the user's) creator\b/gi, by)
    .replace(/\bbuilt on Howard\b/gi, by)
    .replace(/[*_#`>~]/g, '')
    .replace(/\[(.*?)\]\(.*?\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Yields content deltas (and the serving model) from an OpenAI-style SSE stream. */
async function* streamTokens(url: string, body: object, signal: AbortSignal, headers: HeadersInit = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`${url} → ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6).trim();
      if (data === '[DONE]') return;
      try {
        const j = JSON.parse(data);
        if (j.error) throw new Error(j.error.message || 'stream error');
        const delta = j.choices?.[0]?.delta?.content;
        if (delta) yield { delta: delta as string };
      } catch (e) {
        if (e instanceof SyntaxError) continue;
        throw e;
      }
    }
  }
}

/** Howard's voice from the local server (streamed chunked RIFF WAV/PCM16). */
async function howardSpeechStream(
  text: string,
  opts: { voice?: string; rate?: number; signal?: AbortSignal } = {},
): Promise<Response> {
  const r = await fetch(hub() + '/v1/howard/speak', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      text: text.slice(0, 1500),
      voice: opts.voice || undefined,
      rate: opts.rate,
    }),
    signal: opts.signal,
  });
  if (!r.ok) throw new Error(`voice ${r.status}`);
  return r;
}

function syncVoiceSettings(s: Settings): void {
  if (typeof fetch !== 'function') return;
  void fetch(hub() + '/v1/howard/voice-settings', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      sensitivity: s.sensitivity,
      pause_ms: s.pauseMs,
      pause_ms_short: Math.min(s.pauseMs, s.pauseMsShort),
      barge_in: s.bargeIn,
      ack_tone: s.ackTone,
      rate: s.rate,
      voice: s.kokoroVoice,
      engine: s.engine,
    }),
  }).catch(() => undefined);
}

function pickBrowserVoice(name: string): SpeechSynthesisVoice | undefined {
  if (!HAS_BROWSER_VOICE) return undefined;
  const voices = speechSynthesis.getVoices();
  if (name) return voices.find((v) => v.name === name);
  // Edge ships natural neural voices; prefer a British male, then any en-GB.
  return (
    voices.find((v) => /Ryan.*Natural|Thomas.*Natural/i.test(v.name)) ||
    voices.find((v) => /en-GB/i.test(v.lang) && /Natural/i.test(v.name)) ||
    voices.find((v) => /George|Ryan/i.test(v.name)) ||
    voices.find((v) => /en-GB/i.test(v.lang)) ||
    voices.find((v) => /^en/i.test(v.lang))
  );
}

export function HowardPage() {
  const navigate = useNavigate();
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [showSettings, setShowSettings] = useState(false);
  // First run: the setup tour (step VOICE records the owner's voice). null = closed.
  const [tour, setTour] = useState<number | null>(() =>
    localStorage.getItem('howard.toured') ? null : 0,
  );
  const tourRef = useRef(tour);
  const voiceSetupSeen = useRef(-1); // -1: not polled yet
  // Vision mode: the webcam fills the screen and each question carries one frame.
  const [vision, setVision] = useState(false);
  // Pilot mode: Howard drives the Mac; the server owns it, so this only mirrors and switches it.
  const [pilot, setPilot] = useState('');
  const togglePilot = () =>
    fetch(`${hub()}/v1/howard/pilot?on=${!pilot}`, { method: 'POST', headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d) return;
        setPilot(d.on ? 'ready' : '');
        void announce(d.say);
      })
      .catch(() => undefined);
  const visionRef = useRef(false);
  visionRef.current = vision;
  const [visionFloat, setVisionFloat] = useState<'none' | 'pip' | 'page' | 'app'>('none');
  const visionMini = useRef<(() => void) | null>(null);
  useEffect(() => {
    // the desktop app floats its window small and on top while vision is minimized
    if (IN_APP)
      void fetch(`${hub()}/v1/howard/vision?on=${vision}&mini=${vision && visionFloat === 'app'}`, {
        method: 'POST',
        headers: authHeaders(),
      }).catch(() => undefined);
  }, [vision, visionFloat]);
  const visionSeen = useRef(-1);
  const pollRef = useRef<(() => void) | null>(null);
  tourRef.current = tour;
  const closeTour = useCallback(() => {
    localStorage.setItem('howard.toured', '1');
    setTour(null);
  }, []);
  type Action = { ts: number; channel: string; tool: string; args: string; result: string };
  const [actions, setActions] = useState<Action[] | null>(null);
  const openActions = useCallback(() => {
    setActions([]);
    fetch(hub() + '/v1/howard/actions?limit=150', { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : { actions: [] }))
      .then((d) => setActions(d.actions))
      .catch(() => setActions([]));
  }, []);

  type MemItem = { id: number; fact: string; ts: number };
  const [showMemory, setShowMemory] = useState(false);
  const [permMemory, setPermMemory] = useState<MemItem[]>([]);
  const [newFact, setNewFact] = useState('');
  const [memError, setMemError] = useState('');
  const loadMemory = useCallback(() => {
    fetch(hub() + '/v1/howard/memory', { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : { permanent: [] }))
      .then((d: { permanent?: MemItem[] }) => setPermMemory(d.permanent ?? []))
      .catch(() => setPermMemory([]));
  }, []);
  const openMemory = useCallback(() => {
    setMemError('');
    setShowMemory(true);
    loadMemory();
  }, [loadMemory]);
  const addMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    const fact = newFact.trim();
    if (!fact) return;
    setMemError('');
    try {
      const r = await fetch(hub() + '/v1/howard/memory', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ fact }),
      });
      const d = (await r.json().catch(() => ({}))) as { detail?: string };
      if (!r.ok) {
        setMemError(d.detail || 'Could not save memory.');
        return;
      }
      setNewFact('');
      loadMemory();
    } catch {
      setMemError('Could not reach Howard backend.');
    }
  };
  const deleteMemory = async (id: number) => {
    try {
      await fetch(hub() + `/v1/howard/memory/${id}`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      setPermMemory((items) => items.filter((m) => m.id !== id));
    } catch {
      setMemError('Could not delete memory.');
    }
  };
  const startNewChat = useCallback(() => {
    historyRef.current = [];
    replyRef.current = '';
    try {
      localStorage.setItem(FRESH_KEY, String(Date.now() / 1000));
    } catch {
      /* private mode */
    }
    setLog([]);
    setErrorReport(null);
  }, []);

  const [phase, setPhase] = useState<Phase>('idle');
  const [log, setLog] = useState<Line[]>([]);
  const [errorReport, setErrorReport] = useState<ErrorReportInput | null>(null);
  // Sponsorware: a supporter key opens new features a few weeks before everyone gets them.
  const [supporter, setSupporter] = useSupporter();
  const [supKey, setSupKey] = useState('');
  const [supError, setSupError] = useState('');
  const addKey = async (key: string): Promise<boolean> => {
    const lic = await checkKey(key);
    if (!lic) return (setSupError('That key is not valid, or it has run out.'), false);
    saveKey(key);
    setSupporter(lic);
    setSupKey('');
    return true;
  };
  useEffect(() => {
    void fetchHistory().then((past) => {
      setLog((l) => (l.length ? l : past.map((e) => ({ role: e.role, text: e.text, ts: e.ts ? e.ts * 1000 : undefined }))));
      const fresh = Number(localStorage.getItem(FRESH_KEY) || 0); // "new conversation"
      if (!historyRef.current.length)
        historyRef.current = past.filter((e) => e.ts > fresh).slice(-10).map((e) => ({ role: e.role === 'howard' ? 'assistant' : 'user', content: e.text }));
    });
  }, []);
  const [draft, setDraft] = useState('');
  // Tool menu in the chat bar: opened by its button, or by typing "/" followed by a filter.
  const [tools, setTools] = useState<{ name: string; description: string; group: string; on: boolean }[]>([]);
  const [toolMenu, setToolMenu] = useState(false);
  const toolsOpen = toolMenu || draft.startsWith('/');
  const toolFilter = draft.startsWith('/') ? draft.slice(1).trim().toLowerCase() : '';
  const shownTools = tools.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(toolFilter));
  const loadTools = useCallback(() => {
    fetch(hub() + '/v1/howard/tools', { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : []))
      .then((all: { name: string; description: string; group: string; on: boolean }[]) =>
        setTools(all.map((t) => ({ ...t, group: t.group.replace(/_tools$|_control$/, '').replace(/_/g, ' ') }))),
      )
      .catch(() => setTools([]));
  }, []);
  useEffect(() => {
    if (toolsOpen) loadTools();
  }, [toolsOpen, loadTools]);
  // The box shows what the server has: a refused or failed switch is read back.
  const switchTool = (name: string, on: boolean) => {
    setTools((all) => all.map((t) => (t.name === name ? { ...t, on } : t)));
    fetch(hub() + '/v1/howard/tools', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ name, on }),
    })
      .then((r) => {
        if (!r.ok) loadTools();
      })
      .catch(loadTools);
  };
  const pickTool = (name: string) => {
    setDraft(`${name.replace(/_/g, ' ')}: `);
    setToolMenu(false);
    document.getElementById('jv-input')?.focus();
  };
  // Owner lock: when on, only this window can change or restart Howard.
  const [locked, setLocked] = useState(() => !!localStorage.getItem('howard.owner'));
  // Kept on the PC, so it also applies to the desktop voice and Telegram. null: no PC to ask.
  const [adhd, setAdhd] = useState<boolean | null>(null);
  useEffect(() => {
    if (!showSettings) return;
    fetch(hub() + '/v1/howard/accessibility', { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setAdhd(d ? !!d.adhd : null))
      .catch(() => setAdhd(null));
  }, [showSettings]);
  const toggleAdhd = (on: boolean) => {
    setAdhd(on);
    fetch(hub() + '/v1/howard/accessibility', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ adhd: on }),
    })
      .then((r) => r.ok || setAdhd(!on))
      .catch(() => setAdhd(!on));
  };
  const toggleOwner = useCallback((on: boolean) => {
    if (on) {
      void fetch(hub() + '/v1/howard/owner', { method: 'POST', headers: authHeaders() })
        .then((r) => r.json())
        .then((d) => {
          if (d.key) localStorage.setItem('howard.owner', d.key);
          setLocked(true);
        })
        .catch(() => undefined);
    } else {
      void fetch(hub() + '/v1/howard/owner', { method: 'DELETE', headers: authHeaders() })
        .then(() => {
          localStorage.removeItem('howard.owner');
          setLocked(false);
        })
        .catch(() => undefined);
    }
  }, []);
  type Finding = { severity: string; title: string; target: string; detail: string };
  type Bounty = { active: string | null; recent?: boolean; in_scope?: string[]; counts?: Record<string, number>; findings?: Finding[] };
  const [bounty, setBounty] = useState<Bounty>({ active: null });

  // Active bug-bounty session + findings, refreshed often (they grow during recon).
  useEffect(() => {
    const load = () =>
      fetch(hub() + '/v1/howard/bugbounty', { headers: authHeaders() })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && setBounty(d))
        .catch(() => undefined);
    load();
    const id = setInterval(load, 15000);
    return () => clearInterval(id);
  }, []);

  // Live machine + brain stats for the System card; CPU history drives its sparkline.
  type Stats = {
    cpu: number; ram_used: number; ram_total: number; model: string; reply_ms: number; uptime_s: number;
    gpu?: { name: string; util: number; vram_used: number; vram_total: number };
    test?: { state: string; done: number; total: number; section: string; at: number; end?: number; took?: number;
      checks?: { name: string; ok: boolean; section: string }[] } | null;
    activity?: string;
    actions?: { ts: number; tool: string; args: string; result: string }[];
    health?: { score: number; at: number; items: { name: string; score: number; detail: string }[] } | null;
  };
  // Which brain answers (local, cloud or hybrid) and that each dependency is up. Who answers
  // depends on the first part — "local" is this PC, though a vision question still posts its
  // frame to the cloud when a vision key is set — so the mode is worth a permanent chip
  // rather than a log line; the rest is what turns "Howard isn't working" into the one thing
  // that has to be started, pulled or re-keyed.
  type BrainMode = { mode: 'local' | 'cloud' | 'hybrid' | 'none'; provider: string | null; local_model: string | null };
  type Health = BrainMode & {
    ok: boolean;
    local_models?: string[];
    omniroute: { status: string; models: number; text: string };
    ollama: { status: string; models: number; text: string };
    mic: { status: string; detail?: string };
  };
  const [brain, setBrain] = useState<Health | null>(null);
  const brainRef = useRef<Health | null>(null);
  const [localModelNotice, setLocalModelNotice] = useState('');
  const refreshBrainHealth = useCallback(() => {
    void fetch(hub() + '/v1/howard/health', { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: Health | null) => {
        if (d) {
          brainRef.current = d;
          setBrain(d);
        }
      })
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    refreshBrainHealth();
    const id = setInterval(refreshBrainHealth, 15000);
    return () => clearInterval(id);
  }, [refreshBrainHealth]);
  useEffect(() => {
    if (showSettings) refreshBrainHealth();
  }, [showSettings, refreshBrainHealth]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [cpuHist, setCpuHist] = useState<number[]>([]);
  // A gateway error means the server is gone, so the next poll waits longer and the HUD
  // says so once. Self-rescheduling instead of setInterval, because the interval itself is
  // what has to grow: hammering a dead port every 2.5 s is what made the console unreadable.
  const [dead, setDead] = useState<Refusal | null>(null);
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    let run: Refusal | null = null;
    const load = async () => {
      let status = 0;
      try {
        const r = await fetch(hub() + '/v1/howard/stats', { headers: authHeaders() });
        status = r.status;
        const d: Stats | null = r.ok ? await r.json() : null;
        if (alive && d) {
          setStats(d);
          setCpuHist((h) => [...h, d.cpu].slice(-40));
        }
      } catch {
        status = 0; // no socket at all: the built HUD shares the server's origin
      }
      if (!alive) return;
      run = afterReply(run, status);
      setDead(run);
      timer = window.setTimeout(load, 2500 + backoff(run));
    };
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);

  const [now, setNow] = useState(() => new Date());
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const phaseRef = useRef<Phase>('idle');
  const levelRef = useRef(0);
  // What the orb reacts to beyond the phase: effort and tools from the brain's
  // status frames, and one-off beats (performance.now() times).
  const orbRef = useRef({ effort: 'easy' as Effort, tools: 0, wakeAt: -Infinity, doneAt: -Infinity, errorAt: -Infinity, ackAt: -Infinity });
  const orbBeat = useCallback((beat: 'wakeAt' | 'doneAt' | 'errorAt' | 'ackAt') => {
    orbRef.current[beat] = performance.now();
  }, []);

  const ctxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const resumeRef = useRef<() => void>(() => {});
  const stopMicRef = useRef<() => void>(() => {});
  const micAnalyserRef = useRef<AnalyserNode | null>(null);
  const pcmRef = useRef<Ring | null>(null); // the last seconds of mic audio
  const outAnalyserRef = useRef<AnalyserNode | null>(null);
  const earsOnRef = useRef(false); // the local ears are waiting for a sentence
  const draftRef = useRef<Draft | null>(null); // the sentence so far, written down during the pause
  const draftsRef = useRef(oneAtATime()); // a dropped draft still runs to its end on the server
  const lastSttMsRef = useRef<number | undefined>(undefined);
  const vadRef = useRef(createVadState());

  const abortRef = useRef<AbortController | null>(null);
  const ttsQueueRef = useRef<{ cancel: () => void } | null>(null);
  const sourceRef = useRef<AudioBufferSourceNode | null>(null);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const bargeSpeechStartAtRef = useRef(0);
  const historyRef = useRef<Array<{ role: string; content: string }>>([]);
  const replyRef = useRef(''); // the reply so far, kept if a new question cuts it off
  const runIdRef = useRef(0);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recogRef = useRef<any>(null);
  const heardRef = useRef<(said: string) => void>(() => {});
  const awakeRef = useRef(0); // follow-ups skip the wake word until this time
  const spokenRef = useRef(''); // reply currently being spoken (echo filter)
  const spokeAtRef = useRef(0); // when Howard last finished speaking
  const saidRef = useRef<{ at: number; text: string }[]>([]); // everything said in the last 20 s
  /** Howard just finished (or was cut off): remember the words, like the desktop app does. */
  const markSpoke = () => {
    spokeAtRef.current = Date.now();
    saidRef.current = [...saidRef.current.filter((x) => Date.now() - x.at < 20000), { at: Date.now(), text: spokenRef.current }];
  };
  const netErrRef = useRef(0); // consecutive "network" errors from the recognizer
  const bargeRef = useRef<() => void>(() => {}); // stop speaking + listen (set below)
  const lastBargeAtRef = useRef(0);
  const [awakeUntil, setAwakeUntil] = useState(0);
  const [heardLive, setHeardLive] = useState('');

  const update = (patch: Partial<Settings>) =>
    setSettings((s) => {
      const next = { ...s, ...patch };
      try {
        localStorage.setItem('howard.settings', JSON.stringify(next));
      } catch {
        /* private mode: settings just don't persist */
      }
      if (
        'sensitivity' in patch ||
        'pauseMs' in patch ||
        'pauseMsShort' in patch ||
        'bargeIn' in patch ||
        'ackTone' in patch ||
        'rate' in patch ||
        'kokoroVoice' in patch ||
        'engine' in patch
      ) {
        syncVoiceSettings(next);
      }
      return next;
    });

  useEffect(() => {
    let hadLocalPauseShort = false;
    try {
      const saved = JSON.parse(localStorage.getItem('howard.settings') || '{}');
      hadLocalPauseShort = typeof saved.pauseMsShort === 'number';
    } catch {
      /* ignore */
    }
    if (hadLocalPauseShort || typeof fetch !== 'function') {
      syncVoiceSettings(settingsRef.current);
      return;
    }
    void fetch(hub() + '/v1/howard/voice-settings', { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { pause_ms_short?: number } | null) => {
        if (d && typeof d.pause_ms_short === 'number' && d.pause_ms_short !== settingsRef.current.pauseMsShort) {
          setSettings((s) => {
            const next = { ...s, pauseMsShort: d.pause_ms_short! };
            settingsRef.current = next;
            return next;
          });
        } else {
          syncVoiceSettings(settingsRef.current);
        }
      })
      .catch(() => syncVoiceSettings(settingsRef.current));
  }, []);

  const activeLocalTag = brain?.local_model || settings.localModel || 'qwen3.5:4b';
  const installedLocalModels = Array.from(
    new Set([
      ...(brain?.local_models?.length ? brain.local_models : []),
      ...(brain?.local_model ? [brain.local_model] : []),
      activeLocalTag,
    ]),
  );

  const selectLocalModel = async (tag: string) => {
    setLocalModelNotice('');
    update({ localModel: tag });
    try {
      const r = await fetch(hub() + '/v1/howard/local-models', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ model: tag }),
      });
      const data = (await r.json().catch(() => ({}))) as {
        active?: string;
        installed?: string[];
        detail?: string;
      };
      if (!r.ok) {
        setLocalModelNotice(data.detail || `Failed to switch to ${tag}`);
        refreshBrainHealth();
        return;
      }
      const nextActive = data.active || tag;
      const nextInstalled = data.installed || installedLocalModels;
      setBrain((b) => {
        const updated = b
          ? { ...b, local_model: nextActive, local_models: nextInstalled }
          : b;
        brainRef.current = updated;
        return updated;
      });
      setStats((st) => (st ? { ...st, model: nextActive } : st));
      setLocalModelNotice(`Active: ${nextActive}`);
      window.setTimeout(() => setLocalModelNotice(''), 4000);
    } catch {
      setLocalModelNotice('Could not reach backend to switch local model.');
      refreshBrainHealth();
    }
  };

  // Howard's look (orb or humanoid) is saved on the server, so a voice command, this panel and the
  // Settings page agree. It is kept apart from the orb settings: switching must not restart the mic loop.
  const [look, setLookState] = useState<Look>('orb');
  const [orbRun, setOrbRun] = useState(0); // counts new starts after the graphics were lost
  const headKept = useRef(false);
  headKept.current = look === 'humanoid' || headKept.current;
  const shown = look;
  const lookRef = useRef<Look>('orb');
  lookRef.current = shown;
  const setLook = (v: Look) => {
    setLookState(v);
    fetch(`${hub()}/v1/howard/sentinel?on=${v === 'humanoid'}`, { method: 'POST', headers: authHeaders() }).catch(() => undefined);
  };

  // The humanoid follows this window's voice, or the desktop app's wake-word voice when this window is idle.
  // It runs from the other local host name, so the browser gives it its own process: its heavy start-up
  // and rendering never stall this window.
  const humanoidRef = useRef<HTMLIFrameElement>(null);
  const humanoidOrigin = `${location.protocol}//${location.hostname === 'localhost' ? '127.0.0.1' : 'localhost'}:${location.port}`;
  useEffect(() => {
    if (look !== 'humanoid') return;
    const DESKTOP: Record<string, string> = { hearing: 'listening', follow: 'listening', thinking: 'thinking', speaking: 'speaking' };
    let desktop = 'idle';
    let sent = '';
    const push = (force = false) => {
      const p = phaseRef.current;
      const state = p !== 'idle' ? p : desktop;
      if (state !== sent || force) {
        sent = state;
        humanoidRef.current?.contentWindow?.postMessage({ state }, '*'); // sandboxed: no origin to name; it only carries a state
      }
    };
    const fast = setInterval(push, 150);
    const slow = setInterval(() => {
      fetch(hub() + '/v1/howard/presence', { headers: authHeaders() })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { desktop = DESKTOP[d?.state] ?? 'idle'; push(true); })
        .catch(() => undefined);
    }, 700);
    return () => { clearInterval(fast); clearInterval(slow); };
  }, [look, humanoidOrigin]);
  // Which side panels are folded away, remembered between visits.
  const [folded, setFolded] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem('howard.folded') || '{}'); } catch { return {}; }
  });
  const fold = (k: string) => setFolded((f) => {
    const next = { ...f, [k]: !f[k] };
    try { localStorage.setItem('howard.folded', JSON.stringify(next)); } catch { /* not saved */ }
    return next;
  });

  const go = useCallback((p: Phase) => {
    phaseRef.current = p;
    setPhase(p);
  }, []);

  const say = useCallback(
    (line: Line) => setLog((l) => [...l.slice(-60), { ...line, ts: line.ts ?? Date.now() }]),
    [],
  );

  // ---------------------------------------------------------------- recording
  /** The local ears (Whisper): the loop below watches the mic level for a sentence. */
  const startEars = useCallback(() => {
    if (!streamRef.current) return;
    earsOnRef.current = true;
    draftRef.current = null;
    Object.assign(vadRef.current, { speech: false, aboveSince: 0, belowSince: 0 });
  }, []);

  /** Both kinds of ears off. */
  const stopEars = useCallback(() => {
    recogRef.current?.abort();
    recogRef.current = null;
    earsOnRef.current = false;
    draftRef.current = null;
  }, []);

  /** Write down what was said since the sentence began, and check whose voice it is. */
  const transcribe = useCallback((): Draft | null => {
    const ring = pcmRef.current;
    if (!ring) return null;
    const { speechFrom } = vadRef.current;
    const clip = ringSlice(ring, speechFrom);
    const lang = sttLanguage(settingsRef.current.lang, onlyEnglish());
    const sttT0 = performance.now();
    const draft: Draft = {
      resolved: false,
      finished: false,
      // Only the owner's voice gets answered here too (a no-op until a voice is learned).
      heard: Promise.all([
        draftsRef.current.run(() =>
          transcribeAudio(toWav16k(clip, ring.rate), 'utterance.wav', lang).then((res) => {
            lastSttMsRef.current = Math.round(performance.now() - sttT0);
            return res;
          }),
        ),
        isOwnerVoice(ring, speechFrom, ring.pos),
      ]).then(([{ text }, owner]) => {
        draft.resolved = true;
        const clean = (text || '').trim();
        draft.finished = soundsFinished(clean) || (Boolean(clean) && !likelyIncomplete(clean));
        return { said: clean, owner };
      }),
    };
    draft.heard.catch(() => undefined); // reported by finishUtterance, if it is used at all
    return draft;
  }, []);

  /**
   * True when *heard* is most likely Howard's own voice coming back through
   * the mic: it overlaps the reply being spoken (or just spoken).
   * ponytail: word-overlap heuristic; headphones avoid echo entirely.
   */
  const isEcho = useCallback((heard: string): boolean => {
    const recent = phaseRef.current === 'speaking' || phaseRef.current === 'thinking' || Date.now() - spokeAtRef.current < 1500;
    if (!recent) {
      // Later on, only a clear repeat of what Howard said in the last 20 s is echo.
      return isPastEcho(heard, saidRef.current.filter((x) => Date.now() - x.at < 20000).map((x) => x.text));
    }
    // After Howard stops naturally (not immediately after a barge-in cut), a short
    // answer like "send"/"cancel" is the user, even though the draft read-back contains those words.
    const justBarged = Date.now() - lastBargeAtRef.current < 1200;
    if (
      phaseRef.current === 'listening' &&
      (!justBarged || /^\s*(cancel|no|nope|nahi|stop)\b/i.test(heard)) &&
      /^\s*(send|yes|yeah|ok|cancel|no|nope|haan|nahi|stop)\b/i.test(heard)
    )
      return false;
    const reply: string[] = spokenRef.current.toLowerCase().match(/[a-z0-9']+/g) ?? [];
    const all: string[] = heard.toLowerCase().match(/[a-z0-9']+/g) ?? [];
    // Ignore little words ("the", "to", "it") that match any reply.
    const words = all.filter((w) => w.length > 3);
    if (!words.length) return all.length > 0 && all.every((w) => reply.includes(w));
    if (!reply.length) return false;
    // Loose match: recognizers mishear our own voice ("Draft saved" -> "Draft
    // safe"), so a word counts if a reply word shares its first 4 letters.
    const inReply = (w: string) => reply.some((r) => r === w || (w.length >= 4 && r.startsWith(w.slice(0, 4))));
    return words.filter(inReply).length / words.length >= 0.5;
  }, []);

  /**
   * Cut Howard's own words out of what was heard, keeping the user's. isEcho
   * judges the whole utterance, so when you talk over the tail of a reply the
   * mix ("…I said bug bounty. Could you please repeat the request…") slips
   * through. Any run of 3+ words that also runs in the reply is echo.
   */
  const stripEcho = useCallback((heard: string): string => {
    const recent = phaseRef.current === 'speaking' || phaseRef.current === 'thinking' || Date.now() - spokeAtRef.current < 4000;
    if (!recent) return heard;
    const norm = (w: string) => w.toLowerCase().replace(/[^a-z0-9']/g, '');
    const reply = (spokenRef.current.match(/\S+/g) ?? []).map(norm).filter(Boolean);
    const toks = heard.match(/\S+/g) ?? [];
    const words = toks.map(norm);
    const same = (a: string, b: string) => a === b || (a.length >= 4 && b.startsWith(a.slice(0, 4)));
    const cut = new Array(toks.length).fill(false);
    for (let i = 0; i < toks.length; i++) {
      for (let j = 0; j < reply.length; j++) {
        let k = 0;
        while (i + k < toks.length && j + k < reply.length && same(words[i + k], reply[j + k])) k++;
        if (k >= 3) for (let n = i; n < i + k; n++) cut[n] = true;
      }
    }
    return toks.filter((_, n) => !cut[n]).join(' ');
  }, []);

  /**
   * Always-on browser speech recognition (Edge: Azure, Chrome: Google): one
   * continuous session for as long as the mic is on, also while Howard talks.
   * Words accumulate until you pause for `pauseMs`, so a short breath mid-
   * sentence doesn't cut you off. Returns false when unsupported (→ Whisper).
   */
  const startRecognition = useCallback((): boolean => {
    if (recogRef.current) return true; // already listening
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any;
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SR) return false;
    const r = new SR();
    r.lang = settingsRef.current.lang;
    r.interimResults = true;
    r.continuous = true;
    let final = '';
    let interim = '';
    let failed = false;
    let retryMs = 0;
    let timer: number | undefined;
    let lastWaitMs = settingsRef.current.pauseMsShort;
    let uttFrom = -1; // where this sentence starts in the mic ring buffer
    let uttStartedWhileSpeaking = false;
    const commit = () => {
      timer = undefined;
      const rawSaid = `${final} ${interim}`.replace(/\s+/g, ' ').trim();
      const said = stripEcho(rawSaid);
      const startedDuringSpeech = uttStartedWhileSpeaking;
      final = '';
      interim = '';
      uttStartedWhileSpeaking = false;
      setHeardLive('');
      const ring = pcmRef.current;
      const from = uttFrom;
      uttFrom = -1;
      if (!said || isEcho(said)) return;
      if (
        isUnsafeBargeAffirmative({
          rawHeard: rawSaid,
          strippedHeard: said,
          startedWhileSpeaking: startedDuringSpeech,
          msSinceBarge: Date.now() - lastBargeAtRef.current,
          spokenPrompt: spokenRef.current,
        })
      ) {
        setLog((l) => [
          ...l,
          { role: 'system', text: `Ignored ambiguous “${said}” during barge-in; say it again clearly to confirm.` },
        ]);
        return;
      }
      // Short phrases ("yes", "send", "Howard") are checked too; only stop words
      // skip the check (stopping is harmless). Clips the server can't judge
      // (voice_id.MIN_SECONDS) pass there, except while a yes is pending.
      if (STOP_WORDS.test(said)) return heardRef.current(said);
      const clipEnd = ring
        ? Math.max(from, ring.pos - ring.rate * Math.max(0, lastWaitMs / 1000 - 0.3))
        : 0;
      if (
        ring &&
        from >= 0 &&
        !passesBrowserSensitivity(
          ringSlice(ring, from, clipEnd),
          ring.rate,
          vadRef.current.floor,
          settingsRef.current.sensitivity,
        )
      ) {
        setLog((l) => [...l, { role: 'system', text: `Ignored “${said}” (below mic sensitivity).` }]);
        return;
      }
      // Instant perceptual feedback (<10ms) the moment STT finalizes an utterance,
      // before Voice ID or /v1/howard/reply/stream resolves (Task 6).
      const wasActive = phaseRef.current === 'thinking' || phaseRef.current === 'speaking';
      if (!wasActive) {
        go('thinking');
        orbBeat('ackAt');
        orbBeat('wakeAt');
        if (settingsRef.current.ackTone) playAckEarcon(ctxRef.current);
      }
      // Only the owner's voice gets answered (a no-op until a voice is learned).
      // No mic audio for this sentence still asks the server (#81).
      const check =
        ring && from >= 0
          ? isOwnerVoice(ring, from, clipEnd)
          : checkNoAudio();
      void check.then((v) => {
        if (v.owner) {
          if (!wasActive) phaseRef.current = 'listening'; // let handleHeard know it wasn't mid-reply
          heardRef.current(said);
        } else {
          setLog((l) => [...l, { role: 'system', text: ignoredNote(said, v) }]);
          if (!wasActive) resumeRef.current();
        }
      });
    };
    r.onspeechstart = () => {
      if (phaseRef.current !== 'speaking' || !settingsRef.current.bargeIn) return;
      const micA = micAnalyserRef.current;
      const outA = outAnalyserRef.current;
      if (!micA) {
        bargeRef.current();
        return;
      }
      const sampleRms = (a: AnalyserNode | null) => {
        if (!a) return 0;
        const b = new Float32Array(a.fftSize);
        a.getFloatTimeDomainData(b);
        let sum = 0;
        for (let i = 0; i < b.length; i++) sum += b[i] * b[i];
        return Math.sqrt(sum / b.length);
      };
      const micRms = sampleRms(micA);
      const outRms = sourceRef.current ? sampleRms(outA) : 0;
      if (outRms < 0.008 || micRms > Math.max(0.03, outRms * 0.85)) {
        bargeRef.current();
      }
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    r.onresult = (e: any) => {
      const ring = pcmRef.current;
      // results arrive ~1 s after you start talking: start the clip that much earlier
      if (uttFrom < 0) {
        if (ring) uttFrom = Math.max(0, ring.pos - ring.rate);
        uttStartedWhileSpeaking = phaseRef.current === 'speaking';
      }
      interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) final += ` ${t}`;
        else interim += t;
      }
      const live = `${final} ${interim}`.replace(/\s+/g, ' ').trim();
      if (isEcho(live)) {
        final = '';
        interim = '';
        uttFrom = -1;
        uttStartedWhileSpeaking = false;
        return;
      }
      netErrRef.current = 0;
      setHeardLive(live);
      // Barge-in: stop words cut it off while thinking or speaking; talking
      // over it only counts while it is actually speaking. During "thinking"
      // a late result of the user's own question must not abort the reply.
      const p = phaseRef.current;
      if (shouldBargeIn(p, live, spokenRef.current, settingsRef.current.bargeIn)) {
        bargeRef.current();
        // A pure stop word ("stop", "wait") has finished its job once it silences Howard:
        // reset the buffer immediately so words spoken 300ms later aren't glued onto "stop ...".
        if (STOP_WORDS.test(live)) {
          window.clearTimeout(timer);
          timer = undefined;
          final = '';
          interim = '';
          uttFrom = -1;
          uttStartedWhileSpeaking = false;
          setHeardLive('');
          return;
        }
      }
      const lastIsFinal = !!e.results[e.results.length - 1]?.isFinal;
      const waitMs = browserCutoffMs(
        settingsRef.current.pauseMs,
        live,
        lastIsFinal,
        settingsRef.current.pauseMsShort,
      );
      lastWaitMs = waitMs;
      window.clearTimeout(timer);
      timer = window.setTimeout(commit, waitMs);
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    r.onerror = (e: any) => {
      console.warn('[howard] speech recognition error:', e.error, e.message);
      if (!['no-speech', 'aborted'].includes(e.error)) {
        setLog((l) => [...l, { role: 'system', text: `Speech recognition: ${e.error}${e.message ? ` (${e.message})` : ''}` }]);
      }
      if (e.error === 'network' && ++netErrRef.current < 3) {
        retryMs = 1000; // internet blip: retry the browser recognizer first
        return;
      }
      if (['not-allowed', 'service-not-allowed', 'network', 'language-not-supported'].includes(e.error)) {
        failed = true;
        setLog((l) => [...l, { role: 'system', text: `Browser speech recognition unavailable (${e.error}); using local Whisper.` }]);
        setSettings((s) => ({ ...s, ears: 'whisper' }));
        settingsRef.current = { ...settingsRef.current, ears: 'whisper' };
      }
    };
    r.onend = () => {
      if (recogRef.current === r) recogRef.current = null;
      if (!streamRef.current) {
        window.clearTimeout(timer);
        setHeardLive('');
        return;
      }
      if (failed) {
        if (phaseRef.current === 'listening') startEars();
        return;
      }
      // Browsers end even "continuous" sessions now and then: restart right
      // away. Words already heard stay pending; the pause timer still fires.
      window.setTimeout(() => startRecognitionRef.current(), retryMs);
      retryMs = 0;
    };
    r.onstart = () => console.info('[howard] speech recognition listening', r.lang);
    try {
      r.start();
    } catch (e) {
      console.warn('[howard] speech recognition failed to start:', e);
      return false;
    }
    recogRef.current = r;
    return true;
  }, [isEcho, stripEcho, startEars]);
  const startRecognitionRef = useRef(startRecognition);
  startRecognitionRef.current = startRecognition;

  /** Back to listening if the mic is live, else standby. */
  const resume = useCallback(() => {
    if (!streamRef.current) return go('idle');
    go('listening');
    if (settingsRef.current.ears === 'whisper' || !startRecognition()) startEars();
  }, [go, startRecognition, startEars]);
  resumeRef.current = resume;

  // ----------------------------------------------------------------- speaking
  const ensureAudioOut = useCallback(() => {
    const ctx = ctxRef.current ?? new AudioContext();
    ctxRef.current = ctx;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    if (!outAnalyserRef.current) {
      const out = ctx.createAnalyser();
      out.fftSize = 1024;
      out.connect(ctx.destination);
      outAnalyserRef.current = out;
    }
    return ctx;
  }, []);

  const playKokoro = useCallback(async (blob: Blob, runId: number) => {
    const ctx = ensureAudioOut();
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    if (runId !== runIdRef.current) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(outAnalyserRef.current!);
    sourceRef.current = src;
    activeSourcesRef.current.add(src);
    try {
      await playOut(ctx, src);
    } finally {
      activeSourcesRef.current.delete(src);
      if (sourceRef.current === src) sourceRef.current = null;
    }
  }, [ensureAudioOut]);

  const playStreamedClip = useCallback(async (clip: StreamedAudioClip, runId: number) => {
    await clip.firstAudioReady;
    if (runId !== runIdRef.current) return;
    if (clip.fallbackBlob) {
      await playKokoro(clip.fallbackBlob, runId);
      return;
    }
    const ctx = ensureAudioOut();
    let nextStart = 0;
    let lastEndPromise: Promise<void> | null = null;
    for (;;) {
      const samples = await clip.readChunk();
      if (!samples || runId !== runIdRef.current) break;
      const buf = ctx.createBuffer(1, samples.length, clip.sampleRate);
      buf.getChannelData(0).set(samples);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(outAnalyserRef.current!);
      sourceRef.current = src;
      activeSourcesRef.current.add(src);
      const startAt = Math.max(ctx.currentTime + 0.008, nextStart);
      nextStart = startAt + buf.duration;
      lastEndPromise = new Promise<void>((resolve) => {
        const timeoutMs = Math.max(400, Math.ceil((nextStart - ctx.currentTime) * 1000) + 1500);
        const guard = window.setTimeout(() => {
          activeSourcesRef.current.delete(src);
          if (sourceRef.current === src) sourceRef.current = null;
          resolve();
        }, timeoutMs);
        src.onended = () => {
          window.clearTimeout(guard);
          activeSourcesRef.current.delete(src);
          if (sourceRef.current === src) sourceRef.current = null;
          resolve();
        };
        try {
          src.start(startAt);
        } catch {
          window.clearTimeout(guard);
          activeSourcesRef.current.delete(src);
          resolve();
        }
      });
    }
    if (lastEndPromise && runId === runIdRef.current) {
      await lastEndPromise;
    }
  }, [ensureAudioOut, playKokoro]);

  const playBrowser = useCallback(
    (text: string, runId: number) =>
      new Promise<void>((resolve) => {
        if (runId !== runIdRef.current) return resolve();
        const s = settingsRef.current;
        // Hindi needs a Hindi voice: an English one mangles it
        const hindi = isHindi(text);
        if (!HAS_BROWSER_VOICE) return resolve(); // the reply is still on screen
        const u = new SpeechSynthesisUtterance(text);
        const v = hindi ? speechSynthesis.getVoices().find((x) => x.lang === 'hi-IN') : pickBrowserVoice(s.browserVoice);
        if (v) u.voice = v;
        if (hindi) u.lang = 'hi-IN';
        u.rate = s.rate;
        u.onend = u.onerror = () => resolve();
        speechSynthesis.speak(u);
      }),
    [],
  );

  const interrupt = useCallback(() => {
    runIdRef.current++;
    orbRef.current.tools = 0;
    orbRef.current.effort = 'easy';
    markSpoke(); // keep filtering echo of the cut-off reply
    ttsQueueRef.current?.cancel();
    ttsQueueRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    // Drop the empty "thinking" reply line if it never got any text (e.g. stopped
    // while thinking): otherwise its "···" placeholder stays in the transcript.
    setLog((l) =>
      l.length && l[l.length - 1].role === 'howard' && !l[l.length - 1].text ? l.slice(0, -1) : l,
    );
    if (HAS_BROWSER_VOICE) speechSynthesis.cancel();
    for (const src of activeSourcesRef.current) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        /* already stopped */
      }
    }
    activeSourcesRef.current.clear();
    try {
      sourceRef.current?.stop();
    } catch {
      /* already stopped */
    }
    sourceRef.current = null;
  }, []);

  // ------------------------------------------------------------- conversation
  const respond = useCallback(
    async (text: string, spoken = false) => {
      const runId = ++runIdRef.current;
      const abort = new AbortController();
      abortRef.current = abort;
      const s = settingsRef.current;
      const sttMs = spoken ? lastSttMsRef.current : undefined;
      lastSttMsRef.current = undefined;
      let toolStartAt = 0;
      let toolMs = 0;
      let firstTtsMs: number | undefined;
      let firstTtsClaimed = false;
      orbRef.current.effort = 'easy';
      orbRef.current.tools = 0;
      // A new question retires the last error: whatever it was about is over, and a
      // panel that outlives its failure reads as a current one (the X still works).
      setErrorReport(null);
      go('thinking');
      say({ role: 'user', text });
      if (LEARN_VOICE.test(text)) setTour(VOICE);

      if (NEW_CHAT.test(text)) {
        historyRef.current = [];
        replyRef.current = '';
        localStorage.setItem(FRESH_KEY, String(Date.now() / 1000));
        say({ role: 'howard', text: 'Fresh start.' });
        abortRef.current = null;
        return resume();
      }
      // The last reply was cut off by this question: keep what it said, so the model
      // knows that turn happened (otherwise it redoes old requests).
      const h = historyRef.current;
      if (h.length && h[h.length - 1].role === 'user')
        h.push({ role: 'assistant', content: `${replyRef.current.trimEnd()}…` });
      replyRef.current = '';
      historyRef.current.push({ role: 'user', content: text });
      // A worked example pins the persona harder than the system prompt alone:
      // Nemotron otherwise falls back to "I'm a model trained by NVIDIA".
      const persona = [
        { role: 'user', content: 'Who are you, and are you Nemotron or made by NVIDIA?' },
        { role: 'assistant', content: `I am Howard, ${s.callMe || 'sir'}, an Artificial Intelligence created by your creator.` },
      ];
      const language = replyIn(text, s.lang);
      const messages = [{ role: 'system', content: systemPrompt(s) + language }, ...persona, ...historyRef.current.slice(-HISTORY_LIMIT)];

      // Sentences are voiced as soon as they complete, in order, so speech
      // starts long before the whole reply has been generated, and each sentence
      // itself streams audio chunks so playback starts on chunk 0.
      const engine = s.engine;
      let firstSentenceReady = false;
      const ttsQueue = createOrderedAudioQueue<StreamedAudioClip>({
        isCancelled: () => runId !== runIdRef.current || abort.signal.aborted,
        synthesize: async (clean, idx) => {
          if (engine === 'browser') return null;
          const isFirstTts = idx === 0 && !firstTtsClaimed;
          if (isFirstTts) firstTtsClaimed = true;
          const ttsT0 = isFirstTts ? performance.now() : 0;
          const res = await (engine === 'kokoro'
            ? synthesizeSpeechStream(clean, { voiceId: s.kokoroVoice, speed: s.rate, signal: abort.signal })
            : howardSpeechStream(clean, { voice: s.kokoroVoice, rate: s.rate, signal: abort.signal })
          ).catch(() => null);
          if (!res) return null;
          const clip = consumeWavStream(res);
          void clip.firstAudioReady.then(() => {
            if (isFirstTts && firstTtsMs === undefined && runId === runIdRef.current && !abort.signal.aborted) {
              firstTtsMs = Math.round(performance.now() - ttsT0);
              setLog((l) => {
                const last = l[l.length - 1];
                if (!last || last.role !== 'howard') return l;
                return [...l.slice(0, -1), { ...last, ttsMs: firstTtsMs }];
              });
            }
          });
          await clip.firstAudioReady;
          return clip;
        },
        afterSynthReady: async (clip) => {
          if (clip) await clip.streamDone;
        },
        play: async (clip, clean) => {
          if (runId !== runIdRef.current || abort.signal.aborted) return;
          if (phaseRef.current !== 'speaking') go('speaking');
          if (engine !== 'browser' && clip) await playStreamedClip(clip, runId);
          else await playBrowser(clean, runId);
        },
      });
      ttsQueueRef.current = ttsQueue;
      const speak = (sentence: string) => {
        const clean = cleanForSpeech(sentence, s.creator);
        if (!/[a-z0-9\u0900-\u097f]/i.test(clean)) return; // Hindi-only sentences are speech too
        firstSentenceReady = true;
        ttsQueue.enqueue(clean);
      };

      const image = (visionRef.current && visionFrame.grab()) || null; // what the camera sees now
      const activeLocalModel = brainRef.current?.local_model || LOCAL_MODEL;
      const body = { model: s.model, messages, temperature: 0.6, max_tokens: s.replyStyle === 'short' ? 300 : 900 };
      const routes: Array<[string, object, HeadersInit]> =
        s.model === LOCAL_MODEL
          ? [['/v1/chat/completions', { ...body, model: activeLocalModel }, authHeaders()]]
          : [
              // reasoning_effort none: Nemotron otherwise "thinks" silently first
              // (~1.7s vs 0.6s to first word); every combo model accepts it.
              ['/omni/v1/chat/completions', { ...body, model: import.meta.env.VITE_HOWARD_CLOUD_MODEL || 'howard-free', reasoning_effort: 'none' }, {}],
              // ponytail: local fallback only if the cloud fails before the first token.
              ['/v1/chat/completions', { ...body, model: activeLocalModel }, authHeaders()],
            ];

      let full = '';
      let pending = '';
      const turnStart = performance.now();
      let firstTokenMs: number | undefined;
      say({ role: 'howard', text: '', ts: Date.now() });
      // Show and voice text as it arrives, one finished sentence at a time.
      const feed = (delta: string) => {
        if (firstTokenMs === undefined && delta.trim()) firstTokenMs = Math.round(performance.now() - turnStart);
        full += delta;
        pending += delta;
        const shown = cleanForSpeech(full, s.creator);
        spokenRef.current = shown;
        replyRef.current = cleanForSpeech(full);
        setLog((l) => [...l.slice(0, -1), { ...l[l.length - 1], role: 'howard', text: shown, ttftMs: firstTokenMs }]);
        const drained = drainCompleteSentences(pending);
        for (const sent of drained.sentences) speak(sent);
        pending = drained.rest;
        const clause = !firstSentenceReady ? firstClause(pending) : ''; // nothing said yet
        if (clause) {
          speak(clause);
          pending = pending.slice(clause.length);
        }
      };
      // The brain adds live data, Gmail, PC control, memory and reminders,
      // streamed so speech starts on the first sentence. If it fails before
      // answering, we fall back to plain streaming chat below.
      // emptyResponse: the brain finished without a word and without an error. That
      // means it heard Howard's own voice and dropped it on purpose: no fallbacks.
      let emptyResponse = false;
      let brainReportedError = false;
      let lastError = '';
      try {
        const r = await fetch(hub() + '/v1/howard/reply/stream', {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          // events: status frames (effort, tool use) for the orb, mixed into the text
          body: JSON.stringify({
            conversation_id: 'voice',
            spoken, // heard, not typed: answering a pending action needs a voice match
            messages,
            events: true,
            local_only: s.model === LOCAL_MODEL,
            image: image || undefined,
          }),
          signal: abort.signal,
        });
        if (!r.ok || !r.body) throw new Error(`brain ${r.status}`);
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let partial = '';
        const onEvent = (ev: OrbEvent) => {
          if (runId !== runIdRef.current) return;
          const o = orbRef.current;
          if (ev.type === 'effort') o.effort = ev.level;
          else if (ev.type === 'tool') {
            o.tools = Math.max(0, o.tools + (ev.phase === 'start' ? 1 : -1));
            if (ev.phase === 'start' && !toolStartAt) toolStartAt = performance.now();
            else if (ev.phase === 'end' && toolStartAt) {
              toolMs += Math.round(performance.now() - toolStartAt);
              toolStartAt = 0;
            }
            // Howard is about to drive the PC: shrink the camera to a floating window.
            if (ev.phase === 'start' && visionRef.current && /^(browser_|desktop_|open_app|open_website)/.test(ev.name))
              visionMini.current?.();
          }
          else if (ev.type === 'error') {
            brainReportedError = true;
            orbBeat('errorAt');
            const detail: BrainErrorDetail | undefined = ev.detail;
            setErrorReport({
              message: detail?.message || 'Sorry, something went wrong there.',
              cause: detail?.cause,
              steps: detail?.steps,
              provider: detail?.provider,
              model: detail?.model || s.model,
              backend: 'howard brain (/v1/howard/reply/stream)',
              error: detail?.error,
            });
            // The wiring goes in the report's Diagnostics section, so a maintainer
            // sees provider/model/URLs without asking for them. Late by a moment:
            // it fills the panel that is already on screen.
            void fetchHowardDiagnostics().then((diagnostics) => {
              if (!diagnostics || runId !== runIdRef.current) return;
              setErrorReport((prev) => (prev ? { ...prev, diagnostics } : prev));
            });
          }
        };
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const { text: chunk, events, rest } = splitStatusFrames(partial + dec.decode(value, { stream: true }));
          partial = rest;
          events.forEach(onEvent);
          if (chunk) feed(chunk);
        }
        emptyResponse = !full && !brainReportedError;
      } catch {
        if (runId !== runIdRef.current) return;
      } finally {
        orbRef.current.tools = 0;
        pollRef.current?.(); // "vision mode" and similar commands show at once
      }
      for (const [url, req, headers] of full || emptyResponse ? [] : routes) {
        try {
          for await (const { delta } of streamTokens(url, req, abort.signal, headers)) feed(delta);
          break;
        } catch (e) {
          if (runId !== runIdRef.current) return;
          if (full) break; // never splice a reply from two models
          lastError = (e as Error).message;
          // Insert the notice above the (still empty) reply line that deltas fill.
          const note: Line = { role: 'system', text: `Cloud unavailable, using local model (${(e as Error).message}).` };
          setLog((l) => [...l.slice(0, -1), note, l[l.length - 1]]);
        }
      }
      if (!full && runId === runIdRef.current) {
        historyRef.current.pop();
        if (emptyResponse) {
          // The server heard Howard's own voice (from this or the desktop app) and
          // dropped it: take the misheard line back out, quietly.
          setLog((l) => [...l.slice(0, -2), { role: 'system', text: `Ignored “${text}” (my own voice).` }]);
        } else {
          // Nothing answered: say so plainly instead of blaming an echo.
          const reason = lastError ? ` (${lastError})` : '';
          setLog((l) => [
            ...l.slice(0, -1),
            { role: 'system', text: `No answer: the brain and its backups all failed${reason}. See desktop-services.log.` },
          ]);
        }
      }
      let streamTotalMs: number | undefined;
      if (full && runId === runIdRef.current) {
        streamTotalMs = Math.round(performance.now() - turnStart);
        setLog((l) => {
          const last = l[l.length - 1];
          if (!last || last.role !== 'howard') return l;
          return [
            ...l.slice(0, -1),
            {
              ...last,
              sttMs,
              ttftMs: firstTokenMs,
              toolMs: toolMs || undefined,
              ttsMs: firstTtsMs,
              durationMs: streamTotalMs,
            },
          ];
        });
      }
      if (pending.trim()) speak(pending);
      await ttsQueue.drain();
      if (ttsQueueRef.current === ttsQueue) ttsQueueRef.current = null;
      if (full && runId === runIdRef.current && firstTtsMs !== undefined) {
        setLog((l) => {
          const last = l[l.length - 1];
          if (!last || last.role !== 'howard') return l;
          return [...l.slice(0, -1), { ...last, ttsMs: firstTtsMs }];
        });
      }
      if (full && runId === runIdRef.current) {
        void fetch(hub() + '/v1/howard/voice-telemetry/client', {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            stt_ms: sttMs ?? null,
            ttft_ms: firstTokenMs ?? null,
            tool_ms: toolMs || null,
            tts_ms: firstTtsMs ?? null,
            total_ms: streamTotalMs ?? null,
            ears: spoken ? s.ears : 'typed',
            tts_engine: engine,
            mode: s.model === LOCAL_MODEL ? 'local' : 'hybrid',
          }),
        }).catch(() => undefined);
      }

      if (runId !== runIdRef.current) return;
      if (full) orbBeat('doneAt');
      orbRef.current.effort = 'easy';
      // History goes back to the cloud, so store it without the creator's name.
      historyRef.current.push({ role: 'assistant', content: cleanForSpeech(full) });
      if (full) void logTurn(text, cleanForSpeech(full, s.creator)); // PC and phone share it
      awakeRef.current = Date.now() + FOLLOW_UP_MS;
      markSpoke();
      setAwakeUntil(awakeRef.current);
      abortRef.current = null;
      resume();
    },
    [go, orbBeat, playBrowser, playStreamedClip, resume, say],
  );

  /** Speak a server event (fired reminder, morning brief) without asking the model. */
  const announce = useCallback(
    async (text: string) => {
      const runId = ++runIdRef.current;
      const abort = new AbortController();
      abortRef.current = abort;
      const s = settingsRef.current;
      const shown = cleanForSpeech(text, s.creator);
      say({ role: 'howard', text: shown });
      spokenRef.current = shown;
      go('speaking');
      const queue = createOrderedAudioQueue<StreamedAudioClip>({
        isCancelled: () => runId !== runIdRef.current || abort.signal.aborted,
        synthesize: async (part) => {
          if (s.engine === 'browser') return null;
          const res = await (s.engine === 'howard'
            ? howardSpeechStream(part, { voice: s.kokoroVoice, rate: s.rate, signal: abort.signal })
            : synthesizeSpeechStream(part, { voiceId: s.kokoroVoice, speed: s.rate, signal: abort.signal })
          ).catch(() => null);
          if (!res) return null;
          const clip = consumeWavStream(res);
          await clip.firstAudioReady;
          return clip;
        },
        afterSynthReady: async (clip) => {
          if (clip) await clip.streamDone;
        },
        play: async (clip, part) => {
          if (runId !== runIdRef.current || abort.signal.aborted) return;
          if (s.engine !== 'browser' && clip) await playStreamedClip(clip, runId);
          else await playBrowser(part, runId);
        },
      });
      for (const part of shown.match(/[^.!?…।]+[.!?…।]*\s*/g) || [shown]) {
        queue.enqueue(part);
      }
      ttsQueueRef.current = queue;
      await queue.drain();
      if (ttsQueueRef.current === queue) ttsQueueRef.current = null;
      markSpoke();
      if (abortRef.current === abort) abortRef.current = null;
      if (runId === runIdRef.current) resume();
    },
    [go, playBrowser, playStreamedClip, resume, say],
  );

  // Reminders and the morning brief. While this page is listening it speaks
  // them and the background desktop app keeps its mic off (no double answers).
  useEffect(() => {
    const tick = () => {
      // While the setup records your voice the desktop app must not answer it either.
      const listening = hudListening(!!streamRef.current || tourRef.current !== null);
      fetch(`${hub()}/v1/howard/events?client=hud&listening=${listening}`, { headers: authHeaders() })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d?.look === 'humanoid' || d?.look === 'orb') setLookState(d.look);
          setPilot(d?.pilot_on ? d.pilot_status || 'ready' : '');
          // "learn my voice" said to the desktop app: open the voice setup here
          const at = d?.voice_setup_at ?? 0;
          if (voiceSetupSeen.current >= 0 && at > voiceSetupSeen.current) setTour(VOICE);
          voiceSetupSeen.current = at;
          // "vision mode" / "exit vision mode", said here or to the desktop app
          const va = d?.vision_at ?? 0;
          if (visionSeen.current >= 0 && va > visionSeen.current) setVision(!!d?.vision_on);
          visionSeen.current = va;
          for (const ev of d?.events ?? []) {
            if (phaseRef.current === 'idle' || phaseRef.current === 'listening') void announce(ev.text);
            else say({ role: 'system', text: ev.text });
          }
        })
        .catch(() => undefined);
    };
    pollRef.current = tick;
    tick(); // at once, so the saved look (orb or humanoid) shows on open
    const id = setInterval(tick, 4000);
    return () => clearInterval(id);
  }, [announce, say]);

  /** Shared by both ears: filter noise, apply the wake word, then answer. */
  const handleHeard = useCallback(
    async (raw: string) => {
      let said = raw.trim();
      console.info('[howard] heard:', JSON.stringify(said));
      // Always listening: speaking over Howard interrupts it (echo of its own
      // voice was already filtered out by the recognizer).
      if (phaseRef.current === 'thinking' || phaseRef.current === 'speaking') {
        if (!settingsRef.current.bargeIn) return;
        // Only you stop it: a stop word, or words that are mostly not its own.
        if (!STOP_WORDS.test(said) && !isBargeIn(said, spokenRef.current)) return;
        interrupt();
      }
      // "stop" / "wait" just silences Howard (already done above); no reply.
      if (STOP_WORDS.test(said)) return resume();
      const ignore = (why: string) => {
        if (said) setLog((l) => [...l, { role: 'system', text: `Ignored “${said}” (${why}).` }]);
        resume();
      };
      // Whisper hallucinates short filler on near-silence; ignore it.
      if (said.length < 2 || /^(thank you\.?|you\.?|bye\.?|\.+)$/i.test(said)) return ignore('sounded like noise');
      if (settingsRef.current.wakeWord) {
        // ponytail: fuzzy list of how speech-to-text tends to mishear "Howard".
        const WAKE = /\b(howard|howards|howerd|haward|how word|how ward|harward|harvard)\b/i;
        // Only the first question needs the wake word; follow-ups within
        // FOLLOW_UP_MS of Howard finishing a reply are heard directly.
        const awake = Date.now() < awakeRef.current;
        if (!awake && !WAKE.test(said)) return ignore('no “Howard” wake word — turn it off in Settings to talk freely');
        if (!awake) orbBeat('wakeAt');
        said = said.replace(new RegExp(`^.*?${WAKE.source}[,.!?]?\\s*`, 'i'), '') || 'Yes?';
      }
      await respond(said, true);
    },
    [interrupt, orbBeat, respond, resume],
  );
  heardRef.current = (said) => void handleHeard(said);
  bargeRef.current = () => {
    lastBargeAtRef.current = Date.now();
    interrupt();
    resume();
  };

  const finishUtterance = useCallback(async () => {
    go('thinking');
    orbBeat('ackAt');
    orbBeat('wakeAt');
    if (settingsRef.current.ackTone) playAckEarcon(ctxRef.current);
    const draft = draftRef.current ?? transcribe();
    stopEars();
    if (!draft) return resume();
    try {
      const { said, owner } = await draft.heard;
      if (phaseRef.current !== 'thinking') return; // stopped meanwhile
      if (said && !owner.owner && !STOP_WORDS.test(said)) {
        say({ role: 'system', text: ignoredNote(said, owner) });
        return resume();
      }
      go('listening'); // nothing to interrupt: this is the question itself
      await handleHeard(said);
    } catch (e) {
      orbBeat('errorAt');
      say({ role: 'system', text: `Didn't catch that: ${(e as Error).message}` });
      resume();
    }
  }, [go, handleHeard, orbBeat, resume, say, stopEars, transcribe]);

  // ---------------------------------------------------------------- session
  /** Call this inside a tap: later, an iPhone refuses to make sound. */
  const wakeSound = useCallback(() => {
    const ctx = ctxRef.current ?? new AudioContext();
    ctxRef.current = ctx;
    void ctx.resume().catch(() => undefined);
    return ctx;
  }, []);

  const startMic = useCallback(async () => {
    try {
      const old = wakeSound();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const ctx = await awake(old);
      if (ctx !== old) outAnalyserRef.current = null; // it belonged to the old one
      ctxRef.current = ctx;
      const mic = ctx.createAnalyser();
      mic.fftSize = 1024;
      const src = ctx.createMediaStreamSource(stream);
      src.connect(mic);
      // Keep the last seconds of raw mic audio: the local ears cut the sentence out of
      // it, and the voice check gets exactly what the browser ears heard. ponytail: ScriptProcessor is deprecated but
      // needs no extra worklet file; AudioWorklet if browsers ever drop it.
      const tap = ctx.createScriptProcessor(4096, 1, 1);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      const ring: Ring = {
        buf: new Float32Array(ctx.sampleRate * RING_S),
        pos: 0,
        rate: ctx.sampleRate,
        stop: () => (src.disconnect(), tap.disconnect()),
      };
      tap.onaudioprocess = (e) => {
        const x = e.inputBuffer.getChannelData(0);
        for (let i = 0; i < x.length; i++) ring.buf[(ring.pos + i) % ring.buf.length] = x[i];
        ring.pos += x.length;
      };
      src.connect(tap);
      tap.connect(mute);
      mute.connect(ctx.destination);
      pcmRef.current?.stop();
      pcmRef.current = ring;
      streamRef.current = stream;
      micAnalyserRef.current = mic;
      vadRef.current.floor = 0.003;
      // Say so now rather than on the next 4 s poll: until the server knows, the
      // desktop app's own mic may take this same sentence and answer it twice (#227).
      pollRef.current?.();
      if (phaseRef.current === 'idle') resume();
    } catch (e) {
      orbBeat('errorAt');
      say({ role: 'system', text: `Microphone unavailable: ${(e as Error).message}` });
    }
  }, [orbBeat, resume, say, wakeSound]);

  const stopMic = useCallback(() => {
    stopEars();
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    pcmRef.current?.stop();
    pcmRef.current = null;
    micAnalyserRef.current = null;
    if (phaseRef.current === 'listening') go('idle');
  }, [go, stopEars]);
  stopMicRef.current = stopMic;

  const shutdown = useCallback(() => {
    interrupt();
    stopMic();
    void ctxRef.current?.close();
    ctxRef.current = null;
    outAnalyserRef.current = null;
    go('idle');
  }, [go, interrupt, stopMic]);

  /** Core / Space: start listening, stop listening, or interrupt a reply. */
  const onCore = useCallback(() => {
    const p = phaseRef.current;
    if (p === 'thinking' || p === 'speaking') {
      interrupt();
      resume();
    } else if (streamRef.current) stopMic();
    else void startMic();
  }, [interrupt, resume, startMic, stopMic]);

  const ask = (t: string) => {
    lastSttMsRef.current = undefined;
    interrupt();
    stopEars();
    void respond(t);
  };
  const sendTyped = (e: React.FormEvent) => {
    e.preventDefault();
    const t = draft.trim();
    if (!t || t.startsWith('/')) return; // "/" only filters the tool menu
    setDraft('');
    setToolMenu(false);
    ask(t);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.closest('input, textarea, select, .jv-tools, .jv-toolbtn');
      if (e.code === 'Space' && !typing) {
        e.preventDefault();
        onCore();
      } else if (e.key === 'Escape') {
        if (toolsOpen) {
          setToolMenu(false);
          if (draft.startsWith('/')) setDraft('');
        } else if (showSettings) setShowSettings(false);
        else if (actions) setActions(null);
        else {
          shutdown();
          navigate('/');
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actions, draft, navigate, onCore, showSettings, shutdown, toolsOpen]);

  useEffect(() => () => shutdown(), [shutdown]);
  // The setup's sentences start with "Howard": don't answer them.
  useEffect(() => {
    if (tour !== null) {
      interrupt();
      stopMic();
    }
  }, [tour, interrupt, stopMic]);

  // Hands-free mode: auto-start listening once per session (and after the tour closes),
  // without overriding an explicit manual mute/stop later in the same session.
  const autoListenAttemptedRef = useRef(false);
  const toggleHandsFree = (next: boolean) => {
    update({ autoListen: next });
    if (!next) {
      autoListenAttemptedRef.current = false;
      if (streamRef.current) stopMic();
      return;
    }
    if (
      shouldAutoStartMic({
        autoListen: true,
        tourOpen: tour !== null,
        onPhone: false,
        alreadyAttempted: false,
        micActive: !!streamRef.current,
      })
    ) {
      autoListenAttemptedRef.current = true;
      void startMic();
    }
  };
  useEffect(() => {
    if (!settings.autoListen) {
      autoListenAttemptedRef.current = false;
      return;
    }
    if (
      shouldAutoStartMic({
        autoListen: !!settings.autoListen,
        tourOpen: tour !== null,
        onPhone: false,
        alreadyAttempted: autoListenAttemptedRef.current,
        micActive: !!streamRef.current,
      })
    ) {
      autoListenAttemptedRef.current = true;
      void startMic();
    }
  }, [settings.autoListen, tour, startMic]);

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    if (!HAS_BROWSER_VOICE) return () => clearInterval(id);
    const loadVoices = () => setVoices(speechSynthesis.getVoices());
    loadVoices();
    speechSynthesis.addEventListener('voiceschanged', loadVoices);
    return () => {
      clearInterval(id);
      speechSynthesis.removeEventListener('voiceschanged', loadVoices);
    };
  }, []);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [log]);

  // ------------------------------------------------------- VAD + spectrum loop
  useEffect(() => {
    const canvas = canvasRef.current!;
    const mode = settingsRef.current.orb;
    const orb = mode === 'neural' ? NeuralOrb.create(canvas) : null;
    const g = orb ? null : canvas.getContext('2d');
    const buf = new Float32Array(1024);
    const stark = mode === 'stark' || (!orb && mode !== 'classic') ? createStarkCore(84) : null;
    const mesh = !orb && !stark ? makeMesh() : null;
    const orbParams = new OrbParams();
    const orbDemo = new URLSearchParams(window.location.search).has('orbdemo'); // tour of every state
    let orbState: OrbState = 'idle';
    let orbSince = 0;
    let lastT = 0;
    let lastPhase = '';
    let raf = 0;

    const rms = (a: AnalyserNode | null) => {
      if (!a) return 0;
      a.getFloatTimeDomainData(buf);
      let s = 0;
      for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      return Math.sqrt(s / buf.length);
    };

    const frame = (t: number) => {
      cancelAnimationFrame(raf); // the background ticker may call this too
      raf = requestAnimationFrame(frame);
      const p = phaseRef.current;
      const micLevel = rms(micAnalyserRef.current);

      if (p === 'listening' && earsOnRef.current) {
        const v = vadRef.current;
        const ring = pcmRef.current;
        const step = stepVad(
          v,
          micLevel,
          t,
          settingsRef.current.sensitivity,
          ring ? ring.pos : 0,
          ring ? ring.rate : 16000,
        );
        if (step.voiced) {
          draftRef.current = null; // still talking: that wasn't the end
        }
        if (v.speech) {
          // Write it down during the pause, not after it. Finished sentences answer
          // promptly; unfinished/in-flight drafts get an extended bounded ceiling.
          const { pauseMs, pauseMsShort } = settingsRef.current;
          const quiet = step.quietMs;
          if (quiet > DRAFT_MS && !draftRef.current && !draftsRef.current.busy()) draftRef.current = transcribe();
          const done = quiet > whisperCutoffMs(pauseMs, draftRef.current, pauseMsShort);
          if (done || t - v.speechStart > MAX_UTTERANCE_MS) void finishUtterance();
        }
      } else if (p === 'listening' && micAnalyserRef.current) {
        updateVadFloor(vadRef.current, micLevel, settingsRef.current.sensitivity);
      } else if (
        p === 'speaking' &&
        settingsRef.current.bargeIn &&
        settingsRef.current.ears === 'whisper' &&
        streamRef.current
      ) {
        const outLevel = outAnalyserRef.current && sourceRef.current ? rms(outAnalyserRef.current) : 0;
        if (micLevel > Math.max(0.04, outLevel * 1.15)) {
          if (!bargeSpeechStartAtRef.current) bargeSpeechStartAtRef.current = t;
          else if (t - bargeSpeechStartAtRef.current >= 140) {
            bargeSpeechStartAtRef.current = 0;
            bargeRef.current();
          }
        } else {
          bargeSpeechStartAtRef.current = 0;
        }
      }

      // Browser voices expose no audio stream, so animate a synthetic level.
      const speakingLevel = outAnalyserRef.current && sourceRef.current
        ? rms(outAnalyserRef.current) * 4
        : 0.35 + 0.25 * Math.sin(t / 90) * Math.sin(t / 233);
      const target = p === 'speaking' ? speakingLevel : p === 'listening' ? micLevel * 6 : 0;
      levelRef.current += (Math.min(target, 1) - levelRef.current) * 0.25;
      const lvl = levelRef.current;

      // A phone short of memory takes the graphics away: start again on a new canvas, or the orb stays frozen.
      if (orb?.contextLost) {
        cancelAnimationFrame(raf);
        return setOrbRun((n) => n + 1);
      }
      // 30 frames a second is plenty behind another window and while thinking:
      // a local model answers on the same graphics chip.
      const calm = p === 'thinking' || !document.hasFocus();
      if (calm && t - lastT < 30) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const size = canvas.clientWidth;
      if (canvas.width !== Math.round(size * dpr)) {
        canvas.width = canvas.height = Math.round(size * dpr);
      }

      if (orb && lookRef.current !== 'humanoid') {
        const o = orbRef.current;
        const tour = orbDemo ? demoFrame(t / 1000) : null;
        const state = tour?.state ?? resolveOrbState({ phase: p, effort: o.effort, tools: o.tools, wakeAt: o.wakeAt, doneAt: o.doneAt, errorAt: o.errorAt, now: t });
        if (state !== orbState) {
          orbState = state;
          orbSince = t;
        }
        const dt = lastT ? (t - lastT) / 1000 : 0;
        lastT = t;
        orb.render({
          t: t / 1000,
          dt,
          params: orbParams.step(state, dt),
          stateAge: (t - orbSince) / 1000,
          amp: tour ? tour.amp : p === 'speaking' ? lvl : 0,
          listen: tour ? tour.listen : p === 'listening' ? lvl : 0,
          sinceWake: tour ? tour.sinceWake : (t - o.wakeAt) / 1000,
          sinceDone: tour ? tour.sinceDone : (t - o.doneAt) / 1000,
          accent: ACCENTS[settingsRef.current.accent].c,
        });
        return;
      }
      if (!g) return;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      const col = ACCENTS[settingsRef.current.accent]?.c ?? ACCENTS.howard.c;
      if (stark && lookRef.current !== 'humanoid') {
        renderStarkCore(g, stark, size, {
          tMs: t,
          phase: p,
          level: lvl,
          accent: col,
          gold: '#d4a24c',
          effort: orbRef.current.effort,
          ackAgeMs: t - orbRef.current.ackAt,
        });
        lastT = t;
        return;
      }
      if (!mesh) return;
      g.clearRect(0, 0, size, size);
      const c = size / 2;

      // Howard's mind: synapses fire on each change of state, with the voice, and nonstop while thinking
      if (p !== lastPhase) {
        fire(mesh, p === 'thinking' ? 14 : p === 'idle' ? 2 : 8, 6);
        lastPhase = p;
      }
      const rate = p === 'thinking' ? 0.45 : p === 'idle' ? 0.012 : 0.03 + lvl * 0.9;
      if (Math.random() < rate) fire(mesh, 1 + Math.floor(lvl * 3), 4);
      drawSphere(g, mesh, c, size * 0.26, t, lvl, col);
    };
    raf = requestAnimationFrame(frame);
    // Animation frames stop in a background tab, which would stop voice detection
    // too. A worker's timer keeps running there.
    const ticker = new Worker(new URL('../lib/ticker.worker.ts', import.meta.url), { type: 'module' });
    ticker.onmessage = () => {
      if (document.hidden) frame(performance.now());
    };
    return () => {
      ticker.terminate();
      cancelAnimationFrame(raf);
      orb?.dispose();
    };
  }, [finishUtterance, stopEars, transcribe, settings.orb, orbRun]);

  // ------------------------------------------------------------------- view
  const accent = (ACCENTS[settings.accent] ?? ACCENTS.howard).c;
  const hasMessages = log.some((l) => l.role !== 'system');
  const listening = !!streamRef.current && phase !== 'idle';
  const statusText = {
    idle: 'Standby',
    listening:
      settings.wakeWord && now.getTime() >= awakeUntil
        ? 'Listening for “Howard”'
        : settings.wakeWord
          ? `Listening · follow-up ${Math.max(0, Math.ceil((awakeUntil - now.getTime()) / 1000))}s`
          : 'Listening',
    thinking: 'Processing',
    speaking: 'Speaking',
  }[phase];

  return (
    <div
      className={`jv jv-${phase} jv-look-${shown} ${vision && visionFloat === 'none' ? 'jv-vision-full' : ''} ${vision && visionFloat === 'app' ? 'jv-vision-mini' : ''}`}
      style={{ '--acc': accent } as React.CSSProperties}
    >
      {vision && (
        <VisionMode
          onExit={() => setVision(false)}
          onFloat={setVisionFloat}
          miniRef={visionMini}
          busy={phase === 'thinking' || phase === 'speaking'}
          onGesture={(g) => {
            if (g === 'stop') interrupt(); // open palm held while Howard talks
            else void respond('What is this?'); // finger held up: ask about what's in view
          }}
        />
      )}
      {headKept.current && (
        <div className="jv-humanoid" style={look !== 'humanoid' ? { display: 'none' } : undefined} aria-hidden>
          <iframe ref={humanoidRef} src={`${humanoidOrigin}/sentinel/index.html`} title="Howard humanoid" tabIndex={-1}
            // allow-same-origin is needed so local vendored ES modules & GLB load from ./vendor and ./models
            sandbox="allow-scripts allow-same-origin"
            style={{ visibility: 'hidden' }} onLoad={(e) => { e.currentTarget.style.visibility = 'visible'; }} />
        </div>
      )}
      <style>{CSS}</style>
      <div className="jv-grid" aria-hidden />
      {/* Credit on every launch and in every screen recording */}
      <div className="jv-splash" aria-hidden>
        <div className="jv-brand">H·O·W·A·R·D</div>
        <div className="jv-sub">Howard · by Niel Hitesh</div>
        <div className="jv-sub jv-url">{REPO}</div>
      </div>

      <header className="jv-top">
        <div className="jv-top-left">
          <div className="jv-brand-row">
            <div className="jv-brand">H·O·W·A·R·D</div>
            <span className="jv-sub">macOS voice &amp; automation interface</span>
          </div>
          {brain && (
            <details className="jv-diag">
              <summary title={healthTitle(brain)}>
                <span>Diagnostics</span>
                <i>·</i>
                <span>{brainName(brain)}</span>
              </summary>
              <div className="jv-deps" aria-label="Connections" title={healthTitle(brain)}>
                <span className={brain.ok ? 'ok' : 'bad'}>Brain: {brainName(brain)}</span>
                <span className={brain.ollama.status === 'ok' ? 'ok' : brain.ollama.status === 'down' ? 'off' : 'warn'}>Ollama: {brain.ollama.text}</span>
                {brain.omniroute.status !== 'unused' && (
                  <span className={brain.omniroute.status === 'down' ? 'off' : 'ok'}>OmniRoute: {brain.omniroute.text}</span>
                )}
                <span className={brain.mode === 'none' ? 'bad' : 'off'}>Mode: {modeName(brain.mode)}</span>
                <span className={phase === 'listening' || brain.mic.status === 'ok' ? 'ok' : brain.mic.status === 'problem' ? 'bad' : 'off'}>
                  Mic: {phase === 'listening' ? 'listening' : brain.mic.status === 'unknown' ? 'browser ready' : micName(brain.mic.status)}
                </span>
                <a className="jv-credit" href={`https://${REPO}`} target="_blank" rel="noopener noreferrer">
                  {REPO}
                </a>
              </div>
            </details>
          )}
        </div>
        <div className="jv-top-right">
          {brain && brain.mode !== 'none' && (
            <span
              className={`jv-mode jv-mode-${brain.mode}`}
              title={
                brain.mode === 'local'
                  ? `Local only: answers come from ${brain.local_model ?? 'Ollama'} on this Mac right now`
                  : brain.mode === 'cloud'
                    ? `Cloud only: prompts go to ${brain.provider ?? 'your provider'}; no local fallback`
                    : `Hybrid: ${brain.provider ?? 'cloud'} answers first; ${brain.local_model ?? 'local model'} backs it up`
              }
            >
              {brain.mode === 'local' ? 'Local' : brain.mode === 'cloud' ? 'Cloud' : 'Hybrid'}
            </span>
          )}
          <div className="jv-clock" aria-label="Current time">
            <span>{now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            <small>{now.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}</small>
          </div>
          <Tip text="New chat: clear this conversation's short-term memory (keeps permanent memory)" side="bottom">
            <button className="jv-icon" onClick={startNewChat} aria-label="New chat">
              <MessageSquarePlus size={16} strokeWidth={1.5} />
            </button>
          </Tip>
          <Tip text="Memory: view permanent details and current chat context" side="bottom">
            <button className="jv-icon" onClick={openMemory} aria-label="Memory">
              <Brain size={16} strokeWidth={1.5} />
            </button>
          </Tip>
          <Tip text="Vision mode: show Howard anything through your webcam" side="bottom">
            <button
              className={`jv-icon ${vision ? 'jv-icon-on' : ''}`}
              onClick={() => setVision((v) => !v)}
              aria-label={vision ? 'Exit vision mode' : 'Vision mode'}
              aria-pressed={vision}
            >
              <Eye size={16} strokeWidth={1.5} />
            </button>
          </Tip>
          <Tip text="Activity log: every tool Howard used, newest first, with secrets hidden" side="bottom">
            <button className="jv-icon" onClick={openActions} aria-label="Activity log">
              <History size={16} strokeWidth={1.5} />
            </button>
          </Tip>
          <Tip text="Settings: look, voice, language, privacy and which AI answers" side="bottom">
            <button className="jv-icon" onClick={() => setShowSettings(true)} aria-label="Settings">
              <Settings2 size={16} strokeWidth={1.5} />
            </button>
          </Tip>
          <Tip text="Exit voice mode (Esc)" side="left">
            <button
              className="jv-icon"
              onClick={() => {
                shutdown();
                navigate('/');
              }}
              aria-label="Exit voice mode (Esc)"
            >
              <X size={16} strokeWidth={1.5} />
            </button>
          </Tip>
        </div>
      </header>

      {isDown(dead) && (
        <div className="jv-dead" role="alert">
          <b>{BANNER.title}</b> {BANNER.hint} <code>{BANNER.command}</code>
        </div>
      )}

      <main className="jv-stage">
        <aside className={`jv-panel jv-log ${!hasMessages ? 'jv-log-quiet' : ''} ${folded.log ? 'jv-folded' : ''}`} aria-label="Transcript">
          <button className="jv-fold" onClick={() => fold('log')} aria-expanded={!folded.log}>
            <h2>Transcript</h2>
            {folded.log && <span className="jv-sum">{[...log].reverse().find((l) => l.role !== 'system' && l.text)?.text ?? 'No messages yet'}</span>}
            <ChevronDown className="jv-chev" size={15} strokeWidth={1.5} aria-hidden />
          </button>
          <div className="jv-rule" aria-hidden />
          <div className="jv-body" inert={folded.log}>
          <div ref={logRef} className="jv-log-body" aria-live="polite">
            {!hasMessages && <p className="jv-hint">{transcriptStandbyHint(!!settings.autoListen, !!settings.wakeWord)}</p>}
            {log.map((l, i) => (l.role !== 'system' || isIgnoredNote(l.text)) && (
              <p key={i} className={`jv-line jv-${l.role}`}>
                <b className="jv-line-head">
                  <span>{l.role === 'user' ? 'You' : l.role === 'howard' ? 'Howard' : 'System'}</span>
                  <span
                    className="jv-line-meta"
                    title={
                      [
                        l.sttMs != null && `STT: ${fmtDur(l.sttMs)}`,
                        l.ttftMs != null && `First word: ${fmtDur(l.ttftMs)}`,
                        l.toolMs != null && `Tool: ${fmtDur(l.toolMs)}`,
                        l.ttsMs != null && `TTS: ${fmtDur(l.ttsMs)}`,
                        l.durationMs != null && `Total: ${fmtDur(l.durationMs)}`,
                      ]
                        .filter(Boolean)
                        .join(' · ') || undefined
                    }
                  >
                    {fmtTime(l.ts)}
                    {l.durationMs != null && ` · ${fmtDur(l.durationMs)}`}
                  </span>
                </b>
                <span className="jv-line-text">{l.text || <span className="jv-dots" aria-label="thinking">···</span>}</span>
              </p>
            ))}
            {errorReport && (
              <ErrorReportPanel report={errorReport} onDismiss={() => setErrorReport(null)} />
            )}
          </div>
          </div>
        </aside>

        <div className="jv-core-wrap">
          <div className="jv-floor" aria-hidden />
          <button className="jv-core" onClick={onCore} aria-label={phase === 'idle' ? 'Start listening' : phase === 'listening' ? 'Stop listening' : 'Interrupt'}>
            <svg viewBox="0 0 400 400" className="jv-rings" aria-hidden>
              <g className="r1"><circle cx="200" cy="200" r="192" strokeWidth="1" strokeDasharray="1.5 7.5" opacity=".42" /></g>
              <g className="r2"><circle cx="200" cy="200" r="176" strokeWidth="1" strokeDasharray="120 40 24 40" opacity=".36" /></g>
              <g className="r3"><circle cx="200" cy="200" r="158" strokeWidth=".75" strokeDasharray="4 14" opacity=".28" /></g>
              <g className="r4"><circle cx="200" cy="200" r="142" strokeWidth="1" strokeDasharray="180 260" opacity=".32" /></g>
              <circle cx="200" cy="200" r="126" strokeWidth=".6" opacity=".2" />
              <g className="jv-spin"><circle cx="200" cy="200" r="134" strokeWidth="1.5" strokeDasharray="64 780" /></g>
            </svg>
            {/* remounted when the orb style changes: a canvas keeps its first context type */}
            <canvas key={`${settings.orb}${orbRun}`} ref={canvasRef} className="jv-canvas" />
          </button>
          <div className="jv-status" role="status">
            <span className="jv-dot" />
            <span>{statusText}</span>
          </div>
          <div className="jv-mode-pills">
            <Tip text="Hands-free mode: start listening automatically without pressing Space">
              <button
                className={`jv-vis-pill ${settings.autoListen ? 'jv-on' : ''}`}
                onClick={() => toggleHandsFree(!settings.autoListen)}
                aria-pressed={!!settings.autoListen}
              >
                <Mic size={15} strokeWidth={1.5} aria-hidden /> {settings.autoListen ? 'Hands-free on' : 'Hands-free'}
              </button>
            </Tip>
            <Tip text="Vision mode: show Howard anything through your webcam (one frame per question)">
              <button className={`jv-vis-pill ${vision ? 'jv-on' : ''}`} onClick={() => setVision((v) => !v)} aria-pressed={vision}>
                <Eye size={15} strokeWidth={1.5} aria-hidden /> {vision ? 'Exit vision' : 'Vision mode'}
              </button>
            </Tip>
            <Tip text="Pilot mode: tell Howard what to do and it drives your mouse and keyboard (Esc twice stops it)">
              <button
                className={`jv-vis-pill jv-vis-pill-pilot ${pilot ? 'jv-on' : ''}`}
                onClick={togglePilot}
                aria-pressed={!!pilot}
              >
                <Crosshair size={15} strokeWidth={1.5} aria-hidden /> {pilot ? `Pilot · ${pilot.slice(0, 28)}` : 'Pilot mode'}
              </button>
            </Tip>
          </div>
          <p className="jv-live" aria-live="polite">{heardLive && `“${heardLive}”`}</p>
        </div>

        <div className="jv-right">
        <aside className={`jv-panel jv-panel-hero jv-sys ${folded.sys ? 'jv-folded' : ''}`} aria-label="System status">
          <button className="jv-fold" onClick={() => fold('sys')} aria-expanded={!folded.sys}>
            <h2>System</h2>
            {folded.sys && stats && (
              <span className="jv-sum jv-sum-meters">
                <Meter mini label="CPU" pct={stats.cpu} />
                <Meter mini label="RAM" pct={(100 * stats.ram_used) / stats.ram_total} />
                {stats.gpu && <Meter mini label="GPU" pct={stats.gpu.util} />}
              </span>
            )}
            <ChevronDown className="jv-chev" size={15} strokeWidth={1.5} aria-hidden />
          </button>
          <div className="jv-rule" aria-hidden />
          <div className="jv-body" inert={folded.sys}>
          <div>
          {stats && (
            <div className="jv-meters">
              <Meter label="CPU" pct={stats.cpu} value={`${Math.round(stats.cpu)}%`} spark={cpuHist} />
              <Meter label="RAM" pct={(100 * stats.ram_used) / stats.ram_total} value={`${stats.ram_used} / ${stats.ram_total} GB`} />
              {stats.gpu && <Meter label="GPU" pct={stats.gpu.util} value={`${Math.round(stats.gpu.util)}%`} />}
              {stats.gpu && <Meter label="VRAM" pct={(100 * stats.gpu.vram_used) / stats.gpu.vram_total} value={`${stats.gpu.vram_used} / ${stats.gpu.vram_total} GB`} />}
            </div>
          )}
          {stats?.health && (
            <div className="jv-health">
              <Ring pct={stats.health.score} label="health" />
              <div className="jv-meters">
                {stats.health.items.map((i) => (
                  <div key={i.name} title={i.detail}><Meter label={i.name} pct={i.score} value={`${i.score}%`} warn="low" /></div>
                ))}
              </div>
            </div>
          )}
          <dl>
            <dt>Mode</dt>
            <dd title={brain ? brain.provider ?? undefined : undefined}>
              {!brain ? 'checking…' : brain.mode === 'local' ? 'Local only' : brain.mode === 'cloud' ? `Cloud · ${brain.provider ?? 'provider'}` : brain.mode === 'hybrid' ? `Hybrid · local ${brain.local_model ?? 'fallback'}` : 'No brain reachable'}
            </dd>
            <dt>Model</dt>
            <dd title={stats?.model || brain?.local_model || undefined}>
              {settings.model === LOCAL_MODEL || brain?.mode === 'local'
                ? `${brain?.local_model || stats?.model?.split('/').pop() || 'Local'} · Ollama`
                : stats?.model
                  ? stats.model.split('/').pop()
                  : 'Cloud · auto-fallback'}
            </dd>
            {stats?.gpu && <><dt>Graphics</dt><dd>{stats.gpu.name}</dd></>}
            <dt>Speed</dt>
            <dd className="jv-num">{!stats ? 'connecting…' : stats.reply_ms ? `${(stats.reply_ms / 1000).toFixed(1)} s` : '—'}</dd>
            <dt>Ears</dt>
            <dd>{settings.ears === 'browser' ? `Browser · ${settings.lang}` : 'Whisper · local'}</dd>
            <dt>Voice</dt>
            <dd>{settings.engine === 'howard' ? 'Howard' : settings.engine === 'browser' ? pickBrowserVoice(settings.browserVoice)?.name.replace(/^Microsoft /, '') || 'Browser' : `Kokoro · ${settings.kokoroVoice}`}</dd>
            <dt>Uptime</dt>
            <dd className="jv-num">{stats ? uptime(stats.uptime_s) : '—'}</dd>
          </dl>
          </div>
          </div>
        </aside>

        <aside className={`jv-panel jv-now ${folded.now ? 'jv-folded' : ''}`} aria-label="What Howard is doing" aria-live="polite">
          <button className="jv-fold" onClick={() => fold('now')} aria-expanded={!folded.now}>
            <h2>Now</h2>
            <span className="jv-sum"><span className={`jv-pulse jv-pulse-${phase}`} />{statusText}</span>
            <ChevronDown className="jv-chev" size={15} strokeWidth={1.5} aria-hidden />
          </button>
          <div className="jv-rule" aria-hidden />
          <div className="jv-body" inert={folded.now}>
          <div>
            {stats?.activity && <p className="jv-activity">{stats.activity}</p>}
            <ol className="jv-feed">
              {(stats?.actions ?? []).map((a) => (
                <li key={a.ts}>
                  <b>{a.tool.replace(/_/g, ' ')}</b>
                  <time>{ago(a.ts)}</time>
                  <span title={a.result}>{a.result.replace(/^UNTRUSTED DATA from ([^:]+):.*/s, '$1')}</span>
                </li>
              ))}
              {!stats?.actions?.length && <li className="jv-hint">Nothing yet. Ask me to do something.</li>}
            </ol>
          </div>
          </div>
        </aside>

        {stats?.test && (stats.test.state === 'running' || Date.now() / 1000 - (stats.test.end ?? 0) < 3600) && (
          <aside className={`jv-panel jv-test ${folded.test ? 'jv-folded' : ''}`} aria-label="Self test">
            <button className="jv-fold" onClick={() => fold('test')} aria-expanded={!folded.test}>
              <h2>Self test</h2>
              <span className={`jv-sum jv-test-${stats.test.state}`}>
                {stats.test.state === 'running' ? `${stats.test.done}${stats.test.total ? ` / ${stats.test.total}` : ''} · ${stats.test.section}` : `${stats.test.state} · ${stats.test.done} checks · ${Math.round(stats.test.took ?? 0)} s`}
              </span>
              <ChevronDown className="jv-chev" size={15} strokeWidth={1.5} aria-hidden />
            </button>
            <div className="jv-rule" aria-hidden />
            <div className="jv-body" inert={folded.test}>
            <div>
              <Meter
                warn="none"
                label={stats.test.state === 'running' ? `Running · ${stats.test.section}` : `Done · ${stats.test.state}`}
                pct={stats.test.state === 'running' ? (stats.test.total ? (100 * stats.test.done) / stats.test.total : 50) : 100}
                value={`${stats.test.done}${stats.test.total ? ` / ${stats.test.total}` : ''}`}
              />
              <ul className="jv-checks">
                {(stats.test.checks ?? []).map((c, i) => (
                  <li key={i} className={c.ok ? 'ok' : 'bad'} title={`${c.section}: ${c.name}`}>
                    <span aria-label={c.ok ? 'passed' : 'failed'}>{c.ok ? '✓' : '✗'}</span>{c.name}
                  </li>
                ))}
              </ul>
            </div>
            </div>
          </aside>
        )}

        {bounty.active && bounty.recent && (
          <aside className={`jv-panel jv-bounty ${folded.bounty ? 'jv-folded' : ''}`} aria-label="Bug bounty">
            <button className="jv-fold" onClick={() => fold('bounty')} aria-expanded={!folded.bounty}>
              <h2>Hunt · {bounty.active}</h2>
              {folded.bounty && <span className="jv-sum">{bounty.findings?.length ?? 0} findings</span>}
              <ChevronDown className="jv-chev" size={15} strokeWidth={1.5} aria-hidden />
            </button>
            <div className="jv-rule" aria-hidden />
            <div className="jv-body" inert={folded.bounty}>
            <div>
              <div className="jv-sev-row">
                {(['critical', 'high', 'medium', 'low', 'info'] as const)
                  .filter((sv) => bounty.counts?.[sv])
                  .map((sv) => (
                    <span key={sv} className={`jv-sev jv-sev-${sv}`}>{bounty.counts![sv]} {sv}</span>
                  ))}
                {!bounty.findings?.length && <span className="jv-hint">No findings yet</span>}
              </div>
              <ul className="jv-finds">
                {(bounty.findings ?? []).slice(0, 8).map((f, i) => (
                  <li key={i} className="jv-find">
                    <span className={`jv-sev-dot jv-sev-${f.severity}`} aria-label={f.severity} />
                    <span className="jv-find-title">{f.title}</span>
                    <span className="jv-find-target">{f.target}</span>
                  </li>
                ))}
              </ul>
            </div>
            </div>
          </aside>
        )}
        </div>
        {/* Fullscreen vision is the only place the captions render, and there the status
            line ("Listening for “Howard”" or "Listening · follow-up 12s") is the only cue
            that voice is on. In the stage's own stack the captions sit above the input bar
            and push the status up instead of covering it (#250). */}
        {vision && visionFloat === 'none' && (
          <div className="jv-captions" aria-live="polite">
            {[...log]
              .filter((l) => l.role !== 'system')
              .slice(-2)
              .map((l, i) => (
                <p key={i} className={`jv-cap jv-cap-${l.role}`}>
                  {l.text || '···'}
                </p>
              ))}
          </div>
        )}
      </main>

      <form className="jv-bar" onSubmit={sendTyped}>
        <Tip text={listening ? 'Stop listening' : 'Start listening (Space)'}>
          <button type="button" className={`jv-mic ${listening ? 'on' : ''}`} onClick={onCore} aria-label={listening ? 'Stop listening' : 'Start listening'}>
            {phase === 'speaking' || phase === 'thinking' ? <Square size={16} strokeWidth={1.35} /> : listening ? <Mic size={18} strokeWidth={1.35} /> : <MicOff size={18} strokeWidth={1.35} />}
          </button>
        </Tip>
        <Tip text="Tools menu: everything Howard can use, switched on or off (type / to filter)">
          <button type="button" className="jv-icon jv-toolbtn" onClick={() => setToolMenu((o) => !o)} aria-label="Tools" aria-expanded={toolsOpen}>
            <LayoutGrid size={16} strokeWidth={1.35} />
          </button>
        </Tip>
        {toolsOpen && (
          <div className="jv-tools" role="group" aria-label="Tools">
            {shownTools.length === 0 && <p>No matching tool.</p>}
            {[...new Set(shownTools.map((t) => t.group))].map((group) => (
              <section key={group}>
                <h3>{group}</h3>
                {shownTools
                  .filter((t) => t.group === group)
                  .map((t) => (
                    <div key={t.name} className={t.on ? '' : 'off'}>
                      <button type="button" onClick={() => pickTool(t.name)} disabled={!t.on} title={t.description}>
                        <b>{t.name.replace(/_/g, ' ')}</b>
                        <span>{t.description}</span>
                      </button>
                      <input type="checkbox" checked={t.on} onChange={(e) => switchTool(t.name, e.target.checked)} aria-label={`Enable ${t.name}`} />
                    </div>
                  ))}
              </section>
            ))}
          </div>
        )}
        <label className="sr-only" htmlFor="jv-input">Message Howard</label>
        <input id="jv-input" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Command or question" autoComplete="off" />
        <button type="submit" className="jv-icon" aria-label="Send" disabled={!draft.trim()}>
          <Send size={16} strokeWidth={1.35} />
        </button>
      </form>

      {showMemory && (
        <div className="jv-scrim" onClick={() => setShowMemory(false)}>
          <aside className="jv-drawer jv-actions" role="dialog" aria-label="Howard memory" onClick={(e) => e.stopPropagation()}>
            <div className="jv-drawer-head">
              <h2>Memory</h2>
              <button className="jv-icon" onClick={() => setShowMemory(false)} aria-label="Close memory">
                <X size={18} strokeWidth={1.5} />
              </button>
            </div>

            <fieldset>
              <legend>Permanent memory · {permMemory.length}</legend>
              <p className="jv-hint">Saved across all chats and restarts. Howard keeps your personal details here even when you start a new chat.</p>
              <form className="jv-mem-form" onSubmit={(e) => void addMemory(e)}>
                <input
                  value={newFact}
                  onChange={(e) => setNewFact(e.target.value)}
                  placeholder="Add a permanent detail (e.g. I live in Mumbai)"
                  aria-label="Add permanent memory"
                />
                <button type="submit" className="jv-reset" disabled={!newFact.trim()}>Save</button>
              </form>
              {memError && <p className="jv-hint" style={{ color: 'var(--err)' }}>{memError}</p>}
              {permMemory.length === 0 ? (
                <p className="jv-hint">No permanent details saved yet. Tell Howard “remember I …” or add one above.</p>
              ) : (
                <ol>
                  {permMemory.map((m) => (
                    <li key={m.id} className="jv-mem-row">
                      <div>
                        <span>{m.fact}</span>
                        <button
                          type="button"
                          className="jv-mem-del"
                          onClick={() => void deleteMemory(m.id)}
                          aria-label={`Delete memory: ${m.fact}`}
                          title="Delete"
                        >
                          <Trash2 size={14} strokeWidth={1.5} />
                        </button>
                      </div>
                      <time>{new Date(m.ts * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</time>
                    </li>
                  ))}
                </ol>
              )}
            </fieldset>

            <fieldset>
              <legend>This chat memory · {historyRef.current.length} turns</legend>
              <p className="jv-hint">Exact recent messages currently held in Howard’s active conversation context.</p>
              <button type="button" className="jv-reset" onClick={() => { startNewChat(); setShowMemory(true); }}>
                Start new chat (keep permanent memory)
              </button>
              {historyRef.current.length === 0 ? (
                <p className="jv-hint">Fresh chat — no short-term turns yet.</p>
              ) : (
                <ol>
                  {historyRef.current.map((t, i) => (
                    <li key={i}>
                      <div>
                        <b>{t.role === 'user' ? 'You' : 'Howard'}</b>
                      </div>
                      <span>{t.content}</span>
                    </li>
                  ))}
                </ol>
              )}
            </fieldset>
          </aside>
        </div>
      )}

      {actions && (
        <div className="jv-scrim" onClick={() => setActions(null)}>
          <aside className="jv-drawer jv-actions" role="dialog" aria-label="Activity log" onClick={(e) => e.stopPropagation()}>
            <div className="jv-drawer-head">
              <h2>Activity</h2>
              <button className="jv-icon" onClick={() => setActions(null)} aria-label="Close activity log">
                <X size={18} />
              </button>
            </div>
            <p className="jv-hint">Every tool Howard used, newest first. Secrets and codes are hidden.</p>
            {actions.length === 0 && <p className="jv-hint">Nothing yet.</p>}
            <ol>
              {actions.map((a, i) => (
                <li key={i}>
                  <div>
                    <b>{a.tool}</b>
                    <time>
                      {new Date(a.ts * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} · {a.channel}
                    </time>
                  </div>
                  {a.args !== '{}' && <code>{a.args}</code>}
                  <span>{a.result}</span>
                </li>
              ))}
            </ol>
          </aside>
        </div>
      )}

      {tour !== null && <HowardTour key={tour} start={tour} onClose={closeTour} />}
      {showSettings && (
        <div className="jv-scrim" onClick={() => setShowSettings(false)}>
          <aside className="jv-drawer" role="dialog" aria-label="Howard settings" onClick={(e) => e.stopPropagation()}>
            <div className="jv-drawer-head">
              <h2>Settings</h2>
              <button className="jv-icon" onClick={() => setShowSettings(false)} aria-label="Close settings">
                <X size={18} />
              </button>
            </div>

            {adhd !== null && (
              <fieldset>
                <legend>Accessibility</legend>
                <label className="jv-check">
                  <input type="checkbox" checked={adhd} onChange={(e) => toggleAdhd(e.target.checked)} />
                  ADHD mode (short answers, the next step first, one step at a time)
                </label>
              </fieldset>
            )}

            <fieldset>
              <legend>Theme</legend>
              <div className="jv-swatches">
                {(Object.keys(ACCENTS) as Accent[]).map((k) => (
                  <button
                    key={k}
                    className={settings.accent === k ? 'on' : ''}
                    style={{ '--sw': ACCENTS[k].c } as React.CSSProperties}
                    onClick={() => update({ accent: k })}
                    aria-label={ACCENTS[k].label}
                    aria-pressed={settings.accent === k}
                  />
                ))}
              </div>
            </fieldset>

            <label>
              <span>Look</span>
              <Tip text="How Howard looks on screen: the orb, or the full-screen humanoid sentinel.">
                <select value={look} onChange={(e) => setLook(e.target.value as Look)}>
                  <option value="orb">Orb</option>
                  <option value="humanoid">Humanoid (Sentinel hologram, full screen)</option>
                </select>
              </Tip>
            </label>

            <label>
              <span>Core</span>
              <Tip text="The center construct renderer. Stark construct draws concentric 3D wireframe gimbal rings and an icosahedron lattice.">
                <select value={settings.orb} onChange={(e) => update({ orb: e.target.value as Settings['orb'] })}>
                  <option value="stark">Stark construct (holographic rings + icosahedron)</option>
                  <option value="neural">Neural cloud (WebGL2 particle field)</option>
                  <option value="classic">Classic filament web (2D canvas)</option>
                </select>
              </Tip>
            </label>

            <label>
              <span>Brain</span>
              <Tip text="Cloud first asks the free cloud router first and falls back to the local Ollama model. Local only never sends your prompt off this PC (slower).">
                <select value={settings.model} onChange={(e) => update({ model: e.target.value as Settings['model'] })}>
                  <option value="howard-free">Cloud first (fast, free, auto-fallback)</option>
                  <option value="qwen3.5:2b">{`Local only (${brain?.local_model || 'Ollama'}, private)`}</option>
                </select>
              </Tip>
            </label>

            <label>
              <span>Local model</span>
              <Tip text="Plug-in local Ollama model used for Local-only mode and offline fallback. Run 'ollama pull <model>' (e.g. qwen2.5:7b, qwen3.5:9b, qwen2.5:14b) and reopen Settings to switch instantly with no restart.">
                <select
                  value={activeLocalTag}
                  onChange={(e) => void selectLocalModel(e.target.value)}
                >
                  {installedLocalModels.map((m) => (
                    <option key={m} value={m}>
                      {m === 'qwen3.5:4b' || m === 'qwen3.5:4b:latest' ? `${m} (default · fast)` : m}
                    </option>
                  ))}
                </select>
              </Tip>
              {localModelNotice && <small className="jv-hint">{localModelNotice}</small>}
            </label>

            <label>
              <span>Speech recognition</span>
              <Tip text="How your speech becomes text. Instant uses the browser recognizer (fast, audio goes to Microsoft/Google). Private runs Whisper locally (2–4 s slower, nothing leaves this PC).">
                <select value={settings.ears} onChange={(e) => update({ ears: e.target.value as Settings['ears'] })}>
                  <option value="browser">Instant (browser, live captions; audio goes to Microsoft/Google)</option>
                  <option value="whisper">Private (local Whisper, ~2–4 s slower)</option>
                </select>
              </Tip>
            </label>

            <label>
              <span>Language you speak</span>
              <Tip text="The language you speak to Howard in. Hindi makes Howard reply in Hindi.">
                <select value={settings.lang} onChange={(e) => update({ lang: e.target.value as Settings['lang'] })}>
                  <option value="en-IN">English (India)</option>
                  <option value="en-GB">English (UK)</option>
                  <option value="en-US">English (US)</option>
                  <option value="hi-IN">Hindi (Howard replies in Hindi)</option>
                  <option value="pt-BR">Português (Brasil)</option>
                </select>
              </Tip>
            </label>

            <label>
              <span>Voice engine</span>
              <Tip text="How Howard sounds. Kokoro is the local natural voice (<1 s preloaded, private), Howard is the deep metallic voice, browser is instant neural voices.">
                <select value={settings.engine} onChange={(e) => update({ engine: e.target.value as Settings['engine'] })}>
                  <option value="kokoro">Kokoro (local, natural, private)</option>
                  <option value="howard">Howard (deep, metallic)</option>
                  {HAS_BROWSER_VOICE && <option value="browser">Instant (browser neural voices)</option>}
                </select>
              </Tip>
            </label>

            {settings.engine === 'browser' ? (
              <label>
                Voice
                <select value={settings.browserVoice} onChange={(e) => update({ browserVoice: e.target.value })}>
                  <option value="">Auto (best British voice)</option>
                  {voices
                    .filter((v) => /^en/i.test(v.lang))
                    .map((v) => (
                      <option key={v.name} value={v.name}>
                        {v.name.replace(/^Microsoft /, '')} · {v.lang}
                      </option>
                    ))}
                </select>
              </label>
            ) : (
              <label>
                Voice
                <select value={settings.kokoroVoice} onChange={(e) => update({ kokoroVoice: e.target.value })}>
                  {KOKORO_VOICES.map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label>
              Speaking speed <output>{settings.rate.toFixed(2)}×</output>
              <input type="range" min="0.7" max="1.5" step="0.05" value={settings.rate} onChange={(e) => update({ rate: Number(e.target.value) })} />
            </label>

            <label>
              <span>Replies</span>
              <Tip text="How long Howard's spoken answers are: short and snappy, or detailed.">
                <select value={settings.replyStyle} onChange={(e) => update({ replyStyle: e.target.value as Settings['replyStyle'] })}>
                  <option value="short">Short and snappy</option>
                  <option value="detailed">Detailed</option>
                </select>
              </Tip>
            </label>

            <label>
              Howard calls you
              <input value={settings.callMe} onChange={(e) => update({ callMe: e.target.value })} placeholder="sir" />
            </label>

            <label>
              Created by (stays on this PC)
              <input value={settings.creator} onChange={(e) => update({ creator: e.target.value })} placeholder="Your name" />
            </label>

            <label>
              Pause ceiling (mid-sentence) <output>{(settings.pauseMs / 1000).toFixed(1)} s</output>
              <input type="range" min="800" max="3000" step="100" value={settings.pauseMs} onChange={(e) => update({ pauseMs: Number(e.target.value) })} />
            </label>

            <label>
              Quick pause (complete phrase) <output>{Math.min(settings.pauseMs, settings.pauseMsShort)} ms</output>
              <input
                type="range"
                min="350"
                max="1500"
                step="50"
                value={Math.min(settings.pauseMs, settings.pauseMsShort)}
                onChange={(e) => update({ pauseMsShort: Number(e.target.value) })}
              />
            </label>

            <label className="jv-check">
              <Tip text="While Howard is speaking, start talking to interrupt it. Works best with headphones.">
                <input type="checkbox" checked={settings.bargeIn} onChange={(e) => update({ bargeIn: e.target.checked })} />
              </Tip>
              <span>Interrupt Howard by talking over it (best with headphones)</span>
            </label>

            <label className="jv-check">
              <Tip text="Play a subtle 95 ms optical chime the instant Howard finishes hearing your sentence.">
                <input type="checkbox" checked={settings.ackTone} onChange={(e) => update({ ackTone: e.target.checked })} />
              </Tip>
              <span>Instant thinking chime when speech ends</span>
            </label>

            <label>
              Mic sensitivity <output>{['Noisy room', 'Low', 'Normal', 'High', 'Quiet room'][settings.sensitivity - 1]}</output>
              <input type="range" min="1" max="5" step="1" value={settings.sensitivity} onChange={(e) => update({ sensitivity: Number(e.target.value) })} />
            </label>

            <label className="jv-check">
              <Tip text="Howard starts listening on its own after each reply, without pressing Space or the mic button.">
                <input type="checkbox" checked={!!settings.autoListen} onChange={(e) => toggleHandsFree(e.target.checked)} />
              </Tip>
              <span>Hands-free (start listening automatically without pressing Space)</span>
            </label>
            <label className="jv-check">
              <Tip text="Only start listening when you say “Howard”. Follow-up questions within 30 seconds don’t need it again.">
                <input type="checkbox" checked={settings.wakeWord} onChange={(e) => update({ wakeWord: e.target.checked })} />
              </Tip>
              <span>Say “Howard” to start (follow-ups within 30 s don’t need it)</span>
            </label>

            <fieldset>
              <legend>Your voice</legend>
              <button className="jv-reset" onClick={() => (setShowSettings(false), setTour(VOICE))}>
                Record my voice
              </button>
              <button
                className="jv-reset"
                onClick={() => {
                  // start fresh: delete the voiceprint, then record a new one
                  void fetch(hub() + '/v1/howard/voice', { method: 'DELETE', headers: authHeaders() })
                    .catch(() => undefined)
                    .then(() => (setShowSettings(false), setTour(VOICE)));
                }}
              >
                Reset my voice and start fresh
              </button>
            </fieldset>
            <fieldset>
              <legend>Owner lock</legend>
              <label className="jv-check">
                <input type="checkbox" checked={locked} onChange={(e) => toggleOwner(e.target.checked)} />
                Lock this Howard to me
              </label>
              <p className="jv-hint">
                On, only this window can change or restart Howard. A copied build has no key, so it
                can’t claim to be yours. Off, Howard runs open for anyone.
              </p>
            </fieldset>
            <fieldset>
              <legend>Supporter</legend>
              {supporter ? (
                <p className="jv-hint">
                  ♥ Thank you, {supporter.who}. New features reach you first
                  {supporter.exp < '2090' ? `, until ${supporter.exp}` : ''}.
                </p>
              ) : (
                <>
                  <label>
                    Supporter key
                    <input
                      value={supKey}
                      onChange={(e) => (setSupKey(e.target.value), setSupError(''))}
                      placeholder="PRO1...."
                      spellCheck={false}
                    />
                  </label>
                  <button className="jv-reset" disabled={!supKey.trim()} onClick={() => void addKey(supKey)}>
                    Add key
                  </button>
                  <p className="jv-hint">
                    {supError ||
                      'Supporters get new features about six weeks before everyone else. Everything else stays free.'}
                  </p>
                </>
              )}
            </fieldset>
            <fieldset>
              <legend>Credits</legend>
              <p className="jv-hint">
                Made by Niel Hitesh: <CreatorLink />
              </p>
              <p className="jv-hint">
                Built on OpenJarvis and other open projects:{' '}
                <a href={`https://${REPO}#credits-openjarvis`} target="_blank" rel="noopener noreferrer">
                  see them all
                </a>
              </p>
            </fieldset>
            <button className="jv-reset" onClick={() => (setShowSettings(false), setTour(0))}>
              Replay the setup tour
            </button>
            <button className="jv-reset" onClick={() => update(DEFAULTS)}>
              Reset to defaults
            </button>
          </aside>
        </div>
      )}
    </div>
  );
}

/** The maker's GitHub profile. */
const CreatorLink = ({ className }: { className?: string }) => (
  <a
    className={className}
    href={`https://github.com/${CREATOR_HANDLE}`}
    target="_blank"
    rel="noopener noreferrer"
  >
    @{CREATOR_HANDLE} on GitHub
  </a>
);

/** A labelled glowing bar; `spark` draws a history line in it, `mini` is the folded chip. */
/** What the brain is, said the way the user configured it: a model name when the PC
 * answers, the provider when the cloud does, and nothing at all when neither does. */
function brainName(h: { mode: string; provider: string | null; local_model: string | null }): string {
  if (h.mode === 'none') return 'none';
  const local = h.local_model ?? 'local model';
  return h.mode === 'local' ? local : h.mode === 'hybrid' ? `${h.provider ?? 'Cloud'} + ${local}` : (h.provider ?? 'Cloud');
}

/** The chip and the status line share these two words for the mode. */
function modeName(mode: string): string {
  return mode === 'local' ? 'local only' : mode === 'none' ? 'no brain' : mode;
}

function micName(status: string): string {
  return status === 'ok' ? 'ok' : status === 'problem' ? 'problem' : 'not reporting';
}

/** The long version of the status line, for the tooltip: what to do about each part. */
function healthTitle(h: { mode: string; omniroute: { status: string }; ollama: { status: string }; mic: { status: string } }): string {
  const parts = [
    h.mode === 'local'
      ? 'Local only: answers come from this PC right now.'
      : h.mode === 'none'
        ? 'No brain: start Ollama with a model pulled, or add a free AI key.'
        : `Mode: ${modeName(h.mode)}.`,
  ];
  if (h.ollama.status === 'down') parts.push('Ollama is not running: the offline model cannot answer.');
  if (h.ollama.status === 'empty') parts.push('Ollama is running but has no models: run ollama pull.');
  if (h.omniroute.status === 'down') parts.push('OmniRoute is not answering: the cloud cannot answer through it.');
  if (h.mic.status === 'problem') parts.push('The microphone reported a problem: see desktop.log.');
  return parts.join(' ');
}

/** "45s", "12m 5s", "3h 20m" for the Uptime row. */
function uptime(s: number): string {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
}

/** "12s ago", "4m ago" for the Now feed. */
function ago(ts: number): string {
  const s = Math.max(0, Date.now() / 1000 - ts);
  return s < 60 ? `${Math.round(s)}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
}

/** A circular score gauge, for the system check's overall health. */
function Ring({ pct, label }: { pct: number; label: string }) {
  const c = 2 * Math.PI * 34;
  return (
    <div className={`jv-ring${pct < 60 ? ' jv-hot' : ''}`} role="img" aria-label={`${Math.round(pct)}% ${label}`}>
      <svg viewBox="0 0 80 80" aria-hidden>
        <circle cx="40" cy="40" r="34" className="bg" />
        <circle cx="40" cy="40" r="34" className="fg" strokeDasharray={`${(c * pct) / 100} ${c}`} />
      </svg>
      <b>{Math.round(pct)}<small>%</small></b><span>{label}</span>
    </div>
  );
}

function Meter({ label, pct, value, spark, mini, warn = 'high' }: { label: string; pct: number; value?: string; spark?: number[]; mini?: boolean; warn?: 'high' | 'low' | 'none' }) {
  const p = Math.max(0, Math.min(100, pct));
  // warn=high: a busy CPU is the worry; warn=low: a low health score is; none: progress
  const hot = (warn === 'high' && p > 85) || (warn === 'low' && p < 30) ? ' jv-hot' : '';
  const v = { '--v': `${p}%` } as React.CSSProperties;
  if (mini) return <span className={`jv-mini${hot}`} title={`${label} ${Math.round(p)}%`}><i>{label}</i><b style={v} /></span>;
  return (
    <div className={`jv-meter${hot}`}>
      <span>{label}</span><b>{value}</b>
      <div className="jv-track" style={v}>
        {spark && spark.length > 1 && (
          <svg viewBox="0 0 39 10" preserveAspectRatio="none" aria-hidden>
            <polyline points={spark.map((x, i) => `${i + 40 - spark.length},${10 - x / 10}`).join(' ')} />
          </svg>
        )}
      </div>
    </div>
  );
}

const CSS = `
.jv{
  --bg:#05080c;
  --panel:rgba(9,15,23,.74);
  --panel-hero:rgba(12,20,31,.86);
  --raised:#0f1824;
  --line:rgba(148,188,224,.11);
  --line-hi:color-mix(in srgb,var(--acc) 36%,transparent);
  --acc-hi:color-mix(in srgb,var(--acc) 66%,#ffffff);
  --gold:#d4a24c;
  --text:#dce7f2;
  --num:#f8fbff;
  --sec:#8fa3b8;
  --muted:#5d7187;
  --ok:#4cc38a;
  --warn:#d99b38;
  --err:#e5484d;
  --ease:cubic-bezier(.22,1,.36,1);
  --mono:"Geist Mono","JetBrains Mono","SF Mono",Menlo,Consolas,monospace;
  --sans:"Geist Variable","Geist","Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
  position:fixed;inset:0;display:flex;flex-direction:column;overflow:hidden;color:var(--text);
  background:radial-gradient(ellipse 72% 58% at 50% 48%,rgba(16,32,48,.42) 0%,var(--bg) 68%,#030508 100%);
  font:400 14px/1.5 var(--sans);-webkit-font-smoothing:antialiased}
.jv *{box-sizing:border-box}
.jv-grid{position:absolute;inset:0;pointer-events:none;
  background-image:linear-gradient(rgba(139,233,255,.032) 1px,transparent 1px),linear-gradient(90deg,rgba(139,233,255,.032) 1px,transparent 1px);
  background-size:48px 48px;mask-image:radial-gradient(ellipse at 50% 48%,#000 18%,transparent 72%)}

/* Header & Brand Lockup (Gold touchpoint #1: crisp wordmark, no blurry glow) */
.jv-top{position:relative;z-index:2;display:flex;justify-content:space-between;align-items:flex-start;padding:16px 24px}
.jv-top-left{display:flex;flex-direction:column;gap:4px;min-width:0}
.jv-brand-row{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}
.jv-brand{font:500 18px/1 var(--mono);letter-spacing:.48em;color:var(--gold);text-shadow:none}
.jv-sub{font:400 11px/1 var(--mono);letter-spacing:.08em;color:var(--muted)}

/* Demoted collapsible diagnostics row */
.jv-diag{margin-top:2px;font:400 11px/1.4 var(--mono);color:var(--muted)}
.jv-diag summary{display:inline-flex;align-items:center;gap:6px;cursor:pointer;list-style:none;color:var(--muted);user-select:none;transition:color .16s var(--ease)}
.jv-diag summary::-webkit-details-marker{display:none}
.jv-diag summary::before{content:"▸";font-size:10px;opacity:.6;transition:transform .16s var(--ease)}
.jv-diag[open] summary::before{transform:rotate(90deg)}
.jv-diag summary:hover{color:var(--sec)}
.jv-diag summary i{font-style:normal;opacity:.45}
.jv-deps{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:4px;padding:6px 10px;border:1px solid var(--line);border-radius:2px;background:rgba(7,12,18,.82);font:400 11px/1.4 var(--mono);color:var(--sec)}
.jv-deps span{white-space:nowrap}
.jv-deps .ok{color:var(--ok)}
.jv-deps .warn{color:var(--warn)}
.jv-deps .off{color:var(--muted)}
.jv-deps .bad{color:var(--err)}
.jv-credit{font:400 11px/1.4 var(--mono);color:var(--muted);text-decoration:none;transition:color .16s var(--ease)}
.jv-credit:hover{color:var(--acc-hi)}

/* Top-right controls & bright tabular clock */
.jv-top-right{display:flex;align-items:center;gap:8px}
.jv-clock{display:flex;flex-direction:column;align-items:flex-end;margin-right:8px;font-family:var(--mono);font-variant-numeric:tabular-nums}
.jv-clock span{font-size:18px;font-weight:500;line-height:1.1;letter-spacing:.03em;color:var(--num)}
.jv-clock small{margin-top:2px;font-size:11px;color:var(--muted);letter-spacing:.06em}

/* Functional status badge (green=ok/cloud, amber=hybrid, cyan=local) */
.jv-mode{--mode:var(--acc);display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;
  border:1px solid color-mix(in srgb,var(--mode) 28%,var(--line));border-radius:4px;
  background:rgba(8,14,22,.78);color:var(--sec);
  font:500 11px/1 var(--mono);letter-spacing:.06em;white-space:nowrap}
.jv-mode::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--mode);flex:none}
.jv-mode-hybrid{--mode:var(--warn)}
.jv-mode-cloud{--mode:var(--ok)}

/* Projected-light icon buttons: border brighten + subtle bloom on hover, no solid fill jump */
.jv-icon{display:grid;place-items:center;width:36px;height:36px;border:1px solid var(--line);border-radius:4px;background:transparent;color:var(--sec);cursor:pointer;
  transition:border-color .16s var(--ease),color .16s var(--ease),box-shadow .16s var(--ease)}
.jv-icon:hover:not(:disabled){color:var(--num);border-color:color-mix(in srgb,var(--acc) 62%,transparent);
  box-shadow:0 0 12px color-mix(in srgb,var(--acc) 18%,transparent),inset 0 0 8px color-mix(in srgb,var(--acc) 8%,transparent)}
.jv-icon:active:not(:disabled){transform:scale(.97)}
.jv-icon:disabled{opacity:.35;cursor:default}
.jv-icon-on{color:var(--acc-hi);border-color:var(--acc);background:color-mix(in srgb,var(--acc) 10%,transparent);
  box-shadow:0 0 14px color-mix(in srgb,var(--acc) 22%,transparent)}
.jv button:focus-visible,.jv input:focus-visible,.jv select:focus-visible{outline:1.5px solid var(--acc);outline-offset:2px}

/* Splash */
.jv-splash{position:fixed;inset:0;z-index:30;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;background:var(--bg);pointer-events:none;animation:jv-splash 2.2s var(--ease) forwards}
.jv-splash .jv-brand{font-size:28px}
.jv-splash .jv-url{letter-spacing:.06em;color:var(--muted)}
@keyframes jv-splash{0%,72%{opacity:1}100%{opacity:0;visibility:hidden}}
@media (prefers-reduced-motion:reduce){.jv-splash{display:none}}

/* Stage & Holographic HUD Panels (Open 4-corner brackets ⌐ / ⌙ + hairline + subtle scanline texture) */
.jv-stage{position:relative;z-index:1;flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:0 24px}
.jv-dead{position:relative;z-index:5;flex:none;align-self:center;margin:4px 24px 0;max-width:min(680px,calc(100% - 48px));
  padding:8px 16px;border:1px solid color-mix(in srgb,var(--warn) 45%,transparent);border-radius:4px;
  background:rgba(24,18,8,.82);color:var(--text);font-size:13px;text-align:center}
.jv-dead b{color:var(--warn);font-weight:500}
.jv-dead code{margin-left:4px;padding:2px 6px;border-radius:3px;background:rgba(0,0,0,.4);font:12px var(--mono)}

.jv-panel{
  --brk:color-mix(in srgb,var(--acc) 58%,transparent);
  position:relative;display:flex;flex-direction:column;min-height:0;padding:16px;
  border:1px solid var(--line);border-radius:2px;
  background:
    repeating-linear-gradient(0deg,rgba(148,188,224,.032) 0 1px,transparent 1px 4px),
    var(--panel);
  backdrop-filter:blur(8px);
  box-shadow:inset 0 1px 0 var(--line-hi);
  transition:border-color .22s var(--ease),opacity .22s var(--ease)}
/* All 4 open technical corner brackets (⌐  ¬ / ⌙ ┘) */
.jv-panel::before{
  content:"";position:absolute;inset:-1px;pointer-events:none;
  background:
    linear-gradient(var(--brk),var(--brk)) top left/9px 1.5px no-repeat,
    linear-gradient(var(--brk),var(--brk)) top left/1.5px 9px no-repeat,
    linear-gradient(var(--brk),var(--brk)) top right/9px 1.5px no-repeat,
    linear-gradient(var(--brk),var(--brk)) top right/1.5px 9px no-repeat,
    linear-gradient(var(--brk),var(--brk)) bottom left/9px 1.5px no-repeat,
    linear-gradient(var(--brk),var(--brk)) bottom left/1.5px 9px no-repeat,
    linear-gradient(var(--brk),var(--brk)) bottom right/9px 1.5px no-repeat,
    linear-gradient(var(--brk),var(--brk)) bottom right/1.5px 9px no-repeat}
.jv-panel::after{display:none}

/* System Hero Panel gets prominence; empty Transcript recedes quietly */
.jv-panel-hero{
  --brk:var(--acc-hi);
  background:
    repeating-linear-gradient(0deg,rgba(148,188,224,.038) 0 1px,transparent 1px 4px),
    var(--panel-hero);
  border-color:rgba(148,188,224,.16);
  box-shadow:inset 0 1px 0 color-mix(in srgb,var(--acc-hi) 48%,transparent)}
.jv-log-quiet{opacity:.68;--brk:rgba(148,188,224,.28)}
.jv-log-quiet:hover,.jv-log-quiet:focus-within{opacity:1}

/* Panel Headers + Sensor Readout Rule with Rotated Diamond Tick (◆) */
.jv-panel h2{margin:0;font:500 11px/1 var(--mono);letter-spacing:.22em;text-transform:uppercase;color:var(--acc-hi)}
.jv-panel:not(.jv-panel-hero) h2{color:var(--sec)}
.jv-fold{display:flex;align-items:center;gap:8px;width:100%;min-height:24px;padding:0;border:0;background:none;color:inherit;cursor:pointer;font:inherit;text-align:left}
.jv-fold h2{flex:none}
/* Ghosted chevrons until hover/focus */
.jv-chev{margin-left:auto;flex:none;color:var(--sec);opacity:.22;transition:transform .28s var(--ease),opacity .16s var(--ease),color .16s var(--ease)}
.jv-folded .jv-chev{transform:rotate(-90deg)}
.jv-fold:hover .jv-chev,.jv-fold:focus-visible .jv-chev{opacity:.95;color:var(--acc-hi)}
.jv-rule{position:relative;height:1px;margin-top:8px;background:linear-gradient(90deg,color-mix(in srgb,var(--acc) 32%,transparent),var(--line) 75%,transparent);transition:opacity .2s var(--ease)}
.jv-rule::after{content:"";position:absolute;right:2px;top:-2px;width:5px;height:5px;border:1px solid color-mix(in srgb,var(--acc) 55%,transparent);background:var(--bg);transform:rotate(45deg)}
.jv-folded .jv-rule{opacity:0;margin-top:0;height:0;overflow:hidden}

.jv-log{position:absolute;top:8px;left:24px;width:min(336px,26vw);max-height:calc(100% - 16px)}
.jv-right{position:absolute;top:8px;right:24px;bottom:8px;width:min(332px,26vw);display:flex;flex-direction:column;gap:12px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:none;padding-bottom:8px}
.jv-right>.jv-panel{flex:none}

/* Transcript lines with 150ms left-to-right sensor wipe */
.jv-log-body{overflow-y:auto;display:flex;flex-direction:column;gap:12px;padding-right:4px;scrollbar-width:thin;scrollbar-color:var(--line) transparent}
.jv-line{flex:none;margin:0;font-size:14px;line-height:1.55;color:var(--text);animation:jv-wipe .15s var(--ease) both}
@keyframes jv-wipe{from{clip-path:inset(0 100% 0 0);opacity:.35}to{clip-path:inset(0 0 0 0);opacity:1}}
.jv-line b{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:2px;font:500 10.5px/1.4 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
.jv-line-meta{font:400 10.5px/1 var(--mono);font-variant-numeric:tabular-nums;letter-spacing:.02em;text-transform:none;color:var(--sec);white-space:nowrap}
.jv-howard b{color:var(--acc)}
.jv-line-text{display:block}
.jv-system{color:var(--sec);font-size:12.5px}
.jv-hint{margin:0;color:var(--muted);font-size:13px;line-height:1.5}
.jv-dots{animation:jv-blink 1s steps(2) infinite}

/* System Readouts: Numbers win the contrast hierarchy (--num = crisp white) */
.jv-sys{flex:none}
.jv-sys dl{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;margin:12px 0 0;padding-top:12px;border-top:1px solid var(--line);font-size:12.5px}
.jv-sys dt{color:var(--muted);font:400 11px/1.6 var(--mono);letter-spacing:.08em}
.jv-sys dd{margin:0;text-align:right;color:var(--sec);font:400 12px/1.6 var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jv-sys dd.jv-num{color:var(--num);font-weight:500;font-variant-numeric:tabular-nums}

/* Bug Bounty / Findings functional severities */
.jv-sev-row{display:flex;flex-wrap:wrap;gap:6px;margin:2px 0 10px}
.jv-sev{font:500 10px/1 var(--mono);letter-spacing:.06em;text-transform:uppercase;padding:4px 8px;border-radius:3px;border:1px solid currentColor;white-space:nowrap}
.jv-finds{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;max-height:200px;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--line) transparent}
.jv-find{flex:none;display:grid;grid-template-columns:8px 1fr auto;align-items:center;gap:8px;font-size:12px}
.jv-find-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jv-find-target{color:var(--muted);font:11px/1.4 var(--mono);max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jv-sev-dot{width:7px;height:7px;border-radius:50%;background:currentColor}
.jv-sev-critical,.jv-sev-high{color:var(--err)}
.jv-sev-medium,.jv-sev-low{color:var(--warn)}
.jv-sev-info{color:var(--sec)}

/* Center Stage: Holographic Construct Core + Radial Ground-Plane Projection Grid */
.jv-core-wrap{position:relative;display:flex;flex-direction:column;align-items:center;gap:12px}
.jv-floor{
  position:absolute;left:50%;bottom:52px;transform:translateX(-50%);
  width:min(600px,64vw);height:132px;pointer-events:none;z-index:0;
  background:
    linear-gradient(90deg,transparent 0%,rgba(94,200,255,.26) 35%,rgba(139,233,255,.45) 50%,rgba(94,200,255,.26) 65%,transparent 100%) 50% 54%/100% 1px no-repeat,
    radial-gradient(ellipse 48% 24% at 50% 54%,rgba(94,200,255,.11) 0%,rgba(94,200,255,.04) 48%,transparent 76%),
    repeating-radial-gradient(ellipse 46% 20% at 50% 54%,transparent 0 22px,rgba(139,233,255,.075) 22px 23px);
  mask-image:radial-gradient(ellipse 50% 45% at 50% 54%,#000 30%,transparent 80%)}
.jv-core{position:relative;z-index:1;width:min(52vh,44vw,480px);aspect-ratio:1;padding:0;border:0;border-radius:50%;background:none;cursor:pointer}
.jv-rings{position:absolute;inset:0;width:100%;height:100%;fill:none;stroke:var(--acc);overflow:visible}
.jv-rings g{transform-origin:200px 200px;will-change:transform}
.jv-canvas{position:absolute;inset:0;width:100%;height:100%}
.jv-humanoid{position:absolute;inset:0;z-index:0;pointer-events:none}

/* Thin tracking-wide status caption + synced state dot */
.jv-status{position:relative;z-index:1;display:flex;align-items:center;gap:10px;font:400 11px/1 var(--mono);letter-spacing:.32em;text-transform:uppercase;color:var(--sec);transition:color .22s var(--ease)}
.jv-listening .jv-status,.jv-speaking .jv-status{color:var(--acc-hi)}
.jv-thinking .jv-status{color:var(--gold)}
.jv-dot{position:relative;width:6px;height:6px;border-radius:50%;background:var(--muted);transition:background-color .22s var(--ease),box-shadow .22s var(--ease),transform .22s var(--ease)}
.jv-idle .jv-dot{background:color-mix(in srgb,var(--acc) 65%,var(--muted));animation:jv-breathe 4s ease-in-out infinite}
.jv-listening .jv-dot{background:var(--acc-hi);box-shadow:0 0 10px var(--acc);animation:jv-pulse-ring 1.3s var(--ease) infinite}
.jv-thinking .jv-dot{background:var(--gold);box-shadow:0 0 10px var(--gold);animation:jv-pulse-ring .95s var(--ease) infinite}
.jv-speaking .jv-dot{background:var(--num);box-shadow:0 0 12px var(--acc-hi);animation:jv-pulse-ring 1.1s var(--ease) infinite}
@keyframes jv-breathe{0%,100%{opacity:.45;transform:scale(.92)}50%{opacity:.95;transform:scale(1.08)}}
@keyframes jv-pulse-ring{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(1.28)}}

/* Mode Controls: Projected light border + bloom on hover, NO opaque fill jump.
   Gold touchpoint #2: Pilot mode button carries restrained warm bronze-gold accent. */
.jv-mode-pills{position:relative;z-index:1;display:flex;gap:8px;flex-wrap:wrap;justify-content:center}
.jv-vis-pill{
  --pcol:var(--acc);
  display:inline-flex;align-items:center;gap:8px;height:34px;padding:0 14px;
  border-radius:4px;border:1px solid color-mix(in srgb,var(--pcol) 28%,var(--line));
  background:rgba(7,12,19,.68);color:var(--sec);
  font:400 11.5px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;cursor:pointer;
  transition:border-color .16s var(--ease),color .16s var(--ease),box-shadow .16s var(--ease),background-color .16s var(--ease)}
.jv-vis-pill:hover{
  color:var(--num);
  border-color:color-mix(in srgb,var(--pcol) 72%,transparent);
  box-shadow:0 0 14px color-mix(in srgb,var(--pcol) 20%,transparent),inset 0 0 8px color-mix(in srgb,var(--pcol) 8%,transparent)}
.jv-vis-pill:active{transform:scale(.98)}
.jv-vis-pill.jv-on{
  color:var(--num);
  border-color:var(--pcol);
  background:color-mix(in srgb,var(--pcol) 12%,rgba(7,12,19,.82));
  box-shadow:0 0 16px color-mix(in srgb,var(--pcol) 24%,transparent),inset 0 1px 0 color-mix(in srgb,var(--pcol) 35%,transparent)}
.jv-vis-pill-pilot{--pcol:var(--gold);border-color:color-mix(in srgb,var(--gold) 34%,var(--line))}

/* Vision & Humanoid modes */
.jv-vision-full{background:transparent}
.jv-vision-full .jv-grid,.jv-vision-full .jv-humanoid,.jv-vision-full .jv-floor{display:none}
.jv-vision-full .jv-stage{pointer-events:none;flex-direction:column;justify-content:flex-end;gap:12px;padding-bottom:16px}
.jv-vision-full .jv-stage>*{pointer-events:auto}
.jv-vision-full .jv-core,.jv-vision-full .jv-panel,.jv-vision-full .jv-right,.jv-vision-full .jv-live,.jv-vision-full .jv-diag,.jv-vision-full .jv-sub{display:none}
.jv-vision-full .jv-stage .jv-core-wrap{align-self:center;margin-bottom:8px}
.jv-vision-full .jv-status{background:rgba(5,8,12,.76);padding:6px 12px;border:1px solid var(--line);border-radius:4px}
.jv-vision-full .jv-captions{pointer-events:none}
.jv-vision-full .jv-vis-help{bottom:104px}
.jv-vision-mini>:not(.jv-vis){display:none!important}
.jv-captions{z-index:2;width:min(760px,86vw);display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none;text-align:center}
.jv-cap{margin:0;padding:8px 16px;border:1px solid var(--line);border-radius:4px;background:rgba(5,8,12,.78);color:var(--num);font-size:16px;line-height:1.45;
  max-height:5.6em;overflow:hidden;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical}
.jv-cap-user{font-size:13.5px;color:var(--sec)}
.jv-humanoid iframe{width:100%;height:100%;border:0;display:block}
.jv-look-humanoid .jv-grid,.jv-look-humanoid .jv-core,.jv-look-humanoid .jv-floor{display:none}
.jv-look-humanoid .jv-core-wrap{align-self:end;margin-bottom:8px}
.jv-look-humanoid{background:#03060a;--panel:rgba(7,12,18,.52)}

/* Collapsible panel body & live telemetry meters */
.jv-sum{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--sec);font-size:11.5px;font-family:var(--mono)}
.jv-sum-meters{display:flex;gap:12px;justify-content:flex-end}
.jv-body{display:grid;grid-template-rows:minmax(0,1fr);flex:1;min-height:0;opacity:1;margin-top:12px;transition:grid-template-rows .32s var(--ease),opacity .24s var(--ease),margin-top .32s var(--ease)}
.jv-body>*{min-height:0;overflow:hidden}
.jv-body>.jv-log-body{overflow-y:auto}
.jv-folded .jv-body{grid-template-rows:minmax(0,0fr);opacity:0;margin-top:0}
.jv-folded{padding:12px 16px}
.jv-folded:hover{border-color:color-mix(in srgb,var(--acc) 35%,transparent)}

.jv-meters{display:grid;grid-template-columns:1fr 1fr;gap:12px 16px}
.jv-meter:has(svg){grid-column:1/-1}
.jv-meter{display:grid;grid-template-columns:1fr auto;gap:6px 10px;align-items:baseline}
.jv-meter span{font:400 10.5px/1 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jv-meter b{font:500 13px/1 var(--mono);color:var(--num);font-variant-numeric:tabular-nums}
.jv-track{grid-column:1/-1;position:relative;height:4px;border-radius:1px;background:rgba(148,188,224,.10);overflow:hidden}
.jv-track::before{content:"";position:absolute;inset:0 auto 0 0;width:var(--v);background:var(--acc);transition:width .6s var(--ease)}
.jv-meter:has(svg) .jv-track{height:24px;background:rgba(148,188,224,.05);border:1px solid rgba(148,188,224,.08)}
.jv-meter:has(svg) .jv-track::before{display:none}
.jv-track svg{position:absolute;inset:0;width:100%;height:100%;fill:none;stroke:var(--acc-hi);stroke-width:1.15;vector-effect:non-scaling-stroke}
.jv-hot b{color:var(--warn)}
.jv-hot .jv-track::before{background:var(--warn)}

.jv-health{display:grid;grid-template-columns:64px 1fr;gap:12px;align-items:center;margin:12px 0 0;padding-top:12px;border-top:1px solid var(--line)}
.jv-health .jv-meters{grid-template-columns:1fr;gap:8px}
.jv-health .jv-meter{grid-template-columns:88px 1fr 40px;align-items:center;gap:8px}
.jv-health .jv-meter span{grid-column:1;grid-row:1;letter-spacing:.04em}
.jv-health .jv-meter b{grid-column:3;grid-row:1;text-align:right;font-size:11.5px}
.jv-health .jv-track{grid-column:2;grid-row:1;height:3px}

.jv-ring{position:relative;width:64px;aspect-ratio:1;display:grid;place-items:center;align-content:center}
.jv-ring svg{position:absolute;inset:0;transform:rotate(-90deg);fill:none;stroke-width:4}
.jv-ring .bg{stroke:rgba(148,188,224,.12)}
.jv-ring .fg{stroke:var(--acc);stroke-linecap:butt;transition:stroke-dasharray .8s var(--ease)}
.jv-ring.jv-hot .fg{stroke:var(--warn)}
.jv-ring b{font:500 16px/1 var(--mono);color:var(--num);font-variant-numeric:tabular-nums}
.jv-ring small{font-size:10px;color:var(--muted)}
.jv-ring span{font:400 8.5px/1.5 var(--mono);letter-spacing:.16em;text-transform:uppercase;color:var(--muted)}

.jv-checks{list-style:none;margin:12px 0 0;padding:0;display:grid;grid-template-columns:1fr 1fr;gap:6px 12px;max-height:190px;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--line) transparent}
.jv-checks li{display:flex;gap:6px;align-items:center;min-width:0;font-size:11px;color:var(--sec);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.jv-checks li span{flex:none;width:14px;height:14px;display:grid;place-items:center;border-radius:2px;font-size:9px;color:#04120b;background:var(--ok)}
.jv-checks li.bad{color:var(--num)}
.jv-checks li.bad span{background:var(--err);color:#fff}
.jv-test-passed{color:var(--ok)}
.jv-test-failed{color:var(--err)}

/* Now Feed */
.jv-now .jv-sum{display:flex;align-items:center;gap:8px;color:var(--sec)}
.jv-pulse{flex:none;width:6px;height:6px;border-radius:50%;background:var(--muted)}
.jv-pulse-listening,.jv-pulse-speaking{background:var(--acc-hi);box-shadow:0 0 8px var(--acc);animation:jv-blink 1.1s ease-in-out infinite}
.jv-pulse-thinking{background:var(--gold);box-shadow:0 0 8px var(--gold);animation:jv-blink .9s ease-in-out infinite}
.jv-activity{margin:0 0 10px;padding:8px 10px;border-left:1.5px solid var(--acc);background:rgba(94,200,255,.06);font-size:12px;line-height:1.5;color:var(--text)}
.jv-feed{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;max-height:196px;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--line) transparent}
.jv-feed li{flex:none;display:grid;grid-template-columns:1fr auto;gap:2px 8px;padding-left:10px;border-left:1px solid var(--line)}
.jv-feed li:first-child{border-left-color:var(--acc)}
.jv-feed b{font:500 10.5px/1.4 var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--sec)}
.jv-feed li:first-child b{color:var(--acc-hi)}
.jv-feed time{font:10.5px/1.4 var(--mono);font-variant-numeric:tabular-nums;color:var(--muted)}
.jv-feed span{grid-column:1/-1;font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

.jv-mini{display:flex;flex-direction:column;gap:4px;width:44px}
.jv-mini i{font:400 9.5px/1 var(--mono);font-style:normal;letter-spacing:.08em;color:var(--muted)}
.jv-mini b{position:relative;height:3px;background:rgba(148,188,224,.12);overflow:hidden}
.jv-mini b::before{content:"";position:absolute;inset:0 auto 0 0;width:var(--v);background:var(--acc);transition:width .6s var(--ease)}
.jv-hot.jv-mini b::before{background:var(--warn)}

/* Outer SVG Reticle Rings */
.r1{animation:jv-rot 140s linear infinite}
.r2{animation:jv-rot 56s linear infinite reverse}
.r3{animation:jv-rot 84s linear infinite}
.r4{animation:jv-rot 34s linear infinite reverse}
.jv-spin{opacity:0;transition:opacity .25s var(--ease)}
.jv-thinking .jv-spin{opacity:.85;stroke:var(--gold);animation:jv-rot 1.6s linear infinite}
.jv-thinking .r2,.jv-thinking .r4{animation-duration:10s}
.jv-idle .jv-rings{opacity:.28}
.jv-rings{transition:opacity .35s var(--ease);opacity:.48}
.jv-live{position:relative;z-index:1;min-height:1.5em;max-width:min(560px,80vw);margin:0;text-align:center;font-size:15px;color:var(--num)}

/* Bottom Command Bar: Matches corner-bracket + hairline HUD aesthetic */
.jv-bar{
  --brk:color-mix(in srgb,var(--acc) 55%,transparent);
  position:relative;z-index:1;display:flex;gap:8px;align-items:center;
  width:min(740px,calc(100% - 48px));margin:0 auto 20px;padding:8px;
  border:1px solid var(--line);border-radius:2px;
  background:var(--panel);backdrop-filter:blur(8px);
  transition:border-color .18s var(--ease),box-shadow .18s var(--ease)}
.jv-bar::before{
  content:"";position:absolute;inset:-1px;pointer-events:none;
  background:
    linear-gradient(var(--brk),var(--brk)) top left/8px 1.5px no-repeat,
    linear-gradient(var(--brk),var(--brk)) top left/1.5px 8px no-repeat,
    linear-gradient(var(--brk),var(--brk)) top right/8px 1.5px no-repeat,
    linear-gradient(var(--brk),var(--brk)) top right/1.5px 8px no-repeat,
    linear-gradient(var(--brk),var(--brk)) bottom left/8px 1.5px no-repeat,
    linear-gradient(var(--brk),var(--brk)) bottom left/1.5px 8px no-repeat,
    linear-gradient(var(--brk),var(--brk)) bottom right/8px 1.5px no-repeat,
    linear-gradient(var(--brk),var(--brk)) bottom right/1.5px 8px no-repeat}
.jv-bar:focus-within{--brk:var(--acc-hi);border-color:color-mix(in srgb,var(--acc) 42%,transparent);box-shadow:0 0 18px rgba(94,200,255,.10)}
.jv-bar input{flex:1;min-width:0;height:40px;padding:0 12px;border:0;background:transparent;color:var(--num);font:400 14.5px/1 var(--sans)}
.jv-bar input::placeholder{color:var(--muted)}
.jv-bar input:focus-visible{outline:none}
.jv-mic{
  display:grid;place-items:center;width:40px;height:40px;border-radius:4px;
  border:1px solid var(--line);background:transparent;color:var(--sec);cursor:pointer;
  transition:border-color .16s var(--ease),color .16s var(--ease),box-shadow .16s var(--ease),background-color .16s var(--ease)}
.jv-mic:hover{color:var(--num);border-color:color-mix(in srgb,var(--acc) 62%,transparent);box-shadow:0 0 12px color-mix(in srgb,var(--acc) 18%,transparent)}
.jv-mic.on{color:var(--acc-hi);border-color:var(--acc);background:color-mix(in srgb,var(--acc) 14%,transparent);box-shadow:0 0 16px color-mix(in srgb,var(--acc) 26%,transparent)}

/* Tools Popover */
.jv-tools{position:absolute;bottom:calc(100% + 8px);left:0;right:0;max-height:min(400px,50vh);overflow-y:auto;padding:12px 16px;border:1px solid var(--line);border-radius:4px;background:#070d15;z-index:9;text-align:left}
.jv-tools h3{margin:12px 0 4px;font:500 10.5px/1 var(--mono);letter-spacing:.16em;text-transform:uppercase;color:var(--acc)}
.jv-tools section:first-of-type h3{margin-top:4px}
.jv-tools section>div{display:flex;align-items:center;gap:10px}
.jv-tools section>div>button{flex:1;min-width:0;display:flex;gap:10px;align-items:baseline;padding:6px 8px;border:0;border-radius:3px;background:transparent;color:var(--text);text-align:left;cursor:pointer;transition:background-color .14s var(--ease)}
.jv-tools section>div>button:hover:not(:disabled),.jv-tools section>div>button:focus-visible{background:var(--raised)}
.jv-tools b{flex:none;font:500 12.5px/1.4 var(--mono);color:var(--num)}
.jv-tools span{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:12px;color:var(--sec)}
.jv-tools .off{opacity:.45}
.jv-tools input[type=checkbox]{flex:none;width:16px;height:16px;accent-color:var(--acc)}

/* Drawers, Modals & Settings */
.jv-scrim{position:fixed;inset:0;background:rgba(2,5,9,.62);display:flex;justify-content:flex-end;z-index:10;animation:jv-fade .18s var(--ease)}
.jv-drawer{width:min(384px,100%);height:100%;overflow-y:auto;display:flex;flex-direction:column;gap:16px;padding:20px 24px;background:#070c13;border-left:1px solid var(--line);animation:jv-slide .24s var(--ease)}
.jv-drawer-head{display:flex;justify-content:space-between;align-items:center;padding-bottom:12px;border-bottom:1px solid var(--line)}
.jv-actions{width:min(520px,100%)}
.jv-actions ol{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.jv-actions li{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:1px solid var(--line);border-radius:4px;background:var(--raised);font-size:12.5px;line-height:1.45;color:var(--sec);overflow-wrap:anywhere}
.jv-actions li div{display:flex;justify-content:space-between;gap:8px}
.jv-actions b{color:var(--acc-hi);font:500 12px/1.4 var(--mono)}
.jv-actions time{font:11px/1.4 var(--mono);color:var(--muted);font-variant-numeric:tabular-nums}
.jv-actions code{font:11.5px/1.4 var(--mono);color:var(--num)}
.jv-mem-form{display:flex;gap:8px;align-items:center}
.jv-mem-form input{flex:1;min-width:0;height:38px;padding:0 10px;border:1px solid var(--line);border-radius:4px;background:var(--raised);color:var(--num);font:400 13px/1 var(--sans)}
.jv-mem-row>div{align-items:flex-start}
.jv-mem-row span{color:var(--num)}
.jv-mem-del{flex:none;display:grid;place-items:center;width:28px;height:28px;border:1px solid transparent;border-radius:4px;background:transparent;color:var(--muted);cursor:pointer;transition:color .14s var(--ease),border-color .14s var(--ease)}
.jv-mem-del:hover{color:var(--err);border-color:color-mix(in srgb,var(--err) 45%,transparent)}
.jv-drawer h2{margin:0;font:500 12px/1 var(--mono);letter-spacing:.22em;text-transform:uppercase;color:var(--acc-hi)}
.jv-drawer label,.jv-drawer fieldset{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;border:0;font-size:13px;color:var(--sec)}
.jv-drawer legend{margin-bottom:8px;font:500 11px/1 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
.jv-drawer output{float:right;color:var(--num);font-family:var(--mono);font-variant-numeric:tabular-nums}
.jv-drawer select,.jv-drawer label>input:not([type]){height:40px;padding:0 12px;border:1px solid var(--line);border-radius:4px;background:var(--raised);color:var(--text);font:400 13.5px/1 var(--sans)}
.jv-drawer input[type=range]{accent-color:var(--acc);height:24px}
.jv-check{flex-direction:row!important;align-items:center;gap:12px!important;min-height:40px;color:var(--text)!important}
.jv-check input{width:18px;height:18px;accent-color:var(--acc)}
.jv-swatches{display:flex;gap:10px;flex-wrap:wrap}
.jv-swatches button{width:36px;height:36px;border-radius:4px;border:1.5px solid transparent;background:var(--sw);cursor:pointer;transition:transform .14s var(--ease),border-color .14s var(--ease)}
.jv-swatches button.on{border-color:var(--num)}
.jv-reset{height:40px;padding:0 14px;border:1px solid var(--line);border-radius:4px;background:transparent;color:var(--sec);font:400 13px/1 var(--sans);cursor:pointer;transition:border-color .16s var(--ease),color .16s var(--ease),box-shadow .16s var(--ease)}
.jv-reset:hover:not(:disabled){color:var(--num);border-color:color-mix(in srgb,var(--acc) 58%,transparent);box-shadow:0 0 12px color-mix(in srgb,var(--acc) 16%,transparent)}

/* Support Bill & Tour */
.jv-panel.jv-bill{position:relative;display:grid;grid-template-columns:minmax(0,340px) minmax(0,1fr);gap:40px;align-items:center;width:min(900px,calc(100% - 32px));max-height:calc(100% - 32px);overflow-y:auto;padding:36px 40px;color:var(--text)}
.jv-bill-x{position:absolute;top:12px;right:12px;z-index:1}
.jv-receipt{--z:7px;background:#f4f1ea;color:#182028;font:13px/1.6 var(--mono);padding:24px 24px 32px;transform:rotate(-1.5deg);-webkit-mask:conic-gradient(from -45deg at bottom,#0000,#000 1deg 89deg,#0000 90deg) 50%/calc(2*var(--z)) 100%;mask:conic-gradient(from -45deg at bottom,#0000,#000 1deg 89deg,#0000 90deg) 50%/calc(2*var(--z)) 100%}
.jv-receipt b{display:block;text-align:center;font-size:20px;letter-spacing:.24em;margin-right:-.24em}.jv-receipt p{margin:0;text-align:center}
.jv-receipt dl{margin:12px 0 0;padding-top:12px;border-top:1.5px dashed #9aa5b1}.jv-receipt dl div{display:flex;justify-content:space-between;gap:12px}.jv-receipt dd{margin:0;font-variant-numeric:tabular-nums}
.jv-receipt .jv-owe{font-size:22px;font-weight:600;margin-bottom:6px}
.jv-bill-ask{display:flex;flex-direction:column;gap:14px;min-width:0}.jv-bill .jv-bill-ask h2{margin:0;font:500 28px/1.18 var(--sans);letter-spacing:-.02em;text-transform:none;color:var(--num);text-wrap:balance}
.jv-bill-ask p{margin:0;font-size:14.5px;color:var(--sec);overflow-wrap:anywhere}
.jv-tips{display:flex;gap:8px}.jv-tips button{flex:1;min-width:0;padding:10px 4px;border:1px solid var(--line);border-radius:4px;background:none;color:var(--num);font:500 18px var(--mono);font-variant-numeric:tabular-nums;cursor:pointer;transition:border-color .16s var(--ease),box-shadow .16s var(--ease)}
.jv-tips button:hover{border-color:color-mix(in srgb,var(--acc) 58%,transparent)}
.jv-tips small{display:block;font:400 11.5px var(--sans);color:var(--sec)}.jv-tips button:first-child small{height:17px;line-height:17px}
.jv-tips [aria-pressed=true]{border-color:var(--acc);background:color-mix(in srgb,var(--acc) 14%,transparent)}
.jv-bill-free{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding-top:14px;border-top:1px solid var(--line)}
.jv-bill .jv-reset{display:inline-flex;align-items:center;justify-content:center;padding:0 16px;font-size:13px;text-decoration:none;color:var(--text)}
.jv-pay{display:flex;gap:16px;align-items:center}.jv-pay>div{display:flex;flex-direction:column;align-items:flex-start;gap:10px;min-width:0}
.jv-hint a{color:var(--acc-hi)}.jv-later{align-self:flex-start;padding:0;background:none;border:none;color:var(--muted);text-decoration:underline dotted;cursor:pointer;font:inherit;font-size:13px}
@media(max-width:720px){.jv-panel.jv-bill{grid-template-columns:minmax(0,1fr);gap:12px;padding:16px}.jv-receipt{width:calc(100% - 48px);padding:12px 16px 20px;font-size:11px}}

.jv-tour-scrim{justify-content:center;align-items:center;z-index:20;background:rgba(2,5,9,.7)}
.jv-tour{width:min(560px,calc(100% - 32px));max-height:calc(100% - 48px);overflow-y:auto;gap:12px;padding:24px 28px;font-size:14.5px;line-height:1.55;color:var(--text)}
.jv-tour h2{margin:0;font:500 13px/1.2 var(--mono);letter-spacing:.22em;text-transform:uppercase;color:var(--acc-hi)}
.jv-tour p,.jv-tour ul{margin:0;color:var(--sec)}
.jv-tour ul{padding-left:20px;display:flex;flex-direction:column;gap:6px}
.jv-tour b{color:var(--num);font-weight:500}
.jv-tour kbd{padding:1px 6px;border:1px solid var(--line);border-radius:3px;font:11.5px var(--mono);color:var(--num);background:var(--raised)}
.jv-tour-dots{display:flex;gap:6px}
.jv-tour-dots span{width:24px;height:3px;border-radius:1px;background:var(--line)}
.jv-tour-dots .done{background:color-mix(in srgb,var(--acc) 50%,transparent)}
.jv-tour-dots .on{background:var(--acc)}
.jv-tour-count{color:var(--muted);font:11.5px var(--mono)}
.jv-tour-foot{display:flex;gap:8px;margin-top:8px}
.jv-tour-foot span{flex:1}
.jv-tour .jv-reset{padding:0 16px}
.jv-go{border-color:var(--acc)!important;color:var(--num)!important;background:color-mix(in srgb,var(--acc) 14%,transparent)!important}
.jv-go:disabled{opacity:.4;cursor:default}
.jv-skills{margin:0;display:flex;flex-direction:column;gap:8px}
.jv-skills div{display:grid;grid-template-columns:132px 1fr;gap:12px}
.jv-skills dt{color:var(--acc);font:500 11.5px/1.6 var(--mono);letter-spacing:.06em;text-transform:uppercase}
.jv-skills dd{margin:0;color:var(--sec);font-size:13.5px;line-height:1.45}
.jv-skills small{display:block;color:var(--text);font-size:12.5px}
.jv-voice{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.jv-voice li{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:10px 12px;border:1px solid var(--line);border-radius:4px;background:var(--raised)}
.jv-voice li.next{border-color:color-mix(in srgb,var(--acc) 55%,transparent)}
.jv-voice li.rec{border-color:var(--acc);box-shadow:0 0 14px color-mix(in srgb,var(--acc) 22%,transparent)}
.jv-voice li.ok .jv-icon{color:var(--ok)}

/* Tooltips */
.jv-tip{position:relative;display:inline-flex}
.jv-tip-bubble{position:absolute;z-index:60;left:50%;bottom:calc(100% + 8px);transform:translateX(-50%) translateY(4px);width:max-content;max-width:260px;padding:8px 12px;border:1px solid var(--line-hi);border-radius:4px;background:#070d15;color:var(--text);font:400 12.5px/1.45 var(--sans);letter-spacing:0;text-transform:none;text-align:left;white-space:normal;pointer-events:none;opacity:0;visibility:hidden;transition:opacity .15s var(--ease),transform .15s var(--ease),visibility .15s;box-shadow:0 8px 24px rgba(0,0,0,.55)}
.jv-tip:hover>.jv-tip-bubble,.jv-tip:has(:focus-visible)>.jv-tip-bubble{opacity:1;visibility:visible;transform:translateX(-50%) translateY(0)}
.jv-tip-bottom>.jv-tip-bubble{top:calc(100% + 8px);bottom:auto;transform:translateX(-50%) translateY(-4px)}
.jv-tip-bottom:hover>.jv-tip-bubble,.jv-tip-bottom:has(:focus-visible)>.jv-tip-bubble{transform:translateX(-50%) translateY(0)}
.jv-tip-left>.jv-tip-bubble{left:auto;right:calc(100% + 8px);top:50%;bottom:auto;transform:translateX(4px) translateY(-50%)}
.jv-tip-left:hover>.jv-tip-bubble,.jv-tip-left:has(:focus-visible)>.jv-tip-bubble{transform:translateX(0) translateY(-50%)}
.jv-tip-right>.jv-tip-bubble{left:calc(100% + 8px);top:50%;bottom:auto;transform:translateX(-4px) translateY(-50%)}
.jv-tip-right:hover>.jv-tip-bubble,.jv-tip-right:has(:focus-visible)>.jv-tip-bubble{transform:translateX(0) translateY(-50%)}
.jv-drawer label{position:relative}
.jv-drawer .jv-tip{display:flex;flex-direction:column;gap:8px;position:static}
.jv-drawer .jv-check .jv-tip{flex-direction:row;align-items:center;gap:12px}
.jv-drawer .jv-tip-bubble{max-width:240px}
.jv-voice-line{flex:1;min-width:0;color:var(--text)}
.jv-voice-rec{width:100%;color:var(--acc-hi);animation:jv-blink 1s infinite}
.jv-voice-actions{display:flex;gap:8px}
.jv-voice-wait{margin:0;color:var(--sec);font-size:13.5px;line-height:1.45}
.jv-voice-status{min-height:1.5em;color:var(--num)!important}
.jv .jv-error{--color-text:var(--text);--color-text-secondary:var(--sec);--color-bg-tertiary:var(--raised);--color-border:var(--line)}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
@keyframes jv-rot{to{transform:rotate(360deg)}}
@keyframes jv-blink{50%{opacity:.35}}
@keyframes jv-fade{from{opacity:0;transform:translateY(-2px)}to{opacity:1;transform:none}}
@keyframes jv-slide{from{transform:translateX(24px);opacity:0}}
@media (max-width:1023px){
  .jv-stage{flex-direction:column;padding:0 16px;gap:8px}
  .jv-right{display:none}
  .jv-log{position:static;order:2;width:100%;max-height:28vh}
  .jv-core{width:min(70vw,46vh)}
  .jv-clock{display:none}
}
@media (prefers-reduced-motion:reduce){
  .jv-rings g,.jv-dots,.jv-dot,.jv-line{animation:none!important}
  .jv-scrim,.jv-drawer{animation:none}
}
`;
