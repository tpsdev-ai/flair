import { databases } from "harper";
import { resolveAgentAuth, allowVerified, allowAdmin } from "./agent-auth.js";
import { agentIsAdmin, agentRecordIsAdmin, reconcileAdminFields } from "./agent-admin.js";
import { admitPrincipalWrite, statusWriteRefusal } from "./agent-status-guard.js";
import { applyFederationBookkeeping, applyOriginatorInstanceId, dropClientFederationBookkeeping, idTargetMismatchDenial, resolveStoredRow, stampOriginatorOnCreate } from "./originator-instance.js";
import { currentInstanceId, localInstanceId } from "./instance-identity.js";
import { AGENT_ID_ERROR, invalidAgentIdMessage, isValidAgentId } from "../src/lib/agent-id-rule.js";
import { AGENT_HOME_STAMP_FIELD, AGENT_PRINCIPAL_WRITE_BACK_FIELD, AGENT_PRINCIPAL_WRITE_BACK_NO_ROW_ERROR, isForeignAgentHome, isHomeLessAgentRow, isSyncOriginatedAgentRow, pickPrincipalWriteBackFields } from "../src/lib/agent-home-fields.js";
import { withOwnedTransaction } from "./request-transaction.js";
import { txnFault, txnPausePoint } from "./txn-pause-point.js";
import { INVALID_AGENT_KIND, invalidAgentKindMessage, isAgentKindInput } from "../src/lib/principal-kind.js";
import { isPrincipalDeactivated } from "../src/lib/principal-status.js";
import { classifyPrincipalRecord, refusePrincipal } from "./principal-policy.js";
import { patchCreateRefusal } from "./table-patch-policy.js";
import { writeAgentVerb } from "./agent-verb-write.js";

/**
 * A shallow copy of a supplied record, taken before the handler's first await,
 * so the kind and id it checks are the ones it writes even if the caller changes
 * its own object meanwhile. An `id` or `kind` the spread skips (non-enumerable or
 * inherited) is copied too. A value that is not a non-array object passes through.
 */
function snapshotRecord(content: any): any {
  if (content == null || typeof content !== "object" || Array.isArray(content)) return content;
  const copy = { ...content };
  for (const key of ["id", "kind"]) if (!Object.hasOwn(copy, key) && key in content) copy[key] = content[key];
  return copy;
}

/**
 * A refused Agent kind write (flair#2084): an Error carrying the HTTP status
 * and the reason code. The guards below THROW it. post() and patch() answer it
 * as a JSON `{error, message}` Response. put() lets it propagate to Harper,
 * which answers a REST PUT with its status, rejects that element of a
 * collection PUT,
 * and answers an otherwise admitted retained MQTT 5 QoS 1 publish over
 * WebSocket with PUBACK 0x87 (stored kind) or 0x80 (supplied kind).
 */
class AgentWriteRefusal extends Error {
  constructor(readonly code: string, readonly statusCode: number, message: string) {
    super(message);
    this.name = "AgentWriteRefusal";
  }

  response(): Response {
    return new Response(JSON.stringify({ error: this.code, message: this.message }), {
      status: this.statusCode, headers: { "content-type": "application/json" },
    });
  }
}

/** Throws a 400 `invalid_agent_kind` when the body supplies a kind other than absent, "agent" or "human". */
function requireAgentKindInput(content: any): void {
  if (content == null || typeof content !== "object") return;
  if (!isAgentKindInput(content.kind)) {
    throw new AgentWriteRefusal(INVALID_AGENT_KIND, 400, invalidAgentKindMessage(content.kind));
  }
}

/**
 * Throws the principal policy's 403 (`surface_principal_dormant` or
 * `principal_policy_invalid`) when a stored Agent row's kind may not act. An
 * absent row is the caller's decision.
 */
function requireWritableAgentRow(id: unknown, row: unknown, layer: string): void {
  if (row == null) return;
  const cls = classifyPrincipalRecord(row);
  if (cls.allowed) return;
  const refusal = refusePrincipal(String(id), layer, cls.reason);
  throw new AgentWriteRefusal(refusal.code, refusal.statusCode, refusal.message);
}

/** A guard's refusal as its Response, for a write path that answers rather than throws (post, patch). */
function guardDenial(guard: () => void): Response | null {
  try {
    guard();
    return null;
  } catch (err) {
    if (err instanceof AgentWriteRefusal) return err.response();
    throw err;
  }
}

/** The resource's URL-bound target id (`getId()`), or null when it has none
 *  (an in-process call on a collection resource) or the id is not a scalar. */
function urlBoundId(resource: any): string | number | null {
  try {
    const getId = resource?.getId;
    const id = typeof getId === "function" ? getId.call(resource) : undefined;
    if (typeof id === "string" || typeof id === "number") return id;
  } catch {
    /* getId() threw — no URL-bound target */
  }
  return null;
}

/**
 * The id this write lands on: the URL-bound target (`getId()`) when there is
 * one, otherwise the body `id` (an in-process call, where the body id IS the
 * write key). `present` is true only when an id was SUPPLIED — a body carrying
 * an `id` key whose value is `null` is present, while a body with no `id` key
 * is absent. A non-scalar target is ignored.
 */
function writeTargetId(resource: any, content: any): { present: boolean; value: unknown } {
  const bound = urlBoundId(resource);
  if (bound !== null) return { present: true, value: bound };
  if (content != null && typeof content === "object" && "id" in content && content.id !== undefined) {
    return { present: true, value: content.id };
  }
  return { present: false, value: undefined };
}

/** A 400 refusing a SUPPLIED agent id outside the shared rule, before anything
 *  is written. An ABSENT id is allowed: a collection POST with no `id` key lets
 *  Harper generate one (a UUID, which matches the rule), and a PUT/PATCH with
 *  neither a URL target nor a body id has no id to validate. A body that
 *  supplies `id: null` is present and refused — null is not an id. */
function agentIdDenial(target: { present: boolean; value: unknown }): Response | null {
  if (!target.present) return null;
  if (isValidAgentId(target.value)) return null;
  return new Response(
    JSON.stringify({ error: AGENT_ID_ERROR, message: invalidAgentIdMessage(target.value) }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
}

/**
 * Thrown INSIDE the guarded home stamp's owned transaction to ABORT it when the
 * confirmation read finds the committed row no longer eligible (it gained a home
 * or provenance) or gone. Aborting discards the staged write; the caller maps the
 * reason to the response. See Agent.applyGuardedHomeStamp (flair#2472).
 */
class AgentHomeStampAborted extends Error {
  constructor(readonly reason: "no-row" | "ineligible") {
    super(`agent home stamp aborted: ${reason}`);
    this.name = "AgentHomeStampAborted";
  }
}

/**
 * Thrown INSIDE the guarded principal write-back's owned transaction to ABORT it
 * when the confirmation read finds the committed row no longer eligible: its home
 * differs from the resolved local ID at that read, or the row is gone. Aborting
 * discards the staged write; the caller maps the reason to the response. See
 * Agent.applyGuardedPrincipalWriteBack (flair#2473).
 */
class PrincipalWriteBackAborted extends Error {
  constructor(readonly reason: "no-row" | "foreign") {
    super(`agent principal write-back aborted: ${reason}`);
    this.name = "PrincipalWriteBackAborted";
  }
}

/**
 * Agent resource — serves as the Principal table in 1.0.
 *
 * The Agent table is extended (not replaced) to serve as the Principal
 * model. The `kind` field distinguishes humans from agents. Pre-1.0
 * records without `kind` are treated as agents with default trust tier.
 *
 * Principal fields added in 1.0:
 *   - kind: "human" | "agent"
 *   - displayName: human-friendly label
 *   - status: "active" | "deactivated"
 *   - defaultTrustTier: "endorsed" | "corroborated" | "unverified"
 *   - admin: boolean
 *   - runtime: how to reach this principal
 *   - subjects: soul-level subject interests
 */
export class Agent extends (databases as any).flair.Agent {
  // Self-authorize now that the global gate is non-rejecting. Verified agents read
  // the principal table for discovery. An agent that is not an administrator
  // updates only its OWN record, with PATCH (the patch handler enforces
  // ownership); an Agent PUT is an administrator operation (put() refuses any
  // other caller). Creating/deleting principals is admin-only (flair_agent
  // grant: insert=false, delete=false). Anonymous denied throughout.
  allowRead()   { return allowVerified((this as any).getContext?.()); }
  allowCreate() { return allowAdmin((this as any).getContext?.()); }
  allowUpdate() { return allowVerified((this as any).getContext?.()); }
  allowDelete() { return allowAdmin((this as any).getContext?.()); }

  async post(content: any, context: any) {
    content = snapshotRecord(content);
    // flair#2359 — the ONE agent-ID rule, before any field is defaulted or
    // written. A create must never store an id AgentSeed would refuse.
    const idDenial = agentIdDenial(writeTargetId(this, content));
    if (idDenial) return idDenial;

    // flair#2084 — a supplied kind is checked before it is defaulted below.
    const kindDenial = guardDenial(() => requireAgentKindInput(content));
    if (kindDenial) return kindDenial;

    const now = new Date().toISOString();

    // Backward compat: set type for legacy code
    content.type ||= "agent";

    // 1.0 Principal defaults
    content.kind ||= "agent";
    content.status ||= "active";
    content.displayName ||= content.name;

    // flair#941 — the two admin fields are reconciled BEFORE anything derives
    // from them, so `role` and `admin` agree on disk whichever one the caller
    // used. Replaces `content.admin ??= false`, which defaulted the mirror
    // without ever consulting the authority: a caller who passed role:"admin"
    // got a record that was an admin at the gate and a non-admin to every
    // reporter. allowCreate() is allowAdmin(), so this path is admin-only.
    reconcileAdminFields(content);

    // Trust tier defaults per kind — derived from the SAME predicate the gate
    // uses, so an admin principal cannot land on the non-admin default just
    // because the caller spelled admin the other way.
    if (!content.defaultTrustTier) {
      content.defaultTrustTier = agentRecordIsAdmin(content) ? "endorsed" : "unverified";
    }

    content.createdAt = now;
    content.updatedAt = now;

    // Write-time originatorInstanceId (federation-edge-hardening slice 1): a
    // post() is a CREATE — stamp this instance's own id, ignoring any
    // request-body value. See resources/originator-instance.ts for the full
    // contract (create/update rule; the federation merge path is the raw
    // table writer and never consults a body).
    await stampOriginatorOnCreate(content);
    dropClientFederationBookkeeping(content);

    return super.post(content, context);
  }

  /**
   * Authorization shared by BOTH mutation paths (PUT → put, PATCH → patch).
   *
   * It lives in one place because it previously lived only in put(), and PATCH
   * does not route through put() — so every rule written here was enforced on
   * one verb and not the other. Returns a Response to send, or null to proceed.
   * put() refuses a caller that is not an administrator before calling this
   * (an Agent PUT is an administrator operation), so the per-record rules
   * below decide a non-admin PATCH.
   *
   * Three rules:
   *   1. Only an admin principal may modify a principal OTHER than itself.
   *   2. Only an admin principal may change a principal's ADMIN STATUS — on any
   *      record, including the caller's own. Rule 1 alone never covered this:
   *      an agent editing its own record is inside its rights for ordinary
   *      fields (runtime, displayName, subjects) and must not be for the fields
   *      that decide whether it is an administrator.
   *   3. A non-admin caller may not write `status` — the principal's LIFECYCLE
   *      state — on any record, including its own (flair#2108). A body that
   *      includes `status` is refused whole, so the other fields in that
   *      request are not written either.
   *
   * `internal` (in-process maintenance, federation merge) and admin agents pass
   * through unchanged.
   */
  private async authorizePrincipalWrite(content: any): Promise<Response | null> {
    return this.authorizePrincipalWriteOn(content, await resolveAgentAuth((this as any).getContext?.()), null);
  }

  /**
   * The same three rules, decided on a verdict resolved ONCE by the caller and
   * on a row that caller already holds: `fresh` is the row the ordinary PATCH
   * read under the key (flair#3489 slice 3). `null` means the caller has no
   * such read, and the rules take `super.get()`: put(), and patch()'s first
   * check before the key, which its check under the key repeats.
   */
  private async authorizePrincipalWriteOn(
    content: any,
    auth: Awaited<ReturnType<typeof resolveAgentAuth>>,
    fresh: { present: boolean; row: Record<string, any> | null } | null,
  ): Promise<Response | null> {
    // A trusted internal call and an administrator are admitted here. Anonymous
    // and any verdict kind the auth resolver does not define are refused before
    // any mutation. A non-admin agent goes on to the rules below: a body with
    // `status` is refused (rule 3); without it, rules 1 and 2 decide.
    const admission = admitPrincipalWrite(auth);
    if (admission === "internal" || admission === "admin") return null;
    if (admission === "deny") {
      const anonymous = (auth as { kind?: unknown }).kind === "anonymous";
      return new Response(
        JSON.stringify({ error: anonymous ? "authentication required" : "unrecognized caller verdict; refused" }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    // admission === "non-admin" here. Narrow the type (and stay fail-closed if a
    // future verdict shape ever slipped past admitPrincipalWrite).
    if (auth.kind !== "agent") {
      return new Response(JSON.stringify({ error: "unrecognized caller verdict; refused" }), {
        status: 401, headers: { "content-type": "application/json" },
      });
    }

    // 3. A non-admin caller may not write `status`, on ANY row, including its
    // own. Refused before the target-row update, so nothing in the request is
    // applied.
    const statusDenial = statusWriteRefusal(content, false);
    if (statusDenial) return statusDenial;

    const existing = fresh ? fresh.row : await Promise.resolve(super.get()).catch(() => null);

    // 1. Only admin principals can modify OTHER principals.
    if (existing && existing.id !== auth.agentId) {
      return new Response(JSON.stringify({ error: "only admin principals can modify other principals" }), {
        status: 403, headers: { "content-type": "application/json" },
      });
    }

    // 2. Only admin principals can change admin status. Both sides of the
    // comparison read the AUTHORITY, `role` (resources/agent-admin.ts), never
    // the `admin` mirror: the role of the row read above, against the role
    // that row would have once the body is merged onto it and reconciled
    // (reconcileAdminFields turns `admin: true` into `role: "admin"`), which is
    // how patch() reconciles. An ordinary self-update that names neither field
    // is unaffected, and a write whose reconciled role keeps the read row's
    // authority is admitted. For a change an administrator commits after this
    // read, see patch().
    const touchesPrivilegeFields =
      content != null && typeof content === "object" && ("role" in content || "admin" in content);
    if (touchesPrivilegeFields) {
      const isAdminNow = agentRecordIsAdmin(existing);
      const wouldBeAdmin = agentRecordIsAdmin(reconcileAdminFields({ ...(existing ?? {}), ...content }));
      if (wouldBeAdmin !== isAdminNow) {
        return new Response(JSON.stringify({ error: "only admin principals can change a principal's admin status" }), {
          status: 403, headers: { "content-type": "application/json" },
        });
      }
    }

    return null;
  }

  async put(content: any) {
    content = snapshotRecord(content);
    // flair#2359 — refuse an id outside the shared rule before any read or
    // write.
    const idDenial = agentIdDenial(writeTargetId(this, content));
    if (idDenial) return idDenial;

    // An Agent PUT is an administrator operation (flair#2696). It is a full
    // replacement. The server sets these fields, whatever the body says: the
    // id is the URL's target (a trusted in-process call with no URL target uses
    // its body id); createdAt, publicKey, originatorInstanceId and
    // the receiver federation fields (_originatorInstanceId, _syncedFrom,
    // _syncedAt) are carried from the stored row; updatedAt is set here; and
    // role and admin are reconciled (an admin role or `admin: true` sets both,
    // otherwise admin is false). Every other field comes from the body, so an
    // ordinary field the body omits (`status` and `role` included) is not kept.
    // An agent that is not an administrator updates its own record with PATCH,
    // which merges the body into the stored row. Only an administrator or a
    // trusted internal call goes past this point; anonymous and unrecognized
    // verdicts are refused (by Harper's allowUpdate()/allowCreate() checks or
    // by authorizePrincipalWrite). "Administrator" is the caller verdict
    // authorizePrincipalWrite uses too: for a signed request, the decision the
    // request gate took from the Agent row it verified the signature against
    // (agentIsAdmin in resources/agent-auth.ts: role "admin" on that row, or an
    // id FLAIR_ADMIN_AGENTS names).
    if (admitPrincipalWrite(await resolveAgentAuth((this as any).getContext?.())) === "non-admin") {
      return new Response(JSON.stringify({
        error: "agent_put_admin_only",
        message: "an Agent PUT is an administrator operation; to update your own agent record, use PATCH",
      }), { status: 403, headers: { "content-type": "application/json" } });
    }
    const denial = await this.authorizePrincipalWrite(content);
    if (denial) return denial;

    // A PUT updates an EXISTING row (flair#2696). Harper's put is an upsert; an
    // Agent PUT does not create one. 404 is the repo's "not found / use the
    // other route" status (resources/table-patch-policy.ts, resources/Memory.ts's
    // reindex_row_not_found), and the message names POST /AgentSeed, a creation
    // path. flair#2084 — at both missing-row exits (this read and the
    // re-read's "gone"), a supplied kind other than "agent", "human" or absent
    // is refused first. That refusal and the stored-row reads' denials are
    // thrown: a returned Response is a fulfilled result, which an otherwise
    // admitted retained MQTT 5 QoS 1 publish over WebSocket acknowledges as a
    // success (thrown, a lookup or input-kind failure answers PUBACK 0x80) and
    // a collection PUT counts as a successful element.
    const requiresExisting = () => new Response(JSON.stringify({
      error: "agent_put_requires_existing",
      message: "an Agent PUT updates an existing agent; to create an agent, use POST /AgentSeed",
    }), { status: 404, headers: { "content-type": "application/json" } });
    // Test-only: inert unless the fault-injection env opt-in is set and armed.
    const readFault = () => txnFault("agent-put-read");

    // The stored row, resolved by the write's target id; a body/URL mismatch or
    // a failed read refuses the write, and a missing row is refused.
    const resolvedOriginRow = await resolveStoredRow(this, "Agent", content, () => super.get(), undefined, readFault);
    if (resolvedOriginRow.denial) throw resolvedOriginRow.denial;
    if (!resolvedOriginRow.row) {
      requireAgentKindInput(content);
      return requiresExisting();
    }

    // Test-only: inert unless the fault-injection env opt-in is set and armed.
    // Holds the PUT after the stored-row read above, before the owned
    // transaction below, so a deletion or a key rotation can commit in between
    // (test/integration/agent-put-race-2696.test.ts).
    const prePause = txnPausePoint("agent-put-pre");
    if (prePause) await prePause;

    // The replacement is built and written inside a FRESH OWNED transaction
    // (withOwnedTransaction detaches the request's), from a re-read of the row
    // in that transaction, never from the read above, which a deletion or a key
    // rotation may have overtaken. Harper stamps a transaction's writes with one
    // time, taken at its first read (here, the re-read), and applies the writes
    // to a row in the order of those times:
    //   - a deletion or rotation committed before the re-read is SEEN by it: a
    //     row the re-read finds absent is refused (the PUT never re-creates it),
    //     and the immutable fields are taken from the re-read row
    //     (test/integration/agent-put-race-2696.test.ts commits both here);
    //   - one whose own transaction takes its time after the re-read carries a
    //     later time, so Harper applies it after this write (a deletion stays
    //     deleted, a rotated key stands).
    // Not covered: a write whose own transaction took its time before the
    // re-read and commits after it. There is no compare-and-set; per-id
    // serialization is tracked in flair#2478.
    const outcome = await withOwnedTransaction((this as any).getContext?.(), async (c: unknown) => {
      const current = await resolveStoredRow(this, "Agent", content, () => super.get(), c, readFault);
      if (current.denial) throw current.denial;
      if (!current.row) requireAgentKindInput(content);
      const stored = current.row;
      if (!stored) return { kind: "gone" as const };
      // flair#2084 — after admission and target resolution, a stored row whose
      // kind may not act is refused (403) before the supplied kind is checked
      // (400). Both throw, so an otherwise admitted retained MQTT 5 QoS 1
      // publish over WebSocket is answered PUBACK 0x87 or 0x80, not a success.
      requireWritableAgentRow(stored.id, stored, "agent-put");
      requireAgentKindInput(content);

      content.updatedAt = new Date().toISOString();

      // Immutable fields: a full replacement carries the STORED values, ignoring
      // any client-supplied value, the way Integration.put carries its stored
      // createdAt forward. A key is rotated by `flair agent rotate-key`, an
      // `update` through Harper's operations API, not by this PUT.
      content.createdAt = stored.createdAt;
      content.publicKey = stored.publicKey;

      // Keep the two admin fields agreeing on disk — see resources/agent-admin.ts.
      // Only an administrator or a trusted internal call reaches here (see the
      // refusal at the top of put()), so this normalises an authorized intent.
      reconcileAdminFields(content);

      // Write-time originatorInstanceId — see post() above /
      // resources/originator-instance.ts. An UPDATE keeps the stored value (a
      // body value never replaces or clears it).
      await applyOriginatorInstanceId(content, stored);
      applyFederationBookkeeping(content, stored);

      // The resource's write joins the owned transaction: Harper resolves an
      // instance write's transaction from its context at write time. A resource
      // bound to a URL target writes to that target. An in-process call on a
      // collection resource has no URL target, so the write names the body id
      // (the id resolveStoredRow read the row by) as its target explicitly.
      const bound = urlBoundId(this);
      const result = bound !== null
        ? await super.put(content)
        : await super.put(writeTargetId(this, content).value, content);
      return { kind: "written" as const, result };
    });
    if (outcome.kind === "gone") return requiresExisting();
    return outcome.result;
  }

  /**
   * PATCH → Harper's partial update (`Resource.patch(data, query)`; see
   * harper/dist/server/REST.js's method switch and Resource.js's static patch).
   *
   * This override exists because there was none. Every per-record authorization
   * rule this resource enforces was written in put(), and PATCH does not route
   * through put() — so none of those rules ran on a PATCH. allowUpdate() is
   * allowVerified(), which means the only check a PATCH ever met was "are you
   * some verified agent"; the rules that make the principal table safe (you may
   * only edit yourself; you may not change your own admin status) were not
   * among them.
   *
   * That is the shape flair#941 keeps running into: a check that reads as
   * complete because it exists, and simply is not on the path the caller took.
   * Both verbs now share authorizePrincipalWrite().
   */
  async patch(content: any, query?: any) {
    content = snapshotRecord(content);
    // flair#2359 — refuse an id outside the shared rule before any read or
    // write.
    const idDenial = agentIdDenial(writeTargetId(this, content));
    if (idDenial) return idDenial;

    // flair#3489 slice 3 — for the ordinary PATCH the caller's verdict is
    // resolved ONCE, here, before the key, and the decisions under the key take
    // their authority from it. Resolving it again there would refuse a PATCH
    // that was admitted while its caller was active, which flair#2696 case (b)
    // pins as stored.
    const auth = await resolveAgentAuth((this as any).getContext?.());
    const denial = await this.authorizePrincipalWriteOn(content, auth, null);
    if (denial) return denial;

    // flair#2472 — the guarded home stamp, the write `flair agent stamp-home
    // --apply` sends. This is NOT an ordinary merge: it decides and writes
    // inside a FRESH OWNED transaction (see applyGuardedHomeStamp), never from
    // the request's pinned read snapshot. Handled before the generic merge so
    // it does not stamp a row that its owned read or its confirmation read sees
    // with a home or provenance, and does not re-create a row either read finds
    // absent.
    if (content != null && typeof content === "object" && content[AGENT_HOME_STAMP_FIELD] === true) {
      delete content[AGENT_HOME_STAMP_FIELD];
      return this.applyGuardedHomeStamp(content);
    }

    // flair#2473 — the guarded write-back `flair principal add` sends when its
    // create-only insert was SKIPPED: the row exists, so the record is written
    // back WITHOUT the home field. It runs in a FRESH OWNED transaction (see
    // applyGuardedPrincipalWriteBack) and refuses when its owned read or its
    // confirmation read sees a stored home differing from the resolved local ID.
    //
    // Any admitted administrator or trusted internal caller can send the flag.
    // It writes only the allow-list in applyGuardedPrincipalWriteBack.
    // Admitted non-admin callers follow the ordinary PATCH path, which strips
    // a client-supplied home and federation bookkeeping.
    if (content != null && typeof content === "object" && content[AGENT_PRINCIPAL_WRITE_BACK_FIELD] === true) {
      delete content[AGENT_PRINCIPAL_WRITE_BACK_FIELD];
      const admission = admitPrincipalWrite(await resolveAgentAuth((this as any).getContext?.()));
      if (admission === "admin" || admission === "internal") {
        return this.applyGuardedPrincipalWriteBack(content);
      }
    }

    // flair#3489 slice 3 — the id to lock is the URL-bound id. Without one
    // there is no row to serialize and nothing Harper would write (it refuses a
    // PATCH without a primary key, 400); a body id is never locked.
    const target = urlBoundId(this);
    if (target === null) {
      return new Response(JSON.stringify({
        error: "agent_patch_requires_id",
        message: "a PATCH updates one agent; name it in the URL: PATCH /Agent/<id>",
      }), { status: 400, headers: { "content-type": "application/json" } });
    }

    // Test-only: inert unless the fault-injection env opt-in is set and armed.
    // Holds an ordinary PATCH after authorizePrincipalWrite's read and decision,
    // BEFORE the key, so an administrator's change can commit in between
    // (test/integration/agent-patch-race-2696.test.ts). A hold under the key
    // stays below AGENT_LOCK_HOLD_LIMIT_MS, so this pause may not move.
    const prePause = txnPausePoint("agent-patch-pre");
    if (prePause) await prePause;

    // A body that is not an object carries no field to merge: Harper refuses it
    // (400) and nothing is written, so it needs no key.
    if (content == null || typeof content !== "object") return super.patch(content, query);

    // A body id that is not a string or number, or that disagrees with the
    // address the PATCH was sent to, names no row this write lands on: refused
    // 400 before the key, as resolveStoredRow refuses it on PUT.
    if (content.id != null && ((typeof content.id !== "string" && typeof content.id !== "number") || String(content.id) !== String(target))) {
      return idTargetMismatchDenial(content.id, target);
    }

    // The ordinary PATCH now decides and writes inside an owned transaction
    // under this id's key (resources/agent-verb-write.ts): the row and every
    // decision input taken from it are read again there, and the staged write
    // applies only to that row. When another write changes the row before this
    // one commits, this PATCH answers 409 and the other write stands. What that
    // does not cover is in the helper's header. A trusted internal call gets an
    // administrator's priority for the key, but not the fence exemption.
    const admin = auth.kind === "agent" && auth.isAdmin === true;
    // A non-administrator never takes the key of an id that is not its own. A
    // stored row of another principal is refused 403 above; without a row it
    // would create one, which is refused here as the table guard refuses it.
    // Over REST, allowCreate() refuses that case before this method runs.
    if (auth.kind === "agent" && !admin && String(auth.agentId) !== String(target)) {
      const kindDenial = guardDenial(() => requireAgentKindInput(content));
      if (kindDenial) return kindDenial;
      throw patchCreateRefusal("Agent", auth);
    }
    const result = await writeAgentVerb<unknown>(
      {
        context: (this as any).getContext?.(),
        store: (databases as any).flair.Agent.primaryStore,
        table: (databases as any).flair.Agent,
        id: target,
        admin: admin || auth.kind === "internal",
        establishes: admin && "status" in content,
      },
      async (fresh) => {
        // Decide again ONLY the caller's own administrator status, and only
        // narrow: a caller admitted as an administrator from its own stored row,
        // writing its own row, must still be an active administrator on the
        // fresh row. Otherwise it goes on as a non-administrator, so it can
        // neither take back a removed role nor write `status` over its own
        // deactivation. A grant that commits while it waits adds no rights.
        const effective = auth.kind === "agent" && admin && auth.adminFromRow === true && String(auth.agentId) === String(target)
          ? { ...auth, isAdmin: agentIsAdmin(auth.agentId, fresh.row) && !isPrincipalDeactivated(fresh.row) }
          : auth;
        const freshDenial = await this.authorizePrincipalWriteOn(content, effective, fresh);
        if (freshDenial) return { kind: "refused" as const, response: freshDenial };
        // flair#2084 — after admission and target resolution, a stored row whose
        // kind may not act is refused (403) before the supplied kind is checked
        // (400), and both before any write.
        const targetDenial = guardDenial(() => requireWritableAgentRow(fresh.row?.id ?? target, fresh.row, "agent-patch"));
        if (targetDenial) return { kind: "refused" as const, response: targetDenial };
        const kindDenial = guardDenial(() => requireAgentKindInput(content));
        if (kindDenial) return { kind: "refused" as const, response: kindDenial };
        // A non-administrator's PATCH never creates a row. The table guard
        // (resources/table-patch-policy.ts) asks this of the row loaded before
        // the handler ran, so it is asked again here, on the fresh row.
        if (!fresh.present) {
          const createRefusal = patchCreateRefusal("Agent", effective);
          if (createRefusal) throw createRefusal;
        }
        // A partial update must not be able to leave the record's two admin
        // fields disagreeing, so reconcile against the MERGED result rather than
        // the patch alone — patching only `role` has to carry the mirror with it.
        if ("role" in content || "admin" in content) {
          const merged = reconcileAdminFields({ ...(fresh.row ?? {}), ...content });
          content.role = merged.role;
          content.admin = merged.admin;
        }
        // Immutable fields, matching put().
        delete content.createdAt;
        delete content.publicKey;
        // flair#1965 r2: an EXISTING row keeps its stored originatorInstanceId
        // (a body value is dropped); a PATCH whose URL target has no stored row
        // is a CREATE when it reaches the table and must stamp the local id
        // (resources/originator-instance.ts).
        await applyOriginatorInstanceId(content, fresh.row);
        applyFederationBookkeeping(content, fresh.row);
        content.updatedAt = new Date().toISOString();
        return { kind: "written" as const, value: await super.patch(content, query) };
      },
    );
    return result.kind === "refusal" ? result.response : result.value;
  }

  /**
   * The guarded home stamp (flair#2472), the ONE write `flair agent stamp-home
   * --apply` sends. It is decided and applied inside a FRESH OWNED transaction,
   * never from the request's pinned read snapshot.
   *
   * Harper loads `/Agent/:id` before this override runs, so the request context
   * already carries this row in its read snapshot. A decision made from that
   * snapshot is stale: a federation merge or another creator that commits in
   * between is invisible. `withOwnedTransaction` detaches the request's
   * transaction for this call and reads the row in a scope this call OWNS.
   *
   * The rules, evaluated inside that owned transaction:
   *   - this instance's own id — never the request body's — is the value stamped.
   *     It is read from the CURRENT `Instance` table at the start of the owned
   *     transaction (`currentInstanceId`, a fresh read every call — never the
   *     process-cached `localInstanceId`, which keeps a successful id after the
   *     table changes). If it could not confirm a single canonical Instance row,
   *     the write is REFUSED by name
   *     (`agent_home_stamp_no_instance`, 409) and nothing is staged;
   *   - a row the owned read finds absent is refused (404, `agent_home_stamp_no_row`);
   *     a stamp NEVER creates, so a row whose deletion that read sees is not
   *     re-created;
   *   - a row that is not home-less, or that carries federation-sync provenance,
   *     is reported `stamped: false` (a 200, nothing written, no `updatedAt` change);
   *   - otherwise the update is STAGED, then the COMMITTED row is re-read in an
   *     explicit fresh context (never this transaction's snapshot or its staged
   *     write). A row that confirmation read sees with a home or provenance, or
   *     sees as gone, ABORTS this owned transaction and discards the staged write.
   *
   * The guarded writes do not use compare-and-set: a home or provenance committed, or a deletion
   * or an `Instance` table change made, after the read that checked it and before
   * this transaction's commit is still not seen (the residual window; per-id
   * serialization is tracked in flair#2478).
   *
   * The CLI reports a row `stamped` only when this resource confirms it applied
   * the stamp (`stamped: true`): a read-back that merely shows this instance's
   * home is not enough — another writer may have set it.
   */
  private async applyGuardedHomeStamp(content: any): Promise<Response> {
    const admission = admitPrincipalWrite(await resolveAgentAuth((this as any).getContext?.()));
    if (admission !== "admin" && admission !== "internal") {
      return new Response(
        JSON.stringify({ error: "agent_home_stamp_forbidden", message: "the home stamp is an administrator or trusted-internal write" }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    }
    const target = writeTargetId(this, content);
    const id = target.present && (typeof target.value === "string" || typeof target.value === "number")
      ? String(target.value)
      : null;
    const noRow = () => new Response(
      JSON.stringify({ error: "agent_home_stamp_no_row", message: "could not confirm a stored agent row to stamp" }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
    const ineligible = () => new Response(
      JSON.stringify({ id, stamped: false, reason: "ineligible" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    if (id === null) return noRow();

    // Could not confirm a single canonical Instance row: refuse with nothing staged.
    const noInstance = () => new Response(
      JSON.stringify({ error: "agent_home_stamp_no_instance", message: "could not confirm a single canonical Instance row to stamp as the home; the row was not written" }),
      { status: 409, headers: { "content-type": "application/json" } },
    );

    const table = (databases as any).flair?.Agent;
    const readRow = async (context: unknown): Promise<Record<string, any> | null> => {
      if (!table || typeof table.get !== "function") return null;
      const row = await table.get(id, context);
      return row && typeof row === "object" && !(row instanceof Response) ? row : null;
    };
    const eligible = (row: Record<string, any>): boolean => isHomeLessAgentRow(row) && !isSyncOriginatedAgentRow(row);
    const updatedAt = new Date().toISOString();
    let outcome: { kind: "no-instance" | "no-row" | "ineligible" | "applied" };
    try {
      outcome = await withOwnedTransaction((this as any).getContext?.(), async (c: unknown) => {
        // The value to stamp: this instance's id from the Instance table AS IT IS
        // NOW (a fresh read, never the process cache), resolved BEFORE the
        // eligibility read (flair#2478 pattern) so nothing awaits between that
        // read and the staging, where a writer could commit unseen by the
        // confirmation read.
        const home = await currentInstanceId();
        if (home === null) return { kind: "no-instance" as const };
        const stampBody = { originatorInstanceId: home, updatedAt };
        // The row as this call OWNS it — a scope the request's snapshot does not pin.
        const stored = await readRow(c);
        if (stored === null) return { kind: "no-row" as const };
        // flair#2084 — a row whose kind may not act is refused (403) before the
        // supplied kind is checked (400), and both before staging.
        requireWritableAgentRow(id, stored, "agent-home-stamp");
        requireAgentKindInput(content);
        if (!eligible(stored)) return { kind: "ineligible" as const };
        if (!table || typeof table.update !== "function") return { kind: "no-row" as const };
        // STAGE the write of the home and updatedAt in this transaction's own scope.
        await table.update(id, stampBody, c);
        // Test-only: inert unless the fault-injection env opt-in is set and armed.
        // The name is a DIRECT string literal at the call site (flair#2382's
        // checker scans resources/ and src/ and resolves only literals); it must
        // stay equal to AGENT_HOME_STAMP_PAUSE_POINT, which the integration test
        // arms (test/integration/agent-home-2433.test.ts).
        const pause = txnPausePoint("agent-home-stamp");
        if (pause) await pause;
        // CONFIRM the COMMITTED row (an explicit fresh context, never this
        // transaction's snapshot or its staged write) is still eligible. A row
        // that gained a home or provenance, or that is gone, ABORTS this owned
        // transaction: the staged write is discarded and the caller is told.
        const committed = await readRow({});
        if (committed === null) throw new AgentHomeStampAborted("no-row");
        // flair#2084 — a committed row whose kind may not act aborts the staged stamp.
        requireWritableAgentRow(id, committed, "agent-home-stamp");
        if (!eligible(committed)) throw new AgentHomeStampAborted("ineligible");
        return { kind: "applied" as const };
      });
    } catch (err) {
      if (err instanceof AgentHomeStampAborted) return err.reason === "no-row" ? noRow() : ineligible();
      if (err instanceof AgentWriteRefusal) return err.response();
      throw err;
    }

    if (outcome.kind === "no-instance") return noInstance();
    if (outcome.kind === "no-row") return noRow();
    if (outcome.kind === "ineligible") return ineligible();
    return new Response(
      JSON.stringify({ id, stamped: true }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  /**
   * The guarded write-back (flair#2473), the ONE write `flair principal add`
   * sends when its create-only `insert` was SKIPPED because the row already
   * exists. It runs inside a FRESH OWNED transaction, never from the request's
   * pinned read snapshot, and it refuses by name in these cases:
   *
   *   - the row is ABSENT (at the owned read before staging, or at the
   *     confirmation read): Harper's `table.update` would INSERT a missing row,
   *     so a deletion either read sees leaves the table without the row rather
   *     than re-creating it home-less (404, `agent_principal_write_back_no_row`);
   *   - a non-empty string stored home differs from the resolved local ID
   *     (`localInstanceId()`, cached after its first success, or null):
   *     the write is refused (`originator_instance_immutable`);
   *   - the stored row's kind may not act (403, the principal policy's code),
   *     at the owned read before staging or at the confirmation read, where
   *     it aborts the staged write; and a supplied kind that is not a
   *     supported input (400, `invalid_agent_kind`), before staging
   *     (flair#2084).
   *
   * The body this path writes is the EXPLICIT ALLOW-LIST
   * (`pickPrincipalWriteBackFields`) plus the write key — never a home and never
   * a federation stamp, whatever the request body carried — so an admitted caller
   * cannot use the flag to change a stored home.
   *
   * The update is STAGED first, then the COMMITTED row is re-read in an explicit
   * fresh context. If that read finds no row or a non-empty home differing from
   * the resolved local ID, it ABORTS this owned transaction and discards the
   * staged write. The guarded writes do not use compare-and-set: a home that changes, or a
   * deletion, after the confirmation and before the commit is still not seen (the
   * residual window; per-id serialization is tracked in flair#2478).
   */
  private async applyGuardedPrincipalWriteBack(content: any): Promise<Response> {
    const immutable = () => new Response(
      JSON.stringify({ error: "originator_instance_immutable", message: "originator_instance_immutable: the stored home differs from the resolved local ID; refusing to change it" }),
      { status: 409, headers: { "content-type": "application/json" } },
    );
    const unavailable = () => new Response(
      JSON.stringify({ error: "originator_instance_immutable", message: "could not confirm an eligible agent row for write-back; refusing to change it" }),
      { status: 409, headers: { "content-type": "application/json" } },
    );
    const noRow = () => new Response(
      JSON.stringify({ error: AGENT_PRINCIPAL_WRITE_BACK_NO_ROW_ERROR, message: `${AGENT_PRINCIPAL_WRITE_BACK_NO_ROW_ERROR}: could not confirm a stored agent row; the write-back was refused and did not re-create it` }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
    const target = writeTargetId(this, content);
    const id = target.present && (typeof target.value === "string" || typeof target.value === "number")
      ? String(target.value)
      : null;
    if (id === null) return unavailable();

    // Resolve everything that can yield FIRST (flair#2478 pattern) — this
    // instance's own id — so nothing awaits between the eligibility read and the
    // staging. ONLY the allow-listed fields are written back; the body carries no
    // home field, so the stored home stands.
    const home = await localInstanceId();
    const table = (databases as any).flair?.Agent;
    const body = { ...pickPrincipalWriteBackFields(content), id };
    let outcome: { kind: "refused" | "unavailable" | "no-row" | "applied" };
    try {
      outcome = await withOwnedTransaction((this as any).getContext?.(), async (c: unknown) => {
        if (!table || typeof table.get !== "function" || typeof table.update !== "function") {
          return { kind: "unavailable" as const };
        }
        const stored = await table.get(id, c);
        const storedRow = stored && typeof stored === "object" && !(stored instanceof Response) ? stored : null;
        // Refuse an ABSENT row BEFORE staging: `table.update` would CREATE it, and
        // this write-back must not re-create a row this read finds absent.
        if (storedRow === null) return { kind: "no-row" as const };
        // flair#2084 — a row whose kind may not act is refused (403) before the
        // kind this write-back would write is checked (400), and both before staging.
        requireWritableAgentRow(id, storedRow, "agent-principal-write-back");
        requireAgentKindInput(body);
        if (isForeignAgentHome(storedRow, home)) return { kind: "refused" as const };
        // STAGE the write-back in this transaction's own scope.
        await table.update(id, body, c);
        // Test-only: inert unless the fault-injection env opt-in is set and armed.
        const pause = txnPausePoint("agent-principal-write-back");
        if (pause) await pause;
        // CONFIRM the COMMITTED row is present and has no non-empty home differing
        // from the resolved local ID; otherwise abort and discard the staged write.
        const committed = await table.get(id, {});
        const committedRow = committed && typeof committed === "object" && !(committed instanceof Response) ? committed : null;
        if (committedRow === null) throw new PrincipalWriteBackAborted("no-row");
        // flair#2084 — a committed row whose kind may not act aborts the staged write.
        requireWritableAgentRow(id, committedRow, "agent-principal-write-back");
        if (isForeignAgentHome(committedRow, home)) throw new PrincipalWriteBackAborted("foreign");
        return { kind: "applied" as const };
      });
    } catch (err) {
      if (err instanceof PrincipalWriteBackAborted) return err.reason === "no-row" ? noRow() : immutable();
      if (err instanceof AgentWriteRefusal) return err.response();
      throw err;
    }

    if (outcome.kind === "no-row") return noRow();
    if (outcome.kind === "unavailable") return unavailable();
    if (outcome.kind === "refused") return immutable();
    return new Response(
      JSON.stringify({ id, writtenBack: true }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
}
