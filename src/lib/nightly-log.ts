/** Reading rows of the REM nightly log, for the server (`/HealthDetail`) and the CLI (flair#3652). */
const ENDINGS = ["completed", "failed", "unresolved", "refused", "paused"];

/** How a nightly run ended, in the runner's word. `null` for any other value. */
export const nightlyStatus = (value: unknown): string | null => ENDINGS.find((word) => word === value) ?? null;

/** The last row that is not marked as a dry run. */
export const lastNightlyRow = (rows: any[]): any => rows.filter((row) => row && !row.dryRun).at(-1);
