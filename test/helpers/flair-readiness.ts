export type FlairReadinessPhase = "Flair schema" | "Flair route";

export interface HttpPortOwnerCheck {
  owned: boolean;
  unavailableDetail?: string;
}

// `acceptedRouteRefusal` names the one 503 error a caller configured Flair to answer non-exempt routes with,
// including /HealthDetail (threads > 1 with multiWorkerUnsafe false: "multi_worker_unsupported"; /Health and
// /health are exempt from the guard). That refusal is then a booted Flair too; any other 503 is still not ready.
export async function flairResponseReady(
  phase: FlairReadinessPhase,
  response: Response,
  acceptedRouteRefusal?: string,
): Promise<boolean> {
  if (phase === "Flair route" && acceptedRouteRefusal && response.status === 503) {
    try {
      return ((await response.json()) as { error?: unknown })?.error === acceptedRouteRefusal;
    } catch {
      return false;
    }
  }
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
  checkHttpInstance?: () => boolean | HttpPortOwnerCheck;
  checkProcess?: (phase: FlairReadinessPhase, elapsedMs: number) => void;
  getLog?: () => string;
  getStartupPhase?: () => string | null;
  getTimeoutDetail?: () => string;
  pollMs?: number;
  request?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  acceptedRouteRefusal?: string;
}): Promise<void> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + opts.timeoutMs;
  const headers = { Authorization: `Basic ${btoa("admin:test123")}`, "Content-Type": "application/json" };
  let attempts = 0;
  let ownsHttp = false;
  let lastUnavailable = "";
  // An unavailable sample leaves HTTP ownership unverified; the loop retries it
  // at the poll interval. With an ownership probe configured, route readiness
  // needs a sample that found the Harper pid (checkHttpPortOwner returns
  // owned: true) both before the request and again after the response; a good
  // schema answer moves on to the route phase immediately.
  // If the start times out with the final ownership sample unavailable, the
  // error carries its raw lines (at most four, 200 characters each).
  const probeOwner = (): boolean => {
    if (!opts.checkHttpInstance) return true;
    const probe = opts.checkHttpInstance();
    if (typeof probe === "boolean") {
      lastUnavailable = "";
      return probe;
    }
    if (probe.unavailableDetail) {
      lastUnavailable = probe.unavailableDetail;
      return false;
    }
    lastUnavailable = "";
    return probe.owned;
  };
  for (const phase of ["Flair schema", "Flair route"] as const) {
    let ready = false;
    let lastResponse = "(no response)";
    let lastError = "";
    while (now() < deadline) {
      opts.checkProcess?.(phase, now() - startedAt);
      // A foreign listener may answer HTTP successfully while Harper lost its bind.
      const ownsHttpBefore = probeOwner();
      ownsHttp = ownsHttpBefore;
      attempts++;
      const schema = phase === "Flair schema";
      let responseReady = false;
      try {
        const response = await (opts.request ?? fetch)(schema ? opts.opsURL : `${opts.httpURL}/HealthDetail`, {
          method: schema ? "POST" : "GET", headers,
          ...(schema ? { body: JSON.stringify({ operation: "describe_database", database: "flair" }) } : {}),
          signal: AbortSignal.timeout(Math.max(1, Math.min(2000, deadline - now()))),
        });
        const text = await response.text();
        lastResponse = `HTTP ${response.status}: ${text.slice(0, 4000)}`;
        lastError = "";
        responseReady = now() < deadline && (schema || ownsHttpBefore) &&
          await flairResponseReady(phase, new Response(text, { status: response.status }), opts.acceptedRouteRefusal);
      } catch (err) {
        lastError = ` Request error: ${(err as Error).message}.`;
      }
      // The route answer may come from a listener that took the port after
      // the pre-request sample; sample again and require Harper's pid here too.
      if (responseReady && (schema || probeOwner())) {
        ready = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(opts.pollMs ?? 500, deadline - now()))));
    }
    if (!ready) {
      opts.checkProcess?.(phase, now() - startedAt);
      ownsHttp = opts.checkHttpInstance ? probeOwner() : ownsHttp;
      throw new Error(
        `Harper at ${opts.httpURL} did not become ready within ${opts.timeoutMs}ms ` +
        `(${attempts} attempts, ${now() - startedAt}ms elapsed, stopped in phase: ${opts.getStartupPhase?.() ?? phase}). ` +
        `Last response: ${lastResponse}.${lastError} ` +
        (opts.checkHttpInstance && !ownsHttp ? `HTTP port ${new URL(opts.httpURL).port} has no verified Harper listener. ` : "") +
        (opts.checkHttpInstance && !ownsHttp && lastUnavailable ? `Last socket owner sample: ${lastUnavailable}. ` : "") +
        `${opts.getTimeoutDetail?.() ?? ""}Harper log:\n${opts.getLog?.() || "(not captured)"}`,
      );
    }
  }
}
