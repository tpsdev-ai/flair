# Search trace

The search trace records what a search saw: for each eligible agent search, the
candidate ids from the vector leg, the keyword leg and the fused list, plus the
ids the caller received. It is a recall-evaluation aid, off by default. Only
non-admin, agent-scoped searches with non-empty query text are traced; explain
and empty-query paths are not.

A line holds ids, filters and a keyed hash of the query, never the query text.
The query text goes to a separate file, truncated at the embedding input limit.

## Enabling

Both are needed:

- `FLAIR_SEARCH_TRACE=1` in the environment of the Flair process.
- the switch file `<dataDir>/search-trace.on`.

The environment variable is a prerequisite read from the Flair process's
environment. The switch is checked when a session starts and on every write.
Removing it stops records without a restart; a session that is still running
records again if the switch comes back inside the window. The writer never
creates, changes or removes the switch.

`<dataDir>` is the instance data directory: `$ROOTPATH` when it is set and not
empty, otherwise `~/.flair/data`.

## What is written, and where

Under `<dataDir>/search-trace/`:

- one line file per worker thread, holding ids, filters and metadata; ordinary
  line records omit the query field, and filters can repeat query text;
- one query file per worker thread, holding the (truncated) query text and its
  hash;
- the key file, `hmac-key`, 32 bytes, shared by all workers.

Files are created owner-only (0600, directory 0700, subject to umask). Output
files are created on the first successful write. Use a local filesystem only:
never put `search-trace` on a network mount. The data directory must not be
writable by group or others.

## The window

The switch opens a window. It closes `FLAIR_SEARCH_TRACE_WINDOW_HOURS` hours
(default 168, one week) after the switch's modification time, or as soon as
that time is more than five minutes ahead of the clock. A value that is not a
positive safe integer of hours means the default.

A switch exactly 168 hours old is still inside the window, and so is one
exactly five minutes ahead; past either endpoint it is absent. The window is
checked when a pair is admitted; a pair already admitted may finish.

Outside the window the switch counts as absent: nothing is written, and no
file or directory is created or removed. Touching the switch re-opens the
window for workers that are still running the trace, so a touch is all it takes
to extend a capture.

## The limits

Two settings, read from the Flair process's environment, bound the trace:

- `FLAIR_SEARCH_TRACE_MAX_BYTES` — the per-file limit, default 64 MiB. A worker
  stops writing a file at that size and appends one marker line.
- `FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES` — the total threshold for admitting a
  new session, default 2 GiB.

The total is checked once per worker, before its first output; a worker that
has created an output keeps writing until its per-file caps. A worker that has
not created an output yet adds up the regular files in `search-trace`. At or
over the threshold it refuses: one line on stderr names the path and the rule,
and the worker writes no key, no output and no marker. A non-regular direct
child of `search-trace` is refused. A worker refused at the threshold stays
stopped until Flair restarts.

With fixed settings and no other writer, the directory stays within max(the
total when tracing starts, the threshold) plus, for each admitted worker, 2 x
(per-file cap + one marker line), plus key files. Several workers can be
admitted at the same moment. Falling below the threshold lets a new worker
qualify; it does not resume a refused one.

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

The trace trusts the process user. Symbolic links at the switch and the trace
directory are refused, and only output files must have exactly one link; a
hard-linked switch and the published key are accepted. A concurrent change by
the same user, and a hard link made to an output file afterwards, are outside
what it guards.
