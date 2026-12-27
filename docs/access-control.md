# Who can connect to your Flair

Three separate checks decide who can use the native `/mcp` endpoint of a hosted
Flair. **Which people:** a person signs in at your identity provider, and Flair
acts as the principal that login is mapped to. A login with no mapping cannot
call tools, unless you turn on just-in-time provisioning (off by default), which
creates a principal for it. **Which apps:** new apps identify themselves with a
Client ID Metadata Document, and the shipped `allowedHosts` list (`claude.ai`
and `claude.com`) limits which hosts may serve one. Registration of new clients
is off; clients registered while it was on keep using their stored client IDs
until their records are removed. **What they can touch:** a connection acts as
its principal. For a non-admin principal, that means writing its own memories
and reading them plus other agents' non-private ones. `flair principal disable`
marks a principal deactivated, which refuses its tool calls and keeps its data.

This page covers `/mcp`, where apps such as Claude sign people in with OAuth.
Agents that sign each request with their own Ed25519 key use a different path,
described in [auth.md](auth.md#ed25519-agent-auth-default) and in
[worked example 4](#4-a-bot-on-another-host-signs-with-its-own-key). How `/mcp`
is turned on is in [mcp-clients.md — Two MCP paths](mcp-clients.md#two-mcp-paths).

## 1. Which people

When someone connects an app, the app sends them to Flair's authorization
server, which has them sign in at the identity provider configured under
`'@harperfast/oauth'` → `providers` in Flair's `config.yaml`. The shipped file
configures GitHub. The access token the app receives carries the login as its
subject; for GitHub, that is the account's username.

`/mcp` answers `initialize` and `ping` for any valid token, and refuses a
`tools/call` for an unknown tool name, before it looks at the mapping.
On a `tools/call` for a known tool, Flair looks for a `Credential` of kind `idp`
whose `idpSubject` is that login, that names a principal, and whose status is
exactly `active`, and acts as that principal. There is no fallback to an
anonymous or admin identity:

- **No mapping:** the call is refused. `/mcp` answers HTTP 200 with a JSON-RPC
  error:

  ```json
  {"jsonrpc":"2.0","id":1,"error":{"code":-32001,"message":"forbidden: token subject is not a provisioned flair agent"}}
  ```

- **The login's credentials are not `active` or name no principal:** refused
  with code `-32001`. The message names one of those credentials and its stored
  status (`revoked`, any other value, or no status), and says an operator must
  re-link it.
- **Mapped to a principal that does not exist:** refused with code `-32001` and
  a message naming the principal.
- **Mapped to a deactivated principal:** refused; see
  [Revoking access](#revoking-access).
- **The credential or the principal could not be read:** refused with code
  `-32000` and a message starting `unavailable:`.

A `tools/list` reads the mapping the same way and answers each case above
except **No mapping** with the same error; with no mapping it returns a tool
list.

### Map a person to a principal

`flair mcp enable` writes the mapping in its `identity-mapping` step:

```bash
flair mcp enable \
  --instance https://flair.example.com \
  --idp-subject alice \
  --principal alice \
  --admin-pass "$TARGET_ADMIN_PASS"
```

- `--idp-subject` is the login the identity provider reports: for GitHub, the
  username.
- `--principal` is the principal the connector identity maps to. It defaults
  to `self`. If no principal with that id
  exists, the step creates a non-admin one through the target's administrator
  command (`POST /AgentAdminMutation`), of kind `human` unless you pass
  `--principal-kind agent`. The command records the IdP mapping on the
  administrator's word; it does not prove the subject.
- `--admin-pass` is the target instance's admin password. Outside `--dry-run`,
  this command does not fall back to `FLAIR_ADMIN_PASS` or
  `~/.flair/admin-pass`. The Credential mapping is written through the target's
  operations API on port 9925 of the `--instance` host. <!-- docs-freshness-allow: hosted operations API port, not the data port -->
- A create sends the admin credential to the served origin. The CLI's
  credential-destination check refuses a non-loopback target that does not use
  https, and for a loopback target it requires one Harper process to own both
  ports. A create over plain http to a remote host is not sent.
- A create refuses an empty provider name or subject, and an unpaired surrogate
  in either. It refuses a provider name that is longer than 64 characters, is
  `mcp-oauth`, or contains a colon, whitespace or a control character, and a
  subject that is longer than 255 characters, starts or ends with whitespace, or
  contains a control character. An issuer URL is therefore not a provider name.
- If the target answers the command's `prepare` with an untyped 404 or 405, or a
  400 `invalid_agent_command`, the step stops and says to upgrade the server;
  no Agent or Credential row is written then. An existing principal needs no
  command, so an older server still maps it.
- In a terminal, and outside `--dry-run`, it prompts for the GitHub OAuth app's
  client id and secret when `--idp-client-id` and `--idp-client-secret` are not
  passed.

The step's output states the mapping it wrote. The line starts:

```
connector identity: mapped sub 'alice' (provider 'github') to Agent 'alice'; see docs/access-control.md for how /mcp tool calls use it. principal created; Credential(kind:idp) created (cred_idp_github_<12 hex digits>).
```

`flair mcp enable` runs the whole enablement flow, not only this step. To add a
person to an instance that is already enabled, also pass
`--secrets-mechanism env-file`, so that the secrets it stages go to a local
`0600` file and are not sent to the instance. Then answer `n` when it asks
whether the staged secrets are applied. The `identity-mapping` step has run by
then; a ✓ on it in the printed steps means the write was accepted and the
read-back described under [One mapping per login](#one-mapping-per-login)
passed. The command stops before restarting the instance, reports the
`secrets-provisioning` step as not applied, and exits non-zero.

### Link or unlink one login

`flair principal link` does only the mapping step, on an instance that is
already enabled:

```bash
flair principal link alice --instance https://flair.example.com \
  --idp-subject alice --admin-pass "$TARGET_ADMIN_PASS"
```

The principal must already exist: a missing one is refused by name. A subject
already mapped to that principal is reported with nothing written; a subject
mapped to a different principal is refused unless `--replace` moves it, which
prints the prior principal and any superseded credential. More than one active
principal mapped to the subject is refused before writing.
`--instance` (else `FLAIR_URL`) must be HTTPS: these commands
send the target's admin credential to its operations API, which on a hosted
instance is the instance host at port 9925. <!-- docs-freshness-allow: hosted operations API port, not the data port -->
An unparseable URL, `localhost`, a `.local` name, or a loopback, unspecified,
RFC1918, link-local or IPv6 unique-local address literal is refused before any
request, and a REMOTE target gets no `--admin-pass` fallback (the rule
`flair mcp enable` applies).

`flair principal unlink <principal> --idp-subject <login>` defaults to provider
`github`; pass `--idp-provider <name>` for a different provider. Unlink reports
success only after confirmed updates and no resolvable subject mapping on
readback. Unlink keeps the row, revoked, so a later call with that login is
refused, also with `FLAIR_MCP_JIT_PROVISION` on; only when no Credential row of
kind `idp` is left for that login does the next known tool call create a new
principal.
`flair principal links <principal>` lists a principal's current mappings, and
both take the same `--instance` and `--admin-pass`.

### One mapping per login

`flair mcp enable` and the resolver both treat a login's `idp` credential as a
mapping only when its status is exactly `active` and it names a principal.
`flair mcp enable` keeps one such credential per login, whatever the provider
name:

- Running it again with the same `--idp-subject` and `--idp-provider` and a
  different `--principal` re-points the existing credential, and the output
  says `re-pointed`. Calls from that login then act as the principal the
  credential names. Memories are not moved or merged; each principal keeps its
  own.
- If the login has a credential under a different provider name whose status
  is `active` and that names a principal, the run revokes it (the row stays,
  with status `revoked`) and prints its id after `SUPERSEDED:`. A credential
  whose status is anything else is not changed.
- After writing, it requires exactly one resolvable (principal-bearing) active
  credential matching the written id and principal.
  Principal-less legacy rows are skipped and may remain active.

### Who writes a mapping

Through the `Credential` resource, only an administrator or Flair itself
creates an `idp` credential, changes its kind or identity fields, or
reactivates it. Flair writes mappings through `flair mcp enable`,
`flair principal link` and `unlink`, and just-in-time provisioning (below, and
the XAA grant's); an administrator can also write one through the `Credential`
resource.

On POST, PUT and PATCH, other checks decide before this rule, not always in this
order: authentication, the owner checks, the check of the field types, and the
request checks (the rate limit and kind validation on POST and PUT, the
single-record body on PATCH). For a
non-admin agent, the owner checks keep their own 403: on PATCH and PUT the
owner-field guard refuses a change to the credential's principal, PUT refuses
a body that names another principal, and PATCH, PUT and DELETE refuse a write
to another principal's credential. On POST, a non-admin agent's credential is
stamped with its own principal, whichever principal the body names. An
administrator may write another principal's credential. A non-admin agent's
write that passes those checks gets HTTP 403
with the error `idp_mapping_admin_only` when it would create an `idp`
credential, change a credential's kind to or from `idp`, change an `idp`
credential's provider or subject, or change its status to anything other than
`revoked` (so it cannot reactivate one). A non-admin agent may relabel its own
`idp` credential, set its status to `revoked`, and delete it.

A `Credential` POST, PUT or PATCH that passes those checks, and would leave a
credential of any kind `active` with a principal, also checks that principal's
stored kind. So do `flair principal link` and `flair mcp enable` before they
write a mapping. `agent`, `human` and a principal with no stored kind field are
supported. A stored `surface` kind is refused with
`surface_principal_dormant`, and any other stored value, including an explicit
`null`, with `principal_policy_invalid`: HTTP 403 from the resource, an error
naming the code from the commands. The refused write stores no credential.

The resource checks the stored kind inside the write's transaction and confirms
it against committed state before the commit. If the principal's record was
removed between those two reads, the answer is HTTP 409 `stored_row_changed`;
if either read fails, it is HTTP 503 `principal_policy_unavailable` with
`Retry-After`. A change to the principal after the second read is not detected.
Each write checks the principal and the status it would store itself; a
concurrent write to the same credential is not covered by this check.
A principal with no stored record at either read is not refused by this check.

### Just-in-time provisioning

`FLAIR_MCP_JIT_PROVISION` is off by default; `1`, `true`, `yes` or `on` turns
it on. It changes the "no mapping" case: instead of refusing, Flair creates a
principal for the login on its first call to a known tool and maps the login to
it. The principal and its credential are written together or not at all. The
call is refused with code `-32000` and a message starting `unavailable:`, and
the caller can retry, when another request is still creating the login's
principal or when the creation cannot be confirmed. It is refused with code
`-32001` when a Credential row is stored under the id derived from the login but
does not map it; the message names that row. `flair principal link` and
`flair mcp enable` do not wait for a first call of the same login that is still
running: map a login before its first call.

The new principal is a non-admin agent with trust tier `unverified`, and
its id has the form `agt_mcp_<login>_<8 hex digits>`, where characters other
than letters and digits become `_` and the login part is cut to 24 characters.
Its credential records the provider as `mcp-oauth`, and its id is derived from
the login.

Flair adds no check of its own in this mode: a login the authorization server
issued a token for gets a principal on its first call to a known tool. Flair's
shipped configuration does not restrict which GitHub accounts can sign in. Turn
it on only when that is what you want, and set it in the instance's process
environment, like `FLAIR_MCP_OAUTH`.

## 2. Which apps

New apps identify themselves with a Client ID Metadata Document (CIMD): the
`client_id` is an HTTPS URL, and Flair's authorization server fetches the
document from that URL, and caches it, when a person starts to sign in. Clients
registered before registration was turned off use their stored client IDs
instead (see below).

- **Registration of new clients is off.** The shipped `config.yaml` sets
  `dynamicClientRegistration.enabled: false`, so `POST /oauth/mcp/register`
  answers `404 {"error":"Not found"}`, and the metadata at
  `/.well-known/oauth-authorization-server` lists no `registration_endpoint`.
- **Clients registered earlier stay usable.** A `client_id` that is not shaped
  like a metadata-document URL is looked up among stored registrations, in the
  `harper_oauth_mcp_clients` table of Harper's `oauth` database. Turning
  registration off does not remove those records: a client registered while
  registration was on can still sign people in and refresh tokens, and the host
  list below does not apply to it. Flair has no command that lists or removes
  these records; such a client stays usable until its record is deleted.
- **Listed hosts.** When `clientIdMetadataDocuments.allowedHosts` is non-empty,
  a `client_id` URL is accepted only if its host is on the list. For the
  document of an app that signs people in, an empty list (`[]`) or no
  `allowedHosts` key adds no allowlist restriction. The plugin still resolves
  the host before fetching and refuses one that resolves to an address outside
  the public ranges, such as a private, loopback or link-local address. A
  headless (`client_credentials`) document is refused unless the list is
  non-empty; with the shipped `config.yaml`, Flair's authorization server does
  not take that grant at all (see [example 5](#5-a-bot-reaches-another-oauth-protected-mcp-server-as-itself)).
  The shipped list, `claude.ai` and `claude.com`, is there for Claude. With a
  non-empty list, a `client_id` on any other host gets HTTP 400 from the
  authorization endpoint, with error `invalid_client` and the description
  `Unknown client_id`.
- **The person sees the app's host.** For an app that uses a metadata document,
  the authorization server shows a page naming the host of the app's
  `client_id` before it sends the person to the identity provider; the person
  continues from there.
- **Public clients with PKCE.** The document of an app that signs people in
  may declare its token endpoint auth method. With the shipped `config.yaml` it
  must be `token_endpoint_auth_method: none`, or the field left out; any other
  value is refused with `invalid_client`. Every authorization request must
  carry a PKCE `code_challenge` with method `S256`. With MCP enabled and a
  provider configured, the shipped server advertises `none`,
  `client_secret_basic` and `client_secret_post` as token endpoint auth methods (the last two apply only to registered clients)
  and does not advertise `private_key_jwt`. Setting
  `mcp.clientCredentials.enabled: true`, which turns on the headless grant,
  changes the metadata: it then also lists `private_key_jwt`, the
  `client_credentials` grant type and `RS256`, `ES256` and `EdDSA` as the
  assertion signing algorithms. Setting
  `mcp.clientIdMetadataDocuments.privateKeyJwt.enabled: true` also lists
  `private_key_jwt` and those three algorithms. With either setting, a document
  may declare `private_key_jwt` (with usable keys) instead of `none`.

### Changing the list

The list lives in `config.yaml`:

```yaml
'@harperfast/oauth':
  mcp:
    clientIdMetadataDocuments:
      allowedHosts:
        - claude.ai
        - claude.com
        - apps.example.com
```

Edit the `config.yaml` your instance runs (on Fabric, the one you deploy) and
restart Flair so the component loads the new list. The list is a literal in that
file, not an environment reference. The package ships the file with the default
list, and a completed upgrade installs the new version's file, so re-apply your
edit after upgrading.

`flair mcp enable --cimd-allowed-hosts <hosts>` can make this edit to
`config.yaml` in the current directory, else `~/.flair/config.yaml`, on the
machine where you run it. Without `--dry-run`, before any step that changes
anything, it refuses the flag unless a preflight match links the host and
process ID the instance reports, a readable process on this machine, and that
file (compared by `realpath`). At its `local-config-update` step, before it
restarts the instance, it writes the list unless the file already holds that
exact list, then reads the file back. It also refuses the flag for a Fabric
instance, an invalid host list, or a `config.yaml` that is missing, unreadable
or not valid YAML, or has no `@harperfast/oauth` `mcp` mapping; it does not
check early that the file can be written, and a write failure fails the later
`local-config-update` step. A refusal changes nothing. With `--dry-run`, it
skips the match and writes nothing. A run that stops before
`local-config-update` does not write the list.
On Fabric, and whenever the command refuses, edit the file by hand as above. If
an upgrade replaces that file, run the command again or edit the file.

### ChatGPT

With MCP enabled and a provider configured, admitting ChatGPT's CIMD client
requires `chatgpt.com` in `mcp.clientIdMetadataDocuments.allowedHosts` and
`mcp.clientIdMetadataDocuments.privateKeyJwt.enabled: true`. ChatGPT's assertion
uses the token-endpoint URL as its audience, so the pinned `@harperfast/oauth`
2.9.0 also requires this exception in the deployed `config.yaml`:

```yaml
'@harperfast/oauth':
  mcp:
    clientIdMetadataDocuments:
      allowedHosts:
        - claude.ai
        - claude.com
        - chatgpt.com
      privateKeyJwt:
        enabled: true
        tokenEndpointAudience:
          clientIds:
            - https://chatgpt.com/oauth/client.json
          expiresAt: '<future ISO 8601 expiry>'
```

Use the exact client ID and an operator-chosen future ISO 8601 `expiresAt`;
the exception stops accepting the token-endpoint audience at that expiry.
Restart Flair after editing the configuration.

## 3. What they can touch

A connection acts as its principal:

- **Writes** go under the principal's id. A non-admin principal cannot write a
  memory owned by another agent
  (`forbidden: cannot modify Memory owned by another principal`, or for a new
  version `forbidden: cannot write memory owned by another agent`). The identity
  comes from the login's mapping, never from tool arguments.
- **Reads** cover the principal's own memories, of any visibility, and every
  other agent's memories on the instance that are not `private`. A non-admin
  principal does not get other agents' `private` memories. `flair grant` does
  not change this, because reads do not consult memory grants.
- **Admin** authority applies to a `/mcp` connection only when the principal's
  Agent record has `role: admin`. The principals that `flair mcp enable` and
  just-in-time provisioning create are not admins.
- **Scopes** narrow a connection: each tool requires one OAuth scope (listed in
  [auth.md](auth.md#scopes)), and a call whose access token does not grant it is
  refused with `insufficient_scope`. A refreshed token keeps the scope of its
  sign-in, so a connection that signed in without a tool's scope is refused
  that tool until it signs in again requesting it.

### Tokens

- With the shipped `config.yaml` (`accessTokenTtl: 900`), an access token from
  the authorization-code grant, or from refreshing one, lasts 900 seconds. When
  the headless `client_credentials` grant is enabled, its access tokens last
  300 seconds unless `mcp.clientCredentials.accessTokenTtl` is set. A request
  with an expired or invalid token gets HTTP 401 with
  error `invalid_token` and a
  `WWW-Authenticate: Bearer resource_metadata="…", scope="memory:read memory:write principal:read"`
  header.
- With the shipped `config.yaml`, which does not set
  `mcp.refreshTokenRequiresOfflineAccess`, the app also gets a refresh token
  unless its metadata lists grant types without `refresh_token`. When that
  option is set to true, the granted scope must also include `offline_access`.
  Refresh tokens are single-use: each refresh returns a
  new one. A refresh token that was already used is refused (`invalid_grant`),
  and the plugin attempts to revoke that sign-in's whole refresh-token family;
  if that revocation write fails, the failure is logged and the token is still
  refused. The family expires 30 days after the sign-in, the
  `@harperfast/oauth` default; the shipped `config.yaml` does not set
  `refreshTokenTtl`.

### Revoking access

Deactivate or reactivate a local principal with `FLAIR_ADMIN_PASS` set or
`--admin-pass` (and neither `--instance` nor `FLAIR_URL` set):

```bash
flair principal disable alice
flair principal enable alice
```

For a principal on a remote instance, pass the instance URL and its admin
password explicitly. These commands share two precedence and credential rules
with `flair mcp enable`: an explicit `--instance` wins over `FLAIR_URL`, and a
remote operation requires an explicit `--admin-pass`. The principal commands accept
explicit loopback targets; `flair mcp enable` accepts loopback or unspecified targets
for the local restart but refuses local issuers.

```bash
flair principal disable alice \
  --instance https://flair.example.com \
  --admin-pass "$TARGET_ADMIN_PASS"
flair principal enable alice \
  --instance https://flair.example.com \
  --admin-pass "$TARGET_ADMIN_PASS"
```

Set `TARGET_ADMIN_PASS` to that instance's admin password before running the
remote example. A success line from `enable`, `disable` or `promote` appears
only after the server acknowledges the command for exactly this id and the
answer's stored row names that id, the requested field and a parseable
timestamp. `disable` after an untyped 404/405 prints no success line; its
fallback is described under the outcomes below.

- After target selection and destination approval, the CLI sends one command
  to the served HTTP origin at `POST /AgentAdminMutation`. The operation is
  `status` for `enable` and `disable`, `promote` for `promote` and `recheck` for
  `recheck`. On a server that serves that route, the instance
  writes a status or trust-tier change under its per-principal Agent write
  lock. A server may not serve it, and an untyped 404/405 is the only answer
  that permits `disable`'s fallback (see the outcomes below); it proves neither
  that the route is absent nor that a write completed.
- On the local path the command proves, in order: one process with a Harper
  command line listens on the named operations port; that operations
  endpoint's `get_configuration` answer records a string or numeric HTTP port,
  the operations port it was asked on, and a loopback or all-interfaces HTTP
  bind; one process with a Harper command line listens on that HTTP port, and
  it is the same process; and a second observation finds that process, with
  the same birth identity, on both ports. The port precedence is a valid
  explicit `--ops-port`, then `FLAIR_OPS_PORT`, then `opsPort` in the local
  Flair config, then one less than the resolved HTTP port. An invalid explicit
  `--ops-port` is refused with a remedy; it never falls through to a
  lower-precedence port.
- For `enable`, `disable` and `recheck`, `--instance` overrides `--ops-port` and
  `FLAIR_URL`. Without `--instance`, pass `--ops-port` to select the local pair
  under `FLAIR_URL`. Without either flag, `disable` uses `FLAIR_URL` if set.
  A remote command requires `--admin-pass` or `--admin-pass-file`. The guard
  checks the HTTP/operations pair. The command POST goes to the approved
  served HTTP origin. The `disable` fallback uses the operations endpoint
  directly, outside that guard.
  An unparseable target appears as `<unparseable URL>`. A local pair-proof
  failure names the selected operations port.
- Disable sets the principal's `status` to `deactivated`; enable sets it to
  `active`. Both update its `updatedAt` and nothing else: the principal's
  memories and its login mapping stay. From the command endpoint, only a typed
  `404` with `{"error":"agent_not_found"}` is reported as `no principal <id>`;
  the `disable` fallback reports it for an empty lookup array.
- Outcomes. A remote command can also print one `Notice:` line naming the
  destination origin its explicit credential is sent to; that notice is not one
  of the result lines below.
  - **Proven refusal:** a refusal from a recognized (status, code) pair for that
    command prints `Error: <verb> refused for <id> on <instance>:
    <code>; no change was made`, and exits 1. A `404 agent_not_found` reads
    `no principal <id> on <instance>`. The recognized `401 authentication
    required` pair on `enable` adds the self-lockout remedy.
  - **Success:** for `enable`, `disable` and `promote`, the success line appears
    only after the server acknowledges exactly this id and returns the stored
    field the command requested with a parseable timestamp. For `recheck`, it
    appears after an answer that names the matching id and carries a boolean
    fence verdict.
  - **Untyped 404/405, `disable` only:** an untyped `404`/`405`, such as
    an HTML 404 or an empty 405, permits fallback to the operations API. It
    prints one warning on stderr: `warning: <instance> answered the
    AgentAdminMutation command with an untyped HTTP <status>; fell back to the
    operations API without the server's Agent write lock: <outcome>`, where the
    outcome is `deactivation written and confirmed`, `write attempted, not
    confirmed`, or `no update attempted (lookup failed)`. Exit 0 requires a
    verified operations-API acknowledgement and an independent read-back
    showing `deactivated`. There is no success line.
    The HTTP status establishes neither that the route is absent nor the
    server's age. A timeout, a `5xx`, a redirect or an error envelope does
    not trigger fallback. On an untyped 404/405, `enable` and `promote` refuse
    and say to upgrade the instance if it does not serve the command.
    `recheck` reports the unconfirmed outcome.
  - **Not confirmed:** a write that receives `503 agent_busy`, for example,
    reports `outcome not confirmed` and exits 1. Use the printed
    `flair principal recheck` command for the selected instance. It names a
    remote target with `--instance <origin>` and a local one with
    `--ops-port <port>`, then the administrator with `--admin-user` and the
    password file with `--admin-pass-file '<path>'`. Put the path of that
    administrator's password file in place of `<path>`. If
    `recheck` receives `503 agent_busy`, retry it or inspect the principal.
  - **The excluded 503 pairs:** `agent_busy`, `agent_lookup_failed` and
    `agent_write_unavailable` are unconfirmed outcomes, not "no change was
    made", because each has a server site after a write was staged or
    committed. A server-confirmed unknown write outcome (`503
    write_outcome_unknown`) is reported the same way. The fence
    behind it is worker-local: it permits status writes and removal, blocks
    promotion and key registration, can disappear when that worker terminates,
    and is cleared when a recheck on that worker reads the matching row,
    whether or not its answer then reaches the CLI. Failing to confirm an answer
    does not by itself create one.
- An ordinary `PATCH /Agent/<id>` decides under the same per-id lock the
  administrator commands take: the caller's verdict is resolved once before
  the lock, the row is read again inside a transaction the handler owns, and
  the staged write applies only to that row, and only when it is newer than
  what is stored. A caller admitted as an administrator from its own stored row
  must still be an active administrator on that fresh row to change its own
  admin status or write its own `status`, so its PATCH neither restores an
  admin role that was removed nor undoes a deactivation that committed while it
  waited. A grant that commits while a non-administrator waits adds no rights.
  The authority over another principal's row is not decided again: an
  administrator who is deactivated or demoted while its PATCH of another
  principal's row waits for the lock still writes that row. Of two changes of
  the same field made under this lock, the one that takes the lock last stands,
  whichever request arrived first.
  `503 agent_busy`, `503 agent_lock_unavailable`, `503 write_outcome_unknown`,
  `409 stored_row_changed`, `500 stored_row_lookup_failed` (the row could not be
  read under the lock) and `500 agent_write_not_applied` are the answers
  these checks give; the lock is held until the write has settled.
  An administrator's PATCH that creates a row for an id that was deleted earlier
  can answer `409 stored_row_changed` when Harper removes the deleted entry
  between the read and the commit; the same PATCH sent again stores it.
- `PUT /Agent/<id>`, the home stamp (`flair agent stamp-home --apply`) and the
  principal write-back decide under the same lock, on a row read there, and can
  give the same answers. On a fenced id an administrator's PUT is admitted; a
  trusted in-process PUT, the home stamp and the write-back are refused with
  `503 write_outcome_unknown`. A caller admitted as an
  administrator from its own stored row that writes that same row must still be
  an active administrator on the row read under the lock, or the request is
  refused 403; the authority over another principal's row is not decided again.
  A `PUT /Agent/` with a list writes its elements one at a time, and each
  element is stored or refused on its own: a refused element answers the request
  with its refusal and the others are stored. An element whose id has no record,
  or is outside the agent-id rule, is not stored either, and the request can
  still answer 200.
- The lock covers one Harper process. Each node of a cluster has its own, so it
  does not order the writes of two nodes. `POST /Agent`, `POST /AgentSeed`, a
  `jwt-bearer` grant that creates a principal, the operations API and a
  federation merge write without it. `DELETE /Agent/<id>` and key registration
  take it, with an administrator's priority and the hold limit. An
  administrator's DELETE is
  admitted on a fenced id; a registration is refused there until
  `flair principal recheck <id>` reads a stored record or the server restarts.
  A federation merge checks the stored row at its commit instead, for every
  table it syncs except Presence: it writes a record only over the row it read.
  When that row changed, the merge decides the record once more on the row
  stored now, and the later `updatedAt` stands. It starts this second decision
  only in the first 5 seconds of its work on the record. When the row changed
  again, or was removed, the record is skipped as `merge_target_changed`; a
  removed row is not created again by that decision.
- When a change made without the lock commits between the read and the
  commit of a PATCH, a PUT, a home stamp or a write-back, that request answers
  `409 stored_row_changed`, or `503 agent_busy` when it has held the lock for
  too long, and the change stands. A change made without the lock, other than a
  federation merge's, can still be lost under one of these four when it started
  before that request and commits after it, and both write the same field; a PUT
  writes every field.
- In the `AgentAdminMutation` handler, a request needs credential evidence in
  `Authorization`: a `Basic` value or a `TPS-Ed25519` signed request. A request
  carrying neither answers `401 authentication required` before any row is
  read. The handler then resolves the caller's principal policy, a resolution
  that may itself read a row; a refusal it returns (a `403` or `503` with its
  own code) passes through unchanged. A caller the policy resolves as anonymous
  answers `401 authentication required`, any other caller that is not an
  administrator answers `403 forbidden`, and only an administrator proceeds.
  If policy resolution succeeds, a deactivated principal's Basic credential
  resolves to anonymous, so
  running `flair principal enable` as that principal answers `401` and prints
  the self-enable line: run it as a different eligible administrator. A valid
  credential or a correctly signed request alone does not establish
  eligibility, and a policy `403` or `503` is not that refusal and gets no
  self-enable line.
- Flair reads the principal's status on every `tools/call` for a known tool, and
  refuses those calls for a deactivated principal, including calls that carry a
  token issued before the change:

  ```json
  {"jsonrpc":"2.0","id":1,"error":{"code":-32001,"message":"forbidden: principal 'alice' is deactivated, so this token can no longer call tools. An operator must reactivate the principal (set its status to \"active\") to restore access."}}
  ```

- The same status refuses the principal's Ed25519-signed requests with HTTP
  401 `{"error":"principal_deactivated"}`.
- Disabling does not revoke OAuth tokens: they stay valid until they expire,
  and their tool calls are refused. Setting the status back to `active`
  restores access for tokens that are still valid. `flair principal enable`
  sets the status to `active`.

To close `/mcp` for everyone, unset `FLAIR_MCP_OAUTH` in the instance's
environment (or set it to `0`) and restart the instance; `flair mcp disable`
asks you to confirm the variable is unset, then sends the restart through the
instance's operations API.

## Check who you are

Call the `bootstrap` tool. Its structured result carries `agentId`, the
principal Flair resolved you to, and `scope`:

```json
"agentId": "alice",
"scope": { "agentId": "alice", "isAdmin": false, "reads": "own-and-org-non-private" }
```

If `agentId` is not the principal you expected, your login maps to a different
one (for example, one that just-in-time provisioning created); map it with
`flair mcp enable`. The stdio adapter's `bootstrap` returns text instead; an
agent can run `flair bootstrap --agent <id> --json` and read the same two
fields.

## Worked examples

The examples use placeholders: the instance `https://flair.example.com`, the
GitHub logins `alice`, `carol` and `dave`, the bot `bob-the-bot`, and another
MCP server at `https://mcp.acme.example`. `$TARGET_ADMIN_PASS` holds the
instance's admin password.

### People

#### 1. One person, one app: alice connects Claude

**Goal:** alice uses Claude with her hosted Flair, signs in with GitHub login
`alice`, and acts as principal `alice`.

Create a GitHub OAuth app whose callback URL is
`https://flair.example.com/oauth/github/callback` (the command prints this URL
too). The command stages `OAUTH_GITHUB_CLIENT_ID`, `OAUTH_GITHUB_CLIENT_SECRET`
and `OAUTH_GITHUB_REDIRECT_URI=<public-origin>/oauth` using `--issuer`
(default: `--instance`). Then run:

```bash
flair mcp enable \
  --instance https://flair.example.com \
  --idp-subject alice \
  --principal alice \
  --admin-pass "$TARGET_ADMIN_PASS"
```

When it finishes, it prints each step it ran, marked ✓ or ✗. The steps that
act:

- `idp-credentials` checks that the OAuth app's client id and secret are
  present; in a terminal, the command prompts for them before the steps run.
- `secrets-provisioning` always stages the secrets the instance needs in a local
  `0600` file. Without `--secrets-mechanism`, when the instance reports that it
  supports Harper's env-secrets, the step also attempts to push each secret, then
  reads back the stored row's `name` and `processEnv` flag (not the value). If
  a push fails, or its row cannot be read back or does not show `processEnv` as
  true, the step names the variables that failed and gives the staged-file
  instructions instead.
- `identity-mapping` writes the credential for `alice` and reads the login's
  credentials back (see [One mapping per login](#one-mapping-per-login)). The
  command then asks you to confirm that the secrets are applied to the instance
  (or takes `--confirm-secrets-applied`).
- `local-config-update` takes the first `config.yaml` it finds, in the current
  directory and then in `~/.flair/`, on the machine you run it on, and sets
  `mcp.enabled` to `${FLAIR_MCP_OAUTH}` when that file has the
  `'@harperfast/oauth'` → `mcp` block. When there is no such file or block, or
  the write fails, the step is marked failed and the command continues.
- `restart` sends a restart through the instance's operations API,
  `verify-restart` waits up to 30 seconds for a new process ID, and
  `self-verify` checks the published metadata; any of the three can fail the
  run.

On success it ends with:

```
✓ The OAuth metadata check passed. The /mcp route itself was not probed.

claude.ai → Settings → Connectors → Add custom connector
  URL: https://flair.example.com/mcp
  (no client ID to enter — Claude presents its own Client ID Metadata Document URL automatically)
```

On a `*.harperfabric.com` instance, the command checks the target's OAuth
metadata after confirmation. If that check passes, the command
reaches its `fabric-operator-deploy` step and checks whether the public `/mcp`
OAuth surface already passes self-verify. If it does, the command
finishes there and prints the same connector details. If it does not, the run
stops at that step with instructions: apply the staged secrets, which include
`FLAIR_MCP_OAUTH=true`, to the instance's environment (when this run already
pushed them to the instance, the step says so and only asks for the restart),
restart the instance, then run `flair mcp enable` again with the same options
plus `--confirm-secrets-applied`. That run checks again and finishes once
self-verify passes. If the public origin cannot be reached, the step lists
checks to run instead of the activation instructions. At any point,
`flair mcp status --instance https://flair.example.com` reports whether the
surface answers.

**Check:** in Claude, `bootstrap` returns `"agentId": "alice"` and
`"isAdmin": false` in `scope`.
**Revoke:** `flair principal disable alice` on the Flair host. The command handler writes under the server's Agent write lock. On a server that answers `POST /AgentAdminMutation` with an untyped 404/405, `disable` prints one warning and falls back to the operations API without the lock. Only its `deactivation written and confirmed` outcome exits 0: it needs a strict acknowledgement of the update and a read-back showing `deactivated`. Its `no update attempted (lookup failed)` outcome means the fallback did not attempt the update. Its `write attempted, not confirmed` outcome may already have taken effect: inspect the principal's stored status before acting. If `enable` receives an untyped 404/405, it refuses and suggests an upgrade. If a write prints a `flair principal recheck` command, run it for the selected instance. Revocation follows the stored `deactivated` status; verify it before relying on it.

#### 2. The same person, a second app: shared or separate

**Goal:** alice also uses Claude Code on her laptop, and decides whether it
shares her connector's memories.

- **Through `/mcp`: shared, with no command.** Add
  `https://flair.example.com/mcp` to Claude Code as a remote HTTP MCP server.
  Claude Code's `client_id` is on `claude.ai`, which the shipped list allows. The
  mapping is per login, not per app, so when alice signs in with GitHub login
  `alice`, Claude Code acts as `alice`.
- **Through the stdio adapter: separate unless linked.** Register an agent for
  the laptop (as in [example 4](#4-a-bot-on-another-host-signs-with-its-own-key),
  say `alice-laptop`) and set `FLAIR_URL=https://flair.example.com` and
  `FLAIR_AGENT_ID=alice-laptop` in the adapter's config. `alice-laptop` and
  `alice` are then two principals: each writes its own memories and reads the
  other's non-private ones, and, neither being an admin, neither reads the
  other's `private` memories. To make them one, map the login to the laptop
  agent:

  ```bash
  flair mcp enable \
    --instance https://flair.example.com \
    --idp-subject alice --principal alice-laptop \
    --secrets-mechanism env-file \
    --admin-pass "$TARGET_ADMIN_PASS"
  ```

  Answer `n` when asked whether the staged secrets are applied. When the
  `identity-mapping` step shows ✓, its output says `re-pointed`. The
  connector's `bootstrap` then shows which principal it resolves to; it should
  be `"agentId": "alice-laptop"`. Memories already written as `alice` stay with
  `alice`.

**How to choose:** use one principal when both apps should see the same private
memories. Keep two when you want to revoke or audit them separately.

**Check:** `bootstrap` in each app returns the `agentId` you chose.
**Revoke:** `flair principal disable` for the principal you want to stop. The command handler writes under the server's Agent write lock. On a server that answers `POST /AgentAdminMutation` with an untyped 404/405, `disable` prints one warning and falls back to the operations API without the lock. Only its `deactivation written and confirmed` outcome exits 0: it needs a strict acknowledgement of the update and a read-back showing `deactivated`. Its `no update attempted (lookup failed)` outcome means the fallback did not attempt the update. Its `write attempted, not confirmed` outcome may already have taken effect: inspect the principal's stored status before acting. If `enable` receives an untyped 404/405, it refuses and suggests an upgrade. If a write prints a `flair principal recheck` command, run it for the selected instance. Revocation follows the stored `deactivated` status; verify it before relying on it.

#### 3. A small team, and someone leaves

**Goal:** alice, carol and dave each connect as their own principal. Later, dave
leaves.

Map alice as in example 1. Map each of the others on the running instance:

```bash
flair mcp enable \
  --instance https://flair.example.com \
  --idp-subject carol --principal carol \
  --secrets-mechanism env-file \
  --admin-pass "$TARGET_ADMIN_PASS"
```

Answer `n` when asked whether the staged secrets are applied; the
`identity-mapping` step has run by then (see
[Map a person to a principal](#map-a-person-to-a-principal)).
Repeat for `dave`. Each of them reads their own memories and the others'
non-private ones.

**Check:** `bootstrap` returns `"agentId": "carol"` for carol and
`"agentId": "dave"` for dave.

**Revoke:** when dave leaves, run `flair principal disable dave` on the Flair
host. The command handler writes under the server's Agent write lock. On a server that answers `POST /AgentAdminMutation` with an untyped 404/405, `disable` prints one warning and falls back to the operations API without the lock. Only its `deactivation written and confirmed` outcome exits 0: it needs a strict acknowledgement of the update and a read-back showing `deactivated`. Its `no update attempted (lookup failed)` outcome means the fallback did not attempt the update. Its `write attempted, not confirmed` outcome may already have taken effect: inspect the principal's stored status before acting. If `enable` receives an untyped 404/405, it refuses and suggests an upgrade. If a write prints a `flair principal recheck` command, run it for the selected instance. Revocation follows the stored `deactivated` status; verify it before relying on it. His app may still hold an access token that passes the OAuth check until
it expires, but his next `tools/call` for a known tool gets:

```json
{"jsonrpc":"2.0","id":1,"error":{"code":-32001,"message":"forbidden: principal 'dave' is deactivated, so this token can no longer call tools. An operator must reactivate the principal (set its status to \"active\") to restore access."}}
```

His memories stay, and those that are not `private` stay readable by alice and
carol.

### Bots

When registering an agent locally or on a running remote instance, `flair init`
requests bootstrap. A populated roster refuses bootstrap. A re-run skips
registration and continues when the stored kind may act and the stored public key
(hex, base64 or base64url) is the one derived from the local raw 32-byte seed.
Use `flair agent add` to add an agent to an instance that already has one.

#### 4. A bot on another host signs with its own key

**Goal:** `bob-the-bot` runs on its own server and uses Flair with an Ed25519
key, the default for agents.

Run this on the bot's host, so that the private key is created where it is used:

```bash
flair agent add bob-the-bot \
  --target https://flair.example.com \
  --admin-pass-file ./target-admin-pass
```

Use an explicit admin password or a password file with mode `0600`.
Remote creation requires the served HTTPS origin without a path prefix (`--target` or `FLAIR_TARGET`).
The preliminary lookup uses the operations API on the same host, by default
port 9925 for HTTPS on 443. <!-- docs-freshness-allow: hosted operations API port, not the data port -->
`--ops-target` or `FLAIR_OPS_TARGET` can override that HTTPS endpoint.
An operations URL alone is refused before lookup.

For local `agent add` and `principal add`, a Docker published port or an
`ssh -L` tunnel can prevent listener verification. Run the command where
Harper runs, inside its container if applicable.

If the lookup finds no row, `agent add` attempts `prepare` on the served
origin at `POST /AgentAdminMutation`. An untyped 404 or 405, or a 400 with
`invalid_agent_command`, prompts an upgrade before key creation or mutation.
After successful preparation it attempts to create or reuse `~/.flair/keys/bob-the-bot.key`.
New POSIX private keys use mode `0600`. Reused private keys may have another owner-only mode.
If key handling succeeds, it attempts `insertAgent` on the same resource. On success it prints

```
✅ Agent 'bob-the-bot' (bob-the-bot) registered (ops: <operations API URL>)
```

If a well-formed Agent record with that id already exists, the command stops
before it writes a key file or an insert. It exits with an error that names
the id and tells you to run `flair agent rotate-key <id>` on the Flair host
(that command talks only to the local operations API and writes the
replacement private key on that host). An unreadable row, including one whose
`name` is missing or not a string, exits with "could not read" and does not
name that remedy. For a well-formed row the other remedy is
`flair agent remove <id>` and then `flair agent add` again.
`flair agent remove` tries to delete that agent's Memory and Soul rows as
well as the Agent row, on an instance whose server has the `remove` command. On
a paired instance, read [what a removal does
there](federation.md#removing-or-disabling-an-agent-on-a-paired-instance) first.
An adapter on another machine still loads the previous
key until the new private key file is on that signing host. `FLAIR_KEY_PATH`
only names a path on the host where the adapter runs. Point it at that
local file when the key is not in the default location, then restart the
adapter. Registration requires a confirmed insert and a returned public key
matching the local key. Requests signed with a key that
does not match the stored one still get `invalid_signature` (below).

Configure the stdio adapter (`@tpsdev-ai/flair-mcp`) on the bot's host with
`FLAIR_URL=https://flair.example.com` and `FLAIR_AGENT_ID=bob-the-bot`. With
`FLAIR_KEY_PATH` and `FLAIR_KEY_DIR` unset, it looks for the key at
`~/.flair/keys/bob-the-bot.key` and, when it finds it, signs each request it
sends to Flair with it:

```
Authorization: TPS-Ed25519 bob-the-bot:<unix-ms>:<nonce>:<base64 signature>
```

The signature is Ed25519 over `bob-the-bot:<unix-ms>:<nonce>:<METHOD>:<path>`,
where the path includes any query string. By default the timestamp must be
within 30 seconds of the server's clock, and a nonce is accepted once. A request
refused by these checks gets HTTP 401:

| Situation | Body |
|---|---|
| No Agent record with that id | `{"error":"unknown_agent"}` |
| Registered id, signed with a key that is not its registered key | `{"error":"invalid_signature"}` |
| Principal deactivated | `{"error":"principal_deactivated"}` |
| Timestamp outside the window | `{"error":"timestamp_out_of_window"}` |

**Check:** `flair bootstrap --agent bob-the-bot --url https://flair.example.com --json`
and read `agentId` and `scope`.
**Revoke:** `flair principal disable bob-the-bot` on the Flair host. The command
handler writes under the server's Agent write lock.
On a server that answers `POST /AgentAdminMutation` with an untyped 404/405,
`disable` prints one warning and falls back to the operations API without the
lock. Only its `deactivation written and confirmed` outcome exits 0: it needs a
strict acknowledgement of the update and a read-back showing `deactivated`. Its
`no update attempted (lookup failed)` outcome means the fallback did not
attempt the update. Its `write attempted, not confirmed` outcome may already
have taken effect: inspect the principal's stored status before acting.
If `enable` receives an untyped 404/405, it refuses and suggests an upgrade. If a write
prints a `flair principal recheck` command, run it for the selected instance. Revocation follows the stored `deactivated` status;
verify it before relying on it. Once it is stored, the bot's next otherwise
valid request that is subject to the principal status check gets
`{"error":"principal_deactivated"}`. Flair ends non-admin
TPS-Ed25519 Memory and Soul feeds over SSE and WebSocket when principal status,
kind or agent account checks fail. A signed administrator's Memory and Soul
feeds end when it is no longer an administrator.

`flair agent remove bob-the-bot`, also run on the Flair host, prepares the
removal on `POST /AgentAdminMutation` before the prompt and again after it, so
the instance must run a server that has the `remove` command: an older server's
refusal stops the command before anything is deleted. It scans the agent's
`Memory` and `Soul` rows, asks you to type `yes` (or takes `--force`), then:

- purges scanned `Memory` rows when present and confirms the purge receipt,
  deletes scanned `Soul` rows when present and checks each delete response,
  then re-scans `Soul` to confirm no rows for the agent remain before deleting
  the Agent record, and stops if a `MemoryHostSource` pointer row stamped
  with the agent's id points to a `Memory` row that is no longer stored;
- sends a version-bound `remove` for the `Agent` record, and stops with an
  error naming the phase if the server refuses it or does not confirm it;
- unless you pass `--keep-keys`, attempts to delete the agent's key files
  (private, public, `.bak`, `<key>.bak.<UTC timestamp>` backups and
  `.<agentId>.key.tmp-<hex>` staging keys) from the keys directory on the machine
  it runs on, ignoring any failure;
- prints `Removed N key file(s).` (with `--keep-keys`,
  `Key files preserved (--keep-keys).`) and then
  `✅ Agent 'bob-the-bot' removed successfully`.

Rows the agent owns in other tables, such as its workspace state, are left in
place.

The removal applies to the instance the command runs on. When that instance is
paired, the command names the paired instances before the prompt, also with
`--force`. A paired instance that still has the agent and syncs to this one can
create it here again: when the agent's record changes there, or when that sync
starts again from an older point. If the id must never sign in here again, use
`flair principal disable` instead (with `--ops-port` where `FLAIR_URL` is set).
To remove the agent for good, remove it on
every paired instance too. See [removing or disabling an agent on a paired
instance](federation.md#removing-or-disabling-an-agent-on-a-paired-instance).

`flair restore` creates a removed agent again when the archive holds it, with
its archived public key, and writes its Memory and Soul rows (see
[restore](standalone-local.md#backup--restore)). An agent that is still there
and deactivated stays deactivated, also when the archive was written before
`flair principal disable`.

The command also cleans up an id whose `Agent` record is already gone. That
state is normal: on the server, `flair mcp revoke` deletes the record only, and
another administrator can delete the record while a removal runs. The command
says that no `Agent` row exists, how many `Memory` and `Soul` rows carry the id
and which key files it will delete, and asks for the same confirmation. It then
runs the purge, the `Soul` deletes and the pointer check above with no `remove`,
deletes the key files (unless `--keep-keys`), and prints `The rows left for
'<id>' were deleted; it had no Agent row.` It reads again that there is no
record before the purge, before the `Soul` deletes and before the key files, and
stops if one exists by then. It does not see a record created between one of
these reads and the delete that follows it.

If no `Memory`, `Soul` or pointer row is left either, it deletes nothing, prints
`no agent '<id>' exists; nothing was deleted.` and exits 1. Without
`--keep-keys` it also names the key files that are still there. For an id
outside the agent-id rule the command does not look for key files.

#### 5. A bot reaches another OAuth-protected MCP server as itself

**Goal:** `bob-the-bot` calls the MCP server at `https://mcp.acme.example`
without a person signing in, using its Flair key as its client credential
(`client_credentials` with `private_key_jwt`).

When `FLAIR_MCP_ISSUER` or `FLAIR_PUBLIC_URL` is set, Flair publishes a Client
ID Metadata Document at `/MCPClientMetadata/<agent-id>` for an agent whose record
holds an Ed25519 public key (64 hex characters, or base64 that decodes to 32
bytes). With `FLAIR_MCP_ISSUER=https://flair.example.com`, the document for
`bob-the-bot` is served at
`https://flair.example.com/MCPClientMetadata/bob-the-bot`:

```json
{
  "client_id": "https://flair.example.com/MCPClientMetadata/bob-the-bot",
  "client_name": "bob-the-bot",
  "jwks": { "keys": [ { "kty": "OKP", "crv": "Ed25519", "x": "<public key>", "kid": "bob-the-bot" } ] },
  "token_endpoint_auth_method": "private_key_jwt",
  "grant_types": ["client_credentials"],
  "scope": "memory:read memory:write principal:read"
}
```

`flair mcp grant <name>` creates such an agent record, with a new key pair,
through the server's administrator command. On a server that does not have that
command the grant refuses with the upgrade sentence and writes no key file.
Create the first agent before the first grant: a machine client counts as an
agent record, and once one exists the server refuses the first-agent setup of
`flair init --agent-id <id>` (`flair agent add` still works).

With neither variable set, the path answers HTTP 501 (`mcp_issuer_not_configured`).
For an unknown agent, or one with no public key, it answers HTTP 404
(`agent_not_found_or_no_key`). For a record whose public key does not decode to
32 bytes, it answers HTTP 500 (`invalid_agent_key`).

The other server's authorization server must allow this. If it runs
`@harperfast/oauth` 2.5.0, that includes `mcp.clientCredentials.enabled: true`
and `flair.example.com` in its `clientIdMetadataDocuments.allowedHosts`.

On the bot's host, mint a token:

```bash
flair mcp token --agent-id bob-the-bot \
  --client-id https://flair.example.com/MCPClientMetadata/bob-the-bot \
  --token-endpoint https://mcp.acme.example/oauth/mcp/token \
  --resource https://mcp.acme.example/mcp
```

It signs an EdDSA assertion with `iss` and `sub` set to the `client_id`, `aud`
set to the token endpoint, and a lifetime of at most 60 seconds, then sends the
token request. On success it prints
`access_token minted (<token type>, expires_in=<seconds>s):` followed by the
token, which the bot sends as `Authorization: Bearer <token>` to
`https://mcp.acme.example/mcp`. A `@harperfast/oauth` 2.5.0 server issues these
tokens for 300 seconds by default and no refresh token; mint another when it
expires.

Flair's own authorization server does not issue these tokens with the shipped
`config.yaml`, which has no `clientCredentials` block: it answers
`unsupported_grant_type`. This path is for reaching other servers.

**Check:** add `--dry-run` to sign the assertion and print its claims without
sending it, and fetch the metadata URL to see the published key.
**Revoke:** the other server's operator can remove `flair.example.com` from its
list. On Flair, the document remains served for a deactivated agent whose record
holds a valid Ed25519 public key, so `flair principal disable` does not withdraw
it. When `flair agent remove bob-the-bot` deletes the `Agent` record (on an
instance whose server has the `remove` command), the path answers 404. An authorization server that fetched the document earlier can keep
using its cached copy until that copy expires.

When a machine client calls Flair's own `/mcp` surface with tokens whose subject
is linked to its agent (`flair principal link`), `flair principal disable
bob-the-bot` stops its tool calls, with a token it already holds and with a newly
minted one. An authorization server can still mint such tokens; the `/mcp`
surface refuses them. A token whose subject is linked to another agent, or to one
the server provisioned for that subject, is not stopped by it.

`flair mcp revoke bob-the-bot` removes the agent record of a client that
`flair mcp grant` created, then its local key files (unless `--keep-keys`) and
its manifest entry. It leaves the agent's `Memory` and `Soul` rows in place: to
delete those too, run `flair agent remove bob-the-bot` first. Revoke then finds
no record, and finishes the local cleanup only if the instance publishes the
issuer the client was granted with. That comparison is by issuer alone, so give
every instance its own. If the server is too old for the `remove`
command, revoke refuses with the upgrade sentence and the client stays active;
until the upgrade, `flair principal disable bob-the-bot` stops the tool calls
described above.

#### 6. A bot and a person using the same app

**Goal:** alice runs Claude Code herself, and a nightly job runs Claude Code on a
build server. The job gets its own principal.

Register the job's agent as in example 4 and set
`FLAIR_URL=https://flair.example.com` and `FLAIR_AGENT_ID=bob-the-bot` in the
build server's MCP config. Do not copy alice's key to the server or set
`FLAIR_AGENT_ID=alice` there.

Why a separate principal:

- **Attribution.** The job's writes carry `bob-the-bot`. As a non-admin agent,
  it cannot write a memory owned by `alice`.
- **Privacy.** alice's `private` memories are not returned to `bob-the-bot`, and
  the bot's `private` memories are not returned to alice (neither is an admin).
  Non-private memories are readable by both. A `memory_store` without a
  `visibility` and with the default `standard` durability is `private`.
- **Revocation.** `flair principal disable bob-the-bot` gets the job's requests
  refused and leaves alice working. The command handler writes under the server's Agent write lock. On a server that answers `POST /AgentAdminMutation` with an untyped 404/405, `disable` prints one warning and falls back to the operations API without the lock. Only its `deactivation written and confirmed` outcome exits 0: it needs a strict acknowledgement of the update and a read-back showing `deactivated`. Its `no update attempted (lookup failed)` outcome means the fallback did not attempt the update. Its `write attempted, not confirmed` outcome may already have taken effect: inspect the principal's stored status before acting. If `enable` receives an untyped 404/405, it refuses and suggests an upgrade. If a write prints a `flair principal recheck` command, run it for the selected instance. Revocation follows the stored `deactivated` status; verify it before relying on it. A job that runs as `alice` cannot be cut
  off without cutting off alice too.

What the bot reads follows [What they can touch](#3-what-they-can-touch): its
own memories and other agents' non-private ones. `flair grant` does not narrow
that, because reads do not consult memory grants.

**Check:** `flair bootstrap --agent bob-the-bot --url https://flair.example.com --json`
on the build server returns `"agentId": "bob-the-bot"` and `"isAdmin": false`
in `scope`.
**Revoke:** `flair principal disable bob-the-bot` on the Flair host. The command handler writes under the server's Agent write lock. On a server that answers `POST /AgentAdminMutation` with an untyped 404/405, `disable` prints one warning and falls back to the operations API without the lock. Only its `deactivation written and confirmed` outcome exits 0: it needs a strict acknowledgement of the update and a read-back showing `deactivated`. Its `no update attempted (lookup failed)` outcome means the fallback did not attempt the update. Its `write attempted, not confirmed` outcome may already have taken effect: inspect the principal's stored status before acting. If `enable` receives an untyped 404/405, it refuses and suggests an upgrade. If a write prints a `flair principal recheck` command, run it for the selected instance. Revocation follows the stored `deactivated` status; verify it before relying on it.
