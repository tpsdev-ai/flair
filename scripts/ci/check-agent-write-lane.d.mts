export const VERSION_ENV: string;
export const BIN_DIR_ENV: string;
export function checkLaneEnv(env: Record<string, string | undefined>, expectedVersion: string, expectedBinDir: string): string[];
export function checkJunitReport(xml: string, expectedCases: string[]): string[];
