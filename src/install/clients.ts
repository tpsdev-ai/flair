// ─── Client Detection & Wiring ──────────────────────────────────────────────────────
//
// Detects locally installed clients and wires them to Flair. Most are MCP
// clients (kind: "mcp" — wired via an mcpServers block/TOML table running
// @tpsdev-ai/flair-mcp); pi is a native-extension host (kind:
// "native-extension" — wired via pi's own settings.json `packages` key,
// flair#1342). Each client has:
//   - detection: `bin` on PATH OR the client's known config path exists
//     (flair#1417 — GUI-only Cursor, PATH-quirky installs). A declared
//     detect() override remains the exception (pi).
//   - wire(env): { ok: boolean; message: string }
//
// Wiring contract (FIX 4 — onboarding dogfood round 1):
//   "wired" MUST mean a config file was actually written. A wire function returns
//   { ok: true } ONLY when it merged the Flair MCP server into the client's real
//   config file. If it cannot (unknown path, write error), it returns
//   { ok: false } with the correct per-OS snippet to paste — never a vague
//   "manual wiring required" while elsewhere the run claims the client is wired.
//   All paths are resolved cross-platform (Linux included) via standard
//   per-client locations under $HOME / $XDG_CONFIG_HOME.

export type ClientId = "claude-code" | "codex" | "gemini" | "cursor" | "antigravity" | "pi";

/** Every client `flair init --client` can name, in the order its help lists them. */
export const CLIENT_IDS: readonly ClientId[] = ["claude-code", "codex", "gemini", "cursor", "antigravity", "pi"];

/**
 * Parse `flair init --client` when its value is neither `all` nor `none`: one
 * client id, or several separated by commas (flair#3200). Each entry is
 * trimmed, and a repeated id is kept once, at its first position. An empty
 * entry, an unknown id, or `all` / `none` inside a list is refused with the
 * message the caller prints.
 */
export function parseClientList(value: string): { clients: ClientId[] } | { error: string } {
  const clients: ClientId[] = [];
  for (const raw of value.split(",")) {
    const entry = raw.trim();
    if (entry === "all" || entry === "none") {
      return { error: `Client "${entry}" cannot be combined with other clients: pass flair init --client ${entry} on its own.` };
    }
    if (!(CLIENT_IDS as readonly string[]).includes(entry)) {
      const shown = entry === "" ? "(empty entry)" : entry;
      return { error: `Unknown client: ${shown}. Valid: claude-code, codex, gemini, cursor, antigravity, pi, all, none` };
    }
    if (!clients.includes(entry as ClientId)) clients.push(entry as ClientId);
  }
  return { clients };
}

/**
 * The env block every wire function writes into a client's MCP server config.
 * `FLAIR_CLIENT` (flair#718 authorship-provenance) is OPTIONAL and additive —
 * when the caller sets it (flair init's per-client wiring sets it to the
 * client's own id, e.g. "codex"), the written env block records WHICH CLIENT
 * this config wires, so writes forwarded through it stamp
 * `provenance.claimed.client` server-side (resources/provenance.ts). Absent
 * entirely on an un-set call = omitted from the written config, byte-for-byte
 * the same output as before this field existed (flair doctor's --fix
 * re-wiring path deliberately does not set it — out of scope for this slice).
 */
export type WireEnv = { FLAIR_AGENT_ID: string; FLAIR_URL: string; FLAIR_CLIENT?: string };

export interface Client {
  id: ClientId;
  label: string;
  /** The executable that has to be on PATH for this client to be usable. */
  bin: string;
  /**
   * How this client consumes Flair (flair#1342):
   *   "mcp"              — runs @tpsdev-ai/flair-mcp via an MCP server config
   *                        (mcpServers block / TOML table). readClientMcpBlock
   *                        and the MCP-pin machinery apply.
   *   "native-extension" — loads a Flair-shipped extension through the client's
   *                        own plugin mechanism (pi + @tpsdev-ai/pi-flair — pi
   *                        has no MCP client support). The MCP-pin machinery
   *                        does NOT apply; wiring/checking is client-specific.
   * Callers that iterate ALL_CLIENTS for MCP-shaped work MUST filter on this
   * rather than assuming every registry entry has an mcpServers block.
   */
  kind: "mcp" | "native-extension";
  detected: boolean;
  /**
   * Optional detection override. Default detection is `bin` on PATH OR the
   * client's known config path (one rule, see detectClients — flair#1417).
   * A client whose presence signal is not that pair (pi already used this
   * shape before it became the default) declares the exception here. Must
   * stay a pure filesystem check — detection never spawns a subprocess
   * (flair#946).
   */
  detect?: () => boolean;
  wire: (env: WireEnv) => { ok: boolean; message: string };
  /**
   * Remove only Flair's entry from this client's config. A no-op when
   * nothing is wired — never deletes the file, never touches sibling keys.
   * Required on every registry entry so `uninstall --purge` cannot forget
   * a client the way a second ad-hoc list would (flair#853).
   */
  unwire: () => UnwireResult;
}

/** Result of removing Flair's wiring from one client config. */
export interface UnwireResult {
  ok: boolean;
  message: string;
  /** True when a Flair entry was actually removed. */
  removed: boolean;
}

// ---- Detection helpers ----------------------------------------------------------

import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHome } from "../lib/home.js";
import { FLAIR_MCP_PACKAGE, flairCliVersion, isResolvedVersion, mcpServerSpec } from "../lib/mcp-spec.js";
import { decodeWiringSpec, wiringPinString } from "../lib/wiring-spec.js";
import { decidePinWrite, type PinWriteDecision } from "../lib/pin-write-guard.js";
import { pinWriteWouldLowerOrIsUnknown, comparePinVersions } from "../lib/upgrade-status.js";
import { withConfigCriticalSection, type ConfigSectionOptions } from "../lib/config-critical-section.js";
import { backupBytesTo, encodeConfig, encodeText, hookBackupPath, parseSettingsBytes } from "../lib/settings-bytes.js";
import { readTomlStringArray } from "../lib/toml-string-array.js";

/**
 * The JSON.parse reason embedded in the shared parser's
 * `malformed JSON in <path> (<reason>)` text, so the client writers can keep
 * their pre-migration `...: <reason>` lines byte-identical.
 */
function jsonFailureReason(path: string, parseError: string): string {
  const prefix = `malformed JSON in ${path} (`;
  return parseError.startsWith(prefix) && parseError.endsWith(")")
    ? parseError.slice(prefix.length, parseError.length - 1)
    : parseError;
}

/** The pre-migration manual-wiring line (kept byte-identical). */
function manualWireMessage(label: string, display: string, reason: string, env: WireEnv): string {
  return (
    `${label}: manual wiring needed (could not write ${display}: ${reason}).\n` +
    `   Add this to ${display}:\n${indent(jsonSnippet(env))}`
  );
}

// The shared home resolver (src/lib/home.ts, flair#1853 round 3): resolved at
// call time, with the platform rule (Windows -> USERPROFILE, elsewhere -> HOME).
// Re-exported so importers of this module keep their existing entry point.
export { resolveHome };

/**
 * Check if a command exists in PATH (cross-platform alternative to `which`).
 * Does not spawn a child process — pure filesystem check.
 */
function binInPath(name: string): boolean {
  try {
    const sep = process.platform === "win32" ? ";" : ":";
    const dirs = (process.env.PATH || "").split(sep);
    const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ".ps1"] : [];
    for (const dir of dirs) {
      if (!dir) continue;
      const base = `${dir}/${name}`;
      try { accessSync(base, constants.X_OK); return true; } catch { /* not here */ }
      for (const ext of exts) {
        try { accessSync(`${base}${ext}`, constants.X_OK); return true; } catch { /* not here */ }
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * A client is INSTALLED when its executable is on PATH. One rule for all four,
 * evaluated with filesystem calls only — detection never starts a subprocess.
 *
 * Claude Code, Codex and Gemini used to fall back to `npm list -g <pkg>` when
 * the binary was absent. That fallback was removed (flair#906 follow-up); it
 * was wrong in three separate directions and bought nothing:
 *
 *   1. UNBOUNDED AND SLOW ON AN INTERACTIVE PATH. `npm list -g <pkg>` walks the
 *      whole global tree, measured at ~0.8 s per call on a warm developer
 *      machine, with no `timeout` set. `flair init` calls detectClients(), so a
 *      user with none of these clients paid up to three of those walks — seconds
 *      of silent stall on first run — and on a loaded CI runner the same three
 *      calls blew past a 5 s test timeout.
 *
 *   2. FALSE POSITIVES. `npm list -g <pkg>` exits 0 when the package appears
 *      ANYWHERE in the global tree, including as a transitive dependency of an
 *      unrelated global package. Gemini was probed with `@google/generative-ai`
 *      — a library, not the CLI — so any globally installed tool that depended
 *      on it made Flair report Gemini "detected" and write ~/.gemini/settings.json
 *      for a CLI that was not on the machine.
 *
 *   3. FALSE NEGATIVES. It assumes npm's default global prefix, so it reports
 *      "not installed" for mise / fnm / nvm / volta users whose prefix lives
 *      elsewhere — the same defect already fixed for `flair upgrade`'s presence
 *      probes (see "Upgrade presence probes" in src/cli.ts).
 *
 * Nothing is lost by dropping the npm-list fallback: an `npm install -g` links
 * the package's bin into the prefix's bin directory, which is on PATH by
 * construction. Detection still asks PATH first. A second signal is the
 * client's known config path (detectClients, flair#1417): a GUI install whose
 * shell command is opt-in (Cursor) is still present when its config file
 * exists. `flair init --client <name>` still wires a client explicitly,
 * bypassing detection entirely, so an exotic install is never locked out.
 */
function detectBin(bin: string): boolean {
  try {
    return binInPath(bin);
  } catch (_e: unknown) {
    return false;
  }
}

// ---- Shared config shapes -------------------------------------------------------

/**
 * The standard MCP stdio server entry every client (except Codex TOML) uses.
 *
 * The spec comes from mcpServerSpec() and is therefore PINNED — this used to
 * hardcode the bare `@tpsdev-ai/flair-mcp`, so Gemini, Cursor and the Claude
 * Code array fallback were all wired unpinned while only the inline Claude
 * Code path in cli.ts got the pin it was documented to get (flair#907).
 */
function flairMcpEntry(env: WireEnv, opts: { stdioType?: boolean } = {}) {
  return {
    // flair#1778 2c-i-d1: Claude Code's own writer (init) has always written
    // `type: "stdio"`; the shared entry builder KEEPS it for Claude Code so
    // neither writer strips it from users' files. It is optional for Claude
    // Code (an omitted type defaults to stdio) — see the JSON-client docs.
    ...(opts.stdioType ? { type: "stdio" as const } : {}),
    command: "npx",
    args: ["-y", mcpServerSpec()],
    env: {
      FLAIR_AGENT_ID: env.FLAIR_AGENT_ID,
      FLAIR_URL: env.FLAIR_URL,
      // flair#718 — only present when the caller set it; absent = omitted,
      // not written as FLAIR_CLIENT: undefined.
      ...(env.FLAIR_CLIENT ? { FLAIR_CLIENT: env.FLAIR_CLIENT } : {}),
    },
  };
}

/** Pretty-printed JSON `mcpServers.flair` snippet for copy-paste fallbacks. */
function jsonSnippet(env: WireEnv): string {
  return JSON.stringify({ mcpServers: { flair: flairMcpEntry(env) } }, null, 2);
}

/** TOML `[mcp_servers.flair]` snippet (Codex format). Exported for tests
 * (flair#727 — asserts the rendered template carries a full scheme+port URL).
 * Pinned via mcpServerSpec() — see flairMcpEntry above for why (flair#907). */
export function tomlSnippet(env: WireEnv): string {
  return [
    `[mcp_servers.flair]`,
    `command = "npx"`,
    `args = ["-y", "${mcpServerSpec()}"]`,
    ``,
    `[mcp_servers.flair.env]`,
    `FLAIR_AGENT_ID = "${env.FLAIR_AGENT_ID}"`,
    `FLAIR_URL = "${env.FLAIR_URL}"`,
    // flair#718 — only present when the caller set it (same rule as flairMcpEntry above).
    ...(env.FLAIR_CLIENT ? [`FLAIR_CLIENT = "${env.FLAIR_CLIENT}"`] : []),
  ].join("\n");
}

/**
 * True when `raw` TOML content already has a `[mcp_servers.flair]` header —
 * the same detection scanCodexFlairBlock (src/doctor-client.ts) uses to
 * decide whether the block is present. Pure string scan; no TOML parser
 * for the read-only presence probe.
 */
export function codexConfigHasFlairSection(raw: string): boolean {
  return /^\[mcp_servers\.flair\]\s*$/m.test(raw);
}

/**
 * Pure merge: append the Flair TOML snippet to existing raw config.toml
 * content. Init first requires recognizeCodexFlairSection(raw) to be absent — appending a second `[mcp_servers.flair]` table would shadow/
 * duplicate the first (TOML doesn't merge repeated table headers), so this
 * function does not re-check; it just appends safely with a newline
 * separator (mirrors fixClaudeMdBootstrap's separator logic in
 * src/doctor-client.ts — never runs the new block into the prior line).
 */
export function appendCodexFlairBlock(raw: string, env: WireEnv): string {
  const separator = raw.length === 0 ? "" : raw.endsWith("\n\n") ? "" : raw.endsWith("\n") ? "\n" : "\n\n";
  return raw + separator + tomlSnippet(env) + "\n";
}

/**
 * Inverse of appendCodexFlairBlock / replaceCodexFlairBlock: drop the
 * `[mcp_servers.flair]` table and its `[mcp_servers.flair.*]` subtables,
 * leaving every other table untouched. Pure — callers write the result.
 */
export function removeCodexFlairBlock(raw: string): string {
  const header = "[mcp_servers.flair]";
  const idx = raw.indexOf(header);
  if (idx === -1) return raw;
  const before = raw.slice(0, idx);
  const after = raw.slice(idx);
  const nextHeader = after.slice(header.length).search(/\n\[(?!mcp_servers\.flair\.)/);
  const rest = nextHeader === -1 ? "" : after.slice(header.length + nextHeader);
  const restBody = rest.replace(/^\n+/, "");
  const joined = before.replace(/\s+$/, "") + (restBody ? "\n\n" + restBody : "");
  if (joined.trim().length === 0) return "";
  return joined.replace(/^\n+/, "").replace(/\s+$/, "\n");
}

/** Recognize the section before deciding whether init may replace it. */
export type CodexFlairShape =
  | { kind: "absent" }
  | { kind: "refused"; reason: string }
  | {
      kind: "recognized";
      start: number;
      end: number;
      text: string;
      spec: string;
      agentId: string;
      url: string;
    };

const CODEX_FLAIR_EXACT_HEADER = "[mcp_servers.flair]";
const CODEX_FLAIR_ENV_HEADER = "[mcp_servers.flair.env]";
const CODEX_FLAIR_COMMAND_LINE = 'command = "npx"';
const CODEX_FLAIR_ARGS_RE = /^args = \["-y", "(@tpsdev-ai\/flair-mcp(?:@[^"\\\s]+)?)"\]$/;
const CODEX_FLAIR_ENV_LINE_RE = /^(FLAIR_AGENT_ID|FLAIR_URL|FLAIR_CLIENT) = "([^"\\\x00-\x1f\x7f]*)"$/;

function isBlankCodexLine(line: string): boolean {
  return /^[ \t]*$/.test(line);
}

/** A complete `[table]` or `[[array-of-tables]]` header, optionally indented
 *  and followed by a comment. An array element such as `["one", "two"],`
 *  is NOT a header: it has trailing material and a comma. */
function isTomlTableHeaderLine(line: string): boolean {
  const m = line.match(/^[ \t]*(\[\[?)(.*?)(\]\]?)[ \t]*(?:#.*)?$/);
  if (!m) return false;
  if (!/^[ \t]*(?:[A-Za-z0-9_-]+|"[^"\\\x00-\x1f\x7f]*"|'[^'\x00-\x1f\x7f]*')(?:[ \t]*\.[ \t]*(?:[A-Za-z0-9_-]+|"[^"\\\x00-\x1f\x7f]*"|'[^'\x00-\x1f\x7f]*'))*[ \t]*$/.test(m[2]!)) return false;
  return (m[1] === "[[" && m[3] === "]]") || (m[1] === "[" && m[3] === "]");
}

/** A second table of the same flair section is not a boundary Flair wrote. */
function continuesCodexFlairSection(line: string): boolean {
  return /^[ \t]*\[\[?[ \t]*(?:mcp_servers|"mcp_servers"|'mcp_servers')[ \t]*\.[ \t]*(?:flair|"flair"|'flair')[ \t]*(?:\.|\])/.test(line);
}

/** Read and replace the same span; refuse pre-header triple quotes and foreign lines. */
function locateCodexFlairSection(raw: string): CodexFlairShape {
  const lines = raw.split("\n");
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const headerLines: number[] = [];
  let foreignHeader = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === CODEX_FLAIR_EXACT_HEADER) headerLines.push(i);
    else if (/^[ \t]*\[\[?[ \t]*(?:mcp_servers|"mcp_servers"|'mcp_servers')[ \t]*\.[ \t]*(?:flair|"flair"|'flair')[ \t]*\]/.test(line)) foreignHeader = true;
  }
  if (headerLines.length === 0) {
    return foreignHeader || lines.some(continuesCodexFlairSection)
      ? { kind: "refused", reason: "the [mcp_servers.flair] header is not the line Flair writes" }
      : { kind: "absent" };
  }
  if (headerLines.length > 1) return { kind: "refused", reason: "more than one [mcp_servers.flair] header" };
  if (foreignHeader) return { kind: "refused", reason: "another noncanonical [mcp_servers.flair] header appears" };

  const h = headerLines[0]!;
  // Triple quotes before the candidate make its string context ambiguous.
  const beforeHeader = raw.slice(0, starts[h]!);
  if (beforeHeader.includes('"""') || beforeHeader.includes("'''")) {
    return { kind: "refused", reason: CODEX_PRE_HEADER_DELIMITER_REASON };
  }
  let i = h + 1;
  const refuse = (reason: string): CodexFlairShape => ({ kind: "refused", reason });
  const skipBlanks = (): void => { while (i < lines.length && isBlankCodexLine(lines[i]!)) i++; };

  skipBlanks();
  if (i >= lines.length || lines[i] !== CODEX_FLAIR_COMMAND_LINE) {
    return refuse("the section does not start with the command line Flair writes");
  }
  i++;
  skipBlanks();
  if (i >= lines.length) return refuse("the section has no args line");
  const args = lines[i]!.match(CODEX_FLAIR_ARGS_RE);
  if (!args) return refuse("the section does not have Flair's single-line args line");
  i++;
  skipBlanks();
  if (i >= lines.length || lines[i] !== CODEX_FLAIR_ENV_HEADER) {
    return refuse("the section does not have the [mcp_servers.flair.env] header Flair writes");
  }
  i++;

  let agentId: string | undefined;
  let url: string | undefined;
  let rank = -1;
  // Blank lines between env keys are inside the span; blank lines AFTER the
  // last env line are the separator before the next table and are copied
  // unchanged with the suffix.
  let spanEndLine = i;
  const ranks: Record<string, number> = { FLAIR_AGENT_ID: 0, FLAIR_URL: 1, FLAIR_CLIENT: 2 };
  for (;;) {
    if (i >= lines.length) break;
    const line = lines[i]!;
    if (isBlankCodexLine(line)) { i++; continue; }
    const m = line.match(CODEX_FLAIR_ENV_LINE_RE);
    if (!m) break;
    const key = m[1]!;
    const value = m[2]!;
    if (value === "") return refuse("the section contains an empty env value");
    if (ranks[key]! <= rank) return refuse("the section repeats or reorders an env key");
    rank = ranks[key]!;
    if (key === "FLAIR_AGENT_ID") agentId = value;
    else if (key === "FLAIR_URL") url = value;
    i++;
    spanEndLine = i;
  }
  if (agentId === undefined || url === undefined) {
    return refuse("the section does not carry both FLAIR_AGENT_ID and FLAIR_URL");
  }

  const end = starts[spanEndLine] ?? raw.length;
  if (i < lines.length) {
    const boundary = lines[i]!;
    if (!isTomlTableHeaderLine(boundary)) return refuse("the line after the section is not a table header");
    if (continuesCodexFlairSection(boundary)) return refuse("another [mcp_servers.flair...] table follows the section");
  }
  const start = starts[h]!;
  return { kind: "recognized", start, end, text: raw.slice(start, end), spec: args[1]!, agentId, url };
}

const CODEX_TOML_KEY = String.raw`(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)`;
const CODEX_TOML_KEY_LINE_RE = new RegExp(String.raw`^[ \t]*(${CODEX_TOML_KEY}(?:[ \t]*\.[ \t]*${CODEX_TOML_KEY})*)[ \t]*=(.*)$`);

/** Where a value spread over lines stands: open array/inline-table depth, and an open multiline string. */
type CodexValueState = { depth: number; inStr: '"""' | "\'\'\'" | null };

/** The index of the `"""` that closes a multiline basic string, skipping escapes; -1 when not on this line. */
function codexBasicMultilineClose(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") { i++; continue; }
    if (text.startsWith('"""', i)) return i;
  }
  return -1;
}

/**
 * Advance a value's state over one fragment: single-line basic and literal strings, multiline strings
 * (which may open and close across lines), and bracket depth, stopping at a comment. Returns null when
 * the fragment is unreadable here (an unclosed single-line string, or more closers than openers).
 */
function codexScanValue(fragment: string, state: CodexValueState): CodexValueState | null {
  let { depth, inStr } = state;
  let i = 0;
  while (i < fragment.length) {
    if (inStr !== null) {
      const close = inStr === '"""' ? codexBasicMultilineClose(fragment, i) : fragment.indexOf("\'\'\'", i);
      if (close === -1) return { depth, inStr };
      i = close + 3;
      // TOML lets one or two quote characters sit right before the closing delimiter (`""""`, `"""""`):
      // they are content, and the delimiter is the last three. A sixth quote right after such a closer, inside a
      // multiline string that is already open, is not valid TOML. (An empty value written as six quotes, x = """""",
      // opens and closes in one step and is valid; this branch only runs once a string is open.)
      const q = inStr[0]!;
      for (let n = 0; n < 2 && fragment[i] === q; n++) i++;
      if (fragment[i] === q) return null;
      inStr = null;
      continue;
    }
    const ch = fragment[i]!;
    if (ch === "#") break;
    if (fragment.startsWith('"""', i)) { inStr = '"""'; i += 3; continue; }
    if (fragment.startsWith("\'\'\'", i)) { inStr = "\'\'\'"; i += 3; continue; }
    if (ch === '"') {
      i++;
      while (i < fragment.length && fragment[i] !== '"') i += fragment[i] === "\\" ? 2 : 1;
      if (i >= fragment.length) return null;
      i++;
      continue;
    }
    if (ch === "'") {
      const close = fragment.indexOf("'", i + 1);
      if (close === -1) return null;
      i = close + 1;
      continue;
    }
    if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") {
      depth--;
      if (depth < 0) return null;
    }
    i++;
  }
  return { depth, inStr };
}

/** A line that reads as a `[header]` / `[[header]]` or a `key = value` whose first key decodes to mcp_servers. */
function codexLineNamesMcpServers(line: string): boolean {
  const header = line.match(/^[ \t]*\[\[?[ \t]*(.*?)[ \t]*\]\]?[ \t]*(?:#.*)?$/);
  const key = header?.[1] ?? line.match(CODEX_TOML_KEY_LINE_RE)?.[1];
  if (key === undefined) return false;
  const first = key.match(/^[ \t]*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)/)?.[1];
  if (!first) return false;
  const decoded = first.startsWith('"') || first.startsWith("'")
    ? readTomlStringArray(`[${first}]`, 0)?.values[0]?.value
    : first;
  return decoded === "mcp_servers";
}

function codexOutsideDefinition(raw: string, span?: { start: number; end: number }): boolean {
  let offset = 0;
  // Lines inside a value spread over lines (a multiline array or string) are value text, not keys.
  let state: CodexValueState = { depth: 0, inStr: null };
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.replace(/^\uFEFF/, "").replace(/\r$/, "");
    const outside = !span || offset < span.start || offset >= span.end;
    offset += rawLine.length + 1;
    if (!outside) continue;
    if (state.depth > 0 || state.inStr !== null) {
      // Kept from the line-based scan: a line inside a multiline string that reads as a header or a
      // `key = value` whose first key decodes to mcp_servers still refuses, in case the string boundary
      // was misread.
      if (state.inStr !== null && codexLineNamesMcpServers(line)) return true;
      const next = codexScanValue(line, state);
      if (next === null) return true;
      state = next;
      continue;
    }
    if (/^[ \t]*(?:#|$)/.test(line)) continue;
    const header = line.match(/^[ \t]*\[\[?[ \t]*(.*?)[ \t]*\]\]?[ \t]*(?:#.*)?$/);
    let key: string | undefined = header?.[1];
    if (key === undefined) {
      const assignment = line.match(CODEX_TOML_KEY_LINE_RE);
      // A line that is neither a header nor a readable `key = value` cannot be ruled out.
      if (!assignment) return true;
      key = assignment[1]!;
      const next = codexScanValue(assignment[2]!, { depth: 0, inStr: null });
      if (next === null) return true;
      state = next;
    }
    const first = key.match(/^[ \t]*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)/)?.[1];
    if (!first) return true;
    const decoded = first.startsWith('"') || first.startsWith("'")
      ? readTomlStringArray(`[${first}]`, 0)?.values[0]?.value
      : first;
    // Without a table parser, a parent definition or an unreadable key
    // cannot prove that the Flair entry is absent outside the rewrite span.
    if (decoded === undefined || decoded === "mcp_servers") {
      if (!header || decoded !== "mcp_servers") return true;
      const rest = key.slice(first.length).trim();
      if (!rest) return true;
      const second = rest.match(/^\.[ \t]*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)/)?.[1];
      if (!second) return true;
      const child = second.startsWith('"') || second.startsWith("'")
        ? readTomlStringArray(`[${second}]`, 0)?.values[0]?.value
        : second;
      if (child === undefined || child === "flair") return true;
    }
  }
  // A value still open at the end of the file is not TOML the scanner can read.
  return state.depth !== 0 || state.inStr !== null;
}

/** Node ships no TOML parser here; refuse possible definitions outside the span. */
export function recognizeCodexFlairSection(raw: string): CodexFlairShape {
  const shape = locateCodexFlairSection(raw);
  if (shape.kind === "absent" && codexOutsideDefinition(raw)) {
    return { kind: "refused", reason: "a parent or aliased mcp_servers.flair definition may exist" };
  }
  if (shape.kind === "recognized" && codexOutsideDefinition(raw, shape)) {
    return { kind: "refused", reason: "a mcp_servers.flair definition may exist outside the recognized span" };
  }
  return shape;
}

/** Expose the recognized section text. */
export function codexFlairSectionText(raw: string): string | null {
  const shape = recognizeCodexFlairSection(raw);
  return shape.kind === "recognized" ? shape.text : null;
}

/** The offsets of the recognized span — the same one the write path replaces. */
export function codexFlairSectionSpan(raw: string): { start: number; end: number } | null {
  const shape = recognizeCodexFlairSection(raw);
  return shape.kind === "recognized" ? { start: shape.start, end: shape.end } : null;
}

/** Pin-only repairs retain their existing reader; init uses the recognizer. */
function codexPinSectionText(raw: string): string | null {
  const idx = raw.indexOf("[mcp_servers.flair]");
  if (idx === -1) return null;
  const after = raw.slice(idx);
  const nextHeader = after.slice("[mcp_servers.flair]".length).search(/\n\[(?!mcp_servers\.flair\.)/);
  return nextHeader === -1 ? after : after.slice(0, "[mcp_servers.flair]".length + nextHeader);
}

export function codexWiringPin(raw: string): string {
  const unknown = `${FLAIR_MCP_PACKAGE}@unknown`;
  const headers = [...raw.matchAll(CODEX_FLAIR_HEADER_RE)];
  if (headers.length !== 1 || headers[0]!.index !== raw.indexOf("[mcp_servers.flair]")) return unknown;
  const before = raw.slice(0, headers[0]!.index!);
  for (const quote of ['"', "'"]) {
    if (countText(before, quote.repeat(3)) % 2 === 1) return unknown;
  }
  // Read the pin section, including Flair's subtables.
  // Multiline strings in later, unrelated tables cannot change its pin.
  const section = codexPinSectionText(raw);
  if (section === null) return unknown;
  const args = codexArgs(section);
  // Only the captured args value may contain multiline string delimiters.
  // A fence elsewhere can hide a fake header/assignment from this scanner.
  if (!args || /"{3}|'{3}/.test(args.outside)) return unknown;
  return args.spec.value;
}
type CodexReplaceResult =
  | { ok: true; text: string }
  | { ok: false; reason: string };

export interface CodexRewriteTestHooks {
  /** TEST-ONLY: corrupt the candidate to exercise the boundary refusal. */
  beforeBoundaryCheck?: (text: string) => string;
  beforeShapeCheck?: (text: string) => string;
}

export function replaceCodexFlairBlock(raw: string, env: WireEnv, testHooks?: CodexRewriteTestHooks): CodexReplaceResult {
  const shape = recognizeCodexFlairSection(raw);
  if (shape.kind === "absent") {
    // The append lands after every byte of the file, so any delimiter text would precede the section.
    if (raw.includes('"""') || raw.includes("'''")) return { ok: false, reason: CODEX_APPEND_DELIMITER_REASON };
    return validateCodexCandidate(appendCodexFlairBlock(raw, env), env, testHooks);
  }
  if (shape.kind === "refused") return { ok: false, reason: shape.reason };
  const prefix = raw.slice(0, shape.start);
  const suffix = raw.slice(shape.end);
  const newBlock = tomlSnippet(env) + "\n";
  const candidate = prefix + newBlock + suffix;
  const text = testHooks?.beforeBoundaryCheck?.(candidate) ?? candidate;
  if (!codexReplacementPreservesBoundary(raw, text, shape.start, shape.end, newBlock.length)) {
    return { ok: false, reason: "the bytes around the [mcp_servers.flair] section changed" };
  }
  return validateCodexCandidate(text, env, testHooks);
}

function validateCodexCandidate(candidate: string, env: WireEnv, testHooks?: CodexRewriteTestHooks): CodexReplaceResult {
  const text = testHooks?.beforeShapeCheck?.(candidate) ?? candidate;
  const shape = recognizeCodexFlairSection(text);
  if (shape.kind !== "recognized" || shape.text !== tomlSnippet(env) + "\n" ||
      shape.agentId !== env.FLAIR_AGENT_ID || shape.url !== env.FLAIR_URL || shape.spec !== mcpServerSpec()) {
    return { ok: false, reason: "the replacement is not the intended Flair section" };
  }
  return { ok: true, text };
}

/** Check the replacement before the caller can write or back it up. */
export function codexReplacementPreservesBoundary(
  raw: string, text: string, start: number, end: number, replacementLength: number,
): boolean {
  return text.length === start + replacementLength + raw.length - end &&
    text.slice(0, start) === raw.slice(0, start) &&
    text.slice(start + replacementLength) === raw.slice(end);
}

/** Resolve the display form (~/...) of a config path against the live home. */
function displayPath(configPath: string): string {
  const home = resolveHome();
  return configPath.startsWith(home) ? "~" + configPath.slice(home.length) : configPath;
}

/** flair#1778 2c-i-d1: the STRUCTURED outcome of a JSON-client wire, so a
 *  caller that renders its own user-visible lines (init's Claude Code block)
 *  can share ONE writer without losing the created / refreshed / held /
 *  refused / already-present distinctions. `wireJsonMcp` is the thin wrapper
 *  that collapses it back to ok/message for the other JSON clients. */
export interface JsonWireResult {
  kind: "written" | "already" | "held" | "refused" | "manual";
  /** The config file existed before this run (drives the "(created)" suffix). */
  existed: boolean;
  /** The flair ENTRY was present in the config before this run. */
  entryPresent: boolean;
  /** A write that re-pinned an entry already carrying this env (vs a fresh wire). */
  refreshed: boolean;
  /** For held / refused: the guard's own line (the pin is named in it). */
  line: string | null;
  /** For manual: why the write did not happen (parse / lock / backup / IO). */
  reason: string | null;
}

/**
 * Merge the Flair MCP server into a JSON config file with an `mcpServers` map,
 * as ONE critical section: observe → decide on the IN-LOCK bytes → write.
 * Creates the file (and parent dir) if absent; preserves existing servers and
 * any other top-level keys.
 */
function wireJsonMcpCore(
  configPath: string,
  label: string,
  env: WireEnv,
  opts: { stdioType?: boolean } = {},
): JsonWireResult {
  const display = displayPath(configPath);
  const state = { existed: false, entryPresent: false, refreshed: false };
  let settled: JsonWireResult | null = null;
  // Parent creation stays OUTSIDE the primitive (it needs the resolved parent
  // to observe an absent destination). Everything from here — observe → decide
  // on the IN-LOCK bytes → write — is ONE critical section (flair#1778 2c-i-d1).
  try {
    mkdirSync(dirname(configPath), { recursive: true });
    const result = withConfigCriticalSection(
      configPath,
      (bytes) => {
        state.existed = bytes !== null;
        const read = parseSettingsBytes(bytes, configPath);
        if (read.parseError) {
          settled = { kind: "manual", existed: state.existed, entryPresent: false, refreshed: false, line: null, reason: jsonFailureReason(configPath, read.parseError) };
          return { hold: settled.reason! };
        }
        const config: any = read.parsed ?? {};
        config.mcpServers = config.mcpServers || {};
        const existing = config.mcpServers.flair;
        state.entryPresent = existing !== undefined && existing !== null;
        const currentSpec = mcpServerSpec();
        const existingArgs = existing?.args;
        const argsMatch = Array.isArray(existingArgs) && existingArgs.includes(currentSpec);
        const urlAgentMatch = existing && existing.env?.FLAIR_URL === env.FLAIR_URL && existing.env?.FLAIR_AGENT_ID === env.FLAIR_AGENT_ID;
        // flair#1135: the pin in `args` must match the current mcpServerSpec().
        // A matching pin stays a no-op (idempotent); only a stale pin triggers a re-write.
        if (urlAgentMatch && argsMatch) {
          settled = { kind: "already", existed: state.existed, entryPresent: state.entryPresent, refreshed: false, line: null, reason: null };
          return { noop: `${label}: already wired in ${display}` };
        }
        // flair#1778 slice 2c-i-a2: a mismatch above is NOT automatically a
        // re-write — never LOWER the existing pin, and never overwrite a
        // range/tag/unsupported spec (see pin-write-guard.ts for the matrix).
        // The guard runs on the IN-LOCK parse, inside the critical section.
        const decision = decidePinWrite({
          pkg: FLAIR_MCP_PACKAGE,
          entry: `${label} config ${display}`,
          existingText: existing == null ? null : (() => {
            const pin = classifyFlairEntryArgs(existing); return pin.ok ? pin.arg : `${FLAIR_MCP_PACKAGE}@unknown`;
          })(),
          runningVersion: flairCliVersion(),
        });
        if (decision.action !== "write") {
          settled = {
            kind: decision.action === "hold" ? "held" : "refused",
            existed: state.existed,
            entryPresent: state.entryPresent,
            refreshed: false,
            line: decision.line,
            reason: null,
          };
          return { hold: decision.line! };
        }
        state.refreshed = !!urlAgentMatch;
        config.mcpServers.flair = flairMcpEntry(env, opts);
        return { write: encodeConfig(config) };
      },
      { backup: (bytes) => backupBytesTo(configPath, bytes) },
    );
    if (result.status === "written") {
      return { kind: "written", existed: state.existed, entryPresent: true, refreshed: state.refreshed, line: null, reason: null };
    }
    const s = settled as JsonWireResult | null;
    if (s) return s;
    // held (observation change) or refused (lock / backup): the pre-migration
    // manual-wiring line, naming the reason.
    return { kind: "manual", existed: state.existed, entryPresent: state.entryPresent, refreshed: false, line: null, reason: result.message };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { kind: "manual", existed: state.existed, entryPresent: state.entryPresent, refreshed: false, line: null, reason };
  }
}

/** The pre-migration ok/message collapse of `wireJsonMcpCore`, unchanged for
 *  the Gemini / Cursor / Antigravity (and Claude Code array-fallback) callers. */
function wireJsonMcp(
  configPath: string,
  label: string,
  env: WireEnv,
  // The parenthetical appended to a successful wire/refresh message. Defaults to
  // the confident "restart <label> to pick it up". A client whose end-to-end
  // pickup Flair has NOT verified (Antigravity — flair#1209) passes an honest
  // note instead, so the message claims only what it did (wrote the config), not
  // that the client will read it.
  pickupNote?: string,
  opts: { stdioType?: boolean } = {},
): { ok: boolean; message: string } {
  const display = displayPath(configPath);
  const note = pickupNote ?? `restart ${label} to pick it up`;
  const r = wireJsonMcpCore(configPath, label, env, opts);
  switch (r.kind) {
    case "written":
      return { ok: true, message: `${label}: ${r.refreshed ? "refreshed pin in" : "wired"} ${display} (${note})` };
    case "already":
      return { ok: true, message: `${label}: already wired in ${display}` };
    case "held":
    case "refused":
      return { ok: true, message: r.line! };
    case "manual":
      return { ok: false, message: manualWireMessage(label, display, r.reason!, env) };
  }
}

function indent(s: string): string {
  return s.split("\n").map((l) => `     ${l}`).join("\n");
}

// ── Pin-only JSON MCP re-pin (flair#1834 A1) ────────────────────────────────
//
// `flair upgrade`'s refresh and `flair doctor --fix`'s targeted re-pin must
// change ONLY the `@tpsdev-ai/flair-mcp` element of an already-wired entry's
// `args`. The full wire functions (`wireJsonMcpCore` above) REBUILD the whole
// entry from a `WireEnv`, so using one for a refresh rewrote FLAIR_AGENT_ID,
// FLAIR_URL and every other key from a host-wide guess — flair#1834's defect
// (a 0.55.1 deploy rewrote every wired client's agent id to the first key in
// ~/.lair/keys). This writer never takes an identity: it locates the one
// package argument, guards it against lowering, replaces just that array
// element, and leaves every other byte of the parsed entry deep-equal.

/**
 * flair#1834 A1 round 2 (Kern): detect duplicate object keys by DECODED key
 * name, per object, on the path root → mcpServers → flair entry → env.
 *
 * A literal raw scan (`/"flair"\s*:/`) counts ZERO for a Unicode-escaped key
 * (`"\u0066lair"` decodes to `flair`). `JSON.parse` keeps the last duplicate,
 * so the writer would re-pin and silently DROP the shadowed entry's bytes,
 * evading the "duplicate → HOLD, bytes untouched" contract. A `JSON.parse`
 * reviver cannot see it either — the duplicates are already collapsed. So this
 * walks the raw text with an escape-aware tokenizer.
 *
 * Returns the path of the offending object (e.g. "mcpServers.flair") or null.
 */
function findDuplicateOnPath(raw: string): string | null {
  const IN_SCOPE = (path: string[]): boolean =>
    path.length === 0 ||
    (path.length === 1 && path[0] === "mcpServers") ||
    (path.length === 2 && path[0] === "mcpServers" && path[1] === "flair") ||
    (path.length === 3 && path[0] === "mcpServers" && path[1] === "flair" && path[2] === "env");
  let i = 0;
  const n = raw.length;
  let found: string | null = null;
  const ws = (): void => { while (i < n && /\s/.test(raw[i]!)) i++; };
  const readString = (): string => {
    const start = i;
    i++; // opening quote
    while (i < n) {
      const c = raw[i];
      if (c === "\\") { i += 2; continue; }
      if (c === '"') { i++; break; }
      i++;
    }
    const token = raw.slice(start, i);
    try { return JSON.parse(token); } catch { return token.slice(1, -1); }
  };
  const parseValue = (path: string[]): void => {
    ws();
    const c = raw[i];
    if (c === "{") return parseObject(path);
    if (c === "[") return parseArray(path);
    if (c === '"') { readString(); return; }
    while (i < n && !",}]".includes(raw[i]!) && !/\s/.test(raw[i]!)) i++;
  };
  const parseArray = (path: string[]): void => {
    i++; // [
    ws();
    if (raw[i] === "]") { i++; return; }
    for (;;) {
      parseValue(path);
      ws();
      if (raw[i] === ",") { i++; continue; }
      if (raw[i] === "]") { i++; break; }
      return; // malformed — let the parser report it
    }
  };
  const parseObject = (path: string[]): void => {
    i++; // {
    const seen = new Set<string>();
    let dup = false;
    ws();
    if (raw[i] === "}") { i++; return; }
    for (;;) {
      ws();
      if (raw[i] !== '"') return; // malformed
      const key = readString();
      ws();
      if (raw[i] !== ":") return;
      i++;
      if (seen.has(key)) dup = true; else seen.add(key);
      parseValue([...path, key]);
      ws();
      if (raw[i] === ",") { i++; continue; }
      if (raw[i] === "}") { i++; break; }
      return; // malformed
    }
    if (dup && IN_SCOPE(path) && found === null) found = path.length === 0 ? "(root)" : path.join(".");
  };
  parseValue([]);
  return found;
}

/** True when an `args` element names the Flair MCP package (bare or pinned). */
function argNamesFlairPackage(arg: string): boolean {
  return arg === FLAIR_MCP_PACKAGE || arg.startsWith(`${FLAIR_MCP_PACKAGE}@`);
}

/** True when an `args` element looks like some OTHER scoped npm package — a
 *  signal we cannot safely assume the entry is ours to touch (design item 4:
 *  "any other scoped package name → HOLD"). */
function argIsOtherScopedPackage(arg: string): boolean {
  return /^@[^/\s]+\/[A-Za-z0-9._-]+(?:@[^\s]*)?$/.test(arg) && !argNamesFlairPackage(arg);
}

type FlairArgClassification =
  | { ok: true; index: number; arg: string }
  | { ok: false; reason: string };

/** The shape policy (design item 4) for one already-present JSON flair entry:
 *  exactly one identifiable package argument in `args`, no sibling scoped
 *  package. Anything else is a HOLD with a reason. */
function classifyFlairEntryArgs(entry: unknown): FlairArgClassification {
  const args = (entry as { args?: unknown } | null)?.args;
  if (!Array.isArray(args)) {
    return { ok: false, reason: "the flair entry has no args array" };
  }
  const matches: number[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (typeof a !== "string") continue;
    if (argNamesFlairPackage(a)) {
      matches.push(i);
    } else if (argIsOtherScopedPackage(a)) {
      return { ok: false, reason: `the flair entry's args name another package (${a})` };
    }
  }
  if (matches.length === 0) {
    return { ok: false, reason: "the flair entry has no identifiable package argument" };
  }
  if (matches.length > 1) {
    return { ok: false, reason: "the flair entry names the package more than once" };
  }
  return { ok: true, index: matches[0]!, arg: args[matches[0]!] as string };
}

/** The never-lower hold reason for a MCP entry, phrased for the caller to
 *  prefix. Mirrors owned-pins.ts's `heldPinMessage` wording (the hook path
 *  keeps that one); kept here so this writer owns its own guard's reason. */
function heldMcpPinReason(pin: string, runningCli: string): string {
  if (comparePinVersions(pin, runningCli) === null) {
    return `keeping pinned ${pin} (the pin is not a version I can compare to running CLI ${runningCli} — a pin is never lowered)`;
  }
  return `keeping pinned ${pin} (running CLI ${runningCli} is older — a pin is never lowered)`;
}

export type JsonPinRepinKind = "repinned" | "noop" | "skip" | "hold" | "failed";

export interface JsonPinRepinResult {
  kind: JsonPinRepinKind;
  /** The exact args element before the write (null when none was identifiable). */
  oldPin: string | null;
  /** The spec the write pinned to (the running CLI's), when known. */
  newPin: string | null;
  /** True when the entry carried no FLAIR_AGENT_ID at all (it was still re-pinned). */
  noIdentity: boolean;
  /** For hold/failed: the reason line (no label prefix). */
  line: string | null;
}

/**
 * The SHARED pin-only decision (flair#1834 A2): one classifier feeds both the
 * writer and doctor's dry-run, so the dry-run can never claim a re-pin the real
 * run would HOLD or skip. `write` is present iff `kind === "repinned"`.
 */
export interface PinOnlyDecision {
  result: JsonPinRepinResult;
  write?: Uint8Array;
}

/**
 * Decide the pin-only re-pin for an already-wired JSON MCP entry, from the raw
 * file text. Pure (no I/O); the writer calls it on the IN-LOCK bytes, and
 * doctor's dry-run calls it on the file it reads — the SAME classification.
 */
export function decideJsonPinOnly(raw: string, label: string, configPath: string): PinOnlyDecision {
  const display = displayPath(configPath);
  const hold = (line: string): PinOnlyDecision => ({ result: { kind: "hold", oldPin: null, newPin: null, noIdentity: false, line } });
  const failed = (line: string): PinOnlyDecision => ({ result: { kind: "failed", oldPin: null, newPin: null, noIdentity: false, line } });
  const skip = (line: string): PinOnlyDecision => ({ result: { kind: "skip", oldPin: null, newPin: null, noIdentity: false, line } });
  // 1. Raw duplicate scan BEFORE parse, by DECODED key name (design item 5;
  //    round 2 — an escaped duplicate must not evade the HOLD). Scoped to
  //    root → mcpServers → flair → env.
  const dupAt = findDuplicateOnPath(raw);
  if (dupAt !== null) {
    return hold(`the config carries a duplicate key at ${dupAt} — refusing to rewrite it`);
  }
  const read = parseSettingsBytes(Buffer.from(raw, "utf-8"), configPath);
  if (read.parseError) return failed(jsonFailureReason(configPath, read.parseError));
  const config: any = read.parsed ?? {};
  const entry = config?.mcpServers?.flair;
  if (entry === undefined || entry === null) return skip(`${label}: not wired in ${display} — skip`);
  if (typeof entry !== "object" || Array.isArray(entry)) return hold("the flair entry is not an object — refusing to rewrite it");
  const classified = classifyFlairEntryArgs(entry);
  if ("reason" in classified) return hold(classified.reason);
  const { index, arg } = classified;
  const wouldWrite = flairCliVersion();
  const pinStr = wiringPinString(decodeWiringSpec(arg, FLAIR_MCP_PACKAGE));
  // 2. The never-lower / unknown-pin guard.
  if (pinWriteWouldLowerOrIsUnknown(pinStr, wouldWrite)) {
    return { result: { kind: "hold", oldPin: arg, newPin: mcpServerSpec(), noIdentity: false, line: heldMcpPinReason(pinStr as string, wouldWrite) } };
  }
  const newArg = mcpServerSpec();
  if (arg === newArg) return { result: { kind: "noop", oldPin: arg, newPin: newArg, noIdentity: false, line: `${label}: already pinned to ${newArg}` } };
  // 3. Mutate ONLY the one array element; everything else is deep-equal.
  const noIdentity = !(typeof entry.env?.FLAIR_AGENT_ID === "string" && entry.env.FLAIR_AGENT_ID);
  config.mcpServers.flair.args[index] = newArg;
  return { result: { kind: "repinned", oldPin: arg, newPin: newArg, noIdentity, line: null }, write: encodeConfig(config) };
}

/** How many times `needle` occurs in `text` (non-overlapping). */
function countText(text: string, needle: string): number {
  let n = 0;
  let from = 0;
  for (;;) {
    const i = text.indexOf(needle, from);
    if (i === -1) break;
    n++;
    from = i + needle.length;
  }
  return n;
}

/**
 * Standalone `<pkg>` tokens (bare OR pinned) in `text`. A scoped sibling like
 * `@tpsdev-ai/flair-mcp-extra` does NOT count (the char before the match is part
 * of a longer name), matching `wiring-spec`'s token-start rule.
 */
function countFlairPackageTokens(text: string): number {
  const pkg = FLAIR_MCP_PACKAGE;
  let n = 0;
  let from = 0;
  for (;;) {
    const i = text.indexOf(pkg, from);
    if (i === -1) break;
    from = i + pkg.length;
    const before = i === 0 ? "" : text[i - 1]!;
    if (before !== "" && /[A-Za-z0-9_./-]/.test(before)) continue;
    n++;
  }
  return n;
}

const CODEX_FLAIR_HEADER_RE = /^\[mcp_servers\.flair\]\s*$/gm;
/** Capture the actual package string, decoded independently of TOML quoting. */
function codexArgs(section: string) {
  const bodyStart = section.indexOf("\n") + 1;
  const body = section.slice(bodyStart).split(/^[ \t]*\[/m)[0]!;
  const assignments = [...body.matchAll(/^[ \t]*(?:args|"args"|'args')[ \t]*=[ \t]*/gm)];
  if (assignments.length !== 1) return null;
  const assignment = assignments[0]!;
  const valueStart = bodyStart + assignment.index! + assignment[0].length;
  const parsed = readTomlStringArray(section, valueStart);
  if (!parsed) return null;
  const outside = section.slice(0, valueStart) + section.slice(parsed.end);
  // An array opening on its own line can look like a table boundary to the
  // initial locator. Count keys again with that whole value removed.
  const outsideBody = outside.slice(bodyStart).split(/^[ \t]*\[/m)[0]!;
  if ([...outsideBody.matchAll(/^[ \t]*(?:args|"args"|'args')[ \t]*=/gm)].length !== 1) return null;
  // Only recognize a direct npx invocation. Resolve its package operand
  // after known boolean flags and an optional end-of-options marker; unknown
  // options may consume a value, so hold rather than guess their arity.
  const commands = [...outsideBody.matchAll(/^[ \t]*(?:command|"command"|'command')[ \t]*=[ \t]*(.*)$/gm)];
  if (commands.length !== 1 || !/^(?:"npx"|'npx')[ \t]*(?:#.*)?\r?$/.test(commands[0]![1]!)) return null;
  let packageIndex = 0;
  while (["-y", "--yes"].includes(parsed.values[packageIndex]?.value ?? "")) packageIndex++;
  if (parsed.values[packageIndex]?.value === "--") packageIndex++;
  const packages = parsed.values.filter((arg) => argNamesFlairPackage(arg.value));
  if (packages.length !== 1 || packages[0] !== parsed.values[packageIndex]) return null;
  // An escape can decode into a token terminator. Never let the generic pin
  // decoder approve only the version-looking prefix of that argument.
  const spec = packages[0]!;
  if (decodeWiringSpec(spec.value, FLAIR_MCP_PACKAGE)?.raw !== spec.value) return null;
  return {
    spec,
    outside,
  };
}
/**
 * A top-level header that CONTINUES the `[mcp_servers.flair]` section: the
 * exact header itself or one of its dotted subtables (`[mcp_servers.flair.env]`,
 * `[mcp_servers.flair.env.x]`), optionally followed by a comment. A SIBLING
 * table — `[mcp_servers.flair2]`, `[mcp_servers.flair-x]` — is NOT part of the
 * section. Matching a sibling (as a bare `^\[mcp_servers\.flair` prefix does)
 * let the args line of the sibling be read as this section's, so a re-pin could
 * replace the WRONG span and report a Flair re-pin (flair#1834 A2 round 3).
 */
const CODEX_FLAIR_SECTION_HEADER_RE = /^\[mcp_servers\.flair(?:\.[^\]]+)?\]\s*(?:#.*)?$/;

/** Read an identity for the pin-only guard; init uses the shape recognizer. */
function activeCodexIdentity(section: string): string | null {
  const read = readCodexSectionEnvValue(section, "FLAIR_AGENT_ID");
  return read.state === "value" ? read.value : null;
}

/** Literal patterns keep the identity scanner off the
 *  non-literal-regexp SAST surface. */
const CODEX_SECTION_ENV_KEY_RE = {
  FLAIR_AGENT_ID: /^[ \t]*FLAIR_AGENT_ID[ \t]*=[ \t]*(.*)$/,
} as const;

/** An env value, no assignment, or an unreadable shape. */
type CodexEnvRead =
  | { state: "absent" }
  | { state: "unreadable" }
  | { state: "value"; value: string };

function parseCodexTomlValue(rhs: string): CodexEnvRead {
  if (rhs === "" || rhs.startsWith("#")) return { state: "absent" };
  if (rhs.startsWith('"') || rhs.startsWith("'")) {
    const quote = rhs[0]!;
    const end = rhs.indexOf(quote, 1);
    // An unterminated string is unreadable, not a value.
    if (end === -1) return { state: "unreadable" };
    if (!/^[ \t]*(?:#.*)?$/.test(rhs.slice(end + 1))) return { state: "unreadable" };
    const value = rhs.slice(1, end);
    // A basic string with an escape is not decoded here: reading it as the
    // raw source would compare a different value than Codex sees.
    if (quote === '"' && value.includes("\\")) return { state: "unreadable" };
    return value === "" ? { state: "absent" } : { state: "value", value };
  }
  const value = rhs.split(/[\s#]/, 1)[0]!;
  return value === "" ? { state: "absent" } : { state: "value", value };
}

/** One table of a `[mcp_servers.flair...]` section: its header (null for the
 *  preamble) and the lines under it. */
interface CodexSectionPart {
  header: string | null;
  lines: string[];
}

/** Split the section text at its table headers, so a scan can be confined to
 *  the table that actually carries env bindings (`[mcp_servers.flair]` or
 *  `[mcp_servers.flair.env]`) instead of every subtable (flair#3050 round 3). */
function splitCodexSectionParts(section: string): CodexSectionPart[] {
  const parts: CodexSectionPart[] = [];
  let current: CodexSectionPart = { header: null, lines: [] };
  for (const line of section.split("\n")) {
    const m = line.match(/^[ \t]*\[(.*)\][ \t]*(?:#.*)?$/);
    if (m && isTomlTableHeaderLine(line)) {
      parts.push(current);
      current = { header: m[1]!.trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  parts.push(current);
  return parts;
}

/** Repeated matched assignments make the pin-only identity unreadable. */
function readCodexTableEnvValue(
  lines: string[],
  key: keyof typeof CODEX_SECTION_ENV_KEY_RE,
): CodexEnvRead {
  let found: string | null = null;
  let unreadable = false;
  let assignments = 0;
  for (const raw of lines) {
    const m = raw.match(CODEX_SECTION_ENV_KEY_RE[key]);
    if (!m) continue;
    if (++assignments > 1) return { state: "unreadable" };
    const read = parseCodexTomlValue(m[1]!.trim());
    if (read.state === "absent") continue;
    if (read.state === "unreadable") { unreadable = true; continue; }
    if (found !== null) return { state: "unreadable" };
    found = read.value;
  }
  if (unreadable) return { state: "unreadable" };
  return found === null ? { state: "absent" } : { state: "value", value: found };
}

function parseCodexInlineEnvTable(body: string): Map<string, string> | null {
  const out = new Map<string, string>();
  let i = 0;
  const n = body.length;
  const skipSpace = (): void => { while (i < n && (body[i] === " " || body[i] === "\t")) i++; };
  for (;;) {
    skipSpace();
    if (i >= n) break;
    let key: string;
    if (body[i] === '"' || body[i] === "'") {
      const quote = body[i]!;
      const end = body.indexOf(quote, i + 1);
      if (end === -1) return null;
      key = body.slice(i + 1, end);
      if (quote === '"' && key.includes("\\")) return null;
      i = end + 1;
    } else {
      const start = i;
      while (i < n && /[A-Za-z0-9_-]/.test(body[i]!)) i++;
      if (i === start) return null;
      key = body.slice(start, i);
    }
    skipSpace();
    if (body[i] !== "=") return null;
    i++;
    skipSpace();
    const quote = body[i];
    if (quote !== '"' && quote !== "'") return null;
    const end = body.indexOf(quote, i + 1);
    if (end === -1) return null;
    const value = parseCodexTomlValue(body.slice(i, end + 1));
    // An empty string is a value here; readCodexInlineEnvValue reads an empty value as absent.
    if (value.state === "unreadable" || out.has(key)) return null;
    out.set(key, value.state === "value" ? value.value : "");
    i = end + 1;
    skipSpace();
    if (i >= n) break;
    if (body[i] !== ",") return null;
    i++;
  }
  return out;
}

/** An inline `env = { … }` binding in the main `[mcp_servers.flair]` table. */
interface CodexInlineEnvRead {
  present: boolean;
  read: CodexEnvRead;
}

function readCodexInlineEnvValue(
  lines: string[],
  key: keyof typeof CODEX_SECTION_ENV_KEY_RE,
): CodexInlineEnvRead {
  const assignments = lines.filter((line) => /^[ \t]*env[ \t]*=/.test(line));
  if (assignments.length === 0) return { present: false, read: { state: "absent" } };
  if (assignments.length > 1) return { present: true, read: { state: "unreadable" } };
  const m = assignments[0]!.match(/^[ \t]*env[ \t]*=[ \t]*\{(.*)\}[ \t]*(?:#.*)?$/);
  if (!m) return { present: true, read: { state: "unreadable" } };
  const table = parseCodexInlineEnvTable(m[1]!);
  if (!table) return { present: true, read: { state: "unreadable" } };
  const value = table.get(key);
  return { present: true, read: value === undefined || value === "" ? { state: "absent" } : { state: "value", value } };
}

/** Read an env-table or inline-env key for the pin-only identity guard.
 *  A sibling subtable is not the env table; duplicate sources are unreadable. */
function readCodexSectionEnvValue(
  section: string,
  key: keyof typeof CODEX_SECTION_ENV_KEY_RE,
): CodexEnvRead {
  const parts = splitCodexSectionParts(section);
  const mainTables = parts.filter((part) => part.header === "mcp_servers.flair");
  const envTables = parts.filter((part) => part.header === "mcp_servers.flair.env");
  if (mainTables.length !== 1 || envTables.length > 1) return { state: "unreadable" };
  const inline = readCodexInlineEnvValue(mainTables[0]!.lines, key);
  const table = envTables.length === 0
    ? { state: "absent" as const }
    : readCodexTableEnvValue(envTables[0]!.lines, key);
  if (inline.present && envTables.length > 0) return { state: "unreadable" }; // env defined twice
  if (inline.present) return inline.read;
  return table;
}

/** Compare identity and URL on the recognized span. */
function codexFlairSectionEnvMatches(raw: string, env: WireEnv): boolean {
  const shape = recognizeCodexFlairSection(raw);
  return (
    shape.kind === "recognized" &&
    shape.agentId === env.FLAIR_AGENT_ID &&
    shape.url === env.FLAIR_URL
  );
}

/** The refusal reason for triple-quote delimiter text before the Flair header (a raw-text rule:
 *  the text may sit in a comment or a string). */
export const CODEX_PRE_HEADER_DELIMITER_REASON = "multiline-string delimiters precede [mcp_servers.flair]";
/** The refusal reason when no section exists and the file holds triple-quote delimiter text: the
 *  append would place Flair's section after it. */
export const CODEX_APPEND_DELIMITER_REASON =
  "multiline-string delimiters appear in the file, and Flair would append [mcp_servers.flair] after them";
/** The refusal reason for a file whose bytes do not round-trip as UTF-8. */
export const CODEX_LOSSY_BYTES_REASON = "the file is not lossless UTF-8";

/**
 * The config-content conditions Flair needs before it writes Codex's config: necessary, not sufficient, because
 * the line scan refuses TOML it cannot read even when they hold. A refusal names the
 * reason it found, then lists all of them, because one file can fail several and fixing only the
 * named one may not be enough (for example, removing a malformed section leaves delimiter text the
 * append then meets). They are about the file's content only: the pin guard and the write itself
 * are separate checks that can still stop wiring.
 */
export const CODEX_WIRING_CONDITIONS =
  "Flair edits Codex's config only when its content meets all of these conditions: " +
  "(1) the file is UTF-8 whose bytes round-trip; " +
  "(2) nothing but Flair's exact [mcp_servers.flair] section, or nothing at all, defines mcp_servers.flair: " +
  "no [mcp_servers] table (put its entries in [mcp_servers.<name>] tables), no dotted or inline mcp_servers key, " +
  "no quoted or spaced mcp_servers.flair header, no extra [mcp_servers.flair.<name>] table; " +
  "(3) no triple-quote delimiter text (\"\"\" or \'\'\'), even in a comment, comes before [mcp_servers.flair], " +
  "and with no section none appears anywhere, because Flair appends the section at the end of the file; " +
  "(4) an existing [mcp_servers.flair] section is exactly the shape Flair writes: edit it, or remove it and " +
  "its [mcp_servers.flair.*] tables so Flair appends a fresh one. " +
  "Fix any that do not hold and re-run flair init; if Flair still cannot read the file as safe, configure Codex by hand. " +
  "These cover the file's content only: the pin guard (for example, an existing pin newer than this " +
  "flair) and a failed write can still stop wiring.";

/** The refusal message: the reason found, then the config-content conditions a re-run needs. */
export function codexForeignShapeMessage(display: string, reason: string): string {
  return `Codex: refusing to rewrite ${display} (${reason}). ${CODEX_WIRING_CONDITIONS}`;
}

/**
 * Decide the pin-only re-pin for an already-wired Codex `[mcp_servers.flair]`
 * TOML section, from the raw file text. Changes ONLY the `@tpsdev-ai/flair-mcp`
 * string span inside the `args` element; every other byte of
 * config.toml — env tables, other args, other servers, comments, quoting and
 * line endings — is identical. Fail-closed HOLDs (bytes untouched) when the
 * table or package argument is ambiguous (flair#1834 A2 design item 3).
 */
export function decideCodexPinOnly(raw: string, label: string): PinOnlyDecision {
  const display = "~/.codex/config.toml";
  const hold = (line: string): PinOnlyDecision => ({ result: { kind: "hold", oldPin: null, newPin: null, noIdentity: false, line } });
  // 1. Exactly one header (the locator is otherwise fence-blind).
  const headers = [...raw.matchAll(CODEX_FLAIR_HEADER_RE)];
  if (headers.length === 0) return { result: { kind: "skip", oldPin: null, newPin: null, noIdentity: false, line: `${label}: not wired in ${display} — skip` } };
  if (headers.length > 1) return hold("more than one [mcp_servers.flair] header — refusing to rewrite it");
  const headerIdx = headers[0]!.index!;
  // 2. No unmatched multiline-string fence before the header (a fake header
  //    inside another server's `"""` / `'''` string).
  if (countText(raw.slice(0, headerIdx), '"""') % 2 === 1) return hold('an unmatched """ fence precedes [mcp_servers.flair] — refusing to rewrite it');
  if (countText(raw.slice(0, headerIdx), "'''") % 2 === 1) return hold("an unmatched ''' fence precedes [mcp_servers.flair] — refusing to rewrite it");
  // 3. Locate the section: its end is a clean top-level header line (a flair
  //    sub-table is part of the section). An array-of-tables boundary, an
  //    array header inside the section, or a comment that looks like a header
  //    is a HOLD (not a clean boundary).
  const headerLineEnd = raw.indexOf("\n", headerIdx);
  const bodyStart = headerLineEnd === -1 ? raw.length : headerLineEnd + 1;
  const lines = raw.slice(bodyStart).split("\n");
  let consumed = 0;
  let sectionEnd = raw.length;
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!;
    if (/^\[/.test(line)) {
      if (CODEX_FLAIR_SECTION_HEADER_RE.test(line)) { consumed += line.length + 1; continue; }
      if (/^\[\[/.test(line)) return hold("the section ends at an array-of-tables header ([[...]]) — refusing to rewrite it");
      sectionEnd = bodyStart + consumed;
      break;
    }
    if (/^[ \t]*\[\[/.test(line)) return hold("the section contains an array-of-tables header ([[...]]) — refusing to rewrite it");
    if (/^[ \t]*#.*\[/.test(line)) return hold("the section contains a comment that looks like a header — refusing to rewrite it");
    consumed += line.length + 1;
  }
  const section = raw.slice(headerIdx, sectionEnd);
  const args = codexArgs(section);
  // 3b. No multiline-string fence outside the parsed args value between the
  //     header and section end (flair#1834 A2 round 4). A string that opens AND
  //     closes inside the section can carry a line that looks like a flair
  //     sub-table header and an `args` line; the scan above accepts that fake
  //     sub-table as part of the section and the args match then rewrites the
  //     STRING's content — a wrong-span write. The editor never interprets a
  //     line that could be inside an unrelated multiline string, so those
  //     fences HOLD with the bytes untouched (the reason names the fence).
  const outside = args?.outside ?? section;
  if (countText(outside, '"""') > 0) return hold('a """ multiline string appears in [mcp_servers.flair] — refusing to rewrite it');
  if (countText(outside, "'''") > 0) return hold("a ''' multiline string appears in [mcp_servers.flair] — refusing to rewrite it");
  // 4. Exactly one package token, and it is the args element.
  const tokens = args ? countFlairPackageTokens(outside) + 1 : countFlairPackageTokens(section);
  if (tokens === 0) return hold("no identifiable package argument in [mcp_servers.flair]");
  if (tokens > 1) return hold("the package appears more than once in [mcp_servers.flair] — refusing to rewrite it");
  if (!args) return hold("the [mcp_servers.flair] args has no unambiguous package string");
  const spec = args.spec.value;
  if (!(spec === FLAIR_MCP_PACKAGE || spec.startsWith(`${FLAIR_MCP_PACKAGE}@`))) {
    return hold("the package string in [mcp_servers.flair] is not on the args line — refusing to rewrite it");
  }
  // 5. Guard (never lower / unknown) — the SAME guard the JSON path uses.
  const wouldWrite = flairCliVersion();
  const pinStr = wiringPinString(decodeWiringSpec(spec, FLAIR_MCP_PACKAGE));
  if (pinWriteWouldLowerOrIsUnknown(pinStr, wouldWrite)) {
    return { result: { kind: "hold", oldPin: spec, newPin: mcpServerSpec(), noIdentity: false, line: heldMcpPinReason(pinStr as string, wouldWrite) } };
  }
  const newSpec = mcpServerSpec();
  if (spec === newSpec) return { result: { kind: "noop", oldPin: spec, newPin: newSpec, noIdentity: false, line: `${label}: already pinned to ${newSpec}` } };
  // 6. Replace ONLY the quoted spec span on the args line.
  const specStart = headerIdx + args.spec.start;
  const specEnd = headerIdx + args.spec.end;
  const replacement = args.spec.quote + newSpec + args.spec.quote;
  const newRaw = raw.slice(0, specStart) + replacement + raw.slice(specEnd);
  const noIdentity = activeCodexIdentity(section) === null;
  return { result: { kind: "repinned", oldPin: spec, newPin: newSpec, noIdentity, line: null }, write: encodeText(newRaw) };
}

/**
 * Re-pin an ALREADY-WIRED JSON MCP entry to the running CLI's spec, changing
 * ONLY the one `@tpsdev-ai/flair-mcp` element of `args`. Preserves every other
 * field, every sibling server and every other top-level key; never takes an
 * identity, so it cannot rewrite FLAIR_AGENT_ID/FLAIR_URL. Never wires a
 * missing entry. Fail-closed: a duplicated flair key or FLAIR_AGENT_ID, an
 * unreadable/ambiguous shape, or a pin the never-lower guard cannot prove safe
 * is a HOLD with the bytes untouched.
 */
export function repinJsonMcpPin(
  configPath: string,
  label: string,
  testHooks?: ConfigSectionOptions["testHooks"],
): JsonPinRepinResult {
  return repinPinOnly(configPath, label, (raw, l) => decideJsonPinOnly(raw, l, configPath), testHooks);
}

/**
 * Re-pin an ALREADY-WIRED Codex `[mcp_servers.flair]` TOML section to the
 * running CLI's spec, changing ONLY the `@tpsdev-ai/flair-mcp` span inside the
 * single-line `args` element (flair#1834 A2). Reuses A1's in-lock helper and
 * structured hold seam; never wires a missing section.
 */
export function repinCodexPin(
  configPath: string,
  label: string,
  testHooks?: ConfigSectionOptions["testHooks"],
): JsonPinRepinResult {
  return repinPinOnly(configPath, label, (raw, l) => decideCodexPinOnly(raw, l), testHooks);
}

/** The shared in-lock wrapper: observe in-lock bytes → classify → write-or-not. */
function repinPinOnly(
  configPath: string,
  label: string,
  decide: (raw: string, label: string) => PinOnlyDecision,
  testHooks?: ConfigSectionOptions["testHooks"],
): JsonPinRepinResult {
  const empty = (kind: JsonPinRepinKind, line: string | null = null): JsonPinRepinResult =>
    ({ kind, oldPin: null, newPin: null, noIdentity: false, line });
  let settled: JsonPinRepinResult | null = null;
  try {
    const result = withConfigCriticalSection(
      configPath,
      (bytes) => {
        const raw = bytes === null ? "" : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf-8");
        const dec = decide(raw, label);
        settled = dec.result;
        if (dec.write) return { write: dec.write };
        return dec.result.kind === "skip" ? { noop: dec.result.line! } : { hold: dec.result.line ?? "refusing to rewrite this entry" };
      },
      { backup: (bytes) => backupBytesTo(configPath, bytes), testHooks },
    );
    if (result.status === "written") {
      return (settled as JsonPinRepinResult | null) ?? { kind: "repinned", oldPin: null, newPin: mcpServerSpec(), noIdentity: false, line: null };
    }
    const s = settled as JsonPinRepinResult | null;
    // A decided re-pin is truthful ONLY once the write COMMITS. Here nothing was
    // written, so a stored "repinned" means atomicReplace refused AFTER the
    // decision — a failed write, which must be a FAILURE (skip, ok false, loud),
    // never a success. Hold/skip verdicts stand; an absent result (a lock /
    // backup / IO refusal, or an observation change) is a failure too.
    if (s && s.kind !== "repinned") return s;
    return empty("failed", result.message);
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return empty("failed", reason);
  }
}

/** The pre-migration pi manual-wiring line (kept byte-identical). */
function escapePathNewlines(value: string): string {
  return value.replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

function piManualMessage(display: string, reason: string, envHint: string): string {
  const safeDisplay = escapePathNewlines(display);
  const safeReason = escapePathNewlines(reason);
  return (
    `pi: manual wiring needed (could not update ${safeDisplay}: ${safeReason}).\n` +
    `   Add this to ${safeDisplay} (${envHint}):\n${indent(piJsonSnippet())}`
  );
}

/** Decode the primitive's IN-LOCK bytes as UTF-8 TEXT (flair#1778 2c-i-d2):
 *  Codex's config.toml is not JSON, so it is read as text — never parsed with
 *  parseSettingsBytes. `null` (an absent destination) decodes to "". */
function decodeText(bytes: Uint8Array | null): string {
  return bytes === null ? "" : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf-8");
}

// ---- Per-client config paths (cross-platform, Linux included) --------------------

/** Cursor: ~/.cursor/mcp.json on every OS. */
function cursorConfigPath(): string {
  return join(resolveHome(), ".cursor", "mcp.json");
}

/** Gemini CLI: ~/.gemini/settings.json on every OS. */
function geminiConfigPath(): string {
  return join(resolveHome(), ".gemini", "settings.json");
}

/** Codex CLI: ~/.codex/config.toml on every OS. */
function codexConfigPath(): string {
  return join(resolveHome(), ".codex", "config.toml");
}

// ---- pi (native extension — NOT an MCP client) ------------------------------------
//
// pi has no MCP client support (packages/pi-flair/README "Design Decision"), so
// Flair ships @tpsdev-ai/pi-flair as a NATIVE pi extension. Wiring pi therefore
// means editing pi's OWN settings, not writing an mcpServers block (flair#1342):
//
//   ~/.pi/agent/settings.json          (user scope; pi's getSettingsPath() —
//                                       agent dir overridable via the
//                                       PI_CODING_AGENT_DIR env var, honored here)
//   <project>/.pi/settings.json        (project scope)
//
// Two settings keys matter, and confusing them is the flair#1346 field failure:
//
//   "packages"    — package SOURCES (`npm:`, `git:`, local paths, or
//                   { source, ...filters } objects). pi parses these through
//                   parseSource() and AUTO-INSTALLS a missing/mismatched npm
//                   package at resource collection (package-manager.js
//                   resolvePackageSources), honoring an exact `@<version>` pin.
//                   This is where npm:@tpsdev-ai/pi-flair belongs.
//   "extensions"  — local FILE PATHS only. An `npm:` spec here is treated as a
//                   path, fails existsSync, and is dropped WITHOUT ERROR — the
//                   user believes they are wired and pi registers zero tools.
//                   (Verified against pi 0.84.2's package-manager.js: the
//                   extensions override list feeds resolvePathFromBase/
//                   collectFilesFromPaths, never parseSource.)
//
// pi-flair reads FLAIR_AGENT_ID / FLAIR_URL / FLAIR_KEY_PATH from the process
// environment of the pi that loads it — pi settings carry NO per-package env
// block, so wiring here cannot pin an agent identity the way the MCP clients'
// env blocks do. Wire messages say so instead of pretending.

/** The npm package pi loads as its Flair extension. */
export const PI_FLAIR_PACKAGE = "@tpsdev-ai/pi-flair";

/**
 * pi-flair's own DEFAULT_FLAIR_URL (packages/pi-flair/src/index.ts). Duplicated
 * as a value rather than imported — the CLI does not depend on the pi-flair
 * workspace package — by the same convention as doctor-client's
 * FLAIR_CLIENT_DEFAULT_URL; a unit test (pi-client.test.ts) asserts this
 * literal matches pi-flair's source so the two cannot drift silently.
 */
export const PI_FLAIR_DEFAULT_URL = "http://127.0.0.1:19926";

/**
 * The `packages` entry a wired pi gets. PINNED for the same reason as
 * mcpServerSpec (flair#907): pi re-resolves an unpinned npm source to latest
 * when (re)installing, and pi-flair ships in version lockstep with the CLI.
 * Falls back to the bare spec when the CLI cannot read its own version — the
 * same condition and caller-owed warning as mcpServerSpec.
 */
export function piFlairSpec(version: string = flairCliVersion()): string {
  return isResolvedVersion(version)
    ? `npm:${PI_FLAIR_PACKAGE}@${version}`
    : `npm:${PI_FLAIR_PACKAGE}`;
}

/** pi's agent config dir: $PI_CODING_AGENT_DIR, else ~/.pi/agent (pi config.js). */
function piAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  if (envDir) return normalizePiPath(envDir, resolveHome());
  return join(resolveHome(), ".pi", "agent");
}

/** pi user-scope settings: <agent dir>/settings.json. */
export function piSettingsPath(): string {
  return join(piAgentDir(), "settings.json");
}

/** A pi `packages` array entry is a source string or `{ source, ...filters }`. */
export function piPackageEntrySource(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && typeof (entry as { source?: unknown }).source === "string") {
    return (entry as { source: string }).source;
  }
  return null;
}

/** Pi trims the npm spec after the literal `npm:` prefix. */
export function isPiFlairNpmSource(source: string): boolean {
  if (typeof source !== "string") return false;
  if (!source.startsWith("npm:")) return false;
  const spec = source.slice("npm:".length).trim();
  const prefix = `${PI_FLAIR_PACKAGE}@`;
  return spec === PI_FLAIR_PACKAGE || (spec.startsWith(prefix) && spec.length > prefix.length && !/\s/.test(spec));
}

/**
 * The version text of a pinned pi-flair npm source, or null when bare.
 *
 * flair#1778 slice 2c-i-a1: read the spec through the ONE wiring decoder. A
 * concrete version returns as before; a range/tag/unsupported/malformed spec is
 * PRESENT-but-not-comparable (its raw token) instead of being dropped as null;
 * a bare `npm:<pkg>` stays null.
 */
export function extractPiFlairPin(source: string): string | null {
  if (!isPiFlairNpmSource(source)) return null;
  return wiringPinString(decodeWiringSpec(source, PI_FLAIR_PACKAGE));
}

/**
 * Matches non-npm:/git: extension strings containing pi-flair for reporting
 * and existing file-path wiring detection. Unwire uses isFlairOwnedPiEntry.
 */
export function isPiFlairExtensionPath(entry: string): boolean {
  if (typeof entry !== "string" || entry.startsWith("npm:") || entry.startsWith("git:")) return false;
  return entry.includes("pi-flair");
}

const PI_FLAIR_PACKAGE_SEGMENTS = ["node_modules", "@tpsdev-ai", "pi-flair"];

function isPiLocalSource(source: string): boolean {
  const trimmed = source.trim();
  // Preserve these prefixes even when pi's Git parser falls back to local.
  return !["npm:", "git:", "github:", "http:", "https:", "ssh:"].some(prefix => trimmed.startsWith(prefix));
}

// Windows split-home rules mirror pi's source; not exercised by a test.
function piLocalHome(): string {
  return process.env.HOME || homedir();
}

/** Match package segments in pi-local sources. */
export function isInsidePiFlairPackage(entry: string, homeDir = piLocalHome(), baseDir = piAgentDir()): boolean {
  if (typeof entry !== "string" || !isPiLocalSource(entry)) return false;
  let resolved: string;
  try {
    resolved = resolvePiExtensionPath(entry, homeDir, baseDir);
  } catch {
    return false;
  }
  const segments = resolved.split(sep);
  for (let i = 0; i + PI_FLAIR_PACKAGE_SEGMENTS.length < segments.length; i++) {
    if (PI_FLAIR_PACKAGE_SEGMENTS.every((segment, offset) => segments[i + offset] === segment)) return true;
  }
  return false;
}

/** Shared pi ownership rule: npm source or resolved package-path segments. */
export function isFlairOwnedPiEntry(entry: unknown, homeDir = piLocalHome(), baseDir = piAgentDir()): boolean {
  if (typeof entry !== "string") return false;
  if (entry.startsWith("npm:")) return isPiFlairNpmSource(entry);
  return isInsidePiFlairPackage(entry, homeDir, baseDir);
}

/** What one pi settings file says about pi-flair. Pure — callers do the fs. */
export interface PiSettingsScan {
  /** File content parsed as a JSON object (false: missing/malformed/non-object). */
  parsed: boolean;
  /** The pi-flair source found under `packages`, verbatim. */
  packagesSpec?: string;
  /** Version from a pinned packages entry; null when bare or absent. */
  pinnedVersion: string | null;
  /** pi-flair FILE-PATH entries under `extensions` (the pre-0.49 workaround). */
  extensionFilePaths: string[];
  /** pi-flair `npm:` specs under `extensions` — pi silently ignores these
   *  (flair#1346, the known field failure); doctor calls them out by name. */
  misconfiguredNpmUnderExtensions: string[];
}

export function scanPiSettings(raw: string | null): PiSettingsScan {
  const empty: PiSettingsScan = { parsed: false, pinnedVersion: null, extensionFilePaths: [], misconfiguredNpmUnderExtensions: [] };
  if (!raw || !raw.trim()) return empty;
  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) return empty;
  const cfg = config as { packages?: unknown; extensions?: unknown };

  let packagesSpec: string | undefined;
  let pinnedVersion: string | null = null;
  if (Array.isArray(cfg.packages)) {
    for (const entry of cfg.packages) {
      const source = piPackageEntrySource(entry);
      if (source && isPiFlairNpmSource(source)) {
        packagesSpec = source;
        pinnedVersion = extractPiFlairPin(source);
        break;
      }
    }
  }

  const extensionFilePaths: string[] = [];
  const misconfiguredNpmUnderExtensions: string[] = [];
  if (Array.isArray(cfg.extensions)) {
    for (const entry of cfg.extensions) {
      if (typeof entry !== "string") continue;
      if (isPiFlairNpmSource(entry)) misconfiguredNpmUnderExtensions.push(entry);
      else if (isPiFlairExtensionPath(entry)) extensionFilePaths.push(entry);
    }
  }

  return { parsed: true, packagesSpec, pinnedVersion, extensionFilePaths, misconfiguredNpmUnderExtensions };
}

function normalizePiPath(input: string, homeDir: string): string {
  let path = input;
  if (process.platform === "win32" && path.startsWith("/") && !path.startsWith("//") && !path.includes("\\")) {
    const match = path.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (match) path = `${match[1].toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}`;
  }
  if (path === "~") return homeDir;
  if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) return join(homeDir, path.slice(2));
  return path.startsWith("file://") ? fileURLToPath(path) : path;
}

/** Resolve local entries against pi's settings scope base. */
export function resolvePiExtensionPath(entry: string, homeDir: string, baseDir: string): string {
  return resolve(normalizePiPath(baseDir, homedir()), normalizePiPath(entry.trim(), homeDir));
}

/** Pretty-printed minimal settings snippet for copy-paste fallbacks. */
function piJsonSnippet(): string {
  return JSON.stringify({ packages: [piFlairSpec()] }, null, 2);
}

/**
 * Wire pi by editing ~/.pi/agent/settings.json `packages` (flair#1342) — the
 * same merge/idempotence/preservation contract as wireJsonMcp: sibling keys
 * and entries survive byte-identical, a current entry is a no-op, a stale pin
 * is refreshed, and ok:true means the file was actually written (or already
 * correct). Two pi-specific rules on top:
 *
 *   • an `npm:` pi-flair spec under `extensions` is MOVED to `packages` — that
 *     misplacement is silently ignored by pi (flair#1346), so leaving it while
 *     adding a packages entry would preserve a decoy;
 *   • an existing FILE-PATH `extensions` entry that resolves to a real file is
 *     honored as already-wired (the documented pre-0.49 workaround) — the user
 *     may deliberately be running a local build, so it is reported, not
 *     rewritten.
 *
 * `env` is used for the launch-environment hint only: pi settings have no
 * per-package env block, so FLAIR_AGENT_ID/FLAIR_URL must be exported by
 * whatever shell launches pi — the message says so rather than implying the
 * wiring carried them.
 */
function _wirePi(env: WireEnv): { ok: boolean; message: string } {
  // pi's settings.json `packages` entry (the @tpsdev-ai/pi-flair native
  // extension — pi has no MCP client support). flair#1778 2c-i-d3: ONE critical
  // section — observe → decide on the IN-LOCK bytes (parseSettingsBytes) →
  // decidePinWrite for the pi-flair pin inside decide → write via temp + fsync +
  // atomic rename, with a 0600 `.bak` of the in-lock bytes. The pure helpers are
  // unchanged, so the bytes written are exactly today's.
  const path = piSettingsPath();
  const home = piLocalHome();
  const display = displayUnderHome(path);
  const spec = piFlairSpec();
  const envHint = `pi settings carry no env — export FLAIR_AGENT_ID=${env.FLAIR_AGENT_ID} in the shell that launches pi`;
  try {
    // Parent creation stays OUTSIDE the primitive (it needs the resolved parent
    // to observe an absent destination).
    mkdirSync(dirname(path), { recursive: true });
    let settled: { ok: boolean; message: string } | null = null;
    let success: string | null = null;
    const result = withConfigCriticalSection(
      path,
      (bytes) => {
        const read = parseSettingsBytes(bytes, path);
        if (read.parseError) {
          settled = { ok: false, message: piManualMessage(display, jsonFailureReason(path, read.parseError), envHint) };
          return { hold: settled.message };
        }
        const config: any = read.parsed ?? {};
        if (!config || typeof config !== "object" || Array.isArray(config)) {
          settled = { ok: false, message: piManualMessage(display, "settings.json is not a JSON object", envHint) };
          return { hold: settled.message };
        }
        if (config.packages !== undefined && !Array.isArray(config.packages)) {
          settled = { ok: false, message: piManualMessage(display, `"packages" exists but is not an array — not rewriting it`, envHint) };
          return { hold: settled.message };
        }
        if (config.extensions !== undefined && !Array.isArray(config.extensions)) {
          settled = { ok: false, message: piManualMessage(display, `"extensions" exists but is not an array — not rewriting it`, envHint) };
          return { hold: settled.message };
        }

        // The #1346 trap: npm: pi-flair specs under `extensions`. pi treats an
        // `npm:` entry there as a PATH, fails existsSync, and drops it silently —
        // so a wired pi must MOVE it to `packages`. Collect WITHOUT mutating: the
        // move rewrites the pin on record, so it goes through the same guard as
        // every other write, and a hold/refuse leaves BOTH arrays exactly as read.
        let keptExtensions: unknown[] | null = null;
        const movedSources: string[] = [];
        if (Array.isArray(config.extensions)) {
          const kept: unknown[] = config.extensions.filter(
            (e: unknown) => !(typeof e === "string" && isPiFlairNpmSource(e)),
          );
          keptExtensions = kept;
          if (kept.length !== config.extensions.length) {
            for (const e of config.extensions) {
              if (typeof e === "string" && isPiFlairNpmSource(e)) movedSources.push(e);
            }
          }
        }
        const movedFromExtensions = movedSources.length > 0;

        let entryIndex = -1;
        let entrySource: string | null = null;
        if (Array.isArray(config.packages)) {
          for (let i = 0; i < config.packages.length; i++) {
            const source = piPackageEntrySource(config.packages[i]);
            if (source && isPiFlairNpmSource(source)) {
              entryIndex = i;
              entrySource = source;
              break;
            }
          }
        }

        if (!movedFromExtensions && entrySource === spec) {
          settled = { ok: true, message: `pi: already wired in ${display} (${spec})` };
          return { noop: settled.message };
        }

        if (!movedFromExtensions && entryIndex === -1) {
          const scan = scanPiSettings(JSON.stringify(config));
          const workingPath = scan.extensionFilePaths.find((p) =>
            existsSync(resolvePiExtensionPath(p, home, piAgentDir())),
          );
          if (workingPath) {
            settled = {
              ok: true,
              message:
                `pi: already wired via a file-path extension in ${display} (${workingPath}) — ` +
                `the pre-0.49 workaround; the canonical form is a "packages" entry: ${spec}`,
            };
            return { noop: settled.message };
          }
        }

        // The ONE guard, on EVERY write this function makes (the packages
        // refresh, the #1346 MOVE, the create-when-absent push) — on the IN-LOCK
        // parse. A packages entry governs; else the misplaced extensions sources
        // (the highest comparable governs, any non-comparable holds); else ABSENT
        // (null → an unreadable version REFUSES rather than creating unpinned).
        const pinTexts: Array<{ text: string | null; entry: string }> = [];
        if (entrySource !== null) pinTexts.push({ text: entrySource, entry: `pi packages entry in ${display}` });
        for (const text of movedSources) {
          pinTexts.push({ text, entry: `pi "extensions" entry in ${display}` });
        }
        if (pinTexts.length === 0) pinTexts.push({ text: null, entry: `pi packages entry in ${display}` });
        let held: PinWriteDecision | null = null;
        for (const { text, entry } of pinTexts) {
          const decision = decidePinWrite({
            pkg: PI_FLAIR_PACKAGE,
            entry,
            existingText: text,
            runningVersion: flairCliVersion(),
          });
          if (decision.action !== "write" && (held === null || decision.action === "refuse")) {
            held = decision;
          }
        }
        if (held) {
          settled = { ok: true, message: held.line! };
          return { hold: held.line! };
        }

        if (keptExtensions !== null) config.extensions = keptExtensions;
        config.packages = Array.isArray(config.packages) ? config.packages : [];
        let action: string;
        if (entryIndex >= 0) {
          const entry = config.packages[entryIndex];
          if (typeof entry === "string") config.packages[entryIndex] = spec;
          else entry.source = spec; // object entry: refresh source, keep filters
          action = movedFromExtensions
            ? `moved ${PI_FLAIR_PACKAGE} out of "extensions" and refreshed the "packages" pin in`
            : "refreshed pin in";
        } else if (movedFromExtensions) {
          config.packages.push(spec);
          action = `moved ${PI_FLAIR_PACKAGE} from "extensions" to "packages" in`;
        } else {
          config.packages.push(spec);
          action = "wired";
        }

        const trapNote = movedFromExtensions
          ? ` — pi silently ignores npm: specs under "extensions" (flair#1346)`
          : "";
        success = `pi: ${action} ${display} (${spec} — pi installs the package on next launch; ${envHint})${trapNote}`;
        return { write: encodeConfig(config) };
      },
      { backup: (bytes) => backupBytesTo(path, bytes) },
    );
    if (result.status === "written") return { ok: true, message: success! };
    const s = settled as { ok: boolean; message: string } | null;
    if (s) return s;
    return { ok: false, message: piManualMessage(display, result.message, envHint) };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, message: piManualMessage(display, reason, envHint) };
  }
}

/**
 * Antigravity CLI (`agy`) + Antigravity 2.0 IDE + SDK: they share ONE central
 * MCP config at ~/.gemini/config/mcp_config.json on every OS (flair#1209).
 *
 * This is a SIBLING of, and distinct from, Gemini CLI's ~/.gemini/settings.json
 * (geminiConfigPath above) — both tools live under ~/.gemini but read different
 * files, so wiring one never touches the other. Same standard `mcpServers`
 * stdio schema (command/args/env) the JSON clients above use.
 *
 * Path per Antigravity's own docs (antigravity.google/docs/mcp) and a Google
 * Developer Advocate write-up (atamel.dev "Where does Antigravity look for MCP
 * Servers?"). NOTE: the end-to-end wiring has NOT been verified against a real
 * `agy` install — see the PR body.
 */
function antigravityConfigPath(): string {
  return join(resolveHome(), ".gemini", "config", "mcp_config.json");
}

/**
 * Single dispatcher for "where does this client's config live" — used by
 * `flair doctor`'s client-integration checks (flair#588) to read the config
 * without duplicating the per-client path logic that already lives here,
 * and by detectClients() as the config-path presence signal (flair#1417).
 * Every current ClientId has a path; a future id must extend this switch
 * or stay binary-only via a `detect` override — do not invent a path.
 */
export function clientConfigPath(id: ClientId): string {
  switch (id) {
    case "claude-code":
      return join(resolveHome(), ".claude.json");
    case "codex":
      return codexConfigPath();
    case "gemini":
      return geminiConfigPath();
    case "cursor":
      return cursorConfigPath();
    case "antigravity":
      return antigravityConfigPath();
    case "pi":
      // NOT an MCP config: pi's own settings.json, where the pi-flair
      // native-extension wiring lives (flair#1342). readClientMcpBlock over
      // this file correctly reports "no MCP block" — pi never has one.
      return piSettingsPath();
  }
}

/**
 * The snapshot `withConfigCriticalSection` writes before it mutates a client
 * config (settings-bytes `backupBytesTo`): a sibling `<config>.bak`. */
export function clientConfigBackupPath(id: ClientId): string {
  return hookBackupPath(clientConfigPath(id));
}

/**
 * What a client-config snapshot says about Flair wiring. `unknown` means the
 * scan could not decide (flair#2886).
 */
export type ClientConfigFlairScan =
  | { status: "present" }
  | { status: "absent" }
  | { status: "unknown"; reason: string };

/**
 * Answer "does this client config carry a Flair entry?" for callers reading a
 * copy of the config rather than the live file (purge's `.bak` sweep,
 * flair#2886). `present` and `absent` use the identification that client's
 * `unwire()` acts on. `path` names the file in an `unknown` reason; malformed
 * JSON uses fixed text plus that path, never the parser's message.
 */
export function clientConfigHasFlairEntry(
  id: ClientId,
  bytes: Uint8Array,
  path: string,
): ClientConfigFlairScan {
  if (id === "codex") {
    // config.toml is TEXT; its unwire tests the raw string, not JSON, so a
    // malformed TOML file is still scanned for the header line.
    return codexConfigHasFlairSection(decodeText(bytes))
      ? { status: "present" }
      : { status: "absent" };
  }
  const read = parseSettingsBytes(bytes, path);
  if (read.parseError) return { status: "unknown", reason: `malformed JSON: ${path}` };
  const config: any = read.parsed;
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { status: "unknown", reason: `not a JSON object: ${path}` };
  }
  if (id === "pi") {
    // The same home and agent-dir context `_unwirePi` uses for both fields.
    const scan = piConfigFlairEntryScan(config, piLocalHome(), dirname(piSettingsPath()));
    if (scan.status === "unrecognized") {
      return {
        status: "unknown",
        reason: `an entry mentions pi-flair without being Flair's own: ${path}`,
      };
    }
    return { status: scan.status };
  }
  return mcpConfigHasFlairEntry(config) ? { status: "present" } : { status: "absent" };
}

// ---- Internal wiring functions --------------------------------------------------
//
// Claude Code wiring lives in src/commands/init.ts (it writes ~/.claude.json, the
// one client the CLI safely edits, cross-platform), and DELEGATES to the same
// JSON writer here (flair#1778 2c-i-d1). _wireClaudeCode is the array-form entry
// (used by doctor --fix and the owned-pin refresh); it writes the same bytes.

function _wireClaudeCode(env: WireEnv): { ok: boolean; message: string } {
  // Point at the correct cross-platform path (~/.claude.json — same on
  // macOS/Linux/Win). Never emit macOS-only paths here. `type: "stdio"` is
  // KEPT (init has always written it); the shared entry builder owns it.
  return wireJsonMcp(join(resolveHome(), ".claude.json"), "Claude Code", env, undefined, { stdioType: true });
}

/** flair#1778 2c-i-d1: the STRUCTURED Claude Code wire `flair init` renders its
 *  own lines from — ONE writer for ~/.claude.json shared with `wireClaudeCode`,
 *  so init and doctor/upgrade cannot drift on its bytes. */
export function wireClaudeCodeJson(env: WireEnv): JsonWireResult {
  return wireJsonMcpCore(join(resolveHome(), ".claude.json"), "Claude Code", env, { stdioType: true });
}

/** The Claude Code MCP entry (with the stdio type), built by the ONE shared
 *  entry builder — for init's copy-paste snippet fallback. */
export function claudeCodeMcpEntry(env: WireEnv) {
  return flairMcpEntry(env, { stdioType: true });
}

/**
 * A requested value Flair does not write into the Codex section: an empty agent id or URL, or any value
 * holding a quote, a backslash or a control character. Refused before the file is read, by name, so the
 * refusal is about the value and not about the file's content.
 */
export function codexEnvValueRefusal(env: WireEnv, display: string): string | null {
  for (const [name, value] of [["FLAIR_AGENT_ID", env.FLAIR_AGENT_ID], ["FLAIR_URL", env.FLAIR_URL]] as const) {
    if (value === "") {
      return `Codex: refusing to write ${display}: the ${name} value is empty; Flair writes only a non-empty ${name}.`;
    }
  }
  for (const [name, value] of [["FLAIR_AGENT_ID", env.FLAIR_AGENT_ID], ["FLAIR_URL", env.FLAIR_URL], ["FLAIR_CLIENT", env.FLAIR_CLIENT]] as const) {
    if (value !== undefined && /["\\\x00-\x1f\x7f]/.test(value)) {
      return `Codex: refusing to write ${display}: the ${name} value contains a quote, backslash or control character, ` +
        `which Flair does not write into Codex's config; use a value without them.`;
    }
  }
  return null;
}

function _wireCodex(env: WireEnv, testHooks?: CodexRewriteTestHooks): { ok: boolean; message: string } {
  // One critical section keeps the shape decision and replacement on the
  // same in-lock bytes; defer backup until a write is accepted.
  const path = codexConfigPath();
  const display = "~/.codex/config.toml";
  const valueRefusal = codexEnvValueRefusal(env, display);
  if (valueRefusal) return { ok: false, message: valueRefusal };
  // Parent creation stays OUTSIDE the primitive (it needs the resolved parent
  // to observe an absent destination).
  try {
    mkdirSync(dirname(path), { recursive: true });
    let settled: { ok: boolean; message: string } | null = null;
    let success: string | null = null;
    const result = withConfigCriticalSection(
      path,
      (bytes) => {
        const raw = decodeText(bytes);
        if (bytes !== null && !Buffer.from(bytes).equals(Buffer.from(raw, "utf8"))) {
          settled = { ok: false, message: codexForeignShapeMessage(display, CODEX_LOSSY_BYTES_REASON) };
          return { hold: settled.message };
        }
        const shape = recognizeCodexFlairSection(raw);
        if (shape.kind === "refused") {
          settled = { ok: false, message: codexForeignShapeMessage(display, shape.reason) };
          return { hold: settled.message };
        }
        const hasSection = shape.kind === "recognized";
        // The pin guard reads the decoded spec; text after it would be replaced unread.
        if (hasSection && decodeWiringSpec(shape.spec, FLAIR_MCP_PACKAGE)?.raw !== shape.spec) {
          settled = { ok: false, message: codexForeignShapeMessage(display, "the args package argument has text after its pin") };
          return { hold: settled.message };
        }
        // The pin guard decides before a no-op, replacement or append.
        const decision = decidePinWrite({
          pkg: FLAIR_MCP_PACKAGE,
          entry: `Codex config ${display}`,
          existingText: hasSection ? shape.spec : null,
          runningVersion: flairCliVersion(),
        });
        if (decision.action !== "write") {
          settled = { ok: true, message: decision.line! };
          return { hold: decision.line! };
        }
        if (hasSection) {
          // A section with the current pin AND this call's agent id and URL is an
          // idempotent no-op (a FLAIR_CLIENT-only change is not compared; deferred);
          // otherwise (BEHIND or equal) replace it. flair#3050:
          // a current pin with a different agent id or URL still rewrites, or
          // `flair init --agent <next>` would leave Codex on the old agent.
          const pinCurrent = shape.spec === mcpServerSpec();
          if (pinCurrent && codexFlairSectionEnvMatches(raw, env)) {
            settled = { ok: true, message: `Codex: already wired in ${display}` };
            return { noop: settled.message };
          }
          // Same semantics as the JSON path: an env-only change was never a
          // pin refresh, so it reports "wired", not "refreshed pin".
          success = pinCurrent
            ? `Codex: wired ${display} (restart Codex to pick it up)`
            : `Codex: refreshed pin in ${display} (restart Codex to pick it up)`;
          const replaced = replaceCodexFlairBlock(raw, env, testHooks);
          if (replaced.ok === false) {
            settled = { ok: false, message: codexForeignShapeMessage(display, replaced.reason) };
            return { hold: settled.message };
          }
          return { write: encodeText(replaced.text) };
        }
        // Section absent (or file absent, where raw === "" IS the create
        // case): the decision above was consulted with an ABSENT entry, and a
        // `write` here is today's plain append.
        success = `Codex: wired ${display} (restart Codex to pick it up)`;
        const appended = replaceCodexFlairBlock(raw, env, testHooks);
        if (appended.ok === false) {
          settled = { ok: false, message: codexForeignShapeMessage(display, appended.reason) };
          return { hold: settled.message };
        }
        return { write: encodeText(appended.text) };
      },
      { backupOnWrite: (bytes) => backupBytesTo(path, bytes) },
    );
    if (result.status === "written") return { ok: true, message: success! };
    const s = settled as { ok: boolean; message: string } | null;
    if (s) return s;
    return {
      ok: false,
      message: `Codex: manual wiring needed (could not write ${display}: ${result.message}).\n` +
        `   Add this block to ${display}:\n${indent(tomlSnippet(env))}`,
    };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: `Codex: manual wiring needed (could not write ${display}: ${reason}).\n` +
        `   Add this block to ${display}:\n${indent(tomlSnippet(env))}`,
    };
  }
}

function _wireGemini(env: WireEnv): { ok: boolean; message: string } {
  return wireJsonMcp(geminiConfigPath(), "Gemini", env);
}

function _wireCursor(env: WireEnv): { ok: boolean; message: string } {
  return wireJsonMcp(cursorConfigPath(), "Cursor", env);
}

// Antigravity uses the same standard JSON `mcpServers` stdio schema as Gemini/
// Cursor (command/args/env), so wireJsonMcp merges into it byte-identically —
// only the config PATH differs (flair#1209).
//
// The success message deliberately does NOT claim "restart Antigravity to pick
// it up": Flair writes the config to the documented path, but has not verified
// end-to-end that a live `agy` reads it. So the message claims only the write,
// and asks the user to confirm pickup (flair#1209 review — honesty on an
// unverified integration).
function _wireAntigravity(env: WireEnv): { ok: boolean; message: string } {
  return wireJsonMcp(
    antigravityConfigPath(),
    "Antigravity",
    env,
    "wiring unverified against a real agy — restart Antigravity and confirm the flair tools appear",
  );
}

function displayUnderHome(configPath: string): string {
  const home = resolveHome();
  return configPath.startsWith(home) ? "~" + configPath.slice(home.length) : configPath;
}

/**
 * The MCP JSON shape that counts as a Flair entry. Shared by the unwire (the
 * decision it acts on) and by an outside reader of a config snapshot (purge's
 * client-backup sweep, flair#2886), so the two cannot answer differently.
 */
function mcpConfigHasFlairEntry(config: any): boolean {
  const servers = config.mcpServers;
  return !!servers && typeof servers === "object" && !Array.isArray(servers) && "flair" in servers;
}

/** What a pi settings object says about pi-flair (flair#2886). */
type PiFlairEntryScan =
  | { status: "present" }
  | { status: "absent" }
  | { status: "unrecognized" };

/**
 * Scan `packages` strings/object `source` strings and string `extensions`
 * entries with `isFlairOwnedPiEntry`, using `_unwirePi`'s home and agent-dir
 * context. If none is Flair-owned, a scanned string containing `pi-flair`
 * makes the result `unrecognized`. Entry values are not retained.
 */
function piConfigFlairEntryScan(config: any, homeDir: string, baseDir: string): PiFlairEntryScan {
  const packages = Array.isArray(config.packages) ? config.packages : [];
  let unrecognized = false;
  for (const source of packages.map(piPackageEntrySource)) {
    if (!source) continue;
    if (isFlairOwnedPiEntry(source, homeDir, baseDir)) return { status: "present" };
    if (source.includes("pi-flair")) unrecognized = true;
  }
  const extensions = Array.isArray(config.extensions) ? config.extensions : [];
  for (const entry of extensions) {
    if (typeof entry !== "string") continue;
    if (isFlairOwnedPiEntry(entry, homeDir, baseDir)) return { status: "present" };
    if (entry.includes("pi-flair")) unrecognized = true;
  }
  return unrecognized ? { status: "unrecognized" } : { status: "absent" };
}

/**
 * Remove `mcpServers.flair` from a JSON MCP config. Preserves sibling servers
 * and every other top-level key. A no-op when the file or the flair entry is
 * absent. Refuses to write when the file is not a JSON object.
 */
function unwireJsonMcp(configPath: string, label: string): UnwireResult {
  const display = displayUnderHome(configPath);
  if (!existsSync(configPath)) {
    return { ok: true, removed: false, message: `${label}: no config at ${display}` };
  }
  try {
    let outcome: UnwireResult | null = null;
    const result = withConfigCriticalSection(
      configPath,
      (bytes) => {
        const read = parseSettingsBytes(bytes, configPath);
        if (read.parseError) {
          outcome = { ok: false, removed: false, message: `${label}: could not unwire ${display}: ${jsonFailureReason(configPath, read.parseError)}` };
          return { hold: outcome.message };
        }
        const config: any = read.parsed;
        if (!config || typeof config !== "object" || Array.isArray(config)) {
          outcome = { ok: false, removed: false, message: `${label}: refusing to modify a non-object config at ${display}` };
          return { hold: outcome.message };
        }
        if (!mcpConfigHasFlairEntry(config)) {
          outcome = { ok: true, removed: false, message: `${label}: no Flair MCP entry in ${display}` };
          return { noop: outcome.message };
        }
        const servers = config.mcpServers;
        delete (servers as { flair?: unknown }).flair;
        if (Object.keys(servers).length === 0) {
          delete (config as { mcpServers?: unknown }).mcpServers;
        }
        return { write: encodeConfig(config) };
      },
      { backup: (bytes) => backupBytesTo(configPath, bytes) },
    );
    if (result.status === "written") {
      return { ok: true, removed: true, message: `${label}: unwired ${display}` };
    }
    const settled = outcome as UnwireResult | null;
    if (settled) return settled;
    return { ok: false, removed: false, message: `${label}: could not unwire ${display}: ${result.message}` };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, removed: false, message: `${label}: could not unwire ${display}: ${reason}` };
  }
}

function _unwireClaudeCode(): UnwireResult {
  return unwireJsonMcp(join(resolveHome(), ".claude.json"), "Claude Code");
}

function _unwireCodex(): UnwireResult {
  // flair#1778 2c-i-d2: ONE critical section — observe → decide on the IN-LOCK
  // text → write via temp + fsync + rename, with a 0600 `.bak` of the in-lock
  // bytes. The absent-file short-circuit stays OUTSIDE (no lock for a file that
  // does not exist), matching the JSON unwire.
  const path = codexConfigPath();
  const display = "~/.codex/config.toml";
  if (!existsSync(path)) {
    return { ok: true, removed: false, message: `Codex: no config at ${display}` };
  }
  try {
    let settled: UnwireResult | null = null;
    const result = withConfigCriticalSection(
      path,
      (bytes) => {
        if (bytes === null) {
          const s: UnwireResult = { ok: true, removed: false, message: `Codex: no config at ${display}` };
          settled = s;
          return { noop: s.message };
        }
        const raw = decodeText(bytes);
        if (!codexConfigHasFlairSection(raw)) {
          const s: UnwireResult = { ok: true, removed: false, message: `Codex: no Flair MCP entry in ${display}` };
          settled = s;
          return { noop: s.message };
        }
        return { write: encodeText(removeCodexFlairBlock(raw)) };
      },
      { backup: (bytes) => backupBytesTo(path, bytes) },
    );
    if (result.status === "written") return { ok: true, removed: true, message: `Codex: unwired ${display}` };
    const s = settled as UnwireResult | null;
    if (s) return s;
    return { ok: false, removed: false, message: `Codex: could not unwire ${display}: ${result.message}` };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, removed: false, message: `Codex: could not unwire ${display}: ${reason}` };
  }
}

function _unwireGemini(): UnwireResult {
  return unwireJsonMcp(geminiConfigPath(), "Gemini");
}

function _unwireCursor(): UnwireResult {
  return unwireJsonMcp(cursorConfigPath(), "Cursor");
}

function _unwireAntigravity(): UnwireResult {
  return unwireJsonMcp(antigravityConfigPath(), "Antigravity");
}

function _unwirePi(): UnwireResult {
  // flair#1778 2c-i-d3: ONE critical section — observe → decide on the IN-LOCK
  // bytes → write via temp + fsync + rename, with a 0600 `.bak`. The absent-file
  // short-circuit stays OUTSIDE (no lock for a file that does not exist).
  const path = piSettingsPath();
  const display = displayUnderHome(path);
  if (!existsSync(path)) {
    return { ok: true, removed: false, message: `pi: no config at ${display}` };
  }
  try {
    let settled: UnwireResult | null = null;
    let written: UnwireResult | null = null;
    // Successful unwire/no-op entries are identified by their position, not their value.
    const lookalikes: string[] = [];
    const removed: string[] = [];
    const described = (): string =>
      (removed.length ? `; removed ${removed.join(", ")}` : "") +
      (lookalikes.length ? `; left ${lookalikes.join(", ")} in place` : "");
    const result = withConfigCriticalSection(
      path,
      (bytes) => {
        if (bytes === null) {
          settled = { ok: true, removed: false, message: `pi: no config at ${display}` };
          return { noop: settled.message };
        }
        const read = parseSettingsBytes(bytes, path);
        if (read.parseError) {
          settled = { ok: false, removed: false, message: `pi: could not unwire ${display}: ${jsonFailureReason(path, read.parseError)}` };
          return { hold: settled.message };
        }
        const config: any = read.parsed;
        if (!config || typeof config !== "object" || Array.isArray(config)) {
          settled = { ok: false, removed: false, message: `pi: refusing to modify a non-object config at ${display}` };
          return { hold: settled.message };
        }
        let changed = false;
        if (Array.isArray(config.packages)) {
          const kept = config.packages.filter((entry: unknown, index: number) => {
            const source = piPackageEntrySource(entry);
            if (source && isFlairOwnedPiEntry(source, piLocalHome(), dirname(path))) {
              removed.push(`packages[${index}]`);
              return false;
            }
            if (source?.includes("pi-flair")) lookalikes.push(`packages[${index}]`);
            return true;
          });
          if (kept.length !== config.packages.length) {
            config.packages = kept;
            changed = true;
          }
        }
        if (Array.isArray(config.extensions)) {
          const kept = config.extensions.filter((entry: unknown, index: number) => {
            if (typeof entry !== "string") return true;
            if (isFlairOwnedPiEntry(entry, piLocalHome(), dirname(path))) {
              removed.push(`extensions[${index}]`);
              return false;
            }
            if (entry.includes("pi-flair")) lookalikes.push(`extensions[${index}]`);
            return true;
          });
          if (kept.length !== config.extensions.length) {
            config.extensions = kept;
            changed = true;
          }
        }
        if (!changed) {
          settled = { ok: true, removed: false, message: `pi: no Flair extension in ${display}${described()}` };
          return { noop: settled.message };
        }
        written = { ok: true, removed: true, message: `pi: unwired ${display}${described()}` };
        return { write: encodeConfig(config) };
      },
      { backup: (bytes) => backupBytesTo(path, bytes) },
    );
    if (result.status === "written") return written ?? { ok: true, removed: true, message: `pi: unwired ${display}` };
    const s = settled as UnwireResult | null;
    if (s) return s;
    return { ok: false, removed: false, message: `pi: could not unwire ${display}: ${result.message}` };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, removed: false, message: `pi: could not unwire ${display}: ${reason}` };
  }
}

// ---- Exported detection & wiring array ------------------------------------------

export const ALL_CLIENTS: Omit<Client, "detected">[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    bin: "claude",
    kind: "mcp",
    wire: _wireClaudeCode,
    unwire: _unwireClaudeCode,
  },
  {
    id: "codex",
    label: "Codex",
    bin: "codex",
    kind: "mcp",
    wire: _wireCodex,
    unwire: _unwireCodex,
  },
  {
    id: "gemini",
    label: "Gemini",
    bin: "gemini",
    kind: "mcp",
    wire: _wireGemini,
    unwire: _unwireGemini,
  },
  {
    id: "cursor",
    label: "Cursor",
    bin: "cursor",
    kind: "mcp",
    wire: _wireCursor,
    unwire: _unwireCursor,
  },
  {
    id: "antigravity",
    label: "Antigravity",
    // Google's Antigravity CLI — the executable is `agy` (flair#1209).
    bin: "agy",
    kind: "mcp",
    wire: _wireAntigravity,
    unwire: _unwireAntigravity,
  },
  {
    id: "pi",
    label: "pi",
    bin: "pi",
    // NOT an MCP client — pi loads @tpsdev-ai/pi-flair as a native extension
    // via its settings.json `packages` key (flair#1342). Consumers doing
    // MCP-shaped work must filter on `kind`.
    kind: "native-extension",
    // pi is also detected by its settings file: a configured pi whose binary
    // isn't on THIS shell's PATH (version manager, launchd context) is still
    // a pi whose wiring is worth checking/fixing. Pure fs check, both legs.
    detect: () => detectBin("pi") || existsSync(piSettingsPath()),
    wire: _wirePi,
    unwire: _unwirePi,
  },
];

// ---- End-of-run wiring summary (flair#906) --------------------------------

/** One client's outcome. `wired` means a config file was actually written. */
export interface WiringOutcome {
  client: string;
  message: string;
  wired: boolean;
}

/** A summary line, tagged with severity so the caller owns icon/colour. */
export interface SummaryLine {
  level: "heading" | "ok" | "error" | "warn" | "muted";
  text: string;
}

/**
 * The summary `flair init` prints LAST.
 *
 * Every fact here was already available mid-run — `wiringResults` has always
 * distinguished "wired ~/.claude.json" from "snippet printed (no
 * ~/.claude.json)". What was missing is a place where the difference is still
 * on screen once the command finishes: a not-wired client showed up only as a
 * snippet in the middle of a wall of output, *after* a success line, so
 * `--client all` read as having done all of it (flair#906). Pure so it can be
 * tested without running init.
 */
export function renderWiringSummary(
  results: WiringOutcome[],
  opts: {
    labels?: Map<string, string>;
    /** Clients `--client all` passed over because they aren't installed. */
    skippedUndetected?: string[];
    /** Command to suggest when nothing at all got wired. */
    rewireHint?: string;
    /** True when the written spec could not be pinned (flair#907). */
    unpinned?: boolean;
  } = {},
): SummaryLine[] {
  const label = (id: string) => opts.labels?.get(id) ?? id;
  const skipped = opts.skippedUndetected ?? [];
  const wired = results.filter(r => r.wired);
  const notWired = results.filter(r => !r.wired);

  if (results.length === 0 && skipped.length === 0) return [];

  const lines: SummaryLine[] = [{ level: "heading", text: "MCP clients" }];

  if (wired.length > 0) {
    lines.push({ level: "ok", text: `Wired: ${wired.map(r => label(r.client)).join(", ")}` });
  }
  // One line per NOT-wired client, naming the client and why — a count alone
  // ("1 client failed") sends the user back to scrollback to find which.
  for (const r of notWired) {
    lines.push({ level: "error", text: `NOT wired: ${label(r.client)} — ${r.message}` });
  }
  if (skipped.length > 0) {
    lines.push({ level: "muted", text: `Not installed, skipped: ${skipped.join(", ")}` });
  }
  if (wired.length === 0 && notWired.length === 0) {
    lines.push({
      level: "warn",
      text: opts.rewireHint
        ? `No MCP client was wired. Install a client, then re-run: ${opts.rewireHint}`
        : "No MCP client was wired.",
    });
  }
  if (notWired.length > 0) {
    lines.push({
      level: "warn",
      text: `${notWired.length} client(s) need manual wiring — see the config printed above, or docs/mcp-clients.md`,
    });
  }
  if (opts.unpinned) {
    lines.push({
      level: "warn",
      text: "MCP server wired UNPINNED (Flair could not read its own version) — see the warning above.",
    });
  }
  return lines;
}

/**
 * Detect every known client. One rule applied uniformly: `bin` on PATH OR
 * the client's known config path exists (flair#1417). A client added to
 * ALL_CLIENTS is detected by declaring its executable; clientConfigPath()
 * already names every current id, so the config-path fallback is not a
 * per-client branch to forget. A declared `detect` override remains the
 * exception (still a pure fs check — pi, flair#1342). Detection never
 * spawns a subprocess (flair#946).
 *
 * A future client with no config path helper stays binary-only until it
 * grows one here or a `detect` override — do not invent a path.
 */
export function detectClients(): Client[] {
  return ALL_CLIENTS.map((client) => ({
    ...client,
    detected: client.detect
      ? client.detect()
      : detectBin(client.bin) || existsSync(clientConfigPath(client.id)),
  }));
}

export function wireClaudeCode(
  env: WireEnv
): { ok: boolean; message: string } {
  return _wireClaudeCode(env);
}

export function wireCodex(
  env: WireEnv,
  testHooks?: CodexRewriteTestHooks,
): { ok: boolean; message: string } {
  return _wireCodex(env, testHooks);
}

export function wireGemini(
  env: WireEnv
): { ok: boolean; message: string } {
  return _wireGemini(env);
}

export function wireCursor(
  env: WireEnv
): { ok: boolean; message: string } {
  return _wireCursor(env);
}

export function wireAntigravity(
  env: WireEnv
): { ok: boolean; message: string } {
  return _wireAntigravity(env);
}

export function wirePi(
  env: WireEnv
): { ok: boolean; message: string } {
  return _wirePi(env);
}

export function unwireClaudeCode(): UnwireResult {
  return _unwireClaudeCode();
}

export function unwireCodex(): UnwireResult {
  return _unwireCodex();
}

export function unwireGemini(): UnwireResult {
  return _unwireGemini();
}

export function unwireCursor(): UnwireResult {
  return _unwireCursor();
}

export function unwireAntigravity(): UnwireResult {
  return _unwireAntigravity();
}

export function unwirePi(): UnwireResult {
  return _unwirePi();
}

/** Unwire every registry client. A missing or already-clean config is a no-op. */
export function unwireAllClients(): UnwireResult[] {
  return ALL_CLIENTS.map((client) => client.unwire());
}
