import { requireThat as check } from "./files.mjs";
import { assertCapacity } from "./selection.mjs";

const count = (n) => Number.isSafeInteger(n) && n >= 0;
const positive = (n) => count(n) && n > 0;
const levels = ["none", "elevated", "severe"];

// Only a locked, explicit limit is a ceiling. With no ceiling, a fresh clear
// reading permits the next start, without promising any number of future ones.
function limitOf(value) {
  if (value == null || value === "unlimited") return Infinity;
  check(positive(value), "Invalid seat limit");
  return value;
}

function hostPressure(machine, fresh, uncertainty) {
  const signals = ["cpu", "memory", "io", "disk"].map((key) => machine?.pressure?.[key]);
  const complete = signals.every((v) => levels.includes(v));
  if (!complete) uncertainty.push("Machine pressure is incomplete.");
  if (signals.includes("severe")) return "severe";
  if (!fresh || !complete) return "unknown";
  return signals.includes("elevated") ? "elevated" : "none";
}

// Count the lead, then cut worker concurrency under elevated pressure.
// Unknown capacity permits serial work only. No retries or launches are
// inferred from elapsed time, and no decision evicts an existing occupant.
function throttle(pressure, limit) {
  if (pressure === "none") return limit;
  if (pressure === "severe") return 1;
  if (pressure === "unknown" || !Number.isFinite(limit)) return 2;
  return 1 + Math.floor((limit - 1) / 2);
}

// Supply seats from the same locked snapshot at reserve and launch. local
// and occupied include the lead and external work. Optionally provide
// hostOccupied (including the lead) and providerOccupied (workers only) to
// isolate unrelated hosts and providers. A launch already owns its seat.
// otherReservations counts unused holds excluding this claim. At reserve
// all have priority. At launch pass reservationsAhead in stable claim order
// (zero for the next locked claim). Never count an unknown launch as held.
// Recompute under the lock after each claim. startsSinceObservation counts
// starts consuming freeSlots that the supplied reading does not yet reflect.
// Store {hostCeiling, observedAt} per host, never the effective team ceiling.
export function capacityDecision({
  op, seats, policy, capacity, providerInstanceId, now, observedAt = capacity?.observedAt,
  maxAgeMs, previous, otherReservations = 0, reservationsAhead = 0, startsSinceObservation = 0,
}) {
  check(op === "reserve" || op === "launch", "Expected reserve or launch");
  check(count(now), "Supply current time in milliseconds");
  check(maxAgeMs === undefined || count(maxAgeMs), "Supply the observation freshness interval");
  check(typeof providerInstanceId === "string" && providerInstanceId.trim(), "Supply the approved provider");
  const { local, occupied, cap, limit, hostOccupied = occupied, providerOccupied = hostOccupied - 1 } = seats;
  const launch = op === "launch";
  const ahead = launch ? reservationsAhead : otherReservations;
  const behind = otherReservations - ahead;
  // Only discount holds known to be in the same population. When the
  // snapshot spans teams, hosts or providers, supply their scoped counts.
  const {
    localBehind = local === occupied ? behind : 0,
    hostBehind = hostOccupied === occupied ? behind : 0,
    providerBehind = providerOccupied === hostOccupied - 1 ? hostBehind : 0,
  } = seats;
  check(
    positive(local) && positive(occupied) && occupied >= local &&
      positive(hostOccupied) && count(providerOccupied) && count(otherReservations) &&
      count(startsSinceObservation) && count(reservationsAhead) && reservationsAhead <= otherReservations &&
      [localBehind, hostBehind, providerBehind].every((n) => count(n) && n <= behind) &&
      (!launch || (occupied > otherReservations + 1 && local > localBehind + 1 &&
        hostOccupied > hostBehind + 1 && providerOccupied > providerBehind)),
    "Invalid seat snapshot",
  );
  const concurrency = policy?.concurrency;
  check(concurrency === undefined || concurrency === "auto" || positive(concurrency),
    "Invalid owner concurrency");
  const team = Math.min(limitOf(cap), concurrency === "auto" ? Infinity : limitOf(concurrency));
  const project = limitOf(limit);
  const last = previous?.observedAt ?? null;
  if (previous != null)
    check((positive(previous.hostCeiling) || previous.hostCeiling === null) &&
      (last === null || count(last)), "Invalid previous capacity");
  const fresh = count(observedAt) && observedAt <= now && now - observedAt <= maxAgeMs &&
    (last === null || observedAt >= last);
  const uncertainty = [];
  if (!fresh) uncertainty.push("Missing, stale or future observation time.");
  const pressure = hostPressure(capacity?.machine, fresh, uncertainty);
  let hostCeiling = throttle(pressure, project);
  // Do not let a replayed, partial or older observation ease a hold.
  if (previous?.hostCeiling != null) {
    const recover = fresh && pressure !== "unknown" && (last === null || observedAt > last);
    hostCeiling = Math.min(hostCeiling, previous.hostCeiling + Number(recover));
  }

  const provider = capacity?.providers?.[providerInstanceId];
  let providerAvailable = null;
  let providerPressure = "unknown";
  let providerBlocked = false;
  try {
    const entry = assertCapacity(capacity, providerInstanceId).get(providerInstanceId);
    check(entry?.pressure == null || levels.includes(entry.pressure), "Invalid provider pressure");
    if (fresh && (entry?.available === true || entry?.remaining > 0)) {
      providerAvailable = true;
      providerPressure = entry.pressure ?? "none";
    }
    if (entry?.pressure === "severe") providerPressure = "severe";
    providerBlocked = capacity?.freeSlots != null && capacity.freeSlots <= ahead + startsSinceObservation;
  } catch {
    providerBlocked = true;
    if (provider?.available === false || provider?.remaining === 0) providerAvailable = false;
    else if (capacity?.freeSlots !== 0) uncertainty.push("Invalid provider capacity.");
  }
  if (providerAvailable === null) uncertainty.push("Provider availability is unconfirmed.");

  const needed = Number(!launch);
  const providerCeiling = providerPressure === "none" ? Infinity : throttle(providerPressure, project) - 1;
  // A host's recovery state must not inherit one team's owner limit.
  const teamCeiling = pressure === "elevated" && Number.isFinite(team) ? throttle(pressure, team) : team;
  const ceiling = Math.min(teamCeiling, hostCeiling, providerCeiling + 1);
  let blocked = null;
  if (providerBlocked || providerOccupied - providerBehind + needed > providerCeiling) blocked = "provider";
  else if (occupied + needed > project) blocked = "project";
  else if (local + needed > team) blocked = "team";
  else if (hostOccupied - hostBehind + needed > hostCeiling || local - localBehind + needed > teamCeiling)
    blocked = "pressure";
  return {
    allowed: blocked === null,
    ...(blocked && { reason: "capacity", blocked }),
    pressure,
    hostCeiling: Number.isFinite(hostCeiling) ? hostCeiling : null,
    ceiling: Number.isFinite(ceiling) ? ceiling : null,
    providerAvailable,
    providerPressure,
    uncertainty,
    observedAt: fresh ? observedAt : last,
  };
}
