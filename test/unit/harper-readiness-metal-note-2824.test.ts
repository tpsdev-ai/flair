// flair#2824 — a readiness timeout names the embedding engine's Metal library
// load when the captured Harper log shows one.
//
// On a fresh CI macOS runner ggml's Metal library load ran inside the first
// test Harper's readiness wait, which then ran out. The log lines below are ggml's own
// (as harper-fabric-embeddings 0.5.0's addon prints them). The parser cases need
// no Harper; the startHarper cases boot a stub `harper.js` that installs, logs
// those lines and leaves its ports closed, so the real readiness wait times out.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { metalLibraryLoadNote, startHarper } from "../helpers/harper-lifecycle.js";

const STARTED = "ggml_metal_library_init: using embedded metal library";
const LOADED = (sec: string) => `ggml_metal_library_init: loaded in ${sec} sec`;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A root whose node_modules/harper/dist/bin/harper.js installs at once and, on `run`, logs `lines` and stays up. */
function stubHarperRoot(lines: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "flair-2824-stub-"));
  dirs.push(root);
  const bin = join(root, "node_modules", "harper", "dist", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "harper.js"),
    [
      `if (process.argv[2] === "install") process.exit(0);`,
      `console.log("Domain socket listening on stub");`,
      ...lines.map((line) => `console.error(${JSON.stringify(line)});`),
      `setInterval(() => {}, 1000);`,
    ].join("\n"),
  );
  return root;
}

async function readinessFailure(lines: string[]): Promise<string> {
  const root = stubHarperRoot(lines);
  try {
    await startHarper({ cwd: root, harperBinDir: root, readinessTimeoutMs: 1_000 });
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("startHarper resolved against a stub that leaves its ports closed");
}

describe("flair#2824: the Metal library load note", () => {
  test("a finished load reports the duration from the last 'loaded in' line", () => {
    expect(metalLibraryLoadNote(`x\n${STARTED}\n${LOADED("39.981")}\ny`)).toBe(
      "the embedding engine's Metal library load (ggml_metal_library_init) took 39.981 s",
    );
    expect(metalLibraryLoadNote(`${STARTED}\n${LOADED("0.025")}\n${STARTED}\n${LOADED("12.5")}`)).toContain("took 12.5 s");
  });

  test("more start lines than 'loaded in' lines are not reported as one finished load", () => {
    // A start, its "loaded in" line, then another start.
    expect(metalLibraryLoadNote(`${STARTED}\n${LOADED("0.025")}\n${STARTED}\n`)).toBe(
      `1 of the embedding engine's 2 Metal library loads (ggml_metal_library_init) logged no "loaded in" line; the last logged load took 0.025 s`,
    );
    // Two start lines, then one "loaded in" line.
    expect(metalLibraryLoadNote(`${STARTED}\n${STARTED}\n${LOADED("3.2")}\n`)).toBe(
      `1 of the embedding engine's 2 Metal library loads (ggml_metal_library_init) logged no "loaded in" line; the last logged load took 3.2 s`,
    );
  });

  test("a load that started and logged no 'loaded in' line says so", () => {
    expect(metalLibraryLoadNote(`[http/1] [info]: Loading application\n${STARTED}\n`)).toBe(
      `the embedding engine's Metal library load (ggml_metal_library_init) started and logged no "loaded in" line`,
    );
  });

  test("a log with no ggml_metal_library_init line yields no note", () => {
    expect(metalLibraryLoadNote("")).toBeNull();
    expect(metalLibraryLoadNote("ggml_metal_device_init: GPU name:   MTL0\nloaded in 3 sec")).toBeNull();
  });
});

describe("flair#2824: the readiness timeout carries the note", () => {
  test("an unfinished load is named after the process state, before the Harper log", async () => {
    const message = await readinessFailure([STARTED]);
    expect(message).toMatch(/^Harper at http:\/\/127\.0\.0\.1:\d+ did not become ready within 1000ms \(/);
    expect(message).toContain(
      `Process still alive. Captured log: the embedding engine's Metal library load (ggml_metal_library_init) started and logged no "loaded in" line. Harper log:\n`,
    );
  }, 15_000);

  test("a finished load is named with its duration", async () => {
    const message = await readinessFailure([STARTED, LOADED("39.981")]);
    expect(message).toContain("Captured log: the embedding engine's Metal library load (ggml_metal_library_init) took 39.981 s. Harper log:\n");
  }, 15_000);

  test("a log without the load lines keeps the message without a note", async () => {
    const message = await readinessFailure([]);
    expect(message).toContain("Process still alive. Harper log:\n");
    expect(message).not.toContain("Captured log:");
  }, 15_000);
});
