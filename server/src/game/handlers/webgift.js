'use strict';
// Gift links (giftlinks.js), the web client's side: the stories waiting to pop up, sharing one (its link), closing or
// turning one down, and collecting a gift by its link's id (a lord who signed in from /?gift=<id>).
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
  // Sharing a story offered: { story } with its link, or why not (5 a day).
  H['gift.share'] = (conn, d, cmd) => {
    if (!conn.player) return game.fail(conn, cmd, -1, 'Not signed in.');
    const r = G.share(conn.player, d?.id);
    if (Array.isArray(r)) return game.fail(conn, cmd, r[0], r[1]);
    game.reply(conn, cmd, { story: G.bean(r) });
  };
  H['gift.claim'] = (conn, d, cmd) => {
    if (!conn.player) return game.fail(conn, cmd, -1, 'Sign in to Age of War to collect this gift.');
    const r = G.claim(conn.player, d?.id, { ip: conn.ip, local: conn.local, device: conn.device });
    if (!r.ok) return game.fail(conn, cmd, -1, r.msg);
    game.reply(conn, cmd, r);
  };
};
