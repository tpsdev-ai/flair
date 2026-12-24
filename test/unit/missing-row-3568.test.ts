// flair#3568 — which HTTP answers mean "no row for this id".
import { expect, test } from "bun:test";
import { ApiHttpError } from "../../src/lib/auth-resolve";
import { rowOrNull } from "../../src/lib/missing-row";

test("404 with the JSON body null and an answer without an id are no row; every other failure is thrown", async () => {
  expect(await rowOrNull(Promise.reject(ApiHttpError.fromResponse(404, "null")))).toBeNull();
  expect(await rowOrNull(Promise.reject(ApiHttpError.fromResponse(404, "null\n")))).toBeNull();
  expect(await rowOrNull(Promise.resolve({ id: "a" }))).toEqual({ id: "a" });
  for (const noRow of [null, undefined, "", {}, { ok: true }, [], [{ id: "a" }]]) expect(await rowOrNull(Promise.resolve(noRow))).toBeNull();
  for (const failure of [
    ApiHttpError.fromResponse(404, "Not found\n"),
    ApiHttpError.fromResponse(404, ""),
    ApiHttpError.fromResponse(404, '{"error":"agent_not_found"}'),
    ApiHttpError.fromResponse(500, "null"),
    new Error("HTTP 404: null"),
  ]) {
    await expect(rowOrNull(Promise.reject(failure))).rejects.toBe(failure);
  }
});
