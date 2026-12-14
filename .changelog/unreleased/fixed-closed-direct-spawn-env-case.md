- **Direct-spawn environments now strip `HARPER_*` config variables case-insensitively and document `applications_allowedDirectory` bounds.**

  `closedDirectSpawnEnv` in `src/cli.ts` removes `HARPER_DEFAULT_CONFIG`, `HARPER_CONFIG`, and `HARPER_SET_CONFIG` regardless of letter case, and `src/lib/harper-managed-config.ts` documents what bounds `applications_allowedDirectory`.
