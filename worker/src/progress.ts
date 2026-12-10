/**
 * Study progress storage (see shared/progress.ts): sessions and marks per topic. Never anything
 * he typed or said. Copies from the device are merged with the stored one, so nothing is lost.
 */
import { cleanProgress, mergeProgress, type ProgressData } from "../../shared/progress";

const key = (userId: string) => `progress:${userId}`;
/** Kept well past the exams; refreshed on every save. */
const TTL = 60 * 60 * 24 * 400;
/** 81 topics × 40 marks is well under this. */
const MAX_BYTES = 512 * 1024;

export async function getProgress(kv: KVNamespace, userId: string): Promise<ProgressData | null> {
  return cleanProgress(await kv.get<unknown>(key(userId), "json"));
}

/** Merge an incoming copy into the stored one and return the result; null if it isn't progress. */
export async function saveProgress(kv: KVNamespace, userId: string, incoming: unknown): Promise<ProgressData | null> {
  if (JSON.stringify(incoming ?? null).length > MAX_BYTES) return null;
  const clean = cleanProgress(incoming);
  if (!clean) return null;
  const merged = mergeProgress(await getProgress(kv, userId), clean);
  await kv.put(key(userId), JSON.stringify(merged), { expirationTtl: TTL });
  return merged;
}
