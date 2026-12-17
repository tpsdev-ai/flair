import { systemdAgentId } from "../src/lib/systemd-agent-id.js";
import { Resource, databases, server, logger } from "harper";
import { promises as fsp, existsSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { allowVerified, resolveAgentAuth } from "./agent-auth.js";
import { multiWorkerCondition, multiWorkerHealthField } from "./multi-worker-guard.js";
import { resolveBuildInfo } from "./build-info.js";
import { getMigrationStatusSnapshot } from "./migrations/status.js";
import { resolveMigrationDataDirForRead } from "./migrations/data-dir.js";
import { REM_DEDUP_STATS_PATH } from "./dedup-cluster.js";
import { hybridEnabled, retrievalMode } from "./bm25.js";
import { bm25IndexEnabled, bm25IndexInRetrievalPath, bm25IndexStatus } from "./bm25-index-service.js";
import { bm25DisabledWarning } from "./bm25-status.js";
import { normalizeStamp, spaceGuardState } from "./embedding-space-guard.js";
import { getModelId } from "./embeddings-provider.js";
import { describeStampOutstanding, EMBEDDING_STAMP_ID } from "./migrations/stamp-outstanding.js";
import { buildPublicHealthBody, resolveSearchReadiness, type ResourceRegistry, type SearchReadiness } from "./search-readiness.js";
import { embedGpuStatusNotice, withEmbedGpuHealth } from "./embed-gpu.js";
import {
  classifyPeerLiveness,
  federationPeersAllDisconnectedWarning,
  PEER_LIVENESS_MEASURED_BY,
  summarizePeerLiveness,
} from "./federation-peer-liveness.js";
import { decideInstanceAnswer, INSTANCE_ROW_PRUNE_REMEDY } from "../src/lib/instance-identity-row.js";
import { summarizeExpiredByAgent, expiredByAgentWarningLines, type NightlyDriverFacts } from "../src/lib/expired-by-agent.js";
import { readAllInstanceRows } from "./Federation.js";

import { mcpOAuthProviderReadiness } from "./mcp-oauth-env-guard.js";

const db = databases as any;

const redactHome = (p: string): string => {
  const home = homedir();
  return p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : "[redacted]";
};

const exists = async (path: string): Promise<boolean> => {
  try { await fsp.stat(path); return true; } catch { return false; }
};

/**
 * Resolve the runtime package version from package.json (duplicated from
 * admin-layout.ts / AdminInstance.ts — same "keep in sync" idiom as the
 * federation-crypto helpers in src/cli.ts; see those two files' comments for
 * why it's inlined rather than imported). `process.env.npm_package_version`
 * is only populated inside `npm run`, so reading package.json relative to
 * THIS running module is the only way to report the version of the code
 * that's actually executing — which is exactly what `flair upgrade`'s
 * post-restart verification (flair#635) needs: proof the NEW package is
 * what's serving, not just what landed on disk before a restart.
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
 * Health endpoint — truly public. Identity-free; no auth, no role check.
 *
 * `allowRead() { return true }` opens Harper's role gate for anonymous GETs,
 * which is what makes /Health work for callers outside `authorizeLocal`'s
 * localhost-bypass. Without this, Harper's intrinsic Basic-auth gate fires
 * BEFORE our HTTP middleware can apply the /Health bypass list in
 * auth-middleware.ts, so remote callers (e.g., from a remote host hitting a Fabric-
 * hosted Flair) get a 401 even though the Resource handler is intentionally
 * unauthenticated. Symptom matched: Fabric returned 401 + WWW-Authenticate:
 * Basic on /Health while a localhost caller returned 200 — the difference was
 * Harper's localhost-auto-auth, not anything in our code.
 *
 * Same pattern as `FederationPair.allowCreate(){ return true }` (PR #299):
 * declare the Resource anonymously-accessible at the Harper layer; let the
 * handler itself enforce whatever it needs.
 *
 * flair#1326: `ok: true` used to mean only "this resource answered." That
 * is a green light that lies when search routes are not mounted yet, or
 * when the BM25 index is still empty or building (a text search waits for
 * the background build; the wait grows with store size). `searchReady` is
 * always present. When search cannot be served at all, this endpoint
 * returns HTTP 503 and `ok: false`. When the process is live but the index
 * is not ready, it stays 200 and names the lag on `searchReadyReason`.
 *
 * Rich stats (memory counts, agent names, etc.) are behind /HealthDetail
 * which requires authentication. This prevents information leakage on
 * publicly exposed instances.
 */
export class Health extends Resource {
  // Anyone can call /Health — no auth, no role check. Truly public.
  allowRead(_user: any) {
    return true;
  }
  async get() {
    // `version` (flair#695, the CLI↔server handshake — src/version-handshake.ts):
    // exposed on the PUBLIC endpoint deliberately, so the check works even
    // before an agent identity/key exists (fresh install, pre-`flair init`).
    //
    // flair#1076: both values come from dist/build-info.json — the stamp the
    // build wrote next to the modules Harper actually loaded — so /Health
    // reports the identity of the SERVED code, not of whatever package.json
    // sits on disk (the 0.25.0 stale-dist incident class; Kern's ruling).
    // `version` falls back to the package.json resolver only when no stamp
    // exists (source runs, pre-#1076 dists). `buildCommit` is ALWAYS present:
    // a 40-hex sha when the build ran in a git work tree, an honest null
    // otherwise (tarball builds) — never omitted, never fabricated (Sherlock).
    const build = resolveBuildInfo();
    const readiness = currentSearchReadiness();
    const body = withEmbedGpuHealth(buildPublicHealthBody(readiness, {
      version: build?.version ?? resolveVersion(),
      buildCommit: build?.commit ?? null,
    }));
    // flair#2530 — the query-time embedding-space guard's state, for `flair
    // doctor`. Sync, no scan, no vector read. `state` is one of
    // uniform | mixed | unverified | scan-failed | excluded; `reason` is the
    // bounded error
    // of the last failed scan (on scan-failed, or on mixed when a scan failed
    // before or after the foreign stamp was seen); `excluded` is the last
    // published count of arrays or typed arrays, empty included, without a trusted
    // current-space stamp (null until a scan publishes one). Calls that consult a
    // non-uniform verdict skip vector comparisons against the stored corpus
    // (flair#2559). The field is on the 503 body too; doctor reads it there.
    body.embeddingSpace = spaceGuardState();
    const multiWorker = multiWorkerHealthField(multiWorkerCondition());
    let status = readiness.status;
    if (multiWorker) {
      body.ok = false;
      body.multiWorker = multiWorker;
      status = 503;
    }
    if (status !== 200) {
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    return body;
  }
}

/**
 * Sources /Health and /HealthDetail consult.
 *
 * `detail` includes the progress summary (doc counts) on the lag reason.
 * Public /Health leaves it off — corpus size stays on the authenticated
 * /HealthDetail `bm25` object, which is what `flair status` prints.
 */
export function currentSearchReadiness(detail = false): SearchReadiness {
  // Fail-open when the registry is missing (Sherlock on #1406 / flair#1411):
  // do not 503 forever. resolveSearchReadiness warns once and names the
  // degradation; we do not treat "registry should always be here" as a given.
  const resources = (server as { resources?: ResourceRegistry }).resources ?? null;
  const full = bm25IndexStatus();
  return resolveSearchReadiness({
    resources,
    memoryTable: db.flair?.Memory,
    // Public /Health omits summary so doc counts stay off the unauthenticated
    // body. `reason` still carries a skipped warm or a stale marker;
    // bm25SearchLagReason reads it when summary is absent.
    bm25: detail ? full : { state: full.state, reason: full.reason },
    hybridEnabled: hybridEnabled(),
    retrievalMode: retrievalMode(),
    bm25IndexEnabled: bm25IndexEnabled(),
    warn: (message) => { logger.warn?.(message); },
  });
}

/**
 * Authenticated health detail — returns memory/agent/soul stats + process info.
 * Requires Ed25519 agent auth or admin basic auth.
 *
 * allowRead()=allowVerified (authorizeLocal-escalation-class follow-up to
 * #601/#604/#609/#612 — flair#614's backstop found this resource had NO
 * allow* at all, despite this docstring's stated intent). Harper's own
 * default (`user?.role.permission.super_user`, satisfiable only by a genuine
 * admin OR authorizeLocal's forged loopback super_user) was silently
 * standing in instead. Any verified agent may read — get() below still
 * filters sensitive fields (peer/OAuth-client lists, absolute paths, full
 * agent roster) down to admin-only.
 *
 * Every optional-subsystem lookup is wrapped so a missing table or absent
 * schema downgrades to "not configured" rather than failing the whole call.
 */
export class HealthDetail extends Resource {
  async allowRead(): Promise<boolean> {
    return allowVerified((this as any).getContext?.());
  }

  async get() {
    const stats: Record<string, any> = { ok: true, mcpOAuthProvider: mcpOAuthProviderReadiness() };
    const nowMs = Date.now();
    const warnings: Array<{ level: "warn" | "info"; message: string }> = [];
    // flair#1073: set while walking memories, consumed after the migrations
    // snapshot so the outstanding-migration warning can name runner state.
    // Never copied onto `stats` — it is not part of the /HealthDetail shape.
    // `memoryScanOk` is the gate (not "mixed spaces"): a uniformly pre-flip
    // corpus is one space and still outstanding against getModelId().
    let mixedEmbeddingSpaces = false;
    let memoryScanOk = false;
    // Set only when the Memory scan finished without throwing. A failed or
    // partial scan leaves it false, and the unregistered-author list is then
    // reported unavailable (null); no other field reads this flag.
    let memoryScanComplete = false;
    let memoryModelCounts: Record<string, number> = {};

    // flair#1326: same search-ready signal as public /Health. HealthDetail
    // stays HTTP 200 (it is a stats dump, not a traffic gate); the field
    // and a warning name the lag so `flair status` / operators can see it.
    const readiness = currentSearchReadiness(true);
    const bm25 = bm25IndexStatus();
    stats.bm25 = bm25;
    const embeddingBody = withEmbedGpuHealth({ ok: true });
    stats.embedding = embeddingBody.embedding;
    const embedNotice = embedGpuStatusNotice(embeddingBody.embedding);
    if (embedNotice) {
      warnings.push(embedNotice);
    }
    stats.searchReady = readiness.searchReady;
    // The active retrieval strategy (retrievalMode() in ./bm25.ts) — reported
    // so an operator can see WHICH ranker a process is serving from. Default
    // (FLAIR_RETRIEVAL_MODE unset) is "hybrid", the shipped behavior.
    stats.retrievalMode = retrievalMode();
    // Public/detail shape is unchanged: searchReadyReason stays a lag signal
    // (present iff !searchReady). Ready-path verification constants stay on
    // the decision object (flair#1411).
    if (!readiness.searchReady && readiness.searchReadyReason) {
      stats.searchReadyReason = readiness.searchReadyReason;
      warnings.push({ level: "warn", message: readiness.searchReadyReason });
    } else {
      // A failed index answers via the per-query scan. searchReady stays
      // true (recall works); the line says why the fast path is off. The
      // kill switch and vector-only retrieval are settings, not warnings.
      const bm25Warning = bm25DisabledWarning(bm25, {
        indexEnabled: bm25IndexEnabled(),
        inRetrievalPath: bm25IndexInRetrievalPath(),
      });
      if (bm25Warning) warnings.push({ level: "warn", message: bm25Warning });
    }

    const ctx = (this as any).getContext?.();
    // #614 fix: resolve identity via the shared three-way verdict
    // (internal/agent/anonymous — agent-auth.ts) instead of reading
    // tpsAgent/tpsAgentIsAdmin off the raw request directly. The OLD
    // computation was `request?.tpsAgentIsAdmin === true || !callerAgent` —
    // the `|| !callerAgent` half meant an UNRESOLVED caller (no tpsAgent at
    // all — i.e. anonymous) defaulted to isAdmin=TRUE, backwards from every
    // other resource in this codebase and the opposite of fail-safe.
    // allowRead() above already denies a genuine anonymous HTTP caller
    // before get() ever runs; this fixes the internal computation to match
    // (defense-in-depth, and correct semantics if get() is ever reached
    // another way). Only a true "internal" verdict (no HTTP request at all —
    // a programmatic/in-process call) or a verified admin agent is isAdmin;
    // an unresolved/anonymous HTTP caller is never treated as admin.
    const auth = await resolveAgentAuth(ctx);
    const callerAgent: string | undefined = auth.kind === "agent" ? auth.agentId : undefined;
    const isAdmin: boolean = auth.kind === "internal" || (auth.kind === "agent" && auth.isAdmin);
    stats.caller = { agentId: callerAgent ?? null, isAdmin };

    // Per-agent split of the expired-but-unarchived count, filled from the same
    // single Memory scan below — not a second table read (flair#2231).
    const expiredAgentCounts = new Map<string, number>();
    // Per-agent Memory aggregates, keyed in first-appearance order of the same
    // scan, so `unregisteredMemoryAuthors` keeps the order it had when built
    // row by row.
    type MemoryAggregate = {
      memoryCount: number;
      hashFallback: number;
      writes24h: number;
      lastWriteAt: string | null;
      usageCount: number;
    };
    const memoryAgentAggregates = new Map<string, MemoryAggregate>();

    // ── Memory stats ──
    try {
      // One streaming pass, projecting only the fields these stats read. The
      // pass keeps no full Memory records or embeddings, so a large embedded
      // corpus does not keep its vectors alive here.
      // Per-model counts: "hash-512d" is the hash-fallback marker; any other
      // value (or missing value) is a real embedding. Multiple distinct
      // non-hash models means mixed vector spaces — cross-space searches
      // return garbage unless reconciled via `flair reembed`.
      const modelCounts: Record<string, number> = {};
      const byDurability = { permanent: 0, persistent: 0, standard: 0, ephemeral: 0 } as Record<string, number>;
      let total = 0;
      let archived = 0;
      let expired = 0;
      let latestWrite: string | undefined;
      let latestWriteMs = -Infinity;
      const cutoff24h = nowMs - 24 * 3600 * 1000;
      for await (const m of db.flair.Memory.search({
        select: ["embeddingModel", "agentId", "createdAt", "validTo", "durability", "archived", "usageCount"],
      })) {
        total++;
        const model = m.embeddingModel || "hash-512d";
        modelCounts[model] = (modelCounts[model] ?? 0) + 1;
        const d = (m.durability ?? "standard") as string;
        if (d in byDurability) byDurability[d]++;
        if (m.archived) archived++;
        if (!m.archived && m.validTo && new Date(m.validTo).getTime() < nowMs) {
          expired++;
          const owner = typeof m.agentId === "string" ? m.agentId : "";
          expiredAgentCounts.set(owner, (expiredAgentCounts.get(owner) ?? 0) + 1);
        }
        const ts = m.createdAt ? new Date(m.createdAt).getTime() : NaN;
        if (Number.isFinite(ts) && (latestWrite === undefined || ts > latestWriteMs)) {
          latestWrite = m.createdAt;
          latestWriteMs = ts;
        }
        if (m.agentId) {
          let row = memoryAgentAggregates.get(m.agentId);
          if (!row) {
            row = { memoryCount: 0, hashFallback: 0, writes24h: 0, lastWriteAt: null, usageCount: 0 };
            memoryAgentAggregates.set(m.agentId, row);
          }
          row.memoryCount++;
          row.usageCount += (m.usageCount ?? 0);
          if (!m.embeddingModel || m.embeddingModel === "hash-512d") row.hashFallback++;
          if (Number.isFinite(ts)) {
            if (ts >= cutoff24h) row.writes24h++;
            if (!row.lastWriteAt || ts > new Date(row.lastWriteAt).getTime()) {
              row.lastWriteAt = m.createdAt;
            }
          }
        }
      }
      const hashFallback = modelCounts["hash-512d"] ?? 0;
      const withEmbeddings = total - hashFallback;
      const realModels = Object.keys(modelCounts).filter((k) => k !== "hash-512d");
      stats.memories = {
        total,
        withEmbeddings,
        hashFallback,
        modelCounts,
        byDurability,
        archived,
        expired,
      };
      if (total > 0 && latestWrite !== undefined) stats.lastWrite = latestWrite;
      // Hash-fallback coverage — tiered by percentage. Thresholds are
      // first-pass defaults; Kern's review on ops-n4n may tune them.
      if (total > 0) {
        const pct = Math.round((hashFallback / total) * 100);
        if (pct >= 10) {
          warnings.push({
            level: "warn",
            message: `${hashFallback}/${total} (${pct}%) memories are hash-fallback — run: flair reembed --stale-only --dry-run`,
          });
        }
      }
      // Mixed embedding SPACES — searches across vector spaces return garbage.
      // Count distinct SPACES, not raw stamps: after the engine-qualified stamp
      // (embedding-space-guard slice 1) a healthy corpus can carry BOTH the
      // qualified id (`gguf:…`) and its bare-name equivalent (today's rows) for
      // the SAME space — normalize so that pairing is one space, not a false
      // "mixed" warning. A genuine multi-space corpus (a real mid-flight
      // re-embed) still trips it, and that is exactly when the query-time guard
      // degrades recall to keyword-only.
      const distinctSpaces = new Set(
        realModels.map((k) => normalizeStamp(k)).filter((s): s is string => s !== null),
      );
      // Always keep counts — a uniformly stale pre-flip corpus is one space
      // and must still name embedding-stamp (Bugbot High on flair#1606).
      memoryScanOk = true;
      memoryModelCounts = modelCounts;
      if (distinctSpaces.size > 1) mixedEmbeddingSpaces = true;
      memoryScanComplete = true;
    } catch { stats.memories = null; }

    // ── Agent stats ──
    try {
      const agents: any[] = [];
      for await (const a of db.flair.Agent.search({})) agents.push(a);
      type AgentRow = {
        id: string;
        memoryCount: number;
        hashFallback: number;
        writes24h: number;
        lastWriteAt: string | null;
        // Slice 1b (flair-quality-slice1b): sum of Memory.usageCount across an
        // agent's memories — the citation-rate signal `flair quality` needs.
        // The Memory scan above projects usageCount, so the sum needs no query.
        usageCount: number;
      };
      const blank = (id: string): AgentRow => ({
        id, memoryCount: 0, hashFallback: 0, writes24h: 0, lastWriteAt: null, usageCount: 0,
      });
      // The count, the names and the table all come from one map keyed by
      // Agent id, so the admin total, names and row set describe the same
      // agents. A Memory row whose author has no Agent record — the
      // operator's `skill:using-flair` seed when the operator id was never
      // registered — is kept in a separate list, never added to `perAgent`
      // as if it were an agent (flair#3051).
      const perAgentMap = new Map<string, AgentRow>();
      for (const a of agents) {
        if (a.id) perAgentMap.set(a.id, blank(a.id));
      }
      const unregisteredMap = new Map<string, AgentRow>();
      // Only a completed Memory scan yields counts. A scan that threw part-way
      // leaves partial aggregates; counting them would report partial numbers
      // as facts, so the loop is skipped and every row below reports its
      // Memory-derived values as unknown.
      if (memoryScanComplete) {
        for (const [agentId, agg] of memoryAgentAggregates) {
          const known = perAgentMap.get(agentId);
          const row = known ?? unregisteredMap.get(agentId) ?? blank(agentId);
          row.memoryCount += agg.memoryCount;
          row.usageCount += agg.usageCount;
          row.hashFallback += agg.hashFallback;
          row.writes24h += agg.writes24h;
          if (agg.lastWriteAt && (!row.lastWriteAt || new Date(agg.lastWriteAt).getTime() > new Date(row.lastWriteAt).getTime())) {
            row.lastWriteAt = agg.lastWriteAt;
          }
          if (known) perAgentMap.set(agentId, row);
          else unregisteredMap.set(agentId, row);
        }
      }
      const agentIds = Array.from(perAgentMap.keys());
      const perAgentFull = memoryScanComplete
        ? Array.from(perAgentMap.values()).sort((a, b) => b.memoryCount - a.memoryCount)
        : agentIds.map((id) => ({
            id,
            memoryCount: null,
            hashFallback: null,
            writes24h: null,
            lastWriteAt: null,
            usageCount: null,
          }));
      const perAgent = isAdmin
        ? perAgentFull
        : perAgentFull.filter((r) => r.id === callerAgent || (r.memoryCount ?? 0) > 0);
      const unregisteredMemoryAuthors = Array.from(unregisteredMap.values())
        .sort((a, b) => b.memoryCount - a.memoryCount)
        .map((r) => ({ id: r.id, memoryCount: r.memoryCount }));
      stats.agents = {
        count: perAgentMap.size,
        names: isAdmin ? agentIds : undefined,
        perAgent,
        // A non-admin gets the de-duplicated Agent count — one per distinct
        // truthy Agent id, so a duplicate collapses and an id-less row is
        // not counted — and only the perAgent rows it may see: its own row
        // and rows with memories. unregisteredMemoryAuthors is undefined for
        // a non-admin. An admin gets that list only after a complete Memory
        // scan; null means the scan did not finish, so the answer is unknown
        // rather than empty or partial. The same rule covers each row's
        // Memory-derived values: they are null (unknown), never zero or a
        // partial count, when the scan did not complete.
        unregisteredMemoryAuthors: isAdmin
          ? (memoryScanComplete ? unregisteredMemoryAuthors : null)
          : undefined,
      };
    } catch { stats.agents = null; }

    // ── Relationships ──
    try {
      const rels: any[] = [];
      for await (const r of db.flair.Relationship.search({})) rels.push(r);
      if (rels.length === 0) {
        stats.relationships = null;
      } else {
        const active = rels.filter((r: any) => !r.validTo || new Date(r.validTo).getTime() > nowMs).length;
        stats.relationships = { total: rels.length, active };
      }
    } catch { stats.relationships = null; }

    // ── Soul ──
    try {
      const souls: any[] = [];
      for await (const s of db.flair.Soul.search({})) souls.push(s);
      stats.soulEntries = souls.length;
      // Soul entries have no severity dimension — they are keyed identity facts
      // (role / project / standards / …). A per-priority breakdown was dead
      // telemetry: nothing writes Soul.priority to anything but "standard", and
      // the `?? "standard"` fallback also mislabelled *unset* as *standard*, so
      // it always read 100% standard regardless of the data. Report the honest
      // dimension instead — a count per key.
      const byKey: Record<string, number> = {};
      for (const s of souls) {
        const k = (s.key ?? "(unkeyed)") as string;
        byKey[k] = (byKey[k] ?? 0) + 1;
      }
      stats.soul = { total: souls.length, byKey };
    } catch { stats.soulEntries = null; stats.soul = null; }

    // ── Federation ──
    try {
      // flair#1896: read the Instance rows the SAME way GET /FederationInstance
      // does — through readAllInstanceRows (the strict reader, which throws on a
      // row it cannot name) and decide with decideInstanceAnswer. A read that
      // FAILS is not "no instance": it must report unreadable, never a silent
      // null (swallowing a failed read as absent was the defect this fix ends).
      // Several rows are a refusal naming the prune, never a coin-toss pick of
      // whichever row the search happened to yield first.
      let instanceReport:
         | null
         | { id: string; role: string | null; status: string | null }
         | { multiple: true; count: number; remedy: string; rows?: { id: string; role: string | null; createdAt: string | null }[] }
         | { unreadable: true } = null;
      try {
        const instanceRows = await readAllInstanceRows();
        const instanceDecision = decideInstanceAnswer(instanceRows);
        if (instanceDecision.kind === "answer") {
          instanceReport = {
            id: instanceDecision.row.id,
            role: instanceDecision.row.role ?? null,
            status: instanceDecision.row.status ?? null,
           };
         } else if (instanceDecision.kind === "refuse-multiple") {
          const multi: { multiple: true; count: number; remedy: string; rows?: { id: string; role: string | null; createdAt: string | null }[] } = {
            multiple: true,
            count: instanceDecision.rows.length,
            remedy: INSTANCE_ROW_PRUNE_REMEDY,
           };
          if (isAdmin) {
            multi.rows = instanceDecision.rows.map((r) => ({
              id: r.id,
              role: r.role ?? null,
              createdAt: r.createdAt ?? null,
             }));
           }
          instanceReport = multi;
         }
         // "none" leaves instanceReport === null — exactly as before.
       } catch {
         // A failed read, or a row the reader could not name, is UNREADABLE —
         // never a silent null. (readAllInstanceRows throws in both cases.)
        instanceReport = { unreadable: true };
       }
      const peers: any[] = [];
      try { for await (const p of db.flair.Peer.search({})) peers.push(p); } catch { /* absent */ }
      const tokens: any[] = [];
      try { for await (const t of db.flair.PairingToken.search({})) tokens.push(t); } catch { /* absent */ }

      if (instanceReport === null && peers.length === 0) {
        stats.federation = null;
      } else {
        // flair#1499: derive connected/down from lastSyncAt, not stored
        // status. Pairing writes `paired`; a recent lastSyncAt is connected.
        // Revoked rows are counted separately and never drive the >24h warning.
        // flair#1146: name the measure so "connected" cannot be read as TCP.
        // Do not substitute memory lastWrite for lastSyncAt.
        const liveness = summarizePeerLiveness(peers, nowMs);
        const peersBlock = {
          total: liveness.total,
          connected: liveness.connected,
          disconnected: liveness.disconnected,
          revoked: liveness.revoked,
          unknown: liveness.unknown,
          measuredBy: PEER_LIVENESS_MEASURED_BY,
        };
        const pendingTokens = tokens.filter(
          (t: any) => !t.consumedBy && t.expiresAt && new Date(t.expiresAt).getTime() > nowMs,
        ).length;
        stats.federation = {
          instance: instanceReport,
          peers: peersBlock,
          pendingTokens,
          peerList: isAdmin
            ? peers.map((p: any) => ({
                id: p.id,
                role: p.role,
                status: p.status,
                lastSyncAt: p.lastSyncAt ?? null,
                liveness: classifyPeerLiveness(p, nowMs),
              }))
            : undefined,
        };
        const disconnectWarn = federationPeersAllDisconnectedWarning(liveness);
        if (disconnectWarn) warnings.push(disconnectWarn);
        if (pendingTokens > 0) {
          warnings.push({ level: "info", message: `${pendingTokens} pairing token(s) unconsumed` });
        }
      }
    } catch { stats.federation = null; }

    // ── OAuth / IdP ──
    try {
      const clients: any[] = [];
      try { for await (const c of db.flair.OAuthClient.search({})) clients.push(c); } catch { /* absent */ }
      const idps: any[] = [];
      try { for await (const i of db.flair.IdpConfig.search({})) idps.push(i); } catch { /* absent */ }
      let activeTokens = 0;
      let tokensAvailable = true;
      try {
        const toks: any[] = [];
        for await (const t of db.flair.OAuthToken.search({})) toks.push(t);
        activeTokens = toks.filter((t: any) => {
          if (t.revokedAt) return false;
          if (t.expiresAt && new Date(t.expiresAt).getTime() < nowMs) return false;
          return true;
        }).length;
      } catch { tokensAvailable = false; }

      if (clients.length === 0 && idps.length === 0) {
        stats.oauth = null;
      } else {
        stats.oauth = {
          clients: clients.length,
          idpConfigs: idps.length,
          activeTokens: tokensAvailable ? activeTokens : 0,
          clientList: isAdmin
            ? clients.map((c: any) => ({
                id: c.id,
                name: c.name,
                registeredBy: c.registeredBy ?? null,
                createdAt: c.createdAt ?? null,
              }))
            : undefined,
          idpList: isAdmin
            ? idps.map((i: any) => ({ id: i.id, name: i.name, issuer: i.issuer }))
            : undefined,
        };
      }
    } catch { stats.oauth = null; }

    // ── REM ──
    let nightlyRunFailed = false;
    let nightlyProbeOk = false;
    let nightlyInstalled: boolean | null = false;
    let nightlyDriverAgent: string | null = null;
    let nightlyDriverAgentKnown = false;
    try {
      const logsDir = join(homedir(), ".flair", "logs");
      const remLog = join(logsDir, "rem.jsonl");
      const nightlyLog = join(logsDir, "rem-nightly.jsonl");

      const tailJsonl = async (path: string, maxBytes = 256 * 1024): Promise<any[]> => {
        let fh: import("node:fs/promises").FileHandle | null = null;
        try {
          const st = await fsp.stat(path).catch(() => null);
          if (!st) return [];
          const start = Math.max(0, st.size - maxBytes);
          const len = st.size - start;
          if (len === 0) return [];
          fh = await fsp.open(path, "r");
          const buf = Buffer.alloc(len);
          await fh.read(buf, 0, len, start);
          return buf
            .toString("utf-8")
            .split("\n")
            .filter((l) => l.trim())
            .map((l) => { try { return JSON.parse(l); } catch { return null; } })
            .filter(Boolean);
        } catch { return []; }
        finally { if (fh) await fh.close().catch(() => {}); }
      };

      const remRecords = await tailJsonl(remLog);
      const findLast = (kind: string) => {
        for (let i = remRecords.length - 1; i >= 0; i--) {
          const r = remRecords[i];
          if (r && (r.kind === kind || r.type === kind)) return r.at ?? r.ts ?? r.timestamp ?? null;
        }
        return null;
      };
      const lastLightAt = findLast("light");
      const lastRapidAt = findLast("rapid");
      const lastRestorativeAt = findLast("restorative");

      // File presence only proves the scheduler templates were written —
      // NOT that launchctl/systemctl actually loaded the job. A
      // `systemctl --user enable --now` that fails (e.g. no session bus)
      // still leaves the timer file on disk, so file-existence alone would
      // report "enabled" for a scheduler that has nothing scheduled
      // (flair#850). Query genuine active state once the file is known to
      // exist; async + short-timeout so a slow/hung service manager can't
      // stall this request.
      let nightlyEnabled: boolean | null = null;
      const plat = platform();
      if (plat === "darwin" || plat === "linux") {
        const schedulerPath = plat === "darwin"
          ? join(homedir(), "Library", "LaunchAgents", "dev.flair.rem.nightly.plist")
          : join(homedir(), ".config", "systemd", "user", "flair-rem-nightly.timer");
        const unitPath = plat === "darwin" ? schedulerPath
          : join(homedir(), ".config", "systemd", "user", "flair-rem-nightly.service");
        const probeError = (path: string, error?: unknown): void => {
          const code = (error as NodeJS.ErrnoException)?.code ?? "error code unavailable";
          warnings.push({ level: "warn", message: `REM nightly driver state unknown: ${isAdmin ? path : redactHome(path)} (${code})` });
        };
        const filePresent = async (path: string): Promise<boolean | null> => {
          try {
            await fsp.stat(path);
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
            probeError(path, error);
            return null;
          }
        };
        const [schedulerPresent, unitPresent] = await Promise.all([
          filePresent(schedulerPath),
          plat === "darwin" ? Promise.resolve(true) : filePresent(unitPath),
        ]);
        nightlyInstalled = schedulerPresent === null || unitPresent === null
          ? null : schedulerPresent && unitPresent;
        if (plat === "linux" && schedulerPresent !== null && unitPresent !== null
          && schedulerPresent !== unitPresent) {
          const orphan = schedulerPresent ? "timer" : "service";
          const orphanPath = schedulerPresent ? schedulerPath : unitPath;
          warnings.push({ level: "warn", message: `REM nightly orphan ${orphan} file: ${isAdmin ? orphanPath : redactHome(orphanPath)}` });
        }
        if (nightlyInstalled === true) {
          try {
            const { queryActiveStateAsync } = await import("../src/rem/scheduler.js");
            nightlyEnabled = await queryActiveStateAsync(plat);
            if (nightlyEnabled === null) probeError(schedulerPath);
          } catch (error) {
            nightlyEnabled = null;
            probeError(schedulerPath, error);
          }
          try {
            const unitText = await fsp.readFile(unitPath, "utf-8");
            const agent = plat === "darwin"
              ? unitText.match(/<key>FLAIR_AGENT_ID<\/key>\s*<string>([^<]+)<\/string>/)?.[1].trim() ?? null
              : systemdAgentId(unitText);
            if (agent) { nightlyDriverAgent = agent; nightlyDriverAgentKnown = true; }
          } catch (error) {
            probeError(unitPath, error);
          }
        } else if (nightlyInstalled === false) {
          nightlyEnabled = false;
        }
      }
      nightlyProbeOk = true;

      const nightlyRecords = await tailJsonl(nightlyLog);
      const lastNightlyRec = nightlyRecords[nightlyRecords.length - 1];
      nightlyRunFailed = lastNightlyRec?.status === "failed";
      const lastNightlyAt = lastNightlyRec ? (lastNightlyRec.at ?? lastNightlyRec.ts ?? lastNightlyRec.timestamp ?? null) : null;

      // Newest distillation from a completed cycle with no errors or skips, observed in the server-local log tail.
      let lastDistilledAt: string | null = null;
      const completeDistillation = (rec: any): boolean => rec?.status === "completed"
        && !rec.errors?.length && !rec.skips?.length && !rec.distill?.aborted
        && typeof rec.distilledAt === "string" && Number.isFinite(Date.parse(rec.distilledAt))
        && Number.isInteger(rec.distill?.gathered) && rec.distill.gathered > 0;
      const lastDistillationIncomplete = !!lastNightlyRec && !completeDistillation(lastNightlyRec);
      for (let i = nightlyRecords.length - 1; i >= 0; i--) {
        const rec = nightlyRecords[i];
        if (completeDistillation(rec)) {
          lastDistilledAt = rec.distilledAt;
          break;
        }
      }

      let pendingCandidates: number | null = null;
      try {
        let count = 0;
        for await (const c of db.flair.MemoryCandidate.search({})) {
          if (c.status === "pending") count++;
        }
        pendingCandidates = count;
      } catch { pendingCandidates = null; }

      const allNull =
        !lastLightAt &&
        !lastRapidAt &&
        !lastRestorativeAt &&
        nightlyEnabled === null &&
        !lastNightlyAt &&
        !lastDistilledAt &&
        pendingCandidates === null;
      if (allNull) {
        stats.rem = null;
      } else {
        stats.rem = {
          lastLightAt,
          lastRapidAt,
          lastRestorativeAt,
          nightlyEnabled,
          lastNightlyAt,
          lastDistilledAt,
          lastDistillationIncomplete,
          pendingCandidates,
        };
        if (nightlyEnabled && lastNightlyAt && nowMs - new Date(lastNightlyAt).getTime() > 48 * 3600 * 1000) {
          warnings.push({ level: "warn", message: "nightly REM hasn't run in >48h" });
        }
        if (nightlyInstalled && nightlyEnabled === false) {
          warnings.push({ level: "warn", message: "REM nightly scheduler files are written but not active — nothing is scheduled (see `flair rem nightly status`)" });
        }
      }
    } catch { stats.rem = null; }

    // Build this after REM discovery, including its unavailable-state fallback.
    // Health does not read the scheduler's next-run time. The existing audit
    // row does carry status.
    if (stats.memories?.expired > 0) {
      const nightlyHint = stats.rem?.nightlyEnabled === true
        ? nightlyRunFailed
          ? "nightly is enabled, but its last logged run failed — inspect ~/.flair/logs/rem-nightly.jsonl on the server"
          : "nightly is enabled"
        : stats.rem?.nightlyEnabled === false
          ? "automate: flair rem nightly enable (includes validTo archival)"
          : "nightly state is unknown — check: flair rem nightly status";
      const driver: NightlyDriverFacts = {
        installed: nightlyProbeOk ? nightlyInstalled : null,
        agent: nightlyDriverAgent,
        agentKnown: nightlyDriverAgentKnown,
      };
      const breakdown = summarizeExpiredByAgent(expiredAgentCounts, driver);
      stats.memories.expiredByAgent = breakdown;
      warnings.push({
        level: "warn",
        message: `${stats.memories.expired} memories have expired validTo but aren't archived\n` +
          expiredByAgentWarningLines(breakdown) +
          "    clear now: flair rem light (archives expired validTo; preview: --dry-run)\n" +
          `    ${nightlyHint}`,
      });
    }

    // ── Dedup clusters (flair-quality Slice 1c) ──
    // Cheap read: a single small stat file, not a recomputation. The
    // computation itself is a nightly server-side sweep (POST
    // /MemoryDedupStats, triggered once per REM nightly cycle — see
    // src/rem/runner.ts + resources/MemoryDedupStats.ts's module doc) that
    // NEVER runs inline with a GET /HealthDetail request. `null` covers both
    // "REM hasn't computed it yet" (fresh instance) and "file unreadable" —
    // `flair quality` renders either as an honest gap, never a false zero.
    try {
      const raw = await fsp.readFile(REM_DEDUP_STATS_PATH, "utf-8");
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed.clusterCount === "number" &&
        typeof parsed.largestClusterSize === "number" &&
        typeof parsed.totalMemoriesInClusters === "number" &&
        typeof parsed.computedAt === "string"
      ) {
        stats.dedup = {
          clusterCount: parsed.clusterCount,
          largestClusterSize: parsed.largestClusterSize,
          totalMemoriesInClusters: parsed.totalMemoriesInClusters,
          computedAt: parsed.computedAt,
        };
      } else {
        stats.dedup = null;
      }
    } catch { stats.dedup = null; }

    // ── Migrations (flair#695: zero-touch boot-keyed auto-migration) ──
    // `{ id, rowsDone, rowsRemaining, state }` per registered migration, per
    // flair#695 §A. `cyclePhase: "pre-hash"` is the
    // "pre-flight integrity check in progress" state the K&S verdict calls
    // for; a halted migration surfaces here (with `reason`) AND as a
    // warning below so it's visible without a separate lookup.
    //
    // flair#812: the dataDir is resolved by the shared, READ-ONLY resolver
    // (resources/migrations/data-dir.ts) rather than the old
    // `HDB_ROOT ?? homedir()/.flair/data` expression duplicated here — that
    // env var is never set by anything, so the left branch was dead and the
    // path silently disagreed with wherever the boot cycle actually wrote.
    // `lastCycleError` is surfaced so `flair doctor` can name WHY a cycle
    // didn't run, not merely that it didn't.
    try {
      const migrationsDataDir = resolveMigrationDataDirForRead();
      const rawSnapshot = getMigrationStatusSnapshot(migrationsDataDir);
      const redactReason = (reason: string | undefined): string | undefined =>
        reason ? "details redacted; consult the operator log or an administrator" : reason;
      const snapshot = isAdmin ? rawSnapshot : {
        ...rawSnapshot,
        lastCycleError: redactReason(rawSnapshot.lastCycleError),
        migrations: rawSnapshot.migrations.map((m) => ({
          ...m,
          // Row ids are operator detail, like the state-file path below:
          // verified non-admin callers get the count only (flair#2840).
          unconfirmedIds: undefined,
          reason: m.state === "completed" && m.reason
            ? "recorded complete; not re-verified this boot"
            : redactReason(m.reason),
        })),
      };
      stats.migrations = {
        cyclePhase: snapshot.cyclePhase,
        lastCycleAt: snapshot.lastCycleAt ?? null,
        lastCycleError: snapshot.lastCycleError ?? null,
        migrations: snapshot.migrations,
        // flair#1800: the durable record can lag the in-memory outcome — a
        // failed state.json write is surfaced here so "completed" here does
        // not read as "recorded". Read-only; no new endpoint.
        // { path: string | null, lastWriteError: { migrationId, at, message? } | null }
        //
        // flair#1800 review C2 (information disclosure): allowRead is
        // allowVerified, so verified NON-admin agents reach this — and the path
        // (an absolute <dataDir>/.migrations/state.json) plus the raw fs error
        // message (which can embed that path) are absolute paths the resource
        // keeps admin-only elsewhere (the disk block below does
        // `isAdmin ? dataDir : redactHome(dataDir)`). Same idiom here.
        stateFile: {
          path: snapshot.stateFile.path
            ? isAdmin
              ? snapshot.stateFile.path
              : redactHome(snapshot.stateFile.path)
            : null,
          lastWriteError: snapshot.stateFile.lastWriteError
            ? isAdmin
              ? snapshot.stateFile.lastWriteError
              : {
                  migrationId: snapshot.stateFile.lastWriteError.migrationId,
                  at: snapshot.stateFile.lastWriteError.at,
                }
            : null,
        },
      };
      for (const m of snapshot.migrations) {
        if (m.state === "halted" || m.state === "failed") {
          warnings.push({ level: "warn", message: `migration '${m.id}' ${m.state}${m.reason ? `: ${m.reason}` : ""} — see \`flair doctor\`` });
        } else if (m.state === "completed" && (m.rowsUnconfirmed ?? 0) > 0) {
          warnings.push({
            level: "warn",
            message: `migration '${m.id}' completed with ${m.rowsUnconfirmed} row(s) it could not confirm`,
          });
        }
      }
      // The boot trigger sets `scheduled` synchronously at module load, so
      // `idle` here means resources/migration-boot.js never loaded — the
      // instance is running a build whose migration trigger is absent or
      // failed to import, and NO migration will ever run on it.
      if (snapshot.cyclePhase === "idle" && snapshot.migrations.length > 0) {
        warnings.push({
          level: "warn",
          message:
            "migration boot cycle never fired on this instance (cyclePhase=idle) — no migration will run until this is resolved; see `flair doctor`",
        });
      }
      if (memoryScanOk) {
        const stamp = snapshot.migrations.find((m) => m.id === EMBEDDING_STAMP_ID);
        const outstanding = describeStampOutstanding({
          modelCounts: memoryModelCounts,
          currentModelId: getModelId(),
          migration: stamp,
          cyclePhase: snapshot.cyclePhase,
          lastCycleError: snapshot.lastCycleError,
        });
        if (outstanding.outstanding) {
          warnings.push({ level: "warn", message: outstanding.warning });
        } else if (mixedEmbeddingSpaces) {
          const list = Object.entries(memoryModelCounts)
            .filter(([k, n]) => k !== "hash-512d" && n > 0)
            .map(([k, n]) => `${k}:${n}`)
            .join(", ");
          warnings.push({
            level: "warn",
            message: `multiple embedding models in use (${list}) — cross-model search unreliable; run: flair reembed against one model`,
          });
        }
      }
    } catch {
      stats.migrations = null;
      if (memoryScanOk) {
        const outstanding = describeStampOutstanding({
          modelCounts: memoryModelCounts,
          currentModelId: getModelId(),
        });
        if (outstanding.outstanding) {
          warnings.push({ level: "warn", message: outstanding.warning });
        } else if (mixedEmbeddingSpaces) {
          warnings.push({
            level: "warn",
            message: `multiple embedding models in use — cross-model search unreliable; run: flair reembed against one model`,
          });
        }
      }
    }

    // ── Disk ──
    // flair#812: same shared read-only resolution as the migrations section
    // above, so `disk.dataDir` names the directory migrations actually use.
    try {
      const dataDir = resolveMigrationDataDirForRead();
      const snapshotDir = join(homedir(), ".flair", "snapshots");

      const dirSize = async (root: string, maxDepth = 6): Promise<number | null> => {
        if (!(await exists(root))) return null;
        let total = 0;
        const walk = async (p: string, depth: number): Promise<void> => {
          if (depth > maxDepth) return;
          let entries: import("node:fs").Dirent[];
          try { entries = await fsp.readdir(p, { withFileTypes: true }); } catch { return; }
          const subdirs: string[] = [];
          const files: string[] = [];
          for (const e of entries) {
            const full = join(p, e.name);
            if (e.isDirectory()) subdirs.push(full);
            else if (e.isFile()) files.push(full);
          }
          const sizes = await Promise.all(files.map((f) => fsp.stat(f).then((s) => s.size).catch(() => 0)));
          total += sizes.reduce((a, b) => a + b, 0);
          await Promise.all(subdirs.map((d) => walk(d, depth + 1)));
        };
        await walk(root, 0);
        return total;
      };

      const [dataBytes, snapshotBytes] = await Promise.all([dirSize(dataDir), dirSize(snapshotDir)]);
      if (dataBytes === null && snapshotBytes === null) {
        stats.disk = null;
      } else {
        stats.disk = {
          dataDir: isAdmin ? dataDir : redactHome(dataDir),
          dataBytes: dataBytes ?? 0,
          snapshotDir: isAdmin ? snapshotDir : redactHome(snapshotDir),
          snapshotBytes: snapshotBytes ?? 0,
        };
      }
    } catch { stats.disk = null; }

    // ── Bridges ──
    try {
      const cwd = process.cwd();
      const candidates = [join(cwd, "node_modules"), join(homedir(), ".flair", "node_modules")];
      const installed = new Set<string>();
      await Promise.all(candidates.map(async (base) => {
        if (!(await exists(base))) return;
        try {
          const names = await fsp.readdir(base);
          for (const name of names) {
            if (name.startsWith("flair-bridge-")) installed.add(name);
          }
        } catch { /* skip */ }
      }));
      if (installed.size === 0) {
        stats.bridges = null;
      } else {
        stats.bridges = {
          installed: Array.from(installed).sort(),
          lastImport: null,
          lastExport: null,
        };
      }
    } catch { stats.bridges = null; }

    // ── Warnings ──
    stats.warnings = warnings;

    // ── Process info ──
    // version: the RUNNING process's own build stamp (dist/build-info.json,
    // flair#1076) — used by `flair upgrade`'s post-restart verification
    // (flair#635) to prove the new code is actually serving, not just
    // installed on disk. Falls back to the package.json resolver when no
    // stamp exists; buildCommit mirrors /Health's field (always present,
    // null when built outside a git work tree).
    const build = resolveBuildInfo();
    stats.version = build?.version ?? resolveVersion();
    stats.buildCommit = build?.commit ?? null;
    stats.pid = process.pid;
    stats.uptimeSeconds = Math.floor(process.uptime());

    return stats;
  }
}

// flair#2084: an MQTT SUBSCRIBE to these classes is decided by the principal policy (subscribe-admission.ts).
import { admitResourceSubscriptions } from "./subscribe-admission.js";
admitResourceSubscriptions(Health, HealthDetail);
