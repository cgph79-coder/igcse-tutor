/**
 * His checked work: when he sends photos of his work to the tutor (e.g. Mark my answer before
 * submitting), the photos and the tutor's marking are kept for 30 days so his parent can pick one
 * for a Prove it check without photographing it again. Then they are deleted automatically.
 *
 * KV: work:{user} is the list (newest last); workimg:{user}:{id}:{n} holds each photo (a JPEG
 * data URL), with its own 30-day expiry.
 */
export const WORK_DAYS = 30;
export const MAX_WORK = 60;
const TTL = WORK_DAYS * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface WorkRecord {
  id: string;
  at: string;
  code: string;
  topicId: string;
  mode: string;
  sessionId: string;
  photos: number;
  /** What he typed with the photos (privacy-filtered). */
  note: string;
  /** The tutor's marking reply (privacy-filtered input, so no names), shortened. */
  marking: string;
  got?: number;
  max?: number;
}

const listKey = (user: string) => `work:${user}`;
const imgKey = (user: string, id: string, n: number) => `workimg:${user}:${id}:${n}`;
const ID = /^[a-z0-9]{8,32}$/;

function fresh(list: WorkRecord[], now = Date.now()) {
  return list.filter((w) => now - new Date(w.at).getTime() < WORK_DAYS * DAY_MS);
}

export async function listWork(kv: KVNamespace, user: string): Promise<WorkRecord[]> {
  try {
    const raw = JSON.parse((await kv.get(listKey(user))) ?? "[]");
    return Array.isArray(raw) ? fresh(raw as WorkRecord[]) : [];
  } catch {
    return [];
  }
}

export function newWorkId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

export async function saveWork(kv: KVNamespace, user: string, record: Omit<WorkRecord, "id" | "photos">, images: string[]): Promise<WorkRecord> {
  const id = newWorkId();
  await Promise.all(images.map((img, n) => kv.put(imgKey(user, id, n), img, { expirationTtl: TTL })));
  const saved: WorkRecord = { ...record, id, photos: images.length, note: record.note.slice(0, 1000), marking: record.marking.slice(0, 6000) };
  const list = [...(await listWork(kv, user)), saved];
  const dropped = list.slice(0, Math.max(0, list.length - MAX_WORK));
  await kv.put(listKey(user), JSON.stringify(list.slice(-MAX_WORK)), { expirationTtl: TTL + 24 * 60 * 60 });
  await deleteImages(kv, user, dropped);
  return saved;
}

async function deleteImages(kv: KVNamespace, user: string, records: WorkRecord[]) {
  await Promise.all(records.flatMap((w) => Array.from({ length: w.photos }, (_, n) => kv.delete(imgKey(user, w.id, n)))));
}

export async function deleteWork(kv: KVNamespace, user: string, id: string): Promise<WorkRecord[] | null> {
  const list = await listWork(kv, user);
  const gone = list.filter((w) => w.id === id);
  if (!gone.length) return null;
  const kept = list.filter((w) => w.id !== id);
  await kv.put(listKey(user), JSON.stringify(kept), { expirationTtl: TTL + 24 * 60 * 60 });
  await deleteImages(kv, user, gone);
  return kept;
}

/** The record and its photos (any that have expired are left out). */
export async function getWork(kv: KVNamespace, user: string, id: string): Promise<{ work: WorkRecord; images: string[] } | null> {
  if (!ID.test(id)) return null;
  const work = (await listWork(kv, user)).find((w) => w.id === id);
  if (!work) return null;
  const images = (await Promise.all(Array.from({ length: work.photos }, (_, n) => kv.get(imgKey(user, id, n))))).filter((x): x is string => !!x);
  return { work, images };
}

export async function getWorkImage(kv: KVNamespace, user: string, id: string, n: number): Promise<string | null> {
  if (!ID.test(id) || !Number.isInteger(n) || n < 0 || n > 10) return null;
  return kv.get(imgKey(user, id, n));
}
