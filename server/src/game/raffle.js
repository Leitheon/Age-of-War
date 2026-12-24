'use strict';
// Raffles (Fox, Dec 24 2026: "Let's build in a raffle mechanism. I want the announcement of the winner to happen
// in-game. I also want every player to get 1 entry ticket that they use to enter."; the prizes: a Silver Amulet and a
// Bronze Amulet, "fair to players of all levels"). The admin page's Raffle tab opens one: its name, its prizes in
// order (the first lord drawn gets the first) and when it's drawn. One raffle at a time.
//   - Every lord gets one Raffle Ticket (aow.raffle.ticket, an item of Age of War's own) in My Items, with a System
//     mail saying what it's for; so does every lord founded before the draw (game.createPlayer). Opening it is
//     announced to the whole server (World chat and the Newsboard).
//   - Using the ticket enters him: one entry an account (a lord restarted doesn't enter twice), and every entry the
//     same chance, whatever his size.
//   - A day and an hour before the draw, the server is reminded.
//   - The draw (at its time, or the admin's Draw now) picks the winners at random (crypto) among the entrants, one
//     prize a lord, leaving out banned lords and any the admin took off the list. Each prize goes in its winner's My
//     Items with a mail; the winners are announced to the whole server and in a mail to every entrant. Tickets left
//     unused are taken back.
// Kept in db.raffles: { id, name, prizes: [itemId], drawAt, at, by, given, entries: { account: { pid, name, at } },
// removed: [account], reminded: ['day', 'hour'], drawn: { at, entrants, winners: [{ account, pid, name, itemId }] },
// cancelled }.
const crypto = require('crypto');
const TICKET = 'aow.raffle.ticket', ICON = '/assets/aow-raffle-ticket-e296dea8.svg';
const HOUR = 3600e3, DAY = 24 * HOUR, MAX_PRIZES = 10, MAX_DAYS = 90;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ORD = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th', '10th'];
const two = n => String(n).padStart(2, '0');
const dateText = t => { const d = new Date(t); return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} at ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`; };

class Raffle {
  constructor(g){
    this.g = g;
    // The ticket: in the server's item table, the web client's (patch-raffle.py) and the Flash client's.
    const desc = 'Use it to enter the raffle that is open. Every lord gets one ticket and one entry, with the same chance to win. The winners are drawn at random and announced in-game.';
    g.data.items[TICKET] = { id: TICKET, name: 'Raffle Ticket', type: '宝物', price: 0, desc, itemDesc: desc, icon: ICON };
    // (the Flash client's, added to common.getItemDefXml's answer: handlers/raffle.js; its icon the Christmas Gift's)
    this.flashDef = { id: TICKET, name: 'Raffle Ticket', itemType: '宝物', dayLimit: 0, userLimit: 0, desc, itemDesc: desc, iconUrl: g.data.items['player.christmas.gift']?.icon || '', price: 0 };
  }
  get ticket(){ return TICKET; }
  get list(){ return (this.g.db.raffles ??= []); }
  open(){ return this.list.find(r => !r.drawn && !r.cancelled) || null; }
  name(id){ return String(this.g.data.items[id]?.name || id).trim(); }
  prizeText(r){ return r.prizes.map((id, i) => `${r.prizes.length > 1 ? ORD[i] + ' ' : ''}${this.name(id)}`).join(', '); }
  when(t){ return dateText(t); }
  // An account's key (a lord restarted keeps his account); a lord without one, his own.
  key(p){ const a = this.g.security?.accountOf(p); return a ? String(a.name).toLowerCase() : `lord:${p.id}`; }
  lordOf(key, e){
    const a = Object.values(this.g.db.accounts || {}).find(x => String(x.name).toLowerCase() === key);
    return this.g.db.players[a?.playerId] || this.g.db.players[e?.pid] || null;
  }
  chatName(p){ const al = this.g.alliances?.of(p); return `${this.g.fame?.chatName(p) || p.name}${al ? ` of ${al.name}` : ''}`; }

  // Open a raffle: { name, prizes: [item id or exact name], drawAt }. Returns it, or [code, message].
  create({ name, prizes, drawAt, by = 'admin' } = {}, now = this.g.now()){
    if (this.open()) return [-1, 'A raffle is already open. Draw it or cancel it first.'];
    name = String(name || '').trim().slice(0, 40) || 'Raffle';
    const ids = [];
    for (const t of (Array.isArray(prizes) ? prizes : [prizes]).map(x => String(x || '').trim()).filter(Boolean)){
      const [id, why] = this.g.gifts.find(t); if (!id) return [-1, why];
      ids.push(id);
    }
    if (!ids.length) return [-1, 'Choose at least one prize.'];
    if (ids.length > MAX_PRIZES) return [-1, `Up to ${MAX_PRIZES} prizes.`];
    if (ids.includes(TICKET)) return [-1, 'A Raffle Ticket can\'t be a prize.'];
    const at = typeof drawAt === 'number' ? drawAt : Date.parse(String(drawAt || ''));
    if (!(at > now + 60e3)) return [-1, 'The draw must be at least a minute from now (the time is UTC).'];
    if (at > now + MAX_DAYS * DAY) return [-1, `The draw must be within ${MAX_DAYS} days.`];
    const r = { id: this.list.reduce((m, x) => Math.max(m, x.id), 0) + 1, name, prizes: ids, drawAt: at, at: now, by, given: 0, entries: {}, removed: [], reminded: [], drawn: null, cancelled: false };
    this.list.push(r);
    for (const p of Object.values(this.g.db.players || {})) this.give(p, r, now);
    this.g.store.touch();
    this.g.chat.system(null, `The ${r.name} is open! Every lord has a Raffle Ticket in My Items: use it to enter. Prizes: ${this.prizeText(r)}. The winners are drawn on ${dateText(r.drawAt)} and announced here.`);
    this.g.log.info(`Raffle opened: ${r.name} (${this.prizeText(r)}), drawn ${dateText(r.drawAt)}; ${r.given} tickets given`);
    return r;
  }
  // A lord's ticket, once a raffle (and with it the mail saying what it's for).
  give(p, r, now = this.g.now()){
    if (!p || (p.raffles || []).includes(r.id)) return false;
    (p.raffles ??= []).push(r.id);
    if (r.entries[this.key(p)]) return false;   // (a lord restarted who had entered: no new ticket)
    r.given++;
    this.g.items.add(p, TICKET, 1);
    this.g.mail?.system(p, `${r.name}: your Raffle Ticket`,
      `Every lord gets one Raffle Ticket for the ${r.name}. Use it from My Items to enter.\n\nPrizes: ${this.prizeText(r)}.\n\nThe winners are drawn at random on ${dateText(r.drawAt)} and announced in-game. One entry per lord, and every entry has the same chance. Good luck!`, now);
    this.g.pushItems?.(p, [TICKET]);
    return true;
  }
  // A new lord (game.createPlayer): a ticket for the raffle that is open.
  welcome(p, now = this.g.now()){
    const r = this.open();
    if (r && now < r.drawAt && this.give(p, r, now)){ this.g.store.touch(); return true; }
    return false;
  }
  // Using the ticket. Returns { title, text } or [code, message] (the ticket kept).
  enter(p, now = this.g.now()){
    if (!(p.items?.[TICKET] > 0)) return [-44, 'You don\'t have a Raffle Ticket.'];
    const r = this.open();
    if (!r || now >= r.drawAt) return [-1, 'There is no raffle to enter right now.'];
    const k = this.key(p);
    if (r.removed.includes(k)) return [-1, `You can't enter the ${r.name}.`];
    if (r.entries[k]) return [-1, `You are already entered in the ${r.name}. The winners are drawn on ${dateText(r.drawAt)}.`];
    this.g.items.take(p, TICKET, 1);
    r.entries[k] = { pid: p.id, name: p.name, at: now };
    this.g.store.touch();
    this.g.pushItems?.(p, [TICKET]);
    this.g.log.info(`${p.name} entered the ${r.name}`);
    return { title: 'You\'re entered!', text: `Your ticket is in the ${r.name}. The winners are drawn at random on ${dateText(r.drawAt)} and announced in-game. Prizes: ${this.prizeText(r)}. Good luck!` };
  }
  // The admin takes a lord off the list (an alt, say), or lets him back.
  remove(key, now = this.g.now()){
    const r = this.open(); if (!r) return [-1, 'No raffle is open.'];
    key = String(key || '').toLowerCase();
    if (!r.entries[key]) return [-1, 'That lord is not entered.'];
    const e = r.entries[key]; delete r.entries[key];
    if (!r.removed.includes(key)) r.removed.push(key);
    this.g.store.touch();
    return e;
  }
  cancel(now = this.g.now()){
    const r = this.open(); if (!r) return [-1, 'No raffle is open.'];
    r.cancelled = now; this.takeBack();
    this.g.store.touch();
    return r;
  }
  // Tickets left unused go back once the raffle is over.
  takeBack(){
    for (const p of Object.values(this.g.db.players || {})){
      const n = p.items?.[TICKET] || 0;
      if (n > 0){ this.g.items.take(p, TICKET, n); this.g.pushItems?.(p, [TICKET]); }
    }
  }
  // Who can win: the entrants still lords, not banned and not taken off.
  eligible(r, now = this.g.now()){
    const out = [];
    for (const [k, e] of Object.entries(r.entries)){
      if (r.removed.includes(k)) continue;
      const p = this.lordOf(k, e); if (!p) continue;
      const a = this.g.security?.accountOf(p);
      if (a && this.g.security.banOf(a, now)) continue;
      out.push({ key: k, p });
    }
    return out;
  }
  draw(now = this.g.now(), pick = n => crypto.randomInt(n)){
    const r = this.open(); if (!r) return [-1, 'No raffle is open.'];
    const pool = this.eligible(r, now), winners = [];
    for (const itemId of r.prizes){
      if (!pool.length) break;
      const { key, p } = pool.splice(pick(pool.length), 1)[0];
      this.g.items.add(p, itemId, 1);
      this.g.pushItems?.(p, [itemId]);
      winners.push({ account: key, pid: p.id, name: p.name, itemId });
      const place = r.prizes.length > 1 ? ` (${ORD[winners.length - 1]} prize)` : '';
      this.g.mail?.system(p, `You won the ${r.name}!`, `Congratulations! Your ticket was drawn in the ${r.name} and you won ${this.name(itemId)}${place}. You'll find it in My Items.`, now);
    }
    const n = Object.keys(r.entries).length;
    r.drawn = { at: now, entrants: n, winners };
    this.takeBack();
    this.g.store.touch();
    const lines = winners.map((w, i) => `${r.prizes.length > 1 ? `${ORD[i]} prize, ` : ''}${this.name(w.itemId)}: ${this.chatName(this.g.db.players[w.pid])}`);
    const text = winners.length
      ? `The ${r.name} has been drawn from ${n} ${n === 1 ? 'entry' : 'entries'}! ${lines.join('. ')}. Congratulations!`
      : `The ${r.name} has been drawn, but nobody entered.`;
    this.g.chat.system(null, text);
    for (const [k, e] of Object.entries(r.entries)){
      const p = this.lordOf(k, e);
      if (p && !winners.some(w => w.pid === p.id)) this.g.mail?.system(p, `${r.name}: the winners`, `${text}\n\nThank you for entering!`, now);
    }
    this.g.log.info(`Raffle drawn: ${r.name}: ${winners.map(w => `${w.name} won ${this.name(w.itemId)}`).join(', ') || 'no winners'} (${n} entries)`);
    return r;
  }
  // Each tick: the reminders a day and an hour before, and the draw when it's time.
  tick(now = this.g.now()){
    const r = this.open(); if (!r) return;
    if (now >= r.drawAt){ this.draw(now); return; }
    // (the nearer one only, if the server was down for the other; none if the raffle opened that close to the draw)
    const left = r.drawAt - now, [k, ms, words] = left <= HOUR ? ['hour', HOUR, '1 hour'] : left <= DAY ? ['day', DAY, '24 hours'] : [];
    if (!k || r.reminded.includes(k)) return;
    r.reminded.push(...(k === 'hour' ? ['day', 'hour'] : ['day']).filter(x => !r.reminded.includes(x)));
    this.g.store.touch();
    if (r.drawAt - r.at <= ms) return;
    const n = Object.keys(r.entries).length;
    this.g.chat.system(null, `The ${r.name} is drawn in ${words}! Use your Raffle Ticket in My Items to enter (${n} ${n === 1 ? 'lord has' : 'lords have'} so far). Prizes: ${this.prizeText(r)}.`);
  }
}

module.exports = { Raffle, TICKET };
