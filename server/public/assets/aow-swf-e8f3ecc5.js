/* Age of War: a small player for the retail client's animation SWFs, drawn on a <canvas> (Fox, Dec 5 2026: "is there
   anyway we can use the construction animation from the retail files?"). It plays what those files use: shapes filled
   with bitmaps or colours, nested movie clips, masks, colour transforms, and the stop()/gotoAndPlay() frame scripts
   their classes add. The SWFs come from the art server at /flash/fla/... (the retail client's own files, listed in its
   fla/aniInfo.txt); nothing from the game is in this file.
   window.AowSwf.load(url) -> Promise<movie>; new AowSwf.Player(canvas, movie, symbolName, { scale, once, onEnd }):
   sizes the canvas to the symbol, plays it at the file's frame rate, and gives .origin, where the symbol's own (0, 0)
   lies in the canvas (CSS pixels); .destroy() stops it. */
(function(){
  'use strict';
  const inflate = async u8 => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());

  class Reader {
    constructor(u8, p = 0){ this.u = u8; this.p = p; this.bit = 0; this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); }
    align(){ if (this.bit){ this.bit = 0; this.p++; } }
    u8(){ this.align(); return this.u[this.p++]; }
    u16(){ this.align(); const v = this.dv.getUint16(this.p, true); this.p += 2; return v; }
    u32(){ this.align(); const v = this.dv.getUint32(this.p, true); this.p += 4; return v; }
    ub(n){ let v = 0; while (n-- > 0){ v = v * 2 + ((this.u[this.p] >> (7 - this.bit)) & 1); if (++this.bit === 8){ this.bit = 0; this.p++; } } return v; }
    sb(n){ if (!n) return 0; const v = this.ub(n); return v >= 2 ** (n - 1) ? v - 2 ** n : v; }
    rect(){ this.align(); const n = this.ub(5), r = [this.sb(n), this.sb(n), this.sb(n), this.sb(n)]; this.align(); return r; }   // xmin, xmax, ymin, ymax
    matrix(){
      this.align(); let a = 1, b = 0, c = 0, d = 1;
      if (this.ub(1)){ const n = this.ub(5); a = this.sb(n) / 65536; d = this.sb(n) / 65536; }
      if (this.ub(1)){ const n = this.ub(5); b = this.sb(n) / 65536; c = this.sb(n) / 65536; }
      const n = this.ub(5), e = this.sb(n), f = this.sb(n); this.align();
      return { a, b, c, d, e, f };
    }
    cxform(alpha){
      this.align(); const ha = this.ub(1), hm = this.ub(1), n = this.ub(4), k = alpha ? 4 : 3, m = [1, 1, 1, 1], a = [0, 0, 0, 0];
      if (hm) for (let i = 0; i < k; i++) m[i] = this.sb(n) / 256;
      if (ha) for (let i = 0; i < k; i++) a[i] = this.sb(n);
      this.align(); return { m, a };
    }
    str(){ this.align(); let e = this.p; while (e < this.u.length && this.u[e]) e++; const s = new TextDecoder().decode(this.u.subarray(this.p, e)); this.p = e + 1; return s; }
  }
  function* tags(u8, p, end){
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    while (p + 2 <= end){
      const h = dv.getUint16(p, true); p += 2; let len = h & 63; const code = h >> 6;
      if (len === 63){ len = dv.getUint32(p, true); p += 4; }
      yield [code, u8.subarray(p, p + len)]; p += len;
      if (code === 0) return;
    }
  }
  const IDENT = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const mul = (m, n) => ({ a: m.a * n.a + m.c * n.b, b: m.b * n.a + m.d * n.b, c: m.a * n.c + m.c * n.d, d: m.b * n.c + m.d * n.d, e: m.a * n.e + m.c * n.f + m.e, f: m.b * n.e + m.d * n.f + m.f });
  const dom = m => new DOMMatrix([m.a, m.b, m.c, m.d, m.e, m.f]);
  // (a child's colour transform inside its parent's)
  const cxMul = (p, c) => !p ? c : !c ? p : { m: p.m.map((v, i) => v * c.m[i]), a: p.a.map((v, i) => v + c.a[i] * p.m[i]) };
  const rgbOf = cx => !!cx && (cx.m[0] !== 1 || cx.m[1] !== 1 || cx.m[2] !== 1 || cx.a[0] || cx.a[1] || cx.a[2]);
  const canvasOf = (w, h) => { if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h); const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

  // ---------- shapes ----------
  function readColor(r, alpha){ return [r.u8(), r.u8(), r.u8(), alpha ? r.u8() / 255 : 1]; }
  function readFills(r, ver){
    let n = r.u8(); if (n === 255 && ver >= 2) n = r.u16();
    const out = [];
    for (let i = 0; i < n; i++){
      const t = r.u8(), f = { t };
      if (t === 0) f.color = readColor(r, ver >= 3);
      else if (t === 0x10 || t === 0x12 || t === 0x13){
        f.matrix = r.matrix(); r.align(); r.ub(4); const cnt = r.ub(4); f.stops = [];
        for (let j = 0; j < cnt; j++) f.stops.push([r.u8() / 255, readColor(r, ver >= 3)]);
        if (t === 0x13) r.u16();
      } else if (t >= 0x40 && t <= 0x43){ f.bitmap = r.u16(); f.matrix = r.matrix(); f.repeat = t === 0x40 || t === 0x42; f.smooth = t === 0x40 || t === 0x41; }
      out.push(f);
    }
    return out;
  }
  function readLines(r, ver){
    let n = r.u8(); if (n === 255 && ver >= 2) n = r.u16();
    for (let i = 0; i < n; i++){ r.u16(); readColor(r, ver >= 3); }   // (lines aren't drawn: these files have none)
    return n;
  }
  // Edges into closed outlines (an edge with the fill on its left goes the other way).
  function outline(edges){
    const key = (x, y) => x + ',' + y, from = new Map(), used = new Uint8Array(edges.length), p = new Path2D();
    edges.forEach((e, i) => { const k = key(e[0], e[1]); if (!from.has(k)) from.set(k, []); from.get(k).push(i); });
    for (let i = 0; i < edges.length; i++){
      if (used[i]) continue;
      let e = edges[i]; used[i] = 1; const sx = e[0], sy = e[1]; p.moveTo(sx, sy);
      for (;;){
        if (e[2] === null) p.lineTo(e[4], e[5]); else p.quadraticCurveTo(e[2], e[3], e[4], e[5]);
        if (e[4] === sx && e[5] === sy) break;
        const next = (from.get(key(e[4], e[5])) || []).find(j => !used[j]);
        if (next === undefined) break;
        used[next] = 1; e = edges[next];
      }
      p.closePath();
    }
    return p;
  }
  function parseShape(data, ver){
    const r = new Reader(data), id = r.u16(), bounds = r.rect();
    if (ver === 4){ r.rect(); r.u8(); }
    let fills = readFills(r, ver); readLines(r, ver); r.align();
    let fb = r.ub(4), lb = r.ub(4), g = { fills, edges: fills.map(() => []) };
    const groups = [g];
    let x = 0, y = 0, f0 = 0, f1 = 0;
    for (;;){
      if (!r.ub(1)){
        const flags = r.ub(5); if (!flags) break;
        if (flags & 1){ const n = r.ub(5); x = r.sb(n); y = r.sb(n); }
        if (flags & 2) f0 = r.ub(fb);
        if (flags & 4) f1 = r.ub(fb);
        if (flags & 8) r.ub(lb);
        if (flags & 16){
          fills = readFills(r, ver); readLines(r, ver); r.align(); fb = r.ub(4); lb = r.ub(4);
          g = { fills, edges: fills.map(() => []) }; groups.push(g);
          if (!(flags & 2)) f0 = 0; if (!(flags & 4)) f1 = 0;
        }
        continue;
      }
      let e;
      if (r.ub(1)){
        const n = r.ub(4) + 2; let dx = 0, dy = 0;
        if (r.ub(1)){ dx = r.sb(n); dy = r.sb(n); } else if (r.ub(1)) dy = r.sb(n); else dx = r.sb(n);
        e = [x, y, null, null, x + dx, y + dy];
      } else {
        const n = r.ub(4) + 2, cx = x + r.sb(n), cy = y + r.sb(n), ax = cx + r.sb(n), ay = cy + r.sb(n);
        e = [x, y, cx, cy, ax, ay];
      }
      if (f1 && g.edges[f1 - 1]) g.edges[f1 - 1].push(e);
      if (f0 && g.edges[f0 - 1]) g.edges[f0 - 1].push([e[4], e[5], e[2], e[3], e[0], e[1]]);
      x = e[4]; y = e[5];
    }
    const paints = [];
    for (const gr of groups) gr.fills.forEach((f, i) => { if (gr.edges[i].length) paints.push({ fill: f, path: outline(gr.edges[i]) }); });
    return { kind: 'shape', id, bounds, paints };
  }

  // ---------- bitmaps ----------
  async function lossless(data, v2){
    const r = new Reader(data), id = r.u16(), fmt = r.u8(), w = r.u16(), h = r.u16(), n = fmt === 3 ? r.u8() + 1 : 0;
    const raw = await inflate(data.subarray(r.p)), out = new Uint8ClampedArray(w * h * 4);
    const put = (o, R, G, B, A) => { if (v2 && A && A < 255){ R = R * 255 / A; G = G * 255 / A; B = B * 255 / A; } out[o] = R; out[o + 1] = G; out[o + 2] = B; out[o + 3] = A; };
    if (fmt === 5) for (let i = 0; i < w * h; i++) put(i * 4, raw[i * 4 + 1], raw[i * 4 + 2], raw[i * 4 + 3], v2 ? raw[i * 4] : 255);
    else if (fmt === 3){
      const cs = v2 ? 4 : 3, stride = (w + 3) & ~3;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++){ const c = raw[n * cs + y * stride + x] * cs; put((y * w + x) * 4, raw[c], raw[c + 1], raw[c + 2], v2 ? raw[c + 3] : 255); }
    } else return null;
    return { id, img: await createImageBitmap(new ImageData(out, w, h)) };
  }
  // (Flash's JPEGs may carry an extra end+start marker pair, which browsers won't decode)
  function cleanJpeg(j){
    const out = []; let s = 0;
    for (let i = 0; i + 3 < j.length; i++) if (j[i] === 0xFF && j[i + 1] === 0xD9 && j[i + 2] === 0xFF && j[i + 3] === 0xD8){ out.push(j.subarray(s, i)); s = i + 4; i += 3; }
    out.push(j.subarray(s)); return out;
  }
  async function jpeg(data, withAlpha, tables){
    const r = new Reader(data), id = r.u16(), len = withAlpha ? r.u32() : data.length - 2;
    const j = data.subarray(r.p, r.p + len);
    const type = j[0] === 0x89 ? 'image/png' : j[0] === 0x47 ? 'image/gif' : 'image/jpeg';
    let parts = [j];
    if (type === 'image/jpeg'){ const all = tables ? new Uint8Array(tables.length + j.length) : j; if (tables){ all.set(tables); all.set(j, tables.length); } parts = cleanJpeg(all); }
    let img = await createImageBitmap(new Blob(parts, { type }));
    if (withAlpha && type === 'image/jpeg' && r.p + len < data.length){
      const alpha = await inflate(data.subarray(r.p + len)), c = canvasOf(img.width, img.height), x = c.getContext('2d');
      x.drawImage(img, 0, 0); const d = x.getImageData(0, 0, img.width, img.height), px = d.data;
      for (let i = 0; i < alpha.length && i * 4 < px.length; i++){ const A = alpha[i]; if (A && A < 255){ px[i * 4] = px[i * 4] * 255 / A; px[i * 4 + 1] = px[i * 4 + 1] * 255 / A; px[i * 4 + 2] = px[i * 4 + 2] * 255 / A; } px[i * 4 + 3] = A; }
      x.putImageData(d, 0, 0); img = await createImageBitmap(c);
    }
    return { id, img };
  }

  // ---------- sprites, scripts ----------
  function place(d, v){
    const r = new Reader(d); let f, f2 = 0;
    if (v === 1){ const o = { char: r.u16(), depth: r.u16(), matrix: r.matrix() }; if (r.p < d.length) o.cx = r.cxform(false); return o; }
    f = r.u8(); if (v === 3) f2 = r.u8();
    const o = { depth: r.u16(), move: !!(f & 1) };
    if (v === 3 && ((f2 & 8) || ((f2 & 16) && (f & 2)))) r.str();
    if (f & 2) o.char = r.u16();
    if (f & 4) o.matrix = r.matrix();
    if (f & 8) o.cx = r.cxform(true);
    if (f & 16) r.u16();
    if (f & 32) r.str();
    if (f & 64) o.clip = r.u16();
    return o;
  }
  function parseSprite(data){
    const r = new Reader(data), id = r.u16(), count = Math.max(1, r.u16()), frames = [[]];
    for (const [code, d] of tags(data, 4, data.length)){
      const cur = frames[frames.length - 1];
      if (code === 1) frames.push([]);
      else if (code === 4) cur.push(place(d, 1));
      else if (code === 26) cur.push(place(d, 2));
      else if (code === 70) cur.push(place(d, 3));
      else if (code === 5) cur.push({ remove: true, depth: d[2] | d[3] << 8 });
      else if (code === 28) cur.push({ remove: true, depth: d[0] | d[1] << 8 });
    }
    while (frames.length < count) frames.push([]);
    return { kind: 'sprite', id, count, frames: frames.slice(0, count) };
  }
  // The frame scripts the classes add (addFrameScript(n - 1, frame<n>)): stop(), play(), gotoAndPlay(n), gotoAndStop(n).
  function frameScripts(abc){
    const r = new Reader(abc, 4), u30 = () => { let v = 0, s = 0, b; do { b = r.u8(); v += (b & 127) * 2 ** s; s += 7; } while (b & 128); return v; };
    const ints = [0]; for (let i = u30(); i > 1; i--) ints.push(u30() | 0);
    for (let i = u30(); i > 1; i--) u30();
    for (let i = u30(); i > 1; i--) r.p += 8;
    const strs = ['']; for (let i = u30(); i > 1; i--){ const n = u30(); strs.push(new TextDecoder().decode(abc.subarray(r.p, r.p + n))); r.p += n; }
    for (let i = u30(); i > 1; i--){ r.u8(); u30(); }
    for (let i = u30(); i > 1; i--) for (let j = u30(); j > 0; j--) u30();
    const mns = [null];
    for (let i = u30(); i > 1; i--){
      const k = r.u8();
      if (k === 7 || k === 13){ u30(); mns.push(strs[u30()]); }
      else if (k === 15 || k === 16){ mns.push(strs[u30()]); }
      else if (k === 17 || k === 18){ mns.push('*'); }
      else if (k === 9 || k === 14){ const nm = u30(); u30(); mns.push(strs[nm]); }
      else if (k === 27 || k === 28){ u30(); mns.push('*'); }
      else if (k === 29){ const q = u30(); for (let j = u30(); j > 0; j--) u30(); mns.push(mns[q]); }
      else return new Map();
    }
    for (let i = u30(); i > 0; i--){
      const pc = u30(); u30(); for (let j = 0; j < pc; j++) u30(); u30(); const fl = r.u8();
      if (fl & 8) for (let j = u30(); j > 0; j--){ u30(); r.u8(); }
      if (fl & 128) for (let j = 0; j < pc; j++) u30();
    }
    for (let i = u30(); i > 0; i--){ u30(); for (let j = u30(); j > 0; j--){ u30(); u30(); } }
    const traits = () => {
      const out = [];
      for (let i = u30(); i > 0; i--){
        const name = mns[u30()], kind = r.u8(), k = kind & 15;
        if (k === 0 || k === 6){ u30(); u30(); if (u30()) r.u8(); }
        else if (k >= 1 && k <= 3){ u30(); out.push([name, u30()]); }
        else { u30(); u30(); }
        if (kind & 64) for (let j = u30(); j > 0; j--) u30();
      }
      return out;
    };
    const nc = u30(), classes = [];
    for (let i = 0; i < nc; i++){
      const name = mns[u30()]; u30(); const fl = r.u8(); if (fl & 8) u30();
      for (let j = u30(); j > 0; j--) u30();
      u30(); classes.push([name, traits()]);
    }
    for (let i = 0; i < nc; i++){ u30(); traits(); }
    for (let i = u30(); i > 0; i--){ u30(); traits(); }
    const bodies = new Map();
    for (let i = u30(); i > 0; i--){
      const mi = u30(); u30(); u30(); u30(); u30(); const n = u30(); bodies.set(mi, abc.subarray(r.p, r.p + n)); r.p += n;
      for (let j = u30(); j > 0; j--){ u30(); u30(); u30(); u30(); u30(); }
      traits();
    }
    // (a frame method's body: the call it makes, and the number pushed before it)
    const action = code => {
      const q = new Reader(code), v = () => { let x = 0, s = 0, b; do { b = q.u8(); x += (b & 127) * 2 ** s; s += 7; } while (b & 128); return x; };
      let arg = null;
      while (q.p < code.length){
        const op = q.u8();
        if (op === 0x24){ arg = (q.u8() << 24) >> 24; }
        else if (op === 0x25){ arg = v(); }
        else if (op === 0x2d){ arg = ints[v()]; }
        else if (op === 0x4f || op === 0x46){ const name = mns[v()]; v(); if (/^(stop|play|gotoAndPlay|gotoAndStop)$/.test(name)) return { op: name, arg }; }
        else if (op === 0x5d || op === 0x5e || op === 0x60 || op === 0x66){ v(); }
        else if (op === 0xd0 || op === 0x30 || op === 0x47 || op === 0x29){ /* no operands */ }
        else return null;
      }
      return null;
    };
    const out = new Map();
    for (const [name, ts] of classes){
      const s = {};
      for (const [m, mi] of ts){ const f = /^frame(\d+)$/.exec(m || ''); const a = f && bodies.has(mi) && action(bodies.get(mi)); if (a) s[Number(f[1])] = a; }
      if (Object.keys(s).length) out.set(name, s);
    }
    return out;
  }

  async function parseMovie(buf){
    let u8 = new Uint8Array(buf); const sig = String.fromCharCode(u8[0], u8[1], u8[2]);
    if (sig === 'CWS') u8 = await inflate(u8.subarray(8)); else if (sig === 'FWS') u8 = u8.subarray(8); else throw new Error('not a SWF (' + sig + ')');
    const r = new Reader(u8); r.rect(); const rate = u8[r.p + 1] + u8[r.p] / 256; r.p += 4;
    const chars = new Map(), symbols = new Map(), waits = []; let classScripts = new Map(), tables = null;
    for (const [code, d] of tags(u8, r.p, u8.length)){
      if (code === 2 || code === 22 || code === 32 || code === 83){ const s = parseShape(d, { 2: 1, 22: 2, 32: 3, 83: 4 }[code]); chars.set(s.id, s); }
      else if (code === 39){ const s = parseSprite(d); chars.set(s.id, s); }
      else if (code === 20 || code === 36) waits.push(lossless(d, code === 36));
      else if (code === 8) tables = d;
      else if (code === 6) waits.push(jpeg(d, false, tables));
      else if (code === 21 || code === 35) waits.push(jpeg(d, code === 35));
      else if (code === 76 || code === 56){ const q = new Reader(d); for (let n = q.u16(); n > 0; n--){ const cid = q.u16(); symbols.set(q.str(), cid); } }
      else if (code === 82){ const q = new Reader(d); q.u32(); q.str(); try { classScripts = frameScripts(d.subarray(q.p)); } catch { /* (no scripts) */ } }
      else if (code === 72){ try { classScripts = frameScripts(d); } catch { /* (no scripts) */ } }
    }
    const bitmaps = new Map();
    for (const b of await Promise.all(waits.map(w => w.catch(() => null)))) if (b) bitmaps.set(b.id, b.img);
    const scripts = new Map();
    for (const [name, s] of classScripts) if (symbols.has(name)) scripts.set(symbols.get(name), s);
    return new Movie(rate || 12, chars, symbols, bitmaps, scripts);
  }

  class Movie {
    constructor(rate, chars, symbols, bitmaps, scripts){ Object.assign(this, { rate, chars, symbols, bitmaps, scripts }); this.boxes = new Map(); this.tints = new Map(); }
    // Bounds (twips: xmin, xmax, ymin, ymax) of a character over all its frames.
    box(id, seen = new Set()){
      if (this.boxes.has(id)) return this.boxes.get(id);
      const c = this.chars.get(id); let b = null;
      if (c && c.kind === 'shape') b = c.bounds;
      else if (c && c.kind === 'sprite' && !seen.has(id)){
        seen.add(id); const at = new Map();
        for (const ops of c.frames){
          for (const o of ops){
            if (o.remove){ at.delete(o.depth); continue; }
            const e = at.get(o.depth) || {}; if (o.char != null) e.char = o.char; if (o.matrix) e.matrix = o.matrix; if (o.clip) e.mask = true; at.set(o.depth, e);
          }
          for (const e of at.values()){
            if (e.mask || e.char == null) continue;
            const cb = this.box(e.char, seen); if (!cb) continue; const m = e.matrix || IDENT;
            for (const [x, y] of [[cb[0], cb[2]], [cb[1], cb[2]], [cb[0], cb[3]], [cb[1], cb[3]]]){
              const X = m.a * x + m.c * y + m.e, Y = m.b * x + m.d * y + m.f;
              b = b ? [Math.min(b[0], X), Math.max(b[1], X), Math.min(b[2], Y), Math.max(b[3], Y)] : [X, X, Y, Y];
            }
          }
        }
      }
      this.boxes.set(id, b); return b;
    }
    // A bitmap with a colour transform's red, green and blue applied (its alpha is drawn with globalAlpha).
    tinted(id, cx){
      const k = id + ':' + cx.m.slice(0, 3).join(',') + ':' + cx.a.slice(0, 3).join(',');
      if (this.tints.has(k)) return this.tints.get(k);
      const img = this.bitmaps.get(id), c = canvasOf(img.width, img.height), x = c.getContext('2d');
      x.drawImage(img, 0, 0); const d = x.getImageData(0, 0, img.width, img.height), p = d.data;
      for (let i = 0; i < p.length; i += 4) for (let j = 0; j < 3; j++) p[i + j] = p[i + j] * cx.m[j] + cx.a[j];
      x.putImageData(d, 0, 0); this.tints.set(k, c); return c;
    }
  }

  // ---------- playing ----------
  class Clip {
    constructor(movie, def, run){
      this.m = movie; this.def = def; this.run = run; this.born = run.tick; this.frame = 0; this.list = new Map(); this.scriptFrame = 0;
      this.script = movie.scripts.get(def.id) || null; this.playing = def.count > 1;
      this.goto(1); this.doScript();
    }
    apply(ops, f, reuse){
      for (const o of ops){
        if (o.remove){ this.list.delete(o.depth); continue; }
        let e = this.list.get(o.depth);
        if (o.char != null && (!o.move || !e || e.char !== o.char)){
          const prev = o.move ? e : null, old = reuse && reuse.get(o.depth), def = this.m.chars.get(o.char);
          e = { char: o.char, born: f, matrix: prev ? prev.matrix : IDENT, cx: prev ? prev.cx : null, clip: prev ? prev.clip : 0, inst: null };
          if (def && def.kind === 'sprite') e.inst = old && old.char === o.char && old.born === f && old.inst ? old.inst : new Clip(this.m, def, this.run);
          this.list.set(o.depth, e);
        }
        if (!e) continue;
        if (o.matrix) e.matrix = o.matrix;
        if (o.cx) e.cx = o.cx;
        if (o.clip != null) e.clip = o.clip;
      }
    }
    goto(n){
      n = Math.max(1, Math.min(this.def.count, n));
      if (n === this.frame) return;
      if (n < this.frame){ const old = this.list; this.list = new Map(); for (let f = 1; f <= n; f++) this.apply(this.def.frames[f - 1], f, old); }
      else for (let f = this.frame + 1; f <= n; f++) this.apply(this.def.frames[f - 1], f, null);
      this.frame = n;
    }
    doScript(){
      if (this.scriptFrame === this.frame) return;
      this.scriptFrame = this.frame;
      const a = this.script && this.script[this.frame]; if (!a) return;
      if (a.op === 'stop') this.playing = false;
      else if (a.op === 'play') this.playing = true;
      else if (a.op === 'gotoAndPlay' || a.op === 'gotoAndStop'){ this.playing = a.op === 'gotoAndPlay'; if (a.arg != null){ this.goto(a.arg); this.scriptFrame = this.frame; } }
    }
    tick(){
      if (this.playing && this.def.count > 1) this.goto(this.frame >= this.def.count ? 1 : this.frame + 1);
      for (const e of this.list.values()) if (e.inst && e.inst.born < this.run.tick) e.inst.tick();
      this.doScript();
    }
    // (outlines of what a mask draws, in canvas pixels)
    outline(path, m){
      for (const e of this.list.values()) if (!e.clip) addOutline(this.m, e, mul(m, e.matrix), path);
    }
    draw(ctx, m, cx){
      const es = [...this.list.entries()].sort((a, b) => a[0] - b[0]);
      drawList(this.m, ctx, es, 0, es.length, m, cx);
    }
  }
  function addOutline(movie, e, m, path){
    const def = movie.chars.get(e.char);
    if (def && def.kind === 'shape') for (const p of def.paints) path.addPath(p.path, dom(m));
    else if (e.inst) e.inst.outline(path, m);
  }
  function drawList(movie, ctx, es, i0, i1, m, cx){
    for (let i = i0; i < i1; i++){
      const [depth, e] = es[i];
      if (e.clip){
        let j = i + 1; while (j < i1 && es[j][0] <= e.clip) j++;
        const path = new Path2D(); addOutline(movie, e, mul(m, e.matrix), path);
        ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clip(path); drawList(movie, ctx, es, i + 1, j, m, cx); ctx.restore();
        i = j - 1; continue;
      }
      const m2 = mul(m, e.matrix), cx2 = cxMul(cx, e.cx), def = movie.chars.get(e.char);
      if (e.inst) e.inst.draw(ctx, m2, cx2);
      else if (def && def.kind === 'shape') drawShape(movie, ctx, def, m2, cx2);
    }
  }
  function drawShape(movie, ctx, s, m, cx){
    const alpha = cx ? Math.max(0, Math.min(1, cx.m[3] + cx.a[3] / 255)) : 1;
    if (alpha <= 0) return;
    ctx.setTransform(m.a, m.b, m.c, m.d, m.e, m.f); ctx.globalAlpha = alpha;
    for (const p of s.paints){
      const f = p.fill;
      if (f.t === 0){
        const c = f.color, col = cx ? [0, 1, 2].map(j => Math.max(0, Math.min(255, c[j] * cx.m[j] + cx.a[j]))) : c;
        ctx.fillStyle = `rgba(${col[0] | 0},${col[1] | 0},${col[2] | 0},${c[3]})`; ctx.fill(p.path, 'evenodd');
      } else if (f.bitmap != null && movie.bitmaps.has(f.bitmap)){
        const img = rgbOf(cx) ? movie.tinted(f.bitmap, cx) : movie.bitmaps.get(f.bitmap), pat = ctx.createPattern(img, f.repeat ? 'repeat' : 'no-repeat');
        if (!pat) continue;
        pat.setTransform(dom(f.matrix)); ctx.imageSmoothingEnabled = f.smooth; ctx.fillStyle = pat; ctx.fill(p.path, 'evenodd');
      }
    }
    ctx.globalAlpha = 1;
  }

  // One clock for every player, each at its own movie's frame rate.
  const players = new Set(); let raf = 0, last = 0;
  function loop(t){
    raf = players.size ? requestAnimationFrame(loop) : 0;
    const dt = last ? Math.min(250, t - last) : 0; last = t;
    for (const p of players) p.advance(dt);
  }
  class Player {
    constructor(canvas, movie, symbol, opts = {}){
      const id = typeof symbol === 'number' ? symbol : movie.symbols.get(symbol), def = movie.chars.get(id);
      if (!def || def.kind !== 'sprite') throw new Error('no symbol ' + symbol);
      this.canvas = canvas; this.movie = movie; this.opts = opts; this.run = { tick: 0 }; this.acc = 0; this.ended = false;
      this.clip = new Clip(movie, def, this.run);
      const b = movie.box(id) || [0, 20, 0, 20], scale = opts.scale || 1, dpr = this.dpr = Math.max(1, Math.min(3, opts.dpr || window.devicePixelRatio || 1));
      this.box = { x: Math.floor(b[0] / 20) - 1, y: Math.floor(b[2] / 20) - 1, w: Math.ceil((b[1] - b[0]) / 20) + 3, h: Math.ceil((b[3] - b[2]) / 20) + 3 };
      this.scale = scale; this.origin = { x: -this.box.x * scale, y: -this.box.y * scale };
      canvas.width = Math.ceil(this.box.w * scale * dpr); canvas.height = Math.ceil(this.box.h * scale * dpr);
      canvas.style.width = this.box.w * scale + 'px'; canvas.style.height = this.box.h * scale + 'px';
      this.ctx = canvas.getContext('2d');
      this.draw();
      players.add(this); if (!raf){ last = 0; raf = requestAnimationFrame(loop); }
    }
    draw(){
      const c = this.ctx, k = this.scale * this.dpr;
      c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, this.canvas.width, this.canvas.height);
      this.clip.draw(c, { a: k / 20, b: 0, c: 0, d: k / 20, e: -this.box.x * k, f: -this.box.y * k }, null);
    }
    advance(dt){
      if (this.ended) return;
      this.acc += dt; const step = 1000 / this.movie.rate; let n = 0;
      while (this.acc >= step && n < 4){ this.acc -= step; n++; this.step(); if (this.ended) return; }
      if (this.acc > step * 4) this.acc = 0;
      if (n) this.draw();
    }
    step(){
      this.run.tick++; this.clip.tick();
      if (this.opts.once && (this.clip.frame >= this.clip.def.count || !this.clip.playing)){ this.draw(); this.ended = true; players.delete(this); this.opts.onEnd && this.opts.onEnd(); }
    }
    destroy(){ this.ended = true; players.delete(this); }
  }

  const loaded = new Map();
  function load(url){
    if (!loaded.has(url)) loaded.set(url, fetch(url).then(r => { if (!r.ok) throw new Error(url + ': ' + r.status); return r.arrayBuffer(); }).then(parseMovie)
      .catch(e => { setTimeout(() => loaded.delete(url), 60000); throw e; }));
    return loaded.get(url);
  }
  window.AowSwf = { load, Player };
})();
