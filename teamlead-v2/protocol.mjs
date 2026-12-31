// The activation revision separates immutable legacy reports from new decisions.
// No event option, preference or environment variable can switch gates mid-run.
export const protocol = (s) => !!s?.evaluationPolicy && s.runProtocol === 3;
export const seatsOf = (s) => s.cap === "unlimited" ? Infinity : s.cap;
export const terminalRetry = (t) => ["failed", "cancelled"].includes(t?.attempts?.at(-1)?.state);

export const unusedReservation = (a) => a?.state === "cancelled" && a.clientRequestId && !a.launch;

// Keep cancelled reservations in chronological order for claim replay. Progress
// and correction evidence belongs to the last real attempt before those holds.
export function retrySubject(t) {
  const a = t?.attempts?.at(-1);
  if (!unusedReservation(a) || !a.retry) return t;
  const index = t.attempts.findLastIndex((v) => !unusedReservation(v));
  const attempts = t.attempts.slice(0, index + 1);
  return { ...t, state: a.retry.state, commit: attempts.at(-1)?.commit, attempts };
}
