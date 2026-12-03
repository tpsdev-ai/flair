# @tpsdev-ai/flair-client

Lightweight client for [Flair](https://tps.dev/#flair) — identity, memory, and soul for AI agents.

Zero heavy dependencies. Just Ed25519 auth + HTTP. Works with any Flair instance, local or remote.

Use **0.18.0 or newer**. Older clients silently drop writes (including against another agent's shared memories); a server upgrade does not fix that. Current `FlairClient` sends `X-Flair-Client` so the server can refuse a declared library older than 0.18.0. See [troubleshooting](../../docs/troubleshooting.md#pre-0180-flair-client--flair-mcp-silently-drops-writes).

## Install

```bash
npm install @tpsdev-ai/flair-client
```

## Quick Start

```ts
import { FlairClient } from '@tpsdev-ai/flair-client'

const flair = new FlairClient({
  url: 'http://localhost:19926',   // or remote: https://flair.example.com
  agentId: 'my-agent',
  // keyPath auto-resolved from ~/.flair/keys/my-agent.key
})

// Write a memory
await flair.memory.write('Harper v5 sandbox blocks bare imports')

// Search by meaning
const results = await flair.memory.search('native module loading issues')
// → [{ content: 'Harper v5 sandbox blocks bare imports', score: 0.72, ... }]

// Cold-start bootstrap (soul + recent memories)
const ctx = await flair.bootstrap({ maxTokens: 4000 })
console.log(ctx.context) // formatted context block
```

## Memory API

```ts
// Write with options
await flair.memory.write('deploy procedure changed', {
  type: 'decision',
  durability: 'persistent',
  tags: ['ops', 'deploy'],
})

// Get by ID
const mem = await flair.memory.get('my-agent-1234567890')

// List recent
const recent = await flair.memory.list({ limit: 10 })

// Delete
await flair.memory.delete('my-agent-1234567890')
```

## Attributing a memory to a host object

`memory.write()` accepts an optional `hostSource` — a pointer to the host
object the writer claims as the memory's source (a run, a launch, a turn):

```ts
await flair.memory.write('deploy procedure changed', {
  hostSource: { host: 'openclaw', kind: 'run', id: 'run-1a2b3c4d' },
  hostSourceScope: 'record',   // opt the pointer into the record's own read scope
  sessionId: 'sess-42',
})
```

The server validates the pointer (a closed `host`/`kind` set, an `id` grammar,
an https `url`) and refuses an invalid one with a named error. It stores the
pointer on its own and joins it back into `get()`, `search()` and `list()`
results for a reader allowed to see it: those results carry `hostSource` (or the
string `"withheld"`) and `sessionId`; `get()` and `list()` also carry
`provenance`, and `search()` also carries the record's `author`. The pointer is
author-only unless the write opts it into the record's own read scope with
`hostSourceScope: "record"`.

A `hostSource` is the writer's unverified claim about an external source, stored
with the writer's authenticated agent id; Flair does not verify it. A `hostSource`
written with admin Basic auth (not an agent's Ed25519 signature) is stored with
no author and is never shown to any reader.

`formatAuthorAttribution(author, readerAgentId)` and `formatHostSourceCitation(value)`
render those fields for a model-facing surface, returning a checked value, a fixed marker or null.

## Soul API

Soul writes require operator credentials. `flair.soul.set(...)` signs with
Ed25519 and now returns 403, including for admin-agent keys. Read is unchanged.

```ts
const role = await flair.soul.get('role')
const entries = await flair.soul.list()
```

Write Soul with the CLI (`--admin-pass` / `--admin-pass-file`) or operator REST
(Harper administrator Basic):

```bash
flair soul set --agent my-agent --key role --value "Security reviewer" --admin-pass-file ~/.flair/admin-pass
```

## Auth

Flair uses Ed25519 signatures. The client auto-discovers your key from:

1. `keyPath` option (explicit)
2. `FLAIR_KEY_DIR` env + `{agentId}.key`
3. `~/.flair/keys/{agentId}.key`
4. `~/.tps/secrets/flair/{agentId}-priv.key`

`loadPrivateKey(path)` remains synchronous; `loadPrivateKeyBounded(path)` returns a Promise and caps the file read for callers with a deadline.

Generate a key with the Flair CLI:

```bash
npm install -g @tpsdev-ai/flair
flair init && flair agent add my-agent
```

## Use with Claude Code

Add to your `CLAUDE.md`:

```markdown
## Memory (Flair)
You have persistent memory. Use it.
- Bootstrap on start: `npx @tpsdev-ai/flair-client bootstrap --agent $AGENT_ID`
- Store lessons: `npx @tpsdev-ai/flair-client write --agent $AGENT_ID "what you learned"`
- Search: `npx @tpsdev-ai/flair-client search --agent $AGENT_ID "your query"`
```

Or use the Flair CLI directly:

```markdown
## Memory (Flair)
- `flair memory search --agent my-agent -q "your query"`
- `flair memory add --agent my-agent --content "what to remember"`
- `flair memory list --agent my-agent --limit 20`
```

## Configuration

| Option | Env | Default | Description |
|--------|-----|---------|-------------|
| `url` | `FLAIR_URL` | `http://localhost:19926` | Flair server URL |
| `agentId` | `FLAIR_AGENT_ID` | — | Agent identifier |
| `keyPath` | `FLAIR_KEY_DIR` | auto-resolved | Private key path |
| `timeoutMs` | — | `10000` | Request timeout |

## License

[Apache 2.0](../../LICENSE)
