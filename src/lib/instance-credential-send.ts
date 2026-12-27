/**
 * instance-credential-send.ts — the helper for a direct send: a request
 * outside authedRequest that carries an admin credential of the instance the
 * command resolved (flair#3232). The site passes the instance's HTTP and ops
 * endpoints as the command resolved them, the credential, and where the
 * credential came from. The helper sends through this command's guard for that
 * source and those endpoints (`credentialFetch`, src/lib/auth-resolve.ts,
 * which uses `commandInstanceGuard`), and it sets the Authorization header
 * itself. scripts/ci/check-credentialed-sends.mjs lists the source forms it
 * recognises as a credentialed send and fails the build on one outside this
 * file and src/lib/auth-resolve.ts that its allowlist does not name.
 *
 * The site chooses the endpoint kind, and with it what follows a refusal:
 *
 *   - `instanceOpsFetcher` / `instanceOpsFetch`: the Harper operations API,
 *     which accepts only the admin password. A refusal is thrown and the
 *     request is not sent.
 *   - `instanceTerminalRestFetcher` / `instanceTerminalRestRequest`: a Flair
 *     REST resource that a whole-instance command (backup, export, import,
 *     restore) reads or writes. These commands require administrator
 *     credentials and do not substitute an agent signature for a refused
 *     credential, so a refusal is thrown and the request is not sent.
 *   - `instanceRestRequest`: a Flair REST resource that also answers an agent
 *     signature. A refused credential from the environment or
 *     ~/.flair/admin-pass yields to the signed fallback authedRequest uses
 *     (`signInsteadOfAmbient`), or, with `ownRecordsOf`, to a signature of the
 *     signer the caller names (`signer`, else the pinned `agentId`), sent only
 *     when that agent owns the record and its key loads; otherwise nothing is
 *     sent, and `SignedFallbackOtherAgent` (another agent's record) or the
 *     refusal is thrown. The refusal of an operator-supplied credential
 *     (isOperatorSupplied), or for an HTTP port no visible process serves, is
 *     thrown.
 *
 * Either way a refused admin credential is not sent again: the helper does
 * not check the instance again and does not try another endpoint. A signed
 * request that replaces it (`instanceRestRequest`) goes to the same URL.
 */
import {
  type AgentSigner,
  buildEd25519Auth,
  credentialFetch,
  defaultKeysDir,
  emitIdentityOverrideNotice,
  isEd25519CredentialRejection,
  isLoopbackBase,
  requestTarget,
  requestUrl,
  resolveKeyPath,
  sendJsonRequest,
  signInsteadOfAmbient,
} from "./auth-resolve.js";
import { InstanceGuardRefusal, isOperatorSupplied, type AdminCredentialSource } from "./guarded-instance-fetch.js";
import type { SendInit } from "./long-request.js";

/** The admin credential a direct send carries, as the site resolved it. */
export interface InstanceCredential {
  /** `basic`: an admin password, sent with `user`; `bearer`: a token. */
  scheme: "basic" | "bearer";
  secret: string;
  /** The admin user name for `basic` (the site's resolveAdminUser). */
  user?: string;
  /** Where the site took `secret` from, as the guard's intent rule names it. */
  source: AdminCredentialSource;
}

/**
 * The instance's two endpoints, as the command resolved them. Without `opsUrl`
 * the guard refuses the credential; what follows is the endpoint kind's rule
 * (see the module comment).
 */
export interface InstanceEndpoints {
  httpUrl: string;
  opsUrl: string | undefined;
}

function authorizationValue(credential: InstanceCredential): string {
  if (credential.scheme === "bearer") return `Bearer ${credential.secret}`;
  return `Basic ${Buffer.from(`${credential.user ?? "admin"}:${credential.secret}`).toString("base64")}`;
}

/** `init.headers` as a plain object, refusing one that already names an Authorization value. */
function plainHeaders(headers: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers instanceof Headers) headers.forEach((value, name) => { out[name] = value; });
  else if (Array.isArray(headers)) for (const [name, value] of headers) out[name] = value;
  else if (headers) Object.assign(out, headers);
  if (Object.keys(out).some((name) => name.toLowerCase() === "authorization")) {
    throw new Error("instance-credential-send: the request already names an Authorization header; the helper sets it from the credential.");
  }
  return out;
}

/**
 * A fetch for the instance's operations API carrying `credential`: each call
 * goes through this command's guard, and a refusal is thrown with nothing
 * sent. Pass it where a site takes a fetch (an `OpsEndpoint.fetchImpl`) and
 * give that site no credential of its own.
 */
export function instanceOpsFetcher(
  endpoints: InstanceEndpoints,
  credential: InstanceCredential,
): (input: string | URL, init?: SendInit) => Promise<Response> {
  const guarded = credentialFetch(credential.source, { baseUrl: endpoints.httpUrl, opsUrl: endpoints.opsUrl });
  return async (input, init = {}) =>
    guarded(String(input), { ...init, headers: { ...plainHeaders(init.headers), authorization: authorizationValue(credential) } });
}

/** One request to the instance's operations API; see `instanceOpsFetcher`. */
export function instanceOpsFetch(
  endpoints: InstanceEndpoints,
  credential: InstanceCredential,
  input: string | URL,
  init: RequestInit = {},
): Promise<Response> {
  return instanceOpsFetcher(endpoints, credential)(input, init);
}

/**
 * A fetch for the REST requests of a whole-instance command (backup, export,
 * import, restore) carrying `credential`: each call goes through this
 * command's guard, and a refusal is thrown with nothing sent. No signed
 * request replaces a refused one.
 */
export function instanceTerminalRestFetcher(
  endpoints: InstanceEndpoints,
  credential: InstanceCredential,
): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return instanceOpsFetcher(endpoints, credential);
}

/** Options of a REST request: who signs the fallback, and the request's own transport. */
export interface InstanceRestOptions {
  /** The agent whose key signs the fallback first (else the keys in `keysDir`). */
  agentId?: string;
  /** Default: ~/.flair/keys (FLAIR_KEY_DIR). */
  keysDir?: string;
  /**
   * Sign the fallback only for this agent's own records: the signing agent is
   * `signer`, else `agentId`; with neither, the refusal is thrown. When that
   * is another agent, nothing is sent: `SignedFallbackOtherAgent` is thrown, or
   * the refusal when `agentId` has no key file.
   */
  ownRecordsOf?: string;
  /** With `ownRecordsOf`: the agent and key file whose signed request got a 2xx answer earlier in this command (authedRequest's `onSignedFallback`). */
  signer?: AgentSigner;
  /** Called with the signing agent just before an `ownRecordsOf` request is sent signed. */
  onSignedFallback?: (signer: string) => void;
  deadlineMs?: number;
  /** Treat a 2xx whose body is not JSON as a success (`{ ok: true }`) instead of throwing. */
  tolerateUnparsedSuccessBody?: boolean;
  /** Called with the response body's text, whichever credential the answer came for. */
  onBodyText?: (text: string) => void;
}

/**
 * Thrown by `instanceRestRequest` with `ownRecordsOf` when the admin
 * credential was refused and the signing agent is not the record's owner:
 * nothing was sent.
 */
export class SignedFallbackOtherAgent extends Error {
  override name = "SignedFallbackOtherAgent";

  constructor(readonly refusal: InstanceGuardRefusal, readonly signer: string, readonly owner: string) {
    super(`not sent: the admin credential was refused, and agent ${signer}'s signature answers only for ${signer}'s own records, not ${owner}'s`);
  }
}

type Transport = Pick<InstanceRestOptions, "deadlineMs" | "tolerateUnparsedSuccessBody" | "onBodyText">;

/** The `ownRecordsOf` fallback: a signature of the record owner's own key, or nothing sent. */
async function signOwnRecord(
  refusal: InstanceGuardRefusal,
  url: URL,
  method: string,
  body: unknown,
  isLocal: boolean,
  owner: string,
  opts: InstanceRestOptions,
  transport: Transport,
): Promise<any> {
  // Only a signer the caller names signs: this function never picks a key.
  const signer = opts.signer?.agentId ?? opts.agentId;
  if (signer === undefined) throw refusal;
  const keyPath = opts.signer !== undefined ? opts.signer.keyPath : resolveKeyPath(signer);
  if (keyPath === null) throw refusal;
  if (signer !== owner) throw new SignedFallbackOtherAgent(refusal, signer, owner);
  let signed: string;
  try {
    signed = buildEd25519Auth(signer, method, requestTarget(url), keyPath);
  } catch {
    throw refusal;
  }
  opts.onSignedFallback?.(signer);
  emitIdentityOverrideNotice(`Warning: ${refusal.message} This request is sent with agent ${signer}'s Ed25519 signature instead.`);
  try {
    return await sendJsonRequest(url, method, body, signed, isLocal, { ...transport, refuseRedirects: true });
  } catch (err: unknown) {
    if (isEd25519CredentialRejection(err)) throw refusal;
    throw err;
  }
}

/**
 * A JSON request to a Flair REST resource on the instance, carrying
 * `credential` through this command's guard (sendJsonRequest semantics: the
 * parsed body, or an ApiHttpError). On a refusal of a credential from the
 * environment or ~/.flair/admin-pass, the request is sent with an Ed25519
 * agent signature instead (`signInsteadOfAmbient`, or the `ownRecordsOf`
 * rule), or the refusal is thrown when no key can sign it or the instance
 * rejects the signature. When every signed request sent fails to connect,
 * the connect failure is thrown instead. The refusal of an operator-supplied
 * credential (isOperatorSupplied), or for an HTTP port no visible process
 * serves, is thrown.
 */
export async function instanceRestRequest(
  endpoints: InstanceEndpoints,
  credential: InstanceCredential,
  method: string,
  path: string,
  body: unknown,
  opts: InstanceRestOptions = {},
): Promise<any> {
  const url = requestUrl(endpoints.httpUrl, path);
  const isLocal = isLoopbackBase(endpoints.httpUrl);
  const transport: Transport = { deadlineMs: opts.deadlineMs, tolerateUnparsedSuccessBody: opts.tolerateUnparsedSuccessBody, onBodyText: opts.onBodyText };
  try {
    return await sendJsonRequest(url, method, body, authorizationValue(credential), isLocal, {
      ...transport,
      fetchImpl: credentialFetch(credential.source, { baseUrl: endpoints.httpUrl, opsUrl: endpoints.opsUrl }),
    });
  } catch (err: unknown) {
    if (!(err instanceof InstanceGuardRefusal)) throw err;
    if (isOperatorSupplied(credential.source) || err.httpUnserved) throw err;
    if (opts.ownRecordsOf !== undefined) return signOwnRecord(err, url, method, body, isLocal, opts.ownRecordsOf, opts, transport);
    return signInsteadOfAmbient(err, url, method, body, isLocal, opts.keysDir ?? defaultKeysDir(), requestTarget(url),
      { agentId: opts.agentId }, transport);
  }
}

/**
 * A JSON request to a Flair REST resource that a whole-instance command
 * (backup, export, import, restore) reads or writes, carrying `credential`
 * through this command's guard (sendJsonRequest semantics). A refusal is
 * thrown with nothing sent; no signed request replaces it.
 */
export function instanceTerminalRestRequest(
  endpoints: InstanceEndpoints,
  credential: InstanceCredential,
  method: string,
  path: string,
  body: unknown,
  transport: { refuseRedirects?: boolean; withholdResponseBodyDebug?: boolean; deadlineMs?: number } = {},
): Promise<any> {
  return sendJsonRequest(requestUrl(endpoints.httpUrl, path), method, body, authorizationValue(credential), isLoopbackBase(endpoints.httpUrl), {
    ...transport,
    fetchImpl: credentialFetch(credential.source, { baseUrl: endpoints.httpUrl, opsUrl: endpoints.opsUrl }),
  });
}

/**
 * `send`, ending the command at its first guard refusal: the refusal is
 * printed and the process exits 1, so a site's own error handling cannot carry
 * on to another request. For commands whose sends all go to one instance.
 */
export function endCommandOnRefusal<A extends unknown[], R>(send: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args) => {
    try {
      return await send(...args);
    } catch (err: unknown) {
      if (err instanceof InstanceGuardRefusal) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  };
}
