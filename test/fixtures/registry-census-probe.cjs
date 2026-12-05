// Test-only registration observer, loaded into a disposable Harper process with
// NODE_OPTIONS --require by test/integration/registration-census.test.ts.
//
// It is inert unless REGISTRY_CENSUS_OUT names a directory. On each HTTP worker
// thread it writes a snapshot of the resource registry the running application
// built. It takes Harper's modules from require.cache and loads none of them,
// reads registered values' properties through descriptors (none of their
// getters is invoked), replaces no method and registers nothing. Once the registry has settled it lists the
// application's loaded ES modules through this thread's inspector session
// (a heap query) and records, for each registered value, the module exports
// that hold that same value, and the names in the native MCP tool table.
"use strict";
const { createHash } = require("node:crypto");
const { mkdirSync, renameSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { isMainThread, threadId, workerData } = require("node:worker_threads");
const vm = require("node:vm");

const OUT = process.env.REGISTRY_CENSUS_OUT;
// Test-only fault: "no-registry" reads the registry as absent, "throw" makes the
// read throw. Used to check that an unavailable registry fails the census.
const FAULT = process.env.REGISTRY_CENSUS_FAULT;
const TICK_MS = 200;
const MAX_TICKS = 1500;
const SETTLE_TICKS = 5;
const SKIP_STATIC = new Set(["length", "name", "prototype", "caller", "arguments"]);

function descriptorKind(d) {
  if (!d) return null;
  if ("value" in d) return typeof d.value === "function" ? "method" : "value";
  return "accessor";
}

/** One property descriptor, recorded without reading through a getter. */
function describeProperty(owner, name) {
  const d = Object.getOwnPropertyDescriptor(owner, name);
  const kind = descriptorKind(d);
  if (kind === "method") {
    // A method declared in a class body is non-enumerable; one assigned after
    // the declaration is an enumerable data property.
    return { name, kind, declared: d.enumerable ? "assigned" : "class-body" };
  }
  if (kind === "accessor") return { name, kind, get: typeof d.get === "function", set: typeof d.set === "function" };
  return null;
}

function functionName(fn) {
  const name = dataProperty(fn, "name");
  return typeof name === "string" && name ? name : "(anonymous)";
}

function ownerName(obj) {
  if (typeof obj === "function") return functionName(obj);
  const ctor = dataProperty(obj, "constructor");
  return typeof ctor === "function" ? functionName(ctor) : "(anonymous)";
}

/** Function-valued and accessor properties along a chain, nearest owner first. */
function chainOf(start, stopAt, skip) {
  const chain = [];
  let p = start;
  let depth = 0;
  while (p && !stopAt.includes(p) && depth < 64) {
    const props = Object.getOwnPropertyNames(p)
      .filter((n) => !skip.has(n))
      .map((n) => describeProperty(p, n))
      .filter(Boolean)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    chain.push({ owner: ownerName(p), position: depth, props });
    p = Object.getPrototypeOf(p);
    depth += 1;
  }
  return chain;
}

function dataValue(obj, name) {
  let p = obj;
  for (let i = 0; p && i < 64; i++) {
    const d = Object.getOwnPropertyDescriptor(p, name);
    if (d) return "value" in d ? { kind: "value", value: d.value } : { kind: "accessor" };
    p = Object.getPrototypeOf(p);
  }
  return null;
}

function stringValue(R, name) {
  const v = R && (typeof R === "function" || typeof R === "object") ? dataValue(R, name) : null;
  return v && v.kind === "value" && typeof v.value === "string" ? v.value : null;
}

/**
 * Where the registered value's code is defined: the hash of its source text
 * (a class or function value, or an object's first own method by name), which
 * the test resolves to a file. Native code and plain data have no source.
 */
function sourceOf(R) {
  let fn = null;
  let kind = "none";
  if (typeof R === "function") {
    fn = R;
    kind = "function";
  } else if (R && typeof R === "object") {
    for (const name of Object.getOwnPropertyNames(R).sort()) {
      const v = dataProperty(R, name);
      if (typeof v === "function") {
        fn = v;
        kind = `method ${name}`;
        break;
      }
    }
  }
  if (!fn) return { kind, hash: null };
  let text;
  try {
    text = Function.prototype.toString.call(fn);
  } catch {
    return { kind: "unreadable", hash: null };
  }
  if (/\{\s*\[native code\]\s*\}$/.test(text)) return { kind: "native", hash: null };
  return { kind, hash: createHash("sha256").update(text).digest("hex") };
}

function valueKind(R) {
  if (typeof R === "function") return dataProperty(R, "prototype") ? "class" : "function";
  if (R === null) return "null";
  return typeof R;
}

function describeEntry(key, entry, route) {
  const R = dataProperty(entry, "Resource");
  const types = dataProperty(entry, "exportTypes");
  let exportTypes = null;
  if (types && typeof types === "object") {
    exportTypes = {};
    for (const name of Object.keys(types).sort()) exportTypes[name] = dataProperty(types, name);
  }
  const entryPath = dataProperty(entry, "path");
  const out = {
    key,
    route,
    entryPath: typeof entryPath === "string" ? entryPath : null,
    exportTypes,
    valueKind: valueKind(R),
    className: typeof R === "function" ? functionName(R) : null,
    constructorName: R && typeof R === "object" ? ownerName(Object.getPrototypeOf(R) || R) : null,
    declaredPath: stringValue(R, "path"),
    tableName: stringValue(R, "tableName"),
    databaseName: stringValue(R, "databaseName"),
    source: sourceOf(R),
    staticChain: [],
    prototypeChain: [],
  };
  if (typeof R === "function") {
    out.staticChain = chainOf(R, [Function.prototype, Object], SKIP_STATIC);
    const proto = dataProperty(R, "prototype");
    out.prototypeChain = proto ? chainOf(proto, [Object.prototype], new Set(["constructor"])) : [];
  } else if (R && typeof R === "object") {
    out.prototypeChain = chainOf(R, [Object.prototype], new Set(["constructor"]));
  }
  return out;
}

function harperPaths() {
  const dist = dirname(require.resolve("harper"));
  return { server: join(dist, "server", "Server.js"), threadServer: join(dist, "server", "threads", "threadServer.js") };
}

function dataProperty(obj, name) {
  const d = obj && (typeof obj === "object" || typeof obj === "function") ? Object.getOwnPropertyDescriptor(obj, name) : undefined;
  return d && "value" in d ? d.value : undefined;
}

// Node's own vm.Module accessors, taken when this file loads.
const MODULE_ACCESSORS = (() => {
  const proto = typeof vm.Module === "function" ? vm.Module.prototype : null;
  const get = (name) => {
    const d = proto ? Object.getOwnPropertyDescriptor(proto, name) : undefined;
    return d && typeof d.get === "function" ? d.get : null;
  };
  return { identifier: get("identifier"), status: get("status"), namespace: get("namespace") };
})();
const SOURCE_TEXT_MODULE = typeof vm.SourceTextModule === "function" ? vm.SourceTextModule : null;
// Receives the heap query's result; read and cleared by loadedModules().
const SINK = {};
module.exports.registryCensusSink = SINK;
const MAX_MODULES = 20000;
// The module whose TOOLS export is the native MCP tool table.
const NATIVE_TOOLS_MODULE = "/dist/resources/mcp-tools.js";
const { isProxy } = require("node:util").types;

/**
 * Every evaluated ES module in this thread, as { url, exports: Map<value, name[]> }.
 * The inspector session is this thread's own; besides two Runtime.evaluate
 * lookups of cached modules, the only function it runs is the one below that
 * stores the query result in SINK.
 */
function loadedModules() {
  if (!SOURCE_TEXT_MODULE || !MODULE_ACCESSORS.identifier || !MODULE_ACCESSORS.status || !MODULE_ACCESSORS.namespace) {
    throw new ObservationError("provenance-unavailable", "vm module accessors are not available in this thread");
  }
  let inspector;
  try {
    inspector = require("node:inspector");
  } catch (e) {
    throw new ObservationError("provenance-unavailable", `inspector is not available: ${(e && e.message) || e}`);
  }
  const session = new inspector.Session();
  try {
    session.connect();
  } catch (e) {
    throw new ObservationError("provenance-unavailable", `inspector session refused: ${(e && e.message) || e}`);
  }
  SINK.modules = undefined;
  try {
    const post = (method, params) => {
      let done = false;
      let error;
      let result;
      session.post(method, params, (e, r) => {
        done = true;
        error = e;
        result = r;
      });
      if (!done) throw new ObservationError("provenance-unavailable", `${method} did not answer in this thread`);
      if (error) throw new ObservationError("provenance-read-failed", `${method}: ${error.message || error}`);
      return result;
    };
    const objectOf = (expression) => {
      const r = post("Runtime.evaluate", { expression, includeCommandLineAPI: true, silent: true, objectGroup: "registry-census" });
      if (r.exceptionDetails || !r.result || !r.result.objectId) {
        throw new ObservationError("provenance-read-failed", `could not resolve ${expression}`);
      }
      return r.result.objectId;
    };
    const protoId = objectOf("require('node:vm').SourceTextModule.prototype");
    const sinkId = objectOf(`require(${JSON.stringify(__filename)}).registryCensusSink`);
    const found = post("Runtime.queryObjects", { prototypeObjectId: protoId, objectGroup: "registry-census" });
    post("Runtime.callFunctionOn", {
      objectId: sinkId,
      functionDeclaration: "function (found) { this.modules = found; }",
      arguments: [{ objectId: found.objects.objectId }],
      objectGroup: "registry-census",
    });
    post("Runtime.releaseObjectGroup", { objectGroup: "registry-census" });
  } finally {
    session.disconnect();
  }
  const modules = SINK.modules;
  SINK.modules = undefined;
  if (!Array.isArray(modules)) throw new ObservationError("provenance-read-failed", "the module query returned no list");
  if (modules.length > MAX_MODULES) throw new ObservationError("provenance-read-failed", `more than ${MAX_MODULES} modules`);
  const out = [];
  for (const m of modules) {
    if (!(m instanceof SOURCE_TEXT_MODULE)) continue;
    const url = MODULE_ACCESSORS.identifier.call(m);
    if (typeof url !== "string" || !url.startsWith("file:")) continue;
    if (MODULE_ACCESSORS.status.call(m) !== "evaluated") continue;
    const ns = MODULE_ACCESSORS.namespace.call(m);
    const exports = new Map();
    const named = new Map();
    for (const name of Object.keys(ns)) {
      let d;
      try {
        d = Object.getOwnPropertyDescriptor(ns, name);
      } catch {
        continue; // an uninitialized binding holds no registered value
      }
      const v = d && "value" in d ? d.value : undefined;
      if (v === null || (typeof v !== "object" && typeof v !== "function")) continue;
      exports.set(v, [...(exports.get(v) || []), name]);
      named.set(name, v);
    }
    out.push({ url, exports, named });
  }
  return out;
}

/**
 * The native MCP tool table: its keys, and for each entry its `def.name` and
 * whether its `impl` is a function. Read through descriptors only.
 */
function nativeToolsOf(modules) {
  const found = modules.filter((m) => m.url.endsWith(NATIVE_TOOLS_MODULE));
  if (found.length !== 1) return { error: `expected one loaded ${NATIVE_TOOLS_MODULE}, found ${found.length}` };
  const table = found[0].named.get("TOOLS");
  if (!table || typeof table !== "object" || isProxy(table) || Object.getPrototypeOf(table) !== Object.prototype) {
    return { url: found[0].url, error: "TOOLS is not a plain object" };
  }
  const tools = {};
  for (const name of Object.getOwnPropertyNames(table).sort()) {
    const entry = dataProperty(table, name);
    const def = dataProperty(entry, "def");
    tools[name] = { defName: stringValue(def, "name"), impl: typeof dataProperty(entry, "impl") === "function" };
  }
  return { url: found[0].url, tools };
}

/** Each registered value's suppliers: "<module url>#<export name>" for every export holding that value. */
function suppliersOf(entries, values) {
  const modules = loadedModules();
  const byValue = new Map();
  for (const { url, exports } of modules) {
    for (const [v, names] of exports) for (const name of names) byValue.set(v, [...(byValue.get(v) || []), `${url}#${name}`]);
  }
  for (const e of entries) e.suppliers = [...new Set(byValue.get(values.get(e)) || [])].sort();
  return { modules: modules.map((m) => m.url).sort(), nativeTools: nativeToolsOf(modules) };
}

class ObservationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function readRegistry(paths) {
  const loaded = require.cache[paths.server];
  if (!loaded) return { harperLoaded: false, resources: undefined };
  let resources = dataProperty(dataProperty(loaded.exports, "server"), "resources");
  if (FAULT === "no-registry") resources = undefined;
  if (FAULT === "throw") throw new ObservationError("registry-read-failed", "registry read failed (injected)");
  return { harperLoaded: true, resources };
}

function snapshot(paths, state) {
  const { harperLoaded, resources } = readRegistry(paths);
  if (!harperLoaded) return { status: "pending", reason: "harper-not-loaded" };
  if (!(resources instanceof Map)) {
    throw new ObservationError("registry-unavailable", "harper.server.resources is absent or is not a registry");
  }
  // Map's own methods, so a subclass override cannot run here.
  const entries = [];
  const values = new Map();
  const add = (key, entry, route) => {
    const e = describeEntry(key, entry, route);
    values.set(e, dataProperty(entry, "Resource"));
    entries.push(e);
  };
  for (const key of Map.prototype.keys.call(resources)) add(key, Map.prototype.get.call(resources, key), "static");
  const params = dataProperty(resources, "paramRoutes");
  for (const r of Array.isArray(params) ? params : []) add(dataProperty(r, "pattern"), dataProperty(r, "entry"), "param");
  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const version = dataProperty(resources, "registrationVersion");
  if (typeof version !== "number" || !Number.isFinite(version)) {
    throw new ObservationError("registry-read-failed", `the registry's registrationVersion is ${String(version)}, not a finite number`);
  }
  return { status: "ok", registrationVersion: version, count: entries.length, entries, values, componentsLoaded: state.componentsLoaded };
}

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${threadId}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, file);
}

function start() {
  mkdirSync(OUT, { recursive: true });
  const file = join(OUT, `thread-${threadId}.json`);
  const paths = harperPaths();
  const state = { componentsLoaded: false, signalAttached: false, lastVersion: undefined, stable: 0 };
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    let record;
    try {
      if (!state.signalAttached) {
        const ts = require.cache[paths.threadServer];
        const signal = ts ? dataProperty(ts.exports, "whenComponentsLoaded") : undefined;
        if (signal && typeof signal.then === "function") {
          state.signalAttached = true;
          signal.then(() => { state.componentsLoaded = true; }, () => {});
        }
      }
      const { values, ...s } = snapshot(paths, state);
      if (s.status === "ok") {
        state.stable = state.componentsLoaded && s.registrationVersion === state.lastVersion ? state.stable + 1 : 0;
        state.lastVersion = s.registrationVersion;
      }
      const settled = s.status === "ok" && state.componentsLoaded && state.stable >= SETTLE_TICKS;
      // Suppliers are read once per settled registry version (the module query is a heap scan).
      if (settled && (!state.suppliers || state.suppliers.version !== s.registrationVersion)) {
        const { modules, nativeTools } = suppliersOf(s.entries, values);
        state.suppliers = { version: s.registrationVersion, modules, nativeTools, byKey: new Map(s.entries.map((e) => [e.key, e.suppliers])) };
      }
      if (settled) {
        for (const e of s.entries) e.suppliers = state.suppliers.byKey.get(e.key) || [];
        s.modules = state.suppliers.modules;
        s.nativeTools = state.suppliers.nativeTools;
      }
      record = { ...s, settled, stableTicks: state.stable };
    } catch (e) {
      const code = e instanceof ObservationError ? e.code : "observer-error";
      record = { status: "error", error: { code, message: String((e && e.message) || e) } };
    }
    try {
      writeAtomic(file, { schema: 1, threadId, pid: process.pid, tick: ticks, writtenAt: Date.now(), ...record });
    } catch {
      // The reader reports a missing or stale snapshot; nothing to do here.
    }
    if (ticks >= MAX_TICKS) clearInterval(timer);
  }, TICK_MS);
  if (typeof timer.unref === "function") timer.unref();
}

if (OUT && !isMainThread && workerData && workerData.name === "http") start();
