/**
 * `flair federation instance list` / `prune` accept `--admin-pass-file`
 * (flair#1883, Sherlock's review of #1894): it reads the admin password
 * in-process from an owner-only file, so the secret for a destructive remote
 * prune need not sit in argv or the env.
 *
 * Each test drives the real CLI against a stand-in ops API that records the
 * Basic credentials it was sent. The CLI reaches it through a Harper-shaped
 * front (HTTP and ops ports held by one Harper-shaped process) that relays
 * both ports to it unchanged, so the credential guard (flair#3232) proves the
 * instance the admin password goes to.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harperShapedFronts } from "../helpers/harper-shaped-instance.ts";

const cliPath = join(import.meta.dirname, "..", "..", "src", "cli.ts");

describe("federation instance list/prune --admin-pass-file (flair#1883)", () => {
  let dir: string;
  let server: ReturnType<typeof Bun.serve>;
  let seenAuth: string[];
  const fronts = harperShapedFronts();
  let front: { url: string; opsUrl: string };

  beforeEach(async () => {
    dir = join(tmpdir(), `flair-instance-passfile-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    seenAuth = [];
    server = Bun.serve({
      port: 0,
      fetch(req) {
        seenAuth.push(req.headers.get("authorization") ?? "");
        return Response.json([
          { id: "flair_passfile_a", publicKey: "key-a", role: "hub", status: "active", createdAt: "2026-09-25T00:00:00.000Z" },
          { id: "flair_passfile_b", publicKey: "key-b", role: "spoke", status: "active", createdAt: "2026-09-25T00:00:01.000Z" },
        ]);
      },
    });
    front = await fronts.pair(`http://127.0.0.1:${server.port}`, `http://127.0.0.1:${server.port}`);
  });

  afterEach(async () => {
    await fronts.stopAll();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const env: Record<string, string> = { ...process.env } as Record<string, string>;
    for (const key of ["FLAIR_ADMIN_PASS", "HDB_ADMIN_PASSWORD", "FLAIR_AGENT_ID", "FLAIR_TOKEN"]) delete env[key];
    env.HOME = dir;
    const proc = Bun.spawn(["bun", cliPath, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    return { stdout, stderr, exitCode: await proc.exited };
  }

  const basic = (pass: string) => `Basic ${Buffer.from(`admin:${pass}`).toString("base64")}`;
  /** The front's HTTP port and its ops endpoint. */
  const endpoint = () => ["--port", new URL(front.url).port, "--ops-target", front.opsUrl];

  function passFile(mode: number): string {
    const file = join(dir, `admin-pass-${mode.toString(8)}`);
    writeFileSync(file, "file-secret-1883\n", "utf-8");
    chmodSync(file, mode);
    return file;
  }

  test("list sends the password read from an owner-only --admin-pass-file", async () => {
    const { stdout, exitCode } = await runCli(
      ["federation", "instance", "list", ...endpoint(), "--admin-pass-file", passFile(0o600), "--json"],
    );
    expect(exitCode).toBe(0);
    expect(seenAuth).toEqual([basic("file-secret-1883")]);
    expect(JSON.parse(stdout).rows.map((r: any) => r.id)).toEqual(["flair_passfile_a", "flair_passfile_b"]);
  });

  test("prune (dry run) sends the password read from --admin-pass-file", async () => {
    const { exitCode } = await runCli(
      ["federation", "instance", "prune", "--keep", "flair_passfile_a", ...endpoint(), "--admin-pass-file", passFile(0o600)],
    );
    expect(exitCode).toBe(0);
    expect(seenAuth.length).toBeGreaterThan(0);
    for (const auth of seenAuth) expect(auth).toBe(basic("file-secret-1883"));
  });

  test("a group- or world-readable file is refused before anything is sent", async () => {
    for (const command of [["list"], ["prune", "--keep", "flair_passfile_a"]]) {
      seenAuth = [];
      const { stderr, exitCode } = await runCli(
        ["federation", "instance", ...command, ...endpoint(), "--admin-pass-file", passFile(0o644)],
      );
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("chmod 600");
      expect(seenAuth).toEqual([]);
    }
  });

  test("file + --admin-pass is now a usage error (was: flag wins silently); the flag alone still works", async () => {
    seenAuth = [];
    const bad = await runCli(
      ["federation", "instance", "list", ...endpoint(), "--admin-pass", "inline-1910", "--admin-pass-file", passFile(0o600)],
    );
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr).toContain("cannot be combined");
    expect(seenAuth).toEqual([]);

    seenAuth = [];
    const ok = await runCli(
      ["federation", "instance", "list", ...endpoint(), "--admin-pass", "inline-1910"],
    );
    expect(ok.exitCode).toBe(0);
    expect(seenAuth.length).toBeGreaterThan(0);
    for (const auth of seenAuth) expect(auth).toBe(basic("inline-1910"));
  });
});
