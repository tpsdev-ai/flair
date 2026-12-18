// flair#1009 — a writer-supplied `visibility` that is not "private" or "shared"
// must be REFUSED, not silently defaulted.
//
// The asymmetry this file exists to protect:
//
//   READING an unknown value must be permissive. A row written before the field
//   existed has no visibility and must keep reading exactly as it always did —
//   that is the migration invariant in memory-visibility.ts, and it is correct.
//
//   WRITING an unknown value must be refused. Because the read side is an exact
//   match on "private", every other string — a typo, a wrong case, a retired
//   tier like "office" — resolves to non-private and is readable by every agent
//   on the instance.
//
// #1006 closed this at the two writer-intent boundaries (the CLI flag, the MCP
// tool argument). REST and the in-process API reach Memory.put()/post() without
// passing either, so `PUT /Memory/<id> {"visibility":"prvate"}` wrote a memory
// the caller believed was owner-only and everyone could read.
//
// Both directions are asserted here. A validator that rejected everything would
// pass a "typo is refused" test while breaking every legitimate write.
import { describe, test, expect } from "bun:test";
import {
  assertValidVisibility,
  assertVisibilityAllowedForDurability,
  isPrivateVisibility,
  EPHEMERAL_DURABILITY,
  PRIVATE_VISIBILITY,
  SHARED_VISIBILITY,
  WRITABLE_VISIBILITIES,
} from "../../resources/memory-visibility.js";
import { WRITABLE_DURABILITIES } from "../../resources/memory-durability.js";

describe("assertValidVisibility — write-side rejection (flair#1009)", () => {
  test("accepts the two valid values", () => {
    expect(assertValidVisibility(PRIVATE_VISIBILITY)).toBeNull();
    expect(assertValidVisibility(SHARED_VISIBILITY)).toBeNull();
  });

  test("accepts absence — omitting the field asks for the durability-keyed default", () => {
    expect(assertValidVisibility(undefined)).toBeNull();
    expect(assertValidVisibility(null)).toBeNull();
  });

  test("rejects the typo that motivated the issue", () => {
    const err = assertValidVisibility("prvate");
    expect(err).not.toBeNull();
    expect(err).toContain("prvate");
  });

  test("rejects wrong case — the read predicate is case-sensitive, so Private is NOT private", () => {
    expect(assertValidVisibility("Private")).not.toBeNull();
    expect(assertValidVisibility("PRIVATE")).not.toBeNull();
    // and the reason it matters:
    expect(isPrivateVisibility("Private")).toBe(false);
  });

  test("rejects a retired tier", () => {
    // "office" is named in Memory.ts's own history as a value that leaked.
    expect(assertValidVisibility("office")).not.toBeNull();
  });

  test("rejects non-strings rather than coercing them", () => {
    for (const v of [1, true, {}, [], "", " private", "private "]) {
      expect(assertValidVisibility(v)).not.toBeNull();
    }
  });

  test("the error names both valid values and the way to opt out", () => {
    const err = assertValidVisibility("nonsense") ?? "";
    expect(err).toContain(`"${PRIVATE_VISIBILITY}"`);
    expect(err).toContain(`"${SHARED_VISIBILITY}"`);
    expect(err).toContain("Omit it");
  });
});

describe("the read predicate stays permissive — the migration invariant", () => {
  test("a record with no visibility is NOT private, and that must not change", () => {
    expect(isPrivateVisibility(undefined)).toBe(false);
    expect(isPrivateVisibility(null)).toBe(false);
  });

  test("an unknown STORED value still reads as non-private", () => {
    // Rows written before #1009 may hold anything. The write path now refuses
    // such values, but the read path must keep resolving them exactly as before
    // — inverting this to an allowlist would silently privatise existing rows.
    expect(isPrivateVisibility("office")).toBe(false);
    expect(isPrivateVisibility("prvate")).toBe(false);
  });

  test("write-validation is STRICTER than read-resolution — that asymmetry is deliberate", () => {
    // Every value the writer may supply is one the reader understands...
    for (const v of WRITABLE_VISIBILITIES) {
      expect(assertValidVisibility(v)).toBeNull();
    }
    // ...but the reverse does not hold, and must not: the reader accepts values
    // the writer refuses. If someone ever "simplifies" these into one predicate,
    // this test is what fails.
    expect(isPrivateVisibility("office")).toBe(false);
    expect(assertValidVisibility("office")).not.toBeNull();
  });
});

// ─── flair#1257: ephemeral memories are private-only ──────────────────────────
//
// `ephemeral` is the continuity-journal tier. Its durability-keyed DEFAULT is
// private, but a default is not a constraint — before #1257 an explicit
// visibility:"shared" on an ephemeral write was accepted, making journal
// entries org-readable and federation-pushed. These tests pin the refusal rule
// itself; the behavioural REST proof (POST/PUT → 400) lives in
// test/integration/ephemeral-visibility-guard-e2e.test.ts.
describe("assertVisibilityAllowedForDurability — ephemeral is private-only (flair#1257)", () => {
  test("refuses ephemeral + shared — the combination the guard exists for", () => {
    const err = assertVisibilityAllowedForDurability(EPHEMERAL_DURABILITY, SHARED_VISIBILITY);
    expect(err).not.toBeNull();
    // Actor + state + remedy: names the tier, the refused value, and both exits.
    expect(err).toContain("private-only");
    expect(err).toContain('"shared"');
    expect(err).toContain("Set visibility to");
    expect(err).toContain("1257");
  });

  test("fail-closed: ephemeral + any PRESENT non-private value is refused, not just \"shared\"", () => {
    // The read side resolves anything other than the literal "private" to
    // non-private (migration invariant), so an unknown value on an ephemeral
    // row would leak exactly like "shared". assertValidVisibility refuses
    // unknowns first at every call site (post, put, patch), but this guard must not depend on
    // that layering to be safe.
    for (const v of ["office", "prvate", "Private", "public", "", 1, true]) {
      expect(assertVisibilityAllowedForDurability(EPHEMERAL_DURABILITY, v)).not.toBeNull();
    }
  });

  test("accepts ephemeral + private, and ephemeral + absent (the default path)", () => {
    expect(assertVisibilityAllowedForDurability(EPHEMERAL_DURABILITY, PRIVATE_VISIBILITY)).toBeNull();
    expect(assertVisibilityAllowedForDurability(EPHEMERAL_DURABILITY, undefined)).toBeNull();
    expect(assertVisibilityAllowedForDurability(EPHEMERAL_DURABILITY, null)).toBeNull();
  });

  test("no over-fire: every NON-ephemeral durability may still write shared", () => {
    for (const d of WRITABLE_DURABILITIES) {
      if (d === EPHEMERAL_DURABILITY) continue;
      expect(assertVisibilityAllowedForDurability(d, SHARED_VISIBILITY)).toBeNull();
    }
    // And an absent effective durability (fresh PUT with no durability and no
    // pre-existing row) is not ephemeral, so shared passes through to the
    // ordinary visibility rules.
    expect(assertVisibilityAllowedForDurability(undefined, SHARED_VISIBILITY)).toBeNull();
  });

  test("drift-pin: EPHEMERAL_DURABILITY is a real member of the durability enum", () => {
    // memory-visibility.ts declares the literal locally to keep its zero-imports
    // property (src/cli.ts safety). This is what keeps the local literal and the
    // enum from drifting apart silently.
    expect(WRITABLE_DURABILITIES as readonly string[]).toContain(EPHEMERAL_DURABILITY);
  });
});

// ─── Structural tripwire: the guard must remain WIRED ─────────────────────────
//
// The tests above validate `assertValidVisibility` in isolation. That is not
// enough, and I proved it: neutering the guard inside `Memory.post()` broke
// nothing — 3869 tests still passed. A validator nobody calls is not a control.
//
// This scan fails the build if the text `assertValidVisibility(content.visibility)`
// is missing from post(), put() or patch(), or first appears AFTER that method's
// create stamp. It matches text, so a guard left only in a comment or a string
// still satisfies it. The behavioural refusals in
// test/unit-isolated/memory-put-keeps-visibility.test.ts are what fail when a
// guard stops running.
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("the visibility guard stays wired into the write paths (post, put, patch)", () => {
  const src = readFileSync(join(import.meta.dir, "..", "..", "resources", "Memory.ts"), "utf8");

  test("Memory.ts imports the validator", () => {
    expect(src).toContain('from "./memory-visibility.js"');
    expect(src).toContain("assertValidVisibility");
  });

  // post() and patch() delegate their write body to a *Locked helper defined
  // before the next verb, so a verb's region runs from its opening line to the
  // next method's. The order check is per region, never a whole-file count.
  function methodRegion(startSig: string, endSig: string): string {
    const start = src.indexOf(startSig);
    expect(start, `${startSig.trim()} is present`).toBeGreaterThanOrEqual(0);
    const end = src.indexOf(endSig, start + startSig.length);
    expect(end, `${endSig.trim()} follows ${startSig.trim()}`).toBeGreaterThan(start);
    return src.slice(start, end);
  }

  function writeRegions(): Record<string, string> {
    return {
      post: methodRegion("\n  async post(content: any, context?: any) {", "\n  async patch(content: any, query?: any) {"),
      patch: methodRegion("\n  async patch(content: any, query?: any) {", "\n  async put(content: any, query?: any) {"),
      put: methodRegion("\n  async put(content: any, query?: any) {", "\n  async delete(id: any) {"),
    };
  }

  test("post(), patch() and put() name the visibility guard before their create stamp (text order)", () => {
    for (const [verb, body] of Object.entries(writeRegions())) {
      const guard = body.indexOf("assertValidVisibility(content.visibility)");
      const stamp = body.indexOf("stampCreateVisibility(");
      expect(guard, `${verb}() names the visibility guard`).toBeGreaterThanOrEqual(0);
      expect(stamp, `${verb}() has a create stamp`).toBeGreaterThanOrEqual(0);
      expect(guard, `${verb}(): the guard text precedes the create stamp`).toBeLessThan(stamp);
    }
  });

  test("a create stamp in a path outside these three guarded verbs still fails", () => {
    // The failure this catches: someone adds an additional write path that
    // stamps a create default and forgets the guard. Every stamp must sit in
    // one of the three verbs, and each verb has exactly one.
    const allStamps = src.match(/stampCreateVisibility\(/g) ?? [];
    const regions = writeRegions();
    const inRegions = Object.values(regions).reduce(
      (count, body) => count + (body.match(/stampCreateVisibility\(/g) ?? []).length,
      0,
    );
    expect(allStamps.length).toBe(3);
    expect(inRegions).toBe(allStamps.length);
    for (const [verb, body] of Object.entries(regions)) {
      expect((body.match(/stampCreateVisibility\(/g) ?? []).length, `${verb}() has exactly one create stamp`).toBe(1);
    }
  });

  test("the flair#1257 ephemeral-private guard is wired into all three write paths", () => {
    // Same shape and same limitation as the tripwire above: detects DELETION,
    // not misbehaviour — the behavioural 400s live in the integration lane
    // (ephemeral-visibility-guard-e2e.test.ts, which is also where the
    // mutation-check was run: guard removed → those tests go red).
    expect(src).toContain("assertVisibilityAllowedForDurability");
    const calls = src.match(/assertVisibilityAllowedForDurability\(/g) ?? [];
    // One call in post(), one in put(); the import line does not match the
    // trailing "(". put()'s call must see the EFFECTIVE durability — the
    // pre-existing row's when the update payload omits it — or a partial PUT
    // flipping a stored ephemeral row to shared sails past the guard.
    // patch() also checks the effective durability and visibility. The fourth
    // is the grant-authorized supersede, which applies the rule to the
    // visibility the successor carries from its predecessor.
    expect(calls.length).toBe(4);
    expect(src).toContain("content.durability ?? preExisting?.durability");
  });
});
