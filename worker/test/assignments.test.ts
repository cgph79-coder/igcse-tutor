import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { buildReadPrompt, parseReadResult } from "../src/assignments";
import { cleanAssignment, detectPaper, feedbackForTopic, questionTotal, topicMarks, type Assignment } from "../../shared/assignments";
import { emptyProgress, summarize } from "../../shared/progress";
import { findSyllabus } from "../../syllabus/index";
import { makeCtx, makeEnv, MemoryKV, sseBody } from "./helpers";

const ORIGIN = "https://site.example";
const VISION = { LLM_VISION_BASE_URL: "https://vision.example/v1", LLM_VISION_MODEL: "vision-model", LLM_VISION_API_KEY: "vk" };
const PAGE = "data:image/jpeg;base64,/9j/AAAA";
const PDF_TEXT = "%PDF-1.7 fake marked work";
function form(a: unknown, pdf = PDF_TEXT) {
  const f = new FormData();
  f.set("assignment", JSON.stringify(a));
  f.set("pdf", new Blob([pdf], { type: "application/pdf" }), "a.pdf");
  return f;
}

async function call(env: ReturnType<typeof makeEnv>, path: string, init: RequestInit & { token?: string } = {}) {
  const headers = new Headers(init.headers);
  headers.set("Origin", ORIGIN);
  if (init.body && !(init.body instanceof FormData)) headers.set("Content-Type", "application/json");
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

function assignment(over: Partial<Assignment> = {}): Assignment {
  return {
    id: "abcdefgh12345678",
    code: "0984",
    title: "Assignment 4: Software",
    number: 4,
    returned: "2026-11-20T00:00:00.000Z",
    uploaded: "2026-12-10T00:00:00.000Z",
    got: 38,
    max: 40,
    questions: [
      { q: "1", about: "Application vs system software", topicId: "software", got: 4, max: 4, comment: "Good job" },
      { q: "11", about: "Compiler vs interpreter advantages", topicId: "software", got: 1, max: 2, comment: "The compiled program is faster, not the compiler itself" },
      { q: "14", about: "FOR loop with range", topicId: null, got: 2, max: 2 },
    ],
    wentWell: ["Clear definitions"],
    toImprove: ["Say what the compiled program does"],
    fileName: "A04.pdf",
    pdfBytes: 10,
    addedBy: "student",
    ...over,
  };
}

const COVER =
  "SUBJECT IGCSE Computer Science MODULE The Internet and Its Uses ASSIGNMENT Four STUDENT NAME ASSIGNMENT BRIEF: • Answer all questions. " +
  "• The total number of marks for this paper is 40. Your mark will be converted to give a percentage.";

describe("reading the typed cover", () => {
  it("finds subject, number, total and module", () => {
    expect(detectPaper(COVER, "annotated-[A04] IG Computer Science v1a.pdf")).toEqual({
      code: "0984",
      number: 4,
      paperTotal: 40,
      module: "The Internet and Its Uses",
    });
  });
  it("falls back to the file name", () => {
    const p = detectPaper("", "annotated-%5BA03%5D%20IG%20Additional%20Maths%20v1a.pdf");
    expect(p.code).toBe("0606");
    expect(p.number).toBe(3);
    expect(detectPaper("", "annotated-[A07] IG Co-ordinated Sciences v2.pdf").code).toBe("0973");
    expect(detectPaper("", "annotated-[A02] IG History 2.pdf")).toMatchObject({ code: "0977", number: 2 });
    expect(detectPaper("", "d97622a4-annotated-A05_IG_Computer_Science_v1a.pdf").number).toBe(5);
    expect(detectPaper("MODULE Hardware ASSIGNMENT BRIEF: blah ASSIGNMENT Three", "x.pdf").number).toBe(3);
  });
});

describe("assignment records", () => {
  it("cleans a record and drops unknown topics", () => {
    const a = cleanAssignment({ ...assignment(), questions: [{ q: "1", about: "x", topicId: "nope", got: 3, max: 2 }] })!;
    expect(a.questions[0]).toMatchObject({ topicId: null, got: 2, max: 2 });
    expect(cleanAssignment({ ...assignment(), got: 50 })).toBeNull();
    expect(cleanAssignment({ ...assignment(), code: "9999" })).toBeNull();
  });
  it("adds up marks per topic and overall", () => {
    const a = assignment();
    expect(topicMarks(a)).toEqual([{ topicId: "software", got: 5, max: 6 }]);
    expect(questionTotal(a.questions)).toEqual({ got: 7, max: 8 });
  });
  it("gives the tutor the comments and lost marks for a topic", () => {
    const lines = feedbackForTopic([assignment()], "0984", "software");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('1/2. Tutor wrote: "The compiled program is faster');
    expect(feedbackForTopic([assignment()], "0984", "networks")).toEqual([]);
  });
  it("counts Wolsey Hall marks in progress and suggests going over the feedback", () => {
    const cs = summarize(emptyProgress(), null, new Date("2026-12-10T12:00:00Z"), {}, [
      assignment({ questions: [{ q: "11", about: "Compilers", topicId: "software", got: 1, max: 4, comment: "More detail" }] }),
    ]).find((s) => s.code === "0984")!;
    expect(cs.started).toBe(1);
    expect(cs.develop.map((t) => t.topicId)).toEqual(["software"]);
    expect(cs.next.some((n) => n.topicId === "software" && n.reason.includes("Wolsey Hall Assignment 4: Software: 1/4 here"))).toBe(true);
  });
});

describe("the reading prompt and reply", () => {
  it("lists the syllabus topics and the paper total", () => {
    const p = buildReadPrompt(findSyllabus("0984")!, 40, "The Internet and Its Uses");
    expect(p).toContain("out of 40 marks");
    expect(p).toContain("software: ");
    expect(p).toContain("covers are sometimes wrong");
  });
  it("parses JSON wrapped in other text and validates it", () => {
    const r = parseReadResult(
      "0984",
      'Here you go:\n{"title":"Assignment 4: Software","questions":[{"q":"1","about":"a","topicId":"software","got":4,"max":4,"comment":"Good job"},{"q":"2","about":"b","topicId":"x","got":null,"max":2,"comment":""}],"wentWell":["a"],"toImprove":["b"]}',
    )!;
    expect(r.questions).toHaveLength(2);
    expect(r.questions[1]).toMatchObject({ topicId: null, got: null });
    expect(r.questions[1].comment).toBeUndefined();
    expect(parseReadResult("0984", "no json")).toBeNull();
  });
});

describe("assignment routes", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("needs a login", async () => {
    const env = makeEnv();
    expect((await call(env, "/api/assignments")).status).toBe(401);
    expect((await call(env, "/api/parent/assignments", { token: await login(env) })).status).toBe(401);
  });

  it("saves, lists, serves the PDF and deletes", async () => {
    const env = makeEnv();
    const token = await login(env);
    const save = await call(env, "/api/assignments/save", {
      method: "POST",
      token,
      body: form({ ...assignment(), overall: "Well done Zebedee, a strong paper." }),
    });
    expect(save.status).toBe(200);
    const saved = ((await save.json()) as { assignment: Assignment }).assignment;
    expect(saved.overall).not.toContain("Zebedee");
    expect(saved.pdfBytes).toBe(PDF_TEXT.length);

    const list = (await (await call(env, "/api/assignments", { token })).json()) as { assignments: Assignment[]; reading: boolean };
    expect(list.assignments).toHaveLength(1);
    expect(list.reading).toBe(false);

    const pdf = await call(env, `/api/assignments/pdf?id=${saved.id}`, { token });
    expect(pdf.headers.get("Content-Type")).toBe("application/pdf");
    expect(new TextDecoder().decode(await pdf.arrayBuffer())).toContain("%PDF-");

    // The parent sees it too, and in the sessions summary.
    const ptoken = await login(env, true);
    const plist = (await (await call(env, "/api/parent/assignments", { token: ptoken })).json()) as { assignments: Assignment[] };
    expect(plist.assignments[0].id).toBe(saved.id);
    const sessions = (await (await call(env, "/api/parent/sessions", { token: ptoken })).json()) as { assignments: Assignment[] };
    expect(sessions.assignments).toHaveLength(1);

    const del = await call(env, "/api/assignments/delete", { method: "POST", token, body: JSON.stringify({ id: saved.id }) });
    expect(((await del.json()) as { assignments: Assignment[] }).assignments).toEqual([]);
    expect((env.TUTOR_KV as unknown as MemoryKV).store.size).toBeGreaterThan(0);
    expect([...(env.TUTOR_KV as unknown as MemoryKV).store.keys()].some((k) => k.startsWith("whpdf:"))).toBe(false);
  });

  it("replaces a re-upload of the same assignment, and refuses files that aren't PDFs", async () => {
    const env = makeEnv();
    const ptoken = await login(env, true);
    const save = (a: Assignment, pdf = PDF_TEXT) =>
      call(env, "/api/parent/assignments/save", { method: "POST", token: ptoken, body: form(a, pdf) });
    await save(assignment());
    const res = await save(assignment({ id: "zzzzzzzz12345678", got: 39 }));
    const body = (await res.json()) as { assignments: Assignment[]; assignment: Assignment };
    expect(body.assignments).toHaveLength(1);
    expect(body.assignment).toMatchObject({ got: 39, addedBy: "parent" });
    expect((await save(assignment(), "not a pdf")).status).toBe(400);
  });

  it("reads the marking with the image model and strips names from comments", async () => {
    const env = makeEnv(VISION);
    const token = await login(env);
    const reply = JSON.stringify({
      title: "Assignment 4: Software",
      questions: [{ q: "1", about: "Types of software", topicId: "software", got: 4, max: 4, comment: "Good job Zebedee" }],
      wentWell: ["Clear"],
      toImprove: ["More detail"],
    });
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      void init;
      return new Response(sseBody([reply.slice(0, 50), reply.slice(50)]), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const res = await call(env, "/api/assignments/read", {
      method: "POST",
      token,
      body: JSON.stringify({ code: "0984", pages: [PAGE, PAGE], text: "1. Explain application software (4 marks)", paperTotal: 40 }),
    });
    expect(res.status).toBe(200);
    const { draft } = (await res.json()) as { draft: { questions: Array<{ comment?: string }> } };
    expect(draft.questions[0].comment).toMatch(/^Good job /);
    expect(draft.questions[0].comment).not.toContain("Zebedee");
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(sent.model).toBe("vision-model");
    expect(sent.messages[1].content.filter((p: { type: string }) => p.type === "image_url")).toHaveLength(2);
    expect(sent.messages[0].content).toContain("out of 40 marks");
  });

  it("refuses to read without the image model, and with bad pages", async () => {
    const env = makeEnv();
    const token = await login(env);
    const body = JSON.stringify({ code: "0984", pages: [PAGE] });
    expect((await call(env, "/api/assignments/read", { method: "POST", token, body })).status).toBe(501);
    const env2 = makeEnv(VISION);
    const t2 = await login(env2);
    const bad = JSON.stringify({ code: "0984", pages: ["https://example.com/x.png"] });
    expect((await call(env2, "/api/assignments/read", { method: "POST", token: t2, body: bad })).status).toBe(400);
  });

  it("puts his Wolsey Hall tutor's comments into the tutor's prompt for that topic", async () => {
    const env = makeEnv();
    const token = await login(env);
    await call(env, "/api/assignments/save", { method: "POST", token, body: form(assignment()) });
    const fetchMock = vi.fn(async () => new Response(sseBody(["ok"]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await call(env, "/api/chat", {
      method: "POST",
      token,
      body: JSON.stringify({
        sessionId: "abcdefgh1234",
        code: "0984",
        topicId: "software",
        mode: "practise",
        messages: [{ role: "user", content: "Quiz me" }],
      }),
    });
    await res.text();
    const sent = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(sent.messages[0].content).toContain("Wolsey Hall tutor's marking");
    expect(sent.messages[0].content).toContain("The compiled program is faster, not the compiler itself");
  });
});
