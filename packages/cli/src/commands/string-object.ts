/**
 * Parse a bounded JSON object whose values are strings or one nested object of
 * strings. Unlike JSON.parse on the entire object, this rejects duplicate
 * decoded property names before they can overwrite a target or manifest.
 */
export function parseStringObject(raw: string, maxBytes: number): Record<string, unknown> {
  if (!raw || raw.length > maxBytes || Buffer.byteLength(raw) > maxBytes) throw Error("invalid object");
  let at = 0;
  const whitespace = () => { while (at < raw.length && /[\t\r\n ]/.test(raw[at]!)) at++; };
  function str(): string {
    whitespace();
    const start = at;
    if (raw[at++] !== '"') throw Error("invalid object");
    while (at < raw.length) {
      const c = raw[at++];
      if (c === "\\") { at++; continue; }
      if (c === '"') {
        const value: unknown = JSON.parse(raw.slice(start, at));
        if (typeof value !== "string") throw Error("invalid object");
        return value;
      }
    }
    throw Error("invalid object");
  }
  function obj(depth: number): Record<string, unknown> {
    whitespace();
    if (depth > 1 || raw[at++] !== "{") throw Error("invalid object");
    const result: Record<string, unknown> = Object.create(null);
    whitespace();
    if (raw[at] === "}") { at++; return result; }
    while (at < raw.length) {
      const key = str();
      if (Object.hasOwn(result, key) || ["__proto__", "constructor", "prototype"].includes(key)) throw Error("invalid object");
      whitespace();
      if (raw[at++] !== ":") throw Error("invalid object");
      whitespace();
      result[key] = raw[at] === "{" ? obj(depth + 1) : str();
      whitespace();
      if (raw[at++] === "}") return result;
      if (raw[at - 1] !== ",") throw Error("invalid object");
    }
    throw Error("invalid object");
  }
  const result = obj(0);
  whitespace();
  if (at !== raw.length) throw Error("invalid object");
  return result;
}
