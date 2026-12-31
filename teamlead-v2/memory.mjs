import fs from "node:fs";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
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
import { checkStatus } from "./integration.mjs";
import {
  attemptIndex,
  attemptResolver,
  caseList,
  eventOrder,
  fields,
  evidenceFor,
  incidents,
  lessonCandidates,
  pathLike,
  projectId,
  reference,
  scope,
  summary,
  within,
} from "./incidents.mjs";
import { deriveOutcomes } from "./outcomes.mjs";
import { bindingId, sessionFile, sessions } from "./sessions.mjs";

function validateScope(input) {
  fields(input, ["taskType", "version", "paths", "provider"]);
  scope(input);
  check(input.provider === undefined || !pathLike(input.provider), "Use a provider ID, not a path");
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
    "candidateId",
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
  if (rule.candidateId !== undefined)
    check(/^[a-f0-9]{64}$/.test(rule.candidateId), "Invalid lesson proof");
  check(Number.isFinite(Date.parse(rule.verifiedAt)), "Missing verification date");
}

function lessonNotes(p) {
  return memory(p, "list")
    .filter((path) => path === "MEMORY.md" || path.startsWith("topics/"))
    .map((path) => memory(p, "read", path));
}

function activeLessons(p, notes = lessonNotes(p)) {
  const active = [];
  memoryHealth(notes, (rule, location) => active.push({ rule, ...location }));
  return active;
}

// Memory health skips retired rules. Show it each declaration as active, one note at a
// time, so the same Markdown rules decide which are real. An indented line is an example,
// and so is a fence that opens inside a list item.
function retiredLessons(p, notes) {
  const retired = [];
  for (const { path, content } of notes) {
    if (!content) continue;
    const found = new Map();
    const lines = content.split("\n").map((raw, index) => {
      const text = raw.replace(/^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)+(?=`{3}|~{3})/, "");
      const json = text.match(/^ {0,3}<!--\s*tl:lesson\b(.*)-->\s*$/)?.[1];
      if (!json) return text;
      try {
        const rule = JSON.parse(json);
        if (rule?.status !== "superseded") return text;
        found.set(index + 1, rule);
        return marker({ ...rule, status: "active" });
      } catch {
        // Memory health reports malformed declarations with their location.
        return text;
      }
    });
    memoryHealth([{ path, content: lines.join("\n") }], (_, { line }) => {
      const rule = found.get(line);
      if (rule && validRetirement(p, rule)) retired.push(rule);
    });
  }
  return retired;
}

// A copied, edited or foreign declaration is not a decision about this project's lesson.
function validRetirement(p, { retirement, ...rule }) {
  try {
    validateLesson(p, { ...rule, status: "active" });
    fields(retirement, ["line", "reviewer", "reason", "at"]);
    summary(retirement.reviewer, 100);
    summary(retirement.reason);
    return (
      Number.isSafeInteger(retirement.line) &&
      retirement.line > 0 &&
      new Date(retirement.at).toISOString() === retirement.at
    );
  } catch {
    return false;
  }
}

// A lesson published by hand can cite any local check. A citation shaped like an incident
// record must still find the incident that produced the lesson.
const citesIncident = (evidence) =>
  /memory\/incidents(?:\/|$)|(?:^|\/)[a-f0-9]{64}(?:\.json)?(?:#.*)?$/i.test(evidence);
const covers = (rule, item) =>
  rule.scope.taskType === item.scope.taskType &&
  rule.scope.version === item.scope.version &&
  (!rule.scope.provider || rule.scope.provider === item.scope.provider) &&
  item.scope.paths.every((path) => rule.scope.paths.some((parent) => within(path, parent)));

// Read-only review queue. A candidate is not a lesson: briefs never include it.
const automaticTopic = "topics/verified.md";

function sameAutomaticLesson(entry, item) {
  const { path, rule } = entry;
  return path === automaticTopic && rule.candidateId && rule.key === item.key &&
    rule.value === item.value && same(rule.scope, item.scope) && same(rule.caseIds, item.caseIds);
}

// A proof withheld by the brief cannot suppress its replacement in the review queue.
function currentProof(rule, proofs) {
  return proofs.some((item) =>
    item.id === rule.candidateId && !item.disputedBy.length &&
    item.key === rule.key && item.value === rule.value && item.evidence === rule.evidence &&
    same(item.scope, rule.scope) && same(item.caseIds, rule.caseIds),
  );
}

function candidates(p, input, rows, refresh = false) {
  fields(input, ["projectCaseIds"]);
  const notes = lessonNotes(p);
  const active = activeLessons(p, notes);
  const retired = retiredLessons(p, notes);
  const attemptOf = attemptResolver(p);
  const { candidates: derived, excluded } = lessonCandidates(rows, attemptOf);
  const order = eventOrder(rows, attemptOf);
  const verified = active.filter(({ rule }) => {
    try {
      validateLesson(p, rule);
      return true;
    } catch {
      return false;
    }
  });
  const replacements = new Map();
  const open = derived.filter((item) => {
    // The same words under another key are a different rule. They answer neither this
    // candidate nor one that contradicts it.
    const states = (rule) =>
      rule.key === item.key && rule.value === item.value && covers(rule, item);
    const published = verified.some((entry) => {
      const { rule, path, line } = entry;
      if (!states(rule)) return false;
      if (!rule.candidateId || currentProof(rule, derived)) return true;
      // A new case or a narrower path needs human confirmation. Keep automatic
      // refresh limited to the original scope and checks, never a related rule.
      const related = item.incidents.some((id) => evidenceFor(id) === rule.evidence);
      if (related && path === automaticTopic) replacements.set(item.id, { path, line });
      return refresh && (!related || !sameAutomaticLesson(entry, item));
    });
    // Only an occurrence recorded after the retired evidence can reopen a rule. One
    // published from another source has no recorded order, so it stays retired. A missing
    // or unrelated incident leaves the order unknown, so the candidate returns for review.
    const cited = (evidence) => rows.find(({ id }) => evidence === evidenceFor(id));
    const latest = cited(item.evidence);
    const seen = (rule) => {
      const row = cited(rule.evidence);
      if (!row) return !citesIncident(rule.evidence);
      const related = ["component", "behavior", "taskType", "version"].every(
        (k) => row[k] === latest[k],
      );
      return related && overlap(rule.scope, row) && order.get(row.id) >= order.get(latest.id);
    };
    const withdrawn = retired.some((rule) => states(rule) && seen(rule));
    if (published || withdrawn)
      excluded.push({
        ids: item.incidents,
        reason: published ? "already published" : "retired by review",
      });
    return !published && !withdrawn;
  });
  const contradicts = (item, other) =>
    other.key === item.key && other.value !== item.value && overlap(other.scope, item.scope);
  const listed = open.map(({ disputedBy, ...item }) => {
    const conflicts = [
      ...open.filter((other) => contradicts(item, other)).map(({ id }) => ({ candidate: id })),
      ...active
        .filter(({ rule }) => contradicts(item, rule))
        .map(({ path, line }) => ({ path, line })),
      ...disputedBy.map((incident) => ({ incident })),
    ];
    const replaces = replacements.get(item.id);
    return {
      ...item, status: conflicts.length ? "conflicting" : "needs-review", conflicts,
      ...(replaces && { replaces }),
    };
  });
  return {
    advisoryOnly: true,
    candidates: listed,
    checks: selectCases(listed, input.projectCaseIds),
    excluded,
  };
}

// The reviewer approves one exact candidate. New evidence or a later review of any
// contributing incident changes its id, so an old approval cannot publish it.
function promote(p, input) {
  fields(input, ["id", "path", "revision", "reviewer"]);
  summary(input.reviewer, 100);
  const item = candidates(p, {}, incidents(p, "list")).candidates.find(({ id }) => id === input.id);
  check(item, "Unknown or changed candidate. List candidates and review again.");
  check(!item.conflicts.length, "Conflicting candidate. Review the incidents or the prior lesson.");
  const { key, value, scope, evidence, caseIds } = item;
  if (item.replaces)
    check(input.path === item.replaces.path, "Review and refresh the original automatic topic");
  return publish(p, "lesson", {
    path: input.path,
    revision: input.revision,
    key,
    value,
    scope,
    evidence,
    caseIds,
    verifiedBy: input.reviewer,
  }, item.replaces ? item.id : undefined, item.replaces);
}

// Caller holds the project lock. Only a reviewed, resolved incident with an explicit
// lesson and an exact passing control can supply automatic guidance. Leave draft
// wording, broader inferred scopes, conflicts and retired rules for human review.
export function promoteReviewed(p, board, rows) {
  const session = bindingId(board) + "/" + board.history[0].at;
  const index = attemptIndex(board.tasks);
  const local = rows.filter((row) => {
    if (row.session !== session || !row.lesson || !row.covered) return false;
    const task = index.get(row.attempt)?.task;
    const paths = task?.assignment?.writePaths;
    const result = task?.attempts.at(-1);
    return (
      task &&
      !task.stale &&
      !task.hold &&
      ["completed", "accepted"].includes(task.state) &&
      task.commit === row.fixedRevision &&
      result.state === "completed" &&
      result.commit === task.commit &&
      !["failed", "unavailable"].includes(checkStatus(task)) &&
      paths &&
      !row.paths.includes(".") &&
      row.paths.every((path) => paths.some((parent) => within(path, parent)))
    );
  });
  if (!local.length) return;
  const retired = retiredLessons(p, lessonNotes(p));
  const path = automaticTopic;
  const published = [];
  for (const item of candidates(p, {}, rows, true).candidates) {
    const row = local.find((r) => evidenceFor(r.id) === item.evidence);
    if (
      !row ||
      item.conflicts.length ||
      row.status !== "resolved" ||
      row.fixedRevision !== row.verification.revision ||
      row.lesson !== item.value ||
      row.provider !== item.scope.provider ||
      !same([...row.paths].sort(), item.scope.paths) ||
      !same([...row.caseIds].sort(), item.caseIds) ||
      published.some(
        (rule) => rule.key === item.key && rule.value === item.value && covers(rule, item),
      ) ||
      retired.some((rule) => rule.key === item.key && overlap(rule.scope, item.scope))
    )
      continue;
    const { updates } = incidents(p, "read", { id: row.id });
    const review = updates.at(-1);
    if (review?.lesson !== row.lesson) continue;
    if (!review.resolved || !review.verification) {
      // A reviewer may reaffirm an already verified lesson without reattaching
      // its unchanged passing control. Do not promote drafts this way.
      const reaffirmed = activeLessons(p).some((entry) =>
        sameAutomaticLesson(entry, item) && entry.rule.evidence === item.evidence);
      if (!reaffirmed || !updates.some((prior) => prior.resolved &&
        prior.lesson === row.lesson && same(prior.verification, row.verification))) continue;
    }
    const { key, value, scope, evidence, caseIds } = item;
    const saved = publish(
      p,
      "lesson",
      {
        path,
        revision: memory(p, "read", path).revision,
        key,
        value,
        scope,
        evidence,
        caseIds,
        verifiedBy: review.reviewer,
      },
      item.id,
    );
    const topic = memory(p, "read", path);
    const indexNote = memory(p, "read");
    const { findings } = memoryHealth([indexNote, topic]);
    check(
      topic.revision === saved.revision &&
        !findings.some((f) => ["missing-index", "unindexed-topic"].includes(f.code)),
      "Verify published lesson",
    );
    published.push(item);
  }
}

// Recompute selection rows from the original evidence, including closed boards
// after their binding starts a new session. Never infer missing complexity labels.
function outcomes(p, input, rows) {
  fields(input, ["labels"]);
  const boards = [];
  const unavailable = [];
  // Other known sessions. An incident that names one of these is not about a current board.
  const others = [];
  const skip = (id) => {
    unavailable.push(id);
    others.push(id);
  };
  for (const { id, state } of sessions(p.root, undefined, skip)) {
    const session = bindingId(state) + "/" + state.history[0].at;
    for (const at of archivedStarts(p, id)) {
      const prior = bindingId(state) + "/" + at;
      if (prior === session) continue; // Explicit archive before a new init.
      try {
        const file = sessionFile(p.root, id, "history/" + at.replaceAll(":", "-") + ".json");
        const { pageHash, ...board } = JSON.parse(privateText(file, 8 * 1024 * 1024));
        check(
          board.version === 2 &&
            board.phase === "closed" &&
            bindingId(board) === bindingId(state) &&
            (pageHash === undefined || pageHash === hash(JSON.stringify(board, null, 2) + "\n")) &&
            Array.isArray(board.history) &&
            board.history[0]?.at === at &&
            board.history.length === board.revision &&
            Array.isArray(board.tasks) &&
            (!isAbsolute(board.project) || sameDirectory(board.project, p.root)),
          "Unverified history",
        );
        boards.push({ session: prior, state: board });
      } catch {
        unavailable.push(prior);
        others.push(prior);
      }
    }
    if (isAbsolute(state.project) && !sameDirectory(state.project, p.root)) {
      unavailable.push(id);
      others.push(session);
    } else boards.push({ session, state });
  }
  return { advisoryOnly: true, ...deriveOutcomes(boards, rows, input.labels, others), unavailable };
}

// A new session of one lead archives the previous board under its start time.
function archivedStarts(p, id) {
  try {
    return fs.readdirSync(sessionFile(p.root, id, "history")).flatMap((name) => {
      const found = name.match(/^([\d-]{10}T\d\d)-(\d\d)-(\d\d\.\d{3}Z)\.json$/);
      return found ? [found.slice(1).join(":")] : [];
    });
  } catch {
    return [];
  }
}

function sameDirectory(path, root) {
  try {
    return fs.realpathSync(path) === fs.realpathSync(root);
  } catch {
    return false;
  }
}

const marker = (rule) => "<!-- tl:lesson " + JSON.stringify(rule) + " -->";
function publish(p, action, { path, revision, ...data }, candidateId, replaces) {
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
    ...(candidateId && { candidateId }),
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
  const previous = candidateId && active.find((entry) => replaces
    ? entry.path === path && entry.line === replaces.line && entry.rule.candidateId
    : sameAutomaticLesson(entry, rule));
  if (replaces) check(previous, "Re-read the current automatic lesson");
  let next;
  if (previous) {
    const lines = current.split("\n");
    check(lines[previous.line - 1] === marker(previous.rule), "Review the edited lesson before refresh");
    lines[previous.line - 1] = marker(rule);
    next = lines.join("\n");
  } else {
    next = current + (current && !current.endsWith("\n") ? "\n" : "") + marker(rule) + "\n";
  }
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
  let proofs;
  for (const { rule, path, line } of active) {
    try {
      validateLesson(p, rule);
    } catch {
      // Legacy declarations remain readable but never become verified by being indexed.
      continue;
    }
    if (!match(rule.scope)) continue;
    if (rule.candidateId) {
      // Never silently continue advising an automatic rule after contradictory
      // evidence, a reopened case, or a change to the reviewed record.
      proofs ??= lessonCandidates(rows, attemptResolver(p)).candidates;
      if (!currentProof(rule, proofs)) {
        withheld.push({ id: path + "#" + line, reason: "changed evidence", caseIds: rule.caseIds });
        continue;
      }
    }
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
    if (action === "candidates") return candidates(p, input, incidents(p, "list"));
    if (action === "promote") return promote(p, input);
    if (action === "outcomes") return outcomes(p, input, incidents(p, "list"));
    if (action === "status") return incidentStatus(incidents(p, "list"));
    const result = incidents(p, action, input);
    if (action === "record" || action === "update") afterWrite?.(p);
    return result;
  });
}
