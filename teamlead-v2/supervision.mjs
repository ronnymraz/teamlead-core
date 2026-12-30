import { lstatSync } from "node:fs";
import { budgetFields } from "./budget.mjs";
import { atomic, privateText, safe } from "./files.mjs";
import { hostEpoch } from "./claims.mjs";
import { controlStatus } from "./controls.mjs";
import { incidents } from "./incidents.mjs";
import { bindingId, sessionFile, sessions } from "./sessions.mjs";

export const incidentSession = (state) => bindingId(state) + "/" + state.history[0].at;
// Consult only the existing local connection fence. No peer calls on return.
export function recoveryOptions(p, state) {
  return {
    connected(host) {
      try {
        // Reject special files and oversized registries before hostEpoch
        // checks the checkout authority and the host's connection state.
        const file = safe(p.common, "teamlead-v2-hosts.json");
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return false;
        return hostEpoch(p, state.environment, host) !== null;
      } catch {
        return false;
      }
    },
  };
}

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
        const now = Date.now();
        const capturedAt = new Date(now).toISOString();
        const encode = (at) => JSON.stringify({ ...summary, capturedAt: at }) + "\n";
        // The v1 identity and incident counts take priority over optional fields.
        try {
          const { recovery } = controlStatus(state, { ...recoveryOptions(p, state), now });
          summary.recovery = {
            ...recovery.counts, waitingAttempts: recovery.waitingAttempts.length,
          };
          if (Buffer.byteLength(encode(capturedAt)) > 4096) delete summary.recovery;
        } catch {
          // An incomplete historical attempt must not suppress the base summary.
        }
        Object.assign(summary, budgetFields(state, now));
        if (summary.budget && Buffer.byteLength(encode(capturedAt)) > 4096) {
          delete summary.budget;
          summary.budgetUnavailable = true;
        }
        if (Buffer.byteLength(encode(capturedAt)) > 4096) delete summary.budgetUnavailable;
        if (before && before === encode(JSON.parse(before).capturedAt)) continue;
        const next = encode(capturedAt);
        if (Buffer.byteLength(next) <= 4096) atomic(file, before, next);
      } catch {
        // A damaged dashboard file must not block another lead's controls.
      }
    }
  } catch {
    // Private memory can be unavailable. Never manufacture zero counts.
  }
}
