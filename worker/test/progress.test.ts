import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { cleanProgress, emptyProgress, mergeProgress, performanceOf, summarize, weekStart, type ProgressData } from "../../shared/progress";
import { emptyCareer } from "../../shared/career";
import { makeCtx, makeEnv } from "./helpers";

const ORIGIN = "https://site.example";

async function call(env: ReturnType<typeof makeEnv>, path: string, init: RequestInit & { token?: string } = {}) {
  const headers = new Headers(init.headers);
  headers.set("Origin", ORIGIN);
  if (init.body) headers.set("Content-Type", "application/json");
  if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
  const { ctx } = makeCtx();
  return worker.fetch(new Request(`https://worker.example${path}`, { ...init, headers }), env as never, ctx);
}

async function login(env: ReturnType<typeof makeEnv>, parent = false) {
  const res = await call(env, parent ? "/api/parent/login" : "/api/login", {
    method: "POST",
    body: JSON.stringify(parent ? { password: "parent-pass" } : { passcode: "let-me-in" }),
  });
  return ((await res.json()) as { token: string }).token;
}

const NOW = new Date("2026-12-10T12:00:00Z"); // a Thursday
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86400000).toISOString();

function topic(code: string, topicId: string, lastStudied: string, scores: Array<[number, number, string, string?, boolean?]>) {
  return {
    code,
    topicId,
    topicTitle: "",
    subject: "",
    sessions: 1,
    lastStudied,
    scores: scores.map(([got, max, at, mode = "practise", spoken]) => ({ at, mode, got, max, ...(spoken ? { spoken } : {}) })),
  };
}

describe("progress records", () => {
  it("drops unknown topics and bad marks, and fills in titles", () => {
    const p = cleanProgress({
      topics: {
        "0973:c-stoichiometry": topic("0973", "c-stoichiometry", daysAgo(1), [[3, 4, daysAgo(1)], [9, 4, daysAgo(1)]]),
        "0973:nope": topic("0973", "nope", daysAgo(1), []),
      },
    })!;
    expect(Object.keys(p.topics)).toEqual(["0973:c-stoichiometry"]);
    expect(p.topics["0973:c-stoichiometry"].scores).toHaveLength(1);
    expect(p.topics["0973:c-stoichiometry"].topicTitle).toBe("Stoichiometry");
  });

  it("merges two copies without losing or doubling marks", () => {
    const a = cleanProgress({ topics: { "0606:series": topic("0606", "series", daysAgo(5), [[1, 2, daysAgo(5)]]) } });
    const b = cleanProgress({ topics: { "0606:series": topic("0606", "series", daysAgo(1), [[1, 2, daysAgo(5)], [2, 2, daysAgo(1)]]) } });
    const m = mergeProgress(a, b);
    expect(m.topics["0606:series"].scores).toHaveLength(2);
    expect(m.topics["0606:series"].lastStudied).toBe(daysAgo(1));
  });

  it("weights recent marks more", () => {
    expect(performanceOf([{ got: 0, max: 1 }, { got: 1, max: 1 }])).toBeCloseTo(2 / 3);
    expect(performanceOf([])).toBeNull();
  });
});

describe("subject summary", () => {
  it("finds strengths, areas to develop, coverage and suggestions", () => {
    const p = cleanProgress({
      topics: {
        "0984:boolean-logic": topic("0984", "boolean-logic", daysAgo(3), [[9, 10, daysAgo(4)], [10, 10, daysAgo(3)]]),
        "0984:data-representation": topic("0984", "data-representation", daysAgo(4), [[2, 10, daysAgo(4)]]),
      },
    })!;
    const cs = summarize(p, null, NOW).find((s) => s.code === "0984")!;
    expect(cs.started).toBe(2);
    expect(cs.coverage).toBeCloseTo(2 / cs.topics);
    expect(cs.strengths.map((t) => t.topicId)).toEqual(["boolean-logic"]);
    expect(cs.develop.map((t) => t.topicId)).toEqual(["data-representation"]);
    expect(cs.spokenThisWeek).toBe(0);
    expect(cs.next[0]).toMatchObject({ mode: "explain", reason: "This week's spoken explanation" });
    expect(cs.next[0].topicId).toBe("boolean-logic"); // the latest studied
    expect(cs.next.some((n) => n.topicId === "data-representation" && n.mode === "practise")).toBe(true);
    expect(cs.next.some((n) => n.mode === "learn")).toBe(true);
  });

  it("suggests learning a topic first when a subject hasn't been started", () => {
    const hist = summarize(emptyProgress(), null, NOW).find((s) => s.code === "0977")!;
    expect(hist.started).toBe(0);
    expect(hist.next[0]).toMatchObject({ mode: "learn", reason: "Start here, then explain it out loud this week" });
    expect(hist.next.some((n) => n.mode === "explain")).toBe(false);
  });

  it("counts spoken explanations since Monday only", () => {
    const monday = weekStart(NOW);
    const before = new Date(monday.getTime() - 3600000).toISOString();
    const p = cleanProgress({
      topics: {
        "0977:weimar": topic("0977", "weimar", daysAgo(0), [
          [3, 4, before, "explain", true],
          [3, 4, daysAgo(1), "explain", false],
          [4, 4, daysAgo(0), "explain", true],
        ]),
      },
    })!;
    const h = summarize(p, null, NOW).find((s) => s.code === "0977")!;
    expect(h.spokenThisWeek).toBe(1);
    expect(h.next.every((n) => !n.reason.startsWith("This week's spoken explanation"))).toBe(true);
  });

  it("uses Dispatches runs as evidence and suggests revisiting old topics", () => {
    const career = emptyCareer(NOW);
    career.topics["0606:series"] = { grade: 3, runs: 4, last: daysAgo(30), lastScore: 0.9 };
    const am = summarize(emptyProgress(), career, NOW).find((s) => s.code === "0606")!;
    expect(am.started).toBe(1);
    expect(am.strengths.map((t) => t.topicId)).toEqual(["series"]);
    expect(am.next[0]).toMatchObject({ topicId: "series", mode: "explain", reason: "This week's spoken explanation (not revisited for 4 weeks)" });
  });
});

describe("/api/progress", () => {
  it("stores and merges progress, and shows it in the parent view", async () => {
    const env = makeEnv();
    const token = await login(env);
    expect((await call(env, "/api/progress", { method: "POST", body: JSON.stringify({ progress: { topics: {} } }) })).status).toBe(401);
    const first: ProgressData = { v: 1, topics: { "0606:series": topic("0606", "series", daysAgo(2), [[1, 2, daysAgo(2)]]) } };
    const second: ProgressData = { v: 1, topics: { "0606:series": topic("0606", "series", daysAgo(1), [[2, 2, daysAgo(1)]]) } };
    await call(env, "/api/progress", { method: "POST", token, body: JSON.stringify({ progress: first }) });
    const res = await call(env, "/api/progress", { method: "POST", token, body: JSON.stringify({ progress: second }) });
    const merged = ((await res.json()) as { progress: ProgressData }).progress;
    expect(merged.topics["0606:series"].scores).toHaveLength(2);
    const got = ((await (await call(env, "/api/progress", { token })).json()) as { progress: ProgressData }).progress;
    expect(got.topics["0606:series"].scores).toHaveLength(2);
    const parent = await login(env, true);
    const list = (await (await call(env, "/api/parent/sessions", { token: parent })).json()) as { progress: ProgressData };
    expect(list.progress.topics["0606:series"].scores).toHaveLength(2);
    expect((await call(env, "/api/progress", { method: "POST", token, body: JSON.stringify({ progress: "nope" }) })).status).toBe(400);
  });
});
