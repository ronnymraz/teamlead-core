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
        ["implementation", "review"].includes(role) &&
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
    if (item.driverKind !== undefined) {check(text(item.driverKind),"Invalid approved driver");a.driverKind=item.driverKind;}
    if (item.reviewWorkflow !== undefined) {
      check(role === "implementation", "Only implementations have a reviewWorkflow");
      a.reviewWorkflow = validateWorkflow(item.reviewWorkflow);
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
    check(!old || same(old.assignment, a), "Cannot replace started task " + id);
    return structuredClone(a);
  });
}

export function propose(s, e, defaultWorkflow = () => "project") {
  check(s.phase === "open", "Resume before proposing");
  check(text(e.key) && e.key !== s.proposal?.key, "Supply a new proposal key");
  const tasks = assignments(s, e.tasks);
  const started = new Set(s.tasks.filter((t) => !unstarted(t)).map((t) => t.id));
  const reviewed = new Set(tasks.filter((t) => t.role === "review").flatMap((t) => t.deps));
  for (const task of tasks) {
    if (task.role !== "implementation" || started.has(task.id)) continue;
    if (!task.reviewWorkflow) {
      const mode = validateWorkflow(defaultWorkflow());
      task.reviewWorkflow = mode === "project" && reviewed.has(task.id) ? "teamlead" : mode;
    }
  }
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
    for (const assignment of assignments(s, p.tasks)) {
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
  check(
    t.title === a.title &&
      same(t.deps, a.deps) &&
      e.base === a.base &&
      (e.host ?? s.environment) === a.host &&
      same(routing(e.target), a.target) &&
      ["repository", "branch", "scope", "writePaths", "checks", "role", "title", "deps", "reviewWorkflow"].every(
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
