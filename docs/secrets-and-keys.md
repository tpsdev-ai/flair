# Secrets and keys

Flair owns **identity**. Flair does **not** own arbitrary secrets. This page draws the line and shows you how to wire both into your agent setup without leaking anything into shell history, repo configs, or process arguments.

## What Flair owns: agent identity (Ed25519)

For each registered agent, Flair stores:

- A **public key** in the `Agent` table (server-side; used to verify signed requests).
- A **private key** at `~/.flair/keys/<agent>.key` on the host that owns that agent — a 32-byte Ed25519 seed, or an exported base64 key string that `flair import` restores unchanged. `flair init --agent <id>`, `flair agent add <id>`, `flair principal add`, `flair import`, and `flair agent rotate-key <id>` create or stage a new key owner-only (`0600`) from the first byte on POSIX; an existing key with group or world bits is refused with `chmod 600 <path>` and left unchanged on the create and reuse paths, while rotation reports it. A successful rotation replaces the file; a failed update leaves it. The keys directory is requested with mode `0700` (the umask may make it narrower; an owned directory with group or world bits is tightened). On Windows mode bits do not establish owner-only.

Agents sign requests to Flair with this key. The server verifies signatures against the registered public key. The signed payload is `<agentId>:<timestamp>:<nonce>:<METHOD>:<path+query>` with a 30-second replay window and nonce dedup — replays inside that window are rejected.

Lose the key file and the agent is locked out (`flair agent rotate-key <id>` to issue a new pair). A rotation writes the new public key through the instance's `AgentAdminMutation` command, so the instance must run a server that implements preparation for key rotation and the `rotateKey` command. If the preparation is answered with an untyped 404 or 405, or with `400 invalid_agent_command`, the command prints an upgrade message and stops before it generates, backs up or stages a key.

## Flair admin password (Harper instance)
- Fresh local `flair init` writes the supplied or generated admin password to `~/.flair/admin-pass` (mode `0o600`).
- The `--admin-pass-file <path>` option allows reading the password from a file (for pre-staged secrets).
- The `--admin-pass <pass>` option is deprecated due to shell history exposure; use `--admin-pass-file` or environment variables instead. A warning is printed when this option is used.
- Environment variables `FLAIR_ADMIN_PASS` and `HDB_ADMIN_PASSWORD` are also supported.
- Before the CLI's shared request path (or the helper its direct sends use) sends the admin password or `FLAIR_TOKEN` to an instance, it checks where it would go (#3232). A local destination must be one process with a Harper command line listening on the HTTP and ops ports, on the address the command connects to (on macOS, bound to that exact address); this is read from the OS listener table, for local destinations only. A remote instance gets only a password given on that command with `--admin-pass-file` or `--admin-pass`, or the administrator password Fabric provisioning selected in that `flair init` run, when its HTTP and ops endpoints both use https on the same host, and the command names that destination's origin on stderr. When the check refuses, the refused password or token header is not sent. Except in the cases listed next, a password from the environment or `~/.flair/admin-pass` is then replaced by an agent key's signature when a key that loads is available, and the request is sent signed; when its admin password is refused, `flair status deep --bootstrap` signs a bootstrap request only with the key whose signed `/HealthDetail` read got a 2xx answer (else the pinned agent's), and only for that agent's own bootstrap. It is not replaced when nothing the CLI can see listens on the HTTP port, when the request goes to the Harper operations API, when `flair backup`, `export`, `import` or `restore` sends it, when `flair status deep --bootstrap` has no such key for a bootstrap request, or when the command resolved the password itself and passes it to the shared request path as an explicit password (for example `flair idp test`, `flair rem restore --apply`, the launchd credential check); a password given with `--admin-pass` or `--admin-pass-file` is never replaced. Without a replacement the refusal is the command's error: `flair backup`, `export`, `import` and `restore` exit 1 at the first one; for its detail read `flair status` shows its limited view instead, and `flair federation watch` logs it and continues. Requests that some commands send directly (not through the shared request path or its helper) to a loopback host on a port they select are not checked yet; that class is deferred to slice 1b-2 of #3232. Requests carrying a Fabric cluster credential are deferred to slice 1c, except the ones `flair init` sends to register its agent.
- After the first start, Harper's persisted user hash is the source of truth. `HDB_ADMIN_PASSWORD` will not rotate it. Without `--reset-admin-pass`, supplied credentials are refused when no instance is running and an admin-pass file or persisted admin user exists, except that `--skip-start` can reuse an identical securely read credential.
## What Flair does *not* own: API keys, tokens, third-party credentials

Things that are NOT Flair's job:

- LLM provider API keys (Anthropic, OpenAI, Gemini, DeepSeek, Ollama Cloud, etc.)
- Database connection strings
- Cloud provider credentials (AWS, GCP, Azure)
- GitHub PATs, GitLab tokens, npm publish tokens
- Webhook URLs containing secrets (Discord, Slack, etc.)
- Anything else your agent needs to talk to the rest of the world

These belong in your **OS keyring** (macOS Keychain, Linux secret-service, Windows Credential Manager) or a dedicated secrets manager (1Password, HashiCorp Vault, age-sops, AWS Secrets Manager). Flair stays focused on what it's good at — identity and memory — and inherits the OS-level security model for everything else.

## Patterns for wiring secrets into agent CLIs

The general principle: **never put a secret in a config file checked into a repo, never pass one as a command-line argument, never `echo $SECRET` in a shell that has history**. Read it at process-start from the OS keyring or an env-only source, and pass it through the env to the child process.

### macOS — Keychain

Store once via the Keychain Access app, or:

```bash
security add-generic-password -a "$USER" -s "anthropic-api-key" -w "sk-ant-..."
# read at use:
security find-generic-password -a "$USER" -s "anthropic-api-key" -w
```

In your `.mcp.json` / `~/.gemini/settings.json` / `~/.codex/config.toml`, reference an env var (don't put the secret literal). Then export the env var from a shell wrapper that reads from Keychain at start:

```bash
# ~/.config/agent-env.sh — sourced by your shell rc, NOT checked into git
export ANTHROPIC_API_KEY="$(security find-generic-password -a "$USER" -s "anthropic-api-key" -w)"
export OPENAI_API_KEY="$(security find-generic-password -a "$USER" -s "openai-api-key" -w)"
export GEMINI_API_KEY="$(security find-generic-password -a "$USER" -s "gemini-api-key" -w)"
```

Then your agent CLI configs can reference `${ANTHROPIC_API_KEY}` etc. by name.

### Linux — secret-service (GNOME Keyring / KWallet via libsecret)

```bash
# Store
secret-tool store --label="Anthropic API Key" service anthropic-api-key
# (paste the secret when prompted)

# Read
secret-tool lookup service anthropic-api-key
```

Same wrapper-script pattern: read from `secret-tool` in `~/.config/agent-env.sh`, export as env vars.

### 1Password CLI (cross-platform, recommended for teams)

1Password's `op` CLI gives you reproducible secret-loading in scripts and CI:

```bash
op signin

# Read at use
ANTHROPIC_API_KEY="$(op item get "Anthropic" --field credential --reveal)"
```

For agent CLI configs, run them under `op run`, which substitutes `op://` references at process-start without ever touching disk:

```bash
op run --env-file=.env.agent -- claude
```

Where `.env.agent` (checked-in-able, just references — no secrets) contains:

```
ANTHROPIC_API_KEY=op://Personal/Anthropic/credential
OPENAI_API_KEY=op://Personal/OpenAI/credential
```

### age + sops (for repo-checked-in encrypted secrets)

If you must store secrets in a repo (e.g. a deployment config that includes a webhook URL), encrypt them with [sops](https://github.com/getsops/sops) using [age](https://github.com/FiloSottile/age) keys. Decrypt at deploy time, never in source.

```bash
# Encrypt a secrets file
sops --age $(cat ~/.config/sops/age/keys.txt | grep public | cut -d' ' -f4) \
     --encrypt --in-place secrets.env

# At process start
sops --decrypt secrets.env > /tmp/.env.runtime && \
  set -a && . /tmp/.env.runtime && set +a && \
  shred -u /tmp/.env.runtime
```

## Wiring keys into the major agent CLIs

The pattern is identical across CLIs: the CLI config references env var names, your shell wrapper exports those env vars from the OS keyring at start. **The CLI config never holds the secret literal.**

### Claude Code

`claude` reads `ANTHROPIC_API_KEY` from the env. Set it via the wrapper-from-Keychain pattern above; never `claude --api-key sk-ant-...` (writes to shell history).

The flair-mcp server (`@tpsdev-ai/flair-mcp`) reads `FLAIR_AGENT_ID` and (optionally) `FLAIR_KEY_PATH` from its own env block in `.mcp.json`. The Flair private key isn't a "secret" you load from Keychain — it's a key file on the signing host.

### Gemini CLI

`gemini` reads `GEMINI_API_KEY` (or `GOOGLE_API_KEY` depending on the auth mode) from the env. Same wrapper pattern.

For the flair-mcp server: in `~/.gemini/settings.json`, the `mcpServers.flair.env` block declares `FLAIR_AGENT_ID`, but the value is just a string (the agent id, not a secret).

### OpenAI Codex CLI

`codex` reads `OPENAI_API_KEY` from the env. Same wrapper pattern.

For the flair-mcp server: in `~/.codex/config.toml`, the `[mcp_servers.flair.env]` table declares `FLAIR_AGENT_ID` (just a string).

### Hermes (Nous Research)

Hermes uses `~/.hermes/.env` for provider API keys (managed by `hermes auth`). The Flair plugin (`packages/hermes-flair/`) reads `FLAIR_AGENT_ID` and `FLAIR_KEY_PATH` from env or `$HERMES_HOME/flair.json`. Per the plugin's own `get_config_schema()`, secret fields go to `.env`, non-secret fields go to JSON.

## What to do with the Flair private key itself

Treat `~/.flair/keys/<agent>.key` like an SSH private key:

- **Stays on the host that owns the agent.** If your agent runs on a given host, the key lives on that host. If you spin up the same agent on another machine, **don't copy the key** — register a new agent identity (`flair agent add <id>-on-<other-host>`) on that machine. Different identities, same Flair instance can store memories for both, you decide cross-agent visibility.
- **On POSIX, created owner-only (`0600`) from the first byte** by `flair agent add`, `flair init`, `flair principal add`, and `flair import`; an existing key with group or world bits is refused, not changed (`chmod 600 <path>`). `flair doctor` warns about such a key file, and `flair status` does the same for a local target, naming its mode and the fix; the check covers the standard `resolveKeyPath` locations: `$FLAIR_KEY_DIR/<agent>.key` when set, `~/.flair/keys/<agent>.key` and the legacy `~/.tps/secrets/flair/<agent>-priv.key`; explicit key paths (such as `--key`) are outside this scan; a symlinked agent key is reported as not checked. Don't relax it.
- `flair export --include-key` creates its default output exclusively at `0600` and refuses an existing path; with an explicit `--output` it replaces the file through a `0600` temp file. Keystore seeds replace existing files through a `0600` temp file. A generated passphrase is published at `0600` if its path is absent; when the generated passphrase file is used (`FLAIR_KEY_PASSPHRASE` unset), an existing file with group or world bits is refused unchanged before reading (`chmod 600 <path>`). On Windows the mode bits do not apply.
- **Don't check it into git.** `.gitignore` should already exclude `~/.flair/keys/`; if you're ever tempted to share keys for "convenience," rotate first (`flair agent rotate-key <id>`).
- **Backup separately**, encrypted. The `flair backup` command excludes private keys by default. Roll your own backup of `~/.flair/keys/` via age-encrypted archive if you want offsite recovery.

## Key cleanup

`flair keys prune` classifies every `.key` file in the key directory and, with
`--apply`, archives the eligible key files under the keys directory in
`<keysDir>/.pruned/<date>/`. On POSIX, before it moves the first stale key,
`--apply` runs POSIX ownership and mode-bit checks on the keys directory's real
path and refuses one that is a symlink, is not a directory, is not owned by the
current user, or has a group or other write bit, and any ancestor on that real
path that is owned by neither the current user nor root or has a group or other
write bit without the sticky bit. When the keys directory is reached through a
symlinked parent, eligible key files are archived beneath its resolved path.
On POSIX the
archive directory must be a directory the current user owns with no group or
other bits (a missing one is created that way, an existing wider one is
tightened), and a successful move verifies the archived private key is `0600`;
after a failed post-move check the move is not rolled back and the command
names the archive path, which the operator must inspect, along with its mode,
before repairing it (a later prune scans the key directory and ignores
`.pruned`); where
`process.getuid` is unavailable the archive move is refused and nothing moves.
Keys with refused sidecars stay in place.
It never deletes a file itself. A move can still replace an entry that a
concurrent writer creates at the destination before the move lands: the selected
archive name, or, when a failed key move rolls its sidecar back, the sidecar's
original path.

- Agent signing keys whose seed parses are prunable when the agent is not
  registered on the targeted instance, except node-shaped files without `.pub`.
- Node-shaped files (`flair_<hex8>.key` without `.pub`) stay report-only.
  Minting attempts to record a sidecar; sidecar-write failure leaves them report-only.

Unreadable reference rows leave node-shaped files unidentified.

## Threat model summary

| Asset | Owned by | If compromised → |
|---|---|---|
| Flair agent private key (`~/.flair/keys/<agent>.key`) | Flair (you, on the host) | Attacker can **write** memories under that agent's identity and read that agent's **`private`**-marked memories until you rotate. Use `flair agent rotate-key <id>`. Other agents' write identity is unaffected — they can't be impersonated with this key. |
| LLM provider API keys (Anthropic, OpenAI, etc.) | OS keyring / 1Password | Standard provider revocation: rotate the key in the provider's console, update keyring entry. |
| Cross-host secrets (1Password vault, age-sops) | The secret manager itself | Trust falls back to that manager's MFA / key handling. Document recovery in your team's ops runbook. |
| Memory contents | Flair (server-side) | Write access requires the owning agent's key → see "Per-agent write isolation, org-wide non-private read" below. |

### Per-agent write isolation, org-wide non-private read

Writes are scoped per `agentId` and isolation is enforced **server-side** by Ed25519 signature verification — not by client convention. An attacker with another agent's key can write memories as that agent, but cannot forge writes under *your* agent's identity without *your* key.

Reads are a different, and intentionally more open, story: within one Flair instance (one org), any verified agent — not just an attacker with a stolen key — passes the base visibility check for another agent's non-private memory; non-admin by-id and collection reads of retained closed skills additionally require readable current authority. That's the shipped access model (open-within-org read; see [SECURITY.md](../SECURITY.md)), not a consequence of key compromise. A key leak's actual *incremental* exposure is narrower than "read your agent's memories": it's (1) the ability to write under that agent's identity, and (2) the ability to read that agent's `visibility: private` memories, which restrict non-admin reads to their owner. Non-private memories pass the org-wide base visibility check, while non-admin Memory by-id and collection reads of retained closed skills remain subject to current authority.

The hard boundary in this model is the **federation edge** — a separate Flair instance / org. That's a different threat model from password-based or API-key-based memory services where a leaked key gives access to the full namespace across every trust boundary, not just one org.

## See also

- [`docs/auth.md`](auth.md) — full auth scheme and signature format
- [`docs/mcp-clients.md`](mcp-clients.md) — wiring the flair-mcp server into Claude Code / Gemini CLI / Codex CLI
- [`packages/hermes-flair/README.md`](https://github.com/tpsdev-ai/flair/blob/main/packages/hermes-flair/README.md) — Hermes-specific plugin auth notes
