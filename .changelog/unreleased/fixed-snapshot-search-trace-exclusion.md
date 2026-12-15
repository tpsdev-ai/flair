- **Data snapshots skip the root entries `search-trace` and `search-trace.on` in any letter case.**
  `flair snapshot create` and the pre-upgrade snapshot skip every entry at the
  data-directory root with either name, whatever its type, comparing names
  upper-cased. Upper-casing maps the long s (`ſ`) to `S`; the
  case-insensitive macOS volume tested also resolves `ſ` as `s`.
