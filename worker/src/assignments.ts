/**
 * Wolsey Hall marked assignments (see shared/assignments.ts).
 *
 * Storage:
 *   wh:{user}            the list of assignment records (marks and comments, no answers)
 *   whpdf:{user}:{id}    the marked PDF, kept as evidence
 * Kept with no expiry: they are his coursework record. Deleting one removes both.
 *
 * Reading: the marked pages (as images, cover page left out because it has his name) go to the
 * image-reading model, which returns the mark and the tutor's comment for each question. The
 * uploader checks the total before it's saved.
 */
import { cleanAssignments, cleanQuestion, type Assignment, type QuestionMark } from "../../shared/assignments";
import type { Syllabus } from "../../syllabus/index";

const listKey = (user: string) => `wh:${user}`;
const pdfKey = (user: string, id: string) => `whpdf:${user}:${id}`;
/** KV values can be up to 25 MiB; marked PDFs are usually 1–3 MB. */
export const MAX_PDF_BYTES = 20 * 1024 * 1024;
export const MAX_PAGES = 16;
export const MAX_PAGE_CHARS = 2_000_000;

export async function listAssignments(kv: KVNamespace, user: string): Promise<Assignment[]> {
  return cleanAssignments(await kv.get<unknown>(listKey(user), "json"));
}

/** Save one assignment and its PDF. A re-upload of the same subject and number replaces the old one. */
export async function saveAssignment(kv: KVNamespace, user: string, a: Assignment, pdf: ArrayBuffer): Promise<Assignment[]> {
  const all = await listAssignments(kv, user);
  const replaced = all.filter((x) => x.id === a.id || (a.number !== null && x.code === a.code && x.number === a.number));
  await kv.put(pdfKey(user, a.id), pdf, { metadata: { fileName: a.fileName } });
  for (const old of replaced) if (old.id !== a.id) await kv.delete(pdfKey(user, old.id));
  const next = cleanAssignments([...all.filter((x) => !replaced.includes(x)), a]);
  await kv.put(listKey(user), JSON.stringify(next));
  return next;
}

export async function deleteAssignment(kv: KVNamespace, user: string, id: string): Promise<Assignment[]> {
  const all = await listAssignments(kv, user);
  const next = all.filter((x) => x.id !== id);
  await kv.delete(pdfKey(user, id));
  await kv.put(listKey(user), JSON.stringify(next));
  return next;
}

export async function getAssignmentPdf(kv: KVNamespace, user: string, id: string): Promise<ArrayBuffer | null> {
  return kv.get(pdfKey(user, id), "arrayBuffer");
}

// ---------------- reading the marking ----------------

export function buildReadPrompt(s: Syllabus, paperTotal: number | null, module: string | null): string {
  const topics = s.sections.flatMap((sec) => sec.topics.map((t) => `${t.id}: ${t.title}`)).join("\n");
  return `You are reading a marked IGCSE ${s.subject} (${s.code}) assignment from Wolsey Hall, a home-education school. The student answered by hand; his Wolsey Hall tutor marked it by hand, usually in a different colour (green or blue): ticks, a mark per question in the left margin, and short comments.

You get the typed text of the question paper and an image of each page (the cover page is left out).
${paperTotal ? `The paper is out of ${paperTotal} marks.\n` : ""}${module ? `The cover names the module "${module}", but covers are sometimes wrong: decide topics from the questions themselves.\n` : ""}
For each question or part that has its own mark allocation printed, e.g. "(2 marks)", give:
- q: the number as printed ("4", "6a", "13")
- about: 3 to 8 words on what it asks
- topicId: the best matching syllabus topic id from the list below, or null if none fits (e.g. a general programming task)
- got: the mark the tutor awarded, read from the margin number. If the tutor wrote one mark for several parts, put it on the first part and give the other parts got null. If no mark is written, count the tutor's ticks if that is clearly how it was marked; otherwise null. Never guess.
- max: the marks available, from the printed "(N marks)"
- comment: the tutor's handwritten comment on that question, copied word for word (fix only obvious spelling). Leave out ticks, single letters and marks. Use "" if there is none. Never copy the student's own answer.

Then:
- title: "Assignment N: <subject of the questions in 1 to 4 words>"
- wentWell: up to 3 short points the marking shows he did well
- toImprove: up to 3 short, specific points from the tutor's comments and lost marks, written to the student ("Say what the compiled program does, not the compiler")

Never include anyone's name. Reply with JSON only, no other text:
{"title":"...","questions":[{"q":"1","about":"...","topicId":"...","got":4,"max":4,"comment":"..."}],"wentWell":["..."],"toImprove":["..."]}

Syllabus topics (id: title):
${topics}`;
}

export interface ReadResult {
  title: string;
  questions: QuestionMark[];
  wentWell: string[];
  toImprove: string[];
}

/** Pull the JSON out of the model's reply and validate it; null if it can't be used. */
export function parseReadResult(code: string, text: string): ReadResult | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const questions = (Array.isArray(raw.questions) ? raw.questions : [])
    .map((q) => cleanQuestion(code, q))
    .filter((q): q is QuestionMark => Boolean(q));
  if (!questions.length) return null;
  const strs = (x: unknown) =>
    (Array.isArray(x) ? x : []).filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim().slice(0, 240)).slice(0, 3);
  return {
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim().slice(0, 120) : "Assignment",
    questions,
    wentWell: strs(raw.wentWell),
    toImprove: strs(raw.toImprove),
  };
}

/** True if the bytes start like a PDF ("%PDF-"). */
export function isPdf(bytes: ArrayBuffer): boolean {
  const head = new Uint8Array(bytes.slice(0, 5));
  return String.fromCharCode(...head) === "%PDF-";
}
