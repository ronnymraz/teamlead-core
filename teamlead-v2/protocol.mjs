// The activation revision separates immutable legacy reports from new decisions.
// No event option, preference or environment variable can switch gates mid-run.
export const protocol = (s) => !!s?.evaluationPolicy && s.runProtocol === 3;
export const seatsOf = (s) => s.cap === "unlimited" ? Infinity : s.cap;
export const terminalRetry = (t) => ["failed", "cancelled"].includes(t?.attempts?.at(-1)?.state);
