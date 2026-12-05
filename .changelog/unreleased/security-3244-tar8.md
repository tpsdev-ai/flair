- **Flair's tar read and write paths move to tar 8.0.2.**
  Snapshot, session-snapshot, REM-restore and plain-tree reads set an explicit
  decompression-ratio cap, create() calls that must not silently omit a path are strict,
  and the entry callbacks use tar 8's names. tar 8.0.2 fixes GHSA-7c32-79xj-j3jp for
  flair's own copy. The root tar override is removed because tar 8 breaks openclaw 2026.9.6
  and cmake-js 8.0.0, which use the tar 7 stream API; their pinned 7.5.22 copies stay
  allowlisted for GHSA-7c32-79xj-j3jp and GHSA-9239-v992-p74f.
