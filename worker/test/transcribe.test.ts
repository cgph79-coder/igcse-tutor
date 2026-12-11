import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { cleanForTts, cleanTranscript, vocabularyPrompt } from "../src/transcribe";
import { findSyllabus, findTopic } from "../../syllabus/index";
import { makeCtx, makeEnv } from "./helpers";

const ORIGIN = "https://site.example";

async function call(env: ReturnType<typeof makeEnv>, path: string, init: RequestInit & { token?: string; type?: string } = {}) {
  const headers = new Headers(init.headers);
  headers.set("Origin", ORIGIN);
  if (init.type) headers.set("Content-Type", init.type);
  if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
  const { ctx } = makeCtx();
  return worker.fetch(new Request(`https://worker.example${path}`, { ...init, headers }), env as never, ctx);
}

async function login(env: ReturnType<typeof makeEnv>) {
  const res = await call(env, "/api/login", { method: "POST", type: "application/json", body: JSON.stringify({ passcode: "let-me-in" }) });
  return ((await res.json()) as { token: string }).token;
}

const audio = (bytes = 5000) => new Uint8Array(bytes).fill(1);
const PATH = "/api/transcribe?code=0973&topicId=c-stoichiometry";

afterEach(() => vi.unstubAllGlobals());

describe("vocabulary prompt", () => {
  it("names the subject, topic and syllabus terms, within Whisper's limit", () => {
    const s = findSyllabus("0973")!;
    const t = findTopic(s, "c-stoichiometry")!.topic;
    const p = vocabularyPrompt(s, t);
    expect(p).toContain("Co-ordinated Sciences");
    expect(p).toContain("Stoichiometry");
    expect(p.length).toBeLessThanOrEqual(701);
  });
});

describe("cleanTranscript", () => {
  it("drops segments that are probably noise and Whisper's invented phrases", () => {
    expect(
      cleanTranscript({
        segments: [
          { text: " Mitosis makes two identical cells.", no_speech_prob: 0.01, avg_logprob: -0.2 },
          { text: " Thank you.", no_speech_prob: 0.9, avg_logprob: -1.2 },
        ],
      }),
    ).toBe("Mitosis makes two identical cells.");
    expect(cleanTranscript({ text: " Thank you." })).toBe("");
    expect(cleanTranscript({ text: "  The mole  is a unit. " })).toBe("The mole is a unit.");
  });
});

describe("/api/transcribe", () => {
  it("reports whether server speech-to-text is set up", async () => {
    const off = makeEnv();
    expect(await (await call(off, "/api/transcribe", { token: await login(off) })).json()).toEqual({ enabled: false });
    const on = makeEnv({ STT_API_KEY: "gsk-test" });
    expect(await (await call(on, "/api/transcribe", { token: await login(on) })).json()).toEqual({ enabled: true });
  });

  it("needs a login, a key, a known topic and an audio type", async () => {
    const env = makeEnv({ STT_API_KEY: "gsk-test" });
    expect((await call(env, PATH, { method: "POST", type: "audio/webm", body: audio() })).status).toBe(401);
    const token = await login(env);
    expect((await call(env, PATH, { method: "POST", token, type: "text/plain", body: audio() })).status).toBe(400);
    expect((await call(env, "/api/transcribe?code=0973&topicId=nope", { method: "POST", token, type: "audio/webm", body: audio() })).status).toBe(400);
    const noKey = makeEnv();
    expect((await call(noKey, PATH, { method: "POST", token: await login(noKey), type: "audio/webm", body: audio() })).status).toBe(501);
  });

  it("sends the audio with the vocabulary hint and returns the text", async () => {
    const env = makeEnv({ STT_API_KEY: "gsk-test" });
    const token = await login(env);
    const fetchMock = vi.fn(async () => Response.json({ text: "One mole contains Avogadro's number of particles.", segments: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await call(env, PATH, { method: "POST", token, type: "audio/webm;codecs=opus", body: audio() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "One mole contains Avogadro's number of particles." });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer gsk-test");
    const form = init.body as FormData;
    expect(form.get("model")).toBe("whisper-large-v3-turbo");
    expect(String(form.get("prompt"))).toContain("Stoichiometry");
    expect((form.get("file") as File).name).toBe("speech.webm");
  });

  it("returns nothing for a tiny recording without calling the service", async () => {
    const env = makeEnv({ STT_API_KEY: "gsk-test" });
    const token = await login(env);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await call(env, PATH, { method: "POST", token, type: "audio/mp4", body: audio(200) });
    expect(await res.json()).toEqual({ text: "" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("enforces the daily voice limit", async () => {
    const env = makeEnv({ STT_API_KEY: "gsk-test", DAILY_TRANSCRIBE_LIMIT: "1" });
    const token = await login(env);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ text: "hello there" })));
    expect((await call(env, PATH, { method: "POST", token, type: "audio/webm", body: audio() })).status).toBe(200);
    const second = await call(env, PATH, { method: "POST", token, type: "audio/webm", body: audio() });
    expect(second.status).toBe(429);
    expect(((await second.json()) as { error: string }).error).toBe("limit");
  });

  it("gives a friendly error if the service fails", async () => {
    const env = makeEnv({ STT_API_KEY: "gsk-test" });
    const token = await login(env);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    const res = await call(env, PATH, { method: "POST", token, type: "audio/webm", body: audio() });
    expect(res.status).toBe(502);
  });
});

describe("AI voice (/api/speak)", () => {
  const speak = (env: ReturnType<typeof makeEnv>, token: string, body: unknown) =>
    call(env, "/api/speak", { method: "POST", token, type: "application/json", body: JSON.stringify(body) });

  it("removes square brackets, which Orpheus reads as stage directions", () => {
    expect(cleanForTts("Explain why. [4]")).toBe("Explain why. (4 marks)");
    expect(cleanForTts("Hello [name], ok")).toBe("Hello name, ok");
  });

  it("says which voice features are on", async () => {
    const on = makeEnv({ STT_API_KEY: "gsk-test" });
    const status = (await (await call(on, "/api/voice", { token: await login(on) })).json()) as { stt: boolean; tts: boolean; voices: string[] };
    expect(status.stt).toBe(true);
    expect(status.tts).toBe(true);
    expect(status.voices).toContain("hannah");
    const off = makeEnv({ STT_API_KEY: "gsk-test", DAILY_SPEECH_CHARS: "0" });
    expect(((await (await call(off, "/api/voice", { token: await login(off) })).json()) as { tts: boolean }).tts).toBe(false);
  });

  it("returns WAV audio from Groq for up to 200 characters with a known voice", async () => {
    const env = makeEnv({ STT_API_KEY: "gsk-test" });
    const token = await login(env);
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([82, 73, 70, 70]), { headers: { "Content-Type": "audio/wav" } }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await speak(env, token, { text: "Good. Why is that? [2]", voice: "hannah" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("audio/wav");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([82, 73, 70, 70]));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.groq.com/openai/v1/audio/speech");
    expect(JSON.parse(init.body as string)).toEqual({
      model: "canopylabs/orpheus-v1-english",
      input: "Good. Why is that? (2 marks)",
      voice: "hannah",
      response_format: "wav",
    });
    expect((await speak(env, token, { text: "x".repeat(201), voice: "hannah" })).status).toBe(400);
    expect((await speak(env, token, { text: "Hi", voice: "siri" })).status).toBe(400);
  });

  it("stops at the daily character allowance", async () => {
    const env = makeEnv({ STT_API_KEY: "gsk-test", DAILY_SPEECH_CHARS: "30" });
    const token = await login(env);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1]))));
    expect((await speak(env, token, { text: "Twenty characters ok", voice: "troy" })).status).toBe(200);
    expect((await speak(env, token, { text: "Twenty characters no", voice: "troy" })).status).toBe(429);
  });

  it("needs the key", async () => {
    const env = makeEnv();
    expect((await speak(env, await login(env), { text: "Hi", voice: "troy" })).status).toBe(501);
  });
});

describe("recording types (bad request fix)", () => {
  it("treats video-labelled and other-named recordings as audio", async () => {
    const { audioType } = await import("../src/transcribe");
    expect(audioType("video/mp4")).toBe("audio/mp4");
    expect(audioType("video/webm;codecs=opus")).toBe("audio/webm");
    expect(audioType("audio/x-wav")).toBe("audio/wav");
    expect(audioType("audio/webm;codecs=opus")).toBe("audio/webm");
  });
});
