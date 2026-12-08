/**
 * Queries on a Credential collection read (`GET /Credential/` with a query).
 *
 * A collection read filters, sorts and selects only the attributes in
 * CREDENTIAL_QUERY_ATTRIBUTES. credentialCollectionQueryAllowed() walks the
 * parsed request target in the forms Harper 5.3.6 produces and reads
 * (dist/resources/search.js parseQuery and RequestTarget.js; the condition,
 * sort and select forms Table.search reads) and returns false for any other
 * attribute, for any shape it does not recognise, and for a query Harper could
 * not parse (`parseError`). Credential.get() checks it before search() runs.
 * The by-id read is not affected.
 */

/**
 * The attributes a Credential collection query may name: the attributes of
 * `type Credential` in schemas/agent.graphql that the by-id read returns
 * (Credential.get() returns a row without `tokenHash`).
 *
 * A frozen array rather than a Set: Harper registers any export of a resource
 * module that has a get, put, post or delete method as a resource.
 */
export const CREDENTIAL_QUERY_ATTRIBUTES: readonly string[] = Object.freeze([
  "id", "principalId", "kind", "label", "status", "tokenPrefix",
  "webauthnCredentialId", "webauthnPublicKey", "webauthnAaguid", "webauthnTransports", "webauthnCounter",
  "idpProvider", "idpSubject", "idpEmail",
  "createdAt", "lastUsedAt", "updatedAt",
]);

const listed = new Set(CREDENTIAL_QUERY_ATTRIBUTES);

/** Nesting deeper than this is refused. */
const MAX_DEPTH = 16;

const OPERATORS = new Set([undefined, "and", "or"]);
const CONDITION_KEYS = new Set(["attribute", "comparator", "value", "negated", "chainedConditions", "operator"]);
const GROUP_KEYS = new Set(["conditions", "operator"]);
const SORT_KEYS = new Set(["attribute", "descending", "next"]);
const SUBSELECT_KEYS = new Set(["name", "select"]);
const LIST_KEYS = new Set(["asArray", "name"]);

/** Whether every own enumerable key of `value` is in `keys` (array indices count when `indices`). */
function knownKeys(value: object, keys: ReadonlySet<string>, indices = false): boolean {
  return Object.keys(value).every((key) => keys.has(key) || (indices && /^(0|[1-9]\d*)$/.test(key)));
}

/** A listed attribute, or a nested path (`a.b` in a query string) that starts at one. */
function isListedAttribute(attribute: unknown): boolean {
  if (typeof attribute === "string") return listed.has(attribute);
  return Array.isArray(attribute) && attribute.length > 0
    && attribute.every((part) => typeof part === "string") && listed.has(attribute[0]);
}

/** A condition list as Harper reads one: an array, another iterable, or one condition object. */
function asList(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    return typeof (value as any)[Symbol.iterator] === "function" ? Array.from(value as Iterable<unknown>) : [value];
  }
  return null;
}

function conditionsAllowed(conditions: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  const list = asList(conditions);
  return list !== null && list.every((condition) => conditionAllowed(condition, depth));
}

function conditionAllowed(condition: unknown, depth: number): boolean {
  // [name, value]: a query-string pair, read as an equality condition
  if (Array.isArray(condition)) return condition.length === 2 && typeof condition[0] === "string" && listed.has(condition[0]);
  if (!condition || typeof condition !== "object") return false;
  const c = condition as Record<string, any>;
  if (!OPERATORS.has(c.operator)) return false;
  // a group: `(a=x|b=y)`
  if ("conditions" in c) return knownKeys(c, GROUP_KEYS) && conditionsAllowed(c.conditions, depth + 1);
  if (!knownKeys(c, CONDITION_KEYS) || !isListedAttribute(c.attribute)) return false;
  if (c.chainedConditions === undefined) return true;
  // `a=gt=x&=lt=y`: conditions chained on the same attribute, with an empty attribute of their own
  return Array.isArray(c.chainedConditions) && c.chainedConditions.every((chained: any) =>
    !!chained && typeof chained === "object" && !Array.isArray(chained)
    && knownKeys(chained, CONDITION_KEYS) && chained.chainedConditions === undefined && OPERATORS.has(chained.operator)
    && (chained.attribute == null || chained.attribute === "" || isListedAttribute(chained.attribute)));
}

function sortAllowed(sort: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  if (typeof sort === "string") return listed.has(sort.replace(/^[+-]/, ""));
  if (Array.isArray(sort)) return sort.length > 0 && sort.every((entry) => sortAllowed(entry, depth + 1));
  if (!sort || typeof sort !== "object") return false;
  const s = sort as Record<string, unknown>;
  return knownKeys(s, SORT_KEYS) && isListedAttribute(s.attribute)
    && (s.descending === undefined || typeof s.descending === "boolean")
    && (s.next === undefined || sortAllowed(s.next, depth + 1));
}

function selectAllowed(select: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  if (typeof select === "string") return listed.has(select);
  if (Array.isArray(select)) {
    // a list (`select(a,b)`; `select([a,b])` sets asArray) or a named sub-list (`a{b}`)
    const s = select as any;
    return knownKeys(select, LIST_KEYS, true)
      && (s.asArray === undefined || s.asArray === true)
      && (s.name === undefined || listed.has(s.name))
      && select.every((member) => selectAllowed(member, depth + 1));
  }
  if (!select || typeof select !== "object") return false;
  const s = select as Record<string, unknown>;
  return knownKeys(s, SUBSELECT_KEYS) && typeof s.name === "string" && listed.has(s.name)
    && (s.select === undefined || selectAllowed(s.select, depth + 1));
}

/**
 * Whether a collection read target names only listed attributes, in recognised
 * shapes, in its conditions, sort, select and property.
 */
export function credentialCollectionQueryAllowed(target: any): boolean {
  if (!target || typeof target !== "object" || !OPERATORS.has(target.operator)) return false;
  if (target.parseError) return false;
  // Table.search reads `conditions`, or the query-string pairs when the query needed no parsing.
  const conditions = target.conditions
    ? target.conditions
    : typeof target[Symbol.iterator] === "function" ? Array.from(target as Iterable<unknown>) : [];
  if (!conditionsAllowed(conditions, 0)) return false;
  if (target.sort != null && !sortAllowed(target.sort, 0)) return false;
  if (target.select != null && !selectAllowed(target.select, 0)) return false;
  if (target.property != null && !(typeof target.property === "string" && listed.has(target.property))) return false;
  return true;
}

/** The 400 for a collection read whose query credentialCollectionQueryAllowed() refuses. */
export function credentialQueryRefusal(): Response {
  return new Response(JSON.stringify({
    error: "unsupported_query",
    message: `a Credential collection query filters, sorts and selects only these attributes: ${CREDENTIAL_QUERY_ATTRIBUTES.join(", ")}`,
  }), { status: 400, headers: { "content-type": "application/json" } });
}

/** A select member's attribute name. */
function memberName(member: unknown): unknown {
  return typeof member === "string" ? member : (member as any)?.name;
}

/**
 * One collection read row without its token hash: a record row loses its
 * `tokenHash` property, and a `select([...])` row (an array, in select order)
 * loses the value at a `tokenHash` position.
 */
export function withoutTokenHash(row: unknown, select: unknown): unknown {
  if (Array.isArray(row)) {
    return Array.isArray(select) ? row.filter((_, i) => memberName(select[i]) !== "tokenHash") : row;
  }
  if (row && typeof row === "object") {
    const { tokenHash, ...safe } = row as Record<string, unknown>;
    return safe;
  }
  return select === "tokenHash" ? null : row;
}

/**
 * Collection read rows, each without its token hash (withoutTokenHash).
 *
 * A counted page is an array carrying `recordCount` and other own metadata;
 * Harper's REST handler reads `recordCount` to emit Content-Range and
 * Preference-Applied. A sanitized array keeps the page's own enumerable
 * properties; any other result stays a stream.
 */
export function withoutTokenHashes(
  rows: AsyncIterable<unknown> | Iterable<unknown>,
  select: unknown,
): unknown[] | AsyncGenerator<unknown> {
  if (Array.isArray(rows)) {
    const safe = rows.map((row) => withoutTokenHash(row, select));
    for (const key of Object.keys(rows)) {
      if (!/^(0|[1-9]\d*)$/.test(key)) (safe as any)[key] = (rows as any)[key];
    }
    return safe;
  }
  return (async function* () {
    for await (const row of rows) yield withoutTokenHash(row, select);
  })();
}
