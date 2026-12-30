# Deploying on Harper Fabric

Run Flair as a component on [Harper Fabric](https://www.harperdb.io/) — managed, hosted,
multi-region — instead of a local process you own. The hosted counterpart to
[deployment.md](deployment.md); two things define it: you *deploy* rather than install,
and **you get no shell on the node.**

## When to use it

| | Standalone local | Harper Fabric |
|---|---|---|
| You run | `flair init` | `flair deploy` |
| Shell on the node | yes | **no** |
| Multi-region / failover | no | yes |
| Upgrade | `flair upgrade` | `flair upgrade --target <url>` |

Choose Fabric for an always-on hub in more than one region. For a single instance on a VPS
you already have, [Remote Server](../README.md#remote-server) is simpler and keeps your shell.

---

## Quickstart

New user who just needs a reachable `FLAIR_URL` for Cursor / Grok Bot? Start at
[quickstart-fabric.md](quickstart-fabric.md). This page is the operator path.

### 1. Deploy the component

```bash
export FABRIC_USER=<admin> FABRIC_PASSWORD=<pass>

# Validate args and package layout without deploying
flair deploy --fabric-org <org> --fabric-cluster <cluster> --dry-run

flair deploy --fabric-org <org> --fabric-cluster <cluster>
```

Target defaults to `https://<cluster>.<org>.harperfabric.com`; override with `--target`.

Credentials go via the environment, not argv, so they stay out of `ps`. Use
`--fabric-password-file <path>` (mode `0600`) when scripting; inline flags leak to history.

Deploy verifies the served API (Harper reports success for a component serving
nothing; `--no-verify` opts out), waits 600s for replication (Harper's 120s default
aborts mid-replicate on Fabric), and polls for convergence before reporting one.

> `--fabric-token` is accepted but **fails** — `deploy_component` is Basic-auth only.

### 2. Provision

```bash
flair init --target https://<cluster>.<org>.harperfabric.com \
  --ops-target <ops-url> \
  --cluster-admin-user <user> --cluster-admin-pass <pass> \
  --remote --force
```

- `--force` is required — this writes to a live instance.
- `--remote` marks it a federation **hub** and creates the `flair_pair_initiator` role;
  `flair federation token` does both too, if that is not done yet.
- `--agent-id <id>` registers that agent through the server's administrator command. It
  needs `https` on a host that is not loopback, or `http` on `127.0.0.1` or
  `localhost`, with one host for both endpoints (`127.0.0.1` and `localhost` count as
  one), and a target without a path.
  With an existing id, init goes on only when the stored key is the local one. When the
  result is unknown, init prints a command that resumes without provisioning again. If
  the instance already has other agents and this one was not stored, that command stops
  and names `flair agent add`.
- Before attempting to set `admin`'s password, init saves the chosen or generated
  password locally in a mode-`0600` file; `--flair-admin-pass` chooses your own. The
  final credential path is `~/.tps/secrets/flair-fabric-hdb`. Init attempts this save
  only when it selects the branch that will try to create or update `admin`; an
  existing `super_user` cluster administrator is reused without writing a password
  file. With no file present the password is written directly and kept even if the
  deployment is refused; with one present, the new value is staged beside it and moved
  into place after the cluster accepts it and the staged copy verifies. If the cluster
  accepts the change but the saved copy cannot be confirmed, init prints the recovery
  step.

Run **once**, before serving multi-region traffic — see
[Multi-region](#multi-region-replication-vs-federation).

### 3. Verify

```bash
curl -sf https://<cluster>.<org>.harperfabric.com/Health
flair fleet verify --target https://<cluster>.<org>.harperfabric.com
flair status --target https://<cluster>.<org>.harperfabric.com
```

### 4. Connect a client

```bash
export FLAIR_URL=https://<cluster>.<org>.harperfabric.com

# Register an agent — see Ports below for when --ops-target is needed
flair agent add mybot --target "$FLAIR_URL" --ops-target <ops-url>
```

### `FLAIR_PUBLIC_URL` — set for you, and how to override it

OAuth metadata and A2A discovery advertise `FLAIR_PUBLIC_URL`; with it unset, every
URL a client is handed points at loopback and no remote client can authorize.

`flair deploy` ships it. The deploy already knows the URL — it is the target it
verifies the served API against immediately afterwards — so it writes
`FLAIR_PUBLIC_URL=<target>` into a `.env` in the component payload, and then checks
`GET <target>/OAuthMetadata` really does advertise a non-loopback issuer. That check
fails the deploy if it does not.

To advertise something other than the deploy target — a CDN, a reverse proxy, a
vanity domain — put your own `.env` in the package root:

```
FLAIR_PUBLIC_URL=https://flair.example.com
```

A value you set is never overwritten; the deploy prints the disagreement and keeps
yours. Any other keys in that file are carried through untouched.

Three things worth knowing about that file:

- Harper reads a component's `.env` **only** because flair's `config.yaml` declares
  its `loadEnv` plugin, above `jsResource`. Without that declaration the file is
  present and inert.
- A variable already set in the instance's **process environment** outranks the
  file. Harper's `loadEnv` skips any key already present in `process.env` (and logs
  an "Environment variable conflict" warning) unless `override` is declared, which
  flair does not declare. So a value you set through Fabric's own environment
  mechanism is what the instance uses, and a deploy cannot replace it.
- The deploy payload is stored in Harper's deployment record and replicated to every
  node, so anything in `.env` is persisted cluster-wide. flair puts no credential
  there. `HDB_ADMIN_PASSWORD` in particular cannot work from a component `.env` at
  all — Harper composes its own configuration before component env files load.

---

## Ports: the derivation trap

Locally, Flair serves data on `19926` and the ops API on `19925`. For a target with an
explicit port, the CLI derives **ops = data − 1**. Two ports are exceptions: HTTPS 443, see
below, and HTTP 80, for which it derives `19925`.

A managed endpoint is HTTPS on 443 with no port. **Fabric's ops API runs on the same hostname at port 9925** <!-- docs-freshness-allow: Fabric ops API port, not legacy data port -->, and the CLI derives that port for it:

```bash
# --target https://<cluster>.<org>.harperfabric.com   → ops derived as :9925 <!-- docs-freshness-allow: Fabric ops API -->
# --target https://<fabric-node>:19926/<instance>     → ops derived as :19925
```

**Pass `--ops-target <url>`** (or set `FLAIR_OPS_TARGET`) when the ops API answers at another
address, on any command that touches it: `init --target`, `agent add --target`, `federation token --target`.
`--agent-id` does not accept a target with a path segment.

Precedence in the commands that share one address order (`search`, `bootstrap`, `federation` and others):
`--target` > `--url` > a typed `--port` > `FLAIR_TARGET` > `FLAIR_URL` > localhost. For ops:
`--ops-target` > `FLAIR_OPS_TARGET` > derived from `--target`, else from a typed `--port` (`--ops-port`,
`FLAIR_OPS_PORT`, the ops port recorded with that port, or port − 1), else from `FLAIR_TARGET` > localhost.
Exceptions: `init` and `agent add` read `FLAIR_TARGET` before `--port`, for ops too; `status` reads `FLAIR_TARGET` and
`FLAIR_URL` before `--port`; `import` writes to `--url`, else to the instance on this host, and derives ops from
`--url`, else from a typed `--port`.

## Auth

Flair ships `authorizeLocal: false` — it only governs loopback, so it changes nothing
here; remote callers always need real credentials.

- Admin ops use Basic auth; agents use Ed25519 ([auth.md](auth.md)).
- `/Health` is public — your liveness check.
- Don't debug with raw `curl` — on Fabric the auth gate fires before the resource
  handler, so a hand-rolled request 401s in a way that looks like a Flair bug and isn't.

---

## Pairing a spoke to a hosted hub

No shell on the hub, so mint the token remotely rather than over `ssh`:

```bash
# On any machine — note --ops-target, this hits the ops API
(umask 077; set -C; flair federation token --admin-pass-file /path/to/hub-admin-pass \
  --target https://<cluster>.<org>.harperfabric.com \
  --ops-target <ops-url> > ./pair-triple.json)

# On the spoke
flair federation pair https://<cluster>.<org>.harperfabric.com \
  --admin-pass-file ~/.flair/admin-pass \
  --token-from ./pair-triple.json
```

`federation token` and `federation pair` both take `--admin-pass-file`, reading the
password in-process (mode 0600 enforced) so it stays out of shell history and the process
list; `--admin-pass` still works but lands in both, and `FLAIR_ADMIN_PASS` suits CI. The triple holds a
one-time credential — delete it after pairing (60-min TTL, `--ttl`). `set -C` refuses to
overwrite an existing `pair-triple.json`, so remove an old one first.

### Federation is push-only

**A spoke pushes up. It cannot pull down.** `POST /FederationSync` is one-directional per
call and there is no pull endpoint anywhere.

For both directions, each side pairs **as a spoke of the other**: two pairings, two
tokens, two syncs. No setting makes sync bidirectional.

Syncs `Memory`, `Soul`, `Agent`, `Relationship`. **`Presence` is not federated** — no
cross-spoke roster.

### Keeping a spoke synced

`flair federation sync` is one-shot; `watch` dies with its terminal. Use the scheduled
driver ([federation.md](federation.md#keeping-it-synced)):

```bash
flair federation sync enable --interval 300
flair federation sync status
```

> **The driver is local-only.** It writes a launchd job or systemd timer **on the machine
> running the CLI**; `--target` just points that local job at a remote instance. You
> cannot install a driver on a Fabric node.

A periodic one-shot, not a supervised watcher; `--interval` is the latency knob.
`flair federation status` omits its driver verdict for a remote `--target`.

---

## Multi-region: replication vs federation

Fabric gives you N regional nodes running one component — **not** N Flair instances.
Instance identity lives in the `Instance` table (`schemas/federation.graphql`); it is a
Harper table, so **it replicates** — every node shares one Flair identity.

| Layer | Handles | Scope |
|---|---|---|
| Harper replication | your app across its own regions | intra-app, automatic |
| Flair federation | this app ↔ another Flair instance | instance-to-instance, you pair it |

**You do not federate your own regions to each other** — Harper already did. Use
`flair federation pair` only to reach a *separate* Flair instance.

One asymmetry: identity replicates, but `flair-instance.yaml` (port config, per data
directory) does not. A node reporting a different **port** is expected; a different
**instance id** is not.

Provision once, from one place, before serving multi-region traffic: step 2's
`flair init … --remote` seeds the identity row so it exists before any node needs it.

---

## Operating it

### What works remotely

| Command | Gives you |
|---|---|
| `GET /Health` | liveness, no auth |
| `flair status --target <url>` | subsystem rollups; the only byte counts available remotely |
| `flair quality --target <url>` | recall/coverage; halted-migration reasons |
| `flair fleet verify --target <url>` | health, auth, version across origin + Flair peers |
| `flair federation status\|verify\|reachability --target <url>` | peer table, sync recency, probes |

`fleet verify` exit codes: 1 origin failed, 2 reachable peer diverged (wrong version), 3 reachable peer unreachable/auth-failed. Unverifiable peers (no endpoint on file) warn and exit 0.

`federation verify` is a different question (did this canary land). Exit 0 includes unverifiable peers (401/403, unreachable); exit 1 is a reachable peer missing the canary. It pushes before probing so a spoke with no sync daemon can still check.

> **A credential mismatch renders as an empty section, not an error.** `flair status`
> reads `/HealthDetail` with `FLAIR_ADMIN_PASS` / `HDB_ADMIN_PASSWORD` / a pinned agent
> key — **not** the `FABRIC_*` credentials `deploy` and `fleet verify` use. On failure it
> renders blank — a blank Disk section means "couldn't authenticate" as often as
> "nothing to report".

### What doesn't

**`flair doctor` takes no `--target`** — it hardcodes localhost, reads a local PID file
and shells out to `lsof`. The command you'd reach for when something breaks is unavailable
here. Unavailable too: `start`, `stop`, `restart`, `snapshot`, `reembed`, `rem`, `bridge`.

**Fabric's own cluster topology is invisible.** `fleet verify` sweeps *Flair's* federation
peer table, not Harper's cluster nodes. **`cluster_status` works on Fabric** — Fabric
always runs harper-pro (not the OSS harper build), so cluster_status is available over
the ops API. `0 peers known` means "0 on file", never "0 exist."

**There is no disk or quota telemetry.** `flair status` reports usage for two directories:
no free space, no total, no quota, no warning threshold, walk capped at six levels, no
per-component size. `system_information` is never called — an instance can hit its quota
with nothing saying so. The one indirect signal is a migration halting for space.

> **On `get_components`.** A source comment claims Harper excludes `node_modules`
> server-side. That is uncited and unverified, so this guide doesn't rely on it — and it
> wouldn't matter: Flair calls it only as a post-failure convergence oracle and discards
> the `size` field. Component disk usage is invisible structurally.

### The `mcp.enabled` operator step

MCP is **off by default**. The shipped component `config.yaml` contains
`@harperfast/oauth` → `mcp` → `enabled: false`. Until [flair#1152](https://github.com/tpsdev-ai/flair/issues/1152)
lands (interpolate from env — *ON HOLD*), you must flip this manually:

1. In your deployed component's `config.yaml`, change:
    ```yaml
    '@harperfast/oauth':
     mcp:
       enabled: true      # was: false
    ```
2. Re-deploy the component so Harper picks up the new value.
3. **Verify the `/mcp` surface is actually serving** (the flag alone does not
   guarantee it — a secret that is stored but never decrypted fails at self-verify):
    ```bash
    # Check /mcp is reachable and returning MCP protocol (not a loopback proxy or 404)
    curl -sf https://\<cluster\>.\<org\>.harperfabric.com/mcp
    # Should return MCP JSON-RPC content; if you get HTML redirect or 404 the flag
    # is not effective
    ```

**⚠ SECURITY CAVEAT — the upgrade-reverts trap.** Any package update or fleet component
update re-ships the literal `enabled: false` and silently darkens a live `/mcp` surface.
You must **re-flip to `true` after every upgrade** and re-deploy. An updated component
without this re-flip will appear healthy (`/Health` green) while its MCP tools are
dark to every connected client. If you rely on MCP, add the re-flip to your upgrade
runbook.

### MQTT configuration

Flair does not use MQTT. Its local starts run Harper with every MQTT listener
off: the TCP and TLS listeners (`mqtt.network.port`,
`mqtt.network.securePort`) and MQTT over WebSocket on the HTTP port
(`mqtt.webSocket`), set on every start. A component deployment does not go
through those starts, and a component's `config.yaml` cannot set it (`mqtt`
belongs to the instance's root configuration). So, by default, `flair deploy`
and `flair upgrade --target` set those listeners off in the target's
configuration through its operations API and request the worker restart that
applies it; they do not confirm the listeners' live state. `--keep-mqtt-config`,
`--no-restart` and `--no-verify` change these steps (below).

**Before deploying**, they send:

```json
{ "operation": "set_configuration", "mqtt_network_port": null, "mqtt_network_securePort": null, "mqtt_webSocket": false, "replicated": true }
```

`replicated` follows the deploy (`--no-replicated` sends it to the origin
only; an instance without replication is set on its own). If the target
refuses it, or its answer names a cluster node that did not take it, nothing
is deployed, and the error names the node and the request to send to it.

**After the deploy's restart**, they read the target's configuration back
through its operations API. An answer that is not a recognizable root
configuration (it must carry Harper's `http` and `operationsApi` sections and
its `rootPath`) is reported as not confirmed, never as off, and the saved
`mqtt` section must read off (`mqtt.network.port` and `mqtt.network.securePort`
null, `mqtt.webSocket` false); a mismatch is named by field and category, such
as `mqtt.webSocket is not false`. Either failure fails the command after the
deploy, with the request to send.

Harper applies the setting when the shared HTTP worker threads, which start
the MQTT listeners, restart. The deploy's own restart covers them, except for a
fresh isolated deploy: when the root configuration marks Flair `isolated: true`
and Harper does not find it already active, Harper restarts only Flair's own
worker (for an application it finds already active, it restarts every
worker). For an isolated Flair they therefore also request the shared worker
threads' restart through the operations API (`restart_service`, `"service":
"http_workers"`, `"scope": ""`, replicated with the deploy; a standalone
instance, which refuses the replicated request, gets it on its own) and follow
Harper's job. The command fails when the restart request fails or is answered
without a job id, and on these job outcomes: a job read that does not succeed
(refused before its body is parsed), a job that does not complete, a completion
message that is not exactly Harper's for that job, a replicated result without
its node list, or a node the result lists without Harper's completed-job
message (each named, with the request to send to it). Nodes are judged as the
job's result lists them: that list is not compared with the nodes the
configuration answer named. A completed job is not proof that a node's workers
restarted: Harper sends a node's restart-complete from a `finally` and does
not carry the worker replacement's outcome.

**What they report.** Exactly this, and nothing more:

```
MQTT listeners configured off on <the target and the nodes the replicated answer named>; shared workers restart requested (job <id>: <each node's outcome>, or: with the deploy's own restart); the saved configuration on <the target's operations host> reads off. Listeners stop when each node's workers restart; flair does not probe them. To confirm on a node, connect an MQTT client to its MQTT ports or WebSocket path.
```

Flair does not connect to the MQTT listeners. To confirm that a node stopped
serving MQTT after its workers restarted, connect an MQTT client to that node's
MQTT ports (1883 and 8883 by default) or to its MQTT-over-WebSocket path on the
HTTP port.

With `--no-verify` (both commands) the post-restart step is skipped (the saved
configuration is not read back, and no restart is requested for an isolated
application), and with `--no-restart` the setting takes effect at the next
restart; both print the restart request to send. With `--keep-mqtt-config`
neither step runs.

**URLs.** The operations API URL is resolved as for every remote command:
`--ops-target` / `FLAIR_OPS_TARGET`, else derived from the target. The target
and the operations API URL must be http or https URLs with a host, and nothing
but scheme, host, port and path: any other scheme (such as `file:` or
`javascript:`), a URL without a host, a user name, password, query or fragment
is refused before either command prints or sends anything. The operations API
calls follow no redirect. Every URL the MQTT-off steps print, and the target
URL in the commands' own deploy lines (`flair deploy`'s next-steps example
included), shows scheme, host, port and path only; that includes the
operations API URL they name for a cluster node, which they build only from a
node name that is a valid host name or IP address.

**Output.** The errors and progress lines of these MQTT-off steps quote a
remote answer's HTTP status code, a restart job's id (when it is a plain
token) and state, and cluster node names as its answers give them (when they
are valid host names or IP addresses); never its body, a job's message, a
configuration value or a transport error's text. This covers only these
steps: the Harper deploy between them runs Harper's CLI, whose output is
streamed as it comes.

`flair doctor` (local instances; it takes no `--target`) reports an instance
whose saved configuration starts an MQTT listener, and names the call that
sets the listeners off in the configuration. It reads the configuration, not
the running listeners: worker threads that have not restarted since the
configuration changed may still serve their previous listener configuration,
and doctor says so on every path, including when it cannot read the
configuration. It follows no redirect: a redirected configuration read is NOT
RUN.

**Turning MQTT on deliberately.** Send `set_configuration` with the listeners
you want (for example `"mqtt_webSocket": true`), then restart the worker threads
(`restart_service` with `"service": "http_workers"`). Pass `--keep-mqtt-config`
to later `flair deploy` / `flair upgrade --target` runs so they leave the
instance's MQTT configuration as it is. Table subscriptions, publishes and
retained publishes over MQTT then follow the same policy as SSE and WebSocket
subscriptions: administrators and trusted internal callers only
([api-reference.md](api-reference.md)).

### npm cache on the node

`flair deploy` and `flair upgrade --target` pass Harper an `install_command` that runs
`npm install --cache <tmp>` and deletes that directory when the install finishes. The
node's `~/.npm/_cacache` is no longer the install cache, so repeated deploys do not
accumulate tarballs ([flair#886](https://github.com/tpsdev-ai/flair/issues/886)).

Harper still consults `install_command` only when `node_modules` is absent — that is
exactly when a fresh extract runs the install, which is every deploy (Harper replaces
the component directory). There is nothing for an operator to clean.

### Backup and rollback

`flair snapshot` is local-only. Back up before every upgrade — `flair backup` takes
**`--url`**, not `--target`:

```bash
flair backup --url https://<cluster>.<org>.harperfabric.com \
  --admin-pass-file <path> --output ./flair-backup.json

# --check shows the version diff and plan without deploying
flair upgrade --target https://<cluster>.<org>.harperfabric.com --check
```

Full path: [upgrade.md](upgrade.md#upgrading-a-fabric-deployed-instance).

### Memory ids: operator-run checkpoint and post-operation check

`flair fleet verify` probes health and version. Deploy's replication-error check compares
component-tree metadata. Neither checks Memory rows. Checkpoint the instance's Memory ids
before the operation, then verify after:

```bash
flair memory checkpoint --target https://<cluster>.<org>.harperfabric.com \
  --fabric-user admin --fabric-password-file ~/.tps/secrets/flair-fabric-hdb

# ... the planned cluster operation ...

flair memory verify --target https://<cluster>.<org>.harperfabric.com \
  --fabric-user admin --fabric-password-file ~/.tps/secrets/flair-fabric-hdb
```

The checkpoint command reads Memory ids and durability tiers through the admin operations
API (primary-key pages, never through recall) and writes IDs and aggregate tier counts to
`~/.flair/memory-id-checkpoint.json` (mode `0600`); it reads no Memory content.
`--checkpoint <path>` picks another file.

The verify command re-reads the same operations origin and compares:

- **verified** (exit 0) — checkpointed ids present and no tier-count drop; new ids are fine;
- **integrity failure** (exit 2) — a checkpointed id is gone, or a durability tier count
  dropped; the report names the count of missing ids and up to ten ids;
- **unknown** (exit 3) — the comparison could not be completed: for example, an unreadable
  checkpoint, a different operations origin, a failed read, or a count change.

An absent checkpoint exits 1 without a verification outcome.

`flair deploy` also takes `--memory-checkpoint <path>`: after the deploy it runs the same
verify and adds a `Memory id/tier check:` line to the report; an integrity failure does not
fail the deploy. Without the flag it says `not checked`.

### Memory ids: comparing nodes

`flair memory checkpoint` writes one instance's observed Memory ids and per-tier counts to a file; `flair memory verify` compares a later read of those ids and counts with that file. To see whether two or more
physical nodes have the same observed Memory ids, name each node's operations API origin explicitly:

```bash
flair memory compare-nodes \
  --node <node-a-ops-origin> --node <node-b-ops-origin> \
  --fabric-user admin --fabric-password-file ~/.tps/secrets/flair-fabric-hdb
```

Each `--node` is the address that node's operations API is read at (the address `flair memory
checkpoint` reaches through `--ops-target`). Physical peers are never inferred from Flair's
federation peers: a node is compared only when `--node` names it. Each node is read with the same
paged operations-API read the checkpoint uses, plus stored timestamps. Count checks cannot detect
equal-count concurrent updates or replacements; an id absent on every named node is invisible
without a reference set. Timestamps use parseable `updatedAt`, else `createdAt`, which can be
caller-supplied. Node clocks can differ; timestamp comparisons do not establish actual write order.
A missing id uses the maximum timestamp among usable peers holding it. Per node the report gives:

- **in-sync** — observed ids equal the union of the other usable readings;
- **lagging** — missing ids only, each timestamp greater than this node's maximum timestamp;
- **divergent** — an extra id, or a missing id timestamp at or below this node's maximum;
- **unknown** — failed read, unusable timestamp, no usable peer, or no local timestamp for missing ids.

The overall result is healthy only when every node is in-sync. A lagging node is reported as such
and is never healthy; any unknown makes the overall result unknown. The report lists the missing
and extra ids against other usable readings (a count, then the ids up to ten). Failed reads report
counts, ids and timestamps as `UNAVAILABLE`; differences without a usable peer are `UNAVAILABLE`.
`--json` prints the same result as JSON.

Exit codes: `0` healthy, `2` divergent, `3` unknown, `4` lagging. Fewer than two `--node` values, a
repeated node, or an invalid HTTP(S) URL exits `1`. Paths, queries and fragments are removed from
node URLs before comparison.

---

## See also

- [deployment.md](deployment.md) — the standalone local shape
- [upgrade.md](upgrade.md#upgrading-a-fabric-deployed-instance) — Fabric upgrades, fleet verify
- [federation.md](federation.md) — pairing, sync driver, conflict resolution
- [spoke-bringup.md](spoke-bringup.md) · [auth.md](auth.md) · [secrets-and-keys.md](secrets-and-keys.md)
