'use strict';
// Web server for the launch page, config2.xml, your copy of the client, and game art.
// Art the client asks for (images/..., other .swf modules) is fetched once from the asset CDN
// in config.json and kept in the cache folder, the same way your browser cache would hold it.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { clientOf, newDevice, deviceCookie, netOf } = require('./game/security');
const { BUFF_ICONS } = require('./buffIcons');

const TYPES = { '.html': 'text/html; charset=utf-8', '.xml': 'text/xml; charset=utf-8', '.swf': 'application/x-shockwave-flash', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.js': 'text/javascript', '.css': 'text/css', '.txt': 'text/plain', '.mp3': 'audio/mpeg', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.map': 'application/json' };
const typeOf = p => TYPES[path.extname(p).toLowerCase()] || 'application/octet-stream';
const xmlEsc = s => String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

function config2(cfg){
  const base = `http://${cfg.host}:${cfg.httpPort}/`;
  const v = {
    debugMode: 'true', server: cfg.host, port: cfg.gamePort, security: `xmlsocket://${cfg.host}:${cfg.policyPort}`,
    serverID: cfg.serverId || 'local', serverAlias: cfg.serverName || 'Local', homePage: base, Language: 'English', MultiLanguage: 'false',
    FrameCount: 300, RunSeconds: 5, ButtonFlag: 'true', Facebook: 0, AbTestFlag: 'true', AttackFlag: 'false', BuildingQueueFlag: cfg.buildingQueue === false ? 'false' : 'true',
    ScaleHouse: 0, ScaleTownHall: 0, Coord: '', SID: '', movingText: base + 'movingText.txt', movingTxt: '', Offer: '', ServerState: '', proclamation: '', NewsRSS: '',
    acount: '', password: '', addFund: base + 'coins?from=game', GiftKey: '', forum: base, allianceForum: base, help: base, AccountProtect: base, PreminumRewardPage: base,
    IEvonyPage: base, SendGift: base, AddNeighbor: base, VisitEmpire: base, NeighborList: base, RecentActivities: base, FbAction: base, FbEventAction: base,
    FbLinkAccount: base, FbUprisingUrl: base, CheckServerState: base, MiniFavorable: base, coeRegUrl: base,
  };
  // Live mode (live.js): the new client is on an official server; LoginPt sends the password as typed, as the Flash
  // client did when the official site started it with pt=1.
  if (cfg.live){ v.Live = 'true'; v.LoginPt = cfg.live.passwordAsTyped === false ? 'false' : 'true'; v.serverAlias = cfg.live.name || 'Official server'; }
  return '<?xml version="1.0" encoding="UTF-8"?>\n<config>\n' + Object.entries(v).map(([k, x]) => `  <${k}>${xmlEsc(x)}</${k}>`).join('\n') + '\n</config>\n';
}
const CROSSDOMAIN = '<?xml version="1.0"?>\n<cross-domain-policy>\n  <allow-access-from domain="*"/>\n</cross-domain-policy>\n';

// (security review, Nov 28 2026) The missing-art lists below could be grown without end by asking for made-up file
// names, each one rewriting its file: now each keeps at most MAX_REMEMBERED names and is written at most every
// WRITE_EVERY ms, only names that look like art (ART_EXT) are asked of the art server, and at most MAX_FETCHES at once.
const MAX_REMEMBERED = 20000, WRITE_EVERY = 5000, MAX_FETCHES = 12, ART_EXT = /\.(png|jpe?g|gif|swf|mp3|xml|json|txt|css|js|svg|ttf|woff2?)$/i;
const pending = new Map();
function later(file, body, dir){
  if (pending.has(file)){ pending.get(file).body = body; return; }
  const job = { body };
  pending.set(file, job);
  setTimeout(() => { pending.delete(file); try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(job.body(), null, 1)); } catch (e){} }, WRITE_EVERY).unref?.();
}
// Hero portraits are images/icon/hero/N.png on the art server. Which numbers exist isn't known up front, so
// numbers that turn out to be missing are remembered (cache/hero-faces.json) and the hero generator skips them;
// meanwhile a missing portrait is answered with the "portrait unknown" picture (public/images/hero-unknown.png:
// the numbered portraits are all historic heroes', so another one would show the wrong person).
const UNKNOWN_FACE = path.join(__dirname, '..', 'public', 'images', 'hero-unknown.png');
function createFacePool(cacheDir){
  const file = path.join(cacheDir, 'hero-faces.json');
  let missing = new Set();
  try { missing = new Set(JSON.parse(fs.readFileSync(file, 'utf8')).missing || []); } catch (e){}
  const dir = path.join(cacheDir, 'images', 'icon', 'hero');
  const known = () => { try { return fs.readdirSync(dir).map(f => /^(\d+)\.png$/.exec(f)).filter(Boolean).map(m => Number(m[1])); } catch (e){ return []; } };
  return {
    missing: n => missing.has(n),
    // (at most MAX_REMEMBERED numbers, the file written at most every few seconds: security review, Nov 28 2026)
    markMissing(n){ if (missing.has(n) || missing.size >= MAX_REMEMBERED) return; missing.add(n); later(file, () => ({ missing: [...missing].sort((a, b) => a - b) }), cacheDir); },
    anyKnown(){ const k = known(); return k.length ? k[Math.floor(Math.random() * k.length)] : null; },
    fallbackFile(n){ if (fs.existsSync(UNKNOWN_FACE)) return UNKNOWN_FACE; const k = known().filter(x => x !== n); return k.length ? path.join(dir, `${k[n % k.length]}.png`) : null; },
  };
}

// The battle report link userscript (live/firefox/evony-reports.user.js, with the address filled in).
function userscript(here){
  return String.raw`// ==UserScript==
// @name         Evony battle reports without Flash
// @description  Sends Evony battle report links (battle*.evony.com/default.html?logfile/...) to the Evony client on this PC.
// @version      1.2
// @match        *://*.evony.com/default.html*
// @run-at       document-start
// @grant        none
// ==/UserScript==
(function(){
  var here = ${JSON.stringify(here)};
  // each server's reports in its own copy of the live client (start-cc2.bat runs CC2's on 8082, start-ca7.bat CA7's on 8083)
  var copies = { 'battlecc2.evony.com': 'http://127.0.0.1:8082', 'battleca7.evony.com': 'http://127.0.0.1:8083' };
  var host = location.hostname.toLowerCase();
  var m = /(logfile\/[0-9a-f\/]+\.xml)/i.exec(location.search);
  if (m && /^battle[a-z0-9]*\.evony\.com$/.test(host)) location.replace((copies[host] || here) + '/default.html?' + m[1] + '&host=' + host);
})();
`;
}

// opts.fresh: a connection of its own, closed after (not one kept open from an earlier fetch, which the far end or
// something on the way may have dropped without a word: the fetch would then wait out its timeout).
// opts.timeout: how long the other end may stay silent, in ms.
function fetchUpstream(url, depth = 0, opts = {}){
  return new Promise((resolve, reject) => {
    const o = { headers: { 'User-Agent': 'Mozilla/5.0 (local Evony server asset cache)' }, timeout: opts.timeout ?? 20000 };
    if (opts.fresh){ o.agent = false; o.headers.Connection = 'close'; }
    const req = http.get(url, o, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && depth < 3){
        res.resume(); return resolve(fetchUpstream(new URL(res.headers.location, url).toString(), depth + 1, opts));
      }
      if (res.statusCode !== 200){ res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve(Buffer.concat(chunks))); res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// The live servers' config.xml, as RoboEvony reads it: serverID (must match what was typed), server (the game
// socket, host:port), SID and serverAlias.
function botConfig(cfg, hostHeader){
  const asked = String(hostHeader || `${cfg.host}:${cfg.httpPort}`);
  const host = asked.replace(/:\d+$/, '').replace(/^\[|\]$/g, '') || cfg.host;
  const x = v => String(v).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
  // Live mode: the bot port, which hands the bot on to the official server (and keeps its battle reports).
  const port = cfg.live ? cfg.live.botPort || cfg.gamePort : cfg.gamePort, alias = cfg.live ? cfg.live.name || 'Official server' : cfg.serverName || 'Local';
  return `<?xml version="1.0" encoding="utf-8"?>\n<config>\n  <serverID>${x(asked)}</serverID>\n  <serverAlias>${x(alias)}</serverAlias>\n` +
    `  <server>${x(host)}:${port}</server>\n  <port>${port}</port>\n  <SID></SID>\n</config>\n`;
}

// Art the client asked for that neither cache/ nor the art server has. Logged once per file, so you can see
// what's missing, and used to keep items without an icon off the Wheel of Fortune. A 404 from the art server
// is remembered in cache/missing-art.json; other failures (no connection) only until the server restarts.
function createArtLog(cacheDir, log){
  const file = path.join(cacheDir, 'missing-art.json');
  let gone = new Set();
  try { gone = new Set(JSON.parse(fs.readFileSync(file, 'utf8')).missing || []); } catch (e){}
  const failed = new Map();   // file -> when the art server couldn't be reached for it (tried again after RETRY_MS)
  const RETRY_MS = 10 * 60000;
  const key = rel => String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
  const failedNow = k => { const t = failed.get(k); if (t && Date.now() - t > RETRY_MS) failed.delete(k); return failed.has(k); };
  return {
    has: rel => !!rel && (gone.has(key(rel)) || failedNow(key(rel))),
    mark(rel, why){
      const k = key(rel);
      if (gone.has(k) || failedNow(k)) return;
      if (/HTTP 404|not cached/.test(why)){
        if (gone.size >= MAX_REMEMBERED) return;
        gone.add(k);
        later(file, () => ({ missing: [...gone].sort() }), cacheDir);
      } else { if (failed.size >= MAX_REMEMBERED) failed.clear(); failed.set(k, Date.now()); }
      log.info(`Missing art: ${k} (${why})`);
    },
  };
}

// The sign-in page's background (tools/login-page/login.css): login-map.jpg in art/. Found under another name too
// ("login-map (1).jpg", "Login-Map.JPG", a .png), or beside the server's files or the folder above them, so a
// download dropped in the wrong place still shows; the newest wins. Served at /login-map, which the offline cache
// (sw.js) leaves alone, so a new picture shows within a day (the browser keeps it that long).
function findLoginMap(artDir, root){
  const isMap = n => /^login-map.*\.(jpe?g|png)$/i.test(n);
  const exact = path.join(artDir, 'login-map.jpg');
  try { if (fs.statSync(exact).isFile()) return exact; } catch (e){}
  for (const dir of [artDir, root, path.dirname(root)]){
    let names = []; try { names = fs.readdirSync(dir).filter(isMap); } catch (e){ continue; }
    const files = names.map(n => path.join(dir, n)).filter(f => { try { return fs.statSync(f).isFile(); } catch (e){ return false; } });
    if (files.length) return files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  }
  return null;
}

// pages: { '/path': (URLSearchParams) => html or { body, type } } for pages the game itself serves (the coins page,
// the news ticker's movingText.txt).
// json: { onMessage, onClose } for the new client's /json socket (ws.js).
const ADMIN_PAGES = new Set(['/admin', '/coins']);
function adminOk(cfg, req){
  if (!cfg.adminPassword) return false;
  const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m) return false;
  const want = Buffer.from('admin:' + cfg.adminPassword), got = Buffer.from(Buffer.from(m[1], 'base64').toString('utf8'));
  return want.length === got.length && require('crypto').timingSafeEqual(want, got);
}

// Wrong admin passwords (Nov 28 2026, after a security scanner's visit): an address that sends 10 in 15 minutes is
// refused for the rest of the 15 minutes, and each is in the server window. (A request without a password, the
// browser asking for one, doesn't count.) The answer doesn't say what the user name is or where the password is kept.
// An IPv6 address counts as its /64 (netOf).
const adminFails = new Map(), ADMIN_FAILS = 10, ADMIN_WINDOW = 15 * 60e3;
function adminDenied(cfg, req, res, log){
  const ip = clientOf(req, req.socket?.remoteAddress).ip || '?', net = netOf(ip), now = Date.now();
  const recent = (adminFails.get(net) || []).filter(t => t > now - ADMIN_WINDOW);
  if (recent.length >= ADMIN_FAILS){ adminFails.set(net, recent); req.resume(); res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '900' }); res.end('Too many wrong passwords. Try again in 15 minutes.'); return true; }
  if (adminOk(cfg, req)) return false;
  if (req.headers.authorization){ recent.push(now); adminFails.set(net, recent); log.warn(`Wrong admin password from ${ip} (${recent.length} in 15 minutes)`); }
  if (adminFails.size > 1000) for (const [k, v] of adminFails) if (!v.some(t => t > now - ADMIN_WINDOW)) adminFails.delete(k);
  req.resume(); res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Server admin", charset="UTF-8"', 'Content-Type': 'text/plain' });
  res.end(cfg.adminPassword ? 'Admin password needed.' : 'Set adminPassword in config.json first.');
  return true;
}

function startHttp(cfg, root, log, pages = {}, faces = null, art = null, perf = null, json = null){
  const pub = path.join(root, 'public'), cache = path.resolve(root, cfg.cacheDir || 'cache');
  // The game's art (flash/, tiles/, _uiassets/, heroes/, fonts/ and the two backgrounds): kept out of git, in art/.
  const artDir = path.resolve(root, cfg.artDir || 'art');
  const clientFile = path.resolve(root, cfg.clientFile);
  const inflight = new Map();
  const send = (res, code, body, type) => { res.writeHead(code, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-cache' }); res.end(body); };
  // (the client's /assets/ files have the build's hash in their names, so they never change; art changes rarely)
  const cacheFor = file => file.includes(path.sep + 'assets' + path.sep) ? 'public, max-age=31536000, immutable' : file.startsWith(artDir + path.sep) ? 'public, max-age=86400' : 'no-cache';
  const sendFile = (res, file, extra = {}) => fs.readFile(file, (e, b) => e ? send(res, 404, 'Not found', 'text/plain') : (res.writeHead(200, { 'Content-Type': typeOf(file), 'Content-Length': b.length, 'Cache-Control': cacheFor(file), ...extra }), res.end(b)));
  // The game page gives a browser without one its browser id (security.js; the WebSocket handshake does too).
  const withDevice = req => { const who = clientOf(req, req.socket?.remoteAddress); return who.device ? {} : { 'Set-Cookie': deviceCookie(newDevice(), who.https) }; };
  // Historic heroes' portraits, images/icon/hero/N.png: Fox's own first, art/heroes/N.png (Dec 4 2026: "I have been
  // updating all the hero images. I would prefer them to be pulled from art/heroes/<ID>"); else Evony's own from the
  // cache, else from the Evony art server (kept in the cache; Nov 2026: "the original Evony portraits whenever
  // possible, and the DoA portraits as backup"); else DoA's (art/flash/images/icon/hero/); else "portrait unknown".
  // A blank 1-pixel stand-in counts as none. A number the art server hasn't got is remembered
  // (cache/hero-faces.json); if it can't be reached, no portrait is asked of it for 10 minutes.
  let faceServerDown = 0;
  const realFile = f => { try { const st = fs.statSync(f); return st.isFile() && st.size >= 100; } catch (e){ return false; } };
  // (art/heroes/N.png is sent to be checked each time it's shown: a picture changed there shows at once, and one
  // unchanged costs a "not modified", by its size and time)
  const sendOwnPortrait = (req, res, f) => {
    let st; try { st = fs.statSync(f); } catch (e){ return send(res, 404, 'Not found', 'text/plain'); }
    const tag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`, head = { 'Cache-Control': 'no-cache', ETag: tag, 'Last-Modified': st.mtime.toUTCString() };
    if (String(req?.headers?.['if-none-match'] || '').split(/\s*,\s*/).includes(tag)){ res.writeHead(304, head); return res.end(); }
    fs.readFile(f, (e, b) => e ? send(res, 404, 'Not found', 'text/plain') : (res.writeHead(200, { ...head, 'Content-Type': 'image/png', 'Content-Length': b.length }), res.end(b)));
  };
  const heroPortrait = async (req, res, n) => {
    const own = path.join(artDir, 'heroes', `${n}.png`);
    if (realFile(own)) return sendOwnPortrait(req, res, own);
    const rel = path.join('images', 'icon', 'hero', `${n}.png`), cached = path.join(cache, rel);
    if (realFile(cached)){ if (perf) perf.art.cache++; return sendFile(res, cached); }
    // (sent as no-store, so the browser and the web client's service worker ask again next time: Evony's own
    // turns up as soon as the cache or the art server has it)
    const backup = () => {
      const f = [path.join(artDir, 'flash', rel), UNKNOWN_FACE].find(realFile);
      if (!f) return send(res, 404, 'Not found', 'text/plain');
      fs.readFile(f, (e, b) => e ? send(res, 404, 'Not found', 'text/plain') : (res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': b.length, 'Cache-Control': 'no-store' }), res.end(b)));
    };
    if (!cfg.assetCdn || faces?.missing(n) || Date.now() < faceServerDown || fs.existsSync(cached) || (!inflight.has(rel) && inflight.size >= MAX_FETCHES)) return backup();
    const fetchStart = perf?.now();
    try {
      if (!inflight.has(rel)){
        inflight.set(rel, fetchUpstream(cfg.assetCdn.replace(/\/$/, '') + `/images/icon/hero/${n}.png`)
          .then(b => { fs.mkdirSync(path.dirname(cached), { recursive: true }); fs.writeFileSync(cached, b); return b; })
          .finally(() => setTimeout(() => inflight.delete(rel), 1000)));
      }
      const b = await inflight.get(rel);
      if (perf) perf.record('art', rel, perf.now() - fetchStart);
      if (b.length < 100){ faces?.markMissing(n); return backup(); }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': b.length, 'Cache-Control': 'public, max-age=86400' }); res.end(b);
    } catch (e){
      if (perf) perf.record('art', rel, perf.now() - fetchStart);
      if (/HTTP (403|404|410)/.test(e.message)) faces?.markMissing(n);   // (some art servers say 403 for a file they haven't got)
      else if (/^HTTP 5|timeout|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|socket hang up/i.test(e.message)){
        if (Date.now() >= faceServerDown) log.info(`The art server (${cfg.assetCdn}) couldn't be reached for hero portraits (${e.message}); DoA's are used for 10 minutes`);
        faceServerDown = Date.now() + 10 * 60000;
      }
      backup();
    }
  };

  // /logfile/<date>/<xx>/<xx>/<hash>.xml from the official report host: only battle*.evony.com, only that shape of path.
  const reportXml = async (res, p, query) => {
    const m = /^\/logfile\/(\d{8})\/([0-9a-f]{2})\/([0-9a-f]{2})\/([0-9a-f]{32})\.xml$/i.exec(p);
    if (!m) return send(res, 404, 'Not a battle report.', 'text/plain');
    const host = String(query.get('host') || cfg.live?.reportHost || cfg.reportHost || 'battlena62.evony.com').toLowerCase();
    if (!/^battle[a-z]{0,8}\d{0,4}\.evony\.com$/.test(host)) return send(res, 400, 'Battle reports come from a battle*.evony.com host.', 'text/plain');
    const file = path.join(cache, require('./battlelog').reportCacheName(host), m[1], m[2].toLowerCase(), m[3].toLowerCase(), m[4].toLowerCase() + '.xml');
    if (fs.existsSync(file)) return sendFile(res, file);
    try {
      const b = await fetchReport(host, p);
      const head = b.toString('utf8', 0, 300);
      if (!/^\s*</.test(head) || /<(!doctype\s+)?html/i.test(head)) return send(res, 404, `${host} has no report there.`, 'text/plain');
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, b);
      // (kept with this server's battles only if it is this server's report: a CC2 link opened in the NA62 copy is
      // shown, and the CC2 copy keeps it when it next starts, from the cache)
      try { if (!cfg.live?.reportHost || host === String(cfg.live.reportHost).toLowerCase()) json?.book?.link(p, host, b.toString('utf8')); } catch (e){}
      res.writeHead(200, { 'Content-Type': TYPES['.xml'], 'Content-Length': b.length }); res.end(b);
    } catch (e){ send(res, 502, `Couldn't get the report from ${host} (${e.message}).`, 'text/plain'); }
  };
  // A report from the official host: each try on a fresh connection, three tries (12 seconds of silence ends one), and
  // pages asking for the same report at once share the fetch. Each fetch is logged with how long it took.
  const reportFetches = new Map();
  const fetchReport = (host, p) => {
    const key = p.toLowerCase();
    if (!reportFetches.has(key)) reportFetches.set(key, (async () => {
      const t0 = Date.now(), secs = () => ((Date.now() - t0) / 1000).toFixed(1);
      for (let n = 1; ; n++){
        try {
          const b = await fetchUpstream(`http://${host}${p}`, 0, { fresh: true, timeout: cfg.reportTimeoutMs || 12000 });
          log.info(`Battle report ${p.slice(9)} from ${host}: ${b.length} bytes in ${secs()} s${n > 1 ? ` (try ${n})` : ''}`);
          return b;
        } catch (e){
          if (n >= 3 || /^HTTP 4/.test(e.message)){ log.info(`Battle report ${p.slice(9)} from ${host}: ${e.message} after ${secs()} s, ${n} tr${n > 1 ? 'ies' : 'y'}`); throw e; }
          log.info(`Battle report ${p.slice(9)} from ${host}: ${e.message} after ${secs()} s, trying again`);
          await new Promise(r => setTimeout(r, 1000 * n));
        }
      }
    })().finally(() => reportFetches.delete(key)));
    return reportFetches.get(key);
  };

  // The official battle report viewer, WarReport.swf, which the report page reads its look from: your copy in the
  // client folder, else the one fetched once from the official download host (warReportUrl) and kept in the cache.
  // Without it the page shows the report in the game's own report view.
  let warFailed = 0;
  const warReport = async res => {
    for (const f of [path.join(path.dirname(clientFile), 'WarReport.swf'), path.join(cache, 'WarReport.swf')]) if (fs.existsSync(f)) return sendFile(res, f);
    if (Date.now() - warFailed < 10 * 60000) return send(res, 404, 'No WarReport.swf.', 'text/plain');
    const url = cfg.warReportUrl || 'http://download1.evony.com/WarReport.swf';
    try {
      const b = await fetchUpstream(url);
      if (!/^[CFZ]WS/.test(b.toString('latin1', 0, 3))) throw new Error('not a SWF');
      fs.mkdirSync(cache, { recursive: true }); fs.writeFileSync(path.join(cache, 'WarReport.swf'), b);
      log.info(`Saved the battle report viewer (${url}) in the cache`);
      res.writeHead(200, { 'Content-Type': TYPES['.swf'], 'Content-Length': b.length }); res.end(b);
    } catch (e){ warFailed = Date.now(); log.info(`No battle report viewer: ${url}: ${e.message} (put WarReport.swf in the client folder)`); send(res, 404, 'No WarReport.swf.', 'text/plain'); }
  };

  const srv = http.createServer(async (req, res) => {
    let p, query;
    try { const u = new URL(req.url, 'http://x'); p = decodeURIComponent(u.pathname); query = u.searchParams; } catch (e){ return send(res, 400, 'Bad path', 'text/plain'); }
    // Flex's HTTPService turns a GET with an XML content type into a POST, so RoboEvony POSTs for config.xml.
    if (p === '/config.xml' && req.method === 'POST'){ req.resume(); return send(res, 200, botConfig(cfg, req.headers.host), TYPES['.xml']); }
    // The admin page's sign-in background upload (admin.js): the picture's own bytes, sent by the page's script, up
    // to 8 MB; the page (game.admin) checks its token and saves it where findLoginMap looks first.
    if (req.method === 'POST' && p === '/admin/login-map' && pages[p]){
      if (adminDenied(cfg, req, res, log)) return;
      const body = await new Promise(done => { const parts = []; let n = 0; req.on('data', d => { n += d.length; if (n > 8 * 1048576){ done(null); req.destroy(); } else parts.push(d); }); req.on('end', () => done(Buffer.concat(parts))); req.on('error', () => done(null)); });
      if (body == null) return send(res, 413, 'The picture is over 8 MB.', 'text/plain');
      try { const r = pages[p](query, body); return send(res, r.ok ? 200 : 400, JSON.stringify(r), 'application/json; charset=utf-8'); }
      catch (e){ log.error(`${p}: ${e.message}`); return send(res, 500, JSON.stringify({ ok: false, msg: 'Server error: ' + e.message }), 'application/json; charset=utf-8'); }
    }
    // The Battle Calculator page's battles (pages.js calcJson): POST /calc.json, a few KB of JSON, from anyone (it
    // works a battle out and changes nothing); pages.js keeps an address to 60 a minute.
    if (p === '/calc.json' && pages[p]){
      const J = 'application/json; charset=utf-8';
      if (req.method !== 'POST'){ req.resume(); return send(res, 405, JSON.stringify({ ok: 0, msg: 'Use the Battle Calculator page.' }), J); }
      const body = await new Promise(done => { let b = ''; req.setEncoding('utf8'); req.on('data', d => { if (b == null) return; b += d; if (b.length > 16000){ b = null; req.destroy(); done(null); } }); req.on('end', () => done(b)); req.on('error', () => done(null)); });
      if (body == null) return send(res, 413, JSON.stringify({ ok: 0, msg: 'Too much.' }), J);
      try { return send(res, 200, JSON.stringify(pages[p](query, body, clientOf(req, req.socket?.remoteAddress))), J); }
      catch (e){ log.error(`${p}: ${e.message}`); return send(res, 500, JSON.stringify({ ok: 0, msg: 'Server error.' }), J); }
    }
    // Gift links (giftlinks.js): /gift?id= (the page, with Discord's preview tags, and what this browser's lord can do
    // with it) and POST /gift/claim (its Collect button). Both read who is asking: the address, the browser id and the
    // aow_session sign-in cookie. A claim must come from the site's own page (Sec-Fetch-Site / Origin), and the
    // cookie is SameSite=Lax, so another site can't collect for a lord.
    if ((p === '/gift' || p === '/gift/claim') && pages[p]){
      const ck = (String(req.headers.cookie || '').match(/(?:^|;\s*)aow_session=([^;]+)/) || [])[1];
      let session = null; try { session = ck ? decodeURIComponent(ck) : null; } catch (e){}
      const who = { ...clientOf(req, req.socket?.remoteAddress), session };
      const J = 'application/json; charset=utf-8';
      if (p === '/gift/claim'){
        if (req.method !== 'POST'){ req.resume(); return send(res, 405, JSON.stringify({ ok: 0, msg: 'Use the Collect button.' }), J); }
        const site = String(req.headers['sec-fetch-site'] || ''), origin = String(req.headers.origin || '');
        let sameOrigin = !origin; try { if (origin) sameOrigin = new URL(origin).host === String(req.headers.host || ''); } catch (e){ sameOrigin = false; }
        if ((site && site !== 'same-origin') || !sameOrigin){ req.resume(); return send(res, 403, JSON.stringify({ ok: 0, msg: 'Collect gifts from their page on this site.' }), J); }
        const body = await new Promise(done => { let b = ''; req.setEncoding('utf8'); req.on('data', d => { b += d; if (b.length > 4000){ b = null; req.destroy(); } }); req.on('end', () => done(b)); req.on('error', () => done(null)); });
        if (body == null) return send(res, 413, JSON.stringify({ ok: 0, msg: 'Too much.' }), J);
        try { return send(res, 200, JSON.stringify(pages[p](query, body, who)), J); }
        catch (e){ log.error(`${p}: ${e.message}`); return send(res, 500, JSON.stringify({ ok: 0, msg: 'Server error.' }), J); }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD'){ req.resume(); return send(res, 405, 'Method not allowed', 'text/plain'); }
      try { const r = pages[p](query, null, who); return send(res, 200, r.body, r.type); }
      catch (e){ log.error(`${p}: ${e.message}`); return send(res, 500, 'Server error.', 'text/plain'); }
    }
    // The admin page's forms (its actions) come as POSTs: their fields join the query, with _post set.
    if (req.method === 'POST' && ADMIN_PAGES.has(p)){
      if (adminDenied(cfg, req, res, log)) return;
      const body = await new Promise(done => { let b = ''; req.setEncoding('utf8'); req.on('data', d => { b += d; if (b.length > 200000){ b = null; req.destroy(); } }); req.on('end', () => done(b)); req.on('error', () => done(null)); });
      if (body == null) return send(res, 413, 'Too much.', 'text/plain');
      for (const [k, v] of new URLSearchParams(body)) query.set(k, v);
      query.set('_post', '1');
    } else if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain');
    // The game. /reset?token=... is the password reset form, which the client draws from the same page.
    if (p === '/' || p === '/index.html' || p === '/reset' || p === '/reset/') return sendFile(res, path.join(pub, 'index.html'), withDevice(req));
    // The new JavaScript client (client-js, built into public/play): no Flash needed.
    if (p === '/play' || p === '/play/') return fs.existsSync(path.join(pub, 'play', 'index.html')) ? sendFile(res, path.join(pub, 'play', 'index.html'))
      : send(res, 404, 'The new client is not built yet (public/play is missing).', 'text/plain');
    // The admin page and the debug menu: only with the admin password (config.json's adminPassword, user "admin").
    if (ADMIN_PAGES.has(p) && adminDenied(cfg, req, res, log)) return;
    // (a page returns its HTML, or { body, type })
    if (pages[p]){ try { const r = pages[p](query); if (r?.redirect){ res.writeHead(303, { Location: r.redirect, 'Cache-Control': 'no-cache' }); return res.end(); } if (r?.filename){ res.writeHead(200, { 'Content-Type': r.type, 'Content-Length': Buffer.byteLength(r.body), 'Content-Disposition': `attachment; filename="${String(r.filename).replace(/[^\w.-]/g, '_')}"`, 'Cache-Control': 'no-cache' }); return res.end(r.body); } return typeof r === 'string' ? send(res, 200, r, TYPES['.html']) : send(res, 200, r.body, r.type); } catch (e){ log.error(`${p}: ${e.message}`); return send(res, 500, 'Server error', 'text/plain'); } }
    if (p === '/config2.xml') return send(res, 200, config2(cfg), TYPES['.xml']);
    // Battle report links. The official site's battle*.evony.com/default.html?logfile/<date>/<xx>/<xx>/<hash>.xml
    // needs Flash; here the same address (only the host changes) is the new client drawing the report, and
    // /logfile/... is the report's XML, fetched once from the official report host (?host=, else reportHost) and
    // kept in cache/logfile.
    if (p === '/default.html') return fs.existsSync(path.join(pub, 'play', 'index.html')) ? sendFile(res, path.join(pub, 'play', 'index.html'))
      : send(res, 404, 'The new client is not built yet (public/play is missing).', 'text/plain');
    // (live mode only, or with reportHost set: security review, Nov 28 2026)
    if (/^\/logfile\//i.test(p)) return cfg.live || cfg.reportHost ? reportXml(res, p, query) : send(res, 404, 'Not found', 'text/plain');
    // Live mode: the recorder (recorder.js): its page and its files, an hour each.
    if (json?.recorder){
      if (p === '/recordings') return send(res, 200, require('./recorder').recordingsPage(json.recorder, json.upstream), TYPES['.html']);
      const rf = p.match(/^\/recordings\/([^/]+)$/);
      let file = null; try { file = rf && json.recorder.file(decodeURIComponent(rf[1])); } catch (e){}
      if (rf) return file && fs.existsSync(file)
        ? (res.writeHead(200, { 'Content-Type': /\.gz$/.test(file) ? 'application/gzip' : 'application/x-ndjson; charset=utf-8', 'Content-Disposition': `attachment; filename="${path.basename(file)}"`, 'Cache-Control': 'no-cache' }), fs.createReadStream(file).pipe(res))
        : send(res, 404, 'No such recording.', 'text/plain');
    }
    // Live mode: the battle capture (battlelog.js): the list, the file, and each kept report for the report page.
    if (json?.book){
      if (p === '/battles') return send(res, 200, require('./battlepage').battlesPage(json.book, query), TYPES['.html']);
      if (p === '/battles.jsonl') return fs.existsSync(json.book.file)
        ? (res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Content-Disposition': 'attachment; filename="battles.jsonl"', 'Cache-Control': 'no-cache' }), fs.createReadStream(json.book.file).pipe(res))
        : send(res, 200, '', 'application/x-ndjson; charset=utf-8');
      const kept = /^\/battle\/([0-9a-f]{20})\.xml$/.exec(p);
      if (kept){ const r = json.book.all().find(x => x.key === kept[1]); return r?.xml ? send(res, 200, r.xml, TYPES['.xml']) : send(res, 404, 'That battle isn\'t kept here.', 'text/plain'); }
    }
    if (p.toLowerCase() === '/warreport.swf') return warReport(res);
    // For Firefox (no unsigned extensions): a userscript for Violentmonkey or Tampermonkey that sends battle report
    // links here. Opening this address with one of them installed offers to install it, with this server's address.
    if (p === '/evony-reports.user.js') return send(res, 200, userscript(`http://${cfg.host}:${cfg.httpPort}`), 'text/javascript; charset=utf-8');
    // RoboEvony (patched to take an address as its server): it reads config.xml from the address you type and
    // expects serverID to repeat it, then connects to <server>, here host:port.
    if (p === '/config.xml') return send(res, 200, botConfig(cfg, req.headers.host), TYPES['.xml']);
    if (p === '/crossdomain.xml') return send(res, 200, CROSSDOMAIN, TYPES['.xml']);
    if (p.toLowerCase() === '/' + path.basename(clientFile).toLowerCase()) return sendFile(res, clientFile);
    let rel = path.normalize(p).replace(/^([/\\])+/, '');
    if (rel.startsWith('..') || path.isAbsolute(rel)) return send(res, 400, 'Bad path', 'text/plain');
    const local = path.join(pub, rel);
    if (local.startsWith(pub + path.sep) && fs.existsSync(local) && fs.statSync(local).isFile()) return sendFile(res, local);
    if (/^login-map(\.jpg)?$/i.test(rel)){ const f = findLoginMap(artDir, root); return f ? sendFile(res, f, { 'Cache-Control': 'public, max-age=86400' }) : send(res, 404, 'Not found', 'text/plain'); }
    // A historic hero's portrait (images/icon/hero/N.png): Fox's (art/heroes/) first, then Evony's own, then DoA's,
    // then "portrait unknown".
    const face = /^(?:flash[\\/])?images[\\/]icon[\\/]hero[\\/](\d{1,6})\.png$/.exec(rel);
    if (face) return heroPortrait(req, res, Number(face[1]));
    const artFile = path.join(artDir, rel);
    if (artFile.startsWith(artDir + path.sep) && fs.existsSync(artFile) && fs.statSync(artFile).isFile()) return sendFile(res, artFile);
    // DoA's art folders keep the buff bar's icons a level or two up from where the client asks:
    // /flash/images/icon/shop/fleetfeet.png as art/flash/shop/fleetfeet.png, /flash/images/EmbedImages/buffer/peace.png
    // as art/flash/peace.png (in DoA's download those are blank 1-pixel files, which don't count).
    const up = /^flash[\\/]images[\\/](?:icon|EmbedImages[\\/]buffer)[\\/](.+)$/.exec(rel);
    if (up){ const f = path.join(artDir, 'flash', up[1]); if (f.startsWith(artDir + path.sep) && realFile(f)) return sendFile(res, f); }
    // Else our own stand-in buff icons (buffIcons.js; Fox, Nov 28 2026: a lord given Fleet Feet saw no icon on his
    // buff bar): at once for the pictures no art server has (the Flash client's built-in ones, and our own buffs), and
    // for the shop's when the Evony art server hasn't got them either. Sent no-store, so the real one is used as soon
    // as it turns up.
    const standIn = BUFF_ICONS[rel.replace(/\\/g, '/').replace(/^flash\//, '')];
    const sendStandIn = () => { const b = Buffer.from(standIn); res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Content-Length': b.length, 'Cache-Control': 'no-store' }); res.end(b); };
    // Not in art/: this client's /flash/... is the Evony client's own images/..., from the cache or the Evony art
    // server (assetCdn), the same as the Evony server's.
    // Nothing else goes there: any other address that isn't a file here is simply not found.
    if (/^flash[\\/]/.test(rel)) rel = rel.slice(6);
    else if (!/^images[\\/]/.test(rel)) return send(res, 404, 'Not found', 'text/plain');
    const cached = path.join(cache, rel);
    if (!cached.startsWith(cache + path.sep)) return send(res, 400, 'Bad path', 'text/plain');
    if (fs.existsSync(cached)){ if (perf) perf.art.cache++; return sendFile(res, cached); }
    if (standIn && /^images[\\/](?:EmbedImages|icon[\\/]aow)[\\/]/.test(rel)) return sendStandIn();
    // Art the art server doesn't have (or couldn't be reached for, in the last 10 minutes) is answered at once
    // instead of asking it again every time the client wants that file.
    if (art?.has(rel)){ if (perf) perf.art.missing++; return standIn ? sendStandIn() : send(res, 404, 'Not found', 'text/plain'); }
    if (!cfg.assetCdn){ art?.mark(rel, 'not cached, and no assetCdn is set'); if (perf) perf.art.missing++; return standIn ? sendStandIn() : send(res, 404, 'Not found', 'text/plain'); }
    if (!ART_EXT.test(rel) || rel.length > 200) return standIn ? sendStandIn() : send(res, 404, 'Not found', 'text/plain');
    if (!inflight.has(rel) && inflight.size >= MAX_FETCHES) return standIn ? sendStandIn() : send(res, 503, 'Busy: try again in a moment.', 'text/plain');
    const fetchStart = perf?.now();
    try {
      if (!inflight.has(rel)){
        inflight.set(rel, fetchUpstream(cfg.assetCdn.replace(/\/$/, '') + '/' + rel.split(path.sep).map(encodeURIComponent).join('/'))
          .then(b => { fs.mkdirSync(path.dirname(cached), { recursive: true }); fs.writeFileSync(cached, b); return b; })
          .finally(() => setTimeout(() => inflight.delete(rel), 1000)));
      }
      const b = await inflight.get(rel);
      if (perf) perf.record('art', rel, perf.now() - fetchStart);
      res.writeHead(200, { 'Content-Type': typeOf(rel), 'Content-Length': b.length }); res.end(b);
    } catch (e){
      if (perf){ perf.art.missing++; perf.record('art', rel, perf.now() - fetchStart); }
      log.debug(`asset ${rel}: ${e.message}`);
      art?.mark(rel, `art server: ${e.message}`);
      if (standIn) sendStandIn(); else send(res, 404, 'Not found', 'text/plain');
    }
  });
  srv.on('error', e => { log.error(`Web server could not listen on port ${cfg.httpPort}: ${e.code || e.message}`); process.exitCode = 1; });
  // Ruffle (no Flash needed): /ruffle.html runs the client in any modern browser, its game socket over /ws.
  // (in live mode the Ruffle bridge goes to the official server too)
  // (security review, Nov 28 2026: the bridge only when the Flash client is on, or in live mode)
  require('./ws').attachSocketBridge(srv, cfg.bridge?.host || '127.0.0.1', cfg.bridge?.port || cfg.gamePort, log, json ? { ...json, perf, flashBridge: !!(cfg.flashClient || cfg.live || cfg.mode === 'live'), deflate: cfg.wsDeflate !== false } : null);   // (wsDeflate: false in config.json turns /json's compression off)
  srv.listen(cfg.httpPort, () => log.info(`${cfg.serverName || 'Age of War'} is running: players open ${cfg.publicUrl || `http://${cfg.host}:${cfg.httpPort}`}/ in a browser; the admin page is /admin (user admin, password in config.json)`));
  return srv;
}

module.exports = { startHttp, config2, botConfig, createFacePool, createArtLog, findLoginMap };
