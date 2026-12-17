'use strict';
const { centsRate, centsText } = require('../nocents');
const shop = require('../goldshop');
// The web client's shop: tabs of items priced in gold, bought with the gold of all the lord's cities together
// (shop.buyPooled), account-bound gold spent first. Prices are each item's coin price in the client's item table
// times rules.webShop.goldPerCoin. Tabs by the item table's types (Fox: no Hot tab, and Treasure is "Items"). Items in
// rules.webShop.hidden are neither listed nor sold.
const TABS = [['宝物', 'Items'], ['加速', 'Speed Up'], ['生产', 'Produce'], ['宝箱', 'Chests'], ['计谋', 'Stratagems'], ['材料', 'Materials']];

module.exports = (game, H) => {
  // An item's price: its coin price (rules.webShop.prices if it names the item: the hero recruitment items, which the
  // client's table leaves at 0; else the table's) in gold (goldshop.js).
  const priceOf = it => shop.priceOf(game.rules, it);
  const text = s => { const r = centsRate(game.rules); return r ? centsText(s, r) : s; };   // (no cents: nocents.js)
  const ware = it => ({ id: it.id, name: text(String(it.name || it.id).trim()), icon: it.icon || '', price: priceOf(it), desc: text(String(it.desc || '').trim()) });
  const sells = it => shop.sells(game.rules, it);
  const forSale = () => Object.values(game.data.items).filter(sells);

  H['shop.getCatalog'] = (conn, d, cmd) => {
    const all = forSale(), tabs = [];
    for (const [id, name] of TABS){
      const items = all.filter(i => i.type === id);
      if (items.length) tabs.push({ id, name, items: items.map(ware) });
    }
    // The winter event's Holiday tab (winterEvent.js): its goods priced in Relics of the Krampus, bought one at a time
    // with shop.buyHoliday; `token` names the relic for the price, the coin icon and the tab's count.
    const W = game.winterEvent;
    if (W?.shopOpen()){
      const relic = game.data.items[W.relicId()];
      tabs.push({ id: 'holiday', name: W.cfg.tab || 'Holiday', token: { id: relic.id, name: W.plural(2), short: 'Relics', icon: relic.icon || '' },
        items: W.wares().map(([id, price]) => ({ ...ware(game.data.items[id]), price, token: true })) });
    }
    game.reply(conn, cmd, { tabs, halloweenEnabled: false });
  };

  // One of the Holiday tab's goods for its price in relics.
  H['shop.buyHoliday'] = (conn, d, cmd) => {
    const p = conn.player, itemId = String(d.itemId || ''), r = game.winterEvent.buy(p, itemId);
    if (Array.isArray(r)) return game.fail(conn, cmd, r[0], r[1]);
    game.reply(conn, cmd, r);
    game.pushItems(p, [itemId, game.winterEvent.relicId()]);
  };

  // Gold from every city, the account-bound gold first, then the richest city's.
  H['shop.buyPooled'] = (conn, d, cmd) => {
    const p = conn.player, it = game.data.items[String(d.itemId || '')], n = Math.floor(Number(d.amount));
    if (!sells(it)) return game.fail(conn, cmd, -44, 'That item is not for sale.');
    if (!(n > 0) || n > 9999) return game.fail(conn, cmd, -40, 'Choose how many to buy.');
    const cost = priceOf(it) * n, paid = shop.payGold(game, p, cost);
    if (!paid.ok) return game.fail(conn, cmd, -28, `That costs ${cost.toLocaleString('en-US')} gold; your cities have ${paid.have.toLocaleString('en-US')}.`);
    const touched = paid.touched;
    game.items.add(p, it.id, n);
    game.store.touch();
    game.log.info(`${p.name} bought ${n} ${String(it.name).trim()} for ${cost} gold`);
    game.reply(conn, cmd, { itemId: it.id, count: p.items[it.id] });
    game.pushItems(p, [it.id]);
    for (const c of touched) game.pushResources(c);
  };

  // Selling items back to the shop (Fox, Dec 12 2026: "players can sell their unwanted items for 2% of the gold it
  // would cost to buy it"): shop.sellPrice each (rules.webShop.sellRate of the shop's price), paid into the city the
  // lord has open. sellQuote says what one fetches (0: the shop doesn't buy it).
  H['shop.sellQuote'] = (conn, d, cmd) => {
    const p = conn.player, it = game.data.items[String(d.itemId || '')], each = it ? shop.sellPrice(game.rules, it) : 0;
    game.reply(conn, cmd, { itemId: it ? it.id : '', each, count: it ? p.items?.[it.id] || 0 : 0 });
  };
  H['shop.sellItem'] = (conn, d, cmd) => {
    const p = conn.player, c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const it = game.data.items[String(d.itemId || '')], each = it ? shop.sellPrice(game.rules, it) : 0, n = Math.floor(Number(d.num));
    if (!(each > 0)) return game.fail(conn, cmd, -44, 'The shop does not buy this item.');
    if (!(n > 0)) return game.fail(conn, cmd, -40, 'Choose how many to sell.');
    if (!game.items.take(p, it.id, n)) return game.fail(conn, cmd, -40, `You have only ${(p.items?.[it.id] || 0).toLocaleString('en-US')}.`);
    const gold = each * n;
    game.logic.settle(c, p, game.now());
    c.res.gold = (c.res.gold || 0) + gold;
    game.store.touch();
    game.log.info(`${p.name} sold ${n} ${String(it.name).trim()} for ${gold} gold`);
    game.reply(conn, cmd, { itemId: it.id, count: p.items[it.id] || 0, each, gold });
    game.pushItems(p, [it.id]);
    game.pushResources(c);
  };

  H['shop.buyHalloween'] = (conn, d, cmd) => game.fail(conn, cmd, -1, 'The Halloween shop is closed.');
};
