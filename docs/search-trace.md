# Search trace

The search trace records what a search saw: for each agent-scoped search, the
candidate ids from the vector leg, the keyword leg and the fused list, plus the
ids the caller received. It is a recall-evaluation aid, off by default.

A line holds ids, filters and a keyed hash of the query, never the query text.
Query text goes to a separate file.

## Enabling

Both are needed, and both are read when the process starts:

- `FLAIR_SEARCH_TRACE=1` in the environment of the Flair process.
- the switch file `<dataDir>/search-trace.on`.

The switch is checked when a session starts and on every write. Removing it
stops records without a restart; a session that is still running records again
if the switch comes back inside the window. The writer never creates, changes
or removes the switch.

`<dataDir>` is the instance data directory: `$ROOTPATH` when set, otherwise
`~/.flair/data`.

## What is written, and where

Under `<dataDir>/search-trace/`:

- one line file per worker thread, holding ids, filters and metadata;
- one query file per worker thread, holding the query text and its hash;
- the key file, `hmac-key`, 32 bytes, shared by all workers.

Files are created owner-only (0600, directory 0700, subject to umask). Use a
local filesystem only: never put `search-trace` on a network mount. The data
directory must not be writable by group or others.

## The window

The switch opens a window. It closes `FLAIR_SEARCH_TRACE_WINDOW_HOURS` hours
(default 168, one week) after the switch was created or last touched, or as
soon as its time is more than five minutes ahead of the clock. A non-positive
or non-numeric value means the default.

Outside the window the switch counts as absent: nothing is written, and no
file or directory is created or removed. Touching the switch re-opens the
window for workers that are still running the trace, so a touch is all it takes
to extend a capture.

A worker stopped by its per-file limit or by a refusal stays stopped until the
process restarts; touching the switch does not restart it.

## The limits

Two start-time settings bound the trace:

- `FLAIR_SEARCH_TRACE_MAX_BYTES` — the per-file limit, default 64 MiB. A worker
  stops writing a file at that size and appends one marker line.
- `FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES` — the total threshold for admitting a
  new session, default 2 GiB.

A worker that has not created its outputs yet adds up the regular files in
`search-trace` before its first write. At or over the threshold it refuses: one
line on stderr names the path and the rule, and the worker writes no key, no
output and no marker. A worker that already has its files open is not checked
again; it stops at its per-file limit as usual.

The bound, as arithmetic:

```
total <= total threshold
       + 2 x (per-file limit + one marker line) x workers admitted while
         the total was under the threshold
       + the key files
```

On a cold start every worker is admitted, so with the defaults each worker adds
at most 2 x (64 MiB + one marker line), about 128 MiB, above the 2 GiB
threshold. Four workers reach about 2.5 GiB.

Once the total is at or over the threshold, touching the switch re-opens a
window in which a new worker writes nothing until files are removed from
`search-trace`.

## Stopping and removing

Removing `<dataDir>/search-trace.on` stops new records. It does not remove the
files already written, or any copy already taken.

To remove the trace:

1. Remove the switch.
2. Wait until nothing in `<dataDir>/search-trace` changes.
3. Check that `search-trace` is a real directory and not a link.
4. Remove it.

Never delete a link target. The writer refuses a link or alias it finds at a
path it checks, so a misdirected removal is the operator's risk, not one it can
catch.

## Exclusions

Flair's own snapshots, `flair backup`, the agent export and the migration
snapshot and export leave the trace out.

Host backup and sync tools are the operator's to configure: exclude
`search-trace/` before opening a window.

## Boundary

The trace trusts the process user. It refuses a link or alias that exists when
it checks a path; a concurrent change by the same user, and a hard link made to
a trace file afterwards, are outside what it guards.
