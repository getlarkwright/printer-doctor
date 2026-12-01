// Network facts about this computer: its addresses, whether a VPN carries its traffic, and
// which addresses belong to a home network. Also the one rule that keeps this tool at home:
// isPrivateAddress(). Nothing outside those ranges is ever contacted.
import os from "node:os";
import fs from "node:fs";
import net from "node:net";
import dns from "node:dns";

import { run } from "./run.js";

const PLATFORM = process.platform;
const now = () => performance.now();

// ---------- which addresses are "at home" -----------------------------------------------------

const v4Parts = (ip) => (net.isIPv4(ip) ? ip.split(".").map(Number) : null);

/**
 * True for addresses that only exist inside a home or office network (or on this computer):
 * 10.x, 172.16 to 172.31, 192.168.x, 169.254.x (self-assigned), 127.x, and the IPv6 equivalents
 * (fc00::/7, fe80::/10, ::1). Everything else is on the internet and is never contacted.
 */
export function isPrivateAddress(ip) {
  const s = String(ip || "").replace(/%.*$/, "");
  const p = v4Parts(s);
  if (p) {
    const [a, b] = p;
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (!net.isIPv6(s)) return false;
  const low = s.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(low);
  if (mapped) return isPrivateAddress(mapped[1]);
  if (low === "::1") return true;
  const first = parseInt(low.split(":")[0] || "0", 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

export const isLoopback = (ip) => /^127\./.test(String(ip)) || ip === "::1" || ip === "localhost";

const toInt = (ip) => {
  const p = v4Parts(ip);
  return p ? ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0 : null;
};

/** Is this IPv4 address inside one of this computer's own networks? null when it can't be told. */
export function onSameNetwork(ip, interfaces) {
  const target = toInt(ip);
  if (target === null) return null;
  const nets = (interfaces?.list || []).filter((a) => a.family === "IPv4" && a.netmask && !isVpnName(a.name));
  if (!nets.length) return null;
  return nets.some((a) => {
    const mask = toInt(a.netmask);
    const mine = toInt(a.address);
    if (mask === null || mine === null) return false;
    return ((target & mask) >>> 0) === ((mine & mask) >>> 0);
  });
}

// ---------- interfaces and VPNs ---------------------------------------------------------------

const VPN_NAME =
  /^(utun|tun|tap|wg|ppp|ipsec|tailscale|zt|nordlynx|proton|mullvad|cscotun|gpd)|vpn|wireguard|tailscale|openvpn|wintun|tap-windows|nordlynx|anyconnect|globalprotect|pangp|zerotier|forti|zscaler|warp/i;

export const isVpnName = (name) => VPN_NAME.test(String(name || ""));

const isGlobalV6 = (a) => !/^(fe80|fc|fd|::1|::$)/i.test(a);

/** Addresses this computer has, without the internal loopback ones. */
export function getInterfaces(ifaces = os.networkInterfaces()) {
  const list = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      if (a.internal) continue;
      list.push({ name, family: a.family === 4 ? "IPv4" : a.family === 6 ? "IPv6" : a.family, address: a.address, netmask: a.netmask || null });
    }
  }
  const v4 = list.filter((a) => a.family === "IPv4");
  const usableV4 = v4.filter((a) => !a.address.startsWith("169.254."));
  // Tunnels that carry a real address. macOS always has a few utun interfaces with only
  // link-local addresses; those are system plumbing, not a VPN someone turned on.
  const tunnels = [...new Set(list.filter((a) => isVpnName(a.name) && (a.family === "IPv4" || isGlobalV6(a.address))).map((a) => a.name))];
  return {
    list,
    hasAny: usableV4.length > 0 || list.some((a) => a.family === "IPv6" && isGlobalV6(a.address)),
    tunnels,
  };
}

/**
 * The addresses of this computer that face a home network: IPv4, private, not a VPN. The one on
 * the interface that leads to the router comes first.
 */
export function homeAddresses(interfaces, routerIface = null) {
  const list = (interfaces?.list || []).filter((a) => a.family === "IPv4" && isPrivateAddress(a.address) && !a.address.startsWith("127.") && !isVpnName(a.name));
  return [...list.filter((a) => a.name === routerIface), ...list.filter((a) => a.name !== routerIface)].map((a) => a.address);
}

// ---------- routes (readers) ------------------------------------------------------------------

const hexToIPv4 = (hex) => {
  const n = parseInt(hex, 16);
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff].join(".");
};

/**
 * Linux /proc/net/route. Returns the default routes (and the two half-routes some VPNs use)
 * lowest metric first: [{ iface, gateway (IPv4 or null), metric, split }].
 */
export function parseProcRoute(text) {
  const out = [];
  for (const line of String(text).split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 8) continue;
    const [iface, dest, gw, flags, , , metric, mask] = f;
    const up = (parseInt(flags, 16) & 0x1) !== 0;
    if (!up) continue;
    const isDefault = dest === "00000000" && mask === "00000000";
    const isSplit = mask === "00000080" && (dest === "00000000" || dest === "00000080");
    if (!isDefault && !isSplit) continue;
    const gateway = gw === "00000000" ? null : hexToIPv4(gw);
    out.push({ iface, gateway, metric: Number(metric) || 0, split: isSplit });
  }
  return out.sort((a, b) => a.metric - b.metric);
}

/**
 * macOS `netstat -rn -f inet`. Returns the default routes (and the 0/1 + 128.0/1 halves some VPNs
 * use) in table order: [{ gateway (IPv4 or null for link#N), flags, iface, scoped, split }].
 * A scoped line (flag I) is a per-interface default; an unscoped one is what traffic actually takes.
 */
export function parseNetstatDarwin(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    const f = line.trim().split(/\s+/);
    const split = f[0] === "0/1" || f[0] === "128.0/1";
    if ((f[0] !== "default" && !split) || f.length < 4) continue;
    const [, gw, flags, iface] = f;
    out.push({ gateway: net.isIPv4(gw) ? gw : null, flags, iface, scoped: flags.includes("I"), split });
  }
  return out;
}

/**
 * Windows `route print -4`. Reads rows by shape, not by heading, so any display language works.
 * Returns active routes for the default route and the VPN halves, lowest metric first:
 * [{ gateway (IPv4 or null when "On-link"), ifaceIp, metric, split }].
 */
export function parseRoutePrintWin(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    // Active rows: destination, mask, gateway, interface address, metric. The gateway can be a
    // translated word of more than one token ("On-link", "Auf Verbindung"). Persistent rows have
    // no interface column, so they fail the five-column test.
    const f = line.trim().split(/\s+/);
    if (f.length < 5) continue;
    const [dest, mask] = f;
    const ifaceIp = f[f.length - 2];
    const metric = f[f.length - 1];
    const gw = f.slice(2, -2).join(" ");
    if (!net.isIPv4(dest) || !net.isIPv4(mask) || !net.isIPv4(ifaceIp) || !/^\d+$/.test(metric)) continue;
    const isDefault = dest === "0.0.0.0" && mask === "0.0.0.0";
    const isSplit = mask === "128.0.0.0" && (dest === "0.0.0.0" || dest === "128.0.0.0");
    if (!isDefault && !isSplit) continue;
    out.push({ gateway: net.isIPv4(gw) ? gw : null, ifaceIp, metric: Number(metric), split: isSplit });
  }
  return out.sort((a, b) => a.metric - b.metric);
}

/**
 * Where traffic leaves this computer: { primaryIface, viaVpn, routerIface, vpnIfaces }.
 * Only used to tell whether a VPN carries the traffic and which interface faces the home router.
 */
export async function getRoutes(interfaces = getInterfaces()) {
  const out = { primaryIface: null, viaVpn: false, routerIface: null, vpnIfaces: interfaces.tunnels };
  try {
    let rows = [];
    if (PLATFORM === "linux") {
      rows = parseProcRoute(fs.readFileSync("/proc/net/route", "utf8"));
    } else if (PLATFORM === "darwin") {
      const r = await run("netstat", ["-rn", "-f", "inet"], { timeoutMs: 8000 });
      rows = parseNetstatDarwin(r.stdout);
      // An unscoped default is what traffic actually takes; put those first.
      rows = [...rows.filter((x) => x.split), ...rows.filter((x) => !x.split && !x.scoped), ...rows.filter((x) => !x.split && x.scoped)];
    } else if (PLATFORM === "win32") {
      const r = await run("route", ["print", "-4"], { timeoutMs: 8000 });
      const byIp = new Map(interfaces.list.filter((a) => a.family === "IPv4").map((a) => [a.address, a.name]));
      rows = parseRoutePrintWin(r.stdout).map((x) => ({ ...x, iface: byIp.get(x.ifaceIp) || x.ifaceIp }));
    }
    const primary = rows.find((x) => x.split) || rows.find((x) => !x.split);
    const phys = rows.find((x) => !x.split && x.gateway && !isVpnName(x.iface));
    out.primaryIface = primary?.iface || null;
    out.routerIface = phys?.iface || null;
  } catch {
    /* without a route table the report simply says nothing about VPNs */
  }
  out.viaVpn = Boolean(out.primaryIface && isVpnName(out.primaryIface));
  if (out.viaVpn && !out.vpnIfaces.includes(out.primaryIface)) out.vpnIfaces = [...out.vpnIfaces, out.primaryIface];
  return out;
}

// ---------- reaching a printer ----------------------------------------------------------------

/** One TCP connection attempt, closed straight away. A refusal still proves the device answered. */
export function tcpConnect(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const t0 = now();
    const sock = net.connect({ host, port });
    const done = (answered, state) => {
      sock.destroy();
      resolve({ port, answered, state, ms: answered ? Math.round(now() - t0) : null });
    };
    sock.setTimeout(timeoutMs, () => done(false, "timeout"));
    sock.once("connect", () => done(true, "open"));
    sock.once("error", (e) => (e.code === "ECONNREFUSED" ? done(true, "refused") : done(false, e.code || "error")));
  });
}

/**
 * Looks a printer's network name up through the system (which also understands .local names on
 * most computers) and returns only private addresses, IPv4 first. Never throws.
 */
export async function resolvePrivate(host) {
  if (net.isIP(host)) return isPrivateAddress(host) ? { addresses: [host], publicOnly: false } : { addresses: [], publicOnly: true };
  try {
    const all = await Promise.race([
      dns.promises.lookup(host, { all: true }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 4000).unref?.()),
    ]);
    const priv = all.filter((a) => isPrivateAddress(a.address) && !/^fe80/i.test(a.address));
    priv.sort((a, b) => a.family - b.family);
    return { addresses: priv.map((a) => a.address), publicOnly: all.length > 0 && priv.length === 0 };
  } catch {
    return { addresses: [], publicOnly: false };
  }
}
