import {
  atomic,
  hash,
  locked,
  memory,
  prepareCollection,
  privateText,
  requireThat as check,
  safe,
} from "./files.mjs";
import { selectCases } from "./cases.mjs";
import { memoryHealth, overlap } from "./health.mjs";
import { caseList, fields, incidents, projectId, reference, scope, summary } from "./incidents.mjs";

function validateScope(input) {
  fields(input, ["taskType", "version", "paths", "provider"]);
  scope(input);
}

function validateLesson(p, rule) {
  fields(rule, [
    "key",
    "value",
    "scope",
    "evidence",
    "verifiedBy",
    "caseIds",
    "project",
    "status",
    "verifiedAt",
  ]);
  check(
    rule.project && rule.project === projectId(p) && rule.status === "active",
    "Unverified lesson",
  );
  summary(rule.key, 100);
  summary(rule.value);
  summary(rule.verifiedBy, 100);
  reference(rule.evidence);
  validateScope(rule.scope);
  caseList(rule.caseIds);
  check(Number.isFinite(Date.parse(rule.verifiedAt)), "Missing verification date");
}

function activeLessons(p) {
  const notes = memory(p, "list")
    .filter((path) => path === "MEMORY.md" || path.startsWith("topics/"))
    .map((path) => memory(p, "read", path));
  const active = [];
  memoryHealth(notes, (rule, location) => active.push({ rule, ...location }));
  return active;
}

const marker = (rule) => "<!-- tl:lesson " + JSON.stringify(rule) + " -->";
function publish(p, action, { path, revision, ...data }) {
  check(
    (action === "retire" && path === "MEMORY.md") ||
      (typeof path === "string" && /^topics\/[\w. -]+\.md$/.test(path)),
    "Use a topic path",
  );
  const note = memory(p, "read", path);
  check(note.revision === revision, "Conflict: re-read the topic");
  const current = note.content ?? "";
  const active = activeLessons(p);
  if (action === "retire") {
    fields(data, ["line", "reviewer", "reason"]);
    summary(data.reason);
    summary(data.reviewer, 100);
    const found = active.find((a) => a.path === path && a.line === data.line);
    check(found, "No active lesson at this line");
    const lines = current.split("\n");
    lines[data.line - 1] = marker({
      ...found.rule,
      status: "superseded",
      retirement: {
        ...data,
        at: new Date().toISOString(),
      },
    });
    return memory(p, "write", path, revision, lines.join("\n"));
  }

  fields(data, ["key", "value", "scope", "evidence", "verifiedBy", "caseIds"]);
  if (!projectId(p)) {
    incidents(p, "list");
    check(
      !active.some(({ rule }) => rule.project),
      "Check missing project identity before publishing",
    );
  }
  const rule = {
    caseIds: [],
    ...data,
    project: projectId(p, true),
    status: "active",
    verifiedAt: new Date().toISOString(),
  };
  validateLesson(p, rule);
  check(
    !active.some(
      ({ rule: other }) =>
        other.key === rule.key && other.value !== rule.value && overlap(other.scope, rule.scope),
    ),
    "Conflicting lesson. Review the prior rule or narrow the scope.",
  );
  const next = current + (current && !current.endsWith("\n") ? "\n" : "") + marker(rule) + "\n";
  let visible = false;
  memoryHealth([{ path, content: next }], (item) => {
    if (marker(item) === marker(rule)) visible = true;
  });
  check(visible, "Check unclosed Markdown fences or comments");

  const index = memory(p, "read", "MEMORY.md");
  const pointer = "- See `" + path + "`";
  const body = index.content ?? "";
  const indexed = (content) =>
    !memoryHealth([
      { ...index, content },
      { path, content: next },
    ]).findings.some((finding) => finding.code === "unindexed-topic");
  if (!indexed(body || "#")) {
    const updated = body + (body && !body.endsWith("\n") ? "\n" : "") + pointer + "\n";
    check(
      Buffer.byteLength(updated) <= 6144 && Buffer.byteLength(pointer) <= 200,
      "Shorten the index",
    );
    check(indexed(updated), "Check Markdown in the index");
    // Publish the pointer first. Retrying after interruption cannot duplicate the rule.
    memory(p, "write", index.path, index.revision, updated);
  }
  return memory(p, "write", path, revision, next);
}

export function incidentStatus(rows) {
  const counts = {};
  const unresolved = [];
  for (const row of rows) {
    counts[row.status] = (counts[row.status] ?? 0) + 1;
    if (row.coverageRequired && !row.covered)
      unresolved.push({
        id: row.id,
        caseIds: row.caseIds,
        owner: row.owner,
        coverageStatus: row.coverageStatus,
        unresolvedException: row.unresolvedException,
      });
  }
  return { counts, unresolved };
}

function brief(p, { projectCaseIds, ...query }, rows) {
  validateScope(query);
  const match = (s) => overlap(s, query) && (!s.provider || s.provider === query.provider);
  const lessons = [];
  const conflicts = new Set();
  const withheld = [];
  const active = activeLessons(p);
  for (const { rule, path, line } of active) {
    try {
      validateLesson(p, rule);
    } catch {
      // Legacy declarations remain readable but never become verified by being indexed.
      continue;
    }
    if (!match(rule.scope)) continue;
    if (
      active.some(
        ({ rule: other }) =>
          other.key === rule.key && other.value !== rule.value && overlap(other.scope, rule.scope),
      )
    ) {
      conflicts.add(rule.key);
      if (rule.caseIds.length)
        withheld.push({
          id: path + "#" + line,
          reason: "conflicting lesson",
          caseIds: rule.caseIds,
        });
      continue;
    }
    const { key, value, evidence, caseIds, scope } = rule;
    lessons.push({ key, value, evidence, caseIds, scope, path, line });
  }
  const specificity = ({ scope }) =>
    Math.max(
      ...scope.paths
        .filter((path) => overlap({ ...scope, paths: [path] }, query))
        .map((path) => (path === "." ? 0 : path.length)),
    );
  lessons.sort(
    (a, b) =>
      specificity(b) - specificity(a) || Number(!!b.scope.provider) - Number(!!a.scope.provider),
  );
  const relevant = rows.filter((r) => r.status !== "excluded" && match(r));
  const open = relevant.filter((r) => !r.resolved || (r.coverageRequired && !r.covered)).reverse();
  const priority = (row) =>
    row.coverageRequired && !row.covered ? (row.classification === "safety" ? 2 : 1) : 0;
  open.sort((a, b) => priority(b) - priority(a));
  const summaries = open
    .slice(0, 5)
    .map(
      ({
        id,
        classification,
        expected,
        observed,
        evidence,
        status,
        caseIds,
        coverageStatus,
        missedCaseIds,
      }) => ({
        id,
        classification,
        expected,
        observed,
        evidence,
        status,
        caseIds,
        coverageStatus,
        missedCaseIds,
      }),
    );
  const obligations = [
    ...lessons
      .filter((lesson) => lesson.caseIds.length)
      .map(({ path, line, caseIds }) => ({
        id: path + "#" + line,
        lesson: { path, line },
        caseIds,
      })),
    ...relevant
      .filter((r) => r.coverageRequired || r.caseIds.length || r.missedCaseIds?.length)
      .map(({ id, caseIds, missedCaseIds = [], unresolvedException }) => ({
        id,
        caseIds: [...new Set([...caseIds, ...missedCaseIds])],
        exception: unresolvedException,
      })),
  ];
  const checks = selectCases(obligations, projectCaseIds);
  checks.unresolved.push(...withheld);
  const selected = obligations
    .filter((entry) => entry.caseIds.length)
    .map(({ id, lesson, caseIds }) => (lesson ? { lesson, caseIds } : { incident: id, caseIds }));
  const caseIds = [...new Set(selected.flatMap((s) => s.caseIds))];
  const selection = {
    format: 1,
    project: projectId(p),
    query,
    selected,
    reason: "Matching project, task type, version, affected paths and applicable provider",
  };
  const text = JSON.stringify(selection) + "\n";
  const selectionId = hash(text);
  if (selected.length) {
    const file = safe(p.root, ".teamlead/memory/selections/" + selectionId + ".json");
    const before = privateText(file);
    check(Buffer.byteLength(text) <= 1024 * 1024, "Narrow the case selection");
    if (before === null) {
      prepareCollection(p, "selections");
      atomic(file, null, text);
    } else check(before === text, "Damaged case selection");
  }
  return {
    advisoryOnly: true,
    checks,
    lessons: lessons.slice(0, 5),
    incidents: summaries,
    omitted: { lessons: Math.max(0, lessons.length - 5), incidents: Math.max(0, open.length - 5) },
    conflicts: [...conflicts],
    caseIds,
    selected,
    selectionId: selected.length ? selectionId : null,
  };
}

// CLI boundary. The markdown commands retain their original caller-owned lock.
export function memoryCommand(p, action, input = {}, afterWrite) {
  return locked(p, () => {
    if (action === "lesson" || action === "retire") return publish(p, action, input);
    if (action === "brief") return brief(p, input, incidents(p, "list"));
    if (action === "status") return incidentStatus(incidents(p, "list"));
    const result = incidents(p, action, input);
    if (action === "record" || action === "update") afterWrite?.(p);
    return result;
  });
}
