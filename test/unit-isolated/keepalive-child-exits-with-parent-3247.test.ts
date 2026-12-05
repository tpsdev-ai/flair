import { afterEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tempDir } from "../helpers/temp-dir.ts";

const ROOT = resolve(import.meta.dir, "../..");
const KEEP_ALIVE_CHILD = pathToFileURL(join(ROOT, "test/helpers/keepalive-with-parent.ts")).href;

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

test("the keep-alive child exits when its parent is killed", async () => {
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
  const parent: ChildProcess = spawn(process.execPath, ["--eval", wrapper], { cwd: home, stdio: "ignore" });
  expect(parent.pid).toBeGreaterThan(0);
  started.add(parent.pid as number);

  const childPid = await waitForPid(pidFile, 5_000);
  expect(childPid).toBeGreaterThan(0);
  started.add(childPid);
  expect(alive(childPid)).toBe(true);

  process.kill(parent.pid as number, "SIGKILL");

  const deadline = Date.now() + 5_000;
  while (alive(childPid) && Date.now() < deadline) await Bun.sleep(50);
  expect(alive(childPid)).toBe(false);
}, 20_000);
