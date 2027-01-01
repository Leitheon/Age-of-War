'use strict';
// End-to-end test: plays the Flash client's side of the protocol against a real server instance.
// Run with `npm test`. Needs client/EvonyClient1921.swf like the server itself.
// The faithful game's rules even on the mod branch (rules.js leaves out src/data/mod-rules.json); the mod's own
// sheet is checked on its own below, where it exists.
process.env.EVONY_FAITHFUL = '1';
const net = require('net');
const http = require('http');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const amf3 = require('../src/amf3');
const { main } = require('../src/server');

const PORTS = { httpPort: 18080, gamePort: 19443, policyPort: 18843 };
const protocol = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'protocol.json'), 'utf8'));
let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) failures++; };

// Checks a value against the client's declared field types, the way the bean constructors read it.
function validate(bean, obj, where, problems){
  const def = protocol.beans[bean];
  if (!def){ problems.push(`${where}: no definition for ${bean}`); return; }
  for (const [k, v] of Object.entries(obj)){
    const f = def.fields[k];
    if (!f) continue; // the client ignores fields it doesn't read
    const check = (val, at) => {
      if (val === null || val === undefined) return;
      const t = f.type;
      if (t === 'int' || t === 'Number' || t === 'uint'){ if (typeof val !== 'number') problems.push(`${at}: expected ${t}, got ${typeof val}`); }
      else if (t === 'String'){ if (typeof val !== 'string') problems.push(`${at}: expected String, got ${typeof val}`); }
      else if (t === 'Boolean'){ if (typeof val !== 'boolean') problems.push(`${at}: expected Boolean, got ${typeof val}`); }
      else if (protocol.beans[t]){ if (typeof val !== 'object' || Array.isArray(val)) problems.push(`${at}: expected ${t} object`); else validate(t, val, at, problems); }
    };
    if (f.array){ if (!Array.isArray(v)) problems.push(`${where}.${k}: expected array`); else v.forEach((x, i) => check(x, `${where}.${k}[${i}]`)); }
    else check(v, `${where}.${k}`);
  }
}

class FakeClient {
  constructor(port){
    this.sock = net.connect(port, '127.0.0.1'); this.buf = Buffer.alloc(0); this.inbox = []; this.waiters = [];
    this.sock.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this.drain(); });
  }
  ready(){ return new Promise(r => this.sock.once('connect', r)); }
  drain(){
    while (this.buf.length >= 4){
      const head = this.buf.readUInt32BE(0), len = head & 0x7fffffff;
      if (this.buf.length < 4 + len) return;
      let p = this.buf.subarray(4, 4 + len); this.buf = this.buf.subarray(4 + len);
      if (head & 0x80000000) p = zlib.inflateSync(p);
      const msg = amf3.decode(p); this.inbox.push(msg); (this.order = this.order || []).push(msg);
      this.waiters = this.waiters.filter(w => { const i = this.inbox.findIndex(w.match); if (i < 0) return true; w.resolve(this.inbox.splice(i, 1)[0]); return false; });
    }
  }
  send(cmd, data){ const b = amf3.encode({ cmd, data }); const h = Buffer.alloc(4); h.writeUInt32BE(b.length); this.sock.write(Buffer.concat([h, b])); }
  wait(cmd, ms = 4000, pred = () => true){
    const match = m => m.cmd === cmd && pred(m.data);
    const i = this.inbox.findIndex(match); if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => { const w = { match, resolve }; this.waiters.push(w); setTimeout(() => reject(new Error('timed out waiting for ' + cmd)), ms); });
  }
  async call(cmd, data, replyCmd = cmd){
    this.send(cmd, data); const r = (await this.wait(replyCmd)).data;
    const bean = protocol.replies[replyCmd], problems = [];
    if (bean) validate(bean, r, replyCmd, problems);
    if (problems.length){ failures++; console.log(`FAIL ${replyCmd} reply types: ${problems.slice(0, 6).join('; ')}`); }
    return r;
  }
  close(){ this.sock.destroy(); }
}

const policyRequest = port => new Promise((resolve, reject) => {
  const s = net.connect(port, '127.0.0.1', () => s.write('<policy-file-request/>\0'));
  let got = ''; s.on('data', d => got += d); s.on('close', () => resolve(got)); s.on('error', reject);
});
// (the admin pages need the admin password, and the debug menu's changes its token: srv.game.adminToken)
const ADMIN = { pw: 'test-admin-pw', token: '' };
const adminify = p => /^\/coins\?/.test(p) && ADMIN.token ? p + '&t=' + ADMIN.token : p;
const get = p => new Promise((resolve, reject) => http.get(`http://127.0.0.1:${PORTS.httpPort}${adminify(p)}`, /^\/(coins|admin)\b/.test(p) ? { headers: { Authorization: 'Basic ' + Buffer.from('admin:' + ADMIN.pw).toString('base64') } } : {}, res => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c), type: res.headers['content-type'], headers: res.headers })); }).on('error', reject));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha1 = s => crypto.createHash('sha1').update(s).digest('hex');

(async () => {
  // AMF3 round trip, including references, negatives, doubles and nesting.
  const sample = { cmd: 'x', data: { a: 1, b: -5, c: 268435456, d: 3.5, s: 'hello', s2: 'hello', arr: [1, 'two', { three: 3 }], t: true, n: null, deep: { list: [] } } };
  ok(JSON.stringify(amf3.decode(amf3.encode(sample))) === JSON.stringify(sample), 'AMF3 encode/decode round trip');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evony-test-'));
  // The tests were written for a richer first city than the live game's (which has only a Town Hall): a Cottage, four
  // fields and plenty of resources. The live start is checked on its own further down. (Age of War's level 1 Walls in
  // every city, startWalls, and its gold in place of cents, noCents, are off for the live checks and tested on their own;
  // so are troops eating a tenth of live's upkeep, troopUpkeep, and prestige never lost, battlePrestige.losses and
  // alliances.quitPrestigeRate. The "I'm not an alt" question for accounts under a day old, security.altCheck, is off
  // too: the test accounts are minutes old; and so is agreeing to the server rules to sign up, security.signupRules.
  // Both are tested on their own.)
  fs.writeFileSync(path.join(dataDir, 'rules.json'), JSON.stringify({ startWalls: 0, noCents: false, troopUpkeep: 1, battlePrestige: { losses: true }, alliances: { quitPrestigeRate: 0.1, memberCap: 0 }, heroAutoLevel: false, innRestock: false, prisonersNeedNoSeat: false, reports: { heroCapture: true, itemOpened: true, reinforcements: true, outcomeInTitle: false }, historicHeroes: { questFree: false, moveDaily: false }, draft: { undraftable: true }, war: { required: true }, policies: { targetHours: 0 }, security: { altCheck: { hours: 0 }, signupRules: false }, npcConquest: { layout: { keepCottages: null } }, dynamiteFullDemolish: false, mayorExp: 0, start: { resources: { food: 200000, wood: 200000, stone: 200000, iron: 200000, gold: 50000 },
    population: 100, taxRate: 20, productionRate: 100, buildings: { '0': [1, 1], '1001': [7, 1], '1002': [4, 1], '1003': [5, 1], '1004': [6, 1] } } }));
  const srv = main({ ...PORTS, dataDir, cacheDir: path.join(dataDir, 'cache'), speed: 600, logLevel: 'warn', embedded: true, assetCdn: '', flashClient: true, legacyLogin: true, adminPassword: ADMIN.pw });
  ADMIN.token = srv.game.adminToken;
  // A research counts in a city up to its Academy's level (rules.academyPerCity, castle.techLevel; Fox, Dec 9 2026).
  // The checks written before that give a lord research without building Academies, as a lord's research counted in
  // every city then; they run with the rule off, and the check of the rule itself (below, "research counts in a city
  // only up to its Academy's level") turns it on.
  srv.game.rules.academyPerCity = false;
  await sleep(400);
  try {
    ok((await policyRequest(PORTS.policyPort)).includes('<allow-access-from domain="*" to-ports="*"/>'), 'policy port answers <policy-file-request/>');
    ok((await policyRequest(PORTS.gamePort)).includes('cross-domain-policy'), 'game port also answers the policy request');

    const cfg = await get('/config2.xml');
    ok(cfg.status === 200 && cfg.body.toString().includes(`<port>${PORTS.gamePort}</port>`) && cfg.body.toString().includes('<debugMode>true</debugMode>'), 'config2.xml points the client at this server in debug mode');
    const swf = await get('/EvonyClient1921.swf');
    ok(swf.status === 200 && swf.body.subarray(0, 3).toString() === 'CWS', 'the client file is served');
    const home = (await get('/')).body.toString();
    ok(/\/assets\/index-[\w]+\.js/.test(home) && home.includes('<script src="/welcome"></script>'), 'the home page is the web client');
    {
      // The sign-in page (tools/login-page): its own map, marks and fonts, all shipped in public/assets; DoA's painting
      // and Trajan Pro unused; the login page's smoke canvas gone from the bundle.
      const cssUrl = (home.match(/href="(\/assets\/login-aow\w+\.css)"/) || [])[1], css = cssUrl ? (await get(cssUrl)).body.toString() : '';
      const urls = [...css.matchAll(/url\((\/assets\/[^)]+)\)/g)].map(m => m[1]), got = await Promise.all(urls.map(u => get(u)));
      const bundle = (await get(home.match(/\/assets\/index-aow\w+\.js/)[0])).body.toString();
      ok(!!cssUrl && urls.length >= 5 && got.every(r => r.status === 200) && !/login-bg|Trajan/i.test(css) && /url\(\/login-map\)/.test(css) && !/className:"login-haze"\}\),t\.jsx\(\w+,\{\}\)/.test(bundle),
        `the sign-in page shows the map round Atlantis (art/login-map.jpg; else its own drawn map) with free fonts (${urls.length} files, all here), not DoA's background or Trajan Pro`);
      // Its picture: art/login-map.jpg, or a download under another name ("login-map (1).JPG", a .png), or one left
      // beside the server's files; the newest wins; none: the drawn map. /login-map serves what's found.
      const { findLoginMap } = require('../src/http'), tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'aow-lm-'));
      const art = path.join(tmp, 'srv', 'art'); fs.mkdirSync(art, { recursive: true });
      const none = findLoginMap(art, path.join(tmp, 'srv'));
      fs.writeFileSync(path.join(tmp, 'srv', 'Login-Map.PNG'), 'x'); const beside = findLoginMap(art, path.join(tmp, 'srv'));
      fs.writeFileSync(path.join(art, 'login-map (1).JPG'), 'x'); const renamed = findLoginMap(art, path.join(tmp, 'srv'));
      fs.writeFileSync(path.join(art, 'login-map.jpg'), 'x'); const exact = findLoginMap(art, path.join(tmp, 'srv'));
      fs.rmSync(tmp, { recursive: true, force: true });
      // The admin page's upload: the password and the page's token; a JPEG or PNG only; saved where the lookup looks
      // first, the other pictures there removed. (The saving is tried on a scratch folder, not the real art/.)
      const upload = (t, body, auth = true) => new Promise((resolve, reject) => {
        const rq = http.request({ host: '127.0.0.1', port: PORTS.httpPort, path: '/admin/login-map?t=' + t, method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'Content-Length': body.length, ...(auth ? { Authorization: 'Basic ' + Buffer.from('admin:' + ADMIN.pw).toString('base64') } : {}) } },
          res => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString() })); });
        rq.on('error', reject); rq.end(body);
      });
      const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
      const noAuth = await upload(srv.game.adminToken, JPG, false), badTok = await upload('wrong', JPG), notPic = await upload(srv.game.adminToken, Buffer.from('<html>hello</html>'));
      const G = srv.game, scratch = fs.mkdtempSync(path.join(require('os').tmpdir(), 'aow-up-')), lm0 = G.loginMap;
      fs.writeFileSync(path.join(scratch, 'login-map (1).jpg'), 'old');
      G.loginMap = () => ({ file: findLoginMap(scratch, scratch), dir: scratch });
      const saved = G.admin.saveLoginMap(new URLSearchParams({ t: srv.game.adminToken }), JPG), after = fs.readdirSync(scratch);
      const shown = (await get('/admin')).body.toString();
      G.loginMap = lm0; fs.rmSync(scratch, { recursive: true, force: true });
      ok(noAuth.status === 401 && badTok.status === 400 && /expired/.test(badTok.body) && notPic.status === 400 && /isn't a JPEG or PNG/.test(notPic.body)
        && saved.ok && after.join() === 'login-map.jpg' && /id="lm-file"/.test(shown) && G.security.db.audit.some(x => x.action === 'uploaded the sign-in background'),
        'the admin page uploads the sign-in background (password and token; JPEG or PNG only) and saves it as art/login-map.jpg, the old ones removed');
      const real = findLoginMap(path.join(__dirname, '..', 'art'), path.join(__dirname, '..')), served = await get('/login-map');
      ok(none === null && /Login-Map\.PNG$/.test(beside || '') && /login-map \(1\)\.JPG$/.test(renamed || '') && /art[\\/]login-map\.jpg$/.test(exact || '') && served.status === (real ? 200 : 404),
        'the sign-in background is found as art/login-map.jpg, under a download\'s name, or beside the server; /login-map serves it' + (real ? '' : ' (none here)'));
    }
    {
      // The banner across the top: the Discord invite after the welcome line, unless config.json names another link.
      let own = {}; try { own = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')); } catch (e){}
      const want = own.welcomeLink ?? 'https://discord.gg/cdCAFYTwxZ', js = (await get('/welcome.js')).body.toString();
      const win = {}; new Function('window', js)(win);
      ok(win.AOW_LINK === want && typeof win.AOW_WELCOME === 'string', 'the banner at the top carries the Discord invite');
    }
    ok((await get('/coins?user=Tester')).status === 200 && (await new Promise(r => http.get(`http://127.0.0.1:${PORTS.httpPort}/admin`, res => { res.resume(); r(res.statusCode); }))) === 401, 'the admin pages need the admin password');

    const c = new FakeClient(PORTS.gamePort); await c.ready();
    c.send('gameClient.version', '091103_11');
    c.send('login', { user: 'Tester', pwd: sha1('secret') });
    const login = (await c.wait('server.LoginResponse')).data;
    ok(login.ok === 1, 'login succeeds and creates the lord');
    const problems = []; validate('LoginResponse', login, 'login', problems);
    ok(problems.length === 0, 'login reply matches the client\'s field types' + (problems.length ? ': ' + problems.slice(0, 8).join('; ') : ''));
    const p = login.player, castle = p.castles[0];
    ok(p.playerInfo.userName === 'Tester' && p.castles.length === 1, 'player has one city');
    ok(/^\d{4}\.\d{2}\.\d{2} \d{2}\.\d{2}\.\d{2}$/.test(p.currentDateTime), 'server time uses the client\'s YYYY.MM.DD HH.MM.SS format');
    ok(castle.buildings.some(b => b.positionId === -1 && b.typeId === 31 && b.level === 1), 'city starts with a level 1 Town Hall');
    ok(castle.name === 'City Name', `a new lord's city is called "City Name", as on the live game (${castle.name})`);
    // New lords build two buildings at once for their first 72 hours: the client's notice ("All new players can build
    // two buildings at one time in 72 hours.") and the buff icon it shows by itself from the account's creation time.
    {
      const n = new FakeClient(PORTS.gamePort); await n.ready();
      n.send('gameClient.version', '091103_11'); n.send('login', { user: 'Newcomer', pwd: sha1('fresh') });
      const np = (await n.wait('server.LoginResponse')).data.player, nq = srv.store.db.players[np.playerInfo.id], nc = np.castles[0].id;
      const b1 = await n.call('castle.newBuilding', { castleId: nc, positionId: 3, buildingType: 1 });
      const b2 = await n.call('castle.newBuilding', { castleId: nc, positionId: 4, buildingType: 1 });
      const b3 = await n.call('castle.newBuilding', { castleId: nc, positionId: 5, buildingType: 1 });
      const later = srv.game.items.buildSlots(nq, nq.createdAt + 72 * 3600000);
      ok(np.playerInfo.createrTime === nq.createdAt && b1.ok === 1 && b2.ok === 1 && b3.ok === -48 && later === 1,
        'a new lord builds two buildings at once for his first 72 hours (the client shows that buff from the account\'s creation time), then one');
      n.close();
      srv.store.db.players[p.playerInfo.id].createdAt -= 73 * 3600000;   // (the tests below expect a single builder)
    }

    const inside = await c.call('castle.getAvailableBuildingListInside', { castleId: castle.id });
    ok(inside.ok === 1 && inside.builingList.length > 5, `inside build menu lists ${inside.builingList.length} buildings`);
    const pr = []; validate('AvailableBuilingListResponse', inside, 'inside', pr); ok(pr.length === 0, 'build menu matches client types' + (pr.length ? ': ' + pr.slice(0, 5).join('; ') : ''));
    const cottage = inside.builingList.find(x => x.typeId === 1);
    ok(cottage && cottage.conditionBean.wood > 0 && cottage.conditionBean.time > 0, 'Cottage cost and time come from the client data');

    const bad = await c.call('castle.newBuilding', { castleId: castle.id, positionId: 3, buildingType: 2 });
    ok(bad.ok === -8 && /Rally Spot/.test(bad.errorMsg), 'Barracks without a Rally Spot is refused with the reason');

    c.send('castle.newBuilding', { castleId: castle.id, positionId: 3, buildingType: 1 });
    const started = await c.wait('server.BuildComplate', 3000, d => d.buildingBean.positionId === 3 && d.buildingBean.status === 1);
    ok((await c.wait('castle.newBuilding')).data.ok === 1, 'Cottage build accepted');
    ok(started.data.buildingBean.endTime > started.data.buildingBean.startTime, 'build start is pushed with its timer');
    const res = (await c.wait('server.ResourceUpdate')).data;
    ok(res.resource.wood.amount < castle.resource.wood.amount, 'resources drop by the build cost');
    const busy = await c.call('castle.upgradeBuilding', { castleId: castle.id, positionId: -1 }); await c.wait('server.ResourceUpdate').catch(() => {});
    ok(busy.ok === -48 && /already working/.test(busy.errorMsg), 'a second build at the same time is refused (with -48, on which the client offers to queue it)');
    const done = await c.wait('server.BuildComplate', 5000, d => d.buildingBean.positionId === 3 && d.buildingBean.status === 0);
    ok(done.data.buildingBean.level === 1, 'Cottage finishes on its timer and the client is told');

    const up = await c.call('castle.upgradeBuilding', { castleId: castle.id, positionId: -1 });
    ok(up.ok === 1, 'Town Hall upgrade accepted');
    const th = await c.wait('server.BuildComplate', 6000, d => d.buildingBean.positionId === -1 && d.buildingBean.status === 0);
    ok(th.data.buildingBean.level === 2, 'Town Hall reaches level 2');

    const tax = await c.call('interior.modifyTaxRate', { castleId: castle.id, tax: 35 });
    ok(tax.ok === 1, 'tax rate change accepted');

    // ---------- milestone 2 ----------
    ok(p.playerInfo.medal === 1000, 'new lords start with 1,000 coins');
    ok(p.saleTypeBeans.length === 6 && p.saleTypeBeans.find(t => t.typeName === '加速').items.split('#').includes('consume.2.a'), 'shop categories are filled from the client\'s item table');

    const map = await c.call('common.mapInfoSimple', { castleId: castle.id, x1: 380, y1: 474, x2: 420, y2: 504 });
    const fx = castle.fieldId % 800, fy = Math.floor(castle.fieldId / 800);
    const w = 41, h = 31;
    ok(map.ok === 1 && map.mapStr.length === 2 * w * h, `map string covers the requested ${w}x${h} tiles`);
    if (fx >= 380 && fx <= 420 && fy >= 474 && fy <= 504){
      const at = ((fy - 474) * w + (fx - 380)) * 2;
      ok(map.mapStr[at] === 'b' && map.castles.some(b => b.id === castle.fieldId && b.relation === 1 && b.castleId === castle.id), 'your city appears on the map as your own');
    } else {
      const around = await c.call('common.mapInfoSimple', { castleId: castle.id, x1: fx - 5, y1: fy - 5, x2: fx + 5, y2: fy + 5 });
      ok(around.mapStr.slice(2 * (5 * 11 + 5), 2 * (5 * 11 + 5) + 1) === 'b' && around.castles.some(b => b.castleId === castle.id && b.relation === 1), 'your city appears on the map as your own');
    }
    ok(/^[0-9a-c][0-9a-f]+$/.test(map.mapStr), 'every map tile code is two hex digits');
    const wrap = await c.call('common.mapInfoSimple', { castleId: castle.id, x1: -5, y1: -5, x2: 5, y2: 5 });
    ok(wrap.ok === 1 && wrap.mapStr.length === 2 * 121, 'map wraps around the world edge');
    const zones = await c.call('common.zoneInfo', {});
    ok(zones.zones.length === 16 && zones.zones[0].name === 'FRIESLAND', 'zone list has the 16 Evony regions');
    ok(castle.powerlevel === 4, 'your city is an ordinary city to the client (powerlevel 4), not a Historic City');
    {
      const W = require('../src/game/world');
      let npcId = null;
      for (let r = 1; r < 60 && npcId == null; r++) for (let dx = -r; dx <= r && npcId == null; dx++){ const id = W.idOf(fx + dx, fy + r), t = W.tileAt(srv.store, id); if (t.type === W.T.NPC && !t.historic) npcId = id; }
      const info = await c.call('field.getOtherFieldInfo', { castleId: castle.id, fieldId: npcId });
      ok(info.bean.canOccupy === true && !info.bean.userName, 'an NPC city\'s tile window offers Attack, with no lord to mail');
    }

    const buy = await c.call('shop.buy', { itemId: 'consume.2.a', amount: 2 });
    ok(buy.ok === 1, 'buying 2 Beginner Guidelines succeeds');
    const itemUp = (await c.wait('server.ItemUpdate')).data, infoUp = (await c.wait('server.PlayerInfoUpdate')).data;
    ok(itemUp.items[0].id === 'consume.2.a' && itemUp.items[0].count === 2 && infoUp.playerInfo.medal === 990, 'the item arrives and 10 coins are spent');
    const tooMuch = await c.call('shop.buy', { itemId: 'player.speedup.1', amount: 100 });
    ok(tooMuch.ok < 0 && /coins/.test(tooMuch.errorMsg), 'buying more than you can afford is refused');

    // (Fox, Nov 24 2026: the debug menu's coins hidden for this version: rules.debugCoins)
    const hidden = (await get(`/coins?from=game&user=Tester&add=1000`)).body.toString();
    ok(!/<h2>Coins<\/h2>|Added 1,000 coins|Add coins/.test(hidden) && /Lord: <b>Tester<\/b>/.test(hidden) && srv.store.db.players[p.playerInfo.id].coins === 990,
      'the debug menu has no Coins section and adds no coins (rules.debugCoins off)');
    srv.game.rules.debugCoins = true;
    const coinsPage = await get(`/coins?from=game&user=Tester&add=1000`); srv.game.rules.debugCoins = false;
    ok(coinsPage.status === 200 && coinsPage.body.toString().includes('Added 1,000 coins'), 'the Get More Coins page adds coins');
    { // Fox (Dec 23 2026): the admin page's Debug menu link for a lord named apart from his login gave "Open this page from
      // the admin page" (1.20.6: it links by the lord's id, and the page finds a lord by id, login or lord name).
      const tp = srv.store.db.players[p.playerInfo.id], was = tp.name; tp.name = 'Renamed Debug Lord';
      const adm = (await get('/admin?view=player&name=Tester')).body.toString();
      const byId = (await get(`/coins?pid=${tp.id}`)).body.toString(), byLord = (await get(`/coins?user=${encodeURIComponent('renamed debug lord')}`)).body.toString(), byLogin = (await get('/coins?user=Tester')).body.toString();
      tp.name = was;
      ok(adm.includes(`href="/coins?pid=${tp.id}"`) && [byId, byLord, byLogin].every(b => /Lord: <b>Renamed Debug Lord<\/b>/.test(b) && b.includes(`?pid=${tp.id}&amp;t=`) === false && b.includes(`?pid=${tp.id}&t=`) && b.includes(`name="pid" value="${tp.id}"`)),
        "the admin page's Debug menu opens for a lord whose name isn't his login (by lord id; by login or lord name too)"); }
    ok((await c.wait('server.PlayerInfoUpdate')).data.playerInfo.medal === 1990, 'added coins reach the game right away');
    const cres = srv.store.db.castles[castle.id].res, wood0 = cres.wood;
    const fillPage = await get(`/coins?from=game&user=Tester&fill=100000000`);
    const filled = (await c.wait('server.ResourceUpdate', 3000, d => d.resource.wood.amount >= 100000000)).data;
    ok(fillPage.body.toString().includes('Added 100,000,000') && filled.resource.food.amount >= 100000000 && filled.resource.gold >= 100000000 && cres.wood >= wood0 + 100000000 - 1,
      'the owner panel adds 100 million of each resource (to what the city has) and the game sees it');
    { // (Fox, Nov 24 2026: "give up to 2.145B of resources and troops")
      const G = srv.game, cs = G.castlesOf(srv.store.db.players[p.playerInfo.id]), was = cs.map(x => ({ ...x.res })), w0 = cres.wood;
      const big = (await get(`/coins?from=game&user=Tester&fill=2145000000`)).body.toString(), w1 = cres.wood;
      const over = (await get(`/coins?from=game&user=Tester&fill=2145000001`)).body.toString(), w2 = cres.wood;
      cs.forEach((x, i) => { x.res = was[i]; });
      const { TROOP_MAX } = require('../src/game/castle');
      const city = srv.store.db.castles[castle.id], tw = { ...city.troops }, a0 = city.troops.archer || 0;
      const t1 = (await get(`/coins?from=game&user=Tester&city=${castle.id}&troop=archer&tn=2145000000`)).body.toString(), a1 = city.troops.archer;
      city.troops.archer = TROOP_MAX - 5000000;
      const t2 = (await get(`/coins?from=game&user=Tester&city=${castle.id}&troop=archer&tn=10000000`)).body.toString(), a2 = city.troops.archer;
      const t3 = (await get(`/coins?from=game&user=Tester&city=${castle.id}&troop=archer&tn=2145000001`)).body.toString();
      city.troops = tw;
      ok(big.includes('Added 2,145,000,000 food') && w1 >= w0 + 2145000000 - 1 && !over.includes('Added') && w2 === w1 && /max="2145000000"/.test(big)
        && /Added 2,145,000,000 Archers? to/.test(t1) && a1 === a0 + 2145000000 && /stopped at 9,999,999,999/.test(t2) && a2 === TROOP_MAX && /from 1 to 2,145,000,000/.test(t3),
        `the debug menu gives up to 2,145,000,000 of each resource and of troops at a time, and a troop count stops at 9,999,999,999 (archers ${a0} -> ${a1} -> ${a2})`);
    }
    const givePage = await get(`/coins?from=game&user=Tester&give=${encodeURIComponent('Saxon Beer Chest A')}&n=2`);
    const gotItem = (await c.wait('server.ItemUpdate', 3000, d => d.items.some(i => i.id === 'player.box.present.money.96'))).data;
    ok(givePage.body.toString().includes('Added 2 x Saxon Beer Chest A') && gotItem.items[0].count === 2, 'the owner panel gives any item, event chests included');
    const troops0 = { ...srv.store.db.castles[castle.id].troops }, arch0 = troops0.archer || 0;
    const troopPage = await get(`/coins?from=game&user=Tester&city=${castle.id}&troop=archer&tn=500`), allPage = await get(`/coins?from=game&user=Tester&city=${castle.id}&troop=all&tn=3`);
    const gotTroops = (await c.wait('server.TroopUpdate', 3000, d => d.troop.archer === arch0 + 503)).data;
    ok(/Added 500 Archers? to/.test(troopPage.body.toString()) && /Add troops/.test(troopPage.body.toString()) && /every kind of troop/.test(allPage.body.toString()) && gotTroops.troop.peasants >= 3 && gotTroops.troop.catapult >= 3,
      'the debug menu adds troops of one kind, or of every kind, to a city and the game sees them');
    srv.store.db.castles[castle.id].troops = troops0; c.inbox = c.inbox.filter(m => m.cmd !== 'server.TroopUpdate');
    {
      // m3.76: the debug menu sets research, gear levels and gear stars.
      const G = srv.game, eq = G.equipment, me = srv.store.db.players[p.playerInfo.id], had = new Set(c.inbox);
      const saved = { techs: { ...(me.techs || {}) }, gear: me.gear ? JSON.parse(JSON.stringify(me.gear)) : undefined, researches: JSON.parse(JSON.stringify(me.researches || {})), gearResearch: me.gearResearch };
      const maxed = (await get(`/coins?from=game&user=Tester&tech=all&tl=10&gear=all&gl=10&star=all&sl=15`)).body.toString();
      ok(Object.keys(G.data.techs).every(id => me.techs[id] === 10) && eq.types().length === 14 && eq.types().every(t => eq.level(me, t) === 10 && eq.star(me, t) === (t === 3 ? 0 : 15))
        && eq.setStars(me) === 15 && /Star set: <b>15<\/b>/.test(maxed) && /Max everything/.test(maxed),
        'the debug menu maxes everything in one click: all 19 research topics and all 14 gear technologies at 10, with 15 stars but on the mount, which holds none (star set 15)');
      const some = (await get(`/coins?from=game&user=Tester&tech=14&tl=3&gear=1&gl=2&star=1&sl=15`)).body.toString();
      const zero = (await get(`/coins?from=game&user=Tester&gear=2&gl=0&star=2&sl=5`)).body.toString();
      ok(me.techs[14] === 3 && me.techs[13] === 10 && eq.level(me, 1) === 2 && eq.star(me, 1) === 8 && /at most 8/.test(some) && eq.level(me, 3) === 10
        && eq.level(me, 2) === 0 && eq.star(me, 2) === 0 && /Not researched yet/.test(zero) && eq.setStars(me) === 0,
        'one topic or one gear technology can be set alone; stars stop at the level + 6 the game allows, and an unresearched technology takes none');
      // m3.80: buying resources with cents (GoldBuyResourceWin), Angel and Devil items, and the gates.
      {
        const city0 = srv.store.db.castles[castle.id], coins0 = me.coins, world = require('../src/game/world'), A = G.armies, inbox0 = new Set(c.inbox);
        me.coins = 1000; const food0 = city0.res.food;
        const info = await c.call('shop.getBuyResourceInfo', { castleId: castle.id }), b = info.buyResourceBean;
        const buy = await c.call('shop.buyResource', { castleId: castle.id, foodUse: 10, woodUse: 0, stoneUse: 0, ironUse: 0 });
        const after = (await c.call('shop.getBuyResourceInfo', { castleId: castle.id })).buyResourceBean;
        const greedy = await c.call('shop.buyResource', { castleId: castle.id, foodUse: 0, woodUse: 0, stoneUse: 0, ironUse: 999999 });
        const broke = await c.call('shop.buyResource', { castleId: castle.id, foodUse: 0, woodUse: 0, stoneUse: 0, ironUse: 0 });
        ok(b.forFood === G.rules.buyResources.perCent.food && b.foodRemain === G.rules.buyResources.daily.food && buy.ok === 1 && me.coins === 990
          && Math.abs(city0.res.food - food0 - 10 * b.forFood) < 50 && after.foodRemain === b.foodRemain - 10 * b.forFood && greedy.ok < 0 && /more iron today/.test(greedy.errorMsg) && broke.ok < 0,
          'cents buy resources at the rates the window shows, up to each city\'s daily amount of each');
        me.coins = coins0;
        const vic = G.createPlayer({ name: 'Charmed' }, { userName: 'Charmed' }), vcity = G.castlesOf(vic)[0], vxy = world.xy(vcity.fieldId);
        const give = (id, n) => { me.items[id] = (me.items[id] || 0) + n; };
        give('player.box.present.money.70', 3); give('player.box.present.money.71', 1); give('player.box.present.money.72', 1);
        const ff1 = await c.call('shop.useAngelItem', { itemId: 'player.box.present.money.70', playername: 'Charmed' });
        const ff2 = await c.call('shop.useAngelItem', { itemId: 'player.box.present.money.70', playername: 'Charmed' });
        const ff3 = await c.call('shop.useAngelItem', { itemId: 'player.box.present.money.70', playername: 'Charmed' });
        const self = await c.call('shop.useAngelItem', { itemId: 'player.box.present.money.71', playername: me.name });
        const end = await c.call('shop.useAngelItem', { itemId: 'player.box.present.money.71', playername: 'Charmed' });
        const lifeMods = G.combat.mods(G.logic, vic, null, { militia: 1 }, { side: 'defence' }).life;
        ok(ff1.ok === 1 && ff2.ok === 1 && ff3.ok < 0 && /2 times/.test(ff3.errorMsg) && self.ok < 0 && end.ok === 1 && Math.abs(G.charms.marchFactor(vic, vcity) - 1 / 1.7) < 1e-9
          && G.charms.lifeBonus(vic) === 5 && lifeMods === 5 && me.items['player.box.present.money.70'] === 1 && (vic.reports || []).some(r => /used Fleet Feet on you/.test(r.title)),
          'Angel items go on another lord: Fleet Feet (35% faster marches, twice at most), Endurance of the Immortals (5% more hit points), and he gets a report');
        give('player.box.present.money.74', 2); give('player.box.present.money.75', 1); give('player.box.present.money.76', 1); give('player.box.present.money.77', 1);
        const hv = { id: G.store.id(), name: 'Victim Hero', level: 10, exp: 0, base: { pol: 50, atk: 50, int: 50 }, added: { pol: 0, atk: 0, int: 0 }, points: 0, status: 0, loyalty: 100 };
        G.heroes.list(vcity).push(hv);
        const shield = await c.call('shop.useDevilItem', { itemId: 'player.box.present.money.74', x: vxy.x, y: vxy.y, paramdata: '' });
        const born = vic.createdAt; vic.createdAt = Date.now() - 30 * 86400000; vcity.pop = 500;
        const plague = await c.call('shop.useDevilItem', { itemId: 'player.box.present.money.74', x: vxy.x, y: vxy.y, paramdata: '' });
        const plague2 = await c.call('shop.useDevilItem', { itemId: 'player.box.present.money.74', x: vxy.x, y: vxy.y, paramdata: '' });
        const wastes = await c.call('shop.useDevilItem', { itemId: 'player.box.present.money.75', x: vxy.x, y: vxy.y, paramdata: '' });
        const atk0 = G.heroes.effective(hv, 'atk');
        const feast = await c.call('shop.useDevilItem', { itemId: 'player.box.present.money.76', x: vxy.x, y: vxy.y, paramdata: '' });
        vcity.goOut = false; const closed = A.gateOpen(vcity);
        const gates = await c.call('shop.useDevilItem', { itemId: 'player.box.present.money.77', x: vxy.x, y: vxy.y, paramdata: '1' });
        ok(shield.ok < 0 && /Beginner/.test(shield.errorMsg) && plague.ok === 1 && vcity.pop === 0 && G.charms.plagued(vcity) && plague2.ok < 0 && /24 hours/.test(plague2.errorMsg)
          && wastes.ok === 1 && Math.abs(G.charms.marchFactor(vic, vcity) - 1.2 / 1.7) < 1e-9 && feast.ok === 1 && Math.abs(G.heroes.effective(hv, 'atk') - atk0 * 0.8) < 1e-6
          && closed === false && gates.ok === 1 && A.gateOpen(vcity) === true && G.beans.castle(vcity, vic).goOutForBattle === true,
          'Devil items go on another lord\'s city: Opportunist\'s Plague (population gone, once a day), Lost in the Wastes (20% slower marches), Poisoned Feast (heroes 20% weaker), Broken Gates (gates held open); not on a lord under Beginner\'s Protection');
        {
          // What the lord sees (0.1.75): the angel items as his buffs and the devil items as his city's, with the web
          // client's icons; the march window's factor; a blank name; Broken Gates on his own city frees them.
          const lb = G.items.buffBeans(vic), cb = G.beans.castle(vcity, vic).buffs.map(x => x.typeId);
          const ff = lb.find(x => x.typeId === 'PlayerMarchSpeedBuff'), hp = lb.find(x => x.typeId === 'PlayerTroopHpBuff');
          const blank = await c.call('shop.useAngelItem', { itemId: 'player.box.present.money.70', playername: '' });
          const mine = G.castlesOf(me)[0], param = await c.call('army.getTroopParam', { castleId: mine.id });
          vic.items['player.box.present.money.77'] = 2;
          const freed = G.charms.useDevil(vic, 'player.box.present.money.77', vxy.x, vxy.y, undefined);
          const again = G.charms.useDevil(vic, 'player.box.present.money.77', vxy.x, vxy.y, undefined);
          const parts = { lord: !!ff && /x2: your troops march 70% faster/.test(ff.descName) && !!hp,
            city: ['DevilRepopCut', 'DevilMarchSlow', 'DevilPoison', 'DevilGatesOpen'].every(t => cb.includes(t)),
            blank: blank.ok < 0 && /Type the name of the lord/.test(blank.errorMsg) && me.items['player.box.present.money.70'] === 1,
            param: param.marchCharmFactor === G.charms.marchFactor(me, mine),
            gates: !Array.isArray(freed) && A.gateOpen(vcity) === false && Array.isArray(again) && /aren't locked/.test(again[1]) && vic.items['player.box.present.money.77'] === 1
              && !G.beans.castle(vcity, vic).buffs.some(x => x.typeId === 'DevilGatesOpen') };
          ok(Object.values(parts).every(Boolean), 'the player interaction items show: angel items as the lord\'s buffs, devil items as his city\'s; the march window counts Fleet Feet; a blank name says to type one; Broken Gates on your own city frees its gates (and keeps the item when they aren\'t locked)'
            + (Object.values(parts).every(Boolean) ? '' : ` (off: ${Object.keys(parts).filter(k => !parts[k]).join(', ')})`));
          vcity.goOut = false;
        }
        {
          // Fox (Nov 28 2026): the receiver saw no icons, and hero stat buffs belong on the hero screens. The icons the
          // buff bar asks for are sent (our stand-ins where the art has none: DoA's are blank files); the hero bean's
          // BuffAdded makes the stat the screens show the one that counts (Poisoned Feast above: 20% lower), and the
          // hero lists his Amplifier and Poisoned Feast.
          const icons = await Promise.all(['/flash/images/icon/shop/fleetfeet.png', '/flash/images/icon/shop/poisonedfeast.png', '/flash/images/EmbedImages/buffer/peace.png', '/flash/images/icon/aow/healbonus.png'].map(u => get(u)));
          const bean = G.heroes.bean(hv), raw = hv.base.atk + hv.added.atk + (G.heroes.gear(hv).atk || 0);
          const shown = Math.round(raw * (1 + bean.powerBuffAdded / 100)), real = G.heroes.effective(hv, 'atk');
          const listed = bean.buffs.map(x => x.descName).join(' | ');
          const parts = { icons: icons.every(r => r.status === 200 && /^<svg/.test(r.body.toString()) && /no-store/.test(r.headers?.['cache-control'] || 'no-store')),
            stat: Math.abs(shown - real) <= 0.5 && bean.powerBuffAdded < 0, listed: /Poisoned Feast: stats -20%/.test(listed) };
          ok(Object.values(parts).every(Boolean), `the buff bar's icons are sent (our own where the art has none), and a poisoned hero's screens show his attack as it counts (${shown}, ${listed}) ${JSON.stringify(parts)}`);
        }
        {
          // Camping (0.1.77), as the march window sends it: Camp sends restTime (seconds, at most 24 hours, fed an
          // hour's upkeep an hour); Arrive at sends arriveAt, and the army camps so that it gets there on that second,
          // or is refused if the march alone takes longer. An army recalled after its camp comes home in the time it
          // has marched, not counting the camp; one recalled in camp gets the unused camp food back.
          const lord = G.createPlayer({ name: 'Camper' }, { userName: 'Camper' }), home = G.castlesOf(lord)[0];
          home.buildings[5] = { typeId: 29, level: 10, status: 0, startTime: 0, endTime: 0 }; home.troops = { scouter: 1000 }; home.res.food = 1e9; lord.createdAt = 0;
          const { x: hx, y: hy } = world.xy(home.fieldId), far = world.idOf((hx + 200) % world.SIZE, hy);
          const bean = extra => ({ missionType: 3, heroId: -1, targetPoint: far, troops: { scouter: 10 }, resource: {}, restTime: 0, ...extra });
          const t0 = Date.now();
          const over = A.send(home, lord, bean({ restTime: 25 * 3600 }), t0);
          const food0 = home.res.food, day = A.send(home, lord, bean({ restTime: 24 * 3600 }), t0).army, dayFood = food0 - home.res.food;
          const at = t0 + 3600000 + 345, arrive = A.send(home, lord, bean({ arriveAt: at }), t0).army;
          const soon = A.send(home, lord, bean({ arriveAt: t0 + 10 }), t0);
          const camp = A.send(home, lord, bean({ restTime: 60 }), t0).army, d = 2000, back = A.recall(lord, camp.id, camp.campUntil + d);
          const inCamp = A.send(home, lord, bean({ restTime: 3600 }), t0).army, cf = inCamp.campFood, f1 = home.res.food, early = A.recall(lord, inCamp.id, t0 + 1800000), refund = home.res.food - f1;
          const up = 10 * Object.values(G.data.troops).find(t => t.field === 'scouter').upkeep * (G.rules.troopUpkeep ?? 1);
          const parts = { over: Array.isArray(over) && /at most 24 hours/.test(over[1]),
            day: !!day && day.campUntil - day.startTime === 24 * 3600000 && day.campFood === Math.ceil(up * 24) && day.reachTime === t0 + 24 * 3600000 + day.oneWay && dayFood === A.foodFor({ scouter: 10 }, day.oneWay) + day.campFood,
            arrive: !!arrive && arrive.reachTime === Math.floor(at / 1000) * 1000 && arrive.campUntil === arrive.reachTime - arrive.oneWay && arrive.restTime === Math.round((arrive.campUntil - t0) / 1000),
            soon: Array.isArray(soon) && /Too soon/.test(soon[1]),
            back: !Array.isArray(back) && camp.direction === 2 && camp.reachTime - (camp.campUntil + d) === d && camp.oneWay > 3 * d,
            early: !Array.isArray(early) && inCamp.reachTime === t0 + 1800000 && cf > 0 && Math.abs(refund - cf / 2) <= 1 };
          ok(Object.values(parts).every(Boolean), 'camping: Camp time up to 24 hours (an hour\'s upkeep an hour), Arrive at lands on the second asked (too soon is refused), and a recall after the camp comes home in the time marched'
            + (Object.values(parts).every(Boolean) ? '' : ` (off: ${Object.keys(parts).filter(k => !parts[k]).join(', ')})`));
          for (const a of [day, arrive, camp, inCamp]) if (a) delete G.db.armies[a.id];
        }
        // Gates closed: the city's scouts stay in, so a scout meets nobody (the Age I guide).
        delete vcity.charms.gateLock; vcity.troops = { scouter: 1000 };
        const sc = { id: G.store.id(), playerId: me.id, castleId: city0.id, heroId: 0, mission: 3, from: city0.fieldId, target: vcity.fieldId, troops: { scouter: 5 }, carry: {}, loot: null,
          startTime: Date.now(), reachTime: Date.now(), oneWay: 1000, direction: 1, restTime: 0 };
        srv.store.db.armies[sc.id] = sc; const scoutNote = c.wait('server.NewReport', 3000).catch(() => null); A.arrive(sc, Date.now()); await scoutNote;
        ok(A.gateOpen(vcity) === false && vcity.troops.scouter === 1000 && sc.troops.scouter === 5 && G.beans.castle(vcity, vic).goOutForBattle === false,
          'with the gates closed ("Open gate to fight" off) the city\'s troops stay inside: its scouts don\'t meet yours');
        delete srv.store.db.armies[sc.id]; vic.createdAt = born; vcity.heroes = G.heroes.list(vcity).filter(h => h !== hv);
        c.inbox = c.inbox.filter(m => inbox0.has(m) || !/^server\.(NewReport|ItemUpdate|PlayerInfoUpdate|ResourceUpdate|HeroUpdate|CastleUpdate|SelfArmysUpdate)$/.test(m.cmd));
      }
      // m3.80: Friends List and BlockList (friends.js), gift packages (packages.js), the small commands.
      {
        const inbox0 = new Set(c.inbox), vic = G.chat.byName('Charmed'), mails0 = (me.mails || []).length;
        const f1 = await c.call('friend.addFriend', { player: 'charmed' });
        const fSelf = await c.call('friend.addFriend', { player: me.name }), fNone = await c.call('friend.addBlock', { player: 'Nobody Here' });
        const b1 = await c.call('friend.addBlock', { player: 'Charmed' });
        const bean = G.beans.player(me, G.castlesOf(me), Date.now());
        const sent = G.mail.send(vic, me.name, 'Hello', 'From a blocked lord');
        G.online.set(vic.id, { send(){} }); const wh = G.chat.whisper(vic, me.name, 'psst', Date.now()); G.online.delete(vic.id);
        await sleep(100);
        const whisperGot = c.inbox.some(m => !inbox0.has(m) && m.cmd === 'server.PrivateChatMessage');
        ok(f1.ok === 1 && f1.friendArr.length === 1 && f1.friendArr[0].userName === 'Charmed' && f1.friendArr[0].accountName === '' && fSelf.ok < 0 && fNone.ok < 0
          && b1.ok === 1 && b1.friendArr.length === 0 && b1.blockArr.length === 1 && bean.blockBeans.length === 1 && bean.friendBeans.length === 0
          && sent.blocked === true && (me.mails || []).length === mails0 && (vic.mails || []).some(m => m.box === 3 && m.title === 'Hello') && !Array.isArray(wh) && !whisperGot,
          'friends and blocklist: a lord is on one list at a time, the lists come with the login, and a blocked lord\'s mail and whispers never arrive');
        const d1 = await c.call('friend.deleteBlock', { player: 'Charmed' });
        const letter = G.mail.send(vic, me.name, 'Hello again', 'Now you can read this');
        const mailId = me.mails.find(m => m.title === 'Hello again')?.id;
        const bm = await c.call('friend.isBlockMailPlayer', { mailId });
        const bmSys = await c.call('friend.isBlockMailPlayer', { mailId: 999999 });
        ok(d1.ok === 1 && d1.blockArr.length === 0 && !letter.blocked && mailId && bm.ok === 1 && bm.blockArr.length === 1 && bm.blockArr[0].userName === 'Charmed' && bmSys.ok < 0,
          'removing a lord from the blocklist lets his mail through, and the mail window\'s Block puts the sender on the blocklist');
        await c.call('friend.deleteBlock', { player: 'Charmed' });
        me.mails = (me.mails || []).filter(m => m.title !== 'Hello again'); vic.mails = [];
        // Gift packages from the debug menu.
        const page = (await get(`/coins?from=game&user=Tester&pkg=${encodeURIComponent('Test Gift')}&pitems=${encodeURIComponent('Speaker * 3\nAries Amulet')}&pdesc=For+testing`)).body.toString();
        const bad = (await get(`/coins?from=game&user=Tester&pkg=Broken&pitems=${encodeURIComponent('No Such Thing * 2')}`)).body.toString();
        const pushed = (await c.wait('common.getPackageNumber', 3000, d => d.number === 1)).data;
        const n1 = await c.call('common.getPackageNumber', {}), list = await c.call('common.getPackageList', {});
        const k = list.packages.find(x => x.packageName === 'Test Gift'), spk0 = me.items['consume.1.a'] || 0;
        const claim = await c.call('common.getPackage', { ruleId: k.id, serial: '' }), again = await c.call('common.getPackage', { ruleId: k.id, serial: '' });
        const list2 = await c.call('common.getPackageList', {}), k2 = list2.packages.find(x => x.id === k.id);
        ok(/Sent "Test Gift"/.test(page) && /No item called/.test(bad) && pushed.number === 1 && n1.number === 1 && k && k.status === 2 && k.itemList.length === 2 && k.itemList[0].count === 3 && k.desc === 'For testing'
          && claim.ok === 1 && me.items['consume.1.a'] === spk0 + 3 && again.ok < 0 && k2.status === 4 && k2.claimedTime && G.packages.waiting(me) === 0,
          'the debug menu sends a gift package; the gift box counts it, the locker lists it, and claiming it once puts its items in Items');
        me.packages = []; c.inbox = c.inbox.filter(m => inbox0.has(m) || !/^(common\.getPackageNumber|server\.(ItemUpdate|BuffUpdate|PlayerInfoUpdate))$/.test(m.cmd));
        // The small commands.
        const step = await c.call('common.step', { tutorialStepId: 1010 }), stepBean = G.beans.player(me, G.castlesOf(me), Date.now()).tutorialStepId;
        await c.call('common.step', { tutorialStepId: 999 });
        const rr = await c.call('common.setReturnReport', { returnReport: true }), rrBean = G.beans.player(me, G.castlesOf(me), Date.now()).returnReport;
        await c.call('common.setReturnReport', { returnReport: false });
        const fav = await c.call('common.addToFavorites', {});
        G.chat.system(null, 'Newsboard test announcement');
        const tv = await c.call('mail.getAllTVMsg', {});
        const gm = await c.call('gamemaster.addItems', {}), fb = await c.call('visit.visitorComment', {}), comments = await c.call('visit.getAllVisitorComments', {}), guest = await c.call('common.saveUnregisteredPlayer', { account: 'x', password: 'y' });
        ok(step.ok === 1 && stepBean === 1010 && me.tutorialStep === 999 && rr.ok === 1 && rrBean === true && fav.ok === 1 && G.quests.state(me).flags.favorite
          && tv.ok === 1 && tv.tvBeans.at(-1).msg === 'Newsboard test announcement' && gm.ok < 0 && /debug menu/.test(gm.errorMsg) && fb.ok < 0 && /Facebook/.test(fb.errorMsg) && comments.ok === 1 && guest.ok < 0,
          'the tutorial step and Turn off return reports are kept, Add to favorites counts, the Newsboard lists announcements, and GM, Facebook and guest-account commands get a clear answer');
        c.inbox = c.inbox.filter(m => inbox0.has(m) || !/^server\.(SystemInfoMsg|BuffUpdate|QuestUpdate|NewQuest)$/.test(m.cmd));
        // The news ticker.
        const off = (await get('/movingText.txt')).body.toString();
        const setPage = (await get(`/coins?from=game&user=Tester&ticker=${encodeURIComponent('Welcome, lords!')}`)).body.toString();
        const on = await get('/movingText.txt'), cfg2 = (await get('/config2.xml')).body.toString();
        await get('/coins?from=game&user=Tester&ticker=');
        const cleared = (await get('/movingText.txt')).body.toString();
        ok(off === '' && /news ticker now reads/.test(setPage) && on.body.toString() === 'Welcome, lords!' && /text\/plain/.test(on.type) && /<movingText>http:\/\/[^<]+\/movingText\.txt<\/movingText>/.test(cfg2) && cleared === '',
          'the debug menu sets the news ticker, which the client reads from movingText.txt (empty: no ticker)');
      }
      // m3.78: Server speed on the debug menu (src/perf.js).
      const perf = srv.perf, cmdsBefore = perf.summary().all.n;
      await c.call('tech.getResearchList', { castleId: castle.id });
      const miss0 = perf.art.missing; await get('/images/nothing/here.png'); await get('/images/nothing/here.png');
      const speed = (await get('/coins?from=game&user=Tester')).body.toString(), sum = perf.summary();
      ok(/<h2>Server speed<\/h2>/.test(speed) && /keeping up|held things up/.test(speed) && sum.all.n > cmdsBefore && sum.cmds.some(x => x.cmd === 'tech.getResearchList')
        && sum.sent.n > 0 && perf.art.missing === miss0 + 2 && sum.loop && sum.tick.n > 0,
        `the debug menu shows Server speed: commands answered and how fast, stalls, the tick, saving, messages sent and art (${sum.all.n} commands, slowest ${Math.round(sum.all.max)} ms)`);
      me.techs = saved.techs; if (saved.gear) me.gear = saved.gear; else delete me.gear; me.researches = saved.researches || {}; me.gearResearch = saved.gearResearch ?? null;
      c.inbox = c.inbox.filter(m => had.has(m) || !['server.ResourceUpdate', 'server.HeroUpdate'].includes(m.cmd));
    }

    // Rally Spot then Barracks, then train Warriors.
    for (const [pos, type] of [[4, 29], [5, 2]]){
      ok((await c.call('castle.newBuilding', { castleId: castle.id, positionId: pos, buildingType: type })).ok === 1, `build ${type === 29 ? 'Rally Spot' : 'Barracks'}`);
      await c.wait('server.BuildComplate', 5000, d => d.buildingBean.positionId === pos && d.buildingBean.status === 0);
    }
    const list = await c.call('troop.getTroopProduceList', { castleId: castle.id, positionId: 5 });
    const warrior = list.troopList.find(t => t.typeId === 3), scout = list.troopList.find(t => t.typeId === 4);
    ok(list.troopList.length === 12 && warrior.permition && !scout.permition, 'barracks lists all 12 troops; Warriors unlocked, Scouts locked');
    ok(warrior.conditionBean.food === 80 && warrior.conditionBean.wood === 100 && warrior.conditionBean.iron === 50, 'Warrior cost comes from the client data');
    { // Fox (Nov 30 2026): "ballista say lvl 5 machinery instead of metal casting". The siege engines need Metal Casting.
      const need = id => list.troopList.find(t => t.typeId === id).conditionBean.techs.map(t => `${t.id}:${t.level}`).sort().join();
      ok(need(11) === '14:6,5:5' && need(12) === '5:7' && need(13) === '14:10,5:10',
        `Ballistae need Metal Casting 5 and Archery 6, Battering Rams Metal Casting 7, Catapults Metal Casting 10 and Archery 10 (${need(11)} / ${need(12)} / ${need(13)})`); }
    c.inbox = c.inbox.filter(m => m.cmd !== 'server.TroopUpdate');
    const train = await c.call('troop.produceTroop', { castleId: castle.id, positionId: 5, troopType: 3, num: 10, isShare: false, toIdle: false });
    ok(train.ok === 1, 'training 10 Warriors accepted');
    // (and the city is told at once, so an open Barracks window reloads its queue: Fox, Dec 4 2026: "when queing
    // troops, the troops don't show up in que immediately")
    const toldNow = await c.wait('server.TroopUpdate', 1500, d => (d.caslteId ?? d.castleId) === castle.id).catch(() => null);
    ok(!!toldNow, 'queuing troops tells the city at once (server.TroopUpdate), so the Barracks window shows the batch straight away');
    const queue = await c.call('troop.getProduceQueue', { castleId: castle.id });
    const bq = queue.allProduceQueue.find(q => q.positionId === 5);
    ok(bq && bq.allProduceQueue.length === 1 && bq.allProduceQueue[0].num === 10 && bq.allProduceQueue[0].endTime > 0, 'the batch shows in the barracks queue with a timer');
    const trained = (await c.wait('server.TroopUpdate', 5000, d => d.troop.militia === 10)).data;
    ok(trained.troop.militia === 10, 'Warriors finish training and the city is told');
    {
      // 1.36.2 (Gario, Dec 30 2026: "It seems that the queue from my destroyed barrack is still appearing"): training on
      // a plot whose Barracks is gone is called off as Cancel would, paid back, the troops already trained kept.
      const T = srv.game.troops, now = 1e12;
      const batch = (id, num, total, secs, start) => ({ queueId: id, type: 3, num, total, costTime: secs, startTime: start ?? 0, endTime: start != null ? start + secs * 1000 : 0,
        cost: { food: 80 * total, wood: 100 * total, stone: 0, iron: 50 * total, gold: 0, population: total } });
      const k = { trainQ: { 5: [batch(1, 10, 10, 100, now)], 6: [batch(2, 40, 100, 1000, now - 600000), batch(3, 50, 50, 500)] }, troops: { militia: 60 }, res: { food: 0, wood: 0, stone: 0, iron: 0, gold: 0 }, pop: 0,
        buildings: { 5: { typeId: 2, level: 5 } } };
      const gone = T.orphans(k, now), beans = T.queueBeans(k);
      // the real tick: a queue left on a plot with no Barracks in the test lord's city
      const rc = srv.store.db.castles[castle.id], lord = srv.store.db.players[rc.playerId], f0 = rc.res.food, pop0 = rc.pop;
      T.queues(rc)[1999] = [batch(9, 30, 30, 300, srv.game.now())];
      srv.game.completeDue(rc, false);
      const left = T.queues(rc)[1999], noted = srv.game.journal.list(lord.id, { kinds: ['troops'] }).some(l => /on a Barracks that's gone was called off and paid back: 30 Warrior/.test(l.s));
      ok(JSON.stringify(gone) === '[{"type":3,"num":40},{"type":3,"num":50}]' && !k.trainQ[6] && k.trainQ[5].length === 1 && k.troops.militia === 60
        && k.res.food === 80 * 40 + 80 * 50 && k.res.iron === 50 * 90 && k.pop === 90 && beans.length === 1
        && left === undefined && rc.res.food >= f0 + 80 * 30 && rc.pop >= pop0 + 30 && noted,
        `training on a Barracks that's gone is called off and paid back (${k.res.food.toLocaleString('en-US')} food for 90 Warriors still to come), the troops already trained kept, and the lord's journal says so`);
    }
    {
      // m3.103 (Fox): troops arrive one at a time. 1,000 Warriors over 3,000 seconds: one every 3 seconds.
      const T = srv.game.troops, T0 = 1e12, s = 1000;
      const batch = (id, num, secs, start) => ({ queueId: id, type: 3, num, total: num, costTime: secs, startTime: start ?? 0, endTime: start != null ? start + secs * s : 0,
        cost: { food: 80 * num, wood: 100 * num, stone: 0, iron: 50 * num, population: num } });
      const city = () => ({ trainQ: { 5: [batch(1, 1000, 3000, T0)] }, troops: {}, res: { food: 0, wood: 0, stone: 0, iron: 0 }, pop: 0, buildings: { 5: { typeId: 2, level: 5 } } });
      const k = city(), bean = () => T.queueBeans(k).find(b => b.positionId === 5)?.allProduceQueue[0];
      T.completeDue(k, T0 + 2999); const none = k.troops.militia || 0, next = T.nextDue(k);
      T.completeDue(k, T0 + 3000); const one = k.troops.militia;
      T.completeDue(k, T0 + 30500); const ten = k.troops.militia, shows = bean();
      ok(none === 0 && next === T0 + 3000 && one === 1 && ten === 10 && shows.num === 990 && shows.costTime === 2970 && shows.endTime === T0 + 3000 * s,
        `1,000 Warriors at 3 seconds each arrive one every 3 seconds (${none}, ${one}, ${ten} after 0, 3 and 30.5 s); the queue shows the 990 to come and their 2,970 s`);
      T.cancel(k, 5, 1, T0 + 30500);
      ok(k.troops.militia === 10 && k.res.food === 79200 && k.res.iron === 49500 && k.pop === 990 && !k.trainQ[5].length,
        'calling the batch off keeps the 10 trained and pays back the 990 still to come (79,200 food, 990 people)');
      const h = city(); T.completeDue(h, T0 + 1500 * s);   // halfway: 500 trained, 500 to come in 1,500 s
      T.speedUp(h, 5, 1, left => left / 2, T0 + 1500 * s); T.completeDue(h, T0 + 1500 * s + 7500);
      ok(h.troops.militia === 505 && h.trainQ[5][0].endTime === T0 + 2250 * s, `a speed-up spreads the rest over the shorter time (halved: one every 1.5 s, ${h.troops.militia - 500} in 7.5 s)`);
      const a = city(); a.trainQ[5].push(batch(2, 50, 150)); T.completeDue(a, T0 + 6000);
      for (const id of [2, 1]) T.cancel(a, 5, id, T0 + 6000);   // the new client's Cancel All: each batch, last first
      ok(a.troops.militia === 2 && !a.trainQ[5].length && a.res.food === 80 * 998 + 80 * 50 && a.pop === 998 + 50, 'Cancel All calls off both batches and pays back everything still to come');
      const was = srv.game.rules.troopsOneByOne; srv.game.rules.troopsOneByOne = false;
      const L = city(); T.completeDue(L, T0 + 2999 * s); const before = L.troops.militia || 0; T.completeDue(L, T0 + 3000 * s);
      srv.game.rules.troopsOneByOne = was;
      ok(before === 0 && L.troops.militia === 1000, 'troopsOneByOne: false gives the whole batch at the end, as live');
      // m3.104 (Fox): "spread production evenly across the barracks" splits the order over every barracks with room;
      // "only to idle barracks" over those with nothing queued. (It used to put it all in one barracks.)
      const four = () => ({ id: -7, buildings: Object.fromEntries([1, 2, 3, 4].map(i => [i, { typeId: 2, level: 10 }])), res: { food: 1e9, wood: 1e9, stone: 1e9, iron: 1e9 },
        pop: 1e9, troops: {}, trainQ: {}, heroes: [] }), lord = { techs: {} };
      const nums = k => [1, 2, 3, 4].map(i => (k.trainQ[i] || []).map(x => x.num).join('+') || '0').join(' ');
      const s1 = four(), e1 = T.produce(s1, lord, 0, 3, 34000, T0), s2 = four(); T.produce(s2, lord, 0, 3, 10, T0);
      const s3 = four(); T.produce(s3, lord, 0, 3, 3, T0);
      ok(!e1 && nums(s1) === '8500 8500 8500 8500' && s1.res.food === 1e9 - 80 * 34000 && s1.pop === 1e9 - 34000 && [1, 2, 3, 4].every(i => s1.trainQ[i][0].endTime > T0)
        && nums(s2) === '3 3 2 2' && nums(s3) === '1 1 1 0',
        `sharing 34,000 Warriors over four Barracks trains 8,500 in each at once, for the whole order's cost (${nums(s1)}; 10: ${nums(s2)}; 3: ${nums(s3)})`);
      const s4 = four(); T.produce(s4, lord, 1, 3, 100, T0); T.produce(s4, lord, 0, 3, 90, T0, true);
      const s5 = four(); for (const i of [1, 2, 3, 4]) T.produce(s5, lord, i, 3, 5, T0); const busy = T.produce(s5, lord, 0, 3, 90, T0, true);
      ok(nums(s4) === '100 30 30 30' && busy && /busy/.test(busy[1]), `"only to idle barracks" skips the busy one (${nums(s4)}) and says so when none is idle`);
    }
    {
      // Each barracks trains what its own level allows (Fox, Nov 27 2026: a level 1 Barracks trained every kind because
      // the city had a level 10 one). Catapults need Barracks 10: the level 1 one's list and orders refuse them, the
      // level 10 one takes them, and an order shared out goes only to barracks high enough; Warriors go to both.
      const T = srv.game.troops, lord = srv.game.createPlayer({ name: 'Drillmaster' }, { userName: 'Drillmaster' }), city = srv.game.castlesOf(lord)[0];
      lord.techs = Object.fromEntries(Object.keys(srv.game.data.techs).map(id => [id, 10]));
      city.buildings[41] = { typeId: 2, level: 1, status: 0, startTime: 0, endTime: 0 }; city.buildings[42] = { typeId: 2, level: 10, status: 0, startTime: 0, endTime: 0 };
      for (const pos of Object.keys(city.buildings)) if (city.buildings[pos].typeId === 2 && ![41, 42].includes(Number(pos))) delete city.buildings[pos];
      Object.assign(city.res, { food: 1e12, wood: 1e12, stone: 1e12, iron: 1e12 }); city.pop = 1e9;
      const perm = pos => Object.fromEntries(T.produceList(city, lord, pos).map(x => [x.typeId, x.permition]));
      const low = perm(41), high = perm(42), any = perm(0);
      const inLow = T.produce(city, lord, 41, 13, 10, Date.now()), inHigh = T.produce(city, lord, 42, 13, 10, Date.now());
      city.trainQ = {};
      const shared = T.produce(city, lord, 0, 13, 20, Date.now()), q1 = { ...city.trainQ };
      city.trainQ = {};
      const warriors = T.produce(city, lord, 0, 3, 20, Date.now()), q2 = city.trainQ;
      city.buildings[42].level = 9; city.trainQ = {};
      const none = T.produce(city, lord, 0, 13, 20, Date.now());
      const parts = { list: low[3] && !low[7] && !low[13] && high[13] && any[13], low: Array.isArray(inLow) && /Requires Barracks level 10: this Barracks is level 1/.test(inLow[1]), high: inHigh === null,
        shared: shared === null && !q1[41] && q1[42]?.[0]?.num === 20, warriors: warriors === null && q2[41]?.[0]?.num === 10 && q2[42]?.[0]?.num === 10, none: Array.isArray(none) && /Requires Barracks level 10/.test(none[1]) };
      ok(Object.values(parts).every(Boolean), 'each Barracks trains only what its own level allows: a level 1 one beside a level 10 one lists and refuses Catapults, a shared order goes only to barracks high enough'
        + (Object.values(parts).every(Boolean) ? '' : ` (off: ${Object.keys(parts).filter(k => !parts[k]).join(', ')})`));
      srv.game.abandonCastle?.(lord, city);
    }
    const locked = await c.call('troop.produceTroop', { castleId: castle.id, positionId: 5, troopType: 4, num: 1, isShare: false, toIdle: false });
    ok(locked.ok < 0 && /Requires/.test(locked.errorMsg), 'locked troops are refused with the requirement');

    // Academy research (Town Hall is level 2 by now).
    ok((await c.call('castle.newBuilding', { castleId: castle.id, positionId: 6, buildingType: 25 })).ok === 1, 'build Academy');
    await c.wait('server.BuildComplate', 5000, d => d.buildingBean.positionId === 6 && d.buildingBean.status === 0);
    const techs = await c.call('tech.getResearchList', { castleId: castle.id });
    ok(techs.academyCount === 1 && techs.acailableResearchBeans.length === 19, 'Academy lists all 19 research topics');
    const agri = techs.acailableResearchBeans.find(t => t.typeId === 1);
    ok(agri.permition && agri.conditionBean.gold === 1000 && agri.conditionBean.food === 500, 'Agriculture cost comes from the client data');
    const res1 = await c.call('tech.research', { castleId: castle.id, techId: 1 });
    ok(res1.ok === 1 && res1.tech.upgradeing, 'Agriculture research starts');
    const done1 = (await c.wait('server.ResearchCompleteUpdate', 5000)).data;
    ok(done1.typeId === 1 && done1.level === 1, 'research finishes and the client is told');
    {
      // Requirements from the wiki's research pages.
      const list = (await c.call('tech.getResearchList', { castleId: castle.id })).acailableResearchBeans, by = id => list.find(t => t.typeId === id);
      const agri2 = by(1).conditionBean.buildings.find(b => b.typeId === 7), mining = by(4).conditionBean.techs.find(t => t.id === 3), msci = by(8).conditionBean.buildings.find(b => b.typeId === 22);
      ok(agri2 && agri2.level === 2 && !agri2.successFlag && !by(1).permition && mining && mining.level === 1 && msci && msci.level === 1,
        'research needs the wiki\'s prerequisites: Agriculture 2 a level 2 Farm, Mining Masonry 1, Military Science a Forge');
      const G = srv.game, pl = srv.store.db.players[srv.store.db.castles[castle.id].playerId], cc = srv.store.db.castles[castle.id];
      const saved = { ...pl.techs }, base = id => G.data.troops[id].time / G.logic.speed;
      pl.techs[8] = 2; const ms2 = G.troops.unitSeconds(cc, pl, 3) / base(3);
      pl.techs[8] = 10; const ms10 = G.troops.unitSeconds(cc, pl, 3) / base(3);
      pl.techs[5] = 5; const ram = G.troops.unitSeconds(cc, pl, 12) / base(12), sword = G.troops.unitSeconds(cc, pl, 6) / base(6);
      pl.techs[17] = 10; const fort = G.forts.unitSeconds(pl, 14) / (G.data.forts[14].time / G.logic.speed);
      pl.techs = saved;
      ok(Math.abs(ms2 - 0.81) < 1e-9 && Math.abs(ms10 - Math.pow(0.9, 10)) < 1e-9 && Math.abs(ram - Math.pow(0.9, 5)) < 1e-9 && Math.abs(sword - Math.pow(0.9, 10)) < 1e-9 && Math.abs(fort - Math.pow(0.9, 10)) < 1e-9,
        'Military Science takes 10% off per level (81% at 2, 35% at 10); siege units go by Metal Casting instead (Military Science 10 and Metal Casting 5: 59%, as live); Construction speeds wall defenses the same way (35% at 10)');
      // The mayor's attack (the guide's Swordsmen page: 3:45, 1:19 with research 10, 1:09 with 100 attack, 0:20 with 1,000).
      const hook = G.logic.hooks.mayor, at = n => { G.logic.hooks.mayor = (c, kind) => kind === 'attack' ? n : 0; pl.techs[8] = 10; const t = G.troops.unitSeconds(cc, pl, 6) * G.logic.speed; pl.techs = { ...saved }; return t; };
      const s0 = at(0), s100 = at(100), s1000 = at(1000);
      G.logic.hooks.mayor = hook; pl.techs = saved;
      ok(Math.round(s0) === 78 && Math.round(s100) === 68 && Math.round(s1000) === 19, `a mayor's attack speeds training, 13% per 100 points (swordsmen ${s0.toFixed(0)} s, ${s100.toFixed(0)} s, ${s1000.toFixed(0)} s)`);
      // A research counts in a city only up to its Academy's level (Fox, Dec 9 2026: "The academy should be required for
      // every city. The player shouldn't get academy bonuses in the city unless they have an academy of the appropriate
      // level for that bonus"): a lord with every research at 10 gets none of it in a city without an Academy, all of it
      // with a level 10 one, and up to its level between (none of a topic whose first level needs a higher Academy:
      // Archery from 4). It counts so for production, storage, building, training, marching, carrying, fighting (the
      // attacker's city and the defender's) and scouting; what the lord has researched (prerequisites) is his own.
      {
        const was = G.rules.academyPerCity; G.rules.academyPerCity = true;
        const lord = G.createPlayer({ name: 'Scholar' }, { userName: 'Scholar' }), c0 = G.castlesOf(lord)[0], L = G.logic, A = G.armies;
        lord.techs = Object.fromEntries(Object.keys(G.data.techs).map(id => [id, 10]));
        for (const pos of Object.keys(c0.buildings)) if (c0.buildings[pos].typeId === 25) delete c0.buildings[pos];
        const slot = (() => { let i = 0; while (c0.buildings[i]) i++; return i; })(), setAcademy = lv => { if (lv) c0.buildings[slot] = { typeId: 25, level: lv, status: 0, startTime: 0, endTime: 0 }; else delete c0.buildings[slot]; };
        const troops = { archer: 1000, lightCavalry: 1000 }, tile = { id: 1, type: require('../src/game/world').T.FOREST, level: 1 };
        const snap = () => ({ agri: L.techLevel(lord, 1, c0), archery: L.techLevel(lord, 14, c0), food: L.rates(c0, lord).food, cap: L.capacity(c0, lord, 'food'), build: L.buildSeconds(lord, 1, 5, c0),
          train: G.troops.unitSeconds(c0, lord, 3), speed: A.speedOf(troops, lord, null, c0), load: A.load(troops, lord, c0), atk: A.attackMods(lord, null, troops, tile, c0).attack,
          def: G.combat.mods(L, lord, null, troops, { side: 'defence', city: c0 }).defence, inf: A.wildInformatics(lord, c0), bean: G.research.bean(c0, lord, 1, { effects: true }) });
        setAcademy(0); const none = snap(); setAcademy(3); const three = snap(); setAcademy(10); const ten = snap();
        const own = G.research.condition(c0, lord, 13, 1).techs.every(t => t.successFlag) && L.techLevel(lord, 1) === 10;
        setAcademy(0); G.rules.academyPerCity = was;
        const off = L.techLevel(lord, 1, c0) === 10;   // (the rule off: the lord's own level everywhere)
        ok(none.agri === 0 && three.agri === 3 && ten.agri === 10 && none.archery === 0 && three.archery === 0 && ten.archery === 10
          && none.food < three.food && three.food < ten.food && none.cap < ten.cap && none.build > ten.build && none.train > ten.train && none.speed < ten.speed && none.load < ten.load
          && none.atk < ten.atk && none.def < ten.def && none.inf < ten.inf && none.bean.level === 10 && none.bean.cityLevel === 0 && three.bean.cityLevel === 3 && ten.bean.cityLevel === 10
          && three.bean.cityEffect === G.research.effectOf(1, 3) && own && off,
          `research counts in a city only up to its Academy's level: Agriculture 10 counts 0, 3 and 10 with no Academy, a level 3 and a level 10 one (food ${Math.round(none.food)}, ${Math.round(three.food)}, ${Math.round(ten.food)} an hour); Archery none below Academy 4; storage, building, training, marching, carrying, attack, defence and scouting alike`);
        // (the web Academy shows it: "(3 here)" on a topic's tile, the level and bonus it counts as in its tooltip, and
        // the rule under the Academy count: patch-academy-per-city.py)
        const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
        const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(js.includes('e.cityLevel!=null&&e.cityLevel<e.level&&t.jsxs("span",{className:"aow-ac-here"') && js.includes('children:[" (",e.cityLevel," here)"]')
          && js.includes('["In this city (Academy Lv ",e.avalevel,"): Lv ",e.cityLevel,", "') && js.includes('"Research counts in each city only up to that city\'s Academy level."'),
          'the web Academy shows how much of each research counts in its city, and says why');
      }
      // The web Academy's tooltip: each topic's current and next level's bonus as the server applies it (Fox, Nov 29
      // 2026); the Flash client's list stays as it was.
      const wr = [], webList = () => { wr.length = 0; G.handle({ id: 'rt-web', web: true, player: pl, ip: 'test', closed: false, send: (cmd, data) => wr.push({ cmd, data }), close(){} }, 'tech.getResearchList', { castleId: castle.id }); return wr.find(m => m.cmd === 'tech.getResearchList')?.data.acailableResearchBeans || []; };
      pl.techs = { ...saved, 8: 2, 15: 1, 9: 10 };
      const wl = webList(), wb = id => wl.find(t => t.typeId === id) || {};
      pl.techs = saved;
      ok(wb(1).effect === 10 && wb(1).nextEffect === 20 && wb(8).effect === 19 && wb(8).nextEffect === 27.1 && wb(15).effect === 10 && wb(15).nextEffect === 21
        && wb(17).effect === 0 && wb(17).nextEffect === 10 && wb(9).effect === 50 && wb(9).nextEffect === null && wb(5).effect === 0 && wb(5).nextEffect === 10
        && !('effect' in list[0]) && !('nextEffect' in list[0]),
        `the web Academy gets each research's bonus now and at the next level (Agriculture 1: ${wb(1).effect}% then ${wb(1).nextEffect}%; Military Science 2 takes ${wb(8).effect}% off training, 3 would take ${wb(8).nextEffect}%; Stockpile 1: +${wb(15).effect}% then +${wb(15).nextEffect}%; Military Tradition 10: ${wb(9).effect}%, no next); the Flash client's list has no such fields`);
      // Each city's Academy researches on its own (Fox, Nov 29 2026: "cant research in 2nd city acts like something is
      // already being researched"): one topic at a time in a city, a topic in one city at a time.
      { const R = G.research, keepR = JSON.parse(JSON.stringify(pl.researches || {})), keepB = JSON.parse(JSON.stringify(cc.buildings)), res0 = { ...cc.res }, techs0 = { ...pl.techs };
        cc.buildings[6].level = 5; cc.buildings[1990] = { typeId: 7, level: 5, status: 0 }; cc.buildings[1991] = { typeId: 4, level: 5, status: 0 };   // Academy 5, a Farm and a Sawmill
        const c2 = { ...JSON.parse(JSON.stringify(cc)), id: cc.id + 777777, name: 'Second' };
        for (const x of [cc, c2]) Object.assign(x.res, { food: 1e7, wood: 1e7, stone: 1e7, iron: 1e7, gold: 1e7 });
        pl.researches = {}; pl.techs = { ...techs0, 1: 1, 2: 0 };
        const now = Date.now(), name = id => G.data.techs[id].name.trim();
        const a1 = R.start(cc, pl, 2, now), a2 = R.start(c2, pl, 1, now);   // Lumbering in the first city, Agriculture in the second
        const c3 = { ...JSON.parse(JSON.stringify(c2)), id: cc.id + 888888 }, same = R.start(c3, pl, 2, now), busy = R.start(cc, pl, 3, now);
        const l2 = R.list(c2, pl), by2 = id => l2.find(t => t.typeId === id) || {};
        const shown = by2(2).upgradeing && by2(2).castleId === cc.id && by2(1).upgradeing && by2(1).castleId === c2.id && !by2(3).permition;
        const cancel2 = R.cancel(pl, { [c2.id]: c2 }, c2.id), left = R.running(pl).map(r => r.techId).join();
        R.inCity(pl, cc.id).endTime = now - 1; const done = R.completeDue(pl, now);
        ok(!a1 && !a2 && /Lumbering is already being researched in another/.test(same?.[1]) && /already researching Lumbering/.test(busy?.[1]) && shown && !cancel2 && left === '2'
          && done.length === 1 && pl.techs[2] === 1 && !R.running(pl).length,
          `each city's Academy researches on its own: ${name(2)} in one city and ${name(1)} in another at once; the same topic in a second city and a second topic in a busy city are refused; the other cities' research shows as under way; cancelling or finishing one leaves the other`);
        pl.researches = keepR; cc.buildings = keepB; Object.assign(cc.res, res0); pl.techs = techs0;
        // (an older save's single research moves into the city list)
        const old = { techs: {}, research: { techId: 3, level: 1, castleId: 5, startTime: 1, endTime: 2, cost: {} } }; R.all(old);
        ok(!('research' in old) && old.researches[5]?.techId === 3, 'a research saved before this version carries over'); }
    }

    // Building requirements from the wiki's building pages: Town Hall 3 needs Walls 1, the Walls need a level 2
    // Quarry and a Workshop, the Workshop a level 2 Forge, the Forge a level 3 Ironmine.
    {
      const th3no = await c.call('castle.upgradeBuilding', { castleId: castle.id, positionId: -1 });
      const wallsNo = await c.call('castle.newBuilding', { castleId: castle.id, positionId: -2, buildingType: 32 });
      const forgeNo = await c.call('castle.newBuilding', { castleId: castle.id, positionId: 21, buildingType: 22 });
      ok(th3no.ok < 0 && /Walls level 1/.test(th3no.errorMsg) && wallsNo.ok < 0 && /Quarry level 2/.test(wallsNo.errorMsg) && forgeNo.ok < 0 && /Ironmine level 3/.test(forgeNo.errorMsg),
        'the wiki\'s building requirements: ' + [th3no.errorMsg, wallsNo.errorMsg, forgeNo.errorMsg].join(' / '));
      // Skip the build times: set up the chain directly for the tests that follow.
      const cc = srv.store.db.castles[castle.id], put = (pos, typeId, level) => { cc.buildings[pos] = { typeId, level, status: 0, startTime: 0, endTime: 0 }; };
      cc.buildings['1003'].level = 2; cc.buildings['1004'].level = 3; put(21, 22, 2); put(20, 26, 1); put(-2, 32, 1);
    }
    // Speed-up item on a long upgrade: Town Hall 2 -> 3 is 3600s / 600 = 6s; 15 minutes off finishes it.
    const th3up = await c.call('castle.upgradeBuilding', { castleId: castle.id, positionId: -1 }); ok(th3up.ok === 1, 'Town Hall 3 upgrade starts' + (th3up.ok === 1 ? '' : ': ' + th3up.errorMsg));
    const sp = await c.call('castle.speedUpBuildCommand', { castleId: castle.id, positionId: -1, itemId: 'consume.2.a' });
    ok(sp.ok === 1, 'Beginner Guidelines accepted as a speed-up');
    const th3 = await c.wait('server.BuildComplate', 3000, d => d.buildingBean.positionId === -1 && d.buildingBean.status === 0);
    ok(th3.data.buildingBean.level === 3, 'the speed-up finishes the Town Hall');

    // An item the lord doesn't have but can afford is bought at the shop price as it's used (UIUtil.checkItem
    // lets the client send it: the item or its price in coins).
    {
      const P = srv.store.db.players[srv.store.db.castles[castle.id].playerId], had = P.items['consume.2.a'] || 0, coinsWas = P.coins;
      const price = srv.game.data.items['consume.2.a'].price;
      P.items['consume.2.a'] = 0; P.coins = 0;
      const up = await c.call('castle.upgradeBuilding', { castleId: castle.id, positionId: 1003 });
      const broke = await c.call('castle.speedUpBuildCommand', { castleId: castle.id, positionId: 1003, itemId: 'consume.2.a' });
      P.coins = 1000;
      const bought = await c.call('castle.speedUpBuildCommand', { castleId: castle.id, positionId: 1003, itemId: 'consume.2.a' });
      ok(up.ok === 1 && broke.ok < 0 && bought.ok === 1 && P.items['consume.2.a'] === 0 && price > 0 && P.coins === 1000 - price,
        `an item that's missing is bought with coins as it's used (${bought.ok === 1 ? 'for ' + price : bought.errorMsg}), and refused without the coins (${broke.errorMsg})` + (up.ok === 1 ? '' : ': ' + up.errorMsg));
      await c.wait('server.BuildComplate', 3000, d => d.buildingBean.positionId === 1003 && d.buildingBean.status === 0).catch(() => {});
      P.items['consume.2.a'] = had; P.coins = coinsWas;
    }
    // Production boost item.
    await c.call('shop.buy', { itemId: 'player.resinc.1', amount: 1 });
    const use = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.resinc.1', num: 1 });
    const buff = (await c.wait('server.PlayerBuffUpdate')).data;
    ok(use.ok === 1 && buff.buffBean.typeId === 'IncFoodProduceBuff', 'Plowshares starts a food production buff');
    const prod = await c.call('interior.getResourceProduceData', { castleId: castle.id });
    const food = prod.resourceProduceDataBean.find(b => b.typeid === 1);
    ok(food.productionCapacity > 0 && food.cimeliaPercentage === Math.round(food.productionCapacity * 0.25) && food.technologicalPercentage === Math.round(food.productionCapacity * 0.10) && food.naturalPercentage === 100 * srv.game.logic.speed,
      `production screen shows the fields' output, Providence and the item and Agriculture bonuses as amounts (${JSON.stringify({ cap: food.productionCapacity, item: food.cimeliaPercentage, tech: food.technologicalPercentage, nat: food.naturalPercentage })})`);
    const rank = await c.call('rank.getPlayerRank', { pageSize: 10, pageNo: 1, sortType: 0, key: null });
    ok(rank.beans.length === Object.keys(srv.store.db.players).length && rank.beans.some(b => b.userName === 'Tester'), 'player ranking lists the lords');

    // ---------- milestone 3: Historic Cities ----------
    const world = require('../src/game/world');
    const grid = require('./historic-grid.json');
    const plain = s => String(s).replace(/^﻿/, '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');
    const near = (a, b) => { a = plain(a); b = plain(b); if (a === b) return true; const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
      for (let j = 1; j <= b.length; j++) d[0][j] = j; for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return d[a.length][b.length] <= 2; };
    const wrong = [];
    // (rules.historic.renames: Constantinople, Kyoto and Delhi for Fox's Canberra, Ottawa and Islamabad, and 12 level 14s,
    // Dec 2 2026)
    const finalName = new Map((srv.game.historicRenames || []).map(r => [r.id, r.to]));
    for (const lv of ['18', '16', '14']) for (const [x, y, gridName] of grid[lv]){
      const h = world.historicAt(world.idOf(x, y)), name = finalName.get(world.idOf(x, y)) || gridName;
      if (!h || String(h.level) !== lv || !near(h.name, name)) wrong.push(`${x},${y} ${name} -> ${h ? h.name + ' L' + h.level : 'nothing'}`);
    }
    ok(wrong.length === 0, `all ${grid['18'].length + grid['16'].length + grid['14'].length} Historic Cities in Fox's grid are in place` + (wrong.length ? ': ' + wrong.slice(0, 5).join('; ') : ''));
    const hm = await c.call('common.mapInfoSimple', { castleId: castle.id, x1: 28, y1: 160, x2: 38, y2: 170 });
    const sara = hm.castles.find(b => b.id === world.idOf(33, 165));
    ok(hm.mapStr.slice(2 * (5 * 11 + 5), 2 * (5 * 11 + 5) + 2) === 'ca' && sara && sara.name === 'Cordoba' && sara.powerLevel === 2 && sara.npc && sara.playerLogoUrl === null && sara.zoneName === 'FRIESLAND',
      'Cordoba (Sarajevo until Dec 2026) is drawn as a level 14 Historic City in Friesland');
    const atl = await c.call('field.getOtherFieldInfo', { castleId: castle.id, fieldId: 0 });
    ok(atl.bean.powerLevel === 0 && /Atlantis/.test(atl.bean.name), 'Atlantis at 0,0 is the level 18 Historic City');
    const dc = await c.call('field.getOtherFieldInfo', { castleId: castle.id, fieldId: world.idOf(100, 100) });
    ok(dc.bean.powerLevel === 1 && dc.bean.name === 'Washington, D.C.', 'Washington, D.C. at 100,100 is a level 16 capital');
    {
      // Fox, Dec 2 2026: the capitals that became capitals only after 1840 make way for Constantinople, Kyoto and Delhi,
      // each with its own introduction and ruler; the level 12 Istanbul, Kyoto and New Delhi take the old names.
      const info = (x, y) => c.call('field.getOtherFieldInfo', { castleId: castle.id, fieldId: world.idOf(x, y) }).then(r => r.bean);
      const [con, kyo, del, can, ott, isl] = await Promise.all([[500, 700], [100, 700], [700, 700], [531, 369], [423, 351], [45, 9]].map(([x, y]) => info(x, y)));
      const rulers = srv.game.hh.rulers(), named = n => [...srv.game.hh.roster.values()].find(h => h.name === n)?.id;
      const names = [...world.historicEntries()].map(([, h]) => h.name);
      ok(con.name === 'Constantinople' && con.powerLevel === 1 && /^Constantinople was founded by the Roman emperor Constantine/.test(con.description)
        && kyo.name === 'Kyoto' && /^Kyoto was founded as Heian-kyō in 794 .*Emperor Jimmu/.test(kyo.description) && del.name === 'Delhi' && /Razia Sultana/.test(del.description)
        && can.name === 'Canberra' && can.powerLevel === 3 && /Australia/.test(can.description) && ott.name === 'Ottawa' && isl.name === 'Islamabad'
        && world.historicAt(world.idOf(500, 100))?.name === 'Babylon' && world.historicAt(world.idOf(500, 100))?.level === 16 && /^Babylon was a city-state/.test(world.historicAt(world.idOf(500, 100))?.intro)
        && world.historicAt(world.idOf(297, 33))?.name === 'Loyang' && world.historicAt(world.idOf(297, 33))?.level === 14 && rulers[named('King Hammurabi of Babylon')] === world.idOf(500, 100) && srv.store.db.hh[named('Wu Zetian')]?.status === 'free'
        && world.historicAt(world.idOf(363, 99))?.name === 'Cusco' && world.historicAt(world.idOf(363, 99))?.level === 14 && /Inca/.test(world.historicAt(world.idOf(363, 99))?.intro)
        && ['Constantinople', 'Kyoto', 'Delhi', 'Istanbul', 'New Delhi'].every(n => names.filter(x => x === n).length === (n === 'Istanbul' || n === 'New Delhi' ? 0 : 1))
        && rulers[named('Constantine the Great')] === world.idOf(500, 700) && rulers[named('Emperor Jimmu')] === world.idOf(100, 700) && srv.store.db.hh[named('Oda Nobunaga')]?.status === 'ruler' && rulers[named('Oda Nobunaga')] === world.idOf(297, 627) && rulers[named('Akbar the Great')] === world.idOf(700, 700) && rulers[named('Charles IV, Holy Roman Emperor')] === world.idOf(100, 300) && srv.store.db.hh[named('Jan Hus')]?.status === 'free'
        && srv.store.db.hh[named('Captain James Cook')]?.status === 'free' && srv.store.db.hh[named('Samuel de Champlain')]?.status === 'free' && Object.keys(rulers).length === 145,
        'Constantinople, Kyoto and Delhi are capitals with their own introductions, ruled by Constantine the Great, Emperor Jimmu and Akbar the Great, and Babylon is one in Loyang\'s place, ruled by Hammurabi (Wu Zetian waits in NPC cities); Charles IV rules Prague (Jan Hus waits in NPC cities); Canberra, Ottawa and Islamabad are level 12s; old cities such as Cusco take the place of modern level 14 capitals such as Brasilia, and James Cook and Samuel de Champlain wait in NPC cities');
      {
        // Fox, Dec 2 2026: every level 14 has a leader ("Either all 14's have a leader, or none of them do"), 79 of them by
        // trading names with a level 12 whose history has one (Muscat for Winchester, Pyongyang for Seoul ...).
        const l14 = [...world.historicEntries()].filter(([, h]) => h.level === 14), led = new Set(Object.values(rulers));
        const [win, mus, seoul, pyo, lux] = [[363, 33], [333, 783], [297, 165], [189, 351], [33, 429]].map(([x, y]) => world.historicAt(world.idOf(x, y)));
        const alfred = named('Alfred the Great'), john = srv.game.hh.roster.get(830), st = srv.game.hh.rulerStats(srv.game.hh.roster.get(alfred));
        const held = [708, 709].filter(id => srv.game.hh.isRuler(id));
        ok(l14.length === 128 && l14.every(([id]) => led.has(id)) && new Set(names).size === names.length
          && win?.name === 'Winchester' && win.level === 14 && /Winchester/.test(win.intro) && mus?.name === 'Muscat' && mus.level === 12 && /Oman/.test(mus.intro)
          && seoul?.name === 'Seoul' && pyo?.name === 'Pyongyang' && pyo.level === 12 && rulers[alfred] === world.idOf(363, 33) && srv.store.db.hh[alfred]?.status === 'ruler'
          && lux?.name === 'Luxembourg' && john?.name === 'John the Blind' && rulers[830] === world.idOf(33, 429)
          && st.pol === 251 && st.atk === 251 && st.int === 251 && st.ldr === 251 && !held.length,
          `every level 14 Historic City has a leader of its own history (Alfred the Great in Winchester, once Muscat, which a level 12 takes; John the Blind in Luxembourg), at 251 in each stat and 251 leadership (400 each at level 150, 1.32.0); no city's name is there twice, and Sigismund and Aurelian, whom lords hold, lead none${held.length ? ': ' + held : ''}`);
      }
      // A ruler who no longer rules: from an NPC's city he goes free; serving the lord who holds his city, he hands
      // over to its new ruler, who serves that lord at his level (hh.retireRulers).
      const hh = srv.store.db.hh, cook = named('Captain James Cook'), cham = named('Samuel de Champlain'), cons = named('Constantine the Great');
      const was = { cook: hh[cook], cham: hh[cham], cons: hh[cons] }, home = srv.store.db.castles[castle.id];
      const obj = { id: 'retire-test', name: 'James Cook', level: 40, exp: 0, base: { pol: 1, atk: 1, int: 1 }, added: { pol: 10, atk: 20, int: 9 }, points: 0, status: 0, loyalty: 100, bound: world.idOf(500, 700), historic: cook, face: 'images/icon/hero/314.png' };
      home.heroes.push(obj);
      hh[cook] = { status: 'bound', castleId: home.id, heroId: obj.id }; hh[cham] = { status: 'ruler', fieldId: world.idOf(100, 700) }; hh[cons] = { status: 'ruler', fieldId: world.idOf(500, 700) };
      const n = srv.game.hh.retireRulers();
      const res = { n, name: obj.name, lv: obj.level, added: obj.added.atk, hist: obj.historic, cons: hh[cons]?.status, cook: hh[cook]?.status, cham: hh[cham]?.status };
      home.heroes = home.heroes.filter(h => h !== obj); hh[cook] = was.cook; hh[cham] = was.cham; hh[cons] = was.cons;
      ok(res.n === 2 && res.name === 'Constantine the Great' && res.lv === 40 && res.added === 20 && res.hist === cons && res.cons === 'bound' && res.cook === 'free' && res.cham === 'free',
        'a ruler who no longer rules goes free; one serving the lord who holds his city hands over to the new ruler, who keeps his level and points for that lord');
    }

    const l12 = world.tileAt(srv.store, world.idOf(9, 9));
    ok(l12.historic && l12.historic.level === 12 && !world.historicAt(world.idOf(0, 9)), 'level 12 Historic Cities are every 18 tiles from 9,9');
    // Fox's checks on the live server (Oct 2026).
    const live12 = [[9, 9, 'San Jose'], [675, 279, 'Townsville'], [243, 585, 'Jihlava'], [261, 585, 'Chomutov'], [279, 585, 'Prerov'], [783, 783, 'Hong Kong']];
    const bad12 = live12.filter(([x, y, n]) => { const h = world.historicAt(world.idOf(x, y)); return !h || h.level !== 12 || !near(h.name, n); });
    ok(bad12.length === 0, 'level 12 names match the live server' + (bad12.length ? ': ' + bad12.map(b => b.join(',')).join('; ') : ''));
    {
      // Fox: each state (200 x 200) has 1 capital, 8 level 14s and 121 level 12s, the level 12s every 18 tiles from 9,9.
      const per = new Map();
      for (const [, h] of world.historicEntries()){ if (h.level > 16) continue; const st = Math.floor(h.y / 200) * 4 + Math.floor(h.x / 200), o = per.get(st) || { 12: 0, 14: 0, 16: 0 }; o[h.level]++; per.set(st, o); }
      const off = [...per].filter(([, o]) => o[12] !== 121 || o[14] !== 8 || o[16] !== 1);
      ok(per.size === 16 && !off.length && srv.game.historicCount === 1 + 16 + 128 + 1936,
        'every state has 1 capital, 8 level 14s and 121 level 12s' + (off.length ? ': ' + off.map(([st, o]) => `state ${st} ${JSON.stringify(o)}`).join('; ') : ''));
      const h621 = world.historicAt(world.idOf(621, 297)), last14 = [[693, 759], [759, 759]].map(([x, y]) => world.historicAt(world.idOf(x, y)));
      ok(h621?.level === 12 && last14.every(h => h?.level === 14 && h.name), 'the level 12 beside Harare (621,297) and the last two level 14s (693,759 and 759,759) are there');
    }
    {
      // Fox: a level 12 at 99,99 in every version, Olathe on the live server, beside Washington, D.C.; each capital
      // has its level 12 neighbour (Moscow's Pueblo at 693,99, Canberra's Las Palmas at 495,693 ...).
      const olathe = world.historicAt(world.idOf(99, 99));
      const capNear = [[297, 99], [693, 99], [99, 297], [297, 297], [693, 495], [495, 693], [693, 693]].filter(([x, y]) => world.historicAt(world.idOf(x, y))?.level !== 12);
      ok(olathe?.level === 12 && olathe.name === 'Olathe' && world.historicAt(world.idOf(100, 100))?.level === 16 && !capNear.length,
        'Olathe is the level 12 at 99,99 beside Washington, D.C., and every capital has its level 12' + (capNear.length ? ': missing ' + capNear.join('; ') : ''));
      const t = world.tileAt(srv.store, world.idOf(99, 99));
      ok(t.type === world.T.NPC && t.historic?.name === 'Olathe', 'the map shows Olathe at 99,99');
    }
    {
      // Fox: for PvP every Historic City has flats on all sides within 1 tile, except where another Historic City is
      // (99,99 beside 100,100). The web client draws the terrain itself, so its patched generator must agree.
      let notFlat = [], rings = 0;
      for (const [, h] of world.historicEntries()) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++){
        if (!dx && !dy) continue;
        const id = world.idOf(h.x + dx, h.y + dy);
        if (world.historicAt(id) || srv.store.db.tiles[id]) continue;
        rings++;
        const tt = world.tileAt(srv.store, id);
        if (tt.type !== world.T.FLAT && notFlat.length < 5) notFlat.push(`${h.x + dx},${h.y + dy} beside ${h.name}`);
      }
      ok(rings > 16000 && !notFlat.length && world.historicAt(world.idOf(100, 100))?.level === 16 && world.tileAt(srv.store, world.idOf(799, 799)).type === world.T.FLAT,
        'every Historic City has flats all round it (Washington, D.C. and Olathe side by side; Atlantis\'s ring wraps)' + (notFlat.length ? ': not flat at ' + notFlat.join('; ') : ''));
      const fs = require('fs'), path = require('path'), pub = path.join(__dirname, '..', 'public');
      const js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      const a = js.indexOf('const r1=1,i1=2'), END = 'return{type:a,level:r,power:4,name:""}}', b = js.indexOf(END, a) + END.length;
      const cl = new Function(js.slice(a, b) + ';return { v1, av };')();
      // The web client's troop stats (Barracks and troop tooltips) are the game data the battles use (Fox, Nov 29 2026:
      // "Cataphracts should have 80 range, not 100"; five troops were wrong).
      { const tm = js.match(/cv=(\{2:\{life:[^;]*?pop:8\}\})/), cv = tm && new Function('return ' + tm[1])();
        const wrong = cv ? Object.values(srv.game.data.troops).filter(t => { const c = cv[t.id] || {}; return c.life !== t.life || c.atk !== t.attack || c.def !== t.defence || c.rng !== t.range || c.pop !== t.population; }).map(t => t.name.trim()) : ['(table not found)'];
        ok(!wrong.length && cv[10].rng === 80, `the web client shows every troop's stats as battles use them (Cataphract range ${cv?.[10]?.rng}, life ${cv?.[10]?.life})` + (wrong.length ? ': wrong for ' + wrong.join(', ') : '')); }
      ok(js.includes('(ue==="server.CastleUpdate"||ue==="server.CastleFieldUpdate")&&(clearTimeout(Y),Y=setTimeout(ae,250))'),
        'the web map asks for the city\'s valleys again when one is taken, lost or given up (server.CastleFieldUpdate), so it shows at once');
      cl.v1({ seed: String(srv.store.db.seed), size: world.SIZE, resetDay: 0, historic: [...world.historicEntries()].map(([, h]) => ({ x: h.x, y: h.y, level: h.level, power: h.powerLevel, name: h.name })), flatRing: world.flatRing() });
      let differ = 0;
      for (const [, h] of world.historicEntries()) for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++){
        const id = world.idOf(h.x + dx, h.y + dy), { x, y } = world.xy(id);
        if (cl.av(x, y).type !== (world.historicAt(id) ? world.T.NPC : world.terrain(srv.store.db.seed, id).type)) differ++;
      }
      ok(differ === 0, 'the web client draws the same flats around Historic Cities as the server has' + (differ ? ` (${differ} tiles differ)` : ''));
    }
    const g12 = srv.game.npc.full(l12);
    const either = (g12.troops.swordsmen || 0) + (g12.troops.pikemen || 0), cav = (g12.troops.heavyCavalry || 0) + (g12.troops.lightCavalry || 0);
    ok(g12.troops.militia === 1120000 && either === 162666 && g12.troops.archer === 42807 && cav === 108444 && g12.forts.trap === 22000 && g12.ruler.level === 100,
      'a level 12 Historic City has its real garrison and a level 100 ruler');
    {
      // The ruler's portrait in battle and scout reports: the live game's king.png or queen.png (Fox).
      const r1 = srv.game.npc.ruler(l12);
      ok(r1.face === `images/icon/player/${r1.name.toLowerCase()}.png`, `a Historic City's ${r1.name} has the live portrait (${r1.face})`);
      // An ordinary barbarian hero has one of the generic portraits, the same one all day (Fox: live reports show it).
      const N = srv.game.npc, npcT = { id: world.idOf(5, 7), type: world.T.NPC, level: 8 }, h1 = N.hero(npcT), h2 = N.hero(npcT);
      const faces = srv.game.data.portraits.male;
      ok(faces.length > 0 && faces.includes(h1.face) && h1.face === h2.face && h1.name === h2.name, `a barbarian hero (${h1.name}) has a generic portrait (${h1.face})`);
    }
    const g14 = srv.game.npc.full(world.tileAt(srv.store, world.idOf(33, 165))), g16 = srv.game.npc.full(world.tileAt(srv.store, world.idOf(100, 100))), g18 = srv.game.npc.full(world.tileAt(srv.store, 0));
    {
      // The original servers' siege (Fox, Dec 17 2026): 14,640 at level 12 and 36,600 at 14, whichever kind it rolls
      // (merged servers field as many as the cavalry); NPC 6 has 2,250 abatis; levels 12 and 14 hold an NPC 10's stores.
      const N = srv.game.npc, siege = (t, at) => { const x = N.full(t, at).troops; return ['ballista', 'catapult', 'batteringRam'].map(k => x[k] ? `${k} ${x[k]}` : '').join(''); };
      const t12 = world.tileAt(srv.store, world.idOf(9, 9)), t14 = world.tileAt(srv.store, world.idOf(33, 165)), seen12 = new Set(), seen14 = new Set();
      for (let d = 0; d < 60; d++){ const at = Date.now() + d * 86400000; seen12.add(siege(t12, at)); seen14.add(siege(t14, at)); }
      const npc10s = N.full({ type: 12, level: 10 }).res, s14 = N.full(t14).res;
      const only = (seen, ok) => [...seen].every(s => ok.includes(s)) && seen.size >= 2;
      ok(only(seen12, ['ballista 14640', 'catapult 14640', 'batteringRam 14640']) && only(seen14, ['ballista 36600', 'catapult 36600', 'batteringRam 36600'])
        && N.full({ type: 12, level: 6 }).forts.abatis === 2250 && s14.food === npc10s.food && s14.gold === npc10s.gold,
        `Historic City siege comes the original servers' numbers, the same whichever kind it rolls (level 12: ${[...seen12].sort().join(', ')}; level 14: ${[...seen14].sort().join(', ')}); NPC 6 has 2,250 abatis; a level 14 holds an NPC 10's stores`);
    }
    ok(g14.troops.militia === 2800000 && g14.troops.archer === 171228 && g16.troops.militia === 7000000 && g16.troops.archer === 428070
      && g18.troops.militia === 14000000 && g18.troops.archer === 856140 && g18.forts.arrowTower === 6666, 'level 14, 16 and 18 Historic Cities have their real garrisons');
    {
      // Levels 16 and 18 (the guide): always Cataphracts and Catapults; only swordsmen and pikemen change day to day.
      const t16 = world.tileAt(srv.store, world.idOf(100, 100)), t18 = world.tileAt(srv.store, 0), seen = new Set();
      let fixed = true;
      for (let d = 0; d < 20; d++){
        const at = Date.now() + d * 86400000, a = srv.game.npc.full(t16, at).troops, b = srv.game.npc.full(t18, at).troops;
        for (const [x, cav, cat] of [[a, 677777, 91500], [b, 1355555, 183000]])
          if (x.heavyCavalry !== cav || x.catapult !== cat || x.lightCavalry || x.ballista || x.batteringRam) fixed = false;
        seen.add(a.swordsmen ? 'swordsmen' : 'pikemen');
      }
      ok(fixed && seen.size === 2, 'level 16 and 18 Historic Cities always have Cataphracts and Catapults; their swordsmen and pikemen still alternate');
    }
    const npc10 = srv.game.npc.full({ type: 12, level: 10 }), npc5 = srv.game.npc.full({ type: 12, level: 5 });
    ok(npc10.troops.militia === 400000 && npc10.forts.arrowTower === 3666 && npc10.res.food === 19000000 && npc5.troops.pikemen === 1000 && npc5.res.gold === 25000 && npc10.res.gold === 50000 && srv.game.npc.full({ type: 12, level: 1 }).res.gold === 5000
      // (gold 5,000 a level: Fox, Dec 3 2026, rules.npcGold; a city still holding more from before has only the new most)
      && (() => { const db = { npc: { 777: { troops: { militia: 1 }, forts: {}, res: { food: 1, wood: 1, stone: 1, iron: 1, gold: 1000000 }, hitAt: Date.now() - 1000 } } };
        return srv.game.npc.state(db, { id: 777, type: 12, level: 5 }, Date.now()).res.gold === 25000; })(),
      'NPC cities use Evony\'s real garrisons and stores, with 5,000 gold a level (NPC 1 5,000 ... NPC 10 50,000)');

    // ---------- heroes ----------
    {
      const innNo = await c.call('castle.newBuilding', { castleId: castle.id, positionId: 7, buildingType: 21 });
      ok(innNo.ok < 0 && /Cottage level 2/.test(innNo.errorMsg), 'an Inn needs a level 2 Cottage (the wiki)');
      srv.store.db.castles[castle.id].buildings['0'].level = 2;
    }
    for (const [pos, type] of [[7, 21], [8, 27]]){
      const r = await c.call('castle.newBuilding', { castleId: castle.id, positionId: pos, buildingType: type });
      ok(r.ok === 1, `build ${type === 21 ? 'Inn' : 'Feasting Hall'}` + (r.ok === 1 ? '' : ': ' + r.errorMsg));
      await c.wait('server.BuildComplate', 5000, d => d.buildingBean.positionId === pos && d.buildingBean.status === 0);
    }
    const inn = await c.call('hero.getHerosListFromTavern', { castleId: castle.id });
    ok(inn.heros.length === 1 && inn.posCount === 4 && /^images\/icon\/player\/face[AB]\d+\.jpg$/.test(inn.heros[0].logoUrl) && !/ /.test(inn.heros[0].name),
      'a level 1 Inn offers 1 ordinary hero (one name, generic portrait); a level 1 Feasting Hall has 4 places (Fox, Dec 4 2026: 3 and one a level)');
    // 1.20.1 (Fox, Dec 21 2026: a level 64 hero in the Recruit Hero window showed "Gem 2"): an Inn offer carries no
    // persuading medals, which hiring never took; a captive of that level still needs them (persuadeNeed).
    { const H0 = srv.game.heroes, o64 = { ...H0.makeHero(5, null, new Set()), level: 64 }, ob = H0.offerBean(o64, 0), cap = H0.bean({ ...o64, id: 9, status: 4 });
      ok(ob.itemAmount === 0 && ob.itemId === '' && cap.itemAmount === 2 && cap.itemId === 'hero.loyalty.2',
        `an Inn hero of level 64 costs gold only (${ob.itemAmount} medals shown; a captive of that level needs ${cap.itemAmount} of ${cap.itemId})`); }
    const oldSave = { heroes: [{ id: 1, name: 'Brienne Thorne', face: 412, sex: true }, { id: 2, name: 'Sir Fox', face: 17 }], inn: { offers: [{ name: 'Otto Pell', face: 5 }] } };
    srv.game.heroes.migrate(oldSave);
    ok(oldSave.heroes[0].name === 'Brienne' && /faceB\d+\.jpg$/.test(oldSave.heroes[0].face) && oldSave.heroes[1].name === 'Sir Fox' && /faceA\d+\.jpg$/.test(oldSave.heroes[1].face) && !oldSave.inn,
      'heroes from older saves get a generic portrait and lose the invented surname');
    const hb = srv.game.heroes.bean({ ...srv.game.heroes.makeHero(5, null, new Set()), level: 37, id: 9, status: 0 });
    const noTech = { techEffect: () => 0 }, lvl10 = { level: 10, base: { atk: 50, int: 40 }, added: { atk: 0, int: 0 } };
    const lvl100 = { level: 100, base: { atk: 50, int: 40 }, added: { atk: 0, int: 0 } };
    const lead = (h, n, side) => srv.game.combat.mods(noTech, {}, h, { archer: n }, { side }).attack;
    const kpp = srv.game.rules.heroAttackPerPoint, fullBonus = 50 * kpp;   // (50 attack: 25% at 0.5% a point)
    ok(hb.leadership === 37 && srv.game.combat.leads(lvl10) === 1100 && srv.game.combat.leads(lvl100) === 110000 && lead(lvl10, 1100) === fullBonus && lead(lvl100, 110000) === fullBonus && kpp === 0.5,
      'leadership = level; a hero leads (leadership x 10 + level) x leadership troops: 1,100 at level 10, 110,000 at level 100 (the guide); his attack gives 0.5% a point');
    ok(Math.abs(lead(lvl10, 2200) - fullBonus * 0.6) < 1e-9 && lead(lvl10, 2200, "defence") === fullBonus * 0.625 && Math.abs(srv.game.combat.mods(noTech, {}, lvl10, { archer: 2200 }, { side: 'defence' }).defence - 40 * srv.game.rules.heroDefencePerIntelligence * 0.625) < 1e-9,
      'troops beyond that get a fifth of his bonus in attack (Fox\'s CC2 tests: 100,000 archers under a level 45 hero killed 6.95 times what 10,000 did) and a quarter of it in defence (2,200 under a level 10 hero: 60% / 62.5% of it)');
    {
      // Fox, live: behind level 10 Walls with Archery 10, archers reach 2,340 and archer's towers 2,535 (4.5% a Walls level).
      const C = srv.game.combat, arch10 = { techEffect: (p, id) => id === 14 ? 50 : 0 };
      const st = C.stacks({ troops: { archer: 10 }, forts: { arrowTower: 10 }, mods: C.mods(arch10, {}, null, { archer: 10 }, { side: 'defence', walls: 10 }) }, 'D', 0);
      const open = C.stacks({ troops: { archer: 10 }, mods: C.mods(arch10, {}, null, { archer: 10 }) }, 'A', 0);
      const npc10 = srv.game.npc.mods({ type: 12, level: 10 }, srv.game.data.techs, null);
      ok(Math.round(st.find(x => x.field === 'archer').range) === 2340 && Math.round(st.find(x => x.tower).range) === 2535 && Math.round(open[0].range) === 1800 && npc10.range === 95,
        'Walls give defenders 4.5% range a level: archers 2,340 and towers 2,535 behind level 10 Walls with Archery 10 (1,800 in the open); NPC 10 gets the same');
    }
    {
      // m3.74: ranged units shoot enemy ranged units in range first (the Age I combat guide), which makes the
      // guide's ballista farming of NPC 1-5 lossless.
      const C = srv.game.combat, N = srv.game.npc, techs = srv.game.data.techs;
      const melee = { ranged: false, x: 500, count: 100, atk: 10, speed: 400 }, arch = { ranged: true, x: 1500, count: 5, atk: 10, speed: 250 };
      ok(C.pick({ ranged: true, x: 0, range: 2100 }, [melee, arch]) === arch && C.pick({ ranged: true, x: 0, range: 1000 }, [melee, arch]) === melee
        && C.pick({ ranged: false, x: 1400, range: 200 }, [melee, arch]) === arch,
        'a ballista with an archer stack in range shoots it before closer melee; with none in range it shoots the closest');
      // The community farming guide (Fox, Nov 24 2026): "the safe numbers for heroes with no attack" are 20/50/170/250/550
      // ballistae for NPC 1-5, with one of its 0-loss Archery/Horseback Riding pairs; Fox: 450 with maxed research.
      const t10 = { techEffect: (p, id) => techs[id]?.levels[9]?.effect || 0 };
      const research = (A = 10, H = 10, other = 10) => ({ techEffect: (p, id) => { const v = id === 14 ? A : id === 13 ? H : other; return v ? techs[id]?.levels[v - 1]?.effect || 0 : 0; } });
      const heroOf = atk => ({ level: 1, base: { atk, int: 0 }, added: { atk: 0, int: 0 } });
      const farmFight = (L, troops, { A = 10, H = 10, hero = null, hold = true, shield = true } = {}) => {
        const tile = { type: 12, level: L }, g = N.full(tile), saved = C.rules.battle.transportersHoldBack, savedS = C.rules.battle.transportersShielded;
        C.rules.battle.transportersHoldBack = hold; C.rules.battle.transportersShielded = shield;
        try { return C.fight({ troops, mods: C.mods(research(A, H), {}, hero, troops) }, { troops: g.troops, forts: g.forts, mods: N.mods(tile, techs, null) }); }
        finally { C.rules.battle.transportersHoldBack = saved; C.rules.battle.transportersShielded = savedS; }
      };
      const clean = r => r.attackerWon && r.att.every(u => u.lose === 0);
      const farm = [[1, 20], [2, 50], [3, 170], [4, 250], [5, 550]].map(([L, n]) => clean(farmFight(L, { ballista: n })));
      ok(farm.every(Boolean) && clean(farmFight(5, { ballista: 450 }, { hero: heroOf(25) })) && clean(farmFight(5, { ballista: 450 })),
        `the guide's 20/50/170/250/550 ballistae beat NPC 1-5 without loss with research 10 and a hero of no attack, and 450 at an NPC 5 with research 10 (Fox): ${farm}`);
      // The guide's table at an NPC 5 (550 ballistae, a hero of no attack): 0 losses, small losses (from units, out of the
      // towers' range) or massive losses (in the towers' range), by Archery and Horseback Riding.
      const table = { '8/3': 'M', '8/4': 'S', '8/5': '0', '8/6': '0', '8/7': 'S', '8/8': 'M', '8/9': 'M', '9/1': 'S', '9/2': 'S', '9/3': '0', '9/5': 'S', '9/6': 'S',
        '9/7': 'S', '9/8': '0', '9/9': '0', '10/0': '0', '10/5': '0', '10/6': '0', '10/7': '0', '10/8': '0', '10/9': '0', '10/10': '0' };
      const miss = Object.entries(table).filter(([k, want]) => {
        const [A, H] = k.split('/').map(Number), r = farmFight(5, { ballista: 550 }, { A, H }), lost = r.att[0].lose;
        return (!r.attackerWon || lost > 110 ? 'M' : lost > 0 ? 'S' : '0') !== want;
      }).map(([k]) => k);
      ok(miss.length <= 2, `the guide's Archery/Horseback Riding table at an NPC 5 comes out as it has it in ${22 - miss.length} of 22 rows (off: ${miss.join(', ') || 'none'})`);
      // The valley guide (Fox, Nov 27 2026): 50 / 100 / 200 archers take valleys 1-3, and 400 / 800 / 1,600 / 3,200 / 10,000 /
      // 20,000 / 20,000 archers with 1 Cavalry valleys 4-10, without losing archers: every level, against every mix of
      // troops a valley rolls (8 valleys, 5 days each), with Archery 5 and 10 and a hero of 80 attack. Archers shoot the
      // valley's archers before its cavalry (rangedOverCounter); the other way round they lost some from level 6 on.
      {
        const GUIDE = [null, { archer: 50 }, { archer: 100 }, { archer: 200 }, { archer: 400, lightCavalry: 1 }, { archer: 800, lightCavalry: 1 }, { archer: 1600, lightCavalry: 1 },
          { archer: 3200, lightCavalry: 1 }, { archer: 10000, lightCavalry: 1 }, { archer: 20000, lightCavalry: 1 }, { archer: 20000, lightCavalry: 1 }];
        // (Nov 28 2026 refit, a hero's attack at 0.5% a point: research 10 with a hero of 80 attack, or Archery 7 with
        // one of 300, gear included; at Archery 5 with the 80, an all-archer valley of level 5-6 gets a volley off.)
        const valleyFight = (L, id, day, A, atk = 80) => { const troops = GUIDE[L]; return C.fight({ troops, mods: C.mods(research(A, 10, A), {}, heroOf(atk), troops) }, { troops: N.valley(L, id, day), forts: {}, mods: {} }); };
        const dirty = [], was = C.rules.battle.rangedOverCounter;
        for (const [A, atk] of [[10, 80], [7, 300]]) for (let L = 1; L <= 10; L++) for (let id = 1; id <= 8; id++) for (let day = 0; day < 15; day += 3){
          const r = valleyFight(L, id * 7919, day, A, atk), lost = GUIDE[L].archer - (r.attLeft.archer || 0);
          if (!r.attackerWon || lost) dirty.push(`Archery ${A} level ${L}: ${lost} lost`);
        }
        C.rules.battle.rangedOverCounter = false;
        let before = 0; for (let L = 6; L <= 10; L++) for (let id = 1; id <= 8; id++) for (let day = 0; day < 15; day += 3) if (GUIDE[L].archer - (valleyFight(L, id * 7919, day, 10).attLeft.archer || 0)) before++;
        C.rules.battle.rangedOverCounter = was;
        ok(!dirty.length && before > 0, `the valley guide's archers (with 1 Cavalry from level 4) take valleys 1-10 without losing an archer, against every mix of troops, with research 10 and a hero of 80 attack, or Archery 7 and one of 300 (shooting the cavalry first they lost some in ${before} of 200 fights)${dirty.length ? ': ' + dirty.slice(0, 5).join('; ') : ''}`);
      }
      // Fox (Nov 24 2026): with ballistae and transporters an NPC 1-5 costs nothing; the transporters had walked up to
      // the walls and lost 230 to the towers while the ballistae lost none. They stay back now while anything else fights.
      const hauls = [[1, 20], [2, 50], [3, 170], [4, 250], [5, 550]].map(([L, n]) => farmFight(L, { ballista: n, carriage: 1000 }));
      const old5 = farmFight(5, { ballista: 550, carriage: 1000 }, { hold: false, shield: false }), alone = C.fight({ troops: { carriage: 1000 } }, { troops: { militia: 100 } });
      // (Fox, Dec 25 2026: "Transporters should only ever die if all other troops have died": walking in, the towers still
      // pass them by while the ballistae stand; and his NPC 10 food wave's 2,000 no longer lose 169 to the trebuchets.)
      const walk5 = farmFight(5, { ballista: 550, carriage: 1000 }, { hold: false });
      const foodWave = srv.game.calcBattle({   // (his wave, in the war calculator)
        attacker: { troops: { scouter: 4000, archer: 94000, carriage: 2000 }, iw: 10, medicine: 10, compass: 10, hbr: 10, archery: 10, mt: 10, heroAtt: 817, heroInt: 10, heroLdr: 200, heroLevel: 0, stars: 15, horn: true, corselet: true },
        defender: { troops: { militia: 400000 }, iw: 10, medicine: 10, compass: 10, hbr: 10, archery: 10, mt: 10, engineering: 10, forts: { trap: 11000, abatis: 5500, arrowTower: 3666, rollingLogs: 2200, rockfall: 1375 }, walls: 10, fortEndurance: 1.25, heroAtt: 44, heroInt: 44, heroLdr: 9999, heroLevel: 0 } });
      ok(hauls.every(clean) && old5.att.find(u => u.field === 'carriage').lose > 0 && walk5.att.find(u => u.field === 'carriage').lose === 0 && alone.round > 1 && alone.att[0].lose > 0
        && foodWave.result === 1 && !foodWave.attackLostTroop.carriage && foodWave.attackLostTroop.archer > 0,
        'ballistae with 1,000 transporters beat NPC 1-5 without losing a transporter (they walked into the towers before, and nothing aims at them while other troops stand); an NPC 10 food wave loses none; transporters on their own still march in'
        + ` (without holding back NPC 5 kills ${old5.att.find(u => u.field === 'carriage').lose})`);
      ok(N.mods({ type: 12, level: 5 }, techs, null).life === 0 && N.mods({ type: 12, level: 6 }, techs, null).life > 0 && N.mods({ type: 12, level: 5, historic: { level: 12 } }, techs, null).life > 0,
        'NPC 1-5 fight without Medicine; NPC 6-10 and Historic Cities with it');
      // Fox's wave on a level 12 Historic City's remnants (Oct 26 2026): 1,000 of each troop and 90,000 catapults
      // against 108,444 ballistae, 6,666 towers and a few troops. dxcalc: the wave dies, every troop but the
      // ballistae dies, the traps and abatis are spent, no tower falls (dxcalc also kills 52 ballistae; we kill none).
      const hcTile = { type: 12, level: 10, historic: { level: 12 } };
      const wave = { peasants: 1000, militia: 1000, scouter: 1000, pikemen: 1000, swordsmen: 1000, archer: 1000, lightCavalry: 1000, heavyCavalry: 1000, ballista: 1000, batteringRam: 1000, catapult: 90000 };
      const piper = { level: 25, leadership: 25, base: { atk: 268, int: 160 }, added: { atk: 0, int: 0 } };
      const hc = C.fight({ troops: wave, mods: C.mods(t10, {}, piper, wave, { life: 50 }) },
        { troops: { militia: 1402, swordsmen: 203, archer: 53, lightCavalry: 135, ballista: 108444 }, forts: { arrowTower: 6666, trap: 2, abatis: 1 },
          mods: N.mods(hcTile, techs, { attack: 635, intelligence: 335 }) });
      const lost = f => hc.def.find(u => u.field === f)?.lose;
      ok(!hc.attackerWon && hc.att.every(u => u.lose === u.count) && ['militia', 'swordsmen', 'archer', 'lightCavalry'].every(f => lost(f) === hc.def.find(u => u.field === f).count)
        && lost('arrowTower') === 0 && lost('trap') === 2 && lost('abatis') === 1 && lost('ballista') < 1000,
        `Fox's HC 12 wave: the wave dies, the HC loses every troop but its ballistae, its traps and abatis, and no tower, as in dxcalc (${hc.round} rounds)`);
      // 1.18.4: a player's 120,000 ballistae (research 10, a hero of 500 attack, 15 stars) on a fresh level 12 Historic
      // City (Dec 17 2026). Retail (2012 report): 12,798 lost. dxcalc: 10,040 in 33 rounds, and with its trebuchets,
      // towers or archers taken out 7,780, 7,691 and 4,609, so they kill 2,260, 2,349 and 5,431 (22% under retail
      // all through). Before: 21,861, the trebuchets' x3 on siege engines 9,200 and the towers 5,528.
      {
        const bal = { ballista: 120000 }, am = { attack: 300, defence: 50, life: 300, range: 50, wall: 0, fortLife: 0, speedFoot: 100, speedHorse: 50 };
        const city = { militia: 1120000, pikemen: 162666, archer: 42807, lightCavalry: 108444, batteringRam: 14640 };
        const walls = { trap: 22000, abatis: 11000, arrowTower: 6666, rollingLogs: 6000, rockfall: 5000 };
        const dm = N.mods(hcTile, techs, { attack: 635, intelligence: 335 });
        const lostTo = (troops, forts) => { const r = C.fight({ troops: bal, mods: am }, { troops, forts, mods: dm }); return [r.att[0].lose, r.round, r.attackerWon]; };
        const [all, rounds, won] = lostTo(city, walls), share = {
          trebuchets: all - lostTo(city, { ...walls, rockfall: 0 })[0], towers: all - lostTo(city, { ...walls, arrowTower: 0 })[0], archers: all - lostTo({ ...city, archer: 0 }, walls)[0] };
        const retail = 12798 / 10040, dx = { trebuchets: 2260, towers: 2349, archers: 5431 };
        const off = Object.entries(share).filter(([k, v]) => v < dx[k] || v > dx[k] * retail * 1.15).map(([k, v]) => `${k} ${v}`);
        ok(won && rounds === 33 && all >= 10040 && all <= 12798 * 1.1 && !off.length,
          `120,000 ballistae on a level 12 Historic City win in dxcalc's 33 rounds losing ${all} (retail 12,798, dxcalc 10,040): its trebuchets kill ${share.trebuchets}, its towers ${share.towers} and its archers ${share.archers} (dxcalc 2,260, 2,349 and 5,431; retail-sized 2,880, 2,990 and 6,920)${off.length ? ' (off: ' + off.join(', ') + ')' : ''}`);
        // 1.18.5: the player's own runs in the Battle Calculator (Musashi, 1,054 intelligence, leadership 224, War Horn
        // and Corselet): 9,319 lost at 500 hero attack but 14,368 at 1,010 and 44,662 at 600. The ballistae, done with
        // the cavalry sooner, had stepped up to where the city's archers (2,340 range behind its walls) could shoot them
        // and they (2,100) couldn't shoot back, and kept shooting the warriors marching in while the archers fired
        // every round. Now they step up to the archers shooting them (rules.battle.rangedCloseIn).
        const calc = atk => srv.game.calcBattle({ attacker: { troops: bal, mt: 10, iw: 10, compass: 10, hbr: 10, archery: 10, medicine: 10, heroAtt: atk, heroInt: 1054, heroLdr: 224, heroLevel: 150, stars: 15, horn: true, corselet: true },
          defender: { troops: city, forts: walls, walls: 10, mt: 10, iw: 10, compass: 10, hbr: 10, archery: 10, medicine: 10, engineering: 10, heroAtt: 635, heroInt: 335, heroLdr: 9999, stars: 0, vs: 'npc' } }).attackLostTroop.ballista;
        const byAtk = [500, 600, 700, 800, 900, 1010, 1200, 1500].map(a => [a, calc(a)]), was = C.rules.battle.rangedCloseIn;
        C.rules.battle.rangedCloseIn = false; const old = [600, 1010].map(calc); C.rules.battle.rangedCloseIn = was;
        ok(byAtk.every(([, n]) => n <= byAtk[0][1]) && old[0] > byAtk[0][1] * 3 && old[1] > byAtk[0][1] * 1.4,
          `more hero attack never costs more ballistae on the level 12 Historic City (the player's hero: ${byAtk.map(([a, n]) => `${a} attack ${n}`).join(', ')}; standing out of the city archers' reach, 600 and 1,010 attack lost ${old.join(' and ')})`);
      }
      // m3.102: Fox's 156,000 pikemen (hero 100/25, leadership 30, 9 stars) on a level 18 Historic City (Oct 30
      // 2026). dxcalc, with 796,264 archers or 79,264: 3 rounds, the pikemen all die but kill 12,779 cataphracts
      // as they meet them, 1,568 traps, 6 rolling logs and 6 trebuchets used. m3.101 let the faster cataphracts
      // strike first and the pikemen killed none (4 rounds, 3,133 traps, every log and trebuchet).
      const lucan = { level: 38, leadership: 30, base: { atk: 100, int: 25 }, added: { atk: 0, int: 0 } }, pikes = { pikemen: 156000 };
      const hc18 = archer => C.fight({ troops: pikes, mods: C.mods(t10, {}, lucan, pikes, { life: 100 }) },
        { troops: { militia: 14000000, pikemen: 2033330, archer, heavyCavalry: 1355555, catapult: 183000 }, forts: { trap: 9793, abatis: 56, arrowTower: 6666, rollingLogs: 30, rockfall: 25 },
          mods: N.mods({ type: 12, level: 10, historic: { level: 18 } }, techs, { attack: 1335, intelligence: 1035 }) });
      const p18 = [796264, 79264].map(hc18), cata = r => r.def.find(u => u.field === 'heavyCavalry').lose, used = (r, f) => r.def.find(u => u.field === f)?.lose;
      // (m3.119: the hero's attack now counts for all 156,000, as live gives it beyond his leadership, so they kill
      // more than dxcalc's 12,779, which gives the bonus to the 10,140 he leads.)
      ok(p18.every(r => !r.attackerWon && r.round === 3 && r.att[0].lose === 156000 && cata(r) > 12779 && cata(r) < 12779 * 1.8
        && used(r, 'trap') === 1568 && used(r, 'rollingLogs') === 6 && used(r, 'rockfall') === 6),
        `Fox's 156,000 pikemen on a level 18 Historic City, whatever its archers: 3 rounds, all die but kill ${p18.map(cata).join(' and ')} cataphracts (dxcalc 12,779 with the hero's bonus on 10,140 of them), 1,568 traps, 6 logs and 6 trebuchets, as in dxcalc`);
      // Fox's CC2 tests (Nov 26 2026): 10,000 of one kind under a level 44 hero (64 attack, 18 intelligence),
      // research 10, on a lord's city with 2,145,000,000 of every troop, Walls 10, a few defenses, its mayor
      // defending (964.7 attack with gear and buff, 88 intelligence). Live: the attackers meet the city's Cavalry
      // (its Scouts stay in), in these rounds; traps go off on every kind but the siege troops and Transporters.
      {
        const city = {}; for (const t of Object.values(srv.game.data.troops)) city[t.field] = 2145000000;
        city.carriage = 1835000000;
        const am = { attack: 114, defence: 50 + 18 * 1.21, life: 50, range: 50, fortLife: 100, speedFoot: 100, speedHorse: 50 };
        const dm = { attack: 50 + 964.7 * 0.25, defence: 50 + 88 * 1.21 * 0.25, life: 50, range: 95, fortLife: 100, speedFoot: 100, speedHorse: 50 };
        const live = { peasants: 3, militia: 3, scouter: 1, pikemen: 3, swordsmen: 3, archer: 4, carriage: 3, lightCavalry: 2, heavyCavalry: 2, ballista: 4, batteringRam: 4, catapult: 4 };
        const siege = ['carriage', 'ballista', 'batteringRam', 'catapult'], off = [];
        for (const [f, rounds] of Object.entries(live)){
          const r = C.fight({ troops: { [f]: 10000 }, mods: am }, { troops: city, forts: { trap: 8, abatis: 5, arrowTower: 1, rollingLogs: 8, rockfall: 4 }, mods: dm });
          const lost = r.def.filter(u => u.lose && !u.fort).map(u => u.field), traps = r.fortsUsed.trap || 0;
          const right = r.round === rounds && !lost.includes('scouter') && (f === 'carriage' || lost.join() === 'lightCavalry')
            && (siege.includes(f) || f === 'scouter' ? traps === 0 : traps > 0);
          if (!right) off.push(`${f}: ${r.round} rounds, lost ${lost.join('/') || 'nothing'}, ${traps} traps`);
        }
        ok(!off.length, `Fox's CC2 tests, one kind at a time on a city with 2.145 billion of every troop: the live number of rounds for all 12 kinds, its Cavalry hit and never its Scouts, no traps on siege troops or Transporters${off.length ? ' (off: ' + off.join('; ') + ')' : ''}`);
      }
      // Nov 28 2026 refit (Fox: "Our battles are killing way too many troops compared to retail"): his CC2 tests'
      // kills, each hero as the recording has him (power with its +25% buff, plus gear attack; 0.5% a point), the
      // city's 15-star set giving its troops +250% life, and Report A (the same city, 1,948,400 catapults and more
      // under Walter Raleigh): its 6 rounds, as live (9 without the defenders' carried-over damage).
      {
        const city = {}; for (const t of Object.values(srv.game.data.troops)) city[t.field] = 2145000000;
        city.carriage = 1835000000;
        const kpp = srv.game.rules.heroAttackPerPoint, L = srv.game.rules.leadership;
        const hero = { Leonard0: [64, 0, 18, 44, 44], Leonard: [64, 164.7, 18, 44, 44], AYOMIM: [356 * 1.25, 569.7, 108, 120, 120], Walter: [210 * 1.25, 569.7, 86, 249, 150] };
        const am = (name, n) => { const [p, g, int, ldr, lvl] = hero[name], cap = (ldr * L.perPoint + lvl) * ldr, led = n <= cap ? 1 : (cap + (n - cap) * L.attackShare) / n;
          return { attack: 50 + (p + g) * kpp * led, defence: 50 + int * 1.21, life: 50, range: 50, fortLife: 100, speedFoot: 100, speedHorse: 50 }; };
        const dm = { attack: 50 + 969.7 * kpp * 0.25, defence: 50 + 88 * 1.21 * 0.25, life: 50 + 250, range: 95, fortLife: 100, speedFoot: 100, speedHorse: 50 };
        const forts = { trap: 8, abatis: 5, arrowTower: 1, rollingLogs: 8, rockfall: 4 };
        const cav = (name, troops) => C.fight({ troops, mods: am(name, Object.values(troops).reduce((x, y) => x + y, 0)) }, { troops: city, forts, mods: dm }).def.find(u => u.field === 'lightCavalry').lose;
        const cases = [['A1 Warriors', 'Leonard0', { militia: 10000 }, 276], ['B04 Pikemen', 'Leonard0', { pikemen: 10000 }, 1494], ['B06 Archers', 'Leonard', { archer: 10000 }, 1687],
          ['B08 Cavalry', 'Leonard', { lightCavalry: 10000 }, 2009], ['B12 Catapults', 'Leonard', { catapult: 10000 }, 8442], ['C1b 100,000 Archers', 'Leonard', { archer: 100000 }, 11726],
          ['D1 Archers', 'AYOMIM', { archer: 10000 }, 4197], ['D2 Archers', 'Walter', { archer: 10000 }, 3616]];
        const got = cases.map(([k, h, t, live]) => [k, cav(h, t), live]), wide = got.filter(([, ours, live]) => ours < live * 0.8 || ours > live * 1.4);
        const ra = { peasants: 100, militia: 100, scouter: 100, pikemen: 100, swordsmen: 100, archer: 20000, heavyCavalry: 100, ballista: 30000, batteringRam: 1000, catapult: 1948400 };
        const raCity = { ...city, lightCavalry: 0, carriage: 1735000000 }, raForts = { trap: 6, abatis: 4, arrowTower: 1, rollingLogs: 7, rockfall: 5 };
        const fightA = () => C.fight({ troops: ra, mods: am('Walter', 2049300) }, { troops: raCity, forts: raForts, mods: dm });
        const rA = fightA(), was = C.rules.battle.overflow; C.rules.battle.overflow = false; const rA0 = fightA(); C.rules.battle.overflow = was;
        const raLost = f => rA.def.find(u => u.field === f)?.lose || 0;
        ok(!wide.length && rA.round === 6 && rA0.round > 6 && raLost('archer') < 2581256 * 1.2 && raLost('heavyCavalry') < 1747231 * 1.2,
          `Fox's CC2 tests come out near live's kills (ours/live: ${got.map(([k, o, l]) => `${k} ${o}/${l}`).join(', ')}), and Report A ends in live's 6 rounds (${rA0.round} without carried-over damage), killing ${raLost('archer')} archers and ${raLost('heavyCavalry')} cataphracts (live 2,581,256 and 1,747,231; before the refit 10.8 and 9.7 million)`);
      }
      // 1.17.0: Fox's battles on a level 14 Historic City (Luxembourg, CC2, Dec 16 2026): 150,000 of one or two kinds
      // under five heroes (research 10, gear +569.7 attack, the recording's power, intelligence and leadership), each
      // against the garrison and defenses its own report shows (they regrow between waves; CC2 is a merged server, so its
      // 271,111 rams are more than an original server's). With the King's or Queen's
      // 5-star set (+50% life to the city's troops) and melee hitting the closest enemy, then the one with the most
      // combined attack, these 8
      // end in live's rounds with 0.85-1.15 times live's hero experience, and the melee waves kill the city's warriors
      // as well as its swordsmen. (Two more, archers on the city once its swordsmen were gone, lasted 2 rounds longer
      // live than here and never touched its archers; not matched yet.)
      {
        const world = require('../src/game/world'), rules = srv.game.rules, L = rules.leadership, kpp = rules.heroAttackPerPoint;
        const F = { 3: 'militia', 5: 'pikemen', 6: 'swordsmen', 7: 'archer', 10: 'heavyCavalry', 12: 'batteringRam', 14: 'trap', 15: 'abatis', 16: 'arrowTower', 17: 'rollingLogs', 18: 'rockfall' };
        const HERO = { Queen: [184, 85, 100, 100], Longhurst: [317, 110, 120, 120], Merida: [339, 51, 120, 120], AYOMIM: [356, 108, 120, 120], Walter: [210, 86, 249, 150] };
        // [report, hero, wave, { typeId: [count, lost] } as the report has them, live rounds, live hero experience]
        const B = [
          ['9', 'Merida', { pikemen: 150000 }, { 17: [5209, 1563], 16: [6666, 0], 18: [4648, 1395], 3: [2800000, 0], 6: [406666, 0], 7: [171228, 0], 10: [97142, 74373], 12: [271111, 0], 14: [18269, 3655], 15: [11000, 0] }, 4, 3334388],
          ['10', 'Walter', { pikemen: 150000 }, { 17: [4850, 1940], 16: [6666, 0], 18: [4481, 1796], 3: [2800000, 0], 6: [406666, 38220], 7: [171228, 0], 10: [22844, 22844], 12: [271111, 0], 14: [16630, 3827], 15: [11000, 0] }, 5, 1355019],
          ['11', 'Walter', { pikemen: 150000 }, { 17: [5485, 2196], 16: [6666, 0], 18: [5000, 2000], 3: [2800000, 0], 6: [406666, 25104], 7: [171228, 0], 10: [48899, 48899], 12: [271111, 0], 14: [18875, 4344], 15: [11000, 0] }, 5, 2418962],
          ['14', 'Queen', { archer: 150000 }, { 17: [4017, 2412], 16: [6666, 0], 18: [4272, 2568], 3: [2800000, 0], 6: [323908, 0], 7: [171228, 130986], 10: [378, 378], 12: [271111, 0], 14: [12783, 4221], 15: [11000, 0] }, 7, 1023385],
          ['15', 'Longhurst', { swordsmen: 50000, archer: 100000 }, { 17: [3463, 2082], 16: [6666, 0], 18: [3964, 2382], 3: [2800000, 0], 6: [324021, 106841], 7: [40289, 0], 10: [75, 75], 12: [271111, 0], 14: [10889, 3706], 15: [11000, 0] }, 7, 832456],
          ['17', 'Walter', { pikemen: 150000 }, { 17: [3286, 1645], 16: [6666, 0], 18: [3930, 1965], 3: [2800000, 35495], 6: [237707, 63429], 7: [48931, 0], 10: [13684, 13684], 12: [271111, 0], 14: [10331, 2688], 15: [11000, 0] }, 6, 1166143],
          ['18', 'Merida', { swordsmen: 150000 }, { 17: [2917, 2044], 16: [6666, 0], 18: [3702, 2597], 3: [2769191, 47936], 6: [174958, 88011], 7: [49217, 0], 10: [453, 453], 12: [271111, 0], 14: [9157, 3667], 15: [11000, 0] }, 8, 795991],
          ['19', 'AYOMIM', { pikemen: 1000, swordsmen: 100000 }, { 17: [2446, 1470], 16: [6666, 0], 18: [3390, 2034], 3: [2721255, 44216], 6: [86947, 66224], 7: [49217, 0], 12: [271111, 0], 14: [7506, 3756], 15: [11000, 0] }, 7, 599552],
        ];
        // (CC2 is a merged server: its rulers wear the 5-star set that original servers' don't; rules.historicGarrison)
        const starsWas = rules.historicGarrison.hero.stars, lifeOriginal = N.mods({ id: 1, type: world.T.NPC, level: 10, historic: { level: 14 } }, techs, N.ruler({ id: 1, type: world.T.NPC, level: 10, historic: { level: 14 } })).life;
        const presetOriginal = require('../src/game/battlecalc').presets(srv.game).find(p => /^HC14\b.*\bram$/.test(p.name));
        rules.historicGarrison.hero.stars = 5;
        const tile = { id: 343233, type: world.T.NPC, level: 10, historic: { level: 14 } }, ruler = N.ruler(tile), off = [], ratios = [];
        let split = 0;
        for (const [id, h, att, rows, liveR, liveExp] of B){
          const troops = {}, forts = {};
          for (const [t, [n]] of Object.entries(rows)) (+t >= 14 ? forts : troops)[F[t]] = n;
          const [pw, int, ldr, lvl] = HERO[h], n = Object.values(att).reduce((a, b) => a + b, 0), cap = (ldr * L.perPoint + lvl) * ldr;
          const led = n <= cap ? 1 : (cap + (n - cap) * L.attackShare) / n, ledD = n <= cap ? 1 : (cap + (n - cap) * L.defenceShare) / n;
          const am = { attack: 50 + (pw + 569.7) * kpp * led, defence: 50 + int * rules.heroDefencePerIntelligence * ledD, life: 50 + 250, range: 50, fortLife: 0, speedFoot: 100, speedHorse: 50 };
          const r = C.fight({ troops: att, mods: am }, { troops, forts, mods: N.mods(tile, techs, ruler, troops) }), ratio = r.expAttacker / liveExp;
          ratios.push(`${id} ${ratio.toFixed(2)}`);
          if (r.round !== liveR || ratio < 0.85 || ratio > 1.15) off.push(`report ${id}: ${r.round} rounds (live ${liveR}), ${ratio.toFixed(2)} times live's experience`);
          const lost = f => r.def.find(u => u.field === f)?.lose || 0;
          if (rows[3][1] && lost('militia') > 0 && lost('swordsmen') > 0) split++;
        }
        const presetRam = require('../src/game/battlecalc').presets(srv.game).find(p => /^HC14\b.*\bram$/.test(p.name)), lifeMerged = N.mods(tile, techs, ruler).life;
        rules.historicGarrison.hero.stars = starsWas;
        ok(!off.length && split === 3 && lifeMerged === 100 && presetRam?.def.stars === 5 && starsWas === 0 && lifeOriginal === 50 && presetOriginal?.def.troops.batteringRam === 36600 && !presetOriginal?.def.stars,
          `Fox's 8 battles on a level 14 Historic City end in live's rounds with live's kills (ours/live experience: ${ratios.join(', ')}), the 3 melee waves that met its warriors kill them as well as its swordsmen, a merged server's ruler's 5-star set (+50% life) is what fits them, while an original server's city (ours) has none, and the calculator's level 14 preset has the original servers' 36,600 rams and no stars${off.length ? ' (off: ' + off.join('; ') + ')' : ''}`);
      }
      // m3.112: Fox's 101 live valley battles (NA62, Nov 2026, from the battle capture): 200 archers, heroes of
      // known attack, Military Tradition 5 (+25%), Archery 6 (+30% range). Archers at 0.63 (Age I's 0.5 was ~25%
      // short): 78 come out in the live number of rounds (59 at 0.5), every one within a round, no archer lost.
      {
        const lv = JSON.parse(fs.readFileSync(path.join(__dirname, 'live-valley-battles.json'), 'utf8'));
        let exact = 0, near = 0, lostArchers = 0;
        for (const [hero, troops, rounds] of lv.battles){
          const r = C.fight({ troops: { archer: 200 }, mods: { attack: 25 + lv.heroAttack[hero] * srv.game.rules.heroAttackPerPoint, range: 30 } }, { troops, mods: {} });
          if (r.round === rounds) exact++;
          if (Math.abs(r.round - rounds) <= 1 && r.attackerWon) near++;
          lostArchers += r.att[0].lose;
        }
        ok(exact >= 75 && near === lv.battles.length && lostArchers === 0,
          `Fox's ${lv.battles.length} live valley battles (200 archers): ${exact} in the live number of rounds, ${near} within a round, ${lostArchers} archers lost (live: none)`);
      }
      {
        // m3.119: 400 of the 5,442 valley battles in Fox's recordings (100-200 archers, each hero's attack and each
        // lord's research known, the garrison exactly): rangedScale 0.70 and the hero's whole attack on every troop.
        const rv = JSON.parse(fs.readFileSync(path.join(__dirname, 'live-recorded-valleys.json'), 'utf8')).battles;
        const eff = (id, L) => L ? srv.game.data.techs[id].levels[L - 1].effect : 0;
        let exact = 0, near = 0, won = 0, lostOurs = 0, lostLive = 0;
        for (const [n, def, rounds, atk, mt, ar, md, lost] of rv){
          const r = C.fight({ troops: { archer: n }, mods: { attack: eff(9, mt) + atk * srv.game.rules.heroAttackPerPoint, range: eff(14, ar), life: eff(16, md) } }, { troops: def, mods: {} });
          exact += r.round === rounds ? 1 : 0; near += Math.abs(r.round - rounds) <= 1 ? 1 : 0; won += r.attackerWon ? 1 : 0;
          lostOurs += r.att.find(u => u.field === 'archer')?.lose || 0; lostLive += lost;
        }
        ok(exact >= rv.length * 0.8 && near >= rv.length * 0.99 && won === rv.length && lostOurs <= lostLive + 50,
          `${rv.length} valley battles from Fox's recordings: ${exact} in the live number of rounds, ${near} within a round, all ${won} won as live; archers lost ${lostOurs} (live ${lostLive})`);
      }
    }
    const offer = inn.heros[0];
    const liveCastle = srv.store.db.castles[castle.id];
    const goldBefore = liveCastle.res.gold;
    const hire = await c.call('hero.hireHero', { castleId: castle.id, heroName: offer.name });
    ok(hire.ok === 1, 'hiring the hero succeeds');
    const added = (await c.wait('server.HeroUpdate')).data;
    const goldAfter = liveCastle.res.gold;
    ok(added.updateType === 0 && added.hero.name === offer.name, 'the hero joins the Feasting Hall');
    ok(Math.abs(goldBefore - goldAfter - offer.level * 1000) < 50, `hiring cost level x 1,000 gold (${offer.level * 1000})`);
    const full = await c.call('hero.refreshHerosListFromTavern', { castleId: castle.id });
    // (one seat a level here, as before 1.8.5, so the hero just hired fills it)
    const seatsWas = srv.game.rules.feastingHallSeats; srv.game.rules.feastingHallSeats = [0, 1];
    const hire2 = await c.call('hero.hireHero', { castleId: castle.id, heroName: full.heros[0].name });
    srv.game.rules.feastingHallSeats = seatsWas;
    ok(hire2.ok < 0 && /Feasting Hall is full/.test(hire2.errorMsg), 'a full Feasting Hall blocks hiring');
    {
      // Refreshing the Inn without a Hero Hunting costs rules.innRefreshGold (Fox, Nov 28 2026: 1,000 gold); with one,
      // it uses the item and no gold; /welcome tells the Inn's dialog the price.
      const HH = 'consume.refreshtavern.1', pl = srv.store.db.players[liveCastle.playerId], G = srv.game;
      pl.items[HH] = 0;
      const g0 = G.goldPool(pl), paid = await c.call('hero.refreshHerosListFromTavern', { castleId: castle.id }), g1 = G.goldPool(pl);
      pl.items[HH] = 1;
      const used = await c.call('hero.refreshHerosListFromTavern', { castleId: castle.id }), g2 = G.goldPool(pl);
      const win = {}; new Function('window', (await get('/welcome.js')).body.toString())(win);
      // (1.35.4, Fox, Dec 29 2026: the shop's Hero Hunting costs the same 1,000 gold)
      const cat = await c.call('shop.getCatalog', {}), hhShop = (cat.tabs || []).flatMap(t => t.items || []).find(x => x.id === HH)?.price;
      ok(paid.ok === 1 && hhShop === 1000 && Math.abs(g0 - g1 - 1000) < 50 && used.ok === 1 && !pl.items[HH] && Math.abs(g1 - g2) < 50 && win.AOW_INN_GOLD === 1000,
        `refreshing the Inn without a Hero Hunting costs 1,000 gold (${Math.round(g0 - g1)}), as one does in the shop (${hhShop}); with one it uses the item; the dialog is told the price (${win.AOW_INN_GOLD})`);
      // The Wheel of Fortune's amulet picker is told what each amulet gives, for its tooltips (Fox, Dec 3 2026: "Tooltips
      // should function in the wheel of fortune menu so players can know which amulets give which resources").
      const tips = win.AOW_AMULET_TIPS || {}, own = Object.keys(G.rules.amulets || {});
      ok(own.length > 0 && own.every(id => tips[id] === G.data.items[id]?.desc) && /100,000 food, or the 100,001 jackpot \(4%\)\. Found in battles won at lakes/.test(tips['player.box.gambling.8'] || '')
        && /lumber/.test(tips['player.box.gambling.6'] || '') && /stone/.test(tips['player.box.gambling.7'] || '') && /iron/.test(tips['player.box.gambling.5'] || ''),
        `welcome.js tells the Wheel of Fortune what each of the ${own.length} amulets with their own prizes gives, for its tooltips (Virgo: "${tips['player.box.gambling.8']}")`);
    }
    const hero = added.hero;
    ok((await c.call('hero.promoteToChief', { castleId: castle.id, heroId: hero.id })).ok === 1 && (await c.wait('server.HeroUpdate')).data.hero.status === 1, 'the hero can be made mayor');
    ok((await c.call('hero.dischargeChief', { castleId: castle.id })).ok === 1 && (await c.wait('server.HeroUpdate')).data.hero.status === 0, 'and relieved again');

    // ---------- an attack on a valley ----------
    const t100 = await c.call('troop.produceTroop', { castleId: castle.id, positionId: 5, troopType: 3, num: 60, isShare: false, toIdle: false });
    ok(t100.ok === 1, 'train 60 more Warriors' + (t100.ok === 1 ? '' : ': ' + t100.errorMsg));
    await c.wait('server.TroopUpdate', 8000, d => d.troop.militia >= 70);
    // (Valley garrisons are drawn each day, as live: the weakest level 1 valley nearby, so 70 Warriors win.)
    let target = null, weakest = Infinity;
    const NPV = srv.game.npc, vw = srv.game.rules.garrison.valley.random.weights;
    for (let r = 1; r < 12; r++) for (let dx = -r; dx <= r; dx++) for (const dy of [-r, r]){
      const id = world.idOf(fx + dx, fy + dy), t = world.tileAt(srv.store, id);
      if (!(t.type >= 1 && t.type <= 6 && t.level === 1)) continue;
      const g = NPV.valley(1, id, NPV.day(Date.now())), strength = Object.entries(g).reduce((a, [k, n]) => a + n / vw[k], 0);
      if (strength < weakest){ weakest = strength; target = id; }
    }
    ok(!!target, 'found a level 1 valley nearby');
    const noHero = await c.call('army.newArmy', { castleId: castle.id, newArmyBean: { missionType: 5, heroId: -1, targetPoint: target, troops: { militia: 50 }, resource: {}, restTime: 0 } });
    ok(noHero.ok < 0 && /hero/.test(noHero.errorMsg), 'an attack without a hero is refused');
    const scoutMil = await c.call('army.newArmy', { castleId: castle.id, newArmyBean: { missionType: 3, heroId: -1, targetPoint: target, troops: { militia: 10 }, resource: {}, restTime: 0 } });
    ok(scoutMil.ok < 0 && /Scouts/.test(scoutMil.errorMsg), 'scouting with Warriors is refused');
    // (Fox, Oct 29 2026: valleys drop medals too; this attack is sure to turn one up)
    const dropsWas0 = srv.game.rules.battleDrops; srv.game.rules.battleDrops = { ...dropsWas0, items: { 'hero.loyalty.1': { valley: Array(10).fill(100) } } };
    // (and the winter event's Relic of the Krampus: Fox, Dec 17 2026, "every single attack hit to have a 0.1% chance";
    // this attack is sure to find one)
    const winterWas = srv.game.rules.winterEvent, relicsWas = srv.store.db.players[srv.store.db.castles[castle.id].playerId].items?.['player.item.relicofthekrampus'] || 0;
    srv.game.rules.winterEvent = { ...winterWas, dropChance: 1, from: null, dropsUntil: '2999-01-01T00:00:00Z' };
    const send = await c.call('army.newArmy', { castleId: castle.id, newArmyBean: { missionType: 5, heroId: hero.id, targetPoint: target, troops: { militia: 70 }, resource: {}, restTime: 0 } });
    ok(send.ok === 1, 'an attack with a hero and 70 Warriors marches' + (send.ok === 1 ? '' : ': ' + send.errorMsg));
    {
      // The march window rebuilds its free heroes when the answer comes, so the hero's new status goes out first.
      const o = c.order, iReply = o.findLastIndex(m => m.cmd === 'army.newArmy'), iHero = o.findLastIndex(m => m.cmd === 'server.HeroUpdate' && m.data.hero?.id === hero.id);
      ok(iHero >= 0 && iHero < iReply && o[iHero].data.hero.status !== 0, 'the sent hero is reported as marching before the march is confirmed (the march window drops it at once)');
    }
    const out = (await c.wait('server.SelfArmysUpdate', 3000, d => d.armys.length === 1)).data.armys[0];
    ok(out.direction === 1 && out.missionType === 5 && out.troop.militia === '70' && out.reachTime > out.startTime && out.hero === hero.name, 'the army shows on the march with its hero');
    {
      // The Movement tab's filters (1.35.5, Fox, Dec 29 2026: "The filters need to also be on and work for the
      // "movement" tab"): each march names the lord its target belongs to, for the search, and the client filters them.
      const A = srv.game.armies, me = srv.store.db.players[srv.store.db.castles[castle.id].playerId];
      const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      ok(typeof out.targetKing === 'string' && out.targetKing === A.lordAt(target) && A.lordAt(castle.fieldId) === me.name
        && js.includes('De=p===0?a||[]:p===1?aowMvFilter(s||[],W,h):[]') && js.includes('ht==="armygrid"&&p===1&&t.jsxs("div",{className:"rep-filters aow-mv-filters"'),
        `a march names the lord its target belongs to ("${out.targetKing}"; a city of ${me.name}'s: "${A.lordAt(castle.fieldId)}"), and the Reports window's Movement tab has the filter bar`);
    }
    {
      // The march window's estimate (NewArmyWin): seconds = distance x 60,000 / speed. The test server runs 600x.
      const a = Object.values(srv.store.db.armies)[0], tx = target % 800, ty = Math.floor(target / 800);
      const dist = Math.hypot(Math.min(Math.abs(tx - fx), 800 - Math.abs(tx - fx)), Math.min(Math.abs(ty - fy), 800 - Math.abs(ty - fy)));
      const speed = srv.game.data.troops[3].speed * (1 + srv.game.logic.techEffect(srv.store.db.players[srv.store.db.castles[castle.id].playerId], 12) / 100);
      const want = Math.max(1000, dist * 60000 / speed * 1000 / 600);
      ok(Math.abs((a.reachTime - a.startTime) - want) < 5, `travel time matches the march window (${(dist * 60000 / speed).toFixed(0)} s at 1x speed)`);
    }
    const rep = (await c.wait('server.NewReport', 8000)).data;
    ok(rep.army_count >= 1, 'a battle report arrives');
    const field = (await c.wait('server.CastleFieldUpdate', 3000).catch(() => null))?.data;
    ok(field && field.updateType === 0 && field.bean.id === target, 'the valley is taken');
    const back = (await c.wait('server.SelfArmysUpdate', 8000, d => d.armys.length === 0)).data;
    ok(back.armys.length === 0, 'the army comes home');
    const reps = await c.call('report.receiveReportList', { pageNo: 1, pageSize: 10, reportType: 1 });
    const br = reps.reports[0];
    ok(br && /<battleReport isAttack="true" isAttackSuccess="true"/.test(br.content) && /<troopUnit typeId="3" count="70"/.test(br.content) && /<backTroop/.test(br.content), 'the report has the battle details the client reads');
    srv.game.rules.battleDrops = dropsWas0; srv.game.rules.winterEvent = winterWas;
    ok(/attackWinnerItems="hero\.loyalty\.1[,"]/.test(br?.content || ''), 'a won attack on a valley turns up medals too');
    ok(/attackWinnerItems="[^"]*player\.item\.relicofthekrampus/.test(br?.content || '') && (srv.store.db.players[srv.store.db.castles[castle.id].playerId].items?.['player.item.relicofthekrampus'] || 0) === relicsWas + 1,
      'during the winter event an attack can find a Relic of the Krampus, which the battle report lists with the treasure');
    const read = await c.call('report.markAsRead', { reportId: br.id });
    ok(read.ok === 1 && read.report.isRead === 1, 'reports can be read');
    const fields = await c.call('field.getCastleFieldInfo', { castleId: castle.id });
    ok(fields.fields.length === 1 && fields.fields[0].id === target, 'the valley is listed under your city');
    const prod2 = await c.call('interior.getResourceProduceData', { castleId: castle.id });
    ok(prod2.resourceProduceDataBean.some(b => b.fieldPercentage > 0), 'the valley raises production');
    { // The web client's Production tab (Town Hall) gets the bonuses as percentages, the natural output as an amount, and
      // shows what each bonus adds (Fox, Nov 30 2026: "The numbers look off"); the Flash client still gets amounts.
      const G = srv.game, cc = srv.store.db.castles[castle.id], pl = srv.store.db.players[cc.playerId], got = [];
      const wconn = { id: 'prod-web', web: true, player: pl, ip: 'test', closed: false, send: (cmd, data) => got.push({ cmd, data }), close(){} };
      G.handle(wconn, 'interior.getResourceProduceData', { castleId: cc.id, packageId: 1 });
      const web = got.find(x => x.cmd === 'interior.getResourceProduceData')?.data?.resourceProduceDataBean || [], r = G.logic.rates(cc, pl), sp = G.logic.speed, KEY = ['', 'food', 'wood', 'stone', 'iron'];
      const BON = ['technologicalPercentage', 'heroPercentage', 'fieldPercentage', 'cimeliaPercentage'];
      const rows = web.length === 4 && web.every(b => { const x = r.detail[KEY[b.typeid]], adds = BON.reduce((t, f) => t + Math.round(b.basicOutput * b[f] / 100), 0);
        return b.technologicalPercentage === x.tech && b.fieldPercentage === x.field && b.heroPercentage === x.hero && b.cimeliaPercentage === x.item && b.naturalPercentage === Math.round(x.natural * sp)
          && Math.abs(b.basicOutput + b.naturalPercentage + adds - b.totalOutput) <= 4; });
      const fx = prod2.resourceProduceDataBean.find(b => b.fieldPercentage > 0), dx = fx && r.detail[KEY[fx.typeid]];
      const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      ok(rows && web.some(b => b.fieldPercentage > 0) && fx && fx.fieldPercentage === Math.round(dx.capacity * dx.field / 100 * sp)
        && js.includes('["naturalPercentage","Natural Output",!1],["technologicalPercentage","Tech Bonus",2]') && js.includes('if(f===2){const aowA=Math.round((Number(v.basicOutput)||0)*x/100)'),
        `the web client's Production tab gets each bonus as a percentage (a valley's: ${web.find(b => b.fieldPercentage > 0)?.fieldPercentage}%), shows what it adds, and base, natural and bonuses add up to the total; the Flash client still gets amounts`); }
    const hstate = srv.game.heroes.find(srv.store.db.castles[castle.id], hero.id);
    ok(hstate.exp > 0 && hstate.status === 0, `the hero gained ${hstate.exp} experience and is free again`);
    // A flat can be conquered too (City Expansion: Conquering). Live, flats hold troops like valleys (a level 2 flat:
    // 51 warriors, 17 pikemen); taken, it fills a valley slot.
    {
      let flat = null;
      for (let r = 1; r < 30 && !flat; r++) for (let dx = -r; dx <= r && !flat; dx++) for (const dy of [-r, r]){
        const id = world.idOf(fx + dx, fy + dy), t = world.tileAt(srv.store, id);
        if (t.type === world.T.FLAT && t.level <= 2 && !srv.store.db.tiles[id]){ flat = id; break; }
      }
      const home = srv.store.db.castles[castle.id]; home.troops.militia = (home.troops.militia || 0) + 400;
      const go = await c.call('army.newArmy', { castleId: castle.id, newArmyBean: { missionType: 5, heroId: hero.id, targetPoint: flat, troops: { militia: 400 }, resource: {}, restTime: 0 } });
      const got = go.ok === 1 && await c.wait('server.CastleFieldUpdate', 8000, d => d.bean.id === flat).catch(() => null);
      await c.wait('server.SelfArmysUpdate', 8000, d => d.armys.length === 0).catch(() => null);
      const owner = srv.store.db.players[srv.store.db.castles[castle.id].playerId];
      ok(!!got && srv.game.quests.state(owner).flags.flat && srv.store.db.castles[castle.id].valleys.includes(flat), 'a flat can be conquered, as City Expansion asks' + (go.ok === 1 ? '' : ': ' + go.errorMsg));
      for (let i = 0; i < 50 && srv.game.heroes.find(srv.store.db.castles[castle.id], hero.id).status !== 0; i++) await new Promise(res => setTimeout(res, 100));
    }
    // Valley levels go up one a day at the daily reset and wrap from 10 to 1; a held valley keeps its level.
    {
      const DAY = 86400000, t0 = Date.UTC(2026, 9, 21, 12), VALLEYS = new Set([1, 2, 3, 4, 5, 6]);
      let free = null, ten = null;
      for (let r = 1; r < 30 && !(free && ten); r++) for (let dx = -r; dx <= r; dx++) for (const dy of [-r, r]){
        const id = world.idOf(fx + dx, fy + dy), t = world.tileAt(srv.store, id, t0);
        if (srv.store.db.tiles[id] || !VALLEYS.has(t.type)) continue;
        if (!free && t.level < 10) free = id;
        if (!ten && t.level === 10) ten = id;
      }
      const lv = (id, t) => world.tileAt(srv.store, id, t).level;
      const reset = world.dayStart(world.cycleDay(t0) + 1);   // the next daily reset (00:00 server time: daily.js)
      ok(free != null && lv(free, t0 + DAY) === lv(free, t0) + 1 && lv(free, t0 + 5 * DAY) === (lv(free, t0) + 4) % 10 + 1 && lv(free, reset - 1) === lv(free, t0) && lv(free, reset) === lv(free, t0) + 1,
        'an unheld valley goes up a level at each daily reset');
      ok(ten != null && lv(ten, t0 + DAY) === 1, 'a level 10 valley goes back to level 1 the next day');
      const t = world.tileAt(srv.store, free, t0);
      srv.store.db.tiles[free] = { type: t.type, level: t.level, ownerCastle: castle.id };
      ok(lv(free, t0 + 3 * DAY) === t.level && world.terrain(srv.store.db.seed, free).type === t.type, 'a held valley keeps the level it was taken at');
      delete srv.store.db.tiles[free];
      ok(lv(free, t0 + 3 * DAY) === (t.level + 2) % 10 + 1, 'and joins the cycle again once given up');
    }

    // ---------- historic heroes ----------
    const hhLogic = srv.game.hh, me = srv.store.db.players[castle.playerId] || Object.values(srv.store.db.players)[0];
    ok(hhLogic.roster.size === 737 && Object.values(srv.store.db.hh).filter(s => s.status === 'free' && s.fieldId != null).length === 592
      // (the client's second Ibn Khaldun and Meister Eckhart, 306 and 403, left out: Fox, Dec 2 2026; 15 and 24 stay)
      && !hhLogic.roster.has(306) && !hhLogic.roster.has(403) && !hhLogic.roster.has(186) && hhLogic.roster.get(15)?.name === 'Ibn Khaldun' && hhLogic.roster.get(24)?.name === 'Meister Eckhart'
      && Object.values(srv.store.db.hh).filter(s => s.status === 'ruler' && world.historicAt(s.fieldId)).length === 145
      // (only in NPC cities of level 4 and up: Fox, Dec 2 2026)
      && Object.values(srv.store.db.hh).filter(s => s.status === 'free' && s.fieldId != null).every(s => world.tileAt(srv.store, s.fieldId).level >= 4)
      && Object.values(srv.store.db.hh).some(s => s.status === 'free' && s.fieldId != null && world.tileAt(srv.store, s.fieldId).level < 7),
      'all 737 historic heroes (607 of the client\'s 639, without its second copies of a hero, Frederick II of Prussia, who rules Berlin as Frederick the Great, and Don Quixote, 47 of those DoA added, 54 new ones from Constantine the Great to John the Blind, without Sacagawea, 9 more from Pyrrhus to Sun Quan, and 20 from Manduhai Khatun to Sima Yi) are placed: 592 wait in NPC cities of level 4 to 10, 145 rule Atlantis, the capitals and the level 14s');
    {
      // Each wild hero moves at the daily reset (Fox, Dec 2 2026: "Wild Historic Heroes should change their location every
      // day at reset"), keeping his points; Enquire Details' location goes with the old city, the portrait stays.
      const db = srv.store.db, R = srv.game.rules.historicHeroes, now = Date.now(), DAYMS = 86400000;
      const frees = () => Object.entries(db.hh).filter(([, s]) => s.status === 'free' && s.fieldId != null);
      const before = new Map(frees().map(([id, s]) => [id, { f: s.fieldId, a: JSON.stringify(s.alloc) }]));
      const anyId = Number(frees()[0][0]), item = hhLogic.item(anyId), had = { known: me.hhKnown, item: me.items[item], day: db.hhMovedDay };
      me.hhKnown = { [anyId]: true }; me.items[item] = 1;
      const off = hhLogic.dailyMove(now);
      R.moveDaily = true; delete db.hhMovedDay;
      const first = hhLogic.dailyMove(now), sameDay = hhLogic.dailyMove(now), moved = hhLogic.dailyMove(now + DAYMS), again = hhLogic.dailyMove(now + DAYMS + 1000);
      const after = frees(), changed = after.filter(([id, s]) => before.get(id)?.f !== s.fieldId).length;
      const kept = after.every(([id, s]) => before.get(id)?.a === JSON.stringify(s.alloc));
      const placedOk = after.every(([id, s]) => hhLogic.isNpcCity(s.fieldId) && hhLogic.at(s.fieldId)?.id === Number(id)) && new Set(after.map(([, s]) => s.fieldId)).size === after.length;
      const knownGone = !Object.keys(me.hhKnown || {}).length, portraitKept = me.items[item] === 1;
      R.moveDaily = false; me.hhKnown = had.known; if (had.item == null) delete me.items[item]; else me.items[item] = had.item;
      ok(off === 0 && first === 0 && sameDay === 0 && moved === 592 && again === 0 && after.length === 592 && changed >= 588 && kept && placedOk && knownGone && portraitKept,
        `at the daily reset every wild historic hero moves to another NPC city of level 4 to 10 (${changed} of ${after.length} somewhere new), keeping his points; not again the same day, nor on the first look after a start; lords enquire again for the new place, keeping the portrait`);
    }
    { const R = hhLogic.roster, h704 = R.get(704), h720 = R.get(720), h715 = R.get(715), added = [...R.values()].filter(h => h.added);
      ok(added.length === 130 && added.every(h => h.id >= 700 && h.id <= 952 && h.bio.length > 40 && !h.estimated && h.item === `hero.taskitem.${h.id}`)
        && R.get(830)?.name === 'John the Blind' && R.get(933)?.name === 'Manduhai Khatun' && R.get(933).female && R.get(933).ldr === 132 && R.get(952)?.name === 'Sima Yi' && !R.get(952).female && R.get(944)?.atk === 99 && R.get(931)?.name === 'Liu Bei' && R.get(932)?.name === 'Sun Quan' && R.get(915)?.atk === 100 && R.get(897)?.name === 'Duke of Wellington' && !R.has(916) && R.get(762)?.name === 'Aethelflaed, Lady of the Mercians' && R.get(762).female && R.get(816)?.name === 'Mu Guiying' && !R.has(772) && !R.has(807) && !R.has(782)
        && h704.name === 'Baldwin IV, the Leper King' && h704.pol === 82 && h704.atk === 88 && h704.int === 62 && h704.ldr === 89 && !h704.female
        && [700, 701, 702, 703, 705, 706, 707, 711, 717, 718, 742, 746].every(id => !R.has(id)) && R.has(755)
        && h720.name === 'Poseidon' && h720.atk === 150 && h720.ldr === 250 && h715.name === 'Maria Theresa' && h715.female && R.get(758).female && /^Poseidon/.test(R.get(720).name),
        'DoA\'s heroes up to the American Civil War (47 of the 59 it added) are on the hero sheet with their stats, biographies and sex (Baldwin IV 82/88/62/89, Poseidon 150 attack and 250 leadership, Maria Theresa a woman); Lincoln, Hitler, Stalin and the rest after it are not, nor Quasimodo (702), Judas Iscariot (706) and Lakshmibai (742) (Fox, Dec 2 2026)');
      ok(hhLogic.item(1) === 'hero.taskitem.01' && hhLogic.item(9) === 'hero.taskitem.09' && hhLogic.item(10) === 'hero.taskitem.10' && hhLogic.item(704) === 'hero.taskitem.704',
        'a hero\'s portrait item is named as the client names it (hero.taskitem.01 for hero 1, hero.taskitem.704 for hero 704)');
      // A hero taken off the sheet leaves the map, the hearsay, quests and Enquire Details, and his portrait goes.
      { const pl = Object.values(srv.store.db.players)[0], was = { items: { ...pl.items }, hearsay: pl.hearsay, q: pl.hhQuests, k: pl.hhKnown }, field = srv.store.db.hh[704].fieldId;
        srv.store.db.hh[700] = { status: 'free', fieldId: field + 1 }; pl.items['hero.taskitem.700'] = 1; pl.items['hero.taskitem.704'] = 1;
        pl.hearsay = { ids: [700, 704], until: Date.now() + 1e6 }; pl.hhQuests = { 700: { done: false } }; pl.hhKnown = { 700: true, 704: true };
        const n = hhLogic.dropRemoved();
        ok(n >= 5 && !srv.store.db.hh[700] && !pl.items['hero.taskitem.700'] && pl.items['hero.taskitem.704'] === 1 && pl.hearsay.ids.join() === '704' && !pl.hhQuests[700] && !pl.hhKnown[700] && pl.hhKnown[704]
          && hhLogic.hearsay(pl, Date.now()).every(b => b && b.name),
          'a hero taken off the hero sheet leaves the barbarian cities, the hearsay, quests and Enquire Details, and his portrait is taken back');
        Object.assign(pl, { items: was.items, hearsay: was.hearsay, hhQuests: was.q, hhKnown: was.k }); }
      const pl = Object.values(srv.store.db.players)[0], had = { ...pl.items }; pl.items['hero.taskitem.3'] = 1;
      hhLogic.seed();
      ok(!pl.items['hero.taskitem.3'] && pl.items['hero.taskitem.03'] === (had['hero.taskitem.03'] || 0) + 1, 'a portrait given before 0.1.17 as hero.taskitem.3 becomes the client\'s hero.taskitem.03');
      pl.items = had; }
    const say = await c.call('npchero.getNpcHerosList', { castleId: castle.id });
    ok(say.ok === 1 && say.simpleNpcHeros.length === 10 && /^images\/icon\/hero\/\d+\.png$/.test(say.simpleNpcHeros[0].logourl) && /^Rumour has it/.test(say.simpleNpcHeros[0].introduce2),
      'the Inn has hearsay about 10 historic heroes');
    // Put Caesar in a level 1 NPC city next door for the test.
    let npcTile = null;
    for (let r = 1; r < 40 && !npcTile; r++) for (let dx = -r; dx <= r && !npcTile; dx++) for (const dy of [-r, r]){
      const id = world.idOf(fx + dx, fy + dy), t = world.tileAt(srv.store, id);
      if (t.type === world.T.NPC && t.level === 1 && !t.historic && !hhLogic.byField.has(id)){ npcTile = id; break; }
    }
    if (!npcTile){ npcTile = world.idOf(fx + 3, fy); srv.store.db.tiles[npcTile] = { type: world.T.NPC, level: 1 }; }
    hhLogic.byField.delete(srv.store.db.hh[146].fieldId); srv.store.db.hh[146] = { status: 'free', fieldId: npcTile, loyalty: 100, hitAt: 0 }; hhLogic.byField.set(npcTile, 146);
    srv.store.db.castles[castle.id].res.gold = 200;
    const poor = await c.call('npchero.getNpcHerosListByFilter', { castleId: castle.id, filter: 'caesar' });
    srv.store.db.castles[castle.id].res.gold = 1000000;
    const found = await c.call('npchero.getNpcHerosListByFilter', { castleId: castle.id, filter: 'caesar' });
    ok(poor.ok < 0 && /1,000 gold/.test(poor.errorMsg) && found.ok === 1 && found.simpleNpcHeros.some(h => h.npcid === 146 && h.name === 'Julius Caesar'), 'Hero Search finds Caesar for 1,000 gold');
    const coins0 = me.coins;
    const det = await c.call('npchero.getNpcHeroInfroByID', { castleId: castle.id, npcid: 146 });
    const { x: nx, y: ny } = world.xy(npcTile);
    ok(det.ok === 1 && det.simpleNpcHeros[0].introduce2.startsWith('According to') && det.simpleNpcHeros[0].introduce2.includes(`(${nx},${ny})`) && me.coins === coins0 - 10 && me.items['hero.taskitem.146'] === 1,
      'Enquire Details costs 10 cents and gives the location and the portrait');
    // 1.19.2 (Fox, Dec 20 2026: "heroes that are in a level 14,16,18 NPC city should still be able to be searched in the
    // Inn Folk Hearsay"): a Historic City's ruler, while the NPCs hold it, is in the hearsay pool and the Hero Search, and
    // Enquire Details tells where he rules, with no portrait (taking the city brings him) and no quest to accept.
    {
      const gw = [...hhLogic.roster.values()].find(h => h.name === 'George Washington'), gwField = hhLogic.rulers()[gw.id], gwCity = world.historicAt(gwField);
      const rulersHeld = Object.keys(hhLogic.rulers()).filter(id => hhLogic.innPlace(id)?.ruler).length;
      const sw = await c.call('npchero.getNpcHerosListByFilter', { castleId: castle.id, filter: 'george washington' });
      const coinsR = me.coins, portraitR = me.items[hhLogic.item(gw.id)] || 0, reps0 = (me.reports || []).length;
      const dr = await c.call('npchero.getNpcHeroInfroByID', { castleId: castle.id, npcid: gw.id });
      const rep = (me.reports || [])[0], { x: gx, y: gy } = world.xy(gwField);
      const accR = await c.call('quest.accept', { ncpid: gw.id, castleid: castle.id });
      const inPool = hhLogic.listed().length === hhLogic.free().length + rulersHeld;
      const checks = { search: sw.ok === 1 && sw.simpleNpcHeros.some(h => h.npcid === gw.id && /^Rumour has it George Washington rules a Historic City somewhere in /.test(h.introduce2)),
        details: dr.ok === 1 && dr.simpleNpcHeros[0].introduce2 === `According to the innkeeper, George Washington rules ${gwCity.name}, the level ${gwCity.level} Historic City at (${gx},${gy}) in ${hhLogic.titleCase(hhLogic.where(gwField).zone)}.`,
        cents: me.coins === coinsR - 10, noPortrait: (me.items[hhLogic.item(gw.id)] || 0) === portraitR, report: /No portrait or quest is needed/.test(rep?.content || ''),
        noQuest: accR.ok < 0 && /No quest is needed/.test(accR.errorMsg || ''), rulers: rulersHeld > 140 && rulersHeld === Object.values(hhLogic.rulers()).filter(fid => hhLogic.rulerAt(fid)).length, pool: inPool };   // (all 145 but any a lord holds by now)
      const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
      ok(!bad.length,
        `${bad.length ? `(off: ${bad.join(', ')}; ${rulersHeld} rulers, coins ${coinsR} -> ${me.coins}, ${reps0} -> ${(me.reports || []).length} reports) ` : ''}the Inn finds the rulers of the Historic Cities the NPCs hold (levels 14, 16 and 18; ${rulersHeld} here) by Hero Search and in its hearsay; Enquire Details on George Washington: "${dr.simpleNpcHeros?.[0]?.introduce2}" (no portrait, no quest)`);
    }
    // 1.19.3 (Fox, Dec 20 2026: /heroes said Rajaraja the Great was "Serving roydale" while Napoleon had him, and the
    // Inn's search didn't find him): a historic hero's record follows him wherever he goes between lords (captured,
    // persuaded and brought back by a Stone of Finding, released with no home left); wrong records are put right at
    // startup, a hero two lords hold is logged; a legacy Inn copy can't be hired; the search says whom a hero serves.
    {
      const G2 = srv.game, HS2 = require('../src/game/heroes').HERO_STATUS, raj = [...hhLogic.roster.values()].find(h => h.name === 'Rajaraja the Great');
      const roy = G2.createPlayer({ name: 'Roydale' }, { userName: 'Roydale' }), nap = G2.createPlayer({ name: 'Napoleonic' }, { userName: 'Napoleonic' });
      const rc = G2.castlesOf(roy)[0], nc = G2.castlesOf(nap)[0];
      for (const x of [rc, nc]) if (!Object.values(x.buildings).some(b => b && b.typeId === 27)) x.buildings[[...Array(40).keys()].find(i => !x.buildings[i])] = { typeId: 27, level: 10, status: 0 };   // (Feasting Halls)
      const was466 = srv.store.db.hh[raj.id]; hhLogic.byField.delete(was466?.fieldId);
      const obj = { id: srv.store.id(), name: raj.name, level: 96, exp: 0, face: raj.portrait, historic: raj.id, status: HS2.FREE, loyalty: 70, base: { pol: 94, atk: 95, int: 65 }, added: { pol: 0, atk: 0, int: 0 }, equip: {}, points: 0 };
      G2.heroes.list(nc).push(obj); hhLogic.hired(raj.id, nc, obj.id);
      const status = async () => JSON.parse((await get('/heroes-status.json')).body)[raj.id]?.t;
      const s0 = await status();
      // Roydale's city captures him (an attacking hero at 0 loyalty): held by Roydale; Roydale persuades him.
      G2.captives.capture(obj, nc, rc, nap); const s1 = await status();
      G2.heroes.list(rc).find(x => x === obj).status = HS2.FREE; delete obj.capturedFrom; hhLogic.hired(raj.id, rc, obj.id, roy); const s2 = await status();
      // Napoleonic's Stone of Finding brings him back within the day: the record follows (it used to stay Roydale's).
      nap.items['player.item.stoneoffinding'] = 1; const rec = G2.captives.recover(nap, nc, obj.id); const s3 = await status();
      // 1.19.5 (Fox, Dec 20 2026: Nap moved King Burebista of Dacia to another of his cities and gave the first to Parthix;
      // /heroes said "Serving Parthix"): the page goes by where the hero is, and the record follows.
      const nc2 = G2.createCastle(nap, { name: 'Napsecond' });
      G2.heroes.list(nc).splice(G2.heroes.list(nc).indexOf(obj), 1); G2.heroes.list(nc2).push(obj);
      nap.castles = nap.castles.filter(x => x !== nc.id); roy.castles.push(nc.id); nc.playerId = roy.id;
      const sMoved = await status(), recMoved = srv.store.db.hh[raj.id]?.castleId === nc2.id;
      roy.castles = roy.castles.filter(x => x !== nc.id); nap.castles.push(nc.id); nc.playerId = nap.id;
      G2.heroes.list(nc2).splice(G2.heroes.list(nc2).indexOf(obj), 1); G2.heroes.list(nc).push(obj); G2.hh.track(obj, nc); G2.abandonCastle(nap, nc2);
      // The search finds him, free, saying whom he serves; Enquire Details can't point to him.
      const gold0 = srv.store.db.castles[castle.id].res.gold;
      const found = await c.call('npchero.getNpcHerosListByFilter', { castleId: castle.id, filter: 'rajaraja' });
      const enq = await c.call('npchero.getNpcHeroInfroByID', { castleId: castle.id, npcid: raj.id });
      const freeSearch = srv.store.db.castles[castle.id].res.gold > gold0 - 1000;   // (no 1,000 gold search fee; the city's taxes may come in meanwhile)
      // A legacy Inn copy of him in Roydale's city can't be hired, and goes.
      rc.innHistoric = [{ name: raj.name, level: 1, historic: raj.id, face: raj.portrait }];
      const sent = [], fake = { player: roy, send: (cmd, data) => sent.push(data) };
      G2.handlers['hero.hireHero'](fake, { castleId: rc.id, heroName: raj.name }, 'hero.hireHero'); const hire = sent[0] || {};
      // Startup: a wrong record is put right; a copy held by a second lord is logged; one nobody holds goes free.
      const warns = [], infos = [], lw = G2.log.warn, li = G2.log.info; G2.log.warn = m => warns.push(m); G2.log.info = m => infos.push(m);
      srv.store.db.hh[raj.id] = { status: 'hired', castleId: rc.id, heroId: 1 };
      const fixed = hhLogic.reconcile(), s4 = await status(), innGone = !(rc.innHistoric || []).length;
      const copy = { ...obj, id: srv.store.id(), level: 5, equip: {} }; G2.heroes.list(rc).push(copy);
      hhLogic.reconcile(); const s5 = await status();
      G2.heroes.list(rc).splice(G2.heroes.list(rc).indexOf(copy), 1); G2.heroes.list(nc).splice(G2.heroes.list(nc).indexOf(obj), 1);
      hhLogic.reconcile(); const freed = srv.store.db.hh[raj.id]?.status === 'free';
      G2.log.warn = lw; G2.log.info = li;
      const checks = { start: s0 === 'Serving Napoleonic', captured: s1 === 'Held by Roydale', persuaded: s2 === 'Serving Roydale', stone: !Array.isArray(rec) && s3 === 'Serving Napoleonic', moved: sMoved === 'Serving Napoleonic' && recMoved,
        search: found.ok === 1 && found.simpleNpcHeros.some(b => b.npcid === raj.id && b.introduce2 === 'Rajaraja the Great serves Napoleonic.') && freeSearch,
        enquire: enq.ok < 0 && /serves Napoleonic: the innkeeper can't help you find him/.test(enq.errorMsg || ''),
        hire: hire.ok < 0 && /has already left the Inn/.test(hire.errorMsg || '') && !G2.heroes.list(rc).some(x => x.historic === raj.id),
        fixed: fixed >= 1 && s4 === 'Serving Napoleonic' && infos.some(m => /Rajaraja the Great: the record said hired by Roydale; Napoleonic holds him/.test(m)), inn: innGone,
        copy: warns.some(m => /Rajaraja the Great \(#466\) is held by 2 lords: .*Napoleonic.*level 96.*Roydale.*level 5/.test(m) || /Rajaraja the Great \(#466\) is held by 2 lords: .*Roydale.*level 5.*Napoleonic.*level 96/.test(m)) && s5 === 'Serving Napoleonic',
        freed };
      const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
      ok(!bad.length, `${bad.length ? `(off: ${bad.join(', ')}; ${[s0, s1, s2, s3, sMoved, s4, s5].join(' / ')}; ${found.simpleNpcHeros?.map(b => b.introduce2).join(' | ')}; ${enq.errorMsg}; ${warns.join(' | ')}) ` : ''}a historic hero's record follows him between lords: captured (${s1}), persuaded (${s2}), brought back by a Stone of Finding (${s3}); the Inn's search finds a hero a lord holds, free, saying whom he serves; startup puts a wrong record right, logs a hero two lords hold and frees one nobody holds; a legacy Inn copy goes`);
      G2.abandonCastle(roy, rc); G2.abandonCastle(nap, nc);
      { const cur = srv.store.db.hh[raj.id]; if (cur?.fieldId != null && hhLogic.byField.get(cur.fieldId) === raj.id) hhLogic.byField.delete(cur.fieldId); }
      if (was466) srv.store.db.hh[raj.id] = was466; if (was466?.fieldId != null) hhLogic.byField.set(was466.fieldId, raj.id);
    }
    const acc = await c.call('quest.accept', { ncpid: 146, castleid: castle.id });
    ok(acc.ok === 1 && acc.quests[0].name === 'Julius Caesar' && /accepted/.test(acc.errorMsg), 'the hero\'s quest can be accepted at the Inn');
    const qt = await c.call('quest.getQuestType', { castleId: castle.id, type: 4 });
    const ql = await c.call('quest.getQuestList', { castleId: castle.id, typeId: qt.types[0]?.typeId });
    ok(qt.types.length === 1 && qt.types[0].mainId === 4 && qt.types[0].name === 'Heros' && ql.quests[0].name === 'Julius Caesar' && ql.quests[0].description === 'Catch Hero quest  Julius Caesar quest' && ql.quests[0].targets.length === 2 && ql.quests[0].targets[0].finished && !ql.quests[0].isFinish
      && ql.quests[0].award === 'Aries Amulet 1, Beginner Guidelines 1, Population 30, Food 200, Lumber 1000, Stone 200, Iron 100.', 'it shows under Quests, Hero Quests, Heros, worded as live' + (ql.quests[0] ? ': ' + ql.quests[0].award : ''));
    const city = srv.store.db.castles[castle.id];
    const G = srv.game, db = srv.store.db, A = G.armies, titleWas = me.title || 0, citiesWas = [...me.castles];
    me.title = Math.max(titleWas, me.castles.length + 3);   // room for three conquests
    const heroObj = G.heroes.find(city, hero.id);
    const hit = async (target, heroId = hero.id, from = city) => {
      from.troops.lightCavalry = 10000;
      const r = await c.call('army.newArmy', { castleId: from.id, newArmyBean: { missionType: 5, heroId, targetPoint: target, troops: { lightCavalry: 10000 }, resource: {}, restTime: 0 } });
      if (r.ok !== 1) return r.errorMsg;
      for (let i = 0; i < 200 && Object.values(db.armies).some(a => a.playerId === me.id); i++) await new Promise(res => setTimeout(res, 100));
      return Object.values(db.armies).some(a => a.playerId === me.id) ? 'the army did not come home' : null;
    };
    const lastReport = async () => (await c.call('report.receiveReportList', { pageNo: 1, pageSize: 5, reportType: 1 })).reports[0];
    const loyaltyOf = id => Math.floor(G.npc.state(db, world.tileAt(srv.store, id), Date.now()).loyalty);
    const cityAt = id => me.castles.map(x => db.castles[x]).find(x => x && x.fieldId === id);
    // Fox's live reports (Oct 23 2026): each won attack lowers an NPC city's loyalty; at 0 the city is conquered.
    // (a medal is sure to drop this once: the report shows it under "Treasure obtained", as it is the only place it does)
    const dropsWas = G.rules.battleDrops; G.rules.battleDrops = { ...dropsWas, items: { 'hero.loyalty.1': { npc: Array(10).fill(100) } } };
    const e1 = await hit(npcTile), r1 = await lastReport(), loy1 = Number((/The Loyalty of this city is (\d+)/.exec(r1?.content || '') || [])[1]);
    G.rules.battleDrops = dropsWas;
    const dropped = /attackWinnerItems="(hero\.loyalty\.\d)"/.exec(r1?.content || '')?.[1];
    ok(!!dropped && (me.items[dropped] || 0) > 0, `a medal found in battle shows in the battle report and is in the lord's items (${dropped})`);
    ok(!e1 && /heroName="Julius Caesar"/.test(r1?.content || '') && /heroUrl="images\/icon\/hero\/146.png"/.test(r1.content)
      && new RegExp(`support="-\\d" complaint="\\d" isSeize="false" seizeProblem="The Loyalty of this city is ${loy1}."`).test(r1.content) && /injuredPer="10"/.test(r1.content) && loy1 < 80 && loy1 >= 70 && r1.title === 'Attack Reports',
      `a won attack lowers the city's loyalty (80 to ${loy1}) and the report, titled "Attack Reports", says so as live; Caesar leads the defence` + (e1 ? ': ' + e1 : r1 ? ': ' + r1.title : ''));
    // Age of War (rules.reports.outcomeInTitle): the subject says Victory or Defeat.
    { const was = G.rules.reports; G.rules.reports = { ...was, outcomeInTitle: true };
      const e9 = await hit(npcTile), r9 = await lastReport(); G.rules.reports = was;
      ok(!e9 && /^(Victory|Defeat) at Barbarian's city \(\d+,\d+\)$/.test(r9?.title || '') && (/isAttackSuccess="true"/.test(r9.content) === r9.title.startsWith('Victory')),
        `a battle report's subject says Victory or Defeat ("${r9?.title}")`);
      // Fox (Nov 30 2026): "I want the subject line of the battle reports to fit on 1 line and to not include item
      // drops. Just a simple "Victory" or "Defeat" "at Hill Lv.2 (xxx,yyy)"": a valley taken, with treasure, too.
      const { VALLEY_RES } = require('../src/game/armies'), { x: hx, y: hy } = world.xy(city.fieldId); let vt = null;
      for (let d = 1; d < 8 && !vt; d++) for (let dy = -d; dy <= d && !vt; dy++) for (let dx = -d; dx <= d && !vt; dx++){ const t = world.tileAt(srv.store, world.idOf(hx + dx, hy + dy)); if (VALLEY_RES[t.type] && !t.ownerCastle) vt = t; }
      G.rules.reports = { ...was, outcomeInTitle: true };
      const e10 = await hit(vt.id), r10 = await lastReport(); G.rules.reports = was;
      const { x: vx, y: vy } = world.xy(vt.id), name = `${['', 'Forest', 'Desert', 'Hill', 'Swamp', 'Grassland', 'Lake'][vt.type]} Lv.${vt.level}`;
      ok(!e10 && r10?.title === `Victory at ${name} (${vx},${vy})` && (city.valleys || []).includes(vt.id),
        `a taken valley's subject is just "${r10?.title}"${/items="/.test(r10?.content || '') ? ' (with treasure found)' : ''}` + (e10 ? ': ' + e10 : ''));
      if ((city.valleys || []).includes(vt.id)) G.armies.giveUp(city, vt.id); }
    {
      const at = (l, x) => A.loyaltyDrop(l, 1, () => x);
      let n = 0, l = 90; const rng = (s => () => (s = (s * 16807) % 2147483647) / 2147483647)(7);
      while (l > 0 && n < 200){ l -= A.loyaltyDrop(l, 1 + n % 15, rng); n++; }
      ok([at(90, 0.1), at(90, 0.5), at(90, 0.9), at(80, 0.05), at(50, 0.3), at(10, 0.9)].join() === '2,3,4,1,2,3' && A.loyaltyDrop(50, 1, () => 0.5) === A.loyaltyDrop(50, 15, () => 0.5) && n >= 26 && n <= 44,
        `a win takes 1, 2 or 3 loyalty (10/40/50%), 2-4 above 80, whatever the battle's length (Fox): ${n} wins took a level 8 from 90`);
    }
    {
      const t = { id: 4242, type: world.T.NPC, level: 5 }, sp = G.npc.speed || 1;
      db.npc[t.id] = { troops: {}, forts: {}, res: {}, loyalty: 50, hitAt: Date.now() - 360000 / sp };
      const back = G.npc.state(db, t, Date.now()).loyalty; delete db.npc[t.id];
      ok(Math.floor(back) === 52, `loyalty climbs back a point every 3 minutes (50 to ${back.toFixed(1)} in 6)`);
    }
    // No Capture (the web client's box): a won attack takes the loot but no flat and no loyalty, and the target is
    // full again for the next wave.
    {
      const hitNC = async target => {
        city.troops.lightCavalry = 10000;
        const r = await c.call('army.newArmy', { castleId: city.id, newArmyBean: { missionType: 5, heroId: hero.id, targetPoint: target, troops: { lightCavalry: 10000 }, resource: {}, restTime: 0, noCapture: true } });
        if (r.ok !== 1) return r.errorMsg;
        for (let i = 0; i < 200 && Object.values(db.armies).some(a => a.playerId === me.id); i++) await new Promise(res => setTimeout(res, 100));
        return null;
      };
      const { x: cx, y: cy } = world.xy(city.fieldId);
      let flat = null;
      for (let d = 1; d < 12 && flat == null; d++) for (let dy = -d; dy <= d && flat == null; dy++) for (let dx = -d; dx <= d && flat == null; dx++){
        const id = world.idOf(cx + dx, cy + dy), t = world.tileAt(srv.store, id);
        if (t.type === world.T.FLAT && !t.ownerCastle && !t.castleId && !db.tiles[id]) flat = id;
      }
      const loyBefore = loyaltyOf(npcTile), held = (city.valleys || []).length;
      const e1 = await hitNC(flat), rf = await lastReport();
      const e2 = await hitNC(npcTile), rn = await lastReport(), st = db.npc[npcTile], full = G.npc.full(world.tileAt(srv.store, npcTile), Date.now());
      ok(!e1 && !e2 && flat != null && !(city.valleys || []).includes(flat) && (city.valleys || []).length === held && rf?.title === 'Attack Reports' && /isAttackSuccess="true"/.test(rf.content)
        && rn?.title === 'Attack Reports' && Math.floor(st.loyalty) < loyBefore && JSON.stringify(st.troops) === JSON.stringify(full.troops),
        `No Capture: a won attack on a flat leaves it unclaimed; on an NPC city it lowers the loyalty (${loyBefore} to ${Math.floor(st?.loyalty)}) without taking it; both are "Attack Reports" and the target's troops are full again` + (e1 || e2 ? ': ' + (e1 || e2) : ''));
      // Coordinated Attacks refresh what they beat the same way (Fox, Nov 29 2026: "should be resetting the troops of the
      // valley's and NPC's being hit the same as the no capture button does").
      { city.troops.lightCavalry = 10000;
        const loy0 = loyaltyOf(npcTile);
        const ra = await c.call('army.newArmy', { castleId: city.id, newArmyBean: { missionType: 5, heroId: hero.id, targetPoint: npcTile, troops: { lightCavalry: 10000 }, resource: {}, restTime: 0 } });
        const arm = Object.values(db.armies).find(x => x.playerId === me.id && x.target === npcTile);
        if (arm) arm.auto = { noReport: true, abandon: false };
        for (let i = 0; i < 200 && Object.values(db.armies).some(x => x.playerId === me.id); i++) await new Promise(res => setTimeout(res, 100));
        const st2 = db.npc[npcTile], full2 = G.npc.full(world.tileAt(srv.store, npcTile), Date.now());
        // ...its goods, though, are left as looted, to grow back as after any attack (Fox, Dec 3 2026: "when autofarming NPC
        // cities, the troops should respawn instantly, but the resources should not")
        const looted = Object.keys(full2.res).filter(k => (st2?.res?.[k] ?? full2.res[k]) < full2.res[k]);
        ok(ra.ok === 1 && !!arm && JSON.stringify(st2?.troops) === JSON.stringify(full2.troops) && JSON.stringify(st2?.forts) === JSON.stringify(full2.forts) && Math.floor(st2.loyalty) === loy0 && looted.length > 0
          && Object.keys(full.res).some(k => (st.res?.[k] ?? full.res[k]) < full.res[k]),
          `a Coordinated Attack leaves the NPC city it beat with its troops and defenses full again, as No Capture does, and its loyalty as it was (${loy0}, now ${Math.floor(st2?.loyalty)}: Fox, Dec 5 2026), but its goods as looted (${looted.join(', ')}), as No Capture does too (Fox, Dec 3 2026)` + (ra.ok === 1 ? '' : ': ' + ra.errorMsg));
        // ...and never takes it, or its hero, even at loyalty 0 (Fox, Dec 5 2026: "You shouldn't be able to conquer a
        // city using the automated attacking. Nor should you be able to capture a hero")
        { db.npc[npcTile].loyalty = 0.5; const heroesBefore = G.heroes.list(city).length, castlesBefore = me.castles.length;
          city.troops.lightCavalry = 10000;
          const rb = await c.call('army.newArmy', { castleId: city.id, newArmyBean: { missionType: 5, heroId: hero.id, targetPoint: npcTile, troops: { lightCavalry: 10000 }, resource: {}, restTime: 0 } });
          const arm2 = Object.values(db.armies).find(x => x.playerId === me.id && x.target === npcTile);
          if (arm2) arm2.auto = { noReport: true, abandon: false };
          for (let i = 0; i < 200 && Object.values(db.armies).some(x => x.playerId === me.id); i++) await new Promise(res => setTimeout(res, 100));
          const st3 = db.npc[npcTile], t3 = world.tileAt(srv.store, npcTile);
          ok(rb.ok === 1 && !!arm2 && t3.type === world.T.NPC && !t3.castleId && me.castles.length === castlesBefore && G.heroes.list(city).length === heroesBefore && st3?.loyalty >= 0.5,   // (it grows back meanwhile; it doesn't fall)
            `a Coordinated Attack never conquers an NPC city or captures its hero, even at loyalty 0 (loyalty ${st3?.loyalty}, ${t3.type === world.T.NPC ? 'still an NPC city' : 'taken'})`);
          db.npc[npcTile].loyalty = loy0; }
      }
      // ...but not against a lord (PvP): a flat another lord holds is taken as usual.
      { const owner = G.createPlayer({ name: 'FlatOwner' }, { userName: 'FlatOwner' }), oc = G.castlesOf(owner)[0], ft = world.tileAt(srv.store, flat);
        db.tiles[flat] = { type: ft.type, level: ft.level, ownerCastle: oc.id }; oc.valleys = [...(oc.valleys || []), flat];
        if (db.npc) delete db.npc[flat];
        // (a lord's flat goes by his cities' war rules since 1.26.0: at war with him, neither under Beginner's Protection)
        const meBorn = me.createdAt; me.createdAt = owner.createdAt = 0; const fw = G.war.declare(me, owner, Date.now() - 31 * 60000);
        const ep = await hitNC(flat), rp = await lastReport();
        me.createdAt = meBorn; if (fw.war) delete G.war.list()[fw.war.id];
        ok(!ep && (city.valleys || []).includes(flat) && !oc.valleys.includes(flat) && /took/.test(rp?.title || ''),
          `No Capture leaves battles with lords alone: a flat another lord holds is taken as usual (${rp?.title})` + (ep ? ': ' + ep : ''));
        city.valleys = city.valleys.filter(v => v !== flat); delete db.tiles[flat]; }
      // Giving up a valley leaves it full again at once (Fox, Nov 29 2026: "manually abandoning a valley should also
      // reset the troops in it"), not with the garrison the battle that took it left.
      { city.troops.lightCavalry = 10000; if (db.npc) delete db.npc[flat];
        const rc = await c.call('army.newArmy', { castleId: city.id, newArmyBean: { missionType: 5, heroId: hero.id, targetPoint: flat, troops: { lightCavalry: 10000 }, resource: {}, restTime: 0 } });
        for (let i = 0; i < 200 && Object.values(db.armies).some(a => a.playerId === me.id); i++) await new Promise(res => setTimeout(res, 100));
        const took = (city.valleys || []).includes(flat), beaten = !!db.npc?.[flat];
        const gu = await c.call('field.giveUpField', { fieldId: flat });
        const st3 = G.npc.state(db, world.tileAt(srv.store, flat), Date.now()), full3 = G.npc.full(world.tileAt(srv.store, flat), Date.now());
        ok(rc.ok === 1 && took && beaten && gu.ok === 1 && !(city.valleys || []).includes(flat) && !db.npc?.[flat] && st3.fresh && JSON.stringify(st3.troops) === JSON.stringify(full3.troops),
          'a valley given up is at full strength again at once, not left with the garrison the battle that took it left' + (rc.ok === 1 ? '' : ': ' + rc.errorMsg)); }
      // Valleys (Fox, Nov 30 2026): "production bonus from valleys should apply to all cities. A player should be able
      // to own a maximum of 1000 valleys at one time (100 per title level)": Civilian 100 ... Prinzessin 1,000, in all
      // his cities together; each valley's bonus goes to every one of them.
      { const A = G.armies, { VALLEY_RES, valleyBonus } = require('../src/game/armies');
        const vl = G.createPlayer({ name: 'Vallord' }, { userName: 'Vallord' }), v1 = G.castlesOf(vl)[0], v2 = G.createCastle(vl, { name: 'Second' });
        const { x: vx, y: vy } = world.xy(v1.fieldId), free = [];
        for (let d = 1; d < 30 && free.length < 3; d++) for (let dy = -d; dy <= d && free.length < 3; dy++) for (let dx = -d; dx <= d && free.length < 3; dx++){
          const id = world.idOf(vx + dx, vy + dy), t = world.tileAt(srv.store, id);
          if (VALLEY_RES[t.type] && !db.tiles[id] && !free.some(f => f.id === id) && (!free.length || VALLEY_RES[t.type] !== VALLEY_RES[free[0].type] || free.length > 1)) free.push(t);
        }
        const caps = [0, 1, 4, 9, 12].map(t => { vl.title = t; return A.valleyCap(vl); });
        vl.title = 0;
        const took1 = A.capture(v1, free[0], Date.now()), b2 = A.valleyBonuses(v2), k = Object.keys(valleyBonus(free[0], G.rules.valleys.bonus))[0];
        const r2 = G.logic.rates(v2, vl, Date.now()).detail[k];
        // 10 held across both cities (Civilian): no more; Knight: one more (Fox, Dec 3 2026: "a max of 10 valleys per title").
        // Flats don't count: one more is taken at the cap (Fox, Dec 3 2026: "Since flats don't give a bonus. They won't
        // count against a players valley ownership cap").
        const fakes = [...Array.from({ length: 6 }, (_, i) => i + 1), ...Array.from({ length: 3 }, (_, i) => i + 100)];
        for (const id of fakes) db.tiles[id] = { type: 1, level: 1, ownerCastle: id < 100 ? v1.id : v2.id };
        v1.valleys.push(...fakes.filter(id => id < 100)); v2.valleys.push(...fakes.filter(id => id >= 100));
        const held10 = A.valleysHeld(vl), full = A.capture(v2, free[1], Date.now()), heldAfter = A.valleysHeld(vl);
        let flatT = null;
        for (let d = 1; d < 30 && !flatT; d++) for (let dx = -d; dx <= d && !flatT; dx++){ const id = world.idOf(vx + dx, vy + d), tt = world.tileAt(srv.store, id); if (tt.type === world.T.FLAT && !db.tiles[id]) flatT = tt; }
        const flatTaken = !!flatT && A.capture(v1, flatT, Date.now()), heldWithFlat = A.valleysHeld(vl);
        if (flatTaken) A.giveUp(v1, flatT.id);
        vl.title = 1; const knight = A.capture(v2, free[1], Date.now());
        ok(JSON.stringify(caps) === '[10,20,50,100,100]' && took1 && b2[k] === valleyBonus(free[0], G.rules.valleys.bonus)[k] && b2[k] > 0 && r2.field === b2[k] && held10 === 10 && !full && heldAfter === 10 && knight && A.valleysHeld(vl) === 11
          && db.tiles[free[0].id]?.takenAt > 0 && flatTaken && heldWithFlat === 10,
          `a lord holds 10 valleys a title level (${caps.join(', ')}) in all his cities together, flats as many as he likes (one taken at the cap), and a valley's bonus counts in every city (+${b2[k]}% ${k} in the second city from the first one's ${world.xy(free[0].id).x},${world.xy(free[0].id).y})`);
        for (const id of fakes) delete db.tiles[id];
        // A flat counts for the "Conquer a level N valley" quests, at its level (Fox, Dec 3 2026: "The quests that
        // require the player to capture a level X valley do not complete when the player conquers a flat").
        { const fp = G.createPlayer({ name: 'Flatter' }, { userName: 'Flatter' }), fc = G.castlesOf(fp)[0], { x: fx, y: fy } = world.xy(fc.fieldId);
          let ft = null;
          for (let d = 1; d < 40 && !ft; d++) for (let dx = -d; dx <= d && !ft; dx++){ const tt = world.tileAt(srv.store, world.idOf(fx + dx, fy + d)); if (tt.type === world.T.FLAT && !db.tiles[tt.id] && (tt.level || 0) >= 1) ft = tt; }
          const took = !!ft && A.capture(fc, ft, Date.now()), qs = G.quests.state(fp), rec = qs.max.valley;
          const done = G.quests.check(fp, fc, { kind: 'valley', level: ft.level }, Date.now());
          delete qs.max.valley; const held = G.quests.check(fp, fc, { kind: 'valley', level: ft.level }, Date.now()); qs.max.valley = rec;
          const flatQ = G.quests.check(fp, fc, { kind: 'flat' }, Date.now());
          ok(took && rec === ft.level && done.cur >= done.need && held.cur === ft.level && flatQ.cur === 1,
            `conquering a level ${ft?.level} flat counts for "Conquer a level ${ft?.level} valley" (recorded ${rec}; held, ${held.cur}) as well as "Conquer a flat"`);
          if (took) A.giveUp(fc, ft.id); }
        // The bonus is 2.5% a level, Grassland and Swamp 1.25% to each of two (Fox, Dec 3 2026), and a lord's valleys
        // add up.
        { const bt = G.rules.valleys.bonus, at = (type, level) => JSON.stringify(valleyBonus({ type, level }, bt));
          const all = { forest: at(1, 10), desert: at(2, 10), hill: at(3, 10), swamp: at(4, 10), grassland: at(5, 10), lake: at(6, 10), forest1: at(1, 1), grass3: at(5, 3), flat: at(10, 5) };
          const bon = (() => { const save = [v1.valleys, v2.valleys]; v1.valleys = []; v2.valleys = [];
            const ids = [];
            for (const [type, level] of [[1, 10], [4, 4], [5, 2]]){ const id = 1000000 + type; db.tiles[id] = { type, level, ownerCastle: v1.id }; ids.push(id); }
            v1.valleys = ids; const b = A.valleyBonuses(v2);
            for (const id of ids) delete db.tiles[id];
            [v1.valleys, v2.valleys] = save; return b; })();
          ok(all.forest === '{"wood":25}' && all.desert === '{"stone":25}' && all.hill === '{"iron":25}' && all.lake === '{"food":25}' && all.grassland === '{"food":12.5,"stone":12.5}'
            && all.swamp === '{"wood":12.5,"iron":12.5}' && all.forest1 === '{"wood":2.5}' && all.grass3 === '{"food":3.75,"stone":3.75}' && all.flat === '{}'
            && JSON.stringify(bon) === '{"food":2.5,"wood":30,"stone":2.5,"iron":5}',
            `valleys give 2.5% a level (a level 10 Forest ${all.forest}, Lake ${all.lake}), Grassland and Swamp 1.25% to each of two (${all.grassland}, ${all.swamp}); a Forest 10, Swamp 4 and Grassland 2 together give ${JSON.stringify(bon)}`); }
        // A lord holding more than his cap when the server starts gives up the extras, the newest first (when taken, else
        // last in his city's list), and is told which (Fox, Dec 3 2026: the cap came down from 100 a title level to 10).
        { const ol = G.createPlayer({ name: 'Overcap' }, { userName: 'Overcap' }), o1 = G.castlesOf(ol)[0], o2 = G.createCastle(ol, { name: 'Overflow' });
          const { x: ox, y: oy } = world.xy(o1.fieldId), spots = [];
          for (let d = 30; d < 80 && spots.length < 14; d++) for (let dy = -d; dy <= d && spots.length < 14; dy++) for (let dx = -d; dx <= d && spots.length < 14; dx++){
            const id = world.idOf(ox + dx, oy + dy), tt = world.tileAt(srv.store, id);
            if (VALLEY_RES[tt.type] && !db.tiles[id] && !spots.includes(id)) spots.push(id);
          }
          const own = (c, id, takenAt) => { const tt = world.tileAt(srv.store, id); db.tiles[id] = { type: tt.type, level: tt.level, ownerCastle: c.id, ...(takenAt ? { takenAt } : {}) }; c.valleys.push(id); };
          spots.slice(0, 9).forEach(id => own(o1, id)); spots.slice(9, 14).forEach((id, i) => own(o2, id, i === 0 ? Date.now() : 0));
          const n = G.armies.releaseOverCap(), rep = G.reports.list(ol).find(r => /valleys given up/.test(r.title));
          const goneIds = [spots[9], spots[8], spots[7], spots[6]], kept = [...spots.slice(0, 6), ...spots.slice(10, 14)];
          ok(spots.length === 14 && n === 4 && G.armies.valleysHeld(ol) === 10 && goneIds.every(id => !o1.valleys.includes(id) && !o2.valleys.includes(id) && !db.tiles[id]?.ownerCastle)
            && kept.every(id => o1.valleys.includes(id) || o2.valleys.includes(id)) && rep?.title === '4 valleys given up' && /10 for your title\. You held 14, so the newest 4 were given up/.test(rep?.content || '')
            && G.armies.releaseOverCap() === 0,
            `a lord holding 14 valleys at the start, over his cap of 10, gives up the newest 4 and is told ("${rep?.title}")`);
          for (const c of [o1, o2]) for (const id of [...c.valleys]) G.armies.giveUp(c, id); }
        v1.valleys = v1.valleys.filter(v => v > 1000); v2.valleys = v2.valleys.filter(v => v > 1000);
        for (const t of [free[0], free[1]]) A.giveUp(v1.valleys.includes(t.id) ? v1 : v2, t.id); }
      // At the cap, a won attack takes no valley and its report says why (a valley: flats don't count, since 1.8.0).
      { const keep = [...city.valleys], cap = G.armies.valleyCap(me), { VALLEY_RES } = require('../src/game/armies');
        let vt2 = null;
        for (let d = 1; d < 30 && vt2 == null; d++) for (let dy = -d; dy <= d && vt2 == null; dy++) for (let dx = -d; dx <= d && vt2 == null; dx++){
          const id = world.idOf(cx + dx, cy + dy), tt = world.tileAt(srv.store, id);
          if (VALLEY_RES[tt.type] && !db.tiles[id] && tt.level <= 3) vt2 = id;   // (a level the test army is sure to beat)
        }
        const fakes = Array.from({ length: Math.max(0, cap - G.armies.valleysHeld(me)) }, (_, i) => i + 1);
        for (const id of fakes) db.tiles[id] = { type: 1, level: 1, ownerCastle: city.id };
        city.valleys.push(...fakes);
        city.troops.lightCavalry = 10000; if (db.npc) delete db.npc[vt2];
        const rc = await c.call('army.newArmy', { castleId: city.id, newArmyBean: { missionType: 5, heroId: hero.id, targetPoint: vt2, troops: { lightCavalry: 10000 }, resource: {}, restTime: 0 } });
        for (let i = 0; i < 200 && Object.values(db.armies).some(a => a.playerId === me.id); i++) await new Promise(res => setTimeout(res, 100));
        const rp = await lastReport(), took = city.valleys.includes(vt2);
        city.valleys = keep; for (const id of fakes) delete db.tiles[id];
        if (took) G.armies.giveUp(city, vt2);
        ok(rc.ok === 1 && !took && /isAttackSuccess="true"/.test(rp?.content || '') && new RegExp(`seizeProblem="You already hold ${cap.toLocaleString('en-US')} valleys, the most your title allows`).test(rp?.content || ''),
          `a lord with all the valleys his title allows (${cap}) wins but takes none, and the report says so` + (rc.ok === 1 ? ` (${rp?.title}: ${/seizeProblem="[^"]*"/.exec(rp?.content || '')?.[0] || /isAttackSuccess="\w+"/.exec(rp?.content || '')?.[0]})` : ': ' + rc.errorMsg)); }
      // At loyalty 0 the city isn't taken: its hero is a prisoner in the attacking city, and the city starts afresh.
      let other = null;
      for (let d = 1; d < 40 && other == null; d++) for (let dy = -d; dy <= d && other == null; dy++) for (let dx = -d; dx <= d && other == null; dx++){
        const id = world.idOf(cx + dx, cy + dy), t = world.tileAt(srv.store, id);
        if (t.type === world.T.NPC && !t.historic && t.level <= 3 && id !== npcTile && !G.hh.byField.has(id) && G.npc.hero(t, Date.now())) other = id;   // (a level the test army is sure to beat)
      }
      const oh = G.npc.hero(world.tileAt(srv.store, other), Date.now()), cities0 = me.castles.length, pris0 = G.heroes.list(city).filter(h => h.status === 4).length;
      // (start well below 0: loyalty comes back while the army marches on the test clock; and a free Feasting Hall seat)
      db.npc[other] = { ...G.npc.state(db, world.tileAt(srv.store, other), Date.now()), loyalty: -1000, hitAt: Date.now() };
      const fhPlot = [...Array(32).keys()].find(i => !city.buildings[i]), fhWas = city.buildings[fhPlot];
      city.buildings[fhPlot] = { typeId: 27, level: 10, status: 0, startTime: 0, endTime: 0 };
      const e3 = await hitNC(other), r3 = await lastReport();
      const pris = G.heroes.list(city).filter(h => h.status === 4);
      // (afresh but for its goods, which grow back over an hour as after any attack: Fox, Dec 3 2026)
      const ot = world.tileAt(srv.store, other), s3 = db.npc[other], f3 = G.npc.full(ot, Date.now());
      ok(!e3 && me.castles.length === cities0 && ot.type === world.T.NPC && r3?.title === 'Attack Reports'
        && JSON.stringify(s3?.troops) === JSON.stringify(f3.troops) && JSON.stringify(s3?.forts) === JSON.stringify(f3.forts) && s3?.loyalty === G.npc.topLoyalty(ot)
        && Object.keys(f3.res).some(k => (s3?.res?.[k] ?? f3.res[k]) < f3.res[k])
        && pris.length === pris0 + 1 && pris.some(h => h.name.startsWith(oh.name)) && (me.reports || []).some(x => x.title.startsWith(oh.name) && /captured/.test(x.title)),
        `No Capture at loyalty 0: the city isn't taken, its hero (${oh?.name}) is a prisoner in the attacking city's Feasting Hall, and the city starts afresh but for its goods (as looted)` + (e3 ? ': ' + e3 : ''));
      city.heroes = G.heroes.list(city).filter(h => !pris.includes(h) || pris.indexOf(h) < pris0); delete city.buildings[fhPlot]; if (fhWas) city.buildings[fhPlot] = fhWas;   // (as it was for the tests after)
      { // A normal attack that brings an NPC city to 0, by a lord with no room for another city: the city isn't taken
        // and stays as the battle left it, at loyalty 0 (1.34.1; Fox, Dec 28 2026: "NPC cities that cannot be captured due
        // to title/city limit should stay at 0 loyalty and not reset loyalty or troop count"), and its own hero stays
        // there (1.34.2: "the hero should only be captured if it is a historical hero"; a historic hero waiting there is
        // captured as with No Capture, 1.22.0), through a second wave too.
        let o2 = null;
        for (let d = 1; d < 40 && o2 == null; d++) for (let dy = -d; dy <= d && o2 == null; dy++) for (let dx = -d; dx <= d && o2 == null; dx++){
          const id = world.idOf(cx + dx, cy + dy), t = world.tileAt(srv.store, id);
          if (t.type === world.T.NPC && !t.historic && t.level <= 3 && id !== npcTile && id !== other && !G.hh.byField.has(id) && G.npc.hero(t, Date.now())) o2 = id;
        }
        const h2 = G.npc.hero(world.tileAt(srv.store, o2), Date.now()), n0 = me.castles.length, p0 = G.heroes.list(city).filter(h => h.status === 4).length;
        db.npc[o2] = { ...G.npc.state(db, world.tileAt(srv.store, o2), Date.now()), loyalty: -1000, hitAt: Date.now() };
        const fh2 = [...Array(32).keys()].find(i => !city.buildings[i]), fh2Was = city.buildings[fh2];
        city.buildings[fh2] = { typeId: 27, level: 10, status: 0, startTime: 0, endTime: 0 };
        const maxWas = G.quests.maxCities; G.quests.maxCities = () => me.castles.length;   // (no room for another city)
        city.troops.lightCavalry = 10000;
        const rn = await c.call('army.newArmy', { castleId: city.id, newArmyBean: { missionType: 5, heroId: hero.id, targetPoint: o2, troops: { lightCavalry: 10000 }, resource: {}, restTime: 0 } });
        for (let i = 0; i < 200 && Object.values(db.armies).some(a => a.playerId === me.id); i++) await new Promise(res => setTimeout(res, 100));
        const rpN = await lastReport(), pn = G.heroes.list(city).filter(h => h.status === 4), t2 = world.tileAt(srv.store, o2), s2 = { ...db.npc[o2] }, f2 = G.npc.full(t2, Date.now());
        // a second wave, the city still at 0: no other hero
        db.npc[o2] = { ...db.npc[o2], loyalty: -1000, hitAt: Date.now() };   // (at 600x, loyalty climbs back while the wave marches)
        city.troops.lightCavalry = 10000;
        const rn2 = await c.call('army.newArmy', { castleId: city.id, newArmyBean: { missionType: 5, heroId: hero.id, targetPoint: o2, troops: { lightCavalry: 10000 }, resource: {}, restTime: 0 } });
        for (let i = 0; i < 200 && Object.values(db.armies).some(a => a.playerId === me.id); i++) await new Promise(res => setTimeout(res, 100));
        G.quests.maxCities = maxWas;
        const pn2 = G.heroes.list(city).filter(h => h.status === 4), s3 = db.npc[o2];
        const capRep = (me.reports || []).some(x => x.title.startsWith(h2.name) && /captured/.test(x.title));
        ok(rn.ok === 1 && rn2.ok === 1 && me.castles.length === n0 && t2.type === world.T.NPC && pn.length === p0 && !pn.some(h => h.name.startsWith(h2.name)) && !capRep
          && s2.loyalty === 0 && JSON.stringify(s2.troops) !== JSON.stringify(f2.troops) && /you can rule|the most a lord can hold/.test(rpN?.content || '')
          && pn2.length === p0 && s3?.loyalty === 0,
          `a normal attack that brings an NPC city to loyalty 0, by a lord with no room for another city: not taken, it stays at loyalty 0 with the troops the battle left it (not afresh), its own hero (${h2?.name}) stays there through a second wave, and the report says why it wasn't taken`
          + ` (${JSON.stringify({ ok: [rn.ok, rn2.ok], cities: [me.castles.length, n0], pris: [p0, pn.length, pn2.length], loyalty: [s2.loyalty, s3?.loyalty], troops: [s2.troops, f2.troops], why: /you can rule|the most a lord can hold/.test(rpN?.content || ''), capRep })})`);
        city.heroes = G.heroes.list(city).filter(h => !pn.includes(h) || pn.indexOf(h) < p0); delete city.buildings[fh2]; if (fh2Was) city.buildings[fh2] = fh2Was; }
    }
    // At 0, with Caesar's quest and portrait: the city is ours and Caesar is captured.
    // (The test server's clock runs fast, so start well below 0: loyalty comes back while the army marches.)
    db.npc[npcTile] = { ...G.npc.state(db, world.tileAt(srv.store, npcTile), Date.now()), loyalty: -1000, hitAt: Date.now() };
    const e2 = await hit(npcTile), r2 = await lastReport(), nc = cityAt(npcTile);
    const ch = [city, nc].filter(Boolean).flatMap(x => G.heroes.list(x)).find(h => h.historic === 146), heldIn = [city, nc].find(x => x && G.heroes.list(x).includes(ch));
    ok(!e2 && nc && me.castles.length === citiesWas.length + 1 && /isSeize="true"/.test(r2?.content || '') && !/seizeProblem/.test(r2.content) && !/backTroop/.test(r2.content) && /conquered/.test(r2.title)
      && world.tileAt(srv.store, npcTile).type === world.T.CASTLE && G.heroes.list(nc).some(h => h.id === hero.id) && (nc.troops.lightCavalry || 0) > 0 && !G.heroes.list(city).some(h => h.id === hero.id)
      && nc.buildings['-1'].level === 1 && Object.values(nc.buildings).filter(b => b.typeId === 1).length === 20 && Object.values(nc.buildings).filter(b => b.typeId === 7).length === 10
      && Object.values(nc.buildings).filter(b => b.typeId === 27).length === 1 && [12, 20, 31].every(x => nc.buildings[x]?.typeId === 1) && nc.buildings[0]?.typeId === 25 && nc.buildings[3]?.typeId === 27 && nc.buildings[11]?.typeId === 2 && nc.name === 'New city' && nc.taxRate === 10 && nc.commence?.food === 80 && nc.commence?.iron === 80 && Math.abs(nc.pop - G.logic.popMax(nc) * 0.9) < 1e-6
      && nc.buildings[5]?.typeId === 30 && nc.buildings[1011]?.typeId === 4 && nc.buildings[1012]?.typeId === 5 && nc.buildings[1013]?.typeId === 6 && nc.buildings[1010]?.typeId === 7 && !nc.buildings[1014],
      'at loyalty 0 the city is ours, called "New city", with the live layout (Cottages on plots 12-31, Academy on 0, Feasting Hall on 3, Barracks on 11, Farms from 1001, then Sawmill, Quarry and Ironmine on the last of 13 plots), and the army and its hero stay there' + (e2 ? ': ' + e2 : r2 ? ': ' + r2.title : ''));
    const cb = ch && G.heroes.bean(ch);
    ok(ch && ch.status === 4 && db.hh[146].status === 'seized' && cb.itemId === 'hero.taskitem.146' && cb.itemAmount === 1 && (me.reports || []).some(x => x.title === 'Julius Caesar captured')
      && cb.isHero === 1 && cb.level === 1 && cb.remainPoint === 0 && cb.managementAdded + cb.powerAdded + cb.stratagemAdded === 0 && cb.logoUrl === 'images/icon/hero/146.png' && cb.leadership === [...G.hh.roster.values()].find(h => h.id === 146).ldr
      && cb.power === 75 + cb.powerAdded && cb.management === 95 + cb.managementAdded && cb.stratagem === 62 + cb.stratagemAdded && cb.infro.length > 20,
      'with the quest and the portrait Caesar is captured: level 30 with his portrait, biography, base stats (95 politics: DoA\'s hero list), his leadership, at level 1 with no points (Fox, Nov 24 2026: a historic hero taken from an NPC city is always level 1, and a level 1 hero has no point to place), to be persuaded with his portrait');
    {
      const R = [...srv.game.hh.roster.values()], by = n => R.find(h => h.name === n);
      ok(by('Genghis Khan')?.atk === 101 && by('Genghis Khan')?.int === 72 && by('Isaac Newton')?.atk === 30 && by('Isaac Newton')?.int === 101 && R.filter(h => h.estimated).length === 0,
        `historic heroes have attack and intelligence the right way round (Genghis Khan 101 attack, Isaac Newton 101 intelligence), with ${R.filter(h => h.estimated).length} estimated`);
      const old = { historic: by('Isaac Newton').id, base: { pol: 80, atk: 101, int: 30 }, leadership: 90 };
      ok(srv.game.hh.sync(old) && old.base.atk === 30 && old.base.int === 101 && old.name === 'Isaac Newton' && !srv.game.hh.sync(old), 'a historic hero hired under the old sheet takes the corrected stats once');
      // 1.5.0, the roster overhaul (Fox, Dec 2 2026): the sheet's names replace the client's (official titles, famous
      // nicknames), and heroes lords already have take them, their biographies and their stats; a left-out second copy
      // follows the copy that stays (rules.historicHeroes.sameAs), keeping his own portrait.
      const RR = srv.game.hh.roster, hired = { historic: 84, name: 'Alexander the Great old', base: { pol: 1, atk: 1, int: 1 }, leadership: 1, infro: 'old', face: 'images/icon/hero/84.png' };
      const copy = { historic: 19, name: 'john gutenberg', base: { pol: 65, atk: 71, int: 90 }, leadership: 30, infro: 'old', face: 'images/icon/hero/19.png' };
      const ruler = { historic: 146, name: 'Caesar', base: { pol: 95, atk: 75, int: 62 }, leadership: 103, infro: 'old', bound: 1 };
      const syncs = [srv.game.hh.sync(hired), srv.game.hh.sync(copy), srv.game.hh.sync(hired), srv.game.hh.sync(copy)];
      ok(RR.get(84)?.name === 'Alexander the Great' && [...RR.values()].every(h => /^[ -~]+$/.test(h.name)) && RR.get(745)?.name === 'Trung Trac' && RR.get(19) == null && RR.get(332)?.name === 'Johannes Gutenberg' && RR.get(278)?.name === 'Henry II, Holy Roman Emperor'
        && RR.get(146)?.name === 'Julius Caesar' && RR.get(1)?.bio.startsWith('Albert the Great was a German Dominican friar')
        && syncs.join() === 'true,true,false,false' && hired.name === 'Alexander the Great' && hired.base.atk === 101 && hired.leadership === 151 && hired.infro === RR.get(84).bio
        && copy.name === 'Johannes Gutenberg' && copy.base.int === RR.get(332).int && copy.leadership === RR.get(332).ldr && copy.face === 'images/icon/hero/19.png'
        && (srv.game.hh.sync(ruler), ruler.name === 'Julius Caesar' && ruler.infro === RR.get(146).bio && ruler.base.atk === 301),
        'the overhauled roster: the sheet names client heroes (Alexander the Great, Henry II, Holy Roman Emperor), every name in letters a keyboard types (Trung Trac; Fox, Dec 2 2026), and a hired hero takes his new name, biography and stats; a left-out copy (19, john gutenberg) follows the one that stays (332, Johannes Gutenberg), keeping his portrait; a ruler takes his new name and biography and his city\'s ruler stats');
      // The client is told of every hero it doesn't have (the 47 DoA added) or knows by another name or biography.
      const defs = await c.call('common.getItemDefXml', {});
      const toldAll = [...String(defs.itemXml).matchAll(/<itemEum id="([^"]+)"/g)].map(m => m[1]), told = toldAll.filter(id => id !== 'aow.raffle.ticket');
      ok(srv.game.hh.items.length === 737 && told.length === 737 && toldAll.length === 738 && /<itemEum id="aow\.raffle\.ticket" name="Raffle Ticket"/.test(defs.itemXml) && told.includes('hero.taskitem.01') && told.includes('hero.taskitem.84') && told.includes('hero.taskitem.146')
        && /<itemEum id="hero\.taskitem\.84" name="Alexander the Great"/.test(defs.itemXml),
        `the client is told of the 130 heroes added (47 of DoA's and 83 new, Constantine the Great to Sima Yi) and the ${told.length - 130} it knows by another name or biography, (common.getItemDefXml, ${Math.round(String(defs.itemXml).length / 1024)} KB)`);
    }
    {
      // m3.128 (the mod): a sheet can add heroes the client doesn't have (an ID of its own, a Bio, a Sex), replace a
      // client hero's biography, and with sheetDefines be the whole roster under its own names. The client is told
      // of every hero it doesn't know or knows differently, in its own item form.
      const HH = require('../src/game/historicHeroes'), dir = path.join(dataDir, 'hh-sheet-test');
      fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, 'sheet.csv');
      fs.writeFileSync(f, 'ID,Name,Pol,Atk,Int,Ldr,Sex,Bio\n146,Divus Iulius,90,95,91,140,M,"Caesar crossed the Rubicon, ""and"" that was that."\n1001,Boudicca,55,88,70,130,F,Boudicca led the Iceni against Rome.\n,Isaac Newton,60,40,99,70,,\n');
      const A = HH.loadRoster(G.data, [f]), B = HH.loadRoster(G.data, [f], { sheetDefines: true });
      const a146 = A.roster.get(146), a1001 = A.roster.get(1001), b146 = B.roster.get(146), bNewton = [...B.roster.values()].find(h => h.name === 'Isaac Newton');
      const items = HH.heroItems(B.roster), xml = HH.itemXml(items);
      ok(a1001?.name === 'Boudicca' && a1001.female === true && a1001.atk === 88 && a1001.portrait === 'images/icon/hero/1001.png' && a1001.bio.startsWith('Boudicca led')
        && a146.name !== 'Divus Iulius' && a146.bio.startsWith('Caesar crossed the Rubicon, "and"') && a146.atk === 95 && A.roster.size === srv.game.hh.roster.size + 1 + (srv.game.rules.historicHeroes.leaveOut || []).filter(id => A.roster.has(id)).length
        && B.roster.size === 3 && b146.name === 'Divus Iulius' && bNewton?.int === 99
        && items.length === 2 && items.every(i => /^hero\.taskitem\.(146|1001)$/.test(i.id)) && /<itemEum id="hero\.taskitem\.1001" name="Boudicca" itemType="任务"[^>]*iconUrl="images\/icon\/hero\/1001\.png"/.test(xml)
        && xml.includes('&quot;and&quot;'),
        `a sheet adds heroes the client lacks (Boudicca, 1001), replaces biographies, and with sheetDefines is the whole roster (${B.roster.size}); the client is told of ${items.length} items`);
      // The mod branch, when its rules name a hero sheet of its own: the sheet loads, every row becomes a hero, and every
      // hero the client lacks has an ID of its own (1000 and up), a biography and a sex.
      const modRules = path.join(__dirname, '..', 'src', 'data', 'mod-rules.json');
      const mr = fs.existsSync(modRules) ? JSON.parse(fs.readFileSync(modRules, 'utf8')).historicHeroes || {} : {};
      if (mr.sheet && mr.sheet !== 'historic-heroes.csv'){
        const sheet = path.join(__dirname, '..', 'src', 'data', path.basename(mr.sheet));
        const rows = HH.parseCsv(fs.readFileSync(sheet, 'utf8')).length - 1, M = HH.loadRoster(G.data, [sheet], { sheetDefines: !!mr.sheetDefines });
        const added = [...M.roster.values()].filter(h => h.added), ids = [...M.roster.keys()];
        ok(mr.sheetDefines === true && M.unmatched.length === 0 && M.roster.size === rows && added.every(h => h.id >= 1000 && h.bio && typeof h.female === 'boolean')
          && [...M.roster.values()].every(h => [h.pol, h.atk, h.int, h.ldr].every(Number.isFinite) && !h.estimated) && new Set(ids).size === ids.length,
          `the mod's sheet (${path.basename(sheet)}): ${M.roster.size} heroes, ${M.roster.size - added.length} with the client's portraits and ${added.length} new`);
      }
    }
    {
      const ql2 = await c.call('quest.getQuestList', { castleId: castle.id, typeId: 2000000 });
      const am0 = me.items['player.box.gambling.3'] || 0, bg0 = me.items['consume.2.a'] || 0, pop0 = city.pop;
      const claim = await c.call('quest.award', { castleId: castle.id, questId: 2000146 });
      ok(ql2.quests[0]?.isFinish && claim.ok === 1 && me.items['player.box.gambling.3'] === am0 + 1 && me.items['consume.2.a'] === bg0 + 1 && city.pop >= pop0 + 29 && !G.hh.quests(me)[146],
        'capturing Caesar finishes his quest, which pays the live award (an Aries Amulet, Beginner Guidelines, 30 population and some resources)');
      ok(cb.loyalty === 0, 'a captive\'s loyalty is 0, as live');
    }
    heldIn.res.gold = 1000000; me.items['hero.taskitem.146'] = 0;
    const noPortrait = await c.call('hero.tryGetSeizedHero', { castleId: heldIn.id, heroId: ch.id });
    me.items['hero.taskitem.146'] = 1;
    const persuaded = await c.call('hero.tryGetSeizedHero', { castleId: heldIn.id, heroId: ch.id });
    ok(noPortrait.ok < 0 && /portrait/.test(noPortrait.errorMsg) && persuaded.ok === 1 && ch.status === 0 && ch.loyalty === 70 && db.hh[146].status === 'hired' && !me.items['hero.taskitem.146'] && heldIn.res.gold <= 1000000 - 1000 + 100,
      'persuading Caesar (level 1) takes 1,000 gold and his portrait');
    {
      const f = srv.game.quests.state(me).flags;
      ok(f.heroSearch && f.enquire && f.hearsay && f.captureHero && f.captureFamous, 'Hero Search, Enquire Details, accepting the task and winning Caesar over tick the Hero Recruitment quests');
    }
    ch.level = 30; ch.points = 0; ch.added = { pol: 10, atk: 10, int: 10 };   // (levelled up to 30, his points spent)
    me.items['hero.reset.1'] = 3;
    const wash = await c.call('hero.resetPoint', { castleId: heldIn.id, heroId: ch.id });
    ok(wash.ok === 1 && ch.points === 30 && ch.added.pol + ch.added.atk + ch.added.int === 0 && me.items['hero.reset.1'] === 0, 'three Holy Water free Caesar\'s 30 points to place');
    // 1.35.0 (a player, Dec 28 2026: "Would also be nice to have heroes auto-assign attribute points to their focus, for
    // example auto assign to Attack"): Auto-assign, Off to start; chosen, the points waiting go there, then each level's.
    { const H = srv.game.heroes, startOff = H.bean(ch).autoStat === '';
      const bad = await c.call('hero.setAutoStat', { castleId: heldIn.id, heroId: ch.id, stat: 'luck' });
      const on = await c.call('hero.setAutoStat', { castleId: heldIn.id, heroId: ch.id, stat: 'atk' });
      const waitingWent = ch.points === 0 && ch.added.atk === 30 && H.bean(ch).autoStat === 'atk';
      ch.points = 5;   // (as if Holy Water had given some back: they wait)
      const lv = ch.level, ppl = H.pointsPerLevel(ch); ch.exp = H.expToNext(ch.level) + H.expToNext(ch.level + 1); const n = H.autoLevel(ch) || 0;
      if (!n){ ch.exp = H.expToNext(ch.level); H.levelUp(heldIn, ch.id); }
      const gained = (ch.level - lv) * ppl, levelled = ch.added.atk === 30 + gained && ch.points === 5 && gained > 0;
      const off = await c.call('hero.setAutoStat', { castleId: heldIn.id, heroId: ch.id, stat: '' });
      const atkOff = ch.added.atk; ch.exp = H.expToNext(ch.level); if (!H.autoLevel(ch)) H.levelUp(heldIn, ch.id);
      const stays = ch.added.atk === atkOff && ch.points === 5 + ppl && ch.autoStat == null;
      const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      ok(startOff && bad.ok < 0 && on.ok === 1 && waitingWent && levelled && off.ok === 1 && stays && js.includes('J("hero.setAutoStat",{stat:v}') && js.includes('"Auto-assign: "'),
        `a hero's Auto-assign (Off to start): chosen, his waiting points go there, then each level's new points (${gained} over ${ch.level - lv - 1} levels), points given back wait; Off, they wait again`); }
    const ren = await c.call('hero.changeName', { castleId: heldIn.id, heroId: ch.id, newName: 'Bob' });
    ok(ren.ok < 0, 'a historic hero keeps his name');
    // (Caesar rules Rome, rules.historic.rulers, so dismissed he goes back there; any other goes to an NPC city.)
    const rome = [...world.historicEntries()].find(([, x]) => x.name === 'Rome')[0];
    ok((await c.call('hero.fireHero', { castleId: heldIn.id, heroId: ch.id })).ok === 1 && srv.store.db.hh[146].status === 'ruler' && srv.store.db.hh[146].fieldId === rome
      && (G => { const s0 = G.hh.state(2); G.hh.release(2); const r = G.hh.state(2).status === 'free' && G.hh.state(2).fieldId !== s0?.fieldId; return r; })(srv.game),
      'a dismissed historic hero goes back to an NPC city somewhere else, and a Historic City\'s ruler (Caesar) back to rule it');
    // Fox (Oct 23 2026): a barbarian city's hero is randomized daily; conquering the city captures it, and you can
    // then persuade (bribe) the hero to join, or release it.
    {
      const tile = { id: world.idOf(9, 9), type: world.T.NPC, level: 1 }, now = Date.now();
      const days = Array.from({ length: 20 }, (_, i) => G.npc.hero({ ...tile, id: tile.id + i * 7 }, now));
      const next = Array.from({ length: 20 }, (_, i) => G.npc.hero({ ...tile, id: tile.id + i * 7 }, now + 86400000));
      const valley = { id: npcTile + 1, type: world.T.LAKE, level: 3 };
      ok(days.filter((h, i) => h.name !== next[i].name || h.level !== next[i].level).length >= 15 && G.npc.hero(tile, now).name === G.npc.hero(tile, now + 1000).name
        && G.npc.hero(valley, now).name === G.npc.hero(valley, now + 86400000).name, 'an NPC city\'s hero is picked again every day (a valley\'s stays)');
      // Two more level 1 NPC cities near home, with no historic hero.
      const { x: fx, y: fy } = world.xy(city.fieldId), spots = [];
      for (let r = 1; r < 250 && spots.length < 3; r++) for (let dx = -r; dx <= r && spots.length < 3; dx++) for (const dy of [-r, r]){
        const id = world.idOf(((fx + dx) % 800 + 800) % 800, ((fy + dy) % 800 + 800) % 800), t = world.tileAt(srv.store, id);
        if (t.type === world.T.NPC && t.level === 1 && !t.historic && !G.hh.byField.has(id) && !spots.includes(id)) spots.push(id);
      }
      const leader = async () => { const h = { ...G.heroes.makeHero(1, null, new Set(G.heroes.list(city).map(x => x.name))), id: srv.store.id(), status: 0 }; G.heroes.list(city).push(h); return h; };
      const { FEASTING_HALL } = require('../src/game/heroes'), hall = Object.values(city.buildings).find(b => b.typeId === FEASTING_HALL), hallWas = hall.level;
      hall.level = Math.max(hall.level, G.heroes.list(city).length + 4);
      // No free city slot: loyalty stays at 0 and the city isn't taken.
      me.title = me.castles.length - 1;
      db.npc[spots[2]] = { ...G.npc.state(db, world.tileAt(srv.store, spots[2]), Date.now()), loyalty: -1000, hitAt: Date.now() };
      const h5 = G.npc.hero(world.tileAt(srv.store, spots[2]), Date.now()), pr5 = G.heroes.list(city).filter(h => h.status === 4).length;
      const l0 = await leader(), e5 = await hit(spots[2], l0.id), r5 = await lastReport();
      // (1.34.1: the city stays at loyalty 0; 1.34.2: its own hero isn't captured, only a historic hero would be)
      ok(!e5 && !cityAt(spots[2]) && r5?.title === 'Attack Reports' && /isSeize="false" seizeProblem="As an? \w+ you can rule \d+ cit/.test(r5?.content || '')
        && G.heroes.list(city).filter(h => h.status === 4).length === pr5 && !G.heroes.list(city).some(h => h.status === 4 && h.name.startsWith(h5.name))
        && db.npc[spots[2]]?.loyalty === 0, 'without a free city slot the city isn\'t taken: it stays at loyalty 0 and keeps its own hero' + (e5 ? ': ' + e5 : r5 ? ': ' + r5.title : ''));
      me.title = me.castles.length + 3;
      const npcH = G.npc.hero(world.tileAt(srv.store, spots[0]), Date.now());
      db.npc[spots[0]] = { ...G.npc.state(db, world.tileAt(srv.store, spots[0]), Date.now()), loyalty: -1000, hitAt: Date.now() };
      const l1 = await leader(), e3 = await hit(spots[0], l1.id), r3 = await lastReport(), c3 = cityAt(spots[0]);
      const cap = [city, c3].filter(Boolean).flatMap(x => G.heroes.list(x)).find(h => h.status === 4 && (h.name === npcH.name || h.name.startsWith(npcH.name + ' '))), capIn = [city, c3].find(x => x && G.heroes.list(x).includes(cap));
      // (A hero of the same name already in the city makes the captive "Piers 2".)
      ok(!e3 && c3 && cap && (cap.name === npcH.name || cap.name.startsWith(npcH.name + ' ')) && cap.level === npcH.level && new RegExp(`conquered .*; captured ${npcH.name}`).test(r3?.title || '') && (me.reports || []).some(x => x.title === `${cap.name} captured`),
        `conquering an NPC city captures its hero (${npcH.name}, level ${npcH.level}) into a Feasting Hall` + (e3 ? ': ' + e3 : r3 ? ': ' + r3.title : ''));
      const noMayor = await c.call('hero.promoteToChief', { castleId: capIn.id, heroId: cap.id });
      const noArmy = await c.call('army.newArmy', { castleId: capIn.id, newArmyBean: { missionType: 5, heroId: cap.id, targetPoint: spots[1], troops: { lightCavalry: 10 }, resource: {}, restTime: 0 } });
      capIn.res.gold = cap.level * 1000 - 1;
      const poor = await c.call('hero.tryGetSeizedHero', { castleId: capIn.id, heroId: cap.id });
      capIn.res.gold = cap.level * 1000 + 5;
      const won = await c.call('hero.tryGetSeizedHero', { castleId: capIn.id, heroId: cap.id });
      ok(noMayor.ok < 0 && noArmy.ok < 0 && /captive/.test(noMayor.errorMsg) && poor.ok < 0 && won.ok === 1 && cap.status === 0 && capIn.res.gold < 100,
        'a captive can\'t be mayor or lead an army; persuading costs level x 1,000 gold and the hero joins');
      db.npc[spots[1]] = { ...G.npc.state(db, world.tileAt(srv.store, spots[1]), Date.now()), loyalty: -1000, hitAt: Date.now() };
      const l2 = await leader(), e4 = await hit(spots[1], l2.id), c4 = cityAt(spots[1]);
      const cap2 = [city, c4].filter(Boolean).flatMap(x => G.heroes.list(x)).find(h => h.status === 4), cap2In = [city, c4].find(x => x && G.heroes.list(x).includes(cap2));
      const rel = cap2 && await c.call('hero.releaseHero', { castleId: cap2In.id, heroId: cap2.id });
      ok(!e4 && c4 && cap2 && rel.ok === 1 && !G.heroes.list(cap2In).includes(cap2), 'releasing a captive lets it go');
      for (const h of G.heroes.list(city).filter(h => [l0, l1, l2, cap].includes(h))) await c.call('hero.fireHero', { castleId: castle.id, heroId: h.id });
      {
        const lay8 = Object.fromEntries(Object.entries(G.npc.cityLayout({ id: 1, type: world.T.NPC, level: 8 })).map(([k, [t, l]]) => [k, { typeId: t, level: l }]));
        const max8 = G.logic.popMax({ buildings: lay8 });
        ok(max8 === 72050 && Math.round(max8 * 0.9) === 64845, `a conquered level 8 holds 72,050 people (50 plus 20 level 8 Cottages) and comes with 64,845 at 10% tax, as live (got ${max8})`);
      }
      // Fox (Oct 23 2026): a conquered Historic City has Town Hall and Walls 10 and nothing else inside, one of each
      // resource building at its own level, 5,000 of each resource and 50 people.
      {
        let hcT = null; for (let id = 0; id < 640000 && !hcT; id++){ const t = world.tileAt(srv.store, id); if (t.historic?.level === 14) hcT = t; }
        me.title = me.castles.length + 3;
        const why = A.cantConquer(me, hcT), army = { troops: { archer: 777 }, loot: { gold: 100 } };
        const flag14 = !!G.quests.state(me).flags.captureHC14;
        const won = A.conquer(army, me, city, null, hcT, G.npc.state(db, hcT, Date.now()), {}, null, Date.now()), h = won.castle;
        // Fox (Nov 24 2026): Acquire Historic City, one quest a level (12, 14, 16, 18), a Legendary Ring each.
        const ringQ = [690, 691, 692, 693].map(id => G.quests.defs.get(id));
        ok(!flag14 && G.quests.state(me).flags.captureHC14 === true && ringQ.every((d, i) => d && d.reward.items['hero.gen.npc2'] === 1 && d.targets[0].key === `captureHC${[12, 14, 16, 18][i]}`)
          && ringQ.every(d => d.typeId === ringQ[0].typeId && d.text?.description && d.text.manual) && /Atlantis/.test(ringQ[3].text.description) && ringQ[2].name === 'Acquire Historic City (Level 16)',
          'capturing a level 14 Historic City completes its Acquire Historic City quest; one for each of 12, 14, 16 and 18, a Legendary Ring each');
        // Acquire Capital City asks for a barbarian (or Historic) city taken, and says so (Fox, Dec 1 2026: it showed the
        // category's "Conquer a flat and found a second city.").
        { const d = G.quests.defs.get(547), qb = G.quests.questBean(me, city, d, Date.now());
          ok(qb.name === 'Acquire Capital City' && /barbarian city/.test(qb.description) && !/Conquer a flat/.test(qb.description) && /No Capture/.test(qb.manual) && /flat doesn't count/.test(qb.manual)
            && qb.targets[0].name === 'Conquer a barbarian city' && qb.targets[0].finished && qb.isFinish,
            'Acquire Capital City has its own description and guide (a barbarian city taken, not a flat), and a Historic City taken completes it');
          const sc = G.quests.questBean(me, city, G.quests.defs.get(625), Date.now());
          ok(/Atlantis/.test(sc.description) && /0,0/.test(sc.manual) && !/Conquer a flat/.test(sc.description), 'Scout the capital city has its own description and guide too'); }
        const bean = G.mapBean({ player: me }, world.tileAt(srv.store, hcT.id)), inside = Object.keys(h.buildings).filter(k => +k >= 0 && +k < 1000);
        h.buildings[5] = { ...h.buildings['-1'], typeId: 29, level: 10 };   // the Rally Spot its lord builds
        const NC = G.rules.npcConquest; NC.historicRallySpot = true;
        const withRally = G.npc.cityLayout(hcT)[11]; NC.historicRallySpot = false;
        ok(!why && h.name === hcT.historic.name && h.powerLevel === 2 && bean.powerLevel === 2 && bean.name === hcT.historic.name
          && h.buildings['-1'].level === 10 && h.buildings['-2'].level === 10 && inside.length === 0
          && [[1001, 7], [1002, 4], [1003, 5], [1004, 6]].every(([k, t]) => h.buildings[k]?.typeId === t && h.buildings[k].level === 14) && !h.buildings[1005]
          && h.res.food === 5000 && h.res.gold === 5100 && h.pop === 50 && h.troops.archer === 777 && A.troopLimit(h, me) === 150000
          && withRally?.[0] === 29 && withRally[1] === 14,
          `a conquered level 14 Historic City keeps its name (${h.name}) and Town power level, has Town Hall and Walls 10 and nothing else inside, one of each resource building at 14, 5,000 of each resource and 50 people (Fox's live capture); a level 10 Rally Spot there sends 1.5 times as many troops; historicRallySpot gives one at 14 on plot 11`);
        const farm14 = G.logic.checkOut(h, me, h.buildings[1001]), rally10 = G.logic.checkOut(h, me, h.buildings[5]);
        h.buildings[1001].level = 13; const farm13 = G.logic.checkOut(h, me, h.buildings[1001]); h.buildings[1001].level = 14;
        ok(farm14.ok === -57 && rally10.ok === -57 && farm13.ok === 1 && farm13.conditionBean.food === G.logic.condition(h, me, 7, 14).food,
          'in a level 14 Historic City a Farm goes from 13 to 14 but no further, and the Rally Spot stops at 10 (live)');
        // 1.18.7 (Fox, Dec 18 2026: the march window showed this city's limit as 156,250 where the server sends 150,000):
        // the castle bean carries marchFactor and the march window works the limit from it as the server does.
        {
          const pubM = path.join(__dirname, '..', 'public'), jsM = fs.readFileSync(path.join(pubM, 'assets', fs.readFileSync(path.join(pubM, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
          const src = jsM.match(/De=Number\(i==null\?void 0:i\.marchFactor\)[^;]*?\*\(z\?10:1\)/)?.[0];
          const shown = src ? new Function('i', 'n', 'F', 'z', `let De,Le;${src};return Le`) : () => NaN;
          const cb = G.beans.castle(h, me), off = [], plWas = h.powerLevel, rallyWas = h.buildings[5].level;
          for (const pl of [0, 1, 2, 3, 4]) for (const L of [1, 5, 10, 12]){
            h.powerLevel = pl; h.buildings[5].level = L;
            const b = G.beans.castle(h, me), lim = A.troopLimit(h, me), withE = A.troopLimit(h, me, true);
            for (const [F, z, want] of [[false, false, lim], [true, false, withE], [false, true, lim * 10], [true, true, withE * 10]]){
              const got = shown(b, L, F, z); if (got !== want) off.push(`power ${pl} rally ${L}${F ? ' ensign' : ''}${z ? ' banner' : ''}: ${got} for ${want}`);
            }
          }
          h.powerLevel = plWas; h.buildings[5].level = rallyWas;
          const oldServer = shown({ powerlevel: 2 }, 10, false, false);   // (a castle bean without marchFactor: the server's table)
          // 1.18.8 (Fox, Dec 18 2026: "Camp time should also change the one-way time displayed"): One-way Time is the march
          // plus the camp (or the wait for an Arrive at time), as Arrival (server) already counted; the split is its tooltip.
          ok(jsM.includes('children:Nt.ms>0?It((Nt.ms+wm)/1e3):"—"') && jsM.includes('marching + ${It(wm/1e3)}') && jsM.includes('bm=Nt.ms>0&&!(D==="arrive"&&te&&!Kn)?c+Nt.ms+wm:null'),
            "the march window's One-way Time takes the camp time in, as its Arrival (server) does, with the march and the camp in its tooltip (patch-oneway-camp.py)");
          // 1.19.6 (Fox, Dec 20 2026: the valley flag "should display for every city you own since valleys are shared"):
          // the map asks for every valley the lord holds (field.getCastleFieldInfo with all), not just this city's.
          { const mine = await c.call('field.getCastleFieldInfo', { castleId: castle.id, all: true });
            ok(jsM.includes('H("field.getCastleFieldInfo",{castleId:Y,all:!0});if(!G(ie))return;const ue=new Set;') && mine.ok === 1 && Array.isArray(mine.fields),
              "the world map flags the valleys of all the lord's cities, not just the one he is looking from (patch-map-valley-flags.py)"); }
          // 1.20.1 (Fox, Dec 21 2026: "guild application menu should show UTC, not raw unix time"): the Alliance window's
          // applications and invitations show inviteTime (a number, protocol.json) as a UTC date and time.
          { const i0 = jsM.indexOf('function aowUtc('), fmt = i0 < 0 ? () => '' : new Function(jsM.slice(i0, jsM.indexOf('}function aowLv1(', i0) + 1) + ';return aowUtc')();
            ok(fmt(1797793006429) === '2026-12-20 18:56 UTC' && fmt('2026-12-20 18:56:00') === '2026-12-20 18:56:00' && jsM.includes('children:aowUtc(c.inviteTime)') && jsM.includes('children:aowUtc(d.inviteTime)')
              && jsM.includes('children:aowUtc(o.time)') && jsM.includes('children:aowUtc(h.time)'),   // (1.20.2: its Events and War Reports too)
              `the Alliance window shows when lords applied or were invited, its events and its war reports in UTC (${fmt(1797793006429)}), not as Unix milliseconds (patch-alliance-utc.py, patch-alliance-utc2.py)`); }
          ok(!off.length && cb.marchFactor === 1.5 && shown(cb, 10, false, false) === 150000 && oldServer === 150000,
            `the march window shows this Historic City's march limit as the server's ${A.troopLimit(h, me).toLocaleString('en-US')} (it showed 156,250), from the castle bean's marchFactor (${cb.marchFactor}), and agrees with the server for every power level, Rally Spot level, War Ensign and Stygandr's Banner${off.length ? ' (off: ' + off.slice(0, 4).join('; ') + ')' : ''}`);
        }
        // Fox (Nov 24 2026): Poseidon rules Atlantis, and each capital the hero most associated with it
        // (rules.historic.rulers). He leads its defence with the city's own hero numbers and is out of the barbarian
        // cities and the Inn's rumours. "lock them to their city. They cannot be reinforced to another city, and they
        // cannot be captured. They can be marched. Whomever owns the city gets to use them from the city. Also let's
        // make their base stats 99 and their leadership base 150."
        {
          const HH = G.hh, at = name => [...world.historicEntries()].find(([, x]) => x.name === name)?.[0];
          const paris = at('Paris'), atl = at('Atlantis'), nap = [...HH.roster.values()].find(h => h.name === 'Napoleon Bonaparte');
          const rulers = Object.keys(HH.rulers()).length, pos = HH.rulerAt(atl)?.name, napRules = HH.rulerAt(paris)?.id === nap.id;
          const pT = world.tileAt(srv.store, paris), base = G.npc.state(db, pT, Date.now()).ruler, led = HH.asRuler(paris, base);
          const notWild = !HH.free().some(h => h.id === nap.id) && HH.search(me, 'Napoleon').filter(b => b.npcid === nap.id).every(b => /rules a Historic City/.test(b.introduce2));   // (1.19.2: the Inn finds him, as Paris's ruler)
          const lord = G.createPlayer({ name: 'Ruletaker' }, { userName: 'Ruletaker' }), home = G.castlesOf(lord)[0];
          const won = A.conquer({ troops: { archer: 50 }, loot: {} }, lord, home, null, pT, G.npc.state(db, pT, Date.now()), {}, null, Date.now());
          const P = won.castle, him = G.heroes.list(P).find(h => h.historic === nap.id);
          const joined = him && him.status === 0 && him.bound === paris && him.level === 1 && him.points === 0 && him.base.pol === 301 && him.base.atk === 301 && him.base.int === 301
            && G.heroes.leadership(him) === 301 && him.loyalty === 100 && HH.state(nap.id).status === 'bound' && won.captive === null && G.heroes.vacancies(P) === G.heroes.hallSize(P);
          // He marches out (attack) but can't be sent to stay in another city, or dismissed.
          P.troops = { archer: 100 }; P.buildings[5] = { typeId: 29, level: 10 };   // (a Rally Spot to send from)
          const send = A.send(P, lord, { missionType: 2, heroId: him.id, targetPoint: home.fieldId, troops: { archer: 10 }, resource: {}, restTime: 0 }, Date.now());
          const fire = G.heroes.fire(P, him.id);
          // Another lord takes Paris: Napoleon serves him there, not as a prisoner.
          him.level = 50; him.added = { pol: 0, atk: 50, int: 0 }; him.points = 0;   // (levelled up by his lord)
          const lord2 = G.createPlayer({ name: 'Ruletaker2' }, { userName: 'Ruletaker2' }), home2 = G.castlesOf(lord2)[0];
          const took = A.takeCity({ troops: { archer: 5 }, loot: null, carry: {} }, lord2, home2, null, P, lord, Date.now());
          const stays = G.heroes.list(P).includes(him) && P.playerId === lord2.id && him.status === 0 && took.captives.every(h => h !== him) && him.level === 50 && him.added.atk === 50;
          G.abandonCastle(lord2, P);
          const back = HH.rulerAt(paris)?.id === nap.id;
          const won2 = A.conquer({ troops: { archer: 50 }, loot: {} }, lord, home, null, pT, G.npc.state(db, pT, Date.now()), {}, null, Date.now());
          // Fox (Nov 25 2026): a Historic City taken is announced to the whole server, from the NPCs or from a lord.
          const sysWas = [], pushWas = G.push; G.push = (to, cmd, data) => { if (cmd === 'server.SystemInfoMsg') sysWas.push(data.msg); return pushWas.call(G, to, cmd, data); };
          A.announceCapture(lord, won2); A.announceCapture(lord2, took); A.announceCapture(lord, { castle: home });   // (conquestReports calls it)
          G.push = pushWas;
          const newsHc = (G.db.newsboard || []).slice(-2).map(x => x.msg);
          const hcSaid = newsHc.length === 2 && /^Ruletaker has captured the Historic City Paris\(\d+,\d+\)!$/.test(newsHc[0]) && /^Ruletaker2 has captured the Historic City Paris\(\d+,\d+\) from Ruletaker!$/.test(newsHc[1])
            && sysWas.length === 2 * G.online.size;
          const again = G.heroes.list(won2.castle).find(h => h.historic === nap.id);
          G.abandonCastle(lord, won2.castle);
          // A lord's own copy of a ruler (hired before he ruled, not bound to the city) keeps the sheet's stats (Fox, Dec 2 2026).
          const copy = { historic: nap.id, name: nap.name, base: { pol: 1, atk: 1, int: 1 }, leadership: 1 }; HH.sync(copy);
          const copyKept = copy.base.atk === nap.atk && copy.base.pol === nap.pol && copy.leadership === nap.ldr && nap.atk !== 301;
          const json = (await get('/heroes.json')).body.toString(), poseidon = JSON.parse(json).find(h => h.name === 'Poseidon');
          ok(hcSaid && rulers === 145 && pos === 'Poseidon' && napRules && led.name === 'Napoleon Bonaparte' && led.attack === base.attack && led.intelligence === base.intelligence && led.face === nap.portrait
            && notWild && joined && Array.isArray(send) && /bound to Paris/.test(send[1]) && Array.isArray(fire) && /can't be dismissed/.test(fire[1]) && stays && back && again?.level === 1
            && poseidon.attack === 351 && poseidon.politics === 351 && poseidon.intelligence === 351 && poseidon.leadership === 351
            && JSON.parse(json).find(h => h.name === 'Julius Caesar').attack === 301 && JSON.parse(json).find(h => h.name === 'Julius Caesar').leadership === 301
            && copyKept,
            `Historic City captures are announced to everyone ("${newsHc.join('" / "')}"); Historic City rulers: Poseidon in Atlantis, 16 capitals (Napoleon in Paris) and 128 level 14s, leading with the city's own hero numbers (${base.attack} attack) under their names, out of the barbarian cities; whoever takes Paris from the NPCs gets Napoleon there at level 1 (301 in each stat and leadership; 1.32.0), bound to it: no reinforcing ("${send?.[1]}"), no dismissing, never a prisoner; Poseidon 351 in each stat and leadership; a lord's own copy of a ruler keeps the sheet's stats; another lord taking Paris gets him as he is (level 50); given up, he rules Paris again, and the next taker gets him at level 1`);
          // 1.18.9 (Fox, Dec 18 2026: "allow a toggle on the heroes webpage to select male or female heroes"): /heroes.json
          // says which are female (the roster's Sex column) and /heroes has an All / Male / Female toggle.
          const all = JSON.parse(json), fem = all.filter(h => h.female === true), page = (await get('/heroes')).body.toString();
          ok(all.every(h => typeof h.female === 'boolean') && fem.length === [...HH.roster.values()].filter(h => h.female).length && fem.length > 50
            && fem.some(h => h.name === 'Cleopatra') && !fem.some(h => h.name === 'Julius Caesar')
            && ['all', 'm', 'f'].every(k => page.includes(`data-sex="${k}"`)) && page.includes("!!h.female === (sex === 'f')"),
            `/heroes has an All / Male / Female toggle, from /heroes.json's female (${fem.length} of ${all.length} heroes, Cleopatra among them)`);
        }
        // Fox (Oct 29 2026): taking a level 8 NPC city didn't finish the Queen's "Conquer a level 8 NPC city".
        const qs = G.quests.state(me), rec = qs.max.npcCity, q8 = G.quests.check(me, city, { kind: 'npcCity', level: 8 }, Date.now());
        delete qs.max.npcCity; const held = G.quests.check(me, city, { kind: 'npcCity', level: 10 }, Date.now()); qs.max.npcCity = rec;
        ok(rec === 10 && q8.cur >= 8 && held.cur === 10, `conquering an NPC city counts for the Queen's NPC city quests (recorded ${rec}), and so does an NPC city already held (${held.cur})`);
      }
      hall.level = hallWas;
      delete db.npc[spots[2]];
    }
    // Put things back for the tests below: one city again, the old title.
    for (const id of me.castles.filter(id => !citiesWas.includes(id))){ const x = db.castles[id]; delete db.tiles[x.fieldId]; delete db.castles[id]; }
    me.castles = [...citiesWas]; me.title = titleWas;
    if (heroObj && !G.heroes.find(city, heroObj.id)){ heroObj.status = 0; G.heroes.list(city).push(heroObj); }
    await new Promise(res => setTimeout(res, 200)); c.inbox = c.inbox.filter(m => m.cmd !== 'server.CastleUpdate');   // the conquered cities' updates
    city.troops.lightCavalry = 0;
    const rehire = await c.call('hero.getHerosListFromTavern', { castleId: castle.id });
    if (rehire.heros.length) await c.call('hero.hireHero', { castleId: castle.id, heroName: rehire.heros[0].name });

    // ---------- wall defenses ----------
    // (The Walls were set up at level 1 with the Town Hall 3 requirements above.)
    ok(srv.store.db.castles[castle.id].buildings['-2']?.typeId === 32, 'the city has its Walls');
    const fl = await c.call('fortifications.getFortificationsProduceList', { castleId: castle.id });
    ok(fl.fortList.length === 5 && fl.fortList.find(f => f.typeId === 14).permition && !fl.fortList.find(f => f.typeId === 16).permition, 'traps are open at Walls 1, archer\'s towers are not');
    const fq0 = await c.call('fortifications.getProduceQueue', { castleId: castle.id });
    ok(fq0.allProduceQueue.length === 1 && fq0.allProduceQueue[0].allProduceQueue.length === 0, 'the empty Walls queue still has its one entry');
    ok((await c.call('fortifications.produceWallProtect', { castleId: castle.id, wallProtectType: 14, num: 50 })).ok === 1, 'build 50 traps');
    const busyWalls = await c.call('fortifications.produceWallProtect', { castleId: castle.id, wallProtectType: 14, num: 5 });
    ok(busyWalls.ok === -51, 'level 1 Walls queue one batch at a time');
    const fu = (await c.wait('server.FortificationsUpdate', 8000, d => d.fortification.trap === 50)).data;
    ok(fu.fortification.trap === 50, 'the traps are finished');
    const tooMany = await c.call('fortifications.produceWallProtect', { castleId: castle.id, wallProtectType: 14, num: 5000 });
    ok(tooMany.ok < 0 && /room on the Walls/.test(tooMany.errorMsg), 'the Walls\' space limit is enforced');

    // ---------- items ----------
    {
      const G = srv.game, give = (id, n = 1) => { me.items[id] = (me.items[id] || 0) + n; };
      const fx0 = city.fieldId % 800, fy0 = Math.floor(city.fieldId / 800);
      // Advanced City Teleporter: to an empty flat a few tiles away.
      let dest = null;
      for (let r = 3; r < 30 && !dest; r++) for (let dx = -r; dx <= r && !dest; dx++){
        const id = world.idOf(fx0 + dx, fy0 + r), t = world.tileAt(srv.store, id);
        if (t.type === world.T.FLAT && !srv.store.db.tiles[id] && !t.historic) dest = id;
      }
      const noItem = await c.call('city.advMoveCastle', { castleId: castle.id, targetId: dest });
      ok(noItem.ok < 0 && /Adv City Teleporter/.test(noItem.errorMsg), 'teleporting without an Adv City Teleporter is refused');
      give('player.more.castle.1.a', 2);
      let npcSpot = null;
      for (let r = 1; r < 40 && !npcSpot; r++) for (let dx = -r; dx <= r && !npcSpot; dx++){ const id = world.idOf(fx0 + dx, fy0 - r), t = world.tileAt(srv.store, id); if (t.type === world.T.NPC && !t.historic) npcSpot = id; }
      const onNpc = await c.call('city.advMoveCastle', { castleId: castle.id, targetId: npcSpot });
      ok(onNpc.ok < 0 && /flat/.test(onNpc.errorMsg) && me.items['player.more.castle.1.a'] === 2, 'an Adv City Teleporter only lands on an empty flat, and is kept on a refusal');
      const oldField = city.fieldId;
      // (a valley it holds stays its own: Fox, Dec 4 2026: "Do valleys owned by a city become unowned when that city is
      // teleported? If so, they should be kept")
      const { VALLEY_RES: VR } = require('../src/game/armies');
      let keptV = null;
      for (let r = 2; r < 30 && keptV == null; r++) for (let dx = -r; dx <= r && keptV == null; dx++){ const id = world.idOf(fx0 + dx, fy0 - r), t = world.tileAt(srv.store, id); if (VR[t.type] && !srv.store.db.tiles[id]) keptV = id; }
      const tookV = keptV != null && G.armies.capture(city, world.tileAt(srv.store, keptV), Date.now());
      c.send('city.advMoveCastle', { castleId: castle.id, targetId: dest });
      const cu = (await c.wait('server.CastleUpdate', 4000, d => d.updateType === 2)).data;
      const mv = (await c.wait('city.advMoveCastle')).data;
      ok(mv.ok === 1 && cu.updateType === 2 && cu.castleBean.fieldId === dest && city.fieldId === dest && !srv.store.db.tiles[oldField] && srv.store.db.tiles[dest]?.castleId === city.id
        && me.items['player.more.castle.1.a'] === 1, 'the Adv City Teleporter moves the city and the client is told its new place');
      ok(tookV && city.valleys.includes(keptV) && srv.store.db.tiles[keptV]?.ownerCastle === city.id, 'a teleported city keeps its valleys');
      { // Fox (Dec 12 2026): "I moved my city to a different location and now i'm trying to move it back": a spot that
        // wasn't a flat before the city stood there is a saved flat once it leaves, and the teleport refused any saved
        // tile. A saved flat is empty unless a city holds it (or a raised barbarian city stands there).
        const home = city.fieldId, editWas = G.db.tileEdits?.[home];
        (G.db.tileEdits || (G.db.tileEdits = {}))[home] = { type: world.T.FOREST, level: 5 };   // (the spot was a forest)
        let away = null;
        for (let r = 3; r < 30 && away == null; r++) for (let dx = -r; dx <= r && away == null; dx++){ const id = world.idOf(fx0 + dx, fy0 + r + 1), t = world.tileAt(srv.store, id); if (t.type === world.T.FLAT && !srv.store.db.tiles[id] && !t.historic && id !== home) away = id; }
        give('player.more.castle.1.a', 2);
        const out = await c.call('city.advMoveCastle', { castleId: castle.id, targetId: away }), left = { ...srv.store.db.tiles[home] };
        const back = await c.call('city.advMoveCastle', { castleId: castle.id, targetId: home });
        if (editWas) G.db.tileEdits[home] = editWas; else delete G.db.tileEdits[home];
        // (a flat a city holds as its land, or one with a raised barbarian city, is still refused; an army's hold is not)
        const probe = away, saved = srv.store.db.tiles[probe];
        srv.store.db.tiles[probe] = { type: world.T.FLAT, level: 3, ownerCastle: 12345 }; const owned = G.landError(probe);
        srv.store.db.tiles[probe] = { type: world.T.FLAT, level: 3, hold: { since: 1, day: 1 } }; const heldForArmy = G.landError(probe);
        if (saved) srv.store.db.tiles[probe] = saved; else delete srv.store.db.tiles[probe];
        ok(out.ok === 1 && left.type === world.T.FLAT && !left.castleId && back.ok === 1 && city.fieldId === home && srv.store.db.tiles[home]?.castleId === city.id
          && /empty flat/.test(owned || '') && heldForArmy === null && me.items['player.more.castle.1.a'] === 1,
          `a city can teleport back to the spot it left, also when that spot wasn't a flat before (it's a saved flat, level ${left.level}); a flat a city holds is still refused`);
      }
      // The Town Hall's Fields tab lists every valley the lord holds, from any of his cities (Fox, Dec 4 2026: "since
      // valleys are shared, each city should be able to see all valleys owned in the fields tab in the town hall").
      if (tookV){
        const other = G.createCastle(me, { name: 'Fields Elsewhere' }), own = await c.call('field.getCastleFieldInfo', { castleId: other.id }), all = await c.call('field.getCastleFieldInfo', { castleId: other.id, all: 1 });
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(own.ok === 1 && own.fields.length === 0 && all.ok === 1 && all.fields.some(f => f.id === keptV && f.castleId === city.id && f.castleName === city.name)
          && all.valleysHeld === G.armies.valleysHeld(me) && all.valleyCap === G.armies.valleyCap(me) && js.includes('H("field.getCastleFieldInfo",{castleId:e==null?void 0:e.id,all:1})') && js.includes('t.jsx("th",{children:"City"})'),
          `another city's Fields tab lists the lord's valleys in all his cities, with the city holding each, and how many he holds of how many he may (${all.valleysHeld} of ${all.valleyCap})`);
        G.abandonCastle(me, other, Date.now());
      }
      if (tookV) G.armies.giveUp(city, keptV);
      give('consume.move.1');
      const rnd = await c.call('city.moveCastle', { castleId: castle.id, zoneId: 5 });
      ok(rnd.ok === 1 && world.zoneOf(city.fieldId) === 5 && !me.items['consume.move.1'], 'the City Teleporter lands somewhere in the chosen region');
      const back = await c.call('city.advMoveCastle', { castleId: castle.id, targetId: dest });
      ok(back.ok === 1 && city.fieldId === dest, 'and the city can be moved back');
      // War Teleporter: onto a barbarian city (Fox), which is gone; the spot left behind is a flat again.
      give('player.more.castle.1.c', 2);
      // (a wild historic hero in that barbarian city, whom this lord has enquired about)
      const HH = G.hh, hhId = [...HH.byField.values()][0], hhWas = HH.state(hhId).fieldId, hhAlloc = JSON.stringify(HH.state(hhId).alloc);
      HH.byField.delete(hhWas); HH.db.hh[hhId].fieldId = npcSpot; HH.byField.set(npcSpot, hhId); me.hhKnown = { ...(me.hhKnown || {}), [hhId]: true };
      const ontoFlat = await c.call('city.WarMoveCastle', { castleId: castle.id, targetId: oldField });
      const war = await c.call('city.WarMoveCastle', { castleId: castle.id, targetId: npcSpot });
      const landed = city.fieldId === npcSpot && srv.store.db.tiles[npcSpot]?.castleId === city.id;
      const hhNow = HH.state(hhId);
      ok(hhNow.status === 'free' && hhNow.fieldId != null && hhNow.fieldId !== npcSpot && HH.isNpcCity(hhNow.fieldId) && HH.byField.get(hhNow.fieldId) === hhId
        && !HH.byField.has(npcSpot) && HH.at(npcSpot) == null && HH.at(hhNow.fieldId)?.id === hhId && JSON.stringify(hhNow.alloc) === hhAlloc && !me.hhKnown[hhId],
        'a War Teleporter landing on a historic hero\'s barbarian city sends him to another barbarian city at once, with his points; Enquire Details about him goes (Fox)');
      // (and one a War Teleporter left under a lord's city before moves at startup, with his points)
      {
        const st = HH.state(hhId), was2 = st.fieldId; HH.byField.delete(was2); st.fieldId = npcSpot; HH.byField.set(npcSpot, hhId); me.hhKnown[hhId] = true;
        HH.seed(); const st2 = HH.state(hhId);
        ok(st2.fieldId !== npcSpot && HH.isNpcCity(st2.fieldId) && JSON.stringify(st2.alloc) === hhAlloc && !me.hhKnown[hhId],
          'a historic hero still under a lord\'s city moves to a barbarian city at startup, with his points');
      }
      give('player.more.castle.1.a');
      const back2 = await c.call('city.advMoveCastle', { castleId: castle.id, targetId: dest });
      const leftTile = world.tileAt(srv.store, npcSpot);
      ok(ontoFlat.ok < 0 && /barbarian city/.test(ontoFlat.errorMsg) && war.ok === 1 && landed && back2.ok === 1 && leftTile.type === world.T.FLAT,
        'a War Teleporter lands on a barbarian city, which is gone (Fox), and refuses anything else');
      // A Historic City never moves (Fox, Nov 27 2026), whatever the teleporter, and keeps the item; one a teleporter
      // had moved before 0.1.68 goes back onto a free Historic City spot of its size at startup.
      {
        const was = city.powerLevel, at = city.fieldId, items0 = ['player.more.castle.1.a', 'consume.move.1', 'player.more.castle.1.c'].map(id => (give(id), me.items[id]));
        city.powerLevel = 2;   // (as if this city were a level 14 Historic City a lord holds)
        const tries = [await c.call('city.advMoveCastle', { castleId: castle.id, targetId: oldField }), await c.call('city.moveCastle', { castleId: castle.id, zoneId: -1 }),
          await c.call('city.WarMoveCastle', { castleId: castle.id, targetId: oldField })];
        const kept = ['player.more.castle.1.a', 'consume.move.1', 'player.more.castle.1.c'].every((id, i) => me.items[id] === items0[i]);
        ok(tries.every(r => r.ok < 0 && /Historic City/.test(r.errorMsg)) && city.fieldId === at && kept,
          `a Historic City can't be teleported, by any teleporter, and the item is kept ("${tries[0].errorMsg}")`);
        const put = G.returnMovedHistoric(), hc = world.historicAt(city.fieldId);
        ok(put.includes(city) && hc && hc.powerLevel === 2 && srv.store.db.tiles[city.fieldId]?.castleId === city.id && !srv.store.db.tiles[at],
          `a Historic City moved before goes back onto a Historic City's spot of its size at startup (${hc ? `${String(hc.name).trim()}, ${hc.x},${hc.y}` : 'none'}), and its old spot is a flat again`);
        // (and back as it was, for the checks after)
        delete srv.store.db.tiles[city.fieldId]; srv.store.db.tiles[at] = { type: world.T.CASTLE, level: 1, castleId: city.id, playerId: me.id };
        city.fieldId = at; if (was === undefined) delete city.powerLevel; else city.powerLevel = was;
        for (const id of ['player.more.castle.1.a', 'consume.move.1', 'player.more.castle.1.c']) me.items[id] -= 1;
      }

      // Wheel of Fortune.
      give('player.box.gambling.3', 1);
      const spin = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.gambling.3', num: 1 });
      const won = spin.itemBeans?.[0], board = spin.gamblingItemsBeans || [];
      const paidOut = /^player\.box\.gambling\.(food|wood|stone|iron|gold|medal\.10)$/.test(won?.id) ? !me.items[won.id] : me.items[won.id] >= won.count;
      // (the Aries Amulet's board is one of its prize tables: Fox, Dec 1 2026)
      const ariesTables = G.itemUse.tableOdds(G.rules.amulets['player.box.gambling.3']), keyOf = t => `${t.id}*${t.count}`;
      const oneTable = ariesTables.some(t => board.every(b => t.prizes.some(x => keyOf(x) === keyOf(b))));
      ok(spin.ok === 1 && board.length === 24 && board.filter(b => b.kind === 1).length === 1 && board.some(b => b.id === won.id && b.count === won.count) && paidOut && oneTable,
        `an Aries Amulet spins the Wheel of Fortune: 24 prizes from one of its tables, and one paid out (${won && G.data.items[won.id]?.name} x${won?.count})`);
      G.itemUse.watchAt.clear();
      {
        // The amulets with their own prizes (rules.amulets; Fox, Nov 29 2026): each spins the wheel with only its prizes on
        // the board, and pays one (resources to the city, as the wheel's are). The Aries wheel has no Bronze Key.
        const spinOf = async id => { give(id, 1); const f0 = { ...city.res }, i0 = { ...me.items }, r = await c.call('shop.useGoods', { castleId: castle.id, itemId: id, num: 1 }); return { r, f0, i0 }; };
        const v = await spinOf('player.box.gambling.8'), vw = v.r.itemBeans?.[0], vb = v.r.gamblingItemsBeans || [];
        const vPaid = Math.round(city.res.food - v.f0.food);
        const a = await spinOf('player.box.gambling.1'), aw = a.r.itemBeans?.[0], ab = a.r.gamblingItemsBeans || [];
        const p2 = await spinOf('player.box.gambling.2'), pw2 = p2.r.itemBeans?.[0], pb = p2.r.gamblingItemsBeans || [];
        const GUIDE = ['consume.2.a', 'consume.2.b', 'consume.2.b.1', 'consume.2.c', 'consume.2.c.1', 'consume.2.d'];
        const tb = []; for (let i = 0; i < 40; i++) tb.push(...G.itemUse.amuletSpin(G.rules.amulets['player.box.gambling.4']).board);
        let key = 0; for (let i = 0; i < 300; i++) if (G.itemUse.spin().board.some(t => t.id === 'consume.key.1')) key++;
        // Boards fill the client's places exactly (1 grand prize, 3 middles, 4 corners, 16 others), so no tile is blank
        // and the prize won is always on the board (Fox, Nov 29 2026: four blank tiles).
        const kinds = b => [1, 2, 3, 4].map(k => b.filter(t => t.kind === k).length).join();
        let shapes = true; for (let i = 0; i < 100; i++){ const x = G.itemUse.spin(), y = G.itemUse.amuletSpin(G.rules.amulets['player.box.gambling.1']); shapes = shapes && kinds(x.board) === '1,3,4,16' && kinds(y.board) === '1,3,4,16' && x.board.includes(x.won) && y.board.includes(y.won); }
        ok(shapes, 'every wheel board has 1 grand prize, 3 middle, 4 corner and 16 other tiles, the prize won among them');
        ok(v.r.ok === 1 && vb.length === 24 && vb.every(t => t.id === 'player.box.gambling.food' && (t.count % 20000 === 0 && t.count >= 20000 && t.count <= 100000 || t.count === 100001)) && vw?.id === 'player.box.gambling.food' && Math.abs(vPaid - vw.count) <= 5
          && a.r.ok === 1 && ab.length === 24 && ab.every(t => /^player\.box\.gambling\.(food|wood|stone|iron|gold)$/.test(t.id) && t.count <= 100001) && new Set(ab.map(t => t.id)).size === 5
          && p2.r.ok === 1 && pb.every(t => GUIDE.includes(t.id) && t.count === 1) && GUIDE.includes(pw2?.id) && (me.items[pw2.id] || 0) === (p2.i0[pw2.id] || 0) + 1
          && tb.every(t => [100000, 150000, 200000, 250000, 250001].includes(t.count)) && key === 0
          && /20,000, 40,000, 60,000, 80,000 or 100,000 food, or the 100,001 jackpot \(4%\)\. Found in battles won at lakes and grasslands\./.test(G.data.items['player.box.gambling.8'].desc),
          `the Virgo, Aquarius, Taurus and Pisces Amulets spin their own prizes (Virgo: ${vw?.count} food; Pisces: ${pw2 && G.data.items[pw2.id]?.name}); the shared wheel never offers a Bronze Key`);
        // Aquarius and Taurus, the amulets of any resource, give gold too (Fox, Nov 29 2026), paid to the city as the
        // wheel's gold is. Aquarius has 25 prizes for 24 tiles: the board shows the one won and 23 of the others.
        const goldOf = id => { give(id, 1); const g0 = city.res.gold, out = G.itemUse.use(me, city, id, Date.now(), () => 0.999); return { out, paid: Math.round(city.res.gold - g0) }; };
        const aq = goldOf('player.box.gambling.1'), ta = goldOf('player.box.gambling.4');
        let aqGold = 0, taGold = 0, onBoard = true;
        for (let i = 0; i < 400; i++){
          const x = G.itemUse.amuletSpin(G.rules.amulets['player.box.gambling.1']), y = G.itemUse.amuletSpin(G.rules.amulets['player.box.gambling.4']);
          aqGold += x.won.id === 'player.box.gambling.gold'; taGold += y.won.id === 'player.box.gambling.gold';
          onBoard = onBoard && x.board.length === 24 && y.board.length === 24 && x.board.includes(x.won) && y.board.includes(y.won) && x.board.some(t => t.id === 'player.box.gambling.gold');
        }
        ok(aq.paid === 100001 && ta.paid === 250001 && aq.out.awards?.[0]?.id === 'player.box.gambling.gold' && onBoard && aqGold > 40 && aqGold < 130 && taGold > 40 && taGold < 130
          && /of food, lumber, stone, iron or gold, or the 100,001 jackpot \(4%\)\. Found in battles won at valleys/.test(G.data.items['player.box.gambling.1'].desc) && /250,000 of food, lumber, stone, iron or gold, or the 250,001 jackpot \(5%\)/.test(G.data.items['player.box.gambling.4'].desc),
          `the Aquarius and Taurus Amulets can give gold, paid to the city (${aq.paid.toLocaleString('en-US')} and ${ta.paid.toLocaleString('en-US')} on their top tiles; gold won ${aqGold} and ${taGold} times in 400 spins, about a fifth); every board 24 tiles with the prize won on it`);
        // Each resource amulet has a jackpot, 1 above its top amount, at half the top amount's chance (100,000 and 100,001
        // at 10% each), in the top place; only it offers a gift link (Fox, Dec 4 2026: "add a jackpot to each resource
        // amulet that is only 1 resource higher, but has a 50% less chance than current. I feel like 1/2 the jackpot
        // popups would be good").
        { const V = G.rules.amulets['player.box.gambling.8'], N = 4000, n = {}; let jpTop = true, jpFlag = 0;
          for (let i = 0; i < N; i++){ const s = G.itemUse.amuletSpin(V); n[s.won.count] = (n[s.won.count] || 0) + 1; if (s.won.count === 100001){ jpTop = jpTop && s.won.kind === 1 && s.jackpot === true; jpFlag++; } else jpTop = jpTop && s.won.kind !== 1 && s.jackpot === false; }
          const near = (k, pct) => Math.abs((n[k] || 0) / N * 100 - pct) < 2.5;
          const links = () => Object.values(G.giftLinks.db).filter(x => x.playerId === me.id && x.kind === 'wheel').length;
          const l0 = links(); give('player.box.gambling.8', 2);
          const hit = G.itemUse.use(me, city, 'player.box.gambling.8', Date.now(), () => 0.99), l1 = links();
          const near100k = G.itemUse.use(me, city, 'player.box.gambling.8', Date.now(), () => 0.85), l2 = links();
          ok(near(20000, 20) && near(80000, 20) && near(100000, 16) && near(100001, 4) && jpTop && hit.awards?.[0]?.count === 100001 && hit.jackpot === true && l1 === l0 + 1
            && near100k.awards?.[0]?.count === 100000 && !near100k.jackpot && l2 === l1,
            `a resource amulet's 100,001 jackpot comes up about 1 in 25 (${((n[100001] || 0) / N * 100).toFixed(1)}%: 60% fewer gift links than 1 in 10, Fox, Dec 7 2026), 100,000 about 16% (${((n[100000] || 0) / N * 100).toFixed(1)}%), the rest about 1 in 5; the jackpot holds the top place and only it offers a gift link`); }
      }
      {
        // The Pisces Amulet by weight (Fox, Nov 30 2026: "Beginner guidelines most of the time. 8/10, Primary guidelines
        // sometimes. 2/10, Intermediate guidelines uncommon. 1/10, Senior guidelines rare 1/20. Master guidelines should be
        // very rare 1/100. Ultimate guidelines should be the 1/1000 jackpot").
        const P = G.rules.amulets['player.box.gambling.2'], GUIDE = ['consume.2.a', 'consume.2.b', 'consume.2.b.1', 'consume.2.c', 'consume.2.c.1', 'consume.2.d'];
        // (a fixed sequence of random numbers: each prize's share of [0, 1) is its weight's)
        const N = 100000, won = {}; let i = 0; const rnd = () => ((i++ * 0.6180339887498949) % 1);
        let boards = true;
        for (let k = 0; k < N; k++){ const r = G.itemUse.amuletSpin(P, rnd); won[r.won.id] = (won[r.won.id] || 0) + 1;
          if (k < 300) boards = boards && r.board.length === 24 && r.board.includes(r.won) && r.board.filter(t => t.kind === 1).length === 1 && r.board.find(t => t.kind === 1).id === 'consume.2.d'
            && r.board.filter(t => t.id === 'consume.2.a').length === 13 && r.board.filter(t => t.id === 'consume.2.d').length === 1 && (r.won.kind === 1) === (r.won.id === 'consume.2.d'); }
        const pct = id => (won[id] || 0) / N * 100, want = [67.12, 16.78, 10, 5, 1, 0.1];
        const close = GUIDE.every((id, k) => Math.abs(pct(id) - want[k]) <= Math.max(0.3, want[k] * 0.1));
        const top = G.itemUse.amuletSpin(P, () => 0.9995), low = G.itemUse.amuletSpin(P, () => 0);
        ok(close && boards && top.won.id === 'consume.2.d' && top.won.kind === 1 && low.won.id === 'consume.2.a'
          && /Beginner Guidelines \(67%\), Primary Guidelines \(17%\), Intermediate Guidelines \(10%\), Senior Guidelines \(5%\), Master Guidelines \(1%\) or Ultimate Guidelines \(0\.1%\)/.test(G.data.items['player.box.gambling.2'].desc),
          `the Pisces Amulet gives Guidelines by weight (${GUIDE.map(id => `${G.data.items[id].name.replace(' Guidelines', '')} ${pct(id).toFixed(2)}%`).join(', ')}); its wheel has 13 Beginner tiles and one Ultimate, the grand prize; its text gives the odds`);
      }
      {
        // The Aries Amulet's prize tables (Fox, Dec 1 2026: "an even chance to roll one of the following loot tables",
        // each prize's "1 in N" its weight, 1/N, out of its table's: "the rough rate I am looking for"; "make the resource
        // loot table 2x as likely to be spun as the others": 2 in 7, the others 1 in 7).
        const A = G.rules.amulets['player.box.gambling.3'], odds = G.itemUse.tableOdds(A);
        const N = 120000, tables = {}, won = {};
        let boards = true;
        for (let k = 0; k < N; k++){
          const r = G.itemUse.amuletSpin(A, Math.random); tables[r.table] = (tables[r.table] || 0) + 1;
          const t = odds.find(x => x.name === r.table), key = `${r.table}|${r.won.id}*${r.won.count}`; won[key] = (won[key] || 0) + 1;
          if (k < 400){
            const rare = [...t.prizes].sort((x, y) => x.pct - y.pct)[0];
            boards = boards && r.board.length === 24 && r.board.includes(r.won) && r.board.filter(x => x.kind === 1).length === 1
              && r.board.every(b => t.prizes.some(x => x.id === b.id && x.count === b.count))
              && t.prizes.every(x => r.board.some(b => b.id === x.id && b.count === x.count) || t.prizes.length > 24)
              && t.prizes.filter(x => x.pct === rare.pct).some(x => { const g = r.board.find(b => b.kind === 1); return g.id === x.id && g.count === x.count; });
          }
        }
        const even = odds.every(t => Math.abs((tables[t.name] || 0) / N - (t.name === 'Resources' ? 2 : 1) / 7) < 0.01)
          && odds.every(t => Math.abs(t.pct - (t.name === 'Resources' ? 200 : 100) / 7) < 1e-9);
        // each prize near its chance: the table's share times its own (common ones within 10%, rare ones within a few spins)
        const bad = [];
        for (const t of odds){ const n = tables[t.name] || 0;
          for (const x of t.prizes){ const want = n * x.pct / 100, got = won[`${t.name}|${x.id}*${x.count}`] || 0;
            if (Math.abs(got - want) > Math.max(5 * Math.sqrt(want), 3)) bad.push(`${t.name} ${G.data.items[x.id]?.name} ${x.count}: ${got} for ${want.toFixed(1)}`); } }
        const pctOf = (tn, id, count = 1) => odds.find(t => t.name === tn)?.prizes.filter(x => x.id === id && x.count === count).reduce((s, x) => s + x.pct, 0) || 0;
        const res1m = ['food', 'wood', 'stone', 'iron'].reduce((s, r) => s + pctOf('Resources', `player.box.gambling.${r}`, 1000000), 0);
        const exact = odds.length === 6 && odds.map(t => t.name).join() === 'Troop Banners,Resources,Speed Ups,Hero Items,General Items,Support Items'
          && odds.map(t => t.prizes.length).join() === '6,17,7,12,17,14'
          && Math.abs(pctOf('Troop Banners', 'player.grank.catapult.a') - 100 / 1000 / 1.073) < 0.001 && Math.abs(res1m - 100 / 1.082) < 0.001
          && Math.abs(pctOf('Resources', 'player.box.gambling.gold', 10000000) - 100 / 500 / 1.082) < 0.001
          && pctOf('Hero Items', 'enhanced.star.1', 100) > 2 && pctOf('Hero Items', 'enhanced.star.2', 50) > 2 && Math.abs(pctOf('Hero Items', 'player.experience.1.b') * 2 - pctOf('Hero Items', 'player.experience.1.a')) < 1e-9;
        // Paying out: 2,500,000 iron to the city; 100 Delicate gems; a Catapults Battalion to the items.
        const payOf = async (w) => { G.itemUse.watchAt.clear(); const realA = G.itemUse.amuletSpin; G.itemUse.amuletSpin = () => ({ board: [w], won: w, table: 'x' });
          give('player.box.gambling.3', 1); const i0 = me.items[w.id] || 0, r0 = city.res.iron;
          const r = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.gambling.3', num: 1 }); G.itemUse.amuletSpin = realA;
          return { ok: r.ok === 1, items: (me.items[w.id] || 0) - i0, iron: Math.round(city.res.iron - r0) }; };
        const iron = await payOf({ id: 'player.box.gambling.iron', count: 2500000, kind: 2 }), gems = await payOf({ id: 'enhanced.star.1', count: 100, kind: 4 }),
          cat = await payOf({ id: 'player.grank.catapult.a', count: 1, kind: 1 });
        ok(even && !bad.length && boards && exact && iron.ok && Math.abs(iron.iron - 2500000) <= 5 && iron.items === 0 && gems.items === 100 && cat.items === 1
          && /one of six tables: Troop Banners \(14%\), Resources \(29%\), Speed Ups \(14%\), Hero Items \(14%\), General Items \(14%\) or Support Items \(14%\)\.$/.test(G.data.items['player.box.gambling.3'].desc),
          `the Aries Amulet rolls one of six prize tables, Resources twice as often as each other (${odds.map(t => `${t.name} ${((tables[t.name] || 0) / N * 100).toFixed(1)}%`).join(', ')}), then a prize by its 1 in N`
          + ` (Catapults Battalion ${pctOf('Troop Banners', 'player.grank.catapult.a').toFixed(3)}% of Troop Banners, 1,000,000 of a resource ${res1m.toFixed(1)}% of Resources); its board is that table's, the rarest prize in the grand place; resources go to the city, 100 gems and battalions to the items${bad.length ? ': ' + bad.slice(0, 4).join('; ') : ''}`);
        // An amulet with watchSeconds has no Fast Open: one at a time, that far apart (the Aries Amulet had it, Fox, Dec 1
        // 2026: "They must watch the amulet spin"; then "enable fast spin for the aries amulets").
        const welNone = G.welcomeJs(), A0 = G.rules.amulets['player.box.gambling.3'];
        G.itemUse.watchAt.clear(); give('player.box.gambling.3', 4);
        const f1 = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.gambling.3', num: 1 }), f2 = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.gambling.3', num: 1 });
        G.rules.amulets['player.box.gambling.3'] = { ...A0, watchSeconds: 4 };
        G.itemUse.watchAt.clear(); give('player.box.gambling.8', 2);
        const n0 = me.items['player.box.gambling.3'];
        const s1 = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.gambling.3', num: 1 });
        const s2 = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.gambling.3', num: 1 });
        const v1 = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.gambling.8', num: 1 }), v2 = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.gambling.8', num: 1 });
        const n1 = me.items['player.box.gambling.3'];
        G.itemUse.watchAt.set(me.id, Date.now() - 4100);
        const s3 = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.gambling.3', num: 1 });
        G.itemUse.watchAt.clear();
        const wel = G.welcomeJs(); G.rules.amulets['player.box.gambling.3'] = A0;
        ok(f1.ok === 1 && f2.ok === 1 && /window\.AOW_WATCH_AMULETS=\[\];/.test(welNone) && !/Fast Open/.test(G.data.items['player.box.gambling.3'].desc)
          && s1.ok === 1 && s2.ok < 0 && /still spinning/.test(s2.errorMsg) && v1.ok === 1 && v2.ok === 1 && n1 === n0 - 1 && s3.ok === 1 && me.items['player.box.gambling.3'] === n0 - 2
          && /window\.AOW_WATCH_AMULETS=\["player\.box\.gambling\.3"\];/.test(wel),
          `Aries Amulets can be fast opened (two at once); an amulet set to be watched can't be opened again until its spin is done ("${s2.errorMsg}"), other amulets can be, and the web client is told which (no Fast Open)`);
      }
      {
        // Like the live boards: 1,000,000 of a resource, cents and gear materials by 5 turn up.
        const seen = new Set(); let full = true;
        for (let i = 0; i < 60; i++){ const b = G.itemUse.spin().board; full = full && b.length === 24 && b.every(x => G.data.items[x.id]); b.forEach(x => seen.add(`${x.id}*${x.count}`)); }
        ok(full && seen.has('player.box.gambling.food*1000000') && [...seen].some(k => /^player\.box\.gambling\.medal\.10\*(10|30|100)$/.test(k)) && seen.has('equipment.tech.upgrade.4*5'),
          'wheel boards always fill all 24 tiles and include resources by 1,000,000, cents and materials by 5');
        // Winning resources pays the city; winning cents pays coins. Neither lands in the inventory.
        const real = G.itemUse.spin, realA = G.itemUse.amuletSpin, food0 = city.res.food, coins0 = me.coins;
        G.itemUse.spin = G.itemUse.amuletSpin = () => { const w = { id: 'player.box.gambling.food', count: 1000000, kind: 3 }; return { board: [w], won: w }; };
        give('player.box.gambling.3', 1);
        const fw = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.gambling.3', num: 1 });
        G.itemUse.spin = G.itemUse.amuletSpin = () => { const w = { id: 'player.box.gambling.medal.10', count: 30, kind: 4 }; return { board: [w], won: w }; };
        give('player.box.gambling.3', 1); G.itemUse.watchAt.clear();
        const cw = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.gambling.3', num: 1 });
        G.itemUse.spin = real; G.itemUse.amuletSpin = realA; G.itemUse.watchAt.clear();
        ok(fw.ok === 1 && cw.ok === 1 && city.res.food - food0 > 990000 && me.coins - coins0 === 30 && !me.items['player.box.gambling.food'] && !me.items['player.box.gambling.medal.10'],
          'a wheel win of 1,000,000 food goes to the city and 30 cents to your coins');
        // An item whose icon the art server doesn't have is kept off the wheel (it would show as a blank tile).
        G.art.mark('images/items/laba.png', 'HTTP 404');
        let speaker = false; for (let i = 0; i < 60; i++) if (G.itemUse.spin().board.some(x => x.id === 'consume.1.a')) speaker = true;
        ok(!speaker && G.art.has('images/items/laba.png'), 'items without an icon are left off the wheel');
      }
      const today = await c.call('gamblingranking.getGamblingRankingToday', { pageNo: 1, pageSize: 10 });
      // (3 Aries spins and the Virgo, Aquarius, Pisces, gold Aquarius and gold Taurus Amulets', which count as spins too;
      // and the Aries tables' 3 paid, 2 fast and 2 watched, 2 more Virgo, and the 2 Virgo of the jackpot check)
      ok(today.gamblingRankingBeans[0]?.playerName === 'Tester' && today.gamblingRankingBeans[0].count === 19, `the Wheel of Fortune billboard counts the spins, the other amulets' too (${today.gamblingRankingBeans[0]?.count})`);

      // Chests with listed contents.
      give('hero.compensation.package.lv1');
      const horn0 = me.items['player.attackinc.1'] || 0, tel0 = me.items['player.more.castle.1.a'] || 0;
      const pack = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'hero.compensation.package.lv1', num: 1 });
      ok(pack.ok === 1 && pack.itemBeans.length >= 5 && me.items['player.attackinc.1'] === horn0 + 1 && me.items['player.more.castle.1.a'] === tel0 + 1 && me.items['enhanced.star.1'] >= 35,
        'Hero Compensation Package Lv1 gives what its description lists');
      give('player.reward.bonus.food');
      const food0 = city.res.food;
      const fp = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.reward.bonus.food', num: 1 });
      ok(fp.ok === 1 && Math.round(city.res.food - food0) >= 249000, 'a Food Package adds 250,000 food');
      give('player.grank.ballista.a');
      const bal0 = city.troops.ballista || 0;
      const tp = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.grank.ballista.a', num: 1 });
      ok(tp.ok === 1 && city.troops.ballista - bal0 >= 50 && city.troops.ballista - bal0 <= 100, `Ballistas Squad adds 50 to 100 ballistas (${city.troops.ballista - bal0})`);
      give('player.box.1'); me.items['consume.key.1'] = 0; me.items['player.box.1'] = 1;
      const lockNo = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.1', num: 1 });
      give('consume.key.1');
      const lockYes = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.1', num: 1 });
      ok(lockNo.ok < 0 && /Bronze Key/.test(lockNo.errorMsg) && lockYes.ok === 1 && me.items['consume.key.1'] <= 1 && !me.items['player.box.1'] && lockYes.itemBeans.some(b => b.count > 0), 'a Bronze Lockbox needs a Bronze Key, which it uses up');
      // The Special chests need their keys (Fox, Nov 28 2026: the Special Chest Key opened nothing).
      { const HAP = 'player.box.present.money.31', XM = 'player.box.present.money.23', SCK = 'player.key.special.chest', SANTA = 'player.key.santa';
        for (const k of [SCK, SANTA, 'player.key.silver']) me.items[k] = 0;
        me.items[HAP] = 1; me.items[XM] = 1;
        const no = await c.call('shop.useGoods', { castleId: castle.id, itemId: HAP, num: 1 });
        me.items[SCK] = 1;
        const yes = await c.call('shop.useGoods', { castleId: castle.id, itemId: HAP, num: 1 });
        const xmNo = await c.call('shop.useGoods', { castleId: castle.id, itemId: XM, num: 1 });
        me.items[SANTA] = 1;
        const xmYes = await c.call('shop.useGoods', { castleId: castle.id, itemId: XM, num: 1 });
        me.items[SCK] = 1;
        const what = await c.call('shop.useGoods', { castleId: castle.id, itemId: SCK, num: 1 });
        ok(no.ok < 0 && /Special Chest Key/.test(no.errorMsg) && yes.ok === 1 && !me.items[HAP] && xmNo.ok < 0 && /Secret Santa Key/.test(xmNo.errorMsg) && xmYes.ok === 1 && !me.items[XM] && !me.items[SANTA]
          && what.ok < 0 && /Special Evony Happiness Chest/.test(what.errorMsg) && /Evony War Chest/.test(what.errorMsg) && me.items[SCK] === 1,
          `the Special chests need their keys: a Special Chest Key opens the Special Evony Happiness Chest, the Christmas Package's key the Special Christmas Chest, and the key says what it opens (${no.errorMsg} / ${what.errorMsg})`);
        me.items[SCK] = 0; }
      const reader = G.itemUse.chests;
      const lords = reader.sets('player.box.present.4')[0] || [];
      ok(lords.some(e => e.kind === 'troop' && e.key === 'peasants' && e.min === 250) && lords.some(e => e.id === 'consume.changeflag.1') && lords.some(e => e.id === 'consume.1.a' && e.min === 40),
        'chest descriptions are read, typos and all (Package for Lords: 250 workers, a "Natinal Flag", 40 speakers)');
      {
        // The Hero Enhancement Materials Package gives its materials and gems (Fox, Nov 28 2026), and every new lord starts
        // with one beside the Newbies Package and the Package for Lords.
        const HEP = 'player.box.present.age2new', want = { 'equipment.tech.upgrade.4': 1, 'enhanced.star.1': 4, 'equipment.tech.upgrade.1': 8, 'equipment.tech.upgrade.2': 2, 'equipment.tech.upgrade.5': 8, 'enhanced.star.2': 4, 'equipment.tech.upgrade.3': 3 };
        const before = Object.fromEntries(Object.keys(want).map(id => [id, me.items[id] || 0]));
        me.items[HEP] = 1;
        const op = await c.call('shop.useGoods', { castleId: castle.id, itemId: HEP, num: 1 });
        const gotAll = Object.entries(want).every(([id, n]) => (me.items[id] || 0) - before[id] === n);
        const acNew = { name: 'PackCheck', createdAt: G.now(), playerId: null }; G.db.accounts.packcheck = acNew;
        const np = G.createPlayer(acNew), starts = ['player.box.present.2', 'player.box.present.4', HEP].every(id => np.items[id] === 1);
        ok(op.ok === 1 && gotAll && !me.items[HEP] && starts,
          'the Hero Enhancement Materials Package gives a Thoroughbred, 4 Delicate gems, 8 Iron Ore, 2 Wood, 8 Fabric, 4 Flawless gems and 3 Crude Gemstones; a new lord starts with it, the Newbies Package and the Package for Lords'
          + (op.ok === 1 ? '' : ': ' + op.errorMsg));
        G.removeLord(acNew); delete G.db.accounts.packcheck;
      }
      const xmas = reader.sets('player.box.present.money.111');
      ok(xmas.length === 3 && xmas[1].some(e => e.id === 'player.more.castle.1.a'), 'a chest offering a choice of sets gives one of them (Thanksgiving War Chest)');
      // The description the client shows (itemDesc) is what's inside (Fox: Stygandr's Tools).
      const ST = 'player.box.present.money.374', BAN = 'player.item.stygandrsbannerofthehorde', WT = 'player.more.castle.1.c';
      me.items[ST] = 1; const ban0 = me.items[BAN] || 0, wt0 = me.items[WT] || 0, stFood0 = city.res.food, stone0 = city.res.stone;
      const tools = await c.call('shop.useGoods', { castleId: castle.id, itemId: ST, num: 1 });
      ok(tools.ok === 1 && me.items[BAN] - ban0 === 10 && me.items[WT] - wt0 === 3 && city.res.food - stFood0 >= 49990000 && city.res.stone - stone0 >= 49990000 && !me.items[ST],
        'Stygandr\'s Tools gives what its description lists: 10 Stygandr\'s Banners of the Horde, 3 War Teleporters, On War, Stone of Finding, Angel/Devil Token, Excalibur, Corselet and 50 million of each resource');
      const sun = reader.sets('player.box.present.money.276')[0] || [], roman = reader.sets('player.box.romanbuildingkit')[0] || [], tt = reader.sets('player.box.present.money.100');
      ok(sun.some(e => e.id === 'consume.key.2') && sun.some(e => e.kind === 'cents' && e.min === 50) && roman.some(e => e.kind === 'res' && e.key === 'food' && e.min === 1e9) && tt.length === 2,
        'other chests read from what the client shows: Sun\'s End (a Silver Key and 50 cents), the Roman Building Kit (1 billion food), Trick or Treat Tokens (one or the other)');

      // The client redraws the item list when the reply arrives, so the new count must already be there.
      // (A Wheel of Fortune spin earlier may already have given one: count from what's there.)
      give('player.resinc.2', 2); const left = me.items['player.resinc.2'] - 1; c.order = [];
      await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.resinc.2', num: 1 });
      const iu = c.order.findIndex(m => m.cmd === 'server.ItemUpdate' && m.data.items.some(i => i.id === 'player.resinc.2' && i.count === left));
      const rp = c.order.findIndex(m => m.cmd === 'shop.useGoods');
      const once = iu >= 0 && iu < rp && c.order.filter(m => m.cmd === 'server.ItemUpdate' && m.data.items.some(i => i.id === 'player.resinc.2')).length === 1;
      ok(once, 'the new item count reaches the client before the reply that redraws the item list, and only once'
        + (once ? '' : ': ' + c.order.map(m => m.cmd + (m.cmd === 'server.ItemUpdate' ? JSON.stringify(m.data.items.map(i => [i.id, i.count])) : '')).join(' ')));

      // Buffs.
      give('player.attackinc.1'); give('player.reduce.troops.upkeep.1');
      const up0 = G.logic.rates(city, me).foodUpkeep;
      await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.attackinc.1', num: 1 });
      await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.reduce.troops.upkeep.1', num: 1 });
      const m = G.combat.mods(G.logic, me, null, {});
      ok(m.attack >= 20 && G.items.active(me, 'PlayerIncArmyAttachBuff'), 'a War Horn adds 20% to troop attack');
      ok(up0 > 0 && Math.abs(G.logic.rates(city, me).foodUpkeep - up0 / 2) < 1, "Vesta's Blessing halves troop upkeep");

      // Hero items.
      const fh = Object.values(city.buildings).find(b => b.typeId === 27); fh.level = 10;
      const h0 = G.heroes.list(city)[0];
      h0.loyalty = 50; give('hero.loyalty.3'); give('player.experience.1.b'); give('hero.power.1');
      const exp0 = h0.exp;
      const med = await c.call('hero.useItem', { castleId: castle.id, heroId: h0.id, itemId: 'hero.loyalty.3' });
      const book = await c.call('hero.useItem', { castleId: castle.id, heroId: h0.id, itemId: 'player.experience.1.b' });
      c.send('hero.useItem', { castleId: castle.id, heroId: h0.id, itemId: 'hero.power.1' });
      const hu = (await c.wait('server.HeroUpdate', 4000, d => d.hero.id === h0.id && d.hero.powerBuffAdded === 25)).data;
      ok(med.ok === 1 && h0.loyalty === 65, 'a Lion Medal raises loyalty by 15');
      ok(book.ok === 1 && h0.exp - exp0 >= 10000, 'Epitome of Military Science gives at least 10,000 experience');
      ok(hu.hero.buffs.some(b => b.typeId === 'hero.power.1') && Math.abs(G.heroes.effective(h0, 'atk') - G.heroes.total(h0, 'atk') * 1.25) < 0.01, 'Excalibur adds 25% to the hero\'s attack and the hero window shows it');
      give('player.box.hero.a');
      const n0 = G.heroes.list(city).length;
      const helm = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.hero.a', num: 1 });
      const nh = G.heroes.list(city)[n0];
      ok(helm.ok === 1 && nh && nh.level >= 10 && nh.level <= 15, `Leather Helm of Robinhood brings a level 10-15 hero to the Feasting Hall (${nh?.name}, level ${nh?.level})`);
      {
        // Fox (Nov 28 2026): a helm's "individual attribute" is a base stat: it stays in the helm's range, and the
        // hero's level points come off the other two.
        const RANGE = { 'player.box.hero.c': [70, 80], 'player.box.hero.d': [81, 90], 'player.box.hero.e': [101, 110], 'player.box.hero.f': [115, 125] }, bad = [];
        const fhWas = fh.level; fh.level = Math.max(fh.level, G.heroes.list(city).length + 1);
        for (const [id, [lo, hi]] of Object.entries(RANGE)) for (let i = 0; i < 4; i++){
          give(id); const list = G.heroes.list(city), n = list.length;
          const r = await c.call('shop.useGoods', { castleId: castle.id, itemId: id, num: 1 }), h = list[n];
          if (r.ok !== 1 || !h){ bad.push(`${id}: ${r.errorMsg}`); continue; }
          const top = ['pol', 'atk', 'int'].reduce((a, k) => h.base[k] > h.base[a] ? k : a, 'pol');
          if (!(h.base[top] >= lo && h.base[top] <= hi && h.added[top] === 0)) bad.push(`${id} (level ${h.level}): base ${JSON.stringify(h.base)}, added ${JSON.stringify(h.added)}`);
          list.splice(n, 1);
        }
        fh.level = fhWas;
        ok(!bad.length, 'the helms\' promised attribute is the hero\'s base stat (Plate Helm 70-80, Holy Helm 81-90, Crystal of Attunement 101-110, Ardee\'s Sigil 115-125)' + (bad.length ? ': ' + bad.join('; ') : ''));
      }
      {
        // Fox (Oct 29 2026): a King or Queen takes no seat in the Feasting Hall: a full hall still takes one, as an extra.
        // (the hall filled: one seat a level here, as before 1.8.5, at as many levels as there are heroes)
        const fhWas = fh.level, seatsWas = G.rules.feastingHallSeats; G.rules.feastingHallSeats = null; fh.level = G.heroes.list(city).filter(h => !h.king).length;
        give('player.box.hero.king');
        const full = G.heroes.vacancies(city), royal = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.box.hero.king', num: 1 });
        const afterRoyal = G.heroes.vacancies(city); G.rules.feastingHallSeats = seatsWas;
        const k = G.heroes.list(city).find(h => h.king);
        ok(full === 0 && royal.ok === 1 && k && afterRoyal === 0, `a full Feasting Hall still takes the King or Queen, who needs no seat (${royal.errorMsg || k?.name})`);
        // Fox (Oct 29 2026): a lord (a man's portrait) gets a Queen whichever helm, with the royal portrait.
        ok(k && (me.sex ? k.king === 'king' && k.name === 'King' : k.king === 'queen' && k.name === 'Queen') && k.face === `images/icon/player/${k.king}.png`,
          `the royal helm gives ${me.sex ? 'a lady a King' : 'a lord a Queen'} with the live portrait (${k?.name}, ${k?.face})`);
        // Fox (Nov 25 2026): a King or Queen has 101 in each base stat and leadership 26, growing 1 a level; one hired
        // before (85 each, leadership his level) is brought to it when the server starts, his points kept. 1.32.0 (Fox, Dec 27
        // 2026: "King = 200 max base stat and 150 leadership"): leadership 51, 150 at level 100.
        if (k){
          const kb = G.heroes.bean(k), lv1 = G.heroes.leadership(k), kl = k.level; k.level = 50; const lv50 = G.heroes.leadership(k); k.level = 100; const lv100 = G.heroes.leadership(k); k.level = kl;
          const old = { id: 0, name: 'Queen', king: 'queen', level: 40, base: { pol: 85, atk: 85, int: 85 }, added: { pol: 10, atk: 20, int: 9 }, points: 3, face: 'images/icon/player/queen.png', sex: true };
          const oc = { heroes: [old] }, mig = G.heroes.migrate(oc, null), again = G.heroes.migrate(oc, null);
          ok(k.base.pol === 101 && k.base.atk === 101 && k.base.int === 101 && kb.management === 101 + kb.managementAdded && lv1 === 51 && kb.leadership === 51 + k.level - 1 && lv50 === 100 && lv100 === 150
            && mig && !again && old.base.atk === 101 && old.leadership === 51 && old.added.atk === 20 && old.points === 3 && G.heroes.leadership(old) === 90,
            `a King or Queen has 101 in each base stat and leadership 51 (100 at level 50, 150 at 100); an old one (85 each) is brought to it with his points kept`);
          const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
          const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8'), defs = fs.readFileSync(path.join(pub, 'assets', js.match(/itemDefs-aow[0-9a-f]+\.js/)[0]), 'utf8');
          ok(/101 in each attribute and leadership 51/.test(G.data.items['player.box.hero.king'].desc) && /101 in each attribute and leadership 51/.test(G.data.items['player.box.hero.queen'].desc)
            && (defs.match(/101 in each attribute and leadership 51/g) || []).length === 2 && !/leadership 26/.test(defs) && !/atribute value is (85|100)/.test(defs),
            'the royal helms\' texts (the shop\'s and the client\'s item table) say 101 in each attribute and leadership 51');
        }
        // A King a lord already had (given before 0.3.98) becomes his Queen when the server starts.
        if (k){ Object.assign(k, { king: 'king', name: 'King', sex: false, face: 'images/icon/player/faceA3.jpg' }); }
        const moved = k && G.heroes.migrate(city, me);
        ok(!k || (moved && k.king === G.heroes.royalOf(me) && k.face === `images/icon/player/${k.king}.png`), `an earlier royal hero of the wrong kind is put right at startup (${k?.name})`);
        if (k) city.heroes = G.heroes.list(city).filter(h => h !== k);
        fh.level = fhWas;
      }

      // Hero gear: research Weaponry 1 in the Workshop, then wear it.
      city.buildings[20] = { typeId: 26, level: 1, status: 0, startTime: 0, endTime: 0 };
      city.buildings[21] = { typeId: 22, level: 1, status: 0, startTime: 0, endTime: 0 };
      me.items['equipment.tech.upgrade.1'] = 0; me.items['equipment.tech.upgrade.2'] = 0;
      const gl = await c.call('equipmenttech.getResearchList', { castleId: castle.id });
      ok(gl.acailableResearchBeans.length === 14 && !gl.acailableResearchBeans[0].permition, 'the Workshop lists the 14 gear technologies; Weaponry needs materials first');
      give('equipment.tech.upgrade.1'); give('equipment.tech.upgrade.2');
      const ore0 = me.items['equipment.tech.upgrade.1'];
      const gr = await c.call('equipmenttech.research', { castleId: castle.id, techId: 1 });
      const gdone = (await c.wait('server.EquipmentResearchCompleteUpdate', 8000)).data;
      ok(gr.ok === 1 && gdone.typeId === 1 && gdone.level === 1 && me.items['equipment.tech.upgrade.1'] === ore0 - 1 && G.equipment.level(me, 1) === 1
        && gr.tech.level === 1 && !gr.tech.upgradeing && !me.gearResearch && gl.acailableResearchBeans[0].conditionBean.time === 0,
        'Weaponry 1 is researched with its Wood and Iron Ore, at once (Age of War: gear research is instant, and the Workshop shows no time)');
      {
        // Researching the next gear level keeps its stars (rules.gear.keepStars; Fox, Dec 1 2026: "the star level does not
        // drop by 1. This is a retail behavior, but I don't want it on our server"); live took one off.
        const E = G.equipment, s = E.state(me, 1), was = { lv: s.lv, star: s.star }, up = () => { s.star = 5; me.gearResearch = { type: 1, level: s.lv + 1, castleId: city.id, startTime: 0, endTime: 0, items: [] }; E.completeDue(me, Date.now()); return s.star; };
        s.lv = 2; const kept = up(), lv = s.lv;
        G.rules.gear.keepStars = false; s.lv = 2; const live = up(); G.rules.gear.keepStars = true;
        Object.assign(s, was); me.gearResearch = null;
        ok(kept === 5 && lv === 3 && live === 4, `researching Weaponry 3 keeps its 5 stars (${kept}); with rules.gear.keepStars off, live's drop of one (${live})`);
      }
      {
        // ...and the Workshop's research confirmation says so (Fox, Dec 24 2026: "Fix the message when leveling up gear.
        // Star level does not drop when gear is upgraded."): the bean's keepStars picks the message.
        const E = G.equipment, keep = E.bean(city, me, 1).keepStars; G.rules.gear.keepStars = false; const off = E.bean(city, me, 1).keepStars; G.rules.gear.keepStars = true;
        const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8'), js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(keep === true && off === false && js.includes('t.jsx(ok,{name:Ia(b.typeId),aowKeep:b.keepStars!==!1,onYes:')
          && js.includes('children:aowK?"Researching the next tech level keeps this equipment\'s current star and raises its maximum star by one (up to 15). Continue?":'),
          'the Workshop: researching gear says the current star is kept (the live game\'s "lowers its current star by one" only with rules.gear.keepStars off)');
      }
      const h0level = h0.level; h0.level = 9;
      const low = await c.call('equipment.WearEquipmenttech', { heroid: h0.id, Equipmenttechid: '0', AddAttributeType: 2, pos: 3 });
      ok(low.ok < 0 && /from level 10/.test(low.errorMsg) && !h0.gear?.[3], 'a hero below level 10 can\'t wear gear (one gear level per 10 hero levels)');
      h0.level = 10;
      c.send('equipment.WearEquipmenttech', { heroid: h0.id, Equipmenttechid: '0', AddAttributeType: 2, pos: 3 });
      const worn = (await c.wait('server.HeroUpdate', 4000, d => d.hero.id === h0.id && d.hero.equipmentbean.some(e => e.heroPos === 3 && e.addAttributeType === 2))).data;
      const wr = (await c.wait('equipment.WearEquipmenttech')).data;
      const slot = worn.hero.equipmentbean.find(e => e.heroPos === 3);
      ok(wr.ok === 1 && worn.hero.equipmentbean.length === 16 && slot.lv === 1 && slot.addAttribute === 1 && worn.hero.attack === 1, 'a hero wears the weapon for +1 attack and the hero window gets all 16 slots');
      { // Fox (Nov 28 2026): "The one-click gear quest doesn't seem to be completing properly": One Click Change sends
        // equipment.WearAllEquipmenttech.
        const flags = G.quests.state(me).flags; delete flags.wearAll;
        const all = await c.call('equipment.WearAllEquipmenttech', { heroid: h0.id, AddAttributeType: 2 });
        ok(all.ok === 1 && flags.wearAll === true, 'One Click Change completes the "One click change" quest' + (all.ok === 1 ? '' : ': ' + all.errorMsg));
      }
      give('enhanced.star.2', 4);
      const gems0 = me.items['enhanced.star.2'];
      const star = await c.call('equipment.EnhancedStarByGemStone', { gemstoneid: 'enhanced.star.2', count: 4, pos: 1 });
      ok(star.ok === 1 && star.enhancedstarlv === 1 && G.equipment.star(me, 1) === 1 && me.items['enhanced.star.2'] === gems0 - 4, 'four Flawless gems give Weaponry its first star (55% + 60%)');
      { // Fox (Dec 22 2026): "sometimes when starring or upgrading gear, then closing the star menu, the workshop won't
        // load the gear properly, it will blink a few times". A try pushed every hero wearing any gear, and the Workshop
        // reloaded its list for each: a hundred requests a try for a big lord, into the speed limit. Now only the
        // heroes who wear that gear (1.20.4).
        const other = G.heroes.list(city).find(h => h !== h0), gearWas = other && other.gear, sent = [], push = G.push;
        if (other) other.gear = { 5: 2 };   // (Pole Arms only: SLOT_TECH 5 is technology 13)
        G.push = (to, cmd, data) => { if (cmd === 'server.HeroUpdate') sent.push(data.hero.id); return push.call(G, to, cmd, data); };
        give('enhanced.star.2', 4);
        const s2 = await c.call('equipment.EnhancedStarByGemStone', { gemstoneid: 'enhanced.star.2', count: 4, pos: 1 });
        G.push = push; if (other) other.gear = gearWas;
        ok(s2.ok === 1 && other && sent.includes(h0.id) && !sent.includes(other.id) && sent.every(id => G.equipment.wears(G.castlesOf(me).flatMap(x => G.heroes.list(x)).find(h => h.id === id), 1))
          && G.equipment.wears(h0, 1) && G.equipment.wears(h0, '1') && !G.equipment.wears({ gear: { 5: 2 } }, 1) && G.equipment.wears({ gear: { 5: 2 } }, 13) && !G.equipment.wears({}, 1),
          `a star try updates only the heroes who wear that gear (${sent.length} hero update${sent.length === 1 ? '' : 's'}; not ${other?.name}, who wears only Pole Arms)`);
        // (back to Weaponry's first star, for what follows)
        G.equipment.state(me, 1).star = 1; }
      { // The Workshop's list: one reload at a time, and a refused one keeps the list (patch-workshop-refresh.py).
        const pubW = path.join(__dirname, '..', 'public'), jsM = fs.readFileSync(path.join(pubW, 'assets', fs.readFileSync(path.join(pubW, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(jsM.includes('aowWs=u.useRef({busy:0,again:0,alive:1,n})') && jsM.includes('if(q.busy){q.again=1;return}') && jsM.includes('else i(f=>f??[])')
          && !jsM.includes('G(b)?i((b.acailableResearchBeans||[]).slice().sort((f,x)=>f.typeId-x.typeId)):i([])}catch{i([])}'),
          'the Workshop reloads its list one request at a time while hero and item updates pour in, and keeps it when a reload is refused (patch-workshop-refresh.py)'); }
      { // Fox (Nov 25 2026): a lord raising gear to 11 stars or more is announced to everyone online (a [System] line) and on the Newsboard.
        const savedGear = me.gear, sent = [], push = G.push, rnd = Math.random;
        me.gear = { ...me.gear, 1: { lv: 10, star: 10 } }; give('enhanced.star.2', 8);
        G.push = (to, cmd, data) => { if (cmd === 'server.SystemInfoMsg') sent.push({ to, data }); return push.call(G, to, cmd, data); };
        Math.random = () => 0;
        const s11 = await c.call('equipment.EnhancedStarByGemStone', { gemstoneid: 'enhanced.star.2', count: 4, pos: 1 });
        const at11 = sent.length; me.gear[1].star = 5;
        await c.call('equipment.EnhancedStarByGemStone', { gemstoneid: 'enhanced.star.2', count: 4, pos: 1 });   // (to 6: nothing said)
        Math.random = rnd; G.push = push; me.gear = savedGear;
        const online = [...G.online.keys()], news = (G.db.newsboard || []).slice(-1)[0];
        ok(s11.ok === 1 && s11.enhancedstarlv === 11 && at11 === online.length && online.every(id => sent.some(x => x.to === id)) && sent.length === at11
          && /has raised level 10 Weaponry to 11 stars/.test(sent[0]?.data.msg) && sent[0]?.data.world === true && /11 stars/.test(news?.msg),
          `raising gear to 11 stars tells everyone online (${at11} lords) and the Newsboard: "${sent[0]?.data.msg}"; 6 stars says nothing`); }
      { // Fox (Dec 7 2026): his own table for the 9th to the 15th stars (rules.gear.starRates), by gem kind and count;
        // below the 9th live's (base + 10 a Delicate, 15 a Flawless gem).
        const E = G.equipment, F = 'enhanced.star.2', D = 'enhanced.star.1';
        const row = (st, g) => [1, 2, 3, 4].map(n => E.starRate(st, g, n)).join(',');
        const f4 = Array.from({ length: 15 }, (_, st) => E.starRate(st, F, 4)), d4 = Array.from({ length: 15 }, (_, st) => E.starRate(st, D, 4));
        ok(row(8, D) === '25,35,45,55' && row(11, D) === '10,20,30,40' && row(14, D) === '5,15,25,35' && row(8, F) === '30,45,60,75' && row(11, F) === '15,30,45,60' && row(14, F) === '10,25,40,55'
          && row(7, F) === '35,50,65,80' && row(0, F) === '70,85,100,100' && f4.every((r, i) => i === 0 || r <= f4[i - 1]) && d4.every((r, i) => i === 0 || r <= d4[i - 1]),
          `the star chances are Fox's table from the 9th star (4 Flawless ${f4.slice(8).join(', ')}; 4 Delicate ${d4.slice(8).join(', ')}) and live's below it (4 Flawless ${f4.slice(4, 8).join(', ')})`); }
      { // Fox's tester Nap (Nov 25 2026): "mount has stars, that's not normal": the mount holds none, a save's are dropped, the star set skips it.
        const E = G.equipment, savedGear = me.gear; give('enhanced.star.2', 4);
        me.gear = {}; for (const t of E.types()) me.gear[t] = { lv: 10, star: 12 }; me.gear[3].star = 9;
        const setBefore = E.setStars(me), dropped = E.dropMountStars(me), again = E.dropMountStars(me), setAfter = E.setStars(me);
        const r = await c.call('equipment.EnhancedStarByGemStone', { gemstoneid: 'enhanced.star.2', count: 4, pos: 3 });
        const bean3 = E.bean(city, me, 3), max3 = E.maxStar(me, 3);
        me.gear = savedGear;
        ok(setBefore === 12 && dropped && !again && me.gear !== undefined && setAfter === 12 && r.ok < 0 && /has no star levels/.test(r.errorMsg) && bean3.enhancedstarlv === 0 && max3 === 0,
          `the mount holds no stars: Star on it is refused ("${r.errorMsg}"), a save's mount stars are dropped, and the star set counts the other 13 (12 stars, whatever the mount had)`); }
      {
        // Gear limited by the hero's level, as Fox checked live: a level 5 hero wears nothing, level 10 wears level 1
        // gear with 7 stars, level 20 level 2 with 8, level 30 level 3 with 9, level 100 level 10 with 15; a piece adds
        // its level and 2 a star (1.31.0, Fox: "a maxed out gear set will provide 600"; live's table gave 60.45, 90,
        // 124.2 and 569.7), so 15 pieces on attack add 225, 270, 315 and 600; speed is 10 x the mount's level.
        const E = G.equipment, savedGear = me.gear, savedWorn = h0.gear;
        me.gear = {}; for (const t of E.types()) me.gear[t] = { lv: 10, star: 15 };
        h0.gear = {}; for (let pos = 1; pos <= 16; pos++) h0.gear[pos] = pos === 8 ? 1 : 2;
        const at = L => { h0.level = L; const b = E.bonus(me, h0), sh = E.beans(me, h0).find(e => e.heroPos === 4); return { atk: +b.atk.toFixed(2), speed: b.speed, lv: sh.lv, stars: sh.euipmenttechStarLv }; };
        const g5 = at(5), g10 = at(10), g20 = at(20), g30 = at(30), g35 = at(35), g100 = at(100);
        ok(g5.atk === 0 && g5.lv === 0 && g10.atk === 225 && g10.lv === 1 && g10.stars === 7 && g10.speed === 10 && g20.atk === 270 && g20.stars === 8 && g30.atk === 315 && g30.stars === 9
          && g35.lv === 3 && g35.atk === 315 && g100.atk === 600 && g100.stars === 15 && g100.speed === 100,
          `gear follows the hero's level as on the live game: level 10 wears level 1 with 7 stars (+${g10.atk} attack), 20 level 2 with 8 (+${g20.atk}), 30 level 3 with 9 (+${g30.atk}), 100 level 10 with 15 (+${g100.atk}); speed 10 x the mount's level`);
        // The star set life bonus belongs to the lord: his lowest star on the 14 gear technologies.
        h0.level = 30; h0.gear = {};
        for (const t of E.types()) me.gear[t].star = 9; const set9 = E.setLife(me, h0);
        me.gear[7].star = 5; const set5 = E.setLife(me, h0);
        for (const t of E.types()) me.gear[t].star = 12; const set12 = E.setLife(me, h0);
        for (const t of E.types()) me.gear[t].star = 15; const set15 = E.setLife(me, h0);
        me.gear[14] = { lv: 0, star: 0 }; const setPart = E.setLife(me, h0); me.gear[14] = { lv: 10, star: 9 };
        for (const t of E.types()) me.gear[t].star = 9;
        G.rules.starSetLife.perHero = true; const perHeroBare = E.setLife(me, h0); G.rules.starSetLife.perHero = false;
        const npcTile = { id: 1, type: 12, level: 9 }, valley = { id: 2, type: 1, level: 9 }, lord = { id: 3, type: 11 };
        const lifeAt = t => G.armies.attackMods(me, h0, { militia: 1000 }, t).life - G.logic.techEffect(me, 16);
        ok(set5 === 50 && set9 === 100 && set12 === 150 && set15 === 250 && setPart === 0 && perHeroBare === 0,
          'star set life bonus, the lord\'s lowest star: +50% life at 5, +100% at 9, +150% at 12, +250% at 15, even for a hero with no gear on; nothing until all 14 are researched');
        ok(lifeAt(npcTile) === 100 && lifeAt(valley) === 0 && lifeAt(lord) === 0, 'the star set bonus counts against NPC cities, not valleys or lords');
        me.gear = savedGear; h0.gear = savedWorn;
      }
      h0.level = h0level;

      // City token: a Civilian rules one city; each title adds one.
      give('player.gen.castle.1');
      const civ = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'player.gen.castle.1', num: 1 });
      ok(civ.ok < 0 && /Civilian/.test(civ.errorMsg) && me.items['player.gen.castle.1'] === 1, 'a Civilian can\'t found a second city');
      me.title = 1;
      const cities0 = me.castles.length;
      c.send('shop.useGoods', { castleId: castle.id, itemId: 'player.gen.castle.1', num: 1 });
      const add = (await c.wait('server.CastleUpdate', 4000, d => d.updateType === 0)).data;
      const nc = srv.store.db.castles[me.castles[cities0]];
      const lv = k => nc?.buildings[k] && [nc.buildings[k].typeId, nc.buildings[k].level].join();
      const capped = G.logic.upgrade(nc, me, 1001, Date.now()), L = G.logic;
      nc.buildings[1005] = { typeId: 7, level: 10, status: 0, startTime: 0, endTime: 0 };
      const newFarm = L.checkOut(nc, me, nc.buildings[1005]); delete nc.buildings[1005];
      ok(add.castleBean.id === nc?.id && add.castleBean.powerlevel === 4 && add.castleBean.fieldMax === 11 && me.castles.length === cities0 + 1 && lv(-1) === '31,10' && lv(-2) === '32,10' && lv(31) === '29,11'
        && Object.keys(nc.buildings).filter(k => +k > 1000).length === 4 && [7, 4, 5, 6].every(t => Object.values(nc.buildings).filter(b => b.typeId === t && b.level === 11).length === 1) && Array.isArray(capped) && capped[0] === -57
        && L.checkOut(nc, me, nc.buildings[31]).ok === -57 && L.checkOut(nc, me, nc.buildings[1001]).ok === -57 && newFarm.ok !== -57
        && L.maxLevelOf(nc, 7) === 11 && L.maxLevelOf(nc, 29) === 10 && L.maxLevelOf({ powerLevel: 2 }, 6) === 14 && L.maxLevelOf({ powerLevel: 4 }, 6) === 10,
        'a Bronze Amulet founds an ordinary city somewhere random (power level 4) with a level 10 Town Hall and Walls, a level 11 Rally Spot and one level 11 Farm, Sawmill, Quarry and Ironmine (Fox); fields built there go up to 11, and a level 14 Historic City\'s fields go to 14');

      // The web client's amulet (shop.useDevilItem with its Target X and Y): the city is founded on that spot, an empty flat.
      { const W = require('../src/game/world'); me.title = 2; give('player.gen.castle.2');
        let spot = null; for (let i = 1000; i < 640000 && spot == null; i += 997){ const t = W.tileAt(srv.store, i); if (t.type === W.T.FLAT && !t.historic && !srv.store.db.tiles[i]) spot = i; }
        const taken = W.xy(srv.store.db.castles[castle.id].fieldId), at = W.xy(spot);
        const onCity = await c.call('shop.useDevilItem', { itemId: 'player.gen.castle.2', x: taken.x, y: taken.y });
        const made = await c.call('shop.useDevilItem', { itemId: 'player.gen.castle.2', x: at.x, y: at.y });
        const nc2 = srv.store.db.castles[made.castleId];
        ok(onCity.ok < 0 && /already stands/.test(onCity.errorMsg) && made.ok === 1 && nc2?.fieldId === spot && nc2.buildings[31]?.level === 12 && !me.items['player.gen.castle.2'] && srv.store.db.tiles[spot]?.castleId === nc2.id,
          `the web client's Silver Amulet founds its city on the spot asked for (${at.x},${at.y}), with a level 12 Rally Spot; not on another city ("${onCity.errorMsg}")`); }

      // Michelangelo's Script for level 10.
      const farm = Object.entries(city.buildings).find(([, b]) => b.typeId === 7);
      farm[1].level = 9;
      // (A chest or the Wheel of Fortune earlier in the run may have given one.)
      const scripts = me.items['consume.blueprint.1'] || 0; me.items['consume.blueprint.1'] = 0;
      const cond = await c.call('castle.checkOutUpgrade', { castleId: castle.id, positionId: Number(farm[0]) });
      me.items['consume.blueprint.1'] = scripts;
      ok(cond.conditionBean.items.some(i => i.id === 'consume.blueprint.1' && !i.successFlag), "upgrading to level 10 asks for a Michelangelo's Script");
      farm[1].level = 1;
      // Civil Code.
      give('player.pop.1.a'); city.pop = 10;
      const cc = await c.call('shop.useCastleGoods', { castleId: castle.id, itemId: 'player.pop.1.a' });
      ok(cc.ok === 1 && city.pop >= 110, 'Civil Code adds population');
    }

    // ---------- quests, ranks and titles ----------
    {
      const G = srv.game;
      me.title = 0;
      ok(me.prestige > 0, `building, research and training earn prestige (${Math.floor(me.prestige)})`);
      const types = await c.call('quest.getQuestType', { castleId: castle.id, type: 1 });
      const rebuild = types.types.find(t => t.typeId === 66);
      const names = types.types.map(t => t.name);
      ok(rebuild && rebuild.mainId === 1 && names[0] === 'Queen' && types.types[0].version === 2 && names.indexOf('Rebuild') === 1 && names.includes('Consolation') && names.includes('Promotion') && names.includes('Hero Gear'),
        'Routine Quests list the live game\'s categories in its order (Queen first, with the Age II badge; Rebuild is typeId 66 as the tutorial expects)');
      const WIKI = ['Queen', 'Rebuild', 'Commodity Gathering', 'Consolation', 'Resources Levy', 'Administration', 'Trading', 'Domain Expansion', 'Scientific Research', 'Alliance',
        'Correspondence', 'Hero Recruitment', 'Military Service', 'Scouting', 'Fortification', 'Colony', 'City Expansion', 'Rich Store', 'Transportation', 'Alarming',
        'Population Increase', 'Wealthy Society', 'Prestige Building', 'Item Purchase', 'Promotion', 'Battlefield', 'Guidelines', 'Military Operation', 'The Medals',
        'Be an Evonian', 'Stratagem', 'Achievement', 'Uprising', 'Hero Gear', 'Daily & Weekly'];
      const at = names.map(n => WIKI.indexOf(n));
      // (Uprising is off: the web client has no screens for uprisings or commissions; Fox, Nov 28 2026)
      ok(at.every((v, i) => v >= 0 && (i === 0 || v > at[i - 1])) && ['Colony', 'Scouting', 'Wealthy Society', 'Battlefield', 'Correspondence', 'Military Operation', 'Achievement', 'Stratagem'].every(n => names.includes(n))
        && !names.includes('Uprising'),
        'the categories follow the wiki\'s order; Correspondence (mail), Military Operation (wounded troops), Achievement and Stratagem show; Uprising doesn\'t');
      const listOf = async name => (await c.call('quest.getQuestList', { castleId: castle.id, typeId: types.types.find(t => t.name === name)?.typeId })).quests || [];
      const queenQ = await listOf('Queen');
      ok(queenQ.length === 1 && queenQ[0].questId === 601 && queenQ[0].targets[0].name.startsWith('Prestige reaches 1,000'), 'the Queen chain starts with Prestige 1,000, as on the wiki');
      const sci = (await listOf('Scientific Research')).map(x => x.questId), acadLv = G.logic.level(srv.store.db.castles[castle.id], 25);
      ok(sci.includes(45) && !sci.includes(63) && acadLv < 10, `a technology's quest opens once the Academy can research it (Academy ${acadLv}: Agriculture yes, Privateering no)`);
      const dom = await listOf('Domain Expansion');
      ok(dom.some(x => x.questId === 26 && /Primary Guidelines 1/.test(x.award)) && dom.some(x => x.questId === 535 && /Gold 10000/.test(x.award)), 'Domain Expansion holds the Town Hall upgrades and starter packages with the wiki\'s awards');
      const ally = await listOf('Alliance');
      ok(ally.some(x => x.questId === 64) && ally.some(x => x.questId === 66) && ally.some(x => x.questId === 67) && ally.every(x => [64, 66, 67].includes(x.questId)),
        `Alliance offers the Embassy (Join Alliance follows it), Chatting and the first Member Enrichment (m3.80: alliance quests are on) (${ally.map(x => x.questId)})`);
      const cons = await c.call('quest.getQuestList', { castleId: castle.id, typeId: types.types.find(t => t.name === 'Consolation').typeId });
      ok(cons.quests.map(x => x.name).join('|') === 'Disaster Relief|Pray for Your People|Bless for luck|Population Raising' && /Comforting/.test(cons.quests.find(x => x.questId === 6).manual),
        'Consolation holds the four comfort quests under their live names, with the live guide text');
      const heroTypes = await c.call('quest.getQuestType', { castleId: castle.id, type: 4 });
      ok(heroTypes.types.length === 1 && heroTypes.types[0].typeId === 1999999 && !heroTypes.types[0].isFinish, 'Hero Quests is never empty, so the client always redraws it (a guide entry when no hero is being hunted)');
      const list = await c.call('quest.getQuestList', { castleId: castle.id, typeId: 66 });
      const cot = list.quests.find(x => x.questId === 1);
      ok(cot && cot.name === 'Cottage Building' && cot.isFinish && cot.targets[0].finished && /Food 200/.test(cot.award), 'quest 1 is the client\'s Cottage Building, finished, with the client\'s reward');
      const food0 = city.res.food, guide0 = me.items['consume.2.a'] || 0;
      ok((await c.call('quest.award', { castleId: castle.id, questId: 1 })).ok === 1 && Math.round(city.res.food - food0) >= 199 && me.items['consume.2.a'] === guide0 + 1, 'claiming it pays the reward');
      const list2 = await c.call('quest.getQuestList', { castleId: castle.id, typeId: 66 });
      ok(!list2.quests.some(x => x.questId === 1) && list2.quests.some(x => x.questId === 2), 'the next quest in the chain (Upgrade Cottage) takes its place');
      ok((await c.call('quest.award', { castleId: castle.id, questId: 1 })).ok < 0, 'a quest can\'t be claimed twice');
      // Rank: Lieutenant needs Town Hall 2 and 10,000 gold.
      city.res.gold = 50000;
      c.order = [];
      const lt = await c.call('quest.award', { castleId: castle.id, questId: 194 });
      const info = c.order.find(m => m.cmd === 'server.PlayerInfoUpdate')?.data.playerInfo;
      ok(lt.ok === 1 && me.rank === 1 && Math.round(city.res.gold) <= 40000 && info?.office === 'Lieutenant', 'promotion to Lieutenant uses 10,000 gold and shows as the rank');
      // (Cross Medals won in earlier battles don't count here: random drops)
      const medals0 = me.items['hero.loyalty.1']; me.items['hero.loyalty.1'] = 0;
      const capDbg = { th: Object.values(city.buildings).find(b => b.typeId === 31)?.level, medals: medals0, rank: me.rank };
      const cap = await c.call('quest.award', { castleId: castle.id, questId: 195 });
      ok(cap.ok < 0 && /Town Hall|Cross Medal/.test(cap.errorMsg), 'Captain asks for Town Hall 4 and Cross Medals: ' + cap.errorMsg + (cap.ok < 0 ? '' : ' ' + JSON.stringify({ ...capDbg, cap })));
      me.items['hero.loyalty.1'] = medals0;
      // Title: Knight needs Lieutenant, 1,000 prestige, 20,000 gold, 10 Cross and 5 Rose Medals.
      me.prestige = Math.max(me.prestige, 1000); me.items['hero.loyalty.1'] = 10; me.items['hero.loyalty.2'] = 5; city.res.gold = 50000;
      c.order = [];
      const kn = await c.call('quest.award', { castleId: castle.id, questId: 199 });
      const info2 = c.order.find(m => m.cmd === 'server.PlayerInfoUpdate')?.data.playerInfo;
      ok(kn.ok === 1 && me.title === 1 && info2?.titleId === 1 && !me.items['hero.loyalty.1'] && !me.items['hero.loyalty.2'] && G.quests.maxCities(me) === 2, 'Knight uses the medals and gold, and lets you rule 2 cities');
      // Build City on a conquered flat: a free city slot, 250 Workers and 10,000 of each resource.
      {
        const fxy = world.xy(city.fieldId);
        let flat = null;
        for (let r = 1; r < 12 && !flat; r++) for (let dx = -r; dx <= r && !flat; dx++) for (const dy of [-r, r]){
          const id = world.idOf(fxy.x + dx, fxy.y + dy), t = world.tileAt(srv.store, id);
          if (t.type === world.T.FLAT && !srv.store.db.tiles[id] && !t.historic){ flat = id; break; }
        }
        const notMine = await c.call('city.constructCastle', { castleId: castle.id, fieldId: flat, isTroopBack: true });
        ok(notMine.ok < 0 && /Conquer this flat/.test(notMine.errorMsg), 'a city can only be built on a flat you hold: ' + notMine.errorMsg);
        srv.store.db.tiles[flat] = { type: world.T.FLAT, level: 3, ownerCastle: city.id }; city.valleys.push(flat);
        Object.assign(city.res, { food: 50000, wood: 20000, stone: 20000, iron: 20000, gold: 20000 }); city.troops.peasants = 300;
        const cities0 = me.castles.length;
        me.title = cities0 - 1;
        const full = await c.call('city.constructCastle', { castleId: castle.id, fieldId: flat, isTroopBack: true });
        ok(full.ok < 0 && /can rule/.test(full.errorMsg), 'building a city needs a free city slot from your title: ' + full.errorMsg);
        me.title = cities0; city.troops.peasants = 100;
        const few = await c.call('city.constructCastle', { castleId: castle.id, fieldId: flat, isTroopBack: true });
        ok(few.ok < 0 && /250 Workers|only have/.test(few.errorMsg), 'and 250 Workers: ' + few.errorMsg);
        city.troops.peasants = 300; city.res.iron = 5000;
        const poor = await c.call('city.constructCastle', { castleId: castle.id, fieldId: flat, isTroopBack: true });
        ok(poor.ok < 0 && /iron/.test(poor.errorMsg), 'and 10,000 of each resource: ' + poor.errorMsg);
        city.res.iron = 20000; c.order = [];
        const go = await c.call('city.constructCastle', { castleId: castle.id, fieldId: flat, isTroopBack: true });
        const march = Object.values(srv.store.db.armies).find(a => a.mission === 4 && a.target === flat);
        ok(go.ok === 1 && march && city.troops.peasants === 50 && city.res.stone < 15000 && city.res.gold < 15000 && c.order.some(m => m.cmd === 'server.SelfArmysUpdate' && m.data.armys.some(a => a.missionType === 4 && a.targetFieldId === flat)),
          'Build City sends 250 Workers with 10,000 of each resource to the flat' + (go.ok === 1 ? '' : ': ' + go.errorMsg));
        const again = await c.call('city.constructCastle', { castleId: castle.id, fieldId: flat, isTroopBack: true });
        ok(again.ok < 0 && /being built/.test(again.errorMsg), 'a second Build City on the same flat is refused while the first is on its way: ' + again.errorMsg);
        const add = await c.wait('server.CastleUpdate', 15000, d => d.updateType === 0 && d.castleBean.fieldId === flat).catch(() => null);
        const nc = srv.store.db.castles[me.castles[cities0]];
        const gone = c.order.find(m => m.cmd === 'server.CastleFieldUpdate' && m.data.updateType === 1 && m.data.bean.id === flat);
        ok(!!add && nc?.fieldId === flat && me.castles.length === cities0 + 1 && srv.store.db.tiles[flat]?.type === world.T.CASTLE && srv.store.db.tiles[flat].castleId === nc.id && !city.valleys.includes(flat) && !!gone,
          'the new city goes up on the flat, which leaves the valley list');
        ok(nc?.name === 'new', `the new city is called "new", as on the live game (${nc?.name})`);
        const near = (v, want) => Math.abs(v - want) < 50, rb = add?.data.castleBean.resource, nr = G.logic.rates(nc, me);
        ok(nc && Object.values(nc.buildings).length === 1 && nc.buildings['-1']?.typeId === 31 && nc.buildings['-1'].level === 1
          && ['food', 'wood', 'stone', 'iron'].every(k => near(nc.res[k], 100000)) && near(nc.res.gold, 68550) && nc.taxRate === 10 && Object.values(nc.commence).every(v => v === 80),
          'the new city starts as on the live game (a level 1 Town Hall only, 68,550 gold, 10% tax and 80% production rate), with 100,000 food, lumber, stone and iron (Fox, Nov 30 2026: "make new accounts and new cities start with 100k of each resource")');
        ok(nc?.troops.peasants === 250 && city.troops.peasants === 50 && !Object.values(srv.store.db.armies).some(a => a.mission === 4) && city.res.stone < 15000 && G.quests.maxCities(me) === me.castles.length,
          `the 250 Workers stay on in the new city and the materials are used up (${city.troops.peasants} workers left at home)`);
        ok(rb && rb.maxPopulation === 50 && rb.populationDirection === 0 && G.logic.popTarget(nc) === 45, 'with no Cottage the population limit is 50, and at 10% tax the population settles at 45 (90% of it)');
        nc.taxRate = 20;
        ok(G.logic.popTarget(nc) === 40 && G.beans.resource(nc, me).populationDirection === -1, 'raising the tax to 20% lowers that to 40, and the population falls');
        G.logic.settle(nc, me, nc.resAt + 3600000); nc.taxRate = 10;
        ok(Math.round(nc.pop) === 40, `and it settles there (${nc.pop.toFixed(1)})`);
        {
          // A brand-new lord's city with the server's default rules (the test world uses a richer start).
          const { DEFAULTS } = require('../src/rules'), tmp = { id: 'tmp-lord', name: 'Tmp', castles: [], techs: {}, items: {}, buffs: {} };
          const fc = G.createCastle(tmp, { start: DEFAULTS.start }), fr = G.beans.resource(fc, tmp);
          ok(Object.keys(fc.buildings).join() === '-1' && fc.buildings['-1'].typeId === 31 && fc.buildings['-1'].level === 1 && ['food', 'wood', 'stone', 'iron'].every(k => fr[k].amount === 100000 && fr[k].increaseRate === 100 * G.logic.speed)
            && fr.gold === 18771 && fr.texRate === 10 && fr.support === 90 && fr.complaint === 0 && fr.curPopulation === 45 && fr.maxPopulation === 50 && fr.taxIncome === Math.floor(4.5 * G.logic.speed) && Object.values(fc.commence).every(v => v === 80),
            `a new lord's city starts as on the live game, but with 100,000 food, lumber, stone and iron (Fox, Nov 30 2026): a level 1 Town Hall only, +100 of each an hour, 18,771 gold, 10% tax, 80% production rate, 45 of 50 people, loyalty 90/0 (${JSON.stringify({ gold: fr.gold, pop: fr.curPopulation, max: fr.maxPopulation, tax: fr.taxIncome })})`);
          delete srv.store.db.castles[fc.id]; delete srv.store.db.tiles[fc.fieldId];
        }
        ok(rb && rb.support === 90 && rb.complaint === 0 && rb.curPopulation === 45 && Math.round(nr.food) === 100 && G.logic.upkeep(nc) === 250 && Math.round(nr.wood) === 100 && Math.floor(nr.gold) === 4,
          `and its panel matches the live screenshot: loyalty 90/0, population 45, food -150 an hour (250 Workers' upkeep), 100 of the rest, 4 gold (${JSON.stringify({ s: rb?.support, c: rb?.complaint, pop: rb?.curPopulation, food: nr.food, up: nr.foodUpkeep, wood: nr.wood, gold: nr.gold })})`);
        me.title = 1;
      }
      // Fox (Nov 30 2026): "There should be a daily and weekly quest that awards an aries amulet. This should repeat
      // daily/weekly." The daily one shares its day with live's daily event (random event 1): one Amulet a day.
      {
        const AM = 'player.box.gambling.3', n = () => me.items[AM] || 0, qs = G.quests.state(me), now = G.now();
        delete me.eventTimes; qs.daily = ''; qs.weekly = '';
        const cat = (await c.call('quest.getQuestType', { castleId: castle.id, type: 1 })).types?.find(t => t.typeId === 100);
        const list = (await c.call('quest.getQuestList', { castleId: castle.id, typeId: 100 })).quests || [];
        const a0 = n(), d1 = await c.call('quest.award', { castleId: castle.id, questId: 1001 }), a1 = n();
        const d2 = await c.call('quest.award', { castleId: castle.id, questId: 1001 }), ev = await c.call('common.setEventDone', { id: 1 }), a2 = n();
        const after = (await c.call('quest.getQuestList', { castleId: castle.id, typeId: 100 })).quests || [];
        const w1 = await c.call('quest.award', { castleId: castle.id, questId: 1002 }), a3 = n(), w2 = await c.call('quest.award', { castleId: castle.id, questId: 1002 }), a4 = n();
        // the next day: the daily one again (not the weekly); the next week: the weekly one again
        qs.daily = G.quests.today(now - 86400000); me.eventTimes[1] -= 86400000;
        const d3 = await c.call('quest.award', { castleId: castle.id, questId: 1001 }), a5 = n(), w3 = await c.call('quest.award', { castleId: castle.id, questId: 1002 });
        qs.weekly = G.quests.week(now) - 1;
        const w4 = await c.call('quest.award', { castleId: castle.id, questId: 1002 }), a6 = n();
        // the event claimed first: the daily quest waits for tomorrow
        qs.daily = ''; me.eventTimes[1] = now - 86400000;
        const ev2 = await c.call('common.setEventDone', { id: 1 }), a7 = n(), d4 = await c.call('quest.award', { castleId: castle.id, questId: 1001 }), a8 = n();
        const wk = q => after.find(x => x.questId === q);
        ok(cat?.name === 'Daily & Weekly' && list.map(x => x.questId).join() === '1001,1002' && list.every(x => x.isFinish && /Aries Amulet 1/.test(x.award))
          && d1.ok === 1 && a1 === a0 + 1 && d2.ok < 0 && ev.ok === 1 && a2 === a1 && me.eventTimes[1] > 0
          && !wk(1001).isFinish && /Claimed for today\. The next Amulet comes at 00:00 server time\./.test(wk(1001).targets[0].name) && wk(1002).isFinish
          && w1.ok === 1 && a3 === a2 + 1 && w2.ok < 0 && a4 === a3 && d3.ok === 1 && a5 === a4 + 1 && w3.ok < 0 && w4.ok === 1 && a6 === a5 + 1
          && ev2.ok === 1 && a7 === a6 + 1 && d4.ok < 0 && a8 === a7,
          `the Daily & Weekly quests each give an Aries Amulet, again the next day and the next week; with live's daily event one a day either way (${[a0, a1, a2, a3, a4, a5, a6, a7, a8].join(' ')})`);
        ok(G.quests.week(Date.UTC(2026, 10, 30, 6, 0)) === G.quests.week(Date.UTC(2026, 11, 7, 5, 59)) && G.quests.week(Date.UTC(2026, 10, 30, 5, 59)) === G.quests.week(Date.UTC(2026, 10, 30, 6)) - 1,   // (Monday 00:00 Central: 06:00 UTC)
          'the weekly quest renews on Monday at the daily reset');
        qs.daily = ''; delete me.eventTimes;
      }
      // Live's daily Amulet (Fox's recordings): random event 1 in LoginResponse with when it was last done; its
      // Accept (common.setEventDone { id: 1 }) gives one Aries Amulet, once a day.
      {
        const before = me.items['player.box.gambling.3'] || 0; delete me.eventTimes;
        const ev0 = G.beans.randomEvents(me);
        const e1 = await c.call('common.setEventDone', { id: 1 }), mid = me.items['player.box.gambling.3'] || 0, ev1 = G.beans.randomEvents(me);
        const e2 = await c.call('common.setEventDone', { id: 1 }), after2 = me.items['player.box.gambling.3'] || 0;
        me.eventTimes[1] -= 86400000;
        const e3 = await c.call('common.setEventDone', { id: 1 }), after3 = me.items['player.box.gambling.3'] || 0;
        const e4 = await c.call('common.setEventDone', { id: 7 }), after4 = me.items['player.box.gambling.3'] || 0;
        ok(ev0.length === 41 && ev0[0].id === 1 && ev0[0].time === 0 && ev1[0].time > 0 && e1.ok === 1 && mid === before + 1 && e2.ok === 1 && after2 === mid && e3.ok === 1 && after3 === mid + 1 && e4.ok === 1 && after4 === after3 && me.eventTimes[7] > 0,
          `live's daily Aries Amulet: random event 1's Accept gives one, once a day (${before} -> ${mid} -> ${after2} -> next day ${after3}); other events give nothing`);
      }
      {
        // Times as live works them out (Fox's recordings, Nov 2026; test/live-timings.json): research, buildings,
        // troops (one troop in the Barracks list, and orders) and wall defenses, each with the research levels and
        // the mayor's attribute it depended on.
        const LT = JSON.parse(fs.readFileSync(path.join(__dirname, 'live-timings.json'), 'utf8')).samples;
        const hooks = G.logic.hooks, mayorWas = hooks.mayor, misses = [];
        // (this test server runs faster than live: the samples are worked out at live speed)
        const sp = [G.logic, G.research, G.troops, G.forts].map(x => x.speed); for (const x of [G.logic, G.research, G.troops, G.forts]) x.speed = 1;
        for (const sm of LT){
          const pp = { ...me, techs: { 8: sm.ms || 0, 5: sm.mc || 0, 17: sm.construction || 0 } };
          hooks.mayor = (cc, kind) => kind === 'attack' ? (sm.atk || 0) : kind === 'points:pol' ? (sm.pol || 0) : kind === 'points:int' ? (sm.int || 0) : 0;
          const ours = sm.k === 'research' ? G.research.seconds(pp, sm.id, sm.level, sm.int)
            : sm.k === 'build' ? G.logic.buildSeconds(pp, sm.id, sm.level, castle)
            : sm.k === 'troop' ? G.troops.condition(castle, pp, sm.id, sm.num).time
            : G.forts.condition(castle, pp, sm.id, 1).time;
          if (Math.abs(ours - sm.time) > (sm.k === 'build' ? 1 : 0)) misses.push(`${sm.k} ${sm.id}: live ${sm.time}, ours ${ours}`);
        }
        hooks.mayor = mayorWas; [G.logic, G.research, G.troops, G.forts].forEach((x, i) => { x.speed = sp[i]; });
        const kinds = {}; for (const sm of LT) kinds[sm.k] = (kinds[sm.k] || 0) + 1;
        ok(misses.length === 0, `research, building, training and wall-defense times match live's to the second (${Object.entries(kinds).map(([k, n]) => `${n} ${k}`).join(', ')}; Transporters and siege engines on Metal Casting, orders rounded per troop)${misses.length ? ': ' + misses.slice(0, 5).join('; ') : ''}`);
      }
      // The Medals (wiki): contribute your first Lion Medal for two more, 100 prestige and 10,000 food, once.
      me.items['hero.loyalty.3'] = 1; const pr0 = me.prestige;
      const lion = await c.call('quest.award', { castleId: castle.id, questId: 216 });
      const lion2 = await c.call('quest.award', { castleId: castle.id, questId: 216 });
      ok(lion.ok === 1 && me.items['hero.loyalty.3'] === 2 && Math.round(me.prestige - pr0) >= 100 && lion2.ok < 0, 'contributing a Lion Medal gives two back and 100 prestige, once');
      // Saves from before 0.3.15: quests whose ids changed are moved, once.
      const old = { quest: { done: { 600: 1, 300: 2, 610: 3, 611: 3, 1: 4 }, flags: {}, max: {}, daily: '', notified: { 5: 1 } } };
      ok(G.quests.upgrade(old) && old.quest.done[602] === 1 && old.quest.done[113] === 2 && !old.quest.done[600] && !old.quest.done[610] && !old.quest.done[611] && old.quest.done[1] === 4 && !G.quests.upgrade(old),
        'old saves: the old Queen and Walls quests move to their new ids and the old gear quests are cleared');
      ok(G.quests.helmFor({ sex: 0 }, 'player.box.hero.king') === 'player.box.hero.queen' && G.quests.helmFor({ sex: 1 }, 'player.box.hero.king') === 'player.box.hero.king',
        'the last Queen quest gives a lord the Gold Helm of Queen and a lady the Gold Helm of King (Fox)');
      const hr = await c.call('rank.getHeroRank', { pageSize: 10, pageNo: 1, sortType: 3, key: null });
      const cr = await c.call('rank.getCastleRank', { pageSize: 10, pageNo: 1, sortType: 1, key: null });
      const prt = await c.call('rank.getPlayerRank', { pageSize: 10, pageNo: 1, sortType: 1, key: null });
      ok(hr.beans.length >= 2 && hr.beans[0].kind === 'Tester' && hr.beans[0].power >= hr.beans[1].power && cr.beans[0].kind === 'Tester' && prt.beans[0].titleId === 1,
        'hero, city and lord rankings fill in and sort (heroes by attack, lords by title)');
      {
        // Fox's drop table (Oct 29 2026): each item rolled on its own, by the kind of place and its level.
        const A = G.armies, names = (kind, level, x = 0) => A.treasure(kind, level, () => x).map(f => G.items.name(f.id)).sort().join(', ');
        const want = (list) => list.slice().sort().join(', ');
        const n1 = names('npc', 1), n10 = names('npc', 10), v1 = names('valley', 1), v10 = names('valley', 10), h14 = names('historic', 14), h13 = names('historic', 13), pvp = names('pvp', 0);
        ok(n1 === want(['Cross Medal', 'Rose Medal', 'Delicate gem', 'Flawless gem', 'Taurus Amulet'])
          && n10 === want(['Courage Medal', 'Wisdom Medal', 'Freedom Medal', 'Justice Medal', 'Nation Medal', 'Delicate gem', 'Flawless gem', 'The Lost Armor Script', "Michelangelo's Script", 'Taurus Amulet', 'Pisces Amulet'])
          // (no gems at valleys: Fox, Dec 7 2026, "only npc cities should be dropping gems based on our drop table")
          && v1 === want(['Cross Medal', 'Rose Medal', 'Iron Ore', 'Wood', 'Crude Gemstone', 'Fabric', 'Thoroughbred', 'Aquarius Amulet'])
          && v10 === want(['Courage Medal', 'Wisdom Medal', 'Freedom Medal', 'Iron Ore', 'Wood', 'Crude Gemstone', 'Fabric', 'Thoroughbred', 'Aquarius Amulet'])
          && h14 === want(['Justice Medal', 'Nation Medal', 'The Lost Armor Script', "Michelangelo's Script"]) && h13 === names('historic', 12)
          && pvp === want(['Aries Amulet', 'Adv City Teleporter', 'War Teleporter', 'Stygandr’s Tools of the Destroyer']),
          `the drop table: NPC 1 ${n1}; NPC 10 ${n10}; valley 1 ${v1}; valley 10 ${v10}; Historic 14 ${h14}; lords ${pvp}`);
        // The chances themselves: at NPC 10 a roll of 0.55 finds only what has more than 55% (Delicate gem and, since
        // Fox doubled it on Dec 3 2026, The Lost Armor Script, 60%, and the Taurus Amulet, 100% since Dec 7 2026); the
        // achievements' treasure bonus raises them.
        // Amulets only from their own kinds of valley (Fox, Nov 29 2026), those of the resources it gives (Dec 3 2026):
        // Virgo (food) lakes and grasslands, Cancer (lumber) forests and swamps, Leo (stone) deserts and grasslands,
        // Gemini (iron) hills and swamps, a Grassland's or Swamp's two one at a time; Aquarius any valley, alongside;
        // Taurus NPC cities of every level, 12% to 100% (Fox, Dec 7 2026: "Farming NPC cities should on average be 50-75%
        // better than valley"), and Pisces 5 and up.
        const AMU = id => /Amulet/.test(G.items.name(id));
        // (every roll 0, so all that can turn up does; the pick among a oneOf's finds, the last roll, x)
        const at = (v, lv = 10, x = 0) => { let calls = 0; A.treasure('valley', lv, () => (calls++, 0), 0, v); let i = 0;
          return A.treasure('valley', lv, () => (++i < calls ? 0 : x), 0, v).filter(f => AMU(f.id)).map(f => G.items.name(f.id)).sort().join(', '); };
        // (a Grassland or Swamp: both roll, one is kept, the last roll picking which)
        const pickLow = v => at(v, 10, 0), pickHigh = v => at(v, 10, 0.99), seen = { grassland: new Set(), swamp: new Set() };
        for (const v of ['grassland', 'swamp']) for (let n = 0; n < 200; n++) seen[v].add(A.treasure('valley', 10, Math.random, 0, v).filter(f => AMU(f.id) && f.id !== 'player.box.gambling.1').map(f => G.items.name(f.id)).join('+'));
        ok(at('lake') === 'Aquarius Amulet, Virgo Amulet' && at('forest') === 'Aquarius Amulet, Cancer Amulet' && at('desert') === 'Aquarius Amulet, Leo Amulet' && at('hill') === 'Aquarius Amulet, Gemini Amulet' && at('flat') === 'Aquarius Amulet'
          && [pickLow('grassland'), pickHigh('grassland')].sort().join(' / ') === 'Aquarius Amulet, Leo Amulet / Aquarius Amulet, Virgo Amulet'
          && [pickLow('swamp'), pickHigh('swamp')].sort().join(' / ') === 'Aquarius Amulet, Cancer Amulet / Aquarius Amulet, Gemini Amulet'
          && [...seen.grassland].sort().join(',') === 'Leo Amulet,Virgo Amulet' && [...seen.swamp].sort().join(',') === 'Cancer Amulet,Gemini Amulet',
          `a Grassland drops a Virgo (food) or a Leo (stone) Amulet and a Swamp a Cancer (lumber) or a Gemini (iron), one at a time, with an Aquarius alongside; a Lake drops Virgo (Fox, Dec 3 2026)`);
        ok(at('lake') === 'Aquarius Amulet, Virgo Amulet' && at('forest') === 'Aquarius Amulet, Cancer Amulet'
          && at('desert') === 'Aquarius Amulet, Leo Amulet' && at('hill') === 'Aquarius Amulet, Gemini Amulet' && at('flat') === 'Aquarius Amulet'
          && A.treasure('valley', 1, () => 0.099, 0, 'hill').filter(f => AMU(f.id)).length === 2 && A.treasure('valley', 1, () => 0.1, 0, 'hill').filter(f => AMU(f.id)).length === 0
          && names('npc', 1, 0.119).split(', ').filter(x => /Amulet/.test(x)).join() === 'Taurus Amulet' && !A.treasure('npc', 1, () => 0.12).some(f => AMU(f.id))
          && names('npc', 4, 0.469).split(', ').filter(x => /Amulet/.test(x)).join() === 'Taurus Amulet' && !A.treasure('npc', 4, () => 0.47).some(f => AMU(f.id))
          && A.treasure('npc', 5, () => 0.049).filter(f => AMU(f.id)).length === 2 && names('npc', 5, 0.05).split(', ').filter(x => /Amulet/.test(x)).join() === 'Taurus Amulet'
          && !A.treasure('npc', 5, () => 0.58).some(f => AMU(f.id)) && names('npc', 10, 0.999).split(', ').filter(x => /Amulet/.test(x)).join() === 'Taurus Amulet',
          'amulets drop from their own kinds of valley (10% at level 1 to 100% at 10), Taurus from NPC cities of every level (12% to 100%) and Pisces from 5 (5% to 30%)');
        // Coordinated Attacks (automation) find half as much: each thing found is kept half the time (Fox, Nov 29 2026).
        { const many = Array.from({ length: 4000 }, () => ({ id: 'player.box.gambling.1', n: 1 })), kept = A.autoShare({ auto: {} }, many).length, own = A.autoShare({}, many).length;
          ok(kept > 1800 && kept < 2200 && own === 4000, `a Coordinated Attack keeps about half of what it finds (${kept} of 4,000), a lord's own attack all of it`); }
        ok(names('npc', 10, 0.55) === 'Delicate gem, Taurus Amulet, The Lost Armor Script' && names('npc', 10, 0.999) === 'Taurus Amulet' && names('pvp', 0, 0.099) === 'Aries Amulet' && names('pvp', 0, 0.1) === ''
          && A.treasure('npc', 10, () => 0.59, 10).length === 3 && A.treasure('npc', 10, () => 0.65, 10).length === 3 && A.treasure('npc', 10, () => 0.67, 10).length === 1
          && names('npc', 7, 0.04) === names('npc', 7, 0) && /Justice Medal/.test(names('npc', 7, 0.049)) && !/Justice Medal/.test(names('npc', 7, 0.05)) && !/Justice Medal|Nation Medal/.test(names('npc', 6, 0)),
          'each item drops at its own chance from the table, raised by the treasure bonus');
        // Only a won battle that killed at least a tenth of the place's full troops: the waves that wear down a city
        // already emptied find nothing (Fox).
        const dropsWas2 = G.rules.battleDrops; G.rules.battleDrops = { ...dropsWas2, items: { 'hero.loyalty.9': { npc: Array(10).fill(100) }, 'player.box.gambling.3': { pvp: 100 } } };
        const t10 = { id: world.idOf(4, 5), type: world.T.NPC, level: 10 }, full10 = Object.values(G.npc.full(t10).troops).reduce((a, n) => a + n, 0);
        const fight = (killed, won = true) => ({ attackerWon: won, def: [{ typeId: 3, count: killed, lose: killed }, { typeId: 14, count: 99999, lose: 99999, fort: true }] });
        const enough = A.battleTreasure(me, t10, null, fight(Math.ceil(full10 * 0.1)), Date.now()), tooFew = A.battleTreasure(me, t10, null, fight(Math.floor(full10 * 0.1) - 1), Date.now());
        const lost = A.battleTreasure(me, t10, null, fight(full10, false), Date.now());
        const lordCity = A.battleTreasure(me, { type: world.T.CASTLE }, { id: 1 }, { attackerWon: true, def: [{ typeId: 7, count: 100, lose: 10 }] }, Date.now());
        const lordEmpty = A.battleTreasure(me, { type: world.T.CASTLE }, { id: 1 }, { attackerWon: true, def: [{ typeId: 14, count: 50, lose: 50, fort: true }] }, Date.now());
        G.rules.battleDrops = dropsWas2;
        // (a lord's city: since 1.34.0 by what each side destroyed, armies.pvpTreasure, tested with the valleys' troops)
        ok(enough.length === 1 && tooFew.length === 0 && lost.length === 0 && lordCity.length === 0 && lordEmpty.length === 0,
          `treasure only from a won battle killing a tenth of the full troops (${full10.toLocaleString('en-US')} at NPC 10; fortifications don't count); a lord's city no longer by that rule`);
      }
      // More from the wiki's building pages.
      {
        const L = G.logic, rs = L.condition(city, me, 24, 2), saved = { ...me.techs };
        me.techs[15] = 10; const prot10 = L.protectedAmount({ buildings: { 1: { typeId: 3, level: 1 } } }, me); me.techs = saved;
        const transporter = G.rules.troopUnlock[8].find(x => x[0] === 'b' && x[1] === 2)[2];
        const tile = { id: 987654, type: 12, level: 1 }, db = { npc: {} }, now = Date.now();
        db.npc[tile.id] = { troops: { militia: 1 }, forts: {}, res: { food: 0, wood: 0, stone: 0, iron: 0, gold: 0 }, hitAt: now - 86400000 };
        const refilled = G.npc.state(db, tile, now).fresh === true;
        db.npc[tile.id] = { troops: { militia: 1 }, forts: {}, res: { food: 0, wood: 0, stone: 0, iron: 0, gold: 0 }, hitAt: now - 1000 };
        const notYet = !G.npc.state(db, tile, now).fresh;
        // An NPC city's goods take an hour of game time to grow back, whatever emptied them, and the daily reset doesn't
        // hurry them (Fox, Dec 3 2026: "regardless of method, it should always take 1 hour for the resources in an npc
        // city to fully regenerate"); its troops and defenses are full again at the reset.
        const sp = G.npc.speed; G.npc.speed = 1;
        const t5 = { id: 987655, type: world.T.NPC, level: 5 }, f5 = G.npc.full(t5, now), empty = { food: 0, wood: 0, stone: 0, iron: 0, gold: 0 };
        const at = (hitAt, when) => { db.npc[t5.id] = { troops: { militia: 1 }, forts: {}, res: { ...empty }, hitAt }; return G.npc.state(db, t5, when); };
        const rst = require('../src/game/daily').start(G.rules, G.npc.day(now) + 1);   // (the next daily reset)
        const half = at(rst - 7200000, rst - 7200000 + 1800000), whole = at(rst - 7200000, rst - 7200000 + 3600000);
        const overReset = at(rst - 600000, rst + 600000), afterReset = at(rst - 600000, rst - 600000 + 3600000);
        G.npc.speed = sp; delete db.npc[t5.id];
        const near = (a, b) => Math.abs(a - b) <= 1;
        ok(G.rules.npcRecoverHours === 1 && near(half.res.food, f5.res.food / 2) && near(half.res.gold, f5.res.gold / 2) && !half.fresh && whole.fresh === true
          && !overReset.fresh && JSON.stringify(overReset.troops) === JSON.stringify(f5.troops) && near(overReset.res.food, f5.res.food / 3) && afterReset.fresh === true,
          `an NPC city's goods take an hour to grow back (half in 30 minutes: ${half.res.food.toLocaleString('en-US')} of ${f5.res.food.toLocaleString('en-US')} food), the daily reset fills its troops but not its goods (${overReset.res.food.toLocaleString('en-US')} food 10 minutes after it)`);
        ok(rs.techs.some(t => t.id === 13 && t.level === 2) && Math.round(prot10) === Math.round(10000 * Math.pow(1.1, 10)) && transporter === 6 && (refilled || G.npc.day(now - 86400000) === G.npc.day(now)) && notYet,
          'Relief Station 2 needs Horseback Riding 2; Stockpile 10 protects 1.1^10 times as much; Transporters need Barracks 6; NPC cities are full again after the daily reset');
      }
      // Defenses after a battle (Fox's 27 live attacks on an NPC 8, Oct 25): it rebuilds 27% of the Archer Towers,
      // 45% of the Traps, 63% of the Rolling Logs and 72% of the Trebuchets it lost at once, and everything grows back
      // at full strength an hour; a Historic City rebuilds nothing at once and grows back about 10% an hour (Fox).
      {
        // (not across the daily reset, which fills NPC cities up again: in the hour after it, an hour later)
        const W = require('../src/game/world'), now = Date.now() + (G.npc.day(Date.now() - 3600000) !== G.npc.day(Date.now()) ? 3600000 : 0), npc8 = { id: W.idOf(611, 287), type: W.T.NPC, level: 8 }, hc = W.tileAt(srv.store, W.idOf(33, 165));
        const all = { arrowTower: 100, trap: 100, rollingLogs: 100, rockfall: 100 }, none = { arrowTower: 0, trap: 0, rollingLogs: 0, rockfall: 0 };
        const r8 = G.npc.repair(npc8, all, none), rh = G.npc.repair(hc, all, none);
        const sp = G.npc.speed; G.npc.speed = 1;
        const fullH = G.npc.full(hc, now).forts, k = Object.keys(fullH).find(x => fullH[x] >= 100);
        db.npc[hc.id] = { troops: {}, forts: { ...Object.fromEntries(Object.keys(fullH).map(x => [x, 0])) }, res: null, hitAt: now - 3600000 };
        const hcHour = G.npc.state(db, hc, now).forts[k] / fullH[k];
        db.npc[npc8.id] = { troops: {}, forts: { trap: 0 }, res: null, hitAt: now - 1800000 };
        const half8 = G.npc.state(db, npc8, now).forts.trap / G.npc.full(npc8, now).forts.trap;
        delete db.npc[hc.id]; delete db.npc[npc8.id]; G.npc.speed = sp;
        ok(r8.arrowTower === 27 && r8.trap === 45 && r8.rollingLogs === 63 && r8.rockfall === 72 && rh.trap === 0 && rh.rockfall === 0 && Math.abs(hcHour - 0.1) < 0.01 && Math.abs(half8 - 0.5) < 0.01,
          'an NPC 8 rebuilds 27% of its lost Archer Towers, 45% of its Traps, 63% of its Rolling Logs and 72% of its Trebuchets at once and grows back fully in an hour, as live; a Historic City\'s defenses only grow back, 10% an hour');
      }
      // Scouting (rules.scouting). Live (Fox): one Scout at a level 4 lake gets in; Informatics 1-4 see nothing, 5 sees troops as words.
      {
        const W = require('../src/game/world'), A = G.armies, reports = [], rep = (pl, r) => reports.push({ pl, r }), saved = { ...me.techs };
        const lake = { id: W.idOf(3, 3), type: W.T.LAKE, level: 4 };
        const run = (inf, tile, n = 1) => { me.techs[7] = inf; reports.length = 0; A.scout({ troops: { scouter: n }, target: tile.id }, me, city, null, tile, rep, Date.now()); return reports.find(x => x.pl === me).r.content; };
        const r4 = run(4, lake), r5 = run(5, lake), one = run(10, lake, 1);
        ok(/isFound="false" isSuccess="true"/.test(r4) && /<scoutInfo\/>/.test(r4) && !/troopStrType/.test(r4) && /troopStrType typeId="\d+" count="[A-Za-z]+"/.test(r5) && !/<resource/.test(r5)
          && /troopStrType typeId="\d+" count="\d+"/.test(one),
          'scouting a valley: always gets in; Informatics 4 at a level 4 lake sees nothing, 5 sees troops as words, 10 exact numbers with one Scout');
        // Fox's live reports, Informatics 6 and one Scout: level 1 exact with its hero, 2-3 exact, 4-5 words, 6-10 nothing.
        const v = L => ({ id: W.idOf(550 + L, 740), type: W.T.GRASSLAND, level: L });
        const s1 = run(6, v(1)), s3 = run(6, v(3)), s4 = run(6, v(4)), s5 = run(6, v(5)), s6 = run(6, v(6)), s10 = run(6, v(10));
        const kindsOf = x => [...x.matchAll(/troopStrType typeId="(\d+)" count="([^"]+)"/g)];
        const only = (x, ids, exact) => kindsOf(x).length > 0 && kindsOf(x).every(([, id, n]) => ids.includes(Number(id)) && (exact ? /^\d+$/.test(n) : /^[A-Za-z]+$/.test(n)));
        ok(only(s1, [3, 5], true) && /heroName="\w+" heroLevel="\d+"/.test(s1) && only(s3, [3, 5, 6], true) && !/heroName/.test(s3)
          && only(s4, [3, 5, 6], false) && only(s5, [3, 5, 6, 7], false) && /<scoutInfo\/>/.test(s6) && /<scoutInfo\/>/.test(s10)
          && /<battleInfo isAttack="true"\/>/.test(s1),
          'Informatics 6 with one Scout, as live: a level 1 valley shows its warriors and pikemen exactly, with its hero; level 3 exact; levels 4-5 in words (swordsmen from 3, archers from 5); 6-10 nothing');
        // Fox's live scouts (Oct 2026): a level 1 valley with 35 warriors and 12 pikemen, a level 2 flat with 51 and 17,
        // a level 3 with 90 pikemen: each a draw the model makes (kinds from the pool, counts / weights alike, the
        // strength within its level's range).
        const fits = (L, g) => { const w = G.rules.garrison.valley.random.weights, sh = Object.entries(g).map(([k, n]) => n / w[k]), sum = sh.reduce((a, b) => a + b, 0), base = 200 * Math.pow(1.92, L - 6);
          return Math.max(...sh) / Math.min(...sh) < 1.1 && sum >= base * 0.65 - 1 && sum <= base * 1.35 + 1; };
        const flat2 = G.npc.full({ type: W.T.FLAT, level: 2, id: 77 }).troops;
        ok(fits(1, { militia: 35, pikemen: 12 }) && fits(2, { militia: 51, pikemen: 17 }) && fits(3, { pikemen: 90 }) && fits(2, flat2) && Object.keys(flat2).every(k => ['militia', 'pikemen'].includes(k)),
          `live's valley scouts (35 warriors and 12 pikemen at 1, 51 and 17 at 2, 90 pikemen at 3) are draws the model makes; a level 2 flat here: ${JSON.stringify(flat2)}`);
        ok(['Few', 'Pack', 'Lots', 'Horde', 'Giga'].join() === [24, 25, 99, 100, 10000].map(n => A.scoutWord(n)).join(), 'amounts use the wiki\'s words (Few 1-24, Pack 25-49, Lots 50-99 ... Giga 10,000+)');
        // Fox's live scout reports (Oct 22 2026), 100 Scouts and Informatics 10: everything, exact, at NPC 1-10 and Historic Cities.
        const npc10 = { id: W.idOf(613, 291), type: W.T.NPC, level: 10 }, npc1 = { id: W.idOf(623, 285), type: W.T.NPC, level: 1 };
        const hc14 = W.tileAt(srv.store, W.idOf(33, 165));
        const r10 = run(10, npc10, 100), r1 = run(10, npc1, 100), r14 = run(10, hc14, 100), rep10 = reports.find(x => x.pl === me).r;
        const farms = xml => (xml.match(/buildingType type="7" levels="([\d,]+)"/) || [])[1]?.split(',') || [];
        ok(/troopStrType typeId="3" count="400000"/.test(r10) && /population="78000"/.test(r10) && /support="90"/.test(r10) && farms(r10).length === 37 && farms(r10)[0] === '10'
          && /buildingType type="1" levels="10(,10){19}"/.test(r10) && /heroName="\w+" heroLevel="\d+" heroUrl=""/.test(r10) && /gold="50000"/.test(r10)
          && /<battleInfo isAttack="true" unNomal="No defending troops found."><backTroop><troops><troopInfo typeId="4" remain="100"\/>/.test(r10),
          'scouting an NPC 10 with Informatics 10 and 100 Scouts shows everything as on the live game: exact troops, 78,000 people, loyalty 90, 20 Cottages and 37 Farms at level 10, its hero, "No defending troops found."');
        ok(/population="1000"/.test(r1) && /support="80"/.test(r1) && farms(r1).length === 10 && /troopStrType typeId="9" count="8"/.test(r1)
          && /troopStrType typeId="3" count="2800000"/.test(r14) && farms(r14).length === 37 && farms(r14)[0] === '14' && /buildingType type="2" levels="10"/.test(r14) && /heroName="Seneca" heroLevel="150"/.test(r14),
          'NPC 1: 1,000 people, loyalty 80, 10 Farms; a level 14 Historic City: exact with 100 Scouts, its Farms at 14 and its other buildings at 10, its leader (Seneca in Cordoba) at 150');
        // Fox's live reports (Oct 23 2026), Informatics 7 and one Scout: an NPC city compares against its level.
        const npcAt = L => ({ id: W.idOf(540 + L, 750), type: W.T.NPC, level: L }), i7 = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(L => L && run(7, npcAt(L)));
        let hc12 = null; for (let id = 0; id < 640000 && !hc12; id++){ const t = W.tileAt(srv.store, id); if (t.historic?.level === 12) hc12 = t; }
        const v12 = run(7, hc12), has = (xml, ...res) => res.every(re => re.test(xml)), lacks = (xml, ...res) => !res.some(re => re.test(xml));
        const noTroops = /troopStrType/, noForts = /fortificationsType/, noGold = /gold="/, noPop = /population="/, noHero = /heroName/, field = /buildingType type="[4-7]"/;
        ok(has(i7[7], /<resource /, /isFound="true" isSuccess="true"/, /remain="1"/) && lacks(i7[7], noGold, noPop, /<buildings>/, noTroops, noForts)
          && has(i7[6], /buildingType type="1" levels="6(,6){19}"/, /buildingType type="30" levels="6"/, /food="4000000"/) && lacks(i7[6], field, noGold, noPop, noTroops)
          && has(i7[5], /gold="25000"/, /population="25000"/, /support="90"/) && lacks(i7[5], field, noForts)
          && has(i7[4], /buildingType type="7" levels="4(,4){18}"/, /buildingType type="4" levels="4"/, /gold="20000"/) && lacks(i7[4], noForts, noTroops)
          && has(i7[3], /fortificationsType typeId="16" count="650"/, /fortificationsType typeId="14" count="2000"/) && lacks(i7[3], noTroops)
          && has(i7[2], /troopStrType typeId="3" count="50"/, /troopStrType typeId="9" count="25"/, /fortificationsType typeId="15" count="550"/) && lacks(i7[2], noHero)
          && has(i7[1], /troopStrType typeId="7" count="15"/) && lacks(i7[1], noHero)
          && /<scoutInfo\/>/.test(i7[8]) && /<scoutInfo\/>/.test(v12) && /unNomal="No defending troops found."/.test(v12),
          'Informatics 7 and one Scout, as live: NPC 7 only food/lumber/stone/iron; 6 adds buildings but no fields; 5 gold, population, loyalty; 4 the fields; 3 exact defenses; 2 exact troops; 1 still no hero; NPC 8 and a level 12 Historic City nothing');
        // Fox's live reports (Oct 23 2026), Informatics 10 and ONE Scout: everything at NPC 1, 2, 3 and 10.
        const one10 = run(10, npc10, 1), one3 = run(10, npcAt(3), 1), one14 = run(10, hc14, 1);
        ok(has(one10, /troopStrType typeId="3" count="400000"/, /fortificationsType typeId="17" count="2200"/, /fortificationsType typeId="18" count="1375"/, /heroName="\w+" heroLevel="\d+"/,
              /gold="50000"/, /population="78000"/, /buildingType type="7" levels="10(,10){36}"/, /remain="1"/)
          && has(one3, /troopStrType typeId="3" count="200"/, /troopStrType typeId="9" count="60"/, /fortificationsType typeId="16" count="650"/, /population="8000"/, /buildingType type="7" levels="3(,3){15}"/)
          && has(one14, /troopStrType typeId="3" count="2800000"/, /heroName="Seneca" heroLevel="150"/),
          'Informatics 10 and one Scout, as live: everything at NPC 10 (its hero too) and NPC 3, and at a level 14 Historic City');
        // Fox's live report (Oct 23 2026): Informatics 10 and one Scout at a level 10 desert show its exact troops,
        // with 0 for types it has lost, and its hero; no defenses, no stores, isFound false.
        const desert = { id: W.idOf(626, 291), type: W.T.DESERT, level: 10 }, d10 = run(10, desert, 1);
        const v5 = v(5); A.db.npc = A.db.npc || {}; A.db.npc[v5.id] = { hitAt: Date.now(), troops: { swordsmen: 0, archer: 30 }, forts: {} };
        const wiped = run(10, v5, 1); delete A.db.npc[v5.id];
        const NPCL = srv.game.npc, TID = { militia: 3, pikemen: 5, swordsmen: 6, archer: 7, lightCavalry: 9 };
        const g10 = NPCL.valley(10, desert.id, NPCL.day(Date.now()));
        ok(has(d10, ...Object.entries(g10).map(([k, n]) => new RegExp(`troopStrType typeId="${TID[k]}" count="${n}"`)), /heroName="\w+" heroLevel="\d+"/, /isFound="false" isSuccess="true"/) && lacks(d10, /<fortifications/, /<resource/, noGold, noPop)
          && has(wiped, /troopStrType typeId="6" count="0"/, /troopStrType typeId="7" count="30"/),
          `Informatics 10 and one Scout at a level 10 valley, as live: its exact troops (${JSON.stringify(g10)}) and its hero, no defenses or stores; a type it lost shows at 0`);
        // Every level (Fox's live scouts at 6-10, his recordings at 1, 2, 3 and 6): the kinds of the level's pool, each
        // there half the time, share the valley's strength; each kind's count is its share times its weight.
        const vr = srv.game.rules.garrison.valley.random, wts = vr.weights;
        let shapeOk = true, sums = {}, kindsBy = {}, nBy = {};
        for (let L = 1; L <= 10; L++) for (let id = 1; id <= 400; id++){
          const g = NPCL.valley(L, id * 7919, 3), kinds = Object.keys(g), shares = kinds.map(k => g[k] / wts[k]);
          if (kinds.length < 1 || kinds.some(k => !wts[k]) || (Math.max(...shares) - Math.min(...shares)) / Math.max(...shares) > 0.15 + 1 / Math.min(...kinds.map(k => g[k]))) shapeOk = false;
          sums[L] = (sums[L] || 0) + shares.reduce((a, b) => a + b, 0) / 400;
          for (const k of kinds) (kindsBy[L] = kindsBy[L] || new Set()).add(k);
          nBy[L] = nBy[L] || {}; nBy[L][kinds.length] = (nBy[L][kinds.length] || 0) + 1;
        }
        const near = (x, y) => x > y * 0.85 && x < y * 1.15, pool = L => [...kindsBy[L]].sort().join();
        ok(shapeOk && [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].every(L => near(sums[L], 200 * Math.pow(1.92, L - 6)))
          && pool(1) === 'militia,pikemen' && pool(3) === 'militia,pikemen,swordsmen' && pool(5) === 'archer,militia,pikemen,swordsmen' && pool(6) === 'archer,lightCavalry,militia,pikemen,swordsmen'
          && nBy[1][1] > nBy[1][2] * 1.6 && nBy[1][1] < nBy[1][2] * 2.5 && nBy[6][5] > 0,
          `valleys of every level: kinds from the level's pool, each there half the time, sharing the strength by the live weights (average ${[1, 2, 3, 6, 10].map(L => Math.round(sums[L])).join(', ')} cavalry's worth at 1, 2, 3, 6, 10; level 1 one kind ${nBy[1][1]} times, two ${nBy[1][2]})`);
        let realNpc = null; for (let id = 0; id < 640000 && !realNpc; id += 997){ const t = W.tileAt(srv.store, id); if (t.type === W.T.NPC && !t.historic) realNpc = t; }
        const npcName = A.placeName(realNpc.id), when = require('../src/game/reports').stamp(new Date(2026, 9, 22, 18, 58, 27).getTime());
        ok(rep10.title === 'Scout Reports' && /^Barbarian's city\(\d+,\d+\)$/.test(npcName) && when === '10/22 18:58:27',
          `scout reports are titled, named and timed as on the live game ("${rep10.title}", "${npcName}", "${when}")`);
        // A lord's city: Scouts fight Scouts.
        const rival = G.createPlayer({ name: 'Rival' }, { userName: 'Rival' }), rc = G.castlesOf(rival)[0], rt = W.tileAt(srv.store, rc.fieldId);
        me.techs[7] = 10;
        rc.troops.scouter = 500; reports.length = 0;
        const a1 = { troops: { scouter: 10 }, target: rc.fieldId }; A.scout(a1, me, city, null, rt, rep, Date.now());
        const lost = reports.find(x => x.pl === me).r.content, warned = reports.find(x => x.pl === rival)?.r.content || '';
        rc.troops.scouter = 0; reports.length = 0;
        const a2 = { troops: { scouter: 10 }, target: rc.fieldId }; A.scout(a2, me, city, null, rt, rep, Date.now());
        const got = reports.find(x => x.pl === me).r.content;
        // 1.26.2 (Fox, Dec 25 2026: "There are only 4 levels of report. Level 1 is Resources only. Level 2 is Resources
        // and Building levels. Level 3 is Resources, Building Levels, and Technologies. Level 4 is Resources, Building
        // Levels, Technologies, and Troop Counts."): equal or higher Informatics level 4, a level less each level below.
        rival.techs = { ...(rival.techs || {}), 7: 10 }; rc.troops.militia = 300; const fortsWas = rc.forts; rc.forts = { ...(rc.forts || {}), trap: 40 };
        const lv = inf => { me.techs[7] = inf; reports.length = 0; A.scout({ troops: { scouter: 10 }, target: rc.fieldId }, me, city, null, rt, rep, Date.now()); return reports.find(x => x.pl === me).r.content; };
        const eq = lv(10), m1 = lv(9), m2 = lv(8), m3 = lv(7), m7 = lv(3);
        delete rival.techs[7]; delete rc.troops.militia; rc.forts = fortsWas;
        me.techs = saved;
        const hasR = (x, ...k) => k.every(t => ({ res: /<resource /, gold: /gold="/, bld: /<buildingType /, tech: /<techType /, troops: /troopStrType/, forts: /<fortifications/, pop: /population="/ })[t].test(x));
        const onlyR = (x, ...k) => hasR(x, ...k) && ['res', 'gold', 'bld', 'tech', 'troops', 'forts', 'pop'].filter(t => !k.includes(t)).every(t => !hasR(x, t));
        ok(onlyR(eq, 'res', 'gold', 'pop', 'bld', 'tech', 'troops', 'forts') && /count="300"/.test(eq) && /count="40"/.test(eq) && onlyR(m1, 'res', 'gold', 'pop', 'bld', 'tech') && onlyR(m2, 'res', 'gold', 'pop', 'bld') && onlyR(m3, 'res', 'gold', 'pop') && onlyR(m7, 'res', 'gold', 'pop'),
          'scouting a lord gets one of retail\'s four reports: equal Informatics level 4 (resources, buildings, technologies, troops), 1 below level 3, 2 below level 2, 3 or more below level 1 (resources); defenses come with the troops, population and loyalty with the resources');
        ok(a1.troops.scouter === 0 && rc.troops.scouter === 0 && /isFound="true" isSuccess="false"/.test(lost) && !/scoutInfo/.test(lost) && /isAttack="false" isSuccess="false"/.test(warned)
          && a2.troops.scouter === 10 && /isSuccess="true"/.test(got) && /<buildings>/.test(got) && /<resource /.test(got) && /<scoutInfo[^>]*>[\s\S]*<troops[\s>\/]/.test(got) && /population="/.test(got),
          'scouting a lord: outnumbered Scouts die and bring nothing back; unopposed, Informatics 10 against 0 gets the full report (resources, buildings, troops)');
      }
    }

    // ---------- Town Hall ----------
    c.order = [];
    ok((await c.call('interior.taxation', { castleId: castle.id, typeId: 1 })).ok === 1, 'Levy works');
    ok(c.order.some(m => m.cmd === 'server.NewFinishedQuest'), 'levying gold finishes the Gold levy quest and the Quests button is told at once');
    const levy2 = await c.call('interior.taxation', { castleId: castle.id, typeId: 1 });
    ok(levy2.ok === -34, 'and has a cooldown');
    ok((await c.call('interior.pacifyPeople', { castleId: castle.id, typeId: 2 })).ok === 1, 'Comfort works');
    {
      // Boost Population: 10% of the population limit at once (Fox, Dec 1 2026), up to the limit; the same 15 minutes.
      const city = G.db.castles[castle.id], keep = { pop: city.pop, food: city.res.food, cd: { ...(city.cooldowns || {}) } }, max = G.logic.popMax(city);
      delete city.cooldowns.pacify; city.pop = 0; city.res.food = max * 2;
      const b1 = await c.call('interior.pacifyPeople', { castleId: castle.id, typeId: 4 }), got = city.pop;
      const b2 = await c.call('interior.pacifyPeople', { castleId: castle.id, typeId: 4 });
      delete city.cooldowns.pacify; city.pop = max - 5; await c.call('interior.pacifyPeople', { castleId: castle.id, typeId: 4 }); const top = city.pop;
      city.pop = keep.pop; city.res.food = keep.food; city.cooldowns = keep.cd;
      ok(b1.ok === 1 && got >= Math.floor(max * 0.1) && got - Math.floor(max * 0.1) < 2 && b2.ok === -34 && /Try again in \d+ minute/.test(b2.errorMsg) && Math.abs(top - max) < 1,
        `Boost Population adds 10% of the population limit (${Math.floor(got)} of ${max}), up to the limit, with its 15 minute wait`);
    }

    const quests = await c.call('quest.getQuestList', { castleId: castle.id, typeId: 1 });
    ok(quests.ok === 1, 'unimplemented read gets an empty, successful reply');
    const unsupported = await c.call('common.noSuchCommand', { castleId: castle.id });
    ok(unsupported.ok === -1 && /doesn't support/.test(unsupported.errorMsg), 'unimplemented action is refused with a clear message');
    // Mail (MailWin): Inbox (1), System (2), Sent (3); unread counts reach the client in server.NewMail.
    {
      const G = srv.game, other = G.createPlayer({ name: 'Penpal' }, { userName: 'Penpal' });
      const bad = await c.call('mail.sendMail', { username: 'Nobody Here', title: 'hi', content: 'x' });
      const long = await c.call('mail.sendMail', { username: 'penpal', title: 'hi', content: 'x'.repeat(501) });
      const sent = await c.call('mail.sendMail', { username: 'penpal', title: 'Hello there', content: 'First letter.' });
      const pin = G.mail.page(other, 1, 1, 10), mine = await c.call('mail.receiveMailList', { pageNo: 1, type: 3, pageSize: 10 });
      ok(bad.ok < 0 && /no lord called/.test(bad.errorMsg) && long.ok < 0 && sent.ok === 1 && pin.mails.length === 1 && pin.mails[0].sender === me.name && pin.mails[0].isRead === 0
        && G.mail.counts(other).count_inbox === 1 && mine.mails[0]?.receiver === 'Penpal' && mine.mails[0].title === 'Hello there' && G.quests.state(me).flags.mail,
        'mail reaches another lord by name (any case), lands unread in the Inbox, shows in your Sent box, and ticks the Correspondence quest');
      G.mail.send(other, me.name, 'Re: Hello there', 'Got it.');
      const pushed = await c.wait('server.NewMail', 4000, x => x.count_inbox >= 1);
      const inbox = await c.call('mail.receiveMailList', { pageNo: 1, type: 1, pageSize: 10 }), id = inbox.mails[0]?.mailid;
      const read = await c.call('mail.readMail', { mailId: id });
      G.mail.system(me, 'Welcome', 'A system note.');
      const sys = await c.call('mail.receiveMailList', { pageNo: 1, type: 2, pageSize: 10 });
      const marked = await c.call('mail.readOverMailList', { mailIds: String(sys.mails[0]?.mailid) });
      const del = await c.call('mail.deleteMail', { str_mailid: `${id},${sys.mails[0]?.mailid}` });
      const after = await c.call('mail.receiveMailList', { pageNo: 1, type: 1, pageSize: 10 });
      ok(pushed.data.count_inbox >= 1 && read.ok === 1 && read.content === 'Got it.' && read.sender === 'Penpal' && G.mail.find(me, id) === null && sys.mails[0]?.title === 'Welcome'
        && marked.ok === 1 && del.ok === 1 && !after.mails.some(m => m.mailid === id) && G.mail.page(other, 3, 1, 10).mails.length === 1,
        'a reply is pushed as new mail; reading shows the text; System mails have their own box; marking and deleting work, and deleting your copy leaves the sender\'s');
    }
    // The Marketplace: one order book, a 0.5% fee on every post, trades at the waiting order's price, 30 minutes to deliver.
    {
      const G = srv.game, M = G.market, trader = G.createPlayer({ name: 'Trader' }, { userName: 'Trader' }), tc = G.castlesOf(trader)[0];
      const putMarket = (cc, L) => { const free = [...Array(32).keys()].find(i => !cc.buildings[i]); cc.buildings[free] = { ...cc.buildings['-1'], typeId: 23, level: L }; return free; };
      const myPos = Object.keys(city.buildings).find(k => city.buildings[k].typeId === 23) ?? putMarket(city, 1), myWas = city.buildings[myPos].level;
      city.buildings[myPos].level = 1; putMarket(tc, 2);
      city.res.food = 5000; city.res.gold = 1000; tc.res.gold = 10000;
      const sell = await c.call('trade.newTrade', { castleId: castle.id, resType: 0, tradeType: 1, amount: 1000, price: '2' });
      const second = await c.call('trade.newTrade', { castleId: castle.id, resType: 0, tradeType: 1, amount: 10, price: '2' });
      const mine = await c.call('trade.getMyTradeList', { castleId: castle.id }), look = await c.call('trade.searchTrades', { resType: 0 });
      const okSell = sell.ok === 1 && second.ok < 0 && /holds? 1 pending order/.test(second.errorMsg) && mine.trades.length === 1 && mine.trades[0].tradeTypeName === 'Sell'
        && Math.abs(city.res.food - 4000) < 50 && Math.abs(city.res.gold - (1000 - 10)) < 50 && look.sellers.at(-1)?.price === 2 && look.sellers.at(-1).amount === 1000;
      ok(okSell, 'posting an offer reserves the food and charges the 0.5% fee (10 gold on 2,000); a level 1 Marketplace holds one order; the offer shows among the lowest five');
      {
        // m3.127: the listing's order, as live's (CC2): bids highest first; the five lowest offers, also highest first.
        const db = M.db().orders, ids = [];
        for (const [type, price] of [[0, 0.09], [0, 0.1], [1, 0.103], [1, 0.107], [1, 0.105], [1, 0.2], [1, 0.104], [1, 0.106], [1, 0.3]]){ const id = 'ord' + ids.length; ids.push(id); db[id] = { id, castleId: -1, playerId: -1, resType: 3, tradeType: type, amount: 1000, price, dealed: 0 }; }
        const ls = M.search(3); for (const id of ids) delete db[id];
        ok(ls.buyers.map(x => x.price).join() === '0.1,0.09' && ls.sellers.map(x => x.price).join() === '0.107,0.106,0.105,0.104,0.103',
          `the market listing comes as live's: bids ${ls.buyers.map(x => x.price).join(' ')}, offers ${ls.sellers.map(x => x.price).join(' ')} (the lowest last)`);
      }
      const gold0 = city.res.gold;
      const bought = M.post(tc, trader, 0, 0, 600, '3');
      const ship = M.shipsOf(tc)[0], left = M.ordersOf(city)[0];
      ok(!Array.isArray(bought) && Math.abs(city.res.gold - (gold0 + 1200)) < 1 && Math.abs(tc.res.gold - (10000 - 1800 - 9 + 600)) < 1 && ship?.amount === 600 && left?.dealed === 600
        && (me.reports || []).some(r => r.type === 0 && /Sold 600 food for 1,200 gold/.test(r.title) && /<tradeReport tradeType="Sell" dealedAmount="600" resName="Food" gold="1200"\/>/.test(r.content)),
        'a higher bid trades at the offer\'s price: the seller gets 1,200 gold at once, the buyer his 600 back and a shipment of 600 food on its way, and both get a trade report');
      const fleet = await (async () => { trader.items['consume.transaction.1'] = 1; const f0 = tc.res.food; const r = M.speedUp(tc, trader, ship.id); return !Array.isArray(r) && tc.res.food === f0 + 600 && !M.shipsOf(tc).length; })();
      const cancel = await c.call('trade.cancelTrade', { castleId: castle.id, tradeId: left.id });
      ok(fleet && cancel.ok === 1 && city.res.food >= 4300 && !M.ordersOf(city).length && G.quests.state(me).flags.sell,
        'a Merchant Fleet delivers a shipment at once; cancelling returns the 400 food not traded');
      const slow = M.post(tc, trader, 1, 1, 50, '1'), buy2 = M.post(city, me, 1, 0, 50, '1'), s2 = M.shipsOf(city)[0];
      const w0 = city.res.wood; M.tick(s2.endTime - 1); const early = city.res.wood === w0; M.tick(s2.endTime);
      ok(!Array.isArray(slow) && !Array.isArray(buy2) && Math.abs((s2.endTime - Date.now()) - 30 * 60000 / G.logic.speed) < 5000 && early && city.res.wood === w0 + 50,
        'bought lumber arrives after the 30-minute shipment');
      city.buildings[myPos].level = myWas;
    }
    // Wounded troops (Fox's live NPC 8 reports): a tenth of the losses, cured in the Hospital (Rally Spot) at Scout 69,
    // Archer 140, Cavalry 285, Cataphract 875 gold; Auto Heal cures them right after the battle.
    {
      const G = srv.game, A = G.armies, now = Date.now(), live = { scouter: 855, archer: 1027, lightCavalry: 1000, heavyCavalry: 1000 };
      const die = G.rules.wounded.diePerHour; G.rules.wounded.diePerHour = 0;   // the test clock runs fast
      city.wounded = {}; me.autoHeal = false;
      A.wound(city, me, live, now);
      const w = A.woundedWhole(city, now);
      const pushed = c.wait('server.InjuredTroopUpdate', 4000, x => x.troop.archer === 102);
      await c.call('army.getInjuredTroop', { castleId: castle.id });
      const upd = (await pushed).data;
      ok(w.scouter === 85 && w.archer === 102 && w.lightCavalry === 100 && w.heavyCavalry === 100 && upd.goldNeed === 136145 && upd.troop.archer === 102,
        'a battle that loses 855 Scouts, 1,027 archers, 1,000 cavalry and 1,000 cataphracts leaves 85, 102, 100 and 100 wounded, and curing them costs 136,145 gold, as live');
      G.logic.settle(city, me, Date.now()); city.res.gold = 1000;
      const poor = await c.call('army.cureInjuredTroop', { castleId: castle.id });
      city.res.gold = 200000; const arch0 = city.troops.archer || 0;
      const cured = await c.call('army.cureInjuredTroop', { castleId: castle.id });
      ok(poor.ok < 0 && /136,145 gold/.test(poor.errorMsg) && cured.ok === 1 && city.troops.archer === arch0 + 102 && Math.abs(city.res.gold - (200000 - 136145)) < 50
        && !Object.keys(A.woundedWhole(city, Date.now())).length && G.quests.state(me).flags.cure, 'curing takes the gold and puts the wounded back in the army (and ticks Heal the Wounded)');
      A.wound(city, me, { militia: 500 }, now);
      const dis = await c.call('army.disbandInjuredTroop', { castleId: castle.id });
      G.rules.wounded.diePerHour = die; city.wounded = { archer: 100 }; city.woundedAt = now - 3600000 / G.logic.speed;
      const hourLater = A.woundedWhole(city, now).archer;
      const autoOn = await c.call('common.setAutoHeal', { autoHeal: true });
      city.wounded = { scouter: 10 }; city.woundedAt = now; city.res.gold = 100000; const sc0 = city.troops.scouter || 0;
      const healed = A.wound(city, me, { archer: 50 }, now), xml = require('../src/game/reports').battleXml({ round: 3, isAttack: true, won: true, injuredPer: 10, autoHeal: A.healXml(healed, city), attacker: { units: [] }, defender: { units: [] } });
      ok(dis.ok === 1 && hourLater === 90 && autoOn.ok === 1 && me.autoHeal === true && G.beans.player(me, G.castlesOf(me), Date.now()).autoHeal === true && healed && healed.gold === 10 * 69 + 5 * 140 && city.troops.scouter === sc0 + 10
        && /injuredPer="10"/.test(xml) && /<autoHeal des="All of your wounded troops in the [^"]+ were automatically healed." gold="1390"><troopUnit typeId="4" count="10"\/><troopUnit typeId="7" count="5"\/>/.test(xml),
        'disbanding clears the wounded; untreated, a tenth die each hour; with Auto Heal on every wounded troop in the city is cured after the battle and the report says so as live');
      me.autoHeal = false; city.wounded = {};
    }
    // Historic City policies (PoliciesView; the client's texts): 30% of gold, 50% of idle population, 20% of food, 5% of
    // a troop branch (Draft) or 10% disbanded (Disarmament); a level 12 has 4 a day within 9 miles (Evony Advanced Guide).
    {
      const G = srv.game, P = G.policies, pw = city.powerLevel;
      city.powerLevel = 3; city.policies = null;
      const { x: cx, y: cy } = world.xy(city.fieldId), at = (x, y) => world.idOf(((x % 800) + 800) % 800, ((y % 800) + 800) % 800);
      let near = null, far = null;
      for (let r = 1; r <= 9 && !near; r++) for (let dx = -r; dx <= r && !near; dx++) for (const dy of [-r, r]){ const t = world.tileAt(srv.store, at(cx + dx, cy + dy)); if (t.type === world.T.NPC && !t.historic && !srv.store.db.tiles[t.id]) near = t; }
      // (The city's random spot may have no NPC city within 9 miles: then a flat nearby stands in for one.)
      let madeNpc = null;
      if (!near) for (let r = 1; r <= 9 && !near; r++) for (let dx = -r; dx <= r && !near; dx++) for (const dy of [-r, r]){ const id = at(cx + dx, cy + dy), t = world.tileAt(srv.store, id); if (t.type === world.T.FLAT && !t.historic && !srv.store.db.tiles[id]){ srv.store.db.tiles[id] = { type: world.T.NPC, level: 5 }; madeNpc = id; near = world.tileAt(srv.store, id); } }
      for (let dx = 40; dx < 120 && !far; dx++){ const t = world.tileAt(srv.store, at(cx + dx, cy)); if (t.type === world.T.NPC && !t.historic) far = t; }
      const st0 = G.npc.state(srv.store.db, near, Date.now()), gold0 = st0.res.gold, food0 = st0.res.food, big = P.taken(st0.troops), n0 = st0.troops[big];
      const left0 = await c.call('capital.getLeftPoliciesTimes', { castleId: castle.id });
      const cityGold = city.res.gold;
      const tax = await c.call('capital.levyTaxes', { castleId: castle.id, targetFieldId: near.id });
      const draft = await c.call('capital.levyArmy', { castleId: castle.id, targetFieldId: near.id });
      const food = await c.call('capital.levyFood', { castleId: castle.id, targetFieldId: near.id });
      const pop = await c.call('capital.levyPopulation', { castleId: castle.id, targetFieldId: near.id });
      const fifth = await c.call('capital.reduceArmaments', { castleId: castle.id, targetFieldId: near.id });
      const used = await c.call('capital.getUsedPoliciesTimes', { castleId: castle.id });
      ok(left0.amount === 4 && tax.ok === 1 && tax.amount === Math.floor(gold0 * 0.3) && city.res.gold >= cityGold + tax.amount - 2000 && draft.amount === Math.floor(n0 * 0.05) && draft.armyType === P.troopName(big)
        && food.amount === Math.floor(food0 * 0.2) && pop.amount === Math.floor(G.npc.survey(near).population * 0.5) && fifth.ok < 0 && /all its 4 policies/.test(fifth.errorMsg) && used.amount === 4
        && draft.amount > 0,
        `a level 12 Historic City's policies on an NPC city take 30% of its gold (${tax.amount}), 5% of its biggest branch (${draft.amount} ${draft.armyType}), 20% of its food and 50% of its people, 4 a day`);
      city.policies = null;
      const tooFar = far && await c.call('capital.levyTaxes', { castleId: castle.id, targetFieldId: far.id });
      city.powerLevel = 4;
      const notHC = await c.call('capital.levyTaxes', { castleId: castle.id, targetFieldId: near.id });
      city.powerLevel = 3; G.rules.policies.range[12] = 400;
      const penpal = G.db.players[Object.keys(G.db.players).find(id => G.db.players[id].name === 'Penpal')], pc = G.castlesOf(penpal)[0];
      pc.troops.archer = 1000;
      // The field window shows Policies on a lord's city only when the bean says canPolicy (Fox's tester, Nov 25 2026).
      { const me = G.db.players[city.playerId], their = G.mapBean({ player: me }, world.tileAt(srv.store, pc.fieldId)), own = G.mapBean({ player: me }, world.tileAt(srv.store, city.fieldId));
        ok(their.canPolicy === true && own.canPolicy === false, "another lord's city on the map can take policies (canPolicy), your own can't"); }
      const disarm = await c.call('capital.reduceArmaments', { castleId: castle.id, targetFieldId: pc.fieldId });
      // Policies only go down (Fox, live, Nov 19 2026): not on a Historic City of the same level or higher.
      const pcPower = pc.powerLevel, r14 = G.rules.policies.range[14];
      pc.powerLevel = 3; city.policies = null; const same = await c.call('capital.levyTaxes', { castleId: castle.id, targetFieldId: pc.fieldId });
      pc.powerLevel = 2; city.policies = null; const higher = await c.call('capital.levyTaxes', { castleId: castle.id, targetFieldId: pc.fieldId });
      city.powerLevel = 2; G.rules.policies.range[14] = 400; pc.powerLevel = 3; city.policies = null;
      const lower = await c.call('capital.levyTaxes', { castleId: castle.id, targetFieldId: pc.fieldId });
      if (pcPower === undefined) delete pc.powerLevel; else pc.powerLevel = pcPower;
      city.powerLevel = 3; G.rules.policies.range[14] = r14; city.policies = null;
      ok(same.ok < 0 && higher.ok < 0 && /below your Historic City's level \(12\); that is a level 12/.test(same.errorMsg) && /level 14 Historic City/.test(higher.errorMsg) && lower.ok === 1,
        `policies only go down: a level 12 can't use them on another 12 or a 14, a 14 can on a 12 (${same.errorMsg})`);
      // 1.18.10 (Fox, Dec 19 2026: a 14 against an NPC 12, a 16 against an NPC 14 and so on get Tax Imposition, Pop.
      // Redeployment and Food Levy): an unclaimed Historic City below the issuing city takes those three, not Draft or
      // Disarmament, nor any from a city of its level or lower; the Policies window offers just those three there.
      {
        const hcOf = L => { for (let id = 0; id < world.SIZE * world.SIZE; id++){ const h = world.historicAt(id); if (h && h.level === L) return id; } };
        const npc12 = hcOf(12), npc14 = hcOf(14), r14 = G.rules.policies.range[14], r12 = G.rules.policies.range[12];
        G.rules.policies.range[14] = 400; G.rules.policies.range[12] = 400;
        city.powerLevel = 2; city.policies = null;
        const tax = await c.call('capital.levyTaxes', { castleId: castle.id, targetFieldId: npc12 });
        const food = await c.call('capital.levyFood', { castleId: castle.id, targetFieldId: npc12 });
        const pop = await c.call('capital.levyPopulation', { castleId: castle.id, targetFieldId: npc12 });
        const draft = await c.call('capital.levyArmy', { castleId: castle.id, targetFieldId: npc12 });
        const disarm = await c.call('capital.reduceArmaments', { castleId: castle.id, targetFieldId: npc12 });
        const level14 = await c.call('capital.levyTaxes', { castleId: castle.id, targetFieldId: npc14 });
        city.powerLevel = 3; city.policies = null;
        const from12 = await c.call('capital.levyTaxes', { castleId: castle.id, targetFieldId: npc12 });
        G.rules.policies.range[14] = r14; G.rules.policies.range[12] = r12; city.policies = null;
        const bean = G.mapBean({ player: G.db.players[city.playerId] }, world.tileAt(srv.store, npc12));
        const pubP = path.join(__dirname, '..', 'public'), jsP = fs.readFileSync(path.join(pubP, 'assets', fs.readFileSync(path.join(pubP, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(tax.ok === 1 && food.ok === 1 && pop.ok === 1 && draft.ok < 0 && /Draft can't be used on a Historic City/.test(draft.errorMsg) && disarm.ok < 0
          && level14.ok < 0 && /level 14 Historic City/.test(level14.errorMsg) && from12.ok < 0 && /that is a level 12/.test(from12.errorMsg)
          && bean.npc === true && Number(bean.powerLevel) === 3
          && jsP.includes('gt=!!Le&&(P?!$||Bi(F)<Bi(Le.powerlevel):fw(') && jsP.includes('H("field.getOtherFieldInfo",{castleId:e,fieldId:Y*ut+X})')
          && jsP.includes('(aowNpcHC?gw.filter(I=>I.key!=="army"&&I.key!=="reduce"):gw)') && jsP.includes('aowAbove=aowTLv>0&&c>0&&aowTLv>=c'),
          `a level 14 Historic City can tax (${tax.amount} gold), levy and redeploy an unclaimed level 12, not draft or disarm it (${draft.errorMsg}), nor touch an unclaimed 14, nor a 12 another 12; the Policies window offers only those three on an unclaimed Historic City below it (patch-hc-policies.py)`);
      }
      { // Fox's tester Nap (Nov 26 2026): a city takes one policy every 24 hours, whoever issues it; the next day it can take another.
        G.rules.policies.targetHours = 24; city.policies = null; delete G.db.policyTargets; const T0 = Date.now(), Pn = G.policies || P;
        // (the city's last policy is moved back in time, not the clock forward: the cities would settle a day ahead)
        const lord = G.db.players[city.playerId], key = `c${pc.id}`, back = ms => { G.db.policyTargets[key] -= ms; };
        const first = Pn.use(city, lord, 'tax', pc.fieldId, T0);
        city.policies = null; const second = Pn.use(city, lord, 'disarm', pc.fieldId, T0);
        back(23 * 3600e3 + 30 * 60e3); city.policies = null; const late = Pn.use(city, lord, 'tax', pc.fieldId, T0);
        city.policies = null; const other = Pn.use(city, lord, 'tax', near.id, T0);
        city.policies = null; const npcAgain = Pn.use(city, lord, 'food', near.id, T0);   // (an NPC city: any number, Fox)
        back(30 * 60e3 + 1000); city.policies = null; const nextDay = Pn.use(city, lord, 'tax', pc.fieldId, T0);
        G.rules.policies.targetHours = 0; city.policies = null;
        ok(!Array.isArray(first) && Array.isArray(second) && /already had a policy used on it in the last 24 hours\. Try again in 24 hours/.test(second[1]) && Array.isArray(late) && /Try again in 30 minutes/.test(late[1])
          && !Array.isArray(other) && !Array.isArray(npcAgain) && !Array.isArray(nextDay),
          `a lord's city takes one policy every 24 hours, whoever issues it ("${second[1]}"), and again a day later; an NPC city takes them one after another`); }
      G.rules.policies.range[12] = 9;
      ok((!far || (tooFar.ok < 0 && /draft area \(9 miles/.test(tooFar.errorMsg))) && notHC.ok < 0 && /Historic City/.test(notHC.errorMsg) && disarm.ok === 1 && disarm.amount === 100 && disarm.armyType === 'Archer'
        && pc.troops.archer === 900 && (penpal.reports || []).some(r => /used Disarmament on/.test(r.title) && /<policyReport detail="[^"]*100 Archer disbanded/.test(r.content)),
        'policies need a Historic City and a target in its draft area; Disarmament on another lord disbands 10% of his biggest branch and he gets a policy report');
      // Which branch Draft and Disarmament take, and the undraftable numbers (the Evony Advanced Guide; the branch's
      // count x experience value wraps negative in a 32-bit int). Fox's colony S1 on live: no troops to draft.
      const S1 = { batteringRam: 1100300000, peasants: 1100000000, scouter: 1099573192, ballista: 900447024, heavyCavalry: 846332741, swordsmen: 805733600,
        militia: 804144608, pikemen: 801008608, lightCavalry: 756000405, archer: 701114961, carriage: 452118153, catapult: 23439512 };
      const D = G.rules.draft, d0 = { ...D };
      const byCount = [P.taken({ militia: 1000000, archer: 300000 }), P.taken({ peasants: 9544371 }), P.taken({ peasants: 9544372 }), P.taken({ peasants: 19088743 }),
        P.taken({ peasants: 19088744 }), P.taken({ batteringRam: 156180, militia: 1 }), P.taken({ batteringRam: 156181, militia: 1 }), P.taken(S1), P.taken({}),
        P.taken({ militia: 5000000, batteringRam: 156181 })];
      D.pick = 'worth'; const byWorth = [P.taken({ militia: 1000000, archer: 300000 }), P.taken(S1)];
      D.pick = 'count'; D.anyBlocks = true; const shield = P.taken({ militia: 5000000, batteringRam: 156181 });
      // Age of War has no undraftable numbers (Fox, Nov 25 2026; his tester's Draft on his city: "There are no troops").
      D.undraftable = false;
      const fox = { peasants: 1000000000, militia: 995704780, scouter: 1000100000, pikemen: 995128430, swordsmen: 0, archer: 1000100000,
        lightCavalry: 1000011000, heavyCavalry: 1000068000, carriage: 1000064000, ballista: 1993156000, batteringRam: 1000100000, catapult: 1002427000 };
      const none = [P.taken(S1), P.taken({ peasants: 9544372 }), P.taken({ batteringRam: 156181, militia: 1 }), P.taken({ catapult: 120349760 }), P.taken(fox), P.taken({})];
      D.anyBlocks = true; const noShield = P.taken({ militia: 5000000, batteringRam: 156181 });
      Object.assign(D, d0);
      ok(none.join() === 'batteringRam,peasants,batteringRam,catapult,ballista,' && noShield === 'militia',
        `with draft.undraftable off (Age of War) every number can be drafted: S1's Rams, 9,544,372 Workers, 120,349,760 Catapults, the biggest of Fox's 1-2 billion stacks (${none.join(' ')})`);
      // Fox's catapult cities on live (Nov 16-17 2026): 120,318,924 is draftable, 120,349,760 isn't (120,333,136 to
      // 120,407,186 aren't). His CC2 cities, with 2.1 billion of every troop, can be drafted: the stacks are level, and the
      // first branch, Workers, is draftable at 2,147,483,647 (and at 2,100,000,000).
      const every = n => Object.fromEntries(Object.values(G.data.troops).map(t => [t.field, n]));
      const cats = [P.taken({ catapult: 120318924 }), P.taken({ catapult: 120333135 }), P.taken({ catapult: 120333136 }), P.taken({ catapult: 120349760 }),
        P.taken({ catapult: 120407186 }), P.taken({ catapult: 120407187 }), P.taken(every(2147483647)), P.taken(every(2100000000))];
      ok(cats.join() === 'catapult,catapult,,,,catapult,peasants,peasants',
        `catapults are undraftable from 120,333,136 to 120,407,186; 2.1 billion of every troop drafts Workers (${cats.join(' ')})`);
      ok(byCount.join() === 'militia,peasants,,,peasants,batteringRam,,,,militia' && byWorth.join() === 'archer,' && shield === null && P.noTroops('disarm') === 'There are no troops in the city',
        `Draft takes the biggest branch (1,000,000 Warriors before 300,000 Archers; by worth the Archers), unless it is at an undraftable number (9,544,372 to 19,088,743 Workers, 156,181 Rams): then there are no troops to draft, as on Fox's colony S1 (${byCount.join(' ')})`);
      city.powerLevel = pw; city.policies = null;
      if (madeNpc != null){ delete srv.store.db.tiles[madeNpc]; delete srv.store.db.npc[madeNpc]; }
    }
    // War (the client's FieldInfoWin, PlayerInfo, war bar and texts): a lord's ordinary city can be attacked only in
    // wartime, which begins 30 minutes after the declaration and lasts 48 hours; new lords are protected.
    {
      const G = srv.game, W = G.war, A = G.armies, db = srv.store.db, created = me.createdAt;
      const foe = G.createPlayer({ name: 'Rival' }, { userName: 'Rival' }), fc = G.castlesOf(foe)[0];
      heroObj.status = 0; if (!G.heroes.find(city, heroObj.id)) G.heroes.list(city).push(heroObj);
      me.createdAt = Date.now() - 8 * 86400000;
      const onNew = await c.call('common.declaredWarAgainstPlayer', { playerId: foe.id });
      const rel0 = await c.call('common.getRelationship', { playerId: foe.id });
      city.troops.scouter = (city.troops.scouter || 0) + 5;
      const spyNew = await c.call('army.newArmy', { castleId: castle.id, newArmyBean: { missionType: 3, heroId: -1, targetPoint: fc.fieldId, troops: { scouter: 5 }, resource: {}, restTime: 0 } });
      const thWas = fc.buildings['-1'].level; fc.buildings['-1'].level = 5; const thEnds = !W.beginner(foe); fc.buildings['-1'].level = thWas;
      foe.createdAt = Date.now() - 8 * 86400000;
      const can = await c.call('common.getCanDeclaredWarAgainstPlayer', { playerId: foe.id });
      const peaceSeen = (await c.call('field.getOtherFieldInfo', { fieldId: fc.fieldId })).bean;
      fc.troops = { militia: 10 }; city.troops.lightCavalry = (city.troops.lightCavalry || 0) + 200;
      const army = { castleId: castle.id, newArmyBean: { missionType: 5, heroId: hero.id, targetPoint: fc.fieldId, troops: { lightCavalry: 100 }, resource: {}, restTime: 0 } };
      const peace = await c.call('army.newArmy', army);
      const bar = c.wait('server.DeclaredWarUpdate', 4000, x => x.declaredWarBeans.some(b => b.playerName === 'Rival' && b.status === 1));
      const flag = c.wait('server.DeclaredWarStatusChange', 4000, x => x.userName === 'Rival' && x.status === 1);
      const dec = await c.call('common.declaredWarAgainstPlayer', { playerId: foe.id });
      const again = await c.call('common.declaredWarAgainstPlayer', { playerId: foe.id });
      const b1 = (await bar.catch(() => null))?.data, f1 = (await flag.catch(() => null))?.data, rec = W.between(me, foe);
      const early = await c.call('army.newArmy', army);
      const seen = await c.call('field.getOtherFieldInfo', { fieldId: fc.fieldId }), st = await c.call('common.getPlayerDeclaredWarStatus', { playerId: foe.id });
      const mine = (me.reports || []).find(r => /You have declared war against Rival/.test(r.title)), theirs = (foe.reports || []).find(r => /has declared war against you/.test(r.title));
      const login = G.beans.player(me, G.castlesOf(me), Date.now()).declaredWarBeans.find(b => b.playerName === 'Rival');
      ok(onNew.ok < 0 && /against new players/.test(onNew.errorMsg) && spyNew.ok < 0 && /Beginner's Protection and can't be scouted/.test(spyNew.errorMsg) && rel0.freshman === true && rel0.canDeclaredWar === false && rel0.allianceRelation === 2 && thEnds && can.isCanDeclaredWar === true
        && peace.ok < 0 && /not at war with Rival/.test(peace.errorMsg) && dec.ok === 1 && again.ok < 0 && /already declared war/.test(again.errorMsg) && b1 && f1
        && early.ok < 0 && /War begins in/.test(early.errorMsg) && seen.bean.declaredWarStatus === 1 && seen.bean.declaredWarStartTime === rec.declaredAt && seen.bean.relation === 2 && seen.bean.canDeclaredWar === false
        && st.status === 1 && login?.status === 1 && login.endTime - login.startTime === 30 * 60000
        && /<declaredWarReport myself="true" startTime="[^"]+" endTime="[^"]+"\/>/.test(mine?.content || '') && mine.targetPos === 'Rival' && /myself="false"/.test(theirs?.content || ''),
        'a new lord (7 days, or until a Town Hall 5) can\'t be declared on or scouted; without a war his city can\'t be attacked; Declare War starts 30 minutes of preparation, the war bar and both reports');
      // Wartime: thirty minutes after the declaration, for 48 hours.
      const warOn = c.wait('server.DeclaredWarStatusChange', 4000, x => x.userName === 'Rival' && x.status === 2);
      rec.declaredAt = Date.now() - 31 * 60000;
      const w2 = (await warOn.catch(() => null))?.data, fb = W.beans(foe)[0];
      const go = await c.call('army.newArmy', army);
      const march = Object.values(db.armies).find(a => a.playerId === me.id && a.target === fc.fieldId && a.direction === 1);
      const warSeen = (await c.call('field.getOtherFieldInfo', { fieldId: fc.fieldId })).bean;
      const toThird = W.cityState(foe, { id: -1, name: 'Onlooker' });   // (a lord at war with nobody)
      ok(peaceSeen.declaredWarStatus === 3 && peaceSeen.relation === 2 && peaceSeen.canOccupy === false && peaceSeen.state === 1 && seen.bean.canOccupy === false
        && peaceSeen.canSend === false && peaceSeen.canTrans === false && warSeen.canSend === false && warSeen.canTrans === false
        && warSeen.declaredWarStatus === 2 && warSeen.canOccupy === true && warSeen.state === 4 && toThird === 1,
        'a lord you aren\'t at war with shows Peacetime, Declare War and no Colonize or Reinforce; at war he shows you Wartime and Colonize (no Transport), and everyone else still Peacetime, as on live');
      ok(w2 && W.status(me, foe) === 2 && fb?.status === 2 && fb.endTime - fb.startTime === 48 * 3600000 && fb.playerName === me.name && go.ok === 1 && march,
        'thirty minutes after the declaration the war begins for 48 hours, and the lord\'s city can be attacked' + (go.errorMsg ? ': ' + go.errorMsg : ''));
      // Incoming armies, as the target's Beacon Tower sees them.
      const slot = [...Array(32).keys()].find(i => !fc.buildings[i]);
      const at = L => { if (L) fc.buildings[slot] = { ...fc.buildings['-1'], typeId: 30, level: L }; else delete fc.buildings[slot]; return G.armies.enemies(foe)[0] || null; };
      const e0 = at(0), e1 = at(1), e6 = at(6), e7 = at(7), e8 = at(8), e9 = at(9);
      ok(!e0 && e1 && e1.king === null && e1.startFieldId === -1 && e1.reachTime === 0 && e1.missionType === 0 && e1.troop.lightCavalry === '0'
        && e6.king === me.name && e6.missionType === 5 && e6.startFieldId === city.fieldId && e6.reachTime === march.reachTime && e6.troop.lightCavalry === '?' && e6.hero === null
        && e7.troop.lightCavalry !== '?' && e7.troop.lightCavalry !== '100' && e8.troop.lightCavalry === '100' && e8.hero === null && e9.hero === hero.name && e9.heroLevel > 0
        && G.beans.castle(fc, foe).hasEnemy === true && G.beans.player(foe, [fc], Date.now()).enemyArmys.length === 1,
        `the target sees the incoming attack in its Beacon Tower's detail: level 1 only that it comes, 6 the kinds of troops, 7 roughly how many (${e7?.troop.lightCavalry}), 8 exactly, 9 the hero`);
      delete fc.buildings[slot];
      await c.call('army.callBackArmy', { castleId: castle.id, armyId: march.id }); march.reachTime = Date.now();
      await (async () => { for (let i = 0; i < 100 && db.armies[march.id]; i++) await sleep(50); })();
      // A Truce shields the lord; the war ends after 48 hours.
      foe.buffs = foe.buffs || {}; foe.buffs.PlayerPeaceBuff = Date.now() + 3600000; const tr = W.cantAttack(me, fc, Date.now()); delete foe.buffs.PlayerPeaceBuff;
      const hc = { ...fc, powerLevel: 3 }, open = W.cantAttack(me, hc, Date.now());
      rec.declaredAt = Date.now() - 30 * 60000 - 48 * 3600000 - 1000; W.tick(Date.now());
      const after = W.cantAttack(me, fc, Date.now());
      foe.buffs.PlayerPeaceBuff = Date.now() + 3600000; const trNew = W.cantDeclare(me, foe, Date.now()); delete foe.buffs.PlayerPeaceBuff;
      ok(!db.armies[march.id] && tr && /Truce/.test(tr[1]) && open === null && !W.between(me, foe) && W.status(me, foe) === 3 && after && /not at war/.test(after[1]) && !W.beans(me).length
        && trNew && /in Truce/.test(trNew[1]),
        'a lord under a Truce Agreement can\'t be attacked or declared on; a held Historic City needs no war; after 48 hours the war is over');
      me.createdAt = created;
    }
    // Colonies (the client's colony windows and texts; Fox: an 8-hour Colonization Period, a limit by title, the army
    // comes home after the Stabilization battle, 5% of production as tribute).
    {
      const G = srv.game, A = G.armies, CL = G.colonies, db = srv.store.db, sp = G.logic.speed, titleWas = me.title || 0;
      const vassal = G.createPlayer({ name: 'Vassal' }, { userName: 'Vassal' }), vc = G.castlesOf(vassal)[0];
      const other = G.createPlayer({ name: 'Freeman' }, { userName: 'Freeman' }), oc = G.castlesOf(other)[0];
      const waitFor = async (cond, ms = 8000) => { for (let i = 0; i < ms / 50 && !cond(); i++) await sleep(50); return cond(); };
      const reportOf = (pl, re) => (pl.reports || []).find(r => re.test(r.title));
      heroObj.status = 0; if (!G.heroes.find(city, heroObj.id)) G.heroes.list(city).push(heroObj);
      vc.troops = { militia: 20 }; vc.forts = {}; city.troops.lightCavalry = 20000; me.title = 0;
      // At war with the Vassal (war.js), 31 minutes after the declaration.
      const createdWas = me.createdAt; me.createdAt = vassal.createdAt = Date.now() - 8 * 86400000; city.res.food = Math.max(city.res.food, 200000);
      G.war.declare(me, vassal, Date.now() - 31 * 60000);
      const perRally = G.rules.rallyArmiesPerLevel; G.rules.rallyArmiesPerLevel = 5;   // a stationed army counts as one out
      const own = CL.cantColonize(me, city, world.tileAt(srv.store, city.fieldId), Date.now()), npc = CL.cantColonize(me, city, { type: world.T.NPC }, Date.now());
      const noHero = await c.call('army.newArmy', { castleId: castle.id, newArmyBean: { missionType: 7, heroId: -1, targetPoint: vc.fieldId, troops: { lightCavalry: 10 }, resource: {}, restTime: 0 } });
      const pushed = c.wait('server.ColonyUpdate', 15000, x => x.castleId === castle.id && x.colonyBeans.some(b => b.castleId === vc.id && b.status === 1));
      const go = await c.call('army.newArmy', { castleId: castle.id, newArmyBean: { missionType: 7, heroId: hero.id, targetPoint: vc.fieldId, troops: { lightCavalry: 10000 }, resource: {}, restTime: 0 } });
      const march = Object.values(db.armies).find(a => a.playerId === me.id && a.mission === 7);
      G.rules.colonies.max = 1; const limit = CL.cantColonize(me, city, world.tileAt(srv.store, oc.fieldId), Date.now()); G.rules.colonies.max = null;
      const unlimited = CL.limit(me, city);
      if (march) march.reachTime = Date.now();
      const parked = await waitFor(() => march && march.direction === 3);
      const rec = CL.ofColony(vc), cu = (await pushed.catch(() => null))?.data, mine = (me.reports || [])[0], theirs = (vassal.reports || [])[0];
      ok(own && npc && /NPC cities/.test(npc[1]) && noHero.ok < 0 && /needs a hero/.test(noHero.errorMsg) && go.ok === 1 && limit && /Tributary cities have reached the limit/.test(limit[1]) && unlimited === null
        && parked && rec && rec.status === 1 && march.reachTime === rec.endTime && Math.abs(rec.endTime - rec.startTime - 8 * 3600000 / sp) < 2 && cu && cu.colonyBeans[0].relation === 3
        && /isColonial="true"/.test(mine?.content || '') && /colonialStartTime="\d\d\/\d\d \d\d:\d\d:\d\d" colonialEndTime=/.test(mine.content) && !/backTroop/.test(mine.content) && /began colonizing/.test(mine.title)
        && /isColonial="true"/.test(theirs?.content || '') && /isAttack="false"/.test(theirs.content) && /honor="0"/.test(mine.content) && /honor="0"/.test(theirs.content),
        'a won Colonize attack starts the 8-hour Colonization Period: the army stays in the city, both reports say so (with no honor), and the colony bar gets its timer; there is no colony limit unless the rules set one' + (limit ? '' : ' (no limit message)'));
      // The map and the city list.
      const seen = await c.call('field.getOtherFieldInfo', { fieldId: vc.fieldId }), fresh = await c.call('field.getOtherFieldInfo', { fieldId: oc.fieldId });
      ok(seen.bean.colonialRelation === 3 && seen.bean.colonialStatus === 1 && fresh.bean.colonialRelation === 1 && fresh.bean.canColonize === true && G.beans.castle(city, me).colonyBeans[0]?.status === 1,
        'the map shows the city being colonized (relation 3) and an ordinary city as free to colonize (relation 1)');
      // Reinforcements join the stationed army; the Stabilization battle makes the city a Protectorate and the army comes home.
      const rf = await c.call('army.newArmy', { castleId: castle.id, newArmyBean: { missionType: 2, heroId: -1, targetPoint: vc.fieldId, troops: { lightCavalry: 100 }, resource: {}, restTime: 0 } });
      const reinf = Object.values(db.armies).find(a => a.playerId === me.id && a.mission === 2 && a.target === vc.fieldId);
      if (reinf) reinf.reachTime = Date.now();
      const joined = await waitFor(() => reinf && reinf.direction === 3 && rec.armies.length === 2);
      ok(rf.ok === 1 && joined && reinf.reachTime === rec.endTime, 'Send to the city being colonized joins the colonizing army there' + (rf.errorMsg ? ': ' + rf.errorMsg : ''));
      rec.endTime = Date.now() - 1; march.reachTime = reinf.reachTime = rec.endTime;
      const stab = await waitFor(() => rec.status === 2);
      const sr = reportOf(me, /is now your Protectorate/), vr = reportOf(vassal, /became .*Protectorate/);
      ok(stab && march.direction === 2 && reinf.direction === 2 && march.reachTime > Date.now() && !rec.armies.length && /isSuppress="true"/.test(sr?.content || '') && /isAttackSuccess="true"/.test(sr.content)
        && /isSuppress="true"/.test(vr?.content || '') && CL.colonization(vc) === 2 && CL.colonization(city) === 1 && G.beans.castle(vc, vassal).colonization === 2,
        'at the end of the period the Stabilization battle is fought: won, the city is a Protectorate (colonization 2, the suzerain 1) and the troops head home');
      march.reachTime = reinf.reachTime = Date.now(); await waitFor(() => !db.armies[march.id] && !db.armies[reinf.id]);
      // Tribute: 5% of the colony's production, paid by it and received by the suzerain.
      const now = Date.now(), raw = G.logic.rates(vc, vassal, now, true), paid = G.logic.rates(vc, vassal, now), got = G.logic.rates(city, me, now), rb = G.beans.resource(vc, vassal);
      ok(Math.abs(paid.tribute.food + raw.food * 0.05) < 1e-6 && Math.abs(got.tribute.food - raw.food * 0.05) < 1e-6 && Math.abs(paid.food - raw.food * 0.95) < 1e-6 && rb.colonyFood < 0 && rb.colonyFood === Math.round(-raw.food * 0.05 * sp)
        && G.beans.resource(city, me).colonyFood === Math.round(raw.food * 0.05 * sp),
        `a Protectorate pays 5% of its production as tribute (${rb.colonyFood} food an hour) and its suzerain receives it`);
      // The colony can't colonize, and its suzerain can't attack it while it is quiet.
      const bound = CL.cantColonize(vassal, vc, world.tileAt(srv.store, oc.fieldId), Date.now());
      const hitIt = await c.call('army.newArmy', { castleId: castle.id, newArmyBean: { missionType: 5, heroId: hero.id, targetPoint: vc.fieldId, troops: { lightCavalry: 100 }, resource: {}, restTime: 0 } });
      ok(bound && /regain your freedom/.test(bound[1]) && hitIt.ok < 0 && /your Protectorate/.test(hitIt.errorMsg) && CL.mapFields(city, vassal).colonialRelation === 2 && CL.mapFields(vc, vassal).colonialRelation === 2,
        'a colony must regain its freedom before it colonizes, the suzerain can\'t attack a quiet Protectorate, and the colony\'s lord sees Uprise on both cities');
      // Policies: one a day per colony, 10% each.
      const list = await c.call('colony.getColonialCastlesInfo', { castleId: castle.id });
      vc.res.gold = 10000; G.logic.settle(vc, vassal, Date.now()); const vg = vc.res.gold;
      const tax = await c.call('colony.levyTaxes', { castleId: castle.id, targetCastleId: vc.id });
      const again = await c.call('colony.levyFood', { castleId: castle.id, targetCastleId: vc.id });
      rec.policyDay = null; vc.troops = { archer: 500 }; const arch0 = city.troops.archer || 0;
      const draft = await c.call('colony.levyArmy', { castleId: castle.id, targetCastleId: vc.id });
      const imp = reportOf(vassal, /used Tax Imposition/);
      ok(list.colonyBeans[0]?.isCanLevy === true && list.colonyBeans[0].relation === 3 && list.colonyBeans[0].status === 2 && /^\d+,\d+$/.test(list.colonyBeans[0].position)
        && tax.ok === 1 && Math.abs(tax.amount - Math.floor(vg * 0.1)) <= 5 && again.ok < 0 && /already used a policy/.test(again.errorMsg) && draft.amount === 50 && draft.armyType === 'Archer' && city.troops.archer === arch0 + 50
        && /<ImpositionReport isColony="true" suzerain="[^"]+" colony="[^"]+" food="0" lumber="0" stone="0" iron="0" gold="\d+"\/>/.test(imp?.content || ''),
        'colony policies take 10% (Tax Imposition, Draft 50 of 500 archers), one a day per colony, and the colony gets an imposition report');
      // Fox's colony S1 on live (scouted Nov 10, drafted Nov 11 2026): "no troops to draft", and that day's policy on
      // it was used up. Disarmament the same.
      {
        const keep = { troops: vc.troops, res: { ...vc.res } }, a1 = city.troops.archer || 0;
        rec.policyDay = null;
        vc.troops = { batteringRam: 1100300000, peasants: 1100000000, scouter: 1099573192, ballista: 900447024, heavyCavalry: 846332741, swordsmen: 805733600,
          militia: 804144608, pikemen: 801008608, lightCavalry: 756000405, archer: 701114961, carriage: 452118153, catapult: 23439512 };
        const s1 = await c.call('colony.levyArmy', { castleId: castle.id, targetCastleId: vc.id });
        const tax2 = await c.call('colony.levyTaxes', { castleId: castle.id, targetCastleId: vc.id });
        rec.policyDay = null;
        const no2 = await c.call('colony.reduceArmaments', { castleId: castle.id, targetCastleId: vc.id });
        const used2 = !CL.policyLeft(rec, Date.now());
        ok(s1.ok < 0 && s1.errorMsg === 'There are no troops in the city' && tax2.ok < 0 && /already used a policy/.test(tax2.errorMsg) && no2.ok < 0 && no2.errorMsg === 'There are no troops in the city' && used2
          && (city.troops.archer || 0) === a1 && vc.troops.batteringRam === 1100300000 && vc.troops.archer === 701114961,
          `Fox's colony S1, whose 1,100,300,000 Rams are at an undraftable number: "${s1.errorMsg}", and the day's policy on it is used up (as live); Disarmament the same`);
        // Age of War (draft.undraftable off): the same colony is drafted, 10% of its Rams.
        G.rules.draft.undraftable = false; rec.policyDay = null; const rams0 = city.troops.batteringRam;
        const s1ok = await c.call('colony.levyArmy', { castleId: castle.id, targetCastleId: vc.id });
        G.rules.draft.undraftable = true;
        const ramsGot = (city.troops.batteringRam || 0) - (rams0 || 0);
        if (rams0 === undefined) delete city.troops.batteringRam; else city.troops.batteringRam = rams0;
        ok(s1ok.ok === 1 && s1ok.amount === 110030000 && vc.troops.batteringRam === 1100300000 - 110030000 && ramsGot === 110030000,
          `with no undraftable numbers, a Draft on S1 takes 110,030,000 of its 1,100,300,000 Rams (${s1ok.errorMsg || s1ok.amount})`);
        vc.troops = keep.troops; vc.res = keep.res; rec.policyDay = null;
      }
      // Sow Discord: -30 loyalty for the colony's heroes, and maybe a captive.
      rec.policyDay = null;
      const vh = { id: G.store.id(), name: 'Vassal Hero', level: 5, exp: 0, base: G.heroes.baseStats(5), added: { pol: 0, atk: 0, int: 0 }, points: 0, face: 1, status: 0, loyalty: 70 };
      const vh2 = { ...vh, id: G.store.id(), name: 'Loyal Hero', base: G.heroes.baseStats(5), added: { pol: 0, atk: 0, int: 0 }, loyalty: 80 };
      G.heroes.list(vc).push(vh, vh2);
      const vac = G.heroes.vacancies(city), sow = CL.sowDiscord(city, me, vc.id, Date.now(), () => 0), sr2 = reportOf(vassal, /used Sow Discord/);
      ok(!Array.isArray(sow) && vh2.loyalty === 50 && G.heroes.find(vc, vh2.id) && (vac ? sow.captured === vh && vh.status === 4 && G.heroes.find(city, vh.id) && !G.heroes.find(vc, vh.id) && /<capturedHero heroName="Vassal Hero" heroLevel="5"/.test(sr2?.content || '') : !sow.captured)
        && /<sowDiscordReport suzerainLord="[^"]+" suzerainCastle=/.test(sr2?.content || ''),
        `Sow Discord takes 30 loyalty from the colony's heroes${vac ? ' and can capture one into the Feasting Hall' : ''}`);
      if (G.heroes.find(city, vh.id)) city.heroes = city.heroes.filter(h => h !== vh);
      // The suppression army: a share of each kind of troop in the suzerain city; lowering it has a 5-hour cool down.
      const d0 = await c.call('colony.getDeployTroopsInfo', { castleId: castle.id, targetCastleId: vc.id });
      const set = await c.call('colony.setDeployTroops', { castleId: castle.id, targetCastleId: vc.id, troopBean: { lightCavalry: 50 } });
      const lower = await c.call('colony.setDeployTroops', { castleId: castle.id, targetCastleId: vc.id, troopBean: { lightCavalry: 20 } });
      const lower2 = await c.call('colony.setDeployTroops', { castleId: castle.id, targetCastleId: vc.id, troopBean: { lightCavalry: 10 } });
      const bad = await c.call('colony.setDeployTroops', { castleId: castle.id, targetCastleId: vc.id, troopBean: { lightCavalry: 101 } });
      const lc = city.troops.lightCavalry; city.troops.lightCavalry = 10000000;
      const huge = await c.call('colony.setDeployTroops', { castleId: castle.id, targetCastleId: vc.id, troopBean: { lightCavalry: 100 } });
      city.troops.lightCavalry = lc;
      const d1 = await c.call('colony.getDeployTroopsInfo', { castleId: castle.id, targetCastleId: vc.id });
      ok(d0.ok === 1 && d0.troopBean.lightCavalry === 0 && d0.reduceCoolDown === 0 && set.ok === 1 && lower.ok === 1 && lower2.ok < 0 && /modify your deploying troops again in/.test(lower2.errorMsg)
        && bad.ok < 0 && huge.ok < 0 && /dispatch limit/.test(huge.errorMsg) && d1.troopBean.lightCavalry === 20 && Math.abs(d1.reduceCoolDown - 5 * 3600000 / sp) < 2000,
        'the suppression army is a percentage of the suzerain city\'s troops within its Rally Spot limit, and lowering it starts a 5-hour cool down');
      // Uprise: 30 minutes later the colony fights the suppression army.
      vc.troops = { militia: 5 };
      const up = CL.uprise(vc, vassal, Date.now()), upr = reportOf(vassal, /rose up/), sur = reportOf(me, /Uprising in your Protectorate/);
      const again2 = CL.uprise(vc, vassal, Date.now());
      ok(!Array.isArray(up) && rec.status === 3 && Math.abs(rec.endTime - rec.startTime - 30 * 60000 / sp) < 2 && Array.isArray(again2) && G.quests.state(vassal).flags.uprising
        && /<uprisingWarReport isColony="true" startTime=/.test(upr?.content || '') && /<uprisingWarReport isColony="false"/.test(sur?.content || ''),
        'Uprise starts a 30-minute uprising war, both lords get an uprising report, and it ticks the Uprising quest');
      rec.endTime = Date.now() - 1; CL.tick(Date.now());
      const sup = reportOf(me, /suppressed/);
      ok(rec.status === 2 && /isUprising="true"/.test(sup?.content || '') && /isAttackSuccess="true"/.test(sup.content),
        'the suppression army beats the uprising and the city stays a Protectorate');
      // A won attack on an uprising colony suppresses it too.
      CL.uprise(vc, vassal, Date.now()); vc.troops = {};
      const sa = { id: G.store.id(), playerId: me.id, castleId: city.id, heroId: 0, mission: 5, from: city.fieldId, target: vc.fieldId, troops: { lightCavalry: 100 }, carry: {}, loot: null,
        startTime: Date.now(), reachTime: Date.now(), oneWay: 1000, direction: 1, restTime: 0 };
      db.armies[sa.id] = sa; A.arrive(sa, Date.now());
      const sar = reportOf(me, /suppressed the uprising/);
      ok(rec.status === 2 && sa.direction === 2 && /isUprising="true"/.test(sar?.content || '') && !/lootResource/.test(sar.content), 'attacking an uprising colony suppresses the uprising (and takes nothing)');
      delete db.armies[sa.id]; city.troops.lightCavalry += sa.troops.lightCavalry || 0;
      // With no suppression army the uprising wins and the city is free.
      rec.deploy = {}; CL.uprise(vc, vassal, Date.now()); rec.endTime = Date.now() - 1; CL.tick(Date.now());
      ok(!CL.ofColony(vc) && CL.colonization(vc) === 0 && reportOf(vassal, /is free/) && G.logic.rates(vc, vassal).tribute.food === 0,
        'with no suppression army set the uprising succeeds and the city is free (no more tribute)');
      // Abandon: handed back after the handover time, or at once with Instant Handover.
      const r2 = CL.list()[G.store.id()] = { id: 0, suzerainCastleId: city.id, suzerainPlayerId: me.id, colonyCastleId: vc.id, colonyPlayerId: vassal.id, status: 2, createdAt: Date.now(), since: Date.now(), startTime: Date.now(), endTime: 0, armies: [], deploy: {} };
      r2.id = Number(Object.keys(CL.list()).find(k => CL.list()[k] === r2));
      const ab = await c.call('colony.abandonColony', { castleId: castle.id, targetCastleId: vc.id });
      me.items['instant.handover'] = 0;
      const noItem = await c.call('colony.speedUpAbandonColony', { castleId: castle.id, targetCastleId: vc.id, itemId: 'instant.handover' });
      me.items['instant.handover'] = 1;
      const fast = await c.call('colony.speedUpAbandonColony', { castleId: castle.id, targetCastleId: vc.id, itemId: 'instant.handover' });
      const abr = reportOf(vassal, /is free/);
      ok(ab.ok === 1 && noItem.ok < 0 && fast.ok === 1 && !CL.ofColony(vc) && me.items['instant.handover'] === 0 && /ColonyAbadonReport isColony="true"/.test((vassal.reports || []).find(r => /ColonyAbadonReport/.test(r.content))?.content || '') && abr,
        'Abandon hands a colony back after the handover time; Instant Handover does it at once and the colony is told');
      // m3.80: Anti-Colonization commission quests (commission.js).
      {
        const Q = G.commission, now0 = Date.now(), vxy = world.xy(vc.fieldId);
        const r4 = { id: G.store.id(), suzerainCastleId: city.id, suzerainPlayerId: me.id, colonyCastleId: vc.id, colonyPlayerId: vassal.id, status: 2, createdAt: now0, since: now0, startTime: now0, endTime: 0, armies: [], deploy: { lightCavalry: 10 }, policyDay: null, withdrawUntil: 0 };
        CL.list()[r4.id] = r4; vc.troops = {}; vc.forts = {};
        const setUp = q => { q.buildings[90] = { typeId: 29, level: 10, status: 0 }; q.res.food = 1e8; };
        const merc2 = G.createPlayer({ name: 'Merc Two' }, { userName: 'Merc Two' }), mc2 = G.castlesOf(merc2)[0];
        setUp(oc); setUp(mc2); oc.troops = { lightCavalry: 30000 }; mc2.troops = { militia: 500 };
        vassal.coins = 500;
        const tooMuch = Q.issue(vassal, 1, vxy.x, vxy.y, 900, now0), notColony = Q.issue(other, 1, world.xy(oc.fieldId).x, world.xy(oc.fieldId).y, 10, now0);
        const iss = Q.issue(vassal, 1, vxy.x, vxy.y, 300, now0), q = iss.quest, twice = Q.issue(vassal, 1, vxy.x, vxy.y, 10, now0);
        const all = await c.call('commission.getAllCommissionQuest', {}), bean = all.commissionQuestBean.find(b => b.id === q?.id);
        const mineAccept = await c.call('commission.acceptCommissionQuest', { castleId: castle.id, questId: q?.id, newArmyBean: { troops: { lightCavalry: 10 }, heroId: -1, resource: {} } });
        ok(Array.isArray(tooMuch) && /cents/.test(tooMuch[1]) && Array.isArray(notColony) && !Array.isArray(iss) && Array.isArray(twice) && vassal.coins === 200 && r4.status === 3
          && Math.abs(r4.endTime - now0 - 24 * 3600000 / sp) < 2 && q.endTime === r4.endTime && G.quests.state(vassal).flags.commission && Array.isArray(CL.uprise(vc, vassal, now0))
          && bean && bean.type === 1 && bean.position === `${vxy.x},${vxy.y}` && bean.reward === 300 && bean.timeout === q.endTime && bean.isMyIssue === false && bean.isAccepted === false && bean.target === vc.name
          && mineAccept.ok < 0 && /suzerain/.test(mineAccept.errorMsg),
          'a colony issues an Anti-Colonization quest: the reward (cents) is taken, the city rises up for 24 hours, the quest is listed for everyone, and the suzerain can\'t take it');
        // (the bidders' cities are wherever the map put them: give the uprising time for any march to get there)
        r4.endTime = q.endTime = Date.now() + 30 * 86400000;
        const b1 = Q.bid(other, oc, q.id, { troops: { lightCavalry: 30000 }, heroId: -1, resource: {} }, Date.now(), false);
        const b2 = Q.bid(merc2, mc2, q.id, { troops: { militia: 500 }, heroId: -1, resource: {} }, Date.now(), false);
        const dup = Q.bid(other, oc, q.id, { troops: { lightCavalry: 1 }, heroId: -1, resource: {} }, Date.now(), false);
        const a1 = b1.army, a2 = b2.army; if (a1) a1.reachTime = Date.now(); if (a2) a2.reachTime = Date.now();
        const camped = await waitFor(() => a1?.direction === 3 && a2?.direction === 3);
        const rank = Q.ranking(q), own = Q.armyInfo(other, other.id, q.id), peek = Q.armyInfo(other, merc2.id, q.id), locked = A.recall(other, a1?.id, Date.now());
        ok(a1 && a2 && a1.mission === 10 && Array.isArray(dup) && camped && a1.reachTime === q.endTime && rank.length === 2 && rank[0].playerId === other.id && rank[0].rank === 1 && rank[0].experience > rank[1].experience
          && own.armyBean?.troop.lightCavalry === '30000' && Array.isArray(peek) && Array.isArray(locked) && /giving up the quest/.test(locked[1]) && A.guestUpkeep(oc) > 0 && Q.accepted(other).length === 1,
          'bidders march to the colony and camp there (their own cities feed them); the ranking orders them by Army\'s Experience; you see only your own army; camped mercenaries can\'t be recalled');
        const dec = Q.decline(merc2, q.id, Date.now());
        ok(!Array.isArray(dec) && a2.direction === 2 && q.bidders.length === 1, 'giving up the quest sends that bidder\'s troops home');
        // Fox (Nov 18 2026): on live, a bidder's troops added from a second city come home to the city that accepted
        // the quest, and at once, when he gives it up (a way to move troops between cities instantly). Here every army
        // keeps the city it left from and marches back to it.
        {
          const mcB = G.createCastle(merc2, { name: 'Merc Two B', now: Date.now() }); setUp(mcB);
          mc2.troops = { militia: 1 }; mcB.troops = { militia: 100000 };
          const t0 = Date.now(), acc = Q.bid(merc2, mc2, q.id, { troops: { militia: 1 }, heroId: -1, resource: {} }, t0, false);
          const add = Q.bid(merc2, mcB, q.id, { troops: { militia: 100000 }, heroId: -1, resource: {} }, t0, true);
          const aA = acc.army, aB = add.army; if (aA) aA.reachTime = Date.now(); if (aB) aB.reachTime = Date.now();
          const campedAB = await waitFor(() => aA?.direction === 3 && aB?.direction === 3);
          const t1 = Date.now(), gaveUp = Q.decline(merc2, q.id, t1);
          const routes = { a: aA && { home: aA.castleId, back: aA.reachTime - t1 }, b: aB && { home: aB.castleId, back: aB.reachTime - t1, n: aB.troops.militia } };
          const midway = { A: mc2.troops.militia || 0, B: mcB.troops.militia || 0 };
          for (const a of [aA, aB]) if (a) a.reachTime = Date.now();
          await waitFor(() => !db.armies[aA?.id] && !db.armies[aB?.id]);
          ok(aA && aB && campedAB && !Array.isArray(gaveUp) && routes.a.home === mc2.id && routes.b.home === mcB.id && routes.b.n === 100000 && routes.b.back > 0
            && midway.A === 0 && midway.B === 0 && mc2.troops.militia === 1 && mcB.troops.militia === 100000 && q.bidders.length === 1,
            `troops added to a commission quest from another city go back to that city, marching, when it is given up (the live instant troop move): ${JSON.stringify({ routes, midway })}`);
        }
        const cav0 = city.troops.lightCavalry;
        r4.endTime = q.endTime = Date.now() - 1; CL.tick(Date.now());
        const won = reportOf(other, /freed/), paid = reportOf(other, /quest won/);
        ok(q.status === 'won' && q.winnerId === other.id && other.coins >= 300 && !CL.ofColony(vc) && a1.direction === 2 && city.troops.lightCavalry < cav0 && /isUprising="true"/.test(won?.content || '') && paid
          && reportOf(vassal, /completed your Anti-Colonization quest/),
          'when the uprising ends the mercenaries fight the suppression army; beating it frees the city, pays the reward, and sends the mercenaries home');
        // Without a winner the issuer gets the reward back.
        const r5 = { ...r4, id: G.store.id(), status: 2, deploy: {} }; CL.list()[r5.id] = r5; vassal.coins = 100;
        const q2 = Q.issue(vassal, 1, vxy.x, vxy.y, 50, Date.now()).quest; CL.suppressed(r5, Date.now());
        ok(q2 && q2.status === 'failed' && vassal.coins === 100 && reportOf(vassal, /quest ended/), 'a suppressed uprising ends the quest and gives the issuer his reward back');
        delete CL.list()[r5.id];
        for (const a of [a1, a2]) if (a) a.reachTime = Date.now();
        await waitFor(() => !db.armies[a1?.id] && !db.armies[a2?.id]);
      }
      // Recalling the last stationed army calls the colonization off.
      const ra = { id: G.store.id(), playerId: me.id, castleId: city.id, heroId: 0, mission: 7, from: city.fieldId, target: vc.fieldId, troops: { lightCavalry: 10 }, carry: {}, loot: null, startTime: Date.now(), reachTime: Date.now(), oneWay: 1000, direction: 1, restTime: 0 };
      db.armies[ra.id] = ra; city.troops.lightCavalry -= 10;
      const r3 = CL.begin(ra, me, city, vc, Date.now()), back = A.recall(me, ra.id, Date.now()); CL.tick(Date.now());
      ok(!Array.isArray(back) && ra.direction === 2 && ra.reachTime - Date.now() > 0 && !CL.list()[r3.id] && reportOf(me, /called off/), 'recalling the stationed army calls the colonization off');
      await waitFor(() => !db.armies[ra.id]);
      me.title = titleWas; G.rules.rallyArmiesPerLevel = perRally; me.createdAt = createdWas;
    }
    // Heroes (the Feasting Hall, the lord's profile, the Stone of Finding and Recruit Hero; Fox: an attacking hero
    // with 0 loyalty is captured by the city that beats it, and a taken city's heroes become prisoners).
    {
      const G = srv.game, A = G.armies, W = G.war, db = srv.store.db, titleWas = me.title || 0, createdWas = me.createdAt;
      const perRally = G.rules.rallyArmiesPerLevel; G.rules.rallyArmiesPerLevel = 5;
      heroObj.status = 0; if (!G.heroes.find(city, heroObj.id)) G.heroes.list(city).push(heroObj);
      const hallOf = cc => Object.values(cc.buildings).find(b => b.typeId === 27);
      const addHall = (cc, L) => { const h = hallOf(cc); if (h){ h.level = Math.max(h.level, L); return; } const i = [...Array(32).keys()].find(k => !cc.buildings[k]); cc.buildings[i] = { ...cc.buildings['-1'], typeId: 27, level: L }; };
      addHall(city, G.heroes.list(city).length + 3);
      // Status: out (3), coming back (5); the Feasting Hall's Recall brings the army back.
      const npcT = (() => { const { x, y } = world.xy(city.fieldId); for (let d = 1; d < 200; d++) for (let dx = -d; dx <= d; dx++) for (const dy of [-d, d]){ const t = world.tileAt(srv.store, world.idOf((x + dx + 800) % 800, (y + dy + 800) % 800)); if (t.type === world.T.NPC && !t.historic && !srv.store.db.tiles[t.id]) return t; } })();
      city.troops.lightCavalry = (city.troops.lightCavalry || 0) + 100;
      const out = await c.call('army.newArmy', { castleId: castle.id, newArmyBean: { missionType: 5, heroId: hero.id, targetPoint: npcT.id, troops: { lightCavalry: 100 }, resource: {}, restTime: 0 } });
      const st3 = G.heroes.bean(heroObj).status;
      const back = await c.call('hero.callBackHero', { castleId: castle.id, heroId: hero.id });
      const st5 = G.heroes.bean(heroObj).status, recalled = A.of(me).find(a => a.heroId === hero.id);
      const again = await c.call('hero.callBackHero', { castleId: castle.id, heroId: hero.id });
      if (recalled) recalled.reachTime = Date.now();
      await (async () => { for (let i = 0; i < 100 && recalled && db.armies[recalled.id]; i++) await sleep(50); })();
      ok(out.ok === 1 && st3 === 3 && back.ok === 1 && st5 === 5 && recalled?.direction === 2 && again.ok < 0 && heroObj.status === 0,
        'a hero out with an army shows as out (3), and the Feasting Hall\'s Recall brings the army back; coming home it shows as returning (5)');
      // Champions: the heroes a lord shows other lords.
      const show = await c.call('hero.SetShowHeroId', { heroid: hero.id, bAddOrDel: true });
      const seen = await c.call('hero.ShowPlayerHerosByUserName', { UserName: me.name.toUpperCase() });
      const hide = await c.call('hero.SetShowHeroId', { heroid: hero.id, bAddOrDel: false });
      const none = await c.call('hero.ShowPlayerHerosByUserName', { UserName: me.name }), nobody = await c.call('hero.ShowPlayerHerosByUserName', { UserName: 'No Such Lord' });
      const flee = await c.call('hero.getFleeHeroList', { castleId: castle.id });
      ok(show.ok === 1 && show.selectheroids.some(x => x.selectshowheroid === hero.id) && seen.heros.length === 1 && seen.heros[0].id === hero.id && hide.selectheroids.length === 0 && none.heros.length === 0
        && nobody.ok < 0 && flee.ok === 1 && flee.heros.length === 0, 'Champions: a lord picks the heroes other lords see; Hero Ransom stays empty (no salary penalty on Age II)');
      { // Hero upkeep is 2 gold an hour per level (Fox, Nov 29 2026: 90% less than the client's 20), what the web client shows.
        const hc = G.castlesOf(me)[0], hs = G.heroes.list(hc).filter(h => h.status !== 4), want = hs.reduce((a, h) => a + h.level * 2, 0);
        ok(G.rules.heroSalaryPerLevel === 2 && hs.length > 0 && G.heroes.salary(hc) === want && G.logic.rates(hc, me, G.now()).salary === want, `hero upkeep is level x 2 gold an hour (${want} for this city's ${hs.length} heroes)`); }
      { // Fox (Nov 24 2026): at most 3 champions; the web client asks for its own list and names the lord as userName.
        const cs = G.castlesOf(me)[0], extra = [1, 2, 3].map(() => ({ ...G.heroes.makeHero(1, null, new Set()), id: srv.store.id(), status: 0 }));
        G.heroes.list(cs).push(...extra);
        const picks = []; for (const h of [hero, ...extra]) picks.push(await c.call('hero.SetShowHeroId', { heroid: h.id, bAddOrDel: true }));
        const mine = await c.call('hero.GetShowHeroIds', {}), web = await c.call('hero.ShowPlayerHerosByUserName', { userName: me.name });
        for (const h of [hero, ...extra]) await c.call('hero.SetShowHeroId', { heroid: h.id, bAddOrDel: false });
        cs.heroes = G.heroes.list(cs).filter(h => !extra.includes(h));
        ok(picks.slice(0, 3).every(x => x.ok === 1) && picks[3].ok < 0 && /up to 3 champions/.test(picks[3].errorMsg) && mine.selectheroids.length === 3
          && web.ok === 1 && web.heros.length === 3 && web.heros.every(h => Array.isArray(h.equipmentbean)),
          'a lord shows at most 3 champions (a 4th is refused); the web client gets its own list and another lord\'s champions, with their gear'); }
      // An attacking hero with 0 loyalty is captured by the city that beats it.
      const foe = G.createPlayer({ name: 'Warden' }, { userName: 'Warden' }), fc = G.castlesOf(foe)[0];
      me.createdAt = foe.createdAt = Date.now() - 8 * 86400000; W.declare(me, foe, Date.now() - 31 * 60000);
      addHall(fc, 3); fc.troops = { archer: 3000 }; fc.forts = {};
      const brave = { id: srv.store.id(), name: 'Brave', level: 10, exp: 0, base: G.heroes.baseStats(10), added: { pol: 3, atk: 4, int: 2 }, points: 0, face: 1, status: 3, loyalty: 0 };
      const braveWas = JSON.stringify([brave.level, brave.base, brave.added]);
      G.heroes.list(city).push(brave);
      const army = (heroId, troops, target, mission = 5) => { const x = { id: srv.store.id(), playerId: me.id, castleId: city.id, heroId, mission, from: city.fieldId, target, troops, carry: {}, loot: null, startTime: Date.now(), reachTime: Date.now(), oneWay: 1000, direction: 1, restTime: 0 }; db.armies[x.id] = x; return x; };
      const a1 = army(brave.id, { militia: 5 }, fc.fieldId); A.arrive(a1, Date.now());
      const lostRep = (me.reports || [])[0], list = await c.call('hero.GetDisappearHeros', {});
      ok(brave.status === 4 && G.heroes.find(fc, brave.id) && !G.heroes.find(city, brave.id) && a1.heroId === 0 && JSON.stringify([brave.level, brave.base, brave.added]) === braveWas && /isHeroBeSeized="true"/.test(lostRep?.content || '') && /Brave was captured/.test(lostRep.title)
        && list.heros.some(h => h.id === String(brave.id) && h.name === 'Brave' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(h.disppeartime)),
        'an attacking hero with 0 loyalty is captured by the lord\'s city that beats it, keeping his level and stats (Fox), and its lord sees it in the lost-hero list');
      delete db.armies[a1.id];
      const STONE = 'player.item.stoneoffinding';
      me.items[STONE] = 0;
      const noStone = await c.call('hero.RecoverDisappearHero', { castleid: castle.id, id: String(brave.id) });
      me.items[STONE] = 1;
      const found = await c.call('hero.RecoverDisappearHero', { castleid: castle.id, id: String(brave.id) });
      ok(noStone.ok < 0 && /Stone of Finding/.test(noStone.errorMsg) && found.ok === 1 && G.heroes.find(city, brave.id) && !G.heroes.find(fc, brave.id) && brave.status === 0 && !me.items[STONE]
        && (await c.call('hero.GetDisappearHeros', {})).heros.length === 0 && (foe.reports || []).some(r => /went back to/.test(r.title)),
        'a Stone of Finding brings a captured hero back from the captor\'s Feasting Hall within 24 hours');
      // Captured again and released: it goes home.
      brave.status = 3; brave.loyalty = 0; const a2 = army(brave.id, { militia: 5 }, fc.fieldId); A.arrive(a2, Date.now()); delete db.armies[a2.id];
      const caught = brave.status === 4 && !!G.heroes.find(fc, brave.id);
      G.heroes.release(fc, brave.id); G.captives.releaseHome(brave);
      ok(caught && G.heroes.find(city, brave.id) && brave.status === 0 && !(me.lostHeroes || []).some(e => e.id === brave.id), 'a captured lord\'s hero that is released goes home');
      city.heroes = city.heroes.filter(h => h !== brave);
      // Taking a lord's Historic City: won attacks lower its loyalty; at 0 it changes hands and its heroes become prisoners.
      me.title = me.castles.length + 3;
      const hc = G.createCastle(foe, { name: 'Wardenhold', now: Date.now() }); hc.powerLevel = 3; addHall(hc, 3); hc.troops = { militia: 5 }; hc.forts = {};
      const keeper = { id: srv.store.id(), name: 'Keeper', level: 5, exp: 0, base: G.heroes.baseStats(5), added: { pol: 0, atk: 0, int: 0 }, points: 0, face: 1, status: 1, loyalty: 70 };
      G.heroes.list(hc).push(keeper);
      hc.loyalty = 50; G.logic.settle(hc, foe, Date.now());
      const a3 = army(0, { lightCavalry: 2000 }, hc.fieldId); city.troops.lightCavalry = Math.max(0, (city.troops.lightCavalry || 0) - 2000); A.arrive(a3, Date.now());
      const loyAfter = hc.loyalty, still = hc.playerId === foe.id, rep1 = (me.reports || []).find(r => /support=/.test(r.content || '') && /Wardenhold/.test((r.title || '') + (r.content || '')));
      // (live's way, Fox's Canberra reports: 5 a win down to 15, then only grievance, 1 a win, and the loyalty falls 10
      // an hour toward 100 minus the tax and the grievance)
      const lw = { loy: hc.loyalty, comp: hc.complaint || 0 };
      hc.loyalty = 16; hc.troops = { militia: 5 }; const a16 = army(0, { lightCavalry: 2000 }, hc.fieldId); A.arrive(a16, Date.now());
      const at16 = { loy: hc.loyalty, comp: hc.complaint };
      hc.troops = { militia: 5 }; const a11 = army(0, { lightCavalry: 2000 }, hc.fieldId); A.arrive(a11, Date.now());
      const at11 = { loy: hc.loyalty, comp: hc.complaint, still: hc.playerId === foe.id }, rep11 = (me.reports || []).find(r => /Wardenhold/.test((r.title || '') + (r.content || '')) && /complaint="1"/.test(r.content || ''));
      const hz = { ...hc, res: { ...hc.res }, buildings: hc.buildings, complaint: 200, loyalty: 11 }; G.logic.settle(hz, foe, hz.resAt + 3600000 / G.logic.speed);
      const hy = { ...hc, res: { ...hc.res }, buildings: hc.buildings, complaint: 0, loyalty: 11 }; G.logic.settle(hy, foe, hy.resAt + 3600000 / G.logic.speed);
      ok(Math.abs(lw.loy - 45) < 0.5 && lw.comp >= 4.9 && Math.abs(at16.loy - 11) < 0.5 && Math.abs(at16.comp - lw.comp - 5) < 0.1 && Math.abs(at11.loy - 11) < 0.5 && Math.abs(at11.comp - at16.comp - 1) < 0.1 && at11.still
        && rep11 && !/support=/.test(rep11.content) && Math.abs(hz.loyalty - 1) < 0.5 && Math.abs(hy.loyalty - 21) < 0.5,
        `a lord's Historic City loses loyalty as live's did: 5 and +5 grievance a won attack (50 to ${Math.round(lw.loy)}, 16 to ${Math.round(at16.loy)}), below 15 only +1 grievance (complaint="1"), and then it falls 10 an hour while the grievance outweighs 100 minus the tax (11 to ${Math.round(hz.loyalty)}; with none, back up to ${Math.round(hy.loyalty)})`);
      hc.loyalty = 0; hc.complaint = 500; hc.troops = { militia: 5 };
      const a4 = army(0, { lightCavalry: 2000 }, hc.fieldId); A.arrive(a4, Date.now());
      if (!(hc.playerId === me.id)) console.log('HCDBG', JSON.stringify({ still, loyAfter, loyNow: hc.loyalty, rep1: !!rep1, owner: hc.playerId === foe.id ? 'foe' : hc.playerId, a4: db.armies[a4.id] ? { dir: db.armies[a4.id].direction, troops: db.armies[a4.id].troops } : null, titles: (me.reports || []).slice(0, 4).map(r => r.title), title: me.title, castles: me.castles.length, max: G.quests.maxCities(me) }));
      ok(still && loyAfter < 50 && /support="-\d+"/.test(rep1?.content || '') && hc.playerId === me.id && me.castles.includes(hc.id) && !foe.castles.includes(hc.id) && keeper.status === 4 && G.heroes.find(hc, keeper.id)
        && (foe.lostHeroes || []).some(e => e.id === keeper.id) && (hc.troops.lightCavalry || 0) > 0 && !db.armies[a4.id] && (foe.reports || []).some(r => /Wardenhold was conquered/.test(r.title))
        && (me.reports || []).some(r => /City conquered/.test(r.title) && /Keeper/.test(r.content)),
        `won attacks lower a lord's Historic City's loyalty (50 to ${Math.floor(loyAfter)}); a won attack at 0 takes it with its heroes as prisoners`);
      const honorRep = (me.reports || []).find(r => /honor="-?\d+"/.test(r.content || '') && /Wardenhold/.test((r.title || '') + (r.content || ''))), foeRep = (foe.reports || []).find(r => /honor="-?\d+"/.test(r.content || ''));
      ok(!!honorRep && !!foeRep && Number.isFinite(me.honor) && Number.isFinite(foe.honor) && G.beans.playerInfo(me, G.castlesOf(me)).honor === Math.round(me.honor),
        `battles between lords carry each side's honor in its report and add it to the lord's honor (here ${Math.round(me.honor)} and ${Math.round(foe.honor)})`);
      // Fox's CC2 tests (Nov 26 2026): between two lords, 20% of the attacker's losses come back wounded and 40% of
      // the defender's, and each side's report says so (injuredPer); against NPCs it stays 10%.
      {
        const atkRep = (me.reports || []).find(r => /attack="true"|isAttack="true"/.test(r.content || '') && /injuredPer/.test(r.content || '') && /honor=/.test(r.content || ''));
        const defRep = (foe.reports || []).find(r => /isAttack="false"/.test(r.content || '') && /injuredPer/.test(r.content || '') && /honor=/.test(r.content || ''));
        ok(/injuredPer="20"/.test(atkRep?.content || '') && /injuredPer="40"/.test(defRep?.content || '') && A.woundBase(false) === 0.1 && A.woundBase(true, 'attack') === 0.2 && A.woundBase(true, 'defence') === 0.4,
          `between lords the attacker's report shows 20% wounded and the defender's 40% (${(atkRep?.content.match(/injuredPer="\d+"/) || ['none'])[0]}, ${(defRep?.content.match(/injuredPer="\d+"/) || ['none'])[0]}); against NPCs 10%`);
      }
      { // 1.34.0 (Fox, Dec 28 2026): a lord's troops stationed in his valley defend it, and in a battle between lords each
        // side, win or lose, rolls the PvP treasure once for each full rules.battleDrops.pvpPer (20 million) of troops
        // and wall defenses it destroyed, at what they cost to train ("Putting 2mil pults and 2mil scouts into a valley
        // and having someone else hit it with 40k cavs").
        const Wd = require('../src/game/world'), { VALLEY_RES } = require('../src/game/armies'), t0 = Date.now();
        const per = G.rules.battleDrops.pvpPer, rows = o => Object.entries(o).map(([t, l]) => ({ typeId: Number(t), lose: l, fort: Number(t) >= 14 }));
        const sure = () => 0, roll = (pl, o) => Object.fromEntries(A.pvpTreasure(pl, rows(o), sure).map(f => [f.id, f.n]));
        const dropsWas = G.rules.battleDrops; G.rules.battleDrops = { ...dropsWas, items: { 'player.box.gambling.3': { pvp: 100 }, 'player.box.present.money.300': { pvp: 100 }, 'hero.loyalty.1': { npc: [100] } } };
        const cav4 = roll(me, { 9: 40000 }), short = roll(me, { 7: 21052 }), traps = roll(me, { 14: 28572 }), mixed = roll(me, { 9: 9524, 13: 1042, 14: 28572 });
        // a valley by the foe's city, his
        let vt = null; const { x: fx, y: fy } = Wd.xy(fc.fieldId);
        for (let d = 2; d < 40 && !vt; d++) for (let dx = -d; dx <= d && !vt; dx++){ const t = Wd.tileAt(srv.store, Wd.idOf((fx + dx + 800) % 800, (fy + d) % 800)); if (VALLEY_RES[t.type] && !t.ownerCastle) vt = t; }
        const capt = A.capture(fc, vt, t0), foodWas = fc.res.food, rsWas = fc.buildings[30]; fc.res.food = 1e13;
        fc.buildings[30] = { typeId: 29, level: 10, status: 0, startTime: 0, endTime: 0 };   // (a Rally Spot)
        fc.troops = { ...fc.troops, catapult: 200000, scouter: 200000, archer: 500000 };
        const noRes = A.send(fc, foe, { missionType: 2, heroId: -1, targetPoint: vt.id, troops: { catapult: 10 }, resource: { food: 5 }, restTime: 0 }, t0);
        const notMine = A.send(city, me, { missionType: 2, heroId: -1, targetPoint: vt.id, troops: { militia: 1 }, resource: {}, restTime: 0 }, t0);
        const sent = A.send(fc, foe, { missionType: 2, heroId: -1, targetPoint: vt.id, troops: { catapult: 10, scouter: 10 }, resource: {}, restTime: 0 }, t0);
        if (!sent.army) throw new Error(`sending troops to a valley: ${JSON.stringify(sent)}`);
        const st = sent.army; st.reachTime = t0; A.arrive(st, t0);
        const stationed = st.direction === 3 && st.stationedTile === vt.id && A.valleyGuests(vt.id).length === 1;
        st.troops = { catapult: 200000, scouter: 200000 };   // (as if more marches had joined it)
        const upkeep = A.guestUpkeep(fc) >= A.upkeepOf({ catapult: 200000, scouter: 200000 });
        const bean = G.mapBean({ player: foe }, Wd.tileAt(srv.store, vt.id));
        // 40,000 Cavalry (84 million) against it: they all die, the valley's troops lose nothing, and its lord rolls 4 times
        const it = id => [me.items[id] || 0, foe.items[id] || 0], AR = 'player.box.gambling.3', ST = 'player.box.present.money.300';
        const b1 = [it(AR), it(ST)], a1 = army(0, { lightCavalry: 40000 }, vt.id); A.arrive(a1, Date.now());
        const d1 = [it(AR), it(ST)].map((x, i) => [x[0] - b1[i][0], x[1] - b1[i][1]]), held = Wd.tileAt(srv.store, vt.id).ownerCastle === fc.id && st.troops.catapult === 200000 && st.troops.scouter === 200000;
        const vRep = (foe.reports || []).find(r => /isAttack="false"/.test(r.content || '') && /attacked your troops at|at /.test(r.title || ''));
        delete db.armies[a1.id];
        // archers instead: the attack is lost, but it killed 39,516 Archers (37.5 million), so the attacker rolls once too
        A.recall(foe, st.id, Date.now()); delete db.armies[st.id];
        const s2 = A.send(fc, foe, { missionType: 2, heroId: -1, targetPoint: vt.id, troops: { archer: 10 }, resource: {}, restTime: 0 }, Date.now()).army; s2.reachTime = Date.now(); A.arrive(s2, Date.now());
        s2.troops = { archer: 500000 };
        // (both lords at research 10, as the calculator's: the Cavalry reach the Archers)
        const techsWas = [{ ...me.techs }, { ...foe.techs }], acWas = G.rules.academyPerCity; G.rules.academyPerCity = false;
        for (const pl of [me, foe]){ pl.techs = pl.techs || {}; for (const id of [9, 10, 12, 13, 14, 16]) pl.techs[id] = 10; }
        const b2 = [it(AR), it(ST)], a2 = army(0, { lightCavalry: 40000 }, vt.id); A.arrive(a2, Date.now());
        me.techs = techsWas[0]; foe.techs = techsWas[1]; G.rules.academyPerCity = acWas;
        const d2 = [it(AR), it(ST)].map((x, i) => [x[0] - b2[i][0], x[1] - b2[i][1]]), archersLost = 500000 - (s2.troops.archer || 0), cavLost = 40000 - (a2.troops.lightCavalry || 0);
        const want2 = [Math.floor(archersLost * 950 / per), Math.floor(cavLost * 2100 / per)];
        delete db.armies[a2.id];
        // the valley given up: its troops go home
        const gu = A.giveUp(fc, vt.id); A.checkGuests(Date.now()); const home = s2.direction === 2 && s2.stationedTile == null;
        delete db.armies[s2.id];
        G.rules.battleDrops = dropsWas; fc.res.food = foodWas; if (rsWas) fc.buildings[30] = rsWas; else delete fc.buildings[30];
        const page = (await get('/droptable')).body.toString();
        ok(cav4[AR] === 4 && cav4[ST] === 4 && !Object.keys(short).length && traps[AR] === 1 && mixed[AR] === 3 && per === 20000000
          && capt && noRes[0] < 0 && /can't carry resources/.test(noRes[1]) && notMine[0] < 0 && stationed && upkeep && bean.canSend === true
          && JSON.stringify(d1) === '[[0,4],[0,4]]' && held && !!vRep && JSON.stringify(d2) === JSON.stringify([want2, want2]) && want2[0] >= 1 && cavLost === 40000 && !Array.isArray(gu) && home
          && page.includes("can turn up these items for both sides, regardless of victor") && page.includes('Battles between lords') && !/20,000,000|20 million|20000000/.test(page),
          `each 20 million destroyed is a roll at the PvP treasure (40,000 Cavalry 4, 21,052 Archers none, 28,572 Traps 1, mixed 3); troops stationed in a lord's valley defend it: 40,000 Cavalry against 200,000 Catapults and Scouts gave its lord 4 of each item and its attacker none (${JSON.stringify(d1)}), 500,000 Archers beat them but lost ${archersLost.toLocaleString('en-US')}, so the beaten attacker rolled too (${JSON.stringify(d2)}, want ${JSON.stringify(want2)}); no resources to a valley, not to another's; given up, its troops go home; the drop table explains it without the amount`);
      }
      { // 1.40.2 (Fox, Jan 1 2027: "If they exist, remove default defenders from player owned valleys"; a player found
        // 1,600 troops and a hero in another lord's flat that he hadn't put there): a lord's valley without his troops in
        // it has nobody defending it; a wild valley keeps its garrison and hero.
        const Wd = require('../src/game/world'), { VALLEY_RES } = require('../src/game/armies');
        let vt = null; const { x: fx, y: fy } = Wd.xy(fc.fieldId);
        for (let d = 3; d < 60 && !vt; d++) for (let dx = -d; dx <= d && !vt; dx++){ const t = Wd.tileAt(srv.store, Wd.idOf((fx + dx + 800) % 800, (fy - d + 800) % 800)); if (VALLEY_RES[t.type] && !t.ownerCastle) vt = t; }
        // (the reports show everything here, whatever the tester's Informatics against the valley's level)
        const scoutIt = () => { const was = G.rules.scouting; G.rules.scouting = { ...was, reveal: { troops: -99, hero: -99 } };
          const x = army(0, { scouter: 50 }, vt.id, 3); A.arrive(x, Date.now()); delete db.armies[x.id]; G.rules.scouting = was; return (me.reports || [])[0]?.content || ''; };
        const wildState = G.npc.state(db, Wd.tileAt(srv.store, vt.id), Date.now()), wildScout = scoutIt();
        db.npc[vt.id] = { troops: { warrior: 500 }, forts: {}, hitAt: Date.now() };   // (the wild garrison, part beaten, as it was taken)
        const capt = A.capture(fc, vt, Date.now()), owned = Wd.tileAt(srv.store, vt.id);
        const ownState = G.npc.state(db, owned, Date.now()), leftover = !!db.npc[vt.id], ownScout = scoutIt();
        const hit = army(0, { lightCavalry: 5 }, vt.id); A.arrive(hit, Date.now()); delete db.armies[hit.id];
        const taken = Wd.tileAt(srv.store, vt.id).ownerCastle === city.id;
        if (taken) A.giveUp(city, vt.id); else A.giveUp(fc, vt.id);
        ok(Object.values(wildState.troops).some(n => n > 0) && /troopStrType/.test(wildScout) && /heroName="/.test(wildScout) && capt && ownState.owned && !Object.keys(ownState.troops).length && !leftover
          && !/heroName="/.test(ownScout) && !/troopStrType/.test(ownScout) && (hit.troops.lightCavalry || 0) === 5,
          `a lord's valley has no garrison or hero of its own: scouted, nobody's there; 5 Cavalry win there without a loss (a wild valley: ${Object.entries(wildState.troops).map(([k, n]) => n + ' ' + k).join(', ')}, and a hero)`);
      }
      { // Fox (Nov 24 2026): "Honor/prestige should not be able to go negative".
        const was = [me.honor, foe.honor, me.prestige], rows = o => Object.entries(o).map(([t, l]) => ({ typeId: Number(t), lose: l }));
        me.honor = 100; foe.honor = 100;
        const h = A.honor(me, foe, rows({ 5: 39 }), rows({ 16: 40, 14: 15 }), false), afterBattle = [me.honor, foe.honor];
        me.honor = -500; me.prestige = -20; G.floorStanding(me); const migrated = [me.honor, me.prestige];
        [me.honor, foe.honor, me.prestige] = was;
        // Fox (Nov 24 2026): "you can lose honor. You can't lose prestige. They should both be uncapped numbers".
        // Age of War's rules (the live checks run with live's: the test rules.json): no prestige for lost troops or for
        // quitting an alliance; and neither is held to a 32-bit integer.
        const { DEFAULTS } = require('../src/rules'), bpWas = G.rules.battlePrestige.losses;
        G.rules.battlePrestige.losses = DEFAULTS.battlePrestige.losses; const noLoss = A.lostPrestige(me, { ballista: 1000 }); G.rules.battlePrestige.losses = bpWas;
        me.honor = 5e12; foe.honor = 0; const h2 = A.honor(me, foe, rows({ 10: 100000 }), rows({ 8: 195512 }), true), big = [me.honor, foe.honor];
        me.prestige = 3e12; const bean = G.beans.playerInfo(me, G.castlesOf(me));
        [me.honor, foe.honor, me.prestige] = was;
        ok(h.att === -100 && afterBattle[0] === 0 && afterBattle[1] > 100 && migrated.join() === '0,0' && noLoss === 0 && DEFAULTS.alliances.quitPrestigeRate === 0
          && big[0] === 5e12 + h2.att && bean.prestige === 3e12 && bean.honor === big[0] && big[1] === 0,
          `honor can be lost but stops at 0 (a battle takes the 100 there was: ${h.att}, leaving ${afterBattle[0]}), prestige is never lost (lost troops, quitting an alliance), a lord saved below 0 starts at 0, and neither is capped (3,000,000,000,000 prestige shows as it is)`);
        // Fox (Nov 24 2026), hitting a tester's city: "At some point I lost prestige and my prestige is now at 0." With
        // Age of War's rules, lost and won attacks on a lord's city leave both lords' prestige as it was.
        G.rules.battlePrestige.losses = DEFAULTS.battlePrestige.losses;
        const fcWas = { ...fc.troops }, fcRes = { ...fc.res }, fcLoy = fc.loyalty, pv = [me.prestige, foe.prestige, me.honor, foe.honor]; me.prestige = 1000; foe.prestige = 1000;
        fc.troops = { archer: 30000 }; const lostA = army(0, { lightCavalry: 2000 }, fc.fieldId); A.arrive(lostA, Date.now()); delete db.armies[lostA.id];
        const afterLost = [me.prestige, foe.prestige, !!lostA.lost];
        fc.troops = { archer: 50 }; const wonA = army(0, { lightCavalry: 2000 }, fc.fieldId); A.arrive(wonA, Date.now()); delete db.armies[wonA.id];
        const afterWon = [me.prestige, foe.prestige];
        fc.troops = fcWas; fc.res = fcRes; fc.loyalty = fcLoy; [me.prestige, foe.prestige, me.honor, foe.honor] = pv; G.rules.battlePrestige.losses = bpWas;
        ok(afterLost.join() === '1000,1000,true' && afterWon[0] >= 1000 && afterWon[1] >= 1000,
          `attacking a lord's city costs neither lord prestige, lost or won (${afterLost.slice(0, 2).join(', ')}; ${afterWon.join(', ')})`);
      }
      const last = A.cantTakeCity(me, foe);
      ok(last && /last city/.test(last), 'a lord\'s last city can\'t be taken');
      {
        // Fox, Dec 2 2026 (1.7.0): "taking any city from another player should work the same as what we did for historic
        // cities": a won attack on any city of a lord's takes 5 loyalty and adds 5 grievance while its loyalty is 15 or
        // more, then only 1 grievance; at 0 the city is taken. The old lord's Marketplace orders there are cancelled and
        // his transports on their way to it turn back.
        const now = Date.now(), att = G.createPlayer({ name: 'Citytaker' }, { userName: 'Citytaker' }), ah = G.castlesOf(att)[0];
        const def = G.createPlayer({ name: 'Cityloser' }, { userName: 'Cityloser' }), d1 = G.castlesOf(def)[0], d2 = G.createCastle(def, { name: 'Second' });
        const warWas = G.rules.war.required; G.rules.war.required = false;   // (no war needs declaring here)
        att.title = 3; att.createdAt = def.createdAt = now - 8 * 86400000; d2.troops = {}; d2.forts = {}; d2.loyalty = 22; d2.complaint = 0;
        const hit = () => { const x = { id: srv.store.id(), playerId: att.id, castleId: ah.id, heroId: 0, mission: 5, from: ah.fieldId, target: d2.fieldId, troops: { lightCavalry: 500 }, carry: {}, loot: null, startTime: now, reachTime: now, oneWay: 1000, direction: 1, restTime: 0 };
          db.armies[x.id] = x; A.arrive(x, now); delete db.armies[x.id]; return [Math.round(d2.loyalty), Math.round(d2.complaint), d2.playerId === att.id]; };
        const steps = [hit(), hit(), hit()], rep = (att.reports || [])[0]?.content || '';
        const order = { id: G.market.nextId(), castleId: d2.id, playerId: def.id, resType: 0, tradeType: 1, amount: 700, price: 1, dealed: 0, dealedTotal: 0, at: now };
        G.market.db().orders[order.id] = order;
        const tr = { id: srv.store.id(), playerId: def.id, castleId: d1.id, heroId: 0, mission: 1, from: d1.fieldId, target: d2.fieldId, troops: { carriage: 10 }, carry: { food: 1000 }, loot: null, startTime: now - 1000, reachTime: now + 600000, oneWay: 601000, direction: 1, restTime: 0 };
        db.armies[tr.id] = tr;
        const food0 = d2.res.food || 0; d2.loyalty = 0.4; d2.complaint = 30;
        const taken = hit();
        const ok17 = d2.playerId === att.id && att.castles.includes(d2.id) && !def.castles.includes(d2.id) && !G.market.db().orders[order.id] && d2.res.food >= food0 + 700 && tr.direction === 2;
        const lastNow = A.cantTakeCity(att, def);
        delete db.armies[tr.id]; G.abandonCastle(att, d2); G.rules.war.required = warWas;
        ok(steps.join(';') === '17,5,false;12,10,false;12,11,false' && /support="-5"/.test(rep) === false && /complaint="1"/.test(rep) && taken[2] && ok17 && /last city/.test(lastNow || ''),
          `any city of a lord's is taken as a Historic City is: won attacks take its loyalty 22, 17, 12 (5 loyalty and 5 grievance a win, then 1 grievance below 15: ${steps.join('; ')}), and at 0 it is taken; the old lord's Marketplace orders there are cancelled into its stores and his transport to it turns back; his last city stays his`);
      }
      delete db.armies[a3.id]; delete db.armies[a16.id]; delete db.armies[a11.id];
      // Recruit Hero: a Legendary Ring makes one hero; three free re-rolls a day, then coins and gold. Each attribute
      // rolls 50 to 112 (Fox, Dec 10 2026: "Increase it to 190"; 112 since 1.32.0), every value as likely.
      { const rnd = Math.random, lo = G.rules.ringHero.min, hi = G.rules.ringHero.max, seen = [];
        for (const v of [0, 0.999999]){ Math.random = () => v; me.items['hero.gen.npc2'] = 1; delete me.ringHero; await c.call('hero.GetRandomHero', {}); seen.push(me.ringHero.management, me.ringHero.power, me.ringHero.stratagem); }
        Math.random = rnd; delete me.ringHero;
        ok(lo === 50 && hi === 112 && seen.slice(0, 3).every(x => x === 50) && seen.slice(3).every(x => x === 112), `a Legendary Ring's hero rolls each attribute from ${lo} to ${hi} (${seen.join(', ')})`); }
      // 1.32.0 (Fox, Dec 27 2026, at max level with no gear or buffs: "18 HC = 500 max base stat and 500 leadership, 16 HC =
      // 450 ... 450, 14 HC = 400 ... 400, Ring = 350 ... 200", the top historic heroes 250 and 300, "King = 200 ... 150"):
      // every level point in one attribute. Rolls above the Ring's new top (a waiting one, a Ring hero's) come down to it.
      { const H = G.heroes, HH = G.hh, world = require('../src/game/world'), byLv = {};
        for (const [id, fid] of Object.entries(HH.rulers())) byLv[world.historicAt(fid)?.level] ??= HH.roster.get(Number(id));
        const atMax = (h, b) => { h.base = { pol: b, atk: b, int: b }; h.added = { pol: 0, atk: (h.level - 1) * H.pointsPerLevel(h), int: 0 }; h.points = 0; return [H.total(h, 'atk'), H.leadership(h)]; };
        const rulers = [18, 16, 14].map(L => { const st = HH.rulerStats(byLv[L]); return atMax({ historic: byLv[L].id, level: 150, leadership: st.ldr }, st.atk).join('/'); });
        const plain = [...HH.roster.values()].filter(h => !HH.isRuler(h.id)), topAtk = Math.max(...plain.map(h => h.atk)), topLdr = Math.max(...plain.map(h => h.ldr));
        const hh = [atMax({ historic: 1, level: 150, leadership: topLdr }, topAtk)[0], atMax({ historic: 1, level: 150, leadership: topLdr }, topAtk)[1]].join('/');
        const ring = { ringHero: true, level: 120 }, ringMax = atMax(ring, G.rules.ringHero.max).join('/'), ring1 = H.leadership({ ringHero: true, level: 1 }), ringLeads = G.combat.leads(ring);
        const king = atMax({ king: 'queen', level: 100, leadership: G.rules.royalHero.leadership }, G.rules.royalHero.base).join('/');
        const oldRing = { ringHero: true, level: 120, base: { pol: 189, atk: 190, int: 100 }, added: { pol: 0, atk: 238, int: 0 }, points: 0 };
        const oc = { heroes: [oldRing] }, mig = H.migrate(oc, null), again = H.migrate(oc, null);
        me.items['hero.gen.npc2'] = 1; me.ringHero = { management: 190, power: 150, stratagem: 60, resets: 0, day: G.npc.day(G.now()) };
        await c.call('hero.GetRandomHero', {}); const waiting = [me.ringHero.management, me.ringHero.power, me.ringHero.stratagem].join('/'); delete me.ringHero;
        ok(rulers.join(' ') === '500/500 450/450 400/400' && hh === '250/300' && ringMax === '350/200' && ring1 === 81 && ringLeads === 424000 && king === '200/150'
          && mig && !again && oldRing.base.pol === 112 && oldRing.base.atk === 112 && oldRing.base.int === 100 && oldRing.added.atk === 238 && waiting === '112/112/60',
          `at max level, every point in attack (attack/leadership): rulers of 18s, 16s and 14s ${rulers.join(', ')}, the top historic heroes ${hh}, a Ring hero ${ringMax} (${ring1} at level 1, leading ${ringLeads.toLocaleString('en-US')}), a King or Queen ${king}; a Ring hero's rolls and a waiting roll above 112 come down to it (${waiting}), his points kept`); }
      me.items['hero.gen.npc2'] = 0;
      const noRing = await c.call('hero.GetRandomHero', {});
      me.items['hero.gen.npc2'] = 1;
      const r0 = await c.call('hero.GetRandomHero', {});
      const rolls = []; for (let i = 0; i < 3; i++) rolls.push(await c.call('hero.RetSetHeroAttri', { lockmanagement: true, lockpower: false, lockstratagem: false, busecoin: false }));
      const coins0 = me.coins = 100, gold0 = Math.max(...G.castlesOf(me).map(x => x.res.gold));
      for (const x of G.castlesOf(me)) x.res.gold = Math.max(x.res.gold, 50000);
      const paid = await c.call('hero.RetSetHeroAttri', { lockmanagement: true, lockpower: true, lockstratagem: false, busecoin: false });
      const three = await c.call('hero.RetSetHeroAttri', { lockmanagement: true, lockpower: true, lockstratagem: true, busecoin: false });
      const pend = { ...me.ringHero };
      addHall(city, G.heroes.list(city).length + 2);
      const made = await c.call('hero.GenSaveRandomHero', { castleid: castle.id, heroname: 'Sir Ring', faceurl: 'images/icon/player/faceA3.jpg' });
      const rh = G.heroes.list(city).find(h => h.name === 'Sir Ring');
      ok(noRing.ok < 0 && /Legendary Ring/.test(noRing.errorMsg) && r0.ok === 1 && r0.randomherobean.resetcount === 3 && rolls.every(x => x.ok === 1 && x.randomherobean.management === r0.randomherobean.management)
        && rolls[2].randomherobean.resetcount === 0 && paid.ok === 1 && me.coins === coins0 - 40 && paid.randomherobean.power === rolls[2].randomherobean.power && three.ok < 0
        && made.ok === 1 && rh && rh.base.pol === pend.management && rh.base.atk === pend.power && rh.base.int === pend.stratagem && rh.face === 'images/icon/player/faceA3.jpg' && !me.items['hero.gen.npc2'] && !me.ringHero,
        'Recruit Hero needs a Legendary Ring; locked attributes keep their values, three re-rolls a day are free and then cost coins and gold (40 with two locks); recruiting uses the ring');
      { // Without cents (rules.noCents) a paid re-roll is all gold: the coins at the shop's rate, and the gold.
        G.rules.noCents = true; me.items['hero.gen.npc2'] = 1;
        const g0 = await c.call('hero.GetRandomHero', {}); me.ringHero.resets = 3; const coinsWas = me.coins;
        for (const x of G.castlesOf(me)) x.res.gold = 0; city.res.gold = 300000;
        const one = await c.call('hero.RetSetHeroAttri', { lockmanagement: true, lockpower: false, lockstratagem: false });
        const left = Math.floor(city.res.gold), poor = await c.call('hero.RetSetHeroAttri', { lockmanagement: true, lockpower: false, lockstratagem: false });
        G.rules.noCents = false; me.items['hero.gen.npc2'] = 0; delete me.ringHero;
        ok(g0.ok === 1 && JSON.stringify(g0.randomherobean.resetPrice) === '[[0,110000],[0,220000],[0,440000]]' && one.ok === 1 && me.coins === coinsWas && Math.abs(left - 80000) < 1000
          && poor.ok < 0 && /costs 220,000 gold/.test(poor.errorMsg),
          `with no cents a paid re-roll costs gold only (one lock: 220,000), and the window gets the prices (${JSON.stringify(g0.randomherobean.resetPrice)})`); }
      { // The web client: the pink gem button beside the portrait opens Recruit Hero, with a portrait picker (Fox, Nov 24 2026).
        const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
        const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8'), css = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8');
        ok(/className:"fc-btn fc-ring"[^}]*onClick:\(\)=>j\(t\.jsx\(aowRingWin/.test(js) && /hero\.GenSaveRandomHero",\{castleid:e,heroname:h,faceurl:face\}/.test(js) && js.includes('"images/icon/player/faceA"+(i+1)+".jpg"')
          && /\.fc-ring\{bottom:218px;background-image:url\(\/flash\/ui\/menu\/stone_up\.png\)\}/.test(css) && css.includes('.fc-btn.ui-disabled{filter:none;opacity:1'),
          'the web client has the Recruit Hero button (the pink gem) and window, which sends the picked portrait; the buttons beside the portrait are never greyed out'); }
      { // Player Info as the live game's: every hero with sorting and the Select (champion) box; the field window's Champions.
        const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
        const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(js.includes('className:"aowpi-win"') && js.includes('aowTh("lv","Lv")') && js.includes('H("hero.SetShowHeroId",{heroid:id,bAddOrDel:!on})')
          && js.includes('children:"Champions"') && !js.includes('children:"Show Heroes"') && js.includes('function aowChampions(') && !/Security code|Account Protection/i.test(js.slice(js.indexOf('className:"aowpi-win"'), js.indexOf('className:"aowpi-win"') + 6000)),
          'the web client\'s Player Info lists every hero, sortable, with up to 3 champions to select; another lord\'s city has Champions (Hero Attributes)'); }
      { // Fox (Nov 24 2026): "Be an Evonian" couldn't be done: the web client had no Add to favorites button.
        const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
        const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        const q = G.quests.defs.get(226);
        ok(js.includes('onClick:aowFavGo,children:"Add to favorites"') && js.includes('H("common.addToFavorites",{})') && /Age of War/.test(JSON.stringify(q)) && !/%s/.test(JSON.stringify(q)),
          'the quest window has an Add to favorites button for Be an Evonian, which ticks it (common.addToFavorites), and the quest names Age of War'); }
      { // Fox (Nov 25 2026): a troop's icon in the city panel opens the Disband window for that troop; long counts fit their cells.
        const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
        const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(js.includes('t.jsx(I2,{troop:i.troop||{},castleId:n})') && js.includes('onClick:()=>aowCid&&aowDisband(aowOpen,aowCid,i,e[a])') && js.includes('open(t.jsx(gb,{castleId,u,have:Number(have)||0}),"bkdlg")')
          && js.includes('style:aowTroopFit(_e(e[a]))') && js.includes('["military","War Reports"]')
          && js.includes('t.jsx(c,{title:"Neutral",list:e.middle||[]})') && js.includes('v&&o&&t.jsx("div",{className:"al-bottom"+(C?"":" aow-subnote")')
          && js.includes('function aowRedReports(') && js.includes('aowRedReports()},[])')
          && js.includes('!m&&t.jsx("div",{className:"ws-stars"') && js.includes('aowGearUp&&t.jsxs("span",{className:"ws-sub aow-ws-up",children:[" · Researching Lv.",i+1," ",It(aowLeft)]})')
          && js.includes('Q.world&&F("world",{ts:V,sys:!0,parts:FC(Q.msg).parts,kind:"system"})') && js.includes('const aowStarTable={d:{8:[25,35,45,55]') && js.includes('function X1(e,n,s){const T=aowStarTable[s?"f":"d"][e];') && js.includes('aowCmd:"equipmenttech.speedUpResearch"') && (js.match(/H\(aowCmd\|\|ic\[e\],/g) || []).length === 3 && js.includes('H("equipmenttech.cancelResearch",{castleId:e.castleId})') && js.includes('title:"Build time for one",children:["⏱ ",It(Number(ne.time))]') && js.includes('It(Number(k.conditionBean.time)*w)')
          && /\.mm-btn:has\(>\.mm-alarm\)::after\{[^}]*var\(--aow-report-red[^}]*animation:aow-report-flash/.test(fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8')),
          'the city panel\'s troop icons open the Barracks\' Disband window for their troop, and its troop counts are fitted to their cells; the alliance window\'s Military tab is War Reports, its Manage pages show their messages and Diplomacy lists Neutral alliances; the Reports scroll flashes red under attack; the Workshop shows no stars on the mount; the Walls window shows build times; a Workshop tile under research shows its time left, Speed Up and Cancel; announcements to everyone show in World chat too'); }
      // The star window's Auto upgrade takes the most gem-efficient path by default, shows its expected cost and says so
      // (Fox, Dec 8 2026: "make the auto upgrade use the most gem efficient path by default and update the description
      // to state that"; "Also show the expected cost"; "they are sold in the shop for gold also": the description says
      // where gems come from, the shop too; patch-star-auto-efficient.py). Its planner, run from the bundle
      // with the window's own chances: 1 Delicate gem for the first three stars, 4 Delicate for the 4th, then 4
      // Flawless, and 2,613 gems' worth to 15 stars against 47,859 with Delicate only.
      {
        const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
        const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        const code = 'const ' + js.match(/K1=\[[^\]]*\]/)[0] + ';' + js.match(/const aowStarTable=\{.*?\}\};/)[0] + js.match(/function X1\(e,n,s\)\{.*?\}(?=const nf=)/)[0]
          + js.slice(js.indexOf('const aowStarFail='), js.indexOf('function ek({bean:e}){')) + ';return{aowStarPick,aowStarCost,aowStarCostText,aowStarPathText}';
        const S = new Function(code)();
        const path15 = S.aowStarPathText(), c15 = S.aowStarCost(0, 15, -1), d15 = S.aowStarCost(0, 15, 0), f12 = S.aowStarCost(0, 12, 5);
        // (the server's own chances: the window's X1 agrees with equipment.starRate at every star, gem kind and count)
        let same = true; for (let s = 0; s < 15; s++) for (const g of ['enhanced.star.1', 'enhanced.star.2']) for (let n = 1; n <= 4; n++) same = same && Math.abs(new Function(code.replace(/;return\{[^}]*\}$/, ';return X1'))()(s, n, g.endsWith('.2')) - G.equipment.starRate(s, g, n)) < 1e-9;
        ok(same && path15 === '1 Delicate gem for the 1st to 3rd stars, 4 Delicate gems for the 4th star, 4 Flawless gems for the 5th to 15th stars'
          && Math.round(c15.d + 2 * c15.f) === 2613 && Math.round(d15.d) === 47859 && d15.f === 0 && Math.round(f12.d) === 125 && Math.round(f12.f) === 165
          && JSON.stringify(S.aowStarPick(0, 10, 0, 50)) !== 'null' && S.aowStarPick(0, 10, 0, 0) === null
          && /about 91 Delicate and 165 Flawless gems on average/.test(S.aowStarCostText(0, 12, -1))
          && js.includes('[f,x]=u.useState(-1)') && js.includes('t.jsx("option",{value:-1,children:"Most efficient"}),t.jsx("option",{value:0,children:"Delicate gems only"})')
          && js.includes('y>o&&aowStarCostText(o,y,f)&&t.jsx("div",{className:"es-autonote es-autocost"') && js.includes('"Auto upgrade."') && js.includes('aowStarPick(w.current,y,hd,hf)')
          && js.includes('" drop from battles won at barbarian cities, come from Aries Amulets, and are sold in the shop for gold."') && !js.includes('they are not sold') && !js.includes('valleys → Delicate'),
          `the star window's Auto upgrade is Most efficient by default (${path15}; to 15 stars about ${Math.round(c15.d)} Delicate and ${Math.round(c15.f)} Flawless gems, against ${Math.round(d15.d)} Delicate only), shows the expected cost and describes it`);
      }
      // Fox's live capture of a Ring hero (Jessica): an On War book, then level-ups to 13 with 2,500 left over.
      me.items['player.experience.1.c'] = 1;
      const book = await c.call('hero.useItem', { castleId: castle.id, itemId: 'player.experience.1.c', heroId: rh.id });
      const ups = []; for (let i = 0; i < 13; i++) ups.push(await c.call('hero.levelUp', { castleId: castle.id, heroId: rh.id }));
      const rb = G.heroes.bean(rh);
      ok(book.ok === 1 && ups.slice(0, 12).every(u => u.ok === 1) && ups[12].ok === -99 && ups[12].errorMsg === 'You have insufficient experience points to upgrade.'
        && rh.level === 13 && rh.exp === 2500 && rh.points === 24 && rb.isHero === 4 && rb.upgradeExp === 25350 && rb.leadership === 93 && rb.leadershipAdded === 930 && rb.itemId === '',
        'a Ring hero, as live: On War gives 100,000 experience at level 1, each level costs 150 x level^2 and gives 2 points (level 13 with 2,500 left), and the hero shows as isHero 4 (leadership 81 + 1 a level since 1.32.0: 93)');
      { // Fox (Nov 25 2026): no experience item works on a hero at his highest level, Ring and historic heroes too; the item is kept.
        const was = { level: rh.level, exp: rh.exp }; rh.level = 120; me.items['player.experience.1.c'] = 1;
        c.inbox = c.inbox.filter(m => m.cmd !== 'hero.useItem');   // (an earlier test's reply left unread)
        const atTop = await c.call('hero.useItem', { castleId: castle.id, itemId: 'player.experience.1.c', heroId: rh.id });
        const keptRing = me.items['player.experience.1.c'] === 1 && rh.exp === was.exp;
        Object.assign(rh, was);
        me.items['player.experience.1.a'] = 2;
        const hist = { id: 1, name: 'Caesar', historic: 1, level: 150, exp: 0 }, plain = { id: 2, name: 'Plain', level: 100, exp: 0 }, young = { id: 3, name: 'Young', historic: 1, level: 149, exp: 0 };
        const r150 = G.itemUse.useOnHero(me, city, hist, 'player.experience.1.a', Date.now()), r100 = G.itemUse.useOnHero(me, city, plain, 'player.experience.1.a', Date.now());
        const left = me.items['player.experience.1.a'], r149 = G.itemUse.useOnHero(me, city, young, 'player.experience.1.a', Date.now());
        delete me.items['player.experience.1.a']; delete me.items['player.experience.1.c'];
        ok(atTop.ok < 0 && /highest level \(120\) and can't use On War/.test(atTop.errorMsg) && keptRing && Array.isArray(r150) && /\(150\)/.test(r150[1]) && hist.exp === 0
          && Array.isArray(r100) && /\(100\)/.test(r100[1]) && left === 2 && !Array.isArray(r149) && young.exp > 0,
          `experience items don't work on a hero at his highest level (a Ring hero at 120, a historic hero at 150, any other at 100) and aren't used up: "${atTop.errorMsg}"`); }
      const H = G.heroes, at = (lv, extra = {}) => ({ level: lv, exp: 0, base: { pol: 1, atk: 1, int: 1 }, added: { pol: 0, atk: 0, int: 0 }, points: 0, ...extra });
      const need = lv => H.persuadeNeed(at(lv)).join('x');
      const cap = at(99, { exp: H.expToNext(99) + 500 }), capCity = { heroes: [cap] }; cap.id = 1;
      const capUp = H.levelUp(capCity, 1), past = H.levelUp(capCity, 1); H.gainExp(cap, 1000);
      const ringTop = at(120, { ringHero: true, exp: 10 }); H.gainExp(ringTop, 1000);
      ok(need(47) === 'x0' && need(50) === 'x0' && need(54) === 'hero.loyalty.1x1' && need(100) === 'hero.loyalty.5x5' && need(120) === 'hero.loyalty.7x7'
        && !Array.isArray(capUp) && cap.level === 100 && cap.exp === 0 && Array.isArray(past) && H.maxLevel(ringTop) === 120 && ringTop.exp === 1010 && H.leadership(ringTop) === 200,
        'persuading a captive above level 50 takes a medal tier per 10 levels (54: 1 Cross Medal, 100: 5 Courage, 120: 7 Freedom); an ordinary hero stops at 100 with no experience kept, a Ring hero at 120 keeps gathering it');
      const hist = at(149, { historic: 146, exp: H.expToNext(149) }), histCity = { heroes: [hist] }; hist.id = 2;
      const histUp = H.levelUp(histCity, 2), histTop = H.levelUp(histCity, 2);
      const sp = G.logic.speed; G.logic.speed = 1;
      const live28 = G.armies.travelMs(554631, 555432, { archer: 150000 }, { techs: { 12: 10 } }, null, 6); G.logic.speed = sp;
      ok(!Array.isArray(histUp) && hist.level === 150 && hist.points === 1 && Array.isArray(histTop) && H.maxLevel(hist) === 150 && G.heroes.bean(rh).isHero === 4 && live28 === 28000,
        'a historic hero goes to level 150 with 1 point a level (Gao Guiying in the live ranking), and 150,000 Archers reinforce a city 1.4 tiles away in 28 seconds with a level 10 Relief Station, as live');
      // m3.79: RoboEvony levels a hero to 150 only when its HeroBean has ability > 0 (its isHeroMaxLvl), else to 100
      // (120 for isHero 4). It stopped Fox's historic heroes at 100.
      const robMax = b => b.ability > 0 ? 150 : b.isHero === 4 ? 120 : 100;
      const hb = G.heroes.bean(hist), ob = G.heroes.bean(at(100, {})), ringB = G.heroes.bean(rh);
      ok(hb.ability > 0 && hb.isHero === 1 && robMax(hb) === 150 && ob.ability === 0 && robMax(ob) === 100 && ringB.ability === 0 && robMax(ringB) === 120,
        'historic heroes carry ability > 0 in their HeroBean, so RoboEvony levels them to 150 (ordinary heroes 100, Ring heroes 120)');
      // A historic hero holds 1 point a level, counting the first (Fox, Nov 24 2026: Gao Guiying at 150 is her sheet +
      // 150 + her gear on live; ours had 2 a level since 0.3.61). Saved heroes are brought to it: short ones get the
      // rest to spend; ones over it lose the extra, unspent points first, then in proportion to where they went.
      const short = { historic: 146, level: 35, added: { pol: 10, atk: 5, int: 5 }, points: 0 }, lv1 = { historic: 146, level: 1, added: { pol: 0, atk: 1, int: 0 }, points: 0 };
      const gao = { historic: 686, level: 150, added: { pol: 0, atk: 300, int: 0 }, points: 0 };
      const split = { historic: 146, level: 100, added: { pol: 50, atk: 100, int: 30 }, points: 20 };
      const wild = { pol: 100, atk: 60, int: 40 }, wild2 = { pol: 5, atk: 5, int: 5 };
      const owed = G.hh.owed(short), owedAgain = G.hh.owed(short), trimmed = G.hh.owed(gao), trimmed2 = G.hh.owed(split), cut = G.hh.topUp(wild), topped = G.hh.topUp(wild2), none1 = G.hh.owed(lv1);
      const sum = o => o.pol + o.atk + o.int;
      ok(owed && !owedAgain && short.points === 14 && sum(short.added) + short.points === 34 && trimmed && gao.added.atk === 149 && gao.points === 0
        && trimmed2 && split.points === 0 && sum(split.added) === 99 && split.added.atk > split.added.pol && split.added.pol > split.added.int && cut && sum(wild) === G.hh.pointsAt(G.hh.wildLevel()) && topped && sum(wild2) === G.hh.pointsAt(G.hh.wildLevel())
        && none1 && sum(lv1.added) === 0 && lv1.points === 0,
        `historic heroes hold 1 point a level after the first (Fox: none at level 1): short ones get the rest (34 at level 35), ones over it lose the extra (Gao Guiying's 300 attack points at 150 to 149; ${JSON.stringify(split.added)} at 100), and wild ones in NPC cities have ${G.hh.pointsAt(G.hh.wildLevel())}`);
      { // Fox (Dec 5 2026): "Wild Historic heroes that are not the leaders of capital cities should always be level 30.
        // Then when captured will be level 1" (level 150 from Nov 25, which the Historic Cities' rulers keep); a
        // Historic Hero item gives one at 30. One waiting since then with 149 points has them cut to 29 in proportion.
        const free = G.hh.free()[0], fid = G.hh.state(free.id).fieldId, d = G.hh.defender(fid, Date.now()), a = G.hh.alloc(free.id);
        const o = G.hh.offer(free, { pol: 100, atk: 40, int: 9 });
        const [rid, rfid] = Object.entries(G.hh.rulers()).find(([id, f]) => G.hh.rulerAt(f)) || [], rb = rfid != null && G.hh.asRuler(rfid, G.npc.ruler(world.tileAt(srv.store, rfid)));
        const old = G.hh.free()[1], os = G.hh.state(old.id), oldWas = os.alloc; os.alloc = { pol: 100, atk: 40, int: 9 };
        const cut = { ...G.hh.alloc(old.id) }; os.alloc = oldWas;
        const cap = G.hh.captive(free);
        ok(d && d.level === 30 && sum(a) === 29 && d.attack === free.atk + a.atk && o.level === 30 && sum(o.added) === 29 && o.added.pol > o.added.atk && o.added.atk > o.added.int
          && sum(cut) === 29 && cut.pol > cut.atk && cut.atk > cut.int && cap.level === 1 && sum(cap.added) === 0
          && rb && rb.level === 150 && rb.historic === Number(rid) && rb.attack === G.npc.ruler(world.tileAt(srv.store, rfid)).attack,
          `wild historic heroes defend barbarian cities at level 30 (${free.name} with 29 points; one with 149 from before cut to 29: ${JSON.stringify(cut)}) and come at level 1 when captured; ${rb && rb.name} rules his Historic City at 150 (its own numbers); a Historic Hero item's hero is level 30 with 29`); }
      { // A historic hero defending a barbarian city has his own leadership at his level, his sheet's plus 1 a level (Fox,
        // Dec 5 2026: "they should also have their normal stats, not max"; 9999 from Nov 25), and leads the garrison by it:
        // as many as it covers get his whole bonus, a bigger garrison less of it.
        const free = G.hh.free()[0], fid = G.hh.state(free.id).fieldId, d = G.hh.defender(fid, Date.now()), tile = world.tileAt(srv.store, fid), techs = G.data.techs;
        const lr = G.rules.leadership, covers = (d.leadership * (lr.perPoint ?? 10) + d.level) * d.leadership;
        const small = { militia: covers }, big = { militia: covers * 100 }, inFull = G.npc.mods(tile, techs, d, small), plain = G.npc.mods(tile, techs, { ...d, leadership: undefined }, small);
        const thin = G.npc.mods(tile, techs, d, big);
        ok(d.leadership === free.ldr + 29 && d.level === 30 && inFull.attack === plain.attack && inFull.defence === plain.defence && thin.attack < inFull.attack && thin.defence < inFull.defence,
          `a historic hero defending a barbarian city has his own leadership at level 30 (${free.name}: ${free.ldr} + 29 = ${d.leadership}): ${covers.toLocaleString('en-US')} troops get his whole bonus (attack +${Math.round(inFull.attack)}%), 100 times that less (+${Math.round(thin.attack)}%)`); }
      if (rh) city.heroes = city.heroes.filter(h => h !== rh);
      me.title = titleWas; me.createdAt = createdWas; G.rules.rallyArmiesPerLevel = perRally;
    }
    // The Governor election (Fox and the wiki: one vote a day for any lord, himself included, from 1,000 prestige; the
    // weekly winner is Governor) and the Hall of Fame.
    {
      const G = srv.game, F = G.fame, prestigeWas = me.prestige, titleWas = me.title || 0;
      const fan = G.createPlayer({ name: 'Voter' }, { userName: 'Voter' });
      me.prestige = 500;
      const poor = await c.call('vote.voteToPlayerByName', { name: me.name });
      me.prestige = 2000; fan.prestige = 1000;
      const own = await c.call('vote.voteToPlayerByName', { name: me.name.toLowerCase() });
      const twice = await c.call('vote.voteToPlayerById', { playerId: me.id });
      const other = F.vote(fan, me, Date.now());
      const cur = await c.call('rank.getVoteRank', { key: '', pageNo: 1, pageSize: 10, sortType: 1 });
      ok(poor.ok < 0 && /1,000 prestige/.test(poor.errorMsg) && own.ok === 1 && twice.ok < 0 && /already voted today/.test(twice.errorMsg) && !Array.isArray(other)
        && cur.beans[0]?.userName === me.name && cur.beans[0].getvotes === 2 && cur.votestoal === 2 && cur.voteendtime > 0 && cur.voteendtime <= 7 * 86400,
        'a lord with 1,000 prestige votes once a day for any lord (himself too), and this week\'s poll shows the votes and when it closes');
      // The poll closes: the top lord is Governor for the next week.
      const st = F.state(); st.term -= 1; F.roll(Date.now());
      const pre = await c.call('rank.getVoteRank', { key: '', pageNo: 1, pageSize: 10, sortType: 0 }), his = await c.call('rank.getTopVotesPlayer', {});
      const me2 = G.beans.playerInfo(me, G.castlesOf(me));
      ok(F.isGovernor(me) && (me.buffs.TopeVotesPrivilegeBuf || 0) > Date.now() && F.chatName(me) === (me.sex ? 'Governess ' : 'Governor ') + me.name && me2.bdenyotherplayer === 1
        && pre.beans[0]?.userName === me.name && pre.beans[0].prweekvotes === 2 && his.beans[0]?.userName === me.name && his.beans[0].topvotes === 2 && /^\d{4}-\d\d-\d\d ~ \d{4}-\d\d-\d\d$/.test(his.beans[0].term),
        'when the poll closes its winner is Governor for the next week (the privilege buff, "Governor" in World Chat, the chat mute), and the results and the winners list show it');
      delete me.buffs.TopeVotesPrivilegeBuf;
      // The Hall of Fame: the first 100 lords to reach each mark.
      // (A new lord: the tick notes every lord, and the tester's prestige and title change during the run.)
      const star = G.createPlayer({ name: 'Famous' }, { userName: 'Famous' }); star.prestige = 30000; star.title = 4; F.check(star, Date.now());
      const p10 = await c.call('celeb.findPlayerByPrestige', { prestige: '10000' }), p50 = await c.call('celeb.findPlayerByPrestige', { prestige: '50000' });
      const baron = await c.call('celeb.findPlayerByTitle', { title: 'Baron' }), earl = await c.call('celeb.findPlayerByTitle', { title: 'Earl' });
      const stars = await c.call('celeb.findPlayerByStar', { starlv: 5 }), alliances = await c.call('celeb.findAllianceByPrestige', { prestige: '1000000' });
      const mine = p10.playerBean.find(b => b.userName === 'Famous');
      ok(mine && mine.ranking >= 1 && /^\d{4}\.\d\d\.\d\d/.test(mine.date) && !p50.playerBean.some(b => b.userName === 'Famous') && baron.playerBean.some(b => b.userName === 'Famous')
        && !earl.playerBean.some(b => b.userName === 'Famous') && stars.ok === 1 && alliances.ok === 1 && alliances.allianceBean.length === 0,
        'the Hall of Fame lists the first lords to reach each prestige mark and title, with the date');
      // 1.34.1 (Fox, Dec 28 2026: "I have since deleted that account, but now the hall of fame rank numbers are skewed"):
      // ranked among the lords still here; a lord gone leaves the lists (prune), and a lord removed takes his places with him.
      { const L = F.hall().prestige['10000'], was = [...L], ghost = 987654321;
        L.unshift({ id: ghost, at: 1 });
        const ranks = (await c.call('celeb.findPlayerByPrestige', { prestige: '10000' })).playerBean.map(b => b.ranking);
        const pruned = F.prune(), gone = !F.hall().prestige['10000'].some(e => e.id === ghost);   // (prune makes a new list)
        const extra = G.createPlayer({ name: 'Fleeting' }, { userName: 'Fleeting' }); extra.prestige = 30000; F.check(extra, Date.now());
        const had = F.hall().prestige['10000'].some(e => e.id === extra.id), forgot = F.forget(extra.id), left = !F.hall().prestige['10000'].some(e => e.id === extra.id);
        delete db.players[extra.id]; F.hall().prestige['10000'] = was.filter(e => db.players[e.id]);
        ok(ranks[0] === 1 && ranks.every((r, i) => r === i + 1) && pruned >= 0 && gone && had && forgot >= 1 && left,   // (the tick may prune first)
          `the Hall of Fame ranks only the lords still on the server (${ranks.slice(0, 4).join(', ')}...), drops entries of lords gone, and a lord removed leaves every list`); }
      // 1.40.0 (Fox, Dec 31 2026: "when an account has been banned, they should be removed from the hall of fame
      // menus"): a banned lord leaves every list while the ban lasts, the places below closing up; lifted, he's back.
      { const acc = { name: 'FamousAcct', createdAt: 0, playerId: star.id }; db.accounts.famousacct = acc;
        const listed = async () => (await c.call('celeb.findPlayerByPrestige', { prestige: '10000' })).playerBean;
        const before = await listed(), was = before.find(b => b.userName === 'Famous');
        G.security.ban(acc, Date.now() + 86400e3, 'Alts');
        const during = await listed(), title = await c.call('celeb.findPlayerByTitle', { title: 'Baron' });
        G.security.unban(acc);
        const after = await listed();
        delete db.accounts.famousacct;
        ok(was && !during.some(b => b.userName === 'Famous') && !title.playerBean.some(b => b.userName === 'Famous') && during.length === before.length - 1
          && during.every((b, i) => b.ranking === i + 1) && after.some(b => b.userName === 'Famous' && b.ranking === was.ranking),
          'a banned lord isn\'t in the Hall of Fame while the ban lasts (the places below move up), and is back once it\'s lifted'); }
      me.prestige = prestigeWas; me.title = titleWas;
    }
    // Account and profile: the Security Code, Vacation, Dream Truce, the portrait and the membership options.
    {
      const G = srv.game, A = G.account, city = G.db.castles[castle.id], taxNow = city.taxRate, pwd = sha1('secret');
      const tax = () => c.call('interior.modifyTaxRate', { castleId: castle.id, tax: taxNow });
      const unset = await c.call('common.getIsSecurityCodeSetted', {});
      const short = await c.call('common.setSecurityCode', { code: '12' });
      const set = await c.call('common.setSecurityCode', { code: '1234' });
      const isSet = await c.call('common.getIsSecurityCodeSetted', {});
      const guarded = await tax();
      const early = await c.call('common.setUnlockOption', { option: 16 });
      const wrong = await c.call('common.authSecurityCode', { code: '9999' });
      const right = await c.call('common.authSecurityCode', { code: '1234' });
      const unlock = await c.call('common.setUnlockOption', { option: 16 });
      const freed = await tax();
      ok(unset.isSetSecurityCode === false && short.ok < 0 && set.ok === 1 && isSet.isSetSecurityCode === true && guarded.ok === -200 && early.ok === -200
        && wrong.ok < 0 && right.ok === 1 && unlock.ok === 1 && freed.ok === 1,
        'a Security Code guards the tax rate (-200 asks for it); the right code unlocks that action for the session');
      const opt = await c.call('common.setProtectOption', { option: 15 }), got = await c.call('common.getProtectOption', {});
      const badChange = await c.call('common.changeSecurityCode', { curCode: '0000', newCode: '5678' });
      const changed = await c.call('common.changeSecurityCode', { curCode: '1234', newCode: '5678' });
      const oldCode = await c.call('common.authSecurityCode', { code: '1234' }), newCode = await c.call('common.authSecurityCode', { code: '5678' });
      ok(opt.ok === 1 && got.option === 15 && badChange.ok < 0 && changed.ok === 1 && oldCode.ok < 0 && newCode.ok === 1,
        'the protected actions can be chosen, and the code can be changed with the current one');
      // Removing a forgotten code takes 72 hours, and nothing protected can be done meanwhile.
      const rm = await c.call('common.removeSecurityCode', {});
      const removing = (me.buffs.RemovingSecurityCodeBuff || 0) - G.now();
      const blocked = await c.call('colony.abandonColony', { castleId: castle.id, targetCastleId: 1 });
      const back = await c.call('common.cancelRemovingSecurityCodeProcess', {});
      const kept = !!me.security && !me.security.removeAt && !me.buffs.RemovingSecurityCodeBuff;
      await c.call('common.removeSecurityCode', {});
      me.security.removeAt = G.now() - 1;
      const gone = await c.call('common.getIsSecurityCodeSetted', {});
      const ev = await c.wait('server.SecurityCodeRemovedEvent').then(() => true, () => false);
      ok(rm.ok === 1 && removing > 71 * 3600000 && removing <= 72 * 3600000 && blocked.ok === -1 && /being removed/.test(blocked.errorMsg) && back.ok === 1 && kept
        && gone.isSetSecurityCode === false && ev && !me.security,
        'removing the Security Code takes 72 hours (no protected actions meanwhile) and can be called off; when it is done the client is told');

      // Vacation: 10 cents a day (and 10 more per colony every 3 days), at least 2 days, at least 24 hours.
      const coinsWas = me.coins, createdWas = me.createdAt;
      me.coins = 5;
      const badPwd = await c.call('furlough.isFurlought', { playerId: me.id, day: 3, password: sha1('nope'), isAutoFurlough: false });
      const oneDay = await c.call('furlough.isFurlought', { playerId: me.id, day: 1, password: pwd, isAutoFurlough: false });
      const broke = await c.call('furlough.isFurlought', { playerId: me.id, day: 3, password: pwd, isAutoFurlough: false });
      me.coins = 1000;
      const cost = A.vacationCost(me, 3), colonies = G.colonies.records().filter(r => r.suzerainPlayerId === me.id && r.status !== 1).length;
      const away = await c.call('furlough.isFurlought', { playerId: me.id, day: 3, password: pwd, isAutoFurlough: false });
      const raider = G.createPlayer({ name: 'Raider' }, { userName: 'Raider' }); raider.createdAt = 0; me.createdAt = 0;
      const noWar = G.war.cantDeclare(raider, me, G.now());
      const busy = await tax();
      ok(badPwd.ok < 0 && oneDay.ok < 0 && /2 days/.test(oneDay.errorMsg) && broke.ok === -28 && cost === 30 + colonies * 10 && away.ok === 1 && me.coins === 1000 - cost
        && away.playerBean.furlough === true && away.playerBean.furloughDay === 3 && noWar && /vacation/.test(noWar[1]) && busy.ok < 0 && /vacation/i.test(busy.errorMsg),
        `Vacation costs 10 cents a day plus 10 per colony every 3 days (${cost} cents here), needs the password and 2 days; meanwhile nothing can be done and no war declared`);
      const c4 = new FakeClient(PORTS.gamePort); await c4.ready();
      c4.send('gameClient.version', '091103_11'); c4.send('login', { user: 'tester', pwd });
      const hol = (await c4.wait('server.LoginResponse')).data;
      const tooSoon = await c4.call('furlough.cancelFurlought', {});
      me.furlough.start -= 25 * 3600000;
      const home = await c4.call('furlough.cancelFurlought', {});
      c4.close();
      const [hh, mm, wait] = String(hol.msg).split(',').map(Number);
      ok(hol.ok === -100 && hh >= 71 && hh <= 72 && mm >= 0 && wait > 1430 && wait <= 1440 && tooSoon.ok < 0 && /24 hours/.test(tooSoon.errorMsg) && home.ok === 1 && !me.furlough && (await tax()).ok === 1,
        'logging in on vacation shows the Holiday window (time left, and when it can be called off); it can be called off after 24 hours');
      me.coins = 100; me.furlough = { start: G.now() - 2 * 86400000, end: G.now() - 1, days: 2, auto: true }; A.tick(G.now());
      const renewed = me.furlough && me.furlough.end > G.now() && me.coins === 100 - A.vacationCost(me, 2);
      me.coins = 0; me.furlough.end = G.now() - 1; A.tick(G.now());
      ok(renewed && !me.furlough, 'Auto Extend renews a vacation while the coins last');
      me.coins = coinsWas;

      // Dream Truce: 10 hours of truce a day from the chosen time, one item a day; the time can change once in 72 hours.
      const t0 = G.now(), hour = (new Date(t0).getHours() + 2) % 24;
      me.items['player.truce.dream'] = 0;
      const none = await c.call('truce.setDreamTruce', { hour, minute: 0, second: 0, password: pwd });
      me.items['player.truce.dream'] = 2;
      const badDream = await c.call('truce.setDreamTruce', { hour, minute: 0, second: 0, password: sha1('nope') });
      const d1 = await c.call('truce.setDreamTruce', { hour, minute: 0, second: 0, password: pwd });
      const [a1, b1] = A.dreamWindows(me)[0];
      const d2 = await c.call('truce.setDreamTruce', { hour: (hour + 5) % 24, minute: 0, second: 0, password: pwd });
      const wins = A.dreamWindows(me);
      ok(none.ok === -44 && badDream.ok < 0 && d1.ok === 1 && d2.ok === 1 && b1 - a1 === 10 * 3600000 && a1 > t0 && a1 - t0 <= 2 * 3600000 && wins.length === 2 && Math.abs(wins[1][0] - a1 - 86400000) <= 3600000
        && !me.items['player.truce.dream'] && me.buffs.DreamTruceBuff === wins[1][1] && G.war.truce(me, a1 + 1000) && !G.war.truce(me, a1 - 1000)
        && /Truce/.test(G.war.cantDeclare(raider, me, a1 + 1000)?.[1] || ''),
        'a Dream Truce gives 10 hours of truce a day from the chosen time (another one adds a day at the same time), and no war can be declared during it');
      const ch = await c.call('truce.changeDreamTruceTime', { hour: (hour + 3) % 24, minute: 30, second: 0, password: pwd });
      const ch2 = await c.call('truce.changeDreamTruceTime', { hour: hour, minute: 0, second: 0, password: pwd });
      const after = A.dreamWindows(me);
      const cancelBad = await c.call('truce.cancelDreamTruce', { password: sha1('nope') }), cancel = await c.call('truce.cancelDreamTruce', { password: pwd });
      ok(ch.ok === 1 && ch2.ok < 0 && /72 hours/.test(ch2.errorMsg) && after.length === wins.length && cancelBad.ok < 0 && cancel.ok === 1 && !me.dreamTruce && !me.buffs.DreamTruceBuff,
        'the Dream Truce starting time can be changed once every 72 hours, and the Dream Truce can be cancelled with the password');

      // The portrait changes (a New ID each time, 1.20.0); the headline and the membership e-mail are kept.
      const faceWas = me.faceUrl, sexWas = me.sex;
      // (1.20.0, Fox, Dec 20 2026: the portrait changes as often as the lord likes, a New ID each time; a change of sex
      // turns his Queen into a King, or his King a Queen, in every city, and his unopened royal helms with them)
      const faceCity = G.castlesOf(me)[0], royalHero = G.heroes.makeRoyal({ id: srv.store.id(), name: '', level: 1, exp: 0, status: 0, loyalty: 100, base: {}, added: { pol: 0, atk: 0, int: 0 }, equip: {}, points: 0 }, me);
      const named = G.heroes.makeRoyal({ id: srv.store.id(), name: 'Matilda', level: 1, exp: 0, status: 0, loyalty: 100, base: {}, added: { pol: 0, atk: 0, int: 0 }, equip: {}, points: 0 }, me);
      G.heroes.list(faceCity).push(royalHero, named); const royalWas = `${royalHero.name}/${royalHero.king}`;
      me.items['player.name.1.a'] = 0; me.items['player.box.hero.queen'] = 2; delete me.items['player.box.hero.king'];
      const badFace = await c.call('common.changeUserFace', { faceUrl: 'http://example.com/x.jpg', sex: 1 });
      const noId = await c.call('common.changeUserFace', { faceUrl: 'images/icon/player/faceB2.jpg', sex: 1 });
      me.items['player.name.1.a'] = 3;
      const face = await c.call('common.changeUserFace', { faceUrl: 'images/icon/player/faceB2.jpg', sex: 1 });
      const asKing = `${royalHero.name}/${royalHero.king}/${royalHero.face}`, namedAs = `${named.name}/${named.king}`, helms = `${me.items['player.box.hero.king'] || 0}/${me.items['player.box.hero.queen'] || 0}`;
      const same = await c.call('common.changeUserFace', { faceUrl: 'images/icon/player/faceB2.jpg', sex: 1 });
      const face2 = await c.call('common.changeUserFace', { faceUrl: 'images/icon/player/faceA1.jpg', sex: 0 });
      const asQueen = `${royalHero.name}/${royalHero.king}`, idsLeft = me.items['player.name.1.a'];
      G.heroes.list(faceCity).splice(G.heroes.list(faceCity).indexOf(royalHero), 1); G.heroes.list(faceCity).splice(G.heroes.list(faceCity).indexOf(named), 1); delete me.items['player.box.hero.king']; delete me.items['player.box.hero.queen'];
      const faceBean = G.beans.player(me, G.castlesOf(me), G.now());
      const head = await c.call('common.changeHeadline', { headline: 'Fox den' });
      const badMail = await c.call('common.setEvonyMemberEMail', { email: 'not-mail' }), mail = await c.call('common.setEvonyMemberEMail', { email: 'lord@example.com' });
      const bean = G.beans.player(me, G.castlesOf(me), G.now());
      ok(badFace.ok < 0 && noId.ok < 0 && /New ID/.test(noId.errorMsg) && face.ok === 1 && face2.ok === 1 && same.ok < 0 && /already your portrait/.test(same.errorMsg) && idsLeft === 1
        && royalWas === 'Queen/queen' && asKing === 'King/king/images/icon/player/king.png' && namedAs === 'Matilda/king' && helms === '2/0' && asQueen === 'Queen/queen'
        && faceBean.changedFace === false && me.faceUrl === 'images/icon/player/faceA1.jpg' && head.ok === 1 && bean.headline === 'Fox den'
        && badMail.ok < 0 && mail.ok === 1 && bean.emailAddress === 'lord@example.com' && bean.isEvonyMember === true,
        `the portrait changes as often as the lord likes, a New ID each time (none: refused; the same portrait: refused, free); to a lady the Queen becomes a King (${asKing}), a named one keeps her name (${namedAs}) and the unopened Queen's helms become King's (${helms}); back to a lord, a Queen again; the headline and the membership e-mail are kept`);
      me.faceUrl = faceWas; me.sex = sexWas; delete me.changedFace; me.createdAt = createdWas;
    }
    // Building queues: per city, up to rules.buildQueue.max (25) whatever the title, no Bernini's Hammer (Fox, Dec 5
    // 2026: retired, rules.retiredItems); queuing pays the cost.
    {
      const G = srv.game, Q = G.buildQueue, L = G.logic, city = G.db.castles[castle.id], now0 = Date.now();
      const titleWas = me.title || 0, coinsWas = me.coins, resWas = { ...city.res }, maxWas = G.rules.buildQueue.max;
      for (const k of ['food', 'wood', 'stone', 'iron']) city.res[k] = 1e6;
      const entries = () => Object.entries(city.buildings).map(([pos, b]) => [Number(pos), b]);
      const [farmPos, farm] = entries().find(([, b]) => b.typeId === 7 && b.status === 0 && b.level >= 1 && b.level <= 7);
      const [busyPos, bb] = entries().find(([pos, b]) => b.status === 0 && b.level >= 1 && pos !== farmPos && b.typeId !== 31 && b.typeId !== 32);
      const [demPos, dem] = entries().find(([pos, b]) => b.status === 0 && b.level >= 1 && pos !== farmPos && pos !== busyPos && b.typeId !== 31 && b.typeId !== 32);
      const plot = Array.from({ length: 32 }, (_, i) => i).find(i => !city.buildings[i]);
      const farmLv = farm.level, bbWas = { ...bb }, demWas = { ...dem };
      Object.assign(bb, { status: 1, startTime: now0, endTime: now0 + 3600000, cost: null });   // the builders are busy
      me.title = 0; me.coins = 100; delete me.items['player.queue.building'];
      const tenForAll = Q.limit(me) === 25 && Q.limit({ title: 7 }) === 25;   // (25 since Dec 12 2026: "let's up the build que limit to 25")
      G.rules.buildQueue.max = 4;
      // (Resources also move with production and upkeep, so the payments are watched where they're made.)
      const pays = [], payWas = L.pay; L.pay = (...a) => { pays.push([a[1].food, a[2]]); return payWas.apply(L, a); };
      const q1 = await c.call('castle.newBuildingQueue', { castleId: castle.id, type: 7, level: farmLv + 1, positionId: farmPos });
      const add1 = await c.wait('server.BuildingQueueUpdate', 3000, d => d.buildingQueueBean.status === 1).then(m => m.data, () => null);
      const q2 = await c.call('castle.newBuildingQueue', { castleId: castle.id, type: 7, level: farmLv + 2, positionId: farmPos });
      const q3 = await c.call('castle.newBuildingQueue', { castleId: castle.id, type: 1, level: 1, positionId: plot });
      const q4 = await c.call('castle.demolishBuildingQueue', { castleId: castle.id, type: dem.typeId, level: dem.level - 1, positionId: demPos });
      const full = await c.call('castle.newBuildingQueue', { castleId: castle.id, type: 7, level: farmLv + 3, positionId: farmPos });
      // A full queue is said straight away when the builders are busy (Fox, Dec 5 2026: "I need a notification when the
      // player tries to que a building but the que is full"): -201 and the queue's message instead of -48's queue offer.
      const plot2 = Array.from({ length: 32 }, (_, i) => i).find(i => !city.buildings[i] && i !== plot);
      const upFull = await c.call('castle.upgradeBuilding', { castleId: castle.id, positionId: farmPos });
      const newFull = await c.call('castle.newBuilding', { castleId: castle.id, positionId: plot2, buildingType: 1 });
      G.rules.buildQueue.max = maxWas;
      const upRoom = await c.call('castle.upgradeBuilding', { castleId: castle.id, positionId: farmPos });
      const pubQ = path.join(__dirname, '..', 'public'), jsQ = fs.readFileSync(path.join(pubQ, 'assets', fs.readFileSync(path.join(pubQ, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      ok(upFull.ok === -201 && /queue is full/.test(upFull.errorMsg) && newFull.ok === -201 && /queue is full/.test(newFull.errorMsg) && upRoom.ok === -48
        && jsQ.includes('function wl(e){aowQueueFull(e);') && jsQ.includes('function Df(e){aowQueueFull(e);') && jsQ.includes('aowNotice("Building queue full"'),
        `with the builders busy and the queue full, building or upgrading says the queue is full ("${upFull.errorMsg}"), and the client pops up a Building queue full notice; with room, -48 still offers the queue`);
      const list = Q.list(city).map(q => [q.pos, q.level, q.kind]);
      G.items.add(me, 'player.queue.building', 2);
      const sold = G.items.buy(me, 'player.queue.building', 1);
      ok(tenForAll && q1.ok === 1 && add1 && add1.buildingQueueBean.level === farmLv + 1 && add1.buildingQueueBean.queueType === 1 && add1.buildingQueueBean.costTime > 0
        && pays[0]?.[0] === L.condition(city, me, 7, farmLv + 1).food && pays[0][1] === -1 && q2.ok === 1 && q3.ok === 1 && q4.ok === 1 && me.coins === 100
        && full.ok < 0 && /A city can queue 4 buildings/.test(full.errorMsg) && !me.items['player.queue.building'] && Array.isArray(sold) && sold[0] === -44
        && JSON.stringify(list) === JSON.stringify([[farmPos, farmLv + 1, 1], [farmPos, farmLv + 2, 1], [plot, 1, 1], [demPos, dem.level - 1, 0]]),
        'while the builders are busy a city queues buildings, new ones, next levels and demolitions (up to 25 whatever the title), paying for each and needing no Bernini\'s Hammer (retired: none given or sold)');
      const free = await c.call('castle.speedupBuildingQueue', { castleId: castle.id, queueId: Q.list(city)[0].id, itemId: 'free.speed' });
      const need = await c.call('castle.getBuildingQueueCoinsNeed', { castleId: castle.id, queueId: Q.list(city)[1].id });
      const sped = await c.call('castle.speedupBuildingQueue', { castleId: castle.id, queueId: Q.list(city)[1].id, itemId: 'coins.speed' });
      const coinsLeft = me.coins;
      const cancel = await c.call('castle.cancelBuildingQueue', { castleId: castle.id, queueId: Q.list(city)[3].id });
      const bean = G.beans.castle(city, me);
      ok(free.ok === 1 && need.coinsNeed >= 1 && sped.ok === 1 && coinsLeft === 100 - need.coinsNeed && Q.list(city).slice(0, 2).every(q => Q.seconds(city, me, q) === 0)
        && cancel.ok === 1 && Q.list(city).length === 3 && bean.buildingQueues.length === 3 && bean.buildingQueues[2].name === 'Cottage',
        'a queued building can be sped up before it starts, and called off; the city shows its queue');
      // 1.18.6 (a mobile player, Dec 17 2026, "can't build a building in this spot"): calling off a queued new building
      // takes its queued later levels with it, cost back, rather than leaving them waiting for a free builder with the
      // plot empty; a leftover from before goes when the city's timers run; and tapping an empty plot opens the build
      // list unless a new building is queued there (the Building window said "This plot is now empty." for anything else).
      {
        const a1 = await c.call('castle.newBuildingQueue', { castleId: castle.id, type: 1, level: 1, positionId: plot2 });
        const a2 = await c.call('castle.newBuildingQueue', { castleId: castle.id, type: 1, level: 2, positionId: plot2 });
        const both = Q.list(city).filter(q => q.pos === plot2).map(q => q.level).join();
        pays.length = 0;
        const off = await c.call('castle.cancelBuildingQueue', { castleId: castle.id, queueId: Q.list(city).find(q => q.pos === plot2 && q.level === 1)?.id });
        const left = Q.list(city).filter(q => q.pos === plot2).length, refunds = pays.filter(([, sign]) => sign === 1).length;
        Q.list(city).push({ id: 9999, pos: plot2, typeId: 1, level: 2, kind: 1, cost: null, secs: 60, saved: 0, at: Date.now() });
        G.completeDue(city, true);
        const stale = Q.list(city).some(q => q.pos === plot2), busy = L.busy(city, me);
        await sleep(200); for (let i = c.inbox.length - 1; i >= 0; i--) if (c.inbox[i].cmd === 'server.BuildingQueueUpdate') c.inbox.splice(i, 1);   // (not to be taken for the next check's)
        ok(a1.ok === 1 && a2.ok === 1 && both === '1,2' && off.ok === 1 && left === 0 && refunds === 2 && !stale && busy && Q.list(city).length === 3
          && jsQ.includes('N.kind==="plot"?a(aowQueuedPlot(s,Number(N.el.dataset.pid))?') && jsQ.includes('M.kind==="plot"&&l(aowQueuedPlot(n,N)?'),
          `calling off a queued new Cottage takes its queued level 2 with it, both refunded (${both} queued, ${left} left, ${refunds} refunds); a leftover level 2 on the empty plot goes while the builders are still busy (${stale ? 'still there' : 'gone'}); an empty plot's tap opens the build list unless a new building is queued there`);
      }
      // The builder comes free: the queue runs in order; an entry whose plot was taken meanwhile is dropped and refunded.
      city.buildings[plot] = { typeId: 3, level: 1, status: 0, startTime: 0, endTime: 0 };
      pays.length = 0;
      bb.endTime = Date.now() - 1000;
      G.completeDue(city, true);
      const started = await c.wait('server.BuildingQueueUpdate', 3000, d => d.buildingQueueBean.status === 3).then(() => true, () => false);
      const dropped = await c.wait('server.BuildingQueueUpdate', 3000, d => d.buildingQueueBean.status === 4).then(m => m.data.buildingQueueBean, () => null);
      ok(farm.level === farmLv + 2 && farm.status === 0 && Q.list(city).length === 0 && started && dropped && dropped.name === 'Cottage' && dropped.positionId === plot
        && pays.some(([f, sign]) => sign === 1 && f === L.condition(city, me, 1, 1).food),
        'when the builder is free the queued buildings start one after another; one whose requirements are no longer met is dropped and its cost returned');
      delete L.pay;
      delete city.buildings[plot]; Object.assign(bb, bbWas); Object.assign(dem, demWas); farm.level = farmLv;
      Object.assign(city.res, resWas); me.title = titleWas; me.coins = coinsWas;
    }
    // Complete All in the Quests window (1.10.5; Fox, Dec 5 2026: "add a "complete all" button for quests at the top
    // right of the quest ui. That will claim all currently completed quests"): quest.awardAll claims every finished
    // Routine Quest and those claiming opens, but not promotions (they use up gold and medals).
    {
      const G = srv.game, acct = { name: 'Claimer', createdAt: G.now(), playerId: null }; G.db.accounts.claimer = acct;
      const pq = G.createPlayer(acct), cq = G.castlesOf(pq)[0], rq = [], cn = { id: 'claim-test', player: pq, ip: 'test', closed: false, send: (cmd, data) => rq.push({ cmd, data }), close(){} };
      const askQ = (cmd, data) => { rq.length = 0; G.handle(cn, cmd, { ...data, castleId: cq.id, packageId: 1 }); return rq.find(r => r.cmd === cmd)?.data; };
      cq.buildings[-1].level = 3; cq.res.gold = 50000; for (const k of ['food', 'wood', 'stone', 'iron']) cq.res[k] = 1e6;
      cq.buildings[0] = { typeId: 1, level: 3, status: 0, startTime: 0, endTime: 0 }; cq.buildings[1] = { typeId: 1, level: 2, status: 0, startTime: 0, endTime: 0 };
      const before = G.quests.finishedIds(pq, cq, G.now()).map(id => G.quests.defs.get(id).name), gold0 = cq.res.gold, prestige0 = pq.prestige || 0;
      const all = askQ('quest.awardAll', {}), again = askQ('quest.awardAll', {});
      const left = G.quests.finishedIds(pq, cq, G.now()).map(id => G.quests.defs.get(id).name);
      const pubA = path.join(__dirname, '..', 'public'), jsA = fs.readFileSync(path.join(pubA, 'assets', fs.readFileSync(path.join(pubA, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      ok(all.ok === 1 && all.claimed.length > before.length - 1 && ['Cottage Building', 'Town Hall Upgrade', 'Daily Amulet'].every(n => all.claimed.includes(n)) && !all.claimed.includes('Lieutenant')
        && JSON.stringify(all.skipped) === '["Lieutenant"]' && !(pq.rank > 0) && cq.res.gold >= gold0 && (pq.prestige || 0) > prestige0 && JSON.stringify(left) === '["Lieutenant"]'
        && again.ok === 1 && again.claimed.length === 0 && jsA.includes('H("quest.awardAll",{castleId:n})') && jsA.includes('children:"Complete All"'),
        `Complete All claims every finished quest and those it opens (${all.claimed.join(', ')}), not the promotion (Lieutenant: it uses up gold), and the Quests window has the button`);
      // The Feasting Hall's heroes in the order dragged (1.10.6; Fox, Dec 5 2026: "allow players to click and drag to
      // reorder heroes in the feasting hall"): hero.setHeroOrder puts the city's heroes in that order, those it leaves
      // out after; ids that aren't the city's heroes change nothing.
      const hs = ['Aldric', 'Brenna', 'Cassius', 'Dagny'].map(n => { const h = { ...G.heroes.makeHero(5, null, new Set()), id: G.store.id(), status: 0, name: n }; G.heroes.list(cq).push(h); return h; });
      const [A1, B1, C1, D1] = hs, ord = askQ('hero.setHeroOrder', { order: `${D1.id},${B1.id},999999999,${A1.id}` });
      const names = G.heroes.list(cq).map(h => h.name), bean = G.beans.castle(cq, pq).heros.map(h => h.name);
      ok(ord.ok === 1 && names.join() === 'Dagny,Brenna,Aldric,Cassius' && bean.join() === names.join() && ord.order === [D1, B1, A1, C1].map(h => h.id).join(',')
        && jsA.includes('H("hero.setHeroOrder",{castleId:n,order:ids.join(",")})') && jsA.includes('onPointerDown:_===j?void 0:ev=>aowRowDrag(ev,_,aowSetDr,aowMove)'),
        `the Feasting Hall's heroes take the order dragged, those it leaves out after (${names.join(', ')}), and the city's hero list follows it`);
      // The journal and the admin page's Investigate view (1.11.0; Fox, Dec 5 2026: "In the admin panel I need to be
      // able to see the log of players activities ... and I need to be able to see each city they have, how much
      // resources that city has, how many of each troop they have, what valleys they own"): what he did, in order,
      // with the items it moved; his cities in full.
      const plotJ = Array.from({ length: 32 }, (_, i) => i).find(i => !cq.buildings[i]);
      askQ('castle.newBuilding', { positionId: plotJ, buildingType: 1 });
      const jl = G.journal.list(pq.id, {}).map(l => `${l.k}: ${l.s}`);
      const inv = G.admin.page(new URLSearchParams({ view: 'investigate', name: 'Claimer' })), invHtml = typeof inv === 'string' ? inv : String(inv?.body || '');
      ok(jl[0] === `build: Started building Cottage in ${cq.name}.` && jl.some(l => l.startsWith('quest: Claimed every finished quest')) && jl.some(l => /^item: Claimed every finished quest.*: \+/.test(l))
        && invHtml.includes('Investigate: Claimer') && invHtml.includes(`<b>${cq.name}</b>`) && invHtml.includes('Started building Cottage') && invHtml.includes('<h4>Valleys'),
        `a lord's journal keeps what he did, newest first, with the items each command moved (${jl.slice(0, 3).join(' | ')}), and the admin page's Investigate view shows it with his cities`);
      G.abandonCastle?.(pq, cq);
    }
    // A queued building keeps the time it had when it was queued, and pays its cost then (1.10.3; Fox, Dec 5 2026:
    // "When a building is qued it should consume the resources it needs to build and it should use the current build
    // time. If I que a building and then remove the mayor, the build time should remain the same").
    {
      const G = srv.game, Q = G.buildQueue, L = G.logic, city = G.db.castles[castle.id], now0 = Date.now(), spWas = L.speed;
      const resWas = { ...city.res }; for (const k of ['food', 'wood', 'stone', 'iron']) city.res[k] = 1e6;
      const entries = () => Object.entries(city.buildings).map(([pos, b]) => [Number(pos), b]);
      const [busyPos, bb] = entries().find(([, b]) => b.status === 0 && b.level >= 1 && b.typeId !== 31 && b.typeId !== 32);
      const [upPos, up] = entries().find(([pos, b]) => pos !== busyPos && b.status === 0 && b.level >= 1 && b.level < 9 && b.typeId !== 31 && b.typeId !== 32);
      const bbWas = { ...bb }, upWas = { ...up }, hookWas = L.hooks.mayor, qWas = city.buildQ;
      L.speed = 1;   // (this world's times are seconds)
      Object.assign(bb, { status: 1, startTime: now0, endTime: now0 + 3600000, cost: null });   // the builders are busy
      L.hooks.mayor = (c, kind) => kind === 'points:pol' ? 300 : hookWas(c, kind);               // a Mayor with 300 politics
      const withMayor = L.buildSeconds(me, up.typeId, up.level + 1, city), cost = L.condition(city, me, up.typeId, up.level + 1).food, food0 = city.res.food;
      const qd = await c.call('castle.newBuildingQueue', { castleId: castle.id, type: up.typeId, level: up.level + 1, positionId: upPos });
      const paid = food0 - city.res.food;
      L.hooks.mayor = hookWas;                                                                      // the Mayor removed
      const without = L.buildSeconds(me, up.typeId, up.level + 1, city), q = Q.list(city).find(x => x.pos === upPos), shown = q && Q.seconds(city, me, q);
      bb.endTime = Date.now() - 1000; G.completeDue(city, true);
      const took = Math.round((up.endTime - up.startTime) / 1000), started = up.status === 1;
      L.speed = spWas; Object.assign(bb, bbWas); Object.assign(up, upWas); city.buildQ = qWas || []; Object.assign(city.res, resWas);
      ok(qd.ok === 1 && withMayor < without && shown === withMayor && started && took === withMayor && Math.abs(paid - cost) <= cost * 0.02 + 5,
        `a queued building pays its cost when it's queued (${Math.round(paid)} food of ${cost}) and keeps the time it had then: queued with a Mayor at ${withMayor}s, it still takes ${took}s after he's removed (${without}s without him)`);
    }
    // Queuing is free, so the web client queues without asking (Fox, Dec 12 2026: "remove the que and confirmation
    // buttons. Just have the build/upgrade add it to que"), and + / - buttons above the portrait turn on Upgrade and
    // Downgrade modes in which clicking a building upgrades or lowers it, queuing it when the builders are busy
    // (patch-direct-build-queue.py, patch-build-mode.py). The bundle's own click handler is run here against this server.
    {
      const G = srv.game, city = G.db.castles[castle.id], now0 = Date.now();
      const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
      const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8'), css = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8');
      const busyFn = new Function(js.match(/function aowBuildersBusy\(e\)\{[^}]*\}/)[0] + '; return aowBuildersBusy;')();
      const toasts = [], BM = { mode: 'up', busy: new Set() };
      const click = new Function('H', 'G', 'en', 'wl', '_n', 'aowBuildersBusy', 'aowBMToast', 'aowBM', js.match(/async function aowBMClick\(c,pos,el\)\{[\s\S]*?\n(?=function aowBMWarn)/)[0] + '; return aowBMClick;')(
        (cmd, d) => c.call(cmd, d), r => Number(r && r.ok) === 1, () => {}, r => r.errorMsg || r.msg || 'Command failed.', {}, busyFn, (el, text, kind) => toasts.push(kind + ': ' + text), BM);
      const resWas = { ...city.res }, qWas = city.buildQ; for (const k of ['food', 'wood', 'stone', 'iron']) city.res[k] = 1e6;
      const entries = () => Object.entries(city.buildings).map(([pos, b]) => [Number(pos), b]);
      for (const [, b] of entries()) if (b.status) Object.assign(b, { status: 0, startTime: 0, endTime: 0, cost: null });   // the builders free
      const [upPos, up] = entries().find(([, b]) => b.status === 0 && b.level >= 1 && b.level < 8 && b.typeId !== 31 && b.typeId !== 32);
      const [dnPos, dn] = entries().find(([pos, b]) => pos !== upPos && b.status === 0 && b.level >= 2 && b.typeId !== 31 && b.typeId !== 32);
      const upWas = { ...up }, dnWas = { ...dn }, lv = up.level;
      const bean = () => G.beans.castle(city, me);
      await click(bean(), upPos, null);                       // builders free: it starts
      const started = up.status === 1 && up.level === lv;
      await click(bean(), upPos, null);                       // the same building again, builders busy: the next level queued
      BM.mode = 'down';
      await click(bean(), dnPos, null);                       // Downgrade, builders busy: a demolition queued
      await click(bean(), -1, null);                          // the Town Hall can't be lowered
      const queued = G.buildQueue.list(city).map(q => [q.pos, q.level, q.kind]);
      Object.assign(up, upWas); Object.assign(dn, dnWas); city.buildQ = qWas || []; Object.assign(city.res, resWas); void now0;
      const name = G.logic.typeName(up.typeId), dname = G.logic.typeName(dn.typeId);
      ok(started && JSON.stringify(queued) === JSON.stringify([[upPos, lv + 2, 1], [dnPos, dn.level - 1, 0]])
        && JSON.stringify(toasts) === JSON.stringify([`ok: ${name}: upgrading to Lv ${lv + 1}`, `ok: ${name}: upgrade queued`, `ok: ${dname}: downgrade queued`, 'err: The Town Hall cannot be demolished.'])
        && busyFn({ ok: -48, errorMsg: 'Your builders are already working on another building.' }) && !busyFn({ ok: -48, errorMsg: 'Requires Town Hall level 6.' }) && !busyFn({ ok: 1 })
        && !js.includes('A builder is busy. Queue ') && js.includes('aowBuildersBusy(z)?await R()') && js.includes('if(aowBuildersBusy(N)){await k(M);return}')
        && js.includes('t.jsx(aowBuildModeBtns,{view:a})') && js.includes('if(aowBM.mode&&M.kind==="building"){aowBMClick(n,N,M.el);return}')
        && js.includes('if(N&&aowBM.mode&&(N.kind==="building"||N.kind==="th")){aowBMClick(s,N.kind==="th"?-1:') && js.includes('"Turn on Downgrade"') && js.includes('if(v==="map")return null;')
        && css.includes('.aow-bm-plus:before{content:"+"') && css.includes('.aow-bm-btn{bottom:250px'),
        `Build and Upgrade queue straight away when the builders are busy; in Upgrade mode a click starts a building or queues its next level, in Downgrade mode (after a warning) it lowers or queues a demolition (${JSON.stringify(toasts)})`);
    }
    // The build queue can be put in any order (Fox, Dec 12 2026: "let's allow players to click and drag to rearrange
    // their build ques"): castle.reorderBuildingQueue, a building's own levels keeping their order. An entry whose
    // building is still being worked on waits for it, and the entries behind it go first (it used to be dropped).
    {
      const G = srv.game, Q = G.buildQueue, L = G.logic, city = G.db.castles[castle.id];
      const resWas = { ...city.res }, qWas = city.buildQ, slotsWas = L.hooks.buildSlots; for (const k of ['food', 'wood', 'stone', 'iron']) city.res[k] = 1e7;
      const entries = () => Object.entries(city.buildings).map(([pos, b]) => [Number(pos), b]);
      for (const [, b] of entries()) if (b.status) Object.assign(b, { status: 0, startTime: 0, endTime: 0, cost: null });
      const idle = entries().filter(([, b]) => b.status === 0 && b.level >= 1 && b.level <= 5 && b.typeId !== 31 && b.typeId !== 32);
      const [[aPos, A], [bPos, Bb], [cPos, C]] = idle, was = [A, Bb, C].map(b => ({ ...b })), aLv = A.level;
      city.buildQ = [];
      Object.assign(A, { status: 1, startTime: Date.now(), endTime: Date.now() + 3600000, cost: null });   // A upgrading: the builder busy
      const add = pos => c.call('castle.newBuildingQueue', { castleId: castle.id, type: 0, level: 0, positionId: pos });
      const added = [await add(aPos), await add(bPos), await add(aPos), await add(cPos)].every(r => r.ok === 1);
      const ids = Q.list(city).map(q => q.id), at = () => Q.list(city).map(q => `${q.pos}:${q.level}`);
      const r1 = await c.call('castle.reorderBuildingQueue', { castleId: castle.id, order: [ids[2], ids[3], ids[1], ids[0]] });   // A's 2nd level first
      const after1 = at();
      const bad = await c.call('castle.reorderBuildingQueue', { castleId: castle.id, order: [ids[0], ids[1]] });
      const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'game', 'journal.js'), 'utf8');
      // A second builder comes free while A is still upgrading: A's entries wait, C goes first.
      L.hooks.buildSlots = () => 2; G.completeDue(city, true);
      const afterFree = at(), cStarted = C.status === 1, aWaiting = A.status === 1 && A.level === aLv;
      A.endTime = Date.now() - 1000; G.completeDue(city, true);   // A finishes: its next level starts
      const afterA = at(), aNext = A.status === 1 && A.level === aLv + 1;
      L.hooks.buildSlots = slotsWas; [A, Bb, C].forEach((b, i) => { for (const k of Object.keys(b)) delete b[k]; Object.assign(b, was[i]); });
      city.buildQ = qWas || []; Object.assign(city.res, resWas);
      const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8'), js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      ok(added && r1.ok === 1 && JSON.stringify(after1) === JSON.stringify([`${aPos}:${aLv + 2}`, `${cPos}:${C.level + 1}`, `${bPos}:${Bb.level + 1}`, `${aPos}:${aLv + 3}`])
        && JSON.stringify(r1.buildingQueues.map(q => q.positionId + ':' + q.level)) === JSON.stringify(after1) && bad.ok === -201 && /changed meanwhile/.test(bad.errorMsg)
        && cStarted && aWaiting && JSON.stringify(afterFree) === JSON.stringify([`${aPos}:${aLv + 2}`, `${bPos}:${Bb.level + 1}`, `${aPos}:${aLv + 3}`])
        && aNext && JSON.stringify(afterA) === JSON.stringify([`${bPos}:${Bb.level + 1}`, `${aPos}:${aLv + 3}`]) && page.includes("case 'castle.reorderBuildingQueue'")
        && js.includes('function aowQDrag(') && js.includes('H("castle.reorderBuildingQueue",{castleId:p,order:ids.map(Number)})') && js.includes('"data-aowqid":q.id')
        && js.includes('function F2({b:e,onSpeed:n,aowDr:dr,aowDown:dn}){const s=Number(e.queueType)===0'),
        `the build queue can be dragged into any order, a building's own levels staying in order (${JSON.stringify(after1)}); an entry waits while its building is under way and those behind it go first (${JSON.stringify(afterFree)}, then ${JSON.stringify(afterA)})`);
    }
    // A speed-up goes to the construction it was meant for (Fox, Dec 12 2026: "I had a level 8 and level 9 of the same
    // sawmill in que and I sped up the level 8 and both the 8 and 9th level finished"): the web client's speed-up window
    // keeps the construction it opened for (Instant Complete stops when that one is done) and sends its level, and
    // the server refuses a speed-up whose level has already finished (patch-speedup-one-build.py).
    {
      const G = srv.game, city = G.db.castles[castle.id], now0 = Date.now();
      const [pos, b] = Object.entries(city.buildings).map(([p, x]) => [Number(p), x]).find(([, x]) => x.status === 0 && x.level >= 1 && x.level <= 5 && x.typeId !== 31 && x.typeId !== 32);
      const was = { ...b }, itemsWas = { ...me.items }, lv = b.level;
      Object.assign(b, { status: 1, startTime: now0, endTime: now0 + 3600000, cost: null });
      G.items.add(me, 'consume.2.a', 2);
      const wrong = await c.call('castle.speedUpBuildCommand', { castleId: castle.id, positionId: pos, itemId: 'consume.2.a', level: lv + 2 });
      const endWrong = b.endTime;
      const right = await c.call('castle.speedUpBuildCommand', { castleId: castle.id, positionId: pos, itemId: 'consume.2.a', level: lv + 1 });
      const endRight = b.endTime;
      const plain = await c.call('castle.speedUpBuildCommand', { castleId: castle.id, positionId: pos, itemId: 'consume.2.a' });
      for (const k of Object.keys(b)) delete b[k]; Object.assign(b, was); me.items = itemsWas;
      const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8'), js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      ok(wrong.ok === -45 && /already finished/.test(wrong.errorMsg) && endWrong === now0 + 3600000 && right.ok === 1 && endRight === now0 + 3600000 - 15 * 60000 && plain.ok === 1
        && js.includes('[aowB0]=u.useState(()=>{if(e!=="build")return null;const J=((d&&d.buildCommands)||[]).find(x=>x&&x.positionId===s);return J?J.queueType+":"+J.level:null})')
        && js.includes('const ae=(J.castle&&J.castle.buildCommands||[]).find(T=>aowSame(T));') && js.includes('...(aowB0?{level:Number(aowB0.split(":")[1])}:{})')
        && !js.includes('(J.buildCommands||[]).some(ae=>ae&&ae.positionId===s)'),
        'a building\'s speed-up goes only to the construction it was opened for: the next level queued on the same plot is left alone, and a speed-up naming a finished level is refused');
    }
    // Selling items back to the shop (Fox, Dec 12 2026: "sell their unwanted items for 2% of the gold it would cost to
    // buy it"), into the city the lord has open; only what the shop sells. And a loot popup when chests and packages
    // are opened from My Items ("bring back the popup box that shows the loot a player got whenever they open one or
    // multiple chests and/or item packages"; patch-sell-items.py, patch-loot-popup.py).
    {
      const G = srv.game, shop = require('../src/game/goldshop'), city = G.db.castles[castle.id], itemsWas = { ...me.items }, goldWas = city.res.gold;
      const GL = G.data.items['consume.2.b'], RING = G.data.items['hero.gen.npc2'], each = shop.sellPrice(G.rules, GL);
      G.items.add(me, 'consume.2.b', 10); G.items.add(me, 'hero.gen.npc2', 1);
      const have = me.items['consume.2.b'];
      const qGL = await c.call('shop.sellQuote', { itemId: 'consume.2.b' }), qRing = await c.call('shop.sellQuote', { itemId: 'hero.gen.npc2' });
      G.logic.settle(city, me, G.now()); const gold0 = city.res.gold;
      const sold = await c.call('shop.sellItem', { castleId: castle.id, itemId: 'consume.2.b', num: 3 });
      const gained = city.res.gold - gold0, left = me.items['consume.2.b'];
      const tooMany = await c.call('shop.sellItem', { castleId: castle.id, itemId: 'consume.2.b', num: left + 1 });
      const none = await c.call('shop.sellItem', { castleId: castle.id, itemId: 'consume.2.b', num: 0 });
      const ring = await c.call('shop.sellItem', { castleId: castle.id, itemId: 'hero.gen.npc2', num: 1 });
      const ringLeft = me.items['hero.gen.npc2'];
      me.items = itemsWas; city.res.gold = goldWas;
      const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8'), js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      const lootAdd = new Function(js.match(/function aowLootAdd\(acc,r,used\)\{[^\n]*\}/)[0] + '; return aowLootAdd;')();
      const acc = lootAdd(lootAdd(new Map(), { itemBeans: [{ id: 'hero.loyalty.1', count: 4 }, { id: 'player.box.special.1', count: 2 }] }, 'player.box.special.1'), { itemBeans: [{ id: 'hero.loyalty.1', count: 3 }, { id: 'player.reward.bonus.food', count: 50000 }] }, 'player.box.special.1');
      ok(G.rules.webShop.sellRate === 0.02 && each === Math.floor(shop.goldPrice(G.rules, GL) * 0.02) && each > 0 && shop.sellPrice(G.rules, RING) === 0
        && qGL.each === each && qGL.count === have && qRing.each === 0
        && sold.ok === 1 && sold.gold === 3 * each && gained >= 3 * each - 1 && gained < 3 * each + 500 && left === have - 3 && sold.count === left   // (the city goes on making gold meanwhile)
        && tooMany.ok < 0 && /only/.test(tooMany.errorMsg) && none.ok < 0 && ring.ok === -44 && ringLeft === (itemsWas['hero.gen.npc2'] || 0) + 1
        && js.includes('H("shop.sellItem",{castleId:n,itemId:h,num})') && js.includes('H("shop.sellQuote",{itemId:h})') && js.includes('p=c?Number(c[h])||0:e.count,')
        && JSON.stringify([...acc]) === JSON.stringify([['hero.loyalty.1', 7], ['player.reward.bonus.food', 50000]])
        && js.includes('G(A)?(A.raffle?aowNotice(A.raffle.title,A.raffle.text):aowLootBox("Opened 1 × "+d.n,aowLootAdd(new Map,A,h),aowDefs),s())') && js.includes('Q>0&&aowLootBox("Opened "+kn(Q)+" × "+d.n,aowAcc,aowDefs)')
        && js.includes('t.jsx(GS,{item:m,castleId:a&&a.id,onClose:()=>p(null),defs:o})'),
        `items the shop sells can be sold back for 2% of their price (${each.toLocaleString('en-US')} gold a Primary Guidelines) into the open city, no more than are owned; the rest can't; opening chests pops up what came out, several added up`);
    }
    // The winter holiday event (Fox, Dec 17 2026): Relics of the Krampus, 0.1% an attack until Jan 6 (halved for a
    // Coordinated Attack), buy the shop's Holiday tab until Jan 13, one item at a time (patch-holiday-shop.py).
    {
      const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8'), js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      const G = srv.game, W = G.winterEvent, R = 'player.item.relicofthekrampus', was = G.rules.winterEvent, CHEST = 'player.box.present.money.113';
      const cfg = G.rules.winterEvent, t = s => Date.parse(s);
      const timing = [W.dropsOpen(t('2027-01-05T23:59:00Z')), W.dropsOpen(t('2027-01-06T00:00:00Z')), W.shopOpen(t('2027-01-12T23:59:00Z')), W.shopOpen(t('2027-01-13T00:00:00Z'))];
      const rolls = [W.drop(t('2027-01-01T00:00:00Z'), () => 0.0009), W.drop(t('2027-01-01T00:00:00Z'), () => 0.001), W.drop(t('2027-01-07T00:00:00Z'), () => 0)];
      const halved = [0.2, 0.7].map(x => G.armies.autoShare({ auto: true }, [{ id: R, n: 1 }], () => x).length);
      G.rules.winterEvent = { ...was, from: null, shopUntil: '2999-01-01T00:00:00Z' };
      const cat = await c.call('shop.getCatalog', {}), tab = (cat.tabs || []).find(x => x.id === 'holiday');
      const have0 = me.items[R] || 0, chest0 = me.items[CHEST] || 0;
      const poor = await c.call('shop.buyHoliday', { itemId: CHEST });
      G.items.add(me, R, 7 - have0 > 0 ? 7 - have0 : 0); const have = me.items[R];
      const tooDear = await c.call('shop.buyHoliday', { itemId: 'player.haunted.castle.adv' }), notSold = await c.call('shop.buyHoliday', { itemId: 'consume.2.a' });
      const bought = await c.call('shop.buyHoliday', { itemId: CHEST });
      G.rules.winterEvent = { ...was, from: null, dropsUntil: '2000-01-01T00:00:00Z', shopUntil: '2000-01-01T00:00:00Z' };
      const closedCat = await c.call('shop.getCatalog', {}), closed = await c.call('shop.buyHoliday', { itemId: CHEST });
      G.rules.winterEvent = was;
      const want = cfg.shop.map(([id, n]) => `${id}=${n}`).join(','), got = (tab?.items || []).map(i => `${i.id}=${i.price}`).join(',');
      ok(JSON.stringify(timing) === '[true,false,true,false]' && rolls[0]?.id === R && rolls[1] === null && rolls[2] === null && JSON.stringify(halved) === '[1,0]'
        && cfg.dropChance === 0.001 && tab && tab.name === 'Holiday' && tab.token?.id === R && tab.token.name === 'Relics of the Krampus' && got === want && tab.items.every(i => i.token === true && i.name)
        && poor.ok < 0 && have >= 7 && tooDear.ok === -28 && /20 Relics of the Krampus/.test(tooDear.errorMsg) && notSold.ok === -44
        && bought.ok === 1 && me.items[R] === have - 6 && me.items[CHEST] === chest0 + 1 && bought.relics === have - 6
        && !(closedCat.tabs || []).some(x => x.id === 'holiday') && closed.ok === -1 && /closed/.test(closed.errorMsg)
        && js.includes('H(aowTk?"shop.buyHoliday":"shop.buyHalloween",{itemId:k.id})') && js.includes('src:k.token?ni(x&&x.token?x.token.icon:Hf)')
        && js.includes('a[x&&x.token?x.token.id:Uf]'),
        `the winter event: an attack finds a Relic of the Krampus 0.1% of the time until Jan 6 (half that for a Coordinated Attack), and the shop's Holiday tab sells ${tab?.items.length} holiday items for relics (${got}) until Jan 13, one at a time, only with enough relics`);
      if ((me.items[R] || 0) > have0) G.items.take(me, R, me.items[R] - have0);
      await new Promise(r => setTimeout(r, 300));   // (let the request limit fill again)
    }
    // My Items and the Shop show more items in a bigger window (Fox, Dec 12 2026: "The items list and shop list should
    // show more items when the window is resized to be larger"; patch-resizable-lists.py): their panels stretch with the
    // window, and a Shop page holds as many as fit (9 at the normal size).
    {
      const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
      const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8'), css = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8');
      const fits = (w, h) => Math.max(1, Math.floor((w + 9) / 247)) * Math.max(1, Math.floor((h + 19) / 120));   // (the patch's sum: the normal grid is 736 x 346)
      ok(css.includes('.inv-tabs{width:auto;right:34px}.inv-panel{width:auto;height:auto;right:34px;bottom:65px}.shop-panel{width:auto;height:auto;right:34px;bottom:75px}')
        && js.includes('aowSetShopPer(Math.max(1,Math.floor((w+9)/247))*Math.max(1,Math.floor((hh+19)/120)))') && js.includes('t.jsx("div",{className:"shop-grid",ref:aowShopGrid,children:_.map(')
        && js.includes('const C=Math.max(1,Math.ceil(y.length/aowShopPer)),aowPg=Math.min(h,C)') && fits(736, 346) === 9 && fits(1056, 566) === 16,
        'My Items and the Shop grow with their window: the item panels stretch, and a Shop page holds as many items as fit (9 at the normal size, 16 in a window 320 x 220 bigger)');
    }
    // World and Alliance chat side by side, each with its own box and emoji button, whispers in the Alliance half, the
    // size button for both, one combined chat on narrower screens (Fox, Dec 12 2026; patch-split-chat.py).
    {
      const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
      const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8'), css = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8');
      ok(js.includes('aowSetSplit(el.clientWidth-775>=800)') && js.includes('fe(aowSplit&&!m?oe.filter(l=>l.kind!=="whisper"):oe)') && js.includes('fe(j.alliance)')
        && js.includes('H("common.allianceChat",{msg:v0,languageType:""})') && js.includes('H(d==="alliance"&&!aowSplit?"common.allianceChat":"common.worldChat"')
        && js.includes('onClick:()=>aowEmoA(T)') && js.includes('ref:aowAE,value:aowAx,maxLength:150,placeholder:"Alliance chat"') && js.includes('if(aowSplit){aowSetAx(A);')
        && js.includes('aowPI&&aowPI.alliance?"only your alliance sees this chat.') && (js.match(/className:"ec-chat-box aow-ally-box",style:\{height:b\}/g) || []).length === 1
        && css.includes('.ec-chat.aow-split>.ec-chat-box:not(.aow-ally-box){right:calc(50% + 16.5px)}') && css.includes('.ec-chat .aow-ally-box{left:calc(50% - 8.5px);right:400px}'),
        'World and Alliance chat sit side by side when the chat area is wide enough, each with its own box and emoji button, whispers in the Alliance half and one size button for both; narrower screens keep the combined chat');
    }
    // The tax rate goes up to 100% (Fox, Dec 13 2026: "tax rates should be able to go up to 100%"): the web client's
    // window stepped 1-20% only; the server takes 0-100 (patch-tax-100.py).
    {
      const city = srv.game.db.castles[castle.id], was = city.taxRate;
      const full = await c.call('interior.modifyTaxRate', { castleId: castle.id, tax: 100 }), at100 = city.taxRate;
      const none = await c.call('interior.modifyTaxRate', { castleId: castle.id, tax: 0 }), at0 = city.taxRate;
      const over = await c.call('interior.modifyTaxRate', { castleId: castle.id, tax: 101 });
      city.taxRate = was;
      const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8'), js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      ok(full.ok === 1 && at100 === 100 && none.ok === 1 && at0 === 0 && over.ok < 0
        && js.includes('t.jsx("label",{children:"Tax rate (0–100%)"})') && js.includes('i(m=>Math.min(100,m+1))') && js.includes('i(m=>Math.max(0,m-1))')
        && js.includes('type:"range",className:"aow-tax-range",min:0,max:100') && !js.includes('Tax rate (1–20%)'),
        'the tax rate can be set anywhere from 0 to 100%, in the web client too (typed, stepped or on a slider)');
    }
    // The amulets' gift-link pop-ups can be turned off (Fox, Dec 13 2026: "when rolling amulets add an option to ignore
    // facebook popups"): gift.quiet { kind: 'wheel' } — no story is made for an amulet's top prize, and the ones waiting
    // are turned down; other stories are unaffected (patch-amulet-quiet.py: the amulet window's checkbox, and a "Stop
    // amulet pop-ups" button in an amulet story's pop-up).
    {
      const GL = srv.game.giftLinks, quietWas = me.giftQuiet, mine = () => Object.values(GL.db).filter(s => s.playerId === me.id);
      const before = new Set(mine().map(s => s.id));
      const waiting = GL.wheelWon(me, '1 Catapults Battalion');
      const read0 = await c.call('gift.quiet', { kind: 'wheel' });
      const on = await c.call('gift.quiet', { kind: 'wheel', on: true });
      const madeQuiet = GL.wheelWon(me, '10,000,000 gold'), other = GL.story(me, 'title', 'bonus', `${me.name} is now a Knight!`, 'A new title.');
      const bad = await c.call('gift.quiet', { kind: 'nonsense', on: true });   // (since 1.35.0 every real kind can be turned off)
      const off = await c.call('gift.quiet', { kind: 'wheel', on: false }), madeAgain = GL.wheelWon(me, '1 Catapults Battalion');
      for (const s of mine()) if (!before.has(s.id)) delete GL.db[s.id];
      if (quietWas) me.giftQuiet = quietWas; else delete me.giftQuiet;
      const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8'), js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      ok(waiting && read0.ok === 1 && read0.quiet === false && on.ok === 1 && on.quiet === true && waiting.declined === true && madeQuiet === null && other && !other.declined
        && bad.ok < 0 && off.ok === 1 && off.quiet === false && madeAgain && madeAgain.kind === 'wheel'
        && js.includes('H("gift.quiet",{kind:"wheel",on})') && js.includes('"No gift pop-ups"') && js.includes('children:"Stop these pop-ups"') && js.includes('window.addEventListener("aow-gift-quiet",quiet)'),
        'a lord can turn off the gift-link pop-ups of amulet top prizes (the amulet window\'s checkbox, or Stop these pop-ups): none are made, the waiting ones are turned down, other stories still come');
      // 1.35.0 (a player, Dec 28 2026: "Would be nice to be able to disable certain types of popups. My heroes are leveling
      // up a lot and I get spammed a lot with the level up gift popup"): every kind can be turned off, from its pop-up or
      // Player Info's Gift Pop-ups, and turned back on.
      { const qWas = me.giftQuiet ? { ...me.giftQuiet } : null;
        const list0 = await c.call('gift.quietList', {}), hl = await c.call('gift.quiet', { kind: 'heroLevel', on: true }), list1 = await c.call('gift.quietList', {});
        const hero0 = G.heroes.list(city)[0], made = GL.heroLevel(hero0, 24, 25);
        const back = await c.call('gift.quiet', { kind: 'heroLevel', on: false });
        if (qWas) me.giftQuiet = qWas; else delete me.giftQuiet;
        const kinds = (list0.kinds || []).map(k => k.kind), hlRow = (list1.kinds || []).find(k => k.kind === 'heroLevel');
        const bean = GL.bean({ id: 'x', kind: 'heroLevel', item: 'player.box.fbgift.food.minor', headline: '', text: '', claims: [], at: 0, until: 0 });
        ok(list0.ok === 1 && kinds.length === 15 && ['title', 'rank', 'conquer', 'heroLevel', 'wheel', 'market'].every(k => kinds.includes(k)) && hl.ok === 1 && hl.quiet === true
          && hlRow?.quiet === true && /^A hero reaching level 25, 50, 75/.test(hlRow?.label || '') && made === null && back.ok === 1 && back.quiet === false && /^A hero reaching level/.test(bean.about)
          && js.includes('aowQuietKind=()=>') && js.includes('function aowGiftQuiet(') && js.includes('aowRow("Gift Pop-ups:"') && js.includes('h==="gifts"&&t.jsx(aowGiftQuiet'),
          `every kind of gift pop-up can be turned off (${kinds.length} kinds, hero levels too: none made then) and back on, from its pop-up's Stop these pop-ups or Player Info's Gift Pop-ups`); }
    }
    // Announced to everyone (Fox, Dec 12 2026: "System messages should also display when someone wins a jackpot from the
    // aries amulet. And it should show when a player city gets captured by another player"): the Aries Amulet's grand
    // place (rules.announce.amuletJackpot) and a lord's city taken by another lord (rules.announce.playerCity).
    {
      const G = srv.game, IU = G.itemUse, A = G.armies, city = G.db.castles[castle.id], said = [], pushWas = G.push, itemsWas = { ...me.items }, resWas = { ...city.res };
      G.push = (to, cmd, data) => { if (cmd === 'server.SystemInfoMsg' && to === me.id) said.push(data.msg); return pushWas.call(G, to, cmd, data); };
      const seq = list => { let i = 0; return () => i < list.length ? list[i++] : Math.random(); };
      const spin = rnd => { IU.watchAt.clear(); G.items.add(me, 'player.box.gambling.3', 1); return IU.use(me, city, 'player.box.gambling.3', Date.now(), rnd); };
      const grand = spin(seq([0, 0.9999999]));            // (Troop Banners, then its rarest prize: the grand place)
      const n1 = said.length, common = spin(seq([0, 0]));  // (Troop Banners' commonest prize: not)
      const n2 = said.length, annWas = G.rules.announce.amuletJackpot['player.box.gambling.3'];
      G.rules.announce.amuletJackpot['player.box.gambling.3'] = 100;   // (only prizes 1 in 100 or rarer)
      IU.announceJackpot(me, 'player.box.gambling.3', { id: 'player.relive.1', count: 1 }, null);   // (Support Items' top prize, a 1 in 10)
      const n3 = said.length, rare = spin(seq([0, 0.9999999]));
      const n4 = said.length; G.rules.announce.amuletJackpot['player.box.gambling.3'] = annWas;
      // A lord's city taken by another lord, and a Historic City (as before)
      const taker = G.createPlayer({ name: 'Citytaker' }, { userName: 'Citytaker' }), loser = G.createPlayer({ name: 'Citylost' }, { userName: 'Citylost' }), lc = G.castlesOf(loser)[0];
      const { x, y } = world.xy(lc.fieldId);
      A.announceCapture(taker, { castle: lc, lord: loser });
      const offWas = G.rules.announce.playerCity; G.rules.announce.playerCity = false; A.announceCapture(taker, { castle: lc, lord: loser }); G.rules.announce.playerCity = offWas;
      A.announceCapture(taker, { castle: lc });   // (no lord: a barbarian city, not announced)
      G.push = pushWas; me.items = itemsWas; Object.assign(city.res, resWas);
      const name = n => String(G.items.name(n)).trim();
      ok(grand.wheel && n1 === 1 && said[0] === `Congratulations! ${G.fame.chatName(me)}${G.alliances.of(me) ? ` of ${G.alliances.of(me).name}` : ''} hit the jackpot on an Aries Amulet and won ${name('player.grank.catapult.a')}!`
        && common.wheel && n2 === 1 && n3 === 1 && rare.wheel && n4 === 2
        && said[2] === `Citytaker has captured the city ${lc.name}(${x},${y}) from Citylost!` && said.length === 3 && (G.db.newsboard || []).at(-1).msg === said[2],
        `an Aries Amulet's jackpot (its grand place) and a lord's city taken by another lord are announced to everyone ("${said[0]}" / "${said[2]}"); the jackpot can be limited to the rarer prizes, and either turned off`);
    }
    // Chat: the World channel (a Speaker a message, not for beginners), the Beginners' channel, whispers, the Governor.
    {
      const G = srv.game, F = G.fame, SP = 'consume.1.a', speakersWas = me.items[SP] || 0;
      const t = new FakeClient(PORTS.gamePort); await t.ready();
      t.send('gameClient.version', '091103_11'); t.send('login', { user: 'Talker', pwd: sha1('talk') });
      await t.wait('server.LoginResponse');
      const tp = G.chat.byName('talker');
      tp.items[SP] = 2;
      const newbie = await t.call('common.worldChat', { msg: 'hi', languageType: 0 });
      const starter = await t.call('common.channelChat', { channel: 'beginner', sendMsg: 'hello <b>all</b>', languageType: 0 });
      const got = await c.wait('server.ChannelChatMsg').then(m => m.data, () => null);
      tp.createdAt = 0; tp.items[SP] = 0;
      const noSpeaker = await t.call('common.worldChat', { msg: 'hello', languageType: 0 });
      tp.items[SP] = 1;
      const w = await t.call('common.worldChat', { msg: 'Hello world', languageType: 0 });
      const heard = await c.wait('server.WorldChatMsg').then(m => m.data, () => null);
      const echo = t.inbox.some(m => m.cmd === 'server.WorldChatMsg');
      ok(newbie.ok < 0 && /Beginner/.test(newbie.errorMsg) && starter.ok === 1 && got?.channel === 'beginner' && got.fromUser === 'Talker' && got.msg === 'hello &lt;b&gt;all&lt;/b&gt;'
        && noSpeaker.ok < 0 && /Speakers/.test(noSpeaker.errorMsg) && w.ok === 1 && tp.items[SP] === 0 && heard?.fromUser === 'Talker' && heard.msg === 'Hello world' && heard.channel === 'world' && !echo,
        'World chat takes a Speaker a message and is closed to lords under beginner\'s protection, who have the Beginners\' channel; the other lords hear it');
      // Speaker packages: the World channel opens one when there's no loose Speaker, and they can be opened by hand.
      tp.items['consume.1.b'] = 1; tp.items[SP] = 0;
      const fromPack = await t.call('common.worldChat', { msg: 'from a pack', languageType: 0 });
      const packLeft = { pack: tp.items['consume.1.b'] || 0, loose: tp.items[SP] };
      tp.items['consume.1.c'] = 1; const tc = G.castlesOf(tp)[0];
      const opened = await t.call('shop.useGoods', { castleId: tc.id, itemId: 'consume.1.c', num: 1 });
      ok(fromPack.ok === 1 && packLeft.pack === 0 && packLeft.loose === 9 && opened.ok === 1 && tp.items[SP] === 109 && !(tp.items['consume.1.c'] > 0),
        'a Speaker package (10 or 100) works for World chat when there are no loose Speakers, and opens into Speakers from the inventory');
      tp.items[SP] = 0;
      // The Governor (the poll above made the tester Governor): his title in the chat, no Speaker, and the mute.
      const bornWas = me.createdAt; me.createdAt = 0; me.items[SP] = 0;
      const gw = await c.call('common.worldChat', { msg: 'Hear ye', languageType: 0 });
      const gheard = await t.wait('server.WorldChatMsg').then(m => m.data, () => null);
      const wh = await t.call('common.privateChat', { targetName: gheard?.fromUser, msg: 'psst' });
      const pm = await c.wait('server.PrivateChatMessage').then(m => m.data, () => null);
      const back = await c.call('common.privateChat', { targetName: 'TALKER', msg: 'yes?' });
      const pm2 = await t.wait('server.PrivateChatMessage').then(m => m.data, () => null);
      const self = await c.call('common.privateChat', { targetName: me.name, msg: 'x' });
      const nobody = await c.call('common.privateChat', { targetName: 'Nobody Here', msg: 'x' });
      G.createPlayer({ name: 'Ghost' }, { userName: 'Ghost' });
      const away = await c.call('common.privateChat', { targetName: 'Ghost', msg: 'x' });
      const ally = await c.call('common.allianceChat', { msg: 'x', languageType: 0 });
      ok(F.isGovernor(me) && gw.ok === 1 && /^Govern(or|ess) /.test(gheard?.fromUser || '') && wh.ok === 1 && pm?.fromUser === 'Talker' && pm.msg === 'psst' && back.ok === 1 && pm2?.msg === 'yes?'
        && self.ok < 0 && nobody.ok === -3 && away.ok === 1 && (G.db.chatLog?.['whisper:' + G.mail.playerByName('Ghost')?.id] || []).some(l => l.msg === 'x') && ally.ok < 0 && /not in an alliance/.test(ally.errorMsg),
        'the Governor talks in the World channel without Speakers as "Governor <name>"; whispers reach the lord named (the Governor by his chat name too), not yourself or nobody; one offline keeps it for later (1.40.2)');
      const notGov = await t.call('common.denyPlayerSpeak', { playername: me.name, time: 30 });
      const mute = await c.call('common.denyPlayerSpeak', { playername: 'Talker', time: 30 });
      const told = await t.wait('server.SystemInfoMsg', 3000, d => /muted/.test(d.msg)).then(() => true, () => false);
      tp.items[SP] = 1;
      const hushed = await t.call('common.worldChat', { msg: 'let me speak', languageType: 0 });
      ok(notGov.ok < 0 && mute.ok === 1 && told && hushed.ok < 0 && /muted for 30/.test(hushed.errorMsg) && tp.items[SP] === 1 && tp.mutedUntil - Date.now() > 29 * 60000,
        'the Governor can mute a lord for 30 minutes (who is told); nobody else can');
      t.close(); me.items[SP] = speakersWas; me.createdAt = bornWas;
    }
    // Troops: dismissing (30% of the training cost back; the Security Code can guard it), the Fugitive Camp (empty on
    // Age II), the Drill Grounds' Maneuver, and the hungry icon.
    {
      const G = srv.game, city = G.db.castles[castle.id], archers = city.troops.archer || 0, t = Object.values(G.data.troops).find(x => x.field === 'archer');
      city.troops.archer = archers + 100;
      G.account.setCode(me, '4321', Date.now());
      const locked = await c.call('troop.disbandTroop', { castleId: castle.id, troopType: t.id, num: 40 });
      await c.call('common.authSecurityCode', { code: '4321' }); await c.call('common.setUnlockOption', { option: 4 });
      const wood0 = city.res.wood;
      const too = await c.call('troop.disbandTroop', { castleId: castle.id, troopType: t.id, num: archers + 101 });
      const dis = await c.call('troop.disbandTroop', { castleId: castle.id, troopType: t.id, num: 40 });
      const back = city.res.wood - wood0, want = Math.floor(40 * t.wood * 0.3);
      const tu = await c.wait('server.TroopUpdate', 3000, d => d.troop.archer === archers + 60).then(() => true, () => false);
      ok(locked.ok === -200 && too.ok < 0 && dis.ok === 1 && city.troops.archer === archers + 60 && tu && want > 0 && Math.abs(back - want) < 60,
        `dismissing troops gives back 30% of their training cost (${want} lumber for 40 Archers) and can be guarded by the Security Code`);
      delete me.security; city.troops.archer = archers;
      const flee = await c.call('army.getFleeTroop', { castleId: castle.id });
      const camp = await c.wait('server.FleeTroopUpdate').then(m => m.data, () => null);
      const rec = await c.call('army.recruitFleeTroop', { castleId: castle.id });
      ok(flee.ok === 1 && camp && camp.castleId === castle.id && camp.goldNeed === 0 && Object.values(camp.troop).every(n => n === 0) && rec.ok < 0 && /Age II/.test(rec.errorMsg),
        'the Fugitive Camp opens empty: on Age II hungry troops don\'t desert (Fox)');
      const troopsBefore = JSON.stringify(city.troops);
      const ex = await c.call('army.exerciseArmy', { castleId: castle.id, troopParamAttack: { archer: 5000 }, troopParamDefend: { militia: 50 } });
      const ex2 = await c.call('army.exerciseArmy', { castleId: castle.id, troopParamAttack: { militia: 10 }, troopParamDefend: { archer: 5000, pikemen: 2000 } });
      const empty = await c.call('army.exerciseArmy', { castleId: castle.id, troopParamAttack: {}, troopParamDefend: { militia: 5 } });
      ok(ex.ok === 1 && ex.result === 1 && ex.round >= 1 && ex.defendLostTroop.militia === 50 && ex.attackLostTroop.archer >= 0 && ex2.result === -1 && ex2.attackLostTroop.militia === 10
        && empty.ok < 0 && JSON.stringify(city.troops) === troopsBefore,
        'the Drill Grounds\' Maneuver fights a practice battle between the forces entered and reports the losses, without touching the city');
      // Out of food and eating more than it grows: the hungry icon.
      const foodWas = city.res.food, milWas = city.troops.militia || 0;
      const others = G.castlesOf(me).filter(x => x !== city), othersFood = others.map(x => x.res.food);
      city.res.food = 0; city.troops.militia = milWas + 5000000; G.hungerShown.set(me.id, false);
      G.pushHunger(me, Date.now());
      const hungry = await c.wait('server.PlayerBuffUpdate', 3000, d => d.buffBean.typeId === 'HungerBuff' && d.updateType === 0).then(m => m.data.buffBean, () => null);
      const inBean = G.beans.player(me, G.castlesOf(me), Date.now()).buffs.some(b => b.typeId === 'HungerBuff');
      city.res.food = foodWas; city.troops.militia = milWas; for (const x of others) x.res.food = Math.max(1, x.res.food);   // (the tester's other cities may be hungry too)
      G.pushHunger(me, Date.now());
      others.forEach((x, i) => { x.res.food = othersFood[i]; });
      const fed = await c.wait('server.PlayerBuffUpdate', 3000, d => d.buffBean.typeId === 'HungerBuff' && d.updateType === 1).then(() => true, () => false);
      ok(hungry && /run out of food/.test(hungry.descName) && inBean && fed, 'a city out of food and eating more than it grows shows the hungry icon, which goes when it is fed');
    }
    // Achievements: counted from what the lord does, with points and the 12 bonuses.
    {
      const G = srv.game, E = G.effort, L = G.logic, city = G.db.castles[castle.id];
      const st = E.state(me), saved = JSON.stringify(me.effort);
      const counted = ['scout', 'miles'].every(k => st.stats[k] > 0) && Object.keys(st.stats).some(k => k.startsWith('kill:')) && Object.keys(st.stats).some(k => k.startsWith('train:'))
        && ['food', 'wood', 'gold'].every(k => st.stats[`produce:${k}`] > 0);
      st.done = {}; st.points = 0; st.stats['produce:food'] = 0;
      const cost0 = L.condition(city, me, 1, 2).wood, troop0 = G.troops.condition(city, me, 3, 100).food, rate0 = L.rates(city, me).detail.food.item;
      st.stats['produce:food'] = 15000; st.stats.captive = 1;
      const list = await c.call('quest.getEffortList', { castleId: castle.id });
      const tip = await c.wait('server.QuestCompleteTipResponse', 3000, d => d.questId === 395).then(m => m.data, () => null);
      const buff = await c.wait('server.PlayerBuffUpdate', 3000, d => d.buffBean.typeId === 'IncFoodProduceEffortBuff').then(m => m.data.buffBean, () => null);
      const cat = await c.call('quest.getEffortListByTargeTypeid', { castleId: castle.id, TargeTypeid: 8 });
      const a395 = cat.quests.find(q => q.questId === 395), a396 = cat.quests.find(q => q.questId === 396);
      const rate1 = L.rates(city, me).detail.food.item, troop1 = G.troops.condition(city, me, 3, 100).food;
      ok(counted && list.ok === 1 && list.effortlistbean.length === 12 && list.effortlistbean[0].effortListInfo === 'Scouting' && Number(list.effortpoint) >= 20 && st.done[395] && st.done[386] && st.done[309]
        && tip?.quest.manual === 'Produce 10,000 Food' && tip.quest.award === '10' && buff?.descName === '1'
        && a395?.isFinish && a395.name === '10000/10000' && a395.description === 'Resource Production:IncFoodProduceEffortBuff/1' && a396 && !a396.isFinish && a396.name === '15000/100000'
        && rate1 - rate0 === 5 && troop1 === Math.round(troop0 / 100 * 0.95) * 100,
        'achievements count what the lord does (scouting, marching, kills, training, production); each done one gives its points, and the bonus levels raise production and cut troop costs');
      { // The web client's Achievements tab reads every category at once (Fox, Nov 30 2026: "The achievements tab is also
        // not displaying all of the achievements properly": it showed "No achievements.").
        const got = [], wconn = { id: 'ach-web', web: true, player: me, ip: 'test', closed: false, send: (cmd, data) => got.push({ cmd, data }), close(){} };
        G.handle(wconn, 'quest.getEffortList', { castleId: castle.id, packageId: 1 });
        const w = got.find(x => x.cmd === 'quest.getEffortList')?.data || {}, rp = (w.branches || []).find(b => b.name === 'Resource Production');
        const t395 = rp?.tiers.find(t => t.name === 'Produce 10,000 Food'), t396 = rp?.tiers.find(t => t.name === 'Produce 100,000 Food');
        const total = (w.branches || []).reduce((n, b) => n + b.tiers.length, 0), doneN = (w.branches || []).reduce((n, b) => n + b.tiers.filter(t => t.done).length, 0);
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(w.branches?.length === 12 && w.branches[0].name === 'Scouting' && total === E.list.length && doneN === Object.keys(st.done).length && String(doneN) === w.effortcomplete
          && t395?.done && t395.progress === 10000 && t395.goal === 10000 && t395.points === 10 && t395.buff === 'Food production +5%' && t396 && !t396.done && t396.progress === 15000 && t396.buff === 'Food production +10%'
          && /Food production \+5% \(level 1 of 5\)/.test(rp.buff) && w.buffs.includes('Food production +5%') && w.rewards.length === 5 && w.rewards[0].points === 100 && w.rewards[0].prestige === 500 && w.rewards[0].gold === 5000
          && list.branches === undefined && js.includes('H("quest.getEffortList",{castleId:n})') && js.includes('(x.branches||[]).length===0?t.jsx("div",{className:"q-msg",children:"No achievements."})'),
          `the web client's Achievements tab gets all ${w.branches?.length} categories and ${total} achievements, each with its progress, points and bonus, the bonuses the lord has and the Attain Achievement rewards; the Flash client still gets its own list`); }
      // Domain: owning 2 cities cuts construction by 5%; points open the Achievement quests.
      st.done[367] = Date.now();
      // (the tester owns several cities, so more Domain steps may be done already: the level when the cost is taken)
      const blv = E.level(me, 'DecProduceBuildEffortBuff'), cost1 = L.condition(city, me, 1, 2).wood;
      // (a flag stays once set: the lord may have had 500 points earlier in the run, which made this fail now and then)
      const had500 = !!G.quests.state(me).flags.achievement500;
      st.points = 150; E.check(me, Date.now());
      const fl = G.quests.state(me).flags;
      ok(blv >= 1 && cost1 === Math.round(cost0 * (1 - 0.05 * blv)) && fl.achievement100 && !!fl.achievement500 === (had500 || st.points >= 500) && G.beans.playerInfo(me, G.castlesOf(me)).effortPoint >= 150,
        `the Domain bonus cuts construction costs, and achievement points count toward the Achievement quests and show in the profile (Domain ${blv}: ${cost0} → ${cost1} wood; flags ${!!fl.achievement100}/${!!fl.achievement500}, ${G.beans.playerInfo(me, G.castlesOf(me)).effortPoint} points)`);
      me.effort = JSON.parse(saved);
    }
    // City management: the Warehouse's Store Percents, Abandon City, saved troop settings.
    {
      const G = srv.game, L = G.logic, city = G.db.castles[castle.id], world = require('../src/game/world');
      const total = L.protectedAmount(city, me);
      const list = await c.call('city.getStoreList', { castleId: castle.id });
      const bad = await c.call('city.modifyStorePercent', { castleId: castle.id, foodrate: 60, woodrate: 30, stonerate: 20, ironrate: 0 });
      const set = await c.call('city.modifyStorePercent', { castleId: castle.id, foodrate: 50, woodrate: 30, stonerate: 10, ironrate: 10 });
      const list2 = await c.call('city.getStoreList', { castleId: castle.id });
      ok(list.ok === 1 && list.totalCap === total && list.storeBeans.length === 4 && list.storeBeans.every(b => b.storePercent === 25) && bad.ok < 0 && set.ok === 1
        && list2.storeBeans[0].storePercent === 50 && L.protectedOf(city, me, 'food') === Math.ceil(total * 0.5) && L.protectedOf(city, me, 'iron') === Math.ceil(total * 0.1) && L.protectedOf(city, me, 'gold') === 0,
        'the Warehouse\'s capacity is shared between the resources by the Store Percents (25% each until changed; at most 100% in all)');
      delete city.storePct;
      // Abandon City.
      const home = world.findHome(G.store), flatWas = world.tileAt(G.store, home).level, nc = G.createCastle(me, { fieldId: home, name: 'Outpost', start: { buildings: { '-1': [31, 4] } } });
      nc.troops.archer = 500;
      const wrong = await c.call('city.giveupCastle', { castleId: nc.id, password: sha1('nope') });
      G.account.setCode(me, '2468', Date.now());
      const guarded = await c.call('city.giveupCastle', { castleId: nc.id, password: sha1('secret') });
      delete me.security;
      const done = await c.call('city.giveupCastle', { castleId: nc.id, password: sha1('secret') });
      const gone = await c.wait('server.CastleUpdate', 3000, d => d.updateType === 1 && d.castleBean.id === nc.id).then(() => true, () => false);
      const t = world.tileAt(G.store, home);
      const lone = new FakeClient(PORTS.gamePort); await lone.ready();
      lone.send('gameClient.version', '091103_11'); lone.send('login', { user: 'Loner', pwd: sha1('alone') });
      const lp = (await lone.wait('server.LoginResponse')).data.player;
      const only = await lone.call('city.giveupCastle', { castleId: lp.castles[0].id, password: sha1('alone') });
      lone.close();
      ok(wrong.ok === -50 && guarded.ok === -200 && done.ok === 1 && gone && !G.db.castles[nc.id] && !me.castles.includes(nc.id) && t.type === world.T.NPC && t.level === flatWas && nc.flatLevel === flatWas && only.ok === -19,
        `Abandon City needs the password (and the Security Code when it guards it) and another city; the city is gone and its spot is a barbarian city of the flat's level (${flatWas}; Fox)`);
      // 1.40.1 (Fox, Dec 31 2026: "Players should not be able to abandon cities and make it so they only have Historic
      // Cities ... a player owns let's say Atlantis at 0,0 and it is their only city, so it can never be captured"): a
      // lord keeps one city that isn't a Historic City; he can't abandon it, it can't be taken, his Historic Cities can.
      { const acct = { name: 'HcHolder', createdAt: 0, playerId: null }; G.db.accounts.hcholder = acct;
        const hp = G.createPlayer(acct), own = G.castlesOf(hp)[0], hc = G.createCastle(hp, { name: 'Atlantis' }); hc.powerLevel = 2;
        const out = [], hconn = { id: 'hc-test', player: hp, web: true, ip: 'test', closed: false, send: (cmd, data) => out.push({ cmd, data }), close(){} };
        const giveUp = id => { out.length = 0; G.handle(hconn, 'city.giveupCastle', { castleId: id, packageId: 1 }); return out.find(r => r.cmd === 'city.giveupCastle')?.data || {}; };
        const keep = giveUp(own.id), takeOwn = G.armies.cantTakeCity(me, hp, own), takeHc = G.armies.cantTakeCity(me, hp, hc);
        const second = G.createCastle(hp, { name: 'Second' }), takeOwn2 = G.armies.cantTakeCity(me, hp, own);
        ok(keep.ok < 0 && /isn't a Historic City/.test(keep.errorMsg) && G.db.castles[own.id]?.playerId === hp.id && /isn't a Historic City, which can't be taken/.test(takeOwn || '')
          && !/Historic City/.test(takeHc || '') && !/Historic City|last city/.test(takeOwn2 || ''),
          `a lord can't abandon his last city that isn't a Historic City ("${keep.errorMsg}"), nor can it be taken; his Historic Cities can be, and with another ordinary city so can it`);
        hc.powerLevel = 4; G.removeLord(acct); delete G.db.accounts.hcholder; void second; }
      // Saved troop settings in the march window.
      const cfg = await c.call('common.setTroopConfig', { name: 'Settings 1', config: { archer: 100, militia: 5 } });
      const bean = G.beans.player(me, G.castlesOf(me), Date.now());
      ok(cfg.ok === 1 && cfg.troopConfigBeans.some(b => b.name === 'Settings 1' && b.troop.archer === 100 && b.troop.militia === 5) && bean.troopConfigBeans.some(b => b.name === 'Settings 1'),
        'the march window saves troop settings');
    }
    {
      // Fox (Nov 24 2026): live's upkeep flip is gone ("Let's remove that bug": a tester's 88 million Catapults and 50
      // million Rams ate nothing), troops eat a tenth of live's upkeep (rules.troopUpkeep), a troop count runs from 0 to
      // 1,000,000,000,000 and never below zero, and a resource stops at 100,000,000,000,000.
      const G = srv.game, L = G.logic, city = G.db.castles[castle.id], was = { ...city.troops }, resWas = { ...city.res };
      const CL = require('../src/game/castle'), { addTroops, TROOP_MAX, RES_MAX } = CL;
      const mil = Object.values(G.data.troops).find(t => t.field === 'militia'), arch = Object.values(G.data.troops).find(t => t.field === 'archer');
      const cat = Object.values(G.data.troops).find(t => t.field === 'catapult'), ram = Object.values(G.data.troops).find(t => t.field === 'batteringRam');
      const upk = troops => { city.troops = troops; return L.upkeep(city); };
      const tester = upk({ catapult: 88000000, batteringRam: 50000000 }), huge = upk({ militia: TROOP_MAX, archer: TROOP_MAX });
      const rate = G.rules.troopUpkeep; G.rules.troopUpkeep = 0.1;
      const r = (city.troops = { catapult: 88000000, batteringRam: 50000000 }, L.rates(city, me, Date.now())), full = (city.troops = { catapult: 88000000, batteringRam: 50000000 }, G.rules.troopUpkeep = 1, L.rates(city, me, Date.now()));
      G.rules.troopUpkeep = rate;
      ok(tester === 88000000 * cat.upkeep + 50000000 * ram.upkeep && tester > 2 ** 31 && huge === TROOP_MAX * (mil.upkeep + arch.upkeep)
        && full.foodUpkeep > 0 && Math.abs(r.foodUpkeep * 10 - full.foodUpkeep) < 1e-3 && full.foodUpkeep === tester * L.hooks.upkeepRate(me, Date.now()),
        `troop upkeep never flips: 88 million Catapults and 50 million Rams eat ${tester.toLocaleString('en-US')} food an hour at live's rates, a tenth of it here (${Math.round(full.foodUpkeep).toLocaleString('en-US')} -> ${Math.round(r.foodUpkeep).toLocaleString('en-US')} with this lord's buffs)`);
      // Training past the most a city holds is refused; troops arriving stop there; no count goes below zero.
      city.troops = { militia: TROOP_MAX - 500 };
      const q0 = JSON.stringify(city.trainQ || {}), res0 = { ...city.res };
      const trained = G.troops.produce(city, me, null, Object.keys(G.data.troops).find(k => G.data.troops[k] === mil), 1000, Date.now());
      city.trainQ = JSON.parse(q0); city.res = res0;
      const adds = [addTroops(2147483647, 1), addTroops(TROOP_MAX - 5, 1000), addTroops(5, -10), addTroops(5, 10), addTroops(undefined, 7)];
      city.troops = { militia: -2147483000, archer: 2 * TROOP_MAX, lightCavalry: NaN };
      const after = await c.call('interior.getResourceProduceData', { castleId: castle.id }), t3 = { ...city.troops };
      city.res = { ...city.res, food: RES_MAX * 3, gold: RES_MAX + 5 };
      await c.call('interior.getResourceProduceData', { castleId: castle.id }); const capped = { ...city.res };
      city.res = resWas;
      ok(Array.isArray(trained) && /at most 9,999,999,999/.test(trained[1]) && adds.join() === `2147483648,${TROOP_MAX},0,15,7`
        && after.ok === 1 && t3.militia === 0 && t3.archer === TROOP_MAX && t3.lightCavalry === 0 && capped.food <= RES_MAX && capped.food > RES_MAX * 0.99 && capped.gold <= RES_MAX && capped.gold > RES_MAX * 0.99,
        `a troop count runs from 0 to 9,999,999,999 ("${trained?.[1]}"), and a resource stops at 100,000,000,000,000`);
      city.troops = was;
    }
    {
      // Fox (Oct 29 2026): live, a lost attack doesn't march home: the hero is back in its city at once. (A won one
      // marches home with its loot, as before.)
      const G = srv.game, A = G.armies, HS = require('../src/game/heroes').HERO_STATUS, city = G.db.castles[castle.id];
      let hcT = null; for (let id = 0; id < 640000 && !hcT; id++){ const t = world.tileAt(srv.store, id); if (t.historic?.level === 12) hcT = t; }
      const h = G.heroes.list(city).find(x => x.status === HS.FREE), archWas = city.troops.archer || 0;
      city.troops.archer = archWas + 10;
      const perRally = G.rules.rallyArmiesPerLevel; G.rules.rallyArmiesPerLevel = 50;
      const sent = A.send(city, me, { missionType: 5, heroId: h.id, targetPoint: hcT.id, troops: { archer: 10 }, resource: {}, restTime: 0 }, Date.now());
      G.rules.rallyArmiesPerLevel = perRally;
      let gone = false, free = false;
      if (!Array.isArray(sent)){ sent.army.reachTime = Date.now() - 1; G.moveArmies(Date.now()); gone = !G.db.armies[sent.army.id]; free = h.status === HS.FREE; }
      city.troops.archer = archWas;
      ok(gone && free, 'a lost attack has no march home: the hero is back at once' + (Array.isArray(sent) ? ': ' + sent[1] : ''));
    }
    // Fox's bug reports (Oct 25): a hero reinforcing one of your cities stays there if its Feasting Hall has room;
    // waves that reach a city an earlier wave conquered land without a fight and come home.
    {
      const G = srv.game, A = G.armies, HS = require('../src/game/heroes').HERO_STATUS, city = G.db.castles[castle.id];
      const other = G.createCastle(me, { name: 'Post', start: { buildings: { '-1': [31, 5], 8: [29, 2], 3: [27, 3] } } });
      const h = G.heroes.list(city).find(x => x.status === HS.FREE);
      city.troops.lightCavalry = (city.troops.lightCavalry || 0) + 20;
      const perRally = G.rules.rallyArmiesPerLevel; G.rules.rallyArmiesPerLevel = 50;   // (an earlier test's army may still be on its way home)
      const sent = A.send(city, me, { missionType: 2, heroId: h.id, targetPoint: other.fieldId, troops: { lightCavalry: 10 }, resource: {}, restTime: 0 }, Date.now());
      if (Array.isArray(sent)) console.log('SENDDBG', JSON.stringify({ sent, out: A.fromCastle(city).map(a => ({ m: a.mission, d: a.direction, t: a.target })), hero: h && h.status, food: city.res.food }));
      sent.army.reachTime = Date.now() - 1; G.moveArmies(Date.now());
      const joined = G.heroes.list(other).includes(h) && !G.heroes.list(city).includes(h) && h.status === HS.FREE && !G.db.armies[sent.army.id];
      // No seat: the hero rides home.
      const vac = G.heroes.vacancies; G.heroes.vacancies = () => 0;
      const back = A.send(other, me, { missionType: 2, heroId: h.id, targetPoint: city.fieldId, troops: { lightCavalry: 5 }, resource: {}, restTime: 0 }, Date.now());
      back.army.reachTime = Date.now() - 1; G.moveArmies(Date.now());
      delete G.heroes.vacancies; G.rules.rallyArmiesPerLevel = perRally;
      const a2 = G.db.armies[back.army.id], rode = a2 && a2.direction === 2 && a2.heroId === h.id && !Object.values(a2.troops).some(n => n > 0) && G.heroes.list(other).includes(h);
      if (a2){ delete G.db.armies[a2.id]; h.status = HS.FREE; }
      ok(vac && joined && rode, 'a hero reinforcing one of your cities moves into its Feasting Hall; with no free seat he heads home');
      {
        // Fox (Oct 29 2026): a King or Queen needs no seat, so always moves to the city.
        h.king = 'king'; G.heroes.vacancies = () => 0; G.rules.rallyArmiesPerLevel = 50;
        const kb = A.send(other, me, { missionType: 2, heroId: h.id, targetPoint: city.fieldId, troops: { lightCavalry: 5 }, resource: {}, restTime: 0 }, Date.now());
        if (!Array.isArray(kb)){ kb.army.reachTime = Date.now() - 1; G.moveArmies(Date.now()); }
        delete G.heroes.vacancies; G.rules.rallyArmiesPerLevel = perRally; delete h.king;
        const kMoved = G.heroes.list(city).includes(h) && !G.heroes.list(other).includes(h);
        if (kMoved){ city.heroes = G.heroes.list(city).filter(x => x !== h); G.heroes.list(other).push(h); }
        ok(kMoved, 'a King or Queen reinforcing a city with a full Feasting Hall moves in all the same' + (Array.isArray(kb) ? ': ' + kb[1] : ''));
      }
      // A wave reaching a city that is already yours: no battle, recalled.
      const seq0 = me.reportSeq || 0, before = { ...other.troops };
      city.troops.lightCavalry += 100;
      const wave = { id: G.store.id(), playerId: me.id, castleId: city.id, heroId: 0, mission: 5, from: city.fieldId, target: other.fieldId, troops: { lightCavalry: 100 }, carry: {}, loot: null,
        startTime: Date.now() - 1000, reachTime: Date.now() - 1, oneWay: 1000, direction: 1, restTime: 0 };
      city.troops.lightCavalry -= 100; G.db.armies[wave.id] = wave;
      G.moveArmies(Date.now());
      const rep = G.reports.list(me).filter(r => r.id > seq0).map(r => r.title);
      ok(G.db.armies[wave.id]?.direction === 2 && wave.troops.lightCavalry === 100 && JSON.stringify(other.troops) === JSON.stringify(before) && rep.length === 0,
        'a wave that reaches a city already yours (an earlier wave took it) lands without a fight and heads home, with no report (Fox: "we don\'t need recall reports")' + (rep.length ? ': ' + rep.join(' | ') : ''));
      delete G.db.armies[wave.id]; city.troops.lightCavalry -= 20;
      other.heroes = other.heroes.filter(x => x !== h); G.heroes.list(city).push(h); G.abandonCastle(me, other, Date.now());
    }
    // Stratagems: on your own city, another lord's city (any time, Fox), your army or one coming at you.
    {
      const G = srv.game, S = G.stratagems, city = G.db.castles[castle.id], use = (castleId, armyid, itemId) => c.call('shop.useTrickItem', { castleId, armyid, itemId });
      const give = id => { me.items[id] = (me.items[id] || 0) + 1; };
      const coinsWas = me.coins, troopsWas = { ...city.troops };
      city.troops.archer = 1000;
      give('player.trick.kcj');
      const empty = await use(city.fieldId, 0, 'player.trick.kcj');
      const small = S.shownTroops(city).archer;
      me.coins = 100; me.items['player.trick.cmjb'] = 0;
      const bushes = await use(city.fieldId, 0, 'player.trick.cmjb');
      const big = S.shownTroops(city).archer;
      const wrongPlace = await use(city.fieldId, 0, 'player.trick.yyhz');
      ok(empty.ok === 1 && small >= 100 && small <= 200 && bushes.ok === 1 && me.coins === 95 && big >= 5000 && big <= 10000 && !city.tricks.kcj && wrongPlace.ok < 0 && G.quests.state(me).flags.stratagemOwn,
        `on your own city, Empty City shows scouts 10-20% of the troops (${small} of 1,000) and Regard Bushes and Trees as Soldiers 5-10 times (${big}); one without the item is bought for its price`);
      {
        // The web client's Stratagem window (Fox, Nov 28 2026): stratagem.list names what works on the city, and without
        // cents one not held is bought for its worth in gold.
        const own = await c.call('stratagem.list', { fieldId: city.fieldId });
        const kc = own.list?.find(x => x.itemId === 'player.trick.kcj'), cm = own.list?.find(x => x.itemId === 'player.trick.cmjb');
        // (1.35.3, Fox, Dec 29 2026: "Shop prices are correct. Any other price menu should be corrected": the window
        // showed and charged a 100th of the shop's price, without rules.webShop.priceTimes)
        const nc = G.rules.noCents, goldWas = city.res.gold;
        G.rules.noCents = true; me.items['player.trick.cmjb'] = 0; city.res.gold = 2e7;
        const cat = await c.call('shop.getCatalog', {}), inShop = id => (cat.tabs || []).flatMap(t => t.items || []).find(x => x.id === id)?.price;
        const price = inShop('player.trick.cmjb'), before = await c.call('stratagem.list', { fieldId: city.fieldId });
        const gold0 = G.goldPool(me), viaGold = await use(city.fieldId, 0, 'player.trick.cmjb'), gold1 = G.goldPool(me);
        const listed = await c.call('stratagem.list', { fieldId: city.fieldId });
        const sameAsShop = before.list.every(x => x.price === inShop(x.itemId));
        G.rules.noCents = nc; city.res.gold = goldWas;
        const none = await c.call('stratagem.list', { fieldId: city.fieldId + 1 });
        ok(own.ok === 1 && own.own === true && own.list.length === 5 && kc && !kc.count && cm.activeUntil > Date.now() && viaGold.ok === 1 && price >= 5e6 && Math.abs(gold0 - gold1 - price) < 50
          && sameAsShop && listed.list.find(x => x.itemId === 'player.trick.cmjb').gold === true && none.ok < 0,
          `the Stratagem window lists the five used on your own city, with how long each runs; without cents one not held costs the gold shop's price, as listed (${Math.round(gold0 - gold1)} of ${price})`);
      }
      // Another lord's city.
      const vp = G.createPlayer({ name: 'Mark' }, { userName: 'Mark' }), vc = G.castlesOf(vp)[0];
      const bornWas = me.createdAt; vp.createdAt = 0; me.createdAt = 0;   // (no Beginner's Protection on either side)
      vc.res.food = 10000; vc.complaint = 0;
      const seq0 = vp.reportSeq || 0;
      for (const id of ['yyhz', 'bxez', 'fslc', 'smmf', 'chdj', 'zsmj', 'lywh', 'mrj', 'tblj', 'wwjz']) me.items[`player.trick.${id}`] = 2;
      const rum = await use(vc.fieldId, 0, 'player.trick.yyhz'), rum2 = await use(vc.fieldId, 0, 'player.trick.yyhz');
      const wage = await use(vc.fieldId, 0, 'player.trick.bxez');
      // (1.26.1, Fox, Dec 25 2026: "Using it should instantly put you at war with the person. Wars between players last
      // for 48 hours and should show on the war declaration tab.")
      const atOnce = G.war.status(me, vp), barW = G.war.beans(me).find(b => b.playerName === 'Mark'), declared = G.war.declare(me, vp, Date.now());
      const burn = await use(vc.fieldId, 0, 'player.trick.fslc');
      const amb = await use(vc.fieldId, 0, 'player.trick.smmf'), house = await use(vc.fieldId, 0, 'player.trick.chdj');
      const vrep = G.reports.list(vp).filter(r => r.id > seq0);
      const wageText = vrep.find(r => /Wage War/.test(r.title))?.content || '';
      const warEnd = G.war.between(me, vp) && G.war.between(me, vp).declaredAt + G.war.prepMs() + G.war.warMs();
      ok(rum.ok === 1 && vc.complaint >= 14 && rum2.ok < 0 && wage.ok === 1 && atOnce === 2 && barW?.status === 2 && Math.abs(barW.endTime - Date.now() - 48 * 3600000) < 60000 && Array.isArray(declared) && G.war.atWar(me, vp) && Math.abs(warEnd - Date.now() - 48 * 3600000) < 60000 && !G.war.cantAttack(me, vc) && !S.instant(me, vp)
        && /^Player Tester has applied Wage War without Declaration to you\. You are at war with him now\.Wartime ends at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.You can apply Truce Agreement to counteract this stratagem\.$/.test(wageText)
        && burn.ok === 1 && vc.res.food <= 9000 && vc.res.food >= 5000 && amb.ok === 1 && S.ambushed(vc) && house.ok === 1 && S.warehouseShare(vc) === 0.5 && vrep.filter(r => /^Victim of/.test(r.title)).length >= 5 && vrep.filter(r => /^Victim of/.test(r.title)).every(r => r.type === 2),
        'on another lord\'s city: Inundate with Rumors (+15 grievance, once a day), Wage War without Declaration (at war with him at once, for 48 hours, on the War Declaration tab; live\'s report), Burn the Warehouses, Ambush from All Sides and Loot a Burning House work, and he gets a report in Others for each');
      // 1.28.0 (Fox, Dec 26 2026: "Stratagems are way too cheap compared to their value. Increase the gold price of all of
      // them by 100x" and "i want to remove all stratagems that players currently own"): rules.webShop.priceTimes, and
      // once at startup every stratagem in lords' items goes (G.clearStratagems).
      {
        const GS = require('../src/game/goldshop'), I = G.data.items, tricks = Object.keys(I).filter(k => k.startsWith('player.trick.'));
        const prices = tricks.map(k => GS.goldPrice(G.rules, I[k])), coins = tricks.map(k => GS.coinsOf(G.rules, I[k]));
        const snap = Object.values(G.db.players).map(q => [q, Object.fromEntries(Object.entries(q.items || {}).filter(([k]) => k.startsWith('player.trick.')))]);
        me.items['player.trick.cmjb'] = 3; me.items['player.trick.bxez'] = 1; const helmsWas = me.items['player.box.hero.c'] || 0; me.items['player.box.hero.c'] = helmsWas + 1;
        const flagWas = G.db.stratagemsCleared; delete G.db.stratagemsCleared;
        const removed = G.clearStratagems(), again = G.clearStratagems();
        const none = Object.values(G.db.players).every(q => !Object.keys(q.items || {}).some(k => k.startsWith('player.trick.')));
        const helmKept = me.items['player.box.hero.c'] === helmsWas + 1;
        G.db.stratagemsCleared = flagWas || 1; me.items['player.box.hero.c'] = helmsWas || undefined; if (!helmsWas) delete me.items['player.box.hero.c'];
        for (const [q, had] of snap) Object.assign(q.items, had);
        ok(tricks.length === 22 && tricks.every((k, i) => prices[i] === coins[i] * 10000 * 100) && GS.goldPrice(G.rules, I['player.trick.cmjb']) === 5000000
          && GS.goldPrice(G.rules, I['player.trick.tblj']) === 100000000 && GS.sellPrice(G.rules, I['player.trick.cmjb']) === 100000
          && GS.goldPrice(G.rules, I['player.box.hero.c']) === 500000 && removed >= 4 && again === 0 && none && helmKept,
          `the 22 stratagems cost 100x their old gold price (5,000,000 to 100,000,000; selling back 2%), other items as before; once, every stratagem lords own is removed (${removed}), nothing else`);
      }
      // 1.19.4 (Fox, Dec 20 2026: "city grievance should be capped at 100, just like loyalty"): Inundate with Rumors on a
      // city at 95 grievance takes it to 100, not 110; a city over 100 from before comes down to 100 when it settles; the
      // client is never shown more than 100.
      {
        const gp = G.createPlayer({ name: 'Grieved' }, { userName: 'Grieved' }), gc = G.castlesOf(gp)[0]; gp.createdAt = 0;
        gc.complaint = 95; me.items['player.trick.yyhz'] = 1;
        const r95 = await use(gc.fieldId, 0, 'player.trick.yyhz'), after = gc.complaint;
        gc.complaint = 250; const shown = G.beans.castle(gc, gp).resource?.complaint ?? G.beans.castle(gc, gp).complaint;
        G.logic.settle(gc, gp, Date.now() + 1000); const settled = gc.complaint;
        ok(r95.ok === 1 && after === 100 && settled <= 100 && settled > 99 && (shown == null || shown === 100),
          `grievance tops out at 100: Inundate with Rumors at 95 leaves ${after}; a city at 250 from before settles to ${Math.round(settled)}, and shows ${shown ?? '(not in the castle bean)'}`);
        G.abandonCastle(gp, gc);
      }
      vp.items = vp.items || {}; vp.items['player.trick.adcc'] = 1;
      vc.troops.archer = 50; vc.buildings[8] = { typeId: 29, level: 1, status: 0, startTime: 0, endTime: 0 };
      const blocked = G.armies.send(vc, vp, { missionType: 2, heroId: 0, targetPoint: city.fieldId, troops: { archer: 5 }, resource: {}, restTime: 0 }, Date.now());
      const lift = S.use(vp, vc.fieldId, 0, 'player.trick.adcc', Date.now());
      ok(Array.isArray(blocked) && /Ambush/.test(blocked[1]) && !Array.isArray(lift) && !S.ambushed(vc), 'an ambushed city can\'t send troops until Advance by A Hidden Path lifts it');
      // Spies, Ears and Eyes, heroes, and a forced recall.
      const bait = { id: G.store.id(), name: 'Bait', level: 10, base: { pol: 50, atk: 60, int: 40 }, added: { pol: 0, atk: 0, int: 0 }, status: 0, loyalty: 70, face: 'images/icon/player/faceA1.jpg' };
      vc.heroes = [bait];
      const atk0 = G.heroes.effective(bait, 'atk');
      const out = { id: G.store.id(), playerId: vp.id, castleId: vc.id, heroId: 0, mission: 1, from: vc.fieldId, target: city.fieldId, troops: { archer: 10 }, carry: {}, loot: null,
        startTime: Date.now(), reachTime: Date.now() + 3600000, oneWay: 3600000, direction: 1, restTime: 0 };
      G.db.armies[out.id] = out;
      const myseq = me.reportSeq || 0;
      const spies = await use(vc.fieldId, 0, 'player.trick.zsmj'), eyes = await use(vc.fieldId, 0, 'player.trick.lywh');
      const mine = G.reports.list(me).filter(r => r.id > myseq);
      const trap = await use(vc.fieldId, 0, 'player.trick.mrj'), alien = await use(vc.fieldId, 0, 'player.trick.tblj');
      ok(spies.ok === 1 && mine.some(r => /Spies/.test(r.title) && /10 Archer/.test(r.content)) && eyes.ok === 1 && mine.some(r => r.type === 3 && /scoutReport|troop/i.test(r.content))
        && trap.ok === 1 && G.heroes.effective(bait, 'atk') <= atk0 * 0.7 + 1e-9 && alien.ok === 1 && bait.loyalty <= 60,
        'Sow Spies reports the armies marching to and from the city, Ears and Eyes gives a scout report, Beauty Trap weakens a hero and Alienating and Instigating costs him loyalty');
      // Armies: one coming at you, and your own.
      me.items['player.trick.bmjs'] = 1; me.items['player.trick.gmdg'] = 1; me.items['player.trick.qlbx'] = 1;
      const r0 = out.reachTime, slow = await use(vc.fieldId, out.id, 'player.trick.bmjs'), slower = out.reachTime - r0;
      const bolt = await use(vc.fieldId, out.id, 'player.trick.gmdg'), cantRecall = G.armies.recall(vp, out.id, Date.now());
      const besiege = await use(vc.fieldId, 0, 'player.trick.wwjz');
      const mineArmy = { ...out, id: G.store.id(), playerId: me.id, castleId: city.id, from: city.fieldId, target: vc.fieldId, reachTime: Date.now() + 3600000, direction: 1 };
      G.db.armies[mineArmy.id] = mineArmy;
      const raid = await use(city.fieldId, mineArmy.id, 'player.trick.qlbx');
      ok(slow.ok === 1 && slower > 0.25 * 3600000 && bolt.ok === 1 && Array.isArray(cantRecall) && /Bolt the Door/.test(cantRecall[1]) && besiege.ok === 1 && out.direction === 2
        && raid.ok === 1 && mineArmy.reachTime - Date.now() < 0.72 * 3600000,
        'Entrapping slows an army coming at you, Bolt the Door stops its recall, Besiege Enemy\'s Fort recalls a city\'s armies anyway, and Thunder Raid speeds your own');
      delete G.db.armies[out.id]; delete G.db.armies[mineArmy.id];
      const rec = G.war.between(me, vp); if (rec) delete G.war.list()[rec.id];
      delete city.tricks; city.troops = troopsWas; me.coins = coinsWas; me.createdAt = bornWas;
    }
    // The building window's upgrade check, as the live server answers it (Fox's capture).
    {
      const G = srv.game, L = G.logic;
      const [pos, farm] = Object.entries(city.buildings).find(([, b]) => b.typeId === 7);
      const was = { level: farm.level, status: farm.status, startTime: farm.startTime, endTime: farm.endTime };
      Object.assign(farm, { level: 3, status: 0, startTime: 0, endTime: 0 });
      const mid = await c.call('castle.checkOutUpgrade', { castleId: city.id, positionId: Number(pos) });
      farm.level = 10;
      const top = await c.call('castle.checkOutUpgrade', { castleId: city.id, positionId: Number(pos) });
      const refused = L.upgrade(city, me, Number(pos), Date.now());
      Object.assign(farm, was);
      const d3 = L.levelData(7, 3), d10 = L.levelData(7, 10);
      ok(mid.ok === 1 && mid.conditionBean.food === L.condition(city, me, 7, 4).food && mid.conditionBean.destructTime === L.destructCondition(city, me, 7, 3).destructTime
        && mid.conditionBean.destructTime > 0 && mid.desConditionBean.food === d3.food && mid.desConditionBean.iron === d3.iron && mid.desConditionBean.destructTime === 0,
        'the upgrade check carries the demolish time in conditionBean and the current level\'s cost in desConditionBean, for the client\'s demolish tooltip');
      ok(top.ok === -57 && top.errorMsg === 'The building has already reached maximum level.' && top.conditionBean.food === 0 && top.conditionBean.destructTime === L.destructCondition(city, me, 7, 10).destructTime
        && top.desConditionBean.wood === d10.wood && Array.isArray(refused) && refused[0] === -57,
        'at the top level the upgrade check answers -57 "The building has already reached maximum level." and an upgrade is refused the same way');
      { // Fox (Nov 30 2026): "I want the current output statistics and next level output to be shown on resource fields".
        const st = (r, name) => (r.levelStats?.effects || []).find(e => e.name === name), d4 = L.levelData(7, 4), stock = 1 + L.techEffect(me, 15) / 100;
        const mp = st(mid, 'Base production per hour'), mc = st(mid, 'Production cap'), tp = st(top, 'Base production per hour'), tc = st(top, 'Production cap');
        const others = await c.call('castle.checkOutUpgrade', { castleId: city.id, positionId: Number(Object.entries(city.buildings).find(([, b]) => b.typeId === 31)[0]) });
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(mp?.value === Math.round(d3.produce * L.speed) && mp.next === Math.round(d4.produce * L.speed) && mc?.value === Math.round(d3.limit * stock) && mc.next === Math.round(d4.limit * stock)
          && tp?.value === Math.round(d10.produce * L.speed) && tp.next === null && tc?.value === Math.round(d10.limit * stock) && tc.next === null && !st(others, 'Base production per hour')
          && js.includes('(G(A)||(A==null?void 0:A.ok)===-57)&&j({up:G(A)?A.conditionBean||null:null'),
          `a resource field's window shows its base production and production cap, now and at the next level (Farm 3: ${mp?.value} → ${mp?.next} an hour, cap ${mc?.value} → ${mc?.next}; at the top, its own only)`);
        // Fields need 50 workers a level, every kind alike, at most the kinds' average (Fox, Dec 1 2026: "Make each field
        // need 50 workers per level"): levels 1-5 the average, then 300 ... 900 at 18; the window says it.
        const wk = t => [1, 3, 5, 6, 10, 18].map(lv => L.workersOf(t, lv)).join(), mw = st(mid, 'Workers needed'), tw = st(top, 'Workers needed');
        const same = [4, 5, 6, 7].every(t => wk(t) === '16,98,244,300,500,900');
        const fc = { buildings: { 1001: { typeId: 7, level: 18 }, 1002: { typeId: 6, level: 18 }, 1003: { typeId: 5, level: 10 }, 1004: { typeId: 31, level: 10 } } };
        const labour = L.fieldsOf(fc), need = L.workNeeded(fc);
        const was = G.rules.fieldWorkersPerLevel; G.rules.fieldWorkersPerLevel = 0; const client = wk(6), clientNeed = L.workNeeded(fc); G.rules.fieldWorkersPerLevel = was;
        ok(same && mw?.value === 98 && mw.next === 163 && tw?.value === 500 && tw.next === null && labour.food.labour === 900 && labour.iron.labour === 900 && labour.stone.labour === 500 && need === 2300
          && client === '25,150,375,525,1375,4275' && clientNeed === 1710 + 4275 + 1100,
          `every resource field needs 50 workers a level (300 at level 6, 500 at 10, 900 at 18) but no more than the four kinds' average below that (16, 98, 244 at levels 1, 3, 5), shown on its window (Farm 3: ${mw?.value} → ${mw?.next}); without the rule, the client's (an Ironmine ${client})`); }
      { // Fox (Nov 30 2026): "If a building has an applicable bonus, it should be displayed on its window like the resource fields do".
        const S = G.buildingStats, R = G.rules, at = (typeId, level, top = false) => S.of(city, me, { typeId, level }, top), fx = (s, n) => (s?.effects || []).find(e => e.name === n);
        const is = (e, value, next, unit) => !!e && e.value === value && e.next === next && (e.unit || undefined) === unit;
        const inn = at(21, 3), em = at(28, 2), rally = at(29, 5), th = at(31, 4), th10 = at(31, 10, true), wl = at(32, 3), per = R.market?.ordersPerLevel ?? 1, ra = R.rallyArmiesPerLevel ?? 1;
        const capWas = R.alliances?.memberCap, bkWas = R.trainingSpeedPerBarracksLevel;
        R.alliances.memberCap = 0; const em0 = at(28, 2); R.alliances.memberCap = capWas;
        R.trainingSpeedPerBarracksLevel = 0.1; const bk = at(2, 5); R.trainingSpeedPerBarracksLevel = bkWas;
        const bw = k => fx(at(30, k), 'Incoming enemy marches show');
        ok(is(fx(at(1, 5), 'Population cap'), L.levelData(1, 5).limit, L.levelData(1, 6).limit) && is(fx(at(1, 10, true), 'Population cap'), L.levelData(1, 10).limit, null)
          && is(fx(inn, 'Heroes for hire'), 3, 4) && is(fx(inn, 'Highest hero level'), 3 * R.innMaxLevelPerInnLevel, 4 * R.innMaxLevelPerInnLevel)
          && is(fx(at(23, 2), 'Trade orders at once'), 2 * per, 3 * per) && is(fx(at(24, 3), 'Speed of marches to your other cities'), G.armies.stationAt(3), G.armies.stationAt(4), '×')
          && G.armies.stationAt(3) === 2 && G.armies.stationAt(4) === 3 && is(fx(at(25, 5), 'Highest research level'), 5, 6) && is(fx(at(27, 4), 'Heroes the city can keep'), R.feastingHallSeats[4], R.feastingHallSeats[5])
          && is(fx(em, 'Allied armies it can host'), 2, 3) && (R.alliances.memberCap > 0 ? !fx(em, 'Alliance size, if you lead one') : true) && is(fx(em0, 'Alliance size, if you lead one'), 20, 30)
          && is(fx(rally, 'Armies out at once'), 5 * ra, 6 * ra) && is(fx(rally, 'Troops per army'), G.armies.troopLimitAt(city, me, 5), G.armies.troopLimitAt(city, me, 6))
          && is(fx(th, 'Plots outside the walls'), R.outsideStart + 3 * R.outsideAdd, R.outsideStart + 4 * R.outsideAdd) && is(fx(th, 'Highest resource field level'), 5, 6)
          && is(fx(th10, 'Highest resource field level'), L.maxLevelOf(city, 7), null) && is(fx(th10, 'Plots outside the walls'), R.outsideStart + 9 * R.outsideAdd, null)
          && is(fx(wl, 'Wall space'), L.levelData(32, 3).limit / 100, L.levelData(32, 4).limit / 100) && is(fx(wl, "Defenders' range bonus"), G.combat.wallRange(3), G.combat.wallRange(4), '%')
          && is(fx(bk, 'Training speed'), 40, 50, '%') && (bkWas > 0 || at(2, 5) === null) && [20, 22, 26].every(t => at(t, 3) === null),
          'a building\'s window shows what its level gives and what the next gives: Cottage, Inn, Marketplace, Relief Station, Academy, Feasting Hall, Embassy, Rally Spot, Town Hall and Walls (the Barracks only when its level speeds training; the Stable, Forge and Workshop nothing)');
        ok(is(bw(1), 'a warning only', '+ mission') && is(bw(3), 'mission, arrival time', '+ lord') && is(bw(7), 'mission, arrival time, lord, starting point, troop types, rough troop numbers', '+ exact troop numbers')
          && is(bw(8), 'mission, arrival time, lord, starting point, troop types, exact troop numbers', '+ hero') && is(fx(at(30, 10, true), 'Incoming enemy marches show'), 'mission, arrival time, lord, starting point, troop types, exact troop numbers, hero', null),
          `the Beacon Tower's window says what its level shows of enemy marches and what the next adds (level 3: "${bw(3)?.value}" → "${bw(3)?.next}")`);
        // (the Warehouse: its window's own capacity line, the city's whole protected amount now and with it a level up)
        const free = [...Array(32).keys()].find(i => !city.buildings[i]), wh = { typeId: 3, level: 4, status: 0, startTime: 0, endTime: 0 };
        city.buildings[free] = wh;
        const w4 = await c.call('castle.checkOutUpgrade', { castleId: city.id, positionId: free }), want4 = L.protectedAmount(city, me);
        wh.level = 5; const want5 = L.protectedAmount(city, me); wh.level = 10;
        const w10 = await c.call('castle.checkOutUpgrade', { castleId: city.id, positionId: free }), want10 = L.protectedAmount(city, me);
        delete city.buildings[free];
        const thR = await c.call('castle.checkOutUpgrade', { castleId: city.id, positionId: Number(Object.entries(city.buildings).find(([, b]) => b.typeId === 31)[0]) });
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(w4.ok === 1 && w4.levelStats?.warehouseCapacity === want4 && w4.levelStats.nextWarehouseCapacity === want5 && want5 > want4 && !w4.levelStats.effects
          && w10.ok === -57 && w10.levelStats?.warehouseCapacity === want10 && !('nextWarehouseCapacity' in w10.levelStats)
          && !!fx(thR.levelStats, 'Plots outside the walls')
          && js.includes('f=v=>typeof v=="number"?(Math.abs(v)<1e3&&v%1?String(Math.round(v*10)/10):me(v))+(e.unit||""):String(v)') && js.includes('q&&a!==0&&t.jsxs(t.Fragment'),
          `the Warehouse window gets its capacity now and at the next level (${want4} → ${want5}; at the top, none), the Town Hall's window its lines, and the client draws units, decimals and words`); }
      const r14 = L.levelData(29, 14);
      ok(L.data.buildings[29].levels.length === 18 && r14 && r14.food === 819200 && r14.wood === 4915200 && r14.stone === 16384000 && r14.iron === 1228800 && r14.time === 1228800
        && r14.limit === 14 && r14.workPeople === 140000, 'the Rally Spot goes to level 18, each level past 10 doubling the one before (level 14 as on the live server)');
      // Storage, the Script and the mayor's politics, as Fox's captures show them.
      const st = { buildings: { 1001: { typeId: 7, level: 14, status: 0 }, 1002: { typeId: 7, level: 14, status: 0 } } };
      const cap0 = L.capacity(st, { techs: {} }, 'food'), capS = L.capacity(st, { techs: { 15: 10 } }, 'food'), cap5 = L.capacity(st, { techs: { 15: 5 } }, 'food');
      const f11 = L.condition(city, me, 7, 12), f10 = L.condition(city, me, 7, 10);
      ok(cap0 === 10000 + 2 * 1050000 && capS === 10000 + 4 * 1050000 && cap5 === 10000 + 3 * 1050000 && f10.items.some(i => i.id === 'consume.blueprint.1') && !f11.items.length,
        'a city stores 10,000 plus its fields\' limits, which Stockpile raises 10% a level (twice them at 10, as live), and Michelangelo\'s Script is for level 10 only (live: not for 11-14)');
      {
        // 1.36.0 (Fox, Dec 29 2026, "i like that, implement it"): the resource's research 10% a level, the capital's
        // Mayor 1% every 5 politics and each valley level 1% add to Stockpile's %, on the fields' limits. His example:
        // 10 Farms, 20 Sawmills and 10 Iron Mines at level 10, all research at 10, a 1,000-politics Mayor, 33 level 10
        // Lakes, Deserts and Forests: 45.66M food, 91.31M wood, 27.51M iron (and 10,000 stone, with no Quarries).
        const bs = { 30: { typeId: 25, level: 10, status: 0 } }; let k = 1001;
        for (const [t, n] of [[7, 10], [4, 20], [6, 10]]) for (let i = 0; i < n; i++) bs[k++] = { typeId: t, level: 10, status: 0 };
        const mx = { id: 'aow-store-test', buildings: bs, valleys: [], heroes: [{ id: 990001, name: 'Testmayor', level: 1, base: { pol: 1000, atk: 1, int: 1 }, added: { pol: 0, atk: 0, int: 0 }, status: 1, post: 'mayor', loyalty: 100 }] };
        const lordT = { techs: { 1: 10, 2: 10, 3: 10, 4: 10, 15: 10 } }, saved = {}, fids = [];
        for (const [type, n] of [[6, 33], [2, 33], [1, 33]]) for (let i = 0; i < n; i++){ const f = 700 + fids.length; fids.push(f); saved[f] = G.store.db.tiles[f]; G.store.db.tiles[f] = { type, level: 10, ownerCastle: mx.id }; mx.valleys.push(f); }
        const sb = L.storageBonus(mx, lordT), cp = r => L.capacity(mx, lordT, r), got = { food: cp('food'), wood: cp('wood'), stone: cp('stone'), iron: cp('iron') };
        const noMayor = (() => { const h = mx.heroes; mx.heroes = []; const v = L.capacity(mx, lordT, 'food'); mx.heroes = h; return v; })();
        for (const f of fids){ if (saved[f]) G.store.db.tiles[f] = saved[f]; else delete G.store.db.tiles[f]; }
        const hall = G.heroes.postEffects('mayor', 1000), page = G.valleyBonusTable('storage');
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(sb.food === 730 && sb.iron === 400 && got.food === 45660000 && got.wood === 91310000 && got.stone === 10000 && got.iron === 27510000 && noMayor === 45660000 - 200 * 55000
          && hall.includes('+200% resource storage') && JSON.stringify(page[6]) === '[["Food",1]]' && JSON.stringify(page[5]) === '[["Food",0.5],["Stone",0.5]]'
          && js.includes('E1={1:"Food production & storage"') && js.includes('r.push(["Storage",aowS])'),
          `storage adds the resource's research, the capital's Mayor and the lord's valleys to Stockpile (Fox's city: ${got.food} food, ${got.wood} wood, ${got.stone} stone, ${got.iron} iron), shown in the Feasting Hall, the Academy and the valley pop-up`);
      }
      {
        // 1.37.1 (Fox, Dec 30 2026: "when playing on resolutions higher than 1440p, the map doesn't seem to load all the
        // way"): the world map re-measures itself whenever its own box changes size, so a new Resolution in Settings
        // (which re-lays the stage out without resizing the window) sizes the ground and its tiles for the new size.
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(js.includes('const aowMapRO=typeof ResizeObserver<"u"&&m.current?new ResizeObserver(()=>Y()):null;aowMapRO&&aowMapRO.observe(m.current);')
          && js.includes('return()=>{window.removeEventListener("resize",Y);aowMapRO&&aowMapRO.disconnect()}'),
          'the world map measures itself again when its box changes size (a new Resolution in Settings), not only when the window does');
      }
      {
        // 1.36.1 (Fox, Dec 29 2026: "change when daily reset/hero move time is, to 00:00 server time" and "it should show
        // US Central time"): the daily reset is midnight on the server's clock, America/Chicago, through daylight saving.
        const D = require('../src/game/daily'), R = G.rules, at = (y, m, d, h) => Date.UTC(y, m - 1, d, h), iso = ms => new Date(ms).toISOString().slice(0, 16);
        const winter = D.start(R, D.day(R, at(2027, 1, 15, 12))), summer = D.start(R, D.day(R, at(2027, 7, 15, 12)));
        const dst = D.start(R, D.day(R, at(2027, 3, 14, 12))), after = D.start(R, D.day(R, at(2027, 3, 15, 12)));
        const late = D.key(R, at(2027, 1, 16, 3)), next = D.next(R, at(2027, 1, 16, 3)), welcome = G.welcomeJs();
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(R.serverTimeZone === 'America/Chicago' && iso(winter) === '2027-01-15T06:00' && iso(summer) === '2027-07-15T05:00' && iso(dst) === '2027-03-14T06:00' && iso(after) === '2027-03-15T05:00'
          && late === '2027-01-15' && iso(next) === '2027-01-16T06:00' && D.day(R, winter) === D.day(R, winter + 1) && D.day(R, winter - 1) === D.day(R, winter) - 1
          && G.quests.nextText(false) === 'at 00:00 server time' && G.armies.serverTime(winter) === '00:00:00' && welcome.includes('window.AOW_TZ="America/Chicago"')
          && !js.includes('America/New_York') && js.includes('content:"Server time ("+(window.AOW_TZ||"America/Chicago")+")"'),
          `the daily reset is 00:00 server time, US Central (winter ${iso(winter)} UTC, summer ${iso(summer)}, around the clocks going forward ${iso(dst)} / ${iso(after)}); 9 pm Central is still that day (${late}); the client's clock shows Central`);
      }
      const npcBean = G.mapBean({ player: me }, { id: 5, type: world.T.NPC, level: 5 });
      ok(npcBean.name === "Barbarian's city" && !npcBean.flag, 'an NPC city is "Barbarian\'s city" on the map, with no flag (live)');
      // Building time, as live (Fox's capture: an Academy going 8 to 9 with Construction 10).
      {
        const sp = L.speed; L.speed = 1;
        const acad = { buildings: { 0: { typeId: 25, level: 8, status: 0 } } }, lord = { techs: { 17: 10 } }, mayorWas = L.hooks.mayor;
        const t = pol => { L.hooks.mayor = (c, k) => k === 'points:pol' ? pol : mayorWas(c, k); return [L.buildSeconds(lord, 25, 9, acad), L.destructCondition(acad, lord, 25, 8).destructTime]; };
        const none = t(0), low = t(19), high = t(558.7), kampala = (L.hooks.mayor = (c, k) => k === 'points:pol' ? 753.7 : 0, L.destructCondition(acad, lord, 29, 10).destructTime);
        L.hooks.mayor = mayorWas; L.speed = sp;
        ok(none.join() === '42845,10711' && low.join() === '41720,10430' && high.join() === '19606,4901' && kampala === 4662,
          'building takes 10% off a Construction level and 0.14% off a point of the mayor\'s politics, to the second as live (42,845 s with no mayor, 41,720 at 19 politics, 19,606 at 558)');
      }
      const cf = s => G.items.coinsFor(s * 1000);
      ok(cf(6877) === 20 && cf(15880) === 50 && cf(39662) === 85 && cf(600) === 5 && cf(3000) === 10,
        'Instant Finish costs what the Guidelines would, as live: 20 coins with 1.91 hours left, 50 with 4.41, 85 with 11.02');
    }
    // Resource fields go one level above the Town Hall (Fox: live), and to the city's own cap at Town Hall 10.
    {
      const L = srv.game.logic;
      const town = (th, power = 4) => ({ powerLevel: power, res: { food: 1e9, wood: 1e9, stone: 1e9, iron: 1e9, gold: 1e9 }, pop: 1e6, troops: {}, buildings: { '-1': { typeId: 31, level: th, status: 0 }, 1001: { typeId: 7, level: 6, status: 0 } } });
      const need = (c, typeId, lv) => L.condition(c, me, typeId, lv).buildings.find(b => b.typeId === 31);
      const t5 = town(5), r7 = need(t5, 7, 7), refused = L.check(t5, me, 7, 7, L.condition(t5, me, 7, 7));
      ok(r7 && r7.level === 6 && r7.curLevel === 5 && !r7.successFlag && !need(t5, 7, 6) && !need(town(9), 4, 10) && !need(town(10), 6, 10) && !need(town(10, 2), 5, 14)
        && Array.isArray(refused) && refused[0] === -48 && /Town Hall level 6/.test(refused[1]) && L.check(t5, me, 7, 6, L.condition(t5, me, 7, 6)) === null,
        'a resource field goes at most one level above the Town Hall (a Farm 7 needs Town Hall 6, shown red in the upgrade window); at Town Hall 10 a Historic City\'s fields go on to its cap');
      // Neither the Town Hall nor the Walls can be demolished, directly or through the queue (Fox: live).
      const walled = town(5); walled.buildings['-2'] = { typeId: 32, level: 3, status: 0 };
      const dw = L.destruct(walled, me, -2, Date.now()), dt = L.destruct(walled, me, -1, Date.now());
      walled.buildings[1] = { typeId: 1, level: 1, status: 1, startTime: Date.now(), endTime: Date.now() + 1e7 };   // (builders busy, so the queue takes it)
      const qw = srv.game.buildQueue.add(walled, me, 0, 32, -2, Date.now());
      ok(Array.isArray(dw) && /Walls cannot be demolished/.test(dw[1]) && Array.isArray(dt) && /Town Hall cannot be demolished/.test(dt[1]) && Array.isArray(qw) && /Walls cannot/.test(qw[1])
        && walled.buildings['-2'].level === 3 && walled.buildings['-2'].status === 0,
        'the Town Hall and the Walls can\'t be demolished, now or through the building queue');
    }
    // Honor (Fox's live reports, Oct 2026): (worth of what you killed - worth of what you lost) / 8 for the winner,
    // / 2 for the loser, a unit's worth being what a hero's experience counts it at.
    {
      const C = srv.game.combat, rows = o => Object.entries(o).map(([t, l]) => ({ typeId: Number(t), lose: l }));
      const live = [[{ 5: 125000 }, { 5: 14267, 9: 731, 10: 6885 }, true, 93331], [{ 10: 100000 }, { 8: 195512 }, true, 733379], [{ 10: 100000 }, { 8: 219645 }, true, 553890],
        [{ 7: 100000 }, { 9: 33300 }, true, 100237], [{ 10: 100000 }, { 18: 2, 6: 369, 8: 123571, 11: 6969, 12: 79, 14: 9, 15: 24624 }, true, 987111],
        [{ 5: 26209 }, { 2: 2, 3: 2, 5: 1, 6: 1, 8: 30698, 11: 6032, 12: 50 }, false, -1287492], [{ 5: 39 }, { 16: 40, 14: 15 }, false, -5960],
        [{ 15: 36 }, { 9: 13, 10: 9 }, true, -139], [{ 15: 42 }, { 9: 6, 10: 11 }, true, -107]];
      const off = live.map(([k, l, w, want]) => Math.abs(C.honor(rows(k), rows(l), w) - want));
      ok(off.every(x => x <= 1),
        `honor matches Fox's live battle reports (a defender killing 100,000 Cataphracts for 195,512 Transporters: +733,379; losing 40 Archer Towers and 15 Traps for 39 Pikemen: -5,960), off by ${Math.max(...off)} at most`);
      // Fox's CC2 reports (Nov 25 2026), all lost attacks on one city: the loser's honor goes down by (lost - killed) / 2,
      // never up (Pikemen for more Cavalry: 0, not +688,921; Nap had 8 billion from lost attacks), and the report shows what
      // was taken, honor stopping at 0 (Catapults for fewer Catapults on a lord with none left: 0).
      const cc2 = [[{ 9: 43013 }, { 9: 160000 }, -3334130], [{ 9: 43324 }, { 9: 160000 }, -3325266], [{ 9: 42974 }, { 9: 160000 }, -3335242], [{ 9: 62933 }, { 9: 160000 }, -2766410],
        [{ 9: 43674 }, { 9: 160000 }, -3315292], [{ 9: 74699 }, { 5: 160000 }, 0], [{ 9: 62825 }, { 5: 160000 }, 0], [{ 9: 50286 }, { 5: 160000 }, -6850]];
      const offCc2 = cc2.map(([k, l, want]) => Math.abs(C.honor(rows(k), rows(l), false) - want));
      const A = srv.game.armies, [att, def] = Object.values(srv.game.db.players).filter(q => srv.game.castlesOf(q).length).slice(0, 2), was = [att.honor, def.honor];
      att.honor = 0; def.honor = 500; const none = A.honor(att, def, rows({ 13: 69148 }), rows({ 13: 160000 }), false), after = [att.honor, def.honor];
      att.honor = 1000; const some = A.honor(att, def, rows({ 9: 43013 }), rows({ 9: 160000 }), false);
      [att.honor, def.honor] = was;
      ok(offCc2.every(x => x <= 1) && none.att === 0 && after[0] === 0 && none.def === after[1] - 500 && some.att === -1000,
        `honor matches Fox's CC2 reports of lost attacks (off by ${Math.max(...offCc2)} at most): a loser never gains (Pikemen for more Cavalry: 0), and the report shows what was taken, honor stopping at 0 (a lost attack worth -26,347,080 on a lord with none: 0; with 1,000 left: -1,000)`);
    }
    // The march window's War Ensign (useFlag, +25%) and Stygandr's Banner of the Horde (useItem, x10), as the client sends them.
    {
      const G = srv.game, A = G.armies, E = 'player.troop.1.a', B = 'player.item.stygandrsbannerofthehorde';
      const camp = G.createCastle(me, { name: 'Muster', start: { buildings: { '-1': [31, 10], 8: [29, 10] } } });
      camp.troops = { militia: 5000000 }; camp.res.food = 1e12;
      const titleWas = me.title; me.title = Math.max(me.title || 0, 9);
      const go = (n, flags) => A.send(camp, me, { missionType: 2, heroId: 0, targetPoint: castle.fieldId, troops: { militia: n }, resource: {}, restTime: 0, ...flags, targetPoint: G.db.castles[castle.id].fieldId }, Date.now());
      me.items[E] = 1; me.items[B] = 0;
      const plain = go(120000, {}), withE = go(120000, { useFlag: true }), eLeft = me.items[E];
      const noBanner = go(900000, { useItem: true }); me.items[B] = 2;
      const small = go(50000, { useItem: true, useFlag: true }), bLeft0 = me.items[B];
      const horde = go(1000000, { useItem: true }), bLeft = me.items[B];
      me.items[E] = 1; const both = go(1250000, { useItem: true, useFlag: true }), tooMany = go(1300000, { useItem: true, useFlag: true });
      for (const a of A.fromCastle(camp)) delete G.db.armies[a.id];
      me.title = titleWas; G.abandonCastle(me, camp, Date.now());
      ok(Array.isArray(plain) && /at most 100,000/.test(plain[1]) && !Array.isArray(withE) && eLeft === 0 && withE.usedItems.join() === E
        && Array.isArray(noBanner) && /Banner of the Horde/.test(noBanner[1]) && !Array.isArray(small) && small.usedItems.length === 0 && bLeft0 === 2
        && !Array.isArray(horde) && horde.usedItems.join() === B && bLeft === 1 && !Array.isArray(both) && both.usedItems.length === 2
        && Array.isArray(tooMany) && /1,250,000/.test(tooMany[1]),
        'the War Ensign box lets a level 10 Rally Spot send 125,000 and Stygandr\'s Banner of the Horde 1,000,000 (both: 1,250,000), using up only what the army needs');
    }
    // Prestige (the wiki and Evony Advanced Guide; Fox's NPC 8 run): divided by all the lord's Town Hall levels;
    // a won attack on an NPC earns more the fewer troops it took.
    {
      const G = srv.game, A = G.armies, Q = G.quests, thWas = Q.townHalls;
      const mk = o => Object.entries(o).map(([t, [c, l]]) => ({ typeId: Number(t), count: c, lose: l })), army = lose => mk({ 7: [160000, lose] });
      Q.townHalls = () => 86;   // (Fox's nine cities)
      const p72 = A.battlePrestige(me, army(3660), mk({ 17: [1440, 1440], 16: [2400, 2400], 18: [900, 900], 3: [15000, 15000], 5: [6750, 6750], 6: [4000, 4000], 7: [3000, 3000], 9: [2000, 2000], 14: [7200, 4248], 15: [3600, 0] }));
      const p74 = A.battlePrestige(me, army(1431), mk({ 17: [608, 549], 16: [180, 180], 18: [486, 441], 3: [24, 24], 5: [10, 10], 6: [6, 6], 7: [4, 4], 9: [2, 2], 14: [3440, 1793], 15: [3600, 0] }));
      const p78 = A.battlePrestige(me, army(396), mk({ 17: [206, 189], 16: [117, 117], 18: [209, 189], 3: [707, 707], 5: [318, 318], 6: [188, 188], 7: [141, 141], 9: [94, 94], 14: [1307, 568], 15: [3600, 0] }));
      const def9 = mk({ 3: [60000, 60000], 5: [18000, 18000], 6: [2000, 2000], 7: [6750, 6750], 9: [2500, 2500], 14: [9000, 4500], 16: [3000, 3000], 17: [1800, 1800], 18: [1125, 1125] });
      Q.townHalls = () => 100;
      const big = A.battlePrestige(me, mk({ 3: [100000, 23000] }), def9), lean = A.battlePrestige(me, mk({ 3: [70000, 25000] }), def9);
      const build100 = Q.prestigeFor({ food: 800, wood: 4000, stone: 800, iron: 400 }, 1, me);
      Q.townHalls = () => 7; const build7 = Q.prestigeFor({ food: 800, wood: 4000, stone: 800, iron: 400 }, 1, me), lost = A.lostPrestige(me, { militia: 3000 });
      Q.townHalls = thWas;
      ok(p72 === 106 && p74 >= 2 && p74 <= 3 && p78 === 0 && lean > big && big > 0 && build100 === 0 && build7 === 8 && lost === Math.floor(3000 * 230 * 0.01 / 7),
        `prestige is divided by all the lord's Town Hall levels (a level 4 Cottage: 8 with 7 levels, none with 100); a won NPC attack earns more with fewer troops (NPC 9: ${big} with 100,000 Warriors, ${lean} with 70,000), and Fox's NPC 8 run comes out at 106, ${p74} and 0 (live 106, 3, 0); a lost battle costs the lost troops' prestige`);
      // Fox (Nov 24 2026): a lord's prestige went to 0 taking Washington D.C. A lost wave charged every troop the
      // battle knocked down, also those Penicillin saved and the wounded, who come back to be charged again.
      {
        const W = require('../src/game/world'), db = srv.store.db, city = db.castles[castle.id], fx = city.fieldId % 800, fy = Math.floor(city.fieldId / 800);
        let npcId = null;
        for (let r = 1; r < 80 && npcId == null; r++) for (let dx = -r; dx <= r && npcId == null; dx++){ const id = W.idOf(fx + dx, fy + r), t = W.tileAt(srv.store, id); if (t.type === W.T.NPC && !t.historic && t.level >= 8) npcId = id; }
        const buffsWas = me.buffs, prestigeWas = me.prestige, troopsWas = { ...city.troops }, healWas = me.autoHeal; me.autoHeal = false;
        me.buffs = { ...(me.buffs || {}), TroopReliveBuff: Date.now() + 3600000 };
        const T = G.data.troops[11], earned = Q.prestigeFor(T, 1000, me);
        me.prestige = 5000000;
        const x = { id: srv.store.id(), playerId: me.id, castleId: city.id, heroId: 0, mission: 5, from: city.fieldId, target: npcId, troops: { ballista: 1000 }, carry: {}, loot: null, startTime: Date.now(), reachTime: Date.now(), oneWay: 1000, direction: 1, restTime: 0 };
        db.armies[x.id] = x; const woundedWas = (A.wounded(city, Date.now()).ballista || 0), homeWas = city.troops.ballista || 0;
        A.arrive(x, Date.now());
        const left = (city.troops.ballista || 0) - homeWas + (db.armies[x.id]?.troops?.ballista || 0), hurt = (A.wounded(city, Date.now()).ballista || 0) - woundedWas;
        const paid = 5000000 - me.prestige, gone = 1000 - left - hurt;
        delete db.armies[x.id]; me.buffs = buffsWas; me.prestige = prestigeWas; me.autoHeal = healWas; city.troops = troopsWas;
        const w = A.wounded(city, Date.now()); if (w) w.ballista = woundedWas;
        ok(npcId != null && x.lost && left >= 290 && hurt > 0 && paid === Q.prestigeFor(T, gone, me) && paid < earned * 0.65,
          `a lost wave costs the prestige of the troops gone for good: 1,000 Ballistae beaten with Penicillin (${left} saved, ${hurt} wounded) cost ${paid}, not the ${earned} they earned`);
      }
    }
    // Alliances: founding, applying, invitations, ranks, diplomacy, chat, the members' battles and quitting.
    {
      const G = srv.game, AL = G.alliances, city = G.db.castles[castle.id];
      const freePlot = () => { for (let i = 0; i < 32; i++) if (!city.buildings[i]) return i; return null; };
      const emb = Object.entries(city.buildings).find(([, b]) => b.typeId === 28), embPos = emb ? emb[0] : freePlot(), embWas = city.buildings[embPos];
      city.buildings[embPos] = { typeId: 28, level: 1, status: 0, startTime: 0, endTime: 0 };
      G.logic.settle(city, me, Date.now()); city.res.gold = Math.max(city.res.gold, 50000);
      const low = await c.call('alliance.createAlliance', { castleId: castle.id, allianceName: 'Wolves' });
      city.buildings[embPos].level = 2;
      const long = await c.call('alliance.createAlliance', { castleId: castle.id, allianceName: 'Wolvesxyz' });
      const taxWas = city.taxRate; city.taxRate = 0; G.logic.settle(city, me, Date.now());   // (no gold coming in while we look)
      const gold0 = city.res.gold;
      c.send('alliance.createAlliance', { castleId: castle.id, allianceName: 'Wolves' });
      const info0 = (await c.wait('server.PlayerInfoUpdate', 4000, d => d.playerInfo?.alliance === 'Wolves')).data.playerInfo;
      const made = (await c.wait('alliance.createAlliance')).data;
      const a = AL.of(me); G.logic.settle(city, me, Date.now()); const gold1 = city.res.gold; city.taxRate = taxWas;
      ok(low.ok < 0 && /Level 2 Embassy/.test(low.errorMsg) && long.ok < 0 && /8 characters/.test(long.errorMsg) && made.ok === 1 && a?.name === 'Wolves'
        && info0.levelId === 4 && info0.allianceLevel === 'Host' && gold1 <= gold0 - 10000 + 1,
        'a level 2 Embassy and 10,000 gold found an alliance (names up to 8 letters), and its founder is its Host');
      // Two more lords: one to join, one with an alliance of his own.
      const lord = async name => { const x = new FakeClient(PORTS.gamePort); await x.ready(); x.send('gameClient.version', '091103_11'); x.send('login', { user: name, pwd: sha1('pw' + name) });
        const pl = (await x.wait('server.LoginResponse')).data.player; const q = G.db.players[pl.playerInfo.id], qc = G.castlesOf(q)[0];
        qc.buildings[5] = { typeId: 28, level: 2, status: 0, startTime: 0, endTime: 0 }; qc.res.gold = 50000; q.prestige = 1000; return { x, q, qc }; };
      const ally = await lord('Allyson'), rival = await lord('Rivalor');
      const applied = await ally.x.call('alliance.userWantInAlliance', { allianceName: 'Wolves' });
      const wanted = await ally.x.call('alliance.getAllianceWanted', {});
      const apps = await c.call('alliance.agreeComeinAllianceList', {});
      const accepted = await c.call('alliance.agreeComeinAllianceByLeader', { userName: 'Allyson' });
      const allyInfo = (await ally.x.wait('server.PlayerInfoUpdate', 4000, d => d.playerInfo?.alliance === 'Wolves')).data.playerInfo;
      const members = await c.call('alliance.getAllianceMembers', {}), index = await c.call('alliance.isHasAlliance', {});
      ok(applied.ok === 1 && applied.waitIntoAllianceName === 'Wolves' && wanted.allianceName === 'Wolves' && apps.allianceAddPlayerByUserInfoBeanList.some(b => b.userName === 'Allyson')
        && accepted.ok === 1 && allyInfo.levelId === 8 && allyInfo.allianceLevel === 'Member' && members.members.length === 2 && members.members[0].userName === me.name
        && !members.members.find(m => m.userName === 'Allyson').accountName && index.indexAllianceInfoBean.memberCount === 2 && index.indexAllianceInfoBean.memberLimit === 20 && index.indexAllianceInfoBean.leaderName === me.name,
        'a lord with an Embassy applies, an officer accepts him as a Member, and the member list and alliance info show it (20 members for a level 2 Embassy)');
      {
        // 1.31.1 (Fox, Dec 27 2026: "In the alliance member tab only, member names should be displayed as green if that
        // player is currently online. Also there should be a column to show when players were "last online""): the
        // member list says who's online and when the others last were (set when they go); the Members tab greens them.
        const allyP = Object.values(G.db.players).find(q => q.name === 'Allyson'), allyConn = G.online.get(allyP.id), wasAt = allyP.lastOnlineAt;
        const onNow = members.members.every(m => m.online === true && Math.abs(m.lastOnlineTime - G.now()) < 10000);
        const fake = { id: 'lo-test', player: allyP, ip: 'test', closed: false, send(){}, close(){} };
        G.online.set(allyP.id, fake); G.disconnect(fake); const stamped = Math.abs((allyP.lastOnlineAt || 0) - G.now()) < 5000;
        allyP.lastOnlineAt = G.now() - 3 * 3600e3;
        const away = (await c.call('alliance.getAllianceMembers', {})).members.find(m => m.userName === 'Allyson');
        if (allyConn) G.online.set(allyP.id, allyConn); allyP.lastOnlineAt = wasAt;
        const pubM = path.join(__dirname, '..', 'public'), htmlM = fs.readFileSync(path.join(pubM, 'index.html'), 'utf8');
        const jsM = fs.readFileSync(path.join(pubM, 'assets', htmlM.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8'), cssM = fs.readFileSync(path.join(pubM, 'assets', htmlM.match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8');
        ok(onNow && stamped && away.online === false && Math.abs(away.lastOnlineTime - (G.now() - 3 * 3600e3)) < 5000
          && jsM.includes('t.jsx("td",{className:d.online?"aow-online":void 0') && /\.al-table td\.aow-online\{color:#13842b/.test(cssM),
          `the alliance's member list says who's online (green in the Members tab) and when the others were last online, set when they go (${[onNow, stamped, away?.online, away?.lastOnlineTime && Math.round((G.now() - away.lastOnlineTime) / 3600e3) + 'h']})`);
      }
      const vice = await c.call('alliance.setPowerForUserByAlliance', { userName: 'Allyson', typeId: 5 });
      const up = await ally.x.call('alliance.setPowerForUserByAlliance', { userName: me.name, typeId: 6 });
      const crows = await rival.x.call('alliance.createAlliance', { castleId: rival.qc.id, allianceName: 'Crows' });
      const hostile = await c.call('alliance.setAllianceFriendship', { targetAllianceName: 'Crows', type: 3 });
      const warNews = (G.db.newsboard || []).slice(-1)[0]?.msg;   // (Fox, Nov 25 2026: the whole server sees an alliance declare war)
      const again = await c.call('alliance.setAllianceFriendship', { targetAllianceName: 'Crows', type: 1 });
      const lists = await c.call('alliance.getAllianceFriendshipList', {});
      const W = G.war, beanAlly = G.mapBean({ player: me }, world.tileAt(srv.store, ally.qc.fieldId)), beanRival = G.mapBean({ player: me }, world.tileAt(srv.store, rival.qc.fieldId));
      ok(vice.ok === 1 && AL.rank(ally.q) === 5 && up.ok < 0 && crows.ok === 1 && hostile.ok === 1 && warNews === 'The alliance Wolves has declared war on Crows!' && again.ok < 0 && /again in/.test(again.errorMsg) && lists.enemyList.some(u => u.allianceName === 'Crows')
        && AL.relation(me, ally.q) === 0 && AL.relation(me, rival.q) === 3 && AL.relation(rival.q, me) === 2
        && beanAlly.relation === 0 && beanAlly.allianceName === 'Wolves' && beanRival.relation === 3 && beanRival.allianceName === 'Crows',
        'ranks go to lower members only; another alliance can be set hostile, once a day; the map shows an ally green (0) and a hostile alliance red (3)');
      const protWas = G.rules.beginnerProtection.enabled; G.rules.beginnerProtection.enabled = false;
      const declAlly = W.cantDeclare(me, ally.q), atkAlly = W.cantAttack(me, ally.qc), atkRival = W.cantAttack(me, rival.qc), atkBack = W.cantAttack(rival.q, city);
      const hostileState = W.cityState(rival.q, me), allyState = W.cityState(ally.q, me);
      G.rules.beginnerProtection.enabled = protWas;
      ok(Array.isArray(declAlly) && /your alliance and friendly/.test(declAlly[1]) && Array.isArray(atkAlly) && atkRival === null && Array.isArray(atkBack) && /not at war/.test(atkBack[1])
        && hostileState === 4 && allyState === 1 && beanAlly.canSend === true && beanAlly.canTrans === true && beanRival.canSend === false,
        'war can\'t be declared on an ally, and a hostile alliance\'s cities can be attacked without a war (but not the other way round until they set it too); their cities show Wartime');
      { // Age of War (Fox, Nov 25 2026): war.required off: any lord's city can be attacked without a war (the web client has no
        // Declare War), but not an ally's or a friendly alliance's, and Beginner's Protection holds both ways.
        const req = G.rules.war.required; G.rules.war.required = false;
        const nq = G.createPlayer({ name: 'Neutralo' }), nc = G.castlesOf(nq)[0], meWas = me.createdAt, rivalWas = rival.q.createdAt, allyWas = ally.q.createdAt;
        nq.createdAt = 0; me.createdAt = 0; rival.q.createdAt = 0; ally.q.createdAt = 0;
        const free = W.cantAttack(me, nc), freeBean = G.mapBean({ player: me }, world.tileAt(srv.store, nc.fieldId)).canOccupy, allyStill = W.cantAttack(me, ally.qc), back = W.cantAttack(rival.q, city);
        nq.createdAt = Date.now(); const newbie = W.cantAttack(me, nc), newbieBean = G.mapBean({ player: me }, world.tileAt(srv.store, nc.fieldId)).canOccupy;
        const asNewbie = W.cantAttack(nq, city);   // (a new lord, his Town Hall below 5, attacking)
        me.createdAt = meWas; rival.q.createdAt = rivalWas; ally.q.createdAt = allyWas; G.rules.war.required = req;
        ok(free === null && freeBean === true && Array.isArray(allyStill) && /in your alliance/.test(allyStill[1]) && back === null && Array.isArray(newbie) && /Beginner's Protection and can't be attacked/.test(newbie[1]) && newbieBean === false
          && Array.isArray(asNewbie) && /You are under Beginner's Protection/.test(asNewbie[1]),
          `with war.required off any lord's city can be attacked without a war (Attack shows), not an ally's; Beginner's Protection holds both ways (${newbie[1]})`); }
      { // 1.26.0 (Fox, Dec 25 2026: "Players should not be able to attack each other unless they are at war. War delcarations
        // should take 30 minutes unless the wage war without declaration stratagem is used. ..."): war.required on, the
        // default again. A neutral lord (no alliance) takes a declared war, 30 minutes on; then both can attack for 48
        // hours. Wage War without Declaration starts it at once. A valley he holds goes by his cities' rules.
        const t0 = Date.now(), MIN = 60000;
        const nq = G.createPlayer({ name: 'Warlesso' }), nc = G.castlesOf(nq)[0], wq = G.createPlayer({ name: 'Wagewaro' }), wc = G.castlesOf(wq)[0];
        const was = [me.createdAt, nq.createdAt, wq.createdAt]; me.createdAt = nq.createdAt = wq.createdAt = 0;
        const req = G.rules.war.required === true, before = W.cantAttack(me, nc, t0), bean0 = G.mapBean({ player: me }, world.tileAt(srv.store, nc.fieldId));
        const vt = Object.entries(world.T).find(([k]) => !['CASTLE', 'NPC', 'FLAT'].includes(k))[1], vId = nc.fieldId + 3;
        const valley = G.mapBean({ player: me }, { id: vId, type: vt, level: 1, ownerCastle: nc.id }).canOccupy;
        // (1.38.0, Fox, Dec 31 2026: "Enemy player valleys should be attackable and capturable without declaring war":
        // his valley takes no war, an ally's still can't be attacked, and the march is let through and not called off)
        const allyBorn = ally.q.createdAt; ally.q.createdAt = 0;   // (past Beginner's Protection, so it's the alliance that stops it)
        const allyValley = G.mapBean({ player: me }, { id: vId + 1, type: vt, level: 1, ownerCastle: ally.qc.id }).canOccupy;
        const valleySend = W.cantAttack(me, nc, t0, { noWar: G.rules.war.valleyWar === false }), allySend = W.cantAttack(me, ally.qc, t0, { noWar: true });
        ally.q.createdAt = allyBorn;
        const decl = W.declare(me, nq, t0), prep = W.cantAttack(me, nc, t0 + 29 * MIN), bean1 = G.mapBean({ player: me }, world.tileAt(srv.store, nc.fieldId));
        const atWar = W.cantAttack(me, nc, t0 + 31 * MIN), back = W.cantAttack(nq, city, t0 + 31 * MIN), over = W.cantAttack(me, nc, t0 + 31 * MIN + 48 * 60 * MIN);
        const valleyWar = W.cantAttack(me, nc, t0 + 31 * MIN) === null;
        // Wage War without Declaration (1.26.1): at war at once; a war being prepared begins now.
        me.items['player.trick.bxez'] = 2; if (me.trickCd) delete me.trickCd.bxez;
        const usedW = G.stratagems.use(me, wc.fieldId, 0, 'player.trick.bxez'), nowW = W.cantAttack(me, wc), barW = W.beans(me).find(b => b.playerName === 'Wagewaro');
        const pq = G.createPlayer({ name: 'Preparo' }), pc = G.castlesOf(pq)[0]; pq.createdAt = 0;
        const declP = W.declare(me, pq), prepP = W.cantAttack(me, pc); delete me.trickCd.bxez;
        const usedP = G.stratagems.use(me, pc.fieldId, 0, 'player.trick.bxez'), nowP = W.cantAttack(me, pc), recP = W.between(me, pq);
        [me.createdAt, nq.createdAt, wq.createdAt] = was;
        for (const r of [decl.war, W.between(me, wq), recP]) if (r) delete W.list()[r.id];
        delete me.trickCd.bxez; me.items['player.trick.bxez'] = 0;
        ok(req && Array.isArray(before) && /not at war/.test(before[1]) && bean0.canOccupy === false && bean0.canDeclaredWar === true && bean0.warNeeded === true && bean0.warPrepMinutes === 30
          && valley === true && allyValley === false && valleySend === null && Array.isArray(allySend) && /in your alliance/.test(allySend[1]) && decl.war && Array.isArray(prep) && /War begins in 1m/.test(prep[1]) && bean1.declaredWarStatus === 1 && bean1.warBeginsAt === decl.war.declaredAt + 30 * MIN && bean1.canOccupy === false
          && atWar === null && back === null && Array.isArray(over) && valleyWar
          && !Array.isArray(usedW) && nowW === null && barW?.status === 2 && Math.abs(barW.endTime - barW.startTime - 48 * 60 * MIN) < 1000
          && declP.war && Array.isArray(prepP) && !Array.isArray(usedP) && nowP === null && recP?.id === declP.war.id,
          'war.required (the default): another lord (no alliance between them) is attacked only at war: declared, it begins 30 minutes later and both can attack for 48 hours; Wage War without Declaration puts them at war at once (a war being prepared too); his valleys can be attacked without a war, an ally\'s can\'t');
      }
      { // Scouting (Fox, Dec 25 2026: "You should always be able to scout someone regardless of war status. Unless they
        // are in your alliance, or an alliance that has been marked as at friendly."): no war needed; not your alliance,
        // not a friendly one.
        const sq = G.createPlayer({ name: 'Scoutme' }), sqc = G.castlesOf(sq)[0]; sq.createdAt = 0;
        const born = me.createdAt; me.createdAt = 0; city.troops.scouter = (city.troops.scouter || 0) + 30;
        const send = async to => { const before = new Set(Object.keys(db.armies)); const r = await c.call('army.newArmy', { castleId: city.id, newArmyBean: { missionType: 3, heroId: 0, targetPoint: to, troops: { scouter: 10 }, resource: {}, restTime: 0 } });
          for (const id of Object.keys(db.armies)) if (!before.has(id)){ delete db.armies[id]; city.troops.scouter += 10; } return r; };
        const bornAR = [ally.q.createdAt, rival.q.createdAt]; ally.q.createdAt = rival.q.createdAt = 0;
        const neutral = await send(sqc.fieldId), mate = await send(ally.qc.fieldId), hostileS = await send(rival.qc.fieldId);
        const wolves = AL.of(me), crowsId = AL.of(rival.q).id, wasRel = wolves.relations[crowsId]; wolves.relations[crowsId] = { ...wasRel, type: 1 };
        const friendly = await send(rival.qc.fieldId), beanF = G.mapBean({ player: me }, world.tileAt(srv.store, rival.qc.fieldId));
        wolves.relations[crowsId] = wasRel;
        const beanN = G.mapBean({ player: me }, world.tileAt(srv.store, sqc.fieldId)), beanM = G.mapBean({ player: me }, world.tileAt(srv.store, ally.qc.fieldId));
        me.createdAt = born; city.troops.scouter -= 30; [ally.q.createdAt, rival.q.createdAt] = bornAR;
        ok(neutral.ok === 1 && !W.atWar(me, sq) && mate.ok < 0 && /in your alliance/.test(mate.errorMsg) && hostileS.ok === 1 && friendly.ok < 0 && /friendly/.test(friendly.errorMsg)
          && beanN.canScout === true && beanM.canScout === false && beanF.canScout === false,
          `any lord can be scouted without a war, but not one of your alliance or a friendly one (${mate.errorMsg} / ${friendly.errorMsg})`);
      }
      { // ...and the web client's city window declares war where Attack would go, and says when the war begins and ends.
        const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8'), js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(js.includes('H("common.declaredWarAgainstPlayer",{playerId:N.ownerPlayerId})') && js.includes('aowCanW=E&&O&&!se&&!!N.canDeclaredWar&&!N.canOccupy')
          && js.includes('children:"Declare War"}),xe&&t.jsx("div",{className:"fi-btn danger",onClick:()=>Ee(uf),children:"Attack"})') && js.includes('`War with ${N.userName} begins in ${aowLeft(N.warBeginsAt)}.`'),
          'the web client: Declare War in another lord\'s city window, with the war\'s start and end there');
        const css = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8');
        ok(js.includes('"strat":') && js.includes('A=await H("shop.useTrickItem",{castleId:se*US+F,armyid:0,itemId:h})') && js.includes('m==="warmove"||m==="strat")&&t.jsxs("div",{className:"usewin-inrow"')
          && js.includes('P2=["Construction","Troops","War Declaration"]') && js.includes('className:"btb-row btb-glow-hard aow-warrow "+(s?"aow-wartime":"aow-wardecl")')
          && /\.aow-wardecl \.aow-warfill\{background:linear-gradient\(180deg,#d2a6f5/.test(css) && /\.aow-wartime \.aow-warfill\{background:linear-gradient\(180deg,#ff9a8c/.test(css),
          'the web client: stratagems on another lord\'s city used from My Items by X and Y; the War Declaration tab\'s bars purple while declared and red in wartime');
      }
      // Alliance chat, mail and the members' battles.
      c.send('common.allianceChat', { msg: 'Hello, pack', languageType: 0 });
      const heard = (await ally.x.wait('server.AllianceChatMsg', 4000)).data;
      const lone = await rival.x.call('common.allianceChat', { msg: 'hi', languageType: 0 });
      // (the War Reports are the alliance's own record, kept as battles happen: recordBattle)
      const meXml = `<reportData><battleReport isAttack="true"><attackTroop king="${me.name}"/><defendTroop king="Rivalor"/></battleReport></reportData>`;
      G.alliances.recordBattle({ at: G.now(), attacker: me, defender: rival.q, startPos: 'Home(1,1)', targetPos: 'Nest(2,2)', time: 'now', attXml: meXml, defXml: meXml });
      // A member's battle at an NPC Historic City (no lord on its side) is listed too; one at a barbarian city isn't.
      { const [hid, hc] = [...world.historicEntries()][0], { x: hx, y: hy } = world.xy(hid), npcRep = (pos, t, historic) => G.alliances.recordBattle({ at: G.now(), attacker: ally.q, defender: null, historic, startPos: 'Den(3,3)', targetPos: pos, time: 'now',
          attXml: `<reportData><battleReport isAttack="true" isAttackSuccess="${t}"><attackTroop king="Allyson"/><defendTroop king=""/></battleReport></reportData>` });
        let bx = 0, by = 0; for (; bx < 800 && world.historicAt(world.idOf(bx, by)); bx++);
        npcRep(`Barbarian's city(${bx},${by})`, false, false); npcRep(`${hc.name}(${hx},${hy})`, true, true);
        const npcSit = await c.call('alliance.getMilitarySituationList', { pageNo: 1, pageSize: 10 }), rows = npcSit.situations;
        const hcRow = rows.find(b => b.eventName === `Allyson Attack ${hc.name}(${hx},${hy})`);
        ok(hcRow && hcRow.otherAllianceName === '[HISTORIC CITY]' && /isAttackSuccess="true"/.test(hcRow.xml_data)
          && !rows.some(b => /Barbarian/.test(b.eventName)) && new Set(rows.map(b => b.id)).size === rows.length,
          `the Military Situation (War Reports) lists a member's attack on an NPC Historic City (${hc.name}), its opponent "[HISTORIC CITY]", not one on a barbarian city`);
        // The web client gets each report as its Reports window does, every value a child element too.
        const wr = []; G.handle({ id: 'al-web', web: true, player: me, ip: 'test', closed: false, send: (cmd, data) => wr.push({ cmd, data }), close(){} }, 'alliance.getMilitarySituationList', { pageNo: 1, pageSize: 10 });
        const webRow = wr.find(r => r.cmd === 'alliance.getMilitarySituationList')?.data?.situations?.find(b => b.eventName === hcRow?.eventName);
        ok(webRow && /<isAttackSuccess>true<\/isAttackSuccess>/.test(webRow.xml_data) && /<attackTroop king="Allyson"><king>Allyson<\/king>/.test(webRow.xml_data),
          'the web client gets the Military Situation\'s reports in its own form (values as child elements), so a won battle shows as won');
        G.alliances.warLog(G.alliances.of(me)).shift(); }
      const sit = await c.call('alliance.getMilitarySituationList', { pageNo: 1, pageSize: 10 });
      const mailed = await c.call('alliance.messagesForAllianceMember', { title: 'Orders', message: 'Hold the line', type: 11 });
      const s0 = sit.situations[0];
      ok(heard.msg === 'Hello, pack' && heard.fromUser === G.fame.chatName(me) && lone.ok === 1 && s0 && s0.eventName === `${me.name} Attack Nest(2,2)` && s0.otherAllianceName === 'Crows' && s0.attack === true
        && mailed.ok === 1 && G.mail.list(ally.q).some(m => /Orders/.test(m.title)),
        'alliance chat reaches the members online, the Military Situation lists the members\' battles with lords, and the Host can mail every member');
      {
        // Fox (Nov 28 2026): the War Reports are kept 30 days or 300 pages, whichever ends first, whatever happens to the
        // members' own reports; a battle with a lord in no alliance is in them, either way round.
        const al = G.alliances.of(me), log = G.alliances.warLog(al), was = log.slice(), loner = G.createPlayer({ name: 'Lonewolf' });
        const xml = who => `<reportData><battleReport isAttack="true"><attackTroop king="${who}"/><defendTroop king="x"/></battleReport></reportData>`;
        G.alliances.recordBattle({ at: G.now(), attacker: me, defender: loner, startPos: 'Home(1,1)', targetPos: 'Lair(5,5)', time: 'now', attXml: xml(me.name), defXml: xml(me.name) });
        G.alliances.recordBattle({ at: G.now(), attacker: loner, defender: ally.q, startPos: 'Lair(5,5)', targetPos: 'Den(3,3)', time: 'now', attXml: xml('Lonewolf'), defXml: xml('Lonewolf') });
        const reportsWere = G.reports.list(me).length; G.reports.list(me).length = 0;
        const rows = (await c.call('alliance.getMilitarySituationList', { pageNo: 1, pageSize: 10 })).situations;
        const theirs = G.alliances.of(loner);
        const hit = rows.find(b => b.eventName === `${me.name} Attack Lair(5,5)`), hitBack = rows.find(b => b.eventName === 'Lonewolf Attack Den(3,3)');
        // 31 days old: gone; the 3,001st newest: gone.
        log.push({ at: G.now() - 31 * 86400000, attack: true, eventName: 'old', startPos: '', targetPos: '', other: '', time: '', xml: '' });
        G.alliances.pruneWar(al); const oldGone = !log.some(x => x.eventName === 'old');
        const filler = Array.from({ length: 3005 }, (_, i) => ({ at: G.now() - i, attack: true, eventName: 'f' + i, startPos: '', targetPos: '', other: '', time: '', xml: '' }));
        log.splice(0, log.length, ...filler); G.alliances.pruneWar(al); const capped = log.length === 3000 && log[2999].eventName === 'f2999';
        const pages = (await c.call('alliance.getMilitarySituationList', { pageNo: 1, pageSize: 10 })).totalPage;
        log.splice(0, log.length, ...was);
        ok(hit && hit.attack === true && hit.otherAllianceName === '' && hitBack && hitBack.attack === false && hitBack.otherAllianceName === '' && !theirs
          && oldGone && capped && pages === 300,
          `the War Reports keep a battle with a lord in no alliance, either way round, after the member's own report is gone, for 30 days or 300 pages (${pages}), whichever ends first`);
        G.reports.list(me).length = 0; void reportsWere;
      }
      {
        // m3.80: the Alliance quests' flags, and alliance chat from a lord on a member's blocklist.
        const blk = await ally.x.call('friend.addBlock', { player: me.name });
        const said = await c.call('common.allianceChat', { msg: 'Can you hear me', languageType: 0 });
        await sleep(150);
        const muffled = !ally.x.inbox.some(m => m.cmd === 'server.AllianceChatMsg' && m.data.msg === 'Can you hear me');
        await ally.x.call('friend.deleteBlock', { player: me.name });
        ok(G.quests.state(me).flags.joinAlliance && G.quests.state(ally.q).flags.joinAlliance && G.quests.state(me).flags.allianceChat && G.quests.state(rival.q).flags.joinAlliance
          && blk.ok === 1 && said.ok === 1 && muffled,
          'founding or joining an alliance counts for Join Alliance and talking in alliance chat for Chatting; a member who blocked you doesn\'t hear you there');
      }
      // Quitting, inviting and expelling.
      const hostQuit = await c.call('alliance.sayByetoAlliance', {});
      ally.q.prestige = 1000; const quit = await ally.x.call('alliance.sayByetoAlliance', {});
      const invited = await c.call('alliance.addUsertoAlliance', { userName: 'Allyson' });
      const sentList = await c.call('alliance.addUsertoAllianceList', {}), offers = await ally.x.call('alliance.leaderWantUserInAllianceList', {});
      const joined = await ally.x.call('alliance.agreeComeinAllianceByUser', { castleId: ally.qc.id, allianceName: 'Wolves' }), inAgain = AL.same(me, ally.q);
      const kicked = await c.call('alliance.kickOutMemberfromAlliance', { userName: 'Allyson' });
      const events = await c.call('alliance.getAllianceEventList', { pageNo: 1 }), ranking = await c.call('rank.getAllianceRank', { pageSize: 10, pageNo: 1, sortType: 2, key: null });
      ok(hostQuit.ok < 0 && /Host/.test(hostQuit.errorMsg) && quit.ok === 1 && ally.q.prestige === 900 && !AL.of(ally.q) && invited.ok === 1 && sentList.allianceAddPlayerInfoBeanList.some(b => b.userName === 'Allyson')
        && offers.allianceAddPlayerByLeaderInfoBeanList.some(b => b.allianceName === 'Wolves') && joined.ok === 1 && inAgain && kicked.ok === 1 && !AL.of(ally.q)
        && events.events.some(e => e.eventName === `${me.name} has invited Allyson to an alliance.`) && ranking.beans.length === 2 && ranking.beans.every(b => ['Wolves', 'Crows'].includes(b.name)),
        'the Host can\'t quit while others remain; quitting costs 10% of prestige; an invitation can be accepted; officers expel; events and the Alliance ranking show it all');
      c.inbox = c.inbox.filter(m => m.cmd !== 'shop.useGoods');   // (an earlier test's reply nobody waited for)
      const lim0 = AL.memberLimit(a); me.items['consume.hegemony.1'] = 1; me.items['alliance.ritual_of_pact.advanced'] = 1;
      const pact = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'consume.hegemony.1', num: 1 }), lim1 = AL.memberLimit(a);
      const pact2 = await c.call('shop.useGoods', { castleId: castle.id, itemId: 'alliance.ritual_of_pact.advanced', num: 1 });
      ok(lim0 === 20 && pact.ok === 1 && lim1 === 100 && pact2.ok === 1 && AL.memberLimit(a) === 1000 && AL.memberLimit(a, Date.now() + 16 * 86400000) === 100,
        'a Ritual of Pact makes the alliance 100 strong, an Advanced one 1,000 for 15 days');
      ally.x.close(); rival.x.close();
      // (leave the tester out of any alliance for the tests after this)
      AL.leave(a, me); AL.disband(a); const cr = AL.byName('Crows'); if (cr){ for (const q of AL.members(cr)) AL.leave(cr, q); AL.disband(cr); }
      if (embWas) city.buildings[embPos] = embWas; else delete city.buildings[embPos];
    }
    // Allied troops in an ally's city: the Embassy hosts them, they defend the city with its own troops, and they go
    // home when the city's lord sends them back, their stay ends, or the two lords' alliance parts.
    {
      const G = srv.game, A = G.armies, AL = G.alliances, city = G.db.castles[castle.id];
      const freePlot = () => { for (let i = 0; i < 32; i++) if (!city.buildings[i]) return i; return null; };
      const emb = Object.entries(city.buildings).find(([, b]) => b.typeId === 28), embPos = emb ? emb[0] : freePlot(), embWas = city.buildings[embPos];
      city.buildings[embPos] = { typeId: 28, level: 2, status: 0, startTime: 0, endTime: 0 };
      G.logic.settle(city, me, Date.now()); city.res.gold = Math.max(city.res.gold, 50000);
      const lord = async name => { const x = new FakeClient(PORTS.gamePort); await x.ready(); x.send('gameClient.version', '091103_11'); x.send('login', { user: name, pwd: sha1('pw' + name) });
        const pl = (await x.wait('server.LoginResponse')).data.player; const q = G.db.players[pl.playerInfo.id], qc = G.castlesOf(q)[0];
        qc.buildings[8] = { typeId: 29, level: 5, status: 0, startTime: 0, endTime: 0 }; qc.troops.archer = (qc.troops.archer || 0) + 1000; qc.res.food = 1e7; return { x, q, qc }; };
      const { x, q, qc } = await lord('Garrison');
      const march = (n, rest = 0) => A.send(qc, q, { missionType: 2, heroId: 0, targetPoint: city.fieldId, troops: { archer: n }, resource: {}, restTime: rest }, Date.now());
      const land = a => { a.reachTime = Date.now() - 1; G.moveArmies(Date.now()); };
      const newReports = (pl, since, re) => G.reports.list(pl).some(r => r.id > since && re.test(r.title + ' ' + (r.content || '')));
      const stranger = march(100);
      const al = AL.create(me, city, 'Keep').alliance; AL.enter(al, q);
      await c.call('army.setAllowAllianceArmy', { castleId: castle.id, isAllow: false });
      const shut = march(100);
      const opened = await c.call('army.setAllowAllianceArmy', { castleId: castle.id, isAllow: true });
      city.buildings[embPos].level = 1;
      const sentR = await x.call('army.newArmy', { castleId: qc.id, newArmyBean: { missionType: 2, heroId: 0, targetPoint: city.fieldId, troops: { archer: 300 }, resource: {}, restTime: 0 } });
      const ga = A.of(q).find(a => a.mission === 2 && a.direction === 1);
      const coming = ga ? (await c.wait('server.FriendArmysUpdate', 4000, d => d.armys.some(b => b.armyId === ga.id))).data.armys.find(b => b.armyId === ga.id) : null;
      const full = march(100);
      const up0 = G.logic.rates(city, me, Date.now()).foodUpkeep;
      land(ga);
      const up1 = G.logic.rates(city, me, Date.now()).foodUpkeep, rate = G.logic.hooks.upkeepRate(me, Date.now());
      const stay = await c.call('army.getStayAllianceArmys', { castleId: castle.id }), pb = G.beans.player(me, G.castlesOf(me), Date.now());
      ok(Array.isArray(stranger) && /same alliance/.test(stranger[1]) && Array.isArray(shut) && /doesn't allow/.test(shut[1]) && opened.ok === 1
        && sentR.ok === 1 && coming && coming.king === 'Garrison' && coming.alliance === 'Keep' && Array.isArray(full) && /level 1 Embassy can host 1/.test(full[1])
        && ga.direction === 3 && ga.stationedAt === city.id && stay.allianceArmys.some(b => b.armyId === ga.id) && pb.friendArmys.some(b => b.armyId === ga.id)
        && Math.abs((up1 - up0) - A.upkeepOf({ archer: 300 }) * rate) < 1e-6,
        'an ally\'s troops can be stationed in a city whose lord allows it, one army per Embassy level; the host sees them coming and in the Embassy, and feeds them while no stay time is set');
      // They defend the city with its own troops, and both lose the same share.
      const unit = (() => { const g1 = { troops: { archer: 300 } }, cityLeft = A.shareLosses({ archer: 100 }, [g1], { archer: 200 }); return cityLeft.archer === 50 && g1.troops.archer === 150; })();
      const { x: rx, q: rp, qc: rc } = await lord('Raider');
      city.troops.archer = (city.troops.archer || 0) + 2000;
      const total = city.troops.archer + ga.troops.archer, g0 = ga.troops.archer, seqQ = q.reportSeq || 0;
      const fight0 = G.combat.fight, cant0 = G.war.cantAttack; let seen = null, res = null;
      // (the battle itself is left as it is, but 40% of the archers are made to fall so the sharing shows)
      G.combat.fight = (att, def) => { seen = { ...def.troops }; res = fight0.call(G.combat, att, def); res.defLeft = { ...res.defLeft, archer: Math.floor((res.defLeft.archer || 0) * 0.6) }; return res; };
      G.war.cantAttack = () => null;
      const raid = { id: G.store.id(), playerId: rp.id, castleId: rc.id, heroId: 0, mission: 5, from: rc.fieldId, target: city.fieldId, troops: { lightCavalry: 400 }, carry: {}, loot: null,
        startTime: Date.now() - 1000, reachTime: Date.now() - 1, oneWay: 1000, direction: 1, restTime: 0 };
      G.db.armies[raid.id] = raid;
      try { G.moveArmies(Date.now()); } finally { G.combat.fight = fight0; G.war.cantAttack = cant0; }
      delete G.db.armies[raid.id];
      const shareOk = res && ga.troops.archer === Math.round(g0 * (res.defLeft.archer || 0) / total);
      ok(unit && seen && seen.archer === total && shareOk && newReports(q, seqQ, /where your troops are stationed/) && (res.attackerWon || ga.direction === 3),
        `allied troops fight alongside the city's own and lose the same share (${g0} archers came out of it with ${ga.troops.archer}, the city ${total - g0} with ${city.troops.archer}; attacker ${res?.attackerWon ? "won" : "lost"}); their lord gets the battle report`);
      // The strongest hero leads the defence (Fox: live): an ally's only when his total stats beat every hero at home.
      {
        const H = G.heroes, HS = require('../src/game/heroes').HERO_STATUS, tot = h => H.effective(h, 'pol') + H.effective(h, 'atk') + H.effective(h, 'int');
        const homeBest = H.list(city).filter(h => [HS.CHIEF, HS.FREE, HS.GUARD].includes(h.status)).reduce((b, h) => !b || tot(h) > tot(b) ? h : b, null);
        const mk = n => ({ id: G.store.id(), name: 'Ally' + n, level: 50, face: 1, status: HS.SENT, base: { pol: n, atk: n, int: n }, added: { pol: 0, atk: 0, int: 0 }, equip: {} });
        const strong = mk(100000), weak = mk(1); G.heroes.list(qc).push(strong, weak);
        const leadStrong = A.defender(city, [{ castleId: qc.id, heroId: strong.id }]), leadWeak = A.defender(city, [{ castleId: qc.id, heroId: weak.id }]);
        qc.heroes = G.heroes.list(qc).filter(h => h !== strong && h !== weak);
        ok(leadStrong === strong && leadWeak === homeBest, 'the defence is led by the hero with the highest total stats: an ally\'s stationed hero only when he beats every hero at home');
      }
      // 1.19.0 (Fox, Dec 19 2026: "Let's have the other cities use the old mayor slot as the defender slot. So players
      // will have to select a defender for each city"): another city is led by its Defender or by no hero; the capital
      // as before (above). The post is the old mayor's: one hero, at home, who can't march out while he holds it.
      {
        const H = G.heroes, HS = require('../src/game/heroes').HERO_STATUS;
        const dl = G.createPlayer({ name: 'Wardlord' }, { userName: 'Wardlord' }), capW = G.castlesOf(dl)[0], twoW = G.createCastle(dl, { name: 'Wardpost' });
        const mk = (c, n) => { const h = { id: G.store.id(), name: 'Ward' + n, level: 10, face: 1, status: HS.FREE, base: { pol: n, atk: n, int: n }, added: { pol: 0, atk: 0, int: 0 }, equip: {}, loyalty: 100, points: 0, exp: 0 }; H.list(c).push(h); return h; };
        const capHero = mk(capW, 50), weak = mk(twoW, 10), strong = mk(twoW, 90), ally = { id: G.store.id(), name: 'WardAlly', level: 50, face: 1, status: HS.SENT, base: { pol: 999, atk: 999, int: 999 }, added: { pol: 0, atk: 0, int: 0 }, equip: {} };
        H.list(capW).push(ally);
        const guests = [{ castleId: capW.id, heroId: ally.id }];
        const none = A.defender(twoW, guests), capLed = A.defender(capW, []);
        const atCap = H.appoint(capW, capHero.id, 'defender');
        const made = H.appoint(twoW, weak.id, 'defender'), led = A.defender(twoW, guests), scout = A.cityPlace(twoW, dl).hero?.name;
        const bean = G.officialsBean(dl, twoW), capBean = G.officialsBean(dl, capW);
        const moved = H.promote(twoW, strong.id), ledNow = A.defender(twoW), weakFree = weak.status === HS.FREE && !weak.post;
        const postName = H.postName(strong), stays = strong.status === HS.CHIEF;   // (armies.send refuses a hero holding a post: "is your Defender")
        const off = H.discharge(twoW), after = A.defender(twoW);
        H.appoint(twoW, strong.id, 'defender');
        // The city becomes the capital (the top of the city list): its Defender steps down; the old capital has none.
        dl.cityOrder = `${twoW.id},${capW.id}`; const down = G.syncOfficials(dl, false); const capNow = A.defender(twoW, []);
        dl.cityOrder = `${capW.id},${twoW.id}`; G.syncOfficials(dl, false);
        // Lords with other cities are told once.
        delete dl.defenderNotice; const seq0 = (dl.reports || []).length; G.migrate();
        const told = (dl.reports || []).slice(seq0).filter(r => /Choose a Defender for each city/.test(r.title)).length, once = (G.migrate(), (dl.reports || []).slice(seq0).filter(r => /Choose a Defender/.test(r.title)).length);
        ok(none === null && capLed === capHero && Array.isArray(atCap) && /is your capital/.test(atCap[1]) && made.changed?.includes(weak) && led === weak && scout === weak.name
          && bean.defender?.name === weak.name && bean.defender.attack === Math.floor(H.effective(weak, 'atk')) && !('defender' in capBean)
          && moved.changed?.includes(strong) && ledNow === strong && weakFree && postName === 'Defender' && stays && off.changed?.includes(strong) && after === null
          && down.some(([c, h]) => c === twoW && h === strong) && strong.status === HS.FREE && capNow === strong
          && told === 1 && once === 1,
          `a city other than the capital is defended by its Defender (${weak.name}, then ${strong.name} through the old mayor's promote), or by no hero, not even a stronger ally's; the capital keeps its strongest hero (${capLed?.name}); a scout sees the Defender; the post steps down when its city becomes the capital; lords are told once`);
        G.abandonCastle(dl, twoW);
      }
      // The host sends them home from the Embassy.
      const seqQ2 = q.reportSeq || 0, wasHere = ga.direction === 3;
      const sentBack = wasHere ? await c.call('army.callBackArmy', { castleId: castle.id, armyId: ga.id }) : { ok: 1 };
      ok(sentBack.ok === 1 && ga.direction === 2 && !ga.stationedAt && !A.guests(city).length && (!wasHere || newReports(q, seqQ2, /sent your troops home/)),
        'the city\'s lord can send allied troops home (the Embassy\'s Send Back), and their lord is told');
      if (G.db.armies[ga.id]) land(ga);
      // Camp time (Fox: live): the army waits at home before marching, eating the city's food (the march window adds
      // it to the food the march needs); called off in camp it is back at once with the food it didn't eat. Troops
      // that can no longer stay, or whose lords part, go home.
      city.buildings[embPos].level = 2;
      const food0 = qc.res.food, arch0 = qc.troops.archer, sentAt = Date.now(), camped = march(200, 3600), food1 = qc.res.food, campFood = Math.ceil(A.upkeepOf({ archer: 200 }));
      const paid = food0 - food1 === A.foodFor({ archer: 200 }, camped.army.oneWay) + campFood && camped.army.restTime === 3600
        && camped.army.reachTime - sentAt >= 3600000 + camped.army.oneWay - 1 && camped.army.reachTime - sentAt < 3600000 + camped.army.oneWay + 2000;
      G.moveArmies(Date.now());
      const stillHome = camped.army.direction === 1 && !A.guests(city).includes(camped.army);
      const off = A.recall(q, camped.army.id, Date.now()), refund = qc.res.food - food1; G.moveArmies(Date.now() + 1);
      const backAtOnce = !Array.isArray(off) && !G.db.armies[camped.army.id] && qc.troops.archer === arch0 && Math.abs(refund - campFood) <= 1;
      const seqQ3 = q.reportSeq || 0;
      const late = march(50); city.allowAlliance = false; land(late.army); city.allowAlliance = true;
      const refusedLate = late.army.direction === 2 && newReports(q, seqQ3, /couldn't stay/);
      const open = march(100); land(open.army);
      const openStays = open.army.direction === 3 && !open.army.stayUntil, gu = G.logic.upkeep(city, A.guestTroops(city)) - G.logic.upkeep(city), seqQ4 = q.reportSeq || 0;
      const tp = (me.items['consume.move.1'] = (me.items['consume.move.1'] || 0) + 1, await c.call('city.moveCastle', { castleId: castle.id, zoneId: -1 }));
      me.items['consume.move.1'] = Math.max(0, me.items['consume.move.1'] - 1);
      AL.leave(al, q);
      const parted = open.army.direction === 2 && newReports(q, seqQ4, /can no longer stay/);
      ok(paid && stillHome && backAtOnce && refusedLate && openStays && gu === A.upkeepOf({ archer: 100 }) && parted && tp.ok < 0 && /Allied troops/.test(tp.errorMsg),
        'camp time keeps an army at home that long before it marches, on the city\'s food (the march takes it along), and called off in camp it is back at once with the food left; allied troops stay until called back, the host feeding them; troops arriving when they\'re no longer allowed, or whose lord leaves the alliance, head home; a city hosting them can\'t teleport'
          + (paid && stillHome && backAtOnce && refusedLate && openStays && parted && tp.ok < 0 && /Allied troops/.test(tp.errorMsg) && gu === A.upkeepOf({ archer: 100 }) ? '' : ' ' + JSON.stringify({ paid, stillHome, backAtOnce, refusedLate, openStays, gu, parted, tp: tp.errorMsg, f: [food0 - food1, A.foodFor({ archer: 200 }, camped.army.oneWay), campFood], guWant: A.upkeepOf({ archer: 100 }), guests: A.guests(city).map(g => ({ t: g.troops, d: g.direction, from: g.castleId })) })));
      for (const a of A.of(q)) delete G.db.armies[a.id];
      x.close(); rx.close();
      AL.leave(al, me); AL.disband(al);
      city.troops.archer = Math.max(0, city.troops.archer - 2000);
      if (embWas) city.buildings[embPos] = embWas; else delete city.buildings[embPos];
    }
    // The Coordinates List (map signs): "Add to CL" on another lord's city.
    {
      // (after the busy tests above, a second for the request limit to fill again: 50 a second, 200 at most)
      await new Promise(r => setTimeout(r, 1000));
      const G = srv.game, other = Object.values(G.db.castles).find(x => x.playerId && x.playerId !== me.id);
      const mine = await c.call('castle.saveCastleSignList', { id: castle.id, x: 0, y: 0 });
      const s1 = await c.call('castle.saveCastleSignList', { id: other.id, x: 0, y: 0 });
      // (FieldInfoWin sends the city's tile id: the same city again, so still one entry)
      const s2 = await c.call('castle.saveCastleSignList', { id: other.fieldId, x: 0, y: 0 });
      const pb = G.beans.player(me, G.castlesOf(me), G.now());
      const maxWas = G.rules.coordinates; G.rules.coordinates = { max: 1 };
      const third = Object.values(G.db.castles).find(x => x.playerId && x.playerId !== me.id && x.id !== other.id);
      const full = third ? await c.call('castle.saveCastleSignList', { id: third.id, x: 0, y: 0 }) : { ok: -1, errorMsg: 'Coordinates List is full' };
      G.rules.coordinates = maxWas;
      const del = await c.call('castle.deleteCastleSign', { id: s1.castleSignInfoArr[0].id });
      const { x, y } = require('../src/game/world').xy(other.fieldId);
      ok(mine.ok < 0 && s1.ok === 1 && s1.castleSignInfoArr.length === 1 && s1.castleSignInfoArr[0].name === other.name && s1.castleSignInfoArr[0].x === x && s1.castleSignInfoArr[0].y === y
        && s2.castleSignInfoArr.length === 1 && pb.castleSignBean.length === 1 && full.ok < 0 && /full/.test(full.errorMsg) && del.ok === 1 && del.castleSignInfoArr.length === 0,
        'another lord\'s city can be added to the Coordinates List (once, until the list is full) and removed again');
    }
    c.close();

    // Log back in: state persisted in memory and the second login sees the finished buildings.
    const c2 = new FakeClient(PORTS.gamePort); await c2.ready();
    c2.send('gameClient.version', '091103_11'); c2.send('login', { user: 'tester', pwd: sha1('secret') });
    const again = (await c2.wait('server.LoginResponse')).data;
    ok(again.ok === 1 && again.player.castles[0].buildings.some(b => b.positionId === 3 && b.level === 1), 'second login sees the finished Cottage');
    c2.send('login', { user: 'tester', pwd: sha1('wrong') });
    c2.close();
    const c3 = new FakeClient(PORTS.gamePort); await c3.ready();
    c3.send('login', { user: 'tester', pwd: sha1('wrong') });
    ok((await c3.wait('server.LoginResponse')).data.ok === -2, 'wrong password is refused');
    c3.close();

    {
      // m3.75: Ruffle. /ruffle.html runs the client without Flash; its game socket comes over a WebSocket on /ws.
      const page = (await get('/ruffle.html')).body.toString();
      if (fs.existsSync(path.join(__dirname, '..', 'public', 'ruffle.html'))) ok(page.includes('socketProxy') && page.includes('EvonyClient1921.swf') && page.includes('function getGuid'), '/ruffle.html runs the client in Ruffle with the page functions the client calls');
      const ws = net.connect(PORTS.httpPort, '127.0.0.1'); await new Promise(r => ws.once('connect', r));
      let raw = Buffer.alloc(0), head = null; const msgs = [];
      let stream = Buffer.alloc(0);
      ws.on('data', d => {
        raw = Buffer.concat([raw, d]);
        if (!head){ const i = raw.indexOf('\r\n\r\n'); if (i < 0) return; head = raw.subarray(0, i).toString(); raw = raw.subarray(i + 4); }
        while (raw.length >= 2){
          let len = raw[1] & 0x7f, q = 2;
          if (len === 126){ if (raw.length < 4) return; len = raw.readUInt16BE(2); q = 4; } else if (len === 127){ if (raw.length < 10) return; len = Number(raw.readBigUInt64BE(2)); q = 10; }
          if (raw.length < q + len) return;
          if ((raw[0] & 0x0f) === 2) stream = Buffer.concat([stream, raw.subarray(q, q + len)]);
          raw = raw.subarray(q + len);
        }
        while (stream.length >= 4){
          const h = stream.readUInt32BE(0), n = h & 0x7fffffff; if (stream.length < 4 + n) break;
          let pl = stream.subarray(4, 4 + n); stream = stream.subarray(4 + n);
          if (h & 0x80000000) pl = zlib.inflateSync(pl);
          msgs.push(amf3.decode(pl));
        }
      });
      const key = crypto.randomBytes(16).toString('base64');
      ws.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${PORTS.httpPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      const masked = data => { const m = crypto.randomBytes(4), d = Buffer.from(data); for (let i = 0; i < d.length; i++) d[i] ^= m[i & 3];
        const h = d.length < 126 ? Buffer.from([0x82, 0x80 | d.length]) : Buffer.from([0x82, 0x80 | 126, d.length >> 8, d.length & 255]); return Buffer.concat([h, m, d]); };
      const packet = (cmd, data) => { const b = amf3.encode({ cmd, data }), h = Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]); };
      const both = Buffer.concat([packet('gameClient.version', '091103_11'), packet('login', { user: 'Ruffler', pwd: sha1('ruffle') })]);
      ws.write(masked(both.subarray(0, 7))); ws.write(masked(both.subarray(7))); // split across frames, as a stream may be
      const t0 = Date.now(); while (!msgs.some(m => m.cmd === 'server.LoginResponse') && Date.now() - t0 < 5000) await new Promise(r => setTimeout(r, 50));
      const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      const lr = msgs.find(m => m.cmd === 'server.LoginResponse');
      ok(/^HTTP\/1\.1 101/.test(head || '') && (head || '').includes(accept) && lr?.data.ok === 1 && lr.data.player.playerInfo.userName === 'Ruffler',
        'the /ws WebSocket bridge carries the game socket: a lord logs in through it as Ruffle would' + (lr?.data.ok === 1 ? '' : ` [${(head || 'no reply').split('\r\n')[0]}; ${msgs.map(m => m.cmd + ':' + JSON.stringify(m.data).slice(0, 120)).join(', ')}]`));
      ws.destroy();
    }
    {
      // The new JavaScript client: JSON {cmd, data} text frames on /json, handled by the same game code.
      const js = new WebSocket(`ws://127.0.0.1:${PORTS.httpPort}/json`), got = [];
      js.onmessage = e => got.push(JSON.parse(e.data));
      await new Promise((res, rej) => { js.onopen = res; js.onerror = rej; });
      const big = 'x'.repeat(70000);   // (a long message arrives in one frame with a 64-bit length)
      js.send(JSON.stringify({ cmd: 'gameClient.version', data: '091103_11' }));
      js.send(JSON.stringify({ cmd: 'login', data: { user: 'Jsonny', pwd: sha1('json') } }));
      const until = async (pred, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms){ const m = got.find(pred); if (m) return m; await sleep(25); } return null; };
      const lr = await until(m => m.cmd === 'server.LoginResponse');
      const cid = lr?.data.player.castles[0].id;
      js.send(JSON.stringify({ cmd: 'castle.getAvailableBuildingListInside', data: { castleId: cid, positionId: 20, pad: big } }));
      const list = await until(m => m.cmd === 'castle.getAvailableBuildingListInside');
      const dbJ = srv.game.chat.byName('Jsonny');
      js.close(); await sleep(150);
      ok(lr?.data.ok === 1 && lr.data.player.playerInfo.userName === 'Jsonny' && list?.data.ok === 1 && Array.isArray(list.data.builingList) && dbJ && !srv.game.online.has(dbJ.id),
        'the new client\'s /json socket: a lord logs in and gets replies as JSON, and closing it logs him out' + (list ? '' : ` [${got.map(m => m.cmd).join(', ')}]`));
      // permessage-deflate (1.10.2; Fox, Dec 5 2026: "I and a couple other players just started noticing some lag
      // today"): agreed with a client that offers it, as Node's WebSocket did above; a compressed message from the client
      // is read, a big reply comes compressed (RSV1) and inflates to the JSON, a small one as it is; a client that didn't
      // agree to it and sends one anyway is closed.
      {
        const unmasked = buf => { const out = []; let p = 0; while (buf.length - p >= 2){ const b0 = buf[p], b1 = buf[p + 1]; let len = b1 & 0x7f, q = p + 2;
          if (len === 126){ if (buf.length - q < 2) break; len = buf.readUInt16BE(q); q += 2; } else if (len === 127){ if (buf.length - q < 8) break; len = Number(buf.readBigUInt64BE(q)); q += 8; }
          if (buf.length - q < len) break; out.push({ rsv1: !!(b0 & 0x40), opcode: b0 & 15, data: Buffer.from(buf.subarray(q, q + len)) }); p = q + len; } return [out, buf.subarray(p)]; };
        const masked = (payload, rsv1) => { const key = crypto.randomBytes(4), n = payload.length, b0 = 0x80 | (rsv1 ? 0x40 : 0) | 1;
          const head = n < 126 ? Buffer.from([b0, 0x80 | n]) : Buffer.from([b0, 0x80 | 126, n >> 8, n & 255]), d = Buffer.from(payload); for (let i = 0; i < d.length; i++) d[i] ^= key[i & 3]; return Buffer.concat([head, key, d]); };
        const packed = msg => { const z = zlib.deflateRawSync(Buffer.from(JSON.stringify(msg)), { finishFlush: zlib.constants.Z_SYNC_FLUSH }); return z.subarray(0, z.length - 4); };
        const raw = offer => new Promise(res => {
          const sk = net.connect(PORTS.httpPort, '127.0.0.1', () => sk.write(`GET /json HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n${offer ? 'Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n' : ''}\r\n`));
          const st = { sk, head: null, frames: [], closed: false }; let buf = Buffer.alloc(0);
          sk.on('data', d => { buf = Buffer.concat([buf, d]); if (!st.head){ const i = buf.indexOf('\r\n\r\n'); if (i < 0) return; st.head = buf.subarray(0, i).toString(); buf = buf.subarray(i + 4); res(st); } const [f, rest] = unmasked(buf); st.frames.push(...f); buf = rest; });
          sk.on('close', () => { st.closed = true; }); sk.on('error', () => {});
        });
        const z = await raw(true);
        z.sk.write(masked(packed({ cmd: 'gameClient.version', data: '091103_11' }), true));
        z.sk.write(masked(packed({ cmd: 'login', data: { user: 'Zippy', pwd: sha1('zip') } }), true));
        z.sk.write(masked(Buffer.from(JSON.stringify({ cmd: 'common.serverTime', data: { packageId: 3 } })), false));
        const read = f => { try { return JSON.parse((f.rsv1 ? zlib.inflateRawSync(Buffer.concat([f.data, Buffer.from([0, 0, 255, 255])]), { finishFlush: zlib.constants.Z_SYNC_FLUSH }) : f.data).toString()); } catch (e){ return null; } };
        let login = null, small = null;
        for (let i = 0; i < 80 && !(login && small); i++){ await sleep(50); for (const f of z.frames){ const m = read(f); if (m?.cmd === 'server.LoginResponse') login = { f, m }; if (m?.cmd === 'common.serverTime') small = { f, m }; } }
        z.sk.destroy();
        const n = await raw(false);
        n.sk.write(masked(packed({ cmd: 'common.serverTime', data: {} }), true)); await sleep(300);
        ok(/permessage-deflate; server_no_context_takeover; client_no_context_takeover/.test(z.head) && js.extensions?.includes('permessage-deflate')
          && login?.f.rsv1 === true && login.m.data.ok === 1 && login.m.data.player.playerInfo.userName === 'Zippy' && small && small.f.rsv1 === false
          && !/Sec-WebSocket-Extensions/i.test(n.head) && n.closed,
          `/json compresses (permessage-deflate) for a client that offers it: its compressed messages are read, the sign-in (${login ? login.f.data.length + ' bytes for ' + JSON.stringify(login.m).length : 'none'}) comes compressed, a small reply as it is; one that didn't agree to it is closed for sending one`);
        n.sk.destroy();
      }
      const play = await get('/play/');
      ok(play.status === 404 || /<html/i.test(play.body.toString()), '/play serves the new client (or says it isn\'t built)');
    }
    {
      // Age of War: the web client's own commands on /json. Each reply carries the request's packageId.
      const ws = new WebSocket(`ws://127.0.0.1:${PORTS.httpPort}/json`), waiting = new Map(), pushes = [];
      let seq = 0;
      ws.onmessage = e => { const m = JSON.parse(e.data), w = waiting.get(m.data?.packageId); if (w){ waiting.delete(m.data.packageId); w(m); } else pushes.push(m); };
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
      const call = (cmd, data = {}) => new Promise(res => { const id = ++seq; waiting.set(id, res); ws.send(JSON.stringify({ cmd, data: { ...data, packageId: id } })); setTimeout(() => { if (waiting.delete(id)) res({ cmd, data: { ok: 'timeout' } }); }, 4000); });
      const world = require('../src/game/world');
      const legacy = await call('login', { user: 'Sneaky', pwd: sha1('x') });
      srv.game.legacyLogin = false;
      const legacyOff = await call('login', { user: 'Sneaky2', pwd: sha1('x') });
      srv.game.legacyLogin = true;
      ok(legacy.data.ok === 1 && legacyOff.data.ok < 0 && !srv.game.db.accounts.sneaky2, 'without legacyLogin the old sign-in makes no account');
      const reg = await call('auth.register', { username: 'Webby', email: 'webby@example.test', password: 'secret12' });
      const dup = await call('auth.register', { username: 'webby', email: 'other@example.test', password: 'secret12' });
      const short = await call('auth.register', { username: 'Webby2', email: 'w2@example.test', password: 'abc' });
      const bad = await call('auth.login', { username: 'Webby', password: 'wrong' });
      const li = await call('auth.login', { username: 'WEBBY@example.test', password: 'secret12' });
      const acct = srv.game.db.accounts.webby;
      ok(reg.data.ok === 1 && dup.data.ok < 0 && short.data.ok < 0 && bad.data.ok < 0 && li.data.ok === 1 && /^[0-9a-f]{64}$/.test(li.data.sessionToken)
        && li.data.castle && Number.isFinite(li.data.castle.x) && li.data.player.castles.length === 1
        && acct.scrypt && !JSON.stringify(srv.game.db).includes('secret12') && !JSON.stringify(srv.game.db).includes(li.data.sessionToken),
        'auth: register, refuse a taken name or a short password, sign in by e-mail; only hashes of the password and token are kept');
      const ws2 = new WebSocket(`ws://127.0.0.1:${PORTS.httpPort}/json`), w2 = new Map(), p2 = [];
      ws2.onmessage = e => { const m = JSON.parse(e.data), w = w2.get(m.data?.packageId); if (w){ w2.delete(m.data.packageId); w(m); } else p2.push(m); };
      await new Promise(res => { ws2.onopen = res; });
      const resumed = await new Promise(res => { w2.set(7, res); ws2.send(JSON.stringify({ cmd: 'auth.resume', data: { sessionToken: li.data.sessionToken, packageId: 7 } })); });
      await sleep(150);
      ok(resumed.data.ok === 1 && resumed.data.player.playerInfo.userName === 'Webby' && pushes.some(m => m.cmd === 'kickout' && /another location/.test(m.data.reason)),
        'auth.resume signs in with the saved token, and the older connection is told it was signed in elsewhere');
      ws.close();
      const call2 = (cmd, data = {}) => new Promise(res => { const id = ++seq; w2.set(id, res); ws2.send(JSON.stringify({ cmd, data: { ...data, packageId: id } })); });
      const t = require('../src/game/handlers/auth').makeReset(srv.game, acct);
      const reset = await call2('auth.resetPassword', { token: t, newPassword: 'newsecret3' }), again = await call2('auth.resetPassword', { token: t, newPassword: 'x23456' });
      const oldResume = await call2('auth.resume', { sessionToken: li.data.sessionToken });
      ok(reset.data.ok === 1 && again.data.ok < 0 && oldResume.data.ok < 0, 'a reset link works once and signs the account out everywhere');
      const li2 = await call2('auth.login', { username: 'Webby', password: 'newsecret3' });
      const seed = await call2('common.mapSeed');
      const pw = srv.game.db.players[acct.playerId], home = srv.game.castlesOf(pw)[0], hx = world.xy(home.fieldId);
      const delta = await call2('common.mapDelta', { x1: hx.x - 2, y1: hx.y - 2, x2: hx.x + 2, y2: hx.y + 2 });
      let same = true; for (let i = 0; i < 500; i++){ const id = (i * 7919) % (800 * 800), tt = world.tileAt(srv.game.store, id); if (srv.game.db.tiles[id] || world.historicAt(id)) continue; const n = world.terrain(BigInt(seed.data.seed), id); if (n.type !== tt.type) same = false; }
      ok(li2.data.ok === 1 && seed.data.size === 800 && seed.data.historic.length === srv.game.historicCount && seed.data.flatRing === 1 && same
        && delta.data.castles.some(x => x.id === home.fieldId && x.ownerPlayerId === pw.id && x.level >= 1), 'the map seed gives the server\'s own terrain; the delta has the lord\'s city');
      const step = await call2('common.step', { clientTime: Date.now() });
      ok(step.data.ok === 1 && step.data.castles[0].id === home.id && Array.isArray(step.data.items) && Number.isFinite(step.data.serverTime) && 'boundGold' in step.data,
        'common.step answers with the lord\'s cities, items and counts');
      {
        // The buff bar shows every bonus (Fox, Nov 28 2026): a new lord's two builders (to 72 hours after he started),
        // the achievements' bonuses (under the client's Ach* icons, with what they do, no countdown), Beginner's
        // Protection with when it runs out, and a Dream Truce's window as a truce.
        const G = srv.game, a = G.effort.list.find(x => x.buff?.[0] === 'IncGoldProduceEffortBuff' && x.buff[1] === 1);
        G.effort.state(pw).done[a.id] = Date.now();
        const s1 = (await call2('common.step', { clientTime: Date.now() })).data, bs = s1.playerBuffs;
        const dbl = bs.find(x => x.typeId === 'DoubleBuildingBuff'), ach = bs.find(x => x.typeId === 'AchGoldBuff');
        const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
        pw.dreamTruce = { firstAt: Date.now(), days: 1, startSec: Math.max(0, Math.floor((Date.now() - midnight) / 1000) - 60) };
        const s2 = (await call2('common.step', { clientTime: Date.now() })).data;
        delete pw.dreamTruce; delete G.effort.state(pw).done[a.id];
        ok(dbl && dbl.endTime === pw.createdAt + 72 * 3600000 && ach && !ach.endTime && /Gold income \+5%/.test(ach.descName) && !bs.some(x => /EffortBuf/.test(x.typeId))
          && s1.playerState === 2 && s1.protectUntil === pw.createdAt + 7 * 86400000 && /Town Halls reaches level 5/.test(s1.protectNote)
          && s2.playerState === 1 && s2.truceUntil > Date.now() + 9 * 3600000 && !s2.protectUntil,
          `the buff bar shows a new lord's two builders (to ${new Date(dbl?.endTime || 0).toISOString()}), the achievements' bonuses (${ach?.descName}), Beginner's Protection with its end, and a Dream Truce window as a truce`);
      }
      const cat = await call2('shop.getCatalog');
      const ware = cat.data.tabs.flatMap(x => x.items).find(x => x.id === 'consume.2.a');
      home.res.gold = ware.price * 2 + 5; pw.boundGold = 3;
      const buy = await call2('shop.buyPooled', { itemId: 'consume.2.a', amount: 2 }), poor = await call2('shop.buyPooled', { itemId: 'consume.2.a', amount: 1 });
      ok(cat.data.tabs.length >= 5 && cat.data.tabs[0].name === 'Items' && !cat.data.tabs.some(t => t.id === 'hot' || t.name === 'Treasure') && ware.price > 0 && buy.data.ok === 1 && pw.items['consume.2.a'] >= 2 && pw.boundGold === 0 && Math.floor(home.res.gold) === 8 && poor.data.ok < 0,
        'the shop (no Hot tab; Items first) sells for gold from the lord\'s cities, bound gold first');
      { // Holy Water is 100 gold each (Fox, Nov 29 2026).
        pw.boundGold = (pw.boundGold || 0) + 1000;
        const gp = () => Math.floor(pw.boundGold || 0) + srv.game.castlesOf(pw).reduce((t, x) => t + Math.floor(x.res?.gold || 0), 0), pw0 = gp(), hw0 = pw.items['hero.reset.1'] || 0;
        const cat = await call2('shop.getCatalog', {}), hwItem = (cat.data.tabs || []).flatMap(t => t.items || []).find(i => i.id === 'hero.reset.1');
        const bought = await call2('shop.buyPooled', { itemId: 'hero.reset.1', amount: 3 });
        const spent = pw0 - gp();
        ok(hwItem?.price === 100 && bought.data.ok === 1 && (pw.items['hero.reset.1'] || 0) === hw0 + 3 && Math.abs(spent - 300) <= 20,
          `Holy Water is 100 gold each in the shop (listed at ${hwItem?.price}; 3 cost ${spent})`); }
      {
        // The web client's shop and Folk Hearsay complete their quests (Items Purchase, Folk Hearsay: Fox, Nov 28 2026).
        const fl = srv.game.quests.state(pw).flags, hs = await call2('npchero.getNpcHerosList', { castleId: home.id });
        ok(fl.buy === true && hs.data.ok === 1 && fl.hearsay === true, 'buying in the web shop completes Items Purchase, and opening Folk Hearsay completes its quest');
      }
      const listed = cat.data.tabs.filter(x => !x.token).flatMap(x => x.items).map(x => x.id), off = srv.game.rules.webShop.hidden, speaker = await call2('shop.buyPooled', { itemId: 'consume.1.a', amount: 1 });
      ok(off.length === 76 && !listed.some(id => off.includes(id)) && listed.length > 50 && ['consume.1.a', 'player.box.present.money.43', 'hero.item.Lugui_Wine', 'player.item.stoneoffinding'].every(id => off.includes(id))
        && speaker.data.ok < 0 && !pw.items['consume.1.a'],
        `the shop leaves out the ${off.length} items Fox hid (Speakers, Rituals of Pact, Truce Agreements, holiday chests...) and won't sell them for gold; ${listed.length} are listed (the winter event's Holiday tab sells some for relics)`);
      {
        // The hero recruitment items (Fox, Nov 27 2026): sold at rules.webShop.prices (the client's table has them at
        // 0): Fox's four (Plate Helm of Lancelot 500,000 gold, Holy Helm of Mars 1,000,000, Crystal of Attunement
        // 5,000,000, Ardee's Sigil of Recruitment 10,000,000); not the Legendary Ring (hidden), the Epic Hero item, the
        // Leather and Chain Helms, the Royal Guard or the Gold Helms of King and Queen (unpriced); a helm bought gives its hero.
        // Fox's prices for the medal boxes, The Lost Armor Script, the three hero books and two teleporters too.
        const HERO = { 'player.box.hero.c': 500000, 'player.box.hero.d': 1000000, 'player.box.hero.e': 5000000, 'player.box.hero.f': 10000000,
          'player.box.special.1': 500000, 'player.box.special.2': 2000000, 'player.box.special.3': 5000000, 'equipment.tech.upgrade.book1': 1000000,
          'hero.intelligence.1': 500000, 'hero.management.1': 500000, 'hero.power.1': 500000, 'player.more.castle.1.a': 1000000, 'player.more.castle.1.c': 2000000,
          'player.heart.1.a': 2000000 };
        const wares = Object.fromEntries(cat.data.tabs.flatMap(x => x.items).map(x => [x.id, x]));
        const G = srv.game, rg = wares['player.box.hero.c'];
        G.logic.settle(home, pw, Date.now()); home.res.gold = rg.price; pw.boundGold = 0;
        if (!G.heroes.vacancies(home)){ const plot = [...Array(40).keys()].map(i => i + 1).find(i => !home.buildings[i]); home.buildings[plot] = { typeId: 27, level: 5, status: 0, startTime: 0, endTime: 0 }; }
        const hall = G.heroes.vacancies(home), before = G.heroes.list(home).length;
        const bought = await call2('shop.buyPooled', { itemId: 'player.box.hero.c', amount: 1 });
        const used = hall ? G.itemUse.use(pw, home, 'player.box.hero.c', Date.now()) : null;
        const king = G.data.items['player.box.hero.king'], sigil = wares['player.box.hero.f'];
        const kingBuy = await call2('shop.buyPooled', { itemId: 'player.box.hero.king', amount: 1 });
        ok(Object.entries(HERO).every(([id, gold]) => wares[id] && wares[id].price === gold) && !wares['hero.gen.npc2'] && !wares['player.box.hero.npc'] && !wares['player.queue.building']
          && ['player.box.hero.king', 'player.box.hero.queen', 'player.box.hero.rg', 'player.box.hero.a', 'player.box.hero.b'].every(id => !wares[id]) && kingBuy.data.ok < 0
          && bought.data.ok === 1 && (!hall || (!Array.isArray(used) && G.heroes.list(home).length === before + 1)) && /101/.test(king.desc) && king.name === 'Gold Helm of King' && G.data.items['player.box.hero.queen'].name === 'Gold Helm of Queen',
          `the shop sells Fox's 4 hero recruitment items (Plate Helm of Lancelot ${rg.price.toLocaleString('en-US')} gold ... Ardee's Sigil of Recruitment ${sigil.price.toLocaleString('en-US')}), none of the rest, and the medal boxes, The Lost Armor Script, The Art of War, The Wealth of Nations, Excalibur, the Adv City and War Teleporters, Bernini's Hammer and Speech Text at his prices; a Plate Helm bought gives its hero${hall ? '' : ' (no Feasting Hall room to try it)'}`);
      }
      const order = await call2('common.setCityOrder', { order: String(home.id) }), wrong = await call2('common.setCityOrder', { order: '1,2' });
      ok(order.data.ok === 1 && order.data.cityOrder === String(home.id) && wrong.data.ok < 0, 'the city order takes only the lord\'s own cities');
      ws2.close();
    }
    {
      // 0.1.69: security (Fox, Nov 27 2026: no alt accounts; an admin page to investigate people and punish them).
      const G = srv.game, S = G.security, now = () => G.now();
      const DEV1 = 'a1'.repeat(16), DEV2 = 'b2'.repeat(16), DEV3 = 'c3'.repeat(16);
      const fake = (ip, device, local = false) => ({ id: 'sec' + Math.random(), ip, device, ua: 'TestBrowser/1.0', local, web: true, got: [], send(cmd, d){ this.got.push({ cmd, d }); }, close(){ this.closed = true; } });
      const call = (conn, cmd, data) => { conn.got.length = 0; G.handle(conn, cmd, data); return conn.got.find(m => m.cmd === cmd)?.d || {}; };
      const reg = (conn, name, email) => call(conn, 'auth.register', { username: name, email, password: 'secret12' });
      const login = (conn, name, pwd = 'secret12') => call(conn, 'auth.login', { username: name, password: pwd });
      const c1 = fake('203.0.113.10', DEV1), c2 = fake('203.0.113.11', DEV1);
      const r1 = reg(c1, 'SecMain', 'secmain@gmail.com'), r2 = reg(c2, 'SecAlt', 'secalt@example.test');
      ok(r1.ok === 1 && r2.ok < 0 && /already has an account/.test(r2.errorMsg) && S.events({ types: ['signup-blocked'] }).some(e => e.account === 'SecAlt' && e.others?.includes('secmain')),
        `a browser that already has an account can't sign up another ("${r2.errorMsg}"), and the refusal is in the activity log`);
      S.db.allow['device:' + DEV1] = { at: now() };
      const r3 = reg(c2, 'SecAlt', 'secalt@example.test');
      delete S.db.allow['device:' + DEV1];
      const local = reg(fake('127.0.0.1', DEV1, true), 'SecLocal', 'seclocal@example.test');
      ok(r3.ok === 1 && local.ok === 1, 'a browser the admin allowed (a household) can sign up more, and so can the server\'s own computer');
      const alias = reg(fake('203.0.113.12', DEV2), 'SecGmail', 'Sec.Main+second@googlemail.com');
      ok(alias.ok < 0 && /e-mail address already has an account/.test(alias.errorMsg), 'e-mail aliases (a +tag, Gmail\'s dots, googlemail.com) count as the same address');
      const many = ['SecA1', 'SecA2', 'SecA3', 'SecA4'].map((n, i) => reg(fake('198.51.100.20', 'd' + String(i).repeat(31)), n, `${n.toLowerCase()}@example.test`));
      ok(many.slice(0, 3).every(r => r.ok === 1) && many[3].ok < 0 && /Too many accounts/.test(many[3].errorMsg), `an address can make ${G.rules.security.signupsPerDay} accounts a day ("${many[3].errorMsg}")`);
      // Sign-ins: recorded with the address and browser; wrong passwords throttled.
      const li = login(fake('203.0.113.10', DEV1), 'SecMain'), main = G.db.accounts.secmain;
      ok(li.ok === 1 && main.seen.ips['203.0.113.10'] && main.seen.devices[DEV1] && S.events({ accounts: ['SecMain'], types: ['signin'] }).length >= 1,
        'a sign-in records the account\'s address and browser, and is in the activity log');
      const bad = fake('198.51.100.7', DEV3), tries = [];
      for (let i = 0; i < 11; i++) tries.push(login(bad, 'SecMain', 'wrong-' + i));
      const blocked = login(fake('198.51.100.8', DEV3), 'SecMain');
      ok(tries.slice(0, 10).every(r => /Wrong user name/.test(r.errorMsg)) && /Too many wrong passwords/.test(tries[10].errorMsg) && /Too many wrong passwords/.test(blocked.errorMsg)
        && S.events({ types: ['signin-fail'] }).filter(e => e.account === 'SecMain').length >= 10, 'after 10 wrong passwords in 15 minutes an address and the account are stopped, and each try is logged');
      // (Nov 28 2026) the counts are kept with the world: a restarted server still has them.
      const { Security } = require('../src/game/security.js'), again = new Security(G);
      ok(again.attempts('fail:198.51.100.7', 15 * 60e3, now()) >= 10 && again.attempts('failacct:secmain', 15 * 60e3, now()) >= 10,
        'the wrong-password and sign-up counts are kept with the world, so restarting the server doesn\'t start them over');
      S.tries.clear(); S.db.tries = {};
      // Bans: the account, an address, a browser; the player is told why and for how long.
      S.ban(main, now() + 3600e3, 'Running alts');
      const nb = login(fake('203.0.113.10', DEV1), 'SecMain');
      S.unban(main);
      S.banKey('ip', '203.0.113.66', null, 'Alt farm');
      const ni = login(fake('203.0.113.66', 'e5'.repeat(16)), 'SecMain'), nl = login(fake('127.0.0.1', null, true), 'SecMain');
      S.unbanKey('ip', '203.0.113.66');
      S.banKey('device', DEV3, now() + 86400e3, 'Ban evasion');
      const nd = login(fake('203.0.113.70', DEV3), 'SecMain'), ndr = reg(fake('203.0.113.71', DEV3), 'SecEvade', 'evade@example.test');
      S.unbanKey('device', DEV3);
      ok(nb.ok < 0 && /This account is banned until .* UTC\. Reason: Running alts/.test(nb.errorMsg) && /Your network address is banned permanently\. Reason: Alt farm/.test(ni.errorMsg) && nl.ok === 1
        && /This browser is banned until/.test(nd.errorMsg) && /This browser is banned/.test(ndr.errorMsg) && login(fake('203.0.113.10', DEV1), 'SecMain').ok === 1,
        `bans: an account (${nb.errorMsg}), an address (not the server's own computer), a browser (sign-ins and sign-ups); lifted, he's back in`);
      // Mutes and freezes.
      const mp = G.db.players[main.playerId], mc = G.castlesOf(mp)[0];
      S.mute(mp, null, 'Spam');
      const said = G.chat.world(mp, 'hello', 0, now()), said2 = G.chat.alliance(mp, 'hi', 0, now());
      S.unmute(mp);
      ok(Array.isArray(said) && /You are muted permanently\. Reason: Spam/.test(said[1]) && Array.isArray(said2) && !Array.isArray(G.chat.world(mp, 'hello again', 0, now())),
        `a muted lord can't chat ("${said[1]}"), and can again once unmuted`);
      const trader = Object.values(G.db.players).find(x => x.name === 'Trader');
      S.freeze(mp, now() + 86400e3, 'Feeding');
      const fz = S.frozenWhy(mp, trader), fz2 = trader && S.frozenWhy(trader, mp);
      mc.buildings[31] = mc.buildings[31] || { ...mc.buildings['-1'], typeId: 23, level: 1 };
      mc.res.gold = 1000;
      const posted = G.market.post(mc, mp, 0, 0, 10, '1');
      S.unfreeze(mp);
      ok(/Your account is frozen until/.test(fz) && /can't receive transports or reinforcements/.test(fz2 || '') && Array.isArray(posted) && /frozen/.test(posted[1]) && !S.frozenWhy(mp, trader),
        'a frozen lord can\'t send or receive transports and reinforcements, or trade on the market');
      // Taking back.
      mc.res.food = 5000; mp.items = mp.items || {}; mp.items['consume.1.a'] = 3;
      const took = S.takeBack(mp, mc, { res: { food: 1200 }, items: { 'consume.1.a': 5 } });
      ok(took.res.food === 1200 && Math.abs(mc.res.food - 3800) < 5 && took.items['consume.1.a'] === 3 && !mp.items['consume.1.a'], 'taking back removes resources and items, never more than he has');
      // Linked accounts: SecMain and SecAlt share a browser; an allowed pair is marked and leaves the groups.
      const links = S.links(main), alt = links.find(l => l.account.name === 'SecAlt');
      const grouped = S.groups().some(gr => gr.names.includes('secmain') && gr.names.includes('secalt') && gr.browsers);
      S.db.allow[S.pairKey('SecMain', 'SecAlt')] = { at: now() };
      const after = S.groups().some(gr => gr.edges.some(e => [e.a, e.b].sort().join() === 'secalt,secmain'));
      delete S.db.allow[S.pairKey('SecMain', 'SecAlt')];
      ok(alt?.browsers.includes(DEV1) && grouped && !after && S.links(main).find(l => l.account.name === 'SecAlt') && !S.links(main).find(l => l.account.name === 'SecLocal' && l.addresses.length),
        'accounts sharing a browser are linked and grouped; an allowed pair leaves the groups; the server\'s own computer links nobody by address');
      ok(S.events({ types: ['market'] }).some(e => e.buyer === 'Trader') && S.events({ types: ['battle'] }).length > 0,
        `trades and battles between lords are in the activity log (${S.events({ types: ['market'] }).length} trades, ${S.events({ types: ['battle'] }).length} battles)`);
      // (Nov 28 2026) Wrong admin passwords: 10 from an address in 15 minutes, then it's refused for the rest of them;
      // the answer doesn't name the user or say where the password is kept. (From another address, the page works.)
      {
        const tryAdmin = (pw, ip) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: PORTS.httpPort, path: '/admin', headers: {
          ...(pw != null ? { Authorization: 'Basic ' + Buffer.from('admin:' + pw).toString('base64') } : {}), 'CF-Connecting-IP': ip } }, res => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString() })); }).on('error', reject));
        const asked = await tryAdmin(null, '198.51.100.99'), wrong = [];
        for (let i = 0; i < 10; i++) wrong.push(await tryAdmin('guess' + i, '198.51.100.99'));
        const locked = await tryAdmin(ADMIN.pw, '198.51.100.99'), other = await tryAdmin(ADMIN.pw, '198.51.100.98');
        ok(asked.status === 401 && !/config\.json|user name/i.test(asked.body) && wrong.every(r => r.status === 401) && locked.status === 429 && other.status === 200,
          `after 10 wrong admin passwords from an address it is refused for 15 minutes, even with the right one (${locked.status}); the answer names no user (${JSON.stringify(asked.body)}); another address still gets in`);
      }
      // (Nov 28 2026, the scanner back from a rented server's IPv6 address) An IPv6 address counts as its /64 for the
      // limits and bans; a network guessing account names that don't exist is banned by itself, with its new accounts.
      {
        const { netOf } = require('../src/game/security.js'), saved = JSON.stringify(S.db.bans.ip);
        S.tries.clear(); S.db.tries = {}; S.db.guesses = {};
        const at = (net, n, dev) => fake(`2001:db8:${net}::${n.toString(16)}`, (dev || 'e' + n.toString(16).padStart(2, '0')).padEnd(32, '7'));
        const nets = [netOf('2a02:c207:2362:2888::1'), netOf('2A02:C207:2362:2888:ab::9'), netOf('2001:0db8:0000:0042::7334'), netOf('203.0.113.5'), netOf('::ffff:203.0.113.5')];
        ok(nets.join(' ') === '2a02:c207:2362:2888::/64 2a02:c207:2362:2888::/64 2001:db8:0:42::/64 203.0.113.5 203.0.113.5', `an IPv6 address stands for its /64, an IPv4 address for itself (${nets.join(', ')})`);
        const six = [1, 2, 3, 4].map(n => reg(at('aa:bb', n), 'SixNet' + n, `sixnet${n}@example.test`));
        S.tries.clear(); S.db.tries = {};
        const spread = [];
        for (let i = 0; i < 10; i++) spread.push(login(at('aa:bb', 0x100 + i), 'SixNet' + (1 + i % 3), 'wrong-' + i));
        const stopped = login(at('aa:bb', 0x200), 'SixNet1'), elsewhere = login(at('aa:bc', 1), 'SixNet1');
        ok(six.slice(0, 3).every(r => r.ok === 1) && six[3].ok < 0 && /Too many accounts/.test(six[3].errorMsg) && /Too many wrong passwords/.test(stopped.errorMsg) && elsewhere.ok === 1,
          'an IPv6 /64 is one network for the sign-up and wrong-password limits: changing the end of the address makes no 4th account and gets no 11th try (another /64 signs in)');
        S.tries.clear(); S.db.tries = {};
        const key = S.banKey('ip', '2001:db8:ab:cd:ee::5', null, 'Scanner'), banned6 = login(at('ab:cd', 0x77), 'SixNet2');
        S.unbanKey('ip', key);
        ok(key === '2001:db8:ab:cd::/64' && /network address is banned/.test(banned6.errorMsg), `banning an IPv6 address bans its /64 (${key}): another address in it is refused`);
        // Name guessing, as the scanner did: an account made from the network first, then names that don't exist.
        const probe = reg(at('cc:dd', 0x99), 'ProbeSix', 'probesix@example.test');
        const g4 = ['aowtest', 'victim_aow', 'xalgorix_a2', 'aowuser1'].map((n, i) => login(at('cc:dd', 0x10 + i), n, 'x'));
        const before = S.ipBan('2001:db8:cc:dd::1'), g5 = login(at('cc:dd', 0x20), 'aowreset1', 'x');
        const after = S.ipBan('2001:db8:cc:dd::1'), right = login(at('cc:dd', 0x21), 'SixNet3'), pa = G.db.accounts.probesix;
        const others = [1, 2, 3, 4].map(i => login(at('cc:de', i), 'nobody' + i, 'x')), notYet = S.ipBan('2001:db8:cc:de::1');
        const ev = S.events({ types: ['autoban'] })[0], au = S.db.audit.at(-1), page = await get('/admin'), act = await get('/admin?view=activity&type=autoban');
        ok(probe.ok === 1 && g4.every(r => /Wrong user name or password/.test(r.errorMsg)) && !before && /Wrong user name or password/.test(g5.errorMsg)
          && after?.[0] === '2001:db8:cc:dd::/64' && after[1].until > G.now() + 6.9 * 86400e3 && /guessing account names/.test(after[1].reason) && /network address is banned/.test(right.errorMsg)
          && S.banOf(pa) && !S.banOf(G.db.accounts.sixnet3) && !notYet && ev?.net === '2001:db8:cc:dd::/64' && ev.names.length === 5 && ev.banned.includes('ProbeSix')
          && /automatically banned the address/.test(au.action) && /ProbeSix/.test(au.detail) && /banned automatically today/.test(String(page.body)) && /Banned 2001:db8:cc:dd::\/64 automatically/.test(String(act.body)),
          `a network trying 5 account names that don't exist in 15 minutes is banned for 7 days by itself (not at 4), with the account it made (ProbeSix); it's in the audit log, the activity log and the overview ("${after?.[1].reason}")`);
        S.db.bans.ip = JSON.parse(saved); S.unban(pa); S.tries.clear(); S.db.tries = {}; S.db.guesses = {};
      }
      // (Nov 28 2026) The security review's fixes: the front door, speed limits, sign-ins and reset links, the rename.
      {
        const R = G.rules, keep = { sec: { ...R.security } };
        const lord = (name, ip) => { const c0 = fake(ip, crypto.createHash('md5').update(name).digest('hex')); reg(c0, name, name.toLowerCase() + '@example.test'); const li = login(c0, name); return { conn: c0, ok: li.ok === 1, p: c0.player }; };
        S.tries.clear(); S.db.tries = {};
        const A1 = lord('Review1', '192.0.2.31'), A2 = lord('Review2', '192.0.2.32');
        if (!A1.ok || !A2.ok) ok(false, 'the review test lords sign in');
        // Built-in names and odd command names never reach a command; a name nobody sends is logged once, cut short,
        // and only for a signed-in lord.
        const proto = JSON.parse('{"castleId":1,"__proto__":{"admin":true}}');
        const r1 = call(A1.conn, 'shop.useGoods', proto), r2 = call(A1.conn, 'troop.produceTroop', { castleId: 1, troopType: 'constructor', num: 1 });
        const r3 = call(A1.conn, 'toString', {}), r4 = call(A1.conn, 'a/b.c', {});
        const before = G.seenUnhandled.size, anon = fake('192.0.2.33', 'ab'.repeat(16)); call(anon, 'auth.made' + 'Up1', { junk: 'x'.repeat(5000) });
        const afterAnon = G.seenUnhandled.size; call(A1.conn, 'zz.madeUp2', { junk: 'y'.repeat(5000) });
        const line = (fs.readFileSync(G.unhandledFile, 'utf8').trim().split('\n').pop() || '');
        ok([r1, r2, r3, r4].every(r => r.ok < 0 || r.ok === undefined) && ({}).admin === undefined && afterAnon === before && G.seenUnhandled.has('zz.madeUp2') && line.length < 1300,
          `a message with JavaScript's own names in it (__proto__, constructor, toString) is refused before any command sees it; a command nobody sends is logged once, cut short (${line.length} characters), and not at all before sign-in`);
        // The speed limit: a burst, then so many a second; the rest are refused, and later ones go through again.
        R.security = { ...keep.sec, rateBurst: 5, ratePerSec: 1 };
        const fast = fake('192.0.2.34', 'ac'.repeat(16)); fast.player = A1.p;
        const burst = Array.from({ length: 8 }, () => call(fast, 'common.getPackageNumber', {}));
        fast.rate.t -= 3000;
        const later = call(fast, 'common.getPackageNumber', {});
        R.security = { ...keep.sec };
        ok(burst.slice(0, 5).every(r => r.ok !== -1) && burst.slice(5).every(r => /Too many requests/.test(r.errorMsg)) && later.ok !== -1,
          'a connection sending faster than the speed limit (here 5 at once, 1 a second) has the rest refused, and is let through again once it slows down');
        // Chat, mail and bug reports: each lord's own limits.
        const lines = Array.from({ length: 9 }, (_, i) => call(A1.conn, 'common.privateChat', { targetName: 'Review2', msg: 'hi ' + i }));
        const mails = Array.from({ length: 21 }, (_, i) => call(A2.conn, 'mail.sendMail', { username: 'Review1', title: 't' + i, content: 'c' }));
        const bugs = Array.from({ length: 11 }, (_, i) => call(A2.conn, 'mail.reportBug', { subject: 's' + i, content: 'c' }));
        ok(lines.slice(0, 8).every(r => r.ok !== -1 || !/too fast/.test(r.errorMsg)) && /too fast/.test(lines[8].errorMsg) && mails.slice(0, 20).every(r => r.ok === 1) && /20 mails in 10 minutes/.test(mails[20].errorMsg)
          && bugs.slice(0, 10).every(r => r.ok === 1) && /lot of reports/.test(bugs[10].errorMsg),
          'a lord sends at most 8 chat lines in 10 seconds, 20 mails in 10 minutes and 10 bug reports an hour');
        // Reset links: one live a account, at most 5 asks an hour from a network. Sign-ins kept: 10 an account.
        S.tries.clear(); S.db.tries = {};
        const asker = fake('192.0.2.35', 'ad'.repeat(16)), resetsBefore = Object.keys(G.db.resets || {}).length;
        for (let i = 0; i < 8; i++) call(asker, 'auth.requestReset', { email: 'review1@example.test' });
        const mine = Object.values(G.db.resets || {}).filter(r => r.account === 'review1').length;
        for (let i = 0; i < 12; i++) login(fake('192.0.2.36', 'ae'.repeat(16)), 'Review1');
        const kept = Object.values(G.db.sessions || {}).filter(x => x.account === 'review1').length;
        ok(mine === 1 && S.attempts('reset:192.0.2.35', 3600e3) === 5 && kept === 10, `a player has one password reset link at a time and a network can ask 5 times an hour (${mine}); an account keeps its 10 newest sign-ins (${kept})`);
        // The rename: only a New ID, an account name's letters, not another player's name.
        const p1 = A1.p; G.items.add(p1, 'player.name.1.a', 3); G.items.add(p1, 'consume.1.a', 3);
        const any = call(A1.conn, 'city.modifyUserName', { userName: 'Cheater', itemId: 'consume.1.a' }), look = call(A1.conn, 'city.modifyUserName', { userName: 'Rеview2' });
        const other = call(A1.conn, 'city.modifyUserName', { userName: 'secmain' }), good = call(A1.conn, 'city.modifyUserName', { userName: 'Lord Review' });
        ok(any.ok < 0 && look.ok < 0 && other.ok < 0 && good.ok === 1 && p1.name === 'Lord Review' && p1.items['consume.1.a'] === 3 && p1.items['player.name.1.a'] === 2,
          `renaming a lord takes a New ID and nothing else ("${any.errorMsg}"), no look-alike letters ("${look.errorMsg}"), not another player's account name ("${other.errorMsg}")`);
        // The market's resource type is a whole number.
        const odd = G.market.post(G.castlesOf(p1)[0], p1, 1.5, 0, 10, 1);
        ok(Array.isArray(odd), 'a market order for resource type 1.5 is refused');
        // A scanner's probe (Nov 28 2026: https://<random>.oast.me posted in world chat): refused, and the sender's
        // account, browser and network banned at once; lines with such an address already kept are removed. Signing up
        // with one bans the network too; the server's own computer is never banned.
        (G.db.chatLog ??= {}).world = [...(G.db.chatLog.world || []), { fromUser: 'Someone', msg: 'see https://dc4rksu7ui0.oast.me', time: G.now() }, { fromUser: 'Fine', msg: 'hello all', time: G.now() }];
        G.mail.send(A1.p, 'Review1', 'note', 'go to http://x1y2.oastify.com/a');
        const a2 = G.db.accounts.review2, said = call(A2.conn, 'common.privateChat', { targetName: 'Lord Review', msg: 'look https://Abc123.OAST.me/x' });
        const net2 = S.ipBan('192.0.2.32'), dev2 = S.db.bans.device[A2.conn.device], acct2 = S.banOf(a2);
        const signup = reg(fake('192.0.2.37', 'af'.repeat(16)), 'ProbeMaker', 'scan@q9w8.oast.fun'), net3 = S.ipBan('192.0.2.37');
        const localSaid = call(Object.assign(fake('127.0.0.1', 'b0'.repeat(16), true), { player: A1.p }), 'common.worldChat', { msg: 'http://t.interact.sh' });
        const world = (G.db.chatLog.world || []).map(l => l.msg).join('|'), inbox = (A1.p.mails || []).map(m => m.content).join('|');
        const pev = S.events({ types: ['probe'] }).find(e => /oast\.me$/i.test(e.host || '')), probeTab = await get('/admin?view=activity&type=autoban,probe');
        ok(said.ok < 0 && net2 && net2[1].until > G.now() + 29 * 86400e3 && dev2 && acct2 && acct2.until == null && signup.ok < 0 && !G.db.accounts.probemaker && net3
          && localSaid.ok < 0 && !S.ipBan('127.0.0.1') && !/oast|oastify/i.test(world) && /hello all/.test(world) && !/oastify/.test(inbox)
          && pev?.host?.toLowerCase() === 'abc123.oast.me' && /Banned a security scanner/.test(String(probeTab.body)),
          'a message with a testing service\'s address (an oast.me link in chat, an oast.fun e-mail at sign-up) is refused, and the sender\'s account and browser are banned for good, his network for 30 days; such lines already in the chat history and mail are removed; the server\'s own computer is never banned');
        S.unban(a2); S.unbanKey('ip', '192.0.2.32'); S.unbanKey('ip', '192.0.2.37'); delete S.db.bans.device[A2.conn.device]; delete S.db.bans.device['af'.repeat(16)];
        // (Nov 28 2026: ten bot accounts in ten minutes, each @agentmail.to and from another Tor exit.) Throwaway e-mail
        // services can't sign up; Tor can't sign up or sign in (or only not sign up, or is let in); and the admin page
        // bans every account at an e-mail domain at once, with their browsers.
        S.tries.clear(); S.db.tries = {};
        const dev = n => crypto.createHash('md5').update('bot' + n).digest('hex');
        const t1 = reg(fake('192.0.2.50', dev(1)), 'AgentBot1', 'idbtrcffs0vr@agentmail.to'), t2 = reg(fake('192.0.2.51', dev(2)), 'AgentBot2', 'x@inbox.mailinator.com');
        R.security = { ...keep.sec, moreBlockedEmailDomains: ['badmail.example'] };
        const t3 = reg(fake('192.0.2.52', dev(3)), 'AgentBot3', 'x@badmail.example'), t4 = reg(fake('192.0.2.53', dev(4)), 'RealPerson', 'real.person@example.test');
        const t5 = reg(fake('192.0.2.54', dev(5)), 'AgentBot5', '6pp6w948@mail.grokbot.com');   // (Grok Bot's addresses; Fox, Nov 28 2026)
        R.security = { ...keep.sec };
        const refusedEv = S.events({ types: ['refused'] }).find(e => /badmail/.test(e.why || ''));
        ok([t1, t2, t3, t5].every(r => r.ok < 0 && /e-mail service isn't accepted/.test(r.errorMsg)) && t4.ok === 1 && !G.db.accounts.agentbot1 && /throwaway e-mail \(badmail\.example\)/.test(refusedEv?.why || ''),
          `a sign-up with a throwaway e-mail service (agentmail.to, a mailinator.com subdomain, mail.grokbot.com, one the admin added) is refused ("${t1.errorMsg}"), and noted in the activity log; an ordinary address signs up`);
        const torPath = path.join(dataDir, 'tor-test.txt'); fs.writeFileSync(torPath, '# exits\n192.0.2.60\n2001:db8:99::7\nnot-an-address\n');
        const { TorExits } = require('../src/tor.js'), T = new TorExits(torPath, { info(){}, warn(){} }), keepTor = G.tor;
        G.tor = T;
        const viaTor = () => fake('192.0.2.60', dev(9)), viaCf = () => Object.assign(fake('192.0.2.61', dev(10)), { country: 'T1' });
        const all = [reg(viaTor(), 'TorUser', 'tor.user@example.test'), login(viaTor(), 'RealPerson'), login(viaCf(), 'RealPerson')];
        R.security = { ...keep.sec, blockTor: 'signup' };
        const signupOnly = [reg(viaTor(), 'TorUser', 'tor.user@example.test'), login(viaTor(), 'RealPerson')];
        R.security = { ...keep.sec, blockTor: false };
        const off = login(viaTor(), 'RealPerson');
        R.security = { ...keep.sec }; G.tor = keepTor;
        ok(T.size === 2 && T.has('192.0.2.60') && T.has('::ffff:192.0.2.60') && !T.has('192.0.2.61')
          && all.every(r => /through Tor/.test(r.errorMsg)) && /through Tor/.test(signupOnly[0].errorMsg) && signupOnly[1].ok === 1 && off.ok === 1 && !G.db.accounts.toruser,
          `Tor (its exit list, kept in a file, or Cloudflare's T1): no sign-up and no sign-in ("${all[1].errorMsg}"); with blockTor 'signup' it may sign in but not sign up; with false it's let in`);
        // 1.39.0 (Fox, Dec 31 2026: 15 alts made through a VPN, 2-3 to an address, sent their main the Christmas gold):
        // sign-ups from VPN and hosting networks are flagged (refused with vpnSignups 'block'); the web client's device
        // fingerprint links accounts as a shared browser does; and an account under a day old is asked "I'm not an alt"
        // before gold goes to another lord, by transport or on the market.
        {
          const { VpnRanges } = require('../src/vpn.js'), vpnPath = path.join(dataDir, 'vpn-test.txt');
          fs.writeFileSync(vpnPath, '# vpn x\n198.18.0.0/24\n198.18.0.128/25\n2001:db8:aa::/48\n# hosting y\n198.18.4.0/22\n198.18.5.0/24\nnonsense\n');
          const V = new VpnRanges(vpnPath, { info(){}, warn(){} }), keepVpn = G.vpn;
          const kinds = ['198.18.0.200', '::ffff:198.18.0.1', '2001:db8:aa:1::5', '198.18.7.255', '198.18.8.0', '2001:db8:ab::1', 'junk'].map(ip => V.kind(ip));
          G.vpn = V;
          const FP1 = 'f1'.repeat(16), FP2 = 'e2'.repeat(16);
          const regFp = (ip, d, name, fp, extra = {}) => call(fake(ip, dev(d)), 'auth.register', { username: name, email: name.toLowerCase() + '@example.test', password: 'secret12', fp, ...extra });
          const v1 = regFp('198.18.0.9', 31, 'VpnUser', FP1, { fpInfo: 'Win32 \u00b7 Test GPU <b>' }), v2 = regFp('198.18.4.9', 32, 'HostUser', FP1), v3 = regFp('192.0.2.90', 33, 'HomeUser', FP2);
          const back = call(fake('192.0.2.91', dev(35)), 'auth.login', { username: 'HomeUser', password: 'secret12', fp: FP2 });
          R.security = { ...keep.sec, vpnSignups: 'block' };
          const v4 = regFp('198.18.0.10', 34, 'VpnBlocked', FP2);
          R.security = { ...keep.sec };
          const accV = G.db.accounts.vpnuser, accH = G.db.accounts.hostuser, accN = G.db.accounts.homeuser;
          const linkVH = S.links(accV).find(l => l.account === accH), grp = S.groups().find(gr => gr.names.includes('vpnuser'));
          const pageV = String((await get('/admin?view=player&name=VpnUser')).body), altsPage = String((await get('/admin?view=alts')).body), vpnList = String((await get('/admin?view=accounts&show=vpn')).body);
          ok(kinds.join() === 'vpn,vpn,vpn,hosting,,,' && V.counts.vpn === 3 && V.counts.hosting === 2 && v1.ok === 1 && v2.ok === 1 && v3.ok === 1 && back.ok === 1
            && accV.vpn?.kind === 'vpn' && accH.vpn?.kind === 'hosting' && !accN.vpn && accV.seen.ips['198.18.0.9'].vpn === 'vpn' && accV.seen.fps[FP1]?.info === 'Win32 \u00b7 Test GPU b'
            && accN.seen.fps[FP2]?.n === 2 && linkVH?.devices.length === 1 && !linkVH.browsers.length && grp?.devices && !grp.names.includes('homeuser')
            && v4.ok < 0 && /VPN or proxy/.test(v4.errorMsg) && !G.db.accounts.vpnblocked && S.events({ types: ['refused'] }).some(e => e.account === 'VpnBlocked' && e.why === 'VPN')
            && S.events({ types: ['signup'] }).some(e => e.account === 'VpnUser' && e.vpn === 'vpn' && e.fp === FP1)
            && /VPN sign-up/.test(pageV) && /<h3>Devices<\/h3>/.test(pageV) && /Test GPU b/.test(pageV) && /same device/.test(altsPage) && /VpnUser/.test(vpnList) && /HostUser/.test(vpnList) && !/HomeUser/.test(vpnList),
            `sign-ups from VPN (${kinds.slice(0, 3).join(', ')}) and hosting networks are flagged on the admin page, or refused with vpnSignups 'block' ("${v4.errorMsg}"); accounts on one device (its fingerprint) are linked as "same device"`);
          G.vpn = keepVpn;
          // the "I'm not an alt" check (on here, as the game has it): VpnUser is minutes old, HomeUser made two days ago
          R.security = { ...keep.sec, altCheck: { hours: 24 } };
          accN.createdAt = now() - 2 * 86400e3;
          const lordOf = ac => { const lp = G.createPlayer(ac), lc = G.castlesOf(lp)[0];
            lc.buildings[-2] = { typeId: 29, level: 5, status: 0, startTime: 0, endTime: 0 }; lc.buildings[-3] = { typeId: 23, level: 3, status: 0, startTime: 0, endTime: 0 };
            Object.assign(lc.res, { food: 100000, wood: 5000, stone: 5000, iron: 5000, gold: 100000 }); lc.troops.carriage = 200;
            const out = [], cn = { id: 'alt-' + ac.name, player: lp, ip: '192.0.2.99', device: dev(36), closed: false, send: (cmd, data) => out.push({ cmd, data }), close(){} };
            return { p: lp, c: lc, cn, ask: (cmd, data = {}) => { out.length = 0; G.handle(cn, cmd, { ...data, castleId: lc.id, packageId: 1 }); return out.find(r => r.cmd === cmd)?.data || {}; } }; };
          const Y = lordOf(accV), O = lordOf(accN);
          const bean = to => ({ missionType: 1, heroId: 0, targetPoint: to.c.fieldId, troops: { carriage: 20 }, resource: { gold: 5000 }, restTime: 0 });
          const marching = () => Object.values(G.armies.list()).filter(x => x.playerId === Y.p.id).length, before = marching(), asked = Y.ask('army.newArmy', { newArmyBean: bean(O) }), goldKept = marching() === before;
          const foodOnly = G.armies.send(Y.c, Y.p, { ...bean(O), resource: { food: 1000 } }, now());
          const ticked = Y.ask('army.newArmy', { newArmyBean: bean(O), notAlt: true });
          const older = G.armies.send(O.c, O.p, bean(Y), now());
          const offerAsk = Y.ask('market.postOffer', { giveResource: 'gold', giveAmount: 600, wantResource: 'food', wantAmount: 6000 });
          const offerFood = Y.ask('market.postOffer', { giveResource: 'food', giveAmount: 100, wantResource: 'wood', wantAmount: 100 });
          const forGold = O.ask('market.postOffer', { giveResource: 'iron', giveAmount: 1000, wantResource: 'gold', wantAmount: 900 });
          const takeAsk = Y.ask('market.acceptOffer', { offerId: forGold.offer?.id, payAmount: 90 }), takeTicked = Y.ask('market.acceptOffer', { offerId: forGold.offer?.id, payAmount: 90, notAlt: true });
          const bid = G.market.post(Y.c, Y.p, 0, 0, 100, '2'), bidTicked = G.market.post(Y.c, Y.p, 0, 0, 100, '2', now(), { notAlt: true });
          const ticks = S.events({ types: ['not-alt'] }).filter(e => e.account === 'VpnUser');
          const pageY = String((await get('/admin?view=player&name=VpnUser')).body), notAltLog = String((await get('/admin?view=activity&type=not-alt')).body);
          ok(asked.ok === -77 && /less than a day old/.test(asked.errorMsg) && /I'm not an alt/.test(asked.errorMsg) && goldKept && !Array.isArray(foodOnly) && ticked.ok === 1 && !Array.isArray(older)
            && offerAsk.ok === -77 && /on the market/.test(offerAsk.errorMsg) && offerFood.ok === 1 && forGold.ok === 1 && takeAsk.ok === -77 && takeTicked.ok === 1 && takeTicked.pay === 90
            && Array.isArray(bid) && bid[0] === -77 && !Array.isArray(bidTicked)
            && accV.notAlt?.length === 3 && accV.notAlt[0].what === 'transport' && accV.notAlt[0].to === O.p.name && accV.notAlt[0].gold === 5000 && accV.notAlt[1].to === O.p.name && accV.notAlt[1].gold === 90 && accV.notAlt[2].to === ''
            && !accN.notAlt && ticks.length === 3 && /Ticked "I'm not an alt"/.test(pageY) && /not an alt\? 5,290 gold/.test(pageY) && /ticked <b>"I'm not an alt"<\/b> to send 5,000 gold/.test(notAltLog),
            `an account under a day old is asked before gold goes to another lord ("${asked.errorMsg}"), by transport or on either market; with the tick it goes, and each yes is on the admin page; older accounts and other resources aren't asked`);
          // (the offers and the bid are taken off again, for the market tests further on)
          Y.ask('market.cancelOffer', { offerId: offerFood.offer?.id }); O.ask('market.cancelOffer', { offerId: forGold.offer?.id });
          if (!Array.isArray(bidTicked)) delete G.db.market.orders[bidTicked.order.id];
          R.security = { ...keep.sec };
        }
        // 1.40.0 (Fox, Dec 31 2026: "a popup with the rules and link to the discord whenever someone makes a new account.
        // They have to agree to the rules to make the account."): no account without agreeing; the agreement is kept.
        {
          R.security = { ...keep.sec, signupRules: true };
          const SR = G.serverRules(), wj = G.welcomeJs();
          const no = call(fake('192.0.2.110', dev(40)), 'auth.register', { username: 'RulesNo', email: 'rules.no@example.test', password: 'secret12' });
          const yes = call(fake('192.0.2.111', dev(41)), 'auth.register', { username: 'RulesYes', email: 'rules.yes@example.test', password: 'secret12', agreeRules: true });
          const accY = G.db.accounts.rulesyes, page = String((await get('/admin?view=player&name=RulesYes')).body);
          const own = path.join(G.dataDir, 'server-rules.md'); fs.writeFileSync(own, '# House Rules\n\n**Be nice.** <b>really</b> https://example.test/x.\n- one\n');
          const mine = G.serverRules(); fs.unlinkSync(own);
          const back = G.serverRules();
          R.security = { ...keep.sec };
          const off = G.welcomeJs();
          const pubDir = path.join(__dirname, '..', 'public'), bundle = fs.readFileSync(path.join(pubDir, 'assets', fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
          ok(SR?.title === 'Age of War: Server Rules' && /<b>1\.1 One account per player\.<\/b>/.test(SR.html) && /<h3>5\. Terms of Play<\/h3>/.test(SR.html) && /^[0-9a-f]{10}$/.test(SR.version)
            && wj.includes('window.AOW_RULES={"title":"Age of War: Server Rules"') && !/window\.AOW_RULES=[^;]*<script/i.test(wj) && /"discord":"https:\/\/discord\.gg\//.test(wj)
            && no.ok < 0 && /agree to them/.test(no.errorMsg) && !G.db.accounts.rulesno && yes.ok === 1 && accY?.rulesAgreed?.version === SR.version && accY.rulesAgreed.at > 0
            && /Server rules<\/td><td>agreed/.test(page) && mine.title === 'House Rules' && mine.version !== SR.version && mine.html.includes('&lt;b&gt;really&lt;/b&gt;')
            && mine.html.includes('<a href="https://example.test/x"') && back.version === SR.version && off.includes('window.AOW_RULES=null;')
            && bundle.includes('function aowRulesAsk(') && bundle.includes('agreeRules:!!aowR&&window.aowRulesOk===aowR.version'),
            `no account without agreeing to the server rules ("${no.errorMsg}"); the sign-up form gets them with the Discord link, the agreement is kept and shown on the admin page; data/server-rules.md replaces them`);
        }
        // 1.40.1 (Fox, Dec 31 2026: "I also want to be able to sort the columns in the admin accounts page").
        {
          const pageOf = async qs => String((await get('/admin?view=accounts' + qs)).body);
          const names = html => [...html.matchAll(/<tr><td><a href="[^"]*view=player[^"]*">([^<]+)<\/a>/g)].map(m => m[1]);
          const byName = (x, y) => x.toLowerCase().localeCompare(y.toLowerCase(), 'en', { numeric: true }) || x.localeCompare(y, 'en');
          const plain = await pageOf(''), up = await pageOf('&sort=name&dir=asc'), down = await pageOf('&sort=name&dir=desc'), made = await pageOf('&sort=made&show=banned');
          const nUp = names(up), nDown = names(down);
          ok(/Last in \(UTC\) &#9660;/.test(plain) && nUp.length > 3 && nUp.join() === [...nUp].sort(byName).join() && nDown.join() === [...nUp].reverse().join()
            && /User name &#9650;/.test(up) && /sort=name&amp;dir=desc/.test(up) && /sort=made&amp;dir=desc/.test(plain) && /show=banned/.test(made) && /Made \(UTC\) &#9660;/.test(made),
            'the admin page\'s Accounts table sorts by any column heading, again the other way, keeping the filter (Last in, newest first, unless one is chosen)');
        }
        const botsAt = [1, 2, 3].map(n => { const c0 = fake('192.0.2.7' + n, dev(20 + n)); reg(c0, 'DomBot' + n, `dombot${n}@botmail.example`); return c0.device; });
        const post = fields => new Promise((resolve, reject) => {
          const body = new URLSearchParams(fields).toString();
          const rq = http.request({ host: '127.0.0.1', port: PORTS.httpPort, path: '/admin', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), Authorization: 'Basic ' + Buffer.from('admin:' + ADMIN.pw).toString('base64') } },
            res => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '' })); });
          rq.on('error', reject); rq.end(body);
        });
        const tabBefore = String((await get('/admin?view=bans')).body);
        const done = await post({ t: G.adminToken, action: 'bandomain', domain: '@botmail.example', dur: 'perm', devices: '1', back: 'bans' });
        const note = new URLSearchParams(done.location.split('?')[1]).get('note') || '';
        const banned = [1, 2, 3].map(n => S.banOf(G.db.accounts['dombot' + n])), devs = botsAt.map(d => S.db.bans.device[d]);
        ok(/botmail\.example/.test(tabBefore) && /Ban all 3/.test(tabBefore) && /Tor exit addresses/.test(tabBefore) && /Banned 3 accounts at botmail\.example permanently, with 3 browsers/.test(note)
          && banned.every(b => b && b.until == null) && devs.every(Boolean) && !S.banOf(G.db.accounts.realperson) && /banned every account at/.test(S.db.audit.at(-1).action),
          `the admin page's Bans tab lists this week's e-mail domains and bans every account at one at once, with their browsers ("${note}"); the Tor status is shown`);
        for (const n of [1, 2, 3]) S.unban(G.db.accounts['dombot' + n]); for (const d of botsAt) delete S.db.bans.device[d];
        {
          // Banning every account at a domain also refuses new sign-ups from it (Fox, Nov 28 2026); the Bans tab lets them in again.
          S.tries.clear(); S.db.tries = {};
          const later = reg(fake('192.0.2.80', dev(80)), 'DomBot4', 'x@botmail.example'), tab = String((await get('/admin?view=bans')).body);
          const un = await post({ t: G.adminToken, action: 'unblockdomain', domain: 'botmail.example', back: 'bans' });
          S.tries.clear(); S.db.tries = {};
          const after = reg(fake('192.0.2.81', dev(81)), 'DomPerson', 'x@botmail.example');
          ok(/New sign-ups with an e-mail at botmail\.example are refused now/.test(note) && later.ok < 0 && /e-mail service isn't accepted/.test(later.errorMsg) && /Sign-ups refused from here/.test(tab)
            && un.status === 303 && !S.db.blockedDomains?.['botmail.example'] && after.ok === 1,
            'banning every account at a domain also refuses new sign-ups from it, until the Bans tab lets them in again');
        }
        // Cloudflare Turnstile on sign-up (turnstile.js; Fox, Nov 28 2026). Off without keys; with them, /welcome hands the
        // page the site key (never the secret), and a sign-up needs a token Cloudflare says is good (asked here of a
        // stand-in that takes only the test token). Cloudflare not answering refuses; the server's own computer skips it.
        const { Turnstile } = require('../src/turnstile.js'), keepTs = G.turnstile;
        const offJs = G.welcomeJs();
        const T2 = G.turnstile = new Turnstile({ siteKey: '1x00000000000000000000AA', secretKey: '1x0000000000000000000000000000000AA' }, { warn(){}, info(){} });
        const onJs = G.welcomeJs(), realEmpty = await T2.verify('', '1.2.3.4'), realLong = await T2.verify('x'.repeat(3000));
        const asked = [];
        T2.verify = (token, ip) => { asked.push(ip); return Promise.resolve(token === 'XXXX.DUMMY.TOKEN.XXXX' ? { ok: true, codes: [] } : token === 'down' ? { ok: false, codes: ['unreachable'] } : token === 'old' ? { ok: false, codes: ['timeout-or-duplicate'] } : { ok: false, codes: token ? ['invalid-input-response'] : ['missing-input-response'] }); };
        const signUp = async (n, token, local = false) => { const c0 = fake(local ? '127.0.0.1' : '192.0.2.8' + n, crypto.createHash('md5').update('ts' + n).digest('hex'), local); c0.got.length = 0;
          G.handle(c0, 'auth.register', { username: 'TsUser' + n, email: `tsuser${n}@example.test`, password: 'secret12', ...(token != null ? { turnstile: token } : {}) });
          await new Promise(r => setTimeout(r, 5)); return c0.got.find(m => m.cmd === 'auth.register')?.d || {}; };
        const none = await signUp(1), forged = await signUp(2, 'forged'), down = await signUp(3, 'down'), old = await signUp(4, 'old'), passed = await signUp(5, 'XXXX.DUMMY.TOKEN.XXXX'), home = await signUp(6, null, true);
        const tsEv = S.events({ types: ['refused'] }).find(e => /security check/.test(e.why || ''));
        G.turnstile = keepTs;
        ok(/window\.aowTurnstile=null/.test(offJs) && /1x00000000000000000000AA/.test(onJs) && /challenges\.cloudflare\.com\/turnstile\/v0\/api\.js\?render=explicit/.test(onJs) && !/1x0000000000000000000000000000000AA/.test(onJs)
          && realEmpty.codes[0] === 'missing-input-response' && realLong.codes[0] === 'invalid-input-response'
          && /Finish the security check/.test(none.errorMsg) && /Finish the security check/.test(forged.errorMsg) && /couldn't be confirmed/.test(down.errorMsg) && /ran out/.test(old.errorMsg)
          && passed.ok === 1 && !!G.db.accounts.tsuser5 && !G.db.accounts.tsuser1 && !G.db.accounts.tsuser2 && home.ok === 1 && asked.length === 5 && asked[4] === '192.0.2.85' && /security check failed/.test(tsEv?.why || ''),
          `Turnstile: off without keys; with them the page gets the site key (not the secret), and a sign-up without a good token is refused ("${none.errorMsg}"), as when Cloudflare can't be asked ("${down.errorMsg}"); a good one makes the account; the server's own computer skips it`);
        // Alliances of one (rules.alliances.memberCap; Fox, Nov 28 2026: "for now, since the playerbase will be small,
        // limit alliances to only 1 person"): nobody can apply, be invited or join, whatever the Embassy or a Ritual of
        // Pact (which is kept, not used up); nobody already in one is put out; 0 lifts it.
        {
          const AL = G.alliances, two = Object.values(G.db.alliances || {}).find(x => x.members.length >= 2), ar = G.rules.alliances;
          const solo = lord('Solo1', '192.0.2.91').p, other = lord('Solo2', '192.0.2.92').p;
          const EMB = 28;   // (the Embassy)
          for (const q of [solo, other]){ const c0 = G.castlesOf(q)[0]; G.logic.level(c0, EMB) || (c0.buildings[99] = { typeId: EMB, level: 5, status: 0 }); c0.res.gold = 1e6; }
          ar.memberCap = 1;
          const made = AL.create(solo, G.castlesOf(solo)[0], 'SoloAl', G.now()), al = AL.of(solo);
          const applied = al ? AL.apply(other, al.name, G.now()) : null, invited = al ? AL.invite(solo, other.name, G.now()) : null;
          const joined = al ? AL.join(al, other, G.now()) : null, limitShown = al ? AL.memberLimit(al) : null;
          G.items.add(solo, 'consume.hegemony.1', 1);
          const pact = G.itemUse.use(solo, G.castlesOf(solo)[0], 'consume.hegemony.1', G.now()), keptItem = solo.items['consume.hegemony.1'];
          const stillTwo = two ? two.members.length >= 2 : true;
          ar.memberCap = 0;
          const liftedLimit = al ? AL.memberLimit(al) : null, nowJoins = al ? AL.join(al, other, G.now()) : null;
          ok(al && /limited to 1 member/.test(applied?.[1] || '') && /limited to 1 member/.test(invited?.[1] || '') && /limited to 1 member/.test(joined?.[1] || '') && limitShown === 1
            && Array.isArray(pact) && /kept/.test(pact[1]) && keptItem === 1 && stillTwo && liftedLimit > 1 && !Array.isArray(nowJoins),
            `alliances of one: applying, inviting and joining are refused ("${joined?.[1]}"), a Ritual of Pact is kept unused, nobody already in an alliance is put out, and memberCap 0 lifts it`);
          ok(require('../src/rules').DEFAULTS.alliances.memberCap === 10, 'alliances hold up to 10 members by default (Fox, Dec 31 2026: "increase alliance member cap to 10")');
        }
        // Gifts to everyone (gifts.js; Fox, Nov 28 2026: a holiday chest for every player, and for those who join in the
        // next 30 days): every lord gets it at once with a System mail, a lord founded later gets it as he starts, each
        // once; stopping it ends it for new lords; a Fresh start keeps it.
        {
          const GF = G.gifts, lordsNow = Object.values(G.db.players), chest = 'player.box.present.money.113';
          const have = q => q.items?.[chest] || 0, before = new Map(lordsNow.map(q => [q.id, have(q)]));
          const badItem = GF.send({ item: 'No Such Thing' }), badCount = GF.send({ item: chest, count: 0 }), twin = GF.send({ item: 'Gift of the Wise Mystics' });
          const tab0 = String((await get('/admin?view=gifts')).body);
          const sent = await post({ t: G.adminToken, action: 'gift', item: 'Christmas Chest', count: '2', days: '30', title: '', text: '' });
          const note = new URLSearchParams(sent.location.split('?')[1]).get('note') || '', gift = GF.list.at(-1);
          const all = lordsNow.every(q => have(q) === before.get(q.id) + 2 && (q.gifts || []).includes(gift.id) && (q.mails || []).some(m => m.title === 'Happy holidays!' && /2 × Christmas Chest/.test(m.content)));
          const late = lord('GiftLate', '192.0.2.95').p, lateHas = have(late), again = GF.welcome(late);
          GF.stop(gift.id); const later = lord('GiftLater', '192.0.2.96').p, laterHas = have(later);
          const noNew = GF.send({ item: chest, count: 1, newDays: 0 }); const later2 = lord('GiftLater2', '192.0.2.97').p;
          const keptOnWipe = G.freshWorld(G.db).gifts?.length === GF.list.length;
          const tab = String((await get('/admin?view=gifts')).body);
          ok(Array.isArray(badItem) && /no item called/.test(badItem[1]) && Array.isArray(badCount) && Array.isArray(twin) && /Several items/.test(twin[1])
            && /<datalist id="aow-items">/.test(tab0) && /Christmas Chest/.test(tab0) && /Sent 2 × Christmas Chest to \d+ lord/.test(note) && all
            && lateHas === 2 && again === 0 && laterHas === 0 && have(later2) === 0 && have(later) === 1 && gift.stopped && !Array.isArray(noNew) && keptOnWipe && /stopped/.test(tab) && /sent a gift to everyone/.test(S.db.audit.find(x => /gift to everyone/.test(x.action))?.action || ''),
            `a gift to everyone ("${note}"): every lord gets it at once with a System mail, a lord founded within the 30 days gets it as he starts (once), none after it's stopped or with no days for new lords; a Fresh start keeps it`);
        }
        // The admin page's Items tab (Fox, Nov 28 2026): every item, searchable, with what it does, what a chest opens
        // to, its gold-shop price and a gift link; and the list as a spreadsheet file.
        {
          const all = String((await get('/admin?view=items')).body), found = String((await get('/admin?view=items&find=Christmas%20Chest')).body);
          const chests = String((await get('/admin?view=items&kind=Chests')).body), csv = await get('/admin?view=items&format=csv&find=christmas');
          const text = csv.body.toString('utf8'), lines = text.replace(/^\ufeff/, '').trim().split('\r\n');
          const sold = Object.values(G.data.items).find(it => it.price > 0 && it.type === '宝物' && !/^hero\.taskitem\./.test(it.id) && !(G.rules.webShop?.hidden || []).includes(it.id) && G.rules.webShop?.prices?.[it.id] == null);
          const soldRow = String((await get('/admin?view=items&find=' + encodeURIComponent(sold.id))).body);
          ok(/<h2>Items<\/h2>/.test(all) && /1,[7-9]\d\d<\/b>\)/.test(all)   /* (1,7xx; 1,8xx with the 20 heroes of 1.37.0) */ && /page 1 of \d+/.test(all) && /Christmas Chest/.test(found) && /Opens to: One of 5/.test(found) && /view=gifts&amp;item=player\.box\.present\.money\.113/.test(found)
            && /Chests/.test(chests) && csv.status === 200 && /text\/csv/.test(csv.type) && /attachment; filename="age-of-war-items\.csv"/.test(csv.headers['content-disposition'] || '')
            && text.charCodeAt(0) === 0xfeff && lines[0] === 'ID,Name,Kind,What it does,Opens to,Gold shop price' && lines.some(l => /^player\.box\.present\.money\.113,Christmas Chest,Chests,/.test(l))
            && new RegExp((sold.price * 10000).toLocaleString('en-US')).test(soldRow),
            `the admin page's Items tab lists every item (search, kinds, pages), with what a chest opens to, the gold-shop price (${sold.id}: ${(sold.price * 10000).toLocaleString('en-US')}) and a gift link; the list downloads as a spreadsheet (${lines.length - 1} Christmas items)`);
        }
        S.tries.clear(); S.db.tries = {};
      }
      // The admin page: the overview, a player's page, and an action (with the page's token only).
      const home = await get('/admin'), page = await get('/admin?view=player&name=SecMain'), alts = await get('/admin?view=alts');
      const postAdmin = fields => new Promise((resolve, reject) => {
        const body = new URLSearchParams(fields).toString();
        const rq = http.request({ host: '127.0.0.1', port: PORTS.httpPort, path: '/admin', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), Authorization: 'Basic ' + Buffer.from('admin:' + ADMIN.pw).toString('base64') } },
          res => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, body: Buffer.concat(c).toString() })); });
        rq.on('error', reject); rq.end(body);
      });
      const forged = await postAdmin({ t: 'wrong', action: 'ban', name: 'SecAlt', dur: '1d', reason: 'x' });
      const acted = await postAdmin({ t: G.adminToken, action: 'ban', name: 'SecAlt', dur: '1d', reason: 'Alt of SecMain', devices: '1' });
      const altAcc = G.db.accounts.secalt, banned = S.banOf(altAcc), devBan = S.db.bans.device[DEV1];
      const parts = { home: home.status === 200 && /Needs a look/.test(home.body) && /same browser/.test(home.body), page: page.status === 200 && /Linked accounts/.test(page.body) && /SecAlt/.test(page.body) && /203\.0\.113\.10/.test(page.body),
        alts: /SecAlt/.test(alts.body), forged: /expired/.test(forged.body) && forged.status === 200, acted: acted.status === 303 && /view=player/.test(acted.location || ''), banned: banned?.reason === 'Alt of SecMain' && !!devBan,
        audit: S.db.audit.some(x => x.action === 'banned' && x.target === 'SecAlt') };
      ok(Object.values(parts).every(Boolean),
        'the admin page shows the overview, a player\'s addresses, browsers and linked accounts; a form with the page\'s token bans (and his browsers), one without it does nothing; the ban is in the audit log' + (Object.values(parts).every(Boolean) ? '' : ` (off: ${Object.keys(parts).filter(k => !parts[k]).join(', ')}; ${home.status} ${page.status} ${acted.status} ${String(home.body).slice(0, 200)})`));
      S.unban(altAcc); S.unbanKey('device', DEV1);
      {
        // The Map scanner (Fox, Nov 29 2026: "I need to find a flat that has an adjacent level 1 forest and level 1 hill"):
        // what it finds checks out tile by tile, on the day it says, and a lord's city isn't found.
        const form = String((await get('/admin?view=map')).body);
        const scanUrl = '/admin?view=map&go=1&find=flat&n1k=forest&n1l=1&n2k=hill&n2l=1&radius=1&days=10&x=400&y=400';
        const page = String((await get(scanUrl)).body), csv = await get(scanUrl + '&format=csv');
        const res = require('../src/game/mapscan').scan(G, { find: 'flat', near: [{ kind: 'forest', level: 1 }, { kind: 'hill', level: 1 }], radius: 1, days: 10, from: { x: 400, y: 400 } });
        const okTiles = res.results.slice(0, 30).every(r => { const at = G.now() + r.day * 86400000, me = world.tileAt(G.store, world.idOf(r.x, r.y), at);
          return me.type === world.T.FLAT && !G.db.tiles[me.id] && r.tiles.length === 2 && r.tiles.every(t => { const n = world.tileAt(G.store, world.idOf(t.x, t.y), at), d = Math.max(Math.min(Math.abs(t.x - r.x), 800 - Math.abs(t.x - r.x)), Math.min(Math.abs(t.y - r.y), 800 - Math.abs(t.y - r.y)));
            return d === 1 && n.level === 1 && n.type === (t.kind === 'Forest' ? world.T.FOREST : world.T.HILL); }); });
        const city0 = Object.values(G.db.castles)[0], cxy = world.xy(city0.fieldId);
        const onCity = require('../src/game/mapscan').scan(G, { find: 'flat', near: [], radius: 1, days: 1, from: cxy, within: 0.5 }).results;
        ok(/Map scanner/.test(form) && !/free flats? next to/.test(form) && /free flats next to a level 1 forest and a level 1 hill on a day in the next 10/.test(page) && res.total > 0 && okTiles
          && /^X,Y,State,Distance,Around it,From/.test(String(csv.body)) && /attachment/.test(csv.headers['content-disposition'] || '') && !onCity.some(r => r.x === cxy.x && r.y === cxy.y),
          `the Map scanner finds free flats next to a level 1 forest and a level 1 hill on the day it says (${res.total} on this map), lists them nearest first and as a spreadsheet; a city's spot isn't one`);
        // The population tooltip (Fox, Dec 1 2026: "current population, max population, labor force, idle population, and
        // population growth rate per hour"): the city's resource bean carries the growth over the next hour.
        {
          const pc = city0, keep = pc.pop, target = G.logic.popTarget(pc);
          pc.pop = Math.max(0, target - 1000); const up = G.beans.resource(pc, G.db.players[pc.playerId]);
          pc.pop = target + 1000; const down = G.beans.resource(pc, G.db.players[pc.playerId]);
          pc.pop = target; const flat = G.beans.resource(pc, G.db.players[pc.playerId]); pc.pop = keep;
          const step = G.logic.popMax(pc) / G.rules.populationGrowthHours * G.logic.speed, want = Math.round(Math.min(target, 1000, step));
          const stepDown = G.logic.popMax(pc) / G.rules.populationFallHours * G.logic.speed;
          // (from 0 to the limit in 2 hours: Fox, Dec 1 2026: "have max population regrow over 2 hours instead of 5";
          // it falls over 5, as before)
          const pz = { ...pc, pop: 0, buildings: pc.buildings, taxRate: 0 }, mx = G.logic.popMax(pz);
          pz.resAt = 0; const sp0 = G.logic.speed; G.logic.speed = 1;
          const at = h => { const z = { ...pz, res: { ...pc.res }, resAt: 0, pop: 0 }; G.logic.settle(z, { techs: {}, items: {} }, h * 3600000); return z.pop; };
          const grown = [at(0.5), at(1), at(2), at(3)];
          // the mayor's politics: 1% faster growth a whole 10 points (Fox, Dec 1 2026), not a faster fall
          const mh = G.logic.hooks.mayor; G.logic.hooks.mayor = (c, k) => (k === 'points:pol' ? 257 : mh(c, k));
          // (and raises the limit as much: Fox, Dec 1 2026: "apply the mayor bonus to population max and growth")
          const fast = at(1), mxMayor = G.logic.popMax(pz), zd = { ...pz, res: { ...pc.res }, resAt: 0, pop: mx * 3 }; G.logic.settle(zd, { techs: {}, items: {} }, 3600000); const fell = mx * 3 - zd.pop;
          G.logic.hooks.mayor = mh; G.logic.speed = sp0;
          const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
          ok(up.populationGrowth === want && up.populationGrowth > 0 && down.populationGrowth === -Math.round(Math.min(1000, stepDown)) && flat.populationGrowth === 0
            && Math.abs(grown[0] - mx / 4) < 1 && Math.abs(grown[1] - mx / 2) < 1 && Math.abs(grown[2] - mx) < 1 && Math.abs(grown[3] - mx) < 1 && mxMayor === Math.floor(mx * 1.25) && Math.abs(fast - mxMayor / 2 * 1.25) < 1 && Math.abs(fell - mxMayor / 5) < 1 && up.maxPopulation === G.logic.popMax(pc)
            && js.includes('["Current",_e(ke(o.curPopulation))],["Limit",_e(ke(o.maxPopulation))],["Labour force",') && js.includes('["Growth / h",vn(ke(o.populationGrowth))]'),
            `the population tooltip shows current, limit, labour force, idle and growth an hour (${up.populationGrowth} below where it settles, ${down.populationGrowth} above, ${flat.populationGrowth} there); from 0 the population grows by half the limit an hour, to it in 2 hours (${grown.map(Math.round).join(', ')} of ${mx} after 0.5, 1, 2 and 3), and falls by a fifth of it an hour, 25% faster with a 257 politics mayor, whose limit is 25% higher too (${mxMayor} for ${mx}; ${Math.round(fast)} in the first hour)`);
        }
        { // Hero stats to 2 decimal places (Fox, Dec 1 2026: the hero window showed Attack 115.5399999999): the client's sum
          // of base and gear (ja) rounds to 2 places; with a buff it was already whole points.
          const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
          const src = js.match(/function ja\(e,n,s\)\{[^}]*\}/)?.[0], ja = src && new Function(src + '; return ja;')();
          ok(ja && ja(100, 15.54, 0) === 115.54 && ja(100, 15.54) === 115.54 && ja(0.1, 0.2, 0) === 0.3 && ja(100, 15.54, 10) === 127 && ja(80, 0, 0) === 80,
            `hero stats show to 2 decimal places (100 + 15.54 gear: ${ja && ja(100, 15.54, 0)}; with a 10% buff ${ja && ja(100, 15.54, 10)})`);
        }
        // Changing a map tile (Fox, Dec 1 2026: "in the map tab of the dev console I want to be able to change what type
        // and level a valley is, or be able to change it to an npc city and select the level").
        {
          const { VALLEY_RES } = require('../src/game/armies'), hc = [...world.historicEntries()][0][0];
          const owner = city0, { x: ox, y: oy } = world.xy(owner.fieldId);
          let free = null;
          for (let r = 2; r < 40 && !free; r++) for (let dx = -r; dx <= r && !free; dx++){ const id = world.idOf(ox + dx, oy + r), t = world.tileAt(G.store, id); if (VALLEY_RES[t.type] && !G.db.tiles[id] && !G.db.npc?.[id]) free = { id, t }; }
          const fx = world.xy(free.id).x, fy = world.xy(free.id).y, natural = world.terrain(G.db.seed, free.id);
          const tab = String((await get('/admin?view=map')).body);
          const made = await postAdmin({ t: G.adminToken, action: 'tileedit', x: String(fx), y: String(fy), kind: 'npc', level: '7' });
          const asNpc = world.tileAt(G.store, free.id), npcSt = G.npc.state(G.db, asNpc, G.now());
          const toHill = G.editTile(fx, fy, 'hill', 9), hill = world.tileAt(G.store, free.id), tomorrow = world.tileAt(G.store, free.id, G.now() + 86400000);
          // a lord holds it as a valley, gives it up: it's still the changed hill; the admin changes it again: he loses it
          G.armies.capture(owner, hill, G.now()); const held = world.tileAt(G.store, free.id), gaveUp = G.armies.giveUp(owner, free.id), after = world.tileAt(G.store, free.id);
          G.armies.capture(owner, after, G.now()); const taken = G.editTile(fx, fy, 'lake', 3), lake = world.tileAt(G.store, free.id);
          const refused = [G.editTile(ox, oy, 'forest', 1), G.editTile(world.xy(hc).x, world.xy(hc).y, 'forest', 1), G.editTile(fx, fy, 'volcano', 1), G.editTile(fx, fy, 'forest', 11), G.editTile(900, 1, 'forest', 1)];
          const arm = G.armies.list(); arm[9876543] = { id: 9876543, playerId: owner.playerId, castleId: owner.id, from: owner.fieldId, target: free.id, direction: 1, mission: 5, troops: { militia: 1 }, startTime: G.now(), reachTime: G.now() + 1e6 };
          const marching = G.editTile(fx, fy, 'flat', 2); delete arm[9876543];
          const tab2 = String((await get(`/admin?view=map`)).body);
          const undo = await postAdmin({ t: G.adminToken, action: 'tileedit', x: String(fx), y: String(fy), kind: 'natural', level: '' }), back = world.tileAt(G.store, free.id);
          ok(/Change a tile/.test(tab) && made.status === 303 && /is now an NPC city of level 7/.test(new URLSearchParams(made.location.split('?')[1]).get('note')) && asNpc.type === world.T.NPC && asNpc.level === 7 && npcSt.loyalty > 0
            && toHill[0] && hill.type === world.T.HILL && hill.level === 9 && tomorrow.level === 9 && held.ownerCastle === owner.id && held.level === 9 && !Array.isArray(gaveUp) && after.type === world.T.HILL && after.level === 9 && !after.ownerCastle
            && taken[0] && /has lost it/.test(taken[1]) && lake.type === world.T.LAKE && lake.level === 3 && !owner.valleys.includes(free.id)
            && refused.every(r => r[0] === false) && /city stands/.test(refused[0][1]) && /Historic City/.test(refused[1][1]) && marching[0] === false && /on its way/.test(marching[1])
            && /<td class="nw">\d+,\d+<\/td><td>Lake 3<\/td>/.test(tab2) && undo.status === 303 && back.type === natural.type && !G.db.tileEdits[free.id] && !G.db.tiles[free.id]
            && G.security.db.audit.some(x => x.action === 'changed the map tile'),
            `the admin page's Map tab changes a tile's type and level (an NPC city of level 7, a level 9 hill that stays 9 the next day and after a lord gives it up, a lake its holder loses) and undoes it; not a city, a Historic City, a tile an army is marching to, or a bad type or level`);
        }
        // Restart lord and Delete account (Fox, Nov 28 2026: "how can I delete someone's account so they can restart?"
        // ... "do both"). Leaver hosts an alliance with Stayer, has an army marching at Stayer, a war with him, a web
        // market offer and a gift already had.
        const mk = name => { const ac = { name, createdAt: G.now(), playerId: null }; G.db.accounts[name.toLowerCase()] = ac; const lp = G.createPlayer(ac); return { ac, p: lp, c: G.castlesOf(lp)[0] }; };
        const L = mk('Leaver'), St = mk('Stayer'), now0 = G.now();
        L.c.buildings[20] = { typeId: 28, level: 2, status: 0, startTime: 0, endTime: 0 }; L.c.res.gold = 50000;
        const al = G.alliances.create(L.p, L.c, 'Leavers', now0).alliance; G.alliances.enter(al, St.p);
        const arm = G.armies.list(); arm[987654] = { id: 987654, playerId: L.p.id, castleId: L.c.id, from: L.c.fieldId, target: St.c.fieldId, direction: 1, mission: 5, troops: { militia: 10 }, startTime: now0, reachTime: now0 + 3600000 };
        G.war.list().wtest = { id: 'wtest', from: L.p.id, to: St.p.id, declaredAt: now0 };
        const wm = (G.db.webMarket ??= { seq: 0, offers: [], shipments: [] }); wm.offers.push({ id: 424242, playerId: L.p.id, castleId: L.c.id, giveResource: 'food', giveAmount: 10, wantResource: 'gold', wantAmount: 1, filledGive: 0, filledWant: 0 });
        L.p.gifts = [77];
        const field = L.c.fieldId, oldId = L.p.id;
        const rs = await postAdmin({ t: G.adminToken, action: 'restartlord', name: 'Leaver' });
        const acc = G.db.accounts.leaver, tile = world.tileAt(G.store, field);
        const restarted = { redirect: rs.status === 303, account: !!acc && acc.playerId === null, gone: !G.db.players[oldId] && !G.db.castles[L.c.id], tile: tile.type === world.T.NPC,
          army: !arm[987654], war: !G.war.list().wtest, offer: !wm.offers.some(o => o.id === 424242), host: G.alliances.of(St.p) === al && St.p.allianceLevel === 4 && !al.members.includes(oldId),
          carry: acc?.carry?.gifts?.[0] === 77, audit: S.db.audit.some(x => x.action === 'restarted the lord of' && x.target === 'Leaver') };
        const again = G.createPlayer(acc);
        restarted.fresh = again.id !== oldId && G.castlesOf(again).length === 1 && again.gifts?.[0] === 77 && acc.playerId === again.id;
        ok(Object.values(restarted).every(Boolean), 'Restart lord removes the lord (his city a barbarian city, his army, war and market offer gone, the next in rank Host), keeps the account, and its next sign-in founds a new lord that keeps the gifts he had'
          + (Object.values(restarted).every(Boolean) ? '' : ' ' + JSON.stringify(restarted)));
        // Delete account: only with the name typed, never a banned account; then the account and its sign-ins are gone.
        G.db.sessions ??= {}; G.db.sessions.testsess = { account: 'leaver', at: now0 };
        const nf = G.castlesOf(again)[0].fieldId;
        const noName = await postAdmin({ t: G.adminToken, action: 'deleteaccount', name: 'Leaver', confirm: 'nope' }), keptNoName = !!G.db.accounts.leaver;
        S.ban(acc, null, 'test', G.now());
        const whileBanned = await postAdmin({ t: G.adminToken, action: 'deleteaccount', name: 'Leaver', confirm: 'Leaver' });
        const keptBanned = !!G.db.accounts.leaver; S.unban(acc);
        const del = await postAdmin({ t: G.adminToken, action: 'deleteaccount', name: 'Leaver', confirm: 'leaver' });
        const deleted = { refusedName: keptNoName && /Type the account name/.test(new URLSearchParams((noName.location || '').split('?')[1] || '').get('note') || ''), refusedBan: keptBanned,
          gone: !G.db.accounts.leaver && !G.db.players[again.id] && !G.db.sessions.testsess && world.tileAt(G.store, nf).type === world.T.NPC, toList: /view=accounts/.test(del.location || ''),
          audit: S.db.audit.some(x => x.action === 'deleted the account' && x.target === 'Leaver'), stayer: !!G.db.players[St.p.id] };
        ok(Object.values(deleted).every(Boolean), 'Delete account needs the name typed and refuses a banned account; it removes the lord, the account and its sign-ins'
          + (Object.values(deleted).every(Boolean) ? '' : ' ' + JSON.stringify(deleted)));
        G.alliances.quit(St.p, G.now());
      }
      {
        // The banner from the admin page: saved in the world, served at /welcome (and /welcome.js) at once; a bad link
        // is refused; "Use config.json's" goes back. The game page loads /welcome, which the service worker never keeps.
        const run = js => { const w = {}; new Function('window', js)(w); return w; };
        const before = run((await get('/welcome')).body.toString());
        const set = await postAdmin({ t: G.adminToken, action: 'banner', text: 'Season 1 has begun! Discord:', link: 'https://discord.gg/abc123' });
        const after = run((await get('/welcome')).body.toString()), afterJs = run((await get('/welcome.js')).body.toString());
        const bad = await postAdmin({ t: G.adminToken, action: 'banner', text: 'x', link: 'javascript:alert(1)' }), keptLink = G.banner().link;
        const shown = (await get('/admin')).body.toString();
        const back = await postAdmin({ t: G.adminToken, action: 'banner', default: '1' });
        const again = run((await get('/welcome')).body.toString()), sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
        const parts = { set: set.status === 303 && after.AOW_WELCOME === 'Season 1 has begun! Discord: ' && after.AOW_LINK === 'https://discord.gg/abc123' && afterJs.AOW_LINK === after.AOW_LINK,
          bad: /must start with https/.test(decodeURIComponent(bad.location || '').replace(/\+/g, ' ')) && keptLink === 'https://discord.gg/abc123',
          shown: /<h2>Banner<\/h2>/.test(shown) && shown.includes('https://discord.gg/abc123'), audit: S.db.audit.some(x => x.action === 'set the banner to'),
          back: back.status === 303 && again.AOW_LINK === before.AOW_LINK && !G.db.banner, sw: /pathname === '\/welcome\.js'\) return/.test(sw) };
        ok(Object.values(parts).every(Boolean), 'the admin page sets the banner and its link (saved, served at once, a bad link refused, back to config.json\'s); the offline cache never keeps it'
          + (Object.values(parts).every(Boolean) ? '' : ` (off: ${Object.keys(parts).filter(k => !parts[k]).join(', ')})`));
      }
      // The WebSocket handshake: a browser without an id gets one; the address comes from the tunnel's header.
      const hand = cookie => new Promise(resolve => {
        const sk = net.connect(PORTS.httpPort, '127.0.0.1', () => sk.write(`GET /json HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nCF-Connecting-IP: 198.51.100.99\r\n${cookie ? `Cookie: aow_d=${cookie}\r\n` : ''}\r\n`));
        let head = '', sent = false;
        sk.on('data', d => { head += d.toString('latin1'); if (!sent && head.includes('\r\n\r\n')){ sent = true;
          const set = (head.match(/Set-Cookie: aow_d=([0-9a-f]{32})/) || [])[1] || null;
          const json = JSON.stringify({ cmd: 'auth.register', data: { username: 'SecTunnel' + (cookie ? 'B' : 'A'), email: `sectunnel${cookie ? 'b' : 'a'}@example.test`, password: 'secret12' } }), pl = Buffer.from(json), mask = crypto.randomBytes(4);
          const frame = Buffer.concat([Buffer.from([0x81, 0x80 | pl.length]), mask, Buffer.from(pl.map((b, i) => b ^ mask[i % 4]))]);
          sk.write(frame); setTimeout(() => { sk.destroy(); resolve(set); }, 300);
        } });
      });
      const given = await hand(null), kept = await hand(given || DEV2);
      const tunnelA = G.db.accounts.sectunnela, tunnelB = G.db.accounts.sectunnelb;
      ok(/^[0-9a-f]{32}$/.test(given || '') && kept === null && tunnelA?.seen?.ips['198.51.100.99'] && tunnelA.seen.devices[given] && !tunnelB,
        'the game\'s WebSocket gives a browser without one its id (Set-Cookie), the address comes from the Cloudflare Tunnel\'s header, and the same browser can\'t sign up a second account');
      // (Nov 28 2026, security review) A /json message over 1 MB, however many pieces it comes in, closes the
      // connection (it used to be gathered without limit); one network (an IPv6 /64) holds 30 connections at once.
      {
        const open = ip => new Promise(resolve => {
          const sk = net.connect(PORTS.httpPort, '127.0.0.1', () => sk.write(`GET /json HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nCF-Connecting-IP: ${ip}\r\n\r\n`));
          let head = '', done = false; const end = status => { if (!done){ done = true; resolve({ sk, status }); } };
          sk.on('data', d => { head += d.toString('latin1'); if (head.includes('\r\n\r\n')) end(head.split(' ')[1]); });
          sk.on('error', () => {}); sk.on('close', () => end('closed'));
        });
        const frameOf = (fin, op, payload) => { const mask = crypto.randomBytes(4), n = payload.length;
          const head = n < 126 ? Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | n]) : Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | 126, n >> 8, n & 255]);
          return Buffer.concat([head, mask, Buffer.from(payload.map((x, i) => x ^ mask[i % 4]))]); };
        const big = await open('192.0.2.40'), closed = new Promise(r => big.sk.on('close', () => r(true))), chunk = Buffer.alloc(60000, 0x20);
        big.sk.write(frameOf(false, 1, chunk)); for (let i = 0; i < 20; i++) big.sk.write(frameOf(false, 0, chunk));
        const wasClosed = await Promise.race([closed, new Promise(r => setTimeout(() => r(false), 3000))]);
        const socks = []; for (let i = 0; i < 31; i++) socks.push(await open('2001:db8:77:88::' + (i + 1).toString(16)));
        const statuses = socks.map(x => x.status); for (const x of socks) x.sk.destroy();
        await new Promise(r => setTimeout(r, 200));
        const again = await open('2001:db8:77:88::99'); again.sk.destroy();
        ok(wasClosed && statuses.slice(0, 30).every(x => x === '101') && statuses[30] === '429' && again.status === '101',
          `a /json message sent as pieces past 1 MB closes the connection; one network holds 30 connections at once (the 31st: ${statuses[30]}), and can connect again once some close`);
      }
    }
    {
      // Age of War: the web client's chat. It shows only what the server sends, its own lines included.
      const open = async () => {
        const ws = new WebSocket(`ws://127.0.0.1:${PORTS.httpPort}/json`), waiting = new Map(), pushes = [];
        let seq = 0;
        ws.onmessage = e => { const m = JSON.parse(e.data), w = waiting.get(m.data?.packageId); if (w){ waiting.delete(m.data.packageId); w(m); } else pushes.push(m); };
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
        const call = (cmd, data = {}) => new Promise(res => { const id = ++seq; waiting.set(id, res); ws.send(JSON.stringify({ cmd, data: { ...data, packageId: id } })); setTimeout(() => { if (waiting.delete(id)) res({ cmd, data: { ok: 'timeout' } }); }, 4000); });
        const heard = (cmd, pred) => pushes.filter(m => m.cmd === cmd && pred(m.data));
        return { ws, call, pushes, heard };
      };
      const A = await open(), B = await open();
      await A.call('auth.register', { username: 'Chatter', email: 'chatter@example.test', password: 'secret12' });
      await B.call('auth.register', { username: 'Listener', email: 'listener@example.test', password: 'secret12' });
      const la = await A.call('auth.login', { username: 'Chatter', password: 'secret12' }), lb = await B.call('auth.login', { username: 'Listener', password: 'secret12' });
      const pb = srv.game.db.players[srv.game.db.accounts.listener.playerId];
      ok(la.data.player.name === 'Chatter' && lb.data.player.name === pb.name && lb.data.player.id === pb.id && lb.data.player.playerId === pb.id,
        'the web sign-in reply has the lord\'s id and name on top (the chat tells its own lines by them)');
      const said = 'a < b & "c"';
      const w = await A.call('common.worldChat', { msg: said, languageType: '' });
      await sleep(150);
      const toA = A.heard('server.ChannelChatMsg', d => d.msg === said), toB = B.heard('server.ChannelChatMsg', d => d.msg === said);
      ok(w.data.ok === 1 && srv.game.war.beginner(pb, srv.game.now()) && toA.length === 1 && toB.length === 1 && toB[0].data.channel === 'world'
        && toB[0].data.fromUser === la.data.player.name && Number.isFinite(toB[0].data.time) && !B.heard('server.WorldChatMsg', () => true).length,
        'web World chat: a new lord talks without a Speaker; everyone, the sender too, gets it as server.ChannelChatMsg in plain text');
      const wh = await A.call('common.privateChat', { targetName: pb.name, msg: 'psst' });
      await sleep(150);
      const whA = A.heard('server.PrivateChatMessage', d => d.msg === 'psst'), whB = B.heard('server.PrivateChatMessage', d => d.msg === 'psst');
      ok(wh.data.ok === 1 && whA.length === 1 && whB.length === 1 && whA[0].data.fromUser === 'Chatter' && whA[0].data.toUser === pb.name && whB[0].data.fromUser === 'Chatter',
        'a web whisper reaches the lord, and the sender gets his copy with toUser (it shows as "To ...")');
      const nobody = await A.call('common.privateChat', { targetName: 'Nobody Here', msg: 'x' }), lone = await A.call('common.allianceChat', { msg: 'hi', languageType: '' });
      await sleep(150);
      const noteW = A.heard('server.ChannelChatMsg', d => /^\(Not sent: There is no lord called Nobody Here/.test(d.msg) && !d.fromUser);
      const noteA = A.heard('server.AllianceChatMsg', d => /^\(Not sent: You are not in an alliance/.test(d.msg));
      ok(nobody.data.ok < 0 && lone.data.ok < 0 && noteW.length === 1 && noteA.length === 1 && !A.heard('server.ChannelChatMsg', d => /alliance/.test(d.msg)).length
        && !B.heard('server.ChannelChatMsg', d => /Not sent/.test(d.msg)).length,
        'a refused web chat line comes back to its sender only, as a "(Not sent: ...)" line in the tab he wrote in');
      const C = await open();
      await C.call('auth.login', { username: 'Listener', password: 'secret12' });
      const before = C.heard('server.ChannelChatMsg', d => d.msg === said).length;
      await C.call('common.step', { clientTime: Date.now() }); await C.call('common.step', { clientTime: Date.now() });
      await sleep(150);
      const back = C.heard('server.ChannelChatMsg', d => d.msg === said);
      const backWh = C.heard('server.PrivateChatMessage', d => d.msg === 'psst');
      ok(before === 0 && back.length === 1 && back[0].data.fromUser === 'Chatter' && Number.isFinite(back[0].data.time) && backWh.length === 1 && backWh[0].data.fromUser === 'Chatter' && backWh[0].data.time === whB[0].data.time,
        'signing in again brings the recent World lines and his whispers once, after the first heartbeat');
      // 48 hours of it: older lines aren't sent, and go when the next line is kept.
      srv.game.db.chatLog.world.unshift({ fromUser: 'Old', msg: 'two days ago', time: srv.game.now() - 49 * 3600e3 });
      const D = await open();
      await D.call('auth.login', { username: 'Chatter', password: 'secret12' });
      await D.call('common.step', { clientTime: Date.now() }); await sleep(150);
      const oldSent = D.heard('server.ChannelChatMsg', d => d.msg === 'two days ago').length, keptSent = D.heard('server.ChannelChatMsg', d => d.msg === said).length;
      await D.call('common.worldChat', { msg: 'later', languageType: '' });
      ok(oldSent === 0 && keptSent === 1 && !srv.game.db.chatLog.world.some(l => l.msg === 'two days ago') && srv.game.db.chatLog.world.some(l => l.msg === 'later'),
        'the chat history is the last 48 hours: older lines aren\'t sent on signing in, and are dropped when the next line is kept');
      // 1.40.2 (Fox, Jan 1 2027: "Remove the not online message, players could use this for strategic advantage. Make is
      // so whispers stay for 24 hours, even after refreshing client, so if someone is offline gets whispered, they will
      // see it when they log in"): no "not online"; the offline lord gets it when he signs in; a day later it's gone.
      {
        const E = await open();
        await E.call('auth.register', { username: 'Sleeper', email: 'sleeper@example.test', password: 'secret12' });
        const le = await E.call('auth.login', { username: 'Sleeper', password: 'secret12' }); E.ws.close(); await sleep(150);
        const sp = srv.game.db.players[le.data.player.id], offline = !srv.game.online.has(sp.id);
        const toSleeper = await D.call('common.privateChat', { targetName: sp.name, msg: 'are you there?' }); await sleep(150);
        const note = D.heard('server.ChannelChatMsg', d => /Not sent/.test(d.msg) && /online/.test(d.msg)).length, mine = D.heard('server.PrivateChatMessage', d => d.msg === 'are you there?');
        const F = await open();
        await F.call('auth.login', { username: 'Sleeper', password: 'secret12' });
        await F.call('common.step', { clientTime: Date.now() }); await F.call('common.step', { clientTime: Date.now() }); await sleep(150);
        const got = F.heard('server.PrivateChatMessage', d => d.msg === 'are you there?');
        F.ws.close();
        const list = srv.game.db.chatLog['whisper:' + sp.id];
        list.forEach(l => { l.time -= 25 * 3600e3; });
        const G2 = await open();
        await G2.call('auth.login', { username: 'Sleeper', password: 'secret12' });
        await G2.call('common.step', { clientTime: Date.now() }); await sleep(150);
        const stale = G2.heard('server.PrivateChatMessage', () => true).length;
        G2.ws.close();
        ok(offline && toSleeper.data.ok === 1 && note === 0 && mine.length === 1 && mine[0].data.toUser === sp.name && got.length === 1 && got[0].data.fromUser === 'Chatter'
          && stale === 0 && !srv.game.db.chatLog['whisper:' + sp.id],
          'a whisper to a lord who is offline goes through without saying so; he sees it when he signs in, and whispers are kept 24 hours');
      }
      D.ws.close();
      A.ws.close(); B.ws.close(); C.ws.close();
    }
    {
      // Age of War: the Construction timers (castle.buildCommands) and the Cottage limit.
      const G = srv.game, now = G.now();
      const acct = { name: 'Buildy', createdAt: now, playerId: null }; G.db.accounts.buildy = acct;
      const pb = G.createPlayer(acct), city = G.castlesOf(pb)[0];
      const replies = []; const conn = { id: 'build-test', web: true, player: pb, ip: 'test', closed: false, send: (cmd, data) => replies.push({ cmd, data }), close(){} };
      const ask = (cmd, data) => { replies.length = 0; G.handle(conn, cmd, { ...data, castleId: city.id, packageId: 1 }); return replies.find(r => r.cmd === cmd)?.data; };
      for (const k of ['food', 'wood', 'stone', 'iron', 'gold']) city.res[k] = 1e7;
      city.pop = 5000;
      for (const [pos, b] of Object.entries(city.buildings)) if (b.typeId === 1) delete city.buildings[pos];   // (the test lords start with one)
      for (const pos of [12, 13, 14, 15, 16, 17]) city.buildings[pos] = { typeId: 1, level: 1, status: 0, startTime: 0, endTime: 0 };
      const seventh = ask('castle.newBuilding', { positionId: 18, buildingType: 1 });
      delete city.buildings[17];
      const sixth = ask('castle.newBuilding', { positionId: 18, buildingType: 1 });
      const cmds = G.beans.castle(city, pb).buildCommands, b18 = cmds.find(x => x.positionId === 18);
      ok(seventh.ok < 0 && /only 6 Cottages/.test(seventh.errorMsg) && sixth.ok === 1 && cmds.length === 1 && b18 && b18.name === 'Cottage' && b18.level === 1
        && b18.queueType === 1 && b18.startTime <= G.now() && b18.endTime > G.now(),
        'a city can have only 6 Cottages; a building under way is in the city\'s buildCommands (the Construction timers), with the level it\'s going to');
      Object.assign(city.buildings[14], { status: 1, startTime: G.now(), endTime: G.now() + 3600e3 });   // (both builders busy, so that it queues)
      const queued = G.buildQueue.add(city, pb, 1, 1, 19, G.now());
      const farm = G.buildQueue.add(city, pb, 1, 3, 19, G.now());
      ok(Array.isArray(queued) && /only 6 Cottages/.test(queued[1]) && !Array.isArray(farm),
        'the build queue counts Cottages built, under way and queued against the limit too (a Warehouse queues as usual)');
      city.buildQ = []; city.buildings[14].status = 0; city.buildings[13].status = 2; city.buildings[13].startTime = G.now(); city.buildings[13].endTime = G.now() + 60000;
      const down = G.beans.castle(city, pb).buildCommands.find(x => x.positionId === 13);
      ok(down && down.queueType === 2 && down.level === 0, 'a demolition shows as queueType 2, going down a level');
      city.buildings[13].status = 0;
      pb.items = { ...(pb.items || {}), 'consume.2.a': 5 };
      city.buildings[18].endTime = G.now() + 30 * 1000;
      const sped = ask('castle.speedUpBuildCommand', { positionId: 18, itemId: 'free.speed' });
      ok(sped.ok === 1 && sped.castle && !sped.castle.buildCommands.some(x => x.positionId === 18) && city.buildings[18].level === 1 && city.buildings[18].status === 0,
        'a web speed-up that finishes the building answers with the city, the building done and gone from buildCommands (so the speed-up window stops)');
      // Every city has Walls (the web client has no spot to build them on): new cities, and old ones on starting.
      G.rules.startWalls = 1;
      const nc = G.createCastle(pb, { name: 'Walled' }), walls = nc.buildings['-2'];
      delete city.buildings['-2'];
      const given = G.ensureWalls(city), again = G.ensureWalls(city);
      city.buildings['-2'].level = 4; const kept = !G.ensureWalls(city) && city.buildings['-2'].level === 4;
      G.rules.startWalls = 0;
      const fl = ask('fortifications.getFortificationsProduceList', {});
      ok(walls && walls.typeId === 32 && walls.level === 1 && given && !again && city.buildings['-2'].typeId === 32 && kept,
        'with startWalls a new city has level 1 Walls, and a city without Walls gets them (once; built Walls are left alone)');
      ok(fl.ok === 1 && fl.totalSpace === G.forts.space(city) && fl.totalSpace > 0 && fl.usedSpace === G.forts.used(city),
        'the Walls window gets the wall space and what\'s used of it (totalSpace, usedSpace)');
      // Wall defences (Fox, Nov 27 2026): a batch is finished one at a time as troops are; the queue sends the batch's
      // start so the window counts it down (it said "Waiting"); a cancel pays back what's still to come; the list
      // gives each defence's wall space (as population), so the window's Max stops at the room left, queue counted.
      {
        const F = G.forts, t0 = G.now(), q = F.queue(city), qWas = q.splice(0), fortsWas = { ...(city.forts || {}) }, resWas = { ...city.res };
        const wallsWas = city.buildings['-2'].level; city.buildings['-2'].level = Math.max(3, wallsWas);
        for (const k of ['food', 'wood', 'stone', 'iron']) city.res[k] = 1e8;
        const trap = G.data.forts[14], r1 = F.produce(city, pb, 14, 10, t0), r2 = F.produce(city, pb, 14, 4, t0), used = F.used(city);
        const per = (q[0].endTime - q[0].startTime) / 10, bean0 = F.queueBeans(city)[0].allProduceQueue, trap0 = city.forts.trap || 0;
        F.completeDue(city, t0 + per * 3.5);
        const after3 = (city.forts.trap || 0) - trap0, bean1 = F.queueBeans(city)[0].allProduceQueue[0], next = F.nextDue(city);
        const food0 = city.res.food; F.cancel(city, q[0].queueId, t0 + per * 3.5); const back = city.res.food - food0;
        const start2 = q[0].startTime, end2 = q[0].endTime; F.completeDue(city, end2);
        const got = (city.forts.trap || 0) - trap0, listed = ask('fortifications.getFortificationsProduceList', {});
        const pr = () => (pb.prestige || 0) + (pb.trainPrestige || 0), pr0 = pr();
        for (let i = 0; i < 10; i++) F.onDone(city, 14, 1);
        const raw = G.quests.prestigeFor(trap, 10), want = G.rules.prestige?.byTownHalls !== false ? raw / G.quests.townHalls(pb) : raw, gained = pr() - pr0;
        G.rules.fortsOneByOne = false; F.produce(city, pb, 14, 5, t0); const allAtEnd = !F.completeDue(city, q[0].endTime - 1) && F.completeDue(city, q[0].endTime) && city.forts.trap - trap0 === got + 5; G.rules.fortsOneByOne = true;
        q.splice(0, q.length, ...qWas); city.forts = fortsWas; Object.assign(city.res, resWas); city.buildings['-2'].level = wallsWas;
        const parts = { queued: r1 === null && r2 === null && used >= 14 * trap.space,
          timer: bean0[0].startTime === t0 && bean0[0].endTime === t0 + per * 10 && bean0[0].costTime === per * 10 / 1000 && bean0[0].total === 10 && bean0[1].startTime === 0 && bean0[1].endTime === 0,
          oneByOne: after3 === 3 && bean1.num === 7 && bean1.total === 10 && bean1.startTime === t0 && Math.abs(next - (t0 + per * 4)) < 2,
          cancel: back === Math.floor(trap.food * 10 * 0.7) && start2 === t0 + per * 3.5 && got === 7,
          space: listed.fortList.find(f => f.typeId === 14).conditionBean.population === trap.space && listed.fortList.find(f => f.typeId === 15).conditionBean.population === G.data.forts[15].space,
          prestige: Math.abs(gained - want) < 1e-6, allAtEnd };
        ok(Object.values(parts).every(Boolean), `wall defences are finished one at a time (3 of 10 by 3.5 units' time, the next due at the 4th), the queue has the batch's start and end so the Walls window counts it down, a cancel pays back what's still to come (7 of 10), the list gives each defence's wall space, and prestige keeps its fractions ${JSON.stringify(parts)}`);
      }
      // Auto-heal and the city gate (Fox, Nov 27 2026: both turned back on when their window was reopened): the replies
      // carry the setting as saved, which the client keeps; Broken Gates' lock refuses a change.
      {
        const healWas = pb.autoHeal, goWas = city.goOut;
        const h1 = ask('common.setAutoHeal', { autoHeal: true }), h0 = ask('common.setAutoHeal', { autoHeal: false });
        const g0 = ask('army.setArmyGoOut', { isArmyGoOut: false }), bean0 = G.beans.castle(city, pb).goOutForBattle, g1 = ask('army.setArmyGoOut', { isArmyGoOut: true });
        city.charms = city.charms || {}; city.charms.gateLock = { open: true, until: G.now() + 60000 };
        const locked = ask('army.setArmyGoOut', { isArmyGoOut: false }); delete city.charms.gateLock;
        pb.autoHeal = healWas; city.goOut = goWas;
        ok(h1.ok === 1 && h1.autoHeal === true && h0.ok === 1 && h0.autoHeal === false && g0.ok === 1 && g0.goOutForBattle === false && bean0 === false && g1.goOutForBattle === true && locked.ok < 0 && /Broken Gates/.test(locked.errorMsg),
          'turning auto-heal or the city gate off answers with the setting as saved (off), the city says the gate is shut, and Broken Gates\' lock refuses a change');
      }
      // Pay with Gold: the Guidelines' coin price for the time left, times the shop's gold per coin.
      const cities = G.castlesOf(pb);
      for (const x of cities) x.res.gold = 0;
      pb.boundGold = 0; city.res.gold = 2e6; nc.res.gold = 1e6;
      Object.assign(city.buildings[18], { status: 1, startTime: G.now(), endTime: G.now() + 55 * 60e3 });
      const price = G.goldToFinish(55 * 60e3);
      const paid = ask('castle.speedUpBuildCommand', { positionId: 18, itemId: 'gold.speed' });
      const spent = 2e6 - Math.floor(city.res.gold);
      ok(paid.ok === 1 && city.buildings[18].status === 0 && city.buildings[18].level === 2 && price === 100000 && Math.abs(spent - price) <= 10000 && Math.floor(nc.res.gold) >= 1e6 && nc.res.gold < 1e6 + 1000,
        `Pay with Gold finishes the building for the Guidelines' price in gold (55 minutes: 10 coins, ${price.toLocaleString('en-US')} gold), from the city doing the work (spent ${spent})`);
      Object.assign(city.buildings[18], { status: 1, startTime: G.now(), endTime: G.now() + 55 * 60e3 });
      for (const x of cities) x.res.gold = 0; city.res.gold = 500;
      const poor = ask('castle.speedUpBuildCommand', { positionId: 18, itemId: 'gold.speed' });
      ok(poor.ok < 0 && /costs 100,000 gold; your cities have 500/.test(poor.errorMsg) && city.buildings[18].status === 1 && Math.floor(city.res.gold) === 500,
        'without the gold it\'s refused, and nothing is spent or finished');
      // Fox (Nov 24 2026): Pay with Gold costs the shop price of the most efficient Guidelines that would finish it,
      // whatever the lord owns (Instant Complete uses only his own items): 2h14m left is one Intermediate Guidelines,
      // 200,000 gold, even with 20 Beginner Guidelines on hand (which stay); 3h05m is Intermediate + Primary,
      // 300,000 (the old price, the biggest that fits and Beginners for the rest, was 350,000).
      {
        const itemsWas = pb.items; pb.items = { ...(pb.items || {}), 'consume.2.a': 20 };
        for (const x of cities) x.res.gold = 0; city.res.gold = 2e6;
        const left = (2 * 60 + 14) * 60e3, long = (3 * 60 + 5) * 60e3;
        Object.assign(city.buildings[18], { status: 1, startTime: G.now(), endTime: G.now() + left });
        const want = G.goldToFinish(left), plan = G.items.finishPlan(long), wantLong = G.goldToFinish(long);
        const paid2 = ask('castle.speedUpBuildCommand', { positionId: 18, itemId: 'gold.speed' }), spent2 = 2e6 - Math.floor(city.res.gold);
        ok(want === 200000 && wantLong === 300000 && plan.used['consume.2.b.1'] === 1 && plan.used['consume.2.b'] === 1 && G.items.coinsFor(long) === 35
          && paid2.ok === 1 && city.buildings[18].status === 0 && Math.abs(spent2 - 200000) <= 5000 && pb.items['consume.2.a'] === 20,
          `Pay with Gold costs the cheapest Guidelines that finish it, whatever the lord owns (2h14m: ${want.toLocaleString('en-US')}, paid ${spent2.toLocaleString('en-US')}; 3h05m: ${wantLong.toLocaleString('en-US')}, Intermediate + Primary)`);
        pb.items = itemsWas;
      }
      city.buildings[18].status = 0;
      { // Troops in training aren't finished with gold (Fox, Dec 1 2026: "Troop que's should not be able to be finished
        // with gold like buildings can"; rules.webShop.goldFinishOff), and the web client shows no Pay with Gold for them.
        const pos = [...Array(32).keys()].find(i => !city.buildings[i]); city.buildings[pos] = { typeId: 2, level: 5, status: 0, startTime: 0, endTime: 0 };
        for (const k of ['food', 'wood', 'stone', 'iron']) city.res[k] = 1e9; city.pop = Math.max(city.pop, 5000);
        for (const x of cities) x.res.gold = 0; city.res.gold = 2e6;
        const made = G.troops.produce(city, pb, pos, 3, 200, G.now(), false), item = G.troops.queues(city)[pos]?.[0];
        if (item) item.endTime = G.now() + 3 * 3600e3;
        const tr = ask('troop.accTroopProduce', { positionId: pos, queueId: item?.queueId, itemId: 'gold.speed' });
        const welcome = String((await get('/welcome')).body);
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(!made && item && tr?.ok < 0 && /Troops in training can only be sped up with Napoleon's Diary/.test(tr.errorMsg) && Math.floor(city.res.gold) === 2e6 && item.endTime > G.now() + 3600e3
          && /window\.AOW_GOLD_FINISH_OFF=\["troop","fort"\]/.test(welcome) && js.includes('!(Array.isArray(window.AOW_GOLD_FINISH_OFF)&&window.AOW_GOLD_FINISH_OFF.includes(e))?aowGoldFor($,aowNF):0'),
          `troops in training can't be finished with gold ("${tr?.errorMsg}"), nothing is spent, and the speed-up window offers no Pay with Gold for them`);
        G.troops.queues(city)[pos] = []; delete city.buildings[pos];
      }
      { // Wall defenses take only Archimedes' Note and troops in training only Napoleon's Diary, 30% once a batch, and
        // neither is finished at once (Fox, Dec 3 2026: "Walls should only be able to be sped up by the Archimedes note,
        // and should not be able to be instantly finished. Similar to how troop ques can only be sped up by Napolian's
        // Diary and can't be instantly finished."): no free finish under 5 minutes, no coins, gold or Guidelines. The
        // web client's speed-up window offers neither Free nor Pay with Gold for them.
        // (the city's gold, give or take what its taxes bring in meanwhile: it was a flake, 2,000,001.12)
        for (const x of cities) x.res.gold = 0; city.res.gold = 2e6;
        pb.coins = 1000; G.items.add(pb, 'consume.2.a', 2); G.items.add(pb, 'player.fort.1.c', 2); G.items.add(pb, 'player.troop.1.b', 2);
        const had = id => pb.items[id] || 0, h0 = { g: had('consume.2.a'), n: had('player.fort.1.c'), d: had('player.troop.1.b') };
        city.fortSeq = (city.fortSeq || 0) + 1;
        const fq = G.forts.queue(city), now = G.now(), it = { queueId: city.fortSeq, type: 14, num: 10, total: 10, costTime: 600, began: now - 420e3, startTime: now - 420e3, endTime: now + 180e3, cost: { food: 0, wood: 0, stone: 0, iron: 0 } };
        fq.unshift(it);
        const fNo = ['free.speed', 'gold.speed', 'coins.speed', 'consume.2.a'].map(id => ask('fortifications.accTroopProduce', { queueId: it.queueId, itemId: id }));
        const leftF = it.endTime - G.now(), note = ask('fortifications.accTroopProduce', { queueId: it.queueId, itemId: 'player.fort.1.c' }), cut = (it.endTime - G.now()) / leftF;
        const again = ask('fortifications.accTroopProduce', { queueId: it.queueId, itemId: 'player.fort.1.c' });
        const pos = [...Array(32).keys()].find(i => !city.buildings[i]); city.buildings[pos] = { typeId: 2, level: 5, status: 0, startTime: 0, endTime: 0 };
        for (const k of ['food', 'wood', 'stone', 'iron']) city.res[k] = 1e9; city.pop = Math.max(city.pop, 5000);
        G.troops.produce(city, pb, pos, 3, 200, G.now(), false); const ti = G.troops.queues(city)[pos]?.[0]; if (ti) ti.endTime = G.now() + 120e3;
        const tNo = ['free.speed', 'coins.speed', 'consume.2.a'].map(id => ask('troop.accTroopProduce', { positionId: pos, queueId: ti?.queueId, itemId: id }));
        const diary = ask('troop.accTroopProduce', { positionId: pos, queueId: ti?.queueId, itemId: 'player.troop.1.b' }), diary2 = ask('troop.accTroopProduce', { positionId: pos, queueId: ti?.queueId, itemId: 'player.troop.1.b' });
        const welcome = String((await get('/welcome')).body);
        const checks = { fNo: fNo.every(r => r?.ok < 0 && /only be sped up with Archimedes' Note/.test(r.errorMsg)), note: note?.ok === 1 && Math.abs(cut - 0.7) < 0.01, again: again?.ok < 0 && /already sped up this batch/.test(again.errorMsg),
          tNo: tNo.every(r => r?.ok < 0 && /only be sped up with Napoleon's Diary/.test(r.errorMsg)), diary: diary?.ok === 1 && diary2?.ok < 0 && /already sped up this batch/.test(diary2.errorMsg),
          spent: had('player.fort.1.c') === h0.n - 1 && had('player.troop.1.b') === h0.d - 1 && had('consume.2.a') === h0.g && pb.coins === 1000 && Math.abs(city.res.gold - 2e6) < 100 && fq.includes(it),
          client: /window\.AOW_FREE_SPEED_OFF=\["troop","fort"\]/.test(welcome) && /window\.AOW_GOLD_FINISH_OFF=\["troop","fort"\]/.test(welcome) };
        const bad = Object.keys(checks).filter(k => !checks[k]);
        if (!checks.spent) bad.push(JSON.stringify({ notes: [had('player.fort.1.c'), h0.n - 1], diaries: [had('player.troop.1.b'), h0.d - 1], guidelines: [had('consume.2.a'), h0.g], coins: pb.coins, gold: city.res.gold, queued: fq.includes(it) }));
        ok(!bad.length, `wall defenses take only Archimedes' Note ("${fNo[0]?.errorMsg}") and troops only Napoleon's Diary, 30% once a batch ("${again?.errorMsg}"); no free finish, coins, gold or Guidelines, and nothing else is spent${bad.length ? ': ' + bad.join(', ') + ' ' + JSON.stringify({ fNo: fNo.map(r => r?.errorMsg), tNo: tNo.map(r => r?.errorMsg), note: note?.errorMsg, cut, diary: diary?.errorMsg, diary2: diary2?.errorMsg }) : ''}`);
        fq.splice(0, fq.length); G.troops.queues(city)[pos] = []; delete city.buildings[pos];
      }
      // Historic Cities carry the client's own introduction for the field window.
      // (A few, Victoria, Anman, Mesa..., have an empty introduction in the client's list too; the window then says
      // the client's own line about attacking it.)
      { const W = require('../src/game/world'), atl = G.mapBean(conn, W.tileAt(srv.store, 0)), all = [...W.historicEntries()], none = all.filter(([, h]) => !h.intro);
        ok(/^Atlantis is a legendary island/.test(atl.description || '') && none.length < all.length / 10 && none.every(([, h]) => G.data.historicIntros[h.name.trim()] === ''),
          `the Historic Cities have their descriptions from the client's list (Atlantis: "${String(atl.description).slice(0, 40)}..."; ${none.length} of ${all.length} have none there either)`); }
      // Heroes level up by themselves (rules.heroAutoLevel), as many levels as the experience covers, with their points.
      { G.rules.heroAutoLevel = true;
        const h = { ...G.heroes.makeHero(5, null, new Set()), id: G.store.id(), status: 0, level: 34, exp: 1101375, points: 0 };
        const lv = G.heroes.autoLevel(h), h2 = { ...h, level: 34, exp: 0, points: 0 }; G.heroes.gainExp(h2, 200000);
        G.rules.heroAutoLevel = false;
        ok(lv === 5 && h.level === 39 && h.points === 5 && h.exp === 1101375 - 973500 && h2.level === 35 && h2.exp === 200000 - 173400 && h2.points === 1,
          `a hero goes up as soon as he has the experience: level 34 with 1,101,375 becomes ${h.level} with ${h.points} points and ${h.exp.toLocaleString('en-US')} left over`); }
      // Fox (Nov 24 2026): the Inn and the Feasting Hall show each stat's level-1 value beside it. An ordinary hero's
      // base is his level-1 stats; the points his level brought are in added (his totals as before).
      { const HL = G.heroes, sum = o => o.pol + o.atk + o.int;
        const offers = Array.from({ length: 40 }, () => HL.makeHero(10, null, new Set()));
        const okSplit = offers.every(o => o.lv1 && sum(o.added) === o.level - 1 && ['pol', 'atk', 'int'].every(k => o.base[k] >= 20 && o.base[k] <= 75));
        const rolls = Array.from({ length: 3000 }, () => HL.makeHero(10, null, new Set()).base).flatMap(o => [o.pol, o.atk, o.int]);
        const old = { name: 'Old', level: 35, base: { pol: 30, atk: 50, int: 25 }, added: { pol: 4, atk: 0, int: 0 }, points: 0 }, before = ['pol', 'atk', 'int'].map(k => HL.total(old, k));
        HL.splitLevelPoints(old, HL.rolledLevel(old));
        const b = HL.bean({ ...offers[0], id: 1, status: 0, loyalty: 70 });
        const hist = { name: 'H', historic: 1, level: 20, base: { pol: 90, atk: 50, int: 60 }, added: { pol: 19, atk: 0, int: 0 }, points: 0 };
        const one = HL.makeHero(1, null, new Set());
        const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(okSplit && HL.rolledLevel({ level: 35, base: { pol: 30, atk: 50, int: 25 } }) === 30 && sum(old.base) === 105 - 29 && ['pol', 'atk', 'int'].map(k => HL.total(old, k)).join() === before.join()
          && b.management - b.managementAdded === offers[0].base.pol && b.power - b.powerAdded === offers[0].base.atk && HL.splitLevelPoints(hist) === hist && hist.base.pol === 90
          && sum(one.added) === one.level - 1 && (js.match(/aowLv1\(/g) || []).length === 7 && Math.min(...rolls) === 20 && Math.max(...rolls) === 75,
          `an ordinary hero's base is his level-1 stats, his level's points in added (a level 35 hero rolled for 30: 29 points moved, totals the same); an Inn hero's base stats are each 20 to 75 (Fox, Nov 29 2026), his level's points on top; historic heroes as they were; the Inn and the Feasting Hall show the level-1 values`); }
      // The Inn restocks a hired hero's place at once (rules.innRestock).
      { G.rules.innRestock = true;
        city.buildings[22] = { typeId: 21, level: 5, status: 0, startTime: 0, endTime: 0 };   // Inn 5
        city.buildings[23] = { typeId: 27, level: 5, status: 0, startTime: 0, endTime: 0 };   // Feasting Hall 5
        city.res.gold = 1e7; delete city.inn;
        const before = G.heroes.innOffers(city, G.now(), G.faces).map(o => o.name), pick = before[1];
        const hired = ask('hero.hireHero', { heroName: pick }), after = G.heroes.innOffers(city, G.now(), G.faces).map(o => o.name);
        G.rules.innRestock = false;
        ok(hired.ok === 1 && before.length === 5 && after.length === 5 && !after.includes(pick) && after[0] === before[0] && after[1] !== pick && G.heroes.list(city).some(h => h.name === pick),
          `hiring from the Inn puts a new hero in the place at once (${pick} hired, ${after[1]} came)`); }
      // A Feasting Hall holds any number of prisoners (rules.prisonersNeedNoSeat): with every seat taken a city still
      // captures a hero, and persuading waits for a free seat.
      { G.rules.prisonersNeedNoSeat = true;
        const was = city.heroes, gold = city.res.gold;
        // (a Feasting Hall seats 3 + its level up to 8, then 13 and 15: Fox, Dec 4 2026; none without one; welcome.js tells
        // the client, whose hall window counts its free slots by it)
        { const at = L => G.heroes.hallSize({ buildings: L ? { 9: { typeId: 27, level: L, status: 0 } } : {} }), table = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(at);
          const win = {}; new Function('window', (await get('/welcome.js')).body.toString())(win);
          const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
          ok(JSON.stringify(table) === '[0,4,5,6,7,8,9,10,11,13,15]' && JSON.stringify(win.AOW_HALL_SEATS) === JSON.stringify(table) && js.includes('const S=Math.max(0,aowHallSeats(b)-f),'),
            `a Feasting Hall seats ${table.slice(1).join(', ')} heroes at levels 1-10, and its window counts free slots by the same table`); }
        const seats = G.heroes.hallSize(city), mk = i => ({ ...G.heroes.makeHero(5, null, new Set()), id: G.store.id(), status: 0, name: 'Seat ' + i });
        city.heroes = Array.from({ length: seats }, (_, i) => mk(i)); city.res.gold = 1e9;
        const full0 = G.heroes.vacancies(city), p1 = G.heroes.seize(city, { name: 'Prisoner One', level: 3 }, () => G.store.id()), p2 = G.heroes.seize(city, { name: 'Prisoner Two', level: 3 }, () => G.store.id());
        const noSeat = ask('hero.tryGetSeizedHero', { heroId: p1?.id });
        city.heroes = city.heroes.filter(h => h.name !== 'Seat 0');
        const yes = ask('hero.tryGetSeizedHero', { heroId: p1?.id }), after = G.heroes.vacancies(city), noHall = G.heroes.canHold({ ...city, buildings: {} });
        G.rules.prisonersNeedNoSeat = false;
        const old = G.heroes.seize(city, { name: 'Prisoner Three', level: 3 }, () => G.store.id());
        city.heroes = was; city.res.gold = gold;
        ok(seats > 0 && full0 === 0 && p1 && p2 && p2.status === 4 && noSeat?.ok < 0 && /free seat/.test(noSeat.errorMsg) && yes?.ok === 1 && p1.status === 0 && after === 0 && !noHall && old === null,
          `a Feasting Hall with all ${seats} seats taken still holds prisoners (two captured); persuading one waits for a free seat ("${noSeat?.errorMsg}"), and a city without a Feasting Hall holds none`); }
      // Age of War sends no report for a hero captured or getting away, an opened item's troops or new city, or
      // reinforcements reaching a city (rules.reports).
      { const was = G.rules.reports; G.rules.reports = { heroCapture: false, itemOpened: false, reinforcements: false, outcomeInTitle: true };
        const n0 = (pb.reports || []).length;
        G.armies.heroReports(pb, { captive: { name: 'Nobody', level: 1 }, heldIn: city }, 'here');
        pb.items['player.box.fbgift.troop.minor'] = 1; const box = ask('shop.useGoods', { itemId: 'player.box.fbgift.troop.minor', num: 1 });
        const n1 = (pb.reports || []).length; G.rules.reports = was;
        G.armies.heroReports(pb, { captive: { name: 'Somebody', level: 1 }, heldIn: city }, 'here');
        ok(box?.ok === 1 && n1 === n0 && (pb.reports || []).length === n0 + 1,
          'no report for a captured hero or for the troops an opened package gives (rules.reports), as before with the reports on'); }
      // Items do what their descriptions say, used the way the web client uses them (Fox, Nov 2026: "test all items").
      { const has = id => pb.items[id] || 0, give = (id, n = 1) => { pb.items[id] = (pb.items[id] || 0) + n; }, use = id => ask('shop.useGoods', { itemId: id, num: 1 });
        const sum = ids => ids.reduce((s, id) => s + has(id), 0), angels = [70, 71, 72].map(n => `player.box.present.money.${n}`), devils = [74, 75, 76, 77].map(n => `player.box.present.money.${n}`);
        give('hero.reset.1.a'); const hw0 = has('hero.reset.1'), hw = use('hero.reset.1.a'), hw1 = has('hero.reset.1');   // (counted now: a box opened below can hold one)
        give('player.box.present.money.108'); give('player.box.present.money.109'); const a0 = sum(angels), d0 = sum(devils);
        const treat = use('player.box.present.money.108'), trick = use('player.box.present.money.109');
        give('consume.key.1'); delete pb.items['player.box.1']; const lonely = use('consume.key.1');
        give('player.box.1'); const opened = use('consume.key.1');
        const r0 = { ...city.res }; give('player.box.online.bonus.2'); const pack = use('player.box.online.bonus.2');
        const got = k => Math.round(city.res[k] - r0[k]);
        give('player.box.present.money.4'); const t0 = has('consume.move.1'), s0 = has('consume.blueprint.1'), bonus = use('player.box.present.money.4');
        delete pb.items['player.key.silver']; give('player.key.birthdaykey.2015'); give('player.box.present.money.212'); const yearKey = use('player.box.present.money.212');
        for (const id of ['player.easter.stoptoopsupkeep', 'player.item.birthdaycake', 'player.chocolate.bunny', 'player.item.memoryofthesun', 'player.christmas.gift']){ give(id); use(id); }
        const live = k => (pb.buffs?.[k] || 0) > G.now(), fast = G.troops.unitSeconds(city, pb, 3), tsb = pb.buffs.TrainSpeedBuff;
        delete pb.buffs.TrainSpeedBuff; const slow = G.troops.unitSeconds(city, pb, 3); pb.buffs.TrainSpeedBuff = tsb;
        G.catchUp(city); city.loyalty = 40; city.complaint = 30; give('player.heart.1.a'); const speech = use('player.heart.1.a');
        // Speech Text works on a city once an hour (Fox, Nov 27 2026): a second at once is refused and kept; an hour on, it works.
        const loy1 = city.loyalty; city.loyalty = 50; give('player.heart.1.a'); const kept0 = has('player.heart.1.a'), speech2 = use('player.heart.1.a'), kept1 = has('player.heart.1.a');
        city.speechReady = G.now() - 1; const speech3 = use('player.heart.1.a'); city.loyalty = loy1;
        G.catchUp(city); city.pop = Math.floor(G.logic.popMax(city) / 4); const pop0 = city.pop; give('player.pop.1.a'); const civil = use('player.pop.1.a');
        give('player.truce.dream'); const dream = use('player.truce.dream');
        give('player.peace.1'); const truce = ask('city.setStopWarState', { itemId: 'player.peace.1', ItemId: 'player.peace.1', password: 'not checked', passWord: 'not checked' });
        const checks = { holyWater: hw?.ok === 1 && hw1 === hw0 + 5, tokens: treat?.ok === 1 && trick?.ok === 1 && sum(angels) === a0 + 1 && sum(devils) === d0 + 1,
          key: lonely?.ok < 0 && /opens a Bronze Lockbox/.test(lonely.errorMsg) && opened?.ok === 1 && !has('player.box.1'),
          resources: pack?.ok === 1 && ['food', 'wood', 'stone', 'iron'].every(k => got(k) === 5000), centsBonus: bonus?.ok === 1 && has('consume.move.1') >= t0 + 1 && has('consume.blueprint.1') >= s0 + 1,
          yearKey: yearKey?.ok === 1 && !has('player.key.birthdaykey.2015'),
          buffs: live('ReduceTroopsUpkeepBuff') && live('TroopReliveBuff') && live('IncFoodProduceBuff') && live('HealBonusBuff') && live('TrainSpeedBuff') && slow > fast,
          city: speech?.ok === 1 && city.loyalty >= 99.9 && !city.complaint && civil?.ok === 1 && city.pop > pop0,
          speechHour: speech2?.ok < 0 && /once an hour/.test(speech2?.errorMsg) && kept1 === kept0 && speech3?.ok === 1 && has('player.heart.1.a') === kept0 - 1,
          truces: dream?.ok === 1 && G.account.inDreamTruce(pb, G.now() + 120000) && truce?.ok === 1 && live('PlayerPeaceBuff') };
        const failed = Object.keys(checks).filter(k => !checks[k]);
        ok(!failed.length,
          (failed.length ? `(failed: ${failed.join(', ')}; ${JSON.stringify({ pack: got('food'), holyWater: [hw?.ok, hw?.errorMsg, hw0, hw1], opened: opened?.errorMsg, yearKey: yearKey?.errorMsg, speech: speech?.errorMsg, civil: civil?.errorMsg, loyalty: city.loyalty, pop: [pop0, city.pop] })}) ` : '') + 'items work from My Items: Holy Water (5 pieces) gives 5 Holy Water, Treat and Trick Tokens an Angel and a Devil item, a Bronze Key opens a Bronze Lockbox (and says so without one), the Resources Package 5,000 of each, Cents Bonus its 11 items, a Birthday Key of another year its chest, Marshmallow Meep, Birthday Cake, Chocolate Bunny, Memory of the Sun and the Christmas Gift their bonuses (training 10% faster), Speech Text and Civil Code their city, a Dream Truce starts now, and a Truce Agreement needs no password'); }
      // The Pioneer Express Teleport moves a city through the web client's Adv City Teleporter window.
      { const acct2 = { name: 'pioneer', createdAt: G.now(), playerId: null }; G.db.accounts.pioneer = acct2;
        const pp = G.createPlayer(acct2), pc = G.castlesOf(pp)[0], rr = [];
        const pconn = { id: 'pioneer', web: true, player: pp, ip: 'test', closed: false, send: (cmd, data) => rr.push({ cmd, data }), close(){} };
        const W = require('../src/game/world'); let spot = null;
        for (let i = 2000; i < 640000 && spot == null; i += 1013){ const t = W.tileAt(srv.store, i); if (t.type === W.T.FLAT && !t.historic && !G.db.tiles[i]) spot = i; }
        pp.items['player.move.castle.1.b'] = 1; G.handle(pconn, 'city.advMoveCastle', { castleId: pc.id, targetId: spot, packageId: 1 });
        const r = rr.find(x => x.cmd === 'city.advMoveCastle')?.data;
        ok(r?.ok === 1 && pc.fieldId === spot && !pp.items['player.move.castle.1.b'] && G.charms.isDevil('player.box.present.money.77.2'),
          'the Pioneer Express Teleport moves a city from the Adv City Teleporter window, and the second Broken Gates is a Devil item like the first'); }
      // Historic heroes without quests (rules.historicHeroes.questFree): the portrait alone captures, and is used up.
      { const HR = G.rules.historicHeroes; HR.questFree = true;
        const [[f1, id1], [f2, id2]] = [...G.hh.byField.entries()].filter(([, id]) => G.hh.state(id)?.status === 'free').slice(0, 2);
        const item1 = G.hh.item(id1); pb.items[item1] = 1; delete pb.items[G.hh.item(id2)];
        const got = G.hh.conquered(f1, pb, t => ({ castle: city, hero: { ...t, id: G.store.id() } }));
        const away = G.hh.conquered(f2, pb, t => ({ castle: city, hero: { ...t, id: G.store.id() } }));
        HR.questFree = false;
        ok(got?.captive && !got.captive.persuadeItem && !pb.items[item1] && G.db.hh[id1].status === 'seized' && !G.hh.quests(pb)[id1]
          && away?.moved && !away.needQuest && away.needPortrait,
          `no hero quests: taking the city with the hero's portrait captures ${got?.hero?.name} and uses the portrait up (persuading then takes only gold); without the portrait the hero gets away`); }
      // A conquered barbarian city keeps six Cottages (rules.npcConquest.layout.keepCottages), the rest empty plots.
      { const L = G.rules.npcConquest.layout, was = L.keepCottages; L.keepCottages = [14, 15, 16, 17, 18, 19];
        const W = require('../src/game/world'); let npc = null;
        for (let id = 1000; npc == null && id < 640000; id += 997){ const t = W.tileAt(srv.store, id); if (t.type === W.T.NPC && !t.historic) npc = t; }
        const lay = G.npc.cityLayout(npc), cot = Object.entries(lay).filter(([, [ty]]) => ty === 1).map(([pos]) => Number(pos)).sort((a, b) => a - b);
        L.keepCottages = was;
        ok(cot.join() === '14,15,16,17,18,19' && !lay[12] && !lay[31] && lay[0] && lay['-1'],
          `a conquered barbarian city has six Cottages, on plots ${cot.join(', ')}, and the other Cottage plots empty`); }
      // Full Demolish: Dynamite on a demolition takes the whole building down (rules.dynamiteFullDemolish).
      { G.rules.dynamiteFullDemolish = true;
        city.buildings[24] = { typeId: 3, level: 6, status: 0, startTime: 0, endTime: 0 };   // a level 6 Warehouse
        pb.items['player.destroy.1.a'] = 1;
        const st = ask('castle.destructBuilding', { positionId: 24 }), dy = ask('castle.speedUpBuildCommand', { positionId: 24, itemId: 'player.destroy.1.a' });
        G.rules.dynamiteFullDemolish = false;
        ok(st.ok === 1 && dy.ok === 1 && !(city.buildings[24]?.level > 0) && !pb.items['player.destroy.1.a'] && !dy.castle.buildings.some(b => b.positionId === 24),
          `Full Demolish: Dynamite takes a level 6 Warehouse down completely (${city.buildings[24] ? 'level ' + city.buildings[24].level : 'gone'})`); }
      // Full Demolish without Dynamite: one is bought with gold (rules.noCents); without the gold the demolition the
      // client started for it is called off and the building stands.
      { G.rules.dynamiteFullDemolish = true; G.rules.noCents = true; G.catchUp(city);   // (no taxes pile up on the gold below)
        city.buildings[24] = { typeId: 3, level: 6, status: 0, startTime: 0, endTime: 0 };
        pb.items['player.destroy.1.a'] = 0; pb.boundGold = 0; for (const x of G.castlesOf(pb)) x.res.gold = 0; city.res.gold = 250000;
        ask('castle.destructBuilding', { positionId: 24 }); const bought = ask('castle.speedUpBuildCommand', { positionId: 24, itemId: 'player.destroy.1.a' });
        const goldLeft = Math.floor(city.res.gold);
        city.buildings[25] = { typeId: 3, level: 4, status: 0, startTime: 0, endTime: 0 }; city.res.gold = 1000;
        ask('castle.destructBuilding', { positionId: 25 }); const poor = ask('castle.speedUpBuildCommand', { positionId: 25, itemId: 'player.destroy.1.a' });
        G.rules.dynamiteFullDemolish = false; G.rules.noCents = false;
        ok(bought.ok === 1 && !(city.buildings[24]?.level > 0) && goldLeft >= 49900 && goldLeft < 50100 && poor.ok < 0 && /Dynamite costs 200,000 gold/.test(poor.errorMsg)
          && city.buildings[25].level === 4 && city.buildings[25].status === 0,
          `Full Demolish without Dynamite buys one for 200,000 gold; without the gold the building is left standing (${poor.errorMsg}; ${JSON.stringify({ bought: bought.ok, err: bought.errorMsg, goldLeft, b24: city.buildings[24], b25: city.buildings[25] })})`);
        delete city.buildings[25]; }
      // Abandoning a city from the web client needs no password (its window asks for a confirmation).
      { const extra = G.castlesOf(pb).find(x => x !== city), n0 = G.castlesOf(pb).length;
        replies.length = 0; G.handle(conn, 'city.giveupCastle', { castleId: extra.id, packageId: 1 });   // (not ask(): it names the first city)
        const gave = replies.find(r => r.cmd === 'city.giveupCastle')?.data;
        ok(gave.ok === 1 && G.castlesOf(pb).length === n0 - 1 && !G.castlesOf(pb).includes(extra) && G.castlesOf(pb).includes(city), 'a web lord abandons a city without a password'); }
      // Officials' XP (rules.mayorExp): 0.1622 x (resources + seconds) for what the lord's cities finish: the General for
      // troops, the Mayor for wall defences (and buildings), the Scientist for research.
      { G.rules.mayorExp = 0.1622; const lvl = G.rules.heroAutoLevel; G.rules.heroAutoLevel = false;
        const m = { ...G.heroes.makeHero(5, null, new Set()), id: G.store.id(), status: 1, post: 'general', level: 1, exp: 0 }; G.heroes.list(city).push(m);
        G.troops.onDone(city, 3, 100); const afterTroops = m.exp;                    // 100 Warriors: 41.36 each
        G.forts.onDone(city, 14, 10); const asGeneral = m.exp - afterTroops;
        m.post = 'mayor'; G.troops.onDone(city, 3, 100); const asMayor = m.exp - afterTroops;
        G.forts.onDone(city, 14, 10); const afterTraps = m.exp - afterTroops;        // 10 Traps: (50+500+100+50+60) x 0.1622 = 123.27 each
        m.post = 'scientist'; const e0 = m.exp, lv1 = G.data.techs[1]?.levels[0]; G.officialExp(city, lv1);
        const research = m.exp - e0, want = Math.floor(0.1622 * ['food', 'wood', 'stone', 'iron', 'time'].reduce((a, k) => a + (Number(lv1?.[k]) || 0), 0));
        G.rules.mayorExp = 0; G.rules.heroAutoLevel = lvl; city.heroes = G.heroes.list(city).filter(h => h !== m);
        ok(afterTroops === 4136 && asGeneral === 0 && asMayor === 0 && afterTraps === 1232 && research > 0 && Math.abs(research - want) <= 1,
          `officials gain XP for what the cities finish: the General for 100 Warriors ${afterTroops}, the Mayor for 10 Traps ${afterTraps}, the Scientist ${research} for a research level`); }
      // The capital (1.9.0; Fox, Dec 5 2026: "Designate 1 city as the "capital" and house those 3 heroes there, set them,
      // and they buff the whole account"): the top city of the city list; its Mayor, General and Scientist boost all.
      {
        const askAt = (cid, cmd, data) => { replies.length = 0; G.handle(conn, cmd, { ...data, castleId: cid, packageId: 1 }); return replies.find(r => r.cmd === cmd)?.data; };
        const order0 = pb.cityOrder; pb.cityOrder = '';
        const other = G.createCastle(pb, { name: 'Second Seat', now: G.now() });
        const mk = (c, st) => { const h = { ...G.heroes.makeHero(5, null, new Set()), id: G.store.id(), status: 0 }; h.base = { pol: st[0], atk: st[1], int: st[2] }; h.added = { pol: 0, atk: 0, int: 0 }; h.gear = {}; G.heroes.list(c).push(h); return h; };
        const hm = mk(city, [200, 1, 1]), hg = mk(city, [1, 150, 1]), hs = mk(city, [1, 1, 120]), ho = mk(other, [300, 300, 300]);
        const capWas = G.capitalOf(pb);
        // (what the officials change in a city that isn't the capital: food, building, training and research times)
        other.buildings[1001] = { typeId: 7, level: 5, status: 0 }; other.buildings[20] = { typeId: 2, level: 5, status: 0 }; other.pop = 3000;
        const meas = c => { const sp = [G.logic.speed, G.troops.speed, G.research.speed]; G.logic.speed = G.troops.speed = G.research.speed = 1;   // (times at speed 1: this world's are seconds)
          try { return [Math.round(G.logic.rates(c, pb, G.now(), true).food), G.logic.buildSeconds(pb, 7, 6, c), G.troops.condition(c, pb, 3, 100).time, G.research.condition(c, pb, 1, 1).time]; }
          finally { [G.logic.speed, G.troops.speed, G.research.speed] = sp; } };
        const m0 = meas(other);
        const away = askAt(other.id, 'hero.setOfficial', { heroId: ho.id, post: 'mayor' });
        const a1 = ask('hero.setOfficial', { heroId: hm.id, post: 'mayor' }), a2 = ask('hero.setOfficial', { heroId: hg.id, post: 'general' }), a3 = ask('hero.setOfficial', { heroId: hs.id, post: 'scientist' });
        const m1 = meas(other);
        ok(m1[0] > m0[0] && m1[1] < m0[1] && m1[2] < m0[2] && m1[3] < m0[3],
          `the capital's officials work in the lord's other cities too (Fox, Dec 5 2026: "double check that the mayor/general/scientist bonus is properly applying to all cities"): in ${other.name} food ${m0[0]} → ${m1[0]} an hour, a building ${m0[1]} → ${m1[1]}s, 100 troops ${m0[2]} → ${m1[2]}s, a research ${m0[3]} → ${m1[3]}s`);
        const offs = askAt(other.id, 'hero.getOfficials', {}), mine = ask('hero.getOfficials', {});
        const bonus = [G.heroes.mayorBonus(other, 'production'), G.heroes.mayorBonus(other, 'attack'), G.heroes.mayorBonus(other, 'points:int'), G.heroes.mayorBonus(other, 'points:pol')];
        const mv = ask('hero.setOfficial', { heroId: hm.id, post: 'general' });
        const moved = !G.heroes.official(city, 'mayor') && G.heroes.official(city, 'general') === hm && hg.status === 0 && !hg.post;
        const rm = ask('hero.removeOfficial', { post: 'general' }), removed = hm.status === 0 && !hm.post && !G.heroes.official(other, 'general');
        ask('hero.setOfficial', { heroId: hm.id, post: 'mayor' }); ask('hero.setOfficial', { heroId: hg.id, post: 'general' });
        const bean = G.heroes.bean(hg);
        // A new capital: another city dragged to the top; the old capital's officials step down.
        const ord = ask('common.setCityOrder', { order: `${other.id},${city.id}` });
        const released = [hm, hg, hs].every(h => h.status === 0 && !h.post), capNow = G.capitalOf(pb);
        const a4 = askAt(other.id, 'hero.setOfficial', { heroId: ho.id, post: 'scientist' });
        const after = [G.heroes.mayorBonus(city, 'production'), Math.floor(G.heroes.mayorBonus(city, 'points:int'))];
        // A save from before 1.9.0 (each city its mayor, no posts): the capital's is its Mayor, the others step down.
        ho.status = 1; delete ho.post; hm.status = 1; delete hm.post;
        const off = G.syncOfficials(pb, false), legacy = ho.post === 'mayor' && ho.status === 1 && hm.status === 0 && off.length === 1 && off[0][1] === hm;
        ok(capWas === city && away.ok < 0 && /capital/.test(away.errorMsg) && a1.ok === 1 && a2.ok === 1 && a3.ok === 1
          && offs.ok === 1 && offs.isCapital === false && offs.capitalId === city.id && offs.posts.mayor.heroId === hm.id && offs.posts.general.value === 150 && /\+200% resource production/.test(offs.posts.mayor.effects[0])
          && mine.isCapital === true && JSON.stringify(bonus) === JSON.stringify([200, 150, 120, 200])
          && mv.ok === 1 && moved && rm.ok === 1 && removed && bean.post === 'general' && bean.status === 1
          && ord.ok === 1 && ord.capitalId === other.id && ord.released.length === 3 && released && capNow === other && a4.ok === 1 && after[0] === 0 && after[1] === 300 && legacy,
          `the capital (the top of the city list) holds a Mayor, General and Scientist whose politics, attack and intelligence count in every city (${bonus.join(', ')}); a hero holds one post; a new capital's predecessor's officials step down, as do other cities' mayors from before`);
        for (const h of [hm, hg, hs]) city.heroes = G.heroes.list(city).filter(x => x !== h);
        pb.cityOrder = order0; G.syncOfficials(pb, false);
        askAt(other.id, 'city.giveupCastle', {});
      }
      // National Flag: up to 4 characters.
      pb.items['consume.changeflag.1'] = 2;
      const f5 = ask('city.modifyFlag', { newFlag: 'ABCDE' }), f4 = ask('city.modifyFlag', { newFlag: 'AB12' });
      ok(f5.ok < 0 && /1 to 4 characters/.test(f5.errorMsg) && f4.ok === 1 && pb.flag === 'AB12' && pb.items['consume.changeflag.1'] === 1,
        'a flag holds up to 4 characters (5 are refused and keep the National Flag)');
      // No cents (rules.noCents): quests, chests and the Amulet wheel give their worth in gold, and the shop says gold.
      G.rules.noCents = true;
      const rw = G.quests.parseReward('Cents*10, Gold*1000');
      const goldWas = city.res.gold, out = G.itemUse.newOut(); G.itemUse.give(pb, city, { kind: 'cents', min: 5, max: 5 }, out);
      const pool4 = G.itemUse.wheelPool(4), pool3 = G.itemUse.wheelPool(3);
      const cat = ask('shop.getCatalog', {}), wares = (cat.tabs || []).flatMap(t => t.items || []);
      const centsShown = wares.filter(w => /\bcents?\b/i.test(`${w.name} ${w.desc}`));
      G.rules.noCents = false;
      ok(rw.res.gold === 101000 && !rw.cents && city.res.gold - goldWas === 50000 && out.text.join() === '50,000 gold' && !pool4.some(([id]) => id === 'player.box.gambling.medal.10')
        && pool4.some(([id, n]) => id === 'player.box.gambling.gold' && n === 100000) && pool3.some(([id, n]) => id === 'player.box.gambling.gold' && n === 1000000)
        && wares.length > 50 && centsShown.length === 0,
        `no cents: a quest's Cents*10 is 100,000 gold, a chest's 5 cents 50,000 gold, the wheel's cents prizes gold, and no shop item mentions cents (${centsShown.slice(0, 2).map(w => w.name).join(', ')})`);
      // Reports (Fox): the Other ones (here an opened box's troops) in the Other tab (the client's last, which was
      // Automation), the automation's battles in Army with the rest; Delete All deletes everything a tab shows.
      G.reports.add(pb, { type: 2, title: 'Beginner Package: opened', content: '100 Warriors joined the army.' });
      G.reports.add(pb, { type: 1, title: 'Automation battle', content: '', automation: true });
      G.reports.add(pb, { type: 1, title: 'Battle at (1,1)', content: require('../src/game/reports').battleXml({ isAttack: true, won: true, round: 2, attacker: { king: 'Buildy', units: [{ typeId: 3, count: 100, lose: 5 }] }, defender: { king: '', units: [{ typeId: 5, count: 40, lose: 40 }] } }) });
      const armyTab = ask('report.receiveReportList', { pageNo: 1, pageSize: 10, reportType: 1, automation: 0, armyType: -1, attack: -1 });
      const otherTab = ask('report.receiveReportList', { pageNo: 1, pageSize: 10, reportType: 2, automation: 0 });
      const scoutTab = ask('report.receiveReportList', { pageNo: 1, pageSize: 10, reportType: 3, automation: 0 });
      const step = ask('common.step', {});
      ok(armyTab.ok === 1 && !armyTab.reports.some(r => r.type === 2) && armyTab.reports.some(r => r.title === 'Battle at (1,1)') && armyTab.reports.some(r => r.title === 'Automation battle')
        && otherTab.reports.some(r => r.title === 'Beginner Package: opened') && otherTab.reports.every(r => r.type === 2) && scoutTab.reports.length === 0
        && step.newReportCount_army >= 2 && step.newReportCount_automation >= 1 && step.newReportCount === step.newReportCount_army + step.newReportCount_automation + step.newReportCount_scout + step.newReportCount_trade,
        'the Other reports are in the Other tab with their own badge, and the automation\'s battles in Army with the rest');
      const battle = armyTab.reports.find(r => r.type === 1 && r.title === 'Battle at (1,1)'), other = otherTab.reports.find(r => r.type === 2);
      ok(/<battleReport[^>]*><isAttack>true<\/isAttack><isAttackSuccess>true<\/isAttackSuccess>/.test(battle.content) && /<troopUnit[^>]*><typeId>3<\/typeId><count>100<\/count><lose>5<\/lose><\/troopUnit>/.test(battle.content)
        && other.content === '<reportData><policyReport><detail>100 Warriors joined the army.</detail></policyReport></reportData>',
        'the web client gets each report value as a child element too (it reads <count>100</count>, not count="100"), and plain-text reports as a policyReport\'s detail');
      // Fox (Nov 24 2026): a battle report carries a link to the report viewer, <site>/report?id=<24 hex digits>; the
      // client shows the root's reportUrl under the report. Other reports have none.
      { const url = /^<reportData reportUrl="([^"]+)">/.exec(battle.content)?.[1], id = /[?&]id=([0-9a-f]{24})$/.exec(url || '')?.[1];
        const again = ask('report.receiveReportList', { reportType: 1, automation: 0, armyType: -1, attack: -1, pageNo: 1, pageSize: 50 }).reports.find(r => r.id === battle.id);
        ok(url && id && url === `${G.siteUrl()}/report?id=${id}` && again.content.includes(url) && !/reportUrl/.test(other.content) && G.reports.find(id)?.r.id === battle.id,
          `a battle report has its link (${url}), the same each time it's sent; an Other report has none`);
        const [page, data, bad] = await Promise.all(['/report', `/report.json?id=${id}`, '/report.json?id=0123456789abcdef01234567'].map(get));
        const d = JSON.parse(data.body), b2 = JSON.parse(bad.body);
        ok(page.status === 200 && /text\/html/.test(page.type) && /Paste a report link/.test(page.body) && d.ok === 1 && d.title === 'Battle at (1,1)' && /<battleReport isAttack="true"/.test(d.xml)
          && /<troopUnit typeId="3" count="100" lose="5"\/>/.test(d.xml) && b2.ok === 0 && /not available/.test(b2.error),
          'the report viewer (/report) and its data (/report.json?id=): the shared report, and "not available" for an id that names none'); }
      { // Fox (Nov 30 2026): the map's valley tooltip shows the bonus the valley gives, as retail's ("Increase Food
        // production by 35%"), with its coordinates and the distance to a tenth of a mile. The bonuses are the server's
        // (welcome.js AOW_VALLEY_BONUS, from rules.valleys.bonus; Fox, Dec 3 2026: 2.5% a level, Grassland and Swamp
        // 1.25% to each of two), so the tooltip says what the valley really gives.
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        const win = {}; new Function('window', (await get('/welcome.js')).body.toString())(win);
        const vbFn = /(aowVBonus=\(e,L,W\)=>\{.*?\.join\(", "\)\}),/.exec(js)?.[1];   // (1.36.0: W, another table: the Storage row's)
        const tip = vbFn ? (() => { const window = win; return Function('window', `let aowVBonus; ${vbFn}; return aowVBonus;`)(window); })() : null;
        const lines = tip ? { forest10: tip(1, 10), lake10: tip(6, 10), grass3: tip(5, 3), swamp10: tip(4, 10), flat: tip(10, 4), lakeStore: tip(6, 10, win.AOW_VALLEY_STORAGE), grassStore: tip(5, 10, win.AOW_VALLEY_STORAGE) } : {};
        ok(lines.forest10 === '+25% Lumber' && lines.lake10 === '+25% Food' && lines.grass3 === '+3.75% Food, +3.75% Stone' && lines.swamp10 === '+12.5% Lumber, +12.5% Iron' && lines.flat === ''
          && lines.lakeStore === '+10% Food' && lines.grassStore === '+5% Food, +5% Stone' && js.includes('aowB&&r.push(["Production",aowB])') && js.includes('?aowMi(n,s,e.rx,e.ry):null') && js.includes('(${Math.round(x*100)/100}%)'),
          `the map's valley tooltip shows the production bonus the server gives (a level 10 Forest "${lines.forest10}", a level 3 Grassland "${lines.grass3}"; storage: a level 10 Lake "${lines.lakeStore}"), its coordinates and the distance to a tenth of a mile; the Town Hall shows bonuses to two decimals`); }
      { // Phones reach Automation from the dock (a player, via Fox, Dec 3 2026: "they can't open the automation tab on a
        // mobile browser"): its button in the City panel is covered on small phones and off screen in landscape.
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(js.includes('className:"lab-auto-btn",disabled:!h') && js.includes('onClick:()=>h&&j(t.jsx(h2,{castleId:h}),"automation"),children:"Automation"}') && js.includes('className:"rs-btn cif-auto-btn no-drag"')
          && /function h2\(\{castleId:e\}\)/.test(js) && !js.includes('disabled:!0,children:"Friends"'),
          'the phone dock has an Automation button (where the always-disabled Friends was) that opens the automation picker for the city in view; the City panel keeps its own'); }
      { // The Statistics window's search box takes clicks (Fox, Dec 4 2026: "The search box at the bottom of the statistics
        // tab does not function for any of the tabs"): the bottom bar, at the same height and layer and after it, took
        // them; it lets clicks through now and the search sits above it.
        const pub = path.join(__dirname, '..', 'public'), css = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8');
        ok(css.includes('.rank-bar{pointer-events:none}.rank-bar>*{pointer-events:auto}.rank-search{z-index:3}'), 'the Statistics window\'s bottom bar lets clicks through to the search box, which sits above it');
        // (and the Wheel of Fortune's buttons keep their labels on one line: Fox, Dec 4 2026: "Fix the text stacking on the button")
        ok(css.includes('.wheel-btn{white-space:nowrap;flex-shrink:0}.wheel-fastctl{flex-shrink:0}'), 'the Wheel of Fortune\'s buttons (Fast Open) keep their labels on one line');
        // 1.33.0 (Fox, Dec 27 2026: "The amulet menu should have an "open all" button. So players don't have to always
        // input a number."): Open All, beside Fast Open, opens every one owned of the amulet chosen, counting as it goes.
        const js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(js.includes('children:"Fast Open"}),t.jsx("div",{className:"wheel-btn aow-openall"+(O>0&&!U?"":" off"),title:`Skip the animation and open all ${O}`,onClick:()=>{O>0&&!U&&B(O)},children:"Open All"})]})')
          && js.includes('B=u.useCallback(async aowN=>{') && js.includes('J=typeof aowN=="number"?Math.min(aowN,oe):parseInt(k,10)')
          && js.includes('T++;aowSetFp([T,J]);') && js.includes('`Opening amulets… ${aowFp[0].toLocaleString("en-US")} of ${aowFp[1].toLocaleString("en-US")}`')
          && /\.wheel-foot \.wheel-btn\{padding:0 10px\}/.test(css),
          'the Wheel of Fortune has Open All beside Fast Open (every one owned, no number to type) and counts the amulets as they open'); }
      { // Fox (Nov 30 2026): "scout reports should generate a link the same as battle reports". A valley scouted with too
        // little Informatics: an empty scoutInfo and battleInfo, which the web client shows as a win that saw nothing.
        const { scoutXml } = require('../src/game/reports');
        G.reports.add(pb, { type: 3, title: 'Scout Reports', targetPos: 'Lake(3,4)', content: scoutXml(null, { isAttack: true, isFound: false, isSuccess: true }, {}) });
        G.reports.add(pb, { type: 3, title: 'Scout Reports', targetPos: 'Barbarian City(5,6)', content: scoutXml({ population: 900, support: 80, hero: { name: 'Gorm', level: 12 }, troops: { 5: 400 },
          buildings: [{ type: 1, levels: '9' }, { type: 21, levels: '5,4' }], techs: [{ type: 1, level: 3 }] }, { isAttack: true, isFound: true, isSuccess: true }, { unNomal: 'No defending troops found.', back: [{ typeId: 4, remain: 10 }] }) });
        const scouts = ask('report.receiveReportList', { pageNo: 1, pageSize: 10, reportType: 3, automation: 0 }).reports;
        const lake = scouts.find(r => r.targetPos === 'Lake(3,4)'), city = scouts.find(r => r.targetPos === 'Barbarian City(5,6)');
        const idOf = r => /^<reportData reportUrl="[^"]*[?&]id=([0-9a-f]{24})">/.exec(r?.content || '')?.[1];
        const [dl, dc] = await Promise.all([lake, city].map(r => get(`/report.json?id=${idOf(r)}`).then(x => JSON.parse(x.body))));
        ok(idOf(lake) && idOf(city) && /<scoutInfo><\/scoutInfo>/.test(lake.content) && /<battleInfo[^>]*><isAttack>true<\/isAttack><\/battleInfo>/.test(lake.content)
          && dl.ok === 1 && /<scoutReport isAttack="true" isFound="false" isSuccess="true"><battleInfo isAttack="true"\/><scoutInfo\/>/.test(dl.xml)
          && dc.ok === 1 && /heroName="Gorm"/.test(dc.xml) && dc.buildings[1] === G.data.buildings[1].name && dc.buildings[21] === G.data.buildings[21].name && dc.techs[1] === G.data.techs[1].name.trim(),
          `a scout report has its link too, and the report viewer gets it with the names of the buildings and technologies it lists (${JSON.stringify(dc.buildings)})`);
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        const page = fs.readFileSync(path.join(__dirname, '..', 'pages', 'report.html'), 'utf8');
        ok(js.includes('"Your troops won the fight. Scouted successfully."') && js.includes('n?"Level of Informatics is too low to spy for any intelligence.":"No intelligence was gathered."')
          && js.includes('aowI=!!s&&s.children.length>0') && js.includes('aowK&&t.jsxs("div",{className:"rd-sec",children:[t.jsx("h4",{children:"Scout skirmish"})') && js.includes('t.jsx(Yf,{title:"Returning home",rows:aowB})')
          && page.includes('function renderScout(') && page.includes('Level of Informatics is too low to spy for any intelligence.'),
          'a scout that gets in wins the fight and, seeing nothing, says Informatics is too low (no "Scout skirmish" without enemy scouts), in the game and on the report page');
        // Fox (Dec 11 2026): historic heroes and Kings/Queens get large portraits in battle reports, as on retail; other
        // heroes stay small (patch-report-big-portraits.py; report.html's bigFace).
        const css = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8');
        const bigFn = js.match(/function aowBigFace\(u\)\{[^}]*\}/)?.[0], big = bigFn && new Function(bigFn + '; return aowBigFace;')();
        const urls = ['images/icon/hero/12.png', 'images/icon/player/king.png', 'images/icon/player/queen.png', 'images/icon/player/faceA3.jpg', 'images/icon/player/faceB7.jpg', ''];
        const pageBig = new Function(page.match(/const bigFace = [^\n]*/)[0] + '; return bigFace;')();
        ok(big && JSON.stringify(urls.map(big)) === '[true,true,true,false,false,false]' && JSON.stringify(urls.map(pageBig)) === '[true,true,true,false,false,false]'
          && js.includes('className:"rd-hero"+(aowBig?" rd-hero-big":"")') && js.includes('width:aowBig?"100":"40"') && css.includes('.rd-hero.rd-hero-big img{width:100px;height:100px}')
          && page.includes(".herorow.big img{width:100px; height:100px}") && page.includes("(bigFace(attr(block, 'heroUrl')) ? ' big' : '')"),
          'battle reports show historic heroes, Kings and Queens with 100px portraits and other heroes small, in the game and on the report page'); }
      { const keep = G.reports.list(pb).find(r => r.type === 2); keep.isFlagged = 1;
        G.reports.add(pb, { type: 2, title: 'Another other', content: 'x' });
        const del = ask('report.deleteAllReports', { reportType: 2, automation: 0, armyType: -1, attack: -1 }), left = G.reports.list(pb);
        ok(del.ok === 1 && left.filter(r => r.type === 2).length === 1 && left[0] && left.some(r => r.isFlagged && r.type === 2) && left.some(r => r.type === 1),
          'Delete All in the Other tab deletes every Other report but the flagged ones, and leaves the Army reports'); }
      { // A deleted report's link no longer opens it.
        const r = G.reports.list(pb).find(x => x.share), id = r.share;
        pb.reports = G.reports.list(pb).filter(x => x !== r);
        const gone = JSON.parse((await get(`/report.json?id=${id}`)).body);
        ok(gone.ok === 0 && !G.reports.find(id), 'a deleted battle report\'s link says it is not available'); }
    }
    {
      // Age of War: the sign-in screen's reference pages (DoA's /heroes and /droptable), on this server's data. (DoA's
      // /npcs went: Fox, Dec 3 2026, "we can remove the NPCs webpage, it serves no function".)
      const [hp, hj, hs, np, dp] = await Promise.all(['/heroes', '/heroes.json', '/heroes-status.json', '/npcs', '/droptable'].map(get));
      const heroes = JSON.parse(hj.body), status = JSON.parse(hs.body), html = hp.body.toString(), drops = dp.body.toString();
      const states = Object.values(status).map(x => x.k);
      ok([hp, hj, hs, dp].every(r => r.status === 200) && np.status === 404 && heroes.length > 600 && heroes.every(h => h.id && h.name && Number.isFinite(h.attack))
        // (historic heroes only: Fox, Dec 3 2026, its Experience & XP tab gone)
        && /<title>Age of War · Historic Heroes<\/title>/.test(html) && !/Experience|Mayor XP|panel-xp|<table/.test(html) && !/\{\{|Dominion/.test(html + drops)
        && states.includes('barb') && Object.values(status).every(x => !/\(\d+,\d+\)|\d+\s*,\s*\d+/.test(x.t))
        // (a barbarian city's level, not where it is: Fox, Dec 3 2026)
        && Object.values(status).filter(x => x.k === 'barb').every(x => /^In a level ([4-9]|10) barbarian city$/.test(x.t)) && /Barbarian cities/.test(drops) && /Cross Medal/.test(drops) && /<td>10%<\/td>/.test(drops)
        // (Fox, Dec 3 2026: Justice Medals from NPC 7 at 5-20%, Nation Medals and The Lost Armor Script doubled at the top)
        && (() => { const npc = drops.slice(drops.indexOf('Barbarian cities'), drops.indexOf('Historic Cities')), row = n => (npc.match(new RegExp(`<tr><td>${n}</td>(.*?)</tr>`)) || [])[1] || '';
          const cells = n => [...row(n).matchAll(/<td>([^<]*)<\/td>/g)].map(m => m[1]).join(' ');
          return cells('Justice Medal') === '— — — — — — 5% 10% 15% 20%' && cells('Nation Medal') === '— — — — — — — — 10% 20%' && cells('The Lost Armor Script') === '— — — — — 10% 30% 40% 50% 60%'; })()
        // (sorted by ID too, each card showing it: Fox, Dec 2 2026)
        && html.includes('data-sort="id">ID</button>') && html.includes("sortKey==='id' ? a.id-b.id") && html.includes('class="hid">#'),
        `the Heroes page (sorts by name, ID or a stat; ${heroes.length} heroes, ${states.filter(k => k === 'barb').length} in barbarian cities, none placed), the NPCs page and the Drop Table from this server's data`);
      {
        // The Drop Table's Amulets: every amulet's prizes and chances, from rules.amulets (Fox, Dec 7 2026: "Add all the
        // drop table information for every amulet type and table to the droptable webpage"). (1.11.5's prize tables, halved
        // valley drops and doubled Taurus are undone: Fox, Dec 7 2026, "The players responded very negatively".)
        const amu = drops.slice(drops.indexOf('<h2>Amulets</h2>')), block = name => { const i = amu.indexOf(`<h3>${name}</h3>`); return i < 0 ? '' : amu.slice(i, amu.indexOf('<div class="amu">', i + 1) > 0 ? amu.indexOf('<div class="amu">', i + 1) : undefined); };
        const plain = x => x.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        const rowOf = (sec, n) => { const t = drops.slice(drops.indexOf(sec)); return [...((t.match(new RegExp(`<tr><td>${n}</td>(.*?)</tr>`)) || [])[1] || '').matchAll(/<td>([^<]*)<\/td>/g)].map(m => m[1]).join(' '); };
        const names = ['Virgo Amulet', 'Cancer Amulet', 'Leo Amulet', 'Gemini Amulet', 'Aquarius Amulet', 'Taurus Amulet', 'Pisces Amulet', 'Aries Amulet'];
        ok(drops.includes('<h2>Amulets</h2>') && names.every(n => block(n))
          && /Jackpot: 100,001 food 4% 100,000 food 16% 80,000 food 20% 60,000 food 20% 40,000 food 20% 20,000 food 20% On average 60,000/.test(plain(block('Virgo Amulet')))
          && /Jackpot: 100,001 food, lumber, stone, iron or gold 4% 100,000 food, lumber, stone, iron or gold 16% 80,000 food, lumber, stone, iron or gold 20%/.test(plain(block('Aquarius Amulet')))
          && /Jackpot: 250,001 food, lumber, stone, iron or gold 5% 250,000 food, lumber, stone, iron or gold 20% 200,000 food, lumber, stone, iron or gold 25% .* On average 175,000/.test(plain(block('Taurus Amulet')))
          && /Ultimate Guidelines/.test(block('Pisces Amulet')) && ['Troop Banners', 'Resources', 'Speed Ups', 'Hero Items', 'General Items', 'Support Items'].every(t => block('Aries Amulet').includes(t))
          && /Wheel of Fortune/.test(amu) && /Libra Amulet|Scorpius Amulet|Sagittarius Amulet|Capricorn Amulet/.test(amu)
          && rowOf('Valleys', 'Aquarius Amulet') === '10% 20% 30% 40% 50% 60% 70% 80% 90% 100%' && rowOf('Barbarian cities', 'Taurus Amulet') === '12% 24% 36% 47% 58% 68% 79% 88% 98% 100%'
          && rowOf('Valleys', 'Cross Medal') === '5% 10% — — — — — — — —',
          `the Drop Table lists every amulet's prizes (${names.length} amulets, and the shared Wheel of Fortune), with valley amulets at 10% to 100% and the Taurus at 12% to 100% (every NPC level since 1.11.8)`);
        // ...also at /droptables; and the treasure achievements, each named with its bonus.
        const alias = await get('/droptables');
        ok(alias.status === 200 && alias.body.toString() === drops && !drops.includes('Boxes and helms')
          && /Seize 1 city, Seize 10 cities, Seize 100 cities, Seize 250 cities, Seize 400 cities each add 2% of every chance, 10% in all \(a 50% chance becomes 55%\)/.test(plain(drops)),
          `the Drop Table is at /droptables too, and names the treasure achievements and their bonus`);
      }
      {
        // The Gear page (Fox, Dec 7 2026: "make the gear upgrade table viewable on a new /gear webpage"): each star's
        // chance with 1 to 4 Delicate or Flawless gems, as the Workshop rolls it, and where a failure leaves the gear;
        // what each gear level needs; what stars add; the star set.
        const gp = await get('/gear'), page = gp.body.toString(), plain = x => x.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        const row = k => { const t = page.slice(page.indexOf('<table class="stars">')), i = t.indexOf(`<tr><td>${k}</td>`); return i < 0 ? '' : plain(t.slice(i, t.indexOf('</tr>', i))).trim(); };
        const E = G.equipment, want = (s, label, fail) => [label, String(Math.max(1, s + 1 - 6)), ...['enhanced.star.1', 'enhanced.star.2'].flatMap(g => [1, 2, 3, 4].map(k => `${E.starRate(s, g, k)}%`)), fail].join(' ');
        const levels = (page.match(/<table class="lv">/g) || []).length;
        ok(gp.status === 200 && /<title>Age of War · Gear<\/title>/.test(page) && !/\{\{/.test(page)
          && row('9th') === want(8, '9th', 'Back to 0 stars') && row('9th') === '9th 3 25% 35% 45% 55% 30% 45% 60% 75% Back to 0 stars'
          && row('15th') === '15th 9 5% 15% 25% 35% 10% 25% 40% 55% Back to 0 stars' && row('1st') === want(0, '1st', 'Stays at 0') && row('4th') === want(3, '4th', 'Back to 1 star')
          && levels === 6 && /Weaponry and Shield Construction/.test(page) && /Workshop 10, Forge 10 16 Wood, 16 Iron Ore, 1 The Lost Armor Script Instant 100 15/.test(plain(page))
          && /Mount Training/.test(page) && /Forge 10, Stable 10 16 Thoroughbred, 16 Iron Ore, 1 The Lost Armor Script Instant 100 —/.test(plain(page))
          && /Stars 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 Points 2 4 6 8 10 12 14 16 18 20 22 24 26 28 30/.test(plain(page)) && /15 \+250%/.test(plain(page)) && /Researching the next gear level keeps its stars/.test(page),
          `the Gear page lists each star's chance by gem kind and count, as the Workshop rolls it (the 9th star: "${row('9th')}"), what the ${levels} kinds of gear level need, what stars add and the star set`);
      }
      {
        // The Battle Calculator page (Fox, Dec 3 2026: "the calculator webpage", linked in the game's banner with the
        // Heroes and Drop Table pages): the game's own calculator for anyone, POST /calc.json; and the game window's
        // Calculate Battle scrolls down to its results (they were below the window's fold).
        const cp = await get('/calculator'), post = body => new Promise(done => { const rq = http.request({ host: '127.0.0.1', port: PORTS.httpPort, path: '/calc.json', method: 'POST', headers: { 'Content-Type': 'application/json' } }, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => done({ status: r.statusCode, body: b })); }); rq.end(body); });
        const fightW = await post(JSON.stringify({ attacker: { troops: { ballista: 500 }, archery: 8 }, defender: { troops: { militia: 750, pikemen: 1000 }, forts: { trap: 3750 }, walls: 5, iw: 5, archery: 5, engineering: 5, heroAtt: 44, heroInt: 44, heroLdr: 9999, vs: 'npc' } }));
        const fw = JSON.parse(fightW.body), empty = JSON.parse((await post('{}')).body), bad = JSON.parse((await post('not json')).body), viaGet = await get('/calc.json');
        const welcome = String((await get('/welcome')).body);
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        const page = cp.body.toString();
        // (each page's top bar links the others, itself marked: Fox, Dec 3 2026)
        const navs = await Promise.all(['/heroes', '/droptable', '/gear', '/calculator', '/report'].map(async u => [u, (await get(u)).body.toString()]));
        const navOk = navs.every(([u, b]) => !b.includes('href="/npcs"') && ['/heroes', '/droptable', '/gear', '/calculator'].every(h => b.includes(`<a href="${h}"${h === u ? ' class="on" aria-current="page"' : ''}>`)) && /<nav class="sitenav"/.test(b));
        ok(cp.status === 200 && /<title>Age of War · Battle Calculator<\/title>/.test(page) && /"field":"ballista"/.test(page) && /"id":14,"field":"trap"/.test(page) && !/\{\{/.test(page)
          && fw.ok === 1 && (fw.result === 0 || fw.result === 1) && fw.round > 0 && fw.attackLostTroop && empty.ok === 0 && /Add some attacker troops/.test(empty.msg) && bad.ok === 0 && viaGet.status === 405
          && /window\.AOW_LINKS=\[\{"label":"Heroes","href":"\/heroes"\},\{"label":"Drop Table","href":"\/droptable"\},\{"label":"Gear","href":"\/gear"\},\{"label":"Battle Calculator","href":"\/calculator"\}\]/.test(welcome)
          // (the sign-in screen links the Gear page too: patch-signin-gear-link.py)
          && /children:"Drop Table"\}\),t\.jsx\("a",\{href:`\$\{\w+\}\/gear`,target:"_blank",rel:"noopener noreferrer",children:"Gear"\}\)/.test(js)
          && navOk && js.includes('aowBannerLinks().flatMap(') && js.includes('b.scrollTo({top:Math.max(0,z.offsetTop-8),behavior:"smooth"})') && js.includes('href:`${We}/calculator`') && !js.includes('/npcs`')
          // (the Town Hall's Production tab has an Overall rate setting all four: Fox, Dec 3 2026)
          && js.includes('t.jsx("th",{className:"n",children:"Overall"},"aowAll")') && js.includes('l(f=>({...f,food:q,wood:q,stone:q,iron:q}))') && js.includes('aowAllCell(v)]'),
          `the Battle Calculator page works battles out with the game's own calculator (${fw.round} rounds), and the game's banner and sign-in screen link the Heroes, Drop Table, Gear and Battle Calculator pages`);
      }
      // Portraits: DoA's own (art/heroes/N.png) for the heroes Evony's art doesn't have; "portrait unknown" for one nobody has.
      const unknown = fs.readFileSync(path.join(__dirname, '..', 'public', 'images', 'hero-unknown.png'));
      const [f709, f704, f1] = await Promise.all(['/flash/images/icon/hero/709.png', '/flash/images/icon/hero/704.png', '/flash/images/icon/hero/1.png'].map(get));
      const art = f => path.join(__dirname, '..', 'art', ...f.split('/')), doa = fs.existsSync(art('heroes/704.png')), evony = fs.existsSync(art('flash/images/icon/hero/1.png'));
      ok(heroes.some(h => h.id === 758 && h.name === 'Kandake Amanirenas of Kush') && f709.status === 200 && /png/.test(f709.type) && f709.body.equals(unknown)
        && (!doa || f704.status === 200 && f704.body.equals(fs.readFileSync(art('heroes/704.png')))) && (!evony || f1.status === 200 && !f1.body.equals(unknown)),
        `the Heroes page lists DoA's heroes; a portrait nobody has is "portrait unknown" (709)${doa ? ', and DoA\'s own come from art/heroes (704)' : ''}`);
      // Fox's own portrait comes first, art/heroes/N.png (Dec 4 2026: "I would prefer them to be pulled from
      // art/heroes/<ID>"), sent to be checked each time (no-cache, with an ETag: "not modified" when unchanged); then
      // Evony's own (here one in the cache, as fetched from the Evony art server); a blank stand-in doesn't count;
      // DoA's other folder and "portrait unknown" are only lent (no-store), so a better one shows once there.
      const evonyDir = path.join(dataDir, 'cache', 'images', 'icon', 'hero'); fs.mkdirSync(evonyDir, { recursive: true });
      const fake = Buffer.concat([Buffer.from('\x89PNG evony portrait '), Buffer.alloc(200, 7)]);
      const ownDir = path.join(__dirname, '..', 'art', 'heroes'), ownN = 999990, ownFile = path.join(ownDir, `${ownN}.png`), mine = Buffer.concat([Buffer.from('\x89PNG fox portrait '), Buffer.alloc(300, 9)]);
      fs.mkdirSync(ownDir, { recursive: true }); fs.writeFileSync(ownFile, mine);
      fs.writeFileSync(path.join(evonyDir, `${ownN}.png`), fake); fs.writeFileSync(path.join(evonyDir, '709.png'), fake); fs.writeFileSync(path.join(evonyDir, '999991.png'), Buffer.alloc(70, 1));
      const [o1, e709, blank] = await Promise.all([`/flash/images/icon/hero/${ownN}.png`, '/flash/images/icon/hero/709.png', '/flash/images/icon/hero/999991.png'].map(get));
      const again = await new Promise((resolve, reject) => http.get(`http://127.0.0.1:${PORTS.httpPort}/flash/images/icon/hero/${ownN}.png`, { headers: { 'If-None-Match': o1.headers.etag || 'none' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject));
      const changed = Buffer.concat([mine, Buffer.from('changed')]); fs.writeFileSync(ownFile, changed);
      const o2 = await get(`/flash/images/icon/hero/${ownN}.png`);
      ok(o1.status === 200 && o1.body.equals(mine) && /no-cache/.test(o1.headers['cache-control'] || '') && !!o1.headers.etag && again === 304 && o2.body.equals(changed) && o2.headers.etag !== o1.headers.etag
        && e709.status === 200 && e709.body.equals(fake) && !/no-store/.test(e709.headers['cache-control'] || '') && blank.body.equals(unknown) && /no-store/.test(blank.headers['cache-control']) && /no-store/.test(f709.headers['cache-control']),
        'a hero\'s portrait is Fox\'s own from art/heroes first (before Evony\'s in the cache), checked each time it\'s shown (a change there shows at once, "not modified" otherwise); else Evony\'s own; a blank stand-in counts as none, and "portrait unknown" is sent no-store');
      for (const f of [ownFile, path.join(evonyDir, `${ownN}.png`), path.join(evonyDir, '709.png'), path.join(evonyDir, '999991.png')]) fs.rmSync(f, { force: true });
      // (and the web client's service worker asks the server for portraits each time, dropping those it kept before)
      { const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
        ok(sw.includes("const PORTRAIT_RE = /\\/images\\/icon\\/hero\\/\\d+\\.png$/i") && sw.includes("fetch(req, { cache: 'no-cache' })") && sw.includes("p === '/welcome.js' || PORTRAIT_RE.test(p)"),
          'the web client\'s service worker checks hero portraits with the server each time and drops the ones it kept'); }
    }
    {
      // Raffles (raffle.js; Fox, Dec 24 2026: "Let's build in a raffle mechanism. I want the announcement of the winner
      // to happen in-game. I also want every player to get 1 entry ticket that they use to enter.").
      const G = srv.game, R = G.raffle, T = R.ticket, S = G.security, DAYMS = 86400e3;
      const mk = name => { const acct = { name, createdAt: G.now(), playerId: null }; G.db.accounts[name.toLowerCase()] = acct; return G.createPlayer(acct); };
      const ra = mk('Rafflea'), rb = mk('Raffleb'), rc = mk('Rafflec');
      const replies = []; const conn = { id: 'raffle-test', player: ra, ip: 'test', closed: false, send: (cmd, data) => replies.push({ cmd, data }), close(){} };
      const use = p => { conn.player = p; conn.rate = null; replies.length = 0; G.handle(conn, 'shop.useGoods', { castleId: G.castlesOf(p)[0].id, itemId: T, num: 1, packageId: 1 }); return replies.find(r => r.cmd === 'shop.useGoods')?.data; };
      const news = () => (G.db.newsboard || []).map(x => x.msg);
      const mailed = (p, title) => (p.mails || []).some(m => m.title === title);
      const lords = Object.keys(G.db.players).length, t0 = G.now();
      const soon = R.create({ name: 'Holiday Raffle', prizes: ['player.gen.castle.2'], drawAt: t0 + 30e3 }, t0);
      const noPrize = R.create({ name: 'Holiday Raffle', prizes: ['', 'No Such Thing'], drawAt: t0 + 3 * DAYMS }, t0);
      const r = R.create({ name: 'Holiday Raffle', prizes: ['player.gen.castle.2', 'Bronze Amulet'], drawAt: t0 + 3 * DAYMS }, t0);
      const twice = R.create({ name: 'Another', prizes: ['player.gen.castle.1'], drawAt: t0 + 3 * DAYMS }, t0);
      const openNews = news().at(-1) || '';
      ok(Array.isArray(soon) && Array.isArray(noPrize) && Array.isArray(twice) && r.given === lords && ra.items[T] === 1 && rb.items[T] === 1
        && mailed(ra, 'Holiday Raffle: your Raffle Ticket') && JSON.stringify(r.prizes) === JSON.stringify(['player.gen.castle.2', 'player.gen.castle.1'])
        && /^The Holiday Raffle is open! Every lord has a Raffle Ticket in My Items: use it to enter\. Prizes: 1st Silver Amulet, 2nd Bronze Amulet\. The winners are drawn on .+ UTC and announced here\.$/.test(openNews)
        && G.data.items[T]?.name === 'Raffle Ticket' && !require('../src/game/goldshop').sells(G.rules, G.data.items[T]),
        `Raffle: opening one gives every lord a Raffle Ticket with a mail and announces it in-game (one raffle at a time; a prize the game has; the draw at least a minute off) [${openNews}]`);
      const e1 = use(ra), noTicket = use(ra);
      G.items.add(ra, T, 1); const dup = use(ra);
      const e2 = use(rb), e3 = use(rc);
      const rd = mk('Raffled'), rdTicket = rd.items[T] === 1, e4 = use(rd);
      ok(e1?.ok === 1 && e1.raffle?.title === 'You\'re entered!' && /drawn at random on .+ UTC/.test(e1.raffle.text) && noTicket?.ok !== 1 && dup?.ok !== 1 && /already entered/.test(dup?.errorMsg || dup?.msg || '') && ra.items[T] === 1
        && e2.ok === 1 && e3.ok === 1 && rdTicket && e4.ok === 1 && Object.keys(r.entries).length === 4,
        'Raffle: using the ticket enters the lord, once an account; a lord founded while it is open gets a ticket too');
      R.tick(r.drawAt - 23 * 3600e3); const day = news().at(-1); R.tick(r.drawAt - 22 * 3600e3); const dayOnce = news().at(-1) === day && news().filter(m => m === day).length === 1;
      R.tick(r.drawAt - 1800e3); const hour = news().at(-1);
      ok(/^The Holiday Raffle is drawn in 24 hours! Use your Raffle Ticket in My Items to enter \(4 lords have so far\)\./.test(day) && dayOnce && /is drawn in 1 hour!/.test(hour) && R.open() === r,
        'Raffle: the server is reminded a day and an hour before the draw, once each');
      const off = R.remove('raffleb'); G.items.add(rb, T, 1); const back = use(rb);
      const accD = S.accountOf(rd); S.ban(accD, null, 'test', G.now());
      const page = String((await get('/admin?view=raffle')).body);
      const drawn = R.draw(r.drawAt, n => 0);
      S.unban(accD);
      const last = news().at(-1), w = drawn.drawn.winners;
      const someoneElse = Object.values(G.db.players).find(p => p.id !== ra.id && p.id !== rc.id && p.raffles?.includes(r.id));
      ok(off.name === 'Raffleb' && back?.ok !== 1 && page.includes('Holiday Raffle') && page.includes('Rafflea') && page.includes('Draw now')
        && w.length === 2 && w[0].pid === ra.id && w[0].itemId === 'player.gen.castle.2' && w[1].pid === rc.id && w[1].itemId === 'player.gen.castle.1'
        && ra.items['player.gen.castle.2'] === 1 && rc.items['player.gen.castle.1'] === 1 && !rd.items['player.gen.castle.1'] && !rd.items['player.gen.castle.2']
        && last === 'The Holiday Raffle has been drawn from 3 entries! 1st prize, Silver Amulet: Rafflea. 2nd prize, Bronze Amulet: Rafflec. Congratulations!'
        && mailed(ra, 'You won the Holiday Raffle!') && mailed(rd, 'Holiday Raffle: the winners') && !mailed(ra, 'Holiday Raffle: the winners')
        && !(ra.items[T] > 0) && !(rb.items[T] > 0) && !(someoneElse?.items?.[T] > 0) && R.open() === null && use(ra)?.ok !== 1,
        `Raffle: the draw picks the winners in prize order (a banned lord and one taken off can't win), gives the prizes with a mail, announces them in-game and mails every entrant; unused tickets go back [${last}]`);
      const r2 = R.create({ name: 'Snow Raffle', prizes: ['player.gen.castle.1'], drawAt: G.now() + 2 * 3600e3 });
      R.tick(r2.drawAt + 1000);
      const page2 = String((await get('/admin?view=raffle')).body);
      ok(r2.drawn && r2.drawn.winners.length === 0 && news().at(-1) === 'The Snow Raffle has been drawn, but nobody entered.' && R.open() === null && page2.includes('Open the raffle') && page2.includes('Snow Raffle'),
        'Raffle: drawn on its own at its time (here with nobody entered)');
      const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
      const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8'), defs = fs.readFileSync(path.join(pub, 'assets', js.match(/itemDefs-aow[0-9a-f]+\.js/)[0]), 'utf8');
      const icon = /"aow\.raffle\.ticket":\{n:"Raffle Ticket",t:"treasure",i:"(\/assets\/aow-raffle-ticket-[0-9a-f]+\.svg)"/.exec(defs)?.[1];
      ok(icon && icon === G.data.items[T].icon && fs.existsSync(path.join(pub, icon)) && js.includes('A.raffle?aowNotice(A.raffle.title,A.raffle.text)') && js.includes('function Wv(e){return e?/^(https?:\\/\\/|\\/assets\\/)/.test(e)?e:'),
        'the web client: the Raffle Ticket in My Items with its icon, and the answer to using it in a notice');
    }
    {
      // Building Goals (buildauto.*, webbuild.js; Fox, Dec 24 2026): rows of building type, count and level, with
      // Remove Extra demolishing the extras (lowest first) and lowering any above the level; one step per row in turn,
      // straight away with a free builder, else in the city's queue up to the Queue Limit of its own entries.
      const G = srv.game, L = G.logic, Q = G.buildQueue;
      const acct = { name: 'Buildy', createdAt: G.now(), playerId: null }; G.db.accounts.buildy = acct;
      const pb = G.createPlayer(acct), city = G.castlesOf(pb)[0];
      const replies = []; const conn = { id: 'build-test', player: pb, ip: 'test', closed: false, send: (cmd, data) => replies.push({ cmd, data }), close(){} };
      const ask = (cmd, data, c = city) => { conn.rate = null; replies.length = 0; G.handle(conn, cmd, { ...data, castleId: c.id, packageId: 1 }); return replies.find(r => r.cmd === cmd)?.data; };
      for (const k of ['food', 'wood', 'stone', 'iron']) city.res[k] = 1e9;
      city.pop = 1e6;
      for (const pos of Object.keys(city.buildings)) if (Number(pos) >= 0) delete city.buildings[pos];
      city.buildings[-1] = { typeId: 31, level: 10, status: 0, startTime: 0, endTime: 0 };
      for (let i = 0; i < 20; i++) city.buildings[i] = { typeId: 2, level: 1 + (i % 10), status: 0, startTime: 0, endTime: 0 };   // 20 Barracks, 1 to 10
      const idle = () => !Q.list(city).length && !Object.values(city.buildings).some(b => b.status);
      const run = () => { let n = 0; for (; n < 600; n++){ for (const b of Object.values(city.buildings)) if (b.status) b.endTime = G.now() - 1; G.completeDue(city, false); if (!G.buildAuto.tick(city, pb, G.now()) && idle()) break; } return n; };
      const levels = t => Object.values(city.buildings).filter(b => b.typeId === t && b.level > 0).map(b => b.level).sort((a, b) => a - b);
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const empty = ask('buildauto.getConfig', {}), refused = ask('buildauto.setEnabled', { enabled: true });
      const sv = ask('buildauto.saveConfig', { rows: [{ type: 2, count: 10, level: 9, removeExtra: true }, { type: 1, count: 3, level: 2 }, { type: 7, count: 2, level: 3 }], queueLimit: 4 });
      const on = ask('buildauto.setEnabled', { enabled: true });
      const first = Q.list(city).map(q => ({ ...q })), beans = Q.beans(city);
      run();
      const st = ask('buildauto.getConfig', {});
      ok(empty.ok === 1 && empty.rows.length === 0 && empty.types.some(t => t.id === 31 && t.fixed) && refused.ok !== 1 && sv.ok === 1 && on.ok === 1
        && first.length === 4 && first.every(q => q.auto) && beans.every(b => b.automated === true)
        && same(levels(2), Array(10).fill(9)) && same(levels(1), [2, 2, 2]) && same(levels(7), [3, 3])
        && st.rows.every(r => r.status.key === 'done') && same(st.rows.map(r => [r.have, r.atLevel]), [[10, 10], [3, 3], [2, 2]]),
        `Building Goals: 20 Barracks down to 10 at level 9 (the lowest demolished, the rest raised), 3 Cottages at 2 and 2 Farms at 3 built; its queue entries are its own, up to the limit [${levels(2)}]`);
      ask('buildauto.saveConfig', { rows: [{ type: 2, count: 4, level: 7, removeExtra: true }] }); run();
      const lowered = levels(2);
      ask('buildauto.saveConfig', { rows: [{ type: 2, count: 2, level: 8, removeExtra: false }] }); run();
      ok(same(lowered, [7, 7, 7, 7]) && same(levels(2), [7, 7, 8, 8]),
        `Building Goals: Remove Extra demolishes the extras and lowers the kept ones to the level; without it nothing is demolished and only Count of them are raised [${lowered} / ${levels(2)}]`);
      ask('buildauto.saveConfig', { rows: [{ type: 2, count: 4, level: 9 }, { type: 1, count: 6, level: 5 }], queueLimit: 3 });
      const mine = Q.list(city).filter(q => q.auto), kinds = Q.list(city).map(q => q.typeId);
      const full = ask('buildauto.getConfig', {});
      ok(mine.length === 3 && Q.list(city).length === 3 && kinds.every((t, i) => !i || t !== kinds[i - 1]) && full.queuedAuto === 3 && full.rows.some(r => /queue full/.test(r.status.text)),
        `Building Goals: no more than the Queue Limit of its own entries, the rows taking turns [${kinds}]`);
      ask('buildauto.setEnabled', { enabled: false });
      {
        // 1.36.1 (Gario: "I have 2 builders ... it gets stuck doing just 1 builder demolishing"): with two builders
        // it demolishes two of the extra Farms at once, each farm's later levels queued behind it, and they finish.
        const keepB = JSON.parse(JSON.stringify(city.buildings)), keepQ = Q.list(city).splice(0);
        for (const pos of Object.keys(city.buildings)) if (Number(pos) >= 0) delete city.buildings[pos];
        for (let i = 0; i < 12; i++) city.buildings[1001 + i] = { typeId: 7, level: 10, status: 0, startTime: 0, endTime: 0 };
        const two = G.items.buildSlots(pb);
        ask('buildauto.saveConfig', { rows: [{ type: 7, count: 8, level: 10, removeExtra: true }], queueLimit: 6 });
        ask('buildauto.setEnabled', { enabled: true });
        const working = Object.entries(city.buildings).filter(([, b]) => b.status).map(([pos]) => Number(pos));
        const qn = Q.list(city).length, queuedOn = new Set(Q.list(city).map(q => q.pos)), farms = Object.values(city.buildings).filter(b => b.typeId === 7).length;
        run();
        ok(two === 2 && farms === 12 && working.length === 2 && qn === 6 && queuedOn.size >= 2 && same(levels(7), Array(8).fill(10)),
          `Building Goals keeps both builders demolishing: two extra Farms at once (${working.length} working, its queue on ${queuedOn.size} of them; slots ${two}, farms ${farms}, queued ${qn}), till 8 are left [${levels(7)}]`);
        ask('buildauto.setEnabled', { enabled: false });
        for (const pos of Object.keys(city.buildings)) delete city.buildings[pos];
        Object.assign(city.buildings, keepB); Q.list(city).splice(0, Infinity, ...keepQ);
      }
      for (const q of [...Q.list(city)]) Q.cancel(city, q.id);
      for (const [pos, b] of Object.entries(city.buildings)) if (b.status) L.cancel(city, Number(pos));
      for (const k of ['food', 'wood', 'stone', 'iron']) city.res[k] = 0;
      const poor = ask('buildauto.setEnabled', { enabled: true });
      ok(poor.ok === 1 && poor.rows.every(r => r.status.key === 'wait' && /Needs more/.test(r.status.text)) && !Q.list(city).length && !Object.values(city.buildings).some(b => b.status),
        'Building Goals: a step the city can\'t pay for waits (and says why)');
      ask('buildauto.setEnabled', { enabled: false });
      const cleaned = ask('buildauto.saveConfig', { rows: [{ type: 31, count: 5, level: 10, removeExtra: true }, { type: 31, count: 1, level: 3 }, { type: 99, count: 1, level: 1 }, { type: 25, count: 4, level: 3, removeExtra: true }, { type: 1, count: 50, level: 0 }] });
      ok(same(cleaned.rows.map(r => [r.type, r.count, r.level, r.removeExtra]), [[31, 1, 10, false], [25, 1, 3, true], [1, 6, 1, false]]),
        'Building Goals: one row a type; the Town Hall and Walls one and never demolished; unique buildings one; Cottages up to their limit');
      // Auto complete when under 5 minutes (Fox, Dec 24 2026): the free finish, taken for the lord as soon as a building
      // has that long left (his own too, with Building Goals off), and never where the free finish is off for buildings.
      {
        const [bp1, bp2] = Object.entries(city.buildings).filter(([, b]) => b.typeId === 2 && !b.status && b.level < 9).map(([pos]) => Number(pos));
        const B1 = city.buildings[bp1], B2 = city.buildings[bp2], lv1 = B1.level, lv2 = B2.level, t0 = G.now(), offWas = G.rules.freeSpeedupOff;
        Object.assign(B1, { status: 1, startTime: t0 - 1000, endTime: t0 + 200e3, cost: null });
        Object.assign(B2, { status: 1, startTime: t0 - 1000, endTime: t0 + 400e3, cost: null });
        G.buildAuto.tick(city, pb, G.now());
        const notYet = B1.status === 1;
        const opt = ask('buildauto.setOptions', { autoFinish: true });
        const fin1 = B1.status === 0 && B1.level === lv1 + 1, wait2 = B2.status === 1 && B2.level === lv2;
        B2.endTime = G.now() + 250e3; G.rules.freeSpeedupOff = ['troop', 'fort', 'build']; G.buildAuto.tick(city, pb, G.now());
        const offKept = B2.status === 1, offCfg = ask('buildauto.getConfig', {});
        G.rules.freeSpeedupOff = offWas; G.buildAuto.tick(city, pb, G.now());
        const fin2 = B2.status === 0 && B2.level === lv2 + 1;
        ok(notYet && opt.ok === 1 && opt.autoFinish === true && opt.enabled === false && opt.freeSeconds === 300 && fin1 && wait2 && offKept && offCfg.freeSeconds === 0 && fin2,
          'Building Goals: Auto complete finishes a building in the city once it has 5 minutes or less left, Building Goals on or not (not when the free finish is off for buildings)');
      }
      // Save to Multiple Cities (Fox, Dec 24 2026: "instead of a checkmark to save a setting to all cities, make it a
      // button that says "save to multiple cities" and then the player can select which cities to save that setting
      // to"): the city and the lord's cities chosen (another lord's left alone); applyAll, as before, all of them.
      const c2 = G.createCastle(pb, { name: 'Buildsecond' }), c3 = G.createCastle(pb, { name: 'Buildthird' });
      const stranger = Object.values(G.db.castles).find(x => x.playerId !== pb.id);
      ask('buildauto.setEnabled', { enabled: false });
      const all = ask('buildauto.saveConfig', { rows: [{ type: 2, count: 3, level: 2, removeExtra: true }], queueLimit: 7, cityIds: [c2.id, stranger.id] });
      const two = ask('buildauto.getConfig', {}, c2), three = ask('buildauto.getConfig', {}, c3);
      ok(all.applied === 2 && same(two.rows.map(r => [r.type, r.count, r.level, r.removeExtra]), [[2, 3, 2, true]]) && two.queueLimit === 7 && two.enabled === false && two.autoFinish === true
        && three.rows.length === 0 && !stranger.buildAuto?.rows?.length && same(all.cities.map(x => x.id), [city.id, c2.id, c3.id]),
        'Building Goals: Save to Multiple Cities copies the buildings, the queue limit and Auto complete to the cities chosen (each keeps its on/off)');
      ask('automation.saveConfig', { valley: [[0, 0, 0, 0, 0, 50, 0, 0, 0, 0, 0, 0]] });
      const af = ask('automation.saveConfig', { checked: [1, ...Array(19).fill(0)], autoAbandonValley: true, valleyTypesOff: [], cityIds: [c3.id] });
      const af2 = ask('automation.getConfig', {}, c2), af3 = ask('automation.getConfig', {}, c3);
      const tg = ask('troopgoal.saveConfig', { batches: [{ priority: 1, targets: [0, 77, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }], useWorkingPop: false, cityIds: [c2.id] });
      const tg2 = ask('troopgoal.getConfig', {}, c2), tg3 = ask('troopgoal.getConfig', {}, c3);
      const allAf = ask('automation.saveConfig', { applyAll: true });
      ok(af.ok === 1 && af.applied === 2 && af3.checked[0] === 1 && af3.autoAbandonValley === true && af3.enabled === false && af2.checked[0] !== 1 && af2.cities.length === 3
        && tg.applied === 2 && tg2.batches[0].targets[1] === 77 && tg3.batches?.[0]?.targets?.[1] !== 77 && allAf.applied === 3,
        'Auto Farm Items and Troop Goals: Save to Multiple Cities saves to the cities chosen (each keeps its heroes and on/off); the window lists the lord\'s cities');
      const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
      const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8'), css = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8');
      ok(js.includes('function aowBG({castleId:e})') && js.includes('{key:"build",title:"Building Production"') && js.includes('H("buildauto.saveConfig",{castleId:bCid,rows:bOut(),queueLimit:Nn(bLim),autoFinish:bFin,cityIds:Array.isArray(all)?all:void 0})')
        && js.includes('e.automated&&t.jsx(Sv,{size:13,title:"Queued by Building Goals."})') && js.includes('[e,aowSetE]=u.useState(aowE0)') && js.includes('valleyTypesOff:fe,cityIds:Array.isArray(aowA)?aowA:void 0}')
        && js.includes('className:"dlg-select auto-city"') && css.includes('.ba-thead,.ba-row{') && css.includes('.auto-cityrow{')
        && js.includes('function aowMSel({cities:e,current:n,note:d,onSave:s,onClose:a})') && js.split('children:"Save to Multiple Cities"}),').length === 5 && !js.includes('"Apply to all cities"')
        && js.includes('maxStackMinutes:Nn(aowMaxStack),cityIds:Array.isArray(T)?T:void 0})') && js.includes('H("buildauto.setOptions",{castleId:bCid,autoFinish:A})') && css.includes('.aow-ms-list{'),
        'the web client: a Building Production card opens Building Goals (with Auto complete); Auto Farm Items has a City picker; Troop Goals, Auto Farm Items and Building Goals each have Save to Multiple Cities');
      // The shop sells up to 9999 at once (Fox, Dec 24 2026: "increase the max amount of items purchasable from the shop
      // to 9999 from 999"): the Purchase window's box takes four digits.
      city.res.gold = 1e12; const had = pb.items?.['hero.reset.1'] || 0;
      const lots = ask('shop.buyPooled', { itemId: 'hero.reset.1', amount: 9999 }), over = ask('shop.buyPooled', { itemId: 'hero.reset.1', amount: 10000 });
      ok(lots.ok === 1 && lots.count === had + 9999 && over.ok !== 1 && js.includes('maxLength:4,onChange:j=>r(j.target.value.replace(/[^0-9]/g,"").slice(0,4))') && !js.includes('value:l,maxLength:3,onChange:j=>r('),
        'the shop sells up to 9999 of an item at once, and its Purchase window takes four digits');
    }
    {
      // Age of War: Troop Goals and Coordinated Attacks, through the handlers with a stand-in connection.
      const G = srv.game, world = require('../src/game/world');
      const acct = { name: 'Autoy', createdAt: G.now(), playerId: null }; G.db.accounts.autoy = acct;
      const pa = G.createPlayer(acct), city = G.castlesOf(pa)[0];
      const replies = []; const conn = { id: 'auto-test', player: pa, ip: 'test', closed: false, send: (cmd, data) => replies.push({ cmd, data }), close(){} };
      const ask = (cmd, data) => { replies.length = 0; G.handle(conn, cmd, { ...data, castleId: city.id, packageId: 1 }); return replies.find(r => r.cmd === cmd)?.data; };
      city.buildings[20] = { typeId: 2, level: 5, status: 0, startTime: 0, endTime: 0 };    // Barracks
      city.buildings[21] = { typeId: 29, level: 3, status: 0, startTime: 0, endTime: 0 };   // Rally Spot
      for (const k of ['food', 'wood', 'stone', 'iron']) city.res[k] = 1e7;
      city.pop = 5000;
      const off = ask('troopgoal.getConfig', {});
      const saved = ask('troopgoal.saveConfig', { batches: [{ priority: 1, targets: [0, 300, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }], useWorkingPop: false });
      const on = ask('troopgoal.setEnabled', { enabled: true });
      const q = G.troops.queues(city), warriors = Object.values(q).flat().filter(x => x.type === 3).reduce((s, x) => s + x.num, 0);
      const after = ask('troopgoal.getConfig', {});
      ok(off.ok === 1 && off.troopOrder.length === 12 && saved.ok === 1 && on.ok === 1 && on.running === 0 && warriors === 300 && after.queued[1] === 300,
        `Troop Goals: the running batch queues the Warriors still short of the target across the Barracks (queued counts toward it, so it's then met) (${[off.ok, off.troopOrder?.length, saved.ok, on.ok, on.running, warriors, after.queued?.[1], JSON.stringify(Object.fromEntries(Object.entries(q).map(([k, v]) => [k, v.map(x => x.type + 'x' + x.num)])))]})`);
      // 1.29.0 (Fox, Dec 27 2026: "Add the (On) that is on the Building and Autofarm menus to the troop building menu as
      // well. Also add an (enable all) and (disable all) button."): Troop Goals' replies list the cities and which have it
      // on, and each of Troop Goals, Building Goals and Auto Farm Items turns on in every city that can, and off in all.
      {
        const c2 = G.createCastle(pa, { name: 'Allsecond' });
        const askAll = (cmd, data) => { replies.length = 0; G.handle(conn, cmd, { ...data, castleId: city.id, packageId: 1 }); return replies.find(r => r.cmd === cmd)?.data; };
        const onOf = r => Object.fromEntries((r?.cities || []).map(x => [x.id, x.enabled]));
        const tgCfg = askAll('troopgoal.getConfig', {}), tgOn = askAll('troopgoal.setEnabledAll', { enabled: true });
        const tgSw = askAll('troopgoal.setEnabled', { enabled: true }), tgOff = askAll('troopgoal.setEnabledAll', { enabled: false });
        const troops = tgCfg?.cities?.length === G.castlesOf(pa).length && tgOn?.done === 1 && tgOn.skipped?.[0]?.name === 'Allsecond' && tgOn.skipped[0].why === 'no Barracks'
          && onOf(tgOn)[city.id] === true && onOf(tgOn)[c2.id] === false && tgOn.enabled === true && onOf(tgSw)[city.id] === true
          && tgOff?.done === G.castlesOf(pa).length && !tgOff.skipped.length && Object.values(onOf(tgOff)).every(v => v === false) && !city.troopGoal.enabled;
        const baWas = JSON.stringify(city.buildAuto || null);
        askAll('buildauto.saveConfig', { rows: [{ type: 2, count: 1, level: 1 }] });
        const baOn = askAll('buildauto.setEnabledAll', { enabled: true }), baOff = askAll('buildauto.setEnabledAll', { enabled: false });
        const build = baOn?.done === 1 && baOn.skipped?.[0]?.why === 'no buildings in its goals' && onOf(baOn)[city.id] === true && onOf(baOn)[c2.id] === false
          && baOff?.done === G.castlesOf(pa).length && !city.buildAuto.enabled;
        if (baWas === 'null') delete city.buildAuto; else city.buildAuto = JSON.parse(baWas);
        const autoWas = JSON.stringify(city.automation || null);
        city.automation = { ...(city.automation || { checked: [], autoAbandonValley: false, noReport: false, enabled: false, excluded: [] }), checked: [true] };
        const afOn = askAll('automation.setEnabledAll', { enabled: true }), afOff = askAll('automation.setEnabledAll', { enabled: false });
        const farm = afOn?.done === 1 && afOn.skipped?.[0]?.why === 'no Rally Spot' && onOf(afOn)[city.id] === true && afOff?.done === G.castlesOf(pa).length && !city.automation.enabled;
        if (autoWas === 'null') delete city.automation; else city.automation = JSON.parse(autoWas);
        G.abandonCastle(pa, c2);
        ok(troops && build && farm, `Troop Goals' city list says which cities have it on; Enable all turns Troop Goals, Building Goals and Auto Farm Items on in every city that can (naming the ones that can't and why), Disable all off in all (${[troops, build, farm]})`);
        // 1.32.1 (Fox, Dec 27 2026: "I think the all enable and all disable buttons are not visible"): Auto Farm Items
        // places every control absolutely, so its two have a place of their own, under the Enabled/Disabled button.
        const pub = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
        const js = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8'), css = fs.readFileSync(path.join(pub, 'assets', html.match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8');
        const afBtn = k => new RegExp(`className:"hos-btn aow-allbtn aow-af-all aow-af-${k} no-drag",type:"button",title:"[^"]+",onClick:\\(\\)=>aowAfAll\\(!${k === 'en' ? 0 : 1}\\)`).test(js);
        const at = (sel, re) => (css.match(new RegExp(sel.replace(/[.]/g, '\\.') + '\\{[^}]*\\}', 'g')) || []).some(r => re.test(r));
        ok(afBtn('en') && afBtn('dis') && at('.auto-win .aow-af-all', /position:absolute;top:566px/) && at('.auto-win .aow-af-en', /left:18px/) && at('.auto-win .aow-af-dis', /left:121px/)
          && (css.match(/\.auto-win\{height:min\((\d+)px/g) || []).at(-1) === '.auto-win{height:min(614px',
          "Auto Farm Items' Enable all and Disable all sit under its Enabled/Disabled button (the window 42 px taller), not behind its title");
      }
      // 1.30.0 (Fox, Dec 27 2026: "can we get recall all button next to the troop movements ... one big button matching the
      // length of all the waves"): the Troops tab's Recall all, as tall as the marches, asks first, then recalls each.
      {
        const pubR = path.join(__dirname, '..', 'public'), htmlR = fs.readFileSync(path.join(pubR, 'index.html'), 'utf8');
        const jsR = fs.readFileSync(path.join(pubR, 'assets', htmlR.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8'), cssR = fs.readFileSync(path.join(pubR, 'assets', htmlR.match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8');
        ok(/function aowRA\(\{list:e,castleId:n,onRecalled:s\}\)/.test(jsR) && jsR.includes('H("army.callBackArmy",{castleId:n,armyId:Number(x.armyId)})') && jsR.includes('"Recall All Troops"')
          && jsR.includes('aowRec.length>1&&t.jsx("div",{className:"aow-recall-all no-drag"') && jsR.includes('(y.filter(R=>R&&R.direction===1))') && jsR.includes('querySelector(".btb-rows")')
          && /\.aow-recall-all\{position:absolute;left:428px/.test(cssR) && /\.hud-lab \.aow-recall-all\{/.test(cssR),
          'the Troops tab has Recall all beside the marches when two or more can be recalled: as tall as the list, it asks first, then recalls each going out');
        // 1.34.0: the tab lists armies stationed away (in a lord's valley, or an ally's city) as "Stationed", with Recall;
        // Recall all leaves them be.
        ok(jsR.includes('y=(a||[]).filter(R=>R&&(x==null||R.startFieldId===x))') && jsR.includes('aowSt=e.direction===3') && jsR.includes('children:aowSt?"Stationed":camping?"Camping":l.verb')
          && jsR.includes('{pct:1,remain:0}') && jsR.includes('children:aowSt?"":An(o)'),
          'the Troops tab lists stationed armies ("Stationed", with Recall), and Recall all calls back only the marches going out');
        // 1.35.1: a city the lord was in that's gone moves him to the one shown (Gotcha, Dec 28 2026: "when a city is capped
        // and abandoned, the automation and other stuff is outta order, and a restart is required"), and Give Up City
        // closes its building window; the map's Send Mail writes to the city's lord (Micron: "should probably open the
        // Write page and autofill the player's name").
        ok(jsR.includes('aowCurFix=u.useEffect(()=>{c.length&&h!=null&&!c.some(Q=>Q&&Q.id===h)&&c[0]&&m(c[0].id)},[c,h])')
          && jsR.includes('G(h)?(l(),s==="city.giveupCastle"&&aowCU&&aowCU())') && jsR.includes('Z=()=>c(t.jsx(xo,{initialTo:(N==null?void 0:N.userName)||""}),"mail")'),
          'a gone current city moves the client to the one shown (and Give Up City closes its window); the map\'s Send Mail opens Write to the city\'s lord');
      }
      ask('troopgoal.setEnabled', { enabled: false });
      // Stacks no longer than the max stack time, spread over every Barracks; only the people the fields don't need,
      // unless Use Working Population is on (Fox, Dec 5 2026).
      {
        const T = G.troops, Q = T.queues(city);
        for (const k of Object.keys(Q)) delete Q[k];
        for (const pos of [20, 22, 23]) city.buildings[pos] = { typeId: 2, level: 10, status: 0, startTime: 0, endTime: 0 };
        for (let i = 0; i < 4; i++) city.buildings[1001 + i] = { typeId: 7, level: 10, status: 0, startTime: 0, endTime: 0 };   // Farms
        const work = G.logic.rates(city, pa, G.now()).workNeeded;
        city.pop = work + 100; city.troops.militia = 0;   // (the server's own ticks can move the population a little meanwhile)
        const target = [0, 600, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        const opt = ask('troopgoal.setOptions', { maxStackMinutes: 1, useWorkingPop: false });
        const sv = ask('troopgoal.saveConfig', { batches: [{ priority: 1, targets: target }], useWorkingPop: false, maxStackMinutes: 1 });
        ask('troopgoal.setEnabled', { enabled: true });
        const total = () => Object.values(Q).flat().filter(x => x.type === 3).reduce((s, x) => s + x.num, 0);
        const spareOnly = total(), popLeft = city.pop;
        const opt2 = ask('troopgoal.setOptions', { useWorkingPop: true });
        ask('troopgoal.setEnabled', { enabled: true });   // (runs it again)
        const unit = Math.max(1, Math.floor(T.unitSeconds(city, pa, 3) + 1e-9)), cap = Math.floor(60 / unit);
        const per = [20, 22, 23].map(pos => (Q[pos] || []).reduce((s, x) => s + x.num, 0)), stacks = Object.values(Q).flat();
        const cfg2 = ask('troopgoal.getConfig', {});
        ok(work >= 500 && opt.ok === 1 && opt.maxStackMinutes === 1 && sv.ok === 1 && spareOnly >= 90 && spareOnly <= 100 && Math.abs(popLeft - work) < 10 && opt2.useWorkingPop === true
          && total() === 600 && stacks.every(x => x.num <= cap && x.num * unit <= 60) && per.every(n => n > 0) && Math.max(...per) - Math.min(...per) <= cap
          && cfg2.maxStackMinutes === 1 && cfg2.useWorkingPop === true,
          `Troop Goals: stacks of at most the max stack time (1 minute here) spread evenly over all three Barracks; with Use Working Population off only the people the fields don't need train, on it draws on the workers too [${per.join(', ')}; spare ${spareOnly}]`);
        ask('troopgoal.setEnabled', { enabled: false });
        for (const k of Object.keys(Q)) delete Q[k];
        for (const pos of [22, 23, 1001, 1002, 1003, 1004]) delete city.buildings[pos];
        city.buildings[20].level = 5; city.pop = 5000;
      }
      // Coordinated Attacks: a level 1 NPC city preset of 100 Warriors, sent with the free hero to the nearest one.
      city.troops.militia = 1000;
      const hero = { ...G.heroes.makeHero(5, null, new Set()), id: G.store.id(), status: 0 }; G.heroes.list(city).push(hero);
      const npcPreset = Array.from({ length: 10 }, (_, i) => i === 0 ? [0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] : Array(12).fill(0));
      const checked = Array.from({ length: 20 }, (_, i) => (i === 10 ? 1 : 0));
      const cfgd = ask('automation.saveConfig', { valley: [], npc: npcPreset, checked, autoAbandonValley: true, noReport: false, valleyTypesOff: [6] });
      const en = ask('automation.setEnabled', { enabled: true });
      G.webTick(G.now() + 60000);
      const sent = Object.values(G.armies.list()).find(a => a.castleId === city.id);
      const tgt = sent && world.tileAt(G.store, sent.target);
      const got = ask('automation.getConfig', {});
      ok(cfgd.ok === 1 && cfgd.checked[10] === 1 && en.ok === 1 && sent && sent.auto && sent.troops.militia === 100 && sent.heroId === hero.id && tgt.type === world.T.NPC && tgt.level === 1
        && got.heroes.some(h => h.id === hero.id) && got.valleyTypesOff.join() === '6' && got.marchLimit > 0,
        'Coordinated Attacks: the preset goes with a free hero to the nearest NPC city of a ticked level' + (sent ? '' : ` [${JSON.stringify(en)}]`));
      const ex = ask('automation.setHeroExcluded', { heroId: hero.id, excluded: true });
      ok(ex.ok === 1 && G.castlesOf(pa)[0].automation.excluded.includes(hero.id), 'a hero can be left out of Coordinated Attacks');
      { // Fox (Dec 23 2026): '"Coordinate attacks" should be changed to "Auto Farm Items"' (patch-auto-farm-name.py)
        const pubN = path.join(__dirname, '..', 'public'), jsN = fs.readFileSync(path.join(pubN, 'assets', fs.readFileSync(path.join(pubN, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(jsN.includes('key:"attack",title:"Auto Farm Items",desc:"Automates item farming by resetting NPC troop counts after every wave. Does not affect loyalty at all."')
          && jsN.includes('className:"auto-title ui-drag-handle",children:"Auto Farm Items"}') && !/Coordinated Attack/i.test(jsN),
          'the Automation window calls Coordinated Attacks "Auto Farm Items" everywhere, with the new description'); }
      ask('automation.setEnabled', { enabled: false });
      // The presets are the lord's, shared by all his cities (Fox, Nov 29 2026: "Attack presets for the automated attack
      // function should be shared between cities"); each city keeps its own ticks, on/off and heroes left out.
      { const c2 = G.createCastle(pa, { name: 'Autoy Two' });
        const ask2 = (cmd, data) => { replies.length = 0; G.handle(conn, cmd, { ...data, castleId: c2.id, packageId: 1 }); return replies.find(r => r.cmd === cmd)?.data; };
        const seen2 = ask2('automation.getConfig', {});
        const vp = Array.from({ length: 10 }, (_, i) => i === 2 ? [0, 0, 0, 0, 0, 150, 0, 0, 0, 0, 0, 0] : Array(12).fill(0));
        const sv2 = ask2('automation.saveConfig', { valley: vp, npc: npcPreset, checked: Array(20).fill(0) });
        const seen1 = ask('automation.getConfig', {});
        // emptying a preset in one city unticks that level in the others
        const cleared = ask2('automation.saveConfig', { npc: Array.from({ length: 10 }, () => Array(12).fill(0)) }), c1ticks = city.automation.checked[10];
        ok(seen2.npc[0][1] === 100 && sv2.ok === 1 && seen1.valley[2][5] === 150 && seen1.npc[0][1] === 100 && seen1.checked[10] === 1 && seen2.checked[10] === 0
          && !city.automation.excluded.includes(undefined) && city.automation.excluded.includes(hero.id) && !(c2.automation.excluded || []).length && cleared.ok === 1 && c1ticks === false,
          'Coordinated Attacks presets are shared by all of a lord\'s cities: a preset saved in one shows in the other; each city keeps its own ticked levels and heroes left out; a preset emptied unticks its level everywhere');
        // a lord whose cities each had their own presets: each level takes the first city's that has one
        city.automation.valley = vp; city.automation.npc = []; c2.automation.valley = [];
        c2.automation.npc = Array.from({ length: 10 }, (_, i) => i === 3 ? [0, 0, 0, 0, 0, 0, 0, 0, 0, 900, 0, 0] : Array(12).fill(0));
        delete pa.autoPresets; const mig = ask('automation.getConfig', {});
        ok(mig.valley[2][5] === 150 && mig.npc[3][9] === 900 && !('valley' in city.automation) && !('npc' in c2.automation), 'presets kept per city before carry over to the shared ones (each level from the first city that had one)');
        // Each city's own valley types (Fox, Nov 30 2026: "Each city should be able to select which valley types it hits").
        const t2 = ask2('automation.saveConfig', { valleyTypesOff: [1, 2, 99] }), t1 = ask('automation.getConfig', {}), t2b = ask2('automation.getConfig', {});
        pa.autoValleyTypesOff = [3]; const c3 = G.createCastle(pa, { name: 'Autoy Three' });
        replies.length = 0; G.handle(conn, 'automation.getConfig', { castleId: c3.id, packageId: 1 }); const t3 = replies.find(r => r.cmd === 'automation.getConfig')?.data;
        delete pa.autoValleyTypesOff;
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(t2.ok === 1 && t2.valleyTypesOff.join() === '1,2' && t2b.valleyTypesOff.join() === '1,2' && t1.valleyTypesOff.join() === '6' && city.automation.valleyTypesOff.join() === '6'
          && t3.valleyTypesOff.join() === '3' && !('valleyTypesOff' in (c3.automation || {})) && js.includes('children:"Valley types this city may auto farm"'),
          'each city has its own valley types: one city\'s choice leaves the other\'s alone, and a city that hasn\'t chosen keeps the lord\'s from before'); }

      // Waves per valley (Fox, Nov 30 2026: "add a selector that allows the player to choose waves per target valley
      // (1-10) based on their rally spot level for that city. And barbarian npc's will work how they did before
      // 0.1.125"): up to that many of the city's armies at the nearest valley at once, the rest at the next ones; an
      // NPC city one army of the lord's at a time. Every free slot goes at once.
      { const clear = () => { for (const x of Object.values(G.armies.list()).filter(x => x.playerId === pa.id)) delete G.armies.list()[x.id]; for (const h of G.heroes.list(city)) h.status = 0; };
        clear(); city.automation.excluded = [];
        while (G.heroes.list(city).length < 12) G.heroes.list(city).push({ ...G.heroes.makeHero(5, null, new Set()), id: G.store.id(), status: 0 });
        city.troops.militia = 100000;
        const { VALLEY_RES } = require('../src/game/armies'), { x: cx, y: cy } = world.xy(city.fieldId);
        // (the nearest free valley of a type and level with at least 3 free ones in reach, so that one wave each has three
        // to go to whatever earlier checks left the map like: 1.20.7)
        const RAD = Math.max(1, Math.min(60, Number(G.rules.automation?.radius) || 25)), groups = new Map();
        for (let dy = -RAD; dy <= RAD; dy++) for (let dx = -RAD; dx <= RAD; dx++){
          const t = world.tileAt(G.store, world.idOf(cx + dx, cy + dy)), d2 = dx * dx + dy * dy;
          if (!VALLEY_RES[t.type] || t.ownerCastle || !(t.level >= 1) || d2 > RAD * RAD) continue;
          const k = t.type + ':' + t.level; if (!groups.has(k)) groups.set(k, []); groups.get(k).push({ t, d2 });
        }
        let near = null, nearCount = 0;
        let nearGroup = null;
        for (const g of groups.values()) if (g.length >= 3){ const m = g.reduce((a, b) => b.d2 < a.d2 ? b : a); if (!near || m.d2 < near.d2){ near = m; nearCount = g.length; nearGroup = g; } }
        const nearest = new Set(nearGroup.filter(v => v.d2 === near.d2).map(v => v.t.id)), inGroup = new Set(nearGroup.map(v => v.t.id));   // (valleys as near as each other: either may come first)
        const vp = Array.from({ length: 10 }, (_, i) => i === near.t.level - 1 ? [0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] : Array(12).fill(0));
        const ck = Array.from({ length: 20 }, (_, i) => (i === near.t.level - 1 ? 1 : 0)), slots = G.armies.rallyLevel(city) * G.rules.rallyArmiesPerLevel;
        const sv = ask('automation.saveConfig', { valley: vp, checked: ck, autoAbandonValley: true, noReport: true, valleyTypesOff: [1, 2, 3, 4, 5, 6, 10].filter(t => t !== near.t.type) });
        let tk = 120000;   // (webTick looks every rules.automation.tickMs: each run a later moment)
        const run = () => { ask('automation.setEnabled', { enabled: true }); G.webTick(G.now() + (tk += 60000)); ask('automation.setEnabled', { enabled: false }); const w = Object.values(G.armies.list()).filter(x => x.castleId === city.id); clear(); return w; };
        const one = run();
        const sv3 = ask('automation.saveConfig', { valleyWaves: 3 }), three = run(), big = ask('automation.saveConfig', { valleyWaves: 99 });
        ok(sv.ok === 1 && sv.valleyWaves === 1 && sv.maxValleyWaves === slots && slots === 3 && one.length === 3 && one.every(x => inGroup.has(x.target)) && one.some(x => nearest.has(x.target)) && new Set(one.map(x => x.target)).size === 3
          && sv3.valleyWaves === 3 && three.length === 3 && nearest.has(three[0].target) && three.every(x => x.target === three[0].target && x.auto?.abandon) && big.valleyWaves === slots,
          `Waves per valley: 1 (the first choice) sends one army to each of the nearest valleys; ${slots} (this Rally Spot's most) sends every one to the nearest (a level ${near.t.level} ${['', 'Forest', 'Desert', 'Hill', 'Swamp', 'Grassland', 'Lake'][near.t.type]} ${Math.sqrt(near.d2).toFixed(1)} miles away); more than the Rally Spot sends is cut to it`
          + ` [${JSON.stringify({ sv: [sv.ok, sv.valleyWaves, sv.maxValleyWaves], one: one.map(x => nearGroup.find(v => v.t.id === x.target)?.d2 ?? -1), three: three.map(x => nearGroup.find(v => v.t.id === x.target)?.d2 ?? -1), nearest: [...nearest].length, d2: near.d2, inReach: nearCount, big: big.valleyWaves })}]`);
        // barbarian cities take the Waves per Target too, with No Capture (Fox, Dec 5 2026: "The automated attack function
        // should use the waves per valley selector for attacking npc cities as well ... It should act as if I used the
        // no capture button")
        const np = Array.from({ length: 10 }, (_, i) => i === 0 ? [0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] : Array(12).fill(0));
        ask('automation.saveConfig', { npc: np, checked: Array.from({ length: 20 }, (_, i) => (i === 10 ? 1 : 0)), valleyWaves: 1 });
        const npc1 = run();
        ask('automation.saveConfig', { valleyWaves: 3 });
        const npcs = run();
        ok(npc1.length === 3 && new Set(npc1.map(x => x.target)).size === 3 && npcs.length === 3 && new Set(npcs.map(x => x.target)).size === 1
          && npcs.every(x => world.tileAt(G.store, x.target).type === world.T.NPC && x.noCapture === true && x.auto),
          `barbarian cities take the Waves per Target too, with No Capture: 1 sends ${npc1.length} armies to ${new Set(npc1.map(x => x.target)).size} cities, 3 sends ${npcs.length} to ${new Set(npcs.map(x => x.target)).size}`);
        // A valley with an army marching to or from it doesn't level up at the daily reset: it keeps its level and its
        // garrison, so a wave sent the day before fights what it was sent for (Fox, Dec 8 2026: "make it so that a valley
        // with troops marching to or from it does not level up on reset"; 1.11.9 turned such a wave back instead). The
        // reset after the last of them is gone, it rejoins the other valleys' cycle.
        { ask('automation.saveConfig', { valley: vp, checked: ck, valleyWaves: 1, noReport: false });
          ask('automation.setEnabled', { enabled: true }); G.webTick(G.now() + (tk += 60000)); ask('automation.setEnabled', { enabled: false });
          const sent = Object.values(G.armies.list()).filter(x => x.castleId === city.id && x.auto), w = sent.find(x => x.target === near.t.id);
          const DAY = 86400000, from = Math.max(G.now(), w?.startTime || 0), hd0 = G.db.valleyHoldDay;
          const next = require('../src/game/daily').next(G.rules, from) + 1000, lv0 = world.tileAt(G.store, near.t.id, from).level;
          const natural1 = world.naturalTile(G.db.seed, near.t.id, next).level, garrison0 = JSON.stringify(G.npc.full(world.tileAt(G.store, near.t.id, from), from).troops);
          const troops0 = JSON.stringify(w?.troops), res0 = { ...city.res }, resAt0 = city.resAt, pop0 = city.pop;
          w.reachTime = next; G.moveArmies(next);
          // (the arrival settled the city a day ahead: its upkeep and production back as they were for the checks below)
          Object.assign(city, { res: res0, resAt: resAt0, pop: pop0 });
          const held = world.tileAt(G.store, near.t.id, next), after = G.armies.list()[w.id];
          const at = `(${world.xy(near.t.id).x},${world.xy(near.t.id).y})`, fought = G.journal.list(pa.id, { kinds: ['auto'] }).some(l => /^(Won|Lost) an automated attack at /.test(l.s) && l.s.includes(`Lv.${lv0}${at}`));
          const garrison1 = JSON.stringify(G.npc.full(held, next).troops);
          // (and after the waves are home, the next reset gives it back to the cycle)
          clear(); G.armies.holdValleys(next + DAY); const back = world.tileAt(G.store, near.t.id, next + DAY), natural2 = world.naturalTile(G.db.seed, near.t.id, next + DAY).level;
          G.db.valleyHoldDay = hd0;
          ok(natural1 !== lv0 && held.level === lv0 && !!held.hold && garrison1 === garrison0 && fought && (!after || after.direction === 2)
            && !G.db.tiles[near.t.id] && back.level === natural2,
            `a valley a wave was marching to at the daily reset stays level ${lv0} (the others went to ${natural1}) with its garrison, and the wave fights it; the reset after, with no army on its way, it is level ${back.level} as the map has it`
            + ` [${JSON.stringify({ lv0, natural1, held: held.level, hold: held.hold, g: garrison0 === garrison1, fought, dir: after?.direction, back: back.level, natural2 })}]`);
          // (back to the barbarian cities' set-up, which the No Report check below farms)
          clear(); ask('automation.saveConfig', { npc: np, checked: Array.from({ length: 20 }, (_, i) => (i === 10 ? 1 : 0)), valleyWaves: 3 }); }
        // No Report is the lord's: every city's, and armies already out obey it (Fox, Dec 5 2026: "the no report checkmark
        // on the automated attacks should make it so there are no reports generated for the automated attacks")
        { ask('automation.saveConfig', { noReport: false });
          ask('automation.setEnabled', { enabled: true }); G.webTick(G.now() + (tk += 60000)); ask('automation.setEnabled', { enabled: false });
          const out = Object.values(G.armies.list()).filter(x => x.castleId === city.id && x.auto);
          const on = ask('automation.saveConfig', { noReport: true }), n0 = G.reports.list(pa).length, t1 = G.now() + (tk += 60000);
          for (const x of out) x.reachTime = Math.min(x.reachTime, t1 - 1);
          G.moveArmies(t1);
          const fought = out.filter(x => !G.armies.list()[x.id] || G.armies.list()[x.id].direction !== 1).length;
          const other = G.createCastle(pa, { name: 'Quiet Two' });
          replies.length = 0; G.handle(conn, 'automation.getConfig', { castleId: other.id, packageId: 1 }); const oc = replies.find(r => r.cmd === 'automation.getConfig')?.data;
          const ja = G.journal.list(pa.id, { kinds: ['auto'] }).map(l => l.s);
          ok(ja.some(l => /^Sent an automated attack from /.test(l)) && ja.some(l => /^(Won|Lost) an automated attack at /.test(l)),
            `Coordinated Attacks' waves are in the lord's journal even with No Report (${ja.slice(0, 2).join(' | ')})`);
          ok(out.length > 0 && fought === out.length && on.noReport === true && G.reports.list(pa).length === n0 && oc.noReport === true && pa.autoNoReport === true,
            `No Report covers all the lord's cities and the waves already out: ${out.length} waves arrived after it was ticked and wrote ${G.reports.list(pa).length - n0} reports`);
          clear(); ask('automation.saveConfig', { noReport: false });
          replies.length = 0; G.handle(conn, 'city.giveupCastle', { castleId: other.id, packageId: 1 }); }
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        { const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8'), pl = (html.match(/\/assets\/(aow-swf-[0-9a-f]+\.js)/) || [])[1];
          ok(!!pl && fs.existsSync(path.join(pub, 'assets', pl)) && html.indexOf(pl) < html.indexOf('index-aow') && js.includes('aowConstrSites') && js.includes('ConstrctuonFront.swf'),
            'the town plays the retail construction animation: the SWF player loads before the bundle, which puts it on buildings being built (patch-construction-anim.py)');
          // (and on the queued ones: Fox, Dec 5 2026, "the building animation should also apply to buildings that are in que")
          ok(js.includes('function aowQueuedAt(') && js.includes('aowSitesIn(_,n&&n.buildingQueues)') && js.includes('aowSitesOut(k,s&&s.buildingQueues)'),
            'buildings waiting in the building queue have the construction site too, empty plots queued for a new building included (patch-queued-construction.py)');
          // (and their windows act like a building being built: Fox, Dec 5 2026, "buildings that are in que should act
          // like a building being built and only have the speedup and cancel option available")
          ok(js.includes('function aowQueuedOf(') && js.includes('children:!I&&aowQ.length?') && js.includes('H("castle.cancelBuildingQueue",{castleId:l,queueId:q.id})')
            && js.includes('t.jsx(Bs,{kind:"queue",castleId:l,queueId:q.id') && js.includes('!I&&!aowQ.length&&oe&&') && js.includes('aowQueuedPlot(n,N)?t.jsx(zs,{positionId:N})'),
            'a queued building\'s window shows it queued with only Speed Up and Cancel (no Upgrade or Demolish), and a queued empty plot opens its building\'s window (patch-queued-building-window.py)'); }
        // Updates that carry a whole state go at most once a second for each city or hero (rules.pushEveryMs, 1.10.2; Fox,
        // Dec 5 2026: "I and a couple other players just started noticing some lag today"): the first at once, the
        // latest at the end of the second; a hero added or removed drops his held update; the web client takes army
        // lists and hero updates without reloading the whole game, and reloads at most every 2.5 s for the rest.
        { const sent = [], was = G.online.get(pa.id), fc = { id: 'push-test', player: pa, ip: 'test', closed: false, send: (cmd, data) => sent.push({ cmd, data, at: Date.now() }), close(){} };
          G.online.set(pa.id, fc);
          const other = G.createCastle(pa, { name: 'Push Two' }), h = G.heroes.list(city)[0], t0 = Date.now();
          for (let i = 0; i < 3; i++){ G.pushArmies(pa); city.res.food = 1000 + i; G.pushResources(city); G.pushHero(city, h, 2); }
          G.pushResources(other); G.pushHero(city, h, 1);
          const now1 = sent.map(x => x.cmd);
          await sleep(1300);
          const later = sent.slice(now1.length);
          G.online.set(pa.id, was); if (!was) G.online.delete(pa.id);
          replies.length = 0; G.handle(conn, 'city.giveupCastle', { castleId: other.id, packageId: 1 });
          const cnt = (list, c) => list.filter(x => x === c || x.cmd === c).length;
          ok(cnt(now1, 'server.SelfArmysUpdate') === 1 && cnt(now1, 'server.ResourceUpdate') === 2 && cnt(now1, 'server.HeroUpdate') === 2
            && cnt(later, 'server.SelfArmysUpdate') === 1 && cnt(later, 'server.ResourceUpdate') === 1 && later.find(x => x.cmd === 'server.ResourceUpdate').data.castleId === city.id
            && later.find(x => x.cmd === 'server.ResourceUpdate').data.resource.food.amount >= 1002 && cnt(later, 'server.HeroUpdate') === 0 && later.filter(x => /^server\.(SelfArmys|Resource|Hero)Update$/.test(x.cmd)).every(x => x.at - t0 >= 900)
            && js.includes('z==="server.SelfArmysUpdate"&&Array.isArray(Q.armys)?(x(Q.armys.filter(Boolean)),!0)') && js.includes('Math.max(400,aowStepAt+2500-Date.now())')
            // (and right after his own commands it reloads at once, as before: Fox, Dec 6 2026, a free speed-up took 2-3 s to show)
            && js.includes('e!=="common.step"&&(aowCmdAt=Date.now())') && js.includes('Date.now()-aowCmdAt<3e3?Math.max(120,aowStepAt+1e3-Date.now()):'),
            `the same update three times in a moment goes once at once and once, as it then is, a second later (each city its own); a hero removed drops his held update [${now1.join(', ')} | ${later.map(x => x.cmd).join(', ')}]`); }
        ok(js.includes('children:"Waves per target"') && js.includes('H("automation.saveConfig",{castleId:e,valleyWaves:aowV})') && js.includes('aowWs(Number(L.valleyWaves)||1),aowWms(Number(L.maxValleyWaves)||1)'),
          'the Coordinated Attacks window has a Waves per target selector, 1 to the city\'s Rally Spot armies, saved when it changes'); }
      // The Battle Calculator, raising a barbarian city on a held flat, castle skins, mail attachments, the banner.
      const simsBefore = G.reports.list(pa).filter(r => r.sim).length, reportsBefore = G.reports.list(pa).length;
      const calc = ask('army.calcBattle', { attacker: { troops: { archer: 3000 }, mt: 10, heroAtt: 80, heroLdr: 60 }, defender: { troops: { militia: 200 }, walls: 3, forts: { trap: 50 } } });
      const none = ask('army.calcBattle', { attacker: { troops: {} }, defender: {} });
      const troopsBefore = city.troops.archer || 0;
      ok(calc.ok === 1 && calc.result === 1 && calc.round >= 1 && calc.defendLostTroop.militia === 200 && none.ok < 0 && (city.troops.archer || 0) === troopsBefore,
        'the Battle Calculator works a battle out with the server\'s engine and changes nothing');
      { // ... and leaves a battle report, "Simulated Battle", in the Reports window's Other tab (Fox, Dec 3 2026); a lord keeps
        // his last 20 of them, so his real reports stay.
        const sim = G.reports.list(pa)[0], other = ask('report.receiveReportList', { reportType: 2, pageNo: 1, pageSize: 10 });
        for (let i = 0; i < 25; i++) ask('army.calcBattle', { attacker: { troops: { archer: 10 } }, defender: { troops: { militia: 5 } } });
        const sims = G.reports.list(pa).filter(r => r.sim).length, real = G.reports.list(pa).filter(r => !r.sim).length;
        ok(sim?.title === 'Simulated Battle' && sim.type === 2 && sim.sim && /<battleReport isAttack="true" isAttackSuccess="true" round="\d+"/.test(sim.content) && /<troopUnit typeId="7" count="3000" lose="\d+"\/>/.test(sim.content)
          && /<troopUnit typeId="3" count="200" lose="200"\/>/.test(sim.content) && /<troopUnit typeId="14" count="50"/.test(sim.content) && simsBefore === 0
          && JSON.stringify(other || {}).includes('Simulated Battle') && sims === 20 && real === reportsBefore,
          `the Rally Spot's calculator leaves a "Simulated Battle" battle report in the Other tab, keeping the last 20 (${sims}), and the lord's other reports stay (${real})`);
        G.reports.list(pa).splice(0, G.reports.list(pa).length, ...G.reports.list(pa).filter(r => !r.sim));
      }
      {
        // Fox, Dec 2 2026: "scout reports don't load into the calculator in the rally point. Does the calculator in the
        // rally point function properly using our war calculator?" A scout report's link loads (/report.json's calc, as
        // the server fights the place: battlecalc.js), the presets are the server's garrisons, and the calculator's
        // battle is the real one: an NPC 8 and a lord's city scouted, loaded and attacked come out the same, loss for
        // loss. The web client reads the server's own links and presets.
        const A = G.armies, db = G.db, now = Date.now(), BC = require('../src/game/battlecalc'), warWas = G.rules.war.required; G.rules.war.required = false;
        const lord = G.createPlayer({ name: 'Calcer' }, { userName: 'Calcer' }), lc = G.castlesOf(lord)[0];
        lord.createdAt = now - 9 * 86400000; lord.techs = { 7: 10, 9: 10, 10: 10, 12: 10, 13: 10, 14: 10, 16: 10 };
        const hero = { id: G.store.id(), name: 'Calchero', level: 60, exp: 0, base: { pol: 10, atk: 90, int: 50 }, added: { pol: 0, atk: 30, int: 0 }, points: 0, status: 0, loyalty: 100, leadership: 80 };
        G.heroes.list(lc).push(hero);
        const go = (mission, troops, target, heroId = 0) => { const x = { id: G.store.id(), playerId: lord.id, castleId: lc.id, heroId, mission, from: lc.fieldId, target, troops, carry: {}, loot: null, startTime: now, reachTime: now, oneWay: 1000, direction: 1, restTime: 0, noCapture: true };
          db.armies[x.id] = x; A.arrive(x, now); delete db.armies[x.id]; hero.status = 0; };
        const fightWas = G.combat.fight; let last = null; G.combat.fight = function (a, d, ...rest){ return (last = fightWas.call(this, a, d, ...rest)); };
        const lc2 = { replies: [] }, cconn = { id: 'calc-test', player: lord, ip: 'test', closed: false, send: (cmd, data) => lc2.replies.push({ cmd, data }), close(){} };
        const calcOf = (attacker, defender) => { lc2.replies.length = 0; G.handle(cconn, 'army.calcBattle', { attacker, defender, castleId: lc.id, packageId: 1 }); return lc2.replies.find(r => r.cmd === 'army.calcBattle')?.data; };
        const T = lord.techs, atk = (troops, stars = 0) => ({ troops, mt: T[9], iw: T[10], compass: T[12], hbr: T[13], archery: T[14], medicine: T[16], heroAtt: G.heroes.effective(hero, 'atk'), heroInt: G.heroes.effective(hero, 'int'), heroLdr: G.heroes.leadership(hero), heroLevel: hero.level, stars });
        const lostOf = rows => JSON.stringify(Object.fromEntries(rows.filter(x => x.lose > 0 && !x.fort && x.field !== 'arrowTower').map(x => [x.field, x.lose])));
        const same = (calc, r) => calc && calc.result === (r.attackerWon ? 1 : 0) && calc.round === r.round && JSON.stringify(calc.attackLostTroop) === lostOf(r.att) && JSON.stringify(calc.defendLostTroop) === lostOf(r.def);
        const scouted = async target => { go(3, { scouter: 5000 }, target); const rep = lord.reports[0], id = G.reports.shareId(lord, rep); return { link: G.reports.link(id), j: JSON.parse((await get('/report.json?id=' + id)).body) }; };
        let npc8 = null; for (let id = 1000; id < 640000 && !npc8; id += 211){ const tt = world.tileAt(G.store, id); if (tt.type === world.T.NPC && !tt.historic && tt.level === 8 && !G.hh.at(tt.id, now)) npc8 = tt; }   // (one with no historic hero waiting: they move daily)
        const s8 = await scouted(npc8.id), c8 = s8.j.calc, t8 = { archer: 40000, ballista: 3000 };
        const calc8 = calcOf(atk(t8), { ...c8, ...c8.tech }); go(5, t8, npc8.id, hero.id); const npcSame = same(calc8, last);
        const foe = G.createPlayer({ name: 'Calcfoe' }, { userName: 'Calcfoe' }), fc2 = G.castlesOf(foe)[0];
        foe.createdAt = now - 9 * 86400000; foe.techs = { 9: 4, 10: 6, 12: 3, 13: 2, 14: 7, 16: 5, 18: 8 };
        fc2.troops = { archer: 20000, pikemen: 5000, ballista: 500 }; fc2.forts = { trap: 3000, abatis: 2000, arrowTower: 1500, rollingLogs: 1000, rockfall: 800 };
        fc2.buildings['-2'] = { typeId: 32, level: 9, status: 0, startTime: 0, endTime: 0 };   // (level 9 Walls)
        const dh = { id: G.store.id(), name: 'Calcdef', level: 40, exp: 0, base: { pol: 10, atk: 50, int: 70 }, added: { pol: 0, atk: 0, int: 10 }, points: 0, status: 0, loyalty: 100, leadership: 50 };
        G.heroes.list(fc2).push(dh);
        const sl = await scouted(fc2.fieldId), cl = sl.j.calc, tl = { archer: 30000, ballista: 5000, swordsmen: 20000 };
        const calcL = calcOf(atk(tl, 15), { ...cl, ...cl.tech, heroAtt: G.heroes.effective(dh, 'atk'), heroInt: G.heroes.effective(dh, 'int'), heroLdr: G.heroes.leadership(dh), heroLevel: dh.level });
        go(5, tl, fc2.fieldId, hero.id); const lordSame = same(calcL, last);
        G.combat.fight = fightWas; G.rules.war.required = warWas;
        const pre = JSON.parse((await get('/calc-presets.json')).body).presets, hc14 = pre.filter(x => /^HC14 /.test(x.name)), n4 = pre.find(x => x.name === 'NPC 4');
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(/\/report\?id=[0-9a-f]{24}$/.test(s8.link) && c8.vs === 'npc' && c8.walls === 8 && c8.tech.engineering === 8 && c8.heroAtt === G.rules.npcHero[8] && c8.troops.militia > 0
          && cl.vs === 'lord' && cl.walls === 9 && cl.tech.engineering === 8 && cl.tech.archery === 7 && /defending hero/.test(cl.note) && !/its defenses/.test(cl.note) && cl.forts.trap === 3000 && npcSame && lordSame
          && calc8.fortLostTroop && Object.keys(calc8.fortLostTroop).every(k => /^1[4-8]$/.test(k))
          && pre.length === 38 && hc14.length === 12 && hc14.every(x => x.def.walls === 10 && x.def.tech.engineering === 10 && x.def.heroAtt === 735) && n4.def.heroAtt === 33 && n4.def.tech.medicine === 0
          && js.includes('fetch("/report.json?id="+encodeURIComponent($))') && js.includes('fetch("/calc-presets.json")') && js.includes('n.match(/[?&]id=([0-9a-fA-F]{24})\\b/)') && js.includes('["engineering","Engineering"]') && js.includes('label:"hero level"'),
          `the Battle Calculator loads a scout report from its link and fights as the server does: an NPC 8 and a lord's city scouted, loaded and attacked come out the same, loss for loss (${calc8?.round} and ${calcL?.round} rounds); the presets are the server's (${pre.length}: NPC 1-10, every Historic City mix behind level 10 Walls)`);
      }
      const { x: fx0, y: fy0 } = world.xy(city.fieldId);
      let flat = null;
      for (let r = 1; r < 30 && !flat; r++) for (let dx = -r; dx <= r && !flat; dx++){ const id = world.idOf(fx0 + dx, fy0 + r), t = world.tileAt(G.store, id); if (t.type === world.T.FLAT && !G.db.tiles[id]) flat = { id, t }; }
      const notHeld = ask('city.buildNpc', { fieldId: flat.id, level: 3 });
      city.valleys = [...(city.valleys || []), flat.id]; G.db.tiles[flat.id] = { type: world.T.FLAT, level: flat.t.level, ownerCastle: city.id };
      // (an army on its way there stops it; the wave that took the flat, on its way home, doesn't: Nap, Dec 14 2026: "can
      // you fix building npc's so that you dont have to wait for your wave to return before you build the npc")
      const AL = G.armies.list(), t0w = Date.now(), wave = { id: 'npcwave', playerId: pa.id, castleId: city.id, target: flat.id, mission: 1, troops: {}, startTime: t0w, reachTime: t0w + 600000, oneWay: 600000 };
      AL.npcgoing = { ...wave, id: 'npcgoing', direction: 1 };
      const going = ask('city.buildNpc', { fieldId: flat.id, level: 3 }); delete AL.npcgoing;
      AL.npcwave = { ...wave, direction: 2 };
      const raised = ask('city.buildNpc', { fieldId: flat.id, level: 3 }), nt = world.tileAt(G.store, flat.id);
      const waveHome = !!AL.npcwave; delete AL.npcwave;
      ok(notHeld.ok < 0 && going.ok < 0 && /on its way there/.test(going.errorMsg) && raised.ok === 1 && waveHome && nt.type === world.T.NPC && nt.level === 3 && !city.valleys.includes(flat.id),
        'a lord can raise a barbarian city of his chosen level on a flat he holds, while the wave that took it is still on its way home (not while an army is on its way there)');
      // After 7 days it's his flat again, so he can raise another (Fox, Dec 3 2026: "after 7 days the npc city will revert
      // to a flat and the player will own it so they can use the button again"); a wild historic hero there moves on,
      // keeping his points.
      { const D = 86400000, t0 = Date.now(), hid = [...G.hh.byField.values()][0], hs = G.db.hh[hid], was = hs.fieldId, alloc0 = JSON.stringify(hs.alloc);
        G.hh.byField.delete(was); hs.fieldId = flat.id; G.hh.byField.set(flat.id, hid);
        const early = G.armies.revertRaised(t0 + 6 * D), stillNpc = world.tileAt(G.store, flat.id).type === world.T.NPC;
        const back = G.armies.revertRaised(t0 + 7 * D + 60000), bt = world.tileAt(G.store, flat.id), rep = G.reports.list(pa).find(r => /is yours again/.test(r.title)), heldAgain = city.valleys.includes(flat.id);
        const again = ask('city.buildNpc', { fieldId: flat.id, level: 5 }), at = world.tileAt(G.store, flat.id);
        // (one changed since, here as the admin page would, stays as it is)
        G.db.tiles[flat.id] = { type: world.T.NPC, level: 5 };
        const kept = G.armies.revertRaised(t0 + 30 * D), stays = world.tileAt(G.store, flat.id).type === world.T.NPC && !G.db.raisedNpc?.[flat.id];
        ok(/In 7 days it turns back into your flat\./.test(raised.note || '') && raised.revertAt >= t0 + 7 * D - 5000 && early === 0 && stillNpc
          && back === 1 && bt.type === world.T.FLAT && bt.level === flat.t.level && bt.ownerCastle === city.id && heldAgain && rep && !G.db.raisedNpc?.[flat.id]
          && G.db.hh[hid].fieldId != null && G.db.hh[hid].fieldId !== flat.id && JSON.stringify(G.db.hh[hid].alloc) === alloc0 && !G.hh.byField.has(flat.id)
          && again.ok === 1 && at.type === world.T.NPC && at.level === 5 && kept === 0 && stays,
          `a raised barbarian city turns back into its lord's flat after 7 days (not after 6), with a report ("${rep?.title}"), and can be raised again; its wild hero moves on`);
        G.restoreTile(flat.id); }
      // From whichever of his cities he has open: it goes back to the city that raised it, and only that one could raise
      // another (1.20.3; Nap, Dec 21 2026: "when built npc's vanish after 7days your city holds the flat but you cant
      // rebuild, need to abandon the flat a recap it").
      { const nl = G.createPlayer({ name: 'Npcraiser' }, { userName: 'Npcraiser' }), n1 = G.castlesOf(nl)[0], n2 = G.createCastle(nl, { name: 'Npcother' });
        const nr = [], nconn = { id: 'npc-test', player: nl, ip: 'test', closed: false, send: (cmd, data) => nr.push({ cmd, data }), close(){} };
        const from = (c, data) => { nr.length = 0; G.handle(nconn, 'city.buildNpc', { ...data, castleId: c.id, packageId: 1 }); return nr.find(r => r.cmd === 'city.buildNpc')?.data; };
        const { x: nx, y: ny } = world.xy(n1.fieldId); let nf = null;
        for (let r = 1; r < 30 && !nf; r++) for (let dx = -r; dx <= r && !nf; dx++){ const id = world.idOf(nx + dx, ny + r), t = world.tileAt(G.store, id); if (t.type === world.T.FLAT && !G.db.tiles[id]) nf = { id, t }; }
        const none = from(n2, { fieldId: nf.id, level: 2 });
        n1.valleys = [...(n1.valleys || []), nf.id]; G.db.tiles[nf.id] = { type: world.T.FLAT, level: nf.t.level, ownerCastle: n1.id };
        const D = 86400000, t1 = Date.now(), first = from(n2, { fieldId: nf.id, level: 2 }), rec = G.db.tiles[nf.id]?.raised;
        G.armies.revertRaised(t1 + 7 * D + 60000);
        const backTo = n1.valleys.includes(nf.id) && !(n2.valleys || []).includes(nf.id) && world.tileAt(G.store, nf.id).ownerCastle === n1.id;
        const second = from(n2, { fieldId: nf.id, level: 4 }), st = world.tileAt(G.store, nf.id);
        ok(none?.ok < 0 && /One of your cities must hold the flat first/.test(none.errorMsg || '') && first?.ok === 1 && rec?.castleId === n1.id && backTo
          && second?.ok === 1 && st.type === world.T.NPC && st.level === 4 && !n1.valleys.includes(nf.id) && G.db.tiles[nf.id]?.raised?.castleId === n1.id,
          `a lord raises a barbarian city on a flat any of his cities holds, from whichever city he has open: after it turns back into ${n1.name}'s flat, he raises another from ${n2.name} (${none?.errorMsg})`);
        G.restoreTile(nf.id); if (G.db.raisedNpc) delete G.db.raisedNpc[nf.id]; }
      const locked = ask('city.setCastleSkin', { skin: 'halloween', historic: false });
      G.items.add(pa, 'player.castle.skin.halloween', 1);
      const unlock = ask('shop.useGoods', { itemId: 'player.castle.skin.halloween' });
      const worn = ask('city.setCastleSkin', { skin: 'halloween', historic: false }), hollow = ask('city.setCastleSkin', { skin: 'hollow', historic: true });
      ok(locked.ok < 0 && unlock.ok === 1 && unlock.castleSkins === 'halloween' && worn.ok === 1 && worn.castleSkin === 'halloween' && hollow.ok < 0 && !pa.items['player.castle.skin.halloween'],
        'a castle skin is unlocked by its item, then worn');
      // 1.26.4 (Fox, Dec 25 2026: "when the castle buff is applied the city does not take on the appearance of a larger
      // christmas castle"): while the Christmas Castle's buff runs, the lord's cities show on everyone's map as the
      // Christmas castle (when art/tiles/castleChristmas.png is there), and his town view's Walls as wallChristmas.webp.
      {
        const seenX = [], wconn = { id: 'xmas-watch', player: { id: 'xmas-watch' }, ip: 'test', closed: false, send: (cmd, data) => seenX.push({ cmd, data }), close(){} };
        const artWas = G.artHas; G.artHas = rel => rel === 'tiles/castleChristmas.png'; G.online.set('xmas-watch', wconn);
        const before = G.mapSkin(pa);
        G.items.add(pa, 'player.haunted.castle', 1);
        const usedX = ask('shop.useGoods', { itemId: 'player.haunted.castle' });
        const pushedOn = seenX.find(r => r.cmd === 'server.CastleSkin' && r.data.ownerPlayerId === pa.id);
        const { x: cx, y: cy } = world.xy(city.fieldId), delta = ask('common.mapDelta', { x1: cx - 1, y1: cy - 1, x2: cx + 1, y2: cy + 1 });
        const onMap = (delta?.castles || []).find(b => b.fieldId === city.fieldId);
        G.artHas = () => false; const noArt = G.mapSkin(pa); G.artHas = rel => rel === 'tiles/castleChristmas.png';
        seenX.length = 0; G.holidayTick(G.now()); const stillOn = seenX.length;
        pa.buffs.HauntedCastleBuf = G.now() - 1; G.holidayTick(G.now());
        const pushedOff = seenX.find(r => r.cmd === 'server.CastleSkin' && r.data.ownerPlayerId === pa.id);
        seenX.length = 0; G.holidayTick(G.now()); const onceOnly = seenX.length;
        // 1.26.6 (Fox, Dec 26 2026: "The visuals from the christmas castle should come from the christmas castle item
        // buff, and the christmas castle advanced item buff."): a Haunted Castle gives the same buff, but not the look;
        // a castle buff running at the first start of 1.26.6 came from a Christmas Castle and keeps it.
        delete pa.buffs.HauntedCastleBuf; delete pa.christmasLookUntil;
        G.items.add(pa, 'player.halloween.castle', 1); seenX.length = 0;
        const usedH = ask('shop.useGoods', { itemId: 'player.halloween.castle' }), stepH = ask('common.step', {});
        const haunted = usedH?.ok === 1 && G.items.castleThemeActive(pa) && !G.items.christmasLook(pa) && G.mapSkin(pa) === 'halloween'
          && !seenX.some(r => r.cmd === 'server.CastleSkin') && (stepH.playerBuffs || []).some(b => b.typeId === 'HauntedCastleBuf' && !b.look);
        const setWas = G.db.christmasLookSet; delete G.db.christmasLookSet;
        const marked = G.markChristmasLooks(G.now()), markedAgain = G.markChristmasLooks(G.now());
        const kept = marked >= 1 && markedAgain === 0 && pa.christmasLookUntil === pa.buffs.HauntedCastleBuf && G.items.christmasLook(pa);
        G.db.christmasLookSet = setWas || 1;
        G.items.add(pa, 'player.haunted.castle.adv', 1); delete pa.christmasLookUntil; delete pa.buffs.HauntedCastleBuf;
        const usedA = ask('shop.useGoods', { itemId: 'player.haunted.castle.adv' }), stepA = ask('common.step', {});
        const adv = usedA?.ok === 1 && G.items.christmasLook(pa) && pa.christmasLookUntil === pa.buffs.HauntedCastleAdvBuf
          && (stepA.playerBuffs || []).some(b => b.typeId === 'HauntedCastleAdvBuf' && b.look === 'christmas');
        ok(haunted && kept && adv, `the Christmas look comes from a Christmas Castle or Christmas Castle Adv, not a Haunted Castle (same buff); a castle buff running at the first start of 1.26.6 keeps it (${[haunted, kept, adv]})`);
        G.online.delete('xmas-watch'); G.artHas = artWas; delete pa.buffs.HauntedCastleBuf; delete pa.buffs.HauntedCastleAdvBuf; delete pa.christmasLookUntil;
        const pubX = path.join(__dirname, '..', 'public'), jsX = fs.readFileSync(path.join(pubX, 'assets', fs.readFileSync(path.join(pubX, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        const manX = JSON.parse(fs.readFileSync(path.join(pubX, 'asset-manifest.json'), 'utf8'));
        ok(before === 'halloween' && usedX?.ok === 1 && pushedOn?.data.castleSkin === 'christmas' && onMap?.castleSkin === 'christmas' && noArt === 'halloween'
          && stillOn === 0 && pushedOff?.data.castleSkin === 'halloween' && onceOnly === 0
          && jsX.includes('castleChristmas:{x:7,y:-62,w:92,h:129}') && jsX.includes('g.castleSkin==="christmas"&&b>=4&&(y="castleChristmas")') && jsX.includes('christmas:"castleChristmas"')
          && jsX.includes('aowXmasWall="/flash/ui/town/wallChristmas.webp"') && jsX.includes('a=aowXmasOn(aowPB,n)?2:') && jsX.includes('const nf=[2,4,6,8,10,12,14,16,18,20,22,24,26,28,30],') && jsX.includes('onError:k.xmas?') && jsX.includes('b.look==="christmas"') && jsX.includes('g.look==="christmas"&&/^HauntedCastle(Adv)?Buf$/.test(String(g.typeId))?Me+(g.typeId==="HauntedCastleAdvBuf"?"shop/christmascastleadv.png":"shop/christmascastle.png")') && manX.tiles.includes('/tiles/castleChristmas.png'),
          'the Christmas Castle\'s buff shows the lord\'s cities as the Christmas castle on everyone\'s map (over his skin, only with its picture in the art folder) until it runs out; the town view swaps its Walls');
      }
      const gift = G.mail.system(pa, 'A gift', 'For you'); gift.attachment = { itemId: 'consume.2.a', qty: 2 };
      const had = pa.items['consume.2.a'] || 0, claim = ask('mail.claimAttachment', { mailId: gift.id }), twice = ask('mail.claimAttachment', { mailId: gift.id });
      const read = ask('mail.readMail', { mailId: gift.id });
      ok(claim.ok === 1 && twice.ok < 0 && pa.items['consume.2.a'] === had + 2 && read.attachmentItem === 'consume.2.a' && read.attachmentClaimed === 1, 'an item attached to a mail is claimed once');
      ok(ask('alliance.setAllianceFlagColor', { color: 'blue', textColor: 'white' }).ok < 0, 'only an alliance\'s Host or Vice Host can change its banner');

      // The market: Seller offers 1,000 food for 100 gold; Buyer takes half of it, then posts an order that buys the
      // rest at that price at once. Goods arrive after the delivery time, or at once with a Merchant Fleet.
      const lordOf = name => { const ac = { name, createdAt: G.now(), playerId: null }; G.db.accounts[name.toLowerCase()] = ac; const lp = G.createPlayer(ac), lc = G.castlesOf(lp)[0];
        lc.buildings[22] = { typeId: 23, level: 3, status: 0, startTime: 0, endTime: 0 }; for (const k of ['food', 'wood', 'stone', 'iron', 'gold']) lc.res[k] = 5000;
        const out = []; const cn = { id: 'mk-' + name, player: lp, ip: 'test', closed: false, send: (cmd, data) => out.push({ cmd, data }), close(){} };
        return { p: lp, c: lc, ask: (cmd, data = {}) => { out.length = 0; G.handle(cn, cmd, { ...data, castleId: lc.id, packageId: 1 }); return out.find(r => r.cmd === cmd)?.data; } }; };
      const S = lordOf('Seller'), B = lordOf('Buyer');
      const posted = S.ask('market.postOffer', { giveResource: 'food', giveAmount: 1000, wantResource: 'gold', wantAmount: 100 });
      const board = B.ask('market.getMarket', { filterGive: 'any', filterReceive: 'any' });
      const row = board.cheapest.find(o => o.id === posted.offer.id);
      const took = B.ask('market.acceptOffer', { offerId: posted.offer.id, payAmount: 50 });
      const order = B.ask('market.postOffer', { giveResource: 'gold', giveAmount: 60, wantResource: 'food', wantAmount: 600 });
      const mineAfter = S.ask('market.getMarket', {});
      ok(posted.ok === 1 && Math.floor(S.c.res.food) === 4000 && row && row.pairCount === 1 && row.wantResource === 'gold' && took.take === 500 && took.pay === 50
        && order.matched.fills === 1 && order.matched.bought === 500 && order.matched.spent === 50 && order.offer?.giveAmount === 10 && order.offer.wantAmount === 100
        && Math.floor(B.c.res.gold) === 4890 && mineAfter.myOffers.length === 0,
        'the market: an offer holds what it gives; taking part of it, then an order at its price, fill it, and the rest of the order waits on the board');
      {
        // 1.30.1 (Fox, Dec 27 2026: "The market trade log isn't working in the admin panel"): both trades are in the
        // activity log, and the admin's Activity page (Market trades) shows them.
        const logged = G.security.events({ types: ['market'], ids: [B.p.id] }).filter(e => e.taker === 'Buyer');
        const take = logged.find(e => e.paidRes === 'gold' && e.paid === 50 && e.got === 500 && e.gotRes === 'food' && e.maker === 'Seller');
        const html = G.admin.describe(take || {});
        ok(logged.length === 2 && take && logged.every(e => e.ids.includes(S.p.id) && e.makerCity === S.c.name && e.takerCity === B.c.name)
          && /gave 50 gold to .*Seller.* for 500 food/.test(html) && /0\.1 gold a food/.test(html),
          `web market trades are in the activity log and the admin's Market trades list (${logged.length}: ${html.replace(/<[^>]+>/g, '').slice(0, 120)})`);
        // The Investigate page's Total troops (Fox, Dec 27 2026: "just like it shows in-game") and total resources: every
        // city's troops at home and every army out, by kind, and the resources of all his cities.
        const troopsWas = { ...B.c.troops }; B.c.troops = { ...B.c.troops, militia: 1234, archer: 56 };
        const armyId = 'inv-test-army', A0 = G.armies.list(); A0[armyId] = { id: armyId, playerId: B.p.id, castleId: B.c.id, troops: { archer: 44, scouter: 3 }, mission: 5, target: B.c.fieldId, reachTime: G.now() + 60000 };
        const invB = G.admin.page(new URLSearchParams({ view: 'investigate', name: 'Buyer' })), invT = (typeof invB === 'string' ? invB : String(invB.body || invB.html || '')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        delete A0[armyId]; B.c.troops = troopsWas;
        const tn = f => G.admin.troopName(f), sumR = k => G.castlesOf(B.p).reduce((x, c) => x + (Number(c.res[k]) || 0), 0);
        ok(invT.includes(`Total troops ${tn('militia')} 1,234 ${tn('scouter')} 3 ${tn('archer')} 100`) || (invT.includes(`${tn('militia')} 1,234`) && invT.includes(`${tn('archer')} 100`) && invT.includes(`${tn('scouter')} 3`))
          && invT.includes(`Resources (all cities) ${Math.floor(sumR('food')).toLocaleString('en-US')} food, ${Math.floor(sumR('wood')).toLocaleString('en-US')} lumber`),
          `the Investigate page shows his total troops (cities and armies out, by kind) and his resources in all cities (${(invT.match(/Total troops.{0,80}/) || [''])[0]})`);
      }
      {
        // The Trading quests from the web market (Fox, Nov 28 2026: "double check all quests"): offering food for gold
        // sells it; taking that offer (gold for food) buys it.
        const sf = G.quests.state(S.p).flags, bf = G.quests.state(B.p).flags;
        ok(sf.sell === true && !sf.buyRes && bf.buyRes === true && !bf.sell, 'selling and buying in the web market complete Sell Resources and Buy Resources');
        // Quests no one can finish here aren't offered: Member Enrichment while alliances hold fewer members than it asks
        // (rules.alliances.memberCap), and the stratagem, uprising and commission quests (no web screens for them).
        const Q = G.quests, cap = G.rules.alliances.memberCap, five = Q.defs.get(67), ten = Q.defs.get(68);
        G.rules.alliances.memberCap = 1; const capped = [Q.offered(five), Q.offered(ten)];
        G.rules.alliances.memberCap = 5; const five5 = [Q.offered(five), Q.offered(ten)];
        G.rules.alliances.memberCap = cap;
        ok(capped.join() === 'false,false' && five5.join() === 'true,false' && Q.offered(five) && [680, 681].every(id => !Q.offered(Q.defs.get(id))) && [660, 661].every(id => Q.offered(Q.defs.get(id))),
          'Member Enrichment is offered only up to the alliance member cap; the uprising and commission quests aren\'t offered, the stratagem ones are');
      }
      const ships = B.ask('market.getMarket', {}).shipments;
      G.items.add(B.p, 'consume.transaction.1', 1);
      const fast = B.ask('market.speedUp', { shipmentId: ships[0].id });
      const foodNow = Math.floor(B.c.res.food);
      G.webTick(G.now() + 31 * 60000 / Math.max(1, G.logic.speed));
      ok(ships.length === 2 && ships.every(s => s.resource === 'food' && s.amount === 500) && fast.ok === 1 && foodNow >= 5500 && Math.floor(B.c.res.food) >= 6000
        && Math.floor(S.c.res.gold) >= 5100 && G.db.webMarket.shipments.length === 0, 'deliveries arrive after the delivery time, or at once with a Merchant Fleet');
      const tooMany = [1, 2, 3, 4].map(() => S.ask('market.postOffer', { giveResource: 'wood', giveAmount: 10, wantResource: 'iron', wantAmount: 10 }).ok);
      const cancel = S.ask('market.cancelOffer', { offerId: S.ask('market.getMarket', {}).myOffers[0].id });
      ok(tooMany.join() === '1,1,1,-1' && cancel.ok === 1 && cancel.returned === 10, 'a level 3 Marketplace has 3 open offers; cancelling returns what is left');
      // m3.106 (Fox): battle report links. The official battle*.evony.com/default.html?logfile/....xml needs Flash; here
      // the same address is the new client drawing the report, its XML fetched from the official host once and kept.
      const rp = 'logfile/20261103/c2/3e/c23ecd68c16f29a002bd240bfecc6c8d.xml', rf = path.join(dataDir, 'cache', ...rp.split('/'));
      fs.mkdirSync(path.dirname(rf), { recursive: true }); fs.writeFileSync(rf, '<reportData><battleReport round="3"/></reportData>');
      const page = await get('/default.html?' + rp), kept = await get('/' + rp), evil = await get('/' + rp + '?host=evil.example.com'), odd = await get('/logfile/x/../../rules.json');
      // (security review, Nov 28 2026: the official reports are fetched only in live mode, or with reportHost set; the
      // game server answers them not found, and asks no other host)
      ok((page.status === 404 || /<html/i.test(page.body.toString())) && kept.status === 404 && evil.status === 404 && odd.status === 404,
        `the game server doesn't fetch official battle reports (live mode does): ${page.status} ${kept.status} ${evil.status} ${odd.status}`);
      // m3.107: the official viewer, WarReport.swf, which the page takes its look from: a copy in the client folder, else
      // fetched once from the official download host; without one the page uses the game's report view.
      const wr = await get('/WarReport.swf');
      ok((wr.status === 200 && /^[CFZ]WS/.test(wr.body.toString('latin1', 0, 3))) || (wr.status === 404 && /No WarReport/.test(wr.body.toString())),
        `/WarReport.swf is the battle report viewer when there is one, else a plain 404 (${wr.status})`);
      // m3.109: for Firefox, a userscript that sends report links here, with this server's address in it.
      const us = await get('/evony-reports.user.js'), went = [];
      for (const u of ['http://battlena62.evony.com/default.html?' + rp, 'http://www.evony.com/default.html?' + rp]){
        const url = new URL(u); new Function('location', us.body.toString())({ search: url.search, hostname: url.hostname, replace: v => went.push(v) });
      }
      ok(us.status === 200 && /==UserScript==/.test(us.body.toString()) && went.length === 1 && went[0] === `http://127.0.0.1:${PORTS.httpPort}/default.html?${rp}&host=battlena62.evony.com`,
        `the Firefox userscript sends battle*.evony.com report links to this server and leaves other pages alone (${went.join(' ')})`);
    }
    {
      // The live branch (m3.105): a web server in live mode passes /json to an official server's game socket as the
      // Flash client's AMF3 frames, and its answers back as JSON. This server's game port stands in for the official one.
      const { plain, shown } = require('../src/live');
      const arr = []; arr.food = 5;
      const conv = plain({ when: new Date(1700000000000), map: new Map([[1, 'a']]), named: arr, list: [1, { x: Infinity }] });
      ok(conv.when === 1700000000000 && conv.map['1'] === 'a' && conv.named.food === 5 && conv.list[1].x === null && !/secret!/.test(shown({ user: 'me', pwd: 'secret!', deep: { password: 'secret!' } })),
        'live mode turns the official server\'s AMF3 into plain JSON (Dates as milliseconds, Dictionaries and named arrays as objects) and never logs a password');
      const relay = require('../src/server.js').main({ mode: 'live', embedded: true, httpPort: PORTS.httpPort + 7, dataDir: path.join(dataDir, 'live'), cacheDir: path.join(dataDir, 'cache'), logLevel: 'warn', assetCdn: '',
        live: { server: '', host: '127.0.0.1', port: PORTS.gamePort, passwordAsTyped: false, logMessages: true, botPort: PORTS.httpPort + 8 } });
      await sleep(200);
      const cfg2 = await new Promise(res => http.get(`http://127.0.0.1:${PORTS.httpPort + 7}/config2.xml`, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res(b)); }));
      const lj = new WebSocket(`ws://127.0.0.1:${PORTS.httpPort + 7}/json`), lgot = [];
      lj.onmessage = e => lgot.push(JSON.parse(e.data));
      await new Promise((res, rej) => { lj.onopen = res; lj.onerror = rej; });
      lj.send(JSON.stringify({ cmd: 'gameClient.version', data: '091103_11' }));
      lj.send(JSON.stringify({ cmd: 'login', data: { user: 'Livey', pwd: sha1('live') } }));
      const luntil = async (pred, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms){ const m = lgot.find(pred); if (m) return m; await sleep(25); } return null; };
      const llr = await luntil(m => m.cmd === 'server.LoginResponse');
      const lcid = llr?.data.player?.castles[0].id;
      lj.send(JSON.stringify({ cmd: 'castle.getAvailableBuildingListInside', data: { castleId: lcid, positionId: 20 } }));
      const llist = await luntil(m => m.cmd === 'castle.getAvailableBuildingListInside');
      // m3.111: the relay asks for the research levels once (for the battle capture) and keeps that answer from the
      // client; the client's own request is answered as usual.
      await sleep(300);
      const techBefore = lgot.filter(m => m.cmd === 'tech.getResearchList').length;
      lj.send(JSON.stringify({ cmd: 'tech.getResearchList', data: { castleId: lcid } }));
      const ltech = await luntil(m => m.cmd === 'tech.getResearchList');
      const dbL = srv.game.chat.byName('Livey'), onlineThen = dbL && srv.game.online.has(dbL.id);
      lj.close(); await sleep(200);
      ok(techBefore === 0 && Array.isArray(ltech?.data.acailableResearchBeans) && lgot.filter(m => m.cmd === 'tech.getResearchList').length === 1,
        `live mode: the relay's own research request (for the battle capture) isn't passed to the client; the client's is (${techBefore})`);
      {
        // m3.111 (Fox): battle capture. RoboEvony, its Server set to this program's address, reads config.xml here,
        // which names the bot port; the bot port hands every byte to the official server (here this test's game port)
        // and reads the answers: a march's hero, research, the target's level, and the report, into data/battles.jsonl.
        const lhttp = (pth, method = 'GET') => new Promise((res, rej) => { const rq = http.request({ host: '127.0.0.1', port: PORTS.httpPort + 7, path: pth, method }, r => { const c = []; r.on('data', d => c.push(d)); r.on('end', () => res({ status: r.statusCode, body: Buffer.concat(c).toString(), type: r.headers['content-type'] })); }); rq.on('error', rej); rq.end(); });
        const botCfg = (await lhttp('/config.xml', 'POST')).body;
        const pol = await new Promise(res => { const so = net.connect(PORTS.httpPort + 8, '127.0.0.1', () => so.write('<policy-file-request/>\0')); let b = ''; so.on('data', d => b += d); so.on('close', () => res(b)); so.on('error', () => res(b)); });
        ok(new RegExp(`<server>127.0.0.1:${PORTS.httpPort + 8}</server>`).test(botCfg) && /cross-domain-policy/.test(pol),
          'live mode: config.xml sends RoboEvony to the bot port, which answers a Flash policy request itself');
        const W = require('../src/game/world');
        const bot = new FakeClient(PORTS.httpPort + 8); await bot.ready();
        bot.send('gameClient.version', '091103_11'); bot.send('login', { user: 'Botty', pwd: sha1('bot-pass') });
        const blr = (await bot.wait('server.LoginResponse', 8000)).data;
        const bp = srv.game.chat.byName('Botty'), bc = srv.store.db.castles[blr.player.castles[0].id];
        bc.buildings[31] = { typeId: 29, level: 5, status: 0 }; bc.troops.militia = 500; bc.res.food = 1e7;
        const bh = { id: 990001, ...srv.game.heroes.makeHero(5, null, new Set()), status: 0 }; (bc.heroes = bc.heroes || []).push(bh);
        srv.game.pushHero(bc, bh, 0);
        await bot.wait('server.HeroUpdate', 3000);
        bot.send('tech.getResearchList', { castleId: bc.id }); await bot.wait('tech.getResearchList', 3000);
        const fx = bc.fieldId % 800, fy = Math.floor(bc.fieldId / 800);
        let tgt = null;
        for (let r = 1; r < 12 && !tgt; r++) for (let dx = -r; dx <= r && !tgt; dx++) for (const dy of [-r, r]){
          const id = W.idOf(fx + dx, fy + dy), t = W.tileAt(srv.store, id); if (t.type >= 1 && t.type <= 6 && t.level === 1 && !t.castleId && !t.owner){ tgt = id; break; }
        }
        bot.send('common.mapInfoSimple', { x1: fx - 12, y1: fy - 12, x2: fx + 12, y2: fy + 12 }); await bot.wait('common.mapInfoSimple', 3000);
        bot.send('army.newArmy', { castleId: bc.id, newArmyBean: { missionType: 5, heroId: bh.id, targetPoint: tgt, troops: { militia: 100 }, resource: {}, restTime: 0 } });
        const sent = (await bot.wait('army.newArmy', 3000)).data;
        await bot.wait('server.NewReport', 10000);
        bot.send('report.receiveReportList', { pageNo: 1, pageSize: 10, reportType: 1 }); await bot.wait('report.receiveReportList', 3000);
        await sleep(100);
        const kept = relay.book.all().find(r => r.source === 'bot' && r.lord === bp.name && r.report.kind === 'battle');
        const a = kept?.attacker, file = fs.readFileSync(relay.book.file, 'utf8');
        ok(sent.ok === 1 && kept && kept.side === 'attack' && a.matched && a.hero?.name === bh.name && a.troops.militia === 100 && a.target?.level === 1 && a.techs && kept.report.attacker.troops.militia.count === 100
          && !file.includes(sha1('bot-pass')) && !/"pwd"|accountName|emailAddress/.test(file),
          `battle capture through the bot port: the report with the march (hero ${a?.hero?.name}, 100 Warriors), research and the target's level 1; no password or account name kept` + (kept ? '' : ` [${sent.errorMsg || ''}]`));
        const page = await lhttp('/battles'), dl = await lhttp('/battles.jsonl'), xmlr = kept ? await lhttp(`/battle/${kept.key}.xml`) : { status: 0, body: '' };
        ok(page.status === 200 && page.body.includes(bp.name) && dl.status === 200 && dl.body.trim().split('\n').every(l => JSON.parse(l).key) && xmlr.status === 200 && /<battleReport/.test(xmlr.body),
          `/battles lists the captured battles, /battles.jsonl is the file, /battle/<key>.xml each report (${page.status} ${dl.status} ${xmlr.status})`);
        bot.close();
      }
      // Ruffle (the original client in the browser) through the /ws bridge: its frames both ways go to the recorder.
      {
        const rw = new WebSocket(`ws://127.0.0.1:${PORTS.httpPort + 7}/ws`); rw.binaryType = 'arraybuffer';
        let got = 0; rw.onmessage = e => { got += e.data.byteLength; };
        await new Promise((res, rej) => { rw.onopen = res; rw.onerror = rej; });
        const fr = (cmd, data) => { const b = amf3.encode({ cmd, data }), h = Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]); };
        rw.send(Buffer.concat([fr('gameClient.version', '091103_11'), fr('login', { user: 'Ruffy', pwd: sha1('ruffle-pass') })]));
        for (let i = 0; i < 100 && got < 500; i++) await sleep(30);
        rw.close(); await sleep(100);
      }
      // (The recordings page and a file, fetched while the relay still runs; checked below.)
      await sleep(200);
      const rh = pth => new Promise(res => http.get(`http://127.0.0.1:${PORTS.httpPort + 7}${pth}`, r => { const c = []; r.on('data', d => c.push(d)); r.on('end', () => res({ status: r.statusCode, body: Buffer.concat(c).toString() })); }).on('error', () => res({ status: 0, body: '' })));
      const recFile = fs.readdirSync(relay.recorder.dir)[0];
      const recPages = [await rh('/recordings'), await rh(`/recordings/${recFile}`), await rh('/recordings/..%2Fbattles.jsonl'), await rh('/recordings/x.txt')];
      relay.close();
      ok(/<Live>true<\/Live>/.test(cfg2) && /<LoginPt>false<\/LoginPt>/.test(cfg2) && llr?.data.ok === 1 && llr.data.player.playerInfo.userName === 'Livey' && llist?.data.ok === 1
        && Array.isArray(llist.data.builingList) && onlineThen && !srv.game.online.has(dbL.id),
        'live mode: the new client logs in to the official server through its game socket and gets its answers as JSON; leaving closes it' + (llist ? '' : ` [${lgot.map(m => m.cmd).join(', ')}]`));
      {
        // m3.115 (Fox): the recorder. Everything the new client and RoboEvony exchanged with the official server, both
        // ways, is in data/recordings, an hour a file; no password, account, e-mail or session key.
        await sleep(300);
        const R = relay.recorder, rl = [];
        for (const f of fs.readdirSync(R.dir)){ const b = fs.readFileSync(path.join(R.dir, f)); rl.push(...(/\.gz$/.test(f) ? zlib.gunzipSync(b) : b).toString().split('\n').filter(Boolean).map(l => JSON.parse(l))); }
        const rtext = rl.map(l => JSON.stringify(l)).join('\n');
        const cs = rl.find(l => l.ev === 'login' && l.lord === 'Livey')?.s, bs = rl.find(l => l.ev === 'login' && l.lord === 'Botty')?.s, rs = rl.find(l => l.ev === 'login' && l.lord === 'Ruffy')?.s;
        const of = (sid, d, cmd) => rl.filter(l => l.s === sid && l.d === d && l.cmd === cmd);
        const cIn = of(cs, '>', 'login')[0], bIn = of(bs, '>', 'login')[0], bArmy = of(bs, '>', 'army.newArmy')[0];
        ok(cs && bs && rl.find(l => l.s === bs && l.ev === 'open')?.src === 'bot' && cIn && !('data' in cIn) && bIn && !('data' in bIn)
          && of(cs, '>', 'castle.getAvailableBuildingListInside')[0]?.data.castleId === lcid && of(cs, '<', 'castle.getAvailableBuildingListInside')[0]?.data.ok === 1
          && of(cs, '<', 'server.LoginResponse')[0]?.data.player && bArmy?.data.newArmyBean.troops.militia === 100 && of(bs, '<', 'army.newArmy')[0]?.data.ok === 1 && of(bs, '<', 'server.NewReport').length
          && /^r/.test(rs || '') && of(rs, '>', 'gameClient.version').length && of(rs, '>', 'login').length && !('data' in of(rs, '>', 'login')[0]) && of(rs, '<', 'server.LoginResponse').length
          && rl.every(l => l.t > 0 && l.s) && !rtext.includes(sha1('live')) && !rtext.includes(sha1('ruffle-pass')) && !rtext.includes(sha1('bot-pass')) && !/"pwd"|"password"|"accountName"|"userName"/.test(rtext),
          `live mode records everything both ways: the new client (${of(cs, '>', 'castle.getAvailableBuildingListInside').length ? 'its building list' : '?'}), RoboEvony through the bot port (its march and report) and Ruffle through /ws, ${rl.length} lines; logins without their data, no password`);
        const [pg, dl, bad, bad2] = recPages;
        ok(pg.status === 200 && pg.body.includes('Livey') && pg.body.includes('Botty') && pg.body.includes('army.newArmy') && dl.status === 200 && dl.body.length > 100 && bad.status === 404 && bad2.status === 404,
          `/recordings shows the connections, the commonest messages and the files to download; nothing else in data/ can be fetched through it (${pg.status} ${dl.status} ${bad.status} ${bad2.status})`);
      }
      {
        // The recorder's files: a new one each hour (UTC), the old one gzipped; chat and the Security Code kept out;
        // a cap a day.
        const { Recorder } = require('../src/recorder');
        let clock = Date.UTC(2026, 10, 11, 5, 59, 0);
        const dir = path.join(dataDir, 'rectest'), quiet = { warn(){}, error(){}, info(){} };
        fs.rmSync(dir, { recursive: true, force: true });
        const R2 = new Recorder(dir, quiet, { maxMBPerDay: 0.002 }, () => clock), s = R2.session('bot');
        s.up('login', { user: 'me@example.com', pwd: 'hunter2' });
        s.down('server.LoginResponse', { ok: 1, player: { playerInfo: { userName: 'Lordy', email: 'me@example.com' }, key: 'zz-session-key' } });
        s.up('common.worldChat', { msg: 'hello secret chat' }); s.down('server.WorldChatMsg', { msg: 'hello back' });
        s.up('common.setSecurityCode', { code: 'zz-secret-code' }); s.down('castle.note', { note: 'write to me@example.com' });
        clock += 120000;
        s.down('server.ResourceUpdate', { food: 1 });
        for (let i = 0; i < 40; i++) s.down('server.Filler', { pad: 'x'.repeat(100) });
        const full = R2.full;
        R2.close(); await sleep(400);
        const fl = fs.readdirSync(path.join(dir, 'recordings')).sort();
        const h5 = fs.existsSync(path.join(dir, 'recordings', '2026-11-11_05.jsonl.gz')) ? zlib.gunzipSync(fs.readFileSync(path.join(dir, 'recordings', '2026-11-11_05.jsonl.gz'))).toString() : '';
        const h6 = fs.readFileSync(path.join(dir, 'recordings', '2026-11-11_06.jsonl'), 'utf8');
        ok(fl.join() === '2026-11-11_05.jsonl.gz,2026-11-11_06.jsonl' && /"ev":"login","lord":"Lordy"/.test(h5) && /"cmd":"login"/.test(h5) && /"cmd":"common.setSecurityCode"/.test(h5) && /"note":"write to \*\*\*"/.test(h5)
          && !/hunter2|me@example|zz-session|zz-secret|hello secret|hello back/.test(h5 + h6) && /server.ResourceUpdate/.test(h6) && full && h6.trim().split('\n').length < 30,
          `the recorder starts a file each hour and gzips the last (${fl.join(', ')}); chat, passwords, the Security Code, e-mail addresses and session keys stay out; it stops at the day's cap`);
      }
      if (fs.existsSync(path.join(path.resolve(__dirname, '..'), 'live'))) {   // (the live client's settings: Evony repo only)
        // m3.121: CC2 beside NA62 (Fox, Nov 17 2026). --config picks the settings file (live/config-cc2.json: its own
        // ports and data folder); recordings are named after their server and say it when a connection opens; the
        // report host follows the server's name.
        const { Recorder, recordingsPage } = require('../src/recorder'), { configFile, main: srvMain } = require('../src/server.js');
        const top = path.resolve(__dirname, '..');
        const a = configFile({}, ['node', 'src/server.js', '--live', '--config', 'config-cc2.json']), b = configFile({}, ['node', 'src/server.js', '--live']);
        const cc2 = JSON.parse(fs.readFileSync(path.join(top, 'live', 'config-cc2.json'), 'utf8')), na62 = JSON.parse(fs.readFileSync(path.join(top, 'live', 'config.json'), 'utf8'));
        let missing = ''; try { srvMain({ embedded: true, configFile: 'no-such-config.json' }); } catch (e){ missing = e.message; }
        let clock = Date.UTC(2026, 10, 17, 15, 59, 0);
        const dir = path.join(dataDir, 'rectest-cc2'), quiet = { warn(){}, error(){}, info(){} };
        fs.rmSync(dir, { recursive: true, force: true });
        const R3 = new Recorder(dir, quiet, { server: 'cc2' }, () => clock), s3 = R3.session('bot');
        s3.down('server.LoginResponse', { ok: 1, player: { playerInfo: { userName: 'Maxed' } } });
        clock += 120000; s3.down('server.ResourceUpdate', { food: 1 });
        const page3 = recordingsPage(R3, null);
        R3.close(); await sleep(400);
        const fl3 = fs.readdirSync(path.join(dir, 'recordings')).sort();
        const gz = path.join(dir, 'recordings', 'cc2_2026-11-17_15.jsonl.gz'), h15 = fs.existsSync(gz) ? zlib.gunzipSync(fs.readFileSync(gz)).toString() : '';
        const relay3 = srvMain({ mode: 'live', embedded: true, httpPort: PORTS.httpPort + 14, dataDir: path.join(dataDir, 'live-cc2'), cacheDir: path.join(dataDir, 'cache'), logLevel: 'error', assetCdn: '',
          live: { server: 'cc2', configUrl: 'http://127.0.0.1:1/{server}/config.xml', host: '127.0.0.1', port: PORTS.gamePort, botPort: PORTS.httpPort + 15 } });
        await sleep(150);
        const rh3 = await new Promise(res => http.get(`http://127.0.0.1:${PORTS.httpPort + 14}/config.xml`, r => { let x = ''; r.on('data', d => x += d); r.on('end', () => res(x)); }).on('error', () => res('')));
        const bc3 = await new Promise(res => http.get(`http://127.0.0.1:${PORTS.httpPort + 14}/bot-cities.json`, r => { let x = ''; r.on('data', d => x += d); r.on('end', () => { try { res(JSON.parse(x)); } catch (e){ res(null); } }); }).on('error', () => res(null)));
        const r3 = { report: relay3.live.reportHost, book: relay3.book?.server, prefix: relay3.recorder?.prefix, cities: bc3?.server }, rcn = require('../src/battlelog').reportCacheName;
        relay3.close();
        ok(a.named && a.file === path.join(top, 'config-cc2.json') && !b.named && b.file === path.join(top, 'config.json') && /No settings file/.test(missing)
          && cc2.live.server === 'cc2' && cc2.httpPort !== na62.httpPort && cc2.live.botPort !== na62.live.botPort && cc2.dataDir !== na62.dataDir
          && fl3.join() === 'cc2_2026-11-17_15.jsonl.gz,cc2_2026-11-17_16.jsonl' && /"ev":"open","srv":"cc2"/.test(h15) && /"lord":"Maxed"/.test(h15)
          && R3.file('cc2_2026-11-17_15.jsonl.gz') && R3.file('2026-11-17_15.jsonl') && !R3.file('../x.jsonl') && !R3.file('cc2_x.jsonl') && /Live recordings · CC2/.test(page3)
          && r3.report === 'battlecc2.evony.com' && r3.book === 'cc2' && r3.cities === 'cc2' && r3.prefix === 'cc2_' && rcn('battlena62.evony.com') === 'logfile' && rcn('BATTLECC2.evony.com') === 'logfile-battlecc2.evony.com' && rcn('../x') === 'logfile-..x' && new RegExp(`<server>127\\.0\\.0\\.1:${PORTS.httpPort + 15}</server>`).test(rh3),
          `CC2 runs beside NA62: --config config-cc2.json (its own ports ${cc2.httpPort}/${cc2.live.botPort} and ${cc2.dataDir}); recordings named after the server (${fl3.join(', ')}); reports from ${r3.report}`);
      }
      if (fs.existsSync(path.join(path.resolve(__dirname, '..'), 'live'))) {   // (the live client's settings: Evony repo only)
        // m3.126: CA7 for 50 accounts (Fox, Nov 21 2026). Its own copy (live/config-ca7.json); its address must be
        // looked up: if that fails nothing connects, rather than going to live.host (216.66.17.168 is CC2's). The
        // next connection tries the lookup again. The bot port says how each bot's login went, lord name only.
        const top = path.resolve(__dirname, '..'), L = require('../src/live'), { Upstream } = require('../src/upstream');
        const rd = f => JSON.parse(fs.readFileSync(path.join(top, 'live', f), 'utf8'));
        const ca7 = rd('config-ca7.json'), cc2 = rd('config-cc2.json'), na62 = rd('config.json');
        const quiet = { warn(){}, error(){}, info(){} };
        // live.host here is the test's game server, standing in for another server's address: it must not be used.
        const liveC = { server: 'ca7', lookupRequired: true, host: '127.0.0.1', port: PORTS.gamePort, configUrl: 'http://127.0.0.1:1/{server}/config.xml' };
        liveC.relookup = () => (liveC.lookup = L.lookupServer(liveC, quiet)); liveC.relookup();
        const U = new Upstream(liveC, quiet);
        const tryOpen = () => new Promise(res => { const so = U.open(); so.on('error', e => res(e.message)); so.on('up', () => { res('up'); so.destroy(); }); setTimeout(() => res('timeout'), 3000); });
        const blocked = await tryOpen();
        const cfgSrv = http.createServer((q, r) => r.end(`<config><serverID>CA7</serverID><server>127.0.0.1:${PORTS.gamePort}</server></config>`));
        await new Promise(r => cfgSrv.listen(PORTS.httpPort + 16, '127.0.0.1', r));
        liveC.configUrl = `http://127.0.0.1:${PORTS.httpPort + 16}/config.xml`; liveC.lookupAt = 0;
        const after = await tryOpen();
        cfgSrv.close();
        ok(ca7.live.server === 'ca7' && ca7.live.lookupRequired === true && !ca7.live.host && ca7.live.reportHost === 'battleca7.evony.com'
          && new Set([ca7.httpPort, cc2.httpPort, na62.httpPort]).size === 3 && new Set([ca7.live.botPort, cc2.live.botPort, na62.live.botPort]).size === 3 && new Set([ca7.dataDir, cc2.dataDir, na62.dataDir]).size === 3
          && /CA7's address couldn't be found/.test(blocked) && after === 'up' && !liveC.lookupFailed && U.status().direct === 0,
          `CA7 (config-ca7.json, ${ca7.httpPort}/${ca7.live.botPort}, ${ca7.dataDir}): a failed address lookup connects nowhere (${blocked}), and the next try looks again (${after})`);
        // The bot port's note of each login.
        const lines = [], logc = { info: m => lines.push(m), warn: m => lines.push(m), error: m => lines.push(m), debug(){} };
        const liveB = { server: 'ca7', host: '127.0.0.1', port: PORTS.gamePort, botPort: PORTS.httpPort + 17 };
        const { BotCities, key: acctKey } = require('../src/botcities');
        const cdir = path.join(dataDir, 'botcities-test'); fs.rmSync(cdir, { recursive: true, force: true }); fs.mkdirSync(cdir, { recursive: true });
        const cities = new BotCities(cdir, quiet, 'ca7');
        const bp = require('../src/battlelog').startBotPort(liveB, null, logc, PORTS.httpPort, null, new Upstream(liveB, quiet), cities);
        await sleep(100);
        const fb = new FakeClient(PORTS.httpPort + 17); await fb.ready();
        fb.send('gameClient.version', '091103_11'); fb.send('login', { user: 'Ca7Lord', pwd: sha1('ca7') });
        const lb = (await fb.wait('server.LoginResponse', 8000)).data;
        fb.close(); await sleep(300); bp.close(); cities.flush();
        const k = acctKey(' CA7LORD '), rec = cities.all().accounts[k], saved = fs.readFileSync(path.join(cdir, 'bot-cities.json'), 'utf8');
        const again = new BotCities(cdir, quiet, 'ca7').all().accounts[k];
        ok(lb.ok === 1 && lines.some(m => /^Bot logged in on CA7: lord Ca7Lord, 1 city \(1 bot in now\)/.test(m)) && lines.some(m => /disconnected .*0 bots in now/.test(m)),
          `the bot port says how each bot's login went (${lines.filter(m => /lord/.test(m)).join(' | ')})`);
        ok(/^[0-9a-f]{64}$/.test(k) && k === acctKey('ca7lord') && rec && rec.castles.length === 1 && rec.castles[0] === lb.player.castles[0].id && rec.lord === 'Ca7Lord'
          && again?.castles[0] === rec.castles[0] && JSON.parse(saved).server === 'ca7' && !/pwd|password/.test(saved),
          `each bot account's city ids are kept for the kit by a hash of its name (${k.slice(0, 12)}...: ${rec?.castles.join(', ')})`);
      }
      {
        // m3.115: past the official server's 15 connections an address, connections go through a SOCKS5 proxy with
        // a user name and password (Fox's PIA account, for 27 RoboEvony accounts). This proxy checks them and passes
        // the connection on to the test's game port.
        const seen = [];
        const socksSrv = net.createServer(c => {
          let buf = Buffer.alloc(0), step = 0;
          c.on('error', () => {});
          c.on('data', function on(d){
            buf = Buffer.concat([buf, d]);
            if (step === 0 && buf.length >= 2 && buf.length >= 2 + buf[1]){ const m = [...buf.subarray(2, 2 + buf[1])]; buf = buf.subarray(2 + m.length); seen.push('methods ' + m.join(',')); c.write(Buffer.from([5, 2])); step = 1; }
            if (step === 1 && buf.length >= 2 && buf.length >= 3 + buf[1] && buf.length >= 3 + buf[1] + buf[2 + buf[1]]){
              const ul = buf[1], u = buf.subarray(2, 2 + ul).toString(), pl = buf[2 + ul], pw = buf.subarray(3 + ul, 3 + ul + pl).toString();
              buf = buf.subarray(3 + ul + pl); seen.push('auth ' + u);
              const good = u === 'piauser' && pw === 'pia-secret'; c.write(Buffer.from([1, good ? 0 : 1])); if (!good){ c.end(); step = 9; return; } step = 2;
            }
            if (step === 2 && buf.length >= 10){
              const host = [...buf.subarray(4, 8)].join('.'), port = buf.readUInt16BE(8); buf = buf.subarray(10); seen.push(`connect ${host}:${port}`); c.removeListener('data', on); step = 3;
              const t = net.connect(port, host, () => { c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0])); if (buf.length) t.write(buf); c.pipe(t); t.pipe(c); });
              t.on('error', () => c.destroy()); c.on('close', () => t.destroy());
            }
          });
        });
        await new Promise(r => socksSrv.listen(PORTS.httpPort + 11, '127.0.0.1', r));
        const proxy = { host: '127.0.0.1', port: PORTS.httpPort + 11, user: 'piauser', pass: 'pia-secret', max: 1 };
        // (This relay also finds its server as RoboEvony does: NA62's config.xml, here a stand-in that answers slowly.
        // live.host is an address nobody answers on; the bot, connecting before the answer, must wait for it.)
        let asked = 0;
        const cfgSrv = http.createServer((q, r) => { asked++; setTimeout(() => { r.writeHead(200, { 'Content-Type': 'text/xml' }); r.end('<?xml version="1.0"?><config><serverID>NA62</serverID><server>127.0.0.1</server><SID></SID></config>'); }, 400); });
        await new Promise(r => cfgSrv.listen(PORTS.httpPort + 12, '127.0.0.1', r));
        const relay2 = require('../src/server.js').main({ mode: 'live', embedded: true, httpPort: PORTS.httpPort + 9, dataDir: path.join(dataDir, 'live2'), cacheDir: path.join(dataDir, 'cache'), logLevel: 'error', assetCdn: '',
          live: { server: 'na62', configUrl: `http://127.0.0.1:${PORTS.httpPort + 12}/{server}/config.xml`, host: '192.0.2.1', port: PORTS.gamePort, passwordAsTyped: false, botPort: PORTS.httpPort + 10, upstream: { direct: 0, proxies: [proxy] } } });
        await sleep(100);
        const b1 = new FakeClient(PORTS.httpPort + 10); await b1.ready();
        b1.send('gameClient.version', '091103_11'); b1.send('login', { user: 'Proxied', pwd: sha1('px') });
        const l1 = (await b1.wait('server.LoginResponse', 8000)).data, st1 = relay2.upstream.status();
        const b2 = new FakeClient(PORTS.httpPort + 10); await b2.ready();
        b2.send('gameClient.version', '091103_11'); b2.send('login', { user: 'Proxied Two', pwd: sha1('px2') });
        const l2 = (await b2.wait('server.LoginResponse', 8000)).data, st2 = relay2.upstream.status();
        const { Upstream } = require('../src/upstream');
        const U = new Upstream({ host: '127.0.0.1', port: PORTS.gamePort, upstream: { direct: 0, proxies: [{ ...proxy, pass: 'wrong-pass' }] } }, { warn(){}, info(){} });
        const wrong = await new Promise(res => { const so = U.open(); so.on('error', e => res(e.message)); so.on('up', () => res('up')); setTimeout(() => res('timeout'), 3000); });
        b1.close(); b2.close(); await sleep(200);
        const st3 = relay2.upstream.status();
        const lookedUp = relay2.live.host;
        relay2.close(); socksSrv.close(); cfgSrv.close();
        // A config.xml naming another server isn't used.
        const L = require('../src/live');
        const cfgSrv2 = http.createServer((q, r) => r.end('<config><serverID>CC2</serverID><server>10.9.9.9</server></config>'));
        await new Promise(r => cfgSrv2.listen(PORTS.httpPort + 12, '127.0.0.1', r));
        const liveX = { server: 'na62', configUrl: `http://127.0.0.1:${PORTS.httpPort + 12}/config.xml`, host: '127.0.0.1', port: 443 };
        const other = await L.lookupServer(liveX, { warn(){}, info(){} });
        cfgSrv2.close();
        ok(asked === 1 && lookedUp === '127.0.0.1' && l1.ok === 1 && other === null && liveX.host === '127.0.0.1',
          `live mode finds its server's address as RoboEvony does (NA62's config.xml, <server>), and a bot that connects first waits for it; a config.xml naming another server isn't used (${lookedUp})`);
        ok(l1.ok === 1 && l2.ok === 1 && st1.direct === 0 && st1.proxies[0].used === 1 && st2.direct === 1 && st2.proxies[0].used === 1 && st3.direct === 0 && st3.proxies[0].used === 0
          && seen.includes('methods 0,2') && seen.includes('auth piauser') && seen.includes(`connect 127.0.0.1:${PORTS.gamePort}`) && /refused the user name or password/.test(wrong) && !/wrong-pass|pia-secret/.test(wrong),
          `connections past live.upstream.direct go through a SOCKS5 proxy with a user name and password, up to its max, then direct; a refused password says so without repeating it (${wrong})`);
      }
    }
    // RoboEvony, patched to take an address: config.xml from the typed address, serverID must repeat it,
    // then the game socket at <server> (host:port), version, and login with an SHA-1 password.
    {
      // The bot's Flex HTTPService sends a POST with an XML content type, not a GET.
      const cfgXml = await new Promise((resolve, reject) => {
        const rq = http.request({ host: '127.0.0.1', port: PORTS.httpPort, path: '/config.xml', method: 'POST', headers: { 'Content-Type': 'application/xml' } }, res => {
          const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve(res.statusCode === 200 ? Buffer.concat(c).toString() : `HTTP ${res.statusCode}`)); });
        rq.on('error', reject); rq.end('');
      });
      const typed = `127.0.0.1:${PORTS.httpPort}`;
      const tag = t => (cfgXml.match(new RegExp(`<${t}>([^<]*)</${t}>`)) || [])[1];
      const [host, port] = tag('server').split(':');
      const bot = new FakeClient(Number(port)); await bot.ready();
      bot.send('gameClient.version', '091103_11'); bot.send('login', { user: 'tester', pwd: sha1('secret') });
      const lr = (await bot.wait('server.LoginResponse')).data;
      ok(tag('serverID').toUpperCase() === typed.toUpperCase() && host === '127.0.0.1' && Number(port) === PORTS.gamePort && lr.ok === 1 && lr.player.playerInfo.userName === 'Tester',
        'RoboEvony: config.xml (POSTed, as Flex sends it) names the typed address as the server and gives the game socket, and the bot\'s login works');
      bot.close();
    }

    // Big replies are compressed with the top bit set, as the client expects.
    const net2 = require('../src/net');
    ok(typeof net2.startGameServer === 'function', 'net module loads');
    {
      // m3.77: RoboEvony can't unzip (it read the compressed flag as a negative size: "invalid package size
      // -2147475778"), so messages go out plain up to the clients' 1 MB limit.
      const sent = [], fake = { on(){}, setNoDelay(){}, write: b => sent.push(b), end(){} };
      const conn = new net2.Connection(fake, () => {}, () => {}, { warn(){}, debug(){} });
      conn.send('server.LoginResponse', { ok: 1, filler: 'x'.repeat(200000) });
      const head = sent[0].readUInt32BE(0);
      ok(!(head & 0x80000000) && head === sent[0].length - 4 && amf3.decode(sent[0].subarray(4)).data.filler.length === 200000,
        'a 200 KB message goes out uncompressed, as RoboEvony needs (it treats the compressed flag as an invalid size)');
      sent.length = 0; conn.send('server.Big', { filler: crypto.randomBytes(800000).toString('base64') });
      ok(!!(sent[0].readUInt32BE(0) & 0x80000000), 'only a message over the 1 MB limit is compressed');
    }
    {
      // Automatic backups (backups.js; Fox, Nov 28 2026: "backup every 3 hours, and save 3 days of backups"), on a
      // clock of the test's own: the world is saved and copied to data/backups every 3 hours, those older than 3 days
      // deleted (not a fresh start's copy); a restart goes on from the newest copy. And the admin page's Backups tab.
      const { Backups } = require('../src/backups'), { Store } = require('../src/store');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aow-bk-')), quiet = { info(){}, warn(){}, error(){} };
      const st = new Store(dir, quiet); clearInterval(st.timer); st.db.mark = 1; st.touch();
      let t = Date.UTC(2026, 10, 28, 0, 0);
      const B = new Backups(st, { everyHours: 3, keepDays: 3 }, quiet, () => t);
      const first = B.tick(), firstMark = first && JSON.parse(fs.readFileSync(first, 'utf8')).mark;
      t += 2 * 3600e3; const early = B.tick();
      t += 3600e3; const second = B.tick();
      fs.writeFileSync(path.join(B.dir, 'world-before-wipe-2026-11-28-00-30.json'), '{}');
      for (let i = 0; i < 30; i++){ t += 3 * 3600e3; B.tick(); }
      const list = B.list(), autos = list.filter(b => b.auto);
      const B2 = new Backups(st, { everyHours: 3, keepDays: 3 }, quiet, () => t + 3600e3), again = B2.tick();
      const off = new Backups(st, { everyHours: 0 }, quiet, () => t + 99 * 3600e3);
      fs.rmSync(dir, { recursive: true, force: true });
      const tab = await get('/admin?view=backups'), body = String(tab.body);
      ok(firstMark === 1 && early === null && !!second && autos.length === 25 && autos.every(b => t - b.at <= 3 * 86400e3) && list.some(b => !b.auto)
        && B2.last === t && again === null && B2.next() === t + 3 * 3600e3 && off.tick() === null && off.next() === null
        && /Every 3 hours a copy of the world/.test(body) && /world-auto-\d{4}/.test(body) && /<td>Automatic<\/td>/.test(body),
        `backups: the world saved and copied at once on a new server, then every 3 hours (not after 2); ${autos.length} kept after 4 days, none older than 3 (a fresh start's copy stays); after a restart the next is 3 hours after the newest; off with everyHours 0; the admin page's Backups tab lists them`);
    }
    {
      // Gift links (Fox, Nov 30 2026: "the posts generate a link to share in discord. So the post will pop up in-game and
      // will generate a link the user can copy/paste into discord. When other users click on the link, they get the
      // reward in-game. Let's use all of the reward options. Make sure everything works.")
      const G = srv.game, GL = G.giftLinks, now = G.now(), crypto = require('crypto'), { TIERS, BONUS } = require('../src/game/giftlinks');
      const lord = name => { const acct = { name, createdAt: now, playerId: null }; G.db.accounts[name.toLowerCase()] = acct; const p = G.createPlayer(acct); return { acct, p, c: G.castlesOf(p)[0] }; };
      const signIn = name => { const t = crypto.randomBytes(32).toString('hex'); (G.db.sessions ??= {})[crypto.createHash('sha256').update(t).digest('hex')] = { account: name.toLowerCase(), at: G.now() }; return t; };
      const req = (method, pathq, { cookie, origin, site, body } = {}) => new Promise((resolve, reject) => {
        const headers = {}; if (cookie) headers.Cookie = cookie; if (origin) headers.Origin = origin; if (site) headers['Sec-Fetch-Site'] = site; if (body) headers['Content-Type'] = 'application/json';
        const rq = http.request({ host: '127.0.0.1', port: PORTS.httpPort, path: pathq, method, headers }, res => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString() })); });
        rq.on('error', reject); rq.end(body ? JSON.stringify(body) : undefined);
      });
      const host = `127.0.0.1:${PORTS.httpPort}`, ORIGIN = `http://${host}`;
      const giver = lord('Giver'), taker = lord('Taker'), third = lord('Thirdy');
      giver.acct.seen = { ips: { '203.0.113.5': { n: 1 } }, devices: { ['a'.repeat(32)]: { n: 1 } } };
      const pushed = []; const gconn = { id: 'gift-giver', web: true, player: giver.p, ip: '203.0.113.5', device: 'a'.repeat(32), closed: false, send: (cmd, data) => pushed.push({ cmd, data }), close(){} };
      G.online.set(giver.p.id, gconn);

      // The rewards: the Facebook packs but the Gold and Speaker packs, each one some story's gift at some title, and
      // the Bonus Reward packs by title (Fox, Nov 30 2026: "Since speakers are useless, we need a better reward").
      const fams = ['bonus', 'troop', 'food', 'wood', 'stone', 'iron', 'farming', 'lumbering', 'mining', 'merchant', 'speedup', 'exp', 'herohunting', 'holywater', 'amulet'];
      const reach = new Set(); for (let t = 0; t < 10; t++) for (const f of fams) reach.add(GL.pack({ title: t }, f));
      const all = Object.keys(G.data.items).filter(i => i.startsWith('player.box.fbgift') && !/\.(gold\.|minspeaker$|speaker$)/.test(i));
      const bonusBy = [...Array(10).keys()].map(t => GL.pack({ title: t }, 'bonus').replace('player.box.visit.', ''));
      ok(all.length === 59 && all.every(i => reach.has(i)) && [...reach].every(i => G.data.items[i]) && TIERS.length === 10 && BONUS.every(i => G.data.items[i])
        && bonusBy.join() === 'minor.2,minor.2,lesser.2,lesser.2,medium.2,medium.2,greater.2,greater.2,superior.2,major' && reach.size === 59 + 6,
        `gift links use the Facebook gift packs but the Gold and Speaker packs (${all.length}) and six Bonus Reward packs by title (${bonusBy.join(', ')})`);

      // The stories, from the game itself where it's quick to bring about, each with its gift.
      const kinds = {};
      const note = (label, s) => { kinds[label] = s ? `${s.kind}:${s.item.replace('player.box.fbgift.', '')}` : null; };
      giver.p.title = 3;   // a Baron: "normal" packs
      const farm = Object.entries(giver.c.buildings).find(([, b]) => b.typeId === 7)?.[0] || '1001';
      giver.c.buildings[farm] = { typeId: 7, level: 9, status: 1, startTime: now - 10, endTime: now - 1 };
      let n0 = Object.keys(GL.db).length; G.completeDue(giver.c, true); note('Farm 10', Object.values(GL.db).find(x => x.playerId === giver.p.id && x.kind === 'farm'));
      const h = { ...G.heroes.makeHero(5, null, new Set()), id: G.store.id(), status: 0, level: 24 }; h.exp = G.heroes.expToNext(24); G.heroes.list(giver.c).push(h);
      G.heroes.levelUp(giver.c, h.id); note('hero 25', Object.values(GL.db).find(x => x.playerId === giver.p.id && x.kind === 'heroLevel'));
      const sp0 = { a: G.itemUse.amuletSpin, s: G.itemUse.spin }, top = { board: [{ id: 'player.box.gambling.3', count: 1, kind: 1 }], won: { id: 'player.box.gambling.3', count: 1, kind: 1 } };
      G.itemUse.amuletSpin = () => top; G.itemUse.spin = () => top; giver.p.items['player.box.gambling.3'] = (giver.p.items['player.box.gambling.3'] || 0) + 1;
      G.itemUse.use(giver.p, giver.c, 'player.box.gambling.3', G.now()); Object.assign(G.itemUse, { amuletSpin: sp0.a, spin: sp0.s });
      note('Wheel', Object.values(GL.db).find(x => x.playerId === giver.p.id && x.kind === 'wheel'));
      const made = Object.keys(GL.db).length - n0;
      // (the rest straight from their makers: a lord has 5 stories a day)
      const t0 = { ...giver.p.giftStories };
      const each = [
        ['title', () => GL.promoted(giver.p, 'title', 'Baron')], ['rank', () => GL.promoted(giver.p, 'rank', 'Captain')], ['conquer', () => GL.conquered(giver.p, 'Rome', "Barbarian's city(1,2)")],
        ['Lake 10', () => GL.valleyTaken(giver.p, 'Lake', 'food', 'Lake Lv.10(3,4)')], ['Forest 10', () => GL.valleyTaken(giver.p, 'Forest', 'wood', 'Forest Lv.10(3,5)')],
        ['Desert 10', () => GL.valleyTaken(giver.p, 'Desert', 'stone', 'Desert Lv.10(3,6)')], ['Hill 10', () => GL.valleyTaken(giver.p, 'Hill', 'iron', 'Hill Lv.10(3,7)')],
        ['city', () => GL.cityFounded(giver.p, 'new', 5, 6)], ['Sawmill 10', () => GL.built(giver.p, 4, 10, 'X')], ['Quarry 10', () => GL.built(giver.p, 5, 10, 'X')],
        ['Ironmine 10', () => GL.built(giver.p, 6, 10, 'X')], ['Marketplace 10', () => GL.built(giver.p, 23, 10, 'X')], ['research 10', () => GL.researched(giver.p, 8, 10)],
        ['hero joined', () => GL.heroJoined(giver.p, { name: 'Brutus', level: 40 })], ['Inn hero 72', () => GL.innHired(giver.p, { name: 'Ada', base: { pol: 72, atk: 30, int: 20 } })],
      ];
      for (const [label, fn] of each){ giver.p.giftStories = { day: G.quests.today(now), n: 0 }; note(label, fn()); }
      giver.p.giftStories = t0;
      const none = [GL.built(giver.p, 7, 9, 'X'), GL.built(giver.p, 1, 10, 'X'), GL.researched(giver.p, 8, 9), GL.innHired(giver.p, { name: 'Bob', base: { pol: 69, atk: 69, int: 69 } }), GL.heroLevel(h, 25, 26)];
      const want = { 'Farm 10': 'farm:farming', 'hero 25': 'heroLevel:exp', Wheel: 'wheel:amulet', title: 'title:player.box.visit.lesser.2', rank: 'rank:player.box.visit.lesser.2', conquer: 'conquer:troop.normal',
        'Lake 10': 'valley:food.normal', 'Forest 10': 'valley:wood.normal', 'Desert 10': 'valley:stone.normal', 'Hill 10': 'valley:iron.normal', city: 'city:player.box.visit.lesser.2',
        'Sawmill 10': 'sawmill:lumbering', 'Quarry 10': 'quarry:stone.normal', 'Ironmine 10': 'ironmine:mining', 'Marketplace 10': 'market:merchant', 'research 10': 'research:speedup',
        'hero joined': 'heroJoined:herohunting', 'Inn hero 72': 'innHero:holywater' };
      const wrong = Object.entries(want).filter(([k, v]) => kinds[k] !== v);
      ok(made === 3 && !wrong.length && none.every(x => x === null),
        `each event makes its story with its gift (a Farm finishing level 10, a hero reaching 25 and the Wheel's top prize from the game itself); a level 9 Farm, a Cottage, research 9, an Inn hero under 70 and level 26 make none`
        + (wrong.length ? ': ' + wrong.map(([k]) => `${k} ${kinds[k]}`).join(', ') : ''));

      // A lord's stories are offered (Fox, Dec 1 2026: "Make it so you have to confirm that you want to generate the
      // link? ... Then you can pick which 5 you do each day"): as many as happen, sent to his web client without a link;
      // shared (gift.share), it gets its link, 5 a day; turned down (gift.dismiss), it's gone; they wait (gift.pending).
      giver.p.giftShares = null;
      pushed.length = 0;
      const story = GL.conquered(giver.p, 'Carthage <b>', "Barbarian's city(9,9)"), over = GL.conquered(giver.p, 'Utica', "Barbarian's city(9,8)");
      const more = Array.from({ length: 6 }, (_, i) => GL.heroJoined(giver.p, { name: 'H' + i, level: 9 }));
      const push = pushed.find(x => x.cmd === 'server.GiftStory')?.data?.story;
      const replies = []; const ask = (conn, cmd, data) => { replies.length = 0; G.handle(conn, cmd, { ...data, packageId: 1 }); return replies.find(r => r.cmd === cmd)?.data; };
      const gsend = gconn.send; gconn.send = (cmd, data) => replies.push({ cmd, data });
      const pend0 = ask(gconn, 'gift.pending', {}), sh = ask(gconn, 'gift.share', { id: story.id }), sh2 = ask(gconn, 'gift.share', { id: story.id });
      const no = ask(gconn, 'gift.dismiss', { id: over.id }), noShare = ask(gconn, 'gift.share', { id: over.id });
      const fives = more.slice(0, 4).map(x => ask(gconn, 'gift.share', { id: x.id })), sixth = ask(gconn, 'gift.share', { id: more[4].id });
      const pend = ask(gconn, 'gift.pending', {}), dis = ask(gconn, 'gift.dismiss', { id: story.id }), pend2 = ask(gconn, 'gift.pending', {});
      gconn.send = gsend;
      const overPage = await req('GET', `/gift?id=${more[5].id}`);
      ok(story && over && push?.id === story.id && push.shared === false && push.url === '' && push.sharesLeft === 5 && push.sharerGift === true && /^[0-9a-f]{24}$/.test(story.id)
        && push.itemName === 'Baron Reinf. Pack' && push.itemName === String(G.data.items['player.box.fbgift.troop.normal'].name).trim()
        && [story, over, ...more].every(x => pend0?.stories?.some(y => y.id === x.id && !y.shared)) && sh?.ok === 1 && sh.story.shared && sh.story.url === `${G.siteUrl().replace(/\/+$/, '')}/gift?id=${story.id}` && sh.story.sharesLeft === 4 && sh2?.ok === 1 && sh2.story.sharesLeft === 4
        && no?.ok === 1 && over.declined && noShare?.ok < 0 && fives.every(r => r?.ok === 1) && sixth?.ok < 0 && /shared 5 gift links today/.test(sixth.errorMsg) && GL.sharesLeft(giver.p) === 0
        && pend?.stories?.some(x => x.id === story.id) && !pend.stories.some(x => x.id === over.id) && pend.stories.some(x => x.id === more[4].id && !x.shared) && dis?.ok === 1 && !pend2.stories.some(x => x.id === story.id)
        && /Gift not found/.test(overPage.body) && !GL.claim(taker.p, more[5].id, {}).ok,
        `stories are offered without a link, as many as happen (${pend0?.stories?.length} waiting); shared, one gets its link (${sh?.story?.url}), 5 a day ("${sixth?.errorMsg}"); turned down it's gone; one not shared has no page and can't be collected`);

      // 1.35.2 (Fox, Dec 28 2026: "Players are asking to be able to choose what level of reward to include in the link"):
      // a capture-city story offers each title's Reinforcement pack up to the lord's own, and the one picked goes in the link.
      { const titleWas = giver.p.title, sharesWas = giver.p.giftShares; giver.p.title = 8; giver.p.giftShares = null;
        const st = GL.conquered(giver.p, 'Leptis', "Barbarian's city(9,7)"), b0 = GL.bean(st);
        const gsend2 = gconn.send; gconn.send = (cmd, data) => replies.push({ cmd, data });
        const tooHigh = ask(gconn, 'gift.share', { id: st.id, item: 'player.box.fbgift.troop.royal' });
        const picked = ask(gconn, 'gift.share', { id: st.id, item: 'player.box.fbgift.troop.super' });
        gconn.send = gsend2;
        const hb = GL.bean(GL.heroJoined(giver.p, { name: 'Nochoice', level: 9 }));
        giver.p.title = titleWas; giver.p.giftShares = sharesWas;
        const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
        ok(b0.item === 'player.box.fbgift.troop.grand' && b0.choices?.length === 9 && b0.choices[0].item === 'player.box.fbgift.troop.minor' && b0.choices[8].item === 'player.box.fbgift.troop.grand' && /Ballista/.test(b0.choices[8].contents)
          && tooHigh?.ok < 0 && picked?.ok === 1 && st.item === 'player.box.fbgift.troop.super' && /Duke Reinf/.test(picked.story.itemName) && !picked.story.choices && !hb.choices
          && js.includes('className:"gfs-pick"') && js.includes('H("gift.share",aowItem?{id:s.id,item:aowItem}:{id:s.id})'),
          `a capture-city story offers each title's Reinforcement pack up to the lord's own (${b0.choices?.length} for a Fürstin), the one picked goes in the link (${picked?.story?.itemName}), none above his title ("${tooHigh?.errorMsg}"); other stories offer no choice`); }

      // The link's page: Discord's card, and what each visitor can do.
      const tGiver = signIn('Giver'), tTaker = signIn('Taker'), tThird = signIn('Thirdy');
      const anon = await req('GET', `/gift?id=${story.id}`), own = await req('GET', `/gift?id=${story.id}`, { cookie: `aow_session=${tGiver}` }), mine = await req('GET', `/gift?id=${story.id}`, { cookie: `aow_session=${tTaker}` });
      const bad = await req('GET', '/gift?id=0123456789abcdef01234567'), badForm = await req('GET', '/gift?id=../../etc');
      ok(anon.status === 200 && /<meta property="og:title" content="Giver conquered Carthage &lt;b&gt;!">/.test(anon.body) && /<meta property="og:description" content="[^"]*collect a Baron Reinf\. Pack/.test(anon.body)
        && /<meta property="og:image" content="https?:\/\/[^"]+\/flash\/images\//.test(anon.body) && anon.body.includes(`href="/?gift=${story.id}">Sign in to collect`) && !/<b>!/.test(anon.body)
        && /This is your gift, Giver/.test(own.body) && /id="copy"/.test(own.body) && /id="collect"/.test(mine.body) && /Signed in as Taker\. You can collect 10 more gifts today\./.test(mine.body)
        && /Gift not found/.test(bad.body) && /Gift not found/.test(badForm.body),
        'the gift page carries Discord\'s card (og:title, og:description, og:image), escaped; signed out it offers Sign in to collect (/?gift=), the sharer gets Copy link, another lord Collect');
      { // No coordinates in a gift link (Fox, Dec 2 2026: "remove coordinates from facebook links. people don't like their
        // coordinates being revealed"): new stories leave them out; an older story's are taken out where it shows.
        const coords = /\(\s*-?\d+\s*,\s*-?\d+\s*\)/, t0 = story.text;
        const fresh = [GL.cityFounded(giver.p, 'Nova', 7, 8), GL.valleyTaken(giver.p, 'Lake', 'food', 'Lake Lv.10(3,4)'), GL.conquered(giver.p, 'Rome', "Barbarian's city(1,2)")].filter(Boolean);
        story.text = 'Giver built Foxhold at (123,456). Then took Barbarian\'s city(12,34).';
        const oldPage = await req('GET', `/gift?id=${story.id}`), oldBean = GL.bean(story);
        story.text = t0;
        ok(fresh.length === 3 && fresh.every(x => !coords.test(x.text) && !coords.test(x.headline)) && fresh[1].text === "Giver's army won a level 10 Lake."
          && !coords.test(story.text) && oldBean.text === "Giver built Foxhold. Then took Barbarian's city." && !/\(123,456\)|\(12,34\)/.test(oldPage.body) && oldPage.body.includes('Giver built Foxhold.'),
          `gift links show no coordinates: "${fresh[0].text}" "${fresh[1].text}" "${fresh[2].text}"; an older story's are taken out on its page ("${oldBean.text}")`);
      }

      // Collecting on the page (its POST, same site only), and in the game after signing in (gift.claim).
      const items0 = taker.p.items[story.item] || 0;
      const cross = await req('POST', '/gift/claim', { cookie: `aow_session=${tTaker}`, site: 'cross-site', body: { id: story.id } });
      const foreign = await req('POST', '/gift/claim', { cookie: `aow_session=${tTaker}`, origin: 'https://evil.example', body: { id: story.id } });
      const viaGet = await req('GET', `/gift/claim?id=${story.id}`, { cookie: `aow_session=${tTaker}` });
      const noCookie = JSON.parse((await req('POST', '/gift/claim', { origin: ORIGIN, site: 'same-origin', body: { id: story.id } })).body);
      const got = JSON.parse((await req('POST', '/gift/claim', { cookie: `aow_session=${tTaker}; aow_d=${'b'.repeat(32)}`, origin: ORIGIN, site: 'same-origin', body: { id: story.id } })).body);
      const again = JSON.parse((await req('POST', '/gift/claim', { cookie: `aow_session=${tTaker}; aow_d=${'c'.repeat(32)}`, origin: ORIGIN, site: 'same-origin', body: { id: story.id } })).body);
      const self = JSON.parse((await req('POST', '/gift/claim', { cookie: `aow_session=${tGiver}`, origin: ORIGIN, site: 'same-origin', body: { id: story.id } })).body);
      const sameBrowser = JSON.parse((await req('POST', '/gift/claim', { cookie: `aow_session=${tThird}; aow_d=${'b'.repeat(32)}`, origin: ORIGIN, site: 'same-origin', body: { id: story.id } })).body);
      const giversBrowser = JSON.parse((await req('POST', '/gift/claim', { cookie: `aow_session=${tThird}; aow_d=${'a'.repeat(32)}`, origin: ORIGIN, site: 'same-origin', body: { id: story.id } })).body);
      const tconn = { id: 'gift-third', web: true, player: third.p, ip: '198.51.100.20', device: 'd'.repeat(32), closed: false, send: (cmd, data) => replies.push({ cmd, data }), close(){} };
      G.online.set(third.p.id, tconn);
      const inGame = ask(tconn, 'gift.claim', { id: story.id }), itemPush = replies.find(r => r.cmd === 'server.ItemUpdate');
      const after = await req('GET', `/gift?id=${story.id}`, { cookie: `aow_session=${tTaker}` });
      ok(cross.status === 403 && foreign.status === 403 && viaGet.status === 405 && noCookie.ok === 0 && noCookie.signIn
        && got.ok === 1 && (taker.p.items[story.item] || 0) === items0 + 1 && /in your items.*You can collect 9 more gifts today\./.test(got.msg) && got.claimsLeft === 9 && again.ok === 0 && /already collected/.test(again.msg)
        && self.ok === 0 && /your own gift/.test(self.msg) && sameBrowser.ok === 0 && /already collected from your network or browser/.test(sameBrowser.msg)
        && giversBrowser.ok === 0 && /network or browser the lord who shared/.test(giversBrowser.msg)
        && inGame?.ok === 1 && third.p.items[story.item] === 1 && itemPush?.data.items.some(i => i.id === story.item) && /You collected this gift, Taker/.test(after.body) && /2 of 10 collected/.test(after.body),
        `a gift is collected once a lord, from the page (only from this site: another site's request is refused, ${cross.status}) or in the game (gift.claim); not by the sharer, nor from his browser or a browser that has collected it`
        + ` (${[got, again, self, sameBrowser, giversBrowser].map(r => r.msg).join(' | ')})`);

      // The limits: the first 10 lords, 10 gifts a lord a day, 24 hours.
      const R0 = G.rules.gifts; G.rules.gifts = { ...(R0 || {}), claimsPerPost: 2, claimsPerDay: 1 };
      const fourth = lord('Fourthy'), fconn = { ...tconn, id: 'gift-4', player: fourth.p, ip: '198.51.100.21', device: 'e'.repeat(32) };
      const full = ask(fconn, 'gift.claim', { id: story.id });
      giver.p.giftStories = { day: G.quests.today(now), n: 0 };
      const lit = st => (GL.share(G.db.players[st.playerId], st.id, G.now(), { free: true }), st);   // (shared, past his day's 5)
      const s2 = lit(GL.wheelWon(giver.p, '5 Cents')), daily = ask(tconn, 'gift.claim', { id: s2.id });
      s2.until = G.now() - 1; const late = ask(fconn, 'gift.claim', { id: s2.id }), latePage = await req('GET', `/gift?id=${s2.id}`);
      // (a lord with none left today: the page says so, without Collect; the last one he collects says it was)
      const s3 = lit(GL.wheelWon(giver.p, '7 Cents')), noneLeft = await req('GET', `/gift?id=${s3.id}`, { cookie: `aow_session=${tThird}` });
      const lastOne = GL.claim(fourth.p, lit(GL.wheelWon(giver.p, '6 Cents')).id, { ip: '198.51.100.31' });
      G.rules.gifts = R0;
      ok(full?.ok < 0 && /All 2 gifts/.test(full.errorMsg) && /That was your last gift for today\./.test(lastOne.msg) && lastOne.claimsLeft === 0 && /the most a day/.test(noneLeft.body) && !/id="collect"/.test(noneLeft.body) && daily?.ok < 0 && /collected 1 gifts today/.test(daily.errorMsg) && late?.ok < 0 && /expired/.test(late.errorMsg) && /This gift has expired/.test(latePage.body),
        `a post gives out rules.gifts.claimsPerPost gifts, a lord collects claimsPerDay a day, and a link works for its hours ("${full?.errorMsg}" / "${daily?.errorMsg}" / "${late?.errorMsg}")`);

      // What was collected opens as its description says.
      const g0 = Math.floor(taker.c.res.gold); taker.p.items['player.box.fbgift.gold.normal'] = 1;
      const open = G.itemUse.use(taker.p, taker.c, 'player.box.fbgift.gold.normal', G.now());
      ok(!Array.isArray(open) && Math.floor(taker.c.res.gold) - g0 === 5000 && !taker.p.items['player.box.fbgift.gold.normal'], `a collected pack opens (Normal Gold Pack: ${Math.floor(taker.c.res.gold) - g0} gold)`);
      { // The Bonus Reward packs: each gives what its gift says (the Major's own description says 1,280,000 food; it holds 640,000).
        const RK = ['food', 'wood', 'stone', 'iron', 'gold'], WORD = { food: 'Food', wood: 'Lumber', stone: 'Stone', iron: 'Iron', gold: 'Gold' }, bad = [];
        for (const id of BONUS){
          const shown = GL.contents(id), want = Object.fromEntries(RK.map(k => [k, Number((shown.match(new RegExp(`${WORD[k]} ([\\d,]+)`)) || [])[1]?.replace(/,/g, '')) || 0]));
          G.logic.settle(taker.c, taker.p, G.now()); const was = Object.fromEntries(RK.map(k => [k, Math.floor(taker.c.res[k])]));
          taker.p.items[id] = 1; const r = G.itemUse.use(taker.p, taker.c, id, G.now());
          const got = Object.fromEntries(RK.map(k => [k, Math.floor(taker.c.res[k]) - was[k]]));
          if (Array.isArray(r) || taker.p.items[id] || RK.some(k => got[k] !== want[k]) || !(want.wood > 0)) bad.push(`${id}: shows "${shown}", gave ${JSON.stringify(got)}`);
        }
        ok(!bad.length && GL.contents('player.box.visit.major') === 'Includes: Food 640,000, Lumber 320,000, Stone 320,000, Iron 320,000, Gold 320,000'
          && GL.contents('player.box.fbgift.troop.normal') === String(G.data.items['player.box.fbgift.troop.normal'].desc).trim(),
          `each Bonus Reward pack gives the food, lumber, stone, iron and gold its gift says (Major: ${GL.contents('player.box.visit.major')})` + (bad.length ? ': ' + bad.join('; ') : '')); }
      { // A Bonus Reward gift is many packs (Fox, Nov 30 2026: "10x the civilian/knight reward, 3x the other rewards").
        const counts = [...Array(10).keys()].map(t => GL.countOf({ title: t }, 'bonus'));
        const t0 = giver.p.title, gs = giver.p.giftStories; giver.p.title = 0; giver.p.giftStories = { day: G.quests.today(G.now()), n: 0 };
        const st = GL.promoted(giver.p, 'rank', 'Captain'); giver.p.title = 4; giver.p.giftStories.n = 0; const st4 = GL.cityFounded(giver.p, 'Nova', 7, 8); giver.p.title = t0; giver.p.giftStories = gs;
        GL.share(giver.p, st.id, G.now(), { free: true });
        const b = GL.bean(st), had = third.p.items[st.item] || 0; third.p.giftClaims = null;
        const r = GL.claim(third.p, st.id, { ip: '198.51.100.77', device: 'e'.repeat(32) });
        ok(counts.join() === '10,10,3,3,3,3,3,3,3,3' && st.count === 10 && st.item === 'player.box.visit.minor.2' && b.itemName === '10 × Minor Bonus Reward' && b.count === 10
          && b.contents === 'In all: Food 40,000, Lumber 20,000, Stone 20,000, Iron 20,000, Gold 20,000' && st4.count === 3 && GL.bean(st4).itemName === '3 × Medium Bonus Reward'
          && r.ok === 1 && (third.p.items[st.item] || 0) - had === 10 && r.msg === '10 × Minor Bonus Reward are in your items in Age of War. Open them from My Items. You can collect 9 more gifts today.'
          && GL.countOf({ title: 5 }, 'troop') === 1 && !GL.db[Object.keys(GL.db).find(k => GL.db[k].kind === 'conquer')]?.count,
          `a Bonus Reward gift is 10 packs at Civilian and Knight and 3 from Baronet up (${b.itemName}: ${b.contents}); a friend collects them all; other gifts are one pack`); }
      { // A promotion claimed in the Quests window on the web client offers its link (Fox, Dec 1 2026: "A player just reached
        // Viscount and did not get a reward link to share"), and sharing it counts toward the day's 5 like any other.
        const v = lord('Viscy'), qs = G.quests.state(v.p);
        v.p.title = 3; v.p.rank = 5; v.p.prestige = 100000; v.c.res.gold = 1e7; v.c.buildings['-1'].level = 10;
        for (let i = 1; i <= 9; i++) v.p.items['hero.loyalty.' + i] = 100;
        for (const d of G.quests.defs.values()) if ((d.promo === 'title' && d.level < 4) || d.promo === 'rank') qs.done[d.id] = G.now();
        const got = [], vconn = { id: 'gift-viscy', web: true, player: v.p, ip: '203.0.113.9', closed: false, send: (cmd, data) => got.push({ cmd, data }), close(){} };
        G.online.set(v.p.id, vconn);
        v.p.giftShares = { day: G.quests.today(G.now()), n: 5 };
        G.handle(vconn, 'quest.award', { castleId: v.c.id, questId: 202, packageId: 1 });
        const aw = got.find(x => x.cmd === 'quest.award')?.data, push = got.find(x => x.cmd === 'server.GiftStory')?.data?.story;
        got.length = 0; G.handle(vconn, 'gift.share', { id: push?.id, packageId: 1 }); const full = got.find(x => x.cmd === 'gift.share')?.data;
        v.p.giftShares = null; got.length = 0; G.handle(vconn, 'gift.share', { id: push?.id, packageId: 1 }); const fine = got.find(x => x.cmd === 'gift.share')?.data;
        G.online.delete(v.p.id);
        ok(aw?.ok === 1 && v.p.title === 4 && push?.headline === 'Viscy is now a Viscount!' && push.itemName === '3 × Medium Bonus Reward' && push.shared === false
          && full?.ok < 0 && fine?.ok === 1 && fine.story.url && GL.sharesLeft(v.p) === 4,
          `a new title claimed in the Quests window offers its gift link (${push?.headline}: ${push?.itemName}); sharing it counts toward the day's 5 ("${full?.errorMsg}")`);
        // The sharer gets the gift too when the first lord collects it, not one of his day's collections.
        const vItems = v.p.items[fine.story.item] || 0, vClaims = JSON.stringify(v.p.giftClaims || null), mails0 = G.mail.list(v.p).length;
        const c1 = lord('Claimone'), c2 = lord('Claimtwo');
        const r1 = GL.claim(c1.p, fine.story.id, { ip: '198.51.100.61' }), mid = v.p.items[fine.story.item] || 0, r2 = GL.claim(c2.p, fine.story.id, { ip: '198.51.100.62' });
        const mail = G.mail.list(v.p)[0];   // (newest first)
        ok(r1.ok === 1 && r2.ok === 1 && mid - vItems === 3 && (v.p.items[fine.story.item] || 0) === mid && JSON.stringify(v.p.giftClaims || null) === vClaims && G.mail.list(v.p).length === mails0 + 1
          && /Claimone collected your gift/.test(mail?.title) && /You got them too/.test(mail?.content) && GL.db[fine.story.id].sharerPaid && GL.claimsLeft(v.p) === GL.rules.claimsPerDay,
          `when the first lord collects a shared gift the sharer gets it too (${mid - vItems} packs, a mail: "${mail?.title}"), once, and not as one of his day's collections`);
        // The admin page: a lord's gift links, and his promotion's link made again (shared already, not one of his 5).
        const post = fields => new Promise((resolve, reject) => {
          const body = new URLSearchParams(fields).toString();
          const rq = http.request({ host: '127.0.0.1', port: PORTS.httpPort, path: '/admin', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), Authorization: 'Basic ' + Buffer.from('admin:' + ADMIN.pw).toString('base64') } },
            res => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: Buffer.concat(c).toString() })); });
          rq.on('error', reject); rq.end(body);
        });
        const n0 = Object.values(GL.db).filter(x => x.playerId === v.p.id && x.kind === 'title').length;
        const page = (await get('/admin?view=player&name=Viscy')).body.toString(), again = await post({ t: G.adminToken, action: 'promolink', name: 'Viscy', kind: 'title' });
        const made = Object.values(GL.db).filter(x => x.playerId === v.p.id && x.kind === 'title');
        ok(/<h3>Gift links<\/h3>/.test(page) && /He can share 4 more of his today \(of 5\) and collect 10 more of others'/.test(page) && /Viscy is now a Viscount!/.test(page) && /got his copy/.test(page) && /Make his Viscount link again/.test(page)
          && again.status === 303 && /Viscount gift link is made/.test(new URLSearchParams(again.location.split('?')[1]).get('note')) && made.length === n0 + 1 && made.every(x => x.shared) && GL.sharesLeft(v.p) === 4
          && G.security.db.audit.at(-1).detail === 'his title: Viscount',
          'the admin page lists a lord\'s gift links (shared or not, his copy, who collected each) and can make his promotion\'s link again, shared and not one of his 5'); }
      { // The admin page's gift links (Fox, Nov 30 2026: "generate a link for a major that will work to replace the one I wasted").
        const post = fields => new Promise((resolve, reject) => {
          const body = new URLSearchParams(fields).toString();
          const rq = http.request({ host: '127.0.0.1', port: PORTS.httpPort, path: '/admin', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), Authorization: 'Basic ' + Buffer.from('admin:' + ADMIN.pw).toString('base64') } },
            res => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: Buffer.concat(c).toString() })); });
          rq.on('error', reject); rq.end(body);
        });
        const tab = (await get('/admin?view=gifts')).body.toString();
        const made = await post({ t: G.adminToken, action: 'giftlink', item: 'player.box.visit.major', count: '3', max: '1', days: '7', from: 'Age of War', headline: '', text: '' });
        const bad = await post({ t: G.adminToken, action: 'giftlink', item: 'player.box.visit.major', count: '0', max: '1', days: '7', from: '', headline: '', text: '' });
        const id = (made.body.match(/\/gift\?id=([0-9a-f]{24})/) || [])[1], s = id && GL.db[id];
        taker.p.giftClaims = null; third.p.giftClaims = null;
        const had = taker.p.items['player.box.visit.major'] || 0;
        const page0 = (await get(`/gift?id=${id}`)).body.toString();
        const r1 = GL.claim(taker.p, id, { ip: '198.51.100.78', device: 'f'.repeat(32) }), r2 = GL.claim(third.p, id, { ip: '198.51.100.79', device: '9'.repeat(32) });
        const page1 = (await get(`/gift?id=${id}`)).body.toString(), tab1 = (await get('/admin?view=gifts')).body.toString();
        ok(/Gift links/.test(tab) && /value="player.box.visit.major"/.test(tab) && made.status === 200 && s && s.kind === 'admin' && s.playerId === null && s.count === 3 && s.max === 1 && s.until - s.at === 7 * 86400000
          && /Gift link for <b>3 × Major Bonus Reward<\/b>/.test(made.body) && /must|1 to 1,000/.test(bad.body) && Object.values(GL.db).filter(x => x.kind === 'admin').length === 1
          && /3 × Major Bonus Reward/.test(page0) && /In all: Food 1,920,000, Lumber 960,000, Stone 960,000, Iron 960,000, Gold 960,000/.test(page0) && /Shared by Age of War/.test(page0) && /A gift from Age of War/.test(page0)
          && /0 of 1 collected · 168 hours left/.test(page0) && /collect 3 × Major Bonus Reward in Age of War/.test(page0)
          && r1.ok === 1 && (taker.p.items['player.box.visit.major'] || 0) - had === 3 && r2.ok === 0 && r2.msg === 'This gift has been collected.'
          && /Every gift from this post has been collected/.test(page1) && new RegExp(`1 of 1: ${taker.p.name}`).test(tab1) && G.security.db.audit.at(-1).action === 'made a gift link for',
          `the admin page makes a gift link (3 × Major Bonus Reward for 1 lord, 7 days): its page, the first lord collects all 3, the next is told it's collected, and the Gifts tab lists who did`); }

      // The web client: the pop-up, and collecting after signing in from a link.
      const pub = path.join(__dirname, '..', 'public'), idx = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
      const js = fs.readFileSync(path.join(pub, 'assets', idx.match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8'), css = fs.readFileSync(path.join(pub, 'assets', idx.match(/index-aow[0-9a-f]+\.css/)[0]), 'utf8');
      ok(js.includes('function aowGiftPop(') && js.includes('children:[t.jsx(aowGiftPop,{}),Jf,Jf,') && js.includes('c==="server.GiftStory"') && js.includes('H("gift.pending",{})') && js.includes('H("gift.dismiss",{id:s.id})') && js.includes('H("gift.share",aowItem?{id:s.id,item:aowItem}:{id:s.id})') && js.includes('"Share with your friends?"') && js.includes('children:"No thanks"')
        && js.includes('get("gift")') && js.includes('H("gift.claim",{id:gid})') && js.includes('"Share with your friends"') && js.includes('"Copy link"') && css.includes('/* aow: gift link dialogs */'),
        'the web client pops up a story with its link to copy, and collects a gift after signing in from /?gift=');
      G.online.delete(giver.p.id); G.online.delete(third.p.id);
    }
    {
      // Fox (Nov 30 2026): "check that the items that are given are correct, and that the items given function
      // properly." Every gift link pack, opened from My Items as the web client does (shop.useGoods), against what
      // its description says; then each item inside them, used where the web client uses it.
      const G = srv.game, now = G.now();
      const acct = { name: 'Opener', createdAt: now, playerId: null }; G.db.accounts.opener = acct;
      const p = G.createPlayer(acct), c = G.castlesOf(p)[0], replies = [];
      const conn = { id: 'opener', web: true, player: p, ip: 'test', closed: false, send: (cmd, data) => replies.push({ cmd, data }), close(){} };
      const ask = (cmd, data) => { replies.length = 0; G.handle(conn, cmd, { ...data, castleId: c.id, packageId: 1 }); return replies.find(r => r.cmd === cmd)?.data; };
      const RES = { Food: 'food', Lumber: 'wood', Stone: 'stone', Iron: 'iron', Gold: 'gold' };
      // (the troop each Reinf. Pack holds, as its description names it: the Civilian's Workers to the Prinzessin's Rams)
      const TROOP = { minor: 'peasants', lesser: 'militia', medium: 'scouter', normal: 'pikemen', greater: 'swordsmen', superior: 'archer', major: 'lightCavalry', super: 'heavyCavalry', grand: 'ballista', royal: 'batteringRam' };
      const ITEM = { amulet: ['player.box.gambling.3', 1], exp: ['player.experience.1.a', 1], farming: ['player.resinc.1', 1], herohunting: ['consume.refreshtavern.1', 2], holywater: ['hero.reset.1', 1],
        lumbering: ['player.resinc.2', 1], merchant: ['consume.transaction.1', 1], mining: ['player.resinc.4', 1], minspeaker: ['consume.1.a', 1], speaker: ['consume.1.a', 3], speedup: ['consume.2.a', 1] };
      const packs = Object.keys(G.data.items).filter(i => i.startsWith('player.box.fbgift')).sort(), bad = [], seen = { res: 0, troop: 0, item: 0 };
      for (const id of packs){
        const it = G.data.items[id], desc = String(it.desc || ''), [, kind, size] = id.match(/^player\.box\.fbgift\.([a-z]+)(?:\.([a-z]+))?$/);
        for (const k of ['food', 'wood', 'stone', 'iron', 'gold']) c.res[k] = 1e6;
        c.troops = {}; for (const [i] of Object.values(ITEM)) delete p.items[i];
        p.items[id] = 1;
        const before = { res: { ...c.res }, items: { ...p.items } }, r = ask('shop.useGoods', { itemId: id, num: 1 });
        const used = r?.ok === 1 && !p.items[id];
        let good = false, what = '';
        if (/^(food|wood|stone|iron|gold)$/.test(kind)){
          const m = desc.match(/Includes:\s*(Food|Lumber|Stone|Iron|Gold)\s+([\d,]+)/), k = m && RES[m[1]], want = m ? Number(m[2].replace(/,/g, '')) : 0, got = k ? c.res[k] - before.res[k] : 0;
          good = k === kind && Math.abs(got - want) < 1 + want * 0.001 && ['food', 'wood', 'stone', 'iron', 'gold'].filter(x => x !== k).every(x => Math.abs(c.res[x] - before.res[x]) < 1000);
          what = `${k} +${Math.round(got)} (says ${want})`; seen.res++;
        } else if (kind === 'troop'){
          const f = TROOP[size], n = c.troops[f] || 0, others = Object.entries(c.troops).filter(([k, v]) => k !== f && v > 0);
          good = n >= 10 && n <= 100 && !others.length && new RegExp(`10 - 100 ${G.data.troops[Object.keys(G.data.troops).find(t => G.data.troops[t].field === f)].name.slice(0, 5)}`, 'i').test(desc);
          what = `${n} ${f}`; seen.troop++;
        } else {
          const [inner, n] = ITEM[kind] || [];
          good = !!inner && (p.items[inner] || 0) === n;
          what = `${p.items[inner] || 0} ${inner}`; seen.item++;
        }
        if (!used || !good) bad.push(`${id} (${desc}): ${used ? '' : 'not used; '}${what}${r?.ok === 1 ? '' : ' ' + r?.errorMsg}`);
      }
      ok(packs.length === 71 && !bad.length && seen.res === 50 && seen.troop === 10 && seen.item === 11,
        `all 71 gift packs open from My Items and give what their descriptions say: ${seen.res} resource packs to the gold, ${seen.troop} troop packs (10 to 100 of the troop named), ${seen.item} item packs` + (bad.length ? ': ' + bad.join(' | ') : ''));

      // And what's inside works where the game uses it.
      const give = (id, n = 1) => { p.items[id] = n; };
      const h = { ...G.heroes.makeHero(5, null, new Set()), id: G.store.id(), status: 0, level: 5, exp: 0 }; G.heroes.list(c).push(h);
      const res = {};
      // Aries Amulet: a spin of the Wheel of Fortune, a prize given.
      give('player.box.gambling.3'); const snap = JSON.stringify([c.res, p.items, p.coins, c.troops]);
      const spin = ask('shop.useGoods', { itemId: 'player.box.gambling.3', num: 1 });
      const wonAries = spin?.itemBeans?.[0]?.id === 'player.box.gambling.3' ? spin.itemBeans[0].count : 0;   // (the wheel can give an Aries Amulet back)
      res.amulet = spin?.ok === 1 && (p.items['player.box.gambling.3'] || 0) === wonAries && JSON.stringify([c.res, p.items, p.coins, c.troops]) !== snap;
      // Anabasis: 1,000 experience or 8% of the level's, whichever is more.
      give('player.experience.1.a'); const want = Math.max(1000, Math.round(G.heroes.expToNext(5) * 0.08)), xp0 = h.exp, lv0 = h.level;
      const ana = ask('hero.useItem', { heroId: h.id, itemId: 'player.experience.1.a' });
      let total = 0; for (let L = lv0; L < h.level; L++) total += G.heroes.expToNext(L);
      res.anabasis = ana?.ok === 1 && !p.items['player.experience.1.a'] && total + h.exp - xp0 === want;
      // Plowshares, Arch Saw, Blower: +25% food, lumber, iron for 24 hours.
      for (const [id, k] of [['player.resinc.1', 'food'], ['player.resinc.2', 'wood'], ['player.resinc.4', 'iron']]){
        give(id); const b0 = G.logic.rates(c, p, G.now()).detail[k].item, u = ask('shop.useGoods', { itemId: id, num: 1 }), b1 = G.logic.rates(c, p, G.now()).detail[k].item;
        res[id] = u?.ok === 1 && !p.items[id] && b1 - b0 === 25;
      }
      // Hero Hunting: a new list at the Inn, the item used instead of gold.
      c.buildings[1] = { typeId: 21, level: 3, status: 0, startTime: 0, endTime: 0 };
      const inn0 = ask('hero.getHerosListFromTavern', {}).heros.map(x => x.heroName || x.name).join(), g0 = c.res.gold;
      give('consume.refreshtavern.1', 2); const ref = ask('hero.refreshHerosListFromTavern', {}), inn1 = (ref?.heros || []).map(x => x.heroName || x.name).join();
      res.heroHunting = ref?.ok === 1 && p.items['consume.refreshtavern.1'] === 1 && inn1 !== inn0 && Math.abs(c.res.gold - g0) < 1000;
      // Holy Water: a hero's attribute points back to spend again (one for a hero up to level 10).
      h.level = 8; h.added = { pol: 3, atk: 2, int: 1 }; h.points = 0; give('hero.reset.1');
      const hw = ask('hero.resetPoint', { heroId: h.id });
      res.holyWater = hw?.ok === 1 && !p.items['hero.reset.1'] && h.points === 6 && h.added.pol + h.added.atk + h.added.int === 0;
      // Merchant Fleet: a Marketplace delivery arrives at once.
      const M = G.db.webMarket ??= { seq: 0, offers: [], shipments: [] }; const shipId = (M.seq = (M.seq || 0) + 1);
      M.shipments.push({ id: shipId, playerId: p.id, castleId: c.id, resource: 'stone', amount: 12345, endTime: G.now() + 3600e3 });
      give('consume.transaction.1'); const st0 = c.res.stone, fleet = ask('market.speedUp', { shipmentId: shipId });
      res.merchantFleet = fleet?.ok === 1 && !p.items['consume.transaction.1'] && Math.round(c.res.stone - st0) >= 12345 && !G.db.webMarket.shipments.some(x => x.id === shipId);
      // Speaker: Abandon Loyalty (the web client's use for it; its World chat is free).
      give('consume.1.a'); c.loyalty = 80; const spk = ask('interior.abandonLoyalty', {});
      res.speaker = spk?.ok === 1 && !p.items['consume.1.a'] && c.loyalty === 0;
      // Beginner Guidelines: 15 minutes off a building.
      const bpos = 2; c.buildings[bpos] = { typeId: 1, level: 0, status: 1, startTime: G.now(), endTime: G.now() + 3600e3 }; const e0 = c.buildings[bpos].endTime;
      give('consume.2.a'); const bg = ask('castle.speedUpBuildCommand', { positionId: bpos, itemId: 'consume.2.a' });
      res.guidelines = bg?.ok === 1 && !p.items['consume.2.a'] && Math.abs(e0 - c.buildings[bpos].endTime - 15 * 60e3) < 2000;
      const broke = Object.entries(res).filter(([, v]) => !v).map(([k]) => k);
      ok(!broke.length, `what the packs hold works: the Aries Amulet spins, Anabasis gives ${want} experience, Plowshares, Arch Saw and Blower add 25% production, Hero Hunting refreshes the Inn, Holy Water resets a hero, a Merchant Fleet lands a delivery, a Speaker abandons a city's loyalty, Beginner Guidelines take 15 minutes off a building`
        + (broke.length ? ': not ' + broke.join(', ') : ''));
    }
    {
      // Fox (Nov 30 2026): "If a player does not have an item from this screen [Award Hero], it will allow the player
      // to buy them for free. The item should cost the same amount of gold as it does in the shop."
      const G = srv.game, shop = require('../src/game/goldshop'), was = G.rules.noCents; G.rules.noCents = true;
      const acct = { name: 'Awardy', createdAt: G.now(), playerId: null }; G.db.accounts.awardy = acct;
      const p = G.createPlayer(acct), c = G.castlesOf(p)[0], replies = [];
      const conn = { id: 'award-test', web: true, player: p, ip: 'test', closed: false, send: (cmd, data) => replies.push({ cmd, data }), close(){} };
      const ask = (cmd, data) => { replies.length = 0; G.handle(conn, cmd, { ...data, castleId: c.id, packageId: 1 }); return replies.find(r => r.cmd === cmd)?.data; };
      const h = { ...G.heroes.makeHero(5, null, new Set()), id: G.store.id(), status: 0, level: 5, exp: 0 }; G.heroes.list(c).push(h);
      const ANA = 'player.experience.1.a', ONWAR = 'player.experience.1.c', price = id => shop.goldPrice(G.rules, G.data.items[id]);
      const catalog = ask('shop.getCatalog', {}), listed = id => catalog.tabs.flatMap(t => t.items).find(i => i.id === id)?.price;
      delete p.items[ANA]; delete p.items[ONWAR]; c.res.gold = 10e6; p.coins = 1e6;
      const exp0 = h.exp + G.heroes.expToNext(h.level) * 0, lv0 = h.level, g0 = Math.floor(c.res.gold), coins0 = p.coins;
      const bought = ask('hero.useItem', { heroId: h.id, itemId: ANA }), g1 = Math.floor(c.res.gold);
      p.items[ANA] = 1; const owned = ask('hero.useItem', { heroId: h.id, itemId: ANA }), g2 = Math.floor(c.res.gold);
      c.res.gold = 5; const poor = ask('hero.useItem', { heroId: h.id, itemId: ONWAR });
      G.rules.noCents = was;
      ok(price(ANA) > 0 && listed(ANA) === price(ANA) && bought?.ok === 1 && g0 - g1 === price(ANA) && p.coins === coins0 && (h.level > lv0 || h.exp > exp0) && !p.items[ANA]
        && owned?.ok === 1 && g2 === g1 && poor?.ok < 0 && poor.errorMsg === `${String(G.data.items[ONWAR].name).trim()} costs ${price(ONWAR).toLocaleString('en-US')} gold in the shop; your cities have 5.` && Math.floor(c.res.gold) === 5 && !p.items[ONWAR],
        `an award the lord doesn't have is bought at the shop's gold price (Anabasis ${price(ANA).toLocaleString('en-US')} gold, as the shop lists it), not for cents; one he has costs nothing; without the gold it says what it costs ("${poor?.errorMsg}")`);
      const pub = path.join(__dirname, '..', 'public'), js = fs.readFileSync(path.join(pub, 'assets', fs.readFileSync(path.join(pub, 'index.html'), 'utf8').match(/index-aow[0-9a-f]+\.js/)[0]), 'utf8');
      ok(js.includes('function aowAwardPx(') && js.includes('Awarding buys one for ${me(aowP)} gold.'), 'the Award Hero window says what an award the lord doesn\'t have costs in gold');
    }
    {
      // The fresh start (the admin page's Fresh start tab; Fox, Nov 28 2026: "wipe the server (keeping player
      // accounts) and prepare for official release"). Last: the world isn't saved after it (the server restarts).
      const G = srv.game, S = G.security, db = G.db, seed = db.seed;
      const accs = Object.keys(db.accounts).length, lords = Object.keys(db.players).length, cities = Object.keys(db.castles).length;
      const withLord = Object.values(db.accounts).find(a => a.playerId && db.players[a.playerId] && !S.banOf(a));
      S.mute(db.players[withLord.playerId], null, 'Spam'); S.banKey('ip', '198.51.100.7', null, 'Scanner');
      const post = fields => new Promise((resolve, reject) => {
        const body = new URLSearchParams(fields).toString();
        const rq = http.request({ host: '127.0.0.1', port: PORTS.httpPort, path: '/admin', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), Authorization: 'Basic ' + Buffer.from('admin:' + ADMIN.pw).toString('base64') } },
          res => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: Buffer.concat(c).toString() })); });
        rq.on('error', reject); rq.end(body);
      });
      const tab = await get('/admin?view=wipe'), unsure = await post({ t: G.adminToken, action: 'wipe', confirm: 'wipe' });
      const kept = !G.store.held && Object.keys(G.db.players).length === lords;
      const done = await post({ t: G.adminToken, action: 'wipe', confirm: 'WIPE' });
      const fresh = JSON.parse(fs.readFileSync(path.join(dataDir, 'world.json'), 'utf8')), bdir = path.join(dataDir, 'backups');
      const bfiles = fs.existsSync(bdir) ? fs.readdirSync(bdir).filter(n => /^world-before-wipe-/.test(n)) : [], old = bfiles.length === 1 ? JSON.parse(fs.readFileSync(path.join(bdir, bfiles[0]), 'utf8')) : null;
      const ma = fresh.accounts[withLord.name.toLowerCase()];
      ok(/Fresh start/.test(tab.body) && /Wipe the world/.test(tab.body) && unsure.status === 303 && /Nothing was wiped/.test(new URLSearchParams(unsure.location.split('?')[1]).get('note')) && kept
        && done.status === 200 && /The world is wiped/.test(done.body)
        && Object.keys(fresh.accounts).length === accs && Object.values(fresh.accounts).every(a => a.playerId === null) && ma.scrypt?.hash === withLord.scrypt?.hash && ma.email === withLord.email
        && !Object.keys(fresh.players).length && !Object.keys(fresh.castles).length && !Object.keys(fresh.tiles).length && ['alliances', 'armies', 'hh', 'npc', 'market', 'webMarket', 'votes', 'fame', 'chatLog', 'newsboard'].every(k => fresh[k] == null)
        && fresh.seed === seed && fresh.security.bans.ip['198.51.100.7']?.reason === 'Scanner' && /wiped the world/.test(fresh.security.audit.at(-1).action) && ma.carry?.adminMute?.reason === 'Spam'
        && old && Object.keys(old.players).length === lords && Object.keys(old.castles).length === cities && G.store.held,
        `Fresh start: only with WIPE typed; the world (${lords} lords, ${cities} cities) is copied to data/backups, then the new world keeps the ${accs} accounts (passwords, e-mails), the bans and the audit log, the same map, and nothing else; a muted lord's mute waits for his next lord`);
      // A server started on the new world (as after the restart): the map is set up again, and a player signing in
      // founds a new lord and city, still muted.
      const srv2 = main({ httpPort: PORTS.httpPort + 30, gamePort: PORTS.gamePort + 30, policyPort: PORTS.policyPort + 30, dataDir, cacheDir: path.join(dataDir, 'cache'), speed: 600, logLevel: 'error', embedded: true, assetCdn: '', adminPassword: ADMIN.pw });
      try {
        const G2 = srv2.game, a2 = G2.db.accounts[withLord.name.toLowerCase()], p2 = G2.createPlayer(a2);
        ok(Object.keys(G2.db.players).length === 1 && G2.castlesOf(p2).length === 1 && p2.name === withLord.name && G2.security.muteOf(p2)?.reason === 'Spam' && !a2.carry && Object.keys(G2.db.hh || {}).length > 0,
          `after the restart a returning player founds a new lord and city (${G2.castlesOf(p2)[0]?.name}), muted as before; the Historic Cities' heroes are placed again`);
      } finally { srv2.close(); }
    }
  } catch (e){
    failures++; console.log('FAIL ' + e.stack);
  } finally {
    srv.close();
    const unhandled = path.join(dataDir, 'unhandled.log');
    if (fs.existsSync(unhandled)) console.log('unhandled.log entries:', fs.readFileSync(unhandled, 'utf8').trim().split('\n').length);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})();
