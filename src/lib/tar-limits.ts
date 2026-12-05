/**
 * Explicit limits for reading tar archives that flair did not create.
 *
 * tar 8 bounds a compressed archive's expansion by default (1000:1). Flair
 * accepts archives handed over by an operator (`snapshot restore`,
 * `session snapshot restore`, `rem restore`) and reads the @tpsdev-ai/flair
 * tarball fetched during a plain-tree upgrade, so the limit is set here
 * rather than left to tar's default. A legitimate flair snapshot is a
 * directory tree of JSON and database files and compresses well below this
 * ratio; a decompression bomb is orders of magnitude above it.
 */
export const MAX_DECOMPRESSION_RATIO = 100;
