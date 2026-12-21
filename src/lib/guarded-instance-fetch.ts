/**
 * guarded-instance-fetch.ts — a fetch seam for requests that carry the admin
 * credential to a Flair instance (flair#3232). `authedRequest`
 * (src/lib/auth-resolve.ts) sends every Basic or Bearer request through it, via
 * {@link commandInstanceGuard}: one guard per credential source and endpoint
 * pair, for the life of the command.
 *
 * Before any request leaves, two rules decide whether it may go:
 *
 * 1. The intent rule, {@link decideCredentialDestination}: a pure function of
 *    where the credential came from and where it would be sent.
 *    - An operator-supplied credential is one given on this command with
 *      `--admin-pass` or `--admin-pass-file`. No other source counts.
 *    - With an operator-supplied credential, a non-loopback destination is
 *      allowed when the HTTP and ops endpoints both use https on the same host.
 *    - With an ambient credential (FLAIR_ADMIN_PASS, HDB_ADMIN_PASSWORD,
 *      FLAIR_TOKEN, ~/.flair/admin-pass), a non-loopback destination is
 *      refused, and the remedy names `--admin-pass-file`.
 *    - A loopback destination (127.0.0.0/8, `[::1]`, `localhost`, which is
 *      read as 127.0.0.1) must be plain http, and must pass rule 2 whatever
 *      the source.
 *    - An IPv4-mapped IPv6 host (`[::ffff:a.b.c.d]`) is refused, naming its
 *      IPv4 form.
 * 2. For a loopback destination, the listener proof
 *    (src/lib/instance-listener-proof.ts): the full proof once per guard, then
 *    before each send one listener-table read for both ports and one
 *    birth-identity compare. A refused proof or recheck refuses every later
 *    send through the same guard. A loopback send connects to the proven
 *    literal address, never to a host name.
 *
 * Every send also: must be an absolute http or https URL on the HTTP or ops
 * endpoint the guard was given, and is never redirected: it goes out with
 * `redirect: "error"`, or `"manual"` when the caller asked for that, which
 * hands the 3xx back without requesting its location (flair#2708). A
 * loopback send is refused while HTTP_PROXY, HTTPS_PROXY or ALL_PROXY (either
 * case) is non-empty. A refusal throws {@link InstanceGuardRefusal} before the
 * fetch is called; its message names the actor, its state and the remedy.
 *
 * What it does not establish: the checks read OS state, and the connect happens
 * afterwards, so a listener that changes in that window is not detected. It is
 * not a cryptographic identity of the instance. For a remote destination it
 * checks nothing about the serving process; TLS authenticates the host name,
 * not which instance answers.
 */
import {
  proveInstanceListeners,
  recheckInstanceListeners,
  type ListenerProof,
  type LoopbackEndpoint,
} from "./instance-listener-proof.js";
import type { AbsoluteToolIo } from "./listener-table.js";

/** Credential sources given on this command. The intent rule admits only these as operator-supplied. */
export const OPERATOR_SUPPLIED_SOURCES = ["--admin-pass", "--admin-pass-file"] as const;
/** Credential sources the command picked up from its environment or the local file. */
export const AMBIENT_SOURCES = ["FLAIR_ADMIN_PASS", "HDB_ADMIN_PASSWORD", "FLAIR_TOKEN", "~/.flair/admin-pass"] as const;

/**
 * The label adminPassSource selects for the administrator password `flair
 * init` provisioning selected, when neither --admin-pass nor
 * --admin-pass-file gave that password: the created or updated administrator
 * with the saved Flair password file, or a reused cluster administrator with
 * a file holding its own password, as the init recovery selects it.
 * Provisioning records it even when a matching flag takes precedence; a
 * refusal need not name a credential.
 */
export type ProvisionedAdminSource =
  | `administrator '${string}' (~/.tps/secrets/flair-fabric-hdb)`
  | `cluster administrator '${string}' (a file holding its own password)`;

/** Where a request's admin credential came from. */
export type AdminCredentialSource = (typeof OPERATOR_SUPPLIED_SOURCES)[number] | (typeof AMBIENT_SOURCES)[number] | ProvisionedAdminSource;

/** Whether `source` was given on this command (`--admin-pass` or `--admin-pass-file`). */
export function isOperatorSupplied(source: AdminCredentialSource): boolean {
  return source === "--admin-pass" || source === "--admin-pass-file";
}

/** The two endpoints of one instance, as this command resolved them. */
export interface CredentialDestination {
  httpUrl: string;
  opsUrl: string;
}

export type CredentialDestinationDecision =
  | { kind: "prove-local"; http: LoopbackEndpoint; ops: LoopbackEndpoint }
  | { kind: "remote"; httpOrigin: string; opsOrigin: string }
  | {
    kind: "refused"; destination: string; actor: string; state: string; remedy: string;
    /**
     * flair#2084 — the endpoint correction alone, for a caller that says
     * itself which command to run next (flair init's recovery). Set where
     * `remedy` also tells the operator to run this command.
     */
    endpointRemedy?: string;
  };

/** Proxy variables a runtime's fetch may route a request through. */
const PROXY_VARIABLES = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const;

/** The IPv4 form of an IPv4-mapped IPv6 URL host (URL writes `[::ffff:127.0.0.1]` as `[::ffff:7f00:1]`), or null. */
function ipv4MappedForm(hostname: string): string | null {
  const m = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(hostname);
  if (m === null) return null;
  const [high, low] = [Number.parseInt(m[1], 16), Number.parseInt(m[2], 16)];
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

/** The loopback address a URL host names, or null. `localhost` is read as 127.0.0.1. */
function loopbackAddress(hostname: string): { address: string; family: 4 | 6 } | null {
  if (hostname === "localhost") return { address: "127.0.0.1", family: 4 };
  if (/^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/.test(hostname)) return { address: hostname, family: 4 };
  // URL keeps an IPv6 host in brackets.
  if (hostname === "[::1]") return { address: "::1", family: 6 };
  return null;
}

/**
 * Whether a URL's `hostname` is one this module treats as loopback: 127.0.0.0/8,
 * `[::1]` (URL keeps the brackets) or `localhost`.
 */
export function isLoopbackHostname(hostname: string): boolean {
  return loopbackAddress(hostname) !== null;
}

function effectivePort(url: URL): number {
  if (url.port !== "") return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

interface ParsedEndpoint {
  label: "HTTP" | "ops";
  url: URL;
  port: number;
  loopback: { address: string; family: 4 | 6 } | null;
}

type Refused = Extract<CredentialDestinationDecision, { kind: "refused" }>;

function refused(destination: string, actor: string, state: string, remedy: string, endpointRemedy?: string): Refused {
  return { kind: "refused", destination, actor, state, remedy, ...(endpointRemedy === undefined ? {} : { endpointRemedy }) };
}

function parseEndpoint(label: "HTTP" | "ops", raw: string): ParsedEndpoint | Refused {
  const actor = `the ${label} endpoint`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // The text itself is not echoed: it may carry anything.
    return refused(actor, actor, "is not a valid URL", `Give the ${label} endpoint as an http:// or https:// URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return refused(actor, `${actor} ${url.origin}`, `uses ${url.protocol}, not http or https`, `Give the ${label} endpoint as an http:// or https:// URL.`);
  }
  if (url.username !== "" || url.password !== "") {
    return refused(url.origin, `${actor} ${url.origin}`, "carries a user name or password in its URL",
      "Remove them from the URL; give the admin password with --admin-pass-file <path>.");
  }
  if (url.search !== "" || url.hash !== "" || /[?#]$/.test(raw)) {
    return refused(url.origin, `${actor} ${url.origin}`, "has a query or fragment", `Remove the query and fragment from the ${label} endpoint.`);
  }
  const mapped = ipv4MappedForm(url.hostname);
  if (mapped !== null) {
    return refused(url.origin, `${actor} ${url.origin}`, "names an IPv4-mapped IPv6 address", `Write the ${label} endpoint's host as ${mapped}.`);
  }
  return { label, url, port: effectivePort(url), loopback: loopbackAddress(url.hostname) };
}

function loopbackEndpoint(parsed: ParsedEndpoint, loopback: { address: string; family: 4 | 6 }): LoopbackEndpoint {
  const host = loopback.family === 6 ? `[${loopback.address}]` : loopback.address;
  return { label: parsed.label, origin: `http://${host}:${parsed.port}`, port: parsed.port, address: loopback.address, family: loopback.family };
}

/**
 * The intent rule (see the module comment): whether a credential from `source`
 * may go to `destination`, and if so whether the listener proof must pass
 * first. Pure: no I/O.
 */
export function decideCredentialDestination(source: AdminCredentialSource, destination: CredentialDestination): CredentialDestinationDecision {
  const http = parseEndpoint("HTTP", destination.httpUrl);
  if ("kind" in http) return http;
  const ops = parseEndpoint("ops", destination.opsUrl);
  if ("kind" in ops) return ops;
  const target = `${http.url.origin} (ops ${ops.url.origin})`;

  if (http.loopback !== null && ops.loopback !== null) {
    for (const end of [http, ops]) {
      if (end.url.protocol !== "http:") {
        return refused(target, `the ${end.label} endpoint ${end.url.origin}`, "is a loopback address over https, which this check does not prove",
          `Give the local instance's ${end.label} endpoint as http://${end.url.host}.`);
      }
    }
    if (http.port === ops.port) {
      return refused(target, "the HTTP and ops endpoints", `both name port ${http.port}`, "Point the ops endpoint at the instance's ops port.");
    }
    return { kind: "prove-local", http: loopbackEndpoint(http, http.loopback), ops: loopbackEndpoint(ops, ops.loopback) };
  }

  if (!isOperatorSupplied(source)) {
    const remote = http.loopback === null ? http : ops;
    return refused(target, `the admin credential from ${source}`,
      `was not supplied through --admin-pass or --admin-pass-file, and ${remote.url.origin} is not a loopback address`,
      "Give this command the remote instance's admin password with --admin-pass-file <path>.");
  }
  if (http.loopback !== null || ops.loopback !== null || http.url.hostname !== ops.url.hostname) {
    return refused(target, `the ops endpoint ${ops.url.origin}`, `is not on the HTTP endpoint's host (${http.url.hostname})`,
      "Point the ops endpoint at the HTTP endpoint's host (clear a conflicting --ops-target or FLAIR_OPS_TARGET), then re-run this command.",
      "Point the ops endpoint at the HTTP endpoint's host.");
  }
  for (const end of [http, ops]) {
    if (end.url.protocol !== "https:") {
      return refused(target, `the ${end.label} endpoint ${end.url.origin}`, "is not a loopback address and does not use https",
        "Use the instance's https URL, or run this command on the instance's host against its loopback endpoints.",
        "Use the instance's https URLs, or its loopback endpoints from the instance's own host.");
    }
  }
  return { kind: "remote", httpOrigin: http.url.origin, opsOrigin: ops.url.origin };
}

/** Thrown by a guarded fetch that refuses, before any request is sent. */
export class InstanceGuardRefusal extends Error {
  override name = "InstanceGuardRefusal";

  constructor(
    readonly code: "credential_destination_refused" | "unproven_local_instance",
    readonly destination: string,
    readonly actor: string,
    readonly state: string,
    readonly remedy: string,
    /** True when no listener this CLI can see holds the HTTP endpoint's port. */
    readonly httpUnserved: boolean = false,
  ) {
    super(`${code}: refusing to send the admin credential to ${destination}: ${actor} ${state}. ${remedy}`);
  }
}

/** Injectable seams for tests; production uses the global `fetch`, the absolute-path OS readers and `process.env`. */
export interface GuardedInstanceFetchDeps {
  fetchImpl?: typeof fetch;
  io?: Partial<AbsoluteToolIo>;
  env?: Readonly<Record<string, string | undefined>>;
}

/** A fetch whose every call goes through the guard. */
export type GuardedInstanceFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * A fetch for one command's credentialed requests to one instance (see the
 * module comment). `source` is where the credential in those requests came
 * from; `destination` must be the instance's HTTP and ops endpoints as the
 * command resolved them, not a port an endpoint reported.
 */
export function createGuardedInstanceFetch(
  source: AdminCredentialSource,
  destination: CredentialDestination,
  deps: GuardedInstanceFetchDeps = {},
): GuardedInstanceFetch {
  const decision = decideCredentialDestination(source, destination);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const io = deps.io ?? {};
  let proof: ListenerProof | undefined;
  let sticky: InstanceGuardRefusal | undefined;

  return async (input, init = {}) => {
    if (decision.kind === "refused") {
      throw new InstanceGuardRefusal("credential_destination_refused", decision.destination, decision.actor, decision.state, decision.remedy);
    }
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      // The input itself is not echoed: it may carry anything.
      throw new InstanceGuardRefusal("credential_destination_refused", "an unreadable request URL", "this request's URL",
        "is not an absolute URL", "Send the request to the HTTP or ops endpoint this guard was given, as an absolute http:// or https:// URL.");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new InstanceGuardRefusal("credential_destination_refused", "this request's URL", "this request's URL",
        `uses ${url.protocol}, not http or https`, "Send the request to the HTTP or ops endpoint this guard was given, as an http:// or https:// URL.");
    }
    if (url.username !== "" || url.password !== "") {
      throw new InstanceGuardRefusal("credential_destination_refused", url.origin, `this request's URL ${url.origin}`,
        "carries a user name or password", "Remove them from the request URL.");
    }
    let send: URL;
    if (decision.kind === "remote") {
      if (url.origin !== decision.httpOrigin && url.origin !== decision.opsOrigin) throw strayRequest(url, decision.httpOrigin, decision.opsOrigin);
      send = url;
    } else {
      const loopback = url.protocol === "http:" ? loopbackAddress(url.hostname) : null;
      const endpoint = [decision.http, decision.ops].find((e) =>
        loopback !== null && e.address === loopback.address && e.family === loopback.family && e.port === effectivePort(url));
      if (endpoint === undefined) throw strayRequest(url, decision.http.origin, decision.ops.origin);
      const env = deps.env ?? process.env;
      const proxies = PROXY_VARIABLES.filter((name) => (env[name] ?? "") !== "");
      if (proxies.length > 0) {
        throw new InstanceGuardRefusal("credential_destination_refused", endpoint.origin, "this command's environment",
          `sets ${proxies.join(", ")}, so fetch may send the request through a proxy`, `Unset ${proxies.join(", ")} for this command, then re-run it.`);
      }
      if (sticky !== undefined) throw sticky;
      proof ??= proveInstanceListeners(decision.http, decision.ops, io);
      const failure = proof.kind === "unproven" ? proof : recheckInstanceListeners(proof, io);
      if (failure !== null) {
        sticky = new InstanceGuardRefusal("unproven_local_instance", endpoint.origin, failure.actor, failure.state, failure.remedy,
          failure.unserved === "HTTP");
        throw sticky;
      }
      // Connect to exactly the proven address; the path and query are kept.
      send = new URL(endpoint.origin);
      send.pathname = url.pathname;
      send.search = url.search;
    }
    // Never followed. "manual" returns the 3xx unfollowed, so a caller that
    // refuses redirects can name the status (flair#2708); anything else fails on one.
    return fetchImpl(send.href, { ...init, redirect: init?.redirect === "manual" ? "manual" : "error" });
  };
}

function strayRequest(url: URL, httpOrigin: string, opsOrigin: string): InstanceGuardRefusal {
  return new InstanceGuardRefusal("credential_destination_refused", url.origin, `this request's destination ${url.origin}`,
    `is neither the HTTP endpoint ${httpOrigin} nor the ops endpoint ${opsOrigin} this guard was given`,
    "Send the request to one of those endpoints.");
}

// One guard per credential source and endpoint pair for the life of the
// process (a CLI process runs one command), so the full proof runs once and
// each later send pays only the per-send recheck.
const commandGuards = new Map<string, GuardedInstanceFetch>();
let commandGuardDeps: GuardedInstanceFetchDeps = {};

/**
 * This command's guard for `source` and `destination`, created on first use.
 * An alternate destination (another port) is another key, so it gets its own
 * guard and its own proof; a live guard's destination is never widened.
 */
export function commandInstanceGuard(source: AdminCredentialSource, destination: CredentialDestination): GuardedInstanceFetch {
  const key = JSON.stringify([source, destination.httpUrl, destination.opsUrl]);
  let guard = commandGuards.get(key);
  if (guard === undefined) {
    guard = createGuardedInstanceFetch(source, destination, {
      // Read at send time, so a fetch a test installs after this guard exists is the one used.
      fetchImpl: commandGuardDeps.fetchImpl ?? (((input: string | URL, init?: RequestInit) => globalThis.fetch(input, init)) as typeof fetch),
      io: commandGuardDeps.io,
      env: commandGuardDeps.env,
    });
    commandGuards.set(key, guard);
  }
  return guard;
}

/**
 * Drop this command's guards: the next credentialed send runs the full proof
 * against whichever process then holds the ports. Called after the command
 * itself replaced or stopped the process serving the instance: by
 * `restartFlair` after either of its paths (a systemd unit or the direct stop
 * and start), by `stopFlairProcess`, by `flair upgrade`'s systemd restart and
 * rollback (`restartTreeUnits`) and its restart through the newly installed
 * CLI (`restartAfterUpgrade`); and at the start of each `flair federation
 * watch` cycle, which treats each sync as its own command. A refusal never
 * calls it.
 */
export function forgetCommandInstanceGuards(): void {
  commandGuards.clear();
}

/** Test hook: forget every guard (and its proof or refusal) and use `deps` for the guards created next. */
export function resetCommandInstanceGuards(deps: GuardedInstanceFetchDeps = {}): void {
  commandGuards.clear();
  commandGuardDeps = deps;
}
