/** Typings for `search-trace-recompute.mjs` (flair#3405 slice 2b). */

export interface RecomputeSkipCounts {
  skill: number;
  abstained: number;
  guarded: number;
  "unusable-flags": number;
  "unusable-limit": number;
  "unusable-fused": number;
  "unusable-returned": number;
  "unknown-path": number;
}

export interface RecomputeCounts {
  files: number;
  lines: number;
  unparseable: number;
  markers: number;
  compared: number;
  mismatches: number;
  skipped: RecomputeSkipCounts;
  comparedByPath: { mcp: number; rest: number };
}

export interface RecomputeMismatch {
  file: string;
  line: number;
  qh: string | null;
  timestamp: string | null;
  path: string;
  expected: string[];
  returned: string[];
}

export function collectLineFiles(args: string[]): { files: string[]; errors: string[] };

export function classifyLine(
  line: unknown,
):
  | { kind: "marker" }
  | { kind: "skip"; reason: keyof RecomputeSkipCounts }
  | { kind: "compare"; expected: string[] }
  | { kind: "unparseable" };

export function recomputeFiles(files: string[]): {
  counts: RecomputeCounts;
  mismatches: RecomputeMismatch[];
  error: string | null;
};

export function formatSummary(counts: RecomputeCounts): string;

export function main(argv: string[]): number;
