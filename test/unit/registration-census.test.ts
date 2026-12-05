// Unit checks for the registration census helpers
// (test/helpers/registration-census.ts). The real-Harper comparison lives in
// test/integration/registration-census.test.ts.
import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CensusObservationError,
  censusFromDir,
  compareMounts,
  snapshotUnchangedAfter,
  compareRegistrations,
  expandConfigGlob,
  moduleExportNames,
  mountsFromStatus,
  normalizeEntries,
  readSnapshotDir,
  reconcileInputs,
  type SourceIndex,
  validateSnapshot,
  type CensusManifest,
  type ProbeEntry,
  type ProbeSnapshot,
} from "../helpers/registration-census";
import { tempDir } from "../helpers/temp-dir";

const NOW = 1_000_000;

function entry(key: string, staticLayers: [string, string[]][], extra: Partial<ProbeEntry> = {}): ProbeEntry {
  return {
    key,
    route: "static",
    entryPath: key,
    exportTypes: null,
    valueKind: "class",
    className: key,
    constructorName: null,
    declaredPath: null,
    tableName: null,
    databaseName: null,
    source: { kind: "function", hash: `hash-${key}` },
    suppliers: [`file:///c/dist/resources/Adapter.js#${key}`],
    staticChain: staticLayers.map(([owner, names], position) => ({
      owner,
      position,
      props: names.map((n) => ({ name: n.replace(/=assigned$/, ""), kind: "method" as const, declared: n.endsWith("=assigned") ? ("assigned" as const) : ("class-body" as const) })),
    })),
    prototypeChain: [],
    ...extra,
  };
}

const BASE: [string, string[]] = ["Resource", ["get=assigned", "post=assigned"]];
const LABEL = (url: string) => url.replace("file:///c/", "");
const SOURCES: SourceIndex = new Map([
  ["hash-Adapter", ["dist/resources/Adapter.js"]],
  ["hash-adapter", ["dist/resources/Adapter.js"]],
]);
const ENTRIES = [
  entry("Adapter", [["Adapter", ["connect=assigned"]], BASE]),
  entry("adapter", [["adapter", []], ["Adapter", ["connect=assigned"]], BASE]),
];

function snapshot(over: Partial<ProbeSnapshot> = {}): ProbeSnapshot {
  return {
    schema: 1,
    threadId: 1,
    tick: 9,
    writtenAt: NOW,
    status: "ok",
    registrationVersion: 4,
    count: ENTRIES.length,
    entries: ENTRIES,
    componentsLoaded: true,
    settled: true,
    modules: ["file:///c/dist/resources/Adapter.js"],
    ...over,
  };
}

function manifest(): CensusManifest {
  return {
    schema: 1,
    bases: { "Resource.static": "get=assigned post=assigned" },
    resources: normalizeEntries(ENTRIES, { "Resource.static": "get=assigned post=assigned" }, SOURCES, LABEL),
    unfamiliar: [],
    inputs: { config: {}, schemas: {}, modules: {}, overrides: {} },
    states: { only: { resources: {}, mounts: { http: [], upgrade: [], websocket: [] } } },
  };
}

function observationCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof CensusObservationError) return err.code;
    throw err;
  }
  return "no error";
}

describe("registry snapshot validation", () => {
  test("a complete settled snapshot is accepted", () => {
    expect(validateSnapshot(snapshot(), { now: NOW }).entries).toHaveLength(2);
  });

  test("an observer error is reported by its typed code", () => {
    const raw = snapshot({ status: "error", error: { code: "registry-unavailable", message: "absent" }, entries: undefined });
    expect(observationCode(() => validateSnapshot(raw, { now: NOW }))).toBe("registry-unavailable");
  });

  test("a snapshot taken before loading finished is incomplete", () => {
    expect(observationCode(() => validateSnapshot(snapshot({ componentsLoaded: false, settled: false }), { now: NOW }))).toBe("incomplete-snapshot");
    expect(observationCode(() => validateSnapshot(snapshot({ settled: false }), { now: NOW }))).toBe("incomplete-snapshot");
    expect(observationCode(() => validateSnapshot(snapshot({ status: "pending", entries: undefined }), { now: NOW }))).toBe("incomplete-snapshot");
  });

  test("an empty, malformed or stale snapshot is refused", () => {
    expect(observationCode(() => validateSnapshot(snapshot({ entries: [], count: 0 }), { now: NOW }))).toBe("empty-registry");
    expect(observationCode(() => validateSnapshot(snapshot({ count: 5 }), { now: NOW }))).toBe("malformed-snapshot");
    expect(observationCode(() => validateSnapshot({ schema: 2 }, { now: NOW }))).toBe("malformed-snapshot");
    expect(observationCode(() => validateSnapshot(snapshot(), { now: NOW + 60_000, maxAgeMs: 10_000 }))).toBe("stale-snapshot");
    expect(observationCode(() => validateSnapshot(snapshot({ modules: [] }), { now: NOW }))).toBe("provenance-unavailable");
    expect(observationCode(() => validateSnapshot(snapshot({ modules: undefined }), { now: NOW }))).toBe("provenance-unavailable");
    const noSuppliers = ENTRIES.map((e) => ({ ...e, suppliers: undefined }));
    expect(observationCode(() => validateSnapshot(snapshot({ entries: noSuppliers }), { now: NOW }))).toBe("malformed-snapshot");
  });

  test("a missing, nonnumeric or nonfinite registrationVersion is refused; version 0 is accepted", () => {
    expect(observationCode(() => validateSnapshot(snapshot({ registrationVersion: undefined }), { now: NOW }))).toBe("malformed-snapshot");
    expect(observationCode(() => validateSnapshot(snapshot({ registrationVersion: null }), { now: NOW }))).toBe("malformed-snapshot");
    expect(observationCode(() => validateSnapshot(snapshot({ registrationVersion: "4" as unknown as number }), { now: NOW }))).toBe("malformed-snapshot");
    expect(observationCode(() => validateSnapshot(snapshot({ registrationVersion: Number.NaN }), { now: NOW }))).toBe("malformed-snapshot");
    expect(validateSnapshot(snapshot({ registrationVersion: 0 }), { now: NOW }).registrationVersion).toBe(0);
  });

  test("a directory with no snapshot is refused", () => {
    expect(observationCode(() => readSnapshotDir(join(tempDir("census-unit"), "absent")))).toBe("no-snapshot");
  });

  test("the re-read must be a snapshot written after the given time that reports the same registrations", async () => {
    const dir = tempDir("census-unit");
    const first = validateSnapshot(snapshot(), { now: NOW });
    writeFileSync(join(dir, "thread-1.json"), JSON.stringify(snapshot({ writtenAt: NOW })));
    const opts = { timeoutMs: 200, pollMs: 20, now: () => NOW + 10 };
    let code: string = "no error";
    await snapshotUnchangedAfter(dir, first, NOW, opts).catch((err) => (code = err instanceof CensusObservationError ? err.code : String(err)));
    expect(code).toBe("stale-snapshot");
    writeFileSync(join(dir, "thread-1.json"), JSON.stringify(snapshot({ writtenAt: NOW + 5 })));
    expect((await snapshotUnchangedAfter(dir, first, NOW, opts)).writtenAt).toBe(NOW + 5);
    writeFileSync(join(dir, "thread-2.json"), JSON.stringify(snapshot({ threadId: 2, writtenAt: NOW })));
    code = "no error";
    await snapshotUnchangedAfter(dir, first, NOW, opts).catch((err) => (code = err instanceof CensusObservationError ? err.code : String(err)));
    expect(code).toBe("stale-snapshot");
    rmSync(join(dir, "thread-2.json"));
    writeFileSync(join(dir, "thread-1.json"), JSON.stringify(snapshot({ writtenAt: NOW + 5, registrationVersion: 5 })));
    code = "no error";
    await snapshotUnchangedAfter(dir, first, NOW, opts).catch((err) => (code = err instanceof CensusObservationError ? err.code : String(err)));
    expect(code).toBe("incomplete-snapshot");
  });

  test("worker snapshots that report different registries are refused as ambiguous", () => {
    const dir = tempDir("census-unit");
    writeFileSync(join(dir, "thread-1.json"), JSON.stringify(snapshot()));
    writeFileSync(join(dir, "thread-2.json"), JSON.stringify(snapshot({ threadId: 2 })));
    expect(censusFromDir(dir, { now: NOW }).entries).toHaveLength(2);
    writeFileSync(join(dir, "thread-2.json"), JSON.stringify(snapshot({ threadId: 2, count: 1, entries: ENTRIES.slice(0, 1) })));
    expect(observationCode(() => censusFromDir(dir, { now: NOW }))).toBe("ambiguous-snapshot");
  });
});

describe("registration comparison", () => {
  test("identical registrations produce no difference", () => {
    expect(compareRegistrations(normalizeEntries(ENTRIES, manifest().bases, SOURCES, LABEL), manifest(), "only")).toEqual([]);
  });

  test("an added and a removed registration are named", () => {
    const observed = normalizeEntries([ENTRIES[0], entry("Extra", [BASE])], manifest().bases, SOURCES, LABEL);
    const diffs = compareRegistrations(observed, manifest(), "only");
    expect(diffs.some((d) => d.startsWith("added registration Extra"))).toBe(true);
    expect(diffs).toContain("removed registration adapter");
  });

  test("an assigned static on a parent changes the owner seen through its alias", () => {
    const changed = [
      entry("Adapter", [["Adapter", ["connect=assigned", "get=assigned"]], BASE]),
      entry("adapter", [["adapter", []], ["Adapter", ["connect=assigned", "get=assigned"]], BASE]),
    ];
    const diffs = compareRegistrations(normalizeEntries(changed, manifest().bases, SOURCES, LABEL), manifest(), "only");
    expect(diffs).toContain("adapter static member get: owner expected Resource (assigned), observed Adapter (assigned)");
    expect(diffs).toContain("Adapter static member get: owner expected Resource (assigned), observed Adapter (assigned)");
  });

  test("an accessor added to an inherited layer is named", () => {
    const m = manifest();
    const changed = ENTRIES.map((e) => ({ ...e, staticChain: e.staticChain.map((l) => ({ ...l, props: [...l.props] })) }));
    changed[1].staticChain[1].props.push({ name: "zone", kind: "accessor", get: true, set: false });
    const diffs = compareRegistrations(normalizeEntries(changed, m.bases, SOURCES, LABEL), m, "only");
    expect(diffs).toContain('adapter static layer 1: expected "Adapter connect=assigned", observed "Adapter connect=assigned zone{get}"');
    expect(diffs).toContain("adapter static member zone: owner expected none, observed Adapter (accessor get)");
  });

  test("a changed supplier of a registered value is named", () => {
    const m = manifest();
    const moved = [{ ...ENTRIES[0], suppliers: ["file:///c/dist/resources/Other.js#Adapter"] }, ENTRIES[1]];
    expect(compareRegistrations(normalizeEntries(moved, m.bases, SOURCES, LABEL), m, "only")).toEqual([
      'Adapter suppliers: expected ["dist/resources/Adapter.js#Adapter"], observed ["dist/resources/Other.js#Adapter"]',
    ]);
    const unreadable = [{ ...ENTRIES[0], suppliers: ["no-separator"] }];
    expect(observationCode(() => normalizeEntries(unreadable, m.bases, SOURCES, LABEL))).toBe("malformed-snapshot");
  });

  test("a changed database and a changed source are named", () => {
    const m = manifest();
    m.resources.Adapter.database = "d1";
    const moved: SourceIndex = new Map([...SOURCES, ["hash-Adapter", ["dist/resources/Other.js"]]]);
    const observed = normalizeEntries([{ ...ENTRIES[0], databaseName: "d2" }, ENTRIES[1]], m.bases, moved, LABEL);
    const diffs = compareRegistrations(observed, m, "only");
    expect(diffs).toContain("Adapter database: expected d1, observed d2");
    expect(diffs).toContain("Adapter source: expected dist/resources/Adapter.js, observed dist/resources/Other.js");
  });

  test("a new registered non-class value is a new unfamiliar registration", () => {
    const value = entry("SOME_SET", [], { valueKind: "object", className: null, constructorName: "Set" });
    const m = manifest();
    m.resources.SOME_SET = normalizeEntries([value], m.bases, SOURCES, LABEL).SOME_SET;
    const diffs = compareRegistrations(normalizeEntries([...ENTRIES, value], m.bases, SOURCES, LABEL), m, "only");
    expect(diffs).toEqual(["new unfamiliar registration SOME_SET"]);
  });
});

describe("HTTP mount observation", () => {
  const status = (byPort: Record<string, unknown>) => ({ middlewareChains: { http: byPort, upgrade: {}, websocket: {} } });
  const routes = [{ urlPath: "/a", order: ["x", "y"] }, { order: ["x", "rest"] }];

  test("only this instance's listener is read", () => {
    const m = mountsFromStatus(status({ "127.0.0.1:5001": routes }), "http://127.0.0.1:5001");
    expect(m.http).toEqual([{ host: null, urlPath: null, order: ["x", "rest"] }, { host: null, urlPath: "/a", order: ["x", "y"] }]);
  });

  test("a chain for another port is refused, not substituted", () => {
    expect(observationCode(() => mountsFromStatus(status({ "127.0.0.1:5002": routes }), "http://127.0.0.1:5001"))).toBe("extra-listener");
    expect(observationCode(() => mountsFromStatus(status({}), "http://127.0.0.1:5001"))).toBe("wrong-port");
    expect(observationCode(() => mountsFromStatus({ middlewareChains: null }, "http://127.0.0.1:5001"))).toBe("mounts-unavailable");
  });

  test("an added path and a changed handler order are named", () => {
    const expected = { http: [{ host: null, urlPath: null, order: ["x", "rest"] }], upgrade: [], websocket: [] };
    const observed = { http: [{ host: null, urlPath: "/a", order: ["x"] }, { host: null, urlPath: null, order: ["rest", "x"] }], upgrade: [], websocket: [] };
    expect(compareMounts(observed, expected, "s")).toEqual([
      'added s http mount (any host) path "/a" [x]',
      "s http mount (any host) (any path) handler order: expected [x, rest], observed [rest, x]",
    ]);
  });

  test("a host and path the manifest lists twice is named, even when the later row matches", () => {
    const expected = { http: [{ host: null, urlPath: "/a", order: ["y"] }, { host: null, urlPath: "/a", order: ["x"] }], upgrade: [], websocket: [] };
    const observed = { http: [{ host: null, urlPath: "/a", order: ["x"] }], upgrade: [], websocket: [] };
    expect(compareMounts(observed, expected, "s")).toEqual(["s http: the manifest lists a host and path more than once"]);
  });

  test("a host on an existing path is a different mount", () => {
    const expected = { http: [{ host: null, urlPath: "/a", order: ["x"] }], upgrade: [], websocket: [] };
    const observed = { http: [{ host: "h.example", urlPath: "/a", order: ["x"] }], upgrade: [], websocket: [] };
    expect(compareMounts(observed, expected, "s")).toEqual(['added s http mount host "h.example" path "/a" [x]', 'removed s http mount (any host) path "/a"']);
    const parsed = mountsFromStatus(status({ "127.0.0.1:5001": [{ host: "h.example", urlPath: "/a", order: ["x"] }] }), "http://127.0.0.1:5001");
    expect(parsed.http).toEqual([{ host: "h.example", urlPath: "/a", order: ["x"] }]);
  });

  test("an unset host and a literal * host are different mounts", () => {
    const expected = { http: [{ host: null, urlPath: "/a", order: ["x"] }], upgrade: [], websocket: [] };
    const observed = { http: [{ host: "*", urlPath: "/a", order: ["x"] }], upgrade: [], websocket: [] };
    expect(compareMounts(observed, expected, "s")).toEqual(['added s http mount host "*" path "/a" [x]', 'removed s http mount (any host) path "/a"']);
  });
});

describe("configured input reconciliation", () => {
  function component(): string {
    const root = tempDir("census-unit");
    mkdirSync(join(root, "schemas"));
    mkdirSync(join(root, "dist", "resources"), { recursive: true });
    writeFileSync(join(root, "config.yaml"), "rest: true\ngraphqlSchema:\n  files: schemas/*.graphql\njsResource:\n  files: dist/resources/*.js\n");
    writeFileSync(join(root, "schemas", "a.graphql"), 'type Thing @table(database: "d") @export {\n  id: ID @primaryKey\n}\n');
    writeFileSync(join(root, "dist", "resources", "Adapter.js"), "export class Adapter {}\nexport class adapter extends Adapter {}\n");
    return root;
  }
  const observed = () => ({
    ...normalizeEntries(ENTRIES, manifest().bases, SOURCES, LABEL),
    ...normalizeEntries([entry("Thing", [BASE], { tableName: "Thing" })], manifest().bases, SOURCES, LABEL),
  });
  const inputs = (): CensusManifest["inputs"] => ({
    config: { rest: { handlers: ["rest"] }, graphqlSchema: {}, jsResource: {} },
    schemas: { "schemas/a.graphql": { Thing: "Thing" } },
    modules: { "dist/resources/Adapter.js": ["Adapter", "adapter"] },
    overrides: {},
  });
  const mounts = [{ http: [{ host: null, urlPath: null, order: ["rest"] }], upgrade: [], websocket: [] }];

  test("a fully resolved component produces no difference", () => {
    const m = { ...manifest(), inputs: inputs() };
    expect(reconcileInputs(component(), observed(), mounts, m)).toEqual([]);
  });

  test("an unresolved module, schema file and claim are each named", () => {
    const root = component();
    writeFileSync(join(root, "dist", "resources", "Extra.js"), "export const x = 1;\n");
    writeFileSync(join(root, "schemas", "b.graphql"), 'type Other @table(database: "d") {\n  id: ID @primaryKey\n}\n');
    const m = { ...manifest(), inputs: inputs() };
    m.inputs.modules["dist/resources/Adapter.js"] = ["Adapter", "adapter", "Thing"];
    const diffs = reconcileInputs(root, observed(), [{ http: [{ host: null, urlPath: null, order: ["rest", "auth"] }], upgrade: [], websocket: [] }], m);
    expect(diffs).toContain("unresolved resource module dist/resources/Extra.js");
    expect(diffs).toContain("unresolved schema file schemas/b.graphql");
    expect(diffs).toContain("resource module dist/resources/Adapter.js claims Thing, which it does not export");
    expect(diffs).toContain("mount handler auth is claimed by no configured input");
  });

  test("an unlisted export of a registered key and a value defined elsewhere are named", () => {
    const root = component();
    writeFileSync(join(root, "dist", "resources", "Other.js"), "export { Adapter } from './Adapter.js';\nexport const y = 1;\n");
    const m = { ...manifest(), inputs: inputs() };
    m.inputs.modules["dist/resources/Other.js"] = [];
    const obs = observed();
    obs.adapter = { ...obs.adapter, source: "dist/resources/Other.js" };
    const diffs = reconcileInputs(root, obs, mounts, m);
    expect(diffs).toContain("resource module dist/resources/Other.js exports registered key Adapter, which the manifest does not list for it");
    expect(diffs).toContain("registration adapter is defined in dist/resources/Other.js, which the manifest does not list as registering it");
  });

  test("a key listed by two resource modules is allowed only where the manifest declares it", () => {
    const root = component();
    writeFileSync(join(root, "dist", "resources", "Other.js"), "export { Adapter } from './Adapter.js';\n");
    const m = { ...manifest(), inputs: inputs() };
    m.inputs.modules["dist/resources/Other.js"] = ["Adapter"];
    expect(reconcileInputs(root, observed(), mounts, m)).toEqual([
      "registration Adapter is registered by dist/resources/Adapter.js, dist/resources/Other.js; the manifest declares no override for it",
    ]);
    m.inputs.overrides = { Adapter: ["dist/resources/Other.js", "dist/resources/Adapter.js"] };
    expect(reconcileInputs(root, observed(), mounts, m)).toEqual([]);
    m.inputs.overrides = { Adapter: ["dist/resources/Other.js"], Gone: ["dist/resources/Adapter.js"] };
    expect(reconcileInputs(root, observed(), mounts, m)).toEqual([
      "override for Adapter declares dist/resources/Other.js; registered by dist/resources/Adapter.js, dist/resources/Other.js",
      "override for Gone names no registering input",
    ]);
  });

  test("an unsupported file pattern is unresolved, not empty", () => {
    expect(() => expandConfigGlob(component(), "dist/**/*.js")).toThrow("cannot resolve configured file pattern");
  });

  test("export names are read from module syntax", () => {
    expect(moduleExportNames("export class A {}\nexport const B = 1, C = 2;\nexport { D as E };\nexport default class {}\n")).toEqual(["A", "B", "C", "E", "default"]);
  });
});
