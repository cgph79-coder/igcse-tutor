import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { parseCheckBrief } from "../src/checks";
import { cleanBrief, parseVerdict, type CheckRecord } from "../../shared/checks";
import { cleanProgress, summarize } from "../../shared/progress";
import { makeCtx, makeEnv, sseBody } from "./helpers";

const ORIGIN = "https://site.example";
const VISION = { LLM_VISION_BASE_URL: "https://vision.example/v1", LLM_VISION_MODEL: "vision-model", LLM_VISION_API_KEY: "vk" };
const PHOTO = "data:image/jpeg;base64,/9j/AAAA";
const BRIEF = {
  code: "0606",
  topicId: "functions",
  question: "f(x) = 2x + 3. Find f⁻¹(x). [2]",
  answer: "y = 2x + 3, x = (y − 3)/2, so f⁻¹(x) = (x − 3)/2",
  probes: ["Why did you swap x and y?", "What does f⁻¹ undo?", "Find the inverse of g(x) = 5x − 1 out loud."],
  keyPoints: ["The inverse reverses the function", "Make x the subject"],
};

async function call(env: ReturnType<typeof makeEnv>, path: string, init: RequestInit & { token?: string } = {}) {
  const headers = new Headers(init.headers);
  headers.set("Origin", ORIGIN);
  if (init.body) headers.set("Content-Type", "application/json");
  if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
  const { ctx, settle } = makeCtx();
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { ...init, headers }), env as never, ctx);
  return Object.assign(res, { settle });
}
async function login(env: ReturnType<typeof makeEnv>, parent = false) {
  const res = await call(env, parent ? "/api/parent/login" : "/api/login", {
    method: "POST",
    body: JSON.stringify(parent ? { password: "parent-pass" } : { passcode: "let-me-in" }),
  });
  return ((await res.json()) as { token: string }).token;
}
const post = (env: ReturnType<typeof makeEnv>, path: string, token: string, body: unknown) =>
  call(env, path, { method: "POST", token, body: JSON.stringify(body) });

afterEach(() => vi.unstubAllGlobals());

describe("check helpers", () => {
  it("reads the verdict line", () => {
    expect(parseVerdict("Result…\n[[VERDICT: overall=partly; probes=secure, partly,not-shown]]\n[[SCORE: 1.5/3]]")).toEqual({
      overall: "partly",
      probes: ["secure", "partly", "not-shown"],
    });
    expect(parseVerdict("no verdict yet")).toBeNull();
    expect(parseVerdict("[[VERDICT: overall=great; probes=secure]]")).toBeNull();
  });
  it("needs a real topic, a question and two probes", () => {
    expect(cleanBrief(BRIEF)).not.toBeNull();
    expect(cleanBrief({ ...BRIEF, topicId: "nope" })).toBeNull();
    expect(cleanBrief({ ...BRIEF, probes: ["only one"] })).toBeNull();
    expect(parseCheckBrief("0606", `Sure: ${JSON.stringify(BRIEF)}`)?.probes).toHaveLength(3);
  });
  it("counts a spoken check as the week's spoken explanation", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const p = cleanProgress({
      topics: { "0606:functions": { sessions: 1, lastStudied: now.toISOString(), scores: [{ at: now.toISOString(), mode: "check", got: 2, max: 3, spoken: true }] } },
    })!;
    expect(summarize(p, null, now).find((s) => s.code === "0606")!.spokenThisWeek).toBe(1);
  });
});

describe("Prove it check routes", () => {
  it("parent reads photos into a brief, with names removed", async () => {
    const env = makeEnv(VISION);
    const ptoken = await login(env, true);
    const fetchMock = vi.fn(async () => new Response(sseBody([JSON.stringify({ ...BRIEF, answer: "Zebedee wrote y = 2x + 3" })]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await post(env, "/api/parent/check/read", ptoken, { code: "0606", images: [PHOTO] });
    expect(res.status).toBe(200);
    const { brief } = (await res.json()) as { brief: typeof BRIEF };
    expect(brief.topicId).toBe("functions");
    expect(brief.answer).not.toContain("Zebedee");
    const sent = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(sent.model).toBe("vision-model");
    // Students can't set up their own checks.
    expect((await post(env, "/api/parent/check/read", await login(env), { code: "0606", images: [PHOTO] })).status).toBe(401);
  });

  it("runs a whole check: set up, he starts it, the verdict is recorded, the parent confirms", async () => {
    const env = makeEnv();
    const ptoken = await login(env, true);
    const token = await login(env);
    expect(((await (await call(env, "/api/check", { token })).json()) as { check: null }).check).toBeNull();

    const created = (await (await post(env, "/api/parent/check/create", ptoken, { brief: BRIEF })).json()) as { checks: CheckRecord[] };
    const id = created.checks[0].id;
    const { check } = (await (await call(env, "/api/check", { token })).json()) as { check: { id: string; question: string; topicTitle: string } & Record<string, unknown> };
    expect(check).toMatchObject({ id, code: "0606", topicId: "functions", status: "ready" });
    expect(check.probes).toBeUndefined(); // he doesn't get the questions in advance

    const chat = (messages: Array<{ role: string; content: string }>, checkId = id) =>
      post(env, "/api/chat", token, { sessionId: "check-session-1", code: "0606", topicId: "functions", mode: "check", checkId, messages });

    // First turn: the probes go into the tutor's instructions.
    const fetchMock = vi.fn(async () => new Response(sseBody(["Quick check. Why did you swap x and y?"]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const first = await chat([{ role: "user", content: "I'm ready for my check." }]);
    await first.text();
    await first.settle();
    const system = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)).messages[0].content as string;
    expect(system).toContain("PROVE IT CHECK");
    expect(system).toContain("Why did you swap x and y?");
    expect(system).toContain("[[VERDICT:");
    let checks = ((await (await call(env, "/api/parent/checks", { token: ptoken })).json()) as { checks: CheckRecord[] }).checks;
    expect(checks[0]).toMatchObject({ status: "started", sessionId: "check-session-1" });

    // Last turn: the verdict.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(sseBody(["Result\n1 Secure…\n[[VERDICT: overall=partly; probes=secure,partly,not-shown]]\n[[SCORE: 1.5/3]]"]), { status: 200 })));
    const last = await chat([{ role: "user", content: "I'm ready" }, { role: "assistant", content: "Why?" }, { role: "user", content: "Because it undoes it" }]);
    await last.text();
    await last.settle();
    checks = ((await (await call(env, "/api/parent/checks", { token: ptoken })).json()) as { checks: CheckRecord[] }).checks;
    expect(checks[0]).toMatchObject({ status: "done", result: { overall: "partly", probes: ["secure", "partly", "not-shown"], got: 1.5, max: 3 } });
    expect(((await (await call(env, "/api/check", { token })).json()) as { check: null }).check).toBeNull();

    // Finished: no more check messages.
    const after = await chat([{ role: "user", content: "again" }]);
    expect(after.status).toBe(400);

    const confirmed = (await (await post(env, "/api/parent/check/confirm", ptoken, { id, note: "Watched him. Zebedee was nervous but got there." })).json()) as { checks: CheckRecord[] };
    expect(confirmed.checks[0].confirmedAt).toBeTruthy();
    expect(confirmed.checks[0].note).not.toContain("Zebedee");
    const sessions = (await (await call(env, "/api/parent/sessions", { token: ptoken })).json()) as { checks: CheckRecord[] };
    expect(sessions.checks).toHaveLength(1);
  });

  it("refuses check messages without a matching open check, and cancels", async () => {
    const env = makeEnv();
    const ptoken = await login(env, true);
    const token = await login(env);
    const created = (await (await post(env, "/api/parent/check/create", ptoken, { brief: BRIEF })).json()) as { checks: CheckRecord[] };
    const id = created.checks[0].id;
    const msg = { sessionId: "check-session-2", code: "0606", mode: "check", messages: [{ role: "user", content: "hi" }] };
    expect((await post(env, "/api/chat", token, { ...msg, topicId: "functions", checkId: "nonexistent1" })).status).toBe(400);
    expect((await post(env, "/api/chat", token, { ...msg, topicId: "quadratics", checkId: id })).status).toBe(400);
    // A second check replaces one still waiting.
    const two = (await (await post(env, "/api/parent/check/create", ptoken, { brief: BRIEF })).json()) as { checks: CheckRecord[] };
    expect(two.checks.map((c) => c.status)).toEqual(["cancelled", "ready"]);
    const cancelled = (await (await post(env, "/api/parent/check/cancel", ptoken, { id: two.checks[1].id })).json()) as { checks: CheckRecord[] };
    expect(cancelled.checks[1].status).toBe("cancelled");
    expect(((await (await call(env, "/api/check", { token })).json()) as { check: null }).check).toBeNull();
  });
});

describe("his checked work, kept for Prove it", () => {
  it("keeps photos he sends for marking, and a check can be set up from them without new photos", async () => {
    const env = makeEnv(VISION);
    const ptoken = await login(env, true);
    const token = await login(env);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(sseBody(["You lost a mark for not stating the domain.\n[[SCORE: 1/2]]"]), { status: 200 })));
    const res = await post(env, "/api/chat", token, {
      sessionId: "mark-session-1", code: "0606", topicId: "functions", mode: "mark",
      messages: [{ role: "user", content: "Please check my work in the photo.", images: [PHOTO] }],
    });
    await res.text();
    await res.settle();

    const { work } = (await (await call(env, "/api/parent/work", { token: ptoken })).json()) as { work: Array<{ id: string; photos: number; got?: number; marking: string; topicId: string }> };
    expect(work).toHaveLength(1);
    expect(work[0]).toMatchObject({ photos: 1, got: 1, topicId: "functions" });
    expect(work[0].marking).not.toContain("[[SCORE");
    // He can't see the list; the parent can see the photo.
    expect((await call(env, "/api/parent/work", { token })).status).toBe(401);
    const img = await call(env, `/api/parent/work/image?id=${work[0].id}&n=0`, { token: ptoken });
    expect(img.headers.get("Content-Type")).toBe("image/jpeg");

    const fetchMock = vi.fn(async () => new Response(sseBody([JSON.stringify(BRIEF)]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const read = await post(env, "/api/parent/check/read", ptoken, { workId: work[0].id });
    expect(read.status).toBe(200);
    const sent = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(sent.messages[0].content).toContain("not stating the domain");
    expect(sent.messages[1].content[1].image_url.url).toBe(PHOTO);

    const after = (await (await post(env, "/api/parent/work/delete", ptoken, { id: work[0].id })).json()) as { work: unknown[] };
    expect(after.work).toHaveLength(0);
    expect((await call(env, `/api/parent/work/image?id=${work[0].id}&n=0`, { token: ptoken })).status).toBe(404);
    expect((await post(env, "/api/parent/check/read", ptoken, { workId: work[0].id })).status).toBe(404);
  });

  it("doesn't keep anything when no photos are sent", async () => {
    const env = makeEnv();
    const token = await login(env);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(sseBody(["Hi"]), { status: 200 })));
    const res = await post(env, "/api/chat", token, { sessionId: "learn-session-1", code: "0606", topicId: "functions", mode: "learn", messages: [{ role: "user", content: "hi" }] });
    await res.text();
    await res.settle();
    expect(await env.TUTOR_KV.get("work:student")).toBeNull();
  });
});
