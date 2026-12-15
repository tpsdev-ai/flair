- **Data snapshots leave out the search trace and its switch file.** `flair
  snapshot create` and the pre-upgrade snapshot skip every entry at the
  data-directory root named `search-trace` or `search-trace.on`, whatever its
  type, comparing names upper-cased: any letter case matches, including the
  long s (`ſ`) that case-insensitive storage such as macOS's default treats
  as `s`.
