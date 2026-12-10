/**
 * Wolsey Hall marked assignments: the marks and comments his Wolsey Hall tutor gave, per question.
 * Shared by the web app, the parent view and the Worker.
 *
 * - The record holds marks, the tutor's comments (transcribed from handwriting), and the
 *   overall comments he pastes in. Never his own answers.
 * - A copy of the PDF is kept separately on the Worker as evidence.
 * - Marks count towards progress (see shared/progress.ts) and count double, because they are
 *   real teacher assessments. Comments go into the tutor's memory for that topic.
 */
import { SYLLABUSES } from "../syllabus/index";

export interface QuestionMark {
  /** Question number as printed, e.g. "4", "6b". */
  q: string;
  /** A few words saying what it was about. */
  about: string;
  /** Syllabus topic, or null if it doesn't fit one (e.g. a programming task). */
  topicId: string | null;
  /** Marks awarded, or null if no mark could be read. */
  got: number | null;
  max: number;
  /** The Wolsey Hall tutor's handwritten comment on this question, if any. */
  comment?: string;
}

export interface Assignment {
  id: string;
  code: string;
  /** e.g. "Assignment 4: Software". */
  title: string;
  /** Assignment number, if known (used to spot re-uploads). */
  number: number | null;
  /** When the marked work came back (ISO date-time). */
  returned: string;
  uploaded: string;
  /** The overall mark, as confirmed by whoever uploaded it. */
  got: number;
  max: number;
  questions: QuestionMark[];
  /** The tutor's overall comments, pasted in (optional). */
  overall?: string;
  /** Short points drawn from the marking. */
  wentWell: string[];
  toImprove: string[];
  fileName: string;
  pdfBytes: number;
  addedBy: "student" | "parent";
}

export const MAX_ASSIGNMENTS = 300;
export const MAX_QUESTIONS = 60;
const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
const str = (x: unknown, max: number) => (typeof x === "string" ? x.replace(/\s+/g, " ").trim().slice(0, max) : "");
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : NaN);

function topicExists(code: string, topicId: unknown): topicId is string {
  const s = SYLLABUSES.find((x) => x.code === code);
  return typeof topicId === "string" && Boolean(s?.sections.some((sec) => sec.topics.some((t) => t.id === topicId)));
}

export function cleanQuestion(code: string, raw: unknown): QuestionMark | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const max = num(r.max);
  const gotRaw = num(r.got);
  if (!(max > 0 && max <= 100)) return null;
  const got = gotRaw >= 0 ? Math.min(gotRaw, max) : null;
  const comment = str(r.comment, 400);
  return {
    q: str(r.q, 12) || "?",
    about: str(r.about, 120),
    topicId: topicExists(code, r.topicId) ? r.topicId : null,
    got,
    max,
    ...(comment ? { comment } : {}),
  };
}

const list = (x: unknown, n: number) =>
  (Array.isArray(x) ? x : []).map((s) => str(s, 240)).filter(Boolean).slice(0, n);

/** Validate an assignment record (from the device, the parent view or storage). */
export function cleanAssignment(raw: unknown): Assignment | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const code = String(r.code ?? "");
  if (!SYLLABUSES.some((s) => s.code === code)) return null;
  const id = String(r.id ?? "");
  const got = num(r.got);
  const max = num(r.max);
  if (!/^[a-z0-9]{8,32}$/.test(id) || !(max > 0 && max <= 1000) || !(got >= 0 && got <= max)) return null;
  if (typeof r.returned !== "string" || !ISO.test(r.returned)) return null;
  const n = num(r.number);
  const overall = typeof r.overall === "string" ? r.overall.trim().slice(0, 3000) : "";
  return {
    id,
    code,
    title: str(r.title, 120) || "Assignment",
    number: n >= 1 && n <= 50 ? Math.round(n) : null,
    returned: r.returned,
    uploaded: typeof r.uploaded === "string" && ISO.test(r.uploaded) ? r.uploaded : r.returned,
    got,
    max,
    questions: (Array.isArray(r.questions) ? r.questions : [])
      .map((q) => cleanQuestion(code, q))
      .filter((q): q is QuestionMark => Boolean(q))
      .slice(0, MAX_QUESTIONS),
    ...(overall ? { overall } : {}),
    wentWell: list(r.wentWell, 4),
    toImprove: list(r.toImprove, 4),
    fileName: str(r.fileName, 160) || "assignment.pdf",
    pdfBytes: Math.max(0, Math.floor(num(r.pdfBytes)) || 0),
    addedBy: r.addedBy === "parent" ? "parent" : "student",
  };
}

export function cleanAssignments(raw: unknown): Assignment[] {
  return (Array.isArray(raw) ? raw : [])
    .map(cleanAssignment)
    .filter((a): a is Assignment => Boolean(a))
    .sort((a, b) => a.returned.localeCompare(b.returned))
    .slice(-MAX_ASSIGNMENTS);
}

/** Sum of the marks read per question (null if none could be read). */
export function questionTotal(questions: QuestionMark[]): { got: number; max: number } | null {
  const read = questions.filter((q) => q.got !== null);
  if (!read.length) return null;
  return { got: read.reduce((n, q) => n + q.got!, 0), max: questions.reduce((n, q) => n + q.max, 0) };
}

// ---------------- reading the typed parts of the PDF (on the device) ----------------

const SUBJECT_PATTERNS: Array<[RegExp, string]> = [
  [/additional\s+math/i, "0606"],
  [/co-?ordinated\s+science/i, "0973"],
  [/computer\s+science/i, "0984"],
  [/\bhistory\b/i, "0977"],
];
const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];

export interface PaperInfo {
  code: string | null;
  number: number | null;
  /** "The total number of marks for this paper is N". */
  paperTotal: number | null;
  /** Module named on the cover (can be wrong on Wolsey Hall's covers; the questions decide topics). */
  module: string | null;
}

/** Subject, assignment number and paper total from the cover page text and the file name. */
export function detectPaper(coverText: string, fileName = ""): PaperInfo {
  const text = coverText.replace(/\s+/g, " ");
  const name = decodeURIComponentSafe(fileName);
  const subjectLine = /SUBJECT\s+(.{3,60}?)\s+MODULE/i.exec(text)?.[1] ?? "";
  let code: string | null = null;
  for (const [re, c] of SUBJECT_PATTERNS) {
    if (re.test(subjectLine) || re.test(name)) {
      code = c;
      break;
    }
  }
  if (!code) for (const [re, c] of SUBJECT_PATTERNS) if (re.test(text.slice(0, 600))) { code = c; break; }

  let number: number | null = null;
  for (const m of text.matchAll(/ASSIGNMENT\s+([A-Za-z]+|\d{1,2})\b/gi)) {
    const w = m[1].toLowerCase();
    const n = /^\d+$/.test(w) ? Number(w) : NUMBER_WORDS.indexOf(w);
    if (n > 0) {
      number = n;
      break;
    }
  }
  // "[A04] IG History.pdf", "A05_IG_Computer_Science.pdf"
  const fromName = /(?:^|[[\s_-])A(\d{1,2})(?=[\]\s_-]|$)/i.exec(name.replace(/^.*?annotated-?/i, ""))?.[1];
  if (!number && fromName) number = Number(fromName);

  const total = /total number of marks for this paper is\s*(\d{1,4})/i.exec(text)?.[1] ?? /TOTAL FOR ASSIGNMENT\s*(\d{1,4})/i.exec(text)?.[1];
  const module = /MODULE\s+(.{3,80}?)\s+ASSIGNMENT\b/i.exec(text)?.[1]?.trim() ?? null;
  return { code, number, paperTotal: total ? Number(total) : null, module };
}

function decodeURIComponentSafe(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ---------------- how assignments feed progress and the tutor ----------------

/** Marks per topic from one assignment: the questions on that topic added together. */
export function topicMarks(a: Assignment): Array<{ topicId: string; got: number; max: number }> {
  const by = new Map<string, { got: number; max: number }>();
  for (const q of a.questions) {
    if (!q.topicId || q.got === null) continue;
    const m = by.get(q.topicId) ?? { got: 0, max: 0 };
    m.got += q.got;
    m.max += q.max;
    by.set(q.topicId, m);
  }
  return [...by].map(([topicId, m]) => ({ topicId, ...m }));
}

/** Comments and lost marks on one topic, newest first, for the tutor's memory. */
export function feedbackForTopic(assignments: Assignment[], code: string, topicId: string, limit = 6): string[] {
  const lines: string[] = [];
  for (const a of [...assignments].filter((x) => x.code === code).reverse()) {
    for (const q of a.questions) {
      if (q.topicId !== topicId) continue;
      const lost = q.got !== null && q.got < q.max;
      if (!q.comment && !lost) continue;
      const mark = q.got !== null ? `${q.got}/${q.max}` : `?/${q.max}`;
      lines.push(`${a.title}, Q${q.q}${q.about ? ` (${q.about})` : ""}: ${mark}${q.comment ? `. Tutor wrote: "${q.comment}"` : ""}`);
      if (lines.length >= limit) return lines;
    }
  }
  return lines;
}

/** The latest overall comment for a subject, if any. */
export function latestOverall(assignments: Assignment[], code: string): { title: string; text: string } | null {
  const a = [...assignments].reverse().find((x) => x.code === code && x.overall);
  return a ? { title: a.title, text: a.overall! } : null;
}

/** A new random id for an assignment. */
export function newAssignmentId(): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, 16);
}
