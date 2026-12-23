#!/usr/bin/env node
/**
 * Run INSIDE a CI test container, after the wait for its first embedding (flair#3541):
 *
 *   docker exec <container> node /flair/scripts/ci/container-model-check.mjs \
 *     "$(docker inspect -f '{{.State.StartedAt}}' <container>)"
 *
 * It passes when the container has the embedding model that its job fetched and
 * downloaded none itself: FLAIR_MODELS_DIR holds a model, every model file directly in
 * it has its pinned sha256, and none there or directly in <ROOTPATH>/models is newer
 * than the container (by one clock, the host's). A newer one is the container's own
 * download, and then the lane depends on how fast Hugging Face answers. The hash alone
 * cannot tell: a download brings the same bytes. It does not show that the model was
 * loaded.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** The paths of the fetched models; throws the reason when the check fails. */
export function fetchedModels({ env, startedAt, checksums }) {
  const started = Date.parse(startedAt);
  if (Number.isNaN(started)) throw new Error(`not a container start time: ${JSON.stringify(startedAt)}`);
  for (const name of ["FLAIR_MODELS_DIR", "ROOTPATH"]) if (!env[name]) throw new Error(`${name} is not set in the container`);
  const modelsIn = (dir) => {
    try {
      return readdirSync(dir).filter((name) => name.includes(".gguf")).map((name) => join(dir, name));
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  };
  const configured = modelsIn(env.FLAIR_MODELS_DIR);
  const own = [...configured, ...modelsIn(join(env.ROOTPATH, "models"))].find((path) => statSync(path).mtimeMs >= started);
  if (own) throw new Error(`the container downloaded a model itself: ${own} is newer than the container`);
  const pins = new Map(checksums.split("\n").map((line) => line.split(" ")).map(([name, sha256]) => [join(env.FLAIR_MODELS_DIR, name), sha256]));
  if (configured.length === 0) throw new Error(`no pinned model in ${env.FLAIR_MODELS_DIR}`);
  // The embedding package can prefer another file name to the pinned one, so every model there needs a pin.
  const unpinned = configured.find((path) => !pins.has(path));
  if (unpinned) throw new Error(`${unpinned} has no pinned sha256`);
  for (const path of configured) {
    const sha256 = pins.get(path);
    const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (actual !== sha256) throw new Error(`${path} has sha256 ${actual}, pinned is ${sha256}`);
  }
  return configured;
}

// The real path: called through a link, a plain comparison would run nothing and exit 0.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const checksums = readFileSync(new URL("./model-checksums.txt", import.meta.url), "utf8");
    const paths = fetchedModels({ env: process.env, startedAt: process.argv[2], checksums });
    console.log(`PASS: the container has the fetched model and downloaded none itself: ${paths.join(", ")}`);
  } catch (error) {
    console.error(`FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
