- **Flair's tar read and write paths move to tar 8.0.2.**
  Snapshot, session-snapshot, REM-restore and plain-tree reads go through one
  helper that sets an explicit decompression-ratio cap, and every create() goes
  through one helper that sets `strict`, so a listed input that is missing
  fails the archive.
  The entry callbacks use tar 8's names. tar 8.0.2 fixes GHSA-7c32-79xj-j3jp
  for flair's own copy. The root tar override is removed because tar 8 breaks
  openclaw 2026.9.6 and cmake-js 8.0.0, which use the tar 7 stream API:
  openclaw 2026.9.6 pins tar 7.5.22, and cmake-js 8.0.0 declares ^7.5.6 and
  resolves 7.5.24 in flair-bench's npm install. The two vendor package chains
  (openclaw and cmake-js), which bun.lock resolves as three nested tar 7.5.22
  copies (cmake-js, openclaw, and openclaw's openclaw-supported alias), stay
  allowlisted for GHSA-7c32-79xj-j3jp and GHSA-9239-v992-p74f.
