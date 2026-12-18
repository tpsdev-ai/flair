// flair#3331 blocker 1 — a direct start whose base environment carries DEV_MODE
// must not hand DEV_MODE to Harper. Harper 5.3.6 opens its inspector on 9229
// when DEV_MODE is set and threads.debug is off, so the process would listen on
// a third port. The environment is built by the same composition the production
// direct path uses: closedDirectSpawnEnv over buildDirectSpawnEnv.
import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { buildDirectSpawnEnv, closedDirectSpawnEnv } from "../../src/cli.ts";
import { HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle.ts";
import { httpSocketOwners, tcpListenPortsForPid } from "../helpers/harper-http-owner.ts";

let harper: HarperInstance | undefined;

afterAll(async () => {
  if (harper) await stopHarper(harper, { timeoutMs: HARPER_STOP_BUDGET_MS });
}, HARPER_STOP_BUDGET_MS);

function portOf(url: string): number {
  return Number(new URL(url).port);
}

test(
  "an inherited DEV_MODE opens no inspector on a direct start",
  async () => {
    const inspector = httpSocketOwners(9229);
    if (!inspector.available || inspector.pids.length > 0) {
      throw new Error(
        `9229 is not free before the start (${inspector.detail}); this test needs 9229 free to prove the DEV_MODE pin.`,
      );
    }

    const directSpawnInput = { ...process.env, DEV_MODE: "true" };
    const directEnv = closedDirectSpawnEnv(
      directSpawnInput,
      buildDirectSpawnEnv({
        dataDir: "/tmp/flair-3331-direct",
        modelsDir: join(process.cwd(), "models"),
        httpPort: 19926,
        opsPort: 19925,
        opsBindHost: "127.0.0.1",
        adminUser: "admin",
      }),
    );
    // closedDirectSpawnEnv drops the keys its base environment carries (DEV_MODE
    // in any case, the Harper config env vars). The helper's serverEnv merge only
    // removes a key when the caller names it with an explicit undefined, so pass
    // those keys with undefined too — otherwise an inherited value would survive.
    const removedKeys = Object.keys(directSpawnInput).filter((key) => !(key in directEnv));
    const serverEnv = {
      ...Object.fromEntries(removedKeys.map((key) => [key, undefined])),
      ...directEnv,
    };

    harper = await startHarper({ omitThreadsDebugGuard: true, serverEnv });
    const pid = harper.process?.pid;
    expect(pid).toBeDefined();

    const expected = [portOf(harper.httpURL), portOf(harper.opsURL)].sort((a, b) => a - b);
    const listeners = tcpListenPortsForPid(pid!);
    expect(listeners.available, listeners.detail).toBe(true);
    expect(listeners.ports).toEqual(expected);

    const inspectorAfter = httpSocketOwners(9229);
    expect(inspectorAfter.available, inspectorAfter.detail).toBe(true);
    expect(inspectorAfter.pids).toEqual([]);
  },
  300_000,
);
