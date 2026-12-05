/**
 * Limits for reading and writing the tar archives flair hands between
 * processes and operators.
 *
 * READS. Some archives flair reads come from outside flair (`snapshot restore`,
 * `session snapshot restore`, and the @tpsdev-ai/flair tarball fetched during a
 * plain-tree upgrade), so decompression is capped at
 * MAX_DECOMPRESSION_RATIO. This is a POLICY limit, not a claim about how a
 * legitimate snapshot compresses: measured 2026-12-05, a fresh instance
 * snapshot is 1.09:1 (89.9 MB from 82.6 MB), the same instance after 51
 * embedding-bearing memories 1.10:1, its data tree without the 84 MB
 * embedding model 8.5:1, a session snapshot 5.0:1 and a REM snapshot 2.4:1.
 * Every read of a tar archive in src/ goes through readTar(), which applies
 * the cap; no other module imports tar's reader entry points.
 *
 * WRITES. createTar() always passes `strict: true`: under tar 8 a listed
 * input that is missing when the archive is packed is a warning by default,
 * which would leave an archive silently short a file. Every tar create call
 * in src/ goes through it.
 */
import { create as tarCreate, extract as tarExtract, list as tarList } from "tar";
import type { CreateOptions, ExtractOptions, ListOptions } from "tar";

export const MAX_DECOMPRESSION_RATIO = 100;

export type TarReadOptions = ({ mode: "list" } & ListOptions) | ({ mode: "extract" } & ExtractOptions);

/**
 * The one tar read in src/. Applies MAX_DECOMPRESSION_RATIO to both the
 * listing and the extraction pass; callers choose which one with `mode`, and
 * every other option except maxDecompressionRatio passes through unchanged.
 */
export async function readTar(options: TarReadOptions): Promise<void> {
  if (options.mode === "list") {
    const { mode: _mode, ...rest } = options;
    await tarList({ ...rest, maxDecompressionRatio: MAX_DECOMPRESSION_RATIO });
    return;
  }
  const { mode: _mode, ...rest } = options;
  await tarExtract({ ...rest, maxDecompressionRatio: MAX_DECOMPRESSION_RATIO });
}

/** The one tar create in src/. Always sets strict, so a listed input that is
 * missing fails the archive instead of being skipped. */
export async function createTar(options: CreateOptions & { file: string }, fileList: string[]): Promise<void> {
  await tarCreate({ ...options, strict: true }, fileList);
}
