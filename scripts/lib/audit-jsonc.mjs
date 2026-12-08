/**
 * A dependency-free reader for JSON and for bun.lock's JSON-with-comments
 * dialect, used by scripts/audit-gate.mjs.
 *
 * It tokenizes, so a `//` or `,}` inside a string is string content. Object
 * keys are compared after decoding, so `"a"` and `"a"` are the same key,
 * and a repeated key is refused rather than resolved to its last value.
 *
 * `jsonc: false` reads the JSON grammar. `jsonc: true` also accepts `//` and
 * block comments and a trailing comma before `}` or `]`.
 */

/** Deepest value depth the reader accepts, counting the top-level value as depth 0: a value at a depth above MAX_DEPTH is refused, so a container at depth MAX_DEPTH may still be empty. */
const MAX_DEPTH = 256;

export class JsonTextError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const HEX4 = /^[0-9a-fA-F]{4}$/;
const ESCAPES = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** Parses `text`; throws a JsonTextError with code "SYNTAX" or "DUPLICATE_KEY". */
export function parseJsonText(text, { jsonc = false } = {}) {
  if (typeof text !== "string") throw new JsonTextError("input is not text", "SYNTAX");
  const n = text.length;
  let i = 0;

  const position = (at) => {
    let line = 1;
    let column = 1;
    for (let k = 0; k < at && k < n; k++) {
      if (text.charCodeAt(k) === 0x0a) {
        line++;
        column = 1;
      } else {
        column++;
      }
    }
    return `line ${line}, column ${column}`;
  };
  const fail = (message, at = i) => {
    throw new JsonTextError(`${message} at ${position(at)}`, "SYNTAX");
  };

  const skip = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        i++;
      } else if (jsonc && c === 0x2f && text.charCodeAt(i + 1) === 0x2f) {
        const end = text.indexOf("\n", i + 2);
        i = end === -1 ? n : end + 1;
      } else if (jsonc && c === 0x2f && text.charCodeAt(i + 1) === 0x2a) {
        const end = text.indexOf("*/", i + 2);
        if (end === -1) fail("unterminated block comment");
        i = end + 2;
      } else {
        return;
      }
    }
  };

  const parseString = () => {
    const start = i;
    i++;
    let out = "";
    let chunk = i;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        out += text.slice(chunk, i);
        i++;
        return out;
      }
      if (c === 0x5c) {
        out += text.slice(chunk, i);
        const e = text[i + 1];
        if (e === "u") {
          const hex = text.slice(i + 2, i + 6);
          if (!HEX4.test(hex)) fail("invalid \\u escape");
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 6;
        } else if (e !== undefined && Object.hasOwn(ESCAPES, e)) {
          out += ESCAPES[e];
          i += 2;
        } else {
          fail("invalid escape");
        }
        chunk = i;
        continue;
      }
      if (c < 0x20) fail("unescaped control character in a string");
      i++;
    }
    return fail("unterminated string", start);
  };

  const parseValue = (depth) => {
    if (depth > MAX_DEPTH) fail(`nesting deeper than ${MAX_DEPTH}`);
    const c = text[i];
    if (c === "{") return parseObject(depth);
    if (c === "[") return parseArray(depth);
    if (c === '"') return parseString();
    for (const [word, value] of [["true", true], ["false", false], ["null", null]]) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return value;
      }
    }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (m) {
      i += m[0].length;
      return Number(m[0]);
    }
    return fail(i >= n ? "unexpected end of input" : `unexpected character ${JSON.stringify(c)}`);
  };

  const parseObject = (depth) => {
    i++;
    const out = {};
    const seen = new Set();
    skip();
    if (text[i] === "}") {
      i++;
      return out;
    }
    while (i < n) {
      if (text[i] !== '"') fail("expected a string key");
      const keyAt = i;
      const key = parseString();
      if (seen.has(key)) {
        throw new JsonTextError(`duplicate key ${JSON.stringify(key)} at ${position(keyAt)}`, "DUPLICATE_KEY");
      }
      seen.add(key);
      skip();
      if (text[i] !== ":") fail("expected ':'");
      i++;
      skip();
      // defineProperty, so a "__proto__" key is an own property as JSON.parse makes it.
      Object.defineProperty(out, key, { value: parseValue(depth + 1), enumerable: true, writable: true, configurable: true });
      skip();
      if (text[i] === "}") {
        i++;
        return out;
      }
      if (text[i] !== ",") fail("expected ',' or '}'");
      i++;
      skip();
      if (jsonc && text[i] === "}") {
        i++;
        return out;
      }
    }
    return fail("unterminated object");
  };

  const parseArray = (depth) => {
    i++;
    const out = [];
    skip();
    if (text[i] === "]") {
      i++;
      return out;
    }
    while (i < n) {
      out.push(parseValue(depth + 1));
      skip();
      if (text[i] === "]") {
        i++;
        return out;
      }
      if (text[i] !== ",") fail("expected ',' or ']'");
      i++;
      skip();
      if (jsonc && text[i] === "]") {
        i++;
        return out;
      }
    }
    return fail("unterminated array");
  };

  skip();
  const value = parseValue(0);
  skip();
  if (i !== n) fail("unexpected content after the value");
  return value;
}
