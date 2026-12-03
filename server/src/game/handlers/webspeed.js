'use strict';
// Finishing work with gold: the web client's "Pay with Gold" in its speed-up window sends itemId gold.speed to any
// speed-up command. It costs the shop price (at rules.webShop.goldPerCoin, the shop's rate) of the most efficient
// Guidelines that would finish it, whatever the lord owns (items.finishPlan; Fox, Nov 24 2026). Instant Complete
// is the other way: only the lord's own items. Paid like the
// shop: the account-bound gold first, then the city doing the work, then the others, richest first.
// rules.webShop.goldFinish: false turns it off (the client then shows no Pay with Gold row: /welcome.js), and
// rules.webShop.goldFinishOff for some kinds of work only (troops: Fox, Dec 1 2026: "Troop que's should not be able to
// be finished with gold like buildings can"). The free finish under 5 minutes (free.speed) is refused here too for
// the kinds in rules.freeSpeedupOff (wall defenses: Fox, Dec 3 2026), whose Pay with Gold then prices all the time left.
const GOLD = 'gold.speed';
const KIND = { 'castle.speedUpBuildCommand': 'build', 'castle.speedupBuildingQueue': 'queue', 'tech.speedUpResearch': 'tech', 'troop.accTroopProduce': 'troop', 'fortifications.accTroopProduce': 'fort' };
const CMDS = Object.keys(KIND);
const WORDS = { build: 'Buildings', queue: 'Queued buildings', tech: 'Research', troop: 'Troops in training', fort: 'Wall defenses' };

module.exports = (game, H) => {
  game.goldFinishRate = () => game.rules.webShop?.goldFinish === false ? 0 : Number(game.rules.webShop?.goldPerCoin) || 0;

  // The city whose work is being sped up, for paying from it first, and what kind of work it is.
  let here = null, kind = null;
  for (const cmd of CMDS){
    const orig = H[cmd]; if (!orig) continue;
    H[cmd] = (conn, d, c) => { here = game.db.castles[d?.castleId] || null; kind = KIND[cmd]; try { return orig(conn, d, c); } finally { here = null; kind = null; } };
  }
  game.goldFinishOff = () => (Array.isArray(game.rules.webShop?.goldFinishOff) ? game.rules.webShop.goldFinishOff : []).filter(k => WORDS[k]);
  game.freeSpeedupOff = () => (Array.isArray(game.rules.freeSpeedupOff) ? game.rules.freeSpeedupOff : []).filter(k => WORDS[k]);
  // What finishing remainingMs costs in gold (0: off): see the top. (of = the kind of work: one without the free last
  // 5 minutes pays for those too)
  game.goldToFinish = (remainingMs, of = null) => {
    const rate = game.goldFinishRate(); if (!rate || !(remainingMs > 0)) return 0;
    return Math.max(1, game.items.finishPlan(remainingMs, of && game.freeSpeedupOff().includes(of) ? 0 : undefined).coins) * rate;
  };
  // (also game.goldPool / game.payGold for anything else priced in gold: nocents.js)
  const pooled = p => {
    const now = game.now(), cs = game.castlesOf(p);
    for (const c of cs) game.logic.settle(c, p, now);
    return Math.floor(p.boundGold || 0) + cs.reduce((s, c) => s + Math.floor(c.res?.gold || 0), 0);
  };
  const pay = (p, gold, from, why = 'finished work') => {
    let left = gold;
    const bound = Math.floor(p.boundGold || 0), b = Math.min(bound, left);
    p.boundGold = bound - b; left -= b;
    const cs = game.castlesOf(p), first = from && cs.includes(from) ? [from] : [];
    const touched = [];
    for (const c of [...first, ...cs.filter(x => x !== from).sort((x, y) => (y.res?.gold || 0) - (x.res?.gold || 0))]){
      if (left <= 0) break;
      const take = Math.min(Math.floor(c.res.gold || 0), left);
      if (take > 0){ c.res.gold -= take; left -= take; touched.push(c); }
    }
    game.store.touch();
    for (const c of touched) game.pushResources(c);
    game.log.info(`${p.name} paid ${gold.toLocaleString('en-US')} gold: ${why}`);
  };

  game.goldPool = pooled;
  game.payGold = (p, gold, from = null, why = 'bought') => pay(p, gold, from, why);

  // The speed-up commands all ask items.speedup what an itemId does; gold.speed finishes, and is paid for when the
  // command applies it (reduce), so a command that then refuses costs nothing.
  const speedup = game.items.speedup.bind(game.items);
  game.items.speedup = (p, itemId, left, coins, table) => {
    if (itemId === 'free.speed' && kind && game.freeSpeedupOff().includes(kind)) return { err: `${WORDS[kind]} can't be finished for free. Use a speed-up item or gold.` };
    if (itemId !== GOLD) return speedup(p, itemId, left, coins, table);
    const rate = game.goldFinishRate();
    if (!rate) return { err: 'Finishing with gold is turned off on this server.' };
    if (kind && game.goldFinishOff().includes(kind)) return { err: `${WORDS[kind]} can't be finished with gold. Use speed-up items.` };
    if (!(left > 0)) return { err: 'There is nothing left to finish.' };
    const gold = game.goldToFinish(left, kind), have = pooled(p), from = here;
    if (have < gold) return { err: `Finishing now costs ${gold.toLocaleString('en-US')} gold; your cities have ${have.toLocaleString('en-US')}.` };
    let paid = false;
    return { reduce: () => { if (!paid){ paid = true; pay(p, gold, from); } return 0; } };
  };
};
