/**
 * object-body-guard.ts — the shared write-body shape check.
 *
 * `content` must be a non-null, non-array object. Arrays of records are admitted
 * when `allowArrayObjects` is enabled. Anything else reaching this guard is
 * refused with `body_must_be_object` (400). `refuseNonPlainBody` decides on the
 * body as Harper parsed it, for the owner-scoped tables, and on the record given
 * to `post()`, `put()` or `patch()` of `Agent`, over HTTP or in process: there
 * each record must be a plain object.
 */

export const BODY_MUST_BE_OBJECT_ERROR = "body_must_be_object";

/** True for a write body that is one record: a non-null object that is not an array. */
function isObjectRecord(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 400 for a write body that is neither a JSON object nor an allowed array of
 * them. Echoes nothing. The message follows `allowArrayObjects`: an
 * array-admitting caller is told arrays are allowed, a caller that refuses
 * them is not.
 */
export function bodyMustBeObject(allowArrayObjects = false): Response {
  return new Response(
    JSON.stringify({
      error: BODY_MUST_BE_OBJECT_ERROR,
      message: allowArrayObjects
        ? "the write body must be a JSON object, or an array of them for a collection write"
        : "the write body must be a JSON object",
    }),
    { status: 400, headers: { "Content-Type": "application/json" } },
  );
}

/**
 * True for an object with no prototype or with a root one (`Object.prototype` of any realm), and for an object that
 * inherits from a plain one. False for a list, a `Map`, a `Date`, bytes, an instance of any other class, which the own
 * `constructor` of its prototype shows, and for an object that inherits from one of those.
 */
function isPlainObject(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === null || Object.getPrototypeOf(prototype) === null) return true;
  return !Object.hasOwn(prototype, "constructor") && isPlainObject(prototype);
}

/**
 * 400 when `body` is neither a plain object nor a list of them, else null. `namesList` puts the list into the
 * message, for a PUT.
 */
export function refuseNonPlainBody(body: unknown, namesList = false): Response | null {
  return (Array.isArray(body) ? body : [body]).every(isPlainObject) ? null : bodyMustBeObject(namesList);
}

/** Whether `value` is an object, also in a list, or a list in a list. */
export function holdsObject(value: unknown): boolean {
  return [value].flat().some((item) => item !== null && typeof item === "object");
}

/** 400 when a field of `content` holds an object, also in a list, or a list in a list; else null. Echoes the field's name only. */
export function refuseObjectFields(content: Record<string, unknown>): Response | null {
  const field = Object.keys(content).find((name) => holdsObject(content[name]));
  return field === undefined ? null : Response.json({ error: "memory_field_type", message: `${field} does not take an object or a list in a list` }, { status: 400 });
}

/**
 * Refuse a write body that is neither an object nor an allowed array of records.
 *
 * @param content the parsed request body
 * @param opts    `allowArrayObjects: true` admits arrays of records and says so in the message
 * @returns the 400 `Response` to send, or null to proceed
 */
export function guardObjectBody(content: unknown, opts: { allowArrayObjects?: boolean } = {}): Response | null {
  if (isObjectRecord(content)) return null;
  if (opts.allowArrayObjects && Array.isArray(content) && content.every(isObjectRecord)) return null;
  return bodyMustBeObject(opts.allowArrayObjects === true);
}
