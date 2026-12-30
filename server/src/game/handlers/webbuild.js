'use strict';
// Building Goals (buildauto.*; 1.23.0, Fox, Dec 24 2026: "Can we expand the automation feature and add a feature for
// buildings? I want to be able to select que limit, which buildings, and how many. And it should be able to build and
// downgrade/delete buildings."): the web client's third automation, per city and run on the server while the lord is
// away. Up to 20 rows, one per building type, each with how many the city should have (Count) and at what level
// (Level), and Remove Extra ("Type: Barracks Count:10 level:10 Remove extra checkbox. If a player had 20, it would
// demolish until they only had 10 remaining"): with it, the extra buildings of that type are demolished, the lowest
// first, and any kept one above the target level is lowered to it. The rows take turns, one step each ("Round-robin"):
//   1. with Remove Extra, one level off the lowest extra building;
//   2. else a new building on a free plot, while the city has fewer than Count;
//   3. else the next level of the lowest kept building below Level;
//   4. else, with Remove Extra, one level off the highest kept building above Level.
// What the city has is counted as it will be once the work under way and its build queue are done. A free builder
// starts a step at once; with the builders busy, it goes in the city's build queue (paid for now, as when the lord
// queues it), up to the city's Queue Limit of entries put there by Building Goals (q.auto; "Its own entries"). A step
// that the city can't pay for or that needs another building or research waits, and the next row has its turn. The
// Town Hall and Walls are only raised, never demolished. A Bernini's Hammer is never bought for it (rules.buildQueue
// .hammer): it queues only with one in hand. Kept as c.buildAuto = { enabled, queueLimit, rows: [{ type, count, level,
// removeExtra }], rr, autoFinish } (rr: the row whose turn is next).
// Auto complete when under 5 minutes (1.24.0; Fox, Dec 24 2026: "In the new building menu, include a checkmark for
// "auto complete when under 5 minutes""): the free finish the lord could click himself (rules.freeSpeedupSeconds; none
// when rules.freeSpeedupOff names 'build'), taken for him as soon as a building or demolition in the city has that
// long left: his own work as well as Building Goals', and whether or not Building Goals is on.
const { TYPE, STATUS } = require('../castle');
const { QUEUE } = require('../buildQueue');

module.exports = (game, H) => {
  const { logic } = game, Q = game.buildQueue;
  const ROWS = 20, MAX_LEVEL = 20, DEFAULT_LIMIT = 5;
  const FIXED = { [TYPE.TOWN_HALL]: -1, [TYPE.WALLS]: -2 };   // (their own plots; never demolished)
  const isFixed = t => FIXED[t] != null;
  const types = () => [...game.rules.insideTypes, ...game.rules.outsideTypes, TYPE.TOWN_HALL, TYPE.WALLS].filter((t, i, a) => game.data.buildings[t] && a.indexOf(t) === i);
  const outside = t => game.rules.outsideTypes.includes(t);
  // How many of a type a city can have: one Town Hall, Walls or unique building; the type's limit; else its plots.
  const capOf = t => (isFixed(t) || game.rules.uniqueTypes.includes(t) ? 1 : logic.typeLimit(t) ?? (outside(t) ? 41 : 32));
  const topLevel = (c, t) => Math.min(logic.maxLevelOf(c, t), game.data.buildings[t]?.levels.length || game.rules.maxLevel);
  const cfg = c => c.buildAuto || (c.buildAuto = { enabled: false, queueLimit: DEFAULT_LIMIT, rows: [], rr: 0 });
  const own = c => Q.list(c).filter(q => q.auto).length;
  const limitOf = (c, p, a = cfg(c)) => Math.max(0, Math.min(Q.limit(p), Math.floor(Number(a.queueLimit)) || 0));
  const resName = k => (k === 'wood' ? 'lumber' : k);
  const freeMs = () => ((game.freeSpeedupOff?.() || []).includes('build') ? 0 : Math.max(0, Number(game.rules.freeSpeedupSeconds) || 0) * 1000);
  // Finish what has the free finish's time or less left (and what the queue then starts, if that's as short).
  const finishShort = (c, p, now) => {
    const ms = freeMs(); if (!ms) return 0;
    let n = 0;
    for (let round = 0; round < 30; round++){
      const due = Object.values(c.buildings).filter(b => b.status && b.endTime > now && b.endTime - now <= ms);
      if (!due.length) break;
      for (const b of due){
        const up = b.status === STATUS.UPGRADING;
        b.endTime = now; n++;
        game.journal?.add(p, 'auto', `Auto complete finished ${up ? `${logic.typeName(b.typeId)} level ${b.level + 1}` : `demolishing ${logic.typeName(b.typeId)} to level ${b.level - 1}`} in ${c.name} (the free last ${Math.round(ms / 60000)} minutes).`, c);
      }
      game.completeDue(c, true);
    }
    if (n) game.store.touch();
    return n;
  };

  // Every plot as it will be once its work and queue entries are done: pos -> { typeId, level }.
  const plots = c => {
    const at = new Map();
    for (const pos of new Set([...Object.keys(c.buildings).map(Number), ...Q.list(c).map(q => q.pos)])) at.set(pos, Q.projected(c, pos));
    return at;
  };
  const freePlot = (c, at, t) => {
    if (isFixed(t)) return at.get(FIXED[t])?.typeId == null ? FIXED[t] : null;
    const [from, to] = outside(t) ? [1001, 1000 + logic.outsideSlots(c)] : [0, 31];
    let busy = null;
    for (let pos = from; pos <= to; pos++){
      if (at.get(pos)?.typeId != null) continue;
      if (!Q.list(c).some(q => q.pos === pos) && !c.buildings[pos]?.status) return pos;
      busy ??= pos;   // (free once the work there is done: queued behind it)
    }
    return busy;
  };
  // Why step s can't be taken now (null: it can): requirements, then what it costs.
  const blocker = (c, p, s) => {
    if (s.kind === QUEUE.DEMOLISH) return null;
    const miss = Q.missing(c, p, s.typeId, s.level); if (miss) return miss;
    const cond = logic.condition(c, p, s.typeId, s.level);
    for (const k of ['food', 'wood', 'stone', 'iron']) if (c.res[k] < cond[k]) return `Needs more ${resName(k)}.`;
    if (cond.population && c.pop < cond.population) return 'Needs more idle population.';
    const item = (cond.items || []).find(i => !i.successFlag); if (item) return `Level ${s.level} needs ${item.num} ${item.name || item.id}.`;
    return null;
  };
  // A plot nobody is working on, with nothing queued for it: a step there can start on a free builder now, and its
  // queue entries don't wait behind another building's.
  const idlePlot = (c, pos) => !c.buildings[pos]?.status && !Q.list(c).some(q => q.pos === pos);
  // Of the buildings a step could go to (best first), the first idle one, else the best (1.36.1; Gario, Dec 29 2026:
  // "I have 2 builders. The auto build I have it to destroy farms and then build other stuff. But it gets stuck doing
  // just 1 builder demolishing"; Fox: "The auto build feature is not utilizing double build slots when demolishing
  // extra buildings." The building being demolished stays the lowest, so every step went to its plot and queued
  // behind it while the second builder stood idle).
  const pick = (c, list) => list.find(x => idlePlot(c, x.pos)) || list[0];
  // Row r's next step: { kind, pos, typeId, level } (level: what the plot will be after it), or { done } or { wait }.
  const stepOf = (c, p, at, r) => {
    const t = r.type, want = Math.min(r.count, capOf(t)), lvl = Math.min(r.level, topLevel(c, t)), cut = r.removeExtra && !isFixed(t);
    const mine = [...at].filter(([, s]) => s.typeId === t && s.level > 0).map(([pos, s]) => ({ pos, level: s.level }))
      .sort((a, b) => b.level - a.level || a.pos - b.pos);
    const keep = mine.slice(0, want), extra = mine.slice(want);
    let s = null;
    if (cut && extra.length){ const x = pick(c, [...extra].reverse()); s = { kind: QUEUE.DEMOLISH, pos: x.pos, typeId: t, level: x.level - 1 }; }
    else if (keep.length < want){
      const pos = freePlot(c, at, t);
      if (pos == null) return { wait: outside(t) ? 'No free plot outside the walls.' : 'No free plot in the city.' };
      s = { kind: QUEUE.UPGRADE, pos, typeId: t, level: 1 };
    } else {
      const low = pick(c, keep.filter(x => x.level < lvl).sort((a, b) => a.level - b.level || a.pos - b.pos));
      const high = cut && pick(c, keep.filter(x => x.level > lvl).sort((a, b) => b.level - a.level || a.pos - b.pos));
      if (low) s = { kind: QUEUE.UPGRADE, pos: low.pos, typeId: t, level: low.level + 1 };
      else if (high) s = { kind: QUEUE.DEMOLISH, pos: high.pos, typeId: t, level: high.level - 1 };
      else return { done: true };
    }
    const why = blocker(c, p, s);
    return why ? { wait: why, step: s } : s;
  };
  const what = s => (s.kind === QUEUE.DEMOLISH ? `demolishing ${logic.typeName(s.typeId)} to level ${s.level}` : `${logic.typeName(s.typeId)} level ${s.level}`);

  // Take step s: now if a builder is free and nothing waits on its plot, else in the queue. Returns why not, or null.
  const take = (c, p, a, s, now) => {
    const b = c.buildings[s.pos], waiting = Q.list(c).some(q => q.pos === s.pos);
    if (!logic.busy(c, p) && !waiting && !b?.status){
      const err = s.kind === QUEUE.DEMOLISH ? logic.destruct(c, p, s.pos, now)
        : b && b.level > 0 ? logic.upgrade(c, p, s.pos, now) : logic.newBuilding(c, p, s.pos, s.typeId, now);
      if (err) return err[1];
      game.store.touch();
      game.pushBuilding(c, s.pos);
      game.pushResources(c);
      game.journal?.add(p, 'auto', `Building Goals started ${what(s)} in ${c.name}.`, c);
      return null;
    }
    if (!Q.enabled()) return 'Building queues are off.';
    if (own(c) >= limitOf(c, p, a)) return 'Queue limit reached.';
    if (Q.rules.hammer === true && !game.items.has(p, QUEUE.HAMMER)) return "Queueing needs a Bernini's Hammer.";
    const r = Q.add(c, p, s.kind, s.typeId, s.pos, now);
    if (Array.isArray(r)) return r[1];
    r.q.auto = 1;
    Q.push(c, r.q, QUEUE.EV.ADD);
    game.pushResources(c);
    game.journal?.add(p, 'auto', `Building Goals queued ${what(s)} in ${c.name}.`, c);
    return null;
  };
  const tick = (c, p, now) => {
    const a = c.buildAuto;
    if (!a) return 0;
    const finished = a.autoFinish ? finishShort(c, p, now) : 0;
    if (!a.enabled || !a.rows?.length) return finished;
    let done = 0;
    while (done < 30){
      if (logic.busy(c, p) && (!Q.enabled() || own(c) >= limitOf(c, p, a) || Q.fullError(c, p))) break;
      const at = plots(c), n = a.rows.length;
      let moved = false;
      for (let k = 0; k < n && !moved; k++){
        const i = ((Number(a.rr) || 0) + k) % n, s = stepOf(c, p, at, a.rows[i]);
        if (s.done || s.wait || take(c, p, a, s, now)) continue;
        a.rr = (i + 1) % n; moved = true;
      }
      if (!moved) break;
      done++;
      if (a.autoFinish) finishShort(c, p, now);
    }
    if (done) game.store.touch();
    return finished + done;
  };
  game.buildAuto = { tick };

  // ---------- the window ----------
  const rowStatus = (c, p, at, r, on, full) => {
    const t = r.type, plan = [...at].filter(([, s]) => s.typeId === t && s.level > 0);
    const built = Object.values(c.buildings).filter(b => b.typeId === t && b.level > 0);
    const working = plan.some(([pos]) => c.buildings[pos]?.status || Q.list(c).some(q => q.pos === pos));
    const s = stepOf(c, p, at, r), lvl = Math.min(r.level, topLevel(c, t));
    const status = s.done ? (working ? { key: 'work', text: 'Building' } : { key: 'done', text: 'Done' })
      : !on ? { key: 'off', text: 'Off' }
      : s.wait ? { key: 'wait', text: s.wait }
      : { key: 'next', text: `Next: ${s.kind === QUEUE.DEMOLISH ? `demolish to Lv ${s.level}` : `Lv ${s.level}`}${full ? ' (queue full)' : ''}` };
    return { have: built.length, atLevel: built.filter(b => b.level >= lvl).length, planned: plan.length, topLevel: topLevel(c, t), status };
  };
  const reply = (c, p) => {
    const a = cfg(c), at = plots(c), full = logic.busy(c, p) && (!Q.enabled() || own(c) >= limitOf(c, p, a) || !!Q.fullError(c, p));
    return {
      enabled: !!a.enabled, autoFinish: !!a.autoFinish, freeSeconds: freeMs() / 1000, queueLimit: limitOf(c, p, a), queueMax: Q.limit(p), queueOn: Q.enabled(), queued: Q.list(c).length, queuedAuto: own(c),
      rows: a.rows.map(r => ({ ...r, ...rowStatus(c, p, at, r, !!a.enabled, full) })),
      types: types().map(t => {
        const lv = Object.values(c.buildings).filter(b => b.typeId === t && b.level > 0).map(b => b.level);
        return { id: t, name: logic.typeName(t), max: capOf(t), maxLevel: topLevel(c, t), fixed: isFixed(t), outside: outside(t), have: lv.length, top: lv.length ? Math.max(...lv) : 0 };
      }),
      cities: game.castlesOf(p).map(x => ({ id: x.id, enabled: !!x.buildAuto?.enabled })),
    };
  };
  const cleanRows = list => {
    const ok = new Set(types()), seen = new Set(), rows = [];
    for (const r of Array.isArray(list) ? list : []){
      const t = Math.floor(Number(r?.type));
      if (!ok.has(t) || seen.has(t) || rows.length >= ROWS) continue;
      seen.add(t);
      rows.push({ type: t, count: isFixed(t) ? 1 : Math.max(0, Math.min(capOf(t), Math.floor(Number(r.count)) || 0)),
        level: Math.max(1, Math.min(MAX_LEVEL, game.data.buildings[t]?.levels.length || MAX_LEVEL, Math.floor(Number(r.level)) || 1)),
        removeExtra: !isFixed(t) && !!r.removeExtra });
    }
    return rows;
  };

  H['buildauto.getConfig'] = (conn, d, cmd) => { const c = game.castleOr(conn, cmd, d.castleId); if (c) game.reply(conn, cmd, reply(c, conn.player)); };
  H['buildauto.saveConfig'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    if (d.rows != null && (!Array.isArray(d.rows) || d.rows.length > ROWS)) return game.fail(conn, cmd, -1, `Up to ${ROWS} buildings.`);
    const p = conn.player, rows = d.rows != null ? cleanRows(d.rows) : null;
    const limit = d.queueLimit != null ? Math.max(0, Math.min(Q.limit(p), Math.floor(Number(d.queueLimit)) || 0)) : null;
    const cities = game.saveCities(p, c, d);
    const fin = d.autoFinish != null ? !!d.autoFinish : !!cfg(c).autoFinish;
    for (const x of cities){
      const a = cfg(x);
      if (rows){ a.rows = rows.map(r => ({ ...r })); a.rr = 0; }
      if (limit != null) a.queueLimit = limit;
      a.autoFinish = fin;
    }
    game.store.touch();
    for (const x of cities) if (x.buildAuto.enabled || x.buildAuto.autoFinish) tick(x, p, game.now());
    game.reply(conn, cmd, { applied: cities.length, ...reply(c, p) });
  };
  // The option on its own, as it's ticked (the rows wait for Save Goals).
  H['buildauto.setOptions'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const a = cfg(c);
    if (d.autoFinish != null) a.autoFinish = !!d.autoFinish;
    game.store.touch();
    if (a.autoFinish) finishShort(c, conn.player, game.now());
    game.reply(conn, cmd, reply(c, conn.player));
  };
  H['buildauto.setEnabled'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const a = cfg(c);
    if (d.enabled && !a.rows.length) return game.fail(conn, cmd, -1, 'Add a building first.');
    a.enabled = !!d.enabled; game.store.touch();
    game.log.info(`${conn.player.name}: Building Goals ${a.enabled ? 'on' : 'off'} in ${c.name}`);
    if (a.enabled) tick(c, conn.player, game.now());
    game.reply(conn, cmd, reply(c, conn.player));
  };
  // Enable all / Disable all (Fox, Dec 27 2026; webauto.js game.setAllCities).
  H['buildauto.setEnabledAll'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const p = conn.player, on = !!d.enabled, now = game.now();
    const r = game.setAllCities(p, on, x => {
      const a = cfg(x);
      if (on && !a.rows.length) return 'no buildings in its goals';
      a.enabled = on; if (on) tick(x, p, now);
      return null;
    });
    game.log.info(`${p.name}: Building Goals ${on ? 'on' : 'off'} in all cities (${r.done}${r.skipped.length ? `; not ${r.skipped.map(x => x.name).join(', ')}` : ''})`);
    game.reply(conn, cmd, { ...r, ...reply(c, p) });
  };
};
