/** Typings for `search-trace-delete.mjs` (flair#3405 slice G3). */

export const SEARCH_TRACE_SWITCH: string;
export const SEARCH_TRACE_DIR: string;
export const DELETION_JOURNAL: string;

export interface DeleteCounts {
  files: number;
  bytes: number;
  lines: number;
  queryEntries: number;
  markers: number;
}

export interface DeleteEntry {
  name: string;
  path: string;
  kind: "key" | "line" | "query";
  size: number;
}

export interface DeleteHooks {
  afterSwitchRemoved?: (state: { switchPath: string; removed: boolean }) => void;
  onSample?: (sample: { count: number; stable: boolean }) => void;
  beforeUnlink?: (entry: DeleteEntry) => void;
  afterPass?: (pass: { pass: number; removed: boolean }) => void;
}

export interface DeleteOptions {
  dataDir: string;
  graceIntervalMs?: number;
  graceMaxMs?: number;
  maxPasses?: number;
  hooks?: DeleteHooks;
}

export interface DeleteResult {
  removed: boolean;
  samples: number;
  passes: number;
  reason: "time" | "total" | "cap" | null;
  journal: string | null;
}

export class SearchTraceDeleteError extends Error {
  code: string;
}

export function deleteSearchTrace(options: DeleteOptions): Promise<DeleteResult>;

export function main(argv: string[]): Promise<number>;
