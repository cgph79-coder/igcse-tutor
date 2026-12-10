/**
 * Voice: the browser's own speech recognition (talk instead of type) and speech synthesis
 * (replies read aloud). Nothing here talks to our Worker: what he says becomes text in the
 * message box and goes through the normal chat route, privacy filter and safety checks.
 *
 * Note: browsers may send the audio to their own speech service (Google in Chrome, Apple in
 * Safari) to turn it into text. Speech synthesis runs on the device.
*/

import { prefs } from "./storage";

// ---------------- text → something sensible to say ----------------

const LATEX_WORDS: [RegExp, string][] = [
  [/\\(?:d|t)?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, " $1 over $2 "],
  [/\\sqrt\s*\[([^\]]*)\]\s*\{([^{}]*)\}/g, " the $1 root of $2 "],
  [/\\sqrt\s*\{([^{}]*)\}/g, " the square root of $1 "],
  [/\\(?:text|mathrm|mathbf|textbf|operatorname)\s*\{([^{}]*)\}/g, "$1"],
  [/\^\s*(?:2|\{\s*2\s*\})(?!\d)/g, " squared "],
  [/\^\s*(?:3|\{\s*3\s*\})(?!\d)/g, " cubed "],
  [/\^\s*\{?\s*\\circ\s*\}?/g, " degrees "],
  [/\^\s*\{\s*-\s*1\s*\}/g, " to the minus 1 "],
  [/\^\s*\{([^{}]*)\}/g, " to the power $1 "],
  [/\^\s*(-?\w)/g, " to the power $1 "],
  [/_\s*\{([^{}]*)\}/g, " $1 "],
  [/_\s*(\w)/g, " $1 "],
  [/\\times|\\cdot/g, " times "],
  [/\\div/g, " divided by "],
  [/\\pm/g, " plus or minus "],
  [/\\(?:le|leq|leqslant)\b/g, " is less than or equal to "],
  [/\\(?:ge|geq|geqslant)\b/g, " is greater than or equal to "],
  [/\\(?:ne|neq)\b/g, " is not equal to "],
  [/\\approx/g, " is approximately "],
  [/\\(?:rightarrow|to|longrightarrow|Rightarrow)\b/g, " gives "],
  [/\\rightleftharpoons/g, " is in equilibrium with "],
  [/\\infty/g, " infinity "],
  [/\\Delta/g, " delta "],
  [/\\(alpha|beta|gamma|delta|theta|lambda|mu|pi|rho|sigma|omega|phi)\b/g, " $1 "],
  [/\\(sin|cos|tan|ln|log)\b/g, " $1 "],
  [/\\int/g, " the integral of "],
  [/\\sum/g, " the sum of "],
  [/\\[a-zA-Z]+/g, " "],
  [/[{}]/g, ""],
  [/(\w)\s*=\s*/g, "$1 equals "],
  [/\s+-\s+/g, " minus "],
  [/\s*\+\s*/g, " plus "],
  [/</g, " is less than "],
  [/>/g, " is greater than "],
];

function speakMaths(tex: string): string {
  let t = tex;
  for (const [re, rep] of LATEX_WORDS) t = t.replace(re, rep);
  return ` ${t} `;
}

/** Turn a tutor reply (Markdown + LaTeX) into plain sentences that sound right when read aloud. */
export function speakable(src: string): string {
  let t = src;
  t = t.replace(/\[\[[^\]]*\]\]?/g, " "); // score tag (and any partial one)
  t = t.replace(/```[\s\S]*?(?:```|$)/g, " (The code is on screen.) ");
  t = t.replace(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$([^$\n]+?)\$/g, (_m, a, b, c, d) =>
    speakMaths(a ?? b ?? c ?? d ?? ""),
  );
  t = t.replace(/`([^`]*)`/g, "$1");
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  t = t.replace(/^\s{0,3}#{1,6}\s*/gm, "");
  t = t.replace(/^\s*>\s?/gm, "");
  t = t.replace(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/gm, (_m, item: string) => (/[.!?:]$/.test(item.trim()) ? item : `${item}.`));
  t = t.replace(/^\s*\|?\s*:?-{2,}.*$/gm, ""); // table divider rows
  t = t.replace(/\s*\|\s*/g, ", ");
  t = t.replace(/(\*\*|__|\*|_|~~)(?=\S)([\s\S]*?\S)\1/g, "$2");
  t = t.replace(/[*_~#]/g, "");
  t = t.replace(/✓|✔|✅/g, " correct. ").replace(/✗|✘|❌/g, " not quite. ");
  t = t.replace(/→|⇒|⟶/g, " gives ").replace(/⇌/g, " is in equilibrium with ");
  t = t.replace(/≈/g, " approximately ").replace(/≤/g, " less than or equal to ").replace(/≥/g, " greater than or equal to ");
  t = t.replace(/°C/g, " degrees Celsius").replace(/°/g, " degrees");
  t = t.replace(/\p{Extended_Pictographic}️?/gu, " ");
  t = t.replace(/\s*\n\s*/g, " ").replace(/\s+([,.!?;:])/g, "$1").replace(/,\s*,/g, ",").replace(/\s{2,}/g, " ");
  return t.trim();
}

/**
 * Where it's safe to cut a reply that is still arriving: the end of the last whole sentence
 * or paragraph that is outside maths and code. Returns 0 if there is no such place yet.
 */
export function lastSafeCut(text: string, from = 0): number {
  let dollars = 0;
  let inFence = false;
  let cut = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith("```", i)) {
      inFence = !inFence;
      i += 2;
      continue;
    }
    if (inFence) continue;
    const ch = text[i];
    if (ch === "\\" && text[i + 1] === "$") {
      i++;
      continue;
    }
    if (ch === "$") dollars++;
    if (dollars % 2 !== 0 || i < from) continue;
    const next = text[i + 1];
    if (next === undefined) continue; // we don't know yet how it ends
    if (ch === "\n" || (/[.!?]/.test(ch) && /\s/.test(next))) cut = i + 1;
  }
  return cut;
}

/** Split text into pieces short enough that speech engines don't cut them off (Chrome stops at ~15s). */
export function chunkForSpeech(text: string, max = 220): string[] {
  const sentences = text.match(/[^.!?]+(?:[.!?]+|$)/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
  const out: string[] = [];
  let cur = "";
  for (const s of sentences) {
    if (s.length > max) {
      if (cur) out.push(cur);
      cur = "";
      for (const part of s.split(/(?<=[,;:])\s+/)) {
        if (cur && cur.length + part.length + 1 > max) {
          out.push(cur);
          cur = part;
        } else cur = cur ? `${cur} ${part}` : part;
      }
      continue;
    }
    if (cur && cur.length + s.length + 1 > max) {
      out.push(cur);
      cur = s;
    } else cur = cur ? `${cur} ${s}` : s;
  }
  if (cur) out.push(cur);
  return out;
}

// ---------------- speaking ----------------

const synth: SpeechSynthesis | undefined = typeof window !== "undefined" ? window.speechSynthesis : undefined;
export const canSpeak = Boolean(synth && typeof SpeechSynthesisUtterance !== "undefined");

/** The bits of a speech voice we use (so the choosing logic can be tested without a browser). */
export interface VoiceLike {
  name: string;
  lang: string;
  voiceURI: string;
  default?: boolean;
}

export interface VoiceOption {
  id: string;
  label: string;
  /** Best guess at the most natural-sounding ones (higher is better). */
  quality: number;
}

// Joke and very robotic voices that come with Apple devices; not offered.
const NOVELTY =
  /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox|Junior|Ralph|Fred|Kathy|Eddy|Flo|Grandma|Grandpa|Reed|Rocko|Sandy|Shelley)\b/i;

const ACCENTS: Record<string, string> = {
  GB: "UK", US: "US", AU: "Australian", IE: "Irish", IN: "Indian", ZA: "South African", NZ: "New Zealand", CA: "Canadian", SG: "Singapore",
};

function accent(lang: string) {
  const region = lang.split(/[-_]/)[1]?.toUpperCase() ?? "";
  return ACCENTS[region] ?? (region || "English");
}

/** Apple marks a downloaded voice's quality in its id, e.g. com.apple.voice.premium.en-GB.Malcolm, not always in its name. */
function appleTier(v: VoiceLike): "Premium" | "Enhanced" | null {
  if (/\.premium\./i.test(v.voiceURI) || /premium/i.test(v.name)) return "Premium";
  if (/\.enhanced\./i.test(v.voiceURI) || /enhanced/i.test(v.name)) return "Enhanced";
  return null;
}

function quality(v: VoiceLike) {
  const tier = appleTier(v);
  return (
    (tier === "Premium" || /natural|neural/i.test(v.name) ? 5 : tier === "Enhanced" ? 4 : 0) +
    (/google/i.test(v.name) ? 2 : 0) +
    (v.default ? 1 : 0)
  );
}

/** A short, readable name: "Microsoft Sonia Online (Natural) - English (United Kingdom)" → "Sonia (Natural)". */
function shortName(v: VoiceLike) {
  let name = v.name
    .replace(/\s+-\s+English.*$/i, "")
    .replace(/\s*\((?:English|en)[^)]*\)\s*$/i, "")
    .replace(/^Microsoft\s+/i, "")
    .replace(/\s+Online\b/i, "")
    .trim();
  const tier = appleTier(v);
  if (tier && !name.toLowerCase().includes(tier.toLowerCase())) name += ` (${tier})`;
  return name;
}

/** English voices worth offering, UK first and the most natural-sounding first within each accent. */
export function voiceOptions(voices: VoiceLike[]): VoiceOption[] {
  const english = voices.filter((v) => /^en([-_]|$)/i.test(v.lang));
  const real = english.filter((v) => !NOVELTY.test(v.name));
  const pool = real.length ? real : english;
  const seen = new Set<string>();
  return pool
    .filter((v) => (seen.has(v.voiceURI) ? false : (seen.add(v.voiceURI), true)))
    .sort((a, b) => {
      const uk = Number(/[-_]GB$/i.test(b.lang)) - Number(/[-_]GB$/i.test(a.lang));
      if (uk) return uk;
      const acc = accent(a.lang).localeCompare(accent(b.lang));
      if (acc) return acc;
      return quality(b) - quality(a) || a.name.localeCompare(b.name);
    })
    .map((v) => {
      return { id: v.voiceURI, label: `${shortName(v)} (${accent(v.lang)})${quality(v) >= 4 ? " ★" : ""}`, quality: quality(v) };
    });
}

/** The voice to use: his choice if it's still on the device, otherwise the best UK one. */
export function chooseVoice<T extends VoiceLike>(voices: T[], chosenId: string | null): T | null {
  if (chosenId) {
    const chosen = voices.find((v) => v.voiceURI === chosenId);
    if (chosen) return chosen;
  }
  const best = voiceOptions(voices)[0];
  if (!best) return null;
  return voices.find((v) => v.voiceURI === best.id) ?? null;
}

let voice: SpeechSynthesisVoice | null = null;
let voiceId: string | null = prefs.get("voice");
let rate = Number(prefs.get("voiceRate")) || 1;
const voiceListeners = new Set<() => void>();

function pickVoice() {
  if (!synth) return;
  voice = chooseVoice(synth.getVoices(), voiceId);
  for (const cb of voiceListeners) cb();
}
if (synth) {
  pickVoice();
  synth.addEventListener?.("voiceschanged", pickVoice);
}

/** The voices he can choose from right now (the list can arrive a moment after the page loads). */
/** Voices he can choose from right now: the AI voices (if on), then the device's own. */
export function availableVoices(): VoiceOption[] {
  return [...aiVoiceOptions(), ...(synth ? voiceOptions(synth.getVoices()) : [])];
}

/** Run cb whenever the device's list of voices changes. Returns a function that stops it. */
export function onVoicesChanged(cb: () => void): () => void {
  voiceListeners.add(cb);
  return () => voiceListeners.delete(cb);
}

/** Choose a voice by id; null goes back to picking automatically. Remembered on this device. */
export function setVoice(id: string | null) {
  voiceId = id;
  prefs.set("voice", id);
  pickVoice();
}

export const RATES = [
  { value: 0.85, label: "Slower" },
  { value: 1, label: "Normal" },
  { value: 1.15, label: "Faster" },
] as const;

export function currentRate() {
  return rate;
}

export function setRate(r: number) {
  rate = r;
  prefs.set("voiceRate", String(r));
}

/** Say a short sample in the current voice and speed. */
export function testVoice() {
  primeSpeech();
  startSpeaking().finish("Hi! This is how I'll sound when I read out my replies. Now you explain something to me.");
}

// ---------------- the AI voice (Orpheus on Groq, through the Worker) ----------------

/** Voice ids for AI voices are "ai:<name>"; everything else is a device voice. */
export const AI_PREFIX = "ai:";
type AiFetcher = (text: string, voice: string) => Promise<ArrayBuffer>;
let aiFetcher: AiFetcher | null = null;
let aiVoices: string[] = [];

/** Turn the AI voice on (with the Worker call that makes the audio and its voices) or off (null). */
export function configureAiVoice(fetcher: AiFetcher | null, voices: string[] = []) {
  aiFetcher = fetcher && voices.length ? fetcher : null;
  aiVoices = aiFetcher ? voices : [];
  for (const cb of voiceListeners) cb();
}

/** When the AI voice last failed: after a failure the device voice is used for a while, to avoid delays. */
let aiFailedAt = 0;
const AI_RETRY_MS = 5 * 60 * 1000;

/** The AI voice to use now, or null for the device's own voice. With no choice made, AI is the default. */
export function currentAiVoice(): string | null {
  if (!aiFetcher || Date.now() - aiFailedAt < AI_RETRY_MS) return null;
  if (voiceId?.startsWith(AI_PREFIX)) {
    const name = voiceId.slice(AI_PREFIX.length);
    return aiVoices.includes(name) ? name : aiVoices[0];
  }
  return voiceId ? null : aiVoices[0];
}

/** The AI voices on offer, for the picker. */
export function aiVoiceOptions(): VoiceOption[] {
  return aiVoices.map((v) => ({ id: AI_PREFIX + v, label: `${v[0].toUpperCase()}${v.slice(1)} (AI voice, US) ★★`, quality: 9 }));
}

let playCtx: AudioContext | null = null;

let primed = false;
/** iPhones only allow sound that starts from a tap; call this from a tap to unlock speech and audio. */
export function primeSpeech() {
  if (typeof AudioContext !== "undefined") {
    playCtx ??= new AudioContext();
    if (playCtx.state === "suspended") void playCtx.resume().catch(() => {});
  }
  if (!synth || primed) return;
  primed = true;
  const u = new SpeechSynthesisUtterance(" ");
  u.volume = 0;
  synth.speak(u);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Fetch and decode one piece of AI speech; null if anything goes wrong (the device voice is used instead). */
async function fetchAiAudio(text: string, voiceName: string): Promise<AudioBuffer | null> {
  if (!aiFetcher || typeof AudioContext === "undefined") return null;
  try {
    playCtx ??= new AudioContext();
    const data = await Promise.race([aiFetcher(text, voiceName), sleep(10000).then(() => null)]);
    return data ? await playCtx.decodeAudioData(data) : null;
  } catch {
    return null;
  }
}

interface SpeechItem {
  text: string;
  /** Say this in the AI voice (otherwise the device voice). */
  ai: boolean;
  /** The AI audio, once its fetch has started. */
  audio?: Promise<AudioBuffer | null>;
}

/** How many sentences of AI speech to fetch ahead of the one playing, so there are no gaps. */
const PREFETCH = 2;

/**
 * Reads one reply aloud, sentence by sentence as it streams in, in the AI voice if it's on
 * (fetching the next sentences while one plays) or the device's own voice.
 * feed() with the text so far; finish() with the whole reply. onIdle runs once everything is said.
 */
export class ReplySpeaker {
  private spokenTo = 0;
  private queue: SpeechItem[] = [];
  private playing = false;
  private finished = false;
  private stopped = false;
  private source: AudioBufferSourceNode | null = null;
  private aiFailed = false;
  private readonly aiVoice = currentAiVoice();

  constructor(private onIdle?: () => void) {}

  feed(text: string) {
    if (this.stopped) return;
    const cut = lastSafeCut(text, this.spokenTo);
    if (cut > this.spokenTo) {
      this.say(text.slice(this.spokenTo, cut));
      this.spokenTo = cut;
    }
  }

  finish(text: string) {
    if (this.stopped) return;
    this.say(text.slice(this.spokenTo));
    this.spokenTo = text.length;
    this.finished = true;
    this.checkIdle();
  }

  stop() {
    this.stopped = true;
    this.finished = true;
    this.queue = [];
    try {
      this.source?.stop();
    } catch {
      /* already stopped */
    }
    synth?.cancel();
  }

  get active() {
    return !this.stopped && (this.playing || this.queue.length > 0 || !this.finished);
  }

  private get useAi() {
    return Boolean(this.aiVoice) && !this.aiFailed;
  }

  private say(raw: string) {
    // The AI voice takes at most 200 characters at a time.
    const ai = this.useAi;
    for (const text of chunkForSpeech(speakable(raw), ai ? 190 : 220)) this.queue.push({ text, ai });
    this.pump();
  }

  /** Start fetching the next few AI sentences, and play the next one if nothing is playing. */
  private pump() {
    if (this.stopped) return;
    for (let i = 0; i < Math.min(PREFETCH, this.queue.length); i++) {
      const item = this.queue[i];
      if (item.ai && !item.audio && this.aiVoice) {
        if (this.aiFailed) {
          item.ai = false; // the AI voice just failed: say the rest in the device voice
          continue;
        }
        item.audio = fetchAiAudio(item.text, this.aiVoice).then((buf) => {
          if (!buf) {
            this.aiFailed = true;
            aiFailedAt = Date.now();
          }
          return buf;
        });
      }
    }
    if (!this.playing && this.queue.length) void this.playNext();
  }

  private async playNext() {
    this.playing = true;
    const item = this.queue[0];
    if (item.ai && !item.audio && this.aiFailed) item.ai = false;
    const buf = item.ai && item.audio ? await item.audio : null;
    if (this.stopped) return;
    this.queue.shift();
    this.pump(); // fetch ahead while this one plays
    if (buf && (await this.ready())) await this.playBuffer(buf);
    else await this.speakDevice(item.text);
    this.playing = false;
    if (this.stopped) return;
    if (this.queue.length) this.pump();
    else this.checkIdle();
  }

  private async ready() {
    if (!playCtx) return false;
    if (playCtx.state !== "running") await Promise.race([playCtx.resume().catch(() => {}), sleep(300)]);
    return playCtx.state === "running";
  }

  private playBuffer(buf: AudioBuffer) {
    return new Promise<void>((resolve) => {
      const src = playCtx!.createBufferSource();
      src.buffer = buf;
      src.connect(playCtx!.destination);
      src.onended = () => resolve();
      this.source = src;
      src.start();
    });
  }

  private speakDevice(text: string) {
    return new Promise<void>((resolve) => {
      if (!synth || this.stopped) return resolve();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = voice?.lang ?? "en-GB";
      if (voice) u.voice = voice;
      u.rate = rate;
      u.onend = () => resolve();
      u.onerror = () => resolve();
      synth.speak(u);
    });
  }

  private checkIdle() {
    if (this.finished && !this.playing && this.queue.length === 0 && !this.stopped) {
      this.stopped = true;
      this.onIdle?.();
    }
  }
}

let current: ReplySpeaker | null = null;

/** Start reading a reply aloud, stopping anything already being read. */
export function startSpeaking(onIdle?: () => void): ReplySpeaker {
  stopSpeaking();
  current = new ReplySpeaker(onIdle);
  return current;
}

export function stopSpeaking() {
  current?.stop();
  current = null;
  synth?.cancel();
}

export function isSpeaking() {
  return Boolean(current?.active);
}

// ---------------- listening ----------------

interface RecognitionResult {
  isFinal: boolean;
  0: { transcript: string };
}
interface RecognitionEvent {
  resultIndex: number;
  results: { length: number; [i: number]: RecognitionResult };
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: RecognitionEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionCtor = new () => Recognition;

const Ctor: RecognitionCtor | undefined =
  typeof window !== "undefined"
    ? ((window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor }).SpeechRecognition ??
      (window as unknown as { webkitSpeechRecognition?: RecognitionCtor }).webkitSpeechRecognition)
    : undefined;
export const canListen = Boolean(Ctor);

export interface ListenOptions {
  /** Stop on its own after this long without new words (ms). */
  silenceMs: number;
  /** Called with everything heard so far, as it changes. */
  onText(text: string): void;
  /** Called once when listening stops, with the final text (may be empty) and any problem to show. */
  onEnd(text: string, problem?: string): void;
}

const PROBLEMS: Record<string, string> = {
  "not-allowed": "The microphone is blocked. Allow microphone access for this site in your browser settings, then try again.",
  "service-not-allowed": "Speech recognition isn't allowed in this browser. Try Chrome or Safari, or type instead.",
  "audio-capture": "No microphone was found.",
  network: "Speech recognition needs an internet connection. You can type instead.",
  "language-not-supported": "Speech recognition isn't available in English (UK) on this device.",
};

/** One listening turn: starts now, ends after a pause (or when stopped), then calls onEnd. */
export class Listener {
  private rec: Recognition | null = null;
  private heard = ""; // final text from earlier recognition sessions in this turn
  private latest = "";
  private wanted = true;
  private ended = false;
  private problem: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sessionStart = 0;
  private quickEnds = 0;

  constructor(private o: ListenOptions) {
    this.begin();
  }

  /** Stop and keep what was heard (onEnd gets it). */
  stop() {
    this.wanted = false;
    clearTimeout(this.timer);
    try {
      this.rec?.stop();
    } catch {
      this.finish();
    }
  }

  /** Stop and throw away what was heard (onEnd is not called). */
  abort() {
    this.wanted = false;
    this.ended = true;
    clearTimeout(this.timer);
    try {
      this.rec?.abort();
    } catch {
      /* already stopped */
    }
  }

  private begin() {
    if (!Ctor) return this.finish("Speech recognition isn't available in this browser. Try Chrome or Safari, or type instead.");
    const rec = new Ctor();
    this.rec = rec;
    rec.lang = "en-GB";
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (e) => {
      let text = "";
      for (let i = 0; i < e.results.length; i++) text += e.results[i][0].transcript;
      this.latest = join(this.heard, text);
      this.o.onText(this.latest);
      this.armTimer(this.o.silenceMs);
    };
    rec.onerror = (e) => {
      if (PROBLEMS[e.error]) {
        this.problem = PROBLEMS[e.error];
        this.wanted = false;
      }
    };
    rec.onend = () => {
      this.heard = this.latest;
      // Some browsers end a session by themselves after a while; carry on until the pause timer or a tap stops us.
      const quick = Date.now() - this.sessionStart < 1000;
      this.quickEnds = quick ? this.quickEnds + 1 : 0;
      if (this.wanted && this.quickEnds < 3) {
        try {
          this.sessionStart = Date.now();
          rec.start();
          return;
        } catch {
          /* fall through and finish */
        }
      }
      this.finish();
    };
    try {
      this.sessionStart = Date.now();
      rec.start();
      // If he says nothing at all, give up after a while.
      this.armTimer(Math.max(this.o.silenceMs, 8000));
    } catch {
      this.finish("Couldn't start the microphone. Tap 🎤 to try again.");
    }
  }

  private armTimer(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stop(), ms);
  }

  private finish(problem?: string) {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    this.o.onEnd(this.latest.trim(), problem ?? this.problem);
  }
}

function join(a: string, b: string) {
  a = a.trim();
  b = b.trim();
  return a && b ? `${a} ${b}` : a || b;
}
