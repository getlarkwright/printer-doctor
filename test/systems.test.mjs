// What each computer's print system says. The CUPS replies are real (a Mac and a Linux computer);
// the Windows data is the real output of the script on a Windows 11 laptop, plus made-up variants.
import { test } from "node:test";
import assert from "node:assert/strict";

import { decodeResponse } from "../src/lib/ipp.js";
import { parseDeviceUri, readCupsPrinters, readCupsJobs, readMarkers, getCups } from "../src/lib/cups.js";
import { WINDOWS_SCRIPT, decodeWindowsOutput, readWindows } from "../src/lib/windows.js";
import { fixture, fixtureText, ippReply, fakeIpp } from "./helpers.mjs";

const ip = (...parts) => parts.join(".");

test("where a queue sends its jobs: the device address in all its shapes", () => {
  const d = parseDeviceUri;
  assert.deepEqual(d("dnssd://Brother%20HL-L2395DW%20series._ipp._tcp.local./?uuid=0000aaaa-0000-1000-8000-0123456789AB"), {
    scheme: "dnssd-ipp",
    kind: "network",
    host: null,
    port: null,
    path: null,
    instance: "Brother HL-L2395DW series",
    uuid: "0000aaaa-0000-1000-8000-0123456789ab",
  });
  assert.equal(d("dnssd://HP%20ENVY%206000%20%5BA1B2C3%5D._ipps._tcp.local./").instance, "HP ENVY 6000 [A1B2C3]");
  assert.deepEqual(d(`ipp://${ip(192, 168, 1, 50)}/ipp/print`), { scheme: "ipp", kind: "network", host: ip(192, 168, 1, 50), port: 631, path: "/ipp/print", instance: null, uuid: null });
  assert.deepEqual(d("ipps://printer.local.:8443/ipp/print"), { scheme: "ipps", kind: "network", host: "printer.local", port: 8443, path: "/ipp/print", instance: null, uuid: null });
  assert.equal(d(`socket://${ip(10, 0, 0, 9)}`).port, 9100);
  assert.equal(d(`socket://${ip(10, 0, 0, 9)}:9101`).port, 9101);
  assert.deepEqual([d("lpd://office-laser/queue1").host, d("lpd://office-laser/queue1").port, d("lpd://office-laser/queue1").path], ["office-laser", 515, null]);
  assert.equal(d("ipp://[fd00::5]:631/ipp/print").host, "fd00::5");
  // A user name and password in the address are dropped.
  const secret = d("ipp://alex:hunter2@office-laser/ipp/print");
  assert.equal(secret.host, "office-laser");
  assert.ok(!JSON.stringify(secret).includes("hunter2") && !JSON.stringify(secret).includes("alex"));
  // USB, including a printer on USB that speaks IPP through a helper on this computer. No serial number is kept.
  const usb = d("usb://Brother/HL-L2395DW%20series?serial=U12345A6B789012");
  assert.equal(usb.kind, "usb");
  assert.ok(!JSON.stringify(usb).includes("U12345"));
  assert.equal(d("ipp://localhost:60000/ipp/print").kind, "usb");
  assert.equal(d("hp:/usb/DeskJet_2700?serial=XYZ").kind, "usb");
  assert.deepEqual([d(`hp:/net/OfficeJet_Pro?ip=${ip(192, 168, 1, 60)}`).kind, d(`hp:/net/OfficeJet_Pro?ip=${ip(192, 168, 1, 60)}`).host], ["network", ip(192, 168, 1, 60)]);
  assert.equal(d("implicitclass://Brother_HL_L2395DW_series/").kind, "network");
  assert.equal(d("cups-pdf:/").kind, "virtual");
  assert.equal(d("file:///dev/null").kind, "virtual");
  assert.equal(d("ipp://localhost/printers/other").kind, "virtual");
  assert.deepEqual([d("smb://FAMILYPC/HP%20LaserJet").kind, d("smb://FAMILYPC/HP%20LaserJet").host], ["shared", "FAMILYPC"]);
  assert.equal(d("bluetooth://001122334455").kind, "bluetooth");
  assert.equal(d("parallel:/dev/lp0").kind, "cable");
  assert.equal(d("").kind, "unknown");
  assert.equal(d(null).kind, "unknown");
  assert.equal(d("not a uri").kind, "unknown");
});

test("a Mac's printer list (real reply)", () => {
  const [p, ...rest] = readCupsPrinters(decodeResponse(fixture("ipp-cups-mac-printers.bin")), null);
  assert.equal(rest.length, 0);
  assert.equal(p.name, "Brother_HL_L2395DW_series");
  assert.equal(p.label, "Brother HL-L2395DW series", "the name people see in their printer list");
  assert.equal(p.kind, "network");
  assert.equal(p.instance, "Brother HL-L2395DW series");
  assert.equal(p.host, null, "this queue finds its printer by its announced name, not by an address");
  assert.equal(p.virtual, false);
  assert.equal(p.paused, false);
  assert.equal(p.accepting, true);
  assert.equal(p.isDefault, false);
  assert.deepEqual(p.reasons, []);
  assert.equal(p.genericDriver, false, "AirPrint is the normal driver, not a stand-in");
  // The Mac's print system passes on the toner level but not the cartridge's name or colour.
  assert.deepEqual(p.markers, [{ label: "Toner", type: "toner", level: 70, low: 9 }]);
  assert.match(p.uuid, /^[0-9a-f-]{36}$/);
});

test("a Linux printer list (real reply): a queue made automatically for a printer on the network", () => {
  const [p] = readCupsPrinters(decodeResponse(fixture("ipp-cups-linux-printers.bin")), "Brother_HL_L2395DW_series");
  assert.equal(p.name, "Brother_HL_L2395DW_series");
  assert.equal(p.label, null);
  assert.equal(p.kind, "network");
  assert.equal(p.scheme, "implicitclass");
  assert.equal(p.isDefault, true);
  assert.equal(p.driver, "Brother Printer, driverless, 2.0.0");
  assert.equal(p.genericDriver, false);
});

test("paused, refusing, virtual and generic queues", () => {
  const reply = decodeResponse(
    ippReply(0, [
      [0x04, [["name", "printer-name", "Paused_One"], ["uri", "device-uri", `ipp://${ip(192, 168, 1, 50)}/ipp/print`], ["enum", "printer-state", 5], ["keyword", "printer-state-reasons", ["paused"]], ["boolean", "printer-is-accepting-jobs", true]]],
      [0x04, [["name", "printer-name", "Refusing"], ["uri", "device-uri", "usb://HP/DeskJet?serial=ABC123"], ["enum", "printer-state", 3], ["keyword", "printer-state-reasons", ["media-empty-error", "offline-report"]], ["boolean", "printer-is-accepting-jobs", false]]],
      [0x04, [["name", "printer-name", "PDF"], ["uri", "device-uri", "cups-pdf:/"], ["enum", "printer-state", 3], ["text", "printer-make-and-model", "Generic CUPS-PDF Printer"]]],
      [0x04, [["name", "printer-name", "Old_Laser"], ["uri", "device-uri", `socket://${ip(192, 168, 1, 70)}`], ["enum", "printer-state", 3], ["text", "printer-make-and-model", "Generic PCL Laser Printer"], ["enum", "printer-type", 0x20000]]],
    ]),
  );
  const [paused, refusing, pdf, old] = readCupsPrinters(reply, null);
  assert.deepEqual([paused.paused, paused.reasons], [true, []]);
  assert.deepEqual([refusing.kind, refusing.accepting, refusing.reasons], ["usb", false, ["media-empty-error", "offline-report"]]);
  assert.deepEqual([pdf.kind, pdf.virtual], ["virtual", true]);
  assert.deepEqual([old.genericDriver, old.isDefault, old.port], [true, true, 9100]);
});

test("waiting jobs: only how many, how old, and whether they failed", () => {
  const now = 1_800_000_000;
  const jobs = readCupsJobs(
    decodeResponse(
      ippReply(0, [
        [0x02, [["integer", "job-id", 41], ["enum", "job-state", 5], ["uri", "job-printer-uri", "ipp://localhost/printers/Old_Laser"], ["integer", "time-at-creation", now - 1200]]],
        [0x02, [["integer", "job-id", 42], ["enum", "job-state", 3], ["uri", "job-printer-uri", "ipp://localhost/printers/Old_Laser"], ["integer", "time-at-creation", now - 30]]],
        [0x02, [["integer", "job-id", 43], ["enum", "job-state", 6], ["uri", "job-printer-uri", "ipp://localhost/printers/My%20Printer"], ["integer", "time-at-creation", now - 90]]],
      ]),
    ),
    now,
  );
  assert.deepEqual(jobs.get("Old_Laser"), [
    { ageSec: 1200, paused: false, error: false },
    { ageSec: 30, paused: false, error: false },
  ]);
  assert.deepEqual(jobs.get("My Printer"), [{ ageSec: 90, paused: false, error: true }]);
  assert.equal(readCupsJobs(decodeResponse(fixture("ipp-cups-no-jobs.bin"))).size, 0);
});

test("ink and toner levels, named by colour", () => {
  const attrs = decodeResponse(
    ippReply(0, [
      [
        0x04,
        [
          ["name", "marker-names", ["Black Cartridge HP 63", "C", "M", "Y", "Waste Toner Box", "Drum Unit"]],
          ["integer", "marker-levels", [40, 5, -2, 100, 20, 80]],
          ["name", "marker-colors", ["#000000", "#00FFFF", "#FF00FF", "#FFFF00", "none", "none"]],
          ["keyword", "marker-types", ["ink-cartridge", "ink-cartridge", "ink-cartridge", "ink-cartridge", "waste-toner", "opc"]],
          ["integer", "marker-low-levels", [10, 10, 10, 10, 0, 0]],
        ],
      ],
    ]),
  ).groups[1].attrs;
  assert.deepEqual(readMarkers(attrs), [
    { label: "Black ink", type: "ink", level: 40, low: 10 },
    { label: "Cyan ink", type: "ink", level: 5, low: 10 },
    { label: "Magenta ink", type: "ink", level: null, low: 10 },
    { label: "Yellow ink", type: "ink", level: 100, low: 10 },
    { label: "Drum Unit", type: "drum", level: 80, low: 10 },
  ]);
  assert.deepEqual(readMarkers({}), []);
});

test("reading a whole print system: printers, default and jobs, with three read-only questions", async () => {
  const cups = await fakeIpp((req) => {
    if (req.op === 0x4002) return ippReply(0, [[0x04, [["name", "printer-name", "Kitchen"], ["uri", "device-uri", `ipp://${ip(192, 168, 1, 50)}/ipp/print`], ["enum", "printer-state", 3]]]]);
    if (req.op === 0x4001) return ippReply(0, [[0x04, [["name", "printer-name", "Kitchen"]]]]);
    if (req.op === 0x000a) return ippReply(0, [[0x02, [["enum", "job-state", 3], ["uri", "job-printer-uri", "ipp://localhost/printers/Kitchen"], ["integer", "time-at-creation", Math.floor(Date.now() / 1000) - 60]]]]);
    return 400;
  });
  try {
    const sys = await getCups({ targets: [{ host: "127.0.0.1", port: cups.port, path: "/", hostHeader: "localhost" }] });
    assert.equal(sys.available, true);
    assert.equal(sys.defaultName, "Kitchen");
    assert.equal(sys.printers[0].isDefault, true);
    assert.equal(sys.printers[0].jobs.length, 1);
    assert.deepEqual(cups.requests.map((r) => r.op), [0x4002, 0x4001, 0x000a]);
    // The job's name and owner are never asked for.
    const asked = cups.requests[2].requested;
    assert.ok(!asked.includes("job-name") && !asked.includes("job-originating-user-name") && !asked.includes("document-name-supplied"));
    assert.ok(!cups.requests[0].requested.includes("printer-location"));
  } finally {
    await cups.close();
  }
  // No printers at all, and no print system at all.
  const empty = await fakeIpp(() => fixture("ipp-cups-no-printers.bin"));
  try {
    const sys = await getCups({ targets: [{ host: "127.0.0.1", port: empty.port, path: "/", hostHeader: "localhost" }] });
    assert.deepEqual([sys.available, sys.printers.length, sys.defaultName], [true, 0, null]);
    const gone = empty.port;
    await empty.close();
    const none = await getCups({ targets: [{ host: "127.0.0.1", port: gone, path: "/", hostHeader: "localhost" }] });
    assert.deepEqual([none.available, none.printers.length], [false, 0]);
  } finally {
    await empty.close().catch(() => {});
  }
});

// ---------- Windows ----------------------------------------------------------------------------

const b64 = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64");

test("the Windows script only reads, and passes through a command line untouched", () => {
  assert.ok(!WINDOWS_SCRIPT.includes('"'), "no double quotes, so nothing needs escaping");
  assert.ok(!/\b(Remove|Set|Stop|Start|Restart|Suspend|Resume|Add|Clear|New|Invoke|Rename)-/i.test(WINDOWS_SCRIPT), "only Get- commands");
  assert.ok(!/\.(Document|Owner|Notify|HostPrintQueue|Parameters)\b/.test(WINDOWS_SCRIPT), "no document name and no user name");
  assert.ok(!/Location|Comment|ShareName/.test(WINDOWS_SCRIPT));
  assert.match(WINDOWS_SCRIPT, /Win32_Printer/);
});

test("the script's output is found among other lines", () => {
  const data = { spooler: { state: "Running", start: "Auto" }, printers: [], ports: [], jobs: [], errors: [] };
  assert.deepEqual(decodeWindowsOutput(`#< CLIXML\r\n${b64(data)}\r\n`), data);
  assert.equal(decodeWindowsOutput(""), null);
  assert.equal(decodeWindowsOutput("Get-CimInstance : Access denied"), null);
  assert.equal(decodeWindowsOutput("QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo="), null, "base64 that is not JSON");
});

test("a real Windows 11 laptop: five things that are not printers, and one that is", () => {
  const sys = readWindows(JSON.parse(fixtureText("win-printers.json")));
  assert.equal(sys.available, true);
  assert.equal(sys.serviceRunning, true);
  assert.equal(sys.defaultName, null, "Windows was left to manage the default printer");
  const kinds = Object.fromEntries(sys.printers.map((p) => [p.name, p.kind]));
  assert.deepEqual(kinds, {
    "OneNote (Desktop)": "virtual",
    "PaperPort Image Printer": "virtual",
    "Microsoft XPS Document Writer": "virtual",
    "Microsoft Print to PDF": "virtual",
    Fax: "virtual",
    "Brother HL-L2395DW series": "network",
  });
  const brother = sys.printers.find((p) => !p.virtual);
  assert.deepEqual([brother.scheme, brother.port, brother.host], ["lpd", 515, "Print0123456789"]);
  assert.deepEqual([brother.paused, brother.offlineFlag, brother.reasons, brother.jobs], [false, false, [], []]);
});

test("Windows: offline marks, error states, stuck jobs, and a non-English name", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const sys = readWindows(
    decodeWindowsOutput(
      b64({
        spooler: { state: "Running", start: "Auto" },
        printers: [
          { name: "Drucker im Büro", driver: "HP Universal Printing PCL 6", port: "IP_office", offline: true, isDefault: true, shared: false, network: false, state: 0, error: 0, extended: 2, attributes: 0x644 },
          { name: "Canon TS3500 series", driver: "Canon TS3500 series", port: "USB001", offline: false, isDefault: false, shared: false, network: false, state: 0x10 | 0x400000, error: 4, extended: 9, attributes: 0x40 },
          { name: "HP ENVY 6000", driver: "Microsoft IPP Class Driver", port: "WSD-0a1b2c3d-0000-0000-0000-000000000000", offline: false, isDefault: false, shared: false, network: false, state: 0x80, error: 9, extended: 7, attributes: 0x40 },
          { name: "Label", driver: "Generic / Text Only", port: "LPT1:", offline: false, isDefault: false, shared: false, network: false, state: 1, error: 0, extended: 8, attributes: 0x40 },
          { name: "\\\\FAMILYPC\\Laser", driver: "HP LaserJet", port: "\\\\FAMILYPC\\Laser", offline: false, isDefault: false, shared: true, network: true, state: 0, error: 0, extended: 3, attributes: 0x10 },
        ],
        ports: [{ name: "IP_office", address: ip(192, 168, 1, 50), number: 9100, protocol: 1 }],
        jobs: [
          { printer: "Drucker im Büro", mask: 0x2 | 0x10, submitted: "2026-12-01T11:40:00.0000000Z" },
          { printer: "Drucker im Büro", mask: 0, submitted: "2026-12-01T11:59:00.0000000Z" },
          { printer: "Label", mask: 1, submitted: null },
        ],
        errors: [],
      }),
    ),
    now,
  );
  const [office, canon, envy, label, shared] = sys.printers;
  assert.equal(sys.defaultName, "Drucker im Büro");
  assert.deepEqual([office.kind, office.scheme, office.host, office.port, office.offlineFlag], ["network", "socket", ip(192, 168, 1, 50), 9100, true]);
  assert.deepEqual(office.jobs, [
    { ageSec: 1200, error: true, paused: false },
    { ageSec: 60, error: false, paused: false },
  ]);
  assert.deepEqual([canon.kind, canon.reasons.sort()], ["usb", ["cover-open-error", "media-empty-error"]]);
  assert.deepEqual([envy.kind, envy.host, envy.reasons], ["network", null, ["offline"]]);
  assert.deepEqual([label.kind, label.paused, label.genericDriver, label.jobs[0].paused, label.jobs[0].ageSec], ["cable", true, true, true, null]);
  assert.equal(shared.kind, "shared");
});

test("Windows: no answer is not the same as a stopped print service", () => {
  // Real case (12-02): Windows refused every WMI question, but the print service was running.
  const unknown = readWindows({ spooler: null, printers: [], ports: [], jobs: [], errors: ["spooler", "printers"] });
  assert.deepEqual([unknown.available, unknown.serviceRunning, unknown.listUnreadable, unknown.printers.length], [true, null, true, 0]);
  // The service manager answered (Get-Service words), the printer list did not.
  const running = readWindows({ spooler: { state: "Running", start: "Automatic" }, printers: [], ports: [], jobs: [], errors: ["printers"] });
  assert.deepEqual([running.serviceRunning, running.serviceDisabled, running.listUnreadable], [true, false, true]);
  const disabled = readWindows({ spooler: { state: "Stopped", start: "Disabled" }, printers: [], ports: [], jobs: [], errors: ["printers"] });
  assert.deepEqual([disabled.serviceRunning, disabled.serviceDisabled], [false, true]);
  // No answer about the service, but the printer list came back: the service is running.
  const listed = readWindows({ spooler: null, printers: [{ name: "Laser", driver: "X", port: "USB001", attributes: 4 }], ports: [], jobs: [], errors: ["spooler"] });
  assert.deepEqual([listed.serviceRunning, listed.listUnreadable, listed.printers.length], [true, false, 1]);
  assert.match(WINDOWS_SCRIPT, /Get-Service -Name Spooler/, "asks the service manager, which answers when WMI does not");
  assert.match(WINDOWS_SCRIPT, /if \(\$o\.errors -notcontains 'printers'\)/, "does not wait for ports and jobs after the list failed");
});

test("Windows: the print service stopped, and unreadable output", () => {
  const stopped = readWindows({ spooler: { state: "Stopped", start: "Disabled" }, printers: [], ports: [], jobs: [], errors: ["printers", "ports", "jobs"] });
  assert.deepEqual([stopped.available, stopped.serviceRunning, stopped.serviceDisabled, stopped.printers.length], [true, false, true, 0]);
  const manual = readWindows({ spooler: { state: "Stopped", start: "Manual" }, printers: [], ports: [], jobs: [], errors: ["printers"] });
  assert.deepEqual([manual.serviceRunning, manual.serviceDisabled], [false, false]);
  assert.equal(readWindows(null).available, false);
  assert.equal(readWindows("nonsense").available, false);
  // A single printer arrives as an object, not a list, on some PowerShell versions.
  const single = readWindows({ spooler: { state: "Running", start: "Auto" }, printers: { name: "Only", driver: "X", port: "USB001", attributes: 4, isDefault: true }, ports: null, jobs: null, errors: null });
  assert.deepEqual([single.printers.length, single.printers[0].kind, single.defaultName], [1, "usb", "Only"]);
});
