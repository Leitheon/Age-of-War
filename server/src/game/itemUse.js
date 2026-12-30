'use strict';
// Using items: chests and packages, the Wheel of Fortune (Amulets), lockboxes and keys, hero helms,
// city tokens, timed bonuses and items used on a city. Hero items (medals, experience books, Excalibur...)
// are in useOnHero; teleporters, the National Flag, New ID and the Truce Agreement have their own client
// windows and commands (handlers/city.js).
const world = require('./world');
const { ChestReader } = require('./chests');
const { STATUS: BSTATUS, POS_TOWN_HALL, POS_WALLS, addTroops } = require('./castle');
const { HERO_STATUS, HERO_BUFF_OF } = require('./heroes');
const { DAY } = require('./items');
const { centsRate } = require('./nocents');

const rint = (a, b, rnd = Math.random) => a + Math.floor(rnd() * (b - a + 1));
const fmt = n => Math.round(n).toLocaleString('en-US');
// Shown in the award window in place of resources and cents (the client can only show items there).
const RES_PROXY = { food: 'player.reward.bonus.food', wood: 'player.reward.bonus.wood', stone: 'player.reward.bonus.stone', iron: 'player.reward.bonus.iron', gold: 'player.reward.bonus.gold' };
const RES_NAME = { food: 'food', wood: 'lumber', stone: 'stone', iron: 'iron', gold: 'gold' };
const MEDALS = ['hero.loyalty.1', 'hero.loyalty.2', 'hero.loyalty.3', 'hero.loyalty.4', 'hero.loyalty.5', 'hero.loyalty.6', 'hero.loyalty.7', 'hero.loyalty.8', 'hero.loyalty.9'];
const MEDAL_LOYALTY = { 'hero.loyalty.1': 5, 'hero.loyalty.2': 10, 'hero.loyalty.3': 15, 'hero.loyalty.4': 20, 'hero.loyalty.5': 25, 'hero.loyalty.6': 30, 'hero.loyalty.7': 40, 'hero.loyalty.8': 50, 'hero.loyalty.9': 60 };
// Experience books: max(fixed, share of the experience the hero needs for his next level).
const EXP_BOOKS = { 'player.experience.1.a': [1000, 0.08], 'player.experience.1.b': [10000, 0.3], 'player.experience.1.c': [100000, 1] };
const STRENGTH_ITEMS = new Set(['hero.item.Tea', 'hero.item.Lugui_Wine', 'hero.item.Panax_ginseng', 'hero.item.Essential_Oil']);
const LOCKBOX = { 'player.box.1': ['consume.key.1', [3, 4]], 'player.box.2': ['consume.key.2', [2, 3]], 'player.box.3': ['consume.key.3', [1, 2]] };
// Keys the descriptions don't tie to their chests (Fox, Nov 28 2026: the Special Chest Key opened nothing, and the
// Special chests opened without one). The event packages each hold a key for their Special chest: the Evony Happiness,
// Thanksgiving and Evony War Packages a Special Chest Key, the Christmas Package its "Special Christmas Chest Key" (the
// Secret Santa Key here: chests.js). The Special Chest Key also opens any Special chest, as its description says.
const MORE_KEYS = {
  'player.box.present.money.23': ['player.key.santa', 'player.key.special.chest'],   // Special Christmas Chest
  'player.box.present.money.31': ['player.key.special.chest'],                       // Special Evony Happiness Chest
  'player.box.present.money.35': ['player.key.special.chest'],                       // Special Thanksgiving Package
  'player.box.present.money.49': ['player.key.special.chest'],                       // Evony War Chest
  'player.box.present.money.25': ['player.key.special.chest'],                       // Special New Year Chest (and its own key)
  'player.box.present.money.29': ['player.key.special.chest'],                       // Special Easter Chest (and its own key)
  'player.box.present.money.43': ['player.key.special.chest'],                       // Special Easter Chest (and its own key)
};
const TOKEN_POOLS = {
  'player.box.present.money.108': ['player.box.present.money.70', 'player.box.present.money.71', 'player.box.present.money.72'],   // Treat Token: an Angel item
  'player.box.present.money.109': ['player.box.present.money.74', 'player.box.present.money.75', 'player.box.present.money.76', 'player.box.present.money.77'],   // Trick Token: a Devil item
};
const CITY_TOKENS = { 'player.gen.castle.1': 11, 'player.gen.castle.2': 12, 'player.gen.castle.3': 14 };
// Hero helms: [min level, max level, special attribute range or null, all attributes].
const HELMS = {
  'player.box.hero.a': [10, 15], 'player.box.hero.b': [16, 25], 'player.box.hero.c': [26, 35, [70, 80]], 'player.box.hero.d': [36, 50, [81, 90]],
  'player.box.hero.e': [51, 70, [101, 110]], 'player.box.hero.f': [5, 10, [115, 125]],
  'player.box.hero.rg': [1, 1, null, 70], 'player.box.hero.king': [1, 1, null, 85, 'king'], 'player.box.hero.queen': [1, 1, null, 85, 'queen'],
};
const MEDAL_BOXES = { 'player.box.special.1': MEDALS.slice(0, 3), 'player.box.special.2': MEDALS.slice(3, 6), 'player.box.special.3': MEDALS.slice(6, 9) };
// Prize tiers for the Wheel of Fortune, lockboxes and chests that only promise "a random prize".
// Tier 1 is the grand prize. [item id, min, max]
const PRIZES = {
  1: [['hero.loyalty.9', 1, 1], ['hero.loyalty.8', 1, 1], ['player.experience.1.c', 1, 1], ['consume.2.d', 1, 1], ['player.more.castle.1.a', 1, 1], ['player.box.hero.d', 1, 1], ['player.speedup.1', 1, 1], ['player.gold.1.b', 1, 1]],
  2: [['hero.loyalty.7', 1, 1], ['hero.loyalty.6', 1, 1], ['hero.power.1', 1, 1], ['hero.intelligence.1', 1, 1], ['hero.management.1', 1, 1], ['player.relive.1', 1, 1],
      ['consume.2.c', 1, 1], ['consume.2.c.1', 1, 1], ['player.experience.1.b', 1, 1], ['consume.blueprint.1', 1, 1], ['consume.move.1', 1, 1], ['player.box.hero.c', 1, 1],
      ['player.attackinc.1.b', 1, 1], ['player.defendinc.1.b', 1, 1], ['hero.reset.1.a', 1, 1], ['enhanced.star.2', 2, 4]],
  3: [['hero.loyalty.5', 1, 1], ['hero.loyalty.4', 1, 1], ['consume.2.b.1', 1, 1], ['player.attackinc.1', 1, 1], ['player.defendinc.1', 1, 1], ['player.troop.1.a', 1, 1],
      ['player.troop.1.b', 1, 1], ['player.fort.1.c', 1, 1], ['player.peace.1', 1, 1], ['hero.reset.1', 1, 1], ['player.gold.1.a', 1, 1], ['player.pop.1.a', 1, 1],
      ['consume.transaction.1', 1, 1], ['player.destroy.1.a', 1, 1], ['player.box.hero.b', 1, 1], ['player.experience.1.a', 1, 2], ['equipment.tech.upgrade.book1', 1, 1], ['enhanced.star.1', 3, 6]],
  4: [['hero.loyalty.1', 1, 2], ['hero.loyalty.2', 1, 2], ['hero.loyalty.3', 1, 1], ['consume.2.a', 1, 3], ['consume.2.b', 1, 2], ['player.resinc.1', 1, 1], ['player.resinc.2', 1, 1],
      ['player.resinc.3', 1, 1], ['player.resinc.4', 1, 1], ['consume.refreshtavern.1', 1, 2], ['consume.1.a', 3, 10], ['enhanced.star.1', 1, 3], ['equipment.tech.upgrade.1', 1, 3],
      ['equipment.tech.upgrade.2', 1, 3], ['equipment.tech.upgrade.3', 1, 3], ['equipment.tech.upgrade.4', 1, 2], ['equipment.tech.upgrade.5', 1, 3], ['player.box.gambling.3', 1, 1],
      ['player.box.hero.a', 1, 1], ['consume.key.1', 1, 1]],
};
const TIER_ODDS = [[1, 0.02], [2, 0.08], [3, 0.30], [4, 0.60]];
// The web client's 24-tile wheel places tiles by kind: 1 the grand prize's place (top middle), 2 the other three
// middles, 3 the four corners, 4 the other sixteen. A board with more of a kind than places leaves prizes off it (one
// of them could be the one won) and places empty (Fox, Nov 29 2026: four blank tiles), so boards have exactly these.
const WHEEL_PLACES = { 1: 1, 2: 3, 3: 4, 4: 16 };
const wheelPlaces = slots => slots === 24 ? WHEEL_PLACES : (() => { const p = { 1: 1, 2: Math.round(slots * 0.15), 3: Math.round(slots * 0.3) }; p[4] = Math.max(1, slots - p[1] - p[2] - p[3]); return p; })();
// The Wheel of Fortune's own prizes, as on the live boards: the client's wheel items for 1,000,000 of a
// resource (paid to the city) and for cents ("Cent game coin(s)"), plus gear materials by 5. Amounts in
// rules.wheel; resources and 100 cents sit with tier 3, the rest with tier 4.
const WHEEL_RES = { 'player.box.gambling.food': 'food', 'player.box.gambling.wood': 'wood', 'player.box.gambling.stone': 'stone', 'player.box.gambling.iron': 'iron', 'player.box.gambling.gold': 'gold' };
const WHEEL_CENTS = 'player.box.gambling.medal.10';
const RES_TILE = Object.fromEntries(Object.entries(WHEEL_RES).map(([id, r]) => [r, id]));
// "5,000, 10,000 or 15,000"; "a, b and c".
const listOf = (xs, last = 'or') => xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} ${last} ${xs.at(-1)}`;
const VALLEY_NAMES = { lake: 'lakes', grassland: 'grasslands', swamp: 'swamps', forest: 'forests', desert: 'deserts', hill: 'hills', flat: 'flats' };
// What an amulet with its own prizes gives, and where it's found (its battleDrops row: first level with a chance).
// A resource amulet's jackpot (rules.amulets jackpot): { count: the top amount + more, share of the top amount's chance,
// pct: its chance }, or null.
function jackpotOf(a){
  if (!a?.res || !a.jackpot || !Array.isArray(a.amounts) || !a.amounts.length) return null;
  const share = Math.min(1, Math.max(0, Number(a.jackpot.share ?? 0.5)));
  if (!(share > 0)) return null;
  return { count: Math.max(...a.amounts) + Math.max(1, Math.round(Number(a.jackpot.more) || 1)), share, pct: share / a.amounts.length * 100 };
}
// A resource amulet's own prize table (rules.amulets prizes: [{ count, pct, res?, jackpot? }]): each prize's chance in
// %, paid in one of the amulet's resources (res) or its own (res: 'gold', ...), the jackpot the one with a gift link.
const prizeTable = a => a?.res && Array.isArray(a.prizes) ? a.prizes.filter(x => Number(x?.count) > 0 && Number(x?.pct) > 0) : null;
const hasJackpot = a => !!(jackpotOf(a) || prizeTable(a)?.some(x => x.jackpot));
const pctText = v => `${v >= 10 ? Math.round(v) : v >= 1 ? Math.round(v * 10) / 10 : Math.round(v * 100) / 100}%`;
function prizeText(a){
  const ps = prizeTable(a), resWords = rs => rs.length > 1 ? `of ${listOf(rs.map(r => RES_NAME[r]))}` : RES_NAME[rs[0]];
  const plain = ps.filter(x => !x.jackpot).sort((x, y) => x.count - y.count), jack = ps.filter(x => x.jackpot);
  const rs = x => x.res ? [].concat(x.res) : a.res;
  return `${listOf(plain.map(x => `${Number(x.count).toLocaleString('en-US')} (${pctText(Number(x.pct))})`))} ${resWords(a.res)}`
    + jack.map(x => `, or the ${Number(x.count).toLocaleString('en-US')} ${rs(x).length === 1 ? RES_NAME[rs(x)[0]] + ' ' : ''}jackpot (${pctText(Number(x.pct))})`).join('');
}
function amuletText(a, drop, items){
  // (weighted: each prize's chance, "Beginner Guidelines (67.1%)")
  const W = Array.isArray(a.weights) && !a.res ? a.weights : null, tot = W ? (a.items || []).reduce((s, id, i) => s + (items[id] ? Math.max(0, Number(W[i]) || 0) : 0), 0) : 0;
  const pct = i => { const v = Math.max(0, Number(W[i]) || 0) / tot * 100; return `${v >= 10 ? Math.round(v) : v >= 1 ? Math.round(v * 10) / 10 : Math.round(v * 100) / 100}%`; };
  // (prize tables, the Aries Amulet: the tables' names, and each one's chance unless they're all alike)
  const ts = Array.isArray(a.tables) ? a.tables.filter(t => t.name && tableWeight(t) > 0) : null, all = ts ? ts.reduce((s, t) => s + tableWeight(t), 0) : 0;
  const alike = ts && ts.every(t => tableWeight(t) === tableWeight(ts[0])), word = n => ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][n] || n;
  const gives = ts ? `a prize from one of ${word(ts.length)} tables${alike ? `, each as likely: ${listOf(ts.map(t => t.name))}`
    : `: ${listOf(ts.map(t => `${t.name} (${Math.round(tableWeight(t) / all * 100)}%)`))}`}`
    : prizeTable(a) ? prizeText(a)
    : a.res ? `${listOf(a.amounts.map(n => n.toLocaleString('en-US')))} ${a.res.length > 1 ? `of ${listOf(a.res.map(r => RES_NAME[r]))}` : RES_NAME[a.res[0]]}`
      + (jackpotOf(a) ? `, or the ${jackpotOf(a).count.toLocaleString('en-US')} jackpot (${Math.round(jackpotOf(a).pct * 10) / 10}%)` : '')
    : listOf((a.items || []).map((id, i) => [id, i]).filter(([id, i]) => items[id] && (!W || Number(W[i]) > 0)).map(([id, i]) => String(items[id]?.name || id).trim() + (W ? ` (${pct(i)})` : '')));
  const from = [];
  const first = row => Array.isArray(row) ? row.findIndex(x => x > 0) + 1 : 0;
  if (drop?.valley){ const l = first(drop.valley); from.push(`${drop.valleyTypes ? listOf(drop.valleyTypes.map(t => VALLEY_NAMES[t] || t), 'and') : 'valleys'}${l > 1 ? ` of level ${l} and higher` : ''}`); }
  if (drop?.npc){ const l = first(drop.npc); from.push(`NPC cities${l > 1 ? ` of level ${l} and higher` : ''}`); }
  return `Spin the Wheel of Fortune for ${gives}.${Number(a.watchSeconds) > 0 ? ' Each one is spun on its own: no Fast Open.' : ''}${from.length ? ` Found in battles won at ${listOf(from, 'and')}.` : ''}`;
}
// A prize table's weight (rules.amulets tables): how often it comes up next to the others, 1 when not given.
function tableWeight(t){ const w = Number(t?.weight ?? 1); return Number.isFinite(w) && w > 0 ? w : 0; }
const MATERIALS = ['equipment.tech.upgrade.1', 'equipment.tech.upgrade.2', 'equipment.tech.upgrade.3', 'equipment.tech.upgrade.4', 'equipment.tech.upgrade.5'];

class ItemUse {
  constructor(game){
    this.g = game;
    const items = game.data.items;
    // The royal helms say what they give (rules.royalHero; the game's text said 85 in each attribute).
    // The amulets with their own prizes say what they give and where they're found (rules.amulets, rules.battleDrops;
    // the game's text was "Acquires one item randomly once applied."). The web client's item list has the same text
    // (patch-amulets.py).
    for (const [id, a] of Object.entries(game.rules?.amulets || {})) if (items[id]) items[id].desc = amuletText(a, game.rules.battleDrops?.items?.[id], items);
    const rh = game.rules?.royalHero;
    if (rh?.base != null) for (const id of ['player.box.hero.king', 'player.box.hero.queen']) if (items[id])
      items[id].desc = `It offers a King or Queen (a Queen for a lord, a King for a lady) at level 1, with ${rh.base} in each attribute and leadership ${rh.leadership ?? 1}.`;
    // (The game's own names say "Gold Hem of King/Queen"; the shop sells them now, 0.1.79.)
    for (const id of ['player.box.hero.king', 'player.box.hero.queen']) if (items[id]) items[id].name = String(items[id].name).replace(/\bGold Hem\b/, 'Gold Helm');
    // (1.20.0: a New ID changes the portrait too, as often as the lord likes: account.changeFace)
    if (items['player.name.1.a']) items['player.name.1.a'].desc = 'Changes your lord name or your portrait, one change each. Change your portrait from a lord to a lady (or back) and your Queen becomes a King (or your King a Queen).';
    this.chests = new ChestReader(items);
    this.watchAt = new Map();   // (player id -> when they last opened an amulet to watch: use)
    this.prizes = {};
    for (const [tier, list] of Object.entries(PRIZES)) this.prizes[tier] = list.filter(([id]) => items[id]);
    // Which keys open which chests: a key whose description names a chest ("This key fits the 5th
    // Anniversary Chest"), or a chest whose description names its key ("They require a Saxony Chest Key").
    this.keysFor = new Map();
    const chests = Object.values(items).filter(i => i.type === '宝箱');
    const keys = Object.values(items).filter(i => /\bkey\b/i.test(i.name) && !/^consume\.key\./.test(i.id) && i.id !== 'player.key.silver');
    const norm = s => String(s).toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
    for (const ch of chests){
      const n = norm(ch.name); if (n.length < 8 || /^consume\.key\./.test(ch.id)) continue;
      const fit = keys.filter(k => norm(k.desc).includes(n) || (norm(ch.desc).includes(norm(k.name)) && /require|need|open(ed)? (it )?with|key to open/i.test(ch.desc)));
      if (fit.length) this.keysFor.set(ch.id, fit.map(k => k.id));
    }
    for (const [box, [key]] of Object.entries(LOCKBOX)) this.keysFor.set(box, [key]);
    for (const [box, more] of Object.entries(MORE_KEYS)){
      if (!items[box]) continue;
      const all = [...new Set([...(this.keysFor.get(box) || []), ...more.filter(k => items[k])])];
      if (all.length) this.keysFor.set(box, all);
    }
  }
  get items(){ return this.g.items; }
  name(id){ return this.items.name(id); }

  // ---------- picking prizes ----------
  tierPick(rnd = Math.random, tiers = [1, 2, 3, 4]){
    const odds = TIER_ODDS.filter(([t]) => tiers.includes(t)), total = odds.reduce((a, [, w]) => a + w, 0);
    let r = rnd() * total;
    for (const [t, w] of odds){ if ((r -= w) < 0) return t; }
    return odds[odds.length - 1][0];
  }
  prize(tier, rnd = Math.random){
    const list = this.prizes[tier]; const [id, a, b] = list[Math.floor(rnd() * list.length)];
    return { kind: 'item', id, min: a, max: b };
  }

  // ---------- giving things ----------
  // Add one entry to the lord and record it in out.
  give(p, c, e, out, rnd = Math.random, depth = 0){
    const n = rint(e.min, Math.max(e.min, e.max), rnd);
    if (n <= 0) return;
    if (e.kind === 'item' && this.items.retired(e.id)) return;   // (Bernini's Hammer in a chest: rules.retiredItems)
    if (e.kind === 'item'){ this.items.add(p, e.id, n); out.items.add(e.id); out.awards.push({ id: e.id, count: n }); out.text.push(`${fmt(n)} ${this.name(e.id)}`); }
    else if (e.kind === 'res' || e.kind === 'anyres'){
      const key = e.kind === 'res' ? e.key : ['food', 'wood', 'stone', 'iron'][Math.floor(rnd() * 4)];
      c.res[key] = (c.res[key] || 0) + n; out.res = true; out.awards.push({ id: RES_PROXY[key], count: n }); out.text.push(`${fmt(n)} ${RES_NAME[key]}`);
    }
    else if (e.kind === 'cents' && centsRate(this.g.rules)){ const g = n * centsRate(this.g.rules); c.res.gold = (c.res.gold || 0) + g; out.res = true; out.awards.push({ id: RES_PROXY.gold, count: g }); out.text.push(`${fmt(g)} gold`); }
    else if (e.kind === 'cents'){ p.coins = (p.coins || 0) + n; out.coins = true; out.awards.push({ id: 'money', count: n }); out.text.push(`${fmt(n)} cents`); }
    else if (e.kind === 'eachres'){ for (const k of ['food', 'wood', 'stone', 'iron']) this.give(p, c, { kind: 'res', key: k, min: e.min, max: e.max }, out, rnd, depth); }
    else if (e.kind === 'troop'){ c.troops[e.key] = addTroops(c.troops[e.key], n); out.troops = true; out.troopText.push(`${fmt(n)} ${this.troopName(e.key)}`); out.text.push(`${fmt(n)} ${this.troopName(e.key)}`); }
    else if (e.kind === 'medal'){ for (let i = 0; i < n; i++) this.give(p, c, { kind: 'item', id: MEDALS[Math.min(8, Math.floor(Math.pow(rnd(), 1.6) * 9))], min: 1, max: 1 }, out, rnd); }
    else if (e.kind === 'open' && depth < 3){ this.openContents(p, c, e.id, out, rnd, depth + 1); }
  }
  troopName(field){ const t = Object.values(this.g.data.troops).find(x => x.field === field); return t ? t.name : field; }
  newOut(){ return { awards: [], items: new Set(), text: [], troopText: [], res: false, coins: false, troops: false, buffs: false, heroes: [], newCastle: null, wheel: null, note: '' }; }

  // What a chest gives, read from its description; flavour-text chests give a random prize.
  openContents(p, c, id, out, rnd = Math.random, depth = 0){
    if (MEDAL_BOXES[id]){
      const total = rint(6, 12, rnd), kinds = MEDAL_BOXES[id], counts = kinds.map(() => 2);
      for (let left = total - 6; left > 0; left--){ const i = Math.floor(rnd() * 3); if (counts[i] < 4) counts[i]++; }
      kinds.forEach((m, i) => this.give(p, c, { kind: 'item', id: m, min: counts[i], max: counts[i] }, out, rnd));
      return;
    }
    if (id === 'player.box.present.money.174'){ this.give(p, c, { kind: 'item', id: 'player.box.gambling.3', min: 45, max: 60 }, out, rnd); return; }   // Gambler's Charm
    const prestige = String(this.g.data.items[id]?.desc || '').match(/add (\d[\d,]*) prestige/i);
    if (prestige){ const n = Number(prestige[1].replace(/,/g, '')); p.prestige = Math.max(0, (p.prestige || 0) + n); out.text.push(`${fmt(n)} prestige`); out.player = true; return; }
    const sets = this.chests.sets(id);
    if (sets.length){
      const set = sets[Math.floor(rnd() * sets.length)];
      for (const e of set) this.give(p, c, e, out, rnd, depth);
      // "...and a chance of awarding an Aries Amulet."
      if (/chance of awarding an? (aries )?amulet/i.test(this.g.data.items[id]?.desc || '') && rnd() < 0.25) this.give(p, c, { kind: 'item', id: 'player.box.gambling.3', min: 1, max: 1 }, out, rnd);
      return;
    }
    // Nothing listed: one random prize ("Rabbits foot": five).
    const spins = /5 chances|five chances/i.test(this.g.data.items[id]?.desc || '') ? 5 : 1;
    for (let i = 0; i < spins; i++) this.give(p, c, this.prize(this.tierPick(rnd), rnd), out, rnd);
  }

  // ---------- the Wheel of Fortune ----------
  // What can land on the board for each tier: the shared prizes plus the wheel's own, leaving out items whose
  // icon the client couldn't load (http.js), which would show as a blank tile.
  wheelPool(tier){
    const cfg = this.g.rules.wheel || {}, items = this.g.data.items;
    const res = cfg.resources ?? 1000000, mat = cfg.materials ?? 5;
    // (with rules.noCents the cents prizes are their worth in gold, on the wheel's gold tile)
    const rate = centsRate(this.g.rules), CENTS = rate ? 'player.box.gambling.gold' : WHEEL_CENTS, [c1, c2, c3] = (cfg.cents || [10, 30, 100]).map(n => n * (rate || 1));
    let pool = this.prizes[tier].filter(([id]) => !MATERIALS.includes(id));
    if (tier === 3){ if (res > 0) pool.push(...Object.keys(WHEEL_RES).map(id => [id, res, res])); if (c3 > 0) pool.push([CENTS, c3, c3]); }
    if (tier === 4){ if (c1 > 0) pool.push([CENTS, c1, c1]); if (c2 > 0) pool.push([CENTS, c2, c2], [CENTS, c2, c2]); if (mat > 0) pool.push(...MATERIALS.map(id => [id, mat, mat])); }
    // (rules.wheel.exclude: prizes the wheel leaves out though chests may give them: the Bronze Key, Fox, Nov 29 2026)
    const skip = new Set(cfg.exclude || []);
    return pool.filter(([id]) => items[id] && !skip.has(id) && !this.g.art?.has(items[id].icon));
  }
  // A board of prizes (GamblingItemBean: id, count, kind 1-4) and the one won, which is always on the board.
  spin(rnd = Math.random){
    const cfg = this.g.rules.wheel || {}, slots = cfg.slots || 24;
    const per = wheelPlaces(slots), board = [];
    for (const tier of [1, 2, 3, 4]){
      const pool = this.wheelPool(tier);
      for (let i = 0; i < per[tier] && pool.length; i++){
        const [id, a, b] = pool.splice(Math.floor(rnd() * pool.length), 1)[0];
        board.push({ id, count: rint(a, b, rnd), kind: tier });
      }
    }
    // The client's wheel has 24 tiles and shows a placeholder in any tile left without a prize, so fill
    // every slot (repeats are fine: the live boards repeat cents and resources too).
    // (each kind up to its places, from its own pool, else the commonest prizes)
    for (const tier of [1, 2, 3, 4]){
      const pool = this.wheelPool(tier).length ? this.wheelPool(tier) : this.wheelPool(4);
      while (board.filter(t => t.kind === tier).length < per[tier] && pool.length){
        const [id, a, b] = pool[Math.floor(rnd() * pool.length)];
        board.push({ id, count: rint(a, b, rnd), kind: tier });
      }
    }
    for (let i = board.length - 1; i > 0; i--){ const j = Math.floor(rnd() * (i + 1)); [board[i], board[j]] = [board[j], board[i]]; }
    const tier = this.tierPick(rnd, [...new Set(board.map(s => s.kind))]);
    const options = board.filter(s => s.kind === tier);
    return { board, won: options[Math.floor(rnd() * options.length)] };
  }

  // A prize table's prizes (rules.amulets tables: the Aries Amulet), each { id, count, w }: w is 1/N for Fox's "1 in
  // N", and a prize of resources is that amount of one of them, each as likely (its w shared between them). Items
  // the game doesn't have are left out.
  tablePrizes(t){
    const out = [];
    for (const [what, count, oneIn] of t?.prizes || []){
      const w = 1 / Math.max(1, Number(oneIn) || 1), n = Math.max(1, Math.floor(Number(count) || 1));
      if (Array.isArray(what)){ const rs = what.filter(r => RES_TILE[r]); for (const r of rs) out.push({ id: RES_TILE[r], count: n, w: w / rs.length }); }
      else if (this.g.data.items[what]) out.push({ id: what, count: n, w });
    }
    return out;
  }
  // Each table's chance and each prize's chance in its table, for the text and the patch notes:
  // [{ name, pct, prizes: [{ id, count, pct }] }].
  tableOdds(a){
    const ts = (a?.tables || []).map(t => [t, this.tablePrizes(t)]).filter(([t, ps]) => ps.length && tableWeight(t) > 0);
    const all = ts.reduce((s, [t]) => s + tableWeight(t), 0);
    return ts.map(([t, ps]) => { const tot = ps.reduce((s, x) => s + x.w, 0);
      return { name: t.name, pct: tableWeight(t) / all * 100, prizes: ps.map(x => ({ id: x.id, count: x.count, pct: x.w / tot * 100 })) }; });
  }

  // An amulet with its own prizes (rules.amulets): every prize equally likely, or as its weights say; the board holds
  // them all, then repeats to fill the wheel (weighted, each prize's share of the rest of the tiles by its weight, so
  // the jackpot has one tile), the bigger prizes in the better places (a tile's kind: 1 the grand prize's place, then
  // 4, 7 and the rest, as the shared wheel's tiers). An amulet of prize tables (the Aries Amulet) rolls one of its
  // tables first, by their weights (each 1 unless given), and the board is that table's, weighted, the rarest prize
  // in the grand place (of the rarest alike, any one); `table` says which.
  amuletSpin(a, rnd = Math.random){
    const slots = this.g.rules.wheel?.slots || 24;
    let W = Array.isArray(a.weights) && !a.res ? a.weights : null, prizes, table;
    if (Array.isArray(a.tables)){
      const ts = a.tables.map(t => [t, this.tablePrizes(t)]).filter(([t, ps]) => ps.length && tableWeight(t) > 0);
      if (!ts.length) return null;
      let r = rnd() * ts.reduce((s, [x]) => s + tableWeight(x), 0), k = ts.findIndex(([x]) => (r -= tableWeight(x)) < 0);
      if (k < 0) k = ts.length - 1;
      const [t, ps] = ts[k];
      table = t.name; W = true; prizes = ps.map(x => ({ ...x, rank: 1 / x.w }));
    } else if (prizeTable(a)){
      // (its own prize table: each prize's chance split among the resources it can be, the jackpot first of its count)
      W = true;
      prizes = prizeTable(a).flatMap(x => { const rs = x.res ? [].concat(x.res) : a.res;
        return rs.filter(r => RES_TILE[r]).map(r => ({ id: RES_TILE[r], count: Number(x.count), rank: Number(x.count) + (x.jackpot ? 0.5 : 0), w: Number(x.pct) / rs.length, ...(x.jackpot ? { jackpot: true } : {}) })); });
    } else if (a.res && jackpotOf(a)){
      // (a jackpot: it takes its share of the top amount's chance, and the board is weighted)
      const jp = jackpotOf(a), top = Math.max(...a.amounts);
      W = true;
      prizes = a.res.flatMap(r => [...a.amounts.map(n => ({ id: RES_TILE[r], count: n, rank: n, w: n === top ? 1 - jp.share : 1 })), { id: RES_TILE[r], count: jp.count, rank: jp.count, w: jp.share, jackpot: true }]).filter(x => x.w > 0);
    } else prizes = a.res ? a.res.flatMap(r => a.amounts.map(n => ({ id: RES_TILE[r], count: n, rank: n, w: 1 })))
      : (a.items || []).map((id, i) => ({ id, count: 1, rank: i, w: W ? Math.max(0, Number(W[i]) || 0) : 1 })).filter(x => this.g.data.items[x.id] && x.w > 0);
    if (!prizes.length) return null;
    let wi;
    if (W){ const tot = prizes.reduce((s, x) => s + x.w, 0); let r = rnd() * tot; wi = prizes.findIndex(x => (r -= x.w) < 0); if (wi < 0) wi = prizes.length - 1; }
    else wi = Math.floor(rnd() * prizes.length);
    const won = prizes[wi];
    // More prizes than tiles (Aquarius: five resources at five amounts, 25 on 24 tiles): the board shows the one won
    // and as many of the others as fit, picked at random, so the prize won is always on it.
    let shown = prizes;
    if (prizes.length > slots){
      const rest = prizes.filter((_, i) => i !== wi);
      for (let i = rest.length - 1; i > 0; i--){ const j = Math.floor(rnd() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
      shown = [won, ...rest.slice(0, slots - 1)];
    }
    const tiles = [];
    if (W && shown.length <= slots){
      const extra = slots - shown.length, tot = shown.reduce((s, x) => s + x.w, 0), share = shown.map(x => extra * x.w / tot), n = share.map(Math.floor);
      let left = extra - n.reduce((s, x) => s + x, 0);
      const order = share.map((v, i) => [v - n[i], i]).sort((x, y) => y[0] - x[0]);
      for (let k = 0; left > 0; k++, left--) n[order[k % order.length][1]]++;
      shown.forEach((x, i) => { for (let k = 0; k <= n[i]; k++) tiles.push({ ...x }); });
    }
    for (let i = 0; tiles.length < slots; i++) tiles.push({ ...shown[i % shown.length] });
    if (table){ for (let i = tiles.length - 1; i > 0; i--){ const j = Math.floor(rnd() * (i + 1)); [tiles[i], tiles[j]] = [tiles[j], tiles[i]]; } }
    // (with a jackpot, the prize won first of those alike: a jackpot won holds the top place)
    const isWon = t => t.id === won.id && t.count === won.count ? 1 : 0;
    tiles.sort((x, y) => y.rank - x.rank || (hasJackpot(a) ? isWon(y) - isWon(x) : 0));
    const w = wheelPlaces(slots), per = [w[1], w[2], w[3]];
    const board = tiles.map((t, i) => ({ id: t.id, count: t.count, kind: i < per[0] ? 1 : i < per[0] + per[1] ? 2 : i < per[0] + per[1] + per[2] ? 3 : 4 }));
    for (let i = board.length - 1; i > 0; i--){ const j = Math.floor(rnd() * (i + 1)); [board[i], board[j]] = [board[j], board[i]]; }
    // (the prize won's best tile: the grand place when it holds it)
    const same = board.filter(t => t.id === won.id && t.count === won.count).sort((x, y) => x.kind - y.kind);
    return { board, won: same[0], ...(table ? { table } : {}), ...(hasJackpot(a) ? { jackpot: !!won.jackpot } : {}) };
  }

  // An amulet's jackpot announced to everyone online and on the Newsboard (Fox, Dec 12 2026: "System messages should
  // also display when someone wins a jackpot from the aries amulet"): rules.announce.amuletJackpot lists the amulets
  // whose jackpot is announced, by id, each with the rarest a prize must be to count (oneIn: 1 in how many of its
  // table's spins; 0 or true: any). The Aries Amulet's jackpot is the wheel's grand place, its table's rarest prize.
  announceJackpot(p, itemId, won, res){
    const want = this.g.rules.announce?.amuletJackpot?.[itemId];
    if (want == null || want === false) return;
    const own = this.g.rules.amulets?.[itemId], need = Number(want) > 1 ? Number(want) : 0;
    if (need && Array.isArray(own?.tables)){
      const rare = own.tables.some(t => (t.prizes || []).some(([what, count, oneIn]) => Number(oneIn) >= need && Number(count) === won.count
        && (Array.isArray(what) ? what.some(r => RES_TILE[r] === won.id) : what === won.id)));
      if (!rare) return;
    }
    const al = this.g.alliances?.of(p), what = res ? `${fmt(won.count)} ${RES_NAME[res]}` : `${won.count > 1 ? fmt(won.count) + ' ' : ''}${String(this.name(won.id)).trim()}`;
    this.g.chat.system(null, `Congratulations! ${this.g.fame.chatName(p)}${al ? ` of ${al.name}` : ''} hit the jackpot on ${/^[aeiou]/i.test(String(this.name(itemId)).trim()) ? 'an' : 'a'} ${String(this.name(itemId)).trim()} and won ${what}!`);
  }

  // ---------- using an item from the inventory (shop.useGoods) ----------
  // opts.fieldId: where a Bronze, Silver or Gold Amulet's city goes (the web client's Target X and Y).
  use(p, c, itemId, now, rnd = Math.random, opts = {}){
    const it = this.g.data.items[itemId];
    if (!it) return [-40, 'Unknown item.'];
    const out = this.newOut();
    // The Pioneer Express Teleport opens the teleport window and also sends this; the move itself uses it.
    if (itemId === 'player.move.castle.1.b') return out;
    if (['consume.move.1', 'player.more.castle.1.a', 'player.more.castle.1.c'].includes(itemId)) return [-40, 'Choose where to go in the teleport window.'];
    if (this.isHeroItem(itemId)) return [-40, `Use ${it.name} from a hero's page in the Feasting Hall.`];
    { const no = this.items.need(p, itemId); if (no) return [-44, no]; }
    if (itemId === 'player.box.present.4' && this.g.logic.townHall(c) <= 2) return [-40, `${it.name} needs a Town Hall above level 2.`];

    // Amulets: spin the wheel.
    if (/^player\.box\.gambling\.\d+$/.test(itemId)){
      const own = this.g.rules.amulets?.[itemId];
      // (one to watch, as the Aries Amulet: one at a time, watchSeconds apart, so none are fast opened: rules.amulets)
      const watch = Number(own?.watchSeconds) || 0, last = this.watchAt.get(p.id);
      if (watch > 0 && last != null && now >= last && now - last < watch * 1000) return [-40, `The wheel is still spinning. Watch it stop before you open another ${it.name}.`];
      this.items.take(p, itemId); out.items.add(itemId);
      if (watch > 0) this.watchAt.set(p.id, now);
      const { board, won, jackpot } = (own && this.amuletSpin(own, rnd)) || this.spin(rnd);
      const res = WHEEL_RES[won.id];
      if (res){ c.res[res] = (c.res[res] || 0) + won.count; out.res = true; }
      else if (won.id === WHEEL_CENTS){ p.coins = (p.coins || 0) + won.count; out.coins = true; }
      else { this.items.add(p, won.id, won.count); out.items.add(won.id); }
      out.wheel = board; out.awards.push({ id: won.id, count: won.count });
      out.text.push(`${fmt(won.count)} ${res ? RES_NAME[res] : won.id === WHEEL_CENTS ? 'cents' : this.name(won.id)}`);
      // (the top prize: a gift link story; with a jackpot, only it: rules.amulets jackpot)
      if (jackpot ?? won.kind === 1){ this.g.giftLinks?.wheelWon(p, out.text[out.text.length - 1]); if (jackpot) out.jackpot = true; this.announceJackpot(p, itemId, won, res); }
      p.spins = p.spins || {}; const day = require('./daily').key(this.g?.rules || this.rules, now); p.spins[day] = (p.spins[day] || 0) + 1;
      return out;
    }
    // Speech Text and Civil Code: the web client uses them from My Items, on the city it's in.
    if (itemId === 'player.pop.1.a' || itemId === 'player.heart.1.a') return this.useOnCastle(p, c, itemId, now);
    // A Treat Token is one of the Angel items, a Trick Token one of the Devil items ("one of the Treat Tokens").
    if (TOKEN_POOLS[itemId]){
      const pool = TOKEN_POOLS[itemId].filter(id => this.g.data.items[id]), won = pool[Math.floor(rnd() * pool.length)];
      this.items.take(p, itemId); this.items.add(p, won, 1); out.items.add(itemId); out.items.add(won);
      out.awards.push({ id: won, count: 1 }); out.text.push(this.name(won));
      return out;
    }
    // A Bronze, Silver or Golden Key used by itself opens that lockbox, if there is one.
    const box = Object.entries(LOCKBOX).find(([, [key]]) => key === itemId)?.[0];
    if (box){
      if (!this.items.has(p, box)) return [-44, `${String(it.name).trim()} opens a ${String(this.name(box)).trim()}, and you have none.`];
      return this.use(p, c, box, now, rnd, opts);
    }
    // A Stone of Finding: "remembering their name and using this stone will summon them back to you" - the hero
    // lost most recently (the web client has no list to pick from).
    if (itemId === 'player.item.stoneoffinding'){
      const lost = this.g.captives.lost(p, now);
      if (!lost.length) return [-1, 'None of your heroes has been captured in the last 24 hours.'];
      const r = this.g.captives.recover(p, c, lost[lost.length - 1].id ?? lost[lost.length - 1].heroId, now);
      if (Array.isArray(r)) return r;
      out.items.add(itemId); out.note = `${r.hero.name} came back to ${c.name}.`; out.text.push(`${r.hero.name} came back`);
      return out;
    }
    // A Dream Truce from My Items: its 10 hours start now (the web client has no window to set the time).
    if (itemId === 'player.truce.dream'){
      const d = new Date(now + 60000), r = this.g.account.setDream(p, d.getHours(), d.getMinutes(), d.getSeconds(), '', now, true);
      if (Array.isArray(r)) return r;
      out.items.add(itemId); out.buffs = true; out.note = 'Your Dream Truce starts now and lasts 10 hours.';
      return out;
    }
    if (HELMS[itemId]) return this.helm(p, c, itemId, out, rnd);
    if (itemId === 'player.box.hero.npc') return this.epicHero(p, c, itemId, out, rnd);
    if (CITY_TOKENS[itemId]) return this.cityToken(p, c, itemId, out, now, opts.fieldId ?? null);
    if (itemId === 'consume.hegemony.1' || /^alliance\.ritual_of_pact\./.test(itemId)){
      const r = this.g.alliances.pact(p, itemId, now); if (Array.isArray(r)) return r;
      this.items.take(p, itemId); out.items.add(itemId); out.note = r.note; return out;
    }
    if (MEDAL_LOYALTY[itemId] || STRENGTH_ITEMS.has(itemId)) return [-40, `Use ${it.name} from a hero's page in the Feasting Hall.`];

    // Timed bonuses.
    const buffs = this.items.applyBuffItem(p, itemId, now);
    if (buffs){ this.items.take(p, itemId); out.items.add(itemId); out.buffs = true; return out; }

    // Chests, packages and lockboxes.
    if (it.type === '宝箱'){
      const keys = this.keysFor.get(itemId);
      let key = null;
      if (keys){
        // (or any key of the same name: there are several Birthday, Easter and Skeleton Keys, one for each year)
        const names = new Set(keys.map(k => this.name(k).toLowerCase()));
        const alike = () => Object.keys(p.items || {}).find(k => (p.items[k] || 0) > 0 && /\bkey\b/i.test(this.name(k)) && names.has(this.name(k).toLowerCase()));
        key = keys.find(k => this.items.has(p, k)) || alike() || (LOCKBOX[itemId] ? null : this.items.has(p, 'player.key.silver') ? 'player.key.silver' : null);
        if (!key) return [-44, `Opening ${it.name} needs ${keys.map(k => this.name(k)).filter((v, i, a) => a.indexOf(v) === i).join(' or ')}${LOCKBOX[itemId] ? '' : ' (or a Silver Key)'}.`];
      }
      this.items.take(p, itemId); out.items.add(itemId);
      if (key){ this.items.take(p, key); out.items.add(key); }
      if (LOCKBOX[itemId]){ const tiers = LOCKBOX[itemId][1]; this.give(p, c, this.prize(this.tierPick(rnd, tiers), rnd), out, rnd); }
      else this.openContents(p, c, itemId, out, rnd);
      return out;
    }
    // Packages of pieces open into that many: Speakers (the World channel also opens one by itself when it needs to)
    // and Holy Water.
    const pack = { 'consume.1.b': ['consume.1.a', 10], 'consume.1.c': ['consume.1.a', 100], 'hero.reset.1.a': ['hero.reset.1', 5] }[itemId];
    if (pack){ const [one, n] = pack; this.items.take(p, itemId); this.items.add(p, one, n); out.items.add(itemId); out.items.add(one); out.awards.push({ id: one, count: n }); out.text.push(`${n} ${this.name(one)}`); return out; }
    if (/^(consume\.1\.|player\.speak)/.test(itemId)) return [-40, 'Speakers are used up when you talk in the World channel.'];
    if (itemId === 'consume.blueprint.1') return [-40, "Michelangelo's Script is used automatically when you upgrade a building to level 10."];
    if (itemId === 'player.queue.building') return [-40, "Bernini's Hammer is no longer used: queuing a building needs no item."];
    if (itemId === 'player.item.stoneoffinding') return [-40, 'Pick the lost hero in the list that opens: a Stone of Finding brings back a hero another lord captured in the last 24 hours.'];
    if (/^(enhanced\.|equipment\.tech\.)/.test(itemId)) return [-40, `${it.name} is used in the Workshop (gear research and stars).`];
    if (itemId === 'consume.transaction.1') return [-40, "Use the Merchant Fleet on a shipment in your Marketplace's Trading Status."];
    if (/^player\.trick\./.test(itemId)) return [-40, 'Use stratagems with the Stratagem button in a city\'s window (your own or another lord\'s) or an army\'s.'];
    if (itemId === 'player.truce.dream') return [-40, 'Set the Dream Truce in its own window: the Use button in your items opens it.'];
    if (/^(primary|senior)\.truce/.test(itemId)) return [-40, "This client has no window for this truce; use a Truce Agreement from your lord's profile."];
    if (itemId === 'instant.handover') return [-40, 'Instant Handover finishes handing back a colony you are abandoning: use it from the colony\'s bar under your armies.'];
    if (/\bkey\b/i.test(it.name)){
      const opens = [...this.keysFor].filter(([, keys]) => keys.includes(itemId) || itemId === 'player.key.silver').map(([ch]) => this.name(ch));
      return [-40, opens.length && itemId !== 'player.key.silver' ? `${it.name} is used when you open ${[...new Set(opens)].join(' or ')}.` : `${it.name} is used when you open a chest that needs a key.`];
    }
    if (itemId === 'hero.gen.npc2') return [-40, 'The Legendary Ring is used by Recruit Hero (the button at the top of the screen): it makes one hero.'];
    return [-40, `${it.name} is an event token with nothing to use it for on this server.`];
  }

  // ---------- items used on a city (shop.useCastleGoods) ----------
  useOnCastle(p, c, itemId, now){
    const it = this.g.data.items[itemId]; if (!it) return [-40, 'Unknown item.'];
    { const no = this.items.need(p, itemId); if (no) return [-44, no]; }
    const out = this.newOut(), max = this.g.logic.popMax(c);
    if (itemId === 'player.pop.1.a'){                                  // Civil Code
      if (c.pop >= max) return [-40, 'Your population is already at its limit.'];
      c.pop = Math.min(max, c.pop + Math.max(100, Math.floor(max * 0.2)));
    } else if (itemId === 'player.heart.1.a'){                         // Speech Text: once an hour a city (rules)
      const wait = (this.g.rules.speechTextCooldownMinutes ?? 0) * 60000, left = (c.speechReady || 0) - now;
      if (wait && left > 0){ const m = Math.ceil(left / 60000); return [-40, `Speech Text works on ${c.name} once an hour: it can be used there again in ${m} minute${m === 1 ? '' : 's'}.`]; }
      c.loyalty = 100; c.complaint = 0; if (wait) c.speechReady = now + wait;
    }
    else if (this.items.applyBuffItem(p, itemId, now)){ out.buffs = true; }          // Haunted / Christmas Castle
    else return [-40, `${it.name} isn't used on a city.`];
    this.items.take(p, itemId); out.items.add(itemId); out.res = true;
    return out;
  }

  // ---------- hero items (hero.useItem) ----------
  isHeroItem(id){ return !!(MEDAL_LOYALTY[id] || EXP_BOOKS[id] || STRENGTH_ITEMS.has(id) || Object.values(HERO_BUFF_OF).includes(id)); }
  useOnHero(p, c, h, itemId, now){
    const it = this.g.data.items[itemId]; if (!it) return [-40, 'Unknown item.'];
    { const no = this.items.need(p, itemId); if (no) return [-44, no]; }
    if (MEDAL_LOYALTY[itemId]){
      if (h.loyalty >= 100) return [-1, `${h.name} is already completely loyal.`];
      h.loyalty = Math.min(100, h.loyalty + MEDAL_LOYALTY[itemId]);
    } else if (EXP_BOOKS[itemId]){
      // No hero takes one at his highest level (100, a Ring hero 120, a historic hero 150), and the item is kept (Fox,
      // Nov 25 2026: "experience items should not work on heroes once they reach max level"; live let Ring heroes go on).
      const top = this.g.heroes.maxLevel(h);
      if (h.level >= top) return [-1, `${h.name} is at the highest level (${top}) and can't use ${it.name}.`];
      const [fixed, share] = EXP_BOOKS[itemId];
      this.g.heroes.gainExp(h, Math.max(fixed, Math.round(this.g.heroes.expToNext(h.level) * share)));
    } else if (Object.values(HERO_BUFF_OF).includes(itemId)){
      h.buffs = h.buffs || {};
      h.buffs[itemId] = Math.max(h.buffs[itemId] || 0, now) + 7 * DAY;
    } else if (STRENGTH_ITEMS.has(itemId)) return [-1, `${h.name} is already at full strength.`];
    else return [-40, `${it.name} can't be used on a hero.`];
    this.items.take(p, itemId);
    return { hero: h, items: [itemId] };
  }

  // ---------- heroes from helms ----------
  helm(p, c, itemId, out, rnd){
    const H = this.g.heroes;
    const [lo, hi, special, all, royal] = HELMS[itemId];
    // (a King or Queen needs no seat in the Feasting Hall)
    if (!royal && !H.vacancies(c)) return [-1, H.hallSize(c) ? 'Your Feasting Hall is full. Upgrade it or dismiss a hero first.' : 'Build a Feasting Hall to house the hero.'];
    const level = rint(lo, hi, rnd);
    const taken = new Set(H.list(c).map(x => x.name));
    const h = H.makeHero(1, null, taken);
    h.level = level; h.exp = 0; h.loyalty = 100;
    let keep = null;
    if (all) h.base = { pol: all, atk: all, int: all };
    else {
      const total = Math.round(60 + level * 1.5 + (rnd() - 0.5) * 20), w = [rnd() + 0.3, rnd() + 0.3, rnd() + 0.3], s = w[0] + w[1] + w[2];
      h.base = { pol: Math.max(5, Math.round(total * w[0] / s)), atk: Math.max(5, Math.round(total * w[1] / s)), int: 0 };
      h.base.int = Math.max(5, total - h.base.pol - h.base.atk);
      if (special){ keep = ['pol', 'atk', 'int'][Math.floor(rnd() * 3)]; h.base[keep] = rint(special[0], special[1], rnd); }
    }
    // (base: the level-1 stats. The helm's "individual attribute" is a base stat, so it stays in its range and the
    // level's points come off the other two: Fox, Nov 28 2026.)
    delete h.lv1; h.added = { pol: 0, atk: 0, int: 0 }; H.splitLevelPoints(h, level, keep);
    // (either royal helm: a lord gets a Queen and a lady a King, with the royal portrait; heroes.makeRoyal)
    if (royal){ h.name = ''; H.makeRoyal(h, p); }   // (101 in each base stat, leadership 26: rules.royalHero)
    const hero = { id: this.g.store.id(), ...h, status: HERO_STATUS.FREE, hiredAt: Date.now() };
    H.list(c).push(hero);
    this.items.take(p, itemId); out.items.add(itemId); out.heroes.push(hero);
    out.note = `${hero.name} (level ${hero.level}) has joined you in ${c.name}'s Feasting Hall.`;
    return out;
  }
  epicHero(p, c, itemId, out, rnd){
    const H = this.g.heroes, hh = this.g.hh;
    if (!H.vacancies(c)) return [-1, H.hallSize(c) ? 'Your Feasting Hall is full. Upgrade it or dismiss a hero first.' : 'Build a Feasting Hall to house the hero.'];
    const free = hh.free(); if (!free.length) return [-1, 'Every historic hero already has a lord.'];
    const h = free[Math.floor(rnd() * free.length)], s = hh.state(h.id), alloc = hh.alloc(h.id);
    if (s.fieldId != null) hh.byField.delete(s.fieldId);
    const hero = { id: this.g.store.id(), ...hh.offer(h, alloc), status: HERO_STATUS.FREE, hiredAt: Date.now() };
    H.list(c).push(hero);
    hh.hired(h.id, c, hero.id, p);
    this.items.take(p, itemId); out.items.add(itemId); out.heroes.push(hero);
    out.note = `${hero.name} (level ${hero.level}) has joined you in ${c.name}'s Feasting Hall.`;
    return out;
  }

  // ---------- city tokens (Bronze, Silver and Gold Amulets) ----------
  // "Generate a city in a random location with Rally Spot and all resource buildings to level N." The web client asks
  // for Target X and Y (shop.useDevilItem): fieldId is that spot, which must be an empty flat.
  cityToken(p, c, itemId, out, now, fieldId = null){
    // Each title rules one more city (Civilian 1 ... Prinzessin 10).
    const max = this.g.quests.maxCities(p);
    if (p.castles.length >= max) return [-1, p.castles.length >= (this.g.rules.maxCities || 10) ? `You already rule ${p.castles.length} cities, the most a lord can hold.`
      : `As ${['a', 'an'][/^[AEIOU]/.test(this.g.quests.titleName(p)) ? 1 : 0]} ${this.g.quests.titleName(p)} you can rule ${max} ${max === 1 ? 'city' : 'cities'}. Earn the next title (Quests, Title) to rule another.`];
    // Fox: the amulets were given to lords who lost a Historic City in a server merge. The new city has a level 10
    // Town Hall and Walls, a Rally Spot of level 11 (Bronze), 12 (Silver) or 14 (Gold), and every resource field
    // at that level. Fox's live capture of his Gold Amulet city (Oct 26 2026): an ordinary city to the
    // client (power level 4), its level 14 Rally Spot on plot 31, and nothing in it upgradeable past 10, so its
    // Rally Spot and fields stay at the amulet's level ("The building has already reached maximum level.").
    // Fox (Nov 2026): one of each resource field at the amulet's level (a Farm, a Sawmill, a Quarry and an Ironmine), the
    // other 36 field plots empty, and fields built there go up to that level too (c.fieldMax, castle.maxLevelOf). The
    // city goes somewhere random, as the item says (the web client used to ask for a spot: fieldId).
    const L = CITY_TOKENS[itemId];
    if (fieldId != null){ const err = this.g.landError?.(fieldId); if (err) return [-13, err === 'You can only move your city to an empty flat.' ? 'A new city can only be founded on an empty flat.' : err]; }
    const nc = this.g.createCastle(p, { now, ...(fieldId != null ? { fieldId } : {}) });
    const B = (typeId, level) => ({ typeId, level, status: BSTATUS.NORMAL, startTime: 0, endTime: 0 });
    // All 40 field plots at that level (the item: "all resource buildings to level N"; Fox: 9 Farms, 15 Sawmills, 15
    // Ironmines and 1 Quarry).
    nc.buildings = { [POS_TOWN_HALL]: B(31, 10), [POS_WALLS]: B(32, 10), 31: B(29, L) };
    let plot = 1001; for (const typeId of [7, 4, 5, 6]) nc.buildings[plot++] = B(typeId, L);
    nc.fieldMax = L;
    this.items.take(p, itemId); out.items.add(itemId); out.newCastle = nc;
    const { x, y } = world.xy(nc.fieldId);
    out.note = `${nc.name} was founded at (${x},${y}) with a level 10 Town Hall and Walls, a level ${L} Rally Spot and a level ${L} Farm, Sawmill, Quarry and Ironmine. Its resource fields can be built and upgraded up to level ${L}.`;
    this.g.giftLinks?.cityFounded(p, nc.name);
    return out;
  }

  // The award window (AwardShowWin) opens when more than one bean comes back, so a lone award gets a
  // zero-count companion that the window leaves out.
  replyBeans(p, itemId, out){
    const shown = out.awards.filter(a => a.id === 'money' || this.g.data.items[a.id]);
    if (!shown.length) return [this.items.itemBean(p, itemId)];
    const beans = shown.map(a => ({ id: a.id, name: a.id === 'money' ? 'Cents' : this.name(a.id), count: a.count, minCount: 0, maxCount: 0 }));
    if (beans.length === 1 && !out.wheel) beans.push({ ...this.items.itemBean(p, itemId), count: 0 });
    return beans;
  }
}

module.exports = { ItemUse, PRIZES, HELMS, CITY_TOKENS, EXP_BOOKS, MEDAL_LOYALTY, LOCKBOX, WHEEL_RES, WHEEL_CENTS };
