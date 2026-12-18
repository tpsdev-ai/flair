- **Direct starts now remove three inherited Harper configuration variables regardless of letter case.**

  `closedDirectSpawnEnv` in `src/cli.ts` removes `HARPER_DEFAULT_CONFIG`, `HARPER_CONFIG`, and `HARPER_SET_CONFIG` regardless of letter case, and `src/lib/harper-managed-config.ts` updates the `applications_allowedDirectory` keep-list reason.
