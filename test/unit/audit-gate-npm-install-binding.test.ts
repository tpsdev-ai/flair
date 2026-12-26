// flair#3222 slice 1 — the scope of a non-vendor-pinned root npm-install exception: it admits an
// advisory only on the node its declared chain resolves to through package
// directories with a package.json, in Node's node_modules search order, at the
// exact version it states, and only inside the install prefix.
import { describe, it, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error — plain .mjs helper, no type declarations by design.
import { validateAllowlist, lifetimeCapsFromPolicy, resolveConsumerChain } from "../../scripts/audit-gate.mjs";
import {
  ALLOWLIST,
  pkg,
  runGate,
  summary,
} from "../helpers/audit-npm-install-fixture.ts";

const TAR_NODE = "node_modules/tar";
const VALIDATE_NODE = "node_modules/harper/node_modules/validate.js";
const TAR_GHSA = "GHSA-25mm-r35j-6hgm";
const VALIDATE_GHSA = "GHSA-rv73-9c8w-jp4c";

const advisory = (ghsa: string, pkgName: string, severity: string, nodes: string[]) => ({
  vulnerabilities: {
    [pkgName]: {
      nodes,
      via: [{ url: `https://github.com/advisories/${ghsa}`, title: ghsa, severity, range: "<8.0.0" }],
    },
  },
});
const bunAdvisory = (ghsa: string, pkgName: string, severity: string) => ({
  [pkgName]: [{ id: 1, url: `https://github.com/advisories/${ghsa}`, title: ghsa, severity, vulnerable_versions: "<8.0.0" }],
});

interface Subject {
  name: string;
  ghsa: string;
  pkgName: string;
  severity: string;
  node: string;
  version: string;
  otherVersion: string;
  chain: string;
  deps: Record<string, string>;
  tree: [string, Record<string, unknown>][];
  bun: Record<string, object[]>;
  npm: object;
  extraNode: string;
  extraTree: [string, Record<string, unknown>][];
  intermediateLink?: string;
}

const SUBJECTS: Subject[] = [
  {
    name: "tar",
    ghsa: TAR_GHSA,
    pkgName: "tar",
    severity: "high",
    node: TAR_NODE,
    version: "7.5.24",
    otherVersion: "7.5.22",
    chain: "@tpsdev-ai/flair -> tar",
    deps: { tar: "^7.5.22" },
    tree: [[TAR_NODE, pkg("tar", "7.5.24")]],
    bun: bunAdvisory(TAR_GHSA, "tar", "high"),
    npm: advisory(TAR_GHSA, "tar", "high", [TAR_NODE]),
    extraNode: "node_modules/unreviewed-dep/node_modules/tar",
    extraTree: [
      ["node_modules/unreviewed-dep", pkg("unreviewed-dep", "1.0.0", ["tar"])],
      ["node_modules/unreviewed-dep/node_modules/tar", pkg("tar", "7.5.24")],
    ],
  },
  {
    name: "validate.js",
    ghsa: VALIDATE_GHSA,
    pkgName: "validate.js",
    severity: "moderate",
    node: VALIDATE_NODE,
    version: "0.13.1",
    otherVersion: "0.13.0",
    chain: "@tpsdev-ai/flair -> harper -> validate.js",
    deps: { harper: "5.3.6" },
    tree: [
      ["node_modules/harper", pkg("harper", "5.3.6", ["validate.js"])],
      [VALIDATE_NODE, pkg("validate.js", "0.13.1")],
    ],
    bun: bunAdvisory(VALIDATE_GHSA, "validate.js", "moderate"),
    npm: advisory(VALIDATE_GHSA, "validate.js", "moderate", [VALIDATE_NODE]),
    extraNode: "node_modules/other-dep/node_modules/validate.js",
    extraTree: [
      ["node_modules/other-dep", pkg("other-dep", "1.0.0", ["validate.js"])],
      ["node_modules/other-dep/node_modules/validate.js", pkg("validate.js", "0.13.1")],
    ],
    intermediateLink: "node_modules/harper",
  },
];

function baseEntry(subject: Subject): Record<string, any> {
  const found = ALLOWLIST.entries.find(
    (e: any) => e.ghsa === subject.ghsa && e.package === subject.pkgName,
  );
  if (!found) throw new Error(`no committed entry for ${subject.ghsa} / ${subject.pkgName}`);
  return found;
}

function npmEntry(subject: Subject): Record<string, any> {
  return {
    ...baseEntry(subject),
    sources: ["npm-install"],
    version: subject.version,
    introducedBy: subject.chain,
    reason: "Fixture npm-install exception for the binding-scope tests.",
    removeWhen: baseEntry(subject).removeWhen,
  };
}

function bunEntry(subject: Subject): Record<string, any> {
  return { ...baseEntry(subject), sources: ["bun"] };
}

type GateResult = ReturnType<typeof runGate>;

/**
 * Asserts a binding refusal names the source, GHSA, package, chain, node,
 * expected version and the maintainer remedy.
 */
function expectBindingRefusal(
  res: GateResult,
  subject: Subject,
  observed: string,
  fields: { node?: string; version?: unknown; chain?: string } = {},
) {
  expect(res.status).toBe(1);
  expect(res.stdout).not.toContain("PASS —");
  expect(res.stdout).toContain("npm-install");
  expect(res.stdout).toContain(subject.ghsa);
  expect(res.stdout).toContain(subject.pkgName);
  expect(res.stdout).toContain(fields.chain ?? subject.chain);
  expect(res.stdout).toContain(`node ${fields.node ?? subject.node}`);
  expect(res.stdout).toContain(
    `expected ${JSON.stringify(fields.version === undefined ? subject.version : fields.version)}`,
  );
  expect(res.stdout).toContain(observed);
  expect(res.stdout).toContain("Maintainer:");
}

describe.each(SUBJECTS)("root npm-install binding — $name", (subject) => {
  const pathKinds = [
    { name: "single path", entries: () => [npmEntry(subject)], bun: () => ({}) },
    { name: "sibling path", entries: () => [bunEntry(subject), npmEntry(subject)], bun: () => subject.bun },
  ];

  for (const path of pathKinds) {
    const run = (over: {
      entries?: object[];
      tree?: [string, Record<string, unknown>][];
      npm?: object;
      after?: (root: string, prefixes: Record<string, string>) => void;
    } = {}) =>
      runGate({
        entries: over.entries ?? path.entries(),
        bun: path.bun(),
        npm: { "npm-install": over.npm ?? subject.npm },
        deps: { "npm-install": subject.deps },
        trees: { "npm-install": over.tree ?? subject.tree },
        after: over.after,
      });

    describe(path.name, () => {
      it("allows the reviewed tree", () => {
        const res = run();
        console.log(`[${subject.name}/${path.name}] control`, res.status, summary(res));
        expect(res.status).toBe(0);
        expect(res.stdout).toContain("PASS —");
      }, 30_000);

      it("refuses a second copy reported outside the declared chain", () => {
        const res = run({
          tree: [...subject.tree, ...subject.extraTree],
          npm: advisory(subject.ghsa, subject.pkgName, subject.severity, [subject.node, subject.extraNode]),
        });
        console.log(`[${subject.name}/${path.name}] extra node`, res.status, summary(res));
        expectBindingRefusal(
          res,
          subject,
          `npm audit reports ${JSON.stringify(subject.extraNode)}, which is not the resolved node ${JSON.stringify(subject.node)}`,
          { node: subject.extraNode },
        );
      }, 30_000);

      it("refuses the resolved node at another version", () => {
        const otherTree = subject.tree.map(([node, manifest]) =>
          node === subject.node
            ? [node, pkg(subject.pkgName, subject.otherVersion, Object.keys((manifest as any).dependencies ?? {}))]
            : [node, manifest],
        );
        const res = run({ tree: otherTree as [string, Record<string, unknown>][] });
        console.log(`[${subject.name}/${path.name}] other version`, res.status, summary(res));
        expectBindingRefusal(res, subject, `package-lock records ${subject.otherVersion}`);
      }, 30_000);

      it("refuses a lock row at another version than the manifest and the entry", () => {
        const res = run({
          after: (_root, prefixes) => {
            const lockPath = join(prefixes["npm-install"]!, "package-lock.json");
            const lock = JSON.parse(readFileSync(lockPath, "utf8"));
            lock.packages[subject.node].version = subject.otherVersion;
            writeFileSync(lockPath, JSON.stringify(lock));
          },
        });
        console.log(`[${subject.name}/${path.name}] lock mismatch`, res.status, summary(res));
        expectBindingRefusal(res, subject, `package-lock records ${subject.otherVersion}`);
      }, 30_000);

      it("refuses a version the audit report supplies for the resolved node", () => {
        const res = run({
          npm: {
            ...advisory(subject.ghsa, subject.pkgName, subject.severity, [subject.node]),
            packages: { [subject.node]: { version: subject.otherVersion } },
          },
        });
        console.log(`[${subject.name}/${path.name}] audit version`, res.status, summary(res));
        expectBindingRefusal(res, subject, `audit reports ${JSON.stringify(subject.otherVersion)}`);
        expect(res.stdout).toContain(subject.otherVersion);
      }, 30_000);

      it("refuses an empty package-lock row for the node", () => {
        const res = run({
          after: (_root, prefixes) => {
            const lockPath = join(prefixes["npm-install"]!, "package-lock.json");
            const lock = JSON.parse(readFileSync(lockPath, "utf8"));
            lock.packages[subject.node] = {};
            writeFileSync(lockPath, JSON.stringify(lock));
          },
        });
        console.log(`[${subject.name}/${path.name}] empty lock row`, res.status, summary(res));
        expectBindingRefusal(res, subject, `records no version for ${subject.node}`);
      }, 30_000);

      it("refuses a package-lock row with an empty version", () => {
        const res = run({
          after: (_root, prefixes) => {
            const lockPath = join(prefixes["npm-install"]!, "package-lock.json");
            const lock = JSON.parse(readFileSync(lockPath, "utf8"));
            lock.packages[subject.node] = { version: "" };
            writeFileSync(lockPath, JSON.stringify(lock));
          },
        });
        console.log(`[${subject.name}/${path.name}] empty lock version`, res.status, summary(res));
        expectBindingRefusal(res, subject, `records no version for ${subject.node}`);
      }, 30_000);

      it("refuses an installed package.json with no version", () => {
        const res = run({
          after: (_root, prefixes) => {
            const manifestPath = join(prefixes["npm-install"]!, subject.node, "package.json");
            const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
            delete manifest.version;
            writeFileSync(manifestPath, JSON.stringify(manifest));
          },
        });
        console.log(`[${subject.name}/${path.name}] manifest without version`, res.status, summary(res));
        expectBindingRefusal(res, subject, `has no version`);
      }, 30_000);

      it("refuses the resolved node's installed package.json at another version", () => {
        const res = run({
          after: (_root, prefixes) => {
            const manifestPath = join(prefixes["npm-install"]!, subject.node, "package.json");
            const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
            manifest.version = subject.otherVersion;
            writeFileSync(manifestPath, JSON.stringify(manifest));
          },
        });
        console.log(`[${subject.name}/${path.name}] manifest version`, res.status, summary(res));
        expectBindingRefusal(res, subject, `installed package.json has ${subject.otherVersion}`);
      }, 30_000);

      it("refuses an installed package.json whose name is not the package name", () => {
        const res = run({
          after: (_root, prefixes) => {
            const manifestPath = join(prefixes["npm-install"]!, subject.node, "package.json");
            const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
            manifest.name = "another-package";
            writeFileSync(manifestPath, JSON.stringify(manifest));
          },
        });
        console.log(`[${subject.name}/${path.name}] manifest name`, res.status, summary(res));
        expectBindingRefusal(res, subject, `package name mismatch for ${subject.pkgName}`, { node: "none" });
      }, 30_000);

      it("refuses an advisory with no reported nodes", () => {
        const res = run({ npm: advisory(subject.ghsa, subject.pkgName, subject.severity, []) });
        console.log(`[${subject.name}/${path.name}] no nodes`, res.status, summary(res));
        expectBindingRefusal(res, subject, "npm audit reported no nodes", { node: "none" });
      }, 30_000);

      it("refuses an exception with no version", () => {
        const entry = { ...npmEntry(subject), version: undefined };
        const res = run({ entries: path.name === "single path" ? [entry] : [bunEntry(subject), entry] });
        console.log(`[${subject.name}/${path.name}] absent version`, res.status, summary(res));
        expect(res.status).toBe(1);
        expect(res.stdout).not.toContain("PASS —");
      }, 30_000);

      it("refuses an exception with a non-string version", () => {
        const entry = { ...npmEntry(subject), version: 7.5 };
        const res = run({ entries: path.name === "single path" ? [entry] : [bunEntry(subject), entry] });
        console.log(`[${subject.name}/${path.name}] non-string version`, res.status, summary(res));
        expect(res.status).toBe(1);
        expect(res.stdout).not.toContain("PASS —");
      }, 30_000);

      it("refuses a broken dependency chain", () => {
        const entry = { ...npmEntry(subject), introducedBy: `@tpsdev-ai/flair -> missing-dep -> ${subject.pkgName}` };
        const res = run({ entries: path.name === "single path" ? [entry] : [bunEntry(subject), entry] });
        console.log(`[${subject.name}/${path.name}] broken chain`, res.status, summary(res));
        expectBindingRefusal(res, subject, "does not depend on missing-dep", {
          node: "none",
          chain: `@tpsdev-ai/flair -> missing-dep -> ${subject.pkgName}`,
        });
      }, 30_000);

      it("refuses an unreadable node package.json", () => {
        const res = run({
          after: (root, prefixes) => {
            const manifest = join(prefixes["npm-install"]!, subject.node, "package.json");
            rmSync(manifest);
            symlinkSync(join(root, "missing-manifest"), manifest);
          },
        });
        console.log(`[${subject.name}/${path.name}] unreadable manifest`, res.status, summary(res));
        expectBindingRefusal(res, subject, "cannot resolve the dependency chain", { node: "none" });
      }, 30_000);

      it("refuses a malformed node package.json", () => {
        const res = run({
          after: (_root, prefixes) => {
            writeFileSync(join(prefixes["npm-install"]!, subject.node, "package.json"), "{invalid");
          },
        });
        console.log(`[${subject.name}/${path.name}] malformed manifest`, res.status, summary(res));
        expectBindingRefusal(res, subject, "cannot resolve the dependency chain", { node: "none" });
      }, 30_000);

      it("refuses an absent package-lock row for the node", () => {
        const res = run({
          after: (_root, prefixes) => {
            const lockPath = join(prefixes["npm-install"]!, "package-lock.json");
            const lock = JSON.parse(readFileSync(lockPath, "utf8"));
            delete lock.packages[subject.node];
            writeFileSync(lockPath, JSON.stringify(lock));
          },
        });
        console.log(`[${subject.name}/${path.name}] absent lock row`, res.status, summary(res));
        expectBindingRefusal(res, subject, `has no row for ${subject.node}`);
      }, 30_000);

      it("refuses a final node that is a symlink outside the install prefix", () => {
        const res = run({
          after: (root, prefixes) => {
            const outside = join(root, "outside-final");
            mkdirSync(outside, { recursive: true });
            writeFileSync(join(outside, "package.json"), JSON.stringify(pkg(subject.pkgName, subject.version)));
            rmSync(join(prefixes["npm-install"]!, subject.node), { recursive: true, force: true });
            symlinkSync(outside, join(prefixes["npm-install"]!, subject.node), "dir");
          },
        });
        console.log(`[${subject.name}/${path.name}] final symlink`, res.status, summary(res));
        expectBindingRefusal(res, subject, "outside-final");
      }, 30_000);

      it("refuses a first link that is a symlink outside the install prefix", () => {
        const res = run({
          after: (root, prefixes) => {
            const outside = join(root, "outside-first-link");
            mkdirSync(outside, { recursive: true });
            writeFileSync(join(outside, "package.json"),
              JSON.stringify({ name: "@tpsdev-ai/flair", version: "1.0.0", dependencies: subject.deps }));
            const first = join(prefixes["npm-install"]!, "node_modules/@tpsdev-ai/flair");
            rmSync(first, { recursive: true, force: true });
            symlinkSync(outside, first, "dir");
          },
        });
        console.log(`[${subject.name}/${path.name}] first link symlink`, res.status, summary(res));
        expectBindingRefusal(res, subject, "outside-first-link");
      }, 30_000);

      if (subject.intermediateLink) {
        it("refuses an intermediate link that is a symlink outside the install prefix", () => {
          const res = run({
            after: (root, prefixes) => {
              const outside = join(root, "outside-first");
              mkdirSync(outside, { recursive: true });
              writeFileSync(join(outside, "package.json"), JSON.stringify(pkg("harper", "5.3.6", ["validate.js"])));
              mkdirSync(join(outside, "node_modules", "validate.js"), { recursive: true });
              writeFileSync(join(outside, "node_modules", "validate.js", "package.json"), JSON.stringify(pkg("validate.js", "0.13.1")));
              rmSync(join(prefixes["npm-install"]!, subject.intermediateLink!), { recursive: true, force: true });
              symlinkSync(outside, join(prefixes["npm-install"]!, subject.intermediateLink!), "dir");
            },
          });
          console.log(`[${subject.name}/${path.name}] intermediate symlink`, res.status, summary(res));
          expectBindingRefusal(res, subject, "outside-first");
        }, 30_000);
      }

      if (subject.name === "validate.js") {
        const hoisted = "node_modules/validate.js";
        const shadowed = (after: (root: string, prefixes: Record<string, string>) => void) =>
          run({
            tree: [...subject.tree, [hoisted, pkg(subject.pkgName, subject.version)]],
            npm: advisory(subject.ghsa, subject.pkgName, subject.severity, [hoisted]),
            after,
          });

        it("refuses a dangling nested package.json rather than a hoisted copy", () => {
          const res = shadowed((root, prefixes) => {
            const manifest = join(prefixes["npm-install"]!, subject.node, "package.json");
            rmSync(manifest);
            symlinkSync(join(root, "missing-nested-manifest"), manifest);
          });
          console.log(`[${subject.name}/${path.name}] dangling nested manifest`, res.status, summary(res));
          expectBindingRefusal(res, subject, "cannot resolve the dependency chain", { node: "none" });
        }, 30_000);

        const hoistedTree = (): [string, Record<string, unknown>][] => [
          ["node_modules/harper", pkg("harper", "5.3.6", ["validate.js"])],
          [hoisted, pkg(subject.pkgName, subject.version)],
        ];

        it("admits a hoisted validate.js when the nested candidate is absent", () => {
          const res = run({
            tree: hoistedTree(),
            npm: advisory(subject.ghsa, subject.pkgName, subject.severity, [hoisted]),
          });
          console.log(`[${subject.name}/${path.name}] hoisted admission`, res.status, summary(res));
          expect(res.status).toBe(0);
          expect(res.stdout).toContain("PASS —");
        }, 30_000);

        const nestedNode = `node_modules/harper/node_modules/${subject.pkgName}`;

        // Node's own answer for the package as required from harper, from a
        // spawned `node` child: BUN's in-process createRequire is the wrong
        // resolver under `bun test`.
        const nodeAnswer = (
          root: string,
          prefixes: Record<string, string>,
          anchorNode = "node_modules/harper",
          request = subject.pkgName,
        ): string | null => {
          const script = join(root, "node-resolve.mjs");
          writeFileSync(
            script,
            [
              'import { createRequire } from "node:module";',
              'import { readFileSync } from "node:fs";',
              'const input = JSON.parse(readFileSync(0, "utf8"));',
              'try {',
              '  process.stdout.write(JSON.stringify(createRequire(input.anchor).resolve(input.request)));',
              '} catch (e) {',
              '  if (e.code === "MODULE_NOT_FOUND") process.stdout.write("null");',
              '  else throw e;',
              '}',
              "",
            ].join("\n"),
          );
          const run = spawnSync("node", [script], {
            input: JSON.stringify({
              anchor: join(prefixes["npm-install"]!, ...anchorNode.split("/"), "package.json"),
              request,
            }),
            encoding: "utf8",
            timeout: 20_000,
            env: { PATH: process.env.PATH ?? "", HOME: join(root, "home") },
          });
          if (run.error || run.status !== 0) {
            throw new Error(`node resolver failed (status ${run.status}, ${run.error?.message ?? "no spawn error"}):\n${run.stderr}`);
          }
          return JSON.parse(run.stdout) as string | null;
        };

        /** Hoisted admission setup, with `damage` applied at the nearer level. */
        const nearer = (
          damage: (nestedDir: string) => void,
          expected?: (nestedDir: string) => string,
        ) => {
          const observed = { answer: null as string | null, nestedDir: "", expected: "" };
          const res = run({
            tree: hoistedTree(),
            npm: advisory(subject.ghsa, subject.pkgName, subject.severity, [hoisted]),
            after: (root, prefixes) => {
              const nestedDir = join(prefixes["npm-install"]!, ...nestedNode.split("/"));
              observed.nestedDir = nestedDir;
              mkdirSync(join(prefixes["npm-install"]!, "node_modules", "harper", "node_modules"), { recursive: true });
              damage(nestedDir);
              if (expected) observed.expected = realpathSync(expected(nestedDir));
              observed.answer = nodeAnswer(root, prefixes);
            },
          });
          return { res, answer: observed.answer, nestedDir: observed.nestedDir, expected: observed.expected };
        };

        // The gate resolves a chain by package directories with a package.json in the
        // node_modules search order, never by entry points. A nearer package directory
        // with a package.json but no loadable entry is therefore the resolved node, even
        // when Node's loader skips it for the hoisted copy. The npm audit reports below
        // are SYNTHETIC (hand-selected nodes, not a real npm run): the case shows the gate
        // admits only a report naming the resolved node and refuses one naming the copy
        // Node loads. Node is spawned first and its answer recorded.
        it("binds the package directory its own search resolves, not Node's runtime entry (synthetic audit reports)", () => {
          const hoistedVersion = subject.otherVersion;
          const both = (): [string, Record<string, unknown>][] => [
            ["node_modules/harper", pkg("harper", "5.3.6", ["validate.js"])],
            [hoisted, pkg(subject.pkgName, hoistedVersion)],
            [nestedNode, pkg(subject.pkgName, subject.version)],
          ];
          const observed: { answer: string | null; expected: string }[] = [];
          const runWith = (reported: string[]) => {
            let answer: string | null = null;
            let expected = "";
            const res = run({
              tree: both(),
              npm: advisory(subject.ghsa, subject.pkgName, subject.severity, reported),
              after: (root, prefixes) => {
                const index = join(prefixes["npm-install"]!, hoisted, "index.js");
                writeFileSync(index, "module.exports = {};\n");
                expected = realpathSync(index);
                answer = nodeAnswer(root, prefixes);
                observed.push({ answer, expected });
              },
            });
            return res;
          };
          // (i) audit reports the hoisted copy Node actually loads: off-chain.
          const offChain = runWith([hoisted]);
          console.log(`[${subject.name}/${path.name}] npm-tree dir vs Node entry, hoisted reported`, offChain.status, summary(offChain), `node -> ${observed[0]?.answer}`);
          expect(observed[0]?.answer).toBe(observed[0]?.expected);
          expect(offChain.status).toBe(1);
          expectBindingRefusal(offChain, subject, `npm audit reports ${JSON.stringify(hoisted)}, which is not the resolved node ${JSON.stringify(nestedNode)}`, { node: hoisted });
          // (ii) audit reports the nested package directory its own search resolves.
          const admitted = runWith([nestedNode]);
          console.log(`[${subject.name}/${path.name}] npm-tree dir vs Node entry, nested reported`, admitted.status, summary(admitted), `node -> ${observed[1]?.answer}`);
          expect(observed[1]?.answer).toBe(observed[1]?.expected);
          expect(admitted.status).toBe(0);
          expect(admitted.stdout).toContain("PASS —");
        }, 30_000);

        const nearerDetail = (path: string) =>
          `${path} is present where Node looks for ${subject.pkgName}; the gate binds only a package directory with a package.json and does not skip a nearer candidate`;

        it("refuses a nearer validate.js file that Node's resolver loads", () => {
          const { res, answer, expected } = nearer(
            (dir) => {
              writeFileSync(dir, "module.exports = {};\n");
            },
            (dir) => dir,
          );
          console.log(`[${subject.name}/${path.name}] nested file`, res.status, summary(res), `node -> ${answer}`);
          expect(answer).toBe(expected);
          expect(res.status).toBe(1);
          expectBindingRefusal(res, subject, nearerDetail(nestedNode), { node: "none" });
        }, 30_000);

        it("refuses a nearer validate.js directory with only index.js", () => {
          const { res, answer, expected } = nearer(
            (dir) => {
              mkdirSync(dir, { recursive: true });
              writeFileSync(join(dir, "index.js"), "module.exports = {};\n");
            },
            (dir) => join(dir, "index.js"),
          );
          console.log(`[${subject.name}/${path.name}] nested index`, res.status, summary(res), `node -> ${answer}`);
          expect(answer).toBe(expected);
          expect(res.status).toBe(1);
          expectBindingRefusal(res, subject, nearerDetail(nestedNode), { node: "none" });
        }, 30_000);

        it("refuses an empty nearer directory even though Node loads the hoisted copy (fail closed)", () => {
          const observed = { answer: null as string | null, hoistedIndex: "", expected: "" };
          const res = run({
            tree: hoistedTree(),
            npm: advisory(subject.ghsa, subject.pkgName, subject.severity, [hoisted]),
            after: (root, prefixes) => {
              const prefix = prefixes["npm-install"]!;
              mkdirSync(join(prefix, ...nestedNode.split("/")), { recursive: true });
              observed.hoistedIndex = join(prefix, hoisted, "index.js");
              writeFileSync(observed.hoistedIndex, "module.exports = {};\n");
              observed.expected = realpathSync(observed.hoistedIndex);
              observed.answer = nodeAnswer(root, prefixes);
            },
          });
          console.log(`[${subject.name}/${path.name}] empty nearer directory`, res.status, summary(res), `node -> ${observed.answer}`);
          expect(observed.answer).toBe(observed.expected);
          expect(res.status).toBe(1);
          expectBindingRefusal(res, subject, nearerDetail(nestedNode), { node: "none" });
        }, 30_000);

        it("refuses a sibling validate.js.js file beside a valid nearer package", () => {
          const observed = { answer: null as string | null, nestedDir: "", expected: "" };
          const res = run({
            tree: [...hoistedTree(), [nestedNode, pkg(subject.pkgName, subject.version)]],
            npm: advisory(subject.ghsa, subject.pkgName, subject.severity, [nestedNode]),
            after: (root, prefixes) => {
              const nestedDir = join(prefixes["npm-install"]!, ...nestedNode.split("/"));
              observed.nestedDir = nestedDir;
              writeFileSync(join(nestedDir, "index.js"), "module.exports = {};\n");
              writeFileSync(`${nestedDir}.js`, "module.exports = {};\n");
              observed.expected = realpathSync(`${nestedDir}.js`);
              observed.answer = nodeAnswer(root, prefixes);
            },
          });
          console.log(`[${subject.name}/${path.name}] sibling .js file`, res.status, summary(res), `node -> ${observed.answer}`);
          expect(observed.answer).toBe(observed.expected);
          expect(res.status).toBe(1);
          expectBindingRefusal(res, subject, nearerDetail(`${nestedNode}.js`), { node: "none" });
        }, 30_000);

        it("refuses a dangling nearer validate.js link rather than the hoisted copy", () => {
          const observed = { answer: null as string | null, expected: "" };
          const res = run({
            tree: hoistedTree(),
            npm: advisory(subject.ghsa, subject.pkgName, subject.severity, [hoisted]),
            after: (root, prefixes) => {
              const prefix = prefixes["npm-install"]!;
              const nestedDir = join(prefix, ...nestedNode.split("/"));
              mkdirSync(join(prefix, "node_modules", "harper", "node_modules"), { recursive: true });
              symlinkSync(join(nestedDir, "..", "missing-nearer"), nestedDir);
              const hoistedIndex = join(prefix, hoisted, "index.js");
              writeFileSync(hoistedIndex, "module.exports = {};\n");
              observed.expected = realpathSync(hoistedIndex);
              observed.answer = nodeAnswer(root, prefixes);
            },
          });
          console.log(`[${subject.name}/${path.name}] dangling nearer link`, res.status, summary(res), `node -> ${observed.answer}`);
          expect(observed.answer).toBe(observed.expected);
          expect(res.status).toBe(1);
          expectBindingRefusal(res, subject, nearerDetail(nestedNode), { node: "none" });
        }, 30_000);

        it("admits a sibling validate.js.js package directory beside a valid nearer package", () => {
          const nestedEntry = nestedNode;
          const siblingEntry = `${nestedNode}.js`;
          const observed = { answer: null as string | null };
          const res = run({
            tree: [
              ...hoistedTree(),
              [nestedEntry, pkg(subject.pkgName, subject.version)],
              [siblingEntry, pkg(`${subject.pkgName}.js`, "1.0.0")],
            ],
            npm: advisory(subject.ghsa, subject.pkgName, subject.severity, [nestedEntry]),
            after: (root, prefixes) => {
              writeFileSync(join(prefixes["npm-install"]!, ...nestedEntry.split("/"), "index.js"), "module.exports = {};\n");
              writeFileSync(join(prefixes["npm-install"]!, ...siblingEntry.split("/"), "index.js"), "module.exports = {};\n");
              observed.answer = nodeAnswer(root, prefixes);
            },
          });
          console.log(`[${subject.name}/${path.name}] sibling .js package`, res.status, summary(res), `node -> ${observed.answer}`);
          expect(observed.answer?.endsWith(join("node_modules", "harper", "node_modules", subject.pkgName, "index.js"))).toBe(true);
          expect(res.status).toBe(0);
          expect(res.stdout).toContain("PASS —");
        }, 30_000);

        // Node's search list holds the node_modules directories it looks in; a
        // directory named node_modules contributes none. This fixture puts a
        // valid copy at harper/node_modules/node_modules/validate.js, which a
        // dirname climb reaches but Node never looks in.
        it("resolves past a skipped node_modules/node_modules level to the hoisted copy, as Node does", () => {
          const wrapper = "node_modules/harper/node_modules/nested-wrapper";
          const skipped = "node_modules/harper/node_modules/node_modules/validate.js";
          const chain = "@tpsdev-ai/flair -> harper -> nested-wrapper -> validate.js";
          const expectedIndex = "node_modules/validate.js/index.js";
          const observed = { answer: null as string | null, expected: "" };
          const entry = { ...npmEntry(subject), introducedBy: chain };
          const res = run({
            entries: path.name === "single path" ? [entry] : [bunEntry(subject), entry],
            tree: [
              ["node_modules/harper", pkg("harper", "5.3.6", ["nested-wrapper"])],
              [wrapper, pkg("nested-wrapper", "1.0.0", ["validate.js"])],
              [hoisted, pkg(subject.pkgName, subject.version)],
              [skipped, pkg(subject.pkgName, subject.version)],
            ],
            npm: advisory(subject.ghsa, subject.pkgName, subject.severity, [skipped]),
            after: (root, prefixes) => {
              const index = join(prefixes["npm-install"]!, ...expectedIndex.split("/"));
              writeFileSync(index, "module.exports = {};\n");
              const skippedIndex = join(prefixes["npm-install"]!, ...skipped.split("/"), "index.js");
              writeFileSync(skippedIndex, "module.exports = {};\n");
              observed.expected = realpathSync(index);
              observed.answer = nodeAnswer(root, prefixes, wrapper, subject.pkgName);
            },
          });
          console.log(`[${subject.name}/${path.name}] skipped level`, res.status, summary(res), `node -> ${observed.answer}`);
          expect(observed.answer).toBe(observed.expected);
          expect(observed.answer?.endsWith(join("node_modules", subject.pkgName, "index.js"))).toBe(true);
          expect(res.status).toBe(1);
          expectBindingRefusal(
            res,
            subject,
            `npm audit reports ${JSON.stringify(skipped)}, which is not the resolved node ${JSON.stringify(hoisted)}`,
            { node: skipped, chain },
          );
        }, 30_000);

        // The gate does not re-derive Node's search through a loaded package's
        // real path: it binds only a chain installed without links, and names
        // the first link that is one.
        it("refuses a linked chain link inside the prefix, naming the link", () => {
          const store = "node_modules/.store/harper";
          const storeNested = `${store}/node_modules/validate.js`;
          const linkDetail =
            "node_modules/harper is a link to node_modules/.store/harper; the gate binds only a chain installed without links";
          const res = run({
            tree: [
              [store, pkg("harper", "5.3.6", ["validate.js"])],
              [storeNested, pkg(subject.pkgName, subject.version)],
            ],
            after: (_root, prefixes) => {
              const prefix = prefixes["npm-install"]!;
              symlinkSync(join(prefix, ...store.split("/")), join(prefix, "node_modules", "harper"), "dir");
              const index = join(prefix, ...storeNested.split("/"), "index.js");
              writeFileSync(index, "module.exports = {};\n");
              const lockPath = join(prefix, "package-lock.json");
              const lock = JSON.parse(readFileSync(lockPath, "utf8"));
              lock.packages["node_modules/harper"] = { version: "5.3.6", dependencies: { [subject.pkgName]: "*" } };
              lock.packages[`node_modules/harper/node_modules/${subject.pkgName}`] = { version: subject.version };
              writeFileSync(lockPath, JSON.stringify(lock));
            },
          });
          console.log(`[${subject.name}/${path.name}] linked chain link`, res.status, summary(res));
          expect(res.status).toBe(1);
          expect(res.stdout).not.toContain("PASS —");
          expect(res.stdout).toContain(linkDetail);
          expect(res.stdout).toContain("Maintainer:");
        }, 30_000);

        it("refuses a hoisted validate.js at another version", () => {
          const res = run({
            tree: hoistedTree(),
            npm: advisory(subject.ghsa, subject.pkgName, subject.severity, [hoisted]),
            after: (_root, prefixes) => {
              const manifestPath = join(prefixes["npm-install"]!, hoisted, "package.json");
              const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
              manifest.version = subject.otherVersion;
              writeFileSync(manifestPath, JSON.stringify(manifest));
            },
          });
          console.log(`[${subject.name}/${path.name}] hoisted other version`, res.status, summary(res));
          expectBindingRefusal(res, subject, `installed package.json has ${subject.otherVersion}`, { node: hoisted });
          expect(res.stdout).toContain(subject.otherVersion);
        }, 30_000);

        if (typeof process.getuid !== "function" || process.getuid() !== 0) {
          it("refuses an unreadable nested candidate rather than a hoisted copy", () => {
            const unreadable = mkdtempSync(join(tmpdir(), "flair-nested-unreadable-"));
            try {
              const target = join(unreadable, "package.json");
              writeFileSync(target, JSON.stringify({ name: subject.pkgName, version: subject.version }));
              chmodSync(unreadable, 0o000);
              const res = shadowed((_root, prefixes) => {
                const manifest = join(prefixes["npm-install"]!, subject.node, "package.json");
                rmSync(manifest);
                symlinkSync(target, manifest);
              });
              console.log(`[${subject.name}/${path.name}] unreadable nested candidate`, res.status, summary(res));
              expectBindingRefusal(res, subject, "cannot resolve the dependency chain", { node: "none" });
            } finally {
              chmodSync(unreadable, 0o755);
              rmSync(unreadable, { recursive: true, force: true });
            }
          }, 30_000);
        }
      }
    });
  }
});

describe("the harper-under-harper naming check stays strict", () => {
  const subject = SUBJECTS.find((s) => s.name === "validate.js")!;
  const shrinkwrap = (_root: string, prefixes: Record<string, string>) => {
    writeFileSync(
      join(prefixes["npm-install"]!, "node_modules/harper", "npm-shrinkwrap.json"),
      JSON.stringify({ packages: { "node_modules/validate.js": { version: subject.version } } }),
    );
  };

  it("refuses a vendor-pinned entry whose chain does not start at harper", () => {
    const entry = {
      ...baseEntry(subject),
      class: "vendor-pinned",
      sources: ["npm-install"],
      version: subject.version,
      introducedBy: "other -> harper -> validate.js",
    };
    const res = runGate({
      entries: [entry],
      bun: {},
      npm: { "npm-install": subject.npm },
      deps: { "npm-install": subject.deps },
      trees: { "npm-install": subject.tree },
      after: shrinkwrap,
    });
    console.log("[naming] vendor-pinned", res.status, summary(res));
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain("PASS —");
    expect(res.stdout).toContain('does not start with "harper -> "');
  }, 30_000);

  it("refuses a bound entry whose chain does not start at the consumer root", () => {
    const entry = { ...npmEntry(subject), introducedBy: "other -> harper -> validate.js" };
    const res = runGate({
      entries: [entry],
      bun: {},
      npm: { "npm-install": subject.npm },
      deps: { "npm-install": subject.deps },
      trees: { "npm-install": subject.tree },
    });
    console.log("[naming] bound", res.status, summary(res));
    expectBindingRefusal(res, subject, "invalid @tpsdev-ai/flair dependency chain", {
      node: "none",
      chain: "other -> harper -> validate.js",
    });
    expect(res.stdout).toContain("invalid @tpsdev-ai/flair dependency chain");
  }, 30_000);

  it("refuses a bound entry whose resolved chain routes through a wrapper", () => {
    const entry = {
      ...npmEntry(subject),
      introducedBy: "@tpsdev-ai/flair -> wrapper -> harper -> validate.js",
    };
    const res = runGate({
      entries: [entry],
      bun: {},
      npm: { "npm-install": subject.npm },
      deps: { "npm-install": { wrapper: "1.0.0" } },
      trees: {
        "npm-install": [
          ["node_modules/wrapper", pkg("wrapper", "1.0.0", ["harper"])],
          ["node_modules/harper", pkg("harper", "5.3.6", ["validate.js"])],
          [VALIDATE_NODE, pkg("validate.js", "0.13.1")],
        ],
      },
    });
    console.log("[naming] bound via wrapper", res.status, summary(res));
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain("PASS —");
    expect(res.stdout).toContain('does not start with "@tpsdev-ai/flair -> harper -> "');
  }, 30_000);
});

describe("the npm-install binding predicate is deny-by-default", () => {
  const base = (): Record<string, any> => ({
    ...npmEntry(SUBJECTS[0]!),
    class: "future-class",
    version: undefined,
  });
  const problemsFor = (entry: object) => {
    const allowlist = { policy: ALLOWLIST.policy, entries: [entry] };
    const caps = lifetimeCapsFromPolicy(allowlist, []);
    return validateAllowlist(allowlist, new Date("2026-12-02"), caps).join("\n");
  };

  it("requires the exact version of an npm-install record with a class added later", () => {
    const problems = problemsFor(base());
    expect(problems).toContain('must declare the exact "version"');
    expect(problems).toContain('unknown class "future-class"');
  });

  it("refuses a non-vendor-pinned npm-install record with no version", () => {
    const problems = problemsFor({ ...npmEntry(SUBJECTS[0]!), version: undefined });
    expect(problems).toContain('must declare the exact "version"');
  });

  it("refuses a non-vendor-pinned npm-install record with two chains", () => {
    const problems = problemsFor({
      ...npmEntry(SUBJECTS[0]!),
      introducedBy: "@tpsdev-ai/flair -> tar; @tpsdev-ai/flair -> other -> tar",
    });
    expect(problems).toContain("exactly one dependency chain");
  });

  it("refuses a record that still names the bun source alongside npm-install", () => {
    const problems = problemsFor({ ...npmEntry(SUBJECTS[0]!), sources: ["bun", "npm-install"] });
    expect(problems).toContain('sources exactly ["npm-install"]');
  });

  it("requires an exact version on a vendor-pinned npm-install record while leaving its chain exempt (#3419)", () => {
    const withoutVersion = problemsFor({
      ...npmEntry(SUBJECTS[0]!),
      class: "vendor-pinned",
      version: undefined,
      introducedBy: "@tpsdev-ai/flair -> tar; @tpsdev-ai/flair -> other -> tar",
    });
    expect(withoutVersion).toContain('must declare the exact "version"');
    expect(withoutVersion).not.toContain("exactly one dependency chain");

    const twoSourcesWithoutVersion = problemsFor({
      ...npmEntry(SUBJECTS[0]!),
      class: "vendor-pinned",
      sources: ["npm-install", "npm-install-mcp"],
      version: undefined,
    });
    expect(twoSourcesWithoutVersion).toContain('must declare the exact "version"');

    const rangeVersion = problemsFor({
      ...npmEntry(SUBJECTS[0]!),
      class: "vendor-pinned",
      version: "^7.5.24",
    });
    expect(rangeVersion).toContain('must declare the exact "version"');

    const oneElementArray = problemsFor({
      ...npmEntry(SUBJECTS[0]!),
      class: "vendor-pinned",
      version: ["7.5.24"],
    });
    expect(oneElementArray).toContain("at least two distinct exact versions");

    const rangeInArray = problemsFor({
      ...npmEntry(SUBJECTS[0]!),
      class: "vendor-pinned",
      version: ["7.5.24", "^7.5.25"],
    });
    expect(rangeInArray).toContain("must declare exact versions");

    const dupArray = problemsFor({
      ...npmEntry(SUBJECTS[0]!),
      class: "vendor-pinned",
      version: ["7.5.24", "7.5.24"],
    });
    expect(dupArray).toContain("must not duplicate version");

    const validArray = problemsFor({
      ...npmEntry(SUBJECTS[0]!),
      class: "vendor-pinned",
      version: ["3.1.0", "4.2.1"],
    });
    expect(validArray).toBe("");

    const validSingle = problemsFor({
      ...npmEntry(SUBJECTS[0]!),
      class: "vendor-pinned",
      version: "7.5.24",
      introducedBy: "@tpsdev-ai/flair -> tar; @tpsdev-ai/flair -> other -> tar",
    });
    expect(validSingle).toBe("");
  });
});

describe("dependency chain names may not be `.` or `..` (#3229)", () => {
  const entryFor = (chain: string) => ({ ...npmEntry(SUBJECTS[1]!), introducedBy: chain });
  const problemsFor = (chain: string) => {
    const allowlist = { policy: ALLOWLIST.policy, entries: [entryFor(chain)] };
    const caps = lifetimeCapsFromPolicy(allowlist, []);
    return validateAllowlist(allowlist, new Date("2026-12-02"), caps).join("\n");
  };
  const input = { package: "@tpsdev-ai/flair" };
  // The chain check validates the names before touching the install tree, so a
  // prefix that does not exist still distinguishes `invalid ... dependency chain`
  // from the resolution failure the accepted names reach.
  const chainError = (chain: string) => {
    try {
      resolveConsumerChain("/nonexistent-fixture-prefix", entryFor(chain), input, "validate.js");
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };

  const BAD = [
    "@tpsdev-ai/flair -> .. -> validate.js",
    "@tpsdev-ai/flair -> . -> validate.js",
    "@tpsdev-ai/flair -> @scope/.. -> validate.js",
    "@tpsdev-ai/flair -> @../x -> validate.js",
    "@tpsdev-ai/flair -> @./x -> validate.js",
    "@tpsdev-ai/flair -> @scope/. -> validate.js",
  ];
  const GOOD = [
    "@tpsdev-ai/flair -> @scope/pkg -> validate.js",
    "@tpsdev-ai/flair -> a.b -> validate.js",
    "@tpsdev-ai/flair -> a..b -> validate.js",
  ];

  for (const chain of BAD) {
    it(`refuses ${JSON.stringify(chain)} at validation`, () => {
      expect(problemsFor(chain)).toContain("exactly one dependency chain");
    });
    it(`refuses ${JSON.stringify(chain)} at the chain check`, () => {
      expect(chainError(chain)).toContain("invalid @tpsdev-ai/flair dependency chain");
    });
  }

  for (const chain of GOOD) {
    it(`accepts ${JSON.stringify(chain)} at validation`, () => {
      expect(problemsFor(chain)).not.toContain("exactly one dependency chain");
    });
    it(`accepts ${JSON.stringify(chain)} at the chain check`, () => {
      expect(chainError(chain)).not.toContain("invalid @tpsdev-ai/flair dependency chain");
    });
  }
});
