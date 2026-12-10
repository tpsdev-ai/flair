import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

test("the HTTP owner check names a real foreign holder and signals nothing", async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("this test requires a local Harper spawn");
  const root = mkdtempSync(join(tmpdir(), "flair-owner-3324-"));
  const squatterScript = join(root, "squatter.cjs");
  writeFileSync(squatterScript, `
const { createServer } = require("node:http");
const { writeFileSync } = require("node:fs");
const server = createServer((req, res) => { res.writeHead(200); res.end(req.url === "/Health" ? '{"ok":true}' : "ok"); });
server.listen(0, "127.0.0.1", () => writeFileSync(process.argv[2], JSON.stringify({ port: server.address().port, pid: process.pid })));
setInterval(() => {}, 1000);
`);
  let harper: HarperInstance | undefined;
  let squatter: ReturnType<typeof Bun.spawn> | undefined;
  try {
    harper = await startHarper({ readinessTimeoutMs: 30_000 });
    const harperPid = harper.process?.pid;
    if (!harperPid) throw new Error("Harper reported no pid");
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

    const checkScript = join(root, "check.ts");
    writeFileSync(checkScript, `
import { decideHttpListenerOwner, formatHttpListenerOwnerMessage } from ${JSON.stringify(resolve(import.meta.dir, "../../src/lib/http-listener-owner.ts"))};
const [port, ownPid] = process.argv.slice(2).map(Number);
const verdict = await decideHttpListenerOwner({ host: "127.0.0.1", port }, ownPid);
const message = formatHttpListenerOwnerMessage(verdict, {});
if (verdict.kind === "foreign" || verdict.kind === "no-listener") {
  console.error(message);
  process.exit(1);
}
console.log(verdict.kind);
`);
    const check = Bun.spawn(["bun", checkScript, String(squatterHolder.port), String(harperPid)], {
      stdout: "pipe", stderr: "pipe",
    });
    const code = await check.exited;
    const stderr = await new Response(check.stderr).text();
    expect(code).not.toBe(0);
    expect(stderr).toContain(`process ${squatterHolder.pid}`);
    expect(stderr).toContain(`this instance's Harper (pid ${harperPid})`);

    // Nothing signalled the holder, and the real Harper is still serving.
    expect(() => process.kill(squatterHolder.pid, 0)).not.toThrow();
    const health = await fetch(`${harper.httpURL}/Health`, { signal: AbortSignal.timeout(3000) });
    expect(health.status).toBe(200);
  } finally {
    if (squatter) {
      try { process.kill(squatter.pid, "SIGKILL"); } catch { /* already gone */ }
      await squatter.exited;
    }
    if (harper) await stopHarper(harper);
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);
