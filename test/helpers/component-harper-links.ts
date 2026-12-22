/** The component's harper link, so it runs the package the lane runs. */
import { mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The harper package this lane runs: the matrix prefix's, else the checkout's. */
export function expectedHarperRoot(): string {
  const binDir = process.env.FLAIR_TEST_HARPER_BIN_DIR;
  return realpathSync(join(binDir ? binDir : resolve("."), "node_modules", "harper"));
}

/**
 * The component's own node_modules: harper linked directly to the package this
 * lane runs, and each other runtime dependency linked by name. Harper's loader
 * replaces a component's `node_modules/harper` that is not the running package;
 * here that entry is the component's own link, never the checkout's.
 */
export function linkComponentDependencies(dir: string): void {
  const modules = join(dir, "node_modules");
  mkdirSync(modules);
  symlinkSync(expectedHarperRoot(), join(modules, "harper"), "dir");
  const deps = Object.keys(JSON.parse(readFileSync(resolve("package.json"), "utf8")).dependencies ?? {});
  for (const name of deps) {
    if (name === "harper" || name.startsWith("@types/")) continue;
    const target = join(modules, name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(realpathSync(resolve("node_modules", name)), target, "dir");
  }
}
