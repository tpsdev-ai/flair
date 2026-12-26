// Child of long-request-3643.test.ts, run by Node. Sends requests with the
// built sender (dist/lib) to local test servers and prints one JSON line.
// It never calls process.exit. The test expects it to end by itself.
import dns from "node:dns";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const [dist, scenario, certDir] = process.argv.slice(2);
const { sendJsonRequest, isConnectPhaseFailure } = await import(join(dist, "lib", "auth-resolve.js"));
const { sendFetch } = await import(join(dist, "lib", "long-request.js"));
const LONG = 1_800_000;
const SHORT = 10_000; // goes through fetch

const servers = [];
async function listen(server, host = "127.0.0.1") {
  servers.push(server);
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, host, resolve));
  return server.address().port;
}
let lastError;
/** What a caller of the shared sender gets: the parsed answer, or the error's name and text. */
const send = (url, deadlineMs, body = { a: 1 }, method = "POST") =>
  sendJsonRequest(new URL(url), method, method === "GET" ? undefined : body, "Basic eA==", true, { deadlineMs, deadlineSource: "rem" })
    .then((answer) => ({ answer }), (err) => { lastError = err; return { error: `${err.name}: ${err.message}`, connectPhase: isConnectPhaseFailure(err) }; });
const both = async (url, ...rest) => ({ long: await send(url, LONG, ...rest), fetch: await send(url, SHORT, ...rest) });
/** Runs timers of the given lengths after shorter ones: { from: to }, in ms. Returns the list of the lengths asked for. */
function shorten(delays) {
  const real = globalThis.setTimeout;
  const asked = [];
  globalThis.setTimeout = (fn, delay, ...args) => { asked.push(delay); return real(fn, delays[delay] ?? delay, ...args); };
  return asked;
}

/** A port on which nothing listens. */
async function closedPort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const cut = (after) => (req, res) => { after(res); setTimeout(() => res.socket.destroy(), 30); };
/** Compresses the answer unless the request asks for another encoding. */
const packed = (status, text) => (req, res) => {
  const gzip = /gzip|^$/.test(req.headers["accept-encoding"] ?? "");
  res.writeHead(status, gzip ? { "content-encoding": "gzip" } : {});
  res.end(gzip ? gzipSync(text) : text);
};
const ANSWERS = {
  "/packed": packed(200, '{"ok":2}'),
  "/packed-bad": packed(400, '{"error":"wrong"}'),
  "/echo": async (req, res) => res.end(JSON.stringify({ method: req.method, body: Buffer.concat(await req.toArray()).toString() })),
  "/json": (req, res) => res.end('{"ok":1}'),
  "/empty": (req, res) => { res.writeHead(204); res.end(); },
  "/zero": (req, res) => { res.writeHead(200, { "content-length": "0" }); res.end(); },
  "/reset": (req, res) => { res.writeHead(205); res.end(); },
  "/bad": (req, res) => { res.writeHead(400); res.end('{"error":"wrong"}'); },
  "/refused": (req, res) => { res.writeHead(500); res.end('{"error":"broken"}'); },
  "/text": (req, res) => res.end("<p>"),
  "/cut-length": cut((res) => { res.writeHead(200, { "content-length": "100" }); res.write('{"a":'); }),
  "/cut-chunked": cut((res) => { res.writeHead(200); res.write('{"a":'); }),
  "/cut-500": cut((res) => { res.writeHead(500, { "content-length": "100" }); res.write("{"); }),
  "/drop": cut(() => {}),
};

const scenarios = {
  async sameAsFetch() {
    const port = await listen(http.createServer((req, res) => { if (req.url !== "/echo") req.resume(); ANSWERS[req.url](req, res); }));
    const out = {};
    for (const path of Object.keys(ANSWERS)) out[path] = await both(`http://127.0.0.1:${port}${path}`);
    out.deleted = await both(`http://127.0.0.1:${port}/echo`, { a: 1 }, "DELETE");
    out.getDropped = await both(`http://127.0.0.1:${port}/drop`, undefined, "GET");
    out.refused = await both(`http://127.0.0.1:${await closedPort()}/`);
    out.credentialsInUrl = await both(`http://user:word@127.0.0.1:${port}/json`);
    return out;
  },

  async statusOutOfRange() {
    return send(`http://127.0.0.1:${await listen(http.createServer((req, res) => res.socket.end("HTTP/1.1 600 Odd\r\ncontent-length: 2\r\n\r\n{}")))}/`, LONG);
  },

  async bodies() {
    const seen = [];
    const answer = Buffer.from('{"text":"Grüße ✓"}');
    const port = await listen(http.createServer((req, res) => {
      const parts = [];
      req.on("data", (part) => parts.push(part)).on("end", async () => {
        seen.push({ body: Buffer.concat(parts).toString("utf8"), length: req.headers["content-length"], accept: req.headers.accept, type: req.headers["content-type"], authorization: req.headers.authorization, encoding: req.headers["accept-encoding"], agent: req.headers["user-agent"], mode: req.headers["sec-fetch-mode"] });
        // One byte per part, so each character of more than one byte is split.
        for (const byte of answer) { res.write(Buffer.of(byte)); await new Promise((resolve) => setTimeout(resolve, 2)); }
        res.end();
      });
    }));
    return { ...(await both(`http://127.0.0.1:${port}/`, { text: "Grüße ✓ 日本" })), seen };
  },

  async localhost() {
    // localhost has both addresses here, whatever this machine's hosts file says.
    const addresses = [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }];
    const real = dns.lookup;
    const out = {};
    for (const host of ["127.0.0.1", "::1"]) {
      for (const order of [addresses, addresses.toReversed()]) {
        let [lookups, connections] = [0, 0];
        // A listener of its own for each order, so that no connection is used again.
        const port = await listen(http.createServer((req, res) => { req.resume(); res.end(JSON.stringify(req.socket.localAddress)); }).on("connection", () => { connections += 1; }), host);
        dns.lookup = (name, options, done) => { lookups += 1; return options.all ? done(null, order) : done(null, order[0].address, order[0].family); };
        const { answer } = await send(`http://localhost:${port}/`, LONG);
        dns.lookup = real;
        out[`listener on ${host}, ${order[0].address} tried first`] = [answer, lookups, connections];
      }
    }
    return out;
  },

  async tls() {
    const server = https.createServer({ key: readFileSync(join(certDir, "key.pem")), cert: readFileSync(join(certDir, "cert.pem")) }, (req, res) => { req.resume(); res.end('{"tls":1}'); });
    return both(`https://localhost:${await listen(server, "127.0.0.1")}/`);
  },

  async redirect() {
    const seen = [];
    // The body of these redirects never ends.
    const port = await listen(http.createServer((req, res) => { req.resume(); seen.push(`${req.method} ${req.url}`); res.writeHead(Number(req.url.slice(1)), { location: "/json" }); res.write("x"); }));
    return { post: await send(`http://127.0.0.1:${port}/300`, LONG), get: await send(`http://127.0.0.1:${port}/307`, LONG, undefined, "GET"), seen };
  },

  async deadline() {
    const delays = shorten({ [LONG]: 400, 10_000: 100 }); // the connection limit is over before the deadline
    const socketTimeout = net.Socket.prototype.setTimeout;
    net.Socket.prototype.setTimeout = function (ms, ...args) { delays.push(ms); return socketTimeout.call(this, ms, ...args); };
    let open = 0;
    const port = await listen(http.createServer((req, res) => { req.resume(); if (req.url === "/stall") { res.writeHead(200); res.write("{"); } })
      .on("connection", (socket) => { open += 1; socket.on("close", () => { open -= 1; }); }));
    const out = { silent: await send(`http://127.0.0.1:${port}/silent`, LONG), stall: await send(`http://127.0.0.1:${port}/stall`, LONG), get: await send(`http://127.0.0.1:${port}/silent`, LONG, undefined, "GET") };
    out.aborted = await sendFetch(`http://127.0.0.1:${port}/silent`, { long: true, signal: AbortSignal.timeout(100) }).catch((err) => err.name);
    for (let i = 0; i < 100 && open > 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    return { ...out, open, delays: [...new Set(delays)].filter((ms) => ms > 10_000).sort((a, b) => a - b) };
  },

  async refused() {
    const { connectPhase } = await send(`http://127.0.0.1:${await closedPort()}/`, LONG);
    return { connectPhase, timers: process.getActiveResourcesInfo().filter((name) => name === "Timeout").length };
  },

  async twoInARow() {
    shorten({ 10_000: 100 }); // the connection limit is over before each answer
    let connections = 0;
    const port = await listen(http.createServer((req, res) => { req.resume(); setTimeout(() => res.end(`"${req.url}"`), 400); }).on("connection", () => { connections += 1; }));
    return { answers: [await send(`http://127.0.0.1:${port}/1`, LONG), await send(`http://127.0.0.1:${port}/2`, LONG)], connections };
  },

  /** The peers are in the test process: here only the sender has sockets. */
  async earlyAnswer() {
    const out = [];
    for (const url of process.env.PEERS.split(" ")) out.push(await send(url, LONG, "x".repeat(4 * 1024 * 1024)));
    return out;
  },

  async connectLimit() {
    const delays = shorten({ 10_000: 200 });
    // Accepts the connection and never answers the TLS handshake.
    const sockets = [];
    const port = await listen(net.createServer((socket) => { sockets.push(socket.on("error", () => {})); }));
    const out = await send(`https://127.0.0.1:${port}/`, LONG);
    for (const socket of sockets) socket.destroy();
    return { ...out, code: lastError.cause.code, delays: delays.filter((ms) => ms >= 1_000) };
  },
};

console.log(JSON.stringify(await scenarios[scenario]()));
// Close the listeners and let the child exit naturally. The parent enforces a 20-second timeout.
for (const server of servers) server.close();
