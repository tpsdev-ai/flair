/**
 * Transaction helper for single-row Soul resource history (flair#2139 slice 1).
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { databases } from "harper";
import { authorizeSoulWrite } from "./soul-write-policy.js";
import { authorizeSkillVersionWrite } from "./skill-write-policy.js";
import { withKeyLock } from "./key-lock.js";
import { isJoinableTransaction, withOwnedTransaction, withSharedWriteTransaction } from "./request-transaction.js";
import { txnFault, txnPausePoint } from "./txn-pause-point.js";
import { maybeThrowSkillWriteFault } from "./skill-write-fault.js";
import { validateServerRow } from "./server-row-validation.js";
import { PRIVATE_VISIBILITY, SHARED_VISIBILITY } from "./memory-visibility.js";

export const INSTRUCTION_VERSION_TABLE = "InstructionVersion";

export type VersionKind = "create" | "update" | "delete";
export type InstructionSubjectType = "soul" | "skill";
export type ActorKind = "operator" | "agent" | "internal" | "instance";
export type SourceClass = "operator" | "internal" | "agent" | "federation" | "seed";

/** flair#2139 S3b — an instruction event is reserved to the internal appender. */
export const INSTRUCTION_EVENT_ID_PREFIX = "instruction-change:";

/** The ten allowlisted detail fields, in this order (Sherlock 4). */
export const INSTRUCTION_EVENT_DETAIL_FIELDS = [
  "subjectType",
  "subjectId",
  "key",
  "changeKind",
  "actorKind",
  "actorId",
  "sourceClass",
  "valueHash",
  "previousVersionHash",
  "recordHash",
] as const;

/** The three value-derived hashes D1 omits for a private skill's event. */
const PRIVATE_SKILL_EVENT_OMITTED = ["valueHash", "previousVersionHash", "recordHash"] as const;

/**
 * flair#2139 S3b — the event for one appended version, built by explicit field
 * enumeration of selected row fields. The three
 * value-derived hashes are absent for a private skill (D1), gated on the
 * version's stored visibility (which a tombstone carries as the closed head's
 * last state).
 */
export function instructionEventFor(record: Record<string, any>): Record<string, unknown> {
  const subjectType = record.subjectType === "soul" ? "soul" : "skill";
  const detail: Record<string, unknown> = {
    subjectType,
    subjectId: record.subjectId,
    key: subjectType === "soul" ? (record.key ?? null) : null,
    changeKind: record.kind,
    actorKind: record.actorKind,
    actorId: record.actorId ?? null,
    sourceClass: record.sourceClass,
    valueHash: record.valueHash ?? null,
    previousVersionHash: record.previousVersionHash ?? null,
    recordHash: record.recordHash ?? null,
  };
  if (subjectType === "skill" && record.visibility === PRIVATE_VISIBILITY) {
    for (const field of PRIVATE_SKILL_EVENT_OMITTED) delete detail[field];
  }
  return {
    id: `${INSTRUCTION_EVENT_ID_PREFIX}${record.id}`,
    authorId: "flair:internal",
    kind: `${subjectType}.changed`,
    scope: record.agentId,
    summary: `${subjectType === "soul" ? "Soul entry" : "Skill"} ${record.kind}d`,
    detail: JSON.stringify(detail),
    targetIds: [],
    refId: record.id,
    createdAt: record.createdAt,
  };
}

/** Append the event in the caller's transaction; a failure aborts the write (D2). */
async function appendInstructionEvent(record: Record<string, any>, shared: any): Promise<void> {
  const events = (databases as any).flair?.OrgEvent;
  if (!isTableLike(events)) throw new Error("flair: the OrgEvent table is unavailable");
  const event = instructionEventFor(record);
  // Test-only: the hook may inspect the exact row about to be staged (inert
  // unless a fixture installs one).
  maybeThrowSkillWriteFault("event", record.agentId, event);
  validateServerRow(events, event);
  await events.create(event, shared);
}

/** Server-derived attribution for one version row; never read from a request body. */
export interface VersionAttribution {
  actorKind: ActorKind;
  actorId: string | null;
  sourceClass: SourceClass;
}

export interface RecordVersionInput {
  subjectType: InstructionSubjectType;
  /** Encoded Soul pair or stable logical skill id. */
  subjectId: string;
  agentId: string;
  key?: string | null;
  kind: VersionKind;
  /** The physical row this version describes. */
  rowId: string;
  /** Value bytes for the digest; soulSnapshot also contains the value. */
  value?: string | null;
  soulSnapshot?: string | null;
  memoryId?: string | null;
  visibility?: string | null;
  snapshot?: () => Record<string, any>;
  /** The addressable version id the caller compared against; null ⇒ unguarded. */
  expectedVersion?: string | null;
  /** Previous Soul identity; occupied destinations are refused before closing it. */
  previousSubjectId?: string | null;
  previousKey?: string | null;
  /** The closed subject's own agentId; the tombstone is about the OLD subject. */
  previousAgentId?: string | null;
  previousRowId?: string | null;
}

/**
 * flair#2645 / flair#2642 — remove the version record this request appended, when
 * it is still the subject's head. A close that a newer write made Harper skip can
 * commit its version row (an update's successor version or a delete's tombstone)
 * while leaving the row open; undoing that write must
 * not leave a gap in the chain, so a record followed by a later version is left
 * in place and reported as `superseded`.
 */
export async function removeAppendedVersion(
  ctx: any,
  subjectType: InstructionSubjectType,
  subjectId: string,
  versionRecordId: string,
): Promise<"removed" | "superseded" | "busy" | "unavailable"> {
  const store = (databases as any).flair?.InstructionVersion?.primaryStore;
  const outcome = await withKeyLock(store, [LOCK_NAMESPACE, subjectType], async () => {
    const staged = await withOwnedTransaction(ctx, async (shared) => {
      const head = await readHead(subjectType, subjectId, shared);
      if (!head) return "removed" as const;
      if (String(head.id) !== versionRecordId) return "superseded" as const;
      const table = (databases as any).flair.InstructionVersion;
      // The resource class overrides `delete` and `get` for REST authority; the
      // append helper's own table is its base prototype, which exposes the raw
      // writer this in-process undo needs.
      const raw = Object.getPrototypeOf(table);
      if (typeof raw?.delete !== "function" || typeof raw?.get !== "function") return "unavailable" as const;
      await raw.delete.call(table, versionRecordId, shared);
      // Remove this record's event in the same transaction.
      const events = (databases as any).flair?.OrgEvent;
      if (!isTableLike(events)) throw new Error("flair: the OrgEvent table is unavailable");
      await events.delete(`${INSTRUCTION_EVENT_ID_PREFIX}${versionRecordId}`, shared);
      const pause = txnPausePoint("skill-version-rollback-staged");
      if (pause) await pause;
      return "deleted" as const;
    });
    if (staged !== "deleted" && staged !== "removed") return staged;
    const table = (databases as any).flair.InstructionVersion;
    const raw = Object.getPrototypeOf(table);
    if (typeof raw?.get !== "function") return "unavailable" as const;
    const pause = txnPausePoint("skill-version-rollback-committed");
    if (pause) await pause;
    const left = await raw.get.call(table, versionRecordId, {});
    if (left != null) return "unavailable" as const;
    return await raw.get.call(table, versionRecordId, {}) == null ? "removed" as const : "unavailable" as const;
  },
  LOCK_ATTEMPTS,
  LOCK_WAIT_MS);
  if (outcome.kind === "busy") return "busy";
  if (outcome.kind === "unavailable") return "unavailable";
  return outcome.value;
}

export interface RecordVersionSuccess { ok: true; result: any; version: string }
export interface RecordVersionFailure { ok: false; response: Response }
export type RecordVersionOutcome = RecordVersionSuccess | RecordVersionFailure;

/**
 * The fields the record digest covers, in this exact order. `recordHash` is
 * excluded (it is the digest), and every other field is included, including
 * the preceding record digest (`previousVersionHash`), so removing a field or
 * reordering the list breaks every chain.
 */
export const RECORD_HASH_FIELDS = [
  "id",
  "subjectType",
  "subjectId",
  "agentId",
  "key",
  "version",
  "kind",
  "rowId",
  "valueHash",
  "previousVersionHash",
  "soulSnapshot",
  "memoryId",
  "visibility",
  "actorKind",
  "actorId",
  "sourceClass",
  "createdAt",
  "guarded",
  "expectedVersion",
] as const;

/** A field as it enters the canonical serialization: bigint → decimal string, undefined → null. */
function normalizeField(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  return value === undefined ? null : value;
}

/** sha256 of the deterministic canonical serialization of a version record, excluding recordHash. */
export function recordDigest(record: Record<string, unknown>): string {
  const canonical = JSON.stringify(RECORD_HASH_FIELDS.map((field) => [field, normalizeField(record[field])]));
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** sha256 of the exact UTF-8 value bytes; null when there is no value (a tombstone). */
export function valueDigest(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** The addressable version id: subjectType + subjectId + sequence. Never a content hash. */
export function versionId(
  subjectType: InstructionSubjectType,
  subjectId: string,
  sequence: bigint,
): string {
  return `${subjectType}:${subjectId}:${sequence.toString()}`;
}

/**
 * Read authority by subject type, default-deny: slice 1 authorizes `soul` only
 * (under Soul's verified-agent rule). A later skill slice adds `skill` here and
 * resolves it from Memory's owner/non-private rule, never from Soul's.
 */
export const AUTHORIZED_SUBJECT_TYPES: ReadonlySet<string> = new Set(["soul"]);

/** Whether a version row's subjectType may be read. An unrecognized type is denied. */
export function subjectTypeReadable(subjectType: unknown): boolean {
  return typeof subjectType === "string" && AUTHORIZED_SUBJECT_TYPES.has(subjectType);
}

/** Canonical subject for a Soul row. */
export function soulSubjectId(agentId: string, key: string): string {
  return agentId.includes(":") || key.includes(":")
    ? `:${JSON.stringify([agentId, key])}`
    : `${agentId}:${key}`;
}

/** The subject type of a skill-tagged Memory row's version chain (flair#2139 S2). */
export const SKILL_SUBJECT_TYPE = "skill";

/** A retained skill read-scope reference: the owner and the effective visibility. */
export interface InstructionReadRef {
  agentId?: unknown;
  visibility?: unknown;
}

/**
 * Skill references require a nonempty owner and explicit private/shared visibility.
 */
export function skillRefReadable(ref: InstructionReadRef | null | undefined, readerId: string): boolean {
  if (!ref || typeof ref !== "object") return false;
  if (typeof ref.agentId !== "string" || ref.agentId.length === 0) return false;
  if (ref.visibility !== PRIVATE_VISIBILITY && ref.visibility !== SHARED_VISIBILITY) return false;
  return ref.agentId === readerId || ref.visibility === SHARED_VISIBILITY;
}

/** A version row carries the expectedVersion it compared iff it is guarded; otherwise null. */
export function expectedVersionOf(input: RecordVersionInput): string | null {
  return input.expectedVersion ?? null;
}

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

type HarperValidationErrorCtor = new (errors: unknown[], message?: string) => Error;

let harperValidationErrorCtor: HarperValidationErrorCtor | undefined;

/**
 * Read and memoize Harper's cached `ValidationError` constructor. `harper`
 * exports only ".", so resolve the main entry to locate hdbError.js.
 * An uncached load can execute globals.js and clear `global.transaction`;
 * this helper never requires the module. Eviction/reload can leave the memoized
 * constructor stale. A missing constructor reports no match.
 */
function harperValidationError(): HarperValidationErrorCtor | null {
  if (harperValidationErrorCtor) return harperValidationErrorCtor;
  try {
    const req = createRequire(import.meta.url);
    const mainPath = req.resolve("harper");
    const errorPath = join(dirname(mainPath), "utility", "errors", "hdbError.js");
    const loaded = (req.cache as Record<string, { exports?: { ValidationError?: unknown } } | undefined>)[errorPath];
    const ctor = loaded?.exports?.ValidationError;
    if (typeof ctor === "function") harperValidationErrorCtor = ctor as HarperValidationErrorCtor;
  } catch { /* no class: fail closed below */ }
  return harperValidationErrorCtor ?? null;
}

/**
 * The validator's own client error, rendered with the problem-details fields
 * Harper's REST responder uses for it (harper@5.3.1 dist/server/REST.js:498).
 * The class is declared at dist/utility/errors/hdbError.js:243; in that
 * version's dist it is constructed only at the two schema-validation sites,
 * dist/resources/Table.js:6459 and dist/resources/defineResource.js:432, both
 * with a non-empty issue list. Its constructor sets `name` and `code` to
 * "ValidationError", a 400 `statusCode`, and the `errors` array. The status
 * check refuses any 5xx.
 */
function validationErrorResponse(err: unknown): Response | null {
  if (!err || typeof err !== "object") return null;
  const candidate = err as { name?: unknown; code?: unknown; statusCode?: unknown; errors?: unknown; message?: unknown };
  if (candidate.name !== "ValidationError" || candidate.code !== "ValidationError" || candidate.statusCode !== 400) return null;
  const issues = candidate.errors;
  // Only errors passing the shape checks reach the constructor lookup.
  if (!Array.isArray(issues) || issues.length === 0) return null;
  const wellFormed = issues.every((issue) => {
    if (!issue || typeof issue !== "object") return false;
    const fields = issue as { path?: unknown; code?: unknown; message?: unknown };
    return typeof fields.path === "string" && typeof fields.code === "string" && typeof fields.message === "string";
  });
  if (!wellFormed) return null;
  const ValidationError = harperValidationError();
  if (!ValidationError || !(err instanceof ValidationError)) return null;
  return jsonResponse(400, {
    error: "ValidationError",
    type: "error:ValidationError",
    code: "ValidationError",
    title: typeof candidate.message === "string" ? candidate.message : "invalid request body",
    status: 400,
    detail: issues,
  });
}

function staleHeadResponse(expected: string, head: Record<string, any> | null): Response {
  return jsonResponse(409, {
    error: "instruction_version_head_mismatch",
    message: "the subject's head has changed since the version you compared; re-read and retry",
    expectedVersion: expected,
    currentVersion: head ? head.id : null,
  });
}

/** Thrown when the caller's row mutation returns a non-success Response, so the append aborts. */
class RowMutationDenied extends Error {
  constructor(readonly response: Response) {
    super("instruction version: the row mutation failed, so the append was rolled back");
  }
}

function isTableLike(table: unknown): boolean {
  return !!table && typeof (table as any).search === "function" && typeof (table as any).create === "function";
}

/**
 * The subject's current head, or null when it has no history yet.
 * The append caller reads under its subject lock and transaction after resetting
 * the cached read snapshot; the read resource uses the same raw handle without a lock.
 */
export async function readHead(subjectType: string, subjectId: string, shared?: any, soulIdentity?: { agentId: string; key: string }): Promise<Record<string, any> | null> {
  const table = instructionVersionTable();
  for await (const row of table.search({
    conditions: [
      { attribute: "subjectType", comparator: "equals", value: subjectType },
      { attribute: "subjectId", comparator: "equals", value: subjectId },
      ...(soulIdentity ? [
        { attribute: "agentId", comparator: "equals", value: soulIdentity.agentId },
        { attribute: "key", comparator: "equals", value: soulIdentity.key },
      ] : []),
    ],
    sort: { attribute: "version", descending: true },
    limit: 1,
  }, shared)) {
    return row as Record<string, any>;
  }
  return null;
}

function instructionVersionTable(): any {
  const table = (databases as any).flair?.InstructionVersion;
  if (!isTableLike(table)) throw new Error("flair: the InstructionVersion table is unavailable");
  return table;
}

/** One version record of a subject's chain, by its addressable id, or null. */
export async function readVersionRecord(
  subjectType: string,
  subjectId: string,
  recordId: string,
  shared?: any,
): Promise<Record<string, any> | null> {
  const table = instructionVersionTable();
  for await (const row of table.search({
    conditions: [
      { attribute: "subjectType", comparator: "equals", value: subjectType },
      { attribute: "subjectId", comparator: "equals", value: subjectId },
    ],
  }, shared)) {
    if (String(row.id) === recordId) return row as Record<string, any>;
  }
  return null;
}

/** The record with the next sequence number after `version` for this subject, or null. */
export async function readVersionRecordAfter(
  subjectType: string,
  subjectId: string,
  version: bigint | number | string,
  shared?: any,
): Promise<Record<string, any> | null> {
  const table = instructionVersionTable();
  const next = BigInt(version) + 1n;
  for await (const row of table.search({
    conditions: [
      { attribute: "subjectType", comparator: "equals", value: subjectType },
      { attribute: "subjectId", comparator: "equals", value: subjectId },
    ],
  }, shared)) {
    if (BigInt(row.version as any) === next) return row as Record<string, any>;
  }
  return null;
}

async function readSoulHead(agentId: string, key: string, shared: any): Promise<Record<string, any> | null> {
  const identity = { agentId, key };
  const subjectId = soulSubjectId(agentId, key);
  const head = await readHead("soul", subjectId, shared, identity);
  if (head || subjectId === `${agentId}:${key}`) return head;
  return readHead("soul", `${agentId}:${key}`, shared, identity);
}

/** Server-derived attribution for an authorization outcome; never from a body. */
const UNATTRIBUTED: VersionAttribution = { actorKind: "internal", actorId: null, sourceClass: "internal" };

/**
 * Dispatch authorization and attribution by subject type (flair#2139 S2). Soul
 * uses Soul's operator/internal rule; skill uses the shared skill-write
 * credential class (operator / agent / internal). An unrecognized subject type
 * is refused, not silently attributed.
 */
export async function resolveVersionAuthorization(
  subjectType: InstructionSubjectType,
  context: any,
): Promise<{ attribution: VersionAttribution; denied: Response | null }> {
  if (subjectType === "soul") {
    const { auth, source, denied } = await authorizeSoulWrite(context);
    if (denied) return { attribution: UNATTRIBUTED, denied };
    return {
      attribution: {
        actorKind: source === "operator" ? "operator" : "internal",
        actorId: auth.kind === "agent" ? auth.agentId : null,
        sourceClass: source!,
      },
      denied: null,
    };
  }
  if (subjectType === "skill") {
    const { auth, source, denied } = await authorizeSkillVersionWrite(context);
    if (denied) return { attribution: UNATTRIBUTED, denied };
    return {
      attribution: {
        actorKind: source!,
        actorId: auth.kind === "agent" ? auth.agentId : null,
        sourceClass: source!,
      },
      denied: null,
    };
  }
  throw new Error(`instruction version: unknown subject type: ${String(subjectType)}`);
}

const LOCK_NAMESPACE = "flair-instruction-version";
/** Bounded lock wait. */
const LOCK_ATTEMPTS = 200;
const LOCK_WAIT_MS = 10;

export interface PreparedVersionInput {
  subjectType: InstructionSubjectType;
  prepare: (shared: any) => Promise<RecordVersionInput | Response | null>;
}

export async function recordVersion(
  ctx: any,
  request: RecordVersionInput | PreparedVersionInput,
  mutateRow: (shared: any) => Promise<any>,
  joinCallerTransaction = false,
): Promise<RecordVersionOutcome> {
  const store = (databases as any).flair?.InstructionVersion?.primaryStore;
  const joinsCaller = joinCallerTransaction && isJoinableTransaction(ctx);
  const callerTransaction = joinsCaller ? ctx.transaction : null;
  let outcome;
  try {
    outcome = await withKeyLock(store, [LOCK_NAMESPACE, request.subjectType], () =>
      (joinsCaller ? withSharedWriteTransaction : withOwnedTransaction)(ctx, async (shared) => {
        const authorization = await resolveVersionAuthorization(request.subjectType, shared);
        if (authorization.denied) return { ok: false, response: authorization.denied } as RecordVersionOutcome;
        const attribution = authorization.attribution;
        const input = "prepare" in request ? await request.prepare(shared) : request;
        if (input === null) {
          const result = await mutateRow(shared);
          if (result instanceof Response && result.status >= 300) throw new RowMutationDenied(result);
          return { ok: true, result, version: "" } as RecordVersionOutcome;
        }
        if (input instanceof Response) return { ok: false, response: input } as RecordVersionOutcome;
        if (input.subjectType !== request.subjectType) throw new Error("instruction version: subject type changed during preparation");
        const expected = expectedVersionOf(input);
        const table = (databases as any).flair?.InstructionVersion;
        if (!isTableLike(table)) throw new Error("flair: the InstructionVersion table is unavailable");
        const identityChanged = input.subjectType === "soul" && input.previousSubjectId != null && (
          (input.previousAgentId ?? input.agentId) !== input.agentId || input.previousKey !== input.key
        );
        if (identityChanged) {
          const souls = (databases as any).flair?.Soul;
          if (typeof souls?.search !== "function") throw new Error("flair: the Soul table is unavailable");
          for await (const row of souls.search({ conditions: [
            { attribute: "agentId", comparator: "equals", value: input.agentId },
            { attribute: "key", comparator: "equals", value: input.key },
          ] }, shared)) {
            if (String(row.id) !== input.rowId) {
              return { ok: false, response: jsonResponse(409, { error: "soul_subject_occupied" }) } as RecordVersionOutcome;
            }
          }
        }
        const head = input.subjectType === "soul"
          ? await readSoulHead(input.agentId, input.key ?? "", shared)
          : await readHead(input.subjectType, input.subjectId, shared);
        if (expected != null && (!head || head.id !== expected)) {
          return { ok: false, response: staleHeadResponse(expected, head) } as RecordVersionOutcome;
        }
        const result = await mutateRow(shared);
        if (result instanceof Response && result.status >= 300) throw new RowMutationDenied(result);
        // Only a Soul record carries a full stored snapshot; a skill record
        // holds hashes and physical references, never a second content copy.
        if (input.subjectType === "soul" && input.kind !== "delete" && input.snapshot) {
          const row = input.snapshot();
          if (!row) throw new Error("instruction version: stored snapshot unavailable");
          input.soulSnapshot = JSON.stringify(row);
          input.value = typeof row.value === "string" ? row.value : null;
        }
        if (identityChanged) {
          const previousSubjectId = soulSubjectId(input.previousAgentId ?? input.agentId, input.previousKey ?? "");
          const oldHead = await readSoulHead(input.previousAgentId ?? input.agentId, input.previousKey ?? "", shared);
          const oldSequence = oldHead ? BigInt(oldHead.version as any) + 1n : 1n;
          const oldRecord: Record<string, unknown> = {
            id: versionId(input.subjectType, previousSubjectId, oldSequence),
            subjectType: input.subjectType,
            subjectId: previousSubjectId,
            agentId: input.previousAgentId ?? input.agentId,
            key: input.previousKey ?? null,
            version: oldSequence,
            kind: "delete",
            rowId: input.previousRowId ?? input.rowId,
            valueHash: null,
            previousVersionHash: oldHead ? (oldHead.recordHash ?? null) : null,
            soulSnapshot: null,
            memoryId: null,
            visibility: null,
            actorKind: attribution.actorKind,
            actorId: attribution.actorId,
            sourceClass: attribution.sourceClass,
            createdAt: new Date().toISOString(),
            guarded: false,
            expectedVersion: null,
          };
          oldRecord.recordHash = recordDigest(oldRecord);
          validateServerRow(table, oldRecord);
          await table.create(oldRecord, shared);
          await appendInstructionEvent(oldRecord, shared);
        }
        const sequence = head ? BigInt(head.version as any) + 1n : 1n;
        const id = versionId(input.subjectType, input.subjectId, sequence);
        const record: Record<string, unknown> = {
          id,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          agentId: input.agentId,
          key: input.key ?? null,
          version: sequence,
          kind: input.kind,
          rowId: input.rowId,
          valueHash: input.kind === "delete" ? null : valueDigest(input.value ?? ""),
          previousVersionHash: head ? (head.recordHash ?? null) : null,
          soulSnapshot: input.kind === "delete" ? null : (input.soulSnapshot ?? null),
          memoryId: input.memoryId ?? null,
          visibility: input.visibility ?? null,
          actorKind: attribution.actorKind,
          actorId: attribution.actorId,
          sourceClass: attribution.sourceClass,
          createdAt: new Date().toISOString(),
          guarded: expected != null,
          expectedVersion: expected,
        };
        record.recordHash = recordDigest(record);
        // Test-only pause after the append id is computed, inside the locked
        // transaction (flair#2645 audit). Inert unless fault injection is armed.
        await txnPausePoint("instruction-version-append");
        // flair#2139 S2 — test-only per-step fault injection (see
        // skill-write-fault.ts). Fires after the Memory-side successor/close
        // writes rode this same transaction, so the append failure aborts them
        // too: no successor, no close, no version.
        if (input.subjectType === "skill") maybeThrowSkillWriteFault("append", input.agentId, record);
        validateServerRow(table, record);
        await table.create(record, shared);
        // Test-only: fail after the version row is staged so a test can prove
        // the abort rolls both it and the caller's staged row back. Inert
        // unless the fault-injection opt-in is armed.
        if (txnFault("instruction-version-append-fail")) throw new Error("test-only instruction version append failure");
        await appendInstructionEvent(record, shared);
        return { ok: true, result, version: id } as RecordVersionOutcome;
      }),
    LOCK_ATTEMPTS,
    LOCK_WAIT_MS);
  } catch (err) {
    if (callerTransaction) callerTransaction.abort();
    if (err instanceof RowMutationDenied) return { ok: false, response: err.response };
    // Nothing is stored; the verb answers for the row that changed, or runs again
    // (flair#3524). By name: write-back.ts is not among this module's imports.
    if ((err as any)?.name === "CommittedRowChanged") throw err;
    // Rows this append builds are validated before staging: their caller-derived
    // fields are coerced to the schema's types where they are assigned, so a
    // schema failure on one is a server defect. A Harper ValidationError that
    // reaches here is the caller's row: report it as 400.
    const validation = validationErrorResponse(err);
    if (validation) return { ok: false, response: validation };
    // A head-read, append or commit failure aborts the whole transaction; report
    // unavailable rather than a success, so no caller reads a missing version as
    // "nothing happened" (fail-closed).
    console.error("instruction-version-record: the append transaction failed and was rolled back", { err });
    return {
      ok: false,
      response: jsonResponse(500, {
        error: "instruction_version_append_failed",
        message: "the version history append failed and the write was rolled back",
      }),
    };
  }
  if (outcome.kind === "busy") {
    return {
      ok: false,
      response: jsonResponse(409, {
        error: "instruction_version_busy",
        message: "another instruction write is still in progress; retry",
      }),
    };
  }
  if (outcome.kind === "unavailable") {
    return {
      ok: false,
      response: jsonResponse(503, {
        error: "instruction_version_lock_unavailable",
        message: "the InstructionVersion store has no per-key lock, so the write was refused",
      }),
    };
  }
  return outcome.value;
}
