// Controlled foreign HTTP holder for flair#3370 slice 2b.
//
// It owns the attempted HTTP port, answers /__alive, records every termination
// signal it receives, and never exits on its own.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const port = Number(process.env.HOLDER_PORT);
const audit = process.env.HOLDER_SIGNAL_AUDIT ?? "";
if (!Number.isInteger(port) || port <= 0) throw new Error("HOLDER_PORT is required");

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    if (audit) appendFileSync(audit, `${signal}\n`);
  });
}

const server = createServer((request, response) => {
  if (request.url === "/__alive") {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("alive");
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end("{}");
});

server.listen(port, "127.0.0.1", () => console.log("HOLDER_READY"));
