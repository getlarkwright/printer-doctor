// macOS and Linux: what the print system (CUPS) knows, asked over IPP on this computer only.
// Three read-only questions: the list of printers, the default printer, and the jobs waiting
// (state and time only; a job's name and owner are never asked for).
import fs from "node:fs";

import { OP, encodeRequest, ippSend, groupsOf, one, many } from "./ipp.js";
import { cleanText, cleanOrNull, cleanKeywords } from "./text.js";

const PRINTER_ATTRS = [
  "printer-name",
  "device-uri",
  "printer-state",
  "printer-state-reasons",
  "printer-is-accepting-jobs",
  "printer-is-shared",
  "printer-is-temporary",
  "printer-type",
  "printer-make-and-model",
  "printer-info",
  "queued-job-count",
  "marker-names",
  "marker-levels",
  "marker-colors",
  "marker-types",
  "marker-low-levels",
];
const JOB_ATTRS = ["job-id", "job-state", "job-printer-uri", "time-at-creation"];

const SOCKETS = ["/run/cups/cups.sock", "/var/run/cups/cups.sock", "/private/var/run/cupsd", "/var/run/cupsd"];

const SERVICE = /^(.*)\._(ipps?|ipp-tls|pdl-datastream|printer)\._tcp\.[^/]*$/i;
// A basic stand-in driver. AirPrint, "driverless" and IPP Everywhere are the normal modern way and are not flagged.
const GENERIC_DRIVER = /^generic\b|local raw printer/i;
const DISCOVERED = 0x01000000;
const FAX = 0x00040000;

const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * Where a print queue sends its jobs, read from its "device URI":
 * { scheme, kind: network | usb | virtual | shared | cable | bluetooth | unknown, host, port, path, instance, uuid }
 * Any user name or password inside the address is dropped.
 */
export function parseDeviceUri(uri) {
  const out = { scheme: null, kind: "unknown", host: null, port: null, path: null, instance: null, uuid: null };
  const text = String(uri || "");
  const m = /^([a-z][a-z0-9+.-]*):(\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?/i.exec(text);
  if (!m) return out;
  const scheme = m[1].toLowerCase();
  const authority = (m[3] || "").replace(/^[^@]*@/, "");
  const path = m[4] || "";
  const query = new URLSearchParams((m[5] || "").slice(1));
  out.scheme = scheme;
  let host = authority;
  let port = null;
  const withPort = /^(\[[^\]]+\]|[^:]*):(\d+)$/.exec(authority);
  if (withPort) {
    host = withPort[1];
    port = Number(withPort[2]);
  }
  host = decode(host.replace(/^\[|\]$/g, ""));

  if (scheme === "dnssd" || scheme === "mdns") {
    const s = SERVICE.exec(host.replace(/\.$/, ""));
    out.kind = "network";
    out.instance = cleanText(s ? s[1] : host);
    out.scheme = s ? `dnssd-${s[2].toLowerCase()}` : "dnssd";
    out.uuid = (query.get("uuid") || "").toLowerCase() || null;
    return out;
  }
  if (["ipp", "ipps", "http", "https", "socket", "lpd"].includes(scheme)) {
    if (/\/(printers|classes)\//.test(path) && /^(localhost|127\.\d+\.\d+\.\d+|::1)$/i.test(host)) {
      out.kind = "virtual"; // a queue that hands its jobs to another queue on this computer
      return out;
    }
    if (/^localhost$/i.test(host)) {
      out.kind = "usb"; // a printer on a USB cable that speaks IPP through a helper on this computer
      return out;
    }
    out.kind = "network";
    out.host = host.replace(/\.$/, "") || null;
    out.port = port || { ipp: 631, ipps: 631, http: 80, https: 443, socket: 9100, lpd: 515 }[scheme];
    out.path = scheme === "socket" || scheme === "lpd" ? null : path || "/";
    return out;
  }
  if (scheme === "hp" || scheme === "hpfax") {
    if (/^\/net\//.test(path)) {
      out.kind = "network";
      out.host = query.get("ip") || query.get("hostname") || null;
      out.instance = query.get("zc") || null;
    } else out.kind = /usb|par/.test(path) ? "usb" : "unknown";
    return out;
  }
  if (scheme === "smb") {
    out.kind = "shared";
    out.host = host || null;
    return out;
  }
  if (/usb/.test(scheme)) out.kind = "usb";
  else if (scheme === "implicitclass") out.kind = "network";
  else if (/^(cups-pdf|pdf|file|cups-brf|null|beh)$/.test(scheme) || scheme === "fax") out.kind = "virtual";
  else if (scheme === "bluetooth" || scheme === "bth") out.kind = "bluetooth";
  else if (scheme === "serial" || scheme === "parallel") out.kind = "cable";
  return out;
}

const COLOR_NAMES = { "#000000": "Black", "#00ffff": "Cyan", "#ff00ff": "Magenta", "#ffff00": "Yellow", "#ffffff": "White" };

/** Ink and toner levels from the IPP "marker" attributes -> [{ label, type, level (percent or null), low }]. */
export function readMarkers(attrs) {
  const levels = many(attrs, "marker-levels");
  const names = attrs?.["marker-names"] || [];
  const colors = attrs?.["marker-colors"] || [];
  const types = attrs?.["marker-types"] || [];
  const lows = attrs?.["marker-low-levels"] || [];
  const out = [];
  levels.forEach((level, i) => {
    const type = String(types[i] || "").toLowerCase();
    // Waste containers count the other way round (full is bad); they are left to the printer's own warnings.
    if (/waste/.test(type) || /waste/i.test(String(names[i] || ""))) return;
    const kind = /ink/.test(type) ? "ink" : /toner/.test(type) ? "toner" : /opc|drum/.test(type) ? "drum" : /ribbon/.test(type) ? "ribbon" : type || "supply";
    const color = COLOR_NAMES[String(colors[i] || "").toLowerCase()] || null;
    const name = cleanText(names[i], 40);
    const label = color ? `${color} ${kind}` : name.length > 3 ? name : `${kind.charAt(0).toUpperCase()}${kind.slice(1)}${name ? ` (${name})` : ""}`;
    const known = Number.isInteger(level) && level >= 0 && level <= 100;
    const low = Number.isInteger(lows[i]) && lows[i] > 0 ? lows[i] : 10;
    out.push({ label, type: kind, level: known ? level : null, low });
  });
  return out;
}

/** The printers in a CUPS-Get-Printers reply. */
export function readCupsPrinters(response, defaultName = null) {
  return groupsOf(response, 0x04)
    .filter((a) => one(a, "printer-name"))
    .map((a) => {
      const name = cleanText(one(a, "printer-name"), 80);
      const where = parseDeviceUri(one(a, "device-uri"));
      const type = Number(one(a, "printer-type")) || 0;
      const state = Number(one(a, "printer-state")) || 0;
      const reasons = cleanKeywords(many(a, "printer-state-reasons")).filter((r) => r !== "none");
      const paused = state === 5 || reasons.some((r) => /^paused/.test(r));
      const model = cleanOrNull(one(a, "printer-make-and-model"), 80);
      const info = cleanOrNull(one(a, "printer-info"), 80);
      const virtual = where.kind === "virtual" || (type & FAX) !== 0;
      return {
        name,
        // The name people see in their printer list, when it differs from the queue's own name.
        label: info && info !== name ? info : null,
        isDefault: name === defaultName || (type & 0x00020000) !== 0,
        kind: virtual ? "virtual" : where.kind,
        virtual,
        driver: model,
        genericDriver: GENERIC_DRIVER.test(model || ""),
        host: where.host,
        port: where.port,
        scheme: where.scheme,
        path: where.path,
        instance: where.instance,
        uuid: where.uuid,
        discovered: (type & DISCOVERED) !== 0 || one(a, "printer-is-temporary") === true,
        paused,
        offlineFlag: false,
        accepting: one(a, "printer-is-accepting-jobs") !== false,
        reasons: reasons.filter((r) => !/^paused/.test(r)),
        jobs: [],
        markers: readMarkers(a),
      };
    });
}

/** The waiting jobs in a Get-Jobs reply, per printer name: Map(name -> [{ ageSec, held, stopped }]). */
export function readCupsJobs(response, nowSec = Math.floor(Date.now() / 1000)) {
  const out = new Map();
  for (const a of groupsOf(response, 0x02)) {
    const uri = String(one(a, "job-printer-uri") || "");
    const name = cleanText(decode(uri.split("/").pop() || ""), 80);
    const created = Number(one(a, "time-at-creation"));
    const state = Number(one(a, "job-state"));
    if (!out.has(name)) out.set(name, []);
    out.get(name).push({
      ageSec: Number.isFinite(created) && created > 0 ? Math.max(0, nowSec - created) : null,
      paused: state === 4,
      error: state === 6,
    });
  }
  return out;
}

/** Ways to reach the print system on this computer: its network port on localhost, then its local socket. */
export function cupsTargets() {
  const targets = [{ host: "127.0.0.1", port: 631, path: "/", hostHeader: "localhost" }];
  const sock = SOCKETS.find((p) => {
    try {
      return fs.statSync(p).isSocket();
    } catch {
      return false;
    }
  });
  if (sock) targets.push({ socketPath: sock, path: "/", hostHeader: "localhost" });
  return targets;
}

/**
 * Reads the local print system: { system: "cups", available, printers, defaultName }.
 * `targets` can be replaced in tests.
 */
export async function getCups({ targets = cupsTargets() } = {}) {
  for (const target of targets) {
    const list = await ippSend(target, encodeRequest({ op: OP.CUPS_GET_PRINTERS, requested: PRINTER_ATTRS }), { timeoutMs: 6000 });
    // "Not found" (0x0406) is how the print system says there are no printers at all.
    const empty = list.response?.status === 0x0406;
    if (!list.ok && !empty) continue;
    const def = await ippSend(target, encodeRequest({ op: OP.CUPS_GET_DEFAULT, requested: ["printer-name"] }), { timeoutMs: 4000 });
    const defaultName = def.ok ? one(groupsOf(def.response, 0x04)[0], "printer-name") : null;
    const printers = empty ? [] : readCupsPrinters(list.response, defaultName);
    if (printers.length) {
      const jobs = await ippSend(
        target,
        encodeRequest({ op: OP.GET_JOBS, uri: "ipp://localhost/", extra: [["KEYWORD", "which-jobs", "not-completed"]], requested: JOB_ATTRS }),
        { timeoutMs: 4000 },
      );
      if (jobs.ok) {
        const byPrinter = readCupsJobs(jobs.response);
        for (const p of printers) p.jobs = byPrinter.get(p.name) || [];
      }
    }
    return { system: "cups", available: true, serviceRunning: true, printers, defaultName: printers.find((p) => p.isDefault)?.name || null };
  }
  return { system: "cups", available: false, serviceRunning: false, printers: [], defaultName: null };
}
