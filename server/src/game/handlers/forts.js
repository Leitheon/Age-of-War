'use strict';
// Wall defenses (the Walls window).
module.exports = (game, H) => {
  const F = game.forts;
  const pushForts = c => game.push(c.playerId, 'server.FortificationsUpdate', { castleId: c.id, fortification: game.beans.forts(c) });
  // (totalSpace and usedSpace: the Walls' room and what the defenses built and queued take, for the web client)
  H['fortifications.getFortificationsProduceList'] = (conn, d, cmd) => { const c = game.castleOr(conn, cmd, d.castleId); if (c) game.reply(conn, cmd, { fortList: F.list(c, conn.player), totalSpace: F.space(c), usedSpace: F.used(c) }); };
  H['fortifications.getProduceQueue'] = (conn, d, cmd) => { const c = game.castleOr(conn, cmd, d.castleId); if (c) game.reply(conn, cmd, { allProduceQueue: F.queueBeans(c) }); };
  H['fortifications.produceWallProtect'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const err = F.produce(c, conn.player, d.wallProtectType, d.num, game.now());
    if (err) return game.fail(conn, cmd, err[0], err[1]);
    // (the update has the Walls window read the wall space again, so its Max counts what was just queued)
    game.store.touch(); game.reply(conn, cmd, {}); pushForts(c); game.pushResources(c);
  };
  H['fortifications.cancelFortificationProduce'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const err = F.cancel(c, d.queueId, game.now());
    if (err) return game.fail(conn, cmd, err[0], err[1]);
    game.store.touch(); game.reply(conn, cmd, {}); pushForts(c); game.pushResources(c);
  };
  H['fortifications.destructWallProtect'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const err = F.demolish(c, d.typeId, d.num);
    if (err) return game.fail(conn, cmd, err[0], err[1]);
    game.store.touch(); game.reply(conn, cmd, {}); pushForts(c); game.pushResources(c);
  };
  H['fortifications.accTroopProduce'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    const p = conn.player, now = game.now(), item = F.queue(c)[0];
    // (Archimedes' Note only, once a batch, as it says: "Limit to one application for each construction in queue";
    // items.fortSpeedup)
    const s = game.items.fortSpeedup(p, d.itemId);
    if (s.err) return game.fail(conn, cmd, -44, s.err);
    if (item && item.queueId === d.queueId && item.sped) return game.fail(conn, cmd, -44, "Archimedes' Note has already sped up this batch.");
    const err = F.speedUp(c, d.queueId, s.reduce, now);
    if (err) return game.fail(conn, cmd, err[0], err[1]);
    item.sped = true;
    if (s.item) game.items.take(p, s.item);
    if (s.coins) p.coins -= s.coins;
    game.store.touch(); game.reply(conn, cmd, {});
    if (s.item) game.pushItems(p, [s.item]);
    if (s.coins) game.pushPlayerInfo(p);
    game.completeDue(c, true);
  };
};
