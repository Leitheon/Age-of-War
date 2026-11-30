'use strict';
// Gift links (giftlinks.js), the web client's side: the stories waiting to pop up, dismissing one, and collecting a
// gift by its link's id (a lord who signed in from /?gift=<id>).
module.exports = (game, H) => {
  const G = game.giftLinks;
  H['gift.pending'] = (conn, d, cmd) => {
    if (!conn.player) return game.fail(conn, cmd, -1, 'Not signed in.');
    game.reply(conn, cmd, { stories: G.pending(conn.player) });
  };
  H['gift.dismiss'] = (conn, d, cmd) => {
    if (!conn.player) return game.fail(conn, cmd, -1, 'Not signed in.');
    G.dismiss(conn.player, d?.id);
    game.reply(conn, cmd, {});
  };
  H['gift.claim'] = (conn, d, cmd) => {
    if (!conn.player) return game.fail(conn, cmd, -1, 'Sign in to Age of War to collect this gift.');
    const r = G.claim(conn.player, d?.id, { ip: conn.ip, local: conn.local, device: conn.device });
    if (!r.ok) return game.fail(conn, cmd, -1, r.msg);
    game.reply(conn, cmd, r);
  };
};
