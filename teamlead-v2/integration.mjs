import { rotationContext, rotationGuidance } from "./rotation.mjs";
import { protocol, unusedReservation } from "./protocol.mjs";
import { deferredReview, deferralGate } from "./deferral.mjs";
import { continuationGate, continuationSubject, inspectionMismatch, inspectionRecovery } from "./evaluation.mjs";
import { standaloneInspection } from "./progress.mjs";
import { evaluationGate } from "./evaluation.mjs";
import { workflowOf } from "./workflow.mjs";
import { reviewIdentity } from "./grok.mjs";
import { approves, correctionScope, label, openQuestions, outstandingCarry, reviewDisposition } from "./review-policy.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";

const text = (s) => typeof s === "string" && s.trim().length > 0;
const sha = (s) => typeof s === "string" && /^[0-9a-f]{40}$/.test(s);
const last = (t) => t?.attempts?.at(-1);
const thread = (a) => a?.childThreadId ?? a?.remoteChild?.threadId;
const find = (board, id) => board.tasks.find((t) => t.id === id);

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function completed(t) {
  const a = last(t);
  return (
    a?.state === "completed" &&
    sha(t.commit) &&
    a.commit === t.commit &&
    !t.stale &&
    ["accepted", "completed", "blocked"].includes(t.state)
  );
}

function freshDependency(board, t, id, visited = new Set()) {
  const upstream = find(board, id);
  return (
    upstream?.state === "accepted" &&
    completed(upstream) &&
    !upstream.hold &&
    !inspectionMismatch(board, upstream) &&
    t.pins[id] === upstream.commit &&
    fresh(board, upstream, visited)
  );
}

function fresh(board, t, visited = new Set()) {
  if (visited.has(t)) return true;
  visited.add(t);
  return (
    !t.stale && t.state !== "stale" && t.deps.every((id) => freshDependency(board, t, id, visited))
  );
}

// A change back to an earlier SHA in the same attempt still needs fresh evidence.
function current(t, event) {
  const a = last(t);
  return (
    event.id === t.id &&
    event.attempt === a?.key &&
    event.commit === t.commit &&
    (a?.resultRev == null || event.rev > a.resultRev)
  );
}

export function lastCheck(t) {
  return t.checks.findLast((e) => current(t, e));
}

// Missing, failed and unavailable are different facts. An unavailable check never hides a
// failure, and never lets an earlier pass stand in for the check that could not run.
function checkResult(t, match) {
  const ran = t.checks.findLast(match);
  const absent = t.unavailableChecks?.findLast(match);
  if (ran?.pass === false) return "failed";
  if (absent && !(ran?.rev > absent.rev)) return "unavailable";
  return ran?.pass === true && text(ran.proof) ? "passed" : "missing";
}

export function checkStatus(t) {
  return checkResult(t, (e) => current(t, e));
}

// A review's required check that failed or could not run stays binding on the inspected commit
// until that review records a later pass. Starting the review again does not clear it.
function openCheck(review, commit) {
  const status = checkResult(review, (e) => e.commit === commit);
  return ["failed", "unavailable"].includes(status) ? status : null;
}

export function remainingCorrections(board, t) {
  const count = (n) => (n === "unlimited" ? Infinity : n);
  const cap = Math.min(count(t.allowance ?? board.limit), count(board.teamLimit ?? board.limit));
  return cap === Infinity ? "unlimited" : Math.max(0, cap - t.corrections);
}

function provider(t) {
  const a = last(t);
  const id = a?.target?.providerInstanceId;
  if (
    text(id) &&
    id === t.assignment?.target?.providerInstanceId &&
    text(a.driverKind) &&
    ((text(a.taskId) && text(thread(a))) ||
      (t.assignment.leadIntegration && text(a.lead))) &&
    text(a.result) &&
    Number.isSafeInteger(a.resultRev)
  )
    return { id, driver: reviewIdentity(a.driverKind) };
}

// Bind the verdict to the reserved route and observed child, never to provider claims on review.
// The implementation can be blocked by another reviewer while this one finishes, so the order
// in which two verdicts arrive does not decide whether they can be recorded.
export function boundReview(board, e) {
  const worker = find(board, e.id);
  const review =
    text(e.reviewerAttempt) && board.tasks.find((t) => last(t)?.key === e.reviewerAttempt);
  if (!worker || !review || !text(e.proof)) return false;
  const a = last(worker);
  const b = last(review);
  const author = provider(worker);
  const reviewer = provider(review);
  return !!(
    author &&
    reviewer &&
    worker.assignment.role === "implementation" &&
    (!worker.assignment.leadIntegration || a.lead === board.lead) &&
    review.assignment.role === "review" &&
    review !== worker &&
    review.deps.includes(worker.id) &&
    review.pins[worker.id] === e.commit &&
    (!board.evaluationPolicy ||
      (b.reviewedResult === a.resultRev && !a.identityMismatch && !b.identityMismatch)) &&
    completed(worker) &&
    b.state === "completed" &&
    b.commit === e.commit &&
    review.commit === e.commit &&
    review.state !== "blocked" &&
    !review.hold &&
    lastCheck(review)?.pass !== false &&
    fresh(board, worker) &&
    review.deps.every((id) => id === worker.id || freshDependency(board, review, id)) &&
    current(worker, e) &&
    // An objection to a commit still applies when a later attempt returns that same commit.
    (e.reject === true || b.resultRev > a.resultRev) &&
    e.rev > b.resultRev &&
    e.reviewer === thread(b) &&
    e.reviewer !== board.lead &&
    e.reviewer !== thread(a) &&
    b.taskId !== a.taskId &&
    reviewer.id !== author.id &&
    reviewer.driver !== author.driver
  );
}

// A new verdict needs the driver the owner approved for the review, not only the reserved one.
// Verdicts already on older boards keep their meaning, so this is not part of boundReview.
const approvedDriver = (review) =>
  text(review.assignment?.driverKind) && review.assignment.driverKind === last(review)?.driverKind;

export function approvedReview(board, e) {
  const review = board.tasks.find((t) => last(t)?.key === e.reviewerAttempt);
  return !!review && approvedDriver(review);
}

// Only a consistent approval of a current, locally accepted result can support integration.
// It does not count while a required check of that review failed or could not run, or when an
// evidence request was answered after it.
export function independentReview(board, e) {
  if ((!approves(e) && !deferredReview(board, find(board, e.id), e)) || !boundReview(board, e)) return false;
  const review = board.tasks.find((t) => last(t)?.key === e.reviewerAttempt);
  const answered = find(board, e.id).answers?.some((a) => a.commit === e.commit && a.rev > e.rev);
  return completed(review) && fresh(board, review) && !openCheck(review, e.commit) && !answered;
}

// A reviewer can settle its request with a fresh verdict while its review is current. After a
// later attempt returned the same commit, or while its own check fails, it can only answer.
const canJudge = (board, t, { reviewer, reviewerAttempt }) =>
  boundReview(board, {
    id: t.id,
    attempt: last(t)?.key,
    commit: t.commit,
    rev: Infinity,
    reviewer,
    reviewerAttempt,
    reject: false,
    proof: "pending",
  });

// Another reviewer's approval does not stand in for a required check that failed or could not run.
function withheldReview(board, t) {
  const evaluators = new Set(t.evaluations?.filter((q) => q.commit === t.commit).map((q) => q.task));
  const held = board.tasks
    .filter((r) => (r.assignment?.role === "review" && r.deps.includes(t.id)) || evaluators.has(r.id))
    .map((r) => ({ id: r.id, status: openCheck(r, t.commit) }));
  return held.find((r) => r.status === "failed") ?? held.find((r) => r.status);
}

export function integrationStatus(board, id) {
  const t = find(board, id);
  check(t, "Unknown task");
  const a = last(t);
  const remaining = remainingCorrections(board, t);
  const unresolved = t.reviews.filter((r) => r.reject && !t.resolved?.includes(r.key));
  const objections = unresolved.filter((r) => r.commit === t.commit).map((r) => r.key);
  const priorObjections = unresolved.filter((r) => r.commit !== t.commit).map((r) => r.key);
  const checkEvent = lastCheck(t);
  const checked = checkStatus(t);
  const questions = openQuestions(t);
  const correction = correctionScope(board, t, checked === "failed");
  const evaluation = evaluationGate(board, t);
  const latest = t.reviews.findLast((r) => current(t, r) && text(r.reviewerAttempt));
  const review = latest && independentReview(board, latest) ? latest : null;
  const inspection = standaloneInspection(board, t);
  const localAccepted = t.state === "accepted" && completed(t) && fresh(board, t) && !inspectionMismatch(board, t);
  const asked =
    t.assignment?.role === "review" &&
    t.deps
      .map((id) => find(board, id))
      .flatMap((target) => (target ? openQuestions(target).map((q) => ({ target, q })) : []))
      .find(({ q }) => q.reviewer === thread(a));
  const result = (action, next) => ({
    id,
    attempt: a?.key ?? null,
    commit: t.commit ?? null,
    localAccepted,
    ...(t.assignment?.role === "implementation" && { reviewWorkflow: workflowOf(t.assignment) }),
    check: checkEvent?.key ?? null,
    review: review?.key ?? null,
    objections,
    priorObjections,
    ...(t.evaluation && { evaluation: t.evaluation.status }),
    ...(t.carry && { revisit: outstandingCarry(t).map(label) }),
    disposition: reviewDisposition(t, { approved: !!review, checkStatus: checked }),
    remaining,
    ready: action === "preflight",
    action,
    next,
  });
  if (board.phase !== "open")
    return result(
      "stop",
      board.phase === "closed" ? "Session closed." : "Wait for explicit owner resume.",
    );
  if (a && !["completed", "failed", "cancelled"].includes(a.state))
    return result("reconcile", "Reconcile the live attempt before retrying.");
  if (a?.checkoutFailure) return result("stop", "Worker checkout verification failed. Inspect the recorded paths and reassign safely.");
  if (evaluation) return result("evaluate", evaluation);
  if (t.evaluation && t.evaluation.status !== "complete")
    return result("evaluate", "Check the queued evaluation and reconcile its attempt before continuing.");
  if (t.assignment?.role === "evaluation") {
    const q = continuationSubject(board, t)?.continuation ??
      board.tasks.find((other) => other.continuation?.evaluatorAttempt === a?.key && a?.continuationFor)?.continuation ??
      find(board, t.deps[0])?.evaluation;
    if (q?.task !== id) return result("await", "Await a verdict assigned to this evaluator.");
    if (q.status === "complete") return result("recorded", "Evaluation recorded separately from the verdict.");
    if (q.status === "unavailable") return result("unavailable", "Resolve evaluator availability and retry explicitly.");
    return result("dispatch", "Use ready to verify this exact queued evaluation before reserving.");
  }
  if (t.hold)
    return result(
      "assess",
      "Obtain a fresh Gemini assessment of this result and all previous objections.",
    );
  if (protocol(board)) {
    if (a?.reassigned) return result("recorded", "Review reassigned. Inspect the replacement pair.");
    const deferral = deferralGate(board, t);
    if (deferral) return result("clarify", deferral);
    const recovery = inspectionRecovery(board, t);
    if (recovery) return result(recovery.action, recovery.next);
    const reason = continuationGate(board, t);
    if (reason) return result(remaining === 0 && t.state === "blocked" ? "limit" : "evaluate", reason);
    if (a?.interruption) {
      const context = rotationContext(board, t);
      return result(context ? "retry" : "revalidate", rotationGuidance(context));
    }
    if (unusedReservation(a) && a.retry)
      return result("retry", "Reserve the evaluated direction again with any required correction evidence.");
  }
  if (!a && t.assignment?.leadIntegration)
    return result("integration-result", "Record the approved lead integration at the exact clean HEAD.");
  if (!a)
    return result("dispatch", "Confirm approval, dependencies and capacity before reserving.");
  const answerRequest = () =>
    result(
      "clarify",
      "The evidence request is recorded on the implementation. Send the missing evidence to this reviewer and record " +
        (canJudge(board, asked.target, asked.q) ? "a fresh verdict." : "its answer."),
    );
  // The implementation cannot be accepted, and this review cannot restart, until it is answered.
  if (asked && !(fresh(board, t) && completed(t))) return answerRequest();
  if (!fresh(board, t))
    return result(
      "revalidate",
      "Revalidate upstream results and reserve a fresh attempt with current pins.",
    );
  if (!completed(t))
    return result(
      "retry",
      "Reconcile the terminal attempt and change strategy before reserving again.",
    );
  if (correction.blocked)
    return result("clarify", "Resolve disputed or deferred objections. No supported correction is available.");
  if (correction.needed) {
    if (remaining !== "unlimited" && !(remaining > 0))
      return result(
        "limit",
        "Stop corrections. Run triage before requesting more work on any findings. Only seek an extension for a justified correction on this blocked attempt.",
      );
    return result(
      "correct",
      "Reproduce each finding or failed check on this commit first. Dispute findings that do not reproduce. Run triage on confirmed findings. Only fix-now findings qualify for a correction. Recheck and review the changed result.",
    );
  }
  if (correction.disputed.length)
    return result(
      "clarify",
      "The findings did not reproduce. Ask the original reviewer to withdraw them or supply new evidence. Make no correction meanwhile.",
    );
  if (questions.length)
    return result(
      "clarify",
      questions.every((q) => canJudge(board, t, q))
        ? "Obtain the missing evidence from the reviewer and record a fresh verdict. This is not an approval or a rejection. Make no correction or launch for it."
        : "Obtain the missing evidence from the original reviewer and record it with answer. This is not an approval or a rejection. Make no correction or launch for it. Afterward complete the checks, accept the result and obtain a fresh review.",
    );
  if (t.assignment?.role === "review" && !inspection) {
    const recorded = t.deps.some((id) =>
      find(board, id)?.reviews.some(
        (event) => event.reviewerAttempt === a.key && independentReview(board, event),
      ),
    );
    if (asked) return answerRequest();
    const open = openCheck(t, t.commit);
    if (open)
      return result(
        "check",
        "A required check of this review " +
          (open === "failed" ? "failed on this commit. Run it again" : "could not run. Restore it") +
          " and record the result on this review. An approval from it does not count until " +
          (open === "failed" ? "it passes." : "then."),
      );
    // A failed check blocks the review. A later pass does not reopen it without a decision.
    if (t.state === "blocked" && checked === "passed")
      return result(
        "accept",
        "The check of this review passed after a failure. Record local acceptance of this review before relying on its verdict.",
      );
    if (recorded)
      return result("recorded", "The verified verdict is recorded on the implementation.");
    return result(
      "record",
      approvedDriver(t)
        ? "Record the verdict against the exact implementation attempt."
        : "This older review has no approved driver, so Core refuses a new verdict from it. Propose a new review assignment.",
    );
  }
  if (checked === "unavailable")
    return result(
      "check",
      "A required check could not run. Restore it and record the result. Do not record it as passed or failed.",
    );
  if (checked !== "passed")
    return result("check", "Run the required checks on this exact result and record proof.");
  if (!localAccepted) return result("accept", "Record local acceptance to unlock dependencies.");
  // An inspection unlocks its dependents. It gives no verdict and has no result to integrate.
  if (inspection)
    return result("recorded", "Inspection accepted. It gives no verdict and has no result to integrate.");
  if (!t.assignment || !text(a.driverKind) || !Number.isSafeInteger(a.resultRev))
    return result(
      "revalidate",
      "Reconcile the missing route and result evidence before integration.",
    );
  const withheld = withheldReview(board, t);
  if (withheld)
    return result(
      "review",
      "A required check of review " +
        withheld.id +
        (withheld.status === "failed"
          ? " failed on this commit. An approval does not override it. Reproduce it. If it still fails, record the failed check on the implementation and correct that. If it passes, record the result on that review."
          : " could not run. Restore it and record the result on that review. Until then, do not record it as passed or failed."),
    );
  const workflow = workflowOf(t.assignment);
  // Respect any independent review the owner actually scheduled, even if a
  // later amendment adds it to an implementation using a project workflow.
  const assignedReview = board.tasks.some(
    (r) => r.assignment?.role === "review" && r.deps?.includes(id),
  );
  if (!review && (workflow === "teamlead" || assignedReview))
    return result(
      "review",
      "Obtain a clean review of this SHA from an approved review task that depends on this implementation and uses another provider." +
        (priorObjections.length ? " Ask it to revisit every prior objection." : ""),
    );
  if (outstandingCarry(t).length)
    return result("review", "Revisit each outstanding item explicitly on this result.");
  if (t.increment?.pr)
    return result(
      "preflight",
      "Reconcile the recorded pull request and its exact head before any further action.",
    );
  if (t.assignment.deliveryGroup)
    return result("preflight", "Check the whole delivery group before integrating any member.");
  return result(
    "preflight",
    workflow === "pull-request"
      ? "Run Git preflight, then open the authorized pull request for review. Merge is separate."
      : "Run Git preflight before integration. Verify the resulting commit and capture delivery separately.",
  );
}

export function git(cwd, args, { alternatives, allowOne = false, input, stdin, stdoutFile } = {}) {
  const { status, stdout, error } = spawnSync(
    "git",
    [
      "--no-optional-locks",
      "--no-replace-objects",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "-c",
      "core.hooksPath=" + devNull,
      ...args,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter),
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_GRAFT_FILE: devNull,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALTERNATE_OBJECT_DIRECTORIES: alternatives,
      },
      input,
      stdio: [stdin ?? (input === undefined ? "ignore" : "pipe"), stdoutFile ?? "pipe", "ignore"],
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (!error && allowOne && status === 1) return null;
  check(!error && status === 0, "Cannot verify local Git evidence (" + args[0] + ")");
  return stdoutFile !== undefined ? undefined : stdout.replace(/\n$/, "");
}

export function root(path) {
  const local = (p) => text(p) && isAbsolute(p) && !/[\x00-\x1f]|^[\\/]{2}|:\/\//.test(p);
  try {
    if (local(path) && lstatSync(path).isDirectory()) {
      const repo = realpathSync(path);
      if (
        local(repo) &&
        !lstatSync(join(repo, ".git")).isSymbolicLink() &&
        realpathSync(git(repo, ["rev-parse", "--show-toplevel"])) === repo
      )
        return repo;
    }
  } catch {
    // Keep Git diagnostics and private paths out of reports.
  }
  throw Error("Supply an explicit absolute local checkout root");
}

export function inspect(repo, expected, branch) {
  check(
    git(repo, ["rev-parse", "--verify", "HEAD^{commit}"]) === expected,
    "Checkout HEAD changed",
  );
  if (branch !== undefined) {
    const ref = "refs/heads/" + branch;
    check(
      git(repo, ["symbolic-ref", "-q", "--no-recurse", "HEAD"], { allowOne: true }) === ref,
      "Integration branch changed",
    );
    git(repo, ["check-ref-format", ref]);
    check(
      git(repo, ["symbolic-ref", "-q", ref], { allowOne: true }) === null &&
        !existsSync(
          git(repo, ["rev-parse", "--path-format=absolute", "--git-path", ref + ".lock"]),
        ),
      "Finish pending Git operation or select a direct branch",
    );
  }
  check(git(repo, ["rev-parse", "--is-shallow-repository"]) === "false", "Need complete history");
  const dir = git(repo, ["rev-parse", "--absolute-git-dir"]);
  check(
    ![
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-apply",
      "rebase-merge",
      "sequencer",
      "index.lock",
      "HEAD.lock",
    ].some((name) => existsSync(join(dir, name))),
    "Finish pending Git operation",
  );
  check(
    git(repo, ["config", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process|smudge)$"], {
      allowOne: true,
    }) === null,
    "Cannot safely inspect configured Git filters",
  );
  check(
    git(repo, ["config", "--name-only", "--get-regexp", "^merge\\..*\\.driver$"], {
      allowOne: true,
    }) === null,
    "Cannot simulate a custom merge driver",
  );
  const index = git(repo, ["ls-files", "-v", "--stage", "-z"]);
  check(
    index.split("\0").every((line) => !line || /^H (100644|100755|120000) /.test(line)),
    "Cannot verify hidden changes, conflicts or submodules",
  );
  const changes = git(repo, [
    "status",
    "--porcelain=v1",
    "-z",
    "--no-renames",
    "--untracked-files=normal",
    "--ignore-submodules=all",
  ]);
  const dirty = changes.split("\0").find((line) => line && !line.startsWith("?? .teamlead/"));
  if (dirty)
    throw Error(
      "Dirty checkout. Preserve local changes and recheck " + JSON.stringify(dirty.slice(3)),
    );
}

// Verify a linear rewrite one commit at a time. A matching final tree alone
// cannot rule out extra commits, reordered changes, or an intermediate revert.
function verifyReplay(repo, alternatives, base, source, parent, tip) {
  const range = (from, to) => {
    const log = git(repo, ["rev-list", "--reverse", "--parents", from + ".." + to], { alternatives });
    check(log, "Empty rebase range");
    let previous = from;
    const steps = log.split("\n").map((line) => {
      const [commit, before, ...extra] = line.split(" ");
      check(before === previous && !extra.length, "Need a linear rebase from the pinned parent");
      previous = commit;
      return { commit, before };
    });
    check(previous === to, "Rebase tip changed");
    return steps;
  };
  const expected = range(base, source);
  const actual = range(parent, tip);
  check(expected.length === actual.length, "Rebase length changed");
  for (const [i, step] of expected.entries()) {
    const next = actual[i];
    const tree = git(repo, [
      "merge-tree", "--write-tree", "--no-messages", "--merge-base=" + step.before,
      next.before, step.commit,
    ], { alternatives, allowOne: true });
    check(sha(tree) && tree === git(repo, ["rev-parse", next.commit + "^{tree}"], { alternatives }),
      "Rebased commit differs from the approved change");
  }
}

function simulate(worker, destination, base, commit, head, transfer, member, rebaseTip) {
  // Merge-tree writes objects and can run merge drivers. Give it a fresh repository
  // with only read access through alternates and no checkout configuration.
  const objects = [
    ...new Set(
      [worker, destination].map((repo) =>
        git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]),
      ),
    ),
  ];
  const alternatives = objects.map((path) => JSON.stringify(path)).join(delimiter);
  const scratch = realpathSync(tmpdir());
  for (const repo of [worker, destination]) {
    const path = relative(repo, scratch);
    check(
      isAbsolute(path) || path === ".." || path.startsWith(".." + sep),
      "Use a temporary directory outside both checkouts",
    );
  }
  const temp = mkdtempSync(join(scratch, "tl-preflight-"));
  try {
    git(temp, ["init", "--bare", "--template=", "-q"]);
    const ancestor = (before, after) =>
      git(temp, ["merge-base", "--is-ancestor", before, after], {
        alternatives,
        allowOne: true,
      }) !== null;
    check(
      base !== commit &&
        git(temp, ["rev-parse", "--verify", base + "^{commit}"], { alternatives }) === base &&
        ancestor(base, commit),
      "Worker result must advance the assigned base",
    );
    if (member) {
      check(ancestor(base, member) && member !== base && ancestor(member, commit),
        "PR head must contain the assigned worker result");
    }
    if (ancestor(commit, head)) return { mode: "contained" };
    const shared = ancestor(base, head);
    if (rebaseTip) {
      check(shared, "Rebase requires a shared base");
      verifyReplay(temp, alternatives, base, commit, head, rebaseTip);
    }
    check(
      shared || transfer === true,
      "Destination does not contain the assigned base. Verify a separate transfer explicitly.",
    );
    const tree = git(
      temp,
      [
        "merge-tree",
        "--write-tree",
        "--no-messages",
        ...(shared ? [] : ["--merge-base=" + base]),
        head,
        commit,
      ],
      { alternatives, allowOne: true },
    );
    check(
      tree !== null && sha(tree),
      "Integration conflict. Resolve separately and review the changed result.",
    );
    return {
      mode: shared ? "merge" : "transfer",
      tree,
      fastForward: shared && ancestor(head, commit),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Compare a copy or verified linear replay with the independently simulated tree.
// This neither proves ancestry nor approves the different destination commit.
export function verifyTransfer(worker, integration, { base, expectedHead, kind = "transfer" }, groupHead) {
  const rebase = kind === "rebase";
  check(groupHead === undefined || ((kind === "squash" || rebase) && sha(groupHead)), "Invalid group head");
  check(["transfer", "squash", "rebase"].includes(kind), "Unknown transfer kind");
  check(
    worker && worker.repo !== integration.repo && sha(worker.commit) && sha(integration.commit),
    "Supply a separate worker checkout",
  );
  check(sha(base) && sha(expectedHead), "Pin the transfer base and destination parent");
  for (const { repo } of [worker, integration])
    check(git(repo, ["rev-parse", "--is-shallow-repository"]) === "false", "Need complete history");
  const { repo, commit } = integration;
  if (!rebase) check(
    git(repo, ["rev-list", "--parents", "-n", "1", commit]) === commit + " " + expectedHead,
    "Transfer parent changed",
  );
  const { mode, tree } = simulate(
    worker.repo, repo, base, groupHead ?? worker.commit, expectedHead, true,
    groupHead ? worker.commit : undefined, rebase ? commit : undefined,
  );
  if (kind === "squash" || rebase) {
    check(
      mode === "merge" && integration.commit !== worker.commit &&
        tree !== git(repo, ["rev-parse", expectedHead + "^{tree}"]),
      "Need a distinct squash or rebase of a change with shared history",
    );
  } else check(mode === "transfer", "Need separate transfer history");
  const actualTree = git(repo, ["rev-parse", commit + "^{tree}"]);
  return { kind, base, expectedHead, commit, tree, actualTree, matches: tree === actualTree,
    ...(groupHead ? { groupHead } : {}) };
}

// Ancestry alone would also accept edits made while resolving conflicts.
// Require the exact reviewed PR head and the independently computed merge tree.
export function cleanPrMerge(integration, base, head) {
  const { repo, commit } = integration;
  const parents = git(repo, ["rev-list", "--parents", "-n", "1", commit]).split(" ");
  if (parents.length !== 3 || parents[2] !== head ||
      git(repo, ["rev-parse", "--is-shallow-repository"]) !== "false") return false;
  const { tree } = simulate(repo, repo, base, head, parents[1], false);
  return tree === git(repo, ["rev-parse", commit + "^{tree}"]);
}

// Only explicitly supplied paths are opened. The board and previous deliveries are data.
export function preflight(
  board,
  {
    id,
    attempt,
    commit,
    workerRepo,
    integrationRepo,
    expectedHead,
    expectedBranch,
    transfer = false,
  },
) {
  const status = integrationStatus(board, id);
  check(status.ready, status.next);
  check(
    attempt === status.attempt && sha(commit) && commit === status.commit,
    "Stale worker result",
  );
  check(sha(expectedHead) && text(expectedBranch), "Pin the integration branch and full HEAD");
  const task = find(board, id);
  const workflow = workflowOf(task.assignment);
  const base = last(task).base;
  check(sha(base) && base === task.assignment.base, "Assigned base changed");
  const worker = root(workerRepo);
  const destination = root(integrationRepo);
  check(worker !== destination, "Supply a separate integration checkout");
  const verify = () => {
    inspect(worker, commit);
    inspect(destination, expectedHead, expectedBranch);
  };
  verify();
  const { mode, fastForward = false } = simulate(
    worker,
    destination,
    base,
    commit,
    expectedHead,
    transfer,
  );
  verify();
  return {
    id,
    attempt,
    commit,
    base,
    workerRepo: worker,
    integrationRepo: destination,
    expectedHead,
    expectedBranch,
    mode,
    fastForward,
    integrationCommit: mode === "contained" ? expectedHead : null,
    next: preflightAdvice(workflow, mode, fastForward),
  };
}

function preflightAdvice(workflow, mode, fastForward) {
  if (mode === "contained") return "Verify the integrated result and capture delivery.";
  if (workflow === "pull-request")
    return "Follow the project's pull request process. Verify checks and reviews before merging.";
  if (fastForward)
    return "Obtain explicit landing approval and recheck HEAD. Capture delivery separately.";
  if (workflow === "project")
    return "Verify the exact destination changes and follow the project's review process.";
  return mode === "transfer"
    ? "Separate history. Inspect the transfer, then review and test its distinct integration SHA."
    : "Prepare, check and independently review the exact destination commit before landing.";
}
