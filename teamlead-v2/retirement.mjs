import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { requestId } from "./controls.mjs";
import { planIncrements } from "./increments.mjs";
import { approvedTask } from "./proposal.mjs";
import { workflowOf } from "./workflow.mjs";
import { deliveryReport } from "./delivery.mjs";
import { atomic, hash, privateText, requireThat as check, safe } from "./files.mjs";
import { independentReview, integrationStatus } from "./integration.mjs";
import { inspectWorkspace, validateCheckouts } from "./retirement-git.mjs";
import { bindingId, projectBoards } from "./sessions.mjs";

const text = (s) => typeof s === "string" && !!s.trim();
const taskFor = (board, id) => board.tasks.find((t) => t.id === id);
const sessionOf = (board) => board.history[0].at;

// Display this request for opt-in. The owning lead submits it alone with key and
// reason. Each checkout is {primary, worker, branch, head, finalBranch, finalHead}.
// The dispatch repository comes first. Never infer ownership from a branch prefix.
export function retirementRequest(board, { id, attempt, commit, checkouts }) {
  const task = taskFor(board, id);
  const a = task?.attempts.at(-1);
  const { environment, project, lead, proposal } = board;
  const status = integrationStatus(board, id);
  check(
    status.ready &&
      status.localAccepted &&
      status.attempt === attempt &&
      status.commit === commit &&
      !status.objections.length,
    "Need current accepted and reviewed delivery",
  );
  check(
    proposal?.status === "approved" &&
      proposal.digest === hash(JSON.stringify(proposal.tasks)) &&
      same(
        task.assignment,
        proposal.tasks.find((t) => t.id === id),
      ) &&
      task.assignment.role === "implementation" &&
      task.assignment.host === environment &&
      a.host === environment &&
      !a.remoteChild &&
      a.childThreadId !== lead &&
      [a.launch, a.clientRequestId, a.childThreadId, a.taskId, a.runId, a.branch].every(text) &&
      a.clientRequestId === requestId(board, attempt) &&
      same(a.target, task.assignment.target) &&
      a.driverKind === task.assignment.driverKind &&
      !task.question &&
      !a.question &&
      a.base === task.assignment.base &&
      [a, ...(a.followups ?? [])].every(
        (r) => text(r.runId) && text(r.taskId) && r.outcome?.status === "completed",
      ),
    "Need a local, completed, isolated launch with an approved assignment",
  );
  const assignment = approvedTask(board, task);
  const increment = planIncrements(board).tasks.find((item) => item.id === id);
  const requiresMerge = workflowOf(assignment) === "pull-request" || task.increment?.pr;
  check(increment && (requiresMerge
    ? increment.status === "merged"
    : ["integrated", "published", "merged"].includes(increment.status)),
    "Need verified delivery of the entire group and any recorded PR");
  for (const other of board.tasks) {
    if (!other.deps.includes(id)) continue;
    check(
      other.assignment?.role === "review"
        ? task.reviews.some(
            (r) => r.reviewerAttempt === other.attempts.at(-1)?.key && independentReview(board, r),
          )
        : other.state === "accepted" && !other.stale && !other.hold && other.pins[id] === commit,
      "Review or dependent work pending",
    );
  }
  validateCheckouts(checkouts);
  const [first] = checkouts;
  const { snapshot, integrated } = deliveryReport({ tasks: [task] }).tasks[0];
  const worker = snapshot?.worker;
  const final = snapshot?.integration;
  check(
    integrated === true &&
      text(task.delivery.key) &&
      first.primary === task.assignment.repository &&
      first.finalBranch === task.assignment.branch &&
      worker?.repo === first.worker &&
      worker.branch === first.branch &&
      a.branch === first.branch &&
      first.head === commit &&
      worker.head === commit &&
      worker.clean === true &&
      final.repo === first.primary &&
      final.branch === first.finalBranch &&
      final.commit === first.finalHead &&
      final.head === first.finalHead &&
      final.clean === true,
    "Need exact worker and primary refs with verified ancestry",
  );
  return {
    op: "approve-retirement",
    environment,
    project,
    lead,
    session: sessionOf(board),
    rev: board.revision,
    id,
    attempt,
    commit,
    deliveryKey: task.delivery.key,
    childThreadId: a.childThreadId,
    checkouts: structuredClone(checkouts),
  };
}

// Event reducer, after the normal revision, owner, session and replay checks.
export function approveRetirement(board, event) {
  const { key, reason, ...request } = event;
  check(
    text(key) && text(reason) && same(request, retirementRequest(board, event)),
    "Require owner approval of this exact retirement",
  );
  const task = taskFor(board, event.id);
  task.retirement = {
    id: event.id,
    attempt: event.attempt,
    commit: event.commit,
    approvalKey: key,
    status: "authorized",
    reason,
  };
}

// Default receipt is the {path, revision} returned by memory digest after approval.
// Require a fresh, bound digest. Appended observations cannot supply missing facts.
export function verifyRetirementMemory(project, board, input) {
  const { path, revision } = input.memory ?? {};
  check(typeof path === "string" && /^sessions\/[\w. -]+\.md$/.test(path), "Need a session digest");
  const file = safe(project.root, ".teamlead/memory/" + path);
  const stat = lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024, "Unsafe session digest");
  const body = readFileSync(file, "utf8");
  const parts = body.split(/<!-- \/?tl:digest -->/);
  check(
    hash(body) === revision &&
      parts.length === 3 &&
      body.indexOf("<!-- tl:digest -->") >= 0 &&
      body.indexOf("<!-- /tl:digest -->") > body.indexOf("<!-- tl:digest -->"),
    "Memory receipt changed or ambiguous",
  );
  const lines = parts[1].split("\n");
  const c = input.checkouts[0];
  const capture = taskFor(board, input.id).delivery.snapshot.capturedAt;
  const expected = [
    ["Binding: ", bindingId(board)],
    ["Session: ", sessionOf(board)],
    ["Board: ", "open at revision " + board.revision],
    ["Git HEAD: ", c.finalHead],
  ];
  for (const [prefix, value] of expected)
    check(
      same(
        lines.filter((line) => line.startsWith(prefix)),
        [prefix + value],
      ),
      "Memory belongs to a different session, revision or HEAD",
    );
  const rows = lines.filter((line) => line.startsWith("- " + input.id + " ("));
  return (
    rows.length === 1 &&
    rows[0].startsWith(
      "- " +
        input.id +
        " (accepted) " +
        input.commit +
        " / checkout " +
        c.primary +
        " / " +
        c.finalBranch +
        " @ " +
        c.finalHead +
        " / worker ancestry verified / captured " +
        capture +
        " / destination ",
    )
  );
}

function ownership(project, board, task, checkouts) {
  const a = task.attempts.at(-1);
  const peers = projectBoards(project.root);
  const own = peers.find((b) => bindingId(b) === bindingId(board));
  check(same(own, board), "Board changed or missing");
  for (const c of checkouts.slice(1)) peers.push(...projectBoards(c.primary));
  const ids = new Set([a, ...(a.followups ?? [])].map((r) => r.taskId));
  for (const b of peers) {
    check(b.lead !== a.childThreadId, "Child owns a session");
    for (const t of b.tasks) {
      const current = b === own && t.id === task.id;
      const attempts = current ? t.attempts.slice(0, -1) : t.attempts;
      check(
        !attempts.some(
          (run) =>
            run.childThreadId === a.childThreadId ||
            [run, ...(run.followups ?? [])].some((r) => ids.has(r.taskId)) ||
            checkouts.some((c) => run.branch === c.branch),
        ) &&
          (current ||
            !checkouts.some((c) =>
              [t.delivery?.snapshot?.worker?.repo, t.assignment?.repository].includes(c.worker),
            )),
        "Shared worker or conflicting task",
      );
    }
  }
}

// Normalized, freshly observed T3 evidence, supplied by the owning lead. Require
// the complete, exclusive workspace inventory, not a filtered branch listing.
// A missing capability (including branch preservation) never permits a fallback.
function idle(board, task, input) {
  const a = task.attempts.at(-1);
  const latest = a.followups?.at(-1) ?? a;
  const live = input.live;
  const observed = Date.parse(live?.observedAt);
  const age = Date.now() - observed;
  check(
    age >= 0 &&
      age <= 60000 &&
      new Date(observed).toISOString() === live.observedAt &&
      observed >= Date.parse(board.history.at(-1).at),
    "Need fresh T3 evidence after approval",
  );
  check(
    same(live, {
      observedAt: live.observedAt,
      environment: board.environment,
      project: board.project,
      childThreadId: a.childThreadId,
      taskId: latest.taskId,
      runId: latest.runId,
      isolation: "worktree",
      complete: true,
      checkouts: input.checkouts,
      status: "completed",
      active: false,
      queued: false,
      hasPendingChildRuns: false,
      hasPendingQuestion: false,
      pendingReview: false,
      otherUsers: false,
      locked: false,
      preservesBranches: true,
      nonForce: true,
    }),
    "Shared, remote, busy or incomplete T3 workspace evidence",
  );
}

function auditFile(project, board, input) {
  check(
    project.common === join(project.root, ".git") && lstatSync(project.common).isDirectory(),
    "Use the primary project",
  );
  const token = hash(JSON.stringify([bindingId(board), sessionOf(board), input.id, input.attempt]));
  return safe(project.common, "teamlead-retirement-" + token);
}

// Last durable observation only. Never opens recorded worker paths or issues an action.
export function retirementAudit(project, board, { id, attempt }) {
  const body = privateText(auditFile(project, board, { id, attempt }));
  if (body === null) return null;
  const { fingerprint, identities, memory, ...receipt } = JSON.parse(body);
  const approval = board.history.find((row) => row.key === receipt.approvalKey);
  check(
    approval &&
      hash(approval.payload) === fingerprint &&
      receipt.id === id &&
      receipt.attempt === attempt &&
      ["pending", "retained", "removed"].includes(receipt.status),
    "Conflicting retirement claim",
  );
  return receipt;
}

const reasonFor = (error, stage) =>
  error.code || error instanceof SyntaxError || error instanceof TypeError ? stage : error.message;

// Call under the project writer lock with the current owning board. Supply fresh
// {id,attempt,commit,approvalKey,checkouts,memory,live}. The caller must enforce
// T3 thread === board.lead. Optional trusted synchronous verifyMemory(p,board,input)
// must reread durable evidence and return true. Never accept a JSON success flag.
//
// Only preview:false can issue action. Relay that one action to t3_thread_organize
// immediately, or supply a synchronous settle(action) adapter. Never retry it.
// Call again with the same pins to observe the result. The private claim survives
// a lost reply. The returned status can be projected separately on task.retirement.
export function retirement(
  project,
  board,
  input,
  { preview = true, verifyMemory = verifyRetirementMemory, settle } = {},
) {
  const { id, attempt, commit, approvalKey, checkouts } = input;
  const result = (status, reason, extra) => ({
    id,
    attempt,
    commit,
    approvalKey,
    status,
    reason,
    ...extra,
  });
  let stage = "Missing or inconsistent authorization";
  try {
    const task = taskFor(board, id);
    const record = board.history.find((h) => h.key === approvalKey);
    const auth = task?.retirement;
    check(
      text(approvalKey) &&
        auth?.approvalKey === approvalKey &&
        record &&
        auth.id === id &&
        auth.attempt === attempt &&
        auth.commit === commit,
      "Need task-scoped owner approval",
    );
    const { key, reason, ...approved } = JSON.parse(record.payload);
    check(
      key === approvalKey &&
        text(reason) &&
        approved.rev === board.history.indexOf(record) &&
        approved.op === "approve-retirement" &&
        approved.environment === board.environment &&
        approved.project === board.project &&
        approved.lead === board.lead &&
        approved.session === sessionOf(board) &&
        approved.id === id &&
        approved.attempt === attempt &&
        approved.commit === commit &&
        approved.childThreadId === task.attempts.find((a) => a.key === attempt)?.childThreadId &&
        same(approved.checkouts, checkouts),
      "Retirement differs from approval",
    );
    check(checkouts[0].primary === project.root, "Different primary project");
    const file = auditFile(project, board, input);
    const prior = privateText(file);
    const fingerprint = hash(record.payload);
    const report = (before, claim) => {
      stage = "Cannot verify every path, registration and surviving branch";
      let outcome;
      try {
        const observed = inspectWorkspace(checkouts, { afterClaim: true });
        outcome =
          observed === null
            ? result("removed", "All paths and registrations gone, branches preserved")
            : same(observed, claim.identities) && claim.status === "pending"
              ? result(
                  "pending",
                  "Settlement does not prove cleanup. Observe again without retrying.",
                )
              : result("retained", "Workspace changed after settlement. Inspect without retrying.");
      } catch (error) {
        outcome = result("retained", reasonFor(error, stage));
      }
      if (preview === false && (outcome.status !== claim.status || outcome.reason !== claim.reason))
        atomic(
          file,
          before,
          JSON.stringify({ ...claim, ...outcome, updatedAt: new Date().toISOString() }),
        );
      return outcome;
    };
    if (prior !== null) {
      stage = "Ambiguous retirement journal. Inspect without retrying.";
      const claim = JSON.parse(prior);
      check(
        claim.fingerprint === fingerprint &&
          claim.id === id &&
          claim.attempt === attempt &&
          claim.commit === commit &&
          claim.approvalKey === approvalKey &&
          ["pending", "removed", "retained"].includes(claim.status) &&
          Array.isArray(claim.identities) &&
          claim.identities.length === checkouts.length,
        "Conflicting retirement claim",
      );
      return report(prior, claim);
    }
    // Only a new settlement depends on live eligibility. A recorded claim is
    // observation-only and stays bound to its original approval and exact refs.
    check(
      same(approved, retirementRequest({ ...board, revision: approved.rev }, input)),
      "Retirement differs from approval",
    );
    check(
      auth.status === "authorized" && board.history.at(-1) === record,
      "Renew approval after board changes",
    );
    idle(board, task, input);
    stage = "Cannot verify all linked checkouts and final refs";
    const identities = inspectWorkspace(checkouts);
    check(identities, "Missing workspace before retirement");
    stage = "Cannot establish exclusive ownership";
    ownership(project, board, task, checkouts);
    stage = "Missing or stale memory receipt";
    check(verifyMemory(project, board, input) === true, "Unverified memory receipt");
    if (preview !== false) return result("ready", "Eligible for one T3 settlement", { checkouts });
    stage = "Workspace changed during retirement";
    check(same(identities, inspectWorkspace(checkouts)), "Workspace identity changed");
    ownership(project, board, task, checkouts);
    // The lead holds the memory writer lock. Also detect out-of-band digest edits
    // during the second Git inspection without invoking a custom adapter twice.
    if (verifyMemory === verifyRetirementMemory || !settle)
      check(verifyMemory(project, board, input) === true, "Memory changed");
    idle(board, task, input);
    const claim = {
      ...result("pending", "Settlement claimed. Verify cleanup without retrying."),
      fingerprint,
      identities,
      at: new Date().toISOString(),
      memory: hash(JSON.stringify(input.memory)),
    };
    const body = JSON.stringify(claim);
    stage = "Cannot claim retirement. Inspect the private journal.";
    writeFileSync(file, body, { flag: "wx", mode: 0o600, flush: true });
    const action = {
      action: "settle",
      threadId: approved.childThreadId,
      environmentId: board.environment,
    };
    if (!settle) return result("pending", "Settle once and verify cleanup separately", { action });
    try {
      settle(action);
    } catch {
      // An interrupted native call may have applied. Only observation is safe.
    }
    return report(body, claim);
  } catch (error) {
    return result("retained", reasonFor(error, stage));
  }
}
