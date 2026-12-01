// Test-only helpers: builders for IPP replies and mDNS answers, and pretend devices that run on
// this computer (127.0.0.1) so the whole tool can be exercised without a real printer.
import http from "node:http";
import dgram from "node:dgram";
import fs from "node:fs";

import { decodeResponse } from "../src/lib/ipp.js";
import { decodeMessage } from "../src/lib/mdns.js";

export const fixture = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
export const fixtureText = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

// ---------- IPP ---------------------------------------------------------------------------------

const TAGS = { integer: 0x21, boolean: 0x22, enum: 0x23, octets: 0x30, text: 0x41, name: 0x42, keyword: 0x44, uri: 0x45, charset: 0x47, language: 0x48, begCollection: 0x34, endCollection: 0x37, member: 0x4a };

function one(tag, name, v) {
  const n = Buffer.from(name, "utf8");
  let val;
  if (tag === TAGS.integer || tag === TAGS.enum) {
    val = Buffer.alloc(4);
    val.writeInt32BE(v);
  } else if (tag === TAGS.boolean) val = Buffer.from([v ? 1 : 0]);
  else val = Buffer.from(String(v ?? ""), "utf8");
  const head = Buffer.alloc(3);
  head[0] = tag;
  head.writeUInt16BE(n.length, 1);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(val.length);
  return Buffer.concat([head, n, len, val]);
}

/**
 * An IPP reply. groups: [[groupTag, [[type, name, value or [values]], ...]], ...] where type is a
 * key of TAGS. A value of type "collection" is written as a small nested collection.
 */
export function ippReply(status, groups, requestId = 1) {
  const head = Buffer.alloc(8);
  head[0] = 1;
  head[1] = 1;
  head.writeUInt16BE(status, 2);
  head.writeUInt32BE(requestId, 4);
  const parts = [head, Buffer.from([0x01]), one(TAGS.charset, "attributes-charset", "utf-8"), one(TAGS.language, "attributes-natural-language", "en")];
  for (const [tag, attrs] of groups) {
    parts.push(Buffer.from([tag]));
    for (const [type, name, value] of attrs) {
      if (type === "collection") {
        parts.push(one(TAGS.begCollection, name, ""), one(TAGS.member, "", "media-size"), one(TAGS.begCollection, "", ""), one(TAGS.member, "", "x-dimension"), one(TAGS.integer, "", 21590));
        parts.push(one(TAGS.endCollection, "", ""), one(TAGS.member, "", "media-type"), one(TAGS.keyword, "", "stationery"), one(TAGS.endCollection, "", ""));
        continue;
      }
      (Array.isArray(value) ? value : [value]).forEach((v, i) => parts.push(one(TAGS[type], i === 0 ? name : "", v)));
    }
  }
  parts.push(Buffer.from([0x03]));
  return Buffer.concat(parts);
}

/** Which operation a request asks for, and the attribute names it requests. */
export function readRequest(body) {
  // A request has the same layout as a reply; the "status" field holds the operation.
  const r = decodeResponse(body);
  const attrs = r.groups[0]?.attrs || {};
  return { op: r.status, version: r.version, requested: attrs["requested-attributes"] || [], uri: attrs["printer-uri"]?.[0] || null };
}

/**
 * A pretend IPP device on 127.0.0.1. `answer(request, path)` returns a Buffer (an IPP reply), a
 * number (an HTTP status), or null (no answer at all). Resolves with { port, requests, close }.
 */
export function fakeIpp(answer) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      let request = null;
      try {
        request = readRequest(Buffer.concat(chunks));
      } catch {
        /* not IPP */
      }
      requests.push({ path: req.url, method: req.method, ...request });
      const out = answer(request, req.url);
      if (out === null) return; // stays silent
      if (typeof out === "number") {
        res.writeHead(out);
        return res.end();
      }
      res.writeHead(200, { "content-type": "application/ipp" });
      res.end(out);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, requests, close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(r))) })));
}

// ---------- mDNS --------------------------------------------------------------------------------

const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33 };

const dnsName = (labels) => Buffer.concat([...labels.map((l) => Buffer.concat([Buffer.from([Buffer.byteLength(l)]), Buffer.from(l, "utf8")])), Buffer.from([0])]);

/** An mDNS answer packet from [{ name: [labels], type, target | port+target | txt | address }]. No name compression. */
export function dnsReply(records) {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(0x8400, 2);
  head.writeUInt16BE(records.length, 6);
  const parts = [head];
  for (const r of records) {
    let data;
    if (r.type === "PTR") data = dnsName(r.target);
    else if (r.type === "SRV") {
      const fixed = Buffer.alloc(6);
      fixed.writeUInt16BE(r.port, 4);
      data = Buffer.concat([fixed, dnsName(r.target)]);
    } else if (r.type === "TXT") data = Buffer.concat(Object.entries(r.txt).map(([k, v]) => Buffer.concat([Buffer.from([Buffer.byteLength(`${k}=${v}`)]), Buffer.from(`${k}=${v}`, "utf8")])));
    else data = Buffer.from(r.address.split(".").map(Number));
    const fixed = Buffer.alloc(10);
    fixed.writeUInt16BE(TYPE[r.type], 0);
    fixed.writeUInt16BE(0x8001, 2);
    fixed.writeUInt32BE(120, 4);
    fixed.writeUInt16BE(data.length, 8);
    parts.push(dnsName(r.name), fixed, data);
  }
  return Buffer.concat(parts);
}

/** The question names and types in a query packet: [{ name: "a.b.local", type: 12 }]. */
export function readQuestions(buf) {
  const out = [];
  let pos = 12;
  for (let i = 0; i < buf.readUInt16BE(4); i++) {
    const labels = [];
    while (buf[pos]) {
      labels.push(buf.toString("utf8", pos + 1, pos + 1 + buf[pos]));
      pos += 1 + buf[pos];
    }
    out.push({ name: labels.join("."), type: buf.readUInt16BE(pos + 1) });
    pos += 5;
  }
  return out;
}

/**
 * A pretend printer that announces itself the way a real Brother was seen to: its first answer
 * lists the services only, and the port, details and address come when asked for.
 */
export function fakeAnnouncer({ instance = "Pretend Printer 3000", host = "pretend-printer", address = "127.0.0.1", ippPort = 631, model = "Pretend Printer 3000", path = "ipp/print", uuid = "0000aaaa-0000-1000-8000-00000000abcd" } = {}) {
  const sock = dgram.createSocket("udp4");
  const questions = [];
  const service = [instance, "_ipp", "_tcp", "local"];
  sock.on("message", (msg, rinfo) => {
    let qs;
    try {
      if (decodeMessage(msg).response) return;
      qs = readQuestions(msg);
    } catch {
      return;
    }
    questions.push(...qs);
    const records = [];
    for (const q of qs) {
      if (q.name === "_ipp._tcp.local" && q.type === TYPE.PTR) records.push({ name: ["_ipp", "_tcp", "local"], type: "PTR", target: service });
      if (q.name === service.join(".") && q.type === TYPE.SRV) records.push({ name: service, type: "SRV", port: ippPort, target: [host, "local"] });
      if (q.name === service.join(".") && q.type === TYPE.TXT) records.push({ name: service, type: "TXT", txt: { txtvers: "1", ty: model, rp: path, UUID: uuid, note: "upstairs office" } });
      if (q.name === `${host}.local` && q.type === TYPE.A) records.push({ name: [host, "local"], type: "A", address });
    }
    if (records.length) sock.send(dnsReply(records), rinfo.port, rinfo.address);
  });
  return new Promise((resolve) => sock.bind(0, "127.0.0.1", () => resolve({ port: sock.address().port, questions, close: () => new Promise((r) => sock.close(r)) })));
}
