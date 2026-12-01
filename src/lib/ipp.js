// A small IPP (Internet Printing Protocol) client: just enough of RFC 8010 (the wire format) and
// RFC 8011 (the operations) to ASK a printer or a print system about itself. It can only build
// the read-only requests listed in OP below: there is no code here that could send a print job,
// cancel one, or change a setting.
import http from "node:http";
import https from "node:https";

/** The only operations this client can send. All of them only read. */
export const OP = {
  GET_JOBS: 0x000a,
  GET_PRINTER_ATTRIBUTES: 0x000b,
  CUPS_GET_DEFAULT: 0x4001,
  CUPS_GET_PRINTERS: 0x4002,
};

const T = {
  OPERATION: 0x01,
  END: 0x03,
  INTEGER: 0x21,
  BOOLEAN: 0x22,
  ENUM: 0x23,
  OCTET_STRING: 0x30,
  DATE_TIME: 0x31,
  RESOLUTION: 0x32,
  RANGE: 0x33,
  BEG_COLLECTION: 0x34,
  TEXT_LANG: 0x35,
  NAME_LANG: 0x36,
  END_COLLECTION: 0x37,
  KEYWORD: 0x44,
  URI: 0x45,
  CHARSET: 0x47,
  LANGUAGE: 0x48,
};

export class IppError extends Error {}

// ---------- encoding ---------------------------------------------------------------------------

function attribute(tag, name, values) {
  const parts = [];
  (Array.isArray(values) ? values : [values]).forEach((v, i) => {
    // Extra values of the same attribute are written with an empty name (RFC 8010, 3.1.3).
    const n = Buffer.from(i === 0 ? name : "", "utf8");
    const val = tag === T.INTEGER || tag === T.ENUM ? int32(v) : tag === T.BOOLEAN ? Buffer.from([v ? 1 : 0]) : Buffer.from(String(v), "utf8");
    if (n.length > 0xffff || val.length > 0xffff) throw new IppError("attribute too long");
    const head = Buffer.alloc(3);
    head[0] = tag;
    head.writeUInt16BE(n.length, 1);
    const len = Buffer.alloc(2);
    len.writeUInt16BE(val.length);
    parts.push(head, n, len, val);
  });
  return Buffer.concat(parts);
}

const int32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};

/**
 * Builds one read-only request.
 *   op          one of OP
 *   uri         the printer-uri (left out for the CUPS operations that have none)
 *   requested   attribute names to ask for
 *   extra       further operation attributes as [tag name, attribute name, value]
 */
export function encodeRequest({ op, uri = null, requested = [], extra = [], requestId = 1, version = [1, 1] }) {
  if (!Object.values(OP).includes(op)) throw new IppError("this client only sends read-only requests");
  const head = Buffer.alloc(8);
  head[0] = version[0];
  head[1] = version[1];
  head.writeUInt16BE(op, 2);
  head.writeUInt32BE(requestId, 4);
  const parts = [head, Buffer.from([T.OPERATION]), attribute(T.CHARSET, "attributes-charset", "utf-8"), attribute(T.LANGUAGE, "attributes-natural-language", "en")];
  if (uri) parts.push(attribute(T.URI, "printer-uri", uri));
  for (const [tag, name, value] of extra) parts.push(attribute(T[tag], name, value));
  if (requested.length) parts.push(attribute(T.KEYWORD, "requested-attributes", requested));
  parts.push(Buffer.from([T.END]));
  return Buffer.concat(parts);
}

// ---------- decoding ---------------------------------------------------------------------------

function dateTime(raw) {
  if (raw.length !== 11) return null;
  const sign = String.fromCharCode(raw[8]) === "-" ? -1 : 1;
  const offsetMin = sign * (raw[9] * 60 + raw[10]);
  const ms = Date.UTC(raw.readUInt16BE(0), raw[2] - 1, raw[3], raw[4], raw[5], raw[6]) - offsetMin * 60000;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function withLanguage(raw) {
  // language length, language, text length, text
  if (raw.length < 4) return null;
  const langLen = raw.readUInt16BE(0);
  if (2 + langLen + 2 > raw.length) return null;
  const textLen = raw.readUInt16BE(2 + langLen);
  const start = 2 + langLen + 2;
  if (start + textLen > raw.length) return null;
  return raw.toString("utf8", start, start + textLen);
}

function value(tag, raw) {
  if (tag === T.INTEGER || tag === T.ENUM) return raw.length === 4 ? raw.readInt32BE(0) : null;
  if (tag === T.BOOLEAN) return raw.length === 1 ? raw[0] !== 0 : null;
  if (tag === T.DATE_TIME) return dateTime(raw);
  if (tag === T.RANGE) return raw.length === 8 ? { lower: raw.readInt32BE(0), upper: raw.readInt32BE(4) } : null;
  if (tag === T.RESOLUTION) return raw.length === 9 ? { x: raw.readInt32BE(0), y: raw.readInt32BE(4), unit: raw[8] === 3 ? "dpi" : "dpcm" } : null;
  if (tag === T.TEXT_LANG || tag === T.NAME_LANG) return withLanguage(raw);
  if (tag === T.OCTET_STRING) return raw.toString("latin1");
  if (tag >= 0x40 && tag <= 0x4f) return raw.toString("utf8"); // text, name, keyword, uri, charset, language, mime type
  return null; // "unsupported", "unknown", "no-value", and anything newer than this reader
}

/**
 * Reads a reply into { version, status, requestId, complete, groups: [{ tag, attrs }] }, where
 * attrs maps each attribute name to the list of its values. Collections (nested attributes) are
 * stepped over. Every length is checked against the data that is really there, so a damaged or
 * hostile reply ends in an IppError, never in a crash or an endless loop.
 */
export function decodeResponse(buf, { maxAttributes = 20000 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 9) throw new IppError("reply too short");
  const out = { version: `${buf[0]}.${buf[1]}`, status: buf.readUInt16BE(2), requestId: buf.readUInt32BE(4), complete: false, groups: [] };
  let pos = 8;
  let group = null;
  let current = null;
  let depth = 0;
  let count = 0;
  while (pos < buf.length) {
    const tag = buf[pos];
    if (tag <= 0x0f) {
      // A delimiter: the start of a new group of attributes, or the end of them.
      pos += 1;
      if (tag === T.END) {
        out.complete = true;
        break;
      }
      group = { tag, attrs: Object.create(null) };
      out.groups.push(group);
      current = null;
      depth = 0;
      continue;
    }
    if (pos + 3 > buf.length) throw new IppError("reply cut off inside an attribute");
    const nameLen = buf.readUInt16BE(pos + 1);
    const nameEnd = pos + 3 + nameLen;
    if (nameEnd + 2 > buf.length) throw new IppError("attribute name runs past the end of the reply");
    const valueLen = buf.readUInt16BE(nameEnd);
    const valueEnd = nameEnd + 2 + valueLen;
    if (valueEnd > buf.length) throw new IppError("attribute value runs past the end of the reply");
    if (++count > maxAttributes) throw new IppError("too many attributes");
    if (!group) throw new IppError("attribute outside a group");
    const name = nameLen ? buf.toString("utf8", pos + 3, nameEnd) : null;
    const raw = buf.subarray(nameEnd + 2, valueEnd);
    pos = valueEnd; // always moves forward by at least 5 bytes
    if (tag === T.BEG_COLLECTION) {
      if (depth === 0 && name) current = null; // a new attribute whose values are not kept
      depth += 1;
      continue;
    }
    if (tag === T.END_COLLECTION) {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (depth > 0) continue; // inside a collection
    if (name) {
      current = [];
      group.attrs[name] = current;
    } else if (!current) {
      continue; // an extra value with no attribute before it
    }
    current.push(value(tag, raw));
  }
  return out;
}

/** Was the request carried out? (status codes below 0x0100 are the "successful" class) */
export const isOk = (res) => Boolean(res) && res.status < 0x0100;

/** First value of an attribute, or null. */
export const one = (attrs, name) => {
  const v = attrs?.[name];
  return v && v.length && v[0] !== undefined ? v[0] : null;
};

/** All values of an attribute as a list (empty when it is missing). */
export const many = (attrs, name) => (attrs?.[name] || []).filter((x) => x !== null && x !== undefined);

/** The attribute groups of one kind: 0x04 printers, 0x02 jobs. */
export const groupsOf = (res, tag) => (res?.groups || []).filter((g) => g.tag === tag).map((g) => g.attrs);

// ---------- sending ----------------------------------------------------------------------------

/** The HTTP Host header for an address: an IPv6 address goes in square brackets. */
export const hostHeader = (host, port) => {
  const h = String(host || "").includes(":") ? `[${host}]` : String(host || "");
  return port ? `${h}:${port}` : h;
};

/**
 * Sends one request and reads the reply. Never throws: resolves with
 * { ok, response, error, httpStatus }.
 *
 * target: { host, port, path, secure, hostHeader, socketPath }
 *   secure      use TLS (an ipps:// printer). The certificate is NOT checked: home printers
 *               sign their own certificates, so a check would fail on every one of them. Nothing
 *               secret is sent, only the question "what is your state?".
 *   socketPath  talk to the local print system through its local socket instead of the network
 */
export function ippSend(target, body, { timeoutMs = 4000, maxBytes = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const options = {
      method: "POST",
      path: target.path || "/",
      agent: false,
      timeout: timeoutMs,
      headers: {
        "content-type": "application/ipp",
        "content-length": body.length,
        host: target.hostHeader || hostHeader(target.host, target.port),
        "user-agent": "printer-doctor",
      },
    };
    if (target.socketPath) options.socketPath = target.socketPath;
    else {
      options.host = target.host;
      options.port = target.port || 631;
    }
    if (target.secure) options.rejectUnauthorized = false;
    let req;
    try {
      req = (target.secure ? https : http).request(options, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return finish({ ok: false, error: res.statusCode === 426 ? "needs-tls" : res.statusCode === 401 || res.statusCode === 403 ? "needs-password" : "http", httpStatus: res.statusCode });
        }
        const chunks = [];
        let size = 0;
        res.on("data", (d) => {
          size += d.length;
          if (size > maxBytes) {
            req.destroy();
            return finish({ ok: false, error: "too-big" });
          }
          chunks.push(d);
        });
        res.on("end", () => {
          try {
            const response = decodeResponse(Buffer.concat(chunks));
            finish({ ok: isOk(response), response, error: isOk(response) ? null : "ipp-status" });
          } catch (e) {
            finish({ ok: false, error: "unreadable", detail: e.message });
          }
        });
        res.on("error", () => finish({ ok: false, error: "broken" }));
      });
    } catch (e) {
      return finish({ ok: false, error: e.code || "error" });
    }
    // One overall limit as well: a device that answers one byte at a time must not hold things up.
    const hard = setTimeout(() => {
      req.destroy();
      finish({ ok: false, error: "timeout" });
    }, timeoutMs + 1500);
    hard.unref?.();
    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false, error: "timeout" });
    });
    req.on("error", (e) => finish({ ok: false, error: e.code || "error" }));
    req.on("close", () => clearTimeout(hard));
    req.end(body);
  });
}
