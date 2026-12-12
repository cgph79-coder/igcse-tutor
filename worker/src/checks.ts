/**
 * "Prove it" checks (see shared/checks.ts): storage, and reading the photographed answer.
 *
 * Storage: checks:{user} → the list of checks (no photos; those are read once and dropped).
 * Kept for a year from the last change.
 */
import { cleanBrief, cleanChecks, newCheckId, parseVerdict, topicList, type CheckBrief, type CheckRecord } from "../../shared/checks";
import type { Syllabus } from "../../syllabus/index";

const key = (user: string) => `checks:${user}`;
const TTL = 60 * 60 * 24 * 365;
export const MAX_CHECK_IMAGES = 4;

export async function listChecks(kv: KVNamespace, user: string): Promise<CheckRecord[]> {
  return cleanChecks(await kv.get<unknown>(key(user), "json"));
}

async function put(kv: KVNamespace, user: string, list: CheckRecord[]) {
  await kv.put(key(user), JSON.stringify(cleanChecks(list)), { expirationTtl: TTL });
}

/** A new check, ready for him to start. Any other check still waiting is cancelled (one at a time). */
export async function createCheck(kv: KVNamespace, user: string, brief: CheckBrief): Promise<CheckRecord[]> {
  const list = (await listChecks(kv, user)).map((c) => (c.status === "ready" ? { ...c, status: "cancelled" as const } : c));
  list.push({ id: newCheckId(), createdAt: new Date().toISOString(), status: "ready", brief });
  await put(kv, user, list);
  return listChecks(kv, user);
}

export async function updateCheck(
  kv: KVNamespace,
  user: string,
  id: string,
  change: (c: CheckRecord) => CheckRecord | null,
): Promise<CheckRecord[] | null> {
  const list = await listChecks(kv, user);
  const i = list.findIndex((c) => c.id === id);
  if (i < 0) return null;
  const next = change(list[i]);
  if (!next) return null;
  list[i] = next;
  await put(kv, user, list);
  return list;
}

/** The check a chat message belongs to, if it can still be answered. */
export async function activeCheck(kv: KVNamespace, user: string, id: string): Promise<CheckRecord | null> {
  const c = (await listChecks(kv, user)).find((x) => x.id === id);
  return c && (c.status === "ready" || c.status === "started") ? c : null;
}

/** After a tutor reply in a check: mark it started, and record the result once the verdict appears. */
export async function recordCheckTurn(kv: KVNamespace, user: string, id: string, sessionId: string, reply: string, score?: { got: number; max: number }) {
  const verdict = parseVerdict(reply);
  const now = new Date().toISOString();
  await updateCheck(kv, user, id, (c) => ({
    ...c,
    status: verdict ? "done" : "started",
    sessionId: c.sessionId ?? sessionId,
    startedAt: c.startedAt ?? now,
    ...(verdict ? { finishedAt: now, result: { ...verdict, ...(score ? score : {}) } } : {}),
  }));
}

// ---------------- reading the photographed answer ----------------

/** marking: the tutor's earlier marking of this work, if it was checked in the app first. */
export function buildCheckReadPrompt(s: Syllabus, marking?: string): string {
  return `You are helping a parent run a short spoken "prove it" check with their son, an IGCSE student, in ${s.subject} (${s.code}). The photos show a question he has answered by hand (there may be a mark scheme or teacher marks too).

Read the photos and reply with JSON only, no other text:
{"topicId":"...","question":"...","answer":"...","probes":["...","...","..."],"keyPoints":["..."]}

- topicId: the best matching syllabus topic id from the list below.
- question: the question as printed, typed out in full (include the marks if shown). If there are several, use the main one he answered.
- answer: what he wrote, typed out as faithfully as you can (working, steps and words). Mark anything you can't read as [unclear].
- probes: 3 to 5 short spoken questions that test whether he understands HIS OWN answer, rather than whether he can repeat it. Mix: ask him to explain a key step or why he did it; ask what a key term he used means; ask what would change if something in the question changed; and one quick transfer question (a similar case with different numbers or a different example) that can be answered out loud in under a minute. Each must be answerable by speaking, without writing. Easiest first.
- keyPoints: 3 to 6 points a secure understanding would include.

Never include anyone's name.
${marking ? `
The tutor already marked this work in the app. Its marking is below. Aim at least two probes at the points where he lost marks or the marking found a gap, and one at something he got right (to check it wasn't luck or copying).

--- Earlier marking ---
${marking.replace(/\[\[[^\]]*\]\]/g, "").slice(0, 4000)}
--- End of marking ---
` : ""}
Syllabus topics (id: title):
${topicList(s.code)}`;
}

/** Pull the brief out of the model's reply; null if it can't be used. */
export function parseCheckBrief(code: string, text: string): CheckBrief | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return cleanBrief({ ...JSON.parse(text.slice(start, end + 1)), code });
  } catch {
    return null;
  }
}
