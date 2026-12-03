'use strict';
// The web client's Battle Calculator (army.calcBattle): a battle worked out with the server's own battle engine
// from what's typed in, with nothing changed in the world. Each side has troops, research levels (0-10: Military
// Tradition, Iron Working, Medicine, Archery, Compass, Horseback Riding; the defender's Engineering), a hero's attack,
// intelligence, leadership and level, gear stars (the star set's life bonus), extra attack (amp) and life (end) in %,
// and the War Horn and Corselet; the defender also has fortifications and Walls. Fox, Dec 2 2026 ("Does the
// calculator in the rally point function properly using our war calculator?"), as a real battle (combat.mods,
// armies.attackMods, npc.mods) has them:
//   - the defenses' life is the defender's Engineering (10% a level; an NPC city's at its level, a Historic City's
//     at 10); an older client's fortEndurance (1.25: +25%) stands in without it;
//   - Walls give range up to level 10: a Historic City fights behind level 10 Walls (npc.techLevel), whatever its
//     level, and a lord's Walls go no higher;
//   - a hero leads (leadership x 10 + level) x leadership troops in full (combat.ledShare);
//   - the attacker's star set adds life against NPC and Historic Cities only, not a lord's city (vs: 'lord');
//   - the defenses lost come back by their typeId (14-18), as the client reads them.
// battlecalc.js fills the defender in from a scout report or the presets as the server fights.
const { REPORT_TYPE, battleXml } = require('../reports');
const TECH = { mt: 9, iw: 10, compass: 12, hbr: 13, archery: 14, medicine: 16, engineering: 18 };
const MAX_WALLS = 10;
const FORTS = ['trap', 'abatis', 'arrowTower', 'rollingLogs', 'rockfall'];
const MAX = 2147483647;

module.exports = (game, H) => {
  const num = (v, max = MAX) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
  const side = (s, defence, vsLord = false) => {
    s = s && typeof s === 'object' ? s : {};
    const troops = {};
    for (const t of Object.values(game.data.troops)){ const n = num(s.troops?.[t.field]); if (n) troops[t.field] = n; }
    const p = { techs: {} };
    for (const [k, id] of Object.entries(TECH)) p.techs[id] = num(s[k], 10);
    const hasEng = s.engineering != null && s.engineering !== '';
    const e = id => game.logic.techEffect(p, id);
    const count = Object.values(troops).reduce((a, n) => a + n, 0);
    const hero = { atk: num(s.heroAtt, 100000), int: num(s.heroInt, 100000), ldr: num(s.heroLdr, 100000), level: num(s.heroLevel, 1000) };
    // (the share of the army the hero leads in full, as combat.ledShare: (leadership x perPoint + level) x leadership troops)
    const r = game.rules.leadership, cap = r && r.enabled !== false && hero.ldr ? (hero.ldr * (r.perPoint ?? 10) + hero.level) * hero.ldr : Infinity;
    const led = count <= cap ? 1 : (cap + (count - cap) * ((defence ? r.defenceShare : r.attackShare) || 0)) / count;
    let starLife = 0; const stars = num(s.stars, 15);
    for (const [need, life] of game.rules.starSetLife?.tiers || []) if (stars >= need) starLife = Math.max(starLife, life);
    if (!defence && vsLord) starLife = 0;   // (armies.attackMods: against NPCs only)
    const walls = defence ? Math.min(MAX_WALLS, num(s.walls, 21)) : 0;
    const mods = {
      attack: e(TECH.mt) + hero.atk * game.rules.heroAttackPerPoint * led + (s.horn ? 20 : 0) + num(s.amp, 100000),
      defence: e(TECH.iw) + hero.int * game.rules.heroDefencePerIntelligence * led + (s.corselet ? 20 : 0),
      life: e(TECH.medicine) + starLife + num(s.end, 100000),
      range: e(TECH.archery) + game.combat.wallRange(walls), wall: game.combat.wallRange(walls),
      fortLife: !defence ? 0 : hasEng ? e(TECH.engineering) : Math.max(0, (Number(s.fortEndurance) || 1) - 1) * 100, speedFoot: e(TECH.compass), speedHorse: e(TECH.hbr),
    };
    const forts = {};
    if (defence) for (const k of FORTS){ const n = num(s.forts?.[k]); if (n) forts[k] = n; }
    return { troops, forts, mods, hero, count };
  };

  // A battle worked out, for the game's calculator (army.calcBattle) and the public Battle Calculator page
  // (/calculator, POST /calc.json: pages.js): { err } or { out, r } (out: what the calculators show, r: combat's own).
  const work = d => {
    d = d && typeof d === 'object' ? d : {};
    const def = side(d.defender, true), a = side(d.attacker, false, d.defender?.vs === 'lord');
    if (!a.count) return { err: 'Add some attacker troops.' };
    const r = game.combat.fight({ troops: a.troops, mods: a.mods }, { troops: def.troops, forts: def.forts, mods: def.mods });
    const lost = rows => Object.fromEntries(rows.filter(x => x.lose > 0).map(x => [x.field, x.lose]));
    const fortId = Object.fromEntries(Object.values(game.data.forts || {}).map(f => [f.field, f.id]));
    const fortsLost = rows => Object.fromEntries(rows.filter(x => x.lose > 0).map(x => [fortId[x.field] ?? x.field, x.lose]));
    return { r, out: {
      result: r.attackerWon ? 1 : 0, round: r.round,
      attackLostTroop: lost(r.att), defendLostTroop: lost(r.def.filter(x => !x.fort && x.field !== 'arrowTower')), fortLostTroop: fortsLost(r.def.filter(x => x.fort || x.field === 'arrowTower')),
      appliedHeroAtt: def.hero.atk, appliedHeroInt: def.hero.int, appliedHeroLdr: def.hero.ldr,
    } };
  };
  game.calcBattle = d => { const w = work(d); return w.err ? w : w.out; };
  // The Rally Spot's calculator also leaves a battle report in the Reports window's Other tab, titled "Simulated
  // Battle" (Fox, Dec 3 2026: "also have it generate a battle report titled "simulated battle" that goes into the
  // other tab of reports"): the battle as a real report shows it, without places, heroes, loot or wounded. A lord
  // keeps his last 20 of them, so they don't push his real reports out (reports keeps 300 in all).
  const SIM_KEEP = 20;
  const simReport = (p, r) => {
    const units = list => list.map(u => ({ typeId: u.typeId, count: u.count, lose: u.lose }));
    game.reports.add(p, { type: REPORT_TYPE.OTHER, title: 'Simulated Battle', content: battleXml({ isAttack: true, won: r.attackerWon, round: r.round,
      attacker: { king: p.name, units: units(r.att) }, defender: { king: 'Simulated defender', units: units(r.def) } }) }).sim = true;
    const list = game.reports.list(p);
    for (let i = 0, n = 0; i < list.length; i++) if (list[i].sim && ++n > SIM_KEEP) list.splice(i--, 1);
  };
  H['army.calcBattle'] = (conn, d, cmd) => {
    const w = work(d);
    if (w.err) return game.fail(conn, cmd, -1, w.err);
    game.reply(conn, cmd, w.out);
    if (conn.player) simReport(conn.player, w.r);
  };
};
