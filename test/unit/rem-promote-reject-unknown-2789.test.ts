/**
 * rem-promote-reject-unknown-2789.test.ts — `flair rem promote` and
 * `flair rem reject` print `Unknown outcome` and exit 3 when a write gets no
 * answer before the request deadline (flair#2789). In the flair#3597 cases, server
 * refusals and errors are printed and exit 1; an accepted decision exits 0. The
 * flair#3667 cases check the agent in the Authorization header of a decision's
 * PATCH and the decision's reviewer separately.
 *
 * Each case runs the built CLI against a local HTTP listener. For exit 3 it
 * accepts the named write and never answers, so FLAIR_REQUEST_TIMEOUT_MS
 * expires on it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import nacl from "tweetnacl";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { nodeBin } from "../helpers/node-runtime.js";

const CHILD_DEADLINE_MS = 20_000;
const CLI_PATH = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
const AGENT_ID = "agent-a";
const CANDIDATE_ID = "candidate-a";
const SOUL_KEY = "lessons";
const DEADLINE_MS = 100;

function runCli(args: string[], env: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith("FLAIR_") && !key.startsWith("HDB_")) childEnv[key] = value;
    }
    Object.assign(childEnv, env);
    const child = spawn(nodeBin({ env: childEnv, cwd: env.HOME }), [CLI_PATH, ...args], {
      cwd: env.HOME,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      // Literal so the spawn-budget gate sees a deadline (flair#1807); same value as CHILD_DEADLINE_MS, which the
      // overrun message names. The request deadline is 100 ms, so 20 s is start-up headroom inside the 30 s case budget.
      timeout: 20_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code, signal) => {
      if (signal !== null) {
        reject(new Error(childOverranDeadline("flair CLI", cliLeg(args), CHILD_DEADLINE_MS, { status: code, signal, elapsedMs: Date.now() - startedAt, stdout, stderr })));
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

function sendJson(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/** The request line ("METHOD /path") the listener accepts and never answers. */
let unanswered = "";
/** The answer to a decision on the candidate or to its promotion to memory; `{}` with 200 when unset. */
let decisionAnswer: { status: number; body: unknown } | undefined;

/** With it, the listener accepts only requests that name one of these agents; it does not verify the signature. A request without a credential gets a 403 for a GET, else a 401. */
let accepted: readonly string[] | undefined;
/** The listener redirects a decision. */
let redirectDecision = false;

async function startListener() {
  const seen: string[] = [];
  const decisions: unknown[] = [];
  /** The credential of each decision, without its scheme. */
  const credentials: string[] = [];
  /** Each write with the agent that its Authorization header names; another credential by its scheme. */
  const writes: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const line = `${req.method} ${req.url ?? "/"}`;
    seen.push(line);
    const [scheme, credential = ""] = (req.headers.authorization ?? "none").split(" ");
    const caller = scheme === "TPS-Ed25519" ? credential.split(":")[0] : scheme;
    if (req.method !== "GET") writes.push(`${line} as ${caller}`);
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (line === CANDIDATE_PATCH) { decisions.push(JSON.parse(body)); credentials.push(credential); }
      if (line === unanswered) return; // accept, never answer: the client's deadline decides
      if (accepted !== undefined && !accepted.includes(caller)) {
        return caller === "none" ? sendJson(res, { error: "authentication required" }, req.method === "GET" ? 403 : 401) : sendJson(res, { error: "unknown_agent" }, 401);
      }
      if (line === CANDIDATE_PATCH && redirectDecision) {
        res.writeHead(307, { location: "/moved" });
        return void res.end();
      }
      if (req.method === "GET" && req.url === `/MemoryCandidate/${CANDIDATE_ID}`) {
        return sendJson(res, { id: CANDIDATE_ID, agentId: AGENT_ID, claim: "claim-a", status: "pending" });
      }
      if ((line === CANDIDATE_PATCH || line === PROMOTE_POST) && decisionAnswer) return sendJson(res, decisionAnswer.body, decisionAnswer.status);
      return sendJson(res, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    seen,
    decisions,
    credentials,
    writes,
    port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let listener: Awaited<ReturnType<typeof startListener>>;
let home: string;

beforeAll(async () => {
  ensureCliBuild();
  home = mkdtempSync(join(tmpdir(), "flair-2789-rem-promote-"));
  listener = await startListener();
}, 120_000);

afterAll(async () => {
  if (listener) await listener.close();
  if (home) rmSync(home, { recursive: true, force: true });
});

async function runAgainstListener(args: string[], hang: string, answer?: typeof decisionAnswer, env: Record<string, string> = {}) {
  listener.seen.length = 0;
  listener.decisions.length = 0;
  listener.credentials.length = 0;
  listener.writes.length = 0;
  unanswered = hang;
  decisionAnswer = answer;
  const result = await runCli(args, {
    HOME: home,
    FLAIR_URL: `http://127.0.0.1:${listener.port}`,
    FLAIR_REQUEST_TIMEOUT_MS: String(DEADLINE_MS),
    NO_COLOR: "1",
    ...env,
  });
  return { ...result, detail: `stdout:\n${result.stdout}\nstderr:\n${result.stderr}\nrequests:\n${listener.seen.join("\n")}` };
}

const SOUL_PUT = `PUT /Soul/${AGENT_ID}-${SOUL_KEY}`;
const CANDIDATE_PATCH = `PATCH /MemoryCandidate/${CANDIDATE_ID}`;
const SOUL_STAYS = `The Soul entry ${AGENT_ID}-${SOUL_KEY} was written and stays.`;
const PROMOTE_POST = "POST /PromoteMemoryCandidate";
const PROMOTE_TO_SOUL = ["rem", "promote", CANDIDATE_ID, "--rationale", "rationale-a", "--to", "soul", "--key", SOUL_KEY];
const REJECT = ["rem", "reject", CANDIDATE_ID, "--reason", "reason-a"];

describe("flair#2789 — rem promote and rem reject exit 3 for an unknown write outcome", () => {
  test("rem promote --to soul: an unknown Soul PUT sends no candidate PATCH and exits 3", async () => {
    const r = await runAgainstListener(PROMOTE_TO_SOUL, SOUL_PUT);
    expect(r.code, r.detail).toBe(3);
    expect(r.stderr, r.detail).toContain(`Unknown outcome: ${SOUL_PUT} may or may not have taken effect`);
    expect(listener.seen.filter((l) => l === SOUL_PUT), r.detail).toHaveLength(1);
    expect(listener.seen.filter((l) => /^(PUT|PATCH) \/MemoryCandidate\//.test(l)), r.detail).toHaveLength(0);
  }, 30_000);

  test("rem promote --to soul: an unknown candidate PATCH exits 3", async () => {
    const r = await runAgainstListener(PROMOTE_TO_SOUL, CANDIDATE_PATCH);
    expect(r.code, r.detail).toBe(3);
    expect(r.stderr, r.detail).toContain(`Unknown outcome: ${CANDIDATE_PATCH} may or may not have taken effect`);
    expect(r.stderr, r.detail).toContain(SOUL_STAYS);
    expect(listener.seen.filter((l) => l === SOUL_PUT), r.detail).toHaveLength(1);
    expect(listener.seen.filter((l) => l === CANDIDATE_PATCH), r.detail).toHaveLength(1);
  }, 30_000);

  test("rem promote --to memory: an unknown promotion POST exits 3", async () => {
    const r = await runAgainstListener(
      ["rem", "promote", CANDIDATE_ID, "--rationale", "rationale-a", "--to", "memory"],
      PROMOTE_POST,
    );
    expect(r.code, r.detail).toBe(3);
    expect(r.stderr, r.detail).toContain(`Unknown outcome: ${PROMOTE_POST} may or may not have taken effect`);
    expect(listener.seen.filter((l) => l === PROMOTE_POST), r.detail).toHaveLength(1);
  }, 30_000);

  test("rem reject: an unknown candidate PATCH exits 3", async () => {
    const r = await runAgainstListener(REJECT, CANDIDATE_PATCH);
    expect(r.code, r.detail).toBe(3);
    expect(r.stderr, r.detail).toContain(`Unknown outcome: ${CANDIDATE_PATCH} may or may not have taken effect`);
    expect(listener.seen.filter((l) => l === CANDIDATE_PATCH), r.detail).toHaveLength(1);
  }, 30_000);
});

describe("flair#3597 — the server's answer to a decision", () => {
  const refusal = { error: "candidate is not pending: rejected by \u202eagent-b at 2026-01-02T03:04:05.000Z", code: "candidate_not_pending", id: CANDIDATE_ID };
  const sentence = "Error: HTTP 409: candidate is not pending: rejected by \\u{202e}agent-b at 2026-01-02T03:04:05.000Z";
  const decidedAt = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);

  test("rem promote --to soul: only the decision is sent; the stored decision and the Soul entry are named, exit 1", async () => {
    const r = await runAgainstListener(PROMOTE_TO_SOUL, "", { status: 409, body: refusal });
    expect(r.code, r.detail).toBe(1);
    expect(r.stderr, r.detail).toContain(SOUL_STAYS);
    expect(r.stderr, r.detail).toContain(sentence);
    expect(r.stdout, r.detail).not.toContain("marked promoted");
    expect(listener.decisions).toEqual([{ status: "promoted", target: "soul", reviewerId: "admin", reviewRationale: "rationale-a", decidedAt }]);
  }, 30_000);

  test("rem reject: only the decision is sent; the stored decision is named, exit 1", async () => {
    const r = await runAgainstListener(REJECT, "", { status: 409, body: refusal });
    expect(r.code, r.detail).toBe(1);
    expect(r.stderr, r.detail).toContain(sentence);
    expect(r.stdout, r.detail).not.toContain("rejected by");
    expect(listener.decisions).toEqual([{ status: "rejected", reviewerId: "admin", reviewRationale: "reason-a", decidedAt }]);
  }, 30_000);

  test("rem promote --to memory: the stored decision is named, exit 1 (flair#3639)", async () => {
    const r = await runAgainstListener(["rem", "promote", CANDIDATE_ID, "--rationale", "rationale-a", "--to", "memory"], "", { status: 409, body: refusal });
    expect(r.code, r.detail).toBe(1);
    expect(r.stderr, r.detail).toContain(sentence);
    expect(r.stdout, r.detail).toBe("");
    expect(listener.seen.filter((l) => !l.startsWith("GET ")), r.detail).toEqual([PROMOTE_POST]);
  }, 30_000);

  for (const [name, args] of [["rem promote --to soul", PROMOTE_TO_SOUL], ["rem reject", REJECT]] as const) {
    test(`${name}: the server's 503 write_outcome_unknown is a complete answer; it is printed, the decision is sent once, exit 1`, async () => {
      const r = await runAgainstListener([...args], "", { status: 503, body: { error: "write_outcome_unknown", outcome: "unconfirmed", message: "the write outcome is unknown. Read the affected row before writing again." } });
      expect(r.code, r.detail).toBe(1);
      expect(r.stderr, r.detail).toContain("Error: HTTP 503: write_outcome_unknown");
      expect(r.stderr, r.detail).not.toContain("Unknown outcome");
      expect(r.stderr.includes(SOUL_STAYS), r.detail).toBe(args === PROMOTE_TO_SOUL);
      expect(r.stdout, r.detail).not.toMatch(/marked promoted|rejected by/);
      expect(listener.seen.filter((l) => l === CANDIDATE_PATCH), r.detail).toHaveLength(1);
    }, 30_000);
  }

  test("an error in a 200 answer to the decision is an error of both commands, exit 1", async () => {
    for (const args of [PROMOTE_TO_SOUL, REJECT]) {
      const r = await runAgainstListener(args, "", { status: 200, body: { error: "not \u202estored" } });
      expect(r.code, r.detail).toBe(1);
      expect(r.stderr, r.detail).toContain("Error: candidate row update failed: not \\u{202e}stored");
    }
  }, 60_000);

  test("an accepted decision: exit 0, and no word about the Soul entry on stderr", async () => {
    const r = await runAgainstListener(PROMOTE_TO_SOUL, "");
    expect(r.code, r.detail).toBe(0);
    expect(r.stderr, r.detail).not.toContain(SOUL_STAYS);
    expect(r.stdout, r.detail).toContain(`Candidate ${CANDIDATE_ID} marked promoted`);
  }, 30_000);
});

describe("flair#3667 — the Authorization header and the reviewer of a decision", () => {
  const OWNER = AGENT_ID;
  const seeds: Record<string, Buffer> = { "agent-0": randomBytes(32), [OWNER]: randomBytes(32) };
  /** Run a command with a key for each of `keys` in ~/.flair/keys, against a listener that accepts the agents in `agents`. */
  async function withKeys(args: string[], keys: string[], agents: string[], env: Record<string, string> = {}) {
    const HOME = mkdtempSync(join(home, "keys-"));
    mkdirSync(join(HOME, ".flair", "keys"), { recursive: true });
    for (const name of keys) writeFileSync(join(HOME, ".flair", "keys", `${name}.key`), seeds[name], { mode: 0o600 });
    accepted = agents;
    try { return await runAgainstListener(args, "", undefined, { HOME, ...env }); } finally { accepted = undefined; }
  }

  for (const [name, args, before] of [["rem promote --to soul", PROMOTE_TO_SOUL, [`${SOUL_PUT} as ${OWNER}`]], ["rem reject", REJECT, []]] as const) {
    for (const [what, agents, more, env, caller, reviewerId] of [
      ["only the owner is accepted: the PATCH and the reviewer name the owner", [OWNER], [], {}, OWNER, OWNER],
      ["another agent is accepted for the read: the PATCH and the reviewer name that agent", ["agent-0", OWNER], [], {}, "agent-0", "agent-0"],
      ["--reviewer changes only the reviewer", [OWNER], ["--reviewer", "reviewer-b"], {}, OWNER, "reviewer-b"],
      ["the PATCH and the reviewer name the agent in FLAIR_AGENT_ID", ["agent-0", OWNER], [], { FLAIR_AGENT_ID: OWNER }, OWNER, OWNER],
      ["--reviewer comes before FLAIR_AGENT_ID as the reviewer", [OWNER], ["--reviewer", "reviewer-b"], { FLAIR_AGENT_ID: OWNER }, OWNER, "reviewer-b"],
    ] as const) {
      test(`${name}: ${what}`, async () => {
        const r = await withKeys([...args, ...more], ["agent-0", OWNER], [...agents], env);
        expect(r.code, r.detail).toBe(0);
        expect(listener.writes, r.detail).toEqual([...before, `${CANDIDATE_PATCH} as ${caller}`]);
        expect(listener.decisions).toEqual([expect.objectContaining({ reviewerId })]);
        expect(r.stdout, r.detail).toMatch(name === "rem reject" ? `rejected by ${reviewerId}\n` : `reviewer=${reviewerId}\n`);
      }, 30_000);
    }

    test(`${name}: with another key under the reader's name in FLAIR_KEY_DIR, the reader's own key signs the decision, and a redirect of it is not followed`, async () => {
      const FLAIR_KEY_DIR = mkdtempSync(join(home, "other-keys-"));
      writeFileSync(join(FLAIR_KEY_DIR, "agent-0.key"), randomBytes(32), { mode: 0o600 });
      for (const [redirect, code, stderr] of [[false, 0, ""], [true, 1, "HTTP 307"]] as const) {
        redirectDecision = redirect;
        const r = await withKeys([...args], ["agent-0", OWNER], ["agent-0", OWNER], { FLAIR_KEY_DIR }).finally(() => { redirectDecision = false; });
        expect(r.code, r.detail).toBe(code);
        expect(r.stderr, r.detail).toContain(stderr);
        expect(listener.writes, r.detail).toEqual([...before, `${CANDIDATE_PATCH} as agent-0`]);
        const [id, ts, nonce, signature] = listener.credentials[0].split(":");
        const message = Buffer.from(`${id}:${ts}:${nonce}:${CANDIDATE_PATCH.replace(" ", ":")}`);
        expect(nacl.sign.detached.verify(message, Buffer.from(signature, "base64"), nacl.sign.keyPair.fromSeed(seeds["agent-0"]).publicKey), r.detail).toBe(true);
      }
    }, 60_000);
  }

  test("rem promote: the command itself refuses a --reviewer in the namespace of automated promotion, exit 1", async () => {
    const r = await withKeys([...PROMOTE_TO_SOUL, "--reviewer", "machine:reviewer-b"], [OWNER], [OWNER]);
    expect(r.code, r.detail).toBe(1);
    expect(r.stderr, r.detail).toContain("reserved for automated promotion");
    expect(listener.seen, r.detail).toEqual([]);
  }, 30_000);

  test("rem reject: FLAIR_AGENT_ID names an agent without a key and there is no admin credential: the PATCH has no Authorization header, exit 1", async () => {
    const r = await withKeys(REJECT, ["agent-0"], ["agent-0"], { FLAIR_AGENT_ID: OWNER });
    expect(r.code, r.detail).toBe(1);
    expect(r.stderr, r.detail).toContain("HTTP 401: authentication required");
    expect(listener.writes, r.detail).toEqual([`${CANDIDATE_PATCH} as none`]);
    expect(listener.decisions).toEqual([expect.objectContaining({ reviewerId: OWNER })]);
  }, 30_000);

  test("rem reject: with a FLAIR_ADMIN_PASS that the command refuses to send, the PATCH and the reviewer name the agent", async () => {
    const r = await withKeys(REJECT, [OWNER], [OWNER], { FLAIR_ADMIN_PASS: "stub-pass" });
    expect(r.code, r.detail).toBe(0);
    expect(r.stderr, r.detail).toContain("refusing to send the admin credential");
    expect(listener.writes, r.detail).toEqual([`${CANDIDATE_PATCH} as ${OWNER}`]);
    expect(listener.decisions).toEqual([expect.objectContaining({ reviewerId: OWNER })]);
  }, 30_000);
});
