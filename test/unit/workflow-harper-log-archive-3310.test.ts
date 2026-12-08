// flair#3310 — the integration lane exports the Harper log archive and uploads
// it on failure when an archive exists. Both integration steps set the same directory the upload step
// names, so a failing job can upload any logs that `stopHarper` archived there.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load as loadYaml } from "js-yaml";

const ROOT = join(import.meta.dir, "..", "..");
const WORKFLOW = join(ROOT, ".github", "workflows", "test.yml");
const ARCHIVE_ENV = "FLAIR_HARPER_LOG_ARCHIVE_DIR";

function step(name: string) {
  const text = readFileSync(WORKFLOW, "utf8");
  const workflow = loadYaml(text) as any;
  const found = (workflow.jobs?.["test-integration"]?.steps ?? []).find((s: any) => s.name === name);
  expect(found, `test.yml has no step named "${name}"`).toBeTruthy();
  return found;
}

describe("flair#3310 — test.yml wires the Harper log archive", () => {
  test("both integration steps export the archive directory the failure upload reads", () => {
    const runStep = step("Run integration tests (native Harper spawn)");
    const isolatedStep = step("Run isolated integration tests");
    const upload = step("Upload Harper logs on failure");

    expect(runStep.env?.[ARCHIVE_ENV], "integration step does not set the archive directory").toBeTruthy();
    expect(isolatedStep.env?.[ARCHIVE_ENV], "isolated step does not set the archive directory").toBeTruthy();
    expect(upload.if, "upload step is not failure-gated").toBe("failure()");
    expect(upload.with?.["if-no-files-found"], "upload step does not ignore a missing archive").toBe("ignore");
    expect(upload.with?.["retention-days"], "upload step retention differs").toBe(7);
    expect(upload.uses, "upload step does not use upload-artifact").toContain("actions/upload-artifact@");
    expect(upload.with?.path, "upload step uploads a different path").toBe(runStep.env[ARCHIVE_ENV]);
    expect(isolatedStep.env[ARCHIVE_ENV], "isolated step writes a different path").toBe(upload.with?.path);
  });
});
