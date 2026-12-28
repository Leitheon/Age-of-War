'use strict';
// The sign-in screen's reference pages (DoA's /heroes and /droptable, and our /calculator), from the templates in pages/, with
// their numbers from this server's own rules and data:
//   /heroes              Historic Heroes (its list from /heroes.json and /heroes-status.json)
//   /heroes.json         every historic hero: id, name, female, leadership, attack, politics, intelligence, bio
//   /heroes-status.json  { id: { k, t } }: owned (hired or held), barb (in a barbarian city: its level, not where),
//                        hc (rules a Historic City), or no rumors
//   /droptable           rules.battleDrops, as tables, and every amulet's prizes (also at /droptables)
//   /gear                gear research (what each level needs) and stars (each star's chance, by gem kind and count)
//   /calculator          the Battle Calculator (Fox, Dec 3 2026), working battles out with POST /calc.json
//   /report              the battle report viewer: ?id= from a report's link, else a box to paste one into
//   /report.json         ?id=: that report (its XML as the game keeps it, the names of the items it turned up)
//   /gift                ?id=: a gift link (giftlinks.js), with Discord's preview tags; /gift/claim collects it
const fs = require('fs');
const path = require('path');
const world = require('./game/world');
const battleCalc = require('./game/battlecalc');
const { STAR_POINTS, STAR_FAIL_TO, MOUNT_SLOT, SLOT_TECH } = require('./game/equipment');

const DIR = path.join(__dirname, '..', 'pages');
const HTML = 'text/html; charset=utf-8', JSON_T = 'application/json; charset=utf-8';
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const template = name => fs.readFileSync(path.join(DIR, name), 'utf8');
// Each page's top bar links the others (Fox, Dec 3 2026: "at the top of each of the webpages, there should be links to
// each of the other webpages"), the page itself marked; one list here, put in after the page's brand.
// (DoA's /npcs page is gone: Fox, Dec 3 2026, "we can remove the NPCs webpage, it serves no function".)
// (the Gear page: Fox, Dec 7 2026, "make the gear upgrade table viewable on a new /gear webpage")
const NAV = [['/heroes', 'Heroes'], ['/droptable', 'Drop Table'], ['/gear', 'Gear'], ['/calculator', 'Battle Calculator']];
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
    const list = [...game.hh.roster.values()].map(h => { const b = game.hh.baseOf(h); return { id: h.id, name: h.name, female: !!h.female, leadership: b.ldr || 0, attack: b.atk || 0, politics: b.pol || 0, intelligence: b.int || 0, bio: h.bio || '' }; });   // (female: the roster's Sex column, for the page's Male / Female toggle)
    return { body: JSON.stringify(list), type: JSON_T };
  };

  // Where each hero is, without the place: Enquire Details at the Inn is what tells that.
  const heroesStatus = () => {
    const out = {};
    for (const h of game.hh.roster.values()){
      const s = game.hh.state(h.id);
      if (!s) continue;
      if (s.status === 'hired' || s.status === 'seized'){
        const c = game.hh.heldIn(h.id), p = c && game.db.players[c.playerId], st = game.hh.state(h.id).status;   // (1.19.5: where he is, not just where the record says)
        out[h.id] = { k: 'owned', t: p ? `${st === 'hired' ? 'Serving' : 'Held by'} ${p.name}` : 'Owned' };
      } else if (s.status === 'free' && s.fieldId != null){
        // (the barbarian city's level, never where it is: Fox, Dec 3 2026)
        const lv = world.tileAt(game.store, s.fieldId)?.level;
        out[h.id] = { k: 'barb', t: lv ? `In a level ${lv} barbarian city` : 'In a barbarian city' };
      }
      // (a Historic City's ruler, rules.historic.rulers: while a lord holds the city, it waits to rule it again)
      else if (s.status === 'ruler'){ const hc = world.historicAt(s.fieldId); out[h.id] = { k: 'hc', t: `Rules ${hc?.name}` }; }
      else if (s.status === 'bound'){ const c = game.hh.heldIn(h.id), p = c && game.db.players[c.playerId]; out[h.id] = { k: 'owned', t: `Rules ${c?.name || 'his city'}${p ? ` for ${p.name}` : ''}` }; }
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
      ['historic', 'Historic Cities', [12, 14, 16, 18], 'Lv '], ['pvp', 'Battles between lords', [0], '']];
    // (1.34.0, Fox's words, Dec 28 2026: how battles between lords turn up treasure, without rules.battleDrops.pvpPer:
    // "I don't want the specific values listed. Players would need to figure that part out by experimentation")
    const PVP_TEXT = 'Any battle against another lord, at a city or at a valley a lord holds, can turn up these items for both sides, regardless of victor. Each side\'s chances come from the troops and wall defenses it destroys, valued at what they cost to train: the more you destroy, the more chances you get. One battle can turn up several of the same item.';
    const tables = cfg.enabled === false ? '<p class="sec-sub">Battles turn up no treasure on this server.</p>' : kinds.map(([k, title, levels, pre]) => {
      const rows = Object.entries(items).filter(([, t]) => t[k] != null).map(([id, t]) => [id, levels.map(L => chance(t[k], L))]).filter(([, cs]) => cs.some(c => c > 0));
      if (!rows.length) return '';
      const head = levels.map(L => `<th>${k === 'pvp' ? 'Chance' : pre + L}</th>`).join('');
      const body = rows.map(([id, cs]) => `<tr><td>${esc(game.items.name(id))}</td>${cs.map(c => `<td>${c ? c + '%' : '—'}</td>`).join('')}</tr>`).join('');
      return `<div class="sec-head"><h2>${title}</h2><span class="bar"></span></div>${k === 'pvp' ? `<p class="sec-sub">${esc(PVP_TEXT)}</p>` : ''}<div class="tblwrap"><table><thead><tr><th>Item</th>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
    }).join('');
    return { body: fill(template('droptable.html'), { MIN_KILL: `${Math.round((cfg.minKillShare ?? 0) * 100)}%`, TABLES: tables, NOTES: dropNotes(cfg), AMULETS: amuletTables() }), type: HTML };
  };
  // (who finds less or more: Coordinated Attacks, the treasure achievements; and which valleys drop which amulet)
  const dropNotes = cfg => {
    const share = R().automation?.dropShare, kinds = { lake: 'lakes', grassland: 'grasslands', swamp: 'swamps', forest: 'forests', desert: 'deserts', hill: 'hills', flat: 'flats' };
    const where = Object.entries(cfg.items || {}).filter(([, t]) => Array.isArray(t.valleyTypes)).map(([id, t]) => `<b>${esc(game.items.name(id))}</b> at ${t.valleyTypes.map(k => kinds[k] || k).join(' and ')}`);
    const groups = [...new Set(Object.values(cfg.items || {}).map(t => t.oneOf).filter(Boolean))];
    // (the treasure achievements: each adds rules' 2% of every chance, effort.js; a 50% chance becomes 51% at +2%)
    const E = game.effort, drops = E?.enabled?.() ? E.list.filter(a => a.buff?.[0] === 'IncGetItemRateAfterWarEffortBuff').sort((a, b) => a.buff[1] - b.buff[1]) : [];
    const step = drops.length ? E.bonus({ effort: { done: { [drops[0].id]: true } } }, 'drops') : 0;
    const bonus = drops.length && step ? ` The treasure achievements raise them all: ${drops.map(a => esc(a.text)).join(', ')} each add ${step}% of every chance, ${step * drops.length}% in all (a 50% chance becomes ${Math.round(50 * (1 + step * drops.length / 100) * 10) / 10}%).` : '';
    return `<p class="sec-sub">${share != null && share < 1 ? `Auto Farm Items finds ${Math.round(share * 100)}% of these chances.` : ''}${bonus}${where.length ? ` Valley amulets: ${where.join(', ')}${groups.length ? '; a battle keeps one of them at most' : ''}.` : ''}</p>`;
  };
  // The Gear page (Fox, Dec 7 2026: "make the gear upgrade table viewable on a new /gear webpage"): each star's chance by
  // gem kind and count (equipment.starRate, rules.gear.starRates) and where a failure leaves the gear; what each gear
  // level needs in the Workshop (the client's equipment table), the stars it holds and the hero level that wears it;
  // what stars add; and the star set's bonus (rules.starSetLife).
  const gearPage = () => {
    const E = game.equipment, techs = game.data.equipTechs || {}, gear = R().gear || {};
    const n = v => Number(v).toLocaleString('en-US'), pc = v => `${Math.round(v * 10) / 10}%`, ord = k => `${k}${k % 10 === 1 && k !== 11 ? 'st' : k % 10 === 2 && k !== 12 ? 'nd' : k % 10 === 3 && k !== 13 ? 'rd' : 'th'}`;
    const per = gear.heroLevelsPerLevel || 0, MAX = STAR_POINTS.length;
    const nm = id => esc(String(game.items.name(id)).trim());
    // Stars: the 1st to the 15th, with 1 to 4 Delicate or Flawless gems.
    const starRows = Array.from({ length: MAX }, (_, s) => {
      const cells = ['enhanced.star.1', 'enhanced.star.2'].flatMap((g, gi) => [1, 2, 3, 4].map(k => `<td${k === 1 ? ` class="g${gi + 1}"` : ''}>${pc(E.starRate(s, g, k))}</td>`)).join('');
      const fail = STAR_FAIL_TO[s] ?? 0;
      return `<tr><td>${ord(s + 1)}</td><td>${Math.max(1, s + 1 - 6)}</td>${cells}<td>${fail === s ? 'Stays at ' + s : fail ? `Back to ${fail} star${fail > 1 ? 's' : ''}` : s ? 'Back to 0 stars' : 'Stays at 0'}</td></tr>`;
    }).join('');
    const STARS = `<div class="tblwrap"><table class="stars"><thead><tr><th rowspan="2">Star</th><th rowspan="2">Gear level</th><th colspan="4" class="grp g1">${nm('enhanced.star.1')}s</th><th colspan="4" class="grp g2">${nm('enhanced.star.2')}s</th><th rowspan="2" class="fail">If it fails</th></tr>`
      + `<tr>${[1, 2, 3, 4, 1, 2, 3, 4].map((k, i) => `<th${k === 1 ? ` class="g${i < 4 ? 1 : 2}"` : ''}>${k}</th>`).join('')}</tr></thead><tbody>${starRows}</tbody></table></div>`;
    // Gear levels, the technologies that need the same things together.
    const groups = new Map();
    for (const [type, t] of Object.entries(techs).sort((a, b) => a[0] - b[0])){
      const key = JSON.stringify((t.levels || []).map(l => [l.builds, l.items]));
      if (!groups.has(key)) groups.set(key, { names: [], types: [], levels: t.levels || [] });
      groups.get(key).names.push(String(t.name).trim()); groups.get(key).types.push(Number(type));
    }
    const time = L => gear.instantResearch ? 'Instant' : (() => { const m = Math.round((gear.researchMinutes?.[L - 1] ?? 60 * L) / (game.logic.speed || 1)); return m >= 60 ? `${Math.round(m / 6) / 10} h` : `${m} min`; })();
    const listOf = xs => xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`;
    const MOUNT_TECH = SLOT_TECH[MOUNT_SLOT];
    const LEVELS = [...groups.values()].map(g => {
      const mount = g.types.includes(MOUNT_TECH);
      const rows = g.levels.map((l, i) => `<tr><td>${i + 1}</td><td>${(l.builds || []).map(b => `${esc(game.logic.typeName(b.typeId))} ${b.level}`).join(', ') || '—'}</td><td>${(l.items || []).map(x => `${n(x.count)} ${nm(x.id)}`).join(', ') || '—'}</td><td>${time(i + 1)}</td>${per ? `<td>${n((i + 1) * per)}</td>` : ''}<td>${mount ? '—' : Math.min(MAX, i + 1 + 6)}</td></tr>`).join('');
      return `<div class="amu"><h3>${esc(listOf(g.names))}</h3><div class="tblwrap"><table class="lv"><thead><tr><th>Level</th><th>Buildings</th><th>Materials</th><th>Research</th>${per ? '<th>Hero level</th>' : ''}<th>Most stars</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
    }).join('');
    const POINTS = `<div class="tblwrap"><table class="pts"><thead><tr><th>Stars</th>${STAR_POINTS.map((_, i) => `<th>${i + 1}</th>`).join('')}</tr></thead><tbody><tr><td>Points</td>${STAR_POINTS.map(v => `<td>${v}</td>`).join('')}</tr></tbody></table></div>`;
    const sl = R().starSetLife || {}, tiers = (sl.tiers || []).filter(([s, v]) => s > 0 && v > 0);
    const SET = tiers.length ? `<div class="sec-head"><h2>Star set</h2><span class="bar"></span></div><p class="sec-sub">When every one of your gear technologies but the mount has at least this many stars, your troops get more life against barbarian cities${sl.valleys ? ' and valleys' : ''}${sl.defence ? ', and your cities\' defenders too' : ''}.</p>`
      + `<div class="tblwrap"><table><thead><tr><th>Stars on every piece</th><th>Troop life</th></tr></thead><tbody>${tiers.map(([s, v]) => `<tr><td>${s}</td><td>+${v}%</td></tr>`).join('')}</tbody></table></div>` : '';
    const intro = `Research gear in the Workshop, then add stars with gems. Each piece adds its level in points to the attribute you choose for it (politics, attack or intelligence)${techs[MOUNT_TECH] ? `; ${esc(String(techs[MOUNT_TECH].name).trim())} adds ${n(10)}% marching speed a level and holds no stars` : ''}.${per ? ` A hero wears gear up to one level for every ${per} hero levels (level ${per} for level 1 gear, ${per * 10} for level 10).` : ''} A gear level holds up to its level + 6 stars, at most ${MAX}.`;
    const keep = gear.keepStars ? ' Researching the next gear level keeps its stars.' : ' Researching the next gear level takes off one star.';
    return { body: fill(template('gear.html'), { INTRO: intro, STARS, KEEP: keep, POINTS, LEVELS, SET }), type: HTML };
  };
  // Every amulet's prizes (rules.amulets; Fox, Dec 7 2026: "Add all the drop table information for every amulet type and
  // table to the droptable webpage"): a resource amulet's prize table with its chances and average, the Pisces Amulet's
  // weights, the Aries Amulet's tables and their prizes, and the shared Wheel of Fortune for any other amulet.
  const amuletTables = () => {
    const items = game.data.items || {}, A = R().amulets || {}, RESN = { food: 'food', wood: 'lumber', stone: 'stone', iron: 'iron', gold: 'gold' };
    const n = v => Number(v).toLocaleString('en-US'), pc = v => `${v >= 10 ? Math.round(v * 10) / 10 : v >= 1 ? Math.round(v * 10) / 10 : Math.round(v * 100) / 100}%`;
    const list = rs => rs.length < 2 ? rs.join('') : `${rs.slice(0, -1).join(', ')} or ${rs.at(-1)}`;
    const name = id => /^player\.box\.gambling\.(food|wood|stone|iron|gold)$/.test(id) ? RESN[id.split('.').pop()][0].toUpperCase() + RESN[id.split('.').pop()].slice(1) : game.items.name(id);
    const table = (heads, rows, cls = '') => `<div class="tblwrap"><table${cls ? ` class="${cls}"` : ''}><thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    const found = id => { const t = (R().battleDrops?.items || {})[id]; if (!t) return ''; const out = [];
      const first = row => Array.isArray(row) ? row.findIndex(x => x > 0) + 1 : 0;
      const kinds = { lake: 'lakes', grassland: 'grasslands', swamp: 'swamps', forest: 'forests', desert: 'deserts', hill: 'hills', flat: 'flats' };
      if (t.valley) out.push(`${Array.isArray(t.valleyTypes) ? t.valleyTypes.map(k => kinds[k] || k).join(' and ') : 'valleys'}${first(t.valley) > 1 ? ` of level ${first(t.valley)} and up` : ''}`); if (t.npc) out.push(`barbarian cities${first(t.npc) > 1 ? ` of level ${first(t.npc)} and up` : ''}`);
      if (t.historic) out.push('Historic Cities');
      const lords = t.pvp ? 'battles between lords' : '';   // (1.34.0: won or lost)
      if (!out.length && !lords) return '';
      return `Found in ${out.length ? `battles won at ${out.join(' and ')}${lords ? ` and in ${lords}` : ''}` : lords} (the tables above).`; };
    const blocks = Object.entries(A).filter(([id]) => items[id]).map(([id, a]) => {
      let body = '';
      if (a.res && Array.isArray(a.prizes)){
        const ps = a.prizes.filter(x => Number(x.count) > 0 && Number(x.pct) > 0), tot = ps.reduce((s2, x) => s2 + Number(x.pct), 0);
        const avg = ps.reduce((s2, x) => s2 + Number(x.count) * Number(x.pct), 0) / (tot || 1);
        body = table(['Prize', 'Chance'], ps.slice().sort((x, y) => (y.jackpot ? 1 : 0) - (x.jackpot ? 1 : 0) || y.count - x.count)
          .map(x => [`${x.jackpot ? '<b>Jackpot:</b> ' : ''}${n(x.count)} ${esc(list((x.res ? [].concat(x.res) : a.res).map(r => RESN[r])))}`, pc(Number(x.pct) / tot * 100)]))
          + `<p class="sec-sub">On average ${n(Math.round(avg))} resources. ${a.res.length > 1 ? 'A prize of several resources is one of them, each as likely. ' : ''}Only the jackpot offers a gift link.</p>`;
      } else if (a.res && Array.isArray(a.amounts) && a.amounts.length){
        // (each amount as likely; with a jackpot, it takes jackpot.share of the top amount's chance: itemUse.amuletSpin)
        const share = a.jackpot ? Math.min(1, Math.max(0, Number(a.jackpot.share ?? 0.5))) : 0, top = Math.max(...a.amounts), each = 100 / a.amounts.length;
        const what = esc(list(a.res.map(r => RESN[r]))), rows = a.amounts.slice().sort((x, y) => y - x).map(v => [v, v === top ? each * (1 - share) : each, false]);
        if (share > 0) rows.unshift([top + Math.max(1, Math.round(Number(a.jackpot.more) || 1)), each * share, true]);
        const avg = rows.reduce((s2, [v, c]) => s2 + v * c, 0) / 100;
        body = table(['Prize', 'Chance'], rows.filter(([, c]) => c > 0).map(([v, c, jp]) => [`${jp ? '<b>Jackpot:</b> ' : ''}${n(v)} ${what}`, pc(c)]))
          + `<p class="sec-sub">On average ${n(Math.round(avg))} resources. ${a.res.length > 1 ? 'A prize is one of these resources, each as likely. ' : ''}${share > 0 ? 'Only the jackpot offers a gift link.' : ''}</p>`;
      } else if (Array.isArray(a.items)){
        const W = Array.isArray(a.weights) ? a.weights : null, rows = a.items.map((x, i) => [x, W ? Math.max(0, Number(W[i]) || 0) : 1]).filter(([x, w]) => items[x] && w > 0), tot = rows.reduce((s2, [, w]) => s2 + w, 0);
        body = table(['Prize', 'Chance'], rows.map(([x, w]) => [esc(game.items.name(x)), pc(w / tot * 100)]));
      } else if (Array.isArray(a.tables)){
        const odds = game.itemUse.tableOdds(a);
        body = `<p class="sec-sub">One of ${odds.length} tables, then one of its prizes.</p>` + table(['Table', 'Chance'], odds.map(t => [esc(t.name), pc(t.pct)]))
          + odds.map(t => `<h3 class="amu-sub">${esc(t.name)} <span class="muted">(${pc(t.pct)})</span></h3>` + table(['Prize', 'In this table', 'Overall'],
            t.prizes.slice().sort((x, y) => y.pct - x.pct).map(x => [`${x.count > 1 ? n(x.count) + ' ' : ''}${esc(name(x.id))}`, pc(x.pct), pc(x.pct * t.pct / 100)]))).join('');
      }
      return `<div class="amu"><h3>${esc(game.items.name(id))}</h3>${found(id) ? `<p class="sec-sub">${found(id)}</p>` : ''}${body}</div>`;
    });
    // the shared Wheel of Fortune: any other amulet
    const others = Object.keys(items).filter(id => /^player\.box\.gambling\.\d+$/.test(id) && !A[id]).map(id => game.items.name(id));
    if (others.length && game.itemUse.wheelPool){
      const TIERS = [[1, 'Grand prize', 2], [2, 'Second', 8], [3, 'Third', 30], [4, 'Fourth', 60]];
      const rows = TIERS.map(([t, label, odds]) => { const pool = game.itemUse.wheelPool(t), seen = new Map();
        for (const [x, lo, hi] of pool){ const k = `${x}|${lo}|${hi}`; if (!seen.has(k)) seen.set(k, `${lo === hi ? (lo > 1 ? n(lo) + ' ' : '') : `${n(lo)}-${n(hi)} `}${esc(name(x))}`); }
        return [`${label} <span class="muted">(${odds}%)</span>`, [...seen.values()].join(', ')]; });
      blocks.push(`<div class="amu"><h3>Wheel of Fortune</h3><p class="sec-sub">${esc(others.join(', '))} spin the shared wheel: a tier by its chance, then one of the prizes on the board from that tier, each as likely.</p>${table(['Tier', 'Prizes'], rows, 'wl')}</div>`);
    }
    return blocks.length ? `<div class="sec-head"><h2>Amulets</h2><span class="bar"></span></div><p class="sec-sub">What each amulet gives when opened.</p>${blocks.join('')}` : '';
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
  const routes = { '/calculator': calcPage, '/calc.json': calcJson, '/gift': giftPage, '/gift/claim': giftClaim, '/report': () => ({ body: template('report.html'), type: HTML }), '/report.json': reportJson, '/calc-presets.json': () => ({ body: JSON.stringify({ presets: battleCalc.presets(game) }), type: JSON_T }), '/heroes': heroesPage, '/heroes.json': heroesJson, '/heroes-status.json': heroesStatus, '/droptable': dropPage, '/gear': gearPage };
  for (const p of [...NAV.map(([href]) => href), '/report']) if (routes[p]) routes[p] = withNav(routes[p], p);
  // (/droptables, as Fox wrote it: the same page, its Drop Table link marked)
  routes['/droptables'] = routes['/droptable'];
  return routes;
};
