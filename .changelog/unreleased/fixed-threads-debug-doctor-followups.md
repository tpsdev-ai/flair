- **`fixThreadsDebug` writes atomically via a temp file, preserves file mode, refuses cross-owner edits, and supports CRLF line endings.**

  Updates `src/lib/threads-debug-doctor.ts` to resolve symlinks, refuse writes when the process uid does not match the target file's owner, write to a temp file in the target directory with `fchmodSync` preserving the original mode before `renameSync`, preserve line endings per line (supporting CRLF and mixed endings without altering other lines), and add unit tests in `test/unit/threads-debug-doctor.test.ts`.
