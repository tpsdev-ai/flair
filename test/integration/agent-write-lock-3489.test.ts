/**
 * agent-write-lock-3489.test.ts — flair#3489 slice 1, real Harper: two
 * `withAgentWriteLock` calls on one Agent id exclude each other through the
 * Agent table's real `primaryStore`, and two different ids do not; a real
 * registration held at its transaction pause point excludes the helper on the
 * same id (sent as a number and as a string) and not on another id.
 *
 * A test-only resource is added to a private copy of the built component
 * (same pattern as visibility-backfill-row-without-id-3293): one request starts
 * a holder, waits until it is admitted, then runs a second acquisition on the
 * same or a different id and reports the outcomes. A third acquisition after
 * the holder settles shows the key is free again. Nothing is skipped: a
 * missing admission fails the case. The copy has its own node_modules, with
 * harper linked to the package this lane runs.
 *
 * Two Harper versions run via `FLAIR_TEST_HARPER_BIN_DIR` +
 * `FLAIR_TEST_EXPECT_HARPER_VERSION` (the `agent-write-serialization` lane).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import nacl from "tweetnacl";
import {
  HARPER_START_BUDGET_MS,
  HARPER_STOP_BUDGET_MS,
  startHarper,
  stopHarper,
  type HarperInstance,
} from "../helpers/harper-lifecycle";

const MODULE_REL = join("dist", "resources", "zz-test-agent-write-lock-3489.js");
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);

const RESOURCE_SRC = `import { Resource, databases } from "harper";
import { withAgentWriteLock } from "./agent-write-lock.js";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export class AgentWriteLock3489 extends Resource {
  async post(data) {
    const store = databases.flair.Agent.primaryStore;
    if (data.info) return { main: process.argv[1] };
    if (Array.isArray(data.probe)) {
      const probe = [];
      for (const id of data.probe) {
        probe.push((await withAgentWriteLock(store, id, async () => String(id), { attempts: 3, waitMs: 5 })).kind);
      }
      return { probe };
    }
    const a = String(data.a);
    const b = String(data.b ?? data.a);
    let aRunning = false;
    let aAdmitted = false;
    let bRan = false;
    const first = withAgentWriteLock(store, a, async () => {
      aRunning = true;
      aAdmitted = true;
      await sleep(Number(data.holdMs ?? 150));
      aRunning = false;
      return "a";
    }, { attempts: 40, waitMs: 5 });
    const deadline = Date.now() + 5000;
    while (!aAdmitted && Date.now() < deadline) await sleep(1);
    if (!aAdmitted) return { error: "holder never admitted" };
    const second = await withAgentWriteLock(store, b, async () => {
      bRan = true;
      return "b";
    }, { attempts: 3, waitMs: 5 });
    const aStillRunning = aRunning;
    const firstOutcome = await first;
    const after = await withAgentWriteLock(store, b, async () => "c", { attempts: 3, waitMs: 5 });
    return { first: firstOutcome.kind, second: second.kind, bRan, aStillRunning, after: after.kind };
  }
}
`;

let harper: HarperInstance;
let appDir: string;
let pauseDir: string;
let checkoutHarperReal: string;
/** A numeric-looking id: registration and the helper both key it as the string. */
const REGISTER_ID = "34890001";

function assertOwnInstance(h: HarperInstance): void {
  for (const url of [new URL(h.httpURL), new URL(h.opsURL)]) {
    const port = Number(url.port);
    if (url.hostname !== "127.0.0.1" || !(port > 0) || PROTECTED_PORTS.has(port)) throw new Error(`refusing ${url.href}`);
  }
  if (h.external || !h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing: not this file's own Harper");
}

const basic = () => "Basic " + Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64");

async function post(url: string, body: Record<string, unknown>): Promise<{ status: number; text: string }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basic() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, text: await res.text() };
}

async function run(body: Record<string, unknown>): Promise<any> {
  const { status, text } = await post(`${harper.httpURL}/AgentWriteLock3489`, body);
  expect(status, text.slice(0, 300)).toBe(200);
  return JSON.parse(text);
}

async function ops(op: Record<string, unknown>): Promise<any> {
  const { status, text } = await post(harper.opsURL, { database: "flair", ...op });
  expect(status, `${op.operation} returned ${status}: ${text.slice(0, 300)}`).toBeLessThan(300);
  return text.length ? JSON.parse(text) : null;
}

/** The file's text once it is non-empty, or null at the deadline (read only: no stat). */
async function waitForText(path: string, ms: number): Promise<string | null> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, "utf8");
      if (text) return text;
    } catch {
      // Retry read errors until the deadline.
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
}

/** The harper package this lane runs: the matrix prefix's, else the checkout's. */
function expectedHarperRoot(): string {
  const binDir = process.env.FLAIR_TEST_HARPER_BIN_DIR;
  return realpathSync(join(binDir ? binDir : resolve("."), "node_modules", "harper"));
}

/**
 * The component's own node_modules: harper linked directly to the package this
 * lane runs, and each other runtime dependency linked by name. Harper's loader
 * replaces a component's `node_modules/harper` that is not the running package;
 * here that entry is the component's own link, never the checkout's.
 */
function linkComponentDependencies(dir: string): void {
  const modules = join(dir, "node_modules");
  mkdirSync(modules);
  symlinkSync(expectedHarperRoot(), join(modules, "harper"), "dir");
  const deps = Object.keys(JSON.parse(readFileSync(resolve("package.json"), "utf8")).dependencies ?? {});
  for (const name of deps) {
    if (name === "harper" || name.startsWith("@types/")) continue;
    const target = join(modules, name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(realpathSync(resolve("node_modules", name)), target, "dir");
  }
}

beforeAll(async () => {
  checkoutHarperReal = realpathSync(resolve("node_modules", "harper"));
  appDir = mkdtempSync(join(tmpdir(), "flair-3489-agent-write-lock-app-"));
  pauseDir = mkdtempSync(join(tmpdir(), "flair-3489-agent-write-lock-pause-"));
  for (const name of ["dist", "schemas", "config.yaml", "package.json"]) {
    if (existsSync(resolve(name))) cpSync(resolve(name), join(appDir, name), { recursive: true });
  }
  if (!existsSync(join(appDir, "dist", "resources", "agent-write-lock.js"))) {
    throw new Error("agent-write-lock-3489: dist/ is not built — run `bun run build` first");
  }
  writeFileSync(join(appDir, MODULE_REL), RESOURCE_SRC);
  linkComponentDependencies(appDir);
  harper = await startHarper({
    cwd: appDir,
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir },
  });
  assertOwnInstance(harper);
  await ops({
    operation: "insert",
    table: "Agent",
    records: [{ id: REGISTER_ID, name: REGISTER_ID, role: "agent", status: "active", publicKey: "pending", createdAt: new Date().toISOString() }],
  });
}, HARPER_START_BUDGET_MS + 60_000);

afterAll(async () => {
  let stopped = false;
  try {
    if (harper) await stopHarper(harper);
    stopped = true;
  } finally {
    // stopHarper does not own these directories. Remove them here whether or
    // not it rejected, one try per directory.
    const failures: unknown[] = [];
    for (const [dir, maxRetries] of [[appDir, 4], [pauseDir, 0]] as const) {
      if (!dir) continue;
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      // With stopHarper's error pending, log these beside it rather than replace it.
      if (stopped) throw new AggregateError(failures, "fixture directory removal failed");
      console.error("[agent-write-lock-3489] fixture directory removal failed after stopHarper rejected:", failures);
    }
  }
}, HARPER_STOP_BUDGET_MS);

describe("flair#3489 slice 1 — the Agent write lock on the real primaryStore", () => {
  test("two calls on the same id exclude each other", async () => {
    const result = await run({ a: "agent-a", b: "agent-a", holdMs: 150 });
    expect(result.error).toBeUndefined();
    expect(result.first).toBe("done");
    expect(result.second).toBe("busy");
    expect(result.bRan).toBe(false);
    expect(result.aStillRunning).toBe(true);
    expect(result.after).toBe("done");
  }, 60_000);

  test("two different ids do not exclude each other", async () => {
    const result = await run({ a: "agent-a", b: "agent-b", holdMs: 150 });
    expect(result.error).toBeUndefined();
    expect(result.first).toBe("done");
    expect(result.second).toBe("done");
    expect(result.bRan).toBe(true);
    expect(result.aStillRunning).toBe(true);
    expect(result.after).toBe("done");
  }, 60_000);

  test("a registration held at its transaction pause point excludes the helper on its id and not on another", async () => {
    const point = "agent-key-register";
    writeFileSync(join(pauseDir, `arm.${point}`), "");
    const publicKey = Buffer.from(nacl.sign.keyPair().publicKey).toString("base64url");
    // The registration body carries the id as a JSON number; it keys the lock as the string.
    const registration = post(`${harper.httpURL}/AgentKeyRegister`, { agentId: Number(REGISTER_ID), publicKey });
    let released = false;
    try {
      expect(await waitForText(join(pauseDir, `paused.${point}`), 20_000), "registration never paused").not.toBeNull();
      const during = await run({ probe: [Number(REGISTER_ID), REGISTER_ID, "34890002"] });
      expect(during.probe).toEqual(["busy", "busy", "done"]);
      writeFileSync(join(pauseDir, `go.${point}`), "");
      released = true;
      const { status, text } = await registration;
      expect(status, text.slice(0, 300)).toBe(200);
      expect(await waitForText(join(pauseDir, `released.${point}`), 5_000)).toBe("go");
      const after = await run({ probe: [REGISTER_ID, Number(REGISTER_ID)] });
      expect(after.probe).toEqual(["done", "done"]);
    } finally {
      if (!released) writeFileSync(join(pauseDir, `go.${point}`), "");
    }
  }, 60_000);

  test("the component runs this lane's harper through its own link; the checkout's harper is unchanged", async () => {
    const expected = expectedHarperRoot();
    expect(realpathSync(join(appDir, "node_modules", "harper"))).toBe(expected);
    const { main } = await run({ info: true });
    expect(realpathSync(main).startsWith(expected + "/")).toBe(true);
    expect(realpathSync(resolve("node_modules", "harper"))).toBe(checkoutHarperReal);
  }, 60_000);
});
