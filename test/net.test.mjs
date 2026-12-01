// Which addresses count as "at home", and the readers copied from Home Net Doctor that tell
// whether a VPN carries this computer's traffic.
import { test } from "node:test";
import assert from "node:assert/strict";

import { isPrivateAddress, onSameNetwork, getInterfaces, homeAddresses, isVpnName, parseProcRoute, parseNetstatDarwin, parseRoutePrintWin, resolvePrivate, tcpConnect, getRoutes } from "../src/lib/net.js";
import { showHost } from "../src/lib/diagnose.js";
import { fixtureText } from "./helpers.mjs";

// Written as numbers so no real-looking address sits in this file.
const ip = (...parts) => parts.join(".");

test("only addresses inside a home network are ever contacted", () => {
  for (const a of [ip(10, 0, 0, 5), ip(10, 255, 255, 254), ip(172, 16, 0, 1), ip(172, 31, 9, 9), ip(192, 168, 1, 20), "169.254.10.20", "127.0.0.1", "::1", "fe80::1", "fe80::1%en0", "fd12:3456::1", "fc00::1", `::ffff:${ip(192, 168, 1, 20)}`]) {
    assert.equal(isPrivateAddress(a), true, a);
  }
  for (const a of ["192.0.2.1", "198.51.100.7", "203.0.113.9", "1.1.1.1", "8.8.8.8", ip(172, 15, 0, 1), ip(172, 32, 0, 1), ip(192, 169, 1, 1), ip(11, 0, 0, 1), "2606:4700::1111", "::ffff:8.8.8.8", "printer.local", "", null, undefined, "999.1.1.1"]) {
    assert.equal(isPrivateAddress(a), false, String(a));
  }
});

test("is the printer on this computer's own network?", () => {
  const ifs = getInterfaces({
    lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", internal: true }],
    wlan0: [{ address: ip(192, 168, 1, 23), netmask: "255.255.255.0", family: "IPv4", internal: false }],
    utun4: [{ address: ip(10, 8, 0, 2), netmask: "255.255.255.0", family: "IPv4", internal: false }],
  });
  assert.equal(onSameNetwork(ip(192, 168, 1, 50), ifs), true);
  assert.equal(onSameNetwork(ip(192, 168, 2, 50), ifs), false);
  assert.equal(onSameNetwork(ip(10, 8, 0, 9), ifs), false, "a VPN's network is not the home network");
  assert.equal(onSameNetwork("fd00::5", ifs), null);
  assert.equal(onSameNetwork(ip(192, 168, 1, 50), getInterfaces({})), null);
  assert.deepEqual(ifs.tunnels, ["utun4"]);
  assert.deepEqual(homeAddresses(ifs, "wlan0"), [ip(192, 168, 1, 23)], "no loopback, no VPN");
});

test("the interface that leads to the router comes first", () => {
  const ifs = getInterfaces({
    eth0: [{ address: ip(10, 1, 1, 5), netmask: "255.255.255.0", family: "IPv4", internal: false }],
    wlan0: [{ address: ip(192, 168, 1, 23), netmask: "255.255.255.0", family: "IPv4", internal: false }],
    eth1: [{ address: "203.0.113.4", netmask: "255.255.255.0", family: "IPv4", internal: false }],
  });
  assert.deepEqual(homeAddresses(ifs, "wlan0"), [ip(192, 168, 1, 23), ip(10, 1, 1, 5)]);
  assert.deepEqual(homeAddresses(ifs, null), [ip(10, 1, 1, 5), ip(192, 168, 1, 23)]);
});

test("VPN interfaces are recognised by name", () => {
  for (const n of ["utun8", "wg0", "tun0", "tailscale0", "NordLynx", "ProtonVPN", "Cisco AnyConnect"]) assert.ok(isVpnName(n), n);
  for (const n of ["en0", "eth0", "wlan0", "Wi-Fi", "Ethernet 3", "enp6s18"]) assert.ok(!isVpnName(n), n);
});

test("route tables: Linux, macOS behind a VPN, Windows in English and German", () => {
  const linux = parseProcRoute(fixtureText("linux-proc-route.txt"));
  assert.deepEqual(linux[0], { iface: "enp6s18", gateway: "192.0.2.1", metric: 100, split: false });
  assert.equal(parseProcRoute(fixtureText("linux-proc-route-vpn.txt")).find((x) => x.split).iface, "tun0");
  const mac = parseNetstatDarwin(fixtureText("mac-netstat.txt"));
  assert.deepEqual(mac[0], { gateway: null, flags: "UCSg", iface: "utun8", scoped: false, split: false });
  assert.deepEqual(mac[1], { gateway: "192.0.2.1", flags: "UGScIg", iface: "en0", scoped: true, split: false });
  assert.deepEqual(parseRoutePrintWin(fixtureText("win-route-print.txt"))[0], { gateway: "192.0.2.1", ifaceIp: "192.0.2.50", metric: 35, split: false });
  const de = parseRoutePrintWin(fixtureText("win-route-print-de-vpn.txt"));
  assert.deepEqual(de[0], { gateway: null, ifaceIp: "203.0.113.7", metric: 5, split: false });
  assert.equal(de[1].gateway, "192.0.2.1");
});

test("the routes of this very computer can be read", async () => {
  const r = await getRoutes();
  assert.equal(typeof r.viaVpn, "boolean");
  assert.ok(Array.isArray(r.vpnIfaces));
});

test("names are looked up, and only home addresses come back", async () => {
  assert.deepEqual(await resolvePrivate("127.0.0.1"), { addresses: ["127.0.0.1"], publicOnly: false });
  assert.deepEqual(await resolvePrivate("203.0.113.9"), { addresses: [], publicOnly: true });
  const local = await resolvePrivate("localhost");
  assert.ok(local.addresses.length >= 1 && local.addresses.every(isPrivateAddress));
  const none = await resolvePrivate("no-such-printer-name.invalid");
  assert.deepEqual(none.addresses, []);
});

test("a connection attempt reports open, refused, or silence", async () => {
  const net = await import("node:net");
  const server = net.createServer((s) => s.destroy()).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = server.address().port;
  assert.deepEqual((await tcpConnect("127.0.0.1", port)).state, "open");
  await new Promise((r) => server.close(r));
  const closed = await tcpConnect("127.0.0.1", port, 1500);
  assert.equal(closed.state, "refused");
  assert.equal(closed.answered, true, "a refusal still proves the device is there");
});

test("a network name that carries a hardware address is never shown", () => {
  assert.equal(showHost("officejet.local"), '"officejet.local"');
  assert.equal(showHost("printer"), '"printer"');
  assert.equal(showHost("BRW0123456789AB.local"), "its network name");
  assert.equal(showHost("Print0123456789"), "its network name");
  assert.equal(showHost("NPI1A2B3C"), "its network name");
  assert.equal(showHost("HP-00-11-22-33-44-55"), "its network name");
  assert.equal(showHost(null), "its network name");
});
