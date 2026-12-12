// Child probe for the re-import case. It runs under `bun test` in its own
// process and evaluates two distinct copies of the boot module, each importing
// the same adapter fixture. The fixture counts reads on globalThis, so a second
// evaluation of the boot module is observable; the stable global registry key
// must keep it to one.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

test("a main-thread re-import publishes only once", async () => {
  const root = process.env.PROBE_ROOT;
  const dir = process.env.PROBE_DIR;
  const repo = process.env.PROBE_REPO;
  if (!root || !dir || !repo) throw new Error("PROBE_ROOT, PROBE_DIR and PROBE_REPO are required");
  mkdirSync(root, { recursive: true });
  chmodSync(root, 0o700);
  writeFileSync(join(root, "hdb.pid"), String(process.pid));
  mkdirSync(dir, { recursive: true });

  const adapter = join(dir, "adapter.ts");
  writeFileSync(
    adapter,
    [
      "export function readHarperRuntimeIdentity() {",
      '  const key = Symbol.for("flair.probe.reads");',
      "  const state = globalThis as unknown as Record<symbol, number>;",
      "  state[key] = (state[key] ?? 0) + 1;",
      '  return { root: process.env.PROBE_ROOT!, port: 45678, flairVersion: "0.0.0-fixture", harperVersion: "5.3.6" };',
      "}",
      "export function harperWarning() {}",
      "export function formatThrown(err: unknown) { return String(err); }",
      "",
    ].join("\n"),
  );

  const bootSource = join(repo, "src", "daemon-identity-boot.ts");
  const sidecarSource = join(repo, "src", "lib", "daemon-sidecar.ts");
  const adapterUrl = pathToFileURL(adapter).href;
  const sidecarUrl = pathToFileURL(sidecarSource).href;
  const source = readFileSync(bootSource, "utf-8")
    .replace('"./lib/harper-runtime-identity.js"', JSON.stringify(adapterUrl))
    .replace('"./lib/daemon-sidecar.js"', JSON.stringify(sidecarUrl));

  const first = join(dir, "boot-a.ts");
  const second = join(dir, "boot-b.ts");
  writeFileSync(first, source);
  writeFileSync(second, source);
  await import(pathToFileURL(first).href);
  await import(pathToFileURL(second).href);

  const reads = (globalThis as unknown as Record<symbol, number>)[Symbol.for("flair.probe.reads")] ?? 0;
  expect(reads).toBe(1);

  const record = JSON.parse(readFileSync(join(root, "flair-daemon.json"), "utf-8"));
  expect(record.pid).toBe(process.pid);
  expect(record.port).toBe(45678);
  console.log("PROBE_OK");
});
