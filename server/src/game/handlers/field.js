'use strict';
// Valleys you hold, and the info popup for any map tile.
const world = require('../world');
module.exports = (game, H) => {
  // all: every valley and flat the lord holds, in any of his cities (castleId, castleName on each; this city's first),
  // with how many valleys he holds and may (flats don't count): the Town Hall's Fields tab, since valleys are shared
  // (Fox, Dec 4 2026: "since valleys are shared, each city should be able to see all valleys owned in the fields tab
  // in the town hall"). Without it, this city's own.
  H['field.getCastleFieldInfo'] = (conn, d, cmd) => {
    const c = game.castleOr(conn, cmd, d.castleId); if (!c) return;
    if (!d.all) return game.reply(conn, cmd, { fields: (c.valleys || []).map(id => game.armies.fieldBean(world.tileAt(game.store, id))) });
    const p = conn.player, cities = [c, ...game.castlesOf(p).filter(x => x.id !== c.id)];
    const fields = cities.flatMap(x => (x.valleys || []).map(id => ({ ...game.armies.fieldBean(world.tileAt(game.store, id)), castleId: x.id, castleName: x.name })));
    game.reply(conn, cmd, { fields, valleysHeld: game.armies.valleysHeld(p), valleyCap: game.armies.valleyCap(p) });
  };
  H['field.giveUpField'] = (conn, d, cmd) => {
    const p = conn.player, id = Number(d.fieldId);
    const c = game.castlesOf(p).find(x => (x.valleys || []).includes(id));
    if (!c) return game.fail(conn, cmd, -18, 'That valley is not yours.');
    const r = game.armies.giveUp(c, id);
    if (Array.isArray(r)) return game.fail(conn, cmd, r[0], r[1]);
    game.store.touch(); game.reply(conn, cmd, {});
    game.push(p.id, 'server.CastleFieldUpdate', { castleId: c.id, updateType: 1, bean: r.bean });
    game.pushResources(c);
  };
  H['field.getOtherFieldInfo'] = (conn, d, cmd) => {
    const id = Number(d.fieldId);
    if (!(id >= 0 && id < world.SIZE * world.SIZE)) return game.fail(conn, cmd, -18, 'That map location does not exist.');
    game.reply(conn, cmd, { bean: game.mapBean(conn, world.tileAt(game.store, id)) });
  };
};
