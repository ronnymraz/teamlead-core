import { active, recoveryView } from "./controls.mjs";
import { formatUpdate } from "./updates.mjs";
import { budgetFields } from "./budget.mjs";
import { deliveryReport } from "./delivery.mjs";
import { bindingId } from "./sessions.mjs";

const decisionOps = new Set([
  "approve",
  "reject",
  "permission",
  "extend",
  "resolve",
  "accept",
  "pause",
  "halt",
  "resume",
  "note",
  "close",
]);
const sha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
// A shortened identifier could point to a different task. Omit it instead.
const identifier = (value) => (typeof value === "string" && value.length <= 512 ? value : null);
const brief = (value, limit = 180) => {
  if (typeof value !== "string") return null;
  const line = value.trim().replace(/\s+/g, " ");
  return line.length > limit ? line.slice(0, limit - 1) + "…" : line;
};

function digestBody(content) {
  const start = "<!-- tl:digest -->",
    end = "<!-- /tl:digest -->";
  if (content.includes(start) || content.includes(end)) {
    const from = content.indexOf(start),
      to = content.indexOf(end);
    if (
      from < 0 ||
      to < from ||
      from !== content.lastIndexOf(start) ||
      to !== content.lastIndexOf(end)
    )
      return "";
    return content.slice(from + start.length, to);
  } else {
    // Older sessions lack markers. Observations are never generated evidence.
    content = content.split(/^## Teamlead observations\b/im, 1)[0];
  }
  return content;
}

function latestDigest(notes, head, board) {
  const candidates = [];
  for (const note of notes) {
    const match = /^sessions\/(\d{4})(-?)(\d{2})\2(\d{2})-([\w. -]+)\.md$/.exec(note.path);
    if (!match || !identifier(note.path)) continue;
    const [, year, , month, day, suffix] = match;
    const date = [year, month, day].join("-");
    const time = Date.parse(date);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) continue;
    // No mtimes in memory reads. Use the session suffix to break same-day ties.
    candidates.push({ key: date + "-" + suffix + "\0" + note.path, note });
  }
  candidates.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  const started = board?.history?.[0]?.at;
  const binding = board && bindingId(board);
  const latest = candidates.find(({ note }) => {
    if (typeof note.content !== "string") return false;
    const body = digestBody(note.content);
    const owner = body.match(/^Binding: (.+)$/m)?.[1];
    const session = body.match(/^Session: (.+)$/m)?.[1];
    if (owner && owner !== binding) return false;
    return !started || session === started;
  })?.note;
  if (!latest) return null;
  const content = digestBody(latest.content);
  const recorded =
    [...content.matchAll(/^Git HEAD: ([a-f0-9]{40})[ \t]*\r?$/gim)].at(-1)?.[1].toLowerCase() ??
    null;
  const session = content.match(/^Session: (\S+)$/m)?.[1];
  const revision = content.match(/^Board: (?:open|pause|halt|closed) at revision (\d+)$/m)?.[1];
  const boardMatches =
    session && revision && board?.history?.[0]?.at
      ? session === board.history[0].at && Number(revision) === board.revision
      : null;
  return {
    path: latest.path,
    revision: identifier(latest.revision),
    head: recorded,
    boardMatches,
    headMatches: recorded && sha(head) ? recorded === head.toLowerCase() : null,
  };
}

function decisions(history) {
  const recent = [];
  for (let i = history.length - 1; i >= 0 && recent.length < 6; i--) {
    let event;
    try {
      event = JSON.parse(history[i].payload);
    } catch {
      continue;
    }
    if (!decisionOps.has(event?.op) || typeof event.reason !== "string") continue;
    recent.push({
      op: event.op,
      ...(event.id && { id: identifier(event.id) }),
      reason: brief(event.reason),
    });
  }
  return recent.reverse();
}

function identity(id, attempt) {
  const { key, state, host, taskId, runId, childThreadId, remoteChild, followups = [] } = attempt;
  const last = followups.at(-1);
  return {
    id: identifier(id),
    attempt: identifier(key),
    recordedState: state,
    host: identifier(host ?? remoteChild?.environmentId),
    taskId: identifier(taskId),
    runId: identifier(runId),
    childThreadId: identifier(childThreadId ?? remoteChild?.threadId),
    ...(last && {
      latestFollowup: { taskId: identifier(last.taskId), runId: identifier(last.runId) },
    }),
  };
}

function summarize(tasks, attempts) {
  const lists = { reconcile: [], blocked: [], unfinished: [], accepted: [] };
  const omitted = {};
  function add(group, item) {
    if (lists[group].length < 10) lists[group].push(item);
    else omitted[group] = (omitted[group] ?? 0) + 1;
  }
  for (const t of tasks) {
    const a = t.attempts?.at(-1);
    if (active(a)) add("reconcile", identity(t.id, a));
    const view = attempts.get(a?.key);
    const question = view ? view.question : t.question;
    const current = (event) =>
      event.attempt === a?.key &&
      event.commit === t.commit &&
      (a?.resultRev == null || event.rev > a.resultRev);
    const check = t.checks?.findLast(current);
    if (t.state === "accepted" && !t.stale && !t.hold && !active(a)) {
      add("accepted", {
        id: identifier(t.id),
        attempt: identifier(a?.key),
        commit: sha(t.commit) ? t.commit : null,
        check: check?.pass ? brief(check.proof) : null,
        reason: brief(t.decisions?.findLast(current)?.reason),
      });
      continue;
    }
    const rejection = t.reviews?.findLast(
      (r) => r.commit === t.commit && r.reject && !t.resolved?.includes(r.key),
    );
    add(t.state === "blocked" || t.hold ? "blocked" : "unfinished", {
      id: identifier(t.id),
      title: brief(t.title, 100),
      recordedState: identifier(t.state),
      ...(a && { attempt: identifier(a.key) }),
      ...(sha(t.commit) && { commit: t.commit }),
      ...(question && { question: brief(question) }),
      ...(view?.questions.length > 1 && {
        questions: view.questions.slice(0, 10).map(({ taskId, runId, question }) => ({
          taskId: identifier(taskId), runId: identifier(runId), question: brief(question),
        })),
        omittedQuestions: Math.max(0, view.questions.length - 10),
      }),
      ...(t.stale && { stale: true }),
      ...(t.hold && { needsAssessment: true }),
      ...(t.assessment?.hold &&
        t.assessment.commit === t.commit && { assessment: brief(t.assessment.proof) }),
      ...(check?.pass === false && { failedCheck: brief(check.proof) }),
      ...(rejection && { rejection: brief(rejection.proof) }),
    });
  }
  return { ...lists, omitted };
}

function progress(board, deliveries) {
  const tasks = board.tasks;
  const accepted = tasks.filter(
    (t) => t.state === "accepted" && !t.stale && !t.hold && !active(t.attempts?.at(-1)),
  ).length;
  const delivery = { captured: 0, integrated: 0, transferred: 0, pushed: 0, installed: 0, running: 0 };
  for (const row of deliveries) {
    if (!row.snapshot) continue;
    delivery.captured++;
    for (const key of ["integrated", "transferred", "pushed", "installed", "running"])
      if (row[key] === true) delivery[key]++;
  }
  return {
    total: tasks.length,
    planned: tasks.filter((t) => t.state === "planned").length,
    active: tasks.filter((t) => active(t.attempts?.at(-1))).length,
    failed: tasks.filter((t) => t.state === "failed").length,
    cancelled: tasks.filter((t) => t.state === "cancelled").length,
    accepted,
    completed: tasks.filter((t) => t.state === "completed" && !t.stale && !t.hold).length,
    blocked: tasks.filter((t) => t.state === "blocked" || t.hold).length,
    stale: tasks.filter((t) => t.stale || t.state === "stale").length,
    delivery,
  };
}

function recoverySummary(recovery, availability) {
  const { runs, waitingAttempts } = recovery;
  const ready = availability?.ready ?? [];
  const blocked = availability?.blocked ?? [];
  return {
    ...recovery,
    waitingAttempts: waitingAttempts.slice(0, 10).map(({ id, attempt }) => ({
      id: identifier(id),
      attempt: identifier(attempt),
    })),
    runs: runs.slice(0, 10).map((row) => ({
      ...row,
      id: identifier(row.id),
      attempt: identifier(row.attempt),
      host: identifier(row.host),
      taskId: identifier(row.taskId),
      runId: identifier(row.runId),
      childThreadId: identifier(row.childThreadId),
      ...(row.cancellation && { cancellation: identifier(row.cancellation) }),
    })),
    eligible: availability ? ready.slice(0, 10).map(identifier) : null,
    blockers: blocked.slice(0, 10).map(({ id, reason }) => ({
      id: identifier(id),
      reason: brief(reason),
    })),
    omitted: {
      runs: Math.max(0, runs.length - 10),
      waitingAttempts: Math.max(0, waitingAttempts.length - 10),
      eligible: Math.max(0, ready.length - 10),
      blockers: Math.max(0, blocked.length - 10),
    },
  };
}

function nextActions({
  board,
  reconcile,
  blocked,
  unfinished,
  accepted,
  omitted,
  latestDigest,
  git,
  recovery,
}) {
  if (!board) return ["No board. Verify current scope with the owner before starting any work."];
  if (!board.lead || !board.project || !board.environment)
    return ["Stop and verify the owner, project and environment on the full board."];
  if (board.phase === "closed")
    return ["Session closed. Treat this handoff as historical context only."];
  if (!board.threadMatches)
    return [
      `Stop here. Return to the owning T3 thread ${board.lead} and verify the project and environment.`,
    ];
  const actions = ["Verify the T3 project and environment against the board."];
  if (board.proposalStatus === "pending")
    actions.push("Wait for the owner to decide the current proposal.");
  if (board.proposalStatus === "rejected")
    actions.push("Propose the remaining queue again before any dispatch.");
  if (board.phase !== "open")
    actions.push("Keep scheduling suspended pending explicit owner resume.");
  if (reconcile.length)
    actions.push(
      "Reconcile each pending run with T3 first. Never poll, retry or infer an outcome from silence.",
    );
  if (recovery.counts.missed)
    actions.push("Verify each missed result against its exact run before recording it.");
  if (recovery.counts.waiting || recovery.waitingAttempts.length || unfinished.some((t) => t.question))
    actions.push("Verify pending questions and child runs in T3.");
  if (recovery.counts.unknown) actions.push("Verify unknown launches, identities and peer status.");
  if (Object.keys(omitted).length || Object.values(recovery.omitted).some(Boolean))
    actions.push("Inspect omitted records with show, controls and ready.");
  if (board.phase === "open" && board.proposalStatus === "approved") {
    if (!recovery.eligible)
      actions.push("Readiness unavailable. Check project boards and run ready.");
    else if (recovery.eligible.length)
      actions.push(
        "Recheck independent candidates with ready and current capacity before any reservation.",
      );
  }
  if (git.dirty) actions.push("Inspect local changes before modifying the checkout.");
  if (latestDigest?.headMatches === false)
    actions.push("Review Git changes since the digest before relying on it.");
  if (latestDigest?.boardMatches === false)
    actions.push(
      "The digest describes a different session or revision. Use the current board for task state.",
    );
  if (blocked.length) actions.push("Review blockers and required assessments with the owner.");
  if (unfinished.some((t) => t.question))
    actions.push("Confirm outstanding questions with the owner.");
  if (unfinished.some((t) => t.stale)) actions.push("Revalidate stale dependencies and results.");
  if (unfinished.some((t) => t.recordedState === "completed"))
    actions.push("Check completed results against their exact commits.");
  if (accepted.length)
    actions.push("Verify accepted commits and integration independently in Git.");
  return actions;
}

export function handoff({
  board,
  notes = [],
  git,
  thread,
  incidentStatus,
  snapshot,
  options,
  availability,
  deliveries = deliveryReport(board).tasks,
}) {
  const canContinue =
    thread && board?.phase === "open" && board.lead === thread && board.proposal?.status === "approved";
  const view = board && recoveryView(board, snapshot, options);
  const report = {
    board: board && {
      lead: identifier(board.lead),
      environment: identifier(board.environment),
      project: identifier(board.project),
      phase: identifier(board.phase),
      revision: Number.isSafeInteger(board.revision) ? board.revision : null,
      goal: brief(board.goal, 300),
      ...(board.proposal && { proposalStatus: board.proposal.status }),
      threadMatches: thread ? thread === board.lead : null,
    },
    git: { head: identifier(git.head), branch: identifier(git.branch), dirty: git.dirty },
    ...(board && {
      update: formatUpdate(board, view),
      ...budgetFields(board, options?.now ?? Date.now()),
      progress: progress(board, deliveries),
      recovery: recoverySummary(view.report.recovery, canContinue ? availability : undefined),
    }),
    latestDigest: latestDigest(notes, git.head, board),
    ...(incidentStatus && {
      incidents: {
        counts: incidentStatus.counts,
        unresolved: incidentStatus.unresolved.map(({ id, coverageStatus }) => ({
          id,
          coverageStatus,
        })),
      },
    }),
    decisions: decisions(board?.history ?? []),
    ...summarize(board?.tasks ?? [], view?.attempts),
  };
  return { ...report, nextActions: nextActions(report) };
}
