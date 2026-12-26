'use strict';
// The web client's smaller additions: alliance banner colours, castle skins, items attached to mail, and raising a
// barbarian city on a flat the lord holds.
const world = require('../world');
const { DIR } = require('../armies');

const FLAG = ['', 'green', 'blue', 'white', 'orange'], TEXT = ['', 'white', 'yellow', 'red', 'blue', 'green'];
const SKINS = { castle: ['', 'alpha', 'halloween', 'pumpkin'], historic: ['', 'hollow'] };
const SKIN_ITEM = /^player\.castle\.skin\.([a-z]+)$/;

module.exports = (game, H) => {
  // ---------- alliance banner ----------
  H['alliance.setAllianceFlagColor'] = (conn, d, cmd) => {
    const p = conn.player, a = game.alliances.of(p);
    if (!a) return game.fail(conn, cmd, -1, 'You are not in an alliance.');
    if (![4, 5].includes(game.alliances.rank(p))) return game.fail(conn, cmd, -1, 'Only the Host or the Vice Host can change the banner.');
    const color = String(d.color || ''), text = String(d.textColor || '');
    if (!FLAG.includes(color) || !TEXT.includes(text)) return game.fail(conn, cmd, -1, 'Choose a colour from the list.');
    a.flagColor = color; a.flagTextColor = text; game.store.touch();
    game.reply(conn, cmd, { flagColor: color, flagTextColor: text });
  };

  // ---------- castle skins ----------
  // A lord's unlocked skins (castleSkins, comma-separated), the one his ordinary cities wear and the one his
  // Historic Cities wear. Each is unlocked by using its item (player.castle.skin.<name>).
  game.skinFields = p => ({ castleSkin: p.castleSkin || '', historicSkin: p.historicSkin || '', castleSkins: (p.castleSkins || []).join(',') });
  // The Christmas Castle's look (Fox, Dec 25 2026: "when the castle buff is applied the city does not take on the
  // appearance of a larger christmas castle"): while a lord has a Christmas Castle's (or Christmas Castle Adv's) buff
  // (items.christmasLook: not a Haunted Castle's, though it's the same buff), his ordinary cities show on the map as the Christmas castle
  // (art/tiles/castleChristmas.png), over the skin he chose; the town view's Walls are the client's
  // (/flash/ui/town/wallChristmas.webp). Only when the picture is in the art folder: without it, the skin he chose.
  const HOLIDAY_TILE = 'tiles/castleChristmas.png', themed = new Set();
  let scanned = false;
  game.mapSkin = (p, now = game.now()) => game.items.christmasLook(p, now) && game.artHas?.(HOLIDAY_TILE) ? 'christmas' : p.castleSkin || '';
  game.pushMapSkin = (p, now = game.now()) => {
    if (game.items.christmasLook(p, now)) themed.add(p.id);
    const f = game.skinFields(p), skin = game.mapSkin(p, now);
    for (const conn2 of game.online.values()) conn2.send('server.CastleSkin', { ok: 1, packageId: 0, ownerPlayerId: p.id, castleSkin: skin, historicSkin: f.historicSkin });
  };
  // Once, at the first start of 1.26.6: a castle buff running then came from a Christmas Castle, the holiday shop's (the
  // Haunted Castles' from Halloween have run out), so it keeps the look it had. Returns how many lords.
  game.markChristmasLooks = now => {
    if (game.db.christmasLookSet) return 0;
    game.db.christmasLookSet = 1; let n = 0;
    for (const p of Object.values(game.db.players)) if (game.items.castleThemeActive(p, now) && p.christmasLookUntil == null){
      p.christmasLookUntil = Math.max(p.buffs?.HauntedCastleBuf || 0, p.buffs?.HauntedCastleAdvBuf || 0); n++;
    }
    game.store.touch();
    return n;
  };
  // (when the buff runs out, everyone's map shows the lord's own skin again)
  game.holidayTick = now => {
    if (!scanned){
      scanned = true;
      game.markChristmasLooks(now);
      for (const p of Object.values(game.db.players)) if (game.items.christmasLook(p, now)) themed.add(p.id);
    }
    for (const id of themed){
      const p = game.db.players[id];
      if (p && game.items.christmasLook(p, now)) continue;
      themed.delete(id); if (p) game.pushMapSkin(p, now);
    }
  };
  H['city.setCastleSkin'] = (conn, d, cmd) => {
    const p = conn.player, historic = !!d.historic, skin = String(d.skin || '');
    if (!SKINS[historic ? 'historic' : 'castle'].includes(skin)) return game.fail(conn, cmd, -1, 'That skin isn\'t for those cities.');
    if (skin && !(p.castleSkins || []).includes(skin)) return game.fail(conn, cmd, -1, 'Use the skin\'s item first to unlock it.');
    if (skin && historic && !game.castlesOf(p).some(c => (c.powerLevel ?? 4) < 4)) return game.fail(conn, cmd, -1, 'You can hold this skin, but it can be worn only after you own a historic city.');
    if (historic) p.historicSkin = skin; else p.castleSkin = skin;
    game.store.touch();
    const f = game.skinFields(p);
    game.reply(conn, cmd, f);
    for (const conn2 of game.online.values()) conn2.send('server.CastleSkin', { ok: 1, packageId: 0, ownerPlayerId: p.id, castleSkin: game.mapSkin(p), historicSkin: f.historicSkin });
  };
  // Using a skin's item unlocks it (the item table these come from is the web client's, not the Flash client's).
  const useGoods = H['shop.useGoods'];
  H['shop.useGoods'] = (conn, d, cmd) => {
    const m = SKIN_ITEM.exec(String(d.itemId || ''));
    if (!m) return useGoods(conn, d, cmd);
    const p = conn.player;
    if (!game.items.take(p, d.itemId)) return game.fail(conn, cmd, -44, 'You don\'t have that item.');
    p.castleSkins = [...new Set([...(p.castleSkins || []), m[1]])];
    game.store.touch(); game.pushItems(p, [d.itemId]);
    game.reply(conn, cmd, { ...game.skinFields(p), msg: 'Skin unlocked: choose it from your city on the world map.' });
  };

  // ---------- mail attachments ----------
  // A mail may carry an item (mail.attachment: { itemId, qty }); the receiver claims it once.
  H['mail.claimAttachment'] = (conn, d, cmd) => {
    const p = conn.player, m = game.mail.find(p, d.mailId);
    if (!m) return game.fail(conn, cmd, -1, 'That mail has been deleted.');
    if (!m.attachment) return game.fail(conn, cmd, -1, 'There is nothing attached to that mail.');
    if (m.attachment.claimed) return game.fail(conn, cmd, -1, 'You already received that.');
    m.attachment.claimed = true;
    game.items.add(p, m.attachment.itemId, m.attachment.qty || 1);
    game.store.touch(); game.pushItems(p, [m.attachment.itemId]);
    game.reply(conn, cmd, { name: game.items.name(m.attachment.itemId), itemId: m.attachment.itemId, qty: m.attachment.qty || 1 });
  };

  // ---------- Abandon Loyalty ----------
  // A Speaker drops one of the lord's ordinary cities' loyalty to 0 and raises its grievance to 100 at once (both
  // drift back as usual, castle.js).
  H['interior.abandonLoyalty'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const p = conn.player, SPEAKER = 'consume.1.a';
    if ((c.powerLevel ?? 4) < 4) return game.fail(conn, cmd, -1, 'Only an ordinary city can abandon its loyalty.');
    game.logic.settle(c, p, game.now());
    if (!game.items.take(p, SPEAKER)) return game.fail(conn, cmd, -44, 'You need a Speaker.');
    c.loyalty = 0; c.complaint = 100;
    game.store.touch(); game.pushItems(p, [SPEAKER]); game.pushResources(c);
    game.log.info(`${p.name} abandoned the loyalty of ${c.name}`);
    game.reply(conn, cmd, { castleId: c.id, support: 0, complaint: 100 });
  };

  // ---------- the World Boss ranking (no world boss on this server yet) ----------
  H['rank.getWorldBossRank'] = (conn, d, cmd) => game.reply(conn, cmd, { beans: [], ranks: [], list: [], pageNo: 1, totalPage: 1, total: 0 });

  // ---------- barbarian cities on a held flat ----------
  // The lord gives up a flat one of his cities holds, and a barbarian city of the chosen level (1-10) rises there. After
  // rules.buildNpc.revertDays it is his flat again (armies.revertRaised). Whichever city he has open: valleys are shared,
  // and the flat window offers it on any flat his cities hold (1.20.3; Nap, Dec 21 2026: "when built npc's vanish after
  // 7days your city holds the flat but you cant rebuild, need to abandon the flat a recap it": it had gone back to the
  // city that raised it, and only that one could).
  const DAY_MS = 86400000;
  H['city.buildNpc'] = (conn, d, cmd) => {
    const open = game.castleOr(conn, cmd, d.castleId); if (!open) return;
    if (game.rules.buildNpc?.enabled === false) return game.fail(conn, cmd, -1, 'Raising barbarian cities is turned off on this server.');
    const id = Number(d.fieldId), level = Math.floor(Number(d.level));
    if (!(level >= 1 && level <= 10)) return game.fail(conn, cmd, -1, 'Choose a level from 1 to 10.');
    const t = world.tileAt(game.store, id, game.now());
    const holds = x => (x.valleys || []).includes(id), c = holds(open) ? open : game.castlesOf(conn.player).find(holds);
    if (t.type !== world.T.FLAT || !c) return game.fail(conn, cmd, -1, 'One of your cities must hold the flat first.');
    // (only an army still on its way there: the wave that took the flat can be on its way home; Nap, Dec 14 2026: "can
    // you fix building npc's so that you dont have to wait for your wave to return before you build the npc")
    if (Object.values(game.armies.list()).some(a => a.target === id && a.direction !== DIR.BACK)) return game.fail(conn, cmd, -1, 'An army is on its way there.');
    const r = game.armies.giveUp(c, id);
    if (Array.isArray(r)) return game.fail(conn, cmd, r[0], r[1]);
    const now = game.now(), days = Math.max(0, Number(game.rules.buildNpc?.revertDays) || 0);
    game.db.tiles[id] = { type: world.T.NPC, level };
    if (days > 0){
      const until = now + days * DAY_MS;
      game.db.tiles[id].raised = { playerId: conn.player.id, castleId: c.id, flatLevel: t.level || 1, at: now, until };
      (game.db.raisedNpc = game.db.raisedNpc || {})[id] = until;
    }
    game.store.touch();
    game.push(c.playerId, 'server.CastleFieldUpdate', { castleId: c.id, updateType: 1, bean: r.bean });
    game.pushResources(c);
    game.log.info(`${conn.player.name} raised a level ${level} barbarian city at (${world.xy(id).x},${world.xy(id).y})`);
    const note = `Barbarian Lv.${level} raised on this flat.${days > 0 ? ` In ${days} day${days === 1 ? '' : 's'} it turns back into your flat.` : ''}`;
    game.reply(conn, cmd, { fieldId: id, level, note, ...(days > 0 ? { revertAt: game.db.tiles[id].raised.until } : {}) });
  };
};
