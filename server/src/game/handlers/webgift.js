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
    const r = G.share(conn.player, d?.id, undefined, { item: d?.item ? String(d.item) : null });   // (item: a choice of pack, 1.35.2)
    if (Array.isArray(r)) return game.fail(conn, cmd, r[0], r[1]);
    game.reply(conn, cmd, { story: G.bean(r) });
  };
  // A lord can turn off a kind of story, and so its pop-ups (Fox, Dec 13 2026: "when rolling amulets add an option to
  // ignore facebook popups"): the amulets' top prizes ('wheel', the amulet window's checkbox), and since 1.35.0 any kind
  // (GiftLinks.QUIET_KINDS: a pop-up's Stop these pop-ups, Player Info's Gift Pop-ups). { kind, on }; without on, how it
  // stands. { kind, quiet }.
  H['gift.quiet'] = (conn, d, cmd) => {
    const p = conn.player; if (!p) return game.fail(conn, cmd, -1, 'Not signed in.');
    const kind = String(d?.kind || '');
    if (!G.constructor.QUIET_KINDS.includes(kind)) return game.fail(conn, cmd, -1, 'That kind of gift story can\'t be turned off.');
    if (d.on != null){
      const q = { ...(p.giftQuiet || {}) };
      if (d.on){ q[kind] = true; for (const st of G.pending(p)) if (st.kind === kind && !st.shared) G.dismiss(p, st.id); }   // (and the ones waiting to pop up go)
      else delete q[kind];
      if (Object.keys(q).length) p.giftQuiet = q; else delete p.giftQuiet;
      game.store.touch();
    }
    game.reply(conn, cmd, { kind, quiet: !!p.giftQuiet?.[kind] });
  };
  // (1.35.0) Every kind of story, as Player Info's Gift Pop-ups lists them: { kinds: [{ kind, label, quiet }] }.
  H['gift.quietList'] = (conn, d, cmd) => {
    if (!conn.player) return game.fail(conn, cmd, -1, 'Not signed in.');
    game.reply(conn, cmd, { kinds: G.quietList(conn.player) });
  };
  H['gift.claim'] = (conn, d, cmd) => {
    if (!conn.player) return game.fail(conn, cmd, -1, 'Sign in to Age of War to collect this gift.');
    const r = G.claim(conn.player, d?.id, { ip: conn.ip, local: conn.local, device: conn.device });
    if (!r.ok) return game.fail(conn, cmd, -1, r.msg);
    game.reply(conn, cmd, r);
  };
};
