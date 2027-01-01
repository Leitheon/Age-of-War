'use strict';
// Game rules that are NOT in the client. The client asks the server for requirements, starting
// state and limits, so these are this server's choices. Override any value in data/rules.json
// (same shape); compare against the live game and correct what differs.
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  // A new lord's first city, as on the live game (Fox's screenshot of a brand-new account, Oct 2026): a level 1 Town
  // Hall and nothing else (the tutorial starts with "let's build a cottage"), 18,771 gold, 10% tax, an 80% production
  // rate, and 45 people (no Cottage: limit 50, x 90% at 10% tax). Food, lumber, stone and iron: 100,000 of each
  // (Fox, Nov 30 2026: "make new accounts and new cities start with 100k of each resource"; live 5,000).
  // A city founded with a city token starts the same way.
  start: {
    resources: { food: 100000, wood: 100000, stone: 100000, iron: 100000, gold: 18771 },
    population: 45,
    taxRate: 10,
    productionRate: 80,
    // positionId -> [typeId, level]. -1 = Town Hall, -2 = Walls, 0..31 inside, 1001.. outside.
    buildings: { '-1': [31, 1] },
  },
  // Every city has Walls of at least this level (0: as built). The web client draws no empty spot for the Walls, so
  // a city without them could never build them; cities made before this rule get them when the server starts.
  startWalls: 1,
  // Building requirements, from the Evony wiki's page for each building (Fox's saved copies, Oct 2026).
  // The pages list no general Town Hall cap; true here would keep every building at or below the Town Hall's level.
  capByTownHall: false,
  // Resource fields go at most this many levels above the Town Hall (Fox: live, Town Hall level + 1); up to 10, or a
  // Historic City's own cap once the Town Hall is at 10. null: no limit.
  fieldsAboveTownHall: 1,
  // typeId -> list of [requiredTypeId, requiredLevel] needed to build level 1.
  unlock: {
    2: [[29, 1]],          // Barracks: Rally Spot 1
    20: [[7, 5]],          // Stable: Farm 5
    21: [[1, 2]],          // Inn: Cottage 2
    22: [[6, 3]],          // Forge: Ironmine 3
    26: [[22, 2]],         // Workshop: Forge 2
    25: [[31, 2]],         // Academy: Town Hall 2
    27: [[21, 1]],         // Feasting Hall: Inn 1
    28: [[31, 2]],         // Embassy: Town Hall 2
    24: [[20, 1]],         // Relief Station: Stable 1 (and Horseback Riding, below)
    30: [[2, 1]],          // Beacon Tower: Barracks 1
    32: [[5, 2], [26, 1]], // Walls: Quarry 2, Workshop 1
  },
  // Requirements for every level from `from` on: [ 'b' building | 't' research, id, level offset, from ].
  // The needed level is the building's new level plus the offset.
  levelUnlock: {
    1: [['b', 31, -1, 3]],    // Cottage 3 needs Town Hall 2, ... Cottage 10 Town Hall 9
    31: [['b', 32, -2, 3]],   // Town Hall 3 needs Walls 1, ... Town Hall 10 Walls 8
    24: [['t', 13, 0, 1]],    // Relief Station level N needs Horseback Riding N
  },
  uniqueTypes: [20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
  // At most this many of a building type in one city (built, under way or queued). Cottages: 6, which keeps the
  // population, and so the tax gold, down (Age of War has no coins to buy gold with).
  typeLimits: { 1: 6 },
  insideTypes: [1, 2, 3, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
  outsideTypes: [4, 5, 6, 7],
  // Outside plots available = outsideStart + outsideAdd * (Town Hall level - 1). From BuildingConstants.
  outsideStart: 13,
  outsideAdd: 3,
  maxLevel: 10,
  // From BuildingConstants: demolishing takes 50% of the level's build time and returns 30% of its cost.
  destructTimeRate: 0.5,
  destructRefundRate: 0.3,
  cancelRefundRate: 1.0,
  // Building queues (buildQueue.js): each city queues up to max buildings behind the one being built (Fox, Dec 5 2026:
  // "players can always que up to 10 buildings at a time"; Dec 12 2026: "let's up the build que limit to 25").
  // perTitle: true limits it to 1 a title (a Civilian 1, a Baron 4), as live. hammer: true makes each queued building
  // use a Bernini's Hammer, as live (Fox, Dec 5 2026: "remove the Bernini's Hammer item"; it is in retiredItems).
  // enabled: false turns the client's queue buttons off.
  buildQueue: { enabled: true, max: 25, perTitle: false, hammer: false },
  // Items taken out of the game: none are given (chests, quests, the admin page), sold or kept (they're taken out of
  // the lords' items at start-up: game.migrate).
  retiredItems: ['player.queue.building'],   // Bernini's Hammer (building queues need none: buildQueue.hammer)
  // New lords build two buildings at once for their first 72 hours, as the client's notice and buff icon say (0: off).
  newPlayerDoubleBuildHours: 72,
  // The Coordinates List under the map ("Add to CL"): how many cities it holds (my estimate).
  coordinates: { max: 50 },
  // The most characters a lord's flag holds (city.modifyFlag; the web client's box takes 4).
  flagLength: 4,
  // Chat (chat.js): speakers false lets everyone talk in the World channel without Speakers; beginnersInWorld true
  // lets lords under beginner's protection talk there too. webFree: the web client's World chat needs no Speaker and
  // is open to beginners (it has no Beginners' channel to send in). historyHours: the World and Alliance lines
  // kept (in world.json, so through restarts) and shown to a lord signing in; historyMax: at most this many a channel.
  // whisperHours: a lord's whispers, sent and received, kept as long and shown to him signing in (1.40.2).
  chat: { speakers: true, beginnersInWorld: false, maxLength: 300, webFree: true, historyHours: 48, historyMax: 2000, whisperHours: 24 },
  // Achievements (effort.js): enabled false hides them and their bonuses.
  achievements: { enabled: true },
  // Stratagems (stratagems.js): the effects are the item texts; wageWarMinutes is how long after Wage War without
  // Declaration a declared war starts at once (Fox: 15), beautyTrapHours how long Beauty Trap weakens a hero (Fox: 8).
  stratagems: { enabled: true, wageWarMinutes: 15, beautyTrapHours: 8, cicadaSpeed: 0.3, rumors: 15, disguiseHours: 24 },
  // Economy
  baseProduction: 100,          // per resource per hour, before fields
  baseStorage: 10000,           // per resource, before fields add their "limit"
  // What raises a city's storage of a resource beyond its fields' limits, in % of them, added to Stockpile's 10% a
  // level (1.36.0, Fox, Dec 29 2026, "i like that, implement it"): the resource's own research (Agriculture, Lumbering,
  // Masonry, Mining) researchPerLevel % a level, the capital's Mayor 1% for every whole mayorPolitics points of
  // politics, and every valley the lord holds valleys.storage % a level. Added together, as production's bonuses are;
  // the base above isn't raised. 0 turns one off.
  storageBonus: { researchPerLevel: 10, mayorPolitics: 5 },
  // The population grows toward where the tax rate lets it settle by the limit (the Cottages) over
  // populationGrowthHours an hour (Fox, Dec 1 2026: "let's make population growth = max population/5 hours. So from 0
  // population it would only take 5 hours to restore max population"; then "have max population regrow over 2 hours
  // instead of 5. Keeping the same mayor bonus"), and falls toward it by the limit over populationFallHours (5, as it
  // was; none: as it grows). populationGrowthHours 0 or null: the old way, populationGrowthPerHour of the gap closed
  // an hour (it slowed as it neared the level).
  populationGrowthHours: 2,
  populationFallHours: 5,
  // The mayor's politics raises the population limit too, populationLimitMayor % for every whole
  // populationGrowthMayorStep points (Fox, Dec 1 2026: "apply the mayor bonus to population max and growth"): a 1,200
  // politics mayor, +120%. 0: none (castle.popMax).
  populationLimitMayor: 1,
  // Workers a resource field needs: this many a level, every kind alike, at most the kinds' average at that level
  // (Fox, Dec 1 2026: "Make each field need 50 workers per level": a level 18 field 900; castle.workersOf). 0: the
  // client's numbers, by kind.
  fieldWorkersPerLevel: 50,
  populationGrowthPerHour: 0.5,
  // The mayor's politics speeds the growth (not a fall): populationGrowthMayor % for every whole populationGrowthMayorStep
  // points (Fox, Dec 1 2026: "The mayor bonus can go in increments of 10, with each 10 politics giving 1% population
  // growth bonus").
  populationGrowthMayor: 1,
  populationGrowthMayorStep: 10,
  // The population settles at the population limit times (100 - tax rate)%, as on the live game (Fox, Oct 2026: no
  // Cottage gives a limit of 50, and at 10% tax a city holds 45). false lets it grow to the full limit.
  populationCapByTax: true,
  // A city's loyalty settles at 100 minus the tax rate and its grievance (Fox's CC2 reports, Nov 23 2026: a lord's
  // Historic City under attack kept losing 10 loyalty an hour; castle.settle). false: 100 minus the tax rate.
  loyaltyLessGrievance: true,
  goldPerPopulationAtFullTax: 1,// gold/hour = population * taxRate/100 * this
  coinsPerMinuteOfSpeedup: 0,   // 0: Instant Finish costs what the Guidelines would (items.coinsFor; live); a number: coins a minute
  freeSpeedupSeconds: 300,      // the client offers a free finish under 5 minutes (CommonConstants.FREE_SPEED_TIME_LIMIT)
  // Links after the Discord invite in the line scrolling across the top of the game (Fox, Dec 3 2026: "a hyperlink to
  // the heroes webpage, the droptable webpage, and the calculator webpage"; welcome.js, the web client's banner), and
  // the Gear page (1.11.6).
  bannerLinks: [{ label: 'Heroes', href: '/heroes' }, { label: 'Drop Table', href: '/droptable' }, { label: 'Gear', href: '/gear' }, { label: 'Battle Calculator', href: '/calculator' }],
  // Work the free finish under 5 minutes isn't for (build, queue, tech, troop, fort; handlers/webspeed.js): wall
  // defenses (Fox, Dec 3 2026: "players should not be able to speed up wall defences under 5 minutes for free") and
  // troops in training. Their Pay with Gold, where it is on, prices the whole time left. (Troops and wall defenses
  // take only Napoleon's Diary and Archimedes' Note anyway, once a batch: items.troopSpeedup, fortSpeedup. These
  // two lists also keep the web client's speed-up window from offering Free or Pay with Gold for them.)
  freeSpeedupOff: ['troop', 'fort'],

  // Coins (shown in the client as your coin wallet). The local "Get More Coins" page can add more.
  startCoins: 1000,
  coinsPage: true,
  debugCoins: false,            // the debug menu's Coins section (Fox, Nov 24 2026: hidden for this version)

  // Troops eat this share of the live game's upkeep, at home, on the march and in camp (Fox, Nov 24 2026: "cut troop
  // upkeep to 1/10 of what retail is").
  troopUpkeep: 0.1,

  // Troops. typeId -> [[ 'b', buildingTypeId, level ] | [ 't', techId, level ], ...]
  // UNVERIFIED: best guesses; compare with the live game's barracks requirements.
  troopUnlock: {
    2: [['b', 2, 1]],                                   // Worker: Barracks 1
    3: [['b', 2, 1]],                                   // Warrior: Barracks 1
    4: [['b', 2, 2], ['t', 7, 1]],                      // Scout: Barracks 2, Informatics 1
    5: [['b', 2, 2], ['t', 9, 1]],                      // Pikeman: Barracks 2, Military Tradition 1
    6: [['b', 2, 3], ['t', 10, 1]],                     // Swordsman: Barracks 3, Iron Working 1
    7: [['b', 2, 4], ['t', 14, 1]],                     // Archer: Barracks 4, Archery 1
    8: [['b', 2, 6], ['t', 11, 1]],                     // Transporter: Barracks 6 (the wiki's Barracks page), Logistics 1
    9: [['b', 2, 5], ['t', 13, 1]],                     // Cavalry: Barracks 5, Horseback Riding 1
    10: [['b', 2, 7], ['t', 13, 5]],                    // Cataphract: Barracks 7, Horseback Riding 5
    // The siege engines need Metal Casting, as live (Fox, Nov 30 2026: "ballista say lvl 5 machinery instead of metal
    // casting"); Machinery is fortification repair (armies.js), not siege engines.
    11: [['b', 2, 9], ['t', 5, 5], ['t', 14, 6]],       // Ballista: Barracks 9, Metal Casting 5, Archery 6
    12: [['b', 2, 9], ['t', 5, 7]],                     // Battering Ram: Barracks 9, Metal Casting 7
    13: [['b', 2, 10], ['t', 5, 10], ['t', 14, 10]],    // Catapult: Barracks 10, Metal Casting 10, Archery 10
  },
  // Military Science (tech 8) speeds training by its effect %. This adds a bonus per barracks level above 1.
  trainingSpeedPerBarracksLevel: 0,
  troopCancelRefundRate: 1.0,
  // Trained troops arrive one at a time over a batch's training time (Fox, m3.103). false: all at the end, as live.
  troopsOneByOne: true,

  // Research requirements, from the Evony wiki's page for each topic (Fox's saved copies, Oct 2026).
  // Every tech level needs an Academy of at least that level, and each topic first opens at this Academy
  // level (the same as the client's Academy descriptions):
  //   1 Agriculture, Lumbering, Military Science · 2 Masonry, Mining, Military Tradition ·
  //   3 Metal Casting, Informatics, Iron Working · 4 Logistics, Compass, Archery ·
  //   5 Horseback Riding, Construction · 6 Stockpile, Medicine · 8 Engineering · 9 Machinery · 10 Privateering
  // A research counts in a city up to its Academy's level, and not at all below the Academy level its first level
  // needs (techAcademy) (Fox, Dec 9 2026: "The academy should be required for every city. The player shouldn't get
  // academy bonuses in the city unless they have an academy of the appropriate level for that bonus"; castle.techLevel).
  // false: what a lord has researched counts in every city, as before 1.12.0.
  academyPerCity: true,
  techAcademy: { 1: 1, 2: 1, 8: 1, 3: 2, 4: 2, 9: 2, 5: 3, 7: 3, 10: 3, 11: 4, 12: 4, 14: 4, 13: 5, 17: 5, 15: 6, 16: 6, 18: 8, 19: 9, 20: 10 },
  // Research needed before a topic's first level: techId -> [[ 'b' | 't', id, level ], ...]. Masonry's
  // Lumbering 1 and Iron Working's Military Science 2 are only on the wiki's Routine Quest page.
  techUnlock: {
    3: [['t', 2, 1]],                    // Masonry: Lumbering 1
    4: [['t', 3, 1]],                    // Mining: Masonry 1
    5: [['t', 4, 2]],                    // Metal Casting: Mining 2
    9: [['t', 8, 1]],                    // Military Tradition: Military Science 1
    10: [['t', 8, 2]],                   // Iron Working: Military Science 2
    11: [['t', 8, 2]],                   // Logistics: Military Science 2
    12: [['t', 8, 3]],                   // Compass: Military Science 3
    13: [['t', 8, 5]],                   // Horseback Riding: Military Science 5
    14: [['t', 8, 4]],                   // Archery: Military Science 4
    15: [['t', 2, 3]],                   // Stockpile: Lumbering 3
    16: [['t', 11, 3]],                  // Medicine: Logistics 3
    17: [['t', 2, 5], ['t', 5, 2]],      // Construction: Lumbering 5, Metal Casting 2
    18: [['t', 17, 3]],                  // Engineering: Construction 3
    19: [['t', 5, 4]],                   // Machinery: Metal Casting 4
    20: [['t', 7, 5], ['t', 8, 8]],      // Privateering: Informatics 5, Military Science 8
  },
  // Topics whose every level needs a building of the same level: Agriculture a Farm, Lumbering a Sawmill,
  // Masonry a Quarry, Mining an Ironmine, Metal Casting a Workshop, Military Science a Forge, Horseback
  // Riding a Stable, Stockpile a Warehouse (Agriculture 5 needs a level 5 Farm).
  techBuildingPerLevel: { 1: 7, 2: 4, 3: 5, 4: 6, 5: 26, 8: 22, 13: 20, 15: 3 },
  // Military Science takes this share off the remaining training time per level (the wiki: level 1 is 90%
  // of the base time, level 2 81%, level 10 35%). null: divide by (1 + the client's 10%-a-level effect).
  militaryScienceStep: 0.9,
  // Metal Casting does the same for Transporters and the siege engines, in Military Science's place (live).
  metalCastingStep: 0.9,
  // The mayor's attack speeds training (the client's tutorial: with a mayor "troop training will be faster"): see
  // mayorStepPerPoint (0.9986 a point; Evony Advanced Guide's troop pages: 13% per 100).
  // The wiki's Warehouse page: Stockpile multiplies what the Warehouse protects by 1.1 per level (x2.59 at 10) and an
  // attacker's Privateering by 0.97 per level (-26% at 10). null: the client's straight 10% / 3% a level.
  stockpileStep: 1.1,
  privateeringStep: 0.97,
  researchCancelRefundRate: 1.0,

  // ---------- Heroes ----------
  // Historic heroes (see historicHeroes.js). Costs are the client's own texts; the loyalty numbers are UNVERIFIED.
  historicHeroes: {
    npcLevels: [4, 5, 6, 7, 8, 9, 10],            // NPC city levels a historic hero can wait in (Fox, Dec 2 2026: "able to
                                                  // occupy as low as a level 4 barbarian NPC"; 7 to 10 in 1.2.1 to 1.3.1, 1
                                                  // to 10 before). A free hero in a city no longer on the list moves to one
                                                  // that is when the server starts.
    moveDaily: true,                              // each wild hero moves to another NPC city at the daily reset
                                                  // (Fox, Dec 2 2026: "Wild Historic Heroes should change their location
                                                  // every day at reset"; historicHeroes.dailyMove)
    hearsayCount: 10, hearsayRefreshMinutes: 60,  // rumours the Inn shows, and how often they change on their own
    moreHearsayGold: 100, searchGold: 1000, detailsCents: 10,
    maxQuests: 10,                                // historic hero quests a lord can hold at once
    questFree: true,                              // no quest: the portrait (Enquire Details) alone captures the hero, and
                                                  // is used up then (false: accept the quest too, persuading takes it)
    level: 150,                                   // a Historic City's ruler defends it at level 150 (Fox, Nov 25 2026)
    wildLevel: 30,                                // ...but a wild one in a barbarian city is level 30, his sheet's stats
                                                  // plus 29 points spread at random (Fox, Dec 5 2026: "Wild Historic
                                                  // heroes that are not the leaders of capital cities should always be
                                                  // level 30. Then when captured will be level 1"; 150 from Nov 25)
    defenderLeadership: null,                     // a wild one's leadership defending his barbarian city: null, his own
                                                  // (his sheet's, plus 1 a level after the first: 29 more at 30; Fox,
                                                  // Dec 5 2026: "they should also have their normal stats, not max");
                                                  // a number sets it for all (9999 from Nov 25 2026)
    itemLevel: 30,                                // the hero a Historic Hero item (player.box.hero.npc) gives: level 30,
                                                  // with his waiting points (cut to 29 in proportion, if he had more)
    capturedLevel: 1,                             // ...but one taken from an NPC city is level 1, no points, and
                                                  // must be levelled up (Fox, Nov 24 2026; hh.captive)
    maxLevel: 150, pointsPerLevel: 1,             // live: Gao Guiying at 150 has her sheet + her points + her gear
                                                  // (Fox, Nov 24 2026; historicHeroes.pointsAt): 1 a level after the first
    hiredLoyalty: 70,                             // UNVERIFIED: loyalty right after hiring
    sheet: 'historic-heroes.csv',                 // the sheet (src/data/, or the data folder's copy first)
    sheetDefines: false,                          // true: only the sheet's heroes, under its names (the mod)
    sheetNames: true,                             // the sheet's names for the client's heroes too, and for those lords
                                                  // have hired (Fox, Dec 2 2026: the hero roster overhaul, names by
                                                  // official title or famous nickname); false: the client's own names
    // Heroes left out by ID, the client's as well as the sheet's (a client hero taken off the sheet would stay, with
    // estimated stats): Fox, Dec 2 2026: "Remove 306 Ibn Khaldun and 403 Meister Eckhart", the client's second copies of
    // heroes 15 and 24, which stay; and in the roster overhaul "If there is a duplicate, remove the lesser duplicate"
    // (the copy that had the lower stats before; on a tie the higher ID), and 232, Frederick the Great, who rules Berlin;
    // and Don Quixote, 186, a character from a novel (Fox, Dec 2 2026: "Don Quixote can be removed").
    leaveOut: [306, 403, 7, 18, 19, 31, 32, 35, 38, 45, 50, 51, 52, 58, 60, 64, 80, 176, 229, 232, 378, 388, 398, 409, 424,
      483, 495, 535, 546, 547, 662, 186],
    // A left-out copy a lord already has follows the copy that stays (its name, biography and stats; his portrait
    // stays his): left-out ID -> kept ID.
    sameAs: { 7: 451, 18: 330, 19: 332, 31: 648, 32: 482, 35: 562, 38: 545, 45: 172, 50: 361, 51: 44, 52: 431, 58: 453,
      60: 434, 64: 501, 80: 2, 176: 170, 229: 228, 378: 377, 388: 143, 398: 684, 409: 25, 424: 26, 483: 482, 495: 496,
      535: 653, 546: 545, 547: 548, 662: 215, 306: 15, 403: 24 },
  },
  heroFemaleChance: 0.25,          // UNVERIFIED: share of Inn heroes who are women (the client has 25 male and 9 female portraits)
  // gold an hour per hero level: the Flash client's HeroConstants.SALARY_PRE_LEVEL is 20; Age of War's is 90% less
  // (Fox, Nov 29 2026: "reduce hero upkeep by 90%"), what the web client's Inn and hero window show (level x 2)
  heroSalaryPerLevel: 2,
  heroHireCostPerLevel: 1000,      // gold, as the Inn window shows
  persuadeGoldPerLevel: 1000,      // gold to persuade a captured hero, a level (the client's confirm text)
  innRefreshMinutes: 60,           // the Inn offers new heroes on its own this often (game time)
  innRefreshGold: 1000,            // gold to refresh the Inn without a Hero Hunting (Fox, Nov 28 2026); 0: the Hero Hunting's shop price
  innMaxLevelPerInnLevel: 8,       // UNVERIFIED: an Inn of level L offers heroes up to level 8 x L
  innHeroBase: { min: 20, max: 75 },   // each level-1 (base) stat of an Inn hero, rolled evenly (Fox, Nov 29 2026)
  heroStartLoyalty: 70,            // UNVERIFIED
  heroPointsPerLevel: 1,
  // A hero levels up by himself once he has the experience (heroes.js autoLevel); the Flash client has a Level Up
  // button for it, the web client doesn't. false waits for hero.levelUp.
  heroAutoLevel: true,
  // A hero hired from the Inn is replaced by a new one at once; false leaves the slot empty until the Inn refreshes.
  innRestock: true,
  // Reports (Fox, Nov 2026): Age of War sends none for a hero captured (or getting away), for what an opened item
  // gave, or for reinforcements reaching a city; and a battle report's subject starts with Victory or Defeat.
  reports: { heroCapture: false, itemOpened: false, reinforcements: false, outcomeInTitle: true },
  // Holiday items whose descriptions say what they do but not by how much (Fox, Nov 2026: items should do what their
  // descriptions say): { itemId: [[buff, hours], ...] }. Food for the troops halves their upkeep for a day; the two
  // that bring more troops home from battle work as Penicillin does; Memory of the Sun is a day of Plowshares.
  eventItemBuffs: Object.fromEntries([
    ...['player.item.afeastforthepeople', 'player.item.feastforthepeople.2015', 'player.item.afeastforthepeople2016', 'player.item.afeastforthepeople2017',
      'player.anniversary.cake', 'player.item.birthdaycake', 'player.item.birthdaycake.2015', 'player.item.birthdaycake.2016', 'player.item.birthdaycake2017',
      'player.itish.stew', 'player.item.sweatofthesun'].map(id => [id, [['ReduceTroopsUpkeepBuff', 24]]]),
    ...['player.chocolate.bunny', 'player.leafofthetree'].map(id => [id, [['TroopReliveBuff', 24]]]),
    ...['player.item.memoryofthesun', 'player.item.memoryofthesun.2017'].map(id => [id, [['IncFoodProduceBuff', 24]]]),
  ]),
  // A Feasting Hall's seats for heroes, by its level (Fox, Dec 4 2026: "What if Feasting hall started with 3 slots and
  // gave 1 per level up to level 8, then level 9 and 10 gave 2 slots. So that at level 10 you have 15 total"; the Rally
  // Spot still sends at most 10 waves): 3 + its level up to 8, then 13 and 15; no Feasting Hall, no seats. Was one a
  // level (Evony's).
  feastingHallSeats: [0, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15],
  // A Feasting Hall holds any number of prisoners (Fox, Nov 2026): with every seat taken a city can still capture a
  // hero, and persuading one needs a free seat. false: a prisoner takes a seat, and with none free the hero gets away.
  prisonersNeedNoSeat: true,
  // Dynamite on a demolition takes the whole building down at once (the web client's Full Demolish); false: one level.
  dynamiteFullDemolish: true,
  // Mayor XP (DoA): a city's mayor gains this x (food + wood + stone + iron + build seconds) for every building level,
  // troop and wall defence the city finishes; 0 gives none (the live game's mayors gain nothing from them).
  mayorExp: 0.1622,
  heroExpBase: 150,                // experience to reach the next level = heroExpBase x level^2 (live: all 137 heroes in Fox's captures, 150 at 1 to 2,160,000 at 120)
  // A King or Queen (the royal helms): 101 in each base stat and a leadership of 26 that grows 1 a level, as a historic
  // hero's does (Fox, Nov 25 2026, for Age of War: "the King/Queen should have base stats of 101 and leadership of
  // 26"; was 85 each, and leadership his level as any hero's; Dec 27 2026, at level 100: "King = 200 max base stat and
  // 150 leadership": 101 + 99 points, and 51 + 99, from 26). Royal heroes already hired are brought to it.
  royalHero: { base: 101, leadership: 51 },
  heroMaxLevel: 100,               // the highest level a hero reaches (Fox; a Legendary Ring's hero: ringHero.maxLevel)
  heroAwardGoldPerLevel: 100,      // UNVERIFIED: gold for "Reward" = this x hero level, +heroAwardLoyalty
  heroAwardLoyalty: 5,
  // What attributes do, in % per point. UNVERIFIED but in line with how Evony described them.
  mayorProductionPerPolitics: 1,   // the capital's Mayor raises resource production in every city
  // 1.19.0 (Fox, Dec 19 2026: "Let's have the other cities use the old mayor slot as the defender slot. So players will
  // have to select a defender for each city"): a city other than the capital is defended under the hero its lord made
  // its Defender (its Feasting Hall), or under none. The capital's defence stays with its strongest hero at home (allied
  // heroes stationed there included). false: every city as the capital (armies.defender).
  cityDefenders: true,
  // Building, research and training speed: each whole point of the mayor's politics, intelligence or attack takes
  // this share off what is left (live for building: Fox's captures; training: the guide's 0.87 a hundred points).
  mayorStepPerPoint: 0.9986,
  // Each Construction level takes 10% off a building's (or wall defense's) time, compounding (live: 0.9^10).
  constructionStep: 0.9,
  // A hero leading an army raises its attack by this % per point of his attack (his power with its +25% buffs, and his
  // gear's attack). Fox's live CC2 tests (Nov 26 2026): the same 10,000 archers under Leonard (229 attack), Walter
  // Raleigh (832) and AYOMIM (1,015) killed 1,687, 3,616 and 4,197 of a city's cavalry; with research's 50% that is
  // 0.50% a point for all three (1% gave Walter and AYOMIM 6-7 times live's kills; Nov 28 2026 refit).
  heroAttackPerPoint: 0.5,
  heroDefencePerIntelligence: 1.21, // ...and its defence (fitted to dxcalc, Oct 30 2026; m3.101: 1.01)
  // How many troops a hero leads (Evony Advanced Guide, "Hero Leadership"): (leadership x perPoint + level) x leadership,
  // 110,000 for a level 100 hero with leadership 100. An ordinary hero's leadership is his level. Troops beyond
  // that get attackShare of his bonus when attacking (none: "never send more than your hero can lead") and
  // defenceShare when defending ("fight at 25% of your hero's bonus"). NPC cities' and Historic Cities' heroes
  // lead everything (dxcalc gives them leadership 9999). enabled: false gives every troop the full bonus.
  // attackShare: Fox's CC2 tests (Nov 26 2026): 100,000 archers or catapults under Leonard (level 45, leads 22,275)
  // killed 6.95 times what 10,000 did, not 10: the troops beyond his leadership get about a fifth of his bonus (0.2;
  // Nov 28 2026 refit). (Before, with 1% a point of hero attack: 1, from 855 valley battles under heroes of levels
  // 1-4, whose bonus is small either way.)
  leadership: { enabled: true, perPoint: 10, attackShare: 0.2, defenceShare: 0.25 },
  // The star set life bonus (Evony Advanced Guide, "Star Set Life Bonus" and "Attacking NPC's"): when every one of
  // the lord's 14 gear technologies has at least this many stars, his troops get this much extra life (%, added to
  // Medicine's) when attacking an NPC city or a Historic City, whatever the leading hero wears (Fox's live
  // battles, Oct 2026). 5, 9 and 12 stars are the guide's confirmed 150%, 200% and 250% life; 14 and 15 are its
  // guesses (300% and 350%), and the battle fit puts dxcalc's 15-star value at +220% to +250%. valleys: true
  // also counts valley attacks; perHero: true counts only the pieces the leading hero wears.
  // defence: the city's lord's star set counts for its defenders too (Nov 28 2026 refit: Fox's CC2 tests on a city
  // whose lord has a 15-star set kill what our battles give with +250% life on its troops).
  starSetLife: { tiers: [[5, 50], [9, 100], [12, 150], [14, 200], [15, 250]], valleys: false, perHero: false, defence: true },
  // The server's experience value of one troop, by type: RoboEvony's TROOP_EXP_VALUES. It is what each troop is
  // worth to Draft and Disarmament (policies.taken; the Evony Advanced Guide's undraftable numbers are 2^31 / these),
  // and, divided by 50 like a fort's exp in the client's table, to hero experience and honor (Fox's live reports:
  // 18 a Pikeman, 27 an Archer, 57 a Cavalry, 59.5 a Transporter, 175 a Cataphract, 200 a Ballista, 275 a Ram; the
  // Swordsman's 27 makes the honor report with 369 Swordsmen in it exact, where the 26.3 fitted before was 32 off).
  troopExp: { 2: 225, 3: 305, 4: 695, 5: 900, 6: 1350, 7: 1350, 8: 2975, 9: 2850, 10: 8750, 11: 10000, 12: 13750, 13: 29000 },
  // Battle experience: each enemy killed is worth its experience value (troops: troopExp above; forts: the client's
  // own exp value) / expDivisor, times winFactor for the winning side or loseFactor for the loser. A type with no
  // experience value is worth troopExpPerResource x its training cost. (heroExp.troopExp, if set, overrides
  // troopExp / expDivisor with what one kill is worth.)
  heroExp: { winFactor: 0.5, loseFactor: 0.25, expDivisor: 50, troopExpPerResource: 0.027 },
  // Honor, from battles between lords (combat.honor): (worth of what you killed - worth of what you lost) / 8 for
  // the winner, / 2 for the loser. Fits all twelve of Fox's live reports to within a point.
  // loserGains false (live, Fox's CC2 reports of Nov 25 2026, all lost attacks: 160,000 Pikemen lost for 74,699 Cavalry
  // killed is "Honor: 0", not +688,921): a battle never raises the loser's honor (Nap had 8 billion from attacks he
  // lost). And the report shows what the battle took, honor stopping at 0 (a lost attack worth -26,347,080 on a lord
  // with none left: "Honor: 0").
  honor: { enabled: true, winDivisor: 8, loseDivisor: 2, loserGains: false },

  // ---------- Marches and battle ----------
  rallyArmiesPerLevel: 1,          // Rally Spot description: level N sends N armies of up to N x 10,000 troops
  rallyTroopsPerLevel: 10000,
  rallyTroopsPerLevelAbove10: 15000,  // NewArmyWin: levels 11+ add 15,000 each
  // Battle (see combat.js). Rules from players' guides and dxcalc. The numbers marked "fitted" were tuned (m3.102,
  // Oct 30 2026) on Fox's nine dxcalc battles (five with 15-star sets, two with none, a level 12 Historic City's
  // remnants, and 156,000 pikemen against a level 18 Historic City, run with two archer counts), the Evony
  // Advanced Guide's live table of NPC 6-9 losses by star level and its 0-loss ballista farming of NPC 1-5.
  // The pikemen battle fixed the round: everyone moves, then everyone in range strikes at once (dxcalc: 3
  // rounds, the pikemen kill 12,779 cataphracts as they die; we get 12,958), and the walls fire a share of
  // themselves each round (traps 1,568, logs 6, trebuchets 6 there, exactly as dxcalc). Most other runs land
  // within 10% and 2 rounds; dxcalc's 20,000 cavalry against NPC 5 take 10 rounds there, 8 here. (m3.101's
  // fit, one stack acting at a time: damageScale 0.89, towerScale 0.2, minDefenceFactor 0.1, trapKill
  // 0.51/0.28, abatisKill 1.27, logPower 0.72, trebuchetPower 0.47, intelligence 1.01, the logs, abatis and
  // trebuchets all at once.)
  battle: {
    fieldPad: 200, maxRounds: 100,
    turn: 'phases',                 // everyone moves, then everyone in range strikes ('moveOrAttack': m3.101)
    simultaneous: true,             // ...from the numbers at the start of the strikes
    // A stack strikes what it counters first (rules.counters: pikemen at horsemen...); Fox, from the live game.
    counterFirst: 'all',
    // ...otherwise a melee stack hits the closest enemy in range and, of those as close, the one with the most
    // combined attack (count x attack), not the fastest (the Age II battle guide; Fox's 10 battles on a level 14
    // Historic City, CC2, Dec 16 2026: melee waves killed the city's warriors as well as its swordsmen, where
    // 'fastest' killed only swordsmen). His CC2 tests and the valley battles come out as before.
    meleeTarget: 'closest',
    // Refit Nov 28 2026 (Fox: "Our battles are killing way too many troops compared to retail") to his 24 CC2 tests
    // and Report A, a city of 2.1 billion of every troop, and to the live valley battles in test/ at the same time.
    // With the heroes' attack as the recording has it (gear included), 0.5% a point of it (heroAttackPerPoint), the
    // city lord's 15-star set on its defenders (starSetLife.defence), ranged troops' bonus against cavalry cut to
    // x1.3 (counters) and the defenders' carried-over damage (overflow): the 22 tests of one troop type come out at
    // 0.87-1.25 times live's kills, the two mixed armies end in live's 6 rounds, and the valley battles in the live
    // number of rounds as often as before (78 of the 101, 84% of the 400). The old fit (0.554, rangedScale 0.70, 1%
    // a point, from dxcalc and the valleys alone) killed 2 to 7 times live's numbers in a lord's city.
    damageScale: 0.89,
    // overflow: what a defending stack's strike has left after wiping out its target goes on to the next attacker in
    // its range. Report A's 2 million catapults and test G3's 12 kinds of 8,000 last 6 rounds, as live; without it
    // 9 and 12 (a city's billions killing one small stack a round while the attackers' ranged troops kept firing).
    // The attackers' don't carry over: with it the valley battles ended early (64% in live's rounds). true: both sides.
    overflow: 'D',
    // Archers, ballistae and catapults: Age I's half damage (0.5) was ~25% short in the live game. Fox's 101 live
    // valley battles of 200 archers (heroes of known attack, Military Tradition 5, Archery 6; Nov 2026) come out
    // in the live number of rounds in 78 of them at 0.63 (59 at 0.5), every one within a round, the misses split
    // both ways (the live battles look slightly random: two heroes of 91 and 92 attack need different rounds on
    // the same militia). Hero attack counts +1% a point (heroAttackPerPoint); the live data fixes only the product.
    // Fox's recordings (Nov 2026): 5,442 valley battles of archers with each hero's attack and each lord's research
    // known come out in the live number of rounds in 82.4% at 0.70 (72% at 0.63), the 101 above in 79; 99.7% of
    // all within a round. (Hero attack 0.9 a point with 0.72 does no better: +1% a point stays.)
    // Nov 28 2026 refit (see damageScale): 0.562, so ranged troops do 0.5 of their attack (damageScale x this) with
    // 0.5% a point of hero attack, the same 78 / 84% of the valley battles in live's rounds.
    rangedScale: 0.562,
    // Archer's towers. Fitted (Dec 17 2026) to a player's 120,000 ballistae (research 10, 15 stars) on a level 12
    // Historic City: a retail report from 2012 lost 12,798; dxcalc 10,040, of which, taking each out in turn, its
    // trebuchets killed 2,260, its towers 2,349 and its archers 5,431 (22% under retail all through). At 0.373 our
    // towers killed 5,528 as the ballistae walked up to the walls, about twice the retail-sized 2,990; 0.2 gives
    // 2,967 (m3.101's fit had 0.2 too), and the archers' 7,132 were already near retail's 6,920.
    towerScale: 0.2,
    towerLifeFromEngineering: true, // Engineering adds its fortification life to archer's towers (fits better)
    // Archers, ballistae, catapults and archer's towers shoot enemy archers, ballistae, catapults and towers in
    // their range before anything else they don't counter (the Age I combat guide: "they will always attack
    // enemy ranged units first"). With it the guide's lossless ballista farming of NPC 1-5 comes out lossless.
    rangedFirst: true,
    // ...and before what they counter (archers at enemy archers before cavalry). Fox, Nov 27 2026, the valley guide:
    // 50 / 100 / 200 archers take valleys 1-3, and 400 / 800 / 1,600 / 3,200 / 10,000 / 20,000 / 20,000 archers with
    // 1 Cavalry valleys 4-10, without losing archers. With archers shooting the valley's cavalry first, its archers
    // closed in and fired a volley (up to 4% of the archers lost at level 10); shooting its archers first, the one
    // Cavalry holds the valley's troops where they stand and the archers lose nothing, every level, every mix of
    // troops (Archery 5 or more; at Archery 4 or less the archers can't reach across the field at the start). Fox's
    // live CC2 test G3 agrees: its archers, ballistae and catapults killed the city's archers (none before).
    rangedOverCounter: true,
    // Ballistae and catapults that enemy archers (or ballistae, catapults) can shoot but can't reach step toward them,
    // even with other enemies in their own range, rather than standing out of reach taking their volleys (combat.js).
    // 'siege': not archers, which live stay put (Fox's CC2 level 14 Historic City battles, Dec 16 2026: archers never
    // went for the city's archers, and report 15 takes live's 7 rounds only so; with true, 6). true: all ranged.
    rangedCloseIn: 'siege',
    // Transporters stay back while anything else of their side still fights, so ballistae and transporters farm
    // NPC 1-5 without losses, as on live (Fox, Nov 2026: they walked up to the walls, and the towers killed them
    // while the ballistae lost nothing). With nothing else of their side left they move up like the rest.
    transportersHoldBack: true,
    // ...and nothing aims at them while any other troop of their side is left: troops, archer's towers and the walls'
    // trebuchets (which go for siege engines first) pass them by (Fox, Dec 25 2026: "Transporters should only ever
    // die if all other troops have died, they don't really engage in combat with normal troops"; his NPC 10 food
    // farming wave lost 169 of its 2,000 to the trebuchets, dxcalc none).
    transportersShielded: true,
    // scoutsStay 'D': a defending city's scouts don't march out to meet the attackers (Fox's dxcalc case, Nov 26 2026:
    // 160,000 cataphracts on a city with 2,145,000,000 of every troop meet its cavalry in round 2 and kill 86,197; the
    // city's 1.9 billion scouts, out first at their 3,000 speed, had taken the blow and ended it in one round). Live
    // (Fox's 24 CC2 tests, Nov 26 2026, one army of each kind on a city with 2.145 billion of every troop): the
    // attackers kill the city's Cavalry, never its Scouts, and the live number of rounds comes out in 23 of the 24
    // (with the scouts marching, every one ended in round 1). 'all': nobody's scouts move; null: they march as the
    // rest (they still move last).
    scoutsStay: 'D',
    // Experiments, off: distMod (ranged units do 50% beyond half their range, 100% within it, 25% point-blank,
    // the guide's table, instead of rangedScale's flat half), ballistaCreep ('A' or 'both': ballistae keep
    // moving while they shoot), defendersStay ('ranged' or 'all' hold the wall), wallRangeTowersOnly,
    // stopAtRange (a stack stops at the edge of its range). None fitted Fox's dxcalc runs better.
    defenceFloor: 50,               // Age I: workers and scouts take damage as if their defence were 50
    minDefenceFactor: 0.538,        // fitted: however high the defence, this share of the damage gets through
    trapRatePercent: 8, trapCeil: true,  // dxcalc: 8% of the traps a round, rounded up (9,793 traps: 784 a round)
    fortRatePercent: 10,            // abatis, rolling logs and trebuchets: 10% a round, rounded up (dxcalc)
    trapPower: 1.25,
    trapKill: { foot: 0.496, mounted: 0.45 },  // fitted: units killed per trap that fires, before trapPower
    abatisKill: 1.57,               // fitted: mounted units killed per abatis
    logPower: 1.18, trebuchetPower: 0.31,  // fitted
    // Extra damage defensive trebuchets do to siege engines (they still aim at them first). None: dxcalc's 5,000
    // trebuchets kill 2,260 of the 120,000 ballistae above (retail-sized 2,880), our plain formula 3,070; the x3
    // kept until 1.18.3 (unverified, from "excellent at destroying enemy siege weapons") killed 9,200.
    trebuchetSiegeBonus: 1,
    towerRangePad: 0,               // archer's towers reach (1300 + this) x (1 + Archery + Walls)
    // A city's Walls give its defending archers, ballistae, catapults and archer's towers 4.5% more range per
    // level, added to Archery's (Fox, from the live game: archers 2,340 and towers 2,535 behind level 10 Walls
    // with Archery 10). NPC cities have Walls of their own level, Historic Cities level 10.
    wallRangePerLevel: 4.5,
  },
  // Attack bonuses, attacker typeId -> defender typeId (players' Age I table): swordsmen vs pikemen, cavalry
  // and cataphracts vs archers, pikemen vs horsemen, archers, ballistae and catapults vs cavalry. The last three
  // were x2 until Nov 28 2026: in Fox's CC2 tests they killed a city's cavalry at about the rate their attack gives
  // (x2: twice live's numbers; x1: 0.96 of them), while the pikemen's 1.8 shows. x1.3 is as little as keeps the
  // farming guide's 250 ballistae at an NPC 4 lossless (its 150 cavalry reached them below x1.25).
  counters: { 6: { 5: 1.1 }, 9: { 7: 1.2 }, 10: { 7: 1.2 }, 5: { 9: 1.8, 10: 1.8 }, 7: { 9: 1.3 }, 11: { 9: 1.3 }, 13: { 9: 1.3 } },
  // The gold an NPC city holds, by level, in place of npcLevels' (Fox, Dec 3 2026: "reduce the gold in levels
  // increments of 5000 from levels 1-10, where level 1 has 5000 and level 10 has 50000"; earlier that day a tenth of
  // Evony's, 5,500 to 150,000). A Historic City's stores are NPC 10's (historicGarrison.storesFactor): 50,000. Stores
  // above it, from before, drop to it. npcGoldFactor (a share of npcLevels' gold) stands in for a level not listed.
  npcGold: { 1: 5000, 2: 10000, 3: 15000, 4: 20000, 5: 25000, 6: 30000, 7: 35000, 8: 40000, 9: 45000, 10: 50000 },
  // A beaten NPC city (or Historic City) regains its stores over this long, game time, whatever beat it: a lord's own
  // attack, No Capture or a Coordinated Attack, and the daily reset doesn't hurry them (Fox, Dec 3 2026: "regardless
  // of method, it should always take 1 hour for the resources in an npc city to fully regenerate"; the wiki: 8 hours).
  // Troops come back within the hour and defenses as rules.npcFortRegen says.
  npcRecoverHours: 1,
                                   // Troops and defenses come back within an hour, and everything is full again after the daily reset.
  // Garrisons.
  // NPC cities 1-10: Evony's real troops, defenses and stores (Fox's tables, Oct 2026; NPC 6 pikemen and NPC 9
  // trebuchets corrected to 1,750 and 1,125, where dxcalc and an Age II guide agree). Every number checked against
  // Fox's live scout reports of NPC 1-10 (Oct 22 2026), which also put NPC 6's abatis at 2,250, as dxcalc does.
  // Columns: [Warrior, Pikeman, Swordsman, Archer, Cavalry] / [Trap, Abatis, Archer's Tower, Rolling log, Defensive Trebuchet]
  //          / [Food, Lumber, Stone, Iron, Gold]
  npcLevels: {
    1:  [[50, 40, 35, 15, 8],                [1000, 0, 0, 0, 0],             [100000, 20000, 20000, 20000, 55000]],
    2:  [[50, 45, 40, 30, 25],               [1850, 550, 0, 0, 0],           [200000, 30000, 30000, 30000, 65000]],
    3:  [[200, 160, 65, 40, 60],             [2000, 1000, 650, 0, 0],        [900000, 75000, 75000, 75000, 75000]],
    4:  [[400, 400, 100, 100, 150],          [4500, 1875, 550, 0, 0],        [1600000, 120000, 120000, 120000, 300000]],
    5:  [[750, 1000, 350, 250, 200],         [3750, 1875, 1250, 750, 0],     [3000000, 180000, 180000, 180000, 450000]],
    6:  [[4000, 1750, 550, 500, 450],        [4250, 2250, 1500, 950, 400],   [4000000, 200000, 200000, 200000, 600000]],
    7:  [[12000, 3000, 750, 800, 750],       [5600, 2800, 1850, 1100, 700],  [4500000, 500000, 500000, 500000, 800000]],
    8:  [[15000, 6750, 4000, 3000, 2000],    [7200, 3600, 2400, 1440, 900],  [8000000, 800000, 800000, 800000, 1000000]],
    9:  [[60000, 18000, 2000, 6750, 2500],   [9000, 4500, 3000, 1800, 1125], [14000000, 550000, 550000, 550000, 1200000]],
    10: [[400000, 0, 0, 0, 0],               [11000, 5500, 3666, 2200, 1375], [19000000, 600000, 600000, 600000, 1500000]],
  },
  // Historic Cities: Evony's real garrisons (Fox's scouting notes, Oct 2026; level 12 cavalry 108,444 as in Evony
  // Advanced Guide, which fits the x2.5 a level every other troop type follows). Where a line lists several troop
  // types, the city has that many of ONE of them, chosen again at every daily reset; a type written [type, n]
  // comes n strong instead (that level 14 had 171,228 archers, 4 x the level 12's); at levels 16 and 18 only
  // swordsmen and pikemen change, and the cavalry and siege are always Cataphracts and Catapults (Evony Advanced
  // Guide, "Capturing Level 16/18 Historic Cities"). Defenses are the same at every level. Every Historic City is led by a level 100 King or Queen who can't be captured (attack and
  // intelligence below, from dxcalc).
  historicGarrison: {
    levels: {
      // Siege: the original servers' counts, the same whichever kind it rolls (Fox, Dec 17 2026: "the numbers we have
      // before for HC12/14/16 mechs were correct. We were using the original server values", and "our ballistae
      // numbers are wrong. they should be the same as the pults or rams"). Merged servers such as CC2 field more: as
      // many of each kind as the cavalry at levels 12 and 14 (108,444 / 271,111; Fox's scout reports of Oct 22 and of
      // Luxembourg) and 410,825 Catapults at 16. 1.17.0-1.18.0 used those for some kinds; 1.18.1-1.18.2 put these back.
      12: [[['militia'], 1120000], [['swordsmen', 'pikemen'], 162666], [['archer'], 42807], [['heavyCavalry', 'lightCavalry'], 108444], [['ballista', 'catapult', 'batteringRam'], 14640]],
      14: [[['militia'], 2800000], [['swordsmen', 'pikemen'], 406666], [['archer'], 171228], [['heavyCavalry', 'lightCavalry'], 271111], [['ballista', 'catapult', 'batteringRam'], 36600]],
      16: [[['militia'], 7000000], [['swordsmen', 'pikemen'], 1016665], [['archer'], 428070], [['heavyCavalry'], 677777], [['catapult'], 91500]],
      18: [[['militia'], 14000000], [['swordsmen', 'pikemen'], 2033330], [['archer'], 856140], [['heavyCavalry'], 1355555], [['catapult'], 183000]],
    },
    forts: { rollingLogs: 6000, arrowTower: 6666, rockfall: 5000, trap: 22000, abatis: 11000 },
    // The ruler's level, and the attack/intelligence dxcalc's presets use for each level (they model what
    // players actually saw; the in-game estimate was about 300). Historic Cities fight with research 10.
    // stars: the ruler's gear star set, which gives the city's troops its life bonus (starSetLife.tiers). None on the
    // original servers (Fox, Dec 17 2026: a player's retail report from 2012, 120,000 ballistae on a fresh level 12,
    // lost 12,798; dxcalc, with the city at 0 stars, 10,040; with 5 stars here they lost 52,000, with none 21,000).
    // Merged servers' Historic Cities are stronger: on CC2 (Fox's 10 battles on a level 14, Dec 16 2026) 5 stars
    // (+50%) put 8 of them in live's rounds with 0.90-1.04 times live's kills; without it the attackers killed
    // 1.2-1.5 times as many. 1.17.0-1.18.2 used 5.
    hero: { level: 100, stars: 0, 12: { attack: 635, intelligence: 335 }, 14: { attack: 735, intelligence: 435 },
            16: { attack: 935, intelligence: 635 }, 18: { attack: 1335, intelligence: 1035 } },
    // Stores are a level 10 NPC city's times this factor: live, levels 12 and 14 both hold exactly an NPC 10's
    // (Fox's scout reports, Oct 22 2026). Levels 16 and 18 are UNVERIFIED.
    storesFactor: { 12: 1, 14: 1, 16: 1, 18: 1 },
  },
  // NPC cities fight with every military research at their own level and a hero of this attack/intelligence
  // (dxcalc's presets: 33 at levels 1-4, 44 from level 5).
  npcHero: { 1: 33, 2: 33, 3: 33, 4: 33, 5: 44, 6: 44, 7: 44, 8: 44, 9: 44, 10: 44 },
  // ...except Medicine below level npcMedicineFrom: NPC 1-5's troops get no life from it. Fox (Nov 24 2026) and the
  // community farming guide: 450 ballistae with maxed research, 550 with less, take an NPC 5 without losses; with
  // Medicine the NPC's swordsmen reached the ballistae unless there were 660 (hero of no attack). Without it the
  // guide's table of Archery/Horseback Riding levels (0, small or massive losses at 550 ballistae) comes out right
  // in 20 of its 22 rows, NPC 1-5 need 20/30/140/210/530 ballistae with research 10 and a hero of no attack (the
  // guide: 20/50/170/250/550 are safe), 450 with a hero of 25 attack. NPC 6-10 keep it: the guide's live table of
  // NPC 6-9 losses was fitted with it. (1 gives every NPC city Medicine, as before.)
  npcMedicineFrom: 6,
  // What Scouts see of an NPC city besides its garrison (Fox's live scout reports, Oct 22 2026): its population and
  // loyalty, by level 1-10 (a Historic City: level 10's), and its buildings (see NpcLogic.buildings). Its hero has
  // an ordinary name and a level from 1 to npcHeroMaxLevel (live: 3 to 50); the battle still uses npcHero above.
  npcSurvey: { population: [1000, 4000, 8000, 16000, 25000, 33000, 38000, 58000, 68000, 78000], loyalty: [80, 80, 90, 90, 90, 90, 90, 90, 90, 90] },
  npcHeroMaxLevel: 50,
  // Conquering NPC cities (Fox's live battle reports, Oct 23 2026: 34 won attacks took a level 8 from loyalty 90
  // to 0, and then the city was his). Each won attack lowers the city's loyalty by a random 1-3 (2-4 above 80;
  // loyaltyDrop below), whatever the battle's length (Fox, Oct 25). Loyalty climbs back a point every
  // recoverSeconds (160-200 fit; game time), and is full again after the daily reset (UNVERIFIED).
  // At 0 the city is the winner's if his title has a free city slot (the client: "Every upgrade of your Title
  // allows you to rule one more city (either by building or conquering one)"): its buildings stay, and the army
  // that took it stays as its garrison (the client shows no troops coming home from a conquest). Its hero is
  // captured (Fox). Historic Cities lose loyalty the same way and can be taken too (historic). lords: a city a lord
  // holds can be taken too, its loyalty being the city's own (lordsLoyalty below; it moves 10 points an hour toward
  // 100 minus the tax rate and the grievance); every hero still in it becomes the new lord's prisoner (Fox), and a
  // lord keeps at least one city. lordsCities: which of a lord's cities: 'all' (Fox, Dec 2 2026: "taking any city
  // from another player should work the same as what we did for historic cities"), or 'historic' (before 1.7.0: only
  // a Historic City a lord holds; his own cities only by Colonize).
  npcConquest: { enabled: true, recoverSeconds: 180, historic: true, lords: true, lordsCities: 'all',
    // A lord with no room for another city who brings an NPC city to 0 captures its hero as No Capture does, and the
    // city starts afresh (Fox, Dec 24 2026; armies.js). false: he gets the "no room" note and nothing else.
    captureWhenFull: true,
    // What a won attack takes (Fox, Oct 25): [amount, chance] above `above` loyalty, and at or below it.
    // (Fox chose 10/40/50% at or below 80 so a level 8 takes about 34 wins, as his run did.)
    loyaltyDrop: { above: 80, high: [[2, 0.2], [3, 0.5], [4, 0.3]], low: [[1, 0.1], [2, 0.4], [3, 0.5]] },
    // A city a lord holds goes as live's did instead (Fox, Dec 2 2026: "player city loyalty needs to drop at
    // roughly the rate of retail", and his CC2 reports from taking Canberra, Nov 23 2026): a won attack takes `drop`
    // loyalty and adds `grievance` while the city's loyalty is at least `atLeast` (support="-5" complaint="5": 63 ...
    // 18, 13), and below it only adds `after` grievance (complaint="1", no support); from there the loyalty falls 10
    // an hour toward 100 minus the tax rate and the grievance (castle.settle: 13 to 2 in 67 minutes, kept down by
    // ~250 more wins), and a won attack at 0 takes the city. null: as NPC cities, loyaltyDrop.
    lordsLoyalty: { drop: 5, grievance: 5, atLeast: 15, after: 1 },
    // A conquered NPC city's layout, the same for every level (Fox, Oct 23 2026: screenshots of a level 8, the
    // plot map, and the building on each plot): Cottages on plots 12-31; 0 Academy, 1 Forge, 2 Embassy, 3 Feasting
    // Hall, 4 Marketplace, 5 Beacon Tower, 6 Stable, 7 Inn, 8 Rally Spot, 9 Relief Station, 10 Workshop, 11
    // Barracks. Outside, Farms from 1001, then a Sawmill, a Quarry and an Ironmine on the last three plots the
    // Town Hall allows (1032-1034 at level 8; Fox: levels 1-10 all work the same, only the number of Farms
    // changes). Every captured city keeps the wall defenses that survived the final battle (Fox).
    // A conquered NPC city is called "New city" (live).
    layout: { inside: { 0: 25, 1: 22, 2: 28, 3: 27, 4: 23, 5: 30, 6: 20, 7: 21, 8: 29, 9: 24, 10: 26, 11: 2 }, cottages: [12, 31],
      // Age of War (Fox): a conquered city keeps only these Cottages (the six by the west wall, within the 6-a-city
      // limit); the other Cottage plots are left empty to build on. null keeps all twenty.
      keepCottages: [14, 15, 16, 17, 18, 19] },
    cityName: 'New city',
    // Every conquered city starts at 10% tax with all production rates at 80 (Fox's screenshots).
    taxRate: 10, productionRate: 80,
    // A conquered Historic City (Fox): Town Hall and Walls 10 and nothing else inside; outside, a Farm, Sawmill,
    // Quarry and Ironmine on plots 1001-1004 at the city's own level (12-18); 5,000 of each resource and 50
    // people. It keeps its name, and its power level (Village, Town, Fort, City) gives its Rally Spot 1.25, 1.5,
    // 2 or 3 times the troops (the client's NewArmyWin).
    historicStart: { resources: { food: 5000, wood: 5000, stone: 5000, iron: 5000, gold: 5000 }, population: 50 },
    // true: a conquered Historic City also comes with a Rally Spot at its own level on plot 11 (Fox's first
    // recollection). Off because his live capture shows none: every level 14 city's Rally Spot was built, at 10.
    historicRallySpot: false,
  },
  // Scouting. The detail level is your Informatics minus the target's: a lord's Informatics, a valley's (or
  // flat's) level, an NPC city's level, a Historic City's level (12-18). The Beacon Tower plays no part: it's for
  // warnings of incoming attacks. Checked on the live game (Fox, Oct 2026): with Informatics 6 and one Scout,
  // valleys of level 1-3 show exact troops (level 1 its hero too), levels 4-5 troops as words ("Horde",
  // "Lots"), 6-10 nothing; at a level 4 lake Informatics 1-4 sees nothing and 5 troops as words. With
  // Informatics 7 and one Scout an NPC city shows more the lower its level (cityReveal below), and NPC 8-10
  // and a level 12 Historic City nothing; with Informatics 10 and one Scout, NPC 1, 2, 3 and 10 show
  // everything, and a level 10 desert its troops and hero (informaticsAs below).
  scouting: {
    // Valleys and lords: the detail level at which each part of the report shows. Checked live at valleys: troop
    // words at 1-2, exact troops at 3, the hero at 5, nothing at 0. The rest of the order is mine.
    reveal: { troopWords: 1, fortWords: 2, troops: 3, forts: 3, resources: 3, survey: 4, hero: 5, buildings: 5, techs: 6 },
    // NPC and Historic Cities (Fox's live reports, Informatics 7 and one Scout at NPC 1-10, Oct 23 2026): at 0
    // food, lumber, stone and iron; at 1 the buildings but the resource fields (Sawmill, Quarry, Ironmine,
    // Farms); at 2 gold, population and loyalty; at 3 the fields; at 4 the defenses, exact; at 5 the troops,
    // exact (never as words); below 0 nothing. The hero didn't show even at 6, so 7 is a guess (UNVERIFIED).
    // gold and fields are separate from resources and buildings only where they're listed.
    cityReveal: { resources: 0, buildings: 1, gold: 2, survey: 2, fields: 3, forts: 4, troops: 5, hero: 7 },
    // The Informatics a level counts as against NPC cities, Historic Cities and valleys (not lords); levels not
    // listed count as themselves. Live (Fox, Oct 23 2026), Informatics 10 and ONE Scout saw everything at NPC
    // 10, hero included, where the difference rule gives 0 (Informatics 7 at NPC 7 saw only the four
    // resources), and a level 10 desert's exact troops and hero (Informatics 6 at a level 6 hill: nothing);
    // with 100 Scouts it saw everything at level 12 and 14 Historic Cities too. So 10 counts as enough for
    // anything. Informatics 8 and 9 are UNVERIFIED (as themselves). The two accounts are on different live
    // servers (battlena63 at 7 and 6, battlecc2 at 10), so a server setting is the other explanation.
    informaticsAs: { 10: 99 },
    // A lord's city: the winner of the Scouts' fight gets one of retail's four reports (Fox, Dec 25 2026: "There are
    // only 4 levels of report. Level 1 is Resources only. Level 2 is Resources and Building levels. Level 3 is
    // Resources, Building Levels, and Technologies. Level 4 is Resources, Building Levels, Technologies, and Troop
    // Counts."), here the detail levels 0-3. Equal or higher Informatics (his as it counts in the city he sent them
    // from, the other lord's as it counts in the scouted city) gets level 4, each level below one less, and at least
    // level 1 (Fox: "If both players are equal level informatics, the victor should get a full report, otherwise they
    // would get information appropriate to the level difference"). Gold, population and loyalty count with the
    // resources, the resource fields with the buildings, the defenses and the hero with the troops (Fox: "Defenses are
    // part of troops, hero is part of troops, population and loyalty are part of resources.").
    lordReveal: { resources: 0, gold: 0, survey: 0, buildings: 1, fields: 1, techs: 2, troops: 3, forts: 3, hero: 3 },
    // Extra detail for sending more Scouts to an NPC or Historic City: [at least this many Scouts, extra
    // levels], the highest that fits. Off: one Scout at Informatics 10 saw as much as 100.
    scoutTiers: [],
    // Exact numbers need this many Scouts per level of the target (a lord's city: its Town Hall level; a Historic
    // City: 10), or the amounts stay words. The wiki says 10, but live one Scout sees a level 3 lake's numbers
    // (Fox, Oct 2026), so this is off (0).
    scoutsPerLevel: 0,
    // Amounts as words, [up to, word]; the last has no limit. The wiki's "Troops Amount" table.
    words: [[24, 'Few'], [49, 'Pack'], [99, 'Lots'], [249, 'Horde'], [499, 'Throng'], [999, 'Swarm'], [2499, 'Zounds'], [4999, 'Legion'], [9999, 'Bulk'], [null, 'Giga']],
    // A lord's city: your Scouts fight its Scouts. Strength = scouts x (1 + Informatics x perInformatics) x
    // (1 + intelligence x perIntelligence), with the leading hero's intelligence for you and their lord's
    // Scientist's (an official of his capital) for them. The weaker side's Scouts die, and the winner loses the same share of strength. UNVERIFIED.
    perInformatics: 0.1, perIntelligence: 0.01,
  },
  // Defenses rebuilt right after a battle (dxcalc). NPC: destroyed x (Machinery + 1) x npcRepair;
  // player cities: destroyed x repairRate x 2^Machinery.
  npcRepair: { arrowTower: 0.03, trap: 0.05, abatis: 0.06, rollingLogs: 0.07, rockfall: 0.08 },
  // How fast NPC and Historic City defenses grow back, as a share of full strength an hour (NPC cities: dxcalc and
  // Fox's NPC 8 reports; Historic Cities: Fox, about 10%), and whether a Historic City rebuilds right after a battle.
  npcFortRegen: { perHour: 1, historicPerHour: 0.1, historicRepair: false },
  repairRate: { arrowTower: 0.33 / 1024, trap: 0.55 / 1024, abatis: 0.66 / 1024, rollingLogs: 0.77 / 1024, rockfall: 0.88 / 1024 },
  // The server's clock: the client's "Server time" and the times the server writes (Fox, Dec 29 2026: "The game
  // currently shows US Eastern time, but it should show US Central time, since that is where I am hosting the
  // server"; it was America/New_York), an IANA time zone.
  serverTimeZone: 'America/Chicago',
  // The daily reset at dailyResetHour on the server's clock (Fox, Dec 29 2026: "change when daily reset/hero move time
  // is, to 00:00 server time"; daily.js). With serverTimeZone '' it's at dailyResetHourUTC, as before.
  dailyResetHour: 0,
  dailyResetHourUTC: 0,            // the daily reset: either/or Historic City troops change, NPC cities refill, valleys level up
  // Valleys and flats go up a level at every daily reset, from 10 back to 1 (the wiki's Valley page); a held valley
  // keeps the level it was taken at. false keeps every valley at one level.
  valleyCycle: true,
  // The web client's shop (handlers/webshop.js): gold per coin of an item's price in the client's item table.
  // goldFinish: the speed-up window's Pay with Gold, finishing work for its price in Guidelines at that rate (webspeed.js).
  // goldFinishOff: work it doesn't finish (build, queue, tech, troop, fort; Fox, Dec 1 2026: "Troop que's should not be
  // able to be finished with gold like buildings can"; Dec 3 2026: wall defenses neither, freeSpeedupOff above).
  // hidden: items the shop doesn't list or sell (Fox, Nov 2026); they still work wherever else they turn up.
  // prices: coin prices for items the client's table gives none (so the shop didn't sell them), or to change one.
  //   The hero recruitment items (Fox, Nov 27 2026: "enable the hero recruitment items in the market. Everything
  //   except for the Legendary Ring"): live gave the helms only from the Wheel of Fortune, so the prices are Fox's
  //   (x goldPerCoin in gold). The Epic Hero item (player.box.hero.npc, a random historic hero; its name is Chinese
  //   only) and the other helms stay unsold.
  // Speech Text (loyalty to 100, grievance to 0) works on a city once in this many minutes (Fox, Nov 27 2026: "1 hour
  // use cooldown", "Cooldown is per city"); 0: no wait.
  speechTextCooldownMinutes: 60,
  // The winter holiday event (winterEvent.js; Fox, Dec 17 2026): every attack has a 0.1% chance to find a Relic of the
  // Krampus (no daily cap), until Jan 6; relics buy the shop's Holiday tab until Jan 13 ("Drops end Jan 6, shop stays a
  // week"). Prices in relics; at 0.1% an attack, a lord sending ~1,000 attacks a day finds about one a day. To end the
  // event early, set dropsUntil (and shopUntil) to null or an earlier date in data/rules.json.
  winterEvent: { relic: 'player.item.relicofthekrampus', dropChance: 0.001, from: null,
    dropsUntil: '2027-01-06T00:00:00Z', shopUntil: '2027-01-13T00:00:00Z', tab: 'Holiday',
    shop: [
      ['player.haunted.castle.adv', 20],        // Christmas Castle Adv: all cities, 15 days, +10% resources, Rally Spot +25%
      ['player.haunted.castle', 5],             // Christmas Castle: one city, the same
      ['player.box.present.money.113', 6],      // Christmas Chest: one of its five holiday sets
      ['player.santa.stoptoopsupkeep', 2],      // Santa's Milk and Cookies: no troop upkeep in all cities for 24 hours
      ['player.christmas.gift', 1],             // Christmas Gift: 24 hours of +15% heal, +25% resources, +10% recruiting
      ['player.snowball.pile', 1],              // Snowball Pile: one random prize
    ] },
  // sellRate: what the shop pays for an item sold back to it, a share of its gold price (Fox, Dec 12 2026: "sell their
  // unwanted items for 2% of the gold it would cost to buy it"); only items the shop sells can be sold. 0: no selling.
  webShop: { goldPerCoin: 10000, goldFinish: true, goldFinishOff: ['troop', 'fort'], sellRate: 0.02,
    // The 22 stratagems cost 100 times their coin price in gold (Fox, Dec 26 2026: "Stratagems are way too cheap compared
    // to their value. Increase the gold price of all of them by 100x"): 5,000,000 to 100,000,000 gold, where they were
    // 50,000 to 1,000,000; selling one back gets 2% of that as before (goldshop.js).
    priceTimes: { 'player.trick.': 100 },
    prices: {
      // Fox's prices (Nov 27 2026: "we only need 4 at these prices. the other can be hidden").
      'player.box.hero.c': 50,           // Plate Helm of Lancelot: a level 26-35 hero, one attribute 70-80 (500,000 gold)
      'player.box.hero.d': 100,          // Holy Helm of Mars: a level 36-50 hero, one attribute 81-90 (1,000,000)
      'player.box.hero.e': 500,          // Crystal of Attunement: a level 51-70 hero, one attribute 101-110 (5,000,000)
      'player.box.hero.f': 1000,         // Ardee's Sigil of Recruitment: a level 5-10 hero, one base attribute 115-125 (10,000,000)
      // Fox's prices for items the shop sold at the table's (Nov 27 2026): the medal boxes (were 800,000, 1,400,000 and
      // 2,400,000 gold), The Lost Armor Script (was 80,000), the three hero books, two teleporters, Bernini's Hammer (now retired:
      // retiredItems) and Speech Text.
      'hero.reset.1': 0.01,              // Holy Water: 100 gold (Fox, Nov 29 2026; was 20 coins, 200,000 gold)
      'player.box.special.1': 50,        // Junior Medal Box (500,000 gold)
      'player.box.special.2': 200,       // Medium Medal Box (2,000,000)
      'player.box.special.3': 500,       // Senior Medal Box (5,000,000)
      'equipment.tech.upgrade.book1': 100,   // The Lost Armor Script (1,000,000)
      'hero.intelligence.1': 50,         // The Art of War (500,000; was 400,000)
      'hero.management.1': 50,           // The Wealth of Nations (500,000; was 400,000)
      'hero.power.1': 50,                // Excalibur (500,000; was 400,000)
      'player.more.castle.1.a': 100,     // Adv City Teleporter (1,000,000; was 900,000)
      'player.more.castle.1.c': 200,     // War Teleporter (2,000,000; was 1,400,000)
      'player.heart.1.a': 200,           // Speech Text (2,000,000; was 1,000,000), once an hour a city (speechTextCooldownMinutes)
      'consume.refreshtavern.1': 0.1,    // Hero Hunting: 1,000 gold, what an Inn refresh costs without one (innRefreshGold; Fox, Dec 29 2026; was 50,000)
      // (Not the Leather Helm of Robinhood, Chain Helm of Beowulf, Royal Guard or Gold Helms of King and Queen, the
      // King/Queen quests' reward: Fox, Nov 27 2026, "The king/queen helms should not be in the shop", "and the royal
      // guard should not be available".)
    },
    hidden: [
      'alliance.ritual_of_pact.advanced',                           // Ritual of Pact (Advanced)
      'alliance.ritual_of_pact.premium',                            // Ritual of Pact (Premium)
      'alliance.ritual_of_pact.ultimate',                           // Ritual of Pact (Ultimate)
      'consume.1.a',                                                // Speaker
      'consume.1.b',                                                // Speaker (10 pieces package)
      'consume.1.c',                                                // Speaker (100 pieces package)
      'consume.hegemony.1',                                         // Ritual of Pact
      'enhanced.gemstone.book.1',                                   // Primary Advanced Blacksmithing Tutorial
      'enhanced.gemstone.book.2',                                   // Senior Advanced Blacksmithing Tutorial
      'hero.gen.npc2',                                              // Legendary Ring
      'hero.item.Essential_Oil',                                    // Essential Oil
      'hero.item.Lugui_Wine',                                       // Lugui Wine
      'hero.item.Panax_ginseng',                                    // Panax ginseng
      'hero.item.Tea',                                              // Tea
      'hero.reset.1.a',                                             // Holy Water (5 pieces package)
      'player.emcard.1',                                            // EM(Evony Member) Card
      'player.gen.castle.1',                                        // Bronze Amulet
      'player.gen.castle.2',                                        // Silver Amulet
      'player.gen.castle.3',                                        // Gold Amulet
      'player.halloween.castle',                                    // Haunted Castle
      'player.halloween.castle.adv',                                // Haunted Castle Adv
      'player.haunted.castle',                                      // Christmas Castle
      'player.haunted.castle.adv',                                  // Christmas Castle Adv
      'player.item.stoneoffinding',                                 // Stone of Finding
      'player.speak.bronze_publicity_ambassador.permanent',         // Bronze Publicity Ambassador (Permanent)
      'player.speak.bronze_publicity_ambassador.permanent.15',      // Bronze Publicity Ambassador (15-day)
      'player.speak.gold_publicity_ambassador.15',                  // Gold Publicity Ambassador (15-day)
      'player.speak.gold_publicity_ambassador.permanent',           // Gold Publicity Ambassador (Permanent)
      'player.speak.silver_publicity_ambassador.15',                // Silver Publicity Ambassador (15-day)
      'player.speak.silver_publicity_ambassador.permanent',         // Silver Publicity Ambassador (Permanent)
      'primary.truce.agreement.12',                                 // Primary 12-Hour Truce Agreement
      'primary.truce.agreement.16',                                 // Primary 16-Hour Truce Agreement
      'primary.truce.agreement.8',                                  // Primary 8-Hour Truce Agreement
      'senior.truce.agreement.12',                                  // Senior 12-Hour Truce Agreement
      'senior.truce.agreement.16',                                  // Senior 16-Hour Truce Agreement
      'senior.truce.agreement.8',                                   // Senior 8-Hour Truce Agreement
      'instant.handover',                                           // Instant Handover
      'player.gold.1.a',                                            // Tax Policy
      'player.gold.1.b',                                            // Adv Tax Policy
      'consume.key.1',                                              // Bronze Key
      'consume.key.2',                                              // Silver Key
      'consume.key.3',                                              // Golden Key
      'player.box.1',                                               // Bronze Lockbox
      'player.box.2',                                               // Silver Lockbox
      'player.box.3',                                               // Golden Lockbox
      'player.box.currently.1',                                     // Hero Package
      'player.box.equipment.tech.1',                                // Iron Ore Box
      'player.box.equipment.tech.2',                                // Wood Box
      'player.box.equipment.tech.3',                                // Crude Gemstone Box
      'player.box.equipment.tech.4',                                // Fabric Box
      'player.box.equipment.tech.5',                                // Riding Reing
      'player.box.gambling.1',                                      // Aquarius Amulet
      'player.box.gambling.10',                                     // Scorpius Amulet
      'player.box.gambling.11',                                     // Sagittarius Amulet
      'player.box.gambling.12',                                     // Capricorn Amulet
      'player.box.gambling.2',                                      // Pisces Amulet
      'player.box.gambling.4',                                      // Taurus Amulet
      'player.box.gambling.5',                                      // Gemini Amulet
      'player.box.gambling.6',                                      // Cancer Amulet
      'player.box.gambling.7',                                      // Leo Amulet
      'player.box.gambling.8',                                      // Virgo Amulet
      'player.box.gambling.9',                                      // Libra Amulet
      'player.box.gambling.medal.300',                              // Closed Beta Awards
      'player.box.present.money.23',                                // Special Christmas Chest
      'player.box.present.money.25',                                // Special New Year Chest
      'player.box.present.money.29',                                // Special Easter Chest
      'player.box.present.money.43',                                // Special Easter Chest
      'player.box.present.money.31',                                // Special Evony Happiness Chest
      'player.box.present.money.33',                                // Halloween Chest O'Treats
      'player.box.present.money.35',                                // Special Thanksgiving Package
      'player.box.present.money.37',                                // Secret Santa Chest
      'player.box.present.money.39',                                // Valentine's Day Chest
      'player.box.present.money.41',                                // St Patrick's Day Chest
      'player.box.present.money.45',                                // Hollow Wooden Bull
      'player.box.present.money.47',                                // Locked Halloween Chest
      'player.box.present.money.93',                                // Purchase Package
  ] },
  // No cents (nocents.js): every amount of cents a lord would get (quests, chests, the Amulet wheel) or pay (Enquire
  // Details) is gold at webShop.goldPerCoin, and texts say so. false keeps cents.
  noCents: true,
  // Coordinated Attacks (handlers/webauto.js): how far out it looks for targets (tiles), the share of treasure it finds
  // (of what the lord's own attack would), and how often it runs (ms).
  automation: { radius: 25, dropShare: 0.5, tickMs: 5000 },
  // Updates that carry a whole state (a lord's army lists, a city's resources, troops, wounded and fortifications, his
  // info, a hero's details) go to his client at most once every pushEveryMs for each city or hero: the first at once,
  // what changes in between in one update at the end, with everything as it then is (game.push). A lord whose
  // Coordinated Attacks keep dozens of armies coming and going was sent his whole army list each time any of them
  // moved, close to 1 MB a second (Fox, Dec 5 2026: "I and a couple other players just started noticing some lag
  // today"). 0 sends every one.
  pushEveryMs: 1000,
  // Valleys: UNVERIFIED estimates. Troops: field -> [per level^2, from level].
  // Valley (and flat) garrisons. Levels 1-5: base + perLevel x level troops, split by `mix`. Fox's live scout
  // reports (Oct 2026): level 1 35 warriors and 12 pikemen, level 2 51 and 17, level 3 90 pikemen, level 4 pikemen
  // ("Horde", 100-249), level 5 swordsmen and archers ("Lots" each, 50-99).
  // From level 6 (`random`, npc.js): one to three kinds picked each day share `strength` x growth^(level - 6),
  // varied by up to `vary` either way; a kind's count is its share times its weight. Live (Fox, Oct 25-26 2026):
  // level 6 136 swordsmen, 136 archers, 64 cavalry; 7 1,661 warriors, 562 pikemen, 375 archers; 8 1,058 archers and
  // 501 cavalry; 9 10,231 warriors; 10 2,294 pikemen, 1,529 swordsmen, 724 cavalry, and another 3,236 pikemen,
  // 2,157 archers and 1,022 cavalry. Strength (in cavalry): 193, 533, 1,002, 1,094, 2,174-3,066.
  // Fox's recordings (Nov 2026: 5,425 valley battles at levels 1, 2, 3 and 6, each garrison exactly) show every level
  // works as levels 6-10 do: the kinds share the valley's strength, each kind's count its share times its weight
  // (a garrison's counts / weights agree to within 1-4%), strength 200 x 1.92^(level - 6) varied by up to 35% (only
  // 12 of the 5,425 above that, likely valleys whose level had just changed). Each kind of the level's pool is there
  // with even chances, at least one (live: two kinds 2 to 1 at levels 1-2; one, two, three kinds 3:3:1 at level 3).
  // The pools: warriors and pikemen at levels 1-2, swordsmen from 3, archers from 5 (Fox's level 5 scout: swordsmen
  // and archers), cavalry from 6 (live had all five there). Levels 4, 5 and 7-10 UNVERIFIED but in line.
  garrison: {
    valley: { base: 24, perLevel: 22,
      random: { from: 1, refLevel: 6, strength: 200, growth: 1.92, vary: 0.35, typeChance: 0.5, types: ['militia', 'pikemen', 'swordsmen', 'archer', 'lightCavalry'],
        pools: { 1: ['militia', 'pikemen'], 3: ['militia', 'pikemen', 'swordsmen'], 5: ['militia', 'pikemen', 'swordsmen', 'archer'], 6: ['militia', 'pikemen', 'swordsmen', 'archer', 'lightCavalry'] },
        weights: { militia: 9.3, pikemen: 3.16, swordsmen: 2.11, archer: 2.11, lightCavalry: 1 } },
      // (base, perLevel and mix: the old fixed garrisons, used below random.from only)
      mix: {
      1: { militia: 0.75, pikemen: 0.25 }, 2: { militia: 0.75, pikemen: 0.25 }, 3: { pikemen: 1 }, 4: { pikemen: 1 },
      5: { swordsmen: 0.5, archer: 0.5 }, 6: { swordsmen: 0.5, archer: 0.5 }, 7: { archer: 0.5, lightCavalry: 0.5 },
      8: { archer: 0.5, lightCavalry: 0.5 }, 9: { lightCavalry: 1 }, 10: { lightCavalry: 1 } } },
  },

  // ---------- Wall defenses ----------
  // Fortification typeId -> [[ 'b' | 't', id, level ], ...]. UNVERIFIED.
  fortUnlock: { 14: [['b', 32, 1]], 15: [['b', 32, 2]], 16: [['b', 32, 3], ['t', 14, 1]], 17: [['b', 32, 5]], 18: [['b', 32, 7]] },
  fortCancelRefundRate: 1.0,
  fortDemolishRefundRate: 0.5,
  // Defences are finished one at a time over a batch's build time, as troops (Fox, Nov 27 2026). false: all at the end.
  fortsOneByOne: true,

  // ---------- Town Hall: Comfort and Levy ----------
  pacifyCooldownMinutes: 15,       // UNVERIFIED
  // Boost Population (Comfort's Population Raising) adds this share of the city's population limit at once, up to the
  // limit (Fox, Dec 1 2026: "should give 10% of the max population for the city, keeping the 15 minute cooldown"; live 5%).
  boostPopulationShare: 0.1,
  levyCooldownMinutes: 15,         // UNVERIFIED
  levyLoyaltyCost: 20,             // the client says Levy lowers loyalty by 20

  // ---------- Historic Cities ----------
  // Fox: each state has 1 capital (16), 8 level 14s and 121 level 12s, the level 12s every 18 tiles from 9,9,
  // with the live names at the spots Fox checked (San Jose 9,9, Olathe 99,99, Hong Kong 783,783 ...).
  // level12Clearance: above 0, a level 12 grid tile this close to a level 14 stays empty (0: none do).
  // flatRing: every Historic City has flats on all sides this many tiles out, for PvP (Fox), except where another
  // Historic City is (99,99 beside 100,100). 0 leaves the map's own terrain there.
  // rulers: the historic hero who leads each named Historic City's defence (Fox, Nov 24 2026: Poseidon in Atlantis,
  // and "the most iconic hero that would be associated with" each capital). He fights with the city's own hero
  // numbers (historicGarrison.hero) under his name and portrait, and is out of the barbarian cities and the Inn's
  // rumours. He is bound to his city and serves whoever holds it (Fox: "lock them to their city"; hh.joinRuler):
  // taken from NPC hands he starts at rulerLevel with his points to place; a lord taking the city from another gets
  // him as he is; a city given up has him rule it again. rulerStats: his base stats and leadership by his city's level
  // (Fox, Nov 25 2026: 125 each, leadership 175, Poseidon 150 and 200; first 99 and 150; since Dec 2 2026 by level, below);
  // rulerStatsByHero: a ruler's own, by name.
  // renames: a Historic City the client lists under one name goes by another, with its own introduction; a smaller
  // Historic City already called that (or by another name for the same place: swap) takes the old name and
  // introduction, so no city is there twice (historic.rename). Fox, Dec 2 2026: the capitals that became capitals
  // only after 1840 (Canberra 1913, Ottawa 1857, Islamabad in the 1960s) make way for cities that were capitals long
  // before: Constantinople, Kyoto and Delhi; the level 12 Istanbul, Kyoto and New Delhi take the old names. Their rulers
  // follow: Constantine the Great, Emperor Jimmu (Fox: "a better fit to rule Kyoto") and Akbar (James Cook and Samuel de
  // Champlain become wild heroes). Prague's ruler is Charles IV, who made it the Empire's capital, and Jan Hus waits in
  // barbarian cities; the rulers go by the names the sheet gives them (Fox, Dec 2 2026: Ivan the Terrible, Julius Caesar ...).
  historic: { level12Enabled: true, level12: { x0: 9, y0: 9, step: 18 }, level12Clearance: 0, flatRing: 1,
    rulerLevel: 1,
    // rulerStats by the city's level (Fox, Dec 2 2026: "The leader of the level 18 gets 176 base all stats and 226 base
    // leadership; the leaders of the level 16s get 151 ... and 201; the leaders of the level 14's get 126 ... and 176").
    // 1.32.0 (Fox, Dec 27 2026, at level 150: "18 HC = 500 max base stat and 500 leadership, 16 HC = 450 ... 450,
    // 14 HC = 400 ... 400"): each base plus his 149 level points, and leadership plus 1 a level after the first.
    // Rulers lords hold follow at startup (hh.sync). A Historic City defends with historicGarrison.hero, not these.
    rulerStats: { 14: { pol: 251, atk: 251, int: 251, ldr: 251 }, 16: { pol: 301, atk: 301, int: 301, ldr: 301 }, 18: { pol: 351, atk: 351, int: 351, ldr: 351 } },
    rulerStatsByHero: {},
    rulers: { 'Atlantis': 'Poseidon', 'Washington, D.C.': 'George Washington', 'Beijing': 'Kublai Khan', 'Babylon': 'King Hammurabi of Babylon',
      'Moscow': 'Ivan the Terrible', 'Prague': 'Charles IV, Holy Roman Emperor', 'Berlin': 'Frederick the Great', 'Vienna': 'Maria Theresa',
      'London': 'Queen Elizabeth I of England', 'Paris': 'Napoleon Bonaparte', 'Rome': 'Julius Caesar', 'Athens': 'Pericles', 'Cairo': 'Ramesses the Great',
      'Kyoto': 'Emperor Jimmu', 'Jerusalem': 'Saladin', 'Constantinople': 'Constantine the Great', 'Delhi': 'Akbar the Great',
      // Level 14s (Fox, Dec 2 2026: "Either all 14's have a leader, or none of them do" ... "I want to have the 14's have
      // leaders"): each with a hero of its own history, 126 each and 176 leadership (rulerStats above). None is a hero a
      // lord holds (Sigismund and Aurelian, the only two captured so far, lead no city).
      'Tirana': 'Skanderbeg', 'Algiers': 'Hayreddin Barbarossa', 'Kabul': 'Babur', 'Roskilde': 'Queen Margaret I of Denmark',
      'Loyang': 'Emperor Guangwu of Han', 'Winchester': 'Alfred the Great', 'Canterbury': 'Anselm of Canterbury',
      'Addis Ababa': 'Emperor Zara Yaqob of Ethiopia', 'Dublin': 'Brian Boru', 'Tallinn': 'Valdemar the Victorious',
      'Orleans': 'Joan of Arc', 'Luanda': 'Queen Nzinga of Ndongo and Matamba', 'Reims': 'Charles the Victorious',
      'Alexandria': 'Cleopatra', 'Avignon': 'Petrarch', 'Cusco': 'Pachacuti', 'Palermo': 'George of Antioch',
      'Brussels': 'Lamoral, Count of Egmont', 'Seville': 'Ferdinand Magellan', 'Warsaw': 'King John III Sobieski of Poland',
      'Cordoba': 'Seneca', 'Florence': 'Lorenzo the Magnificent', 'Krakow': 'Queen Jadwiga of Poland',
      'Uppsala': 'Gustavus Adolphus', 'Seoul': 'Sejong the Great', 'York': 'Richard Plantagenet, Duke of York',
      'Copenhagen': 'Valdemar the Great', 'Zaragoza': 'Agustina de Aragon', 'Valencia': 'El Cid', 'Lahore': 'Jahangir',
      'Quito': 'Huayna Capac', 'Tabriz': 'Shah Ismail I of Persia', 'Tyre': 'Queen Dido of Carthage',
      'Malacca': 'Afonso de Albuquerque, Duke of Goa', 'Palmyra': 'Queen Zenobia of Palmyra',
      'Santo Domingo': 'Christopher Columbus', 'Port au Prince': 'Toussaint Louverture',
      'Veracruz': 'Hernan Cortes, Marquis of Oaxaca', 'Santa Fe de Bogotá': 'Manuela Beltran', 'Detroit': 'Tecumseh',
      'Tbilisi': 'Tamar the Great', 'Philadelphia': 'Benjamin Franklin', 'Havana': 'Hernando de Soto',
      'Boston': 'Paul Revere', 'Persepolis': 'Cyrus the Great', 'Savannah': 'General Casimir Pulaski',
      'New York': 'Henry Hudson', 'Montreal': 'Jacques Cartier', 'Plymouth': 'Francis Drake', 'Bristol': 'John Cabot',
      'Harare': 'Changamire', 'Ur': 'King Shulgi of Ur', 'Stirling': 'William Wallace', 'Oxford': 'Roger Bacon',
      'Cambridge': 'Isaac Newton', 'Zagreb': 'Duke Muncimir of Croatia', 'Westminster': 'Edward the Confessor',
      'Lyon': 'Claudius', 'Tours': 'Charles Martel', 'Poitiers': 'Eleanor of Aquitaine',
      'Bordeaux': 'Duke William VIII of Aquitaine', 'Angers': 'Fulk Nerra', 'Rouen': 'William the Conqueror',
      'Calais': 'Francois de Lorraine, Duke of Guise', 'Luxembourg': 'John the Blind', 'Aachen': 'Charlemagne',
      'Bucharest': 'Vlad the Impaler', 'Bruges': 'Jan van Eyck', 'Ghent': 'Charles V, Holy Roman Emperor',
      'Valletta': 'Roger de Moulins', 'Bamako': 'Sundiata Keita', 'Antwerp': 'Silvius Brabo', 'Haarlem': 'Frans Hals',
      'Edinburgh': 'Mary, Queen of Scots', 'Ulan Bator': 'Genghis Khan', 'Leiden': 'Jacobus Arminius',
      'Venice': 'Marco Polo', 'Chisinau': 'Stephen the Great', 'Rabat': 'Al-Hassan ad-Dakhil',
      'Utrecht': 'Bishop Hunger of Utrecht', 'Mexico City': 'Moctezuma I', 'Cologne': 'Albertus Magnus',
      'Mainz': 'Johannes Gutenberg', 'Worms': 'Martin Luther', 'Munich': 'Henry the Lion',
      'Lisbon': 'Vasco da Gama, Viceroy of India', 'Stockholm': 'Gustav Vasa', 'Magdeburg': 'Otto the Great',
      'Leipzig': 'Johann Sebastian Bach', 'Belgrade': 'John Hunyadi', 'Salzburg': 'Wolfgang Amadeus Mozart',
      'Bonn': 'Ludwig van Beethoven', 'Gdansk': 'Swietopelk the Great', 'Szczecin': 'Barnim the Good',
      'Riyadh': 'Muhammad bin Saud', 'Edirne': 'Murad II', 'Mosul': 'King Ashurbanipal of Assyria',
      'Osaka': 'Toyotomi Hideyoshi', 'Khartoum': 'Kandake Amanirenas of Kush',
      'Sendai': 'Date Masamune, the One-Eyed Dragon', 'Nagoya': 'Oda Nobunaga', 'Busan': 'Admiral Yi Sun-sin',
      'Tangier': 'Ibn Battuta', 'Barcelona': 'Count Humfrid of Barcelona', 'Porto': 'Henry the Navigator',
      'Tunis': 'Hannibal', 'Bodrum': 'Queen Artemisia I of Caria', 'Versailles': 'Louis XIV, the Sun King',
      'Geneva': 'John Calvin', 'Basel': 'Erasmus', 'Lucerne': 'William Tell', 'Pisa': 'Galileo Galilei',
      'Tashkent': 'Tamerlane', 'Toledo': 'Fernando Alvarez de Toledo, Duke of Alba', 'Siena': 'Catherine of Siena',
      'Budapest': 'King Matthias Corvinus of Hungary', 'Damascus': 'Baybars', 'Ravenna': 'Dante Alighieri',
      'Sana\'a': 'Queen of Sheba', 'Baghdad': 'Al-Khwarizmi', 'Tehran': 'Abbas the Great',
      'Ferrara': 'Lucrezia Borgia, Duchess of Ferrara', 'Hanoi': 'Trung Trac', 'Granada': 'Isabella the Catholic',
      'Verona': 'Paolo Veronese', 'Forli': 'Caterina Sforza', 'Messina': 'Queen Joan of Sicily', 'Aswan': 'Hatshepsut' },
    renames: [
      { from: 'Canberra', to: 'Constantinople', swap: 'Istanbul', intro: 'Constantinople was founded by the Roman emperor Constantine the Great in 330, on the site of the Greek city of Byzantium. For more than a thousand years it was the capital of the Eastern Roman (Byzantine) Empire, guarded by the mighty Theodosian Walls. In 1453 it fell to the Ottoman sultan Mehmed II, and it remained the capital of the Ottoman Empire for nearly five centuries.' },
      { from: 'Ottawa', to: 'Kyoto', swap: 'Kyoto', intro: 'Kyoto was founded as Heian-kyō in 794 and was for more than a thousand years the home of Japan\'s emperors, who traced their line to the legendary Emperor Jimmu. Its palaces, temples and gardens made it the centre of Japanese culture and the court of The Tale of Genji. Warlords from Oda Nobunaga to Tokugawa Ieyasu fought to control it, and it remained the imperial capital until 1868.' },
      { from: 'Islamabad', to: 'Delhi', swap: 'New Delhi', intro: 'Delhi, on the banks of the Yamuna River, has been the seat of empires in northern India for more than a thousand years. It was the capital of the Delhi Sultanate, where Razia Sultana ruled, and later of the Mughal emperors, for whom Shah Jahan built the Red Fort. Babur\'s victory at nearby Panipat in 1526 began the Mughal Empire.' },
      // Level 14s (Fox, Dec 2 2026): modern capitals with no heroes trade names with famous old cities among the level 12s,
      // each with the client's own introduction.
      { from: 'Brasilia', to: 'Cusco' }, { from: 'Astana', to: 'Persepolis' }, { from: 'Abu Dhabi', to: 'Babylon' },
      { from: 'Doha', to: 'Ur' }, { from: 'Port Moresby', to: 'Alexandria' }, { from: 'Palikir', to: 'Venice' },
      { from: 'Gaborone', to: 'Florence' }, { from: 'Lusaka', to: 'Granada' }, { from: 'Nouakchott', to: 'Edinburgh' },
      { from: 'Thimphu', to: 'Krakow' }, { from: 'El Aaiun', to: 'Toledo' }, { from: 'Kigali', to: 'Aachen' },
      // ... and Babylon, a level 14 by then, trades places with Loyang, China's second capital (Fox, Dec 2 2026): Hammurabi rules
      // it, and Wu Zetian waits in barbarian cities.
      { from: 'Loyang', to: 'Babylon' },
      // ... and so that every level 14 has a leader of its own (Fox, Dec 2 2026: "swap names with 12's (preferable)"), 79
      // more level 14s trade names with a level 12 whose history has one: Muscat becomes Winchester (Alfred the Great),
      // Pyongyang Seoul (Sejong the Great), Andorra la Vella Orleans (Joan of Arc) ...
      { from: 'Buenos Aires', to: 'Roskilde' }, { from: 'Muscat', to: 'Winchester' }, { from: 'Baku', to: 'Canterbury' },
      { from: 'Andorra la Vella', to: 'Orleans' }, { from: 'Saint John', to: 'Reims' }, { from: 'Nassau', to: 'Avignon' },
      { from: 'Minsk', to: 'Palermo' }, { from: 'Lima', to: 'Seville' }, { from: 'Sarajevo', to: 'Cordoba' },
      { from: 'Bujumbura', to: 'Uppsala' }, { from: 'Pyongyang', to: 'Seoul' }, { from: 'Malabo', to: 'York' },
      { from: 'Dili', to: 'Zaragoza' }, { from: 'Lome', to: 'Valencia' }, { from: 'Roseau', to: 'Lahore' },
      { from: 'Asmara', to: 'Tabriz' }, { from: 'Maynila', to: 'Tyre' }, { from: 'Suva', to: 'Malacca' },
      { from: 'Helsinki', to: 'Palmyra' }, { from: 'Praia', to: 'Santo Domingo' },
      { from: 'Brazzaville', to: 'Port au Prince' }, { from: 'Kinshasa', to: 'Veracruz' },
      { from: 'St. George\'s', to: 'Detroit' }, { from: 'St. Peter Port', to: 'Philadelphia' },
      { from: 'Georgetown', to: 'Boston' }, { from: 'Djibouti', to: 'Savannah' }, { from: 'Bishkek', to: 'New York' },
      { from: 'Bissau', to: 'Montreal' }, { from: 'Accra', to: 'Plymouth' }, { from: 'Phnom Penh', to: 'Bristol' },
      { from: 'Moroni', to: 'Stirling' }, { from: 'Pristina', to: 'Oxford' }, { from: 'Kuwait City', to: 'Cambridge' },
      { from: 'Nairobi', to: 'Westminster' }, { from: 'Rīga', to: 'Lyon' }, { from: 'Maseru', to: 'Tours' },
      { from: 'Vientiane', to: 'Poitiers' }, { from: 'Vilnius', to: 'Bordeaux' }, { from: 'Monrovia', to: 'Angers' },
      { from: 'Tripoli', to: 'Rouen' }, { from: 'Vaduz', to: 'Calais' }, { from: 'Antananarivo', to: 'Bruges' },
      { from: 'Male', to: 'Ghent' }, { from: 'Skopje', to: 'Antwerp' }, { from: 'Port Louis', to: 'Haarlem' },
      { from: 'Dhaka', to: 'Leiden' }, { from: 'Maputo', to: 'Utrecht' }, { from: 'Kathmandu', to: 'Cologne' },
      { from: 'Niamey', to: 'Mainz' }, { from: 'Alofi', to: 'Worms' }, { from: 'Oslo', to: 'Munich' },
      { from: 'Berne', to: 'Magdeburg' }, { from: 'Apia', to: 'Leipzig' }, { from: 'Freetown', to: 'Salzburg' },
      { from: 'Dakar', to: 'Bonn' }, { from: 'Nicosia', to: 'Gdansk' }, { from: 'Victoria', to: 'Szczecin' },
      { from: 'San Marino', to: 'Edirne' }, { from: 'Bratislava', to: 'Mosul' }, { from: 'Ljubljana', to: 'Osaka' },
      { from: 'Paramaribo', to: 'Sendai' }, { from: 'Mogadishu', to: 'Nagoya' }, { from: 'Dushanbe', to: 'Busan' },
      { from: 'Bangkok', to: 'Tangier' }, { from: 'Nuku\'alofa', to: 'Barcelona' }, { from: 'Port of Spain', to: 'Porto' },
      { from: 'Ankara', to: 'Bodrum' }, { from: 'Ashgabat', to: 'Versailles' }, { from: 'Port Vila', to: 'Geneva' },
      { from: 'Bandar Seri Begawan', to: 'Basel' }, { from: 'Kampala', to: 'Lucerne' }, { from: 'Montevideo', to: 'Pisa' },
      { from: 'Singapore', to: 'Siena' }, { from: 'Yerevan', to: 'Ravenna' }, { from: 'Anman', to: 'Ferrara' },
      { from: 'N\'Djamena', to: 'Verona' }, { from: 'Bangui', to: 'Forli' }, { from: 'Macau', to: 'Messina' },
      { from: 'He Fei', to: 'Aswan' } ] },

  // ---------- Items ----------
  blueprintFromLevel: 10,          // upgrading a building to this level uses a Michelangelo's Script (null: never; live: not past 10)
  heroItemBuffPercent: 25,         // Excalibur, The Art of War, The Wealth of Nations
  // Teleporting keeps the city's valleys (Fox, Dec 4 2026: "Do valleys owned by a city become unowned when that city is
  // teleported? If so, they should be kept"; the live game gave them up, keepValleys false); armies must be home first.
  teleport: { keepValleys: true, needArmiesHome: true },
  maxCities: 10,                   // most cities a lord can hold; each title allows one more (Civilian 1 ... Prinzessin 10)
  // Valleys (Fox, Dec 3 2026: "Players can have a max of 10 valleys per title, and those valleys share bonuses with
  // all of that players cities. And the bonus for valleys will be 2.5% per level"; Nov 30 2026: 100 a title level,
  // 1,000 at most): a lord holds up to perTitle for each title level, Civilian 10 ... Prinzessin 100, at most max, in
  // all his cities together. Their production bonus goes to every one of his cities ("production bonus from valleys
  // should apply to all cities").
  // bonus: each kind's production bonus, in % a valley level, by resource: a level 1 Forest +2.5% lumber, a level 10
  // +25%; the hybrids, Grassland and Swamp, 1.25% a level to each of two ("Grassland - 12.5% Food and 12.5% Stone
  // bonus at level 10"; "Swamp - 12.5% Lumber and 12.5% Iron"). A Lake gives food (Fox's list said stone; he chose
  // food, as the original game's). Before: Forest, Desert, Hill and Swamp 3% and 2% a level, Grassland 2% and 1%,
  // Lake 5% and 3%, all food but Forest (lumber), Desert (stone) and Hill (iron).
  // releaseOverCap: a lord holding more than his cap when the server starts gives up the extras, the newest first,
  // and is sent a report naming them (Fox, Dec 3 2026, when the cap came down from 100 a title level to 10).
  valleys: { perTitle: 10, max: 100, releaseOverCap: true,
    bonus: { forest: { wood: 2.5 }, hill: { iron: 2.5 }, desert: { stone: 2.5 }, lake: { food: 2.5 }, grassland: { food: 1.25, stone: 1.25 }, swamp: { wood: 1.25, iron: 1.25 } },
    // ...and to storage, in % a level, in all his cities (rules.storageBonus; 1.36.0, Fox: "each level of valley gives
    // 1% storage bonus"): the two-resource valleys split theirs, as they do production.
    storage: { forest: { wood: 1 }, hill: { iron: 1 }, desert: { stone: 1 }, lake: { food: 1 }, grassland: { food: 0.5, stone: 0.5 }, swamp: { wood: 0.5, iron: 0.5 } } },
  // Flats can be conquered like valleys (they hold no troops and produce nothing), as the City Expansion
  // quest "Conquering" asks. They don't count toward the valley cap (rules.valleys; Fox, Dec 3 2026): a lord holds as
  // many as he likes (before 1.8.0 each one used a valley slot).
  flatsConquerable: true,
  // Build NPC: a lord raises a barbarian city of his chosen level on a flat he holds, giving the flat up. After
  // revertDays it turns back into a flat, held by the city that raised it again (else his first city), so he can raise
  // another (Fox, Dec 3 2026: "after 7 days the npc city will revert to a flat and the player will own it so they can
  // use the button again"). A wild historic hero waiting there moves to another NPC city; a barbarian city taken as a
  // lord's city in the meantime stays his. 0: it stays a barbarian city.
  buildNpc: { enabled: true, revertDays: 7 },
  // Building a new city on a flat you've conquered (FieldInfoWin's Build City, or a Build City march): the workers
  // and materials it takes from the sending city. The materials are used up and the workers stay on as the new
  // city's workers; any other troops come home (or stay, if the march window says so). Each title allows one more
  // city (maxCities above). `start` is what the new city has, as on the live game (Fox, Oct 2026): the same as a new
  // lord's first city (start above) but with 68,550 gold; 100,000 food, lumber, stone and iron (Fox, Nov 30 2026).
  // The name a city built on a flat (or founded with a city token) gets: "new" on the live game (Fox's screenshot).
  // City names are at most 10 characters in the client's rename window.
  newCityName: 'new',
  buildCity: {
    workers: 250, cost: { food: 10000, wood: 10000, stone: 10000, iron: 10000, gold: 10000 },
    start: { buildings: { '-1': [31, 1] }, resources: { food: 100000, wood: 100000, stone: 100000, iron: 100000, gold: 68550 }, population: 45, taxRate: 10, productionRate: 80 },
  },
  // The daily Aries Amulet, as live gives it (Fox's recordings, Nov 2026: 85 claims, one Amulet each): random
  // event 1, whose Accept (common.setEventDone { id: 1 }) gives this once a day; the window offers it again after
  // the daily reset (dailyResetHourUTC).
  dailyEvent: { enabled: true, item: 'player.box.gambling.3', count: 1 },
  // Routine quests. dailyAmulet: the Daily & Weekly category (an Aries Amulet a day and one a week; the daily one
  // shared with dailyEvent, so one a day either way); false hides it. weekStart: the day the weekly quest renews
  // (0 Sunday ... 6 Saturday), at the daily reset.
  // Quests that need a system are offered while it's true here. The web client has no screens for uprisings or
  // commissions (Fox, Nov 28 2026: "double check all quests to make sure they are completeable"), so their quests are
  // off; true offers them again (the Flash client has those screens). Stratagems have the city window's Stratagem
  // button (patch-stratagem.py).
  quests: { dailyAmulet: true, weekStart: 1, systems: { mail: true, market: true, injured: true, uprising: false, chat: true, achievement: true, stratagem: true, alliance: true, commission: false } },
  // Anti-Colonization commission quests (commission.js; the client's texts): the uprising they start lasts hours
  // ("available for default 24 hours"), and the reward is at least minReward cents.
  commission: { hours: 24, minReward: 1 },
  // Buying resources with cents in a city (UNVERIFIED: what one cent buys, and how much of each a city can buy a day).
  buyResources: { perCent: { food: 2000, wood: 2000, stone: 1500, iron: 1250 }, daily: { food: 2000000, wood: 2000000, stone: 1500000, iron: 1250000 } },
  // The Marketplace (the client's own texts): a 0.5% trading fee on every post, unit prices up to 150 gold, a
  // level L Marketplace holds L pending orders, and what you buy takes 30 minutes to arrive (game time).
  market: { feeRate: 0.005, maxPrice: 150, ordersPerLevel: 1, transportMinutes: 30 },
  // Wounded troops (Fox's live NPC 8 battle reports, Oct 23 2026, and the client's Hospital window): a tenth of
  // the troops lost in a battle survive wounded ("Wounded Proportion: 10%", rounded down per kind) and rest in
  // the Rally Spot of the city they belong to. Curing costs gold per troop: Scout 69, Archer 140, Cavalry 285,
  // Cataphract 875 (exact in all 31 reports); the other kinds cost healShare of their training resources, which
  // is what Scouts and Archers come to (UNVERIFIED). With Auto Heal on, every wounded troop in the city is cured
  // as soon as the battle ends if the city has the gold. "If the wounded soldiers are not attended to in time,
  // they will gradually die": diePerHour of them an hour (game time; the rate is UNVERIFIED).
  // lords: in a battle between two lords, the attacker's share and the defender's (Fox's 24 CC2 tests, Nov 26 2026:
  // every attacker's report says "injuredPer 20" and Auto Heal cured 20% of its losses, every defender's 40%).
  wounded: { share: 0.1, lords: { attack: 0.2, defence: 0.4 }, healGold: { scouter: 69, archer: 140, lightCavalry: 285, heavyCavalry: 875 }, healShare: 0.147, diePerHour: 0.1 },
  // Historic City policies (PoliciesView; the amounts are the client's own texts, in policies.js). Draft area,
  // miles in any direction, and uses a day, by Historic City level (Evony Advanced Guide): level 12 9 miles and 4
  // a day, 14 33 miles, 16 its whole state (99), 18 the whole map and 10 a day; levels 14 and 16 6 and 8 a day
  // (Fox, Oct 26 2026).
  // targetHours: a lord's city takes one policy every 24 hours, from any Historic City (Fox's tester Nap, Nov 26 2026:
  // "the same city can be policied multiple times, should only be once every 24hrs"); an NPC city takes any number
  // (Fox: "it's just not efficient to do so in rapid succession"); 0: no limit.
  policies: { perDay: { 12: 4, 14: 6, 16: 8, 18: 10 }, range: { 12: 9, 14: 33, 16: 99, 18: 400 }, targetHours: 24 },
  // Draft and Disarmament, from a Historic City or on a colony (policies.taken): the branch taken is the one with the
  // most troops (pick 'count'), or the one worth most (pick 'worth', count x troopExp). At an undraftable number (its
  // worth past 2^31 in the live server's 32-bit int) there are no troops to draft, and the day's policy is used up
  // (Fox's colony S1 on live, Nov 11 2026). anyBlocks: one undraftable branch anywhere shields the whole city.
  // 'count' and anyBlocks false are UNVERIFIED: S1, whose biggest and most valuable branch is undraftable, fits all.
  // undraftable: false (Age of War, Fox, Nov 25 2026): no undraftable numbers, any city with troops can be drafted and
  // disarmed; true brings back live's 32-bit wrap (and anyBlocks).
  draft: { undraftable: false, pick: 'count', anyBlocks: false },
  // Colonies (colonies.js; game time, so a faster server shortens them). Fox (live, Oct 2026): the Colonization
  // Period is 8 hours, the colonizing army comes home once the Stabilization battle is won, and a colony pays 5% of
  // its production as tribute, continuously. One of Fox's cities is the suzerain of 28, so there's no limit here.
  //   max, perCity     colonies a lord, or one city, may hold (or be colonizing); null = no limit.
  //   policyShare      what each colony policy takes (the client: "10% of its gold reserve", "10% of its food
  //                    stock", "10% of idle population", "10% of one branch of troops"); one policy a day per colony.
  //   sowDiscordLoyalty  the client: "Decrease the loyalty of all heroes in the target city by 30 points".
  //   sowCaptureChance chance Sow Discord also captures a hero (the client says "a chance"; UNVERIFIED).
  //   uprisingMinutes  the client: "Your city's army fight your suzerain's suppression army in 30 minutes".
  //   withdrawHours    the client: "there's a 5-hour cool down for every troops withdrawal".
  //   abandonHours     how long handing a colony back takes (Instant Handover skips it; UNVERIFIED).
  colonies: { enabled: true, periodHours: 8, tributeShare: 0.05, max: null, perCity: null, policyShare: 0.1, sowDiscordLoyalty: 30, sowCaptureChance: 0.2,
    uprisingMinutes: 30, withdrawHours: 5, abandonHours: 12 },
  // Recruit Hero (handlers/heroes.js): a Legendary Ring makes a hero of this level with each attribute rolled
  // between min and max (UNVERIFIED: the client shows only the numbers it is sent), with freeResets free re-rolls a
  // day (the client: "Free reset of attributes 3 times today").
  // A Legendary Ring's hero (Fox's live capture, Oct 26 2026): level 1, loyalty 70, 2 points a level, up to level 120
  // (his eight 120s). Rolls seen: 51 to 110 in his capture, as low as 60 and as high as 170 on live (Fox); the top
  // roll 190 (Fox, Dec 10 2026: "Increase it to 190"; 170 before 1.12.1), 112 since 1.32.0 (Fox, Dec 27 2026, at level
  // 120: "Ring = 350 max base stat and 200 leadership": a top roll of 112 + 238 level points; he keeps his 2 a level).
  // Rolls above max, waiting or on Ring heroes already made, come down to it (heroes.ringStats).
  // leadership: his at level 1, plus 1 a level after it, as a historic hero's (81 + 119 = 200 at 120; before 1.32.0 his
  // level, as an ordinary hero's).
  // Troops a lord stations in a valley he holds (1.34.0; Fox, Dec 28 2026: "Putting 2mil pults and 2mil scouts into a
  // valley and having someone else hit it"): Reinforce to the valley, and they stay until called back, their city
  // feeding them; an attack on the valley fights them (the valley's own garrison when none are there).
  valleyGarrison: { enabled: true },
  ringHero: { level: 1, min: 50, max: 112, freeResets: 3, maxLevel: 120, pointsPerLevel: 2, leadership: 81 },
  // The Governor election (fame.js; Fox and the wiki): lords with minPrestige vote once a day; the poll closes at the
  // daily reset on closeDay (0 Sunday ... 6 Saturday; Monday, Fox).
  votes: { enabled: true, minPrestige: 1000, closeDay: 1 },
  // War (war.js; the client's texts): a lord's ordinary city can be attacked or colonized only in wartime, which
  // begins prepMinutes after Declare War and lasts warHours. Real time, as the client counts it. required: false
  // lets lords attack each other without a war (Historic Cities they hold are open either way).
  // required true (1.26.0, Fox, Dec 25 2026: "Players should not be able to attack each other unless they are at war.
  // War delcarations should take 30 minutes unless the wage war without declaration stratagem is used. Players in the
  // same alliance should not be able to attack each other. Players in alliances that are allied should not be able to
  // attack each other. Players in alliances that are neutral with each other should have to declare war. Players in
  // alliances that have declare war on each other can freely attack each other."): a lord's city can be attacked only
  // at war with him (Declare War: in the web client's city window too), or when either alliance has set the other
  // hostile; never your alliance's or a friendly one's, nor in Truce or on vacation, nor by or against a lord under
  // Beginner's Protection. Wage War without Declaration skips the 30 minutes. (false, Nov 25 2026 to Dec 25 2026:
  // "Attack anytime", war or not.) valleys: a valley or flat a lord holds goes by the same rules as his cities, except
  // that with valleyWar false it takes no war (1.38.0, Fox, Dec 31 2026: "Enemy player valleys should be attackable and
  // capturable without declaring war"): still never your alliance's or a friendly one's, nor in Truce, on vacation or
  // under Beginner's Protection.
  war: { enabled: true, required: true, valleys: true, valleyWar: false, prepMinutes: 30, warHours: 48 },
  // Alliances (alliances.js; AllianceConstants and the client's texts): createEmbassy and joinEmbassy the Embassy
  // levels to found and to join one, createGold what founding costs, nameMax its name's length, quitPrestigeRate
  // what quitting takes off the lord's prestige (live 0.1; Age of War 0: prestige is never lost, Fox, Nov 24
  // 2026), relationCooldownHours how often a relation can change. Members:
  // membersPerEmbassyLevel a level of the Host's best Embassy, at most maxMembers (UNVERIFIED: live shows 100 for
  // a big alliance; 0 gives every alliance maxMembers).
  // memberCap (Fox, Nov 28 2026: "for now, since the playerbase will be small, limit alliances to only 1 person"; Dec 1
  // 2026: "increase the alliance member limit to 3"; Dec 20 2026: "increase the alliance member count cap to 5"; Dec 31
  // 2026: "increase alliance member cap to 10"): no alliance takes more than this many members, whatever its
  // Embassy or a Ritual of Pact; nobody already in one is put out. Set it to 0 (or null) in data/rules.json to go back
  // to the limits below.
  alliances: { memberCap: 10, createEmbassy: 2, joinEmbassy: 1, createGold: 10000, nameMax: 8, quitPrestigeRate: 0, relationCooldownHours: 24,
    maxMembers: 100, membersPerEmbassyLevel: 10, rankLimits: { 5: 2, 6: 5, 7: 10 }, textMax: 500, eventsMax: 200 },
  // Beginner's Protection (the client's own check): 7 days from the lord's creation, or until one of his Town Halls
  // reaches level 5. No war can be declared on him, and he can't declare one.
  beginnerProtection: { enabled: true, days: 7, townHall: 5 },
  // What a city's Beacon Tower shows of an incoming army, by level (the wiki's table): its purpose, arrival time,
  // lord, starting point, kinds of troops, roughly how many (the scouting words), exactly how many, and its hero.
  beacon: { purpose: 2, arrival: 3, lord: 4, origin: 5, kinds: 6, rough: 7, exact: 8, hero: 9 },
  // Mail: each box keeps this many mails, and system mails come from this sender.
  mail: { maxPerBox: 300, systemSender: 'System' },
  // Prestige for what is built, researched, trained and fortified: this much per resource spent (gold
  // included), credited when it finishes. UNVERIFIED: the client has no prestige values. 0.01 means 100
  // prestige per 10,000 resources; Knight needs 1,000 prestige, Prinzessin 256,000.
  // byTownHalls: divide it by all the lord's Town Hall levels together (the wiki; false: don't).
  prestige: { perResource: 0.01, byTownHalls: true },
  // Prestige from won attacks on NPC cities, Historic Cities and valleys (armies.battlePrestige), my fit to Fox's
  // 27 live attacks on an NPC 8 and the Evony Advanced Guide: what was killed is worth (as for hero experience)
  // x what the defenders were worth / what the attacking army was worth (capped at maxRatio) x factor, divided by
  // all the lord's Town Hall levels. So fewer troops sent earn more, and a lord with few Town Hall levels far more.
  // losses: a lost battle costs the prestige the lost troops earned when trained (the wiki; live). Off in Age of
  // War (Fox, Nov 24 2026: "you can lose honor. You can't lose prestige. They should both be uncapped numbers").
  battlePrestige: { enabled: true, factor: 0.01477, maxRatio: 10, losses: false },
  // Treasure from won battles: Fox's drop table (Oct 29 2026). Each item is rolled on its own, so one battle can
  // turn up several, and only when the attacker won and killed at least minKillShare of the place's full troops (an
  // NPC city's, Historic City's or valley's full garrison, a lord's troops in the battle): the waves that wear down a
  // city already emptied of troops find nothing. Chances in %: valley by level 1-10 (a flat counts as a valley), npc
  // by level 1-10, historic by the Historic City's level (12, 14, 16, 18), pvp a battle against a lord's city.
  // The achievements' treasure bonus raises them all (x (1 + bonus / 100)).
  // (1.11.5 halved the valleys' chances and doubled the Taurus Amulet's; 1.11.7 put them back: Fox, Dec 7 2026, "The
  // players responded very negatively to the valley and amulet changes, let's revert those".)
  // These are the original servers' rates (Fox: his account on CC2, one of the first servers, holds tens of
  // thousands of items from farming valleys and NPCs). Newer servers cut them drastically: on NA62, 6,617 valleys
  // won at levels 1-3 and 6 gave one item, a Thoroughbred, and no medals (Fox's recordings, Nov 2026). This server
  // keeps the original rates (Fox).
  // Battles between lords (1.34.0; Fox, Dec 28 2026: "All that matters is value of troops killed"): each side, win
  // or lose, at a lord's city or at a valley a lord's troops are stationed in, gets a roll at every item's pvp chance
  // for each full pvpPer of what it destroyed, valued at what it cost to train (food, lumber, stone and iron; troops
  // and wall defenses, the wounded counted with the dead). Before, a won attack on a lord's city that killed
  // minKillShare of his troops rolled once. The drop table page doesn't show pvpPer (Fox: "Players would need to
  // figure that part out by experimentation").
  battleDrops: { enabled: true, minKillShare: 0.1, pvpPer: 20000000, items: {
    'hero.loyalty.1': { valley: [5, 10], npc: [10, 20] },                                                      // Cross Medal
    'hero.loyalty.2': { valley: [5, 10, 15], npc: [10, 20, 30] },                                              // Rose Medal
    'hero.loyalty.3': { valley: [0, 5, 10, 15], npc: [0, 10, 20, 30] },                                        // Lion Medal
    'hero.loyalty.4': { valley: [0, 0, 5, 10, 15, 20], npc: [0, 0, 10, 20, 30, 40] },                          // Honor Medal
    'hero.loyalty.5': { valley: [0, 0, 0, 5, 10, 15, 20, 25, 30, 30], npc: [0, 0, 0, 10, 20, 30, 40, 50, 50, 50] },   // Courage Medal
    'hero.loyalty.6': { valley: [0, 0, 0, 0, 5, 10, 15, 20, 25, 30], npc: [0, 0, 0, 0, 10, 20, 30, 40, 50, 50] },     // Wisdom Medal
    'hero.loyalty.7': { valley: [0, 0, 0, 0, 0, 5, 10, 15, 20, 25], npc: [0, 0, 0, 0, 0, 10, 20, 30, 40, 50] },       // Freedom Medal
    // (Fox, Dec 3 2026: Justice Medals from NPC 7 at 5%, 10%, 15%, 20% (were 5% and 10% at 9 and 10 only), Nation
    // Medals at NPC 9 and 10 doubled, The Lost Armor Script at NPC 7-10 doubled)
    'hero.loyalty.8': { npc: [0, 0, 0, 0, 0, 0, 5, 10, 15, 20], historic: { 12: 15, 14: 20, 16: 25, 18: 30 } },       // Justice Medal
    'hero.loyalty.9': { npc: [0, 0, 0, 0, 0, 0, 0, 0, 10, 20], historic: { 12: 15, 14: 20, 16: 25, 18: 30 } },        // Nation Medal
    'equipment.tech.upgrade.1': { valley: [2, 4, 6, 8, 10, 12, 14, 16, 18, 20] },                              // Iron Ore
    'equipment.tech.upgrade.2': { valley: [2, 4, 6, 8, 10, 12, 14, 16, 18, 20] },                              // Wood
    'equipment.tech.upgrade.3': { valley: [2, 4, 6, 8, 10, 12, 14, 16, 18, 20] },                              // Crude Gemstone
    'equipment.tech.upgrade.5': { valley: [2, 4, 6, 8, 10, 12, 14, 16, 18, 20] },                              // Fabric
    'equipment.tech.upgrade.4': { valley: [2, 4, 6, 8, 10, 12, 14, 16, 18, 20] },                              // Thoroughbred
    // (gems only from NPC cities: Fox, Dec 7 2026, "are valleys dropping gems? only npc cities should be dropping gems
    // based on our drop table"; Delicate gems came from valleys too, 2% to 20%, before 1.11.4)
    'enhanced.star.1': { npc: [6, 12, 18, 24, 30, 36, 42, 48, 54, 60] },                                        // Delicate gem
    'enhanced.star.2': { npc: [3, 6, 9, 12, 15, 18, 21, 24, 27, 30] },                                         // Flawless gem
    'equipment.tech.upgrade.book1': { npc: [0, 0, 0, 0, 0, 10, 30, 40, 50, 60], historic: { 12: 35, 14: 40, 16: 45, 18: 50 } },   // The Lost Armor Script
    'consume.blueprint.1': { npc: [0, 0, 0, 0, 0, 0, 0, 0, 0, 20], historic: { 12: 25, 14: 30, 16: 35, 18: 40 } },               // Michelangelo's Script
    'player.box.gambling.3': { pvp: 10 },                                                                      // Aries Amulet
    'player.more.castle.1.a': { pvp: 5 },                                                                      // Adv City Teleporter
    'player.more.castle.1.c': { pvp: 5 },                                                                      // War Teleporter
    'player.box.present.money.300': { pvp: 1 },                                                                // Stygandr's Tools of the Destroyer
    // The amulets with their own prizes (rules.amulets; Fox, Nov 29 2026). valleyTypes: only valleys of these kinds
    // (forest, desert, hill, swamp, grassland, lake, flat); without it, any valley (a flat too). oneOf: of the items
    // sharing a name here, a battle finds one at most: each is rolled on its own, and when more than one turns up,
    // one of them, at random, is kept.
    // Each valley drops the amulets of the resources it gives (rules.valleys.bonus): a Grassland Virgo (food) and Leo
    // (stone), a Swamp Cancer (lumber) and Gemini (iron), one of the two at a time; Aquarius (any resource) alongside
    // (Fox, Dec 3 2026: "Adjust the amulets that grassland and swamp give to their appropriate resources, but limit them
    // to only drop 1 at a time"). Before: Virgo at lakes, grasslands and swamps.
    'player.box.gambling.1': { valley: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100] },                            // Aquarius Amulet: any valley
    'player.box.gambling.8': { valley: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100], valleyTypes: ['lake', 'grassland'], oneOf: 'valleyAmulet' },   // Virgo Amulet
    'player.box.gambling.6': { valley: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100], valleyTypes: ['forest', 'swamp'], oneOf: 'valleyAmulet' },    // Cancer Amulet
    'player.box.gambling.7': { valley: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100], valleyTypes: ['desert', 'grassland'], oneOf: 'valleyAmulet' }, // Leo Amulet
    'player.box.gambling.5': { valley: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100], valleyTypes: ['hill', 'swamp'], oneOf: 'valleyAmulet' },      // Gemini Amulet
    // Taurus Amulet: NPC cities of every level (Fox, Dec 7 2026: "NPC city farming might need to be buffed, it should
    // give more resources on average than valley farming"; "Farming NPC cities should on average be 50-75% better than
    // valley"; 5% to 30% at NPC 5 to 10 before 1.11.8). The chances make a won NPC city's Taurus (175,000 on average)
    // worth about 1.6 to 1.7 times the amulets of a valley of the same level (all seven kinds, flats too, on average;
    // 1.46 to 1.57 times the six that give resources), level 10 at 100% a little under (1.57). The city's stores
    // come on top.
    'player.box.gambling.4': { npc: [12, 24, 36, 47, 58, 68, 79, 88, 98, 100] },
    'player.box.gambling.2': { npc: [0, 0, 0, 0, 5, 10, 15, 20, 25, 30] },                                     // Pisces Amulet: NPC cities 5+
  } },
  // Hero gear research in the Workshop, minutes of game time for levels 1-10. UNVERIFIED: the client has
  // no times for these.
  // heroLevelsPerLevel: a hero wears gear up to one level per this many hero levels (Evony Advanced Guide, "Hero
  // Gear"; checked live by Fox), so a level 35 hero wears level 3 gear even when the Workshop has level 10, with
  // at most 9 stars (a level's stars: level + 6). 0 turns the limit off.
  // Server-wide [System] lines (chat for everyone online, and the Newsboard; Fox, Nov 25 2026: "when declaring war on
  // an alliance you dont see a notification in world chat/system for the entire server to see. The server should also
  // see historic city captures"): an alliance setting another hostile, a Historic City taken (from the NPCs or a lord).
  // Announcements to everyone online and on the Newsboard: an alliance declaring war, a Historic City taken, a lord's
  // city taken by another lord (Fox, Dec 12 2026), and an amulet's jackpot (amuletJackpot: the amulets announced, each
  // 0 for any jackpot or the rarest it must be, 1 in how many of its table's spins; the Aries Amulet's jackpot is the
  // wheel's grand place, about 1 spin in 128; 100 would leave out the General and Support Items tables' top prizes).
  announce: { allianceWar: true, historicCity: true, playerCity: true, amuletJackpot: { 'player.box.gambling.3': 0 } },
  // An alliance's War Reports (Military Situation) are its own record, kept keepDays days and at most maxPages pages
  // of pageSize, whichever ends first (Fox, Nov 28 2026: 30 days or 300 pages).
  allianceWarReports: { keepDays: 30, maxPages: 300, pageSize: 10 },
  // Accounts (security.js; Fox, Nov 27 2026: no alt accounts, and an admin page to investigate and punish):
  // oneAccountPerBrowser: a browser that already has an account can't sign up another (the admin can allow one);
  // signupsPerDay: sign-ups an address may make a day; failsPer15Min: wrong passwords an address, or an account, may
  // have in 15 minutes before sign-ins stop for the rest of them (0 turns either off); linkDays: accounts that used
  // the same address within this many days are linked on the admin page; auditMax: admin actions kept.
  // autoBan (Nov 28 2026, security.guessed): a network trying unknownNames account names that don't exist within
  // `minutes` is banned for `days` (0: for good), with the accounts made from it in the last accountsHours;
  // unknownNames 0 turns it off. (Limits and bans count an IPv6 address as its /64.)
  security: { oneAccountPerBrowser: true, signupsPerDay: 3, failsPer15Min: 10, linkDays: 30, auditMax: 5000,
    autoBan: { unknownNames: 5, minutes: 15, days: 7, accountsHours: 24 },
    // probeBan (Nov 28 2026, security.probe): a message with a testing service's address in it (a scanner's probe, as
    // https://<random>.oast.me in world chat) bans the sender's network for networkDays (0: for good), and his
    // browser and account for good.
    probeBan: { networkDays: 30 },
    // Tor (Nov 28 2026, tor.js): 'all' (no sign-ups or sign-ins through Tor), 'signup' (only sign-ups), false (off).
    blockTor: 'all',
    // Throwaway e-mail services (Nov 28 2026, security.emailBlocked): no sign-up with an address at one of these or a
    // domain under it. To add more, put them in moreBlockedEmailDomains in data/rules.json (this list stays).
    // (grokbot.com: Grok's AI agent's addresses, mail.grokbot.com; Fox, Nov 28 2026: "looks like we have a new bot")
    blockedEmailDomains: ['agentmail.to', 'grokbot.com', 'mailinator.com', 'guerrillamail.com', 'guerrillamail.net', 'guerrillamail.org',
      'guerrillamail.de', 'guerrillamailblock.com', 'sharklasers.com', 'grr.la', 'pokemail.net', 'spam4.me', '10minutemail.com',
      '10minutemail.net', 'temp-mail.org', 'temp-mail.io', 'tempmail.com', 'tempmail.dev', 'tempmailo.com', 'tmpmail.org',
      'tmpmail.net', 'tempail.com', 'yopmail.com', 'yopmail.net', 'yopmail.fr', 'trashmail.com', 'trashmail.de', 'getnada.com',
      'nada.email', 'dispostable.com', 'maildrop.cc', 'mailsac.com', 'mohmal.com', 'emailondeck.com', 'fakeinbox.com',
      'throwawaymail.com', 'mintemail.com', 'tempr.email', 'discard.email', 'mail.tm', 'mail.gw', 'emltmp.com',
      'inboxkitten.com', '1secmail.com', '1secmail.net', '1secmail.org', 'burnermail.io', 'mytemp.email', 'tempinbox.com',
      'moakt.com', 'mailnesia.com', 'mailcatch.com', 'harakirimail.com', 'mailpoof.com', 'spamgourmet.com'],
    moreBlockedEmailDomains: [],
    // VPN sign-ups (1.39.0, vpn.js; Fox, Dec 31 2026: 15 alts made through a VPN, "Flag VPN sign-ups"): 'flag' marks an
    // account made from a VPN or hosting network on the admin page, 'block' also refuses the sign-up, false is off.
    vpnSignups: 'flag',
    // The "I'm not an alt" check (1.39.0, security.altCheck; Fox, Dec 31 2026: "If an account is less than 24 hours old,
    // they should get a popup when sending gold saying this activity is associated with alts and could result in
    // banning or account reset. Then they have to check a box to say "i'm not an alt""): an account under `hours` old
    // that sends gold to another lord (a transport or a market trade paid in gold) is asked first; each yes is in the
    // activity log. Gold between older lords isn't asked about (Fox: "Players in alliances are giving each other gold
    // for free to help with building, and this is fine. Its just not ok to use alts for it.").
    altCheck: { hours: 24 },
    // The server rules at sign-up (1.40.0, game.serverRules; Fox, Dec 31 2026: "a popup with the rules and link to the
    // discord whenever someone makes a new account. They have to agree to the rules to make the account"): false
    // makes accounts without them. rulesDiscord: the box's Discord link ('' uses the banner's when it's Discord's).
    signupRules: true, rulesDiscord: '' },
  // Automatic backups (backups.js; Fox, Nov 28 2026: "backup every 3 hours, and save 3 days of backups"): a copy of
  // the world in data/backups every everyHours, those older than keepDays deleted. everyHours 0 turns them off.
  backups: { everyHours: 3, keepDays: 3 },
  // announceStar: a lord raising gear to this many stars or more is announced to everyone online and on the Newsboard
  // (Fox, Nov 25 2026: "a system message viewable to everyone logged in whenever a player gets a star level to level 11
  // or higher on gear"); 0 announces nothing.
  // instantResearch (Age of War, Fox, Nov 25 2026: "gear should research instantly"): a gear level is done the moment
  // its research starts (materials and buildings still needed); false: researchMinutes, live-like.
  // starRates (Fox, Dec 7 2026, his own table for the 9th to the 15th stars): the chance (%) of each star from 8 (the
  // 9th) up, by gem kind, for 1, 2, 3 and 4 gems; stars it doesn't name are live's (base + 10 a Delicate, 15 a
  // Flawless gem). 4 Flawless: 75, 70, 65, 60, 55, 55, 55; 4 Delicate: 55, 50, 45, 40, 35, 35, 35. Fox left out 1
  // Delicate at 13 and 14 stars and 1 Flawless at 14: as the star before (5% and 10%). It replaces starBoost (Nov 25
  // 2026: from 11 stars up 1.33 x live's) and its factors (Dec 7 2026, 1.11.3: the 10th and 11th lifted), which still
  // work for a star the table leaves out. The client's star window shows the same (patch-star-table.py: change them
  // together).
  // keepStars: researching the next gear level keeps the stars (Fox, Dec 1 2026: "when a player levels up a piece of hero
  // equipment, that the star level does not drop by 1. This is a retail behavior, but I don't want it on our server");
  // false: live's drop of one star (equipment.completeDue).
  gear: { keepStars: true, starBoost: null,
    starRates: {
      delicate: { 8: [25, 35, 45, 55], 9: [20, 30, 40, 50], 10: [15, 25, 35, 45], 11: [10, 20, 30, 40], 12: [5, 15, 25, 35], 13: [5, 15, 25, 35], 14: [5, 15, 25, 35] },
      flawless: { 8: [30, 45, 60, 75], 9: [25, 40, 55, 70], 10: [20, 35, 50, 65], 11: [15, 30, 45, 60], 12: [10, 25, 40, 55], 13: [10, 25, 40, 55], 14: [10, 25, 40, 55] } }, instantResearch: true, researchMinutes: [5, 15, 30, 60, 120, 240, 480, 720, 1080, 1440], heroLevelsPerLevel: 10, announceStar: 11 },
  // Wheel of Fortune (Amulets). The board has 24 prizes, as on the live game; one is the grand prize (kind 1).
  // Like the live boards (Fox's screenshots), it mixes items with 1,000,000 of a resource (`resources`),
  // 10, 30 or 100 cents (`cents`) and gear materials by 5 (`materials`). Which prizes and how often each
  // is won are UNVERIFIED (itemUse.js PRIZES and TIER_ODDS).
  // exclude: prizes the wheel leaves out (Fox, Nov 29 2026: "Remove the bronze key from the Aries amulet loot table").
  wheel: { slots: 24, resources: 1000000, cents: [10, 30, 100], materials: 5, exclude: ['consume.key.1'] },
  // Amulets with their own prizes (Fox, Nov 29 2026: "All of these amulets function the same as the aries amulet, but
  // with different drop tables"): each spins the Wheel of Fortune, whose board shows only its prizes, and lands on one
  // of them, each as likely as the others. res: the resources it can give (paid to the city, as the wheel's are) in one
  // of `amounts`; items: the items it can give, one at a time, and weights: how likely each is (out of their sum; equal
  // without). Where they're found: rules.battleDrops. tables: prize tables (the Aries Amulet, below). An amulet not
  // named here spins the shared wheel (itemUse.js PRIZES).
  // (Aquarius and Taurus, the amulets of any resource, give gold too: Fox, Nov 29 2026)
  // (the amulets found at valleys, Virgo, Cancer, Leo, Gemini and Aquarius, give 4 times what they did, 20,000 to
  // 100,000: Fox, Dec 1 2026: "4x the amount of each resource on the loot table for the resource amulets obtained from
  // valleys")
  // jackpot (the resource amulets: Fox, Dec 4 2026: "add a jackpot to each resource amulet that is only 1 resource
  // higher, but has a 50% less chance than current. I feel like 1/2 the jackpot popups would be good"): a prize of
  // `more` above the top amount (100,001), taking `share` of the top amount's chance (half: 100,000 and 100,001 at 10%
  // each, the rest 20% as before). It holds the wheel's top place, and only it offers a gift link (the top amount did,
  // each time). share 0.2 (Fox, Dec 7 2026: "the resource amulets still produces too many Facebook links. Reduce them
  // by 60%"): the jackpot 4% (Taurus 5%), the top amount 16% (20%); 0.5 before.
  amulets: {
    // (1.11.5's prize tables for these six, 25,000 to 100,000 and gold only as a jackpot, were undone in 1.11.7: Fox,
    // Dec 7 2026, "The players responded very negatively to the valley and amulet changes". itemUse still reads a
    // prizes table: [{ count, pct, res?, jackpot? }].)
    'player.box.gambling.8': { res: ['food'], amounts: [20000, 40000, 60000, 80000, 100000], jackpot: { more: 1, share: 0.2 } },                              // Virgo Amulet
    'player.box.gambling.6': { res: ['wood'], amounts: [20000, 40000, 60000, 80000, 100000], jackpot: { more: 1, share: 0.2 } },                              // Cancer Amulet
    'player.box.gambling.7': { res: ['stone'], amounts: [20000, 40000, 60000, 80000, 100000], jackpot: { more: 1, share: 0.2 } },                             // Leo Amulet
    'player.box.gambling.5': { res: ['iron'], amounts: [20000, 40000, 60000, 80000, 100000], jackpot: { more: 1, share: 0.2 } },                              // Gemini Amulet
    'player.box.gambling.1': { res: ['food', 'wood', 'stone', 'iron', 'gold'], amounts: [20000, 40000, 60000, 80000, 100000], jackpot: { more: 1, share: 0.2 } },   // Aquarius Amulet
    'player.box.gambling.4': { res: ['food', 'wood', 'stone', 'iron', 'gold'], amounts: [100000, 150000, 200000, 250000], jackpot: { more: 1, share: 0.2 } },     // Taurus Amulet
    // Pisces Amulet: Guidelines, by weight (weights: out of their sum; Fox, Nov 30 2026: "Beginner guidelines most of
    // the time. 8/10, Primary guidelines sometimes. 2/10, Intermediate guidelines uncommon. 1/10, Senior guidelines rare
    // 1/20. Master guidelines should be very rare 1/100. Ultimate guidelines should be the 1/1000 jackpot"). Those add up
    // to more than 1, so the rare ones keep their odds (10%, 5%, 1%, 0.1%) and Beginner and Primary share the rest 8 to
    // 2 (67.12% and 16.78%).
    'player.box.gambling.2': { items: ['consume.2.a', 'consume.2.b', 'consume.2.b.1', 'consume.2.c', 'consume.2.c.1', 'consume.2.d'], weights: [6712, 1678, 1000, 500, 100, 10] },
    // Aries Amulet (Fox, Dec 1 2026: "When a player open an aries amulet they will have an even chance to roll one of the
    // following loot tables"; "the rough rate I am looking for"): one of six tables, each as likely but Resources, twice
    // as likely (a table's weight), and the wheel shows
    // that table's prizes. In it, each prize is [item, count, N] for Fox's "1 in N": its weight is 1/N, out of the
    // table's sum, so a 1 in 25 prize turns up a 25th as often as a 1 in 1 prize (itemUse.amuletSpin). An item
    // given as resources ([food, wood, ...]) is that amount of one of them, each as likely (paid to the city, as
    // the wheel's resources are). An amulet may set watchSeconds: no Fast Open, and the server takes one at a time, this
    // long apart at least (the wheel's spin takes about 5 seconds; the prize is paid when it starts, so closing the
    // window keeps it). The Aries Amulet had 4 (Fox, Dec 1 2026: "They must watch the amulet spin"), then none: "enable
    // fast spin for the aries amulets".
    'player.box.gambling.3': { tables: [
      { name: 'Troop Banners', prizes: [['player.box.troop.a', 1, 1], ['player.box.troop.b', 1, 25], ['player.box.troop.c', 1, 50],
        ['player.box.troop.d', 1, 100], ['player.grank.batteringRam.a', 1, 500], ['player.grank.catapult.a', 1, 1000]] },
      // (weight: how often the table comes up next to the others, 1 when not given: Fox, Dec 1 2026: "make the resource
      // loot table 2x as likely to be spun as the others")
      { name: 'Resources', weight: 2, prizes: [[['food', 'wood', 'stone', 'iron'], 1000000, 1], [['food', 'wood', 'stone', 'iron'], 2500000, 20],
        [['food', 'wood', 'stone', 'iron'], 5000000, 50], [['food', 'wood', 'stone', 'iron'], 10000000, 100], [['gold'], 10000000, 500]] },
      { name: 'Speed Ups', prizes: [['consume.2.a', 1, 1], ['consume.2.b', 1, 5], ['consume.2.b.1', 1, 10], ['consume.2.c', 1, 20],
        ['consume.2.c.1', 1, 50], ['consume.2.d', 1, 100], ['player.speedup.1', 1, 500]] },
      { name: 'Hero Items', prizes: [['player.experience.1.a', 1, 1], ['player.experience.1.b', 1, 2], ['player.experience.1.c', 1, 10],
        ['enhanced.star.1', 100, 20], ['enhanced.star.2', 50, 20], ['player.box.hero.c', 1, 5], ['player.box.hero.d', 1, 10],
        ['player.box.hero.e', 1, 50], ['player.box.hero.f', 1, 100], ['hero.intelligence.1', 1, 20], ['hero.management.1', 1, 20], ['hero.power.1', 1, 20]] },
      { name: 'General Items', prizes: [['consume.blueprint.1', 1, 5], ['equipment.tech.upgrade.book1', 1, 5], ['consume.move.1', 1, 1],
        ['player.heart.1.a', 1, 10], ['player.more.castle.1.a', 1, 20], ['player.more.castle.1.c', 1, 20], ['player.peace.1', 1, 5],
        ['player.pop.1.a', 1, 5], ['player.queue.building.luban', 1, 20], ['player.box.special.1', 1, 5], ['player.box.special.2', 1, 10],
        ['player.box.special.3', 1, 20], ['player.box.equipment.tech.1', 1, 3], ['player.box.equipment.tech.2', 1, 3],
        ['player.box.equipment.tech.3', 1, 3], ['player.box.equipment.tech.4', 1, 3], ['player.box.equipment.tech.5', 1, 3]] },
      { name: 'Support Items', prizes: [['player.troop.1.a', 1, 5], ['player.relive.1', 1, 10], ['player.defendinc.1.b', 1, 10],
        ['player.defendinc.1', 1, 3], ['player.attackinc.1.b', 1, 10], ['player.attackinc.1', 1, 3], ['player.resinc.1', 1, 3],
        ['player.resinc.1.b', 1, 6], ['player.resinc.2', 1, 3], ['player.resinc.2.b', 1, 6], ['player.resinc.3', 1, 3],
        ['player.resinc.3.b', 1, 6], ['player.resinc.4', 1, 3], ['player.resinc.4.b', 1, 6]] },
    ] },
  },

  // World map
  zones: ['FRIESLAND', 'SAXONY', 'NORTH MARCH', 'BOHEMIA', 'LOWER LORRAINE', 'FRANCONIA', 'THURINGIA', 'MORAVIA',
          'UPPER LORRAINE', 'SWABIA', 'BAVARIA', 'CARINTHIA', 'BURGUNDY', 'LOMBARDY', 'TUSCANY', 'ROMAGNA'],
  npcOwner: 'Barbarians',
};

function merge(a, b){
  if (Array.isArray(b) || typeof b !== 'object' || b === null) return b;
  const o = { ...a };
  for (const k of Object.keys(b)) o[k] = (a && typeof a[k] === 'object' && !Array.isArray(a[k])) ? merge(a[k], b[k]) : b[k];
  return o;
}

// The rules: DEFAULTS, then the mod's own (src/data/mod-rules.json, which only the mod branch has), then the
// server's data/rules.json.
function loadRules(dataDir, log){
  let rules = DEFAULTS;
  const mod = path.join(__dirname, 'data', 'mod-rules.json');
  // (EVONY_FAITHFUL=1: without them, as the tests run, so the faithful game is what they check on either branch.)
  if (fs.existsSync(mod) && process.env.EVONY_FAITHFUL !== '1'){
    try { rules = merge(rules, JSON.parse(fs.readFileSync(mod, 'utf8'))); }
    catch (e){ log.warn(`Ignoring src/data/mod-rules.json: ${e.message}`); }
  }
  const file = path.join(dataDir, 'rules.json');
  if (!fs.existsSync(file)) return rules;
  try { return merge(rules, JSON.parse(fs.readFileSync(file, 'utf8'))); }
  catch (e){ log.warn(`Ignoring data/rules.json: ${e.message}`); return rules; }
}

module.exports = { loadRules, DEFAULTS };
