import { runSummary } from "./run-status.mjs";
import { evaluationCounts } from "./evaluation.mjs";
import fs from "node:fs";
import { dirname, join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { recoveryView } from "./controls.mjs";
import { formatUpdate, stopUnconfirmed } from "./updates.mjs";
import { recoveryOptions } from "./supervision.mjs";
import { selectBoard, sessions } from "./sessions.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
export const command = (dir) => "node " + quote(join(dir, "tl.mjs")) + " recover";
export const guard = (dir) =>
  "Only in T3 with .teamlead/v2/board.json or .teamlead/v2/sessions.json at this Git root, before responding to a new turn, completion, restart or compaction, use teamlead_recover if available or run " +
  command(dir) +
  " in the project root. Only a matching lead gets recovery instructions. Follow them. Check only once per turn. Empty or inactive means normal chat. Keep inactive checks silent. Never start a team from this check. Delegated workers keep their assigned role.";

export function validBoard(s) {
  return (
    s?.version === 2 &&
    ["open", "pause", "halt"].includes(s.phase) &&
    Number.isSafeInteger(s.revision) &&
    s.revision > 0 &&
    typeof s.project === "string" &&
    s.project.length > 0 &&
    typeof s.environment === "string" &&
    s.environment.length > 0
  );
}

// Never inject project prose or run code from the workspace in a global hook.
export function restore(s, thread, dir = here, options) {
  if (!thread || s?.lead !== thread || s.phase === "closed") return "";
  if (!validBoard(s))
    return "TeamLead V2 board cannot be verified. Suspend scheduling and report the recovery error.";
  const evaluations = evaluationCounts(s);
  const run = runSummary(s);
  const view = recoveryView(s, undefined, options);
  const { pending, recovery } = view.report;
  const { overdue, stalled, waiting, unknown } = recovery.counts;
  const unidentified = pending.filter((item) => !item.taskId).length;
  const failed = pending.filter((item) => item.cancellation?.status === "failed").length;
  return [
    "TeamLead V2 recovery. You are the existing integrating lead. Phase " +
      s.phase +
      ", revision " +
      s.revision +
      ".",
    "Load " +
      quote(join(dir, "SKILL.md")) +
      " and run node " +
      quote(join(dir, "tl.mjs")) +
      " startup before work. Use controls for unresolved native identities.",
    "Verify the current T3 environment, project and thread against the board. On any mismatch stop and report it.",
    "Reconcile saved reservations and native IDs with stock T3 first. Treat completion wakes as observations. Preserve the recorded proposal decision. Never redispatch an uncertain attempt or infer approval.",
    ...(run.protocol ? [`Inspect morning for decisions and unchanged scope. Continuations: ${run.continuations.pending} pending, ${run.continuations.unavailable} unavailable. Owner deferrals pending: ${run.deferrals.pending}. Outstanding merge claims: ${run.mergeClaims.length}. Reconcile before any new host action.`] : []),
    ...(evaluations.pending || evaluations.unavailable
      ? [`Review evaluations: ${evaluations.pending} pending, ${evaluations.unavailable} unavailable. Inspect integration and ready before any retry.`]
      : []),
    ...(pending.length
      ? [
          pending.length +
            " unresolved native tasks or reservations, " +
            unidentified +
            " without task IDs, " +
            failed +
            " cancellation failures.",
          `${overdue} overdue, ${stalled} stalled, ${waiting} waiting, ${unknown} unknown. Time alone never proves failure or completion.`,
          ...(recovery.waitingAttempts.length
            ? [`${recovery.waitingAttempts.length} waiting at attempt level. Verify pending questions against the open runs in T3.`]
            : []),
          "Compare saved native signals with each attempt and follow-up for missed wakes. Record matching terminal evidence with reconcile. Do not poll or retry from silence.",
        ]
      : []),
    ...(s.phase === "halt"
      ? [
          stopUnconfirmed(s, view.report)
            ? "Halt acknowledged, still stopping. Track each task_cancel separately. A request is not confirmation."
            : "Halt acknowledged. No outstanding assignments.",
        ]
      : []),
    s.phase === "open"
      ? "Continue only previously authorized work. Claim launch once immediately before delegation."
      : "Scheduling is suspended until explicit owner resume. Preserve this restriction.",
    "For chat, explain the saved update in plain English after verifying it. " + formatUpdate(s, view),
  ].join(" ");
}

function checkoutRoot(cwd) {
  let root = fs.realpathSync(cwd);
  for (;;) {
    const git = fs.lstatSync(join(root, ".git"), { throwIfNoEntry: false });
    if (git) {
      if (!git.isDirectory()) return;
      break;
    }
    if (dirname(root) === root) return;
    root = dirname(root);
  }
  return root;
}

export function readBoard(cwd, thread, id) {
  const root = checkoutRoot(cwd);
  if (root) return selectBoard(root, thread, id, false);
}

// Use only the primary checkout's local registry. Never run Git or follow a
// workspace-supplied gitdir to discover a scheduler in a hook or stock tool.
export function restoreAt(cwd, thread, id) {
  if (!thread) return "";
  const root = checkoutRoot(cwd);
  if (!root) return "";
  const board = selectBoard(root, thread, id, false);
  const project = { root, common: join(root, ".git") };
  return restore(board, thread, here, recoveryOptions(project, board));
}

function hasActiveBoard(cwd) {
  const root = checkoutRoot(cwd);
  if (root) for (const { state } of sessions(root)) if (state.phase !== "closed") return true;
  return false;
}

export function hook(input, env = process.env) {
  const name = input.hook_event_name;
  if (
    !["SessionStart", "UserPromptSubmit"].includes(name) ||
    input.agent_id ||
    input.agent_type ||
    typeof input.cwd !== "string" ||
    !isAbsolute(input.cwd)
  )
    return {};
  try {
    // Codex multiplexes unrelated threads. Only a tool shell has the actual T3 ID.
    const thread = env.TEAMLEAD_HOOK === "claude" && env.T3CODE_THREAD_ID;
    const context = thread
      ? restoreAt(input.cwd, thread)
      : hasActiveBoard(input.cwd) && guard(here);
    return context
      ? { hookSpecificOutput: { hookEventName: name, additionalContext: context } }
      : {};
  } catch (error) {
    if (error.code === "ENOENT") return {};
    return {
      systemMessage: "TeamLead V2 could not read the board. Verify it before continuing team work.",
    };
  }
}
