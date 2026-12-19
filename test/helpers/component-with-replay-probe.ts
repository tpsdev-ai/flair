/**
 * component-with-replay-probe.ts — flair#2061.
 *
 * Composes a PRIVATE copy of the built component with ONE added resource,
 * test/fixtures/replay-probe-2061/probe.js, installed as
 * `dist/resources/zz-replay-probe-2061.js` so the component's own
 * `jsResource` glob loads it on every Harper thread. The probe drives the
 * two-worker replay scenario over Harper's thread mesh and writes its results
 * under ROOTPATH (see the probe's header).
 *
 * FIXTURE-ONLY composition, the same shape as component-without-migration-boot:
 * nothing under resources/ or src/ changes or references the probe, and the
 * production tree gains no capability.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PROBE_SOURCE_REL = join("test", "fixtures", "replay-probe-2061", "probe.js");
export const PROBE_TARGET_REL = join("dist", "resources", "zz-replay-probe-2061.js");
/** Where the probe writes, relative to the instance's ROOTPATH. */
export const PROBE_OUT_REL = "replay-probe-2061";

/** A probe resource: its source, where it is installed, and where it writes (relative to ROOTPATH). */
export interface ProbeFiles {
  source: string;
  target: string;
  out: string;
}

/** flair#2073's XAA jti probe (test/integration/xaa-jti-two-workers-2073.test.ts). */
export const XAA_JTI_PROBE: ProbeFiles = {
  source: join("test", "fixtures", "xaa-jti-probe-2073", "probe.js"),
  target: join("dist", "resources", "zz-xaa-jti-probe-2073.js"),
  out: "xaa-jti-probe-2073",
};

/** flair#2145's OAuth single-use probe (test/integration/oauth-single-use-two-workers-2145.test.ts). */
export const OAUTH_SINGLE_USE_PROBE: ProbeFiles = {
  source: join("test", "fixtures", "oauth-single-use-probe-2145", "probe.js"),
  target: join("dist", "resources", "zz-oauth-single-use-probe-2145.js"),
  out: "oauth-single-use-probe-2145",
};

/** flair#2688's OrgEventCatchup read recorder (test/integration/a2a-message-stream-2688.test.ts). */
export const CATCHUP_READ_PROBE: ProbeFiles = {
  source: join("test", "fixtures", "catchup-read-probe-2688", "probe.js"),
  target: join("dist", "resources", "zz-catchup-read-probe-2688.js"),
  out: "catchup-read-probe-2688",
};

/** The Memory read identity recorder (test/integration/agent-account-on-start.test.ts). */
export const AGENT_IDENTITY_PROBE: ProbeFiles = {
  source: join("test", "fixtures", "agent-identity-probe", "probe.js"),
  target: join("dist", "resources", "zz-agent-identity-probe.js"),
  out: "agent-identity-probe",
};

export interface ProbeComponent {
  /** Pass as `startHarper({ cwd })`. */
  dir: string;
  /** Pass as `startHarper({ harperBinDir })`. */
  sourceRoot: string;
  cleanup: () => void;
}

function repoRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function componentWithReplayProbe(opts: { sourceRoot?: string; probe?: ProbeFiles } = {}): ProbeComponent {
  const probe = opts.probe ?? { source: PROBE_SOURCE_REL, target: PROBE_TARGET_REL, out: PROBE_OUT_REL };
  const sourceRoot = opts.sourceRoot ?? repoRoot();
  if (!existsSync(join(sourceRoot, "dist", "resources", "agent-auth.js"))) {
    throw new Error(
      `componentWithReplayProbe: ${join(sourceRoot, "dist", "resources")} is not built — run \`bun run build\` first.`,
    );
  }
  const dir = mkdtempSync(join(tmpdir(), "flair-replay-probe-"));
  for (const entry of ["config.yaml", "package.json", "dist", "schemas"]) {
    const src = join(sourceRoot, entry);
    if (existsSync(src)) cpSync(src, join(dir, entry), { recursive: true });
  }
  const nm = join(sourceRoot, "node_modules");
  if (existsSync(nm)) symlinkSync(nm, join(dir, "node_modules"), "dir");
  cpSync(join(repoRoot(), probe.source), join(dir, probe.target));
  return {
    dir,
    sourceRoot,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
      } catch {
        /* best effort */
      }
    },
  };
}

/**
 * The identity a probe stamps into result.json, done.json and fatal.json: the
 * pid of the process that produced it. Harper runs its workers as threads in
 * the spawned process, so the stamp equals the `harper.process.pid` the test
 * awaited. `startHarper` reuses one installDir across its port-collision retry
 * attempts, so output left by a stopped attempt carries a different pid.
 */
export interface ProbeInstance {
  installDir: string;
  process: { pid?: number; exitCode: number | null } | null;
  getLog?: () => string;
}

function probeFile(path: string): Record<string, any> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null; // absent, or caught mid-write: the wait retries either way
  }
}

/**
 * Wait for the probe the test started to write result.json and done.json
 * under `installDir/<out>`, accepting a file only when its `probePid` stamp is
 * the started instance's pid (flair#3467). A stale fatal.json or done.json
 * from another attempt on the same installDir is ignored, not thrown.
 */
export async function waitForProbeResult(
  inst: ProbeInstance,
  opts: { out: string; deadlineMs: number; label: string },
): Promise<any> {
  const pid = inst.process?.pid;
  if (typeof pid !== "number") throw new Error(`${opts.label}: the started instance has no process pid`);
  const dir = join(inst.installDir, opts.out);
  const deadline = Date.now() + opts.deadlineMs;
  while (Date.now() < deadline) {
    const fatal = probeFile(join(dir, "fatal.json"));
    if (fatal?.probePid === pid) throw new Error(`${opts.label} failed: ${fatal.error}`);
    const done = probeFile(join(dir, "done.json"));
    if (done?.probePid === pid) {
      const result = probeFile(join(dir, "result.json"));
      if (result?.probePid === pid) return result;
    }
    if (inst.process && inst.process.exitCode !== null) {
      throw new Error(`Harper exited (${inst.process.exitCode}) before the probe finished`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const tail = (inst.getLog?.() ?? "").split("\n").slice(-60).join("\n");
  throw new Error(`${opts.label} did not finish within ${opts.deadlineMs / 1000}s. Harper log tail:\n${tail}`);
}
