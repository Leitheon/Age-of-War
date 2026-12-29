'use strict';
// Gift links: Evony's Facebook gifts, for Discord (Fox, Nov 30 2026: "the posts generate a link to share in discord.
// So the post will pop up in-game and will generate a link the user can copy/paste into discord. When other users
// click on the link, they get the reward in-game. Let's use all of the reward options").
//
// Something worth telling happens to a lord (a new title, a conquered city, a level 10 valley, ...): the server makes
// a story with a gift, an offer, and the web client pops it up asking whether to share it (Fox, Dec 1 2026: "Make it so
// you have to confirm that you want to generate the link? ... Then you can pick which 5 you do each day. And you can
// get the reward from it when another player claims it"). Shared (gift.share; rules.gifts.sharesPerDay a day, every
// kind counting), it gets its link, <site>/gift?id=<24 hex>, to copy; turned down (gift.dismiss), it's gone; left, it
// waits for its hours. When the first other lord collects it, the sharer gets the gift too (not one of his day's
// collections: "The player getting a copy of the reward will not count toward their daily 10 claims"). The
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
// rules.gifts: sharesPerDay (stories a lord may share a day, 5; as many as happen are offered), claimsPerPost (lords
// who may collect one, 10), claimsPerDay (gifts a lord may collect a day, 10), hours (how long an offer waits, and a
// link works once shared, 24), sharerGift (true: the sharer gets the gift too at the first collection), heroLevelStep (25), innHeroStat (70),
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
const RES_WORD = { food: 'Food', wood: 'Lumber', stone: 'Stone', iron: 'Iron', gold: 'Gold' };
const DEFAULTS = { enabled: true, sharesPerDay: 5, sharerGift: true, claimsPerPost: 10, claimsPerDay: 10, hours: 24, heroLevelStep: 25, innHeroStat: 70, checkAlts: true };
const SESSION_DAYS = 60, DAY = 86400000;
const ID = /^[0-9a-f]{24}$/;

class GiftLinks {
  constructor(game){ this.g = game; }
  // A story's words without map coordinates (Fox, Dec 2 2026: "remove coordinates from facebook links. people don't
  // like their coordinates being revealed"): the stories leave them out, and this takes "(123,456)" out of any
  // older story's, on its page, its preview and the pop-up.
  static noCoords(t){ return String(t || '').replace(/\s*(?:at\s*)?\(\s*-?\d+\s*,\s*-?\d+\s*\)/g, '').replace(/\s+([.!,])/g, '$1').trim(); }
  get rules(){ return { ...DEFAULTS, ...(this.g.rules.gifts || {}) }; }
  get db(){ return (this.g.db.giftLinks ??= {}); }

  // The pack a story of family fam gives from lord p: a sized pack at his title's size, else the one pack.
  pack(p, fam){
    const t = Math.max(0, Math.min(9, p?.title || 0));
    if (fam === 'bonus'){ const b = this.rules.bonusPacks; return (Array.isArray(b) && b.length === 10 ? b : BONUS)[t]; }
    return TIERED.has(fam) ? `player.box.fbgift.${fam}.${TIERS[t]}` : `player.box.fbgift.${fam}`;
  }
  // (1.35.2) The Reinforcement packs a lord may put in a story's link instead of his title's (Fox, Dec 28 2026: "Players
  // are asking to be able to choose what level of reward to include in the link. People prefer Ballistas and so are
  // staying at Furstin instead of promoting to Prinzessin, because prinzessin gives battering rams"): each title's pack
  // up to his own, every one a different troop. Only for a story not shared yet, and only troop packs (the others'
  // tiers are the same thing, smaller). [] when there's no choice.
  choices(s, p = this.posterOf(s)){
    if (!s || s.shared !== false || !String(s.item).startsWith('player.box.fbgift.troop.')) return [];
    const top = Math.max(0, Math.min(9, p?.title || 0)), out = [];
    for (let t = 0; t <= top; t++){ const item = `player.box.fbgift.troop.${TIERS[t]}`; if (this.g.data.items[item]) out.push({ item, name: this.giftName(item, 1), contents: this.contents(item, 1) }); }
    return out.length > 1 ? out : [];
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

  // A story for lord p, offered to share (null when gift links are off or the pack is unknown): to his web client at
  // once if he is on; else it waits (pending) for the next time he is, for its hours. As many as happen.
  story(p, kind, fam, headline, text, now = this.g.now()){
    const R = this.rules; if (!R.enabled || !p) return null;
    if (p.giftQuiet?.[kind]) return null;   // (a kind the lord turned off: gift.quiet)
    const item = this.pack(p, fam); if (!this.g.data.items[item]) return null;
    this.prune(now);
    const id = crypto.randomBytes(12).toString('hex');
    const count = this.countOf(p, fam);
    const s = this.db[id] = { id, playerId: p.id, kind, item, ...(count > 1 ? { count } : {}), headline: GiftLinks.noCoords(headline), text: GiftLinks.noCoords(text), at: now, until: now + R.hours * 3600000,
      shared: false, claims: [], nets: [], devices: [], seen: false };
    this.g.store.touch();
    this.offer(p, s, now);
    this.g.log.info(`Gift link offered to ${p.name}: ${headline} (${this.giftName(item, count)})`);
    return s;
  }
  offer(p, s, now = this.g.now()){ if (this.g.online.get(p.id)?.web) this.g.push(p.id, 'server.GiftStory', { story: this.bean(s, now) }); }
  // Stories lord p may still share today.
  sharesLeft(p, now = this.g.now()){ const day = this.g.quests.today(now); return Math.max(0, this.rules.sharesPerDay - (p?.giftShares?.day === day ? p.giftShares.n : 0)); }
  // Lord p shares his story id: it gets its link, working for its hours from now. free: not one of his day's (the
  // admin page's "make his link again"). The story, or [code, message].
  // item: one of its choices to put in the link instead (1.35.2).
  share(p, id, now = this.g.now(), { free = false, item = null } = {}){
    const s = this.find(id), R = this.rules;
    if (!s || s.playerId !== p?.id || s.declined) return [-1, 'That story is gone.'];
    if (s.shared !== false) return s;
    if (!(s.until > now)) return [-1, 'That story has expired.'];
    if (item && item !== s.item){
      if (!this.choices(s, p).some(c => c.item === item)) return [-1, "You can't put that pack in this link."];
      s.item = item;
    }
    const day = this.g.quests.today(now);
    if (!free){
      if (!this.sharesLeft(p, now)) return [-1, `You've shared ${R.sharesPerDay} gift links today, the most a day. You can share more after the daily reset.`];
      p.giftShares = { day, n: (p.giftShares?.day === day ? p.giftShares.n : 0) + 1 };
    }
    Object.assign(s, { shared: true, sharedAt: now, until: now + this.hoursOf(s) * 3600000 });
    this.g.store.touch();
    this.g.log.info(`${p.name} shared a gift link: ${s.headline} (${this.giftName(s.item, s.count || 1)})`);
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
  // Gifts lord p may still collect today (rules.gifts.claimsPerDay).
  claimsLeft(p, now = this.g.now()){ const day = this.g.quests.today(now); return Math.max(0, this.rules.claimsPerDay - (p?.giftClaims?.day === day ? p.giftClaims.n : 0)); }
  // (a link's own limits: the admin page's links have theirs)
  maxOf(s){ return s.max ?? this.rules.claimsPerPost; }
  hoursOf(s){ return s.hours ?? this.rules.hours; }

  // A story as the client and the link page show it.
  // A kind of story as Player Info's Gift Pop-ups lists it (GiftLinks.KIND_LABELS; the hero levels by rules.gifts.heroLevelStep).
  kindLabel(kind){
    const step = this.rules.heroLevelStep || 25, t = GiftLinks.KIND_LABELS[kind] || '';
    return t.replace('{step}', step).replace('{step2}', step * 2).replace('{step3}', step * 3);
  }
  // Every kind a lord can turn off, and whether he has (gift.quietList).
  quietList(p){ return GiftLinks.QUIET_KINDS.map(kind => ({ kind, label: this.kindLabel(kind), quiet: !!p?.giftQuiet?.[kind] })); }
  bean(s, now = this.g.now()){
    const it = this.g.data.items[s.item] || {}, poster = this.posterOf(s), n = s.count || 1, max = this.maxOf(s);
    const shared = s.shared !== false, R = this.rules;
    return { id: s.id, kind: s.kind, about: this.kindLabel(s.kind), headline: GiftLinks.noCoords(s.headline), text: GiftLinks.noCoords(s.text), item: s.item, count: n, itemName: this.giftName(s.item, n), contents: this.contents(s.item, n),
      icon: it.icon ? `/flash/${it.icon}` : '', url: shared ? this.link(s.id) : '', shared, from: s.from || poster?.name || '', until: s.until, expired: !(s.until > now),
      max, hours: this.hoursOf(s), collected: s.claims.length, left: Math.max(0, max - s.claims.length),
      ...(poster ? { sharesLeft: this.sharesLeft(poster, now), sharesPerDay: R.sharesPerDay, sharerGift: !!R.sharerGift } : {}),
      ...(!shared && poster ? (c => c.length ? { choices: c } : {})(this.choices(s, poster)) : {}) };
  }
  // The stories lord p hasn't dismissed yet, still open (the client asks when it starts: gift.pending).
  pending(p, now = this.g.now()){ return Object.values(this.db).filter(s => s.playerId === p.id && !s.seen && s.until > now).sort((a, b) => a.at - b.at).map(s => this.bean(s, now)); }
  // Closing a story: a shared one's pop-up is done with; one not shared is turned down, for good.
  dismiss(p, id){ const s = this.find(id); if (s && s.playerId === p.id && !s.seen){ s.seen = true; if (s.shared === false) s.declined = true; this.g.store.touch(); } }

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
    if (!s || s.shared === false) return no("This gift link doesn't work. Check that you copied all of it.");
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
    // The first lord to collect it: the sharer gets the gift too, not one of his day's collections.
    if (poster && R.sharerGift && !s.sharerPaid){
      s.sharerPaid = now;
      this.g.items.add(poster, s.item, n); this.g.pushItems(poster, [s.item]);
      this.g.mail?.system(poster, `${p.name} collected your gift`, `${p.name} collected the ${this.giftName(s.item, n)} from your gift link ("${s.headline}"). You got ${n > 1 ? 'them' : 'one'} too: ${n > 1 ? 'they are' : 'it is'} in My Items.`, now);
      this.g.log.info(`${poster.name} got ${this.giftName(s.item, n)} for sharing (first collected by ${p.name})`);
    }
    this.g.security?.activity?.({ type: 'gift', lord: p.name, ids: [p.id, s.playerId].filter(Boolean), ip: who.ip, local: who.local || undefined, device: dev || undefined, note: `collected ${n > 1 ? n + ' ' : ''}${s.item} from ${by}'s link ${s.id}` }, now);
    this.g.log.info(`${p.name} collected ${this.giftName(s.item, n)} from ${by}'s gift link`);
    const b = this.bean(s, now), more = this.claimsLeft(p, now);
    const after = more ? ` You can collect ${more} more ${more === 1 ? 'gift' : 'gifts'} today.` : ' That was your last gift for today.';
    return { ok: 1, item: s.item, count: n, itemName: b.itemName, contents: b.contents, icon: b.icon, from: b.from, left: b.left, claimsLeft: more,
      msg: (n > 1 ? `${b.itemName} are in your items in Age of War. Open them from My Items.` : `${/^[AEIOU]/i.test(b.itemName) ? 'An' : 'A'} ${b.itemName} is in your items in Age of War. Open it from My Items.`) + after };
  }

  // ---------- the stories ----------
  // (each says what happened in a line, and who it happened to)
  promoted(p, kind, name){
    if (kind === 'title') return this.story(p, 'title', 'bonus', `${p.name} is now ${/^[AEIOU]/.test(name) ? 'an' : 'a'} ${name}!`, `${p.name} earned the title of ${name} in Age of War.`);
    return this.story(p, 'rank', 'bonus', `${p.name} was promoted to ${name}!`, `${p.name} rose to the rank of ${name} in Age of War.`);
  }
  // (no coordinates in any of them: noCoords)
  conquered(p, cityName){ return this.story(p, 'conquer', 'troop', `${p.name} conquered ${cityName}!`, `${p.name}'s army took ${cityName} and made it ${p.name}'s city.`); }
  valleyTaken(p, valleyName, res){ return this.story(p, 'valley', res, `${p.name} took a level 10 ${valleyName}!`, `${p.name}'s army won a level 10 ${valleyName}.`); }
  cityFounded(p, cityName){ return this.story(p, 'city', 'bonus', `${p.name} founded a new city!`, `${p.name} built a new city, ${cityName}.`); }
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

// The kinds of story a lord can turn off (gift.quiet): the amulets' top prizes (Fox, Dec 13 2026: "when rolling amulets
// add an option to ignore facebook popups"), and since 1.35.0 every kind (a player, Dec 28 2026: "Would be nice to be
// able to disable certain types of popups. My heroes are leveling up a lot and I get spammed a lot with the level up
// gift popup"; Fox: a "Stop these pop-ups" button on each pop-up, and Player Info's Gift Pop-ups to turn them back on).
// A kind turned off makes no story, and so no gift. Their names as Player Info lists them (kindLabel).
GiftLinks.KIND_LABELS = { title: 'A new title', rank: 'A new military rank', conquer: 'A city conquered', valley: 'A level 10 valley taken',
  city: 'A new city founded', farm: 'A Farm reaching level 10', sawmill: 'A Sawmill reaching level 10', quarry: 'A Quarry reaching level 10',
  ironmine: 'An Ironmine reaching level 10', market: 'A Marketplace reaching level 10', research: 'A research reaching level 10',
  heroLevel: 'A hero reaching level {step}, {step2}, {step3} ...', heroJoined: 'A captive hero joining you', innHero: 'A strong hero hired at the Inn',
  wheel: "An amulet's top prize" };
GiftLinks.QUIET_KINDS = Object.keys(GiftLinks.KIND_LABELS);

module.exports = { GiftLinks, TIERS, BONUS };
