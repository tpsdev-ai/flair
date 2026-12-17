/**
 * POST /MemoryReflect
 *
 * Gathers recent memories for an agent and either (a) returns a structured
 * reflection prompt for a human/agent to run through their own LLM, or (b)
 * with execute:true, runs the distillation server-side via Harper's models
 * facade and stages the results as MemoryCandidate rows for review. See
 * issue #707 (§3A).
 *
 * Request:
 *   agentId      string   — which agent to reflect on
 *   scope        string   — "recent" | "tagged" | "all" (default: "recent")
 *   since        string?  — ISO timestamp lower bound (default: 24h ago)
 *   maxMemories  number?  — cap (default: 50, env FLAIR_REM_MAX_MEMORIES,
 *                            hard ceiling 200). Oldest-unreflected first.
 *   focus        string?  — "lessons_learned" | "patterns" | "decisions" | "errors" | "continuity"
 *                            (default: "lessons_learned"; a continuity-tag run — scope="tagged" with an
 *                            adk:continuity:* tag — always uses "continuity", flair#1257 slice 3)
 *   tag          string?  — required when scope="tagged"
 *   execute      boolean? — default false. When true, distill server-side and
 *                            stage MemoryCandidate rows instead of returning a prompt.
 *
 * Response (execute: false, default — unchanged from pre-#707 behavior):
 *   memories       Memory[]   — source memories included in the prompt
 *   prompt         string     — structured LLM prompt
 *   suggestedTags  string[]   — tags Flair detected in the source set
 *   count          number     — number of memories included
 *
 * Response (execute: true):
 *   candidates  MemoryCandidate[] — staged rows (rationalePrompt omitted — see below)
 *   count       number
 *   model       string            — resolved model id (see generatedBy note below)
 *   droppedStaleIntent number?    — continuity runs only (flair#1257 slice 3): candidates
 *                                    dropped by the stale-intent post-filter
 *
 * The pure logic behind execute mode (prompt building, actor resolution,
 * generate+validate+retry, dedup, #1263 txn boundary) lives in
 * ./memory-reflect-lib.ts — see that file's header for why: importing
 * Resource/databases/models here pulls in the Harper runtime and can't be
 * unit-tested directly (Harper injects `Resource` as a runtime global;
 * bun's ESM linker rejects `import { Resource }` outright — see
 * test/unit/resource-allow.test.ts). This resource is a thin orchestrator
 * over the lib's tested functions. Execute mode releases the request
 * transaction before the generative call so a cold backend cannot trip
 * Harper's 30s open-transaction 422 (flair#1263).
 */

import { Resource, databases, logger } from "harper";
import { isDeepStrictEqual } from "node:util";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { setImmediate as yieldToRequests } from "node:timers/promises";
import { annotatedCallerIsAdmin, allowVerified, resolveAgentAuth } from "./agent-auth.js";
import { policyDecisionOrAnswer } from "./principal-policy.js";
import { patchRecord } from "./table-helpers.js";
import { withMemoryWriteLockOnce } from "./memory-write-lock.js";
import { verifyCommittedFields } from "./write-back.js";

/** The per-id Memory write-lock store (flair#2478). */
function memoryLockStore(): unknown {
  return (databases as any)?.flair?.Memory?.primaryStore;
}
import { txnPausePoint } from "./txn-pause-point.js";
import {
  buildReflectionPrompt,
  buildExecutePrompt,
  resolveReflectActor,
  generateCandidates,
  releaseRequestTransaction,
  runExecuteDistillation,
  dedupeCandidates,
  memoryMatchesReflectScope,
  buildStagedCandidateRow,
  isContinuityScopeTag,
  filterStaleSessionIntentCandidates,
  resolveCandidateVisibilityRuling,
  considerForOldestUnreflectedCap,
  isRemAbortRequested,
  resolveMaxMemoriesPerRun,
  shouldStampLastReflected,
  DEFAULT_STALE_INTENT_HORIZON_MS,
  REM_GATHER_YIELD_BUDGET_MS,
  type ReflectMemoryInput,
} from "./memory-reflect-lib.js";
import { reflectModelsGenerate } from "./memory-reflect-models.js";
import { stripUndeclaredMemoryAttributes } from "./memory-declared-attributes.js";

/** Same path `flair rem pause` writes. Duplicated across the src/ boundary. */
const REM_PAUSE_FLAG = resolve(homedir(), ".flair", "rem.paused");

const GATHER_SELECT = [
  "id", "agentId", "archived", "durability", "expiresAt", "tags",
  "createdAt", "lastReflected", "content", "instanceToken", "contentHash",
];

export class ReflectMemories extends Resource {
  // Self-authorize via the Ed25519 agent verify (auth reshape removes the gate's
  // admin elevation). Any verified agent may reflect; the isAdmin checks in post()
  // handle finer-grained authorization.
  async allowCreate(): Promise<boolean> {
    return allowVerified((this as any).getContext?.());
  }

  async post(data: any) {
    const {
      agentId: bodyAgentId,
      scope = "recent",
      since,
      maxMemories,
      focus = "lessons_learned",
      tag,
      execute = false,
    } = data || {};

    // Authenticated identity comes from getContext().request, not this.request
    // (see SemanticSearch / MemoryBootstrap for the same bug class). The prior
    // check was silently bypassed — bob could reflect on alice's memories and
    // mutate alice's records through the lastReflected stamp below.
    const ctx = (this as any).getContext?.();
    const request = ctx?.request ?? ctx;
    // The caller's principal policy, before its admin flag is taken: a direct
    // in-process call reaches post without allowCreate.
    const verdict = await policyDecisionOrAnswer(resolveAgentAuth(ctx));
    if (verdict instanceof Response) return verdict;
    const actorId: string | undefined = request?.tpsAgent;
    const callerIsAdmin = request?.tpsAgentIsAdmin === true
      || (await policyDecisionOrAnswer(annotatedCallerIsAdmin(request)));
    if (callerIsAdmin instanceof Response) return callerIsAdmin;

    // Same actor rules for both modes (spec §3A item 9) — resolved once via
    // the shared, tested helper before either branch runs.
    const actorResolution = resolveReflectActor({ bodyAgentId, actorId, callerIsAdmin: callerIsAdmin === true });
    if (actorResolution.error) {
      return new Response(JSON.stringify(actorResolution.error.body), { status: actorResolution.error.status });
    }
    const agentId = actorResolution.agentId!;

    const sinceDate = since ? new Date(since) : new Date(Date.now() - 24 * 3600_000);
    const gatherNow = new Date();
    const maxN = resolveMaxMemoriesPerRun(typeof maxMemories === "number" ? maxMemories : undefined);
    // #1515: do not take the first N search hits. Scan eligible rows (yielding
    // so /Health keeps serving), keep oldest-unreflected first up to maxN
    // (already-reflected fill leftover slots), and abort if the operator
    // paused mid-run. Embeddings are excluded from the select — loading 3k
    // vectors just to strip them pegs the main thread.
    const memories: any[] = [];
    let unreflectedSeen = 0;
    let yieldAt = performance.now() + REM_GATHER_YIELD_BUDGET_MS;

    for await (const record of (databases as any).flair.Memory.search({ select: GATHER_SELECT })) {
      if (performance.now() >= yieldAt) {
        if (isRemAbortRequested(process.env, existsSync, REM_PAUSE_FLAG)) {
          return new Response(
            JSON.stringify({
              error: "rem_aborted",
              detail: "REM distillation aborted (pause sentinel or FLAIR_REM_PAUSE=1). Resume with: flair rem resume",
            }),
            { status: 503 },
          );
        }
        await yieldToRequests();
        yieldAt = performance.now() + REM_GATHER_YIELD_BUDGET_MS;
      }
      if (record.agentId !== agentId) continue;
      if (record.archived) continue;
      if (record.durability === "permanent") continue; // permanent memories don't need reflection
      // flair#1257 slice 3: never gather a TTL-expired row. The reap
      // (MemoryMaintenance) is asynchronous, so an ephemeral row whose
      // expiresAt is past can still be in storage — distilling it would
      // resurrect exactly what the TTL killed (same rule the continuity
      // resume path applies on read, packages/flair-mcp/src/continuity.ts
      // isLive; scenario S4: expired rows are excluded even before the reap).
      if (typeof record.expiresAt === "string" && record.expiresAt !== "" && new Date(record.expiresAt) <= gatherNow) continue;

      // Scope selection — the cross-user-bleed boundary (#1205b-1). See
      // memoryMatchesReflectScope's doc: scope:"tagged" admits ONLY the one
      // adk:<app>:<user> tag's memories, so a candidate distilled here can
      // never cite another user's memory.
      if (!memoryMatchesReflectScope(record, { scope, tag, sinceDate })) continue;

      if (record.lastReflected == null || record.lastReflected === "") unreflectedSeen++;
      const { embedding: _embedding, ...rest } = record;
      considerForOldestUnreflectedCap(memories, rest, maxN);
    }

    if (isRemAbortRequested(process.env, existsSync, REM_PAUSE_FLAG)) {
      return new Response(
        JSON.stringify({
          error: "rem_aborted",
          detail: "REM distillation aborted (pause sentinel or FLAIR_REM_PAUSE=1). Resume with: flair rem resume",
        }),
        { status: 503 },
      );
    }

    // Collect tags present in source memories
    const tagSet = new Set<string>();
    for (const m of memories) {
      for (const t of m.tags ?? []) tagSet.add(t);
    }

    const promptInputs: ReflectMemoryInput[] = memories.map((m) => ({
      id: m.id,
      createdAt: m.createdAt,
      content: typeof m.content === "string" ? m.content : "",
    }));

    const gatherMeta = { gathered: memories.length, unreflected: unreflectedSeen, maxMemories: maxN };

    if (!execute) {
      const prompt = buildReflectionPrompt({ agentId, focus, scope, sinceISO: sinceDate.toISOString(), memories: promptInputs });
      return {
        memories,
        prompt,
        suggestedTags: [...tagSet].slice(0, 20),
        count: memories.length,
        ...gatherMeta,
      };
    }

    // #1515: empty gather → no generate() call. A fully-reflected (or empty)
    // set must not spend a model turn or hold the main thread.
    if (promptInputs.length === 0) {
      return {
        candidates: [],
        count: 0,
        model: process.env.FLAIR_REM_MODEL || "default",
        ...gatherMeta,
      };
    }

    // ── execute mode (spec §3A) ─────────────────────────────────────────────
    // flair#1257 slice 3 — continuity-journal runs. A scope:"tagged" run whose
    // tag is a continuity session tag (`adk:continuity:<sessionId>`) gets the
    // continuity guard set: the continuity focus prompt (the stale-intent
    // prompt rule is a Kern-ruled guard, so it is UNCONDITIONAL for continuity
    // runs — a caller-supplied focus cannot switch it off), the visibility
    // ruling contract in the prompt, and the stale-intent post-filter below.
    const isContinuityRun = scope === "tagged" && isContinuityScopeTag(tag);
    const effectiveFocus = isContinuityRun ? "continuity" : focus;
    // Session age = the NEWEST gathered entry's createdAt (memories are sorted
    // ascending above). Staleness horizon: default 72h, FLAIR_REM_STALE_INTENT_HOURS.
    const sessionNewestCreatedAt: string | undefined = memories.length > 0 ? memories[memories.length - 1].createdAt : undefined;
    const staleHorizonHours = Number(process.env.FLAIR_REM_STALE_INTENT_HOURS);
    const staleHorizonMs = Number.isFinite(staleHorizonHours) && staleHorizonHours > 0
      ? staleHorizonHours * 3600_000
      : DEFAULT_STALE_INTENT_HORIZON_MS;
    const executeNow = new Date();
    const sessionStale = !sessionNewestCreatedAt || executeNow.getTime() - new Date(sessionNewestCreatedAt).getTime() > staleHorizonMs;

    const executePrompt = buildExecutePrompt({
      agentId,
      focus: effectiveFocus,
      scope,
      sinceISO: sinceDate.toISOString(),
      memories: promptInputs,
      ...(isContinuityRun ? { continuity: { sessionStale } } : {}),
    });
    const gatheredMemoryIds = new Set(promptInputs.map((m) => m.id));
    const configuredModel = process.env.FLAIR_REM_MODEL || undefined;

    // #1263: Resource dispatch already opened a request transaction around
    // post(). A cold generative call (Ollama model load > 30s) held that
    // write-bearing txn past storage.maxTransactionOpenTime → HTTP 422,
    // not the documented 502/503. Release the request txn before generate
    // (distill outside it); stage inside a fresh short write window.
    // The resource reaches generate only through this helper + binder.
    const distill = await runExecuteDistillation({
      releaseRequestTxn: () => releaseRequestTransaction(ctx),
      generate: () => generateCandidates({
        prompt: executePrompt,
        model: configuredModel,
        gatheredMemoryIds,
        generate: reflectModelsGenerate,
      }),
      write: async (outcome) => {
        if (!outcome.ok) return { kind: "failed" as const, outcome };

        if (outcome.usedJsonFallback) {
          logger.warn?.(`MemoryReflect: json-fallback path active for agent ${agentId} (schema-mode output failed validation)`);
        }

        // flair#1257 slice 3 — the stale-intent POST-FILTER (the testable second
        // layer of the two-layer guard; the prompt rule above is the primary).
        // Runs AFTER validation (a drop is a policy skip, never a batch failure)
        // and BEFORE dedup/staging. Only continuity runs are filtered — for every
        // other run this is a straight pass-through.
        const staleIntentResult = isContinuityRun
          ? filterStaleSessionIntentCandidates(outcome.candidates, {
              sessionNewestCreatedAt,
              now: executeNow,
              horizonMs: staleHorizonMs,
            })
          : { kept: outcome.candidates, droppedStaleIntent: [] };
        if (staleIntentResult.droppedStaleIntent.length > 0) {
          logger.warn?.(
            `MemoryReflect: stale-intent filter dropped ${staleIntentResult.droppedStaleIntent.length} candidate(s) for agent ${agentId} (stale continuity session)`,
          );
        }

        // Dedup against this agent's existing pending candidates (spec §3A item 4).
        const existingPendingClaims: string[] = [];
        let writeYieldAt = performance.now() + REM_GATHER_YIELD_BUDGET_MS;
        for await (const c of (databases as any).flair.MemoryCandidate.search({})) {
          if (performance.now() >= writeYieldAt) {
            await yieldToRequests();
            writeYieldAt = performance.now() + REM_GATHER_YIELD_BUDGET_MS;
          }
          if (c.agentId !== agentId) continue;
          if (c.status !== "pending") continue;
          existingPendingClaims.push(c.claim);
        }
        const toStage = dedupeCandidates(staleIntentResult.kept, existingPendingClaims);

        // generatedBy: Harper's GenerateResult carries no model or backend id
        // (content, toolCalls, finishReason, usage and trace only; re-checked
        // against harper 5.3.1's types), so this uses the configured logical
        // name, matching Harper's own default routing name.
        const resolvedModel = configuredModel ?? "default";
        const generatedAt = new Date().toISOString();
        // Write-window atomicity (#1263): generate has already succeeded.
        // Each MemoryCandidate.put is its own short commit. A throw mid-loop
        // leaves earlier puts durable and skips lastReflected (never reached).
        // The stamp runs patchRecord under withMemoryWriteLockOnce. A held lock
        // is logged. After patchRecord returns, the explicit verification logs
        // an unreadable or mismatching row as unconfirmed; an error from
        // patchRecord's helper is logged as a write-back refusal. Either failure
        // may follow a committed write. A stamp failure does not fail the
        // request.
        // 502/503 stay generate-only (no_backend / distillation_failed).
        const staged: any[] = [];
        for (const c of toStage) {
          // #1205b-1: buildStagedCandidateRow stamps `scopeTag` when this run was
          // scope:"tagged" — the authoritative per-user tag promotion consumes
          // directly (closing the #1205a source-re-read seam). Non-tagged runs
          // leave scopeTag absent, unchanged.
          const row = buildStagedCandidateRow({
            id: `cand_${randomBytes(8).toString("hex")}`,
            agentId,
            claim: c.claim,
            sourceMemoryIds: c.sourceMemoryIds,
            rationalePrompt: executePrompt,
            generatedBy: resolvedModel,
            generatedAt,
            scope,
            tag,
            // flair#1257 slice 3: record an AFFIRMATIVE shared ruling (with its
            // team-relevance justification) on the candidate — continuity runs
            // only. resolveCandidateVisibilityRuling returns null for anything
            // less than shared+justified, and null stamps nothing: the promoted
            // row then defaults private (Sherlock's default-private-unless).
            visibilityRuling: isContinuityRun ? resolveCandidateVisibilityRuling(c) : null,
          });
          await (databases as any).flair.MemoryCandidate.put(row);
          staged.push(row);
        }

        // Stamp after a successful generate on execute runs only. Prompt-only
        // and 502/503/abort leave lastReflected unset so the next night retries
        // the same sources instead of permanently skipping them (#1515 Bugbot).
        //
        // flair#2478 slice 3b: each source stamp takes that id's per-id Memory
        // write lock, once and without waiting, and reads the committed row
        // under it. A held id, an outcome-unknown marker or a store with no
        // lock skips that source and reports it; a stamp is an automatic
        // writer, and its incremental update preserves the owner's other
        // fields while updating `lastReflected`. The patch is an
        // incremental update of `lastReflected`, and its committed row is
        // confirmed before the lock is released. A stamp failure cannot fail
        // the request.
        if (shouldStampLastReflected({ execute, generateSucceeded: true })) {
          const now = new Date().toISOString();
          const table = (databases as any).flair.Memory;
          for (const memory of memories) {
            const reflectPatch = { lastReflected: now };
            stripUndeclaredMemoryAttributes(reflectPatch);
            try {
              const outcome = await withMemoryWriteLockOnce(memoryLockStore(), [String(memory.id)], async () => {
                const stored = await table.get(String(memory.id), {});
                if (stored == null) return { kind: "gone" as const };
                try {
                  await patchRecord((databases as any).flair.Memory, String(memory.id), reflectPatch, {
                    pausePre: () => txnPausePoint("reflect-sources-pre"),
                    pausePoint: () => txnPausePoint("reflect-sources"),
                    pauseAfterStage: () => txnPausePoint("reflect-sources-staged"),
                    pauseBeforeCommit: () => txnPausePoint("reflect-sources-commit"),
                    expectedRow: stored,
                    matches: (row) => row != null && GATHER_SELECT.every((key) => isDeepStrictEqual(row[key], memory[key])),
                  });
                } catch (err) {
                  logger.warn?.(`MemoryReflect: lastReflected stamp skipped for ${memory.id} (write-back refused: ${(err as Error)?.name ?? "error"})`);
                  return { kind: "failed" as const };
                }
                const verdict = await verifyCommittedFields(table, String(memory.id), stored, reflectPatch);
                if (verdict !== "shown") {
                  logger.warn?.(`MemoryReflect: lastReflected stamp skipped for ${memory.id} (unconfirmed: ${verdict})`);
                  return { kind: "unconfirmed" as const };
                }
                // Test-only: the update committed and the lock is still held.
                const committed = txnPausePoint("reflect-sources-committed");
                if (committed) await committed;
                return { kind: "stamped" as const };
              }, { phase: "reflect-sources" });
              if (outcome.kind !== "done") {
                logger.warn?.(`MemoryReflect: lastReflected stamp skipped for ${memory.id} (${outcome.kind})`);
              }
            } catch (err) {
              logger.warn?.(`MemoryReflect: lastReflected stamp skipped for ${memory.id} (${(err as Error)?.name ?? "error"})`);
            }
          }
        }

        return {
          kind: "ok" as const,
          staged,
          resolvedModel,
          droppedStaleIntent: staleIntentResult.droppedStaleIntent.length,
        };
      },
    });

    if (distill.kind === "failed") {
      if (distill.outcome.reason === "no_backend") {
        // Static body (K&S) — never echo Harper version, backend lists, or endpoints.
        return new Response(
          JSON.stringify({ error: "No generative backend configured. See the models configuration docs." }),
          { status: 503 },
        );
      }
      if (distill.outcome.reason === "incomplete_generation") {
        // The backend PROVED the generation was cut short (finishReason
        // `length` or `content_filter`). Valid-looking JSON from an incomplete
        // response must not stage as a finished thought (flair#1756). Static
        // body — never echo backend detail.
        return new Response(
          JSON.stringify({
            error: "distillation_failed",
            detail: "model output was incomplete — the backend reported the generation was cut short",
          }),
          { status: 502 },
        );
      }
      return new Response(
        JSON.stringify({ error: "distillation_failed", detail: "model output did not validate after one retry" }),
        { status: 502 },
      );
    }

    // Response omits rationalePrompt (spec §3A item 5: "no prompt field") —
    // it's identical across every row in this batch and already persisted
    // for audit on the MemoryCandidate row itself; echoing it back per
    // candidate would just repeat the same large string N times. Matches
    // `flair rem candidates`' own listing, which doesn't surface it either.
    const responseCandidates = distill.staged.map(({ rationalePrompt, ...rest }) => rest);
    return {
      candidates: responseCandidates,
      count: responseCandidates.length,
      model: distill.resolvedModel,
      ...gatherMeta,
      // flair#1257 slice 3: continuity-run observability — how many candidates
      // the stale-intent post-filter dropped (0 for non-continuity runs).
      ...(isContinuityRun ? { droppedStaleIntent: distill.droppedStaleIntent } : {}),
    };
  }
}

// flair#2084: an MQTT SUBSCRIBE to these classes is decided by the principal policy (subscribe-admission.ts).
import { admitResourceSubscriptions } from "./subscribe-admission.js";
admitResourceSubscriptions(ReflectMemories);
