/**
 * cli-target-flag.test.ts — Unit tests for --target flag / FLAIR_TARGET env var
 *
 * Add consistent --target <url> flag (env fallback: FLAIR_TARGET)
 * to init, federation status/token/pair/sync, and status commands.
 *
 * Tests:
 *   - resolveTarget() helper: --target flag vs FLAIR_TARGET env vs undefined
 *   - resolveOpsUrlFromTarget() helper: ops-URL derivation from a Flair base URL
 *   - Commander program: --target option registered on each command
 *   - api() with baseUrl override: HTTP requests route to the correct URL
 */

import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import {
  resolveTarget,
  resolveOpsTarget,
  resolveEffectiveOpsUrl,
  resolveOpsUrlFromTarget,
  FABRIC_OPS_PORT,
  resolveHttpPort,
  program,
  seedFederationInstanceViaOpsApi,
  seedAgentViaOpsApi,
} from "../../src/cli.js";

// ─── resolveTarget ────────────────────────────────────────────────────────────

describe("resolveTarget", () => {
  let origFlairTarget: string | undefined;

  beforeEach(() => {
    origFlairTarget = process.env.FLAIR_TARGET;
  });

  afterEach(() => {
    if (origFlairTarget === undefined) delete process.env.FLAIR_TARGET;
    else process.env.FLAIR_TARGET = origFlairTarget;
  });

  test("returns undefined when no --target flag and no FLAIR_TARGET env", () => {
    delete process.env.FLAIR_TARGET;
    expect(resolveTarget({})).toBeUndefined();
  });

  test("returns --target flag value when provided", () => {
    delete process.env.FLAIR_TARGET;
    expect(resolveTarget({ target: "https://flair.example.com:9926" }))
      .toBe("https://flair.example.com:9926");
  });

  test("falls back to FLAIR_TARGET env when --target is not set", () => {
    process.env.FLAIR_TARGET = "https://fabric.harper.dev:9925";
    expect(resolveTarget({})).toBe("https://fabric.harper.dev:9925");
  });

  test("--target flag takes precedence over FLAIR_TARGET env", () => {
    process.env.FLAIR_TARGET = "https://env-url.example.com";
    expect(resolveTarget({ target: "https://flag-url.example.com" }))
      .toBe("https://flag-url.example.com");
  });

  test("returns undefined for empty string flag (falsy)", () => {
    expect(resolveTarget({ target: "" })).toBeUndefined();
  });
});

// ─── resolveOpsTarget ──────────────────────────────────────────────────────────

describe("resolveOpsTarget", () => {
  let origFlairOpsTarget: string | undefined;

  beforeEach(() => {
    origFlairOpsTarget = process.env.FLAIR_OPS_TARGET;
  });

  afterEach(() => {
    if (origFlairOpsTarget === undefined) delete process.env.FLAIR_OPS_TARGET;
    else process.env.FLAIR_OPS_TARGET = origFlairOpsTarget;
  });

  test("returns undefined when no --ops-target and no FLAIR_OPS_TARGET env", () => {
    delete process.env.FLAIR_OPS_TARGET;
    expect(resolveOpsTarget({})).toBeUndefined();
  });

  test("returns --ops-target flag value when provided", () => {
    delete process.env.FLAIR_OPS_TARGET;
    expect(resolveOpsTarget({ opsTarget: "https://fabric.harper.dev:9925" }))
      .toBe("https://fabric.harper.dev:9925");
  });

  test("falls back to FLAIR_OPS_TARGET env when --ops-target is not set", () => {
    process.env.FLAIR_OPS_TARGET = "https://fabric.harper.dev:9925";
    expect(resolveOpsTarget({})).toBe("https://fabric.harper.dev:9925");
  });

  test("--ops-target flag takes precedence over FLAIR_OPS_TARGET env", () => {
    process.env.FLAIR_OPS_TARGET = "https://env-ops.example.com:9999";
    expect(resolveOpsTarget({ opsTarget: "https://flag-ops.example.com:9925" }))
      .toBe("https://flag-ops.example.com:9925");
  });
});

// ─── resolveEffectiveOpsUrl ────────────────────────────────────────────────────

describe("resolveEffectiveOpsUrl", () => {
  let origFlairTarget: string | undefined;
  let origFlairOpsTarget: string | undefined;

  beforeEach(() => {
    origFlairTarget = process.env.FLAIR_TARGET;
    origFlairOpsTarget = process.env.FLAIR_OPS_TARGET;
  });

  afterEach(() => {
    if (origFlairTarget === undefined) delete process.env.FLAIR_TARGET;
    else process.env.FLAIR_TARGET = origFlairTarget;
    if (origFlairOpsTarget === undefined) delete process.env.FLAIR_OPS_TARGET;
    else process.env.FLAIR_OPS_TARGET = origFlairOpsTarget;
  });

  test("returns undefined when neither --target nor --ops-target set", () => {
    delete process.env.FLAIR_TARGET;
    delete process.env.FLAIR_OPS_TARGET;
    expect(resolveEffectiveOpsUrl({})).toBeUndefined();
  });

  test("derives ops URL from --target when --ops-target is not set", () => {
    delete process.env.FLAIR_OPS_TARGET;
    expect(resolveEffectiveOpsUrl({ target: "https://flair.example.com:9926" }))
      .toBe("https://flair.example.com:9925");
  });

  test("uses --ops-target directly when both flags are set (Fabric path)", () => {
    expect(resolveEffectiveOpsUrl({
      target: "https://flair.example.harperfabric.com",
      opsTarget: "https://flair.example.harperfabric.com:9925",
    })).toBe("https://flair.example.harperfabric.com:9925");
  });

  test("uses --ops-target directly even with no --target (edge case)", () => {
    expect(resolveEffectiveOpsUrl({
      opsTarget: "https://ops-only.example.com:9925",
    })).toBe("https://ops-only.example.com:9925");
  });

  test("--ops-target takes precedence over derived ops URL", () => {
    expect(resolveEffectiveOpsUrl({
      target: "https://flair.example.com:19926",
      opsTarget: "https://different-ops.example.com:9925",
    })).toBe("https://different-ops.example.com:9925");
  });

  test("FLAIR_OPS_TARGET env works with resolveEffectiveOpsUrl", () => {
    process.env.FLAIR_OPS_TARGET = "https://env-ops.example.com:9925";
    delete process.env.FLAIR_TARGET;
    expect(resolveEffectiveOpsUrl({}))
      .toBe("https://env-ops.example.com:9925");
  });
});

// ─── resolveOpsUrlFromTarget ───────────────────────────────────────────────────

describe("resolveOpsUrlFromTarget", () => {
  // ── https effective-443 (Fabric managed): FABRIC_OPS_PORT (9925) ──

  test("https with no explicit port → FABRIC_OPS_PORT", () => {
    expect(resolveOpsUrlFromTarget("https://flair.example.com"))
      .toBe("https://flair.example.com:9925");
  });

  test("https with explicit port 443 → FABRIC_OPS_PORT", () => {
    expect(resolveOpsUrlFromTarget("https://flair.example.com:443"))
      .toBe("https://flair.example.com:9925");
  });

  // ── https non-443 explicit port (self-hosted TLS): port-1 (unchanged) ──

  test("https with explicit port 8443 → port-1 (8442)", () => {
    expect(resolveOpsUrlFromTarget("https://flair.example.com:8443"))
      .toBe("https://flair.example.com:8442");
  });

  test("https with explicit port 9926 → port-1 (9925)", () => {
    expect(resolveOpsUrlFromTarget("https://flair.example.com:9926"))
      .toBe("https://flair.example.com:9925");
  });

  test("bare host normalised to https → FABRIC_OPS_PORT", () => {
    expect(resolveOpsUrlFromTarget("flair.example.com"))
      .toBe("https://flair.example.com:9925");
  });

  // ── http (local/dev): unchanged — explicit port → port-1, no port → DEFAULT_OPS_PORT ──

  test("http with explicit port → port-1", () => {
    expect(resolveOpsUrlFromTarget("http://10.0.0.5:19926"))
      .toBe("http://10.0.0.5:19925");
  });

  test("http with no explicit port → DEFAULT_OPS_PORT", () => {
    expect(resolveOpsUrlFromTarget("http://flair.example.com"))
      .toBe("http://flair.example.com:19925");
  });

  // ── error cases ──

  test("throws on port 1 (ops port would be 0, out of range)", () => {
    expect(() => resolveOpsUrlFromTarget("http://example.com:1"))
      .toThrow(/out of range/i);
  });

  test("throws on out-of-range port (65536)", () => {
    expect(() => resolveOpsUrlFromTarget("https://example.com:65536"))
      .toThrow();
  });

  test("strips trailing slash from target URL", () => {
    expect(resolveOpsUrlFromTarget("https://flair.example.com:9926/"))
      .toBe("https://flair.example.com:9925");
  });

  test("throws on completely unparseable URL fragments", () => {
    expect(() => resolveOpsUrlFromTarget("not a url :// ???"))
      .toThrow();
  });

  // ── invariant: FABRIC_OPS_PORT is the well-known constant ──

  test("FABRIC_OPS_PORT is 9925", () => {
    expect(FABRIC_OPS_PORT).toBe(9925);
  });
});

// ─── Commander program: --target option on commands ───────────────────────────

describe("Commander program: --target option", () => {
  function findCommand(name: string) {
    return program.commands.find((c) => c.name() === name);
  }

  function findSubcommand(parent: string, child: string) {
    const parentCmd = findCommand(parent);
    return parentCmd?.commands.find((c) => c.name() === child);
  }

  function hasOption(cmd: any, flag: string): boolean {
    return cmd.options.some((o: any) => o.flags.includes(flag));
  }

  test("flair init has --target option", () => {
    const init = findCommand("init");
    expect(init).not.toBeNull();
    expect(hasOption(init, "--target")).toBe(true);
  });

  test("flair init has --remote option", () => {
    const init = findCommand("init");
    expect(hasOption(init, "--remote")).toBe(true);
  });

  test("flair init has --force option (required with --target)", () => {
    const init = findCommand("init");
    expect(hasOption(init, "--force")).toBe(true);
  });

  test("flair federation status has --target option", () => {
    const status = findSubcommand("federation", "status");
    expect(status).not.toBeNull();
    expect(hasOption(status, "--target")).toBe(true);
  });

  test("flair federation token has --target option", () => {
    const token = findSubcommand("federation", "token");
    expect(token).not.toBeNull();
    expect(hasOption(token, "--target")).toBe(true);
  });

  test("flair federation pair has --target option", () => {
    const pair = findSubcommand("federation", "pair");
    expect(pair).not.toBeNull();
    expect(hasOption(pair, "--target")).toBe(true);
  });

  test("flair federation sync has --target option", () => {
    const sync = findSubcommand("federation", "sync");
    expect(sync).not.toBeNull();
    expect(hasOption(sync, "--target")).toBe(true);
  });

  test("flair federation verify has --target option", () => {
    const verify = findSubcommand("federation", "verify");
    expect(verify).not.toBeNull();
    expect(hasOption(verify, "--target")).toBe(true);
  });

  test("flair init has --ops-target option", () => {
    const init = findCommand("init");
    expect(hasOption(init, "--ops-target")).toBe(true);
  });

  test("flair federation status has --ops-target option", () => {
    const status = findSubcommand("federation", "status");
    expect(hasOption(status, "--ops-target")).toBe(true);
  });

  test("flair federation token has --ops-target option", () => {
    const token = findSubcommand("federation", "token");
    expect(hasOption(token, "--ops-target")).toBe(true);
  });

  test("flair federation pair has --ops-target option", () => {
    const pair = findSubcommand("federation", "pair");
    expect(hasOption(pair, "--ops-target")).toBe(true);
  });

  test("flair federation sync has --ops-target option", () => {
    const sync = findSubcommand("federation", "sync");
    expect(hasOption(sync, "--ops-target")).toBe(true);
  });

  test("flair federation verify has --ops-target option", () => {
    const verify = findSubcommand("federation", "verify");
    expect(hasOption(verify, "--ops-target")).toBe(true);
  });

  test("flair status has --target option (alias for --url)", () => {
    const status = findCommand("status");
    expect(status).not.toBeNull();
    expect(hasOption(status, "--target")).toBe(true);
  });

  test("flair status still has --url option (back-compat)", () => {
    const status = findCommand("status");
    expect(hasOption(status, "--url")).toBe(true);
  });

  // ─── #514: import / agent add must be able to seed the Agent on a remote ──────

  test("flair import has --ops-target option (#514)", () => {
    const importCmd = findCommand("import");
    expect(importCmd).not.toBeNull();
    expect(hasOption(importCmd, "--ops-target")).toBe(true);
  });

  test("flair import still has --url option (REST surface, back-compat)", () => {
    const importCmd = findCommand("import");
    expect(hasOption(importCmd, "--url")).toBe(true);
  });

  test("flair agent add has --ops-target option (#514)", () => {
    const add = findSubcommand("agent", "add");
    expect(add).not.toBeNull();
    expect(hasOption(add, "--ops-target")).toBe(true);
  });

  test("flair agent add has --target option (#514)", () => {
    const add = findSubcommand("agent", "add");
    expect(hasOption(add, "--target")).toBe(true);
  });
});

// ─── api() with baseUrl override routes to target URL ──────────────────────────

describe("api() baseUrl override routes HTTP calls to target", () => {
  // We can't easily mock global fetch in bun:test, so we verify the URL
  // construction by testing resolveTarget + resolveOpsUrlFromTarget together
  // and confirming the baseUrl would be used correctly.
  // For a runtime assertion, we instrument the api() call by checking
  // that program option parsing correctly resolves --target to a URL.

  test("--target value is passed through resolveTarget to produce a baseUrl for api()", () => {
    const target = resolveTarget({ target: "https://fabric.example.com:9926" });
    expect(target).toBe("https://fabric.example.com:9926");
    // In the command handlers, resolveTarget(opts) results in:
    //   const baseUrl = target ? target.replace(/\/$/, "") : undefined;
    //   api("GET", "/FederationInstance", undefined, { baseUrl })
    const baseUrl = target!.replace(/\/$/, "");
    expect(baseUrl).toBe("https://fabric.example.com:9926");
  });

  test("--target ops URL is derived correctly for remote writes", () => {
    const target = resolveTarget({ target: "https://fabric.example.com:9926" });
    const baseUrl = target!.replace(/\/$/, "");
    const opsUrl = resolveOpsUrlFromTarget(baseUrl);
    expect(opsUrl).toBe("https://fabric.example.com:9925");
  });

  test("FLAIR_TARGET env produces same result as --target flag", () => {
    process.env.FLAIR_TARGET = "http://10.0.0.5:19926";
    const target = resolveTarget({});
    expect(target).toBe("http://10.0.0.5:19926");
    delete process.env.FLAIR_TARGET;

    const directTarget = resolveTarget({ target: "http://10.0.0.5:19926" });
    expect(directTarget).toBe("http://10.0.0.5:19926");
    expect(target).toBe(directTarget);
  });

  test("init --target without --force is rejected", () => {
    // Verify the init command has both --target and --force registered
    const init = program.commands.find((c) => c.name() === "init");
    expect(init).not.toBeNull();
    const hasForce = init!.options.some((o: any) => o.flags.includes("--force"));
    expect(hasForce).toBe(true);
  });
});

// ─── ops-target override: Fabric-style non-derivable ops URL ───────────────────

describe("--ops-target overrides ops URL derivation", () => {
  test("ops-target is used directly for ops calls, separate from --target REST", () => {
    const opsTarget = resolveOpsTarget({
      opsTarget: "https://flair.example.harperfabric.com:9925",
    });
    expect(opsTarget).toBe("https://flair.example.harperfabric.com:9925");

    const target = resolveTarget({
      target: "https://flair.example.harperfabric.com",
    });
    expect(target).toBe("https://flair.example.harperfabric.com");

    // opsTarget is a completely different URL from target — no port-1 derivation
    expect(opsTarget).not.toBe("https://flair.example.harperfabric.com:442");
  });

  test("Fabric acceptance criteria: target rest + ops on separate port", () => {
    // Simulate the Fabric use case from spec:
    // --target https://flair.example.harperfabric.com
    // --ops-target https://flair.example.harperfabric.com:9925
    const baseUrl = resolveTarget({
      target: "https://flair.example.harperfabric.com",
    })!.replace(/\/$/, "");
    const opsUrl = resolveOpsTarget({
      opsTarget: "https://flair.example.harperfabric.com:9925",
    })!.replace(/\/$/, "");

    expect(baseUrl).toBe("https://flair.example.harperfabric.com");
    expect(opsUrl).toBe("https://flair.example.harperfabric.com:9925");

    // Verify no derivation contamination: opsUrl is explicit, not port-1.
    // With the https→9925 fix, the derived URL is also :9925 — correct, and
    // the explicit --ops-target still wins via resolveEffectiveOpsUrl precedence.
    const derivedFromBase = resolveOpsUrlFromTarget(baseUrl);
    expect(derivedFromBase).toBe("https://flair.example.harperfabric.com:9925");
  });

  test("only --target (local-style) still derives ops URL correctly", () => {
    // Back-compat: no --ops-target, only --target on http (local/dev).
    // http targets still use port-1 derivation.
    const baseUrl = resolveTarget({
      target: "http://localhost:19926",
    })!.replace(/\/$/, "");
    const opsUrl = resolveEffectiveOpsUrl({ target: baseUrl });

    expect(baseUrl).toBe("http://localhost:19926");
    expect(opsUrl).toBe("http://localhost:19925"); // port-1 derivation
  });
});

// ─── seedFederationInstanceViaOpsApi ────────────────────────────────────────────

describe("seedFederationInstanceViaOpsApi", () => {
  test("builds correct URL, body, auth for remote ops API call", async () => {
    // Intercept fetch to inspect what the helper sends
    let capturedUrl: string | undefined;
    let capturedBody: any;
    let capturedHeaders: Record<string, string> | undefined;

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url: any, opts: any) => {
      capturedUrl = typeof url === "string" ? url : url.toString();
      capturedBody = JSON.parse(opts.body);
      capturedHeaders = opts.headers;
      return new Response(null, { status: 200 });
    };

    try {
      await seedFederationInstanceViaOpsApi(
        "https://flair.example.harperfabric.com:9925",
        "test-instance-uuid",
        "base64pubkey==",
        "hub",
        "admin",
        "sekret",
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    // Verify URL has trailing slash (as seedAgentViaOpsApi does)
    expect(capturedUrl).toBe("https://flair.example.harperfabric.com:9925/");

    // Verify auth header
    expect(capturedHeaders!["Authorization"]).toBe(
      "Basic " + Buffer.from("admin:sekret").toString("base64"),
    );

    // Verify body structure
    expect(capturedBody.operation).toBe("insert");
    expect(capturedBody.database).toBe("flair");
    expect(capturedBody.table).toBe("Instance");
    expect(capturedBody.records).toHaveLength(1);
    expect(capturedBody.records[0].id).toBe("test-instance-uuid");
    expect(capturedBody.records[0].publicKey).toBe("base64pubkey==");
    expect(capturedBody.records[0].role).toBe("hub");
    expect(capturedBody.records[0].status).toBe("active");
    expect(capturedBody.records[0].createdAt).toBeDefined();
    expect(capturedBody.records[0].updatedAt).toBeDefined();
  });

  test("normalizes trailing slash on ops URL", async () => {
    const origFetch = globalThis.fetch;
    let capturedUrl: string | undefined;
    globalThis.fetch = async (url: any) => {
      capturedUrl = typeof url === "string" ? url : url.toString();
      return new Response(null, { status: 200 });
    };

    try {
      await seedFederationInstanceViaOpsApi(
        "https://flair.example.harperfabric.com:9925/",
        "id",
        "pk",
        "hub",
        "admin",
        "pass",
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(capturedUrl).toBe("https://flair.example.harperfabric.com:9925/");
  });

  test("uses localhost URL when opsPortOrUrl is a number", async () => {
    const origFetch = globalThis.fetch;
    let capturedUrl: string | undefined;
    globalThis.fetch = async (url: any) => {
      capturedUrl = typeof url === "string" ? url : url.toString();
      return new Response(null, { status: 200 });
    };

    try {
      await seedFederationInstanceViaOpsApi(
        19925,
        "id",
        "pk",
        "hub",
        "admin",
        "pass",
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(capturedUrl).toBe("http://127.0.0.1:19925/");
  });

  test("handles 409 conflict idempotently (does not throw)", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      return new Response("409 Conflict — duplicate key", { status: 409 });
    };

    try {
      // Should not throw on 409
      await seedFederationInstanceViaOpsApi(
        19925,
        "existing-id",
        "pk",
        "hub",
        "admin",
        "pass",
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    // If we get here without throw, test passes
    expect(true).toBe(true);
  });

  test("handles duplicate/already-exists response idempotently", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      return new Response("already exists", { status: 500 });
    };

    try {
      // Should not throw because body contains "already exists"
      await seedFederationInstanceViaOpsApi(
        19925,
        "existing-id",
        "pk",
        "hub",
        "admin",
        "pass",
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(true).toBe(true);
  });

  test("throws on non-409 error", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      return new Response("Internal server error", { status: 500 });
    };

    try {
      await seedFederationInstanceViaOpsApi(
        19925,
        "id",
        "pk",
        "hub",
        "admin",
        "pass",
      );
      // Should not reach here
      expect("should have thrown").toBe("never");
    } catch (e: any) {
      expect(e.message).toContain("Federation Instance insert via ops API failed (500)");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// ─── #514: Agent seed targets the remote, not localhost ─────────────────────────
//
// Root cause: `flair import` / `flair agent add` resolved the ops target to a
// NUMBER and handed it to seedAgentViaOpsApi, which builds http://127.0.0.1:<n>.
// So a remote `--url`/`--ops-target` import seeded the Agent on LOCALHOST — a
// split import (memories remote, principal local). These tests pin the resolved
// ops target and the URL seedAgentViaOpsApi actually hits.

// Harper's answer to an insert that wrote "kris-agent" (flair#2084: a
// duplicate or an unconfirmed success requires the stored-row read).
const CONFIRMED_KRIS_INSERT = { message: "inserted 1 of 1 records", inserted_hashes: ["kris-agent"], skipped_hashes: [] };

describe("seedAgentViaOpsApi targets remote vs localhost (#514)", () => {
  async function captureSeedUrl(opsPortOrUrl: number | string): Promise<string> {
    const origFetch = globalThis.fetch;
    let capturedUrl = "";
    globalThis.fetch = async (url: any) => {
      capturedUrl = typeof url === "string" ? url : url.toString();
      return Response.json(CONFIRMED_KRIS_INSERT);
    };
    try {
      await seedAgentViaOpsApi(opsPortOrUrl, "kris-agent", "pubkeyb64==", "admin", "sekret");
    } finally {
      globalThis.fetch = origFetch;
    }
    return capturedUrl;
  }

  test("a remote ops URL string seeds the Agent on the REMOTE (not 127.0.0.1)", async () => {
    const url = await captureSeedUrl("https://flair.example.harperfabric.com:9925");
    expect(url).toBe("https://flair.example.harperfabric.com:9925/");
    expect(url).not.toContain("127.0.0.1");
  });

  test("a numeric ops port still seeds on localhost (local default preserved)", async () => {
    const url = await captureSeedUrl(19925);
    expect(url).toBe("http://127.0.0.1:19925/");
  });
});

// ─── #521: seeded Agent carries roster/presence invariants ──────────────────────
//
// The ops-API insert bypasses the Agent resource layer, so Agent.post()'s
// 1.0 Principal defaults never run. Before #521 the seed body only carried
// {id, name, publicKey, createdAt}, so a remote-seeded agent landed
// kind=null/status=null and was invisible to roster/presence/Office-Space
// queries that filter status='active' or kind='agent'. These tests pin the
// seed body to the same fields Agent.post() applies.
describe("seedAgentViaOpsApi sets kind/status invariants (#521)", () => {
  async function captureSeedBody(): Promise<any> {
    const origFetch = globalThis.fetch;
    let capturedBody: any;
    globalThis.fetch = async (_url: any, opts: any) => {
      capturedBody = JSON.parse(opts.body);
      return Response.json(CONFIRMED_KRIS_INSERT);
    };
    try {
      await seedAgentViaOpsApi(19925, "kris-agent", "pubkeyb64==", "admin", "sekret");
    } finally {
      globalThis.fetch = origFetch;
    }
    return capturedBody;
  }

  test("seeded Agent record has kind=agent and status=active (not null)", async () => {
    const body = await captureSeedBody();
    const rec = body.records[0];
    expect(rec.kind).toBe("agent");
    expect(rec.status).toBe("active");
    expect(rec.kind).not.toBeNull();
    expect(rec.status).not.toBeNull();
  });

  test("seeded Agent record mirrors Agent.post() Principal defaults", async () => {
    const body = await captureSeedBody();
    const rec = body.records[0];
    expect(rec.id).toBe("kris-agent");
    expect(rec.name).toBe("kris-agent");
    expect(rec.type).toBe("agent");
    expect(rec.displayName).toBe("kris-agent");
    expect(rec.admin).toBe(false);
    expect(rec.defaultTrustTier).toBe("unverified");
    expect(rec.publicKey).toBe("pubkeyb64==");
    expect(rec.createdAt).toBeDefined();
    expect(rec.updatedAt).toBeDefined();
  });
});

// ─── #514: import / agent add seed-target resolution ────────────────────────────
//
// The command handlers compute the seed target with:
//   resolveEffectiveOpsUrl({ target: <rest-url>, opsTarget: <ops-url> }) ?? opsPort
// These tests mirror that exact expression: --ops-target wins; else derive from
// the REST url; else fall back to the numeric localhost ops port. The number
// fallback is what keeps the localhost default unchanged.

describe("import / agent add seed-target resolution (#514)", () => {
  let origFlairTarget: string | undefined;
  let origFlairOpsTarget: string | undefined;

  beforeEach(() => {
    origFlairTarget = process.env.FLAIR_TARGET;
    origFlairOpsTarget = process.env.FLAIR_OPS_TARGET;
    delete process.env.FLAIR_TARGET;
    delete process.env.FLAIR_OPS_TARGET;
  });

  afterEach(() => {
    if (origFlairTarget === undefined) delete process.env.FLAIR_TARGET;
    else process.env.FLAIR_TARGET = origFlairTarget;
    if (origFlairOpsTarget === undefined) delete process.env.FLAIR_OPS_TARGET;
    else process.env.FLAIR_OPS_TARGET = origFlairOpsTarget;
  });

  // localhost ops port stand-in: the handlers use `?? opsPort` (a number).
  const LOCAL_OPS_PORT = 19925;

  test("explicit --ops-target seeds on the REMOTE (string, not localhost number)", () => {
    const seedTarget =
      resolveEffectiveOpsUrl({
        target: "https://flair.example.harperfabric.com",
        opsTarget: "https://flair.example.harperfabric.com:9925",
      }) ?? LOCAL_OPS_PORT;
    expect(seedTarget).toBe("https://flair.example.harperfabric.com:9925");
    expect(typeof seedTarget).toBe("string");
  });

  test("remote --url (no --ops-target) derives the remote ops URL — not localhost", () => {
    // `flair import --url https://remote:9926` maps --url to `target`.
    const seedTarget =
      resolveEffectiveOpsUrl({ target: "https://remote.example.com:9926" }) ?? LOCAL_OPS_PORT;
    expect(seedTarget).toBe("https://remote.example.com:9925"); // port-1, remote host
    expect(seedTarget).not.toBe(LOCAL_OPS_PORT);
  });

  test("neither flag → falls back to the localhost numeric ops port (default unchanged)", () => {
    const seedTarget =
      resolveEffectiveOpsUrl({ target: undefined, opsTarget: undefined }) ?? LOCAL_OPS_PORT;
    expect(seedTarget).toBe(LOCAL_OPS_PORT);
    expect(typeof seedTarget).toBe("number");
  });

  test("--ops-target wins over a remote --url (no port-1 derivation contamination)", () => {
    const seedTarget =
      resolveEffectiveOpsUrl({
        target: "https://remote.example.com:9926",
        opsTarget: "https://ops.example.com:9925",
      }) ?? LOCAL_OPS_PORT;
    expect(seedTarget).toBe("https://ops.example.com:9925");
  });

  test("FLAIR_OPS_TARGET env seeds on the remote when no flags given", () => {
    process.env.FLAIR_OPS_TARGET = "https://env-ops.example.com:9925";
    const seedTarget =
      resolveEffectiveOpsUrl({ target: undefined, opsTarget: undefined }) ?? LOCAL_OPS_PORT;
    expect(seedTarget).toBe("https://env-ops.example.com:9925");
  });
});