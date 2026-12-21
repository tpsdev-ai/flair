/**
 * http-bind-wildcard-doctor-3481.test.ts — flair#3481.
 *
 * `flair doctor` reports a configured HTTP bind the credential guard's listener
 * proof cannot accept for the `127.0.0.1` endpoint: a `::` bind on every
 * platform, `0.0.0.0` off Linux. The decision is pure. CLI cases cover the
 * warning and issue accounting with and without `--fix`, including `--dry-run`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { httpBindListenerProofFinding, wildcardFamilyOfHttpBindHost } from "../../src/lib/http-bind-proof.js";
import { tempDir } from "../helpers/temp-dir.ts";

const CLI_SOURCE = join(import.meta.dirname, "..", "..", "src", "cli.ts");
const DEAD_PORT = "59993";
const REMEDY = "For direct starts, set FLAIR_HTTP_BIND=127.0.0.1, or unset it and set httpBind: 127.0.0.1 in the active Flair configuration. " +
  "If a service defines the HTTP bind, update that setting. Restart Harper.";

const homes: string[] = [];
afterEach(() => {
  homes.length = 0; // the tempDir helper sweeps its own directories
});

function runDoctor({ envBind, configBind }: { envBind?: string; configBind?: string } = {}): string {
  const home = tempDir("flair-3481-doctor-home-");
  const cwd = tempDir("flair-3481-doctor-cwd-");
  homes.push(home, cwd);
  if (configBind !== undefined) {
    mkdirSync(join(home, ".flair"), { recursive: true });
    writeFileSync(join(home, ".flair", "config.yaml"), `httpBind: ${configBind}\n`);
  }
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home };
  if (envBind === undefined) delete env.FLAIR_HTTP_BIND;
  else env.FLAIR_HTTP_BIND = envBind;
  const r = spawnSync("bun", [CLI_SOURCE, "doctor", "--port", DEAD_PORT], {
    cwd,
    env,
    timeout: 60_000,
    encoding: "utf8",
  });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}

/** The issue count in doctor's summary line (0 when it says "No issues found"). */
function issueCount(output: string): number {
  const m = output.match(/^\s*[\u2717\u2713]\s+(\d+) issues? found/m);
  return m ? Number(m[1]) : 0;
}

/** The fixed count in doctor's summary line (0 when it names none). */
function fixedCount(output: string): number {
  const m = output.match(/(\d+) fixed/m);
  return m ? Number(m[1]) : 0;
}

/** `doctor --fix` against a persisted bind, with the configuration left in the returned home. */
function runDoctorFix(configBind: string, extra: readonly string[] = []): { output: string; home: string } {
  const home = tempDir("flair-3481-doctor-fix-home-");
  const cwd = tempDir("flair-3481-doctor-fix-cwd-");
  mkdirSync(join(home, ".flair"), { recursive: true });
  writeFileSync(join(home, ".flair", "config.yaml"), `httpBind: ${configBind}\n`);
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.FLAIR_HTTP_BIND;
  const r = spawnSync("bun", [CLI_SOURCE, "doctor", "--port", DEAD_PORT, "--fix", ...extra], {
    cwd,
    env,
    timeout: 60_000,
    encoding: "utf8",
  });
  return { output: `${r.stdout ?? ""}${r.stderr ?? ""}`, home };
}

describe("flair#3481 — the bind the listener proof cannot accept", () => {
  test("a wildcard bind host is classified by family, including the expanded IPv6 spelling and brackets", () => {
    expect(wildcardFamilyOfHttpBindHost("::")).toBe(6);
    expect(wildcardFamilyOfHttpBindHost("[::]")).toBe(6);
    expect(wildcardFamilyOfHttpBindHost("0:0:0:0:0:0:0:0")).toBe(6);
    expect(wildcardFamilyOfHttpBindHost("0.0.0.0")).toBe(4);
    expect(wildcardFamilyOfHttpBindHost("127.0.0.1")).toBeNull();
    expect(wildcardFamilyOfHttpBindHost("localhost")).toBeNull();
  });

  test(":: and 0:0:0:0:0:0:0:0 are reported on darwin and linux, naming the consequence and the remedy", () => {
    for (const platform of ["darwin", "linux"] as const) {
      for (const host of ["::", "0:0:0:0:0:0:0:0"]) {
        const finding = httpBindListenerProofFinding(host, platform);
        expect(finding, `${host} on ${platform}`).not.toBeNull();
        expect(finding!.message).toContain(`configured HTTP bind ${host} is not accepted by the listener proof on ${platform}`);
        expect(finding!.message).toContain("this HTTP bind alone cannot prove the 127.0.0.1 endpoint on this platform");
        expect(finding!.message).toContain("If Harper has no other qualifying listener on that port, the credential guard refuses local backup at its default address");
        expect(finding!.remedy).toBe(REMEDY);
      }
    }
  });

  test("0.0.0.0 is reported on darwin and not on linux, with the same remedy", () => {
    const finding = httpBindListenerProofFinding("0.0.0.0", "darwin");
    expect(finding).not.toBeNull();
    expect(finding!.remedy).toBe(REMEDY);
    expect(httpBindListenerProofFinding("0.0.0.0", "linux")).toBeNull();
  });

  test("127.0.0.1 and an absent bind produce no row", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(httpBindListenerProofFinding("127.0.0.1", platform)).toBeNull();
      expect(httpBindListenerProofFinding(null, platform)).toBeNull();
      expect(httpBindListenerProofFinding(undefined, platform)).toBeNull();
    }
  });

  test("flair doctor prints the warning row for a :: env bind, for a persisted :: bind, and none for 127.0.0.1", () => {
    const wildcard = runDoctor({ envBind: "::" });
    expect(wildcard).toContain("⚠ HTTP bind: configured HTTP bind :: is not accepted by the listener proof on");
    expect(wildcard).toContain("this HTTP bind alone cannot prove the 127.0.0.1 endpoint on this platform");
    expect(wildcard).toContain("no other qualifying listener on that port");
    expect(wildcard).toContain("set FLAIR_HTTP_BIND=127.0.0.1");
    expect(wildcard).toContain("If a service defines the HTTP bind");

    const loopback = runDoctor({ envBind: "127.0.0.1" });
    expect(loopback).not.toContain("HTTP bind:");
    expect(issueCount(wildcard)).toBe(issueCount(loopback));

    const persisted = runDoctor({ configBind: "::" });
    expect(persisted).toContain("⚠ HTTP bind: configured HTTP bind :: is not accepted by the listener proof on");
    expect(persisted).toContain("set FLAIR_HTTP_BIND=127.0.0.1");
    expect(issueCount(persisted)).toBe(issueCount(loopback));

    const envWins = runDoctor({ envBind: "127.0.0.1", configBind: "::" });
    expect(envWins).not.toContain("HTTP bind:");

    const wildcardOverFile = runDoctor({ envBind: "::", configBind: "127.0.0.1" });
    expect(wildcardOverFile).toContain("⚠ HTTP bind: configured HTTP bind :: is not accepted by the listener proof on");
  }, 120_000);

  test("a persisted wildcard through --fix warns, leaves the configuration byte-identical and counts like the loopback control", () => {
    for (const extra of [[], ["--dry-run"]] as const) {
      const wildcard = runDoctorFix("::", extra);
      const control = runDoctorFix("127.0.0.1", extra);
      expect(wildcard.output).toContain("⚠ HTTP bind: configured HTTP bind :: is not accepted by the listener proof on");
      expect(readFileSync(join(wildcard.home, ".flair", "config.yaml"), "utf8")).toBe("httpBind: ::\n");
      expect(issueCount(wildcard.output)).toBe(issueCount(control.output));
      expect(fixedCount(wildcard.output)).toBe(fixedCount(control.output));
      expect(wildcard.output).not.toContain("✓ HTTP bind");
    }
  }, 180_000);
});
