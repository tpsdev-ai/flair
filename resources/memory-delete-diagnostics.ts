/** Attempts of an ordinary, non-skill Memory DELETE whose removal did not land. */
export const DELETE_APPLY_ATTEMPTS = 3;

/** Per-attempt wait budget for the diagnostic store read requested with `uncachedRead: true` after a dropped removal when `getEntry` returns a promise (a stalled underlying read keeps running after the race times out). */
export const DELETE_DIAGNOSTIC_READ_TIMEOUT_MS = 1_000;

export interface DiagnosticStoreEntry {
  version?: unknown;
}

export interface DroppedRemovalDiagnosticsDeps {
  primaryStore?: {
    getEntry?: (
      id: string,
      opts: { uncachedRead: boolean; async: boolean },
    ) => DiagnosticStoreEntry | undefined | null | Promise<DiagnosticStoreEntry | undefined | null>;
  };
  logger?: { warn?: (message: string) => void };
  readTimeoutMs?: number;
}

/**
 * Attempts to log the diagnostic evidence a dropped removal carries for the next occurrence:
 * the attempt transaction's timestamp, the stored entry's version and whether
 * a read of the id requested with `uncachedRead: true` still finds the row
 * (applying `DELETE_DIAGNOSTIC_READ_TIMEOUT_MS` when `getEntry` returns a promise).
 * Diagnostics only — it decides nothing and a failed or timed-out read must not change the delete's outcome.
 */
export async function logDroppedRemoval(
  id: string,
  attempt: number,
  txnTime: number | null,
  deps: DroppedRemovalDiagnosticsDeps = {},
): Promise<void> {
  let storedVersion: number | null = null;
  let uncached = "unreadable";
  const store = deps.primaryStore;
  const readTimeoutMs = deps.readTimeoutMs ?? DELETE_DIAGNOSTIC_READ_TIMEOUT_MS;
  if (typeof store?.getEntry === "function") {
    const READ_TIMEOUT = Symbol("readTimeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Pass uncachedRead + async to request an asynchronous store read;
      // RocksDB in-memory or LMDB stores can still answer synchronously, so the
      // timeout budget applies only when getEntry returns a promise. Memory.get(id, {})
      // is a fresh CONTEXT and can still answer from cache.
      const readPromise = Promise.resolve(store.getEntry(id, { uncachedRead: true, async: true }));
      readPromise.catch(() => {});
      const timeoutPromise = new Promise<typeof READ_TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(READ_TIMEOUT), readTimeoutMs);
        (timer as { unref?: () => void }).unref?.();
      });
      const entry = await Promise.race([readPromise, timeoutPromise]);
      if (entry !== READ_TIMEOUT) {
        const version = entry?.version;
        storedVersion = typeof version === "number" && Number.isFinite(version) ? version : null;
        uncached = entry ? "present" : "absent";
      }
    } catch {
      // keep the unknown values; the deletion proceeds as it would without this line.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  const line = `Memory delete not applied: id=${id} attempt=${attempt}/${DELETE_APPLY_ATTEMPTS} ` +
    `txnTime=${txnTime ?? "unknown"} storedVersion=${storedVersion ?? "unknown"} uncached=${uncached}`;
  try {
    deps.logger?.warn?.(line);
  } catch {
    // a throwing logger must not stop the delete.
  }
}
