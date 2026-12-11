import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

test("a squatter answering /Health is named by the real start path, not signalled, and Harper keeps serving", async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("this test requires a local Harper spawn");
  const root = mkdtempSync(join(tmpdir(), "flair-owner-3324-"));
  const home = join(root, "home");
  const startDataDir = join(home, ".flair-data");
  mkdirSync(startDataDir, { recursive: true, mode: 0o700 });
  const squatterScript = join(root, "squatter.cjs");
  writeFileSync(squatterScript, `
const { createServer } = require("node:http");
const { writeFileSync } = require("node:fs");
const server = createServer((req, res) => { res.writeHead(200); res.end(req.url === "/Health" ? '{"ok":true}' : "ok"); });
server.listen(0, "127.0.0.1", () => writeFileSync(process.argv[2], JSON.stringify({ port: server.address().port, pid: process.pid })));
setInterval(() => {}, 1000);
`);
  const startScript = join(root, "start.ts");
  writeFileSync(startScript, `
import { startFlairDirect } from ${JSON.stringify(resolve(import.meta.dir, "../../src/cli.ts"))};
const [port, dataDir] = process.argv.slice(2);
try {
  await startFlairDirect(Number(port), dataDir);
  process.exit(0);
} catch (err) {
  console.error(err?.message ?? String(err));
  process.exit(1);
}
`);
  let harper: HarperInstance | undefined;
  let squatter: ReturnType<typeof Bun.spawn> | undefined;
  const killSpawnedHarper = () => {
    for (const name of ["flair-daemon.json", "hdb.pid"]) {
      try {
        const raw = readFileSync(join(startDataDir, name), "utf8").trim();
        const pid = name === "hdb.pid" ? Number(raw) : Number((JSON.parse(raw) as { pid?: number }).pid);
        if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
      } catch { /* no pid file: the spawn did not write one */ }
    }
  };
  try {
    // A real Harper that must keep serving across the failed start below.
    harper = await startHarper({ readinessTimeoutMs: 30_000 });
    const harperPid = harper.process?.pid;
    if (!harperPid) throw new Error("Harper reported no pid");

    // The squatter answers /Health on a port the start path will probe.
    const ready = join(root, "squatter-ready.json");
    squatter = Bun.spawn(["node", squatterScript, ready], { stdout: "ignore", stderr: "pipe" });
    let holder: { port: number; pid: number } | undefined;
    const deadline = Date.now() + 10_000;
    while (!holder && Date.now() < deadline) {
      try { holder = JSON.parse(readFileSync(ready, "utf8")) as { port: number; pid: number }; }
      catch { await Bun.sleep(20); }
    }
    expect(holder).toBeDefined();
    const squatterHolder = holder!;

    const env: Record<string, string> = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_|ROOTPATH$)/.test(key)),
    ) as Record<string, string>;
    Object.assign(env, { HOME: home, USERPROFILE: home });
    const start = Bun.spawn(["bun", startScript, String(squatterHolder.port), startDataDir], {
      env, stdout: "pipe", stderr: "pipe",
    });
    const code = await start.exited;
    const stderr = await new Response(start.stderr).text();
    expect(code).not.toBe(0);
    expect(stderr).toContain(`HTTP port ${squatterHolder.port} is held by process ${squatterHolder.pid}`);

    // The squatter was not signalled.
    expect(() => process.kill(squatterHolder.pid, 0)).not.toThrow();
    // The already-running Harper is still serving.
    const health = await fetch(`${harper.httpURL}/Health`, { signal: AbortSignal.timeout(3000) });
    expect(health.status).toBe(200);
  } finally {
    killSpawnedHarper();
    if (squatter) {
      try { process.kill(squatter.pid, "SIGKILL"); } catch { /* already gone */ }
      await squatter.exited;
    }
    if (harper) await stopHarper(harper);
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);
