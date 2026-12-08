// A minimal bun.lock for audit-gate fixture repos: the gate reads one before matching.

/** bun.lock text with a root workspace and one registry row per `key: "name@version"`. */
export function bunLockText(rows: Record<string, string> = {}): string {
  return JSON.stringify(
    {
      lockfileVersion: 3,
      configVersion: 1,
      workspaces: { "": { name: "fixture-root" } },
      packages: Object.fromEntries(Object.entries(rows).map(([key, ident]) => [key, [ident, "", {}, "sha512-AAAA"]])),
    },
    null,
    2,
  );
}
