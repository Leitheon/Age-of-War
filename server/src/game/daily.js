'use strict';
// The daily reset (Fox, Dec 29 2026: "change when daily reset/hero move time is, to 00:00 server time"): at
// rules.dailyResetHour on the server's clock, rules.serverTimeZone (the client's "Server time", America/Chicago), so
// daylight saving moves it against UTC: 06:00 UTC in winter, 05:00 in summer. With no time zone, at
// rules.dailyResetHourUTC, as before 1.36.1. Every daily thing counts its days from here: valleys' levels, NPC and
// Historic City refills, wild heroes moving, the daily and weekly quests, the Hall of Fame's weeks, the map scan and
// the Amulet spin ranking.
const DAY = 86400000;
const fmts = new Map();
// Local time minus UTC in the zone at ms (e.g. -5 h in New York's winter).
function zoneOffset(zone, ms){
  let f = fmts.get(zone);
  if (!f){ f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }); fmts.set(zone, f); }
  const p = {}; for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}
// How far past midnight UTC the reset falls on the day of ms.
function shift(rules, ms){
  const zone = rules?.dailyResetTimeZone || rules?.serverTimeZone;
  if (zone){ try { return (Number(rules.dailyResetHour) || 0) * 3600000 - zoneOffset(zone, ms); } catch { /* an unknown zone: UTC below */ } }
  return (Number(rules?.dailyResetHourUTC) || 0) * 3600000;
}
// The day ms falls in (days since 1970, turning at the reset), when day d begins, and the next reset after ms.
const day = (rules, ms) => Math.floor((ms - shift(rules, ms)) / DAY);
const start = (rules, d) => d * DAY + shift(rules, d * DAY + shift(rules, d * DAY));
const next = (rules, ms) => start(rules, day(rules, ms) + 1);
// Day d (default: the day of ms) as a date, YYYY-MM-DD: the server's date between two resets.
const key = (rules, ms, back = 0) => new Date((day(rules, ms) - back) * DAY).toISOString().slice(0, 10);
// "00:00 server time" (or "00:00 UTC").
const text = rules => `${String(Number((rules?.dailyResetTimeZone || rules?.serverTimeZone) ? rules.dailyResetHour : rules?.dailyResetHourUTC) || 0).padStart(2, '0')}:00 ${(rules?.dailyResetTimeZone || rules?.serverTimeZone) ? 'server time' : 'UTC'}`;
module.exports = { DAY, shift, day, start, next, key, text, zoneOffset };
