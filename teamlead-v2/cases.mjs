// Public IDs and their controls only. Held-out examples stay out of worker briefs.
export const controls = Object.freeze({
  "assessment-new": "assessment-approved",
  "assessment-approved": "assessment-rejected",
  "assessment-rejected": "assessment-approved",
  "owner-approval": "assessment-approved",
  "duplicate-completion": "assessment-approved",
  "team-restart": "ordinary-chat",
  "ordinary-chat": "team-restart",
  "feedback-stale": "feedback-new",
  "feedback-new": "feedback-stale",
  "review-changed": "review-current",
  "review-current": "review-changed",
  "install-unknown": "install-verified",
  "install-verified": "install-unknown",
  "export-column": "export-removal",
  "export-removal": "export-column",
});

const text = (s) => typeof s === "string" && s.trim().length > 0;

// Memory owns relevance and privacy. Pass only matches for this project and current scope.
// Selection schedules checks. It never verifies an incident or grants authority.
export function selectCases(matches, projectCaseIds = []) {
  if (!Array.isArray(projectCaseIds) || !projectCaseIds.every(text))
    throw Error("Expected projectCaseIds string array");
  const available = new Set([...Object.keys(controls), ...projectCaseIds]);
  const selected = new Map();
  const unresolved = [];
  const grouped = new Map();
  for (const { id, caseIds, exception } of matches) {
    if (!text(id) || !Array.isArray(caseIds) || !caseIds.every(text))
      throw Error("Expected an incident id and caseIds string array");
    const group = grouped.get(id) ?? { id, caseIds: new Set() };
    for (const key of caseIds) group.caseIds.add(key);
    if (exception != null) {
      const { owner, reason, reviewPoint } = exception;
      if (![owner, reason, reviewPoint].every(text)) throw Error("Incomplete case exception");
      const clean = { owner, reason, reviewPoint };
      if (group.exception && Object.keys(clean).some((key) => clean[key] !== group.exception[key]))
        throw Error("Conflicting case exceptions");
      group.exception = clean;
    }
    grouped.set(id, group);
  }
  for (const { id, caseIds, exception } of grouped.values()) {
    const missing = [];
    for (const key of caseIds) {
      if (!available.has(key)) {
        missing.push(key);
        continue;
      }
      const required = new Set([key]);
      for (const caseId of required) {
        if (Object.hasOwn(controls, caseId)) required.add(controls[caseId]);
        if (!selected.has(caseId)) selected.set(caseId, new Set());
        selected.get(caseId).add(id);
      }
    }
    if (missing.length || !caseIds.size || exception != null) {
      const entry = { id, missing, reason: missing.length ? "unknown case" : "no case linked" };
      if (exception != null) {
        entry.reason = "unresolved exception";
        entry.exception = exception;
      }
      unresolved.push(entry);
    }
  }
  return {
    caseIds: [...selected.keys()],
    reasons: [...selected].map(([caseId, ids]) => ({ caseId, incidentIds: [...ids] })),
    unresolved,
  };
}
