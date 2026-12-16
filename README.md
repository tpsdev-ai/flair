# 🎖️ Flair

[![CI](https://github.com/tpsdev-ai/flair/actions/workflows/test.yml/badge.svg)](https://github.com/tpsdev-ai/flair/actions/workflows/test.yml)
[![Docker Test](https://github.com/tpsdev-ai/flair/actions/workflows/docker-test.yml/badge.svg)](https://github.com/tpsdev-ai/flair/actions/workflows/docker-test.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)

> **The identity and memory substrate for AI agents. Crypto-pinned. Federated. Self-hosted.**

Every agent framework gives you chat history. None give you *identity*. Flair gives an agent three things that survive a restart and follow it between orchestrators: an **identity** it proves with an Ed25519 keypair, **memory** it searches by meaning rather than by keyword, and a **soul** — the personality, values and procedures that make it *that* agent.

## Quick start

Runs on a laptop, a VPS, or anywhere Node does. Needs **Node.js `^22.18.0 || >=24.0.0`**.

```bash
# 1. Install the CLI (no sudo)
npm install -g @tpsdev-ai/flair

# 2. Verify the command is on your PATH
flair --version

# 3. Bootstrap the instance and register an agent
flair init --agent mybot

# 4. Write a memory
flair memory add --agent mybot "Harper v5 sandbox blocks node:module but process.dlopen works"

# 5. Find it back by meaning, not by keyword
flair search --agent mybot "native addon loading in sandboxed runtimes"
```

If `flair --version` prints `command not found`, your npm global bin directory is not on `PATH`:

```bash
export PATH="$(npm prefix -g)/bin:$PATH"
```

Re-run `flair --version` to confirm, then continue.

Step 5 finds the memory you never keyword-matched:

```
  Harper v5 sandbox blocks node:module but process.dlopen works
  ( 2026-07-28 · standard · <score>% )
```

By default, that percentage displays semantic similarity with a small keyword-match
boost. Hybrid search combines semantic and lexical ranks to order results, so the
first result need not have the highest percentage or be near 100%. The percentage
is not a probability that the memory answers your question correctly.

`flair init --agent <id>` installs or reuses Harper, creates or reuses the agent's Ed25519 keypair, and checks semantic search. When wiring is enabled, it attempts to wire detected clients and may run an MCP smoke test for MCP client wiring.

> **Pass `--agent`.** A bare `flair init` bootstraps the instance and stops there — no agent, no keypair, no MCP wiring.

Full walkthrough with expected output at every step: **[docs/quickstart.md](docs/quickstart.md)**.

### One install, one binary

`npm install -g @tpsdev-ai/flair` puts a single command on your `PATH`: `flair`. Use a **user-writable npm global prefix** to install without sudo. The embedding model downloads to `<data-dir>/models` (default `~/.flair/data/models`), or `FLAIR_MODELS_DIR` when set.

> **Known install-size issue.** `npm install -g @tpsdev-ai/flair` currently pulls roughly 130 MB of React Native tooling that a Node install never uses — an optional dependency of Harper's SQL engine. It is inert and Flair runs normally. The durable fix is upstream ([harperfast/harper#1937](https://github.com/harperfast/harper/issues/1937)). Do **not** install with `--omit=optional` to avoid it: that also drops Harper's platform RocksDB binding, and Flair will not start.

Two MCP paths, on purpose. A client on this machine and a remote connector are different trust situations, and each has its own mechanism. The write-up that joins them is [docs/mcp-clients.md — Two MCP paths](docs/mcp-clients.md#two-mcp-paths).

- **Local client: the `npx` stdio adapter.** `@tpsdev-ai/flair-mcp` is a separate package and is not installed globally. `flair init --agent <id>` attempts to wire detected clients when wiring is enabled, using `npx -y @tpsdev-ai/flair-mcp@<version>` pinned to the CLI's version. The adapter sends requests to `FLAIR_URL`, signing with an Ed25519 key when one resolves and otherwise using configured administrator Basic credentials when available. Loopback HTTP is the right scheme on this machine (the adapter default is `http://localhost:19926`). A remote `FLAIR_URL` should use HTTPS.
- **Remote client: native `/mcp`.** A JSON-RPC endpoint inside the server, OAuth bearer, exposing the curated tools that the JSON-RPC `tools/list` method on `/mcp` returns. It is off by default: an unset `FLAIR_MCP_OAUTH` leaves `/mcp` unregistered; a truthy flag and a configured issuer make Flair attempt to mount it, while only a string that normalizes to `true` after trimming and case folding also enables the OAuth component. Set `FLAIR_MCP_OAUTH=true` to turn on both Flair's route and the OAuth component; `1`, `yes`, and `on` leave the component off, so the boot guard refuses to mount `/mcp`. Disabling the live component after mounting returns 503. OAuth client-metadata is fetched over HTTPS and refuses a private, loopback, or link-local host. Remote connectors need a publicly reachable HTTPS origin; `flair mcp enable` accepts loopback or unspecified targets for the local restart but refuses local issuers, while route registration itself does not enforce a public HTTPS issuer.
`@tpsdev-ai/flair-client` is likewise its own package: add it to a project when you want to call Flair from your own code ([JavaScript / TypeScript](#javascript--typescript)).

### Where the agent's key lives

`flair init --agent mybot` writes the private key to `~/.flair/keys/mybot.key` (mode `0600`) and the public half beside it as `mybot.pub`. Only the **public** key is registered on the instance; the private key never leaves the machine. `--keys-dir` writes both somewhere else.

**Back that file up — it is the agent's identity, and there is one copy.** Memories are not encrypted with it, so losing it costs the identity, not the data: the agent can no longer sign, and every HTTP call it makes fails. Recovery is `flair agent rotate-key mybot`, which mints a new pair and re-registers the public half — it needs the admin password `flair init` wrote to `~/.flair/admin-pass`, so back that up too. Otherwise treat the key like an SSH key: one per agent per host, never copied between machines ([docs/secrets-and-keys.md](docs/secrets-and-keys.md)).

Keys are how an agent *outside* the process proves who it is. Code running inside the same Harper instance needs no key at all — see [Embedded in a Harper app](#embedded-in-a-harper-app-in-process).

### Useful flags

```bash
flair init --agent mybot --client claude-code  # attempt to wire one client
flair init --agent mybot --no-mcp              # register the agent; skip MCP wiring
flair init --agent mybot --skip-soul           # skip the personality wizard
flair init --agent mybot --port 8000           # use a non-default port
```

### Lifecycle

```bash
flair status              # instance health, memory stats, agents
flair doctor              # diagnose common problems and suggest fixes
flair stop                # stop the instance
flair restart             # restart it
flair uninstall           # remove the service, keep data and keys
flair uninstall --purge   # remove data, keys, secrets, schedulers, and client wiring
                          # (the npm package is left; `npm uninstall -g @tpsdev-ai/flair`)
```

### Upgrading

`flair status` and `flair doctor` compare your installed version against the latest published release and print a nudge when you're behind:

```
⚠ flair 0.16.1 is behind — latest is 0.20.1 (4 minor versions behind). Run: flair upgrade
```

```bash
flair upgrade --check   # show the plan across flair, flair-mcp and the openclaw-flair plugin
flair upgrade           # apply it; the instance restarts automatically
```

A plain extracted tree (`npm pack` + systemd, not `npm install -g`)? `flair upgrade` detects it, or pass `--tree <dir>`. See [docs/upgrade.md](docs/upgrade.md#plain-tree--npm-pack-install).

Deployed to a Harper Fabric cluster instead of running locally? Use `flair upgrade --target <fabric-url>`.

## What it looks like

![Flair: write a memory, find it by meaning, list of supported harnesses](docs/assets/flair-demo.gif)

Write a memory, then find it by meaning. The same memory is visible to every harness in the catalog.

![Flair cross-orchestrator: one agent, one memory store, three MCP-capable CLIs](docs/assets/flair-cross-orchestrator.gif)

One Ed25519 identity, one memory store, three MCP-capable CLIs. A memory written from Claude Code is retrievable from Codex CLI and Gemini CLI a moment later. Identity and history aren't bound to one orchestrator's runtime.

## One agent, every harness

```
┌──────────────────────────────────────────────────────────────────┐
│  same agent, same memory, every harness                          │
│                                                                  │
│  Claude Code  ─┐                                                 │
│  Cursor       ─┤                                                 │
│  Codex CLI    ─┼─[ flair-mcp ]─┐                                 │
│  Gemini CLI   ─┤               │                                 │
│  Continue.dev ─┤               │   ┌──────────────────────┐      │
│  Goose        ─┘               ├─▶ │  Flair (self-hosted) │      │
│  LangGraph   ─[ langgraph-flair ]──│  Ed25519 / HNSW /    │      │
│  OpenClaw    ─[ openclaw-flair  ]──│  Soul + Memory       │      │
│  n8n         ─[ n8n-nodes-flair ]──└──────────┬───────────┘      │
│  Hermes      ─[ hermes-flair    ]─┘           │ federation       │
│  Pi agent    ─[ pi-flair        ]─┘           │ (hub/spoke)      │
│                                               ▼                  │
│                                    ┌──────────────────────┐      │
│                                    │  Flair (Fabric hub)  │      │
│                                    └──────────────────────┘      │
└──────────────────────────────────────────────────────────────────┘
```

Choose your harness from the [full integrations catalog →](docs/integrations.md).

## How it works

Flair is a native [Harper v5](https://harper.fast) application. Harper handles HTTP, persistence (RocksDB), and application logic in one process — self-hosted, with no sidecars, no vector database and no embedding API.

```
Agent ──[Ed25519-signed request]──▶ Flair (Harper)
                                      ├── Auth middleware (verify signature)
                                      ├── Identity (Agent + Integration tables)
                                      ├── Memory (write → auto-embed → store)
                                      ├── Soul (permanent personality/values)
                                      └── Search (semantic + keyword, ranked)
```

Embeddings are generated in-process by [nomic-embed-text](https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF) (768-dim) via a Harper plugin, on CPU or GPU (Metal, CUDA). No API calls, no sidecar, no network hop. **[Supply-chain policy](docs/supply-chain-policy.md)** covers the bake-time and dependency pinning that keep it that way.

Requests are signed as `agentId:timestamp:nonce:METHOD:<path+query>` and verified against the agent's registered public key, with a 30-second replay window and nonce deduplication.

See **[DESIGN.md](https://github.com/tpsdev-ai/flair/blob/main/DESIGN.md)** for the invariants behind the three primitives — why they're shaped the way they are.

## Features

| Feature | What it does |
|---|---|
| **Semantic memory** | Auto-embedded on write. Search by meaning, not keywords. |
| **Tiered durability** | Four tiers; each states what it does and does not guarantee. permanent — routine maintenance never reaps or age-archives it (an expired validTo archives an eligible row; an acquired expiresAt never reaps it); it never decays; bootstrap considers the bootstrapping agent's own permanent memories before recent rows, subject to scope, expiry/closure and the token budget. persistent — routine maintenance never reaps or age-archives it (an expired validTo archives an eligible row; an acquired expiresAt never reaps it). standard — routine maintenance archives it once its validTo passes or, as a session note, after 30 days. ephemeral — routine maintenance reaps it once its TTL (24h by default) passes. No tier adds a flush, fsync, backup or replica acknowledgement: an explicit delete (owner or admin) or a store failure can end any of them. |
| **Temporal validity** | `validFrom` / `validTo` bounds. Expired memories drop out of search and bootstrap automatically. |
| **Trust-graded recall** | Opt-in per-result evidence: provenance, usage signal, freshness, supersession. Confidence bands (`strong`/`moderate`/`breadcrumb`) and first-class **abstention** when nothing clears the floor. |
| **Relationship graph** | Entity-to-entity triples with temporal bounds, queryable alongside semantic memory. |
| **Auto entity detection** | Entities extracted from memory content on write. No tagging required. |
| **Predictive bootstrap** | Cold-start context selected from active project, recent activity and agent role — not just recency. |
| **Multi-agent** | One instance, any number of agents, each with its own keys, memories and soul. |
| **Federation** | Hub-and-spoke sync between instances using signed requests and pairing tokens. Non-hub peers sync only rows treated as self-originated; the nonce store rejects replayed signed requests. [docs/federation.md](docs/federation.md) |
| **Memory hygiene (REM)** | On-demand (`flair rem rapid`) and scheduled nightly distillation. `flair rem promote` requires a rationale; nightly REM auto-promotes eligible ADK and continuity candidates. [docs/rem.md](docs/rem.md) |
| **Memory bridges** | Import/export to foreign memory systems via a YAML descriptor or a code plugin. [docs/bridges.md](docs/bridges.md) |
| **Real-time feeds** | Administrators subscribe to table changes over WebSocket/SSE; verified agents subscribe to changes to the memories they can read through `/FeedMemories`, and to soul changes through `/FeedSouls`. |
| **OAuth 2.1 server** | PKCE, dynamic client registration, standards-compliant token endpoint. Delegate auth to Flair without a separate IdP. [docs/auth.md](docs/auth.md) |
| **XAA** | Bind agent identities to Google Workspace, Azure AD or Okta accounts. |
| **Web admin** | Server-rendered UI for principals, connectors, IdPs and instance config. No separate dashboard service. |
| **Benchmarks** | [`flair-bench`](https://github.com/tpsdev-ai/flair/blob/main/packages/flair-bench/README.md) scores candidate embedding models against the same recall corpus Flair's CI gates on. Runs standalone — no Flair install, no server. |

Trust-graded recall reaches the authenticated HTTP API and the built-in `/mcp` tools today — the latter being off by default, see [One install, one binary](#one-install-one-binary). CLI, `@tpsdev-ai/flair-client` and `flair-mcp` exposure is a follow-up. REM needs a configured generative backend (Ollama, OpenAI, Anthropic, …) — without one, `flair rem rapid` fails with `Reflection error: No generative backend configured`.

## How Flair compares

Every product here does semantic recall over stored memories. These are the dimensions they actually differ on.

| | Flair | Mem0 | Honcho | Letta (MemGPT) | [SageOx](https://sageox.ai) | Built-ins (OAI/Anthropic/Google) |
|---|---|---|---|---|---|---|
| **Where memories live** | infrastructure you run | self-host or Mem0 Cloud | self-host or hosted API | self-host or Letta Cloud | SageOx cloud | vendor cloud |
| **Memory is scoped to** | the agent, via an Ed25519 keypair | tenant / user | per-user tenant | the runtime | the team | the account |
| **Reaches other orchestrators** | Coding assistants, workflow engines, and agent frameworks ([catalog](docs/integrations.md)) | several | several | Letta's runtime | 14+ coding agents and editors, via hooks, plugins and instruction files | no |
| **Sync between instances you run** | hub/spoke federation | no | no | no | one hosted service | one hosted service |
| **Captures in-person conversation** | no | no | no | no | yes — Ox Dot | no |
| **Per-agent persistent character** | first-class (Soul) | optional | persona-shaped | optional | team context, not per-agent | no |

**Where Flair loses.** [SageOx's Ox Dot](https://sageox.ai) records in-person meetings, standups and whiteboard sessions and pipes them into shared context; Flair has no ambient capture of anything that isn't already text in a tool. Mem0's hosted sync is more polished. Honcho's persona model is more developed. Letta's integration with its own agent loop is tighter than anything Flair offers. And there is no Flair-operated cloud — running it is your job.

## Integration

Flair works with any agent runtime. Pick the path that fits yours — **[full catalog](docs/integrations.md)**.

### Claude Code / Cursor / Codex CLI / Gemini CLI (MCP)

`flair init --agent <id>` attempts to wire detected clients when wiring is enabled. To configure one by hand:

```json
// .mcp.json in your project root (Claude Code / Cursor format)
{
  "mcpServers": {
    "flair": {
      "command": "npx",
      "args": ["-y", "@tpsdev-ai/flair-mcp"],
      "env": { "FLAIR_AGENT_ID": "mybot" }
    }
  }
}
```

Then add to your `CLAUDE.md`: <!-- docs-freshness-allow: names a file in the reader's project -->

    At the start of every session, run mcp__flair__bootstrap before responding.

(`mcp__flair__bootstrap` is Claude Code's namespaced name for the server's `bootstrap` tool.) Use `flair bootstrap --agent <id>` when MCP is not wired — previewing context, scripts, or any agent that can run a shell command.

The `flair-mcp` tools are listed in the [shared tool descriptors](https://github.com/tpsdev-ai/flair/blob/main/packages/flair-tool-descriptors/src/index.ts). Memory follows the agent across CLIs — same instance, same identity, switch harness without losing state.

Per-CLI config snippets (Gemini CLI's `~/.gemini/settings.json`, Codex CLI's `~/.codex/config.toml`) are in **[docs/mcp-clients.md](docs/mcp-clients.md)**; a deeper Claude Code walk-through is in [docs/claude-code.md](docs/claude-code.md).

### OpenClaw

```bash
openclaw plugins install @tpsdev-ai/openclaw-flair
```

Auto-detects the agent identity, provides `memory_store` / `memory_search` / `memory_get`, and provides bootstrap context from `before_prompt_build` (requires host opt-in). See the [plugin README](https://github.com/tpsdev-ai/flair/blob/main/packages/openclaw-flair/README.md).

### n8n

```
Settings → Community Nodes → Install → @tpsdev-ai/n8n-nodes-flair
```

Three nodes: **Flair Chat Memory** (Memory port), **Flair Search** (Tool port), **Flair Write** (Main connections). Setup and security guidance in **[docs/n8n.md](docs/n8n.md)** — read the auth note below first.

### Flair CLI

Any agent that can run a shell command can use Flair directly.

```bash
flair memory add --agent mybot "learned something important"
flair search --agent mybot "that important thing"
flair soul set --agent mybot --key role --value "Security reviewer" --admin-pass-file ~/.flair/admin-pass
flair bootstrap --agent mybot --max-tokens 4000        # cold-start: soul + relevant memories
flair backup --output ./backup.json --admin-pass-file ~/.flair/admin-pass # logical JSON export
FLAIR_ADMIN_PASS="$(cat ~/.flair/admin-pass)" flair restore ./backup.json
```

For commands that declare `--admin-pass-file`, prefer it over `--admin-pass` to keep the secret out of `ps` and your shell history.

### JavaScript / TypeScript

```bash
npm install @tpsdev-ai/flair-client
```

```typescript
import { FlairClient } from '@tpsdev-ai/flair-client'

const flair = new FlairClient({
  url: 'http://localhost:19926',  // or remote: https://flair.example.com
  agentId: 'mybot',
  // key auto-resolved from ~/.flair/keys/mybot.key
})

await flair.memory.write('Harper v5 sandbox blocks bare imports')
const results = await flair.memory.search('native module loading')
const ctx = await flair.bootstrap({ maxTokens: 4000 })
await flair.soul.get('role')
```

No Harper, no embeddings — just HTTP and auth. Full API in the [client README](https://github.com/tpsdev-ai/flair/blob/main/packages/flair-client/README.md).

### HTTP API (any language)

Anything that can make an HTTP request and sign with Ed25519.

```bash
curl -H "Authorization: TPS-Ed25519 mybot:$TS:$NONCE:$SIG" \
  -X POST http://localhost:19926/SemanticSearch \
  -d '{"agentId": "mybot", "q": "deployment procedure", "limit": 5}'

curl -H "Authorization: TPS-Ed25519 mybot:$TS:$NONCE:$SIG" \
  -X PUT http://localhost:19926/Memory/mybot-123 \
  -d '{"id": "mybot-123", "agentId": "mybot", "content": "...", "durability": "standard"}'
```

Sign `agentId:timestamp:nonce:METHOD:<path+query>` with the agent's private key. Protocol in [SECURITY.md](SECURITY.md). Consolidated endpoint, auth-per-resource, and schema catalog: **[docs/api-reference.md](docs/api-reference.md)**.

### Embedded in a Harper app (in-process)

The second front door, and the one to take if your code already runs on Harper.

Flair *is* a Harper component. Deploy it into the instance your application already runs in and call its facade directly — `await agent.memory.write(...)` is a **method call**, not a network call. No second service to operate, no HTTP round trip, and no key to distribute: a caller in the same process is already inside the trust boundary and names the agent it is acting as, per call.

Adding it takes nothing away. The HTTP surface keeps serving MCP clients and remote agents exactly as before.

```javascript
import { server } from "harper";
import { Flair } from "@tpsdev-ai/flair";

const flair = new Flair(server);
const agent = flair.as("mybot");

await agent.memory.write("deploy runs at 0200 UTC", { durability: "standard" });
const hits = await agent.recall("deploy schedule", { limit: 5 });   // an array of hits
const record = await agent.memory.get(hits[0].id);                  // the stored row, or null
const recent = await agent.memory.search({ limit: 10 });           // an array of at most 10 rows
```

`databases.flair.Memory` is the **table** (raw storage); the exported `Memory` class is the **resource**, where auth, read-scoping, visibility and embedding live. `new Memory(...)` is not a substitute for `collectionResource` — a create needs a collection-bound instance only Harper can produce. Both helpers refuse a missing agent id rather than defaulting it, because a resource invoked with no context resolves to Flair's trusted `internal` verdict and runs unfiltered across every agent.

**This path needs no key at all.** Keys are how an agent *outside* the process proves who it is. Code running inside the same Harper instance asserts identity through the call context instead — `agentContext("mybot")` — which Flair reads and acts on with no signature, no `Agent`-table lookup and no registration. That is deliberate: same-process code could write the storage tables directly, so demanding a signature from it would be theatre. It is also why that id must come from your own server-side state and never from request data.

**→ [Embedding Flair in a Harper app](docs/embedding-in-a-harper-app.md)** — the whole in-process contract, measured against a real instance: resolving the resource, the table-vs-resource distinction that decides whether your memories are scoped at all, N agents in one process, and registering agents with no shell on the node.

### Co-hosted components

When another component runs in the same Harper as Flair, Flair owns its own admin and deactivation rules. Use the in-process facade (`new Flair(server).as(id)`) for its operations rather than `databases.flair.*` directly. For Flair's admin and deactivation answers, use the exported rules or the facade verdict:

```javascript
import { agentIsAdmin, isPrincipalDeactivated, Flair } from "@tpsdev-ai/flair";

const flair = new Flair(server);
const { exists, admin, active } = await flair.admin.principal("mybot");
```

`agentIsAdmin(agentId, row)` and `isPrincipalDeactivated(row)` are the predicate implementations Flair's own auth path uses — both re-export the same implementations — so they apply the same rule. A configured id decides admin with no row; a role-based admin decision and `active` need the current row. Admin is the configured `FLAIR_ADMIN_AGENTS` set or `role: "admin"` on the row; the `admin` Boolean is a stored mirror, not the authority (a stale or raw-written row can differ). `isPrincipalDeactivated(row)` returns true when `status` is present and not exactly `"active"`; that is what the deactivation check reports. `principal()` reads the Agent through Flair and returns `{ exists, admin, active }`; `exists` is true only for a row object for the requested id that carries no `error` field. A `null`, `undefined` or 404 read is absent; any other read result that is not such a row rejects. `active` is `exists && !isPrincipalDeactivated(row)`, so it is true only for a row the deactivation check does not flag, not the predicate's own result. It never returns the row itself.

### Auth across surfaces

Ordinary agents using Ed25519 keys sign network requests. They can write only their own records and read their own plus other agents' non-private memories. Administrator agent roles and administrator Basic credentials have broader authority, including access to private memories. Stdio MCP, Pi, LangGraph, and the wake runner can use administrator Basic auth when no signing key resolves; n8n requires a Harper administrator password in its credential; its node requests use FlairClient, which prefers a resolving Ed25519 key and otherwise uses the configured Basic credentials. See [SECURITY.md](SECURITY.md).

Treat n8n's credential as an instance-wide administrator credential: a workflow can read private memories and write under any agent ID. Use it only on an operator-controlled, single-tenant n8n instance with trusted workflow inputs. Full breakdown: [docs/auth.md](docs/auth.md#auth-across-surfaces-read-this-first).

In-process callers are a different model, not an exception to this one: they never sign, because identity is asserted through the call context rather than proven. Co-location *is* the grant — which is why Flair beside untrusted co-tenants on a shared instance is a different proposition to Flair inside your own app.

## Deployment

### Local (default)

```bash
flair init --agent mybot
```

Data stays on your machine. A single Harper process — no Docker, no cloud, no external services. If port `19926` is taken, `flair init --port 8000` records the choice in `~/.flair/config.yaml` for future commands.

### Remote Server

Run Flair on a VPS or cloud instance; agents connect over HTTPS.

```bash
# On the server: HTTP :19926 and the ops API :19925 stay on loopback (the default)
flair init --agent mybot --port 19926
# A TLS proxy on this host publishes them on other ports:
#   https :443 -> 127.0.0.1:19926, https :8443 -> 127.0.0.1:19925

# On each client, once, with an agent id of its own (an id that is already
# registered is refused). This step needs the remote instance's admin credential,
# which grants instance-wide administrator access: run it only on hosts the
# operator controls, and delete the file once the agent is added.
flair agent add otherbot --target https://your-server \
  --ops-target https://your-server:8443 --admin-pass-file ./remote-admin-pass
```

`--ops-target` names the operations API explicitly when it differs from the URL derived from `--target`.

### Harper Fabric

Managed hosting with multi-region replication and failover. Need a public URL for Cursor / Grok Bot / cloud agents? Start at **[docs/quickstart-fabric.md](docs/quickstart-fabric.md)**. Federation, pairing, and operator detail: **[docs/deploying-on-fabric.md](docs/deploying-on-fabric.md)**.

## Security

Full model, threat analysis and recommendations in [SECURITY.md](SECURITY.md).

- Ordinary agent keys use Ed25519 signatures and bind writes to their agent identity.
- Administrator agent roles and administrator Basic credentials have broader authority.
- Ordinary signed agents can read their own memories and other agents' non-private memories. Private memories are owner-only for ordinary agents; administrators can also read them.
- `Memory.post()` and `Memory.put()` are the calls behind `flair memory add`, MCP `memory_store` and the SDK writes. A new memory they write without a visibility takes a default from durability: `permanent`/`persistent` default to `shared`, `standard`/`ephemeral` to `private`. A write that names neither lands `private`, and an update through `Memory.put()` that names no visibility keeps the stored one, or stores `private` when it makes the row ephemeral and none is stored. Their write response names the visibility the record landed on whenever the record has one; the admin-only `_reindex` re-PUT, which rebuilds indexes for an existing row, does not return that response. `POST /FeedMemories` applies the same durability-keyed default to an ordinary (non-skill) new record that names no `visibility`: `permanent`/`persistent` land `shared`; `standard`, `ephemeral` and an omitted durability land `private`. To keep a new standard feed record org-readable, send `visibility: "shared"`. An update that names no visibility keeps a stored `private`/`shared` value, stores `private` when the update is `ephemeral` and none is stored, and otherwise leaves an absent stored value absent; the response (the stored record) names `visibility` only when the record has one. Say what you mean with `--visibility shared|private` (CLI) or `visibility` (MCP / SDK / feed).
- The admin password is generated by `flair init` and written to `~/.flair/admin-pass` (mode 0600). The CLI prints the path, never the value. Prefer `--admin-pass-file` over `--admin-pass` so it stays out of `ps` and shell history.
- Key rotation via `flair agent rotate-key`.
- Who can connect to a hosted Flair's native `/mcp` (which people, which apps, what they can reach) and how to revoke access: [docs/access-control.md](docs/access-control.md).

## Architecture

```
flair/
├── src/cli.ts                 # CLI entry point
├── src/commands/              # CLI command handlers
├── config.yaml                # Harper app configuration
├── schemas/*.graphql          # Agent, Memory, Soul, Federation, OAuth tables
├── resources/
│   ├── auth-middleware.ts     # Ed25519 verification + agent scoping
│   ├── embeddings-provider.ts # In-process nomic embeddings
│   ├── Memory.ts              # Durability enforcement + auto-embed
│   ├── Soul.ts                # Permanent-by-default personality
│   ├── SemanticSearch.ts      # Hybrid semantic + keyword search
│   ├── MemoryBootstrap.ts     # Cold-start context assembly
│   └── MemoryFeed.ts          # Real-time memory changes
├── packages/                  # flair-mcp, flair-client, openclaw-flair, n8n-nodes-flair,
│                              # langgraph-flair, hermes-flair, pi-flair, flair-bench
└── SECURITY.md                # Threat model + auth documentation
```

Key decisions:

- **Harper-native** — no Express, no middleware framework. Harper *is* the runtime.
- **In-process embeddings** — [nomic-embed-text](https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF) via [llama.cpp](https://github.com/ggerganov/llama.cpp), CPU or GPU. No OpenAI key needed.
- **Schema-driven** — GraphQL `@table @export` auto-generates REST CRUD; custom resources add durability guards, auto-embedding and search.

## Development

```bash
bun install          # install dependencies
bun run build        # compile TypeScript → dist/
bun run test:unit    # shared unit lane
```

Integration tests spin up a real Harper instance on a random port and tear it down afterwards — no mocks for the database layer. CI for pull requests to main and pushes to main runs unit and integration tests, type checks, dependency audit, Semgrep and CodeQL SAST. See [CONTRIBUTING.md](https://github.com/tpsdev-ai/flair/blob/main/CONTRIBUTING.md).

## Status

Flair is in active development and daily use. We dogfood it: the agents that build Flair use Flair for their own memory and identity.

Shipped: Ed25519 identity and auth · memory CRUD with durability enforcement and near-duplicate detection · in-process semantic embeddings · hybrid search with temporal intent detection · soul · relationship graph · auto entity detection · temporal validity · real-time feeds · predictive bootstrap · federation · OAuth 2.1 and XAA · web admin · REM memory hygiene · MCP server · OpenClaw plugin · client library · portable agent export/import · `flair upgrade`.

Next: git-backed memory sync · opt-in encryption at rest (AES-256-GCM per memory).

> **Note:** Flair runs on [Harper v5](https://harper.fast). We run it in production daily and track upstream closely. Pin your Harper version.

## License

[Apache 2.0](LICENSE)
