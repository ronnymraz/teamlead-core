import { validatePolicy } from "./adaptive.mjs";
import { protocol } from "./protocol.mjs";
import { matchesModel } from "./model-identity.mjs";
import { reviewIdentity } from "./grok.mjs";
import { validateWorkflow } from "./workflow.mjs";
import { hash } from "./files.mjs";
import { literalPath, validateBoundary, validateDecomposition } from "./decomposition.mjs";
import { limitsDigest, validateLimits } from "./budget.mjs";
import { isDeepStrictEqual as same } from "node:util";

function check(ok, message) {
  if (!ok) throw Error(message);
}

const text = (v) => typeof v === "string" && v.trim().length > 0;
const description = (v) => text(v) || (Array.isArray(v) && v.length > 0 && v.every(text));
const unstarted = (t) => t.state === "planned" && t.attempts.length === 0;

export function validateWritePaths(paths) {
  check(Array.isArray(paths) && paths.length, "Supply a nonempty writePaths array");
  check(paths.every(literalPath), "Use literal repository-relative writePaths, or . for the whole repository");
  return paths;
}

function routing(target) {
  check(
    text(target?.providerInstanceId) &&
      text(target.model) &&
      Object.keys(target).every((k) => ["providerInstanceId", "model", "options"].includes(k)),
    "Invalid proposal target",
  );
  let { options } = target;
  if (Array.isArray(options)) {
    const entries = options.map(({ id, value }) => [id, value]);
    options = Object.fromEntries(entries);
    check(
      entries.every(([id]) => text(id)) && Object.keys(options).length === entries.length,
      "Invalid or duplicate option",
    );
  }
  check(
    options &&
      typeof options === "object" &&
      Object.entries(options).every(([k, v]) => text(k) && (text(v) || typeof v === "boolean")),
    "Invalid proposal options",
  );
  return { ...target, options };
}

function assignments(s, tasks) {
  check(Array.isArray(tasks) && (tasks.length || s.tasks.some(unstarted)), "Supply proposal tasks");
  const retained = new Map(s.tasks.filter((t) => !unstarted(t)).map((t) => [t.id, t]));
  const ids = new Set();
  return tasks.map((item) => {
    const { id, title, deps = [], role, scope, checks, base, repository, branch, why } = item;
    const host = item.host ?? s.environment;
    check(text(id) && /^[\w-]+$/.test(id) && !ids.has(id), "Bad/duplicate proposal task");
    check(
      [title, repository, branch, host, why].every(text) &&
        ["implementation", "review", "evaluation"].includes(role) &&
        description(scope) &&
        description(checks) &&
        text(base) &&
        /^[a-f0-9]{40}$/.test(base),
      "Incomplete proposal task " + id,
    );
    check(
      Array.isArray(deps) &&
        new Set(deps).size === deps.length &&
        deps.every((d) => d !== id && (retained.has(d) || ids.has(d))),
      "Supply dependencies in order for " + id,
    );
    const target = routing(item.target);
    const a = { id, title, deps, role, scope, checks, base, repository, branch, host, target, why };
    if (item.driverKind !== undefined) {
      check(text(item.driverKind), "Invalid approved driver");
      a.driverKind = item.driverKind;
    }
    if (item.reviewWorkflow !== undefined) {
      check(role === "implementation", "Only implementations have a reviewWorkflow");
      a.reviewWorkflow = validateWorkflow(item.reviewWorkflow);
    }
    if (item.reviewSource !== undefined) {
      check(role === "implementation" && text(item.reviewSource), "Invalid review source");
      a.reviewSource = item.reviewSource;
    }
    if (item.leadIntegration !== undefined) {
      check(s.evaluationPolicy && role === "implementation" && item.leadIntegration === true &&
        host === s.environment, "Use a local implementation for the lead integration.");
      a.leadIntegration = true;
    }
    if (item.deliveryGroup !== undefined) {
      check(
        role === "implementation" && text(item.deliveryGroup) && /^[\w-]+$/.test(item.deliveryGroup),
        "Supply a deliveryGroup identifier on implementations only",
      );
      a.deliveryGroup = item.deliveryGroup;
    }
    if (item.writePaths !== undefined) a.writePaths = validateWritePaths(item.writePaths);
    if (item.boundary !== undefined) {
      check(role === "implementation", "Only implementations have a boundary");
      a.boundary = validateBoundary(item.boundary);
    }
    check(
      Object.keys(item).every((k) => Object.hasOwn(a, k)),
      "Unknown assignment field",
    );
    ids.add(id);
    const old = retained.get(id);
    // Older clients resubmit the original brief on amendment. Missing input
    // must preserve the workflow already approved for a started task.
    if (a.reviewWorkflow === undefined && old?.assignment?.reviewWorkflow !== undefined)
      a.reviewWorkflow = old.assignment.reviewWorkflow;
    if (old?.assignment?.reviewSource && a.reviewSource === undefined)
      a.reviewSource = old.assignment.reviewSource;
    if (a.deliveryGroup === undefined && old?.assignment?.deliveryGroup !== undefined)
      a.deliveryGroup = old.assignment.deliveryGroup;
    if (a.boundary === undefined && old?.assignment?.boundary !== undefined)
      a.boundary = old.assignment.boundary;
    check(!old || same(old.assignment, a), "Cannot replace started task " + id);
    return structuredClone(a);
  });
}

function validateBoundaries(s, tasks) {
  const retained = s.tasks.filter((t) => !unstarted(t)).map((t) => [t.id, t.assignment]);
  validateDecomposition(tasks, new Map([...retained, ...tasks.map((a) => [a.id, a])]));
}

// Amendments may omit started assignments. Never split a started atomic
// change by omitting, moving or adding one of its other members.
function validateGroups(s, tasks) {
  const retained = s.tasks.filter((t) => !unstarted(t)).map((t) => t.assignment);
  if (![...tasks, ...retained].some((a) => a?.deliveryGroup)) return;
  const all = new Map([...tasks, ...retained].filter(Boolean).map((a) => [a.id, a]));
  const groups = new Map();
  for (const a of all.values()) {
    if (!a.deliveryGroup) continue;
    const members = groups.get(a.deliveryGroup) ?? [];
    members.push(a);
    groups.set(a.deliveryGroup, members);
  }
  for (const [group, members] of groups) {
    const first = members[0];
    check(
      members.every((a) =>
        ["repository", "branch", "host", "reviewWorkflow"].every((k) => a[k] === first[k])),
      "Use one destination and review workflow per deliveryGroup",
    );
    if (retained.some((a) => a?.deliveryGroup === group)) {
      const prior = s.tasks.filter((t) => t.assignment?.deliveryGroup === group);
      check(
        same(new Set(prior.map((t) => t.id)), new Set(members.map((a) => a.id))),
        "Cannot change a started deliveryGroup",
      );
    }
  }
  // Contracting groups can introduce cycles even in an ordered task list.
  const unit = (a) => a.deliveryGroup ? "group:" + a.deliveryGroup : a.id;
  const edges = new Map();
  for (const a of all.values()) {
    const from = unit(a);
    const deps = edges.get(from) ?? new Set();
    for (const id of a.deps) {
      if (!all.has(id)) continue;
      const to = unit(all.get(id));
      if (from !== to) deps.add(to);
    }
    edges.set(from, deps);
  }
  const visiting = new Set();
  function visit(id) {
    if (!edges.has(id)) return;
    check(!visiting.has(id), "Cyclic deliveryGroup dependencies");
    visiting.add(id);
    for (const dep of edges.get(id)) visit(dep);
    visiting.delete(id);
    edges.delete(id);
  }
  for (const id of edges.keys()) visit(id);
}

export function distinctProviders(...roles) {
  const drivers = roles.map((a) => reviewIdentity(a?.driverKind));
  const instances = roles.map((a) => a?.target?.providerInstanceId);
  return drivers.every(Boolean) && instances.every(text) &&
    new Set(drivers).size === roles.length && new Set(instances).size === roles.length;
}

// Started tasks may be omitted from an amendment. Only assignments in the
// new approval can be dispatched, so an omitted reviewer cannot fill a slot.
function validateReviewPlan(s, tasks) {
  if (!s.evaluationPolicy) {
    check(!tasks.some((a) => a.role === "evaluation"), "Start a new team for third-provider evaluation.");
    return;
  }
  const all = new Map(s.tasks.filter((t) => !unstarted(t)).map((t) => [t.id, t.assignment]));
  for (const a of tasks) all.set(a.id, a);
  // Standalone inspections can depend on other inspections. Only a direct
  // implementation dependency supports a formal TeamLead verdict.
  const reviews = tasks.filter((a) => a.role === "review" &&
    a.deps.some((id) => all.get(id)?.role === "implementation"));
  const evaluators = tasks.filter((a) => a.role === "evaluation");
  for (const a of tasks) {
    if (a.leadIntegration)
      check(a.reviewWorkflow === "teamlead", "Explicitly approve TeamLead review for a lead integration.");
    if (a.reviewWorkflow === "teamlead")
      check(reviews.some((r) => r.deps.includes(a.id)),
        a.id + " needs an independent review task with deps [" + a.id + "] before dispatch.");
  }
  for (const r of reviews) {
    const author = all.get(r.deps[0]);
    check(r.deps.length === 1 && author?.role === "implementation" && distinctProviders(author, r),
      r.id + " needs one implementation and an independent reviewer from a different provider.");
    const choices = evaluators.filter((a) => a.deps.includes(r.id));
    check(choices.length === 1 && distinctProviders(author, r, choices[0]),
      "Plan one evaluation with deps [" + r.id + "] on a distinct third provider. Check the live catalog.");
  }
  for (const a of evaluators) {
    const subject = all.get(a.deps[0]);
    const direct = subject?.role === "implementation" && subject.reviewWorkflow !== "teamlead" &&
      distinctProviders(subject, a) && !reviews.some((r) => r.deps.includes(subject.id));
    check(a.deps.length === 1 && (reviews.some((r) => r.id === a.deps[0]) || direct) && !a.writePaths,
      a.id + " needs exactly one approved review or independent continuation dependency and read-only scope.");
  }
}

export function propose(s, e, defaultWorkflow = () => "project") {
  check(s.phase === "open", "Resume before proposing");
  check(text(e.key) && e.key !== s.proposal?.key, "Supply a new proposal key");
  const tasks = assignments(s, e.tasks);
  const started = new Set(s.tasks.filter((t) => !unstarted(t)).map((t) => t.id));
  const reviewed = new Set(tasks.filter((a) => a.role === "review").flatMap((a) => a.deps));
  for (const task of tasks) {
    if (task.role !== "implementation" || started.has(task.id)) continue;
    if (task.reviewWorkflow) {
      if (s.evaluationPolicy) task.reviewSource = "owner";
    } else {
      const configured = defaultWorkflow();
      task.reviewWorkflow = validateWorkflow(configured.reviewWorkflow ?? configured);
      if (s.evaluationPolicy) task.reviewSource = configured.source ?? "default";
      else if (task.reviewWorkflow === "project" && reviewed.has(task.id)) task.reviewWorkflow = "teamlead";
    }
  }
  validateReviewPlan(s, tasks);
  validateGroups(s, tasks);
  validateBoundaries(s, tasks);
  const p = { key: e.key, status: "pending", tasks, digest: hash(JSON.stringify(tasks)) };
  const writers = [...s.tasks.filter((t) => started.has(t.id)).map((t) => t.assignment), ...tasks]
    .filter((a) => a?.role === "implementation" && a.host === s.environment);
  if ((protocol(s) || e.upgrade === true) && new Set(writers.map((a) => a.repository)).size > 1)
    check(writers.every((a) => a.writePaths?.length), "Declare writePaths for every multi-root writer, including the primary.");
  if (e.policy !== undefined || e.unattended !== undefined || s.settingsDigest || e.upgrade !== undefined ||
      e.exclude !== undefined || e.deliveryMode !== undefined) {
    check(protocol(s) || (s.evaluationPolicy && e.upgrade === true), "Approve a protocol upgrade first");
    check(e.unattended === undefined || typeof e.unattended === "boolean", "Explicitly choose unattended true or false");
    check(e.deliveryMode === undefined || ["local", "pr-only", "iterative-reviewed-pr-landing"].includes(e.deliveryMode),
      "Invalid delivery mode");
    const exclude = e.exclude ?? s.exclude ?? {};
    check(exclude && typeof exclude === "object" && !Array.isArray(exclude) &&
      Object.entries(exclude).every(([key, items]) => ["models", "providers"].includes(key) &&
        Array.isArray(items) && items.every(text)), "Invalid owner exclusions");
    check(tasks.every((a) => !exclude.providers?.includes(a.target.providerInstanceId) &&
      !exclude.models?.includes(a.target.model)), "Remove excluded providers and models from the proposal.");
    p.settings = { policy: validatePolicy(e.policy ?? {}, s.policy), unattended: e.unattended === true,
      exclude, deliveryMode: e.deliveryMode ?? s.proposal?.settings?.deliveryMode ?? null, upgrade: !protocol(s) };
    p.settingsDigest = settingsDigest(s, p);
  }
  if (e.limits !== undefined || s.budget !== undefined) {
    // Replacing the unstarted queue must not silently drop a session limit.
    const limits = validateLimits(e.limits === undefined ? s.budget.limits : e.limits);
    p.limits = { ...s.budget?.limits, ...limits };
    p.limitsDigest = limitsDigest(s, p);
  }
  s.proposal = p;
}

const settingsDigest = (s, p) => hash(JSON.stringify([
  s.environment, s.project, s.lead, s.history[0].at, p.key, p.digest, p.settings,
]));

export function verifySettings(s) {
  const p = s.proposal;
  if (p?.status !== "approved") return false;
  const decision = s.history.find((h) => h.key === p.decisionKey);
  const approved = decision && JSON.parse(decision.payload);
  if (!s.settingsDigest && !p.settings && !approved?.settingsDigest)
    return !s.policy && !s.unattended && !s.exclude;
  return !!p.settings && p.digest === hash(JSON.stringify(p.tasks)) &&
    p.settingsDigest === settingsDigest(s, p) && s.settingsDigest === p.settingsDigest &&
    approved?.op === "approve" && approved.settingsDigest === p.settingsDigest &&
    approved.proposal === p.key && approved.session === s.history[0].at &&
    same(p.settings.policy, s.policy) && same(p.settings.exclude, s.exclude) &&
    p.settings.unattended === s.unattended;
}

export function decideProposal(s, e) {
  const p = s.proposal;
  check(p?.status === "pending" && e.proposal === p.key, "Stale or missing pending proposal");
  const digest = hash(JSON.stringify(p.tasks));
  check(
    (p.digest === undefined || p.digest === digest) &&
      (e.proposalDigest === undefined || e.proposalDigest === digest),
    "Proposal contents changed",
  );
  check(["approve", "reject"].includes(e.op) && text(e.reason), "Record explicit owner decision");
  check(e.tasks === undefined && e.limits === undefined, "Amend tasks or limits with a new proposal");
  if (p.limits !== undefined || p.limitsDigest !== undefined || s.budget !== undefined) {
    check(
      p.digest === digest &&
        p.limitsDigest === limitsDigest(s, p) &&
        e.session === s.history[0].at &&
        e.proposalDigest === digest &&
        e.limitsDigest === p.limitsDigest,
      "Confirm the exact proposal, session and limits digest",
    );
  } else check(e.limitsDigest === undefined, "Unexpected limits digest");
  if (e.op === "approve") {
    check(s.phase === "open", "Resume before approving");
    if (p.settings || p.settingsDigest || s.settingsDigest) {
      check(p.settings && e.session === s.history[0].at && e.proposalDigest === digest &&
        e.settingsDigest === p.settingsDigest && p.settingsDigest === settingsDigest(s, p),
        "Confirm the exact session, proposal and settings digest");
      if (p.settings.upgrade) {
        check(s.evaluationPolicy && !s.tasks.some((t) => t.attempts.some((a) =>
          !["failed", "cancelled", "completed"].includes(a.state))), "Reconcile active attempts before upgrading");
        s.runProtocol = 3;
        s.activatedAt = s.revision;
      }
      s.policy = structuredClone(p.settings.policy);
      s.unattended = p.settings.unattended;
      s.exclude = structuredClone(p.settings.exclude);
      s.settingsDigest = p.settingsDigest;
    }
    // An amendment replaces only the unstarted queue. Keep live attempts and their evidence intact.
    const retained = s.tasks.filter((t) => !unstarted(t));
    const started = new Set(retained.map((t) => t.id));
    const approved = assignments(s, p.tasks);
    validateReviewPlan(s, approved);
    validateGroups(s, approved);
    validateBoundaries(s, approved);
    for (const assignment of approved) {
      const { id, title, deps } = assignment;
      if (started.has(id)) continue;
      retained.push({
        id,
        title,
        deps: [...deps],
        assignment,
        state: "planned",
        attempts: [],
        reviews: [],
        checks: [],
        decisions: [],
        pins: {},
        corrections: 0,
        rejections: 0,
      });
    }
    s.tasks = retained;
    if (p.limits) {
      const { key, limits, limitsDigest } = p;
      s.budget = { key, decisionKey: e.key, digest, limitsDigest, limits: { ...limits } };
    }
  }
  p.status = e.op === "approve" ? "approved" : "rejected";
  p.reason = e.reason;
  p.decisionKey = e.key;
}

// Route-only replacements are separate from the immutable approved task digest.
// Every derived assignment must have a matching event on this proposal.
export function approvedAssignments(s) {
  const p = s.proposal;
  if (!p?.rotations) return p?.tasks ?? [];
  const approved = [...p.tasks];
  for (const item of p.rotations) {
    check(s.history.some(({ payload }) => {
      const event = JSON.parse(payload);
      return event.op === "reassign-review" && event.proposal === p.key &&
        event.session === s.history[0].at && event.assignments.some((a) => same(a, item));
    }), "Unverified replacement route.");
    approved.push(item);
  }
  return approved;
}

// A change can overwrite the result on the same attempt. Its earlier
// acceptance must still fall between the pinned and current revisions.
export function reviewResultLineage(worker, commit, revision) {
  const result = worker?.attempts.at(-1);
  if (worker?.state !== "accepted" || worker.assignment.role !== "implementation" ||
      worker.stale || worker.hold || result?.state !== "completed" ||
      result.commit !== worker.commit || result.identityMismatch ||
      !Number.isSafeInteger(revision) || !Number.isSafeInteger(result.resultRev) ||
      !worker.decisions.some((d) => d.attempt === result.key && d.commit === worker.commit &&
        d.rev > result.resultRev)) return;
  if (result.resultRev === revision && worker.commit === commit) return "unchanged";
  if (result.resultRev > revision && worker.decisions.some((d) =>
    d.commit === commit && d.rev > revision && d.rev < result.resultRev)) return "superseding";
}

export function interruptedReviewers(s, original) {
  return s.tasks.filter((t) => t.id === original || t.replaces?.original === original)
    .flatMap((t) => t.attempts.filter((v) => v.interruption));
}

function authorizeReplacement(s, t, approved) {
  const { id, attempt, key, commit, resultRev, original } = t.replaces;
  const prior = s.tasks.find((v) => v.id === id)?.attempts.at(-1);
  const worker = s.tasks.find((v) => v.id === t.deps[0]);
  check(prior?.interruption && prior.key === attempt && prior.reassigned === key &&
    reviewResultLineage(worker, commit, resultRev ?? prior.reviewedResult),
    "Replacement review evidence changed.");
  const author = approvedTask(s, worker);
  const judge = approved.find((a) => a.role === "evaluation" && a.deps[0] === t.id);
  const pair = [t.assignment, judge];
  check(distinctProviders(author, ...pair) && judge.host === t.assignment.host &&
    pair.every(({ target }) => !s.exclude?.providers?.includes(target.providerInstanceId) &&
      !s.exclude?.models?.includes(target.model)) &&
    interruptedReviewers(s, original).every((v) => distinctProviders(v, ...pair)),
    "Verify the approved independent replacement pair.");
}

export function authorizeReservation(s, e) {
  check(s.phase === "open", "Cannot dispatch while suspended");
  const p = s.proposal;
  check(p?.status === "approved" && e.proposal === p.key, "Need exact approved proposal");
  if (s.budget) check(e.session === s.history[0].at, "Confirm the approved limits session");
  const t = s.tasks.find((t) => t.id === e.id);
  const approved = approvedAssignments(s);
  const a = approved.find((item) => item.id === e.id);
  check(a && same(t?.assignment, a), "Task outside approved proposal");
  check(!a.leadIntegration, "Record the verified lead integration with integration-result. Do not delegate it.");
  check(
    t.title === a.title &&
      same(t.deps, a.deps) &&
      e.base === a.base &&
      (e.host ?? s.environment) === a.host &&
      same(routing(e.target), a.target) &&
      ["repository", "branch", "scope", "writePaths", "checks", "role", "title", "deps", "reviewWorkflow", "reviewSource", "deliveryGroup", "leadIntegration", "boundary"].every(
        (k) => e[k] === undefined || same(e[k], a[k]),
      ),
    "Reservation differs from approved assignment",
  );
  const last = t.attempts.at(-1);
  check(!last?.interruption, last?.reassigned ? "Review already reassigned." :
    "Use reassign-review for this confirmed provider interruption.");
  if (t.replaces && !t.attempts.some((v) => v.launch)) authorizeReplacement(s, t, approved);
  if (!last) {
    check(e.attempt === undefined && unstarted(t), "Unexpected prior attempt");
    return;
  }
  check(
    text(last.key) &&
      e.attempt === last.key &&
      ["failed", "cancelled", "completed"].includes(last.state) &&
      (t.state === "stale" || t.state === (last.state === "completed" ? "blocked" : last.state)) &&
      last.base === a.base &&
      last.host === a.host &&
      same(last.target, a.target),
    "Stale or mismatched attempt",
  );
}

// T3 reports option pairs, including provider defaults that were not requested.
function matchesOptions(actual, requested) {
  if (actual == null) return true;
  if (typeof actual !== "object") return false;
  const pairs = Array.isArray(actual)
    ? actual
    : Object.entries(actual).map(([id, value]) => ({ id, value }));
  const observed = new Map();
  for (const pair of pairs) {
    if (
      !text(pair?.id) ||
      observed.has(pair.id) ||
      !(text(pair.value) || typeof pair.value === "boolean")
    )
      return false;
    observed.set(pair.id, pair.value);
  }
  return Object.entries(requested).every(([id, value]) => observed.get(id) === value);
}

// What T3 reported about an attempt has to agree with its assignment. A missing report is
// not a mismatch.
export function matchesAssignment(assignment, attempt) {
  return assignment.base === attempt.base &&
    assignment.host === attempt.host &&
    (!assignment.driverKind || assignment.driverKind === attempt.driverKind) &&
    same(assignment.target, attempt.target) &&
    (attempt.executedModel == null || matchesModel(attempt)) &&
    matchesOptions(attempt.actualOptions, assignment.target?.options ?? {});
}

export function approvedTask(board, task) {
  const assignment = approvedAssignments(board).find((a) => a.id === task.id);
  check(
    assignment &&
      same(assignment, task.assignment) &&
      same(assignment.deps, task.deps) &&
      assignment.title === task.title &&
      matchesAssignment(assignment, task.attempts.at(-1)),
    "Result differs from the approved assignment",
  );
  return assignment;
}
