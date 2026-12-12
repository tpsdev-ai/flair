// Test-only preload for the interrupted-start case (flair#3370 slice 2b).
//
// In the CLI process it observes (and delegates) a fetch whose URL ends in
// /Health. In the Harper child it holds the process before Harper's main module
// runs, bounded
// by the release file and a hard deadline. It never writes identity files and
// never participates in publication.
"use strict";

const fs = require("node:fs");

const childHeld = process.env.FLAIR_3370_CHILD_HELD;
const childPidFile = process.env.FLAIR_3370_CHILD_PID;
const release = process.env.FLAIR_3370_RELEASE;
const healthMarker = process.env.FLAIR_3370_HEALTH;
const argv1 = process.argv[1] || "";

const harperEntry = /(?:^|[\\/])harper(?:[\\/]|\.js$)/.test(argv1) && /dist[\\/]bin[\\/]harper\.js$/.test(argv1);

if (harperEntry && childHeld && release) {
  try {
    // The pid file first: the test reads it once childHeld exists, so childHeld
    // must be the last barrier file written.
    if (childPidFile) fs.writeFileSync(childPidFile, String(process.pid));
    fs.writeFileSync(childHeld, String(process.pid));
  } catch {
    // The test checks the barrier files.
  }
  const deadline = Date.now() + 180_000;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    try {
      if (fs.existsSync(release)) break;
    } catch {
      // keep waiting until the deadline
    }
    Atomics.wait(sleeper, 0, 0, 50);
  }
} else if (healthMarker) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = function observedFetch(input, init) {
    try {
      const url = typeof input === "string" ? input : input && input.url;
      if (typeof url === "string" && url.endsWith("/Health")) {
        fs.appendFileSync(healthMarker, `${Date.now()}\n`);
      }
    } catch {
      // observation never changes the request
    }
    return realFetch.call(this, input, init);
  };
}
