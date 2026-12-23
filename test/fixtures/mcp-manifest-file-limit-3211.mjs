import { readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { grantMcpClient } from "../../dist/cli.js";

const params = JSON.parse(process.argv[2]);
const committed = new Set(JSON.parse(readFileSync(params.manifestPath, "utf8")).map(entry => entry.agentId));
const deleted = [];
const fetchImpl = async (_url, init) => {
  const body = JSON.parse(init.body);
  if (body.operation === "insert") {
    const ids = body.records.map(record => record.id);
    ids.forEach(id => committed.add(id));
    return Response.json({ inserted_hashes: ids, skipped_hashes: [] });
  }
  if (body.operation === "sql" && /^\s*DELETE\s/i.test(String(body.sql ?? ""))) {
    const id = /id = '([^']*)'/i.exec(String(body.sql))?.[1];
    if (id && committed.delete(id)) {
      deleted.push(id);
      return Response.json({ deleted_hashes: [id], skipped_hashes: [] });
    }
    return Response.json({ deleted_hashes: [], skipped_hashes: id ? [id] : [] });
  }
  if (body.operation === "delete") {
    body.ids.forEach(id => { committed.delete(id); deleted.push(id); });
    return Response.json({ deleted_hashes: body.ids, skipped_hashes: [] });
  }
  return Response.json([]);
};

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
