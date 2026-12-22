export interface QueueJob {
  name?: string;
  conclusion?: string | null;
}

export interface QueueRun {
  id: number;
  event?: string;
  head_sha?: string;
  path?: string;
  repository?: { full_name?: string };
  head_branch?: string;
  status?: string;
  conclusion?: string | null;
}

export interface VersionRead {
  ok: boolean;
  version?: string;
  reason?: string;
}

export interface QueueVerdictInput {
  event?: string;
  ref?: string;
  sha?: string;
  before?: string;
  repository?: string;
  manifest: Record<string, string>;
  version: { sha: VersionRead; before: VersionRead };
  runs: { ok: boolean; runs?: QueueRun[]; reason?: string };
  runsTotalCount?: number;
  jobs: Record<string, { ok: boolean; jobs?: QueueJob[]; totalCount?: number; reason?: string }>;
}

export interface QueueVerdict {
  passed: boolean;
  reason: string;
  runId: number | null;
}

export const WORKFLOW_PATH: string;

export function manifestNameMatches(jobName: string, manifestName: string): boolean;

export function decide(input: QueueVerdictInput): QueueVerdict;

export function run(env?: NodeJS.ProcessEnv): Promise<QueueVerdict>;
