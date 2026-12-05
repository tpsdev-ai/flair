// Protocol surface census against a real Harper and the stdio MCP adapter.
//
// Native MCP tools (registered, listed per caller, selected by tools/call),
// stdio MCP tools (descriptors, the running server's tools/list, selection),
// the native MCP JSON-RPC methods, the A2A methods and the OAuth dependency's
// MCP actions are compared with the committed manifest
// (test/fixtures/surface-census-manifest.json). Every manifest entry carries a
// coverage disposition for each of its forms. A difference fails by name; the
// manifest is never regenerated here. This accounts for request paths; it does
// not check the authorization of every output form.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNoDifferences } from "../helpers/registration-census";
import { requiredRefusalProblems } from "../helpers/required-refusals";
import {
  compareSurface,
  coverageCases,
  coverageContractDiffs,
  observeSurface,
  refusalCases,
  surfaceWitnessedRefusals,
  type SurfaceManifest,
  type SurfaceObservation,
} from "../helpers/surface-census";

const REPO = join(import.meta.dir, "..", "..");
const MANIFEST = JSON.parse(readFileSync(join(REPO, "test", "fixtures", "surface-census-manifest.json"), "utf8")) as SurfaceManifest;
const BASES = JSON.parse(readFileSync(join(REPO, "test", "fixtures", "registration-census-manifest.json"), "utf8")).bases;

let observed: SurfaceObservation | undefined;
let scratch: string | undefined;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "flair-surface-census-"));
  observed = await observeSurface({
    root: REPO,
    stdioPackageDir: join(REPO, "packages", "flair-mcp"),
    bases: BASES,
    scratch,
  });
}, 240_000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

function surface(): SurfaceObservation {
  if (!observed) throw new Error("no surface observation");
  return observed;
}

test("every manifest entry has a coverage disposition for each of its forms", () => {
  assertNoDifferences(coverageContractDiffs(MANIFEST), "surface coverage contract");
  expect(coverageCases(MANIFEST).length).toBeGreaterThan(0);
  assertNoDifferences(requiredRefusalProblems(), "required refusal-only list");
  for (const r of surfaceWitnessedRefusals().filter((x) => x.kind === "tool-form")) {
    for (const credential of r.credentials) {
      expect(refusalCases(MANIFEST)).toContainEqual(expect.objectContaining({ id: r.witnessed!.entry, form: r.witnessed!.form, credential }));
    }
  }
});

test("registered, listed and selected tools and protocol methods match the manifest", () => {
  assertNoDifferences(compareSurface(surface(), MANIFEST), "protocol surfaces");
});

test("a tool listed to no stated caller is still registered and selected", () => {
  const o = surface();
  const unlisted = Object.keys(o.native.registered).filter((name) => Object.values(o.native.advertised).every((l) => !l.includes(name)));
  for (const name of unlisted) {
    expect(o.native.selected[name]).toStartWith(`insufficient_scope ${name} `);
  }
  expect(unlisted).toEqual(
    Object.entries(MANIFEST.entries)
      .filter(([, e]) => e.surface === "native-tool" && (e.advertisedTo ?? []).length === 0)
      .map(([id]) => id.slice("native-tool:".length)),
  );
});
