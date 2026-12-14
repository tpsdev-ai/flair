- **`fixThreadsDebug` now writes atomically via a temp file, reads the config once, and preserves CRLF line endings.**

  Updates `src/lib/threads-debug-doctor.ts` to resolve symlinks and rename a temp file over the target, reuse the single config read for both checks and edits, preserve CRLF line endings, and add test coverage for CRLF, list values, and symlinked configs.
