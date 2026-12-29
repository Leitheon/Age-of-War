'use strict';
// Heroes: the Inn's offers, hiring, the Feasting Hall, the mayor, attribute points and levels.
// From the client: hiring costs level x 1,000 gold, salary is level x 20 gold an hour (2 here: rules.heroSalaryPerLevel), an Inn of level N
// shows N heroes and a Feasting Hall of level N holds N heroes.
const INN = 21, FEASTING_HALL = 27;
const STATUS = { FREE: 0, CHIEF: 1, GUARD: 2, SENT: 3, SEIZED: 4, BACK: 5 };
// The capital's officials (Fox, Dec 5 2026: "Designate 1 city as the "capital" and house those 3 heroes there, set
// them, and they buff the whole account"): the post, its name and the attribute that counts.
const POSTS = { mayor: { name: 'Mayor', stat: 'pol', label: 'Politics' }, general: { name: 'General', stat: 'atk', label: 'Attack' }, scientist: { name: 'Scientist', stat: 'int', label: 'Intelligence' } };
// 1.19.0: every other city's one post, the old mayor's (rules.cityDefenders): its Defender leads its defence.
const DEFENDER = 'defender';

// Ordinary heroes have a single name and one of the client's generic portraits (the same ones lords pick
// from). Two-part names and the numbered images/icon/hero/N.png portraits belong to historic heroes.
// Jonathan to Aaron (and Theobald) are NPC city heroes from Fox's live scout and battle reports (Oct 2026).
const MALE = ['Jonathan', 'Chapman', 'Matt', 'Griffith', 'Harry', 'Cleveland', 'Norman', 'Adrian', 'Alfred', 'Aaron', 'Jeffrey', 'Aldric', 'Alaric', 'Anselm', 'Arnulf', 'Baldric', 'Baldwin', 'Bertram', 'Bram', 'Cedric', 'Conrad', 'Corwin', 'Dietrich',
  'Dorran', 'Edgar', 'Edmund', 'Egbert', 'Emeric', 'Everard', 'Fenwick', 'Florian', 'Gareth', 'Garret', 'Gerald', 'Gilbert', 'Godric',
  'Gunther', 'Hadrian', 'Hamon', 'Harald', 'Henrik', 'Hubert', 'Ingram', 'Ivo', 'Jasper', 'Jorund', 'Konrad', 'Lambert', 'Leofric',
  'Leopold', 'Lothar', 'Lucan', 'Magnus', 'Mathias', 'Merrick', 'Niall', 'Norbert', 'Odo', 'Osbert', 'Osric', 'Oswald', 'Otto',
  'Percival', 'Perrin', 'Quentin', 'Raban', 'Randolf', 'Reinhold', 'Ranulf', 'Roderick', 'Roland', 'Rowan', 'Rupert', 'Sigmund',
  'Stellan', 'Talbot', 'Theobald', 'Thorald', 'Tristan', 'Ulric', 'Urban', 'Valerian', 'Viktor', 'Walter', 'Warin', 'Wendel',
  'Wilfred', 'Wolfram', 'Wystan', 'Yorick', 'Zoran', 'Ansgar', 'Bardolf', 'Casimir', 'Dunstan', 'Eustace', 'Folkert', 'Gerhard',
  'Humbert', 'Isembard', 'Jocelyn', 'Kenric', 'Lorcan', 'Meinhard', 'Nevil', 'Orrin', 'Piers', 'Radulf', 'Sebald', 'Tancred', 'Wido'];
const FEMALE = ['Una', 'Adela', 'Agnes', 'Alys', 'Amabel', 'Ava', 'Beatrix', 'Brienne', 'Cecily', 'Clemence', 'Edda', 'Edith', 'Elke',
  'Emmeline', 'Ermengarde', 'Gisela', 'Gunilla', 'Helga', 'Hesper', 'Hildegund', 'Ida', 'Ilse', 'Irmgard', 'Isolde', 'Jutta',
  'Kestrel', 'Liesel', 'Linnea', 'Maren', 'Mathilde', 'Odila', 'Orla', 'Petronel', 'Richenza', 'Rosamund', 'Sabine', 'Sibylla',
  'Tamsin', 'Tilde', 'Ursel', 'Vessa', 'Wilhelmina', 'Wren', 'Yara', 'Ysolde'];
const OLD_LAST = /^(\S+) (Ashdown|Blackmere|Coldwell|Dunmore|Elsworth|Fairholt|Greaves|Hollin|Ironside|Kettering|Lowe|Marchbank|Northam|Oakhurst|Pell|Redfern|Stroud|Thorne|Underhill|Vane|Westlake|Yarrow|Brack|Coombe|de Vere|of Aachen|von Hesse|Montfort)$/;
const pick = list => list[Math.floor(Math.random() * list.length)];
// Hero item buffs, keyed by the item that gives them.
const HERO_BUFF_OF = { atk: 'hero.power.1', int: 'hero.intelligence.1', pol: 'hero.management.1' };
const HERO_BUFF_NAMES = { 'hero.power.1': 'Excalibur: attack +25%', 'hero.intelligence.1': 'The Art of War: intelligence +25%', 'hero.management.1': 'The Wealth of Nations: politics +25%' };
// The portrait URL the client loads. Older saves stored a historic portrait number.
const portraitUrl = face => face == null ? undefined : typeof face === 'number' ? `images/icon/hero/${face}.png` : face;

class HeroLogic {
  constructor(data, rules, castleLogic){ this.data = data; this.rules = rules; this.castle = castleLogic; this.speed = castleLogic.speed; }

  list(c){ return c.heroes || (c.heroes = []); }
  find(c, id){ return this.list(c).find(h => h.id === id) || null; }
  // The capital system: a lord's officials serve from his capital (capitalOf, set by Game: the top city of his city
  // list) and their bonuses count in all his cities. Each holds one post and stays home (status CHIEF). An official
  // from before posts (a city's mayor) is its Mayor.
  postOf(h){ return h && h.status === STATUS.CHIEF ? (POSTS[h.post] || h.post === DEFENDER ? h.post : 'mayor') : null; }
  postName(h){ const k = this.postOf(h); return k === DEFENDER ? 'Defender' : POSTS[k]?.name || ''; }
  // A city's Defender (1.19.0): the hero holding the post there, or null.
  cityDefender(c){ return c ? this.list(c).find(h => h.status === STATUS.CHIEF && h.post === DEFENDER) || null : null; }
  capital(c){ return (this.capitalOf && c && this.capitalOf(c)) || c; }
  official(c, post){ const cap = c && this.capital(c); return cap ? this.list(cap).find(h => this.postOf(h) === post) || null : null; }
  chief(c){ return this.official(c, 'mayor'); }
  innLevel(c){ return this.castle.level(c, INN); }
  // A city's seats for heroes: rules.feastingHallSeats by its Feasting Hall's level (one a level without it).
  hallSize(c){ const L = this.castle.level(c, FEASTING_HALL), t = this.rules.feastingHallSeats; return Array.isArray(t) && t.length ? Number(t[Math.min(L, t.length - 1)]) || 0 : L; }
  // A lord's King or Queen (from the Queen quests' helm) takes no seat (Fox: ten heroes and the King or Queen as an
  // eleventh), so only the others count.
  // With rules.prisonersNeedNoSeat captives take no seat either.
  // (a Historic City's ruler, bound to it, takes no seat either)
  vacancies(c){ const free = this.rules.prisonersNeedNoSeat; return Math.max(0, this.hallSize(c) - this.list(c).filter(h => !h.king && h.bound == null && !(free && h.status === STATUS.SEIZED)).length); }
  // Room to hold a prisoner: any Feasting Hall with rules.prisonersNeedNoSeat, else a free seat.
  canHold(c){ return this.rules.prisonersNeedNoSeat ? this.hallSize(c) > 0 : this.vacancies(c) > 0; }
  expToNext(level){ return Math.round(this.rules.heroExpBase * level * level); }
  // Captives draw no salary (UNVERIFIED).
  salary(c){ return this.list(c).reduce((a, h) => a + (h.status === STATUS.SEIZED ? 0 : h.level * this.rules.heroSalaryPerLevel), 0); }
  total(h, k){ return h.base[k] + h.added[k]; }
  // Hero item buffs (Excalibur, The Art of War, The Wealth of Nations): +25% of base + added points.
  buffPct(h, k, now = Date.now()){ const b = HERO_BUFF_OF[k]; return b && (h.buffs?.[b] || 0) > now ? this.rules.heroItemBuffPercent ?? 25 : 0; }
  // Attribute points that count in battle and as mayor: base + added, item buffs, then worn gear.
  // ownerOf/gearOf are set by Game (gear depends on the lord's Workshop research).
  gear(h){ return this.gearOf ? this.gearOf(h) : { pol: 0, atk: 0, int: 0, speed: 0 }; }
  // (Beauty Trap, a stratagem: the hero's attack is 30-80% lower for a while.)
  effective(h, k, now = Date.now()){
    const trap = k === 'atk' && (h.beautyTrap?.until || 0) > now ? 1 - h.beautyTrap.pct : 1;
    // (Alchemist's Amplifier and Poisoned Feast: charms.js.)
    return (this.total(h, k) * (1 + this.buffPct(h, k, now) / 100) + (this.gear(h)[k] || 0)) * trap * (this.charmFactor ? this.charmFactor(h, now) : 1);
  }
  // An ordinary hero's leadership is his level, 1 to 100 (Fox). A historic hero's is his own base (the historic
  // heroes sheet) plus 1 for every level after the first (Fox). He leads (leadership x 10 + level) x leadership
  // troops in full (rules.leadership); see Combat.ledShare.
  // A King's or Queen's is rules.royalHero.leadership plus 1 a level after the first, as a historic hero's, and a
  // Legendary Ring hero's rules.ringHero.leadership plus 1 a level after the first (1.32.0; his level before).
  leadership(h){
    const lv = Math.max(1, Math.min(this.maxLevel(h), h.level || 1)), ring = h.ringHero ? this.rules.ringHero?.leadership : null;
    if (ring != null) return ring + lv - 1;
    return h.leadership != null ? h.leadership + (h.historic || h.king ? lv - 1 : 0) : lv;
  }
  // What the lord's officials give city c: the Mayor's politics (production in %, and the points for construction,
  // wall defences and population growth), the General's attack (points: troop training, TroopLogic.unitSeconds) and
  // the Scientist's intelligence (points: research, and the city's scouts against enemy scouts).
  mayorBonus(c, kind){
    const of = (post, k) => { const h = this.official(c, post); return h ? this.effective(h, k) : 0; };
    if (kind === 'production') return of('mayor', 'pol') * this.rules.mayorProductionPerPolitics;
    if (kind === 'points:pol') return of('mayor', 'pol');
    if (kind === 'attack' || kind === 'points:atk') return of('general', 'atk');
    if (kind === 'points:int') return of('scientist', 'int');
    return 0;
  }
  // What an official with v points gives, as the Feasting Hall lists it.
  postEffects(post, v){
    const R = this.rules, step = R.mayorStepPerPoint ?? 0.9986, pts = Math.floor(v), less = n => Math.round((1 - Math.pow(step, n)) * 1000) / 10;
    if (post === 'mayor'){
      const pop = Math.floor(pts / Math.max(1, Number(R.populationGrowthMayorStep) || 10)) * (Number(R.populationGrowthMayor) || 0);
      const store = Number(R.storageBonus?.mayorPolitics) > 0 ? Math.floor(pts / Number(R.storageBonus.mayorPolitics)) : 0;   // (1.36.0)
      return [`+${Math.floor(pts * (R.mayorProductionPerPolitics ?? 1))}% resource production`, ...(store ? [`+${store}% resource storage`] : []), `Buildings and wall defences take ${less(pts)}% less time`, ...(pop ? [`Population grows ${pop}% faster`] : [])];
    }
    if (post === 'general') return [`Troops take ${less(pts)}% less time to train`];
    if (post === 'scientist'){ const s = this.rules.scouting?.perIntelligence ?? 0.01; return [`Research takes ${less(pts)}% less time`, `Scouts at home ${Math.round(pts * s * 1000) / 10}% stronger against enemy scouts`]; }
    return [];
  }

  // ---------- the Inn ----------
  face(female){
    const p = this.data.portraits || {}, list = (female ? p.female : p.male) || [];
    return list.length ? pick(list) : female ? 'images/icon/player/faceB1.jpg' : 'images/icon/player/faceA1.jpg';
  }
  freshName(female, taken){
    const list = female ? FEMALE : MALE;
    for (let i = 0; i < 50; i++){ const n = pick(list); if (!taken.has(n)){ taken.add(n); return n; } }
    const n = pick(list) + ' ' + (2 + Math.floor(Math.random() * 8)); taken.add(n); return n;
  }
  makeHero(innLevel, faces, taken){
    const maxL = Math.max(1, innLevel * this.rules.innMaxLevelPerInnLevel);
    const level = Math.max(1, Math.round(1 + Math.pow(Math.random(), 1.8) * (maxL - 1)));
    const sex = Math.random() < (this.rules.heroFemaleChance ?? 0.25);
    return this.addLevelPoints({ name: this.freshName(sex, taken), level, exp: 0, base: this.innBase(), added: { pol: 0, atk: 0, int: 0 }, points: 0,
      loyalty: this.rules.heroStartLoyalty, face: this.face(sex), sex });
  }
  // An Inn hero's level-1 (base) stats: each one rolled evenly from 20 to 75 (rules.innHeroBase; Fox, Nov 29 2026:
  // "the highest base stat for an Inn hero should be 75. So base stat range is 20-75 for each stat"). They were a
  // total of about 60 + 1.5 x level, spread over the three, less the level's points (captured NPC heroes still are).
  innBase(rnd = Math.random){
    const r = this.rules.innHeroBase || { min: 20, max: 75 }, lo = Math.round(Number(r.min) || 0), hi = Math.max(lo, Math.round(Number(r.max) || 0));
    const roll = () => lo + Math.floor(rnd() * (hi - lo + 1));
    return { pol: roll(), atk: roll(), int: roll() };
  }
  // The points an Inn hero's level brought ((level - 1) x pointsPerLevel) go on top of his base, into added, in
  // proportion to his base stats, so his best stat grows most; base stays his level-1 stats (Holy Water gives the
  // points back to spend again).
  addLevelPoints(h){
    h.lv1 = 1; h.added = h.added || { pol: 0, atk: 0, int: 0 };
    const ks = ['pol', 'atk', 'int'], n = Math.max(0, Math.round((Math.max(1, h.level || 1) - 1) * this.pointsPerLevel(h)));
    const w = ks.map(k => Math.max(1, h.base[k] || 0)), sw = w[0] + w[1] + w[2];
    if (!n) return h;
    const share = w.map(x => n * x / sw), take = share.map(Math.floor);
    let left = n - take.reduce((a, b) => a + b, 0);
    for (const i of [0, 1, 2].sort((a, b) => (share[b] - take[b]) - (share[a] - take[a]))){ if (left <= 0) break; take[i]++; left--; }
    ks.forEach((k, i) => { h.added[k] = (h.added[k] || 0) + take[i]; });
    return h;
  }
  // Level-1 stats (Fox, Nov 24 2026: the Inn and the Feasting Hall show each stat's level-1 value beside it). An
  // ordinary hero's stats are rolled for the level he turns up at; the points that level brought ((level - 1) x
  // pointsPerLevel, 1 an ordinary hero) are moved out of base into added, so base is the hero's level-1 stats, as a
  // historic hero's (the sheet) and a Ring hero's already are. The totals don't change; Holy Water now gives those
  // points back to spend again. (Each stat keeps at least 5; the points come off in proportion to what's above 5.)
  // `keep`: a stat whose base stays as it is (a helm's promised attribute: itemUse.helm), the points come off the others.
  splitLevelPoints(h, level = h.level, keep = null){
    if (!h || h.historic || h.ringHero || h.lv1) return h;
    h.added = h.added || { pol: 0, atk: 0, int: 0 }; h.lv1 = 1;
    const ks = ['pol', 'atk', 'int'], room = ks.map(k => k === keep ? 0 : Math.max(0, (h.base[k] || 0) - 5)), sum = room.reduce((a, b) => a + b, 0);
    const n = Math.min(sum, Math.max(0, Math.round((Math.max(1, level || 1) - 1) * this.pointsPerLevel(h))));
    if (!n) return h;
    const share = room.map(r => n * r / sum), take = share.map(Math.floor);
    let left = n - take.reduce((a, b) => a + b, 0);
    for (const i of [0, 1, 2].sort((a, b) => (share[b] - take[b]) - (share[a] - take[a]))){ if (left <= 0) break; if (take[i] < room[i]){ take[i]++; left--; } }
    ks.forEach((k, i) => { h.base[k] -= take[i]; h.added[k] = (h.added[k] || 0) + take[i]; });
    return h;
  }
  // The level an older ordinary hero was rolled for (his base was about 60 + 1.5 x that level), for splitting it.
  rolledLevel(h){ const t = (h.base?.pol || 0) + (h.base?.atk || 0) + (h.base?.int || 0); return Math.max(1, Math.min(h.level || 1, Math.round((t - 60) / 1.5))); }
  // A total of roughly 60 + 1.5 x level points, spread unevenly so most heroes have a speciality.
  baseStats(level){
    const total = Math.round(60 + level * 1.5 + (Math.random() - 0.5) * 20);
    const w = [Math.random() + 0.3, Math.random() + 0.3, Math.random() + 0.3], s = w[0] + w[1] + w[2];
    const pol = Math.max(5, Math.round(total * w[0] / s)), atk = Math.max(5, Math.round(total * w[1] / s)), int = Math.max(5, total - pol - atk);
    return { pol, atk, int };
  }

  // ---------- captured heroes ----------
  // An NPC city's hero captured by this city's lord: held in the Feasting Hall (status 4, the client's
  // HERO_SEIZED_STATU) until persuaded or released. Needs an empty seat there (the client's text for the
  // capture policy). Its points are an Inn hero's of that level (UNVERIFIED).
  // tmpl: an NPC hero ({ name, level }) or a historic hero's full template (HistoricHeroLogic.offer, with
  // persuadeItem: the portrait persuading takes).
  seize(c, tmpl, nextId){
    if (!this.canHold(c)) return null;
    const taken = new Set(this.list(c).map(h => h.name));
    let name = tmpl.name;
    if (!tmpl.historic) for (let i = 2; taken.has(name); i++) name = `${tmpl.name} ${i}`;
    // Live, a captive's loyalty is 0 (Fox's screenshot of William Cecil, Captive).
    const h = { exp: 0, base: this.baseStats(tmpl.level), added: { pol: 0, atk: 0, int: 0 }, points: 0, face: this.face(false), sex: false,
      ...tmpl, loyaltyAfter: tmpl.loyalty ?? this.rules.heroStartLoyalty, loyalty: 0, id: nextId(), name, status: STATUS.SEIZED, seizedAt: Date.now() };
    if (!tmpl.base) this.splitLevelPoints(h, tmpl.level);
    this.list(c).push(h);
    return h;
  }
  seized(h){ return !!h && h.status === STATUS.SEIZED; }
  // Persuading costs level x 1,000 gold (the client: "The persuasion of this hero {0} costs {1} gold"; it
  // always works here, UNVERIFIED).
  // A historic hero also takes the hero's portrait (persuadeItem; the client shows "needs {n} {item}").
  persuade(c, id, items = {}){
    const h = this.find(c, id); if (!this.seized(h)) return [-1, 'That hero isn\'t a captive.'];
    const cost = h.level * (this.rules.persuadeGoldPerLevel ?? 1000);
    if (this.rules.prisonersNeedNoSeat && !this.vacancies(c)) return [-1, `${h.name} can only join when the Feasting Hall has a free seat. Upgrade it or dismiss a hero first.`];
    if (h.persuadeItem && !((items[h.persuadeItem] || 0) > 0)) return [-1, `Persuading ${h.name} takes ${h.name}'s portrait (Enquire Details at the Inn).`];
    const [medal, medals] = h.persuadeItem ? ['', 0] : this.persuadeNeed(h);
    if (medal && (items[medal] || 0) < medals) return [-1, `Persuading ${h.name} takes ${medals} ${this.data?.items?.[medal]?.name || medal}${medals > 1 ? 's' : ''}.`];
    if (c.res.gold < cost) return [-1, `Persuading ${h.name} costs ${cost.toLocaleString('en-US')} gold.`];
    c.res.gold -= cost; h.status = STATUS.FREE; h.hiredAt = Date.now(); h.loyalty = h.loyaltyAfter ?? this.rules.heroStartLoyalty; delete h.seizedAt; delete h.loyaltyAfter;
    const item = h.persuadeItem; delete h.persuadeItem;
    return { hero: h, item, medal, medals };
  }
  release(c, id){
    const h = this.find(c, id); if (!this.seized(h)) return [-1, 'That hero isn\'t a captive.'];
    c.heroes = this.list(c).filter(x => x !== h);
    return { hero: h };
  }
  // Heroes from saves before 0.3.5 got a historic portrait and an invented two-part name: give them a
  // generic portrait, and drop the surname I made up (a name the player chose is kept).
  // A lord's royal hero: a lord (sex 0) has a Queen, a lady a King (Fox), with the live game's own portrait.
  royalOf(p){ return p?.sex ? 'king' : 'queen'; }
  makeRoyal(h, p){
    const r = this.royalOf(p), wasDefault = !h.name || h.name === 'King' || h.name === 'Queen';
    h.king = r; h.sex = r === 'queen'; h.face = `images/icon/player/${r}.png`;
    if (wasDefault) h.name = r === 'queen' ? 'Queen' : 'King';
    this.royalStats(h);
    return h;
  }
  // A royal hero's base stats and leadership (rules.royalHero); his spent and unspent points stay. True if changed.
  royalStats(h){
    const r = this.rules.royalHero || {}, b = r.base, L = r.leadership;
    let changed = false;
    if (b != null && (h.base?.pol !== b || h.base?.atk !== b || h.base?.int !== b)){ h.base = { pol: b, atk: b, int: b }; changed = true; }
    if (L != null && h.leadership !== L){ h.leadership = L; changed = true; }
    return changed;
  }
  // A Legendary Ring hero's rolled base stats no higher than rules.ringHero.max (1.32.0, Fox, Dec 27 2026: the top
  // roll 190 to 112); his spent and unspent points stay. True if changed.
  ringStats(h){
    const hi = this.rules.ringHero?.max;
    if (!h?.ringHero || hi == null || !h.base) return false;
    let changed = false;
    for (const k of ['pol', 'atk', 'int']) if (h.base[k] > hi){ h.base[k] = hi; changed = true; }
    return changed;
  }
  migrate(c, p = null){
    let changed = false;
    // 0.3.98: royal heroes from before became a Queen for a lord and a King for a lady, with the royal portraits.
    // (and, Nov 25 2026, every royal hero to rules.royalHero's stats, wherever he is)
    for (const h of this.list(c)) if (this.ringStats(h)) changed = true;
    for (const h of this.list(c)) if (h.king){
      if (this.royalStats(h)) changed = true;
      if (!p) continue;
      const before = `${h.king}|${h.face}|${h.name}`;
      this.makeRoyal(h, p);
      if (`${h.king}|${h.face}|${h.name}` !== before) changed = true;
    }
    const taken = new Set(this.list(c).map(h => h.name));
    for (const h of this.list(c)){
      if (typeof h.face !== 'number') continue;
      h.face = this.face(!!h.sex); changed = true;
      const m = OLD_LAST.exec(h.name);
      if (m && !taken.has(m[1])){ taken.delete(h.name); h.name = m[1]; taken.add(h.name); }
    }
    if (c.inn && c.inn.offers?.some(o => typeof o.face === 'number')){ delete c.inn; changed = true; }
    return changed;
  }
  refreshInn(c, now, faces){
    const L = this.innLevel(c);
    const taken = new Set(this.list(c).map(h => h.name));
    c.inn = { offers: L ? Array.from({ length: L }, () => this.makeHero(L, faces, taken)) : [], refreshAt: now + this.rules.innRefreshMinutes * 60000 / this.speed };
    return c.inn;
  }
  innOffers(c, now, faces){
    if (!c.inn || c.inn.refreshAt <= now || c.inn.offers.length !== this.innLevel(c) && !c.inn.hired) this.refreshInn(c, now, faces);
    return c.inn.offers;
  }
  // Ordinary offers, then historic heroes who came to this city's Inn (they stay until hired).
  innList(c, now, faces){ return [...this.innOffers(c, now, faces), ...(c.innHistoric || [])]; }
  // rules.innRestock: a hero hired from the Inn's offers is replaced by a new one at once (else the Inn waits for
  // its next refresh).
  hire(c, name, nextId, faces = null){
    let offers = c.inn?.offers || [];
    let i = offers.findIndex(o => o.name === name);
    if (i < 0 && c.innHistoric){ offers = c.innHistoric; i = offers.findIndex(o => o.name === name); }
    if (i < 0) return [-1, 'That hero has already left the Inn.'];
    if (!this.vacancies(c)) return [-1, this.hallSize(c) ? 'Your Feasting Hall is full. Upgrade it or dismiss a hero first.' : 'Build a Feasting Hall to house heroes.'];
    const o = offers[i], cost = o.level * this.rules.heroHireCostPerLevel;
    if (c.res.gold < cost) return [-1, `Hiring ${o.name} costs ${cost.toLocaleString('en-US')} gold.`];
    c.res.gold -= cost;
    if (offers === c.inn?.offers && this.rules.innRestock && this.innLevel(c)){
      const taken = new Set([...this.list(c).map(h => h.name), ...offers.map(x => x.name)]);
      offers.splice(i, 1, this.makeHero(this.innLevel(c), faces, taken));
    } else { offers.splice(i, 1); if (offers === c.inn?.offers) c.inn.hired = true; }
    const h = { id: nextId(), ...o, status: STATUS.FREE, hiredAt: Date.now() };
    this.list(c).push(h);
    return { hero: h };
  }

  // ---------- the Feasting Hall ----------
  fire(c, id){
    const h = this.find(c, id); if (!h) return [-1, 'No such hero.'];
    if (h.status === STATUS.SENT) return [-1, 'That hero is leading an army. Recall the army first.'];
    if (h.bound != null) return [-1, `${h.name} is bound to ${c.name} and can't be dismissed: he serves whoever holds the city.`];
    c.heroes = this.list(c).filter(x => x !== h);
    return { hero: h };
  }
  // Appoint hero id, at home in the capital c, to post: whoever held it steps down, and a hero moving from another
  // post leaves that one empty.
  appoint(c, id, post){
    if (post === DEFENDER) return this.appointDefender(c, id);
    if (!POSTS[post]) return [-1, 'There is no such post.'];
    const cap = this.capital(c);
    if (cap !== c) return [-1, `Officials serve from your capital, ${cap?.name || 'the top city in your city list'}. Appoint them in its Feasting Hall.`];
    const h = this.find(c, id); if (!h) return [-1, 'No such hero.'];
    if (h.status === STATUS.SEIZED) return [-1, `${h.name} is a captive.`];
    if (h.status !== STATUS.FREE && h.status !== STATUS.CHIEF) return [-1, `${h.name} is away. Only heroes at home in your capital can be appointed.`];
    if (this.postOf(h) === post) return { changed: [] };
    const old = this.official(c, post), changed = [];
    if (old){ old.status = STATUS.FREE; delete old.post; changed.push(old); }
    h.status = STATUS.CHIEF; h.post = post; changed.push(h);
    return { changed };
  }
  // Make hero id, at home in city c (not the capital), its Defender; whoever held the post steps down (1.19.0).
  appointDefender(c, id){
    if (this.capital(c) === c) return [-1, `${c.name} is your capital: its strongest hero at home leads its defence. Defenders are for your other cities.`];
    const h = this.find(c, id); if (!h) return [-1, 'No such hero.'];
    if (h.status === STATUS.SEIZED) return [-1, `${h.name} is a captive.`];
    if (h.status !== STATUS.FREE && h.status !== STATUS.CHIEF) return [-1, `${h.name} is away. Only a hero at home in ${c.name} can be its Defender.`];
    if (this.postOf(h) === DEFENDER) return { changed: [] };
    const old = this.cityDefender(c), changed = [];
    if (old){ old.status = STATUS.FREE; delete old.post; changed.push(old); }
    h.status = STATUS.CHIEF; h.post = DEFENDER; changed.push(h);
    return { changed };
  }
  // hero.promoteToChief (the Flash client's): the capital's Mayor, another city's Defender (the old mayor's slot).
  promote(c, id){ return this.appoint(c, id, this.capital(c) === c ? 'mayor' : DEFENDER); }
  // A hero of city c leaves his post (no hero named: the capital's Mayor, another city's Defender).
  discharge(c, id){
    const own = this.capital(c) === c ? 'mayor' : DEFENDER;
    const h = id != null ? this.find(c, id) : this.list(c).find(x => this.postOf(x) === own);
    if (!h || !this.postOf(h)) return [-1, id != null ? 'That hero holds no post.' : own === DEFENDER ? 'This city has no Defender.' : 'This city has no mayor.'];
    h.status = STATUS.FREE; delete h.post;
    return { changed: [h] };
  }
  // (1.35.0) A hero's attribute points can go to one attribute by themselves (a player, Dec 28 2026: "Would also be
  // nice to have heroes auto-assign attribute points to their focus, for example auto assign to Attack"; Fox: a choice
  // for each hero in the hero window, Off to start). h.autoStat: 'pol', 'atk' or 'int'. Switched on, the points
  // waiting go there at once; after that each level's new points (autoLevel), so points a Holy Water gives back wait
  // to be placed by hand.
  setAutoStat(c, id, stat){
    const h = this.find(c, id); if (!h) return [-1, 'No such hero.'];
    const k = String(stat || '');
    if (k && !['pol', 'atk', 'int'].includes(k)) return [-1, 'Choose Politics, Attack or Intelligence.'];
    if (!k){ delete h.autoStat; return { hero: h }; }
    h.autoStat = k;
    this.autoAssign(h, h.points);
    return { hero: h };
  }
  autoAssign(h, n){
    const k = h?.autoStat, m = Math.min(Math.max(0, Math.floor(n) || 0), h?.points || 0);
    if (!k || !m || !h.added) return 0;
    h.added[k] = (h.added[k] || 0) + m; h.points -= m;
    return m;
  }
  addPoints(c, id, pol, atk, int){
    const h = this.find(c, id); if (!h) return [-1, 'No such hero.'];
    const v = [pol, atk, int].map(x => Math.max(0, Math.floor(Number(x) || 0)));
    const sum = v[0] + v[1] + v[2];
    if (!sum) return [-1, 'Choose where to put the points.'];
    if (sum > h.points) return [-1, `${h.name} has only ${h.points} point${h.points === 1 ? '' : 's'} to spend.`];
    h.added.pol += v[0]; h.added.atk += v[1]; h.added.int += v[2]; h.points -= sum;
    return { hero: h };
  }
  // The highest level: 100, 120 for a hero from a Legendary Ring, 150 for a historic hero (Fox's live captures: eight
  // Ring heroes at 120, 109 ordinary heroes at 100; the live hero ranking's top 594 are historic heroes at 150).
  maxLevel(h){
    if (h?.ringHero) return this.rules.ringHero?.maxLevel ?? 120;
    if (h?.historic) return this.rules.historicHeroes?.maxLevel ?? 150;
    return this.rules.heroMaxLevel ?? 100;
  }
  // Points a level: 2 for Ring heroes (Fox's capture), 1 for historic heroes (live: Gao Guiying at 150 holds 150 over
  // her sheet, her gear aside: historicHeroes.ppl), rules.heroPointsPerLevel for the rest.
  pointsPerLevel(h){
    if (h?.ringHero) return this.rules.ringHero?.pointsPerLevel ?? 2;
    if (h?.historic) return this.rules.historicHeroes?.pointsPerLevel ?? 1;
    return this.rules.heroPointsPerLevel;
  }
  // Levelling up spends the experience the level needs (live: 150 x level^2). A Ring hero gets 2 points a level
  // (Fox's capture: Jessica went 1 to 13 with 24 points), any other hero rules.heroPointsPerLevel. An ordinary hero
  // at 100 keeps no experience (all 109 of Fox's show 0); a Ring hero at 120 goes on gathering it (8.5 million).
  levelUp(c, id){
    const h = this.find(c, id); if (!h) return [-1, 'No such hero.'];
    if (h.level >= this.maxLevel(h)) return [-99, `${h.name} is already at the highest level, ${this.maxLevel(h)}.`];
    const need = this.expToNext(h.level);
    if (h.exp < need) return [-99, 'You have insufficient experience points to upgrade.'];
    const pts = this.pointsPerLevel(h); h.exp -= need; h.level += 1; h.points += pts;
    if (h.level >= this.maxLevel(h) && !h.ringHero && !h.historic) h.exp = 0;
    this.autoAssign(h, pts);   // (1.35.0)
    this.onLevel?.(h, h.level - 1, h.level);
    return { hero: h };
  }
  // What persuading a captive takes besides gold, as the HeroBean's itemId and itemAmount (live, Fox's captures):
  // a historic hero his portrait; any other hero above level 50 one medal tier for every 10 levels past 50, as many
  // medals as the tier (54: 1 Cross Medal, 100: 5 Courage Medals, 120: 7 Freedom Medals); nothing at 50 and below.
  persuadeNeed(h){
    if (h.persuadeItem) return [h.persuadeItem, 1];
    const n = Math.min(9, Math.ceil(((h.level || 1) - 50) / 10));
    return n > 0 ? [`hero.loyalty.${n}`, n] : ['', 0];
  }
  award(c, id){
    const h = this.find(c, id); if (!h) return [-1, 'No such hero.'];
    if (h.loyalty >= 100) return [-1, `${h.name} is already completely loyal.`];
    const cost = h.level * this.rules.heroAwardGoldPerLevel;
    if (c.res.gold < cost) return [-1, `A reward for ${h.name} costs ${cost.toLocaleString('en-US')} gold.`];
    c.res.gold -= cost; h.loyalty = Math.min(100, h.loyalty + this.rules.heroAwardLoyalty);
    return { hero: h };
  }
  resetPoints(c, id, items){
    const h = this.find(c, id); if (!h) return [-1, 'No such hero.'];
    const need = Math.max(1, Math.ceil(h.level / 10));   // "One more consumed every 10 levels"
    if ((items['hero.reset.1'] || 0) < need) return [-44, `Resetting ${h.name} takes ${need} Holy Water.`];
    items['hero.reset.1'] -= need;
    h.points += h.added.pol + h.added.atk + h.added.int; h.added = { pol: 0, atk: 0, int: 0 };
    return { hero: h, used: need };
  }
  rename(c, id, name){
    const h = this.find(c, id); if (!h) return [-1, 'No such hero.'];
    if (h.historic) return [-1, 'A historic hero keeps his own name.'];
    name = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!name || name.length > 20) return [-1, 'Hero names must be 1 to 20 characters.'];
    if (/[<>&"]/.test(name)) return [-1, 'Hero names can\'t use < > & or ".'];   // (as city names: security review, Nov 28 2026)
    h.name = name; return { hero: h };
  }
  gainExp(h, xp){ if (h.ringHero || h.historic || h.level < this.maxLevel(h)) h.exp += Math.max(0, Math.round(xp)); this.autoLevel(h); }
  // rules.heroAutoLevel: a hero goes up a level (with its attribute points) as soon as he has the experience, as
  // many levels as it covers; the web client has no Level Up button. Returns the levels gained.
  autoLevel(h){
    if (!this.rules.heroAutoLevel || !h) return 0;
    let n = 0;
    let got = 0;
    while (h.level < this.maxLevel(h) && h.exp >= this.expToNext(h.level)){ const pts = this.pointsPerLevel(h); h.exp -= this.expToNext(h.level); h.level += 1; h.points += pts; got += pts; n++; }
    if (n && h.level >= this.maxLevel(h) && !h.ringHero && !h.historic) h.exp = 0;
    if (got) this.autoAssign(h, got);
    if (n) this.onLevel?.(h, h.level - n, h.level);
    return n;
  }

  // The HeroBean the client reads. Shown attributes are management+politics, power+attack, stratagem+intelligence.
  // ability: above 0 for a historic hero. The Flash client ignores it, but RoboEvony (written against the live
  // servers) reads it: a hero with ability goes to 150, a Ring hero (isHero 4) to 120, any other to 100, and
  // isHero 1 with ability 0 is a royal hero. With 0 it stopped levelling historic heroes at 100 (Fox, Oct 2026).
  // The hero screens show each attribute as (points + gear) x (1 + its BuffAdded / 100): BuffAdded is sent as the
  // share that makes that the attribute that counts (effective: the Excalibur-type items, Alchemist's Amplifier,
  // Poisoned Feast, Beauty Trap), so a buffed or poisoned hero shows his stats as they stand (Fox, Nov 28 2026: "any
  // buffs to hero stats should also show on the hero screens in the feasting hall"). buffs lists what's on him.
  bean(h, rules = this.rules){
    const now = Date.now(), g = this.gear(h), r1 = x => Math.round(x * 100) / 100;
    const buffs = Object.entries(h.buffs || {}).filter(([, end]) => end > now).map(([typeId, endTime]) => ({ typeId, endTime, descName: HERO_BUFF_NAMES[typeId] || typeId }));
    if ((h.beautyTrap?.until || 0) > now) buffs.push({ typeId: 'BeautyTrap', endTime: h.beautyTrap.until, descName: `Beauty Trap: attack -${Math.round(h.beautyTrap.pct * 100)}%` });
    if (this.charmBuffs) buffs.push(...this.charmBuffs(h, now));
    const shown = k => { const raw = this.total(h, k) + (g[k] || 0), pct = raw > 0 ? (this.effective(h, k, now) / raw - 1) * 100 : 0; return Math.abs(pct) < 1e-9 ? 0 : Math.round(pct * 1e6) / 1e6; };
    return { id: h.id, name: h.name, level: h.level, experience: h.exp, upgradeExp: this.expToNext(h.level), status: this.statusOf ? this.statusOf(h) : h.status, loyalty: h.loyalty,
      management: this.total(h, 'pol'), power: this.total(h, 'atk'), stratagem: this.total(h, 'int'), politics: r1(g.pol), attack: r1(g.atk), intelligence: r1(g.int),
      managementAdded: h.added.pol, powerAdded: h.added.atk, stratagemAdded: h.added.int,
      managementBuffAdded: shown('pol'), powerBuffAdded: shown('atk'), stratagemBuffAdded: shown('int'),
      remainPoint: h.points, autoStat: h.autoStat || '', post: this.postOf(h) || '', logoUrl: portraitUrl(h.face), isHero: h.king ? 2 : h.historic ? 1 : h.ringHero ? 4 : 0, npc_id: h.historic || 0, sex: !!h.sex, speed: r1(g.speed), stamina: 100, maxStrength: 100, morale: 100,
      leadership: this.leadership(h), leadershipAdded: this.leadership(h) * 10, ability: h.historic ? 1 : 0, defence: 0, fieldtype: 1, itemAmount: this.persuadeNeed(h)[1], itemId: this.persuadeNeed(h)[0], infro: h.infro || '', facebook_id: '', fbFriendName: '',
      buffs, equipmentbean: this.gearBeans ? this.gearBeans(h) : [] };
  }
  // An Inn offer costs gold only (hire): no persuading medals or portrait, so the Recruit Hero window shows none (1.20.1:
  // Fox, Dec 21 2026, a level 64 hero showed "Gem 2", the medals persuading a captive of that level takes).
  offerBean(o, i){ return { ...this.bean({ id: -(i + 1), status: STATUS.FREE, ...o }), itemId: '', itemAmount: 0 }; }
}

module.exports = { HeroLogic, HERO_STATUS: STATUS, POSTS, INN, FEASTING_HALL, portraitUrl, HERO_BUFF_OF, HERO_BUFF_NAMES, MALE, FEMALE };
