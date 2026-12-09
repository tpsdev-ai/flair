export type FlairReadinessPhase = "Flair schema" | "Flair route";

export async function flairResponseReady(phase: FlairReadinessPhase, response: Response): Promise<boolean> {
  if (response.status !== 200) return false;
  try {
    const body = await response.json();
    if (phase === "Flair schema") {
      return ["Memory", "Agent", "Relationship"].every(name =>
        body?.[name] !== null && typeof body?.[name] === "object" && !Array.isArray(body[name]));
    }
    return body?.ok === true;
  } catch {
    return false;
  }
}

export async function waitForFlairReady(opts: {
  httpURL: string;
  opsURL: string;
  timeoutMs: number;
  checkHttpInstance?: () => boolean;
  checkProcess?: (phase: FlairReadinessPhase, elapsedMs: number) => void;
  getLog?: () => string;
  getStartupPhase?: () => string | null;
  getTimeoutDetail?: () => string;
  pollMs?: number;
  request?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
}): Promise<void> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + opts.timeoutMs;
  const headers = { Authorization: `Basic ${btoa("admin:test123")}`, "Content-Type": "application/json" };
  let attempts = 0;
  let ownsHttp = false;
  for (const phase of ["Flair schema", "Flair route"] as const) {
    let ready = false;
    let lastResponse = "(no response)";
    let lastError = "";
    while (now() < deadline) {
      opts.checkProcess?.(phase, now() - startedAt);
      // A foreign listener may answer HTTP successfully while Harper lost its bind.
      ownsHttp = opts.checkHttpInstance?.() ?? true;
      attempts++;
      try {
        const schema = phase === "Flair schema";
        const response = await (opts.request ?? fetch)(schema ? opts.opsURL : `${opts.httpURL}/HealthDetail`, {
          method: schema ? "POST" : "GET", headers,
          ...(schema ? { body: JSON.stringify({ operation: "describe_database", database: "flair" }) } : {}),
          signal: AbortSignal.timeout(Math.max(1, Math.min(2000, deadline - now()))),
        });
        const text = await response.text();
        lastResponse = `HTTP ${response.status}: ${text.slice(0, 4000)}`;
        lastError = "";
        if (now() < deadline && (schema || ownsHttp) &&
            await flairResponseReady(phase, new Response(text, { status: response.status }))) {
          ready = true;
          break;
        }
      } catch (err) {
        lastError = ` Request error: ${(err as Error).message}.`;
      }
      await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(opts.pollMs ?? 500, deadline - now()))));
    }
    if (!ready) {
      opts.checkProcess?.(phase, now() - startedAt);
      ownsHttp = opts.checkHttpInstance?.() ?? ownsHttp;
      throw new Error(
        `Harper at ${opts.httpURL} did not become ready within ${opts.timeoutMs}ms ` +
        `(${attempts} attempts, ${now() - startedAt}ms elapsed, stopped in phase: ${opts.getStartupPhase?.() ?? phase}). ` +
        `Last response: ${lastResponse}.${lastError} ` +
        (opts.checkHttpInstance && !ownsHttp ? `HTTP port ${new URL(opts.httpURL).port} has no verified Harper listener. ` : "") +
        `${opts.getTimeoutDetail?.() ?? ""}Harper log:\n${opts.getLog?.() || "(not captured)"}`,
      );
    }
  }
}
