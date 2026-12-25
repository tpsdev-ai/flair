# Troubleshooting

Start with `flair doctor` — it diagnoses most common issues automatically.

```bash
flair doctor
```

## Common Issues

### BM25 index status

`flair status` prints the lexical index for the Harper worker that answered:

- `building 312/817 docs (38%) · started 4s ago` — the background build (started after embeddings boot) is in progress. A text search waits for that build.
- `ready · 817 docs · built in 1.2s · 3m ago` — the index is serving.
- `disabled — <reason>` — the index is not serving. After a feed error or a failed build, search uses a per-query scan and `flair status` also lists it as a warning. `FLAIR_BM25_INDEX is off` (the kill switch) and `retrieval mode is vector-only` are settings: the index is not built and they are not warnings.
- `not built yet — builds in the background after startup, or on the first text search` — the warm has not started. A text search builds it too.

With `THREADS_COUNT` greater than 1 the line names the worker it describes (`worker 3 of 4`). Each worker has its own index; the line is not a cluster total.

### Pre-0.18.0 flair-client / flair-mcp silently drops writes

**Symptoms:** `memory_store` comes back as if it stored something (`written: false`, a `mergedWith` id, or a "deduplicated" record you did not write) and **zero rows** appear for the writing agent. The match it folded into can be **another agent's `shared` memory**. `flair doctor` after this server version names the pin.

**This is not fixed by upgrading the server.** An `@tpsdev-ai/flair-client` older than 0.18.0 (shipped inside `@tpsdev-ai/flair-mcp` ≤ 0.17, and still live in stale adapter pins) runs a cosine-only preflight and returns the existing record **without ever issuing the PUT**. The server cannot run its cosine-AND-Jaccard gate on a request that never arrives.

**Fix — upgrade the adapter:**

```bash
flair upgrade
# or pin the MCP server / client library yourself
#   @tpsdev-ai/flair-mcp@<current>   (must be >= 0.18.0)
#   @tpsdev-ai/flair-client@<current>
```

Then restart the MCP host so it respawns `flair-mcp`. A current server that *sees* a client older than 0.18.0 on a Memory write (`X-Flair-Client: flair-client/0.17.0`) refuses it with HTTP 426 `stale_flair_client` instead of serving silent loss.

### "Harper is not running"

**Symptoms:** `flair status` shows not running, bootstrap fails.

**Fix:**
```bash
flair start
```

If it fails to start:
```bash
# Check for port conflict
lsof -i :19926

# Check logs (macOS)
cat ~/.flair/data/log/hdb.log | tail -50     # Harper ≤ 5.1 only (see below)
cat ~/.flair/data/log/system.log | tail -50   # Harper 5.2+ (live log)

# Check logs (Linux)
tail -50 ~/.flair/data/log/hdb.log       # Harper ≤ 5.1 only (see below)
tail -50 ~/.flair/data/log/system.log    # Harper 5.2+ (live log)
```

### "Semantic search DEGRADED — embeddings not loaded"

**Symptoms:** `flair doctor` or `flair init` reports `Semantic search DEGRADED — embeddings not loaded; recall-by-meaning will NOT work.` A paraphrase search doesn't recall a memory it should match by meaning; search only finds exact keyword overlaps.

**Cause:** The in-process embeddings component failed to initialize. Models download to `<data-dir>/models` (default `~/.flair/data/models`), or `FLAIR_MODELS_DIR` when set; check that directory's permissions and the error from `flair doctor`.

**If the installed native dependencies are missing, reinstall:**
```bash
npm uninstall -g @tpsdev-ai/flair             # use the original prefix; a root-owned install may need sudo
mkdir -p ~/.npm-global && npm config set prefix ~/.npm-global
export PATH="$HOME/.npm-global/bin:$PATH"     # add to your shell rc to persist
npm install -g @tpsdev-ai/flair               # reinstall, no sudo
flair init                                     # on macOS, repoint an eligible launchd plist
flair restart
flair doctor
```

On macOS, check whether `flair init` reports that it re-pointed the plist; if it refused, follow the remedy it prints before restarting.

**Other causes:** a missing native llama.cpp addon for your platform, or a corrupted/partial model download. `flair doctor` prints the underlying init error. Restart Flair to retry model initialization, then run `FLAIR_ADMIN_PASS="${FLAIR_ADMIN_PASS:-${HDB_ADMIN_PASSWORD:-$(cat ~/.flair/admin-pass)}}" flair reembed` to regenerate stored embeddings.

**HuggingFace outage:** the model normally resolves from HuggingFace (`nomic-ai/nomic-embed-text-v1.5-GGUF`). If HF is down or 403/429-ing, point `FLAIR_MODELS_DIR` at a directory containing your own copy of `nomic-embed-text-v1.5.Q4_K_M.gguf` instead of waiting it out:
```bash
mkdir -p ~/models
curl -fSL -o ~/models/nomic-embed-text-v1.5.Q4_K_M.gguf \
  https://github.com/tpsdev-ai/flair/releases/download/ci-models/nomic-embed-text-v1.5.Q4_K_M.gguf
sha256sum ~/models/nomic-embed-text-v1.5.Q4_K_M.gguf
# expect: d4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac

export FLAIR_MODELS_DIR=~/models   # add to your shell rc to persist
flair restart
```
The `ci-models` release above is a first-party mirror of the same file (public, no auth required) that flair's own CI falls back to for the same reason — same-origin with GitHub, no dependency on HF's availability. Always verify the sha256 against the value printed here (or in `scripts/ci/model-checksums.txt` in the repo) before pointing Harper at a manually-downloaded file.

### "Embeddings hash-512d:N"

**Symptoms:** `flair status` lists `hash-512d:N` under `Embeddings`. Search returns poor results.

**Cause:** The nomic-embed-text model failed to load. Usually a missing native binary or corrupted model file.

**Fix:**
```bash
flair doctor    # shows the specific error
flair restart  # retry model initialization
FLAIR_ADMIN_PASS="${FLAIR_ADMIN_PASS:-${HDB_ADMIN_PASSWORD:-$(cat ~/.flair/admin-pass)}}" flair reembed --stale-only # regenerate stale embeddings across agents
```

If `flair doctor` shows a native addon error:
```bash
# Reinstall with native dependencies
npm install -g @tpsdev-ai/flair --force
flair restart
```

### "invalid_signature" errors

**Symptoms:** API calls return `{"error": "invalid_signature"}`.

**Causes:**
1. Agent key doesn't match what's registered in Flair
2. Clock skew (signature includes timestamp)
3. Wrong agent ID

**Fix:**
```bash
# Verify the agent exists
flair agent list --admin-pass-file ~/.flair/admin-pass

# Re-register the agent's public key
flair agent rotate-key <agent-id>

# Check system clock
date
```

If using the MCP server, restart Claude Code after rotating keys.

`flair agent list` is localhost-only. Against a hosted instance, the
discriminator is the 401 body on a signed request (`unknown_agent` vs
`invalid_signature`), not a local agent list. Adapter-shaped walkthrough:
[integrations.md — Hosted Flair auth](integrations.md#hosted-flair-auth--your-agent-got-a-404).

### 404 on `GET`/`PUT /Memory/{id}`

**Symptoms:** `memory_get`, a by-id update, or an adapter write/read against
`/Memory/{id}` returns 404. The agent reports "not found" or "Harper rejected
the verb."

**This is not an existence signal.** By-id routes return the same 404 when
the id is absent and when the record exists but the caller may not see it
(fail-closed ownership, [flair#1264](https://github.com/tpsdev-ai/flair/issues/1264)).
A 403 would confirm the id and can name the owner; Flair refuses that.

**Also not this:** `401 unknown_agent` / `401 invalid_signature` (identity —
see above). Harper's catch-all 404 when the Flair app is not loaded yet
(`/Health` can already be 200). A `FLAIR_URL` with a path prefix.

Creates go to `POST /Memory/` (id in the body). Do not treat a by-id 404 as
a reason to paste admin credentials into the agent's environment.

Full adapter guide: [integrations.md — Hosted Flair auth](integrations.md#hosted-flair-auth--your-agent-got-a-404).

### "signing key ... could not be parsed as an Ed25519 private key"

**Symptoms:** `flair doctor` reports, naming the file:

```
⚠️ could not verify agent 'my-agent' registration — signing key
   /home/you/.flair/keys/my-agent.key could not be parsed as an Ed25519 private key
   (error:1E08010C:DECODER routines::unsupported)
```

**This is not a connectivity problem.** The failure happens locally, before any
request is sent — the instance is untouched. Checking ports, firewalls or the
Flair URL will not help. (Before #1023 doctor reported exactly this as
`instance unreachable`, and separately suggested passing `--agent`; neither was
the cause.)

**Causes:** the bytes in that file are not a private key Flair can read. Most
often either the file is truncated or corrupt, or it is not an agent key at all
— `~/.flair/keys/<id>.key` is also where the federation keystore writes its own
**encrypted** key files, which are not loadable as plain Ed25519 seeds.

**Fix:** identify which it is before touching the file — the two have opposite
remedies, and the wrong one loses a key.

```bash
# Is this id an agent, or a federation instance?
flair agent list --admin-pass-file ~/.flair/admin-pass
flair federation status

# If it IS an agent and the file is corrupt, re-register a fresh keypair:
flair agent rotate-key <agent-id>
```

If the id does not appear as an agent, leave the file alone — it belongs to the
keystore, and doctor simply has no business signing with it.

### Port conflict

**Symptoms:** `flair start` fails, "address already in use".

**Fix:**
```bash
# Find what's using the port
lsof -i :19926

# If it's a stale Flair process
flair stop
flair start

# If it's another application, use a different port
flair init --port 29926
```

### MCP server can't connect

**Symptoms:** Claude Code shows "Flair tools unavailable" or bootstrap returns nothing.

**Check:**
```bash
# Is Flair running?
flair status

# Can you reach it?
curl http://localhost:19926/Health

# Is the agent registered?
flair agent list --admin-pass-file ~/.flair/admin-pass
```

**Common fixes:**
- Set `FLAIR_URL` in your MCP config if using a non-default port
- Ensure `FLAIR_AGENT_ID` matches a registered agent
- Restart Claude Code after config changes

### Memories not showing up in search

**Symptoms:** You wrote a memory but search doesn't find it.

**Possible causes:**
1. **Hash-fallback embeddings:** Check `flair status` — if embeddings are in hash mode, semantic search won't work properly. Restart to retry model initialization, then run `FLAIR_ADMIN_PASS="${FLAIR_ADMIN_PASS:-${HDB_ADMIN_PASSWORD:-$(cat ~/.flair/admin-pass)}}" flair reembed --stale-only`.
2. **Content safety flags:** The memory might have been flagged. Search for it directly: `flair memory list --agent <id>`.
3. **`visibility: private`:** Only its author can find a `private` memory. This is the most common cause when one agent wrote the memory and another is searching for it, because **`private` is what a bare write lands on**: visibility defaults from durability (`permanent`/`persistent` → `shared`, `standard`/`ephemeral` → `private`), and a write with no `--durability` is `standard`. Check what the memory landed on with `flair memory list --agent <author> --json` (the table view doesn't show visibility, the JSON records do), then either search as its author, or rewrite it with `--visibility shared` so every agent on the instance can find it (no grant needed — non-private reads are open within the instance).
4. **Dedup threshold:** Similarity never suppresses a write: the server keeps both records. When the server reports a match with a non-empty string id, `memory_store` returns that id in `similarTo`. Before 0.18.0, flair-client could skip the write when its own check found a match; see [Pre-0.18.0 flair-client / flair-mcp silently drops writes](#pre-0180-flair-client--flair-mcp-silently-drops-writes).

### High memory usage

**Symptoms:** Harper process using excessive RAM.

**Context:** Harper with nomic-embed-text loads a ~270MB model into memory. This is normal. Total memory usage should stabilize around 400-600MB.

If memory keeps growing:
```bash
flair restart   # clean restart
flair doctor    # check for issues
```

### "content_safety_violation" on write

**Symptoms:** Memory write rejected with safety error.

**Cause:** Content matched a prompt injection pattern and strict mode is enabled (`FLAIR_CONTENT_SAFETY=strict`).

**Fix:** Either rephrase the content to avoid injection patterns, or switch to default mode (remove `FLAIR_CONTENT_SAFETY=strict` from environment). In default mode, flagged content is stored but tagged — not rejected. A `PATCH` that names `content` or `summary` is checked with the stored value of the other field, so that field can be the one to change; send both to replace them together.

### "no writable migration data directory" / migrations reported failed

**Symptoms:** `flair doctor` reports every migration `failed` with a "no writable migration data directory" reason, and the instance log carries a matching `[flair-migrations]` line naming each path it tried.

**Cause:** flair keeps its migration bookkeeping (`.migrations/state.json`, the single-flight lock, and risk-scoped snapshots) in a directory alongside the instance's data — by default `~/.flair/data`, falling back to Harper's root path. On a provisioned install (a service-managed unit, a container, a component deployment) the account the process runs as may have a home directory it cannot write to, and if none of the candidates is usable there is nowhere safe to snapshot before a migration writes.

**Fix:** point `FLAIR_MIGRATION_DATA_DIR` at a writable directory and restart, or make one of the paths named in the error writable by the account the instance runs as:

```bash
export FLAIR_MIGRATION_DATA_DIR=/var/lib/flair   # add to the service unit / launch script to persist
flair restart
flair doctor                                     # migrations should now report completed
```

Migrations are boot-keyed, so the next start runs the cycle and clears the finding. Nothing is lost while this is unresolved — a migration that cannot snapshot refuses to run rather than writing unprotected.

### "Migration boot cycle never fired on this instance"

**Symptoms:** `flair doctor` reports the boot cycle never fired, and `/HealthDetail` shows `migrations.cyclePhase: "idle"`.

**Cause:** the trigger that schedules the migration cycle registers itself at boot, so `idle` means the running build's `dist/resources/migration-boot.js` never loaded — usually a partial or interrupted install rather than a runtime failure.

**Fix:** reinstall flair (`npm install -g @tpsdev-ai/flair`) and restart, then check the instance log for `[flair-migrations]` lines, which name any error raised while the trigger was loading.

## Getting Help

```bash
flair doctor          # automated diagnosis
flair status          # server state
flair --help          # all commands
flair <command> -h    # command-specific help
```

**Log paths depend on Harper version:**

- **Harper ≤ 5.1:** `~/.flair/data/log/hdb.log`
- **Harper 5.2+:** `~/.flair/data/log/system.log`

> ⚠ **On Harper 5.2+, `hdb.log` freezes at the upgrade boundary.** The live log is
> `system.log`. The Harper ops `read_log` endpoint keeps serving the frozen `hdb.log`,
> so remote diagnosis reads days-stale entries that look current. Always check
> `system.log` after upgrading to 5.2+.

File issues: [github.com/tpsdev-ai/flair/issues](https://github.com/tpsdev-ai/flair/issues)
