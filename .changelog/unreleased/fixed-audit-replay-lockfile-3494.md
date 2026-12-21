- **Tie the committed Bun audit replay test to the committed `bun.lock`.**
  `test/unit/audit-gate-bun-committed.test.ts` now asserts that the committed `bun.lock` SHA-256 matches `CAPTURE.sha256["bun.lock"]` so a stale capture fails when the lockfile moves.
