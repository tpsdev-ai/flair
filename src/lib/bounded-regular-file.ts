// A bounded read of a small regular file through an already-open fd.
//
// Callers open the file themselves (with O_NOFOLLOW and O_NONBLOCK), so a
// symlink is refused at the open and opening a FIFO does not wait for a
// writer. This
// helper then refuses anything that is not a regular file, and any file whose
// size, or whose bytes seen while reading, exceed `maxBytes`.
import { fstatSync, readSync } from "node:fs";

/** Low-level seams for the bounded read; tests drive real reads through these. */
export interface BoundedReadIo {
  fstat: (fd: number) => { isFile(): boolean; size: number };
  /** Read up to `length` bytes into `buffer` at `offset`; 0 means end of file. */
  readInto: (fd: number, buffer: Uint8Array, offset: number, length: number) => number;
}

export const defaultBoundedReadIo: BoundedReadIo = {
  fstat: (fd) => fstatSync(fd),
  readInto: (fd, buffer, offset, length) => readSync(fd, buffer, offset, length, null),
};

/**
 * Read the regular file open on `fd` as UTF-8, up to `maxBytes`. Reads until
 * end of file or until a `maxBytes + 1` buffer fills. Throws when the fd is not
 * a regular file, when its size exceeds `maxBytes`, or when the read returns
 * more than `maxBytes` bytes, such as bytes added after the size check; bytes
 * appended after the read has finished are not seen. The caller closes the fd.
 */
export function readBoundedRegularFile(
  fd: number,
  maxBytes: number,
  io: BoundedReadIo = defaultBoundedReadIo,
): string {
  const stat = io.fstat(fd);
  if (!stat.isFile()) throw new Error("not a regular file");
  if (stat.size > maxBytes) throw new Error(`larger than ${maxBytes} bytes`);
  // One byte of headroom: filling it means the file holds more than maxBytes.
  const buffer = new Uint8Array(maxBytes + 1);
  let filled = 0;
  while (filled < buffer.length) {
    const n = io.readInto(fd, buffer, filled, buffer.length - filled);
    if (n === 0) break;
    filled += n;
  }
  if (filled > maxBytes) throw new Error(`larger than ${maxBytes} bytes`);
  return new TextDecoder().decode(buffer.subarray(0, filled));
}
