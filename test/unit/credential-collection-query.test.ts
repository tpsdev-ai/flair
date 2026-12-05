import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  CREDENTIAL_QUERY_ATTRIBUTES,
  credentialCollectionQueryAllowed,
  credentialQueryRefusal,
  withoutTokenHash,
  withoutTokenHashes,
} from "../../resources/credential-collection-query.ts";

const allowed = (target: any) => credentialCollectionQueryAllowed(target);
const cond = (attribute: unknown, extra: Record<string, unknown> = {}) => ({ attribute, comparator: "equals", value: "x", ...extra });
/** Query-string pairs as Harper's RequestTarget carries them (a URLSearchParams whose `sort` is null). */
const pairs = (query: string) => Object.assign(new URLSearchParams(query), { sort: null });

describe("CREDENTIAL_QUERY_ATTRIBUTES", () => {
  test("is every Credential schema attribute except tokenHash", () => {
    const schema = readFileSync(new URL("../../schemas/agent.graphql", import.meta.url), "utf8");
    const block = schema.slice(schema.indexOf("type Credential "), schema.indexOf("}", schema.indexOf("type Credential ")));
    const attributes = [...block.matchAll(/^\s+([A-Za-z]+):/gm)].map((m) => m[1]);
    expect(attributes).toContain("tokenHash");
    expect([...CREDENTIAL_QUERY_ATTRIBUTES].sort()).toEqual(attributes.filter((a) => a !== "tokenHash").sort());
    expect(Object.isFrozen(CREDENTIAL_QUERY_ATTRIBUTES)).toBe(true);
  });
});

describe("credentialCollectionQueryAllowed — conditions", () => {
  test("listed attributes in each condition form are accepted", () => {
    expect(allowed({})).toBe(true);
    expect(allowed({ conditions: [cond("kind"), cond(["label", "length"])] })).toBe(true);
    expect(allowed({ conditions: cond("status") })).toBe(true);
    expect(allowed({ conditions: new Set([cond("status")]) })).toBe(true);
    expect(allowed({ conditions: [{ conditions: [cond("kind"), { conditions: [cond("label")], operator: "and" }], operator: "or" }] })).toBe(true);
    expect(allowed({ conditions: [cond("createdAt", { comparator: "gt", chainedConditions: [{ attribute: null, comparator: "lt", value: "z" }], operator: "and" })] })).toBe(true);
    expect(allowed(pairs("principalId=x&status=active"))).toBe(true);
  });

  test("tokenHash is refused in each condition form", () => {
    for (const target of [
      { conditions: [cond("tokenHash")] },
      { conditions: cond("tokenHash") },
      { conditions: new Set([cond("tokenHash")]) },
      { conditions: [cond(["tokenHash", "length"])] },
      { conditions: [cond("kind"), { conditions: [cond("label"), { conditions: [cond("tokenHash")] }], operator: "or" }] },
      { conditions: [cond("createdAt", { chainedConditions: [{ attribute: "tokenHash", comparator: "lt", value: "z" }] })] },
      pairs("principalId=x&tokenHash=y"),
    ]) expect(allowed(target)).toBe(false);
  });

  test("unrecognised condition shapes are refused", () => {
    for (const target of [
      { conditions: [{ ...cond("kind"), 0: "tokenHash" }] },
      { conditions: [{ conditions: [cond("status")], name: "kind" }] },
      { conditions: [{ conditions: [cond("status")], select: ["id"] }] },
      { conditions: [cond("kind", { operator: "xor" })] },
      { conditions: ["kind"] },
      { conditions: [["kind", "x", "y"]] },
      { conditions: [cond(42)] },
      { conditions: [cond(null)] },
      { conditions: [cond("createdAt", { chainedConditions: [{ attribute: null, chainedConditions: [] }] })] },
      { conditions: [cond("kind")], operator: "xor" },
      { conditions: [cond("kind")], parseError: new Error("unknown query function call") },
      { conditions: 5 },
      new URLSearchParams("principalId=x"),
    ]) expect(allowed(target)).toBe(false);
  });

  test("nesting deeper than the bound is refused", () => {
    let group: any = cond("kind");
    for (let i = 0; i < 20; i++) group = { conditions: [group] };
    expect(allowed({ conditions: [group] })).toBe(false);
  });
});

describe("credentialCollectionQueryAllowed — sort, select and property", () => {
  test("listed attributes are accepted", () => {
    expect(allowed({ sort: { attribute: "label", descending: true, next: { attribute: "createdAt" } } })).toBe(true);
    expect(allowed({ sort: "-label" })).toBe(true);
    expect(allowed({ sort: ["label", { attribute: "kind" }] })).toBe(true);
    expect(allowed({ select: "label" })).toBe(true);
    expect(allowed({ select: Object.assign(["id", "label"], { asArray: true }) })).toBe(true);
    expect(allowed({ select: ["id", ["label"], { name: "webauthnTransports" }] })).toBe(true);
    expect(allowed({ property: "label" })).toBe(true);
  });

  test("tokenHash and unknown attributes are refused", () => {
    for (const target of [
      { sort: { attribute: "tokenHash" } },
      { sort: { attribute: "label", next: { attribute: "tokenHash", descending: true } } },
      { sort: "+tokenHash" },
      { sort: ["label", "tokenHash"] },
      { sort: { attribute: ["tokenHash", "length"] } },
      { select: "tokenHash" },
      { select: ["id", "tokenHash"] },
      { select: ["id", ["label", ["tokenHash"]]] },
      { select: { name: "tokenHash" } },
      { select: { name: "label", select: ["tokenHash"] } },
      { select: Object.assign(["id"], { name: "tokenHash" }) },
      { select: "*" },
      { select: ["notAnAttribute"] },
      { property: "tokenHash" },
    ]) expect(allowed(target)).toBe(false);
  });

  test("unrecognised sort and select shapes are refused", () => {
    for (const target of [
      { sort: { attribute: "label", by: "tokenHash" } },
      { sort: { attribute: "label", descending: "yes" } },
      { sort: [] },
      { sort: 5 },
      { select: Object.assign(["id"], { asArray: 1 }) },
      { select: Object.assign(["id"], { extra: true }) },
      { select: { name: "label", alias: "x" } },
      { select: [5] },
      { property: ["label"] },
    ]) expect(allowed(target)).toBe(false);
  });
});

test("credentialQueryRefusal is a 400 naming the listed attributes", async () => {
  const res = credentialQueryRefusal();
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({
    error: "unsupported_query",
    message: `a Credential collection query filters, sorts and selects only these attributes: ${CREDENTIAL_QUERY_ATTRIBUTES.join(", ")}`,
  });
});

describe("withoutTokenHash", () => {
  test("a record row loses tokenHash; an array row loses the tokenHash position", async () => {
    expect(withoutTokenHash({ id: "c", tokenHash: "h", label: "l" }, undefined)).toEqual({ id: "c", label: "l" });
    expect(withoutTokenHash(["c", "h", "l"], Object.assign(["id", "tokenHash", "label"], { asArray: true }))).toEqual(["c", "l"]);
    expect(withoutTokenHash(["c", "h"], ["id", { name: "tokenHash" }])).toEqual(["c"]);
    expect(withoutTokenHash("h", "tokenHash")).toBeNull();
    expect(withoutTokenHash("l", "label")).toBe("l");
    const rows: unknown[] = [];
    for await (const row of withoutTokenHashes([{ id: "c", tokenHash: "h" }, ["c", "h"]], ["id", "tokenHash"])) rows.push(row);
    expect(rows).toEqual([{ id: "c" }, ["c"]]);
  });

  test("an array result stays an array and keeps its count metadata", () => {
    const page: any = [{ id: "c", tokenHash: "h" }];
    page.recordCount = 3;
    const safe = withoutTokenHashes(page, undefined);
    expect(Array.isArray(safe)).toBe(true);
    expect(safe).toEqual([{ id: "c" }]);
    expect((safe as any).recordCount).toBe(3);
  });

  const ROWS = [
    { id: "c1", principalId: "agent-a", kind: "bearer-token", label: "one", tokenHash: "h1" },
    { id: "c2", principalId: "agent-a", kind: "webauthn", label: "two", tokenHash: "h2", webauthnCounter: 3 },
    { id: "c3", principalId: "agent-a", kind: "idp", tokenHash: "h3", idpSubject: "s" },
  ];
  const SAFE_ROWS = ROWS.map(({ tokenHash, ...safe }) => safe);

  /** Asserts `withoutTokenHashes(source)` is an async stream that pulls no source row before the first read, one on it, and strips tokenHash. */
  async function expectStrippedStream(source: AsyncIterable<unknown> | Iterable<unknown>, pulled: () => number) {
    const result = withoutTokenHashes(source, undefined);
    expect(pulled()).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pulled()).toBe(0);
    expect(Array.isArray(result)).toBe(false);
    const stream = result as AsyncGenerator<unknown>;
    expect(typeof stream[Symbol.asyncIterator]).toBe("function");
    const first = await stream.next();
    expect(pulled()).toBe(1);
    const rows: unknown[] = [first.value];
    for await (const row of stream) rows.push(row);
    expect(rows).toStrictEqual(SAFE_ROWS);
    expect(pulled()).toBe(ROWS.length);
  }

  test("a non-array async iterable is streamed lazily without tokenHash", async () => {
    let pulled = 0;
    const source: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        let i = 0;
        return {
          next: async () => i < ROWS.length ? (pulled++, { value: ROWS[i++], done: false }) : { value: undefined, done: true },
        };
      },
    };
    await expectStrippedStream(source, () => pulled);
  }, 5_000);

  test("a sync generator is streamed lazily without tokenHash", async () => {
    let pulled = 0;
    const source = (function* () {
      for (const row of ROWS) { pulled++; yield row; }
    })();
    await expectStrippedStream(source, () => pulled);
  }, 5_000);
});
