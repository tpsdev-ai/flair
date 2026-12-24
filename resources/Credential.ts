import { databases } from "harper";
import { isDeepStrictEqual } from "node:util";
import { resolveAgentAuth, allowVerified } from "./agent-auth.js";
import { guardOwnerFieldImmutable, ownerCheckUnavailable } from "./owner-field-guard.js";
import { deleteOwnedRow } from "./owner-delete-recheck.js";
import { txnPausePoint } from "./txn-pause-point.js";
import { withOwnedTransaction, withSharedWriteTransaction } from "./request-transaction.js";
import { principalPolicyResponse, requirePrincipalPolicy } from "./principal-policy.js";
import { checkRateLimit, rateLimitResponse } from "./rate-limiter.js";
import { makeReadScope, makeScopedSearch, stampAttribution, UNAUTH } from "./record-type-kit.js";
import { isForbiddenOwnerMutation, ownerMutationRefusal } from "./record-owner-guard.js";
import { IDP_MAPPING_ADMIN_ONLY, IDP_MAPPING_IDENTITY_FIELDS, IDP_MAPPING_REFUSAL_MESSAGE, isIdpMappingChange } from "../src/lib/idp-mapping-rule.js";
import { credentialMapsPrincipal, credentialPrincipalId } from "../src/lib/credential-status-rule.js";
import { credentialCollectionQueryAllowed, credentialQueryRefusal, withoutTokenHashes } from "./credential-collection-query.js";
import { wholePathId } from "./path-id.js";

const batchWriteTransactions = new WeakSet<object>();

const credentialReadScope = makeReadScope("owner-only", "principalId");
const credentialScopedSearch = makeScopedSearch(credentialReadScope);

/** 403 for a write src/lib/idp-mapping-rule.ts reserves for administrators and the server. */
function idpMappingRefusal(): Response {
  return new Response(JSON.stringify({ error: IDP_MAPPING_ADMIN_ONLY, message: IDP_MAPPING_REFUSAL_MESSAGE }), {
    status: 403, headers: { "content-type": "application/json" },
  });
}

/**
 * The resource-layer write rules for a verified non-admin agent, applied to one
 * record write: `stored` is the row before the write (null for a create) and
 * `next` the row the write would store.
 *
 *   - A non-admin writes only rows it owns, as every owner-scoped resource does
 *     (the owner refusal, checked first).
 *   - Only an administrator or the server creates an IdP identity mapping,
 *     changes its kind or identity fields, or reactivates it
 *     (src/lib/idp-mapping-rule.ts; the named refusal `idp_mapping_admin_only`).
 *
 * Returns the refusal, or null to proceed.
 */
function nonAdminWriteRefusal(stored: any, next: any, callerId: string): Response | null {
  if (stored && isForbiddenOwnerMutation(stored, "principalId", callerId)) return ownerMutationRefusal("Credential");
  if (isIdpMappingChange(stored, next)) return idpMappingRefusal();
  return null;
}

/** 409 for a write decided on a stored row that then changed. */
function storedRowChanged(message: string): Response {
  return new Response(JSON.stringify({ error: "stored_row_changed", message }), {
    status: 409, headers: { "content-type": "application/json" },
  });
}

/**
 * Run `write`, which stores `next`. When `next` maps a principal, that
 * principal's stored kind is checked in the writing transaction before the
 * write, and read again from committed state after the write is staged. A
 * change after that second read is not seen. `next` is the row as this write
 * alone would leave it: a concurrent write to the same credential is not
 * covered by this check. Refusals are thrown.
 */
async function writeCheckingPrincipalKind(self: any, next: any, write: () => Promise<any>) {
  if (!credentialMapsPrincipal(next)) return write();
  const principalId = credentialPrincipalId(next)!;
  const isStored = async (layer: string, context: any) => {
    const policy = await requirePrincipalPolicy(principalId, (id) => (databases as any).flair.Agent.get(id, context), { missing: "allow", layer });
    if (!policy.ok) throw principalPolicyResponse(policy.refusal);
    return policy.record !== null;
  };
  return withSharedWriteTransaction(self.getContext?.(), async (shared) => {
    const wasStored = await isStored("credential-target", shared);
    const result = await write();
    const staged = txnPausePoint("credential-target-staged");
    if (staged) await staged;
    try {
      if (!(await isStored("credential-target-confirm", {})) && wasStored) {
        throw storedRowChanged("the principal's stored record was removed during the write, so nothing was stored; name a stored principal and retry");
      }
    } catch (err) {
      shared.transaction?.abort?.();
      throw err;
    }
    return result;
  });
}

/** A write body the resource treats as one record: a non-null object that is not an array. */
function isRecordBody(content: unknown): content is Record<string, unknown> {
  return content != null && typeof content === "object" && !Array.isArray(content);
}

/**
 * Credential resource — authentication surfaces for Principals.
 *
 * A Principal can have multiple credentials: passkeys, bearer tokens,
 * Ed25519 signing keys, and IdP links. This resource manages the
 * credential lifecycle: creation, revocation, and lookup.
 *
 * Administrators and trusted internal callers may manage credentials for other
 * principals. Non-admin callers can read only their own credentials.
 *
 * On POST, PUT and PATCH, only an admin or the server creates an IdP identity
 * mapping (kind "idp"), changes its kind or identity fields, or reactivates it
 * (src/lib/idp-mapping-rule.ts). A non-admin agent may relabel and revoke its
 * own; DELETE of its own stays allowed under the owner check.
 */
export class Credential extends (databases as any).flair.Credential {
  /** The path is the row id, whatever it ends with (path-id.ts, flair#3562). */
  static parsePath = wholePathId;

  static getResource(target: any, request: any, options?: any): any {
    if (this === Credential && options?.isCollection && options.method === "put") {
      return CredentialPutBatch.getResource(target, request, options);
    }
    return super.getResource(target, request, options);
  }

  private async writeAgainstStoredRow(stored: any, content: any, write: () => Promise<any>) {
    const ctx = (this as any).getContext?.();
    const inBatch = ctx?.transaction && batchWriteTransactions.has(ctx.transaction);
    if (!inBatch) {
      const pause = txnPausePoint("credential-row-write");
      if (pause) await pause;
    }
    const confirmAndWrite = async (shared: any) => {
      const id = (this as any).getId?.() ?? stored?.id ?? content.id;
      if (id != null) {
        let committed: any;
        try {
          committed = (await (databases as any).flair.Credential.get(id, shared)) ?? null;
        } catch (err) {
          throw ownerCheckUnavailable(err);
        }
        const fields = ["status", "kind", ...IDP_MAPPING_IDENTITY_FIELDS];
        if (!!committed !== !!stored || fields.some((field) => !isDeepStrictEqual(committed?.[field], stored?.[field]))) {
          throw storedRowChanged("the stored record changed; retry the write");
        }
      }
      // A change committed after the confirmation read and before the commit is not seen.
      const beforeWrite = txnPausePoint("credential-row-write-confirmed");
      if (beforeWrite) await beforeWrite;
      return await write();
    };
    return inBatch ? confirmAndWrite(ctx) : withOwnedTransaction(ctx, confirmAndWrite);
  }

  /**
   * Self-authorize (mirrors Soul.ts/Relationship.ts/WorkspaceState.ts). Harper
   * routes some request shapes (e.g. collection-describe `GET /Credential`)
   * OUTSIDE get()/search() entirely, so those in-method checks alone don't
   * cover every path — Credential was the one sibling in this sensitive class
   * missing this gate (#556/#557 swept the others). Deny anonymous/unverified
   * here; get()/search() below still enforce per-agent ownership scoping on
   * top of this for the paths they do see.
   */
  allowRead() { return allowVerified((this as any).getContext?.()); }

  /**
   * Self-authorize creation (same posture as allowRead). allowCreate() admits
   * verified and trusted internal callers; post() independently rejects
   * anonymous callers and applies principal attribution and creation rules.
   */
  allowCreate() { return allowVerified((this as any).getContext?.()); }

  /**
   * Create a credential.  No-forge attribution via stampAttribution
   * ("stamp-default" mode): a non-admin agent's credential is ALWAYS
   * attributed to the authenticated identity — we never trust
   * content.principalId from the body.  An admin may create on behalf of
   * another principal (content.principalId honored if present, else
   * defaults to the admin's own id).  Internal in-process callers keep
   * whatever principalId they pass.
   *
   * Previously Credential had no post() override — the base class's post()
   * ran with no cross-principal check, so any verified caller could create
   * a credential for any principal by setting principalId in the body.
   */
  async post(content: any) {
    const auth = await resolveAgentAuth((this as any).getContext?.());
    if (auth.kind === "anonymous") return UNAUTH();

    // No-forge attribution: stamp principalId from the authenticated
    // identity.  "stamp-default" unconditionally overwrites for non-admin;
    // admin may supply their own value (defaults to admin's id if absent).
    stampAttribution(auth, content, "principalId", "stamp-default", "forbidden: unreachable for stamp-default");

    const rl = checkRateLimit(auth.kind === "agent" ? auth.agentId : "internal");
    if (!rl.allowed) return rateLimitResponse(rl.retryAfterMs!, "credential");

    // Validate kind
    const validKinds = ["webauthn", "bearer-token", "ed25519", "idp"];
    if (!content.kind || !validKinds.includes(content.kind)) {
      return new Response(JSON.stringify({ error: `kind must be one of: ${validKinds.join(", ")}` }), {
        status: 400, headers: { "content-type": "application/json" },
      });
    }

    // A POST creates (Harper refuses an existing id with 409), so there is no
    // stored row: a non-admin may not create an IdP identity mapping.
    if (auth.kind === "agent" && !auth.isAdmin) {
      const denial = nonAdminWriteRefusal(null, content, auth.agentId);
      if (denial) return denial;
    }

    const now = new Date().toISOString();
    content.status = content.status || "active";
    content.createdAt = content.createdAt || now;
    content.updatedAt = now;

    return writeCheckingPrincipalKind(this, content, () => super.post(content));
  }

  async search(query?: any) {
    const auth = await resolveAgentAuth((this as any).getContext?.());

    // Anonymous HTTP must NOT read credentials. (Previously `!authAgent` was
    // treated as trusted/unfiltered — which leaked every credential to an
    // unauthenticated caller once the gate stopped rejecting.)
    if (auth.kind === "anonymous") {
      return new Response(JSON.stringify({ error: "authentication required" }), {
        status: 401, headers: { "content-type": "application/json" },
      });
    }

    // Trusted internal call or admin agent → unfiltered.
    if (auth.kind === "internal" || (auth.kind === "agent" && auth.isAdmin)) {
      return super.search(query);
    }

    // Non-admin agent: scope to own credentials.
    return credentialScopedSearch(auth.agentId, query, (q: any) => super.search(q));
  }

  async get(target?: any) {
    // A collection read (`GET /Credential/`, with or without a query) arrives
    // as a RequestTarget with `isCollection === true`; search() answers it
    // under its owner scope, and rows are returned without token hashes.
    // A query naming an attribute outside CREDENTIAL_QUERY_ATTRIBUTES, in a
    // shape the check does not recognise, or that Harper could not parse, is
    // refused before search() runs.
    if (target && typeof target === "object" && target.isCollection) {
      if (!credentialCollectionQueryAllowed(target)) return credentialQueryRefusal();
      const pause = txnPausePoint("credential-collection-search");
      if (pause) await pause;
      const rows = await this.search(target);
      if (rows instanceof Response) return rows;
      return withoutTokenHashes(rows, target.select);
    }
    const result = await super.get();
    if (!result) return result;

    const auth = await resolveAgentAuth((this as any).getContext?.());

    // Anonymous HTTP must NOT read a credential (previously it fell through the
    // ownership check and returned the record sans tokenHash — a metadata leak).
    if (auth.kind === "anonymous") {
      return new Response(JSON.stringify({ error: "forbidden" }), {
        status: 403, headers: { "content-type": "application/json" },
      });
    }

    // Non-admin agent can only see their own credentials. (Internal + admin pass.)
    if (auth.kind === "agent" && !auth.isAdmin && result.principalId !== auth.agentId) {
      return new Response(JSON.stringify({ error: "forbidden" }), {
        status: 403, headers: { "content-type": "application/json" },
      });
    }

    // Never return token hashes
    const { tokenHash, ...safe } = result;
    return safe;
  }

  // PATCH routes past put(), so the owner-field rule below is enforced on both
  // verbs via the one shared delegate. principalId owns a credential; a non-admin
  // may rotate a token on its OWN credential but never re-point it at another
  // principal. (Self-update stays legitimate — update:true is retained.)
  //
  // A non-admin's PATCH is also held to nonAdminWriteRefusal against the row as
  // the patch would leave it (stored merged with the body).
  async patch(content: any, query?: any) {
    const denial = await guardOwnerFieldImmutable(this, () => super.get(), content, "principalId");
    if (denial) return denial;
    const auth = await resolveAgentAuth((this as any).getContext?.());
    if (auth.kind === "agent" && !auth.isAdmin) {
      if (!isRecordBody(content)) {
        return new Response(JSON.stringify({ error: "a Credential PATCH body must be one record object" }), {
          status: 400, headers: { "content-type": "application/json" },
        });
      }
      let stored: any;
      try {
        stored = (await super.get()) ?? null;
      } catch (err) {
        return ownerCheckUnavailable(err);
      }
      const next = { ...(stored ?? {}), ...content };
      const refusal = nonAdminWriteRefusal(stored, next, auth.agentId);
      if (refusal) return refusal;
      // Without a stored row there is no link to check: super.patch() refuses to create one for a non-admin.
      return this.writeAgainstStoredRow(stored, content, () =>
        stored ? writeCheckingPrincipalKind(this, next, () => super.patch(content, query)) : super.patch(content, query));
    }
    const next = { ...((await super.get()) ?? {}), ...content };
    return writeCheckingPrincipalKind(this, next, () => super.patch(content, query));
  }

  async put(content: any) {
    const __ownerDenial = await guardOwnerFieldImmutable(this, () => super.get(), content, "principalId");
    if (__ownerDenial) return __ownerDenial;
    const auth = await resolveAgentAuth((this as any).getContext?.());

    if (auth.kind === "anonymous") {
      return new Response(JSON.stringify({ error: "authentication required" }), {
        status: 401, headers: { "content-type": "application/json" },
      });
    }

    // Administrators and trusted internal callers may manage credentials for other principals.
    if (auth.kind === "agent" && !auth.isAdmin && content.principalId && content.principalId !== auth.agentId) {
      return new Response(JSON.stringify({ error: "only admin principals can manage other principals' credentials" }), {
        status: 403, headers: { "content-type": "application/json" },
      });
    }

    const rl = checkRateLimit(auth.kind === "agent" ? auth.agentId : "internal");
    if (!rl.allowed) return rateLimitResponse(rl.retryAfterMs!, "credential");

    // Validate kind
    const validKinds = ["webauthn", "bearer-token", "ed25519", "idp"];
    if (!content.kind || !validKinds.includes(content.kind)) {
      return new Response(JSON.stringify({ error: `kind must be one of: ${validKinds.join(", ")}` }), {
        status: 400, headers: { "content-type": "application/json" },
      });
    }

    const now = new Date().toISOString();
    content.principalId = content.principalId || (auth.kind === "agent" ? auth.agentId : content.principalId);
    content.status = content.status || "active";
    content.createdAt = content.createdAt || now;
    content.updatedAt = now;

    // A PUT replaces the row with `content`. These refusals are thrown: Harper
    // answers a thrown Response as the response and abandons the write's
    // transaction.
    if (auth.kind === "agent" && !auth.isAdmin) {
      let stored: any;
      try {
        stored = (await super.get()) ?? null;
      } catch (err) {
        throw ownerCheckUnavailable(err);
      }
      const refusal = nonAdminWriteRefusal(stored, content, auth.agentId);
      if (refusal) throw refusal;
      return this.writeAgainstStoredRow(stored, content, () =>
        writeCheckingPrincipalKind(this, content, () => super.put(content)));
    }

    return writeCheckingPrincipalKind(this, content, () => super.put(content));
  }

  async delete(_: any) {
    const ctx = (this as any).getContext?.();
    const auth = await resolveAgentAuth(ctx);

    if (auth.kind === "anonymous") {
      return new Response(JSON.stringify({ error: "authentication required" }), {
        status: 401, headers: { "content-type": "application/json" },
      });
    }

    if (auth.kind === "agent" && !auth.isAdmin) {
      const existing = await super.get();
      if (existing?.principalId && existing.principalId !== auth.agentId) {
        return new Response(JSON.stringify({ error: "only admin principals can revoke other principals' credentials" }), {
          status: 403, headers: { "content-type": "application/json" },
        });
      }
      // flair#2355: a row that is no longer the caller's at the delete's re-read
      // or confirmation read is refused, not deleted
      // (resources/owner-delete-recheck.ts).
      if (existing) {
        const beforeDelete = txnPausePoint("credential-delete-pre");
        if (beforeDelete) await beforeDelete;
        const outcome = await deleteOwnedRow(ctx, {
          table: (databases as any).flair.Credential,
          tableName: "Credential",
          id: typeof _ === "string" ? _ : existing.id,
          ownerField: "principalId",
          callerId: auth.agentId,
          point: "credential-delete",
        });
        if (outcome.kind === "refused") return outcome.response;
        if (outcome.kind === "absent") return super.delete(_);
        return outcome.result;
      }
    }

    return super.delete(_);
  }
}

class CredentialPutBatch extends Credential {
  static loadAsInstance = false;

  async put(target: any, content?: any) {
    const ctx = (this as any).getContext();
    const elements = Array.isArray(content) ? content : [content];
    const resources = await Promise.all(elements.map((element: any) =>
      Credential.getResource({ id: element?.id ?? target.id }, ctx, { async: true }),
    ));
    const pause = txnPausePoint("credential-batch-row-write");
    if (pause) await pause;
    return withOwnedTransaction(ctx, async (shared) => {
      batchWriteTransactions.add(shared.transaction);
      try {
        const results = [];
        for (const [index, resource] of resources.entries()) {
          const result = await resource.put(elements[index]);
          if (result instanceof Response && !result.ok) throw result;
          results.push(result);
        }
        return Array.isArray(content) ? results : results[0];
      } finally {
        batchWriteTransactions.delete(shared.transaction);
      }
    });
  }
}
