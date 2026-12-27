const { isMainThread } = require("node:worker_threads");
const { existsSync, openSync, closeSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { join } = require("node:path");

const root = process.env.FLAIR_TEST_HTTP_SQUAT_DIR;
if (root && isMainThread && process.argv[2] === "run") {
  let armed = false;
  try { closeSync(openSync(join(root, "claimed"), "wx")); armed = true; }
  catch (err) { if (err.code !== "EEXIST") throw err; }
  if (armed) {
    const port = Number(process.env[process.env.FLAIR_TEST_SQUAT_VAR || "HTTP_PORT"].split(":").pop());
    const ready = join(root, "ready.json");
    const failed = join(root, "failed");
    const child = spawn(process.execPath, ["-e", `
      const { createServer } = require("node:http");
      const { writeFileSync } = require("node:fs");
      const [port, ready, failed, parent] = process.argv.slice(1);
      const server = createServer((_req, res) => { res.writeHead(404); res.end("Not found"); });
      server.on("error", err => { writeFileSync(failed, String(err)); process.exit(1); });
      server.listen(Number(port), "127.0.0.1", () => {
        writeFileSync(ready, JSON.stringify({ port: Number(port), pid: process.pid, boundAt: Date.now() }));
      });
      setInterval(() => { try { process.kill(Number(parent), 0); } catch { process.exit(0); } }, 100);
    `, String(port), ready, failed, String(process.pid)], {
      env: { ...process.env, NODE_OPTIONS: "" }, stdio: "ignore",
    });
    // Hold Harper before it loads so the other process takes the port first.
    const deadline = Date.now() + 5000;
    while (!existsSync(ready) && !existsSync(failed) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    if (!existsSync(ready)) {
      child.kill();
      throw new Error("the port squatter did not bind before Harper startup");
    }
  }
}
