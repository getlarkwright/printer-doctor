// Finds printers that announce themselves on the home network (the way AirPrint and most
// modern printers do), with mDNS / DNS-SD (RFC 6762 and 6763) in plain JavaScript.
//
// One short question is sent to the standard mDNS group address, which only reaches devices on
// the same home network, and the answers are collected for a couple of seconds. The question
// goes out thrice over: once the standard way (printers answer to the whole group, which is what a
// real Brother printer was seen to do), and once from a temporary port asking for a direct reply
// (which gets through firewalls that drop group traffic).
import dgram from "node:dgram";

import { isPrivateAddress, isLoopback } from "./net.js";
import { cleanText, cleanOrNull } from "./text.js";

/** The standard mDNS group address. Not a host: every device on the local network listens on it. */
export const MDNS_GROUP = "224.0.0.251";
export const MDNS_PORT = 5353;

/** The ways a printer can announce itself, best first. */
export const SERVICES = [
  { type: "ipps", labels: ["_ipps", "_tcp", "local"] },
  { type: "ipp", labels: ["_ipp", "_tcp", "local"] },
  { type: "raw", labels: ["_pdl-datastream", "_tcp", "local"] },
  { type: "lpd", labels: ["_printer", "_tcp", "local"] },
];

const TYPE = { A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33 };

// ---------- wire format ------------------------------------------------------------------------

function encodeName(labels) {
  const parts = [];
  for (const label of labels) {
    const b = Buffer.from(label, "utf8");
    if (!b.length || b.length > 63) throw new Error("bad label");
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/**
 * A query for the given [{ labels, type }] questions. `direct` asks for the reply to come
 * straight back to the sender instead of to the whole group.
 */
export function encodeQuery(questions, { direct = true } = {}) {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(questions.length, 4);
  const parts = [head];
  for (const q of questions) {
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(TYPE[q.type], 0);
    tail.writeUInt16BE(direct ? 0x8001 : 0x0001, 2); // class IN, with or without the "reply directly to me" bit
    parts.push(encodeName(q.labels), tail);
  }
  return Buffer.concat(parts);
}

/**
 * Reads a name at pos. Names can point back into the message to save space; the limits on jumps
 * and on total length make sure a name that points at itself ends in an error, not a loop.
 */
function readName(buf, start) {
  const labels = [];
  let pos = start;
  let end = null;
  let jumps = 0;
  let total = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error("name runs past the end");
    const len = buf[pos];
    if (len === 0) {
      pos += 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw new Error("pointer runs past the end");
      const target = ((len & 0x3f) << 8) | buf[pos + 1];
      if (end === null) end = pos + 2;
      if (target >= pos || ++jumps > 32) throw new Error("bad name pointer");
      pos = target;
      continue;
    }
    if (len & 0xc0) throw new Error("bad label");
    if (pos + 1 + len > buf.length) throw new Error("label runs past the end");
    total += len + 1;
    if (total > 255) throw new Error("name too long");
    labels.push(buf.toString("utf8", pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return [labels, end ?? pos];
}

function readTxt(raw) {
  const out = Object.create(null);
  let pos = 0;
  while (pos < raw.length) {
    const len = raw[pos];
    if (pos + 1 + len > raw.length) break;
    const s = raw.toString("utf8", pos + 1, pos + 1 + len);
    pos += 1 + len;
    const eq = s.indexOf("=");
    if (eq > 0) out[s.slice(0, eq).toLowerCase()] = s.slice(eq + 1);
  }
  return out;
}

const v6 = (raw) => {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(raw.readUInt16BE(i).toString(16));
  return groups.join(":");
};

/**
 * One mDNS message -> { response, records: [{ name: [labels], type, ... }] }. Record types this
 * tool has no use for are skipped. Throws on a message that is cut off or malformed.
 */
export function decodeMessage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) throw new Error("message too short");
  const response = (buf[2] & 0x80) !== 0;
  const questions = buf.readUInt16BE(4);
  const total = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  if (questions > 64 || total > 512) throw new Error("too many records");
  let pos = 12;
  for (let i = 0; i < questions; i++) {
    pos = readName(buf, pos)[1] + 4;
    if (pos > buf.length) throw new Error("question runs past the end");
  }
  const records = [];
  for (let i = 0; i < total; i++) {
    const [name, after] = readName(buf, pos);
    if (after + 10 > buf.length) throw new Error("record runs past the end");
    const type = buf.readUInt16BE(after);
    const len = buf.readUInt16BE(after + 8);
    const start = after + 10;
    const end = start + len;
    if (end > buf.length) throw new Error("record data runs past the end");
    pos = end;
    if (type === TYPE.PTR) records.push({ name, type: "PTR", target: readName(buf, start)[0] });
    else if (type === TYPE.SRV && len >= 7) records.push({ name, type: "SRV", port: buf.readUInt16BE(start + 4), target: readName(buf, start + 6)[0] });
    else if (type === TYPE.TXT) records.push({ name, type: "TXT", txt: readTxt(buf.subarray(start, end)) });
    else if (type === TYPE.A && len === 4) records.push({ name, type: "A", address: [...buf.subarray(start, end)].join(".") });
    else if (type === TYPE.AAAA && len === 16) records.push({ name, type: "AAAA", address: v6(buf.subarray(start, end)) });
  }
  return { response, records };
}

// ---------- putting the answers together -------------------------------------------------------

/** The IPP path a printer announces ("ipp/print"), only if it is a plain path; otherwise null. */
const safePath = (rp) => {
  const p = `/${String(rp || "").replace(/^\/+/, "")}`;
  return p.length > 1 && /^[A-Za-z0-9._~/-]{2,64}$/.test(p) && !p.includes("..") ? p : null;
};

const key = (labels) => labels.join("\u0000").toLowerCase();

/**
 * Collects records from many replies and turns them into a list of printers:
 * [{ instance, host, addresses, services: [{ type, port, path }], model, uuid }]
 */
export class Announcements {
  /**
   * allowLoopback is for tests that run a pretend printer on this computer. Normally an
   * announcement that claims a printer lives at this computer's own address is not believed:
   * a device on the network must not be able to point this tool at the computer itself.
   */
  constructor({ allowLoopback = false } = {}) {
    this.allowLoopback = allowLoopback;
    this.instances = new Map(); // key(instance labels) -> { labels, type, srv, txt }
    this.hosts = new Map(); // key(host labels) -> Set(address)
    this.sources = new Map(); // key(instance labels) -> address the reply came from
  }

  add(records, from = null) {
    for (const r of records) {
      if (r.type === "PTR") {
        const service = SERVICES.find((s) => key(s.labels) === key(r.name));
        if (!service || r.target.length !== service.labels.length + 1) continue;
        this.#instance(r.target, service.type);
      } else if (r.type === "SRV" || r.type === "TXT") {
        const service = SERVICES.find((s) => key(s.labels) === key(r.name.slice(1)));
        if (!service) continue;
        const inst = this.#instance(r.name, service.type);
        if (r.type === "SRV") {
          inst.srv = { port: r.port, host: r.target };
          if (from && (this.allowLoopback || !isLoopback(from))) this.sources.set(key(r.name), from);
        } else inst.txt = r.txt;
      } else if (r.type === "A" || r.type === "AAAA") {
        // Only addresses inside a home network are kept; an fe80 address is useless without its interface.
        if (!isPrivateAddress(r.address) || /^fe80/i.test(r.address)) continue;
        if (isLoopback(r.address) && !this.allowLoopback) continue;
        const k = key(r.name);
        if (!this.hosts.has(k)) this.hosts.set(k, new Set());
        this.hosts.get(k).add(r.address);
      }
    }
  }

  #instance(labels, type) {
    const k = key(labels);
    if (!this.instances.has(k)) this.instances.set(k, { labels, type, srv: null, txt: null });
    return this.instances.get(k);
  }

  /** Questions still worth asking: details of instances, and addresses of their hosts. */
  missing() {
    const out = [];
    for (const inst of this.instances.values()) {
      if (!inst.srv) out.push({ labels: inst.labels, type: "SRV" }, { labels: inst.labels, type: "TXT" });
      else if (!this.hosts.has(key(inst.srv.host))) out.push({ labels: inst.srv.host, type: "A" });
    }
    return out;
  }

  printers() {
    const byName = new Map();
    for (const [k, inst] of this.instances) {
      const name = cleanText(inst.labels[0]);
      if (!name) continue;
      const id = name.toLowerCase();
      if (!byName.has(id)) byName.set(id, { instance: name, host: null, addresses: [], services: [], model: null, uuid: null });
      const p = byName.get(id);
      const txt = inst.txt || {};
      if (inst.srv) {
        // Port 0 means "this service is listed but not offered" (RFC 6763, section 6.1).
        if (inst.srv.port > 0) p.services.push({ type: inst.type, port: inst.srv.port, path: safePath(txt.rp) });
        p.host = p.host || cleanText(inst.srv.host.join("."), 255);
        const known = this.hosts.get(key(inst.srv.host));
        const addrs = known ? [...known] : this.sources.has(k) ? [this.sources.get(k)] : [];
        for (const a of addrs) if (!p.addresses.includes(a)) p.addresses.push(a);
      }
      const model = txt.ty || (txt.product ? String(txt.product).replace(/^\(|\)$/g, "") : null) || ([txt.usb_mfg, txt.usb_mdl].filter(Boolean).join(" ") || null);
      p.model = p.model || cleanOrNull(model);
      p.uuid = p.uuid || (/^[0-9a-f-]{8,64}$/i.test(String(txt.uuid || "")) ? String(txt.uuid).toLowerCase() : null);
    }
    const order = SERVICES.map((s) => s.type);
    const list = [...byName.values()];
    for (const p of list) {
      p.addresses.sort((a, b) => Number(a.includes(":")) - Number(b.includes(":"))); // IPv4 first
      p.services.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
    }
    return list.filter((p) => p.services.length).sort((a, b) => a.instance.localeCompare(b.instance));
  }
}

// ---------- asking the network -----------------------------------------------------------------

/**
 * Asks the local network which printers are there and waits a couple of seconds for answers.
 *   localAddresses  this computer's addresses on the home network; the question goes out of each
 *   listen          also listen on the mDNS port for answers sent to the whole group
 *   allowLoopback   believe an announcement that points at this computer itself (tests only)
 * Replies from addresses outside a home network are ignored. Never throws.
 * Resolves with { printers, heard } where heard is the number of devices that answered anything.
 */
export function browse({ localAddresses = [], timeoutMs = 3000, group = MDNS_GROUP, port = MDNS_PORT, listen = true, allowLoopback = false } = {}) {
  const found = new Announcements({ allowLoopback });
  const asked = new Set();
  const responders = new Set();
  const sockets = [];
  let messages = 0;
  let closed = false;
  const services = SERVICES.map((s) => ({ labels: s.labels, type: "PTR" }));
  const locals = (localAddresses.length ? localAddresses : [null]).slice(0, 3);

  // What to do with every packet that arrives. `followUp` sends further questions the same way
  // the first one went: straight to the device, or to the group.
  const onMessage = (followUp) => (buf, rinfo) => {
    if (closed || !isPrivateAddress(rinfo.address) || buf.length > 9000 || ++messages > 3000) return;
    let msg;
    try {
      msg = decodeMessage(buf);
    } catch {
      return; // not a readable mDNS message
    }
    if (!msg.response) return; // other devices' questions (and our own, echoed back)
    responders.add(rinfo.address);
    found.add(msg.records, rinfo.address);
    // Ask for whatever the first answer left out (a printer's port and address often are).
    const more = found.missing().filter((q) => {
      const id = `${q.type}:${key(q.labels)}`;
      if (asked.has(id) || asked.size > 200) return false;
      asked.add(id);
      return true;
    });
    for (let i = 0; i < more.length; i += 8) {
      try {
        followUp(more.slice(i, i + 8), rinfo);
      } catch {
        /* a name that can't be asked about is skipped */
      }
    }
  };

  const tune = (sock, local) => {
    try {
      if (local) sock.setMulticastInterface(local); // out of the home network's interface, not a VPN
      sock.setMulticastTTL(1); // never past the local network
    } catch {
      /* the default interface will do */
    }
  };
  const thrice = (send) => {
    const go = () => {
      if (closed) return;
      try {
        send();
      } catch {
        /* the socket went away */
      }
    };
    go();
    // Again, in case the first one was lost, and once more for a printer that is slow to wake up
    // (on a real Mac a sleeping printer missed the first round and answered a later one).
    setTimeout(go, 700).unref?.();
    setTimeout(go, 1700).unref?.();
  };

  // A temporary port, asking each device to answer directly.
  const direct = (local) =>
    new Promise((resolve) => {
      const sock = dgram.createSocket({ type: "udp4" });
      sockets.push(sock);
      sock.on("error", () => resolve());
      sock.on(
        "message",
        onMessage((qs, rinfo) => sock.send(encodeQuery(qs), rinfo.port, rinfo.address, () => {})),
      );
      const ready = () => {
        tune(sock, local);
        thrice(() => sock.send(encodeQuery(services), port, group, () => {}));
        resolve();
      };
      try {
        if (local) sock.bind(0, local, ready);
        else sock.bind(0, ready);
      } catch {
        resolve();
      }
    });

  // The mDNS port itself, shared with the system's own mDNS service, to hear answers sent to the
  // whole group. If the port can't be shared on this computer, the direct question still works.
  const shared = (local) =>
    new Promise((resolve) => {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      sockets.push(sock);
      sock.on("error", () => resolve());
      sock.on(
        "message",
        onMessage((qs) => sock.send(encodeQuery(qs, { direct: false }), port, group, () => {})),
      );
      try {
        sock.bind(port, () => {
          try {
            if (local) sock.addMembership(group, local);
            else sock.addMembership(group);
          } catch {
            return resolve(); // no group traffic on this interface
          }
          tune(sock, local);
          thrice(() => sock.send(encodeQuery(services, { direct: false }), port, group, () => {}));
          resolve();
        });
      } catch {
        resolve();
      }
    });

  return new Promise((resolve) => {
    Promise.all(locals.flatMap((l) => (listen ? [direct(l), shared(l)] : [direct(l)]))).then(() => {
      setTimeout(() => {
        closed = true;
        for (const s of sockets) {
          try {
            s.close();
          } catch {
            /* already closed or never opened */
          }
        }
        resolve({ printers: found.printers(), heard: responders.size });
      }, timeoutMs);
    });
  });
}
