export const ROOT: string;
export const INTEGRATION_DIR: string;
export const WEIGHTS_FILE: string;
export const DEFAULT_WEIGHT: number;
export const REQUIRED_INTEGRATION_FILES: readonly string[];
export function loadWeights(path?: string): Record<string, number>;
export function secondsByFile(): Record<string, number>;
export function listIntegrationFiles(dir?: string): string[];
export function weightOf(file: string): number;
export function assignShards(files: string[], shards: number): string[][];
export function shardFiles(index: number, of: number, files?: string[]): string[];
export function requiredFileProblems(required: readonly string[], files: string[], shards: string[][], root?: string): string[];
export function verifyShards(
  of: number,
  files?: string[],
  required?: readonly string[],
  root?: string,
): {
  total: number;
  covered: number;
  missing: string[];
  duplicated: string[];
  unknown: string[];
  requiredTotal: number;
  required: string[];
};
