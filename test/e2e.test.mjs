// The whole tool against pretend devices on this computer: a print system, a printer that
// answers IPP, and its announcement on the network. Nothing leaves 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";

import { getCups } from "../src/lib/cups.js";
import { getInterfaces } from "../src/lib/net.js";
import { gatherCheck, gatherList, probe, matchAnnounced, ippTries, choosePrinter, askPrinter, knockPorts, locate } from "../src/lib/gather.js";
import { diagnose } from "../src/lib/diagnose.js";
import { renderCheck, renderList } from "../src/lib/report.js";
import { fakeIpp, fakeAnnouncer, ippReply } from "./helpers.mjs";

const GONE = "169.254.77.77"; // stands for an address where nothing answers
const quietProbe = (calls = []) => (ip, ports) => {
  calls.push(ip);
  return ip === GONE ? { ip, probes: ports.map((port) => ({ port, answered: false, state: "timeout", ms: null })), answered: false } : probe(ip, ports);
};

/** A pretend home: one printer, the computer's print system pointing at `queueUri`, and the printer's announcement. */
async function home({ state = 3, reasons = ["none"], queueUri = null, jobs = [], printerAnswer = null, announce = {}, extraQueues = [] } = {}) {
  const printer = await fakeIpp(
    printerAnswer ||
      ((req, path) => {
        if (path !== "/ipp/print" || req?.op !== 0x000b) return 404;
        return ippReply(0, [
          [
            0x04,
            [
              ["enum", "printer-state", state],
              ["keyword", "printer-state-reasons", reasons],
              ["boolean", "printer-is-accepting-jobs", true],
              ["integer", "queued-job-count", 0],
              ["text", "printer-make-and-model", "Pretend Printer 3000"],
              ["name", "marker-names", ["Black Toner"]],
              ["integer", "marker-levels", [55]],
              ["name", "marker-colors", ["#000000"]],
              ["keyword", "marker-types", ["toner"]],
              ["integer", "marker-low-levels", [10]],
            ],
          ],
        ]);
      }),
  );
  const uri = queueUri || `ipp://127.0.0.1:${printer.port}/ipp/print`;
  const cups = await fakeIpp((req) => {
    if (req.op === 0x4002) {
      return ippReply(0, [
        [0x04, [["name", "printer-name", "Pretend_Printer_3000"], ["text", "printer-info", "Pretend Printer 3000"], ["uri", "device-uri", uri], ["enum", "printer-state", 3], ["keyword", "printer-state-reasons", ["none"]], ["boolean", "printer-is-accepting-jobs", true], ["text", "printer-make-and-model", "Pretend Printer 3000 - IPP Everywhere"]]],
        ...extraQueues,
      ]);
    }
    if (req.op === 0x4001) return ippReply(0, [[0x04, [["name", "printer-name", "Pretend_Printer_3000"]]]]);
    if (req.op === 0x000a) return ippReply(0, jobs.map((age) => [0x02, [["enum", "job-state", 3], ["uri", "job-printer-uri", "ipp://localhost/printers/Pretend_Printer_3000"], ["integer", "time-at-creation", Math.floor(Date.now() / 1000) - age]]]));
    return 400;
  });
  const announcer = await fakeAnnouncer({ ippPort: printer.port, ...announce });
  const system = await getCups({ targets: [{ host: "127.0.0.1", port: cups.port, path: "/", hostHeader: "localhost" }] });
  const calls = [];
  // The pretend computer sits on the same network as the address where nothing answers.
  const interfaces = getInterfaces({ eth0: [{ address: "169.254.5.5", netmask: "255.255.0.0", family: "IPv4", internal: false }] });
  const opts = { system, interfaces, mdns: { localAddresses: ["127.0.0.1"], group: "127.0.0.1", port: announcer.port, timeoutMs: 700, listen: false, allowLoopback: true }, probe: quietProbe(calls) };
  return { printer, cups, announcer, opts, calls, close: () => Promise.all([printer.close(), cups.close(), announcer.close()]) };
}

test("a healthy printer, end to end, with exactly one question to the printer", async () => {
  const h = await home();
  try {
    const f = await gatherCheck("", h.opts);
    assert.equal(f.target.name, "Pretend_Printer_3000");
    assert.equal(f.location.answered, true);
    assert.equal(f.location.addressChanged, false);
    assert.equal(f.device.answered, true);
    assert.equal(f.device.state, 3);
    assert.equal(diagnose(f).verdict.code, "healthy");
    const text = renderCheck(f);
    assert.match(text, /Verdict: "Pretend Printer 3000" is ready/);
    assert.match(text, /Black toner 55%/);
    // What the printer was sent: one read-only question, nothing else.
    assert.equal(h.printer.requests.length, 1);
    assert.deepEqual([h.printer.requests[0].method, h.printer.requests[0].path, h.printer.requests[0].op], ["POST", "/ipp/print", 0x000b]);
    assert.ok(h.printer.requests[0].requested.includes("printer-state-reasons"));
    for (const priv of ["printer-uuid", "printer-device-id", "printer-location", "printer-more-info", "printer-dns-sd-name", "printer-info", "all"]) {
      assert.ok(!h.printer.requests[0].requested.includes(priv), `${priv} must not be asked for`);
    }
    assert.ok(!text.includes("upstairs office"), "the location note from the announcement is not shown");
    assert.ok(!/0000aaaa/i.test(text), "nor its identifier");
  } finally {
    await h.close();
  }
});

test("out of paper, with a job waiting", async () => {
  const h = await home({ state: 5, reasons: ["media-empty-error", "media-needed-error"], jobs: [900] });
  try {
    const f = await gatherCheck("pretend", h.opts);
    const d = diagnose(f);
    assert.equal(d.verdict.code, "device_error");
    assert.match(d.steps[0], /Load paper/);
    assert.equal(f.target.jobs.length, 1);
    assert.match(renderCheck(f), /\[problem\] The printer is out of paper\./);
  } finally {
    await h.close();
  }
});

test("the printer moved: the queue's address is silent, the printer announces itself elsewhere", async () => {
  const h = await home({ queueUri: `ipp://${GONE}/ipp/print` });
  try {
    const f = await gatherCheck("", h.opts);
    assert.equal(f.location.queueAddress, GONE);
    assert.equal(f.location.addressChanged, true);
    assert.equal(f.location.newAddress, "127.0.0.1");
    assert.equal(f.device.answered, true, "the printer is asked at its new address");
    const d = diagnose(f);
    assert.equal(d.verdict.code, "address_changed");
    assert.match(renderCheck(f), /looks for "Pretend Printer 3000" at 169\.254\.77\.77, and nothing answers there any more\. But the printer is on and announcing itself on your network at 127\.0\.0\.1/);
  } finally {
    await h.close();
  }
});

test("switched off: the queue's address is silent and nothing like it is announced", async () => {
  const h = await home({ queueUri: `socket://${GONE}`, announce: { instance: "Somebody Else's Inkjet", model: "Inkjet 500" } });
  try {
    const f = await gatherCheck("", h.opts);
    assert.equal(f.location.answered, false);
    assert.equal(f.location.match, null);
    assert.equal(f.device, null);
    assert.equal(diagnose(f).verdict.code, "unreachable");
    assert.equal(h.printer.requests.length, 0, "a printer that is not ours is never asked anything");
  } finally {
    await h.close();
  }
});

test("a queue pointing at the internet is reported and nothing is contacted", async () => {
  const h = await home({ queueUri: "ipp://203.0.113.9/ipp/print", announce: { instance: "Other", model: "Other 1" } });
  try {
    const f = await gatherCheck("", h.opts);
    assert.equal(f.location.publicAddress, true);
    assert.deepEqual(h.calls, [], "no connection attempt at all");
    assert.equal(f.device, null);
    assert.equal(diagnose(f).verdict.code, "public_address");
  } finally {
    await h.close();
  }
});

test("a printer that wants a password, and one that only speaks the newer protocol version", async () => {
  const locked = await home({ printerAnswer: () => 401 });
  try {
    const f = await gatherCheck("", locked.opts);
    assert.deepEqual([f.device.answered, f.device.error], [false, "needs-password"]);
    assert.equal(locked.printer.requests.length, 1, "it is not asked again on other paths");
    assert.equal(diagnose(f).verdict.code, "healthy");
    assert.match(renderCheck(f), /wants a password before it tells its status/);
  } finally {
    await locked.close();
  }
  const newer = await home({ printerAnswer: (req) => (req.version === "1.1" ? ippReply(0x0503, []) : ippReply(0, [[0x04, [["enum", "printer-state", 4]]]])) });
  try {
    const f = await gatherCheck("", newer.opts);
    assert.deepEqual([f.device.answered, f.device.state], [true, 4]);
    assert.deepEqual(newer.printer.requests.map((r) => r.version), ["1.1", "2.0"]);
  } finally {
    await newer.close();
  }
});

test("askPrinter never contacts an address outside a home network", async () => {
  assert.deepEqual(await askPrinter("203.0.113.9", [{ port: 631, secure: false, path: "/ipp/print" }]), { asked: false, answered: false, error: "not-home-address" });
  assert.deepEqual(await askPrinter("127.0.0.1", []), { asked: false, answered: false, error: "no-ipp" });
});

test("the printer list: what is set up, and what is on the network but not set up", async () => {
  const h = await home({ announce: { instance: "Guest Room Inkjet", model: "Inkjet 500", address: "169.254.9.9" }, extraQueues: [[0x04, [["name", "printer-name", "PDF"], ["uri", "device-uri", "cups-pdf:/"], ["enum", "printer-state", 3]]]] });
  try {
    const f = await gatherList(h.opts);
    assert.equal(f.system.printers.length, 2);
    assert.deepEqual(f.notSetUp.map((a) => a.instance), ["Guest Room Inkjet"]);
    const text = renderList(f);
    assert.match(text, /- Pretend Printer 3000 \(default\): on the network, jobs go to 127\.0\.0\.1/);
    assert.match(text, /- PDF: saves a file instead of printing/);
    assert.match(text, /- Guest Room Inkjet \(Inkjet 500\) at 169\.254\.9\.9/);
  } finally {
    await h.close();
  }
  const same = await home();
  try {
    const f = await gatherList(same.opts);
    assert.deepEqual(f.notSetUp, [], "the announced printer is the one already set up");
    assert.match(renderList(f), /every printer I can see on the network is already set up here/);
  } finally {
    await same.close();
  }
});

test("choosing the printer the person means", () => {
  const p = (name, extra = {}) => ({ name, label: null, virtual: false, isDefault: false, ...extra });
  const sys = { printers: [p("HP_OfficeJet_Pro_8020", { label: "HP OfficeJet Pro 8020" }), p("Brother_HL_L2395DW_series", { isDefault: true }), p("Microsoft Print to PDF", { virtual: true })] };
  assert.equal(choosePrinter(sys, "").printer.name, "Brother_HL_L2395DW_series");
  assert.equal(choosePrinter(sys, "").how, "default");
  assert.equal(choosePrinter(sys, "officejet").printer.name, "HP_OfficeJet_Pro_8020");
  assert.equal(choosePrinter(sys, "HP OfficeJet Pro 8020").printer.name, "HP_OfficeJet_Pro_8020");
  assert.equal(choosePrinter(sys, "brother hl-l2395dw").printer.name, "Brother_HL_L2395DW_series");
  assert.equal(choosePrinter(sys, "pdf").printer.virtual, true);
  assert.deepEqual(choosePrinter(sys, "epson"), { printer: null, problem: "not_found", asked: "epson", candidates: ["HP OfficeJet Pro 8020", "Brother_HL_L2395DW_series"] });
  assert.equal(choosePrinter(sys, "e").problem, "not_found", "one letter is not a name");
  assert.equal(choosePrinter({ printers: [p("A1 Laser"), p("A1 Inkjet")] }, "a1").problem, "choose");
  assert.equal(choosePrinter({ printers: [p("One"), p("Two")] }, "").problem, "choose");
  assert.equal(choosePrinter({ printers: [p("One"), p("PDF", { virtual: true, isDefault: true })] }, "").how, "only");
  assert.equal(choosePrinter({ printers: [] }, "anything").problem, "no_printers");
  assert.equal(choosePrinter({ printers: [p("PDF", { virtual: true })] }, "").problem, "only_virtual");
});

test("matching a queue to an announcement, and where to ask", () => {
  const ann = (instance, extra = {}) => ({ instance, host: "x.local", addresses: ["169.254.1.1"], services: [{ type: "ipp", port: 631, path: "/ipp/print" }], model: instance, uuid: null, ...extra });
  const list = [ann("Brother HL-L2395DW series", { uuid: "u-1", host: "BRW0123456789AB.local" }), ann("HP ENVY 6000 series [A1B2C3]", { addresses: ["169.254.1.2"] })];
  assert.equal(matchAnnounced({ name: "X", uuid: "u-1" }, list), list[0], "by identifier");
  assert.equal(matchAnnounced({ name: "X", instance: "hp envy 6000 series [a1b2c3]" }, list), list[1], "by announced name");
  assert.equal(matchAnnounced({ name: "X", host: "169.254.1.2" }, list), list[1], "by address");
  assert.equal(matchAnnounced({ name: "X", host: "brw0123456789ab" }, list), list[0], "by network name");
  assert.equal(matchAnnounced({ name: "Brother HL-L2395DW series", driver: "Brother HL-L2395DW series" }, list), list[0], "by model, as on Windows");
  assert.equal(matchAnnounced({ name: "Brother_HL_L2395DW_series", driver: "Brother Printer, driverless, 2.0.0" }, list), list[0]);
  assert.equal(matchAnnounced({ name: "Canon TS3500" }, list), null);
  // Two printers of the same model: it can't be told which one, so neither.
  assert.equal(matchAnnounced({ name: "Brother HL-L2395DW series" }, [list[0], ann("Brother HL-L2395DW series (2)")]), null);
  assert.equal(matchAnnounced({ name: "X" }, []), null);
  // Plain IPP comes first; the queue's own address and the announced one are both tried.
  assert.deepEqual(ippTries({ scheme: "ipps", port: 8443, path: "/ipp/print" }, { services: [{ type: "ipp", port: 631, path: "/ipp/printer" }] }), [
    { port: 631, secure: false, path: "/ipp/printer" },
    { port: 631, secure: false, path: "/ipp/print" },
    { port: 631, secure: false, path: "/" },
    { port: 8443, secure: true, path: "/ipp/print" },
  ]);
  assert.deepEqual(ippTries({ scheme: "socket", port: 9100, path: null }, null), [
    { port: 631, secure: false, path: "/ipp/print" },
    { port: 631, secure: false, path: "/" },
  ]);
});

test("the ports that accept print data are never touched", async () => {
  assert.deepEqual(knockPorts([9100, 515, 9101, 8631, 631, 0, null]), [8631, 631, 80, 443]);
  const seen = [];
  const record = async (ip, ports) => {
    seen.push(...ports);
    return { ip, probes: [], answered: false };
  };
  const announced = [{ instance: "Old Laser", host: "old.local", addresses: ["169.254.3.3"], services: [{ type: "raw", port: 9100, path: null }, { type: "lpd", port: 515, path: null }, { type: "ipp", port: 631, path: "/ipp/print" }], model: "Old Laser", uuid: null }];
  const ifs = getInterfaces({});
  await locate({ name: "Old Laser", kind: "network", scheme: "socket", host: GONE, port: 9100 }, announced, ifs, { probe: record });
  await locate({ name: "Old Laser", kind: "network", scheme: "lpd", host: GONE, port: 515 }, [], ifs, { probe: record });
  await locate({ name: "Old Laser", kind: "network", scheme: "ipp", host: GONE, port: 8631 }, [], ifs, { probe: record });
  assert.ok(seen.length >= 9);
  assert.ok(!seen.includes(9100) && !seen.includes(515), `ports tried: ${seen.join(", ")}`);
  assert.ok(seen.includes(8631), "the queue's own IPP port is tried");
});

test("a queue that goes by a network name this computer can't look up", async () => {
  const ifs = getInterfaces({});
  const nothing = async () => ({ addresses: [], publicOnly: false });
  const up = async (ip, ports) => ({ ip, probes: ports.map((port) => ({ port, answered: true, state: "open", ms: 1 })), answered: true });
  const down = async (ip, ports) => ({ ip, probes: ports.map((port) => ({ port, answered: false, state: "timeout", ms: null })), answered: false });
  const ann = (host) => [{ instance: "Office Jet", host, addresses: ["169.254.4.4"], services: [{ type: "ipp", port: 631, path: "/ipp/print" }], model: "Office Jet", uuid: null }];
  const queue = { name: "Office Jet", kind: "network", scheme: "ipp", host: "officejet.local", port: 631, path: "/ipp/print" };
  // The printer still announces that very name: the fault is this computer's name lookup.
  const same = await locate(queue, ann("OfficeJet.local."), ifs, { resolve: nothing, probe: up });
  assert.deepEqual([same.nameFound, same.addressChanged, same.nameStillUsed, same.newAddress, same.address], [false, true, true, "169.254.4.4", "169.254.4.4"]);
  // The printer goes by another name now: the queue is out of date.
  const renamed = await locate(queue, ann("oj-2.local"), ifs, { resolve: nothing, probe: up });
  assert.deepEqual([renamed.addressChanged, renamed.nameStillUsed], [true, false]);
  // Nothing like it is announced: it can't be found at all.
  const gone = await locate(queue, [], ifs, { resolve: nothing, probe: up });
  assert.deepEqual([gone.nameFound, gone.address, gone.answered, gone.addressChanged], [false, null, null, false]);
  // Announced, but silent when tried: no claim that it moved.
  const silentOne = await locate(queue, ann("oj-2.local"), ifs, { resolve: nothing, probe: down });
  assert.deepEqual([silentOne.addressChanged, silentOne.address, silentOne.answered], [false, null, null]);
});
