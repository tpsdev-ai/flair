# Standalone Local Deployment

`flair init` installs and runs its own Harper process. This is the default path and what most operators use: a single process on a single machine, no Fabric, no external services.

If you're starting from zero, begin with the [quickstart](quickstart.md). This page covers the full lifecycle: install, configuration, authentication, verification, and upgrade.

---

## Install & deploy

**Prerequisites:** Node.js `^22.18.0 || >=24.0.0`. No Docker, no database, no API keys.

### 1. Install the CLI

Use a **user-writable npm prefix** to install without sudo:

```bash
mkdir -p ~/.npm-global
npm config set prefix ~/.npm-global
export PATH="$HOME/.npm-global/bin:$PATH"  # add to your shell rc to persist

npm install -g @tpsdev-ai/flair
```

The embedding model downloads to `<data-dir>/models` (default `~/.flair/data/models`), or `FLAIR_MODELS_DIR` when set.

### 2. Bootstrap the instance

```bash
flair init --agent myagent
```

`flair init --agent myagent`:

1. Installs the embedded Harper (memory store) into `~/.flair/data/`.
2. Downloads the local embedding model (~80 MB — first run only).
3. Starts Flair directly on port `19926`; on macOS it also writes a launchd plist. Linux gets no systemd unit.
4. Creates or reuses the named agent identity (Ed25519 keypair, stored at `~/.flair/keys/<agent>.key`).
5. Checks semantic search and may run an MCP smoke test when wiring MCP clients.

Useful flags:

```bash
flair init --agent mybot           # name the agent (--agent-id also works)
flair init --agent myagent --client claude-code    # wire one specific MCP client
flair init --agent mybot --client claude-code,codex # wire several, comma-separated
flair init --agent myagent --no-mcp                # instance + agent only, skip MCP wiring
flair init --agent myagent --skip-smoke            # skip the MCP smoke test
flair init --skip-start            # do not start Harper; with --agent, defer registration
flair init --port 8000             # use a non-default port
```

> Bare `flair init` with no `--agent` bootstraps the instance only and skips agent registration, MCP client wiring, and the smoke test. Pass flags explicitly: `flair init --agent <id> --client all`.

### 3. Lifecycle management

```bash
flair status        # check everything is working
flair stop          # stop the service (keeps data)
flair restart       # restart the service
flair uninstall     # remove the service (keeps data + keys)
flair uninstall --purge   # remove data, keys, secrets, schedulers, and client wiring
                          # (the npm package is left; `npm uninstall -g @tpsdev-ai/flair`)
```

On macOS init writes `~/Library/LaunchAgents/ai.tpsdev.flair.<hash>.plist`. Once loaded, launchd starts it on login and restarts it on crash. Linux init writes no systemd unit.

### Docker

Flair does not have a foreground daemon mode today; `flair start` detaches Harper. There is no supported Docker recipe — run Flair directly on the host or use [Harper Fabric](https://www.harperdb.io/) for managed hosting.

Embeddings run on CPU in any containerized environment (no Metal acceleration). Performance is acceptable for small-to-medium memory stores (< 10K memories).

See also: [system-requirements.md](system-requirements.md) for measured resource usage.

---

## Configuration

All configuration lives in `~/.flair/`:

```
~/.flair/
├── config.yaml          # port, opsPort, opsBind, httpBind
├── data/                # Harper database (RocksDB); harper-config.yaml lives here
├── keys/                # Ed25519 keypairs per agent (mode 0600)
└── backups/             # flair backup output
```

### Key config options (`~/.flair/config.yaml`)

Flair reads four top-level keys from this file: `port`, `opsPort`, `opsBind`, and `httpBind`. There is no nested `http:` block and no `http.host`. `flair init` rewrites the file and drops every other key, so a `clustering:` or `logging:` block placed here does not survive and is not read. Embedding settings are the environment variables below, not keys in this file. Widening the HTTP listener is covered in [`deployment.md` — Direct network access](deployment.md#direct-network-access).

```yaml
port: 19926
opsPort: 19925         # Harper operations API port
opsBind: 127.0.0.1     # operations API bind host
httpBind: 127.0.0.1    # HTTP bind host; 0.0.0.0 widens (must include IPv4 loopback)
```

### Environment variables

| Variable | What it does | When to set it |
|----------|--------------|----------------|
| `FLAIR_PUBLIC_URL` | The URL operators reach this Flair on. Used by OAuth metadata and A2A discovery. | Set on VPS / internet-facing deployments. |
| `HDB_ADMIN_PASSWORD` | Bootstrap password for the embedded Harper. After first start, the persisted user record is the source of truth. | Set at install time. See [secrets-and-keys.md](secrets-and-keys.md) for rotation. |
| `FLAIR_KEY_PASSPHRASE` | Passphrase for AES-256-GCM encryption of federation private-key seeds. | Set explicitly for production federation deployments. |
| `FLAIR_URL` | Override the Flair base URL for CLI commands (points to a remote instance). | When connecting from a different machine. |
| `FLAIR_HTTP_BIND` | HTTP API bind host. On start, restart, and upgrade: this variable, then top-level `httpBind` in `~/.flair/config.yaml`, then `127.0.0.1`. `flair init --http-bind` writes that key. On Linux the CLI resolves this on every start, and an env var in the service's environment overrides the file. On macOS the resolved bind is stored in the launchd job instead of being re-read on the launchd reload path: any restart that goes through it — `flair restart` included, and a restart launchd starts itself (a reboot, a crash, KeepAlive) — reuses that stored value and does not re-read this variable or the file; only `flair init` writes it. Only `127.0.0.1` or a wildcard (`0.0.0.0` / `::`) is accepted. | When the HTTP API must be reachable off-host; prefer recording it once with `flair init --http-bind 0.0.0.0`. See [deployment.md](deployment.md#direct-network-access). |
| `FLAIR_EMBED_THREADS` | CPU threads for in-process embedding. Default is `max(1, availableParallelism() − 1)` — host-aware, one core left for Harper. | Pin a positive integer on a dedicated ingest host, or when the default leaves cores idle / oversubscribed. See [deployment.md](deployment.md#performance-related-environment-variables). |
| `FLAIR_EMBED_GPU_LAYERS` | GPU layers to offload. Unset derives Metal (`99`) on Apple Silicon with a usable Metal prebuilt, else CPU (`0`). Stated on `/Health`. | Pin CPU with `0` on a Metal Mac, or force a layer count. See [deployment.md](deployment.md#performance-related-environment-variables). |
| `FLAIR_HYBRID_RETRIEVAL` | Hybrid BM25 + vector retrieval (default on). | Set `false` to revert to HNSW-only. |
| `FLAIR_MODELS_DIR` | Directory the embedding GGUF is loaded from. | When the model lives outside `<data-dir>/models`. |
| `FLAIR_REQUEST_TIMEOUT_MS` | Whole-request deadline for REST calls through the CLI's shared REST sender (`authedRequest`), in milliseconds: an integer from `1` to `3600000`, default `300000` (5 minutes). It covers the request and the response body read. A request with a deadline above `300000` does not follow a redirect. The four REM work routes listed under `FLAIR_REM_REQUEST_TIMEOUT_MS` resolve that variable instead, and any request that passes its own explicit deadline — those routes or a command's own — is validated and returned before this variable is read. On expiry a GET or HEAD fails; every other method through that sender raises an outcome-unknown error and is not retried, and `flair rem restore` does not write that table and record id again in the same run. An empty or whitespace-only value is unset. | When a legitimate request needs longer than the default. A value outside the range, or a non-integer, is refused for the requests that resolve this variable. |
| `FLAIR_REM_REQUEST_TIMEOUT_MS` | Whole-request deadline for the REM work routes `POST /MemoryMaintenance`, `POST /ReflectMemories`, `POST /MemoryDedupStats` and `POST /AutoPromoteCandidates`, in milliseconds: an integer from `1` to `3600000`, default `1800000` (30 minutes). It overrides `FLAIR_REQUEST_TIMEOUT_MS` for those routes and is read only for them; every other request through the shared REST sender that passes no explicit deadline resolves `FLAIR_REQUEST_TIMEOUT_MS`, else the shared default. An empty or whitespace-only value is unset. | When a REM work route legitimately needs longer than 30 minutes. A value outside the range, or a non-integer, is refused for those routes before the request is sent. |

---

## Agent authentication

Agents authenticate with **Ed25519 per-agent keys**:

```bash
# Register an agent (generates Ed25519 keypair at ~/.flair/keys/myagent.key)
flair agent add myagent

# List registered agents
flair agent list --admin-pass-file ~/.flair/admin-pass
```

Agent requests use the agent's private key. The signed payload is `agentId:timestamp:nonce:METHOD:<path+query>` with a 30-second replay window and nonce deduplication.

This guarantees **write isolation** (no agent can write as another) and identity-verified reads. Reads are intentionally more open: any verified agent on the same instance can read any other agent's non-private memories. Only `visibility: private` memories are owner-only. See [SECURITY.md](../SECURITY.md) for the full model.

### The private key

- Lives at `~/.flair/keys/<agent>.key` (raw 32-byte Ed25519 seed, mode `0600`).
- **Stays on the host that owns the agent.** Don't copy it to another machine — register a new agent identity there.
- **Don't check it into git.** Rotate first if compromised: `flair agent rotate-key <id>`.
- `flair backup` excludes private keys by default. Back them up separately if you want offsite recovery.

See [secrets-and-keys.md](secrets-and-keys.md) for the full threat model and key lifecycle.

---

## Verify it works

### Quick health check

```bash
flair status
```

The **✓** icon means everything is healthy. A **⚠** means something worth looking at; **🔴 unreachable** means the health check failed.

```bash
flair status --agent myagent     # full detail: memory counts, soul entries
flair doctor                   # automated diagnosis + fix suggestions
```

### End-to-end smoke test

```bash
# Write a memory
flair memory add --agent myagent "Harper v5 sandbox blocks node:module but process.dlopen works"

# Find it by meaning (not keywords)
flair memory search --agent myagent "native addon loading in sandboxed runtimes"
# Prints raw JSON search results.
```

### Connectivity

```bash
curl http://localhost:19926/Health              # public, no auth needed
flair doctor                                    # checks embeddings, auth, connectivity
```

See [troubleshooting.md](troubleshooting.md) for common issues and fixes.

---

## Upgrade

`flair upgrade` is install → restart → verify → rollback-on-failure in one step:

```bash
# 1. Back up first, always
flair backup --output ~/flair-backup-$(date +%Y%m%d).json --admin-pass-file ~/.flair/admin-pass

# 2. Check what's outdated (doesn't install anything)
flair upgrade --check

# 3. Upgrade — installs, restarts, and verifies in one step
flair upgrade

# 4. Verify
flair status
flair doctor
```

Optional: `flair upgrade --snapshot` takes a byte-exact snapshot of `~/.flair/data` before upgrading, so you can restore the physical data directory if the new version writes data the old version can't read.

See [upgrade.md](upgrade.md) for the full walkthrough including re-embedding, rollback, and downgrade.

---

## Backup & restore

```bash
# Backup all data (agents, memories, souls). Writes the archive and, beside it,
# flair-backup-YYYYMMDD.json.sha256
flair backup --output ~/flair-backup-$(date +%Y%m%d).json

# Restore an archive (its .sha256 sidecar sits beside it, unless the archive is approved on this host; see below)
flair restore ~/flair-backup-20260405.json
```

Always backup before upgrades. `flair backup` excludes private keys.

Before its first write, restore reads each archived agent from the target, asks the server about each archived skill (`check` of `POST /RestoreSkill`), and prints what it will do. `--dry-run` writes nothing and prints the same plan. When there is an agent to create, it asks the server whether it can (`prepare` of `POST /AgentAdminMutation`).

| The target holds | Restore |
|---|---|
| no agent with the id | creates the agent from the archived row; an active agent with a stored Ed25519 public key can then sign in with the matching private key |
| the agent, with the archived public key | updates the row to the archived one and keeps the stored `createdAt`; a row that already equals the archive is not written |
| the agent, with another public key | does not write the row and names the agent; the archived Souls and Memories are written, and then belong to the agent with the stored key |
| the agent, with no key yet (`pending`), and the archive has one | the same; for the archived key, run `flair agent remove <id> --keep-keys` and restore again (the removal also deletes Memories and Souls that the archive does not hold); for a new key, run `flair agent rotate-key <id>` |

- **A deactivated agent stays deactivated.** An agent that is deactivated on the target keeps that status, also when the archive holds it as active; `flair principal enable <id>` activates it. An archived deactivated agent is stored as deactivated.
- **`role` decides who is an administrator.** An agent that is created or updated is an administrator when the archived `role` is `admin`, whatever its `admin` field says. Restore prints who becomes an administrator by its role, who stops being one, and who becomes deactivated. An id that the server's `FLAIR_ADMIN_AGENTS` names is an administrator whatever its row says; restore says so when it has created it.
- **The agent's home.** `flair backup` writes the id of its instance into the archive (`instanceId`). An agent of that instance is created as an agent of the target; an agent that came from another instance by [federation](federation.md) keeps that instance as its home.

Restore creates agents only on a server that knows the `restoreAgent` command; on an older server it stops before the first write and says to upgrade. An agent that cannot be written is reported with the reason; restore goes on, and exits non-zero at the end. In merge mode, the Souls and Memories of an agent that could not be created, or whose update was refused with HTTP 400, 403 or 404, are left out. Restore reads each agent again directly before it updates it; if it has changed since the plan was printed, or it cannot be read, restore leaves it alone and says to run it again. An agent that has appeared since then is left alone in the same way.

After a successful write, restore reads the row back and reports a mismatch in the fields it verifies (the selected fields in `src/lib/preserved-fields.ts`; server-managed fields such as `provenance` and `updatedAt` are excluded). When the server redacts `content`, `summary` or `trigger` in a Memory other than a skill, restore compares the row with the text the server reports as stored. If that text and the other verified fields match, restore counts the Memory as restored and lists all such Memories on one line. A Soul, or a Memory other than a skill, whose write is refused with HTTP 4xx other than 409 is not read back. A Soul row that the target does not hold is stored with the archived `createdAt` if that is a UTC ISO time, else with the server's time; a stored Soul row keeps its own. Restore reports `createdAt` as a mismatch when the archive holds one and the stored one differs. Archived promotion verdicts are not restored either: when restore gets to a Memory row other than a skill that carries one, an ordinary write of it is refused (HTTP 403), and restore reports the row as failed, unless the stored row already matches the verdict fields sent; the other write rules apply as for any row. `--replace` does not delete a Memory other than a skill whose archived row carries a verdict: the stored row stays, and the archived row is refused as above. A Memory row without a verdict is written; in merge mode, a stored verdict is cleared when the text changes.

#### Skills

Restore writes each archived skill last, in one step with all its versions; they keep their ids and closing times. The shipped `skill:using-flair` belongs to the target's administrator. When the server refuses the check of it with 409 `skill_id_reserved` or `skill_id_taken`, for example because an agent on the target has the administrator's name, restore names it, leaves it out in both modes and exits non-zero. Another skill whose owner has no Agent row, neither in the archive nor on the target, is restored only by an administrator of that name (`--admin-user`).

The usual cases; restore prints before its first write what it does with each skill.

| The target holds | Without `--replace` | With `--replace` |
|---|---|---|
| nothing of the skill | stores it | stores it |
| an older state of the skill | adds the missing versions, and closes what the archive has closed | writes it as archived |
| an open version that the archive does not have | leaves the skill as it is, and names it | writes it as archived; the other version is closed, not deleted |
| only closed versions, while the archive has an open one | leaves the skill as it is, and names it | writes the archive's version, which is then open |
| the version that is open in the archive, with another text | leaves the skill as it is, and names it | writes the archived version |

Without `--replace`, the merge can keep the skill that is on the target. Restore names it then, and that is a result, not a failure. When a skill cannot be restored for another reason, restore prints the reason and exits non-zero. With `--replace`, any other refusal before the first write stops the restore: nothing is written or deleted. Without it, restore goes on with the other rows. Restore refuses in the same way an archived memory that is no skill and whose id, or whose `supersedes`, is a skill on the target. On a server without `POST /RestoreSkill`, restore stops before the first write and says to upgrade.

The backup does not hold the change history of a skill (`InstructionVersion`). On an instance that never held the skill it starts with the restore; on another one, a restore that changes the skill adds to it.

`flair backup` writes two files: the archive and `<archive>.sha256`, the SHA-256 of the archive's exact bytes in `sha256sum` format (from the archive's directory, `shasum -a 256 -c <archive>.sha256` or GNU `sha256sum -c <archive>.sha256` checks it; for a file name containing a carriage return, use GNU `sha256sum`). Keep and move the two files together. `flair restore` verifies the pair before it sends any request, `--dry-run` included. It refuses an archive whose sidecar does not match, and an archive with no sidecar unless that archive is approved on this host (below). The sidecar detects a damaged, truncated or mismatched file; it does not prove who wrote the archive.

### Restoring an archive written before digest sidecars

An archive with no `.sha256` sidecar is restored only after the operator approves its exact bytes on the host that restores it:

```bash
# 1. Print the archive's SHA-256. This approves nothing and needs no credentials.
flair backup-approval legacy-admit ~/flair-backup-20250101.json

# 2. Compare that digest with a record you trust, then approve exactly those bytes.
flair backup-approval legacy-admit ~/flair-backup-20250101.json \
  --confirm-digest 3f5c...e1a9 --admin-pass-file ~/.flair/admin-pass

# 3. Restore it.
flair restore ~/flair-backup-20250101.json --admin-pass-file ~/.flair/admin-pass
```

Approving, a confirmed legacy admission (with `--confirm-digest`) and revoking need operator credentials: the admin password, which the command checks as a super_user against this host's running Flair. It finds the operations port from `--ops-port`, `FLAIR_OPS_PORT`, the local config, or the HTTP port minus one. Approvals live in `~/.flair/approved-archives/`, which must be owned by you: its directories mode `0700` and its record and archive files mode `0600` (a private temp file left by an interrupted approval is ignored; any other entry is refused before the store creates anything). The store keeps a copy of each approved archive under its SHA-256 and a record of when and by whom it was approved. No REST route can approve, revoke, list or read it. `flair backup-approval list` shows the approvals and checks each stored copy; `flair backup-approval revoke <sha256>` withdraws one. Restore uses an approval, of either kind, only while it is unrevoked and its stored copy still hashes to the archive's digest, and it restores that stored copy.

An approval authorizes those bytes on this host until you revoke it, so restoring an older approved archive deliberately is possible. It does not show where the archive came from, that a past promotion decision in it was right, or that an archive without a sidecar is unchanged since it was written. `flair backup-approval approve <archive>` records an approval for an archive that has its sidecar; `flair restore` does not need one for such an archive.

---

## Federation

Available. Pair a local instance as a hub or spoke with another Flair instance:

```bash
# On the hub — generate a one-time pairing token triple
(umask 077; set -C; flair federation token --admin-pass-file ~/.flair/admin-pass > triple.json)

# On the spoke — its own admin password writes the local Peer row
flair federation pair <hub-url> --admin-pass-file ~/.flair/admin-pass --token-from ./triple.json

# Sync (one-shot)
flair federation sync --admin-pass-file ~/.flair/admin-pass
```

`set -C` refuses an existing `triple.json`; remove an old one first (`rm triple.json`).

Full walkthrough: [federation.md](federation.md).

---

## See also

- [deployment-shapes.md](deployment-shapes.md) — choose your shape
- [quickstart.md](quickstart.md) — zero to working in 5 minutes (laptop)
- [quickstart-fabric.md](quickstart-fabric.md) — reachable Harper Fabric URL for Cursor cloud / Grok Bot
- [upgrade.md](upgrade.md) — full upgrade mechanics (re-embedding, rollback, downgrade)
- [federation.md](federation.md) — hub-and-spoke sync between instances
- [troubleshooting.md](troubleshooting.md) — common issues and automated diagnosis
- [system-requirements.md](system-requirements.md) — measured resource usage
- [secrets-and-keys.md](secrets-and-keys.md) — agent keys, admin password, threat model
