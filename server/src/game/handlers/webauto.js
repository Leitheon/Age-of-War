'use strict';
// The web client's automations, each per city and running on the server while the lord is away (the third, Building
// Goals, is webbuild.js):
//
// Troop Goals (troopgoal.*): up to 20 batches of target counts, each with a priority. The lowest-numbered batch not
//   yet met is the running one (with any others of the same priority); each troop type short of the target (in the
//   city, marching and queued together) gets an even share of what the city can pay for, spread evenly over all its
//   Barracks in stacks no longer than the city's max stack time (Fox, Dec 5 2026: "add an option to set the maximum
//   timer size for a stack, so that if I want my warriors to be built in batches that are 5 minutes and under, it
//   will do that. It should always evenly distribute my training stacks to all barracks"). Only the population the
//   resource fields don't need is used, unless Use Working Population is on ("fix the use working population
//   button": it was saved but training always used the whole population).
//
// Coordinated Attacks (automation.*): an attack preset (troops of each type) for each valley level and NPC city
//   level, shared by all of the lord's cities (p.autoPresets; Fox, Nov 29 2026: "Attack presets for the automated
//   attack function should be shared between cities"), and each city's own levels ticked to farm, on/off, heroes
//   left out and options. While it's on, every free army slot of the city's Rally Spot sends the preset with
//   a free hero (not one left out) at the nearest unheld valley (of the types allowed) or NPC city of a ticked level.
//   A valley or NPC city takes up to the city's Waves per Target (1 to its Rally Spot's armies, at most 10) of its
//   armies at once, marching or coming home (Fox, Nov 30 2026: "add a selector that allows the player to choose waves
//   per target valley (1-10) based on their rally spot level for that city"; Dec 5 2026: "The automated attack
//   function should use the waves per valley selector for attacking npc cities as well ... It should act as if I
//   used the no capture button and send 9 waves at it and not capture it and reset its troops on every hit"); each
//   wave fights it full again (armies.js: refresh). An NPC city's loyalty doesn't fall to Coordinated Attacks, so it
//   is never taken and its hero never captured (Fox, Dec 5 2026: "You shouldn't be able to conquer a city using the
//   automated attacking. Nor should you be able to capture a hero. Nor should the loyalty of NPC cities fall").
//   Each city has its own valley types to farm (Fox, Nov 30 2026: "Each city should be able to select which valley
//   types it hits"; they were the lord's, p.autoValleyTypesOff, which a city that hasn't chosen yet still follows).
//   Its reports go to the Automation tab (or nowhere, with No Report: the lord's, for all his cities and armies
//   already out, Fox, Dec 5 2026: "the no report checkmark on the automated attacks should make it so there are no
//   reports generated for the automated attacks"), a valley it takes can be given up at once,
//   and it finds less treasure (rules.automation.dropShare).
//
// Troop arrays are 12 long in the client's order (troopOrder below), not by type id.
const world = require('../world');
const { HERO_STATUS } = require('../heroes');

const ORDER = [2, 3, 4, 5, 6, 7, 9, 10, 8, 11, 12, 13];          // Worker, Warrior, Scout, Pikeman, Swordsman, Archer, Cavalry, Cataphract, Transporter, Ballista, Ram, Catapult
const VALLEY_TYPES = [1, 2, 3, 4, 5, 6, 10];
const BATCHES = 20, MAX_TROOPS = 99999999, MAX_PRESET = 9999999, MAX_STACK_MINUTES = 24 * 60;
const OCCUPY = 5;

module.exports = (game, H) => {
  const data = game.data, field = t => data.troops[t].field;
  const int = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
  const row12 = (v, max) => ORDER.map((_, i) => int(Array.isArray(v) ? v[i] : 0, max));
  const cfg = () => game.rules.automation || {};

  // ---------- troop goals ----------
  const goal = c => c.troopGoal || (c.troopGoal = { batches: [], useWorkingPop: false, enabled: false, maxStackMinutes: 0 });
  const stackMinutes = v => int(v, MAX_STACK_MINUTES);
  const counts = c => {
    const q = game.troops.queues(c), out = { inCity: [], queued: [], marching: [], training: [] };
    const away = game.armies.fromCastle(c);
    ORDER.forEach((t, i) => {
      const f = field(t);
      out.inCity[i] = Math.max(0, Math.floor(c.troops[f] || 0));
      out.queued[i] = Object.values(q).reduce((s, list) => s + list.filter(x => x.type === t).reduce((a, x) => a + (x.num || 0), 0), 0);
      out.marching[i] = away.reduce((s, a) => s + (a.troops?.[f] || 0), 0);
      out.training[i] = Object.values(q).some(list => list[0]?.type === t);
    });
    return out;
  };
  // The running priority: the lowest priority number with a batch not yet met (in the city, marching and queued
  // together). Batches of the same priority run together; for each troop type the highest of their targets counts.
  const running = (c, n = counts(c)) => {
    const have = i => n.inCity[i] + n.marching[i] + n.queued[i];
    const live = goal(c).batches.filter(b => b.targets.some(x => x > 0)).sort((a, b) => a.priority - b.priority);
    const first = live.find(b => b.targets.some((x, i) => have(i) < x));
    if (!first) return null;
    const same = live.filter(b => b.priority === first.priority);
    return { priority: first.priority, targets: ORDER.map((_, i) => Math.max(...same.map(b => b.targets[i] || 0))) };
  };
  // How many of a troop type the city can pay for now, with pop people to spare.
  const affordable = (c, p, typeId, pop) => {
    const one = game.troops.condition(c, p, typeId, 1);
    let n = Infinity;
    for (const k of ['food', 'wood', 'stone', 'iron', 'gold']) if (one[k] > 0) n = Math.min(n, Math.floor((c.res[k] || 0) / one[k]));
    if (one.population > 0) n = Math.min(n, Math.floor(Math.max(0, pop) / one.population));
    return Number.isFinite(n) ? n : 0;
  };
  // Seconds of training queued in a Barracks (of the batch in training, what is left of it).
  const queuedSeconds = (q, now) => q.reduce((s, x, i) => s + (i === 0 && x.endTime ? Math.max(0, (x.endTime - now) / 1000) : x.costTime || 0), 0);
  // Queue num troops of type t over every Barracks that can train them: each piece goes to the one with the least
  // training queued (so they all finish together), at most the city's max stack time a stack and an even share of
  // num at a time. A stack still waiting its turn is topped up before a new one is begun, so a trickle of resources
  // doesn't fill the queues with small stacks. Returns how many were queued.
  const place = (c, p, t, num, now) => {
    const T = game.troops, unit = Math.max(1, Math.floor(T.unitSeconds(c, p, t) + 1e-9));
    const able = T.barracks(c).filter(b => T.unlocked(T.condition(c, p, t, 1, b.pos)));
    if (!able.length || !(num > 0)) return 0;
    const mins = stackMinutes(goal(c).maxStackMinutes), cap = mins > 0 ? Math.max(1, Math.floor(mins * 60 / unit)) : Infinity;
    const per = Math.max(1, Math.min(cap, Math.ceil(num / able.length)));
    const Q = T.queues(c), secs = new Map(able.map(b => [b.pos, queuedSeconds(Q[b.pos] || [], now)]));
    let left = num;
    while (left > 0){
      let best = null;
      for (const b of able){
        const q = Q[b.pos] || [], open = q.findIndex((x, i) => i > 0 && x.type === t && x.num < cap);
        const room = open > 0 ? Math.min(per, cap - q[open].num) : q.length < T.queueLimit(c, b.pos) ? per : 0;
        if (room > 0 && (!best || secs.get(b.pos) < best.secs)) best = { pos: b.pos, secs: secs.get(b.pos), open, room };
      }
      if (!best) break;   // every Barracks' queue is full
      const n = Math.min(left, best.room);
      if (best.open > 0) T.topUp(c, p, best.pos, best.open, n); else T.enqueue(c, p, best.pos, t, n, now);
      secs.set(best.pos, best.secs + n * unit); left -= n;
    }
    return num - left;
  };
  // (the journal, the admin page's: what Troop Goals queued in each city, ten minutes at a time)
  const tgSeen = new Map();
  const tgFlush = (c, p, now, force = false) => {
    const e = tgSeen.get(c.id); if (!e || (!force && now - e.since < 600000)) return;
    tgSeen.delete(c.id);
    const parts = Object.entries(e.n).map(([t, n]) => `${n.toLocaleString('en-US')} ${game.data.troops[t]?.name || 'troops'}`).join(', ');
    game.journal?.add(p, 'auto', `Troop Goals queued ${parts} in ${c.name} (over ${Math.max(1, Math.round((now - e.since) / 60000))} minutes).`, c, now);
  };
  const tgNote = (c, t, n, now) => { const e = tgSeen.get(c.id) || tgSeen.set(c.id, { since: now, n: {} }).get(c.id); e.n[t] = (e.n[t] || 0) + n; };
  const trainTick = (c, p, now) => {
    const g = goal(c);
    tgFlush(c, p, now);
    if (!g.enabled) return;
    const n = counts(c), b = running(c, n);
    if (!b) return;
    // (the people the resource fields need stay at work unless Use Working Population is on)
    const work = g.useWorkingPop ? 0 : game.logic.rates(c, p, now).workNeeded || 0;
    const short = ORDER.map((t, i) => ({ t, need: b.targets[i] - (n.inCity[i] + n.marching[i] + n.queued[i]) })).filter(x => x.need > 0);
    let queued = false;
    for (const [k, x] of short.entries()){
      const share = Math.floor(affordable(c, p, x.t, Math.floor(c.pop || 0) - work) / (short.length - k));
      const num = Math.min(x.need, share);
      const got = num > 0 ? place(c, p, x.t, num, now) : 0;
      if (got > 0){ queued = true; tgNote(c, x.t, got, now); }
    }
    if (queued){ game.store.touch(); game.pushTroops(c); game.pushResources(c); }   // (an open Barracks window reloads its queue)
  };

  // (cities: which of the lord's cities have Troop Goals on, for the city list's "(On)": Fox, Dec 27 2026, "Add the (On)
  // that is on the Building and Autofarm menus to the troop building menu as well")
  const goalReply = (c, p) => {
    const g = goal(c), n = counts(c), b = running(c, n);
    return { batches: g.batches, troopOrder: ORDER, useWorkingPop: !!g.useWorkingPop, maxStackMinutes: stackMinutes(g.maxStackMinutes), enabled: !!g.enabled, running: g.enabled && b ? b.priority : 0, ...n,
      cities: p ? game.castlesOf(p).map(x => ({ id: x.id, enabled: !!x.troopGoal?.enabled })) : [] };
  };
  // The cities a save goes to (1.24.0; Fox, Dec 24 2026: "instead of a checkmark to save a setting to all cities, make
  // it a button that says "save to multiple cities" and then the player can select which cities to save that setting
  // to"): the city itself and those of d.cityIds that are the lord's, in his order; with d.applyAll (before), all of them.
  // (Troop Goals, Auto Farm Items and Building Goals, webbuild.js)
  game.saveCities = (p, c, d) => {
    const mine = game.castlesOf(p);
    if (Array.isArray(d.cityIds)){ const ids = new Set(d.cityIds.map(Number)); return mine.filter(x => x === c || ids.has(x.id)); }
    return d.applyAll ? mine : [c];
  };
  H['troopgoal.getConfig'] = (conn, d, cmd) => { const c = game.castleOr(conn, cmd, d.castleId); if (c) game.reply(conn, cmd, goalReply(c, conn.player)); };
  H['troopgoal.saveConfig'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    if (!Array.isArray(d.batches) || d.batches.length > BATCHES) return game.fail(conn, cmd, -1, `Up to ${BATCHES} batches.`);
    const batches = d.batches.map((b, i) => ({ priority: Math.max(1, Math.min(BATCHES, Math.floor(Number(b?.priority)) || i + 1)), targets: row12(b?.targets, MAX_TROOPS) }));
    const cities = game.saveCities(conn.player, c, d);
    for (const x of cities){
      const g = goal(x); g.batches = batches.map(b => ({ ...b, targets: [...b.targets] })); g.useWorkingPop = !!d.useWorkingPop;
      if (d.maxStackMinutes != null) g.maxStackMinutes = stackMinutes(d.maxStackMinutes);
    }
    game.store.touch();
    game.reply(conn, cmd, { applied: cities.length, ...goalReply(c, conn.player) });
  };
  // The two options on their own, as they're changed (the batches wait for Save Goals).
  H['troopgoal.setOptions'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const g = goal(c);
    if (d.useWorkingPop != null) g.useWorkingPop = !!d.useWorkingPop;
    if (d.maxStackMinutes != null) g.maxStackMinutes = stackMinutes(d.maxStackMinutes);
    game.store.touch();
    game.reply(conn, cmd, { useWorkingPop: !!g.useWorkingPop, maxStackMinutes: stackMinutes(g.maxStackMinutes) });
  };
  H['troopgoal.setEnabled'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const g = goal(c);
    if (d.enabled && !game.troops.barracks(c).length) return game.fail(conn, cmd, -30, 'Build a Barracks first.');
    g.enabled = !!d.enabled; game.store.touch();
    if (g.enabled) trainTick(c, conn.player, game.now());
    const r = goalReply(c, conn.player);
    game.reply(conn, cmd, { enabled: g.enabled, running: r.running, cities: r.cities });
  };
  // Enable all / Disable all (Fox, Dec 27 2026: "Also add an (enable all) and (disable all) button"; Building Goals and
  // Auto Farm Items too, game.setAllCities): every city of the lord's that can, with the ones that can't and why.
  game.setAllCities = (p, enabled, set) => {
    let done = 0; const skipped = [];
    for (const x of game.castlesOf(p)){ const why = set(x); if (why) skipped.push({ id: x.id, name: x.name, why }); else done++; }
    game.store.touch();
    return { done, skipped };
  };
  H['troopgoal.setEnabledAll'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const p = conn.player, on = !!d.enabled, now = game.now();
    const r = game.setAllCities(p, on, x => {
      if (on && !game.troops.barracks(x).length) return 'no Barracks';
      goal(x).enabled = on; if (on) trainTick(x, p, now);
      return null;
    });
    game.log.info(`${p.name}: Troop Goals ${on ? 'on' : 'off'} in all cities (${r.done}${r.skipped.length ? `; not ${r.skipped.map(x => x.name).join(', ')}` : ''})`);
    game.reply(conn, cmd, { ...r, ...goalReply(c, p) });
  };

  // ---------- coordinated attacks ----------
  const auto = c => c.automation || (c.automation = { checked: [], autoAbandonValley: false, noReport: false, enabled: false, excluded: [] });
  // The lord's presets. Before they were shared each city kept its own: the first time, each level takes the first
  // city's (in founding order) that has one for it, and the cities' copies go.
  const presets = p => {
    if (!p.autoPresets){
      const cities = game.castlesOf(p), pick = (k, i) => (cities.map(c => c.automation?.[k]?.[i]).find(r => Array.isArray(r) && r.some(x => Number(x) > 0)) || []);
      p.autoPresets = { valley: Array.from({ length: 10 }, (_, i) => row12(pick('valley', i), MAX_PRESET)), npc: Array.from({ length: 10 }, (_, i) => row12(pick('npc', i), MAX_PRESET)) };
      for (const c of cities) if (c.automation){ delete c.automation.valley; delete c.automation.npc; }
    }
    return p.autoPresets;
  };
  // No Report is the lord's (p.autoNoReport), for every city's Coordinated Attacks; from before, on if any city had it.
  const noReportOf = p => p.autoNoReport != null ? !!p.autoNoReport : game.castlesOf(p).some(x => x.automation?.noReport);
  game.autoNoReport = noReportOf;   // (armies.js: an automated army's reports, when it arrives)
  // The valley types city c leaves out: its own, or the lord's from before they were each city's.
  const typesOff = (c, p, a = auto(c)) => (Array.isArray(a.valleyTypesOff) ? a.valleyTypesOff : p.autoValleyTypesOff || []).filter(t => VALLEY_TYPES.includes(t));
  const presetOf = (p, slot) => { const s = presets(p); return slot < 10 ? row12(s.valley[slot], MAX_PRESET) : row12(s.npc[slot - 10], MAX_PRESET); };
  const sum = r => r.reduce((s, x) => s + x, 0);
  const autoReply = (c, p) => {
    const a = auto(c), s = presets(p);
    return { valley: Array.from({ length: 10 }, (_, i) => row12(s.valley[i], MAX_PRESET)), npc: Array.from({ length: 10 }, (_, i) => row12(s.npc[i], MAX_PRESET)),
      checked: Array.from({ length: 20 }, (_, i) => (a.checked[i] ? 1 : 0)), autoAbandonValley: !!a.autoAbandonValley, noReport: noReportOf(p), enabled: !!a.enabled,
      marchLimit: game.armies.rallyLevel(c) ? game.armies.troopLimit(c, p, false, game.now()) : 0,
      heroes: game.heroes.list(c).filter(h => h.status !== HERO_STATUS.SEIZED).map(h => ({ id: h.id, name: h.name, level: h.level, excluded: (a.excluded || []).includes(h.id) })),
      valleyTypesOff: typesOff(c, p, a), valleyWaves: wavesOf(c, a), maxValleyWaves: maxWaves(c),
      cities: game.castlesOf(p).map(x => ({ id: x.id, enabled: !!x.automation?.enabled })) };
  };
  H['automation.getConfig'] = (conn, d, cmd) => { const c = game.castleOr(conn, cmd, d.castleId); if (c) game.reply(conn, cmd, autoReply(c, conn.player)); };
  H['automation.saveConfig'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const a = auto(c), p = conn.player;
    const s = presets(p);
    if (Array.isArray(d.valley)) s.valley = Array.from({ length: 10 }, (_, i) => row12(d.valley[i], MAX_PRESET));
    if (Array.isArray(d.npc)) s.npc = Array.from({ length: 10 }, (_, i) => row12(d.npc[i], MAX_PRESET));
    if (Array.isArray(d.checked)) a.checked = Array.from({ length: 20 }, (_, i) => !!Number(d.checked[i]));
    if (d.autoAbandonValley !== undefined) a.autoAbandonValley = !!d.autoAbandonValley;
    if (d.noReport !== undefined){ p.autoNoReport = !!d.noReport; for (const x of game.castlesOf(p)) if (x.automation) x.automation.noReport = p.autoNoReport; }
    if (d.valleyWaves !== undefined) a.valleyWaves = Math.max(1, Math.min(maxWaves(c), Math.floor(Number(d.valleyWaves)) || 1));
    if (Array.isArray(d.valleyTypesOff)) a.valleyTypesOff = [...new Set(d.valleyTypesOff.map(Number).filter(t => VALLEY_TYPES.includes(t)))];
    // A ticked level needs a preset, within this city's march limit; a preset emptied unticks its level in every city
    // (one too big for another city's Rally Spot stays ticked there and waits: findTarget passes it over).
    const limit = game.armies.rallyLevel(c) ? game.armies.troopLimit(c, p, false, game.now()) : 0;
    a.checked = a.checked.map((on, i) => on && sum(presetOf(p, i)) > 0 && (!limit || sum(presetOf(p, i)) <= limit));
    for (const x of game.castlesOf(p)) if (x !== c && x.automation?.checked) x.automation.checked = x.automation.checked.map((on, i) => on && sum(presetOf(p, i)) > 0);
    // Save to Multiple Cities (Apply to all cities in 1.23.0; Fox, Dec 24 2026: "the autofarm should be able to cycle
    // through cities more quickly configure and activate them, similar to how the troop production does"): this city's
    // targets, valley types, waves and Auto Abandon Valley for the lord's cities chosen (game.saveCities) (each keeps its heroes and its on/off; a target
    // over a city's march limit stays ticked there and waits, as above; the waves are at most each city's).
    const cities = game.saveCities(p, c, d);
    for (const x of cities) if (x !== c){
      const b = auto(x);
      b.checked = [...a.checked]; b.autoAbandonValley = !!a.autoAbandonValley; b.valleyTypesOff = typesOff(c, p, a).slice();
      b.valleyWaves = Math.max(1, Math.min(maxWaves(x), wavesOf(c, a)));
    }
    game.store.touch();
    game.reply(conn, cmd, { applied: cities.length, ...autoReply(c, p) });
  };
  H['automation.setEnabled'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const a = auto(c);
    if (d.enabled){
      if (!game.armies.rallyLevel(c)) return game.fail(conn, cmd, -13, 'Build a Rally Spot to send armies.');
      if (!a.checked.some(Boolean)) return game.fail(conn, cmd, -1, 'Tick at least one target with a preset first.');
    }
    a.enabled = !!d.enabled; game.store.touch();
    game.log.info(`${conn.player.name}: Auto Farm Items ${a.enabled ? 'on' : 'off'} in ${c.name}`);
    game.reply(conn, cmd, { enabled: a.enabled });
  };
  H['automation.setEnabledAll'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const p = conn.player, on = !!d.enabled;
    const r = game.setAllCities(p, on, x => {
      const a = auto(x);
      if (on && !game.armies.rallyLevel(x)) return 'no Rally Spot';
      if (on && !a.checked.some(Boolean)) return 'no target ticked';
      a.enabled = on; return null;
    });
    game.log.info(`${p.name}: Auto Farm Items ${on ? 'on' : 'off'} in all cities (${r.done}${r.skipped.length ? `; not ${r.skipped.map(x => x.name).join(', ')}` : ''})`);
    game.reply(conn, cmd, { ...r, ...autoReply(c, p) });
  };
  H['automation.setHeroExcluded'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const a = auto(c), id = Number(d.heroId);
    if (!game.heroes.find(c, id)) return game.fail(conn, cmd, -1, 'That hero isn\'t in this city.');
    a.excluded = (a.excluded || []).filter(x => x !== id);
    if (d.excluded) a.excluded.push(id);
    game.store.touch(); game.reply(conn, cmd, { heroId: id, excluded: !!d.excluded });
  };

  // Waves per Target: how many of the city's armies may be at one valley or NPC city at once (1 to its Rally Spot's
  // armies, at most 10; 1 unless chosen; kept as valleyWaves).
  const maxWaves = c => Math.max(1, Math.min(10, game.armies.rallyLevel(c) * game.rules.rallyArmiesPerLevel));
  const wavesOf = (c, a = auto(c)) => Math.max(1, Math.min(maxWaves(c), Math.floor(Number(a.valleyWaves)) || 1));
  // The nearest target for one of the ticked slots the city has the troops for (as the crow flies, as armies march),
  // searching rings outward to rules.automation.radius: a valley or NPC city with fewer of the city's armies at it
  // than its Waves per Target.
  const findTarget = (c, p, a, now) => {
    const limit = game.armies.troopLimit(c, p, false, now), off = new Set(typesOff(c, p, a));
    const ready = Array.from({ length: 20 }, (_, i) => {
      if (!a.checked[i]) return null;
      const pre = presetOf(p, i), n = sum(pre);
      if (!n || n > limit || pre.some((x, k) => x > (c.troops[field(ORDER[k])] || 0))) return null;
      return pre;
    });
    if (!ready.some(Boolean)) return null;
    const atTarget = {};
    for (const x of Object.values(game.armies.list())) if (x.playerId === p.id && x.castleId === c.id) atTarget[x.target] = (atTarget[x.target] || 0) + 1;
    const waves = wavesOf(c, a);
    const { x: cx, y: cy } = world.xy(c.fieldId), R = Math.max(1, Math.min(60, Number(cfg().radius) || 25));
    let best = null;
    for (let r = 1; r <= R; r++){
      if (best && r * r > best.d2) break;   // (nothing in this ring or beyond is nearer)
      for (let dx = -r; dx <= r; dx++) for (const dy of (Math.abs(dx) === r ? Array.from({ length: 2 * r + 1 }, (_, k) => k - r) : [-r, r])){
        const d2 = dx * dx + dy * dy; if (best && d2 >= best.d2) continue;
        const id = world.idOf(cx + dx, cy + dy);
        const t = world.tileAt(game.store, id, now);
        let slot = -1;
        const npc = t.type === world.T.NPC && !t.historic && t.level >= 1 && t.level <= 10;
        if ((atTarget[id] || 0) >= waves) continue;
        if (npc) slot = 9 + t.level;
        else if (VALLEY_TYPES.includes(t.type) && !t.ownerCastle && !t.castleId && !off.has(t.type) && t.level >= 1 && t.level <= 10
          && (t.type !== world.T.FLAT || game.rules.flatsConquerable)) slot = t.level - 1;
        if (slot >= 0 && ready[slot]) best = { id, slot, preset: ready[slot], d2, npc };
      }
    }
    return best;
  };
  // One wave from city c, if it has a free Rally Spot slot, a free hero and the troops; true when one went.
  const sendWave = (c, p, a, now) => {
    const rally = game.armies.rallyLevel(c);
    if (!rally || game.armies.fromCastle(c).length >= rally * game.rules.rallyArmiesPerLevel) return false;
    const hero = game.heroes.list(c).find(h => h.status === HERO_STATUS.FREE && !(a.excluded || []).includes(h.id));
    if (!hero) return false;
    const target = findTarget(c, p, a, now);
    if (!target) return false;
    const troops = {}; target.preset.forEach((n, i) => { if (n > 0) troops[field(ORDER[i])] = n; });
    // (an NPC city with No Capture: full again for every wave; its loyalty doesn't fall to automated waves at all)
    const r = game.armies.send(c, p, { missionType: OCCUPY, targetPoint: target.id, heroId: hero.id, troops, aowAuto: true, ...(target.npc ? { noCapture: true } : {}) }, now);
    if (Array.isArray(r)){ game.log.debug?.(`Auto Farm Items from ${c.name}: ${r[1]}`); return false; }
    r.army.auto = { noReport: noReportOf(p), abandon: !!a.autoAbandonValley };
    game.store.touch();
    game.pushHero(c, r.hero || hero, 2);
    return true;
  };
  // Every free slot at once, not one wave a tick.
  const attackTick = (c, p, now) => {
    const a = auto(c);
    if (!a.enabled) return;
    let sent = 0;
    while (sent < 60 && sendWave(c, p, a, now)) sent++;
    if (sent){ game.pushTroops(c); game.pushArmies(p); }
  };

  // Every few seconds: each city's troop goals, then its attacks with automation on.
  let last = 0;
  game.webTick = now => {
    if (now >= last && now - last < (Number(cfg().tickMs) || 5000)) return;   // (and if the clock went back, carry on)
    last = now;
    const banned = game.security.bannedIds(now);   // (a banned lord's cities don't train or attack on their own)
    for (const c of Object.values(game.db.castles)){
      const p = game.db.players[c.playerId];
      if (!p || banned.has(p.id)) continue;
      try { trainTick(c, p, now); attackTick(c, p, now); }
      catch (e){ game.log.error(`automation in ${c.name}: ${e.stack || e.message}`); }
      try { game.buildAuto?.tick(c, p, now); }   // (Building Goals: webbuild.js)
      catch (e){ game.log.error(`Building Goals in ${c.name}: ${e.stack || e.message}`); }
    }
  };
};
