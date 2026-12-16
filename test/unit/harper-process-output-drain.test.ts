import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Writable } from "node:stream";
import { drainProcessOutput } from "../helpers/harper-lifecycle";

// The descendant holds the inherited stdout/stderr pipes and writes only after
// the test releases it through the extra stdio pipe at fd 3. No timer decides
// when the write lands, so a loaded host cannot make it race the assertions.
// fd 4 is a start marker: the outer child exits only once the descendant has
// begun its script, so a released write always follows an observed exit.
function heldDescendant() {
  const child = spawn("node", ["-e", `
    const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`
      const fs = require("node:fs");
      fs.writeSync(4, "s");
      fs.readSync(3, Buffer.alloc(1), 0, 1, null);
      console.log("late stdout");
      console.error("late stderr");
    `)}], { stdio: ["ignore", 1, 2, 3, "pipe"] });
    child.stdio[4].once("data", () => process.exit(0));
  `], { stdio: ["ignore", "pipe", "pipe", "pipe"] });
  const { stdout, stderr } = child;
  if (!stdout || !stderr) throw new Error("expected piped stdout and stderr");
  let output = "";
  stdout.on("data", chunk => { output += chunk.toString(); });
  stderr.on("data", chunk => { output += chunk.toString(); });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    (child.stdio[3] as Writable).end("release");
  };
  return { child, stdout, stderr, output: () => output, release };
}

test("drain captures stdout and stderr from inherited pipes after parent exit", async () => {
  const { child, stdout, stderr, output, release } = heldDescendant();
  const closed = once(child, "close");
  try {
    await once(child, "exit");
    expect(output()).toBe("");
    const draining = drainProcessOutput(child);
    release();
    await draining;
    expect(output()).toContain("late stdout\n");
    expect(output()).toContain("late stderr\n");
    expect(stdout.closed).toBe(true);
    expect(stderr.closed).toBe(true);
    await drainProcessOutput(child);
  } finally {
    release();
    await closed;
  }
});

test("drain returns at its cap while a descendant holds the pipes", async () => {
  const { child, stdout, stderr, release } = heldDescendant();
  const closed = once(child, "close");
  try {
    await once(child, "exit");
    const listeners = [stdout.listenerCount("close"), stderr.listenerCount("close")];
    const start = performance.now();
    await drainProcessOutput(child, 100);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(80);
    expect(elapsed).toBeLessThan(1000);
    expect(stdout.closed).toBe(false);
    expect(stderr.closed).toBe(false);
    expect([stdout.listenerCount("close"), stderr.listenerCount("close")]).toEqual(listeners);
  } finally {
    release();
    await closed;
  }
});

test("drain skips missing pipes", async () => {
  const child = spawn("node", ["-e", ""], { stdio: "ignore" });
  try {
    await drainProcessOutput(child);
  } finally {
    await once(child, "exit");
  }
});
