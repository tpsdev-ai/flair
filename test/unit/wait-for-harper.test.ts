/**
 * wait-for-harper.test.ts — the E2E lane's /Health wait.
 *
 * The workflow step starts Harper inside a container and then waits for
 * /Health. `scripts/ci/wait-for-harper.mjs` polls against one elapsed-time
 * budget: each poll's probe and first inspect are bounded by the time left,
 * the final inspect is bounded by the per-request cap, and the waiter checks
 * the budget after the first inspect before it probes and after the final
 * inspect before it reports ready. Every poll inspects the container before it
 * believes /Health. A dead container detected before the deadline stops
 * polling; the waiter prints the exit code and runs the diagnostic. An inspect
 * that reports not running after the deadline ends the wait as a timeout.
 *
 * These tests drive the waiter through a real local HTTP server and a stub
 * `docker` first on PATH. No Docker, no Harper, no external network.
 *
 * The credential is sent as a request header and redacted from Docker output,
 * Docker errors and diagnostic response headers in its raw, Base64 token, full
 * header and password-component forms: the tests assert the server sees it,
 * while that redacted text does not. The named
 * environment variable is omitted from the waiter's Docker children; the stub
 * records that variable only. The failure diagnostic is bounded by ten seconds
 * for the container logs plus one per-request cap.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { load as loadYaml } from "js-yaml";

import { main, resolveBudget } from "../../scripts/ci/wait-for-harper.mjs";
import { isHarperProcessCommandLine } from "../../src/lib/daemon-liveness.js";
import { tempDir } from "../helpers/temp-dir.ts";

const REPO = join(import.meta.dir, "..", "..");
const SCRIPT = join(REPO, "scripts", "ci", "wait-for-harper.mjs");
const CASE_TIMEOUT_MS = 20_000;
const SENTINEL = "admin:test-pass";

/**
 * Stub `docker`: `inspect --format <format> <name>` answers from files in the
 * sandbox, `logs <name>` prints one known line. Each call records its argv and
 * the value of HARPER_START_CREDENTIALS, so a test can assert that variable
 * reached no child process. Every call also
 * writes a warning to stderr, so a wait that reads stderr as container state
 * fails (a). `inspect-delay-ms` holds the first inspect's answer for that many
 * milliseconds (`inspectDelayMs`); `inspect-open-stdout` answers and then
 * holds stdout open past the deadline (p); `inspect-ignore-term` ignores
 * SIGTERM and sleeps past its cap (q); `inspect-slow-final` sleeps 1.5 s before
 * the second inspect answers (o); `inspect-final-stall` sleeps past the final inspect's cap (r); `logs-error`
 * makes `docker logs` fail with that file's text (s); `logs-ignore-term`
 * ignores SIGTERM and sleeps past the logs cap (t); `logs-secret-stderr`
 * appends that file's text to a successful `docker logs` stderr, and
 * `inspect-fail-text` / `inspect-fails-final` seed the reported text of a first
 * and a final inspect error (u).
 */
const DOCKER_STUB = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$WAIT_STUB_DIR/docker-argv.log"
printf '%s\\n' "\${HARPER_START_CREDENTIALS-<unset>}" >> "$WAIT_STUB_DIR/docker-env.log"
printf '%s\\n' "\${ENV-<unset>}" >> "$WAIT_STUB_DIR/env-child.log"
echo "docker stub: warning on stderr" >&2
cmd=\${1:?}; shift
case "$cmd" in
  inspect)
    if [ -f "$WAIT_STUB_DIR/inspect-fails" ]; then
      if [ -f "$WAIT_STUB_DIR/inspect-fail-text" ]; then
        cat "$WAIT_STUB_DIR/inspect-fail-text" >&2
      else
        echo "docker stub: cannot inspect" >&2
      fi
      exit 70
    fi
    [ "\${1:-}" = "--format" ] || { echo "docker stub: expected --format" >&2; exit 64; }
    fmt=\${2:-}
    case "$fmt" in
      *State.Running*State.ExitCode*) : ;;
      *) echo "docker stub: unexpected format '$fmt'" >&2; exit 64 ;;
    esac
    if [ -f "$WAIT_STUB_DIR/inspect-delay-ms" ] && [ ! -f "$WAIT_STUB_DIR/inspect-delay-applied" ]; then
      : > "$WAIT_STUB_DIR/inspect-delay-applied"
      sleep "$(awk -v ms="$(cat "$WAIT_STUB_DIR/inspect-delay-ms")" 'BEGIN { printf "%.3f", ms / 1000 }')"
    fi
    if [ -f "$WAIT_STUB_DIR/inspect-ignore-term" ]; then
      trap '' TERM
      exec sleep 6
    fi
    if [ -f "$WAIT_STUB_DIR/inspect-open-stdout" ]; then
      printf '%s %s\\n' "$(cat "$WAIT_STUB_DIR/running")" "$(cat "$WAIT_STUB_DIR/exit-code")"
      sleep 2 &
      exit 0
    fi
    if [ -f "$WAIT_STUB_DIR/inspect-sleep" ]; then
      exec node -e 'setTimeout(() => {}, 6000)'
    fi
    if [ -f "$WAIT_STUB_DIR/inspect-sequence" ]; then
      states=()
      while IFS= read -r line; do states+=("$line"); done < "$WAIT_STUB_DIR/inspect-sequence"
      count=$(cat "$WAIT_STUB_DIR/inspect-count" 2>/dev/null || echo 0)
      index=$count
      if [ "$index" -ge "\${#states[@]}" ]; then index=$(( \${#states[@]} - 1 )); fi
      if [ -f "$WAIT_STUB_DIR/inspect-fails-final" ] && [ "$index" -eq 1 ]; then
        if [ -f "$WAIT_STUB_DIR/inspect-fail-final-text" ]; then
          cat "$WAIT_STUB_DIR/inspect-fail-final-text" >&2
        else
          echo "docker stub: cannot inspect" >&2
        fi
        exit 70
      fi
      if [ -f "$WAIT_STUB_DIR/inspect-slow-final" ] && [ "$index" -eq 1 ]; then
        sleep 1.5
      fi
      if [ -f "$WAIT_STUB_DIR/inspect-final-stall" ] && [ "$index" -eq 1 ]; then
        exec node -e 'setTimeout(() => {}, 6000)'
      fi
      printf '%s\\n' "\${states[$index]}"
      printf '%s\\n' "$(( count + 1 ))" > "$WAIT_STUB_DIR/inspect-count"
      exit 0
    fi
    printf '%s %s\\n' "$(cat "$WAIT_STUB_DIR/running")" "$(cat "$WAIT_STUB_DIR/exit-code")"
    ;;
  logs)
    if [ -f "$WAIT_STUB_DIR/logs-ignore-term" ]; then
      trap '' TERM
      exec sleep 15
    fi
    if [ -f "$WAIT_STUB_DIR/logs-error" ]; then
      cat "$WAIT_STUB_DIR/logs-error" >&2
      exit 71
    fi
    echo "stub container log for \${1:-}"
    if [ -f "$WAIT_STUB_DIR/container-log" ]; then
      cat "$WAIT_STUB_DIR/container-log"
    fi
    if [ -f "$WAIT_STUB_DIR/logs-secret-stderr" ]; then
      cat "$WAIT_STUB_DIR/logs-secret-stderr" >&2
    fi
    printf 'env HARPER_START_CREDENTIALS=%s\\n' "\${HARPER_START_CREDENTIALS-<unset>}"
    ;;
  *)
    echo "docker stub: unexpected command '$cmd'" >&2
    exit 64
    ;;
esac
`;

interface Sandbox {
  root: string;
  bin: string;
}

function sandbox(
  options: {
    running?: string;
    exitCode?: string;
    inspectFails?: boolean;
    inspectSequence?: string[];
    inspectDelayMs?: number;
    inspectSlowFinal?: boolean;
    inspectSleep?: boolean;
    inspectOpenStdout?: boolean;
    inspectIgnoreTerm?: boolean;
    inspectFinalStall?: boolean;
    logsFailError?: string;
    logsIgnoreTerm?: boolean;
    logsSecretStderr?: string;
    inspectFailText?: string;
    inspectFailsFinal?: boolean;
    inspectFailsFinalText?: string;
    containerLog?: string;
  } = {},
): Sandbox {
  const root = tempDir("flair-wait-harper-");
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "docker"), DOCKER_STUB);
  chmodSync(join(bin, "docker"), 0o755);
  writeFileSync(join(root, "running"), `${options.running ?? "true"}\n`);
  writeFileSync(join(root, "exit-code"), `${options.exitCode ?? "0"}\n`);
  if (options.inspectFails) writeFileSync(join(root, "inspect-fails"), "");
  if (options.inspectSequence) writeFileSync(join(root, "inspect-sequence"), `${options.inspectSequence.join("\n")}\n`);
  if (options.inspectDelayMs !== undefined) {
    writeFileSync(join(root, "inspect-delay-ms"), String(options.inspectDelayMs));
  }
  if (options.inspectSlowFinal) writeFileSync(join(root, "inspect-slow-final"), "");
  if (options.inspectSleep) writeFileSync(join(root, "inspect-sleep"), "");
  if (options.inspectOpenStdout) writeFileSync(join(root, "inspect-open-stdout"), "");
  if (options.inspectIgnoreTerm) writeFileSync(join(root, "inspect-ignore-term"), "");
  if (options.inspectFinalStall) writeFileSync(join(root, "inspect-final-stall"), "");
  if (options.logsFailError) writeFileSync(join(root, "logs-error"), options.logsFailError);
  if (options.logsIgnoreTerm) writeFileSync(join(root, "logs-ignore-term"), "");
  if (options.logsSecretStderr) writeFileSync(join(root, "logs-secret-stderr"), options.logsSecretStderr);
  if (options.inspectFailText) writeFileSync(join(root, "inspect-fail-text"), options.inspectFailText);
  if (options.inspectFailsFinal) writeFileSync(join(root, "inspect-fails-final"), "");
  if (options.inspectFailsFinalText) writeFileSync(join(root, "inspect-fail-final-text"), options.inspectFailsFinalText);
  if (options.containerLog) writeFileSync(join(root, "container-log"), options.containerLog);
  return { root, bin };
}

interface Run {
  status: number | null;
  output: string;
  seconds: number;
}

async function run(
  box: Sandbox,
  args: string[],
  env: Record<string, string> = {},
  timeoutMs = CASE_TIMEOUT_MS,
): Promise<Run> {
  const started = Date.now();
  // A host shell startup file or Node preload must not decide a case's result:
  // a noninteractive bash reads the file BASH_ENV names before it runs a
  // script, and NODE_OPTIONS can preload code into the child before its entry
  // point. Keep PATH and the fixture variables the cases set explicitly;
  // BASH_ENV, ENV and NODE_OPTIONS are removed from the child environment
  // unless a case sets one.
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  delete baseEnv.BASH_ENV;
  delete baseEnv.ENV;
  delete baseEnv.NODE_OPTIONS;
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: `${box.bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    WAIT_STUB_DIR: box.root,
    HARPER_START_BUDGET_S: "",
    ...env,
  };
  const child = spawn("node", [SCRIPT, ...args], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const kill = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const status = await new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  clearTimeout(kill);
  return { status, output: `${stdout}${stderr}`, seconds: (Date.now() - started) / 1000 };
}

interface HealthServer {
  url: string;
  requests: () => number;
  authorizations: string[];
  close: () => Promise<void>;
}

async function startHealth(respond: (index: number, res: ServerResponse) => void): Promise<HealthServer> {
  let count = 0;
  const authorizations: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    count += 1;
    if (req.headers.authorization) authorizations.push(req.headers.authorization);
    respond(count, res);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/Health`,
    requests: () => count,
    authorizations,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const servers: HealthServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function health(respond: (index: number, res: ServerResponse) => void): Promise<HealthServer> {
  const server = await startHealth(respond);
  servers.push(server);
  return server;
}

const STATUS = (code: number) => (_index: number, res: ServerResponse) => {
  res.statusCode = code;
  res.end(code === 200 ? "ok" : "not yet");
};

const WAIT_ARGS = (url: string) => [
  "--url",
  url,
  "--poll-interval-ms",
  "100",
  "--per-request-ms",
  "2000",
];

describe("wait-for-harper.mjs", () => {
  test(
    "(a) succeeds once /Health answers after a few polls",
    async () => {
      const server = await health((index, res) => {
        res.statusCode = index >= 3 ? 200 : 503;
        res.end();
      });
      const box = sandbox();
      const result = await run(
        box,
        ["--container", "harper-flair", ...WAIT_ARGS(server.url), "--budget-seconds", "20"],
        { HARPER_START_CREDENTIALS: SENTINEL },
      );

      expect(result.status).toBe(0);
      expect(result.output).toMatch(/Harper ready after \d+s/);
      expect(server.requests()).toBeGreaterThanOrEqual(3);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(a2) a host BASH_ENV that exits nonzero does not decide the readiness case",
    async () => {
      const dir = tempDir("flair-wait-harper-env-");
      const bashEnv = join(dir, "bash-env.sh");
      writeFileSync(bashEnv, "exit 7\n");
      const preload = join(dir, "preload.cjs");
      writeFileSync(preload, "process.exit(7);\n");
      const server = await health((index, res) => {
        res.statusCode = index >= 2 ? 200 : 503;
        res.end();
      });
      const box = sandbox();
      const prior = process.env.BASH_ENV;
      const priorEnv = process.env.ENV;
      const priorNodeOptions = process.env.NODE_OPTIONS;
      process.env.BASH_ENV = bashEnv;
      process.env.ENV = "env-startup-file";
      process.env.NODE_OPTIONS = `--require ${preload}`;
      try {
        const result = await run(box, ["--container", "harper-flair", ...WAIT_ARGS(server.url), "--budget-seconds", "20"]);

        expect(result.status).toBe(0);
        expect(result.output).toMatch(/Harper ready after \d+s/);
        // ENV must not reach a docker child: the stub records what it sees.
        expect(readFileSync(join(box.root, "env-child.log"), "utf8")).not.toContain("env-startup-file");
      } finally {
        if (prior === undefined) delete process.env.BASH_ENV;
        else process.env.BASH_ENV = prior;
        if (priorEnv === undefined) delete process.env.ENV;
        else process.env.ENV = priorEnv;
        if (priorNodeOptions === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = priorNodeOptions;
      }
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(b) a dead container ends the wait even while /Health answers 200",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox({ running: "false", exitCode: "7" });
      const result = await run(box, ["--container", "harper-flair", ...WAIT_ARGS(server.url), "--budget-seconds", "30"]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("exit code 7");
      expect(result.output).toContain("stub container log for harper-flair");
      expect(result.seconds).toBeLessThan(10);
      expect(result.output).not.toContain("Harper ready");
      expect(result.output).not.toContain("was not ready within");
      // The first inspect happened before the probe, so /Health was never
      // believed: only the unauthenticated diagnostic request reached it.
      expect(server.requests()).toBe(1);
      expect(server.authorizations).toHaveLength(0);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(c) one completed 503 is the last result recorded at the budget; the timeout line and logs follow",
    async () => {
      // The poll interval is longer than the budget, so the one probe answers
      // 503 and the deadline ends the loop before a probe can time out. The
      // failure diagnostic then takes at most ten seconds of container logs
      // plus one per-request cap.
      const server = await health(STATUS(503));
      const box = sandbox();
      const result = await run(box, [
        "--container",
        "harper-flair",
        "--url",
        server.url,
        "--poll-interval-ms",
        "5000",
        "--per-request-ms",
        "2000",
        "--budget-seconds",
        "2",
      ]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("Harper was not ready within 2s; last /Health result: 503");
      expect(result.output).toContain("stub container log for harper-flair");
      expect(result.seconds).toBeGreaterThanOrEqual(1.9);
      expect(result.seconds).toBeLessThan(5);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(d) a stalled /Health stops polling at the budget; the timeout line follows",
    async () => {
      const server = await health(() => {
        // Never answer: the request stays open until the waiter aborts it.
      });
      const box = sandbox();
      const result = await run(box, [
        "--container",
        "harper-flair",
        ...WAIT_ARGS(server.url),
        "--budget-seconds",
        "1",
        "--per-request-ms",
        "2000",
      ]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("Harper was not ready within 1s; last /Health result: no response");
      expect(result.seconds).toBeGreaterThanOrEqual(0.9);
      expect(result.seconds).toBeLessThan(4);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(e) prints a progress line on the elapsed-time interval",
    async () => {
      const server = await health(STATUS(503));
      const box = sandbox();
      const result = await run(box, [
        "--container",
        "harper-flair",
        ...WAIT_ARGS(server.url),
        "--budget-seconds",
        "1",
        "--per-request-ms",
        "2000",
        "--progress-interval-ms",
        "200",
      ]);

      expect(result.status).toBe(1);
      expect(result.output).toMatch(/waiting for Harper \/Health: \d+s/);
    },
    CASE_TIMEOUT_MS,
  );

  test("(f) the budget is the flag, else the environment, else 300", async () => {
    expect(resolveBudget("7", "50")).toBe(7);
    expect(resolveBudget(undefined, "7")).toBe(7);
    expect(resolveBudget(undefined, undefined)).toBe(300);
    expect(resolveBudget(undefined, "")).toBe(300);
    expect(() => resolveBudget("0", undefined)).toThrow();

    // The flag wins over the environment, and the timeout line names it.
    const server = await health(STATUS(503));
    const box = sandbox({ inspectDelayMs: 500 });
    const result = await run(
      box,
      ["--container", "harper-flair", ...WAIT_ARGS(server.url), "--budget-seconds", "1", "--per-request-ms", "2000"],
      { HARPER_START_BUDGET_S: "50" },
    );
    expect(result.output).toContain("Harper was not ready within 1s");
    expect(result.seconds).toBeLessThan(5);
  }, CASE_TIMEOUT_MS);

  test(
    "(g) refuses, naming the inspect error, when the container cannot be inspected",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox({ inspectFails: true });
      const result = await run(box, ["--container", "harper-flair", ...WAIT_ARGS(server.url), "--budget-seconds", "20"]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("cannot inspect container 'harper-flair'");
      expect(result.output).toContain("docker stub: cannot inspect");
      expect(result.output).not.toContain("Harper ready");
      expect(server.requests()).toBe(0);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(g2) an inspect that exits with an error is reported as one when the time left is below the per-request cap",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox({ inspectFails: true });
      const result = await run(box, [
        "--container",
        "harper-flair",
        "--url",
        server.url,
        "--per-request-ms",
        "10000",
        "--budget-seconds",
        "5",
      ]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("cannot inspect container 'harper-flair'");
      expect(result.output).toContain("docker stub: cannot inspect");
      expect(result.output).not.toContain("Harper was not ready");
      expect(server.requests()).toBe(0);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(h) the credential is a request header, and its value is absent from the docker children and printed output",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox();
      const result = await run(
        box,
        [
          "--container",
          "harper-flair",
          ...WAIT_ARGS(server.url),
          "--credentials-env",
          "HARPER_START_CREDENTIALS",
          "--budget-seconds",
          "20",
        ],
        { HARPER_START_CREDENTIALS: SENTINEL },
      );

      expect(result.status).toBe(0);
      const token = Buffer.from(SENTINEL).toString("base64");
      expect(server.authorizations).toContain(`Basic ${token}`);
      expect(result.output).not.toContain("test-pass");
      expect(result.output).not.toContain(token);
      const argv = readFileSync(join(box.root, "docker-argv.log"), "utf8");
      expect(argv).toContain("inspect");
      expect(argv).not.toContain("test-pass");
      expect(readFileSync(join(box.root, "docker-env.log"), "utf8")).not.toContain("test-pass");

      // Failure path: the diagnostic request is unauthenticated; the docker
      // children do not receive the named variable, and its raw value and
      // Base64 token are redacted from the container logs and the response
      // headers.
      const failing = sandbox({
        running: "false",
        exitCode: "9",
        containerLog: `raw ${SENTINEL}\ntoken ${token}\n`,
      });
      const diagnostic = await health((_index, res) => {
        res.statusCode = 503;
        res.setHeader("www-authenticate", `Basic ${token}`);
        res.setHeader("x-echo-raw", SENTINEL);
        res.end("no");
      });
      const failed = await run(
        failing,
        [
          "--container",
          "harper-flair",
          ...WAIT_ARGS(diagnostic.url),
          "--credentials-env",
          "HARPER_START_CREDENTIALS",
          "--budget-seconds",
          "20",
        ],
        { HARPER_START_CREDENTIALS: SENTINEL },
      );
      expect(failed.status).toBe(1);
      expect(failed.output).toContain("Unauthenticated diagnostic request:");
      expect(failed.output).toContain("www-authenticate: [redacted]");
      expect(failed.output).toContain("x-echo-raw: [redacted]");
      expect(failed.output).toContain("[redacted]");
      expect(failed.output).not.toContain("test-pass");
      expect(failed.output).not.toContain(token);
      // The diagnostic heading alone is not evidence: exactly one request
      // reached this server, and it carried no authorization.
      expect(diagnostic.requests()).toBe(1);
      expect(diagnostic.authorizations).toHaveLength(0);
      expect(readFileSync(join(failing.root, "docker-argv.log"), "utf8")).not.toContain("test-pass");
      expect(readFileSync(join(failing.root, "docker-env.log"), "utf8")).not.toContain("test-pass");
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(j) a response that sends headers and never ends its body still ends the wait",
    async () => {
      const server = await health((_index, res) => {
        res.on("error", () => {});
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("partial body");
      });
      const box = sandbox();
      const result = await run(
        box,
        [
          "--container",
          "harper-flair",
          ...WAIT_ARGS(server.url),
          "--budget-seconds",
          "2",
          "--per-request-ms",
          "2000",
        ],
        {},
        5000,
      );

      expect(result.status).toBe(0);
      expect(result.output).toContain("Harper ready");
      expect(result.seconds).toBeLessThan(4);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(k) an exit between the probe and the second inspect fails, naming the exit",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox({ inspectSequence: ["true 0", "false 3"] });
      const result = await run(box, [
        "--container",
        "harper-flair",
        ...WAIT_ARGS(server.url),
        "--budget-seconds",
        "20",
      ]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("exit code 3");
      expect(result.output).toContain("exited (exit code 3) before Harper was ready");
      expect(result.output).not.toContain("Harper ready");
      // One probe plus the unauthenticated diagnostic request.
      expect(server.requests()).toBe(2);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(l) an inspect that outlasts its bound is cut off within the budget and a margin",
    async () => {
      const server = await health(STATUS(503));
      const box = sandbox({ inspectSleep: true });
      const result = await run(box, [
        "--container",
        "harper-flair",
        ...WAIT_ARGS(server.url),
        "--budget-seconds",
        "2",
        "--per-request-ms",
        "500",
      ]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("cannot inspect container 'harper-flair'");
      expect(result.seconds).toBeLessThan(4);
      expect(server.requests()).toBe(0);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(m) HARPER_START_BUDGET_S alone bounds the wait",
    async () => {
      const server = await health(STATUS(503));
      const box = sandbox({ inspectDelayMs: 500 });
      const result = await run(
        box,
        ["--container", "harper-flair", "--url", server.url, "--poll-interval-ms", "100", "--per-request-ms", "2000"],
        { HARPER_START_BUDGET_S: "2" },
        6000,
      );

      expect(result.status).toBe(1);
      expect(result.output).toContain("Harper was not ready within 2s");
      expect(result.seconds).toBeGreaterThanOrEqual(1.8);
      expect(result.seconds).toBeLessThan(6);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(n) the budget rejects values that overflow a safe whole number",
    () => {
      expect(() => resolveBudget("9".repeat(400), undefined)).toThrow();
      expect(() => resolveBudget(undefined, "9".repeat(400))).toThrow();
      expect(() => resolveBudget("86401", undefined)).toThrow();
      expect(resolveBudget("86400", undefined)).toBe(86400);
    },
  );

  test(
    "(o) a final inspect that answers running after the deadline fails as a timeout",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox({ inspectSequence: ["true 0", "true 0"], inspectSlowFinal: true });
      const result = await run(box, [
        "--container",
        "harper-flair",
        "--url",
        server.url,
        "--poll-interval-ms",
        "100",
        "--per-request-ms",
        "2000",
        "--budget-seconds",
        "1",
      ]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("Harper was not ready within 1s; last /Health result: 200");
      expect(result.output).not.toContain("Harper ready");
      expect(result.seconds).toBeGreaterThanOrEqual(1.4);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(p) a first inspect that answers after the deadline times out without probing",
    async () => {
      const server = await health((_index, res) => {
        setTimeout(() => {
          res.statusCode = 200;
          res.end("ok");
        }, 100);
      });
      const box = sandbox({ inspectOpenStdout: true });
      const result = await run(
        box,
        [
          "--container",
          "harper-flair",
          "--url",
          server.url,
          "--poll-interval-ms",
          "100",
          "--per-request-ms",
          "5000",
          "--progress-interval-ms",
          "1",
          "--budget-seconds",
          "1",
          "--credentials-env",
          "HARPER_START_CREDENTIALS",
        ],
        { HARPER_START_CREDENTIALS: SENTINEL },
      );

      expect(result.status).toBe(1);
      expect(result.output).toContain("Harper was not ready within 1s");
      // Without the budget check after the first inspect, a probe runs, fails
      // and prints the progress line before the timeout.
      expect(result.output).not.toContain("waiting for Harper /Health");
      // No authenticated probe runs; only the unauthenticated diagnostic
      // request reaches the server.
      expect(server.requests()).toBe(1);
      expect(server.authorizations).toHaveLength(0);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(p2) a first inspect killed at a bound that was the time left is a timeout, not an inspect failure",
    async () => {
      // The waiter's clock runs at half speed, so when the stalled inspect is
      // killed at its bound (the time left), the waiter's clock still reads
      // about half a second before the deadline.
      const server = await health(STATUS(200));
      const box = sandbox({ inspectSleep: true });
      const clock = join(box.root, "half-speed-clock.cjs");
      writeFileSync(
        clock,
        "const real = performance.now.bind(performance);\nconst t0 = real();\nperformance.now = () => t0 + (real() - t0) / 2;\n",
      );
      const result = await run(
        box,
        ["--container", "harper-flair", ...WAIT_ARGS(server.url), "--budget-seconds", "1"],
        { NODE_OPTIONS: `--require ${JSON.stringify(clock)}` },
      );

      expect(result.status).toBe(1);
      expect(result.output).toContain("Harper was not ready within 1s; last /Health result: no response");
      expect(result.output).not.toContain("cannot inspect container");
      // Only the unauthenticated diagnostic request reaches the server.
      expect(server.requests()).toBe(1);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(q) a docker inspect that ignores SIGTERM is killed at its bound",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox({ inspectIgnoreTerm: true });
      const result = await run(box, [
        "--container",
        "harper-flair",
        ...WAIT_ARGS(server.url),
        "--budget-seconds",
        "10",
        "--per-request-ms",
        "500",
      ]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("cannot inspect container 'harper-flair'");
      expect(result.seconds).toBeLessThan(3);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(r) a final inspect that outlasts its per-request cap is cut off",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox({ inspectSequence: ["true 0", "true 0"], inspectFinalStall: true });
      const result = await run(box, [
        "--container",
        "harper-flair",
        ...WAIT_ARGS(server.url),
        "--budget-seconds",
        "10",
        "--per-request-ms",
        "500",
      ]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("cannot inspect container 'harper-flair'");
      expect(result.output).not.toContain("Harper ready");
      expect(result.seconds).toBeLessThan(2);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(s) the docker logs error branch redacts the credential",
    async () => {
      const server = await health(STATUS(200));
      const token = Buffer.from(SENTINEL).toString("base64");
      const box = sandbox({
        running: "false",
        exitCode: "5",
        logsFailError: `docker logs error: raw ${SENTINEL} token ${token}\n`,
      });
      const result = await run(
        box,
        [
          "--container",
          "harper-flair",
          ...WAIT_ARGS(server.url),
          "--credentials-env",
          "HARPER_START_CREDENTIALS",
          "--budget-seconds",
          "20",
        ],
        { HARPER_START_CREDENTIALS: SENTINEL },
      );

      expect(result.status).toBe(1);
      expect(result.output).toContain("docker logs failed:");
      expect(result.output).toContain("[redacted]");
      expect(result.output).not.toContain("test-pass");
      expect(result.output).not.toContain(token);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(t) a docker logs that ignores SIGTERM is killed at its bound",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox({ running: "false", exitCode: "4", logsIgnoreTerm: true });
      const result = await run(box, [
        "--container",
        "harper-flair",
        ...WAIT_ARGS(server.url),
        "--per-request-ms",
        "500",
        "--budget-seconds",
        "20",
      ]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("docker logs failed:");
      // The logs cap is ten seconds; one per-request cap follows it.
      expect(result.seconds).toBeGreaterThanOrEqual(9);
      expect(result.seconds).toBeLessThan(13);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(u) the successful logs stderr, a password-only log line and both inspect error reports are redacted",
    async () => {
      const server = await health(STATUS(200));
      const token = Buffer.from(SENTINEL).toString("base64");
      const seeded = `raw ${SENTINEL} token ${token}\n`;
      const credentialArgs = ["--credentials-env", "HARPER_START_CREDENTIALS"];
      const expectRedacted = (output: string) => {
        expect(output).toContain("[redacted]");
        expect(output).not.toContain("test-pass");
        expect(output).not.toContain(token);
      };

      const logsBox = sandbox({ running: "false", exitCode: "4", logsSecretStderr: seeded });
      const logsRun = await run(
        logsBox,
        ["--container", "harper-flair", ...WAIT_ARGS(server.url), ...credentialArgs, "--budget-seconds", "20"],
        { HARPER_START_CREDENTIALS: SENTINEL },
      );
      expect(logsRun.status).toBe(1);
      expectRedacted(logsRun.output);

      const passwordBox = sandbox({ running: "false", exitCode: "4", logsSecretStderr: "password test-pass\n" });
      const passwordRun = await run(
        passwordBox,
        ["--container", "harper-flair", ...WAIT_ARGS(server.url), ...credentialArgs, "--budget-seconds", "20"],
        { HARPER_START_CREDENTIALS: SENTINEL },
      );
      expect(passwordRun.status).toBe(1);
      // The line holds only the password component, so it is redacted only when
      // that component is a secret of its own.
      expect(passwordRun.output).toContain("password [redacted]");
      expect(passwordRun.output).not.toContain("test-pass");

      const firstBox = sandbox({ inspectFails: true, inspectFailText: seeded });
      const firstRun = await run(
        firstBox,
        ["--container", "harper-flair", ...WAIT_ARGS(server.url), ...credentialArgs, "--budget-seconds", "20"],
        { HARPER_START_CREDENTIALS: SENTINEL },
      );
      expect(firstRun.status).toBe(1);
      expect(firstRun.output).toContain("cannot inspect container 'harper-flair'");
      expectRedacted(firstRun.output);

      const finalBox = sandbox({
        inspectSequence: ["true 0", "true 0"],
        inspectFailsFinal: true,
        inspectFailsFinalText: seeded,
      });
      const finalRun = await run(
        finalBox,
        ["--container", "harper-flair", ...WAIT_ARGS(server.url), ...credentialArgs, "--budget-seconds", "20"],
        { HARPER_START_CREDENTIALS: SENTINEL },
      );
      expect(finalRun.status).toBe(1);
      expect(finalRun.output).toContain("cannot inspect container 'harper-flair'");
      expect(finalRun.output).not.toContain("Harper ready");
      expectRedacted(finalRun.output);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(v) a first inspect that reports the container stopped after the deadline is a timeout",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox({ running: "false", exitCode: "5", inspectOpenStdout: true });
      const result = await run(box, [
        "--container",
        "harper-flair",
        "--url",
        server.url,
        "--poll-interval-ms",
        "100",
        "--per-request-ms",
        "5000",
        "--budget-seconds",
        "1",
      ]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("Harper was not ready within 1s");
      expect(result.output).not.toContain("exited (exit code 5)");
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(w) a final inspect that reports the container stopped after the deadline is a timeout",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox({ inspectSequence: ["true 0", "false 6"], inspectSlowFinal: true });
      const result = await run(box, [
        "--container",
        "harper-flair",
        "--url",
        server.url,
        "--poll-interval-ms",
        "100",
        "--per-request-ms",
        "2000",
        "--budget-seconds",
        "1",
      ]);

      expect(result.status).toBe(1);
      expect(result.output).toContain("Harper was not ready within 1s");
      expect(result.output).not.toContain("exited (exit code 6)");
      expect(result.output).not.toContain("Harper ready");
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(x) a probe that answers 503 before a stalled probe reports no response",
    async () => {
      const server = await health((index, res) => {
        if (index === 1) {
          res.statusCode = 503;
          res.end("not yet");
        }
        // Later requests never answer: the probe is aborted at its bound.
      });
      const box = sandbox();
      const result = await run(box, [
        "--container",
        "harper-flair",
        ...WAIT_ARGS(server.url),
        "--budget-seconds",
        "2",
        "--per-request-ms",
        "2000",
      ]);

      expect(result.status).toBe(1);
      // The 503 was recorded first, so the timeout line reports the later
      // probe that got no response rather than that stale status.
      expect(server.requests()).toBeGreaterThan(1);
      expect(result.output).toContain("Harper was not ready within 2s; last /Health result: no response");
      expect(result.output).not.toContain("last /Health result: 503");
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(y2) a credentials variable name that starts with NODE_ is bad usage before any Docker call",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox();
      const result = await run(
        box,
        [
          "--container",
          "harper-flair",
          ...WAIT_ARGS(server.url),
          "--credentials-env",
          "NODE_V8_COVERAGE",
          "--budget-seconds",
          "20",
        ],
        { NODE_V8_COVERAGE: box.root },
      );

      expect(result.status).toBe(2);
      expect(result.output).toContain("credentials variable name 'NODE_V8_COVERAGE' is not valid");
      let calls = "";
      try {
        calls = readFileSync(join(box.root, "docker-argv.log"), "utf8");
      } catch {
        calls = "";
      }
      expect(calls).toBe("");
      expect(server.requests()).toBe(0);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(y3) a per-request cap above the timer maximum is bad usage before any Docker call",
    async () => {
      const server = await health(STATUS(200));
      const box = sandbox();
      const result = await run(box, [
        "--container",
        "harper-flair",
        "--url",
        server.url,
        "--poll-interval-ms",
        "100",
        "--per-request-ms",
        "2147483648",
        "--budget-seconds",
        "20",
      ]);

      expect(result.status).toBe(2);
      expect(result.output).toContain("--per-request-ms must be at most 2147483647, got '2147483648'");
      let calls = "";
      try {
        calls = readFileSync(join(box.root, "docker-argv.log"), "utf8");
      } catch {
        calls = "";
      }
      expect(calls).toBe("");
      expect(server.requests()).toBe(0);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(z) main rejects a credentialed URL for direct callers before any Docker call or HTTP request",
    async () => {
      // The stub docker is first on PATH and a live health server answers the
      // URL's host and port, so any work main did first would be observable.
      const box = sandbox();
      const server = await health(STATUS(200));
      const credentialed = server.url.replace("http://", "http://user:pass@");
      const saved = { PATH: process.env.PATH, WAIT_STUB_DIR: process.env.WAIT_STUB_DIR };
      process.env.PATH = `${box.bin}:${saved.PATH ?? ""}`;
      process.env.WAIT_STUB_DIR = box.root;
      let status: number;
      try {
        status = await main({
          container: "harper-flair",
          url: credentialed,
          credentialsEnv: undefined,
          budgetSeconds: 5,
          pollIntervalMs: 100,
          progressIntervalMs: 1000,
          perRequestMs: 100,
        });
      } finally {
        if (saved.PATH === undefined) delete process.env.PATH;
        else process.env.PATH = saved.PATH;
        if (saved.WAIT_STUB_DIR === undefined) delete process.env.WAIT_STUB_DIR;
        else process.env.WAIT_STUB_DIR = saved.WAIT_STUB_DIR;
      }

      expect(status).toBe(2);
      expect(server.requests()).toBe(0);
      let calls = "";
      try {
        calls = readFileSync(join(box.root, "docker-argv.log"), "utf8");
      } catch {
        // No log file: the stub was never called.
      }
      expect(calls).toBe("");
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "(y) a URL that is not http(s) or carries a username or password is bad usage before any Docker call",
    async () => {
      const badUrls = ["not-a-url", "ftp://host/Health", "http://user:pass@127.0.0.1:8080/Health"];
      for (const url of badUrls) {
        const box = sandbox();
        const result = await run(box, ["--container", "harper-flair", ...WAIT_ARGS(url), "--budget-seconds", "20"]);

        expect(result.status).toBe(2);
        expect(result.output).toContain("wait-for-harper:");
        expect(result.output).toContain("usage: wait-for-harper.mjs");
        // The stub appends every call to this file; nothing called it.
        let calls = "";
        try {
          calls = readFileSync(join(box.root, "docker-argv.log"), "utf8");
        } catch {
          calls = "";
        }
        expect(calls).toBe("");
      }
    },
    CASE_TIMEOUT_MS,
  );

  // Match waiter and argument tokens after removing full-line comments and joining continuations.
  // Shell syntax and execution are unproved; an inline comment can hold the tokens.
  const commandsOf = (run: string): string[][] =>
    run
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n")
      .replace(/\\\n/g, " ")
      .split("\n")
      .map((line) => line.trim().split(/\s+/).filter((word) => word !== ""))
      .filter((words) => words.length > 0);
  const WAITER = '"$GITHUB_WORKSPACE/scripts/ci/wait-for-harper.mjs"';
  const waiterCalls = (run: string | undefined): string[][] =>
    commandsOf(run ?? "").filter((words) => words[0] === "node" && words[1] === WAITER);
  const argAfter = (words: string[], flag: string): string | undefined => {
    const at = words.indexOf(flag);
    return at === -1 ? undefined : words[at + 1];
  };

  test("both workflows contain matching waiter-command tokens without proving execution", () => {
    interface Step {
      name?: string;
      if?: unknown;
      run?: string;
      env?: Record<string, string>;
    }
    interface Workflow {
      jobs: Record<string, { if?: unknown; steps?: Step[] }>;
    }
    const read = (path: string) => loadYaml(readFileSync(join(REPO, ".github", "workflows", path), "utf8")) as Workflow;

    const integrationJob = read("test.yml").jobs["test-integration"];
    const integration = integrationJob?.steps?.find((step) => step.name?.startsWith("Start Harper"));
    expect(integrationJob?.if).toBe(
      "${{ !cancelled() && needs.queue-verdict.outputs.passed != 'true' }}",
    );
    expect(integration?.if).toBeUndefined();
    const integrationCalls = waiterCalls(integration?.run);
    expect(integrationCalls.length).toBe(1);
    expect(argAfter(integrationCalls[0] ?? [], "--container")).toBe("harper-flair");
    expect(argAfter(integrationCalls[0] ?? [], "--credentials-env")).toBe("HARPER_START_CREDENTIALS");
    expect(integration?.env?.HARPER_START_CREDENTIALS).toBe("admin:admin123");
    const start = integration?.run ?? "";
    expect(start).toContain("HTTP_PORT=0.0.0.0:9926");
    expect(start).toContain("OPERATIONSAPI_NETWORK_PORT=0.0.0.0:9925");
    expect(isHarperProcessCommandLine(start.match(/exec ([^']+) dev \/flair/)?.[1] ?? "")).toBe(true);
    const cli = integrationJob.steps?.find((step) => step.run === "bash test/e2e-cli.sh");
    expect(cli?.env?.FLAIR_E2E_CONTAINER).toBe("harper-flair");

    const smokeJob = read("smoke.yml").jobs["smoke"];
    const smoke = smokeJob?.steps?.find((step) => step.name?.startsWith("Start Flair"));
    expect(smokeJob?.if).toBeUndefined();
    expect(smoke?.if).toBeUndefined();
    const smokeCalls = waiterCalls(smoke?.run);
    expect(smokeCalls.length).toBe(1);
    expect(argAfter(smokeCalls[0] ?? [], "--container")).toBe("harper-flair-smoke");
    expect(smoke?.env?.HARPER_START_BUDGET_S).toBe("300");
  });

  test("the image cache step runs between tag resolution and docker run in both workflows, and the action's steps match", () => {
    interface Step {
      id?: string;
      if?: unknown;
      uses?: string;
      run?: string;
      shell?: string;
      env?: Record<string, string>;
      with?: Record<string, string>;
    }
    interface Workflow {
      jobs: Record<string, { steps?: Step[] }>;
    }
    const read = (path: string) => loadYaml(readFileSync(join(REPO, ".github", "workflows", path), "utf8")) as Workflow;
    const ACTION = "./.github/actions/harper-image";

    for (const [file, job] of [
      ["test.yml", "test-integration"],
      ["smoke.yml", "smoke"],
    ] as const) {
      const steps = read(file).jobs[job]?.steps ?? [];
      const actionAt = steps.flatMap((step, at) => (step.uses === ACTION ? [at] : []));
      expect(actionAt.length).toBe(1);
      const action = steps[actionAt[0] ?? -1];
      expect(action?.if).toBeUndefined();
      expect(action?.with?.tag).toBe("${{ steps.harper-image.outputs.tag }}");

      const tagAt = steps.findIndex((step) => step.id === "harper-image");
      const runAt = steps.findIndex((step) => step.run?.includes("docker run") === true);
      expect(tagAt).toBeGreaterThanOrEqual(0);
      expect(runAt).toBeGreaterThan(tagAt);
      expect(actionAt[0] ?? -1).toBeGreaterThan(tagAt);
      expect(actionAt[0] ?? -1).toBeLessThan(runAt);
    }

    // The action's steps, names aside, exactly: the pinned cache step, then the
    // load step on a hit and the single pull-and-save step on a miss, both run by
    // bash with the tag from env.
    const action = loadYaml(
      readFileSync(join(REPO, ".github", "actions", "harper-image", "action.yml"), "utf8"),
    ) as { runs: { using: string; steps: Array<Step & { name?: string }> } };
    expect(action.runs.using).toBe("composite");
    expect(action.runs.steps.map(({ name: _name, ...step }) => step)).toEqual([
      {
        id: "cache",
        uses: "actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830",
        with: {
          path: "${{ runner.temp }}/harper-image-${{ inputs.tag }}.tar",
          key: "harper-image-${{ inputs.tag }}",
        },
      },
      {
        if: "steps.cache.outputs.cache-hit == 'true'",
        shell: "bash",
        env: { TAG: "${{ inputs.tag }}" },
        run: 'docker load -i "$RUNNER_TEMP/harper-image-$TAG.tar"',
      },
      {
        if: "steps.cache.outputs.cache-hit != 'true'",
        shell: "bash",
        env: { TAG: "${{ inputs.tag }}" },
        run: 'image="harperfast/harper:$TAG"\ndocker pull "$image"\ndocker save -o "$RUNNER_TEMP/harper-image-$TAG.tar" "$image"\n',
      },
    ]);
  });

  test("(i) a commented-out or echoed waiter line is not a call", () => {
    const call = `node ${WAITER} \\\n  --container harper-flair \\\n  --url http://localhost:9926/Health`;
    expect(waiterCalls(call).length).toBe(1);
    const commented = call.split("\n").map((line) => `# ${line}`).join("\n");
    expect(waiterCalls(commented)).toEqual([]);
    expect(waiterCalls(`echo ${call}`)).toEqual([]);
  });
});
