import assert from "node:assert/strict";
import test from "node:test";
import { capacityDecision } from "./teamlead-v2/capacity.mjs";

const now = Date.parse("2026-01-01T00:00:00Z");
const restart = (s) => JSON.parse(JSON.stringify(s));
const seats = { local: 1, occupied: 1, cap: 10, limit: 10, free: 9 };
const clear = { cpu: "none", memory: "none", io: "none", disk: "none" };
const measured = (pressure, providers = { p: { available: true } }) => ({
  machine: { pressure },
  providers,
});
const capacityInput = {
  op: "reserve",
  now,
  observedAt: now,
  maxAgeMs: 1000,
  seats,
  capacity: measured(clear),
  providerInstanceId: "p",
  policy: {},
};
const assess = (overrides = {}) => capacityDecision({ ...capacityInput, ...overrides });

test("alternating team limits never become host pressure, including after restart", () => {
  const busy = { ...seats, local: 3, occupied: 4 };
  let previous;
  for (let round = 0; round < 200; round++) {
    const at = now + round * 2;
    const small = assess({
      now: at,
      observedAt: at,
      previous,
      ...(round % 2 ? { policy: { concurrency: 2 } } : { seats: { ...seats, cap: 2 } }),
    });
    assert.equal(small.ceiling, 2);
    previous = assess({ seats: busy, previous: restart(small), now: at + 1, observedAt: at + 1 });
    assert.equal(previous.ceiling, 10);
    assert.ok(previous.allowed);
  }
  const capped = assess({ policy: { concurrency: 1 } });
  assert.equal(capped.blocked, "team");
  assert.equal(assess({ previous: capped }).ceiling, 10);
});

test("host recovery follows distinct observations even when a small team takes the readings", () => {
  const small = { policy: { concurrency: 2 } };
  let previous = assess({ ...small, capacity: measured({ ...clear, io: "severe" }) });
  for (let i = 1; i <= 10; i++) {
    const timing = { now: now + i, observedAt: now + i };
    const limited = assess({ ...small, ...timing, previous });
    assert.equal(limited.ceiling, 2);
    const { hostCeiling, observedAt } = restart(limited);
    previous = assess({ ...timing, previous: { hostCeiling, observedAt } });
    assert.equal(previous.ceiling, Math.min(10, i + 1));
  }
  const elevated = assess({ ...small, capacity: measured({ ...clear, cpu: "elevated" }) });
  assert.equal(elevated.hostCeiling, 5);
  assert.equal(assess({ previous: elevated }).ceiling, 5);
  assert.equal(assess({ previous: elevated, now: now + 1, observedAt: now + 1 }).ceiling, 6);
});

test("each severe signal holds starts, elevated throttles, only new fresh readings recover", () => {
  for (const key of Object.keys(clear)) {
    const elevated = assess({ capacity: measured({ ...clear, [key]: "elevated" }) });
    assert.ok(elevated.ceiling < assess().ceiling);
    assert.equal(elevated.pressure, "elevated");
    const severe = assess({ capacity: measured({ [key]: "severe" }) });
    assert.equal(severe.allowed, false);
    assert.equal(severe.reason, "capacity");
    assert.equal(severe.ceiling, 1);
    assert.equal(assess({ previous: severe }).allowed, false);
    assert.equal(assess({ previous: severe, observedAt: now - 1 }).allowed, false);
    const first = assess({ previous: restart(severe), now: now + 1, observedAt: now + 1 });
    assert.equal(first.ceiling, 2);
    assert.equal(first.allowed, true);
    assert.equal(assess({ previous: first, now: now + 2, observedAt: now + 1 }).ceiling, 2);
    assert.equal(assess({ previous: first, now: now + 2, observedAt: now + 2 }).ceiling, 3);
  }
});

test("unknown, malformed, partial, stale and future telemetry never implies spare machine capacity", () => {
  for (const change of [
    { capacity: undefined },
    { capacity: measured({ cpu: "none" }) },
    { capacity: measured({ ...clear, disk: "ok" }) },
    { observedAt: undefined },
    { observedAt: now - 1001 },
    { observedAt: now + 1 },
  ]) {
    const result = assess(change);
    assert.equal(result.pressure, "unknown");
    assert.equal(result.ceiling, 2);
    assert.ok(result.uncertainty.length);
    assert.equal(assess({ ...change, seats: { ...seats, local: 2, occupied: 2 } }).allowed, false);
  }
  assert.equal(assess({ observedAt: now - 1000 }).pressure, "none");
  assert.throws(() => assess({ now: undefined }), /time/);
  assert.throws(() => assess({ maxAgeMs: -1 }), /freshness/);
  const held = assess({ capacity: measured({ ...clear, io: "severe" }) });
  assert.equal(assess({ previous: held, capacity: undefined }).allowed, false);
  assert.equal(assess({ previous: held, observedAt: now - 1001 }).allowed, false);
});

test("provider constraints, unknown availability and reservation races count seats at each gate", () => {
  const claim = { op: "launch", seats: { ...seats, local: 2, occupied: 2 } };
  for (const change of [{}, claim]) {
    for (const capacity of [
      { ...measured(clear), freeSlots: 0 },
      measured(clear, { p: { available: false, reason: "private" } }),
      measured(clear, { p: { remaining: 0 } }),
      measured(clear, { p: { remaining: -1 } }),
    ]) {
      const held = assess({ ...change, capacity });
      assert.equal(held.allowed, false);
      assert.ok(!JSON.stringify(held).includes("private"));
    }
    const unknown = assess({ ...change, capacity: measured(clear, {}) });
    assert.equal(unknown.providerAvailable, null);
    assert.ok(unknown.uncertainty.length);
    assert.equal(
      assess({ ...change, capacity: measured(clear, { p: { remaining: 0.01 } }) }).allowed,
      true,
    );
  }
  const capacity = { ...measured(clear), freeSlots: 1 };
  assert.ok(assess({ capacity }).allowed);
  assert.equal(assess({ capacity, otherReservations: 1 }).allowed, false);
  assert.ok(assess({ ...claim, capacity }).allowed);
  assert.equal(
    assess({ ...claim, capacity: measured({ ...clear, disk: "severe" }) }).allowed,
    false,
  );
});

test("the project, team and owner ceilings include the lead and never terminate occupied seats", () => {
  for (const change of [
    { policy: { concurrency: 2 } },
    { seats: { ...seats, cap: 2 } },
    { seats: { ...seats, occupied: 9 } },
  ]) {
    const prior = change.seats ?? seats;
    const occupied = { ...prior, local: 2, occupied: prior.occupied + 1 };
    assert.ok(assess(change).allowed);
    assert.equal(assess({ ...change, seats: occupied }).allowed, false);
    assert.ok(assess({ ...change, seats: occupied, op: "launch" }).allowed);
  }
  const full = { ...seats, local: 6, occupied: 10 };
  const snapshot = structuredClone(full);
  const result = assess({ seats: full, policy: { concurrency: 1 }, op: "launch" });
  assert.equal(result.allowed, false);
  assert.equal(result.ceiling, 1);
  assert.equal("cancel" in result, false);
  assert.deepEqual(full, snapshot);
  assert.equal(assess({ seats: { ...full, limit: 20 } }).allowed, true);
  assert.throws(() => assess({ seats: { ...seats, local: 0 } }), /seat/);
});

test("missing owner and project limits never create a fixed ceiling", () => {
  const busy = { local: 22, occupied: 47, cap: "unlimited" };
  const result = assess({ seats: busy });
  assert.ok(result.allowed);
  assert.equal(result.hostCeiling, null);
  assert.equal(result.ceiling, null);
  assert.ok(assess({ seats: busy, previous: restart(result) }).allowed);
  assert.equal(assess({ seats: busy, policy: { concurrency: 22 } }).blocked, "team");
  assert.ok(assess({ seats: busy, policy: { concurrency: 23 } }).allowed);
  assert.equal(assess({ seats: { ...busy, limit: 47 } }).blocked, "project");
  assert.equal(assess({ seats: busy, capacity: undefined }).allowed, false);
  assert.throws(() => assess({ policy: { concurrency: 0 } }), /owner/);
  assert.throws(() => assess({ policy: { concurrency: null } }), /owner/);
});

test("host pressure counts external work and other teams, leaving unrelated hosts eligible", () => {
  const capacity = measured({ ...clear, cpu: "elevated" });
  const busy = { ...seats, occupied: 5 };
  assert.equal(assess({ capacity, seats: busy }).blocked, "pressure");
  const separate = { ...busy, hostOccupied: 1 };
  assert.ok(assess({ capacity, seats: separate }).allowed);
  assert.equal(assess({ capacity, seats: { ...separate, occupied: 10 } }).blocked, "project");
  const unknown = { capacity: undefined, seats: busy };
  assert.equal(assess(unknown).allowed, false);
  assert.ok(assess({ ...unknown, seats: separate }).allowed);
  const stale = { previous: assess({ capacity }), observedAt: now - 1 };
  assert.equal(assess(stale).pressure, "unknown");
  assert.equal(assess({ maxAgeMs: undefined }).pressure, "unknown");
});

test("provider pressure stays local to that provider at reserve and launch", () => {
  const capacity = measured(clear, {
    p: { available: true, pressure: "elevated" },
    q: { available: true, pressure: "none" },
    r: { available: true, pressure: "severe", reason: "private" },
  });
  for (const op of ["reserve", "launch"]) {
    const occupied = op === "launch" ? 6 : 5;
    const snapshot = { ...seats, local: occupied, occupied };
    const input = { op, capacity, seats: snapshot };
    const throttled = assess(input);
    assert.equal(throttled.blocked, "provider");
    assert.equal(throttled.hostCeiling, seats.limit);
    assert.ok(assess({ ...input, providerInstanceId: "q", previous: throttled }).allowed);
    const few = { ...input, seats: { ...snapshot, providerOccupied: Number(op === "launch") } };
    assert.ok(assess(few).allowed);
    assert.ok(assess({ ...few, providerInstanceId: "unknown" }).allowed);
    assert.equal(assess({ ...input, providerInstanceId: "unknown" }).allowed, false);
    const severe = assess({ ...few, providerInstanceId: "r" });
    assert.equal(severe.blocked, "provider");
    assert.ok(!JSON.stringify(severe).includes("private"));
  }
  assert.equal(assess({ capacity: measured(clear, { p: { pressure: "invalid" } }) }).allowed, false);
  assert.equal(assess({ capacity: measured(clear, { p: { pressure: "severe" } }) }).allowed, false);
  assert.equal(assess({ capacity: measured(clear, { p: { remaining: 0 } }) }).providerAvailable, false);
});

test("launch admits the first held claim under pressure without releasing the other seats", () => {
  const held = { ...seats, local: 3, occupied: 3 };
  const oneSlot = { ...measured(clear), freeSlots: 1 };
  for (const capacity of [undefined, measured(clear, {}), oneSlot]) {
    const input = { op: "launch", seats: held, capacity, otherReservations: 1 };
    assert.ok(assess({ ...input, seats: { ...held, local: 2, occupied: 2 }, otherReservations: 0 }).allowed);
    assert.ok(assess(input).allowed);
    // Both claims see the same locked snapshot, even if considered in reverse order.
    assert.deepEqual([1, 0].map((reservationsAhead) =>
      assess({ ...input, reservationsAhead }).allowed), [false, true]);
    assert.equal(assess({ ...input, op: "reserve", otherReservations: 2 }).allowed, false);

    // A launch changes reserved to unknown before dispatch. The seat count
    // stays the same, but this start now consumes capacity until reconciled.
    const next = { ...input, otherReservations: 0, startsSinceObservation: 1 };
    assert.equal(assess(next).allowed, false);
    assert.equal(assess({ ...next, capacity: { ...oneSlot, freeSlots: 0 }, startsSinceObservation: 0 }).allowed, false);
    assert.ok(assess({ ...next, seats: { ...held, local: 2, occupied: 2 }, startsSinceObservation: 0 }).allowed);
  }
});

test("only unlaunched claims behind this one yield under pressure, never hard limits or busy seats", () => {
  const input = { op: "launch", seats: { ...seats, local: 6, occupied: 6 }, otherReservations: 4 };
  const elevated = measured({ ...clear, io: "elevated" });
  for (const [capacity, admitted] of [
    [measured(clear), 5],
    [elevated, 4],
    [measured(clear, { p: { available: true, pressure: "elevated" } }), 4],
    [{ ...measured(clear), freeSlots: 2 }, 2],
    [undefined, 1],
    [measured({ ...clear, memory: "severe" }), 0],
    [measured(clear, { p: { available: false } }), 0],
    [{ ...measured(clear), freeSlots: 0 }, 0],
  ]) {
    for (let reservationsAhead = 0; reservationsAhead < 5; reservationsAhead++)
      assert.equal(assess({ ...input, capacity, reservationsAhead }).allowed, reservationsAhead < admitted);
  }
  assert.equal(assess({ ...input, policy: { concurrency: 5 } }).blocked, "team");
  assert.equal(assess({ ...input, seats: { ...input.seats, cap: 5 } }).blocked, "team");
  assert.equal(assess({ ...input, seats: { ...input.seats, limit: 5 } }).blocked, "project");
  assert.equal(assess({ ...input, capacity: undefined, otherReservations: 3 }).allowed, false);
  for (const change of [
    { otherReservations: 5 }, { reservationsAhead: 5 }, { reservationsAhead: -1 },
    { startsSinceObservation: -1 },
  ]) assert.throws(() => assess({ ...input, ...change }), /seat/);
});

test("a queued hold on another host or provider cannot hide a running worker", () => {
  const input = {
    op: "launch", capacity: undefined, otherReservations: 1,
    seats: { ...seats, local: 3, occupied: 4, hostOccupied: 3, providerOccupied: 2 },
  };
  // The other hold might be on the fourth seat. Require the locked scope
  // counts before discounting it from the host and provider.
  assert.equal(assess(input).allowed, false);
  const here = { ...input.seats, hostBehind: 1 };
  assert.ok(assess({ ...input, seats: here }).allowed);
  const mixed = { ...input.seats, hostOccupied: 4 };
  assert.equal(assess({ ...input, seats: mixed, capacity: measured(clear, {}) }).blocked, "provider");
  assert.ok(assess({ ...input, seats: { ...mixed, providerBehind: 1 }, capacity: measured(clear, {}) }).allowed);
  assert.throws(() => assess({ ...input, seats: { ...here, hostBehind: 2 } }), /seat/);
  const small = { ...input, capacity: measured({ ...clear, io: "elevated" }), policy: { concurrency: 3 } };
  assert.equal(assess(small).blocked, "pressure");
  assert.ok(assess({ ...small, seats: { ...here, localBehind: 1 } }).allowed);
});
