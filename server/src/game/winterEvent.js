'use strict';
// The winter holiday event (Fox, Dec 17 2026: "Let's activate the winter holiday event. I want every single attack hit
// to have a 0.1% chance to drop the relic of krampus item. These items will be able to be turned in for items in the
// shop in the holiday tab."). rules.winterEvent:
//   relic       the item an attack can find (the client's own Relic of the Krampus)
//   dropChance  the chance each attack has, won or lost, against anything (a Coordinated Attack's is halved like
//               every drop, rules.automation.dropShare); no daily cap (Fox: none)
//   from        when drops begin (null: already begun)
//   dropsUntil  when attacks stop finding relics (Fox: Jan 6)
//   shopUntil   when the shop's Holiday tab closes (Fox: "Drops end Jan 6, shop stays a week")
//   tab         the Holiday tab's name
//   shop        [[itemId, relics], ...]: what the tab sells, and for how many relics each
// Turn the event off with "winterEvent": { "dropsUntil": null } (or an earlier date) in data/rules.json.
const when = v => v == null || v === '' ? null : typeof v === 'number' ? v : Date.parse(v);

class WinterEvent {
  constructor(g){ this.g = g; }
  get cfg(){ return this.g.rules.winterEvent || null; }
  // Whether attacks find relics, and whether the Holiday tab is open, at `now`.
  begun(now){ const f = when(this.cfg?.from); return f == null || now >= f; }
  dropsOpen(now = this.g.now()){
    const c = this.cfg, end = when(c?.dropsUntil);
    return !!(c?.relic && (c.dropChance > 0) && end != null && now < end && this.begun(now));
  }
  shopOpen(now = this.g.now()){
    const c = this.cfg, end = when(c?.shopUntil ?? c?.dropsUntil);
    return !!(c?.relic && c.shop?.length && end != null && now < end && this.begun(now));
  }
  relicId(){ return this.cfg?.relic || null; }
  relicName(){ const id = this.relicId(); return String(this.g.data.items[id]?.name || id || '').trim(); }
  // An attack's roll: { id, n: 1 } when it finds a relic, else null.
  drop(now = this.g.now(), rnd = Math.random){
    if (!this.dropsOpen(now) || !this.g.data.items[this.cfg.relic]) return null;
    return rnd() < this.cfg.dropChance ? { id: this.cfg.relic, n: 1 } : null;
  }
  // What the Holiday tab sells: items the game has, with a whole price of at least 1 relic.
  wares(){
    const items = this.g.data.items;
    return (this.cfg?.shop || []).map(([id, price]) => [id, Math.floor(Number(price))]).filter(([id, price]) => items[id] && price >= 1);
  }
  price(itemId){ return this.wares().find(([id]) => id === itemId)?.[1] || 0; }
  // Buy one of `itemId` with relics: [code, message] when it can't be done, else { itemId, count, relics }.
  buy(p, itemId, now = this.g.now()){
    if (!this.shopOpen(now)) return [-1, 'The Holiday shop is closed.'];
    const price = this.price(itemId), relic = this.relicId();
    if (!price) return [-44, 'That item is not in the Holiday shop.'];
    const have = p.items?.[relic] || 0;
    if (have < price) return [-28, `That costs ${price} ${this.plural(price)}; you have ${have}.`];
    this.g.items.take(p, relic, price);
    this.g.items.add(p, itemId, 1);
    this.g.store.touch();
    this.g.log.info(`${p.name} turned in ${price} ${this.plural(price)} for ${String(this.g.data.items[itemId].name).trim()}`);
    return { itemId, count: p.items[itemId] || 0, relics: p.items[relic] || 0 };
  }
  plural(n){ const name = this.relicName(); return n === 1 ? name : name.replace(/^Relic\b/, 'Relics'); }
}

module.exports = { WinterEvent };
