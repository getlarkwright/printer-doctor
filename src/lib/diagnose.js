// Turns the gathered facts into a verdict a non-technical person can act on. Pure: facts in,
// { verdict, findings, steps } out, so every rule can be tested with made-up facts.
import { cleanKeyword, cleanText } from "./text.js";

export const LIMITS = {
  stuckJobSec: 300, // a job still waiting after this long, on a printer that is not printing, is stuck
};

// ---------- what a printer says about itself ---------------------------------------------------
//
// Printers (and print systems) describe trouble with standard keywords, "printer-state-reasons"
// in IPP (RFC 8011, section 5.4.12). Each may end in -error, -warning or -report.

const REASONS = {
  "media-empty": { says: "is out of paper", step: "paper" },
  "media-needed": { says: "is waiting for paper to be loaded", step: "paper" },
  "media-jam": { says: "has a paper jam", step: "jam" },
  "media-low": { says: "is running low on paper", soft: true, step: "paper" },
  "input-tray-missing": { says: "has a paper tray that is missing or not pushed in all the way", step: "tray" },
  "output-tray-missing": { says: "has its output tray missing", step: "tray" },
  "output-area-full": { says: "has a full output tray", step: "output" },
  "output-area-almost-full": { says: "has an output tray that is nearly full", soft: true, step: "output" },
  "cover-open": { says: "has a cover open", step: "cover" },
  "door-open": { says: "has a door open", step: "cover" },
  "interlock-open": { says: "has a cover or door open", step: "cover" },
  "toner-empty": { says: "is out of toner", step: "supply" },
  "toner-low": { says: "is low on toner", soft: true, step: "supplySoon" },
  "marker-supply-empty": { says: "is out of ink or toner", step: "supply" },
  "marker-supply-low": { says: "is low on ink or toner", soft: true, step: "supplySoon" },
  "marker-waste-full": { says: "has a full waste ink container", step: "service" },
  "marker-waste-almost-full": { says: "has a waste ink container that is nearly full", soft: true, step: "service" },
  "opc-life-over": { says: "needs a new drum (the imaging unit)", step: "supply" },
  "opc-near-eol": { says: "has a drum (the imaging unit) near the end of its life", soft: true, step: "supplySoon" },
  "developer-empty": { says: "is out of developer", step: "supply" },
  "developer-low": { says: "is low on developer", soft: true, step: "supplySoon" },
  "fuser-over-temp": { says: "reports a problem with its heating unit", step: "powerCycle" },
  "fuser-under-temp": { says: "reports a problem with its heating unit", step: "powerCycle" },
  "spool-area-full": { says: "has run out of memory for print jobs", step: "powerCycle" },
  "attention-needed": { says: "needs someone to look at it", step: "panel" },
  "other-error": { says: "reports an error", step: "panel" },
  other: { says: "reports a problem it does not describe", step: "panel" },
  shutdown: { says: "is switched off or shutting down", step: "power" },
  "timed-out": { says: "is not answering", step: "power" },
  "stopped-partly": { says: "has partly stopped", step: "panel" },
  "cups-missing-filter": { says: "has missing printer software on this computer", soft: true, step: "readd", computer: true },
  "cups-insecure-filter": { says: "has printer software on this computer with wrong file permissions", soft: true, step: "readd", computer: true },
};

// Said while things are working normally; not a problem.
const QUIET = /^(none|cups-waiting-for-job-completed|cups-remote-|connecting-to-device|moving-to-paused|stopping|wifi-not-configured|identify-printer-requested|hold-new-jobs|deactivated|cups-ipp-|com\.apple\.print\.recoverable)/;

/**
 * One keyword -> { base, level: "problem" | "warning", says, step } or null when it is nothing to
 * act on. An unknown keyword marked as an error is still reported, in the printer's own word.
 */
export function explainReason(keyword) {
  const raw = cleanKeyword(keyword);
  if (!raw) return null;
  const suffix = /-(error|warning|report)$/.exec(raw)?.[1] || null;
  const base = suffix ? raw.slice(0, -suffix.length - 1) : raw;
  if (base === "offline") return { base, level: "problem", says: "is offline", step: "power", offline: true };
  if (QUIET.test(raw) || suffix === "report") return null;
  const known = REASONS[base];
  if (known) return { base, level: suffix === "warning" || (known.soft && suffix !== "error") ? "warning" : "problem", says: known.says, step: known.step, computer: Boolean(known.computer) };
  if (suffix === "error") return { base, level: "problem", says: `reports an error it calls "${base}"`, step: "panel" };
  if (suffix === "warning") return { base, level: "warning", says: `reports a warning it calls "${base}"`, step: "panel" };
  return null;
}

// ---------- the steps --------------------------------------------------------------------------

const QUEUE = {
  win32: "Open the print queue: Settings > Bluetooth & devices > Printers & scanners (on Windows 10: Settings > Devices > Printers & scanners), choose the printer, then Open print queue.",
  darwin: "Open the printer's queue: System Settings > Printers & Scanners, choose the printer, then Printer Queue.",
  linux: "Open the printer's queue: Settings > Printers, choose the printer, then its queue (or open http://localhost:631/printers in a browser).",
};

const steps = (platform) => {
  const os = QUEUE[platform] ? platform : "linux";
  return {
    openQueue: QUEUE[os],
    resume:
      os === "win32"
        ? `${QUEUE.win32} In that window open the Printer menu (the three dots on newer Windows) and make sure "Pause Printing" is not ticked.`
        : os === "darwin"
          ? `${QUEUE.darwin} If the toolbar shows a Resume button, the printer is paused: click it.`
          : `${QUEUE.linux} Choose Resume (or "Resume Printer").`,
    offlineFlag: `${QUEUE.win32} In that window open the Printer menu (the three dots on newer Windows) and make sure "Use Printer Offline" is not ticked.`,
    restartSpooler:
      "Restart Windows' print service: click Start, type services, open Services, find Print Spooler, right-click it and choose Start (or Restart). Restarting the computer does the same.",
    spoolerDisabled:
      "The print service is switched off on purpose. In Services, double-click Print Spooler, set Startup type to Automatic, click Apply, then Start. On a work computer, ask your IT person first: it is sometimes turned off for security.",
    power: "Check the printer itself: is it switched on, with no error on its screen or blinking lights? Press a button to wake it up.",
    powerCycle: "Switch the printer off, wait 30 seconds, and switch it on again. Give it a minute or two to rejoin the network.",
    sameWifi:
      "Make sure the printer and this computer are on the same network: the same Wi-Fi name, and not a guest network (guest networks usually keep devices from seeing each other). The printer's screen or its network report page shows which Wi-Fi it joined.",
    printerWifi: "If the printer lost its Wi-Fi connection (new router, new Wi-Fi password), join it to the Wi-Fi again from the printer's own screen or the maker's app.",
    readd:
      os === "win32"
        ? "Remove the printer and add it again: Settings > Bluetooth & devices > Printers & scanners, choose the printer, Remove. Then Add device and pick it from the list."
        : os === "darwin"
          ? "Remove the printer and add it again: System Settings > Printers & Scanners, choose the printer, Remove Printer. Then Add Printer, Scanner or Fax and pick it from the list."
          : "Remove the printer and add it again in Settings > Printers.",
    add:
      os === "win32"
        ? "Add the printer: Settings > Bluetooth & devices > Printers & scanners > Add device, then pick it from the list."
        : os === "darwin"
          ? "Add the printer: System Settings > Printers & Scanners > Add Printer, Scanner or Fax, then pick it from the list."
          : "Add the printer in Settings > Printers > Add Printer.",
    reserve: "To stop this from coming back, give the printer a fixed address: in your router's settings this is called a DHCP reservation or \"always use this address\".",
    vpnOff: "Turn the VPN off and print again. If you need the VPN on while printing, look in the VPN app for a setting called \"allow local network access\" or \"LAN access\".",
    usbCable: "Check the USB cable at both ends, try a different USB port on the computer, and plug the printer straight into the computer, not through a hub.",
    paper: "Load paper, push the tray all the way in, and set the paper guides snug against the stack.",
    jam: "Clear the paper jam: open the covers the printer's screen or manual points to, pull the paper out gently in the direction it travels, and check for torn scraps.",
    tray: "Take the paper tray out and push it back in until it clicks.",
    output: "Take the printed pages out of the output tray.",
    cover: "Close every cover and door on the printer firmly, including the scanner lid and the back cover.",
    supply: "Replace the empty ink or toner cartridge (or the part the printer's screen names).",
    supplySoon: "Have a replacement cartridge ready. Printers often keep printing for a while after the first low warning.",
    service: "Look up the message on the printer's screen in the maker's support pages: this one usually needs a part replaced or a service visit.",
    panel: "Look at the printer's screen or lights: it is asking for something. The maker's support site explains each message and blink pattern.",
    cancelJobs:
      os === "win32"
        ? `${QUEUE.win32} Cancel the oldest job (or choose Cancel all), then print again.`
        : `${QUEUE[os]} Delete the oldest job (the x next to it), then print again.`,
    restartComputer: "If a job will not go away, restart the computer and the printer, then print again.",
    setDefault:
      os === "win32"
        ? "Make your real printer the default: Settings > Bluetooth & devices > Printers & scanners, turn off \"Let Windows manage my default printer\", choose the printer, then Set as default."
        : os === "darwin"
          ? "Make your real printer the default: System Settings > Printers & Scanners, and pick it under Default printer."
          : "Make your real printer the default in Settings > Printers.",
    pickInApp: "When you print, check the printer name at the top of the print window. Pick your real printer there.",
    resetMac:
      "Last resort on a Mac: System Settings > Printers & Scanners, Control-click an empty spot in the printer list and choose Reset Printing System. This removes every printer, so you add yours again afterwards.",
    testPage:
      os === "win32"
        ? "Print a test page: Settings > Bluetooth & devices > Printers & scanners, choose the printer, then Print test page."
        : "Print one page from a simple app (a short text note, for example) to see whether anything comes out.",
    feed: "If the printer starts but no paper comes through, the paper feed is the problem, and the printer often can't tell: take the paper out, fan the stack, load fewer sheets, and wipe the rubber pickup roller with a damp lint-free cloth.",
    appSide: "If one app won't print but others do, the problem is in that app: restart it, or save the document as a PDF and print the PDF.",
    driver: "If pages come out as garbled text or plain letters, the printer was added with the wrong software: remove it and add it again, picking the printer's own name from the list.",
    enable: "Turn the queue back on: remove the printer and add it again, which resets it to accept jobs.",
    again: "Then ask me to check the printer again.",
  };
};

// ---------- helpers ----------------------------------------------------------------------------

const minutes = (sec) => {
  if (sec === null || sec === undefined) return null;
  if (sec < 90) return "about a minute";
  if (sec < 3600) return `${Math.round(sec / 60)} minutes`;
  if (sec < 172800) return `${Math.round(sec / 3600)} hours`;
  return `${Math.round(sec / 86400)} days`;
};

/**
 * A printer's network name as it may be shown, or null. Makers build these names from the
 * printer's hardware address (BRW plus twelve hex digits, for example), so a name with a long run
 * of hex digits is never shown.
 */
export const showHost = (host) => (host && !/[0-9a-f]{6,}/i.test(String(host).replace(/[.:-]/g, "")) ? cleanText(host, 64) || null : null);

/** "the network name "x"" or, when the name must not be shown, "a network name". */
const netName = (host) => (showHost(host) ? `the network name "${showHost(host)}"` : "a network name");

const oldest = (jobs) => jobs.reduce((m, j) => (j.ageSec !== null && j.ageSec > m ? j.ageSec : m), 0);

export const displayName = (p) => (p ? cleanText(p.label || p.name, 80) || "the printer" : "the printer");

const uniq = (list) => [...new Set(list.filter(Boolean))];

// ---------- the diagnosis ----------------------------------------------------------------------

export function diagnose(f) {
  const S = steps(f.platform);
  const findings = [];
  const add = (level, area, text) => findings.push({ level, area, text });
  const sys = f.system || {};
  const sel = f.selection || {};
  const p = f.target;
  const announced = f.network?.announced || [];
  const done = (code, title, stepList) => ({ verdict: { code, title }, findings, steps: uniq(stepList) });

  // ----- no print system, no printers, or no way to tell which printer is meant -----
  if (sys.system === "windows" && sys.available && sys.serviceRunning === false) {
    add("problem", "computer", `Windows' print service (the "Print Spooler") is not running${sys.serviceDisabled ? ", and it is switched off (disabled)" : ""}. Nothing can print from this computer until it runs, and the printer list looks empty.`);
    return done("spooler_stopped", "Windows' print service is not running, so nothing can print.", sys.serviceDisabled ? [S.spoolerDisabled, S.again] : [S.restartSpooler, S.again]);
  }
  if (!sys.available) {
    add("problem", "computer", sys.system === "cups" ? "This computer's print system (CUPS) is not running or not installed, so no printer can be used from it." : "I could not read this computer's print system.");
    return done(
      "no_system",
      "This computer's print system is not available.",
      f.platform === "linux" ? ["Install or start the print system: on most Linux systems, install the \"cups\" package and start the cups service.", S.again] : ["Restart the computer.", S.again],
    );
  }
  if (sys.listUnreadable) {
    const seen = announced.length ? ` I can see ${announced.length === 1 ? "one printer" : `${announced.length} printers`} announcing ${announced.length === 1 ? "itself" : "themselves"} on your network: ${announced.map((a) => a.instance).join(", ")}.` : "";
    add("warning", "computer", `I could not read this computer's printer list: Windows did not answer when I asked${sys.serviceRunning === true ? ", although its print service is running" : ""}.${seen}`);
    return done("list_unreadable", "I could not read this computer's printer list, so I can't tell yet what is wrong.", [
      "Restart the computer.",
      S.again,
      "Meanwhile, Settings > Bluetooth & devices > Printers & scanners shows the printers set up on this computer and whether each one is ready.",
    ]);
  }
  const found = announced.length ? ` I can see ${announced.length === 1 ? "one printer" : `${announced.length} printers`} announcing ${announced.length === 1 ? "itself" : "themselves"} on your network: ${announced.map((a) => a.instance).join(", ")}.` : "";
  if (sel.problem === "no_printers" || sel.problem === "only_virtual") {
    const only = sel.problem === "only_virtual" ? ` The printers it lists (${sel.candidates.join(", ")}) save a file or send a fax: none of them puts ink on paper.` : "";
    add("problem", "computer", `No real printer is set up on this computer.${only}${found}`);
    const how = announced.length ? [S.add] : [S.power, S.sameWifi, S.add, "For a printer on a USB cable: plug it in and switch it on, and the computer normally adds it by itself within a minute."];
    return done("no_printers", "No printer is set up on this computer.", [...how, S.again]);
  }
  if (sel.problem === "not_found") {
    add("problem", "computer", `I can't find a printer called "${sel.asked}" on this computer.${sel.candidates.length ? ` The printers set up here are: ${sel.candidates.join(", ")}.` : " No real printer is set up here."}${found}`);
    return done("not_found", `There is no printer called "${sel.asked}" on this computer.`, ["Tell me which of the printers above to check.", announced.length ? S.add : null]);
  }
  if (sel.problem === "choose") {
    add("note", "computer", `${sel.asked ? `More than one printer matches "${sel.asked}"` : "More than one printer is set up here and none is the default"}: ${sel.candidates.join(", ")}.`);
    return done("choose", "Tell me which printer to check.", ["Tell me the name of the printer that won't print, and I will check that one."]);
  }
  if (!p) return done("no_printers", "No printer is set up on this computer.", [S.add]);

  // ----- one printer -----
  const name = displayName(p);
  const loc = f.location;
  const dev = f.device;
  const jobs = p.jobs || [];
  const sysReasons = (p.reasons || []).map(explainReason).filter(Boolean);
  const devReasons = dev?.answered ? (dev.reasons || []).map(explainReason).filter(Boolean) : [];
  // Windows sets its "offline" mark by itself when it loses a printer, and people set it by hand.
  const systemSaysOffline = Boolean(p.offlineFlag) || sysReasons.some((r) => r.offline);
  const reached = Boolean(dev?.answered || loc?.answered);
  const out = []; // step keys/texts, in order
  // The headline. A definite cause (3) is never replaced; a likely cause (2) or a warning (1)
  // gives way to anything stronger found later. Among equals, the first one found stays.
  let verdict = null;
  let rank = 0;
  const settle = (code, title, weight = 3) => {
    if (weight > rank) {
      verdict = { code, title };
      rank = weight;
    }
  };
  const causeFound = () => rank >= 3;

  if (p.virtual) {
    add("note", "computer", `"${name}" is not a real printer: it saves a file (or sends a fax) instead of putting ink on paper.`);
    settle("virtual", `"${name}" does not print on paper.`);
    out.push(S.pickInApp);
  }

  // 1. The queue on this computer is held back.
  if (p.paused) {
    add("problem", "computer", `The queue for "${name}" on this computer is paused, so jobs wait and nothing is sent to the printer.${jobs.length ? ` ${jobs.length === 1 ? "One job is" : `${jobs.length} jobs are`} waiting.` : ""}`);
    settle("paused", `Printing to "${name}" is paused on this computer.`);
    out.push(S.resume);
  }
  if (p.accepting === false) {
    add("problem", "computer", `The queue for "${name}" is set to refuse new jobs.`);
    settle("not_accepting", `The queue for "${name}" refuses new jobs.`);
    out.push(S.enable);
  }

  // 2. Can the printer be reached?
  if (p.kind === "network" && loc) {
    if (loc.publicAddress) {
      add("warning", "network", `This computer sends jobs for "${name}" to an address on the internet, not inside your home. I only check printers at home, so I did not contact it.`);
      settle("public_address", `"${name}" points at an address outside your home network.`);
      out.push("If this is a work or cloud printer, ask whoever runs it. If it should be the printer next to you, remove it and add it again.", S.readd);
    } else if (loc.addressChanged) {
      if (loc.nameStillUsed) {
        // The printer still goes by that name; it is this computer that can't look it up.
        add("problem", "network", `This computer looks for "${name}" under ${netName(p.host)} and can't look that name up right now, although the printer is on and announcing itself on your network at ${loc.newAddress}.`);
        settle("name_lookup", `This computer can't find "${name}" by its network name, although the printer is on.`);
        out.push("Restart this computer: that clears a stuck name lookup.", S.readd);
      } else {
        const was = loc.hostIsName ? `under ${netName(p.host)}, and nothing answers to that name any more` : `at ${loc.queueAddress}, and nothing answers there any more`;
        add("problem", "network", `The printer has moved. This computer looks for "${name}" ${was}. But the printer is on and announcing itself on your network at ${loc.newAddress}. ${loc.hostIsName ? "A printer gets a new name when it is reset or joins the network a different way (Wi-Fi instead of a cable, for example)." : "Routers sometimes hand a printer a new address after a restart."}`);
        settle("address_changed", `"${name}" has a new address on your network, and this computer still uses the old one.`);
        out.push(S.readd, loc.hostIsName ? null : S.reserve);
      }
    } else if (loc.answered === false) {
      const ip = loc.address || loc.queueAddress;
      const where = `${ip}${loc.hostIsName && showHost(p.host) ? ` ("${showHost(p.host)}")` : ""}`;
      if (f.network?.viaVpn) {
        add("problem", "network", `"${name}" does not answer at ${where}, and a VPN is on (${(f.network.vpnIfaces || []).join(", ") || "active"}). A VPN usually cuts this computer off from devices at home, printers included.`);
        settle("vpn", `A VPN is on, and "${name}" can't be reached through it.`);
        out.push(S.vpnOff, S.power);
      } else if (loc.sameNetwork === false) {
        add("problem", "network", `"${name}" does not answer at ${where}, and that address is not on the network this computer is using right now. Either the computer or the printer is on a different network (a guest Wi-Fi, a second router, or another place).`);
        settle("other_network", `"${name}" is on a different network than this computer.`);
        out.push(S.sameWifi, S.power, S.printerWifi, S.readd);
      } else {
        add("problem", "network", `"${name}" does not answer at ${where}. It is switched off, asleep so deeply it dropped off the network, or no longer connected to your Wi-Fi or cable.`);
        settle("unreachable", `"${name}" can't be reached: it is off, asleep, or not on the network.`);
        out.push(S.power, S.powerCycle, S.printerWifi, S.sameWifi);
      }
    } else if (loc.hostIsName && loc.nameFound === false && !loc.address) {
      add("problem", "network", `This computer looks for "${name}" under ${netName(p.host)}, which it can't find, and I don't see the printer announcing itself either. It is switched off, not on your network, or was renamed.`);
      settle(f.network?.viaVpn ? "vpn" : "unreachable", f.network?.viaVpn ? `A VPN is on, and "${name}" can't be found through it.` : `"${name}" can't be found on the network.`);
      out.push(f.network?.viaVpn ? S.vpnOff : null, S.power, S.powerCycle, S.printerWifi, S.readd);
    } else if (!loc.address) {
      // The queue finds its printer by announcement (or Windows keeps the address to itself), and
      // nothing matching it answered my own search.
      const level = systemSaysOffline ? "problem" : "warning";
      add(
        level,
        "network",
        `I could not find "${name}" announcing itself on your network right now${f.network?.viaVpn ? ", and a VPN is on, which usually hides home devices" : ""}. ${systemSaysOffline ? "This computer also lists it as offline. " : ""}It may be off, asleep, or on a different network. (Some printers don't answer this kind of search, so this alone is not proof.)`,
      );
      if (systemSaysOffline) settle(f.network?.viaVpn ? "vpn" : "unreachable", f.network?.viaVpn ? `A VPN is on, and "${name}" can't be found through it.` : `"${name}" can't be found on the network.`);
      else settle("warning_not_seen", `I could not find "${name}" on the network, so I can't confirm it is ready.`, 2);
      out.push(f.network?.viaVpn ? S.vpnOff : null, S.power, S.sameWifi, systemSaysOffline ? S.powerCycle : null, systemSaysOffline ? S.printerWifi : null);
    } else if (loc.answered) {
      add("ok", "network", `"${name}" is on the network and answers at ${loc.address}.`);
      if (f.network?.viaVpn) add("note", "network", "A VPN is on, but the printer can still be reached.");
    }
  }

  // 3. The computer says "offline" while the printer answers (or it is on a cable).
  if (systemSaysOffline && !causeFound()) {
    if (p.kind === "network" && reached) {
      add("problem", "computer", `This computer lists "${name}" as offline and holds its jobs back, but the printer itself is on and answering. The computer's own "offline" mark is wrong.`);
      settle("offline_but_answers", `This computer thinks "${name}" is offline, but the printer is on.`);
      out.push(f.platform === "win32" ? S.offlineFlag : S.resume, f.platform === "win32" ? S.restartSpooler : null, S.readd);
    } else if (p.kind === "usb") {
      add("problem", "computer", `This computer can't see "${name}" on its USB cable: it lists the printer as offline.`);
      settle("usb_offline", `This computer can't see "${name}" on its USB cable.`);
      out.push(S.power, S.usbCable, S.powerCycle, f.platform === "win32" ? S.offlineFlag : null);
    } else if (p.kind !== "network") {
      add("problem", "computer", `This computer lists "${name}" as offline.`);
      settle("unreachable", `This computer lists "${name}" as offline.`);
      out.push(S.power, S.powerCycle, f.platform === "win32" ? S.offlineFlag : null, S.readd);
    }
  }

  // 4. What the printer says about itself (asked directly when it is on the network).
  // The printer's own answer is fresher than the computer's copy of it; trouble with the printer
  // software on this computer is only ever known to the computer.
  const said = dev?.answered ? [...devReasons.filter((r) => !r.offline), ...sysReasons.filter((r) => r.computer)] : sysReasons.filter((r) => !r.offline);
  const from = dev?.answered ? "The printer" : "This computer says the printer";
  const problems = said.filter((r) => r.level === "problem");
  const warnings = said.filter((r) => r.level === "warning");
  for (const r of problems) {
    add("problem", r.computer ? "computer" : "printer", r.computer ? `"${name}" ${r.says}.` : `${from} ${r.says}.`);
    out.push(S[r.step]);
  }
  if (problems.length) settle("device_error", problems.length === 1 ? `The printer ${problems[0].says}.` : "The printer needs attention before it can print.");
  if (dev?.answered && dev.state === 5 && !problems.length) {
    add("problem", "printer", "The printer says it has stopped, without saying why.");
    settle("device_error", "The printer says it has stopped.");
    out.push(S.panel, S.powerCycle);
  }
  if (dev?.answered && dev.accepting === false) {
    add("warning", "printer", "The printer says it is not accepting jobs right now.");
    out.push(S.panel);
  }

  // 5. Jobs that are not moving.
  const printingNow = dev?.answered && dev.state === 4;
  const age = oldest(jobs);
  const failed = jobs.filter((j) => j.error).length;
  const after = []; // steps that only make sense once the cause above is fixed
  if (jobs.length) {
    const stuck = failed > 0 || (age >= LIMITS.stuckJobSec && !printingNow);
    const waiting =
      jobs.length === 1
        ? `One job ${age ? `has been waiting for "${name}" for ${minutes(age)}` : `is waiting for "${name}"`}`
        : `${jobs.length} jobs are waiting for "${name}"${age ? `; the oldest for ${minutes(age)}` : ""}`;
    if (causeFound()) {
      // Something above already explains why nothing prints; the jobs are waiting on that.
      if (!p.paused) add("note", "computer", `${waiting}.`);
      after.push(`Once that is fixed, the waiting job${jobs.length === 1 ? " should print by itself" : "s should print by themselves"}. If not: ${S.cancelJobs}`);
    } else if (stuck) {
      add("problem", "computer", `${waiting}${failed ? `, and ${failed === 1 ? "one is" : `${failed} are`} marked as failed` : ""}. A job stuck at the front holds back everything behind it.`);
      settle("stuck_job", `A print job is stuck in the queue for "${name}".`);
      out.push(S.cancelJobs, S.restartComputer);
    } else {
      add("note", "computer", `${waiting}${printingNow ? ", and the printer says it is printing" : ""}.`);
    }
  }

  // 6. Print jobs going to something that is not a printer.
  const def = (sys.printers || []).find((x) => x.isDefault);
  if (def && def.virtual && !p.virtual) {
    add("warning", "computer", `The default printer on this computer is "${displayName(def)}", which saves a file instead of printing. Anything printed without picking a printer goes there, not to "${name}".`);
    settle("default_virtual", `Print jobs are going to "${displayName(def)}", not to your printer.`, 2.5);
    out.push(S.setDefault, S.pickInApp);
  }

  // 7. Warnings: supplies and software.
  for (const r of warnings) {
    add("warning", r.computer ? "computer" : "printer", r.computer ? `"${name}" ${r.says}.` : `${from} ${r.says}.`);
    out.push(S[r.step]);
  }
  const markers = (dev?.answered && dev.markers?.length ? dev.markers : p.markers) || [];
  const known = markers.filter((m) => m.level !== null);
  const low = known.filter((m) => m.level <= m.low);
  if (known.length) {
    const list = known.map((m) => `${m.label} ${m.level}%`).join(", ");
    if (low.length) {
      add("warning", "supplies", `Running low: ${low.map((m) => `${m.label} ${m.level}%`).join(", ")}. (All levels: ${list}. These are the printer's own estimates.)`);
      out.push(low.some((m) => m.level === 0) ? S.supply : S.supplySoon);
    } else add("ok", "supplies", `Ink or toner: ${list} (the printer's own estimate).`);
  }
  if (warnings.length || low.length) settle("warning", warnings.length ? `"${name}" can print, but ${warnings[0].says.replace(/^(is|has) /, (m) => (m === "is " ? "it is " : "it has "))}.` : `"${name}" can print, but ink or toner is running low.`, 1);
  if (p.genericDriver) {
    add("note", "computer", `"${name}" uses a basic, generic printer driver (${p.driver}). That works for plain pages, but can print garbled text or miss features.`);
    out.push(S.driver);
  }

  // 8. Good news and limits.
  if (dev?.answered && !problems.length && dev.state !== 5) {
    const state = dev.state === 4 ? "busy printing" : "ready";
    add("ok", "printer", `The printer says it is ${state}${dev.accepting === false ? "" : " and accepting jobs"}${dev.alert?.some((a) => /sleep/i.test(a)) ? " (it is asleep, and wakes up when a job arrives)" : ""}.`);
  } else if (p.kind === "network" && loc?.answered && dev && !dev.answered) {
    add("note", "printer", dev.error === "needs-password" ? "The printer is on, but it wants a password before it tells its status, so I could not read paper and ink." : "The printer is on, but it does not answer status questions the standard way (IPP), so I could not read paper and ink.");
  }
  if (p.kind === "usb" && !p.virtual) add("note", "printer", "This printer is on a USB cable. I can only see what the computer knows about it, not the printer's own paper and ink sensors.");
  if (p.kind === "shared") add("note", "printer", `This printer is shared by another computer${showHost(p.host) ? ` ("${showHost(p.host)}")` : ""}. That computer must be on, and I can only check this computer's side.`);
  if (!jobs.length && !p.paused) add("ok", "computer", "Nothing is waiting in the queue on this computer.");
  if (sel.how === "only" || sel.how === "default") {
    const others = (sys.printers || []).filter((x) => !x.virtual && x !== p).length;
    if (others) add("note", "computer", `I checked "${name}" because it is the default printer. ${others === 1 ? "One other printer is" : `${others} other printers are`} set up here: name one and I will check it.`);
  }

  if (!verdict) {
    const confirmed = dev?.answered;
    settle("healthy", confirmed ? `"${name}" is ready: the printer says so, and nothing is stuck on this computer.` : `Nothing looks wrong with "${name}" from this computer's side.`);
    out.push(S.testPage, S.pickInApp, S.feed, S.appSide);
    if (f.platform === "darwin") out.push(S.resetMac);
  } else {
    out.push(...after);
    if (!["warning", "virtual", "default_virtual"].includes(verdict.code)) out.push(S.again);
  }
  return { verdict, findings, steps: uniq(out) };
}
