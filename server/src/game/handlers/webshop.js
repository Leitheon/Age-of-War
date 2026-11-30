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
    game.reply(conn, cmd, { tabs, halloweenEnabled: false });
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

  H['shop.buyHalloween'] = (conn, d, cmd) => game.fail(conn, cmd, -1, 'The Halloween shop is closed.');
};
