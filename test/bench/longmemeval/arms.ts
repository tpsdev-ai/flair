/**
 * arms.ts — the four benchmark arms and the reader prompt.
 *
 * The ONLY thing that varies across arms is the CONTEXT fed to the reader
 * (Kern §5a: pin the reader across all arms; only the context changes):
 *
 *   - flair        BM25+RRF hybrid retrieval at documented defaults (the headline).
 *   - vector-only  the same retrieval with BM25 disabled — pure HNSW/vector
 *                  (a clean ablation: Flair with hybrid off, everything else
 *                  identical). Set at the Harper PROCESS level via
 *                  FLAIR_RETRIEVAL_MODE=vector-only (eval.ts spawns a second
 *                  Harper).
 *   - bm25-only    the lexical (BM25) leg alone — no HNSW, no query embedding,
 *                  no RRF fusion (FLAIR_RETRIEVAL_MODE=bm25-only). The arm that
 *                  measures what BM25 by itself recovers.
 *   - full-context the ENTIRE haystack (the ceiling AND the memory-validity
 *                  check: if it ≈ flair, the benchmark is measuring long-context,
 *                  not memory). Uses its own larger, still-pinned num_ctx.
 *   - no-context   the reader gets ONLY the question — zero memories. The
 *                  decisive contamination probe (Sherlock #2): if this scores
 *                  high, the number reflects the reader's prior knowledge, not
 *                  the memory layer, and the whole result is suspect.
 *
 * The question_date is given to the reader in EVERY arm (it is the clock, not
 * memory), so temporal questions have a reference "today" and the arms differ
 * only in memory content — including no-context, whose memory content is empty.
 */
import type { RetrievedItem } from "../../../packages/flair-bench/lib/index";
import type { LmeSession } from "./dataset";

export type Arm = "flair" | "vector-only" | "bm25-only" | "full-context" | "no-context";
export const ALL_ARMS: Arm[] = ["flair", "vector-only", "bm25-only", "full-context", "no-context"];

/** The retrieval strategies a Harper arm can run under (`FLAIR_RETRIEVAL_MODE`). */
export type RetrievalMode = "hybrid" | "vector-only" | "bm25-only";

/** Arms that retrieve from a running Flair (need an ephemeral Harper). */
export type HarperArm = "flair" | "vector-only" | "bm25-only";
export const HARPER_ARMS: HarperArm[] = ["flair", "vector-only", "bm25-only"];

/** The `FLAIR_RETRIEVAL_MODE` value each retrieved arm runs under. Kept next to
 *  HARPER_ARMS so adding an arm forces naming its mode; a `Record` keyed by the
 *  arm union makes a missing mapping a compile error. */
export const ARM_RETRIEVAL_MODE: Record<HarperArm, RetrievalMode> = {
  "flair": "hybrid",
  "vector-only": "vector-only",
  "bm25-only": "bm25-only",
};

/**
 * The server environment a spawned Harper needs to run an arm's retrieval
 * strategy. `startHarper` no longer forwards inherited non-allowlisted FLAIR_*
 * variables, so the process-level mode is passed explicitly through
 * `serverEnv`.
 */
export function retrievalModeHarperOptions(mode: RetrievalMode): { serverEnv: Record<string, string> } {
  return { serverEnv: { FLAIR_RETRIEVAL_MODE: mode } };
}

export const READER_SYSTEM =
  "You are a helpful assistant answering the user's question using ONLY the conversation memory provided. " +
  "Answer concisely and directly. If the provided memory does not contain enough information to answer, " +
  "reply that you do not know rather than guessing.";

/** The retrieved-memory payload formats the reader can be fed. Both are real,
 *  runnable formats — v1-undated is not dead code, it is the CONTROL side of
 *  the paired A/B (payload-ab.ts). */
export type PayloadFormat = "v1-undated" | "v2-dated";
export const PAYLOAD_FORMATS: PayloadFormat[] = ["v1-undated", "v2-dated"];

/** Format retrieved memories (flair / vector-only) as a compact context block,
 *  in an EXPLICIT payload format. Items arrive rank-ordered (rank 0 = best).
 *
 *  v1-undated  `- content`               — the pre-2026-08-23 shape.
 *  v2-dated    `- [YYYY-MM-DD] content`  — the memory's createdAt date prefixed,
 *              date-only, matching the full-context arm's `[Session X — date]`
 *              headers. A memory without a createdAt falls back to the v1 line.
 *
 *  The v2 hypothesis (2026-08 headline-run journal analysis): temporal-reasoning
 *  sat at 37% with 33 wrong answers where both retrieval tells looked healthy —
 *  the reader had the right memories but no dates to reason over, while the
 *  full-context arm always sees session dates. payload-ab.ts is the experiment
 *  that tests it; this function is the single place the two formats are
 *  defined, so the A/B and the headline run can never drift apart. */
function formatRetrievedResult(
  items: RetrievedItem[], format: PayloadFormat,
): { text: string; admittedIds: string[] } {
  if (items.length === 0) return { text: "(no relevant memory found)", admittedIds: [] };
  const admittedIds: string[] = [];
  const text = items.map((it) => {
    // Admission is this push. A future char budget / top-N cut / swap must
    // skip or change it, or the #1430 set-equality assert cannot fire.
    admittedIds.push(it.id);
    const content = (it.content ?? "").trim();
    if (format === "v1-undated") return `- ${content}`;
    const date = typeof it.createdAt === "string" ? it.createdAt.slice(0, 10) : "";
    return date ? `- [${date}] ${content}` : `- ${content}`;
  }).join("\n");
  return { text, admittedIds };
}

/** Format retrieved memories in an explicit payload format. The A/B
 *  (`payload-ab.ts`) calls this; the headline run calls `formatRetrieved`. */
export function formatRetrievedAs(items: RetrievedItem[], format: PayloadFormat): string {
  return formatRetrievedResult(items, format).text;
}

/** Format retrieved memories at the payload format this build is PINNED to
 *  (READER_PAYLOAD_FORMAT — hashed into the config manifest). The four-arm
 *  headline run calls this; the A/B calls formatRetrievedAs directly.
 *
 *  `admittedIds` is the formatter-admitted id set (flair#1430). Today every
 *  item is admitted — no char budget, no selection. Mirrors
 *  `formatFullContext.includedEventIds`. */
export function formatRetrieved(items: RetrievedItem[]): { text: string; admittedIds: string[] } {
  return formatRetrievedResult(items, READER_PAYLOAD_FORMAT);
}

/** Harper / retrieved-arm invariant (flair#1430, documented by #1429):
 *  `readerContext` (formatter-admitted ids) and `topK` must be set-equal.
 *  Length-only would miss a swap that preserves count. Names the arm and
 *  the differing ids so a future formatter cut fails CI with a diagnosis. */
export function assertRetrievedReaderContextEqualsTopK(
  arm: Arm,
  readerContext: readonly string[],
  topK: readonly string[],
): void {
  const readerSet = new Set(readerContext);
  const topKSet = new Set(topK);
  const onlyInReaderContext = [...readerSet].filter((id) => !topKSet.has(id)).sort();
  const onlyInTopK = [...topKSet].filter((id) => !readerSet.has(id)).sort();
  if (onlyInReaderContext.length === 0 && onlyInTopK.length === 0) return;
  throw new Error(
    `readerContext and topK are not set-equal for retrieved arm "${arm}": ` +
    `only in readerContext: [${onlyInReaderContext.join(", ")}]; ` +
    `only in topK: [${onlyInTopK.join(", ")}]`,
  );
}

/** Format the full haystack (full-context arm), in chronological session order
 *  with dates, truncated to a character budget derived from the arm's num_ctx.
 *  Truncation is reported by the caller (a truncated ceiling is a documented
 *  limitation, not a silent one — Kern 3a). */
export function formatFullContext(sessions: LmeSession[], charBudget: number): {
  text: string; truncated: boolean; includedEventIds: string[];
} {
  const parts: string[] = [];
  const includedEventIds: string[] = [];
  let used = 0;
  let truncated = false;
  for (const s of sessions) {
    const header = `\n[Session ${s.sessionId} — ${s.date}]\n`;
    if (used + header.length > charBudget) { truncated = true; break; }
    parts.push(header); used += header.length;
    for (const ev of s.events) {
      const line = `${ev.role ?? "?"}: ${ev.content}\n`;
      if (used + line.length > charBudget) { truncated = true; break; }
      parts.push(line); used += line.length;
      includedEventIds.push(ev.id);
    }
    if (truncated) break;
  }
  return { text: parts.join(""), truncated, includedEventIds };
}

/** Assemble the final reader prompt for one (question, arm). */
export function buildReaderPrompt(question: string, questionDate: string, context: string): string {
  return (
    `${READER_SYSTEM}\n\n` +
    `Current date: ${questionDate}\n\n` +
    `Conversation memory:\n${context || "(none)"}\n\n` +
    `Question: ${question}\n` +
    `Answer:`
  );
}

export const READER_PROMPT_VERSION = "1.0.0";

/** Version stamp for the RETRIEVED-memory payload format (formatRetrieved's
 *  output shape). Mirrors how the judge/reader prompts are versioned: it is
 *  part of the hashed config manifest (config.ts prompts block), so a payload
 *  format change can never hash identically to a run on the old format.
 *    v1-undated — bare `- content` lines (the shape every run before 2026-08-23
 *                 used; it was implicit then, it is named now)
 *    v2-dated   — `- [YYYY-MM-DD] content` (createdAt date prefixed per memory) */
export const READER_PAYLOAD_FORMAT: PayloadFormat = "v2-dated";
