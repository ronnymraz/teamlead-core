import { matchesModel } from "./model-identity.mjs";
import { reviewIdentity } from "./grok.mjs";
import { validateWorkflow } from "./workflow.mjs";
import { hash } from "./files.mjs";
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
  for (const name of paths) {
    check(
      typeof name === "string" &&
        name.trim() === name &&
        !/[\\:*?\x00-\x1f]/.test(name) &&
        (name === "." ||
          name
            .replace(/\/$/, "")
            .split("/")
            .every((p) => p && p !== "." && p !== "..")),
      "Use literal repository-relative writePaths, or . for the whole repository",
    );
  }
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
    check(!old || same(old.assignment, a), "Cannot replace started task " + id);
    return structuredClone(a);
  });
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
  for (const a of evaluators)
    check(a.deps.length === 1 && reviews.some((r) => r.id === a.deps[0]) && !a.writePaths,
      a.id + " needs exactly one approved review dependency and read-only scope.");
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
  const p = { key: e.key, status: "pending", tasks, digest: hash(JSON.stringify(tasks)) };
  if (e.limits !== undefined || s.budget !== undefined) {
    // Replacing the unstarted queue must not silently drop a session limit.
    const limits = validateLimits(e.limits === undefined ? s.budget.limits : e.limits);
    p.limits = { ...s.budget?.limits, ...limits };
    p.limitsDigest = limitsDigest(s, p);
  }
  s.proposal = p;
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
    // An amendment replaces only the unstarted queue. Keep live attempts and their evidence intact.
    const retained = s.tasks.filter((t) => !unstarted(t));
    const started = new Set(retained.map((t) => t.id));
    const approved = assignments(s, p.tasks);
    validateReviewPlan(s, approved);
    validateGroups(s, approved);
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

export function authorizeReservation(s, e) {
  check(s.phase === "open", "Cannot dispatch while suspended");
  const p = s.proposal;
  check(p?.status === "approved" && e.proposal === p.key, "Need exact approved proposal");
  if (s.budget) check(e.session === s.history[0].at, "Confirm the approved limits session");
  const t = s.tasks.find((t) => t.id === e.id);
  const a = p.tasks.find((item) => item.id === e.id);
  check(a && same(t?.assignment, a), "Task outside approved proposal");
  check(!a.leadIntegration, "Record the verified lead integration with integration-result. Do not delegate it.");
  check(
    t.title === a.title &&
      same(t.deps, a.deps) &&
      e.base === a.base &&
      (e.host ?? s.environment) === a.host &&
      same(routing(e.target), a.target) &&
      ["repository", "branch", "scope", "writePaths", "checks", "role", "title", "deps", "reviewWorkflow", "reviewSource", "deliveryGroup", "leadIntegration"].every(
        (k) => e[k] === undefined || same(e[k], a[k]),
      ),
    "Reservation differs from approved assignment",
  );
  const last = t.attempts.at(-1);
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

export function approvedTask(board, task) {
  const assignment = board.proposal.tasks.find((a) => a.id === task.id);
  const attempt = task.attempts.at(-1);
  check(
    assignment &&
      same(assignment, task.assignment) &&
      same(assignment.deps, task.deps) &&
      assignment.title === task.title &&
      assignment.base === attempt.base &&
      assignment.host === attempt.host &&
      (!assignment.driverKind || assignment.driverKind === attempt.driverKind) &&
      same(assignment.target, attempt.target) &&
      (attempt.executedModel == null || matchesModel(attempt)) &&
      matchesOptions(attempt.actualOptions, assignment.target.options),
    "Result differs from the approved assignment",
  );
  return assignment;
}
