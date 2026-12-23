import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const WORKFLOW = readFileSync(join(REPO_ROOT, ".github", "workflows", "test.yml"), "utf8");

function jobBody(name: string): string {
  const marker = `\n  ${name}:\n`;
  const start = WORKFLOW.indexOf(marker);
  if (start === -1) throw new Error(`workflow job not found: ${name}`);
  const rest = WORKFLOW.slice(start + marker.length);
  const end = rest.search(/\n  [A-Za-z0-9_-]+:\n/);
  return end === -1 ? rest : rest.slice(0, end);
}

describe("mutation manifest CI wiring", () => {
  test("the job runs every manifest and the self-tests", () => {
    const body = jobBody("test-mutations");
    expect(body).toContain("run: node scripts/ci/mutation-manifests.mjs");
    expect(body).toContain("run: bun test test/mutations-selftest/");
  });

  test("the aggregate names all four dependencies and checks the three test-job results", () => {
    const gate = jobBody("test-integration-gate");
    expect(gate).toContain("needs: [test-integration, test-mutations, agent-write-serialization, queue-verdict]");
    for (const job of ["test-integration", "test-mutations", "agent-write-serialization"]) {
      expect(gate).toContain(`if [ "\${{ needs.${job}.result }}" != "success" ]; then`);
    }
  });

  test("the old pilot step is gone", () => {
    expect(WORKFLOW).not.toContain("ephemeral-expiry-mutations.sh");
  });
});
