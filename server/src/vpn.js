'use strict';
// VPN and hosting networks (1.39.0; Fox, Dec 31 2026: a player made 15 alts "using a VPN and had 2-3 accounts per IP
// address"; he chose to flag VPN sign-ups). X4BNet's lists (github.com/X4BNet/lists_vpn, MIT licence) give the
// networks of VPN providers (output/vpn) and of data centres and hosting companies (output/datacenter), one CIDR a
// line, for IPv4 and IPv6. They're fetched when the server starts and every REFRESH_HOURS, and kept in
// data/vpn-ranges.txt (out of git and the zips) so a restart without the internet still knows them. kind(ip) says
// 'vpn', 'hosting' or null; security.js flags accounts made from one (rules.security.vpnSignups).
// The lists are made from the networks' owners (ASNs), so they miss some VPNs and name some hosting networks that
// ordinary players come through (iCloud Private Relay, a work proxy): a flag to look at, not proof.
const fs = require('fs'), https = require('https');

const BASE = 'https://raw.githubusercontent.com/X4BNet/lists_vpn/main/output/';
const LISTS = [['vpn', 'vpn/ipv4.txt'], ['vpn', 'vpn/ipv6.txt'], ['hosting', 'datacenter/ipv4.txt'], ['hosting', 'datacenter/ipv6.txt']];
const REFRESH_HOURS = 24, MAX_BYTES = 8 * 1048576;

// An address as a number (IPv4) or a BigInt (IPv6); null if it isn't one.
function v4(s){
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const b = m.slice(1).map(Number);
  return b.every(x => x <= 255) ? ((b[0] * 256 + b[1]) * 256 + b[2]) * 256 + b[3] : null;
}
function v6(s){
  if (!/^[0-9a-f:]+$/i.test(s) || s.split('::').length > 2) return null;
  const [head, tail] = s.includes('::') ? s.split('::') : [s, null];
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  if (tail == null && h.length !== 8) return null;
  if (h.length + t.length > (tail == null ? 8 : 7)) return null;
  const groups = [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  if (groups.some(x => !/^[0-9a-f]{1,4}$/i.test(x))) return null;
  return groups.reduce((n, x) => (n << 16n) + BigInt(parseInt(x, 16)), 0n);
}
function address(ip){
  const s = String(ip || '').trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
  const a = v4(s); if (a != null) return { six: false, n: a };
  const b = v6(s); return b != null ? { six: true, n: b } : null;
}
// "1.2.3.0/24" or "2001:db8::/32" as its first and last address.
function cidr(line){
  const [ip, bits] = line.split('/'), a = address(ip); if (!a) return null;
  const width = a.six ? 128 : 32, k = bits == null ? width : Number(bits);
  if (!Number.isInteger(k) || k < 0 || k > width) return null;
  if (a.six){ const span = 1n << BigInt(128 - k), s = a.n - a.n % span; return { six: true, s, e: s + span - 1n }; }
  const span = 2 ** (32 - k), s = a.n - a.n % span; return { six: false, s, e: s + span - 1 };
}
// Sorted, with overlapping and touching ranges joined, so a binary search finds the one an address is in.
function merge(list){
  list.sort((x, y) => (x.s < y.s ? -1 : x.s > y.s ? 1 : 0));
  const out = [];
  for (const r of list){
    const last = out[out.length - 1];
    if (last && r.s <= last.e + (typeof r.s === 'bigint' ? 1n : 1)){ if (r.e > last.e) last.e = r.e; }
    else out.push({ s: r.s, e: r.e });
  }
  return out;
}
function inside(ranges, n){
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi){
    const mid = (lo + hi) >> 1, r = ranges[mid];
    if (n < r.s) hi = mid - 1; else if (n > r.e) lo = mid + 1; else return true;
  }
  return false;
}

class VpnRanges {
  constructor(file, log){
    this.file = file; this.log = log; this.at = 0; this.timer = null; this.counts = { vpn: 0, hosting: 0 };
    this.ranges = { vpn: { four: [], six: [] }, hosting: { four: [], six: [] } };
    try {
      this.load(fs.readFileSync(file, 'utf8'));
      this.at = fs.statSync(file).mtimeMs;
    } catch (e){}
  }
  // The saved file: "# vpn" and "# hosting" lines start each kind's networks.
  load(text){
    const got = { vpn: { four: [], six: [] }, hosting: { four: [], six: [] } };
    let kind = null, n = 0;
    for (const raw of String(text).split(/\r?\n/)){
      const l = raw.trim();
      const head = /^#\s*(vpn|hosting)\b/i.exec(l);
      if (head){ kind = head[1].toLowerCase(); continue; }
      if (!kind || !l || l.startsWith('#')) continue;
      const r = cidr(l); if (!r) continue;
      got[kind][r.six ? 'six' : 'four'].push(r); n++;
    }
    if (!n) return 0;
    for (const k of ['vpn', 'hosting']){
      this.ranges[k] = { four: merge(got[k].four), six: merge(got[k].six) };
      this.counts[k] = got[k].four.length + got[k].six.length;
    }
    return n;
  }
  // 'vpn', 'hosting' or null.
  kind(ip){
    const a = address(ip); if (!a) return null;
    for (const k of ['vpn', 'hosting']) if (inside(this.ranges[k][a.six ? 'six' : 'four'], a.n)) return k;
    return null;
  }
  get size(){ return this.counts.vpn + this.counts.hosting; }
  get(url){
    return new Promise(resolve => {
      const req = https.get(url, { timeout: 30000, headers: { 'User-Agent': 'AgeOfWar-server' } }, res => {
        if (res.statusCode !== 200){ res.resume(); this.log?.warn?.(`VPN list ${url}: HTTP ${res.statusCode}`); return resolve(null); }
        const parts = []; let n = 0;
        res.on('data', d => { n += d.length; if (n > MAX_BYTES) req.destroy(new Error('too big')); else parts.push(d); });
        res.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
      });
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', e => { this.log?.warn?.(`VPN list ${url}: ${e.message}`); resolve(null); });
    });
  }
  // Fetch the lists now (once at a time); keeps the last ones unless all four came.
  refresh(){
    if (this.busy) return this.busy;
    this.busy = (async () => {
      const texts = [];
      for (const [kind, file] of LISTS){
        const t = await this.get(BASE + file);
        if (t == null){ this.log?.warn?.(`VPN lists: keeping the last ones (${this.size} networks)`); return false; }
        texts.push(`# ${kind} ${file}\n${t}`);
      }
      const text = texts.join('\n'), count = this.load(text);
      if (!count) return false;
      this.at = Date.now();
      try { fs.writeFileSync(this.file, text); } catch (e){}
      this.log?.info?.(`VPN lists: ${this.counts.vpn} VPN and ${this.counts.hosting} hosting networks`);
      return true;
    })().finally(() => { this.busy = null; });
    return this.busy;
  }
  start(){
    if (Date.now() - this.at > REFRESH_HOURS * 3600e3 / 2) this.refresh();
    this.timer = setInterval(() => this.refresh(), REFRESH_HOURS * 3600e3); this.timer.unref?.();
  }
  stop(){ clearInterval(this.timer); }
}

module.exports = { VpnRanges, LISTS, BASE };
