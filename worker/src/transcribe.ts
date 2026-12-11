/**
 * Speech-to-text for the voice features: the app records what he says and sends the audio here;
 * we pass it to a Whisper-style transcription API (Groq by default) and return the text.
 *
 * - Audio is never stored or logged. Only diagnostics (size, timing, length of the text) are logged.
 * - The topic's syllabus terms are sent as a vocabulary hint, so subject words come out right.
 * - The text then goes back to the app and is sent through /api/chat as normal, so the privacy
 *   filter, safety checks and parent logs all apply to it exactly as if he had typed it.
 */
import type { Syllabus, Topic } from "../../syllabus/index";

export const AUDIO_TYPES = ["audio/webm", "audio/mp4", "audio/ogg", "audio/wav", "audio/mpeg", "audio/x-m4a", "audio/aac"];
export const MAX_AUDIO_BYTES = 4 * 1024 * 1024; // ~4 minutes of compressed speech; recordings stop well before this
export const MIN_AUDIO_BYTES = 1000;

/** The part of a Content-Type we care about, e.g. "audio/webm;codecs=opus" → "audio/webm". */
export function baseType(contentType: string | null): string {
  return (contentType ?? "").split(";")[0].trim().toLowerCase();
}

/**
 * The audio type to use for a recording. Some browsers label an audio-only recording as video
 * ("video/mp4", "video/webm"), or use other names for the same formats.
 */
export function audioType(contentType: string | null): string {
  const t = baseType(contentType);
  const alias: Record<string, string> = {
    "video/mp4": "audio/mp4",
    "video/webm": "audio/webm",
    "audio/m4a": "audio/x-m4a",
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
    "audio/mp3": "audio/mpeg",
    "video/ogg": "audio/ogg",
  };
  return alias[t] ?? t;
}

function extension(type: string): string {
  return { "audio/webm": "webm", "audio/mp4": "mp4", "audio/ogg": "ogg", "audio/wav": "wav", "audio/mpeg": "mp3", "audio/x-m4a": "m4a", "audio/aac": "m4a" }[type] ?? "webm";
}

/**
 * A short vocabulary hint: the subject, topic and its syllabus terms. Whisper uses the prompt as
 * "text that came before", so listing the terms makes it far more likely to spell them right.
 * Kept under Whisper's ~224-token prompt limit.
 */
export function vocabularyPrompt(s: Syllabus, topic: Topic, maxChars = 700): string {
  const terms = [...topic.subtopics, ...(topic.extended ?? [])].join("; ");
  const text = `IGCSE ${s.subject}, ${topic.title}. A student explains this topic out loud. Key terms: ${terms}`;
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).replace(/[;,]?\s*\S*$/, "")}.`;
}

interface Segment {
  text?: string;
  no_speech_prob?: number;
  avg_logprob?: number;
}

/** Phrases Whisper is known to invent when it hears only noise. */
const PHANTOMS = /^(thank you\.?|thanks for watching!?|thank you for watching\.?|you|bye\.?|\.+)$/i;

/** Keep the text Whisper is confident is speech; drop segments it thinks are silence or noise. */
export function cleanTranscript(data: { text?: string; segments?: Segment[] }): string {
  let text: string;
  if (Array.isArray(data.segments) && data.segments.length) {
    text = data.segments
      .filter((s) => !((s.no_speech_prob ?? 0) > 0.6 && (s.avg_logprob ?? 0) < -0.8))
      .map((s) => s.text ?? "")
      .join("");
  } else {
    text = data.text ?? "";
  }
  text = text.replace(/\s+/g, " ").trim();
  return PHANTOMS.test(text) ? "" : text;
}

export interface SttTarget {
  baseUrl: string;
  model: string;
  apiKey: string;
}

/** Send audio to the transcription API. Returns the cleaned text, or throws with a short reason. */
export async function transcribe(target: SttTarget, audio: ArrayBuffer, type: string, prompt: string): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([audio], { type }), `speech.${extension(type)}`);
  form.append("model", target.model);
  form.append("language", "en");
  form.append("temperature", "0");
  form.append("response_format", "verbose_json");
  form.append("prompt", prompt);
  const res = await fetch(`${target.baseUrl.replace(/\/+$/, "")}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${target.apiKey}` },
    body: form,
  });
  if (!res.ok) {
    let detail = "";
    try {
      detail = JSON.stringify((await res.json()) as unknown).slice(0, 200);
    } catch {
      /* ignore */
    }
    throw new Error(`status=${res.status} ${detail}`);
  }
  return cleanTranscript((await res.json()) as { text?: string; segments?: Segment[] });
}

// ---------------- text-to-speech (the tutor's voice) ----------------

/** Orpheus English voices on Groq. */
export const TTS_VOICES = ["hannah", "diana", "autumn", "troy", "daniel", "austin"] as const;
export type TtsVoice = (typeof TTS_VOICES)[number];
/** Orpheus takes at most 200 characters per request; the app splits replies to fit. */
export const MAX_TTS_CHARS = 200;

/** Make text safe for Orpheus: square brackets are read as stage directions, so remove them. */
export function cleanForTts(text: string): string {
  return text
    .replace(/\[(\d+)\]/g, "($1 marks)")
    .replace(/[[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Turn up to 200 characters into speech. Returns WAV audio, or throws with a short reason. */
export async function synthesize(target: SttTarget, text: string, voice: TtsVoice): Promise<ArrayBuffer> {
  const res = await fetch(`${target.baseUrl.replace(/\/+$/, "")}/audio/speech`, {
    method: "POST",
    headers: { Authorization: `Bearer ${target.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: target.model, input: text, voice, response_format: "wav" }),
  });
  if (!res.ok) {
    let detail = "";
    try {
      detail = JSON.stringify((await res.json()) as unknown).slice(0, 200);
    } catch {
      /* ignore */
    }
    throw new Error(`status=${res.status} ${detail}`);
  }
  return res.arrayBuffer();
}
