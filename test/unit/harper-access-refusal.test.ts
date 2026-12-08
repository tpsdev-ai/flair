// The cited Harper source for the AccessViolation answer pinned by the
// current-policy cases (test/helpers/harper-access-refusal.ts) is the
// installed version, and each cited line range still holds the cited code.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HARPER_ACCESS_REFUSAL_SOURCE, HARPER_STREAM_REFUSAL_SOURCE, harperAccessRefusal, harperLoginRefusal, harperSseLoginRefusal } from "../helpers/harper-access-refusal";
import { PRODUCTION_AUTHENTICATION } from "../helpers/production-auth";

const HARPER = join(import.meta.dir, "..", "..", "node_modules", HARPER_ACCESS_REFUSAL_SOURCE.package);

describe("cited Harper AccessViolation source", () => {
  test("the installed Harper is the cited version", () => {
    const installed = JSON.parse(readFileSync(join(HARPER, "package.json"), "utf8")).version;
    expect(installed, `the AccessViolation citation is for harper ${HARPER_ACCESS_REFUSAL_SOURCE.version}; re-verify its file:line ranges for ${installed} and update test/helpers/harper-access-refusal.ts`).toBe(HARPER_ACCESS_REFUSAL_SOURCE.version);
  });
  test("the stream citation is for the same installed version", () => {
    expect(HARPER_STREAM_REFUSAL_SOURCE.package).toBe(HARPER_ACCESS_REFUSAL_SOURCE.package);
    expect(HARPER_STREAM_REFUSAL_SOURCE.version).toBe(HARPER_ACCESS_REFUSAL_SOURCE.version);
  });
  test("each cited line range holds the cited code", () => {
    for (const r of [...HARPER_ACCESS_REFUSAL_SOURCE.ranges, ...HARPER_STREAM_REFUSAL_SOURCE.ranges]) {
      const lines = readFileSync(join(HARPER, r.file), "utf8").split("\n").slice(r.from - 1, r.to).join("\n");
      for (const text of r.contains) expect(lines.includes(text), `${r.file}:${r.from}-${r.to} does not contain ${text}`).toBe(true);
    }
  });
  test("the checks run with local authorization off, so an anonymous request carries no user", () => {
    expect(PRODUCTION_AUTHENTICATION.authorizeLocal).toBe(false);
  });
  test("the pinned body is the RFC 9457 shape the cited code builds", () => {
    expect(JSON.parse(harperAccessRefusal("/T/x"))).toEqual({ type: "error:AccessViolation", code: "AccessViolation", title: "Unauthorized access to resource", status: 403, instance: "/T/x" });
    expect(JSON.parse(harperLoginRefusal("/T/x"))).toEqual({ type: "error:AccessViolation", code: "AccessViolation", title: "Must login", status: 401, instance: "/T/x" });
    expect(harperSseLoginRefusal("/T")).toBe(`data: ${harperLoginRefusal("/T")}\n\n`);
  });
});
