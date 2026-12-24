'use strict';
// The Raffle Ticket (raffle.js): using it, from My Items in either client, enters the lord in the raffle that is open.
// The web client shows the reply's `raffle` ({ title, text }) in a notice (patch-raffle.py). The Flash client learns of
// the item with the historic heroes' (common.getItemDefXml).
const xmlAttr = v => String(v ?? '').replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
module.exports = (game, H) => {
  // (shop.js's answer with the ticket's row added)
  H['common.getItemDefXml'] = (conn, d, cmd) => {
    const it = game.raffle?.flashDef, row = it ? `<itemEum ${Object.entries(it).map(([k, v]) => `${k}="${xmlAttr(v)}"`).join(' ')}/>` : '';
    const xml = game.hh?.itemXml() || '<?xml version="1.0" encoding="UTF-8"?><itemdef><items></items><special/><special2/></itemdef>';
    game.reply(conn, cmd, { itemXml: row ? xml.replace(/<items\/>|<\/items>/, m => (m === '<items/>' ? `<items>${row}</items>` : row + m)) : xml });
  };
  const useGoods = H['shop.useGoods'];
  H['shop.useGoods'] = (conn, d, cmd) => {
    if (String(d.itemId || '') !== game.raffle?.ticket) return useGoods(conn, d, cmd);
    const r = game.raffle.enter(conn.player, game.now());
    if (Array.isArray(r)) return game.fail(conn, cmd, r[0], r[1]);
    game.reply(conn, cmd, { itemBeans: [], gamblingItemsBeans: [], raffle: r, msg: r.text });
  };
};
