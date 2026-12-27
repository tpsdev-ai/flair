/**
 * auth-resolve.ts — the ONE shared CLI credential resolver (flair#747).
 *
 * Before this file existed, every auth-requiring CLI surface hand-rolled its
 * own version of "how do I authenticate this request against a Flair
 * instance" — `api()`, `fetchHealthDetail()`, and `bootstrap` in src/cli.ts
 * each carried a slightly different, independently-maintained chain. The
 * worst gap: several of them never tried an Ed25519 agent key at all unless
 * an agentId was ALREADY known by some OTHER means, so a machine with a
 * perfectly good `~/.flair/keys/<agentId>.key` and nothing else (the normal
 * shape for a headless/agent machine) silently fell through to "no
 * credentials" on surfaces that a human operator's `~/.flair/admin-pass`
 * machine sailed through without noticing. flair#741/#742 fixed exactly
 * this for `flair upgrade`'s verification calls only (`verifyAuthedGet`,
 * still exported from src/cli.ts as a thin wrapper over `api()` below).
 * This module generalizes that fix into the floor every surface gets.
 *
 * ── Resolution order ─────────────────────────────────────────────────────
 *
 *   1. EXPLICIT — a caller-supplied credential: `explicitAdminPass` (e.g. a
 *      resolved `--admin-pass` flag) or `explicitKeyPath` (e.g. `--key`,
 *      paired with `agentId`). Always wins; this is the operator saying
 *      "use exactly this."
 *   1.5 A FLAG-PINNED agent (flair#1500) — `agentIdSource === "flag"`
 *      (`--agent X`). Signs as X BEFORE the env tier, and hard-errors if X
 *      has no key. An explicitly named identity is never quietly replaced.
 *   2. ENV — `FLAIR_TOKEN` (Bearer) or `FLAIR_ADMIN_PASS` / `HDB_ADMIN_
 *      PASSWORD` (Basic admin auth). Ambient but still an explicit
 *      operator/CI choice. (An ENV-pinned identity — `FLAIR_AGENT_ID` — stays
 *      BELOW this tier; see the never-silent notice below.)
 *   3. A PINNED agent identity — `agentId` was already known (an --agent
 *      flag, FLAIR_AGENT_ID env, or an id the caller extracted from its own
 *      request body/query string) — signed with THAT agent's key via the
 *      standard `resolveKeyPath` lookup. Deliberately ABOVE the admin-pass
 *      file: naming a specific agent identity is a deliberate choice that
 *      should win over the ambient convenience file (flair#634 precedent —
 *      preserved bit-for-bit; see test/unit/local-no-auth.test.ts).
 *   4. The secure `~/.flair/admin-pass` file `flair init` writes (LOCAL
 *      TARGETS ONLY — never sent to a --target/FLAIR_URL/FLAIR_TARGET
 *      remote instance; see `resolveLocalAdminPass`).
 *   5. THE FLOOR (flair#747, generalizing flair#742's upgrade-only
 *      fallback) — when NOTHING above resolved to anything sendable at
 *      all, tries candidate key files under `~/.flair/keys` in order (sorted,
 *      deterministic) until one succeeds or an answer is final. This is the
 *      credential a headless/agent machine
 *      actually has, and is exactly the flair#741 incident's fix: an agent
 *      key existed the whole time, nothing tried it.
 *
 * Tier 5 ONLY ever engages when the primary attempt fails with
 * `ApiHttpError.noCredentials` — i.e. truly nothing was sent (a bare 403
 * with no Authorization header at all). A credential that WAS sent and got
 * rejected (bad admin pass, unregistered FLAIR_AGENT_ID) is a different,
 * more specific failure; guessing at unrelated keys on disk in that case
 * would obscure the real error instead of explaining it (the flair#741 fix
 * #3 lesson, applied here — see `sendJsonRequest`'s 403 branch).
 *
 * ── The credential guard (flair#3232) ─────────────────────────────────────
 * A request whose resolved header is Basic or Bearer (tiers 1, 2 and 4) is
 * sent only through this command's guard for the instance's HTTP and ops
 * endpoints (`commandInstanceGuard`, src/lib/guarded-instance-fetch.ts); the
 * caller names the ops endpoint in `opsUrl`. A guard refusal is thrown before
 * anything is sent. When the refused credential is ambient (tier 2 or 4) and
 * the refusal is not for an HTTP port that nothing visible serves (that refusal
 * is thrown as it is), the request is sent instead with an Ed25519 agent
 * signature (the pinned agent's
 * key, else the floor's keys), after a stderr warning that names the refusal;
 * with no key that loads, or when the instance rejects the signature of every
 * key tried, the refusal is thrown. A signed request sent this way never
 * follows a redirect. A tier-1 admin password is never replaced by a
 * signature. A credential this command's --admin-pass or --admin-pass-file
 * gave, sent to a destination that is not a loopback address, is named on
 * stderr with that destination's origin (never the credential).
 *
 * ── Named identity vs ambient credential: never a silent substitution ────
 * Precedence above is deliberately unchanged (flair#1504/#1507), but a caller
 * that NAMED an identity (`--agent` or `FLAIR_AGENT_ID`) and got a different,
 * usually more-privileged, credential is always told so on stderr — see
 * `describeIdentityOverride`/`emitIdentityOverrideNotice` below. A named
 * identity is never quietly upgraded to admin, and a two-explicit-flags
 * conflict (`--admin-pass` + `--agent`) is never quiet either.
 */

import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";

import { basename, join } from "node:path";
import { Option, type Command } from "commander";
import { createPrivateKey, randomUUID, sign as nodeCryptoSign } from "node:crypto";
import type { SigningIdentitySource } from "./signing-identity.js";
import { resolveHome } from "./home.js";
import { agentKeyLocations, agentKeyPath, defaultKeysDir, keyPathIn } from "./key-dir.js";
import { isConnectPhaseFailure } from "./connect-phase.js";
import {
  commandInstanceGuard,
  decideCredentialDestination,
  InstanceGuardRefusal,
  isLoopbackHostname,
  isOperatorSupplied,
  PROVISIONED_ADMIN_SOURCE,
  type AdminCredentialSource,
} from "./guarded-instance-fetch.js";
import { FETCH_WAIT_LIMIT_MS, sendFetch, type SendInit } from "./long-request.js";

export { isConnectPhaseFailure, REFUSED_CODES } from "./connect-phase.js";
export { defaultKeysDir };

// ─── Failure classification ─────────────────────────────────────────────────

/**
 * Thrown by `sendJsonRequest` for an HTTP-level failure (as opposed to a
 * network error, which fetch() itself throws before a status code ever
 * exists). Data-carrying, not just a message string, so callers downstream
 * can make decisions without re-parsing text (flair#741):
 *   - `status`: the HTTP status code, so probeInstance (src/probe.ts) can
 *     classify ProbeResult.authFailureKind (401/403 = credential failure,
 *     duck-typed off this property).
 *   - `noCredentials`: true only for the specific bare-403-no-auth-header
 *     case — distinguishes "we had nothing to send" from "we sent
 *     something and it was rejected", which is exactly the signal
 *     `authedRequest` uses to decide whether tier 5 (the floor) applies.
 *   - `body` (flair#2764): the display form of the response body, set by
 *     `fromResponse` (`displayBody`), with the credential values
 *     `credentialsInHeader` read from the request's Authorization header: a
 *     JSON body re-serialized with every string in it redacted after decoding,
 *     or withheld when it cannot be; any other body redacted as text; and any
 *     non-empty body withheld when that header names basic, bearer or
 *     tps-ed25519 but its credential could not be read (an empty body stays
 *     empty, and the message is then the status alone). The message's reason is decided
 *     separately (`describeHttpFailure`), from the unredacted text:
 *     BODY_WITHHELD for any non-empty body when the header's credential could
 *     not be read; otherwise the JSON body's named error, redacted, even when
 *     `body` is withheld; otherwise an excerpt of the text, redacted, or
 *     BODY_WITHHELD when displayBody withholds the body. Its `HTTP <status>`
 *     prefix is not passed through redaction. Classifiers read the unredacted
 *     text through `apiErrorRawBody`; the rem formatters that derive display
 *     text from it pass that text through `boundErrorText`, which redacts it,
 *     or withholds it when the header's credential could not be read and the
 *     response text was non-empty (even when the text derived from it is
 *     empty). Within
 *     the scope below, each of those values becomes `[redacted]` in the
 *     server's text as displayed.
 * Scope: redaction removes the request's credential values from the text the
 * server supplied (literal, inside any JSON string, percent-encoded); text the
 * CLI writes itself (the `HTTP <status>: ` prefix, the debug line's labels, a
 * caller's `Error: ` prefix) is never altered, so a credential that matches the
 * CLI's own wording, or matches only once that wording is joined to the
 * server's text, is not covered.
 */
export class ApiHttpError extends Error {
  readonly status: number;
  readonly noCredentials: boolean;
  readonly body: string | undefined;
  constructor(status: number, message: string, noCredentials = false, body?: string) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
    this.noCredentials = noCredentials;
    this.body = body;
  }

  /**
   * The error for a non-2xx response whose body text is `body` (flair#2764).
   * `sentValues` are the credential values `credentialsInHeader` read from the
   * request's Authorization header: the message and `body` are redacted with them
   * (within the scope on ApiHttpError). `withhold` is credentialsInHeader's
   * flag: when set, the server's non-empty text is shown as BODY_WITHHELD in the message
   * and `body`. The unredacted text, the values and the flag are kept in a
   * module-private map for apiErrorRawBody and boundErrorText.
   */
  static fromResponse(status: number, body: string, sentValues: readonly string[] = [], withhold = false): ApiHttpError {
    const err = new ApiHttpError(
      status,
      describeHttpFailure(status, body, sentValues, withhold),
      false,
      displayBody(body, sentValues, withhold),
    );
    privateText.set(err, { raw: body, sentValues: [...sentValues], withhold });
    return err;
  }
}

/**
 * The whole-request deadline `sendJsonRequest` enforces when
 * `FLAIR_REQUEST_TIMEOUT_MS` is unset and the caller passes no deadline. Five
 * minutes is above the figures the repo's responsiveness fixture reports for
 * the CLI: a dedup pass at 23.07 s over 403 live vectors, and a
 * 3,065-row repro that exceeded a 60 s client deadline
 * (test/bench/rem-responsiveness.md); the repro's own duration was not
 * measured. A single memory write's server-side embedding provider bound is
 * 20 s (resources/memory-write-lock.ts).
 */
export const DEFAULT_REQUEST_DEADLINE_MS = 300_000;

/** The env var that overrides {@link DEFAULT_REQUEST_DEADLINE_MS}. */
export const REQUEST_DEADLINE_ENV = "FLAIR_REQUEST_TIMEOUT_MS";

/** Bounds of {@link REQUEST_DEADLINE_ENV}: an integer from 1 ms to one hour. */
export const REQUEST_DEADLINE_MIN_MS = 1;
export const REQUEST_DEADLINE_MAX_MS = 3_600_000;

/** The env var that overrides {@link DEFAULT_REM_REQUEST_DEADLINE_MS}. */
export const REM_REQUEST_DEADLINE_ENV = "FLAIR_REM_REQUEST_TIMEOUT_MS";

/**
 * The single whole-request deadline for the REM work routes: POST
 * /MemoryMaintenance, POST /ReflectMemories, POST /MemoryDedupStats and POST
 * /AutoPromoteCandidates. The sizing basis is the dedup sweep: the repo
 * fixture's 23.07 s over 403 live vectors is ~57 ms/memory, and the route
 * scans every Memory row before it selects the capped ANN set of up to 20,000
 * (DEDUP_CLUSTER_MAX_MEMORIES_DEFAULT), so 20,000 x ~57 ms = ~1,140 s and this
 * deadline sits above it. It is a sizing estimate, not a throughput claim, and
 * is within {@link REQUEST_DEADLINE_MAX_MS}. {@link REM_REQUEST_DEADLINE_ENV}
 * overrides it; every other request through the shared REST sender that passes
 * no explicit deadline resolves FLAIR_REQUEST_TIMEOUT_MS, else the shared
 * default.
 */
export const DEFAULT_REM_REQUEST_DEADLINE_MS = 1_800_000;

/**
 * One deadline value from `raw`: undefined when the variable is unset, empty or
 * whitespace-only; the number when it is an integer in range; a refusal naming
 * `name` otherwise.
 */
function parseDeadlineEnv(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < REQUEST_DEADLINE_MIN_MS || value > REQUEST_DEADLINE_MAX_MS) {
    throw new Error(
      `${name} must be an integer from ${REQUEST_DEADLINE_MIN_MS} to ${REQUEST_DEADLINE_MAX_MS} (milliseconds)`,
    );
  }
  return value;
}

/**
 * The whole-request deadline in force: `explicit` when given, else the env
 * override, else the default. An explicit deadline is validated and returned
 * before `FLAIR_REQUEST_TIMEOUT_MS` is read, so an invalid value of that
 * variable refuses only the requests it governs — those with no explicit
 * deadline. An out-of-range or non-integer env value is refused here, before
 * any request is sent, naming the variable and the range; it is never
 * silently defaulted. An empty or whitespace-only value is unset.
 */
export function resolveRequestDeadlineMs(
  explicit: number | undefined = undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (explicit !== undefined) {
    if (!Number.isSafeInteger(explicit) || explicit < REQUEST_DEADLINE_MIN_MS || explicit > REQUEST_DEADLINE_MAX_MS) {
      throw new Error(
        `request deadline must be an integer from ${REQUEST_DEADLINE_MIN_MS} to ${REQUEST_DEADLINE_MAX_MS} (milliseconds)`,
      );
    }
    return explicit;
  }
  return parseDeadlineEnv(REQUEST_DEADLINE_ENV, env[REQUEST_DEADLINE_ENV]) ?? DEFAULT_REQUEST_DEADLINE_MS;
}

/**
 * The REM work deadline in force: {@link REM_REQUEST_DEADLINE_ENV} when set,
 * else {@link DEFAULT_REM_REQUEST_DEADLINE_MS}. An out-of-range or non-integer
 * value is refused here, before the REM work request is sent, naming the
 * variable and the range; an empty or whitespace-only value is unset.
 */
export function resolveRemRequestDeadlineMs(env: NodeJS.ProcessEnv = process.env): number {
  return parseDeadlineEnv(REM_REQUEST_DEADLINE_ENV, env[REM_REQUEST_DEADLINE_ENV]) ?? DEFAULT_REM_REQUEST_DEADLINE_MS;
}

/** The `HTTP <status>` clause for a deadline that fired after a status line. */
function deadlineStatusClause(status: number | undefined): string {
  return status === undefined ? "" : `; the instance answered HTTP ${status} but its response body did not complete`;
}

/**
 * Where a deadline in force came from: `env` is FLAIR_REQUEST_TIMEOUT_MS, or
 * the default when it is unset; `rem` is FLAIR_REM_REQUEST_TIMEOUT_MS, or the
 * REM work routes' own default when it is unset; `explicit` is a caller's own
 * override, which no variable changes.
 */
export type RequestDeadlineSource = "env" | "rem" | "explicit";

/** The variable, if any, that governs a deadline from `source`. */
function deadlineEnvName(source: RequestDeadlineSource): string | undefined {
  if (source === "env") return REQUEST_DEADLINE_ENV;
  if (source === "rem") return REM_REQUEST_DEADLINE_ENV;
  return undefined;
}

/** The remedy named in an expiry message for a deadline from `source`. */
function deadlineRemedy(source: RequestDeadlineSource): string {
  const envName = deadlineEnvName(source);
  if (envName === undefined) {
    return `This command sets its own deadline; raise it there if this request legitimately runs longer.`;
  }
  return `Raise ${envName} (${REQUEST_DEADLINE_MIN_MS} to ${REQUEST_DEADLINE_MAX_MS}) if this request legitimately runs longer.`;
}

/**
 * Thrown when a GET or HEAD crosses the whole-request deadline. The split is by
 * method, not by effect: GET and HEAD that reach the deadline throw this type,
 * and every other method throws {@link ApiRequestOutcomeUnknown}. A GET is not
 * proof of no effect — `GET /FederationInstance` creates the identity row on
 * first boot — so this type reports only that no complete response arrived.
 */
export class ApiRequestTimeout extends Error {
  readonly method: string;
  readonly path: string;
  readonly deadlineMs: number;
  /** The status line that arrived before the deadline fired, when one did. */
  readonly status: number | undefined;
  constructor(method: string, path: string, deadlineMs: number, status: number | undefined, source: RequestDeadlineSource) {
    const envName = deadlineEnvName(source);
    super(
      `${method} ${path} did not complete within ${deadlineMs} ms` +
        (envName === undefined ? "" : ` (${envName})`) +
        deadlineStatusClause(status),
    );
    this.name = "ApiRequestTimeout";
    this.method = method;
    this.path = path;
    this.deadlineMs = deadlineMs;
    this.status = status;
  }
}

/**
 * Thrown for a write's deadline expiry, non-connect-phase fetch failure, or
 * failed 2xx body read. No caller may retry the write blindly.
 */
export class ApiRequestOutcomeUnknown extends Error {
  readonly method: string;
  readonly path: string;
  /** The deadline that expired, or undefined for a transport failure. */
  readonly deadlineMs: number | undefined;
  /** The status line that arrived before the deadline expired or the response read failed, when one did. */
  readonly status: number | undefined;
  constructor(method: string, path: string, deadlineMs: number | undefined, status: number | undefined, source: RequestDeadlineSource, detail?: string) {
    const envName = deadlineEnvName(source);
    super(
      detail ??
        `${method} ${path} may or may not have taken effect: no complete response within ${deadlineMs} ms` +
          (envName === undefined ? "" : ` (${envName})`) +
          `${deadlineStatusClause(status)}. Expiry does not show whether the request was delivered or took effect; do not retry it blindly. ${deadlineRemedy(source)}`,
    );
    this.name = "ApiRequestOutcomeUnknown";
    this.method = method;
    this.path = path;
    this.deadlineMs = deadlineMs;
    this.status = status;
  }

  /** Name the requested origin and warn against retrying. */
  static fromTransportFailure(method: string, path: string, url: string, cause: unknown, status?: number): ApiRequestOutcomeUnknown {
    const detail = status === undefined
      ? `${method} ${path} to ${url}: no final response; outcome unknown, write may have been applied. ` +
        `Check the server (or the origin it redirected to) before retrying.`
      : `${method} ${path} to ${url}: the successful response body could not be read (HTTP ${status}); outcome unknown, write may have been applied. ` +
        `Check the server (or the origin it redirected to) before retrying.`;
    const err = new ApiRequestOutcomeUnknown(method, path, undefined, status, "explicit", detail);
    (err as { cause?: unknown }).cause = cause;
    return err;
  }
}

/**
 * An ApiHttpError's unredacted response text and the credential values its
 * request sent (flair#2764), kept for classification and redaction: only
 * apiErrorRawBody (the text) and boundErrorText (which uses the values to
 * redact) read this map. No field of the error holds the sent values; `body`
 * and the message are display forms of the raw text, which may equal it.
 */
const privateText = new WeakMap<ApiHttpError, { raw: string; sentValues: readonly string[]; withhold: boolean }>();

/** What a credential value the request sent becomes in the server's text as displayed. */
export const REDACTED_CREDENTIAL = "[redacted]";

/**
 * Copy of TPS_ED25519_HEADER_RE in resources/ed25519-auth.ts, the grammar
 * Flair's server parses a TPS-Ed25519 header with. The CLI build cannot import
 * from resources/, so test/unit/http-error-reason-2764.test.ts asserts the two
 * have the same source and flags (flair#2764).
 */
export const TPS_ED25519_HEADER_GRAMMAR = /^TPS-Ed25519\s+([^:\s]+):(\d+):([^:\s]+):(.+)$/i;

/** Copy of BASIC_AUTH_HEADER_RE in resources/basic-auth-header.ts, held to it by the same test (flair#2764). */
export const BASIC_HEADER_GRAMMAR = /^Basic /i;

/** The schemes credentialsInHeader extracts a credential from (lower case). */
const KNOWN_SCHEMES = new Set(["basic", "bearer", "tps-ed25519"]);

/** What credentialsInHeader reads from a sent Authorization header. */
export interface SentCredentials {
  /** The credential values to redact from the server's text. */
  values: string[];
  /** True when the header names a known scheme but its credential could not be extracted. */
  withhold: boolean;
}

/**
 * The credential values an Authorization header carries (flair#2764), read
 * from the value Fetch sends: the header with leading and trailing HTTP
 * whitespace (tab, line feed, carriage return, space) removed, as Fetch
 * normalizes it. The scheme is the text before the first run of whitespace
 * (any character the regular expression class for whitespace matches),
 * compared without regard to case. The values are that header value, the
 * part after the scheme (as written and with surrounding whitespace trimmed),
 * and for:
 *   - basic: the decoded `user:password` (or the decoded text, without a
 *     colon) and the password. When the header matches BASIC_HEADER_GRAMMAR,
 *     the server's own grammar, the decoded text is read as the server reads
 *     it (the text after its first six characters); otherwise from the part
 *     after the scheme;
 *   - tps-ed25519: the signature, read with TPS_ED25519_HEADER_GRAMMAR, the
 *     server's own grammar.
 * `withhold` is set when the scheme is basic, bearer or tps-ed25519 but no
 * decoded text, token or signature could be extracted that way; the server's
 * text is then withheld rather than shown. Empty values are left out.
 */
export function credentialsInHeader(authHeader: string | undefined): SentCredentials {
  if (!authHeader) return { values: [], withhold: false };
  const sent = authHeader.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");
  const scheme = (/^\S+/.exec(sent)?.[0] ?? "").toLowerCase();
  const credential = /^\S+\s+([\s\S]*)$/.exec(sent)?.[1] ?? "";
  const values = [sent, credential, credential.trim()];
  let extracted = false;
  if (scheme === "basic") {
    const encoded = BASIC_HEADER_GRAMMAR.test(sent) ? sent.slice(6) : credential.trim();
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    if (decoded.length > 0) {
      const colon = decoded.indexOf(":");
      values.push(decoded);
      if (colon !== -1) values.push(decoded.slice(colon + 1));
      extracted = true;
    }
  } else if (scheme === "tps-ed25519") {
    const parsed = TPS_ED25519_HEADER_GRAMMAR.exec(sent);
    if (parsed) {
      values.push(parsed[4]!);
      extracted = true;
    }
  } else if (scheme === "bearer") {
    extracted = credential.trim().length > 0;
  }
  return { values: values.filter((value) => value.length > 0), withhold: KNOWN_SCHEMES.has(scheme) && !extracted };
}

const HEX2 = /^[0-9A-Fa-f]{2}$/;
const HEX4 = /^[0-9A-Fa-f]{4}$/;

/** The character each one-character JSON string escape (backslash, then this character) stands for. */
const JSON_SHORT_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/**
 * One decoded unit of credentialIntervals' view at `i` in `text`: the string it
 * stands for and how many characters of `text` it spans. A valid %XX escape
 * (either hex case) stands for its byte, given as a one-byte buffer; a JSON
 * string escape (backslash then one of the characters in JSON_SHORT_ESCAPES,
 * or backslash-u with four hex digits, a surrogate pair of two such escapes
 * read as one character) stands for its character; anything else stands for
 * itself.
 */
function viewUnit(text: string, i: number): { bytes: Buffer; width: number } {
  if (text[i] === "%" && HEX2.test(text.slice(i + 1, i + 3))) {
    return { bytes: Buffer.from([Number.parseInt(text.slice(i + 1, i + 3), 16)]), width: 3 };
  }
  if (text[i] === "\\" && i + 1 < text.length) {
    const next = text[i + 1]!;
    const short = JSON_SHORT_ESCAPES[next];
    if (short !== undefined) return { bytes: Buffer.from(short, "utf8"), width: 2 };
    if (next === "u" && HEX4.test(text.slice(i + 2, i + 6))) {
      const unit = Number.parseInt(text.slice(i + 2, i + 6), 16);
      if (unit >= 0xd800 && unit <= 0xdbff && text.slice(i + 6, i + 8) === "\\u" && HEX4.test(text.slice(i + 8, i + 12))) {
        const low = Number.parseInt(text.slice(i + 8, i + 12), 16);
        if (low >= 0xdc00 && low <= 0xdfff) {
          return { bytes: Buffer.from(String.fromCharCode(unit, low), "utf8"), width: 12 };
        }
      }
      if (unit < 0xd800 || unit > 0xdfff) return { bytes: Buffer.from(String.fromCharCode(unit), "utf8"), width: 6 };
    }
  }
  const width = (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
  return { bytes: Buffer.from(text.slice(i, i + width), "utf8"), width };
}

/**
 * Every occurrence in `text` of each value in `sentValues`, overlapping ones
 * included, as merged [start, end) intervals of `text` (flair#2764): intervals
 * that overlap or touch become one. A value is found where `text` holds it
 * literally, and, when `text` contains a "%" or a backslash, where `text`
 * spells it with %XX escapes (either hex case) or JSON string escapes, for all
 * or some of its characters: that search runs over a view of `text` with each
 * such escape decoded (viewUnit), and maps each match back to the characters
 * it came from. This holds whether or not `text` as a whole is valid JSON.
 */
function credentialIntervals(text: string, sentValues: readonly string[]): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  const values = sentValues.filter((value) => value.length > 0);
  if (values.length === 0 || text.length === 0) return found;
  for (const value of values) {
    for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
      found.push([at, at + value.length]);
    }
  }
  if (text.includes("%") || text.includes("\\")) {
    // bytes: the decoded view; from/to: the [start, end) of `text` each byte came from.
    const bytes: number[] = [];
    const from: number[] = [];
    const to: number[] = [];
    for (let i = 0; i < text.length; ) {
      const unit = viewUnit(text, i);
      for (const byte of unit.bytes) {
        bytes.push(byte);
        from.push(i);
        to.push(i + unit.width);
      }
      i += unit.width;
    }
    const view = Buffer.from(bytes);
    for (const value of values) {
      const needle = Buffer.from(value, "utf8");
      for (let at = view.indexOf(needle); at !== -1; at = view.indexOf(needle, at + 1)) {
        found.push([from[at]!, to[at + needle.length - 1]!]);
      }
    }
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of found) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** `text` with each interval replaced by `marker`. */
function replaceIntervals(text: string, intervals: Array<[number, number]>, marker: string): string {
  if (intervals.length === 0) return text;
  let out = "";
  let at = 0;
  for (const [start, end] of intervals) {
    out += text.slice(at, start) + marker;
    at = end;
  }
  return out + text.slice(at);
}

/** `text` when credentialIntervals finds no sent value in it, else `fallback` (flair#2764). */
function withoutOccurrence(text: string, sentValues: readonly string[], fallback: string): string {
  return credentialIntervals(text, sentValues).length === 0 ? text : fallback;
}

/**
 * Server-supplied `text` with each merged interval of credentialIntervals
 * replaced once by REDACTED_CREDENTIAL (flair#2764), in one pass: the server's
 * text left in the result holds no occurrence credentialIntervals finds. The
 * marker, and anything the CLI writes around the result, is not checked. The
 * scope is the one on ApiHttpError.
 */
export function redactSentCredentials(text: string, sentValues: readonly string[]): string {
  return replaceIntervals(text, credentialIntervals(text, sentValues), REDACTED_CREDENTIAL);
}

/**
 * A parsed JSON value with every string in it, object keys included, redacted,
 * and every number, boolean or null whose JSON text holds a sent value replaced
 * by the string REDACTED_CREDENTIAL (flair#2764).
 */
function redactJsonValues(value: unknown, sentValues: readonly string[]): unknown {
  if (typeof value === "string") return redactSentCredentials(value, sentValues);
  if (Array.isArray(value)) return value.map((item) => redactJsonValues(item, sentValues));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      out[redactSentCredentials(key, sentValues)] = redactJsonValues(item, sentValues);
    }
    return out;
  }
  return credentialIntervals(JSON.stringify(value), sentValues).length === 0 ? value : REDACTED_CREDENTIAL;
}

/** What displayBody shows for a body it cannot show: see displayBody. */
export const BODY_WITHHELD = "[body withheld]";

/**
 * A response body for display (flair#2764). A body JSON.parse rejects with a
 * SyntaxError (not JSON) is shown as received, redacted as text. A JSON body
 * is shown re-serialized, with every string in it (keys included) redacted
 * after JSON decoding and any other value whose JSON text holds a sent value
 * replaced; or as BODY_WITHHELD when it cannot be: when parsing fails any
 * other way (for example a nesting too deep to parse), when its redaction or
 * re-serialization fails, or when the re-serialized JSON still holds a sent
 * value (for example a value that occurs in JSON syntax). With `withhold` set
 * (credentialsInHeader), a non-empty body is shown as BODY_WITHHELD.
 */
function displayBody(body: string, sentValues: readonly string[], withhold = false): string {
  if (withhold && body.length > 0) return BODY_WITHHELD;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (err) {
    if (err instanceof SyntaxError) return redactSentCredentials(body, sentValues);
    return BODY_WITHHELD;
  }
  try {
    return withoutOccurrence(JSON.stringify(redactJsonValues(parsed, sentValues)), sentValues, BODY_WITHHELD);
  } catch {
    return BODY_WITHHELD;
  }
}

/** What displayPath shows for a path it cannot show. */
export const PATH_WITHHELD = "[path withheld]";

/** C0 controls, DEL, C1 controls and the Unicode line and paragraph separators. */
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;

/**
 * A request path for display (flair#2764): percent-decoded, then redacted.
 * PATH_WITHHELD when it does not decode or the decoded path holds a
 * CONTROL_CHARACTER.
 */
function displayPath(path: string, sentValues: readonly string[]): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return PATH_WITHHELD;
  }
  if (CONTROL_CHARACTER.test(decoded)) return PATH_WITHHELD;
  return redactSentCredentials(decoded, sentValues);
}

/** The most characters boundServerText keeps before it cuts the text and appends "..." (flair#2764). */
export const SERVER_TEXT_MAX_CHARS = 200;

/**
 * Server text as one line: control characters that are not whitespace are
 * removed, each run of whitespace (line breaks included) becomes one space,
 * and the ends are trimmed.
 */
function oneLine(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000E-\u001F\u007F-\u0084\u0086-\u009F]/g, "")
    .replace(/[\s\u0085]+/g, " ")
    .trim();
}

/** `line` cut after SERVER_TEXT_MAX_CHARS characters, ending in "...", when it is longer. */
function cutToBound(line: string): string {
  let count = 0;
  let index = 0;
  for (const ch of line) {
    if (count === SERVER_TEXT_MAX_CHARS) return `${line.slice(0, index).trimEnd()}...`;
    count++;
    index += ch.length;
  }
  return line;
}

/**
 * Server text as one line: control characters that are not whitespace are
 * removed, each run of whitespace (line breaks included) becomes one space and
 * the ends are trimmed, and text longer than SERVER_TEXT_MAX_CHARS characters
 * is cut there and ends in "...".
 */
export function boundServerText(text: string): string {
  return cutToBound(oneLine(text));
}

/**
 * A private-use character no value in `sentValues` contains, standing in for
 * REDACTED_CREDENTIAL while boundAndRedact works: line-making leaves it alone
 * and no sent value can match it, so the second pass does not alter the marker.
 * The private-use ranges hold over 137,000 characters, more than an
 * Authorization header the transport sends can contain; were none free, the
 * marker itself would stand in.
 */
function standInFor(sentValues: readonly string[]): string {
  for (const [first, last] of [[0xe000, 0xf8ff], [0xf0000, 0xffffd], [0x100000, 0x10fffd]]) {
    for (let cp = first; cp <= last; cp++) {
      const ch = String.fromCodePoint(cp);
      if (!sentValues.some((value) => value.includes(ch))) return ch;
    }
  }
  return REDACTED_CREDENTIAL;
}

/**
 * The text of `line` (holding stand-ins `standIn`, each displayed as
 * REDACTED_CREDENTIAL) that fits SERVER_TEXT_MAX_CHARS displayed characters,
 * ending before a stand-in that does not fit and never inside a %XX or JSON
 * string escape credentialIntervals decodes (viewUnit), with trailing
 * whitespace trimmed; null when all of `line` fits (flair#2764).
 */
function keptBeforeCut(line: string, standIn: string): string | null {
  let count = 0;
  let index = 0;
  let cut = -1;
  for (const ch of line) {
    const width = ch === standIn ? REDACTED_CREDENTIAL.length : 1;
    if (count + width > SERVER_TEXT_MAX_CHARS) {
      cut = index;
      break;
    }
    count += width;
    index += ch.length;
  }
  if (cut === -1) return null;
  let boundary = cut;
  if (line.includes("%") || line.includes("\\")) {
    for (let i = 0; i < cut; ) {
      const width = viewUnit(line, i).width;
      if (i + width > cut) {
        boundary = i;
        break;
      }
      i += width;
    }
  }
  return line.slice(0, boundary).trimEnd();
}

/**
 * boundServerText for output, with `sentValues` redacted from the server's
 * text (flair#2764). Order: redact, make one line, redact again, cut. Each
 * occurrence is replaced by a stand-in character (standInFor) while this
 * works; the first pass catches a credential before line-making can change it
 * (a whitespace run collapsed, a control character removed), and the second
 * catches one that line-making forms. The cut (keptBeforeCut) counts each
 * stand-in as the marker's length and falls between view units, so it splits
 * neither the marker nor an occurrence; then the stand-ins become
 * REDACTED_CREDENTIAL and "..." is appended to a cut text. Neither the marker
 * nor "..." is passed through redaction.
 */
function boundAndRedact(text: string, sentValues: readonly string[]): string {
  if (sentValues.length === 0) return boundServerText(text);
  const standIn = standInFor(sentValues);
  let line = oneLine(replaceIntervals(text, credentialIntervals(text, sentValues), standIn));
  line = replaceIntervals(line, credentialIntervals(line, sentValues), standIn);
  const shown = (t: string) => t.split(standIn).join(REDACTED_CREDENTIAL);
  const kept = keptBeforeCut(line, standIn);
  return kept === null ? shown(line) : `${shown(kept)}...`;
}

/**
 * The message of an ApiHttpError built from a response body (flair#2764):
 * `HTTP <status>`, then the body's named error when the body is a JSON object
 * with an `error`, else `code`, else `message` string that is non-empty once
 * bounded; otherwise an excerpt of the body, or BODY_WITHHELD when displayBody
 * withholds the body. The named error and the excerpt are read from the
 * unredacted body and go through boundAndRedact with `sentValues`. The
 * `HTTP <status>` prefix and BODY_WITHHELD are written by this function and
 * are not passed through redaction. With `withhold` set (credentialsInHeader),
 * the reason for a non-empty body is BODY_WITHHELD.
 */
export function describeHttpFailure(
  status: number,
  body: string,
  sentValues: readonly string[] = [],
  withhold = false,
): string {
  if (withhold && body.length > 0) return `HTTP ${status}: ${BODY_WITHHELD}`;
  let reason = "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = undefined;
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const key of ["error", "code", "message"]) {
      const value = (parsed as Record<string, unknown>)[key];
      if (typeof value === "string") reason = boundAndRedact(value, sentValues);
      if (reason) break;
    }
  }
  if (!reason) {
    reason = displayBody(body, sentValues) === BODY_WITHHELD ? BODY_WITHHELD : boundAndRedact(body, sentValues);
  }
  return reason ? `HTTP ${status}: ${reason}` : `HTTP ${status}`;
}

/**
 * The display form of the response body an ApiHttpError carries (`body`):
 * when fromResponse built the error, displayBody's form of the server's text,
 * redacted with the values credentialsInHeader read from its request's
 * Authorization header (within the scope on ApiHttpError), or withheld.
 * Undefined for any other error (flair#2764).
 */
export function apiErrorBody(err: unknown): string | undefined {
  return err instanceof ApiHttpError ? err.body : undefined;
}

/**
 * The unredacted response text, for code that classifies a failure by the
 * server's text (flair#2764). It may hold a credential the request sent:
 * classifiers read it, and text displayed from it goes through boundErrorText,
 * which redacts it within the scope on ApiHttpError or withholds it. For an
 * ApiHttpError not built by fromResponse it is `body`; undefined for any other
 * error.
 */
export function apiErrorRawBody(err: unknown): string | undefined {
  if (!(err instanceof ApiHttpError)) return undefined;
  return privateText.get(err)?.raw ?? err.body;
}

/**
 * `text` (taken from apiErrorRawBody) as one bounded line for output, with
 * the credential values credentialsInHeader read from `err`'s request header
 * redacted from it (boundAndRedact, within the scope on ApiHttpError), or
 * BODY_WITHHELD when credentialsInHeader set `withhold` for that header and
 * the response text `err` was built from is non-empty, whatever `text` is
 * (an empty `text` derived from it, such as an empty `error` string, included).
 * When that response text is empty nothing is withheld. For an error that has
 * no sent values, boundServerText(text) (flair#2764).
 */
export function boundErrorText(err: unknown, text: string): string {
  const kept = err instanceof ApiHttpError ? privateText.get(err) : undefined;
  if (kept?.withhold && kept.raw.length > 0) return BODY_WITHHELD;
  return boundAndRedact(text, kept?.sentValues ?? []);
}

/**
 * With FLAIR_DEBUG set (any non-empty value), write the display form of a
 * failed response's body to stderr as one JSON string (flair#2764). The path
 * is shown by displayPath (percent-decoded, then redacted, or withheld) and
 * the body by displayBody (a JSON body re-serialized, or withheld; any
 * non-empty body withheld when `withhold` is set, an empty one shown as ""),
 * each redacted within the scope on
 * ApiHttpError; the labels, method, status and the JSON encoding of the body
 * are written by this function and are not passed through redaction. In the
 * JSON-encoded body, DEL, C1 control characters and the Unicode line and
 * paragraph separators are escaped as well, so the line holds no
 * CONTROL_CHARACTER but its final newline. `sendJsonRequest` calls it where it
 * builds the error from the body. `env` and `write` are injectable for tests.
 */
export function emitHttpErrorBodyDebug(
  method: string,
  path: string,
  status: number,
  body: string,
  sentValues: readonly string[] = [],
  withhold = false,
  env: Record<string, string | undefined> = process.env,
  write: (s: string) => void = (s) => { process.stderr.write(s); },
): void {
  if (!env.FLAIR_DEBUG) return;
  const shownBody = JSON.stringify(displayBody(body, sentValues, withhold)).replace(
    /[\u007F-\u009F\u2028\u2029]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  write(`[flair] ${method} ${displayPath(path, sentValues)} answered HTTP ${status}; response body: ${shownBody}\n`);
}

// ─── Admin-pass file handling ───────────────────────────────────────────────

/**
 * Read a secret (admin password, Fabric password, ...) from a file, refusing
 * if the file is world/group readable.
 *
 * Secret files (default ~/.flair/admin-pass; also used for
 * --fabric-password-file) are short-lived values generated by `openssl
 * rand` — mode 0600 keeps them out of reach of other local users + most
 * backup tooling. A 0644 file silently leaks the secret to anyone with read
 * access to the user's home (multi-user hosts, NFS, time-machine snapshots,
 * etc.).
 *
 * Throws with an actionable error if the file isn't owner-only, otherwise
 * returns the trimmed file content (values generated by `openssl rand
 * -base64` conventionally end in a newline). `flagName` is only used to
 * personalize the error text (e.g. "--admin-pass-file" vs
 * "--fabric-password-file") — the check itself is identical either way.
 */
export function readSecretFileSecure(path: string, flagName: string): string {
  if (!existsSync(path)) {
    throw new Error(`${flagName} path does not exist: ${path}`);
  }
  const st = statSync(path);
  if (st.mode & 0o077) {
    const modeOctal = (st.mode & 0o777).toString(8).padStart(3, "0");
    throw new Error(
      `Refusing to read ${flagName} at ${path}: permissions ${modeOctal} are too open. ` +
        `Run \`chmod 600 ${path}\` to restrict to owner-only.`
    );
  }
  const content = readFileSync(path, "utf-8").replace(/\s+$/, "");
  if (!content) {
    throw new Error(`${flagName}: file is empty or contains only whitespace: ${path}`);
  }
  return content;
}

/** `readSecretFileSecure` specialized for --admin-pass-file (see that function for the shared check). */
export function readAdminPassFileSecure(path: string): string {
  return readSecretFileSecure(path, "--admin-pass-file");
}

/** Thrown by `resolveAdminPassFromSources` when two credential sources are given at once. */
export class AdminPassSourceError extends Error {}

export class AdminPassEmptyError extends Error {
  override name = "AdminPassEmptyError";
}

/**
 * Resolve an admin password from the credential sources a command exposes, in
 * the precedence its usage text states: an explicit option — `--admin-pass-file`
 * or `--admin-pass` (the form the help warns against) — over the ambient
 * `FLAIR_ADMIN_PASS`/`HDB_ADMIN_PASSWORD`. Explicit beats ambient, the same rule
 * `resolveLocalAdminPass` applies to `--admin-pass`, so a value the operator
 * typed is never silently replaced by one the shell happened to carry.
 * Supplying BOTH `--admin-pass-file` and `--admin-pass` is refused: two explicit
 * sources at once is ambiguous, and one of them is the discouraged argv form. The file is read through `readAdminPassFileSecure` — the same
 * reader `flair backup` uses — so a group- or world-readable file is refused
 * with a message naming the path and its mode.
 *
 * Returns "" when no source is set, so the caller owns its own "credential
 * required" message.
 */
export function resolveAdminPassFromSources(input: {
  adminPassFile?: string;
  adminPass?: string;
  envPass?: string;
}): string {
  const { adminPassFile, adminPass, envPass } = input;
  if (adminPassFile !== undefined && adminPass !== undefined) {
    throw new AdminPassSourceError(
      "--admin-pass and --admin-pass-file cannot be combined; pass exactly one. " +
        "Prefer --admin-pass-file: it keeps the password out of shell history and the process list.",
    );
  }
  if (adminPassFile !== undefined) {
    if (adminPassFile === "") throw new AdminPassEmptyError("--admin-pass-file must not be empty");
    return readAdminPassFileSecure(adminPassFile);
  }
  if (adminPass !== undefined) {
    if (adminPass === "") throw new AdminPassEmptyError("--admin-pass must not be empty");
    return adminPass;
  }
  return envPass ?? "";
}

export function defaultAdminPassPath(): string {
  return join(resolveHome(), ".flair", "admin-pass");
}

// ─── The ONE admin-password option surface (flair#1910) ─────────────────────
//
// Every command that declares the admin-password pair declares the SAME two
// flags with the SAME help, so the file form is recommended identically
// everywhere and the argv form always carries its leak warning. Defined here,
// next to the resolver both forms feed (`resolveAdminPassFromSources`), so the
// two surfaces cannot drift between `federation token`/`pair` (which declared
// these strings locally, flair#1873) and the shared credential-option helper
// every sibling command uses.
export const ADMIN_PASS_FILE_FLAG = "--admin-pass-file <path>";
export const ADMIN_PASS_FILE_HELP =
  "Read the admin password from an owner-only file (group and world permission bits are refused; an owner-only mode such as 0600 or 0400 is accepted), keeping it out of shell history and the process list. " +
  "An explicit option (this or --admin-pass) overrides FLAIR_ADMIN_PASS; combining it with --admin-pass is a usage error.";
export const ADMIN_PASS_FLAG = "--admin-pass <pass>";
export const ADMIN_PASS_HELP =
  "Admin password (legacy: lands in shell history and the process list — prefer --admin-pass-file or FLAIR_ADMIN_PASS)";

/** Commands whose admin-password pair `addAdminPassOptions` wired. A test walks
 *  the registered tree and asserts every command that declares `--admin-pass`
 *  is in it, and every command that declares `--admin-pass-file` except
 *  `rem nightly enable`, which declares that flag itself as path-only. Inherited
 *  leaves are not in this set: `federation sync enable` stores the path in the
 *  unit it installs, and `sync status`/`disable` apply the pair in their own
 *  hooks. */
export const adminPassFileWired = new WeakSet<Command>();

export interface AddAdminPassOptionsConfig {
  adminPassFileHelp?: string;
  /** Report a refusal instead of the default one-line error. Must not return. */
  onAdminPassRefusal?: (err: unknown, actionCommand: Command) => never;
}

/**
 * Declare the admin-password pair on `cmd`: the argv form and the file form
 * together, in that order, and apply it in a preAction hook. For a command that
 * declares the pair, the hook runs after option parsing and before the action
 * body, so a refused file exits before any request the action makes. A
 * subcommand that inherits the pair from `cmd` stores the values on `cmd`; the
 * leaves that apply them (`federation sync status`/`disable`) do so in their
 * own hooks.
 */
export function addAdminPassOptions(
  cmd: Command,
  adminPassHelp: string = ADMIN_PASS_HELP,
  opts: AddAdminPassOptionsConfig = {},
): Command {
  const adminPassFile = new Option(ADMIN_PASS_FILE_FLAG, opts.adminPassFileHelp ?? ADMIN_PASS_FILE_HELP);
  cmd.option(ADMIN_PASS_FLAG, adminPassHelp).addOption(adminPassFile);
  adminPassFileWired.add(cmd);
  cmd.hook("preAction", (_thisCommand, actionCommand) => {
    // A subcommand that inherits the pair (`federation sync status`) stores the
    // values on this command, not on itself; the leaves that read an inherited
    // pair apply it in their own hook. Reading only the leaf's opts() would ignore
    // the inherited pair, leaving `status` able to send its request with the
    // ambient admin password.
    if (!actionCommand.options.some((o) => o.long === "--admin-pass-file")) return;
    const actionOpts = actionCommand.opts() as {
      adminPass?: string;
      adminPassFile?: string;
      inlineAdminPass?: string;
    };
    // Recorded before the file is applied: the warning keys on whether
    // --admin-pass itself was given, not on the value that ends up in the slot.
    actionOpts.inlineAdminPass =
      actionCommand.getOptionValueSource("adminPass") === "cli" ? actionOpts.adminPass : undefined;
    applyAdminPassFile(
      actionOpts,
      opts.onAdminPassRefusal
        ? (err) => opts.onAdminPassRefusal!(err, actionCommand)
        : undefined,
    );
  });
  return cmd;
}

/**
 * Copy a nonempty explicit password into `opts.adminPass`; callers own environment fallback.
 * Refuse combined options and missing, empty or group-/world-accessible files.
 * Group/world permission refusals name the path and mode; missing and empty file errors name only the path.
 */
export function applyAdminPassFile(
  opts: { adminPass?: string; adminPassFile?: string },
  onRefusal?: (err: unknown) => never,
): void {
  try {
    const pass = resolveAdminPassFromSources({
      adminPassFile: opts.adminPassFile,
      adminPass: opts.adminPass,
    });
    if (pass) {
      opts.adminPass = pass;
      operatorAdminPasses.set(pass, opts.adminPassFile !== undefined ? "--admin-pass-file" : "--admin-pass");
    }
  } catch (err: any) {
    if (onRefusal) onRefusal(err);
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

// The values this command's --admin-pass / --admin-pass-file gave, and which
// flag gave each (flair#3232). adminPassSource names a password after its flag,
// or after Fabric provisioning when recordProvisionedAdminPass recorded it; the
// credential guard's intent rule counts both as operator-supplied.
const operatorAdminPasses = new Map<string, "--admin-pass" | "--admin-pass-file">();

/** Test hook: forget the admin passwords this process's flags and Fabric provisioning gave. */
export function resetOperatorAdminPasses(): void {
  operatorAdminPasses.clear();
  provisionedAdminPasses.clear();
}

/** The admin username Harper's bootstrap creates and every Basic-auth path
 * historically hardcoded. Kept as the default; overridable per call via
 * `resolveAdminUser` (flair#1345). */
export const DEFAULT_ADMIN_USER = "admin";

/**
 * Resolve the admin USERNAME for Basic auth against a Flair/Harper instance
 * (flair#1345).
 *
 * Precedence: explicit value (an `--admin-user` flag) → `FLAIR_ADMIN_USER`
 * env → `"admin"`. Always returns a usable name — unlike the password there
 * is no "missing" state, because `admin` is the correct answer for every
 * instance `flair init` ever bootstrapped.
 *
 * Why it exists: with `authorizeLocal: false` (the #604/#610 hardening) the
 * CLI must send real Basic admin auth, and on an instance whose superuser is
 * not named `admin` there was no way to say so — `--admin-pass` existed,
 * the username didn't. A wrong username and a wrong password produce the
 * SAME 401 "Login failed" from Harper, so this also feeds the 401 hint text
 * (see opsAuth401Hint in src/cli.ts).
 *
 * Unlike the admin PASSWORD (see resolveLocalAdminPass's remote-target
 * guard), the env leg is honored for remote targets too: a username is not a
 * secret — sending the wrong one to a third-party host leaks nothing and
 * fails closed with a 401.
 */
export function resolveAdminUser(explicit?: string): string {
  return explicit || process.env.FLAIR_ADMIN_USER || DEFAULT_ADMIN_USER;
}

/**
 * Return the administrator password from ambient environment variables, or
 * undefined when neither is set or both are empty.
 *
 * Checks FLAIR_ADMIN_PASS first, falling back to HDB_ADMIN_PASSWORD if
 * FLAIR_ADMIN_PASS is unset or empty ("") (#3093).
 */
export function envAdminPass(): string | undefined {
  return process.env.FLAIR_ADMIN_PASS || process.env.HDB_ADMIN_PASSWORD || undefined;
}

/**
 * Resolve an admin password for LOCAL-only CLI convenience (`agent add`,
 * `principal add`) without requiring `--admin-pass` on every call (#590).
 * Also reused by `authedRequest`'s tier 4 (local-target file fallback,
 * flair#634) — called there as `resolveLocalAdminPass(undefined,
 * !isLocal)`, so only its file leg ever fires (the env leg is already
 * handled by tier 2 first).
 *
 * Resolution order: explicit value (the `--admin-pass` flag) → `FLAIR_ADMIN_PASS`
 * env → the secure `~/.flair/admin-pass` file `flair init` already writes with
 * mode 0600 (read via `readAdminPassFileSecure`, which enforces that mode).
 *
 * When `isRemoteTarget` is true, ONLY the explicit value is honored — the env
 * and file legs are skipped entirely. This is the security-critical guard: a
 * `--target`/`--ops-target` deploy must never silently reuse THIS machine's
 * local admin secret against someone else's Harper instance. Remote callers
 * keep requiring an explicit `--admin-pass`.
 *
 * ── Both legs, not just the file (flair#1085) ────────────────────────────────
 * An operator reported this as a bug: `--help` and the error both promised
 * `FLAIR_ADMIN_PASS` would work, and for a remote target it silently did not.
 * The promise was wrong, not the guard — but the codebase disagreed with itself,
 * which is why it read as a defect. One call site's comment described the goal as
 * blocking only the *file* fallback, this doc described blocking both, and the
 * user-facing strings described neither.
 *
 * The env leg is skipped **deliberately**, and the reasoning is worth keeping:
 * an exported `FLAIR_ADMIN_PASS` is not evidence of intent toward THIS target. It
 * persists across a shell session, so an operator who set it for their local
 * instance and later types `--instance https://someone-elses-host` would send a
 * local admin credential to a third party — silently, and with no way to notice.
 * "The operator exported it" and "the operator meant it for this host" are
 * different claims, and only the explicit flag asserts the second.
 *
 * If that trade is ever revisited, revisit it here rather than at a call site:
 * the guard is one line and the reasoning is not obvious from it.
 *
 * Throws (via readAdminPassFileSecure) if the file exists but has unsafe
 * permissions, so a misconfigured file surfaces as an actionable chmod error
 * instead of a generic "admin pass required" message.
 */
export function resolveLocalAdminPass(
  explicit: string | undefined,
  isRemoteTarget = false,
  adminPassPath: string = defaultAdminPassPath(),
): string | undefined {
  if (explicit) return explicit;
  if (isRemoteTarget) return undefined;
  if (process.env.FLAIR_ADMIN_PASS) return process.env.FLAIR_ADMIN_PASS;
  if (!existsSync(adminPassPath)) return undefined;
  return readAdminPassFileSecure(adminPassPath);
}

// ─── Ed25519 agent-key signing ──────────────────────────────────────────────

/** Find the agent's private key file from standard locations. */
export function resolveKeyPath(agentId: string): string | null {
  for (const location of agentKeyLocations()) {
    const path = keyPathIn(location, agentId);
    if (existsSync(path)) return path;
  }
  return null;
}

/**
 * Load a signing key from disk: read the file, decode it (raw 32-byte seed,
 * base64 seed, full PKCS8 DER or PEM), and require an Ed25519 key. A throw here
 * is a failure of THIS key file; nothing has been sent for it.
 */
function loadEd25519SigningKey(keyPath: string): ReturnType<typeof createPrivateKey> {
  const raw = readFileSync(keyPath);
  const pkcs8Header = Buffer.from("302e020100300506032b657004220420", "hex");
  let privKey: ReturnType<typeof createPrivateKey>;
  if (raw.length === 32) {
    // Raw 32-byte seed
    privKey = createPrivateKey({ key: Buffer.concat([pkcs8Header, raw]), format: "der", type: "pkcs8" });
  } else {
    // Try as base64-encoded PKCS8 DER (standard Flair key format)
    const decoded = Buffer.from(raw.toString("utf-8").trim(), "base64");
    if (decoded.length === 32) {
      // Base64-encoded raw seed
      privKey = createPrivateKey({ key: Buffer.concat([pkcs8Header, decoded]), format: "der", type: "pkcs8" });
    } else {
      // Full PKCS8 DER or PEM
      try {
        privKey = createPrivateKey({ key: decoded, format: "der", type: "pkcs8" });
      } catch {
        privKey = createPrivateKey(raw);
      }
    }
  }
  if (privKey.asymmetricKeyType !== "ed25519") {
    throw new Error(`signing key ${keyPath} is not an Ed25519 private key`);
  }
  return privKey;
}

/** Build a TPS-Ed25519 auth header from an already-loaded Ed25519 key. */
function buildEd25519AuthFromKey(
  agentId: string,
  method: string,
  path: string,
  privKey: ReturnType<typeof createPrivateKey>,
): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${agentId}:${ts}:${nonce}:${method}:${path}`;
  const sig = nodeCryptoSign(null, Buffer.from(payload), privKey).toString("base64");
  return `TPS-Ed25519 ${agentId}:${ts}:${nonce}:${sig}`;
}

/** Build a TPS-Ed25519 auth header from the key file at `keyPath`. */
export function buildEd25519Auth(agentId: string, method: string, path: string, keyPath: string): string {
  return buildEd25519AuthFromKey(agentId, method, path, loadEd25519SigningKey(keyPath));
}

/** Join a Flair route to an optional base path before signing or sending it. */
export function requestUrl(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  if (base.search || base.hash || /[?#]$/.test(baseUrl)) {
    throw new Error("Flair base URL must not contain a query or fragment");
  }
  const route = new URL(path, base.origin);
  base.pathname = `${base.pathname.replace(/\/+$/, "")}${route.pathname}`;
  base.search = route.search;
  return base;
}

export function requestTarget(url: URL): string {
  return `${url.pathname}${url.search}`;
}

// ─── Key-load failures, told apart from transport failures (flair#1023) ─────
//
// An unparseable key file used to reach callers as a bare Error out of
// authFetch, indistinguishable from `fetch` rejecting. Every caller with a
// single `catch` around "sign, then send" therefore attributed it to the
// network — `flair doctor` reported an operator's undecodable key as
// "instance unreachable", six lines under its own `✓ Harper responding`.
//
// The fix is structural, not a better guess: signing STRICTLY precedes the
// request, so the phase that failed is already known at the point of failure
// and no longer has to be inferred from the error text. authFetch wraps only
// the signing half in KeyLoadError; anything thrown after that is genuinely
// transport. A caller that wants to tell them apart does `instanceof`, and
// one that doesn't keeps working — KeyLoadError is an Error whose `message`
// is strictly more informative than what it replaces.

/**
 * Why a key file could not be turned into a usable signing key.
 *
 * "unknown" is a real, load-bearing member, not a fallback to tidy up later:
 * an unrecognised failure must stay unrecognised so callers report the raw
 * error instead of asserting a cause they haven't established (flair#1023).
 */
export type KeyLoadFailureKind = "not-found" | "unreadable" | "decode" | "unknown";

/**
 * Classify a throw from `buildEd25519Auth`.
 *
 * Keyed on the STRUCTURED `code` property rather than on message text,
 * because the message is not stable across crypto backends. Probed directly
 * on the same 60-byte malformed input:
 *
 *   Node (OpenSSL)   ERR_OSSL_UNSUPPORTED       error:1E08010C:DECODER routines::unsupported
 *                    ERR_OSSL_ASN1_WRONG_TAG    error:068000A8:asn1 encoding routines::wrong tag
 *   Bun (BoringSSL)  ERR_OSSL_NO_START_LINE     error:0900006e:PEM routines:...:NO_START_LINE
 *                    ERR_OSSL_WRONG_TAG         error:0c0000be:ASN.1 encoding routines:...:WRONG_TAG
 *
 * The first line is the error in flair#1023, and matching it alone would have
 * left the tests (bun) and the shipped CLI (node) classifying differently.
 * So the rule is the `ERR_OSSL_` family as a whole — sound here because
 * buildEd25519Auth does no I/O beyond reading the file: any crypto-backend
 * error it raises is about the key, never about the instance. Message text is
 * a secondary signal only, for a backend that reports no code we recognise.
 */
export function classifyKeyLoadFailure(err: unknown): KeyLoadFailureKind {
  const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "";
  if (code === "ENOENT") return "not-found";
  if (code === "EACCES" || code === "EPERM" || code === "EISDIR") return "unreadable";
  if (code.startsWith("ERR_OSSL")) return "decode";
  const message = err instanceof Error ? err.message : String(err ?? "");
  // `asn\.?1` because the two backends punctuate it differently:
  // "asn1 encoding routines" (OpenSSL) vs "ASN.1 encoding routines" (BoringSSL).
  if (/DECODER routines|asn\.?1 encoding routines|PEM routines/i.test(message)) return "decode";
  return "unknown";
}

/** A signing key could not be loaded — distinct from the instance being down. */
export class KeyLoadError extends Error {
  /** The file we tried to read. Known at the point of failure; used to be discarded. */
  readonly keyPath: string;
  readonly kind: KeyLoadFailureKind;
  /** The underlying error's message, preserved verbatim for the operator. */
  readonly underlying: string;

  constructor(keyPath: string, kind: KeyLoadFailureKind, underlying: string) {
    super(describeKeyLoadFailure(keyPath, kind, underlying));
    this.name = "KeyLoadError";
    this.keyPath = keyPath;
    this.kind = kind;
    this.underlying = underlying;
  }

  static from(keyPath: string, err: unknown): KeyLoadError {
    const underlying = err instanceof Error ? err.message : String(err ?? "");
    return new KeyLoadError(keyPath, classifyKeyLoadFailure(err), underlying);
  }
}

/**
 * One line an operator can act on: what we were doing, which file, and — only
 * when it has actually been established — why. The "unknown" arm deliberately
 * states no cause and shows the raw error instead (flair#1023 requirement 1).
 */
export function describeKeyLoadFailure(keyPath: string, kind: KeyLoadFailureKind, underlying: string): string {
  switch (kind) {
    case "not-found":
      return `signing key ${keyPath} does not exist`;
    case "unreadable":
      return `signing key ${keyPath} could not be read (${underlying})`;
    case "decode":
      return `signing key ${keyPath} could not be parsed as an Ed25519 private key (${underlying})`;
    case "unknown":
      // No cause is asserted — we genuinely do not know one.
      return `signing key ${keyPath} could not be loaded: ${underlying}`;
  }
}

/**
 * Authenticated fetch against Flair using Ed25519.
 *
 * Throws {@link KeyLoadError} if the key could not be loaded — a failure that
 * provably happened BEFORE any byte hit the network, so no caller need guess
 * whether the instance is reachable. A URL that cannot be built is refused
 * before signing or sending. `fetch` can fail before transport (for example,
 * request construction can reject an invalid header) or during transport;
 * failures are not classified here.
 */
export async function authFetch(
  baseUrl: string,
  agentId: string,
  keyPath: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return (await authFetchWithSentCredentials(baseUrl, agentId, keyPath, method, path, body)).res;
}

/**
 * `authFetch`'s request, with the credentials it sent: a caller that renders a
 * non-ok response needs them to redact a body that echoes the Authorization
 * header (flair#2889). `sent` is `credentialsInHeader`'s reading of the header
 * this request sent.
 */
export async function authFetchWithSentCredentials(
  baseUrl: string,
  agentId: string,
  keyPath: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ res: Response; sent: SentCredentials }> {
  const url = requestUrl(baseUrl, path);
  let auth: string;
  try {
    auth = buildEd25519Auth(agentId, method, requestTarget(url), keyPath);
  } catch (err: unknown) {
    throw KeyLoadError.from(keyPath, err);
  }
  const headers: Record<string, string> = { Authorization: auth };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url.href, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { res, sent: credentialsInHeader(auth) };
}

/**
 * Whether `base` names a loopback host as the credential guard reads one:
 * 127.0.0.0/8, `[::1]` or `localhost` (`isLoopbackHostname`). `isLocalBase`
 * below does not match the bracketed `[::1]` that URL parsing returns.
 */
export function isLoopbackBase(base: string): boolean {
  try {
    return isLoopbackHostname(new URL(base).hostname);
  } catch {
    return false;
  }
}

export function isLocalBase(base: string): boolean {
  try {
    const url = new URL(base);
    return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
  } catch {
    return !base;
  }
}

// ─── HTTP + response handling ───────────────────────────────────────────────

/**
 * The signing context of a `signedOnly` request (flair#2749), for its
 * no-credentials 403 hint: the agent id the request names, if any, and the
 * directory the tier-5 floor reads keys from.
 */
export interface SignedOnlyHintContext {
  agentId?: string;
  keysDir: string;
}

function noCredentialsHint(isLocal: boolean, signedOnly: SignedOnlyHintContext | undefined): string {
  if (signedOnly) {
    // No admin password leaves a signedOnly request, so only an agent key helps.
    const keyPath = signedOnly.agentId ? agentKeyPath(defaultKeysDir(), signedOnly.agentId) : null;
    const remedy = keyPath
      ? `Provide the key of agent '${signedOnly.agentId}' at ${keyPath} ` +
        `(or set FLAIR_KEY_DIR to a directory containing ${basename(keyPath)}).`
      : `Provide the key of an agent registered on the target instance at ${join(signedOnly.keysDir, "<agent-id>.key")}.`;
    return `This request can send only an Ed25519 agent signature; the admin password is not sent on this path. ${remedy}`;
  }
  return isLocal
    ? "Set FLAIR_ADMIN_PASS, or run `flair init` to provision ~/.flair/admin-pass or an agent key."
    : "Set FLAIR_ADMIN_PASS (remote targets have no local admin-pass fallback).";
}

/**
 * Perform the actual Flair REST call with an already-resolved Authorization
 * header (or none) and classify the response. Shared by the primary
 * (tiers 1-4) attempt and each tier-5 floor attempt below, so both paths
 * agree on 204/empty-body handling, JSON parsing, and the no-credentials
 * 403 hint text.
 */
export async function sendJsonRequest(
  url: URL,
  method: string,
  body: unknown,
  authHeader: string | undefined,
  isLocal: boolean,
  transport: {
    refuseRedirects?: boolean;
    signedOnly?: SignedOnlyHintContext;
    deadlineMs?: number;
    deadlineSource?: RequestDeadlineSource;
    /** Withhold the response body from the FLAIR_DEBUG HTTP-error line. */
    withholdResponseBodyDebug?: boolean;
    /**
     * Treat a 2xx whose body is not JSON as a success instead of throwing.
     * For a caller that has its own confirmation step (prune's DELETE, which
     * reads the row back): the server may have acted before the client parsed
     * the body, so a parse failure must not become a definite failure.
     */
    tolerateUnparsedSuccessBody?: boolean;
    /** The fetch to send with. For Basic and Bearer credentials authedRequest supplies the credential guard. Default: sendFetch. */
    fetchImpl?: (input: string, init: SendInit) => Promise<Response>;
    /** Called with the response body's text once it is read (success or failure), before it is parsed. */
    onBodyText?: (text: string) => void;
  } = {},
): Promise<any> {
  // The deadline covers the request AND the response body read: a server that
  // sends headers and then stalls the body is bounded too. Resolved before the
  // request, so an invalid FLAIR_REQUEST_TIMEOUT_MS sends nothing for a request
  // that resolves that variable (one with no explicit deadline).
  const deadlineSource: RequestDeadlineSource =
    transport.deadlineSource ?? (transport.deadlineMs === undefined ? "env" : "explicit");
  const deadlineMs = resolveRequestDeadlineMs(transport.deadlineMs);
  const long = deadlineMs > FETCH_WAIT_LIMIT_MS;
  const readOnly = method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD";
  // Serialize before the transport call: a body that cannot be serialized was
  // never sent, so it is a serialization failure, not a delivery failure.
  // Every supplied body is checked (a falsy one such as 0n can still fail to
  // serialize); a falsy body that does serialize is still omitted, as before.
  let serializedBody: string | undefined;
  if (body !== undefined) {
    try {
      const serialized = JSON.stringify(body);
      if (serialized === undefined) throw new Error("JSON.stringify returned undefined");
      if (body) serializedBody = serialized;
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`${method} ${url.pathname} was not sent: the request body could not be serialized to JSON (${reason}).`);
    }
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, deadlineMs);
  let res: Response | undefined;
  let fetchRejected = false;
  let bodyReadFailed = false;
  const readBody = async (): Promise<string> => {
    let text: string;
    try {
      text = await res!.text();
    } catch (err: unknown) {
      bodyReadFailed = true;
      throw err;
    }
    transport.onBodyText?.(text);
    return text;
  };
  try {
    try {
      res = await (transport.fetchImpl ?? sendFetch)(url.href, {
        long,
        method,
        headers: {
          "content-type": "application/json",
          ...(authHeader ? { authorization: authHeader } : {}),
        },
        body: serializedBody,
        signal: controller.signal,
        // "manual" hands back the 3xx itself, so the refusal can name its status;
        // the location it names is never requested.
        ...(transport.refuseRedirects ? { redirect: "manual" as const } : {}),
      });
    } catch (err: unknown) {
      fetchRejected = true;
      throw err;
    }
    if ((transport.refuseRedirects || long) && res.status >= 300 && res.status < 400) {
      throw new ApiHttpError(res.status, `HTTP ${res.status}: the instance answered with a redirect, which this request does not follow`);
    }
    // 403 with no credentials sent at all is the flair#634 case: a gated
    // resource rejected a credential-less call. Name the fix instead of
    // surfacing the raw "forbidden" body — never a stack trace. Classified
    // before the empty-body shortcut below, so a zero-length 403 gets the same
    // hint and noCredentials as one with a body (flair#2749).
    if (res.status === 403 && !authHeader) {
      await readBody();
      const hint = noCredentialsHint(isLocal, transport.signedOnly);
      throw new ApiHttpError(403, `HTTP 403: no credentials sent. ${hint}`, /* noCredentials */ true);
    }
    // Handle 204 No Content (e.g., PUT upsert returns empty body)
    if (res.status === 204 || res.headers.get("content-length") === "0") {
      if (!res.ok) throw ApiHttpError.fromResponse(res.status, "");
      return { ok: true };
    }
    const text = await readBody();
    if (!res.ok) {
      // The FLAIR_DEBUG line's path and body, the message's reason and `body`
      // are redacted with the credential values credentialsInHeader reads from
      // this request's Authorization header, within the scope on ApiHttpError,
      // and the server's text is withheld when it sets `withhold`; classifiers
      // read the unredacted text through apiErrorRawBody.
      const sent = credentialsInHeader(authHeader);
      emitHttpErrorBodyDebug(
        method,
        url.pathname,
        res.status,
        text,
        sent.values,
        sent.withhold || transport.withholdResponseBodyDebug === true,
      );
      throw ApiHttpError.fromResponse(res.status, text, sent.values, sent.withhold);
    }
    if (!text) return { ok: true };
    try {
      return JSON.parse(text);
    } catch (err) {
      if (transport.tolerateUnparsedSuccessBody) return { ok: true };
      throw err;
    }
  } catch (err: unknown) {
    // A guard refusal is thrown before the request is sent: never an unknown outcome.
    if (err instanceof InstanceGuardRefusal) throw err;
    // A fired deadline is reported by the deadline, not by the abort error
    // fetch raised: a non-GET/HEAD request may have committed, so it is an
    // unknown outcome, and a GET or HEAD is a plain timeout.
    if (timedOut) {
      const status = res?.status;
      if (readOnly) throw new ApiRequestTimeout(method, url.pathname, deadlineMs, status, deadlineSource);
      throw new ApiRequestOutcomeUnknown(method, url.pathname, deadlineMs, status, deadlineSource);
    }
    // A connect-phase code identifies failure of the current connection attempt;
    // it proves unsent delivery only if no earlier redirect was followed.
    if (fetchRejected && !readOnly && !isConnectPhaseFailure(err)) {
      throw ApiRequestOutcomeUnknown.fromTransportFailure(method, url.pathname, url.origin, err);
    }
    // The status line arrived but the body could not be read. A write's 2xx
    // response leaves the outcome unknown, and the message names the status
    // received; a non-2xx status is reported by that status.
    if (bodyReadFailed && res !== undefined && !readOnly) {
      if (res.ok) throw ApiRequestOutcomeUnknown.fromTransportFailure(method, url.pathname, url.origin, err, res.status);
      throw ApiHttpError.fromResponse(res.status, "");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The 401 error codes the Ed25519 authentication middleware in
 * resources/auth-middleware.ts returns when it refuses the credential: an
 * unparseable header, a timestamp outside the replay window, an unknown agent,
 * a deactivated principal, or a signature that does not verify. The
 * middleware's catch around signature verification also covers key import
 * errors.
 * A 401 carrying one of these codes moves the tier-5 floor to the next key.
 * `nonce_replay_detected` is an answer about the REQUEST (a reused nonce) and
 * `replay_store_unavailable` is a server-side failure; neither is a credential
 * rejection, so both are final.
 */
export const CREDENTIAL_REJECTION_CODES: ReadonlySet<string> = new Set([
  "invalid_authorization_header",
  "timestamp_out_of_window",
  "unknown_agent",
  "principal_deactivated",
  "invalid_signature",
  "signature_verification_failed",
]);

/** True when the server answered 401 with one of its Ed25519 credential-rejection codes. */
export function isEd25519CredentialRejection(err: unknown): boolean {
  if (!(err instanceof ApiHttpError) || err.status !== 401) return false;
  const raw = apiErrorRawBody(err);
  if (raw === undefined) return false;
  try {
    const parsed = JSON.parse(raw);
    const code = parsed && typeof parsed === "object" ? (parsed as { error?: unknown }).error : undefined;
    return typeof code === "string" && CREDENTIAL_REJECTION_CODES.has(code);
  } catch {
    return false;
  }
}

/**
 * Tier 5, the floor (flair#747, generalizing flair#742's `verifyAuthedGet`
 * GET-only fallback to any method/body): tries candidate key files in
 * `keysDir` in sorted (deterministic) filename order until one authenticates
 * or an answer is final. Returns `undefined` when there are no candidate key
 * files, or when no candidate authenticated: every attempt was skipped for a
 * key file that cannot be read or decoded as an Ed25519 key, credential-rejected,
 * or a connect failure; a final answer throws. That lets the caller rethrow its
 * ORIGINAL no-credentials error rather than a floor-specific one.
 *
 * Every request the floor sends refuses redirects (flair#2955), whatever the
 * caller asked for: the location a 3xx names receives no request, and the 3xx
 * is thrown as itself — a final answer, never a reason to try another key.
 *
 * The floor moves to the next key ONLY when the server refused the Ed25519
 * credential itself (the 401 codes in `CREDENTIAL_REJECTION_CODES`), when an
 * attempt that does not follow redirects fails in the connect phase (the
 * existing network-blip case), or when that candidate's key file cannot be read
 * or decoded as an Ed25519 key (nothing was sent for it). Failures after a key
 * is loaded (nonce, signing) are final. Every other response is final too: a
 * failed HTTP response whose body was read is thrown as itself with its status
 * and any error code its body names, and a refused redirect is thrown as itself
 * with its status before any body is read. When
 * every candidate is refused as a credential, the floor returns `undefined`, so
 * the caller rethrows its original no-credentials hint, which carries the
 * operator's remedy.
 */
export async function tryAgentKeyFloor(
  url: URL,
  method: string,
  body: unknown,
  keysDir: string,
  transport: {
    deadlineMs?: number;
    deadlineSource?: RequestDeadlineSource;
    tolerateUnparsedSuccessBody?: boolean;
    onBodyText?: (text: string) => void;
    /** Filled in as the floor goes: how many signed requests it sent, and the connect-phase failures among them. */
    attempts?: FloorAttempts;
    /** Called with the agent and key file whose signed request got a 2xx answer. */
    onSigner?: (signer: AgentSigner) => void;
  } = {},
): Promise<any> {
  let keyFiles: string[] = [];
  try {
    keyFiles = readdirSync(keysDir).filter((f) => f.endsWith(".key")).sort();
  } catch {
    // No keys dir at all — nothing to fall back to.
  }
  const isLocal = isLoopbackBase(url.origin);
  // The signed target is identical for every candidate, so build it once,
  // before any key is loaded. A failure here is about the request itself, not
  // about any one candidate, so it is final.
  const target = requestTarget(url);
  const { attempts: _attempts, onSigner: _onSigner, ...sendTransport } = transport;
  for (const kf of keyFiles) {
    const agentId = kf.replace(/\.key$/, "");
    const keyPath = join(keysDir, kf);
    let privKey: ReturnType<typeof createPrivateKey>;
    try {
      privKey = loadEd25519SigningKey(keyPath);
    } catch {
      // This candidate's key file could not be loaded as an Ed25519 key.
      // Nothing was sent for it, and every other candidate is exactly as
      // usable as it was before this file was read, so skip this one.
      continue;
    }
    // The key loaded: a failure from here (nonce, signing) is not about this
    // key file and is thrown as itself, with no later key sent.
    const authHeader = buildEd25519AuthFromKey(agentId, method, target, privKey);
    if (transport.attempts) transport.attempts.sent++;
    try {
      const answer = await sendJsonRequest(url, method, body, authHeader, isLocal, { ...sendTransport, refuseRedirects: true });
      transport.onSigner?.({ agentId, keyPath });
      return answer;
    } catch (err: unknown) {
      // A write whose outcome is unknown stops the floor. Trying the next key
      // would send the same write again — a blind replay of a request that may
      // have committed.
      if (err instanceof ApiRequestOutcomeUnknown) throw err;
      // The server rejected THIS credential (unregistered agent, bad
      // signature, expired timestamp, deactivated principal): another key may
      // authenticate.
      if (isEd25519CredentialRejection(err)) continue;
      // A connect-phase failure on an attempt that refuses redirects is the
      // existing network-blip case: another key may connect.
      if (isConnectPhaseFailure(err)) {
        transport.attempts?.connectFailures.push(err);
        continue;
      }
      // A server answer is final — resending it as a different agent would hide
      // what the server said. Local request failures are rethrown as they are.
      throw err;
    }
  }
  // No key authenticated. Returning `undefined` lets the caller rethrow its
  // original no-credentials hint, which carries the operator's remedy.
  return undefined;
}

/** What `tryAgentKeyFloor`'s attempts ended in, for a caller that must tell "nothing connected" from "no key authenticated". */
export interface FloorAttempts {
  sent: number;
  connectFailures: unknown[];
}

// ─── Named identity vs ambient credential: never a silent substitution ───────
//
// flair#1500's core fix (tier 1.5, below) makes a *flag-pinned* `--agent X`
// sign as X before any ambient admin credential, and hard-errors when X has no
// key. That covers the explicit-flag case completely. Two substitutions in the
// same class stayed silent after #1504:
//
//   • an ENV-pinned identity (`FLAIR_AGENT_ID`) is still outranked by an
//     ambient/explicit admin credential — the reviewer-blessed precedence
//     (#1504 kept it "as today"), but nothing told the operator their named
//     identity was ignored;
//   • an explicit `--admin-pass` alongside a flag-pinned `--agent X` is a
//     genuine two-explicit-flags conflict (#1506) that resolved to admin
//     silently.
//
// Precedence is a deliberate, reviewed design decision (#1504 whitelist;
// #1507 item 5 explicitly leaves "should ambient admin outrank an env-pinned
// agent?" to the maintainer). This module therefore does NOT flip it. It
// removes the *silence*: whenever a caller named an identity and a different,
// usually more-privileged, credential is what actually signs, the resolver
// says so on stderr — naming the identity, the winning credential, and how to
// get the behaviour the caller asked for. A named identity is never quietly
// upgraded to admin, and a conflict is never quiet either.
//
// A hard error is deliberately NOT used for `--admin-pass` + `--agent`: that
// pair is the documented "admin acts on behalf of a named row owner" path
// (the keyed `flair soul set --agent X --admin-pass …` onboarding flow relies
// on it), and the first `--agent`-only precedence already fails closed when no
// key exists.

/** Which tier actually supplied the Authorization header for a request. */
export type ResolvedCredentialSource =
  | "explicit-admin"
  | "explicit-key"
  | "flag-agent"
  | "env-token"
  | "env-admin"
  | "pinned-agent"
  | "local-admin-file";

/** Inputs to {@link describeIdentityOverride} — all pure, no process state. */
export interface IdentityOverrideInput {
  /** The identity the caller named (`--agent` flag or `FLAIR_AGENT_ID` env). */
  agentId: string;
  /** How it was named: `flag` (`--agent`) or `env` (`FLAIR_AGENT_ID`). */
  namedSource: "flag" | "env";
  /** Which credential actually signed the request. */
  credentialSource: ResolvedCredentialSource;
  /** The env var that supplied the ambient admin password, when that signed. */
  adminPassEnvVar?: string;
}

/**
 * One actionable line for a named identity that was not the signer, or `null`
 * when the named identity itself signed (the normal, expected case). Pure and
 * exported so the matrix is unit-testable without spawning the CLI.
 */
export function describeIdentityOverride(input: IdentityOverrideInput): string | null {
  const { agentId, namedSource, credentialSource, adminPassEnvVar } = input;
  const named = namedSource === "flag" ? `--agent '${agentId}'` : `FLAIR_AGENT_ID='${agentId}'`;
  switch (credentialSource) {
    case "flag-agent":
    case "pinned-agent":
    case "explicit-key":
      // The named identity signed — nothing was overridden.
      return null;
    case "explicit-admin":
      return `Warning: ${named} names an identity, but --admin-pass was also given; signing as admin. Drop --admin-pass to sign as '${agentId}'.`;
    case "env-token":
      return `Warning: ${named} names an identity, but FLAIR_TOKEN is set; signing with that bearer token instead. Unset FLAIR_TOKEN to sign as '${agentId}'.`;
    case "env-admin":
      return `Warning: ${named} names an identity, but an ambient admin password (${adminPassEnvVar ?? "FLAIR_ADMIN_PASS"}) is set; signing as admin. Unset it to sign as '${agentId}'.`;
    case "local-admin-file":
      return `Warning: ${named} names an identity, but no key was found for it and the local ~/.flair/admin-pass file is present; signing as admin. Add a key for '${agentId}' to sign as it.`;
  }
}

// De-duplicate in one process (a command may issue several requests) so an
// operator sees the notice once, not once per call. Tests reset it explicitly.
const emittedIdentityOverrides = new Set<string>();

/** Write an override notice to stderr once per process. Injectable for tests. */
export function emitIdentityOverrideNotice(
  message: string,
  write: (s: string) => void = (s) => { process.stderr.write(s); },
): void {
  if (emittedIdentityOverrides.has(message)) return;
  emittedIdentityOverrides.add(message);
  write(message + "\n");
}

/** Test hook: forget notices already emitted in this process. */
export function resetIdentityOverrideNotices(): void {
  emittedIdentityOverrides.clear();
}

// ─── The unified resolver ───────────────────────────────────────────────────

export interface AuthedRequestOptions {
  /** Base URL of the Flair instance (e.g. http://127.0.0.1:19926). */
  baseUrl: string;
  /** Pre-computed isLocal; derived from baseUrl via isLocalBase when omitted. */
  isLocal?: boolean;
  /** Tier 1 — an already-resolved explicit admin credential (e.g. a
   *  --admin-pass flag the caller checked before its own env fallback). */
  explicitAdminPass?: string;
  /** Tier 1 — an explicit key file path (e.g. --key). Requires `agentId`;
   *  wins over env and the standard resolveKeyPath(agentId) lookup. */
  explicitKeyPath?: string;
  /** An agentId already pinned for this call — an --agent flag,
   *  FLAIR_AGENT_ID env, or an id the caller extracted from its own
   *  request body/query string. Used by both the explicit-key tier (the
   *  identity `explicitKeyPath` signs for) and tier 3's standard
   *  resolveKeyPath(agentId) lookup. */
  agentId?: string;
  /** Which tier resolved `agentId` — "flag" (--agent), "env" (FLAIR_AGENT_ID),
   *  "config", or "none". Only "flag" triggers the flag-pinned step
   *  (flair#1500): a flag-pinned agent signs as itself BEFORE env admin, and a
   *  flag-pinned agent with no key on disk is a hard error. */
  agentIdSource?: SigningIdentitySource;
  /** Directory scanned for tier 5, the floor. Default ~/.flair/keys. */
  keysDir?: string;
  /** Admin USERNAME for the Basic-auth tiers (1, 2 and 4) — an already-
   *  resolved `--admin-user` flag. Falls back to FLAIR_ADMIN_USER env, then
   *  `"admin"`, via resolveAdminUser (flair#1345). */
  adminUser?: string;
  /**
   * Send no shared secret (flair#2526): no Basic and no Bearer header, from any
   * source (an explicit admin pass is refused; FLAIR_TOKEN, FLAIR_ADMIN_PASS,
   * HDB_ADMIN_PASSWORD and ~/.flair/admin-pass are skipped). Only an Ed25519
   * agent signature, or nothing, goes out. For a target whose instance is not
   * proven, such as `flair doctor`'s listener-only fallback.
   */
  signedOnly?: boolean;
  /**
   * Refuse a redirect instead of following it (flair#2708): the location a 3xx
   * names receives no request, and that attempt throws `ApiHttpError` with its
   * status. With this option unset, short, unguarded primary requests use
   * fetch's default redirect behaviour. A request above FETCH_WAIT_LIMIT_MS
   * never follows one (long-request.ts). The tier-5 agent-key floor always
   * refuses redirects (flair#2955), whatever this option says.
   */
  refuseRedirects?: boolean;
  /**
   * Whole-request deadline in milliseconds, overriding
   * FLAIR_REQUEST_TIMEOUT_MS and the default. A caller whose request can
   * legitimately run longer than the default passes its own value here, with a
   * comment saying why. It is validated and returned before
   * FLAIR_REQUEST_TIMEOUT_MS is read, so an invalid shared value does not
   * refuse a request that passes this.
   */
  deadlineMs?: number;
  /**
   * Where `deadlineMs` came from, when it is not the value `env` names. A REM
   * work route passes `rem` so its expiry names FLAIR_REM_REQUEST_TIMEOUT_MS,
   * the variable that overrides that route's deadline.
   */
  deadlineSource?: RequestDeadlineSource;
  /**
   * Treat a 2xx whose body is not JSON as a success instead of throwing. Only
   * pass this from a caller that confirms the write independently; the default
   * keeps every other caller's behaviour (an unparseable success body throws).
   */
  tolerateUnparsedSuccessBody?: boolean;
  /**
   * The instance's ops endpoint as the command resolved it (flair#3232). A
   * Basic or Bearer request goes only through the guard for `baseUrl` and this
   * endpoint; without it, such a request is refused and nothing is sent.
   */
  opsUrl?: string;
  /** Called with the agent and key file whose signed request got a 2xx answer, when a refused credential was replaced by a signed request (flair#3232). */
  onSignedFallback?: (signer: AgentSigner) => void;
  /** Called with the agent and key file whose signed request got a 2xx answer, when tier 5 found that key (flair#3667). */
  onFloorSigner?: (signer: AgentSigner) => void;
}

/** The agent and key file of a signed request that got a 2xx answer. */
export interface AgentSigner {
  agentId: string;
  keyPath: string;
}

/** The Authorization scheme of an Ed25519 agent signature (buildEd25519Auth). */
const ED25519_SCHEME = "TPS-Ed25519 ";

/**
 * The shared resolver: given a Flair REST call and whatever credential
 * material the caller already knows about, resolve auth across all 5 tiers
 * (see module header) and perform the request. Throws `ApiHttpError` on
 * any non-2xx response (after the tier-5 floor has also been exhausted).
 */
export async function authedRequest(
  method: string,
  path: string,
  body: unknown,
  opts: AuthedRequestOptions,
): Promise<any> {
  const url = requestUrl(opts.baseUrl, path);
  const signedPath = requestTarget(url);
  const isLocal = opts.isLocal ?? isLoopbackBase(opts.baseUrl);
  const keysDir = opts.keysDir ?? defaultKeysDir();
  // One username for every Basic tier: flag > FLAIR_ADMIN_USER env > "admin"
  // (flair#1345 — these three sites used to hardcode the literal `admin`).
  const adminUser = resolveAdminUser(opts.adminUser);
  let authHeader: string | undefined;
  // Which tier supplied authHeader — drives the never-silent override notice
  // below (see describeIdentityOverride).
  let credSource: ResolvedCredentialSource | undefined;

  if (opts.signedOnly && opts.explicitAdminPass) {
    throw new Error(
      "refusing to send an admin password to a target that may receive only an Ed25519 signature or no Authorization header " +
        "(its instance is not proven); pass --agent <a registered agent id> instead",
    );
  }

  // Tier 1: explicit — caller-resolved flag material always wins.
  if (opts.explicitAdminPass) {
    authHeader = `Basic ${Buffer.from(`${adminUser}:${opts.explicitAdminPass}`).toString("base64")}`;
    credSource = "explicit-admin";
  } else if (opts.explicitKeyPath && opts.agentId) {
    try {
      authHeader = buildEd25519Auth(opts.agentId, method, signedPath, opts.explicitKeyPath);
      credSource = "explicit-key";
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Warning: Ed25519 auth failed for agent '${opts.agentId}': ${message}`);
    }
  }

  // Tier 1.5: flag-pinned agent (flair#1500) — an --agent flag identity signs
  // as THAT agent BEFORE env admin. A flag-pinned agent with no key on disk is
  // a hard error (never a warning, never a silent substitution to env admin or
  // the local admin-pass file): the operator named a specific identity and the
  // CLI must not quietly sign as someone else.
  if (!authHeader && opts.agentIdSource === "flag" && opts.agentId) {
    const keyPath = resolveKeyPath(opts.agentId);
    if (!keyPath) {
      throw new Error(
        `--agent '${opts.agentId}' has no signing key. Expected a key at ` +
        `${agentKeyPath(defaultKeysDir(), opts.agentId)} (or set FLAIR_KEY_DIR ` +
        `to a directory containing it). Refusing to fall back to FLAIR_ADMIN_PASS ` +
        `or the local admin-pass file.`
      );
    }
    authHeader = buildEd25519Auth(opts.agentId, method, signedPath, keyPath);
    credSource = "flag-agent";
  }

  // Tier 2: env — FLAIR_TOKEN (Bearer), else FLAIR_ADMIN_PASS/HDB_ADMIN_PASSWORD (Basic).
  // Skipped when only a signature may be sent.
  if (!authHeader && !opts.signedOnly) {
    if (process.env.FLAIR_TOKEN) {
      authHeader = `Bearer ${process.env.FLAIR_TOKEN}`;
      credSource = "env-token";
    } else {
      const adminPass = envAdminPass();
      if (adminPass) {
        authHeader = `Basic ${Buffer.from(`${adminUser}:${adminPass}`).toString("base64")}`;
        credSource = "env-admin";
      }
    }
  }

  // Tier 3: a PINNED agent identity — sign specifically as this agent via
  // the standard key lookup (skipped if tier 1 already signed as this
  // agent via an explicit key path).
  if (!authHeader && opts.agentId) {
    const keyPath = resolveKeyPath(opts.agentId);
    if (keyPath) {
      try {
        authHeader = buildEd25519Auth(opts.agentId, method, signedPath, keyPath);
        credSource = "pinned-agent";
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Warning: Ed25519 auth failed for agent '${opts.agentId}': ${message}`);
      }
    }
  }

  // Tier 4: LOCAL TARGETS ONLY — the secure ~/.flair/admin-pass file.
  // Skipped when only a signature may be sent.
  if (!authHeader && !opts.signedOnly) {
    try {
      const filePass = resolveLocalAdminPass(undefined, !isLocal);
      if (filePass) {
        authHeader = `Basic ${Buffer.from(`${adminUser}:${filePass}`).toString("base64")}`;
        credSource = "local-admin-file";
      }
    } catch (err: unknown) {
      // File exists but has unsafe permissions — warn (never the secret
      // itself) and fall through to no-auth / the floor.
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Warning: ~/.flair/admin-pass unusable: ${message}`);
    }
  }

  // Never let a named identity (--agent flag or FLAIR_AGENT_ID env) be
  // silently outranked by a different credential. Precedence is unchanged
  // (see the section above describeIdentityOverride); only the silence is.
  // The variable envAdminPass() reads, named by the notice below and by the
  // credential guard's refusal (flair#3232).
  const adminPassEnvVar = process.env.FLAIR_ADMIN_PASS
    ? "FLAIR_ADMIN_PASS"
    : process.env.HDB_ADMIN_PASSWORD ? "HDB_ADMIN_PASSWORD" : undefined;
  if (opts.agentId && (opts.agentIdSource === "flag" || opts.agentIdSource === "env") && credSource) {
    const notice = describeIdentityOverride({
      agentId: opts.agentId,
      namedSource: opts.agentIdSource,
      credentialSource: credSource,
      adminPassEnvVar,
    });
    if (notice) emitIdentityOverrideNotice(notice);
  }

  // The last word for signedOnly: whatever resolved above, nothing but an
  // agent signature leaves (flair#2526).
  if (opts.signedOnly && authHeader !== undefined && !authHeader.startsWith(ED25519_SCHEME)) {
    throw new Error("refusing to send a Basic or Bearer credential to a target that may receive only an Ed25519 signature or no Authorization header");
  }

  const transport = {
    refuseRedirects: opts.refuseRedirects,
    deadlineMs: opts.deadlineMs,
    deadlineSource: opts.deadlineSource,
    tolerateUnparsedSuccessBody: opts.tolerateUnparsedSuccessBody,
  };
  // A Basic or Bearer header leaves only through the guard (flair#3232); an
  // Ed25519 signature carries no shared secret and is sent as before.
  const guarded = authHeader !== undefined && !authHeader.startsWith(ED25519_SCHEME);
  try {
    return await sendJsonRequest(url, method, body, authHeader, isLocal, {
      ...transport,
      ...(opts.signedOnly ? { signedOnly: { agentId: opts.agentId, keysDir } } : {}),
      ...(guarded ? { fetchImpl: credentialFetch(adminCredentialSource(credSource, opts.explicitAdminPass, adminPassEnvVar), opts) } : {}),
    });
  } catch (err: unknown) {
    if (err instanceof InstanceGuardRefusal) {
      // A tier-1 admin password is the caller's request for that credential's
      // answer, and a refusal for an HTTP port nothing visible serves has
      // nowhere to send: both are thrown as they are.
      if (credSource === "explicit-admin" || err.httpUnserved) throw err;
      return signInsteadOfAmbient(err, url, method, body, isLocal, keysDir, signedPath, opts, { ...transport, onSigner: opts.onSignedFallback });
    }
    // Tier 5 — the floor. Only engages when NOTHING above resolved to
    // anything sendable (see module header for why a rejected credential
    // does not retry here).
    if (err instanceof ApiHttpError && err.noCredentials) {
      const floorResult = await tryAgentKeyFloor(url, method, body, keysDir, {
        deadlineMs: opts.deadlineMs,
        deadlineSource: opts.deadlineSource,
        tolerateUnparsedSuccessBody: opts.tolerateUnparsedSuccessBody,
        onSigner: opts.onFloorSigner,
      });
      if (floorResult !== undefined) return floorResult;
    }
    throw err;
  }
}

// flair#2084 — each administrator password `flair init` provisioning selected
// in this process (recordProvisionedAdminPass).
const provisionedAdminPasses = new Set<string>();

/**
 * Record that `flair init` provisioning selected `pass` and the cluster
 * accepted it. The record is kept per password value for the life of the
 * process, which is one command, and only after the cluster accepted that
 * password.
 */
export function recordProvisionedAdminPass(pass: string): void {
  provisionedAdminPasses.add(pass);
}

/**
 * Where an admin password a direct send resolved came from, as the guard's
 * intent rule names it (flair#3232): the flag, when this command's own
 * --admin-pass or --admin-pass-file gave it; else PROVISIONED_ADMIN_SOURCE,
 * when `flair init` provisioning selected it (recordProvisionedAdminPass);
 * else FLAIR_ADMIN_PASS or HDB_ADMIN_PASSWORD, when it equals that variable;
 * else ~/.flair/admin-pass. Each answer other than a flag or the provisioning
 * source is an ambient source.
 */
export function adminPassSource(pass: string): AdminCredentialSource {
  const flag = operatorAdminPasses.get(pass);
  if (flag !== undefined) return flag;
  if (provisionedAdminPasses.has(pass)) return PROVISIONED_ADMIN_SOURCE;
  if (process.env.FLAIR_ADMIN_PASS && pass === process.env.FLAIR_ADMIN_PASS) return "FLAIR_ADMIN_PASS";
  if (process.env.HDB_ADMIN_PASSWORD && pass === process.env.HDB_ADMIN_PASSWORD) return "HDB_ADMIN_PASSWORD";
  return "~/.flair/admin-pass";
}

/**
 * Where the Basic or Bearer credential authedRequest resolved came from, as
 * the guard's intent rule names it. A tier-1 value counts as operator-supplied
 * only when this command's own --admin-pass or --admin-pass-file gave it; one
 * equal to the environment's admin password (envAdminPass) is named by the
 * variable that holds it, and
 * any other caller-resolved value (the local file, a generated password) is
 * treated as the local file's.
 */
function adminCredentialSource(
  credSource: ResolvedCredentialSource | undefined,
  explicitAdminPass: string | undefined,
  adminPassEnvVar: "FLAIR_ADMIN_PASS" | "HDB_ADMIN_PASSWORD" | undefined,
): AdminCredentialSource {
  if (credSource === "env-token") return "FLAIR_TOKEN";
  if (credSource === "env-admin") return adminPassEnvVar ?? "FLAIR_ADMIN_PASS";
  if (credSource === "explicit-admin" && explicitAdminPass !== undefined) {
    const flag = operatorAdminPasses.get(explicitAdminPass);
    if (flag !== undefined) return flag;
    if (adminPassEnvVar !== undefined && explicitAdminPass === envAdminPass()) return adminPassEnvVar;
  }
  return "~/.flair/admin-pass";
}

/**
 * The guard a Basic or Bearer request is sent through (flair#3232): this
 * command's guard for `source` and the instance's two endpoints, or, with no
 * ops endpoint, a fetch that refuses. An operator-supplied credential
 * (isOperatorSupplied) is announced on stderr, once per
 * destination origin, before it goes to a destination that is not a loopback
 * address (explicitRemoteSendNotice). Shared by authedRequest and the direct
 * sends of src/lib/instance-credential-send.ts.
 */
export function credentialFetch(
  source: AdminCredentialSource,
  opts: Pick<AuthedRequestOptions, "baseUrl" | "opsUrl">,
): (input: string, init: RequestInit) => Promise<Response> {
  const opsUrl = opts.opsUrl;
  if (opsUrl === undefined || opsUrl === "") {
    return async (input) => {
      let origin = "this request's destination";
      try { origin = new URL(input).origin; } catch { /* named generically */ }
      throw new InstanceGuardRefusal("credential_destination_refused", origin, "this request",
        "names no ops endpoint, so the instance cannot be checked",
        "Set FLAIR_OPS_TARGET to the instance's ops endpoint, then re-run this command.");
    };
  }
  const destination = { httpUrl: opts.baseUrl, opsUrl };
  const guard = commandInstanceGuard(source, destination);
  if (!isOperatorSupplied(source)) return guard;
  return async (input, init) => {
    const notice = explicitRemoteSendNotice(source, destination, input);
    if (notice !== null) emitIdentityOverrideNotice(notice);
    return guard(input, init);
  };
}

/**
 * The stderr line for an operator-supplied credential (isOperatorSupplied)
 * that the guard's intent rule sends to a destination that is not a loopback address: it names the request's destination origin,
 * never the credential. Null for any other source or destination, and for a
 * request the guard refuses (pure: no I/O).
 */
export function explicitRemoteSendNotice(
  source: AdminCredentialSource,
  destination: { httpUrl: string; opsUrl: string },
  input: string,
): string | null {
  if (!isOperatorSupplied(source)) return null;
  const decision = decideCredentialDestination(source, destination);
  if (decision.kind !== "remote") return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  if (url.origin !== decision.httpOrigin && url.origin !== decision.opsOrigin) return null;
  const credential = source === PROVISIONED_ADMIN_SOURCE
    ? "the admin credential Fabric provisioning selected for this run"
    : `the admin credential given with ${source}`;
  return `Notice: this command sends ${credential} to ${url.origin}, which is not a loopback address.`;
}

/** How many `.key` files in `keysDir` load as an Ed25519 signing key (none when the directory cannot be read). */
function loadableAgentKeyCount(keysDir: string): number {
  let keyFiles: string[] = [];
  try {
    keyFiles = readdirSync(keysDir).filter((f) => f.endsWith(".key"));
  } catch {
    return 0;
  }
  let loadable = 0;
  for (const kf of keyFiles) {
    try {
      loadEd25519SigningKey(join(keysDir, kf));
      loadable++;
    } catch {
      // Not a key this fallback can sign with; tryAgentKeyFloor skips it too.
    }
  }
  return loadable;
}

/**
 * After the guard refused an ambient credential (tier 2 or 4): send the
 * request with the pinned agent's Ed25519 signature, else through the floor's
 * keys, after one stderr warning naming the refusal. The warning is printed
 * only when a key that loads will sign the request. With no such key, or when
 * the instance rejects the signature (a credential-rejection 401) of the pinned
 * key or of every floor key, the refusal is thrown; any other answer, such as
 * a 403 for an admin-only resource, is thrown as itself. The signed request
 * never follows a redirect: a 3xx is thrown as itself and its location gets no
 * request. Exported for the REST sends of src/lib/instance-credential-send.ts,
 * which use the same fallback (flair#3232).
 */
export async function signInsteadOfAmbient(
  refusal: InstanceGuardRefusal,
  url: URL,
  method: string,
  body: unknown,
  isLocal: boolean,
  keysDir: string,
  signedPath: string,
  opts: Pick<AuthedRequestOptions, "agentId">,
  transport: {
    refuseRedirects?: boolean;
    deadlineMs?: number;
    deadlineSource?: RequestDeadlineSource;
    tolerateUnparsedSuccessBody?: boolean;
    onBodyText?: (text: string) => void;
    /** Called with the agent and key file whose signed request got a 2xx answer. */
    onSigner?: (signer: AgentSigner) => void;
  },
): Promise<any> {
  let signed: string | undefined;
  const keyPath = opts.agentId ? resolveKeyPath(opts.agentId) : null;
  if (opts.agentId && keyPath) {
    try {
      signed = buildEd25519Auth(opts.agentId, method, signedPath, keyPath);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Warning: Ed25519 auth failed for agent '${opts.agentId}': ${message}`);
    }
  }
  if (signed === undefined && loadableAgentKeyCount(keysDir) === 0) throw refusal;
  emitIdentityOverrideNotice(`Warning: ${refusal.message} This request is sent with an agent key's Ed25519 signature instead.`);
  const { onSigner, ...sendTransport } = transport;
  if (signed !== undefined) {
    try {
      // "manual" hands the 3xx back so it is thrown with its status; its location is never requested.
      const answer = await sendJsonRequest(url, method, body, signed, isLocal, { ...sendTransport, refuseRedirects: true });
      onSigner?.({ agentId: opts.agentId!, keyPath: keyPath! });
      return answer;
    } catch (err: unknown) {
      if (isEd25519CredentialRejection(err)) throw refusal;
      throw err;
    }
  }
  const attempts: FloorAttempts = { sent: 0, connectFailures: [] };
  const floorResult = await tryAgentKeyFloor(url, method, body, keysDir, {
    deadlineMs: transport.deadlineMs,
    deadlineSource: transport.deadlineSource,
    tolerateUnparsedSuccessBody: transport.tolerateUnparsedSuccessBody,
    onBodyText: transport.onBodyText,
    attempts,
    onSigner,
  });
  if (floorResult !== undefined) return floorResult;
  // Every signed request the floor sent failed to connect: the destination did
  // not answer, which is not a credential decision. That failure is thrown, as
  // the refused request's own connect failure was before flair#3232, so a
  // caller that retries another endpoint on a connect failure (api()'s
  // alternate configured port) still does. The refusal is thrown when no key
  // loaded or any attempt reached the instance.
  if (attempts.sent > 0 && attempts.connectFailures.length === attempts.sent) {
    throw attempts.connectFailures[attempts.connectFailures.length - 1];
  }
  throw refusal;
}
