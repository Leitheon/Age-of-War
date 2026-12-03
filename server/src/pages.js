'use strict';
// The sign-in screen's reference pages (DoA's /heroes, /npcs and /droptable), from the templates in pages/, with
// their numbers from this server's own rules and data:
//   /heroes              Historic Heroes (its list from /heroes.json and /heroes-status.json)
//   /heroes.json         every historic hero: id, name, leadership, attack, politics, intelligence, bio
//   /heroes-status.json  { id: { k, t } }: owned (hired or held), barb (in a barbarian city: its level, not where),
//                        hc (rules a Historic City), or no rumors
//   /npcs                the NPC page (what's in a place is learned by scouting it)
//   /droptable           rules.battleDrops, as tables
//   /calculator          the Battle Calculator (Fox, Dec 3 2026), working battles out with POST /calc.json
//   /report              the battle report viewer: ?id= from a report's link, else a box to paste one into
//   /report.json         ?id=: that report (its XML as the game keeps it, the names of the items it turned up)
//   /gift                ?id=: a gift link (giftlinks.js), with Discord's preview tags; /gift/claim collects it
const fs = require('fs');
const path = require('path');
const world = require('./game/world');
const battleCalc = require('./game/battlecalc');

const DIR = path.join(__dirname, '..', 'pages');
const HTML = 'text/html; charset=utf-8', JSON_T = 'application/json; charset=utf-8';
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const template = name => fs.readFileSync(path.join(DIR, name), 'utf8');
// Each page's top bar links the others (Fox, Dec 3 2026: "at the top of each of the webpages, there should be links to
// each of the other webpages"), the page itself marked; one list here, put in after the page's brand.
const NAV = [['/heroes', 'Heroes'], ['/npcs', 'NPCs'], ['/droptable', 'Drop Table'], ['/calculator', 'Battle Calculator']];
const NAV_CSS = `<style>
  .sitenav{display:flex; align-items:center; gap:20px; margin-left:10px; overflow-x:auto; scrollbar-width:none}
  .sitenav::-webkit-scrollbar{display:none}
  .sitenav a{color:var(--muted,#9db8cf); font-family:"Cinzel",serif; font-size:.84rem; letter-spacing:.04em; white-space:nowrap;
    padding:6px 0 4px; border-bottom:2px solid transparent; text-decoration:none}
  .sitenav a:hover{color:var(--gold-bright,#ffe3a0); text-decoration:none}
  .sitenav a.on{color:var(--gold-bright,#ffe3a0); border-bottom-color:var(--gold,#e8c66a)}
  .sitenav a:focus-visible{outline:2px solid var(--gold,#e8c66a); outline-offset:2px}
  @media (max-width:640px){
    .topbar .wrap{height:auto; flex-wrap:wrap; gap:0 16px; padding-top:8px; padding-bottom:4px}
    .sitenav{margin-left:0; width:100%; gap:16px}
  }
</style>`;
const withNav = (page, here) => (...args) => {
  const r = page(...args); if (!r || typeof r.body !== 'string') return r;
  const nav = `<nav class="sitenav" aria-label="Age of War pages">${NAV.map(([href, label]) => `<a href="${href}"${href === here ? ' class="on" aria-current="page"' : ''}>${label}</a>`).join('')}</nav>`;
  const body = r.body.replace(/(<div class="brand">[\s\S]*?<\/div>)/, `$1\n  ${nav}`).replace('</head>', `${NAV_CSS}\n</head>`);
  return { ...r, body };
};
const fill = (html, vals) => html.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vals ? vals[k] : m));

module.exports = game => {
  const R = () => game.rules;

  // The Historic Heroes page (Fox, Dec 3 2026: "The page only needs to show the historic heroes"; its Experience & XP
  // tab is gone): its list comes from /heroes.json and /heroes-status.json.
  const heroesPage = () => ({ body: template('heroes.html'), type: HTML });

  const heroesJson = () => {
    // (a Historic City's ruler with his ruler's stats, rules.historic.rulerStats)
    const list = [...game.hh.roster.values()].map(h => { const b = game.hh.baseOf(h); return { id: h.id, name: h.name, leadership: b.ldr || 0, attack: b.atk || 0, politics: b.pol || 0, intelligence: b.int || 0, bio: h.bio || '' }; });
    return { body: JSON.stringify(list), type: JSON_T };
  };

  // Where each hero is, without the place: Enquire Details at the Inn is what tells that.
  const heroesStatus = () => {
    const out = {};
    for (const h of game.hh.roster.values()){
      const s = game.hh.state(h.id);
      if (!s) continue;
      if (s.status === 'hired' || s.status === 'seized'){
        const c = game.db.castles[s.castleId], p = c && game.db.players[c.playerId];
        out[h.id] = { k: 'owned', t: p ? `${s.status === 'hired' ? 'Serving' : 'Held by'} ${p.name}` : 'Owned' };
      } else if (s.status === 'free' && s.fieldId != null){
        // (the barbarian city's level, never where it is: Fox, Dec 3 2026)
        const lv = world.tileAt(game.store, s.fieldId)?.level;
        out[h.id] = { k: 'barb', t: lv ? `In a level ${lv} barbarian city` : 'In a barbarian city' };
      }
      // (a Historic City's ruler, rules.historic.rulers: while a lord holds the city, it waits to rule it again)
      else if (s.status === 'ruler'){ const hc = world.historicAt(s.fieldId); out[h.id] = { k: 'hc', t: `Rules ${hc?.name}` }; }
      else if (s.status === 'bound'){ const c = game.db.castles[s.castleId], p = c && game.db.players[c.playerId]; out[h.id] = { k: 'owned', t: `Rules ${c?.name || 'his city'}${p ? ` for ${p.name}` : ''}` }; }
    }
    return { body: JSON.stringify(out), type: JSON_T };
  };

  // rules.battleDrops: an item's chance by the place and its level (armies.treasure reads it the same way).
  const dropPage = () => {
    const cfg = R().battleDrops || {}, items = cfg.items || {};
    const chance = (row, level) => {
      if (typeof row === 'number') return row;
      if (Array.isArray(row)) return row[Math.max(1, Math.min(row.length + 1, level)) - 1] || 0;
      if (row && typeof row === 'object'){ const at = Object.keys(row).map(Number).filter(l => l <= level).sort((a, b) => b - a)[0]; return at === undefined ? 0 : row[at]; }
      return 0;
    };
    const kinds = [['valley', 'Valleys and flats', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'Lv '], ['npc', 'Barbarian cities', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'Lv '],
      ['historic', 'Historic Cities', [12, 14, 16, 18], 'Lv '], ['pvp', "Lords' cities", [0], '']];
    const tables = cfg.enabled === false ? '<p class="sec-sub">Battles turn up no treasure on this server.</p>' : kinds.map(([k, title, levels, pre]) => {
      const rows = Object.entries(items).filter(([, t]) => t[k] != null).map(([id, t]) => [id, levels.map(L => chance(t[k], L))]).filter(([, cs]) => cs.some(c => c > 0));
      if (!rows.length) return '';
      const head = levels.map(L => `<th>${k === 'pvp' ? 'Chance' : pre + L}</th>`).join('');
      const body = rows.map(([id, cs]) => `<tr><td>${esc(game.items.name(id))}</td>${cs.map(c => `<td>${c ? c + '%' : '—'}</td>`).join('')}</tr>`).join('');
      return `<div class="sec-head"><h2>${title}</h2><span class="bar"></span></div><div class="tblwrap"><table><thead><tr><th>Item</th>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
    }).join('');
    return { body: fill(template('droptable.html'), { MIN_KILL: `${Math.round((cfg.minKillShare ?? 0) * 100)}%`, TABLES: tables }), type: HTML };
  };

  // A battle or scout report a lord shared by its link (reports.js: share ids). Only what the report itself says,
  // with the names of the items, buildings and technologies it mentions.
  const reportJson = q => {
    const found = game.reports.find(q.get('id'));
    if (!found || !game.reports.shareable(found.r)) return { body: JSON.stringify({ ok: 0, error: 'This report is not available. The link may be wrong, or the report was deleted.' }), type: JSON_T };
    const r = found.r, items = {}, buildings = {}, techs = {};
    for (const part of String(/\battackWinnerItems="([^"]*)"/.exec(r.content)?.[1] || '').split(',')){
      const id = part.split('=')[0].trim(); if (!id) continue;
      const it = game.data.items?.[id]; items[id] = { n: it?.name || id, i: it?.icon || '' };
    }
    for (const [, t] of String(r.content).matchAll(/<buildingType type="(\d+)"/g)) buildings[t] = game.data.buildings?.[t]?.name || `Building ${t}`;
    for (const [, t] of String(r.content).matchAll(/<techType type="(\d+)"/g)) techs[t] = game.data.techs?.[t]?.name?.trim() || `Technology ${t}`;
    // (a scout report's defender for the Battle Calculator's Load Scout Report, as the server fights it: battlecalc.js)
    const calc = battleCalc.fromScout(game, r);
    return { body: JSON.stringify({ ok: 1, title: r.title || '', eventTime: r.eventTime || '', startPos: r.startPos || '', targetPos: r.targetPos || '', xml: r.content, items, buildings, techs, ...(calc ? { calc } : {}) }), type: JSON_T };
  };

  // A gift link (giftlinks.js): the story, its gift and how many are left, with the preview tags Discord draws as a
  // card (og:*), and what this browser's lord can do: collect it (signed in: the aow_session cookie), or sign in at
  // /?gift=<id>, where the game collects it. who: the request's clientOf() and its session cookie (http.js).
  const giftPage = (q, body, who = {}) => {
    const G = game.giftLinks, now = game.now(), s0 = G.find(q.get('id')), s = s0 && s0.shared !== false ? s0 : null, site = String(game.siteUrl() || '').replace(/\/+$/, '');   // (a story not shared has no link)
    const me = G.sessionLord(who.session, now);
    if (!s){
      const msg = 'This gift link doesn\'t work. Check that you copied all of it, or ask for a new one.';
      return { body: fill(template('gift.html'), { TITLE: 'Gift · Age of War', OG_TITLE: 'Age of War', OG_DESC: esc(msg), OG_URL: esc(site + '/gift'), OG_IMAGE: '', HEADLINE: 'Gift not found',
        TEXT: esc(msg), FROM: '', ICON: '', ITEM: '', CONTENTS: '', STATUS: '', ACTION: `<a class="btn" href="/">Play Age of War</a>`, DATA: '{}' }), type: HTML };
    }
    const b = G.bean(s, now), a = b.count > 1 ? '' : /^[AEIOU]/i.test(b.itemName) ? 'an ' : 'a ';
    const hoursLeft = Math.max(0, Math.ceil((s.until - now) / 3600000));
    const status = b.expired ? 'This gift has expired.' : b.left ? `${b.collected} of ${b.max} collected · ${hoursLeft} ${hoursLeft === 1 ? 'hour' : 'hours'} left` : `All ${b.max} collected`;
    let action;
    if (b.expired || !b.left) action = `<p class="note">${esc(b.expired ? `Gifts can be collected for ${b.hours} hours after they're shared.` : 'Every gift from this post has been collected.')}</p><a class="btn ghost" href="/">Play Age of War</a>`;
    else if (!me) action = `<a class="btn" href="/?gift=${esc(s.id)}">Sign in to collect</a><p class="note">Sign in to Age of War and the gift goes to your items.</p>`;
    else if (me.p.id === s.playerId) action = `<p class="note">This is your gift, ${esc(me.p.name)}. Share the link with your friends so they can collect it.</p><button class="btn" type="button" id="copy">Copy link</button>`;
    else if (s.claims.includes(me.p.id)) action = `<p class="note">You collected this gift, ${esc(me.p.name)}.</p><a class="btn ghost" href="/">Play Age of War</a>`;
    else if (!G.claimsLeft(me.p, now)) action = `<p class="note">You've collected ${G.rules.claimsPerDay} gifts today, ${esc(me.p.name)}, the most a day. Come back after the daily reset.</p><a class="btn ghost" href="/">Play Age of War</a>`;
    else { const left = G.claimsLeft(me.p, now); action = `<button class="btn" type="button" id="collect">Collect</button><p class="note">Signed in as ${esc(me.p.name)}. You can collect ${left} more ${left === 1 ? 'gift' : 'gifts'} today.</p>`; }
    const icon = b.icon ? site + b.icon : '';
    return { body: fill(template('gift.html'), {
      TITLE: esc(`${b.headline} · Age of War`), OG_TITLE: esc(b.headline), OG_DESC: esc(`${b.text} Open the link to collect ${a}${b.itemName} in Age of War.`), OG_URL: esc(b.url),
      OG_IMAGE: icon ? `<meta property="og:image" content="${esc(icon)}">` : '', HEADLINE: esc(b.headline), TEXT: esc(b.text), FROM: b.from ? `Shared by ${esc(b.from)}` : '',
      ICON: b.icon ? `<img src="${esc(b.icon)}" alt="" onerror="this.remove()">` : '', ITEM: esc(b.itemName), CONTENTS: esc(b.contents), STATUS: esc(status), ACTION: action,
      DATA: JSON.stringify({ id: s.id, url: b.url }).replace(/</g, '\\u003c') }), type: HTML };
  };
  // Its Collect button (POST, same site only: http.js).
  const giftClaim = (q, body, who = {}) => {
    let id = q.get('id'); try { id = JSON.parse(body || '{}').id || id; } catch (e){}
    const G = game.giftLinks, me = G.sessionLord(who.session);
    if (!me) return { ok: 0, msg: 'Sign in to Age of War to collect this gift.', signIn: true };
    const no = game.security.refusal(who, me.a);
    if (no) return { ok: 0, msg: no };
    return G.claim(me.p, id, who);
  };

  // The Battle Calculator page (Fox, Dec 3 2026: a link to "the calculator webpage" in the game's banner): the game's
  // own calculator (handlers/webcalc.js, game.calcBattle) for anyone, with the presets (/calc-presets.json) and scout
  // reports (/report.json's calc) the game's Rally Spot calculator loads. Its troops, defenses and names are this
  // server's.
  const calcPage = () => {
    const troops = Object.values(game.data.troops || {}).sort((a, b) => a.id - b.id).map(x => ({ field: x.field, name: String(x.name || x.field).trim() }));
    const forts = Object.values(game.data.forts || {}).sort((a, b) => a.id - b.id).map(x => ({ id: x.id, field: x.field, name: String(x.name || x.field).trim() }));
    const data = JSON.stringify({ troops, forts }).replace(/</g, '\\u003c');
    return { body: fill(template('calculator.html'), { DATA: data }), type: HTML };
  };
  // POST /calc.json: one battle, { attacker, defender } as the page sends them; 60 a minute from one address.
  const calcHits = new Map();
  const calcJson = (q, body, who = {}) => {
    const now = Date.now(), ip = who.ip || '?', h = (calcHits.get(ip) || []).filter(at => now - at < 60000);
    if (h.length >= 60) return { ok: 0, msg: 'Too many battles at once. Wait a minute and try again.' };
    h.push(now); calcHits.set(ip, h);
    if (calcHits.size > 5000) for (const [k, v] of calcHits) if (!v.some(at => now - at < 60000)) calcHits.delete(k);
    let d; try { d = JSON.parse(body || '{}'); } catch (e){ return { ok: 0, msg: "That isn't a battle." }; }
    const out = game.calcBattle ? game.calcBattle(d) : { err: 'The calculator is off.' };
    return out.err ? { ok: 0, msg: out.err } : { ok: 1, ...out };
  };
  const routes = { '/calculator': calcPage, '/calc.json': calcJson, '/gift': giftPage, '/gift/claim': giftClaim, '/report': () => ({ body: template('report.html'), type: HTML }), '/report.json': reportJson, '/calc-presets.json': () => ({ body: JSON.stringify({ presets: battleCalc.presets(game) }), type: JSON_T }), '/heroes': heroesPage, '/heroes.json': heroesJson, '/heroes-status.json': heroesStatus, '/npcs': () => ({ body: template('npcs.html'), type: HTML }), '/droptable': dropPage };
  for (const p of [...NAV.map(([href]) => href), '/report']) if (routes[p]) routes[p] = withNav(routes[p], p);
  return routes;
};
