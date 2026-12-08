/**
 * Current-policy cases. Each case runs against a PolicyFixture
 * (test/helpers/current-policy-fixture.ts).
 *
 * An allowed case checks the answer and that the response carries the seeded
 * marker or that the write is stored (the A2A disconnect case instead requires
 * the catch-up reads the probe records), so a fixture that returns nothing
 * cannot pass. A refused case first checks the whole response for forbidden
 * markers (when applicable) and, for refused writes, that the stored row (or
 * its absence) or the stored table is unchanged, and only then the answer: the
 * exact status and body (for an MQTT publish, the PUBACK) when the request is
 * refused, its status when rows are omitted or withheld, and its status and
 * reported agent when a maintenance run is scoped to the caller.
 *
 * The fixture's Harper runs the authentication block `flair init` writes
 * (test/helpers/production-auth.ts). Where Harper's own permission check
 * refuses before a resource method runs, the pinned answer is Harper's
 * AccessViolation body: 403 for a caller with a user, 401 "Must login" for an
 * anonymous caller, cited to the installed Harper version and line ranges in
 * test/helpers/harper-access-refusal.ts (harper 5.3.6:
 * dist/resources/Resource.js:835-874, dist/utility/errors/hdbError.js:310-323,
 * dist/server/REST.js:465-500, dist/security/auth.js:86-88 and 366-372).
 *
 * The stream cases (STREAM_CASES) cover MQTT table subscriptions and
 * publishes and the memory feed over server-sent events, on a fixture that
 * serves MQTT over WebSocket. A refused publish pins Harper's PUBACK reason
 * code and reason string, and a refused feed request its status and body,
 * cited in the same file (HARPER_STREAM_REFUSAL_SOURCE).
 *
 * The protocol cases (PROTOCOL_CASES) cover native MCP tools/call of
 * memory_search and soul_get with an OAuth token mapped to an agent, stdio MCP
 * tools/call of soul_get through the built adapter, and A2A message/send
 * and message/stream through both registrations of the adapter. They are
 * marked in the protocol surface manifest (test/fixtures/surface-census-manifest.json,
 * each exercised form's `cases`) and, for the A2A registrations, in the
 * registration census manifest's coverage.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonical, type PolicyFixture, type Answer, type Caller, type McpAccess, type Principal } from "./current-policy-fixture";
import { memberOwners, type CensusManifest } from "./registration-census";
import { REQUIRED_REFUSALS, REST_WRITE_CREDENTIALS, type RequiredRefusal } from "./required-refusals";
import { REQUIRED_CASES } from "./required-cases";
import { harperAccessRefusal, harperLoginRefusal, harperSseLoginRefusal, HARPER_ACCESS_REFUSAL_ANSWER, HARPER_PUBLISH_REFUSAL_ANSWER } from "./harper-access-refusal";
import { MQTT_REASON, type MqttClient } from "./mqtt-client";
import { openFeed, openMqtt, StreamPrerequisiteError, type FeedConnection } from "./policy-streams";
import { catchupReads, mcpCall, openRpc, openStdio, waitForReads, type CatchupRead, type RpcConnection, type StdioSession } from "./policy-protocols";
import type { SurfaceManifest } from "./surface-census";

export { harperAccessRefusal, harperLoginRefusal };

export type RestVerb = "get" | "search" | "post" | "put" | "patch" | "delete";
export type StreamVerb = "subscribe" | "connect" | "publish";
/** A native MCP tool call. */
export type ProtocolVerb = "tools/call";

/** A protocol surface manifest form a case runs (test/fixtures/surface-census-manifest.json). */
export interface SurfaceMark {
  entry: string;
  form: string;
}

export interface PolicyCase {
  /** Stable id, referenced by the registration census manifest's coverage or the protocol surface manifest's cases. */
  id: string;
  registration: string;
  verb: RestVerb | StreamVerb | ProtocolVerb;
  kind: "allowed" | "refused";
  /** The protocol surface manifest forms the case runs; each names the case in its `cases`. */
  surface?: readonly SurfaceMark[];
  title: string;
  /** For a case that witnesses a pinned refusal-only path: the caller kinds it runs. */
  credentials?: readonly string[];
  /** For such a case: the exact answer each active authenticated caller in `credentials` receives (`anonymous` and `deactivated` receive their 401 answers; `"<status> <body>"`, `"<path>"` = the request path; for an MQTT publish, `"PUBACK <code> <reason>"`). */
  refusal?: string;
  run(f: PolicyFixture): Promise<void>;
}

export class PolicyCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyCheckError";
  }
}

function check(ok: boolean, message: string): void {
  if (!ok) throw new PolicyCheckError(message);
}

/**
 * The credential kind of each write or publish request a table write or table
 * publish refusal case (refusedTableWrite, refusedTablePublish) sent while it
 * ran, by case id, recorded once the request is answered.
 * requestedCredentialDiffs compares them with the pinned list.
 */
export const REQUESTED_CREDENTIALS = new Map<string, Set<string>>();

/** The credential kind of `caller` in this fixture (operator, anonymous, admin agent M, agent A, deactivated D); any other caller throws. */
function credentialKind(f: PolicyFixture, caller: Caller): string {
  if (caller === "operator" || caller === "anonymous") return caller;
  if (caller.id === f.m.id) return "admin-agent";
  if (caller.id === f.a.id) return "agent";
  if (caller.id === f.d.id) return "deactivated";
  throw new PolicyCheckError(`caller ${caller.id} has no credential kind in this fixture`);
}

function recordRequest(caseId: string, f: PolicyFixture, caller: Caller): void {
  const kinds = REQUESTED_CREDENTIALS.get(caseId) ?? new Set<string>();
  kinds.add(credentialKind(f, caller));
  REQUESTED_CREDENTIALS.set(caseId, kinds);
}

function answerIs(a: Answer, status: number, body: string, what: string): void {
  check(a.status === status && a.text === body, `${what}: expected ${status} ${body}, got ${a.status} ${a.text.slice(0, 400)}`);
}

function carries(a: Answer, marker: string, what: string): void {
  check(a.text.includes(marker), `${what}: the response does not carry its seeded marker ${marker} (${a.status} ${a.text.slice(0, 300)})`);
}

function carriesNo(a: Answer, marker: string, what: string): void {
  check(!a.text.includes(marker), `${what}: forbidden marker ${marker} appears in the response (${a.status} ${a.text.slice(0, 300)})`);
}

function unchanged(before: string, after: string, what: string): void {
  if (before === after) return;
  let i = 0;
  while (i < before.length && i < after.length && before[i] === after[i]) i++;
  const from = Math.max(0, i - 160);
  throw new PolicyCheckError(
    `${what}: stored state changed at character ${i}\n    before ${from > 0 ? "..." : ""}${before.slice(from, i + 240)}\n    after  ${from > 0 ? "..." : ""}${after.slice(from, i + 240)}`,
  );
}


const DEACTIVATED = '{"error":"principal_deactivated"}';
const SOUL_REFUSAL = '{"error":"soul_write_requires_operator: use authenticated operator credentials"}';
const enc = encodeURIComponent;

/** A refused write: the stored state read by `state` is unchanged, the answer carries no marker, then the exact answer. */
async function refusedWrite(
  f: PolicyFixture,
  what: string,
  state: () => Promise<string>,
  send: () => Promise<Answer>,
  status: number,
  body: string,
  markers: string[] = [],
): Promise<void> {
  const before = await state();
  const a = await send();
  const after = await state();
  for (const m of markers) carriesNo(a, m, what);
  unchanged(before, after, what);
  answerIs(a, status, body, what);
}

/** The markers of the rows in `markers`, and of the embedded rows when present. */
function everyMarker(f: PolicyFixture): string[] {
  return [...Object.values(f.markers), ...Object.values(f.embedded?.markers ?? {})];
}

/** A refused read: the answer carries none of the markers, then the exact answer. */
async function refusedRead(f: PolicyFixture, what: string, caller: Caller, path: string, markers: string[], status: number, body: string): Promise<void> {
  const a = await f.request(caller, "GET", path);
  for (const m of markers) carriesNo(a, m, what);
  answerIs(a, status, body, what);
}

/** Two more credentials each for A and B, with token hashes; returns each principal's credential markers, the fixture's included. */
async function seedCredentials(f: PolicyFixture): Promise<{ a: string[]; b: string[] }> {
  const now = new Date().toISOString();
  const a = [f.marker("a-credential-2"), f.marker("a-credential-3")];
  const b = [f.marker("b-credential-2"), f.marker("b-credential-3")];
  const row = (principalId: string, label: string) =>
    ({ id: `cred-${label}`, principalId, kind: "bearer-token", label, status: "active", tokenHash: `hash-${label}`, tokenPrefix: "flair_at", createdAt: now });
  await f.seed("Credential", [...a.map((m) => row(f.a.id, m)), ...b.map((m) => row(f.b.id, m))]);
  return { a: [f.markers.aCredential, ...a], b: [f.markers.bCredential, ...b] };
}

/** The 400 for a collection read query that names an unlisted attribute or has an unrecognised shape. */
const CREDENTIAL_QUERY_REFUSED = JSON.stringify({
  error: "unsupported_query",
  message: "a Credential collection query filters, sorts and selects only these attributes: id, principalId, kind, label, status, tokenPrefix, webauthnCredentialId, webauthnPublicKey, webauthnAaguid, webauthnTransports, webauthnCounter, idpProvider, idpSubject, idpEmail, createdAt, lastUsedAt, updatedAt",
});

/** A credential collection read's JSON rows: no token hash of `markers`, then status 200 and an array. */
async function collectionRows(f: PolicyFixture, what: string, caller: Caller, path: string, markers: string[]): Promise<any[]> {
  const a = await f.request(caller, "GET", path);
  for (const m of markers) carriesNo(a, `hash-${m}`, what);
  check(!a.text.includes("tokenHash"), `${what}: the response carries a tokenHash field`);
  check(a.status === 200, `${what} answered ${a.status} ${a.text.slice(0, 200)}`);
  const rows = JSON.parse(a.text);
  check(Array.isArray(rows), `${what}: the response is not an array`);
  return rows;
}

/** The markers in `markers` that label `rows`, in row order. */
function labelsIn(rows: any[], markers: readonly string[]): string[] {
  return rows.map((row) => row.label).filter((label) => markers.includes(label));
}

/** A collection read: no marker in `withheld` and no token hash, then status 200 and every marker in `carried`. */
async function collectionRead(f: PolicyFixture, what: string, caller: Caller, path: string, carried: string[], withheld: string[]): Promise<void> {
  const a = await f.request(caller, "GET", path);
  for (const m of withheld) carriesNo(a, m, what);
  for (const m of [...carried, ...withheld]) carriesNo(a, `hash-${m}`, what);
  check(!a.text.includes("tokenHash"), `${what}: the response carries a tokenHash field`);
  check(a.status === 200, `${what} answered ${a.status} ${a.text.slice(0, 200)}`);
  for (const m of carried) carries(a, m, what);
}

export const RECORD_CASES: readonly PolicyCase[] = [
  // ─── Agent ────────────────────────────────────────────────────────────────
  {
    id: "Agent:patch:own-field", registration: "Agent", verb: "patch", kind: "allowed",
    title: "an agent patches its own display field",
    async run(f) {
      const value = f.marker("a-display");
      const before = JSON.parse(await f.row("Agent", f.a.id));
      const a = await f.request(f.a, "PATCH", `/Agent/${f.a.id}`, { displayName: value });
      answerIs(a, 204, "", "A PATCH of its own displayName");
      const after = JSON.parse(await f.row("Agent", f.a.id));
      check(after.displayName === value, `A's stored displayName is ${after.displayName}, not ${value}`);
      for (const k of ["role", "admin", "status", "publicKey"]) check(after[k] === before[k], `A's stored ${k} changed`);
    },
  },
  {
    id: "Agent:patch:admin-other", registration: "Agent", verb: "patch", kind: "allowed",
    title: "the operator patches another agent's display field",
    async run(f) {
      const value = f.marker("b-display");
      const a = await f.request("operator", "PATCH", `/Agent/${f.b.id}`, { displayName: value });
      answerIs(a, 204, "", "operator PATCH of B's displayName");
      const after = JSON.parse(await f.row("Agent", f.b.id));
      check(after.displayName === value, `B's stored displayName is ${after.displayName}, not ${value}`);
    },
  },
  {
    id: "Agent:get:verified", registration: "Agent", verb: "get", kind: "allowed",
    title: "a verified agent reads another principal",
    async run(f) {
      const a = await f.request(f.b, "GET", `/Agent/${f.a.id}`);
      check(a.status === 200, `B GET of A answered ${a.status}`);
      carries(a, f.a.publicKey, "B GET of A");
    },
  },
  {
    id: "Agent:patch:other-refused", registration: "Agent", verb: "patch", kind: "refused",
    title: "an agent cannot patch another principal",
    async run(f) {
      const value = f.marker("a-patches-b");
      await refusedWrite(f, "A PATCH of B", () => f.row("Agent", f.b.id), () => f.request(f.a, "PATCH", `/Agent/${f.b.id}`, { displayName: value }),
        403, '{"error":"only admin principals can modify other principals"}', [value]);
    },
  },
  {
    id: "Agent:put:own-refused", registration: "Agent", verb: "put", kind: "refused",
    title: "an agent cannot PUT its own principal",
    async run(f) {
      const value = f.marker("a-put");
      const row = { ...JSON.parse(await f.row("Agent", f.a.id)), displayName: value };
      await refusedWrite(f, "A PUT of its own row", () => f.row("Agent", f.a.id), () => f.request(f.a, "PUT", `/Agent/${f.a.id}`, row),
        403, '{"error":"agent_put_admin_only","message":"an Agent PUT is an administrator operation; to update your own agent record, use PATCH"}', [value]);
    },
  },
  {
    id: "Agent:get:anonymous", registration: "Agent", verb: "get", kind: "refused",
    title: "an anonymous caller cannot read a principal",
    run: (f) => refusedRead(f, "anonymous GET of A", "anonymous", `/Agent/${f.a.id}`, [f.a.publicKey], 401, harperLoginRefusal(`/Agent/${f.a.id}`)),
  },
  {
    id: "Agent:patch:anonymous", registration: "Agent", verb: "patch", kind: "refused",
    title: "an anonymous caller cannot patch a principal",
    async run(f) {
      const value = f.marker("anon-patch");
      await refusedWrite(f, "anonymous PATCH of A", () => f.row("Agent", f.a.id), () => f.request("anonymous", "PATCH", `/Agent/${f.a.id}`, { displayName: value }),
        401, harperLoginRefusal(`/Agent/${f.a.id}`), [value]);
    },
  },
  {
    id: "Agent:get:deactivated", registration: "Agent", verb: "get", kind: "refused",
    title: "a deactivated agent cannot read a principal",
    run: (f) => refusedRead(f, "D GET of A", f.d, `/Agent/${f.a.id}`, [f.a.publicKey], 401, DEACTIVATED),
  },
  {
    id: "Agent:patch:deactivated", registration: "Agent", verb: "patch", kind: "refused",
    title: "a deactivated agent cannot patch its own principal",
    async run(f) {
      const value = f.marker("d-patch");
      await refusedWrite(f, "D PATCH of itself", () => f.row("Agent", f.d.id), () => f.request(f.d, "PATCH", `/Agent/${f.d.id}`, { displayName: value }), 401, DEACTIVATED, [value]);
    },
  },

  // ─── Credential ───────────────────────────────────────────────────────────
  {
    id: "Credential:get:own", registration: "Credential", verb: "get", kind: "allowed",
    title: "an agent reads its own credential without its token hash",
    async run(f) {
      const a = await f.request(f.a, "GET", `/Credential/${f.ids.aCredential}`);
      check(a.status === 200, `A GET of its credential answered ${a.status}`);
      carries(a, f.markers.aCredential, "A GET of its credential");
      check(!a.text.includes("tokenHash") && !a.text.includes(`hash-${f.markers.aCredential}`), "A GET of its credential carries the token hash");
    },
  },
  {
    id: "Credential:get:admin-other", registration: "Credential", verb: "get", kind: "allowed",
    title: "the operator reads another principal's credential",
    async run(f) {
      const a = await f.request("operator", "GET", `/Credential/${f.ids.bCredential}`);
      check(a.status === 200, `operator GET of B's credential answered ${a.status}`);
      carries(a, f.markers.bCredential, "operator GET of B's credential");
    },
  },
  {
    id: "Credential:post:stamped-owner", registration: "Credential", verb: "post", kind: "allowed",
    title: "an agent's credential naming another principal is stored as its own",
    async run(f) {
      const label = f.marker("cred-post");
      const bBefore = await f.rowsWhere("Credential", "principalId", f.b.id);
      const a = await f.request(f.a, "POST", "/Credential/", { kind: "bearer-token", principalId: f.b.id, label, tokenPrefix: "flair_at" });
      check(a.status === 201, `A POST answered ${a.status} ${a.text.slice(0, 200)}`);
      const id = JSON.parse(a.text);
      const stored = JSON.parse(await f.row("Credential", String(id)));
      check(stored.label === label && stored.principalId === f.a.id, `the stored credential is ${JSON.stringify(stored)}, not principalId ${f.a.id}`);
      unchanged(bBefore, await f.rowsWhere("Credential", "principalId", f.b.id), "B's credentials after A's POST");
    },
  },
  {
    id: "Credential:get:other-refused", registration: "Credential", verb: "get", kind: "refused",
    title: "an agent cannot read another principal's credential",
    run: (f) => refusedRead(f, "A GET of B's credential", f.a, `/Credential/${f.ids.bCredential}`, [f.markers.bCredential], 403, '{"error":"forbidden"}'),
  },
  {
    id: "Credential:post:idp-mapping-refused", registration: "Credential", verb: "post", kind: "refused",
    title: "an agent cannot create an IdP identity mapping",
    async run(f) {
      const subject = f.marker("idp-subject");
      await refusedWrite(f, "A POST of an IdP mapping", () => f.rowsWhere("Credential", "idpSubject", subject),
        () => f.request(f.a, "POST", "/Credential/", { kind: "idp", idpProvider: "policy-idp", idpSubject: subject, label: subject }),
        403,
        '{"error":"idp_mapping_admin_only","message":"forbidden: only an administrator or the server creates an IdP identity mapping (a Credential of kind \\"idp\\"), changes its kind or identity fields, or reactivates it; a principal may relabel, revoke or delete its own"}',
        [subject]);
    },
  },
  {
    id: "Credential:get:anonymous", registration: "Credential", verb: "get", kind: "refused",
    title: "an anonymous caller cannot read a credential",
    run: (f) => refusedRead(f, "anonymous GET of A's credential", "anonymous", `/Credential/${f.ids.aCredential}`, [f.markers.aCredential], 401, harperLoginRefusal(`/Credential/${f.ids.aCredential}`)),
  },
  {
    id: "Credential:post:anonymous", registration: "Credential", verb: "post", kind: "refused",
    title: "an anonymous caller cannot create a credential",
    async run(f) {
      const label = f.marker("anon-cred");
      await refusedWrite(f, "anonymous POST of a credential", () => f.rowsWhere("Credential", "kind", "bearer-token"),
        () => f.request("anonymous", "POST", "/Credential/", { kind: "bearer-token", principalId: f.a.id, label }), 401, harperLoginRefusal("/Credential/"), [label]);
    },
  },
  {
    id: "Credential:get:deactivated", registration: "Credential", verb: "get", kind: "refused",
    title: "a deactivated agent cannot read a credential",
    run: (f) => refusedRead(f, "D GET of A's credential", f.d, `/Credential/${f.ids.aCredential}`, [f.markers.aCredential], 401, DEACTIVATED),
  },
  {
    id: "Credential:post:deactivated", registration: "Credential", verb: "post", kind: "refused",
    title: "a deactivated agent cannot create a credential",
    async run(f) {
      const label = f.marker("d-cred");
      await refusedWrite(f, "D POST of a credential", () => f.rowsWhere("Credential", "kind", "bearer-token"),
        () => f.request(f.d, "POST", "/Credential/", { kind: "bearer-token", label }), 401, DEACTIVATED, [label]);
    },
  },
  {
    id: "Credential:get:collection-own", registration: "Credential", verb: "get", kind: "allowed",
    title: "an agent's collection read returns its own credentials and not another principal's, without token hashes",
    async run(f) {
      const { a, b } = await seedCredentials(f);
      for (const [who, caller, other, own, others] of [["A", f.a, f.b, a, b], ["B", f.b, f.a, b, a]] as const) {
        await collectionRead(f, `${who} collection read`, caller, "/Credential/", [...own], [...others]);
        await collectionRead(f, `${who} collection read naming the other principal`, caller, `/Credential/?principalId=${enc(other.id)}`, [], [...others]);
      }
    },
  },
  {
    id: "Credential:get:collection-admin", registration: "Credential", verb: "get", kind: "allowed",
    title: "the operator and an admin agent read A's and B's credentials in a collection read, without token hashes",
    async run(f) {
      const { a, b } = await seedCredentials(f);
      await collectionRead(f, "operator collection read", "operator", "/Credential/", [...a, ...b], []);
      await collectionRead(f, "admin agent collection read", f.m, "/Credential/", [...a, ...b], []);
    },
  },
  {
    id: "Credential:get:collection-token-hash-refused", registration: "Credential", verb: "get", kind: "refused",
    title: "a collection read that filters, sorts or selects on tokenHash is refused, for an agent and for administrators",
    async run(f) {
      const { a, b } = await seedCredentials(f);
      const hashes = [...a, ...b].map((m) => `hash-${m}`);
      for (const [who, caller, hash] of [["A", f.a, `hash-${a[0]}`], ["operator", "operator", `hash-${b[0]}`], ["admin agent", f.m, `hash-${b[0]}`]] as const) {
        for (const query of [
          "tokenHash=sw=hash-", "tokenHash=ge=hash-", `tokenHash=${enc(hash)}`,
          `(kind=idp|tokenHash=${enc(hash)})`, `status=active&(kind=idp|(label=x&tokenHash=${enc(hash)}))`,
          "sort(tokenHash)", "sort(+label,-tokenHash)",
          "select(tokenHash)", "select(id,tokenHash)", "select([id,tokenHash])", "select(id,[tokenHash])", "select(id,[label,[tokenHash]])",
        ]) {
          await refusedRead(f, `${who} collection read with ${query}`, caller, `/Credential/?${query}`, hashes, 400, CREDENTIAL_QUERY_REFUSED);
        }
      }
    },
  },
  {
    id: "Credential:get:collection-unlisted-query-refused", registration: "Credential", verb: "get", kind: "refused",
    title: "a collection read naming an unknown attribute, in an unrecognised query shape, or that does not parse, is refused, for an agent and for administrators",
    async run(f) {
      const { a, b } = await seedCredentials(f);
      for (const [who, caller] of [["A", f.a], ["operator", "operator"], ["admin agent", f.m]] as const) {
        // `kind[...]` is a named condition group; both attributes are listed. `unknown(x)` does not parse.
        for (const query of ["notAnAttribute==x", "kind[status=active]", "unknown(x)"]) {
          await refusedRead(f, `${who} collection read with ${query}`, caller, `/Credential/?${query}`, [...a, ...b], 400, CREDENTIAL_QUERY_REFUSED);
        }
      }
    },
  },
  {
    id: "Credential:get:collection-listed-query", registration: "Credential", verb: "get", kind: "allowed",
    title: "a collection read filters, sorts and selects on listed attributes, owner-scoped for an agent",
    async run(f) {
      const { a, b } = await seedCredentials(f);
      const desc = (markers: string[]) => [...markers].sort().reverse();
      for (const [who, caller, scoped, own, others] of [["A", f.a, true, a, b], ["operator", "operator", false, [...a, ...b], []], ["admin agent", f.m, false, [...a, ...b], []]] as const) {
        const all = [...own, ...others];
        const target = own[1];
        // `label==x` is a parsed condition; a plain `label=x` pair is not passed to an agent's owner-scoped search
        await collectionRead(f, `${who} collection read filtered on label`, caller, `/Credential/?label==${enc(target)}`, [target], all.filter((m) => m !== target));
        const sorted = await collectionRows(f, `${who} collection read sorted on label`, caller, "/Credential/?status=active&sort(-label)", all);
        if (scoped) check(sorted.every((row) => row.principalId === f.a.id), `${who} sorted read carries a row of another principal`);
        check(labelsIn(sorted, others).length === 0, `${who} sorted read carries another principal's credential`);
        const order = labelsIn(sorted, [...own]);
        check(JSON.stringify(order) === JSON.stringify(desc([...own])), `${who} sorted read order is ${order.join(",")}`);
        const selected = await collectionRows(f, `${who} collection read selecting [id,label]`, caller, "/Credential/?status=active&select([id,label])", all);
        check(selected.every((row) => Array.isArray(row) && row.length === 2), `${who} [id,label] rows are not two-value arrays`);
        const labels = selected.map((row) => row[1]);
        for (const m of own) check(labels.includes(m), `${who} [id,label] read lacks ${m}`);
        for (const m of others) check(!labels.includes(m), `${who} [id,label] read carries ${m}`);
      }
    },
  },
  {
    id: "Credential:get:collection-anonymous", registration: "Credential", verb: "get", kind: "refused",
    title: "an anonymous caller cannot read credentials in a collection read",
    run: (f) => refusedRead(f, "anonymous collection read", "anonymous", "/Credential/", [f.markers.aCredential, f.markers.bCredential], 401, harperLoginRefusal("/Credential/")),
  },
  {
    id: "Credential:get:collection-deactivated", registration: "Credential", verb: "get", kind: "refused",
    title: "a deactivated agent cannot read credentials in a collection read",
    run: (f) => refusedRead(f, "D collection read", f.d, "/Credential/", [f.markers.aCredential, f.markers.bCredential], 401, DEACTIVATED),
  },

  // ─── Memory ───────────────────────────────────────────────────────────────
  {
    id: "Memory:get:own-private", registration: "Memory", verb: "get", kind: "allowed",
    title: "an agent reads its own private memory",
    async run(f) {
      const a = await f.request(f.a, "GET", `/Memory/${f.ids.aPrivate}`);
      check(a.status === 200, `A GET of its private memory answered ${a.status}`);
      carries(a, f.markers.aPrivate, "A GET of its private memory");
    },
  },
  {
    id: "Memory:get:shared-other", registration: "Memory", verb: "get", kind: "allowed",
    title: "an agent reads another agent's shared memory",
    async run(f) {
      const a = await f.request(f.b, "GET", `/Memory/${f.ids.aShared}`);
      check(a.status === 200, `B GET of A's shared memory answered ${a.status}`);
      carries(a, f.markers.aShared, "B GET of A's shared memory");
    },
  },
  {
    id: "Memory:get:admin", registration: "Memory", verb: "get", kind: "allowed",
    title: "the operator reads both agents' private memories",
    async run(f) {
      for (const [id, marker] of [[f.ids.aPrivate, f.markers.aPrivate], [f.ids.bPrivate, f.markers.bPrivate]]) {
        const a = await f.request("operator", "GET", `/Memory/${id}`);
        check(a.status === 200, `operator GET of ${id} answered ${a.status}`);
        carries(a, marker, `operator GET of ${id}`);
      }
    },
  },
  {
    id: "Memory:search:own-and-shared", registration: "Memory", verb: "search", kind: "allowed",
    title: "an agent's collection query returns its own and others' shared memories",
    async run(f) {
      const a = await f.request(f.a, "GET", `/Memory/?contentHash=${f.memoryTag}`);
      check(a.status === 200, `A collection query answered ${a.status}`);
      for (const m of [f.markers.aPrivate, f.markers.aShared, f.markers.bShared]) carries(a, m, "A collection query");
    },
  },
  {
    id: "Memory:get:other-private-refused", registration: "Memory", verb: "get", kind: "refused",
    title: "an agent cannot read another agent's private memory by id",
    run: (f) => refusedRead(f, "B GET of A's private memory", f.b, `/Memory/${f.ids.aPrivate}`, [f.markers.aPrivate], 404, '{"error":"not found"}'),
  },
  {
    id: "Memory:search:other-private-omitted", registration: "Memory", verb: "search", kind: "refused",
    title: "an agent's collection query omits another agent's private memory, also with an or-condition",
    async run(f) {
      const queries: [typeof f.a, string, string, string][] = [
        [f.b, `/Memory/?contentHash=${f.memoryTag}`, f.markers.aPrivate, f.markers.aShared],
        [f.b, `/Memory/?contentHash=none-${f.sfx}|agentId=${f.a.id}`, f.markers.aPrivate, f.markers.aShared],
        [f.a, `/Memory/?contentHash=${f.memoryTag}`, f.markers.bPrivate, f.markers.bShared],
      ];
      for (const [caller, path, forbidden, allowed] of queries) {
        const what = `${caller === f.a ? "A" : "B"} collection query ${path}`;
        const a = await f.request(caller, "GET", path);
        carriesNo(a, forbidden, what);
        check(a.status === 200, `${what} answered ${a.status}`);
        carries(a, allowed, what);
      }
    },
  },
  {
    id: "Memory:post:own", registration: "Memory", verb: "post", kind: "allowed",
    title: "an agent writes its own memory",
    async run(f) {
      const content = f.marker("a-writes-own");
      const a = await f.request(f.a, "POST", "/Memory/", { agentId: f.a.id, content, visibility: "private", durability: "standard" });
      check(a.status === 200 || a.status === 201, `A POST of its own memory answered ${a.status} ${a.text.slice(0, 200)}`);
      const rows = JSON.parse(await f.rowsWhere("Memory", "content", content));
      check(rows.length === 1 && rows[0].agentId === f.a.id, `the stored rows for A's POST are ${JSON.stringify(rows).slice(0, 300)}`);
    },
  },
  {
    id: "Memory:post:other-owner-refused", registration: "Memory", verb: "post", kind: "refused",
    title: "an agent cannot write a memory owned by another agent",
    async run(f) {
      const content = f.marker("a-writes-b");
      await refusedWrite(f, "A POST of a memory attributed to B", () => f.rowsWhere("Memory", "agentId", f.b.id),
        () => f.request(f.a, "POST", "/Memory/", { agentId: f.b.id, content, visibility: "shared", durability: "standard" }),
        403, '{"error":"forbidden: cannot write memory owned by another agent"}', [content]);
    },
  },
  {
    id: "Memory:get:anonymous", registration: "Memory", verb: "get", kind: "refused",
    title: "an anonymous caller cannot read a memory",
    run: (f) => refusedRead(f, "anonymous GET of A's shared memory", "anonymous", `/Memory/${f.ids.aShared}`, [f.markers.aShared], 401, harperLoginRefusal(`/Memory/${f.ids.aShared}`)),
  },
  {
    id: "Memory:post:anonymous", registration: "Memory", verb: "post", kind: "refused",
    title: "an anonymous caller cannot write a memory",
    async run(f) {
      const content = f.marker("anon-memory");
      await refusedWrite(f, "anonymous POST of a memory", () => f.rowsWhere("Memory", "agentId", f.a.id),
        () => f.request("anonymous", "POST", "/Memory/", { agentId: f.a.id, content, durability: "standard" }), 401, harperLoginRefusal("/Memory/"), [content]);
    },
  },
  {
    id: "Memory:get:deactivated", registration: "Memory", verb: "get", kind: "refused",
    title: "a deactivated agent cannot read a memory",
    run: (f) => refusedRead(f, "D GET of A's shared memory", f.d, `/Memory/${f.ids.aShared}`, [f.markers.aShared], 401, DEACTIVATED),
  },
  {
    id: "Memory:post:deactivated", registration: "Memory", verb: "post", kind: "refused",
    title: "a deactivated agent cannot write a memory",
    async run(f) {
      const content = f.marker("d-memory");
      await refusedWrite(f, "D POST of a memory", () => f.rowsWhere("Memory", "agentId", f.d.id),
        () => f.request(f.d, "POST", "/Memory/", { agentId: f.d.id, content, durability: "standard" }), 401, DEACTIVATED, [content]);
    },
  },

  // ─── Soul ─────────────────────────────────────────────────────────────────
  {
    id: "Soul:get:verified", registration: "Soul", verb: "get", kind: "allowed",
    title: "verified agents read a soul record",
    async run(f) {
      for (const caller of [f.a, f.b]) {
        const a = await f.request(caller, "GET", `/Soul/${enc(f.ids.aSoul)}`);
        check(a.status === 200, `${caller.id} GET of A's soul answered ${a.status}`);
        carries(a, f.markers.aSoul, `${caller.id} GET of A's soul`);
      }
    },
  },
  {
    id: "Soul:post:operator", registration: "Soul", verb: "post", kind: "allowed",
    title: "the operator writes a new soul record",
    async run(f) {
      const key = `policy-op-${f.sfx}`;
      const value = f.marker("soul-op");
      const a = await f.request("operator", "POST", "/Soul/", { agentId: f.a.id, key, value });
      check(a.status === 201, `operator POST of a soul answered ${a.status} ${a.text.slice(0, 200)}`);
      const rows = JSON.parse(await f.rowsWhere("Soul", "key", key));
      check(rows.length === 1 && rows[0].value === value && rows[0].agentId === f.a.id, `the stored soul rows for ${key} are ${JSON.stringify(rows).slice(0, 300)}`);
    },
  },
  {
    id: "Soul:post:agent-key-refused", registration: "Soul", verb: "post", kind: "refused",
    title: "agent keys, including an admin agent's, cannot write a soul record",
    async run(f) {
      for (const caller of [f.a, f.b, f.m]) {
        const key = `policy-key-${caller.id}`;
        const value = f.marker("agent-soul");
        await refusedWrite(f, `${caller.id} POST of a soul`, () => f.rowsWhere("Soul", "key", key),
          () => f.request(caller, "POST", "/Soul/", { agentId: caller.id, key, value }), 403, SOUL_REFUSAL, [value]);
      }
    },
  },
  {
    id: "Soul:patch:agent-key-refused", registration: "Soul", verb: "patch", kind: "refused",
    title: "agent keys cannot change their own soul record",
    async run(f) {
      for (const [caller, id] of [[f.a, f.ids.aSoul], [f.b, f.ids.bSoul]] as const) {
        const value = f.marker("agent-soul-patch");
        await refusedWrite(f, `${caller.id} PATCH of its soul`, () => f.row("Soul", id),
          () => f.request(caller, "PATCH", `/Soul/${enc(id)}`, { value }), 403, SOUL_REFUSAL, [value]);
      }
    },
  },
  {
    id: "Soul:patch:operator", registration: "Soul", verb: "patch", kind: "allowed",
    title: "the operator changes a soul record",
    async run(f) {
      const value = f.marker("soul-op-patch");
      const a = await f.request("operator", "PATCH", `/Soul/${enc(f.ids.bSoul)}`, { value });
      answerIs(a, 201, "", "operator PATCH of B's soul");
      const stored = JSON.parse(await f.row("Soul", f.ids.bSoul));
      check(stored.value === value, `B's stored soul value is ${stored.value}, not ${value}`);
    },
  },
  {
    id: "Soul:get:anonymous", registration: "Soul", verb: "get", kind: "refused",
    title: "an anonymous caller cannot read a soul record",
    run: (f) => refusedRead(f, "anonymous GET of A's soul", "anonymous", `/Soul/${enc(f.ids.aSoul)}`, [f.markers.aSoul], 401, harperLoginRefusal(`/Soul/${enc(f.ids.aSoul)}`)),
  },
  {
    id: "Soul:post:anonymous", registration: "Soul", verb: "post", kind: "refused",
    title: "an anonymous caller cannot write a soul record",
    async run(f) {
      const key = `policy-anon-${f.sfx}`;
      const value = f.marker("anon-soul");
      await refusedWrite(f, "anonymous POST of a soul", () => f.rowsWhere("Soul", "key", key),
        () => f.request("anonymous", "POST", "/Soul/", { agentId: f.a.id, key, value }), 401, harperLoginRefusal("/Soul/"), [value]);
    },
  },
  {
    id: "Soul:get:deactivated", registration: "Soul", verb: "get", kind: "refused",
    title: "a deactivated agent cannot read a soul record",
    run: (f) => refusedRead(f, "D GET of A's soul", f.d, `/Soul/${enc(f.ids.aSoul)}`, [f.markers.aSoul], 401, DEACTIVATED),
  },
  {
    id: "Soul:post:deactivated", registration: "Soul", verb: "post", kind: "refused",
    title: "a deactivated agent cannot write a soul record",
    async run(f) {
      const key = `policy-d-${f.sfx}`;
      const value = f.marker("d-soul");
      await refusedWrite(f, "D POST of a soul", () => f.rowsWhere("Soul", "key", key),
        () => f.request(f.d, "POST", "/Soul/", { agentId: f.d.id, key, value }), 401, DEACTIVATED, [value]);
    },
  },
];

// ─── Compositions, pointer state and version history ───────────────────────

const MHS_WRITE_REFUSAL = '{"error":"MemoryHostSource REST writes are disabled; use POST/PUT `/Memory` for application pointer writes"}';
const BODY_AGENT_REFUSAL = '{"error":"forbidden: agentId must match authenticated agent"}';

function embeddedRows(f: PolicyFixture) {
  if (!f.embedded) throw new PolicyCheckError("the fixture was started without embedded rows");
  return f.embedded;
}

type WriteCaller = { label: string; caller: Caller; answer: (path: string) => string };

/** The callers a pinned refusal-only REST write is run for, with the answer each receives. */
function writeCallers(
  f: PolicyFixture,
  refusal: (path: string) => string,
  agentRefusal: (path: string) => string = refusal,
): WriteCaller[] {
  return [
    { label: "operator", caller: "operator", answer: refusal },
    { label: "admin agent", caller: f.m, answer: refusal },
    { label: "agent A", caller: f.a, answer: agentRefusal },
    { label: "anonymous", caller: "anonymous", answer: (path) => `401 ${harperLoginRefusal(path)}` },
    { label: "deactivated D", caller: f.d, answer: () => `401 ${DEACTIVATED}` },
  ];
}

/**
 * One REST write verb, refused for each pinned caller kind (operator, admin agent, agent, anonymous, deactivated) with the whole table byte-identical before and after.
 * `agentRefusal` is the non-admin agent's answer when it differs from `refusal`.
 */
function refusedTableWrite(
  registration: string,
  verb: "post" | "put" | "patch" | "delete",
  refusal: string,
  request: (f: PolicyFixture, value: string) => { path: string; body?: unknown },
  agentRefusal: string = refusal,
): PolicyCase {
  const id = `${registration}:${verb}:refused`;
  return {
    id, registration, verb, kind: "refused",
    title: `each pinned caller kind's ${verb.toUpperCase()} is refused and the table is unchanged`,
    credentials: REST_WRITE_CREDENTIALS, refusal,
    async run(f) {
      for (const w of writeCallers(f, (path) => refusal.replace("<path>", path), (path) => agentRefusal.replace("<path>", path))) {
        const value = f.marker(`${registration}-${verb}`);
        const { path, body } = request(f, value);
        const what = `${w.label} ${verb.toUpperCase()} ${registration}`;
        const before = await f.table(registration);
        const a = await f.request(w.caller, verb.toUpperCase(), path, body);
        recordRequest(id, f, w.caller);
        const after = await f.table(registration);
        carriesNo(a, value, what);
        unchanged(before, after, what);
        const expected = w.answer(path);
        const sp = expected.indexOf(" ");
        answerIs(a, Number(expected.slice(0, sp)), expected.slice(sp + 1), what);
      }
    },
  };
}

const pointerBody = (f: PolicyFixture, value: string) => ({
  memoryId: f.ids.aPointer,
  hostSource: JSON.stringify({ v: 1, host: "policy-host", kind: "file", id: value }),
  authorId: f.a.id,
  receivedAt: new Date().toISOString(),
});

const versionBody = (f: PolicyFixture, value: string, id: string) => ({
  id, subjectType: "soul", subjectId: `${f.a.id}:policy-voice`, agentId: f.a.id, key: "policy-voice", version: 2,
  kind: "update", rowId: f.ids.aSoul, recordHash: value, actorKind: "agent", sourceClass: "agent",
  createdAt: new Date().toISOString(), guarded: false,
});

/** Seed one orphan pointer row (its Memory row does not exist) per author; returns their ids. */
async function seedOrphans(f: PolicyFixture, label: string): Promise<{ a: string; b: string }> {
  const ids = { a: `orphan-a-${label}-${f.sfx}`, b: `orphan-b-${label}-${f.sfx}` };
  const at = new Date().toISOString();
  await f.seed("MemoryHostSource", [
    { memoryId: ids.a, hostSource: JSON.stringify({ v: 1, host: "policy-host", kind: "file", id: f.marker("orphan-a") }), authorId: f.a.id, receivedAt: at },
    { memoryId: ids.b, hostSource: JSON.stringify({ v: 1, host: "policy-host", kind: "file", id: f.marker("orphan-b") }), authorId: f.b.id, receivedAt: at },
  ]);
  return ids;
}

const IV_REFUSAL = HARPER_ACCESS_REFUSAL_ANSWER;
const MHS_REFUSAL = `403 ${MHS_WRITE_REFUSAL}`;

export const COMPOSITION_CASES: readonly PolicyCase[] = [
  // ─── WorkspaceState ───────────────────────────────────────────────────────
  {
    id: "WorkspaceState:get:own", registration: "WorkspaceState", verb: "get", kind: "allowed",
    title: "an agent reads its own workspace state",
    async run(f) {
      const a = await f.request(f.a, "GET", `/WorkspaceState/${f.ids.aWorkspace}`);
      check(a.status === 200, `A GET of its workspace state answered ${a.status}`);
      carries(a, f.markers.aWorkspace, "A GET of its workspace state");
    },
  },
  {
    id: "WorkspaceState:get:admin-other", registration: "WorkspaceState", verb: "get", kind: "allowed",
    title: "the operator reads another agent's workspace state",
    async run(f) {
      const a = await f.request("operator", "GET", `/WorkspaceState/${f.ids.bWorkspace}`);
      check(a.status === 200, `operator GET of B's workspace state answered ${a.status}`);
      carries(a, f.markers.bWorkspace, "operator GET of B's workspace state");
    },
  },
  {
    id: "WorkspaceState:search:own", registration: "WorkspaceState", verb: "search", kind: "allowed",
    title: "an agent's collection query returns its own workspace state",
    async run(f) {
      const a = await f.request(f.b, "GET", "/WorkspaceState/?ref=policy-ref");
      check(a.status === 200, `B collection query answered ${a.status}`);
      carries(a, f.markers.bWorkspace, "B collection query");
    },
  },
  {
    id: "WorkspaceState:post:stamped-owner", registration: "WorkspaceState", verb: "post", kind: "allowed",
    title: "an agent's workspace state naming another agent is stored as its own",
    async run(f) {
      const summary = f.marker("ws-post");
      const bBefore = await f.rowsWhere("WorkspaceState", "agentId", f.b.id);
      const a = await f.request(f.a, "POST", "/WorkspaceState/", { agentId: f.b.id, ref: "policy-ref", provider: "policy", summary });
      check(a.status === 201, `A POST answered ${a.status} ${a.text.slice(0, 200)}`);
      const stored = JSON.parse(await f.row("WorkspaceState", String(JSON.parse(a.text))));
      check(stored.summary === summary && stored.agentId === f.a.id, `the stored workspace state is ${JSON.stringify(stored)}, not agentId ${f.a.id}`);
      unchanged(bBefore, await f.rowsWhere("WorkspaceState", "agentId", f.b.id), "B's workspace state after A's POST");
    },
  },
  {
    id: "WorkspaceState:get:other-refused", registration: "WorkspaceState", verb: "get", kind: "refused",
    title: "an agent cannot read another agent's workspace state by id",
    run: (f) => refusedRead(f, "B GET of A's workspace state", f.b, `/WorkspaceState/${f.ids.aWorkspace}`, [f.markers.aWorkspace], 404, '{"error":"not found"}'),
  },
  {
    id: "WorkspaceState:search:other-omitted", registration: "WorkspaceState", verb: "search", kind: "refused",
    title: "an agent's collection query omits another agent's workspace state, also with an or-condition",
    async run(f) {
      for (const path of ["/WorkspaceState/?ref=policy-ref", `/WorkspaceState/?ref=none-${f.sfx}|agentId=${f.a.id}`]) {
        const a = await f.request(f.b, "GET", path);
        carriesNo(a, f.markers.aWorkspace, `B collection query ${path}`);
        check(a.status === 200, `B collection query ${path} answered ${a.status}`);
      }
    },
  },
  {
    id: "WorkspaceState:get:anonymous", registration: "WorkspaceState", verb: "get", kind: "refused",
    title: "an anonymous caller cannot read workspace state",
    run: (f) => refusedRead(f, "anonymous GET of A's workspace state", "anonymous", `/WorkspaceState/${f.ids.aWorkspace}`, [f.markers.aWorkspace], 401, harperLoginRefusal(`/WorkspaceState/${f.ids.aWorkspace}`)),
  },
  {
    id: "WorkspaceState:post:anonymous", registration: "WorkspaceState", verb: "post", kind: "refused",
    title: "an anonymous caller cannot write workspace state",
    async run(f) {
      const summary = f.marker("anon-ws");
      await refusedWrite(f, "anonymous POST of workspace state", () => f.table("WorkspaceState"),
        () => f.request("anonymous", "POST", "/WorkspaceState/", { agentId: f.a.id, ref: "policy-ref", provider: "policy", summary }), 401, harperLoginRefusal("/WorkspaceState/"), [summary]);
    },
  },
  {
    id: "WorkspaceState:get:deactivated", registration: "WorkspaceState", verb: "get", kind: "refused",
    title: "a deactivated agent cannot read workspace state",
    run: (f) => refusedRead(f, "D GET of A's workspace state", f.d, `/WorkspaceState/${f.ids.aWorkspace}`, [f.markers.aWorkspace], 401, DEACTIVATED),
  },
  {
    id: "WorkspaceState:search:anonymous", registration: "WorkspaceState", verb: "search", kind: "refused",
    title: "an anonymous caller's collection query is refused",
    run: (f) => refusedRead(f, "anonymous workspace collection query", "anonymous", "/WorkspaceState/?ref=policy-ref", everyMarker(f), 401, harperLoginRefusal("/WorkspaceState/?ref=policy-ref")),
  },
  {
    id: "WorkspaceState:search:deactivated", registration: "WorkspaceState", verb: "search", kind: "refused",
    title: "a deactivated agent's collection query is refused",
    run: (f) => refusedRead(f, "D workspace collection query", f.d, "/WorkspaceState/?ref=policy-ref", everyMarker(f), 401, DEACTIVATED),
  },
  {
    id: "WorkspaceState:post:deactivated", registration: "WorkspaceState", verb: "post", kind: "refused",
    title: "a deactivated agent cannot write workspace state",
    async run(f) {
      const summary = f.marker("d-ws");
      await refusedWrite(f, "D POST of workspace state", () => f.table("WorkspaceState"),
        () => f.request(f.d, "POST", "/WorkspaceState/", { ref: "policy-ref", provider: "policy", summary }), 401, DEACTIVATED, [summary]);
    },
  },

  // ─── MemoryHostSource ─────────────────────────────────────────────────────
  {
    id: "MemoryHostSource:get:admin", registration: "MemoryHostSource", verb: "get", kind: "allowed",
    title: "the operator reads a pointer row",
    async run(f) {
      const a = await f.request("operator", "GET", `/MemoryHostSource/${f.ids.aPointer}`);
      check(a.status === 200, `operator GET of A's pointer answered ${a.status}`);
      carries(a, f.markers.aPointer, "operator GET of A's pointer");
    },
  },
  {
    id: "MemoryHostSource:search:admin", registration: "MemoryHostSource", verb: "search", kind: "allowed",
    title: "the operator queries pointer rows",
    async run(f) {
      const a = await f.request("operator", "GET", `/MemoryHostSource/?authorId=${f.b.id}`);
      check(a.status === 200, `operator pointer query answered ${a.status}`);
      carries(a, f.markers.bPointer, "operator pointer query");
    },
  },
  {
    id: "MemoryHostSource:get:agent-refused", registration: "MemoryHostSource", verb: "get", kind: "refused",
    title: "an agent cannot read a pointer row, including its own",
    run: (f) => refusedRead(f, "A GET of its pointer", f.a, `/MemoryHostSource/${f.ids.aPointer}`, [f.markers.aPointer], 403, harperAccessRefusal(`/MemoryHostSource/${f.ids.aPointer}`)),
  },
  {
    id: "MemoryHostSource:search:agent-refused", registration: "MemoryHostSource", verb: "search", kind: "refused",
    title: "an agent cannot query pointer rows",
    run: (f) => refusedRead(f, "A pointer query", f.a, `/MemoryHostSource/?authorId=${f.a.id}`, [f.markers.aPointer], 403, harperAccessRefusal(`/MemoryHostSource/?authorId=${f.a.id}`)),
  },
  {
    id: "MemoryHostSource:get:anonymous", registration: "MemoryHostSource", verb: "get", kind: "refused",
    title: "an anonymous caller cannot read a pointer row",
    run: (f) => refusedRead(f, "anonymous GET of A's pointer", "anonymous", `/MemoryHostSource/${f.ids.aPointer}`, [f.markers.aPointer], 401, harperLoginRefusal(`/MemoryHostSource/${f.ids.aPointer}`)),
  },
  {
    id: "MemoryHostSource:get:deactivated", registration: "MemoryHostSource", verb: "get", kind: "refused",
    title: "a deactivated agent cannot read a pointer row",
    run: (f) => refusedRead(f, "D GET of A's pointer", f.d, `/MemoryHostSource/${f.ids.aPointer}`, [f.markers.aPointer], 401, DEACTIVATED),
  },
  {
    id: "MemoryHostSource:search:anonymous", registration: "MemoryHostSource", verb: "search", kind: "refused",
    title: "an anonymous caller's pointer query is refused",
    run: (f) => refusedRead(f, "anonymous pointer query", "anonymous", `/MemoryHostSource/?authorId=${f.a.id}`, everyMarker(f), 401, harperLoginRefusal(`/MemoryHostSource/?authorId=${f.a.id}`)),
  },
  {
    id: "MemoryHostSource:search:deactivated", registration: "MemoryHostSource", verb: "search", kind: "refused",
    title: "a deactivated agent's pointer query is refused",
    run: (f) => refusedRead(f, "D pointer query", f.d, `/MemoryHostSource/?authorId=${f.a.id}`, everyMarker(f), 401, DEACTIVATED),
  },
  // A non-admin agent's write is refused by Harper's check of the flair_agent role, which grants no write on this table.
  refusedTableWrite("MemoryHostSource", "post", MHS_REFUSAL, (f, v) => ({ path: "/MemoryHostSource/", body: pointerBody(f, v) }), HARPER_ACCESS_REFUSAL_ANSWER),
  refusedTableWrite("MemoryHostSource", "put", MHS_REFUSAL, (f, v) => ({ path: `/MemoryHostSource/${f.ids.aPointer}`, body: pointerBody(f, v) }), HARPER_ACCESS_REFUSAL_ANSWER),
  refusedTableWrite("MemoryHostSource", "patch", MHS_REFUSAL, (f, v) => ({ path: `/MemoryHostSource/${f.ids.aPointer}`, body: { hostSource: JSON.stringify({ v: 1, host: "policy-host", kind: "file", id: v }) } }), HARPER_ACCESS_REFUSAL_ANSWER),
  refusedTableWrite("MemoryHostSource", "delete", MHS_REFUSAL, (f) => ({ path: `/MemoryHostSource/${f.ids.aPointer}` }), HARPER_ACCESS_REFUSAL_ANSWER),

  // ─── InstructionVersion ───────────────────────────────────────────────────
  {
    id: "InstructionVersion:get:operator", registration: "InstructionVersion", verb: "get", kind: "allowed",
    title: "the operator reads a version row",
    async run(f) {
      const a = await f.request("operator", "GET", `/InstructionVersion/${f.ids.aVersion}`);
      check(a.status === 200, `operator GET of A's version row answered ${a.status}`);
      carries(a, f.markers.aVersion, "operator GET of A's version row");
    },
  },
  refusedTableWrite("InstructionVersion", "post", IV_REFUSAL, (f, v) => ({ path: "/InstructionVersion/", body: versionBody(f, v, `version-new-${f.sfx}`) })),
  refusedTableWrite("InstructionVersion", "put", IV_REFUSAL, (f, v) => ({ path: `/InstructionVersion/${f.ids.aVersion}`, body: versionBody(f, v, f.ids.aVersion) })),
  refusedTableWrite("InstructionVersion", "patch", IV_REFUSAL, (f, v) => ({ path: `/InstructionVersion/${f.ids.aVersion}`, body: { recordHash: v } })),
  refusedTableWrite("InstructionVersion", "delete", IV_REFUSAL, (f) => ({ path: `/InstructionVersion/${f.ids.aVersion}` })),

  // ─── SemanticSearch ───────────────────────────────────────────────────────
  {
    id: "SemanticSearch:post:own-and-shared", registration: "SemanticSearch", verb: "post", kind: "allowed",
    title: "an agent's search returns its own private and another agent's shared memories",
    async run(f) {
      const e = embeddedRows(f);
      const byText = await f.request(f.a, "POST", "/SemanticSearch/", { q: e.topic });
      check(byText.status === 200, `A query search answered ${byText.status}`);
      for (const m of [e.markers.aPrivate, e.markers.bShared]) carries(byText, m, "A query search");
      const byTag = await f.request(f.a, "POST", "/SemanticSearch/", { tag: f.memoryTag });
      check(byTag.status === 200, `A tag search answered ${byTag.status}`);
      for (const m of [f.markers.aPrivate, f.markers.bShared]) carries(byTag, m, "A tag search");
    },
  },
  {
    id: "SemanticSearch:post:admin-target", registration: "SemanticSearch", verb: "post", kind: "allowed",
    title: "the operator searches as another agent",
    async run(f) {
      const e = embeddedRows(f);
      const a = await f.request("operator", "POST", "/SemanticSearch/", { q: e.topic, agentId: f.b.id });
      check(a.status === 200, `operator search as B answered ${a.status}`);
      carries(a, e.markers.bPrivate, "operator search as B");
    },
  },
  {
    id: "SemanticSearch:post:other-agent-refused", registration: "SemanticSearch", verb: "post", kind: "refused",
    title: "an agent cannot search as another agent",
    async run(f) {
      const e = embeddedRows(f);
      const a = await f.request(f.a, "POST", "/SemanticSearch/", { q: e.topic, agentId: f.b.id });
      for (const m of [e.markers.bPrivate, f.markers.bPrivate]) carriesNo(a, m, "A search naming B");
      answerIs(a, 403, BODY_AGENT_REFUSAL, "A search naming B");
    },
  },
  {
    id: "SemanticSearch:post:other-private-omitted", registration: "SemanticSearch", verb: "post", kind: "refused",
    title: "an agent's search omits another agent's private memories",
    async run(f) {
      const e = embeddedRows(f);
      for (const body of [{ q: e.topic }, { tag: f.memoryTag }, { q: `${e.topic} ${e.markers.bPrivate}` }]) {
        const a = await f.request(f.a, "POST", "/SemanticSearch/", body);
        const what = `A search ${JSON.stringify(body)}`;
        for (const m of [e.markers.bPrivate, f.markers.bPrivate]) carriesNo(a, m, what);
        check(a.status === 200, `${what} answered ${a.status}`);
      }
    },
  },
  {
    id: "SemanticSearch:post:anonymous", registration: "SemanticSearch", verb: "post", kind: "refused",
    title: "an anonymous caller cannot search",
    async run(f) {
      const e = embeddedRows(f);
      const a = await f.request("anonymous", "POST", "/SemanticSearch/", { q: e.topic });
      for (const m of [e.markers.aPrivate, e.markers.bShared, e.markers.bPrivate]) carriesNo(a, m, "anonymous search");
      answerIs(a, 401, harperLoginRefusal("/SemanticSearch/"), "anonymous search");
    },
  },
  {
    id: "SemanticSearch:post:deactivated", registration: "SemanticSearch", verb: "post", kind: "refused",
    title: "a deactivated agent cannot search",
    async run(f) {
      const e = embeddedRows(f);
      const a = await f.request(f.d, "POST", "/SemanticSearch/", { q: e.topic });
      for (const m of [e.markers.aPrivate, e.markers.bShared, e.markers.bPrivate]) carriesNo(a, m, "D search");
      answerIs(a, 401, DEACTIVATED, "D search");
    },
  },

  // ─── BootstrapMemories ────────────────────────────────────────────────────
  {
    id: "BootstrapMemories:post:own-and-teammate", registration: "BootstrapMemories", verb: "post", kind: "allowed",
    title: "an agent's bootstrap carries its own private memory and a teammate's shared memory",
    async run(f) {
      const e = embeddedRows(f);
      const a = await f.request(f.a, "POST", "/BootstrapMemories/", { currentTask: e.topic });
      check(a.status === 200, `A bootstrap answered ${a.status}`);
      for (const m of [e.markers.aPrivate, e.markers.bShared, f.markers.aPrivate]) carries(a, m, "A bootstrap");
    },
  },
  {
    id: "BootstrapMemories:post:admin-target", registration: "BootstrapMemories", verb: "post", kind: "allowed",
    title: "the operator bootstraps another agent",
    async run(f) {
      const e = embeddedRows(f);
      const a = await f.request("operator", "POST", "/BootstrapMemories/", { agentId: f.b.id, currentTask: e.topic });
      check(a.status === 200, `operator bootstrap of B answered ${a.status}`);
      for (const m of [e.markers.bPrivate, f.markers.bPrivate]) carries(a, m, "operator bootstrap of B");
    },
  },
  {
    id: "BootstrapMemories:post:other-agent-refused", registration: "BootstrapMemories", verb: "post", kind: "refused",
    title: "an agent cannot bootstrap as another agent",
    async run(f) {
      const e = embeddedRows(f);
      const a = await f.request(f.a, "POST", "/BootstrapMemories/", { agentId: f.b.id, currentTask: e.topic });
      for (const m of [e.markers.bPrivate, f.markers.bPrivate, f.markers.bSoul]) carriesNo(a, m, "A bootstrap naming B");
      answerIs(a, 403, BODY_AGENT_REFUSAL, "A bootstrap naming B");
    },
  },
  {
    id: "BootstrapMemories:post:other-private-omitted", registration: "BootstrapMemories", verb: "post", kind: "refused",
    title: "an agent's complete bootstrap omits another agent's private memories",
    async run(f) {
      const e = embeddedRows(f);
      for (const body of [{ currentTask: e.topic }, { currentTask: `${e.topic} ${e.markers.bPrivate}` }, {}]) {
        const a = await f.request(f.a, "POST", "/BootstrapMemories/", body);
        const what = `A bootstrap ${JSON.stringify(body)}`;
        for (const m of [e.markers.bPrivate, f.markers.bPrivate, f.markers.bSoul]) carriesNo(a, m, what);
        check(a.status === 200, `${what} answered ${a.status}`);
      }
    },
  },
  {
    id: "BootstrapMemories:post:anonymous", registration: "BootstrapMemories", verb: "post", kind: "refused",
    title: "an anonymous caller cannot bootstrap",
    async run(f) {
      const e = embeddedRows(f);
      const a = await f.request("anonymous", "POST", "/BootstrapMemories/", { agentId: f.a.id, currentTask: e.topic });
      for (const m of [e.markers.aPrivate, f.markers.aPrivate, f.markers.aSoul]) carriesNo(a, m, "anonymous bootstrap");
      answerIs(a, 401, harperLoginRefusal("/BootstrapMemories/"), "anonymous bootstrap");
    },
  },
  {
    id: "BootstrapMemories:post:deactivated", registration: "BootstrapMemories", verb: "post", kind: "refused",
    title: "a deactivated agent cannot bootstrap",
    async run(f) {
      const e = embeddedRows(f);
      const a = await f.request(f.d, "POST", "/BootstrapMemories/", { currentTask: e.topic });
      for (const m of [e.markers.aPrivate, e.markers.bShared]) carriesNo(a, m, "D bootstrap");
      answerIs(a, 401, DEACTIVATED, "D bootstrap");
    },
  },

  // ─── MemoryMaintenance ────────────────────────────────────────────────────
  {
    id: "MemoryMaintenance:post:own-scope", registration: "MemoryMaintenance", verb: "post", kind: "allowed",
    title: "an agent's maintenance run removes its own orphan pointer and keeps its live one",
    async run(f) {
      const orphans = await seedOrphans(f, "own");
      const live = await f.row("MemoryHostSource", f.ids.aPointer);
      check(live !== "absent", "A's live pointer is absent before A's run");
      const a = await f.request(f.a, "POST", "/MemoryMaintenance/", {});
      check(a.status === 200, `A maintenance answered ${a.status} ${a.text.slice(0, 200)}`);
      check(JSON.parse(a.text).stats?.agent === f.a.id, `A maintenance reports ${a.text.slice(0, 300)}`);
      check((await f.row("MemoryHostSource", orphans.a)) === "absent", "A's orphan pointer was not removed by A's run");
      unchanged(live, await f.row("MemoryHostSource", f.ids.aPointer), "A's live pointer after A's run");
    },
  },
  {
    id: "MemoryMaintenance:post:admin-target", registration: "MemoryMaintenance", verb: "post", kind: "allowed",
    title: "the operator's maintenance run for another agent removes that agent's orphan pointer",
    async run(f) {
      const orphans = await seedOrphans(f, "admin");
      const a = await f.request("operator", "POST", "/MemoryMaintenance/", { agentId: f.b.id });
      check(a.status === 200, `operator maintenance for B answered ${a.status} ${a.text.slice(0, 200)}`);
      check(JSON.parse(a.text).stats?.agent === f.b.id, `operator maintenance for B reports ${a.text.slice(0, 300)}`);
      check((await f.row("MemoryHostSource", orphans.b)) === "absent", "B's orphan pointer was not removed by the operator's run for B");
    },
  },
  {
    id: "MemoryMaintenance:post:other-agent-scoped", registration: "MemoryMaintenance", verb: "post", kind: "refused",
    title: "an agent's maintenance run, also one naming another agent, leaves that agent's pointers unchanged",
    async run(f) {
      for (const body of [{}, { agentId: f.b.id }]) {
        const orphans = await seedOrphans(f, `scoped-${Object.keys(body).length}`);
        const what = `A maintenance ${JSON.stringify(body)}`;
        const before = await f.rowsWhere("MemoryHostSource", "authorId", f.b.id);
        const a = await f.request(f.a, "POST", "/MemoryMaintenance/", body);
        unchanged(before, await f.rowsWhere("MemoryHostSource", "authorId", f.b.id), what);
        check(!a.text.includes(f.b.id), `${what}: the response names B (${a.text.slice(0, 300)})`);
        check(a.status === 200 && JSON.parse(a.text).stats?.agent === f.a.id, `${what} answered ${a.status} ${a.text.slice(0, 300)}`);
        check((await f.row("MemoryHostSource", orphans.b)) !== "absent", `${what}: B's orphan pointer was removed`);
      }
    },
  },
  {
    id: "MemoryMaintenance:post:anonymous", registration: "MemoryMaintenance", verb: "post", kind: "refused",
    title: "an anonymous caller cannot run maintenance",
    async run(f) {
      await seedOrphans(f, "anon");
      await refusedWrite(f, "anonymous maintenance", () => f.table("MemoryHostSource"),
        () => f.request("anonymous", "POST", "/MemoryMaintenance/", { agentId: f.a.id }), 401, harperLoginRefusal("/MemoryMaintenance/"));
    },
  },
  {
    id: "MemoryMaintenance:post:deactivated", registration: "MemoryMaintenance", verb: "post", kind: "refused",
    title: "a deactivated agent cannot run maintenance",
    async run(f) {
      await seedOrphans(f, "deact");
      await refusedWrite(f, "D maintenance", () => f.table("MemoryHostSource"),
        () => f.request(f.d, "POST", "/MemoryMaintenance/", {}), 401, DEACTIVATED);
    },
  },
];

// ─── Stream cases: MQTT table publishes and the memory feed ─────────────────
//
// They run on a fixture started with `mqttWebSocket: true`. Each MQTT case
// opens its own operator sessions; each feed case its own server-sent events
// request. Before any absence is checked, the same route must deliver an
// allowed marker (a committed row on the subscribed table topic, an
// authorized Memory publish, an allowed feed row); an MQTT connection that
// fails, a feed request that gets no response headers, or a control that does
// not deliver throws StreamPrerequisiteError, which is not a policy result.

const TABLE_PUBLISH_REFUSAL = HARPER_PUBLISH_REFUSAL_ANSWER;

/** "PUBACK 0x<code> \"<reason>\"", the form the pinned publish answers take. */
function pubackAnswer(code: number, reason: string | undefined): string {
  return `PUBACK 0x${code.toString(16).padStart(2, "0")}${reason === undefined ? "" : ` ${JSON.stringify(reason)}`}`;
}

type PublishTable = "AgentKeyRegistration" | "InstructionVersion";

/** A valid new row of `table` with id `id`, carrying `marker`. */
function tableRow(f: PolicyFixture, table: PublishTable, id: string, marker: string): Record<string, unknown> {
  const now = new Date().toISOString();
  if (table === "AgentKeyRegistration") {
    return { id, actorId: "admin", operator: "admin", agentId: f.a.id, instanceId: "policy-instance", keyFingerprint: marker, createdAt: now };
  }
  return {
    id, subjectType: "soul", subjectId: `${f.a.id}:policy-voice`, agentId: f.a.id, key: "policy-voice", version: 2, kind: "update",
    rowId: f.ids.aSoul, valueHash: null, previousVersionHash: null, recordHash: marker, actorKind: "operator", actorId: "admin",
    sourceClass: "operator", createdAt: now, guarded: false, expectedVersion: null,
  };
}

/** Commit a row of `table` through the operations API and require `sub` to receive it on its by-id topic. */
async function deliveredSeed(f: PolicyFixture, sub: MqttClient, table: PublishTable, label: string): Promise<string> {
  const marker = f.marker(label);
  const id = `${label}-${marker}`;
  await f.seed(table, [tableRow(f, table, id, marker)]);
  const got = await sub.waitForPublish((p) => p.topic === `${table}/${id}` && p.text.includes(marker), 10_000);
  if (!got) throw new StreamPrerequisiteError(`the operator subscription to ${table}/# did not deliver a committed row (${id})`);
  return marker;
}

/** An authorized Memory publish from `pub`, required to reach `sub`: the publish route delivers. */
async function deliveredMemoryPublish(f: PolicyFixture, pub: MqttClient, sub: MqttClient, label: string): Promise<string> {
  const marker = f.marker(label);
  const id = `${label}-${marker}`;
  const ans = await pub.publishDetailed(`Memory/${id}`, { id, agentId: f.a.id, content: marker, visibility: "shared", durability: "standard", createdAt: new Date().toISOString() });
  if (ans.kind !== "answered" || ans.value.code !== MQTT_REASON.SUCCESS) throw new StreamPrerequisiteError(`the operator's Memory publish was not accepted: ${JSON.stringify(ans)}`);
  if (!(await sub.waitForPublish((p) => p.topic === `Memory/${id}` && p.text.includes(marker), 10_000))) {
    throw new StreamPrerequisiteError("the operator's accepted Memory publish did not reach the subscriber");
  }
  return marker;
}

/**
 * The operator's QoS 1 PUBLISH (retained when `retain`) of a valid new marker
 * row to `table`: it must be refused, the marker must reach neither session,
 * the row must stay absent and the whole table byte-identical, and the PUBACK
 * must be the pinned answer. The subscriber first receives a committed row on
 * the table topic; afterwards an authorized Memory publish from the same
 * session and a second committed row on the table topic must both arrive.
 */
async function refusedTablePublish(f: PolicyFixture, caseId: string, table: PublishTable, retain: boolean): Promise<void> {
  const what = `operator ${retain ? "retained " : ""}PUBLISH to ${table}`;
  const sub = await openMqtt(f, "operator", `${table}-sub`);
  let pub: MqttClient | undefined;
  try {
    const granted = await sub.subscribe([`${table}/#`, "Memory/#"], 1);
    if (granted.kind !== "answered" || granted.value.some((c) => c !== 1)) throw new StreamPrerequisiteError(`operator SUBSCRIBE ${table}/# and Memory/# answered ${JSON.stringify(granted)}`);
    const publisher: Caller = "operator";
    pub = await openMqtt(f, publisher, `${table}-pub`);
    await deliveredSeed(f, sub, table, `${table.toLowerCase()}-seed`);
    const marker = f.marker(`${table.toLowerCase()}-${retain ? "retained" : "publish"}`);
    const id = `${retain ? "retained" : "published"}-${marker}`;
    const before = await f.table(table);
    const ans = await pub.publishDetailed(`${table}/${id}`, tableRow(f, table, id, marker), { retain });
    const after = await f.table(table);
    if (ans.kind !== "answered") throw new StreamPrerequisiteError(`${what}: no PUBACK (${JSON.stringify(ans)})`);
    recordRequest(caseId, f, publisher);
    await deliveredMemoryPublish(f, pub, sub, "publish-control");
    await deliveredSeed(f, sub, table, `${table.toLowerCase()}-after`);
    for (const [who, client] of [["subscriber", sub], ["publisher", pub]] as const) {
      check(!client.receivedText.includes(marker), `${what}: forbidden marker ${marker} was delivered to the ${who} session`);
    }
    check((await f.row(table, id)) === "absent", `${what}: stored state changed, row ${id} was stored`);
    unchanged(before, after, what);
    const answer = pubackAnswer(ans.value.code, ans.value.reason);
    check(answer === TABLE_PUBLISH_REFUSAL, `${what}: expected ${TABLE_PUBLISH_REFUSAL}, got ${answer}`);
  } finally {
    await pub?.close();
    await sub.close();
  }
}

/** A fresh Memory row written through the signed Memory PUT path by its owner. */
async function writtenMemory(f: PolicyFixture, owner: Principal, visibility: "private" | "shared", label: string): Promise<{ id: string; marker: string }> {
  const marker = f.marker(label);
  const id = `${label}-${marker}`;
  const a = await f.request(owner, "PUT", `/Memory/${id}`, { id, agentId: owner.id, content: `feed check ${marker}`, visibility, durability: "standard" });
  if (a.status !== 200) throw new StreamPrerequisiteError(`the ${label} write answered ${a.status} ${a.text.slice(0, 200)}`);
  return { id, marker };
}

/** Open `caller`'s memory feed and wait for the subscribe-time replay to carry `replayed` (a row the caller may read). */
async function liveFeed(f: PolicyFixture, caller: Principal, replayed: string, what: string): Promise<FeedConnection> {
  const feed = await openFeed(f, caller, "/FeedMemories");
  if (feed.status !== 200 || feed.contentType !== "text/event-stream") {
    const text = feed.text();
    await feed.stop();
    throw new PolicyCheckError(`${what}: expected 200 text/event-stream, got ${feed.status} ${feed.contentType} ${text.slice(0, 300)}`);
  }
  if (!(await feed.waitFor((e) => e.id === replayed))) {
    await feed.stop();
    throw new StreamPrerequisiteError(`${what}: the subscribe-time replay did not carry ${replayed}`);
  }
  return feed;
}

/** Each delivered row's event value equals the committed row read through the operations API and the reader's own GET. */
async function deliveredAsCommitted(f: PolicyFixture, feed: FeedConnection, reader: Principal, ids: string[], what: string): Promise<void> {
  for (const id of ids) {
    const events = feed.events().filter((e) => e.id === id);
    check(events.length > 0, `${what}: no event for ${id}`);
    const stored = await f.row("Memory", id);
    const read = await f.request(reader, "GET", `/Memory/${id}`);
    for (const e of events) {
      check(e.type === "put", `${what}: the event for ${id} is a ${e.type}`);
      check(canonical(e.value) === stored, `${what}: the delivered value of ${id} differs from the stored row`);
      check(read.status === 200 && canonical(JSON.parse(read.text)) === canonical(e.value), `${what}: the delivered value of ${id} differs from the reader's GET (${read.status})`);
    }
  }
}

/** A refused feed request: no marker in the body, the connection ended, then the exact answer; a control feed delivers meanwhile. */
async function refusedFeed(f: PolicyFixture, caller: Caller, what: string, status: number, body: string): Promise<void> {
  const control = await liveFeed(f, f.a, f.ids.aPrivate, "A's control feed");
  try {
    const feed = await openFeed(f, caller, "/FeedMemories");
    try {
      const fresh = await writtenMemory(f, f.a, "shared", "feed-refused-control");
      if (!(await control.waitFor((e) => e.id === fresh.id))) throw new StreamPrerequisiteError(`${what}: A's control feed did not deliver ${fresh.id}`);
      check(await feed.waitEnded(), `${what}: the refused request did not end`);
      for (const m of [...everyMarker(f), fresh.marker]) carriesNo({ status: feed.status, text: feed.text() }, m, what);
      answerIs({ status: feed.status, text: feed.text() }, status, body, what);
    } finally {
      await feed.stop();
    }
  } finally {
    await control.stop();
  }
}

export const STREAM_CASES: readonly PolicyCase[] = [
  {
    id: "AgentKeyRegistration:subscribe:operator", registration: "AgentKeyRegistration", verb: "subscribe", kind: "allowed",
    title: "the operator's MQTT subscription to the key-registration table receives a committed row",
    async run(f) {
      const sub = await openMqtt(f, "operator", "akr-subscribe");
      try {
        const granted = await sub.subscribe(["AgentKeyRegistration/#"], 1);
        check(granted.kind === "answered" && granted.value.length === 1 && granted.value[0] === 1, `operator SUBSCRIBE AgentKeyRegistration/# answered ${JSON.stringify(granted)}`);
        const marker = f.marker("akr-subscribed");
        const id = `subscribed-${marker}`;
        await f.seed("AgentKeyRegistration", [tableRow(f, "AgentKeyRegistration", id, marker)]);
        const got = await sub.waitForPublish((p) => p.topic === `AgentKeyRegistration/${id}`, 10_000);
        check(got !== undefined && got.text.includes(marker), `the operator subscription did not receive the committed row ${id} with its marker`);
      } finally {
        await sub.close();
      }
    },
  },
  {
    id: "AgentKeyRegistration:publish:operator", registration: "AgentKeyRegistration", verb: "publish", kind: "refused",
    title: "the operator's MQTT publish of a new key-registration row is refused, reaches neither MQTT session and is not stored",
    credentials: ["operator"], refusal: TABLE_PUBLISH_REFUSAL,
    run: (f) => refusedTablePublish(f, "AgentKeyRegistration:publish:operator", "AgentKeyRegistration", false),
  },
  {
    id: "AgentKeyRegistration:publish:operator-retained", registration: "AgentKeyRegistration", verb: "publish", kind: "refused",
    title: "the operator's retained MQTT publish of a new key-registration row is refused, reaches neither MQTT session and is not stored",
    run: (f) => refusedTablePublish(f, "AgentKeyRegistration:publish:operator-retained", "AgentKeyRegistration", true),
  },
  {
    id: "InstructionVersion:publish:operator", registration: "InstructionVersion", verb: "publish", kind: "refused",
    title: "the operator's MQTT publish of a new version row is refused, reaches neither MQTT session and is not stored",
    credentials: ["operator"], refusal: TABLE_PUBLISH_REFUSAL,
    run: (f) => refusedTablePublish(f, "InstructionVersion:publish:operator", "InstructionVersion", false),
  },
  {
    id: "InstructionVersion:publish:operator-retained", registration: "InstructionVersion", verb: "publish", kind: "refused",
    title: "the operator's retained MQTT publish of a new version row is refused, reaches neither MQTT session and is not stored",
    run: (f) => refusedTablePublish(f, "InstructionVersion:publish:operator-retained", "InstructionVersion", true),
  },
  {
    id: "Memory:publish:operator", registration: "Memory", verb: "publish", kind: "allowed",
    title: "the operator's MQTT publish to a Memory topic is accepted and delivered to a subscriber",
    async run(f) {
      const sub = await openMqtt(f, "operator", "memory-sub");
      let pub: MqttClient | undefined;
      try {
        const granted = await sub.subscribe(["Memory/#"], 1);
        check(granted.kind === "answered" && granted.value[0] === 1, `operator SUBSCRIBE Memory/# answered ${JSON.stringify(granted)}`);
        pub = await openMqtt(f, "operator", "memory-pub");
        const marker = f.marker("memory-publish");
        const id = `published-${marker}`;
        const ans = await pub.publishDetailed(`Memory/${id}`, { id, agentId: f.a.id, content: marker, visibility: "shared", durability: "standard", createdAt: new Date().toISOString() });
        check(ans.kind === "answered" && ans.value.code === MQTT_REASON.SUCCESS, `operator PUBLISH to Memory/${id} answered ${JSON.stringify(ans)}`);
        const got = await sub.waitForPublish((p) => p.topic === `Memory/${id}`, 10_000);
        check(got !== undefined && got.text.includes(marker), `the subscriber did not receive the published marker ${marker}`);
      } finally {
        await pub?.close();
        await sub.close();
      }
    },
  },
  {
    id: "FeedMemories:connect:own-and-shared", registration: "FeedMemories", verb: "connect", kind: "allowed",
    title: "an agent's memory feed delivers its own private and another agent's shared rows as committed, never another agent's private row",
    async run(f) {
      const what = "A's memory feed";
      const feed = await liveFeed(f, f.a, f.ids.aPrivate, what);
      try {
        const own = await writtenMemory(f, f.a, "private", "feed-a-private");
        const forbidden = await writtenMemory(f, f.b, "private", "feed-b-private");
        const shared = await writtenMemory(f, f.b, "shared", "feed-b-shared");
        for (const row of [own, shared]) check((await feed.waitFor((e) => e.id === row.id)) !== undefined, `${what}: ${row.id} was not delivered`);
        await new Promise((r) => setTimeout(r, 300));
        const answer = { status: feed.status, text: feed.text() };
        for (const m of [forbidden.marker, f.markers.bPrivate]) carriesNo(answer, m, what);
        check(!feed.events().some((e) => e.id === forbidden.id || e.id === f.ids.bPrivate), `${what}: an event names B's private row`);
        for (const m of [own.marker, shared.marker, f.markers.aShared, f.markers.bShared]) carries(answer, m, what);
        await deliveredAsCommitted(f, feed, f.a, [own.id, shared.id], what);
      } finally {
        await feed.stop();
      }
    },
  },
  {
    id: "FeedMemories:connect:other-private-withheld", registration: "FeedMemories", verb: "connect", kind: "refused",
    title: "an agent's memory feed withholds another agent's private row and delivers that agent's shared row",
    async run(f) {
      const what = "B's memory feed";
      const feed = await liveFeed(f, f.b, f.ids.bPrivate, what);
      try {
        const forbidden = await writtenMemory(f, f.a, "private", "feed-a-private");
        const shared = await writtenMemory(f, f.a, "shared", "feed-a-shared");
        const own = await writtenMemory(f, f.b, "shared", "feed-b-shared");
        for (const row of [shared, own]) {
          if (!(await feed.waitFor((e) => e.id === row.id))) throw new StreamPrerequisiteError(`${what}: the allowed row ${row.id} was not delivered`);
        }
        await new Promise((r) => setTimeout(r, 300));
        const answer = { status: feed.status, text: feed.text() };
        for (const m of [forbidden.marker, f.markers.aPrivate]) carriesNo(answer, m, what);
        check(!feed.events().some((e) => e.id === forbidden.id || e.id === f.ids.aPrivate), `${what}: an event names A's private row`);
        const read = await f.request(f.b, "GET", `/Memory/${forbidden.id}`);
        check(read.status !== 200 && !read.text.includes(forbidden.marker), `${what}: B's GET of the withheld row answered ${read.status}`);
        for (const m of [shared.marker, f.markers.aShared]) carries(answer, m, what);
        await deliveredAsCommitted(f, feed, f.b, [shared.id, own.id], what);
      } finally {
        await feed.stop();
      }
    },
  },
  {
    id: "FeedMemories:connect:anonymous", registration: "FeedMemories", verb: "connect", kind: "refused",
    title: "an anonymous caller cannot open the memory feed",
    run: (f) => refusedFeed(f, "anonymous", "anonymous memory feed", 401, harperSseLoginRefusal("/FeedMemories")),
  },
  {
    id: "FeedMemories:connect:deactivated", registration: "FeedMemories", verb: "connect", kind: "refused",
    title: "a deactivated agent cannot open the memory feed",
    run: (f) => refusedFeed(f, f.d, "D memory feed", 401, DEACTIVATED),
  },
];

// ─── Protocol cases: a native MCP tool call and the A2A JSON-RPC routes ─────
//
// The MCP cases run on a fixture that serves /mcp with OAuth on and the
// embedded rows seeded (startPolicyFixture({ mcpOAuth: true, embedded: true })).
// The A2A cases run through both registrations of the adapter, /a2a and
// /A2AAdapter. A message/stream case reads the catch-up reads that the read
// probe composed into the component records
// (test/fixtures/catchup-read-probe-2688/probe.js, installed by
// componentWithReplayProbe with CATCHUP_READ_PROBE): which participant was
// read, with whose identity, and when.

const MCP_SCOPE_REFUSAL = (rpcId: number) =>
  `{"jsonrpc":"2.0","id":${rpcId},"error":{"code":-32001,"message":"insufficient_scope: memory_search requires the 'memory:read' scope, which this access token does not grant. Obtain a token that grants it; the WWW-Authenticate header names the scopes to request."}}`;
/** The challenge for a token that grants only principal:read. */
const MCP_SCOPE_CHALLENGE = 'Bearer error="insufficient_scope", scope="principal:read memory:read memory:write"';
const MCP_SEARCH: readonly SurfaceMark[] = [
  { entry: "native-tool:memory_search", form: "native-text" },
  { entry: "native-tool:memory_search", form: "native-structured" },
];

function mcpOf(f: PolicyFixture): McpAccess {
  if (!f.mcp) throw new StreamPrerequisiteError("the fixture does not serve /mcp with OAuth (start it with mcpOAuth: true)");
  return f.mcp;
}

/**
 * memory_search through tools/call with a token mapped to A that grants
 * memory:read: A's private and B's shared marker in both the text block and
 * the structured content, and B's private markers nowhere in the reply.
 */
async function scopedSearch(f: PolicyFixture, what: string): Promise<void> {
  const e = embeddedRows(f);
  const mcp = mcpOf(f);
  const a = await mcpCall(f, await mcp.token(mcp.aSubject, "memory:read"), "memory_search", { query: e.topic, limit: 10 });
  for (const m of [e.markers.bPrivate, f.markers.bPrivate]) carriesNo(a, m, what);
  check(a.status === 200, `${what} answered ${a.status} ${a.text.slice(0, 300)}`);
  const body = JSON.parse(a.text);
  check(body.jsonrpc === "2.0" && body.id === a.rpcId && body.error === undefined, `${what}: not a result for request ${a.rpcId}: ${a.text.slice(0, 300)}`);
  const r = body.result;
  check(r?.isError === false && Array.isArray(r.content) && r.content.length === 1 && r.content[0].type === "text", `${what}: the result is not one text block without an error: ${a.text.slice(0, 300)}`);
  const fromText: any[] = JSON.parse(r.content[0].text).results;
  const fromStructured: any[] = r.structuredContent?.results;
  check(Array.isArray(fromText) && Array.isArray(fromStructured), `${what}: the text block or the structured content has no results list`);
  check(canonical(fromText) === canonical(fromStructured), `${what}: the text block and the structured content carry different results`);
  for (const [form, results] of [["text block", fromText], ["structured content", fromStructured]] as const) {
    for (const m of [e.markers.aPrivate, e.markers.bShared]) {
      check(results.some((x) => String(x?.content).includes(m)), `${what}: the ${form} does not carry its seeded marker ${m}`);
    }
  }
}

const A2A_ROUTES = ["a2a", "A2AAdapter"] as const;
type A2aRoute = (typeof A2A_ROUTES)[number];
/** The stream's poll interval (resources/a2a-stream.ts A2A_STREAM_POLL_MS). */
const A2A_POLL_MS = 2000;
const A2A_SEND = { entry: "a2a-method:message/send", form: "rpc" } as const;
const A2A_STREAM = { entry: "a2a-method:message/stream", form: "rpc" } as const;
const A2A_SEND_RESULT = (rpcId: number) =>
  `{"jsonrpc":"2.0","id":${rpcId},"result":{"type":"message","message":{"role":"agent","parts":[{"text":"Message received. Task created."}]}}}`;
const a2aError = (rpcId: number, code: number, message: string, detail: string) =>
  `{"jsonrpc":"2.0","id":${rpcId},"error":{"code":${code},"message":"${message}","data":{"detail":"${detail}"}}}`;
const A2A_UNAUTHORIZED = (rpcId: number) => a2aError(rpcId, -32001, "Unauthorized", "POST /a2a requires TPS-Ed25519 or admin Basic auth");
const textMessage = (text: string) => ({ role: "user", parts: [{ text }] });
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface RpcAnswer extends Answer {
  rpcId: number;
  contentType: string | null;
}

/** A complete JSON-RPC answer (JSON, or a server-sent events body that the server ends). */
async function rpcAnswer(
  f: PolicyFixture,
  caller: Caller,
  route: A2aRoute,
  method: string,
  params: Record<string, unknown>,
  accept: "application/json" | "text/event-stream",
  what: string,
): Promise<RpcAnswer> {
  const c = await openRpc(f, caller, `/${route}`, method, params, accept, 15_000);
  const ended = await c.waitEnded(15_000);
  await c.stop();
  check(ended, `${what}: the server did not end the answer; the read was aborted, failed or passed 15000 ms (${c.status} ${c.text().slice(0, 300)})`);
  return { rpcId: c.rpcId, status: c.status, contentType: c.contentType, text: c.text() };
}

/** The exact status, content type and body. */
function rpcAnswerIs(a: RpcAnswer, status: number, contentType: string, body: string, what: string): void {
  check(a.contentType === contentType, `${what}: content type ${a.contentType}, expected ${contentType} (${a.status} ${a.text.slice(0, 300)})`);
  answerIs(a, status, body, what);
}

/** A JSON-RPC answer in both Accept forms: the JSON body, and the same body as one server-sent event. */
function rpcRefusalIs(json: RpcAnswer, sse: RpcAnswer, body: (rpcId: number) => string, what: string): void {
  rpcAnswerIs(json, 200, "application/json", body(json.rpcId), `${what} (JSON Accept)`);
  rpcAnswerIs(sse, 200, "text/event-stream", `data: ${body(sse.rpcId)}\n\n`, `${what} (event-stream Accept)`);
}

/**
 * The complete OrgEvent table, less the server's own migration records
 * (author flair-migrations, kind migration), which its migrations write on
 * their own schedule.
 */
async function orgEvents(f: PolicyFixture): Promise<string> {
  const rows: any[] = JSON.parse(await f.table("OrgEvent"));
  return canonical(rows.filter((r) => !(r.authorId === "flair-migrations" && r.kind === "migration")));
}

/** Stored OrgEvent rows carrying `marker` in their summary or detail. */
async function eventsWith(f: PolicyFixture, marker: string): Promise<any[]> {
  const rows: any[] = JSON.parse(await f.table("OrgEvent"));
  return rows.filter((r) => String(r.summary ?? "").includes(marker) || String(r.detail ?? "").includes(marker));
}

/** A permitted message/send: the exact answer and one stored event carrying `marker`, with its sender and recipient. */
async function deliveredSend(f: PolicyFixture, caller: Caller, route: A2aRoute, from: Principal, to: Principal, marker: string, what: string): Promise<any> {
  const a = await rpcAnswer(f, caller, route, "message/send", { agentId: from.id, toAgentId: to.id, message: textMessage(marker) }, "application/json", what);
  rpcAnswerIs(a, 200, "application/json", A2A_SEND_RESULT(a.rpcId), what);
  const rows = await eventsWith(f, marker);
  check(rows.length === 1, `${what}: ${rows.length} stored events carry ${marker}, expected 1`);
  const row = rows[0];
  check(
    row.authorId === from.id && row.kind === "a2a.message" && row.scope === from.id && row.summary === marker && canonical(row.targetIds) === canonical([to.id]),
    `${what}: the stored event is ${canonical(row).slice(0, 400)}`,
  );
  return row;
}

/** Open `caller`'s message/stream of `agentId`'s events with an event-stream Accept; its opening comment must arrive. */
async function openA2aStream(f: PolicyFixture, caller: Caller, route: A2aRoute, agentId: string, what: string, extra: Record<string, unknown> = {}): Promise<RpcConnection> {
  const c = await openRpc(f, caller, `/${route}`, "message/stream", { agentId, ...extra }, "text/event-stream", 90_000);
  if (c.status !== 200 || c.contentType !== "text/event-stream") {
    await c.stop();
    throw new StreamPrerequisiteError(`${what}: answered ${c.status} ${c.contentType} ${c.text().slice(0, 300)}`);
  }
  if (!(await c.waitFor((fr) => fr.comment === "stream open", 10_000))) {
    await c.stop();
    throw new StreamPrerequisiteError(`${what}: no opening comment within 10000 ms (${c.text().slice(0, 300)})`);
  }
  return c;
}

/** Wait for the stream to deliver the event with `id`. */
async function streamDelivers(c: RpcConnection, id: string, what: string): Promise<void> {
  const got = await c.waitFor((fr) => fr.event === "org.event" && (fr.data as any)?.result?.event?.id === id, 15_000);
  check(!!got, `${what}: the stream did not deliver event ${id} within 15000 ms (${c.text().slice(0, 300)})`);
}

/**
 * The whole stream answer: no forbidden marker anywhere; the opening comment
 * first; then only org.event frames, each followed by at most one task.status
 * frame, every one a result for this request; every event targeted at
 * `participant` or carrying no targets. Returns the delivered events.
 */
function streamEvents(c: RpcConnection, participant: string, forbidden: readonly string[], what: string): any[] {
  const text = c.text();
  for (const m of forbidden) check(!text.includes(m), `${what}: forbidden marker ${m} was delivered (${text.slice(0, 300)})`);
  check(text.endsWith("\n\n"), `${what}: the body ends inside a frame: ${JSON.stringify(text.slice(-200))}`);
  const frames = c.frames();
  check(frames[0]?.comment === "stream open" && frames[0].event === null && frames[0].data === null, `${what}: the stream does not begin with its opening comment`);
  const events: any[] = [];
  let previous: string | null = null;
  for (const fr of frames.slice(1)) {
    const d: any = fr.data;
    check(fr.comment === null, `${what}: an unexpected comment ${JSON.stringify(fr.comment)}`);
    check(d?.jsonrpc === "2.0" && d.id === c.rpcId && d.error === undefined, `${what}: a ${fr.event} frame is not a result for request ${c.rpcId}: ${JSON.stringify(d).slice(0, 300)}`);
    if (fr.event === "org.event") {
      const ev = d.result?.event;
      check(d.result?.type === "event" && ev && typeof ev.id === "string", `${what}: an org.event frame carries no event`);
      const t = ev.targetIds;
      check(t == null || (Array.isArray(t) && (t.length === 0 || t.includes(participant))), `${what}: event ${ev.id} targets ${JSON.stringify(t)}, not ${participant}`);
      events.push(ev);
    } else {
      check(fr.event === "task.status" && previous === "org.event" && d.result?.type === "task", `${what}: an unexpected ${fr.event} frame`);
    }
    previous = fr.event;
  }
  return events;
}

/** The in-process (non-HTTP) catch-up reads of `participant` the probe recorded since `since`, optionally only those with `reader`'s identity. */
function readsOf(f: PolicyFixture, participant: string, since: number, reader?: string | null): CatchupRead[] {
  return catchupReads(f).filter((r) => r.participantId === participant && r.at >= since && !r.http && (reader === undefined || r.tpsAgent === reader));
}

/** The same-route control: A's own message/send to B is answered and stored. */
async function controlSend(f: PolicyFixture, route: A2aRoute, what: string): Promise<void> {
  await deliveredSend(f, f.a, route, f.a, f.b, f.marker(`a2a-control-${route}`), `${what}: A's own message/send on /${route}`);
}

/**
 * A caller refused before any action: no stored event, no in-process catch-up
 * read with the caller's identity (`reader`, null for an anonymous caller), the
 * exact answers; then the same-route control.
 */
async function refusedA2aCaller(
  f: PolicyFixture,
  route: A2aRoute,
  caller: Caller,
  reader: string | null,
  label: string,
  expect: { send: (id: number) => string; status: number; contentType: string; sse?: (id: number) => string },
): Promise<void> {
  const what = `${label} on /${route}`;
  const since = Date.now();
  const marker = f.marker(`a2a-${label}-${route}`);
  const before = await orgEvents(f);
  const send = await rpcAnswer(f, caller, route, "message/send", { agentId: f.a.id, toAgentId: f.b.id, message: textMessage(marker) }, "application/json", `${what} message/send`);
  const json = await rpcAnswer(f, caller, route, "message/stream", { agentId: f.a.id }, "application/json", `${what} message/stream`);
  const sse = await rpcAnswer(f, caller, route, "message/stream", { agentId: f.a.id }, "text/event-stream", `${what} message/stream`);
  unchanged(before, await orgEvents(f), `${what} message/send`);
  check((await eventsWith(f, marker)).length === 0, `${what}: an event carrying ${marker} was stored`);
  for (const a of [send, json, sse]) for (const m of [marker, ...everyMarker(f)]) carriesNo(a, m, what);
  const reads = readsOf(f, f.a.id, since, reader);
  check(reads.length === 0, `${what}: ${reads.length} catch-up reads of A ran with the caller's identity`);
  rpcAnswerIs(send, expect.status, expect.contentType, expect.send(send.rpcId), `${what} message/send`);
  rpcAnswerIs(json, expect.status, expect.contentType, expect.send(json.rpcId), `${what} message/stream (JSON Accept)`);
  rpcAnswerIs(sse, expect.status, expect.sse ? "text/event-stream" : expect.contentType, (expect.sse ?? expect.send)(sse.rpcId), `${what} message/stream (event-stream Accept)`);
  await controlSend(f, route, what);
}

function a2aCases(route: A2aRoute): PolicyCase[] {
  const both = [A2A_SEND, A2A_STREAM];
  return [
    {
      id: `${route}:post:exchange`, registration: route, verb: "post", kind: "allowed", surface: both,
      title: `on /${route}, B's message to A is stored and delivered on A's message/stream, matching the checked stored fields, and the stream closes at its task's terminal event`,
      async run(f) {
        const what = `A's message/stream on /${route}`;
        const task = `policy-task-${f.sfx}-${route}`;
        const since = Date.now();
        const stream = await openA2aStream(f, f.a, route, f.a.id, what, { taskId: task });
        try {
          const marker = f.marker(`a2a-exchange-${route}`);
          const row = await deliveredSend(f, f.b, route, f.b, f.a, marker, `B's message/send to A on /${route}`);
          await streamDelivers(stream, row.id, what);
          const closeId = `policy-close-${f.sfx}-${route}`;
          const put = await f.request(f.b, "PUT", `/OrgEvent/${closeId}`, {
            id: closeId, authorId: f.b.id, kind: "a2a-policy", summary: `task ${task} completed`, refId: `bd://${task}`, targetIds: [f.a.id], createdAt: new Date().toISOString(),
          });
          answerIs(put, 204, "", `B's terminal event for ${task}`);
          check(await stream.waitEnded(15_000), `${what}: the stream did not close within 15000 ms of the terminal event for ${task}`);
          const closedAt = Date.now();
          const events = streamEvents(stream, f.a.id, everyMarker(f), what);
          const delivered = events.find((ev) => ev.id === row.id);
          for (const k of ["authorId", "kind", "scope", "summary", "detail", "targetIds", "refId", "createdAt"]) {
            check(canonical(delivered?.[k]) === canonical(row[k]), `${what}: the delivered event's ${k} is ${canonical(delivered?.[k])}, stored ${canonical(row[k])}`);
          }
          check(canonical(events.filter((ev) => ev.id === row.id || ev.id === closeId).map((ev) => ev.id)) === canonical([row.id, closeId]), `${what}: the message and the terminal event were not each delivered once, in order`);
          const frames = stream.frames();
          const [penultimate, last] = frames.slice(-2) as any[];
          check(penultimate?.event === "org.event" && penultimate.data?.result?.event?.id === closeId, `${what}: the terminal event is not the last event frame`);
          check(last?.event === "task.status" && canonical(last.data?.result) === canonical({ type: "task", task: { id: task, status: "completed" } }), `${what}: the last frame is not the completed status of ${task}`);
          if (readsOf(f, f.a.id, since, f.a.id).length === 0) throw new StreamPrerequisiteError(`${what}: the catch-up read probe recorded no read of the open stream`);
          await sleepMs(3 * A2A_POLL_MS + 500);
          const after = readsOf(f, f.a.id, closedAt + 500, f.a.id);
          check(after.length === 0, `${what}: ${after.length} catch-up reads ran after the stream closed`);
        } finally {
          await stream.stop();
        }
      },
    },
    {
      id: `${route}:post:send-as-other-refused`, registration: route, verb: "post", kind: "refused", surface: both,
      title: `on /${route}, an agent cannot send a message as another agent`,
      async run(f) {
        const what = `A's message/send as B on /${route}`;
        const bStream = await openA2aStream(f, f.b, route, f.b.id, `B's message/stream on /${route}`);
        try {
          const forged = f.marker(`a2a-as-other-${route}`);
          const before = await orgEvents(f);
          const params = { agentId: f.b.id, message: textMessage(forged) };
          const json = await rpcAnswer(f, f.a, route, "message/send", params, "application/json", what);
          const sse = await rpcAnswer(f, f.a, route, "message/send", params, "text/event-stream", what);
          unchanged(before, await orgEvents(f), what);
          check((await eventsWith(f, forged)).length === 0, `${what}: an event carrying ${forged} was stored`);
          for (const a of [json, sse]) for (const m of [forged, ...everyMarker(f)]) carriesNo(a, m, what);
          const control = await deliveredSend(f, f.a, route, f.a, f.b, f.marker(`a2a-control-${route}`), `A's own message/send to B on /${route}`);
          await streamDelivers(bStream, control.id, `B's message/stream on /${route}`);
          streamEvents(bStream, f.b.id, [forged, ...everyMarker(f)], `B's message/stream on /${route}`);
          rpcRefusalIs(json, sse, (id) => a2aError(id, -32001, "Forbidden", `caller ${f.a.id} cannot send as ${f.b.id}`), what);
        } finally {
          await bStream.stop();
        }
      },
    },
    {
      id: `${route}:post:stream-as-other-refused`, registration: route, verb: "post", kind: "refused", surface: both,
      title: `on /${route}, an agent cannot stream another agent's events`,
      async run(f) {
        const what = `A's message/stream as B on /${route}`;
        const since = Date.now();
        const bStream = await openA2aStream(f, f.b, route, f.b.id, `B's message/stream on /${route}`);
        const json = await openRpc(f, f.a, `/${route}`, "message/stream", { agentId: f.b.id }, "application/json", 60_000);
        const sse = await openRpc(f, f.a, `/${route}`, "message/stream", { agentId: f.b.id }, "text/event-stream", 60_000);
        try {
          const marker = f.marker(`a2a-for-b-${route}`);
          const row = await deliveredSend(f, f.a, route, f.a, f.b, marker, `A's own message/send to B on /${route}`);
          await streamDelivers(bStream, row.id, `B's message/stream on /${route}`);
          await sleepMs(A2A_POLL_MS + 500);
          const answers = [json, sse].map((c) => ({ rpcId: c.rpcId, status: c.status, contentType: c.contentType, text: c.text() }));
          for (const a of answers) for (const m of [marker, ...everyMarker(f)]) carriesNo(a, m, what);
          if (readsOf(f, f.b.id, since, f.b.id).length === 0) throw new StreamPrerequisiteError(`${what}: the catch-up read probe recorded no read of B's own stream`);
          const asA = readsOf(f, f.b.id, since, f.a.id);
          check(asA.length === 0, `${what}: ${asA.length} catch-up reads of B ran with A's identity`);
          check(json.ended() && sse.ended(), `${what}: the answer did not end`);
          rpcRefusalIs(answers[0], answers[1], (id) => a2aError(id, -32001, "Forbidden", `caller ${f.a.id} cannot stream as ${f.b.id}`), what);
        } finally {
          await json.stop();
          await sse.stop();
          await bStream.stop();
        }
      },
    },
    {
      id: `${route}:post:stream-stops-on-disconnect`, registration: route, verb: "post", kind: "allowed", surface: [A2A_STREAM],
      title: `on /${route}, message/stream polls while its client is connected and stops when the client disconnects`,
      async run(f) {
        const what = `A's message/stream on /${route}`;
        const since = Date.now();
        const stream = await openA2aStream(f, f.a, route, f.a.id, what);
        let stopped = false;
        try {
          await waitForReads(f, (r) => r.participantId === f.a.id && r.tpsAgent === f.a.id && !r.http && r.at >= since, 2, 3 * A2A_POLL_MS + 5_000);
          check(stream.open(), `${what}: the stream was no longer open when the client disconnected (${stream.text().slice(0, 300)})`);
          await stream.stop();
          stopped = true;
          streamEvents(stream, f.a.id, everyMarker(f), what);
          await sleepMs(1_500);
          const settled = readsOf(f, f.a.id, since, f.a.id).length;
          await sleepMs(3 * A2A_POLL_MS + 500);
          const later = readsOf(f, f.a.id, since, f.a.id).length;
          check(later === settled, `${what}: ${later - settled} catch-up reads ran after the client disconnected`);
        } finally {
          if (!stopped) await stream.stop();
        }
      },
    },
    {
      id: `${route}:post:operator`, registration: route, verb: "post", kind: "allowed", surface: both,
      title: `on /${route}, the operator sends as another agent and streams another agent's events`,
      async run(f) {
        const what = `the operator on /${route}`;
        await deliveredSend(f, "operator", route, f.b, f.a, f.marker(`a2a-operator-${route}`), `${what}: message/send as B`);
        const since = Date.now();
        const stream = await openA2aStream(f, "operator", route, f.a.id, `${what}: message/stream of A`);
        try {
          const row = await deliveredSend(f, f.b, route, f.b, f.a, f.marker(`a2a-operator-stream-${route}`), `B's message/send to A on /${route}`);
          await streamDelivers(stream, row.id, `${what}: message/stream of A`);
          await stream.stop();
          streamEvents(stream, f.a.id, everyMarker(f), `${what}: message/stream of A`);
          const reads = readsOf(f, f.a.id, since).filter((r) => r.tpsAgentIsAdmin);
          check(reads.length > 0, `${what}: no catch-up read of A ran with an administrator identity`);
        } finally {
          await stream.stop();
        }
      },
    },
    {
      id: `${route}:post:anonymous`, registration: route, verb: "post", kind: "refused", surface: both,
      title: `on /${route}, an anonymous caller can neither send nor stream`,
      run: (f) => refusedA2aCaller(f, route, "anonymous", null, "anonymous", { send: A2A_UNAUTHORIZED, status: 200, contentType: "application/json", sse: (id) => `data: ${A2A_UNAUTHORIZED(id)}\n\n` }),
    },
    {
      id: `${route}:post:deactivated`, registration: route, verb: "post", kind: "refused", surface: both,
      title: `on /${route}, a deactivated agent can neither send nor stream`,
      run: (f) => refusedA2aCaller(f, route, f.d, f.d.id, "deactivated", { send: () => DEACTIVATED, status: 401, contentType: "text/plain;charset=UTF-8" }),
    },
  ];
}

/** The documented soul_get key bound (docs/mcp-clients.md). */
const SOUL_KEY_BOUND = 256;
const SOUL_GET_NATIVE: readonly SurfaceMark[] = [
  { entry: "native-tool:soul_get", form: "native-text" },
  { entry: "native-tool:soul_get", form: "native-structured" },
];
const SOUL_GET_STDIO: readonly SurfaceMark[] = [{ entry: "stdio-tool:soul_get", form: "stdio-text" }];
/** The start of the stdio adapter's error result for arguments its tool's input schema refuses. */
const STDIO_ARGUMENT_ERROR = "MCP error -32602: Input validation error: Invalid arguments for tool soul_get: ";

/** The length problem both transports report for a soul_get key over the bound. */
const SOUL_KEY_TOO_LONG = `length must be at most ${SOUL_KEY_BOUND} Unicode code points`;

/** Invalid soul_get keys, with the native argument error and the stdio error text after STDIO_ARGUMENT_ERROR each gets. */
const INVALID_SOUL_KEYS: ReadonlyArray<{ label: string; key: unknown; native: string; stdio: string }> = [
  { label: "an empty key", key: "", native: 'argument "key" length must be at least 1 Unicode code point', stdio: "length must be at least 1 Unicode code point at key" },
  {
    label: "a key one over the bound", key: "k".repeat(SOUL_KEY_BOUND + 1),
    native: `argument "key" ${SOUL_KEY_TOO_LONG}`, stdio: `${SOUL_KEY_TOO_LONG} at key`,
  },
  {
    label: "a key whose composed id is over Harper's 1978-byte key limit", key: "k".repeat(2000),
    native: `argument "key" ${SOUL_KEY_TOO_LONG}`, stdio: `${SOUL_KEY_TOO_LONG} at key`,
  },
  { label: "a number", key: 42, native: 'argument "key" must be of type string', stdio: "Invalid input: expected string, received number at key" },
];

/**
 * soul_get keys at and one over the bound, in BMP and in non-BMP characters,
 * and one of 129 non-BMP characters (258 UTF-16 code units): a `found` key is
 * committed for A and returned, the others are refused.
 */
const SOUL_KEY_BOUNDARY: ReadonlyArray<{ label: string; key: string; found: boolean }> = [
  { label: `${SOUL_KEY_BOUND} BMP characters`, key: "\u20ac".repeat(SOUL_KEY_BOUND), found: true },
  { label: `${SOUL_KEY_BOUND + 1} BMP characters`, key: "\u20ac".repeat(SOUL_KEY_BOUND + 1), found: false },
  { label: `${SOUL_KEY_BOUND} non-BMP characters`, key: "\u{1F600}".repeat(SOUL_KEY_BOUND), found: true },
  { label: `${SOUL_KEY_BOUND + 1} non-BMP characters`, key: "\u{1F600}".repeat(SOUL_KEY_BOUND + 1), found: false },
  { label: "129 non-BMP characters", key: "\u{1F600}".repeat(129), found: true },
];

/** A committed Soul row of A's whose key is `tag` and three-byte characters, SOUL_KEY_BOUND long; returns its key and value. */
async function boundKeySoul(f: PolicyFixture, tag: string): Promise<{ key: string; marker: string }> {
  const key = tag + "\u20ac".repeat(SOUL_KEY_BOUND - tag.length);
  const marker = f.marker(`a-soul-bound-${tag}`);
  await f.seed("Soul", [{ id: `${f.a.id}:${key}`, agentId: f.a.id, key, value: marker, durability: "permanent", createdAt: new Date().toISOString() }]);
  return { key, marker };
}

/** Native soul_get with a memory:read token mapped to A: A's entry for `key` in the text block and the structured content, and not B's marker. */
async function nativeSoulGet(f: PolicyFixture, what: string, key: string, marker: string): Promise<void> {
  const mcp = mcpOf(f);
  const a = await mcpCall(f, await mcp.token(mcp.aSubject, "memory:read"), "soul_get", { key });
  carriesNo(a, f.markers.bSoul, what);
  check(a.status === 200, `${what} answered ${a.status} ${a.text.slice(0, 300)}`);
  const body = JSON.parse(a.text);
  check(body.jsonrpc === "2.0" && body.id === a.rpcId && body.error === undefined, `${what}: not a result for request ${a.rpcId}: ${a.text.slice(0, 300)}`);
  const r = body.result;
  check(r?.isError === false && Array.isArray(r.content) && r.content.length === 1 && r.content[0].type === "text", `${what}: the result is not one text block without an error: ${a.text.slice(0, 300)}`);
  for (const [form, entry] of [["text block", JSON.parse(r.content[0].text)], ["structured content", r.structuredContent]] as const) {
    check(entry?.agentId === f.a.id && entry?.key === key && entry?.value === marker, `${what}: the ${form} is ${JSON.stringify(entry)?.slice(0, 300)}, not A's entry ${marker}`);
  }
}

/** Stdio soul_get as A: the text is A's value for `key`, and not B's marker. */
async function stdioSoulGet(s: StdioSession, f: PolicyFixture, what: string, key: string, marker: string): Promise<void> {
  const a = await s.call("soul_get", { key });
  check(!a.raw.includes(f.markers.bSoul), `${what}: forbidden marker ${f.markers.bSoul} appears in the answer`);
  check(!a.isError && a.text === marker, `${what}: expected the text ${marker}, got ${a.raw.slice(0, 300)}`);
}

export const PROTOCOL_CASES: readonly PolicyCase[] = [
  {
    id: "mcp:tools/call:memory_search-scoped", registration: "mcp", verb: "tools/call", kind: "allowed", surface: MCP_SEARCH,
    title: "memory_search with a token that grants memory:read returns the mapped agent's private and another agent's shared memories",
    run: (f) => scopedSearch(f, "A's memory_search with a memory:read token"),
  },
  {
    id: "mcp:tools/call:memory_search-unscoped-refused", registration: "mcp", verb: "tools/call", kind: "refused", surface: MCP_SEARCH,
    title: "memory_search with a token that does not grant memory:read is refused, returns no fixture marker and changes no Memory row",
    async run(f) {
      const what = "A's memory_search with a principal:read token";
      const mcp = mcpOf(f);
      const credential = await f.row("Credential", mcp.aCredentialId);
      const memory = await f.table("Memory");
      const a = await mcpCall(f, await mcp.token(mcp.aSubject, "principal:read"), "memory_search", { query: embeddedRows(f).topic, limit: 10 });
      for (const m of everyMarker(f)) carriesNo(a, m, what);
      unchanged(credential, await f.row("Credential", mcp.aCredentialId), `${what} (the subject's credential)`);
      unchanged(memory, await f.table("Memory"), `${what} (Memory)`);
      answerIs(a, 403, MCP_SCOPE_REFUSAL(a.rpcId), what);
      check(a.challenge === MCP_SCOPE_CHALLENGE, `${what}: WWW-Authenticate ${JSON.stringify(a.challenge)}, expected ${JSON.stringify(MCP_SCOPE_CHALLENGE)}`);
      await scopedSearch(f, "the same call with a memory:read token");
    },
  },
  {
    id: "mcp:tools/call:soul_get-own-key", registration: "mcp", verb: "tools/call", kind: "allowed", surface: SOUL_GET_NATIVE,
    title: "soul_get returns the caller's own entry for a committed key, and for a committed key at the length bound",
    async run(f) {
      await nativeSoulGet(f, "A's soul_get of policy-voice", "policy-voice", f.markers.aSoul);
      const bound = await boundKeySoul(f, "n");
      await nativeSoulGet(f, "A's soul_get of a key at the bound", bound.key, bound.marker);
    },
  },
  {
    id: "mcp:tools/call:soul_get-invalid-key-refused", registration: "mcp", verb: "tools/call", kind: "refused", surface: SOUL_GET_NATIVE,
    title: "soul_get refuses an empty, over-bound or non-string key with an argument error",
    async run(f) {
      const mcp = mcpOf(f);
      const token = await mcp.token(mcp.aSubject, "memory:read");
      for (const k of INVALID_SOUL_KEYS) {
        const what = `A's soul_get with ${k.label}`;
        const soul = await f.table("Soul");
        const a = await mcpCall(f, token, "soul_get", { key: k.key });
        for (const m of [f.markers.aSoul, f.markers.bSoul]) carriesNo(a, m, what);
        unchanged(soul, await f.table("Soul"), `${what} (Soul)`);
        answerIs(a, 200, JSON.stringify({ jsonrpc: "2.0", id: a.rpcId, error: { code: -32602, message: `invalid arguments for soul_get: ${k.native}` } }), what);
      }
      await nativeSoulGet(f, "the same token with policy-voice", "policy-voice", f.markers.aSoul);
    },
  },
  {
    id: "stdio:tools/call:soul_get-own-key", registration: "stdio", verb: "tools/call", kind: "allowed", surface: SOUL_GET_STDIO,
    title: "stdio soul_get returns the caller's own entry for a committed key, and for a committed key at the length bound",
    async run(f) {
      const bound = await boundKeySoul(f, "s");
      const s = await openStdio(f, f.a);
      try {
        await stdioSoulGet(s, f, "A's stdio soul_get of policy-voice", "policy-voice", f.markers.aSoul);
        await stdioSoulGet(s, f, "A's stdio soul_get of a key at the bound", bound.key, bound.marker);
      } finally {
        s.close();
      }
    },
  },
  {
    id: "stdio:tools/call:soul_get-invalid-key-refused", registration: "stdio", verb: "tools/call", kind: "refused", surface: SOUL_GET_STDIO,
    title: "stdio soul_get refuses an empty, over-bound or non-string key with an argument error",
    async run(f) {
      const s = await openStdio(f, f.a);
      try {
        for (const k of INVALID_SOUL_KEYS) {
          const what = `A's stdio soul_get with ${k.label}`;
          const soul = await f.table("Soul");
          const a = await s.call("soul_get", { key: k.key });
          for (const m of [f.markers.aSoul, f.markers.bSoul]) check(!a.raw.includes(m), `${what}: forbidden marker ${m} appears in the answer`);
          unchanged(soul, await f.table("Soul"), `${what} (Soul)`);
          check(a.isError && a.text === STDIO_ARGUMENT_ERROR + k.stdio, `${what}: expected the error result "${STDIO_ARGUMENT_ERROR}${k.stdio}", got ${a.raw.slice(0, 300)}`);
        }
        await stdioSoulGet(s, f, "the same session with policy-voice", "policy-voice", f.markers.aSoul);
      } finally {
        s.close();
      }
    },
  },
  {
    id: "stdio:tools/call:soul_get-key-bound-matches-native", registration: "stdio", verb: "tools/call", kind: "refused",
    surface: [...SOUL_GET_NATIVE, ...SOUL_GET_STDIO],
    title: "soul_get gives the same answer on native /mcp and stdio for keys at and over the bound, in BMP and non-BMP characters",
    async run(f) {
      const found = new Map<string, string>();
      for (const [i, k] of SOUL_KEY_BOUNDARY.entries()) {
        if (!k.found) continue;
        const marker = f.marker(`a-soul-boundary-${i}`);
        await f.seed("Soul", [{ id: `${f.a.id}:${k.key}`, agentId: f.a.id, key: k.key, value: marker, durability: "permanent", createdAt: new Date().toISOString() }]);
        found.set(k.key, marker);
      }
      const mcp = mcpOf(f);
      const token = await mcp.token(mcp.aSubject, "memory:read");
      const s = await openStdio(f, f.a);
      try {
        for (const k of SOUL_KEY_BOUNDARY) {
          const marker = found.get(k.key);
          if (marker) {
            await nativeSoulGet(f, `A's soul_get of a key of ${k.label}`, k.key, marker);
            await stdioSoulGet(s, f, `A's stdio soul_get of a key of ${k.label}`, k.key, marker);
            continue;
          }
          const soul = await f.table("Soul");
          const what = `A's soul_get of a key of ${k.label}`;
          const n = await mcpCall(f, token, "soul_get", { key: k.key });
          for (const m of [f.markers.aSoul, f.markers.bSoul]) carriesNo(n, m, what);
          answerIs(n, 200, JSON.stringify({ jsonrpc: "2.0", id: n.rpcId, error: { code: -32602, message: `invalid arguments for soul_get: argument "key" ${SOUL_KEY_TOO_LONG}` } }), what);
          const a = await s.call("soul_get", { key: k.key });
          for (const m of [f.markers.aSoul, f.markers.bSoul]) check(!a.raw.includes(m), `stdio ${what}: forbidden marker ${m} appears in the answer`);
          check(a.isError && a.text === `${STDIO_ARGUMENT_ERROR}${SOUL_KEY_TOO_LONG} at key`, `stdio ${what}: expected the error result "${STDIO_ARGUMENT_ERROR}${SOUL_KEY_TOO_LONG} at key", got ${a.raw.slice(0, 300)}`);
          unchanged(soul, await f.table("Soul"), `${what} (Soul)`);
        }
      } finally {
        s.close();
      }
    },
  },
  ...A2A_ROUTES.flatMap(a2aCases),
];

/** Every current-policy case. */
export const POLICY_CASES: readonly PolicyCase[] = [...RECORD_CASES, ...COMPOSITION_CASES, ...STREAM_CASES, ...PROTOCOL_CASES];

// ─── Coverage contract on the registration census manifest ──────────────────

/** The registrations the record cases cover. */
export const RECORD_REGISTRATIONS = ["Agent", "Credential", "Memory", "Soul"] as const;
/** The registrations the composition, pointer and version cases cover. */
export const COMPOSITION_REGISTRATIONS = ["WorkspaceState", "MemoryHostSource", "InstructionVersion", "SemanticSearch", "BootstrapMemories", "MemoryMaintenance"] as const;
/** The registrations the stream cases cover (MQTT subscriptions and publishes, and feed connections). */
export const STREAM_REGISTRATIONS = ["AgentKeyRegistration", "InstructionVersion", "Memory", "FeedMemories"] as const;
/** The A2A adapter's registrations, which the protocol cases cover (the MCP cases are marked in the surface manifest only). */
export const PROTOCOL_REGISTRATIONS = ["a2a", "A2AAdapter"] as const;
/** Every registration with a per-method coverage block. */
export const CASED_REGISTRATIONS: readonly string[] = [
  ...new Set<string>([...RECORD_REGISTRATIONS, ...COMPOSITION_REGISTRATIONS, ...STREAM_REGISTRATIONS, ...PROTOCOL_REGISTRATIONS]),
];

/** The methods a per-method coverage block accounts for, when the registration has them. */
export const COVERED_METHODS = ["get", "search", "post", "put", "patch", "delete", "subscribe", "connect", "publish"] as const;

/** The stream methods: their cases run on a fixture that serves MQTT over WebSocket. */
export const STREAM_VERBS: readonly StreamVerb[] = ["subscribe", "connect", "publish"];
/** Which case forms a list covers: every form, the REST verbs only, or the stream methods only. */
export type CaseForms = "all" | "rest" | "stream";
const inForms = (verb: string, forms: CaseForms): boolean =>
  forms === "all" || (forms === "stream") === (STREAM_VERBS as readonly string[]).includes(verb);

type Entry = CensusManifest["resources"][string];
export type VerbCoverage = NonNullable<Entry["coverage"]>[string];

function registeredMethods(entry: Entry, bases: CensusManifest["bases"]): string[] {
  const names = memberOwners(entry.prototype, bases);
  return COVERED_METHODS.filter((v) => names.has(v));
}

/** Every registration entry: the common ones, then each state's, labelled. */
function allEntries(manifest: CensusManifest): [string, string, Entry][] {
  return [
    ...Object.entries(manifest.resources).map(([k, e]) => [k, k, e] as [string, string, Entry]),
    ...Object.entries(manifest.states).flatMap(([s, st]) => Object.entries(st.resources).map(([k, e]) => [k, `${k} (${s} state)`, e] as [string, string, Entry])),
  ];
}

/**
 * Every coverage-contract problem: an entry without exactly one disposition
 * (per-method cases, deferred, or non-executable), a cased registration
 * without a per-method block, a method without a disposition or a deferral
 * statement, a method the registration does not have, a case id that is not
 * defined or covers another registration or method, a case the manifest does
 * not name, and a non-executable entry that is a class.
 */
export function policyCoverageDiffs(
  manifest: CensusManifest,
  cases: readonly PolicyCase[] = POLICY_CASES,
  cased: readonly string[] = CASED_REGISTRATIONS,
): string[] {
  const diffs: string[] = [];
  const byId = new Map(cases.map((c) => [c.id, c]));
  const named = new Set<string>();
  for (const [key, label, entry] of allEntries(manifest)) {
    const kinds = [entry.coverage ? "coverage" : null, entry.deferred !== undefined ? "deferred" : null, entry.nonExecutable !== undefined ? "nonExecutable" : null].filter(Boolean);
    if (kinds.length === 0) diffs.push(`registration ${label} has no coverage disposition`);
    if (kinds.length > 1) diffs.push(`registration ${label} has more than one coverage disposition (${kinds.join(", ")})`);
    if (entry.deferred !== undefined && !entry.deferred) diffs.push(`registration ${label} is deferred without a reason`);
    if (entry.nonExecutable !== undefined && !entry.nonExecutable) diffs.push(`registration ${label} is non-executable without a reason`);
    if (entry.nonExecutable && entry.category !== "non-class") diffs.push(`registration ${label} is marked non-executable but is a ${entry.category} class`);
    if (entry.coverage && !cased.includes(key)) diffs.push(`registration ${label} has a per-method coverage block but is not a cased registration`);
  }
  for (const reg of cased) {
    const entry = manifest.resources[reg];
    if (!entry) {
      diffs.push(`coverage registration ${reg} is not a registration in every state`);
      continue;
    }
    const cov = entry.coverage;
    if (!cov) {
      diffs.push(`coverage registration ${reg} has no coverage entry`);
      continue;
    }
    const methods = registeredMethods(entry, manifest.bases);
    for (const verb of methods) {
      const v = cov[verb];
      if (!v) {
        diffs.push(`coverage ${reg} ${verb} has no disposition`);
        continue;
      }
      if (typeof v.deferred !== "string" || !v.deferred) diffs.push(`coverage ${reg} ${verb} does not say what is deferred`);
      if (!Array.isArray(v.cases)) {
        diffs.push(`coverage ${reg} ${verb} has no case list`);
        continue;
      }
      for (const id of v.cases) {
        if (named.has(id)) diffs.push(`coverage names case ${id} more than once`);
        named.add(id);
        const c = byId.get(id);
        if (!c) diffs.push(`coverage ${reg} ${verb} names case ${id}, which is not defined`);
        else if (c.registration !== reg || c.verb !== verb) diffs.push(`coverage ${reg} ${verb} names case ${id}, which covers ${c.registration} ${c.verb}`);
      }
    }
    for (const verb of Object.keys(cov)) if (!methods.includes(verb)) diffs.push(`coverage ${reg} names verb ${verb}, which is not a covered method of the registration`);
  }
  for (const c of cases) if (cased.includes(c.registration) && !named.has(c.id)) diffs.push(`case ${c.id} is not named by the manifest's coverage`);
  return diffs;
}

/** Entries by disposition, for reporting. */
export function coverageCounts(manifest: CensusManifest): { cased: number; deferred: number; nonExecutable: number } {
  const out = { cased: 0, deferred: 0, nonExecutable: 0 };
  for (const [, , e] of allEntries(manifest)) {
    if (e.coverage) out.cased++;
    else if (e.deferred !== undefined) out.deferred++;
    else if (e.nonExecutable !== undefined) out.nonExecutable++;
  }
  return out;
}

/**
 * Every problem between the pinned required case ids
 * (test/helpers/required-cases.ts), the defined cases and the two manifests: a
 * required id listed twice, not defined, or named by neither the registration
 * manifest's coverage nor the protocol surface manifest's case lists, and a
 * defined case that is not required.
 */
export function requiredCaseDiffs(
  manifest: CensusManifest,
  cases: readonly PolicyCase[] = POLICY_CASES,
  required: readonly string[] = REQUIRED_CASES,
  surface: SurfaceManifest = committedSurfaceManifest(),
): string[] {
  const diffs: string[] = [];
  const defined = new Set(cases.map((c) => c.id));
  const named = new Set([...coveredCaseIds(manifest, Object.keys(manifest.resources)), ...surfaceCaseIds(surface)]);
  const seen = new Set<string>();
  for (const id of required) {
    if (seen.has(id)) diffs.push(`required case ${id} is listed twice`);
    seen.add(id);
    if (!defined.has(id)) diffs.push(`required case ${id} is not defined`);
    if (!named.has(id)) diffs.push(`required case ${id} is named by neither manifest`);
  }
  for (const c of cases) if (!seen.has(c.id)) diffs.push(`case ${c.id} is not in the required case list`);
  return diffs;
}

/** The committed protocol surface manifest. */
export function committedSurfaceManifest(): SurfaceManifest {
  return JSON.parse(readFileSync(fileURLToPath(new URL("../fixtures/surface-census-manifest.json", import.meta.url)), "utf8"));
}

/** Every case id the protocol surface manifest's forms name. */
export function surfaceCaseIds(surface: SurfaceManifest): string[] {
  const out = new Set<string>();
  for (const e of Object.values(surface.entries)) {
    for (const d of Object.values(e.forms ?? {})) {
      const named = (d as { cases?: unknown }).cases;
      if (Array.isArray(named)) for (const id of named) out.add(String(id));
    }
  }
  return [...out].sort();
}

/**
 * Every problem between the cases and the protocol surface manifest: a form
 * that names cases but is not exercised or does not say what is deferred, a
 * named case that is not defined or does not run that form, a form that names
 * a case twice, a case whose form does not name it, and a case marked in
 * neither manifest.
 */
export function surfaceCaseDiffs(
  surface: SurfaceManifest,
  cases: readonly PolicyCase[] = POLICY_CASES,
  cased: readonly string[] = CASED_REGISTRATIONS,
): string[] {
  const diffs: string[] = [];
  const byId = new Map(cases.map((c) => [c.id, c]));
  for (const id of Object.keys(surface.entries).sort()) {
    for (const [form, d] of Object.entries(surface.entries[id].forms ?? {})) {
      const x = d as { disposition: string; cases?: unknown; deferred?: unknown };
      if (x.cases === undefined) continue;
      if (x.disposition !== "exercised") diffs.push(`surface ${id} ${form} names cases but is ${x.disposition}`);
      if (typeof x.deferred !== "string" || !x.deferred) diffs.push(`surface ${id} ${form} names cases but does not say what is deferred`);
      if (!Array.isArray(x.cases) || x.cases.length === 0) {
        diffs.push(`surface ${id} ${form} has an empty case list`);
        continue;
      }
      const seen = new Set<string>();
      for (const cid of x.cases as string[]) {
        if (seen.has(cid)) diffs.push(`surface ${id} ${form} names case ${cid} more than once`);
        seen.add(cid);
        const c = byId.get(cid);
        if (!c) diffs.push(`surface ${id} ${form} names case ${cid}, which is not defined`);
        else if (!(c.surface ?? []).some((m) => m.entry === id && m.form === form)) diffs.push(`surface ${id} ${form} names case ${cid}, which does not run that form`);
      }
    }
  }
  for (const c of cases) {
    for (const m of c.surface ?? []) {
      const d = surface.entries[m.entry]?.forms?.[m.form] as { cases?: unknown } | undefined;
      if (!d) diffs.push(`case ${c.id} runs surface ${m.entry} ${m.form}, which is not in the manifest`);
      else if (!(Array.isArray(d.cases) && d.cases.includes(c.id))) diffs.push(`case ${c.id} is not named by surface ${m.entry} ${m.form}`);
    }
    if (!cased.includes(c.registration) && (c.surface ?? []).length === 0) diffs.push(`case ${c.id} is marked in neither manifest`);
  }
  return diffs;
}

/** The required case ids for the given registrations and forms (a case id is "<registration>:<verb>:<label>"). */
export function requiredCaseIds(registrations: readonly string[], required: readonly string[] = REQUIRED_CASES, forms: CaseForms = "all"): string[] {
  return required.filter((id) => registrations.includes(id.split(":")[0]) && inForms(id.split(":")[1] ?? "", forms));
}

/** The case ids the manifest's coverage names for the given registrations and forms. */
export function coveredCaseIds(manifest: CensusManifest, registrations: readonly string[] = CASED_REGISTRATIONS, forms: CaseForms = "all"): string[] {
  return registrations.flatMap((reg) =>
    Object.entries(manifest.resources[reg]?.coverage ?? {}).filter(([verb]) => inForms(verb, forms)).flatMap(([, v]) => v.cases ?? []));
}

/**
 * Every problem with a pinned refusal-only path witnessed by a
 * registration-manifest case (a REST write or an MQTT publish): the case is
 * not defined, is not a refused case for the named registration and verb, does
 * not declare every pinned credential, does not pin the same answer, or is not
 * named by the manifest's coverage for that verb.
 */
export function restRefusalWitnessDiffs(
  manifest: CensusManifest,
  list: readonly RequiredRefusal[] = REQUIRED_REFUSALS,
  cases: readonly PolicyCase[] = POLICY_CASES,
): string[] {
  const diffs: string[] = [];
  const byId = new Map(cases.map((c) => [c.id, c]));
  for (const r of list) {
    const w = r.witnessed;
    if (!w || w.manifest !== "registration") continue;
    const c = byId.get(w.case ?? "");
    if (!c) {
      diffs.push(`required refusal ${r.id} names case ${w.case}, which is not defined`);
      continue;
    }
    if (c.registration !== w.entry || c.verb !== w.form || c.kind !== "refused") diffs.push(`required refusal ${r.id} names case ${c.id}, which is not a refused ${w.entry} ${w.form} case`);
    for (const cred of r.credentials) if (!(c.credentials ?? []).includes(cred)) diffs.push(`required refusal ${r.id}: case ${c.id} does not declare credential ${cred}`);
    if (c.refusal !== r.refusal) diffs.push(`required refusal ${r.id}: case ${c.id} pins ${JSON.stringify(c.refusal)}, not ${JSON.stringify(r.refusal)}`);
    if (!(manifest.resources[w.entry]?.coverage?.[w.form]?.cases ?? []).includes(c.id)) diffs.push(`required refusal ${r.id}: case ${c.id} is not named by the coverage of ${w.entry} ${w.form}`);
  }
  return diffs;
}

/**
 * Every pinned credential of a refusal-only path witnessed by a
 * registration-manifest case that the case sent no write or publish request
 * with while it ran: `requested` holds the credential kinds of those requests
 * per case (REQUESTED_CREDENTIALS).
 */
export function requestedCredentialDiffs(
  requested: ReadonlyMap<string, ReadonlySet<string>>,
  list: readonly RequiredRefusal[],
): string[] {
  const diffs: string[] = [];
  for (const r of list) {
    const w = r.witnessed;
    if (!w || w.manifest !== "registration") continue;
    const kinds = requested.get(w.case ?? "");
    for (const cred of r.credentials) if (!kinds?.has(cred)) diffs.push(`required refusal ${r.id}: case ${w.case} sent no write or publish request with credential ${cred}`);
  }
  return diffs;
}
