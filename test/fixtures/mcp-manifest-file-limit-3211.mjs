import { readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { grantMcpClient } from "../../dist/cli.js";
import { resetCommandInstanceGuards } from "../../dist/lib/guarded-instance-fetch.js";
import { setInstancePairOsReadsForTests } from "../../dist/lib/local-instance-pair.js";
import { LSOF_PATH, PS_PATH } from "../../dist/lib/listener-table.js";

const params = JSON.parse(process.argv[2]);
const committed = new Set(JSON.parse(readFileSync(params.manifestPath, "utf8")).map(entry => entry.agentId));
const deleted = [];

// The administrator command sends through the credential guard. This child owns
// no Harper: a simulated host with one Harper-shaped listener on every port
// proves the grant's loopback pair, and the guard's own send goes to the mock
// below.
const PID = 24_602;
const io = {
  platform: "darwin",
  run(file, args) {
    if (file === LSOF_PATH) {
      const ports = args.find((a) => a.startsWith("-iTCP:")).slice(6).split(",");
      const lines = [`p${PID}`];
      ports.forEach((port, i) => lines.push(`f${10 + i}`, "tIPv4", `n127.0.0.1:${port}`));
      return `${lines.join("\n")}\n`;
    }
    if (file === PS_PATH && args.includes("lstart=")) return "Tue Oct 13 06:46:06 2026\n";
    if (file === PS_PATH && args.includes("command=")) return "node /simulated/node_modules/harper/dist/bin/harper.js run .\n";
    throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" });
  },
  readFile() { throw new Error("the macOS readers must not read"); },
};
resetCommandInstanceGuards({ io, env: {} });
setInstancePairOsReadsForTests({
  listeners: (_port) => ({ kind: "listeners", pids: [PID] }),
  birth: (_pid) => ({ kind: "birth", id: `${PID}@100` }),
  commandLine: (_pid) => "node /simulated/node_modules/harper/dist/bin/harper.js run .",
});

const fetchImpl = async (_url, init) => {
  const body = JSON.parse(init.body);
  if (body.op === "prepare") {
    return Response.json({ op: "prepare", for: body.for, id: body.id, protocol: 1, mode: "mcpClient", version: null });
  }
  if (body.op === "insertAgent") {
    committed.add(body.id);
    const at = "2026-01-01T00:00:00.000Z";
    return Response.json({
      op: "insertAgent", effect: "inserted", inserted_hashes: [body.id], skipped_hashes: [], version: "1",
      stored: { id: body.id, name: body.id, displayName: body.id, type: "agent", kind: "agent", status: "active",
        admin: false, defaultTrustTier: "unverified", publicKey: body.publicKey, runtime: "headless",
        createdAt: at, updatedAt: at, originatorInstanceId: null },
    });
  }
  if (body.op === "remove") {
    if (committed.delete(body.id)) {
      deleted.push(body.id);
      return Response.json({ op: "remove", effect: "deleted", deleted_hashes: [body.id], skipped_hashes: [], stored: null });
    }
    return new Response(JSON.stringify({ error: "agent_not_found" }), { status: 404 });
  }
  return Response.json([]);
};
globalThis.fetch = fetchImpl;

const probe = `${params.manifestPath}.limit-probe`;
let partial;
try {
  writeFileSync(probe, Buffer.alloc(4096));
} catch (error) {
  partial = { code: error.code, bytes: statSync(probe).size };
} finally {
  unlinkSync(probe);
}

let failure;
try {
  await grantMcpClient(params, { fetchImpl });
} catch (error) {
  failure = { message: error.message, code: error.cause?.code };
}
console.log(JSON.stringify({ partial, failure, deleted, committed: [...committed] }));
