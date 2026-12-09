'use strict';
// Academy research. What a lord learns counts in every city, and each city's Academy researches on its own: one
// topic at a time in a city, a topic in one city at a time (Fox, Nov 29 2026: a second city couldn't research while
// the first was; the client's Academy lists the lord's other cities' research projects beside its own, as live ran
// them side by side). p.researches: { castleId: { techId, level, castleId, startTime, endTime, cost } }.
// Costs, times and effects come from the client's research table.
const { TYPE } = require('./castle');

class ResearchLogic {
  constructor(data, rules, castleLogic){ this.data = data; this.rules = rules; this.castle = castleLogic; this.speed = castleLogic.speed; }

  // The mayor's intelligence: 0.14% off a whole point, as his politics does for building (live) and his attack for
  // training (the guide's 0.87 a hundred points); inferred for research.
  seconds(p, techId, L, mayorInt = 0){ const d = this.data.techs[techId]?.levels[L - 1]; return d ? Math.max(1, Math.floor(d.time / this.speed * Math.pow(this.rules.mayorStepPerPoint ?? 0.9986, Math.floor(mayorInt)))) : 0; }
  condition(c, p, techId, L){
    const d = this.data.techs[techId].levels[Math.min(L, 10) - 1];
    const buildings = [], techs = [];
    const academy = this.castle.level(c, TYPE.ACADEMY);
    const need = Math.max(L, this.rules.techAcademy?.[techId] || 1);
    buildings.push({ typeId: TYPE.ACADEMY, level: need, curLevel: academy, successFlag: academy >= need });
    const perLevel = this.rules.techBuildingPerLevel?.[techId];
    if (perLevel){ const cur = this.castle.level(c, perLevel); buildings.push({ typeId: perLevel, level: L, curLevel: cur, successFlag: cur >= L }); }
    if (L === 1) for (const [kind, id, level] of this.rules.techUnlock[techId] || []){
      if (kind === 'b'){ const cur = this.castle.level(c, id); buildings.push({ typeId: id, level, curLevel: cur, successFlag: cur >= level }); }
      else { const cur = this.castle.techLevel(p, id); techs.push({ id, level, curLevel: cur, successFlag: cur >= level }); }
    }
    return { buildings, techs, items: [], food: d.food, wood: d.wood, stone: d.stone, iron: d.iron, gold: d.gold, population: 0, time: this.seconds(p, techId, Math.min(L, 10), this.mayorBonus ? this.mayorBonus(c) : 0), destructTime: 0 };
  }
  // What a level of a research does, in percent, as this server applies it (the web Academy's tooltip shows the
  // current and next level's, Fox, Nov 29 2026): Military Science and Metal Casting take a step off the training
  // time a level (rules.militaryScienceStep 0.9: 10%, 19%, 27.1% ...), Construction off the build time, Stockpile
  // multiplies the Warehouses' capacity by its step a level (1.1: +10%, +21% ...); the others add the research
  // table's effect (Agriculture +10% a level, Military Tradition +5% ...).
  effectOf(techId, L){
    if (!(L > 0)) return 0;
    const R = this.rules, step = { 8: R.militaryScienceStep, 5: R.metalCastingStep ?? R.militaryScienceStep, 17: R.constructionStep, 15: R.stockpileStep }[techId];
    if (step) return Math.round((techId === 15 ? Math.pow(step, L) - 1 : 1 - Math.pow(step, L)) * 1000) / 10;
    return Number(this.data.techs[techId]?.levels[Math.min(L, 10) - 1]?.effect) || 0;
  }
  // The lord's research under way, by city (an older save's single p.research moves into it).
  all(p){
    if (p.research){ p.researches = { ...(p.researches || {}), [p.research.castleId]: p.research }; }
    if ('research' in p) delete p.research;
    return p.researches || (p.researches = {});
  }
  running(p){ return Object.values(this.all(p)); }
  inCity(p, castleId){ return this.all(p)[castleId] || null; }
  ofTech(p, techId){ return this.running(p).find(r => Number(r.techId) === Number(techId)) || null; }
  // o.effects: also the current and next level's effect (effect, nextEffect: null at level 10), for the web client.
  // A topic under way anywhere shows as researching, in its own city (castleId); this city's Academy takes no other
  // topic while it researches one.
  bean(c, p, techId, o = {}){
    const L = this.castle.techLevel(p, techId), here = this.inCity(p, c.id), r = this.ofTech(p, techId);
    const cond = this.condition(c, p, techId, Math.min(L + 1, 10));
    const met = cond.buildings.every(b => b.successFlag) && cond.techs.every(t => t.successFlag);
    const b = { typeId: techId, level: L, avalevel: this.castle.level(c, TYPE.ACADEMY), castleId: r ? r.castleId : c.id, permition: met && !here && !r && L < 10,
      conditionBean: cond, upgradeing: !!r, startTime: r ? r.startTime : 0, endTime: r ? r.endTime : 0, help: 0, enhancedstarlv: 0 };
    if (o.effects){ b.effect = this.effectOf(techId, L); b.nextEffect = L < 10 ? this.effectOf(techId, L + 1) : null; }
    // (what counts in this city: its Academy holds the lord's level to its own, castle.techLevel; the web Academy says so)
    b.cityLevel = this.castle.techLevel(p, techId, c); if (o.effects) b.cityEffect = this.effectOf(techId, b.cityLevel);
    return b;
  }
  list(c, p, o = {}){ return Object.keys(this.data.techs).map(Number).sort((a, b) => a - b).map(id => this.bean(c, p, id, o)); }

  start(c, p, techId, now){
    techId = Number(techId);
    if (!this.data.techs[techId]) return [-1, 'Unknown research.'];
    const here = this.inCity(p, c.id), there = this.ofTech(p, techId), name = id => String(this.data.techs[id]?.name || 'research').trim();
    if (here) return [-17, `This city's Academy is already researching ${name(here.techId)}.`];
    if (there) return [-17, `${name(techId)} is already being researched in another of your cities.`];
    const L = this.castle.techLevel(p, techId) + 1;
    if (L > 10) return [-36, 'That research is complete.'];
    const cond = this.condition(c, p, techId, L);
    const miss = cond.buildings.find(b => !b.successFlag) || cond.techs.find(t => !t.successFlag);
    if (miss) return [-8, miss.typeId ? `Requires ${this.castle.typeName(miss.typeId)} level ${miss.level}.` : `Requires ${this.data.techs[miss.id].name} level ${miss.level}.`];
    for (const k of ['food', 'wood', 'stone', 'iron', 'gold']) if (c.res[k] < cond[k]) return [-1, `Not enough ${k === 'wood' ? 'lumber' : k}.`];
    for (const k of ['food', 'wood', 'stone', 'iron', 'gold']) c.res[k] -= cond[k];
    this.all(p)[c.id] = { techId, level: L, castleId: c.id, startTime: now, endTime: now + cond.time * 1000, cost: cond };
    return null;
  }
  // Cancel a city's research (castleId; without one, the only one under way), part of its cost back to that city.
  cancel(p, castlesById, castleId = null){
    const all = this.all(p), list = Object.values(all);
    const r = castleId != null ? all[castleId] : list.length === 1 ? list[0] : null;
    if (!r) return [-26, 'Nothing is being researched.'];
    const c = castlesById[r.castleId];
    if (c) for (const k of ['food', 'wood', 'stone', 'iron', 'gold']) c.res[k] += Math.floor(r.cost[k] * this.rules.researchCancelRefundRate);
    delete all[r.castleId];
    return null;
  }
  // Every research that has finished: its level is the lord's. Returns them ([] if none).
  completeDue(p, now){
    const done = [];
    for (const r of this.running(p)) if (r.endTime <= now){ p.techs[r.techId] = Math.max(p.techs[r.techId] || 0, r.level); delete p.researches[r.castleId]; done.push(r); }
    return done;
  }
  nextEnd(p){ return Math.min(Infinity, ...this.running(p).map(r => r.endTime)); }
}

module.exports = { ResearchLogic };
