/** Bindings and configuration available to the Worker. */
export interface Env {
  TUTOR_KV: KVNamespace;

  // Secrets (set with `wrangler secret put`)
  LLM_API_KEY: string;
  /** Key for the photo-reading model; falls back to LLM_API_KEY only if both use the same provider. */
  LLM_VISION_API_KEY?: string;
  TUTOR_PASSCODE: string;
  /** Optional second passcode for a parent testing the app as their own, separate user ("tester"). */
  TESTER_PASSCODE?: string;
  PARENT_PASSWORD: string;
  TOKEN_SECRET: string;
  BLOCKED_TERMS?: string;
  /** Key for speech-to-text (Groq by default). Until it's set, the app uses the browser's own speech recognition. */
  STT_API_KEY?: string;
  /** Optional separate key for the AI voice; if unset, STT_API_KEY (Groq) is used. */
  TTS_API_KEY?: string;

  // Plain config (wrangler.toml [vars])
  LLM_BASE_URL: string;
  LLM_MODEL: string;
  /** Model that can read images (used only when a message has photos). Empty = photos disabled. */
  LLM_VISION_BASE_URL?: string;
  LLM_VISION_MODEL?: string;
  ALLOWED_ORIGINS: string;
  MAX_TOKENS?: string;
  MAX_TOKENS_PHOTOS?: string;
  /** Max length of one batch of arcade-game questions. */
  MAX_TOKENS_QUIZ?: string;
  /** Max length of the reply when checking a batch of arcade cards. */
  MAX_TOKENS_QUIZ_CHECK?: string;
  MAX_HISTORY_MESSAGES?: string;
  MAX_HISTORY_CHARS?: string;
  DAILY_REQUEST_LIMIT?: string;
  DAILY_TOKEN_LIMIT?: string;
  LOG_RETENTION_DAYS?: string;
  /** Editor's desk runs (exam-style questions marked by the tutor) allowed per UK day. */
  EXAM_DAILY_LIMIT?: string;
  MAX_TOKENS_EXAM?: string;
  MAX_TOKENS_EXAM_MARK?: string;
  /** Speech-to-text: any OpenAI-compatible /audio/transcriptions API. */
  STT_BASE_URL?: string;
  STT_MODEL?: string;
  /** Voice recordings transcribed per student per UK day. */
  DAILY_TRANSCRIBE_LIMIT?: string;
  /** Text-to-speech (the tutor's AI voice): OpenAI-compatible /audio/speech; uses STT_API_KEY unless TTS_API_KEY is set. */
  TTS_BASE_URL?: string;
  TTS_MODEL?: string;
  /** Characters of tutor replies read by the AI voice per student per UK day (0 turns the AI voice off). */
  DAILY_SPEECH_CHARS?: string;
  /** Wolsey Hall marked assignments the AI may read per day (each is one image-model call). */
  DAILY_ASSIGNMENT_READS?: string;
  MAX_TOKENS_ASSIGNMENT?: string;
  /** "Prove it" checks that can be set up per day (each reads photos once with the image model). */
  DAILY_CHECK_READS?: string;
  MAX_TOKENS_CHECK_READ?: string;
}

export function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
