/**
 * object-body-guard.test.ts — the shared write-body shape check
 * (resources/object-body-guard.ts). Arrays of records are admitted when
 * `allowArrayObjects` is enabled.
 */
import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { BODY_MUST_BE_OBJECT_ERROR, bodyMustBeObject, guardObjectBody, refuseNonPlainBody } from "../../resources/object-body-guard";

/** The refusal's `error` field, read from its JSON body. */
async function errorOf(res: Response): Promise<string> {
  return (JSON.parse(await res.text()) as { error: string }).error;
}

describe("guardObjectBody — a plain object proceeds", () => {
  test("an object body is admitted", async () => {
    expect(guardObjectBody({ id: "e1", kind: "status" })).toBeNull();
    expect(guardObjectBody({}, { allowArrayObjects: true })).toBeNull();
  });
});

describe("guardObjectBody — a body that is not a JSON object is refused with the named 400", () => {
  for (const [label, value] of [
    ["a string", "abc"],
    ["a number", 42],
    ["a boolean", true],
    ["null", null],
    ["undefined", undefined],
    ["an array of primitives", ["abc", 1]],
    ["an array of objects without allowArrayObjects", [{ id: "e1" }]],
  ] as const) {
    test(`${label} is refused with ${BODY_MUST_BE_OBJECT_ERROR}`, async () => {
      const res = guardObjectBody(value);
      expect(res).not.toBeNull();
      expect(res!.status).toBe(400);
      expect(res!.headers.get("Content-Type")).toContain("application/json");
      const body = (await res!.clone().json()) as { error: string; message: string };
      expect(body.error).toBe(BODY_MUST_BE_OBJECT_ERROR);
      expect(typeof body.message).toBe("string");
      // The refusal names the rule and echoes no value from the request.
      expect(Object.keys(body).sort()).toEqual(["error", "message"]);
    });
  }
});

describe("guardObjectBody — arrays of records are admitted when allowArrayObjects is enabled", () => {
  test("an array of objects is admitted with allowArrayObjects", () => {
    expect(guardObjectBody([{ id: "a" }, { id: "b" }], { allowArrayObjects: true })).toBeNull();
  });

  test("an empty array is admitted with allowArrayObjects", () => {
    expect(guardObjectBody([], { allowArrayObjects: true })).toBeNull();
  });

  test("an array holding a non-object element is refused even with allowArrayObjects", () => {
    expect(guardObjectBody([{ id: "a" }, "b"], { allowArrayObjects: true })!.status).toBe(400);
    expect(guardObjectBody([null], { allowArrayObjects: true })!.status).toBe(400);
    expect(guardObjectBody([["nested"]], { allowArrayObjects: true })!.status).toBe(400);
  });
});

describe("refuseNonPlainBody", () => {
  class Tag { value = { id: "a" }; }

  test("an object with a root prototype, of any realm, or without a prototype passes, and so does a list of them", () => {
    const bare = Object.assign(Object.create(null), { id: "a" });
    for (const body of [{}, { id: "a" }, JSON.parse('{"__proto__": 1}'), bare, runInNewContext("({ id: 'a' })")]) {
      expect(refuseNonPlainBody(body)).toBeNull();
      expect(refuseNonPlainBody([body, {}])).toBeNull();
    }
    expect(refuseNonPlainBody([])).toBeNull();
    expect(refuseNonPlainBody(runInNewContext("[{ id: 'a' }]"))).toBeNull();
  });

  test("an object passes when no prototype before the root one has a `constructor` of its own", () => {
    const one = Object.assign(Object.create({ id: "a" }), { kind: "human" });
    const two = Object.assign(Object.create(one), { name: "a" });
    for (const body of [one, two, Object.create(Object.create(null)), runInNewContext("Object.create({ id: 'a' })")]) {
      expect(refuseNonPlainBody(body)).toBeNull();
      expect(refuseNonPlainBody([{}, body])).toBeNull();
    }
  });

  test("an object is refused when a prototype before the root one has a `constructor` of its own", () => {
    class SubTag extends Tag {}
    for (const base of [new Tag(), new SubTag(), Tag.prototype, new Map([["id", "a"]]), [{ id: "a" }], new Date(), Buffer.from("a"), new Error("a")]) {
      const one = Object.assign(Object.create(base), { id: "a" });
      for (const body of [one, Object.create(one), [one]]) expect(refuseNonPlainBody(body)?.status, String(base)).toBe(400);
    }
  });

  test("a primitive value, a list in a list and an instance of a class are refused, also as an element of a list", async () => {
    const others = [undefined, null, "text", 7, 7n, true, new Map([["id", "a"]]), new Set(), new Date(), /a/, new Error("a"), Buffer.from("a"), new Float32Array(1), new Tag(), [{}], runInNewContext("new Map()")];
    for (const other of others) {
      for (const body of Array.isArray(other) ? [[other]] : [other, [other], [{}, other]]) {
        const refusal = refuseNonPlainBody(body);
        expect(refusal?.status, String(other)).toBe(400);
        expect(await errorOf(refusal!)).toBe(BODY_MUST_BE_OBJECT_ERROR);
      }
    }
  });
});

describe("bodyMustBeObject — the response shape", () => {
  test("is a 400 whose error field names the rule", async () => {
    const res = bodyMustBeObject();
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe(BODY_MUST_BE_OBJECT_ERROR);
  });
});

describe("bodyMustBeObject — the message follows allowArrayObjects", () => {
  const STRICT = "the write body must be a JSON object";
  const COLLECTION = "the write body must be a JSON object, or an array of them for a collection write";

  test("without the flag it names a single JSON object only", async () => {
    const body = (await bodyMustBeObject().json()) as { error: string; message: string };
    expect(body.error).toBe(BODY_MUST_BE_OBJECT_ERROR);
    expect(body.message).toBe(STRICT);
    expect((await bodyMustBeObject(false).json() as { message: string }).message).toBe(STRICT);
  });

  test("with the flag it admits an array for a collection write", async () => {
    const body = (await bodyMustBeObject(true).json()) as { error: string; message: string };
    expect(body.error).toBe(BODY_MUST_BE_OBJECT_ERROR);
    expect(body.message).toBe(COLLECTION);
  });

  test("guardObjectBody carries the caller's allowArrayObjects into the message", async () => {
    const strict = (await guardObjectBody("abc")!.json()) as { message: string };
    expect(strict.message).toBe(STRICT);
    const collection = (await guardObjectBody([{ id: "a" }, "b"], { allowArrayObjects: true })!.json()) as { message: string };
    expect(collection.message).toBe(COLLECTION);
  });
});
