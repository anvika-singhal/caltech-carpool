// Matching logic. Pure functions, no DOM, so it can be tested in Node.
//
// Rule: people can share a ride when they use the same airport, go the same
// direction (to airport or to campus), and every person in the group has
// everyone else's flight time within their own "willing to wait" window.
// Two people A and B are compatible when |tA - tB| <= min(waitA, waitB).
// A group is valid when every pair in it is compatible.

export function toMinutes(dateStr, timeStr) {
  const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number);
  const [hh, mm] = timeStr.slice(0, 5).split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh, mm) / 60000;
}

// Adds `t` (absolute minutes, treating all times as the same local clock).
export function prepare(entries) {
  return entries.map((e) => ({ ...e, t: toMinutes(e.flight_date, e.flight_time) }));
}

export function compatible(a, b) {
  if (a.id === b.id) return false;
  if (a.direction !== b.direction || a.airport !== b.airport) return false;
  return Math.abs(a.t - b.t) <= Math.min(a.wait_minutes, b.wait_minutes);
}

// Everyone this entry could ride with individually (not necessarily with each other).
export function compatibleWith(entry, prepared) {
  return prepared.filter((o) => compatible(entry, o));
}

// A set of people in the time window [a, b] is a valid group if each person's
// own wait covers the farther end of the window from them. Any window yields a
// valid group because the real earliest/latest times lie inside [a, b].
function bestGroup(pool) {
  const times = [...new Set(pool.map((e) => e.t))].sort((x, y) => x - y);
  let best = null;
  for (let i = 0; i < times.length; i++) {
    for (let j = i; j < times.length; j++) {
      const a = times[i];
      const b = times[j];
      const members = pool.filter(
        (e) => e.t >= a && e.t <= b && Math.max(b - e.t, e.t - a) <= e.wait_minutes
      );
      if (!members.length) continue;
      const lo = Math.min(...members.map((e) => e.t));
      const hi = Math.max(...members.map((e) => e.t));
      const span = hi - lo;
      if (
        !best ||
        members.length > best.members.length ||
        (members.length === best.members.length && span < best.span) ||
        (members.length === best.members.length && span === best.span && lo < best.lo)
      ) {
        best = { members, span, lo };
      }
    }
  }
  return best.members;
}

// Splits one pool (same direction and airport) into groups. Repeatedly takes
// the largest valid group, so each person ends up in exactly one suggestion.
function partition(pool) {
  let remaining = [...pool].sort((x, y) => x.t - y.t || x.created_at.localeCompare(y.created_at));
  const groups = [];
  while (remaining.length) {
    const g = bestGroup(remaining);
    if (g.length === 1) {
      // The best group is a single person, so nobody left matches anybody.
      for (const e of remaining) groups.push([e]);
      break;
    }
    groups.push(g);
    const used = new Set(g.map((e) => e.id));
    remaining = remaining.filter((e) => !used.has(e.id));
  }
  return groups;
}

// Returns [{direction, airport, members, start, end}] sorted by direction,
// airport, start time. Groups with one member are people with no match yet.
export function buildGroups(entries) {
  const prepared = prepare(entries);
  const pools = new Map();
  for (const e of prepared) {
    const key = `${e.direction}|${e.airport}`;
    if (!pools.has(key)) pools.set(key, []);
    pools.get(key).push(e);
  }
  const out = [];
  for (const [key, pool] of pools) {
    const [direction, airport] = key.split('|');
    for (const members of partition(pool)) {
      members.sort((x, y) => x.t - y.t);
      out.push({
        direction,
        airport,
        members,
        start: members[0].t,
        end: members[members.length - 1].t,
      });
    }
  }
  out.sort(
    (x, y) =>
      x.direction.localeCompare(y.direction) ||
      x.airport.localeCompare(y.airport) ||
      x.start - y.start
  );
  return out;
}
