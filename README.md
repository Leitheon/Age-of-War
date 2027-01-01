# Age of War

A small, self-hosted game server for the community that played the Evony Age II fan remake. The web client
(React, in `server/public/`) is the one the community already plays; the server is a fork of the Evony Age II
local server, with what this client adds on top: password accounts, a seeded world map, a gold shop, a pooled
state heartbeat, and its automation and market features.

## Folders

- `server/` — the game server (Node.js 18 or later, no packages to install).
  - `public/` — the web client: `index.html`, `assets/` (the built JavaScript and stylesheet), `sw.js`.
  - `src/` — the server. `src/game/handlers/` answers the client's commands; `auth.js`, `webmap.js`, `webstate.js`
    and `webshop.js` are this client's own.
  - `art/` — **not in git**: the game's pictures and fonts (`flash/`, `tiles/`, `_uiassets/`, `heroes/`, `fonts/`,
    `mapTile.jpg`, and `login-map.jpg`, the sign-in page's background: the game's map round Atlantis).
  - `tools/login-page/` — the sign-in page's look: `build.py` writes `login.css`, the fonts (Cinzel and Alegreya Sans,
    SIL Open Font License) and a drawn map (shown when `art/login-map.jpg` is missing) into `public/assets/`.
  - `client/` — **not in git**: `EvonyClient1921.swf`, which the server reads the game's data from (buildings,
    troops, research, items, quests).
  - `data/` — **not in git**: the world (`world.json`), the log, and `rules.json` if you change any rules.
  - `cache/` — **not in git**: Evony art fetched on demand from the Evony image server.

## Setting up

1. Install Node.js (the LTS version from nodejs.org).
2. Put `EvonyClient1921.swf` in `server/client/`.
3. Put the art folders in `server/art/`.
4. Optional: copy the `cache` folder from the Evony local server into `server/` too. It has the Evony pictures
   the art folders are missing (troop icons, tab icons), which the server otherwise fetches as they're needed.
5. Run `server/start.bat` (or `node src/server.js` in `server/`). Players open `http://<your address>:8090/`.

The first start writes `server/config.json` with a random admin password.

## Settings (`server/config.json`)

- `httpPort` — the port players connect to (8090).
- `publicUrl` — the address players use, e.g. `http://203.0.113.5:8090` or a tunnel's address. Password reset
  links are made with it.
- `welcomeText`, `welcomeLink` — the line across the top of the game screen, and a link after it, until the admin
  page's Banner box sets them. Left out, they're "Welcome to Age of War! Join us on Discord: " and the server's
  Discord invite; `""` turns the link off.
- `adminPassword` — the admin page's password (user name `admin`).
- `assetCdn` — where Evony art the art folders don't have comes from.
- `turnstile` — `{ "siteKey": "...", "secretKey": "..." }` from a Cloudflare Turnstile widget made for the game's
  hostname: the sign-up form then shows Cloudflare's "verify you are human" check, and the server asks Cloudflare
  whether it was passed before making the account. Left out (or with one key missing), sign-up is as before.

Game rules (speeds, prices, limits) are in `server/src/rules.js`; put the ones you change in
`server/data/rules.json`, which is merged over them.

## Admin

`http://<address>:8090/admin`, user `admin`, the password from `config.json`:

- every account, with its lord, e-mail, and when it was made and last signed in;
- **Reset link**: a one-day link that lets the player choose a new password (a local server sends no e-mail, so
  pass it on yourself). A player who uses "Forgot password?" gets one written in the server window too;
- **Close** / **Reopen** an account;
- **Debug tools** for a lord: resources and troops (up to 2,145,000,000 at a time), items, research, gear, gift packages, the news ticker. The coins section is hidden for now
  (`debugCoins` in `data/rules.json` brings it back).

## Letting other people in

**`server/docs/HOSTING.md`** walks through putting it on playageofwar.com: a Cloudflare Tunnel from this PC (HTTPS,
no router changes), and `install-autostart.bat` so the server starts with the PC and restarts if it stops.

In short:

Players need to reach `httpPort` (8090) on the PC running the server. Two ways:

- **Port forwarding**: forward TCP 8090 on your router to this PC, allow it through the Windows firewall, and set
  `publicUrl` to `http://<your public IP>:8090`. Simple, but it's plain HTTP: passwords (and the admin password)
  cross the internet unencrypted.
- **A tunnel with HTTPS** (Cloudflare Tunnel, playit.gg, ngrok...): it gives you an `https://` address that forwards
  to `http://localhost:8090`. Set `publicUrl` to that address. The client switches to a secure WebSocket by itself,
  and browsers also keep the game's art cached between visits (the service worker only runs on HTTPS).

## What the server does

Everything the client asks for has a handler. On top of the Evony server's game (buildings, research, troops,
heroes, marches and battles, valleys, NPC and Historic Cities, colonies, alliances, quests, mail, items):

- **Coordinated Attacks**: per-level attack presets for valleys and NPC cities; while on, every free army slot sends
  the preset with a free hero at the nearest target of a ticked level (and allowed valley type), all at once. Each
  city's **Waves per valley** (1 to its Rally Spot's armies, at most 10; 1 unless chosen) is how many of its armies
  may be at one valley at a time, so a high setting keeps hitting the nearest valley; each wave fights it full again.
  An NPC city takes one of the lord's armies at a time, so the waves go round the nearest ones. Settings:
  `rules.automation` (`radius`, `tickMs`: how often it looks, `dropShare`: the share of treasure it finds, 0.5).
- **Troop Goals**: 20 priority batches of troop targets, trained automatically across the city's Barracks.
- **The market**: lords' resource offers, filled piece by piece; deliveries take `rules.webMarket.deliveryMinutes`
  (30), or none with a Merchant Fleet. A city has one open offer per Marketplace level.
- **The shop** (tabs Items, Speed Up, Produce, Chests, Stratagems, Materials): items for gold from all of a lord's cities, account-bound gold first; price = the item's coin price
  times `rules.webShop.goldPerCoin` (10,000).
- **No cents** (`rules.noCents`): whatever gave cents (quests, chests, the Amulet wheel) gives their worth in gold at
  the shop's rate, and whatever cost cents (Enquire Details, a Hero Hunting or a Bernini's Hammer bought on the spot)
  costs gold.
- **Heroes** level up by themselves once they have the experience, with their attribute points
  (`rules.heroAutoLevel`), and the **Inn** puts a new hero in a hired one's place at once (`rules.innRestock`).
- **Inn refresh for gold** (`rules.innRefreshGold`): refreshing the Inn without a Hero Hunting costs 1,000 gold
  (0: the Hero Hunting's shop price), and the Inn's dialog says so.
- **Helm heroes**: the attribute a helm promises (Plate Helm of Lancelot 70-80, Holy Helm of Mars 81-90, Crystal of
  Attunement 101-110, Ardee's Sigil 115-125) is the hero's base stat; his level's points are in the other two.
- **Phone layout's resources**: the lord panel on a phone shows the city's food, lumber, stone, iron and gold (it
  showed 0 for each).
- **Buff bar**: every bonus a lord has shows as an icon with its time left: a new lord's two builders for his first
  72 hours, the achievements' bonuses (with what each does, no countdown), Beginner's Protection with when it runs out
  (and that a level 5 Town Hall ends it), and a Dream Truce's window as a truce. Lasting bonuses and hunger show no
  countdown.
- **Quests the web client completes**: One click change (One Click Change in the hero window), Items Purchase (the
  web shop) and Folk Hearsay (opening it: the web client has no task to accept there) are done by what the web
  client sends.
- **Every quest offered can be finished**: trading in the web market completes Sell Resources (giving food, lumber,
  stone or iron) and Buy Resources (getting one). Member Enrichment is offered only up to the alliance member cap
  (`rules.alliances.memberCap`). The uprising and commission quests are off, since the web client has no screens for
  those (`rules.quests.systems`: true offers them again).
- **Statistics** has no World Boss Rank tab (there's no world boss).
- **Stratagems in the web client**: a lord's city window has a Stratagem button (another lord's city: under Scout and
  Champions; your own: under Enter). It lists the stratagems that work there with what each does, how many you hold
  or what one costs (its worth in gold without cents), how long one still runs on your city or when it can be used on
  that city again, and a Use button. The Stratagem quests are offered again.
- **Restart lord and Delete account** (the admin page, an account's page): Restart lord removes the lord (his cities
  become barbarian cities, as abandoned ones do; his armies, alliance place, wars and market offers go; allied troops
  with him go home) and keeps the account, whose next sign-in founds a new lord (a mute or freeze and the gifts he had
  carry over). Delete account does that and removes the account, its sign-ins and the note on it, so the name and
  e-mail can sign up again; it needs the name typed and refuses a banned account. Both are in the audit log.
- **Hero Enhancement Materials Package**: gives a Thoroughbred, 4 Delicate gems, 8 Iron Ore, 2 Wood, 8 Fabric, 4
  Flawless gems and 3 Crude Gemstones (it gave an Amulet prize), and every new lord starts with one beside the Newbies
  Package and the Package for Lords.
- **E-mail domains**: Grok Bot's addresses (grokbot.com) can't sign up, and banning every account at a domain on the
  Bans tab also refuses new sign-ups from it (and its subdomains) until the tab lets them in again.
- **Barbarian city drops, Dec 3 2026** (`rules.battleDrops`; 1.7.8, Fox): Justice Medals from NPC 7 up, at 5%, 10%,
  15% and 20% (were 5% and 10% at NPC 9 and 10 only); Nation Medals at NPC 9 and 10 doubled (10% and 20%); The Lost
  Armor Script at NPC 7-10 doubled (30%, 40%, 50%, 60%). Historic Cities are as before.
- **Zodiac amulets** (`rules.amulets`, `rules.battleDrops`): the Virgo, Cancer, Leo and Gemini Amulets spin the
  Wheel of Fortune for 20,000-100,000 food, lumber, stone or iron (by 20,000; 4 times what they gave before 1.1.2),
  found at the valleys that give that resource (since 1.8.0): Virgo at lakes and grasslands, Cancer at forests and
  swamps, Leo at deserts and grasslands, Gemini at hills and swamps, a Grassland's or Swamp's two one at a time
  (`oneOf`: both are rolled, one is kept); before, Virgo at lakes, grasslands and swamps, Cancer at forests, Leo at
  deserts, Gemini at hills. The Aquarius Amulet for 20,000-100,000 of any of
  the four or gold, at any valley (10% at level
  1 to 100% at 10); the Taurus Amulet for 100,000-250,000 of any of the four or gold and the Pisces Amulet for Beginner to
  Ultimate Guidelines, at NPC cities 5-10 (5% to 30%). Each prize is as likely as the others, except the Pisces
  Amulet's, which go by `weights` (Beginner 67.12%, Primary 16.78%, Intermediate 10%, Senior 5%, Master 1%, Ultimate
  0.1%, the jackpot on the wheel's grand prize tile); their descriptions say so. A drop can be limited to kinds of
  valley (`valleyTypes`).
- **Wheel of Fortune**: the shared wheel has no Bronze Key (`rules.wheel.exclude`), and every board fills the
  client's 24 places exactly (it left four blank, and a prize won could be off the board), and its amulet
  picker lists them in two columns that fit the window.
- **Map scanner** (the admin page's Map tab): finds free flats (or any kind of tile, at a level) with tiles of the
  kinds and levels asked for next to them (or within 2 or 3 tiles), today or on any day in the next 10 (free valleys
  and flats go up a level a day together, so it says on which day they match), nearest first from a point, also as a
  spreadsheet. Valleys a lord holds can count or not; a taken tile is never the one found.
- **Hero upkeep** (`rules.heroSalaryPerLevel`): 2 gold an hour per hero level, 90% less than the client's 20, as the
  web client's Inn and hero window show.
- **Holy Water** sells for 100 gold each (`rules.webShop.prices`; it was 200,000).
- **Coordinated Attacks** leave a valley or NPC city they beat with its troops and defenses full again for the next
  wave, as No Capture does; they still take valleys and, at 0 loyalty, NPC cities. Since 1.7.12 an NPC city's goods
  are left as looted, growing back over `rules.npcRecoverHours` as after any attack (Fox, Dec 3 2026: "when
  autofarming NPC cities, the troops should respawn instantly, but the resources should not"), and since 1.7.13 No
  Capture's are too.
- **Giving up a valley** (or a flat) leaves it at full strength at once, not with the garrison the battle that took it
  left.
- **Research in every city**: each city's Academy researches on its own, so cities research different topics at the
  same time (one topic at a time in a city; a topic in one city at a time). What's learnt counts everywhere. The
  Academy lists your other cities' research under Other academy research projects.
- **Troop stats in the web client** match what battles use: Cataphract range 80 and life 1,000, Pikeman range 50,
  Swordsman attack 100, Transporter life 700, defence 60, range 10, Battering Ram defence 160, range 600.
- **Coordinated Attacks presets** are shared by all of a lord's cities ("Attack Presets (all cities)"); each city
  still ticks its own levels, turns itself on or off, chooses its heroes and chooses the valley types it farms (a city
  that hasn't chosen keeps the lord's choice from before).
- **Gift links** (Evony's Facebook gifts, for Discord): a lord's notable moments pop up in the web client as a story
  offered to share (a new title or rank, a city conquered or founded, a level 10 valley taken by his own attack, a
  Farm, Sawmill, Quarry, Ironmine or Marketplace at level 10, a research at 10, a hero at level 25, 50, ..., a captive
  persuaded, an Inn hero with a 70+ attribute or a historic one, the Wheel of Fortune's top prize), as many as happen.
  He picks: Share (5 a day, any kind) gives it a link to copy, No thanks drops it, Later keeps it for its 24 hours.
  The link (`/gift?id=`) shows as a card in Discord; another lord who opens it collects the game's own pack for that
  story (the Facebook food, lumber, stone, iron and troop packs sized by the sharer's title, and nine others; for a new
  title, rank or city, Bonus Reward packs of all five resources, Minor to Major by title: 10 of them at Civilian and
  Knight, 3 from Baronet up) into his items, on the page when signed in or in the game after signing in from it, and
  the sharer gets the gift too when the first lord collects it (with a mail; not one of his day's collections). A link
  gives 10 gifts for 24 hours, a lord collects 10 a day, never his own or from the sharer's network or browser
  (`rules.gifts`). The admin page's Gifts tab makes a link too: any item, any number, for the first lords to open it,
  for up to 90 days (to replace a lost reward or give a prize). A lord's admin page lists his gift links (shared or
  not, his copy, who collected each) and can make his title's or rank's link again, shared and not one of his 5.
- **Items bought as they're used** (the Award Hero window's books and medals, speed-ups, a Merchant Fleet) cost their gold shop price
  from the lord's cities (with `rules.noCents`; they were bought with leftover cents, so free); the window says the
  price, and without the gold, what it costs.
- **Resource field windows** show the field's base production per hour and production cap (what it adds to the
  city's limit, with Stockpile), now and at the next level: "Base production per hour: 1,500 → Lv 6: 2,100 (+600)"
  (`castle.checkOutUpgrade` levelStats); a field at its top level shows its own.
- **Building windows** show what the building's level gives, now and at the next level, the numbers the server
  uses (`buildingstats.js`): Cottage population cap; Inn heroes for hire and their highest level; Marketplace trade
  orders; Relief Station march speed to your cities; Academy highest research level; Feasting Hall heroes kept;
  Embassy allied armies (and alliance size while no member cap holds it lower); Rally Spot armies out and troops per
  army; Beacon Tower what it shows of enemy marches; Town Hall outside plots and highest field level; Walls wall
  space and the defenders' range bonus; the Warehouse window its protected capacity at the next level (it said "max
  level" for every Warehouse). The Barracks only while `rules.trainingSpeedPerBarracksLevel` is set.
- **Wall defenses and troops in training are sped up only by their own item** (1.7.5, Fox, Dec 3 2026: "Walls should
  only be able to be sped up by the Archimedes note, and should not be able to be instantly finished. Similar to how
  troop ques can only be sped up by Napolian's Diary and can't be instantly finished."): Archimedes' Note and
  Napoleon's Diary, 30% of the time left, once a batch as the items say (`items.troopSpeedup`, `fortSpeedup`). No free
  finish under 5 minutes (`rules.freeSpeedupOff`), no Pay with Gold (`rules.webShop.goldFinishOff`), no coins Instant
  Finish and no Guidelines; the speed-up window offers only the item. (1.7.4 had taken only wall defenses' free
  finish away; troops had kept theirs and the Flash client's coins finish.) Buildings and research are as before.
- **Hero stats to 2 decimal places** (web client): base plus gear stars shows as 115.54, not 115.5399999999.
- **Gear keeps its stars when researched** (`rules.gear.keepStars`): the next gear level no longer takes a star off
  (live did); the Stars window's help says so.
- **Aries Amulet prize tables** (`rules.amulets['player.box.gambling.3'].tables`): one of six tables (Troop Banners,
  Resources, Speed Ups, Hero Items, General Items, Support Items), by each table's `weight` (1 unless given; Resources
  2, so it comes up 2 times in 7 and each other 1 in 7), then a prize from it, each
  `[item, count, N]` weighted 1/N out of its table's sum (a 1 in 25 prize turns up a 25th as often as a 1 in 1); a
  resource prize is that amount of one resource, each as likely, paid to the city. The wheel shows that table, its
  rarest prize on the grand tile. Fast Open works for it (since 1.1.3); an amulet can be set to be watched instead
  (`watchSeconds`: no Fast Open, and the server takes one at a time, that far apart; the prize is paid when the spin
  starts, so closing the window keeps it). The wheel window has a Return button back to the amulet list, and one Spin
  click spins once.
- **Population growth**: toward where the tax rate lets it settle by half the limit (the Cottages) an hour, so from 0
  to the limit in 2 hours (`rules.populationGrowthHours`, 2 since 1.1.5, 5 before), and falls toward it by a fifth of
  the limit an hour (`populationFallHours`, 5; it fell or grew by half the gap an hour before 0.1.144);
  the mayor's politics makes it grow 1% faster for every whole 10 points (`rules.populationGrowthMayor`,
  `populationGrowthMayorStep`), not fall faster; Opportunist's Plague slows it.
- **City rulers' stats by the city's level** (`rules.historic.rulerStats`; 1.6.0, Fox, Dec 2 2026): Atlantis's ruler 176 in
  each stat and 226 leadership, a capital's 151 and 201, a level 14's 126 and 176 (all were 125 and 175, Poseidon 150 and
  200). A lord's own copy of a hero who rules a city, hired before he ruled it, keeps the sheet's stats.
- **Constantinople, Kyoto and Delhi are capitals** (`rules.historic.renames`; 1.6.0, Fox, Dec 2 2026): the three capitals
  that became capitals only after 1840 (Canberra 1913, Ottawa 1857, Islamabad in the 1960s) take their names and
  introductions, ruled by Constantine the Great, Emperor Jimmu and Akbar (`historic.rulers`); the level 12s Istanbul,
  Kyoto and New Delhi take the old names, so none is there twice. Twelve level 14s that are modern capitals with no
  heroes trade names with famous old cities among the level 12s, with the client's own introductions: Cusco for
  Brasilia, Persepolis for Astana, Babylon for Abu Dhabi, Ur for Doha, Alexandria for Port Moresby, Venice for Palikir,
  Florence for Gaborone, Granada for Lusaka, Edinburgh for Nouakchott, Krakow for Thimphu, Toledo for El Aaiun and
  Aachen for Kigali. Babylon then trades places with Loyang, China's second capital, and is a capital ruled by
  Hammurabi; Wu Zetian waits in barbarian cities. Charles IV, who made Prague the Empire's capital, rules it in place of
  Jan Hus, who waits in barbarian cities. The rulers take the sheet's names and new biographies (Ivan the Terrible,
  Julius Caesar, Queen Elizabeth I of England, Ramesses the Great, Akbar the Great), lords' rulers included. An introduction the client wraps in quotation marks shows without them. James Cook and Samuel de Champlain wait in barbarian
  cities as wild heroes; a lord who held one of these capitals keeps his ruler's levels and points under the new one.
- **Every level 14 Historic City has a leader** (`rules.historic.rulers`; 1.6.0, Fox, Dec 2 2026: "Either all 14's have a
  leader, or none of them do"): a hero of the city's own history, at 126 in each stat and 176 leadership, out of the
  barbarian cities and bound to the city for whoever takes it, as the capitals' rulers are (145 rulers in all). 49 keep
  their names (Skanderbeg in Tirana, Vasco da Gama in Lisbon, Hannibal in Tunis); 79 trade names with a level 12 whose
  history has one (Muscat becomes Winchester for Alfred the Great, Pyongyang Seoul for Sejong the Great, Andorra la
  Vella Orleans for Joan of Arc), each with the client's own introduction. No hero a lord holds leads a city.
- **55 new historic heroes** (1.6.0, Fox, Dec 2 2026; 52 more on the hero sheet besides Constantine the Great, Emperor Jimmu
  and Charles IV): queens and women of history (Empress Theodora, Aethelflaed, Margaret I, Jadwiga, Hojo Masako, Ching
  Shih ...), more great names (Suleiman the Magnificent, Qin Shi Huang, Zhuge Liang, Archimedes, Beethoven ...),
  legendary heroes (King Arthur, Gilgamesh, the Queen of Sheba, Dido, Mu Guiying ...) and John the Blind, Luxembourg's
  leader. Each needs its portrait at `art/heroes/<ID>.png` (759 to 830); until then the page shows "portrait unknown".
  Every hero's name is in letters a keyboard types (Trung Trac, Aethelred, Rene Descartes), and Don Quixote leaves the
  list (the in-game legendary heroes otherwise stay).
- **The historic hero roster is overhauled** (1.5.0, Fox, Dec 2 2026): every hero but Atlantis's and the capitals'
  rulers has new stats judged from history against the peers of their era (politics, attack and intelligence 30 to
  101, leadership 26 to 151), a new name (a famous nickname such as Alexander the Great, otherwise a title with its
  place such as King Henry V of England, otherwise the plain name; ranks only where a person is known by one), and a
  new 3 to 5 sentence biography, all in `server/src/data/historic-heroes.csv`. The sheet's names now replace the
  client's (`rules.historicHeroes.sheetNames`), and the client is told of them (`common.getItemDefXml`). Heroes lords
  already have take their new name, biography and stats at the next start (their spent points and portraits stay).
  Of the heroes the client lists twice, the lesser copy leaves (`leaveOut`), as does Frederick II of Prussia (232),
  who rules Berlin as Frederick the Great; a left-out copy a lord has follows the one that stays
  (`rules.historicHeroes.sameAs`). 655 heroes: 638 wild and 17 rulers.
- **A lord's Historic City loses loyalty as on live** (`rules.npcConquest.lordsLoyalty`; Fox's CC2 reports from
  taking Canberra): a won attack takes 5 loyalty and adds 5 grievance while the city's loyalty is 15 or more, and below
  that adds 1 grievance; a city's loyalty moves 10 an hour toward 100 minus the tax rate and its grievance
  (`rules.loyaltyLessGrievance`), so under steady attack it keeps falling, and a won attack at 0 takes it. NPC cities
  are as before.
- **Any city of a lord's can be taken the same way** (`rules.npcConquest.lordsCities`; 1.7.0, Fox, Dec 2 2026:
  "taking any city from another player should work the same as what we did for historic cities"): not only his
  Historic Cities but every city, at 5 loyalty and 5 grievance a won attack down to 15, then 1 grievance, and at 0 it is
  taken, when the attacker's title has a free city slot; a lord's last city can't be taken. Every hero in it becomes the
  new lord's prisoner, the army that took it stays as its garrison, and its buildings, valleys and stores go with it.
  The old lord's armies out from it go home to his other city, his Marketplace orders there are cancelled into its
  stores, goods bought for it arrive at once, and transports and reinforcements on their way to it turn back.
  Colonize is as before.
- **Wild historic heroes move every day** (`rules.historicHeroes.moveDaily`): at the daily reset each one moves to
  another NPC city of level 4 to 10, keeping his points; what Enquire Details told lords goes with the old city (they
  enquire again), their portraits stay. The Heroes page says so.
- **The Heroes page sorts by ID** (`/heroes`): each hero's card shows its ID number, the ID button sorts by it, and
  the search finds a hero by ID (12 or #12) as well as by name.
- **No coordinates in gift links** (`GiftLinks.noCoords`): the stories say what happened without map coordinates, and
  an older story's "(x,y)" is taken out of its page, link preview and pop-up.
- **NPC cities hold 5,000 gold a level** (`rules.npcGold`; 1.7.7, Fox, Dec 3 2026: "reduce the gold in levels
  increments of 5000 from levels 1-10, where level 1 has 5000 and level 10 has 50000"; 1.7.6 had a tenth of Evony's,
  5,500 to 150,000): NPC 1 5,000 ... NPC 10 50,000, and a Historic City the same as an NPC 10 (its stores are NPC
  10's). The rest of their stores are Evony's (`rules.npcLevels`), and a city still holding more gold from before has
  only the new most.
- **An NPC city's stores take an hour to grow back** (`rules.npcRecoverHours`; 1.7.13, Fox, Dec 3 2026: "regardless
  of method, it should always take 1 hour for the resources in an npc city to fully regenerate"; 8 hours before):
  evenly over an hour of game time from the attack that looted them, whether a lord's own attack, No Capture (at 0
  loyalty too) or a Coordinated Attack. The daily reset fills its troops and defenses but leaves its stores growing.
- **Historic heroes wait only in NPC cities of level 4 to 10** (`rules.historicHeroes.npcLevels`; 1 to 10 before
  1.2.1, 7 to 10 from 1.2.1 to 1.3.1); a free hero in a lower one moves when the server starts.
- **Field workers** (`rules.fieldWorkersPerLevel`, 50): every resource field needs 50 workers a level whatever its kind
  (500 at level 10, 900 at 18), but no more than the four kinds' average at that level, so levels 1 to 5 need what
  they did on average (16, 49, 98, 163, 244); its window shows it. The client's numbers ran to 1,710 for a level 18
  farm and 4,275 for an iron mine.
- **The mayor raises the population limit** (`rules.populationLimitMayor`, 1): 1% for every whole 10 politics, as he
  speeds growth (a 1,200 politics mayor: +120%); growth is a share of the limit, so the two multiply.
- **Boost Population** (Town Hall, Pacify People): adds 10% of the city's population limit at once, up to the limit
  (`rules.boostPopulationShare`; live 5%), with the same 15 minute wait as the other comfort actions.
- **Population tooltip** (web client city bar): current population, limit (Cottages), labour force, idle and growth
  an hour (`populationGrowth` in the resource bean: the change over the next hour toward where the tax rate lets it
  settle, 0 once it has).
- **Admin Map tab, Change a tile**: X, Y, feature type (a valley kind, a flat or an NPC city) and level 1-10. The tile
  keeps that type and level (no daily cycle), held or given up (`db.tileEdits`); a lord holding it as a valley loses
  it; not a lord's city, a Historic City or a tile an army is marching to. "As the map made it" undoes it.
- **Town Hall Production tab** (web client): each bonus as its percentage and what it adds an hour ("+1,200 (100%)"),
  the natural output (100 an hour) as an amount; base output, natural output and the bonuses add up to the total
  (`interior.getResourceProduceData` sends the web client percentages, the Flash client its amounts).
- **Achievements tab** (web client): every category with its achievements, each one's progress, points and bonus,
  the bonuses the lord has and the Attain Achievement rewards (`quest.getEffortList` with `branches`, `buffs` and
  `rewards` for the web client).
- **Starting resources**: a new lord's first city, a city built on a flat and a city founded with a city token start
  with 100,000 food, lumber, stone and iron (live: 5,000); gold as live (`rules.start`, `rules.buildCity.start`).
- **Battle report subjects** are one line, just the outcome and the place for each side ("Victory at Hill Lv.2
  (18,440)", "Defeat at ..."), with no finds, loyalty or captures (those are in the report); the web client's
  Reports list keeps subjects on one line. An army reaching a place that's already yours turns home without a report.
- **Siege engines** need Metal Casting, as live: Ballista Barracks 9, Metal Casting 5, Archery 6; Battering Ram
  Barracks 9, Metal Casting 7; Catapult Barracks 10, Metal Casting 10, Archery 10 (they needed Machinery).
- **Valley tooltips** on the web map show what retail's does: the valley's production bonus, the server's own
  (`window.AOW_VALLEY_BONUS` in /welcome.js since 1.8.0: a level 10 Forest "+25% Lumber", a level 3 Grassland
  "+3.75% Food, +3.75% Stone"), with its coordinates and the distance to a tenth of a mile (every tile's distance is
  to a tenth now). The Town Hall's Production tab shows bonuses to two decimals.
- **Valleys** count for the lord, not the city: a lord holds up to 10 valleys for each title level, Civilian 10 up
  to 100 at Prinzessin, across all his cities (rules.valleys; 100 a title level before 1.8.0, and before that one a
  Town Hall level in each city), and every valley's production bonus goes to all his cities. Flats don't count: they
  give no bonus, and a lord holds as many as he likes (Fox, Dec 3 2026; before 1.8.0 each used a valley slot). A won
  attack at the limit takes no valley, and its report says so. A lord holding more than his cap when the server
  starts gives up the newest extras and gets a report naming them (`releaseOverCap`).
- **Valley bonuses** (`rules.valleys.bonus`; 1.8.0, Fox, Dec 3 2026: "the bonus for valleys will be 2.5% per level"):
  Forest lumber, Hill iron, Desert stone and Lake food, 2.5% a level (25% at level 10); the hybrids, Grassland food
  and stone and Swamp lumber and iron, 1.25% a level to each (12.5% each at level 10). Before: 3% and 2% a level
  (Lake 5% and 3%, Grassland 2% and 1%), and Swamp and Grassland gave food.
- **Daily & Weekly quests**: Routine Quests has a Daily & Weekly category with a Daily Amulet and a Weekly Amulet
  quest, each an Aries Amulet. The daily one renews at the daily reset, the weekly one on Monday at the daily reset
  (rules.quests.weekStart). The Daily Amulet is the same one a day as the Flash client's daily event: a lord gets one
  a day whichever he claims.
- **Scout reports** read as in the Flash client: scouts that get in won the fight ("Scouted successfully"), and with
  too little Informatics the report says "Level of Informatics is too low to spy for any intelligence." (a valley's
  report showed the scouts defeated by none). Counts seen only as words ("Horde") show as words, technologies by name,
  and the scouts coming home are listed. Scout reports have a share link like battle reports, and the report page
  (/report) shows them.
- **Academy tooltips** open just under the mouse (above it near the bottom of the screen) and follow it, scaled with
  the game's UI, and show each research's bonus now and at the next level as the server applies it (Agriculture
  +10% then +20%; Military Science and Metal Casting as training time taken off, -19% then -27.1%). Required
  buildings show their names (Farm Lv2, not Building 7).
- **Historic Cities** show their introductions from the client's own city list. Each of the 16 states has its capital,
  8 level 14s and 121 level 12s (every 18 tiles from 9,9: Olathe at 99,99 beside Washington, D.C.), and every Historic
  City has flats on all sides, except where another Historic City is (`rules.historic.flatRing`).
- **Historic heroes** need no quest (`rules.historicHeroes.questFree`): Enquire Details at the Inn gives the hero's
  place and portrait, and taking that NPC city with the portrait in hand captures the hero, using the portrait up.
- **The hero list is DoA's, up to the American Civil War**: 708 historic heroes since 1.7.2 (709 in 1.6.0, 655
  in 1.5.0, 684 before), 607 of the client's 639, 47 of the 59 DoA added (700 to 758) and 54 new (759 to 830; Sacagawea,
  782, left in 1.7.2), with the roster overhaul's stats, names and biographies (DoA's
  stats before 1.5.0) in `server/src/data/historic-heroes.csv`. Heroes from the Civil War on
  are left out (Lincoln, Macdonald, Griffin, Yaa Asantewaa, Churchill, Hitler, Stalin, Escobar, Napoleon Dynamite),
  and Quasimodo (702), Judas Iscariot (706) since 1.3.1 and Lakshmibai (742) since 1.3.3. The client lists Ibn Khaldun
  and Meister Eckhart twice; since 1.3.4 only 15 and 24 are heroes (`rules.historicHeroes.leaveOut` [306, 403], which
  can leave out the client's heroes too).
  A hero taken off the sheet leaves the barbarian cities and the Inn's hearsay, and his portrait is taken back.
- **Hero portraits** are Fox's own first, `art/heroes/<ID>.png` (since 1.8.3, Fox, Dec 4 2026: "I have been
  updating all the hero images. I would prefer them to be pulled from art/heroes/<ID>"): sent to be checked each
  time they're shown, so a picture changed there shows at once (an unchanged one costs only a "not modified"), and
  the web client's service worker asks for them each time too. Otherwise Evony's originals
  (`server/cache/images/icon/hero/`, or fetched from the Evony art server, `assetCdn`, and kept there); otherwise
  DoA's (`art/flash/images/icon/hero/`); otherwise a "portrait unknown" picture, never kept by browsers. To change
  a hero's portrait, put `<ID>.png` in `art/heroes/`. `server/get-doa-portraits.bat` downloads DoA's portraits, from DoA's site, for every hero that has
  none here (the heroes DoA added are at `/flash/images/icon/hero/<ID>.png` there; Poseidon is `720.png` like the rest).
- **The shop** leaves out the items in `rules.webShop.hidden` (76 of them: Speakers, Rituals of Pact, Truce
  Agreements, Publicity Ambassadors, keys and lockboxes, holiday chests...) and won't sell them; they still work
  wherever else they turn up.
- **The admin page's resource buttons add** to what each city has (they used to raise it to that amount).
- **Rank and title names** are Evony's again (DoA had renamed them): Civilian, Lieutenant, Captain, Major, Colonel,
  General; Civilian, Knight, Baronet, Baron, Viscount, Earl, Marquis, Duke, Furstin, Prinzessin.
- **Bronze, Silver and Gold Amulets** found a city somewhere random, as the item says, with a level 10 Town Hall and
  Walls, a Rally Spot at the amulet's level (11, 12 or 14) and one Farm, Sawmill, Quarry and Ironmine at that level;
  fields built there can be upgraded up to that level too (`fieldMax`).
- **Items** do what their descriptions say from My Items (every item was tried as the web client uses it): Holy Water (5 pieces) opens into 5, Treat
  and Trick Tokens give an Angel or a Devil item, a Bronze/Silver/Golden Key opens its lockbox, chests read their
  full contents list, Speech Text, Civil Code, the Dream Truce (starts now), the Truce Agreement (no password check),
  the Pioneer Express Teleport and the Christmas Gift's healing and training bonuses work, and holiday treats whose
  descriptions say what they do but not how much get a day of it (`rules.eventItemBuffs`).
- **Each Barracks trains what its own level allows**: a level 1 Barracks in a city with a level 10 one trains only
  what level 1 allows (it trained every kind); its window shows the rest with their requirement. An order spread over
  the barracks goes only to those high enough to train it.
- **Shop prices** (`rules.webShop.prices`, Fox's): Plate Helm of Lancelot 500,000 gold, Holy Helm of Mars 1,000,000,
  Crystal of Attunement 5,000,000 and Ardee's Sigil of Recruitment 10,000,000 (live gave the helms only from the Wheel
  of Fortune; the other hero recruitment items, the Legendary Ring and the Epic Hero item aren't sold); the Junior,
  Medium and Senior Medal Boxes 500,000, 2,000,000 and 5,000,000; The Lost Armor Script 1,000,000; The Art of War, The
  Wealth of Nations and Excalibur 500,000; Adv City Teleporter 1,000,000 and War Teleporter 2,000,000; Bernini's
  Hammer 5,000 (also when queuing a building buys one); Speech Text 2,000,000, and it works on a city once an hour
  (`speechTextCooldownMinutes`).
- **The Walls window**: the defence being built counts down with a progress bar (it said "Waiting"); a batch is
  finished one defence at a time, as troops are (`fortsOneByOne`), and a cancel pays back what's still to come; Max
  stops at the room left on the Walls, counting what's queued; the order panel keeps Qty, Max, Demolish and Build on
  one row with the order's total (what you're short of in red) and any message below.
- **Auto-heal and the city gate** keep their setting when their window is reopened (both showed the old one again).
- **Buff icons** (`src/buffIcons.js`): the buff bar shows a picture for every buff. Its icons are pictures the Flash
  client had built in or the shop's, which DoA's art has only as blank files, so a buff (Fleet Feet on the lord it was
  used on, say) showed as an empty square with its time. The server now sends Age of War's own drawings for those when
  the art folders, the cache and the Evony art server have no real one.
- **Hero stats with their buffs**: the Feasting Hall, the hero's window and the other hero lists show each attribute as
  it counts, with Excalibur and the other books, Alchemist's Amplifier, Poisoned Feast and Beauty Trap; the hero's
  reward-buff list names them too.
- **Alliance War Reports** (`rules.allianceWarReports`): the alliance keeps its own record of its members' battles,
  written as they happen (it was made from the members' reports each time, so a deleted report or a member who left took
  battles out). Kept 30 days or 300 pages, whichever ends first; a battle with a lord in no alliance is in it, either
  way round, as are colonizations and uprisings.
- **Battle refit** (Nov 28 2026; `rules.battle`, `heroAttackPerPoint`, `leadership`, `counters`, `starSetLife`): our
  battles killed 2 to 7 times what retail does in a lord's city. Refit to Fox's 24 CC2 tests and Report A (a city of
  2.1 billion of every troop) together with the live valley battles in `test/`: a hero adds 0.5% attack a point of
  his attack (gear included; was 1%), troops beyond his leadership get a fifth of it (was all), a lord's star set gives
  his city's defenders its life bonus too, archers, ballistae and catapults do x1.3 against cavalry (was x2), and a
  defending stack's strike carries on to the next attacker in range once its target is wiped out. The one-kind tests
  now kill 1.0-1.3 times live's numbers, Report A ends in live's 6 rounds, and the valley battles come out in the
  live number of rounds as often as before.
- **Age of War's own names in the browser**: the service worker and its art cache (`aow-assets-...`, was
  `evony-assets-...`), the sign-in cookie (`aow_session`), the screen settings and the map's zoom and marks. A
  player's old ones are carried over once, so nobody is signed out or loses a setting; the art is fetched once more.
- **Sign-up and password limits survive a restart**: the counts behind `security.signupsPerDay` and `failsPer15Min`
  are kept with the world (they were in memory, so each restart started them over: a scanner made 5 accounts from one
  address in a day, past the limit of 3). **The admin page** refuses an address for 15 minutes after 10 wrong
  passwords (each is written in the server window), and its sign-in answer no longer names the user or the file the
  password is in.
- **Fresh start** (the admin page's Fresh start tab, for a new season or the official launch): wipes the world and
  keeps every account, so players sign in with the same name and password and found a new lord and city. Lords,
  cities, alliances, mail, the market and the Hall of Fame go; valleys, NPC and Historic Cities start over (on a new
  map if you tick it). Bans, notes, the audit log and the banner stay, and a muted or frozen lord's next lord is too.
  The old world is copied to `data/backups` first (put it back as `data/world.json` to undo), and the server restarts
  on the new one (by itself under the autostart). Only with WIPE typed in the box.
- **Automatic backups** (`rules.backups`): every 3 hours the world is saved and a copy goes in `data/backups`
  (`world-auto-<date>-<time>.json`, UTC), and copies older than 3 days are deleted (a fresh start's copy stays). A
  restart doesn't start the count over, and a server that was off longer makes one as it starts. The admin page's
  **Backups** tab lists them, with the next one due and how to go back to one. `everyHours: 0` turns them off.
- **IPv6 networks and automatic bans:** an IPv6 address counts as its whole /64 (the block one connection or one
  rented server gets, whose owner can change the rest of the address at will) for the sign-up and wrong-password
  limits, the admin page's lockout and bans; banning an IPv6 address bans its /64. A network that tries 5 account
  names that don't exist within 15 minutes is banned for 7 days by itself, with any account made from it in the last
  day (`rules.security.autoBan`); it's in the audit log, the activity log (Automatic bans) and the overview. A banned
  network can't try passwords at all.
- **Security review** (Nov 28 2026, after a scanner's visit): every command and web address was checked. No way was
  found into another account, or to another player's mail, reports or cities, or to resources, troops or items for
  nothing; what was fixed is keeping the server up and two small cheats:
  - The front door refuses any message carrying JavaScript's own names (`__proto__`, `constructor`, `toString`...),
    which the commands' lookups could have mistaken for something real, and odd command names.
  - Speed limits: a connection may send 200 requests at once and 50 a second (the game sends a few;
    `rules.security.rateBurst`, `ratePerSec`); a lord 8 chat lines in 10 seconds, 20 mails in 10 minutes, 5 alliance
    mails and 10 bug reports an hour. One network holds 30 connections at once.
  - Nothing outside can fill the disk or the memory: a message is at most 1 MB however many pieces it comes in;
    commands nobody sends are logged once each, cut short, only for signed-in lords; made-up art file names are no
    longer each remembered and written to a file, and only art is asked of the art server, a few at a time; a
    password reset link replaces the last (5 asks an hour from a network); an account keeps its 10 newest sign-ins,
    for 60 days unused. The official battle-report fetcher and the Flash bridge run only where they're used.
  - Renaming a lord takes a New ID and nothing else (any item used to do), with an account name's letters (no
    look-alikes), and not another player's name. Hero names can't hold `< > & "`.
- **Scanner probes banned on sight:** a message with the address of an out-of-band testing service in it
  (Interactsh's `oast.me`, `oast.fun`... and `interact.sh`, Burp Collaborator's `oastify.com`, `dnslog.cn` and the
  like, which exist only to catch a server or a player's game opening a link) is refused, and the sender's account
  and browser are banned for good, his network for 30 days (`rules.security.probeBan`). Lines with such an address
  already kept (the chat's history, mail, alliance texts) are removed, also when the server starts. Never the
  server's own computer. Shown on the admin overview and under Activity, Automatic bans.
- **Bot sign-ups** (Nov 28 2026: ten bot accounts in ten minutes, each with an `@agentmail.to` box, a mail service made
  for AI agents, and each from another Tor exit): sign-ups with a throwaway e-mail service are refused
  (`rules.security.blockedEmailDomains`, about 50 such as agentmail.to and mailinator.com; add more as
  `moreBlockedEmailDomains` in `data/rules.json`). Tor can't sign up or sign in (`rules.security.blockTor`: `'all'`,
  `'signup'` or `false`): the server fetches Tor's list of exit addresses every hour (kept in `data/tor-exits.txt`),
  and with Cloudflare's IP Geolocation on it also sees the visitors Cloudflare marks as Tor (T1). The admin page's Bans
  tab lists this week's e-mail domains and bans every account at one at once, with their browsers; refusals are in
  Activity, Refused sign-ups. (A confirmation e-mail wouldn't stop these bots: their agent reads its own inbox.)
- **Cloudflare Turnstile on sign-up** (`turnstile` in `config.json`): the sign-up form shows Cloudflare's free
  "verify you are human" check above Create Account and waits for it; the server asks Cloudflare whether the token
  is good (once, within 5 minutes) before making the account. A script that skips the form, or a failed or expired
  check, is refused with a plain message, and noted under Activity, Refused sign-ups. If Cloudflare can't be
  reached, sign-ups wait rather than go through unchecked. On the server's own computer (localhost) it's skipped.
- **Alliances of three, for now** (`rules.alliances.memberCap`, 3; 1 before 0.1.143): while the playerbase is small
  no alliance takes a fourth member, whatever its Embassy or a Ritual of Pact (which is kept, not used up); nobody
  already in one is put out. Set `memberCap` to 0 in `data/rules.json` to go back to the usual limits.
- **Gifts to everyone** (the admin page's Gifts tab): sends an item, so many of each, to every lord at once (each
  finds it in My Items, with a mail in his System box), and to every lord founded for up to 90 days after (30 by
  default) as he starts. Each lord gets a gift once; one can be stopped for new lords early. The tab lists the game's
  Christmas items with what opening each gives here (the Christmas Chest is one of five war chests). Gifts carry on
  through a Fresh start, so one still open reaches everyone on the new world.
- **Items** (the admin page's Items tab): every item in the game's item table (about 1,700), searchable by name, ID or
  description and by kind (the shop's tabs, hero items, equipment), with what each does, what a chest gives when
  opened here (and the key it needs), its gold-shop price, and a link to gift it to everyone. The list (or what a
  search found) downloads as a spreadsheet file (.csv) that Excel opens. It's read from the game file the server
  loads, so nothing from the game is in the release.
- **Special chest keys**: the event Special chests need their keys, as the packages that hold the keys mean them
  to. A Special Chest Key (in the Evony Happiness, Thanksgiving and Evony War Packages) opens the Special Evony
  Happiness Chest, the Special Thanksgiving Package, the Evony War Chest and any other Special chest; the Christmas
  Package's key (the Secret Santa Key) opens the Special Christmas Chest. A Silver Key still opens any of them, and
  using a key from My Items says which chests it opens.
- **Farming valleys** (`rules.battle.rangedOverCounter`): the valley guide's archers take valleys without losing any:
  50 / 100 / 200 archers for levels 1-3, and 400 / 800 / 1,600 / 3,200 / 10,000 / 20,000 / 20,000 archers with 1
  Cavalry for levels 4-10, against every mix of troops a valley has, with research 10 (or Archery 7 and a hero of 300
  attack; since the battle refit, at Archery 5 with a weak hero an all-archer valley of level 5-6 can get a volley
  off). Archers, ballistae and
  catapults shoot the enemy's ranged troops in range before what they counter (archers shot a valley's cavalry first,
  and its archers closed in and fired back); the one Cavalry holds the valley's troops where they stand.
- **Farming NPC 1-5**: transporters stay back while anything else in their army still fights
  (`rules.battle.transportersHoldBack`), so ballistae and transporters take an NPC 1-5 without losses, and NPC 1-5's
  troops fight without Medicine (`rules.npcMedicineFrom`): as in the community farming guide, about 450 ballistae
  with maxed research and 550 with less take an NPC 5 with no losses. **Valleys** taken, lost or given up show on the
  map at once.
- **Battle report links**: every battle report ends with a link, `<site>/report?id=...`, that opens it on the site's
  report viewer for anyone it's given to (while the report is kept); `/report` on its own asks for a link to be pasted.
- **Pay with Gold** in the speed-up window costs the shop price of the most efficient (cheapest) Guidelines that would
  finish the work, whatever the lord owns; Instant Complete uses only the lord's own items.
- **Level-1 stats**: the Inn and the Feasting Hall show each hero's level-1 politics, attack and intelligence in
  brackets, without points or gear ("140 (90)"). An ordinary hero's base is his level-1 stats and the points his
  level brought are his to spend again with Holy Water, as a historic hero's. An Inn hero's base stats are each 20 to
  75, rolled evenly (`rules.innHeroBase`), his level's points on top in proportion.
- **Recruit Hero**: the pink gem button above the two beside the lord's portrait opens Recruit Hero, as in the live
  game: pick the hero's portrait, name him, roll politics, attack and intelligence (lock up to two, reset 3 times a
  day free, then gold), and a Legendary Ring makes the hero. The Acquire Historic City quests (City Expansion) give a Legendary Ring each for capturing a
  level 12, 14, 16 and 18 Historic City: four at most.
- **Player Info** (click the portrait) is laid out as the live game's: the lord's details with Change buttons, and
  every hero he has, sortable by any column, with a Select box for up to 3 champions. Any lord can see them from
  the Champions button on that lord's cities (Hero Attributes: portraits, stats and gear). It has the live game's
  frame, its title on the red banner. Every window's X sits on its frame's silver tab, whatever the window's size.
- **Historic City rulers**: Poseidon rules Atlantis and a famous hero each capital (`historic.rulers`: Napoleon in
  Paris, Caesar in Rome, Saladin in Jerusalem ...). He leads its defence with the city's own hero numbers under his
  name and portrait, and is out of the barbarian cities and the Inn's rumours. He is bound to his city: whoever
  takes it from the NPCs gets him there at level 1 (125 in each stat, leadership 175; Poseidon 150 and 200), to lead its armies out
  (attack, scout, transport) but never to reinforce or found another city, be dismissed or be captured; another lord
  taking the city takes him as he is, and a city given up has him rule it again. The website's Heroes page shows where.
- **Be an Evonian**: the quest window has its Add to favorites button.
- **Camping** (the march window's Timing): Camp waits at home the time typed (up to 24 hours, fed an hour's upkeep an
  hour, as the original client does), then marches; Arrive at camps just long enough to get there on the second typed,
  in the server time the window shows (it used to be ignored, so the army left at once), and refuses a time the march
  alone can't make. The troops panel's bar reads "Camping" until the army sets out; an army recalled after its camp
  comes home in the time it has marched (the camp counted too). The window's Food Cost and load counted the camp at
  twice its food, which refused long camps.
- **Player interaction items show** (`charms.js`): Fleet Feet, Endurance of the Immortals and Alchemist's Amplifier
  appear in the receiving lord's buff bar, and Opportunist's Plague, Lost in the Wastes, Poisoned Feast and Broken
  Gates in the bar of the city they hit, with their stacks and time left. The march window counts Fleet Feet and Lost
  in the Wastes (`army.getTroopParam`'s `marchCharmFactor`). The angel items' Lord name box asks for another lord's
  name (it said "blank = yourself", which was refused), and Broken Gates on your own city frees its gates (the web
  client asks no Open or Close; it held them open).
- **A sign-in page of its own** (`server/tools/login-page/`): the page where players sign in and register shows the
  game's own map round Atlantis (`art/login-map.jpg`, a screenshot from the client, 1920 x 1200), Atlantis left of
  the panel on any screen and below it on a phone, with the free fonts Cinzel and Alegreya Sans; none of DoA's art
  (its battle painting and Trajan Pro lettering) or its smoke and embers. The website's Heroes, Drop Table and Battle
  Calculator links sit in a row at the top left. The "Entering the realm" screen after it shows the same map. The picture is
  found under a download's name too ("login-map (1).jpg", a .png) or beside the server's files; the server log and the
  admin page's overview say which file it shows, or where to put one, and the overview uploads a new one (saved as
  `art/login-map.jpg`, so no one has to find the folder).
- **The Discord invite on the banner**: the line scrolling across the top of the game screen ends with the server's
  Discord invite, a link that opens in a new tab (the line slows down while the mouse is over it). The admin page's
  Banner box (on the overview) changes the line and the link; players see it the next time they load the game. The
  game page loads it from `/welcome`, which the offline cache never keeps (it had kept `/welcome.js` like the art, so
  a browser went on showing the line it first saw).
- **Security and the admin page** (`server/src/game/security.js`, `admin.js`; `rules.security`):
  - One account per browser: each browser gets an id (the `aow_d` cookie), and a browser that already has an account
    can't sign up another, unless you allow it on the admin page (a household's shared computer).
  - Every sign-in records the account's address (the real one behind the Cloudflare Tunnel, from `CF-Connecting-IP`)
    and browser. Accounts sharing a browser, or an address within 30 days, are linked on the admin page.
  - E-mail aliases (`name+tag@`, dots in a Gmail name) count as the same address. Sign-ups are limited to 3 an address
    a day; 10 wrong passwords in 15 minutes stop sign-ins from that address, and to that account, for 15 minutes.
    The server's own computer is exempt.
  - The admin page (`/admin`): an overview of what needs a look; every account; a player's sign-ins, addresses,
    browsers, linked accounts, cities and activity; bans (an account, an address or a browser; for a time or for
    good, with a reason the player is shown), chat mutes, freezes (no transports, reinforcements or market trades
    with other lords), signing out, taking back resources, troops and items, password reset links and notes.
  - The activity log (`data/activity/YYYY-MM.jsonl`): sign-ups, sign-ins, wrong passwords, refused sign-ups,
    transports, reinforcements, market trades and policies between lords, and battles between lords. Every admin
    action is in the audit log.
- **Historic Cities never move**: no teleporter (Adv City, City, War or Pioneer Express) moves a Historic City a lord
  holds, and the item is kept. One a teleporter had moved before goes back to its spot when the server starts (the
  Historic City of its name, or else the nearest free one of its size).
- **Battles as on CC2** (Fox's 24 live tests, Nov 26 2026): a defending city's Scouts stay inside
  (`rules.battle.scoutsStay`), so attackers meet its Cavalry, in the live number of rounds; traps don't go off against
  siege troops or Transporters; between two lords 20% of the attacker's losses and 40% of the defender's come back
  wounded (`rules.wounded.lords`; 10% against NPCs and valleys).
- **One policy a lord's city every 24 hours** (`policies.targetHours`): a lord's city takes one Historic City policy a
  day, whoever issues it; NPC cities take any number.
- **Historic City policies on lords' cities**: the map's field window shows Policies on another lord's city (it showed
  them only on barbarian cities), for a Historic City you're in that reaches it and is above its level.
- **No undraftable numbers**: Draft and Disarmament, from a Historic City or on a colony, always take the biggest branch
  (`draft.undraftable`; true brings back live's 32-bit wrap and its "There are no troops in the city").
- **The city panel's troop counts fit their cells**: a long count gets a smaller font and is narrowed slightly. A troop's
  icon there opens the Disband window for that troop.
- **Attack any lord's city without a war** (`war.required` false; the web client has no Declare War): not your alliance's
  or a friendly alliance's, not in Truce or on vacation, and Beginner's Protection holds both ways.
- **Alliance Diplomacy**: the Manage pages show their messages (a refusal such as the 24-hour wait between relation changes
  showed nothing), Diplomacy says what it set and lists Neutral alliances too.
- **The Reports scroll flashes red under attack**: while an enemy army marches on a city whose Beacon Tower sees it, the
  main menu's Reports scroll flashes red (a red copy made in the browser from the menu's own icon), beside its "!".
- **Honor as live**: (worth killed - worth lost) / 8 for the winner, / 2 for the loser, but the loser never gains
  (`honor.loserGains`), and the report shows what was taken, honor stopping at 0 (Fox's CC2 reports).
- **The mount holds no stars**: Star on it is refused, saved mount stars are dropped, and the star set counts the other 13.
- **The Walls window shows build times**: each defense's time for one, and the time for the quantity typed.
- **Gear research is instant** (`gear.instantResearch`): a gear level is done the moment its research starts (materials and
  buildings still needed); a research left running from before finishes at startup. With timed research off, the Workshop
  shows research under way: "Researching Lv.N" with the time left, Speed Up and Cancel (the materials back).
- **Stars above 11 are 33% likelier** (`gear.starBoost`): from 11 stars up the success chance is 1.33 times live's
  (four Flawless gems: 66.5% for the 12th star, 59.9% after); the star window shows the same.
- **11-star gear is announced**: raising gear to 11 stars or more puts a [System] line in everyone's chat and on the
  Newsboard (`gear.announceStar`).
- **Wars and Historic City captures are announced**: an alliance setting another hostile, and a Historic City taken (from
  the NPCs or a lord), put a [System] line in everyone's chat and on the Newsboard (`announce`). Announcements to everyone
  show in World chat as well as the System tab.
- **King and Queen**: 101 in each base stat and leadership 26, growing 1 a level (`royalHero`); ones hired before are
  brought to it, their points kept. The royal helms' texts say so.
- **Historic heroes defend NPC cities at level 150**: a wild one in a barbarian city with his sheet's stats and 149
  points spread at random, a Historic City's ruler with the city's own numbers; a Historic Hero item still gives one at
  level 30 (`historicHeroes.level`, `historicHeroes.itemLevel`). One in a barbarian city has 9999 leadership
  (`historicHeroes.defenderLeadership`) and leads the whole garrison by it.
- **No experience items at the highest level**: Anabasis, Epitome of Military Science and On War don't work on a hero at
  his highest level (100, a Ring hero 120, a historic hero 150), and the item is kept.
- **Alliance War Reports** (the Military tab, renamed as RoboEvony has it): lists the members' attacks on NPC Historic
  Cities too, their opponent "[HISTORIC CITY]" (not barbarian cities or valleys), and a report opened there shows its outcome and troops (it showed every battle as a defeat with none).
- **Historic heroes taken from NPC cities start at level 1**, with their sheet's stats and no points, and must be levelled up
  (`historicHeroes.capturedLevel`); a hero taken from another lord keeps his level and stats.
- **Historic heroes get 1 point a level after the first** (none at level 1, 149 at 150), as
  live: Gao Guiying at 150 in the live ranking is her sheet + 150 + her gear. Ring heroes keep 2 a level. Heroes saved
  with more lose the extra at startup, unspent points first, then in proportion to where they went.
- **My Items**: the Angel and Devil items (Fleet Feet ... Broken Gates, used on another lord or his city) are under
  the Stratagem tab with the stratagems.
- **No world boss**: the web client's built-in Pumpkin Warden (a figure on the map at 0,2) is turned off; the
  server has no world boss.
- **Troops and resources**: a city holds 0 to 9,999,999,999 of each troop type (training past it is refused;
  troops arriving stop there, and a city already past it is brought down to it) and up to 100,000,000,000,000 of each resource. Troops eat a tenth of the live game's
  upkeep (`troopUpkeep`), at home, on the march and in camp, and live's 32-bit overflows are gone: no troop count wraps
  negative and bricks a city, and no troop type's upkeep flips to feed the city.
- **Prestige and honor**: prestige is never lost (live took it for lost troops and for leaving an alliance:
  `battlePrestige.losses` and `alliances.quitPrestigeRate`, off here). Honor can be lost in battle but stops at 0.
  Neither has a cap. The server's first log line says which version is running (so does the admin page), and it
  warns if `data/rules.json` turns either prestige loss back on. (With losses on, the loser pays only for his own troops gone for good: not those Penicillin
  saves or the wounded, who come back healed.)
- **Prisoners** take no Feasting Hall seat (`rules.prisonersNeedNoSeat`): a city with a Feasting Hall captures a hero
  however full it is, and persuading one waits for a free seat.
- **Reports**: the last tab is Other (it was Automation), with the Other reports (a city founded, the innkeeper's
  news, charms...); the automation's battles are in Army with the rest. Delete All deletes everything the tab shows
  except flagged reports. There are no reports for a hero captured or getting away, for what an opened item gave or
  for reinforcements reaching a city, and battle subjects start with Victory or Defeat (`rules.reports`). Each
  report's values are sent the way this client reads them.
- **Chat**: World and Alliance chat of the last 48 hours (`rules.chat.historyHours`) is kept through restarts and
  shown on signing in. **Flags** take up to 4 characters (`rules.flagLength`).
- **The sign-in screen's pages**: `/heroes` (every historic hero, with DoA's stats from the hero sheet and where each is:
  serving or held by a lord, in a barbarian city of which level (since 1.7.3; never where), or no rumors; only the
  historic heroes since 1.7.2, Fox, Dec 3 2026: its Experience & XP tab is gone), `/droptable` (the battle drop
  chances, from `rules.battleDrops`, and every amulet's prizes since 1.11.5; also at `/droptables`), `/gear` (since
  1.11.6, below) and `/calculator` (since 1.7.8, below). The pages are in `server/pages/`. (DoA's
  `/npcs` page went in 1.7.10: Fox, Dec 3 2026, "we can remove the NPCs webpage, it serves no function".)
- **The Battle Calculator page** (`/calculator`; 1.7.8, Fox, Dec 3 2026): the game's own calculator for anyone, without
  signing in. Its battles go to POST `/calc.json` (`game.calcBattle`, which the Rally Spot's army.calcBattle uses too;
  60 a minute from one address); it loads the same presets and scout report links, and keeps the attacker's setup in
  the browser. Linked from the sign-in screen and from the game's banner.
- **The banner links the reference pages** (`rules.bannerLinks`; 1.7.8, Fox, Dec 3 2026: "in the scrolling banner at
  the top where we have the discord link, I also want a hyperlink to the heroes webpage, the droptable webpage, and
  the calculator webpage"): Heroes, Drop Table and Battle Calculator after the Discord invite, each in a new tab, the
  line scrolling as fast as before.
- **Whispers wait for offline lords, and are kept a day** (1.41.0, Jan 1 2027). Fox: "Remove the not online message,
  players could use this for strategic advantage. Make is so whispers stay for 24 hours, even after refreshing client,
  so if someone is offline gets whispered, they will see it when they log in." A whisper goes whether its lord is
  online or not (no more "(Not sent: X is not online...)"), and both lords keep it for `rules.chat.whisperHours` (24),
  in `db.chatLog` (so through restarts): signing in or reloading shows it again with the World and Alliance lines, all
  in the order written (`chat.backlog`). A whisper to a lord who has you on his blocklist still never reaches him.
- **No default defenders in a lord's valley** (1.41.0, Jan 1 2027). Fox: "If they exist, remove default defenders from
  player owned valleys" (a player found 1,600 troops and a hero in another lord's flat that its lord hadn't put there).
  A valley or flat a lord's city holds has no garrison or hero of its own: only the troops its lord stations there
  defend it, and a scout finds nobody otherwise (`npc.state`). A wild valley keeps its garrison.
- **Clear empties the whole march window** (1.41.0, Jan 1 2027). A player: "there's a clear for troops, can there be a
  clear for resource? Or have clear hit both?"; Fox: "Make the clear button clear everything on the march screen."
  Clear empties the troop and the resource amounts; the target, mission, hero and timing stay (patch-march-clear.py).
- **A lord keeps a city that isn't a Historic City** (1.40.1, Dec 31 2026). Fox: "Players should not be able to abandon
  cities and make it so they only have Historic Cities. This causes a problem retail had where a player owns let's say
  Atlantis at 0,0 and it is their only city, so it can never be captured." Abandon City refuses a lord's last ordinary
  city, and in war it's kept as his last city is (`armies.cantTakeCity`): losing his other ordinary cities can't leave
  him with only Historic Cities either. His Historic Cities can always be taken (`game.ordinaryCities`).
- **The admin page's Accounts sort by any column** (1.40.1, Dec 31 2026). Fox: "I also want to be able to sort the
  columns in the admin accounts page." Each heading (User name, Lord, E-mail, Made, Last in, Last address, Linked,
  Status) sorts by it, and again the other way (an arrow shows which); the filter and search are kept, blanks go last,
  and it's Last in, newest first, until one is chosen. Status orders banned, frozen, muted, VPN sign-up, online.
- **The server rules at sign-up** (1.40.0, Dec 31 2026). Fox: "make it so there is a popup with the rules and link to
  the discord whenever someone makes a new account. They have to agree to the rules to make the account." Create
  Account opens a box with the server rules and the Discord link; it makes the account only once "I have read the
  server rules and agree to them" is ticked (patch-signup-rules.py), and the server refuses a sign-up without it
  (`auth.register`'s `agreeRules`). The account keeps when it agreed and to which version (the admin page's Player:
  "Server rules"). The rules are `server/src/data/server-rules.md` (Fox's Discord rules); a `data/server-rules.md`
  replaces them without an update: `#` the title, `##` a heading, `-` a bullet, `**bold**`, links written out, every
  other line a paragraph. The Discord link is the banner's (when it's Discord's), or `rules.security.rulesDiscord`.
  `rules.security.signupRules` false turns it off.
- **Banned lords leave the Hall of Fame** (1.40.0, Dec 31 2026). Fox: "when an account has been banned, they should be
  removed from the hall of fame menus." The Prestige, Title and Star Set lists leave out a lord whose account is banned,
  the places below moving up; he's back if the ban is lifted or runs out (`fame.list`).
- **Phone fixes: every city in the city list, the city you're in, corners, the X** (1.39.1, Dec 31 2026). A player on
  an iPhone: "the city switching bar would be nice if it just showed all the 10 cities", "would be nice if it highlight
  yellow the icon of the city you're currently, like capital?", "in my iphone the bottom left (all corners) as a bit
  taken with the circular screen this has so the chat is actually only a tiny corner", "none of my X ever align, I gotta
  just tap the side of the screen" (patch-phone-fixes.py):
  - The page's viewport takes `viewport-fit=cover`, so iOS reports its safe area and the phone layout's Chat tab, menu,
    Queue and banner stay clear of the rounded corners and the home bar (they were 8px from the corners, the insets all
    0). A home-screen web app keeps the Chat tab and menu at least 24px up whatever iOS reports. The Chat tab keeps at
    least 85% of its size.
  - A window's X sits on the frame's tab, as on a computer, with a bigger button. The phone rule's own placement kept
    the tab rule's shift, so every X sat 20px up and right of the frame's corner.
  - The city list shows every city: one column in portrait (up to the coordinates box), two in a landscape phone
    (between the coordinates box and the menu); slots shrink before it scrolls, and its arrows go when nothing scrolls.
  - The city you're in has a bright yellow frame, fill and name; the capital keeps its gold frame and crown.
- **Alt protection: "I'm not an alt", device fingerprints, VPN sign-ups** (1.39.0, Dec 31 2026). Fox: a player made 15
  alts through a VPN, 2-3 to an address, and sent his main the Christmas gold. "If an account is less than 24 hours
  old, they should get a popup when sending gold saying this activity is associated with alts and could result in
  banning or account reset. Then they have to check a box to say "i'm not an alt""; "Browser fingerprint, Flag VPN
  sign-ups"; and "Players in alliances are giving each other gold for free to help with building, and this is fine.
  Its just not ok to use alts for it."
  - An account under a day old (`rules.security.altCheck.hours`, 24; 0 turns it off) that sends gold to another lord
    (a transport or reinforcement carrying gold, or gold paid on either market) gets a "New account" box with that
    warning and an "I'm not an alt" tick; Send (or Trade) goes only once it's ticked, Cancel sends nothing. Each yes
    is in the activity log ("Not an alt" ticks) and on the admin page (a "not an alt?" badge with the gold, and a
    list on the Player page). Older accounts aren't asked. The server answers -77 without the tick
    (`security.altCheck`); the client's request function asks and sends again with `notAlt` (patch-alt-check.py).
  - The web client sends a device fingerprint with each sign-up, sign-in and reload: a hash of what the browser draws
    and reports (canvas, graphics card, fonts, processors, memory, platform, languages, time zone), the same in a
    private window or through a VPN, with a short description. The admin page links accounts on one device ("same
    device", beside "same browser" and "same address") and lists each account's devices. A flag, not a block: two
    phones of one model can look alike.
  - Sign-ups from a VPN or hosting network are flagged ("VPN sign-up" / "hosting sign-up" badge, an Overview count,
    Accounts' `show=vpn`), and addresses are tagged where they're listed. `rules.security.vpnSignups`: 'flag', 'block'
    (refuses them), false. The networks are X4BNet's lists (`src/vpn.js`, MIT licence), fetched daily into
    `data/vpn-ranges.txt` (not in git or the zips). They miss some VPNs and include some ordinary routes (iCloud
    Private Relay), so a badge is a reason to look, not proof.
  - A device's network card (MAC) address can't be seen: browsers never give it out and the server only gets the IP.
- **Alliances of up to 10** (1.38.1, Dec 31 2026). Fox: "increase alliance member cap to 10" (`rules.alliances.memberCap`,
  5 before). A server whose data/rules.json sets memberCap keeps its own number.
- **Lords' valleys can be attacked without a war** (1.38.0, Dec 31 2026). Fox: "Enemy player valleys should be
  attackable and capturable without declaring war." A valley (or flat) another lord holds no longer takes a war: the
  map window shows Attack and the march goes through, as against a hostile alliance's. The rest of his protection
  holds: never your alliance's or a friendly one's, nor in Truce, on vacation or under Beginner's Protection (both ways).
  `rules.war.valleyWar` (false; true: a war again), `cantAttack`'s `noWar`. His cities still take a war.
- **The world map fills the screen after a Resolution change** (1.37.1, Dec 30 2026). Fox: "when playing on
  resolutions higher than 1440p, the map doesn't seem to load all the way". Choosing a Resolution in Settings re-lays the
  stage out without resizing the window, and the map measured itself only on a window resize, so it went on drawing the
  ground and tiles for the old size: after 1280x720 to 3840x2160 only the top-left 70% of the screen had them. The map
  now also watches its own box (a ResizeObserver; `patch-map-resize.py`). A page reload put it right before.
- **Twenty new historic heroes** (1.37.0, Dec 30 2026). Fox picked them from the proposals of heroes with attack 85
  to 100 or high leadership, with the pictures for their portraits: Manduhai Khatun (933), Bui Thi Xuan (934),
  Seh-Dong-Hong-Beh (935), Queen Gudit (936), Liang Hongyu (937), Joanna of Flanders (938), Rani Avantibai Lodhi (939),
  Queen Ahhotep I (940), Queen Teuta of Illyria (941), Thao Suranari (942), Trung Nhi (943), Zhang Fei (944), Sanada
  Yukimura (945), Michel Ney (946), Gonzalo de Cordoba (947), Marshal Davout (948), Marshal Turenne (949), Eulji
  Mundeok (950), Mikhail Kutuzov (951) and Sima Yi (952), with their stats and biographies. 737 heroes in all (592 wait
  in NPC cities), in `server/src/data/historic-heroes.csv`; a running world places the new ones at its next start. Each
  needs its portrait at `art/heroes/<ID>.png` (the 100x100 fire-background icons sent with this version).
- **Training on a Barracks that's gone is called off** (1.36.2, Dec 30 2026). Gario: "It seems that the queue from
  my destroyed barrack is still appearing". Demolishing a Barracks left its training queue on the empty plot: it went
  on training, Troop Goals counted it as queued, and Cancel All Barracks Queues (over the Barracks there are) found
  none. Each tick now calls such training off as Cancel would: the troops already trained stay, the rest is paid back,
  and the lord's journal says so (`TroopLogic.orphans`); queues already left that way go at the next tick.
- **Server time is US Central; the daily reset at its midnight** (1.36.1, Dec 29 2026). Fox: "change when daily
  reset/hero move time is, to 00:00 server time" and "The game currently shows US Eastern time, but it should show US
  Central time, since that is where I am hosting the server." `rules.serverTimeZone` (America/Chicago) is the client's
  Server time (`window.AOW_TZ`, `patch-server-timezone.py`) and the server's, and the daily reset is at
  `rules.dailyResetHour` (0) on it, daylight saving and all: 06:00 UTC in winter, 05:00 in summer (`daily.js`; before,
  00:00 UTC). Valleys' levels, NPC and Historic City refills, wild heroes moving, the daily and weekly quests, the Hall
  of Fame's weeks, the map scan and the Amulet spin ranking all turn there.
- **Building Goals uses both builders when demolishing** (1.36.1, Dec 29 2026). Gario: "I have 2 builders. The auto
  build I have it to destroy farms and then build other stuff. But it gets stuck doing just 1 builder demolishing".
  The building being demolished stays the lowest, so each step went to its plot and queued behind it while the second
  builder stood idle. Of the buildings a step could go to, it now takes the first one nobody is working on and nothing
  is queued for, else the usual one (`pick`, webbuild.js), for demolishing and raising alike.
- **Storage from research, the Mayor and valleys** (1.36.0, Dec 29 2026). Fox, after comparing the numbers: "i like
  that, implement it". A city's storage of a resource is still 10,000 plus its fields' limits raised by a %, and that
  % now adds to Stockpile's 10% a level: the resource's own research (Agriculture, Lumbering, Masonry, Mining) 10% a
  level, the capital's Mayor 1% for every 5 politics, and every valley the lord holds 1% a level for its resource
  (Grassland and Swamp half each for their two) — `rules.storageBonus`, `rules.valleys.storage`,
  `CastleLogic.storageBonus`. His example city (10 Farms, 20 Sawmills, 10 Iron Mines, research 10, a 1,000-politics
  Mayor, 33 level 10 Lakes, Deserts and Forests) holds 45.66M food, 91.31M wood and 27.51M iron, about 41 hours of its
  production. The Feasting Hall lists the Mayor's storage, the Academy names the four researches "production &
  storage", and the map's valley pop-up has a Storage row (`window.AOW_VALLEY_STORAGE`; `patch-storage-labels.py`).
- **The Movement tab's filters** (1.35.5, Dec 29 2026). Fox: "The filters need to also be on and work for the
  "movement" tab". The Reports window's Movement tab has the filter bar too: All cities (marches from or to that city),
  Player / enemy / place (start, target, the target's lord, the hero, coordinates), the mission and the status
  (Marching, Returning, Stationed), with Clear; the reports' unread/flagged choice means nothing for marches and isn't
  shown. The tab lists the lord's own marches from the client's store, so it filters them there; a march's bean names
  its target's lord (`targetKing`, `ArmyLogic.lordAt`; `patch-movement-filters.py`).
- **Hero Hunting at the Inn's price** (1.35.4, Dec 29 2026). The Inn's refresh cost 1,000 gold (`rules.innRefreshGold`)
  and a Hero Hunting in the shop 50,000; Fox chose to lower the shop's to match ("3": `webShop.prices`, 0.1 coins). With
  `innRefreshGold` at 0 a refresh now costs the shop's price (goldshop.js), not the item table's.
- **Stratagems cost the shop's price everywhere** (1.35.3, Dec 29 2026). Gario: "The shop prices are way more than
  going thru the city screen". Fox: "Shop prices are correct. Any other price menu should be corrected." A city's
  Stratagem window listed and charged a 100th of the shop's price (the item table's, without
  `rules.webShop.priceTimes`); it now uses the gold shop's (`Stratagems.price`, goldshop.js), as do Dynamite, Bernini's
  Hammer and the admin item list. Speed-ups (the Guidelines) and Merchant Fleets already charged the shop's price; the
  Inn's refresh is `rules.innRefreshGold`.
- **A capture-city gift's pack, chosen** (1.35.2, Dec 28 2026). Fox: "Players are asking to be able to choose what
  level of reward to include in the link. People prefer Ballistas and so are staying at Furstin instead of promoting
  to Prinzessin, because prinzessin gives battering rams." Before sharing a city-conquered story, the pop-up offers
  each title's Reinforcement pack up to the lord's own (every one a different troop), his own chosen to start; the
  one picked goes in the link (`GiftLinks.choices`, `gift.share` item; `patch-gift-choose-pack.py`). Other stories'
  packs are the same thing in smaller tiers, so they offer no choice.
- **Abandoning the city you're in; the map's Send Mail** (1.35.1, Dec 28 2026).
  - Gotcha: "when a city is capped and abandoned, the automation and other stuff is outta order, and a restart is
    required to get the game back in order" (the amulets' Spin said "That city is not yours."; Walls, Barracks and the
    Town Hall's Production stayed on "Loading..."). The web client kept the gone city as its current one while it
    showed the first city, so whatever asked by that id failed until a refresh. Now it moves to the city shown as soon
    as its list no longer has the current one, and a confirmed Give Up City closes the gone city's building window
    (`patch-city-gone.py`).
  - Micron: "Clicking 'Send Mail' doesn't open up the right menu to send mail (it just opens your inbox, but should
    probably open the Write page and autofill the player's name)." It now opens Write addressed to the city's lord
    (`patch-sendmail-to.py`).
- **Gift pop-ups by kind; heroes' Auto-assign** (1.35.0, Dec 28 2026). From a player (Dec 28 2026): "Would be nice to be
  able to disable certain types of popups. My heroes are leveling up a lot and I get spammed a lot with the level up
  gift popup" and "Would also be nice to have heroes auto-assign attribute points to their focus, for example auto
  assign to Attack"; Fox chose, for both, the first of the options offered.
  - Every kind of gift story can be turned off (`GiftLinks.QUIET_KINDS`, 15 kinds; before, only the amulets' top
    prizes): each pop-up has Stop these pop-ups, and Player Info has a Gift Pop-ups row whose Change lists every kind
    with a tick for each that shows (`gift.quietList`, `gift.quiet`). A kind turned off makes no story, and so no gift
    (`patch-gift-popups.py`).
  - A hero's Auto-assign, beside Attribute Points in the hero window: Off (to start), Politics, Attack or Intelligence
    (`hero.setAutoStat`, `h.autoStat`). Chosen, the points waiting go there at once, then each level's new points as
    he levels; points a Holy Water gives back wait to be placed by hand (`patch-hero-autostat.py`).
- **Only a historic hero is captured at loyalty 0 by a lord with no room** (1.34.2, Dec 28 2026). Fox: "the hero should
  only be captured if it is a historical hero". A lord with no free city slot who brings an NPC city to loyalty 0
  captures a historic hero waiting there as before (1.22.0), but no longer the city's own hero, who stays for whoever
  takes the city. 1.34.1's `heroTaken` mark is gone with it. No Capture attacks are as they were.
- **An NPC city a lord can't take stays at loyalty 0; Hall of Fame ranks** (1.34.1, Dec 28 2026).
  - Fox: "Players often try to help another play capture one, and if they accidently get the loyalty to 0, it would
    reset and any loyalty waves would be killed since the npc reset. NPC cities that cannot be captured due to
    title/city limit should stay at 0 loyalty and not reset loyalty or troop count." A lord with no room for another
    city who brings an NPC city to loyalty 0 still captures its hero (1.22.0), but the city now stays as the battle
    left it, loyalty 0, troops and defenses as they are, recovering as after any attack, so a lord with room can take
    it. Its hero, once captured, is gone until the city recovers or the daily reset (`npc.state` `heroTaken`), so later
    waves don't capture another. No Capture attacks still start the city afresh.
  - Fox: "I have since deleted that account, but now the hall of fame rank numbers are skewed." A list was numbered
    before lords no longer on the server were left out. It is now ranked among the lords still here; a lord removed
    (Delete account, Restart lord) takes his places with him (`fame.forget`), and places left by lords already gone are
    cleared (`fame.prune`), so the lists have room again.
- **Troops in valleys, and PvP treasure by what each side destroys** (1.34.0, Dec 28 2026). Fox: "Let's open it up to
  valleys. So that the retail method of farming amulets would work. Putting 2mil pults and 2mil scouts into a valley and
  having someone else hit it with 40k cavs"; "if you kill 20million resources worth of troops, you qualify ... each
  20million get's 1 roll"; "Let's open it up to both winners and losers. All that matters is value of troops killed.
  These same rules would also apply to the other items on the pvp loot table."
  - A lord can Reinforce a valley he holds (not with resources). The troops stay until called back, several marches
    stacking, their city feeding them (`armies.guestUpkeep`), and go home when the valley is no longer his
    (`checkGuests`). An attack on the valley fights them, led by the best of their heroes with the lord's research, in
    place of the valley's own garrison (which still defends it when none are there); the losses are shared among their
    armies and the wounded wait in each army's city. Scouting the valley finds them. (`rules.valleyGarrison`)
  - In a battle between lords, at a city or at a valley's stationed troops, each side, win or lose, rolls the PvP
    treasure (Aries Amulet, Adv City Teleporter, War Teleporter, Stygandr's Tools of the Destroyer) once for every full
    20 million it destroyed, valued at what it cost to train: food, lumber, stone and iron, troops and wall defenses,
    the wounded counted with the dead (`rules.battleDrops.pvpPer`, `armies.pvpTreasure`). The defending side's goes to
    the lord whose city or valley it is. One battle can turn up several of the same item. (Before, a won attack on a
    lord's city that killed a tenth of its troops rolled once.)
  - The drop table's section is "Battles between lords", in Fox's words, without the amount.
  - The web client's Troops tab lists stationed armies ("Stationed", with Recall); Recall all calls back only the
    marches going out (`patch-troops-stationed.py`). The map already offered Reinforce on your own valleys.
- **Open All in the amulet window** (1.33.0, Dec 27 2026). Fox: "The amulet menu should have an "open all" button. So
  players don't have to always input a number." Beside Fast Open, Open All opens every one owned of the amulet chosen
  the same way (one at a time, no animation, then the prizes won), and while either runs the window counts them
  ("Opening amulets… 37 of 105"). The footer's buttons take a little less padding so it fits. An amulet spun one at a
  time (`amulets[id].watchSeconds`) has neither (`patch-amulet-openall.py`).
- **Auto Farm Items' Enable all and Disable all can be seen** (1.32.1, Dec 27 2026). Fox: "I think the all enable and
  all disable buttons are not visible". That window places every control absolutely, and the two buttons 1.29.0 added
  had no place of their own, so they sat behind its title at the top left. They now sit in a row under the
  Enabled/Disabled button, as wide as it, and the window is 42 px taller to hold them (`patch-autofarm-allbtn.py`).
  Troop Goals' and Building Goals' were in a row by their toggle already.
- **Hero tiers: Historic City rulers, Legendary Ring heroes and Kings and Queens** (1.32.0, Dec 27 2026). Fox, at max
  level with no gear or buffs and every point in one attribute: "18 HC = 500 max base stat and 500 leadership, 16 HC =
  450 ... 450, 14 HC = 400 ... 400, Ring = 350 max base stat and 200 leadership", the top historic heroes as they are
  (250 and 300), "King = 200 max base stat and 150 leadership". Rulers' base politics, attack, intelligence and
  leadership are 351, 301 and 251 (were 176/226, 151/201 and 126/176; `historic.rulerStats`), plus 149 level points
  and 1 leadership a level. A Ring hero keeps 2 points a level, and his rolls go 50 to 112 (were 50 to 190;
  `ringHero.max`); his leadership is 81 plus 1 a level (`ringHero.leadership`; it was his level), 200 at 120, so he
  leads a full march. A King or Queen keeps 101 in each attribute, and his leadership is 51 plus 1 a level (was 26;
  `royalHero.leadership`). Ring heroes already made, and a roll waiting in Recruit Hero, come down to 112 in any
  attribute above it, their points kept; hired rulers and Kings and Queens take the new numbers when the server starts.
  A Historic City still defends with its own hero (`historicGarrison.hero`). The Gold Helms' text in the web client
  says leadership 51 (`patch-royal-leadership.py`).
- **Who's online in the alliance's Members tab; Last Online** (1.31.1, Dec 27 2026). Fox: "In the alliance member tab
  only, member names should be displayed as green if that player is currently online. Also there should be a column to
  show when players were "last online"". The member list (alliance.getAllianceMembers) now says whether each member is
  online and when he last was (p.lastOnlineAt: set when he disconnects, and every minute while he's on; before 1.31.1
  nothing recorded it, so a lord not seen since shows when he last signed in). The Members tab greens an online
  member's name (`patch-members-online.py`); its Last Online column ("Online", or so many minutes, hours or days ago)
  and the sort by it were the client's own, shown once the server sends these.
- **Gear stars give 2 points each; web market trades in the activity log; the Investigate page's totals** (1.31.0, Dec 27
  2026). Fox: "let's go ahead and make the changes to the stats of gear and stars we discussed previously": the gear
  half of 1.27.0's shelved rebalance (a worn piece adds its level and 2 points a star, so 15 pieces at level 10 and 15
  stars add 600, where live's table gave 569.7; the Gear page's table and the web client's tooltip,
  `patch-gear-stars.py`). The hero tiers stay on `shelf/rebalance-1.27.0`. Fox: "The market trade log isn't working in
  the admin panel": only the Flash client's market wrote there; the web market's trades between two lords now do too
  (what the taker gave and got, from whose offer), shown on Activity > Market trades with the rate. Trades before
  1.31.0 weren't recorded. And "when investigating an account, I want to be able to see the total troop count at the top
  of the investigate page just like it shows in-game ... and total resources": a Total troops table beside the
  summary (every city's troops at home and every army out, by kind, as the game's Total Troops counts them) and his
  food, lumber, stone and iron in all cities.
- **Recall all in the Troops tab** (1.30.0, Dec 27 2026). Fox: "can we get recall all button next to the troop
  movements ... one big button matching the length of all the waves". When two or more of the city's marches can be
  recalled (those going out, which have their own Recall), a button right of the side panel's march list, as tall as
  the list, asks first ("Recall all N outgoing marches from this city?") as one march's Recall does, then recalls each
  (army.callBackArmy) and says how many if any couldn't be. On the phone layout it's a bar under the list. Client:
  `patch-recall-all.py`.
- **Troop Goals' city list says which cities have it on; Enable all and Disable all** (1.29.0, Dec 27 2026). Fox: "Add
  the (On) that is on the Building and Autofarm menus to the troop building menu as well. Also add an (enable all) and
  (disable all) button." Troop Goals' replies carry the lord's cities and which have it on, for "(On)" in its city
  list as in Building Goals' and Auto Farm Items'. Each of the three windows has Enable all and Disable all beside
  its switch (troopgoal / buildauto / automation.setEnabledAll, game.setAllCities): the city's own settings are
  saved first, as the switch does; Enable all turns it on in every city that can, and its message names the ones that
  can't and why (no Barracks; no buildings in its goals; no Rally Spot or no target ticked). Client:
  `patch-enable-all.py`.
- **The Christmas castle's map tile in its own size; the Christmas Castles' own buff icons** (1.28.1, Dec 26 2026). The
  map tile `art/tiles/castleChristmas.png` is retail's animation 265 (MapExtra.swf's halloCastle) at the web client's
  scale (0.94 of retail's, as its castle4 is of CastleLv4), 92 x 129, drawn 7,-62 from the tile's spot as retail draws
  it beside its castles (`patch-christmas-tile.py`; 1.26.4 had lent it the Halloween castle's box). And Fox: "can we
  seperate the halloween buff icon and the christmas buff icon? we should use a miniature version of the christmas
  castle item icons for the buff and adv. buff." The buff bar shows a Christmas Castle's buff with the Christmas
  Castle's item icon (shop/christmascastle.png, christmascastleadv.png for the Adv), a Haunted Castle's with the
  Halloween castle as before (`patch-christmas-buff-icon.py`).
- **Stratagems cost 100 times as much; the ones lords own are removed** (1.28.0, Dec 26 2026). Fox: "Stratagems are way
  too cheap compared to their value. Increase the gold price of all of them by 100x" and "i want to remove all
  stratagems that players currently own". The 22 stratagems cost 5,000,000 to 100,000,000 gold (were 50,000 to
  1,000,000), in the shop and when bought as they're used (rules.webShop.priceTimes; selling one back gets 2% of
  that). At the first start of 1.28.0 every stratagem in every lord's items is removed, once (game.clearStratagems;
  the log names each lord and how many); stratagems already in effect on cities and armies run on. No refund.
- **1.27.0's rebalance shelved** (1.27.1, Dec 26 2026). Fox: "Shelf the change for now. I want to get some feedback
  from my players." Gear stars, the Historic City rulers, the King and Queen and the Legendary Ring's roll are as in
  1.26.6 again (rulers lords hold and royal heroes follow at startup; a Ring roll already brought down to 156 stays
  there). The rebalance waits on the branch `shelf/rebalance-1.27.0`, with its client patches (`patch-gear-stars.py`,
  `patch-royal-text.py`). Open question for it: Ring heroes get 2 points a level to 120, so a top roll (156 + 238)
  still outranks a level 18 ruler (201 + 149); with 1 a level the tiers come out 25 apart as Fox planned.
- **Gear stars give 2 points each; the hero tiers rebalanced** (1.27.0, Dec 26 2026). Fox: "gear gives +1 stat point
  per level (it already does this). And it will give +2 stat points per star ... So that a maxed out gear set will
  provide 600 bonus stats, compared to the 569.7 bonus stats it gives now." A worn piece adds its level and 2 points a
  star (equipment.js STAR_POINTS; the Gear page's table and the web client's tooltip, `patch-gear-stars.py`), so 15
  pieces at level 10 and 15 stars add 600. And: "The new tier list should be 18HC > 16HC > 14HC > Ring > HH > Queen."
  The Historic City rulers' politics, attack and intelligence go up 25 (level 14 151, level 16 176, level 18 201;
  leadership as it was; rulers lords hold follow at startup), the King and Queen's to 126 (the Gold Helms' texts too,
  `patch-royal-text.py`), and a Legendary Ring's top roll down 34 to 156 (a roll waiting from before comes down to it;
  Ring heroes already made keep theirs).
- **The Christmas look only from the Christmas Castles** (1.26.6, Dec 26 2026). Fox: "The visuals from the christmas
  castle should come from the christmas castle item buff, and the christmas castle advanced item buff." The Haunted
  Castles give the same buffs (HauntedCastleBuf, HauntedCastleAdvBuf) and their bonuses, but no longer the Christmas
  Walls or map castle: a lord using a Christmas Castle or Christmas Castle Adv gets the look until the end the buff
  then has (p.christmasLookUntil; items.christmasLook). The web buff list marks a Christmas Castle's buff (look:
  "christmas") for the town view (`patch-christmas-look.py`). A castle buff running at the first start of 1.26.6 came
  from the holiday shop's Christmas Castles, so it keeps the look.
- **A War Teleporter landing on a historic hero's barbarian city sends him elsewhere** (1.26.5, Dec 25 2026). Fox: "If a
  player uses a war teleporter to teleport their city to a location where a historical hero is, that hero should move
  to a new location. Currently the hero stays in the same location, but isn't accessible." He moves to another
  barbarian city at once, keeping his points; as at the daily move, Enquire Details about him goes. One already left
  under a lord's city moves at startup, now with his points too (before, the startup move gave him new ones).
- **The Christmas Castle's look** (1.26.4, Dec 25 2026). Fox: "when the castle buff is applied the city does not take
  on the appearance of a larger christmas castle". While a lord has the Christmas (or Haunted) Castle's buff, his town
  view's Walls are retail's Christmas Walls (animation 266 in the art server's fla/aniInfo.txt: dynamic/Walllvl5.swf,
  wall5Ani; the picture `art/flash/ui/town/wallChristmas.webp`, drawn where retail draws it), and everyone's map shows
  his ordinary cities as the Christmas castle (`art/tiles/castleChristmas.png`; retail's 265, MapExtra.swf's
  halloCastle), over the skin he chose, until the buff runs out. Each only when its picture is in the art folder (the
  server looks again every minute); without it, the ordinary look. Client: `patch-christmas-castle.py`.
- **Scouting a lord: defenses and hero with the troops, population and loyalty with the resources** (1.26.3, Dec 25
  2026). Fox: "Defenses are part of troops, hero is part of troops, population and loyalty are part of resources." A
  lord's level 1 report (and up) shows his population and loyalty with the resources; level 4 shows his defenses and
  defending hero with the troops. The Battle Calculator loads a lord's defenses from a level 4 report again.
- **Scouting a lord: retail's four reports** (1.26.2, Dec 25 2026). Fox: "what the winner sees should match retail.
  There are only 4 levels of report. Level 1 is Resources only. Level 2 is Resources and Building levels. Level 3 is
  Resources, Building Levels, and Technologies. Level 4 is Resources, Building Levels, Technologies, and Troop Counts."
  The winner of the Scouts' fight at a lord's city gets level 4 when his Informatics is at least the other lord's
  (as each counts in his city: its Academy), level 3 one below, level 2 two below and level 1 three or more below
  (rules.scouting.lordReveal; 1.26.1's seven steps are gone). Gold counts with the resources. A lord's report no
  longer shows defenses, the hero, population or loyalty, so the Battle Calculator asks for his defenses to be typed
  in when it loads one. NPC cities and valleys are unchanged.
- **Wage War without Declaration starts the war at once; the War Declaration tab as on retail** (1.26.1, Dec 25 2026).
  Fox: "Using wage war without declaration should make you either pick a target with coordinates, or you can use it by
  clicking on the target city first and selecting stratagem. Using it should instantly put you at war with the person.
  Wars between players last for 48 hours and should show on the war declaration tab." Used on a lord (from his city's
  Stratagem button, or now from My Items with the target city's X and Y, as the other stratagems on another lord's
  city), it puts you at war with him at once for 48 hours (a war being prepared between you begins then); before, it
  only made a war you declared within 15 minutes skip the preparation. The side panel's tab is "War Declaration", its
  bars purple while a war is declared and red in wartime, as his retail screenshots.
- **Scouting needs no war, but not your own or a friendly alliance** (1.26.1, Dec 25 2026). Fox: "You should always be
  able to scout someone regardless of war status. Unless they are in your alliance, or an alliance that has been
  marked as at friendly." Scouts can't be sent at a lord of your alliance or one yours set friendly (his cities or
  valleys), and the city window hides Scout there; anyone else can be scouted, war or not (Beginner's Protection and
  vacation as before).
- **Scouting a lord: equal Informatics sees everything** (1.26.1, Dec 25 2026). Fox: "Scouting an enemy player should
  result in a scout battle, with the victor getting a report depending on the difference in informatics level. If both
  players are equal level informatics, the victor should get a full report, otherwise they would get information
  appropriate to the level difference, same as with NPC cities and valleys." Scouts still fight the city's Scouts
  (with none at home, or the gates closed, the scout wins outright). The winner now sees everything when his
  Informatics (as it counts in the city he sent them from: its Academy) is at least the other lord's; before, equal
  Informatics saw nothing. Each level below takes one thing away, in an NPC city's order: 1 below no technologies, 2
  below no hero, 3 below no troops, 4 below no defenses, 5 below no resource fields, 6 below no population, loyalty
  or gold, 7 or more below only the resources (rules.scouting.lordReveal).
- **Attacking another lord takes a war** (1.26.0, Dec 25 2026). Fox: "Players should not be able to attack each other
  unless they are at war. War delcarations should take 30 minutes unless the wage war without declaration stratagem is
  used. Players in the same alliance should not be able to attack each other. Players in alliances that are allied
  should not be able to attack each other. Players in alliances that are neutral with each other should have to
  declare war. Players in alliances that have declare war on each other can freely attack each other."
  `rules.war.required` is on again (off since Nov 25, "Attack anytime"): a lord's city can be attacked (or colonized)
  only at war with him, which begins 30 minutes after Declare War (at once under Wage War without Declaration) and
  lasts 48 hours, both lords attacking; or when his alliance is one yours has set hostile. Never your own alliance or
  a friendly one. A valley or flat a lord holds goes by the same rules (`rules.war.valleys`), and armies already on
  their way are turned back on arrival if there's no war. The web client's city window shows Declare War where Attack
  would go (it asks first, then declares), and says when the war begins and when it ends.
- **Transporters stay out of the fight** (1.26.0, Dec 25 2026). Fox: "Transporters should only ever die if all other
  troops have died, they don't really engage in combat with normal troops." Nothing aims at transporters (troops,
  archer's towers, the walls' trebuchets) while any other troop of their side is left (`rules.battle
  .transportersShielded`); his NPC 10 food wave's 2,000 had lost 169 to the trebuchets, which go for siege engines
  first.
- **Gear research says the star is kept** (1.25.1, Dec 24 2026). Fox: "Fix the message when leveling up gear. Star level
  does not drop when gear is upgraded." The Workshop's research confirmation said the live game's "lowers its current
  star by one"; Age of War keeps the star (`rules.gear.keepStars`, since Dec 1), so it now says the current star is
  kept and the maximum goes up by one (up to 15). The research bean carries `keepStars`, and the old message comes
  back only with that rule off.
- **Raffles** (1.25.0, Dec 24 2026). Fox: "Let's build in a raffle mechanism. I want the announcement of the winner to
  happen in-game. I also want every player to get 1 entry ticket that they use to enter." The admin page's new Raffle
  tab opens one: a name, up to 5 prizes in the order they're drawn (first a Silver Amulet, then a Bronze Amulet by
  default) and the draw's date and time (UTC). Every lord gets one Raffle Ticket in My Items (Age of War's own item,
  with its own icon) and a System mail saying what it's for, and so does every lord founded before the draw; opening
  it is announced in World chat and on the Newsboard. Using the ticket enters him: one entry an account, every entry
  the same chance. A day and an hour before the draw the server is reminded. At the draw time, or with Draw now, the
  winners are picked at random among the entrants, one prize a lord, leaving out banned lords and any the admin took
  off (the tab lists the entrants, with any other entrant each shares a browser or address with). Each prize goes in
  its winner's My Items with a mail, the winners are announced in World chat and on the Newsboard, and every other
  entrant gets a mail with the result; unused tickets are taken back. One raffle at a time; the tab can also cancel
  it, and lists past raffles and their winners (`server/src/game/raffle.js`).
- **Save to Multiple Cities** (1.24.0, Dec 24 2026). Fox: "instead of a checkmark to save a setting to all cities,
  make it a button that says "save to multiple cities" and then the player can select which cities to save that
  setting to". Troop Goals, Auto Farm Items and Building Goals lose their Apply to all cities box for a Save to
  Multiple Cities button: it lists the lord's cities to tick (this city always among them, with Select All and Clear)
  and saves the window's settings to those; each city keeps its own on/off (and in Auto Farm Items its heroes). Save
  Goals and Apply save the city on show alone. (`cityIds` on each save, `game.saveCities`; `applyAll` still works.)
- **Building Goals: Auto complete when under 5 minutes** (1.24.0, Dec 24 2026). Fox: "In the new building menu, include
  a checkmark for "auto complete when under 5 minutes"". With it ticked, a building or demolition in the city is
  finished for free as soon as it has 5 minutes or less to go (`rules.freeSpeedupSeconds`): the free finish the lord
  could click himself, taken for him within a few seconds, for his own work too and whether or not Building Goals is
  on. None where the free finish is off for buildings (`rules.freeSpeedupOff`). Saved as it's ticked
  (`buildauto.setOptions`), and copied by Save to Multiple Cities.
- **Building Goals** (1.23.0, Dec 24 2026). Fox: "Can we expand the automation feature and add a feature for buildings?
  I want to be able to select que limit, which buildings, and how many. And it should be able to build and
  downgrade/delete buildings." A third Automation card, Building Production, opens Building Goals: for each city, up to
  20 rows of building type, Count and Level, each with Remove extra ("If a player had 20, it would demolish until they
  only had 10 remaining"). The rows take turns, one step each: with Remove extra, the lowest extra building loses a
  level; else a missing building goes up on a free plot; else the lowest kept one is raised a level; else, with Remove
  extra, one above the level is lowered a level. What the city has counts the work under way and in its queue. A free
  builder starts a step at once; with the builders busy it is queued (and paid for) as when the lord queues it, up to
  the city's Queue Limit of entries Building Goals put there, which carry the automation mark in the build queue. A
  step the city can't pay for, or that needs another building or research, waits while the other rows go on, and its
  row says why. The Town Hall and Walls are only ever raised, and a Bernini's Hammer is never bought for it. City
  picker, on/off and Apply to all cities as in Troop Goals (`buildauto.*`, `server/src/game/handlers/webbuild.js`;
  `c.buildAuto`).
- **Auto Farm Items: City picker and Apply to all cities** (1.23.0, Dec 24 2026). Fox: "the autofarm should be able to
  cycle through cities more quickly configure and activate them, similar to how the troop production does". A City
  dropdown at the top of the window switches it to another city (the cities where it is on say so), and with Apply to
  all cities ticked, Apply copies the city's ticked targets, valley types, waves per target and Auto Abandon Valley to
  every city; each keeps its own heroes and its on/off.
- **Buy up to 9999 at once in the shop** (1.23.0, Dec 24 2026). Fox: "increase the max amount of items purchasable
  from the shop to 9999 from 999". The Purchase window's quantity box takes four digits (the server already sold up to
  9999 at a time).
- **Capture a city's hero without No Capture** (1.22.0, Dec 24 2026). Fox: "Just hitting the city normally and getting
  the loyalty to 0 should capture the hero. This way people with max city slots don't have to drop a city, and don't
  have to fight full troops to capture it." A normal attack that brings an NPC city to loyalty 0 still takes the city
  when the lord has room for it (and its hero with it); when he has none, its hero is captured as with No Capture (a
  historic hero still needs its quest and portrait, and a Feasting Hall seat), the city starts afresh, and the report
  still says why the city wasn't taken. Historic Cities are as before. `rules.npcConquest.captureWhenFull` (false: the
  old way).
- **Nine new historic heroes** (1.21.0, Dec 24 2026). Fox picked them from the candidates sheet, with their portraits:
  King Pyrrhus of Epirus (885), King Charles XII of Sweden (895), Prince Eugene of Savoy (896), the Duke of Wellington
  (897), Cao Cao (914), Guan Yu (915) and Tran Hung Dao (919), with the sheet's stats and biographies, and Liu Bei
  (931, 88/85/72/128) and Sun Quan (932, 92/78/80/128), new to it. 717 heroes in all (572 wait in NPC cities), in
  `server/src/data/historic-heroes.csv`; a running world places the new ones at its next start. Each needs its portrait
  at `art/heroes/<ID>.png` (the 100x100 fire-background icons sent with this version). The automation's waves-per-valley
  check now takes either of two valleys as near as each other.
- **The Debug menu opens for every lord** (1.20.6, Dec 23 2026). Fox: opening a lord's debug menu from the admin page
  gave "Open this page from the admin page". The admin page linked to it by the lord's name, and the debug page looked
  that up as a login, so a lord named apart from his login (after a New ID, say) wasn't found. The admin page now links
  by the lord's id, the debug page's buttons and forms keep it, and `/coins?user=` takes a login or a lord's name.
- **Coordinated Attacks is now Auto Farm Items** (1.20.5, Dec 23 2026). Fox: '"Coordinate attacks" should be changed
  to "Auto Farm Items"', with the description "Automates item farming by resetting NPC troop counts after every wave.
  Does not affect loyalty at all." The Automation chooser, its window, its headings, its drop-rate note and the button's
  tooltip use the new name (`extras/patch-auto-farm-name.py`), as do the drop table page, the barbarian-city quest's
  hint, the admin activity filter and the server log.
- **The Workshop keeps its gear list while you add stars** (1.20.4, Dec 22 2026). Fox: "sometimes when starring or
  upgrading gear, then closing the star menu, the workshop won't load the gear properly, it will blink a few times."
  Each star try (and each finished gear research) sent an update for every hero wearing any gear, and the Workshop
  reloaded its whole list for every one: for a lord with ten cities about a hundred requests a try, into the server's
  speed limit, which refused them (emptying the list: "This Workshop can research no equipment yet.") and at worst
  closed the connection. The server log had 690 of its 694 speed-limit warnings since Dec 15 within 30 seconds of a
  star try. Now only the heroes who wear that gear are updated, and the Workshop runs one reload at a time (updates
  that come in meanwhile get one more after it) and keeps its list when a reload fails, trying again after a pause
  (`extras/patch-workshop-refresh.py`).
- **Build NPC from any of your cities** (1.20.3, Dec 21 2026). Nap: "when built npc's vanish after 7days your city
  holds the flat but you cant rebuild, need to abandon the flat a recap it." A raised barbarian city turns back into
  the flat of the city that raised it, and only that city could raise another, though the flat window offers Build
  NPC from any of the lord's cities (valleys are shared). Now it raises one on a flat any of his cities holds, whichever
  city he has open; the flat goes back to the city that held it.
- **Alliance events and war reports in UTC** (1.20.2, Dec 21 2026). Fox: "Alliance events are also in unix time." The
  Alliance window's Events and War Reports tabs show their times as "2026-12-21 03:46 UTC" too
  (`extras/patch-alliance-utc2.py`, after `patch-alliance-utc.py`).
- **Inn heroes cost gold only, as shown; alliance times in UTC** (1.20.1, Dec 21 2026). Fox: a level 64 hero's Recruit Hero window listed "Gem
  2", though "recruiting normal heroes from the Inn should only ever cost gold". The Inn's offers went out with what
  persuading a captive of that level takes (medals above level 50), which hiring never charged; they now carry none.
  And the Alliance window's applications and invitations show when they were made in UTC ("2026-12-20 18:56 UTC"),
  not as raw Unix milliseconds (Fox: "guild application menu should show UTC"; `extras/patch-alliance-utc.py`).
- **New portraits, as often as you like** (1.20.0, Dec 20 2026). Fox: "Players should be able to change their portrait and
  name however many times they want. Changing it should consume a 'new id' item. And if a player changes their portrait
  from male to female, their queen should become a king and vica versa." The portrait could be changed once, free; now
  as often as the lord likes, a New ID each time (the Shop's Items tab), as the lord name already was. The same
  portrait again is refused at no cost. A change of sex turns every royal hero the lord has, in every city: a Queen
  becomes a King with the King's portrait (the default name too; a name he gave stays), and the other way, and his
  unopened Queen's (or King's) helms become the other kind. The Player Info window's Change Portrait pane says what it
  costs and how many New IDs he has, its Change off without one (`extras/patch-face-newid.py`).
- **Valley flags for all your cities** (1.19.6, Dec 20 2026). Fox: "The flag that shows on a valley when you own it
  should display for every city you own since valleys are shared to the entire account." The world map asked for the
  current city's valleys only; it now asks for all of the lord's (`field.getCastleFieldInfo` with `all`, as the Town
  Hall's Fields tab does), so his valleys are flagged whichever city he is looking from (`extras/patch-map-valley-flags.py`).
- **A historic hero's owner, wherever he goes** (1.19.5, Dec 20 2026). Nap captured King Burebista of Dacia, moved him to
  another of his cities and gave the first city to Parthix; /heroes then said "Serving Parthix", the record still
  naming the first city. The record now moves with a historic hero whenever he changes city (an army's hero staying in
  the city it reached, a conquest, a lost city's heroes moving on), and /heroes and the Inn check he is still in the
  recorded city, finding him (and fixing the record) if not.
- **Grievance tops out at 100** (1.19.4, Dec 20 2026). Fox: "city grievance should be capped at 100, just like loyalty."
  The battles that lower a lord's city's loyalty and Inundate with Rumors no longer take a city's grievance past 100,
  a city already over it comes down to 100 the next time it settles, and the client is never shown more.
- **A historic hero's owner, as it is** (1.19.3, Dec 20 2026). Fox: /heroes said Rajaraja the Great was "Serving roydale"
  while Napoleon had him, and the Inn's search didn't find him. The server's record of who holds each historic hero
  (what /heroes and the Inn go by) didn't follow him between lords: captured by another lord's city, brought back by a
  Stone of Finding after his captor had persuaded him, or released with no home to go to (he was then lost for good).
  It now follows him each time. At startup every record is checked against the Feasting Halls: a wrong one is put
  right (logged), one for a hero no lord holds sends him back to the world, and a hero two lords hold is logged as a
  warning for the admin (the record following the higher level copy). A historic hero left in a city's Inn from old
  saves (innHistoric) whom a lord holds can no longer be hired as a second copy. The Inn's Hero Search now also finds
  heroes lords hold, free, saying whom they serve (or who holds them captive).
- **The Inn finds Historic City rulers** (1.19.2, Dec 20 2026). Fox: "heroes that are in a level 14,16,18 NPC city should
  still be able to be searched in the Inn Folk Hearsay." The 145 heroes ruling the level 14, 16 and 18 Historic Cities
  were out of the Inn's reach while the NPCs held their cities. Now, while they do, the Hearsay and the Hero Search
  include them ("Rumour has it ... rules a Historic City somewhere in ..."), and Enquire Details names the city and its
  coordinates. It gives no portrait and the Inn offers no quest for them: whoever takes the city gets its ruler, bound
  to it, as before. A ruler serving a lord stays out of the Inn's lists.
- **Alliances of up to 5** (1.19.1, Dec 20 2026). `rules.alliances.memberCap` goes from 3 to 5 (Fox: "increase the
  alliance member count cap to 5"), and with it the "Member Enrichment" quest for an alliance of 5 is offered. A
  `memberCap` in `data/rules.json` still wins over this default.
- **A Defender for each city** (1.19.0, Dec 19 2026). Fox: "Let's have the other cities use the old mayor slot as the
  defender slot. So players will have to select a defender for each city." Each city other than the capital has one
  post, its Defender: the hero there leads its defence (attacks, colonies' suppression battles, and what a scout sees),
  and a city without one fights with no hero, an ally's stationed hero no longer stepping in
  (`rules.cityDefenders`; false: every city as the capital). The capital's defence stays with its strongest hero at
  home. A Defender stays home while he holds the post, as officials do; a city that becomes the capital loses its
  Defender. The Feasting Hall shows a Defender card beside the capital's officials (Appoint / Change / Remove, with the
  hero picker), a hero there has Make Defender, and a Defender's tag is green; the Flash client's promote and
  discharge use the post too. Lords with other cities get a report once (`extras/patch-city-defender.py`).
- **Policies on an unclaimed Historic City** (1.18.10, Dec 19 2026). A Historic City using policies on an unclaimed one
  below it (a 14 on an NPC 12, a 16 on an NPC 14, and so on) gets Tax Imposition, Population Redeployment and Food
  Levy, as on live (Fox). The server already allowed just those; the Policies window listed all five whatever the
  target, and the map showed its Policies button on unclaimed Historic Cities of the lord's own level or higher. The
  window now looks up its target as the coordinates change: an unclaimed Historic City gets those three, with a line
  saying why, and one at or above the issuing city's level is refused before anything is pressed. The map shows
  Policies there only to a Historic City above it (`extras/patch-hc-policies.py`).
- **Male / Female toggle on /heroes** (1.18.9, Dec 18 2026). The Historic Heroes page has an All / Male / Female toggle
  beside its sort buttons (it works with the search and the sorting, and its count says "female heroes" and so on);
  `/heroes.json` now gives each hero's `female`, from the roster's Sex column.
- **One-way Time counts the camp** (1.18.8, Dec 18 2026). The march window's One-way Time showed the march alone while
  Arrival (server) already added the camp time (Fox: "Camp time should also change the one-way time displayed"). It
  now shows the whole way there, camping or waiting for an "Arrive at" time included, with the march and the wait in
  its tooltip (`extras/patch-oneway-camp.py`).
- **March limit shown as the server holds it** (1.18.7, Dec 18 2026). A level 14 Historic City's march window showed a
  March limit of 156,250 at Rally Spot 10, but marching more than 150,000 was refused. The client had its own factor
  by power level, 1.25 a step (1.25, 1.5625, 1.953125, 2.44140625), where the server uses 1.25, 1.5, 2 and 3 (150,000
  is right, Fox). The castle bean now carries the city's `marchFactor` (a castle theme's 0.25 included), and the
  march window works the limit from it exactly as the server does (`extras/patch-march-limit.py`).
- **Empty plots that couldn't be built on** (1.18.6, Dec 17 2026). A mobile player tapping an empty plot got the
  Building window's "This plot is now empty." with only Close, instead of the build list. The Town and City views
  opened that window whenever the build queue had anything for the plot, but it only shows a queued new building;
  what was there was the later level of a queued building that had been called off, left waiting for a free builder
  to be dropped. Calling off a queued entry now takes that building's later queued levels with it (cost back), any
  such leftovers go when the city's timers run (on login too), and the plot tap opens the build list unless a new
  building is queued there (`extras/patch-empty-plot.py`).
- **Ranged troops close in on archers that out-range them** (1.18.5, Dec 17 2026). A player found his 120,000 ballistae
  losing more with more hero attack on a level 12 Historic City: 9,319 at 500, 14,368 at 1,010, 44,662 at 600. Having
  cleared the city's cavalry sooner, the ballistae had stepped up to where its archers (2,340 range behind the walls)
  could shoot them and they (2,100) couldn't shoot back, then kept shooting the warriors marching in while the archers
  fired every round. Ballistae and catapults that enemy ranged troops can shoot but can't reach now step toward them,
  even with other enemies in range (`rules.battle.rangedCloseIn: 'siege'`; archers stay put, as in Fox's live level 14
  Historic City battles); his hero loses 9,319 from 575 attack up. (A narrow band just
  above where the ballistae first step forward, 525-550 for him, still lets the warriors reach them once.)
- **Trebuchets and archer's towers refitted against ballistae** (1.18.4, Dec 17 2026). The same 120,000 ballistae on a
  level 12 Historic City, run through dxcalc with the city's trebuchets, towers and archers each taken out in turn:
  they kill 2,260, 2,349 and 5,431 of its 10,040, about 22% under the retail report's 12,798 all through. Ours killed
  9,200, 5,528 and 7,132. Defensive trebuchets no longer do triple damage to siege engines
  (`rules.battle.trebuchetSiegeBonus: 1`; they still aim at them first), and archer's towers hit softer
  (`towerScale` 0.2, as m3.101's fit had it). The battle now loses about 13,200 in dxcalc's 33 rounds, with each
  share near the retail-sized split; it is in the tests.
- **Historic City troops without the merged servers' star set** (1.18.3, Dec 17 2026). A player's retail report from
  2012 (an original server): 120,000 ballistae on a fresh level 12 Historic City lost 12,798, and dxcalc, with the
  city at 0 stars, gives 10,040; here they lost about 52,000, because 1.17.0 gave the city's King or Queen a 5-star set
  (+50% life to its troops), fitted to Fox's battles on CC2, a merged server. Original servers' rulers have none
  (`rules.historicGarrison.hero.stars: 0`), which brings that battle to about 21,000; the CC2 fit stays in the tests
  as a merged server's. The rest of the gap (trebuchets' UNVERIFIED triple damage on siege, a volley from the city's
  archers, the archer's towers as the ballistae come up to the walls) is still open.
- **Historic City Ballistae as many as its Catapults or Rams** (1.18.2, Fox, Dec 17 2026: "our ballistae numbers are
  wrong. they should be the same as the pults or rams"). A level 12 Historic City has 14,640 of whichever siege it
  rolls and a level 14 36,600; their Ballistae had a merged server's 108,444 and 271,111. The calculator's presets
  follow.
- **Historic City siege back to the original servers' counts** (1.18.1, Fox, Dec 17 2026: "the numbers we have before
  for HC12/14/16 mechs were correct. We were using the original server values. What we changed them to was the server
  merge values."). A level 12 Historic City again has 108,444 Ballistae but 14,640 Catapults or Battering Rams, a level
  14 271,111 Ballistae but 36,600 Catapults or Rams, a level 16 91,500 Catapults and a level 18 183,000; 1.17.0-1.18.0
  had a merged server's (CC2's) counts. The calculator's presets follow.
- **The winter holiday event** (1.18.0, Fox, Dec 17 2026: "every single attack hit to have a 0.1% chance to drop the
  relic of krampus item. These items will be able to be turned in for items in the shop in the holiday tab"). Until
  Jan 6, 2027, every attack (on a valley, a barbarian or Historic City, or a lord's city; won or lost) has a 0.1%
  chance to find a Relic of the Krampus, the client's own item, with no daily cap; it shows with the battle's treasure
  in the report and the journal. A Coordinated Attack's chance is halved, like every drop. Until Jan 13 (Fox: "Drops
  end Jan 6, shop stays a week"), the shop's Holiday tab sells holiday goods for relics, one at a time: Christmas
  Castle Adv 20, Christmas Castle 5, Christmas Chest 6 (one of its five holiday sets; no key needed), Santa's Milk and
  Cookies 2, Christmas Gift 1, Snowball Pile 1. All of it is in `rules.winterEvent` (`winterEvent.js`); to end the
  event early set `dropsUntil` and `shopUntil` to `null` in data/rules.json. The web client's shop shows a tab's
  prices, coin and count in that tab's token and buys with `shop.buyHoliday` (`patch-holiday-shop.py`; Halloween's
  Pumpkin Tokens work as before).
- **Historic City siege at retail strength** (1.17.1, Fox, Dec 16 2026: "I think the numbers we originally used were
  retail beta numbers. 108444 is correct count for a 12 and 271111 is the correct count for a 14"). A level 12
  Historic City now has 108,444 of whichever siege it rolls (Ballistae, Catapults or Battering Rams) and a level 14
  271,111, as many as their cavalry; Catapults and Rams had the beta's 14,640 and 36,600. A level 16 has 410,825
  Catapults (Fox's battle report of a fresh one, which matched every other row), not 91,500. Level 18, every row of
  which is a level 16's doubled, gets 821,650 (unverified; 183,000 before). The Battle Calculator's presets follow.
- **Battles refitted to retail Historic City fights** (1.17.0, Fox, Dec 16 2026: "match retail as closely as
  possible"). Fox's waves on a level 14 Historic City on CC2 (150,000 of one or two kinds under five heroes, each
  report showing the garrison it met) showed two things the battles got wrong. Melee troops now hit the closest enemy
  in range and, of those as close, the one with the most combined attack (count × attack), as the Age II battle guide
  has it, not the fastest: a wave that met the city's swordsmen went on into its warriors in the same battle
  (`rules.battle.meleeTarget: 'closest'`; `'fastest'` restores the old rule). And a
  Historic City's King or Queen wears a 5-star gear set, which gives the city's troops their star-set life bonus
  (`rules.historicGarrison.hero.stars`); without it attackers killed 1.2-1.5 times what they did live. Eight of the
  battles now end in live's number of rounds with 0.90-1.04 times live's kills. A level 14 Historic City that rolls
  Battering Rams has 271,111 of them (Fox's scout report), not 36,600. The Battle Calculator's Historic City presets
  and scout loads fill in the ruler's stars (the web client keeps them: `patch-calc-stars.py`), so it fights them as
  the map does. Still open: archers on a Historic City whose swordsmen are gone lasted 2 rounds longer live and never
  hit its archers. The same tests settled two questions about decoys: archers shoot the enemy's ranged troops before
  closer melee troops (live, not "whatever comes into range first"), and these battles can't tell whether damage
  left over after a small stack dies carries on.
- **Raise a barbarian city without waiting for the wave to get home** (1.16.5, Nap, Dec 14 2026: "can you fix building
  npc's so that you dont have to wait for your wave to return before you build the npc"). Raising a barbarian city on
  a held flat (`city.buildNpc`) was refused while any army had the flat as its target, and the wave that took the
  flat keeps it as its target on the way home. Now only an army still on its way there stops it; a returning army
  needs nothing from the flat (it brings its troops and loot home either way).
- **No gift pop-ups when rolling amulets, if a lord wants** (1.16.4, Fox, Dec 13 2026: "when rolling amulets add an
  option to ignore facebook popups"). The amulet window has a "No gift pop-ups" checkbox above its buttons, and an
  amulet story's pop-up has a "Stop amulet pop-ups" button (the pop-up covers the screen, so after a Fast Open with
  several top prizes the checkbox can't be reached until they're closed). Either turns the lord's own setting on
  (`gift.quiet`, kept by the server): an amulet's top prize then makes no gift-link story, and the amulet stories
  waiting to pop up are turned down. Other gift stories (titles, conquests, ...) still come. Unticking the checkbox
  brings them back (`patch-amulet-quiet.py`).
- **Tax rates up to 100%** (1.16.3, Fox, Dec 13 2026: "tax rates should be able to go up to 100%"). The web client's
  Modify Tax Rate window only stepped between 1 and 20%; the server already took 0-100. Now it goes from 0 to 100%,
  the rate can be typed or set on a slider as well as stepped, and the window says what heavy taxes do: the
  population settles at the limit less the tax rate, loyalty drifts toward 100 less the tax rate, and a city at 0
  loyalty can be captured (`patch-tax-100.py`).
- **A city can teleport back to where it stood** (1.16.2, Fox, Dec 12 2026: "I moved my city to a different location
  and now i'm trying to move it back and getting this message": "You can only move your city to an empty flat."). When
  a city leaves a spot that wasn't a flat to begin with, a flat is saved there, and the teleport refused any saved
  tile. A saved flat now counts as empty unless a city holds it as its land or a raised barbarian city stands there;
  that also lets a city land on a flat an army is marching to over the daily reset (1.11.10's hold), as before.
- **Announced: Aries Amulet jackpots and lords' cities taken** (1.16.1, Fox, Dec 12 2026: "System messages should also
  display when someone wins a jackpot from the aries amulet. And it should show when a player city gets captured by
  another player, and when a player captures a historic city"). A [System] line goes to everyone online, and onto the
  Newsboard, when a lord's Aries Amulet stops on the wheel's grand place ("Congratulations! Fox of Foxes hit the
  jackpot on an Aries Amulet and won 10,000,000 gold!", about 1 spin in 128; `rules.announce.amuletJackpot` lists
  the amulets announced and can leave out the commoner top prizes) and when a lord takes another lord's city ("Fox
  of Foxes has captured the city Rome(12,34) from Bob of Wolves!", `rules.announce.playerCity`). Historic City
  captures were already announced (Nov 25 2026) and still are.
- **World and Alliance chat side by side** (1.16.0, Fox, Dec 12 2026: "Alliance chat and world chat share the same
  text box, but you have to toggle between them. This leads to people missing alliance chats." His choices: whispers
  in the Alliance half, "so any strategic information would be less insecure"; combined on smaller screens; both
  halves for lords with no alliance, "to encourage them to find an alliance"; one size button for both; an emoji
  button for each). When the chat area is 800 px or more wide (in the interface's own pixels), the chat splits in
  two: World on the left, with its System button, box, Send and emoji buttons; Alliance on the right, with its own
  box, Send and emoji buttons and the size button, which sets both halves' height. Whispers show only in the Alliance
  half; a name's Whisper and Tab (answer the last whisper) fill the Alliance box. A lord with no alliance sees the
  Alliance half with a line saying to join one. Narrower screens and the phone layout keep the combined chat with its
  World / Alliance toggle (`patch-split-chat.py`).
- **My Items and the Shop show more in a bigger window** (1.15.1, Fox, Dec 12 2026: "The items list and shop list
  should show more items when the window is resized to be larger"). Both windows could be resized, but their item
  panels kept their normal size. Now the panels (and My Items' tabs) stretch with the window: My Items fits more
  columns and rows, and a Shop page holds as many items as fit (9 at the normal size), recounted as the window
  changes size (`patch-resizable-lists.py`).
- **Selling items back to the shop; a loot popup for chests** (1.15.0, Fox, Dec 12 2026: "Let's add an option so that
  players can sell their unwanted items for 2% of the gold it would cost to buy it" and "bring back the popup box
  that shows the loot a player got whenever they open one or multiple chests and/or item packages. We already use
  this for amulets"). In My Items, an item the shop sells gets a Sell button in its window, with what one fetches
  beneath it: `rules.webShop.sellRate` (0.02) of its shop price, rounded down (2,000 gold for a Primary Guidelines).
  Sell asks how many (all of them to start with), shows the total and the city the gold goes to (the one open), and
  sends `shop.sellItem`; items the shop doesn't sell (hidden ones such as the Legendary Ring, retired ones, ones with
  no price) can't be sold (`patch-sell-items.py`). Opening chests or packages from My Items now pops up what came
  out, in the rows the amulets' Fast Open uses, several opened at once added together; items that give nothing
  (buffs, speed-ups) pop nothing up (`patch-loot-popup.py`). The window's line after using several no longer counts
  the used item among what was received.
- **A speed-up finishes only the construction it was meant for** (1.14.1, Fox, Dec 12 2026: "I had a level 8 and
  level 9 of the same sawmill in que and I sped up the level 8 and both the 8 and 9th level finished"). Since 1.13.0 a
  building's next level can be queued while it upgrades, and it starts on the same plot the moment the level under
  way finishes. The speed-up window looked the construction up by its plot alone, so Instant Complete carried on into
  the next level, spending more speed-ups than it said. The window now keeps the construction it was opened for
  (direction and target level), stops and closes when that one is done, and sends its level with each speed-up;
  `castle.speedUpBuildCommand` refuses one whose level has already finished (`patch-speedup-one-build.py`).
- **Drag to rearrange the build queue; 25 places** (1.14.0, Fox, Dec 12 2026: "let's allow players to click and drag
  to rearrange their build ques. Also let's up the build que limit to 25"): in the Construction list, a queued row
  can be dragged up or down among the queued rows; a gold line shows where it will land (`patch-queue-drag.py`,
  `castle.reorderBuildingQueue`). A building's own queued levels keep their order: dragging its level 7 above its
  level 6 moves the 6 up there instead, with the 7 right behind. Each city now queues up to 25 buildings
  (`rules.buildQueue.max`; 10 before). An entry whose building is still under way (its next level, queued in
  Upgrade mode while it builds) now waits for it while the entries behind it go first; before, it was dropped as
  "the building changed" when a second builder came free. Queued demolitions show the demolish icon, and the
  journal names the level a building was queued at.
- **Upgrade and Downgrade modes; building queues without asking** (1.13.0, Fox, Dec 12 2026: "since queing a build is
  free, let's remove the que and confirmation buttons. Just have the build/upgrade add it to que", then "we could have
  an upgrade toggle that the player selects, then all they have to do is click a building and it will start
  upgrading ... We can also have a downgrade toggle, but when clicked, it will give a warning popup first that the
  player must acknowledge" and "put the + and - buttons above the player portrait frame and have it match the
  existing button designs"). With the builders busy, Upgrade in a building's window and Build in the Building
  Construction picker put the building straight into the city's build queue; the "A builder is busy. Queue ...?"
  panel and its Queue / Cancel buttons are gone (`patch-direct-build-queue.py`). A Town Hall requirement, which also
  answers -48, now shows its own message instead of a queue offer. A + and a - button sit above the portrait frame in
  the Town and City views (not on the map), square like the Recruit Hero / Workshop / Folk Hearsay buttons beside it
  (`patch-build-mode.py`). With + on, clicking a building (the City view's Town Hall too) upgrades it, or queues its
  next level when the builders are busy or it is already being worked on; with - on (turned on only after the player
  acknowledges a warning), clicking a building lowers it one level, or queues that. A short line rises over the
  building saying what happened or why not (max level, requirements, a full queue); the hovered building glows green
  or red; a line beside the buttons names the mode. Clicking the lit button again or Esc turns the mode off. Empty
  plots still open the picker.
- **Large portraits for historic heroes, Kings and Queens in battle reports** (1.12.2, Fox, Dec 11 2026: "Historic
  Heroes, and Kings/Queen's should have larger portrait sizes in battle reports to match retail"): a battle report
  shows a side's hero at 100×100 when it is a historic hero (`images/icon/hero/<id>.png`) or a King or Queen
  (`images/icon/player/king.png`, `queen.png`), in the game's Reports window (`patch-report-big-portraits.py`) and on the
  report page (`/report`); ordinary heroes stay small.
- **Legendary Ring heroes roll up to 190** (1.12.1, Fox, Dec 10 2026: "Increase it to 190"): Recruit Hero rolls each of
  a Legendary Ring hero's base attributes from 50 to 190 (`rules.ringHero.max`; 170 before), every value as likely.
- **Research counts in a city only up to its Academy's level** (1.12.0, Fox, Dec 9 2026: "The academy should be
  required for every city. The player shouldn't get academy bonuses in the city unless they have an academy of the
  appropriate level for that bonus"): a lord's research level L of a topic counts in a city only if its Academy could
  research it there (Academy at least max(L, `rules.techAcademy`)): in city c, `castle.techLevel(p, id, c)` is the
  lord's level held to the city's Academy level, and 0 below the topic's first Academy level (Archery needs Academy
  4). It counts so for production, storage and the Warehouse, building and wall-defense times, training times,
  troop and fort requirements, the Relief Station's Horseback Riding, march speed and the army window's march
  figures, carrying, battle (the attacking army's home city and the defending city: `combat.mods` takes
  `opts.city`), Privateering, fort repair (Machinery) and scouting (Informatics, both sides; a scout report lists
  the defender's research as it counts in that city). What the lord has researched (research prerequisites, quests,
  achievements) is his own. `rules.academyPerCity` false turns it off. The web Academy shows "(N here)" on a topic
  researched above what the city's Academy holds, its level and bonus in this city in the tooltip, and the rule
  under the Academy count (patch-academy-per-city.py; `research.bean` sends `cityLevel` and `cityEffect`). The checks
  written before run with the rule off (they give lords research without Academies); one check runs it on.
- **The star window says gems are sold in the shop** (1.11.12, Fox, Dec 8 2026: "a minor correction for the gems in the
  description, they are sold in the shop for gold also"): its description says gems drop from barbarian cities, come
  from Aries Amulets and are sold in the shop for gold (10,000 a Delicate gem, 20,000 a Flawless), and Auto's
  out-of-gems message names the shop too. (Counting a Flawless as two Delicate, Most efficient's weighting, is also
  the shop's price ratio.)
- **Auto upgrade takes the most gem-efficient path, and shows its cost** (1.11.11, Fox, Dec 8 2026: "make the auto
  upgrade use the most gem efficient path by default and update the description to state that"; "Also show the
  expected cost"; patch-star-auto-efficient.py): the star window's Auto upgrade has a new first choice, Most
  efficient, the default. It works out, from the window's own chances (the server's: `equipment.starRate`) and where a
  failure leaves the gear, the expected gems to reach the target from every star, counting a Flawless gem as two
  Delicate (they drop half as often), and each attempt takes the cheapest one the lord has the gems for: with
  today's chances 1 Delicate gem for the 1st to 3rd stars, 4 Delicate for the 4th, then 4 Flawless, whatever the
  target. That is 7-13% fewer gems than 4 gems every time with the best switch to Flawless, and far fewer than
  Delicate only (to 15 stars about 544 Delicate and 1,034 Flawless, against 47,859 Delicate). Delicate gems only and
  Flawless from N stars stay as choices (4 gems an attempt). Under the choices it shows the expected cost of the one
  chosen from the current star to the target, in Delicate and Flawless gems (the chain's equations solved exactly);
  the description says how Most efficient works (its path worked out, not written in), and that gems drop from
  barbarian cities and come from Aries Amulets (it still said valleys drop Delicate gems).
- **Valleys with armies on the way don't level up at the reset** (1.11.10, Fox, Dec 8 2026: "instead let's make it so
  that a valley with troops marching to or from it does not level up on reset"): at the first tick of a new day,
  before any army arrives (`armies.holdValleys`, from `game.moveArmies`), each valley or flat that an army sent before
  the reset is marching to or from (anyone's, any mission) keeps the level and garrison it had: it is saved in
  `db.tiles` with `hold: { since, day }`, so the map, scouting, battles and Coordinated Attacks all see it. At the next
  reset with no such army on its way it rejoins the cycle, at the level the map gives it (so it can jump two levels
  then). `db.valleyHoldDay` is the last reset handled. It replaces 1.11.9's turning such waves back; a lord's own
  attacks are covered too.
- **Automated waves turn back when their valley levels up** (1.11.9, replaced by 1.11.10, Fox, Dec 7 2026: "during reset, the waves that
  they had autofarming will die because the valley levels up while the troops are en-route"): every valley and flat
  goes up a level at the daily reset (10 back to 1), so a Coordinated Attack's preset for the old level met a bigger
  garrison. Each wave now carries the level its target had when it was sent (`army.auto.level`); one that finds its
  valley at another level doesn't fight: it marches home with all its troops, and the Automation tab gets an
  "Automated attack on ... called off" report saying why (none with No Report), and the player's journal a line.
  NPC cities don't change level; a lord's own attacks are unchanged.
- **Taurus Amulets from barbarian cities of every level** (1.11.8, Fox, Dec 7 2026: "NPC city farming might need to be
  buffed, it should give more resources on average than valley farming"; "Farming NPC cities should on average be
  50-75% better than valley"): 12%, 24%, 36%, 47%, 58%, 68%, 79%, 88%, 98% and 100% at NPC 1 to 10 (5% to 30% at NPC 5
  to 10 before). A won barbarian city's Taurus (175,000 on average) is then worth 1.57 to 1.70 times the amulets of a
  valley of the same level, on average over all seven kinds (1.46 to 1.57 times over the six that give resources;
  level 10, at 100%, is the lowest), Coordinated Attacks or not (they halve both). The city's stores come on top: a
  fresh one's are far more, and those of one the waves before emptied come back over an hour.
- **The valley and amulet changes undone** (1.11.7, Fox, Dec 7 2026: "The players responded very negatively to the
  valley and amulet changes, let's revert those"): 1.11.5's are put back as they were in 1.11.4. Valleys find their
  medals, gear materials and amulets as often as before (the amulets 10% at level 1 to 100% at level 10), the Taurus
  Amulet drops 5% to 30% at NPC 5 to 10 again, and the resource amulets give 20,000 to 100,000 (Taurus 100,000 to
  250,000) of their resources again, gold among the Aquarius's and Taurus's, with the jackpot 1 above the top amount
  (4%, Taurus 5%). The Drop Table's Amulets section shows those chances, the jackpot's included. Gems still come only
  from NPC cities (1.11.4), and itemUse still reads a `prizes` table if one is set.
- **The Gear page** (1.11.6, Fox, Dec 7 2026: "make all drop and table information available on the /droptables web
  page. Also make the gear upgrade table viewable on a new /gear webpage"; patch notes name no percentages, the pages
  have them): `/gear` lists each star's chance with 1 to 4 Delicate or Flawless gems (`equipment.starRate`, so
  `rules.gear.starRates` from the 9th star) and where a failure leaves the gear; what each gear level needs in the
  Workshop (buildings, materials, research time, the hero level that wears it and the stars it holds; the
  technologies that need the same things share a table); the points stars add; and the star set's troop life
  (`rules.starSetLife`). The Drop Table's notes name the treasure achievements and their bonus, and `/droptables` is
  the same page (the Drop Table lists the amulets' prizes, 1.11.5, not what every box gives: Fox, "we don't need the
  list of what every item gives. Only the list of drop tables for the amulet items"). The pages' top bars, the game's
  banner (`rules.bannerLinks`) and the sign-in screen (patch-signin-gear-link.py) link the Gear page.
- **Fox's amulet tables, and valleys find half as much** (1.11.5, undone in 1.11.7, Fox, Dec 7 2026: "I think we are giving out too
  many resources"; "Halve the base drop rate of everything from valley farming. Double drop rate of Taurus amulet"):
  each resource amulet has its own prize table (`rules.amulets[id].prizes`: a count and a chance each, the jackpot
  first). Virgo, Cancer, Leo and Gemini 25,000 (50%), 50,000 (25%), 75,000 (20%) or the 100,000 jackpot (5%), on
  average 45,000 (was 60,000); Aquarius 25,000 (40%), 50,000 (40%), 75,000 (14%) or 100,000 (4%) of food, lumber,
  stone or iron, or the 100,000 gold jackpot (2%), on average 46,500 (was 60,000); Taurus 100,000 (40%), 150,000
  (40%), 200,000 (14%) or 250,000 (5%), or the 250,000 gold jackpot (1%), on average 143,000 (was 175,000). Gold is
  now only the jackpot (it was one prize in five). Every valley drop (medals, materials, amulets) is halved; the
  Taurus Amulet drops twice as often (10% at NPC 5 to 60% at NPC 10). The Drop Table page (`/droptable`) has an
  Amulets section: every amulet's prizes and chances (the Aries Amulet's six tables, each table's prizes and their
  overall chance; Pisces; the shared Wheel of Fortune's tiers for Libra, Scorpius, Sagittarius and Capricorn).
- **Fox's star table** (1.11.4, Fox, Dec 7 2026, his own chances for the 9th to the 15th stars): from 8 stars up
  each star's chance is set by gem kind and count (`rules.gear.starRates`): 4 Flawless 75, 70, 65, 60, 55, 55, 55%;
  3 Flawless 60, 55, 50, 45, 40, 40, 40%; 2 Flawless 45, 40, 35, 30, 25, 25, 25%; 1 Flawless 30, 25, 20, 15, 10, 10,
  10%; 4 Delicate 55, 50, 45, 40, 35, 35, 35%; 3 Delicate 45, 40, 35, 30, 25, 25, 25%; 2 Delicate 35, 30, 25, 20, 15,
  15, 15%; 1 Delicate 25, 20, 15, 10, 5, 5, 5%. Below the 9th star the chances are live's as before. It replaces the
  33% boost from 11 stars (Nov 25) and 1.11.3's lift of the 10th and 11th; the star window shows the same
  (patch-star-table.py). And gems come only from NPC cities (Fox: "are valleys dropping gems? only npc cities should
  be dropping gems based on our drop table"): Delicate gems no longer drop at valleys (they did, 2% to 20% by level).
- **Gear stars only get harder, and fewer amulet gift links** (1.11.3, Fox, Dec 7 2026: "Star system from 10-11 is 50%
  then 11-12 is a 66% then 60% from 13-15 why is 10-11 the lowest?"; "the resource amulets still produces too many
  Facebook links. Reduce them by 60%"): the 33% star boost starts at the 12th star, which left the 10th and 11th less
  likely than it; they now have their own boost (`rules.gear.starBoost.factors`), so with 4 Flawless gems the chances
  run 80, 70, 70, 68, 66.5, 59.9, 59.9, 59.9% (were 80, 70, 60, 55, 66.5, 59.9 ...), and with 4 Delicate 50, 46.7,
  43.3, 39.9, 33.3% (patch-star-smooth.py, the star window). A resource amulet's jackpot, the only prize that offers a
  gift link, now comes up 4% of the time (Taurus 5%), 60% less often than 10% (12.5%); the top amount takes the rest
  of its chance (16%), so what an amulet gives on average is the same (`jackpot.share` 0.2).
- **Your own clicks show at once again** (1.11.2, Fox, Dec 6 2026: "server response is slowing down again. when I click
  speed up on a 5min or less building it is taking 2-3 seconds to complete"): the server answered at once, but
  1.10.2's web client spaced its reloads of the game 2.5 s apart, so a free speed-up's finished building showed up to
  2.5 s later (measured: 0.17 to 2.5 s). For 3 seconds after any command of the lord's own the client now reloads
  0.12 s after an update (at most once a second), about 0.2 s from the click; the 2.5 s spacing is kept for what comes
  in while he does nothing (patch-quick-refresh.py). The journal (1.11.0) now goes to disk in batches every 2 seconds
  instead of a write per line, so the game never waits on the disk for it.
- **Wild historic heroes are level 30** (1.11.1, Fox, Dec 5 2026: "Wild Historic heroes that are not the leaders of
  capital cities should always be level 30. Then when captured will be level 1"): a historic hero waiting in a
  barbarian city defends it at level 30, with his sheet's stats and 29 points spread at random
  (`rules.historicHeroes.wildLevel`); one waiting with 149 from before has them cut to 29 in proportion. His
  leadership is his own at that level too, his sheet's plus 29 (Fox: "they should also have their normal stats, not
  max"; 9999 before, `rules.historicHeroes.defenderLeadership` sets one for all), so a garrison bigger than he leads
  gets less of his bonus. The rulers
  of the Historic Cities (Atlantis, the capitals and level 14s) still lead at 150 with their city's own numbers.
  Captured, a wild hero is level 1 with no points, as before.
- **Investigate a lord from the admin page** (1.11.0, Fox, Dec 5 2026: "In the admin panel I need to be able to see the
  log of players activities, from attacks they have made to items they have used, researches they have done,
  buildings they have built, and I need to be able to see each city they have, how much resources that city has,
  how many of each troop they have, what valleys they own, etc. So that if I suspect someone of cheating or bug
  abusing, I can fully investigate"): a player's admin page has an **Investigate** button. It shows his cities in
  full (resources with their hourly rates and room, troops at home, out, wounded and in training, fortifications,
  every building and what's being built or queued, heroes with their stats, loyalty and posts, valleys), his
  research, items, cents and armies out, and his **journal**: every action, newest first, to the second, filtered by
  kind and city. The journal (`src/game/journal.js`) records buildings started, queued, sped up, finished, demolished
  and dropped; research started, cancelled, sped up and finished; training, fortifications, dismissals and cures;
  marches sent and recalled and what came of each (won or lost, his losses, loot, finds, what was taken; battles in
  his cities too); Coordinated Attacks' waves (kept apart, with No Report or not) and what Troop Goals queued, ten
  minutes at a time; the items and cents every command gained or spent (bought, used, opened, rewards, speed-ups);
  quests claimed; heroes hired, dismissed and appointed; and every other command that changed something. It's kept
  in `data/journal/<lord id>/` (out of git and the release), each kind's newest few thousand lines
  (`rules.journal.keep`); a fresh start moves it beside the old world's copy.
- **Drag to reorder the Feasting Hall's heroes** (1.10.6, Fox, Dec 5 2026: "allow players to click and drag to reorder
  heroes in the feasting hall"): press on a hero's row (anywhere but its buttons) and drag it up or down; a gold line
  shows where it goes, and the list scrolls near its ends. On a phone, drag by the grip beside the name. The order
  shows at once and the server keeps it (`hero.setHeroOrder`: the city's hero list itself), so every list of the
  city's heroes follows it; the Royal Slot stays put (patch-feasting-hall-reorder.py).
- **Complete All in the Quests window** (1.10.5, Fox, Dec 5 2026: "Let's add a "complete all" button for quests at the
  top right of the quest ui. That will claim all currently completed quests"): a Complete All button at the top right,
  level with the tabs, claims every finished Routine Quest at once, and any that claiming opens and are finished too
  (`quest.awardAll`); the notice line says how many. Promotions (a rank or title uses up gold and medals) are left for
  the lord to claim himself and named there. Greyed out while no category has a finished quest
  (patch-quests-complete-all.py).
- **A queued building's window acts like one being built** (1.10.4, Fox, Dec 5 2026: "buildings that are in que should
  act like a building being built and only have the speedup and cancel option available"): it shows "Queued" with the
  level(s) waiting and their time, and only Speed Up (the speed-up window for the first queued level, as the
  construction list's SPEEDUP) and Cancel (takes the last queued level out of the queue, cost refunded, so no later
  level waits on one that's gone); no Upgrade, no Demolish. An empty plot queued for a new building opens that
  building's window instead of the build list, in the town and among the fields (patch-queued-building-window.py).
- **A queued building keeps its time** (1.10.3, Fox, Dec 5 2026: "When a building is qued it should consume the
  resources it needs to build and it should use the current build time. If I que a building and then remove the
  mayor, the build time should remain the same"): queuing pays the building's cost there and then, as before (it
  comes back if the entry is cancelled or dropped), and now fixes its build (or demolish) time too, with the Mayor and
  research as they are at that moment; the queue shows that time and the building takes it when it starts, less any
  speed-ups. Entries queued before 1.10.3 take the time as it is when they start.
- **Much less to download** (1.10.2, Fox, Dec 5 2026: "I and a couple other players just started noticing some lag
  today"; he guessed the request limit, but a lord with 8 cities farming and training on automation sends ~3 commands
  a second, against 50): the server was sending such a lord close to 1 MB a second, his whole army list (~47 KB with
  80 armies) each time any army moved and, through the web client's reloads, his whole game (~200 KB) up to 2.5 times
  a second. Now: the /json socket compresses (permessage-deflate, which every browser offers; the game's JSON shrinks
  5 to 20 times; `wsDeflate: false` in config.json turns it off); updates that carry a whole state (army lists, a city's resources, troops, wounded and
  fortifications, a lord's info, a hero's details) go at most once a second for each city or hero, the first at once
  and the latest at the end of the second, except those a lord's own command causes (`rules.pushEveryMs`, 0 sends
  every one); and the web client takes army lists and hero updates as they come instead of reloading, and reloads at
  most every 2.5 s for the rest (patch-push-updates.py). The same lord, in the same test, now gets ~45 KB a second.
- **A full building queue says so** (1.10.1, Fox, Dec 5 2026: "I need a notification when the player tries to que a
  building but the que is full"): building, upgrading or demolishing while the builders are busy and the city's queue
  is full is refused at once with the queue's message (-201) instead of an offer to queue, and the web client pops up
  a Building queue full notice wherever a queue-full refusal comes back (patch-queue-full-notice.py). Buildings waiting
  in the queue stand in the construction site too, empty plots queued for a new building included
  (patch-queued-construction.py), and a city's Heroes tab names each official's post. Checked at the same time: the
  capital's Mayor, General and Scientist work in every city of the lord's (a test measures food, building, training
  and research in a city that isn't the capital).
- **The retail construction animation** (1.10.0, Fox, Dec 5 2026: "is there anyway we can use the construction
  animation from the retail files?"): a building being built, upgraded or demolished, in the town or among the fields,
  stands in the retail client's construction site: paved ground and back fences with workers behind it, front fences
  in front; the Town Hall has its own bigger site. The fences go up when work starts and come down when it's done
  (only the view on screen plays them). The art is the retail client's own SWFs from the art server
  (`/flash/fla/dynamic/ConstrctuonFront.swf`, `ConstrctuonBack.swf`, `ForumConstruction.swf`, placed as its
  `fla/aniInfo.txt` says), played by our own small SWF player (`public/assets/aow-swf-*.js`: bitmap and colour
  fills, nested clips, masks, colour transforms and the stop/gotoAndPlay frame scripts); nothing from the game is in
  the repo or the release. An art server without those files just means no animation (patch-construction-anim.py).
- **Coordinated Attacks leave NPC cities' loyalty alone** (1.9.3, Fox, Dec 5 2026: "You shouldn't be able to conquer
  a city using the automated attacking. Nor should you be able to capture a hero. Nor should the loyalty of NPC cities
  fall. This is slightly different than the no capture button"): an automated win against an NPC city no longer
  lowers its loyalty, so it is never conquered and its hero never captured, even if a lord's own attacks had brought
  it to 0. Each wave still fights it at full strength and loots it. A lord's own attacks, with No Capture or without,
  work as before.
- **No Report means no reports** (1.9.2, `p.autoNoReport`; Fox, Dec 5 2026: "the no report checkmark on the
  automated attacks should make it so there are no reports generated for the automated attacks"): Coordinated Attacks'
  No Report is the lord's, for all his cities (ticking it in one city ticks it in all; from before, on if any city
  had it), and it's checked when each wave arrives, so waves already out when it's ticked write none either (each wave
  kept the setting it was sent with). An automated army with No Report writes no conquest or captured-hero reports
  either.
- **Resizable windows** (1.9.1, Fox, Dec 5 2026: "Can we make our UI windows resizeable? With the new changes the
  feasting hall needs more space, and with 1440p screen, I have more room"): every game window has a grip in its
  bottom-right corner. Drag it to make the window bigger (never smaller than normal, never past the screen's edge;
  the top-left corner stays put); double-click it for the normal size. Each kind of window keeps its size in the
  browser, the building windows one for each building (patch-resizable-windows.py). Phones have no grips.
- **Coordinated Attacks: Waves per Target** (1.9.1, Fox, Dec 5 2026: "The automated attack function should use the
  waves per valley selector for attacking npc cities as well ... It should act as if I used the no capture button and
  send 9 waves at it and not capture it and reset its troops on every hit"): the selector (now "Waves per target")
  sends that many of the city's armies to an NPC city too, with No Capture: each wave fights it at full strength and
  it is never taken (1.9.3: nor does its loyalty fall). Its goods still grow back over an hour
  (patch-auto-npc-waves.py). A hero's window names his post (Mayor, General or Scientist) in the badge beside his
  level; it said "General" for all three (patch-officials-badge.py).
- **The capital and its officials** (1.9.0; Fox, Dec 5 2026: "Could we make the General/Scientist/Mayor positions
  affect all cities? Designate 1 city as the "capital" and house those 3 heroes there, set them, and they buff the
  whole account", "could we make it so that the city on top is the "capital" city? and the city would get a
  border/frame around the icon", "could we put a crown there, and a tooltip when hovering over the crown that
  explains the capital city mechanic?"): a lord's capital is the top city of his city list (`game.capitalOf`), shown
  with a gold frame and a crown whose tooltip explains it (patch-capital-crown.py). Its Feasting Hall holds three
  officials whose bonuses count in every city he owns: the Mayor (politics: production, construction, wall defences
  and population growth), the General (attack: troop training) and the Scientist (intelligence: research, and his
  cities' Scouts against enemy Scouts). A hero holds one post and stays home; each official gains the XP the old
  mayor did for his kind of work in all the lord's cities (the Mayor for buildings and walls, the General for troops,
  the Scientist for research). The hall shows a card for each post with its hero and what it gives, Appoint, Change
  and Remove, and a list of the capital's heroes by that attribute, the best first; another city's hall names the
  capital's officials; a hero's window offers Appoint Official with his attribute for each post; dragging another
  city to the top asks first, as the officials step down (`hero.getOfficials`, `hero.setOfficial`,
  `hero.removeOfficial`; patch-capital-officials.py). Saves from before: the capital's mayor is its Mayor and the
  other cities' step down, with a report to the lord. The Feasting Hall's "Heroes the city can keep" now shows its
  seats (rules.feastingHallSeats), not its level.
- **Troop Goals: max stack time, even spread, Use Working Population** (1.8.12, Fox, Dec 5 2026: "add an option to set
  the maximum timer size for a stack, so that if I want my warriors to be built in batches that are 5 minutes and
  under, it will do that. It should always evenly distribute my training stacks to all barracks, and fix the use
  working population button"): a Max stack time (minutes, 0 for no limit) beside Use Working Population; an order is
  split into stacks no longer than that, each going to the Barracks with the least training queued, so all of the
  city's Barracks get an even share and finish together. A stack still waiting its turn is topped up before a new one
  is begun, so a trickle of resources doesn't fill the queues with tiny stacks. Use Working Population now works:
  off, training uses only the people the resource fields don't need; on, the workers too (it was saved but ignored).
  Both options save as soon as they change (`troopgoal.setOptions`; patch-troop-goal-options.py).
- **Free building queues, 10 a city** (1.8.11, `rules.buildQueue`, `rules.retiredItems`; Fox, Dec 5 2026: "remove the
  Bernini's Hammer item and make it so that players can always que up to 10 buildings at a time. Gundalf's compass and
  beginner double building will remain the same"): every city queues up to 10 buildings behind its builders whatever
  the lord's title, and queuing needs no item. Bernini's Hammer is retired: the shop doesn't sell it, chests and
  rewards don't give it (the Newbies Package, Easter Chest and Harvester's Bounty no longer list it), and hammers
  lords held are taken out of their items at start-up. The queue offers say "It starts as soon as a builder is free"
  with a Queue button (patch-free-build-queue.py). Gundulf's Compass and a new lord's two builders are unchanged.
- **The Wheel of Fortune's buttons on one line** (1.8.10, Fox, Dec 4 2026: "Fix the text stacking on the button"): Fast
  Open's label wrapped onto two lines; the wheel's buttons no longer shrink or wrap (patch-wheel-btn-css.py). Checked
  on desktop, iPhone 13 and iPhone SE.
- **Resource amulet jackpots** (1.8.9, `rules.amulets` `jackpot`; Fox, Dec 4 2026: "add a jackpot to each resource
  amulet that is only 1 resource higher, but has a 50% less chance than current. I feel like 1/2 the jackpot popups
  would be good"): Virgo, Cancer, Leo, Gemini and Aquarius can win 100,001 (Taurus 250,001), which takes half the
  top amount's chance (100,000 and 100,001 at 10% each, the rest 20% as before; Taurus 12.5% each), holds the wheel's
  top place, and is the only prize that offers a gift link. The top amount offered one every time, so the popups
  come half as often. The item texts name the jackpot (patch-amulets.py).
- **Every city's Fields tab lists all the lord's valleys** (1.8.8, Fox, Dec 4 2026: "since valleys are shared, each
  city should be able to see all valleys owned in the fields tab in the town hall"): the Town Hall's Fields tab asks
  `field.getCastleFieldInfo` with `all: 1` (every valley and flat the lord holds, this city's first, each with the
  city holding it, and how many valleys he holds of how many he may), shows a City column and that count, and reloads
  when a field changes (patch-fields-all.py). Abandon works for any of them.
- **A teleported city keeps its valleys** (1.8.7, `rules.teleport.keepValleys`; Fox, Dec 4 2026: "Do valleys owned by a
  city become unowned when that city is teleported? If so, they should be kept"). The live game gave them up.
- **The Statistics search works** (1.8.6, Fox, Dec 4 2026: "The search box at the bottom of the statistics tab does not
  function for any of the tabs"): the window's bottom bar (My Ranking, Hall of Fame) lay over the search box and took
  its clicks; it lets them through now (patch-rank-search-css.py). The server already filtered every tab by the name.
- **Feasting Hall seats** (1.8.5, `rules.feastingHallSeats`; Fox, Dec 4 2026: "What if Feasting hall started with 3
  slots and gave 1 per level up to level 8, then level 9 and 10 gave 2 slots. So that at level 10 you have 15
  total"): 4, 5, 6, 7, 8, 9, 10, 11, 13 and 15 heroes at levels 1-10 (one a level before); none without a Feasting
  Hall. The hall window's free slots follow it (`window.AOW_HALL_SEATS`; patch-hall-seats.py); the Inn's already
  came from the server. The Rally Spot still sends at most 10 waves.
- **The Barracks queue shows a batch at once** (1.8.4, Fox, Dec 4 2026: "when queing troops, the troops don't show up
  in que immediately, the player must switch to another barracks, or wait 10-20 seconds for a refresh"): training,
  cancelling or speeding up troops, and Troop Production automation queuing them, tell the city
  (`server.TroopUpdate`), which the Barracks window reloads its queue on, as the Walls window does on
  `server.FortificationsUpdate`.
- **Flats count for the valley quests** (1.8.2, Fox, Dec 3 2026: "The quests that require the player to capture a
  level X valley do not complete when the player conquers a flat"): conquering a flat counts for "Conquer a level N
  valley" at the flat's level, as well as for "Conquer a flat" (quests.js, armies.capture).
- **Automation on phones** (1.8.1; a player, via Fox, Dec 3 2026: "they can't open the automation tab on a mobile
  browser"): the phone dock's Friends button, always disabled, is now Automation, opening the automation picker for
  the city in view (patch-phone-automation.py). The City panel's own Automation button was covered by the lord's
  panel on small phones (iPhone SE size) and below the screen in landscape.
- **The Wheel of Fortune's amulets have tooltips** (1.7.14, Fox, Dec 3 2026: "Tooltips should function in the wheel of
  fortune menu so players can know which amulets give which resources"): hovering an amulet in the picker shows its
  name, what it gives and where it's found, as the server's rules say now (`window.AOW_AMULET_TIPS` in /welcome.js;
  patch-amulet-tips.py). It had only the name.
- **An Overall production rate in the Town Hall** (1.7.11, Fox, Dec 3 2026: "I want to add the Overall production
  rate field to make it easier to assign all the values at once", as retail CC2's Production tab has): an Overall
  column on the Production tab, whose box after Modify Rates sets Food, Wood, Stone and Iron together; it shows the
  rate they share, or "Mixed" (patch-overall-rate.py).
- **The Rally Spot's calculator leaves a "Simulated Battle" report** (1.7.9, Fox, Dec 3 2026: "also have it generate a
  battle report titled "simulated battle" that goes into the other tab of reports"): each calculation, as a battle
  report in the Reports window's Other tab (no places, heroes or loot). A lord keeps his last 20 of them, so they
  don't push his real reports out. The Battle Calculator page makes none.
- **The web pages link each other** (1.7.9, Fox, Dec 3 2026: "at the top of each of the webpages, there should be
  links to each of the other webpages"): Heroes, Drop Table and Battle Calculator in the top bar of each, and of
  the shared report page, the page itself underlined (`pages.js` NAV).
- **The Rally Spot's Calculate Battle shows its results** (1.7.8, Fox, Dec 3 2026: "The calculate battle button is
  not working"): they came out below the window's fold (since 1.7.1 its sides are taller), so it seemed to do
  nothing; the window now scrolls down to them.
- **Mayor XP** (`rules.mayorExp`): a city's mayor gains 0.1622 x (food + wood + stone + iron + build seconds) for
  every building level, troop and wall defence the city finishes.
- **The speed-up window**: **Instant Complete** finishes the work with the cheapest set of the lord's Guidelines (by
  their shop prices); **Pay with Gold** finishes it for those Guidelines' price in gold (`rules.webShop.goldFinish`),
  account-bound gold first, then the city doing the work.
- **Cities**: at most 6 Cottages each (`rules.typeLimits`), which keeps population, and so tax gold, down, since
  there are no coins to buy gold with; a conquered barbarian city comes with six, the other Cottage plots empty
  (`rules.npcConquest.layout.keepCottages`). Every city has Walls from level 1 (`rules.startWalls`), as the client
  has no empty spot to build them on. **Full Demolish** (Dynamite) takes a whole building down
  (`rules.dynamiteFullDemolish`).
- **No Capture** (the march window's box), against the game only (no lord's city, valley or flat): a won attack takes
  the loot but no valley, flat or city, and the target's troops and defenses are full again for the next wave (its
  stores grow back over an hour, since 1.7.13). An NPC city's loyalty still falls; at 0 it isn't taken, its hero (a
  historic hero with the portrait in hand) is a prisoner in the attacking city's Feasting Hall, and the city starts
  afresh but for its stores.
- **Build NPC** on a held flat (`rules.buildNpc`): the lord gives up the flat and a barbarian city of his chosen
  level rises there. Since 1.8.0 it turns back into his flat after 7 days (`revertDays`; Fox, Dec 3 2026: "after 7
  days the npc city will revert to a flat and the player will own it so they can use the button again"), held by the
  city that raised it (else his first city), and he gets a report; a wild historic hero waiting there moves to
  another NPC city. One taken as a lord's city in the meantime stays his.
- **The Battle Calculator**, **Build NPC** on a held flat (`rules.buildNpc.enabled`), **castle skins**, **mail
  attachments**, **alliance banner colours**, **Abandon Loyalty**, and the Reports window's filters and flags.
- **The Battle Calculator fights as the server does** (1.7.1, Fox, Dec 2 2026: "scout reports don't load into the
  calculator in the rally point. Does the calculator in the rally point function properly using our war
  calculator?"). Load Scout Report takes the report's own link (`/report?id=`; it looked for DoA's report pages, so it
  never loaded): the defender's troops and defenses as the report shows them, and for an NPC or Historic City its
  research, Walls, Engineering and hero as the server fights it (`battlecalc.js`, `/report.json`'s `calc`); for a
  lord's city, its Walls and the research the report shows, and it names what to fill in. The presets are the
  server's own garrisons (`/calc-presets.json`: NPC 1-10 and all 12 mixes of a level 12 or 14 Historic City), and
  the battle is worked out as a real one: the defenses' life from Engineering (it was a fixed +25%; an NPC city's at
  its level, a Historic City's at 10), Walls up to level 10 (Historic Cities fight behind level 10 Walls; DoA's
  presets had 12 to 18), the hero's level in the troops he leads in full, no star-set life for the attacker against a
  lord's city, no Medicine for NPC 1-5, and the defenses lost shown (they never were). Checked against real battles
  on an NPC 8, level 12 and 14 Historic Cities and a lord's city: the same, loss for loss.

## Accounts

Players register with a user name (3 to 16 characters), an e-mail address and a password (at least 6
characters), and sign in with the name or the address. Passwords are stored only as salted scrypt hashes, and
sign-in tokens only as hashes, so `world.json` holds nothing that signs anyone in.
