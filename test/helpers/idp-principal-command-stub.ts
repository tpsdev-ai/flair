/**
 * idp-principal-command-stub.ts — the administrator-command stub every case
 * that creates an IdP principal through `provisionIdpIdentityMapping` installs.
 *
 * The create is sent by the guarded transport, which reads `globalThis.fetch`
 * at send time, not the injected `deps.fetchImpl` the operations reads use. A
 * case that creates without a stub would send a real request. This helper
 * proves loopback instances for the listener check, records the admin
 * password as operator-supplied (a non-loopback target needs that), and
 * answers only `<servedOrigin>/AgentAdminMutation`: any other destination
 * throws.
 */
import { applyAdminPassFile, resetOperatorAdminPasses } from "../../src/lib/auth-resolve.ts";
import { simulateProvableInstances } from "./simulated-instance-guard.ts";

/** The `prepare` answer for an IdP principal create. */
export function idpPrincipalPrepareBody(id: string): Record<string, unknown> {
  return { op: "prepare", for: "idpPrincipal", id, protocol: 1, mode: null, version: null };
}

/** The success answer for an IdP principal create, naming the row the server builds. */
export function idpPrincipalCreatedBody(
  command: { readonly id: string; readonly kind: string; readonly idpProvider: string; readonly idpSubject: string },
  now = "2026-01-02T03:04:05.000Z",
): Record<string, unknown> {
  return {
    op: "insertIdpPrincipal",
    effect: "inserted",
    inserted_hashes: [command.id],
    skipped_hashes: [],
    stored: {
      id: command.id,
      name: command.id,
      displayName: command.id,
      kind: command.kind,
      type: command.kind,
      status: "active",
      publicKey: `idp:${command.idpProvider}:${command.idpSubject}`,
      admin: false,
      defaultTrustTier: "endorsed",
      originatorInstanceId: null,
      createdAt: now,
      updatedAt: now,
    },
  };
}

export interface IdpPrincipalCommandStub {
  /** Every command body the stub received, in order. */
  readonly bodies: Array<Record<string, unknown>>;
  /** Restore the guards, the password record and the original fetch. */
  restore(): void;
}

/**
 * Install the stub. `answer` decides each command's response; `other`, when
 * given, answers a non-command URL (a case whose operations reads also use
 * `globalThis.fetch`). Without it, any other URL throws.
 */
export function installIdpPrincipalCommandStub(opts: {
  httpUrl: string;
  adminPass?: string;
  answer?: (body: Record<string, unknown>) => Response | Promise<Response>;
  forward?: boolean;
  other?: (url: string, init?: RequestInit) => Promise<Response>;
}): IdpPrincipalCommandStub {
  const url = `${new URL(opts.httpUrl).origin}/AgentAdminMutation`;
  const restoreGuard = simulateProvableInstances();
  const original = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  if (opts.adminPass !== undefined) applyAdminPassFile({ adminPass: opts.adminPass });
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const target = String(input);
    if (target === url) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      bodies.push(body);
      if (opts.forward) return original(target, { ...init, redirect: init?.redirect === "manual" ? "manual" : "error" });
      if (!opts.answer) throw new Error("the command stub has no answer");
      return opts.answer(body);
    }
    if (opts.other) return opts.other(target, init);
    throw new Error(`unexpected destination ${target}`);
  }) as typeof fetch;
  return {
    bodies,
    restore() {
      globalThis.fetch = original;
      resetOperatorAdminPasses();
      restoreGuard();
    },
  };
}
