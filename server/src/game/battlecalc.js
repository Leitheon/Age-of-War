'use strict';
// The web client's Battle Calculator (Rally Spot), filled in as this server fights (Fox, Dec 2 2026: "scout reports
// don't load into the calculator in the rally point. Does the calculator in the rally point function properly using
// our war calculator?"). army.calcBattle (handlers/webcalc.js) works a battle out from the calculator's two sides;
// these give it the defender:
//   - fromScout(report): a scout report's troops and defenses (/report.json's calc, for the calculator's Load Scout
//     Report). An NPC city or Historic City gets the rest as npc.mods fights it; a lord's city gets its Walls and the
//     research the report shows, and the note says what to fill in.
//   - presets(): every NPC city (1-10) and every Historic City garrison (12-18, each mix of the troops the daily
//     reset picks from), from the server's own garrisons (/calc-presets.json, the calculator's preset list).
// A side, in the calculator's own terms: { troops: {field: n}, forts: {field: n}, tech: {mt, iw, compass, hbr,
// archery, medicine, engineering}, walls, heroAtt, heroInt, heroLdr, vs: 'npc' | 'lord' }.
const world = require('./world');

const TECH = { mt: 9, iw: 10, compass: 12, hbr: 13, archery: 14, medicine: 16, engineering: 18 };
const WALLS = 32;
// A barbarian city's or Historic City's hero leads every troop there (npc.ledShare); the calculator's leadership
// cap ((leadership x 10 + level) x leadership) is past a billion at this.
const LEADS_ALL = 9999;
// The preset names' words for the troops a Historic City's garrison picks between.
const WORD = { swordsmen: 'swords', pikemen: 'pike', lightCavalry: 'cavalry', heavyCavalry: 'cataphract', ballista: 'ballista', catapult: 'catapult', batteringRam: 'ram' };

// An NPC city's or Historic City's side as npc.mods fights it: every military research at its level (10 for a
// Historic City), Walls at the same level, no Medicine below rules.npcMedicineFrom, and its hero: a Historic City's
// King or Queen (rules.historicGarrison.hero), a historic hero waiting in a barbarian city (hero, from the roster),
// or the barbarians' own (rules.npcHero).
function npcSide(game, tile, troops, forts, hero = null){
  const L = game.npc.techLevel(tile), tech = {};
  for (const k of Object.keys(TECH)) tech[k] = L;
  if (!tile.historic && L < (game.rules.npcMedicineFrom ?? 1)) tech.medicine = 0;
  let att, int;
  if (tile.historic){ const hg = game.rules.historicGarrison.hero, s = hg[tile.historic.level] || hg[12]; att = s.attack; int = s.intelligence; }
  else if (hero){ att = hero.attack; int = hero.intelligence; }
  else att = int = game.rules.npcHero?.[L] || 0;
  // (a Historic City's King or Queen wears a star set: its troops' life bonus, as npc.mods gives it)
  const stars = tile.historic ? game.rules.historicGarrison.hero.stars || 0 : 0;
  return { troops, forts, tech, walls: L, heroAtt: att, heroInt: int, heroLdr: LEADS_ALL, ...(stars ? { stars } : {}), vs: 'npc' };
}

// Every NPC city and Historic City garrison, by name.
function presets(game){
  const out = [], hg = game.rules.historicGarrison;
  for (let L = 1; L <= 10; L++){
    const tile = { id: 0, type: world.T.NPC, level: L }, f = game.npc.full(tile);
    out.push({ name: `NPC ${L}`, def: npcSide(game, tile, f.troops, f.forts) });
  }
  for (const lv of Object.keys(hg.levels || {}).map(Number).sort((a, b) => a - b)){
    const rows = hg.levels[lv];
    let mixes = [{ troops: {}, words: [] }];
    for (const [choices, n] of rows){
      const next = [];
      for (const m of mixes) for (const c of choices){
        const [k, count] = Array.isArray(c) ? c : [c, n], troops = { ...m.troops, [k]: (m.troops[k] || 0) + count };
        next.push({ troops, words: choices.length > 1 ? [...m.words, WORD[k] || k] : m.words });
      }
      mixes = next;
    }
    const tile = { id: 0, type: world.T.NPC, level: 10, historic: { level: lv } };
    for (const m of mixes) out.push({ name: `HC${lv}${m.words.length ? ' ' + m.words.join(', ') : ''}`, def: npcSide(game, tile, m.troops, { ...hg.forts }) });
  }
  return out;
}

// The defender a scout report shows, or null when it shows nothing. Counts seen only as words ("Horde") are left at
// 0 and named in the note.
function fromScout(game, r){
  const x = String(r?.content || '');
  if (!/<scoutReport[\s>]/.test(x) || !/<scoutInfo[\s>]/.test(x) || /<scoutInfo\s*\/>/.test(x)) return null;
  const attr = (s, k) => (new RegExp(`\\b${k}="([^"]*)"`).exec(s) || [])[1];
  const words = [], troops = {}, forts = {};
  const take = (into, defs, tag) => {
    for (const [, s] of x.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, 'g'))){
      const def = defs[attr(s, 'typeId')], n = attr(s, 'count');
      if (!def) continue;
      if (/^\d+$/.test(n || '')) into[def.field] = Number(n); else words.push(`${def.name || def.field} (${n})`);
    }
  };
  take(troops, game.data.troops || {}, 'troopStrType');
  take(forts, game.data.forts || {}, 'fortificationsType');
  const seen = { troops: /<troops[\s>]/.test(x), forts: /<fortifications[\s>]/.test(x), techs: /<techs[\s>]/.test(x), buildings: /<buildings[\s>]/.test(x) };
  if (!seen.troops && !seen.forts) return null;
  // Where it was: the report's field (since 1.7.1), else the (x,y) its place name ends with.
  let fid = r.field;
  if (fid == null){ const m = /\((\d+),(\d+)\)\s*$/.exec(String(r.targetPos || '')); if (m) fid = world.idOf(Number(m[1]), Number(m[2])); }
  const tile = fid != null ? world.tileAt(game.store, fid) : null;
  const note = [];
  let side;
  if (tile && tile.type === world.T.NPC){
    // (the historic hero the scouts saw there, at his own numbers; the barbarians' hero otherwise)
    const seenHero = attr(/<scoutInfo\b([^>]*)>/.exec(x)?.[1] || '', 'heroName'), hh = game.hh, h = seenHero && !tile.historic ? [...(hh?.roster?.values() || [])].find(z => z.name === seenHero) : null;
    const a = h ? hh.alloc(h.id) : null;
    side = npcSide(game, tile, troops, forts, h ? { attack: h.atk + (a?.atk || 0), intelligence: h.int + (a?.int || 0) } : null);
  } else {
    const tech = Object.fromEntries(Object.keys(TECH).map(k => [k, 0]));
    for (const [, s] of x.matchAll(/<techType\b([^>]*)>/g)){
      const k = Object.keys(TECH).find(z => TECH[z] === Number(attr(s, 'type')));
      if (k) tech[k] = Math.max(0, Math.min(10, Number(attr(s, 'level')) || 0));
    }
    const wl = /<buildingType\b([^>]*\btype="32"[^>]*)>/.exec(x), walls = wl ? Math.max(0, ...String(attr(wl[1], 'levels') || '0').split(',').map(Number).filter(Number.isFinite)) : 0;
    side = { troops, forts, tech, walls, heroAtt: 0, heroInt: 0, heroLdr: 0, vs: 'lord' };
    if (!seen.techs) note.push('its research');
    if (!seen.buildings) note.push('its Walls');
    note.push('its defending hero');
  }
  if (!seen.troops) note.unshift('its troops');
  if (!seen.forts) note.unshift('its defenses');
  const msg = [];
  if (words.length) msg.push(`Seen only roughly: ${words.join(', ')}. Enter those yourself.`);
  if (note.length) msg.push(`The report doesn't show ${note.length > 1 ? note.slice(0, -1).join(', ') + ' or ' + note[note.length - 1] : note[0]}: fill ${note.length > 1 ? 'them' : 'it'} in yourself.`);
  return { ...side, note: msg.join(' ') };
}

module.exports = { presets, fromScout, npcSide, TECH, WALLS, LEADS_ALL };
