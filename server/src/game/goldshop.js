'use strict';
// The gold shop's prices and how a lord pays them (handlers/webshop.js, and items bought as they're used: Fox, Nov 30
// 2026: "If a player does not have an item from this screen, it will allow the player to buy them for free. The item
// should cost the same amount of gold as it does in the shop"). An item's price is its coin price (rules.webShop.prices
// if it names the item, else the client's item table) times rules.webShop.goldPerCoin (and priceTimes); hero portraits (task items)
// rules.webShop.hidden and rules.retiredItems aren't sold. Gold comes from all the lord's cities together, account-bound gold first,
// then the richest city's.
const rate = rules => Number(rules.webShop?.goldPerCoin) > 0 ? Number(rules.webShop.goldPerCoin) : 10000;
const coinsOf = (rules, it) => { const o = rules.webShop?.prices?.[it.id]; return o != null ? Number(o) || 0 : it.price; };
const sells = (rules, it) => !!it && coinsOf(rules, it) > 0 && !/^hero\.taskitem\./.test(it.id) && !(rules.webShop?.hidden || []).includes(it.id) && !(rules.retiredItems || []).includes(it.id);
// rules.webShop.priceTimes: items whose id starts with a key cost that many times as much (the stratagems, 100x: Fox,
// Dec 26 2026, "Stratagems are way too cheap compared to their value. Increase the gold price of all of them by 100x").
const timesOf = (rules, id) => { for (const [pre, n] of Object.entries(rules.webShop?.priceTimes || {})) if (String(id).startsWith(pre) && Number(n) > 0) return Number(n); return 1; };
const priceOf = (rules, it) => Math.round(coinsOf(rules, it) * rate(rules) * timesOf(rules, it.id));
// The gold price of an item the shop sells, else 0.
const goldPrice = (rules, it) => (sells(rules, it) ? priceOf(rules, it) : 0);

// What the shop pays for an item sold back to it (Fox, Dec 12 2026: "sell their unwanted items for 2% of the gold it
// would cost to buy it"): rules.webShop.sellRate of its gold price each, rounded down. 0 (can't be sold) for an item
// the shop doesn't sell (hidden, retired, no price), or with no sellRate.
const sellRate = rules => { const r = Number(rules.webShop?.sellRate); return Number.isFinite(r) && r > 0 ? r : 0; };
const sellPrice = (rules, it) => Math.floor(goldPrice(rules, it) * sellRate(rules));

// Take cost gold from lord p's account-bound gold and cities: { ok, have, touched } (touched: the cities paid from).
function payGold(game, p, cost, now = game.now()){
  const castles = game.castlesOf(p);
  for (const c of castles) game.logic.settle(c, p, now);
  const bound = Math.floor(p.boundGold || 0), have = bound + castles.reduce((s, c) => s + Math.floor(c.res?.gold || 0), 0);
  if (have < cost) return { ok: false, have, touched: [] };
  let left = cost;
  const fromBound = Math.min(bound, left); p.boundGold = bound - fromBound; left -= fromBound;
  const touched = [];
  for (const c of [...castles].sort((a, b) => (b.res?.gold || 0) - (a.res?.gold || 0))){
    if (left <= 0) break;
    const take = Math.min(Math.floor(c.res.gold || 0), left);
    if (take > 0){ c.res.gold -= take; left -= take; touched.push(c); }
  }
  return { ok: true, have, touched };
}

module.exports = { rate, coinsOf, timesOf, sells, priceOf, goldPrice, sellRate, sellPrice, payGold };
