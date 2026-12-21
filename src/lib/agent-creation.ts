/**
 * agent-creation.ts — the typed creation calls onto the server's administrator
 * command resource (flair#3489 slice 2b-i).
 *
 * `flair init` (local and remote), `flair import`, `flair agent add` and
 * `flair principal add` create an Agent row through `POST /AgentAdminMutation`:
 * a `prepare` read decides (or, for init, fixes) the mode, then one
 * `insertAgent`/`addPrincipal` command performs the write under the server's
 * creation gate and per-Agent write lock.
 *
 * Success is confirmed, never assumed: the acknowledgement and the stored row
 * are validated by src/lib/agent-admin-mutation.ts before this module reports a
 * write. A request this CLI can see is malformed never leaves the process, so a
 * typed 400 `invalid_agent_command` answer means the server predates the command
 * (R2): that, and an untyped 404/405, asks for a server upgrade. There is no
 * fallback to another write path, and a non-confirmed answer is reported as an
 * unknown outcome with a same-instance recheck, never as success.
 */
import {
  postAgentAdminMutation,
  prepareRequestProblem,
  isKnownNoWrite,
  isServerUpgradeAnswer,
  verifyAgentPrepareBody,
  verifyAgentAdminMutationBody,
  type AgentAdminMutationCommand,
  type AgentAdminMutationPostResult,
  type AgentPreparePurpose,
} from "./agent-admin-mutation.js";

/** The served origin pair a creation command is sent to. */
export interface AgentCreationTarget {
  /** The served origin (port preserved, no trailing slash). */
  readonly httpUrl: string;
  /** The ops endpoint, for the credential guard's endpoint pair only. */
  readonly opsUrl: string;
  readonly adminUser: string;
  readonly adminPass: string;
}

/** A bounded description of a non-success answer: no server-supplied text. */
export function observedAnswer(result: AgentAdminMutationPostResult): string {
  switch (result.kind) {
    case "typed_error":
      return `HTTP ${result.status} ${result.code}`;
    case "untyped_status":
      return `HTTP ${result.status}`;
    case "redirect":
      return `HTTP ${result.status} redirect`;
    case "transport_error":
      return `transport error: ${result.reason}`;
    case "not_sent":
      return "the request was not sent";
    case "malformed_success":
      return "HTTP 200 with a body this CLI could not read";
    default:
      return "an unrecognized answer";
  }
}

/** The named remedy when an instance predates the creation commands (R2). */
export function printServerUpgradeRequired(httpUrl: string, command: string): void {
  console.error(
    `Error: ${httpUrl} does not serve the AgentAdminMutation ${command} command, so this CLI cannot create the ` +
      `principal there. Upgrade the instance to a server that has it, then retry; check the principal's state first.`,
  );
}

export type AgentPrepareOutcome =
  | { readonly kind: "prepared"; readonly mode: "bootstrap" | "ordinary" | null }
  | { readonly kind: "upgrade_required" }
  | { readonly kind: "refused"; readonly status: number; readonly code: string }
  | { readonly kind: "unconfirmed"; readonly observed: string; readonly status?: number }
  | { readonly kind: "not_sent"; readonly refusal?: string };

/**
 * A creation request the credential guard refused before sending: print its
 * named refusal and stop, exactly as the pre-move callers did. Only a guard
 * refusal carries a message; a request never sent for another reason keeps
 * the unconfirmed wording.
 */
export function printNotSentRefusal(refusal: string | undefined): boolean {
  if (refusal === undefined) return false;
  console.error(`Error: ${refusal}`);
  return true;
}

/**
 * Send one `prepare` command and validate its answer. The request is checked
 * against the closed shape here before it is sent (R2).
 */
export async function prepareAgentCreation(
  target: AgentCreationTarget,
  id: string,
  purpose: AgentPreparePurpose,
): Promise<AgentPrepareOutcome> {
  const command: Extract<AgentAdminMutationCommand, { op: "prepare" }> = { op: "prepare", id, for: purpose };
  const problem = prepareRequestProblem(command);
  if (problem !== null) {
    // A client-side shape bug: never sent, and never read as an old server.
    console.error(`Error: internal: refusing to send an invalid prepare request (${problem}).`);
    return { kind: "not_sent" };
  }
  const result = await postAgentAdminMutation({ ...target, command });
  if (result.kind === "ok") {
    const verdict = verifyAgentPrepareBody(result.body, command);
    if (verdict.verdict === "prepared") return { kind: "prepared", mode: verdict.mode };
    return { kind: "unconfirmed", observed: "a malformed prepare answer" };
  }
  if (isServerUpgradeAnswer(result)) return { kind: "upgrade_required" };
  if (result.kind === "typed_error" && isKnownNoWrite("prepare", result.status, result.code)) {
    return { kind: "refused", status: result.status, code: result.code };
  }
  if (result.kind === "not_sent") return { kind: "not_sent", refusal: result.refusal };
  return { kind: "unconfirmed", observed: observedAnswer(result), status: "status" in result ? result.status : undefined };
}

export type AgentCreationOutcome =
  | { readonly kind: "inserted"; readonly stored: Record<string, unknown> }
  | { readonly kind: "updated"; readonly stored: Record<string, unknown> }
  | { readonly kind: "refused"; readonly status: number; readonly code: string }
  | { readonly kind: "unconfirmed"; readonly observed: string; readonly status?: number }
  | { readonly kind: "not_sent"; readonly refusal?: string };

/** Classify one creation answer that is not a validated success. */
function creationFailure(result: AgentAdminMutationPostResult, op: AgentAdminMutationCommand["op"]): AgentCreationOutcome {
  if (result.kind === "ok") return { kind: "unconfirmed", observed: "a malformed success answer" };
  if (result.kind === "typed_error" && isKnownNoWrite(op, result.status, result.code)) {
    return { kind: "refused", status: result.status, code: result.code };
  }
  if (result.kind === "not_sent") return { kind: "not_sent", refusal: result.refusal };
  return { kind: "unconfirmed", observed: observedAnswer(result), status: "status" in result ? result.status : undefined };
}

/** Send one `insertAgent` command (mode frozen by the caller's `prepare`). */
export async function insertAgentViaAdminMutation(
  target: AgentCreationTarget,
  id: string,
  mode: "bootstrap" | "ordinary",
  publicKey: string,
): Promise<AgentCreationOutcome> {
  const command: Extract<AgentAdminMutationCommand, { op: "insertAgent" }> = { op: "insertAgent", id, mode, publicKey };
  const result = await postAgentAdminMutation({ ...target, command });
  if (result.kind !== "ok") return creationFailure(result, command.op);
  const verdict = verifyAgentAdminMutationBody(result.body, command);
  if (!verdict.ok) return { kind: "unconfirmed", observed: "a malformed success answer" };
  return { kind: "inserted", stored: verdict.stored };
}

/** Send one `addPrincipal` command: a create on an empty target, else a write-back. */
export async function addPrincipalViaAdminMutation(
  target: AgentCreationTarget,
  principal: {
    readonly id: string;
    readonly kind: "agent" | "human";
    readonly name: string;
    readonly admin: boolean;
    readonly defaultTrustTier: "endorsed" | "corroborated" | "unverified";
    readonly runtime: string | null;
    readonly publicKey: string;
  },
): Promise<AgentCreationOutcome> {
  const command: Extract<AgentAdminMutationCommand, { op: "addPrincipal" }> = { op: "addPrincipal", ...principal };
  const result = await postAgentAdminMutation({ ...target, command });
  if (result.kind !== "ok") return creationFailure(result, command.op);
  const verdict = verifyAgentAdminMutationBody(result.body, command);
  if (!verdict.ok) return { kind: "unconfirmed", observed: "a malformed success answer" };
  const effect = (result.body as Record<string, unknown>).effect;
  return effect === "updated" ? { kind: "updated", stored: verdict.stored } : { kind: "inserted", stored: verdict.stored };
}

/**
 * The one non-confirmed sentence a creation command prints: bounded local text,
 * no server-supplied text, an exit code and a same-instance recheck.
 */
export function printCreationUnconfirmed(what: string, id: string, httpUrl: string, observed: string): void {
  console.error(
    `Error: could not confirm that ${what} for principal '${id}' on ${httpUrl} (${observed}). ` +
      `The outcome is not confirmed. Inspect the principal's state, then re-check on the same instance: ` +
      'POST /AgentAdminMutation {"op":"recheck","id":"<id>"} to the worker that answered.',
  );
  process.exitCode = 1;
}
