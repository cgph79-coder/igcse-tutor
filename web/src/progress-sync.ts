/**
 * Keeps study progress (sessions and marks per topic) on this device and on the Worker, the same
 * way as the Dispatches career: the device copy works offline, and every sync sends it and keeps
 * the merged copy that comes back, so nothing from either side is lost.
 */
import { cleanProgress, mergeProgress, type ProgressData } from "../../shared/progress";
import { ApiError, postProgress } from "./api";
import type { ProgressStore } from "./storage";

let inFlight: Promise<ProgressData> | null = null;

/** Sync now. Offline or a server problem just keeps the device copy. Throws only if the login has expired. */
export function syncProgress(token: string, store: ProgressStore): Promise<ProgressData> {
  inFlight ??= (async () => {
    const local = store.data();
    try {
      const remote = cleanProgress(await postProgress(token, local));
      // Merge into the device copy as it is now, in case a mark was recorded while this was in flight.
      const merged = mergeProgress(store.data(), remote);
      store.replace(merged);
      return merged;
    } catch (ex) {
      if (ex instanceof ApiError && ex.status === 401) throw ex;
      return local;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}
