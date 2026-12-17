// Shared NHL API helpers for the Netlify functions. Pages ask for seasonTotals() or dayLines() and don't know
// which NHL service the numbers come from.
import { claim, load, release, save } from "./store.mjs";

// Where player stats come from:
//   "web"    api-web.nhle.com: every team's season stats added up, and box scores for one day. Saved and shared
//            between the pages (see shared), because that service blocks us for 60 s if we ask too fast (see LIMITS).
//   "stats"  api.nhle.com/stats: one fast query. Since Dec 17, 2026 it refuses them ("Unsupported request").
// If the stats service comes back: change this to "stats", run the site locally, check the numbers, publish.
export const SOURCE = "web";

export const STATS = "https://api.nhle.com/stats/rest/en/skater/summary";
export const WEB = "https://api-web.nhle.com/v1";

// Dates in NHL "hockey time" (Eastern).
export const etDate = (offsetDays = 0) => {
  const d = new Date(Date.now() + offsetDays * 864e5);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(d);
};

// The ET hour (0-23) of a moment
const etHour = (ms) => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(ms));

// The dates from..to, both included, newest first ([] if from is after to)
const datesBetween = (from, to) => {
  const out = [];
  for (let d = new Date(`${to}T12:00Z`); d >= new Date(`${from}T12:00Z`); d.setUTCDate(d.getUTCDate() - 1)) out.push(d.toISOString().slice(0, 10));
  return out;
};

// NHL season ID for an ET date ("2026-10-16" -> "20262027"); seasons switch on September 1.
export const seasonId = (date = etDate()) => {
  const [y, m] = date.split("-").map(Number);
  const start = m >= 9 ? y : y - 1;
  return `${start}${start + 1}`;
};

// Stay under api-web's limit (per running function; the rest wait their turn). It isn't published: in testing, 50 quick
// requests always got us blocked for 60 seconds, and so did longer runs at this pace. So this only smooths out one
// page's requests; nothing should need more than about 60 in a row.
const LIMITS = [[45, 11000], [90, 65000]];
const sent = [];
async function webTurn() {
  for (;;) {
    const now = Date.now();
    while (sent.length && now - sent[0] > 65000) sent.shift();
    const wait = Math.max(...LIMITS.map(([most, ms]) => (sent.length < most ? 0 : sent.at(-most) + ms - now)));
    if (wait <= 0) return void sent.push(now);
    await new Promise((done) => setTimeout(done, wait + 1));
  }
}

// Retries a few times on 429 (rate limit), unless the service says to stay away for longer than a visitor would wait.
export const getJson = async (url) => {
  for (let attempt = 1; ; attempt++) {
    if (url.startsWith(WEB)) await webTurn();
    const r = await fetch(url);
    if (r.ok) return r.json();
    if (r.status !== 429 || attempt === 4 || Number(r.headers.get("retry-after")) > 5) {
      throw Object.assign(new Error(`${r.status} ${url}`), { status: r.status });
    }
    await new Promise((done) => setTimeout(done, 400 * attempt));
  }
};

// Every row of a skater stats query. The stats API returns at most 100 rows per request (it used to honour
// limit=-1 but quietly stopped in Nov 2026), so page through with `start`, sorted by player id so pages don't
// overlap. One request at a time: the API rate-limits bursts. `query` is the rest of the URL, e.g.
// `cayenneExp=...` or `isAggregate=true&cayenneExp=...`. Returns { data, total } like a single call did.
const PAGE = 100;
const BY_ID = encodeURIComponent(JSON.stringify([{ property: "playerId", direction: "ASC" }]));
export const skaterStats = async (query) => {
  const data = [];
  for (let start = 0; ; start += PAGE) {
    const page = await getJson(`${STATS}?limit=${PAGE}&start=${start}&sort=${BY_ID}&${query}`);
    data.push(...page.data);
    if (page.data.length < PAGE || data.length >= page.total) return { data, total: page.total };
  }
};

// Narrows a stats query to these players: " and playerId in (...)". Asking only for the players a page needs is
// much faster than paging through the whole league (the pool's ~250 players are 3 pages instead of 8).
export const onlyIds = (ids) => ` and playerId in (${[...new Set(ids)].join(",") || 0})`;

// ---- What the pages use ----

// Season totals (regular season), one row per skater: { playerId, skaterFullName, positionCode, teamAbbrevs (current
// team last), gamesPlayed, goals, assists, points }. `ids` narrows it to those players. `maxAge` (seconds) is how old
// a saved copy may be ("web" only).
export async function seasonTotals(opts) {
  const { rows, savedAt } = await seasonTotalsOrBackup(opts);
  if (savedAt) throw new Error("the NHL isn't answering and the saved season totals are too old");
  return rows;
}

// The same as { rows, savedAt }. When the NHL isn't answering, this gives the last saved totals (up to a day old) and
// savedAt says when they're from, so the page can say so; otherwise savedAt is null.
export async function seasonTotalsOrBackup({ ids, season = seasonId(), maxAge = 120 } = {}) {
  if (SOURCE === "stats") {
    const q = `cayenneExp=${encodeURIComponent(`seasonId=${season} and gameTypeId=2${ids ? onlyIds(ids) : ""}`)}`;
    return { rows: (await skaterStats(q)).data, savedAt: null };
  }
  const copy = await totalsCopy(season, maxAge);
  return { rows: only(copy.data.rows, ids), savedAt: age(copy) > Math.max(maxAge, MAX_STALE) && !quiet(copy) ? copy.at : null };
}

// Every skater who played on one date (regular season), one row each: { playerId, skaterFullName, positionCode,
// teamAbbrev, opponentTeamAbbrev, homeRoad, gamesPlayed, goals, assists, points }. From "web" the name is short
// ("J. Miller"); use the one in seasonTotals.
export async function dayLines(date, ids) {
  if (SOURCE === "stats") {
    const exp = `gameDate>="${date}" and gameDate<="${date}" and gameTypeId=2${ids ? onlyIds(ids) : ""}`;
    return (await skaterStats(`isGame=true&cayenneExp=${encodeURIComponent(exp)}`)).data;
  }
  return only((await dayCopy(date)).data.rows, ids);
}

// Totals over from..to (both included): { playerId, gamesPlayed, goals, assists, points } for whoever played. "web"
// adds up the saved days. The morning job saves them; a few missing ones are fetched here, and if there are more than
// that it throws an error with `ready` and `days` (how many of the days are saved so far).
const FILL = 3;
export async function rangeTotals(from, to, ids) {
  if (SOURCE === "stats") {
    const exp = `gameDate>="${from}" and gameDate<="${to}" and gameTypeId=2${ids ? onlyIds(ids) : ""}`;
    return (await skaterStats(`isAggregate=true&cayenneExp=${encodeURIComponent(exp)}`)).data;
  }
  const dates = datesBetween(from, to);
  const days = await Promise.all(dates.map((d) => load(`day-${d}`)));
  const missing = dates.map((_, i) => i).filter((i) => !days[i]?.data.final);
  for (const i of missing.slice(0, FILL)) days[i] = await dayCopy(dates[i]);
  if (missing.length > FILL) {
    const ready = dates.length - missing.length + FILL;
    throw Object.assign(new Error(`only ${ready} of ${dates.length} days are saved so far`), { ready, days: dates.length });
  }
  const sum = new Map();
  for (const day of days) addUp(sum, only(day.data.rows, ids), 1);
  return [...sum.values()];
}

// Season totals as they stood at the end of a past date, same rows as seasonTotals. "web" uses the copy the morning job
// saved that night; failing that, the nearest later totals minus the games played since.
export async function totalsAsOf(date, ids) {
  const season = seasonId(date);
  if (SOURCE === "stats") {
    const extra = ids ? onlyIds(ids) : "";
    const exp = `seasonId=${season} and gameDate<="${date}" and gameTypeId=2${extra}`;
    const rows = (await skaterStats(`isAggregate=true&cayenneExp=${encodeURIComponent(exp)}`)).data;
    const now = new Map((await seasonTotals({ ids, season })).map((p) => [p.playerId, p])); // an aggregate has no teams
    return rows.map((p) => ({ ...p, teamAbbrevs: now.get(p.playerId)?.teamAbbrevs ?? "" }));
  }
  const saved = await load(`asof-${date}`);
  if (saved) return only(saved.data.rows, ids);
  const yesterday = etDate(-1);
  const sum = new Map();
  const base = await load(`asof-${yesterday}`);
  if (base) addUp(sum, only(base.data.rows, ids), 1);
  else {
    const [rows, today] = await Promise.all([seasonTotals({ ids, season }), dayLines(etDate(), ids)]);
    addUp(sum, rows, 1);
    addUp(sum, today, -1);
  }
  if (date < yesterday) addUp(sum, await rangeTotals(datesBetween(date, yesterday).at(-2), yesterday, ids), -1);
  return [...sum.values()].filter((p) => p.gamesPlayed > 0);
}

// This week's games that are going ahead: { date, start (UTC), home, away }. Postponed games are left out; finished
// ones are kept.
export async function weekGames() {
  const today = etDate();
  const copy = await shared("schedule", (c) => c.data.from === today && age(c) < 600, async () => ({
    from: today,
    games: (await getJson(`${WEB}/schedule/${today}`)).gameWeek.flatMap((d) =>
      d.games
        .filter((g) => !g.gameScheduleState || g.gameScheduleState === "OK")
        .map((g) => ({ date: d.date, start: g.startTimeUTC, home: g.homeTeam.abbrev, away: g.awayTeam.abbrev }))
    ),
  }));
  return copy.data.games;
}

// team -> regular-season games played
export async function teamGamesPlayed() {
  const copy = await shared("teams", (c) => age(c) < 600, async () =>
    (await getJson(`${WEB}/standings/${etDate()}`)).standings.map((t) => [t.teamAbbrev.default, t.gamesPlayed])
  );
  return new Map(copy.data);
}

// The morning job (functions/morning.mjs). Saves yesterday's scoring and the season totals as of yesterday, then any of
// the last `back` days still missing, newest first, until it has made about `most` NHL requests. Run it again later for
// the rest.
export async function saveMorning({ back = 14, most = 45 } = {}) {
  if (SOURCE === "stats") return "nothing to save: the stats service is in use";
  const did = [];
  const yesterday = etDate(-1);
  const season = seasonId(yesterday);
  const day = await dayCopy(yesterday);
  if (!day.data.final) did.push(`${yesterday} isn't final yet`);
  else if (!(await load(`asof-${yesterday}`)) && isQuiet(Date.now())) {
    const totals = await totalsCopy(season, 120);
    const before = await load(`asof-${etDate(-2)}`);
    const gp = (copy) => copy.data.rows.reduce((n, p) => n + p.gamesPlayed, 0);
    if (!quiet(totals)) did.push("season totals couldn't be refreshed");
    else if (before && before.data.season === season && gp(totals) - gp(before) !== day.data.rows.length) {
      // The season totals haven't caught up with last night: fetch them again next run instead of saving these.
      await save(`totals-${season}`, { ...totals, at: 0 });
      did.push(`season totals don't match ${yesterday} yet`);
    } else {
      await save(`asof-${yesterday}`, { at: totals.at, data: { season, rows: totals.data.rows } });
      did.push(`saved totals as of ${yesterday}`);
    }
  }
  for (const date of datesBetween(etDate(-back), etDate(-2))) {
    if ((await load(`day-${date}`))?.data.final) continue;
    if (sent.length + 17 > most) { // a day is one request plus one per game, at most 16
      did.push("more days to save next time");
      break;
    }
    await dayCopy(date);
    did.push(`saved ${date}`);
  }
  return did.join("; ") || "already up to date";
}

// ---- The "web" source ----

const only = (rows, ids) => {
  if (!ids) return rows;
  const want = new Set(ids);
  return rows.filter((r) => want.has(r.playerId));
};
const age = (copy) => (Date.now() - copy.at) / 1000;
const MAX_STALE = 30 * 60; // if a refresh fails, a saved copy up to this old (seconds) is used without a word
const BACKUP = 24 * 3600; // ...and up to this old if the caller can tell visitors about it

// No games are played between 4 and 10 AM ET, so totals fetched since 4 stay right until 10.
const isQuiet = (ms) => etHour(ms) >= 4 && etHour(ms) < 10;
const quiet = (copy) => isQuiet(copy.at) && isQuiet(Date.now()) && age(copy) < 6 * 3600;

const totalsCopy = (season, maxAge) =>
  shared(`totals-${season}`, (c) => age(c) < maxAge || quiet(c), (old) => webTotals(season, old));

// Once every game is official the day is kept for good.
async function dayCopy(date) {
  const copy = await shared(`day-${date}`, (c) => c.data.final || age(c) < 120, () => webDay(date));
  if (!copy.data.final && age(copy) > MAX_STALE) throw new Error(`the NHL isn't answering for ${date}`);
  return copy;
}

// Adds (or with sign -1 takes away) rows' numbers in a Map of playerId -> row
const COUNTS = ["gamesPlayed", "goals", "assists", "points"];
function addUp(sum, rows, sign) {
  for (const row of rows) {
    if (!sum.has(row.playerId)) sum.set(row.playerId, { ...row, gamesPlayed: 0, goals: 0, assists: 0, points: 0 });
    const t = sum.get(row.playerId);
    for (const k of COUNTS) t[k] += sign * row[k];
  }
}

// One saved copy of `build()` for all pages, as { at, data }. Uses the copy while `fresh(copy)`; otherwise one function
// refreshes it and the others use the old copy or wait for the new one. If the refresh fails, the result may be up to a
// day old: the caller decides whether that will do.
const running = new Map(); // key -> refresh under way in this process
async function shared(key, fresh, build) {
  const copy = await load(key); // checked per caller, since each accepts a different age
  if (copy && fresh(copy)) return copy;
  if (!running.has(key)) running.set(key, refresh(key, fresh, build).finally(() => running.delete(key)));
  return running.get(key);
}
async function refresh(key, fresh, build) {
  let copy = await load(key);
  if (copy && fresh(copy)) return copy;
  const within = (limit) => copy && age(copy) < limit;
  const mine = await claim(key, 40000);
  if (mine !== true) {
    for (let i = 0; i < 25 && mine !== "failed" && !within(MAX_STALE); i++) {
      await new Promise((done) => setTimeout(done, 800));
      copy = await load(key);
    }
    if (within(BACKUP) || (copy && fresh(copy))) return copy;
    throw new Error(`no saved copy of ${key}, and its refresh hasn't worked`);
  }
  copy = await load(key); // someone may have finished just before the claim
  if (copy && fresh(copy)) return release(key).then(() => copy);
  try {
    const next = { at: Date.now(), data: await build(copy?.data) };
    await save(key, next);
    await release(key);
    return next;
  } catch (e) {
    await release(key, 60000);
    console.warn(`refreshing ${key} failed: ${e.message}`);
    if (within(BACKUP)) return copy;
    throw e;
  }
}

// Runs fn over the list, 4 at a time, keeping the order.
async function each(list, fn) {
  const out = [];
  let next = 0;
  await Promise.all([1, 2, 3, 4].map(async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i]);
    }
  }));
  return out;
}

// A missing team would quietly drop its players' points, so any team failing fails the whole refresh.
const TEAMS = ["ANA", "BOS", "BUF", "CAR", "CBJ", "CGY", "CHI", "COL", "DAL", "DET", "EDM", "FLA", "LAK", "MIN", "MTL", "NJD",
  "NSH", "NYI", "NYR", "OTT", "PHI", "PIT", "SEA", "SJS", "STL", "TBL", "TOR", "UTA", "VAN", "VGK", "WPG", "WSH"];

async function webTotals(season, old) {
  const clubs = await each(TEAMS, (team) =>
    getJson(`${WEB}/club-stats/${team}/${season}/2`).catch((e) => {
      if (e.status === 404) return null;
      throw e;
    })
  );
  // No team has a page before a new season's first games. At any other time that means something is wrong.
  const missing = TEAMS.filter((_, i) => !clubs[i]);
  if (missing.length === TEAMS.length && ["09", "10"].includes(etDate().slice(5, 7))) return { rows: [], traded: {} };
  if (missing.length) throw new Error(`no season stats for ${missing.join(", ")}`);

  const byId = new Map();
  clubs.forEach((club, i) => {
    for (const s of club.skaters) {
      if (!byId.has(s.playerId)) {
        byId.set(s.playerId, { playerId: s.playerId, skaterFullName: `${s.firstName.default} ${s.lastName.default}`, positionCode: s.positionCode, gamesPlayed: 0, goals: 0, assists: 0, points: 0, gp: {} });
      }
      const r = byId.get(s.playerId);
      for (const k of COUNTS) r[k] += s[k];
      r.gp[TEAMS[i]] = s.gamesPlayed;
    }
  });

  // A traded player is listed by each team he played for, which doesn't say where he is now. Look that up once, then
  // remember it: after that, the team his games played goes up with is the current one.
  const traded = {};
  const rows = [...byId.values()];
  await each(rows.filter((r) => Object.keys(r.gp).length > 1), async (r) => {
    const was = old?.traded?.[r.playerId];
    const teams = Object.keys(r.gp);
    let team;
    if (was && teams.length === Object.keys(was.gp).length) team = teams.find((t) => r.gp[t] > (was.gp[t] ?? 0)) ?? was.team;
    else team = (await getJson(`${WEB}/player/${r.playerId}/landing`).catch(() => null))?.currentTeamAbbrev;
    if (team) traded[r.playerId] = { gp: r.gp, team };
  });
  for (const r of rows) {
    const teams = Object.keys(r.gp);
    const now = traded[r.playerId]?.team;
    r.teamAbbrevs = (now ? [...teams.filter((t) => t !== now), now] : teams).join(",");
    delete r.gp;
  }
  return { rows, traded };
}

// Finished games only, so a game still being played after midnight shows up once it ends.
async function webDay(date) {
  const games = (await getJson(`${WEB}/score/${date}`)).games.filter(
    (g) => g.gameType === 2 && g.gameDate === date && (!g.gameScheduleState || g.gameScheduleState === "OK")
  );
  const done = games.filter((g) => ["FINAL", "OFF"].includes(g.gameState));
  const rows = (await each(done, async (g) => {
    const box = (await getJson(`${WEB}/gamecenter/${g.id}/boxscore`)).playerByGameStats;
    return [["awayTeam", "homeTeam", "R"], ["homeTeam", "awayTeam", "H"]].flatMap(([us, them, homeRoad]) =>
      [...box[us].forwards, ...box[us].defense].map((p) => ({
        playerId: p.playerId, skaterFullName: p.name.default, positionCode: p.position, teamAbbrev: g[us].abbrev,
        opponentTeamAbbrev: g[them].abbrev, homeRoad, gamesPlayed: 1, goals: p.goals, assists: p.assists, points: p.points,
      }))
    );
  })).flat();
  return { rows, final: date < etDate() && games.every((g) => g.gameState === "OFF") };
}
