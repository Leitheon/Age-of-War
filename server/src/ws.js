'use strict';
// WebSockets on the web server. A minimal RFC 6455 server: text and binary frames, fragments, ping/pong and close;
// on /json, permessage-deflate (below).
//   /ws   the bridge for Ruffle (the Flash emulator). A browser page can't open a raw TCP socket, so Ruffle's
//         socketProxy setting sends the client's game socket over ws://<web server>/ws instead; this passes the
//         bytes to the game port and back unchanged, so the game server sees an ordinary connection.
//   /json the new JavaScript client (/play): the same {cmd, data} messages as the Flash client's AMF3, one JSON text
//         frame each, handled by the same game code (JsonConnection stands in for net.js's Connection).
// /json compresses (permessage-deflate, RFC 7692, each message on its own: no context takeover) when the browser
// offers it, as every browser does: the game's messages are JSON that shrinks 5 to 20 times (a lord's whole game, 200
// KB for 8 cities, is 10 KB), so a lord's client downloads a fraction of what it did (Fox, Dec 5 2026: "I and a
// couple other players just started noticing some lag today"). Messages under DEFLATE_MIN go as they are.
const crypto = require('crypto');
const zlib = require('zlib');
const { clientOf, newDevice, deviceCookie, netOf } = require('./game/security');
const net = require('net');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_BUFFER = 4 * 1048576;
// (security review, Nov 28 2026) A /json message may be at most MAX_MESSAGE however many pieces it comes in (a
// message sent as endless pieces used to be gathered without limit, until the server ran out of memory; the client's
// are a few KB), and one network (an IPv6 /64 counts as one) may hold MAX_PER_NET connections at once.
const MAX_MESSAGE = 1048576, MAX_PER_NET = 30, DEFLATE_MIN = 200;
const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);
// The browser's offer: permessage-deflate, unless it limits our window (server_max_window_bits), which we don't do.
function deflateOffered(req){
  const offer = String(req.headers['sec-websocket-extensions'] || '').toLowerCase();
  return offer.split(',').some(x => { const ps = x.split(';').map(y => y.trim()); return ps[0] === 'permessage-deflate' && !ps.some(y => y.startsWith('server_max_window_bits')); });
}
const perNet = new Map();

// (rsv1: a compressed message, permessage-deflate)
function frame(opcode, payload, rsv1 = false){
  const n = payload.length, b0 = 0x80 | (rsv1 ? 0x40 : 0) | opcode;
  const head = n < 126 ? Buffer.from([b0, n]) : n < 65536 ? Buffer.from([b0, 126, n >> 8, n & 255]) : Buffer.alloc(10);
  if (n >= 65536){ head[0] = b0; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, payload]);
}

// Reads client frames from buf; returns [frames, rest] or null when the stream is malformed.
function parse(buf, max = MAX_BUFFER){
  const out = [];
  let p = 0;
  while (buf.length - p >= 2){
    const b0 = buf[p], b1 = buf[p + 1], masked = b1 & 0x80;
    let len = b1 & 0x7f, q = p + 2;
    if (len === 126){ if (buf.length - q < 2) break; len = buf.readUInt16BE(q); q += 2; }
    else if (len === 127){ if (buf.length - q < 8) break; const big = buf.readBigUInt64BE(q); if (big > BigInt(max)) return null; len = Number(big); q += 8; }
    if (!masked) return null; // browsers always mask
    if (buf.length - q < 4 + len) break;
    const key = buf.subarray(q, q + 4), data = Buffer.from(buf.subarray(q + 4, q + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] ^= key[i & 3];
    out.push({ opcode: b0 & 0x0f, fin: !!(b0 & 0x80), rsv1: !!(b0 & 0x40), data });
    p = q + 4 + len;
  }
  return [out, buf.subarray(p)];
}

let jsonSeq = 0;
// One /json client. Has what game.js uses of a net.js Connection: id, player, ip, closed, send(cmd, data), close().
class JsonConnection {
  constructor(sock, ip, onMessage, onClose, log, perf){
    this.id = 'j' + (++jsonSeq); this.sock = sock; this.ip = ip; this.log = log; this.perf = perf; this.player = null; this.closed = false;
    this.onMessage = onMessage; this.onCloseCb = onClose; this.parts = []; this.partBytes = 0;
    this.deflate = false; this.packed = false;   // (permessage-deflate agreed; the message coming in is compressed)
  }
  receive(f){
    // Text or binary frames, possibly split into a first frame and continuations (opcode 0) ending with fin.
    if (f.opcode !== 0){ this.parts = []; this.partBytes = 0; this.packed = f.rsv1; }
    if (this.packed && !this.deflate){ this.log?.warn?.(`conn ${this.id} (${this.ip}) sent a compressed message without agreeing to it: closed`); this.close(); return; }
    this.parts.push(f.data); this.partBytes += f.data.length;
    if (this.partBytes > MAX_MESSAGE){ this.log?.warn?.(`conn ${this.id} (${this.ip}) sent a message over ${MAX_MESSAGE} bytes: closed`); this.parts = []; this.partBytes = 0; this.close(); try { this.sock.destroy(); } catch (e){} return; }
    if (!f.fin) return;
    let raw = Buffer.concat(this.parts); this.parts = []; this.partBytes = 0;
    if (this.packed){
      try { raw = zlib.inflateRawSync(Buffer.concat([raw, DEFLATE_TAIL]), { maxOutputLength: MAX_MESSAGE, finishFlush: zlib.constants.Z_SYNC_FLUSH }); }
      catch (e){ this.log?.warn?.(`conn ${this.id} (${this.ip}) sent a message that doesn't inflate (or over ${MAX_MESSAGE} bytes): closed`); this.close(); try { this.sock.destroy(); } catch (e2){} return; }
    }
    const text = raw.toString('utf8');
    let msg;
    try { msg = JSON.parse(text); } catch (e){ this.log?.warn?.(`conn ${this.id} sent unreadable JSON`); return; }
    if (!msg || typeof msg.cmd !== 'string'){ this.log?.warn?.(`conn ${this.id} sent a message without cmd`); return; }
    this.onMessage(this, msg.cmd, msg.data ?? {});
  }
  send(cmd, data){
    if (this.closed || this.sock.destroyed) return;
    const body = Buffer.from(JSON.stringify({ cmd, data: data == null ? {} : data }), 'utf8');
    if (this.deflate && body.length >= DEFLATE_MIN){
      // (DEFLATE ending in an empty stored block, whose 00 00 ff ff the browser puts back: RFC 7692 7.2.1)
      const z = zlib.deflateRawSync(body, { level: 3, finishFlush: zlib.constants.Z_SYNC_FLUSH });
      this.sock.write(frame(0x1, z.subarray(0, z.length - 4), true));
      this.perf?.sentMsg(cmd, z.length - 4);
    } else {
      this.sock.write(frame(0x1, body));
      this.perf?.sentMsg(cmd, body.length);
    }
  }
  close(){ if (this.closed) return; try { this.sock.end(frame(0x8, Buffer.alloc(0))); } catch (e){} }
  closed_(){ if (this.closed) return; this.closed = true; try { this.onCloseCb(this); } catch (e){ this.log?.error?.(`closing ${this.id}: ${e.message}`); } }
}

// Answers WebSocket upgrades on httpSrv: /ws bridges to the game server at host:port; /json (when json is given:
// { onMessage(conn, cmd, data), onClose(conn), perf }) talks to the game directly.
function attachSocketBridge(httpSrv, host, port, log, json = null){
  httpSrv.on('upgrade', (req, sock, first) => {
    const key = req.headers['sec-websocket-key'], url = req.url || '';
    // (/ws, the Flash client's bridge, only when that client is on, or in live mode: json.flashBridge)
    const isWs = (!json || json.flashBridge !== false) && /^\/ws\/?(\?.*)?$/.test(url), isJson = !!json && /^\/json\/?(\?.*)?$/.test(url);
    if ((!isWs && !isJson) || String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key){
      sock.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return;
    }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    // A /json client: who it is (its address, through the Cloudflare Tunnel too, and its browser), and a browser id
    // for a browser that has none yet, set on this handshake (security.js).
    const who = isJson ? clientOf(req, req.socket?.remoteAddress || sock.remoteAddress) : null;
    const block = who && !who.local ? netOf(who.ip) : null;
    if (block && (perNet.get(block) || 0) >= MAX_PER_NET){
      log?.warn?.(`Refused a connection from ${who.ip}: its network already has ${MAX_PER_NET} open`);
      sock.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n'); return;
    }
    if (block){ perNet.set(block, (perNet.get(block) || 0) + 1); let gone = false; sock.once('close', () => { if (gone) return; gone = true; const n = (perNet.get(block) || 1) - 1; if (n > 0) perNet.set(block, n); else perNet.delete(block); }); }
    let cookie = '';
    if (who && !who.device){ who.device = newDevice(); cookie = 'Set-Cookie: ' + deviceCookie(who.device, who.https) + '\r\n'; }
    const deflate = isJson && json.deflate !== false && deflateOffered(req);
    const ext = deflate ? 'Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover; client_no_context_takeover\r\n' : '';
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n' + ext + cookie + '\r\n');
    sock.setNoDelay(true);
    if (isJson) return jsonSocket(sock, first, req, log, json, who, deflate);
    // (Live mode: to the official server, directly or through a proxy, upstream.js.)
    const game = json?.upstream ? json.upstream.open() : net.connect(port, host);
    game.setNoDelay(true);
    let buf = Buffer.alloc(0), closed = false;
    // Live mode: the battle capture reads the official server's side (battlelog.js), the recorder both (recorder.js).
    const { FrameReader } = require('./battlelog');
    const tap = json?.book ? json.book.tap('ruffle') : null, rec = json?.recorder ? json.recorder.session('ruffle') : null;
    const reader = tap || rec ? new FrameReader((c, d) => { tap?.heard(c, d); rec?.down(c, d); }, !!rec) : null;
    const sent = rec ? new FrameReader((c, d) => rec.up(c, d), true) : null;
    const close = () => {
      if (closed) return; closed = true;
      try { if (!sock.destroyed) sock.end(frame(0x8, Buffer.alloc(0))); } catch (e){}
      game.destroy(); rec?.close();
      log?.debug?.('Ruffle socket closed');
    };
    game.on('data', d => { if (!sock.destroyed) sock.write(frame(0x2, d)); if (reader) try { reader.push(d); } catch (e){} });
    game.on('close', close); game.on('error', close);
    sock.on('close', close); sock.on('error', close);
    const onData = d => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      if (buf.length > MAX_BUFFER){ close(); return; }
      const r = parse(buf);
      if (!r){ close(); return; }
      buf = r[1];
      for (const f of r[0]){
        if (f.opcode === 0x0 || f.opcode === 0x1 || f.opcode === 0x2){ game.write(f.data); if (sent) try { sent.push(f.data); } catch (e){} }
        else if (f.opcode === 0x8){ close(); return; }
        else if (f.opcode === 0x9) sock.write(frame(0xA, f.data));
      }
    };
    sock.on('data', onData);
    if (first?.length) onData(Buffer.from(first)); // frames that came in the same packet as the upgrade request
    log?.info?.('Ruffle connected (WebSocket bridge to the game server)');
  });
}

// A /json client: JSON {cmd, data} text frames to and from the game.
function jsonSocket(sock, first, req, log, json, who = clientOf(req, req.socket?.remoteAddress || sock.remoteAddress), deflate = false){
  const conn = new JsonConnection(sock, who.ip, json.onMessage, json.onClose, log, json.perf);
  conn.deflate = deflate;
  conn.local = who.local; conn.device = who.device; conn.ua = who.ua; conn.country = who.country || '';
  let buf = Buffer.alloc(0);
  const close = () => { if (!sock.destroyed) try { sock.end(frame(0x8, Buffer.alloc(0))); } catch (e){} conn.closed_(); };
  sock.on('close', () => conn.closed_()); sock.on('error', close);
  sock.on('end', close);   // (a browser gone without a close frame: the http server keeps half-open sockets, so end ours)
  const onData = d => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    if (buf.length > MAX_BUFFER){ close(); return; }
    const r = parse(buf);
    if (!r){ close(); return; }
    buf = r[1];
    for (const f of r[0]){
      if (f.opcode <= 0x2){ try { conn.receive(f); } catch (e){ log?.error?.(`${conn.id}: ${e.stack || e.message}`); } }
      else if (f.opcode === 0x8){ close(); return; }
      else if (f.opcode === 0x9) sock.write(frame(0xA, f.data));
    }
  };
  sock.on('data', onData);
  if (first?.length) onData(Buffer.from(first));
  log?.info?.('New client connected (/json)');
}

module.exports = { attachSocketBridge, frame, parse, JsonConnection };
