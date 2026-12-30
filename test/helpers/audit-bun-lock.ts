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

/** The lockfile lines that moved after the recording in test/fixtures/audit-bun-observation: how each starts there and in the committed bun.lock. */
export const MOVED_LOCK_LINES = [
  { what: "tar dependency", recorded: `"tar": "8.0.2",`, committed: `"tar": "8.2.2",` },
  { what: "tar row", recorded: `"tar": ["tar@8.0.2"`, committed: `"tar": ["tar@8.2.2"` },
  {
    what: "harper/minimatch row",
    recorded: `"harper/minimatch": ["minimatch@11.0.13"`,
    committed: `"harper/minimatch": ["minimatch@11.0.25"`,
  },
];

/** The recorded lockfile text with the moved lines taken from the committed one. Throws unless each is there exactly once in both. */
export function recordedLockWithMovedLines(recorded: string, committed: string): string {
  const unique = (text: string, start: string, what: string) => {
    const hits = text.split("\n").filter((line) => line.trimStart().startsWith(start));
    if (hits.length !== 1) throw new Error(`lockfile: expected exactly one ${what} line, found ${hits.length}`);
    return hits[0]!;
  };
  const moved = new Map(
    MOVED_LOCK_LINES.map((m) => [
      unique(recorded, m.recorded, `recorded ${m.what}`),
      unique(committed, m.committed, `committed ${m.what}`),
    ]),
  );
  return recorded
    .split("\n")
    .map((line) => moved.get(line) ?? line)
    .join("\n");
}
