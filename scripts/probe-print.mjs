import { readFileSync, writeFileSync } from "node:fs";
const p = "test/unit/harper-config-port.test.ts";
const a = "return { stdout, stderr, exitCode };";
const s = readFileSync(p, "utf8");
if (!s.includes(a)) throw new Error("helper not found");
writeFileSync(p, s.replaceAll(a, 'if (exitCode !== 0) console.log("PROBE", exitCode, "OUT", stdout.slice(-600), "ERR", stderr.slice(-2500)); ' + a));
