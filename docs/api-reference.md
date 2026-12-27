# API & schema reference

Consolidated catalog of Flair's HTTP surface, per-resource auth, and GraphQL
table schemas. Narrative lives in the topic docs; this page is the map so an
adopter does not have to read `resources/` or `schemas/` to see what is
callable.

- **Auth model:** [docs/auth.md](auth.md), [SECURITY.md](../SECURITY.md)
- **Access invariant:** [DESIGN.md](https://github.com/tpsdev-ai/flair/blob/main/DESIGN.md) — open within the org, closed
  at the federation edge
- **Federation pairing and sync:** [docs/federation.md](federation.md)
- **Source of truth for tables:** [`schemas/*.graphql`](../schemas/)
- **Source of truth for policy:** [`resources/record-types.ts`](../resources/record-types.ts)

The [docs-freshness gate](../scripts/docs-freshness-check.mjs) (`api-reference-schema-coverage`)
fails when a GraphQL `@table` type is missing from this file, so a new table
cannot land undocumented.

Default REST port is `19926` (`DEFAULT_PORT` in `src/cli.ts`). Override with
`flair init --port <port>`; CLI commands also read `FLAIR_URL`. Sign remote requests as
`agentId:timestamp:nonce:METHOD:/path?query` and send
`Authorization: TPS-Ed25519 <agentId>:<ts>:<nonce>:<sig>`. Protocol detail is
in [SECURITY.md](../SECURITY.md).

## How Harper maps resources to URLs

Flair is a Harper application. Two things become HTTP paths:

1. **`@table @export` in GraphQL** — Harper generates REST CRUD at
   `/<TypeName>` and `/<TypeName>/<id>` (GET collection / GET by id / POST /
   PUT / PATCH / DELETE). Flair resource classes override those verbs to add
   identity gates, read-scope, and write policy. A collection `POST
   /<TypeName>/` from a non-admin HTTP caller is served only by a resource
   class that defines `post()`; on a table without one it is refused. The
   resource's `allowCreate()` check runs first and can refuse it; otherwise the
   collection `POST` guard answers 403 for a verified agent, 401 without a valid
   credential, and refuses a caller it cannot resolve.

   The text after `/<TypeName>/` is the row id, dots included:
   `/Soul/<agentId>:style.json` names the row `<agentId>:style.json`, not the row
   `<agentId>:style` as JSON. Ask for a format with the `Accept` header, and for
   one column of a row with `?select(<column>)` where the table supports it:
   `/Credential` and `/Presence` ignore it, and for a non-admin agent `/Memory`
   and `/MemoryUsage` ignore it too, while `/Message` answers 404. `Memory` is
   the exception to the rule about dots:
   `/Memory/<id>.<column>` addresses the row `<id>` on every method, and a write
   to it is refused.

   A `POST`, `PUT` or `PATCH` with a value of another type than the
   [schema](#schema) declares for the field is refused with 400 before the write
   is processed, and stores nothing. The answer names the first such field, not
   its value:
   `{"code": "ValidationError", "title": "tags must be a list of strings",
   "detail": [{"path": "tags", "code": "type", "message": "tags must be a list of
   strings"}], ...}`.

   - **Where:** `/Memory`, `/Soul`, `/Relationship`, `/OrgEvent`,
     `/WorkspaceState`, `/Presence`, `/Integration`, `/Credential`, `/Asset`,
     `/MemoryGrant`, `/MemoryCandidate`, `/MemoryUsage`, `/Message`, and
     `PATCH /Agent`. `POST` and `PUT /Agent`, and the tables without an owner
     field, such as `/Instance`, `/Peer` or `/IdpConfig`, keep Harper's check when
     the write commits. `/FeedMemories` has its own answer, described below.
   - **Who:** agents and administrators. Without valid credentials the answer
     stays 401 or 403.
   - **Body:** the check sees the body as Harper has decoded it. One that is neither
     a plain object nor a list of plain objects, such as a string, bytes, `null` or a
     CBOR `Map`, also as an element of a list, is refused with 400
     `body_must_be_object`, by `POST` and `PUT /Agent` too. The exception is an empty
     heartbeat: a `POST /Presence` without a body, or with one decoded as `undefined`,
     `null`, empty text or no bytes. Some endpoints, such as `POST /Memory`, refuse a
     list as well. `/Agent` takes one only in a collection `PUT`, such as
     `PUT /Agent/`; if an element is `null` or a primitive value, such as a string or
     a number, Harper refuses the whole list with a 400 of its own, and nothing is
     stored. Harper reads a body of a type that it does not know, such as `text/csv`,
     as an object with `contentType` and `data`; that is not refused here.
   - **What comes first:** an agent that addresses another agent's row, or sends a
     `PUT` to a collection, gets the refusal for that, also with a wrong type. If
     there are other reasons to refuse the write, the answer may name any of them.
     The handlers of `PUT` and `PATCH /Agent/<id>` look at the shape of the body first.
   - **Which fields:** the declared ones, also one that the server sets itself,
     such as `updatedAt`. In a list, one such record refuses the whole request.
     An object, also Harper's `{"__op__": "add", "value": 1}`, fits only a field
     of the type `Any`. A `BigInt` field also takes a whole number as text.
   - **Not checked here:** `null`, also as an element of a list-typed field such as
     `tags`, a field that the table does not declare, the primary key, `Asset.data`
     and `Memory.meta`.
   - **Form bodies:** on Harper 5.4.x, a `multipart/form-data` body to these
     tables, except `/Agent`, is refused with 400 `write_body_unreadable`. Send
     JSON.
2. **`export class Foo extends Resource`** in `resources/` — Harper mounts the
   class name as `/Foo`. Custom verbs are whatever the class implements
   (`post()` for actions, `get()` for reads).

In-process callers use `server.resources.get("Memory")` (no leading slash).
See [docs/embedding-in-a-harper-app.md](embedding-in-a-harper-app.md).

`@table` types **without** `@export` have no REST surface. They are listed in
the schema section so the catalog is complete.

## Auth classes

| Class | Credential | Typical grant |
|-------|------------|---------------|
| **Public** | none | Discovery, health, OAuth well-known. `GET /Presence` is public only when the instance opts in to a public roster (`PRESENCE_PUBLIC_ROSTER=true`) — by default it needs a verified reader. See [Presence for API consumers](#presence-for-api-consumers). |
| **Ed25519 agent** | `TPS-Ed25519` header | Default agent path. Writes as self only. Reads follow the resource's read-scope (below). |
| **Admin Basic** | Harper `HDB_ADMIN_PASSWORD` / `FLAIR_ADMIN_PASSWORD` | Whole-instance operator. Bypasses agent scoping, including `private` memory. Used by the web admin and `n8n-nodes-flair`. |
| **Operator / internal** | Admin Basic, or a deliberate `internalContext()` call inside the process | Soul mutations, `OrgSkillAssignment` writes and `AgentSeed`. Agent Ed25519 keys — including admin-agent keys — cannot author Soul. |
| **Federation body-sig** | Ed25519 over the request body + timestamp/nonce; pairing uses a one-time token | `/FederationPair`, `/FederationSync`. Harper role gate is open; the handler is the auth boundary. |
| **OAuth bearer** | Access token from `@harperfast/oauth` | Native `/mcp` authentication. Off by default. |

Anonymous HTTP is denied on every agent-facing table (and on `GET /Presence`, which needs a verified reader unless the instance enables the public-roster opt-in). By-id refusal
status is resource-specific: Memory returns **404** for missing or unreadable rows, while Credential
refuses a non-admin's by-id read of another principal's credential.

**PATCH updates existing rows.** On every table, a PATCH from a caller that is
not an administrator or a trusted internal call does not create or modify its
target row when that row does not exist. The table's guard answers **404**; a resource or
authorization check that refuses the request first answers with its own status
(MemoryHostSource and MemoryUsage refuse such a PATCH with 403). Where a
resource permits creation, create the row with POST or PUT, under the
resource's own create rules; PATCH then updates it. For a memory, the **404**
holds for an administrator and a trusted internal call too, unless the body
names the `agentId`.

**Subscriptions.** An exported table can also be subscribed to on its route:
SSE (`Accept: text/event-stream`) or WebSocket on `/<Table>/` or
`/<Table>/<id>`. Table subscriptions are served to administrators (Admin Basic
or an admin agent) and trusted internal callers only. A verified non-admin
agent is refused with **403** (WebSocket close code 3003), and a caller without
a valid credential with **401** (close code 3000). Verified agents receive
changes to the memories they can read through `/FeedMemories`, and soul changes
through `/FeedSouls`; neither is a table. Harper's native MCP
`resources/subscribe`, available only when an operator configures Harper's MCP
component, refuses every table subscription, administrators included: flair
does not yet verify the Harper user of an MCP session as a flair caller. For
the same reason, that component's application tools (`get_`, `search_`,
`create_`, `update_`, `delete_`) are resolved, wherever flair resolves a
caller, as a caller without a valid credential, administrators included.

Flair's local installs run Harper with MQTT off. For a component deployment,
`flair deploy` and `flair upgrade --target` by default set MQTT off in the
target's configuration, request the shared worker threads' restart that
applies it for an isolated application, and read the saved configuration back
after the deploy's restart (`--keep-mqtt-config` skips all of it;
`--no-restart` and `--no-verify` skip the restart request and the read-back);
they do not probe the listeners
([deploying-on-fabric.md](deploying-on-fabric.md#mqtt-configuration)). When an
operator turns MQTT on, an exported table's path is also an MQTT topic (`<Table>/#`,
`<Table>/<id>`) — except a path that a resource other than the table serves
(`AgentReadPosition`, `OAuthToken`), which follows that resource's own rules.
On a table topic, these MQTT actions are served to administrators and trusted
internal callers only: SUBSCRIBE; PUBLISH; a retained PUBLISH (which writes
the row, or with an empty payload deletes it); and a session's last-will when
Harper publishes it. UNSUBSCRIBE is not guarded: it only ends a subscription
the session already holds. CONNECT is Harper's own authentication.

Over MQTT 5, a refused SUBSCRIBE gets SUBACK reason code `0x87` (not
authorized) for a verified non-admin agent and for a caller without a login
whose session Harper admits (Harper may instead refuse that
caller at CONNECT). A refused PUBLISH is answered only when it asks for an
acknowledgment: at QoS 1 (PUBACK) or QoS 2 (PUBREC) it gets the same codes, and
a verified non-admin agent's also carries the refusal as a reason string unless
the client turned problem information off or the string would exceed its
maximum packet size. A refused QoS 0 PUBLISH gets no answer. Over MQTT 3.1.1, a
refused SUBSCRIBE gets SUBACK `0x80`, and a PUBACK carries no reason code, so a
PUBACK alone cannot tell a refused PUBLISH from an accepted one. A refused
publish reaches no subscriber, and a refused retained publish leaves the row as
it was.

A session's last-will message is decided when Harper publishes it: when the
session drops without DISCONNECT, as that session's own publish; and when
Harper replays the eligible wills it still holds as its first worker starts,
as a caller without a valid credential, so a replayed will on a table topic is
refused, an administrator's included. Harper drops an expired scoped-token
will before this check, on replay and when a session drops. Over MQTT on
WebSocket the credential is
the one on the WebSocket upgrade request, as for SSE and WebSocket. An MQTT
connection on Harper's TCP or TLS listener carries no HTTP request, so flair
resolves the caller of each of its actions as one without a valid credential,
whatever it sent in CONNECT.

Every Ed25519-signed request and federation body carries a nonce, recorded
once per instance in the `ReplayNonce` table before the request takes effect.
A nonce already recorded, or being recorded by a concurrent request, is refused
as a replay (`401`, `nonce_replay_detected` at the auth gate). When the replay
store is unavailable or the write fails, the request is refused with
`503 replay_store_unavailable`, and the server log names the cause.

### Read-scope vocabulary

From `RECORD_TYPES` in `resources/record-types.ts`:

| Scope | Meaning | Tables |
|-------|---------|--------|
| **open-within-org** | Base scope: own rows at any visibility plus other agents' non-private rows; non-admin Memory by-id and collection reads of retained closed skills additionally require readable current authority. | Memory |
| **owner-only** | Only the owning agent (plus admin / internal) | Relationship, WorkspaceState, Asset, MemoryCandidate |
| **none** | Any verified agent reads every row; no visibility field | Soul, OrgEvent, OrgSkillAssignment |

The following resources implement their read scopes outside `RECORD_TYPES`.

| Scope | Meaning | Table | Enforced in |
|-------|---------|-------|-------------|
| **party** | Sender or recipient only | Message | `resources/Message.ts` |
| **own-ledger** | Non-admin reads: only the contributing agent's rows, about memories it can read. Admin / internal reads: unfiltered | MemoryUsage | `resources/MemoryUsage.ts` |
| **owner-or-grantee** | Either party on the grant | MemoryGrant | `resources/MemoryGrant.ts` |
| **owner-only** | Non-admin reads match `principalId` to the caller; administrator/internal reads are unfiltered | Credential | `resources/Credential.ts` |

Writes stamp `agentId` (or `authorId` / `from`) from the authenticated
principal. A body that names a different owner is rejected or overwritten
per the table's attribution mode — never trusted.

Federation sync currently pushes **Memory** (non-`private`), **Soul**,
**Agent**, and **Relationship**. **Presence** send and receive are opt-in via
`FLAIR_FEDERATION_PRESENCE_SEND` and `FLAIR_FEDERATION_PRESENCE_RECEIVE`.
`Message` has a classifier policy for a later cross-host slice; it is not in
today's spoke push list.

---

## Endpoints

Paths are the Harper class / table name. Collection GET is `GET /Name`; by-id
is `GET /Name/<id>` unless noted.

### Public and health

| Method | Path | Auth | Notes |
|--------|------|------|-------|
| GET | `/Health`, `/health` | Public | Liveness. `searchReady` is always present; HTTP 503 / `ok: false` when search cannot be served. `capabilities` lists what this build does, whatever its settings: `memory-reembed-patch` (the re-embedding `PATCH`) and `memory-patch-content-safety` (a memory `PATCH` that names `content` or `summary` runs the content check). `embedding: { backend, gpuLayers, source }` states the embed device (flair#1437, flair#2031). A CPU request (`FLAIR_EMBED_GPU_LAYERS=0`, or the `0` default on a host without a usable Metal backend) reports `backend: cpu` / `gpuLayers: 0` without a readback. For a GPU offload request, `backend` is read from the native binding the embedding engine opened during warmup: `metal` when that binding says Metal (`gpuLayers` is then the requested layer count; `99` = all layers), `cpu` with `gpuLayers: 0` only when that binding says no GPU, and `unconfirmed` with `gpuLayers: null` when the binding exposes no readback. During warmup, the preview has `backend: unconfirmed`, `gpuLayers: null`, and `pending: true` (warmup in progress); `pending` is absent after warmup. Doctor treats that pending preview as advisory and asks for a recheck after warmup. A second addon is not opened for this check. `fallback` is present only for the engine-reported CPU case. An empty boot log is not treated as CPU. |
| GET | `/HealthDetail` | Ed25519 | Rich stats (counts, agents, migration). `bm25.summary` is this worker's lexical index: `building N/M docs`, `ready · N docs`, or `disabled — reason`. |
| GET | `/AgentCard/<agentId>` | Public | A2A agent-card; field-allowlisted. |
| GET | `/a2a`, `/A2AAdapter` | Public | A2A discovery. |
| POST | `/a2a`, `/A2AAdapter` | Ed25519 | JSON-RPC actions (writes OrgEvents, streams an agent's OrgEvents, reads tasks). GET-only is public; POST is not. Methods: [A2A JSON-RPC](#a2a-json-rpc-post-a2a). |

#### A2A JSON-RPC (`POST /a2a`)

`POST /a2a` takes a JSON-RPC 2.0 request and requires a `TPS-Ed25519`
signature or admin Basic auth. A request with neither is answered with error
`-32001` `Unauthorized`.

**Caller match (`message/send` and `message/stream` only).** For these two
methods `params.agentId` must be the caller's own agent id when the caller is
not an admin; any other id is answered with error `-32001` `Forbidden`, whose
`data.detail` names the method (`caller <a> cannot send as <b>`, `caller <a>
cannot stream as <b>`). An admin caller may name another agent. `tasks/list`
does not apply this rule: its `params.agentId` is only an assignee filter.

| Method | What it does |
|--------|--------------|
| `message/send` | Writes an `a2a.message` OrgEvent authored by `params.agentId`, targeted at `params.toAgentId`, or at `params.agentId` when that is omitted. |
| `message/stream` | Answers with a `text/event-stream` of OrgEvents for `params.agentId`: the events targeted at that agent or carrying no targets, not expired, created after the stream's opening position, in catch-up position order. The opening position follows every event created in or before the millisecond the stream opened (whatever its id); the stream's opening comment and first read wait until that millisecond has passed. The events are read in process through `OrgEventCatchup` with the requesting caller's own identity. The stream keeps its own cursor, passed to each catch-up read: it never moves the agent's durable catch-up watermark (which a default `GET /OrgEventCatchup/<agentId>` starts from), and the watermark does not decide what the stream delivers. A missing `params.agentId` is error `-32602`. Each event arrives as an `org.event` frame whose `data` is a JSON-RPC result `{ type: "event", event }`. A `task.status` frame follows when the status helper finds a status for the event: from its `detail`, its `status` or `kind`, or words in its `summary` (the helper may infer `failed` from `error` in the summary). The stream ends when the client disconnects, after 5 minutes, at an event for the task named in `params.taskId` whose status is terminal (`completed`, `failed`, `canceled`; later events in that read are not sent), or with one `error` frame (a JSON-RPC error) when a read is refused or fails while the stream is open. A read that settles after the stream has ended sends nothing. A POST whose body is a JSON-RPC request reaches this handler with or without `Accept: text/event-stream`. |
| `tasks/get` | One task by `params.taskId`, with its OrgEvent history. |
| `tasks/list` | The instance's Beads task board on the Flair host, from one source: the `.yaml`/`.yml` files in `~/ops/.beads/issues/` when at least one exists, otherwise `~/ops/.beads/issues.jsonl`. The two sources are not combined. An authenticated caller can request the unfiltered board; the board is shared within one instance and not scoped per caller. Optional filters: `params.agentId` matches the issue's assignee (case-insensitive) and `params.status` the mapped A2A status (`working`, `completed`, `input-required`, `canceled`). Tasks are ordered newest `updatedAt` first. An anonymous request is refused (`-32001`). |

### Identity — Agent, Presence, Soul

| Method | Path | Auth | Read / write |
|--------|------|------|--------------|
| GET | `/Agent`, `/Agent/<id>` | Ed25519 | Any verified agent may read principals (discovery). |
| POST | `/Agent` | Admin Basic / Ed25519 admin | Create principal. Also `POST /AgentSeed` (operator/internal only — not an admin-agent key). |
| PUT | `/Agent/<id>` | Ed25519 admin / Admin Basic | An administrator operation. An administrator (an Ed25519 agent whose record has `role: "admin"` or whose id `FLAIR_ADMIN_AGENTS` names, or Admin Basic) may PUT any existing record. For a request that reaches `Agent.put()`, the shape of the body is checked first (400 `body_must_be_object`), then the target id: an id outside the agent-id rule is refused 400 before the handler's authorization and existence checks. Authentication, routing and Harper's resource admission (for a missing target, `allowCreate()`, administrators only) can refuse earlier. For a plain object and a valid id, a PUT from any other verified agent is refused 403: `agent_put_admin_only` when the record exists, Harper's create check (`allowCreate()`, administrators only) when it does not; such an agent updates its own record with PATCH. An unauthenticated request is refused. The PUT is a full replacement of an existing record. The server sets these fields whatever the body says: the id is the URL's; `createdAt`, `publicKey`, `originatorInstanceId` and the receiver federation fields (`_originatorInstanceId`, `_syncedFrom`, `_syncedAt`) are kept from the stored record; `updatedAt` is set by the handler; `role` and `admin` are reconciled (an admin role or `admin: true` sets both, otherwise `admin` is false). Every other field comes from the body, so an ordinary field the body omits (`status` and `role` included) is not kept, and an absent `status` reads as active. An administrator's PUT to a valid id with no record is refused 404 `agent_put_requires_existing`, unless the body is refused first: for its shape, for an `id` that disagrees with the URL's, or for an invalid `kind`. The write is decided under the record's per-id lock: `503 agent_busy`, `503 agent_lock_unavailable`, `503 write_outcome_unknown`, `409 stored_row_changed`, `500 stored_row_lookup_failed` and `500 agent_write_not_applied` can answer it. An agent whose administrator status comes from its own record, and that PUTs that record, must still be an active administrator on the record read under the lock, or it is refused 403 `agent_put_admin_only`; the authority over another record is not decided again. A `PUT /Agent/` with a list stores each element on its own: a refused element answers the request with its refusal and the others can be stored. An element whose id has no record, or is outside the agent-id rule, is not stored, and the request can still answer 200. |
| PATCH | `/Agent/<id>` | Ed25519 / Admin Basic | Merges the body into the stored record. A verified agent that is not an administrator may PATCH only its own record, may not write `status`, and may not change the record's admin status (403); the admin-status decision compares the `role` of the row it reads with the role that row would have once the body is merged and reconciled. An administrator may PATCH any record. In an administrator's ordinary PATCH that names `role` or `admin`, `role` decides and the stored `admin` follows; `admin: true` alone sets `role: "admin"`. `admin: false` alone while the stored `role` is `"admin"`, or an `admin` that contradicts the `role` beside it, answers `400 agent_role_mismatch` and stores nothing. The ids in `FLAIR_ADMIN_AGENTS` do not depend on `role`. An unauthenticated request is refused. The row is read and the write is decided and committed under the id's write lock. An agent's PATCH of its own record that waited while an administrator promoted, demoted or deactivated it is decided on the changed row. Of two changes of the same field made under this lock, the one that takes the lock last stands. The route can also answer `503 agent_busy` (the lock stayed held, an administrator waits for it, or the hold limit expired; nothing written), `503 agent_lock_unavailable` (the store has no per-id lock), `503 write_outcome_unknown` (the outcome of this write, or of an earlier write of this id, is not known; the id stays fenced until `flair principal recheck <id>` reads a stored record or the server restarts), `409 stored_row_changed` (another write changed the row before this one committed, or the stored row is newer than this write; what is stored stands), `500 stored_row_lookup_failed` (the row could not be read; nothing written) or `500 agent_write_not_applied` (the row is unchanged). A PATCH needs an id in the URL: `PATCH /Agent/` answers `400 agent_patch_requires_id`. |
| DELETE | `/Agent/<id>` | Admin Basic / Ed25519 admin | Deprovision: removes the one agent record the URL names. Any other verified agent is refused 403, and an unauthenticated request is refused. The DELETE runs under the record's per-id write lock and answers `200 true` only when no record with that id is stored afterwards; an id that had no record is answered the same way. A record whose id is outside today's agent-id rule can be removed too. A DELETE that reaches the handler without naming a single agent (`/Agent/`, a query such as `/Agent?runtime=<value>`, or a prefix such as `/Agent/<text>/`) is refused `400 agent_delete_requires_id` and removes nothing; Harper refuses bare `DELETE /Agent` with 400 before the handler runs. The route can also answer `503 agent_busy` (the lock stayed held, or the hold limit expired; nothing removed), `503 agent_lock_unavailable` (the store has no per-id lock), `503 write_outcome_unknown` (the outcome of this DELETE is not known; repeat it: an administrator's DELETE is still admitted and answers for what is stored then. The id stays fenced until `flair principal recheck <id>` reads a stored record or the server restarts), `409 stored_row_changed` (another write changed or stored the record meanwhile; what is stored stands), `500 stored_row_lookup_failed` (the record could not be read; nothing removed), `500 agent_write_not_applied` (the record is still stored, unchanged) or `403 agent_delete_admin_only` (an administrator that lost its rights while the DELETE of its own record waited; if that record is gone by then, the answer is `200 true`). |
| POST | `/AgentKeyRegister` | Basic admin / Ed25519 agent with the admin annotation | Register an agent key. Under the record's per-id write lock, which PUT, PATCH, DELETE and the administrator commands on `/Agent` records take too, reads a fresh local, non-deactivated row with `publicKey: "pending"` and, at the confirmation read, requires the committed row to equal the fresh-read snapshot and still be `pending` before commit. The lock serializes the writes that take it within one Harper process; raw operations-API writes and other processes do not take it. The post-commit read-back, made while the lock is held, detects surviving differences in compared fields or identity and reports the registered key only when the committed row still has the registered key's identity and the staged `publicKey` and `updatedAt`, and the `AgentKeyRegistration` row this attempt wrote under its `registrationId` is present; otherwise, and when the commit itself failed, it refuses 503 `registration_unavailable` with outcome `unconfirmed` and refuses a further registration of that id 503 `write_outcome_unknown` until `flair principal recheck <id>` reads a stored record or the server restarts. A change restored before the confirmation read is not observed; a commit-time pending check is a follow-up. Unsupported schemes that reach the handler receive 401 before Flair's `resolveAgentAuth`, body validation and table reads. Harper handles some Authorization values upstream: a Bearer refresh token receives Harper's 404 before any resource runs. Refuses 409 `agent_key_not_pending` (a non-`pending` row points to key rotation), 403 `agent_not_local` / `agent_inactive`, 404 `agent_not_found`, 400 `registration_request_invalid`, 409 `registration_conflict` (the lock stayed held, the registration held it for too long, or the record changed; nothing was registered), 503 `registration_unavailable`, 503 `write_outcome_unknown` (the outcome of an earlier write of this id is not known; nothing was registered). Writes an `AgentKeyRegistration` audit row and an `agent_key_registered` OrgEvent. The audit `keyFingerprint` and the event `detail` carry the key fingerprint, not the key; the audit `agentId` and the event `refId` carry the target agent's id, which the event `summary` names in text. |
| GET | `/Presence` | Verified reader | Roster. Requires a valid `TPS-Ed25519` agent signature or the admin credential; an anonymous request gets 401. An instance may opt in to a public roster with `PRESENCE_PUBLIC_ROSTER=true`, in which case an unverified reader gets the allowlisted roster with `currentTask`, `flairVersion`, and `harperVersion` as null. Thresholds: [Presence for API consumers](#presence-for-api-consumers). |
| POST | `/Presence` | Ed25519 | Heartbeat. Agent writes only its own row (403 cross-agent). Stamps `flairVersion` / `harperVersion` on the row. |
| PUT / DELETE | `/Presence/<id>` | Ed25519 | Own row only. Collection PUT is not a public bypass. |
| GET | `/Soul`, `/Soul/<id>` | Ed25519 | Any verified agent; unscoped (identity/discovery). |
| POST / PUT / PATCH / DELETE | `/Soul` | **Operator / internal** | Not Ed25519. Learned Memory text cannot be copied in as Soul. A `PUT` that creates the row keeps a `createdAt` that is a UTC ISO time, as `flair restore` sends it; without one, and on `POST`, the server sets it. A stored row keeps its own. See [docs/auth.md](auth.md#soul-authorship). |
| GET (SSE / WebSocket) | `/FeedSouls` | Ed25519 | Soul subscription. |

`Credential` (extra credentials for a principal) requires authenticated HTTP
access: non-admin by-id reads and writes are limited to the caller's
`principalId`, while administrators and trusted internal callers may access
other principals' credentials. Through this resource only an administrator or the server creates a
`kind: "idp"` credential, changes its kind or identity fields, or reactivates
it, and its owner may relabel, revoke or delete it (see
[Who writes a mapping](access-control.md#who-writes-a-mapping)). `Credential`
and `Integration` (legacy 0.x platform rows; verified, prefer Credential) sit on
the same identity plane. `AgentKeyRegistration`
(agent-key-registration.graphql) is the admin-read-only audit log of committed
registrations; its key field is the fingerprint, not the key.

### Memory, search, bootstrap

A `PUT` of a stored memory that names no `visibility` keeps the stored one.

| Method | Path | Auth | Read / write |
|--------|------|------|--------------|
| GET | `/Memory`, `/Memory/<id>` | Ed25519 | Open-within-org base scope, with the additional current-authority check for non-admin reads of retained closed skills; denied by-id reads return 404 and denied collection rows are omitted. |
| POST / PUT / PATCH | `/Memory` | Ed25519 | Own `agentId` only. Auto-embed on write. A `PATCH` that names `content` or `summary` runs the content check of a `PUT` on both fields as it leaves them stored; with `FLAIR_CONTENT_SAFETY=strict` it can answer 400 `content_safety_violation`, also because of a stored text or summary that it does not name. A `PATCH` that names neither is not checked, and `_safetyFlags` stays as it is. The result of the content check is set by the server only. A `PATCH` counts `usedMemoryIds` as a `PUT` does. A `PATCH` that changes the memory stamps `updatedAt` on the server; an `updatedAt` in its body is not stored. Visibility defaults from durability (`permanent`/`persistent` → `shared`, `standard`/`ephemeral` → `private`). Identified client older than 0.18.0 → **426** `stale_flair_client` (missing version is served). When the stored row changes before an ordinary `PUT` or `PATCH /Memory/<id>` commits, the request runs again on the row as it is now, at most three runs in all. A further run applies the request to the changed row, as if it had arrived later: one that sends `visibility: "shared"` shares a memory that was made private meanwhile. It returns 409 `stored_row_changed` and stores nothing when the row was deleted, belongs to another agent, or has another `instanceToken` or none, when the request sends `content` and the stored `content` changed (another text field, such as `summary`, is not compared), when another write took the id of a memory it creates, and when the row changed in every run. The same 409 is returned when a read after the commit does not show the values it checks: the write can be stored then, so read the memory before you send the request again. An ordinary `POST` is not run again: when another write takes its id before it commits, it returns 409 with `error` or `code` `stored_row_changed` and stores nothing; the same `POST` sent again is refused with 409 while the id is taken. A `POST` with `usedMemoryIds` or `derivedFrom`, or that supersedes a memory without a write grant, is also read back after its commit; a 409 from that read can leave it stored. The answer does not say which 409 it is, so look for the memory before you send a `POST` again: without an id it can be stored twice. Each of these requests takes one JSON object; a list, a string, a number, a boolean or `null` is refused, with 400 `body_must_be_object` when no other check refuses the request first. An administrator's list to `PUT /Memory/`, with the trailing slash, is accepted, but can be stored only in part, with a 409 ([#3570](https://github.com/tpsdev-ai/flair/issues/3570)); send one `PUT /Memory/<id>` for each memory instead. A skill write (`PUT`, `POST`, `DELETE` or `POST /FeedMemories`) runs again in the same way when the version it closes changed before the commit and is still the live version of the skill, at most three runs, also when the `content` of that version changed. Writes that replace a skill row in place — the reserved `skill:using-flair` row, and a `PUT` that re-embeds an unchanged skill (`embedding: null`, `embeddingModel: null`) — follow the in-place rule instead: a request that sends `content` gets 409 `stored_row_changed` when the stored `content` changed, and a `POST` to `skill:using-flair` gets 409 on any field change without another run when neither the request nor the stored row names `derivedFrom`. A skill write returns 409 `stored_row_changed` and stores nothing when that version was deleted, belongs to another agent, has another `instanceToken` or none, or has lost its `skill` tag, when it changed in every run, and when another write took the id of the new version; a `POST` can then answer with `code` instead of `error`, and one that creates a skill can answer 409 `skill_target_changed`. When another write closed that version, nothing is stored either, and the answer is 409 `skill_head_missing`. When that write also stored the next version, it is 409 `skill_target_stale` for an update by the version's id, `skill_predecessor_stale` for one that names it with `supersedes`, and `stored_row_changed` for a `DELETE`. When a version named with `supersedes` was deleted between two runs, the answer is 409 `skill_predecessor_missing` if the request names the `skill` tag, else 409 `stored_row_changed`. When that version went to another agent between two runs, a `POST` and `POST /FeedMemories` answer 403 to an agent without a write grant from the new owner, and 409 `stored_row_changed` to any other caller. A `DELETE` by the id of an older version answers 409 `skill_head_missing` when the live version was deleted between two runs, and the same 403 or 409 when it went to another agent. A further run of `POST /Memory/<id>` checks the promotion fields first: it answers 403 when it sends a value that the stored row no longer has, also when that row is gone. |
| PATCH | `/Memory/<id>`, body `{"embedding": null, "embeddingModel": null}` | Ed25519 | Owner or admin. Re-embeds the stored row, writing `embedding`, `embeddingModel` and `updatedAt`, and answers `{ id, updatedAt }` (what `flair reembed` sends; it reads `embeddingModel` from the stored row afterwards). It does not follow the runs of the row above: when the stored text changed while the vector was computed, it computes the vector again, at most three attempts in all, and then answers 409 `reembed_row_changed`; a change that its check before the commit finds is answered at once with 409 `stored_row_changed`. |
| DELETE | `/Memory/<id>` | Ed25519 | Owner or admin. `permanent` owner-delete is allowed. For ordinary physical removal, see [Memory delete ordering](#memory-delete-ordering). |
| POST | `/SemanticSearch` | Ed25519 | Hybrid semantic + lexical. Same read-scope as Memory. Default scoring is `raw`. Results carry `provenance` (like the by-id and list reads); `includeTrust` and `abstain` stay opt-in. |
| POST | `/BootstrapMemories` | Ed25519 | Cold-start context (soul + predicted memories + optional org events). `ownMemoryFilter` limits which of the agent's own memories it uses, see below. |
| POST | `/RecordUsage` | Ed25519 | Cross-agent usage signal (`Memory.usageCount`). No ownership requirement; counts only memories in the caller's read scope (`resolveReadScope`: own at any visibility, others' non-private), admin callers included even though admin Memory reads are unfiltered; an out-of-scope id is handled like a missing one. No existence oracle in the response. Prefer this over writing `/MemoryUsage` directly. |
| GET | `/MemoryUsage` | Ed25519 | Non-admin reads: own ledger rows only, about memories the caller can currently read; any other row reads as not found. Admin and internal reads are unchanged. PUT/DELETE are admin/internal — agents must not delete their row to re-count. |
| GET / write | `/MemoryGrant` | Ed25519 | Non-admin reads: owner or grantee. Write/delete: owner only (you share your own memories). A `write` grant lets the grantee write a successor of the owner's memory or skill (`supersedes`). A write grant does not include changing a record's visibility; visibility is set by the owner or an admin. For that grant-authorized write, a new successor that names no visibility carries the predecessor's, and a write naming a different one is refused with 403 `grant_cannot_change_visibility` unless an earlier validation refuses it first (an ordinary, non-skill ephemeral write naming `shared` gets 400 `invalid_visibility_for_durability`; an ephemeral skill write gets 400 `skill_durability`, and a `session` skill write gets 400 `invalid_durability` on Memory POST/PUT (durability validation runs first) and 400 `skill_durability` on FeedMemories). A `PUT` of a stored memory that names no visibility is treated as naming the stored one. One exception: in a `PUT` of an ordinary memory that leaves its `supersedes` and its visibility as stored, the two visibilities may differ while the superseded memory has a `validTo`, and that memory is not written. After staging the close, the writer re-reads the predecessor's committed row; a visibility that no longer reads the same refuses the write with 409 `predecessor_visibility_changed`. When an ordinary predecessor changes after that final re-read and before the commit, an ordinary `PUT` runs again on the changed row (at most three runs in all, and only while the predecessor is the same memory with an `instanceToken`; otherwise it returns 409 `stored_row_changed` and stores nothing), and a `POST` returns 409 with `error` or `code` `stored_row_changed` and stores nothing; for a skill, the write runs again by the rules in the `/Memory` row. An ordinary successor and its close share the write's transaction. An ordinary close refusal aborts the whole write: a storage Response returns the fixed 500 `write_response_withheld`; grant revocation returns 409 `granted_close_revoked`; a predecessor change that this re-read finds and that keeps visibility the same returns 409 `stored_row_changed`, without another run. No refusal writes anything. An ordinary successor is the grantee's own row, so the grantee may later change its visibility as its owner; a skill successor keeps its lineage owner. |
| GET / write | `/Asset` | Ed25519 | Owner-only blobs linked by `memoryId`. No MCP and no federation in this slice. |
| GET / write | `/MemoryCandidate` | Ed25519 | Owner-only REM drafts. Automatic promotion requires a `scopeTag` that begins with `adk:`, continuity tags included. A `POST` with an id is a `400` `candidate_id_not_accepted`, because the server chooses it; one with a decision is a `400` `candidate_already_decided`. A `PUT` or `PATCH` can change only the decision of a stored candidate: `status`, `target`, `reviewerId`, `reviewRationale` and `decidedAt`. A write that would change any other field, for example a `PUT` without the `claim`, is a `409` `candidate_fixed`; a `PUT` to an id without a candidate is a `404` `candidate_not_stored`. When a non-admin agent moves a candidate out of `pending` with a `PUT` or `PATCH`, that agent is stored as the reviewer; a `reviewerId` other than its own or `admin` is a `403` `reviewer_not_caller`. A request that another check refuses first gets that check's answer. A `PUT` or `PATCH` is refused once the candidate is no longer `pending`; the `409` `candidate_not_pending` names the stored decision. |
| POST | `/PromoteMemoryCandidate` | Ed25519 | Promote to memory with required rationale. The memory and the decision are stored together, only over the `pending` candidate that the call read. When the candidate has another decision by then and still the same owner, a `409` `candidate_not_pending` names it; otherwise a `409` `stored_row_changed` means that another write to the candidate, or its removal, came in between. A candidate whose tags would make the memory a skill is refused with `400`. A refusal stores no memory. |
| POST | `/AutoPromoteCandidates` | Ed25519 | Auto-promote of eligible per-user ADK and continuity candidates. A new memory and its decision are stored together, and every decision only over the `pending` candidate that the call read. Answers `promoted` (memory ids), `skipped` (`{ id, reason }`), `incomplete` (`{ memoryId, candidateId, error }`), `unconfirmed` (the same and `readBack`), `count` (`promoted` only) and `considered`. [docs/rem.md](rem.md#auto-promote-adk-only) defines each list. |
| POST | `/FeedMemories` | Ed25519 | Ingest path; `agentId` stamped from the caller (`stamp-strict`). An ordinary (non-skill) new record that names no `visibility` stores the durability-keyed default (`permanent`/`persistent` → `shared`; `standard`, `ephemeral` and omitted durability → `private`); send `visibility: "shared"` for an org-readable standard record. Runs the content check of a `POST /Memory` on the text and the summary that it stores, also on those that a new skill version takes over from the version it closes; with `FLAIR_CONTENT_SAFETY=strict` a flagged one is refused with 400 `content_safety_violation`, and nothing is stored. A `content` that holds an object, also in a list, or a list in a list, is refused with 400 `memory_field_type`. The result of the content check is set by the server only. |
| POST | `/MemoryArchive` | Ed25519 | Basement / restore. Accepts `{ id, action: "basement" \| "restore" }` and an optional `claimedClient`, which the write records as `provenance.claimed.client`; a successful ordinary-memory operation returns HTTP 200 with Memory.put()'s write receipt, including `id`, `written`, `deduplicated` and any returned visibility or redaction fields. Read the memory to inspect its archive state. Read/write refusals retain their HTTP status and body; a persisted-row change detected by the archive's re-read returns `409 memory_changed`. When another write changes an ordinary memory after that re-read and before the commit, the archive writes nothing and returns `409 stored_row_changed`. The same answer can also follow an archive that was stored, when another write changes the row right after the commit: read the memory before you send the request again. |
| POST | `/MemoryMaintenance` | Ed25519 or admin | Hygiene: expire ephemeral, archive old standard. An agent's own run is scoped to the caller; an admin run with no `agentId` is fleet-wide, and one that names an `agentId` is scoped to that agent. Fleet-wide maintenance expires and archives eligible rows of every agent. A supplied admin `agentId` that is not a conforming string (the agent-id rule `^[a-zA-Z0-9_-]{1,64}$` included) is refused 400 with the rule and a `remedy`: run that agent's own authenticated non-admin maintenance, which reaches its rows, when the stored id can authenticate (the signed TPS-Ed25519 header cannot carry a colon or whitespace); for an id the header cannot represent, run fleet-wide, which reaches that agent's rows and expires or archives every other agent's eligible rows. |
| POST | `/MemoryReindex` | Admin Basic / Ed25519 admin | Secondary-index (`agentId`) heal via primary-store re-PUT (no embedding regeneration). |
| POST | `/ConsolidateMemories` | Ed25519 | Dedup / consolidate. |
| POST | `/ReflectMemories` | Ed25519 | REM distill → MemoryCandidate. |
| POST | `/MemoryDedupStats` | Admin Basic / Ed25519 admin | Dedup diagnostics. Fleet-wide sweep; `allowCreate` is `allowAdmin`. |
| POST | `/MemoryPurge` | **Operator / internal** | Not Ed25519, admin-agent keys included. Physical removal of Memory rows by id; a skill-tagged row expands to its whole skill lineage. `removedIds` lists the rows a read after the commit finds gone; a target not stored before the delete fails the call (404). A target still stored after the commit keeps its pointer row. When another write that started earlier changes a target after the purge reads it and before the commit, the call returns 409 `memory_purge_targets_changed` and deletes nothing. When a write that started later has changed such a target too, that target stays stored, the other targets are deleted, and the call returns 409 `memory_purge_unconfirmed`. Unconfirmed history cleanup returns 500 `memory_purge_history_cleanup_unconfirmed` before pointer-cleanup failure (500 `memory_purge_pointer_cleanup_failed`) or a still-stored target (409 `memory_purge_unconfirmed`). Does not change `DELETE /Memory/<id>`. An accepted DELETE of a non-reserved skill closes its head; the reserved `using-flair` seed is physically deleted. |
| POST | `/RestoreSkill` | **Admin Basic** | Not Ed25519, admin-agent keys included. Stores one archived skill with all its versions in one transaction, or nothing of it. Body: `{ versions, replace?, check?, operatorOwned? }`. `versions` holds the archived Memory rows of one skill: one agent, one subject, connected by `supersedes`, and at most one of them open. A version is closed by `validTo`, by `archived`, or only by an `expiresAt` that has passed. A stored version keeps its id and closing time. Without `replace` this instance wins: missing versions are added, and a version that is open here and closed in the archive is closed. With `replace` the archive wins: a newer open version that only this instance has is closed, and its content and visibility stay. Both hold unless `outcome` says why nothing is written. A call that is not refused answers `outcome`, `subjectId` and the id lists `written`, `closed`, `redacted`, `flagged` and `sameName`; with `check: true` they say what would be done, and nothing is written. For an agent that is not here yet, a check answers 404 `agent_not_found` with the same fields in `plan`. `outcome` is `stored`, `updated`, `removed` (the skill was open here, and no version is open any more) or `unchanged`; or, when nothing is written, `newer_here`, `removed_here` or `differs_here`, each with the `id` of the version, or `same_name_here` (another open skill of the agent has the name). The call redacts what it stores, as other memory writes do; a version that it only closes keeps its content. `operatorOwned: true` says that the owner in `versions` is an operator and no agent. The shipped `skill:using-flair` needs it, else the answer is 409 `skill_id_reserved`. It is stored as `flair init` writes it: its own row without redaction of its text, and for the operator who has it here, else for the sender. An open version in `versions` that fails the check of its durability, entities, text, skill scan or source refuses the call. A closed one in `versions` that fails is made private with `_safetyFlags` when the call stores or closes it, and `flagged` lists it. One without a visibility is made private too. When a call that writes leaves the skill closed, other agents cannot read it if it is removed here as private, or if the version that the call takes as the last one only expired; administrators can. For an open version that it stores without a vector the call tries to compute one, if there is a `trigger` or `content`; `flair reembed` can fill a missing one for a version with `content`. Common refusals: 400 `invalid_archived_skill` with the `field`; 400 for an id with a reserved ending; 404 `agent_not_found` (with `operatorOwned: true` the sender's own id needs no Agent row); 403 for a promotion verdict that the stored version does not have; 409 `skill_id_taken` for an archived id or subject that belongs to another agent, another skill or an ordinary memory, except the agent's own one that the first version superseded. If more than one applies, the answer names one of them. When another write gets in the way, the answer can also be 409 or 503 with the reason in `error`, such as `skill_head_moved` or `memory_busy`; after `write_outcome_unknown` read the skill. Reading it does not clear that answer, only a restart of the server does. |
| POST | `/SkillScan` | Ed25519 | Skill-tag scan on Memory writes. |
| GET | `/OrgSkillAssignment`, `/OrgSkillAssignment/<id>` | Ed25519 | Any verified agent. Org-scope skill assignments; see the `skills` paragraph in [docs/mcp-clients.md](mcp-clients.md). Not federated. |
| POST / PUT / PATCH / DELETE | `/OrgSkillAssignment/` (POST), `/OrgSkillAssignment/<id>` (PUT / PATCH / DELETE) | **Operator / internal** | Not Ed25519, admin-agent keys included. Each accepted write appends an `OrgSkillAssignmentHistory` row. |

`POST /BootstrapMemories` takes an optional `ownMemoryFilter`, for example `{ "v": 1, "sources": ["chat:team"], "unlabelled": "shared" }`:
0 to 32 distinct nonempty `sources` of at most 512 UTF-16 code units, and `unlabelled` `"shared"` or `"none"`. An own memory with a
`source` passes this filter when the value equals one of `sources`. One without a `source` passes this filter when `unlabelled` is
`"shared"` and its stored visibility is nonempty and not `private`. The filter applies to the target agent's Memory rows only.
Other sections keep their rules. Filtering can change which items fit in the shared content budget. A memory that is left out is not returned and is not in the counts of
the agent's own memories. The store-wide check of embedding models still sees it, so it can cause that check's warning and its effect
on task retrieval, and with `includeTrust` a returned memory can name its id in `supersedes`. A skill assignment that points to it
resolves as if it did not exist. Successful responses carry the filter as applied; an older Flair ignores the field. After the
authentication and agent checks, a request with `ownMemoryFilter` is a 400 when the filter is malformed or the resolved agent id is not
a nonempty string. It narrows one response and leaves the key's read permissions unchanged. The MCP `bootstrap` tool and
`flair bootstrap` do not take it.

Skill-tagged Memory rows embed from `trigger` (the recall signal), not
`content`. MCP tools: `skill_store`, `skill_search`, `skill_get`.

For non-admin Memory by-id and collection reads, a retained closed skill payload must pass both its
stored owner/visibility check and its subject's current-authority check: a
readable live skill referenced by a matching create/update head, or a readable
delete head with `memoryId: null`. Missing, invalid or unreadable authority
denies the payload even to its owner: by-id reads return 404 and collection
reads omit it. Administrator and trusted internal reads are not subject to this additional
check.

Superseding a skill closes its predecessor with `validTo`; deleting a
non-reserved skill closes its live head and appends a delete version while
retaining the Memory row. Skill writes through Memory POST/PUT and
`FeedMemories` that supply a non-null `archived` value other than `false` or a
nonempty `validTo` are refused with `400 skill_state_requires_delete`, so basementing a
skill is refused.

#### Memory delete ordering

For ordinary physical deletion, Flair uses the highest version read across the
Memory and live pointer rows; a null-valued archived pointer entry does not
raise it. If any row at that maximum has a nonzero or missing node ID, Flair
uses the next representable timestamp. If that timestamp is usable but exceeds
the snapshot timestamp, Flair refuses the deletion before anything is staged,
with HTTP 409 `delete_not_applied`.
A replacement committed before removal with a version strictly above that pin
survives.

- HTTP 409 `delete_not_applied` covers an unusable pin (refused before anything is staged), a content-only replacement above the pin (after confirmed cleanup), and no confirmed removal after three attempts.
- HTTP 409 `owner_changed` indicates failed ownership confirmation for a non-admin.
- HTTP 409 `stored_row_changed` indicates another identity mismatch, such as a changed incarnation token.
- HTTP 500 `delete_compensation_failed` means cleanup could not be confirmed. A history entry may remain or a pointer may be missing.

The refusal is not a lock. The per-memory write lock (#2478) remains the
serialization boundary. An out-of-lock write at or below the pin can still
be overwritten by a concurrent DELETE.

#### Client version gate (HTTP 426 `stale_flair_client`)

`POST` / `PUT` / `PATCH` `/Memory` refuse an **identified**
`@tpsdev-ai/flair-client` or `@tpsdev-ai/flair-mcp` older than 0.18.0.
Identification is the
`X-Flair-Client` request header. A missing version is served — in-process
`/mcp` (`delegationContext` does not set this header) and raw HTTP callers
do not send one. Optional write-body `flairClientVersion` is also accepted
and stripped so it is never stored.

**Request header**

```
X-Flair-Client: flair-client/0.17.0
```

(`flair-mcp/<semver>` and a bare `<semver>` are also accepted.)

**Response** — HTTP 426, `Content-Type: application/json`

```json
{
  "error": "stale_flair_client",
  "message": "This flair-client (0.17.0) silently drops writes — including against another agent's shared memories. Upgrade the adapter, not the server: `flair upgrade`, or pin @tpsdev-ai/flair-mcp / @tpsdev-ai/flair-client >= 0.18.0.",
  "clientVersion": "0.17.0",
  "minimumClientVersion": "0.18.0"
}
```

The remedy is `flair upgrade` (the adapter), not a server upgrade alone.
`flair doctor` names a wired `flair-mcp` / `flair-client` pin older than
0.18.0. See [troubleshooting](troubleshooting.md#pre-0180-flair-client--flair-mcp-silently-drops-writes).

### Relationships, workspace, org events, attention

| Method | Path | Auth | Read / write |
|--------|------|------|--------------|
| GET / POST / PUT | `/Relationship` | Ed25519 / Admin Basic | Owner-only for non-admin agents; administrators can read across owners. POST creates; a create that is otherwise admitted, valid and within the rate limit is 409 when its id already exists. PUT upserts. For a verified non-admin agent both stamp the owner from the caller (a body naming another agent is 403); an administrator keeps the owner it supplies. A write that passes validation gets provenance built server-side. |
| GET / POST / PUT / PATCH / DELETE | `/WorkspaceState` | Ed25519 | Owner-only. POST stamps `agentId`; PUT rejects a mismatch. The path takes the whole id: `/WorkspaceState/<agentId>:config.json` is the row of that ref, not another row as JSON, and there is no `.<column>` form. A non-admin agent's POST or PUT is a 403 for an id with a colon, unless the id starts with `<own agent id>:`, or starts with `<own agent id>-` and the text before its first colon is not a stored agent's id. |
| GET | `/WorkspaceLatest/<agentId>` | Ed25519 | Latest workspace row for the caller. |
| GET / POST / PUT / PATCH | `/OrgEvent` | Ed25519 / Admin Basic | Any verified agent reads every event. `authorId` for a non-admin agent: POST sets it from the caller, whichever agent the body names; PUT requires the body to name the caller (403 when it names another agent or none); PATCH leaves the stored value unless the body names one, and refuses a change (403). An administrator (an admin agent key or credentialed Basic admin) may supply `authorId` on any verb; POST defaults it to the administrator's own id. The server assigns an OrgEvent's `createdAt` on create. After the earlier checks, a `createdAt` check reads the stored row under each event's id. A stored row's `createdAt` is authoritative whatever its value (an empty string included): an update that omits it keeps it, and one that names a different value is refused with 409 `created_at_immutable`. An event that reaches the check and is not an object, or whose id is not a non-empty string or a non-empty array of strings, is refused with 400 `invalid_event_id` before any write, as is an administrator's PATCH to the collection (for a non-admin's collection PUT, PATCH or DELETE, if reached, the table guard returns the 403 collection refusal; existing DELETE middleware may refuse earlier). Before validation, an addressed POST binds a missing or `null` body id to the addressed id, and a string or number body id when its text matches the address; any other id type is left unchanged by this step. At the root collection, POST generates an id when the body's id is missing, `null` or empty. At POST id validation, at the root collection or an addressed path whose body id was not bound, a remaining id that is not a non-empty string or a non-empty array of strings receives 400 `invalid_event_id`. |
| GET / POST | `/OrgEventCatchup/<agentId>` | Ed25519 | Catch-up feed for the caller. `after` defaults to the per-agent watermark; `since` is an optional ISO `createdAt` floor. GET pages; POST acks `{ position }` (advance-on-ack). |
| GET / POST | `/AgentReadPosition/<agentId>` | Ed25519 | Owner-only watermark (`stream`, default `org-event`). Foundation for light-comms catch-up. |
| POST | `/OrgEventMaintenance` | Admin Basic / Ed25519 admin | Expire / sweep org events. |
| POST | `/AttentionQuery` | Ed25519 | Cross-table “what touches entity E”. Entity strings: [docs/entity-vocabulary.md](entity-vocabulary.md). |
| GET | `/TeamDirectory` | Verified active agent | Team directory; filters `id`, `name`, `cursor`, `limit`. |

#### Instruction-change events (Soul and skill)

Each version appended by Flair's Soul and skill application writers also creates an OrgEvent: kind `soul.changed` or `skill.changed`, id `instruction-change:<version id>`, `refId` the version id, `authorId` `flair:internal`, `createdAt` copied from the version, and `detail` built from these fields only: `subjectType`, `subjectId`, `key` (the Soul key; null for skills), `changeKind`, `actorKind`, `actorId`, `sourceClass`, `valueHash`, `previousVersionHash`, `recordHash`. A private skill's event omits the three hashes, including on the tombstone, whose stored visibility is the closed head's last state. `authorId` is `flair:internal`; `detail.actorKind` disambiguates the actor.

Instruction events are readable by any verified agent. Three things a reader should not infer:

- The stream begins with the release that ships this event; versions appended earlier have no event, and `InstructionVersion` remains the complete history. A missing event before the cutover does not mean nothing changed.
- An event does not grant read access to its version record, which keeps stored-and-current authority.
- Hashes emitted while a skill was shared stay readable in the append-only stream after the skill is tightened to private.

### Federation

| Method | Path | Auth | Notes |
|--------|------|------|-------|
| GET | `/FederationInstance` | Admin Basic | Local instance identity (CLI / admin). Peers do not call this during pair. |
| POST | `/FederationPair` | Pairing token + body-sig | Public at the Harper role gate. Handler validates token, signature, anti-replay. Response includes `instance {id, publicKey}` when this hub has an Instance row; `instance` is null if it does not (flair#839). With several rows it answers `409 multiple_instance_rows` before the token is consumed, naming no row (the hub's log names them; flair#1883). The spoke CLI must not store an empty hub key (flair#822). Fabric uses the bootstrap-user triple from `flair federation token`. |
| POST | `/FederationSync` | Peer body-sig | Public at the role gate. Merge Memory / Soul / Agent / Relationship (and classifier-ready Message). Originator + per-record signature checks. |
| GET | `/FederationPeers` | Admin Basic | Known peers. |
| GET | `/FederationRetries` | Admin Basic / Ed25519 admin | Pending, terminal, and malformed retry rows. |
| GET / write | `/Instance` | Read: Ed25519. Write: admin | Instance row (`flair_…` id, role hub/spoke). |
| GET / write | `/Peer` | Admin Basic | Pinned peer keys and sync cursors. |
| GET / write | `/PairingToken` | Admin Basic | One-time tokens; default TTL 1 hour. |

`ReplayNonce` and `SyncLog` are **not** `@export` — no agent REST.
ReplayNonce is the anti-replay store (shared with agent auth); SyncLog is the
operator audit trail.

### Messaging (Flair Relay)

| Method | Path | Auth | Notes |
|--------|------|------|-------|
| GET / POST | `/Message` | Ed25519 | POST sends (signed envelope). A POST that reuses a stored message id returns that message's accepted envelope only to its sender; any other sender gets **403** `forbidden: cannot modify Message owned by another principal`. GET is party-scoped (`from` or `to`). Direct PUT is admin/internal. |
| GET | `/MessageInbox` | Ed25519 | Inbox for the caller. |
| POST | `/MessageAck` | Ed25519 | Consume a delivered message. |
| GET | `/MessageDeadLetter` | Ed25519 | Visible failures for the sender (`deadline`, `inbox_full`, …). |
| POST | `/MessageSweep` | Admin / internal | Deadline sweep. |

### OAuth, MCP, XAA

| Method | Path | Auth | Notes |
|--------|------|------|-------|
| GET | `/.well-known/oauth-authorization-server`, `/OAuthMetadata` | Public | RFC 8414. CORS `*`. |
| GET | `/.well-known/oauth-protected-resource`, `…/mcp` | Public | RFC 9728. |
| POST | `/OAuthRegister` | `X-Flair-Initial-Access-Token` | DCR. **Off** unless `FLAIR_OAUTH_DCR_TOKEN` is set (32–508 chars). Rate-limited. |
| GET / POST | `/OAuthAuthorize` | Public consent page; approval requires Basic admin / signed agent | Authorization code + PKCE (`S256` required). |
| POST | `/OAuthToken` | Public (client + code/assertion) | Token + `jwt-bearer` (XAA). |
| POST | `/OAuthRevoke` | Public (token) | Revocation. |
| POST | `/mcp` | OAuth bearer | Curated tools. **Unmounted** until `FLAIR_MCP_OAUTH=true` and an issuer. |
| GET / write | `/OAuthClient` | Admin Basic | Durable client rows. |
| GET / write | `/IdpConfig` | Admin Basic | XAA IdP registration (`flair idp add`). |
| GET | `/MCPClientMetadata` | Public / handler-gated | CIMD documents for allowed hosts. |

`OAuthAuthCode`, `OAuthToken`, `IdJagReplay`, and `OAuthSingleUse` are internal
tables (no `@export`). They hold codes, hashed tokens, used `jti` values, and
the hashed keys of codes presented for redemption and refresh tokens presented
for rotation. A single-use row records that a redemption was claimed. The
handler attempts the later `used` or revocation write before issuing tokens.
If that write fails, no token pair is issued; the claim remains, so the code
or token cannot be redeemed again.

OAuth rate limits and env vars: [docs/auth.md](auth.md#rate-limiting).

### Admin UI

Reads of the `/Admin*` routes below are admin-only: **Admin Basic**, or a `TPS-Ed25519` signature from an admin agent.

| Path | Purpose |
|------|---------|
| `/Admin`, `/AdminDashboard` | Server-rendered console |
| `/AdminPrincipals` | List agents / users; management via `flair principal` |
| `/AdminConnectors` | List OAuth clients |
| `/AdminIdp` | IdP configuration |
| `/AdminMemory` | Browse / search memory as operator |
| `/AdminMemoryCandidates/{agentId}` | JSON: one agent's MemoryCandidate ids in id order (`limit`, default 200, max 500; `after=<id>` for the ids after that one), used by `flair rem restore` |
| `/AdminInstance` | Federation status, peers, instance |

---

## `/mcp` tools

Mounted only when OAuth MCP is on. Each tool wraps a resource above; identity
comes from the token `sub`, never from tool arguments.

| Tool | Wraps |
|------|-------|
| `memory_search` | `POST /SemanticSearch` |
| `memory_store` | `POST /Memory` |
| `memory_update` | Memory `PATCH` of the text in place (a skill: `PUT`, which writes a new version), or a `supersedes` version |
| `memory_get` | `GET /Memory/<id>` |
| `memory_delete` | `DELETE /Memory/<id>` |
| `memory_basement` | `POST /MemoryArchive` with `action: "basement"`, setting `archived: true` |
| `memory_restore` | `POST /MemoryArchive` with `action: "restore"`, setting `archived: false` and removing `archivedAt` and `archivedBy` |
| `skill_store` / `skill_search` / `skill_get` | Skill-tagged Memory |
| `bootstrap` | `POST /BootstrapMemories` |
| `soul_get` | `GET /Soul` |
| `soul_set` | Soul write — still operator-gated on the resource |
| `flair_workspace_set` | `PUT /WorkspaceState/<id>`, id `<agentId>:<ref>`. A later call for the same ref replaces the whole row. The tool in `@tpsdev-ai/flair-mcp` sends `POST /WorkspaceState` for a ref such as `config.json`, and a second call for it answers 409 ([mcp-clients.md](mcp-clients.md)) |
| `flair_orgevent` | `POST /OrgEvent` |
| `attention` | `POST /AttentionQuery` |
| `team_directory` | `GET /TeamDirectory` |
| `record_usage` | `POST /RecordUsage` |

The stdio package `@tpsdev-ai/flair-mcp` is a separate HTTP client, not this
handler. It talks Ed25519 REST via `flair-client`.

---

## Schema

Fields below are the GraphQL attributes. Server-stamped columns are **not**
client-writable even if a client sends them. Full comments live in
`schemas/*.graphql`.

### Presence (`schemas/schema.graphql`)

| Field | Type | Notes |
|-------|------|-------|
| `agentId` | ID PK | One row per agent |
| `lastHeartbeatAt` | BigInt | Unix ms; refreshed every heartbeat |
| `currentTask` | String | Free text; verified-agent read only |
| `activity` | String | `coding` \| `reviewing` \| `planning` \| `debugging` \| `waiting` \| `idle`. To renew a pending wait, send `waiting` again. It decays like any activity — fresh for the activity-freshness window, then reads `idle` with `lastActivity` kept. |
| `activityUpdatedAt` | BigInt | When activity/task were asserted |
| `flairVersion` | String | Serving `@tpsdev-ai/flair` version. Null when redacted or never stamped — see below. |
| `harperVersion` | String | Serving Harper version. Same redaction. Also null when the server could not resolve Harper's version. |
| `originatorInstanceId` | String | Local instance id on local create when resolvable, otherwise null; stored value on local update; verified sender on federation receipt. |
| `receivedAt` | BigInt | Local receipt time in Unix ms; stamped on federation receipt. |

### Presence for API consumers

`GET /Presence` requires a **verified reader** by default. A verified reader is a request carrying a valid `TPS-Ed25519` agent signature from an agent registered on this instance, or the admin credential. An anonymous — or otherwise unverified — request gets **401**, not a redacted roster. The roster is org-visible data (who is working, on what class of activity, and how recently) and is not published by default.

An instance that runs a public status page opts back in with the presence config key `PRESENCE_PUBLIC_ROSTER=true` (the same env-var channel as the thresholds below); it is **off by default** and is documented as *publishes your roster to the internet*. With it on, an anonymous caller gets the field-allowlisted roster (id, display name, role, runtime, activity fields, `presenceStatus`, `lastHeartbeatAt`), and three fields are redacted to `null` for an HTTP caller unless the request carries a valid `TPS-Ed25519` agent signature: `currentTask`, `flairVersion`, and `harperVersion`. Over HTTP, anonymous callers, unsigned loopback and Basic admin are unverified readers of the content gate. A trusted in-process read delegated on behalf of a registered agent can also receive the three fields without a signature. The nulls are intentional. Public `/Health` exposes the server version and build identity. A null `flairVersion` on an unverified read does not mean the peer lacks a version, and it does not mean the peer cannot accept a directed handoff.

A verified reader still sees `null` for a version the row never stored. Heartbeats stamp the running server's versions; a row written before that stamp, and not heartbeated since, has no value to return. `harperVersion` is also null when this process could not resolve Harper's package version. That null means unknown, not redacted.

`presenceStatus` is liveness of `lastHeartbeatAt`. The idle threshold defaults to 90 seconds and the offline threshold defaults to 10 minutes. A tuned instance overrides those numbers with `PRESENCE_IDLE_THRESHOLD_MS` and `PRESENCE_OFFLINE_THRESHOLD_MS` (milliseconds). Read the live values from those variables; the 90s and 10m figures below are only what an unset process uses. An unset, empty, zero, or non-numeric value falls back to that default:

| Age of `lastHeartbeatAt` | `presenceStatus` |
|---|---|
| Missing, or not a finite number | `offline` |
| Negative (stamp ahead of the server clock) | `active` |
| Younger than the idle threshold (`PRESENCE_IDLE_THRESHOLD_MS`, default 90s) | `active` |
| Younger than the offline threshold (`PRESENCE_OFFLINE_THRESHOLD_MS`, default 10 min) | `idle` |
| At or beyond the offline threshold, when the idle threshold is at or below it | `offline` |
| At or beyond the idle threshold, when the idle threshold is above the offline threshold (the idle status never occurs then) | `offline` |

The rows are checked in that order and the first match wins. `derivePresenceStatus` (`resources/Presence.ts`) returns `active` while the age is strictly below `PRESENCE_IDLE_THRESHOLD_MS`, even when that age is already at or past `PRESENCE_OFFLINE_THRESHOLD_MS`. The ordering these rows describe is an idle threshold strictly below the offline threshold. An age equal to the offline threshold is `offline` only when the idle threshold is at or below the offline threshold; when the idle threshold is above it, the `active` row matches first and the status is `active`.

`activityFresh` uses a different stamp: `activityUpdatedAt` when that is a finite number, otherwise `lastHeartbeatAt`. It is true while that stamp is younger than the **offline** threshold (`PRESENCE_OFFLINE_THRESHOLD_MS`, default 10 minutes), including when the stamp is in the future. While it is true, `activity` is the stored label (`coding`, `reviewing`, `planning`, `debugging`, or `idle`). When it is false, `activity` is reported as `idle`, `lastActivity` keeps the stored label, and `currentTask` is null even for a verified reader. `activityAgeMs` is how old that stamp is.

A peer can therefore show `presenceStatus: "offline"`, `activity: "idle"`, `lastActivity: "coding"`, and `activityFresh: false` at once: the heartbeat is past the offline threshold, and the live activity label has lapsed. Gate "is this agent doing this now" on `activityFresh` (and `activityAgeMs`). Read `presenceStatus` for heartbeat liveness. Read `lastActivity` as what they were doing, not what they are doing.

### Memory (`schemas/memory.graphql`)

| Field | Type | Notes |
|-------|------|-------|
| `id` | ID PK | |
| `agentId` | String! | Owner; no-forge |
| `content` | String! | Embedded text (non-skill) |
| `contentHash` | String | Near-duplicate key |
| `embeddedContentHash` | String | Stored embedding-text hash; may be absent, null, or retained from an earlier vector. |
| `trigger` | String | Skill “when to use”; skill rows embed from this |
| `visibility` | String | `shared` \| `private` (durability default if omitted) |
| `embedding` | [Float] | HNSW, M:16 |
| `embeddingModel` | String | Stamp of the model that produced the vector |
| `tags` | [String] | |
| `durability` | String | `permanent` \| `persistent` \| `standard` \| `ephemeral` |
| `source` | String | |
| `type` | String | |
| `instanceToken` | String | Server-stamped row incarnation token. |
| `writeBackWriteId` | String | |
| `skillSubjectId` | String | Nullable, server-owned skill subject. |
| `createdAt` / `updatedAt` | String | |
| `expiresAt` | String | Ephemeral TTL |
| `retrievalCount` / `lastRetrieved` | | Search-hit counters (weak signal). Incremented on `MemoryHitStat` and overlaid on Memory reads — search no longer rewrites the Memory row. |
| `usageCount` | Int | Verified-use signal; only `RecordUsage` / citations increment |
| `promotionStatus` / `promotedAt` / `promotedBy` / `promotionContentHash` | | REM promotion; the hash binds the verdict to the stored text |
| `archived` / `archivedAt` / `archivedBy` | | Basement |
| `parentId` / `derivedFrom` / `sessionId` / `lastReflected` | | Learning pipeline |
| `supersedes` | String | Version chain |
| `subject` / `summary` | String | Compression: subject → summary → content |
| `validFrom` / `validTo` | String | Temporal validity; expired rows drop out of search |
| `_safetyFlags` | [String] | Flags of the content check (`content`, `summary`) and, for a skill, of the SkillScan (`skill:...`). A client's write cannot set them; federation keeps the peer's |
| `provenance` | String | Server JSON `{ v, verified: { agentId, timestamp, receivedAt }, claimed? }`. On a freshly-stamped LOCAL write, every field under `verified` is server-derived: `timestamp` and `receivedAt` (A4 of #1940) are the server write instant, never client-writable. `claimed?` holds unverified caller claims — `createdAt` (the record's claimed creation time, #1960), `model`, `client`. There is no bulk rewrite of the stored blob: an untouched row keeps it until a later semantic local write re-stamps it. Rows NOT re-stamped — legacy rows (no `claimed.createdAt`, and pre-`receivedAt` rows lack that too), the `_reindex` maintenance re-PUT, a metadata-only PATCH (no content or creation-claim change), and federation-synced rows (which keep the ORIGINATOR's blob) — keep their stored `provenance` unchanged. |
| `originatorInstanceId` | String | Server-stamped write-time instance id, applied on every application write (Memory/Soul/Agent/Relationship `post()`/`put()`/`patch()`, Memory's `_reindex` re-PUT, the `POST /FeedMemories` ingest, `POST /AgentSeed` and the MCP/IdP principal provisioning). On create the local id is stamped, whichever id the body names; on update the stored value stands (an id or `null` in the body neither replaces nor clears it). Preserved across sync. Not client-writable through a resource write. Federation and the administrator ops API are exceptions to the stamping rule, not the field's only raw writers: the federation merge (`POST /FederationSync`, a signed HTTP body from a known, non-revoked peer) applies a verified peer's rows through the raw table handle, and the administrator ops API can set any column under admin auth. |
| `metadata` | String | Client JSON blob; opaque to the server |
| `entities` | [String] | Attention-plane `type:value` strings |

> The host pointer (`hostSource`) is **not** a Memory attribute — it lives in its own `MemoryHostSource` table (below). There is no `hostSource` / `hostSourceVisibility` field on `Memory`.

#### Durability tiers (#2217)

- permanent — routine maintenance never reaps or age-archives it (an expired validTo archives an eligible row; an acquired expiresAt never reaps it); it never decays; bootstrap considers the bootstrapping agent's own permanent memories before recent rows, subject to scope, expiry/closure and the token budget.
- persistent — routine maintenance never reaps or age-archives it (an expired validTo archives an eligible row; an acquired expiresAt never reaps it).
- standard — routine maintenance archives it once its validTo passes or, as a session note, after 30 days.
- ephemeral — routine maintenance reaps it once its TTL (24h by default) passes.
- No tier adds a flush, fsync, backup or replica acknowledgement: an explicit delete (owner or admin) or a store failure can end any of them.

#### Memory host pointer (`MemoryHostSource`, #1940 A1'-A5)

The pointer is a host-object pointer — versioned JSON `{ v: 1, host, kind, id, url? }` — that records which host object the writer claims as the memory’s source. **Supported writes store host pointers only in `MemoryHostSource`. For non-admin `Memory.get`, `Memory.search`, and `SemanticSearch` results, the gated projection removes inline pointer fields and renders a pointer only from a bound `MemoryHostSource` row.**

`MemoryHostSource` fields:

| Field | Type | Notes |
|-------|------|-------|
| `memoryId` | ID (primary key) | The `Memory.id` this pointer belongs to. |
| `hostSource` | String | The canonical pointer JSON (fixed key order, NFC). |
| `scopeAtWrite` | String | The record's visibility at write when the write opted in (`hostSourceScope: "record"`); `null` = author-only. |
| `authorId` | String | The authenticated principal, server-stamped — never the body. |
| `memoryInstanceToken` | String | The Memory row’s server-stamped `instanceToken` at pointer-write time; the join binds on it (see below). |
| `receivedAt` | String | Server receipt time. |

The **binding** (A1-iv item 1): The named application create paths stamp a local `instanceToken`; existing legacy rows may have none. Memory's REST write paths remove client-supplied `instanceToken` and `provenance`. The named update paths retain a stored token when their existing-row read succeeds. The join returns a pointer (or `"withheld"`) only when `memoryId`, `authorId === memory.agentId`, `memoryInstanceToken === memory.instanceToken`, and “not archived” all hold (`b1`–`b5`), so a deleted-and-recreated id, a re-owned row and an archived row all show no pointer.

**Write (`POST /Memory`, `PUT /Memory/<id>`)** — the three pointer inputs (`hostSource`, `hostSourceScope`, `hostSourceVisibility`) are write-body-only and are stripped from the Memory row before persist; only `post()`/`put()` accept them. The Memory row and its pointer row commit together or not at all because they share ONE transaction: a request's open transaction when there is one, and a created one when an internal caller has no request context (`transaction(ctx, cb)`). A pointer that cannot be persisted aborts that transaction, so neither row commits (real-Harper rollback assertions `t1`/`t2`; the transaction helper throws rather than running unwrapped). A partial PUT that omits `visibility` carries the visibility read from the existing row into the written row, so it is preserved sequentially (`p2`); concurrent updates need a conflict check to guarantee preservation. The guard keeps declared Memory attributes and the explicit `UNDECLARED_ALLOWED` fields. Memory's REST write paths remove `instanceToken` and `provenance` from the request body. `originatorInstanceId` is server-stamped too (#1965): a create stamps the local instance id (`null` if it is not available), whichever id the body names, an update keeps the stored value, and an administrator's or trusted internal `PATCH` that creates a row, for which the body must name the `agentId`, is stamped as well (any other `PATCH` creates no row). The pre-existing row is resolved by the URL-bound target id (never a body `id`); a body id that disagrees with the address, or a stored-row read that fails, refuses the write. It is not client-writable through a resource write; see the `originatorInstanceId` field entry above for the write paths and their per-path stamping rules.

- **A1'** — the pointer is its own table; the Memory schema declares no `hostSource`. Additive with no data migration.
- **A2** — the server validates and REJECTS (never truncates): `host`/`kind` come from a closed set (`openclaw/run`, `cursor/launch`, `codex/turn`); `id` matches `^[A-Za-z0-9._:/@#-]{1,256}$`; `url` is https only, with NO userinfo (an empty userinfo `https://@host/` is refused), capped at 2048 characters; C0/DEL/C1 controls (U+0000-U+001F, U+007F-U+009F, including U+0085) and the FULL bidi set (U+200E, U+200F, U+202A-U+202E, U+2066-U+2069) are refused anywhere; values are NFC-normalised; unknown keys or any `v` other than 1 are refused. `hostSourceScope: "record"` opts the pointer into the record's own read scope (A3); any wider scope is refused.
- **A4** — the server stamps `receivedAt` inside `provenance`; it is server-stamped and never client-writable. `createdAt` stays the writer's claimed time, so `asOf`/valid-time queries use the writer's claim.
- **A5** — the pointer is NOT inside `provenance`; `provenance` stays never-client-writable.

**Read** — the pointer reaches a reader ONLY through a gated join into Memory results (search, by-ID, semantic search, bootstrap; semantic results carry the joined pointer to a permitted reader — test `(s5)`), which has three outcomes: the pointer, `"withheld"`, or nothing. A pointer is visible only to the record's author unless the write opted it into the record's scope, and it is never wider than its record: the effective visibility is the narrower of the record's write-time visibility (`scopeAtWrite`) and its current visibility (`narrower(scopeAtWrite, record.visibility)`). The join takes the narrower of the stored pointer scope and the Memory row's current visibility, so a later widening of the record does not widen the pointer. A reader who may read the record but not the pointer: on a non-admin read, a bound pointer outside the reader's pointer scope renders as `"withheld"` on the structured reads (get / search / semantic search) and as the prose marker `[via withheld]` in bootstrap; an unbound or archived pointer renders nothing. Wherever a URL is rendered, only scheme, host and path appear; query and fragment are stripped. Redaction is applied on the server, in the read projection — no client or MCP layer can un-redact. `Memory.get()`, `Memory.search()`, `SemanticSearch` and bootstrap render pointers through the pointer helper; for a non-admin agent caller, bootstrap cites a visible pointer in PROSE as `[via <host>/<kind> <id8> (unverified)]`, where the first 8 id characters are display-only and the full URL never appears. Each reader fetches pointers in ONE batched query per result set, never one per row.

**Direct access** — Direct resource reads permit admin agents and trusted in-process callers; non-admin agents cannot read this table directly. The author reads their own pointer only through the gated join. The table has **NO REST write verbs**: `POST`/`PUT`/`PATCH`/`DELETE` to the resource are refused for EVERY caller, non-admin and admin alike, with nothing written (`r4-http`), so no REST caller can plant a pointer. A superuser Harper operation against the table (an admin `export`, `backup`, `reseed`, or a hygiene/forensics read of orphaned or author-only pointers) is the named operator path and is not gated by the resource (`r4-http` proves only the resource refusal). This admin exception names `MemoryHostSource` explicitly.

**Federation** — `MemoryHostSource` is excluded from the sync's table set by mechanism (it is absent from the federation table policy), and an inbound row carrying a pointer field is refused. The outbound reader projects declared Memory attributes. The inbound merge removes undeclared attributes except the named bookkeeping fields (`f1-out`, `f1-in`). `Memory.delete` and maintenance expiry or age-based archival delete the pointer with their Memory operation. `MemoryArchive` basement/restore retains the pointer row; the join suppresses it while the Memory is archived. Ordinary `Memory.delete` uses an owned transaction; maintenance uses an owned transaction per item. An orphan sweep re-checks inside the transaction before deleting; a cleanup failure makes the maintenance run report a failure, not "complete". The orphan sweep runs only when the run is not a dry run, and follows the run's scope: a non-admin run, and an admin run that names an agent, considers only pointer rows whose stamped `authorId` is that agent, and a pointer with an empty author is outside such a run; fleet-wide admin maintenance considers every pointer row, so it also removes an empty-author orphan pointer. A pointer whose Memory row is live at the sweep's reads is kept. Harper has no compare-and-delete, so the sweep re-reads the Memory row and the pointer and stages the delete in one owned transaction, whose time Harper takes at its first read; inside that transaction's callback it also reads both rows' committed state through fresh contexts (the confirmation reads) before staging the delete: a pointer replaced before the confirmation read is skipped, and a replacement whose transaction takes its time after that first read is applied after the delete and stays stored. A write whose transaction took its time before that first read and commits after the confirmation read is not covered (per-id serialization is tracked in #2478). A pointer counts as removed only when a read after the commit finds no row for its memoryId. Orphaned pointers are absent from ordinary Memory joins but remain directly readable by administrators.

hostSource is the writer's unverified claim about an external source, stored with the writer's authenticated agent id; Flair does not verify it. The Ed25519 request signature covers method and URL, not the body.

### Soul

| Field | Type | Notes |
|-------|------|-------|
| `id` | ID PK | Typically `agentId:key` |
| `agentId` | String! | Owner |
| `key` / `value` | String | Personality / procedure entry |
| `priority` | String | `critical` \| `high` \| `standard` \| `low` |
| `metadata` | String | JSON (skill governance, etc.) |
| `provenance` | String | Operator/internal author + `sourceClass` |
| `durability` | String | POST defaults to `permanent`; PUT supplies no default |
| `createdAt` / `updatedAt` | String | |
| `originatorInstanceId` | String | Server-stamped write-time instance id; not client-writable through a resource write |

### Agent (Principal)

The Agent table **is** the Principal table. Pre-1.0 rows without `kind` are
agents.

| Field | Type | Notes |
|-------|------|-------|
| `id` | ID PK | Agent id |
| `name` | String! | |
| `role` / `type` | String | Role / legacy type; see [admin authority](auth.md#jit-provisioning) |
| `kind` | String | `human` \| `agent` |
| `displayName` | String | |
| `status` | String | `active` \| `deactivated` |
| `publicKey` | String! | Ed25519 public key |
| `defaultTrustTier` | String | `endorsed` \| `corroborated` \| `unverified` |
| `admin` | Boolean | Principal-table admin bit |
| `runtime` / `runtimeEndpoint` | String | How to reach the principal |
| `subjects` | [String] | Soul-level interests |
| `createdAt` / `updatedAt` | String | |
| `originatorInstanceId` | String | Server-stamped write-time instance id; not client-writable through a resource write |

Related: **Credential** (`principalId`, `kind` webauthn / bearer-token /
ed25519 / idp) and **Integration** (legacy platform connection).

### Federation tables (`schemas/federation.graphql`)

| Type | REST? | Purpose |
|------|-------|---------|
| **Instance** | yes | One row per Flair instance (`id`, `publicKey`, `role` hub/spoke, `fabricEndpoint`, `status`) |
| **PairingToken** | yes | One-time token (`expiresAt`, `consumedBy`) |
| **Peer** | yes | Pinned peer (`publicKey`, `endpoint`, `status`, `lastSyncAt` / `lastMergeAt`, `lastSyncCursor`, `relayOnly`) |
| **FederationRetry** | yes | Sender-owned federation retry bookkeeping, shaped for one row per (peer, table, record) refused for a reason a later re-offer could clear (`state`, `attempts`, `firstRefusedAt`, `lastReason`, `resolution`, `bound`). The sync sender writes and confirms retry rows. `@sealed`: a write naming an undeclared field is refused. Admin-only on every operation; excluded from federation policy and the receive mapping. |
| **ReplayNonce** | no | `schemas/replay.graphql`. Anti-replay record shared by agent auth (`a:<agentId>:<nonce>`) and federation body signatures (`f:<nonce>`). Local to the instance (`replicate: false`); rows expire after 120 s |
| **SyncLog** | no | Per-sync audit (`peerId`, `direction`, counts, `skippedReasons`, `status`) |

### Other tables

| Type | File | REST? | Role |
|------|------|-------|------|
| **Relationship** | memory.graphql | yes | `subject` / `predicate` / `object` + temporal bounds + provenance |
| **MemoryGrant** | memory.graphql | yes | `ownerId`, `granteeId`, `scope`, `filter` |
| **MemoryUsage** | memory.graphql | yes | Dedup ledger; PK `${agentId}:${memoryId}` |
| **MemoryHitStat** | memory.graphql | no | Search-hit ledger (`retrievalCount`, `lastRetrieved`); overlaid onto Memory reads |
| **MemoryCandidate** | memory.graphql | yes | REM draft (`claim`, `status`, `scopeTag`, visibility ruling) |
| **Asset** | memory.graphql | yes | Blob (`contentType`, `data`) owned by `agentId`, linked by `memoryId` |
| **OrgSkillAssignment** | memory.graphql | yes | Org-scope skill assignment (`skillName`, `skillRef`, `priority`, server-stamped `writer` / `sourceClass`) |
| **OrgSkillAssignmentHistory** | memory.graphql | no | One row per accepted OrgSkillAssignment resource write (`assignmentId`, `op`, `actor`, `sourceClass`, `previousHash`) |
| **MemoryDeletionHistory** | memory.graphql | no | History of confirmed physical deletions of permanent/persistent Memory rows through `Memory.delete` or `POST /MemoryPurge` (which `flair memory hygiene --apply` and `flair agent remove` use), appended in the delete transaction. Non-durable deletes, including maintenance expiry, append no history (`memoryId`, `memoryInstanceToken`, `durability`, `actor`, `sourceClass`, `at`); read by `flair integrity check` for history-backed attributions. `replicate: true` is declared explicitly to state the database default (a table replicates unless it opts out) |
| **InstructionVersion** | memory.graphql | yes (read only) | History for single-row Soul resource writes and skill writes through Memory post/put/delete, FeedMemories and RestoreSkill (excluding `_reindex` and reserved-seed deletes). InstructionVersion resource REST clients cannot write or delete version records; the server appends them, and when a request's close fails it attempts to remove the version that request appended only while that version is still the head, reporting a compensation failure when the removal cannot be confirmed. Soul collection deletes and InstructionVersion REST writes are refused. The administrator operations API (`upsert` / `delete` under admin auth) is the separate raw-table exception described below. The operator's reserved seed row keeps its fixed id and is versioned in place. Skill writers share a subject-type lock, select rows where `archived !== true`, `validTo` is not a nonempty string, and `expiresAt` is absent or a valid future timestamp, and refuse stale create/update targets or predecessors and ambiguous heads. `RestoreSkill` follows the rules in its own row instead. Reads authorize `soul` subjects under Soul's verified-agent rule. Ordinary skill readers require readable stored visibility and current authority: matching subjects, a live skill Memory row owned by the head's owner, or a delete head with null `memoryId`; authority references require nonempty owners and explicit private/shared visibility. Admin/internal keep unfiltered skill reads; unknown subject types deny. `Memory.skillSubjectId` is nullable and server-owned. |
| **WorkspaceState** | workspace.graphql | yes | Current work (`ref`, `provider`, `phase`, `entities`) |
| **OrgEvent** | event.graphql | yes | Org-visible event (`authorId`, `kind`, `summary`, `entities`) |
| **AgentReadPosition** | agent.graphql | no | Per-agent watermark (`agentId`, `stream`, `position`). HTTP via `/AgentReadPosition/<agentId>`, not raw-table REST. |
| **AgentKeyRegistration** | agent-key-registration.graphql | yes (admin read only) | Audit log of committed `POST /AgentKeyRegister` calls (`actorId`, `operator`, `agentId`, `instanceId`, `keyFingerprint`, `createdAt`). The Flair resource route refuses every write; the registration operation is its only application writer. The operations API is a separate raw-table trust root. `replicate: true` is declared explicitly to state the database default (a table replicates unless it opts out). |
| **Message** | message.graphql | yes | Signed envelope (`from`, `to`, `threadId`, `seq`, `state`, `signature`) |
| **OAuthClient** | oauth.graphql | yes | Registered OAuth clients |
| **OAuthAuthCode** | oauth.graphql | no | Single-use codes + PKCE |
| **OAuthToken** | oauth.graphql | no | Hashed access/refresh tokens |
| **IdpConfig** | oauth.graphql | yes | XAA IdP (`issuer`, `jwksUri`, `requiredDomain`) |
| **IdJagReplay** | oauth.graphql | no | Used ID-JAG `jti` values |
| **OAuthSingleUse** | oauth.graphql | no | A claim to redeem an authorization code or rotate a refresh token, keyed by its SHA-256 |

`flair integrity check` reports missing checkpointed durable Memory IDs or replacements with changed or missing previously nonempty tokens without matching new deletion history. A row created and lost entirely between scans is not observed. The scan reads deletion history at or after the checkpoint's watermark minus a margin; an absent or unknown watermark reads the whole table.

`flair integrity prune-history` prunes deletion history older than the oldest named checkpoint watermark minus a margin. It is a dry run unless `--apply` is given, prunes at most `--max` rows in a run, and refuses — naming the reason — when a checkpoint is missing or a watermark is unreadable. Pruning against only some of the checkpoints that read an instance can remove history an unnamed checkpoint still needs, which causes false alerts there.

`InstructionVersion` rows are appended by Flair's in-process write path. The administrator operations API (`upsert` / `delete` under admin auth) can also write version rows, and that path is not audited by this table — a documented, deferred exception.

Raw operations-API Memory deletes create no deletion history. A scan alerts when a checkpointed durable incarnation is missing or replaced without new matching history.

---

## See also

- [docs/auth.md](auth.md) — Ed25519, OAuth 2.1, XAA, Soul authorship
- [docs/federation.md](federation.md) — pairing, sync, CLI
- [docs/rem.md](rem.md) — MemoryCandidate promote/reject
- [docs/entity-vocabulary.md](entity-vocabulary.md) — `entities` grammar
- [docs/embedding-in-a-harper-app.md](embedding-in-a-harper-app.md) — in-process API
- [`packages/flair-client/README.md`](https://github.com/tpsdev-ai/flair/blob/main/packages/flair-client/README.md) — typed HTTP client
