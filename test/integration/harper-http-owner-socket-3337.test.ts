import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { httpSocketOwners } from "../helpers/harper-http-owner";

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await Promise.race([
    new Promise(resolve => child.once("exit", resolve)),
    new Promise(resolve => setTimeout(resolve, 5_000)),
  ]);
}

test("httpSocketOwners returns the pid of a real listener child", async () => {
  if (process.platform !== "linux" && process.platform !== "darwin") return;
  const script = [
    'const net = require("node:net");',
    "const server = net.createServer(socket => socket.end());",
    'server.listen(0, "127.0.0.1", () => {',
    '  process.stdout.write(String(server.address().port) + "\\n");',
    "});",
  ].join("\n");
  const fixture = mkdtempSync(join(tmpdir(), "flair-owner-listener-"));
  let listener: ChildProcess | undefined;
  try {
    const child = spawn(process.execPath, ["-e", script], {
      cwd: fixture, env: { PATH: process.env.PATH },
      stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
    });
    listener = child;
    const port = await new Promise<number>((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(new Error("listener child did not report a port")), 10_000);
      child.stdout?.on("data", chunk => {
        buffer += chunk.toString();
        if (!buffer.includes("\n")) return;
        clearTimeout(timer);
        resolve(Number(buffer.split("\n")[0]));
      });
      child.on("error", err => { clearTimeout(timer); reject(err); });
      child.on("exit", code => {
        if (!buffer.includes("\n")) { clearTimeout(timer); reject(new Error(`listener child exited ${code}`)); }
      });
    });
    const owners = httpSocketOwners(port);
    expect(owners.available).toBe(true);
    expect(owners.pids).toContain(child.pid!);
  } finally {
    if (listener) await stopChild(listener);
    rmSync(fixture, { recursive: true, force: true });
  }
}, 30_000);
