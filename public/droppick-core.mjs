// Midseason drop/pick rules (rule 8 on the Rules page), shared by the Drop/Pick page and its function
// (netlify/functions/droppick.mjs), so the page and the server check choices the same way.
//
// The event is a starting snapshot plus a list of entries, replayed in order:
//   start   { asOf, maxCost, owners: [{ owner, players: [{ id, round }], bench: [id] }], stats: { id: player } }
//           owners in rosters.json order; stats = every player's season totals at the halfway date, frozen:
//           { name, pos (bible), team, cost, gp, g, a, tp }
//   entries [{ round, owner, drop, pick }] or [{ round, owner, pass: true }]
//
// Rules applied here:
// - Round 1 goes from the lowest owner up, by the halfway standings (rule 9: TP, PPG, goals, fewest GP). Rounds 2 and 3
//   are re-sorted the same way by the totals after the previous round.
// - Rounds 1 and 2: the pick comes off the owner's own bench. An owner who passes round 1 sits out round 2.
// - Round 3: any player not on an active roster priced at maxCost or less, or any bench player (anyone's).
// - Nobody can pick up a player another owner dropped (the Phil Ross Rule), or a player on an active roster. An owner
//   can't take back his own drop either (that would only undo it).
// - After every move the team still has at least 2 each of C, L, R and D.
// - The picked player takes the dropped player's round slot. A pick off the owner's own bench swaps places with the
//   dropped player (the dropped player takes that bench spot); otherwise (round 3 from the general list) the dropped
//   player goes into an extra bench spot (B9), so every player who was ever on the team stays listed (playoff pool).

export const ROUNDS = 3;
export const POSITIONS = ["C", "L", "R", "D"];
export const MIN_PER_POS = 2;

// Standings order, best first (same as byStandings in standings.mjs).
const ppg = (o) => (o.gp ? o.tp / o.gp : 0);
const byStandings = (x, y) => y.tp - x.tp || ppg(y) - ppg(x) || y.g - x.g || x.gp - y.gp;
// Lowest first: the drop/pick order. Owners equal on all four go alphabetically.
const worstFirst = (x, y) => byStandings(y, x) || x.owner.localeCompare(y.owner);

const zero = { name: "?", pos: "?", team: null, cost: null, gp: 0, g: 0, a: 0, tp: 0 };

export function replay(start, entries) {
  const stat = (id) => start.stats[id] ?? { ...zero, name: `Unknown (${id})` };
  const teams = new Map(start.owners.map((o) => [o.owner, { owner: o.owner, players: o.players.map((p) => ({ ...p })), bench: [...o.bench] }]));
  const dropped = new Map(); // player id -> owner who dropped him
  const totals = (owner) => {
    const t = teams.get(owner);
    const sum = (k) => t.players.reduce((n, p) => n + stat(p.id)[k], 0);
    return { owner, tp: sum("tp"), g: sum("g"), gp: sum("gp") };
  };
  const halfway = start.owners.map((o) => totals(o.owner));
  const passedR1 = new Set();
  const rounds = [];
  const rows = [];
  let i = 0;
  for (let round = 1; round <= ROUNDS; round++) {
    const order = start.owners.map((o) => totals(o.owner)).filter((o) => !(round === 2 && passedR1.has(o.owner))).sort(worstFirst).map((o) => o.owner);
    rounds.push({ round, order });
    for (const owner of order) {
      const e = entries[i];
      if (!e) return finish(round, owner);
      i++;
      const before = totals(owner);
      if (e.pass) {
        if (round === 1) passedR1.add(owner);
        rows.push({ n: i, round, owner, pass: true, before: before.tp, after: before.tp });
        continue;
      }
      const t = teams.get(owner);
      const slot = t.players.find((p) => p.id === e.drop);
      const benchAt = t.bench.indexOf(e.pick);
      slot.id = e.pick;
      if (benchAt >= 0) t.bench[benchAt] = e.drop;
      else t.bench.push(e.drop);
      dropped.set(e.drop, owner);
      const after = totals(owner);
      rows.push({ n: i, round, owner, drop: e.drop, pick: e.pick, slot: slot.round, fromBench: benchAt >= 0, before: before.tp, after: after.tp });
    }
  }
  return finish(null, null);

  function finish(round, owner) {
    const active = new Set([...teams.values()].flatMap((t) => t.players.map((p) => p.id)));
    const standings = start.owners.map((o) => ({ ...totals(o.owner), start: halfway.find((h) => h.owner === o.owner).tp })).sort((x, y) => byStandings(x, y) || x.owner.localeCompare(y.owner));
    const turn = round ? { round, owner, n: i + 1 } : null;
    return { teams, dropped, active, rounds, rows, standings, halfway, turn, done: !turn, stat, entriesUsed: i };
  }
}

// Position counts of an owner's active players: { C, L, R, D }.
export function counts(state, owner) {
  const c = Object.fromEntries(POSITIONS.map((p) => [p, 0]));
  for (const p of state.teams.get(owner).players) c[state.stat(p.id).pos] = (c[state.stat(p.id).pos] ?? 0) + 1;
  return c;
}

// Who can be picked by `owner` in `round`, best scorers first: [{ id, where: "bench" | "<Owner>'s bench" | "pool" }].
export function eligiblePicks(start, state, owner, round) {
  // Dropped players are out for everyone (the Phil Ross Rule; taking back your own drop would just undo it).
  const ok = (id) => !state.active.has(id) && !state.dropped.has(id);
  const own = state.teams.get(owner).bench;
  const out = new Map();
  for (const id of own) if (ok(id)) out.set(id, "bench");
  if (round === ROUNDS) {
    for (const t of state.teams.values()) if (t.owner !== owner) for (const id of t.bench) if (ok(id) && !out.has(id)) out.set(id, `${t.owner}'s bench`);
    for (const [id, s] of Object.entries(start.stats)) {
      const n = Number(id);
      if (!out.has(n) && ok(n) && (s.cost == null || s.cost <= start.maxCost)) out.set(n, "pool");
    }
  }
  return [...out].map(([id, where]) => ({ id, where })).sort((x, y) => state.stat(y.id).tp - state.stat(x.id).tp);
}

// Why an entry can't be made now, or "" if it can.
export function check(start, state, e) {
  if (!state.turn) return "The drop/pick is finished.";
  if (e.owner !== state.turn.owner || e.round !== state.turn.round) return `It's ${state.turn.owner}'s turn (round ${state.turn.round}).`;
  if (e.pass) return "";
  const t = state.teams.get(e.owner);
  if (!t.players.some((p) => p.id === e.drop)) return "The dropped player isn't on this owner's active roster.";
  if (!eligiblePicks(start, state, e.owner, e.round).some((p) => p.id === e.pick)) {
    if (state.active.has(e.pick)) return "That player is already on an active roster.";
    if (state.dropped.has(e.pick)) return `${state.dropped.get(e.pick)} dropped that player, so he can't be picked up.`;
    return e.round < ROUNDS ? "In rounds 1 and 2 the pick has to come off the owner's own bench." : `That player costs more than $${start.maxCost.toFixed(2)}.`;
  }
  const c = counts(state, e.owner);
  c[state.stat(e.drop).pos]--;
  c[state.stat(e.pick).pos] = (c[state.stat(e.pick).pos] ?? 0) + 1;
  const short = POSITIONS.filter((p) => c[p] < MIN_PER_POS);
  if (short.length) return `That leaves fewer than ${MIN_PER_POS} at ${short.join(", ")}.`;
  return "";
}

// data/teamFeed.csv after the drop/pick, same layout as before: owner names, rounds 1..16, then bench rows B1..Bn
// (B9 only for owners whose round 3 pick came from the general list). Sheet IDs drop the leading "84".
export function teamFeed(start, state) {
  const owners = start.owners.map((o) => state.teams.get(o.owner));
  const short = (id) => (id ? String(id).replace(/^84/, "") : "");
  const nRounds = Math.max(...owners.map((t) => t.players.length));
  const nBench = Math.max(...owners.map((t) => t.bench.length));
  const lines = [
    ["Number Owners:", ...owners.map((_, i) => i + 1)],
    [nRounds, ...owners.map((t) => t.owner)],
    ...Array.from({ length: nRounds }, (_, r) => [r + 1, ...owners.map((t) => short(t.players.find((p) => p.round === r + 1)?.id))]),
    ["This is the current bench - it reflects changes due to the drop pick.  (dropped players are on the bench; B9 = round 3 drop)"],
    ...Array.from({ length: nBench }, (_, b) => [`B${b + 1}`, ...owners.map((t) => short(t.bench[b]))]),
  ];
  return lines.map((l) => l.join(",")).join("\n") + "\n";
}
