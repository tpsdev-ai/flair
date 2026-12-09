import { beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ensureCliBuild } from "../helpers/build-cli-once.ts";
import { HTTP_PORT, OPS_PORT, runPlain, runPlainEarlyExit, runPlainWatch } from "../helpers/init-plain-attribution-fixture.ts";

beforeAll(() => ensureCliBuild(), 120_000);

test("injected matching PID and PID file pass both port gates", () => {
  const { result, events } = runPlain("own");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("Flair initialized");
  const probes = events.filter(e => e.kind === "probe").map(e => e.port);
  expect(probes).toContain(HTTP_PORT);
  expect(probes).toContain(OPS_PORT);
  // The operations port is probed before the first credential is sent.
  const firstAuth = events.findIndex(e => e.kind === "auth");
  const opsProbe = events.findIndex(e => e.kind === "probe" && e.port === OPS_PORT);
  expect(firstAuth).toBeGreaterThan(opsProbe);
}, 30_000);

test("simulated launchd-style injected PID and PID file pass the HTTP gate with an unused operations port", () => {
  const { result, events, actions } = runPlain("own-launchd");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("Flair initialized");
  expect(actions).toEqual([]);
  expect(events.some(e => e.kind === "auth")).toBe(true);
  expect(events.some(e => e.kind === "auth" && e.url?.includes(`:${OPS_PORT}/`))).toBe(false);
}, 30_000);

test("a simulated listener whose injected PID differs from the PID file refuses before credentials", () => {
  const { result, events, actions } = runPlain("foreign-launchd");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("attribution to this data directory was not confirmed");
  const refusal = result.stderr.split("\n").find(line => line.startsWith("Refusing init"));
  expect(refusal).toContain(`port ${HTTP_PORT}`);
  expect(refusal).toContain("pid 4243");
  expect(refusal).not.toMatch(/listener|answered|waiting|ownership/);
  expect(refusal?.match(/attribution to this data directory was not confirmed/g)).toHaveLength(1);
  expect(result.stderr).not.toContain("send its admin password to a process it did not start");
  expect(actions).toEqual([]);
  expect(events.some(e => e.kind === "auth")).toBe(false);
}, 30_000);

test("injected free ports enter the simulated install and run branches", () => {
  const { result, events, actions } = runPlain("free");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("Flair initialized");
  expect(actions).toEqual(["install", "run"]);
  const probes = events.filter(e => e.kind === "probe").map(e => e.port);
  expect(probes).toContain(HTTP_PORT);
  expect(probes).toContain(OPS_PORT);
  const firstAuth = events.findIndex(e => e.kind === "auth");
  const opsProbe = events.findIndex(e => e.kind === "probe" && e.port === OPS_PORT);
  expect(firstAuth).toBeGreaterThan(opsProbe);
}, 30_000);

test("an injected null PID result and a simulated connect timeout refuse before start", () => {
  const { result, events, actions } = runPlain("unknown");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain(`port ${HTTP_PORT}: TCP probe was inconclusive`);
  expect(result.stderr).toContain("TCP probe was inconclusive");
  expect(actions).toEqual([]);
  expect(events.some(e => e.kind === "auth")).toBe(false);
}, 30_000);

test("simulated missing lsof and simulated ECONNREFUSED on both ports reach the simulated install and run before credentials", () => {
  const { result, events, actions } = runPlain("missing-free");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("Flair initialized");
  expect(actions).toEqual(["install", "run"]);
  expect(events.filter(e => e.kind === "tcp").slice(0, 2)).toEqual([
    { kind: "tcp", port: HTTP_PORT, host: "127.0.0.1" },
    { kind: "tcp", port: OPS_PORT, host: "127.0.0.1" },
  ]);
  expect(events.findIndex(e => e.kind === "auth")).toBeGreaterThan(events.findIndex(e => e.kind === "closed" && e.port === OPS_PORT));
}, 30_000);

for (const scenario of ["missing-listener", "missing-error"] as const) {
  test(`simulated missing lsof with ${scenario} refuses before credentials or start`, () => {
    const { result, events, actions } = runPlain(scenario);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("Refusing init");
    expect(result.stderr).toContain(`port ${HTTP_PORT}`);
    expect(result.stderr).toContain(scenario === "missing-listener" ? "attribution to this data directory was not confirmed" : "TCP probe was inconclusive");
    expect(actions).toEqual([]);
    expect(events.some(e => e.kind === "auth")).toBe(false);
    expect(events.some(e => e.kind === "closed")).toBe(true);
  }, 30_000);
}


for (const scenario of ["missing-listener", "unknown"] as const) {
  test(`simulated missing lsof with operations port ${scenario} refuses before credentials`, () => {
    const { result, events, actions } = runPlain(scenario, OPS_PORT);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain(`port ${OPS_PORT}`);
    expect(actions).toEqual([]);
    expect(events.some(e => e.kind === "auth")).toBe(false);
  }, 30_000);
}

test("simulated missing lsof with real refused TCP connections reaches the simulated install and run", () => {
  const { result, actions } = runPlain("missing-real-free");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(actions).toEqual(["install", "run"]);
}, 30_000);

for (const scenario of ["spawned", "child-dead", "other-child", "post-unknown", "root-mismatch", "root-missing", "owner-unknown", "proc-mismatch"] as const) {
  test(`post-start attribution with simulated missing lsof:${scenario}`, () => {
    const { result, events, actions } = runPlain(scenario);
    expect(result.error).toBeUndefined();
    expect(actions).toEqual(["install", "run"]);
    expect(result.status, result.stdout + result.stderr).toBe(scenario === "spawned" ? 0 : 1);
    expect(events.some(e => e.kind === "auth")).toBe(scenario === "spawned");
    if (scenario !== "spawned") expect(result.stderr).toContain("Refusing init");
  }, 30_000);
}

test("a simulated listener reported after the simulated install refuses before spawn or credentials", () => {
  const { result, events, actions } = runPlain("install-race");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(actions).toEqual(["install"]);
  expect(result.stderr).toContain("pre-start port check failed");
  expect(events.some(e => e.kind === "auth")).toBe(false);
}, 30_000);

test("init polls simulated TCP readiness of the child before sending credentials", () => {
  const { result, events } = runPlain("child-starting");
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const firstAuth = events.findIndex(e => e.kind === "auth");
  expect(events.slice(0, firstAuth).filter(e => e.kind === "tcp" && e.port === HTTP_PORT).length).toBeGreaterThanOrEqual(4);
}, 30_000);

for (const scenario of ["lsof-child", "lsof-empty", "lsof-unknown"] as const) {
  test(`simulated macOS-branch child attribution:${scenario}`, () => {
    const { result, events } = runPlain(scenario);
    expect(result.status, result.stdout + result.stderr).toBe(scenario === "lsof-child" ? 0 : 1);
    expect(events.some(e => e.kind === "auth")).toBe(scenario === "lsof-child");
    if (scenario !== "lsof-child") expect(result.stderr).toContain("attribution to this data directory was not confirmed");
  }, 30_000);
}

for (const scenario of ["own-stopped", "own-stopped-real-free"] as const) {
  test(`a simulated instance stops before the credential gate: ${scenario}`, () => {
    const { result, events, actions } = runPlain(scenario);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toMatch(new RegExp(`port ${HTTP_PORT}(, pid 4242)?: TCP readiness check failed`));
    // flair#2568: this init spawned nothing — it found the instance running —
    // so the diagnostic names a single check and claims neither a wait nor a
    // spawned instance.
    expect(result.stderr).toContain(
      "TCP readiness check failed: no listener (phase: TCP readiness check of an instance this init did not spawn; checked once, no wait).",
    );
    expect(result.stderr).not.toContain("spawned instance to listen");
    expect(result.stderr).not.toMatch(/still free after \d+ms/);
    expect(result.stderr).not.toMatch(/has a listener|occupied|not attributed|attribution to this data directory/);
    expect(actions).toEqual([]);
    expect(events.some(e => e.kind === "auth")).toBe(false);
    const stopped = events.findIndex(e => e.kind === "stopped");
    expect(stopped).toBeGreaterThan(-1);
    expect(events.slice(stopped).some(e => e.kind === "attribution")).toBe(false);
  }, 30_000);
}

test("a rejected injected credential preserves admin-pass bytes", () => {
  const { result, adminPassPath, originalAdminPass, events, actions } = runPlain("own", HTTP_PORT, false);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("injected credential rejection");
  expect(readFileSync(adminPassPath)).toEqual(originalAdminPass);
  expect(actions).toEqual([]);
  expect(events.some(e => e.kind === "auth")).toBe(false);
}, 30_000);

test("a simulated HTTP listener whose injected PID changes after the health check refuses before the seed preflight sends credentials", () => {
  const { result, events } = runPlain("own-relisten");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const relisten = events.findIndex(e => e.kind === "relisten");
  expect(relisten).toBeGreaterThan(-1);
  expect(events.slice(relisten + 1).filter(e => e.kind === "auth" && e.url?.includes(`:${HTTP_PORT}/`))).toEqual([]);
  const refusal = result.stderr.split("\n").find(line => line.startsWith("Refusing init"));
  expect(refusal).toContain(`port ${HTTP_PORT}, pid 4243`);
  expect(refusal).toContain("attribution to this data directory was not confirmed");
}, 30_000);

async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (readFileSync(path, "utf8").trim()) return true;
    } catch {
      /* not written yet */
    }
    await Bun.sleep(25);
  }
  return false;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

test("the attribution fixture's keep-alive child survives poll ticks and exits with its wrapper", async () => {
  const run = runPlainWatch("free");
  const wrapperPid = run.proc.pid as number;
  const pids = new Set<number>([wrapperPid]);
  expect(wrapperPid).toBeGreaterThan(0);
  try {
    expect(await waitForFile(run.keepAlivePidFile, 20_000), "fixture spawns its keep-alive child").toBe(true);
    const childPid = Number(readFileSync(run.keepAlivePidFile, "utf8").trim());
    expect(childPid).toBeGreaterThan(0);
    pids.add(childPid);
    expect(await waitForFile(run.keepAliveReadyFile, 20_000), "fixture reaches its hold").toBe(true);
    expect(alive(childPid)).toBe(true);

    await Bun.sleep(400);
    expect(alive(wrapperPid), "wrapper alive before the kill").toBe(true);
    expect(alive(childPid), "child alive across poll ticks while its wrapper lives").toBe(true);

    process.kill(wrapperPid, "SIGKILL");

    const deadline = Date.now() + 5_000;
    while (alive(childPid) && Date.now() < deadline) await Bun.sleep(50);
    expect(alive(childPid), "child exits after its wrapper is killed").toBe(false);
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
}, 60_000);

/**
 * Whether the child is still running on Linux. Signal 0 also succeeds for an
 * exited child whose parent has not reaped it (state `Z`, `<defunct>`), so read
 * the kernel state there; on other platforms fall back to signal 0.
 */
function childRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
  if (process.platform !== "linux") return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    return state !== "Z" && state !== "X";
  } catch {
    return false;
  }
}

async function waitForChildStopped(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (childRunning(pid) && Date.now() < deadline) await Bun.sleep(25);
  return !childRunning(pid);
}

test("an early process.exit inside init stops the attribution fixture's keep-alive child", async () => {
  // "post-unknown" spawns the child, then `refuseUnknownListener` exits at
  // src/commands/init.ts:1014, before the fixture's finally would stop it.
  const run = runPlainEarlyExit("post-unknown");
  expect(run.result.error).toBeUndefined();
  expect(run.result.status, run.result.stdout + run.result.stderr).toBe(1);
  expect(run.events.some(e => e.kind === "probe")).toBe(true);
  expect(run.childPid).toBeGreaterThan(0);
  try {
    expect(await waitForChildStopped(run.childPid, 5_000), "keep-alive child is stopped after init exits").toBe(true);
  } finally {
    try {
      process.kill(run.childPid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}, 30_000);
