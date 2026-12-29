'use strict';
const { centsRate, fmt } = require('./nocents');
const shop = require('./goldshop');
// Building queues (the client's Queue Upgrade button and its queue offers). Live, with Bernini's Hammer:
//   "Allows the queuing of 1 or more buildings for construction per Title, up to a maximum of 10. For example,
//   Barons may queue up to 4 buildings for construction. Each building added to the queue consumes 1 Bernini's
//   Hammer." Fox (live): the limit is per city, queuing pays the building's cost there and then (a building you
//   can't afford can't be queued), and a cancelled queue entry's hammer is used up.
// While the builders are busy, a building (a new one, the next level of one, or demolishing a level) joins the city's
// queue; when a builder is free the first entry starts. An entry whose requirements still aren't met then is dropped
// ("building queue canceled for requirement not met!"). The client offers a queue when a build is refused with -48
// (builders busy, or the Town Hall too low) or -8 (another requirement), and asks to buy a hammer when there's none.
// Age of War: every city queues up to rules.buildQueue.max (25; 10 before Dec 12 2026) whatever the lord's title, and
// needs no hammer (Fox, Dec 5 2026; the hammer is retired: rules.retiredItems). perTitle and hammer bring back the live
// rules. The player can put the queue in any order (Fox, Dec 12 2026: "let's allow players to click and drag to
// rearrange their build ques"): reorder. An entry whose building is still being worked on waits for it instead of
// starting (and being dropped as "the building changed"); the entries behind it go first.
const { STATUS, TYPE } = require('./castle');
const DEMOLISH = 0, UPGRADE = 1;
const EV = { ADD: 1, UPDATE: 2, REMOVE: 3, DROPPED: 4 };   // BuildingConstants.STATUS_QUEUE_*
const HAMMER = 'player.queue.building', ERR_QUEUE = -201, NONE = Object.freeze([]);

class BuildQueue {
  constructor(game){ this.g = game; }
  get rules(){ return this.g.rules.buildQueue || {}; }
  get logic(){ return this.g.logic; }
  enabled(){ return this.rules.enabled !== false; }
  list(c){ return c.buildQ || NONE; }   // (a city gets its list when something is first queued)
  // rules.buildQueue.max a city (25); with perTitle, 1 for a Civilian and one more for each title, at most max.
  limit(p){ const max = this.rules.max ?? 25; return this.rules.perTitle ? Math.min(max, (p?.title || 0) + 1) : max; }
  // The error when city c's queue has no room left (null while it has, or queues are off). The builders answer with it
  // too when they're busy, so a full queue is said straight away rather than after offering to queue (Fox, Dec 5 2026:
  // "I need a notification when the player tries to que a building but the que is full").
  fullError(c, p){
    if (!this.enabled()) return null;
    const max = this.limit(p); if (this.list(c).length < max) return null;
    return [ERR_QUEUE, this.rules.perTitle ? `Your title lets each city queue ${max} building${max === 1 ? '' : 's'}, and this one's queue is full.` : `A city can queue ${max} building${max === 1 ? '' : 's'}, and this one's queue is full.`];
  }

  // ---------- beans ----------
  // How long the entry will take: the time it had when it was queued (q.secs; Fox, Dec 5 2026: "it should use the
  // current build time. If I que a building and then remove the mayor, the build time should remain the same"), less
  // speed-ups. (An entry from before 1.10.3 has no q.secs: the time as it is now.)
  fullSeconds(c, p, q){
    if (q.secs != null) return q.secs;
    const L = this.logic;
    return q.kind === DEMOLISH ? L.destructCondition(c, p, q.typeId, q.level + 1).destructTime : L.buildSeconds(p, q.typeId, q.level, c);
  }
  seconds(c, p, q){ return Math.max(0, Math.round(this.fullSeconds(c, p, q) - (q.saved || 0))); }
  bean(c, q, status = EV.ADD){
    const p = this.g.playerOf(c);
    return { id: q.id, positionId: q.pos, typeId: q.typeId, level: q.level, queueType: q.kind, costTime: this.seconds(c, p, q), name: this.logic.typeName(q.typeId), status, ...(q.auto ? { automated: true } : {}) };
  }
  beans(c){ return this.list(c).map(q => this.bean(c, q)); }
  push(c, q, ev){ this.g.push(c.playerId, 'server.BuildingQueueUpdate', { castleId: c.id, buildingQueueBean: this.bean(c, q, ev) }); }

  // What a plot will hold once the work under way on it is done (busy: a building is being built or demolished there).
  base(c, pos){
    const b = c.buildings[pos];
    let level = b ? b.level : 0;
    if (b?.status === STATUS.UPGRADING) level += 1;
    if (b?.status === STATUS.DESTRUCTING) level -= 1;
    return { typeId: b ? b.typeId : null, level, busy: !!b?.status };
  }
  // Whether queue entry q can follow s (a plot's base, or what the entry before it there leaves), as add() queues them:
  // a new building on an empty plot, the next level of what's there, one level off it.
  follows(s, q){
    const typeId = s.level > 0 || s.busy ? s.typeId : null;
    if (q.kind === DEMOLISH) return typeId === q.typeId && s.level === q.level + 1;
    return q.level === 1 ? s.level === 0 && (typeId == null || typeId === q.typeId) : typeId === q.typeId && s.level === q.level - 1;
  }
  // 1.18.6: drop the entries that can no longer start. Calling off a queued new building (or a building's work being
  // cancelled or dropped) left its later levels queued for an empty plot until a builder came free; the client then
  // showed that plot as "This plot is now empty." with no way to build on it (a mobile player, Dec 17 2026).
  prune(c, p){
    const list = this.list(c); if (!list.length) return 0;
    const at = new Map(), gone = [];
    for (const q of list){
      const s = at.get(q.pos) || this.base(c, q.pos);
      if (this.follows(s, q)) at.set(q.pos, { typeId: q.typeId, level: q.level, busy: s.busy });
      else { gone.push(q); at.set(q.pos, s); }
    }
    for (const q of gone){
      this.drop(c, q, EV.DROPPED);
      this.g.log.info(`${c.name}: queued ${this.logic.typeName(q.typeId)} level ${q.level} dropped (nothing to build it on)`);
      if (p) this.g.journal?.add(p, 'build', `Queued ${q.kind === DEMOLISH ? `demolishing ${this.logic.typeName(q.typeId)}` : `${this.logic.typeName(q.typeId)} level ${q.level}`} in ${c.name} was dropped (what it built on was called off); its cost came back.`, c);
    }
    return gone.length;
  }
  // What a plot will hold once the work on it and its queue entries are done.
  projected(c, pos){
    const b = c.buildings[pos];
    let typeId = b ? b.typeId : null, level = b ? b.level : 0;
    if (b?.status === STATUS.UPGRADING) level += 1;
    if (b?.status === STATUS.DESTRUCTING) level -= 1;
    for (const q of this.list(c)) if (q.pos === pos){ typeId = q.typeId; level = q.level; }
    return { typeId: level > 0 || b?.status ? typeId : null, level };
  }
  // A building or research it still needs, or null (resources and items were paid when it was queued).
  missing(c, p, typeId, L){
    if (L > this.logic.maxLevelOf(c, typeId)) return `${this.logic.typeName(typeId)} is already at the highest level.`;
    const cond = this.logic.condition(c, p, typeId, L);
    const b = cond.buildings.find(x => !x.successFlag); if (b) return `Requires ${this.logic.typeName(b.typeId)} level ${b.level}.`;
    const t = (cond.techs || []).find(x => !x.successFlag); if (t) return `Requires ${this.g.data.techs[t.id]?.name?.trim() || 'research'} level ${t.level}.`;
    return null;
  }

  // ---------- queueing ----------
  // kind UPGRADE: build typeId on an empty plot, or the next level of what's there; DEMOLISH: take one level off.
  add(c, p, kind, typeId, pos, now){
    if (!this.enabled()) return [ERR_QUEUE, 'Building queues are turned off on this server.'];
    const L = this.logic, list = this.list(c);
    pos = Number(pos); typeId = Number(typeId);
    if (!L.busy(c, p)) return [ERR_QUEUE, 'Your builders are free, so there is nothing to queue behind: build it now.'];
    const full = this.fullError(c, p); if (full) return full;
    const cur = this.projected(c, pos);
    let level, cond = null;
    if (kind === DEMOLISH){
      if (!cur.typeId || cur.level <= 0) return [ERR_QUEUE, 'Cant queue for this building anymore.'];
      if (cur.typeId === TYPE.TOWN_HALL || cur.typeId === TYPE.WALLS) return [-45, `The ${cur.typeId === TYPE.WALLS ? 'Walls' : 'Town Hall'} cannot be demolished.`];
      typeId = cur.typeId; level = cur.level - 1;
    } else {
      if (cur.typeId == null){
        if (!this.g.data.buildings[typeId]) return [-30, 'Unknown building type.'];
        const err = L.placeError(c, pos, typeId); if (err) return [-4, err];
        const planned = t => Object.values(c.buildings).some(b => b.typeId === t && (b.level > 0 || b.status)) || list.some(q => q.typeId === t);
        if (this.g.rules.uniqueTypes.includes(typeId) && planned(typeId)) return [-3, `You can only have one ${L.typeName(typeId)}.`];
        const cap = L.typeLimit(typeId);
        if (cap != null && L.plotsOf(c, typeId, list).size >= cap) return [-3, L.limitText(typeId, cap)];
        level = 1;
      } else { typeId = cur.typeId; level = cur.level + 1; }
      if (level > this.logic.maxLevelOf(c, typeId)) return [-57, 'Cant queue for this building anymore.'];
      cond = L.condition(c, p, typeId, level);
      for (const k of ['food', 'wood', 'stone', 'iron']) if (c.res[k] < cond[k]) return [-1, `Not enough ${k === 'wood' ? 'lumber' : k} to queue ${L.typeName(typeId)} level ${level}.`];
      if (cond.population && c.pop < cond.population) return [-10, 'Not enough idle population.'];
      const item = (cond.items || []).find(i => !i.successFlag); if (item) return [-8, `Level ${level} needs ${item.num} ${item.name || item.id}.`];
    }
    // The hammer (with rules.buildQueue.hammer): the lord's own, or one bought for its price ("Do you want to buy and
    // use one?").
    const items = this.g.items, price = this.g.data.items[HAMMER]?.price || 5, hammer = this.rules.hammer === true;
    let bought = 0;
    // (no cents: the gold shop's price, goldshop.js)
    const rate = centsRate(this.g.rules), hi = this.g.data.items[HAMMER], gold = !rate ? 0 : hi ? shop.priceOf(this.g.rules, hi) : Math.round(price * rate);
    if (!hammer);
    else if (!items.has(p, HAMMER)){
      if (rate){
        if (this.g.goldPool(p) < gold) return [-28, `You need a Bernini's Hammer to queue this building (${fmt(gold)} gold); your cities have ${fmt(this.g.goldPool(p))}.`];
        this.g.payGold(p, gold, c, "Bernini's Hammer");
      } else {
        if ((p.coins || 0) < price) return [-28, `You need a Bernini's Hammer to queue this building (${price} cents); you have ${p.coins || 0} cents.`];
        p.coins -= price; bought = price;
      }
    } else items.take(p, HAMMER);
    // (the cost is paid now, and comes back if the entry is called off or dropped; the time is fixed now too)
    if (cond) L.pay(c, cond, -1, 1, p);
    c.buildQSeq = (c.buildQSeq || 0) + 1;
    const secs = kind === DEMOLISH ? L.destructCondition(c, p, typeId, level + 1).destructTime : cond.time;
    const q = { id: c.buildQSeq, pos, typeId, level, kind, cost: cond ? { food: cond.food, wood: cond.wood, stone: cond.stone, iron: cond.iron } : null, secs, saved: 0, at: now };
    (c.buildQ = c.buildQ || []).push(q);
    this.g.store.touch();
    return { q, bought, items: [...(hammer ? [HAMMER] : []), ...((cond?.items || []).map(i => i.id))] };
  }
  find(c, id){ return this.list(c).find(q => q.id === Number(id)) || null; }
  // Put city c's queue in the order of ids (every queued entry's id, once). A building's own entries keep their order
  // among the places they're moved to (its next level can't come before the level it builds on): moving a building's
  // level 7 above its level 6 moves the level 6 up there, and the 7 takes the 6's old place.
  reorder(c, ids){
    const list = this.list(c), byId = new Map(list.map(q => [q.id, q]));
    const order = Array.isArray(ids) ? ids.map(Number) : [];
    if (order.length !== list.length || new Set(order).size !== order.length || !order.every(id => byId.has(id)))
      return [ERR_QUEUE, 'The build queue changed meanwhile; try again.'];
    const moved = order.map(id => byId.get(id)), own = new Map();
    for (const q of list){ if (!own.has(q.pos)) own.set(q.pos, []); own.get(q.pos).push(q); }
    const next = moved.map(q => own.get(q.pos).shift());
    if (next.every((q, i) => q === list[i])) return {};
    list.splice(0, list.length, ...next);
    this.g.store.touch();
    return {};
  }
  // Called off before it starts: the cost comes back as a cancelled construction's does; a hammer doesn't.
  cancel(c, id){
    const q = this.find(c, id); if (!q) return [ERR_QUEUE, 'That building is no longer queued.'];
    this.drop(c, q, EV.REMOVE);
    this.prune(c, this.g.playerOf(c));   // (its later levels go with it)
    return {};
  }
  drop(c, q, ev){
    const list = this.list(c), i = list.indexOf(q); if (i >= 0) list.splice(i, 1);
    if (q.cost) this.logic.pay(c, q.cost, 1, this.g.rules.cancelRefundRate ?? 1);
    this.push(c, q, ev);
    this.g.store.touch();
  }
  // Speed-ups and Instant Build on a queued building take the time off before it starts.
  speedup(c, p, id, itemId){
    const q = this.find(c, id); if (!q) return [ERR_QUEUE, 'That building is no longer queued.'];
    const left = this.seconds(c, p, q) * 1000;
    const s = this.g.items.speedup(p, String(itemId || ''), left, this.g.items.coinsFor(left));
    if (s.err) return [-44, s.err];
    if (s.item) this.g.items.take(p, s.item);
    if (s.coins) p.coins -= s.coins;
    q.saved = (q.saved || 0) + (left - Math.max(0, s.reduce(left))) / 1000;
    this.g.store.touch();
    this.push(c, q, EV.UPDATE);
    return { item: s.item, coins: s.coins };
  }
  coinsNeed(c, p, id){ const q = this.find(c, id); return q ? this.g.items.coinsFor(this.seconds(c, p, q) * 1000) : 0; }

  // ---------- running the queue ----------
  // 0 when a builder is free and something queued can start (the tick then starts it), else Infinity.
  due(c){ return this.list(c).length && !this.logic.busy(c, this.g.playerOf(c)) && this.next(c) >= 0 ? 0 : Infinity; }
  // The first entry that can start now: not one whose building is still being worked on (it waits for that, and so do
  // the building's later entries).
  next(c){ return this.list(c).findIndex(q => (c.buildings[q.pos]?.status ?? STATUS.NORMAL) === STATUS.NORMAL); }
  // Start (or drop) queued buildings while a builder is free. Returns how many entries left the queue.
  advance(c, p, now, notify = true){
    const list = this.list(c); let n = 0;
    while (list.length && !this.logic.busy(c, p) && n < 20){
      const i = this.next(c); if (i < 0) break;
      const q = list[i];
      // It starts when a builder came free: when a building finished after it was queued (catching up after time
      // away, that can be a while ago), else now (a cancelled build, Gundulf's Compass).
      const at = (c.freeAt || 0) > (q.at || 0) ? Math.min(now, c.freeAt) : now;
      const why = this.start(c, p, q, at);
      n++;
      if (why){
        this.drop(c, q, EV.DROPPED);
        this.g.log.info(`${c.name}: queued ${this.logic.typeName(q.typeId)} level ${q.level} dropped (${why})`);
        this.g.journal?.add(p, 'build', `Queued ${this.logic.typeName(q.typeId)} level ${q.level} in ${c.name} was dropped (${why}); its cost came back.`, c);
        continue;
      }
      this.g.journal?.add(p, 'build', `Started queued ${q.kind === DEMOLISH ? `demolishing ${this.logic.typeName(q.typeId)}` : `${this.logic.typeName(q.typeId)} level ${q.level}`} in ${c.name}.`, c);
      list.splice(list.indexOf(q), 1);
      this.g.store.touch();
      if (notify){ this.g.pushBuilding(c, q.pos); this.push(c, q, EV.REMOVE); }
    }
    return n;
  }
  // Put the entry to work; returns why it can't start, or null.
  start(c, p, q, at){
    const L = this.logic, b = c.buildings[q.pos];
    if (q.kind === DEMOLISH){
      if (!b || b.typeId !== q.typeId || b.status !== STATUS.NORMAL || b.level !== q.level + 1) return 'the building changed';
      Object.assign(b, { status: STATUS.DESTRUCTING, startTime: at, endTime: at + this.seconds(c, p, q) * 1000, cost: null });
      return null;
    }
    const fresh = q.level === 1 && (!b || (b.level === 0 && b.status === STATUS.NORMAL));
    if (fresh){
      if (L.placeError(c, q.pos, q.typeId)) return 'the plot can\'t take it';
      if (this.g.rules.uniqueTypes.includes(q.typeId) && Object.entries(c.buildings).some(([pos, x]) => Number(pos) !== q.pos && x.typeId === q.typeId && (x.level > 0 || x.status))) return 'one is already built';
      const cap = L.typeLimit(q.typeId), others = L.plotsOf(c, q.typeId); others.delete(q.pos);
      if (cap != null && others.size >= cap) return `the city has its ${cap} already`;
    } else if (!b || b.typeId !== q.typeId || b.status !== STATUS.NORMAL || b.level !== q.level - 1) return 'the building changed';
    const miss = this.missing(c, p, q.typeId, q.level); if (miss) return miss;
    const secs = this.seconds(c, p, q);
    const work = { status: STATUS.UPGRADING, startTime: at, endTime: at + secs * 1000, cost: q.cost ? { ...q.cost, items: [] } : null };
    if (fresh) c.buildings[q.pos] = { typeId: q.typeId, level: 0, ...work };
    else Object.assign(b, work);
    return null;
  }
}

module.exports = { BuildQueue, QUEUE: { DEMOLISH, UPGRADE, EV, HAMMER } };
