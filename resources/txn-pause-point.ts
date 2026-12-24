/**
 * Test pause for owned transactions (flair#2307), enabled by process environment.
 * Claims an arm file, writes pause/release markers, and waits for go or its limit.
 * Pinned by test/unit/txn-pause-point.test.ts and used by
 * test/integration/supersede-close-contention-2307.test.ts,
 * test/integration/embedding-stamp-contention-2307.test.ts,
 * test/integration/owner-delete-recheck-2355.test.ts and
 * test/integration/integration-row-write-serialization-2340.test.ts.
 */
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, openSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

export const TEST_FAULT_INJECTION_ENV = "FLAIR_ENABLE_TEST_FAULT_INJECTION";
export const TEST_PAUSE_DIR_ENV = "FLAIR_TEST_PAUSE_DIR";
export const PAUSE_LIMIT_MS = 20_000;
/** Test-only override of {@link PAUSE_LIMIT_MS}, in milliseconds (flair#3263). */
export const TEST_PAUSE_LIMIT_ENV = "FLAIR_TEST_PAUSE_LIMIT_MS";
export const PAUSE_LIMIT_MAX_MS = 300_000;
const POLL_MS = 20;
const MARKER_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/**
 * The limit an armed pause point uses when its caller passes none. Under the
 * fault-injection opt-in, {@link TEST_PAUSE_LIMIT_ENV} sets it to a whole number
 * of milliseconds from 1 to {@link PAUSE_LIMIT_MAX_MS}; otherwise, and for any
 * other value, it is {@link PAUSE_LIMIT_MS}.
 */
export function pauseLimitMs(env: NodeJS.ProcessEnv = process.env): number {
  if (env[TEST_FAULT_INJECTION_ENV] !== "1") return PAUSE_LIMIT_MS;
  const value = Number(env[TEST_PAUSE_LIMIT_ENV]);
  return Number.isInteger(value) && value > 0 && value <= PAUSE_LIMIT_MAX_MS ? value : PAUSE_LIMIT_MS;
}

/**
 * The shape of a pause-point name: lowercase words joined by single hyphens
 * (flair#2382). Removing the shared union list removes that merge conflict.
 * Valid names keep their pause behaviour; malformed names throw
 * `InvalidPausePointError` before the fault-injection gate.
 *
 * flair#2355 — a non-admin owner-scoped delete. Each delete has a `-pre` point
 * (after the pre-existing ownership read, before the delete's transactional
 * re-read or staging) and an in-transaction point (between that transaction's
 * ownership re-read and its delete), so both interleavings of a concurrent
 * owner change can be exercised. The write transaction is one the delete owns
 * (Memory's ordinary delete included, since flair#2632).
 */
export const PAUSE_POINT_PATTERN = /^[a-z]+(?:-[a-z]+)*$/;

/** The named error a pause-point name that does not match `PAUSE_POINT_PATTERN` is refused with (flair#2382). */
export class InvalidPausePointError extends Error {
  constructor(point: string) {
    super(`invalid pause point name: ${JSON.stringify(point)}`);
    this.name = "InvalidPausePointError";
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

let refusalLogged = false;
function logRefusal(): void {
  if (refusalLogged) return;
  refusalLogged = true;
  console.warn("txn-pause-point: filesystem check failed; hook inert");
}

/**
 * A test-only failure switch, gated and path-checked like {@link txnPausePoint}:
 * true when the caller armed `fail.<point>`. The caller turns it into the
 * failure its branch handles (a thrown read, a skipped write). Inert unless
 * the fault-injection opt-in is set.
 */
export function txnFault(
  point: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!PAUSE_POINT_PATTERN.test(point)) throw new InvalidPausePointError(point);
  if (env[TEST_FAULT_INJECTION_ENV] !== "1") return false;
  let armPath: string;
  try {
    const configured = env[TEST_PAUSE_DIR_ENV];
    if (!configured || !isAbsolute(configured) || !process.getuid || !constants.O_NOFOLLOW) throw new Error();
    const dir = realpathSync(configured);
    const info = statSync(dir);
    if (lstatSync(configured).isSymbolicLink() || !isInside(realpathSync(tmpdir()), dir) ||
      !info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022) !== 0) throw new Error();
    armPath = join(dir, `fail.${point}`);
  } catch {
    logRefusal();
    return false;
  }
  try {
    const fd = openSync(armPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) {
      closeSync(fd);
      return false;
    }
    closeSync(fd);
    unlinkSync(armPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    logRefusal();
    return false;
  }
}

/**
 * Create `released.<point>`, then let `paused.<point>` appear with its content
 * complete: a test reads that marker as soon as it exists. An existing marker is
 * refused. When a file call fails before `paused.<point>` appears, neither file is
 * left behind. Returns the released descriptor.
 */
function writePauseMarkers(dir: string, point: string, snapshot: unknown): number {
  const released = join(dir, `released.${point}`);
  // A new name each time: a test may kill this process before the removal below.
  const temporary = join(dir, `.paused.${point}.${randomUUID()}`);
  const releasedFd = openSync(released, MARKER_FLAGS, 0o600);
  try {
    const fd = openSync(temporary, MARKER_FLAGS, 0o600);
    try {
      writeFileSync(fd, snapshot === undefined ? String(Date.now()) : JSON.stringify(snapshot));
    } finally {
      closeSync(fd);
    }
    linkSync(temporary, join(dir, `paused.${point}`)); // unlike a rename, never replaces a file
    return releasedFd;
  } catch (error) {
    closeSync(releasedFd);
    unlinkSync(released);
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Synchronous form of {@link txnPausePoint} for callers that cannot await
 * (migration-lock acquisition is synchronous). It claims the same
 * `arm.<point>` / `paused.<point>` / `released.<point>` / `go.<point>` marker
 * files and blocks the calling thread in bounded sleeps until the go file
 * appears or `limitMs` expires. Inert unless the fault-injection opt-in is
 * set (flair#2866).
 */
export function txnPausePointSync(
  point: string,
  env: NodeJS.ProcessEnv = process.env,
  limitMs: number = pauseLimitMs(env),
  snapshot?: unknown,
): void {
  if (!PAUSE_POINT_PATTERN.test(point)) throw new InvalidPausePointError(point);
  if (env[TEST_FAULT_INJECTION_ENV] !== "1") return;
  let armFd: number | undefined;
  let released: number;
  let dir: string | undefined;
  try {
    const configured = env[TEST_PAUSE_DIR_ENV];
    if (!configured || !isAbsolute(configured) || !process.getuid || !constants.O_NOFOLLOW) throw new Error();
    dir = realpathSync(configured);
    const info = statSync(dir);
    if (lstatSync(configured).isSymbolicLink() || !isInside(realpathSync(tmpdir()), dir) ||
      !info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022) !== 0) throw new Error();
    const armPath = join(dir, `arm.${point}`);
    try {
      armFd = openSync(armPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (!fstatSync(armFd).isFile()) throw new Error();
    closeSync(openSync(join(dir, `claimed.${point}`), MARKER_FLAGS, 0o600));
    // Consume the arm before the paused marker appears: a test that sees the
    // marker may kill this process at once, and a leftover arm would pause the next one.
    unlinkSync(armPath);
    released = writePauseMarkers(dir, point, snapshot);
  } catch {
    logRefusal();
    return;
  } finally {
    if (armFd !== undefined) closeSync(armFd);
  }
  try {
    const go = join(dir as string, `go.${point}`);
    const deadline = Date.now() + limitMs;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(go) && Date.now() < deadline) Atomics.wait(sleeper, 0, 0, POLL_MS);
    writeFileSync(released, existsSync(go) ? "go" : "timeout");
  } catch {
    logRefusal();
  } finally {
    closeSync(released);
  }
}

export function txnPausePoint(
  point: string,
  env: NodeJS.ProcessEnv = process.env,
  limitMs: number = pauseLimitMs(env),
  snapshot?: unknown,
): Promise<void> | undefined {
  if (!PAUSE_POINT_PATTERN.test(point)) throw new InvalidPausePointError(point);
  if (env[TEST_FAULT_INJECTION_ENV] !== "1") return undefined;
  let armFd: number | undefined;
  let released: number;
  let dir: string;
  try {
    const configured = env[TEST_PAUSE_DIR_ENV];
    if (!configured || !isAbsolute(configured) || !process.getuid || !constants.O_NOFOLLOW) throw new Error();
    dir = realpathSync(configured);
    const info = statSync(dir);
    if (lstatSync(configured).isSymbolicLink() || !isInside(realpathSync(tmpdir()), dir) ||
      !info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022) !== 0) throw new Error();
    const armPath = join(dir, `arm.${point}`);
    try {
      armFd = openSync(armPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (!fstatSync(armFd).isFile()) throw new Error();
    closeSync(openSync(join(dir, `claimed.${point}`), MARKER_FLAGS, 0o600));
    unlinkSync(armPath); // before the paused marker appears, as in the sync form
    released = writePauseMarkers(dir, point, snapshot);
  } catch {
    logRefusal();
    return undefined;
  } finally {
    if (armFd !== undefined) closeSync(armFd);
  }
  return (async () => {
    try {
      const go = join(dir, `go.${point}`);
      const deadline = Date.now() + limitMs;
      while (!existsSync(go) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      writeFileSync(released, existsSync(go) ? "go" : "timeout");
    } catch {
      logRefusal();
    } finally {
      closeSync(released);
    }
  })();
}
