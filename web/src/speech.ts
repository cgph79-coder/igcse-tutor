/**
 * Voice: the browser's own speech recognition (talk instead of type) and speech synthesis
 * (replies read aloud). Nothing here talks to our Worker: what he says becomes text in the
 * message box and goes through the normal chat route, privacy filter and safety checks.
 *
 * Note: browsers may send the audio to their own speech service (Google in Chrome, Apple in
 * Safari) to turn it into text. Speech synthesis runs on the device.
 */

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

let voice: SpeechSynthesisVoice | null = null;
function pickVoice() {
  if (!synth) return;
  const all = synth.getVoices();
  const british = all.filter((v) => /^en[-_]GB/i.test(v.lang));
  const pool = british.length ? british : all.filter((v) => /^en\b|^en[-_]/i.test(v.lang));
  const score = (v: SpeechSynthesisVoice) =>
    (/natural|neural|premium|enhanced/i.test(v.name) ? 4 : 0) + (/google/i.test(v.name) ? 2 : 0) + (v.default ? 1 : 0);
  voice = pool.sort((a, b) => score(b) - score(a))[0] ?? null;
}
if (synth) {
  pickVoice();
  synth.addEventListener?.("voiceschanged", pickVoice);
}

let primed = false;
/** iPhones only allow speech that starts from a tap; call this from a tap once to unlock it. */
export function primeSpeech() {
  if (!synth || primed) return;
  primed = true;
  const u = new SpeechSynthesisUtterance(" ");
  u.volume = 0;
  synth.speak(u);
}

/**
 * Reads one reply aloud, sentence by sentence as it streams in.
 * feed() with the text so far; finish() with the whole reply. onIdle runs once everything is said.
 */
export class ReplySpeaker {
  private spokenTo = 0;
  private pending = 0;
  private finished = false;
  private stopped = false;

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
    if (this.pending > 0) synth?.cancel();
    this.pending = 0;
  }

  get active() {
    return !this.stopped && (this.pending > 0 || !this.finished);
  }

  private say(raw: string) {
    if (!synth) return;
    for (const chunk of chunkForSpeech(speakable(raw))) {
      const u = new SpeechSynthesisUtterance(chunk);
      u.lang = voice?.lang ?? "en-GB";
      if (voice) u.voice = voice;
      u.rate = 1;
      const done = () => {
        if (this.stopped) return;
        this.pending = Math.max(0, this.pending - 1);
        this.checkIdle();
      };
      u.onend = done;
      u.onerror = done;
      this.pending++;
      synth.speak(u);
    }
  }

  private checkIdle() {
    if (this.finished && this.pending === 0 && !this.stopped) {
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
