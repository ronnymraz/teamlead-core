import { atomic, privateText } from "./files.mjs";
import { incidents } from "./incidents.mjs";
import { bindingId, sessionFile, sessions } from "./sessions.mjs";

export const incidentSession = (state) => bindingId(state) + "/" + state.history[0].at;
const counts = () => ({
  incidents: { total: 0, unresolved: 0, missed: 0 },
  tests: { passed: 0, failed: 0 },
});

// A recurrence can change coverage in a different session. Refresh all summaries
// on incident writes and just the changed board on progress, under the writer lock.
export function refreshSupervision(p, boards = sessions(p.root, undefined, () => {})) {
  try {
    const totals = new Map();
    for (const row of incidents(p, "list")) {
      if (row.status === "excluded") continue;
      if (!totals.has(row.session)) totals.set(row.session, counts());
      const entry = totals.get(row.session);
      entry.incidents.total++;
      if (row.status !== "resolved") entry.incidents.unresolved++;
      if (row.reopened) entry.incidents.missed++;
      if (row.verification) entry.tests[row.verification.result]++;
    }
    for (const { id, state } of boards) {
      try {
        const { environment, project, lead, revision } = state;
        const summary = {
          version: 1,
          environment,
          project,
          lead,
          session: state.history[0].at,
          revision,
          ...(totals.get(incidentSession(state)) ?? counts()),
        };
        const file = sessionFile(p.root, id, "supervision.json");
        const before = privateText(file, 4096);
        const encode = (capturedAt) => JSON.stringify({ ...summary, capturedAt }) + "\n";
        if (before && before === encode(JSON.parse(before).capturedAt)) continue;
        const next = encode(new Date().toISOString());
        if (Buffer.byteLength(next) <= 4096) atomic(file, before, next);
      } catch {
        // A damaged dashboard file must not block another lead's controls.
      }
    }
  } catch {
    // Private memory can be unavailable. Never manufacture zero counts.
  }
}
