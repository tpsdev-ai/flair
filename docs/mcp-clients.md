# Flair via MCP — Claude Code, Gemini CLI, OpenAI Codex CLI

Flair ships an MCP server (`@tpsdev-ai/flair-mcp`) that any MCP-compatible client can use as its persistent memory + identity layer. One server, three (and counting) integrations. Switch between agent CLIs without losing your agent's memory.

This page is the install + config snippet for each of the three major CLIs. The bootstrap is the same:

1. Install Flair and create an agent identity (one-time, ~2 min).
2. Add the MCP server to your CLI of choice (1 command or 1 file).
3. Verify the agent can call `memory_search` / `memory_store`.

If you've never set up Flair before, do step 1 first. If Flair is already running and you have an agent ID, jump to your CLI section.

---

## Step 1 — Install Flair (do once)

Follow [the laptop quickstart](quickstart.md) through agent setup and
verification. Its `flair init --agent local` path creates the agent identity
and attempts to wire detected clients when wiring is enabled.
For the manual snippets below, replace `my-project` with the agent ID you
created (`local` if you followed the quickstart unchanged).

> **`flair: command not found` right after installing?** Your npm global prefix's bin dir isn't on PATH (common with a user prefix like `~/.npm-global`) — run `export PATH="$(npm prefix -g)/bin:$PATH"`, persist that line in your shell profile, and `flair doctor` will print the exact line for your shell any time.

Flair listens on `127.0.0.1:19926` by default; the stdio client's default URL is `http://localhost:19926`. The MCP server this page configures connects to it on demand, signing with an Ed25519 key when one resolves and otherwise using configured administrator Basic credentials when available; nothing leaves your machine unless you explicitly route to a remote Flair instance.

## Two MCP paths

The snippets below are the **local** path. Flair also has a native `/mcp` endpoint, and the two are not substitutes. The [README](../README.md#one-install-one-binary) names both; this section is why each exists.

| Client | Path | Auth |
|--------|------|------|
| MCP client on this machine (Claude Code, Cursor, Codex, Gemini, and the snippets below) | `npx -y @tpsdev-ai/flair-mcp@<version>` stdio adapter | Ed25519 over HTTP to the instance |
| Remote MCP client that must dial a public HTTPS origin | Native `/mcp` on the instance | OAuth bearer. Unmounted until `FLAIR_MCP_OAUTH=true` and a public issuer are set (otherwise the path 404s). |

Native `/mcp` is remote-only by design. The OAuth authorization server fetches client metadata over HTTPS and refuses private, loopback, and link-local hosts. `flair mcp enable` accepts loopback or unspecified targets for the local restart but refuses local issuers. Set `FLAIR_MCP_OAUTH=true` — that is the one value that enables both Flair's `/mcp` route and the OAuth component. A loopback Flair cannot be the origin those clients dial. The stdio adapter is the local path because it speaks the instance's Ed25519 HTTP API and does not need that public origin.

`flair init --agent <id>` attempts to wire detected local clients unless MCP wiring is disabled; bare `flair init` only initializes the instance. Turning on native `/mcp` is a separate operator step for a publicly reachable instance, documented from the API side in [api-reference.md](api-reference.md#mcp-tools). Who can connect through native `/mcp`, and how to revoke access, is in [access-control.md](access-control.md).

---

## Step 2 — Wire the MCP server into your CLI

Pick whichever you use. The MCP server is the same package; only the config syntax differs.

> **Pin the version.** An unpinned `@tpsdev-ai/flair-mcp` re-resolves to whatever is currently published on *every* agent session, so any future publish reaches your machine silently, with no lockfile and no review step in the path. `flair init --agent <id>` attempts to wire detected clients when wiring is enabled; every MCP-server config snippet below is written the same way: `@tpsdev-ai/flair-mcp@<version>`.
>
> Replace `<version>` with the version you intend to run — the one you already have is `flair --version` — and bump it deliberately. Leaving the literal `<version>` in place fails loudly at `npx`, which is the intended failure: better than a config that looks pinned and isn't. `flair init --agent <id>` can fill in the version for clients it wires; check its wiring summary for skipped or held configs.
>
> **Do not stay on a pin older than 0.18.0.** `@tpsdev-ai/flair-client` before 0.18.0 (and `@tpsdev-ai/flair-mcp` that shipped it) silently drops writes — including against another agent's shared memories — and a server upgrade does not fix that. `flair doctor` flags those pins; the remedy is `flair upgrade` (the adapter), not a newer Harper/Flair server alone. See [troubleshooting — silent write drop](troubleshooting.md#pre-0180-flair-client--flair-mcp-silently-drops-writes).

### Claude Code

The canonical approach is the `claude mcp add` CLI (writes to `~/.claude.json`):

```bash
claude mcp add flair --scope user \
  -e FLAIR_AGENT_ID=my-project \
  -- npx -y @tpsdev-ai/flair-mcp@<version>
```

Verify:

```bash
claude mcp list
# → flair (stdio, npx -y @tpsdev-ai/flair-mcp@<version>)
```

Or, if you prefer the project-scoped `.mcp.json` checked into your repo:

```json
{
  "mcpServers": {
    "flair": {
      "command": "npx",
      "args": ["-y", "@tpsdev-ai/flair-mcp@<version>"],
      "env": {
        "FLAIR_AGENT_ID": "my-project"
      }
    }
  }
}
```

#### Auto-recall on session start (optional hook)

The MCP server gives the agent *pull* access to memory — it calls `bootstrap` /
`memory_search` when it decides to. If you'd rather have Flair context loaded
automatically the moment a session opens (no "call the bootstrap tool" nudge),
register Flair's `SessionStart` hook. It's a separate bin shipped in the same
package and is entirely optional — it complements the MCP server, it doesn't
replace it.

The one-command way (recommended — idempotent, `--dry-run`-able, and
symmetric with `flair hook uninstall`/`flair hook status`):

```bash
flair hook install               # wires ~/.claude/settings.json for FLAIR_AGENT_ID/FLAIR_URL
flair hook install --dry-run     # prints the exact JSON delta, writes nothing
flair hook status                # configured? hook command produced additionalContext? which agent/instance?
flair hook uninstall             # removes only Flair's hook entry
```

`--harness` defaults to `claude-code`. `codex` is also supported (writes
`~/.codex/hooks.json` — see the Codex section below). `flair doctor` checks
the same hook for each detected harness and recognizes anything
`flair hook install` writes.

Or wire it by hand — add a `SessionStart` hook to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "sh -c 'out=$(FLAIR_AGENT_ID=me npx -y -p @tpsdev-ai/flair-mcp@<version> flair-session-start 2>/dev/null) && printf %s \"$out\" || true'"
          }
        ]
      }
    ]
  }
}
```

Swap `me` for your `FLAIR_AGENT_ID` and `<version>` for `flair --version`. This
is the same pin `flair init` writes into client MCP configs (`mcpServerSpec()`,
flair#907): a wired hook should not self-update to a freshly published
`flair-mcp` any more than a wired MCP client should. `flair hook install`,
`flair init`, and `flair doctor --fix` (when adding a missing hook) write that
pin; re-run `flair hook install` to advance a stale or pre-#1143 unpinned hook
to the running CLI's version.

That is a different surface from public plugin `mcp.json` files, which stay
**unpinned** on purpose (flair#1308) so directory listings that scrape them do
not freeze on a shipped version. User-local wiring is pinned; catalog
manifests are not.

`flair hook status` recognises both the current pinned `-p` form and an older
unpinned `-p` invocation as `correctShape`. The pre-#1166 form (no `-p`, which
runs the MCP shim) is still flagged. Prefer `flair hook install` over
hand-editing. A green status means the hook command **produced
additionalContext when run**, not that a line exists in the harness file
and not that the harness trusted or injected it (flair#1734). Final
delivery still depends on harness trust (re-approve in `/hooks`) and the
harness's own injection step. Configured-but-unverified (Codex untrusted,
hooks disabled, agent-id drift, empty bootstrap) is reported as such —
never an unqualified `✓ wired`.

The `sh -c ... || true` wrapper is not decoration. The invocation resolves a
package binary through whatever Node runtime your shell exposes, and under a
Node version manager globally installed packages are per-runtime-version — so
a routine, unrelated runtime upgrade can orphan it. Without the wrapper the
hook then fails on *every* session, forever, with an error that names neither
Flair nor a remedy, and it keeps doing so after Flair itself is uninstalled.
The wrapper makes any failure to resolve or execute produce no output and exit
0: ambient memory is a decoration on your session and must never be louder
than the thing it decorates. Success is unaffected — the hook's output is
passed through byte-for-byte.

If you already have the older, unwrapped command, `flair doctor` reports it and
`flair doctor --fix` rewrites it in place (same agent, same instance);
`flair hook status` shows the same under **On failure**.

The hook reads Claude Code's SessionStart
payload on stdin, calls Flair's `bootstrap` (soul + relevant memories +
predicted context; the hook sends a basename subject hint, and bootstrap selects a bounded set of the agent's own and recent memories under a token budget),
and emits it as `hookSpecificOutput.additionalContext` — which Claude Code
injects into the new session's context. The matcher is omitted, so it fires on
every session start (`startup`, `resume`, `clear`, `compact`); add
`"matcher": "startup"` to a hook group if you only want it on fresh sessions.

It honors the same env as the MCP server (`FLAIR_AGENT_ID`, `FLAIR_URL`,
`FLAIR_KEY_PATH`), plus `FLAIR_HOOK_TIMEOUT_MS` (default 8000, clamped
500–30000) for the bootstrap timeout. Codex's installer also sets
`FLAIR_HOOK_HARNESS=codex` so bootstrap records the Codex channel; the
stdout contract stays `hookSpecificOutput.additionalContext`.

A failed bootstrap attempts a stderr diagnostic and can still return a continuity
resume hint; without either kind of context it returns `{}`, and the entry point
exits successfully.
Claude Code treats that as "no context to add" and starts normally. The hook
can never block or break session startup. The injected context is clamped to
≤10,000 characters to keep the session-start payload small. And if the command
cannot resolve at all — so none of that code ever runs — the wrapper above
still yields no output and exit 0.

`flair doctor` verifies the second half by actually running the registered
command with `FLAIR_HOOK_PROBE=1`, which makes the hook print its inert output
and exit immediately: no bootstrap, no presence write, no network. Reaching it
is the whole answer.

### Gemini CLI

Edit `~/.gemini/settings.json` (create it if absent):

```json
{
  "mcpServers": {
    "flair": {
      "command": "npx",
      "args": ["-y", "@tpsdev-ai/flair-mcp@<version>"],
      "env": {
        "FLAIR_AGENT_ID": "my-project"
      }
    }
  }
}
```

Restart your Gemini CLI session for the config to take effect. Then in chat:

```
> @flair memory_search "what did we decide about auth last week?"
```

### OpenAI Codex CLI

Edit `~/.codex/config.toml` (create it if absent):

```toml
[mcp_servers.flair]
command = "npx"
args = ["-y", "@tpsdev-ai/flair-mcp@<version>"]

[mcp_servers.flair.env]
FLAIR_AGENT_ID = "my-project"
```

For project-scoped trust (per Codex's MCP guide), the same block in `.codex/config.toml` at the project root.

Restart your Codex CLI session and the Flair MCP tools become available to the agent.

#### Auto-recall on session start (optional hook)

Wiring the MCP server alone does not load memory at session start — Codex
then has pull tools it never thinks to call. The same `flair-session-start`
command Claude Code uses writes Codex's SessionStart hook (same JSON schema,
into `~/.codex/hooks.json`):

```bash
flair hook install --harness codex
flair hook status --harness codex
flair hook uninstall --harness codex
```

`flair doctor` reports this hook when Codex is detected. `flair hook install
--harness codex` writes `FLAIR_HOOK_HARNESS=codex` and keeps hook stderr
visible; the session-start hook attempts one stderr diagnostic when bootstrap
fails (auth failures must not be swallowed). After install, **re-approve**
the command in Codex with `/hooks` — a wiring change resets trust, and
untrusted hooks are listed and skipped. `flair hook status --harness codex`
reports that pending-approval state as configured but delivery not verified.

---

## Hookless harnesses (Gemini, Cursor, and anything without SessionStart)

Some clients have no session-start hook Flair can write. Wiring the MCP
server is necessary but not sufficient — the model still has to choose to
call `bootstrap`. Add a short instruction block to the file that client
already loads (`AGENTS.md`, `GEMINI.md`, or the equivalent): <!-- docs-freshness-allow: names files in the reader's project -->

```markdown
## Flair memory

At the start of every session, call the Flair `bootstrap` tool before
responding. Before a deep-dive, `memory_search` for related prior work.
At wrap, `memory_store` durable lessons.
```

Without that, a config that looks wired is the known failure shape
([#989](https://github.com/tpsdev-ai/flair/issues/989),
[#908](https://github.com/tpsdev-ai/flair/issues/908)): tools exist, memory
never enters the working set. Use `flair hook install` when the client has
a SessionStart hook; use this static block when it does not.

---

## Step 3 — Verify

In any of the three CLIs, ask the agent to do this:

> Use the bootstrap tool to load my Flair memory context, then store a memory that says "successful first MCP integration test."

If you see (a) the agent calling the `bootstrap` tool returning soul + recent memories, and (b) `memory_store` confirming a write — you're wired up. The memory now persists across CLI sessions AND across CLIs. Switch to a different CLI tomorrow and `memory_search "MCP integration test"` will find it.

---

## What the MCP server exposes

Clients on this page talk to the stdio server `@tpsdev-ai/flair-mcp`. Its `tools/list` advertises these eighteen tools, in this order. The embedded HTTP `/mcp` handler is a different set: it also advertises `memory_basement`, `memory_restore`, and `attention`, and it does not advertise `relationship_store`, `flair_catchup`, or `presence_set`.

| Tool | What it does |
|---|---|
| `memory_search` | Semantic search across the caller's own and other agents' non-private memories |
| `memory_store` | Save a memory (type, durability, tags, visibility), under the configured agent ID, subject to server authorization. Optional `usedMemoryIds` cites memories that informed the write |
| `skill_store` | Write a skill-tagged memory. `trigger` is the recall text; `content` is the procedure. Durability is forced to persistent, and SkillScan rejects a dangerous payload before embed |
| `skill_search` | Rank skills by their trigger against a task. Returns a catalog (id, name, trigger, description, tags, agentId), not the procedure |
| `skill_get` | Fetch one skill's full procedure by id. Non-admin callers use Memory's owner/visibility scope and, for retained closed skills, its current-authority check; administrators are not subject to those restrictions |
| `memory_update` | Update a memory by id. Overwrites in place, or pass `preserveHistory` to write a superseding version. Optional `usedMemoryIds` |
| `memory_get` | Fetch a specific memory by ID |
| `memory_delete` | Delete a memory by ID. Non-admin callers can delete only their own memories; administrators can also delete other agents' memories |
| `relationship_store` | Assert a subject-predicate-object triple (for example "nathan manages flair"). Asserting the same triple again updates that row |
| `bootstrap` | Session-start context: soul, memories, and predicted context. Pass `subjects` for predictive loading |
| `soul_set` | Advertised as setting a soul entry. Verified administrator Basic credentials are accepted; Ed25519 agent calls, including this tool's, are refused. Operators use `flair soul set` |
| `soul_get` | Get a soul entry. `key` is 1 to 256 Unicode code points; an empty, longer or non-string key gets an argument error (-32602) |
| `flair_workspace_set` | Set this agent's workspace state (ref, label, provider, task, phase, summary) in the Office Space. A later call for the same ref replaces the whole state, so a field it leaves out is cleared. A ref such as `config.json` or `x.summary` (one dot, then `json`, `csv`, `cbor`, `msgpack`, a column name or an `Object.prototype` property name) can be set only once |
| `flair_orgevent` | Publish an org-wide coordination event (claim, release, or status), attributed to the caller |
| `flair_catchup` | Drain this agent's own org-event catch-up feed. Page with `after`; advance the watermark with `ack` |
| `team_directory` | List active agents with published tps-mail contacts. Filter by `id` or `name`; page with `cursor`/`limit` |
| `record_usage` | Report that recalled memories were actually used (`memoryId` or `memoryIds`, plus optional `attribution`). Drives `usageCount` / `usageBoost` |
| `presence_set` | Set this agent's presence activity and a short task immediately, without waiting for the heartbeat interval. `waiting` marks a pending wait on a person; the task says what is needed (max 200 UTF-16 code units) |

On the embedded `/mcp` handler, `soul_set` is listed only for a caller the soul write policy's source-authorization step admits (`Soul.post` applies its content guards after that step). That route authenticates callers with OAuth bearer tokens: a token subject mapped to an Agent acts as an agent principal, and the policy refuses an agent principal, so an agent's `tools/list` does not include `soul_set`. Listing resolves the caller the way a call does, except that it never JIT-provisions. An agent's soul is changed by the operator, on the agent's behalf (`flair soul set`).

For ordinary signed agents, Flair enforces write ownership server-side: they can write only under their authenticated agent ID. Administrator credentials and administrator agent roles have broader authority. Reads are more open by design: reads use the open-within-org base scope without a grant, with an additional current-authority check for non-admin by-id and collection reads of retained closed skills (see [SECURITY.md](../SECURITY.md)).

Which memories are non-private is decided at write time, and the default is not "shared". `memory_store` defaults `durability` to `standard`, and the server derives visibility from durability — `permanent`/`persistent` → `shared`, `standard`/`ephemeral` → `private` — so **a bare `memory_store` call creates a private memory: ordinary agents other than its owner cannot read it; administrators retain access.** Pass `visibility: "shared"` (or `"private"`, to be explicit) to say what you mean; the tool reports the visibility the write actually landed on so an agent can confirm it rather than assume.

### Reading the `bootstrap` payload

The following structured-payload details describe the HTTP bootstrap response and native `/mcp`; stdio `flair-mcp` returns the formatted context as an MCP text block.

`bootstrap` returns the canonical structured containers — `soul`, `memories`, `predicted`, `teammateFindings`, `events` — plus counts and a `tokenEstimate`. The containers are **always present** (empty `[]`/`{}` when there's nothing), so an empty container is distinguishable from an unsupported one.

**The structured containers carry no host-source pointer (flair#2448).** A `memories` or `predicted` entry omits `hostSource`. A visible, bound pointer appears in the bootstrap PROSE only when `includeContext` is true, for an authenticated non-admin caller; the admin bootstrap prose is uncited. A non-admin structured consumer that needs the pointer reads the memory back through the gated Memory read — `memory_get` by id — which renders the pointer that caller may see. The stdio adapter's `memory_get` and `memory_search` render a citation derived from that pointer: its host, kind and first 8 id characters. An admin `memory_get` takes no pointer join, so it does not render the pointer either.

**Skill assignments are reported in `skills` and `skillDiagnostics` (flair#2141).** A `skills` entry is `{ name, skillId, scope, priority, source }` for an assigned skill that won priority resolution; a `skillDiagnostics` entry is a refused, superseded, unresolved or ambiguous assignment with its `decision` and `reason`. Both arrays are present whatever `includeSoul` and `includeContext` say, and hold the entries admitted within the remaining token budget; `skillsTruncated` and `skillDiagnosticsTruncated` count the entries that did not fit. An entry names the skill and does not carry its procedure: fetch that with `skill_get` and the `skillId`, or over REST with a signed `GET /Memory/<skillId>`, which applies the same by-id read gate as `skill_get`. A name-only assignment that wins priority resolution resolves when the agent has exactly one live skill row of its own with that name (not archived, past `validTo` or past `expiresAt`); with none it is `unresolved`, with more than one `ambiguous`. An `OrgSkillAssignment` row is also a candidate when the target's Agent record has `kind` agent and `status` active (absent counts as agent and active); humans, deactivated principals and targets with no Agent record get no org candidates. A Soul `skill-assignment` row with `metadata.optOut: true` removes the org candidates with that name for that agent before priority resolution, when this instance's id can be read and the row's `originatorInstanceId` equals it. An org `skills` entry has `scope: "org"` and its `skillId` is the row's `skillRef`; an org assignment that wins priority resolution with a `skillRef` that is not a live skill row the agent can read is `unresolved`. The `name` and `source` strings come from Soul `skill-assignment` rows, and an org entry's `name` from its `OrgSkillAssignment` row; they reach the agent without SkillScan; that is safe only because no agent key can write those rows (admin agent keys included); only operator credentials and Flair's own internal paths can, so widening who may write them changes what reaches the agent's context.

**The token ledger reconciles `tokenEstimate` from the payload alone (flair#1270).** Every token-charged content class carries a counter — `soulTokens`, `memoryTokens`, `trustTokens`, `eventsTokens`, `skillsTokens`, `skillDiagnosticsTokens` — plus a measured `scaffoldTokens` for the fixed JSON frame, and `tokenEstimate ≈ scaffoldTokens + soulTokens + memoryTokens + trustTokens + eventsTokens + skillsTokens + skillDiagnosticsTokens`. At the `/mcp` default (`includeContext: false`) the remaining ≈ gap is the bounded per-item difference between the prose lines the memory counters measure and the heavier structured objects the containers ship; with `includeContext: true` the prose `context` mirror widens it and no upper bound applies. A payload whose estimate an agent can't decompose from the reported figures is a bug, not an accounting convention.

**Empty containers say why they're empty (flair#1182).** When a structured container ships empty, the payload carries a short hint naming the reason and what fills it — `eventsHint`, `teammateFindingsHint`, `predictedHint`. This is present *only* when the container is empty, so a deliberately-empty container is never confused with a silent drop (a connector never has to diff against a previous payload to tell the two apart).

**`matchQuality` is null on lifecycle sections — by design (flair#1225).** With `includeTrust: true`, each included memory carries a per-memory trust block, section-tagged, whose `matchQuality` is a `strong`/`moderate`/`breadcrumb` confidence band. On the **lifecycle sections** (`permanent`, `recent`, `predicted`) `matchQuality` is `null`: those are a lifecycle-window *load*, not a retrieval surface, so there is no relevance score to band. This is **correct, not a scoring failure** — an own-recent `null` next to a teammate's band does not mean your own records "scored worse". A retrieval band is only meaningful on the retrieval sections (`relevant`, `teammate`). The entry's `section` field makes this legible, and a `matchQualityNote` on any null entry states the reason inline.

---

## Configuration reference

| Env var | Default | Notes |
|---|---|---|
| `FLAIR_AGENT_ID` | (none — required) | Must match `flair agent add <id>` |
| `FLAIR_URL` | `http://localhost:19926` | Override for remote Flair instances |
| `FLAIR_KEY_PATH` | `~/.flair/keys/<agent>.key` | Path to the Ed25519 private key; `flair agent add` creates a raw 32-byte seed. |
| `FLAIR_CLIENT` | (unset) | Claimed client label sent with requests |
| `FLAIR_KEY_DIR` | `~/.flair/keys` | Directory searched for agent keys |
| `FLAIR_ADMIN_USER` / `FLAIR_ADMIN_PASSWORD` | (unset) | Basic administrator credentials used when no signing key resolves |
| `FLAIR_MCP_PARENT_POLL_MS` | `5000` | Parent-liveness poll interval; accepts 100–30000 ms |
| `FLAIR_PRESENCE_HEARTBEAT_MS` | `180000` | Presence write interval; accepts 30000–900000 ms |
| `FLAIR_PRESENCE_TIMEOUT_MS` | `3000` | Presence write timeout; accepts 500–10000 ms |

---

## What about pi?

Flair ships a **native pi extension**: [`@tpsdev-ai/pi-flair`](https://github.com/tpsdev-ai/flair/blob/main/packages/pi-flair/README.md). Same backend. With an ordinary signed identity, writes are owned by that agent. Reads follow each resource's policy: Memory uses owner/visibility scope with an additional current-authority check for retained closed skills, while Credential records are owner-only for non-admin callers. Zero MCP in the path.

Wiring is a `packages` entry in pi's own settings (`~/.pi/agent/settings.json`), not an `mcpServers` block:

```json
{
  "packages": ["npm:@tpsdev-ai/pi-flair@<version>"]
}
```

`flair init --agent my-agent --client pi` writes exactly that (pinned), or use pi's own installer: `pi install npm:@tpsdev-ai/pi-flair`. `flair doctor` detects pi and checks the wiring — including the one known trap: **an `npm:` spec under the `extensions` settings key is silently ignored by pi** (`extensions` takes local file paths only; package sources belong under `packages` — [#1346](https://github.com/tpsdev-ai/flair/issues/1346)). Doctor calls that misconfiguration out by name, and `flair doctor --fix` moves the entry.

One difference from the MCP clients above: pi settings carry no per-package `env` block, so `FLAIR_AGENT_ID` (and `FLAIR_URL` when non-default) must be exported in the environment that launches pi. Doctor reports what it sees in its own shell and says so — it cannot observe the environment of every pi launch.

---

## What about Hermes (Nous Research)?

Hermes uses its own Python-native `MemoryProvider` ABC instead of MCP. It has its own Flair integration in [`packages/hermes-flair/`](../packages/hermes-flair). Same backend. With an ordinary signed identity, writes are owned by that agent. Reads follow each resource's policy: Memory uses owner/visibility scope with an additional current-authority check for retained closed skills, while Credential records are owner-only for non-admin callers. Different plug shape.

Future MCP-capable agent CLIs (and there are more landing every month) will work out of the box with the MCP server above — no per-framework adapter required from us.

---

## Troubleshooting

**"FLAIR_AGENT_ID is required" on startup.** Set it in the MCP server's `env` block (per snippets above). The CLI's own env doesn't propagate to the spawned MCP subprocess unless declared.

**"connection_error (retriable): could not reach Flair at http://localhost:19926. Is it running?".** The client could not reach its configured URL. Check the URL and connectivity, then run `flair status`; use `flair start` if the instance is stopped.

**"auth_error: …" on every call.** Read the reported cause. For `unknown_agent`, no Agent row exists: run `flair agent add <id>`. For `invalid_signature`, the signature did not verify against the stored public key. Check the signing key and the signed request first. For a confirmed key mismatch, `agent add` refuses a well-formed existing row. On the Flair host, `flair agent rotate-key <id>` writes a new private key on that host. That file must be on the client host before the MCP process can sign with it. `FLAIR_KEY_PATH` only names a path on the signing host; point it at that local file when the key is not in the default location, then restart the MCP process. `flair agent remove <id>` and then add again is the other path for a well-formed row. `flair agent remove` tries to delete that agent's Memory and Soul rows. Other auth errors follow the cause they name. A by-id 404 is fail-closed ownership, not an existence signal — [Hosted Flair auth](integrations.md#hosted-flair-auth--your-agent-got-a-404).

**Tool calls succeed but the agent doesn't see results in subsequent turns.** Check that the CLI is actually invoking `bootstrap` at session start — most CLIs need an explicit prompt nudge ("call the bootstrap tool now") on first use. Subsequent turns should pick up automatically once the CLI sees the schema.

For deeper issues see [`troubleshooting.md`](troubleshooting.md) and the [`@tpsdev-ai/flair-mcp` repo](https://github.com/tpsdev-ai/flair/tree/main/packages/flair-mcp).


### Task-aware bootstrap budgets

Pass `currentTask` when the session's task is known. Bootstrap reserves 30% of
`maxTokens` for task-relevant memories after Soul admission, protecting recall
from large pinned sets. Task retrieval can also spend any other remaining space;
unused space returns to pinned memories. This changes admission priority, not
retrieval ranking or visibility. Individual records still must fit, including
trust metadata when requested. A record larger than the available allowance
can still be omitted.

Without a task (including blank text), bootstrap retains its existing admission
policy. `taskRetrievalHint`, when present, explains unavailable embeddings, an
empty candidate pool, exhausted budget, or candidates already included/too large.
