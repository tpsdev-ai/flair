// search-trace-key-writer-3405.ts — one key-creating trace writer in its own
// realm (flair#3405). The parent starts several of these against one data
// directory at the same instant, so they race to publish the HMAC key. The
// worker reports the key it ended with and the line it wrote; it never throws
// out of `record()`'s asynchronous flush.
import { parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  _searchTracePathsForTests,
  _searchTraceStatsForTests,
  startSearchTrace,
} from "../../resources/search-trace.ts";

const { root, gate, label, deadlineMs } = workerData as {
  root: string;
  gate: Int32Array;
  label: string;
  deadlineMs: number;
};

// Wait for the parent's start signal (all workers enter the create together).
Atomics.wait(gate, 0, 0, deadlineMs);

const session = startSearchTrace({
  path: "rest",
  agentId: "agent-a",
  q: `race query ${label}`,
  mode: "hybrid",
  filters: { limit: 5 },
});

let line = "";
let linePath = "";
let queryPath = "";
if (session) {
  session.record({ returned: ["mem-race"], abstained: false, guarded: false });
  const paths = _searchTracePathsForTests();
  linePath = paths.linePath;
  queryPath = paths.queryPath;
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      line = readFileSync(linePath, "utf8");
    } catch {
      line = "";
    }
    if (line.includes("\n")) break;
    await new Promise((r) => setTimeout(r, 5));
  }
}

let keyLength = -1;
let keyHex = "";
try {
  const key = readFileSync(join(root, "search-trace", "hmac-key"));
  keyLength = key.length;
  keyHex = key.toString("hex");
} catch {
  // the writer may never have reached the key
}

parentPort?.postMessage({
  kind: "done",
  label,
  line,
  linePath,
  queryPath,
  keyLength,
  keyHex,
  stats: _searchTraceStatsForTests(),
});
