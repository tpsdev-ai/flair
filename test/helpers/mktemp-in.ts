import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The environment for a bash step whose `mktemp` calls give no template: their files and folders are made in `dir`,
 * which the caller removes. On macOS such a call ignores TMPDIR and takes the user's temporary folder, where the file
 * stays. This is a function that bash reads at its start and not a program on PATH, because macOS takes about 0.1 s
 * for the first start of each new program file.
 */
export function mktempIn(dir: string): { BASH_ENV: string } {
  const file = join(dir, "mktemp.sh");
  writeFileSync(file, `mktemp() { command mktemp "$@" ${JSON.stringify(join(dir, "tmp.XXXXXXXXXX"))}; }\n`);
  return { BASH_ENV: file };
}
