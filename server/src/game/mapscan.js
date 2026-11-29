'use strict';
// The admin page's Map scanner (Fox, Nov 29 2026: "I need a map scanner. I need to find a flat that has an adjacent
// level 1 forest and level 1 hill"). It finds free tiles of a kind (a flat, say) with, among the tiles around them
// (the 8 next to them at radius 1; the map wraps at its edges), a tile of each kind asked for at the level asked for,
// all on the same day. Free valleys and flats go up a level each day at the daily reset, 10 back to 1
// (rules.valleyCycle), all together: levels that differ today differ every day, and those that match reach the level
// asked once in 10 days. So the scan looks at today and the next days (`days`, up to 10) and says on which. A tile
// a lord holds (his city, a valley he holds: db.tiles) keeps its level and doesn't count unless `held` is on; the
// tile found is always a free one. NPC cities keep their level.
const world = require('./world');
const { SIZE, T } = world;
const DAY = 86400000;
const KINDS = { flat: T.FLAT, forest: T.FOREST, desert: T.DESERT, hill: T.HILL, swamp: T.SWAMP, grassland: T.GRASSLAND, lake: T.LAKE, npc: T.NPC };
const KIND_NAMES = { flat: 'Flat', forest: 'Forest', desert: 'Desert', hill: 'Hill', swamp: 'Swamp', grassland: 'Grassland', lake: 'Lake', npc: 'NPC city' };
const NAME_OF = Object.fromEntries(Object.entries(KINDS).map(([k, t]) => [t, KIND_NAMES[k]]));

// The map without cities (its terrain and each tile's level before the daily cycle), worked out once per world seed
// (about a third of a second).
let cache = null;
function natural(seed){
  if (cache?.seed === seed) return cache;
  const N = SIZE * SIZE, type = new Uint8Array(N), base = new Uint8Array(N);
  for (let id = 0; id < N; id++){ const t = world.terrain(seed, id); type[id] = t.type; base[id] = t.level; }
  for (const [id] of world.historicEntries()){ type[id] = T.NPC; base[id] = 10; }
  return (cache = { seed, type, base });
}

// Tiles apart, the shorter way round (the map wraps).
function distance(a, b){
  const dx = Math.min(Math.abs(a.x - b.x), SIZE - Math.abs(a.x - b.x)), dy = Math.min(Math.abs(a.y - b.y), SIZE - Math.abs(a.y - b.y));
  return Math.sqrt(dx * dx + dy * dy);
}

// o: { find: kind, findLevel (0: any), near: [{ kind, level (0: any) }], radius (1-3), days (1-10), held, from: {x,y}|null,
//      within (tiles from `from`, 0: anywhere), limit }. Returns { total, results: [{ x, y, zone, dist, day, at, tiles }] }
// sorted by distance from `from` (else by place), at most `limit`.
function scan(g, o, now = g.now()){
  const { type, base } = natural(g.db.seed), saved = g.db.tiles || {};
  const want = KINDS[o.find] ?? T.FLAT, wantLv = Math.floor(Number(o.findLevel) || 0);
  const conds = (o.near || []).filter(c => KINDS[c.kind] != null).map(c => ({ type: KINDS[c.kind], level: Math.floor(Number(c.level) || 0) }));
  const radius = Math.max(1, Math.min(3, Math.floor(Number(o.radius) || 1))), days = Math.max(1, Math.min(10, Math.floor(Number(o.days) || 1)));
  const from = o.from, within = Math.max(0, Number(o.within) || 0), limit = Math.max(1, Math.min(1000, Math.floor(Number(o.limit) || 200)));
  // a level on each day: [day][base level] (NPC cities and held tiles keep theirs)
  const lv = Array.from({ length: days }, (_, d) => Array.from({ length: 11 }, (_, b) => b ? world.cycledLevel(b, now + d * DAY) : 0));
  const tileOf = id => {
    const s = saved[id];
    if (s) return { type: s.type, level: s.level || 1, fixed: true, held: s.castleId != null || s.ownerCastle != null || s.type === T.CASTLE };
    return { type: type[id], level: base[id], fixed: type[id] === T.NPC, held: false };
  };
  const levelOn = (t, d) => t.fixed ? t.level : lv[d][t.level];
  const need = new Set(conds.map(c => c.type));
  const out = [];
  let total = 0;
  for (let id = 0; id < SIZE * SIZE; id++){
    if (type[id] !== want && !(saved[id] && saved[id].type === want)) continue;
    const me = tileOf(id);
    if (me.type !== want || me.held) continue;
    const x = id % SIZE, y = Math.floor(id / SIZE);
    if (from && within && distance({ x, y }, from) > within) continue;
    // the tiles around it, of the kinds asked for
    const around = [];
    for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++){
      if (!dx && !dy) continue;
      const nid = world.idOf(x + dx, y + dy), t = tileOf(nid);
      if (!need.has(t.type) || (t.held && !o.held)) continue;
      around.push({ id: nid, x: (x + dx + SIZE) % SIZE, y: (y + dy + SIZE) % SIZE, ...t });
    }
    if (conds.some(c => !around.some(t => t.type === c.type))) continue;
    // the first day (of `days`) each condition has a tile of its own at its level, and on that day the tile found too
    let hit = null;
    for (let d = 0; d < days && !hit; d++){
      if (wantLv && levelOn(me, d) !== wantLv) continue;
      const used = new Set(), picks = [];
      for (const c of conds){
        const t = around.find(t => !used.has(t.id) && t.type === c.type && (!c.level || levelOn(t, d) === c.level));
        if (!t) break;
        used.add(t.id); picks.push({ kind: NAME_OF[t.type], x: t.x, y: t.y, level: levelOn(t, d), held: t.held });
      }
      if (picks.length === conds.length) hit = { day: d, picks };
    }
    if (!hit) continue;
    total++;
    out.push({ x, y, zone: (g.rules.zones || [])[world.zoneOf(id)] || '', dist: from ? distance({ x, y }, from) : null, day: hit.day,
      at: dayStart(g, now, hit.day), level: levelOn(me, hit.day), tiles: hit.picks });
  }
  out.sort((a, b) => from ? a.dist - b.dist || a.day - b.day : a.day - b.day || a.y - b.y || a.x - b.x);
  return { total, results: out.slice(0, limit), radius, days };
}
// When day d (0: today) of the valley cycle starts: today's reset, then one a day.
function dayStart(g, now, d){ const h = (g.rules.dailyResetHourUTC || 0) * 3600000; return (world.cycleDay(now) + d) * DAY + h; }

module.exports = { scan, KINDS, KIND_NAMES, distance };
