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
import { overlap } from "./health.mjs";
import { validateWritePaths } from "./proposal.mjs";
import { bindingId, sessionFile } from "./sessions.mjs";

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
export const evidenceFor = (id) => directory + "/" + id + ".json";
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

const roots =
  /^(?:users|home|volumes|root|etc|private|var|tmp|mnt|opt|usr|library|documents|desktop|downloads)$/i;
const extension =
  /\.(?:md|txt|json|jsonl|csv|pdf|docx?|ya?ml|toml|env|pem|key|log|html?|[cm]?[jt]sx?|py|sh)$/i;
// Providers and models can be namespaced, as in openrouter/org/model:free. A drive, an
// empty or hidden segment, a system folder or a file name marks a local path instead.
export function pathLike(value) {
  const parts = value.split("/");
  return (
    parts.length > 4 ||
    /[\\~]|\.\.|[:@]\.|(?:^|[/:@])[a-z]:/i.test(value) ||
    parts.some((part) => !part.trim() || /^\.|:$/.test(part)) ||
    parts.slice(0, -1).some((part) => roots.test(part)) ||
    extension.test(parts.at(-1))
  );
}

export function reference(value) {
  summary(value, 200, true);
  check(!/[\\\s?=]|(^|\/)\.\.(\/|$)/.test(value), "Expected a local evidence reference");
}

// Core names a session by its binding and start time. A copied name can write that instant
// with another offset. Only a complete binding, date, time and offset proves the same
// session. Every other name keeps its exact text and means only itself.
export function canonicalSession(session) {
  const [, binding, date, time, fraction = "", sign, hours, minutes = "00"] =
    session.match(
      /^([a-f0-9]{64})\/(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:[.,](\d{1,3})0*)?(?:Z|([+-])([01]\d|2[0-3])(?::?([0-5]\d))?)$/i,
    ) ?? [];
  if (!binding) return session;
  const local = `${date}T${time}.${fraction.padEnd(3, "0")}Z`;
  const start = new Date(local);
  // Date.parse moves an impossible date such as 30 February to another day.
  if (Number.isNaN(start.getTime()) || start.toISOString() !== local) return session;
  const offset = sign ? Number(sign + 1) * (Number(hours) * 60 + Number(minutes)) : 0;
  start.setTime(start.getTime() - offset * 60000);
  return binding.toLowerCase() + "/" + start.toISOString();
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
  "baseline",
  "control",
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
  // A link to the probe that informed a correction is not a passing verification.
  if (source.baseline !== undefined || source.control !== undefined) {
    revision(source.baseline);
    reference(source.control);
  }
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

const routeFields = ["provider", "model"];

const linksOf = ({ prior, protections = [] }) => (prior ? [prior] : protections);

// Reviewers settle these facts about an event. Coverage belongs to one record only.
const decisions = ["classification", "cause", "lesson"];
const reviewed = ({ updates }, field) => updates.some((change) => Object.hasOwn(change, field));

// Apply reviews of other deliveries of this event where this record has none of its own.
// A changed classification or cause voids earlier coverage, as it does in review().
function inherit(row, record, decided) {
  for (const field of decisions) {
    const from = decided[field];
    if (!from || reviewed(record, field) || row[field] === from[field]) continue;
    row[field] = from[field];
    row.decisionFrom = from.id;
    if (field === "lesson") continue;
    for (const key of ["owner", "reproduction"]) row[key] ??= from[key];
    Object.assign(row, { verification: null, resolved: false, exception: null });
    delete row.diagnosis;
    delete row.fixedRevision;
  }
}

// The stored source keeps the session name as delivered. Rows use the canonical name, so
// every reader attributes and counts them alike. origin can replace or drop a link.
function projectRecord(
  record,
  { links = linksOf(record), origin = (link) => link, decided = {} } = {},
) {
  const { id, source, updates, sequence } = record;
  validateSource(source);
  const row = {
    id,
    sequence,
    ...source,
    session: canonicalSession(source.session),
    verification: null,
    resolved: false,
    exception: null,
  };
  validateCurrent(row);
  // A record written before this check can hold a path. Never show it.
  const withheld = routeFields.filter((k) => row[k] !== undefined && pathLike(row[k]));
  for (const k of withheld) delete row[k];
  if (withheld.length) row.withheld = withheld;
  const known = new Map();
  for (const link of links) {
    fields(link, ["id", "group", "caseIds"]);
    check(
      /^[a-f0-9]{64}$/.test(link.id) && /^[a-f0-9]{64}$/.test(link.group),
      "Invalid prior occurrence",
    );
    caseList(link.caseIds);
    const kept = origin(link);
    if (kept) known.set(kept.group, kept);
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
  inherit(row, record, decided);
  match();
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

export const runsOf = (a) => [a, ...(a.followups ?? [])];

// An incident names its reservation or a native task or follow-up ID. An identifier
// used by two attempts names neither. Values are null for those.
export function attemptIndex(tasks) {
  const index = new Map();
  for (const task of tasks)
    for (const a of Array.isArray(task?.attempts) ? task.attempts : []) {
      const ids = [a?.key, ...runsOf(a ?? {}).flatMap((run) => [run?.taskId, run?.runId])];
      for (const id of new Set(ids.filter((v) => typeof v === "string" && v.trim())))
        index.set(id, index.has(id) ? null : { task, attempt: a.key });
    }
  return index;
}

// Find the attempt a row names on its own board, current or archived. Returns undefined
// when the board is missing, cannot be read or does not name exactly one attempt.
export function attemptResolver({ root }) {
  const boards = new Map();
  function load(session) {
    const [, binding, at] = session.match(/^([a-f0-9]{64})\/([\d-]{10}T[\d:.]{12}Z)$/) ?? [];
    if (!binding) return;
    for (const id of [binding, "legacy"])
      for (const name of ["board.json", "history/" + at.replaceAll(":", "-") + ".json"]) {
        try {
          const file = sessionFile(root, id, name);
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.size > 8 * 1024 * 1024) continue;
          const state = JSON.parse(fs.readFileSync(file, "utf8"));
          if (bindingId(state) === binding && state.history[0].at === at)
            return attemptIndex(state.tasks);
        } catch {
          // An unreadable board proves nothing about its attempts.
        }
      }
  }
  return ({ session, attempt }) => {
    if (!boards.has(session)) boards.set(session, load(session));
    return boards.get(session)?.get(attempt)?.attempt;
  };
}

// Group lists of names that share any name, directly or through another list.
export function cluster(lists) {
  let groups = [];
  for (const names of lists) {
    const shared = groups.filter((group) => names.some((name) => group.has(name)));
    const merged = new Set([...names, ...shared.flatMap((group) => [...group])]);
    groups = [...groups.filter((group) => !shared.includes(group)), merged];
  }
  return groups;
}

// Count independent attempts. A board can prove that a reservation and a native ID name
// one attempt, or that two attempts are distinct. With bySource, a source event shared
// with an attempt that no board identifies is the same occurrence.
function occurrencesIn(rows, attemptOf, bySource) {
  if (new Set(rows.map((r) => digest([r.session, r.attempt]))).size < 2) return 1;
  const proven = new Set();
  const names = [];
  const unproven = [];
  for (const row of rows) {
    const attempt = attemptOf(row);
    const list = [digest(["attempt", row.session, attempt ?? row.attempt])];
    if (bySource) list.push(digest(["source", row.session, row.sourceEvent]));
    if (attempt === undefined) unproven.push(list);
    else {
      proven.add(list[0]);
      names.push(...list);
    }
  }
  if (!proven.size) return cluster(unproven).length;
  return proven.size + cluster([names, ...unproven]).length - 1;
}

// Another delivery about one attempt is not a recurrence. Different identifiers name one
// attempt only when a board proves it and the source event is the same.
function sameAttempt(a, b, attemptOf) {
  if (a.session !== b.session) return false;
  if (a.attempt === b.attempt) return true;
  const attempt = a.sourceEvent === b.sourceEvent ? attemptOf(a) : undefined;
  return attempt !== undefined && attempt === attemptOf(b);
}

// Identify a finding by its source event and the attempt it is about. A board proves which
// identifiers name one attempt. Without that proof each name means only itself.
function eventKey(row, attemptOf) {
  const attempt = attemptOf(row);
  return digest([
    row.session,
    attempt === undefined ? ["named", row.attempt] : ["proven", attempt],
    row.sourceEvent,
    row.component,
    row.behavior,
  ]);
}

// Place each row at the first delivery of its event. A late delivery under another
// identifier is not newer evidence. rows is in recorded order.
export function eventOrder(rows, attemptOf) {
  const first = new Map();
  return new Map(
    rows.map((row, index) => {
      const key = eventKey(row, attemptOf);
      if (!first.has(key)) first.set(key, index);
      return [row.id, first.get(key)];
    }),
  );
}

function classify(rows, attemptOf) {
  const groups = new Map();
  for (const row of rows) {
    if (!failure(row.classification)) continue;
    if (!groups.has(row.group)) groups.set(row.group, []);
    groups.get(row.group).push(row);
  }
  for (const group of groups.values()) {
    // Without proof, distinct attempt names stay separate so coverage is still required.
    const independent = occurrencesIn(group, attemptOf, false);
    for (const row of group) {
      row.independentOccurrences = Math.max(independent, row.reopened ? 2 : 1);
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

export const within = (path, parent) =>
  parent === "." || (path + "/").startsWith(parent.replace(/\/$/, "") + "/");
const compatible = (a, b) => !a.provider || !b.provider || a.provider === b.provider;

// A passing check proves the rule its own incident states, on that incident's paths. A
// written lesson also answers another occurrence that expected the same result there.
function provenRules(group) {
  const covered = group.filter((row) => row.covered);
  const rules = new Map();
  for (const row of covered)
    for (const path of row.paths) {
      const written = covered.filter(
        (other) =>
          other.lesson &&
          other.expected === row.expected &&
          compatible(other, row) &&
          other.paths.some((parent) => within(path, parent)),
      );
      const values = row.lesson ? [row.lesson] : written.map((other) => other.lesson);
      for (const value of new Set(values.length ? values : [row.expected])) {
        if (!rules.has(value)) rules.set(value, []);
        rules.get(value).push({ row, path });
      }
    }
  return rules;
}

// The provider a lesson from this proof would name. Checks from several providers, or from
// none that was recorded, publish a lesson for every provider.
function provenProvider(proof) {
  const providers = [...new Set(proof.map(({ row }) => row.provider).filter(Boolean))];
  return { providers, provider: providers.length === 1 ? providers[0] : undefined };
}

// Keep the paths where this rule passed after every failure that reaches them. When one
// provider still fails, the others keep separate scopes instead of a shared one. Dropping a
// path can remove the only proof from a provider and widen the scope, so the remaining
// paths are checked again until the scope that would be published holds everywhere.
function provenScopes(group, proof, order) {
  const at = (row) => order.get(row.id);
  const retested = (failed, area, scoped) =>
    proof.some(
      ({ row, path }) =>
        within(area, path) &&
        compatible(row, failed) &&
        compatible(row, scoped) &&
        (at(row) > at(failed) ||
          (at(row) === at(failed) && failed.verification?.result !== "failed")),
    );
  const holds = (path, scoped) =>
    !group.some(
      (row) =>
        !row.covered &&
        compatible(row, scoped) &&
        row.paths.some((other) => {
          const area = within(other, path) ? other : within(path, other) ? path : null;
          return area !== null && !retested(row, area, scoped);
        }),
    );
  // Several providers can be reduced to the same shared scope. Offer it once.
  const scopes = new Map();
  function settle(entries) {
    const { providers, provider } = provenProvider(entries);
    const kept = entries.filter(({ path }) => holds(path, { provider }));
    if (kept.length === entries.length)
      scopes.set(provider, new Set([...(scopes.get(provider) ?? []), ...kept]));
    else if (providers.length < 2) settle(kept);
    else
      for (const provider of providers)
        settle(entries.filter(({ row }) => compatible(row, { provider })));
  }
  settle(proof);
  return [...scopes.values()]
    .map((kept) => proof.filter((entry) => kept.has(entry)))
    .filter((kept) => kept.length);
}

// Turn reviewed failures into lesson text for a person to judge. Nothing here is
// published. Each rule and scope needs its own passing check, and so does the newest
// occurrence, so a recurrence withdraws the candidates until it is covered.
// rows is the classified list in recorded order. Each row carries its record revision, so
// any later review of an incident with this cause produces a different candidate id.
export function lessonCandidates(rows, attemptOf = () => undefined) {
  const order = eventOrder(rows, attemptOf);
  const groups = new Map();
  const excluded = [];
  for (const row of rows) {
    if (!failure(row.classification)) {
      excluded.push({ ids: [row.id], reason: row.classification });
      continue;
    }
    const key = digest([row.group, row.taskType, row.version]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const candidates = [];
  for (const group of groups.values()) {
    const ids = group.map((row) => row.id);
    const occurrences = occurrencesIn(group, attemptOf, true);
    const newest = Math.max(...ids.map((id) => order.get(id)));
    const latest = group.filter((row) => order.get(row.id) === newest);
    if (
      !latest.some((row) => row.covered) ||
      latest.some((row) => row.verification?.result === "failed")
    ) {
      excluded.push({ ids, reason: "latest occurrence has no passing check" });
      continue;
    }
    if (occurrences < 2 && group.every((row) => row.classification === "defect")) {
      excluded.push({ ids, reason: "single occurrence" });
      continue;
    }
    if (group.some((row) => row.withheld?.includes("provider"))) {
      excluded.push({ ids, reason: "provider looks like a local path" });
      continue;
    }
    const { component, behavior, taskType, version } = latest[0];
    const name = component + "/" + behavior;
    const key = Buffer.byteLength(name) > 100 ? "incident/" + digest(name).slice(0, 16) : name;
    const offers = [];
    for (const [value, proof] of provenRules(group)) {
      const scopes = provenScopes(group, proof, order);
      if (!scopes.length)
        excluded.push({
          ids: [...new Set(proof.map(({ row }) => row.id))],
          reason: "no passing check since a later failure",
        });
      for (const kept of scopes) {
        const backing = [...new Set(kept.map(({ row }) => row))];
        const { provider } = provenProvider(kept);
        const evidence = backing.reduce((a, b) => (order.get(b.id) > order.get(a.id) ? b : a));
        const shared = {
          key,
          scope: {
            taskType,
            version,
            paths: [...new Set(kept.map(({ path }) => path))].sort(),
            ...(provider && { provider }),
          },
          evidence: evidenceFor(evidence.id),
          caseIds: [...new Set(backing.flatMap((row) => row.caseIds))].sort(),
          incidents: ids,
          revisions: group.map((row) => row.revision),
          occurrences,
        };
        try {
          summary(shared.key, 100);
          scope(shared.scope);
          caseList(shared.caseIds);
        } catch {
          excluded.push({ ids, reason: "scope too broad for one lesson" });
          continue;
        }
        offers.push({ backing, item: { id: digest([value, shared]), value, ...shared } });
      }
    }
    // Another statement about this cause still contradicts a rule when it has no passing
    // check. It is not a candidate, so name its incident for the reviewer.
    for (const { item, backing } of offers) {
      const expected = new Set(backing.map((row) => row.expected));
      const offered = (row) =>
        offers.some(
          (other) =>
            other.backing.includes(row) &&
            other.item.value !== item.value &&
            overlap(other.item.scope, item.scope),
        );
      const disputedBy = group
        .filter(
          (row) =>
            !backing.includes(row) &&
            (row.lesson ? row.lesson !== item.value : !expected.has(row.expected)) &&
            overlap(row, item.scope) &&
            !offered(row),
        )
        .map((row) => row.id);
      candidates.push({ ...item, disputedBy });
    }
    // Report every occurrence that no offered scope could include.
    const open = group.filter(
      (row) =>
        !row.covered &&
        !row.paths.every((path) =>
          offers.some(
            ({ item }) =>
              compatible(item.scope, row) &&
              item.scope.paths.some((parent) => within(path, parent)),
          ),
        ),
    );
    if (offers.length && open.length)
      excluded.push({ ids: open.map((row) => row.id), reason: "scope has no passing check" });
  }
  return { candidates, excluded };
}

const identity = (project, source) =>
  digest([project, source.session, source.attempt, source.sourceEvent]);
const fileFor = ({ root }, id) => safe(root, evidenceFor(id));
const encode = (record) => JSON.stringify(record, null, 2) + "\n";

// A record stored before session names were canonical can link to an earlier delivery about
// its own attempt as if a check had missed it. Use what that delivery was linked to instead.
function originReader(all, attemptOf) {
  const byId = new Map(all.map((item) => [item.record.id, item]));
  return (item) => (link) => {
    let from = item;
    while (link) {
      const target = byId.get(link.id);
      // Links point to earlier records, so a damaged one cannot loop.
      if (
        !target ||
        target.record.sequence >= from.record.sequence ||
        !sameAttempt(item.event, target.event, attemptOf)
      )
        return link;
      from = target;
      const { group } = link;
      link = linksOf(target.record).find((earlier) => earlier.group === group);
    }
  };
}

const eventOf = ({ session, attempt, sourceEvent }) => ({
  session: canonicalSession(session),
  attempt,
  sourceEvent,
});

function records(p, attemptOf) {
  const path = safe(p.root, directory);
  if (!fs.existsSync(path)) return { items: [], optionsFor: () => ({}) };
  const project = projectId(p);
  const all = [];
  const damaged = (entry) => Error("Cannot verify private incident " + entry);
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
      all.push({ text, record, event: eventOf(record.source) });
    } catch {
      throw damaged(entry);
    }
  }
  all.sort((a, b) => a.record.sequence - b.record.sequence);
  const originOf = originReader(all, attemptOf);
  const deliveries = new Map();
  for (const item of all) {
    const key = eventKey({ ...item.record.source, ...item.event }, attemptOf);
    if (!deliveries.has(key)) deliveries.set(key, []);
    deliveries.get(key).push(item);
    item.key = key;
  }
  // A later delivery of an event keeps what its first delivery was linked to.
  const context = (key) => {
    const [first] = deliveries.get(key) ?? [];
    return first && { links: linksOf(first.record), origin: originOf(first) };
  };
  const decidedFor = new Map();
  const guarded = (item, read) => {
    try {
      return read();
    } catch {
      throw damaged(item.record.id + ".json");
    }
  };
  for (const [key, items] of deliveries) {
    const decided = {};
    for (const field of decisions) {
      const [row, ...others] = items
        .filter(({ record }) => reviewed(record, field))
        .map((item) => guarded(item, () => projectRecord(item.record, context(key))));
      // Reviews that disagree settle nothing for the deliveries without one.
      if (row && others.every((other) => other[field] === row[field])) decided[field] = row;
    }
    decidedFor.set(key, decided);
  }
  const optionsFor = (key) => ({ ...context(key), decided: decidedFor.get(key) });
  const items = all.map((item) => {
    const { text, record, key } = item;
    const project = () => projectRecord(record, optionsFor(key));
    return { ...item, project, row: { ...guarded(item, project), revision: hash(text) } };
  });
  return { items, optionsFor };
}

// The caller holds the project lock across discovery, recurrence calculation and publication.
export function incidents(p, action, input = {}) {
  const attemptOf = attemptResolver(p);
  const { items: all, optionsFor } = records(p, attemptOf);
  const rows = classify(
    all.map(({ row }) => row),
    attemptOf,
  );
  if (action === "list") return rows;
  if (action === "record") {
    const source = { caseIds: [], ...input };
    validateSource(source);
    const project = projectId(p, true);
    const id = identity(project, source);
    const event = eventOf(source);
    // The ID covers the session name as delivered. Another spelling is the same delivery.
    const prior = all.find((a) => a.record.id === id) ?? all.find((a) => same(a.event, event));
    if (prior) {
      check(
        same({ ...prior.record.source, ...prior.event }, { ...source, ...event }),
        "Conflicting source event. Review the existing incident.",
      );
      return { ...prior.row, duplicate: true };
    }
    for (const k of routeFields)
      check(source[k] === undefined || !pathLike(source[k]), "Use a " + k + " ID, not a path");
    const sequence = (all.at(-1)?.record.sequence ?? 0) + 1;
    const record = { format: 1, project, id, sequence, source, updates: [] };
    // Freeze one protection per possible cause, even before triage. A check
    // added tomorrow cannot have missed an incident recorded today.
    const options = optionsFor(eventKey({ ...source, ...event }, attemptOf));
    const protections = new Map((options.links ?? []).map((link) => [link.group, link]));
    for (const row of options.links ? [] : rows) {
      if (
        row.component === source.component &&
        row.behavior === source.behavior &&
        failure(row.classification) &&
        (row.covered || row.status === "resolved") &&
        !sameAttempt(row, event, attemptOf)
      ) {
        const { id, group, caseIds } = row;
        protections.set(group, { id, group, caseIds });
      }
    }
    if (protections.size) record.protections = [...protections.values()];
    const row = classify([...rows, projectRecord(record, options)], attemptOf).at(-1);
    const text = encode(record);
    check(Buffer.byteLength(text) <= 1024 * 1024, "Incident exceeds 1 MiB");
    prepareCollection(p, "incidents");
    atomic(fileFor(p, id), null, text);
    return { ...row, revision: hash(text), duplicate: false };
  }
  const item = all.find((a) => a.record.id === input.id);
  check(item, "Unknown incident");
  if (action === "read") {
    const source = { ...item.record.source };
    for (const k of item.row.withheld ?? []) delete source[k];
    return { ...item.row, source, updates: item.record.updates };
  }
  check(action === "update", "Unknown incident operation");
  const { id, revision, ...change } = input;
  check(revision === item.row.revision, "Conflict: re-read the incident");
  item.record.updates.push(change);
  const updated = item.project();
  classify(
    rows.map((row) => (row.id === id ? updated : row)),
    attemptOf,
  );
  check(
    !change.verification || !ignored(updated.classification),
    "Excluded event cannot count as coverage",
  );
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
