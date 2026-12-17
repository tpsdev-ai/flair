/**
 * flair#3138 — malformed private keys in an agent export are rejected before
 * creating the keys directory or writing imported data.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tempDir } from "../helpers/temp-dir.ts";

const CLI = pathToFileURL(join(import.meta.dir, "../../src/cli.ts")).href;
const ADMIN_PASS = "throwaway-admin-pass-not-a-secret";
const ERROR = "Error: private key in export must be a base64-encoded 32-byte Ed25519 seed";

function runCli(home: string, exportPath: string) {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(FLAIR_|HARPER_|HDB_|FABRIC_|TPS_TEST_ROOT$|ROOTPATH$)/.test(key),
  ));
  Object.assign(env, { HOME: home, USERPROFILE: home, NO_COLOR: "1", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" });
  const script = `
    const { appendFileSync } = await import("node:fs");
    const log = ${JSON.stringify(join(home, "requests.jsonl"))};
    globalThis.fetch = async (input, init) => {
      appendFileSync(log, JSON.stringify({ url: String(input), method: init?.method ?? "GET" }) + "\\n");
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    const { program } = await import(${JSON.stringify(CLI)});
    await program.parseAsync(${JSON.stringify([
      "import", exportPath,
      "--port", "1", "--ops-target", "http://127.0.0.1:1",
      "--admin-pass", ADMIN_PASS, "--keys-dir", join(home, "keys"),
    ])}, { from: "user" });
  `;
  return spawnSync(process.execPath, ["-e", script], {
    cwd: home,
    env: { ...env, FLAIR_TEST_ALLOW_BUN_HARPER: "exercise invalid-agent-import-key-3138 process fixture arguments" },
    encoding: "utf8",
    timeout: 60_000,
  });
}

describe("flair#3138 — rejects malformed exported keys before creating the keys directory or writing imported data", () => {
  test.each(["", 123, "***=", Buffer.alloc(31).toString("base64"), Buffer.alloc(33).toString("base64")])(
    "rejects %j before creating the keys directory or writing imported data",
    (privateKey) => {
      const home = tempDir("import-key-3138-");
      const exportPath = join(home, "export.json");
      writeFileSync(exportPath, JSON.stringify({
        type: "agent-export",
        agent: { id: "agent-a" },
        privateKey,
        souls: [],
        memories: [],
      }));
      const result = runCli(home, exportPath);
      const stdout = result.stdout ?? "";
      const stderr = result.stderr ?? "";
      expect(result.status, `${stdout}${stderr}`).toBe(1);
      expect(`${stdout}${stderr}`).toContain(ERROR);
      expect(existsSync(join(home, "keys"))).toBe(false);
      expect(existsSync(join(home, "requests.jsonl"))).toBe(false);
    },
  );
});
