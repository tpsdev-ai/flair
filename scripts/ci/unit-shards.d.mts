export const ROOT: string;
export const ROOT_UNIT_DIR: string;
export const ROOT_TEST_DIR: string;
export const SHARDS: number;
export const SHARD_PINS: Readonly<Record<string, number>>;
export const REQUIRED_UNIT_FILES: readonly string[];
export function listUnitFiles(root?: string): string[];
export function assignShards(files: string[], shards: number): string[][];
export function shardFiles(index: number, of: number, files?: string[]): string[];
export function coverageReport(
  allFiles: string[],
  shards: string[][],
): { total: number; covered: number; missing: string[]; duplicated: string[]; unknown: string[]; empty: number[] };
export function requiredFileProblems(required: readonly string[], files: string[], shards: string[][], root?: string): string[];
export function pinProblems(pins: Record<string, number>, files: string[], of: number): string[];
export function verifyShards(
  of: number,
  files?: string[],
  required?: readonly string[],
  root?: string,
  pins?: Record<string, number>,
): {
  total: number;
  covered: number;
  missing: string[];
  duplicated: string[];
  unknown: string[];
  empty: number[];
  requiredTotal: number;
  required: string[];
  pins: string[];
};
