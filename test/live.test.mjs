// Runs against the real system the tests are on (Linux, macOS and Windows in CI): its real print
// system and its real network. A computer with no printers must give a clean answer, not an
// error. Printers themselves are not contacted from here: the two functions that do that are
// replaced, so running the tests never talks to somebody's printer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { getSystem, gatherCheck, gatherList } from "../src/lib/gather.js";
import { diagnose } from "../src/lib/diagnose.js";
import { renderCheck, renderList } from "../src/lib/report.js";
import { programPath } from "../src/lib/run.js";

const noContact = {
  probe: async (ip, ports) => ({ ip, probes: ports.map((port) => ({ port, answered: false, state: "not tried", ms: null })), answered: false }),
  ask: async () => ({ asked: false, answered: false, error: "not tried" }),
  mdns: { timeoutMs: 900 },
};

test("this computer's print system is read without failing", async () => {
  const sys = await getSystem();
  assert.equal(typeof sys.available, "boolean");
  assert.ok(Array.isArray(sys.printers));
  assert.ok(["cups", "windows", "none"].includes(sys.system));
  if (process.platform === "win32") {
    assert.ok(programPath("powershell"), "Windows PowerShell is where it is expected");
    assert.equal(sys.available, true, "the script ran and its output was read");
    assert.equal(typeof sys.serviceRunning, "boolean");
  }
  for (const p of sys.printers) {
    assert.equal(typeof p.name, "string");
    assert.ok(["network", "usb", "virtual", "shared", "cable", "bluetooth", "unknown"].includes(p.kind), `${p.name}: ${p.kind}`);
    assert.ok(Array.isArray(p.jobs) && Array.isArray(p.reasons) && Array.isArray(p.markers));
  }
});

test("the printer list for this computer", async () => {
  const text = renderList(await gatherList(noContact));
  assert.match(text, /^Printer Doctor: printers \((Linux|Mac|Windows); took (\d+ s|under a second)\)/);
  assert.match(text, /Found on your network, not set up on this computer/);
});

test("a check on this computer gives a verdict whatever is (or is not) set up", async () => {
  const f = await gatherCheck("", noContact);
  const d = diagnose(f);
  assert.ok(d.verdict.code && d.verdict.title);
  const text = renderCheck(f);
  assert.match(text, /^Printer Doctor: /);
  assert.match(text, /\nVerdict: .+\n/);
  assert.match(text, /\nDetails \(/);
  // And asking for a printer that does not exist is an answer, not an error.
  const missing = diagnose(await gatherCheck("no-such-printer-zzzz", noContact));
  assert.ok(["not_found", "no_printers", "no_system", "spooler_stopped"].includes(missing.verdict.code), missing.verdict.code);
});

function mcp(messages) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../src/index.js", import.meta.url))], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    let out = "";
    const replies = new Map();
    child.stdout.on("data", (d) => {
      out += d;
      let i;
      while ((i = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, i);
        out = out.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined) replies.set(msg.id, msg);
        if (replies.size === messages.filter((m) => m.id !== undefined).length) {
          child.kill();
          resolve(replies);
        }
      }
    });
    child.on("error", reject);
    setTimeout(() => {
      child.kill();
      reject(new Error("MCP server did not answer in time"));
    }, 90000).unref();
    for (const m of messages) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  });
}

test("the MCP server lists its two read-only tools and answers calls", async () => {
  const r = await mcp([
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "tools/call", params: { name: "find_printers", arguments: {} } },
    // A name no printer has: the answer comes from the print system alone, and no printer is contacted.
    { id: 4, method: "tools/call", params: { name: "check_printer", arguments: { printer: "no-such-printer-zzzz" } } },
    { id: 5, method: "tools/call", params: { name: "print_something", arguments: {} } },
  ]);
  assert.equal(r.get(1).result.serverInfo.name, "printer-doctor");
  const tools = r.get(2).result.tools;
  assert.deepEqual(tools.map((t) => t.name), ["find_printers", "check_printer"]);
  assert.ok(tools.every((t) => t.annotations.readOnlyHint === true && t.annotations.openWorldHint === false));
  assert.match(r.get(3).result.content[0].text, /^Printer Doctor: printers/);
  assert.match(r.get(4).result.content[0].text, /^Printer Doctor: printer check/);
  assert.equal(r.get(5).result.isError, true);
});
