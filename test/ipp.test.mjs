// The IPP reader and writer. The .bin files are real replies: a Brother laser printer, the print
// system of a Mac, and the print system of a Linux computer (private parts replaced in place,
// same length, so the bytes are otherwise untouched).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { OP, IppError, encodeRequest, decodeResponse, isOk, one, many, groupsOf, ippSend, hostHeader } from "../src/lib/ipp.js";
import { fixture, ippReply, fakeIpp } from "./helpers.mjs";

test("a request is written the way RFC 8010 lays it out", () => {
  const b = encodeRequest({ op: OP.GET_PRINTER_ATTRIBUTES, uri: "ipp://127.0.0.1:631/ipp/print", requested: ["printer-state", "printer-state-reasons"], requestId: 7 });
  assert.deepEqual([...b.subarray(0, 8)], [1, 1, 0x00, 0x0b, 0, 0, 0, 7]);
  assert.equal(b[8], 0x01, "operation attributes come first");
  assert.equal(b[9], 0x47, "starting with the charset");
  assert.equal(b[b.length - 1], 0x03, "and the end mark closes it");
  // Reading it back: the second requested attribute has an empty name (an extra value of the first).
  const r = decodeResponse(b);
  assert.deepEqual(r.groups[0].attrs["requested-attributes"], ["printer-state", "printer-state-reasons"]);
  assert.equal(r.groups[0].attrs["printer-uri"][0], "ipp://127.0.0.1:631/ipp/print");
  assert.equal(r.groups[0].attrs["attributes-charset"][0], "utf-8");
});

test("only read-only requests can be built: there is no way to print, cancel or change", () => {
  assert.deepEqual(Object.values(OP).sort((a, b) => a - b), [0x000a, 0x000b, 0x4001, 0x4002]);
  for (const op of [0x0002, 0x0004, 0x0005, 0x0006, 0x0008, 0x0010, 0x0011, 0x0012, 0x4003, 0x4004, 0x4005, 0x4008, 0x400d]) {
    assert.throws(() => encodeRequest({ op, uri: "ipp://127.0.0.1/" }), IppError, `operation 0x${op.toString(16)} must be refused`);
  }
});

test("a real printer's reply (Brother laser, asleep, toner at 70%)", () => {
  const r = decodeResponse(fixture("ipp-printer-attributes.bin"));
  assert.equal(r.version, "1.1");
  assert.equal(r.status, 0x0001, "successful, with some attributes it does not know");
  assert.ok(isOk(r));
  assert.equal(r.complete, true);
  assert.deepEqual(r.groups.map((g) => g.tag), [0x01, 0x05, 0x04]);
  const p = groupsOf(r, 0x04)[0];
  assert.equal(one(p, "printer-state"), 3);
  assert.deepEqual(many(p, "printer-state-reasons"), ["none"]);
  assert.equal(one(p, "printer-is-accepting-jobs"), true);
  assert.equal(one(p, "queued-job-count"), 0);
  assert.equal(one(p, "printer-make-and-model"), "Brother HL-L2395DW series");
  assert.deepEqual(many(p, "marker-levels"), [70]);
  assert.deepEqual(many(p, "marker-colors"), ["#000000"]);
  assert.deepEqual(many(p, "marker-types"), ["toner"]);
  assert.deepEqual(many(p, "marker-low-levels"), [9]);
  assert.deepEqual(many(p, "printer-alert-description"), ["Sleep"]);
  // Several values of one attribute, and the less common value types.
  assert.deepEqual(many(p, "ipp-versions-supported"), ["1.0", "1.1", "2.0"]);
  assert.deepEqual(many(p, "printer-resolution-supported")[0], { x: 600, y: 600, unit: "dpi" });
  assert.deepEqual(one(p, "copies-supported"), { lower: 1, upper: 99 });
  assert.equal(one(p, "printer-current-time"), null, "an attribute the printer marks as unknown");
  assert.deepEqual(many(p, "printer-current-time"), []);
  // What it said it does not know is reported in its own group.
  assert.ok(groupsOf(r, 0x05)[0]["requested-attributes"].includes("printer-supply"));
});

test("a Mac's print system: one printer, with a nested collection that is stepped over", () => {
  const r = decodeResponse(fixture("ipp-cups-mac-printers.bin"));
  assert.equal(r.status, 0);
  const printers = groupsOf(r, 0x04);
  assert.equal(printers.length, 1);
  assert.equal(one(printers[0], "printer-name"), "Brother_HL_L2395DW_series");
  assert.equal(one(printers[0], "printer-info"), "Brother HL-L2395DW series");
  assert.match(one(printers[0], "device-uri"), /^dnssd:\/\/Brother%20HL-L2395DW%20series\._ipp\._tcp\.local\.\/\?uuid=/);
  assert.equal(one(printers[0], "printer-make-and-model"), "Brother HL-L2395DW series-AirPrint");
  assert.equal(printers[0]["media-col-default"], undefined, "collections are not kept");
  assert.ok(fixture("ipp-cups-mac-printers.bin").includes("media-col-default"), "but the reply really has one");
});

test("attributes after a collection are still read", () => {
  const r = decodeResponse(
    ippReply(0, [
      [0x04, [["keyword", "printer-state-reasons", ["media-empty-error", "toner-low-warning"]], ["collection", "media-col-default"], ["collection", "media-col-ready"], ["enum", "printer-state", 5], ["boolean", "printer-is-accepting-jobs", false]]],
      [0x04, [["name", "printer-name", "Second"]]],
    ]),
  );
  const [a, b] = groupsOf(r, 0x04);
  assert.deepEqual(a["printer-state-reasons"], ["media-empty-error", "toner-low-warning"]);
  assert.equal(one(a, "printer-state"), 5);
  assert.equal(one(a, "printer-is-accepting-jobs"), false);
  assert.equal(one(b, "printer-name"), "Second");
});

test("\"not found\" is how a print system says it has no printers", () => {
  const r = decodeResponse(fixture("ipp-cups-no-printers.bin"));
  assert.equal(r.status, 0x0406);
  assert.equal(isOk(r), false);
  assert.equal(groupsOf(r, 0x04).length, 0);
});

test("damaged and hostile replies end in an IppError, never a crash or a hang", () => {
  const good = fixture("ipp-printer-attributes.bin");
  // Cut off at every possible length.
  for (let n = 0; n < good.length; n++) {
    try {
      const r = decodeResponse(good.subarray(0, n));
      assert.equal(r.complete, false, `cut at ${n}: an incomplete reply must not claim to be complete`);
    } catch (e) {
      assert.ok(e instanceof IppError, `cut at ${n}: ${e.message}`);
    }
  }
  // Lengths that point far past the end.
  const head = Buffer.from([1, 1, 0, 0, 0, 0, 0, 1, 0x04]);
  assert.throws(() => decodeResponse(Buffer.concat([head, Buffer.from([0x44, 0xff, 0xff, 0x41])])), IppError);
  assert.throws(() => decodeResponse(Buffer.concat([head, Buffer.from([0x44, 0x00, 0x01, 0x41, 0xff, 0xff, 0x41])])), IppError);
  // An attribute before any group.
  assert.throws(() => decodeResponse(Buffer.from([1, 1, 0, 0, 0, 0, 0, 1, 0x44, 0, 1, 0x41, 0, 1, 0x41])), IppError);
  // Far too many attributes.
  const flood = Buffer.concat([head, ...Array.from({ length: 25000 }, () => Buffer.from([0x44, 0, 1, 0x41, 0, 0]))]);
  assert.throws(() => decodeResponse(flood), /too many attributes/);
  // Collections opened and never closed do not trap the reader.
  const open = Buffer.concat([head, ...Array.from({ length: 500 }, () => Buffer.from([0x34, 0, 1, 0x41, 0, 0])), Buffer.from([0x03])]);
  assert.equal(decodeResponse(open).complete, true);
  // A name chosen to interfere with JavaScript objects is just a name.
  const sneaky = decodeResponse(ippReply(0, [[0x04, [["keyword", "__proto__", "polluted"], ["keyword", "constructor", "x"]]]]));
  assert.equal({}.polluted, undefined);
  assert.deepEqual(groupsOf(sneaky, 0x04)[0]["__proto__"], ["polluted"]);
  for (const junk of [Buffer.alloc(0), Buffer.from("HTTP/1.1 400 Bad Request"), Buffer.alloc(8), null, "text"]) {
    try {
      decodeResponse(junk);
    } catch (e) {
      assert.ok(e instanceof IppError);
    }
  }
});

test("sending: a good answer, a refusal, an oversized answer, a silent device", async () => {
  const body = encodeRequest({ op: OP.GET_PRINTER_ATTRIBUTES, uri: "ipp://127.0.0.1/ipp/print", requested: ["printer-state"] });
  const printer = await fakeIpp((req, path) => {
    if (path === "/ipp/print") return ippReply(0, [[0x04, [["enum", "printer-state", 3]]]]);
    if (path === "/tls") return 426;
    if (path === "/locked") return 401;
    if (path === "/huge") return Buffer.alloc(3 * 1024 * 1024, 0x41);
    if (path === "/junk") return Buffer.from("this is not IPP at all");
    if (path === "/refuses") return ippReply(0x0401, []);
    if (path === "/silent") return null;
    return 404;
  });
  try {
    const at = (path) => ({ host: "127.0.0.1", port: printer.port, path });
    const ok = await ippSend(at("/ipp/print"), body);
    assert.equal(ok.ok, true);
    assert.equal(one(groupsOf(ok.response, 0x04)[0], "printer-state"), 3);
    assert.equal(printer.requests[0].method, "POST");
    assert.equal(printer.requests[0].op, OP.GET_PRINTER_ATTRIBUTES);
    assert.equal((await ippSend(at("/tls"), body)).error, "needs-tls");
    assert.equal((await ippSend(at("/locked"), body)).error, "needs-password");
    assert.equal((await ippSend(at("/nothing"), body)).error, "http");
    assert.equal((await ippSend(at("/huge"), body)).error, "too-big");
    assert.equal((await ippSend(at("/junk"), body)).error, "unreadable");
    assert.equal((await ippSend(at("/refuses"), body)).error, "ipp-status");
    const t0 = Date.now();
    assert.equal((await ippSend(at("/silent"), body, { timeoutMs: 300 })).error, "timeout");
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    await printer.close();
  }
  // Nothing listening at all.
  const free = await new Promise((resolve) => {
    const s = http.createServer().listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
  assert.equal((await ippSend({ host: "127.0.0.1", port: free, path: "/" }, body, { timeoutMs: 1000 })).ok, false);
});

test("the Host header for plain and IPv6 addresses", () => {
  assert.equal(hostHeader("169.254.10.20", 631), "169.254.10.20:631");
  assert.equal(hostHeader("fd00::5", 631), "[fd00::5]:631");
  assert.equal(hostHeader("printer.local"), "printer.local");
});
