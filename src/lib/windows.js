// Windows: what the print system (the "spooler") knows. One fixed PowerShell script reads it and
// prints JSON; nothing a person types is ever put into that script. The script only reads:
// service state, printers, their ports, and the jobs waiting. It never reads a document name or
// who printed it.
import { run } from "./run.js";
import { cleanText } from "./text.js";

// Single quotes only, so the script passes through the Windows command line untouched. The JSON
// is printed as base64 so printer names with accents survive any console code page.
export const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$o = @{ spooler = $null; printers = @(); ports = @(); jobs = @(); errors = @() }",
  // The service manager answers even when WMI refuses or is broken; WMI is only the fallback.
  "try { $g = Get-Service -Name Spooler; $o.spooler = @{ state = [string]$g.Status; start = [string]$g.StartType } } catch { try { $s = Get-CimInstance -ClassName Win32_Service -Filter 'Name=''Spooler'''; if ($s) { $o.spooler = @{ state = [string]$s.State; start = [string]$s.StartMode } } } catch { $o.errors += 'spooler' } }",
  "try { $o.printers = @(Get-CimInstance -ClassName Win32_Printer | ForEach-Object { @{ name = [string]$_.Name; driver = [string]$_.DriverName; port = [string]$_.PortName; offline = [bool]$_.WorkOffline; isDefault = [bool]$_.Default; shared = [bool]$_.Shared; network = [bool]$_.Network; state = [long]$_.PrinterState; error = [int]$_.DetectedErrorState; extended = [int]$_.ExtendedPrinterStatus; attributes = [long]$_.Attributes } }) } catch { $o.errors += 'printers' }",
  // Ports and jobs come from the same place as the printer list: if that failed, don't wait for two more failures.
  "if ($o.errors -notcontains 'printers') { try { $o.ports = @(Get-CimInstance -ClassName Win32_TCPIPPrinterPort | ForEach-Object { @{ name = [string]$_.Name; address = [string]$_.HostAddress; number = [int]$_.PortNumber; protocol = [int]$_.Protocol } }) } catch { $o.errors += 'ports' }",
  "try { $o.jobs = @(Get-CimInstance -ClassName Win32_PrintJob | ForEach-Object { $t = $null; if ($_.TimeSubmitted) { $t = $_.TimeSubmitted.ToUniversalTime().ToString('o') }; @{ printer = ([string]$_.Name -replace ',\\s*\\d+$', ''); mask = [long]$_.StatusMask; submitted = $t } }) } catch { $o.errors += 'jobs' } }",
  "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($o | ConvertTo-Json -Depth 4 -Compress)))",
].join("; ");

// PRINTER_STATUS_* bits of Win32_Printer.PrinterState, mapped to the same words printers use
// themselves (IPP "printer-state-reasons"), so one table of plain-word explanations covers both.
const STATE_BITS = [
  [0x00000001, "paused"],
  [0x00000002, "other-error"],
  [0x00000008, "media-jam-error"],
  [0x00000010, "media-empty-error"],
  [0x00000020, "media-needed"],
  [0x00000040, "media-jam-error"],
  [0x00000080, "offline"],
  [0x00000800, "output-area-full"],
  [0x00001000, "offline"],
  [0x00020000, "toner-low-warning"],
  [0x00040000, "toner-empty-error"],
  [0x00100000, "attention-needed"],
  [0x00400000, "cover-open-error"],
];

// Win32_Printer.DetectedErrorState (0 unknown, 1 other, 2 no error).
const ERROR_STATE = {
  3: "media-low-warning",
  4: "media-empty-error",
  5: "toner-low-warning",
  6: "toner-empty-error",
  7: "cover-open-error",
  8: "media-jam-error",
  9: "offline",
  10: "attention-needed",
  11: "output-area-full",
};

// Things that show up in the printer list but put nothing on paper.
const VIRTUAL =
  /\bpdf\b|\bxps\b|onenote|one note|\bfax\b|document writer|image printer|image writer|snagit|evernote|send to |print to file|virtual|cutepdf|bullzip|dopdf|pdf24|foxit|nitro|adobe pdf|quicken|quickbooks/i;
const VIRTUAL_PORT = /^(PORTPROMPT:|nul:|SHRFAX:|FILE:|XPSPort:|TS\d+|CPW\d+:|BULLZIP|PDF|FOXIT|NVF\d+:)/i;
// A basic stand-in driver ("Generic / Text Only"). Microsoft's IPP Class Driver is the normal modern way and is not flagged.
const GENERIC_DRIVER = /^generic\b/i;

const JOB_ERROR = 0x2 | 0x20 | 0x40 | 0x200 | 0x400; // error, offline, paper out, blocked, needs a person
const JOB_PAUSED = 0x1;

/** The script's output (base64 of JSON, possibly with stray lines around it) -> object, or null. */
export function decodeWindowsOutput(stdout) {
  const line = String(stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z0-9+/=]{16,}$/.test(s))
    .pop();
  if (!line) return null;
  try {
    return JSON.parse(Buffer.from(line, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

const list = (x) => (Array.isArray(x) ? x : x ? [x] : []);

function portKind(port, tcpPort, virtual) {
  if (virtual) return "virtual";
  if (tcpPort) return "network";
  if (/^(USB|DOT4_)\d+/i.test(port)) return "usb";
  if (/^WSD-/i.test(port) || /^(https?|ipps?):\/\//i.test(port) || /^IP_/i.test(port)) return "network";
  if (/^\\\\/.test(port)) return "shared";
  if (/^(LPT|COM)\d+:?$/i.test(port)) return "cable";
  if (/^BTH/i.test(port)) return "bluetooth";
  return "unknown";
}

/**
 * Turns the script's JSON into the same shape the other systems produce:
 * { available, serviceRunning (true, false, or null when unknown), serviceDisabled, listUnreadable,
 *   printers: [...], defaultName }.
 */
export function readWindows(data, nowMs = Date.now()) {
  if (!data || typeof data !== "object") return { system: "windows", available: false, printers: [], defaultName: null };
  const errors = list(data.errors);
  const spooler = data.spooler && typeof data.spooler === "object" ? data.spooler : null;
  const listUnreadable = errors.includes("printers");
  // Not being able to ask is not the same as "stopped": with no answer about the service and no
  // printer list, the state is unknown (null), and the report says it could not read the list.
  const serviceRunning = spooler ? /^running$/i.test(String(spooler.state)) : listUnreadable ? null : true;
  const ports = new Map(list(data.ports).map((p) => [String(p.name), p]));
  const jobsByPrinter = new Map();
  for (const j of list(data.jobs)) {
    const key = cleanText(j.printer, 80);
    if (!jobsByPrinter.has(key)) jobsByPrinter.set(key, []);
    const t = Date.parse(j.submitted || "");
    const mask = Number(j.mask) || 0;
    jobsByPrinter.get(key).push({
      ageSec: Number.isFinite(t) ? Math.max(0, Math.round((nowMs - t) / 1000)) : null,
      error: (mask & JOB_ERROR) !== 0,
      paused: (mask & JOB_PAUSED) !== 0,
    });
  }
  const printers = list(data.printers).map((p) => {
    const name = cleanText(p.name, 80);
    const driver = cleanText(p.driver, 80);
    const port = String(p.port || "");
    const tcp = ports.get(port) || null;
    const attributes = Number(p.attributes) || 0;
    const isFax = (attributes & 0x4000) !== 0;
    const virtual = isFax || VIRTUAL_PORT.test(port) || VIRTUAL.test(name) || VIRTUAL.test(driver) || /writer port$/i.test(port);
    let kind = portKind(port, tcp, virtual);
    if (kind === "unknown" && /^\\\\/.test(name)) kind = "shared";
    const state = Number(p.state) || 0;
    const reasons = new Set();
    for (const [bit, word] of STATE_BITS) if (state & bit) reasons.add(word);
    if (ERROR_STATE[p.error]) reasons.add(ERROR_STATE[p.error]);
    if (Number(p.extended) === 7) reasons.add("offline");
    const paused = reasons.delete("paused") || Number(p.extended) === 8;
    const offlineFlag = Boolean(p.offline) || (attributes & 0x400) !== 0;
    return {
      name,
      isDefault: Boolean(p.isDefault),
      kind,
      virtual,
      driver: driver || null,
      genericDriver: GENERIC_DRIVER.test(driver),
      // For a network port: where the computer sends print jobs.
      host: tcp?.address ? String(tcp.address) : null,
      port: tcp?.number ? Number(tcp.number) : null,
      scheme: tcp ? (Number(tcp.protocol) === 2 ? "lpd" : "socket") : null,
      path: null,
      instance: null,
      uuid: null,
      paused,
      offlineFlag,
      accepting: true,
      reasons: [...reasons],
      jobs: jobsByPrinter.get(name) || [],
      markers: [],
    };
  });
  return {
    system: "windows",
    available: true,
    serviceRunning,
    serviceDisabled: spooler ? /^disabled$/i.test(String(spooler.start)) : false,
    printers,
    defaultName: printers.find((p) => p.isDefault)?.name || null,
    listUnreadable,
    partial: errors,
  };
}

/** Reads the Windows print system. */
export async function getWindows() {
  const r = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT], { timeoutMs: 30000 });
  if (r.missing) return { system: "windows", available: false, printers: [], defaultName: null };
  return readWindows(decodeWindowsOutput(r.stdout));
}
