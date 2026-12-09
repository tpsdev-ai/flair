import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { drainProcessOutput } from "../helpers/harper-lifecycle";

function inheritedPipes(holdMs: number) {
  const child = spawn("node", ["-e", `
    const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`
      setTimeout(() => {
        console.log("late stdout");
        console.error("late stderr");
      }, ${holdMs});
    `)}], { stdio: ["ignore", 1, 2] });
    child.once("spawn", () => process.exit(0));
  `], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { output += chunk.toString(); });
  return { child, output: () => output };
}

test("drain captures stdout and stderr from inherited pipes after parent exit", async () => {
  const { child, output } = inheritedPipes(150);
  const closed = once(child, "close");
  try {
    await once(child, "exit");
    expect(output()).toBe("");
    await drainProcessOutput(child);
    expect(output()).toContain("late stdout\n");
    expect(output()).toContain("late stderr\n");
    expect(child.stdout.closed).toBe(true);
    expect(child.stderr.closed).toBe(true);
    await drainProcessOutput(child);
  } finally {
    await closed;
  }
});

test("drain returns at its cap while a descendant holds the pipes", async () => {
  const { child } = inheritedPipes(1500);
  const closed = once(child, "close");
  try {
    await once(child, "exit");
    const listeners = [child.stdout.listenerCount("close"), child.stderr.listenerCount("close")];
    const start = performance.now();
    await drainProcessOutput(child, 100);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(80);
    expect(elapsed).toBeLessThan(1000);
    expect(child.stdout.closed).toBe(false);
    expect(child.stderr.closed).toBe(false);
    expect([child.stdout.listenerCount("close"), child.stderr.listenerCount("close")]).toEqual(listeners);
  } finally {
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
