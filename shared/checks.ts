/**
 * "Prove it" understanding checks. A parent photographs a question the student has answered; the AI
 * reads it and prepares probing questions; he then answers them out loud with the tutor, in front
 * of the parent; the tutor gives a verdict per question with evidence from what he said.
 * Shared by the web app, the parent view and the Worker.
 *
 * The record holds the question, what he wrote (as read from the photo), the probing questions
 * and the result. Never the photo itself. The conversation is in the normal session log.
 */
import { SYLLABUSES, findSyllabus, findTopic } from "../syllabus/index";

export type ProbeVerdict = "secure" | "partly" | "not-shown";
export type Overall = "confirmed" | "partly" | "not-yet";

export interface CheckBrief {
  code: string;
  topicId: string;
  /** The question, as read from the photo (typed out). */
  question: string;
  /** What he wrote, as read from the photo. */
  answer: string;
  /** 3–5 questions to probe his understanding of his own answer. */
  probes: string[];
  /** What a secure understanding would include (for the tutor only). */
  keyPoints: string[];
}

export interface CheckResult {
  overall: Overall;
  /** One verdict per probe, in order. */
  probes: ProbeVerdict[];
  got?: number;
  max?: number;
}

export interface CheckRecord {
  id: string;
  createdAt: string;
  /** ready: waiting for him to start; started: under way; done: result in; cancelled. */
  status: "ready" | "started" | "done" | "cancelled";
  brief: CheckBrief;
  sessionId?: string;
  startedAt?: string;
  finishedAt?: string;
  result?: CheckResult;
  /** The parent's own note, added when confirming. */
  note?: string;
  confirmedAt?: string;
}

/** What the student's app is told about a check that's ready (not the probes or key points). */
export interface CheckSummary {
  id: string;
  code: string;
  topicId: string;
  subject: string;
  topicTitle: string;
  question: string;
  status: "ready" | "started";
  sessionId?: string;
}

export const MAX_CHECKS = 100;
export const MIN_PROBES = 2;
export const MAX_PROBES = 5;
const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
const str = (x: unknown, max: number) => (typeof x === "string" ? x.trim().slice(0, max) : "");
const strs = (x: unknown, n: number, max: number) =>
  (Array.isArray(x) ? x : []).map((s) => str(s, max).replace(/\s+/g, " ")).filter(Boolean).slice(0, n);

/** Validate a brief (from the AI's reading, or as edited by the parent). */
export function cleanBrief(raw: unknown): CheckBrief | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const code = String(r.code ?? "");
  const s = findSyllabus(code);
  const topicId = String(r.topicId ?? "");
  if (!s || !findTopic(s, topicId)) return null;
  const question = str(r.question, 3000);
  const probes = strs(r.probes, MAX_PROBES, 400);
  if (!question || probes.length < MIN_PROBES) return null;
  return { code, topicId, question, answer: str(r.answer, 6000), probes, keyPoints: strs(r.keyPoints, 8, 300) };
}

const VERDICTS: ProbeVerdict[] = ["secure", "partly", "not-shown"];
const OVERALLS: Overall[] = ["confirmed", "partly", "not-yet"];

function cleanResult(raw: unknown): CheckResult | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (!OVERALLS.includes(r.overall as Overall)) return undefined;
  const probes = (Array.isArray(r.probes) ? r.probes : []).filter((p): p is ProbeVerdict => VERDICTS.includes(p as ProbeVerdict)).slice(0, MAX_PROBES);
  const got = Number(r.got);
  const max = Number(r.max);
  return {
    overall: r.overall as Overall,
    probes,
    ...(max > 0 && got >= 0 && got <= max ? { got, max } : {}),
  };
}

export function cleanCheck(raw: unknown): CheckRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const brief = cleanBrief(r.brief);
  const id = String(r.id ?? "");
  if (!brief || !/^[a-z0-9]{8,32}$/.test(id) || typeof r.createdAt !== "string" || !ISO.test(r.createdAt)) return null;
  const status = ["ready", "started", "done", "cancelled"].includes(String(r.status)) ? (r.status as CheckRecord["status"]) : "ready";
  const iso = (x: unknown) => (typeof x === "string" && ISO.test(x) ? x : undefined);
  const note = str(r.note, 2000);
  const result = cleanResult(r.result);
  const sessionId = typeof r.sessionId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(r.sessionId) ? r.sessionId : undefined;
  const out: CheckRecord = { id, createdAt: r.createdAt, status, brief };
  if (sessionId) out.sessionId = sessionId;
  for (const k of ["startedAt", "finishedAt", "confirmedAt"] as const) {
    const v = iso(r[k]);
    if (v) out[k] = v;
  }
  if (result) out.result = result;
  if (note) out.note = note;
  return out;
}

export function cleanChecks(raw: unknown): CheckRecord[] {
  return (Array.isArray(raw) ? raw : [])
    .map(cleanCheck)
    .filter((c): c is CheckRecord => Boolean(c))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(-MAX_CHECKS);
}

export function summaryOf(c: CheckRecord): CheckSummary | null {
  if (c.status !== "ready" && c.status !== "started") return null;
  const s = findSyllabus(c.brief.code)!;
  return {
    id: c.id,
    code: c.brief.code,
    topicId: c.brief.topicId,
    subject: s.subject,
    topicTitle: findTopic(s, c.brief.topicId)?.topic.title ?? "",
    question: c.brief.question.slice(0, 300),
    status: c.status,
    ...(c.sessionId ? { sessionId: c.sessionId } : {}),
  };
}

/**
 * The tutor's result line, e.g. "[[VERDICT: overall=partly; probes=secure,partly,not-shown]]".
 * Returns null if there isn't one (the check isn't finished).
 */
export function parseVerdict(text: string): { overall: Overall; probes: ProbeVerdict[] } | null {
  const m = /\[\[\s*VERDICT:\s*overall\s*=\s*([a-z-]+)\s*;\s*probes\s*=\s*([a-z,\s-]*)\]\]/i.exec(text);
  if (!m) return null;
  const overall = m[1].toLowerCase() as Overall;
  if (!OVERALLS.includes(overall)) return null;
  const probes = m[2]
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter((p): p is ProbeVerdict => VERDICTS.includes(p as ProbeVerdict));
  return { overall, probes };
}

export const OVERALL_LABEL: Record<Overall, string> = {
  confirmed: "Understanding confirmed",
  partly: "Partly shown",
  "not-yet": "Not yet",
};
export const VERDICT_LABEL: Record<ProbeVerdict, string> = { secure: "Secure", partly: "Partly", "not-shown": "Not shown" };

/** Every topic id of a subject, for the reading prompt. */
export function topicList(code: string): string {
  const s = SYLLABUSES.find((x) => x.code === code);
  return s ? s.sections.flatMap((sec) => sec.topics.map((t) => `${t.id}: ${t.title}`)).join("\n") : "";
}

/** A new random id for a check. */
export function newCheckId(): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, 16);
}
