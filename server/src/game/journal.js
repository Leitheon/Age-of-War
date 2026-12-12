'use strict';
// The journal (1.11.0; Fox, Dec 5 2026: "In the admin panel I need to be able to see the log of players activities,
// from attacks they have made to items they have used, researches they have done, buildings they have built ... So
// that if I suspect someone of cheating or bug abusing, I can fully investigate"): what each lord did and what came
// of it, one line each, for the admin page's Investigate view (admin.js). Kept per lord and kind in
// <data>/journal/<lord id>/<kind>.jsonl, the newest rules.journal.keep[kind] of each (older lines are dropped as new
// ones come). Kinds:
//   army      his marches (sent, recalled; what came of each attack, scout, transport and reinforcement: won or lost,
//             his losses, loot, finds, what was taken) and the battles fought in his cities
//   auto      the same for Coordinated Attacks, and Troop Goals' training (kept apart: they come by the thousand)
//   build     buildings started, queued, finished, demolished, cancelled and sped up
//   research  research started, finished, cancelled and sped up
//   troops    training and fortifications started, cancelled and sped up; troops dismissed; the wounded cured
//   item      the items (and cents) each of his commands gained or spent: bought, used, opened, rewards, speed-ups
//   quest     quests claimed
//   hero      heroes hired, dismissed, released, officials appointed and removed
//   other     every other command that changed something
// A line: { t: when, n: order, k: kind, c: city id, s: what happened }. Nothing here is shown to the lord.
const fs = require('fs');
const path = require('path');
const world = require('./world');

const KINDS = ['army', 'auto', 'build', 'research', 'troops', 'item', 'quest', 'hero', 'other'];
const KEEP = { army: 3000, auto: 6000, build: 3000, research: 1000, troops: 3000, item: 3000, quest: 1000, hero: 1000, other: 3000 };
// Commands the journal leaves out: polls and reads, and talk (chat and mail have their own places).
const SKIP = new Set(['common.step', 'common.mapDelta', 'common.serverTime', 'common.zoneInfo', 'common.worldChat', 'common.channelChat', 'common.privateChat',
  'common.allianceChat', 'common.setCityOrder', 'gameClient.version', 'login', 'register', 'auth.login', 'auth.resume', 'auth.register', 'auth.logout',
  'army.newArmy', 'mail.sendMail', 'mail.deleteMail', 'mail.readMail', 'mail.readOverMailList', 'mail.reportBug', 'mail.reportPlayer', 'report.deleteReport',
  'report.deleteAllReports', 'report.flagReport', 'report.markAllReportsRead', 'report.readOverReport', 'report.shareReport', 'common.addToFavorites',
  'automation.setHeroExcluded', 'hero.setHeroOrder', 'tutorial.step', 'common.setReturnReport']);
const MISSION_NAME = { 1: 'transport', 2: 'reinforcements', 3: 'scouts', 4: 'settlers', 5: 'attack', 7: 'colonizing attack', 10: 'anti-colonization march' };

const JOURNALS = new Set();   // (each server's, written out when the process stops)
class Journal {
  constructor(game){
    this.g = game; this.seq = 0; this.counts = new Map(); this.mem = new Map();
    // (lines wait here and go to disk together every 2 seconds, so the game never waits on the disk for them: Fox,
    // Dec 6 2026, "server response is slowing down again"; and when the server stops)
    this.pending = new Map();
    this.timer = setInterval(() => this.flush(), 2000); this.timer.unref?.();
    if (!JOURNALS.size) process.once('exit', () => { for (const j of JOURNALS) j.flush(); });
    JOURNALS.add(this);
  }
  flush(){
    if (!this.pending.size) return;
    const all = [...this.pending]; this.pending.clear();
    for (const [file, lines] of all){
      try {
        fs.appendFileSync(file, lines.join(''));
        const n = this.counts.get(file) || 0, keep = this.keep(path.basename(file, '.jsonl'));
        if (n > keep * 1.25){ const rest = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-keep); fs.writeFileSync(file, rest.join('\n') + '\n'); this.counts.set(file, rest.length); }
      } catch (e){ this.g.log.warn(`The journal couldn't be written: ${e.message}`); }
    }
  }
  get rules(){ return this.g.rules.journal || {}; }
  enabled(){ return this.rules.enabled !== false; }
  keep(kind){ return Number(this.rules.keep?.[kind]) || KEEP[kind] || 3000; }
  dir(pid){ return this.g.dataDir ? path.join(this.g.dataDir, 'journal', String(pid)) : null; }

  // ---------- writing ----------
  // (n: a place in the order taken earlier, so a command's own line comes before what it set off: command)
  add(p, kind, text, c = null, now = this.g.now(), n = null){
    if (!p || !text || !this.enabled()) return null;
    if (!KINDS.includes(kind)) kind = 'other';
    const line = { t: now, n: n ?? ++this.seq, k: kind, ...(c ? { c: c.id } : {}), s: String(text).slice(0, 2000) };
    const dir = this.dir(p.id);
    if (!dir){ const m = this.mem.get(p.id) || this.mem.set(p.id, []).get(p.id); m.push(line); if (m.length > 5000) m.splice(0, m.length - 5000); return line; }
    const file = path.join(dir, kind + '.jsonl');
    try {
      if (!this.counts.has(file)){ fs.mkdirSync(dir, { recursive: true }); this.counts.set(file, fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0); }
    } catch (e){ this.g.log.warn(`The journal couldn't be written: ${e.message}`); return line; }
    (this.pending.get(file) || this.pending.set(file, []).get(file)).push(JSON.stringify(line) + '\n');
    this.counts.set(file, this.counts.get(file) + 1);
    return line;
  }
  // The newest lines first: of kinds (all), of city id cityId (all), at most max.
  list(pid, { kinds = null, cityId = null, max = 300 } = {}){
    this.flush();
    const dir = this.dir(pid); let lines = [];
    if (!dir) lines = [...(this.mem.get(pid) || [])];
    else if (fs.existsSync(dir)){
      for (const k of kinds || KINDS){
        const file = path.join(dir, k + '.jsonl'); if (!fs.existsSync(file)) continue;
        for (const l of fs.readFileSync(file, 'utf8').split('\n')){ if (!l) continue; try { lines.push(JSON.parse(l)); } catch (e){} }
      }
    }
    return lines.filter(l => (!kinds || kinds.includes(l.k)) && (cityId == null || l.c === cityId)).sort((x, y) => y.t - x.t || y.n - x.n).slice(0, max);
  }
  // A lord gone for good (deleted, restarted): his journal goes too.
  drop(pid){ const dir = this.dir(pid); this.mem.delete(pid); if (dir){ for (const f of [...this.pending.keys()]) if (f.startsWith(dir + path.sep)) this.pending.delete(f); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e){} } }

  // ---------- words ----------
  n(v){ return Math.floor(Number(v) || 0).toLocaleString('en-US'); }
  resText(obj){ return Object.entries(obj || {}).filter(([, v]) => Number(v) > 0).map(([k, v]) => `${this.n(v)} ${k === 'wood' ? 'lumber' : k}`).join(', '); }
  troopName(f){ return Object.values(this.g.data.troops).find(t => t.field === f)?.name || f; }
  troopsText(obj){ return Object.entries(obj || {}).filter(([, v]) => Number(v) > 0).map(([f, v]) => `${this.n(v)} ${this.troopName(f)}`).join(', '); }
  building(typeId){ return this.g.logic.typeName(typeId); }
  tech(id){ return String(this.g.data.techs[id]?.name || `research ${id}`).trim(); }
  item(id){ return this.g.items.name(id); }
  place(id){ try { return this.g.armies.placeName(id); } catch (e){ const { x, y } = world.xy(id); return `(${x},${y})`; } }
  city(c){ return c ? c.name : '?'; }

  // ---------- commands ----------
  // What a command will change, looked at before it runs (what it worked on may be gone after).
  before(p, cmd, d){
    const c = d && d.castleId != null ? this.g.db.castles[d.castleId] : null, out = { c: c && c.playerId === p?.id ? c : null, t: this.g.now(), n: ++this.seq };
    if (!out.c) return out;
    const b = d.positionId != null ? out.c.buildings?.[d.positionId] : null;
    if (b) out.b = { typeId: b.typeId, level: b.level, status: b.status };
    if (d.queueId != null) out.q = this.g.buildQueue.find(out.c, d.queueId);
    if (cmd.startsWith('tech.')){ const r = this.g.research.inCity(p, out.c.id) || (this.g.research.running(p).length === 1 ? this.g.research.running(p)[0] : null); out.r = r ? { ...r } : null; }
    if (cmd === 'army.callBackArmy'){ const a = this.g.armies.list()[d.armyId]; if (a) out.a = { mission: a.mission, target: a.target, troops: { ...a.troops } }; }
    if (cmd.startsWith('troop.') || cmd.startsWith('fortifications.')) out.troops = { ...(out.c.troops || {}) };
    return out;
  }
  // After a command that went through: a line saying what it did, and one for the items and cents it moved.
  command(p, cmd, d, pre, items0, coins0){
    if (!p || !this.enabled()) return;
    const c = pre?.c || null, items = this.itemDelta(items0, p.items), coins = (p.coins || 0) - (coins0 || 0);
    const said = SKIP.has(cmd) ? null : this.describe(p, cmd, d || {}, pre || {}, c);
    if (said) this.add(p, said[0], said[1], c, pre?.t, pre?.n);
    if (items.length || coins) this.add(p, 'item', `${said ? said[1].replace(/\.$/, '') : this.label(cmd)}: ${[...items, ...(coins ? [`${coins > 0 ? '+' : '−'}${this.n(Math.abs(coins))} cents`] : [])].join(', ')}`, c, pre?.t, pre?.n != null ? pre.n + 0.5 : null);
  }
  itemDelta(before = {}, after = {}){
    const out = [];
    for (const id of new Set([...Object.keys(before || {}), ...Object.keys(after || {})])){
      const d = (after?.[id] || 0) - (before?.[id] || 0);
      if (d) out.push(`${d > 0 ? '+' : '−'}${this.n(Math.abs(d))} ${this.item(id)}`);
    }
    return out;
  }
  label(cmd){
    return { 'shop.buy': 'Bought', 'shop.buyPooled': 'Bought', 'shop.useGoods': 'Used an item', 'shop.useCastleGoods': 'Used an item', 'shop.buyResource': 'Bought resources', 'shop.sellItem': 'Sold to the shop',
      'quest.award': 'Quest reward', 'quest.awardAll': 'Quest rewards', 'hero.useItem': 'Used an item on a hero' }[cmd] || cmd;
  }
  describe(p, cmd, d, pre, c){
    const at = c ? ` in ${c.name}` : '', b = pre.b, B = id => this.building(id);
    const after = c && d.positionId != null ? c.buildings?.[d.positionId] : null;
    switch (cmd){
      case 'castle.newBuilding': return ['build', `Started building ${B(d.buildingType)}${at}.`];
      case 'castle.upgradeBuilding': return ['build', `Started upgrading ${B(after?.typeId ?? b?.typeId)} to level ${(b?.level || 0) + 1}${at}.`];
      case 'castle.destructBuilding': return ['build', `Started demolishing ${B(b?.typeId)} level ${b?.level ?? '?'}${at}.`];
      case 'castle.cancleBuildCommand': return ['build', `Cancelled work on ${b ? B(b.typeId) + ' level ' + b.level : 'a building'}${at}.`];
      case 'castle.speedUpBuildCommand': return ['build', `Sped up ${b ? B(b.typeId) : 'a building'}${at}${d.itemId ? ` (${this.item(d.itemId)})` : ''}.`];
      // (the entry as queued: the level the queue worked out, not the one the client sent; Upgrade mode sends none)
      case 'castle.newBuildingQueue': { const q = c?.buildQ?.[c.buildQ.length - 1]; return ['build', `Queued ${q ? `${B(q.typeId)} level ${q.level}` : `${B(d.type)} level ${d.level}`}${at}.`]; }
      case 'castle.demolishBuildingQueue': { const q = c?.buildQ?.[c.buildQ.length - 1]; return ['build', `Queued demolishing ${B(q?.typeId ?? b?.typeId ?? d.type)}${q ? ` to level ${q.level}` : ''}${at}.`]; }
      case 'castle.reorderBuildingQueue': return ['build', `Rearranged the build queue${at}.`];
      case 'castle.cancelBuildingQueue': return ['build', `Took ${pre.q ? `${B(pre.q.typeId)} level ${pre.q.level}` : 'a building'} out of the queue${at}.`];
      case 'castle.speedupBuildingQueue': return ['build', `Sped up queued ${pre.q ? `${B(pre.q.typeId)} level ${pre.q.level}` : 'building'}${at}${d.itemId ? ` (${this.item(d.itemId)})` : ''}.`];
      case 'tech.research': { const r = c && this.g.research.inCity(p, c.id); return ['research', `Started researching ${this.tech(d.techId ?? r?.techId)} level ${r?.level ?? '?'}${at}.`]; }
      case 'tech.cancelResearch': return ['research', `Cancelled researching ${pre.r ? `${this.tech(pre.r.techId)} level ${pre.r.level}` : ''}.`];
      case 'tech.speedUpResearch': return ['research', `Sped up researching ${pre.r ? `${this.tech(pre.r.techId)} level ${pre.r.level}` : ''}${d.itemId ? ` (${this.item(d.itemId)})` : ''}.`];
      case 'troop.produceTroop': return ['troops', `Started training ${this.n(d.num)} ${this.g.data.troops[d.troopType]?.name || 'troops'}${at}${d.toIdle || d.isShare ? ' (spread over the Barracks)' : ''}.`];
      case 'troop.cancelTroopProduce': return ['troops', `Cancelled a training batch${at}.`];
      case 'troop.accTroopProduce': return ['troops', `Sped up training${at}${d.itemId ? ` (${this.item(d.itemId)})` : ''}.`];
      case 'troop.disbandTroop': { const lost = this.lost(pre.troops, c?.troops); return ['troops', `Dismissed ${lost || 'troops'}${at}.`]; }
      case 'fortifications.produceWallProtect': return ['troops', `Started building ${this.n(d.num)} ${this.g.data.forts?.[d.wallProtectType]?.name || 'fortifications'}${at}.`];
      case 'fortifications.cancelFortificationProduce': return ['troops', `Cancelled fortifications${at}.`];
      case 'fortifications.destructWallProtect': return ['troops', `Destroyed ${this.n(d.num)} ${this.g.data.forts?.[d.wallProtectType]?.name || 'fortifications'}${at}.`];
      case 'fortifications.accTroopProduce': return ['troops', `Sped up fortifications${at}.`];
      case 'army.cureInjuredTroop': return ['troops', `Cured the wounded${at}.`];
      case 'army.disbandInjuredTroop': return ['troops', `Let the wounded go${at}.`];
      case 'army.callBackArmy': return ['army', `Recalled ${pre.a ? `the ${MISSION_NAME[pre.a.mission] || 'march'} to ${this.place(pre.a.target)} (${this.troopsText(pre.a.troops) || 'no troops'})` : 'an army'}.`];
      case 'field.giveUpField': return ['army', `Gave up ${this.place(d.fieldId)}${at}.`];
      case 'quest.award': { const def = this.g.quests.defs.get(Number(d.questId)); return ['quest', `Claimed the quest ${def?.name || d.questId}${at}.`]; }
      case 'quest.awardAll': return ['quest', `Claimed every finished quest${at} (Complete All).`];
      case 'hero.hireHero': return ['hero', `Hired a hero${at}.`];
      case 'hero.fireHero': return ['hero', `Dismissed a hero${at}.`];
      case 'hero.setOfficial': return ['hero', `Appointed ${this.heroName(c, d.heroId)} ${String(d.post || 'official')}.`];
      case 'hero.removeOfficial': return ['hero', `Removed the ${String(d.post || 'official')}.`];
      case 'hero.releaseHero': return ['hero', `Released a captive hero${at}.`];
      case 'shop.buy': case 'shop.buyPooled': case 'shop.useGoods': case 'shop.useCastleGoods': case 'hero.useItem': case 'shop.sellItem': return null;   // (the items line says it)
      case 'city.giveupCastle': return ['other', `Gave up the city ${c ? c.name : ''}.`];
      default: {
        const keys = Object.entries(d).filter(([k]) => k !== 'packageId').map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ');
        return ['other', `${cmd}${keys ? ` (${keys.slice(0, 300)})` : ''}${at}.`];
      }
    }
  }
  heroName(c, id){ const h = c ? this.g.heroes.find(c, id) : null; return h ? h.name : 'a hero'; }
  lost(before = {}, after = {}){ return this.troopsText(Object.fromEntries(Object.keys(before || {}).map(f => [f, (before[f] || 0) - (after?.[f] || 0)]).filter(([, v]) => v > 0))); }

  // ---------- what happens on its own ----------
  sent(p, c, a, hero, auto){
    const what = MISSION_NAME[a.mission] || 'march', carry = this.resText(a.carry);
    this.add(p, auto ? 'auto' : 'army', `Sent ${what === 'attack' && auto ? 'an automated attack' : what === 'attack' ? 'an attack' : what} from ${c.name} to ${this.place(a.target)}: ${this.troopsText(a.troops) || 'no troops'}${hero ? `, led by ${hero.name}` : ''}${carry ? `, carrying ${carry}` : ''}${a.noCapture ? ' (no capture)' : ''}.`, c);
  }
}

module.exports = { Journal, KINDS };
