import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { childRunning } from "../helpers/child-running.ts";
import { processGroupTarget, signalProcessGroup, stopChildOnExit } from "../helpers/stop-child-on-exit.ts";

test.each([0, 1, -5, 1.5, Number.NaN])("stopChildOnExit rejects pid %s before registering handlers", pid => {
  const exitBefore = process.listeners("exit");
  const sigtermBefore = process.listeners("SIGTERM");
  const calls: Array<[number, NodeJS.Signals]> = [];
  const fakeKill = (target: number, signal: NodeJS.Signals) => {
    calls.push([target, signal]);
  };
  let error: unknown;
  let exitAfter: typeof exitBefore = [];
  let sigtermAfter: typeof sigtermBefore = [];
  try {
    try {
      stopChildOnExit(pid, fakeKill);
    } catch (caught) {
      error = caught;
    }
    exitAfter = process.listeners("exit");
    sigtermAfter = process.listeners("SIGTERM");
  } finally {
    for (const listener of process.listeners("exit")) {
      if (!exitBefore.includes(listener)) process.removeListener("exit", listener);
    }
    for (const listener of process.listeners("SIGTERM")) {
      if (!sigtermBefore.includes(listener)) process.removeListener("SIGTERM", listener);
    }
  }
  expect(process.listenerCount("exit")).toBe(exitBefore.length);
  expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore.length);
  expect(process.listeners("exit")).toEqual(exitBefore);
  expect(process.listeners("SIGTERM")).toEqual(sigtermBefore);
  expect(exitAfter.length).toBe(exitBefore.length);
  expect(sigtermAfter.length).toBe(sigtermBefore.length);
  expect(exitAfter).toEqual(exitBefore);
  expect(sigtermAfter).toEqual(sigtermBefore);
  expect(error).toBeInstanceOf(RangeError);
  expect(calls).toEqual([]);
});

test("processGroupTarget throws unless the pid is an integer greater than 1", () => {
  for (const pid of [0, 1, -5, 1.5, Number.NaN]) {
    expect(() => processGroupTarget(pid)).toThrow(RangeError);
  }
  expect(processGroupTarget(4321)).toBe(-4321);
});

test("signalProcessGroup kills the negated pid and ignores ESRCH", () => {
  const calls: Array<[number, NodeJS.Signals]> = [];
  signalProcessGroup(4321, (pid, signal) => {
    calls.push([pid, signal]);
  });
  expect(calls).toEqual([[-4321, "SIGKILL"]]);

  const esrch = Object.assign(new Error("gone"), { code: "ESRCH" });
  const esrchCalls: Array<[number, NodeJS.Signals]> = [];
  expect(() => signalProcessGroup(4321, (pid, signal) => {
    esrchCalls.push([pid, signal]);
    throw esrch;
  })).not.toThrow();
  expect(esrchCalls).toEqual([[-4321, "SIGKILL"]]);
});

test("signalProcessGroup treats EPERM as gone when the group holds only zombies", () => {
  const eperm = Object.assign(new Error("denied"), { code: "EPERM" });
  const calls: Array<[number, NodeJS.Signals]> = [];
  expect(() =>
    signalProcessGroup(
      4321,
      (pid, signal) => {
        calls.push([pid, signal]);
        throw eperm;
      },
      () => "  101  4321 Z\n  102  4321 Z+\n",
    ),
  ).not.toThrow();
  expect(calls).toEqual([[-4321, "SIGKILL"]]);
});

test("signalProcessGroup rethrows EPERM when a live member remains in the group", () => {
  const eperm = Object.assign(new Error("denied"), { code: "EPERM" });
  let caught: unknown;
  try {
    signalProcessGroup(
      4321,
      () => {
        throw eperm;
      },
      () => "  \r\n  200 999 S\n  102 4321 Z+\n  101 4321 S+\n",
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(eperm);
});

test("signalProcessGroup ignores a live process in a different group", () => {
  const eperm = Object.assign(new Error("denied"), { code: "EPERM" });
  const calls: Array<[number, NodeJS.Signals]> = [];
  expect(() =>
    signalProcessGroup(
      4321,
      (pid, signal) => {
        calls.push([pid, signal]);
        throw eperm;
      },
      () => "  200   999 S\n",
    ),
  ).not.toThrow();
  expect(calls).toEqual([[-4321, "SIGKILL"]]);
});

test("signalProcessGroup rethrows EPERM when the process table cannot be read", () => {
  const eperm = Object.assign(new Error("denied"), { code: "EPERM" });
  let caught: unknown;
  try {
    signalProcessGroup(
      4321,
      () => {
        throw eperm;
      },
      () => {
        throw new Error("ps failed");
      },
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(eperm);
});

test("signalProcessGroup throws a non-ESRCH, non-EPERM error without reading the table", () => {
  const eacces = Object.assign(new Error("not permitted"), { code: "EACCES" });
  let read = false;
  expect(() =>
    signalProcessGroup(
      4321,
      () => {
        throw eacces;
      },
      () => {
        read = true;
        return "";
      },
    ),
  ).toThrow(eacces);
  expect(read).toBe(false);
});

test.each(["101 4321", "101 4321 Z extra", "not-a-pid 4321 Z", "101 not-a-pgid Z", "101.5 4321 Z", "101 4321.5 Z"])(
  "signalProcessGroup preserves EPERM for malformed row %s",
  row => {
    const eperm = Object.assign(new Error("denied"), { code: "EPERM" });
    let caught: unknown;
    try {
      signalProcessGroup(4321, () => { throw eperm; }, () => row);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(eperm);
  },
);

test("signalProcessGroup accepts an empty table and whitespace around a zombie row", () => {
  const eperm = Object.assign(new Error("denied"), { code: "EPERM" });
  for (const table of ["", "  \r\n\t101\t4321\tZ+  \r\n"]) {
    expect(() => signalProcessGroup(4321, () => { throw eperm; }, () => table)).not.toThrow();
  }
});

test("a successful group signal does not read the table", () => {
  let reads = 0;
  signalProcessGroup(4321, () => {}, () => { reads++; return ""; });
  expect(reads).toBe(0);
});

test("the default group kill stops a detached child with SIGKILL", async () => {
  const child = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  const exited = new Promise<NodeJS.Signals | null>((resolve, reject) => {
    child.once("exit", (_code, signal) => resolve(signal));
    child.once("error", reject);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(child.pid).toBeGreaterThan(1);
    signalProcessGroup(child.pid as number);
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("group signal did not stop the child")), 2_000);
    });
    expect(await Promise.race([exited, deadline])).toBe("SIGKILL");
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    await exited;
  }
}, 10_000);

test("the default process table distinguishes a live detached child from its reaped group", async () => {
  const child = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.once("exit", () => resolve());
    child.once("error", reject);
  });
  const eperm = Object.assign(new Error("denied"), { code: "EPERM" });
  try {
    const pid = child.pid as number;
    expect(pid).toBeGreaterThan(1);
    let caught: unknown;
    try {
      signalProcessGroup(pid, () => { throw eperm; });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(eperm);
    child.kill("SIGKILL");
    await exited;
    expect(() => signalProcessGroup(pid, () => { throw eperm; })).not.toThrow();
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
}, 10_000);

test("an early exit kills the child's process group, including its descendant", async () => {
  const home = mkdtempSync(join(tmpdir(), "stop-group-"));
  const childPidFile = join(home, "child.pid");
  const grandchildPidFile = join(home, "grandchild.pid");
  const stopHelper = pathToFileURL(join(import.meta.dir, "../helpers/stop-child-on-exit.ts")).href;
  const grandchildBody = "setInterval(() => {}, 1000);";
  const childBody = `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const grandchild = spawn(process.execPath, ["--eval", ${JSON.stringify(grandchildBody)}], { stdio: "ignore" });
    writeFileSync(${JSON.stringify(grandchildPidFile)}, String(grandchild.pid));
    setInterval(() => {}, 1000);
  `;
  const wrapperBody = `
    import { existsSync, writeFileSync } from "node:fs";
    import { spawn } from "node:child_process";
    const { stopChildOnExit } = await import(${JSON.stringify(stopHelper)});
    const child = spawn(process.execPath, ["--eval", ${JSON.stringify(childBody)}], { detached: true, stdio: "ignore" });
    writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
    child.unref();
    const deadline = Date.now() + 10_000;
    while (!existsSync(${JSON.stringify(grandchildPidFile)}) && Date.now() < deadline) await Bun.sleep(20);
    stopChildOnExit(child.pid);
    process.exit(0);
  `;
  const wrapper = spawn(process.execPath, ["--eval", wrapperBody], { stdio: "ignore", timeout: 20_000 });
  const wrapperPid = wrapper.pid as number;
  let childPid = 0;
  let grandchildPid = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("wrapper did not exit")), 15_000);
      wrapper.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      wrapper.once("error", reject);
    });
    childPid = Number(readFileSync(childPidFile, "utf8").trim());
    grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
    expect(childPid).toBeGreaterThan(1);
    expect(grandchildPid).toBeGreaterThan(1);
    const deadline = Date.now() + 5_000;
    while ((childRunning(childPid) || childRunning(grandchildPid)) && Date.now() < deadline) await Bun.sleep(50);
    expect(childRunning(childPid), "child is gone").toBe(false);
    expect(childRunning(grandchildPid), "grandchild is gone").toBe(false);
  } finally {
    for (const pid of [childPid, grandchildPid]) {
      if (pid > 1 && childRunning(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
    }
    if (wrapper.exitCode === null) {
      try {
        process.kill(wrapperPid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
