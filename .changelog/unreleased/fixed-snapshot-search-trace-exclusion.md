- **Data snapshots leave out the search trace and its switch file.** `flair
  snapshot create` and the pre-upgrade snapshot skip any entry at the
  data-directory root named `search-trace` or `search-trace.on`, in any letter
  case (including the long s, `ſ`, that macOS treats as `s`) and whatever its
  type. If `search-trace` is a symbolic link, the snapshot stops with an error
  and writes no archive, because the trace files could then sit under another
  name. A restore therefore carries no trace entries and no switch file.
