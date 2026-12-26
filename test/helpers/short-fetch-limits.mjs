// Preload (`node --import`) for the long-request tests: in this process the built-in `fetch` waits 1 s for the response headers
// and between two parts of the body, not 300 s. Its library keeps its settings under symbols that differ between Node
// versions, so the preload checks that both limits took effect and stops the process if one did not.
import { createServer } from "node:http";

await fetch("data:,"); // loads the library, which then sets the symbols
for (const key of ["undici.globalDispatcher.1", "undici.globalDispatcher.2"].map((name) => Symbol.for(name))) {
  const Agent = globalThis[key]?.constructor;
  if (Agent?.name === "Agent") globalThis[key] = new Agent({ headersTimeout: 1_000, bodyTimeout: 1_000 });
}
const server = createServer((req, res) => { if (req.url === "/body") { res.writeHead(200); res.write("a"); } });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const codes = await Promise.all(["headers", "body"].map((path) =>
  fetch(`http://127.0.0.1:${server.address().port}/${path}`, { signal: AbortSignal.timeout(2_500) }).then((res) => res.text())
    .then(() => "an answer", (err) => err.cause?.code ?? err.name)));
server.closeAllConnections();
server.close();
if (codes.join() !== "UND_ERR_HEADERS_TIMEOUT,UND_ERR_BODY_TIMEOUT") {
  console.error(`short-fetch-limits: the limits of fetch did not change (${codes})`);
  process.exit(97);
}
