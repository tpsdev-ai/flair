/** Reading one row by its id over REST (flair#3568). */
import { ApiHttpError, apiErrorRawBody } from "./auth-resolve.js";

/**
 * For `Agent` and `Soul`, Flair answers `GET /<Table>/<id>` with 404 and the
 * JSON body `null` when the table holds no row for the id it reads from the
 * path. A 404 with another body, such as the one for a wrong URL or the
 * `{"error":"not found"}` a table with owner-scoped reads gives a
 * non-administrator, is not taken as one. An id whose text after its first dot
 * is a content type (`json`) or a column name is read without that ending
 * (flair#3562).
 */
export function isMissingRowAnswer(err: unknown): boolean {
  return err instanceof ApiHttpError && err.status === 404 && apiErrorRawBody(err)?.trim() === "null";
}

/**
 * The row `read` resolves to. null when isMissingRowAnswer matches, and when a
 * successful answer carries no `id`, such as an empty answer or the table's list,
 * which an empty id reads. Every other failure is thrown.
 */
export async function rowOrNull(read: Promise<any>): Promise<any> {
  try {
    const row = await read;
    return row?.id ? row : null;
  } catch (err) {
    if (isMissingRowAnswer(err)) return null;
    throw err;
  }
}
