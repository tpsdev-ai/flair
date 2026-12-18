/** Typings for `search-trace-delete.mjs` (flair#3405 slice G3). */

export const SEARCH_TRACE_SWITCH: string;
export const SEARCH_TRACE_DIR: string;
export const DELETION_JOURNAL: string;

export interface DeleteCounts {
  files: number;
  bytes: number;
  lines: number;
  queryEntries: number;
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
  afterPending?: (state: { journal: string }) => void;
  beforeUnlink?: (entry: DeleteEntry) => void;
  afterPass?: (pass: { pass: number; removed: boolean }) => void;
}

export interface DeleteJournalIo {
  write?: (fd: number, buffer: Uint8Array, offset: number, length: number) => number;
  sync?: (fd: number) => void;
  syncDirectory?: (path: string) => void;
}

export interface DeleteOptions {
  dataDir: string;
  graceIntervalMs?: number;
  graceMaxMs?: number;
  clock?: () => bigint;
  uid?: number;
  maxPasses?: number;
  hooks?: DeleteHooks;
  journalIo?: DeleteJournalIo;
}

export interface DeleteResult {
  removed: boolean;
  samples: number;
  passes: number;
  reason: "total" | "cap" | "unknown" | null;
  journal: string | null;
  reconciled: boolean;
  switchRemoved: boolean;
}

export class SearchTraceDeleteError extends Error {
  constructor(code: string, message: string);
  code: string;
}

export function _sampleDirectoryForTests(dirPath: string): string | null;

export function _totalThresholdForTests(env?: NodeJS.ProcessEnv): number;

export function deleteSearchTrace(options: DeleteOptions): Promise<DeleteResult>;

export function main(argv: string[]): Promise<number>;
