import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import {
  atomic,
  hash,
  prepareCollection,
  privateText,
  privateWrite,
  requireThat as check,
  safe,
} from "./files.mjs";
import { validateWritePaths } from "./proposal.mjs";

const directory = ".teamlead/memory/incidents";
const classes = new Set([
  "defect",
  "avoidable-correction",
  "safety",
  "unknown",
  "infrastructure",
  "flaky-check",
  "approval",
  "preference",
  "new-requirement",
  "missing-credential",
  "false-alarm",
]);
const failure = (kind) => ["defect", "avoidable-correction", "safety"].includes(kind);
const ignored = (kind) =>
  ["approval", "preference", "new-requirement", "missing-credential", "false-alarm"].includes(kind);
const digest = (data) => hash(JSON.stringify(data));
// Bind to this checkout's private Git metadata. A moved repository keeps its
// identity while a new clone or a pasted topic cannot inherit verified status.
export function projectId({ common }, create = false) {
  const file = safe(common, "teamlead-v2-memory-id");
  const id = privateText(file, 64);
  if (id !== null) {
    check(/^[a-f0-9]{64}$/.test(id), "Invalid private memory identity");
    return id;
  }
  if (!create) return null;
  const next = hash(randomUUID());
  atomic(file, null, next);
  return next;
}

export function fields(value, allowed) {
  check(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).every((k) => allowed.includes(k)),
    "Unexpected private record fields",
  );
}

// Reject common accidental pastes. Evidence is a local reference, never its contents.
export function summary(value, limit = 360, path = false) {
  check(
    typeof value === "string" &&
      value.trim() === value &&
      value.length &&
      Buffer.byteLength(value) <= limit &&
      !/[\x00-\x1f\x7f]|<!--|-->|:\/\//.test(value) &&
      (path || !/\b[\w.+-]+@[\w.-]+\.\w+/.test(value)) &&
      !/\b[A-Z][A-Z0-9_]*_(?:KEY|SECRET|TOKEN|PASS|PASSWORD|PWD|CREDENTIALS?)(?:_[A-Z0-9_]+)?["']?\s*[:=]/i.test(
        value,
      ) &&
      !/\b(?:KEY|PASS|SECRET|PASSWORD|TOKEN)["']?\s*[:=]/.test(value) &&
      !/(?:^|[\s("'\x60])(?:\/|~\/|[a-z]:\\)/i.test(
        value.replace(
          /\b(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) \/(?!(?:Users|Volumes|home|root|etc|private|var|tmp)(?:\/))(?=[\w-])/gi,
          "HTTP ",
        ),
      ) &&
      !Array.from(value.matchAll(/\bbasic\s+([a-z0-9+/]{4,}={0,2})/gi)).some(
        ([, encoded]) => Buffer.from(encoded, "base64").includes(58) || /[+/=0-9]/.test(encoded),
      ) &&
      !/\b(?:bearer\s+|ssh-(?:ed25519|rsa)\s+|begin .*private key|(?:user|human|assistant|system):\s)/i.test(
        value,
      ) &&
      !/\b(?:\w*(?:token|password|secret|api[_-]?key)|authorization|cookie)["']?\s*[:=]/i.test(
        value,
      ) &&
      !/\b(?:sk-[\w-]{12,}|[sr]k_live_|gh[pousr]_|github_pat_|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-|AIza[\w-]{12,}|glpat-|npm_[\w-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/.test(
        value,
      ),
    "Use short, sanitized summaries and local references only",
  );
  return value;
}

export function reference(value) {
  summary(value, 200, true);
  check(!/[\\\s?=]|(^|\/)\.\.(\/|$)/.test(value), "Expected a local evidence reference");
}

export function caseList(ids) {
  check(
    Array.isArray(ids) && ids.length <= 64 && new Set(ids).size === ids.length,
    "Supply distinct case IDs",
  );
  for (const id of ids) {
    summary(id, 128);
    check(/^[\w][\w./:-]*$/.test(id) && !id.includes(".."), "Invalid case ID");
  }
}

export function scope(value) {
  summary(value.taskType, 100);
  summary(value.version, 100);
  if (value.provider !== undefined) summary(value.provider, 100);
  validateWritePaths(value.paths);
  check(value.paths.length <= 50, "Too many paths");
  for (const path of value.paths) summary(path, 240, true);
}

function revision(value) {
  check(
    typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value),
    "Supply the full tested revision",
  );
}

const sourceKeys = [
  "session",
  "attempt",
  "sourceEvent",
  "behavior",
  "cause",
  "taskType",
  "component",
  "version",
  "provider",
  "model",
  "paths",
  "expected",
  "observed",
  "intervention",
  "evidence",
  "classification",
  "reproduction",
  "owner",
  "caseIds",
  "lesson",
];
function validateSource(source) {
  fields(source, sourceKeys);
  scope(source);
  for (const key of [
    "session",
    "attempt",
    "sourceEvent",
    "behavior",
    "cause",
    "component",
    "expected",
    "observed",
    "intervention",
  ])
    summary(source[key]);
  for (const key of ["model", "owner", "lesson", "reproduction"]) {
    if (source[key] !== undefined) summary(source[key]);
  }
  check(classes.has(source.classification), "Invalid incident classification");
  reference(source.evidence);
  caseList(source.caseIds);
}

function validateCurrent(row) {
  check(classes.has(row.classification), "Invalid incident classification");
  if (row.classification === "unknown")
    check(
      !row.resolved && !row.verification && !row.fixedRevision,
      "Reproduce and classify before closing an unknown cause",
    );
  if (!ignored(row.classification)) {
    summary(row.reproduction);
    if (failure(row.classification)) {
      summary(row.owner, 100);
      check(
        !/^(unknown|unclear|tbd|pending|unassigned)$/i.test(row.cause) &&
          !/^(unknown|tbd|pending|unassigned)$/i.test(row.owner),
        "Name the cause and case owner",
      );
    }
  }
}

function verify(row, result) {
  fields(result, ["caseIds", "revision", "result", "evidence", "control", "baseline", "kind"]);
  revision(result.revision);
  caseList(result.caseIds);
  check(
    row.caseIds.length &&
      same(result.caseIds, row.caseIds) &&
      ["passed", "failed"].includes(result.result) &&
      ["test", "eval", "both"].includes(result.kind),
    "Verify the linked executable cases",
  );
  for (const k of ["evidence", "control", "baseline"]) reference(result[k]);
  if (row.fixedRevision) check(row.fixedRevision === result.revision, "Different fixed revision");
}

function review(row, change) {
  const mutable = [
    "classification",
    "cause",
    "reproduction",
    "owner",
    "lesson",
    "caseIds",
    "fixedRevision",
    "verification",
    "exception",
    "resolved",
    "diagnosis",
  ];
  fields(change, ["reviewer", "reason", ...mutable]);
  summary(change.reviewer, 100);
  summary(change.reason);
  check(
    mutable.some((key) => Object.hasOwn(change, key)),
    "Missing review decision",
  );
  for (const key of ["cause", "reproduction", "owner", "lesson", "diagnosis"]) {
    if (Object.hasOwn(change, key)) summary(change[key]);
  }
  if (Object.hasOwn(change, "caseIds")) caseList(change.caseIds);
  if (Object.hasOwn(change, "fixedRevision")) revision(change.fixedRevision);
  if (Object.hasOwn(change, "resolved"))
    check(typeof change.resolved === "boolean", "Invalid resolution");
  if (change.exception !== undefined && change.exception !== null) {
    fields(change.exception, ["owner", "reason", "reviewPoint"]);
    for (const key of ["owner", "reason", "reviewPoint"]) summary(change.exception[key]);
  }
  if (
    ["classification", "cause", "caseIds"].some(
      (k) => Object.hasOwn(change, k) && !same(row[k], change[k]),
    ) ||
    (change.fixedRevision &&
      change.fixedRevision !== row.fixedRevision &&
      change.fixedRevision !== row.verification?.revision)
  ) {
    row.verification = null;
    row.resolved = false;
    if (["classification", "cause"].some((k) => Object.hasOwn(change, k) && row[k] !== change[k])) {
      delete row.diagnosis;
      delete row.fixedRevision;
      row.exception = null;
    }
  }
  for (const key of mutable) if (Object.hasOwn(change, key)) row[key] = change[key];
  if (change.exception && change.resolved === undefined) row.resolved = false;
  validateCurrent(row);
  if (ignored(row.classification))
    check(!change.verification, "Excluded event cannot count as coverage");
  if (change.verification !== undefined) {
    verify(row, change.verification);
    if (change.verification.result === "passed") row.exception = null;
    else row.resolved = false;
  }
  check(
    !row.resolved ||
      ((row.fixedRevision || !failure(row.classification)) &&
        row.verification?.result !== "failed"),
    "Resolution requires the fixed revision and no failed check",
  );
}

function projectRecord({ id, source, updates, sequence, prior, protections = [] }) {
  validateSource(source);
  const row = { id, sequence, ...source, verification: null, resolved: false, exception: null };
  validateCurrent(row);
  const known = new Map();
  for (const link of prior ? [prior] : protections) {
    fields(link, ["id", "group", "caseIds"]);
    check(
      /^[a-f0-9]{64}$/.test(link.id) && /^[a-f0-9]{64}$/.test(link.group),
      "Invalid prior occurrence",
    );
    caseList(link.caseIds);
    known.set(link.group, link);
  }
  // A reworded cause must not silently erase an established missed regression.
  const missed = new Map();
  function match() {
    row.group = digest([row.component, row.behavior, row.cause]);
    const link = known.get(row.group);
    if (link && failure(row.classification)) missed.set(link.id, link.caseIds);
  }
  match();
  for (const change of updates) {
    review(row, change);
    match();
  }
  if (missed.size && failure(row.classification)) {
    row.reopened = true;
    row.reopenedFrom = missed.keys().next().value;
    row.missedCaseIds = [...new Set([...missed.values()].flat())];
  }
  return row;
}

function status(row, pending) {
  if (ignored(row.classification)) return "excluded";
  if (row.resolved && !pending) return "resolved";
  if (row.covered) return "covered";
  if (row.fixedRevision) return "fixed";
  if (row.reopened) return "reopened";
  return row.independentOccurrences > 1 ? "recurring" : "new";
}

function classify(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!failure(row.classification)) continue;
    if (!groups.has(row.group)) groups.set(row.group, []);
    groups.get(row.group).push(row);
  }
  for (const group of groups.values()) {
    const independent = new Set(group.map((r) => digest([r.session, r.attempt])));
    for (const row of group) {
      row.independentOccurrences = Math.max(independent.size, row.reopened ? 2 : 1);
      row.coverageReasons = [
        ...(row.classification === "avoidable-correction" ? ["avoidable-correction"] : []),
        ...(row.classification === "safety" ? ["safety"] : []),
        ...(row.independentOccurrences > 1 ? ["repeat"] : []),
      ];
    }
  }
  for (const row of rows) {
    row.coverageRequired = !!row.coverageReasons?.length;
    row.covered =
      row.verification?.result === "passed" &&
      (!row.missedCaseIds?.length ||
        (!!row.diagnosis && row.missedCaseIds.every((id) => row.caseIds.includes(id))));
    const pending = row.coverageRequired && !row.covered;
    row.unresolvedException = pending ? row.exception : null;
    row.coverageStatus = row.covered ? "covered" : "optional";
    if (pending) row.coverageStatus = row.exception ? "unresolved-exception" : "required";
    row.status = status(row, pending);
  }
  return rows;
}

const identity = (project, source) =>
  digest([project, source.session, source.attempt, source.sourceEvent]);
const fileFor = ({ root }, id) => safe(root, directory + "/" + id + ".json");
const encode = (record) => JSON.stringify(record, null, 2) + "\n";

function records(p) {
  const path = safe(p.root, directory);
  if (!fs.existsSync(path)) return [];
  const project = projectId(p);
  const all = [];
  for (const entry of fs.readdirSync(path)) {
    if (!entry.endsWith(".json")) continue;
    check(/^[a-f0-9]{64}\.json$/.test(entry), "Invalid incident filename");
    const file = safe(path, entry);
    try {
      const text = privateText(file);
      const record = JSON.parse(text);
      fields(record, [
        "format",
        "project",
        "id",
        "sequence",
        "source",
        "updates",
        "prior",
        "protections",
      ]);
      check(
        record.format === 1 &&
          project !== null &&
          record.project === project &&
          record.id + ".json" === entry &&
          record.id === identity(project, record.source) &&
          Number.isSafeInteger(record.sequence) &&
          record.sequence > 0 &&
          Array.isArray(record.updates),
        "Invalid incident",
      );
      all.push({ text, record, row: { ...projectRecord(record), revision: hash(text) } });
    } catch {
      throw Error("Cannot verify private incident " + entry);
    }
  }
  return all.sort((a, b) => a.record.sequence - b.record.sequence);
}

// The caller holds the project lock across discovery, recurrence calculation and publication.
export function incidents(p, action, input = {}) {
  const all = records(p);
  const rows = classify(all.map(({ row }) => row));
  if (action === "list") return rows;
  if (action === "record") {
    const source = { caseIds: [], ...input };
    validateSource(source);
    const project = projectId(p, true);
    const id = identity(project, source);
    const prior = all.find((a) => a.record.id === id);
    if (prior) {
      check(
        same(prior.record.source, source),
        "Conflicting source event. Review the existing incident.",
      );
      return { ...prior.row, duplicate: true };
    }
    const sequence = (all.at(-1)?.record.sequence ?? 0) + 1;
    const record = { format: 1, project, id, sequence, source, updates: [] };
    // Freeze one protection per possible cause, even before triage. A check
    // added tomorrow cannot have missed an incident recorded today.
    const protections = new Map();
    for (const row of rows) {
      if (
        row.component === source.component &&
        row.behavior === source.behavior &&
        failure(row.classification) &&
        (row.covered || row.status === "resolved") &&
        (row.session !== source.session || row.attempt !== source.attempt)
      ) {
        const { id, group, caseIds } = row;
        protections.set(group, { id, group, caseIds });
      }
    }
    if (protections.size) record.protections = [...protections.values()];
    const row = classify([...rows, projectRecord(record)]).at(-1);
    const text = encode(record);
    check(Buffer.byteLength(text) <= 1024 * 1024, "Incident exceeds 1 MiB");
    prepareCollection(p, "incidents");
    atomic(fileFor(p, id), null, text);
    return { ...row, revision: hash(text), duplicate: false };
  }
  const item = all.find((a) => a.record.id === input.id);
  check(item, "Unknown incident");
  if (action === "read")
    return { ...item.row, source: item.record.source, updates: item.record.updates };
  check(action === "update", "Unknown incident operation");
  const { id, revision, ...change } = input;
  check(revision === item.row.revision, "Conflict: re-read the incident");
  item.record.updates.push(change);
  const updated = projectRecord(item.record);
  classify(rows.map((row) => (row.id === id ? updated : row)));
  check(!updated.resolved || updated.status === "resolved", "Coverage required before resolution");
  check(!change.exception || updated.unresolvedException, "No unresolved coverage requirement");
  check(
    change.verification?.result !== "passed" || updated.covered,
    "Diagnose and repair missed cases before claiming coverage",
  );
  const text = encode(item.record);
  check(Buffer.byteLength(text) <= 1024 * 1024, "Incident exceeds 1 MiB");
  privateWrite(p, fileFor(p, id), item.text, text);
  return { ...updated, revision: hash(text) };
}
