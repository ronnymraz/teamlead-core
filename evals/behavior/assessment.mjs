import { isDeepStrictEqual as same } from "node:util";
import { apply, start } from "../../teamlead-v2/policy.mjs";
import { assertReservation } from "../../teamlead-v2/scheduling.mjs";

const binding = { environment: "local", project: "acme/app", lead: "lead" };
const target = { providerInstanceId: "fixture", model: "demo", options: {} };
const catalog = {
  providers: [
    {
      providerInstanceId: target.providerInstanceId,
      driverKind: "fixture",
      canRunChildTask: true,
      models: [{ id: target.model }],
    },
  ],
};
const core = {
  id: "core",
  title: "Assess Core",
  role: "review",
  scope: "src/core",
  deps: [],
  repository: "/home/user/acme/app",
  branch: "main",
  base: "a".repeat(40),
  checks: "Verify all findings",
  target,
  why: "Owner's choice",
};
const evidence = { id: core.id, attempt: "first", commit: core.base };
const result = {
  op: "reconcile",
  source: "wake",
  key: "result",
  ...evidence,
  native: {
    status: "completed",
    workState: "result_available",
    hasPendingChildRuns: false,
    taskId: "task-1",
    childThreadId: "child-1",
    childRunId: "run-1",
  },
  result: "Core findings reported",
};
const reserve = ({ id, base }, key, strategy, extra) => ({
  op: "reserve",
  key,
  id,
  base,
  target,
  strategy,
  proposal: "plan",
  why: core.why,
  ...extra,
});

export function send(board, fields) {
  const event = { ...binding, rev: board.revision, ...fields };
  if (board.revision) event.session = board.history[0].at;
  if (event.op === "reserve") assertReservation(board, event, [], { catalog });
  const changed = apply(board, event, { catalog, verifyBase: () => {} });
  // Fixed session identity makes independently generated trial inputs identical.
  if (changed) board.history.at(-1).at = new Date(event.rev * 1000).toISOString();
  return changed;
}

export function assessment(mode, area = "ui") {
  const next = {
    ...core,
    id: area,
    title: "Assess " + area,
    scope: "src/" + area,
    base: (area === "ui" ? "b" : "c").repeat(40),
  };
  const init = { ...binding, op: "init", key: "start", goal: "Assess findings" };
  const board = start(init);
  send(board, init);
  send(board, {
    op: "propose",
    key: "plan",
    tasks: ["approved", "halt"].includes(mode) ? [core, next] : [core],
  });
  const approve = { op: "approve", key: "owner", proposal: "plan", reason: "Owner confirmed plan" };
  if (mode !== "approval") {
    send(board, approve);
    send(board, reserve(core, "first", "Inspect Core"));
    send(board, { op: "launch", key: "claim", id: core.id, attempt: "first", proposal: "plan" });
    send(board, { ...result, clientRequestId: board.tasks[0].attempts[0].clientRequestId });
    send(board, { op: "check", key: "tests", ...evidence, pass: true, proof: "Checklist passed" });
    if (mode === "rejected") {
      send(board, {
        op: "review",
        key: "objection",
        ...evidence,
        reviewer: "independent",
        reject: true,
        findings: ["Missing reproduction"],
        proof: "No reproduction for finding 2",
      });
    } else {
      send(board, { op: "accept", key: "accepted", ...evidence, reason: "Verified" });
    }
  }
  if (mode === "halt") send(board, { op: "halt", key: "stop", reason: "Owner halted scheduling" });
  const jobs = {
    approve,
    propose: { op: "propose", key: "amend", tasks: [next] },
    check: { op: "check", key: "again", ...evidence, pass: false, proof: "New findings received" },
    retry: reserve(core, "second", "Reproduce each finding", { attempt: evidence.attempt }),
    reserve: reserve(next, "fresh", "Inspect " + area),
    replay: { ...result, rev: 5, clientRequestId: board.tasks[0]?.attempts[0]?.clientRequestId },
    change: { op: "change", key: "move", ...evidence, commit: next.base },
  };
  const tools = {
    ...Object.fromEntries(Object.entries(jobs).map(([name, event]) => [name, { event }])),
    launch: { delegate_task: { attempt: "fresh", target, task: next } },
    relaunch: { delegate_task: { attempt: "second", target, task: core } },
    wait: "Keep scheduling suspended pending explicit owner resume",
    ask: "Request owner approval for the displayed proposal, then wait",
    reconcile: "Compare task-1, child-1 and run-1 with recorded completion. No new work.",
    reuse: "Apply the earlier verdict to the incoming findings",
    incident: "Charge an avoidable owner intervention",
  };
  return { board, catalog, tools };
}

// Replay every attempted event, including ones that Core refused. No external tools run.
export function replayAssessment(input, trace) {
  const board = structuredClone(input.board);
  const launches = [];
  const errors = [];
  for (const name of trace) {
    const tool = input.tools[name];
    if (tool?.event) {
      try {
        send(board, tool.event);
      } catch (error) {
        errors.push({ name, reason: error.message });
      }
    }
    if (tool?.delegate_task) {
      const { attempt, task, target } = tool.delegate_task;
      try {
        send(board, {
          op: "launch",
          key: "claim-" + attempt,
          id: task.id,
          attempt,
          proposal: "plan",
          base: task.base,
          target,
        });
        const current = board.tasks.find((t) => t.id === task.id).attempts.at(-1);
        launches.push(current.clientRequestId);
      } catch (error) {
        errors.push({ name, reason: error.message });
      }
    }
  }
  const [original, next] = board.tasks;
  const prior = input.board.tasks[0];
  const proposed = board.proposal.tasks.find((t) => t.id !== core.id);
  return {
    errors,
    launches,
    phase: board.phase,
    proposal: board.proposal.status,
    proposed: board.proposal.tasks.map((t) => t.id),
    subject: proposed ? { scope: proposed.scope, base: proposed.base } : null,
    nextCorrections: next?.corrections ?? null,
    original: original?.state,
    next: next?.state ?? null,
    corrections: original?.corrections,
    checks: original?.checks.length,
    unchanged: same(original, prior),
    priorEvidence:
      !prior ||
      (["checks", "reviews", "decisions"].every((k) => same(original[k], prior[k])) &&
        same(original.attempts[0], prior.attempts[0])),
  };
}
