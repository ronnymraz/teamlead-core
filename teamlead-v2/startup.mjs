import { runSummary } from "./run-status.mjs";
import { configuredWorkflow } from "./workflow.mjs";
import { evaluationCounts } from "./evaluation.mjs";
import { readFileSync } from "node:fs";
import { budgetFields, occupancy } from "./budget.mjs";
import { controlStatus } from "./controls.mjs";
import { requireThat as check } from "./files.mjs";
import { checkout } from "./reports.mjs";
import { recoveryOptions } from "./supervision.mjs";

// Keep the instructions used for replay and the instructions a lead reads in one file.
export const topics = {
  plan: ["Session identity", "Follow the owner's workflow", "Choose the review workflow",
    "Propose the team", "Proposal events", "Continue approved work"],
  dispatch: ["Dispatch events", "Run independent work in parallel", "Launch procedure", "Worker progress"],
  recovery: ["Session identity", "Evaluate every review", "Questions and controls", "Worker progress", "Evidence and permissions"],
  remote: ["Remote assignments", "Linked hosts and Grok Build"],
  review: ["Independent review and integration", "Evaluate every review", "Review standard", "Review verdicts", "Status"],
  correction: ["Evidence and permissions", "Evaluate every review", "Decide whether another correction is worthwhile",
    "Review priorities", "Correction procedure", "Corrections"],
  memory: ["Project learning", "Memory edits", "Session reports"],
  delivery: ["Evidence and permissions", "Integration procedure", "Integration checks",
    "Delivery", "Local fast-forward", "Before assigning work and delivering it"],
  retirement: ["Worktree retirement"],
  updates: ["Write updates for the person following the work", "Chat, dashboard and MCP summaries"],
};

export function guide(topic) {
  check(Object.hasOwn(topics, topic), "Use guide " + Object.keys(topics).join(", "));
  const source = readFileSync(new URL("./EVENTS.md", import.meta.url), "utf8");
  const sections = new Map();
  for (const part of source.split(/(?=^#{2,3} )/m)) {
    const heading = /^#{2,3} (.+)$/m.exec(part)?.[1];
    if (!heading) continue;
    check(!sections.has(heading), "Duplicate guide section " + heading);
    sections.set(heading, part.trim());
  }
  return topics[topic].map((key) => {
    check(sections.has(key), "Missing guide section " + key);
    return sections.get(key);
  }).join("\n\n");
}

function identity(state) {
  const { environment, project, lead, revision, phase } = state;
  return { environment, project, lead, session: state.history[0].at, revision, phase };
}

// Never include task descriptions, questions, run IDs, event payloads or historical
// notes here. A compact signal tells the lead when to inspect the full controls.
export function startup(p, state) {
  const git = checkout(p.root);
  if (!state) return { git, board: null, correctionLimit: "unlimited", workflow: configuredWorkflow(p.root) };
  const { proposal, tasks, cap } = state;
  const { pending, recovery } = controlStatus(state, recoveryOptions(p, state));
  const unresolved = pending.length;
  const run = runSummary(state);
  return {
    git,
    board: identity(state),
    proposal: proposal ? { key: proposal.key, status: proposal.status } : null,
    tasks: tasks.length,
    occupied: occupancy(state),
    cap,
    correctionLimit: state.teamLimit ?? state.limit,
    ...budgetFields(state, Date.now()),
    ...(run.protocol && {
      protocol: run.protocol, unattended: run.unattended, usage: { policy: run.usage?.policy },
      deliveryMode: run.deliveryMode.mode ?? run.selectedDeliveryMode, deliveryStatus: run.deliveryMode.status,
      pendingDeferrals: run.deferrals.pending, pendingContinuations: run.continuations.pending,
      pendingMerges: run.mergeClaims.length,
    }),
    ...(state.evaluationPolicy && { evaluations: evaluationCounts(state) }),
    unresolved,
    recovery: recovery.counts,
    ...(unresolved ? { inspect: "Run tlv2 controls and reconcile before scheduling." } : {}),
  };
}

export function inspect(state, args) {
  if (!args.length) return state;
  check(state, "No matching team");
  if (args[0] === "proposal" && args.length === 1)
    return { ...identity(state), proposal: state.proposal ?? null };
  check(args[0] === "task" && args.length === 2, "Use show [proposal | task ID]");
  const task = state.tasks.find((t) => t.id === args[1]);
  check(task, "Unknown task");
  return { ...identity(state), task };
}

// A long line can be a complete serialized review. Bound the text itself rather
// than counting lines, and never split a Unicode code point at a page boundary.
export function excerpt({ path, revision, content }, offset = "0") {
  check(content !== null, "Memory note not found");
  const start = Number(offset);
  check(/^(0|[1-9]\d*)$/.test(offset) && start <= content.length &&
    !/[\uDC00-\uDFFF]/.test(content.charAt(start)), "Invalid excerpt offset");
  let end = Math.min(start + 1600, content.length);
  if (/[\uDC00-\uDFFF]/.test(content.charAt(end))) end--;
  return { path, revision, text: content.slice(start, end), next: end < content.length ? end : null };
}
