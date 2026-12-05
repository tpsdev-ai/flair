/**
 * instance-credential-send.ts — the one helper for a direct send: a request
 * outside authedRequest that carries an admin credential of the instance the
 * command resolved (flair#3232). The site passes the URL it resolved, the
 * instance's HTTP and ops endpoints, the credential, and where the credential
 * came from. The helper sends through this command's guard for that source and
 * those endpoints (`credentialFetch`, src/lib/auth-resolve.ts, which uses
 * `commandInstanceGuard`), and it sets the Authorization header itself: a site
 * never builds that header. scripts/ci/check-credentialed-sends.mjs fails the
 * build when a request with an Authorization header is sent from any other
 * file in src/ than this one and src/lib/auth-resolve.ts, except the sites its
 * allowlist names.
 *
 * The site chooses the endpoint kind, and with it what follows a refusal:
 *
 *   - `instanceOpsFetcher` / `instanceOpsFetch`: the Harper operations API,
 *     which accepts only the admin password. A refusal is thrown and the
 *     request is not sent.
 *   - `instanceRestRequest`: a Flair REST resource whose answer to an agent
 *     signature is the same answer. A refused credential from the environment
 *     or ~/.flair/admin-pass yields to the signed fallback authedRequest uses
 *     (`signInsteadOfAmbient`); a refused credential this command's
 *     --admin-pass or --admin-pass-file gave, or a refusal for an HTTP port no
 *     visible process serves, is thrown.
 *
 * Either way the first refusal is final for the request: the helper does not
 * check the instance again and does not try another endpoint.
 */
import {
  credentialFetch,
  defaultKeysDir,
  isLoopbackBase,
  requestTarget,
  requestUrl,
  sendJsonRequest,
  signInsteadOfAmbient,
} from "./auth-resolve.js";
import { InstanceGuardRefusal, isOperatorSupplied, type AdminCredentialSource } from "./guarded-instance-fetch.js";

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

/** The instance's two endpoints, as the command resolved them. Without `opsUrl`, every send is refused. */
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
): (input: string | URL, init?: RequestInit) => Promise<Response> {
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

/** Options of a REST request: who signs the fallback, and the request's own transport. */
export interface InstanceRestOptions {
  /** The agent whose key signs the fallback first (else the keys in `keysDir`). */
  agentId?: string;
  /** Default: ~/.flair/keys (FLAIR_KEY_DIR). */
  keysDir?: string;
  deadlineMs?: number;
  /** Treat a 2xx whose body is not JSON as a success (`{ ok: true }`) instead of throwing. */
  tolerateUnparsedSuccessBody?: boolean;
  /** Called with the response body's text, whichever credential the answer came for. */
  onBodyText?: (text: string) => void;
}

/**
 * A JSON request to a Flair REST resource on the instance, carrying
 * `credential` through this command's guard (sendJsonRequest semantics: the
 * parsed body, or an ApiHttpError). On a refusal of a credential from the
 * environment or ~/.flair/admin-pass, the request is sent with an Ed25519
 * agent signature instead (`signInsteadOfAmbient`), or the refusal is thrown
 * when no key can sign it. A refusal of a credential given on this command, or
 * one for an HTTP port no visible process serves, is thrown.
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
  const transport = { deadlineMs: opts.deadlineMs, tolerateUnparsedSuccessBody: opts.tolerateUnparsedSuccessBody, onBodyText: opts.onBodyText };
  try {
    return await sendJsonRequest(url, method, body, authorizationValue(credential), isLocal, {
      ...transport,
      fetchImpl: credentialFetch(credential.source, { baseUrl: endpoints.httpUrl, opsUrl: endpoints.opsUrl }),
    });
  } catch (err: unknown) {
    if (!(err instanceof InstanceGuardRefusal)) throw err;
    if (isOperatorSupplied(credential.source) || err.httpUnserved) throw err;
    return signInsteadOfAmbient(err, url, method, body, isLocal, opts.keysDir ?? defaultKeysDir(), requestTarget(url),
      { agentId: opts.agentId }, transport);
  }
}
