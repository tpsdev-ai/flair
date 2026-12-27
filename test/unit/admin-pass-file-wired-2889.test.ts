/**
 * admin-pass-file-wired-2889.test.ts — flair#2889
 *
 * The helper's registry lists the commands whose preAction hook applies the
 * pair. This walks the registered commander tree and requires every command
 * that declares `--admin-pass-file` to be in it, except the named locally
 * declaring path-only exception (`rem nightly enable`). It does not see
 * inherited flags: `federation sync enable` stores the path for its scheduler,
 * and `sync status`/`sync disable` apply the inherited pair in their own hooks
 * (test/integration/federation-sync-inherited-admin-pass-file-2889.test.ts).
 * A command that copies the flag into its own option list fails here by name.
 */

import { describe, expect, spyOn, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { adminPassFileWired } from "../../src/lib/auth-resolve";
import { program } from "../../src/cli";
import { walkCliCommands } from "../helpers/cli-surface";
import { tempDir } from "../helpers/temp-dir.ts";

/**
 * `rem nightly enable` records a path for the shim; it does not read the file on
 * this invocation, and a path that does not exist yet is valid
 * (test/integration/rem-nightly-admin-pass-file-809.test.ts enables with one).
 */
const NOT_APPLIED_ON_INVOCATION = new Set(["flair rem nightly enable"]);

describe("flair#2889 — the credential-reading --admin-pass-file commands are wired", () => {
  test("every command declaring --admin-pass-file is in the helper's registry, except the named path-only flag", () => {
    const nodes = walkCliCommands(program);
    const declaring = nodes.filter(({ cmd }) => cmd.options.some((o) => o.long === "--admin-pass-file"));

    // The walk must actually have seen the surface it claims to check.
    expect(declaring.length).toBeGreaterThan(40);

    const unwired = declaring.filter(({ cmd }) => !adminPassFileWired.has(cmd)).map(({ path }) => path);
    expect(unwired).toEqual([...NOT_APPLIED_ON_INVOCATION]);
  });

  test("every command declaring --admin-pass is in the helper's registry", () => {
    const nodes = walkCliCommands(program);
    const declaring = nodes.filter(({ cmd }) => cmd.options.some((o) => o.long === "--admin-pass"));

    expect(declaring.length).toBeGreaterThan(40);
    expect(declaring.filter(({ cmd }) => !adminPassFileWired.has(cmd)).map(({ path }) => path)).toEqual([]);
  });
});

describe("flair#3625 — a command without a password names the file option", () => {
  /** What the command prints and the requests it makes, with no password anywhere and output that is not a terminal. */
  async function withoutPassword(args: readonly string[], answer: () => Response) {
    const saved = { ...process.env };
    for (const key of Object.keys(process.env)) if (/^(FLAIR_|HDB_)/.test(key)) delete process.env[key];
    process.env.HOME = process.env.USERPROFILE = tempDir("flair-3625-no-pass-");
    const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    const errors: string[] = [];
    const requests: string[] = [];
    const exited = new Error("exit");
    const spies = [
      spyOn(console, "error").mockImplementation((...line) => { errors.push(line.join(" ")); }),
      spyOn(process, "exit").mockImplementation(() => { throw exited; }),
      spyOn(globalThis, "fetch").mockImplementation((async (url) => {
        requests.push(String(url));
        return answer();
      }) as typeof fetch),
    ];
    const exitCode = process.exitCode;
    try {
      await program.parseAsync(args, { from: "user" }).catch((err) => { if (err !== exited) throw err; });
      return { errors, requests };
    } finally {
      process.exitCode = exitCode ?? 0;
      for (const spy of spies) spy.mockRestore();
      if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
      Object.assign(process.env, saved);
      if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE;
    }
  }

  const LOCAL = "--admin-pass, --admin-pass-file or FLAIR_ADMIN_PASS required";
  /** These commands can also name a remote instance, which does not get FLAIR_ADMIN_PASS. */
  const LOCAL_OR_REMOTE = "--admin-pass, --admin-pass-file or FLAIR_ADMIN_PASS (local instance only) required";
  const LOCAL_WITH_DEFAULT_FILE = "--admin-pass, --admin-pass-file, FLAIR_ADMIN_PASS or ~/.flair/admin-pass required";

  for (const [text, ...args] of [
    [LOCAL, "agent", "rotate-key", "a"],
    [LOCAL, "agent", "remove", "a"],
    [`${LOCAL} (or ensure ~/.flair/admin-pass exists`, "agent", "stamp-home"],
    [`${LOCAL} (or ensure ~/.flair/admin-pass exists`, "principal", "add", "a"],
    [LOCAL, "principal", "list"],
    [LOCAL, "idp", "add", "--name", "n", "--issuer", "https://idp.invalid", "--jwks-uri", "https://idp.invalid/jwks", "--client-id", "c"],
    [LOCAL, "idp", "list"],
    [LOCAL, "idp", "remove", "i"],
    [LOCAL_OR_REMOTE, "idp", "test", "i"],
    [LOCAL, "grant", "a", "b"],
    [LOCAL, "revoke", "a", "b"],
    [LOCAL_OR_REMOTE, "export", "a"],
    [LOCAL_OR_REMOTE, "import", "a.json"],
    [LOCAL_OR_REMOTE, "restore", "a.json"],
    [LOCAL, "integrity", "check"],
    [LOCAL, "integrity", "prune-history"],
    [LOCAL, "rem", "candidates", "--agent", "a"],
    [LOCAL_WITH_DEFAULT_FILE, "mcp", "grant", "a", "--issuer", "https://hub.example"],
    [LOCAL_WITH_DEFAULT_FILE, "mcp", "revoke", "a", "--issuer", "https://hub.example"],
  ]) {
    test(`flair ${args.slice(0, 2).join(" ")}`, async () => {
      const { errors, requests } = await withoutPassword(args, () => Response.json({
        issuer: "https://hub.example", token_endpoint: "https://hub.example/oauth/mcp/token",
        client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: ["none"],
      }));
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(text);
      // `mcp grant` and `mcp revoke` read the issuer's metadata first.
      expect(requests).toEqual(args[0] === "mcp" ? ["https://hub.example/.well-known/oauth-authorization-server"] : []);
    });
  }

  test("flair agent list, for an agent without a key", async () => {
    const { errors, requests } = await withoutPassword(["agent", "list", "--agent", "a"], () => Response.json([]));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toEndWith("Pass --admin-pass, --admin-pass-file, --keys-dir, or a registered --agent.");
    expect(requests).toEqual([]);
  });

  test("flair agent list, refused without an agent", async () => {
    const { errors, requests } = await withoutPassword(["agent", "list", "--port", "29926"], () => new Response("", { status: 403 }));
    expect(stripVTControlCharacters(errors.at(-1)!)).toBe("   or --admin-pass / --admin-pass-file / FLAIR_ADMIN_PASS for the admin view.");
    expect(requests).toEqual(["http://127.0.0.1:29926/Agent"]);
  });
});
