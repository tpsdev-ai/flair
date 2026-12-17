/**
 * import-attribute-preflight-3435.test.ts — flair#3435 item 5.
 *
 * `flair import` preflights the export's Memory rows with the same predicate
 * before its first mutating request. The unit case pins that admission
 * decision; the command case runs the built CLI on a real export file with a
 * bad LATE Memory row against a recording HTTP endpoint and asserts that no
 * request is made and no key file is created.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { refusesImportedMemoryRow } from "../../src/commands/import.ts";
import { nodeBin } from "../helpers/node-runtime";

const CLI = join(process.cwd(), "dist", "cli.js");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "flair-3435-import-"));
  dirs.push(dir);
  return dir;
}

describe("flair import refuses an exported Memory row that addresses a declared attribute", () => {
  test("a bad late entry refuses the whole import", () => {
    expect(refusesImportedMemoryRow([
      { id: "m-1", supersedes: "m-0" },
      { id: "m-2" },
      { id: "m-3", supersedes: "m-2.meta" },
    ])).toBe(true);
    expect(refusesImportedMemoryRow([
      { id: "m-1" },
      { id: "m-2.meta" },
    ])).toBe(true);
    expect(refusesImportedMemoryRow([{ id: "m-1" }, { id: "m-2", supersedes: "m-1%252Emeta" }])).toBe(true);
  });

  test("plain and undeclared dotted rows pass (control)", () => {
    expect(refusesImportedMemoryRow([{ id: "m-1", supersedes: "m-0" }, { id: "m-2.legacy" }])).toBe(false);
    expect(refusesImportedMemoryRow([])).toBe(false);
  });

  test("the command sends no request and writes no key when a late row is refused", async () => {
    expect(existsSync(CLI)).toBe(true);
    const root = scratch();
    const exportPath = join(root, "export.json");
    const keysDir = join(root, "keys");
    writeFileSync(exportPath, JSON.stringify({
      type: "agent-export",
      agent: { id: "import-agent" },
      memories: [
        { id: "m-1", agentId: "import-agent", content: "first" },
        { id: "m-2", agentId: "import-agent", content: "late", supersedes: "m-1.meta" },
      ],
    }));

    let requests = 0;
    const server: Server = createServer((_req, res) => {
      requests += 1;
      res.statusCode = 200;
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const url = `http://127.0.0.1:${address.port}`;

    try {
      const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
      const env = { ...ambient, HOME: root, USERPROFILE: root, NO_COLOR: "1", FLAIR_ADMIN_PASS: "test-pass" } as Record<string, string>;
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(nodeBin({ env }), [CLI, "import", exportPath, "--url", url, "--keys-dir", keysDir], { env, timeout: 60_000 });
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
        child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
        child.on("error", reject);
        child.on("exit", (code, signal) => {
          if (signal !== null) reject(new Error(`flair import ended by ${signal}: ${stdout}${stderr}`));
          else resolve({ code, stdout, stderr });
        });
      });
      expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
      expect(result.stderr).toContain("addresses a declared Memory attribute");
      expect(requests).toBe(0);
      expect(existsSync(keysDir) ? readdirSync(keysDir) : []).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 90_000);
});
