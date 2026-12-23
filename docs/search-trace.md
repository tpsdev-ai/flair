# Search trace

The search trace records what a search saw: for each eligible agent search, the
candidate ids from the vector leg, the keyword leg and the fused list, plus the
ids the caller received. It is a recall-evaluation aid, off by default. Only
non-admin, agent-scoped searches with non-empty query text are traced; buffered
entries can be dropped.

An ordinary line entry holds ids, filters and a keyed hash of the query. The
query text goes to a separate file, truncated at the embedding input limit.

## Enabling

Both are needed:

- `FLAIR_SEARCH_TRACE=1` in the environment of the Flair process.
- the switch file `<dataDir>/search-trace.on`.

The environment variable is a prerequisite read from the Flair process's
environment. The switch is checked when a session starts, when a search is
recorded, and when entries are flushed. Removing it stops records without a
restart; a session that is still running records again if the switch comes back
inside the window. If `search-trace` was removed, restart Flair before the
switch comes back. The writer never creates, changes or removes the switch.

`<dataDir>` is the instance data directory.

## What is written, and where

Under `<dataDir>/search-trace/`:

- up to one line file per worker thread, holding ids, filters and metadata;
  ordinary line records omit the query field, and filters can repeat query
  text;
- up to one query file per worker thread; an ordinary query entry holds a
  possibly truncated prefix of the query text and the keyed hash of the full
  query;
- the key file, `hmac-key`, 32 bytes; workers cache the published key and
  share it while the directory stays intact.

Files are created owner-only (0600, directory 0700, subject to umask). Output
files are created before the first append, so a failed first write can leave an
empty file or an error marker. Use a local filesystem only:
never put `search-trace` on a network mount. The data directory must not be
writable by group or others.

## The window

The switch opens a window. It closes when the switch's age exceeds
`FLAIR_SEARCH_TRACE_WINDOW_HOURS` hours (default 168, one week) past its
modification time, or as soon as that time is more than five minutes ahead of
the clock. A value that is not a positive safe integer of hours in decimal
digits means the default.

A switch exactly the configured age is still inside the window, and so is one
exactly five minutes ahead; past either endpoint it is absent. The window is
checked when a pair is admitted; a pair already admitted may finish.

A check that sees the switch absent writes nothing and creates or removes no
file or directory; work already admitted may finish, and a stopped worker stays
stopped. Touching the switch re-opens the window for workers that are still
running the trace, so a touch is all it takes to extend a capture while
`search-trace` stays intact.

## The limits

The per-file limit applies to entry bytes. If the next entry would take either
output file over the per-file limit and the switch remains active, the worker
stops; admitted workers can take the directory above the total threshold.
Terminal markers are best effort and may exceed the limit. A refusal can
interrupt marker writing.

- `FLAIR_SEARCH_TRACE_MAX_BYTES` — the per-file limit, default 64 MiB.
- `FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES` — the total threshold for admitting a
  worker awaiting admission, default 2 GiB.

Both settings take a positive safe integer of bytes in decimal digits; any
other value, such as `1GiB`, means the default.

A worker is admitted when its scan reports a total below the threshold and the
window check after it succeeds; an interrupted admission can retry; after
admission the total is not checked again. At or over the threshold it refuses:
one line on stderr names the path and the rule, and the worker writes no key, no
output and no marker. A worker refused at the threshold stays stopped until
Flair restarts.

Falling below the threshold lets a new worker qualify; it does not resume a
refused one.

## Stopping and removing

Removing `<dataDir>/search-trace.on` stops new records. It does not remove the
files already written, or any copy already taken.

To remove the trace, run from a source checkout:

```bash
node scripts/search-trace-delete.mjs <dataDir>
```

On the normal deletion path the script removes the switch after checking it is
a regular file; journal validation precedes switch removal. It then waits until
two consecutive samples of the trace directory match, validates every child,
unlinks the files and removes the directory. Before and after retry settling it
checks the directory's own state, so a link present before settling is refused
without sampling through it. A validation refusal removes no trace child in
that pass; a later pass can refuse after earlier passes deleted children. A
symbolic link, a directory or an unknown entry is refused by name. Restart
Flair before enabling another capture.

Never delete a link target.

Each normal deletion is recorded in `<dataDir>/search-trace-deletions.jsonl`,
outside `search-trace/`: a `pending` entry before the first trace-child unlink,
a `completed` entry after removal. A failed or interrupted completion can leave
only a pending entry, a completed row whose sync failed, or an incomplete final
row. The `completed` entry is synced; the removal it records is not, so after a
host crash a `completed` entry can sit beside a trace directory that is still
present. Rerun the script to remove it. A run interrupted during removal keeps
its `pending` entry without a completion; while the trace directory is present
the next run does not reconcile it and performs a normal deletion. The journal
holds counts, the schema versions and build commits selected from trace
records, cap observations and an observed reason (`cap`, `total` or
`unknown`). It excludes query text, query hashes (`qh`), search, agent and
result ids and key bytes from the fields it writes from trace records. It does
hold the run's own `runId`, and recovery copies that field. Existing rows are
not rewritten. `cap` and `total` are observations;
the writer's actual reason for stopping is not recorded. Physical snapshots
archive the journal on purpose, so a restore keeps the deletion record.

When the trace directory is absent and the journal's last entry is a valid
pending entry, the next run records a completion from that entry's validated
fields and then continues the normal path: an absent directory ends that run
after the switch is removed. The completion's counts come from the first
validated inventory, which can include files that arrived during the initial
settling; files added after it and removed in later passes are not counted.
Such a completion records that the trace directory was absent from this data
directory when the run checked. In a data directory restored from one of
Flair's snapshots, which leave the trace out, it is not evidence that the
source trace was deleted.

A journal validation or reconciliation failure before deletion can leave an
existing switch in place: remove `<dataDir>/search-trace.on` if present, repair
the journal and rerun. Capture also requires the environment setting and an
active window.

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
what it guards. If a symbolic link to a directory replaces the trace directory
between retry samples and remains in place, sampling can read the target's
entries before the script refuses the link without modifying the target.
