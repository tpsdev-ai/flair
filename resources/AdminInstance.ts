import { Resource } from "harper";
import { layout, htmlResponse, esc } from "./admin-layout.js";
import { mcpRouteState } from "./mcp-oauth.js";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { allowAdmin } from "./agent-auth.js";
import { harperPortValue } from "../src/lib/harper-port-value.js";
import { DEFAULT_HTTP_PORT } from "./a2a-url.js";

/**
 * Resolve the public URL operators reach this Flair on.
 *
 * Production deployments (Fabric, VPS-hosted, behind any reverse proxy)
 * should set `FLAIR_PUBLIC_URL` in their launchd / systemd unit. The
 * admin pane then shows the URL operators actually type — not the
 * 127.0.0.1 binding address Harper sees internally — so the Endpoints
 * table is copy-pasteable.
 *
 * Resolution order:
 *   1. `FLAIR_PUBLIC_URL` env var (explicit override, always wins)
 *   2. Request headers (X-Forwarded-Proto + X-Forwarded-Host, or Host)
 *      — derives from how the operator actually reached the page
 *   3. `http://127.0.0.1:${HTTP_PORT}` — local-only installs fallback
 *
 * Exported for direct unit testing: the Resource class pulls Harper at import
 * time, so a test mocks `harper` and calls this pure resolver directly rather
 * than re-deriving its predicate and drifting from it.
 *
 * The request-header path closes the common case from flair#404:
 * remote/Fabric deployments without FLAIR_PUBLIC_URL set rendered
 * localhost URLs that operators couldn't copy-paste. Trusting the Host
 * header is correct when Harper terminates TLS directly; behind a
 * reverse proxy that doesn't set X-Forwarded-* headers correctly, the
 * operator should set FLAIR_PUBLIC_URL explicitly (which wins).
 */
export function resolvePublicUrl(request?: { headers?: any }): string {
  if (process.env.FLAIR_PUBLIC_URL) {
    return process.env.FLAIR_PUBLIC_URL.replace(/\/$/, "");
  }

  // Best-effort header derivation. Harper's request.headers exposes
  // both .get(name) and .asObject (case-insensitive). Prefer X-Forwarded-*
  // when present (caller is behind a proxy that set them); fall back
  // to the direct Host header.
  const getHeader = (name: string): string | undefined => {
    const h = request?.headers;
    if (!h) return undefined;
    if (typeof h.get === "function") return h.get(name) ?? h.get(name.toLowerCase()) ?? undefined;
    if (typeof h === "object") {
      const obj = h.asObject ?? h;
      return obj[name] ?? obj[name.toLowerCase()] ?? undefined;
    }
    return undefined;
  };

  const fwdProto = getHeader("X-Forwarded-Proto");
  const fwdHost = getHeader("X-Forwarded-Host");
  const host = fwdHost ?? getHeader("Host");

  if (host && /^[\w.\-:]+$/.test(host)) {
    const scheme = fwdProto && (fwdProto === "http" || fwdProto === "https") ? fwdProto : "https";
    // If no proxy headers and host has no port, assume http for safety —
    // most production deployments are behind a proxy with X-Forwarded-Proto.
    const effectiveScheme = fwdProto ? scheme : (host.includes(":") ? "http" : scheme);
    return `${effectiveScheme}://${host}`;
  }

  return `http://127.0.0.1:${harperPortValue(process.env.HTTP_PORT) ?? DEFAULT_HTTP_PORT}`;
}

/**
 * Read the runtime package version from the bundled package.json so the
 * Instance pane shows the real version (e.g. 0.8.3) rather than "dev" —
 * `process.env.npm_package_version` is only populated inside `npm run`.
 */
function resolveVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      join(here, "..", "..", "package.json"),
      join(here, "..", "package.json"),
    ];
    for (const p of candidates) {
      if (existsSync(p)) {
        const pkg = JSON.parse(readFileSync(p, "utf-8"));
        if (pkg.version) return pkg.version;
      }
    }
  } catch { /* fall through */ }
  return process.env.npm_package_version ?? "dev";
}

/**
 * GET /AdminInstance — instance info, public key, version.
 *
 * allowRead()=allowAdmin (defense-in-depth): see Admin.ts.
 */
export class AdminInstance extends Resource {
  async allowRead(): Promise<boolean> {
    return allowAdmin((this as any).getContext?.());
  }

  async get() {
    const version = resolveVersion();
    // Pass the request through so URL resolution can derive from
    // X-Forwarded-* / Host headers when FLAIR_PUBLIC_URL isn't set.
    const ctx = (this as any).getContext?.() ?? {};
    const request = ctx.request ?? ctx;
    const publicUrl = resolvePublicUrl(request);

    // The MCP row (flair#1001). Every other row in the Endpoints table is a
    // route this component always registers; `/mcp` is the one that may not be
    // there — it is default-OFF, and even with FLAIR_MCP_OAUTH on it does not
    // mount without an issuer. This page used to print the URL unconditionally,
    // so a default install advertised an endpoint that 404s.
    //
    // The state comes from the router itself (mcp-oauth.ts records the outcome
    // of its own mount decision) rather than from a second read of the flag
    // here — a second read is a second source of truth, which is this bug one
    // level up. The row is kept, not dropped: a missing row tells an operator
    // nothing, while a named status and the variable that changes it is
    // actionable and still teaches them the surface exists.
    const mcp = mcpRouteState();
    const mcpCell = mcp.mounted
      ? `<code>${esc(publicUrl)}/mcp</code>`
      : `<span class="badge badge-gray">${esc(mcp.status)}</span>` +
        `<div style="margin-top:4px;color:#666;font-size:0.9em">${esc(mcp.reason)}</div>`;

    // Try to read instance public key
    let publicKey = "—";
    const keyDir = join(homedir(), ".flair", "keys");
    try {
      // Look for any .pub file
      const { readdirSync } = await import("node:fs");
      const files = readdirSync(keyDir).filter((f: string) => f.endsWith(".pub") || f.endsWith(".key"));
      if (files.length > 0) {
        publicKey = `${files.length} key(s) in ${keyDir}`;
      }
    } catch {
      publicKey = "Key directory not found";
    }

    const content = `
      <h1>Instance</h1>
      <p class="subtitle">Flair instance configuration and identity</p>

      <div class="stats">
        <div class="card">
          <h3>Version</h3>
          <div class="value" style="font-size:1.4em">${version}</div>
        </div>
        <div class="card">
          <h3>Public URL</h3>
          <div style="font-family:monospace;font-size:0.9em;word-break:break-all">${esc(publicUrl)}</div>
        </div>
      </div>

      <div class="card">
        <h3>Keys</h3>
        <p>${publicKey}</p>
        <p style="margin-top:8px;color:#666;font-size:0.9em">
          Ed25519 keys are stored in <code>${keyDir}</code>. Each principal has its own keypair.
        </p>
      </div>

      <div class="card">
        <h3>Endpoints</h3>
        <table style="box-shadow:none">
          <tr><td>API</td><td><code>${esc(publicUrl)}/</code></td></tr>
          <tr><td>MCP</td><td>${mcpCell}</td></tr>
          <tr><td>OAuth Discovery</td><td><code>${esc(publicUrl)}/OAuthMetadata</code></td></tr>
          <tr><td>OAuth Authorize</td><td><code>${esc(publicUrl)}/OAuthAuthorize</code></td></tr>
          <tr><td>OAuth Token</td><td><code>${esc(publicUrl)}/OAuthToken</code></td></tr>
          <tr><td>Admin</td><td><code>${esc(publicUrl)}/AdminDashboard</code></td></tr>
        </table>
      </div>
    `;

    return htmlResponse(layout("Instance", content, "instance"));
  }
}

// flair#2084: an MQTT SUBSCRIBE to these classes is decided by the principal policy (subscribe-admission.ts).
import { admitResourceSubscriptions } from "./subscribe-admission.js";
admitResourceSubscriptions(AdminInstance);
