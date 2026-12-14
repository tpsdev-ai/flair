/** Attempts of an ordinary, non-skill Memory DELETE whose removal did not land. */
export const DELETE_APPLY_ATTEMPTS = 3;

/** Maximum time to wait for the diagnostic uncached store read after a dropped removal. */
export const DELETE_DIAGNOSTIC_READ_TIMEOUT_MS = 1_000;

export interface DroppedRemovalDiagnosticsDeps {
  primaryStore?: { getEntry?: (id: string, opts: { uncachedRead: boolean }) => Promise<any> };
  logger?: { warn?: (message: string) => void };
  readTimeoutMs?: number;
}

/**
 * Attempts to log the diagnostic evidence a dropped removal carries for the next occurrence:
 * the attempt transaction's timestamp, the stored entry's version and whether
 * an uncached read of the id still finds the row. Diagnostics only — it decides
 * nothing and a failed or timed-out read must not change the delete's outcome.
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
      // PrimaryRocksDatabase.getEntry with uncachedRead reads the store directly;
      // Memory.get(id, {}) is a fresh CONTEXT and can still answer from the cache.
      const readPromise = Promise.resolve(store.getEntry(id, { uncachedRead: true }));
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
