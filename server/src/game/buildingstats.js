'use strict';
// What a building's level gives, now and at the next level, for the web client's building window (Fox, Nov 30 2026:
// "If a building has an applicable bonus, it should be displayed on its window like the resource fields do").
// castle.checkOutUpgrade carries it as levelStats: effects, each { name, value, next, unit }, a line under the
// building's name ("Population cap: 1,500 → Lv 6: 2,100 (+600)"); next is null at the top level. A value is a
// number (unit '%' or '×' after it) or, for the Beacon Tower, words. The Warehouse window has its own line for its
// capacity, so a Warehouse sends warehouseCapacity and nextWarehouseCapacity (the city's whole protected amount) for
// it instead. Resource fields: castle.levelStats.
//
// Each number is the one the server itself uses (and so with what bears on it in this city, as Stockpile on the
// Warehouse and a Historic City on the Rally Spot):
//   Cottage          its share of the population limit (castle.popMax)
//   Barracks         its training speed, only while rules.trainingSpeedPerBarracksLevel is set (troops.unitSeconds)
//   Inn              heroes offered at a time and their highest level (heroes.refreshInn, makeHero)
//   Marketplace      trade orders open at once (market.post)
//   Relief Station   how much faster marches to the lord's own cities go (armies.stationParam)
//   Academy          the highest research level (research.condition)
//   Feasting Hall    heroes the city can keep (heroes.vacancies)
//   Embassy          allied armies it can host (armies.cantStation), and an alliance's size while no
//                    rules.alliances.memberCap holds it lower (alliances.memberLimit)
//   Rally Spot       armies out at once and troops in each (armies.send, troopLimit)
//   Beacon Tower     what the city sees of enemy marches on their way (armies.enemyBean)
//   Town Hall        building plots outside the walls and the highest resource field level (castle.outsideSlots, condition)
//   Walls            wall space for defenses and the range they give defenders (forts.space, combat.wallRange)
// The Stable, Forge and Workshop give nothing by level (they open troops, research and gear), so they show nothing.
const BEACON_DEFAULTS = { purpose: 2, arrival: 3, lord: 4, origin: 5, kinds: 6, rough: 7, exact: 8, hero: 9 };
const BEACON_WORDS = { purpose: 'mission', arrival: 'arrival time', lord: 'lord', origin: 'starting point', kinds: 'troop types',
  rough: 'rough troop numbers', exact: 'exact troop numbers', hero: 'hero' };

class BuildingStats {
  constructor(game){ this.g = game; }

  of(c, p, b, top = false){
    const L = b.level, N = top ? null : L + 1, logic = this.g.logic;
    const data = lv => logic.levelData(b.typeId, lv);
    if (!data(L)) return null;
    const at = f => ({ value: f(L), next: N != null && data(N) ? f(N) : null });
    const line = (name, f, unit) => ({ name, ...at(f), ...(unit ? { unit } : {}) });
    const R = this.g.rules;
    switch (b.typeId){
      case 1: return { effects: [line('Population cap', lv => data(lv).limit)] };
      case 2: {
        const per = Number(R.trainingSpeedPerBarracksLevel) || 0;
        return per > 0 ? { effects: [line('Training speed', lv => Math.round(per * Math.max(0, lv - 1) * 1000) / 10, '%')] } : null;
      }
      case 3: {
        // (the city's Warehouses together, with this one at its next level for the next)
        let s = 0; for (const x of Object.values(c.buildings)) if (x !== b && x.typeId === 3 && x.level > 0) s += logic.levelData(3, x.level).limit;
        const nx = N != null && data(N) ? logic.protectedFor(p, s + data(N).limit, c) : null;
        return { warehouseCapacity: logic.protectedFor(p, s + data(L).limit, c), ...(nx != null ? { nextWarehouseCapacity: nx } : {}) };
      }
      case 21: return { effects: [line('Heroes for hire', lv => lv), line('Highest hero level', lv => Math.max(1, lv * (R.innMaxLevelPerInnLevel ?? 8)))] };
      case 23: return { effects: [line('Trade orders at once', lv => lv * (R.market?.ordersPerLevel ?? 1))] };
      case 24: return { effects: [line('Speed of marches to your other cities', lv => this.g.armies.stationAt(lv), '×')] };
      case 25: return { effects: [line('Highest research level', lv => lv)] };
      case 27: { const t = R.feastingHallSeats; return { effects: [line('Heroes the city can keep', lv => Array.isArray(t) && t.length ? Number(t[Math.min(lv, t.length - 1)]) || 0 : lv)] }; }
      case 28: {
        const fx = [line('Allied armies it can host', lv => lv)];
        const A = R.alliances || {}, per = A.membersPerEmbassyLevel ?? 10, max = A.maxMembers ?? 100;
        if (!(Number(A.memberCap) > 0) && per) fx.push(line('Alliance size, if you lead one', lv => Math.min(max, Math.max(per, per * lv))));
        return { effects: fx };
      }
      case 29: {
        const now = this.g.now();
        return { effects: [line('Armies out at once', lv => lv * (R.rallyArmiesPerLevel ?? 1)), line('Troops per army', lv => this.g.armies.troopLimitAt(c, p, lv, false, now))] };
      }
      case 30: {
        const r = { ...BEACON_DEFAULTS, ...(R.beacon || {}) };
        const seen = lv => { const k = Object.keys(BEACON_WORDS).filter(x => lv >= r[x]); return k.includes('exact') ? k.filter(x => x !== 'rough') : k; };
        const value = seen(L), next = N != null && data(N) ? seen(N).filter(x => !value.includes(x)) : null;
        return { effects: [{ name: 'Incoming enemy marches show', value: value.length ? value.map(x => BEACON_WORDS[x]).join(', ') : 'a warning only',
          next: next == null ? null : next.length ? '+ ' + next.map(x => BEACON_WORDS[x]).join(', ') : 'no more' }] };
      }
      case 31: {
        const fx = [line('Plots outside the walls', lv => Math.min(41, R.outsideStart + R.outsideAdd * Math.max(0, lv - 1)))];
        const above = R.fieldsAboveTownHall;
        if (above != null){
          const cap = Math.min(logic.maxLevelOf(c, 7), this.g.data.buildings[7]?.levels.length || R.maxLevel);
          fx.push(line('Highest resource field level', lv => (lv >= R.maxLevel ? cap : Math.min(lv + above, cap))));
        }
        return { effects: fx };
      }
      case 32: return { effects: [line('Wall space', lv => data(lv).limit / 100), line("Defenders' range bonus", lv => this.g.combat.wallRange(lv), '%')] };
      default: return null;
    }
  }
}

module.exports = { BuildingStats };
