'use strict';
// Gift links: Evony's Facebook gifts, for Discord (Fox, Nov 30 2026: "the posts generate a link to share in discord.
// So the post will pop up in-game and will generate a link the user can copy/paste into discord. When other users
// click on the link, they get the reward in-game. Let's use all of the reward options").
//
// Something worth telling happens to a lord (a new title, a conquered city, a level 10 valley, ...): the server makes
// a story with a gift and a link, <site>/gift?id=<24 hex>, and the web client pops it up with the link to copy. The
// link's page (pages/gift.html) carries the preview tags Discord shows as a card. Another lord who opens it, signed
// in (the aow_session cookie), collects the gift into his items there; one who isn't signs in at /?gift=<id> and the
// client collects it (gift.claim). The gifts are the game's own Facebook packs (player.box.fbgift.*): the food,
// lumber, stone, iron, gold and troop packs in ten sizes, the size the sharer's title (Civilian "Minor" to Prinzessin
// "Royal", as the troop packs are named), and others; and its friend-visit Bonus Reward packs (player.box.visit.*.2
// and .major: all five resources) in six sizes, also by title (BONUS). The Speaker packs were the promotions' and a
// new city's gifts until Fox (Nov 30 2026): "Since speakers are useless, we need a better reward that fits with
// someone leveling up their title or rank": Bonus Reward packs for both, and for a new city; "10x the civilian/knight
// reward, 3x the other rewards": a Bonus Reward gift is that many packs (BONUS_COUNT). The admin page's Gifts tab
// makes links too (make): any item, any number, from "Age of War", for as many lords and as long as it says.
//
// What makes a story, and its gift:
//   title       a new title (Quests)                           Bonus Reward pack
//   rank        a new military rank (Quests)                   Bonus Reward pack
//   conquer     a city conquered (NPC, Historic or a lord's)   Reinforcement (troop) pack
//   valley      a level 10 valley taken by the lord's own attack (not Coordinated Attacks)
//                                                              Food (Lake, Swamp, Grassland), Wood (Forest),
//                                                              Stone (Desert) or Iron (Hill) pack
//   city        a new city founded (a flat or a city token)    Bonus Reward pack
//   farm, sawmill, quarry, ironmine, market: a Farm, Sawmill, Quarry, Ironmine or Marketplace reaching level 10
//                                                              Farming, Lumbering, Stone pack, Mining, Merchant
//   research    a research reaching level 10                   Minor Speedup Pack
//   heroLevel   a hero reaching level 25, 50, 75, ...          Minor EXP. Pack
//   heroJoined  a captive persuaded to join                    Minor Hero Pack
//   innHero     an Inn hero hired with a base attribute of 70 or more (or a historic hero)
//                                                              Minor Redistribution Pack (Holy Water)
//   wheel       the Wheel of Fortune's top prize               Minor Fortune Pack
//
// rules.gifts: storiesPerDay (a lord's stories a day, 5; a new title or rank always makes one, and isn't counted), claimsPerPost (lords who may collect one, 10), claimsPerDay
// (gifts a lord may collect a day, 10), hours (how long a link works, 24), heroLevelStep (25), innHeroStat (70),
// checkAlts (true: not from a network or browser the sharer signs in from, and one a network and browser a post),
// bonusPacks (ten item ids, Civilian to Prinzessin: the Bonus Reward packs by title), bonusCounts (ten numbers: how many
// of that pack a gift is).
const crypto = require('crypto');
const { netOf } = require('./security');

const TIERS = ['minor', 'lesser', 'medium', 'normal', 'greater', 'superior', 'major', 'super', 'grand', 'royal'];
const TIERED = new Set(['food', 'wood', 'stone', 'iron', 'gold', 'troop']);
// The Bonus Reward pack for each title, Civilian to Prinzessin (rules.gifts.bonusPacks: another ten).
const BONUS = ['minor.2', 'minor.2', 'lesser.2', 'lesser.2', 'medium.2', 'medium.2', 'greater.2', 'greater.2', 'superior.2', 'major'].map(x => `player.box.visit.${x}`);
const BONUS_COUNT = [10, 10, 3, 3, 3, 3, 3, 3, 3, 3];
// Stories a lord gets however many he has had that day: promotions (story).
const UNLIMITED = new Set(['title', 'rank']);
const RES_WORD = { food: 'Food', wood: 'Lumber', stone: 'Stone', iron: 'Iron', gold: 'Gold' };
const DEFAULTS = { enabled: true, storiesPerDay: 5, claimsPerPost: 10, claimsPerDay: 10, hours: 24, heroLevelStep: 25, innHeroStat: 70, checkAlts: true };
const SESSION_DAYS = 60, DAY = 86400000;
const ID = /^[0-9a-f]{24}$/;

class GiftLinks {
  constructor(game){ this.g = game; }
  get rules(){ return { ...DEFAULTS, ...(this.g.rules.gifts || {}) }; }
  get db(){ return (this.g.db.giftLinks ??= {}); }

  // The pack a story of family fam gives from lord p: a sized pack at his title's size, else the one pack.
  pack(p, fam){
    const t = Math.max(0, Math.min(9, p?.title || 0));
    if (fam === 'bonus'){ const b = this.rules.bonusPacks; return (Array.isArray(b) && b.length === 10 ? b : BONUS)[t]; }
    return TIERED.has(fam) ? `player.box.fbgift.${fam}.${TIERS[t]}` : `player.box.fbgift.${fam}`;
  }
  // How many of the pack a story of family fam gives (Bonus Reward packs: rules.gifts.bonusCounts by title).
  countOf(p, fam){
    if (fam !== 'bonus') return 1;
    const t = Math.max(0, Math.min(9, p?.title || 0)), c = this.rules.bonusCounts;
    return Math.max(1, Math.floor(Number((Array.isArray(c) && c.length === 10 ? c : BONUS_COUNT)[t]) || 1));
  }
  // What a pack holds, in words: what opening it gives when that's all set amounts of resources (the Major Bonus
  // Reward's description says 1,280,000 food; it holds, and the game says, 640,000), else its description. For n
  // packs, what they hold in all.
  contents(item, n = 1){
    const set = this.g.itemUse?.chests?.sets(item) || [];
    if (set.length === 1 && set[0].length && set[0].every(e => e.kind === 'res' && e.min === e.max && RES_WORD[e.key]))
      return (n > 1 ? 'In all: ' : 'Includes: ') + set[0].map(e => `${RES_WORD[e.key]} ${(e.min * n).toLocaleString('en-US')}`).join(', ');
    return String(this.g.data.items[item]?.desc || '').trim();
  }
  // A gift's name: "Medium Bonus Reward", or "3 × Medium Bonus Reward".
  giftName(item, n = 1){ const name = String(this.g.data.items[item]?.name || item).trim(); return n > 1 ? `${n} × ${name}` : name; }
  link(id){ return `${String(this.g.siteUrl() || '').replace(/\/+$/, '')}/gift?id=${id}`; }
  find(id){ return ID.test(String(id || '')) ? this.db[id] || null : null; }
  posterOf(s){ return s ? this.g.db.players[s.playerId] || null : null; }
  accountOf(p){ return p ? Object.values(this.g.db.accounts || {}).find(a => a.playerId === p.id) || null : null; }

  // A story for lord p (null when gift links are off, the pack is unknown, or he has had today's stories). It goes to
  // his web client at once if he is on; else it waits (pending) for the next time he is.
  // A new title or rank always makes one, and doesn't count toward the day's (UNLIMITED: Fox, Dec 1 2026: "A player
  // just reached Viscount and did not get a reward link to share": his day's 5 had gone on hero levels and Inn heroes).
  // One the day's limit stops is in the log, so the admin can see why.
  story(p, kind, fam, headline, text, now = this.g.now()){
    const R = this.rules; if (!R.enabled || !p) return null;
    const item = this.pack(p, fam); if (!this.g.data.items[item]) return null;
    const day = this.g.quests.today(now), always = UNLIMITED.has(kind);
    if (p.giftStories?.day !== day) p.giftStories = { day, n: 0 };
    if (!always && p.giftStories.n >= R.storiesPerDay){ this.g.log.info(`No gift link for ${p.name}: ${headline} (${R.storiesPerDay} already today)`); return null; }
    if (!always) p.giftStories.n++;
    this.prune(now);
    const id = crypto.randomBytes(12).toString('hex');
    const count = this.countOf(p, fam);
    const s = this.db[id] = { id, playerId: p.id, kind, item, ...(count > 1 ? { count } : {}), headline: String(headline), text: String(text || ''), at: now, until: now + R.hours * 3600000, claims: [], nets: [], devices: [], seen: false };
    this.g.store.touch();
    const conn = this.g.online.get(p.id);
    if (conn?.web) this.g.push(p.id, 'server.GiftStory', { story: this.bean(s, now) });
    this.g.log.info(`Gift link for ${p.name}: ${headline} (${this.giftName(item, count)})`);
    return s;
  }
  // A link from the server itself (the admin page): n of item, for the first max lords, for hours. Its sharer is
  // from ("Age of War"); no lord's, so anyone may collect it. The new story, or [code, message].
  make({ item, count = 1, max = 1, hours = 168, from = 'Age of War', headline = '', text = '' }, now = this.g.now()){
    if (!this.g.data.items[item]) return [-1, `There is no item ${item}.`];
    count = Math.floor(Number(count)); max = Math.floor(Number(max)); hours = Number(hours);
    if (!(count >= 1 && count <= 1000)) return [-1, 'How many: 1 to 1,000.'];
    if (!(max >= 1 && max <= 1000)) return [-1, 'Lords who may collect it: 1 to 1,000.'];
    if (!(hours > 0 && hours <= 24 * 90)) return [-1, 'How long: up to 90 days.'];
    const id = crypto.randomBytes(12).toString('hex'), by = String(from || 'Age of War').trim().slice(0, 40) || 'Age of War';
    const s = this.db[id] = { id, playerId: null, from: by, kind: 'admin', item, ...(count > 1 ? { count } : {}), max, hours,
      headline: String(headline || '').trim().slice(0, 100) || `A gift from ${by}`, text: String(text || '').trim().slice(0, 300) || `${by} sends you ${this.giftName(item, count)}.`,
      at: now, until: now + hours * 3600000, claims: [], nets: [], devices: [], seen: true };
    this.g.store.touch();
    this.g.log.info(`Gift link made on the admin page: ${this.giftName(item, count)} for ${max} ${max === 1 ? 'lord' : 'lords'}, ${hours} hours (${id})`);
    return s;
  }
  // Links whose time is up go (a day after, so their page can still say so).
  prune(now = this.g.now()){ for (const [id, s] of Object.entries(this.db)) if (!(s.until > now - DAY)) delete this.db[id]; }
  // (a link's own limits: the admin page's links have theirs)
  maxOf(s){ return s.max ?? this.rules.claimsPerPost; }
  hoursOf(s){ return s.hours ?? this.rules.hours; }

  // A story as the client and the link page show it.
  bean(s, now = this.g.now()){
    const it = this.g.data.items[s.item] || {}, poster = this.posterOf(s), n = s.count || 1, max = this.maxOf(s);
    return { id: s.id, kind: s.kind, headline: s.headline, text: s.text, item: s.item, count: n, itemName: this.giftName(s.item, n), contents: this.contents(s.item, n),
      icon: it.icon ? `/flash/${it.icon}` : '', url: this.link(s.id), from: s.from || poster?.name || '', until: s.until, expired: !(s.until > now),
      max, hours: this.hoursOf(s), collected: s.claims.length, left: Math.max(0, max - s.claims.length) };
  }
  // The stories lord p hasn't dismissed yet, still open (the client asks when it starts: gift.pending).
  pending(p, now = this.g.now()){ return Object.values(this.db).filter(s => s.playerId === p.id && !s.seen && s.until > now).sort((a, b) => a.at - b.at).map(s => this.bean(s, now)); }
  dismiss(p, id){ const s = this.find(id); if (s && s.playerId === p.id && !s.seen){ s.seen = true; this.g.store.touch(); } }

  // The lord signed in in a browser, from its aow_session cookie (handlers/auth.js keeps sha256(token) -> account).
  sessionLord(token, now = this.g.now()){
    if (!token) return null;
    const s = this.g.db.sessions?.[crypto.createHash('sha256').update(String(token)).digest('hex')];
    const a = s && this.g.db.accounts?.[s.account];
    if (!a || !((s.at || 0) > now - SESSION_DAYS * DAY) || !a.playerId) return null;
    const p = this.g.db.players[a.playerId];
    return p ? { a, p } : null;
  }

  // Lord p collects gift id. who: where he is ({ ip, local, device }: his game connection, or the link page's
  // request). { ok: 1, ... } or { ok: 0, msg }.
  claim(p, id, who = {}, now = this.g.now()){
    const R = this.rules, no = msg => ({ ok: 0, msg });
    if (!R.enabled) return no('Gift links are turned off on this server.');
    const s = this.find(id);
    if (!s) return no("This gift link doesn't work. Check that you copied all of it.");
    if (!(s.until > now)) return no(`This gift has expired. Gifts can be collected for ${this.hoursOf(s)} hours after they're shared.`);
    if (!p) return no('Sign in to Age of War to collect this gift.');
    if (s.playerId === p.id) return no('This is your own gift. Share the link with your friends so they can collect it.');
    if (s.claims.includes(p.id)) return no('You already collected this gift.');
    if (s.claims.length >= this.maxOf(s)) return no(this.maxOf(s) === 1 ? 'This gift has been collected.' : `All ${this.maxOf(s)} gifts from this post have been collected.`);
    const day = this.g.quests.today(now), got = p.giftClaims?.day === day ? p.giftClaims.n : 0;
    if (got >= R.claimsPerDay) return no(`You've collected ${R.claimsPerDay} gifts today, the most a day. Come back after the daily reset.`);
    // (a lord's other accounts: not from a network or browser the sharer signs in from; one a network and browser)
    const net = who.ip && !who.local ? netOf(who.ip) : null, dev = who.device || null;
    if (R.checkAlts){
      const seen = this.accountOf(this.posterOf(s))?.seen || {};
      const posterNets = new Set(Object.keys(seen.ips || {}).map(netOf)), posterDevs = new Set(Object.keys(seen.devices || {}));
      if ((net && posterNets.has(net)) || (dev && posterDevs.has(dev))) return no("Gifts can't be collected from a network or browser the lord who shared them uses.");
      if ((net && s.nets.includes(net)) || (dev && s.devices.includes(dev))) return no('This gift was already collected from your network or browser.');
    }
    const n = s.count || 1;
    this.g.items.add(p, s.item, n);
    p.giftClaims = { day, n: got + 1 };
    s.claims.push(p.id); if (net) s.nets.push(net); if (dev) s.devices.push(dev);
    this.g.store.touch();
    this.g.pushItems(p, [s.item]);
    const poster = this.posterOf(s);
    const by = s.from || poster?.name || '?';
    this.g.security?.activity?.({ type: 'gift', lord: p.name, ids: [p.id, s.playerId].filter(Boolean), ip: who.ip, local: who.local || undefined, device: dev || undefined, note: `collected ${n > 1 ? n + ' ' : ''}${s.item} from ${by}'s link ${s.id}` }, now);
    this.g.log.info(`${p.name} collected ${this.giftName(s.item, n)} from ${by}'s gift link`);
    const b = this.bean(s, now);
    return { ok: 1, item: s.item, count: n, itemName: b.itemName, contents: b.contents, icon: b.icon, from: b.from, left: b.left,
      msg: n > 1 ? `${b.itemName} are in your items in Age of War. Open them from My Items.` : `${/^[AEIOU]/i.test(b.itemName) ? 'An' : 'A'} ${b.itemName} is in your items in Age of War. Open it from My Items.` };
  }

  // ---------- the stories ----------
  // (each says what happened in a line, and who it happened to)
  promoted(p, kind, name){
    if (kind === 'title') return this.story(p, 'title', 'bonus', `${p.name} is now ${/^[AEIOU]/.test(name) ? 'an' : 'a'} ${name}!`, `${p.name} earned the title of ${name} in Age of War.`);
    return this.story(p, 'rank', 'bonus', `${p.name} was promoted to ${name}!`, `${p.name} rose to the rank of ${name} in Age of War.`);
  }
  conquered(p, cityName, place){ return this.story(p, 'conquer', 'troop', `${p.name} conquered ${cityName}!`, `${p.name}'s army took ${place} and made it ${p.name}'s city.`); }
  valleyTaken(p, valleyName, res, place){ return this.story(p, 'valley', res, `${p.name} took a level 10 ${valleyName}!`, `${p.name}'s army won the ${valleyName} at ${place}.`); }
  cityFounded(p, cityName, x, y){ return this.story(p, 'city', 'bonus', `${p.name} founded a new city!`, `${p.name} built ${cityName} at (${x},${y}).`); }
  built(p, typeId, level, cityName){
    const fam = { 7: 'farming', 4: 'lumbering', 5: 'stone', 6: 'mining', 23: 'merchant' }[typeId];
    if (!fam || level !== 10) return null;
    const name = this.g.data.buildings[typeId]?.name || 'building';
    return this.story(p, { 7: 'farm', 4: 'sawmill', 5: 'quarry', 6: 'ironmine', 23: 'market' }[typeId], fam, `${p.name}'s ${name} reached level 10!`, `${p.name} built a level 10 ${name} in ${cityName}.`);
  }
  researched(p, techId, level){
    if (level !== 10) return null;
    const name = String(this.g.data.techs[techId]?.name || 'a research').trim();
    return this.story(p, 'research', 'speedup', `${p.name} mastered ${name}!`, `${p.name} finished level 10 of ${name}.`);
  }
  // (the lord found only for a step reached: heroes level up often)
  heroLevel(h, from, to){
    const step = this.rules.heroLevelStep; if (!step || !h || !(to > from)) return null;
    const mark = Math.floor(to / step) * step;
    if (mark <= from || mark < step) return null;
    const p = this.lordOfHero(h); if (!p) return null;
    return this.story(p, 'heroLevel', 'exp', `${h.name} reached level ${mark}!`, `${p.name}'s hero ${h.name} is now level ${to}.`);
  }
  heroJoined(p, h){ return this.story(p, 'heroJoined', 'herohunting', `${h.name} joined ${p.name}!`, `${p.name} persuaded ${h.name} (level ${h.level}) to join.`); }
  innHired(p, h){
    const b = h.base || {}, best = Math.max(b.pol || 0, b.atk || 0, b.int || 0);
    if (!h.historic && best < this.rules.innHeroStat) return null;
    return this.story(p, 'innHero', 'holywater', h.historic ? `${p.name} hired the famous ${h.name}!` : `${p.name} hired a hero of rare talent!`,
      h.historic ? `${h.name} joined ${p.name} from the Inn.` : `${h.name} joined ${p.name} from the Inn with ${best} in an attribute.`);
  }
  wheelWon(p, prize){ return this.story(p, 'wheel', 'amulet', `${p.name} won ${prize} on the Wheel of Fortune!`, `${p.name} spun an amulet and won the top prize.`); }
  // The lord whose city a hero is in (heroes don't know their lord), for hero stories.
  lordOfHero(h){
    for (const c of Object.values(this.g.db.castles)) if ((c.heroes || []).includes(h)) return this.g.db.players[c.playerId] || null;
    return null;
  }
}

module.exports = { GiftLinks, TIERS, BONUS, UNLIMITED };
