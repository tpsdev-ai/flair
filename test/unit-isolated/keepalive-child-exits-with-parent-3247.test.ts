import { afterEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tempDir } from "../helpers/temp-dir.ts";

const ROOT = resolve(import.meta.dir, "../..");
const KEEP_ALIVE_CHILD = pathToFileURL(join(ROOT, "test/helpers/keepalive-with-parent.ts")).href;
/** The budget the PR states for the child to be gone after its parent is killed. */
const EXIT_BUDGET_MS = 5_000;
/** Four 100 ms poll ticks of `keepAliveChildScript`. */
const ALIVE_ACROSS_MS = 400;

const started = new Set<number>();

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

afterEach(() => {
  for (const pid of started) kill(pid);
  started.clear();
});

async function waitForPid(pidFile: string, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(pidFile, "utf8").trim();
      if (text) return Number(text);
    } catch {
      /* not written yet */
    }
    await Bun.sleep(25);
  }
  return 0;
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid) && Date.now() < deadline) await Bun.sleep(50);
  return !alive(pid);
}

test("the keep-alive child survives poll ticks and exits when its parent is killed", async () => {
  const home = tempDir("kac-");
  const pidFile = join(home, "child.pid");
  const wrapper = `
    import { spawn } from "node:child_process";
    const { keepAliveChildScript } = await import(${JSON.stringify(KEEP_ALIVE_CHILD)});
    const child = spawn(process.execPath, ["--eval", keepAliveChildScript(process.pid)], { detached: true, stdio: "ignore" });
    child.unref();
    await Bun.write(${JSON.stringify(pidFile)}, String(child.pid));
    setInterval(() => {}, 1000);
  `;
  const parent: ChildProcess = spawn(process.execPath, ["--eval", wrapper], { cwd: home, stdio: "ignore", timeout: EXIT_BUDGET_MS + 15_000 });
  expect(parent.pid).toBeGreaterThan(0);
  started.add(parent.pid as number);

  const childPid = await waitForPid(pidFile, 5_000);
  expect(childPid).toBeGreaterThan(0);
  started.add(childPid);
  expect(alive(childPid)).toBe(true);

  await Bun.sleep(ALIVE_ACROSS_MS);
  expect(alive(parent.pid as number), "parent alive before the kill").toBe(true);
  expect(alive(childPid), "child alive across poll ticks while its parent lives").toBe(true);

  process.kill(parent.pid as number, "SIGKILL");

  expect(await waitForExit(childPid, EXIT_BUDGET_MS), "child exits after its parent is killed").toBe(true);
}, 20_000);
