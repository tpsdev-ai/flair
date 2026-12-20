/**
 * The answers Harper gives when a resource's allow* method refuses a request,
 * and where Harper produces them: 403 for a request that carries a user, 401
 * "Must login" for one that does not. Several current-policy cases pin these
 * answers where Harper refuses before any resource handler runs.
 *
 * Cited source, harper 5.4.6 (package `harper`, the version installed here;
 * test/unit/harper-access-refusal.test.ts fails when the installed version
 * changes or a cited range no longer contains its pinned text):
 *   - dist/resources/Resource.js:778-816: with a permission check requested,
 *     allowRead / allowCreate / allowUpdate / allowDelete is called, and a
 *     false, throwing or rejecting result throws AccessViolation(context.user)
 *     before runAction calls the resource method.
 *   - dist/utility/errors/hdbError.js:319-329: AccessViolation with a user is
 *     "Unauthorized access to resource" with statusCode 403; without a user,
 *     "Must login" with statusCode 401.
 *   - dist/server/REST.js:620-666: a thrown error becomes the response status
 *     from its statusCode and the RFC 9457 body {type, code, title, status,
 *     detail, instance}, with code the error class name and instance the
 *     request URL; an undefined detail is omitted.
 *   - dist/security/auth.js:107-110 and 409-414: Harper gives an HTTP-port
 *     request without credentials its super user only when
 *     authentication.authorizeLocal is on (or AUTHENTICATION_AUTHORIZELOCAL /
 *     DEV_MODE is set). The checks run the
 *     block `flair init` writes, authorizeLocal false, and remove those
 *     variables (test/helpers/production-auth.ts), so an anonymous request
 *     carries no user and its refusal answers 401.
 */
export const HARPER_ACCESS_REFUSAL_SOURCE = {
  package: "harper",
  version: "5.4.6",
  ranges: [
    { file: "dist/resources/Resource.js", from: 778, to: 816, contains: ["if (checkPermission) {", "throw new hdbError_ts_1.AccessViolation(context.user);", "return runAction(data);"] },
    { file: "dist/utility/errors/hdbError.js", from: 319, to: 329, contains: ["class AccessViolation extends Violation {", "super('Unauthorized access to resource');", "this.statusCode = 403;", "super('Must login');", "this.statusCode = 401;"] },
    { file: "dist/server/REST.js", from: 620, to: 666, contains: ["let statusCode = error.statusCode ?? error.status ?? request.response.status;", "type: `error:${code}`,", "instance: request.url,"] },
    { file: "dist/security/auth.js", from: 107, to: 110, contains: ["envFlag(process.env.AUTHENTICATION_AUTHORIZELOCAL) ??", "env.get(hdbTerms_ts_1.CONFIG_PARAMS.AUTHENTICATION_AUTHORIZELOCAL) ??", "envFlag(process.env.DEV_MODE);"] },
    { file: "dist/security/auth.js", from: 409, to: 414, contains: ["(AUTHORIZE_LOCAL && authorizeAllAsLocal) ||", "(AUTHORIZE_LOCAL && (0, peerAddress_ts_1.isLocalPeerAddress)(request.ip)) ||", "request.user = (0, user_ts_1.localPrincipal)();"] },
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
 * MQTT PUBLISH, harper 5.4.6:
 *   - dist/server/DurableSubscriptionsSession.js:900-922: a session's PUBLISH
 *     requests a permission check (`context.authorize = true`) and calls the
 *     topic's resource: `put` for a retained PUBLISH with a payload, `delete`
 *     for a retained PUBLISH without one, `publish` for any other.
 *   - dist/resources/Resource.js:220 and 302-310: `put` is an update action and
 *     `publish` a create action, so the check above calls allowCreate for a new
 *     row (dist/resources/Resource.js:778-816) and a false result throws
 *     AccessViolation before the resource method runs.
 *   - dist/server/mqtt.js:211, 230 and 855-955: for an MQTT 5 client, an
 *     AccessViolation (status 401 or 403) answers the QoS 1 PUBLISH with PUBACK
 *     reason code 0x87 (Not authorized). The test client leaves problem
 *     information enabled and sets no Maximum Packet Size, so the PUBACK
 *     includes the AccessViolation message bounded by `boundedReasonString`.
 *
 * Server-sent events, harper 5.4.6:
 *   - dist/server/REST.js:298-299: when the parsed Accept value equals
 *     `text/event-stream`, Harper dispatches the request as CONNECT, a read
 *     action, so allowRead decides it.
 *   - dist/server/serverHelpers/contentTypes.js:289-291, 303 and 334: the
 *     error body of such a request is written as one SSE `data:` line holding
 *     the RFC 9457 JSON (dist/server/REST.js:620-666), then a blank line.
 */
export const HARPER_STREAM_REFUSAL_SOURCE = {
  package: "harper",
  version: "5.4.6",
  ranges: [
    { file: "dist/server/DurableSubscriptionsSession.js", from: 900, to: 922, contains: ["async function publishMessage(message, data, context) {", "context.authorize = true;", ": resource.put(target, message.data, context)", ": resource.publish(target, message.data, context);"] },
    { file: "dist/resources/Resource.js", from: 220, to: 220, contains: ["type: 'update', method: 'put'"] },
    { file: "dist/resources/Resource.js", from: 302, to: 310, contains: ["static publish = transactional(", "type: 'create', method: 'publish'"] },
    { file: "dist/resources/Resource.js", from: 778, to: 816, contains: ["? resource.allowCreate(context.user, data, context)", "throw new hdbError_ts_1.AccessViolation(context.user);"] },
    { file: "dist/server/mqtt.js", from: 211, to: 211, contains: ["const isNotAuthorized = (error) => error?.statusCode === 401 || error?.statusCode === 403;"] },
    { file: "dist/server/mqtt.js", from: 230, to: 230, contains: ["const hasClientSafeMessage = (error) => isNotAuthorized(error)"] },
    { file: "dist/server/mqtt.js", from: 855, to: 955, contains: ["case 'publish':", "published = await session.publish(", ": isNotAuthorized(error)", "? 0x87", "const reasonString = describable ? boundedReasonString(error.message) : undefined;", "acknowledgement.properties = { reasonString };"] },
    { file: "dist/server/REST.js", from: 298, to: 299, contains: ["const isSse = headersObject.accept === 'text/event-stream';", "const method = isSse ? 'CONNECT' : request.method;"] },
    { file: "dist/server/serverHelpers/contentTypes.js", from: 289, to: 291, contains: ["function serializeSSEData(data) {", "return 'data: ' + JSONStringify(data) + '\\n';"] },
    { file: "dist/server/serverHelpers/contentTypes.js", from: 303, to: 303, contains: ["mediaTypes.set('text/event-stream', {"] },
    { file: "dist/server/serverHelpers/contentTypes.js", from: 334, to: 334, contains: ["return serializeSSEData(message) + '\\n';"] },
  ],
} as const;

/** Harper's answer to an operator's QoS 1 PUBLISH that a table's allowCreate refuses: the PUBACK reason code and reason string. */
export const HARPER_PUBLISH_REFUSAL_ANSWER = 'PUBACK 0x87 "Unauthorized access to resource"';

/** Harper's exact body when allowRead refuses an anonymous request for server-sent events. */
export const harperSseLoginRefusal = (path: string): string => `data: ${harperLoginRefusal(path)}\n\n`;
