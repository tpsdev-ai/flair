/**
 * The answers Harper gives when a resource's allow* method refuses a request,
 * and where Harper produces them: 403 for a request that carries a user, 401
 * "Must login" for one that does not. Several current-policy cases pin these
 * answers where Harper refuses before any resource handler runs.
 *
 * Cited source, harper 5.3.6 (package `harper`, the version installed here;
 * test/unit/harper-access-refusal.test.ts fails when the installed version
 * changes or a cited range no longer contains its pinned text):
 *   - dist/resources/Resource.js:835-874: with a permission check requested
 *     and `loadAsInstance !== false` (the hooks at 835-836), allowRead /
 *     allowCreate / allowUpdate / allowDelete is called, and a false, throwing
 *     or rejecting result throws AccessViolation(context.user) before
 *     runAction calls the resource method.
 *   - dist/utility/errors/hdbError.js:310-323: AccessViolation with a user is
 *     "Unauthorized access to resource" with statusCode 403; without a user,
 *     "Must login" with statusCode 401.
 *   - dist/server/REST.js:465-500: a thrown Response short-circuits as the
 *     response itself; another thrown AccessViolation becomes the response
 *     status from its statusCode and the RFC 9457 body {type, code, title,
 *     status, detail, instance}, taking code from `error.code` when present and
 *     the error class name otherwise, with the request URL as instance; an
 *     undefined detail is omitted.
 *   - dist/security/auth.js:86-88 and 366-372: Harper gives an HTTP-port
 *     request without credentials its super user only when
 *     authentication.authorizeLocal is on (or AUTHENTICATION_AUTHORIZELOCAL /
 *     DEV_MODE is set). The checks run the
 *     block `flair init` writes, authorizeLocal false, and remove those
 *     variables (test/helpers/production-auth.ts), so an anonymous request
 *     carries no user and its refusal answers 401.
 */
export const HARPER_ACCESS_REFUSAL_SOURCE = {
  package: "harper",
  version: "5.3.6",
  ranges: [
    { file: "dist/resources/Resource.js", from: 835, to: 874, contains: ["if (checkPermission) {", "throw new hdbError_ts_1.AccessViolation(context.user);", "return runAction(data);"] },
    { file: "dist/utility/errors/hdbError.js", from: 310, to: 323, contains: ["class AccessViolation extends Violation {", "super('Unauthorized access to resource');", "this.statusCode = 403;", "super('Must login');", "this.statusCode = 401;"] },
    { file: "dist/server/REST.js", from: 465, to: 500, contains: ["let statusCode = error.statusCode ?? error.status ?? request.response.status;", "type: `error:${code}`,", "instance: request.url,"] },
    { file: "dist/security/auth.js", from: 86, to: 88, contains: ["let AUTHORIZE_LOCAL = envFlag(process.env.AUTHENTICATION_AUTHORIZELOCAL) ??", "env.get(hdbTerms_ts_1.CONFIG_PARAMS.AUTHENTICATION_AUTHORIZELOCAL) ??", "envFlag(process.env.DEV_MODE);"] },
    { file: "dist/security/auth.js", from: 366, to: 372, contains: ["(AUTHORIZE_LOCAL && (request.ip?.includes('127.0.0.') || request.ip == '::1'))", "request.user = bypassUser ?? (await (0, user_ts_1.getSuperUser)());"] },
  ],
} as const;

/** Harper's exact body when an allow* method refuses a request that carries a user. */
export const harperAccessRefusal = (path: string): string =>
  JSON.stringify({ type: "error:AccessViolation", code: "AccessViolation", title: "Unauthorized access to resource", status: 403, instance: path });

/** The same answer as "<status> <body>", with "<path>" standing for the request path. */
export const HARPER_ACCESS_REFUSAL_ANSWER = `403 ${harperAccessRefusal("<path>")}`;

/** Harper's exact body when an allow* method refuses a request that carries no user. */
export const harperLoginRefusal = (path: string): string =>
  JSON.stringify({ type: "error:AccessViolation", code: "AccessViolation", title: "Must login", status: 401, instance: path });

/**
 * The same refusal on the stream routes.
 *
 * MQTT PUBLISH, harper 5.3.6:
 *   - dist/server/DurableSubscriptionsSession.js:536-560: a session's PUBLISH
 *     requests a permission check (`context.authorize = true`) and calls the
 *     topic's resource: `put` for a retained PUBLISH with a payload, `delete`
 *     for a retained PUBLISH without one, `publish` for any other.
 *   - dist/resources/Resource.js:179 and 268-276: `put` is an update action and
 *     `publish` a create action, so the check above calls allowCreate for a new
 *     row (dist/resources/Resource.js:835-874) and a false result throws
 *     AccessViolation before the resource method runs.
 *   - dist/server/mqtt.js:173, 195 and 711-750: an `AccessViolation` whose
 *     `statusCode` is 401 or 403 answers the MQTT 5 QoS 1 PUBLISH with PUBACK
 *     reason code `0x87` (Not authorized). The test client leaves problem
 *     information enabled and sets no Maximum Packet Size, so the PUBACK
 *     includes the AccessViolation message bounded by `boundedReasonString`.
 *
 * Server-sent events, harper 5.3.6:
 *   - dist/server/REST.js:189-190: when the parsed Accept value equals
 *     `text/event-stream`, Harper dispatches the request as CONNECT, a read
 *     action, so allowRead decides it.
 *   - dist/server/serverHelpers/contentTypes.js:197-200, 202 and 234-237: the
 *     error body of such a request is written as one SSE `data:` line holding
 *     the RFC 9457 JSON (dist/server/REST.js:465-500), then a blank line.
 */
export const HARPER_STREAM_REFUSAL_SOURCE = {
  package: "harper",
  version: "5.3.6",
  ranges: [
    { file: "dist/server/DurableSubscriptionsSession.js", from: 536, to: 560, contains: ["async function publishMessage(message, data, context) {", "context.authorize = true;", ": resource.put(target, message.data, context)", ": resource.publish(target, message.data, context);"] },
    { file: "dist/resources/Resource.js", from: 179, to: 179, contains: ["type: 'update', method: 'put'"] },
    { file: "dist/resources/Resource.js", from: 268, to: 276, contains: ["static publish = transactional(", "type: 'create', method: 'publish'"] },
    { file: "dist/resources/Resource.js", from: 835, to: 874, contains: ["? resource.allowCreate(context.user, data, context)", "throw new hdbError_ts_1.AccessViolation(context.user);"] },
    { file: "dist/server/mqtt.js", from: 173, to: 173, contains: ["const isNotAuthorized = (error) => error?.statusCode === 401 || error?.statusCode === 403;"] },
    { file: "dist/server/mqtt.js", from: 195, to: 195, contains: ["const hasClientSafeMessage = (error) => isNotAuthorized(error)"] },
    { file: "dist/server/mqtt.js", from: 711, to: 750, contains: ["case 'publish':", "published = await session.publish(", ": isNotAuthorized(error)", "? 0x87 // not authorized", "const reasonString = describable ? boundedReasonString(error.message) : undefined;", "publishPacket.properties = { reasonString };"] },
    { file: "dist/server/REST.js", from: 189, to: 190, contains: ["const isSse = headersObject.accept === 'text/event-stream';", "const method = isSse ? 'CONNECT' : request.method;"] },
    { file: "dist/server/serverHelpers/contentTypes.js", from: 197, to: 200, contains: ["function serializeSSEData(data) {", "return 'data: ' + JSONStringify(data) + '\\n';"] },
    { file: "dist/server/serverHelpers/contentTypes.js", from: 202, to: 202, contains: ["mediaTypes.set('text/event-stream', {"] },
    { file: "dist/server/serverHelpers/contentTypes.js", from: 234, to: 237, contains: ["return serializeSSEData(message) + '\\n';"] },
  ],
} as const;

/** Harper's answer to an operator's QoS 1 PUBLISH that a table's allowCreate refuses: the PUBACK reason code and reason string. */
export const HARPER_PUBLISH_REFUSAL_ANSWER = 'PUBACK 0x87 "Unauthorized access to resource"';

/** Harper's exact body when allowRead refuses an anonymous request for server-sent events. */
export const harperSseLoginRefusal = (path: string): string => `data: ${harperLoginRefusal(path)}\n\n`;
