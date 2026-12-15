// Minimal REST + operations stand-in for `flair backup` (flair#3405): one row
// per table, so the archive is produced from table rows only while a search
// trace directory sits in the isolated HOME.
const fs = require("node:fs");

const rows = {
  Agent: [{ id: "agent-a", name: "Agent A", publicKey: "test-public-key", createdAt: "2026-01-01T00:00:00.000Z" }],
  Memory: [{ id: "memory-a", agentId: "agent-a", content: "hello", createdAt: "2026-01-01T00:00:00.000Z" }],
  Soul: [{ id: "soul-a", agentId: "agent-a", key: "identity", value: "Agent A", createdAt: "2026-01-01T00:00:00.000Z" }],
};

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  fs.appendFileSync(process.env.MOCK_PATH_LOG, `${init.method || "GET"} ${url.pathname}${url.search}\n`);
  const json = (value) => new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  if (init.method === "POST") {
    const body = JSON.parse(String(init.body || "{}"));
    if (body.operation === "describe_table" && rows[body.table]) {
      return json({ record_count: rows[body.table].length });
    }
    if (body.operation === "search_by_value" && rows[body.table]) {
      return json({ results: rows[body.table].map(({ id, agentId }) => ({ id, agentId })) });
    }
    return json({});
  }
  if (url.pathname === "/Agent/") return json(rows.Agent);
  if (url.pathname === "/Memory/") return json(rows.Memory);
  if (url.pathname === "/Soul/") return json(rows.Soul);
  return json([]);
};
