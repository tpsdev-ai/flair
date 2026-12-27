import { adminPassSource, boundServerText } from "./auth-resolve.js";
import { decideCredentialDestination, InstanceGuardRefusal, type AdminCredentialSource } from "./guarded-instance-fetch.js";
import {
  isServerRefusalCode,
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
  /** The served origin. */
  readonly httpUrl: string;
  /** The ops endpoint, paired with the served origin. */
  readonly opsUrl: string;
  readonly adminUser: string;
  readonly adminPass: string;
}

/** Why this target cannot receive a creation command: its own text, and whether the guard's rule refused it. */
export interface CreationDestinationProblem {
  readonly text: string;
  readonly guardRefusal: boolean;
}

/**
 * The reason `target` cannot receive a creation command, or null. `source` is
 * the credential source the guard's intent rule names; it defaults to the
 * source of `target.adminPass`. Pure: no I/O.
 */
export function creationDestinationProblem(
  target: AgentCreationTarget,
  source: AdminCredentialSource = adminPassSource(target.adminPass),
): CreationDestinationProblem | null {
  const decision = decideCredentialDestination(source, target);
  if (decision.kind === "refused") {
    const { destination, actor, state, remedy } = decision;
    return { text: new InstanceGuardRefusal("credential_destination_refused", destination, actor, state, remedy).message, guardRefusal: true };
  }
  if (new URL(target.httpUrl).pathname !== "/") {
    return { text: "agent creation requires a served origin without a path prefix.", guardRefusal: false };
  }
  if (decision.kind === "prove-local" && (decision.http.address !== "127.0.0.1" || decision.ops.address !== "127.0.0.1")) {
    return { text: "local recovery requires 127.0.0.1 for both HTTP and operations.", guardRefusal: false };
  }
  return null;
}

export function checkCreationDestination(target: AgentCreationTarget): void {
  const problem = creationDestinationProblem(target);
  if (problem === null) return;
  if (problem.guardRefusal) printCreationNotSent("preparation", problem.text);
  else console.error(`Error: ${problem.text}`);
  process.exit(1);
}

export function observedAnswer(result: AgentAdminMutationPostResult): string {
  switch (result.kind) {
    case "typed_error":
      return isServerRefusalCode(result.code) ? `HTTP ${result.status} ${result.code}` : `HTTP ${result.status}, unrecognized code`;
    case "untyped_status":
      return `HTTP ${result.status}`;
    case "redirect":
      return `HTTP ${result.status} redirect`;
    case "transport_error":
      return result.status === undefined ? "transport error" : `HTTP ${result.status}, unreadable body`;
    case "not_sent":
      return "the request was not sent";
    case "malformed_success":
      return "HTTP 200 with a body this CLI could not read";
    default:
      return "an unrecognized answer";
  }
}

/** The older-server sentence alone: a prefix the operator sees, such as `Error: `, is added outside this function. */
export function serverUpgradeRequiredText(httpUrl: string, command: string, action = "create the principal there"): string {
  return (
    `${new URL(httpUrl).origin} did not accept the AgentAdminMutation ${command} command, so this CLI cannot ${action}. ` +
    `Upgrade the instance to a server that has it, then retry; check the principal's state first.`
  );
}

export function printServerUpgradeRequired(httpUrl: string, command: string, action = "create the principal there"): void {
  console.error(`Error: ${serverUpgradeRequiredText(httpUrl, command, action)}`);
}

export type AgentPrepareOutcome =
  | { readonly kind: "prepared"; readonly mode: "bootstrap" | "ordinary" | null; readonly version: string | null }
  | { readonly kind: "upgrade_required" }
  | { readonly kind: "refused"; readonly status: number; readonly code: string }
  | { readonly kind: "unconfirmed"; readonly observed: string; readonly status?: number }
  | { readonly kind: "not_sent"; readonly remedy?: string; readonly refusal?: string; readonly reason?: string };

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
    if (verdict.verdict === "prepared") return { kind: "prepared", mode: verdict.mode, version: verdict.version };
    return { kind: "unconfirmed", observed: "a malformed prepare answer" };
  }
  if (isServerUpgradeAnswer(result)) return { kind: "upgrade_required" };
  if (result.kind === "typed_error" && isKnownNoWrite("prepare", result.status, result.code)) {
    return { kind: "refused", status: result.status, code: result.code };
  }
  if (result.kind === "not_sent") return result;
  return { kind: "unconfirmed", observed: observedAnswer(result), status: "status" in result ? result.status : undefined };
}

/** How long the post-deployment prepare retries, and how long it waits between sends. */
export const PREPARE_AFTER_DEPLOYMENT_BUDGET_MS = 30_000;
export const PREPARE_AFTER_DEPLOYMENT_INTERVAL_MS = 1_000;

/** The clock and wait the post-deployment prepare uses; a test injects its own. */
export interface PrepareAfterDeploymentClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

const realPrepareAfterDeploymentClock: PrepareAfterDeploymentClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Send `prepare` for `agentAdd` after a deployment, and send it again while an
 * old worker may still answer: on `upgrade_required` and on `unconfirmed` it
 * waits one second and sends again, for as long as less than 30 s have passed
 * since the first request. It returns the last outcome. `prepared`, `refused`
 * and `not_sent` return at once. A preparation writes nothing.
 */
export async function prepareAgentCreationAfterDeployment(
  target: AgentCreationTarget,
  id: string,
  clock: PrepareAfterDeploymentClock = realPrepareAfterDeploymentClock,
): Promise<AgentPrepareOutcome> {
  const startedAt = clock.now();
  let outcome = await prepareAgentCreation(target, id, "agentAdd");
  while (outcome.kind === "upgrade_required" || outcome.kind === "unconfirmed") {
    if (clock.now() - startedAt >= PREPARE_AFTER_DEPLOYMENT_BUDGET_MS) return outcome;
    await clock.sleep(PREPARE_AFTER_DEPLOYMENT_INTERVAL_MS);
    outcome = await prepareAgentCreation(target, id, "agentAdd");
  }
  return outcome;
}

export type AgentCreationOutcome =
  | { readonly kind: "inserted"; readonly stored: Record<string, unknown>; readonly version?: string | null }
  | { readonly kind: "updated"; readonly stored: Record<string, unknown> }
  | { readonly kind: "refused"; readonly status: number; readonly code: string }
  | { readonly kind: "unconfirmed"; readonly observed: string; readonly status?: number; readonly noCommand?: boolean }
  | { readonly kind: "not_sent"; readonly remedy?: string; readonly refusal?: string; readonly reason?: string };

/** Three failure variants shared by creation and rotation execution. */
type AgentMutationFailure =
  | { readonly kind: "refused"; readonly status: number; readonly code: string }
  | { readonly kind: "unconfirmed"; readonly observed: string; readonly status?: number; readonly noCommand?: boolean }
  | { readonly kind: "not_sent"; readonly remedy?: string; readonly refusal?: string; readonly reason?: string };

/** Classify one creation answer that is not a validated success. */
function creationFailure(result: AgentAdminMutationPostResult, op: AgentAdminMutationCommand["op"]): AgentMutationFailure {
  if (result.kind === "ok") return { kind: "unconfirmed", observed: "a malformed success answer" };
  if (result.kind === "typed_error" && isKnownNoWrite(op, result.status, result.code)) {
    return { kind: "refused", status: result.status, code: result.code };
  }
  if (result.kind === "not_sent") return result;
  return { kind: "unconfirmed", observed: observedAnswer(result), status: "status" in result ? result.status : undefined, noCommand: isServerUpgradeAnswer(result) };
}

/** Send one `insertAgent` command (mode frozen by the caller's `prepare`). */
export async function insertAgentViaAdminMutation(
  target: AgentCreationTarget,
  id: string,
  mode: "bootstrap" | "ordinary" | "mcpClient",
  publicKey: string,
): Promise<AgentCreationOutcome> {
  const command: Extract<AgentAdminMutationCommand, { op: "insertAgent" }> = { op: "insertAgent", id, mode, publicKey };
  const result = await postAgentAdminMutation({ ...target, command });
  if (result.kind !== "ok") return creationFailure(result, command.op);
  const verdict = verifyAgentAdminMutationBody(result.body, command);
  if (!verdict.ok) return { kind: "unconfirmed", observed: "a malformed success answer" };
  // A create answers the stored-row version the rollback binds to; a body
  // without a string version is a confirmed row with no version to bind.
  const version = typeof (result.body as Record<string, unknown>).version === "string"
    ? ((result.body as Record<string, unknown>).version as string)
    : null;
  return { kind: "inserted", stored: verdict.stored, version };
}

/** Send one `addPrincipal` command: create or eligible write-back. */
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
  if (result.kind === "transport_error") {
    return { kind: "unconfirmed", observed: `transport error (${boundServerText(result.reason)})` };
  }
  if (result.kind !== "ok") return creationFailure(result, command.op);
  const verdict = verifyAgentAdminMutationBody(result.body, command);
  if (!verdict.ok) return { kind: "unconfirmed", observed: "a malformed success answer" };
  const effect = (result.body as Record<string, unknown>).effect;
  return effect === "updated" ? { kind: "updated", stored: verdict.stored } : { kind: "inserted", stored: verdict.stored };
}

/** An IdP principal create's outcome: the server recorded the row, or it did not. */
export type IdpPrincipalCreationOutcome =
  | { readonly kind: "inserted"; readonly stored: Record<string, unknown> }
  | AgentMutationFailure;

/**
 * Send one `insertIdpPrincipal` command: the server builds and records the
 * principal row and its IdP key from the identity the administrator named.
 */
export async function insertIdpPrincipalViaAdminMutation(
  target: AgentCreationTarget,
  principal: {
    readonly id: string;
    readonly kind: "agent" | "human";
    readonly idpProvider: string;
    readonly idpSubject: string;
  },
): Promise<IdpPrincipalCreationOutcome> {
  const command: Extract<AgentAdminMutationCommand, { op: "insertIdpPrincipal" }> = { op: "insertIdpPrincipal", ...principal };
  const result = await postAgentAdminMutation({ ...target, command });
  if (result.kind === "transport_error") {
    return { kind: "unconfirmed", observed: `transport error (${boundServerText(result.reason)})` };
  }
  if (result.kind !== "ok") return creationFailure(result, command.op);
  const verdict = verifyAgentAdminMutationBody(result.body, command);
  if (!verdict.ok) return { kind: "unconfirmed", observed: "a malformed success answer" };
  return { kind: "inserted", stored: verdict.stored };
}

/** A rotation's preparation: its stored version, or the same failures a creation reports. */
export type AgentRotationPrepareOutcome =
  | { readonly kind: "prepared"; readonly version: string }
  | { readonly kind: "upgrade_required" }
  | AgentMutationFailure;

/**
 * Send one `prepare` command for `rotateKey` and return the stored version the
 * rotation must carry. Runs before any key is generated, backed up or staged.
 */
export async function prepareAgentRotation(target: AgentCreationTarget, id: string): Promise<AgentRotationPrepareOutcome> {
  const prepared = await prepareAgentCreation(target, id, "rotateKey");
  if (prepared.kind !== "prepared") return prepared;
  if (prepared.version === null) {
    return { kind: "unconfirmed", observed: "a prepare answer without a stored version" };
  }
  return { kind: "prepared", version: prepared.version };
}

export type AgentRotationOutcome =
  | { readonly kind: "updated"; readonly stored: Record<string, unknown> }
  | AgentMutationFailure;

/** Send one version-bound `rotateKey` command. */
export async function rotateAgentKey(
  target: AgentCreationTarget,
  id: string,
  expectedVersion: string,
  publicKey: string,
): Promise<AgentRotationOutcome> {
  const command: Extract<AgentAdminMutationCommand, { op: "rotateKey" }> = { op: "rotateKey", id, expectedVersion, publicKey };
  const result = await postAgentAdminMutation({ ...target, command });
  if (result.kind === "transport_error") {
    return { kind: "unconfirmed", observed: `transport error (${boundServerText(result.reason)})` };
  }
  if (result.kind !== "ok") return creationFailure(result, command.op);
  const verdict = verifyAgentAdminMutationBody(result.body, command);
  if (!verdict.ok) return { kind: "unconfirmed", observed: "a malformed success answer" };
  return { kind: "updated", stored: verdict.stored };
}

/** A removal's preparation: its stored version, or the same failures a creation reports. */
export type AgentRemovalPrepareOutcome =
  | { readonly kind: "prepared"; readonly version: string }
  | { readonly kind: "upgrade_required" }
  | AgentMutationFailure;

/**
 * Send one `prepare` command for `remove` (R7: any exact nonempty id). Runs
 * before the confirmation prompt, as the command's existence check.
 */
export async function prepareAgentRemoval(target: AgentCreationTarget, id: string): Promise<AgentRemovalPrepareOutcome> {
  const prepared = await prepareAgentCreation(target, id, "remove");
  if (prepared.kind !== "prepared") return prepared;
  if (prepared.version === null) {
    return { kind: "unconfirmed", observed: "a prepare answer without a stored version" };
  }
  return { kind: "prepared", version: prepared.version };
}

export type AgentRemovalOutcome = { readonly kind: "deleted" } | AgentMutationFailure;

/** Send one version-bound `remove` command and require a confirmed deletion. */
export async function removeAgentViaAdminMutation(
  target: AgentCreationTarget,
  id: string,
  expectedVersion: string,
  expectedPublicKey?: string,
): Promise<AgentRemovalOutcome> {
  const command: Extract<AgentAdminMutationCommand, { op: "remove" }> = {
    op: "remove",
    id,
    expectedVersion,
    ...(expectedPublicKey === undefined ? {} : { expectedPublicKey }),
  };
  const result = await postAgentAdminMutation({ ...target, command });
  if (result.kind === "transport_error") {
    return { kind: "unconfirmed", observed: `transport error (${boundServerText(result.reason)})` };
  }
  if (result.kind !== "ok") return creationFailure(result, command.op);
  const verdict = verifyAgentAdminMutationBody(result.body, command);
  if (!verdict.ok) return { kind: "unconfirmed", observed: "a malformed success answer" };
  return { kind: "deleted" };
}

/** The instance and the administrator a printed `flair principal` command names. */
export type RecoveryHint = { readonly remote: boolean; readonly target: string; readonly adminUser: string };

/** The hint for a command's own target: the operations port over http, the served origin over https. */
export function recoveryHint(target: { httpUrl: string; opsUrl: string; adminUser: string }): RecoveryHint {
  const url = new URL(target.httpUrl);
  return url.protocol === "http:"
    ? { remote: false, target: new URL(target.opsUrl).port || "80", adminUser: target.adminUser }
    : { remote: true, target: url.origin, adminUser: target.adminUser };
}

/** One shell-safe argument for a printed command. */
function shellArg(value: string): string {
  return /^[A-Za-z0-9._:@/+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `--admin-user` for a printed command: `=` ties a name beginning with `-` to its option. */
export function adminUserArg(adminUser: string): string {
  return `--admin-user${adminUser.startsWith("-") ? "=" : " "}${shellArg(adminUser)}`;
}

/**
 * A `flair principal` command to print. Locally, `recheck` and `disable` read a
 * password only from `--admin-pass`, `--admin-pass-file` and `FLAIR_ADMIN_PASS`,
 * so the command names the file option; `<path>` stands for the file. `--` keeps
 * an id beginning with `-` positional.
 */
export function principalCommandFor(verb: "recheck" | "disable", id: string, hint: RecoveryHint): string {
  const target = `${hint.remote ? "--instance" : "--ops-port"} ${shellArg(hint.target)}`;
  const args = `${target} ${adminUserArg(hint.adminUser)} --admin-pass-file '<path>' -- ${shellArg(id)}`;
  return `flair principal ${verb} ${args}`;
}

export function printCreationNotSent(what: string, remedy?: string): void {
  console.error(`Error: the ${what} request was not sent. ${remedy ?? ""}`.trimEnd());
  process.exitCode = 1;
}

/** The recheck hint a creation's unconfirmed message carries, from "Inspect" to the end. */
export function creationRecheckText(id: string, target: AgentCreationTarget, observed: string): string {
  const hint = recoveryHint(target);
  return (
    `Inspect the principal's state, then recheck on the same worker: ${hint.remote ? "" : "env -u FLAIR_URL "}${principalCommandFor("recheck", id, hint)}` +
    (observed === "HTTP 503 write_outcome_unknown" ? "\nIf the row is absent and fenced, inspect the outcome before restarting the worker." : "")
  );
}

export function printCreationUnconfirmed(what: string, id: string, target: AgentCreationTarget, observed: string): void {
  const url = new URL(target.httpUrl);
  console.error(
    `Error: could not confirm that ${what} for principal '${id}' on ${url.origin} succeeded (${observed}). ` +
      creationRecheckText(id, target, observed),
  );
  process.exitCode = 1;
}
