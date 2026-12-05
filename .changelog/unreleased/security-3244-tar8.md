- **Flair's tar read and write paths move to tar 8.0.1.**
  Snapshot, session-snapshot, REM-restore and plain-tree reads set an explicit
  decompression-ratio cap, create() calls that must not silently omit a path are strict,
  and the entry callbacks use tar 8's names. The root tar override is removed because tar 8
  breaks openclaw 2026.9.6 and cmake-js 8.0.0, which use the tar 7 stream API; their
  pinned 7.5.22 copies stay allowlisted, with the GHSA-9239 exception dated 2027-01-16.
