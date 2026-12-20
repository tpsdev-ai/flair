/**
 * http-bind-wildcard-doctor-3481.test.ts — flair#3481.
 *
 * `flair doctor` reports a configured HTTP bind the credential guard's listener
 * proof cannot accept for the `127.0.0.1` endpoint: a `::` bind on every
 * platform, `0.0.0.0` off Linux. The decision is pure; one CLI case pins that
 * doctor prints the row (warning, not an issue) for the real command.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { httpBindListenerProofFinding, wildcardFamilyOfHttpBindHost } from "../../src/lib/http-bind-proof.js";
import { tempDir } from "../helpers/temp-dir.ts";

const CLI_SOURCE = join(import.meta.dirname, "..", "..", "src", "cli.ts");
const DEAD_PORT = "59993";

const homes: string[] = [];
afterEach(() => {
  homes.length = 0; // the tempDir helper sweeps its own directories
});

function runDoctor(httpBind: string): string {
  const home = tempDir("flair-3481-doctor-home-");
  const cwd = tempDir("flair-3481-doctor-cwd-");
  homes.push(home, cwd);
  const r = spawnSync("bun", [CLI_SOURCE, "doctor", "--port", DEAD_PORT], {
    cwd,
    env: { ...process.env, HOME: home, USERPROFILE: home, FLAIR_HTTP_BIND: httpBind },
    timeout: 60_000,
    encoding: "utf8",
  });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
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
        expect(finding!.message).toContain("commands that send the admin password refuse to run — backup among them");
        expect(finding!.remedy).toContain("Bind Harper's HTTP listener to 127.0.0.1");
      }
    }
  });

  test("0.0.0.0 is reported on darwin and not on linux", () => {
    expect(httpBindListenerProofFinding("0.0.0.0", "darwin")).not.toBeNull();
    expect(httpBindListenerProofFinding("0.0.0.0", "linux")).toBeNull();
  });

  test("127.0.0.1 and an absent bind produce no row", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(httpBindListenerProofFinding("127.0.0.1", platform)).toBeNull();
      expect(httpBindListenerProofFinding(null, platform)).toBeNull();
      expect(httpBindListenerProofFinding(undefined, platform)).toBeNull();
    }
  });

  test("flair doctor prints the warning row for a :: env bind, and none for 127.0.0.1", () => {
    const wildcard = runDoctor("::");
    expect(wildcard).toContain("⚠ HTTP bind: configured HTTP bind :: is not accepted by the listener proof on");
    expect(wildcard).toContain("backup among them");
    expect(wildcard).toContain("Bind Harper's HTTP listener to 127.0.0.1");

    const loopback = runDoctor("127.0.0.1");
    expect(loopback).not.toContain("HTTP bind:");
  }, 120_000);
});
