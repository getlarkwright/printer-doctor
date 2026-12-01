// Collects the facts the diagnosis is built from. Everything here only looks: it asks this
// computer's print system, listens for printers announcing themselves, and asks the chosen
// printer for its own state. Only addresses inside a home network are ever contacted.
import net from "node:net";

import { OP, encodeRequest, ippSend, groupsOf, one, many } from "./ipp.js";
import { browse } from "./mdns.js";
import { getCups, readMarkers } from "./cups.js";
import { getWindows } from "./windows.js";
import { getInterfaces, getRoutes, homeAddresses, isPrivateAddress, onSameNetwork, resolvePrivate, tcpConnect } from "./net.js";
import { cleanText, cleanOrNull, cleanKeywords } from "./text.js";

const now = () => performance.now();

const DEVICE_ATTRS = [
  "printer-state",
  "printer-state-reasons",
  "printer-is-accepting-jobs",
  "queued-job-count",
  "printer-make-and-model",
  "marker-names",
  "marker-levels",
  "marker-colors",
  "marker-types",
  "marker-low-levels",
  "printer-alert-description",
];

// ---------- this computer's print system -------------------------------------------------------

/** { system, available, serviceRunning, printers, defaultName } on any platform. */
export async function getSystem(opts = {}) {
  if (opts.system) return opts.system;
  if (process.platform === "win32") return getWindows();
  if (process.platform === "darwin" || process.platform === "linux") return getCups(opts.cups);
  return { system: "none", available: false, serviceRunning: false, printers: [], defaultName: null };
}

// ---------- choosing the printer to look at ----------------------------------------------------

const squash = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

/**
 * Which printer the person means. Returns { printer, how } or { printer: null, problem, candidates }.
 * Without a name: the default printer, or the only real one. Things that print to a file don't count.
 */
export function choosePrinter(system, asked) {
  const all = system.printers || [];
  const real = all.filter((p) => !p.virtual);
  const names = real.map((p) => p.label || p.name);
  const wanted = String(asked || "").trim();
  if (wanted) {
    const low = wanted.toLowerCase();
    const exact = all.filter((p) => p.name.toLowerCase() === low || String(p.label || "").toLowerCase() === low);
    if (exact.length === 1) return { printer: exact[0], how: "named" };
    const key = squash(wanted);
    const close = key.length >= 2 ? all.filter((p) => squash(p.name).includes(key) || squash(p.label).includes(key)) : [];
    if (close.length === 1) return { printer: close[0], how: "named" };
    if (close.length > 1) return { printer: null, problem: "choose", asked: wanted, candidates: close.map((p) => p.label || p.name) };
    if (real.length) return { printer: null, problem: "not_found", asked: wanted, candidates: names };
  }
  if (!all.length) return { printer: null, problem: "no_printers", candidates: [] };
  if (!real.length) return { printer: null, problem: "only_virtual", candidates: all.map((p) => p.label || p.name) };
  const def = real.find((p) => p.isDefault);
  if (def) return { printer: def, how: "default" };
  if (real.length === 1) return { printer: real[0], how: "only" };
  return { printer: null, problem: "choose", candidates: names };
}

// ---------- matching a queue to a printer on the network ---------------------------------------

const NOISE = /\b(series|printer|airprint|class driver|driverless|ipp everywhere|fax|pcl\s?\d*|ps|postscript|xl|usb)\b/gi;
const model = (s) => squash(String(s || "").replace(/[_-]+/g, " ").replace(NOISE, " "));
const bareHost = (h) =>
  String(h || "")
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/\.local$/, "");

/** The announced printer that is the same device as this queue, or null when that can't be told. */
export function matchAnnounced(printer, announced = []) {
  if (!printer || !announced.length) return null;
  if (printer.uuid) {
    const m = announced.find((a) => a.uuid && a.uuid === printer.uuid);
    if (m) return m;
  }
  if (printer.instance) {
    const m = announced.find((a) => a.instance.toLowerCase() === printer.instance.toLowerCase());
    if (m) return m;
  }
  if (printer.host) {
    const m = net.isIP(printer.host) ? announced.find((a) => a.addresses.includes(printer.host)) : announced.find((a) => a.host && bareHost(a.host) === bareHost(printer.host));
    if (m) return m;
  }
  // Last resort: the same model name, and only when exactly one printer on the network has it.
  const mine = [printer.label, printer.name, printer.driver].map(model).filter((s) => s.length >= 6);
  const alike = announced.filter((a) => {
    const theirs = [a.instance, a.model].map(model).filter((s) => s.length >= 6);
    return theirs.some((t) => mine.some((m) => m === t || m.includes(t) || t.includes(m)));
  });
  return alike.length === 1 ? alike[0] : null;
}

// ---------- asking the printer itself ----------------------------------------------------------

function readDevice(response) {
  const a = groupsOf(response, 0x04)[0] || {};
  return {
    state: Number(one(a, "printer-state")) || null,
    reasons: cleanKeywords(many(a, "printer-state-reasons")).filter((r) => r !== "none"),
    accepting: one(a, "printer-is-accepting-jobs"),
    queued: one(a, "queued-job-count"),
    model: cleanOrNull(one(a, "printer-make-and-model"), 64),
    markers: readMarkers(a),
    // Short messages from the printer's own screen ("Sleep", "Toner Low").
    alert: many(a, "printer-alert-description")
      .map((x) => cleanText(x, 40))
      .filter(Boolean)
      .slice(0, 3),
  };
}

/**
 * Asks a printer for its own state with one read-only IPP question (a few tries at most, for the
 * usual addresses a printer answers on). `tries` is a list of { port, secure, path }.
 * Returns { asked, answered, ...state } and never throws.
 */
export async function askPrinter(ip, tries) {
  if (!isPrivateAddress(ip)) return { asked: false, answered: false, error: "not-home-address" };
  if (!tries.length) return { asked: false, answered: false, error: "no-ipp" };
  const host = ip.includes(":") ? `[${ip}]` : ip;
  const dead = new Set(); // ports where nothing listens: other paths there can't work either
  const queue = [...tries];
  let last = "no-answer";
  let version = [1, 1];
  let attempts = 0;
  while (queue.length && attempts < 3) {
    const t = queue.shift();
    const id = `${t.port}/${t.secure ? "tls" : "plain"}`;
    if (dead.has(id)) continue;
    attempts += 1;
    const target = { host: ip, port: t.port, path: t.path, secure: t.secure };
    const request = () => encodeRequest({ op: OP.GET_PRINTER_ATTRIBUTES, uri: `${t.secure ? "ipps" : "ipp"}://${host}:${t.port}${t.path}`, requested: DEVICE_ATTRS, version });
    let r = await ippSend(target, request(), { timeoutMs: 3000 });
    if (r.response?.status === 0x0503 && version[0] === 1) {
      // "Version not supported": a few printers only speak the newer version of the protocol.
      version = [2, 0];
      r = await ippSend(target, request(), { timeoutMs: 3000 });
    }
    if (r.ok) return { asked: true, answered: true, port: t.port, secure: Boolean(t.secure), ...readDevice(r.response) };
    last = r.error || last;
    if (r.error === "needs-password") break; // it is there, and will say the same on every path
    if (r.error === "needs-tls" && !t.secure) queue.unshift({ ...t, secure: true });
    else if (!["http", "ipp-status", "unreadable"].includes(r.error)) dead.add(id);
  }
  return { asked: true, answered: false, error: last };
}

/** The addresses worth trying on a printer, best first. */
export function ippTries(printer, announced) {
  const out = [];
  const add = (port, secure, path) => {
    const p = path && path.startsWith("/") ? path : "/ipp/print";
    if (!out.some((x) => x.port === port && x.secure === secure && x.path === p)) out.push({ port, secure, path: p });
  };
  if (printer?.scheme === "ipp" || printer?.scheme === "http") add(printer.port || 631, false, printer.path);
  if (printer?.scheme === "ipps" || printer?.scheme === "https") add(printer.port || 631, true, printer.path);
  for (const s of announced?.services || []) {
    if (s.type === "ipp") add(s.port, false, s.path);
    if (s.type === "ipps") add(s.port, true, s.path);
  }
  add(631, false, "/ipp/print");
  add(631, false, "/");
  // Plain IPP first: it needs no certificate and every network printer that speaks IPP offers it.
  return out.sort((a, b) => Number(a.secure) - Number(b.secure));
}

// ---------- finding and reaching a network printer ---------------------------------------------

// Ports that accept print data as soon as something connects (raw printing and LPD). They are
// never touched, so nothing can end up on paper by accident. A device that is switched on answers
// on the other ports anyway, even if only to refuse.
const PRINT_DATA_PORTS = (p) => p === 515 || (p >= 9100 && p <= 9109);

/** The ports to try on a printer: its IPP port(s), IPP's standard port, and its web page. */
export const knockPorts = (extra = []) => [...new Set([...extra, 631, 80, 443].filter((p) => Number.isInteger(p) && p > 0 && !PRINT_DATA_PORTS(p)))];

/** Short connection attempts to a printer, closed straight away: does anything answer there? */
export async function probe(ip, ports) {
  const results = await Promise.all(ports.map((p) => tcpConnect(ip, p, 2000)));
  return { ip, probes: results, answered: results.some((r) => r.answered) };
}

/**
 * Where the printer is on the network and whether it answers:
 * { queueAddress, hostIsName, nameFound, publicAddress, match, address, answered, probes,
 *   addressChanged, newAddress, nameStillUsed, sameNetwork }
 */
export async function locate(printer, announced, interfaces, opts = {}) {
  const out = {
    queueAddress: null,
    hostIsName: false,
    nameFound: null,
    publicAddress: false,
    match: null,
    address: null,
    answered: null,
    probes: [],
    addressChanged: false,
    newAddress: null,
    nameStillUsed: false,
    sameNetwork: null,
  };
  const match = matchAnnounced(printer, announced);
  out.match = match;
  if (printer.host) {
    if (net.isIP(printer.host)) {
      if (isPrivateAddress(printer.host)) out.queueAddress = printer.host;
      else out.publicAddress = true;
    } else {
      out.hostIsName = true;
      const r = await (opts.resolve || resolvePrivate)(printer.host);
      out.nameFound = r.addresses.length > 0;
      out.publicAddress = r.publicOnly;
      out.queueAddress = r.addresses[0] || null;
    }
  }
  if (out.publicAddress) return out; // an address on the internet is reported, never contacted
  const check = opts.probe || probe;
  if (out.queueAddress) {
    const p = await check(out.queueAddress, knockPorts(/^(ipps?|https?)$/.test(printer.scheme || "") ? [printer.port] : []));
    out.address = out.queueAddress;
    out.probes = p.probes;
    out.answered = p.answered;
  }
  if (!out.answered && match?.addresses.length && !match.addresses.includes(out.queueAddress)) {
    // The queue's own address is silent (or it has none), but the printer is announcing itself.
    const at = match.addresses[0];
    const p = await check(at, knockPorts(match.services.filter((s) => s.type === "ipp" || s.type === "ipps").map((s) => s.port)));
    const stale = Boolean(out.queueAddress) || (out.hostIsName && out.nameFound === false);
    if (!stale || p.answered) {
      out.addressChanged = stale && p.answered;
      out.newAddress = out.addressChanged ? at : null;
      // The printer still announces the very name this computer failed to look up.
      out.nameStillUsed = out.addressChanged && out.hostIsName && Boolean(match.host) && bareHost(match.host) === bareHost(printer.host);
      out.address = at;
      out.probes = p.probes;
      out.answered = p.answered;
    }
  }
  if (out.address) out.sameNetwork = onSameNetwork(out.address, interfaces);
  return out;
}

// ---------- the two tools ----------------------------------------------------------------------

async function lookAround(opts) {
  const interfaces = opts.interfaces || getInterfaces();
  const routes = opts.routes || (await getRoutes(interfaces));
  const [system, announced] = await Promise.all([
    getSystem(opts),
    opts.announced ? Promise.resolve(opts.announced) : browse({ localAddresses: homeAddresses(interfaces, routes.routerIface), ...(opts.mdns || {}) }),
  ]);
  return { interfaces, routes, system, announced };
}

/** Everything find_printers reports. */
export async function gatherList(opts = {}) {
  const started = now();
  const { routes, system, announced } = await lookAround(opts);
  const printers = system.printers.map((p) => ({ ...p, match: p.kind === "network" ? matchAnnounced(p, announced.printers) : null }));
  const taken = new Set(printers.map((p) => p.match).filter(Boolean));
  return {
    platform: process.platform,
    seconds: Math.round((now() - started) / 1000),
    system: { ...system, printers },
    notSetUp: announced.printers.filter((a) => !taken.has(a)),
    announcedCount: announced.printers.length,
    heard: announced.heard,
    viaVpn: routes.viaVpn,
  };
}

/** Everything check_printer reports on. */
export async function gatherCheck(printerName, opts = {}) {
  const started = now();
  const { interfaces, routes, system, announced } = await lookAround(opts);
  const selection = system.available && system.serviceRunning !== false ? choosePrinter(system, printerName) : { printer: null, problem: "no_system" };
  const target = selection.printer;
  const facts = {
    platform: process.platform,
    seconds: 0,
    system,
    selection: { how: selection.how || null, problem: selection.problem || null, asked: selection.asked || null, candidates: selection.candidates || [] },
    target,
    network: { viaVpn: routes.viaVpn, vpnIfaces: routes.vpnIfaces, announced: announced.printers, heard: announced.heard },
    location: null,
    device: null,
  };
  if (target && target.kind === "network") {
    facts.location = await locate(target, announced.printers, interfaces, opts);
    const loc = facts.location;
    if (loc.address && loc.answered) {
      // Only ports that just answered are asked; a printer with no IPP port is left alone.
      const open = (t) => {
        const p = loc.probes.find((x) => x.port === t.port);
        return !p || p.state === "open";
      };
      facts.device = await (opts.ask || askPrinter)(loc.address, ippTries(loc.addressChanged ? null : target, loc.match).filter(open));
    }
  }
  facts.seconds = Math.round((now() - started) / 1000);
  return facts;
}
