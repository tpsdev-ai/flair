/**
 * Typings for `release-auto-tag.mjs` (flair#1890). The script is dependency-free
 * JavaScript; these declarations exist so the unit tests that import it can be
 * type-checked under strict (see tsconfig.test.check.json, and the sibling
 * `changelog-extract.d.mts` precedent).
 */

export interface ConditionIds {
  VERSION_SHAPE: string;
  NOT_MAIN_ANCESTOR: string;
  SUPERSEDED: string;
  VERSION_SYNC: string;
  NO_RELEASE_PR: string;
  REVIEWS: string;
  RELEASE_PR_SHAPE: string;
  RELEASE_PR_NOT_SINGLE_COMMIT: string;
  TAG_CONFLICT: string;
  CHECKS_FAILED: string;
  CHECKS_PENDING: string;
  CHECKS_MISSING: string;
  CI_RENAMED: string;
  VERSION_ORIGIN_NOT_FOUND: string;
  APP_NOT_CONFIGURED: string;
  ADK_VERSION_MISMATCH: string;
  ADK_TAG_EXISTS_ELSEWHERE: string;
  ADK_REF_WRITE_REJECTED: string;
  ADK_PYPROJECT_UNSUPPORTED: string;
  ADK_PYPROJECT_UNREADABLE: string;
  ADK_REF_UNREADABLE: string;
}

export const CONDITION: ConditionIds;
export const CONDITION_IDS: readonly string[];
export const VERDICT: { TAG: "TAG"; SKIP: "SKIP"; REFUSE: "REFUSE" };
export const WRITE_VERDICT: { TAGGED: "TAGGED"; SKIP: "SKIP"; REFUSE: "REFUSE" };
export const VERSION_SHAPE: RegExp;
export const CONCLUSION_WHITELIST: readonly string[];
export const REQUIRED_SUCCESSES: readonly string[];
export const DEFAULT_REVIEWERS: readonly string[];
export const DEFAULT_VERSION_FILE: string;
export const ADK_PYPROJECT_PATH: string;
export const GIT_TIMEOUT_MS: number;
export const DEFAULT_WORKFLOW_PATH: string;
export const DEFAULT_WORKFLOW_NAME: string;
export const TAGGER_WORKFLOW_PATH: string;
export const DEFAULT_ADVISORY_ALLOWLIST: string;
export const DEFAULT_POLL_SECONDS: number;
export const RELEASE_PR_EXTRA_FILES: readonly string[];
export const RELEASE_PR_EXTRA_PREFIXES: readonly string[];
export const LOCKFILE_NAMES: readonly string[];
export const DEFAULT_DEADLINE_MINUTES: number;
export const INVALID_VERSION: string;

export interface PullRequestShape {
  number: number;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  /** The commit count (condition 7c). Carried by `pulls/<n>`; the
   *  `commits/<sha>/pulls` list does not include this field. */
  commits?: number;
  base?: { ref?: string } | null;
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null } | null;
}

export interface ReviewShape {
  commit_id?: string;
  state?: string;
  submitted_at?: string;
  user?: { login?: string } | null;
}

export interface CheckRunShape {
  name?: string;
  status?: string;
  conclusion?: string | null;
  check_suite?: { id?: number } | null;
}

export interface TagRefShape {
  object?: { type?: string; sha?: string } | null;
}

export interface PullFileShape {
  filename?: string;
  previous_filename?: string;
}

export interface GitHubClient {
  repo: string;
  readTagRef(tag: string): Promise<TagRefShape | null>;
  readTagObject(sha: string): Promise<TagRefShape | null>;
  listVersionTags(): Promise<Array<{ ref?: string }>>;
  listPullsForCommit(sha: string): Promise<PullRequestShape[]>;
  readPull(prNumber: number): Promise<PullRequestShape | null>;
  listReviews(prNumber: number): Promise<ReviewShape[]>;
  listPullFiles(prNumber: number): Promise<PullFileShape[]>;
  listCheckRuns(sha: string): Promise<CheckRunShape[]>;
  readWorkflowMeta(path: string): Promise<{ name?: string } | null>;
  readWorkflowRun(runId: string | number): Promise<{ check_suite_id?: number } | null>;
  listCompletedWorkflowRunsForSha(fileName: string, sha: string): Promise<Array<{ check_suite_id?: number }>>;
  listWorkflowRunsForSha(fileName: string, sha: string): Promise<Array<{ path?: string; check_suite_id?: number }>>;
  createTagRef(ref: string, sha: string): Promise<{ ok: boolean; status: number; body: unknown }>;
}

export interface GitReads {
  show(rev: string, path: string): string | null;
  lsTree(sha: string, path: string): { kind: "absent" | "present" } | { kind: "failed"; reason: string };
  isAncestor(sha: string, ref: string): boolean;
  revParse(ref: string): string;
  logFileHistory(rev: string, path: string): string[];
  changedFiles(rev: string): string[];
}

export interface Deps {
  api: GitHubClient;
  log: { info(message: string): void; warn(message: string): void };
  now(): number;
  sleep(ms: number): Promise<void>;
  readTextFile(path: string): string;
  git: GitReads;
  listVersionFiles(): string[] | null;
  rootLockfiles(): string[] | null;
  runVersionSync(sha: string, version: string): { ok: boolean; code: number; output: string };
}

export interface DecideOptions {
  versionFile: string;
  mainRef: string;
  workflowPath: string;
  workflowName: string;
  reviewers: readonly string[];
  allowlist: Set<string>;
  deadlineMs: number;
  pollMs: number;
  selfCheckSuiteId: number | null;
  ciCheckSuiteIds: number[] | null;
  repo: string;
}

export interface Decision {
  verdict: string;
  condition: string;
  version: string;
  reason?: string;
  summary: string[];
  pr?: PullRequestShape;
  /** On a re-run where the v tag is already at <sha>: SKIP (the v POST is skipped). */
  vVerdict?: string;
  /** Set only when the adk write refused (slice 3 of #1928). */
  adkVerdict?: string;
  adkCondition?: string;
}

export interface WriteResult {
  verdict: string;
  condition: string;
  version: string;
  reason?: string;
  summary: string[];
  ref?: string;
  /** The v ref verdict: TAGGED on a first pass, SKIP on a same-sha re-run. */
  vVerdict?: string;
  /** The adk-flair ref verdict (slice 3 of #1928): TAGGED | SKIP | REFUSE. */
  adkVerdict?: string;
  /** The adk condition id when `adkVerdict` is REFUSE, else "". */
  adkCondition?: string;
}

export interface WriteOptions {
  versionFile: string;
  mainRef: string;
  reviewers: readonly string[];
  repo: string;
  token: string;
  appId: string;
  appKeyPresent: string;
  /** A read-only client for the re-check's reads (the App token cannot read
   *  pull requests). Null/absent → `deps.api` is used for the reads too. */
  readApi?: GitHubClient | null;
}

export function compareVersions(a: string, b: string): number;
export function readVersionFromManifest(text: string | null): string | null;
export function adkVersionFromPyproject(text: string | null): string | null;
export function adkVersionCheck(
  adkText: string | null,
  version: string,
): { kind: "absent" } | { kind: "ok" } | { kind: "refuse"; condition: string; summary: string[] };
export function adkTagName(version: string): string;
export type AdkPyprojectReadResult =
  | { kind: "absent" }
  | { kind: "present"; text: string }
  | { kind: "failed"; reason: string };
export function readAdkPyproject(git: unknown, sha: string): AdkPyprojectReadResult;
export function classifyLsTree(
  r: { error?: { code?: string; message?: string }; signal?: string; status?: number | null; stdout?: string | null; stderr?: string | null },
  path: string,
): { kind: "absent" } | { kind: "present" } | { kind: "failed"; reason: string };
export function adkWorkAfterVAtSha(
  reads: GitHubClient,
  deps: Deps,
  args: { sha: string; version: string },
): Promise<{ kind: "skip" | "adk" | "refuse"; condition?: string; summary?: string[] }>;
export function parseAdvisoryAllowlist(text: string): Set<string>;
export function createClient(options: {
  repo: string;
  token?: string;
  fetchImpl?: typeof fetch;
  apiBase?: string;
}): GitHubClient;
export function createDeps(options?: {
  overrides?: Partial<Deps>;
  root?: string;
  log?: { info(message: string): void; warn(message: string): void };
  api?: GitHubClient | null;
}): Deps;
export function resolveTagCommit(api: GitHubClient, ref: TagRefShape | null): Promise<string | null>;
export function conditionTagState(
  api: GitHubClient,
  args: { sha: string; version: string },
): Promise<{ ok: boolean; skip?: boolean; reason?: string; condition?: string; summary?: string[] }>;
export function conditionReleaseIntent(
  api: GitHubClient,
  deps: Deps,
  args: { version: string; versionFile: string; mainRef: string },
): Promise<{ ok: boolean; condition?: string; summary?: string[] }>;
export function conditionMainAncestor(
  deps: Deps,
  args: { sha: string; mainRef: string },
): { ok: boolean; condition?: string; summary?: string[] };
export function conditionVersionSync(
  deps: Deps,
  args: { sha: string; version: string },
): Promise<{ ok: boolean; condition?: string; summary?: string[] }>;
export function conditionReleasePr(
  api: GitHubClient,
  args: { sha: string; version: string; repo: string },
): Promise<{ ok: boolean; condition?: string; summary?: string[]; pr?: PullRequestShape }>;
export function conditionReviews(
  api: GitHubClient,
  args: { pr: PullRequestShape; reviewers: readonly string[] },
): Promise<{ ok: boolean; condition?: string; summary?: string[] }>;
export function conditionReleasePrShape(
  deps: Deps,
  args: { sha: string; pr: PullRequestShape; versionFiles: string[] | null },
): { ok: boolean; condition?: string; summary?: string[] };
export function conditionReleasePrSingleCommit(
  api: GitHubClient,
  args: { pr: PullRequestShape },
): Promise<{ ok: boolean; condition?: string; summary?: string[] }>;
export function conditionChecks(
  deps: Deps,
  args: {
    sha: string;
    selfCheckSuiteId: number | null;
    allowlist: Set<string>;
    deadlineMs: number;
    pollMs: number;
    ciCheckSuiteIds?: number[] | null;
  },
): Promise<{ ok: boolean; condition?: string; summary?: string[]; tolerated?: string[]; waitedMs?: number }>;
export function conditionCiName(
  api: GitHubClient,
  args: { workflowPath: string; workflowName: string },
): Promise<{ ok: boolean; condition?: string; summary?: string[] }>;
export function decide(args: { sha: string; deps: Deps; options?: Partial<DecideOptions> }): Promise<Decision>;
export function writeTag(args: {
  sha: string;
  version: string;
  deps: Deps;
  options?: Partial<WriteOptions>;
}): Promise<WriteResult>;
export function nightlyTarget(
  deps: Deps,
  options?: { versionFile?: string; mainRef?: string },
): { sha: string; version: string | null } | null;
export function renderVerdict(decision: Decision, sha: string): string;
export function main(argv?: string[], overrides?: { api?: GitHubClient; deps?: Deps }): Promise<number>;
