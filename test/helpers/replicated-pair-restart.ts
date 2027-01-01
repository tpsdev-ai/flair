/**
 * replicated-pair-restart.ts — a two-node Harper Pro pair whose nodes can be
 * stopped and started again on their own data (flair#3510).
 *
 * `startRestartablePair` boots the same two nodes as `startReplicatedPair`
 * (ephemeral app dirs from this worktree, random 127.0.0.0/8 hosts, one
 * OS-allocated replication port, `add_node` handshake) but keeps each node's app
 * dir AND data dir (ROOTPATH), so a node can be stopped and started again on the
 * same data, host name, replication port and admin user. That is what the owner
 * DELETE test needs: it takes one node down across a DELETE and brings it back.
 *
 * `stopNode` keeps the data dir and returns once the process has exited and the
 * RocksDB locks are free; `startNode` re-runs `harper install` + `harper run`
 * against that same ROOTPATH, so the node rejoins the cluster with the rows it
 * had. `stop` stops both nodes and removes both temp trees.
 *
 * Each node's copied `dist/` also carries caller-supplied extra resource
 * modules, because config.yaml loads `dist/resources/*.js`.
 *
 * Fixtures use neutral names (node-a/node-b, host-a/host-b).
 */
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  startHarper,
  stopHarper,
  type HarperInstance,
} from "./harper-lifecycle.js";
import {
  connectReplicatedPair,
  getFreePortOn,
  makeNodeWorkDir,
  PRO_INSTALL_DIR,
  randomLoopbackHost,
  replicatedPairUnsupportedReason,
  REPO_ROOT,
} from "./replicated-nodes.js";

export type Which = "a" | "b";

export interface RestartablePair {
  a: HarperInstance;
  b: HarperInstance;
  hostA: string;
  hostB: string;
  replicationPort: number;
  get(which: Which): HarperInstance;
  connect(): Promise<void>;
  /** Stop one node's process, keep its app + data dirs; returns once the
   *  process has exited and the RocksDB locks are free. */
  stopNode(which: Which): Promise<void>;
  /** Start a stopped node again on its old data, host name and replication port. */
  startNode(which: Which): Promise<HarperInstance>;
  /** Stop both nodes and remove both temp trees. */
  stop(): Promise<void>;
}

/** A node app dir whose `dist/` is a real copy (not a link) plus extra modules. */
function nodeDirWithModules(prefix: string, extra: Record<string, string>): string {
  const dir = makeNodeWorkDir(prefix, undefined, { realNodeModules: true });
  // Replace the shared dist link with a private copy, so an extra probe module
  // stays local to this node and a rebuild of the worktree cannot pull it out
  // from under a running pair.
  rmSync(join(dir, "dist"), { force: true });
  cpSync(join(REPO_ROOT, "dist"), join(dir, "dist"), { recursive: true });
  for (const [rel, src] of Object.entries(extra)) writeFileSync(join(dir, rel), src, "utf-8");
  return dir;
}

export async function startRestartablePair(opts: {
  /** Files (relative to the app dir) written into BOTH nodes, e.g.
   *  `{ "dist/resources/zz-test-probe.js": source }`. */
  extraModules?: Record<string, string>;
  serverEnv?: Record<string, string | undefined>;
} = {}): Promise<RestartablePair> {
  if (!PRO_INSTALL_DIR) {
    throw new Error("FLAIR_TEST_HARPER_PRO_DIR is not set; a replicated pair needs a Harper Pro install root");
  }
  const unsupported = replicatedPairUnsupportedReason();
  if (unsupported) throw new Error(`a replicated pair cannot start here: ${unsupported}`);
  let hostA = randomLoopbackHost();
  let hostB = randomLoopbackHost();
  while (hostB === hostA) hostB = randomLoopbackHost();
  const replicationPort = await getFreePortOn(hostA);
  const extra = opts.extraModules ?? {};
  const workDirA = nodeDirWithModules("flair-test-3510-a-", extra);
  const workDirB = nodeDirWithModules("flair-test-3510-b-", extra);
  const dataDir: Record<Which, string | undefined> = { a: undefined, b: undefined };
  const workDir: Record<Which, string> = { a: workDirA, b: workDirB };
  const host: Record<Which, string> = { a: hostA, b: hostB };
  const state: { a?: HarperInstance; b?: HarperInstance } = {};

  const boot = async (which: Which): Promise<HarperInstance> => {
    const inst = await startHarper({
      cwd: workDir[which],
      installDir: dataDir[which],
      harperBinDir: PRO_INSTALL_DIR,
      multiWorkerUnsafe: false,
      nodeHostname: host[which],
      env: { REPLICATION_SECUREPORT: `${host[which]}:${replicationPort}` },
      serverEnv: opts.serverEnv,
    });
    dataDir[which] = inst.installDir;
    state[which] = inst;
    return inst;
  };

  const stopNode = async (which: Which): Promise<void> => {
    const inst = state[which];
    if (!inst) throw new Error(`node-${which} is not running`);
    await stopHarper(inst, { keepInstallDir: true });
    const pid = inst.process?.pid;
    if (pid && processAlive(pid)) {
      throw new Error(`node-${which} (pid ${pid}) is still alive after stopHarper returned`);
    }
    state[which] = undefined;
  };

  try {
    await boot("a");
    await boot("b");
  } catch (err) {
    try { await Promise.allSettled((["b", "a"] as const).map((w) => (state[w] ? stopHarper(state[w]!, { keepInstallDir: true }) : undefined))); } catch { /* best effort */ }
    try { rmSync(workDirA, { recursive: true, force: true }); } catch { /* best effort */ }
    try { rmSync(workDirB, { recursive: true, force: true }); } catch { /* best effort */ }
    throw err;
  }

  const stop = async () => {
    await Promise.allSettled((["b", "a"] as const).map((w) => (state[w] ? stopHarper(state[w]!, { keepInstallDir: true }) : undefined)));
    for (const dir of [workDirA, workDirB, dataDir.a, dataDir.b]) {
      if (dir && dir.startsWith(join(tmpdir(), "flair-test-"))) {
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 2 }); } catch { /* best effort */ }
      }
    }
  };

  return {
    get a() { return state.a!; },
    get b() { return state.b!; },
    hostA,
    hostB,
    replicationPort,
    get: (which) => state[which]!,
    connect: () => connectReplicatedPair(state.a!, state.b!, hostA, hostB),
    stopNode,
    startNode: boot,
    stop,
  } as RestartablePair;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
