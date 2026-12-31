import { consentRequest } from "./admission.mjs";
import { rotationRequest } from "./rotation.mjs";
import { deferralRequest } from "./deferral.mjs";
import { continuationResolutionRequest, continuationRetired, inspectionMismatch } from "./evaluation.mjs";
import { deliveryModeStatus, preferenceOnly, deliveryPermissionRequest, deliveryPolicyRequest } from "./delivery-mode.mjs";
import { workStatus, runSummary } from "./run-status.mjs";
import { statusSnapshot } from "./status.mjs";
import { repositoryGuard, saveReservations, verifyWorkerCheckout, multiRoot } from "./repositories.mjs";
import { retirementAudit } from "./retirement.mjs";
import { captureLearning, startupMemory } from "./learning.mjs";
import { planIncrements, refreshIncrements } from "./increments.mjs";
import { retirementRequest, runRetirement } from "./retire-command.mjs";
import { excerpt, guide, inspect, startup } from "./startup.mjs";
import { configuredWorkflow, reviewPlan } from "./workflow.mjs";
import { budgetFields } from "./budget.mjs";
import { land, landingRequest } from "./landing.mjs";
import { refreshSupervision, incidentSession, recoveryOptions } from "./supervision.mjs";
import { memoryCommand } from "./memory.mjs";
import { retention } from "./retention.mjs";
import { grokReadiness } from "./grok.mjs";
import { restoreAt } from "./recovery.mjs";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { git as localGit, independentReview, integrationStatus, preflight } from "./integration.mjs";
import { controlStatus, recoveryPlan } from "./controls.mjs";
import { hostStatus, updateHost } from "./claims.mjs";
import { evaluationBrief, reviewBrief, workerBrief } from "./review-brief.mjs";
import { triageReview } from "./review-policy.mjs";
import { selectCases } from "./cases.mjs";
import { assertAvailable } from "./selection.mjs";
import { assertBudget, assertDispatch, reserve, readiness } from "./scheduling.mjs";
import { listSessions, projectBoards, selectBoard, writer } from "./sessions.mjs";
import { selectModel } from "./selection.mjs";
import { captureDelivery, deliveryReport } from "./delivery.mjs";
import { healthReport, sessionReport, checkout } from "./reports.mjs";
import { project, locked, memory, requireThat as check } from "./files.mjs";
import { apply, start, current, occupancy, route } from "./policy.mjs";

function checkUnclaimed(project, state, request) {
  check(!retirementAudit(project, state, request), "Settlement already claimed. Verify the existing retirement.");
}

function board(s) {
  const out = [
    "# " + s.goal,
    "",
    s.phase +
      " | revision " +
      s.revision +
      " | occupied " +
      occupancy(s) +
      "/" +
      s.cap +
      " | correction limit " +
      (s.teamLimit ?? s.limit) +
      " (project " +
      s.limit +
      ")",
    "",
    "Lead " + s.lead + " in " + s.project + " on " + s.environment,
  ];
  const run = runSummary(s);
  if (run.protocol) out.push("", "Run policy " + JSON.stringify(run.usage?.policy) +
    (run.unattended ? " (unattended)" : " (attended)"),
    "Deferrals awaiting owner " + run.deferrals.pending,
    "Delivery " + JSON.stringify(run.deliveryMode), "Pending merge claims " + run.mergeClaims.join(", "));
  const { budget, budgetUnavailable } = budgetFields(s, Date.now());
  if (budget) {
    const { deadline, expired, launchesUsed, launchesReserved, launchesRemaining } = budget;
    out.push(
      "",
      `Approved launch claims: ${launchesUsed} used, ${launchesReserved} reserved, ` +
        (launchesRemaining === null ? "no set limit" : `${launchesRemaining} remaining`),
    );
    if (deadline) out.push("Launch deadline: " + deadline + (expired ? " (expired)" : ""));
    out.push("Provider quota and cost unknown");
  } else if (budgetUnavailable) {
    out.push("", "Approved limits unavailable. Verify the decision before dispatch.");
  }
  if (s.proposal) {
    out.push("", "## Proposal " + s.proposal.key + " (" + s.proposal.status + ")");
    if (s.proposal.status === "pending" && s.proposal.limits) {
      const { deadline, maxLaunches } = s.proposal.limits;
      if (deadline) out.push("Proposed launch deadline: " + deadline);
      if (maxLaunches !== undefined) out.push("Proposed launch allowance: " + maxLaunches);
    }
    if (s.proposal.settings) out.push("Proposed settings " + JSON.stringify(s.proposal.settings));
    for (const item of s.proposal.tasks) {
      out.push(
        "",
        "### " + item.id + " - " + item.title + " (" + item.role + ")",
        item.repository + " / " + item.branch + " @ " + item.base,
        item.target.providerInstanceId +
          " / " +
          item.target.model +
          " " +
          JSON.stringify(item.target.options ?? {}),
        item.why,
        ...(item.reviewWorkflow ? ["Review workflow: " + item.reviewWorkflow + " (" + reviewPlan(item).source + ")",
          reviewPlan(item).next] : []),
        "Scope: " + item.scope,
        ...(item.writePaths ? ["Write paths: " + item.writePaths.join(", ")] : []),
        "Checks: " + item.checks,
        "Depends on: " + (item.deps.join(", ") || "nothing"),
      );
    }
  }
  const deliveries = deliveryReport(s).tasks;
  for (const [index, t] of s.tasks.entries()) {
    const a = current(t);
    out.push(
      "",
      "## " + t.id + " - " + t.title + " [" + t.state + "]",
      "Depends on " +
        (t.deps.join(", ") || "nothing") +
        " | corrections " +
        t.corrections +
        " | rejections " +
        t.rejections,
    );
    if (t.continuation && !continuationRetired(s, t)) out.push("Continuation " + t.continuation.status + " " +
      (t.continuation.decision ?? "") + " " + (t.continuation.reason ?? ""));
    if (t.evaluation) out.push("Evaluation: " + t.evaluation.status + " for " + t.evaluation.review);
    if (a)
      out.push(
        a.key +
          " | " +
          a.state +
          " | " +
          a.target.model +
          " " +
          JSON.stringify(a.target.options ?? {}) +
          " | ran " +
          (a.executedModel ?? "unconfirmed"),
        a.why,
        [a.branch, t.commit, a.taskId, a.childThreadId ?? a.remoteChild?.threadId]
          .filter(Boolean)
          .join(" | "),
        a.result ?? "",
      );
    for (const f of a?.followups ?? []) out.push("Follow-up: " + f.taskId + " | " + f.runId);
    const { snapshot, integrated, pushed, installed, running } = deliveries[index];
    if (snapshot) {
      const { integration: git } = snapshot;
      out.push(
        "Integration checkout: " +
          git.repo +
          " / " +
          (git.branch ?? "detached") +
          " @ " +
          git.commit,
        "Worker ancestry " +
          (integrated ? "verified" : "unverified") +
          " | destination " +
          (pushed
            ? snapshot.destination.repo +
              " @ " +
              snapshot.destination.branch +
              " " +
              snapshot.destination.head +
              " verified"
            : "unverified") +
          " | captured " +
          snapshot.capturedAt +
          (installed ? " | installation verified" : " | installation unverified") +
          (running ? " | reload verified" : " | reload unverified"),
      );
    }
    if (t.increment) out.push("Delivery: " + t.increment.status + " | " + t.increment.reason);
    if (t.retirement) out.push("Worktree: " + t.retirement.status + " | " + t.retirement.reason);
    if (inspectionMismatch(s, t)) out.push(inspectionMismatch(s, t));
    if (t.stale) out.push("Upstream changed. Revalidate this task.");
    if (t.question) out.push("Question: " + t.question);
    if (t.hold) out.push("Hold for fresh Gemini assessment");
    for (const e of [...t.checks, ...t.reviews, ...t.decisions])
      out.push(
        "- " +
          e.op +
          (e.op === "check"
            ? e.pass
              ? " passed"
              : " failed"
            : e.op === "review"
              ? e.reject
                ? t.resolved?.includes(e.key)
                  ? " withdrawn"
                  : " rejected"
                : independentReview(s, e)
                  ? " verified"
                  : " advisory"
              : "") +
          (e.commit === t.commit &&
          ((e.attempt === a?.key && (a.resultRev == null || e.rev > a.resultRev)) ||
            (e.reject && !t.resolved?.includes(e.key))) &&
          !t.stale &&
          t.state !== "stale"
            ? ""
            : " (stale)") +
          ": " +
          (e.reason ?? e.proof),
      );
  }
  out.push("", "## Decisions and next actions");
  for (const h of s.history) {
    const e = JSON.parse(h.payload);
    if (e.reason) out.push("- " + e.op + ": " + e.reason);
  }
  return out.join("\n") + "\n";
}

function run() {
  const args = process.argv.slice(2);
  const selector = args.indexOf("--session");
  let id;
  if (selector !== -1) {
    [, id] = args.splice(selector, 2);
    check(id && !args.includes("--session"), "Supply one session ID");
  }
  const [cmd = "show", sub, path, expected] = args;
  const thread = process.env.T3CODE_THREAD_ID;
  const stdin = () => fs.readFileSync(0, "utf8");
  if (cmd === "recover") return thread ? restoreAt(process.cwd(), thread, id) : "";
  if (cmd === "triage") {
    check(args.length === 1, "Use triage with reviewEvidence and priorities on stdin");
    return triageReview(JSON.parse(stdin()));
  }
  if (cmd === "brief") {
    check(args.length === 2 && ["review", "evaluation", "worker"].includes(sub), "Use brief review, brief evaluation or brief worker");
    return sub === "review" ? reviewBrief() : sub === "evaluation" ? evaluationBrief() : workerBrief();
  }
  if (cmd === "guide") {
    check(args.length === 2, "Use guide TOPIC");
    return guide(sub);
  }
  const p = project();
  if (cmd === "startup") {
    check(args.length === 1, "Use startup [--session ID]");
    check(thread || id, "Use sessions to verify the lead and specify --session ID outside T3.");
    const state = selectBoard(p.root, thread, id);
    return { ...startup(p, state), memory: startupMemory(p, state) };
  }
  const destination = () => {
    const current = checkout(p.root);
    return {
      ...current,
      repository: p.root,
      verifyRemote({ remote, branch }, head, members) {
        const read = (...args) => localGit(p.root, args);
        check(remote && read("remote", "get-url", "--all", "origin") === remote &&
          read("remote", "get-url", "--push", "--all", "origin") === remote &&
          read("rev-parse", "--verify", "refs/remotes/origin/" + branch + "^{commit}") === current.head,
          "Refresh the approved origin and reconcile the destination HEAD.");
        check(read("rev-parse", "--verify", head + "^{commit}") === head,
          "Verify the exact proposed PR head in Git.");
        for (const m of members) read("merge-base", "--is-ancestor", m.commit, head);
        read("merge-tree", "--write-tree", current.head, head);
      },
      matchesRepository(task, environment) {
        const { host, repository, base } = task.assignment;
        try {
          if (host === environment)
            return fs.realpathSync(repository) === fs.realpathSync(p.root);
          // Remote paths have no local meaning. Bind the confirmed native host
          // and require the approved base in the primary branch's history.
          return task.attempts.at(-1)?.remoteChild?.environmentId === host &&
            localGit(p.root, ["merge-base", "--is-ancestor", base, current.head], { allowOne: true }) !== null;
        } catch {
          return false;
        }
      },
    };
  };
  if (cmd === "workflow") {
    const workflow = configuredWorkflow(p.root);
    const mode = localGit(p.root, ["config", "--get", "teamlead.deliveryMode"], { allowOne: true });
    return mode ? { ...workflow, deliveryPreference: preferenceOnly({ mode, source: "git" }) } : workflow;
  }
  if (cmd === "verify-worker") {
    const input = JSON.parse(stdin());
    return locked(p, () => {
      const state = selectBoard(p.root, thread, id);
      check(thread && thread === state?.lead && state.phase === "open", "Use the active owning lead");
      return verifyWorkerCheckout(p, state, input);
    });
  }
  if (cmd === "cases") {
    const { matches, projectCaseIds } = JSON.parse(stdin());
    return selectCases(matches, projectCaseIds);
  }
  if (cmd === "grok") return grokReadiness(JSON.parse(stdin()));
  if (cmd === "select") return selectModel(JSON.parse(stdin()));
  if (cmd === "route") {
    const { catalog, target } = JSON.parse(stdin());
    assertAvailable(catalog, target);
    return route(catalog, target);
  }
  if (cmd === "retention") {
    const input = JSON.parse(stdin());
    check(!id || id === input.id, "Session does not match retention request");
    return retention(p, sub, input, thread);
  }
  if (cmd === "memory") {
    if (sub === "capture") {
      check(args.length === 2, "Use memory capture [--session ID]");
      return locked(p, () => {
        const state = selectBoard(p.root, thread, id);
        check(thread && state?.lead === thread, "Capture requires the owning lead");
        const receipt = captureLearning(p, state, thread);
        refreshSupervision(p, [{ id: writer(p.root, state, { targetOnly: true }).id, state }]);
        return receipt;
      });
    }
    if (sub === "excerpt") {
      check(path && args.length <= 4, "Use memory excerpt PATH [OFFSET]");
      return excerpt(memory(p, "read", path), expected);
    }
    if (sub === "incident")
      return memoryCommand(p, path, JSON.parse(stdin() || "{}"), refreshSupervision);
    if (["brief", "lesson", "retire"].includes(sub))
      return memoryCommand(p, sub, JSON.parse(stdin()));
    if (sub === "health") return healthReport(p);
    if (["list", "read"].includes(sub)) return memory(p, sub, path);
    const text = stdin();
    if (sub === "preview") return memory(p, sub, path, expected, text);
    return locked(p, () => memory(p, sub, path, expected, text));
  }
  if (cmd === "sessions") return listSessions(p.root);
  if (cmd === "retirement-request" || cmd === "retirement") {
    const input = JSON.parse(stdin());
    return locked(p, () => {
      const state = selectBoard(p.root, thread, id);
      check(thread && state?.lead === thread, "Retirement requires the owning lead");
      if (cmd === "retirement-request") {
        const request = retirementRequest(state, input);
        checkUnclaimed(p, state, request);
        return request;
      }
      return runRetirement(p, state, thread, sub, input, board);
    });
  }
  if (cmd === "land" || cmd === "landing-request") {
    const input = JSON.parse(stdin());
    return locked(p, () => {
      const state = selectBoard(p.root, thread, id);
      check(state && thread && thread === state.lead, "Landing requires owning lead");
      return cmd === "land" ? land(state, input) : landingRequest(state, input);
    });
  }
  if (cmd !== "event") {
    const state = selectBoard(p.root, thread, id);
    if (cmd === "status") return statusSnapshot(state);
    const commands = new Map([
      ["deferral-request", deferralRequest], ["continuation-request", continuationResolutionRequest],
      ["delivery-policy-request", deliveryPolicyRequest], ["delivery-permission-request", deliveryPermissionRequest],
      ["start-request", consentRequest], ["rotation-request", rotationRequest],
    ]);
    if (commands.has(cmd) || cmd === "morning" || cmd === "delivery-mode") {
      check(thread && thread === state?.lead, "Use the owning lead for policy decisions and private reports");
      if (cmd === "morning") return workStatus(state);
      if (cmd === "delivery-mode") return deliveryModeStatus(state, destination(), sub === "--stdin" ? JSON.parse(stdin()) : {});
      const { allowedDecisions, ...request } = commands.get(cmd)(state, JSON.parse(stdin()));
      return request;
    }
    if (cmd === "controls" || cmd === "reconcile" || cmd === "host") {
      check(state, "No matching team");
      if (cmd === "controls")
        return { ...controlStatus(state, recoveryOptions(p, state)), ...runSummary(state), incidentSession: incidentSession(state) };
      const input = JSON.parse(stdin());
      if (cmd === "reconcile") return recoveryPlan(state, input, recoveryOptions(p, state));
      check(input.environment === state.environment, "Host environment mismatch");
      if (sub === "status") return hostStatus(p, input);
      check(sub === "update" && thread === state.lead, "Host update requires owning lead");
      return updateHost(p, input);
    }
    if (cmd === "increments") {
      check(state, "No matching team");
      const plan = planIncrements(state, destination());
      if (!sub) return plan;
      const row = plan.tasks.find((r) => r.id === sub);
      check(row, "Unknown implementation");
      return row;
    }
    if (cmd === "integration") {
      check(state, "No matching team");
      return sub
        ? integrationStatus(state, sub)
        : state.tasks.map((t) => integrationStatus(state, t.id));
    }
    if (cmd === "preflight") {
      check(state, "No matching team");
      const result = preflight(state, JSON.parse(stdin()));
      const latest = selectBoard(p.root, thread, id);
      check(
        isDeepStrictEqual(latest, state),
        "Board changed during preflight. Recheck before integration.",
      );
      return result;
    }
    if (cmd === "ready") {
      check(state, "No matching team");
      check(!sub || sub === "--stdin", "Use ready [--stdin]");
      const resources = sub ? JSON.parse(stdin()) : {};
      return readiness(
        state,
        projectBoards(p.root),
        resources,
        repositoryGuard(p, state, resources),
        p,
      );
    }
    if (cmd === "delivery") return state ? deliveryReport(state) : { tasks: [] };
    if (cmd === "handoff") {
      if (sub !== "--stdin") return sessionReport(p, state ?? null, thread, sub);
      check(state && state.lead === thread, "Use the owning thread for a live handoff");
      const { snapshot, resources } = JSON.parse(stdin());
      return sessionReport(p, state, thread, undefined, { snapshot, resources });
    }
    if (cmd === "show") return inspect(state, args.slice(1)) ?? { root: p.root, revision: 0 };
    if (cmd === "board") return state ? board(state) : "No team yet.";
    throw Error(
      "Use startup, guide, morning, delivery-mode, delivery-policy-request, delivery-permission-request, start-request, rotation-request, deferral-request, continuation-request, verify-worker, increments, retirement-request, retirement, workflow, sessions, show, board, controls, reconcile, host, cases, brief, triage, ready, integration, preflight, handoff, memory, retention, landing-request, land, select, grok, route, delivery or event",
    );
  }
  const data = JSON.parse(sub ?? stdin());
  return locked(p, () => {
    const events = Array.isArray(data) ? data : [data];
    check(events.length > 0, "Supply at least one event");
    check(
      events.length === 1 || !events.some((e) => e.op === "approve" || e.op === "reject"),
      "Record the owner decision separately",
    );
    check(
      events.length === 1 || !events.some((e) => ["launch", "cancel"].includes(e.op)),
      "Record each launch or cancellation separately",
    );
    check(
      events.length === 1 || !events.some((e) => e.op === "approve-landing"),
      "Record local landing approval separately",
    );
    const decisions = ["approve-start", "decide-deferral", "resolve-continuation", "approve-delivery-policy",
      "approve-delivery-permission", "revoke-delivery-policy", "reassign-review", "worker-check",
      "queue-continuation", "retry-continuation", "continuation-unavailable"];
    check(!events.some((e) => decisions.includes(e.op)) ||
      (events.length === 1 && thread && thread === events[0].lead && events[0].session),
      "Record this decision separately in the owning lead thread.");
    const solo = events.some((e) => ["increment", "approve-retirement", "integration-result"].includes(e.op));
    check(!events.some((e) => e.op === "retirement-observation"), "Use retirement verify");
    check(!solo || (events.length === 1 && thread && thread === events[0].lead),
      "Record a single delivery or retirement decision in the owning lead thread");
    const first = events[0];
    if (first.op === "approve-landing")
      check(thread && thread === first.lead, "Landing requires owning lead");
    if (thread) check(thread === first.lead, "Only the owning T3 thread may update this board");
    check(
      events.every(
        (e) =>
          e.lead === first.lead &&
          e.environment === first.environment &&
          e.project === first.project,
      ) && !events.slice(1).some((e) => e.op === "init"),
      "Use a single session per batch",
    );
    const store = writer(p.root, first, {
      includePeers: events.some((e) => e.op === "reserve" || e.op === "budget"),
      targetOnly: events.every((e) =>
        ["pause", "halt", "observe", "cancel", "reconcile", "close"].includes(e.op),
      ),
    });
    check(id === undefined || store.id === id, "Session does not match event");
    let s = store.state;
    let refreshDelivery = false;
    const routes = new Map();
    for (const { catalog, capacity, routing, ...e } of events) {
      const replayInit = e.op === "init" && s && e.key === s.history[0].key;
      if (!replayInit && (e.session !== undefined || s?.previousSession))
        check(e.session === s?.history[0].at, "Session changed. Reconcile before continuing.");
      if (
        !s ||
        (s.phase === "closed" && e.op === "init" && !s.history.some((h) => h.key === e.key))
      ) {
        check(e.op === "init", "Initialize first");
        s = start(e);
        if (store.state) s.previousSession = store.state.history[0].at;
      }
      if (e.op === "approve-retirement" && !s.history.some((row) => row.key === e.key))
        checkUnclaimed(p, s, e);
      const verifyBase = repositoryGuard(p, s, { routing });
      const resources = { catalog, capacity, verifyBase, multiRoot: () => multiRoot(p, s) };
      if (e.op === "reserve") {
        if (reserve(s, e, store.peers, resources, p)) routes.set(e.key, routing);
        continue;
      }
      if (e.op === "launch" && !s.history.some((item) => item.key === e.key)) {
        check(e.rev === s.revision, "Board changed. Reconcile before continuing.");
        check(s.phase === "open", "Cannot dispatch while suspended");
        assertDispatch(s, e, resources, p);
      }
      if (e.op === "budget") assertBudget(s, e, store.peers);
      let workflow;
      const changed = apply(s, e, {
        ...resources,
        destination,
        defaultWorkflow: () => (workflow ??= configuredWorkflow(p.root)),
        captureDelivery: (input) => captureDelivery({ ...input, primaryRepo: p.root }),
        verifyWorker: (input) => verifyWorkerCheckout(p, s, input),
      });
      if (changed && (["accept", "delivery", "change", "check", "review", "resolve", "assess", "decide-deferral", "resolve-continuation"].includes(e.op) ||
          (e.op === "reconcile" && s.tasks.find((t) => t.id === e.id)?.assignment?.role === "evaluation")))
        refreshDelivery = true;
    }
    // Side effects stay outside the replayable reducer. Never require a clean Git
    // observation to record a stop, cancellation, or terminal native result.
    if (refreshDelivery) {
      let current;
      try { current = destination(); } catch { /* Unavailable Git evidence blocks readiness. */ }
      refreshIncrements(s, current);
    }
    const behind = saveReservations(p, store, s, board(s), routes);
    const capture = thread === s.lead && events.some((e) => e.correction ||
      ["reconcile", "accept", "delivery", "change", "close", "approve-retirement"].includes(e.op) ||
      (e.op === "increment" && e.status === "merged"));
    const learning = capture ? captureLearning(p, s, thread) : undefined;
    refreshSupervision(p, [{ id: store.id, state: s }]);
    return {
      revision: s.revision,
      ...(behind.length && { registrationsBehind: behind }),
      ...(learning && { learning }),
      ...(first.op === "launch"
        ? { clientRequestId: current(s.tasks.find((t) => t.id === first.id)).clientRequestId }
        : {}),
      phase: s.phase,
      occupied: occupancy(s),
      tasks: s.tasks.map((t) => [t.id, t.state, current(t)?.key]),
    };
  });
}
try {
  const result = run();
  if (result !== "")
    console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
