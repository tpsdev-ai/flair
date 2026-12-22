// Queue verdict for a push to main: may this run skip the queue-gated jobs?
//
// passed=true only when a completed merge_group run of this workflow on the
// exact commit succeeded, and every job in .github/queue-gated-jobs.json has
// conclusion success in that run. Every doubt (an unreadable answer, an HTTP
// error, a skipped job, a version change) returns passed=false: the tests run.
//
// decide() is pure; the functions below it are the thin fetch layer that the
// workflow calls. No dependencies.

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const WORKFLOW_PATH = ".github/workflows/test.yml";

const FULL_SHA = /^[0-9a-f]{40}$/;

function fail(reason, runId = null) {
  return { passed: false, reason, runId };
}

function normalizePath(path) {
  if (typeof path !== "string") return "";
  const at = path.indexOf("@");
  return at === -1 ? path : path.slice(0, at);
}

// A manifest value is a display name. A matrix job's display name carries the
// matrix values after a fixed prefix; the manifest stores that prefix and it
// ends with a space ("Unit Tests (node "). A value that does not end with a
// space is matched exactly, so the summary gate "Unit Tests" never absorbs
// the "Unit Tests (node …)" legs.
export function manifestNameMatches(jobName, manifestName) {
  if (typeof jobName !== "string" || typeof manifestName !== "string") return false;
  if (jobName === manifestName) return true;
  return manifestName.endsWith(" ") && jobName.startsWith(manifestName);
}

function runMatches(run, sha, repository) {
  if (!run || typeof run !== "object") return false;
  if (run.event !== "merge_group") return false;
  if (run.head_sha !== sha) return false;
  if (normalizePath(run.path) !== WORKFLOW_PATH) return false;
  if (run.repository?.full_name !== repository) return false;
  if (typeof run.head_branch !== "string") return false;
  if (!run.head_branch.startsWith("gh-readonly-queue/main/")) return false;
  if (run.status !== "completed") return false;
  if (run.conclusion !== "success") return false;
  return true;
}

function verifyRun(run, manifest, jobs) {
  const data = jobs?.[String(run.id)];
  if (!data || data.ok !== true) {
    return { ok: false, reason: `jobs for run ${run.id} unavailable: ${data?.reason ?? "unknown"}` };
  }
  const list = Array.isArray(data.jobs) ? data.jobs : [];
  if (typeof data.totalCount !== "number" || list.length !== data.totalCount) {
    return {
      ok: false,
      reason: `collected ${list.length} of ${data.totalCount ?? "?"} jobs for run ${run.id}`,
    };
  }
  for (const [id, name] of Object.entries(manifest)) {
    if (typeof name !== "string" || name.length === 0) {
      return { ok: false, reason: `manifest entry ${id} has no display name` };
    }
    const matched = list.filter((job) => manifestNameMatches(job?.name, name));
    if (matched.length === 0) {
      return { ok: false, reason: `manifest job ${id} did not run in queue run ${run.id}` };
    }
    const bad = matched.find((job) => job.conclusion !== "success");
    if (bad) {
      return { ok: false, reason: `queue job ${bad.name} concluded ${String(bad.conclusion)}` };
    }
  }
  return { ok: true };
}

export function decide(input) {
  const {
    event,
    ref,
    sha,
    before,
    repository,
    manifest,
    version,
    runs,
    runsTotalCount,
    jobs,
  } = input;

  if (event !== "push") return fail(`event ${String(event)} is not push`);
  if (ref !== "refs/heads/main") return fail(`ref ${String(ref)} is not refs/heads/main`);
  if (typeof sha !== "string" || !FULL_SHA.test(sha)) {
    return fail(`sha ${String(sha)} is not a full 40-character commit`);
  }
  if (typeof before !== "string" || before.length === 0 || /^0+$/.test(before)) {
    return fail("event.before is empty");
  }

  if (!version || !version.sha || version.sha.ok !== true) {
    return fail(`cannot read package.json at ${sha.slice(0, 8)}: ${version?.sha?.reason ?? "unknown"}`);
  }
  if (!version.before || version.before.ok !== true) {
    return fail(
      `cannot read package.json at before ${before.slice(0, 8)}: ${version.before?.reason ?? "unknown"}`,
    );
  }
  if (version.sha.version !== version.before.version) {
    return fail(
      `package.json version changed from ${String(version.before.version)} at ${before.slice(0, 8)} to ${String(version.sha.version)} at ${sha.slice(0, 8)}`,
    );
  }

  if (!runs || runs.ok !== true) {
    return fail(`queue runs unavailable: ${runs?.reason ?? "unknown"}`);
  }
  const list = Array.isArray(runs.runs) ? runs.runs : [];
  if (list.length > 100 || (typeof runsTotalCount === "number" && runsTotalCount > 100)) {
    return fail("more than 100 merge_group runs for the commit");
  }

  const candidates = list.filter((run) => runMatches(run, sha, repository));
  if (candidates.length === 0) {
    return fail(`no completed successful merge_group run for ${sha.slice(0, 8)} on ${repository}`);
  }

  let firstFailure = null;
  for (const run of candidates) {
    const result = verifyRun(run, manifest, jobs);
    if (result.ok) {
      return {
        passed: true,
        reason: `merge_group run ${run.id} passed every manifest job`,
        runId: run.id,
      };
    }
    if (firstFailure === null) firstFailure = result.reason;
  }
  return fail(firstFailure, candidates[0].id ?? null);
}

const API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 10_000;
const TOTAL_BUDGET_MS = 60_000;
const MAX_PAGES = 10;

async function getJson(url, token, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("timeout: 60s budget exhausted");
  const signal = AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remaining));
  let response;
  try {
    response = await fetch(url, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
      signal,
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error("timeout waiting for GitHub API");
    }
    throw new Error(`request failed: ${error?.message ?? "unknown error"}`);
  }
  if (!response.ok) throw new Error(`HTTP ${response.status} from GitHub API`);
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("malformed JSON from GitHub API");
  }
}

async function fetchRuns(repository, sha, token, deadline) {
  try {
    const workflow = WORKFLOW_PATH.split("/").pop();
    const url = `${API}/repos/${repository}/actions/workflows/${workflow}/runs?event=merge_group&head_sha=${sha}&per_page=100`;
    const body = await getJson(url, token, deadline);
    if (!Array.isArray(body?.workflow_runs)) return { ok: false, reason: "malformed runs answer" };
    return {
      ok: true,
      runs: body.workflow_runs,
      totalCount: typeof body.total_count === "number" ? body.total_count : body.workflow_runs.length,
    };
  } catch (error) {
    return { ok: false, reason: error?.message ?? "runs request failed" };
  }
}

async function fetchJobs(repository, runId, token, deadline) {
  const collected = [];
  let totalCount = null;
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const url = `${API}/repos/${repository}/actions/runs/${runId}/jobs?filter=latest&per_page=100&page=${page}`;
      const body = await getJson(url, token, deadline);
      if (!Array.isArray(body?.jobs)) return { ok: false, reason: "malformed jobs answer" };
      if (typeof body.total_count === "number") totalCount = body.total_count;
      collected.push(...body.jobs);
      if (totalCount !== null && collected.length >= totalCount) break;
      if (body.jobs.length === 0) break;
    }
    return { ok: true, jobs: collected, totalCount: totalCount ?? collected.length };
  } catch (error) {
    return { ok: false, reason: error?.message ?? "jobs request failed" };
  }
}

function readVersion(ref) {
  if (typeof ref !== "string" || ref.length === 0) return { ok: false, reason: "empty ref" };
  try {
    const text = execFileSync("git", ["show", `${ref}:package.json`], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(text);
    if (typeof parsed.version !== "string" || parsed.version.length === 0) {
      return { ok: false, reason: "package.json has no version" };
    }
    return { ok: true, version: parsed.version };
  } catch (error) {
    return {
      ok: false,
      reason: typeof error?.status === "number" ? `git show exited ${error.status}` : "git show failed",
    };
  }
}

export async function run(env = process.env) {
  const repository = env.GITHUB_REPOSITORY ?? "";
  const sha = env.GITHUB_SHA ?? "";
  const token = env.GITHUB_TOKEN ?? env.GH_TOKEN ?? "";

  let before = "";
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    if (typeof event?.before === "string") before = event.before;
  } catch {
    before = "";
  }

  let manifest;
  try {
    const root = env.GITHUB_WORKSPACE || process.cwd();
    manifest = JSON.parse(readFileSync(join(root, ".github/queue-gated-jobs.json"), "utf8"));
  } catch (error) {
    return fail(`cannot read the queue-gated manifest: ${error?.message ?? "unknown error"}`);
  }

  const version = { sha: readVersion(sha), before: readVersion(before) };

  let runs = { ok: false, reason: "not fetched" };
  const jobs = {};
  if (env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF === "refs/heads/main") {
    const deadline = Date.now() + TOTAL_BUDGET_MS;
    runs = await fetchRuns(repository, sha, token, deadline);
    if (runs.ok) {
      for (const run of runs.runs.filter((candidate) => runMatches(candidate, sha, repository))) {
        jobs[String(run.id)] = await fetchJobs(repository, run.id, token, deadline);
      }
    }
  }

  return decide({
    event: env.GITHUB_EVENT_NAME,
    ref: env.GITHUB_REF,
    sha,
    before,
    repository,
    manifest,
    version,
    runs,
    runsTotalCount: runs.totalCount,
    jobs,
  });
}

function writeOutput(name, value) {
  const path = process.env.GITHUB_OUTPUT;
  if (!path) return;
  try {
    appendFileSync(path, `${name}=${value}\n`);
  } catch {
    // An output write failure leaves passed empty, so the gated jobs run.
  }
}

function writeSummary(text) {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (!path) return;
  try {
    appendFileSync(path, `${text}\n`);
  } catch {
    // The verdict is already in GITHUB_OUTPUT; a summary write is best effort.
  }
}

async function cli() {
  let result;
  try {
    result = await run();
  } catch (error) {
    result = fail(`unexpected error: ${error?.message ?? "unknown error"}`);
  }
  writeOutput("passed", result.passed ? "true" : "false");
  writeSummary(`queue-verdict: passed=${result.passed} run=${result.runId ?? "none"} - ${result.reason}`);
  process.exitCode = 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await cli();
}
