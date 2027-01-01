'use strict';
// Armies on the march: sending, travel, what happens on arrival, the trip home and recalls.
// Travel time and food use the client's own formula (NewArmyWin): time in seconds = distance x 60,000 /
// slowest speed, where foot troops gain Compass and horses, siege and transporters gain Horseback Riding,
// and a march between your own cities is sped up by the Relief Station; food = 2 x upkeep x troops x hours
// on the road. (Cavalry, speed 1,500, take 40 seconds a tile.)
const world = require('./world');
// A valley's kind by its tile type (world.T), as rules.battleDrops' valleyTypes names it.
const VALLEY_KIND = { 1: 'forest', 2: 'desert', 3: 'hill', 4: 'swamp', 5: 'grassland', 6: 'lake', 10: 'flat' };
const { battleXml, scoutXml, REPORT_TYPE, stamp } = require('./reports');
const { HERO_STATUS } = require('./heroes');
const { TYPE, addTroops } = require('./castle');

const MISSION = { TRANS: 1, SEND: 2, SCOUT: 3, CONSTRUCT: 4, OCCUPY: 5, COLONIZE: 7, ANTI_COLONIAL: 10 };
const DIR = { FORWARD: 1, BACK: 2, STAY: 3 };
const FOOT = new Set([2, 3, 4, 5, 6, 7]);           // Compass (marchSkillParam) in the client
const TECH = { COMPASS: 12, HORSE: 13, LOGISTICS: 11, PRIVATEERING: 20, INFORMATICS: 7 };
// A valley's first resource (its gift link's kind; the valleys by tile type). Its production bonus: rules.valleys.bonus.
const VALLEY_RES = { 1: 'wood', 2: 'stone', 3: 'iron', 4: 'wood', 5: 'food', 6: 'food' };
const VALLEY_NAME = { 1: 'Forest', 2: 'Desert', 3: 'Hill', 4: 'Swamp', 5: 'Grassland', 6: 'Lake' };
const RES = ['food', 'wood', 'stone', 'iron', 'gold'];
const RELIEF_STATION = [2, 2, 2, 3, 4, 4, 4, 5, 5, 6];

function distance(a, b){
  const p = world.xy(a), q = world.xy(b), S = world.SIZE;
  const dx = Math.min(Math.abs(p.x - q.x), S - Math.abs(p.x - q.x)), dy = Math.min(Math.abs(p.y - q.y), S - Math.abs(p.y - q.y));
  return Math.hypot(dx, dy);
}
// A valley's production bonus, { resource: % }: its kind's % a level (rules.valleys.bonus) times its level.
const valleyBonus = (t, table) => {
  const per = (table || {})[VALLEY_KIND[t?.type]] || {}, L = Number(t?.level) || 0, out = {};
  for (const [k, v] of Object.entries(per)) if (Number(v) > 0) out[k] = Number(v) * L;
  return out;
};

// The Rally Spot factor by power level (FieldConstants: 0 City, 1 Fort, 2 Town, 3 Village, 4 ordinary). The client's own
// table was 1.25 a step (1.25, 1.5625, 1.953125, 2.44140625), so a Town showed 156,250 at Rally Spot 10 where this
// sends 150,000 (Fox, Dec 18 2026: 150,000 is right); the client now takes marchFactor from the castle bean.
const POWER_FACTOR = { 0: 3, 1: 2, 2: 1.5, 3: 1.25, 4: 1 };

class ArmyLogic {
  constructor(game){ this.g = game; }
  get db(){ return this.g.db; }
  list(){ return this.db.armies || (this.db.armies = {}); }
  of(p){ return Object.values(this.list()).filter(a => a.playerId === p.id); }
  fromCastle(c){ return Object.values(this.list()).filter(a => a.castleId === c.id); }

  placeName(id, coords = true){
    const t = world.tileAt(this.g.store, id), { x, y } = world.xy(id);
    let n;
    if (t.type === world.T.CASTLE) n = this.db.castles[t.castleId]?.name || 'City';
    else if (t.historic) n = t.historic.name.replace(/^﻿/, '').trim();
    else if (t.type === world.T.NPC) n = "Barbarian's city";   // as the live server names it in reports
    else if (t.type === world.T.FLAT) n = 'Flat';
    else n = `${VALLEY_NAME[t.type] || 'Valley'} Lv.${t.level}`;
    return coords ? `${n}(${x},${y})` : n;
  }
  // The lord a place belongs to: a city's, or the one whose city holds the valley ('' for none). The Movement tab's
  // search finds marches by it (1.35.5, patch-movement-filters.py).
  lordAt(id){
    const t = world.tileAt(this.g.store, id), c = this.db.castles[t.type === world.T.CASTLE ? t.castleId : t.ownerCastle];
    return (c && this.db.players[c.playerId]?.name) || '';
  }
  // A hero's mount gear adds its speed (in %) on top, as NewArmyWin does: speed x (1 + tech%) x (1 + hero speed%).
  speedOf(troops, p, hero = null, c = null){
    const L = this.g.logic, compass = L.techEffect(p, TECH.COMPASS, c), horse = L.techEffect(p, TECH.HORSE, c);
    const heroSpeed = hero ? this.g.heroes.gear(hero).speed || 0 : 0;
    let min = Infinity;
    for (const t of Object.values(this.g.data.troops)) if ((troops[t.field] || 0) > 0)
      min = Math.min(min, t.speed * (1 + (FOOT.has(t.id) ? compass : horse) / 100) * (1 + heroSpeed / 100));
    return min === Infinity ? 0 : min;
  }
  // (c: the city the army marches from: its Academy holds Compass and Horseback Riding to its level)
  travelMs(from, to, troops, p, hero = null, station = 1, c = null){
    const s = this.speedOf(troops, p, hero, c) * station; if (!s) return 0;
    // (whole seconds: live, 37 reinforcements over 1.41 tiles took 28 s, where the formula gives 28.3)
    return Math.max(1000, Math.floor(distance(from, to) * 60000 / s) * 1000 / this.g.logic.speed);
  }
  // Times in the march window's words: a span as H:MM:SS, and a moment in the server time it shows (New York).
  clock(sec){ sec = Math.max(0, Math.round(sec)); return `${Math.floor(sec / 3600)}:${String(Math.floor(sec / 60) % 60).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`; }
  serverTime(ms){ return new Date(ms).toLocaleTimeString('en-US', { timeZone: this.g.rules.serverTimeZone || 'America/Chicago', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
  foodFor(troops, ms){ let f = 0; for (const t of Object.values(this.g.data.troops)) f += (troops[t.field] || 0) * t.upkeep * 2; return Math.ceil(f * (this.g.rules.troopUpkeep ?? 1) * ms / 3600000); }
  load(troops, p, c = null){ let l = 0; for (const t of Object.values(this.g.data.troops)) l += (troops[t.field] || 0) * t.load; return Math.floor(l * (1 + this.g.logic.techEffect(p, TECH.LOGISTICS, c) / 100)); }
  rallyLevel(c){ return this.g.logic.level(c, 29); }
  // Relief Station: marches between your own cities go this many times faster (army.getTroopParam).
  stationParam(c){ return this.stationAt(this.g.logic.level(c, 24)); }
  stationAt(L){ return L ? RELIEF_STATION[Math.min(L, RELIEF_STATION.length) - 1] : 1; }
  // Most troops one army may hold (NewArmyWin): 10,000 a Rally Spot level up to 10, then 15,000 a level; a
  // captured Historic City multiplies the first part by 1.25 (Village), 1.5 (Town), 2 (Fort) or 3 (City), a
  // Haunted or Christmas Castle adds 0.25 to that, and a War Ensign 25% on top of everything.
  troopLimit(c, p, ensign = false, now = Date.now()){ return this.troopLimitAt(c, p, this.rallyLevel(c), ensign, now); }
  // (the same for a Rally Spot of level L: the Rally Spot window's next level)
  // The city's Rally Spot factor: its power level's (POWER_FACTOR), and 0.25 more while a castle theme is on. The
  // castle bean carries it (marchFactor) so the march window shows the limit the server holds the army to (1.18.7).
  marchFactor(c, p, now = Date.now()){ return (POWER_FACTOR[c.powerLevel ?? 4] ?? 1) + (p && this.g.items.castleThemeActive(p, now) ? 0.25 : 0); }
  troopLimitAt(c, p, L, ensign = false, now = Date.now()){
    const per = this.g.rules.rallyTroopsPerLevel;
    const mult = this.marchFactor(c, p, now);
    const base = L <= 10 ? L * per * mult : 10 * per * mult + (L - 10) * (this.g.rules.rallyTroopsPerLevelAbove10 ?? 15000);
    return Math.floor(base * (ensign ? 1.25 : 1));
  }

  // ---------- sending ----------
  send(c, p, bean, now, opts = {}){
    const g = this.g, mission = Number(bean.missionType), target = Number(bean.targetPoint);
    if (!(target >= 0 && target < world.SIZE * world.SIZE)) return [-18, 'That map location does not exist.'];
    if (target === c.fieldId) return [-13, 'Your army is already there.'];
    // (Anti-Colonization marches come only from a commission quest: commission.js.)
    if (![MISSION.TRANS, MISSION.SEND, MISSION.SCOUT, MISSION.CONSTRUCT, MISSION.OCCUPY, MISSION.COLONIZE].includes(mission) && !(mission === MISSION.ANTI_COLONIAL && bean.commission))
      return [-13, "That kind of march isn't supported on this server yet."];
    if (mission === MISSION.CONSTRUCT){ const bad = this.canConstruct(p, world.tileAt(g.store, target, now)); if (bad) return bad; }
    if (mission === MISSION.COLONIZE){ const bad = g.colonies.cantColonize(p, c, world.tileAt(g.store, target, now), now); if (bad) return bad; }
    const rally = this.rallyLevel(c);
    if (!rally) return [-13, 'Build a Rally Spot to send armies.'];
    // Ambush from All Sides: this city's troops can't be deployed for 2 hours (stratagems.js).
    if (g.stratagems.ambushed(c, now)) return [-13, 'This city is under Ambush from All Sides: its troops cannot be deployed for now. Advance by A Hidden Path lifts it.'];
    if (this.fromCastle(c).length >= rally * g.rules.rallyArmiesPerLevel) return [-13, `Your level ${rally} Rally Spot can have ${rally * g.rules.rallyArmiesPerLevel} army out at a time.`];
    const troops = {}; let count = 0;
    for (const t of Object.values(g.data.troops)){
      const n = Math.floor(Number(bean.troops?.[t.field]) || 0);
      if (n < 0) return [-29, 'Troop numbers cannot be negative.'];
      if (n > (c.troops[t.field] || 0)) return [-29, `You only have ${c.troops[t.field] || 0} ${t.name} at home.`];
      if (n){ troops[t.field] = n; count += n; }
    }
    if (!count) return [-27, 'Choose at least one soldier.'];
    // The march window's two boxes (NewArmyWin): useFlag, the War Ensign ("increase personnel limit 25%"), and
    // useItem, Stygandr's Banner of the Horde (the client's limit x 10). The cheapest ticked choice that fits the
    // army is used up; nothing is used when the Rally Spot's own limit is enough.
    const tick = v => v === true || v === 'true' || v === 1;
    const owned = id => (p.items?.[id] || 0) > 0, ENSIGN = 'player.troop.1.a', BANNER = 'player.item.stygandrsbannerofthehorde';
    const base = this.troopLimit(c, p, false, now), withE = this.troopLimit(c, p, true, now), hordeX = g.rules.hordeBannerFactor ?? 10;
    const choices = [[[], base], [[ENSIGN], withE], [[BANNER], base * hordeX], [[ENSIGN, BANNER], withE * hordeX]]
      .filter(([ids]) => ids.every(id => id === ENSIGN ? tick(bean.useFlag) : tick(bean.useItem)));
    const pick = choices.find(([, lim]) => count <= lim);
    if (!pick){
      const [ids, most] = choices[choices.length - 1];
      return [-13, `Your level ${rally} Rally Spot can send at most ${most.toLocaleString('en-US')} troops in one army${ids.length ? ' with ' + ids.map(id => g.items.name(id)).join(' and ') : ''}.`];
    }
    const missing = pick[0].find(id => !owned(id));
    if (missing) return [-44, `Sending more than ${base.toLocaleString('en-US')} troops this way needs ${g.items.name(missing)}.`];
    const useUp = pick[0];
    if (mission === MISSION.SCOUT && Object.keys(troops).some(k => k !== 'scouter')) return [-13, 'Only Scouts can go scouting.'];
    // Fox (live): a lord under Beginner's Protection can't be scouted (war.js).
    if (mission === MISSION.SCOUT){
      const tt = world.tileAt(g.store, target), sc = tt.type === world.T.CASTLE ? this.db.castles[tt.castleId] : null, sq = sc && this.db.players[sc.playerId];
      if (sq && sq.id !== p.id && g.war.beginner(sq, now)) return [-13, `${sq.name} is under Beginner's Protection and can't be scouted.`];
      if (sq && sq.id !== p.id && g.war.vacation(sq, now)) return [-13, `${sq.name} is on vacation and can't be scouted.`];
      // Any other lord, war or not, but not one of your alliance or one yours set friendly (Fox, Dec 25 2026: "You
      // should always be able to scout someone regardless of war status. Unless they are in your alliance, or an
      // alliance that has been marked as at friendly."), his cities or his valleys.
      const owner = sq || (tt.ownerCastle ? this.db.players[this.db.castles[tt.ownerCastle]?.playerId] : null);
      const rel = owner && owner.id !== p.id ? g.alliances?.relation(p, owner) : null;
      if (rel === 0) return [-13, `${owner.name} is in your alliance: you can't scout him.`];
      if (rel === 1) return [-13, `${owner.name}'s alliance is friendly to yours: you can't scout him.`];
    }
    let hero = null;
    const heroId = Number(bean.heroId);
    if (heroId > 0){
      hero = g.heroes.find(c, heroId);
      if (!hero) return [-1, 'That hero is not in this city.'];
      if (hero.status === HERO_STATUS.CHIEF) return [-1, `${hero.name} is your ${this.g.heroes.postName(hero) || 'Mayor'}. Remove them from the post before sending them out.`];
      if (hero.status === HERO_STATUS.SEIZED) return [-1, `${hero.name} is a captive. Persuade the hero first.`];
      if (hero.status !== HERO_STATUS.FREE) return [-1, `${hero.name} is busy.`];
      // (a Historic City's ruler is bound to his city: he marches out to attack, scout or transport, and comes back)
      if (hero.bound != null && [MISSION.SEND, MISSION.CONSTRUCT, MISSION.COLONIZE].includes(mission))
        return [-13, `${hero.name} is bound to ${c.name}: he can lead attacks, scouting and transports from it, but can't be moved to another city.`];
    } else if (mission === MISSION.OCCUPY || mission === MISSION.COLONIZE) return [-13, `${mission === MISSION.COLONIZE ? 'Colonizing' : 'An attack'} needs a hero to lead it.`];
    const tile = world.tileAt(g.store, target);
    // (1.34.0) Reinforce also goes to a valley the lord holds, where the troops stay to defend it (rules.valleyGarrison).
    const toValley = mission === MISSION.SEND && tile.type !== world.T.CASTLE && this.holdsValley(p, tile);
    if ((mission === MISSION.TRANS || mission === MISSION.SEND) && !toValley){
      if (tile.type !== world.T.CASTLE) return [-13, mission === MISSION.SEND && this.g.rules.valleyGarrison?.enabled !== false ? 'Reinforcements can go to a city, or to a valley you hold.' : 'Transports and reinforcements can only go to a city.'];
      // Send to another lord's city only reinforces a colonization of it (the troops stay there with the
      // colonizing army until the Stabilization battle).
      const dest = this.db.castles[tile.castleId];
      // A frozen lord (security.js) neither sends nor receives transports and reinforcements from other lords.
      const to = dest && dest.playerId !== p.id ? this.db.players[dest.playerId] : null;
      if (to){ const fz = g.security.frozenWhy(p, to, now); if (fz) return [-13, fz]; }
      // Or stations them in an ally's city (allied troops: the Embassy).
      if (mission === MISSION.SEND && dest?.playerId !== p.id && !(dest && g.colonies.canReinforce(p, dest))){ const why = this.cantStation(p, dest); if (why) return why; }
    }
    if (mission === MISSION.OCCUPY && tile.type === world.T.FLAT && !g.rules.flatsConquerable) return [-13, 'There is nothing to attack there.'];
    if (mission === MISSION.OCCUPY && tile.type === world.T.CASTLE && this.db.castles[tile.castleId]?.playerId === p.id) return [-13, 'You cannot attack your own city.'];
    // A Protectorate is attacked only to suppress an uprising.
    const held = mission === MISSION.OCCUPY && tile.type === world.T.CASTLE ? g.colonies.ofColony(this.db.castles[tile.castleId]) : null;
    if (held && held.suzerainPlayerId === p.id && [2, 4].includes(held.status)) return [-13, 'That city is your Protectorate. Attack it only to suppress an uprising.'];
    // War (war.js): a lord's ordinary city can be attacked only in wartime.
    if (mission === MISSION.OCCUPY && tile.type === world.T.CASTLE){
      const bad = g.war.cantAttack(p, this.db.castles[tile.castleId], now, { suppress: !!(held && held.suzerainPlayerId === p.id && held.status === 3) });
      if (bad) return bad;
    }
    if ((mission === MISSION.OCCUPY || mission === MISSION.SCOUT || mission === MISSION.COLONIZE) && tile.type === world.T.CASTLE && this.db.castles[tile.castleId]?.playerId !== p.id && g.war.truce(p, now)) return [-13, "You're under a Truce Agreement and can't attack other lords until it ends."];
    if (mission === MISSION.OCCUPY && tile.ownerCastle && this.db.castles[tile.ownerCastle]?.playerId === p.id) return [-13, 'That valley is already yours.'];
    // ...and a valley (or flat) another lord holds as his cities (rules.war.valleys; Fox, Dec 25 2026: "Players should
    // not be able to attack each other unless they are at war"), but with no war needed (rules.war.valleyWar false;
    // 1.38.0, Fox, Dec 31 2026: "Enemy player valleys should be attackable and capturable without declaring war").
    if (mission === MISSION.OCCUPY && tile.type !== world.T.CASTLE && tile.ownerCastle && g.rules.war?.valleys !== false){
      const oc = this.db.castles[tile.ownerCastle], bad = oc && oc.playerId !== p.id && g.war.cantAttack(p, oc, now, { noWar: g.rules.war?.valleyWar === false });
      if (bad) return bad;
    }
    const carry = {};
    if (mission === MISSION.CONSTRUCT){
      if ((troops.peasants || 0) < g.rules.buildCity.workers) return [-29, `Building a city takes ${g.rules.buildCity.workers} Workers.`];
      // The building materials go along with the workers and are used up when the city goes up.
      const cost = this.g.rules.buildCity.cost;
      for (const k of RES) if ((cost[k] || 0) > c.res[k]) return [-1, `Building a city takes ${this.costText(cost)}. This city is short of ${k === 'wood' ? 'lumber' : k}.`];
      for (const k of RES) if (cost[k]) carry[k] = cost[k];
    }
    if (toValley && RES.some(k => Number(bean.resource?.[k]) > 0)) return [-13, "Reinforcements to a valley can't carry resources."];
    if (mission === MISSION.TRANS || mission === MISSION.SEND){
      let total = 0;
      for (const k of RES){ const v = Math.max(0, Math.floor(Number(bean.resource?.[k]) || 0)); if (v > c.res[k]) return [-1, `Not enough ${k === 'wood' ? 'lumber' : k} to send.`]; if (v){ carry[k] = v; total += v; } }
      if (total > this.load(troops, p, c)) return [-13, 'Your troops cannot carry that much.'];
    }
    const destLord = tile.type === world.T.CASTLE ? this.db.players[this.db.castles[tile.castleId]?.playerId] : null;
    const own = !!destLord && (destLord.id === p.id || g.alliances.same(p, destLord));   // (an ally's city too: the march window)
    // (Fleet Feet on the lord speeds it up; Lost in the Wastes on the city slows it down: charms.js.)
    const ms = Math.round(this.travelMs(c.fieldId, target, troops, p, hero, own ? this.stationParam(c) : 1, c) * (g.charms ? g.charms.marchFactor(p, c, now) : 1));
    // Camp time (the march window's hours and minutes, up to 24 hours; Fox: live): the army waits at home that long
    // before it marches, eating the city's food meanwhile, so the window adds an hour's upkeep for each hour of it to
    // the food the march needs.
    // The window's two Timing choices (Fox, Nov 27 2026: "make sure both the camp time and arrive at camp time
    // sections work properly"): Camp sends restTime, seconds; Arrive at sends restTime 0 and arriveAt, the moment
    // (ms) the army should get there, and the camp is what's left after the march. Before 0.1.77 arriveAt went
    // unread, so such an army left at once and got there early; and a camp over 24 hours was quietly cut to 24.
    // Arrive at lands on the second typed (the client sends that moment plus the milliseconds of its clock).
    // The original client caps the camp at 24 hours and feeds it an hour's upkeep an hour (NewArmyWin.timeInPutChange).
    const DAY_MS = 24 * 3600000, arriveAt = Math.floor(Number(bean.arriveAt) || 0);
    let campMs;
    if (arriveAt > 0){
      campMs = Math.floor(arriveAt / 1000) * 1000 - now - ms;
      if (campMs < 0) return [-1, `Too soon: the march alone takes ${this.clock(ms / 1000)}, so the earliest it can get there is ${this.serverTime(now + ms)} (server time). Pick a later time.`];
      if (campMs > DAY_MS) return [-1, 'Arrive at takes a time within the next 24 hours.'];
    } else {
      campMs = Math.max(0, Math.floor(Number(bean.restTime) || 0)) * 1000;
      if (campMs > DAY_MS) return [-1, `Camp time is at most 24 hours (you entered ${this.clock(campMs / 1000)}).`];
    }
    const campS = Math.round(campMs / 1000);
    const campFood = Math.ceil(this.upkeepOf(troops) * (g.rules.troopUpkeep ?? 1) * campMs / 3600000);
    const food = this.foodFor(troops, ms) + campFood;
    if (c.res.food - (carry.food || 0) < food) return [-1, `This march needs ${food.toLocaleString('en-US')} food for the road.`];
    // Gold to another lord from an account under a day old: asked first (security.altCheck, 1.39.0; opts.notAlt is
    // the web client's "I'm not an alt" tick).
    const goldTo = (mission === MISSION.TRANS || mission === MISSION.SEND) && destLord && destLord.id !== p.id && carry.gold > 0 ? destLord : null;
    if (goldTo){ const no = g.security.altCheck(p, goldTo, carry.gold, opts.notAlt, now); if (no) return no; }
    // All good: take the troops, food, cargo and hero out of the city.
    for (const [k, n] of Object.entries(troops)) c.troops[k] -= n;
    for (const [k, v] of Object.entries(carry)) c.res[k] -= v;
    c.res.food -= food;
    for (const id of useUp) p.items[id] -= 1;
    if (hero) hero.status = HERO_STATUS.SENT;
    p.armySeq = (p.armySeq || 0) + 1;
    const id = g.store.id();
    const a = { id, playerId: p.id, castleId: c.id, heroId: hero ? hero.id : 0, mission, from: c.fieldId, target, troops, carry, loot: null,
      startTime: now, reachTime: now + campMs + ms, oneWay: ms, direction: DIR.FORWARD, restTime: campS };
    if (campMs > 0){ a.campUntil = now + campMs; a.campFood = campFood; }
    // The march window asks whether the troops come home once the city is built or stay to guard it.
    if (mission === MISSION.CONSTRUCT) a.backAfter = bean.backAfterConstruct !== false && bean.backAfterConstruct !== 'false';
    // The web client's No Capture box: win the fight and take the loot, but take nothing (no valley or flat, no
    // conquest), and the target is refreshed for the next wave. Only against the game (battle: noCap), never a lord.
    if (mission === MISSION.OCCUPY && [true, 'true', 1, '1'].includes(bean.noCapture)) a.noCapture = true;
    this.list()[id] = a;
    g.effort.note(p, 'miles', distance(c.fieldId, target));   // (achievements: Marching)
    g.journal?.sent(p, c, a, hero, !!bean.aowAuto);   // (the admin page's journal)
    if (goldTo) g.security.saidNotAlt(p, goldTo, 'transport', carry.gold, opts.conn, now);
    return { army: a, hero, usedItems: useUp };
  }

  // ---------- building a new city ----------
  // A city goes up on a flat one of your cities holds (conquered with an attack), sent from any of your cities with
  // 250 Workers and 10,000 of each resource (rules.buildCity), as long as your title has a free city slot: Civilian
  // 1 city, Knight 2 ... Prinzessin 10. A city already on its way counts against the slots. The materials are used
  // up and the workers become the new city's.
  canConstruct(p, tile, troops = null, self = null){
    const g = this.g, rule = g.rules.buildCity, marches = Object.values(this.list()).filter(x => x !== self && x.mission === MISSION.CONSTRUCT && x.direction === DIR.FORWARD);
    if (!rule || rule.enabled === false) return [-13, "Building new cities isn't turned on on this server."];
    if (tile.type !== world.T.FLAT) return [-13, 'New cities can only be built on a flat.'];
    if (!tile.ownerCastle || this.db.castles[tile.ownerCastle]?.playerId !== p.id) return [-13, 'Conquer this flat first: attack it, then build your city on it.'];
    if (marches.some(x => x.target === tile.id)) return [-13, 'Your new city is being built now.'];
    const pending = marches.filter(x => x.playerId === p.id).length;
    const max = g.quests.maxCities(p), have = p.castles.length + pending;
    if (have >= max) return [-13, have >= (g.rules.maxCities || 10) ? `You already rule ${p.castles.length} cities${pending ? ` with ${pending} more on the way` : ''}, the most a lord can hold.`
      : `As ${/^[AEIOU]/.test(g.quests.titleName(p)) ? 'an' : 'a'} ${g.quests.titleName(p)} you can rule ${max} ${max === 1 ? 'city' : 'cities'}${pending ? ` (${pending} already on the way)` : ''}. Earn the next title (Quests, Title) to found another.`];
    if (troops && (troops.peasants || 0) < rule.workers) return [-29, `Building a city takes ${rule.workers} Workers.`];
    return null;
  }
  costText(cost){ return RES.filter(k => cost[k]).map(k => `${cost[k].toLocaleString('en-US')} ${k === 'wood' ? 'lumber' : k}`).join(', '); }
  // On arrival everything is checked again: the flat may have been lost, or a city founded some other way, meanwhile.
  construct(a, p, c, tile, report, now){
    const g = this.g;
    const bad = p && this.canConstruct(p, tile, a.troops, a);
    if (!p || bad){
      // Nothing is built: the workers bring the materials home.
      if (p) report(p, { type: REPORT_TYPE.OTHER, title: `Couldn't build a city at ${this.placeName(a.target)}`, content: `${bad ? bad[1] : ''} The workers are bringing the materials home.` });
      return false;
    }
    const owner = this.db.castles[tile.ownerCastle];
    owner.valleys = (owner.valleys || []).filter(v => v !== tile.id);
    g.push(owner.playerId, 'server.CastleFieldUpdate', { castleId: owner.id, updateType: 1, bean: this.fieldBean(tile) });
    if (owner !== c) g.pushResources(owner);
    delete this.db.tiles[tile.id];
    const rule = g.rules.buildCity;
    const nc = g.createCastle(p, { fieldId: tile.id, now, start: rule.start || {} });
    a.carry = {};
    // The workers stay on in the new city (live: it starts with the 250 Workers sent); other troops follow the
    // march window's choice.
    const move = (k, n) => { if (n > 0){ nc.troops[k] = addTroops(nc.troops[k], n); a.troops[k] -= n; } };
    move('peasants', Math.min(rule.workers, a.troops.peasants || 0));
    if (!a.backAfter) for (const [k, n] of Object.entries(a.troops)) move(k, n);
    const left = Object.values(a.troops).some(n => n > 0);
    g.store.touch();
    g.pushCastle(nc, 0); g.pushPlayerInfo(p);
    const { x, y } = world.xy(tile.id);
    report(p, { type: REPORT_TYPE.OTHER, title: `New city founded at (${x},${y})`, content: `${nc.name} was built on the flat at (${x},${y}). The workers stayed on to work there.${left ? ' The other troops are heading home.' : ''}` });
    g.log.info(`${p.name} founded ${nc.name} at (${x},${y})`);
    g.giftLinks?.cityFounded(p, nc.name);
    return !left;
  }

  // ---------- recall ----------
  // force: a compulsory recall (Besiege Enemy's Fort to Rescue Ally's City), which Bolt the Door doesn't stop.
  recall(p, armyId, now, force = false){
    const a = this.list()[armyId], host = a?.stationedAt ? this.db.castles[a.stationedAt] : null;
    // (the lord whose city allied troops are stationed in can send them home: the Embassy's Send Back)
    if (!a || (a.playerId !== p.id && !(host && host.playerId === p.id))) return [-23, 'That army has already returned.'];
    if (a.direction === DIR.BACK) return [-14, 'That army is already on its way home.'];
    if (this.g.commission?.locked(a)) return [-14, 'Mercenaries on a commission quest can only be called back by giving up the quest (Quests, Commission).'];
    if (!force && a.bolted && a.direction === DIR.FORWARD) return [-14, 'Bolt the Door to Catch the Thief: these troops cannot be recalled until they finish the attack. Cicada Sheds Its Skin lifts it.'];
    // An army stationed in a city it is colonizing marches the whole way home (and the colonization fails if it
    // was the last one there; colonies.tick).
    if (a.direction === DIR.STAY){ const sentBack = !!host && a.playerId !== p.id; this.sendHome(a, now); return { army: a, sentBack, host }; }
    // Still in camp at home: it never left, so it is back at once, with the food for the camp time it didn't use.
    if (a.direction === DIR.FORWARD && (a.campUntil || 0) > now){
      const c = this.db.castles[a.castleId], left = Math.floor((a.campFood || 0) * (a.campUntil - now) / ((a.campUntil - a.startTime) || 1));
      if (c && left > 0){ c.res.food += left; this.g.pushResources(c); }
      delete a.campUntil; delete a.campFood;
      Object.assign(a, { direction: DIR.BACK, startTime: now, reachTime: now });
      return { army: a };
    }
    // (Since it left: an army that camped set out when its camp ended.)
    const gone = Math.max(1000, now - (a.campUntil || a.startTime));
    Object.assign(a, { direction: DIR.BACK, startTime: now, reachTime: now + this.homeMs(a, Math.min(gone, a.oneWay)) });
    return { army: a };
  }
  // ---------- allied troops in an ally's city ----------
  // The Embassy: "Level N Embassy allows N alliance troops to be garrisoned", and its "Allied Garrison Troops"
  // ("Allows troops of allied members to garrison your current city."). They stay until recalled or sent home, the
  // city feeding them meanwhile (Fox: live; the Embassy shows how long they have been there). They defend the city
  // with its own troops, and go home when their lord or the city's lord calls them back, the city changes hands,
  // or the two lords' alliance parts.
  guests(c){ return Object.values(this.list()).filter(a => a.direction === DIR.STAY && a.stationedAt === c.id); }
  guestsComing(c){ return Object.values(this.list()).filter(a => a.direction === DIR.FORWARD && a.mission === MISSION.SEND && a.playerId !== c.playerId && this.targetCity(a) === c); }
  cantStation(p, dc, self = null){
    const g = this.g, q = dc ? this.db.players[dc.playerId] : null;
    if (!dc || !q) return [-13, 'That city is gone.'];
    if (!g.alliances.same(p, q)) return [-13, "Reinforcements can go to your own cities and your alliance's: you and that lord aren't in the same alliance."];
    if (dc.allowAlliance === false) return [-13, `${q.name} doesn't allow allied troops in ${dc.name}.`];
    const L = g.logic.level(dc, 28);   // (the Embassy)
    if (!L) return [-13, `${dc.name} has no Embassy, so it can't host allied troops.`];
    const n = this.guests(dc).length + this.guestsComing(dc).filter(x => x !== self).length;
    if (n >= L) return [-13, `${dc.name}'s level ${L} Embassy can host ${L} allied ${L === 1 ? 'army' : 'armies'}, and that many are there or on their way.`];
    return null;
  }
  station(a, p, dc, host, here, report, now){
    const g = this.g;
    Object.assign(a, { direction: DIR.STAY, stationedAt: dc.id, startTime: now, reachTime: now });
    const what = Object.entries(a.carry || {}).filter(([, v]) => v > 0);
    g.security.activity({ type: 'reinforce', ids: [p.id, host.id], from: p.name, fromCity: this.db.castles[a.castleId]?.name, to: host.name, toCity: dc.name, toCityId: dc.id, at: here,
      troops: Object.fromEntries(Object.entries(a.troops || {}).filter(([, v]) => v > 0)), res: Object.fromEntries(what) }, now);
    if (what.length){ g.logic.settle(dc, host, now); for (const [k, v] of what) dc.res[k] += v; a.carry = {}; g.pushResources(dc); }
    const until = 'They stay until you call them back (the city feeds them meanwhile).';
    report(p, { type: REPORT_TYPE.OTHER, title: `Your troops are stationed in ${here}`, content: `Your troops arrived in ${dc.name} to help ${host.name} defend it. ${until}` });
    report(host, { type: REPORT_TYPE.OTHER, attack: false, title: `${p.name}'s troops arrived in ${dc.name}`, content: `${p.name}'s troops are stationed in ${dc.name} and will help defend it. You can send them home from the Embassy.` });
    g.pushFriends(host);
  }
  sendHome(a, now){
    delete a.colonyId; delete a.stationedAt; delete a.stationedTile; delete a.commissionId;
    Object.assign(a, { direction: DIR.BACK, startTime: now, reachTime: now + this.homeMs(a, a.oneWay) });
  }
  // ---------- a lord's troops stationed in his valley (1.34.0, rules.valleyGarrison) ----------
  // They stay until called back, their city feeding them (guestUpkeep), and defend the valley when it is attacked;
  // they go home when the valley is no longer his (checkGuests).
  holdsValley(p, tile){
    if (!p || !tile || tile.type === world.T.CASTLE || !tile.ownerCastle || this.g.rules.valleyGarrison?.enabled === false) return false;
    return this.db.castles[tile.ownerCastle]?.playerId === p.id;
  }
  valleyGuests(fieldId){ return Object.values(this.list()).filter(a => a.direction === DIR.STAY && a.stationedTile === fieldId); }
  stationValley(a, p, c, tile, here, report, now){
    Object.assign(a, { direction: DIR.STAY, stationedTile: tile.id, startTime: now, reachTime: now });
    report(p, { type: REPORT_TYPE.OTHER, title: `Your troops are stationed at ${here}`,
      content: `They will defend the valley until you call them back${c ? `; ${c.name} feeds them meanwhile` : ''}.` });
  }
  // The hero who leads a valley's stationed troops: the one with the highest total of politics, attack and
  // intelligence among their heroes (as a city's allied heroes are weighed).
  valleyDefender(guests, now = this.g.now()){
    const H = this.g.heroes; let best = null, top = -Infinity;
    for (const a of guests){ const gc = this.db.castles[a.castleId], h = gc && a.heroId ? H.find(gc, a.heroId) : null; if (!h) continue;
      const t = H.effective(h, 'pol', now) + H.effective(h, 'atk', now) + H.effective(h, 'int', now); if (t > top){ top = t; best = h; } }
    return best;
  }
  // Allied troops in cities gone or changed hands, or between lords no longer allied; and troops stationed in a valley
  // their lord no longer holds.
  checkGuests(now){
    const g = this.g;
    for (const a of Object.values(this.list())){
      if (a.direction === DIR.STAY && a.stationedTile != null){
        const owner = this.db.players[a.playerId];
        if (this.holdsValley(owner, world.tileAt(g.store, a.stationedTile))) continue;
        const where = this.placeName(a.stationedTile);
        this.sendHome(a, now);
        if (owner){ g.reports.add(owner, { type: REPORT_TYPE.OTHER, title: `Your troops are leaving ${where}`, content: 'That valley is no longer yours. They are heading home.' }); g.pushArmies(owner); }
        g.store.touch();
        continue;
      }
      if (a.direction !== DIR.STAY || !a.stationedAt) continue;
      const dc = this.db.castles[a.stationedAt], owner = this.db.players[a.playerId], host = dc ? this.db.players[dc.playerId] : null;
      if (dc && host && g.alliances.same(owner, host)) continue;
      this.sendHome(a, now);
      if (owner) g.reports.add(owner, { type: REPORT_TYPE.OTHER, title: `Your troops are leaving ${dc ? dc.name : 'their post'}`, content: 'They can no longer stay there. They are heading home.' });
      if (owner) g.pushArmies(owner);
      if (host) g.pushFriends(host);
      g.store.touch();
    }
  }
  // The hero who leads a city's defence (in attacks and suppression fights alike, and whom a scout finds there). A city
  // other than its lord's capital: the hero he made its Defender, or none (rules.cityDefenders, 1.19.0: Fox, Dec 19
  // 2026, "players will have to select a defender for each city"). The capital (and every city with cityDefenders
  // off), as live (Fox): the one with the highest total of politics, attack and intelligence (gear and item buffs
  // included) among the city's heroes at home and the heroes of allied armies stationed there; on a tie an official.
  defender(dc, guests = this.guests(dc), now = this.g.now()){
    const H = this.g.heroes;
    if (this.g.rules.cityDefenders !== false && H.capital(dc) !== dc) return H.cityDefender(dc);
    const home = H.list(dc).filter(h => [HERO_STATUS.CHIEF, HERO_STATUS.FREE, HERO_STATUS.GUARD].includes(h.status))
      .sort((x, y) => (y.status === HERO_STATUS.CHIEF) - (x.status === HERO_STATUS.CHIEF));
    const allied = guests.map(a => { const gc = this.db.castles[a.castleId]; return gc && a.heroId ? H.find(gc, a.heroId) : null; }).filter(Boolean);
    let best = null, top = -Infinity;
    for (const h of [...home, ...allied]){ const t = H.effective(h, 'pol', now) + H.effective(h, 'atk', now) + H.effective(h, 'int', now); if (t > top){ top = t; best = h; } }
    return best;
  }
  merged(troops, guests){ const m = { ...troops }; for (const a of guests) for (const [k, n] of Object.entries(a.troops)) m[k] = (m[k] || 0) + n; return m; }
  shareLosses(cityTroops, guests, left){
    const city = {}, total = this.merged(cityTroops, guests);
    for (const [k, all] of Object.entries(total)){
      const share = all > 0 ? (left[k] || 0) / all : 0;
      city[k] = Math.round((cityTroops[k] || 0) * share);
      for (const a of guests) if (a.troops[k]) a.troops[k] = Math.round(a.troops[k] * share);
    }
    return city;
  }
  upkeepOf(troops){ let f = 0; for (const t of Object.values(this.g.data.troops)) f += (troops[t.field] || 0) * t.upkeep; return f; }
  // What a city feeds of the allied troops staying in it with no time set.
  // The Rally Spot's "Open gate to fight": open, the city's troops come out to defend it; closed, only its defenses
  // fight. A city starts with it open (UNVERIFIED), and Broken Gates can hold it open or shut for an hour (charms.js).
  gateOpen(c, now = this.g.now()){
    const lock = c?.charms?.gateLock;
    if (lock && lock.until > now) return !!lock.open;
    return c?.goOut !== false;
  }
  // Troops a city feeds besides its own: allies stationed in it, and its own mercenaries camped for a commission quest
  // ("Troops cost normal upkeep of bidders").
  // (allies' troops count with the city's own of each type, CastleLogic.upkeep; the commission's camp on its own)
  // (1.34.0) and the city's own troops stationed in its lord's valleys.
  guestUpkeep(c){
    let f = this.g.commission?.upkeep(c) || 0;
    for (const a of Object.values(this.list())) if (a.direction === DIR.STAY && a.stationedTile != null && a.castleId === c.id) f += this.upkeepOf(a.troops || {});
    return f;
  }
  guestTroops(c){ const o = {}; for (const a of this.guests(c)) for (const [k, n] of Object.entries(a.troops || {})) o[k] = (o[k] || 0) + (n || 0); return o; }
  // Other lords' armies on their way to lord p's cities as reinforcements, or stationed in them (FriendArmysUpdate).
  friends(p){
    return Object.values(this.list()).filter(a => a.mission === MISSION.SEND && a.playerId !== p.id && (a.stationedAt ? this.db.castles[a.stationedAt]?.playerId === p.id : a.direction === DIR.FORWARD && this.targetCity(a)?.playerId === p.id))
      .map(a => this.bean(a));
  }
  // The way home takes ms, less with Cicada Sheds Its Skin (stratagems.js: 30% faster).
  homeMs(a, ms){ return a.fastHome ? Math.max(1000, Math.round(ms / (1 + (this.g.rules.stratagems?.cicadaSpeed ?? 0.3)))) : ms; }

  // ---------- arrival ----------
  // An army sent by Coordinated Attacks under No Report (sent with it, or the lord's as it is now: webauto.js).
  quiet(a, p){ return !!a.auto && !!(a.auto.noReport || this.g.autoNoReport?.(p)); }
  arrive(a, now){
    const g = this.g, p = this.db.players[a.playerId], c = this.db.castles[a.castleId];
    const hero = c ? g.heroes.find(c, a.heroId) : null;
    const tile = world.tileAt(g.store, a.target, now);
    const here = this.placeName(a.target), home = c ? this.placeName(c.fieldId) : '';
    // (an army sent by Coordinated Attacks, webauto.js, writes to the Automation tab, or nothing with No Report: sent
    // with it, or the lord's as it is now)
    const quiet = this.quiet(a, p);
    const report = (pl, r) => {
      if (pl === p && a.mission !== MISSION.OCCUPY && a.mission !== MISSION.COLONIZE && r?.title)
        g.journal?.add(p, a.auto ? 'auto' : 'army', `${r.title}${String(r.title).includes(here) ? '' : ` (${here})`}${c ? `, from ${c.name}` : ''}.`, c, now);
      if (a.auto && pl === p){ if (quiet) return null; r = { ...r, automation: true }; }
      return g.reports.add(pl, { startPos: home, targetPos: here, field: a.target, armyType: a.mission, ...r });
    };
    let stay = false;
    if (a.mission === MISSION.SCOUT) this.scout(a, p, c, hero, tile, report, now);
    else if (a.mission === MISSION.SEND && tile.type !== world.T.CASTLE){
      // (1.34.0) Reinforcements to a valley the lord holds stay there to defend it.
      if (this.holdsValley(p, tile)){ this.stationValley(a, p, c, tile, here, report, now); return; }
      report(p, { type: REPORT_TYPE.OTHER, title: `Reinforcements couldn't stay at ${here}`, content: 'That valley is no longer yours. Your troops are heading home.' });
      Object.assign(a, { direction: DIR.BACK, startTime: now, reachTime: now + this.homeMs(a, a.oneWay) });
      return;
    }
    else if (a.mission === MISSION.TRANS || a.mission === MISSION.SEND){
      const dest = this.db.castles[tile.castleId];
      if (dest && a.mission === MISSION.SEND && dest.playerId !== p.id){
        // Reinforcing a colonization: the troops (and what they carry) stay with the stationed army.
        if (g.colonies.reinforce(a, p, dest, now)){ if (g.rules.reports?.reinforcements !== false) report(p, { type: REPORT_TYPE.OTHER, title: `Reinforcements joined the colonizing army at ${here}`, content: '' }); return; }
        const host = this.db.players[dest.playerId], ally = g.alliances.same(p, host), frozen = g.security.frozenWhy(p, host, now);
        const why = frozen ? [-13, frozen] : ally ? this.cantStation(p, dest, a) : null;
        if (ally && !why){ this.station(a, p, dest, host, here, report, now); return; }
        report(p, { type: REPORT_TYPE.OTHER, title: `Reinforcements couldn't stay at ${here}`, content: why ? `${why[1]} Your troops are heading home.` : `The colonization of ${dest.name} is over. Your troops are heading home.` });
        Object.assign(a, { direction: DIR.BACK, startTime: now, reachTime: now + a.oneWay });
        return;
      }
      const owner = dest && dest.playerId !== p.id ? this.db.players[dest.playerId] : null;
      const frozen = owner ? g.security.frozenWhy(p, owner, now) : null;
      if (frozen){
        report(p, { type: REPORT_TYPE.OTHER, title: `Transport couldn't be delivered to ${here}`, content: `${frozen} Your transport is heading home with its load.` });
        Object.assign(a, { direction: DIR.BACK, startTime: now, reachTime: now + a.oneWay });
        return;
      }
      if (dest){
        g.logic.settle(dest, this.db.players[dest.playerId], now);
        if (owner) g.security.activity({ type: 'transport', ids: [p.id, owner.id], from: p.name, fromCity: c?.name, to: owner.name, toCity: dest.name, toCityId: dest.id, at: here,
          res: Object.fromEntries(Object.entries(a.carry || {}).filter(([, v]) => v > 0)) }, now);
        for (const [k, v] of Object.entries(a.carry || {})) dest.res[k] += v;
        const what = Object.entries(a.carry || {}).map(([k, v]) => `${v.toLocaleString('en-US')} ${k === 'wood' ? 'lumber' : k}`).join(', ') || 'no resources';
        if (a.mission === MISSION.SEND && dest.playerId === p.id){
          for (const [k, n] of Object.entries(a.troops)) dest.troops[k] = addTroops(dest.troops[k], n);
          a.troops = {}; stay = true;
          // The hero moves into the city's Feasting Hall when it has a free seat (Fox); otherwise he rides home. A King
          // or Queen needs no seat, so always moves (Fox).
          let moved = false;
          if (hero && c && dest !== c && (hero.king || g.heroes.vacancies(dest) > 0)){
            c.heroes = g.heroes.list(c).filter(h => h !== hero); g.heroes.list(dest).push(hero);
            hero.status = HERO_STATUS.FREE; a.heroId = 0; moved = true; g.hh?.track(hero, dest);   // (1.19.5: a historic hero's record moves with him)
            g.pushHero(c, hero, 1); g.pushHero(dest, hero, 0);
          }
          if (g.rules.reports?.reinforcements !== false) report(p, { type: REPORT_TYPE.OTHER, title: `Reinforcements reached ${here}`,
            content: hero ? (moved ? `${hero.name} has joined ${dest.name}.` : `${dest.name}'s Feasting Hall has no free seat, so ${hero.name} is heading home.`) : '' });
        } else report(p, { type: REPORT_TYPE.TRADE, title: `Transport delivered ${what} to ${here}`, content: '' });
        if (dest.playerId !== p.id) report(this.db.players[dest.playerId], { type: REPORT_TYPE.TRADE, attack: false, title: `${p.name} delivered ${what} to ${dest.name}`, content: '' });
        a.carry = {};
        g.pushResources(dest); g.pushTroops(dest);
      }
    } else if (a.mission === MISSION.OCCUPY || a.mission === MISSION.COLONIZE) stay = this.attack(a, p, c, hero, tile, report, now);
    else if (a.mission === MISSION.CONSTRUCT) stay = this.construct(a, p, c, tile, report, now);
    else if (a.mission === MISSION.ANTI_COLONIAL) stay = g.commission.arrive(a, p, report, now);
    if (stay === 'parked') return;   // stationed in a city it is colonizing (colonies.js)
    // Head home (or end the march if everyone stayed).
    const anyone = Object.values(a.troops).some(n => n > 0) || (hero && hero.status === HERO_STATUS.SENT);
    if (stay && !anyone){ delete this.list()[a.id]; if (hero) hero.status = HERO_STATUS.FREE; return; }
    // Live (Fox): only a won attack marches home with its loot; after a lost one the hero (and any troops left) are
    // back in the city at once.
    if (a.lost){ const back = this.home(a); if (back) g.pushTroops(back.c); return; }
    delete a.bolted;
    Object.assign(a, { direction: DIR.BACK, startTime: now, reachTime: now + this.homeMs(a, a.oneWay) });
  }

  // ---------- scouting ----------
  // How much a lord sees at another lord's city (rules.scouting.lordReveal): the full report when his Informatics (as
  // it counts in city c, the one the Scouts came from) is at least the other lord's (as it counts in his city dc), one
  // level less for each level below, and at least the lowest (the resources).
  lordDetail(p, c, dp, dc){
    const L = this.g.logic, top = Math.max(0, ...Object.values(this.lordReveal()));
    return Math.max(0, top + Math.min(0, L.techLevel(p, TECH.INFORMATICS, c) - L.techLevel(dp, TECH.INFORMATICS, dc)));
  }
  lordReveal(){ const s = this.g.rules.scouting || {}; return s.lordReveal || s.cityReveal || s.reveal || {}; }
  // The Informatics a lord's level counts as against NPC cities, Historic Cities and valleys
  // (rules.scouting.informaticsAs).
  wildInformatics(p, c = null){
    const inf = this.g.logic.techLevel(p, TECH.INFORMATICS, c);
    return this.g.rules.scouting?.informaticsAs?.[inf] ?? inf;
  }
  // Extra detail for sending more Scouts to an NPC or Historic City (rules.scouting.scoutTiers).
  scoutBonus(scouts){
    let b = 0;
    for (const [n, x] of this.g.rules.scouting?.scoutTiers || []) if (scouts >= n) b = Math.max(b, x);
    return b;
  }
  // Exact numbers need a big enough party: rules.scouting.scoutsPerLevel Scouts per level of the target.
  scoutsEnough(scouts, level){ return scouts >= (this.g.rules.scouting?.scoutsPerLevel ?? 0) * Math.max(1, level || 1); }
  scoutWord(n){
    for (const [upTo, word] of this.g.rules.scouting?.words || []) if (upTo == null || n <= upTo) return word;
    return n;
  }
  // What the scouts bring back at detail level d. place: { troops, forts, res, survey, hero, buildings, techs }.
  // reveal: the level each part shows at (rules.scouting.reveal; cityReveal for NPC and Historic Cities, lordReveal for lords). gold
  // comes with the resources and the resource fields (buildings 4-7) with the other buildings unless reveal
  // lists them. Without `exact` (too few Scouts) amounts stay words however high d is. null: nothing seen.
  scoutView(d, place, exact = true, reveal = this.g.rules.scouting?.reveal || {}){
    const r = reveal, at = k => r[k] != null && d >= r[k];
    const words = o => Object.fromEntries(Object.entries(o).map(([t, n]) => [t, this.scoutWord(n)]));
    const s = {};
    if (place.troops){ if (at('troops') && exact) s.troops = place.troops; else if (at('troopWords') || at('troops')) s.troops = words(place.troops); }
    if (place.forts){ if (at('forts') && exact) s.forts = place.forts; else if (at('fortWords') || at('forts')) s.forts = words(place.forts); }
    if (at('resources') && place.res) s.resource = place.res;
    if (place.res && (r.gold != null ? at('gold') : at('resources'))) s.gold = place.res.gold || 0;
    if (at('survey') && place.survey){ s.population = place.survey.population; s.support = place.survey.support; }
    if (at('hero') && place.hero) s.hero = place.hero;
    if (place.buildings){
      const field = b => b.type >= 4 && b.type <= 7 && r.fields != null;
      const seen = place.buildings.filter(b => field(b) ? at('fields') : at('buildings'));
      if (seen.length) s.buildings = seen;
    }
    if (at('techs') && place.techs) s.techs = place.techs;
    return Object.keys(s).length ? s : null;
  }
  scout(a, p, c, hero, tile, report, now){
    const g = this.g, cfg = g.rules.scouting || {}, here = this.placeName(a.target);
    let view, outcome, battle = null;
    if (tile.type === world.T.CASTLE){
      const dc = this.db.castles[tile.castleId], dp = dc && this.db.players[dc.playerId];
      if (!dc || !dp) return;
      g.logic.settle(dc, dp, now);
      // Scouts against Scouts. With none at home the city's army catches them, and loses (as on valleys). With the gates
      // closed the city's scouts stay in (the Age I guide: "Defendin' cities scouts (with open gates, ofc) will take
      // the initiative and attack enemy scouts invadin' them").
      const theirs = this.gateOpen(dc, now) ? dc.troops.scouter || 0 : 0, ours = a.troops.scouter || 0, mayor = g.heroes.official(dc, 'scientist');   // (the lord's Scientist)
      const strength = (n, pl, h, city) => n * (1 + g.logic.techLevel(pl, TECH.INFORMATICS, city) * (cfg.perInformatics ?? 0.1)) * (1 + (h ? g.heroes.effective(h, 'int', now) : 0) * (cfg.perIntelligence ?? 0.01));
      const atk = strength(ours, p, hero, c), def = strength(theirs, dp, mayor, dc);
      if (!theirs){ outcome = { isAttack: true, isFound: false, isSuccess: true }; battle = { unNomal: 'No defending troops found.', back: [{ typeId: 4, remain: ours }] }; }
      else if (atk > def){
        a.troops.scouter = Math.max(1, Math.round(ours * (1 - def / atk)));
        dc.troops.scouter = 0; g.pushTroops(dc);
        outcome = { isAttack: true, isFound: true, isSuccess: true };
      } else {
        a.troops.scouter = 0;
        dc.troops.scouter = Math.max(0, theirs - Math.round(theirs * atk / def)); g.pushTroops(dc);
        outcome = { isAttack: true, isFound: true, isSuccess: false };
      }
      const won = outcome.isSuccess;
      view = won ? this.scoutView(this.lordDetail(p, c, dp, dc), this.cityPlace(dc, dp, now),
        this.scoutsEnough(a.troops.scouter || 0, g.logic.townHall(dc)), this.lordReveal()) : null;
      report(dp, { type: REPORT_TYPE.SCOUT, attack: false, title: won ? `${p.name} scouted ${dc.name}` : `You drove off ${p.name}'s Scouts at ${dc.name}`,
        content: theirs ? scoutXml(null, { isAttack: false, isSuccess: won }) : '' });
    } else {
      // Valleys, NPC and Historic Cities: the Scouts always get in (live: one Scout at a level 4 lake "won the fight").
      // Live (Fox's reports, Oct 2026): an NPC city also shows its hero, population, loyalty and buildings; a
      // valley its hero.
      const st = g.npc.state(this.db, tile, now), npcCity = tile.type === world.T.NPC;
      // (an ordinary NPC hero is shown without a portrait in a scout report, as live: heroUrl="")
      const plainHero = h => (h ? { name: h.name, level: h.level } : null);
      // (1.40.2: a lord's valley has no hero or garrison of its own, npc.state)
      const defender = npcCity ? g.hh.asRuler(tile.id, st.ruler) || (!tile.historic ? g.hh.defender(tile.id, now) || plainHero(g.npc.hero(tile, now)) : null) : st.owned ? null : plainHero(g.npc.hero(tile, now));
      // Live (Informatics 7, one Scout): an NPC city compares against its level; a Historic City against its own.
      const scouts = a.troops.scouter || 0, level = npcCity ? (tile.historic ? tile.historic.level : g.npc.techLevel(tile)) : tile.level || 0;
      const d = this.wildInformatics(p, c) - level + (npcCity ? this.scoutBonus(scouts) : 0);
      // Live, a troop type the place has lost entirely still shows, at 0 (a level 10 desert: "w:0 ... sw:0"),
      // and a valley's report has no defenses or stores.
      // (1.34.0) A lord's troops stationed in his valley are what the Scouts find there, and their hero.
      const vgs = npcCity ? [] : this.valleyGuests(tile.id), shown = vgs.length ? this.valleyDefender(vgs, now) : defender;
      const all = vgs.length ? this.merged({}, vgs) : st.owned ? {} : { ...Object.fromEntries(Object.keys(g.npc.full(tile, now).troops || {}).map(k => [k, 0])), ...st.troops };
      view = this.scoutView(d, { troops: this.byType(all, true), forts: npcCity ? this.fortsByType(st.forts) : null, res: npcCity ? st.res : null,
        hero: shown ? { name: shown.name, level: shown.level, face: shown.face } : null,
        survey: npcCity ? { ...g.npc.survey(tile), support: Math.floor(st.loyalty ?? g.npc.survey(tile).support) } : null, buildings: npcCity ? g.npc.buildings(tile) : null },
        this.scoutsEnough(scouts, level), npcCity ? cfg.cityReveal || cfg.reveal : cfg.reveal);
      // Live: isFound is true at NPC and Historic Cities, false at valleys.
      outcome = { isAttack: true, isFound: npcCity, isSuccess: true };
      // Live: an NPC city's report says "No defending troops found." and lists the Scouts coming back; a valley's
      // has an empty battleInfo.
      battle = npcCity ? { unNomal: 'No defending troops found.', back: [{ typeId: 4, remain: scouts }] } : {};
    }
    // Live title "Scout Reports" (Fox's reports, Oct 2026).
    report(p, { type: REPORT_TYPE.SCOUT, title: outcome.isSuccess ? 'Scout Reports' : `Your Scouts were caught at ${here}`, content: scoutXml(view, outcome, battle) });
    if (!outcome.isSuccess) return;
    g.effort.note(p, 'scout');
    g.quests.flag(p, VALLEY_RES[tile.type] || tile.type === world.T.FLAT ? 'scoutValley' : 'scoutCity');
    if (tile.historic) g.quests.flag(p, `scoutHC${tile.historic.level}`);
    if (tile.id === world.idOf(0, 0)) g.quests.flag(p, 'scoutCapital');
  }

  // What a scout (or Ears and Eyes in Enemy's City) finds in a lord's city. The city's own stratagems can make its
  // troops and resources look bigger or smaller (stratagems.js).
  cityPlace(dc, dp, now = this.g.now()){
    const g = this.g, mayor = this.defender(dc, undefined, now), S = g.stratagems;
    return { troops: this.byType(S.shownTroops(dc, now)), forts: this.fortsByType(dc.forts), res: S.shownRes(dc, now),
      survey: { population: Math.floor(dc.pop), support: Math.round(dc.loyalty ?? (100 - dc.taxRate)) }, hero: mayor ? { name: mayor.name, level: mayor.level, face: mayor.face } : null,
      buildings: this.buildingSummary(dc), techs: Object.keys(dp.techs || {}).map(t => ({ type: Number(t), level: this.g.logic.techLevel(dp, Number(t), dc) })).filter(x => x.level > 0) };   // (as they count in that city: its Academy)
  }
  // The attacker's battle bonuses. The star set life bonus counts against NPC cities and Historic Cities (and
  // valleys too if rules.starSetLife.valleys).
  attackMods(p, hero, troops, tile, c = null){
    const g = this.g, ssl = g.rules.starSetLife;
    const vsNpc = tile.type === world.T.NPC || (!!ssl?.valleys && tile.type !== world.T.CASTLE);
    const life = hero && vsNpc ? g.equipment.setLife(p, hero) : 0;
    return g.combat.mods(g.logic, p, hero, troops, { side: 'attack', life, city: c });
  }
  // The defenders' life bonus from their lord's star set (rules.starSetLife.defence).
  defenceLife(dp, hero){ return dp && this.g.rules.starSetLife?.defence ? this.g.equipment.setLife(dp, hero) : 0; }
  attack(a, p, c, hero, tile, report, now){
    const g = this.g;
    // A Colonize march checks again on arrival: the city may have been colonized, or the lord's limit reached.
    const colonize = a.mission === MISSION.COLONIZE;
    if (colonize){
      const bad = p && c ? g.colonies.cantColonize(p, c, tile, now, a) : [-1, 'The city the army came from is gone.'];
      if (bad){ if (p) report(p, { type: REPORT_TYPE.OTHER, title: `Colonization of ${this.placeName(a.target)} called off`, content: `${bad[1]} Your army is heading home.` }); return false; }
    }
    // The target became one of the lord's own (an earlier wave conquered it, or took the valley): the army lands
    // without a fight and is recalled home (Fox), with no report (Fox, Nov 30 2026: "we don't need recall reports to
    // be generated at all").
    const ownCity = tile.type === world.T.CASTLE && this.db.castles[tile.castleId]?.playerId === p?.id;
    const ownField = tile.type !== world.T.CASTLE && tile.ownerCastle && this.db.castles[tile.ownerCastle]?.playerId === p?.id;
    if (p && (ownCity || ownField)) return false;
    // A war may have ended (or a Truce begun) while the army marched.
    if (!colonize && tile.type === world.T.CASTLE && p){
      const tc = this.db.castles[tile.castleId], bad = tc && g.war.cantAttack(p, tc, now, { suppress: !!g.colonies.rising(p, tc) });
      if (bad){ report(p, { type: REPORT_TYPE.OTHER, title: `Attack on ${this.placeName(a.target)} called off`, content: `${bad[1]} Your army is heading home.` }); return false; }
    }
    // (a valley another lord holds: rules.war.valleys)
    if (!colonize && tile.type !== world.T.CASTLE && tile.ownerCastle && p && g.rules.war?.valleys !== false){
      const oc = this.db.castles[tile.ownerCastle], bad = oc && oc.playerId !== p.id && g.war.cantAttack(p, oc, now, { noWar: g.rules.war?.valleyWar === false });
      if (bad){ report(p, { type: REPORT_TYPE.OTHER, title: `Attack on ${this.placeName(a.target)} called off`, content: `${bad[1]} Your army is heading home.` }); return false; }
    }
    const attacker = { troops: a.troops, mods: this.attackMods(p, hero, a.troops, tile, c) };
    let defender, defName, dc = null, dp = null, npcState = null, defHero = null, defHeroObj = null, hhDef = null, npcHero = null, rising = null, guests = [], shut = false;
    if (tile.type === world.T.CASTLE){
      dc = this.db.castles[tile.castleId]; dp = dc && this.db.players[dc.playerId];
      if (!dc) return;
      g.logic.settle(dc, dp, now);
      // Allied troops stationed in the city fight alongside its own, led by the strongest hero among them all.
      // With the gates closed (the Rally Spot's "Open gate to fight" off) they all stay inside: only the defenses fight.
      shut = !this.gateOpen(dc, now);
      guests = shut ? [] : this.guests(dc);
      defHero = defHeroObj = this.defender(dc, guests, now);
      const defTroops = shut ? {} : guests.length ? this.merged(dc.troops, guests) : dc.troops;
      defender = { troops: defTroops, forts: dc.forts, mods: g.combat.mods(g.logic, dp, defHero, defTroops, { side: 'defence', city: dc, walls: g.logic.level(dc, TYPE.WALLS), life: this.defenceLife(dp, defHero) }) };
      defName = dp.name;
      // An attack on an uprising colony of this lord's suppresses the uprising when it wins.
      rising = g.colonies.rising(p, dc);
    } else {
      npcState = g.npc.state(this.db, tile, now);
      // A historic hero waiting in an NPC city leads its defence instead of the NPC's ordinary hero.
      hhDef = tile.type === world.T.NPC && !tile.historic ? g.hh.defender(tile.id, now) : null;
      // (a Historic City's ruling hero, rules.historic.rulers, under his own name and portrait)
      const ruler = g.hh.asRuler(tile.id, npcState.ruler) || hhDef;
      // The NPC city's own hero (live: "Aaron (Level 3)").
      npcHero = !ruler && tile.type === world.T.NPC ? g.npc.hero(tile, now) : null;
      defender = { troops: npcState.troops, forts: npcState.forts, mods: tile.type === world.T.NPC ? g.npc.mods(tile, g.data.techs, ruler, npcState.troops) : {} };
      if (ruler) defHero = { name: ruler.name, level: ruler.level, face: ruler.face };
      else if (npcHero) defHero = npcHero;
      // Live (Fox's Basilisk reports, Oct 29 2026): the barbarians' side has no lord's name ("Defender (Enemy's Side)
      // Defeat").
      defName = tile.ownerCastle ? (this.db.players[this.db.castles[tile.ownerCastle]?.playerId]?.name || '') : '';
    }
    // (1.34.0) A lord's troops stationed in his valley defend it, in place of the valley's own garrison
    // (rules.valleyGarrison), led by the best of their heroes, with his research.
    const vg = tile.type !== world.T.CASTLE && !colonize ? this.valleyGuests(tile.id) : [];
    let vc = null, vp = null, vgBefore = null, vAll = null;
    if (vg.length){
      vc = this.db.castles[tile.ownerCastle]; vp = vc && this.db.players[vc.playerId];
      vAll = this.merged({}, vg); vgBefore = vg.map(x => ({ ...x.troops }));
      defHero = defHeroObj = this.valleyDefender(vg, now); npcHero = null; hhDef = null;
      defender = { troops: vAll, forts: {}, mods: g.combat.mods(g.logic, vp, defHeroObj, vAll, { side: 'defence', city: vc, walls: 0, life: this.defenceLife(vp, defHeroObj) }) };
    }
    const before = { ...a.troops };
    const r = g.combat.fight(attacker, defender);
    g.effort.kills(p, r.def); if (dp) g.effort.kills(dp, r.att); if (vp) g.effort.kills(vp, r.att);   // (achievements)
    a.troops = r.attLeft;
    // Penicillin: 30% of the troops lost in battle survive.
    this.relive(p, before, a.troops, now);
    // The survivors are shared out: each kind loses the same share in the city and in every allied army.
    const cityLeft = dc && shut ? dc.troops : dc && guests.length ? this.shareLosses(dc.troops, guests, r.defLeft) : r.defLeft;
    const defBefore = dc ? { ...dc.troops } : null;
    if (dc) this.relive(dp, { ...dc.troops }, cityLeft, now);
    // Wounded: a share of each side's losses waits in its own city (the attacker's home city); between two lords,
    // each side's own share (rules.wounded.lords).
    const lostOf = (was, now) => Object.fromEntries(Object.entries(was).map(([k, n]) => [k, n - (now[k] || 0)]).filter(([, n]) => n > 0));
    const lords = !!(p && dp), attBase = this.woundBase(lords, 'attack'), defBase = this.woundBase(lords, 'defence');
    const attHeal = c ? this.wound(c, p, lostOf(before, a.troops), now, attBase) : null;
    const defHeal = dc ? this.wound(dc, dp, lostOf(defBefore, cityLeft), now, defBase) : null;
    // (a valley's stationed troops: the losses shared among their armies, Penicillin on the whole; the wounded, as
    // between lords, wait in each army's own city)
    let vLost = null;
    if (vg.length){
      const vLeft = { ...r.defLeft }; this.relive(vp, vAll, vLeft, now); this.shareLosses({}, vg, vLeft); vLost = lostOf(vAll, vLeft);
      vg.forEach((x, i) => { const hc = this.db.castles[x.castleId]; if (hc) this.wound(hc, vp, lostOf(vgBefore[i], x.troops), now, this.woundBase(true, 'defence')); });
    }
    const xp = r.expAttacker;
    if (hero) g.heroes.gainExp(hero, xp);
    if (defHeroObj && r.expDefender) g.heroes.gainExp(defHeroObj, r.expDefender);
    // Apply losses to the defender.
    const fortsAfter = { ...(defender.forts || {}) };
    for (const [k, n] of Object.entries(r.fortsUsed)) fortsAfter[k] = Math.max(0, (fortsAfter[k] || 0) - n);
    if (defender.forts?.arrowTower) fortsAfter.arrowTower = r.towersLeft;
    // No Capture is for battles against the game only (Fox): a lord's city, or a valley or flat a lord holds, is
    // fought for as usual.
    const noCap = !!a.noCapture && !dc && !tile.ownerCastle;
    // Coordinated Attacks (automation) leave a valley or NPC city they beat as No Capture does: troops and defenses
    // full again for the next wave (Fox, Nov 29 2026). Its goods are not, either way (Fox, Dec 3 2026: "when
    // autofarming NPC cities, the troops should respawn instantly, but the resources should not"; "regardless of
    // method, it should always take 1 hour for the resources in an npc city to fully regenerate"): what was looted
    // grows back over rules.npcRecoverHours, as after any attack. They still take a valley (given up at once with Auto
    // Abandon Valley); an NPC city's loyalty doesn't fall, so it's never taken and its hero never captured (1.9.3).
    const refresh = (noCap || !!a.auto) && !dc && !tile.ownerCastle;
    // Loot and valley capture.
    let loot = null, captured = false, full = 0;
    if (r.attackerWon){
      const cap = this.load(a.troops, p, c);
      if (dc && (colonize || rising)){
        // Colonizing and suppressing take nothing.
      } else if (dc){
        const pstep = g.rules.privateeringStep;
        const priv = pstep ? Math.pow(pstep, g.logic.techLevel(p, TECH.PRIVATEERING, c)) : Math.max(0, 1 - g.logic.techEffect(p, TECH.PRIVATEERING, c) / 100);
        // Each resource keeps its share of the Warehouse (the Store Percents), less what Privateering gets past.
        loot = this.take(dc.res, cap, k => Math.max(0, dc.res[k] - g.logic.protectedOf(dc, dp, k) * priv * g.stratagems.warehouseShare(dc, now)));   // (Loot a Burning House halves it)
      } else if (npcState.res){
        loot = this.take(npcState.res, cap, k => npcState.res[k]);
      } else if (VALLEY_RES[tile.type] || tile.type === world.T.FLAT){
        captured = noCap ? false : this.capture(c, tile, now);
        // (a lord who holds all the valleys his title allows wins the battle but not the valley; the report says so)
        if (!captured && !noCap && !a.auto?.abandon && VALLEY_RES[tile.type] && this.valleysHeld(p) >= this.valleyCap(p)) full = this.valleyCap(p);
        // Coordinated Attacks' Auto Abandon Valley: the valley is given up as soon as it's taken.
        if (captured && a.auto?.abandon){ const gu = this.giveUp(c, tile.id); if (!Array.isArray(gu)){ g.push(c.playerId, 'server.CastleFieldUpdate', { castleId: c.id, updateType: 1, bean: gu.bean }); g.pushResources(c); } }
      }
      if (loot) a.loot = loot;
    }
    // Treasure (rules.battleDrops, Fox's drop table): medals, gear materials, gems and scripts from NPC cities,
    // Historic Cities and valleys, amulets and teleporters from lords' cities.
    // (Coordinated Attacks find less: rules.automation.dropShare of what a lord's own attack would)
    // (1.34.0) In a battle between lords, at his city or at troops stationed in his valley, each side's by what it
    // destroyed, win or lose (pvpTreasure); the defender's goes to the lord whose city or valley it is.
    const lord2 = dp || vp;
    const found = this.autoShare(a, lord2 ? this.pvpTreasure(p, r.def) : this.battleTreasure(p, tile, dc, r, now));
    const defFound = lord2 ? this.pvpTreasure(lord2, r.att) : [];
    if (defFound.length){ for (const f of defFound) g.items.add(lord2, f.id, f.n); g.pushItems(lord2, defFound.map(f => f.id)); }
    // The winter holiday event (winterEvent.js; Fox, Dec 17 2026: "every single attack hit to have a 0.1% chance to
    // drop the relic of krampus item"): a Relic of the Krampus, found with the treasure, won or lost. (Halved for a
    // Coordinated Attack, as every drop is.)
    { const relic = g.winterEvent?.drop(now); if (relic) found.push(...this.autoShare(a, [relic])); }
    if (found.length){ for (const f of found) g.items.add(p, f.id, f.n); g.pushItems(p, found.map(f => f.id)); }
    if (dc) this.repairForts(dp, defender.forts, fortsAfter, dc);
    if (!dc && tile.type === world.T.NPC) Object.assign(fortsAfter, g.npc.repair(tile, defender.forts || {}, fortsAfter));
    // City loyalty (rules.npcConquest): a won attack on an NPC or Historic City lowers it; at 0 the city is
    // conquered. Not a Coordinated Attack's (Fox, Dec 5 2026: "You shouldn't be able to conquer a city using the
    // automated attacking. Nor should you be able to capture a hero. Nor should the loyalty of NPC cities fall. This is
    // slightly different than the no capture button"): the city's loyalty stays as it is.
    const here = this.placeName(a.target);
    let conquest = null;
    if (r.attackerWon && !dc && tile.type === world.T.NPC && g.rules.npcConquest?.enabled !== false && !a.auto){
      const before = npcState.loyalty ?? g.npc.topLoyalty(tile), drop = this.loyaltyDrop(before, r.round);
      npcState.loyalty = Math.max(0, before - drop);
      conquest = { drop, loyalty: Math.floor(npcState.loyalty) };
      // No Capture: at 0 the city isn't taken; its hero is the attacking city's prisoner, and it starts afresh.
      if (npcState.loyalty < 1 && noCap) conquest.freed = this.zeroNoCapture(p, c, tile, npcHero, now);
      else if (npcState.loyalty < 1){   // (the report shows the whole points: 0.4 is "loyalty 0")
        const why = this.cantConquer(p, tile);
        if (why){
          conquest.problem = why;
          // A lord who can't take it (no room for another city) captures a historic hero waiting there as No Capture
          // would (1.22.0; Fox, Dec 24 2026: "Just hitting the city normally and getting the loyalty to 0 should capture
          // the hero. This way people with max city slots don't have to drop a city"), but not the city's own hero, who
          // stays for whoever takes it (1.34.2; Fox, Dec 28 2026: "the hero should only be captured if it is a historical
          // hero"). Not a Historic City's ruler: he goes with the city. The city then stays as the battle left it,
          // loyalty 0, its troops and defenses as they are, recovering as after any attack (1.34.1; Fox, Dec 28 2026: "NPC
          // cities that cannot be captured due to title/city limit should stay at 0 loyalty and not reset loyalty or
          // troop count"), so a lord with room can take it.
          if (!tile.historic && g.rules.npcConquest?.captureWhenFull !== false){ conquest.freed = this.zeroNoCapture(p, c, tile, null, now); conquest.stay = true; }
        }
        else conquest.city = this.conquer(a, p, c, hero, tile, npcState, fortsAfter, npcHero, now);
      }
    }
    if (dc){ dc.troops = cityLeft; dc.forts = fortsAfter; g.pushTroops(dc); g.pushResources(dc); g.push(dp.id, 'server.FortificationsUpdate', { castleId: dc.id, fortification: g.beans.forts(dc) }); }
    // (No Capture: troops and defenses full again for the next wave, its loyalty as the attack left it; at 0, those and
    // its loyalty afresh. Its goods as looted, growing back over rules.npcRecoverHours.)
    else if ((refresh || (conquest?.freed && !conquest.stay)) && r.attackerWon && !conquest?.city){
      const f = g.npc.full(tile, now), kept = npcState.res || f.res;
      if (conquest?.freed) g.npc.save(this.db, tile, { troops: f.troops, forts: f.forts, res: kept, ruler: f.ruler, loyalty: g.npc.topLoyalty(tile) }, now);
      else g.npc.save(this.db, tile, { ...npcState, troops: f.troops, forts: f.forts, res: kept }, now);
    }
    else if (!conquest?.city && !vg.length){ npcState.troops = r.defLeft; npcState.forts = fortsAfter; g.npc.save(this.db, tile, npcState, now); }   // (a valley's garrison didn't fight its lord's troops)   // (a valley's garrison didn't fight its lord's troops)
    // A city a lord holds (Fox: his Historic City; since 1.7.0 any city, rules.npcConquest.lordsCities): won attacks
    // lower its loyalty, and at 0 it is taken; every hero still in it becomes the new lord's prisoner.
    const anyCity = (g.rules.npcConquest?.lordsCities ?? 'all') === 'all';
    if (r.attackerWon && dc && (anyCity || (dc.powerLevel ?? 4) !== 4) && !colonize && !rising && g.rules.npcConquest?.lords !== false){
      // (live's way, rules.npcConquest.lordsLoyalty: 5 loyalty and 5 grievance a win down to 15, then 1 grievance a win)
      const before = dc.loyalty ?? (100 - dc.taxRate), L = g.rules.npcConquest?.lordsLoyalty;
      const drop = L ? (before >= (L.atLeast ?? 15) ? Math.min(before, L.drop ?? 5) : 0) : this.loyaltyDrop(before, r.round);
      const grief = L ? (drop > 0 ? (L.grievance ?? 5) : (L.after ?? 1)) : drop;
      dc.loyalty = Math.max(0, before - drop); dc.complaint = Math.min(100, (dc.complaint || 0) + grief);   // (grievance tops out at 100, as loyalty: Fox, Dec 20 2026)
      conquest = { drop, complaint: grief, loyalty: Math.floor(dc.loyalty) };
      if (dc.loyalty < 1){
        const why = this.cantTakeCity(p, dp, dc);
        if (why) conquest.problem = why;
        else conquest.city = this.takeCity(a, p, c, hero, dc, dp, now);
      }
      if (!conquest.city) g.pushResources(dc);
    }
    // An attacking hero whose loyalty is 0 is captured by the lord's city that beats it (Fox), if its Feasting Hall
    // can hold him (heroes.canHold). Its lord counts it lost (captives.js).
    let heroSeized = false;
    if (dc && !r.attackerWon && hero && c && hero.bound == null && (hero.loyalty ?? g.rules.heroStartLoyalty ?? 70) <= 0 && g.heroes.canHold(dc)){
      g.captives.capture(hero, c, dc, p, now); a.heroId = 0; heroSeized = true; g.effort.note(dp, 'captive');
      g.log.info(`${dp.name}'s ${dc.name} captured ${p.name}'s hero ${hero.name}`);
    }
    const won = conquest?.city;
    // Colonies: a won Colonize attack starts the Colonization Period and the army stays in the city; a won attack
    // on an uprising colony ends the uprising (battle report: isColonial with the period's times, isUprising).
    let colony = null, parked = false;
    if (colonize && r.attackerWon){
      const rec = g.colonies.begin(a, p, c, dc, now);
      colony = { isColonial: true, colonialStartTime: stamp(rec.startTime), colonialEndTime: stamp(rec.endTime) }; parked = true;
    } else if (rising && r.attackerWon){ g.colonies.suppressed(rising, now); colony = { isUprising: true }; }
    const units = list => list.map(u => ({ typeId: u.typeId, count: u.count, lose: u.lose }));
    // After a conquest the army stays in its new city, so no troops come home (BattleReportDetail).
    const back = won || parked ? null : { hero, seized: heroSeized, units: Object.entries(before).map(([f, n]) => ({ typeId: this.typeOf(f), preCount: n, remain: a.troops[f] || 0 })), loot };
    const body = { round: r.round, heroExp: hero ? xp : undefined,
      // (live, a battle at an NPC city has no "Castle: ..." line on either side: the first line names both places)
      attacker: { king: p.name, hero, pos: dc ? this.placeName(a.from) : undefined, units: units(r.att) },
      defender: { king: defName, hero: defHero, pos: dc ? here : undefined, units: units(r.def) }, loot, back, conquest, colony,
      problem: full ? `You already hold ${full.toLocaleString('en-US')} valleys, the most your title allows, so this one wasn't taken.` : undefined };
    const verb = won ? `conquered ${here}` : parked ? `began colonizing ${here}` : colony ? `suppressed the uprising at ${here}` : captured ? `took ${here}` : r.attackerWon ? `won at ${here}` : `was beaten at ${here}`;
    // Honor, in battles between lords: each side's own (combat.honor; live reports carry it as honor="...").
    // (A colonization attack gives no honor either way: live's reports carry honor="0", won or lost (Fox's CC2
    // recordings, Nov 2026; the defender's side UNVERIFIED).)
    const hon = p && lord2 ? (colonize ? { att: 0, def: 0 } : this.honor(p, lord2, r.def, r.att, r.attackerWon)) : null;
    // Prestige: a won attack on an NPC city, Historic City or valley earns it (live: prestige="106"); the loser of a
    // battle pays the prestige his lost troops earned when trained.
    // (Fox, Nov 24 2026: a lord's prestige went to 0 taking Washington D.C. Each lost wave charged every troop the
    // battle knocked down, also those Penicillin saved and the wounded who come back healed, and the same troops
    // were charged again at the next wave; and a city's lord paid for his allies' troops. Only the lord's own
    // troops that are gone for good count now.)
    const prestige = p && r.attackerWon && !lord2 ? this.battlePrestige(p, r.att, r.def) : 0;
    const pLoss = r.attackerWon ? 0 : this.lostPrestige(p, this.dead(lostOf(before, a.troops), p, c, now, attBase));
    const dLoss = dp && r.attackerWon ? this.lostPrestige(dp, this.dead(lostOf(defBefore, cityLeft), dp, dc, now, defBase)) : 0;
    if (p && (prestige || pLoss)){ p.prestige = Math.max(0, (p.prestige || 0) + prestige - pLoss); g.pushPlayerInfo(p); }
    if (dp && dLoss){ dp.prestige = Math.max(0, (dp.prestige || 0) - dLoss); g.pushPlayerInfo(dp); }
    { const vLoss = vp && r.attackerWon ? this.lostPrestige(vp, this.dead(vLost, vp, vc, now, this.woundBase(true, 'defence'))) : 0;
      if (vLoss){ vp.prestige = Math.max(0, (vp.prestige || 0) - vLoss); g.pushPlayerInfo(vp); } }
    let note = '';
    const foundText = found.map(f => `${f.n > 1 ? f.n + ' ' : ''}${g.items.name(f.id)}`).join(', ');
    if (found.length) note += `; found ${foundText}`;
    if (conquest && !won) note += conquest.problem ? '; loyalty 0' : `; loyalty ${conquest.loyalty}`;
    if (won?.captive) note += `; captured ${won.captive.name}`;
    if (won?.captives?.length) note += `; captured ${won.captives.map(h => h.name).join(', ')}`;
    if (heroSeized) note += `; ${hero.name} was captured`;
    const injuredPer = this.injuredPer(lords, 'attack'), defInjuredPer = this.injuredPer(lords, 'defence');
    // Live (Fox's Basilisk report, Oct 29 2026): an attack's report is titled "Attack Reports", whatever came of it,
    // as a scout's is "Scout Reports"; a conquest, a colonization, a taken valley and a captured hero keep their own.
    const plain = !won && !parked && !colony && !captured && !heroSeized && !won?.captive;
    // rules.reports.outcomeInTitle: every battle's subject is just its outcome and place, on one line, for each side
    // (Fox, Nov 30 2026: "I want the subject line of the battle reports to fit on 1 line and to not include item
    // drops. Just a simple "Victory" or "Defeat" "at Hill Lv.2 (xxx,yyy)""); what came of it is in the report.
    const out = g.rules.reports?.outcomeInTitle, mine = r.attackerWon ? 'Victory' : 'Defeat', theirs = r.attackerWon ? 'Defeat' : 'Victory';
    const at = String(here).replace(/\((-?\d+),(-?\d+)\)$/, ' ($1,$2)');
    const atkTitle = out ? `${mine} at ${at}` : plain ? 'Attack Reports' : `Your army ${verb}${note}`;
    const attXml = battleXml({ ...body, injuredPer, autoHeal: this.healXml(attHeal, c), isAttack: true, won: r.attackerWon, honor: hon?.att, prestige: prestige || undefined, items: found.length ? found.map(f => (f.n > 1 ? `${f.id}=${f.n}` : f.id)).join(',') : undefined });
    report(p, { type: REPORT_TYPE.ARMY, title: atkTitle, content: attXml });
    // (the journal, the admin page's: what came of it for the attacker, and for the lord whose city it was)
    { const J = g.journal, lootT = J ? J.resText(loot) : '';
      J?.add(p, a.auto ? 'auto' : 'army', `${r.attackerWon ? 'Won' : 'Lost'} ${a.auto ? 'an automated attack' : colonize ? 'a colonizing attack' : 'an attack'} at ${here}${dp ? ` (${dp.name}'s ${dc.name})` : ''}${c ? `, from ${c.name}` : ''}: lost ${J.troopsText(lostOf(before, a.troops)) || 'no troops'}${lootT ? `; loot ${lootT}` : ''}${note}${captured ? (a.auto?.abandon ? '; took it and gave it up' : '; took it') : ''}${won ? `; conquered ${won.castle?.name || here}` : ''}${prestige ? `; +${prestige} prestige` : ''}.`, c, now);
      if (dp) J?.add(dp, 'army', `${p.name} attacked ${dc.name} and ${r.attackerWon ? 'won' : 'lost'}: ${dc.name} lost ${J.troopsText(lostOf(defBefore, cityLeft)) || 'no troops'}${lootT ? `; ${p.name} took ${lootT}` : ''}${won ? `; ${p.name} conquered ${dc.name}` : ''}.`, dc, now); }
    if (won) this.conquestReports(p, won, here, this.quiet(a, p));
    // (gift link stories, giftlinks.js: a city conquered; a level 10 valley taken by the lord's own attack)
    if (won) g.giftLinks?.conquered(p, won.castle.name);
    if (captured && !a.auto && tile.level >= 10 && VALLEY_RES[tile.type]) g.giftLinks?.valleyTaken(p, VALLEY_NAME[tile.type] || 'valley', VALLEY_RES[tile.type]);
    if (conquest?.freed && !this.quiet(a, p)) this.heroReports(p, conquest.freed, here);
    // The allied troops' lords get the battle too; an army with nobody left, or in a city that changed hands, goes home.
    for (const ga of guests){
      const gp = this.db.players[ga.playerId]; if (!gp) continue;
      report(gp, { type: REPORT_TYPE.ARMY, attack: false, title: out ? `${theirs} at ${at}` : `${p.name} attacked ${dc.name}, where your troops are stationed`, content: battleXml({ ...body, injuredPer: defInjuredPer, isAttack: false, won: r.attackerWon, back: null }) });
      if (won || parked || !Object.values(ga.troops).some(n => n > 0)) this.sendHome(ga, now);
      g.pushArmies(gp);
    }
    if (guests.length) g.pushFriends(dp);
    const defItems = defFound.length ? defFound.map(f => (f.n > 1 ? `${f.id}=${f.n}` : f.id)).join(',') : undefined;
    const defXml = dp ? battleXml({ ...body, injuredPer: defInjuredPer, autoHeal: this.healXml(defHeal, dc), isAttack: false, won: r.attackerWon, back: null, honor: hon?.def, items: defItems }) : null;
    // (the lord whose valley troops fought: his own report, and his armies go home if nobody is left in them)
    const valXml = vp ? battleXml({ ...body, injuredPer: this.injuredPer(true, 'defence'), isAttack: false, won: r.attackerWon, back: null, honor: hon?.def, items: defItems }) : null;
    if (vp){
      report(vp, { type: REPORT_TYPE.ARMY, attack: false, title: out ? `${theirs} at ${at}` : `${p.name} attacked your troops at ${here}`, content: valXml });
      for (const x of vg) if (!Object.values(x.troops).some(n => n > 0)){ if (x.heroId) this.sendHome(x, now); else delete this.list()[x.id]; }
      g.pushArmies(vp);
      g.journal?.add(vp, 'army', `${p.name} attacked your troops at ${here} and ${r.attackerWon ? 'won' : 'lost'}: they lost ${g.journal.troopsText(vLost) || 'no troops'}${defFound.length ? `; found ${defFound.map(f => `${f.n > 1 ? f.n + ' ' : ''}${g.items.name(f.id)}`).join(', ')}` : ''}.`, vc, now);
    }
    if (dp) report(dp, { type: REPORT_TYPE.ARMY, attack: false, title: out ? `${theirs} at ${at}` : (won ? `${p.name} conquered ${dc.name}` : parked ? `${p.name} is colonizing ${dc.name}` : colony ? `${p.name} suppressed ${dc.name}'s uprising` : heroSeized ? `${p.name} attacked ${dc.name}; you captured ${hero.name}` : `${p.name} attacked ${dc.name}`), content: defXml });
    // The alliances' War Reports keep the battle, from each side (alliances.recordBattle).
    if (p) g.alliances.recordBattle({ at: now, attacker: p, defender: lord2, historic: !!tile.historic, startPos: c ? this.placeName(c.fieldId) : '', targetPos: here, time: stamp(now), attXml, defXml: defXml || valXml });
    if (vp) this.logBattle('attack', p, c, vp, null, r, before, { at: here, valley: true, items: found.length || defFound.length ? { attacker: found, defender: defFound } : undefined }, now);
    if (dp) this.logBattle(a.mission === MISSION.COLONIZE ? 'colonize' : 'attack', p, c, dp, dc, r, before, { loot: loot || undefined, conquered: won ? true : undefined }, now);
    g.log.info(`${p.name} attacked ${here}: ${r.attackerWon ? 'won' : 'lost'} in ${r.round} round${r.round > 1 ? 's' : ''}${loot ? `, loot ${Object.values(loot).reduce((x, y) => x + y, 0)}` : ''}${captured ? ', valley taken' : ''}${conquest ? `, loyalty ${conquest.loyalty}` : ''}${found.length ? `, found ${foundText}` : ''}`);
    // Live (Fox): a lost attack doesn't march home; what is left of the army is home at once (arrive()).
    if (!r.attackerWon) a.lost = true;
    return parked ? 'parked' : !!won;   // a conquering army stays in its new city; a colonizing one in the city
  }
  // Prestige for a won attack on an NPC city, Historic City or valley (rules.battlePrestige): what was killed is
  // worth x (what the defenders were worth / what the army sent was worth) x factor / all p's Town Hall levels.
  // Fox's NPC 8 run: 106 for the first attack on the full city, 3 for the next, nothing for the 25 after.
  battlePrestige(p, attRows, defRows){
    const g = this.g, bp = g.rules.battlePrestige || {}; if (bp.enabled === false || !p) return 0;
    const C = g.combat, worth = rows => C.value(rows.map(u => ({ typeId: u.typeId, lose: u.count })));
    const A = worth(attRows), D = worth(defRows), ratio = A > 0 ? Math.min(bp.maxRatio ?? 10, D / A) : 0;
    return Math.max(0, Math.floor(C.value(defRows) * ratio * (bp.factor ?? 0.01477) / g.quests.townHalls(p)));
  }
  // The prestige lord p's dead troops ({field: n}) earned when trained (the wiki: "you lose the same amount of
  // prestige as the troops you lose").
  lostPrestige(p, dead){
    const g = this.g; if (!p || g.rules.battlePrestige?.losses === false) return 0;
    return Object.entries(dead || {}).reduce((s, [f, n]) => { const t = g.data.troops[this.typeOf(f)]; return t && n > 0 ? s + g.quests.prestigeFor(t, n, p) : s; }, 0);
  }
  // Of the troops a battle cost city c ({field: n}, after Penicillin), those gone for good: less the wounded, who
  // wait in c to be healed (wound()). No city, no wounded.
  dead(lost, p, c, now, base){
    const share = c ? this.woundShare(p, now, base) : 0;
    return Object.fromEntries(Object.entries(lost || {}).map(([k, n]) => [k, n - Math.floor(n * share)]).filter(([, n]) => n > 0));
  }
  // Honor for attacker p and defender dp from a battle: attRows and defRows are the two sides' units (with lose).
  honor(p, dp, defRows, attRows, attackerWon){
    const C = this.g.combat, h = { att: C.honor(defRows, attRows, attackerWon), def: C.honor(attRows, defRows, !attackerWon) };
    // (a battle can cost honor, but a lord's honor stops at 0: Fox, Nov 24 2026, "Honor/prestige should not be able
    // to go negative")
    // The report shows what the battle took or gave (live: "Honor: 0" for a lord with none left).
    const pw = p.honor || 0, dw = dp.honor || 0;
    p.honor = Math.max(0, (pw + h.att) || 0); dp.honor = Math.max(0, (dw + h.def) || 0);
    h.att = p.honor - pw; h.def = dp.honor - dw;
    if (h.att) this.g.pushPlayerInfo(p);
    if (h.def) this.g.pushPlayerInfo(dp);
    return h;
  }
  // Penicillin: a share of the troops lost in battle survive (`after` is raised in place).
  relive(pl, before, after, now){
    const share = pl ? this.g.items.reliveShare(pl, now) : 0;
    if (share) for (const [k, n] of Object.entries(before)){ const lost = n - (after[k] || 0); if (lost > 0) after[k] = (after[k] || 0) + Math.floor(lost * share); }
  }
  // Part of a city's destroyed defenses repair themselves: destroyed x rate x 2^Machinery (dxcalc), unless none
  // of that kind is left (dxcalc and the wiki agree on that). `after` is raised in place.
  repairForts(dp, before, after, dc = null){
    const mach = Math.pow(2, this.g.logic.techLevel(dp, 19, dc));
    for (const [k, rate] of Object.entries(this.g.rules.repairRate)){
      const lost = (before?.[k] || 0) - (after[k] || 0);
      if (lost > 0 && (after[k] || 0) > 0) after[k] = Math.min(before[k], (after[k] || 0) + Math.floor(lost * rate * mach));
    }
  }
  // A battle at a lord's city outside an ordinary march (colonies: the Stabilization battle and the uprising war).
  // `troops`, already out of their city, attack city dc's troops and defenses under `hero`; Penicillin, the
  // wounded (into `home`) and the defenses' repairs work as in an attack. Returns who won, what's left of `troops`
  // and the battle report's body.
  cityBattle(p, home, hero, troops, dc, now){
    const g = this.g, dp = this.db.players[dc.playerId];
    g.logic.settle(dc, dp, now);
    const defHero = this.defender(dc, [], now), before = { ...troops }, defBefore = { ...dc.troops }, fortsBefore = { ...(dc.forts || {}) };
    const attacker = { troops, mods: g.combat.mods(g.logic, p, hero, troops, { side: 'attack', life: 0, city: home }) };
    const defender = { troops: dc.troops, forts: dc.forts, mods: g.combat.mods(g.logic, dp, defHero, dc.troops, { side: 'defence', city: dc, walls: g.logic.level(dc, TYPE.WALLS), life: this.defenceLife(dp, defHero) }) };
    const r = g.combat.fight(attacker, defender), left = r.attLeft;
    g.effort.kills(p, r.def); g.effort.kills(dp, r.att);
    this.relive(p, before, left, now); this.relive(dp, defBefore, r.defLeft, now);
    const lostOf = (was, after) => Object.fromEntries(Object.entries(was).map(([k, n]) => [k, n - (after[k] || 0)]).filter(([, n]) => n > 0));
    const attBase = this.woundBase(true, 'attack'), defBase = this.woundBase(true, 'defence');   // (a battle between two lords)
    const attHeal = home ? this.wound(home, p, lostOf(before, left), now, attBase) : null, defHeal = this.wound(dc, dp, lostOf(defBefore, r.defLeft), now, defBase);
    if (hero) g.heroes.gainExp(hero, r.expAttacker);
    if (defHero && r.expDefender) g.heroes.gainExp(defHero, r.expDefender);
    const fortsAfter = { ...fortsBefore };
    for (const [k, n] of Object.entries(r.fortsUsed)) fortsAfter[k] = Math.max(0, (fortsAfter[k] || 0) - n);
    if (fortsBefore.arrowTower) fortsAfter.arrowTower = r.towersLeft;
    this.repairForts(dp, fortsBefore, fortsAfter, dc);
    dc.troops = r.defLeft; dc.forts = fortsAfter;
    g.pushTroops(dc); g.pushResources(dc); g.push(dp.id, 'server.FortificationsUpdate', { castleId: dc.id, fortification: g.beans.forts(dc) });
    const units = list => list.map(u => ({ typeId: u.typeId, count: u.count, lose: u.lose }));
    const body = { round: r.round, heroExp: hero ? r.expAttacker : undefined,
      attacker: { king: p.name, hero, pos: home ? this.placeName(home.fieldId) : '', units: units(r.att) },
      defender: { king: dp.name, hero: defHero, pos: this.placeName(dc.fieldId), units: units(r.def) }, loot: null, back: null };
    g.log.info(`${p.name} fought at ${this.placeName(dc.fieldId)}: ${r.attackerWon ? 'won' : 'lost'} in ${r.round} round${r.round > 1 ? 's' : ''}`);
    this.logBattle('colony', p, home, dp, dc, r, before, {}, now);
    const honor = this.honor(p, dp, r.def, r.att, r.attackerWon);
    const pLoss = r.attackerWon ? 0 : this.lostPrestige(p, this.dead(lostOf(before, left), p, home, now, attBase));
    const dLoss = r.attackerWon ? this.lostPrestige(dp, this.dead(lostOf(defBefore, r.defLeft), dp, dc, now, defBase)) : 0;
    if (pLoss){ p.prestige = Math.max(0, (p.prestige || 0) - pLoss); g.pushPlayerInfo(p); }
    if (dLoss){ dp.prestige = Math.max(0, (dp.prestige || 0) - dLoss); g.pushPlayerInfo(dp); }
    return { won: r.attackerWon, left, body, attHeal, defHeal, honor, injuredPer: this.injuredPer(true, 'attack'), defInjuredPer: this.injuredPer(true, 'defence') };
  }
  // A battle between two lords, in the activity log (security.js): who attacked whom, what each lost, the loot.
  logBattle(kind, p, home, dp, dc, r, sent, extra = {}, now = this.g.now()){
    const lost = rows => Object.fromEntries((rows || []).filter(u => u.lose > 0).map(u => [u.field, u.lose]));
    this.g.security.activity({ type: 'battle', kind, ids: [p.id, dp.id], attacker: p.name, attackerCity: home?.name, defender: dp.name, defenderCity: dc?.name,
      defenderCityId: dc?.id, at: dc ? this.placeName(dc.fieldId) : undefined, won: !!r.attackerWon, rounds: r.round,
      sent: Object.fromEntries(Object.entries(sent || {}).filter(([, n]) => n > 0)), attLost: lost(r.att), defLost: lost(r.def), ...extra }, now);
  }
  // ---------- wounded troops (rules.wounded) ----------
  // The wounded resting in a city's Rally Spot, after the ones left too long have died.
  wounded(c, now = this.g.now()){
    const w = c.wounded || (c.wounded = {}), die = this.g.rules.wounded?.diePerHour ?? 0;
    if (c.woundedAt && die > 0){
      const hours = Math.max(0, (now - c.woundedAt) / 3600000 * this.g.logic.speed), keep = Math.pow(1 - Math.min(1, die), hours);
      for (const k of Object.keys(w)){ w[k] *= keep; if (w[k] < 1) delete w[k]; }
    }
    c.woundedAt = now;
    return w;
  }
  woundedWhole(c, now){ return Object.fromEntries(Object.entries(this.wounded(c, now)).map(([k, n]) => [k, Math.floor(n)]).filter(([, n]) => n > 0)); }
  healGold(field){
    const r = this.g.rules.wounded || {}, t = Object.values(this.g.data.troops).find(x => x.field === field);
    return r.healGold?.[field] ?? Math.round((r.healShare ?? 0.147) * ((t?.food || 0) + (t?.wood || 0) + (t?.stone || 0) + (t?.iron || 0)));
  }
  cureCost(troops){ return Object.entries(troops).reduce((s, [k, n]) => s + n * this.healGold(k), 0); }
  // Losses from a battle: a share comes back wounded. With Auto Heal on and the gold in the city, every wounded
  // troop there is cured at once. Returns what was healed and its cost, or null.
  // The share of a battle's losses that survive wounded: the battle's own share (woundBase), +1% a level of the
  // achievements' bonus, and the Christmas Gift's +15%.
  woundShare(p, now, base = this.woundBase()){ return (base + (this.g.effort.bonus(p, 'wounded') || 0) / 100) * (1 + this.g.items.healBonus(p, now)); }
  // A battle's wounded share before bonuses: rules.wounded.share, or in a battle between two lords (lords true)
  // rules.wounded.lords' share for that side ('attack' or 'defence').
  woundBase(lords = false, side = 'attack'){
    const r = this.g.rules.wounded || {};
    return (lords ? r.lords?.[side] : null) ?? r.share ?? 0;
  }
  // What a battle's report shows as its "injuredPer" (%), for that side.
  injuredPer(lords, side){ return Math.round(this.woundBase(lords, side) * 100) || undefined; }
  wound(c, p, lost, now, base){
    const share = this.woundShare(p, now, base), w = this.wounded(c, now);
    let any = false;
    for (const [k, n] of Object.entries(lost)){ const hurt = Math.floor(n * share); if (hurt > 0){ w[k] = (w[k] || 0) + hurt; any = true; } }
    if (!any) return null;
    if (p?.autoHeal){
      const r = this.cure(c, p, now);
      if (!Array.isArray(r)) return r;
    }
    this.g.pushInjured(c);
    return null;
  }
  cure(c, p, now = this.g.now()){
    const g = this.g, whole = this.woundedWhole(c, now), cost = this.cureCost(whole);
    if (!Object.keys(whole).length) return [-1, 'There are no wounded troops here.'];
    g.logic.settle(c, p, now);
    if (c.res.gold < cost) return [-1, `Curing the wounded costs ${cost.toLocaleString('en-US')} gold.`];
    c.res.gold -= cost;
    for (const [k, n] of Object.entries(whole)) c.troops[k] = addTroops(c.troops[k], n);
    c.wounded = {};
    if (p) g.quests.flag(p, 'cure');
    g.store.touch(); g.pushTroops(c); g.pushResources(c); g.pushInjured(c);
    return { troops: whole, gold: cost };
  }
  disbandWounded(c, now = this.g.now()){ c.wounded = {}; c.woundedAt = now; this.g.store.touch(); this.g.pushInjured(c); return {}; }
  // The battle report's autoHeal part (live: des="All of your wounded troops in the 0(3,399) were automatically
  // healed." gold="136145" and the troops).
  healXml(h, c){
    if (!h) return null;
    return { des: `All of your wounded troops in the ${this.placeName(c.fieldId)} were automatically healed.`, gold: h.gold,
      units: Object.entries(h.troops).map(([k, n]) => ({ typeId: this.typeOf(k), count: n })) };
  }
  // How much a won attack lowers an NPC or Historic City's loyalty (rules.npcConquest.loyaltyDrop). Fox (Oct 25):
  // how long a battle lasts has nothing to do with it. Each won attack takes 1, 2 or 3 loyalty (10%, 40% and 50% of
  // the time, so a level 8 takes about 34 wins as his run did), and 2, 3 or 4 while its loyalty is above 80.
  loyaltyDrop(before, rounds, rnd = Math.random){
    const r = this.g.rules.npcConquest?.loyaltyDrop || {}, high = before > (r.above ?? 80);
    const odds = (high ? r.high : r.low) || (high ? [[2, 0.2], [3, 0.5], [4, 0.3]] : [[1, 0.1], [2, 0.4], [3, 0.5]]);
    let x = rnd();
    for (const [n, p] of odds){ if (x < p) return n; x -= p; }
    return odds[odds.length - 1][0];
  }
  // Why a lord can't take a city whose loyalty is 0, or null if he can: his title needs a free city slot (a
  // city on its way to a flat counts), and Historic Cities can't be taken here unless rules.npcConquest.historic.
  cantConquer(p, tile){
    const g = this.g;
    if (tile.historic && !g.rules.npcConquest?.historic) return 'Conquering Historic Cities is turned off on this server.';
    const pending = Object.values(this.list()).filter(x => x.mission === MISSION.CONSTRUCT && x.direction === DIR.FORWARD && x.playerId === p.id).length;
    const max = g.quests.maxCities(p), have = p.castles.length + pending;
    if (have < max) return null;
    return have >= (g.rules.maxCities || 10) ? `You already rule ${p.castles.length} cities, the most a lord can hold.`
      : `As ${/^[AEIOU]/.test(g.quests.titleName(p)) ? 'an' : 'a'} ${g.quests.titleName(p)} you can rule ${max} ${max === 1 ? 'city' : 'cities'}. Earn the next title (Quests, Title) to conquer this one.`;
  }
  // The NPC city becomes this lord's: its buildings (cityLayout), what's left of its stores and defenses, its
  // population, and the army that took it (troops, the loot they carried, and their hero). Its hero is captured
  // into the new city's Feasting Hall (or the home city's when that's full); a historic hero waiting there is
  // captured too if the lord holds the hero's quest and portrait, and otherwise moves to another NPC city.
  conquer(a, p, c, hero, tile, st, forts, npcHero, now){
    const g = this.g, cq = g.rules.npcConquest || {}, hc = tile.historic;
    // A Historic City starts afresh (5,000 of each resource, 50 people); an NPC city keeps what's left of its stores.
    const res = hc ? { ...(cq.historicStart?.resources || {}) } : { ...(st.res || {}) };
    for (const [k, n] of Object.entries(a.loot || {})) res[k] = (res[k] || 0) + n;
    const rulerHero = hc ? g.hh.rulerAt(tile.id) : null;
    delete this.db.npc[tile.id];
    const nc = g.createCastle(p, { fieldId: tile.id, now, name: hc ? hc.name : cq.cityName || 'New city',
      start: { buildings: g.npc.cityLayout(tile), resources: res, taxRate: cq.taxRate ?? 10, productionRate: cq.productionRate ?? 80 } });
    if (hc) nc.powerLevel = hc.powerLevel;
    // Live (Fox): an NPC city comes full, its population limit less the tax rate's share (72,050 x 90% = 64,845 at
    // level 8), with every production rate at 80; a Historic City has 50 people.
    nc.pop = hc ? cq.historicStart?.population ?? 50 : g.logic.popTarget(nc);
    nc.forts = Object.fromEntries(Object.entries(forts).filter(([, n]) => n > 0));
    for (const [k, n] of Object.entries(a.troops)) if (n > 0) nc.troops[k] = n;
    a.troops = {}; a.loot = null; a.carry = {};
    if (hero && c){
      if (hero.bound != null){ hero.status = HERO_STATUS.FREE; g.pushHero(c, hero, 2); }   // (a bound ruler goes home)
      else { c.heroes = g.heroes.list(c).filter(h => h !== hero); hero.status = HERO_STATUS.FREE; nc.heroes.push(hero); g.hh?.track(hero, nc); g.pushHero(c, hero, 1); }
    }
    const seize = tmpl => {
      for (const at of [nc, c].filter(Boolean)){ const h = g.heroes.seize(at, tmpl, () => g.store.id()); if (h) return { hero: h, castle: at }; }
      return null;
    };
    // (a Historic City's ruler, rules.historic.rulers, serves the lord who took it, there)
    const ruler = rulerHero ? g.hh.joinRuler(nc, rulerHero, () => g.store.id()) : null;
    const hh = hc ? null : g.hh.conquered(tile.id, p, seize);
    const held = hh ? (hh.captive ? { hero: hh.captive, castle: hh.castle } : null) : npcHero ? seize(npcHero) : null;
    if (held && held.castle === c) g.pushHero(c, held.hero, 0);
    g.store.touch();
    g.pushCastle(nc, 0); g.pushPlayerInfo(p); g.pushTroops(c);
    g.quests.record(p, 'npcCity', hc ? 10 : tile.level || 0);
    if (hc) g.quests.flag(p, `captureHC${hc.level}`);
    g.effort.note(p, 'seize'); if (!hc && tile.level >= 10) g.effort.note(p, 'barbarian10'); if (held) g.effort.note(p, 'captive');
    g.log.info(`${p.name} conquered ${this.placeName(tile.id)}${held ? `, capturing ${held.hero.name}` : ''}`);
    return { castle: nc, captive: held?.hero || null, heldIn: held?.castle || null, hh, npcHero, ruler };
  }
  // An NPC city at loyalty 0 under a No Capture attack (Fox): not taken. Its hero, a historic hero (with the
  // portrait, as when it's taken) or its own, is a prisoner in the attacking city's Feasting Hall, if it has a seat;
  // the city then starts afresh but for its stores, which grow back as after any attack (the caller saves it).
  zeroNoCapture(p, c, tile, npcHero, now){
    const g = this.g;
    const seize = tmpl => { const h = c && g.heroes.seize(c, tmpl, () => g.store.id()); return h ? { hero: h, castle: c } : null; };
    const hh = g.hh.conquered(tile.id, p, seize);
    const held = hh ? (hh.captive ? { hero: hh.captive, castle: hh.castle } : null) : npcHero ? seize(npcHero) : null;
    if (held) g.pushHero(c, held.hero, 0);
    if (held){ g.effort.note(p, 'captive'); g.log.info(`${p.name} brought ${this.placeName(tile.id)} to loyalty 0 without taking it, capturing ${held.hero.name}`); }   // (No Capture, or no room for the city)
    g.store.touch();
    return { captive: held?.hero || null, heldIn: held?.castle || null, hh, npcHero: held ? null : npcHero };
  }
  // A Historic City taken, from the NPCs or from a lord, is announced to the whole server (rules.announce.historicCity),
  // and so is a lord's city taken by another lord (rules.announce.playerCity; Fox, Dec 12 2026: "it should show when a
  // player city gets captured by another player").
  announceCapture(p, won){
    const g = this.g, hc = world.historicAt(won.castle.fieldId), A = g.rules.announce || {};
    const { x, y } = world.xy(won.castle.fieldId), al = g.alliances?.of(p), who = `${g.fame.chatName(p)}${al ? ` of ${al.name}` : ''}`;
    if (hc){
      if (A.historicCity === false) return;
      const name = String(hc.name || won.castle.name).replace(/^\ufeff/, '');
      g.chat.system(null, `${who} has captured the Historic City ${name}(${x},${y})${won.lord ? ` from ${won.lord.name}` : ''}!`);
      return;
    }
    if (!won.lord || A.playerCity === false) return;
    const lal = g.alliances?.of(won.lord), name = String(won.castle.name || 'a city').replace(/^\ufeff/, '');
    g.chat.system(null, `${who} has captured the city ${name}(${x},${y}) from ${won.lord.name}${lal ? ` of ${lal.name}` : ''}!`);
  }
  // (quiet: an automated army with No Report; the lord gets none of these, the lord it took the city from does)
  conquestReports(p, won, here, quiet = false){
    this.announceCapture(p, won);
    const g = this.g, { x, y } = world.xy(won.castle.fieldId), add = (title, content) => quiet ? null : g.reports.add(p, { type: REPORT_TYPE.OTHER, startPos: here, targetPos: here, title, content });
    if (won.lord){
      const names = won.captives.map(h => `${h.name} (level ${h.level})`);
      add(`City conquered at (${x},${y})`, `You took ${won.castle.name} from ${won.lord.name}. The army that took it stays there as its garrison.${names.length ? ` Its heroes are your prisoners in its Feasting Hall: ${names.join(', ')}. Persuade them to join you, or release them to go home.` : ''}`);
      g.reports.add(won.lord, { type: REPORT_TYPE.OTHER, startPos: here, targetPos: here, title: `${won.castle.name} was conquered`, content: `${p.name} took your city ${won.castle.name} at (${x},${y}).${names.length ? ` Heroes captured there: ${names.join(', ')}. A Stone of Finding brings one back within 24 hours.` : ''}` });
      return;
    }
    add(`City conquered at (${x},${y})`, `${here} is now your city ${won.castle.name}. The army that took it stays there as its garrison.`);
    if (won.ruler) add(`${won.ruler.name} serves you`, `${won.ruler.name}, ruler of ${won.castle.name}, now serves you there (level ${won.ruler.level}). He is bound to ${won.castle.name}: he can lead its armies out to attack, scout or transport, but can't be moved to another city, dismissed or captured, and serves whoever holds the city.`);
    if (!quiet) this.heroReports(p, won, here);
  }
  // What became of an NPC city's hero when it was taken, or brought to 0 with No Capture.
  heroReports(p, won, here){
    if (this.g.rules.reports?.heroCapture === false) return;   // (Age of War: none, rules.reports)
    const g = this.g, add = (title, content) => g.reports.add(p, { type: REPORT_TYPE.OTHER, startPos: here, targetPos: here, title, content });
    const h = won.captive;
    if (h){
      const cost = (h.level * (g.rules.persuadeGoldPerLevel ?? 1000)).toLocaleString('en-US');
      add(`${h.name} captured`, `${h.name} (level ${h.level}) was captured at ${here} and is held in the Feasting Hall in ${won.heldIn.name}. Persuade the hero to join you for ${cost} gold${h.persuadeItem ? ` and ${h.name}'s portrait` : ''}, or release them.`);
    } else if (won.hh?.moved){
      const need = [won.hh.needQuest && 'accept the hero\'s quest at the Inn', won.hh.needPortrait && 'hold the hero\'s portrait (Enquire Details at the Inn)'].filter(Boolean);
      add(`${won.hh.hero.name} got away`, `${won.hh.hero.name} has left for another NPC city. To capture a historic hero, ${need.join(' and ')} before you take the city or bring its loyalty to 0.`);
    } else if (won.hh?.full || won.npcHero) add(`${(won.hh?.hero || won.npcHero).name} got away`, g.rules.prisonersNeedNoSeat ? 'Holding a prisoner takes a Feasting Hall, and there was none to hold the hero.' : 'Your Feasting Halls had no empty seat to hold the hero.');
  }
  // A Coordinated Attack keeps each thing found only rules.automation.dropShare of the time (0.5: every drop rate halved;
  // Fox, Nov 29 2026: "all drop rates are 1/2 if the user is using the automation farming feature").
  autoShare(a, found, rnd = Math.random){
    const share = a?.auto ? Math.max(0, Math.min(1, this.g.rules.automation?.dropShare ?? 0.5)) : 1;
    return share >= 1 ? found : found.filter(() => rnd() < share);
  }
  // Valleys and flats with an army marching to or from them keep their level at the daily reset (Fox, Dec 8 2026: "make
  // it so that a valley with troops marching to or from it does not level up on reset"; every valley goes up a level at
  // the reset, world.cycledLevel, so an army sent at the old level met a bigger garrison). game.moveArmies runs this
  // before any army arrives: at the first tick of a new day, each valley or flat that an army sent before the reset is
  // marching to or from keeps the level it had, and its garrison (db.tiles, with hold: { since: the garrison's day, day:
  // the last reset it was held at }; the map, scouting, battles and Coordinated Attacks all read it there). One held at
  // the reset before that no such army is marching to or from any more rejoins the cycle at this reset, at the level
  // the map gives it. Held, taken or changed on the admin page are left as they are.
  holdValleys(now){
    const g = this.g, db = this.db;
    if (g.rules.valleyCycle === false) return;
    const day = world.cycleDay(now);
    if (db.valleyHoldDay == null){ db.valleyHoldDay = day; g.store.touch(); return; }
    if (day <= db.valleyHoldDay) return;
    const reset = world.dayStart(day), busy = new Set();
    for (const a of Object.values(db.armies || {})) if (a.direction !== DIR.STAY && (a.startTime ?? 0) < reset) busy.add(Number(a.target));
    for (const id of busy){
      const saved = db.tiles[id];
      if (saved){ if (saved.hold) saved.hold.day = day; continue; }
      const t = world.tileAt(g.store, id, reset - 1);
      if (t.type === world.T.NPC || t.type === world.T.CASTLE || world.historicAt(id)) continue;
      db.tiles[id] = { type: t.type, level: t.level, hold: { since: world.cycleDay(reset - 1), day } };
    }
    for (const [id, t] of Object.entries(db.tiles)) if (t?.hold && !busy.has(Number(id))) delete db.tiles[id];
    db.valleyHoldDay = day; g.store.touch();
  }
  // What a won battle turns up (rules.battleDrops, Fox's drop table): [{ id, n }], each item rolled on its own.
  // kind: 'valley' | 'npc' | 'historic' | 'pvp'; level: the valley's or NPC city's 1-10, the Historic City's 12-18
  // (a level between the table's columns uses the one below). bonus: the achievements' treasure bonus, in %.
  // valley: the valley's kind (forest, desert, hill, swamp, grassland, lake, flat), for the items found only at some
  // (an item's valleyTypes).
  treasure(kind, level, rnd = Math.random, bonus = 0, valley = null){
    const cfg = this.g.rules.battleDrops || {}, out = [];
    if (cfg.enabled === false) return out;
    for (const [id, t] of Object.entries(cfg.items || {})){
      if (kind === 'valley' && Array.isArray(t.valleyTypes) && !t.valleyTypes.includes(valley)) continue;
      const row = t[kind];
      let pc = 0;
      if (typeof row === 'number') pc = row;
      else if (Array.isArray(row)) pc = row[Math.max(1, Math.min(row.length + 1, level)) - 1] || 0;
      else if (row && typeof row === 'object'){ const at = Object.keys(row).map(Number).filter(l => l <= level).sort((a, b) => b - a)[0]; pc = at === undefined ? 0 : row[at]; }
      if (pc > 0 && rnd() < Math.min(1, pc / 100 * (1 + bonus / 100)) && this.g.data.items?.[id]) out.push({ id, n: 1, oneOf: t.oneOf });
    }
    // (of the items sharing a oneOf, one at most: one of those found, at random)
    const keep = new Set(out.map((_, i) => i)), groups = {};
    out.forEach((f, i) => { if (f.oneOf) (groups[f.oneOf] = groups[f.oneOf] || []).push(i); });
    for (const idx of Object.values(groups)) if (idx.length > 1){
      const pick = idx[Math.min(idx.length - 1, Math.floor(rnd() * idx.length))];
      for (const i of idx) if (i !== pick) keep.delete(i);
    }
    return out.filter((_, i) => keep.has(i)).map(({ id, n }) => ({ id, n }));
  }
  // The treasure of a battle that has been fought (r: the combat result): none unless the attacker won and killed at
  // least rules.battleDrops.minKillShare of the place's full troops (an NPC city's, Historic City's or valley's full
  // garrison; the lord's troops that fought), so a city already emptied of troops gives nothing (Fox).
  battleTreasure(p, tile, dc, r, now){
    const g = this.g, cfg = g.rules.battleDrops || {};
    if (!p || !r.attackerWon || cfg.enabled === false) return [];
    const troopRows = r.def.filter(u => !u.fort && u.typeId < 14);
    const killed = troopRows.reduce((a, u) => a + (u.lose || 0), 0);
    let kind, level, full;
    if (dc) return [];   // (1.34.0: a battle between lords turns up its treasure by what each side destroyed: pvpTreasure)
    {
      kind = tile.type === world.T.NPC ? (tile.historic ? 'historic' : 'npc') : 'valley';
      level = tile.historic ? tile.historic.level : tile.level || 1;
      full = Object.values(g.npc.full(tile, now).troops || {}).reduce((a, n) => a + (n || 0), 0);
    }
    if (killed <= 0 || killed < (cfg.minKillShare ?? 0.1) * full) return [];
    return this.treasure(kind, level, Math.random, g.effort.bonus(p, 'drops'), kind === 'valley' ? VALLEY_KIND[tile.type] || null : null);
  }
  // (1.34.0) What a side destroyed in a battle (rows, with lose: troops and wall defenses), at what it cost to train:
  // food, lumber, stone and iron. The wounded count with the dead (rows' lose is before Penicillin and wounds).
  killedValue(rows){
    const D = this.g.data; let v = 0;
    for (const u of rows || []){ if (!(u.lose > 0)) continue; const t = u.typeId >= 14 ? D.forts?.[u.typeId] : D.troops?.[u.typeId]; if (t) v += u.lose * ((t.food || 0) + (t.wood || 0) + (t.stone || 0) + (t.iron || 0)); }
    return v;
  }
  // The treasure lord pl's side turns up in a battle between lords: a roll at every item's pvp chance for each full
  // rules.battleDrops.pvpPer of what it destroyed (killedValue of the other side's rows), win or lose (Fox, Dec 28
  // 2026: "Let's open it up to both winners and losers. All that matters is value of troops killed").
  pvpTreasure(pl, rows, rnd = Math.random){
    const cfg = this.g.rules.battleDrops || {}, per = cfg.pvpPer || 0;
    if (!pl || cfg.enabled === false || !(per > 0)) return [];
    const rolls = Math.floor(this.killedValue(rows) / per); if (rolls < 1) return [];
    const bonus = this.g.effort.bonus(pl, 'drops'), got = {};
    for (let i = 0; i < rolls; i++) for (const f of this.treasure('pvp', 0, rnd, bonus)) got[f.id] = (got[f.id] || 0) + f.n;
    return Object.entries(got).map(([id, n]) => ({ id, n }));
  }
  // Take up to `cap` resources, evenly, from what's available.
  take(store, cap, avail){
    const out = {}; let left = cap;
    let keys = RES.filter(k => avail(k) >= 1);
    for (let i = 0; i < 6 && left >= 1 && keys.length; i++){
      const share = left / keys.length;
      for (const k of keys){ const t = Math.floor(Math.min(share, avail(k))); out[k] = (out[k] || 0) + t; store[k] -= t; left -= t; }
      keys = keys.filter(k => avail(k) >= 1);
    }
    return out;
  }
  // The valleys lord p holds in all his cities, and the most he may: rules.valleys.perTitle for each title level
  // (Civilian 10 ... Prinzessin 100), at most rules.valleys.max. Flats don't count: they give no bonus, and a lord
  // may hold as many as he likes (Fox, Dec 3 2026: "Since flats don't give a bonus. They won't count against a
  // players valley ownership cap").
  isValley(id){ return !!VALLEY_RES[world.tileAt(this.g.store, id)?.type]; }
  valleysHeld(p){ return p ? this.g.castlesOf(p).reduce((n, x) => n + (x.valleys || []).filter(id => this.isValley(id)).length, 0) : 0; }
  valleyCap(p){ const v = this.g.rules.valleys || {}; return Math.min(v.max ?? 1000, (v.perTitle ?? 100) * ((p?.title || 0) + 1)); }
  // A valley's bonus goes to all its lord's cities: each is settled at the old rates before his valleys change, and
  // sent its new rates after.
  valleysChanging(p, tile, now = this.g.now()){ if (p && VALLEY_RES[tile?.type]) for (const x of this.g.castlesOf(p)) this.g.logic.settle(x, p, now); }
  valleysChanged(p, tile){ if (p && VALLEY_RES[tile?.type]) for (const x of this.g.castlesOf(p)) this.g.pushResources(x); }
  capture(c, tile, now = this.g.now()){
    const g = this.g, owner0 = this.db.players[c.playerId];
    if (VALLEY_RES[tile.type] && this.valleysHeld(owner0) >= this.valleyCap(owner0)) return false;   // (flats: no cap)
    const old = tile.ownerCastle ? this.db.castles[tile.ownerCastle] : null, oldLord = old && this.db.players[old.playerId];
    this.valleysChanging(owner0, tile, now); if (oldLord !== owner0) this.valleysChanging(oldLord, tile, now);
    if (old){ old.valleys = (old.valleys || []).filter(v => v !== tile.id); g.push(old.playerId, 'server.CastleFieldUpdate', { castleId: old.id, updateType: 1, bean: this.fieldBean({ ...tile, ownerCastle: old.id }) }); }
    if (oldLord !== owner0) this.valleysChanged(oldLord, tile);
    c.valleys = c.valleys || []; c.valleys.push(tile.id);
    const owner = this.db.players[c.playerId];
    // (a flat counts for the "Conquer a level N valley" quests too, at its level: Fox, Dec 3 2026: "The quests that
    // require the player to capture a level X valley do not complete when the player conquers a flat")
    if (owner){ g.quests.record(owner, 'valley', tile.level || 0); if (tile.type === world.T.FLAT) g.quests.flag(owner, 'flat'); else g.effort.valley(owner, tile.level || 0); }
    this.db.tiles[tile.id] = { type: tile.type, level: tile.level, ownerCastle: c.id, takenAt: now };   // (takenAt: releaseOverCap)
    g.push(c.playerId, 'server.CastleFieldUpdate', { castleId: c.id, updateType: 0, bean: this.fieldBean({ ...tile, ownerCastle: c.id }) });
    g.pushResources(c); this.valleysChanged(owner0, tile);
    return true;
  }
  giveUp(c, fieldId){
    if (!(c.valleys || []).includes(fieldId)) return [-18, 'That valley is not yours.'];
    const t = world.tileAt(this.g.store, fieldId), p = this.db.players[c.playerId];
    this.valleysChanging(p, t);
    c.valleys = c.valleys.filter(v => v !== fieldId);
    this.g.restoreTile(fieldId);   // (as the map made it, or as the admin page changed it)
    this.valleysChanged(p, t);
    // A valley given up is full again at once: its troops and defenses as a fresh valley's, not what the battle that
    // took it left (which would grow back over an hour) (Fox, Nov 29 2026: "manually abandoning a valley should also
    // reset the troops in it").
    if (this.db.npc) delete this.db.npc[fieldId];
    return { bean: this.fieldBean(t) };
  }
  fieldBean(t){ return { id: t.id, type: t.type, level: t.level, name: t.type === world.T.FLAT ? 'Flat' : VALLEY_NAME[t.type] || 'Valley', statu: 0, armys: [] }; }
  // The production bonus of every valley the city's lord holds, in any of his cities: it goes to all of them. `kind`
  // 'storage': their storage bonus instead (rules.valleys.storage, 1.36.0).
  valleyBonuses(c, kind = 'bonus'){
    const b = { food: 0, wood: 0, stone: 0, iron: 0 }, p = this.db.players[c.playerId], table = this.g.rules.valleys?.[kind];
    if (!table) return b;
    for (const x of p ? this.g.castlesOf(p) : [c]) for (const id of x.valleys || []){
      const t = world.tileAt(this.g.store, id);
      if (VALLEY_RES[t.type]) for (const [k, v] of Object.entries(valleyBonus(t, table))) if (k in b) b[k] += v;
    }
    return b;
  }
  // A barbarian city a lord raised on his flat (city.buildNpc) turns back into his flat after rules.buildNpc.revertDays:
  // held by the city that raised it, else his first city (no city: a free flat). A wild historic hero waiting there
  // moves to another NPC city, and the lord gets a report. One taken as a lord's city, or changed on the admin page,
  // stays as it is. The number turned back.
  revertRaised(now = this.g.now()){
    const idx = this.db.raisedNpc; if (!idx) return 0;
    let n = 0;
    for (const [k, until] of Object.entries(idx)){
      const id = Number(k), saved = this.db.tiles[id], r = saved?.raised;
      if (!r || saved.type !== world.T.NPC){ delete idx[k]; this.g.store.touch(); continue; }
      if (!(until <= now)) continue;
      delete idx[k];
      const hid = this.g.hh?.byField?.get(id);
      if (this.db.npc) delete this.db.npc[id];
      this.db.tiles[id] = { type: world.T.FLAT, level: r.flatLevel || 1 };
      if (hid != null){ const alloc = this.db.hh?.[hid]?.alloc; if (this.g.hh.place(hid) != null && alloc) this.db.hh[hid].alloc = alloc; }   // (keeping his points, as the daily move does)
      const p = this.db.players[r.playerId], own = this.db.castles[r.castleId];
      const home = p ? (own && own.playerId === p.id ? own : this.g.castlesOf(p)[0]) : null;
      const { x, y } = world.xy(id);
      if (home && this.capture(home, world.tileAt(this.g.store, id), now)){
        this.g.reports?.add(p, { type: REPORT_TYPE.OTHER, startPos: `(${x},${y})`, targetPos: `(${x},${y})`, title: `Flat (${x},${y}) is yours again`,
          content: `The barbarian city you raised at (${x},${y}) has turned back into a flat. ${home.name} holds it again, so you can raise a barbarian city there again.` });
        this.g.log.info(`The barbarian city ${p.name} raised at (${x},${y}) turned back into his flat`);
      } else { this.g.restoreTile(id); this.g.log.info(`The barbarian city raised at (${x},${y}) turned back into a flat`); }
      this.g.store.touch(); n++;
    }
    return n;
  }
  // Lords holding more valleys than their title allows (rules.valleys, when the cap comes down: Fox, Dec 3 2026, from
  // 100 a title level to 10) give up the extras when the server starts: the newest first (when it was taken, else its
  // place in its city's list), and each gets a report naming them. The number given up.
  releaseOverCap(now = this.g.now()){
    if (this.g.rules.valleys?.releaseOverCap === false) return 0;
    let n = 0;
    for (const p of Object.values(this.db.players)){
      const over = this.valleysHeld(p) - this.valleyCap(p);
      if (over <= 0) continue;
      const all = [];
      for (const c of this.g.castlesOf(p)) (c.valleys || []).forEach((id, i) => { if (this.isValley(id)) all.push({ c, id, i, at: Number(this.db.tiles[id]?.takenAt) || 0 }); });
      all.sort((a, b) => b.at - a.at || b.i - a.i);
      const gone = [];
      for (const v of all.slice(0, over)){
        const t = world.tileAt(this.g.store, v.id), r = this.giveUp(v.c, v.id);
        if (Array.isArray(r)) continue;
        const { x, y } = world.xy(v.id);
        gone.push(`${t.type === world.T.FLAT ? 'Flat' : VALLEY_NAME[t.type] || 'Valley'} Lv.${t.level || 1} (${x},${y}) of ${v.c.name}`);
      }
      if (!gone.length) continue;
      n += gone.length;
      const cap = this.valleyCap(p), shown = gone.slice(0, 60), more = gone.length - shown.length;
      this.g.reports?.add(p, { type: REPORT_TYPE.OTHER, title: `${gone.length} valley${gone.length === 1 ? '' : 's'} given up`,
        content: `A lord may now hold ${(this.g.rules.valleys?.perTitle ?? 10).toLocaleString('en-US')} valleys for each title level (flats don't count), so ${cap.toLocaleString('en-US')} for your title. You held ${(cap + over).toLocaleString('en-US')}, so the newest ${gone.length.toLocaleString('en-US')} were given up: ${shown.join(', ')}${more > 0 ? ` and ${more.toLocaleString('en-US')} more` : ''}.` });
      this.g.log.info(`${p.name} held ${cap + over} valleys, ${over} over his cap of ${cap}: gave up ${gone.length}`);
    }
    return n;
  }

  // ---------- coming home ----------
  home(a){
    const g = this.g, c = this.db.castles[a.castleId], p = this.db.players[a.playerId];
    delete this.list()[a.id];
    if (!c) return null;
    for (const [k, n] of Object.entries(a.troops)) c.troops[k] = addTroops(c.troops[k], n);
    for (const src of [a.carry, a.loot]) for (const [k, v] of Object.entries(src || {})) c.res[k] += v;
    const hero = g.heroes.find(c, a.heroId);
    if (hero && hero.status === HERO_STATUS.SENT) hero.status = HERO_STATUS.FREE;
    return { c, p, hero };
  }

  // ---------- taking a lord's city ----------
  // Why lord p can't take lord dp's city dc whose loyalty is 0, or null: his title needs a free city slot, and a lord
  // keeps at least one city, and one that isn't a Historic City (1.40.1; Fox, Dec 31 2026: "Players should not be able
  // to abandon cities and make it so they only have Historic Cities. This causes a problem retail had where a player
  // owns let's say Atlantis at 0,0 and it is their only city, so it can never be captured": his last ordinary city
  // is kept as his last city is, so his Historic Cities can always be taken).
  cantTakeCity(p, dp, dc = null){
    const g = this.g;
    if (g.castlesOf(dp).length <= 1) return `This is ${dp.name}'s last city, which can't be taken.`;
    if (dc && g.isOrdinaryCity(dc) && g.ordinaryCities(dp).length <= 1)
      return `This is ${dp.name}'s last city that isn't a Historic City, which can't be taken. His Historic Cities can be.`;
    const pending = Object.values(this.list()).filter(x => x.mission === MISSION.CONSTRUCT && x.direction === DIR.FORWARD && x.playerId === p.id).length;
    const max = g.quests.maxCities(p), have = p.castles.length + pending;
    if (have < max) return null;
    return have >= (g.rules.maxCities || 10) ? `You already rule ${p.castles.length} cities, the most a lord can hold.`
      : `As ${/^[AEIOU]/.test(g.quests.titleName(p)) ? 'an' : 'a'} ${g.quests.titleName(p)} you can rule ${max} ${max === 1 ? 'city' : 'cities'}. Earn the next title (Quests, Title) to conquer this one.`;
  }
  // The city changes hands: colonies tied to it end, its lord's armies out from it go home to his other city,
  // every hero left in it becomes the new lord's prisoner, and the army that took it moves in with its loot and hero.
  // The old lord's Marketplace orders there are cancelled (what they held goes back to its stores, which the new lord
  // takes), goods bought for it arrive at once, and transports and reinforcements on their way to it from other
  // lords turn back. Its buildings, their upgrades under way, its valleys and its stores go with it.
  takeCity(a, p, c, hero, dc, dp, now){
    const g = this.g;
    for (const r of [g.colonies.ofColony(dc), ...g.colonies.ofSuzerain(dc)].filter(Boolean)) g.colonies.drop(r);
    for (const o of g.market?.ordersOf(dc) || []) if (o.playerId === dp.id) g.market.cancel(dc, dp, o.id);
    for (const s of g.market?.shipsOf(dc) || []) g.market.deliver(s);
    const turned = new Set();
    for (const x of Object.values(this.list())){
      if (x.direction !== DIR.FORWARD || x.target !== dc.fieldId || x.playerId === p.id || ![MISSION.TRANS, MISSION.SEND].includes(x.mission)) continue;
      const owner = this.db.players[x.playerId];
      if (owner && !Array.isArray(this.recall(owner, x.id, now, true))) turned.add(owner);
    }
    for (const o of turned) if (o !== dp) g.pushArmies(o);
    const other = g.castlesOf(dp).find(x => x !== dc);
    for (const x of Object.values(this.list())){
      if (x.playerId !== dp.id || x.castleId !== dc.id) continue;
      x.castleId = other.id;
      const h = g.heroes.find(dc, x.heroId);
      if (h?.bound != null){ x.heroId = 0; continue; }   // (the city's ruler leaves the march: he stays with his city)
      if (h){ dc.heroes = g.heroes.list(dc).filter(y => y !== h); g.heroes.list(other).push(h); g.hh?.track(h, other); g.pushHero(other, h, 0); }
    }
    const captives = [];
    for (const h of [...g.heroes.list(dc)]){
      if (h.bound != null){ h.status = HERO_STATUS.FREE; continue; }   // (its ruler serves the new lord, there)
      if (h.status !== HERO_STATUS.SEIZED) captives.push(g.captives.capture(h, dc, dc, dp, now));
    }
    dp.castles = dp.castles.filter(id => id !== dc.id); p.castles.push(dc.id);
    dc.playerId = p.id;
    if (this.db.tiles[dc.fieldId]) this.db.tiles[dc.fieldId].playerId = p.id;
    dc.trainQ = {}; dc.wounded = {}; dc.policies = null; dc.loyalty = 100 - dc.taxRate;
    for (const [k, n] of Object.entries(a.troops)) if (n > 0) dc.troops[k] = addTroops(dc.troops[k], n);
    for (const [k, v] of Object.entries(a.loot || {})) dc.res[k] = (dc.res[k] || 0) + v;
    a.troops = {}; a.loot = null; a.carry = {};
    if (hero && c){
      if (hero.bound != null){ hero.status = HERO_STATUS.FREE; g.pushHero(c, hero, 2); }   // (a bound ruler goes home)
      else { c.heroes = g.heroes.list(c).filter(h => h !== hero); hero.status = HERO_STATUS.FREE; g.heroes.list(dc).push(hero); g.hh?.track(hero, dc); g.pushHero(c, hero, 1); }
    }
    g.store.touch();
    g.push(dp.id, 'server.CastleUpdate', { updateType: 1, castleBean: { id: dc.id, name: dc.name, fieldId: dc.fieldId } });
    g.pushCastle(dc, 0); g.pushPlayerInfo(p); g.pushPlayerInfo(dp); g.pushArmies(dp); g.pushTroops(c);
    g.effort.note(p, 'seize'); g.effort.note(p, 'captive', captives.length);
    g.log.info(`${p.name} took ${dp.name}'s ${dc.name}${captives.length ? `, capturing ${captives.map(h => h.name).join(', ')}` : ''}`);
    return { castle: dc, lord: dp, captives, captive: null, heldIn: null };
  }

  // ---------- incoming armies (the Beacon Tower) ----------
  // The city a march is heading for: the city on the tile, or the one holding the valley.
  targetCity(a){ const t = world.tileAt(this.g.store, a.target), id = t.type === world.T.CASTLE ? t.castleId : t.ownerCastle; return id ? this.db.castles[id] || null : null; }
  hostile(a){ return a.direction === DIR.FORWARD && [MISSION.SCOUT, MISSION.OCCUPY, MISSION.COLONIZE].includes(a.mission); }
  incoming(c){ return Object.values(this.list()).filter(a => a.playerId !== c.playerId && this.hostile(a) && this.targetCity(a) === c); }
  // Other lords' Scouts, attacks and Colonize marches on their way to lord p's cities and valleys, as the
  // target city's Beacon Tower sees them. The wiki's table: level 1 warns of the march, 2 its purpose, 3 the
  // arrival time, 4 the lord, 5 where it set out from, 6 the kinds of troops, 7 roughly how many, 8 exactly how
  // many, 9 the hero leading it (rules.beacon). What it can't see goes the way the client shows it unknown:
  // no name ("--"), field -1 ("(- -)"), no time ("- -").
  enemies(p){
    const out = [];
    for (const c of this.g.castlesOf(p)){
      const L = this.g.logic.level(c, 30);
      if (L >= 1) for (const a of this.incoming(c)) out.push(this.enemyBean(a, L));
    }
    return out.sort((x, y) => (x.reachTime || 0) - (y.reachTime || 0));
  }
  enemyBean(a, L){
    const b = this.bean(a), r = { purpose: 2, arrival: 3, lord: 4, origin: 5, kinds: 6, rough: 7, exact: 8, hero: 9, ...(this.g.rules.beacon || {}) }, at = k => L >= r[k];
    const troop = {};
    for (const t of Object.values(this.g.data.troops)){
      const n = Math.round((a.troops[t.field] || 0) * this.g.stratagems.armyShown(a));   // (Bluffing, Cover up Army Maneuvers)
      troop[t.field] = !n || !at('kinds') ? '0' : at('exact') ? String(n) : at('rough') ? String(this.scoutWord(n)) : '?';
    }
    return { ...b, missionType: at('purpose') ? b.missionType : 0, startTime: at('arrival') ? b.startTime : 0, reachTime: at('arrival') ? b.reachTime : 0,
      king: at('lord') ? b.king : null, startFieldId: at('origin') ? b.startFieldId : -1, startPosName: at('origin') ? b.startPosName : null,
      hero: at('hero') ? b.hero : null, heroLevel: at('hero') ? b.heroLevel : 0, heroid: 0, troop, resource: { food: 0, wood: 0, stone: 0, iron: 0, gold: 0 } };
  }

  // ---------- data for the client ----------
  typeOf(field){ return Object.values(this.g.data.troops).find(t => t.field === field)?.id || 0; }
  byType(troops, zeros = false){ const o = {}; for (const [f, n] of Object.entries(troops || {})) if (n > 0 || (zeros && n === 0)) o[this.typeOf(f)] = n; return o; }
  fortsByType(forts){ const o = {}; for (const x of Object.values(this.g.data.forts)) if ((forts || {})[x.field] > 0) o[x.id] = forts[x.field]; return o; }
  buildingSummary(c){
    const m = {};
    for (const b of Object.values(c.buildings)) if (b.level > 0) (m[b.typeId] = m[b.typeId] || []).push(b.level);
    return Object.entries(m).map(([type, lv]) => ({ type: Number(type), levels: lv.sort((x, y) => y - x).join(',') }));
  }
  bean(a){
    const g = this.g, p = this.db.players[a.playerId], c = this.db.castles[a.castleId], hero = c ? g.heroes.find(c, a.heroId) : null;
    const troop = {}; for (const t of Object.values(g.data.troops)) troop[t.field] = String(a.troops[t.field] || 0);
    const r = {}; for (const k of RES) r[k] = Math.floor((a.direction === DIR.BACK ? (a.loot?.[k] || 0) : 0) + (a.carry?.[k] || 0));
    return { armyId: a.id, missionType: a.mission, direction: a.direction, startTime: a.startTime, reachTime: a.reachTime, restTime: a.restTime || 0,
      startFieldId: a.from, targetFieldId: a.target, startPosName: this.placeName(a.from, false), targetPosName: this.placeName(a.target, false),
      targetKing: this.lordAt(a.target), hero: hero ? hero.name : '', heroLevel: hero ? hero.level : 0, heroid: hero ? hero.id : 0, king: p ? p.name : '', alliance: g.alliances.of(p)?.name || '', troop, resource: r, selected: false };
  }
  beans(p){ return this.of(p).map(a => this.bean(a)); }
}

module.exports = { ArmyLogic, MISSION, DIR, distance, VALLEY_RES, VALLEY_KIND, VALLEY_NAME, valleyBonus };
