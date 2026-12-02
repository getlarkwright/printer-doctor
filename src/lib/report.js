// Text reports. The first part is written for the person; the details at the end are for
// whoever helps them next. Job names, user names, serial numbers and hardware addresses are
// never included; printer names are, because people need them to find the printer.
import { diagnose, displayName, showHost } from "./diagnose.js";

const OS_NAME = { darwin: "Mac", win32: "Windows", linux: "Linux" };
const MARK = { problem: "[problem]", warning: "[warning]", note: "[note]   ", ok: "[ok]     " };
const HEAD = "Printer Doctor";

const CONNECTION = {
  network: "on the network",
  usb: "on a USB cable",
  virtual: "saves a file instead of printing",
  shared: "shared by another computer",
  cable: "on a printer cable",
  bluetooth: "on Bluetooth",
  unknown: "connection not known",
};

// An address is shown as it is; a name only when it does not carry a hardware address.
const hostText = (host) => (/^[\d.]+$|:/.test(host) ? host : showHost(host) ? `"${showHost(host)}"` : "a network name (not shown)");
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const took = (seconds) => (seconds >= 1 ? `${seconds} s` : "under a second");

function sendsTo(p) {
  if (p.kind !== "network") return "";
  if (p.host) return `, jobs go to ${hostText(p.host)}`;
  if (p.match?.addresses?.length) return `, now at ${p.match.addresses[0]}`;
  return "";
}

function queueLine(p) {
  const bits = [];
  if (p.isDefault) bits.push("default");
  if (p.paused) bits.push("paused");
  if (p.offlineFlag) bits.push("marked offline");
  if (p.jobs?.length) bits.push(`${plural(p.jobs.length, "job")} waiting`);
  return `- ${displayName(p)}${bits.length ? ` (${bits.join(", ")})` : ""}: ${CONNECTION[p.kind] || CONNECTION.unknown}${sendsTo(p)}`;
}

// ---------- find_printers ----------------------------------------------------------------------

export function renderList(f) {
  const lines = [`${HEAD}: printers (${OS_NAME[f.platform] || f.platform}; took ${took(f.seconds)})`, ""];
  const sys = f.system;
  if (sys.system === "windows" && sys.available && sys.serviceRunning === false) {
    lines.push("Windows' print service (the \"Print Spooler\") is not running, so this computer's printer list can't be read and nothing can print. Ask me to check the printer and I will explain how to start it.", "");
  } else if (!sys.available) {
    lines.push("This computer's print system is not running or not installed, so no printers are set up on it.", "");
  } else if (sys.listUnreadable) {
    lines.push(`I could not read this computer's printer list: Windows did not answer when I asked${sys.serviceRunning === true ? ", although its print service is running" : ""}. Restarting the computer usually fixes this.`, "");
  } else {
    const real = sys.printers.filter((p) => !p.virtual);
    const virtual = sys.printers.filter((p) => p.virtual);
    lines.push("Set up on this computer");
    if (!real.length) lines.push("- no real printer");
    for (const p of real) lines.push(queueLine(p));
    for (const p of virtual) lines.push(queueLine(p));
    lines.push("");
  }
  lines.push(sys.listUnreadable ? "Found on your network" : "Found on your network, not set up on this computer");
  if (f.notSetUp.length) {
    for (const a of f.notSetUp) lines.push(`- ${a.instance}${a.model && a.model.toLowerCase() !== a.instance.toLowerCase() ? ` (${a.model})` : ""}${a.addresses.length ? ` at ${a.addresses[0]}` : ""}`);
  } else if (f.announcedCount) {
    lines.push("- none: every printer I can see on the network is already set up here");
  } else {
    lines.push(`- none found${f.viaVpn ? ". A VPN is on, which can hide devices at home: if you expected a printer here, turn the VPN off and look again" : ""}`);
  }
  lines.push(
    "",
    "How I looked: this computer's own printer list, plus one question on your home network asking printers to announce themselves (the way AirPrint finds them). Printers on a guest network, older printers that don't announce themselves, and printers that are switched off will not show up.",
    "To find out why one of them won't print, ask me to check it by name.",
  );
  return lines.join("\n");
}

// ---------- check_printer ----------------------------------------------------------------------

const STATE = { 3: "idle", 4: "printing", 5: "stopped" };

export function details(f) {
  const when = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const out = [`Details (${when}, ${OS_NAME[f.platform] || f.platform})`];
  const sys = f.system || {};
  out.push(`  Print system on this computer: ${sys.system === "windows" ? "Windows spooler" : sys.system === "cups" ? "CUPS" : "none"}, ${sys.available ? (sys.serviceRunning === false ? "not running" : sys.serviceRunning === null ? "could not tell whether it is running" : "running") : "not available"}; ${sys.listUnreadable ? "the printer list could not be read" : `${plural((sys.printers || []).length, "printer")} set up`}`);
  const p = f.target;
  if (p) {
    const to = p.kind === "network" ? `network${p.scheme ? ` (${p.scheme}${p.port ? `, port ${p.port}` : ""})` : ""}${p.host ? ` to ${hostText(p.host)}` : p.instance ? ", found by its announced name" : ""}` : CONNECTION[p.kind] || p.kind;
    out.push(`  Printer: ${displayName(p)}${p.driver ? `; driver: ${p.driver}` : ""}; connection: ${to}`);
    const words = (p.reasons || []).join(", ") || "none";
    out.push(`  Queue on this computer: ${p.paused ? "paused" : "not paused"}${p.offlineFlag ? ", marked offline" : ""}${p.accepting === false ? ", refusing jobs" : ""}, ${plural((p.jobs || []).length, "job")} waiting; status words: ${words}`);
  }
  const loc = f.location;
  if (loc) {
    const ports = loc.probes.map((x) => `${x.port} ${x.state}`).join(", ");
    const where = loc.publicAddress
      ? "the queue points at an address outside home networks (not contacted)"
      : loc.address
        ? `${loc.answered ? "answers" : "no answer"} at ${loc.address}${ports ? ` (ports: ${ports})` : ""}`
        : "no address known for it";
    out.push(`  On the network: ${where}${loc.addressChanged ? `; the queue still points at ${loc.queueAddress || "a name that is not found"}` : ""}${loc.match ? `; announces itself as "${loc.match.instance}"` : "; not seen announcing itself"}${loc.sameNetwork === false ? "; not on this computer's own network" : ""}`);
  }
  const dev = f.device;
  if (dev?.answered) {
    out.push(`  Printer's own status (asked over IPP${dev.secure ? " with TLS" : ""}, port ${dev.port}): ${STATE[dev.state] || "unknown"}; status words: ${(dev.reasons || []).join(", ") || "none"}; accepting jobs: ${dev.accepting === false ? "no" : "yes"}${dev.alert?.length ? `; message: ${dev.alert.join("; ")}` : ""}${dev.model ? `; says it is a ${dev.model}` : ""}`);
  } else if (dev?.asked) {
    out.push(`  Printer's own status: could not be read (${dev.error})`);
  }
  const markers = (dev?.answered && dev.markers?.length ? dev.markers : p?.markers) || [];
  if (markers.length) out.push(`  Supplies: ${markers.map((m) => `${m.label} ${m.level === null ? "level not reported" : `${m.level}%`}`).join(", ")}`);
  if (f.network) out.push(`  Network: ${f.network.viaVpn ? `VPN on (${(f.network.vpnIfaces || []).join(", ")})` : "no VPN in the way"}; printers announcing themselves: ${(f.network.announced || []).length}`);
  return out;
}

export function renderCheck(f) {
  const d = diagnose(f);
  const p = f.target;
  const how = [OS_NAME[f.platform] || f.platform];
  if (p) how.push(CONNECTION[p.kind] || CONNECTION.unknown);
  const lines = [`${HEAD}: ${p ? `check of "${displayName(p)}"` : "printer check"} (${how.join(", ")}; took ${took(f.seconds)})`, "", `Verdict: ${d.verdict.title}`, "", "What I found"];
  const order = { problem: 0, warning: 1, note: 2, ok: 3 };
  for (const x of [...d.findings].sort((a, b) => order[a.level] - order[b.level])) lines.push(`${MARK[x.level]} ${x.text}`);
  if (d.steps.length) {
    lines.push("", d.verdict.code === "healthy" ? "If it still won't print" : "What to do");
    d.steps.forEach((s, i) => lines.push(`${i + 1}. ${s}`));
  }
  lines.push("", ...details(f));
  lines.push("", "How this was checked: this computer's own print system, one question on your home network asking printers to announce themselves, and (for a network printer) one question to the printer about its own state. Nothing was printed, cancelled or changed, and nothing outside your home network was contacted.");
  return lines.join("\n");
}
