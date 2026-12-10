/**
 * Records one spoken answer for server speech-to-text, and works out when he has finished
 * speaking by listening to the sound level (voice activity detection), rather than waiting for
 * a browser's speech engine to stop. Works the same in every modern browser, iPhone included.
 *
 * The microphone stream is kept open between turns (while the chat is on screen) so phones
 * don't ask for permission again on every answer, and so hands-free can start without a tap.
 */

export const canRecord =
  typeof navigator !== "undefined" &&
  Boolean(navigator.mediaDevices?.getUserMedia) &&
  typeof MediaRecorder !== "undefined" &&
  typeof AudioContext !== "undefined";

let stream: MediaStream | null = null;
let audioCtx: AudioContext | null = null;

/** Open (or reuse) the microphone. Call from a tap the first time, for iPhones. */
export async function openMic(): Promise<MediaStream> {
  // Create/resume the audio context before any await, while we're still inside the tap (iPhones need that).
  audioCtx ??= new AudioContext();
  if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {});
  if (stream && stream.getAudioTracks().some((t) => t.readyState === "live")) {
    if (audioCtx?.state === "suspended") await audioCtx.resume().catch(() => {});
    return stream;
  }
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  });
  if (audioCtx.state === "suspended") await audioCtx.resume().catch(() => {});
  return stream;
}

/** Let go of the microphone (the browser's recording indicator goes away). */
export function closeMic() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
}

/** A recording format this browser can make that the transcription service accepts. */
export function pickMime(isSupported: (t: string) => boolean = (t) => MediaRecorder.isTypeSupported(t)): string {
  for (const t of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) {
    if (isSupported(t)) return t;
  }
  return "";
}

export interface VadState {
  floor: number;
  speechMs: number;
  silentMs: number;
  heard: boolean;
}

export const VAD_STEP_MS = 50;

/**
 * One step of voice activity detection. Returns the new state.
 * - The background noise level ("floor") is learned while he isn't speaking.
 * - Speech = louder than about 3× the floor for at least 150 ms in total.
 * - After speech, the silence counter runs while the level stays near the floor.
 */
export function vadStep(s: VadState, rms: number, step = VAD_STEP_MS): VadState {
  const threshold = Math.max(0.012, s.floor * 3);
  const loud = rms > threshold;
  const quiet = rms < threshold * 0.7;
  const floor = loud ? s.floor : s.floor * 0.95 + Math.min(rms, 0.05) * 0.05;
  const speechMs = loud ? s.speechMs + step : s.speechMs;
  const heard = s.heard || speechMs >= 150;
  const silentMs = heard && quiet ? s.silentMs + step : heard && loud ? 0 : s.silentMs;
  return { floor, speechMs, silentMs, heard };
}

export interface RecordOptions {
  /** Stop after this much silence once he has started speaking. Infinity = only when stopped. */
  silenceMs: number;
  /** Give up if he hasn't said anything after this long. */
  noSpeechMs: number;
  /** Hard limit on one answer. */
  maxMs: number;
  /** Sound level 0–1, about 20 times a second (for a meter). */
  onLevel?(level: number): void;
  onSpeechStart?(): void;
  /** The recording, or null if nothing was said (or it was cancelled). */
  onDone(audio: Blob | null): void;
}

/** One answer: starts recording straight away; ends by itself after a pause, or with stop(). */
export class VoiceRecorder {
  private rec: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private state: VadState = { floor: 0.01, speechMs: 0, silentMs: 0, heard: false };
  private elapsed = 0;
  private cancelled = false;
  private finished = false;
  private source: MediaStreamAudioSourceNode | null = null;

  constructor(private o: RecordOptions) {}

  async start() {
    const s = await openMic();
    const mime = pickMime();
    this.rec = new MediaRecorder(s, mime ? { mimeType: mime } : undefined);
    this.rec.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    this.rec.onstop = () => this.finish();
    this.rec.start(250);

    const analyser = audioCtx!.createAnalyser();
    analyser.fftSize = 1024;
    this.source = audioCtx!.createMediaStreamSource(s);
    this.source.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    // Learn the room's background level from the first moment before he speaks.
    let calibrating = 6;
    this.timer = setInterval(() => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const x of buf) sum += x * x;
      const rms = Math.sqrt(sum / buf.length);
      this.elapsed += VAD_STEP_MS;
      if (calibrating > 0) {
        calibrating--;
        this.state.floor = Math.max(0.003, (this.state.floor + Math.min(rms, 0.05)) / 2);
      } else {
        const wasHeard = this.state.heard;
        this.state = vadStep(this.state, rms);
        if (!wasHeard && this.state.heard) this.o.onSpeechStart?.();
      }
      this.o.onLevel?.(Math.min(1, rms / 0.15));
      if (
        (this.state.heard && this.state.silentMs >= this.o.silenceMs) ||
        (!this.state.heard && this.elapsed >= this.o.noSpeechMs) ||
        this.elapsed >= this.o.maxMs
      ) {
        this.stop();
      }
    }, VAD_STEP_MS);
  }

  /** Finish now and hand over what was recorded. */
  stop() {
    clearInterval(this.timer);
    if (this.rec && this.rec.state !== "inactive") this.rec.stop();
    else this.finish();
  }

  /** Throw the recording away (onDone gets null). */
  cancel() {
    this.cancelled = true;
    this.stop();
  }

  get heardSpeech() {
    return this.state.heard;
  }

  private finish() {
    if (this.finished) return;
    this.finished = true;
    clearInterval(this.timer);
    this.source?.disconnect();
    const useful = !this.cancelled && this.state.heard && this.chunks.length > 0;
    this.o.onDone(useful ? new Blob(this.chunks, { type: this.rec?.mimeType || pickMime() || "audio/webm" }) : null);
  }
}
