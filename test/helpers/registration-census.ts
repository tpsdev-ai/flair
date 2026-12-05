// Registration census: compare the running application's resource
// registrations, method descriptors and HTTP mounts with an explicit expected
// manifest (test/fixtures/registration-census-manifest.json).
//
// The in-process observer (test/fixtures/registry-census-probe.cjs) writes the
// registry snapshot; this module validates it, normalizes it and reports every
// difference by name. Nothing here updates the manifest: a difference fails.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import ts from "typescript";
import { startHarper, stopHarper, type HarperInstance } from "./harper-lifecycle";
import { assertProductionAuth, withProductionAuth } from "./production-auth";

export type CensusObservationCode =
  | "no-snapshot"
  | "malformed-snapshot"
  | "ambiguous-snapshot"
  | "incomplete-snapshot"
  | "stale-snapshot"
  | "empty-registry"
  | "registry-unavailable"
  | "registry-read-failed"
  | "provenance-unavailable"
  | "provenance-read-failed"
  | "observer-error"
  | "mounts-unavailable"
  | "wrong-port"
  | "extra-listener";

/** Observation could not produce a complete census; never an empty success. */
export class CensusObservationError extends Error {
  readonly code: CensusObservationCode;
  constructor(code: CensusObservationCode, detail: string) {
    super(`registration census unavailable (${code}): ${detail}`);
    this.name = "CensusObservationError";
    this.code = code;
  }
}

const PROBE_ERROR_CODES = new Set<CensusObservationCode>([
  "registry-unavailable",
  "registry-read-failed",
  "provenance-unavailable",
  "provenance-read-failed",
  "observer-error",
]);

export interface ProbeProp {
  name: string;
  kind: "method" | "accessor";
  declared?: "assigned" | "class-body";
  get?: boolean;
  set?: boolean;
}

export interface ProbeLayer {
  owner: string;
  position: number;
  props: ProbeProp[];
}

export interface ProbeEntry {
  key: string;
  route: "static" | "param";
  entryPath: string | null;
  exportTypes: Record<string, boolean> | null;
  valueKind: string;
  className: string | null;
  constructorName: string | null;
  declaredPath: string | null;
  tableName: string | null;
  databaseName: string | null;
  /** Hash of the registered value's source text; null for native code or plain data. */
  source: { kind: string; hash: string | null };
  /** "<module url>#<export name>" for each loaded module export holding the registered value. */
  suppliers?: string[];
  staticChain: ProbeLayer[];
  prototypeChain: ProbeLayer[];
}

export interface ProbeSnapshot {
  schema: 1;
  threadId: number;
  tick: number;
  writtenAt: number;
  status: "ok" | "pending" | "error";
  error?: { code: string; message: string };
  registrationVersion?: number | null;
  count?: number;
  entries?: ProbeEntry[];
  componentsLoaded?: boolean;
  settled?: boolean;
  /** URLs of the loaded ES modules the suppliers were read from. */
  modules?: string[];
  /** The native MCP tool table's names, read with the suppliers (see test/helpers/surface-census.ts). */
  nativeTools?: { url?: string; tools?: Record<string, { defName: string | null; impl: boolean }>; error?: string };
}

export interface ValidatedSnapshot extends ProbeSnapshot {
  entries: ProbeEntry[];
  registrationVersion: number;
}

function describeSnapshot(s: Partial<ProbeSnapshot>): string {
  return `tick ${s.tick}, status ${s.status}, componentsLoaded ${s.componentsLoaded}, settled ${s.settled}, entries ${Array.isArray(s.entries) ? s.entries.length : "none"}`;
}

/**
 * Validate one observer snapshot. A probe error, a snapshot taken before the
 * application finished loading and settled, an empty registry and a snapshot
 * older than `maxAgeMs` each throw a typed CensusObservationError.
 */
export function validateSnapshot(raw: unknown, opts: { now?: number; maxAgeMs?: number } = {}): ValidatedSnapshot {
  if (!raw || typeof raw !== "object" || (raw as ProbeSnapshot).schema !== 1) {
    throw new CensusObservationError("malformed-snapshot", "the snapshot is not a schema 1 observer record");
  }
  const s = raw as ProbeSnapshot;
  if (s.status === "error") {
    const code = PROBE_ERROR_CODES.has(s.error?.code as CensusObservationCode) ? (s.error!.code as CensusObservationCode) : "observer-error";
    throw new CensusObservationError(code, s.error?.message ?? "the observer reported an error without a message");
  }
  if (s.status !== "ok" || s.componentsLoaded !== true || s.settled !== true) {
    throw new CensusObservationError("incomplete-snapshot", `the registry was observed before the application finished loading (${describeSnapshot(s)})`);
  }
  if (!Array.isArray(s.entries) || s.count !== s.entries.length) {
    throw new CensusObservationError("malformed-snapshot", `entry list does not match its count (${describeSnapshot(s)})`);
  }
  if (typeof s.registrationVersion !== "number" || !Number.isFinite(s.registrationVersion)) {
    throw new CensusObservationError("malformed-snapshot", `registrationVersion is ${String(s.registrationVersion)}, not a finite number (${describeSnapshot(s)})`);
  }
  if (s.entries.length === 0) throw new CensusObservationError("empty-registry", "the observed registry has no entries");
  if (!Array.isArray(s.modules) || s.modules.length === 0) {
    throw new CensusObservationError("provenance-unavailable", "the snapshot lists no loaded application module");
  }
  const noSuppliers = s.entries.find((e) => !Array.isArray(e.suppliers) || e.suppliers.some((x) => typeof x !== "string"));
  if (noSuppliers) throw new CensusObservationError("malformed-snapshot", `entry ${noSuppliers.key} has no supplier record`);
  const now = opts.now ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? 10_000;
  if (typeof s.writtenAt !== "number" || now - s.writtenAt > maxAgeMs) {
    throw new CensusObservationError("stale-snapshot", `the newest snapshot is ${now - (s.writtenAt ?? 0)} ms old (limit ${maxAgeMs} ms)`);
  }
  return { ...s, entries: s.entries, registrationVersion: s.registrationVersion };
}

/** Read the observer's output directory once. One file per HTTP worker thread. */
export function readSnapshotDir(dir: string): unknown[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => /^thread-\d+\.json$/.test(f)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") files = [];
    else throw err;
  }
  if (files.length === 0) throw new CensusObservationError("no-snapshot", `the observer wrote no snapshot under ${dir}`);
  return files.map((f) => {
    try {
      return JSON.parse(readFileSync(join(dir, f), "utf8"));
    } catch (err) {
      throw new CensusObservationError("malformed-snapshot", `${f} is not readable JSON: ${(err as Error).message}`);
    }
  });
}

/** Every worker's snapshot, validated; workers must agree on the registry. */
function agreedSnapshots(dir: string, opts: { now?: number; maxAgeMs?: number }): ValidatedSnapshot[] {
  const snapshots = readSnapshotDir(dir).map((raw) => validateSnapshot(raw, opts));
  const first = JSON.stringify(snapshots[0].entries);
  for (const s of snapshots.slice(1)) {
    if (JSON.stringify(s.entries) !== first) {
      throw new CensusObservationError("ambiguous-snapshot", `worker threads ${snapshots[0].threadId} and ${s.threadId} report different registries`);
    }
  }
  return snapshots;
}

/** Validate every worker's snapshot; workers must agree on the registry. */
export function censusFromDir(dir: string, opts: { now?: number; maxAgeMs?: number } = {}): ValidatedSnapshot {
  return agreedSnapshots(dir, opts)[0];
}

/**
 * Wait, bounded, for a complete settled snapshot. A snapshot that is still
 * loading (or none yet) is retried until the deadline; any other observation
 * failure throws at once. The deadline throws the last typed failure.
 */
export async function awaitCensus(dir: string, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<ValidatedSnapshot> {
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  const pollMs = opts.pollMs ?? 250;
  let last: CensusObservationError | undefined;
  for (let i = 0; i < 100_000; i++) {
    try {
      return censusFromDir(dir);
    } catch (err) {
      if (!(err instanceof CensusObservationError)) throw err;
      if (err.code !== "incomplete-snapshot" && err.code !== "no-snapshot") throw err;
      last = err;
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw last ?? new CensusObservationError("no-snapshot", `no snapshot under ${dir}`);
}

// ─── Normalization ─────────────────────────────────────────────────────────

export type Category = "table" | "resource" | "non-class";

export interface CensusEntry {
  category: Category;
  value: string;
  route: "static" | "param";
  declaredPath?: string;
  table?: string;
  database?: string;
  /**
   * Where the registered value's code is defined: a resource module path, a
   * configured component ("component <name>"), "external" (any other code),
   * "ambiguous: <files>" when several files hold the same text, or the probe's
   * kind when there is no source text ("none", "native", "unreadable").
   */
  source: string;
  /** "<module>#<export>" for each loaded module export that holds the registered value itself. */
  suppliers: string[];
  exportTypes?: Record<string, boolean>;
  /** One string per static-chain layer, nearest owner first; "@<id>" names a shared base layer. */
  static: string[];
  /** One string per prototype-chain layer, nearest owner first. */
  prototype: string[];
  /**
   * Current-policy cases that exercise this registration, per covered method
   * (REST verbs, subscribe, connect, publish), with what each method still
   * leaves to later checks. Checked by test/helpers/current-policy-cases.ts;
   * the registration comparison ignores it.
   */
  coverage?: Record<string, { cases: string[]; deferred: string }>;
  /** For an entry without current-policy cases: why, and where it is left. */
  deferred?: string;
  /** For an entry that answers no request: why. */
  nonExecutable?: string;
}

export interface MountRoute {
  host: string | null;
  urlPath: string | null;
  order: string[];
}

export interface MountCensus {
  http: MountRoute[];
  upgrade: MountRoute[];
  websocket: MountRoute[];
}

export interface ConfigInput {
  registrations?: string[];
  handlers?: string[];
}

export interface CensusState {
  /** Registrations whose shape depends on this state; merged over `resources`. */
  resources: Record<string, CensusEntry>;
  mounts: MountCensus;
}

export interface CensusManifest {
  schema: 1;
  /** Shared layer contents (method items without the owner), referenced as "<owner> @<id>". */
  bases: Record<string, string>;
  /** Registrations whose shape is the same in every state. */
  resources: Record<string, CensusEntry>;
  /** Registered values that are not classes and that no configured component claims. */
  unfamiliar: string[];
  inputs: {
    config: Record<string, ConfigInput>;
    /** Schema file → declared table type → registry key (null: declared, not registered). */
    schemas: Record<string, Record<string, string | null>>;
    /** Resource module → registry keys it provides. */
    modules: Record<string, string[]>;
    /**
     * Registry keys that more than one resource module or config input lists,
     * with those inputs (module paths, or "config <key>"); schema files are not
     * counted.
     */
    overrides: Record<string, string[]>;
  };
  states: Record<string, CensusState>;
}

/** The registrations expected in one state. A key listed both commonly and per state is a manifest error. */
export function expectedResources(manifest: CensusManifest, state: string): Record<string, CensusEntry> {
  const st = manifest.states[state];
  if (!st) throw new Error(`registration census manifest has no state ${state}`);
  for (const key of Object.keys(st.resources)) {
    if (Object.prototype.hasOwnProperty.call(manifest.resources, key)) {
      throw new Error(`registration census manifest lists ${key} both commonly and for state ${state}`);
    }
  }
  return { ...manifest.resources, ...st.resources };
}

function propItem(p: ProbeProp): string {
  if (p.kind === "method") return p.declared === "assigned" ? `${p.name}=assigned` : p.name;
  return `${p.name}{${[p.get ? "get" : "", p.set ? "set" : ""].filter(Boolean).join(",")}}`;
}

/** The layer's methods and accessors in name order, without its owner. */
export function layerItems(layer: ProbeLayer): string {
  return layer.props.map(propItem).join(" ");
}

/** The layer as a string: owner, then its items in name order. */
export function layerString(layer: ProbeLayer): string {
  const items = layerItems(layer);
  return items ? `${layer.owner} ${items}` : layer.owner;
}

function categoryOf(e: ProbeEntry): Category {
  if (e.valueKind === "class") return e.tableName ? "table" : "resource";
  return "non-class";
}

function valueOf(e: ProbeEntry): string {
  if (e.valueKind === "class" || e.valueKind === "function") return `${e.valueKind} ${e.className ?? "(anonymous)"}`;
  return `${e.valueKind} ${e.constructorName ?? "(anonymous)"}`;
}

/** Source-text hash → the files (labelled) whose code contains that exact text. */
export type SourceIndex = Map<string, string[]>;

function resolveSource(source: ProbeEntry["source"], index: SourceIndex): string {
  if (!source || typeof source.kind !== "string") throw new CensusObservationError("malformed-snapshot", "an entry has no source record");
  if (source.hash === null) return source.kind;
  const files = [...new Set(index.get(source.hash) ?? [])].sort();
  if (files.length === 0) return "external";
  return files.length === 1 ? files[0] : `ambiguous: ${files.join(" | ")}`;
}

/** Maps a loaded module's URL to a stable name: a component, a package, a path under the root, or "external". */
export type ModuleLabel = (url: string) => string;

function resolveSuppliers(e: ProbeEntry, label: ModuleLabel): string[] {
  if (!Array.isArray(e.suppliers)) throw new CensusObservationError("malformed-snapshot", `entry ${e.key} has no supplier record`);
  return [
    ...new Set(
      e.suppliers.map((s) => {
        const at = s.lastIndexOf("#");
        if (at <= 0) throw new CensusObservationError("malformed-snapshot", `entry ${e.key} has an unreadable supplier ${s}`);
        return `${label(s.slice(0, at))}#${s.slice(at + 1)}`;
      }),
    ),
  ].sort();
}

/** Normalize observer entries, naming a layer by its base id when it equals one. */
export function normalizeEntries(
  entries: readonly ProbeEntry[],
  bases: Record<string, string>,
  sources: SourceIndex,
  label: ModuleLabel,
): Record<string, CensusEntry> {
  const byItems = new Map(Object.entries(bases).map(([id, items]) => [items, id]));
  const layer = (l: ProbeLayer) => {
    const items = layerItems(l);
    const base = items ? byItems.get(items) : undefined;
    return base ? `${l.owner} @${base}` : layerString(l);
  };
  const out: Record<string, CensusEntry> = {};
  for (const e of entries) {
    if (Object.prototype.hasOwnProperty.call(out, e.key)) {
      throw new CensusObservationError("malformed-snapshot", `registry key ${e.key} appears twice`);
    }
    const entry: CensusEntry = {
      category: categoryOf(e),
      value: valueOf(e),
      route: e.route,
      source: resolveSource(e.source, sources),
      suppliers: resolveSuppliers(e, label),
      static: e.staticChain.map(layer),
      prototype: e.prototypeChain.map(layer),
    };
    if (e.declaredPath !== null) entry.declaredPath = e.declaredPath;
    if (e.tableName !== null) entry.table = e.tableName;
    if (e.databaseName !== null) entry.database = e.databaseName;
    if (e.exportTypes !== null) entry.exportTypes = e.exportTypes;
    out[e.key] = entry;
  }
  return out;
}

function expandLayer(layer: string, bases: Record<string, string>): string {
  const m = /^(\S+) @(\S+)$/.exec(layer);
  if (!m) return layer;
  const items = bases[m[2]];
  if (items === undefined) throw new Error(`registration census manifest: unknown base @${m[2]}`);
  return `${m[1]} ${items}`;
}

/** Nearest owner of each method or accessor name along a chain. */
export function memberOwners(layers: readonly string[], bases: Record<string, string>): Map<string, string> {
  const owners = new Map<string, string>();
  for (const raw of layers) {
    const [owner, ...items] = expandLayer(raw, bases).split(" ");
    for (const item of items) {
      const accessor = /^([^{]+)\{([^}]*)\}$/.exec(item);
      const name = accessor ? accessor[1] : item.replace(/=assigned$/, "");
      if (owners.has(name)) continue;
      if (accessor) owners.set(name, `${owner} (accessor ${accessor[2]})`);
      else owners.set(name, item.endsWith("=assigned") ? `${owner} (assigned)` : owner);
    }
  }
  return owners;
}

/** Keys of registered non-class values that no configured component claims. */
export function unfamiliarKeys(observed: Record<string, CensusEntry>, config: Record<string, ConfigInput>): string[] {
  const claimed = new Set(Object.values(config).flatMap((c) => c.registrations ?? []));
  return Object.keys(observed).filter((k) => observed[k].category === "non-class" && !claimed.has(k)).sort();
}

/** Every difference between the observed registrations and the manifest's state, by name. */
export function compareRegistrations(observed: Record<string, CensusEntry>, manifest: CensusManifest, state: string): string[] {
  const diffs: string[] = [];
  const expected = expectedResources(manifest, state);
  for (const key of Object.keys(observed).sort()) {
    if (!Object.prototype.hasOwnProperty.call(expected, key)) {
      diffs.push(`added registration ${key}: ${JSON.stringify(observed[key])}`);
    }
  }
  for (const key of Object.keys(expected).sort()) {
    if (!Object.prototype.hasOwnProperty.call(observed, key)) diffs.push(`removed registration ${key}`);
  }
  for (const key of Object.keys(observed).sort()) {
    const o = observed[key];
    const e = expected[key];
    if (!e) continue;
    for (const field of ["category", "value", "route", "declaredPath", "table", "database", "source"] as const) {
      if ((o[field] ?? null) !== (e[field] ?? null)) diffs.push(`${key} ${field}: expected ${e[field] ?? "none"}, observed ${o[field] ?? "none"}`);
    }
    if (JSON.stringify(o.suppliers ?? null) !== JSON.stringify(e.suppliers ?? null)) {
      diffs.push(`${key} suppliers: expected ${JSON.stringify(e.suppliers ?? null)}, observed ${JSON.stringify(o.suppliers ?? null)}`);
    }
    if (JSON.stringify(o.exportTypes ?? null) !== JSON.stringify(e.exportTypes ?? null)) {
      diffs.push(`${key} exportTypes: expected ${JSON.stringify(e.exportTypes ?? null)}, observed ${JSON.stringify(o.exportTypes ?? null)}`);
    }
    for (const side of ["static", "prototype"] as const) {
      const n = Math.max(o[side].length, e[side].length);
      for (let i = 0; i < n; i++) {
        const ol = o[side][i] === undefined ? undefined : expandLayer(o[side][i], manifest.bases);
        const el = e[side][i] === undefined ? undefined : expandLayer(e[side][i], manifest.bases);
        if (ol !== el) diffs.push(`${key} ${side} layer ${i}: expected "${el ?? "none"}", observed "${ol ?? "none"}"`);
      }
      const oo = memberOwners(o[side], manifest.bases);
      const eo = memberOwners(e[side], manifest.bases);
      for (const name of [...new Set([...oo.keys(), ...eo.keys()])].sort()) {
        if (oo.get(name) !== eo.get(name)) {
          diffs.push(`${key} ${side} member ${name}: owner expected ${eo.get(name) ?? "none"}, observed ${oo.get(name) ?? "none"}`);
        }
      }
    }
  }
  const unfamiliar = unfamiliarKeys(observed, manifest.inputs.config);
  for (const key of unfamiliar) if (!manifest.unfamiliar.includes(key)) diffs.push(`new unfamiliar registration ${key}`);
  for (const key of manifest.unfamiliar) if (!unfamiliar.includes(key)) diffs.push(`expected unfamiliar registration ${key} is not observed as one`);
  return diffs;
}

// ─── Configured inputs ─────────────────────────────────────────────────────

/** Expand a `<dir>/*<suffix>` glob against the component root; any other shape is unresolved. */
export function expandConfigGlob(root: string, pattern: string): string[] {
  const m = /^((?:[\w.-]+\/)*)\*([\w.-]+)$/.exec(pattern);
  if (!m) throw new Error(`registration census: cannot resolve configured file pattern ${pattern}`);
  const dir = m[1].replace(/\/$/, "");
  return readdirSync(join(root, dir))
    .filter((f) => f.endsWith(m[2]))
    .sort()
    .map((f) => (dir ? `${dir}/${f}` : f));
}

export interface ConfiguredInputs {
  configKeys: string[];
  schemaFiles: string[];
  moduleFiles: string[];
}

/** Read the component config's declared inputs. An unreadable config or pattern throws. */
export function configuredInputs(root: string): ConfiguredInputs {
  const config = load(readFileSync(join(root, "config.yaml"), "utf8")) as Record<string, any> | null;
  if (!config || typeof config !== "object") throw new Error("registration census: config.yaml is not a mapping");
  const schemaPattern = config.graphqlSchema?.files;
  const modulePattern = config.jsResource?.files;
  if (typeof schemaPattern !== "string" || typeof modulePattern !== "string") {
    throw new Error("registration census: config.yaml declares no graphqlSchema.files or jsResource.files pattern");
  }
  return {
    configKeys: Object.keys(config).sort(),
    schemaFiles: expandConfigGlob(root, schemaPattern),
    moduleFiles: expandConfigGlob(root, modulePattern),
  };
}

/** Table types a schema file declares, with whether each is exported. */
export function schemaTables(text: string): { name: string; exported: boolean }[] {
  const out: { name: string; exported: boolean }[] = [];
  for (const m of text.matchAll(/^type\s+(\w+)\s+([^{\n]*)\{/gm)) {
    if (!/@table\b/.test(m[2])) continue;
    out.push({ name: m[1], exported: /@export\b/.test(m[2]) });
  }
  return out;
}

/** Export names of a compiled module, read from its syntax; nothing is executed. */
export function moduleExportNames(text: string, file = "module.js"): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const names = new Set<string>();
  const exported = (node: ts.Node) =>
    ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const isDefault = (node: ts.Node) =>
    ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st)) {
      if (!st.exportClause) names.add("*");
      else if (ts.isNamedExports(st.exportClause)) for (const el of st.exportClause.elements) names.add(el.name.text);
      else names.add(st.exportClause.name.text);
    } else if (ts.isExportAssignment(st)) {
      names.add("default");
    } else if ((ts.isClassDeclaration(st) || ts.isFunctionDeclaration(st)) && exported(st)) {
      names.add(isDefault(st) ? "default" : (st.name?.text ?? "default"));
    } else if (ts.isVariableStatement(st) && exported(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) names.add(d.name.text);
    }
  }
  return [...names].sort();
}

/** Start of the text Function.prototype.toString returns for a class or function node. */
function functionTextStart(node: ts.Node, sf: ts.SourceFile): number | null {
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
    const kw = node.getChildren(sf).find((c) => c.kind === ts.SyntaxKind.ClassKeyword);
    return kw ? kw.getStart(sf) : null;
  }
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node)) {
    const mods = (ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined) ?? [];
    const asyncMod = mods.find((mm) => mm.kind === ts.SyntaxKind.AsyncKeyword);
    if (asyncMod) return asyncMod.getStart(sf);
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) {
      const kw = node.getChildren(sf).find((c) => c.kind === ts.SyntaxKind.FunctionKeyword);
      return kw ? kw.getStart(sf) : null;
    }
    if (ts.isMethodDeclaration(node)) return (node.asteriskToken ?? node.name).getStart(sf);
    return node.getStart(sf);
  }
  return null;
}

function indexSource(index: SourceIndex, text: string, file: string, label: string): void {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const visit = (node: ts.Node) => {
    const start = functionTextStart(node, sf);
    if (start !== null) {
      const hash = createHash("sha256").update(text.slice(start, node.end)).digest("hex");
      index.set(hash, [...(index.get(hash) ?? []), label]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function scriptFilesUnder(dir: string, limit: number): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      if (ent.name === "node_modules") continue;
      const p = join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(c|m)?js$/.test(ent.name)) {
        out.push(p);
        if (out.length > limit) throw new Error(`registration census: more than ${limit} script files under ${dir}`);
      }
    }
  };
  walk(dir);
  return out.sort();
}

/** The config inputs that name a package: [config key, package name]. */
function configuredPackages(root: string): [string, string][] {
  const config = load(readFileSync(join(root, "config.yaml"), "utf8")) as Record<string, any>;
  const out: [string, string][] = [];
  for (const [key, value] of Object.entries(config)) {
    const pkg = value && typeof value === "object" ? value.package : undefined;
    if (pkg === undefined) continue;
    if (typeof pkg !== "string") throw new Error(`registration census: config input ${key} names a package that is not a string`);
    out.push([key, pkg]);
  }
  return out;
}

/**
 * Name loaded modules the same way in every copy of the component: a
 * configured component package as "component <key>", any other dependency as
 * "package <name>", a file under the root by its relative path, else "external".
 */
export function moduleLabeler(root: string): ModuleLabel {
  const withSep = (p: string) => (p.endsWith(sep) ? p : p + sep);
  const components: [string, string][] = [];
  for (const [key, pkg] of configuredPackages(root)) {
    const dir = join(root, "node_modules", pkg);
    components.push([withSep(dir), `component ${key}`], [withSep(realpathSync(dir)), `component ${key}`]);
  }
  const roots = [withSep(root), withSep(realpathSync(root))];
  return (url: string) => {
    let path: string;
    try {
      path = fileURLToPath(url);
    } catch {
      return "external";
    }
    for (const [prefix, name] of components) if (path.startsWith(prefix)) return name;
    const nm = path.lastIndexOf(`${sep}node_modules${sep}`);
    if (nm >= 0) {
      const parts = path.slice(nm + 14).split(sep);
      return `package ${parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0]}`;
    }
    for (const r of roots) if (path.startsWith(r)) return path.slice(r.length).split(sep).join("/");
    return "external";
  };
}

/**
 * Index the code of the configured resource modules (labelled by path) and of
 * every configured component package (labelled "component <config key>"), so
 * an observed source hash resolves to the module path or component that
 * defines the value.
 */
export function sourceIndex(root: string): SourceIndex {
  const index: SourceIndex = new Map();
  for (const file of configuredInputs(root).moduleFiles) indexSource(index, readFileSync(join(root, file), "utf8"), file, file);
  for (const [key, pkg] of configuredPackages(root)) {
    const dir = realpathSync(join(root, "node_modules", pkg));
    for (const f of scriptFilesUnder(dir, 2000)) indexSource(index, readFileSync(f, "utf8"), f, `component ${key}`);
  }
  return index;
}

function keyClaimedByExport(key: string, entry: CensusEntry | undefined, exports: readonly string[]): boolean {
  if (exports.includes(key.split("/")[0])) return true;
  // A class that declares its own path registers there, not under its export name.
  const cls = entry?.value.split(" ")[1];
  return Boolean(entry?.declaredPath && cls && exports.includes(cls));
}

/**
 * Reconcile the configured inputs with the manifest at identity level: every
 * config key, schema file and table type, and resource module resolves to a
 * manifest entry; module and schema claims are checked against the input; every
 * observed registration and mount handler is claimed by a configured input.
 */
export function reconcileInputs(
  root: string,
  observed: Record<string, CensusEntry>,
  mounts: readonly MountCensus[],
  manifest: CensusManifest,
): string[] {
  const diffs: string[] = [];
  const inputs = configuredInputs(root);
  const m = manifest.inputs;
  const symmetric = (label: string, actual: readonly string[], listed: readonly string[]) => {
    for (const a of actual) if (!listed.includes(a)) diffs.push(`unresolved ${label} ${a}`);
    for (const l of listed) if (!actual.includes(l)) diffs.push(`manifest ${label} ${l} is not a configured input`);
  };
  symmetric("config input", inputs.configKeys, Object.keys(m.config));
  symmetric("schema file", inputs.schemaFiles, Object.keys(m.schemas));
  symmetric("resource module", inputs.moduleFiles, Object.keys(m.modules));

  const claimed = new Set<string>();
  for (const file of inputs.schemaFiles) {
    const listed = m.schemas[file];
    if (!listed) continue;
    const tables = schemaTables(readFileSync(join(root, file), "utf8"));
    symmetric(`schema type in ${file}:`, tables.map((t) => t.name), Object.keys(listed));
    for (const t of tables) {
      const key = listed[t.name];
      if (key === undefined) continue;
      if (key === null) {
        if (t.exported) diffs.push(`exported schema type ${file}:${t.name} resolves to no registration`);
        continue;
      }
      claimed.add(key);
      const entry = observed[key];
      if (!entry || entry.category !== "table" || entry.table !== t.name) {
        diffs.push(`schema type ${file}:${t.name} resolves to ${key}, which is not an observed table registration for ${t.name}`);
      }
    }
  }
  for (const file of inputs.moduleFiles) {
    const keys = m.modules[file];
    if (!keys) continue;
    const exports = moduleExportNames(readFileSync(join(root, file), "utf8"), file);
    for (const key of keys) {
      claimed.add(key);
      if (!observed[key]) diffs.push(`resource module ${file} claims ${key}, which is not observed`);
      else if (!keyClaimedByExport(key, observed[key], exports)) diffs.push(`resource module ${file} claims ${key}, which it does not export`);
    }
    // A module registers every resource it exports; one it exports but does not list is unaccounted.
    for (const key of Object.keys(observed).sort()) {
      if (!keys.includes(key) && keyClaimedByExport(key, observed[key], exports)) {
        diffs.push(`resource module ${file} exports registered key ${key}, which the manifest does not list for it`);
      }
    }
  }
  // The module whose code defines a registered value must be one that lists it.
  for (const key of Object.keys(observed).sort()) {
    const source = observed[key].source;
    if (inputs.moduleFiles.includes(source) && !(m.modules[source] ?? []).includes(key)) {
      diffs.push(`registration ${key} is defined in ${source}, which the manifest does not list as registering it`);
    }
  }
  const handlerOwner = new Map<string, string[]>();
  for (const [name, input] of Object.entries(m.config)) {
    for (const key of input.registrations ?? []) {
      claimed.add(key);
      if (!observed[key]) diffs.push(`config input ${name} claims ${key}, which is not observed`);
    }
    for (const h of input.handlers ?? []) handlerOwner.set(h, [...(handlerOwner.get(h) ?? []), name]);
  }
  // A key that more than one resource module or config input lists is allowed only where the manifest declares it.
  const registrants = new Map<string, string[]>();
  const addRegistrant = (key: string, by: string) => registrants.set(key, [...(registrants.get(key) ?? []), by]);
  for (const [file, keys] of Object.entries(m.modules)) for (const key of keys) addRegistrant(key, file);
  for (const [name, input] of Object.entries(m.config)) for (const key of input.registrations ?? []) addRegistrant(key, `config ${name}`);
  const overrides = m.overrides ?? {};
  for (const [key, by] of [...registrants].sort(([a], [b]) => a.localeCompare(b))) {
    const declared = overrides[key];
    const actual = [...by].sort();
    if (actual.length > 1 && declared === undefined) diffs.push(`registration ${key} is registered by ${actual.join(", ")}; the manifest declares no override for it`);
    else if (declared !== undefined && JSON.stringify([...declared].sort()) !== JSON.stringify(actual)) {
      diffs.push(`override for ${key} declares ${[...declared].sort().join(", ")}; registered by ${actual.join(", ")}`);
    }
  }
  for (const key of Object.keys(overrides).sort()) if (!registrants.has(key)) diffs.push(`override for ${key} names no registering input`);
  for (const key of Object.keys(observed).sort()) {
    if (!claimed.has(key)) diffs.push(`registration ${key} is claimed by no configured input`);
  }
  const handlers = new Set(mounts.flatMap((mc) => [...mc.http, ...mc.upgrade, ...mc.websocket].flatMap((r) => r.order)));
  for (const h of [...handlers].sort()) {
    const owners = handlerOwner.get(h) ?? [];
    if (owners.length !== 1) diffs.push(`mount handler ${h} is claimed by ${owners.length === 0 ? "no configured input" : owners.join(", ")}`);
  }
  return diffs;
}

// ─── HTTP mounts ───────────────────────────────────────────────────────────

const MOUNT_KINDS = ["http", "upgrade", "websocket"] as const;

/** A route's identity: its host and path, each either unset (any) or a quoted literal. */
export function routeKey(r: Pick<MountRoute, "host" | "urlPath">): string {
  const host = r.host === null ? "(any host)" : `host ${JSON.stringify(r.host)}`;
  const path = r.urlPath === null ? "(any path)" : `path ${JSON.stringify(r.urlPath)}`;
  return `${host} ${path}`;
}

/** Parse a get_status middleware answer for exactly this instance's HTTP port. */
export function mountsFromStatus(body: unknown, httpURL: string): MountCensus {
  const chains = (body as { middlewareChains?: Record<string, unknown> | null } | null)?.middlewareChains;
  if (!chains || typeof chains !== "object" || !chains.http || typeof chains.http !== "object") {
    throw new CensusObservationError("mounts-unavailable", "get_status returned no middleware chains");
  }
  const url = new URL(httpURL);
  const want = `${url.hostname}:${url.port}`;
  const out: MountCensus = { http: [], upgrade: [], websocket: [] };
  for (const kind of MOUNT_KINDS) {
    const byPort = (chains as Record<string, unknown>)[kind];
    if (byPort === undefined && kind !== "http") continue;
    if (!byPort || typeof byPort !== "object") throw new CensusObservationError("mounts-unavailable", `get_status ${kind} chains are not a map`);
    const keys = Object.keys(byPort as object).sort();
    const extra = keys.filter((k) => k !== want);
    if (extra.length > 0) throw new CensusObservationError("extra-listener", `${kind} chains name listeners other than ${want}: ${extra.join(", ")}`);
    const routes = (byPort as Record<string, unknown>)[want];
    if (routes === undefined) {
      if (kind !== "http") continue;
      throw new CensusObservationError("wrong-port", `no ${kind} chain for this instance's listener ${want} (reported: ${keys.join(", ") || "none"})`);
    }
    if (!Array.isArray(routes) || routes.length === 0) throw new CensusObservationError("mounts-unavailable", `the ${kind} chain for ${want} is empty`);
    out[kind] = routes
      .map((r: any) => {
        if (
          !r ||
          !Array.isArray(r.order) ||
          (r.urlPath !== undefined && typeof r.urlPath !== "string") ||
          (r.host !== undefined && typeof r.host !== "string")
        ) {
          throw new CensusObservationError("mounts-unavailable", `unreadable ${kind} route ${JSON.stringify(r)}`);
        }
        return {
          host: typeof r.host === "string" ? r.host : null,
          urlPath: typeof r.urlPath === "string" ? r.urlPath : null,
          order: r.order.map(String),
        };
      })
      .sort((a: MountRoute, b: MountRoute) => routeKey(a).localeCompare(routeKey(b)));
  }
  return out;
}

/** Read this instance's mount chains through the operations API. */
export async function observeMounts(opsURL: string, httpURL: string, admin: { username: string; password: string }): Promise<MountCensus> {
  const res = await fetch(opsURL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + Buffer.from(`${admin.username}:${admin.password}`).toString("base64"),
    },
    body: JSON.stringify({ operation: "get_status", middleware: true }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (res.status !== 200) throw new CensusObservationError("mounts-unavailable", `get_status answered ${res.status}`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new CensusObservationError("mounts-unavailable", "get_status answered a non-JSON body");
  }
  return mountsFromStatus(body, httpURL);
}

/** Every difference between observed and expected mounts, by path and handler order. */
export function compareMounts(observed: MountCensus, expected: MountCensus | undefined, state: string): string[] {
  if (!expected) return [`manifest has no mounts for state ${state}`];
  const diffs: string[] = [];
  for (const kind of MOUNT_KINDS) {
    const label = (k: string) => `${state} ${kind} mount ${k}`;
    const o = new Map(observed[kind].map((r) => [routeKey(r), r.order]));
    const e = new Map(expected[kind].map((r) => [routeKey(r), r.order]));
    if (o.size !== observed[kind].length) diffs.push(`${state} ${kind}: a host and path appear in more than one chain`);
    if (e.size !== expected[kind].length) diffs.push(`${state} ${kind}: the manifest lists a host and path more than once`);
    for (const [p, order] of o) {
      if (!e.has(p)) diffs.push(`added ${label(p)} [${order.join(", ")}]`);
      else if (JSON.stringify(order) !== JSON.stringify(e.get(p))) {
        diffs.push(`${label(p)} handler order: expected [${e.get(p)!.join(", ")}], observed [${order.join(", ")}]`);
      }
    }
    for (const p of e.keys()) if (!o.has(p)) diffs.push(`removed ${label(p)}`);
  }
  return diffs;
}

/** Throw one error naming every difference. */
export function assertNoDifferences(diffs: readonly string[], what: string): void {
  if (diffs.length === 0) return;
  throw new Error(`${what} differ from the expected manifest (${diffs.length}):\n  - ${diffs.join("\n  - ")}`);
}

/** Counts for reporting. */
export function censusCounts(observed: Record<string, CensusEntry>, manifest: CensusManifest, mounts: MountCensus) {
  // Resolved method names per registration and side, nearest owner first.
  let methods = 0;
  for (const e of Object.values(observed)) {
    for (const side of ["static", "prototype"] as const) methods += memberOwners(e[side], manifest.bases).size;
  }
  const byCategory: Record<string, number> = {};
  for (const e of Object.values(observed)) byCategory[e.category] = (byCategory[e.category] ?? 0) + 1;
  const scoped = mounts.http.filter((r) => r.urlPath !== null);
  return {
    registrations: Object.keys(observed).length,
    byCategory,
    resolvedMembers: methods,
    httpPaths: scoped.length,
    httpHandlers: mounts.http.reduce((n, r) => n + r.order.length, 0),
  };
}

// ─── One observed instance ─────────────────────────────────────────────────

export interface ObservedCensus {
  instance: HarperInstance;
  snapshot: ValidatedSnapshot;
  registrations: Record<string, CensusEntry>;
  mounts: MountCensus;
}

/** Refuse anything but this test's own loopback instance on disposable ports. */
export function assertDisposableInstance(h: HarperInstance): void {
  const http = new URL(h.httpURL);
  const ops = new URL(h.opsURL);
  for (const u of [http, ops]) {
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
      throw new Error(`refusing to observe ${u.href}: not a disposable test instance`);
    }
  }
  if (h.external || http.port === ops.port || !h.process?.pid) {
    throw new Error("refusing to observe: not an instance this test started");
  }
}

/**
 * Wait, bounded, until every worker's snapshot was written after `after` (ms
 * since the epoch), and require each to report the same registrationVersion
 * and entries as `first`. Snapshots that postdate `after` and on which the
 * workers agree, but that differ from the first read, throw
 * incomplete-snapshot; a re-read that does not postdate `after` within the
 * bound throws stale-snapshot, and workers that disagree throw
 * ambiguous-snapshot.
 */
export async function snapshotUnchangedAfter(
  dir: string,
  first: ValidatedSnapshot,
  after: number,
  opts: { timeoutMs?: number; pollMs?: number; now?: () => number } = {},
): Promise<ValidatedSnapshot> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const deadline = Date.now() + timeoutMs;
  let oldestSeen: number | undefined;
  for (let i = 0; i < 10_000; i++) {
    const all = agreedSnapshots(dir, { now: opts.now?.() });
    const oldest = Math.min(...all.map((s) => s.writtenAt));
    if (oldest > after) {
      for (const again of all) {
        if (again.registrationVersion !== first.registrationVersion || JSON.stringify(again.entries) !== JSON.stringify(first.entries)) {
          throw new CensusObservationError("incomplete-snapshot", `registrations changed between reads (version ${first.registrationVersion} -> ${again.registrationVersion})`);
        }
      }
      return all[0];
    }
    oldestSeen = oldest;
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 100));
  }
  throw new CensusObservationError("stale-snapshot", `not every worker's snapshot was written after ${after} within ${timeoutMs} ms (oldest at ${oldestSeen})`);
}

/**
 * Start a disposable instance with the observer preloaded, wait (bounded) for
 * a complete settled registry snapshot, read its mounts, and wait until
 * every worker's snapshot was written after the mount response and reports
 * the same registrations. The caller owns `instance` and stops it; a failure
 * after start stops it here.
 */
export async function observeCensus(opts: {
  outDir: string;
  /** Component root whose configured inputs the sources resolve against. */
  root: string;
  bases: Record<string, string>;
  serverEnv?: Record<string, string | undefined>;
  cwd?: string;
  harperBinDir?: string;
  timeoutMs?: number;
}): Promise<ObservedCensus> {
  const probe = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "registry-census-probe.cjs");
  const instance = await startHarper({
    cwd: opts.cwd,
    harperBinDir: opts.harperBinDir,
    serverEnv: withProductionAuth({ ...opts.serverEnv, REGISTRY_CENSUS_OUT: opts.outDir, NODE_OPTIONS: `--require=${probe}` }),
  });
  try {
    assertDisposableInstance(instance);
    await assertProductionAuth(instance);
    const snapshot = await awaitCensus(opts.outDir, { timeoutMs: opts.timeoutMs });
    const mounts = await observeMounts(instance.opsURL, instance.httpURL, instance.admin);
    await snapshotUnchangedAfter(opts.outDir, snapshot, Date.now());
    const registrations = normalizeEntries(snapshot.entries, opts.bases, sourceIndex(opts.root), moduleLabeler(opts.root));
    return { instance, snapshot, registrations, mounts };
  } catch (err) {
    await stopHarper(instance).catch(() => undefined);
    throw err;
  }
}
