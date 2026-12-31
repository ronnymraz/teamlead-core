import {
  closeSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { hash, requireThat as check, safe } from "./files.mjs";
import { git, inspect, integrationStatus, preflight, root } from "./integration.mjs";
import { workflowOf } from "./workflow.mjs";
import { validateWritePaths } from "./proposal.mjs";

const text = (s) => typeof s === "string" && s.trim().length > 0;
const sha = (s) => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);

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

function approvedTask(board, task) {
  const assignment = board.proposal.tasks.find((a) => a.id === task.id);
  const attempt = task.attempts.at(-1);
  check(
    assignment &&
      same(assignment, task.assignment) &&
      same(assignment.deps, task.deps) &&
      assignment.title === task.title &&
      assignment.base === attempt.base &&
      assignment.host === attempt.host &&
      same(assignment.target, attempt.target) &&
      (attempt.executedModel == null || attempt.executedModel === assignment.target.model) &&
      matchesOptions(attempt.actualOptions, assignment.target.options),
    "Result differs from the approved assignment",
  );
  return assignment;
}

// The caller displays this exact action before collecting a separate owner decision.
export function landingRequest(board, input) {
  const { id, attempt, commit, workerRepo, integrationRepo, expectedHead, expectedBranch } = input;
  const { environment, project, lead, proposal, revision: rev } = board;
  const session = board.history[0]?.at;
  check(
    [environment, project, lead, session, proposal?.key, proposal?.decisionKey].every(text) &&
      Number.isSafeInteger(rev) &&
      proposal.status === "approved" &&
      proposal.digest === hash(JSON.stringify(proposal.tasks)),
    "Need current approved proposal and session",
  );
  const status = integrationStatus(board, id);
  check(status.ready, status.next);
  check(
    text(attempt) &&
      attempt === status.attempt &&
      commit === status.commit &&
      text(status.check),
    "Stale landing evidence",
  );
  const worker = board.tasks.find((task) => task.id === id);
  const assignment = approvedTask(board, worker);
  const workflow = workflowOf(assignment);
  check(workflow !== "pull-request", "Use the approved pull request workflow instead of local landing");
  if (status.review) {
    const verdict = worker.reviews.find((e) => e.key === status.review);
    const reviewer = board.tasks.find((t) => t.attempts.at(-1)?.key === verdict.reviewerAttempt);
    approvedTask(board, reviewer);
  } else check(workflow === "project", "Stale landing evidence");
  validateWritePaths(assignment.writePaths);
  check(
    sha(assignment.base) &&
      sha(expectedHead) &&
      expectedHead !== commit &&
      text(expectedBranch) &&
      [workerRepo, integrationRepo].every((p) => text(p) && isAbsolute(p)) &&
      input.transfer === undefined,
    "Pin a local fast-forward and its destination",
  );
  return {
    op: "approve-landing",
    environment,
    project,
    lead,
    session,
    rev,
    proposal: proposal.key,
    proposalDigest: proposal.digest,
    id,
    attempt,
    commit,
    base: assignment.base,
    check: status.check,
    review: status.review,
    ...(assignment.reviewWorkflow && { reviewWorkflow: workflow }),
    workerRepo,
    integrationRepo,
    expectedHead,
    expectedBranch,
  };
}

export function validateLandingApproval(board, event) {
  const { key, reason, ...request } = event;
  check(
    text(key) && text(reason) && same(request, landingRequest(board, event)),
    "Need an explicit owner decision on this exact landing",
  );
}

function checkScope(worker, from, commit, paths) {
  const changed = git(worker, [
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "--no-renames",
    "-r",
    "-z",
    from,
    commit,
  ])
    .split("\0")
    .filter(Boolean);
  for (const path of changed) {
    check(
      !/^\.teamlead(\/|$)/i.test(path) &&
        !path.includes("\ufffd") &&
        paths.some((p) => {
          const name = p.replace(/\/$/, "");
          return name === "." || path === name || path.startsWith(name + "/");
        }),
      "Change outside approved write paths",
    );
  }
  check(
    !git(worker, ["ls-tree", "-r", "-z", commit])
      .split("\0")
      .some((e) => e.startsWith("160000 ")),
    "Cannot land submodules",
  );
  return changed;
}

function importObjects(worker, destination, common, head, commit) {
  if (
    git(destination, ["rev-parse", "-q", "--verify", commit + "^{commit}"], { allowOne: true }) ===
    commit
  )
    return;
  // Keep pack bytes off the JS heap. Import only immutable objects before
  // consuming the decision, so an interrupted import never moves a ref.
  const dir = mkdtempSync(join(common, "teamlead-pack-"));
  const pack = join(dir, "objects.pack");
  try {
    const output = openSync(pack, "wx", 0o600);
    try {
      git(worker, ["pack-objects", "--stdout", "--revs"], {
        input: commit + "\n^" + head + "\n",
        stdoutFile: output,
      });
    } finally {
      closeSync(output);
    }
    const input = openSync(pack, "r");
    try {
      git(destination, ["unpack-objects", "-q", "--strict"], { stdin: input });
    } finally {
      closeSync(input);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function checkUntracked(destination, changed) {
  const tracked = new Set(git(destination, ["ls-files", "-z"]).split("\0"));
  for (const path of changed) {
    if (tracked.has(path)) continue;
    let current = destination;
    for (const part of path.split("/")) {
      current = join(current, part);
      const entry = lstatSync(current, { throwIfNoEntry: false });
      if (!entry) break;
      check(
        entry.isDirectory() && current !== join(destination, path),
        "Preserve an untracked or ignored destination path",
      );
    }
  }
}

// Call under the project writer lock with a freshly selected owning board. Only paths
// supplied again by the operator may be opened, never ones read from the event log.
export function land(board, input) {
  const record = board.history.at(-1);
  check(
    text(input.approvalKey) && input.approvalKey === record?.key,
    "Need latest landing approval",
  );
  const { key, reason, ...approved } = JSON.parse(record.payload);
  const before = { ...board, revision: board.revision - 1 };
  check(key === record.key && approved.op === "approve-landing", "Missing landing approval");
  check(
    text(reason) && same(approved, landingRequest(before, input)),
    "Landing differs from approval",
  );
  const { commit, expectedHead, expectedBranch, id, attempt, approvalKey } = input;
  const destination = root(input.integrationRepo);
  check(destination === input.integrationRepo, "Use the canonical destination root");
  const common = git(destination, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const token = hash(
    JSON.stringify([board.environment, board.project, board.lead, approved.session, approvalKey]),
  );
  const journal = safe(common, "teamlead-landing-" + token);
  const fingerprint = hash(record.payload);
  const result = (outcome, replay) => ({ id, attempt, commit, approvalKey, outcome, replay });
  const observe = (replay) => {
    try {
      inspect(destination, commit, expectedBranch);
      return result("landed", replay);
    } catch {
      return result("unknown", replay);
    }
  };
  const saved = lstatSync(journal, { throwIfNoEntry: false });
  if (saved) {
    check(
      saved.isFile() &&
        saved.size === fingerprint.length &&
        readFileSync(journal, "utf8") === fingerprint,
      "Ambiguous landing record. Inspect before continuing.",
    );
    return observe(true);
  }
  const plan = preflight(board, input);
  const worker = plan.workerRepo;
  check(
    worker === input.workerRepo && plan.integrationRepo === destination,
    "Checkout root changed",
  );
  check(plan.fastForward, plan.next);
  const task = board.tasks.find((t) => t.id === id);
  const changed = checkScope(worker, expectedHead, commit, task.assignment.writePaths);
  checkUntracked(destination, changed);
  importObjects(worker, destination, common, expectedHead, commit);
  const ref = "refs/heads/" + expectedBranch;
  inspect(worker, commit);
  inspect(destination, expectedHead, expectedBranch);
  checkUntracked(destination, changed);
  // Single use, even across a crash or a subsequent manual rewind. A retry observes
  // the exact result only. It must never reapply a partial checkout or roll it back.
  writeFileSync(journal, fingerprint, { flag: "wx", mode: 0o600, flush: true });
  try {
    git(destination, ["update-index", "--refresh"]);
    checkUntracked(destination, changed);
    git(destination, ["read-tree", "-m", "-u", expectedHead, commit]);
    git(destination, ["diff-index", "--cached", "--quiet", commit, "--"]);
    git(destination, ["diff-files", "--no-ext-diff", "--quiet", "--"]);
    check(git(destination, ["symbolic-ref", "--no-recurse", "HEAD"]) === ref, "Branch changed");
    git(destination, [
      "update-ref",
      "--no-deref",
      "-m",
      "TeamLead local landing",
      ref,
      commit,
      expectedHead,
    ]);
  } catch {
    return result("unknown", false);
  }
  return observe(false);
}
