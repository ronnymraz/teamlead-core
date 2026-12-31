import { active } from "./controls.mjs";
import { capacityDecision, startDecision } from "./adaptive.mjs";
import { verifySettings } from "./proposal.mjs";
import { protocol } from "./protocol.mjs";
import { atomic, hash, read, safe, requireThat as check } from "./files.mjs";
import { assertAvailable, assertCapacity } from "./selection.mjs";

export function startGate(s, event, consent = s.startConsent) {
  if (!protocol(s)) return;
  check(verifySettings(s), "Verify approved run settings before dispatch.");
  const result = startDecision(s, {
    environment: s.environment, project: s.project, lead: s.lead, session: s.history[0].at,
    rev: s.revision, ...event,
  }, { now: Date.now(), consent });
  check(result.allowed, result.reason === "consent" ? "Obtain owner consent with start-request." :
    "Approved " + result.reason + " limit reached.");
}

export function consentRequest(s, { id }) {
  const t = s.tasks.find((item) => item.id === id);
  check(t && s.proposal?.status === "approved", "Name an approved supervised reservation.");
  const e = { op: "launch", id, rev: s.revision, session: s.history[0].at, proposal: s.proposal.key,
    environment: s.environment, project: s.project, lead: s.lead, attempt: t?.attempts.at(-1)?.key };
  const { request } = startDecision(s, e, { now: Date.now() });
  check(protocol(s) && verifySettings(s) && request, "No eligible supervised launch needs consent.");
  return { ...request, op: "approve-start" };
}

// Serialized with board writes. Keep even denied pressure readings, so omitting
// telemetry on the next call cannot make a severe condition disappear.
export function capacityGate(s, task, project, resources, op, p, persist = false) {
  if (!protocol(s)) return;
  const { catalog, capacity } = resources;
  const { host, target } = task.assignment;
  const provider = target.providerInstanceId;
  const file = p?.common && safe(p.common, "teamlead-capacity-" + hash(JSON.stringify([s.environment, host])) + ".json");
  const prior = file ? read(file) : null;
  const previous = prior && JSON.parse(prior);
  const now = Date.now();
  const rows = [];
  let hostOccupied = 0, startsSinceObservation = 0;
  for (const board of project.teams) {
    const live = [];
    for (const t of board.tasks) {
      const a = t.attempts.at(-1);
      if (active(a) && (a.host ?? board.environment) === host) live.push({ board, t, a });
    }
    const events = new Map(board.history.map((h) => [h.key, Date.parse(h.at)]));
    if (capacity?.observedAt != null)
      for (const t of board.tasks) for (const a of t.attempts)
        if (a.launch && (a.host ?? board.environment) === host && events.get(a.launch) >= capacity.observedAt)
          startsSinceObservation++;
    if (board.phase === "closed" || (board !== s && !board.external && !board.tasks.some((t) => active(t.attempts.at(-1))))) continue;
    if (host === board.environment || board === s || live.length) hostOccupied += 1 + board.external + live.length;
    for (const row of live) rows.push({ ...row, at: events.get(row.a.key) ?? 0 });
  }
  const sameProvider = ({ a }) => a.target.providerInstanceId === provider;
  const waiting = rows.filter(({ a }) => a.state === "reserved" && !a.launch && a.clientRequestId)
    .sort((x, y) => x.at - y.at || x.board.lead.localeCompare(y.board.lead) || x.a.key.localeCompare(y.a.key));
  const launching = op === "launch";
  const own = waiting.find((row) => row.t === task);
  const others = waiting.filter((row) => row !== own);
  const ahead = others.filter((row) => {
    if (launching && waiting.indexOf(row) > waiting.indexOf(own)) return false;
    if (row.board.policy?.deadline && now >= Date.parse(row.board.policy.deadline)) return false;
    if (row.board.budget?.limits?.deadline && now >= Date.parse(row.board.budget.limits.deadline)) return false;
    if (row.board.policy?.mode === "supervised" && (row.board.startConsent?.attempt !== row.a.key ||
        row.board.startConsent.rev !== row.board.revision)) return false;
    if (row.board.phase !== "open" || row.board.proposal?.status !== "approved" ||
        row.a.proposal !== row.board.proposal.key || row.t.stale || row.t.hold) return false;
    try {
      if (catalog) assertAvailable(catalog, row.a.target, capacity);
      else assertCapacity(capacity, row.a.target.providerInstanceId);
      return capacity?.providers?.[row.a.target.providerInstanceId]?.pressure !== "severe";
    } catch { return false; }
  });
  const behind = others.filter((row) => !ahead.includes(row));
  const decision = capacityDecision({
    op, now, policy: s.policy, capacity, providerInstanceId: provider, previous,
    maxAgeMs: 60_000, startsSinceObservation,
    otherReservations: others.length, reservationsAhead: ahead.length,
    seats: { ...project.seats, limit: capacity?.projectLimit ?? project.seats.limit, hostOccupied, providerOccupied: rows.filter(sameProvider).length,
      hostBehind: launching ? behind.length : 0,
      providerBehind: launching ? behind.filter(sameProvider).length : 0,
      localBehind: launching ? behind.filter((row) => row.board === s).length : 0 },
  });
  if (persist && file && capacity?.machine) {
    const { hostCeiling, observedAt } = decision;
    const next = JSON.stringify({ hostCeiling, observedAt });
    if (next !== prior) atomic(file, prior, next);
  }
  check(decision.allowed, "Wait for " + decision.blocked + " capacity. Count all leads and live claims. " +
    "Refresh pressure and provider readings or release confirmed unused reservations.");
  return decision;
}
