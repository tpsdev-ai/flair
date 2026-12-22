/**
 * Pi Extension for Flair Memory Access
 *
 * Adds Flair memory tools to pi sessions:
 *   - memory_search(query, limit?) — semantic search
 *   - memory_store(content, durability?, tags?) — save memories
 *   - bootstrap(maxTokens?) — cold-start context
 *
 * Configuration (environment variables read by getConfig):
 *   - FLAIR_AGENT_ID (required)
 *   - FLAIR_URL (default: http://127.0.0.1:19926)
 *   - FLAIR_KEY_PATH
 *   - FLAIR_MAX_RECALL_RESULTS (default: 5)
 *   - FLAIR_MAX_BOOTSTRAP_TOKENS (default: 4000)
 *   - FLAIR_AUTO_CAPTURE (default: false) — "true" attempts to store a qualifying assistant entry at turn end
 *   - FLAIR_AUTO_RECALL (default: false) — "true" auto-loads bootstrap on session start
 *
 * Usage:
 *   1. Install: pi install npm:@tpsdev-ai/pi-flair
 *      (writes "npm:@tpsdev-ai/pi-flair" into the "packages" settings key; pi
 *      discovers the extension via the "pi" manifest in package.json — #1346)
 *   2. Or configure manually in ~/.pi/agent/settings.json or .pi/settings.json:
 *      {
 *        "packages": ["npm:@tpsdev-ai/pi-flair"]
 *      }
 *   3. After installing the extension, configure its required identity in the
 *   environment that launches Pi:
 *      export FLAIR_AGENT_ID=my-agent
 *      export FLAIR_URL=http://127.0.0.1:19926
 *   4. Restart pi
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { FlairClient, FlairError, authorityFieldRefused, type FlairClientConfig, type BootstrapResult } from "@tpsdev-ai/flair-client";

// ─── Types ─────────────────────────────────────────────────────────────────────

interface PluginConfig extends FlairClientConfig {
  max_recall_results?: number;
  max_bootstrap_tokens?: number;
  auto_capture?: boolean;
  auto_recall?: boolean;
}

interface MemorySearchParams {
  query: string;
  limit?: number;
}

interface MemoryStoreParams {
  content: string;
  durability?: "permanent" | "persistent" | "standard" | "ephemeral";
}

interface BootstrapParams {
  maxTokens?: number;
}

// ─── Secret Filtering for Auto-Capture ───────────────────────────────────────

// Secret patterns to filter from auto-capture
const SECRET_PATTERNS = [
  /sk-[a-zA-Z0-9]+/u,                    // OpenAI keys
  /ghp_[a-zA-Z0-9_.-]+/u,                 // GitHub PATs (includes dots for JWT-like tokens)
  /pat_[a-zA-Z0-9_.-]+/u,                 // Generic PATs (includes dots for JWT-like tokens)
  /Bearer [a-zA-Z0-9_.-]+/u,              // Bearer tokens (includes dots for JWTs)
  /-----BEGIN PRIVATE KEY-----/u,         // Private keys
  /-----BEGIN RSA PRIVATE KEY-----/u,     // RSA keys
  /-----BEGIN EC PRIVATE KEY-----/u,      // EC keys
];

function containsSecrets(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

// ─── Config Resolution ───────────────────────────────────────────────────────

/**
 * Default Flair base URL when FLAIR_URL is unset.
 *
 * 19926 is Flair's stock local HTTP port — `flair init` on a new instance
 * serves REST there (DEFAULT_PORT in src/cli.ts), and the README documents
 * exactly this value. 9926 is the ORIGINAL default that only long-running
 * early installs still use. This constant shipped as 9926 for a while
 * (flair#1347), so a default install got connection_error on every memory
 * call; the code now matches the docs, not the other way around.
 */
export const DEFAULT_FLAIR_URL = "http://127.0.0.1:19926";

function getConfig(pi: ExtensionAPI): PluginConfig {
  // Try to load from settings
  // Note: pi doesn't expose settings.json directly in extension API
  // We rely on environment variables and defaults
  const flConfig: FlairClientConfig = {
    url: process.env.FLAIR_URL || DEFAULT_FLAIR_URL,
    agentId: process.env.FLAIR_AGENT_ID,
    keyPath: process.env.FLAIR_KEY_PATH,
  };
  
  return {
    ...flConfig,
    max_recall_results: parseInt(process.env.FLAIR_MAX_RECALL_RESULTS || "5", 10),
    max_bootstrap_tokens: parseInt(process.env.FLAIR_MAX_BOOTSTRAP_TOKENS || "4000", 10),
    auto_capture: process.env.FLAIR_AUTO_CAPTURE === "true",
    auto_recall: process.env.FLAIR_AUTO_RECALL === "true", // default false (user must explicitly opt-in)
  };
}

function createFlairClient(config: PluginConfig): FlairClient {
  if (!config.agentId) {
    throw new Error("FLAIR_AGENT_ID is required");
  }
  return new FlairClient({
    agentId: config.agentId,
    url: config.url || DEFAULT_FLAIR_URL,
    keyPath: config.keyPath,
  });
}

// ─── Error Classification ─────────────────────────────────────────────────────

/**
 * flair#1347 — a refused connection on one of the two common local ports
 * should name the OTHER one: 19926 is the stock `flair init` port, 9926 the
 * original default early installs still serve. The pre-fix error named only
 * the dead port, so "is it running?" read as "Flair is down" when Flair was
 * up one port over. Always name FLAIR_URL — it is the knob that fixes it.
 */
function connectionHint(flairUrl: string): string {
  const other = flairUrl.includes(":19926") ? "9926" : flairUrl.includes(":9926") ? "19926" : undefined;
  return other
    ? ` If your instance serves on :${other} instead, set FLAIR_URL (e.g. export FLAIR_URL=http://127.0.0.1:${other}).`
    : " Check FLAIR_URL — it should point at your Flair instance's HTTP port (stock local default: 19926).";
}

/**
 * Classify an error into a user-friendly message.
 * @param err - The error to classify
 * @param flairUrl - The Flair server URL for connection error messages
 */
export function classifyError(err: unknown, flairUrl: string): string {
  if (err instanceof FlairError) {
    const { status, body } = err;
    if (status === 400) return `validation_error: ${body}`;
    // flair#3397: a refusal from the server's authority guard names the field,
    // matching the stdio MCP classifier in @tpsdev-ai/flair-mcp.
    const refusedField = authorityFieldRefused(status, body);
    if (refusedField !== null) {
      return `field_refused: ${body}\nThe server refused a write involving the server-managed field '${refusedField}'.`;
    }
    if (status === 401 || status === 403) return `auth_error: ${body}`;
    if (status === 413) return `payload_too_large: ${body}`;
    if (status === 429) return "rate_limited — retry after a moment";
    if (status >= 500) return `server_error (retriable): ${body}`;
    return `http_error (${status}): ${body}`;
  }
  if (err instanceof Error) {
    if (err.name.includes("Abort") || err.name.includes("Timeout")) {
      return "timeout — the server took too long. Try shorter content or retry.";
    }
    if (err instanceof TypeError && err.message.includes("fetch")) {
      return `connection_error (retriable): could not reach Flair at ${flairUrl}. Is it running?${connectionHint(flairUrl)}`;
    }
    return `unexpected_error: ${err.message}`;
  }
  return `unexpected_error: ${String(err)}`;
}

function errorResult(err: unknown, flairUrl: string) {
  return { content: [{ type: "text" as const, text: classifyError(err, flairUrl) }], details: {}, isError: true };
}

// ─── Extension Entry Point ────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  const config = getConfig(pi);
  const flair = createFlairClient(config);

  // ─── Tools ───────────────────────────────────────────────────────────────────

  // memory_search tool
  pi.registerTool({
    name: "memory_search",
    label: "Search Flair Memories",
    description: "Search memories by meaning. Understands temporal queries like 'what happened today'.",
    promptSnippet: "Search Flair memories for relevant context.",
    promptGuidelines: [
      "Use memory_search when you need to recall past conversations, decisions, or lessons from this project.",
      "Use memory_search when the user asks about 'today', 'recently', or 'previously' in this session.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Search query — natural language, semantic matching" }),
      limit: Type.Optional(
        Type.Number({ description: "Max results (default 5)" }),
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      try {
        const query = params.query as string;
        const limit = (params.limit as number | undefined) ?? config.max_recall_results;
        const results = await flair.memory.search(query, { limit });
        if (results.length === 0) {
          return { content: [{ type: "text", text: "No relevant memories found." }], details: {} };
        }
        const text = results
          .map((r, i) => {
            const date = r.createdAt ? r.createdAt.slice(0, 10) : "";
            const idStr = r.id ? `id:${r.id}` : "";
            const meta = [date, r.type, idStr].filter(Boolean).join(", ");
            return `${i + 1}. ${r.content}${meta ? ` (${meta})` : ""}`;
          })
          .join("\n");
        return { content: [{ type: "text", text }], details: {} };
      } catch (err) {
        return errorResult(err, flair.url);
      }
    },
  });

  // memory_store tool
  pi.registerTool({
    name: "memory_store",
    label: "Store Memory in Flair",
    description: "Save information to persistent memory. Use for lessons, decisions, preferences, facts. Similarity never suppresses a write; when the server reports a match with a non-empty string id, the answer returns that id in similarTo.",
    promptSnippet: "Store memories for future recall.",
    promptGuidelines: [
      "Use memory_store to record important decisions, lessons learned, or preferences.",
      "Use memory_store before finishing a session to capture key insights.",
    ],
    parameters: Type.Object({
      content: Type.String({ description: "What to remember" }),
      durability: Type.Optional(
        Type.String({ 
          enum: ["permanent", "persistent", "standard", "ephemeral"] as const,
          description:
            "permanent — routine maintenance never reaps or age-archives it (an expired validTo archives an eligible row; an acquired expiresAt never reaps it); it never decays; bootstrap considers the bootstrapping agent's own permanent memories before recent rows, subject to scope, expiry/closure and the token budget.\n" +
            "persistent — routine maintenance never reaps or age-archives it (an expired validTo archives an eligible row; an acquired expiresAt never reaps it).\n" +
            "standard — routine maintenance archives it once its validTo passes or, as a session note, after 30 days.\n" +
            "ephemeral — routine maintenance reaps it once its TTL (24h by default) passes.\n" +
            "No tier adds a flush, fsync, backup or replica acknowledgement: an explicit delete (owner or admin) or a store failure can end any of them.",
        }),
      ),
      tags: Type.Optional(Type.Array(Type.String(), { description: "Array of tag strings" })),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      try {
        const content = params.content as string;
        const durability = (params.durability as "permanent" | "persistent" | "standard" | "ephemeral") || "standard";
        
        const result = await flair.memory.write(content, {
          type: "session" as const,
          durability: durability,
          tags: params.tags as string[] | undefined,
          dedup: true,
          dedupThreshold: 0.95,
        });

        // Dedup signal: the server's conservative gate NEVER suppresses a
        // write (memory-integrity fix, flair#526) — `result.deduplicated`
        // is a collision SIGNAL, not a "was this dropped" flag. The content
        // is always written; when flagged, `result.matchedId` names the
        // similar existing memory. (Historical note: this tool used to check
        // the now-removed `result.deduped` flag from a client-side gate that
        // DID suppress the write, and told the user "no new entry written" —
        // that was the #449/#526 silent-data-loss failure mode. Both the
        // suppression and the misleading text are gone.)
        const wasDeduplicated = (result as any).deduplicated === true;
        const matchedId = (result as any).matchedId as string | undefined;
        // flair#3475 — `details` says what happened for a successful answer:
        // the write is stored, and `similarTo` names the similar record only
        // when the server reported a match with a non-empty id.
        const similarTo =
          wasDeduplicated && typeof matchedId === "string" && matchedId.length > 0 ? matchedId : undefined;

        // flair#2537 — with a redaction count, the preview is only the result's
        // `content`, which the SDK takes from the write response's `stored`
        // (the post-redaction text that write committed) without a read after
        // the write (flair#2467). A result marked `contentWithheld`, or with no
        // `content` string, gets no preview text or size: the reply states the
        // count and that the stored text was not returned, and never shows the
        // input. With no count the preview is the input, as before.
        const redactedValues = typeof result.redactedValues === "number" && result.redactedValues > 0 ? result.redactedValues : 0;
        const stored: string | null = redactedValues > 0
          ? (result.contentWithheld !== true && typeof result.content === "string" ? result.content : null)
          : content;
        const tagStr = (params.tags as string[] | undefined)?.length ? (params.tags as string[]).join(", ") : "none";
        const lines = [
          `Memory stored (id: ${result.id})`,
          ...(stored === null
            ? [`Preview: none. The server redacted ${redactedValues} value(s) in this write; the stored text was not returned.`]
            : [`Preview: ${stored.length > 120 ? stored.slice(0, 120) + "..." : stored}`, `Size: ${stored.length} chars`]),
          `Tags: ${tagStr}`,
          `Durability: ${durability}`,
        ];
        if (redactedValues > 0) {
          lines.push(`Redacted ${redactedValues} credential-shaped value(s) before storing.`);
        }
        if (similarTo) {
          lines.push(`Note: similar to existing memory (id: ${similarTo}) — both are kept.`);
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            id: result.id,
            written: true,
            ...(redactedValues > 0 ? { redactedValues } : {}),
            ...(stored === null ? { contentWithheld: true } : {}),
            ...(similarTo ? { similarTo } : {}),
          },
        };
      } catch (err) {
        return errorResult(err, flair.url);
      }
    },
  });

  // bootstrap tool
  pi.registerTool({
    name: "bootstrap",
    label: "Bootstrap Flair Context",
    description: "Get session context: soul + memories + predicted context. Run at session start.",
    promptSnippet: "Load session context from Flair.",
    promptGuidelines: [
      "Call bootstrap at the start of a new session to load relevant past memories.",
      "Only call bootstrap once per session — it's expensive.",
    ],
    parameters: Type.Object({
      maxTokens: Type.Optional(
        Type.Number({ description: "Max tokens in output (default 4000)" }),
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      try {
        const maxTokens = (params.maxTokens as number | undefined) ?? config.max_bootstrap_tokens;
        const result = await flair.bootstrap({ maxTokens });
        if (!result.context) {
          return { content: [{ type: "text", text: "No context available." }], details: {} };
        }
        return { content: [{ type: "text", text: result.context }], details: {} };
      } catch (err) {
        return errorResult(err, flair.url);
      }
    },
  });

  // ─── Auto-Recall on Session Start ────────────────────────────────────────────

  if (config.auto_recall !== false) {
    pi.on("session_start", async (_event, ctx) => {
      // In auto_recall mode, inject bootstrap context via before_agent_start
      // This gives the LLM relevant memories at session start
      ctx.ui.notify("Flair: loading session context...", "info");
      
      try {
        const maxTokens = config.max_bootstrap_tokens ?? 4000;
        const result = await flair.bootstrap({ maxTokens });
        
        if (result.context) {
          // Inject a system message with the context
          pi.appendEntry("flair-bootstrap", {
            context: result.context,
            timestamp: Date.now(),
          });
          
          ctx.ui.notify("Flair: context loaded", "info");
        } else {
          ctx.ui.notify("Flair: no context available", "info");
        }
      } catch (err) {
        ctx.ui.notify(`Flair bootstrap failed: ${classifyError(err, flair.url)}`, "error");
      }
    });
  }

  // ─── Auto-Capture on Turn End (optional) ────────────────────────────────────

  if (config.auto_capture === true) {
    pi.on("turn_end", async (_event, ctx) => {
      // Extract key insights from the turn and store them
      // This is a simplified version — real implementation would parse the conversation
      const branch = ctx.sessionManager.getBranch();
      if (branch.length >= 2) {
        const lastEntry = branch[branch.length - 2];
        if (lastEntry.type === "message" && lastEntry.message.role === "assistant" && lastEntry.message.content) {
          // Convert to string for storage
          const content = JSON.stringify(lastEntry.message.content);
          
          // Filter out content containing secrets
          if (containsSecrets(content)) {
            console.warn("Auto-capture skipped: potential secrets detected");
            return;
          }
          
          if (content.length > 100) {
            try {
              await flair.memory.write(content.slice(0, 4000), {
                type: "session" as const,
                durability: "ephemeral" as const,
                dedup: false,
              });
            } catch (err) {
              // Silently fail — auto-capture is best-effort
              console.warn("Auto-capture failed:", classifyError(err, flair.url));
            }
          }
        }
      }
    });
  }
}

// ─── Helper for manual bootstrap injection ────────────────────────────────────

export async function manualBootstrap(
  config: PluginConfig,
  maxTokens = 4000,
): Promise<string> {
  const flair = createFlairClient(config);
  const result = await flair.bootstrap({ maxTokens });
  return result.context || "No context available.";
}
