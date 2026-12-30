import { active } from "./controls.mjs";

// Missing attempts or malformed outcomes can leave a live task off the pending list.
export function stopUnconfirmed(board, report) {
  return report.pending.length > 0 ||
    board.tasks.some((task) => active(task) || active(task.attempts?.at(-1)));
}

// Use only fixed wording and validated counts. The lead can add context in chat.
// Project prose, worker questions and evidence are private and can contain instructions.
export function formatUpdate(board, { report, attempts }) {
  const lines = [];
  const { counts, waitingAttempts } = report.recovery;
  const pending = report.pending.length;
  const question = [...attempts.values()].some((a) => a.hasPendingQuestion || a.question);
  const tasks = board.tasks.filter((t) => !t.stale && t.state !== "stale");
  const blocked = tasks.filter((t) => t.state === "blocked" || t.hold);

  const revision = Number.isSafeInteger(board.revision) && board.revision > 0
    ? "Revision " + board.revision + "." : "The last update could not be verified.";
  if (board.phase === "closed") return "This session has ended. " + revision;
  if (board.phase === "halt") {
    lines.push(stopUnconfirmed(board, report)
      ? "A stop was requested. The team still needs to confirm that all work has stopped."
      : "Work has stopped.");
  } else if (board.phase === "pause") {
    lines.push(pending
      ? "New work is paused. Earlier work may still be running."
      : "Work is paused.");
  }
  if (board.proposal?.status === "pending") {
    lines.push("The team is waiting for the owner to review the plan.");
  }
  if (question) lines.push("A worker has a question for the team.");

  if (counts.missed) lines.push("The team needs to verify a result.");
  if (board.phase !== "halt" && (counts.unknown || counts.overdue || counts.stalled)) {
    lines.push("The team needs to confirm the latest progress.");
  }
  if (board.phase !== "halt" && !question && (counts.waiting || waitingAttempts.length)) {
    lines.push("The team is waiting for an update.");
  }
  if (board.phase === "open" && counts.active) {
    lines.push(counts.active === 1 ? "One job was last reported active."
      : counts.active + " jobs were last reported active.");
  }
  if (blocked.length) {
    const rejected = blocked.some((t) => t.commit && Array.isArray(t.reviews) && t.reviews.some(
      (r) => r?.commit === t.commit && r.reject === true &&
        !(Array.isArray(t.resolved) && t.resolved.includes(r.key)),
    ));
    if (blocked.some((t) => t.hold)) lines.push("Some work needs another review before it can continue.");
    else if (rejected) lines.push("A reviewer requested changes. That work is on hold.");
    else lines.push("Some work is on hold. The team needs to check why.");
  }
  if (!lines.length) {
    if (board.proposal?.status === "rejected") lines.push("The plan was declined. The team needs to revise it.");
    else if (!board.proposal) lines.push("There is no saved plan for this session.");
    else if (tasks.some((t) => t.state === "failed")) lines.push("A task failed. The team needs to check what went wrong.");
    else if (tasks.some((t) => t.state === "completed")) lines.push("A task finished. The team can check the result.");
    else lines.push("No work is currently listed as running.");
  }
  return [...lines, revision].join(" ");
}
