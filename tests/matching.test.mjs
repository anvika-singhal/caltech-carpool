import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGroups, prepare, compatible } from '../matching.js';

let n = 0;
const mk = (time, wait, extra = {}) => ({
  id: String(++n), direction: 'to_airport', airport: 'LAX',
  flight_date: '2026-12-20', flight_time: time, wait_minutes: wait,
  created_at: `2026-12-01T00:00:${String(n % 60).padStart(2, '0')}Z`, ...extra,
});
const ids = (g) => g.members.map((m) => m.id).sort();

test('two people within each other\'s wait match', () => {
  const g = buildGroups([mk('10:00', 15), mk('10:15', 30)]);
  assert.equal(g.length, 1);
  assert.equal(g[0].members.length, 2);
});

test('the smaller wait wins: 20 min apart, one only waits 15', () => {
  const g = buildGroups([mk('10:00', 15), mk('10:20', 60)]);
  assert.equal(g.length, 2);
});

test('different airport or direction never match', () => {
  assert.equal(buildGroups([mk('10:00', 60), mk('10:00', 60, { airport: 'BUR' })]).length, 2);
  assert.equal(buildGroups([mk('10:00', 60), mk('10:00', 60, { direction: 'to_campus' })]).length, 2);
});

test('across midnight uses real time', () => {
  const g = buildGroups([mk('23:50', 30), mk('00:10', 30, { flight_date: '2026-12-21' })]);
  assert.equal(g.length, 1);
});

test('different days do not match', () => {
  assert.equal(buildGroups([mk('10:00', 240), mk('10:00', 240, { flight_date: '2026-12-21' })]).length, 2);
});

test('non-transitive case: A-B and B-C ok, A-C not -> not all three', () => {
  const g = buildGroups([mk('10:00', 30), mk('10:30', 30), mk('11:00', 30)]);
  assert.ok(g.every((x) => x.members.length <= 2));
});

test('exact-time (wait 0) matches only identical times', () => {
  assert.equal(buildGroups([mk('10:00', 0), mk('10:00', 0)]).length, 1);
  assert.equal(buildGroups([mk('10:00', 0), mk('10:01', 0)]).length, 2);
});

test('large group of 5 all together', () => {
  const g = buildGroups([mk('09:00', 30), mk('09:10', 30), mk('09:20', 30), mk('09:05', 30), mk('09:15', 30)]);
  assert.equal(g.length, 1);
  assert.equal(g[0].members.length, 5);
});

// Brute force: every suggested group must be pairwise compatible, every entry appears
// once, and the first (largest) group in a pool is a true maximum clique.
test('randomized: groups are valid cliques, partition is complete, and largest is optimal', () => {
  let seed = 12345;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const waits = [0, 15, 30, 45, 60, 90, 120];
  for (let trial = 0; trial < 300; trial++) {
    const size = 1 + Math.floor(rnd() * 10);
    const entries = [];
    for (let i = 0; i < size; i++) {
      const mins = 8 * 60 + Math.floor(rnd() * 12) * 15;
      const t = `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
      entries.push(mk(t, waits[Math.floor(rnd() * waits.length)]));
    }
    const groups = buildGroups(entries);
    const seen = groups.flatMap((g) => g.members.map((m) => m.id)).sort();
    assert.deepEqual(seen, entries.map((e) => e.id).sort());
    for (const g of groups)
      for (const a of g.members) for (const b of g.members) if (a !== b) assert.ok(compatible(a, b));

    const prep = prepare(entries);
    let max = 1;
    for (let mask = 1; mask < 1 << size; mask++) {
      const sub = prep.filter((_, i) => mask & (1 << i));
      if (sub.length <= max) continue;
      if (sub.every((a) => sub.every((b) => a === b || compatible(a, b)))) max = sub.length;
    }
    assert.equal(Math.max(...groups.map((g) => g.members.length)), max);
  }
});
